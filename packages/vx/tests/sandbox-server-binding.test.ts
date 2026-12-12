// A sandboxed server with no `localBinding` port list binds in its own
// network on Linux: its sandboxed client failed with curl's exit 52 and
// nothing named the cause (probe big/ds1, 2026-12-12).

import { describe, expect, it } from 'bun:test'
import { unboundServerLine } from '../src/sandbox/server-binding.ts'

const none = () => []
const dev = (allow: Record<string, unknown> = { read: ['server.js'] }) => ({
  id: 'web#dev',
  sandbox: { allow },
})

describe('unboundServerLine', () => {
  it('names the port and the server to expose it on', () => {
    expect(
      unboundServerLine('web#e2e', { network: ['localhost:5173'] }, [dev()], 'linux', none),
    ).toContain('exec.sandbox.allow.localBinding: [5173] on web#dev')
    expect(
      unboundServerLine(
        'web#e2e',
        { network: ['127.0.0.1:5173'] },
        [dev({ localBinding: true })],
        'linux',
        none,
      ),
    ).toContain('localBinding: [5173]')
  })

  it('names only the ports nothing holds, each asked alone', () => {
    const line = unboundServerLine(
      'web#e2e',
      { network: ['localhost:3000', 'localhost:5173'] },
      [dev()],
      'linux',
      (p) => (p.length === 1 && p[0] === 3000 ? [3000] : []),
    )
    expect(line).toContain('reaches localhost:5173, but')
    expect(line).toContain('localBinding: [5173]')
  })

  it('names every sandboxed server when it cannot tell which serves it', () => {
    const line = unboundServerLine(
      'web#e2e',
      { network: ['localhost:5173'] },
      [dev(), { id: 'api#dev', sandbox: {} }],
      'linux',
      none,
    )
    expect(line).toContain(
      'its servers web#dev, api#dev run sandboxed and bind in their own networks',
    )
    expect(line).toContain('on the one that serves it')
  })

  it('CONTROL: says nothing where the port is exposed, served or not asked for', () => {
    expect(
      unboundServerLine(
        'web#e2e',
        { network: ['localhost:5173'] },
        [dev({ localBinding: [5173] })],
        'linux',
        none,
      ),
    ).toBeUndefined()
    // An unsandboxed server binds the host's loopback itself.
    expect(
      unboundServerLine(
        'web#e2e',
        { network: ['localhost:5173'] },
        [dev(), { id: 'api#dev' }],
        'linux',
        none,
      ),
    ).toBeUndefined()
    // Something on the host holds it.
    expect(
      unboundServerLine('web#e2e', { network: ['localhost:5173'] }, [dev()], 'linux', (p) => [
        ...p,
      ]),
    ).toBeUndefined()
    expect(
      unboundServerLine('web#e2e', { network: ['example.com'] }, [dev()], 'linux', none),
    ).toBeUndefined()
    expect(unboundServerLine('web#e2e', { network: true }, [dev()], 'linux', none)).toBeUndefined()
    expect(
      unboundServerLine('web#e2e', { network: ['localhost:5173'] }, [], 'linux', none),
    ).toBeUndefined()
    // The task binds the port itself (its own preview server).
    expect(
      unboundServerLine(
        'web#e2e',
        { network: ['localhost:5173'], localBinding: [5173] },
        [dev()],
        'linux',
        none,
      ),
    ).toBeUndefined()
    // macOS: the host sees a sandboxed bind.
    expect(
      unboundServerLine('web#e2e', { network: ['localhost:5173'] }, [dev()], 'darwin', none),
    ).toBeUndefined()
  })
})
