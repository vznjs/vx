// B-40: SRT's mandatory-deny scan, scoped to each task's write grants.
// The parity row builds the same wrap twice from one fixture: SRT's own
// whole-root scan at depth 3, and SRT as vx arms it (its scan a no-op in
// rg's place, B-75) plus the scoped denies.
// bwrap must receive the same deny binds under the fixture. The fixture
// holds only what rg and the scoped walk agree on (no .gitignore, no
// node_modules, no symlinks: there the scoped walk is stricter, which
// sandbox-deny-scan.test.ts holds).

import { execFileSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from 'bun:test'
import { SandboxManager } from '@anthropic-ai/sandbox-runtime'
import { initSandbox, resetSandbox } from '../src/sandbox/session.js'
import { resolveSandboxConfig } from '../src/sandbox/grants.js'
import { wrapSandboxedCommand } from '../src/sandbox/runtime.js'
import { scopedMandatoryDenies, srtDefaultWritePaths } from '../src/sandbox/deny-scan.js'
import { sandboxAvailable } from './helpers/sandbox-gate.js'
import { run as runVx } from './helpers/orchestrator.js'
import { addProject, makeWorkspace } from './helpers/workspace.js'
import { BIN } from './helpers/vx.js'

const available = await sandboxAvailable('sandbox deny-scan test')

describe.skipIf(!available || process.platform !== 'linux')('the scoped deny scan', () => {
  let root = ''
  let prevCwd = ''
  const file = (rel: string): void => {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
    writeFileSync(path.join(root, rel), '')
  }
  beforeAll(() => {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'vx-denyscan-')))
    for (const rel of [
      '.bashrc',
      // A root entry SRT's own list does not name: only a scan finds it.
      '.ZshRC',
      '.gitmodules',
      '.claude/commands/k',
      'a/.mcp.json',
      'a/b/.BashRc',
      'a/b/c/.bashrc',
      'a/.vscode/x',
      'a/.idea/y/z',
      'a/ok.txt',
      'g/.git/config',
      'g/.git/hooks/h',
      'o/.zshrc',
      'o/.idea/w',
    ]) {
      file(rel)
    }
    // SRT reads the scan's root off the process.
    prevCwd = process.cwd()
    process.chdir(root)
  })
  afterAll(() => {
    process.chdir(prevCwd)
    rmSync(root, { recursive: true, force: true })
  })
  afterEach(async () => {
    await resetSandbox()
  })

  /** The deny binds under the fixture: every `--ro-bind` whose destination is in it. */
  const denyBinds = (wrapped: string): string[] =>
    [...wrapped.matchAll(/--ro-bind '?([^' ]+)'? '?([^' ]+)'?/g)]
      .map((m) => m[2]!)
      .filter((d) => d.startsWith(`${root}/`))
      .sort()

  /** The scan settings `initSandbox` hands SRT here. */
  const vxScan = async (): Promise<Record<string, unknown>> => {
    await resetSandbox()
    const spy = spyOn(SandboxManager, 'initialize')
    try {
      await initSandbox()
      const { mandatoryDenySearchDepth, ripgrep } = spy.mock.calls[0]![0] as Record<string, unknown>
      return { mandatoryDenySearchDepth, ripgrep }
    } finally {
      spy.mockRestore()
      await resetSandbox()
    }
  }

  const wrapWith = async (scan: Record<string, unknown>, writes: string[], denyWrite: string[]) => {
    // `initialize` keeps a runtime that is already up, as the gate's probe left it.
    await resetSandbox()
    await SandboxManager.initialize(
      {
        network: { allowedDomains: [], deniedDomains: [] },
        filesystem: { denyRead: [], allowWrite: [], denyWrite: [] },
        ...scan,
      },
      undefined,
      true,
    )
    const wrapped = await SandboxManager.wrapWithSandbox('true', undefined, {
      filesystem: { denyRead: [], allowRead: [], allowWrite: writes, denyWrite },
      network: { allowedDomains: [], deniedDomains: [] },
    })
    await SandboxManager.reset()
    return denyBinds(wrapped)
  }

  for (const grants of [['a', 'g'], ['.'], ['..']]) {
    it(`binds what SRT's whole-root scan binds, for write grants ${grants.join(', ')}`, async () => {
      const writes = grants.map((g) => path.join(root, g))
      const whole = await wrapWith({ mandatoryDenySearchDepth: 3 }, writes, [])
      const scoped = await wrapWith(
        await vxScan(),
        writes,
        scopedMandatoryDenies(root, [...srtDefaultWritePaths(), ...writes]),
      )
      expect(whole.length).toBeGreaterThan(0)
      expect(scoped).toEqual(whole)
    })
  }

  it("SRT's own scan is a file that cannot be exec'd, so a wrap spawns nothing", async () => {
    const scan = await vxScan()
    expect(scan.mandatoryDenySearchDepth).toBe(1)
    const command = (scan.ripgrep as { command: string }).command
    // SRT's dependency check is `Bun.which`; a scan that cannot start reads
    // as empty (B-92).
    expect(Bun.which(command)).toBe(command)
    expect(statSync(command).size).toBe(0)
    // Run outside the sandbox on every wrap: writable by this user alone.
    expect(statSync(command).mode & 0o077).toBe(0)
    expect(statSync(path.dirname(command)).mode & 0o077).toBe(0)
    expect(statSync(path.dirname(command)).uid).toBe(process.getuid!())
    expect(() => Bun.spawnSync([command])).toThrow('ENOEXEC')
  })

  it('a task wrap hands SRT the scoped denies of its write grants', async () => {
    await initSandbox()
    const spy = spyOn(SandboxManager, 'wrapWithSandbox')
    try {
      await wrapSandboxedCommand({
        command: 'true',
        cwd: path.join(root, 'a'),
        env: process.env,
        baseAllowRead: [],
        baseDenyRead: [],
        config: resolveSandboxConfig({ allow: { write: ['.'] } }, path.join(root, 'a')),
      })
      const denyWrite = spy.mock.calls[0]![2]!.filesystem!.denyWrite! as string[]
      expect([...denyWrite].sort()).toEqual(
        [
          path.join(root, 'a/.idea'),
          path.join(root, 'a/.mcp.json'),
          path.join(root, 'a/.vscode'),
          path.join(root, 'a/b/.BashRc'),
        ].sort(),
      )
    } finally {
      spy.mockRestore()
    }
  })
})

