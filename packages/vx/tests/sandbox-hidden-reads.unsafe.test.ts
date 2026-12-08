// A sandboxed task that failed on a read the wall refused said only what
// its tool says for a missing file: `tsc` extending a root
// `tsconfig.base.json` read "File not found" and nothing named the
// sandbox. A failed task now names the hidden paths that exist on the
// host (2026-10-02).
import { realpathSync } from 'node:fs'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { run } from './helpers/orchestrator.js'
import { sandboxAvailable } from './helpers/sandbox-gate.js'
import { addProject, git, makeWorkspace } from './helpers/workspace.js'
import { BIN } from './helpers/vx.js'

const available = await sandboxAvailable('sandbox hidden reads test')
const quiet = { status() {}, taskStdout() {}, taskStderr() {}, taskComplete() {} }

describe.skipIf(!available || process.platform !== 'linux')('a read hidden by the wall', () => {
  let root: string
  beforeEach(async () => {
    root = realpathSync(await makeWorkspace({ prefix: 'vx-hidden-read-' }))
    await writeFile(path.join(root, 'tsconfig.base.json'), '{}\n')
  })
  afterEach(() => rm(root, { recursive: true, force: true }))

  const outcome = async (command: string) => {
    await addProject(root, 'app', {
      config: `export default { tasks: { t: { exec: {
        command: ${JSON.stringify(command)},
        sandbox: { allow: { read: ['.'] } },
      } } } }\n`,
    })
    const r = await run({ cwd: root, tasks: ['t'], log: quiet })
    return [r.outcomes[0]?.status, r.outcomes[0]?.sandbox?.lines ?? []]
  }

  it('is named beside a failed task, with the grant', async () => {
    expect(await outcome('cat < ../../tsconfig.base.json')).toEqual([
      'failed',
      [
        `vx: the sandbox hid paths outside the project that exist on this machine, which are ` +
          `not reported as violations: ${root}/tsconfig.base.json. If the task reads one, grant ` +
          "it, e.g. `allow: { read: ['../../tsconfig.base.json'] }`.",
      ],
    ])
  })

  // The grant alone, applied as given, read the file unkeyed: an edit to
  // it replayed the old bytes. A cached task is told to key it too.
  it('beside a cached task names the key entry too, and the two applied re-run on an edit', async () => {
    const cached = (read: string[], workspaceFiles: string[]) =>
      `export default { tasks: { t: {
        exec: { command: 'cat < ../../tsconfig.base.json > out.txt',
          sandbox: { allow: { read: ${JSON.stringify(read)}, write: ['out.txt'] } } },
        cache: true,
        inputs: { files: ['src/**'], workspaceFiles: ${JSON.stringify(workspaceFiles)} },
        outputs: { files: ['out.txt'] },
      } } }\n`
    const app = await addProject(root, 'app', { config: cached(['.'], []) })
    const t = async () => (await run({ cwd: root, tasks: ['t'], log: quiet })).outcomes[0]
    expect((await t())?.sandbox?.lines).toEqual([
      `vx: the sandbox hid paths outside the project that exist on this machine, which are ` +
        `not reported as violations: ${root}/tsconfig.base.json. If the task reads one, grant ` +
        "it, e.g. `allow: { read: ['../../tsconfig.base.json'] }`, and, if the output depends " +
        "on it, key it: `inputs: { workspaceFiles: ['tsconfig.base.json'] }`.",
    ])
    await writeFile(
      path.join(app, 'vx.config.mjs'),
      cached(['.', '../../tsconfig.base.json'], ['tsconfig.base.json']),
    )
    expect((await t())?.status).toBe('success')
    await writeFile(path.join(root, 'tsconfig.base.json'), '{ "v": 2 }\n')
    expect((await t())?.status).toBe('success')
    expect(await Bun.file(path.join(app, 'out.txt')).text()).toBe('{ "v": 2 }\n')
  })

  // The hint named `workspaceFiles: ['.git/**']`, which `vx lock` refuses
  // (git never lists .git): a read of git's data is keyed by a command.
  it('keys a read under .git by a runtime command, which re-runs on a commit', async () => {
    git(root, 'init', '-q')
    git(root, 'commit', '-q', '--allow-empty', '-m', 'a')
    const cached = (read: string[], runtime: string[]) =>
      `export default { tasks: { t: {
        exec: { command: 'git rev-parse HEAD > out.txt',
          sandbox: { allow: { read: ${JSON.stringify(read)}, write: ['out.txt'] } } },
        cache: true,
        inputs: { files: ['src/**'], runtime: ${JSON.stringify(runtime)} },
        outputs: { files: ['out.txt'] },
      } } }\n`
    const app = await addProject(root, 'app', { config: cached(['.'], []) })
    const t = async () => (await run({ cwd: root, tasks: ['t'], log: quiet })).outcomes[0]
    const [line] = (await t())?.sandbox?.lines ?? []
    expect(line).toEndWith(
      "key what it reads there: `inputs: { runtime: ['git rev-parse HEAD'] }`.",
    )
    await writeFile(
      path.join(app, 'vx.config.mjs'),
      cached(['.', '../../.git'], ['git rev-parse HEAD']),
    )
    expect((await t())?.status).toBe('success')
    git(root, 'commit', '-q', '--allow-empty', '-m', 'b')
    expect((await t())?.status).toBe('success')
    expect(await Bun.file(path.join(app, 'out.txt')).text()).toBe(
      `${git(root, 'rev-parse', 'HEAD').trim()}\n`,
    )
  })

  it('keys a file read under .git by a runtime command, never a .git glob', async () => {
    git(root, 'init', '-q')
    await addProject(root, 'app', {
      config: `export default { tasks: { t: {
        exec: { command: 'cat < ../../.git/HEAD', sandbox: { allow: { read: ['.'] } } },
        cache: true, inputs: { files: ['src/**'] }, outputs: { files: [] },
      } } }\n`,
    })
    const [line] =
      (await run({ cwd: root, tasks: ['t'], log: quiet })).outcomes[0]?.sandbox?.lines ?? []
    expect(line).toEndWith(
      "key what it reads there: `inputs: { runtime: ['git rev-parse HEAD'] }`.",
    )
  })

  // The key entry named `!cfg` raw: applied as given it was a negation that
  // keyed nothing, so an edit replayed the old bytes.
  it('names a file that starts with ! by an escaped key entry, which re-runs on an edit', async () => {
    await writeFile(path.join(root, '!cfg'), 'v1\n')
    const cached = (read: string[], workspaceFiles: string[]) =>
      `export default { tasks: { t: {
        exec: { command: 'cat < "../../!cfg" > out.txt',
          sandbox: { allow: { read: ${JSON.stringify(read)}, write: ['out.txt'] } } },
        cache: true,
        inputs: { files: ['src/**'], workspaceFiles: ${JSON.stringify(workspaceFiles)} },
        outputs: { files: ['out.txt'] },
      } } }\n`
    const app = await addProject(root, 'app', { config: cached(['.'], []) })
    const t = async () => (await run({ cwd: root, tasks: ['t'], log: quiet })).outcomes[0]
    const [line] = (await t())?.sandbox?.lines ?? []
    expect(line).toEndWith("key it: `inputs: { workspaceFiles: ['\\\\!cfg'] }`.")
    await writeFile(path.join(app, 'vx.config.mjs'), cached(['.', '../../!cfg'], ['\\!cfg']))
    expect((await t())?.status).toBe('success')
    await writeFile(path.join(root, '!cfg'), 'v2\n')
    expect((await t())?.status).toBe('success')
    expect(await Bun.file(path.join(app, 'out.txt')).text()).toBe('v2\n')
  })

  it('CONTROL: never beside a passing task', async () => {
    expect(await outcome('cat < ../../tsconfig.base.json || true')).toEqual(['success', []])
  })

  it('CONTROL: a path the host lacks too is the tool’s own miss', async () => {
    expect(await outcome('cat < ../../nope.json')).toEqual(['failed', []])
  })
})

