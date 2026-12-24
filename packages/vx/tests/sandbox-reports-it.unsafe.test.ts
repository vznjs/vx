// Linux: what the sandbox refused and never said, or said with advice that
// `vx lock` refuses or that changes nothing (second bug hunt, 2026-12-23).
import { rm } from 'node:fs/promises'
import { hostname } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'bun:test'
import {
  networkPatternRefusal,
  resolveSandboxConfig,
  reportableViolations,
  sandboxFix,
} from '@vzn/vx-sandbox/testing'
import { type Box, makeBox } from './helpers/box.js'
import { sandboxAvailable } from './helpers/sandbox-gate.js'

const available = await sandboxAvailable('sandbox report tests')
const net = (host: string): string =>
  `deny network-outbound ${host} (host is not on the allow list)`

describe('advice for a refused host', () => {
  const granted = (network: string[]) => ({
    name: 'p',
    config: { tasks: { t: { exec: { command: 'true', sandbox: { allow: { network } } } } } },
  })
  it.each(['example.com:443', 'nexus:80', '2001:db8::1:443', 'a_b.test:80'])(
    'the fix for %s is one vx lock takes, and the ignore entry silences it',
    async (target) => {
      const v = [{ line: net(target), timestamp: new Date() }]
      const report = (ignore: string[]) =>
        reportableViolations(v, {
          within: '/ws/p',
          config: resolveSandboxConfig({ ignore: { network: ignore } }, '/ws/p'),
        })
      const hosts = sandboxFix(report([]), '/ws/p', '/ws')?.network ?? []
      expect(hosts.length).toBe(1)
      expect(await networkPatternRefusal([granted(hosts)])).toBeUndefined()
      expect(report(hosts)).toEqual([])
    },
  )
})

describe('ignore', () => {
  const kept = (ignore: object, file: string, how = 'read') =>
    reportableViolations(
      [
        {
          line: `openat(${file}) = -1 ENOENT  [/ws/p/${file}]`,
          timestamp: new Date(),
          target: `/ws/p/${file}`,
          path: `/ws/p/${file}`,
          ignorable: [how as 'read'],
        },
      ],
      { within: '/ws/p', config: resolveSandboxConfig({ ignore }, '/ws/p') },
    ).length

  it('takes a folder by its name, as a grant does', () => {
    expect([
      kept({ read: ['probe'] }, 'probe/a/b'),
      kept({ read: ['probe/'] }, 'probe/a'),
      kept({ write: ['probe'] }, 'probe/a', 'write'),
      kept({ read: ['probe'] }, 'probes/a'),
    ]).toEqual([0, 0, 0, 1])
  })
})