// A config file the deny keeps read-only inside a write grant failed its
// task with the tool's `Read-only file system` and no word from vx
// (2026-12-10): the refusal is named, with no grant to offer.
describe.skipIf(!available || process.platform !== 'linux')('a write the deny kept', () => {
  let root = ''
  let prevCwd = ''
  beforeAll(async () => {
    root = realpathSync(await makeWorkspace({ prefix: 'vx-denykept-' }))
    prevCwd = process.cwd()
    process.chdir(root)
  })
  afterAll(() => {
    process.chdir(prevCwd)
    rmSync(root, { recursive: true, force: true })
  })
  const quiet = { status() {}, taskStdout() {}, taskStderr() {}, taskComplete() {} }
  const outcome = async (
    command: string,
    after: () => void = () => {},
  ): Promise<[string | undefined, string[]]> => {
    const dir = await addProject(root, 'app', {
      config: `export default { tasks: { t: { exec: {
        command: '${command}',
        sandbox: { allow: { write: ['.'] } },
      } } } }\n`,
    })
    // The scan reaches three levels: `packages/app/.bashrc`.
    rmSync(path.join(dir, '.bashrc'), { force: true })
    writeFileSync(path.join(dir, '.bashrc'), 'kept\n')
    after()
    const r = await runVx({ cwd: root, tasks: ['t'], log: quiet })
    return [r.outcomes[0]?.status, r.outcomes[0]?.sandbox?.lines ?? []]
  }

  it('is named, with no grant to offer', async () => {
    expect(await outcome('echo x > .bashrc')).toEqual([
      'failed',
      [
        'vx: the task tried to write `.bashrc`, which the sandbox keeps read-only inside the ' +
          'write grant, as it keeps every shell, git, editor and agent config file there ' +
          '(`.bashrc`, `.gitconfig`, `.vscode/`, `.mcp.json`, …): no grant makes one writable. ' +
          'If the task needs that write, have it write elsewhere.',
      ],
    ])
  }, 30_000)

  // A project that is its own repository: its `.git/config` is the one
  // kept file a grant lifts, and the line said no grant could. At the
  // root's first level: SRT's scan reaches a `.git` no deeper.
  it("names `allow.gitConfig` for a repository's own `.git/config`", async () => {
    const dir = path.join(root, 'own')
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      path.join(dir, 'vx.config.mjs'),
      `export default { name: 'own', tasks: { g: { exec: {
        command: 'git config vx.probe 1',
        sandbox: { allow: { write: ['.'] } },
      } } } }\n`,
    )
    execFileSync('git', ['init', '-q'], { cwd: dir })
    let r
    try {
      r = await runVx({ cwd: root, tasks: ['own#g'], log: quiet })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
    expect([r.outcomes[0]?.status, r.outcomes[0]?.sandbox?.lines ?? []]).toEqual([
      'failed',
      [
        'vx: the task tried to write `.git/config`, which the sandbox keeps read-only inside ' +
          'the write grant: `allow: { gitConfig: true }` makes it writable for this task.',
      ],
    ])
  }, 30_000)

  // A deny binds only what exists: a missing `.zshrc` or `.mcp.json` in
  // the grant was writable while an existing `.bashrc` was not, and the
  // task passed (2026-12-14). vx removes nothing: it may be the user's.
  it('fails a task that makes a missing one', async () => {
    const dir = path.join(root, 'packages', 'app')
    const r = await outcome('echo x > .zshrc; echo {} > .mcp.json', () =>
      rmSync(path.join(dir, '.zshrc'), { force: true }),
    )
    rmSync(path.join(dir, '.zshrc'), { force: true })
    rmSync(path.join(dir, '.mcp.json'), { force: true })
    expect(r).toEqual([
      'failed',
      [
        "vx: `packages/app/.mcp.json`, `packages/app/.zshrc` appeared inside the task's write " +
          'grant while it ran, where shell, git, editor and agent config files stay read-only, ' +
          'so the task failed. Remove them unless you made them; if the task needs that write, ' +
          'have it write elsewhere.',
      ],
    ])
  }, 30_000)

  // A retry met the file it made read-only, the task swallowed the refused
  // write and passed, the file left behind (2026-12-14).
  it('fails such a task without a retry', async () => {
    const dir = await addProject(root, 'app', {
      config: `export default { tasks: { t: { exec: {
        command: 'echo x >> .zshrc; echo ok', retries: 2,
        sandbox: { allow: { write: ['.'] } },
      } } } }\n`,
    })
    rmSync(path.join(dir, '.zshrc'), { force: true })
    const r = await runVx({ cwd: root, tasks: ['t'], log: quiet })
    rmSync(path.join(dir, '.zshrc'), { force: true })
    expect([r.outcomes[0]?.status, r.outcomes[0]?.attempts?.count ?? 1]).toEqual(['failed', 1])
  }, 30_000)

  // Linux: a file grant binds its folder, so a write beside it lands. A
  // retry found the file it left, skipped making it, passed and was cached
  // with the file outside its outputs (2026-12-14).
  it('fails a task whose stray write landed without a retry', async () => {
    const dir = await addProject(root, 'app', {
      config: `export default { tasks: { t: { exec: {
        command: '[ -f stamp.txt ] || echo x > stamp.txt; echo hi > out.txt', retries: 2,
        sandbox: { allow: { write: ['out.txt'] } },
      } } } }\n`,
    })
    rmSync(path.join(dir, 'stamp.txt'), { force: true })
    const r = await runVx({ cwd: root, tasks: ['t'], log: quiet })
    rmSync(path.join(dir, 'stamp.txt'), { force: true })
    expect([r.outcomes[0]?.status, r.outcomes[0]?.attempts?.count ?? 1]).toEqual(['failed', 1])
  }, 30_000)

  // A package's own file of those names (one ships a `.gitmodules`).
  it('CONTROL: one made under node_modules is not named', async () => {
    const dir = path.join(root, 'packages', 'app')
    const r = await outcome('mkdir -p node_modules && echo x > node_modules/.gitmodules')
    rmSync(path.join(dir, 'node_modules'), { recursive: true, force: true })
    expect(r).toEqual(['success', []])
  }, 30_000)

  // Swallowed, the refusal changed nothing the task reports.
  it('CONTROL: a write the task survived is not named', async () => {
    expect(await outcome('echo x > .bashrc || true')).toEqual(['success', []])
  }, 30_000)

  // A kept file that is a link: its deny is the target, the write the name.
  it('is named when it is a link', async () => {
    const dir = path.join(root, 'packages', 'app')
    const status = await outcome('echo x > .bashrc', () => {
      writeFileSync(path.join(dir, 'rc.txt'), 'kept\n')
      rmSync(path.join(dir, '.bashrc'), { force: true })
      symlinkSync('rc.txt', path.join(dir, '.bashrc'))
    })
    expect(status[0]).toBe('failed')
    expect(status[1][0]).toStartWith('vx: the task tried to write `.bashrc`, which')
  }, 30_000)

  // A hard link FROM it reads it: `ln .bashrc x` is no write of it.
  it('CONTROL: linking from it is not named', async () => {
    const [status, lines] = await outcome('ln .bashrc ../bashrc-copy; exit 1')
    expect([status, lines.filter((l) => l.includes('read-only inside'))]).toEqual(['failed', []])
  }, 30_000)

  it('CONTROL: a write beside it is not named', async () => {
    expect(await outcome('echo x > a.js')).toEqual(['success', []])
  }, 30_000)
})