// The hint named a credential store as the grant to add: `cat ~/.npmrc`
// got `allow: { read: ['../../home/dot/npmrc'] }`, its link's target, and
// an agent applies a suggested grant as given. A store, vx's own `~/.vx`
// and what else is walled outside the workspace are named, never granted.

describe.skipIf(!available || process.platform !== 'linux')('a hidden store', () => {
  let root: string
  beforeEach(async () => {
    root = realpathSync(await mkdtemp(path.join(os.tmpdir(), 'vx-hidden-store-')))
  })
  afterEach(() => rm(root, { recursive: true, force: true }))

  it('is named beside a failed task, but no grant is suggested for it', async () => {
    const home = path.join(root, 'home')
    const ws = path.join(root, 'ws')
    await mkdir(path.join(home, '.config', 'gh'), { recursive: true })
    await mkdir(path.join(home, 'dot'), { recursive: true })
    await mkdir(path.join(home, '.vx'), { recursive: true })
    await writeFile(path.join(home, 'dot', 'npmrc'), 'tok\n')
    await symlink(path.join(home, 'dot', 'npmrc'), path.join(home, '.npmrc'))
    await writeFile(path.join(home, '.config', 'gh', 'hosts.yml'), 'h\n')
    await writeFile(path.join(home, '.vx', 'probe'), 'p\n')
    await mkdir(path.join(ws, 'app'), { recursive: true })
    await writeFile(path.join(ws, 'tsconfig.base.json'), '{}\n')
    await Bun.write(path.join(ws, '.vx/workspace.mjs'), 'export default {}\n')
    // The shell opens each store: Ubuntu 26's cat (uutils) stats first,
    // and strace traces no stat, so `cat ~/.vx/probe` left no record of
    // the wall on CI (sandbox-runtime.md names the gap).
    const task = (command: string) =>
      `{ exec: { command: ${JSON.stringify(command)}, sandbox: { allow: { read: ['.'] } } } }`
    await writeFile(
      path.join(ws, 'app', 'vx.config.mjs'),
      `export default { tasks: {
  npmrc: ${task('cat < ~/.npmrc')},
  gh: ${task('cat < ~/.config/gh/hosts.yml')},
  vx: ${task('cat < ~/.vx/probe')},
  both: ${task('cat < ~/.npmrc; cat < ../tsconfig.base.json; false')},
} }
`,
    )
    expect(Bun.spawnSync({ cmd: ['git', 'init', '-q'], cwd: ws }).exitCode).toBe(0)
    const vx = (...args: string[]): string => {
      const r = Bun.spawnSync({
        cmd: [process.execPath, BIN, ...args],
        cwd: ws,
        env: { ...process.env, HOME: home },
        stdout: 'pipe',
        stderr: 'pipe',
      })
      return r.stdout.toString() + r.stderr.toString()
    }
    vx('lock')
    // With no hint line the whole output stands in, so a failure shows why.
    const hint = (t: string): string => {
      const out = vx('run', `app#${t}`)
      return out.split('\n').find((l) => l.startsWith('vx: the sandbox hid paths')) ?? out
    }
    const said = 'vx: the sandbox hid paths outside the project that exist on this machine'
    const walled = 'They are walled on purpose, so vx suggests no grant for them.'
    const npmrc = path.join(home, 'dot', 'npmrc')
    expect([hint('npmrc'), hint('gh'), hint('vx'), hint('both')]).toEqual([
      `${said}, which are not reported as violations: ${npmrc}. ${walled}`,
      `${said}, which are not reported as violations: ${home}/.config/gh/hosts.yml. ${walled}`,
      `${said}, which are not reported as violations: ${home}/.vx/probe. ${walled}`,
      `${said}, which are not reported as violations: ${npmrc}, ${ws}/tsconfig.base.json. ` +
        "If the task reads one, grant it, e.g. `allow: { read: ['../tsconfig.base.json'] }`.",
    ])
  }, 30_000)
})