describe.skipIf(!available || process.platform !== 'linux')('a sandboxed task that goes on', () => {
  const made: Box[] = []
  const box = async (...a: Parameters<typeof makeBox>): Promise<Box> => {
    const b = await makeBox(...a)
    made.push(b)
    return b
  }
  afterEach(async () => {
    for (const b of made.splice(0)) await rm(b.root, { recursive: true, force: true })
  })

  // axios sends the proxy's user name as it stands in the variable, still
  // percent-encoded: the refusal named no task, and the task was saved.
  it('is told of a refused request that names it percent-encoded', async () => {
    const b = await box()
    const r = await b.task(
      'u=${HTTPS_PROXY#*://}; u=${u%@*}; a=$(printf %s "$u" | base64 -w0); ' +
        'curl -s -m 5 -x "http://${HTTPS_PROXY#*@}" --proxy-header "Proxy-Authorization: Basic $a" ' +
        'https://example.com || true',
      {},
    )
    expect(r.status).toBe('failed')
    expect(r.lines.join('\n')).toContain('example.com:443')
  })

  // With HTTPS_PROXY set, a plain request still goes direct: vx did not look
  // where the name leads, and advised the entry the task had.
  it('is told the address of a local name on a machine with a proxy', async () => {
    const before = process.env['HTTPS_PROXY']
    process.env['HTTPS_PROXY'] = 'http://127.0.0.1:9'
    try {
      const b = await box()
      const r = await b.task(`curl -s -m 5 http://${hostname()}:5701/ || true`, {
        network: [hostname()],
      })
      expect(r.status).toBe('failed')
      expect(r.lines.join('\n')).toMatch(/resolved to \S+:5701, an address of this machine/)
    } finally {
      if (before === undefined) delete process.env['HTTPS_PROXY']
      else process.env['HTTPS_PROXY'] = before
    }
  })

  // `lib/` granted, `tool/` not: the kernel looks for `tool` first.
  it('is told of a granted file it missed through a hidden folder', async () => {
    const b = await box({ 'lib/f': 'lib\n', 'tool/t': 't\n' })
    const r = await b.task('cat < tool/../lib/f || echo none', { read: ['lib/'] })
    expect([r.status, r.fix]).toEqual(['failed', { read: ['tool'] }])
    const again = await b.task('cat < tool/../lib/f || echo none', { read: ['lib/', 'tool'] })
    expect([again.status, again.out]).toEqual(['success', 'lib\n'])
  })

  // The write fell in a scratch folder that goes with the sandbox.
  it('is told of a file an outside pattern does not grant, which is gone', async () => {
    const b = await box()
    await Bun.write(path.join(b.root, 'out/note.md'), 'n\n')
    const r = await b.task('mkdir -p ../../out/sub; echo x > ../../out/sub/k.js', {
      read: ['.'],
      write: ['../../out/*.js'],
    })
    expect(r.status).toBe('failed')
    expect(r.lines.join('\n')).toContain('out/sub/k.js')
    expect(await Bun.file(path.join(b.root, 'out/sub/k.js')).exists()).toBe(false)
  })
})

describe.skipIf(!available || process.platform !== 'linux')("another task's outputs", () => {
  const lib = (task: string): { config: string } => ({
    config: `export default { tasks: { ${task} } }`,
  })
  let b: Box
  afterEach(async () => {
    await rm(b.root, { recursive: true, force: true })
  })

  // Two notes on one file: "key it" and "depend on its task". Keyed, `vx
  // lock` refused it.
  it('get one note, not two', async () => {
    const js =
      "js: { exec: { command: 'mkdir -p build/esm && echo 1 > build/esm/i.js' }, inputs: { files: ['package.json'] }, outputs: { files: ['build/esm/**'] }, cache: true }"
    const types = "types: { exec: { command: 'true' }, outputs: { files: ['build/types/**'] } }"
    b = await makeBox({}, { lib: lib(`${js}, ${types}`) })
    await Bun.write(path.join(b.root, '.gitignore'), 'build\n')
    await Bun.write(path.join(b.root, 'packages/lib/build/types/index.d.ts'), '1\n')
    const r = await b.task(
      'cat ../lib/build/types/index.d.ts',
      { read: ['../lib/'] },
      {
        task: {
          dependsOn: ['lib#js'],
          cache: true,
          inputs: { files: ['src/**'] },
          outputs: { files: [] },
        },
      },
    )
    const notes = r.said.split('\n').filter((l) => l.includes('index.d.ts'))
    expect([r.status, notes.length, notes[0]?.includes('lib#types')]).toEqual(['success', 1, true])
  })

  // Module resolution looks for `build/package.json`; no task writes it.
  it('are no matter for a file that is not there, in a task that passed', async () => {
    b = await makeBox(
      {},
      { lib: lib("js: { exec: { command: 'true' }, outputs: { files: ['build/**'] } }") },
    )
    await Bun.write(path.join(b.root, 'packages/lib/build/index.d.ts'), '1\n')
    const r = await b.task(
      '[ -e ../lib/build/package.json ] || cat < ../lib/build/package.json; true',
      {
        read: ['../lib/'],
      },
    )
    expect([r.status, r.lines]).toEqual(['success', []])
  })

  // With a fallback the task passes, saved without the file it wanted.
  it('are named to a task that passed before their folder was built', async () => {
    b = await makeBox(
      {},
      { lib: lib("js: { exec: { command: 'true' }, outputs: { files: ['build/**'] } }") },
    )
    const r = await b.task('cat ../lib/build/i.js 2> /dev/null || echo none', {
      read: ['../lib/'],
    })
    expect([r.status, r.said.includes('depend on lib#js')]).toEqual(['success', true])
  })
})