// The runtime denies the dangerous names (`.bashrc`, `.vscode`, …) in the
// process's cwd, and bwrap makes each one missing there on the host to
// mount over. Run from a project, whose root file grant binds it
// writable, the stubs came and went in the user's folder during every
// task, and one under `inputs` made the task "changed after its key was
// taken", never saved (tsc's `tsconfig.tsbuildinfo` grant, 2026-12-10).
describe.skipIf(!available || process.platform !== 'linux')('a run started in a project', () => {
  it('stubs nothing there, and the task is saved', async () => {
    const root = realpathSync(await makeWorkspace({ prefix: 'vx-denycwd-' }))
    try {
      const dir = await addProject(root, 'app', {
        files: { 'src/a.txt': 'A\n' },
        config: `export default { tasks: { t: {
          exec: { command: 'ls -A > out.txt', sandbox: { allow: { read: ['.'], write: ['out.txt'] } } },
          inputs: { files: ['**', '!out.txt'] }, outputs: { files: ['out.txt'] }, cache: true,
        } } }\n`,
      })
      const vx = (args: string[], cwd: string) =>
        Bun.spawnSync({
          cmd: [process.execPath, BIN, ...args],
          cwd,
          stdout: 'pipe',
          stderr: 'pipe',
        })
      expect(vx(['lock'], root).exitCode).toBe(0)
      const first = vx(['run', 't'], dir)
      const second = vx(['run', 't', '--dry', '--format', 'json'], dir)
      expect({
        listed: readFileSync(path.join(dir, 'out.txt'), 'utf8').split('\n').filter(Boolean),
        first: first.exitCode,
        saved: JSON.parse(second.stdout.toString()).tasks?.[0]?.cacheStatus,
      }).toEqual({
        listed: ['out.txt', 'package.json', 'src', 'vx.config.mjs', 'vx.lock.json'],
        first: 0,
        saved: 'hit-local',
      })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }, 60_000)

  // In process, the cwd it moved is moved back.
  it('in process, leaves the cwd where it found it', async () => {
    const root = realpathSync(await makeWorkspace({ prefix: 'vx-denycwd-' }))
    const prev = process.cwd()
    try {
      const dir = await addProject(root, 'app', {
        config: `export default { tasks: { t: {
          exec: { command: 'ls -A > out.txt', sandbox: { allow: { read: ['.'], write: ['out.txt'] } } },
        } } }\n`,
      })
      process.chdir(dir)
      const quiet = { status() {}, taskStdout() {}, taskStderr() {}, taskComplete() {} }
      const r = await runVx({ cwd: root, tasks: ['t'], log: quiet })
      expect([r.ok, process.cwd(), readFileSync(path.join(dir, 'out.txt'), 'utf8')]).toEqual([
        true,
        dir,
        'out.txt\npackage.json\nvx.config.mjs\n',
      ])
    } finally {
      process.chdir(prev)
      rmSync(root, { recursive: true, force: true })
    }
  }, 60_000)
})