// A build that falls back when its root `tsconfig.base.json` is hidden
// (`bun build` compiled JSX for React, not the configured runtime)
// passed, and the wrong output was saved under a key that holds the file.
// So did oxlint with its root `.oxlintrc.json` hidden: it stats the file
// before it opens it, and no trace records a stat. Judged from the grants
// before the run, on every platform.
describe.skipIf(!available)('a file the key holds that no grant reaches', () => {
  let root: string
  beforeEach(async () => {
    root = realpathSync(await makeWorkspace({ prefix: 'vx-keyed-hidden-' }))
    await writeFile(path.join(root, 'tsconfig.base.json'), '{}\n')
  })
  afterEach(() => rm(root, { recursive: true, force: true }))

  const cached = (command: string, read: string[], workspaceFiles: string[]) =>
    `export default { tasks: { t: {
      exec: { command: ${JSON.stringify(command)},
        sandbox: { allow: { read: ${JSON.stringify(read)}, write: ['out.txt'] } } },
      cache: true,
      inputs: { files: ['src/**'], workspaceFiles: ${JSON.stringify(workspaceFiles)} },
      outputs: { files: ['out.txt'] },
    } } }\n`
  const t = async () => (await run({ cwd: root, tasks: ['t'], log: quiet })).outcomes[0]

  it('fails a task that stats the file before it reads it, unrun, and the fix applied re-runs', async () => {
    const stat =
      '{ [ -e ../../tsconfig.base.json ] && cat ../../tsconfig.base.json || echo fallback; } > out.txt'
    const app = await addProject(root, 'app', {
      config: cached(stat, ['.'], ['tsconfig.base.json']),
    })
    const o = await t()
    expect([o?.status, o?.cache?.saved, o?.sandbox?.violations, o?.sandbox?.fix?.read]).toEqual([
      'failed',
      undefined,
      1,
      ['../../tsconfig.base.json'],
    ])
    expect(o?.sandbox?.lines?.at(-1)).toBe(
      `vx: the sandbox hides a file this task's key holds, so it was not run: ` +
        `${root}/tsconfig.base.json. Grant it, e.g. ` +
        "`allow: { read: ['../../tsconfig.base.json'] }`.",
    )
    expect(await Bun.file(path.join(app, 'out.txt')).exists()).toBe(false)
    await writeFile(
      path.join(app, 'vx.config.mjs'),
      cached(stat, ['.', ...o!.sandbox!.fix!.read!], ['tsconfig.base.json']),
    )
    expect((await t())?.status).toBe('success')
    expect(await Bun.file(path.join(app, 'out.txt')).text()).toBe('{}\n')
  })

  it('fails one whose open of the file falls back', async () => {
    await addProject(root, 'app', {
      config: cached(
        '(cat < ../../tsconfig.base.json || echo fallback) > out.txt',
        ['.'],
        ['tsconfig.base.json'],
      ),
    })
    const o = await t()
    expect([o?.status, o?.sandbox?.fix?.read]).toEqual(['failed', ['../../tsconfig.base.json']])
  })

  // An agent applies a suggested grant as given: a keyed `.env` is
  // failed on the same way, but no grant to it is named.
  it('fails one whose key holds a walled credential file without suggesting its grant', async () => {
    await writeFile(path.join(root, '.env'), 'K=v\n')
    await addProject(root, 'app', {
      config: cached('(cat < ../../.env || echo fallback) > out.txt', ['.'], ['.env']),
    })
    const o = await t()
    expect([o?.status, o?.sandbox?.fix?.read, o?.sandbox?.lines?.at(-1)]).toEqual([
      'failed',
      undefined,
      `vx: the sandbox hides a file this task's key holds, so it was not run: ` +
        `${root}/.env. It is walled on purpose, so vx suggests no grant for it.`,
    ])
  })

  // Prettier in a project, the root `.prettierrc` hidden, checked on its
  // defaults and passed where a plain run failed; nothing said so. Linux:
  // macOS reads its log once at exit, and a fast pass has no record yet.
  it.skipIf(process.platform !== 'linux')(
    'a task whose key holds no hidden file passes, is saved, and names what was hidden',
    async () => {
      await addProject(root, 'app', {
        config: cached('(cat < ../../tsconfig.base.json || echo fallback) > out.txt', ['.'], []),
      })
      const o = await t()
      expect([o?.status, o?.cache?.saved, o?.sandbox?.lines]).toEqual([
        'success',
        true,
        [
          `vx: the sandbox hid paths outside the project that exist on this machine, which are ` +
            `not reported as violations: ${root}/tsconfig.base.json. If the task reads one, grant ` +
            "it, e.g. `allow: { read: ['../../tsconfig.base.json'] }`, and, if the output depends " +
            "on it, key it: `inputs: { workspaceFiles: ['tsconfig.base.json'] }`.",
        ],
      ])
    },
  )

  it('CONTROL: a pass that reads only its own project names nothing', async () => {
    await addProject(root, 'app', {
      config: cached('(cat < ../../absent.json || echo fallback) > out.txt', ['.'], []),
    })
    const o = await t()
    expect([o?.status, o?.cache?.saved, o?.sandbox?.lines]).toEqual(['success', true, undefined])
  })

  it('CONTROL: a pass that probed a workspace .env names nothing', async () => {
    await writeFile(path.join(root, '.env'), 'TOKEN=x\n')
    await addProject(root, 'app', {
      config: cached(
        '(cat < ../../.env || echo none) >/dev/null 2>&1; echo ok > out.txt',
        ['.'],
        [],
      ),
    })
    const o = await t()
    expect([o?.status, o?.cache?.saved, o?.sandbox?.lines]).toEqual(['success', true, undefined])
  })

  it('CONTROL: a pass that lists a hidden folder or stats the repository names nothing', async () => {
    await mkdir(path.join(root, 'shared'))
    await writeFile(path.join(root, 'shared', 'a.txt'), 'a\n')
    await addProject(root, 'app', {
      config: cached(
        '(ls ../../shared; test -d ../../.git) >/dev/null 2>&1; echo ok > out.txt',
        ['.'],
        [],
      ),
    })
    const o = await t()
    expect([o?.status, o?.cache?.saved, o?.sandbox?.lines]).toEqual(['success', true, undefined])
  })

  it('CONTROL: a granted keyed file passes', async () => {
    await addProject(root, 'app', {
      config: cached(
        'cat < ../../tsconfig.base.json > out.txt',
        ['.', '../../tsconfig.base.json'],
        ['tsconfig.base.json'],
      ),
    })
    expect((await t())?.status).toBe('success')
  })
})

