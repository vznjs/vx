// SRT's proxy records a refused connection as `deny network-outbound
// <host>:<port> (<reason>)` on both platforms, but on Linux vx read only
// the write observer's records: a task denied a host failed with its own
// `403` and no report, and one that survived the refusal passed. The line
// also lacks seatbelt's `deny(<n>)`, so `ignore.network` could not
// silence it on macOS (2026-10-02).
import { mkdtemp, rm } from 'node:fs/promises'
import { chmodSync, realpathSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { resolveSandboxConfig } from '@vzn/vx-sandbox/testing'
import { refusedConnections, reportableViolations } from '@vzn/vx-sandbox/testing'
import { run } from './helpers/orchestrator.js'
import { sandboxAvailable } from './helpers/sandbox-gate.js'
import { addProject, makeWorkspace } from './helpers/workspace.js'

const DENY = 'deny network-outbound example.com:443 (host is not on the allow list)'

describe('refusedConnections', () => {
  it('reads the proxy records, once each, and nothing else', () => {
    const got = refusedConnections([
      'deny openat /p/x',
      DENY,
      DENY,
      'deny network-outbound b.test:80 (resolved address is denied)',
    ])
    expect(got.map((v) => [v.line, v.target, v.ignorable])).toEqual([
      [DENY, 'example.com:443', ['network']],
      ['deny network-outbound b.test:80 (resolved address is denied)', 'b.test:80', ['network']],
    ])
  })
})

describe('a proxy record in the report', () => {
  const PROJ = '/ws/p'
  const kept = (ignore?: Record<string, string[]>) =>
    reportableViolations([{ line: DENY, timestamp: new Date() }], {
      within: PROJ,
      config: resolveSandboxConfig(ignore === undefined ? {} : { ignore }, PROJ),
    }).map((v) => v.line)

  it('is silenced by ignore.network naming its host', () => {
    expect(kept({ network: ['example.com:443'] })).toEqual([])
  })

  it('CONTROL: is kept otherwise, and another list does not silence it', () => {
    expect([kept(), kept({ read: ['example.com:443'] })]).toEqual([[DENY], [DENY]])
  })

  // The proxy records the host as the client spelled it (curl sends
  // `CONNECT EXAMPLE.Com:443`, curl and Bun keep a trailing dot) and
  // matches its lists case- and dot-blind; the ignore list matched the
  // raw spelling, so a refusal the task named stayed and failed it.
  const keptLine = (line: string, network: string[]) =>
    reportableViolations([{ line, timestamp: new Date() }], {
      within: PROJ,
      config: resolveSandboxConfig({ ignore: { network } }, PROJ),
    }).map((v) => v.line)
  const deny = (target: string) => `deny network-outbound ${target} (host is not on the allow list)`

  // `allow.network` takes a host with no port as every port; the ignore did nothing.
  it('is silenced by the host without a port, and by no other', () => {
    expect([
      keptLine(DENY, ['example.com']),
      keptLine(deny('api.example.com:8443'), ['*.example.com']),
      keptLine(DENY, ['example.org']),
    ]).toEqual([[], [], [DENY]])
  })

  it('is silenced whatever the case or trailing dot of either spelling', () => {
    expect([
      keptLine(deny('EXAMPLE.Com:443'), ['example.com:443']),
      keptLine(deny('example.com.:443'), ['example.com:443']),
      keptLine(DENY, ['Example.COM:443']),
      keptLine(deny('API.Example.com.:443'), ['*.example.com:443']),
    ]).toEqual([[], [], [], []])
  })

  it('CONTROL: another port or host stays', () => {
    expect([
      keptLine(deny('EXAMPLE.Com:8443'), ['example.com:443']),
      keptLine(deny('example.com.evil:443'), ['example.com:443']),
    ]).toEqual([[deny('EXAMPLE.Com:8443')], [deny('example.com.evil:443')]])
  })
})

const available = await sandboxAvailable('sandbox proxy denials test')
// Bun reads the cwd's `bunfig.toml`, so the project is granted.
const addApp = (root: string, ignore = '') =>
  addProject(root, 'app', {
    config: `export default { tasks: { t: { exec: {
      command: "bun -e \\"await fetch('https://example.com').catch(() => {})\\"",
      sandbox: { allow: { read: ['.'] }${ignore} },
    } } } }\n`,
  })
const quiet = { status() {}, taskStdout() {}, taskStderr() {}, taskComplete() {} }

describe.skipIf(!available)('a refused connection, run for real', () => {
  let root: string
  beforeEach(async () => {
    root = realpathSync(await makeWorkspace({ prefix: 'vx-proxy-deny-' }))
  })
  afterEach(() => rm(root, { recursive: true, force: true }))

  it('fails a task that survived it, naming the host', async () => {
    await addApp(root)
    const r = await run({ cwd: root, tasks: ['t'], log: quiet })
    expect([r.outcomes[0]?.status, r.outcomes[0]?.sandbox?.lines]).toEqual(['failed', [DENY]])
  })

  it('CONTROL: ignore.network naming the host passes it', async () => {
    await addApp(root, `, ignore: { network: ['example.com:443'] }`)
    const r = await run({ cwd: root, tasks: ['t'], log: quiet })
    expect([r.outcomes[0]?.status, r.outcomes[0]?.sandbox?.lines ?? []]).toEqual(['success', []])
  })
})

// The run's proxy bridge inside the sandbox is a socat SRT starts in the
// background; only a task that listed a network waited for it. One that
// listed none met the closed port instead when the socat started late (10
// unsafe shards on 4 cores), swallowed the error and passed with nothing
// reported (2026-11-06). Here every in-sandbox socat starts a second late.
describe.skipIf(!available || process.platform !== 'linux')(
  'a refused connection while the bridge starts late',
  () => {
    const BIN = path.resolve(import.meta.dir, '..', 'src', 'bin.ts')
    let root: string
    let shim: string
    beforeEach(async () => {
      root = realpathSync(await makeWorkspace({ prefix: 'vx-proxy-late-' }))
      shim = realpathSync(await mkdtemp(path.join(os.tmpdir(), 'vx-proxy-late-bin-')))
      const socat = Bun.which('socat')!
      writeFileSync(
        path.join(shim, 'socat'),
        `#!/bin/sh\ncase "$*" in *TCP*-LISTEN*) sleep 1;; esac\nexec ${socat} "$@"\n`,
      )
      chmodSync(path.join(shim, 'socat'), 0o755)
    })
    afterEach(async () => {
      await rm(root, { recursive: true, force: true })
      await rm(shim, { recursive: true, force: true })
    })

    it('still fails a task that lists no network, naming the host', async () => {
      await addApp(root)
      const lock = Bun.spawnSync({
        cmd: [process.execPath, BIN, 'lock'],
        cwd: root,
        stderr: 'pipe',
      })
      expect(lock.exitCode, lock.stderr.toString()).toBe(0)
      const r = Bun.spawnSync({
        cmd: [process.execPath, BIN, 'run', 'app#t', '--output-logs', 'full'],
        cwd: root,
        // A process of its own: vx resolves socat once per process.
        env: { ...process.env, PATH: `${shim}:${process.env['PATH']}` },
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const text = r.stdout.toString() + r.stderr.toString()
      expect([r.exitCode !== 0, text.includes(DENY)], text).toEqual([true, true])
    }, 30_000)
  },
)