// `tsc -p tsconfig.json` with the file not granted stats it first, which
// no trace records: it failed "TS5058: The specified path does not exist"
// with no violation and no word of the sandbox. A failed task whose
// stderr calls missing a path the sandbox hides and the host has names it.
describe.skipIf(!available || process.platform !== 'linux')('a stat refused by the wall', () => {
  let root: string
  beforeEach(async () => {
    root = realpathSync(await makeWorkspace({ prefix: 'vx-stat-hidden-' }))
  })
  afterEach(() => rm(root, { recursive: true, force: true }))

  const outcome = async (command: string, sandbox = "{ allow: { read: ['src/'] } }") => {
    await addProject(root, 'app', {
      config: `export default { tasks: { t: { exec: {
        command: ${JSON.stringify(command)},
        sandbox: ${sandbox},
      } } } }\n`,
      files: { 'tsconfig.json': '{}\n', 'src/a.ts': '' },
    })
    const r = await run({ cwd: root, tasks: ['t'], log: quiet })
    return [r.outcomes[0]?.status, r.outcomes[0]?.sandbox?.lines ?? []]
  }
  // tsc prints its diagnostics on stdout; most tools, on stderr. `ls -d`
  // looks without following links, a stat the observer lets through, as
  // tsc's own stat goes untraced under strace.
  const tsc = (file: string, to = '') =>
    `ls -d ${file} >/dev/null 2>&1 || { echo "error TS5058: The specified path does not exist: '${file}'." ${to}; exit 1; }`

  // Ubuntu 26's cat (uutils) statx-es a file and, on ENOENT, never opens
  // it: `cat cfg || echo default` passed and cached the fallback. A stat
  // that follows links is reported as a refused read, as an open is.
  it.each([
    ['test -e', '[ -e tsconfig.json ] || echo default'],
    ['stat -L', 'stat -L tsconfig.json >/dev/null 2>&1 || echo default'],
  ])('a fallback past a hidden file fails: %s', async (_, command) => {
    const [status, lines] = await outcome(command)
    expect(status).toBe('failed')
    expect((lines as string[]).join('\n')).toMatch(/stat.*tsconfig\.json\) = -1 ENOENT/)
  })

  // uutils `mkdir -p` statx-es each level before it makes it: the folder
  // it then makes under a write glob is its own output, not a hidden read.
  it('a stat of a folder the task then makes under a write glob is no refusal', async () => {
    expect(
      await outcome(
        'stat -L dist/sub >/dev/null 2>&1; mkdir -p dist/sub && echo a > dist/sub/a.js',
        "{ allow: { write: ['dist/**/*.js'] } }",
      ),
    ).toEqual(['success', []])
  })

  // uutils `ln -sf ../.env dist/x` statx-es `dist/x` before it makes the
  // link: that miss, judged through the link once made, named the target.
  it('a stat of a link the task then makes is no refusal', async () => {
    expect(
      await outcome(
        'stat -L dist/x >/dev/null 2>&1; ln -sf ../tsconfig.json dist/x',
        "{ allow: { read: ['src/'], write: ['dist/'] } }",
      ),
    ).toEqual(['success', []])
  })

  it('is named beside the failure, with the grant', async () => {
    const named = await outcome(tsc('tsconfig.json'))
    await rm(path.join(root, 'packages', 'app'), { recursive: true, force: true })
    expect(await outcome(tsc('tsconfig.json', '>&2'))).toEqual(named)
    expect(named).toEqual([
      'failed',
      [
        `vx: the task failed naming paths the sandbox hides that exist on this machine: ` +
          `${root}/packages/app/tsconfig.json. Not every stat is traced on Linux, so no violation ` +
          "names them. If the task reads one, grant it, e.g. `allow: { read: ['tsconfig.json'] }`.",
      ],
    ])
  })

  // `sandbox: {}` hides the whole project: the one file tsc named, then
  // its sources, cost a failed run each before anything said so.
  it('offers the whole project when the sandbox declares no read in it', async () => {
    expect(await outcome(tsc('tsconfig.json'), '{}')).toEqual([
      'failed',
      [
        `vx: the task failed naming paths the sandbox hides that exist on this machine: ` +
          `${root}/packages/app/tsconfig.json. Not every stat is traced on Linux, so no violation ` +
          "names them. If the task reads one, grant it, e.g. `allow: { read: ['tsconfig.json'] }` " +
          "(or its whole project, `read: ['.']`).",
      ],
    ])
  })

  // A hermetic task walls `/`, so a host file it reads is hidden like one
  // outside the workspace: `cat: /etc/passwd: No such file` named nothing.
  it('names a host file a hermetic task is denied, with the grant', async () => {
    const [status, lines] = await outcome(
      '[ -e /etc/passwd ] || { echo "cat: /etc/passwd: No such file or directory" >&2; exit 1; }',
      "{ hermetic: true, allow: { read: ['src/'] } }",
    )
    expect(status).toBe('failed')
    expect(lines).toContain(
      'vx: the task failed naming paths the sandbox hides that exist on this machine: ' +
        '/etc/passwd. Not every stat is traced on Linux, so no violation names them. If the task ' +
        "reads one, grant it, e.g. `allow: { read: ['/etc/passwd'] }`.",
    )
  })

  // `env` is a program the hermetic wall lets through: it ran, then named
  // itself beside the tool it could not find, and the hint called
  // `/usr/bin/env` hidden and told the task to grant it.
  it('CONTROL: a host program the hermetic wall lets through is not named', async () => {
    const env = realpathSync(Bun.which('env')!)
    const [status, lines] = await outcome(
      `${env} vx-no-such-tool-xyz`,
      "{ hermetic: true, allow: { read: ['src/'] } }",
    )
    expect(status).toBe('failed')
    expect((lines as string[]).filter((l) => l.includes(env))).toEqual([])
  })

  it('CONTROL: a path the host lacks too is not named', async () => {
    // Only the note on what the cwd lists, which names no path of the task's.
    expect(await outcome(tsc('tsconfig.other.json'))).toEqual([
      'failed',
      [
        `vx: this sandbox grants no read of the task's own working directory (${root}/packages/app), ` +
          'only of src inside it, so a command that lists it (a test runner looking for its files) ' +
          'sees nothing else, and no violation names that. Grant what it lists, or the directory: ' +
          "`sandbox: { allow: { read: ['.'] } }`.",
      ],
    ])
  })

  // With no read inside the cwd at all, the note listed none and read
  // "only of  inside it", a hole where the grants go.
  it('says the cwd is empty when no read is granted inside it', async () => {
    expect(await outcome(tsc('tsconfig.other.json'), '{}')).toEqual([
      'failed',
      [
        `vx: this sandbox grants no read of the task's own working directory (${root}/packages/app) ` +
          'or of anything inside it, so the command sees it empty, and no violation names that. ' +
          "Grant what it reads, or the directory: `sandbox: { allow: { read: ['.'] } }`.",
      ],
    ])
  })

  // `node --test` under `sandbox: {}` listed its cwd empty, found no test
  // file, exited 0, and the hollow pass was saved under a key folding
  // files it never saw: nothing said so.
  it.each([
    ['{}', true],
    ["{ allow: { read: ['.'] } }", false],
    ["{ allow: { read: ['src/'] } }", false],
  ])('says a task with inputs passed in a cwd it lists empty: %s', async (sandbox, said) => {
    await addProject(root, 'app', {
      config: `export default { tasks: { t: {
        exec: { command: 'ls >/dev/null', sandbox: ${sandbox} },
        inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true,
      } } }\n`,
      files: { 'src/a.ts': '' },
    })
    const r = await run({ cwd: root, tasks: ['t'], log: quiet })
    expect([r.outcomes[0]?.status, r.outcomes[0]?.sandbox?.lines ?? []]).toEqual([
      'success',
      said
        ? [
            `vx: the task passed while this sandbox granted no read of its own working directory ` +
              `(${root}/packages/app): it saw that directory empty, so a test runner finds no test ` +
              "file and passes. If it reads its project, grant it: `sandbox: { allow: { read: ['.'] } }`.",
          ]
        : [],
    ])
  })

  it('CONTROL: a task with no inputs that passes in an empty cwd gets no note', async () => {
    expect(await outcome('ls >/dev/null', '{}')).toEqual(['success', []])
  })

  // Vitest under `sandbox: {}`: its one traced read (an `access` of
  // package.json) was named and granted, and only the next failed run
  // said the cwd lists empty, so the test runner still found no test file.
  it('says the cwd lists empty beside a traced read inside it', async () => {
    // Vitest walks up for a package.json too, a read hidden outside the project.
    await writeFile(path.join(root, 'package.json'), '{}\n')
    const [status, lines] = await outcome(
      '[ -r tsconfig.json ]; { read x < ../../package.json; } 2>/dev/null; exit 1',
      '{}',
    )
    // The traced read first (the call's name differs by sh and libc).
    expect([
      status,
      (lines as string[])[0]?.endsWith('/tsconfig.json]'),
      (lines as string[]).at(-1),
    ]).toEqual([
      'failed',
      true,
      `vx: this sandbox grants no read of the task's own working directory (${root}/packages/app) ` +
        'or of anything inside it, so the command sees it empty, and no violation names that. ' +
        "Grant what it reads, or the directory: `sandbox: { allow: { read: ['.'] } }`.",
    ])
  })

  // That line applied, Vitest found no test file again: its walk up for
  // the root package.json drew the note on paths hidden outside the
  // project, and that note alone said nothing of the cwd.
  it('says the cwd lists only its grants beside reads hidden outside the project', async () => {
    await writeFile(path.join(root, 'package.json'), '{}\n')
    const [status, lines] = await outcome(
      '{ read x < ../../package.json; } 2>/dev/null; exit 1',
      "{ allow: { read: ['tsconfig.json'] } }",
    )
    expect([status, (lines as string[]).length, (lines as string[]).at(-1)]).toEqual([
      'failed',
      2,
      `vx: this sandbox grants no read of the task's own working directory (${root}/packages/app), ` +
        'only of tsconfig.json inside it, so a command that lists it (a test runner looking for its files) ' +
        'sees nothing else, and no violation names that. Grant what it lists, or the directory: ' +
        "`sandbox: { allow: { read: ['.'] } }`.",
    ])
  })

  // `vite build` under `sandbox: {}`: package.json's read and a write to
  // node_modules/.vite were named, not the cwd. Granted, the build still
  // failed (its index.html stat is untraced), with no note at all.
  it('says the cwd lists empty beside a traced read and a write inside it', async () => {
    const [status, lines] = await outcome('[ -r tsconfig.json ]; : > out.txt; exit 1', '{}')
    expect([status, (lines as string[]).at(-1)]).toEqual([
      'failed',
      `vx: this sandbox grants no read of the task's own working directory (${root}/packages/app) ` +
        'or of anything inside it, so the command sees it empty, and no violation names that. ' +
        "Grant what it reads, or the directory: `sandbox: { allow: { read: ['.'] } }`.",
    ])
  })

  // `biome lint src` under `sandbox: {}`: its config reads were named and
  // granted, then its `src` stat (untraced) failed beside a refused write
  // to ~/.cache/biome, and that note alone said nothing of the cwd.
  it('says the cwd lists empty beside writes refused outside the project', async () => {
    const [status, lines] = await outcome(
      ': > "$HOME/.vx-hint-cache-probe" 2>/dev/null; exit 1',
      "{ allow: { read: ['biome.json'] } }",
    )
    expect([status, (lines as string[]).length, (lines as string[]).at(-1)]).toEqual([
      'failed',
      2,
      `vx: this sandbox grants no read of the task's own working directory (${root}/packages/app) ` +
        'or of anything inside it, so the command sees it empty, and no violation names that. ' +
        "Grant what it reads, or the directory: `sandbox: { allow: { read: ['.'] } }`.",
    ])
  })

  // cargo and make say neither "not found" nor "no such file": their
  // failures named no hidden path.
  it.each([
    ['cargo', 'Cargo.toml', 'error: could not find `Cargo.toml` in `.` or any parent directory'],
    [
      'make, no makefile',
      'Makefile',
      'make: *** No targets specified and no makefile found.  Stop.',
    ],
    [
      'make, no rule',
      'gen.mk',
      "make: *** No rule to make target 'gen.mk', needed by 'all'.  Stop.",
    ],
  ])('%s is named too', async (_, file, said) => {
    await addProject(root, 'app', {
      config: `export default { tasks: { t: { exec: {
        command: ${JSON.stringify(`ls -d ${file} >/dev/null 2>&1 || { cat src/said >&2; exit 2; }`)},
        sandbox: { allow: { read: ['src/'] } },
      } } } }\n`,
      // Read from a file: the shell would run cargo's backquotes.
      files: { [file]: '', 'src/said': `${said}\n` },
    })
    const r = await run({ cwd: root, tasks: ['t'], log: quiet })
    expect(r.outcomes[0]?.sandbox?.lines?.[0]).toEndWith(
      `If the task reads one, grant it, e.g. \`allow: { read: ['${file}'] }\`.`,
    )
  })

  // A project's vitest.config.ts importing the root's `../../vitest.shared`:
  // the bundler resolves it by stat, untraced, and says only "Could not
  // resolve" a specifier with no extension, so no hint named the file.
  it.each([
    ['rolldown', "[UNRESOLVED_IMPORT] Could not resolve '../../shared' in vitest.config.ts"],
    ['esbuild', 'X [ERROR] Could not resolve "../../shared"'],
    ['webpack', "Module not found: Error: Can't resolve '../../shared' in '/x'"],
    ['tsc', "error TS2307: Cannot find module '../../shared' or its type declarations."],
  ])('an import with no extension is named by its file: %s', async (_, said) => {
    await writeFile(path.join(root, 'shared.ts'), 'export default {}\n')
    await addProject(root, 'app', {
      config: `export default { tasks: { t: { exec: {
        command: ${JSON.stringify('ls -d ../../shared.ts >/dev/null 2>&1 || { cat said >&2; exit 2; }')},
        sandbox: { allow: { read: ['.'] } },
      } } } }\n`,
      files: { said: `${said}\n` },
    })
    const r = await run({ cwd: root, tasks: ['t'], log: quiet })
    expect(r.outcomes[0]?.sandbox?.lines).toEqual([
      `vx: the task failed naming paths the sandbox hides that exist on this machine: ${root}/shared.ts. ` +
        'Not every stat is traced on Linux, so no violation names them. If the task reads one, ' +
        "grant it, e.g. `allow: { read: ['../../shared.ts'] }`.",
    ])
  })

  // `replace example.com/golib => ../golib` in a cached `go build`: the
  // hint named only the read grant, and the grant applied as given read
  // ../golib unkeyed, so an edit there replayed the old binary.
  it('beside a cached task names the key entry too, and the two applied re-run on an edit', async () => {
    await mkdir(path.join(root, 'packages', 'golib'), { recursive: true })
    await writeFile(path.join(root, 'packages', 'golib', 'lib.go'), 'v1\n')
    const cached = (read: string[], files: string[], workspaceFiles: string[]) =>
      `export default { tasks: { t: {
        exec: { command: ${JSON.stringify(
          '[ -d ../golib ] || { echo "go: example.com/golib: replacement directory ../golib does not exist" >&2; exit 1; }; cat ../golib/lib.go > out.txt',
        )},
          sandbox: { allow: { read: ${JSON.stringify(read)}, write: ['out.txt'] } } },
        cache: true,
        inputs: { files: ${JSON.stringify(files)}, workspaceFiles: ${JSON.stringify(workspaceFiles)} },
        outputs: { files: ['out.txt'] },
      } } }\n`
    const app = await addProject(root, 'app', {
      config: cached(['src/'], ['src/**'], []),
      files: { 'src/a': '' },
    })
    const t = async () => (await run({ cwd: root, tasks: ['t'], log: quiet })).outcomes[0]
    expect((await t())?.sandbox?.lines?.[0]).toEndWith(
      "If the task reads one, grant it, e.g. `allow: { read: ['../golib'] }`, and, if the " +
        "output depends on it, key it: `inputs: { workspaceFiles: ['packages/golib/**'] }`.",
    )
    await writeFile(
      path.join(app, 'vx.config.mjs'),
      cached(['src/', '../golib'], ['src/**'], ['packages/golib/**']),
    )
    expect((await t())?.status).toBe('success')
    await writeFile(path.join(root, 'packages', 'golib', 'lib.go'), 'v2\n')
    expect((await t())?.status).toBe('success')
    expect(await Bun.file(path.join(app, 'out.txt')).text()).toBe('v2\n')
  })

  // In the project the key entry is the task's own `inputs.files`.
  it('beside a cached task names an in-project key entry as inputs.files', async () => {
    await addProject(root, 'app', {
      config: `export default { tasks: { t: {
        exec: { command: ${JSON.stringify(tsc('tsconfig.json'))},
          sandbox: { allow: { read: ['src/'] } } },
        cache: true,
        inputs: { files: ['src/**'] },
        outputs: { files: [] },
      } } }\n`,
      files: { 'tsconfig.json': '{}\n', 'src/a.ts': '' },
    })
    const r = await run({ cwd: root, tasks: ['t'], log: quiet })
    expect(r.outcomes[0]?.sandbox?.lines?.[0]).toEndWith(
      "grant it, e.g. `allow: { read: ['tsconfig.json'] }`, and, if the output depends on it, " +
        "key it: `inputs: { files: ['tsconfig.json'] }`.",
    )
  })

  // A hidden directory holding a link into another project: the key entry
  // `lk/**` followed the link, and the run refused it (VX_E_NESTED_INPUT),
  // so the hint's own fix failed. The link is taken back and its target
  // keyed through inputs.workspaceFiles.
  it('beside a cached task takes back a link into another project and keys its target', async () => {
    await addProject(root, 'lib', { files: { 'shared/s.json': 'v1\n' } })
    const cached = (read: string[], files: string[], workspaceFiles: string[]) =>
      `export default { tasks: { t: {
        exec: { command: ${JSON.stringify(
          'ls -d lk/lnk/s.json >/dev/null 2>&1 || { echo "cat: lk/lnk/s.json: No such file or directory" >&2; exit 1; }; cat lk/lnk/s.json lk/own.txt > out.txt',
        )},
          sandbox: { allow: { read: ${JSON.stringify(read)}, write: ['out.txt'] } } },
        cache: true,
        inputs: { files: ${JSON.stringify(files)}, workspaceFiles: ${JSON.stringify(workspaceFiles)} },
        outputs: { files: ['out.txt'] },
      } } }\n`
    const app = await addProject(root, 'app', {
      config: cached(['src/'], ['src/**'], []),
      files: { 'src/a': '', 'lk/own.txt': 'own\n' },
    })
    await symlink('../../lib/shared', path.join(app, 'lk', 'lnk'))
    const t = async () => (await run({ cwd: root, tasks: ['t'], log: quiet })).outcomes[0]
    expect((await t())?.sandbox?.lines?.[0]).toEndWith(
      "If the task reads one, grant it, e.g. `allow: { read: ['lk', '../lib/shared'] }`, and, if the output " +
        "depends on it, key it: `inputs: { files: ['lk/**', '!lk/lnk'], workspaceFiles: " +
        "['packages/lib/shared/**'] }`.",
    )
    await writeFile(
      path.join(app, 'vx.config.mjs'),
      cached(
        ['src/', 'lk', '../lib/shared'],
        ['src/**', 'lk/**', '!lk/lnk'],
        ['packages/lib/shared/**'],
      ),
    )
    expect((await t())?.status).toBe('success')
    await writeFile(path.join(root, 'packages', 'lib', 'shared', 's.json'), 'v2\n')
    expect((await t())?.status).toBe('success')
    expect(await Bun.file(path.join(app, 'out.txt')).text()).toBe('v2\nown\n')
  })

  // A root task's `inputs.files` stops at a member project, and `vx lock`
  // refuses a glob into one ("lies inside the project"): a root `tsc -b`
  // reading a member was told an entry it could not declare.
  it('beside a cached root task names a member project’s path for inputs.workspaceFiles', async () => {
    await addProject(root, 'lib', { files: { 'tsconfig.json': '{}\n' } })
    await writeFile(
      path.join(root, 'vx.config.mjs'),
      `export default { tasks: { t: {
        exec: { command: ${JSON.stringify(tsc('packages/lib/tsconfig.json'))},
          sandbox: { allow: { read: ['tsconfig.base.json'] } } },
        cache: true,
        inputs: { files: ['tsconfig.base.json'] },
        outputs: { files: [] },
      } } }\n`,
    )
    const r = await run({ cwd: root, tasks: ['t'], log: quiet })
    expect(r.outcomes[0]?.sandbox?.lines?.[0]).toEndWith(
      "grant it, e.g. `allow: { read: ['packages/lib/tsconfig.json'] }`, and, if the output " +
        "depends on it, key it: `inputs: { workspaceFiles: ['packages/lib/tsconfig.json'] }`.",
    )
  })
})
