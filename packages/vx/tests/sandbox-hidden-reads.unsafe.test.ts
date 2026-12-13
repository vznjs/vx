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

  // Hermetic, the wall is `/`: judged against the workspace wall alone, a
  // read outside it was dropped, and a failed task said only "No such file
  // or directory" for a file the host has, naming no grant.
  it('outside the workspace, under a hermetic wall, is named with the grant', async () => {
    const outside = realpathSync(await mkdtemp(path.join(os.tmpdir(), 'vx-hermetic-hid-')))
    try {
      const file = path.join(outside, 'tool.txt')
      await writeFile(file, 'x\n')
      await addProject(root, 'app', {
        config: `export default { tasks: { t: { exec: {
          command: 'read t < ${file}',
          sandbox: { hermetic: true, allow: { read: ['.'] } },
        } } } }\n`,
      })
      const r = await run({ cwd: root, tasks: ['t'], log: quiet })
      expect([r.outcomes[0]?.status, r.outcomes[0]?.sandbox?.lines ?? []]).toEqual([
        'failed',
        [
          `vx: the sandbox hid paths outside the project that exist on this machine, which are ` +
            `not reported as violations: ${file}. If the task reads one, grant ` +
            `it, e.g. \`allow: { read: ['${file}'] }\`.`,
        ],
      ])
    } finally {
      await rm(outside, { recursive: true, force: true })
    }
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

  // A linter reads `.git/info/exclude` for its ignore list: keyed by
  // `git rev-parse HEAD`, it missed on every commit and never saw an edit.
  it('keys a .git file no commit names by what it holds, which re-runs on an edit', async () => {
    git(root, 'init', '-q')
    const exclude = path.join(root, '.git', 'info', 'exclude')
    await writeFile(exclude, 'v1\n')
    const cached = (read: string[], runtime: string[]) =>
      `export default { tasks: { t: {
        exec: { command: 'cat < ../../.git/info/exclude > out.txt',
          sandbox: { allow: { read: ${JSON.stringify(read)}, write: ['out.txt'] } } },
        cache: true,
        inputs: { files: ['src/**'], runtime: ${JSON.stringify(runtime)} },
        outputs: { files: ['out.txt'] },
      } } }\n`
    const app = await addProject(root, 'app', { config: cached(['.'], []) })
    const t = async () => (await run({ cwd: root, tasks: ['t'], log: quiet })).outcomes[0]
    const [line] = (await t())?.sandbox?.lines ?? []
    expect(line).toEndWith(
      "key what it holds: `inputs: { runtime: ['cat ../../.git/info/exclude'] }`.",
    )
    await writeFile(
      path.join(app, 'vx.config.mjs'),
      cached(['.', '../../.git/info/exclude'], ['cat ../../.git/info/exclude']),
    )
    expect((await t())?.status).toBe('success')
    await writeFile(exclude, 'v2\n')
    expect((await t())?.status).toBe('success')
    expect(await Bun.file(path.join(app, 'out.txt')).text()).toBe('v2\n')
  })

  // A project in a submodule reads its HEAD in `.git/modules/<path>`: the
  // note keyed it by `cat`, which holds only the branch, so a commit there
  // replayed the old output.
  it('keys a submodule git dir HEAD by the commit and grants its git dir', async () => {
    git(root, 'init', '-q')
    const cached = (read: string[], runtime: string[]) =>
      `export default { tasks: { t: {
        exec: { command: 'git log -1 --format=%s > out.txt',
          sandbox: { allow: { read: ${JSON.stringify(read)}, write: ['out.txt'] } } },
        cache: true,
        inputs: { files: ['src/**'], runtime: ${JSON.stringify(runtime)} },
        outputs: { files: ['out.txt'] },
      } } }\n`
    const app = await addProject(root, 'app', { config: cached(['.'], []) })
    await mkdir(path.join(root, '.git', 'modules', 'packages'), { recursive: true })
    git(
      app,
      'init',
      '-q',
      '--separate-git-dir',
      path.join(root, '.git', 'modules', 'packages', 'app'),
    )
    git(app, 'commit', '-q', '--allow-empty', '-m', 'one')
    const t = async () => (await run({ cwd: root, tasks: ['t'], log: quiet })).outcomes[0]
    const line = (await t())?.sandbox?.lines?.find((l) => l.includes('.git/modules'))
    expect(line).toEndWith(
      "grant it, e.g. `allow: { read: ['../../.git/modules/packages/app'] }`, and, if the " +
        "output depends on it, key what it reads there: `inputs: { runtime: ['git rev-parse HEAD'] }`.",
    )
    await writeFile(
      path.join(app, 'vx.config.mjs'),
      cached(['.', '../../.git/modules/packages/app'], ['git rev-parse HEAD']),
    )
    expect((await t())?.status).toBe('success')
    git(app, 'commit', '-q', '--allow-empty', '-m', 'two')
    expect((await t())?.status).toBe('success')
    expect(await Bun.file(path.join(app, 'out.txt')).text()).toBe('two\n')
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

  // Another task's output, read with no edge: the note told a cached task
  // to key it in `inputs.workspaceFiles`, which `vx lock` refuses, and a
  // follower of the note looped (2026-12-10). The edge keys it.
  const HID = (paths: string, grant: string, key = '') =>
    `vx: the sandbox hid paths outside the project that exist on this machine, which are ` +
    `not reported as violations: ${paths}. If the task reads one, grant it, e.g. ` +
    `\`allow: { read: ['${grant}'] }\`${key}.`
  const EDGE =
    "vx: the task read another task's declared output: ../lib/out/x.txt (lib#build's). If " +
    'its output depends on them, depend on lib#build (`dependsOn`): that edge keys them, ' +
    'and `vx lock` refuses them in inputs without it.'
  const others = async (command: string, dependsOn: string[] = []) => {
    await addProject(root, 'lib', {
      config: `export default { tasks: { build: {
        exec: { command: 'mkdir -p out && echo L > out/x.txt' },
        cache: true, inputs: { files: [] }, outputs: { files: ['out/**'] },
      } } }\n`,
    })
    await addProject(root, 'app', {
      config: `export default { tasks: { t: {
        exec: { command: ${JSON.stringify(command)},
          sandbox: { allow: { read: ['.'], write: ['out.txt'] } } },
        dependsOn: ${JSON.stringify(dependsOn)},
        cache: true, inputs: { files: ['src/**'] }, outputs: { files: ['out.txt'] },
      } } }\n`,
    })
    expect((await run({ cwd: root, tasks: ['lib#build'], log: quiet })).outcomes[0]?.status).toBe(
      'success',
    )
    const r = await run({ cwd: root, tasks: ['app#t'], log: quiet })
    const t = r.outcomes.find((o) => o.node.id === 'app#t')
    return [t?.status, t?.sandbox?.lines ?? []]
  }
  const x = () => `${root}/packages/lib/out/x.txt`

  it("names the edge, not a key entry, for another task's output", async () => {
    expect(await others('cat < ../lib/out/x.txt > out.txt')).toEqual([
      'failed',
      [HID(x(), '../lib/out/x.txt'), EDGE],
    ])
  })

  it("names the edge beside a pass that read another task's output", async () => {
    expect(await others('(cat < ../lib/out/x.txt || true) > out.txt')).toEqual([
      'success',
      [HID(x(), '../lib/out/x.txt'), EDGE],
    ])
  })

  it('keys a plain file read beside one, with the grant of that file', async () => {
    expect(
      await others('(cat ../lib/out/x.txt ../../tsconfig.base.json || true) > out.txt'),
    ).toEqual([
      'success',
      [
        HID(
          `${x()}, ${root}/tsconfig.base.json`,
          '../../tsconfig.base.json',
          ", and, if the output depends on it, key it: `inputs: { workspaceFiles: ['tsconfig.base.json'] }`",
        ),
        EDGE,
      ],
    ])
  })

  it("names the edge for a link to another task's output", async () => {
    await symlink('packages/lib/out/x.txt', path.join(root, 'x.txt'))
    expect(await others('cat < ../../x.txt > out.txt')).toEqual([
      'failed',
      [HID(`${root}/x.txt`, '../../x.txt'), EDGE],
    ])
  })

  // The sandbox shows a dependency's output, and its edge keys it.
  it("CONTROL: a dependency's output is no hidden read", async () => {
    expect(await others('cat < ../lib/out/x.txt > out.txt', ['lib#build'])).toEqual(['success', []])
  })

  // A program a task ran loaded `libcjson.so.1` from a dependency's
  // dependency, found it hidden, took the system's older copy and passed
  // on the wrong library, named nowhere. A pass is named too, cached or not.
  it('is named beside a passing task too', async () => {
    expect(await outcome('cat < ../../tsconfig.base.json || true')).toEqual([
      'success',
      [
        `vx: the sandbox hid paths outside the project that exist on this machine, which are ` +
          `not reported as violations: ${root}/tsconfig.base.json. If the task reads one, grant ` +
          "it, e.g. `allow: { read: ['../../tsconfig.base.json'] }`.",
      ],
    ])
  })

  // `libcjson.so.1 -> libcjson.so.1.7.19`: the note named the target, whose
  // grant left the link hidden, so the same note came back.
  it('through a link names the link, whose grant shows it', async () => {
    await mkdir(path.join(root, 'lib'))
    await writeFile(path.join(root, 'lib/libx.so.1.2'), 'REAL\n')
    await symlink('libx.so.1.2', path.join(root, 'lib/libx.so.1'))
    expect(await outcome('cat < ../../lib/libx.so.1 || true')).toEqual([
      'success',
      [
        `vx: the sandbox hid paths outside the project that exist on this machine, which are ` +
          `not reported as violations: ${root}/lib/libx.so.1. If the task reads one, grant ` +
          "it, e.g. `allow: { read: ['../../lib/libx.so.1'] }`.",
      ],
    ])
    await addProject(root, 'app', {
      config: `export default { tasks: { t: { exec: {
        command: 'grep -q REAL ../../lib/libx.so.1',
        sandbox: { allow: { read: ['.', '../../lib/libx.so.1'] } },
      } } } }\n`,
    })
    const r = await run({ cwd: root, tasks: ['t'], log: quiet })
    expect([r.outcomes[0]?.status, r.outcomes[0]?.sandbox?.lines ?? []]).toEqual(['success', []])
  })

  it('through a folder link names the file as opened, whose grant shows it', async () => {
    await mkdir(path.join(root, 'real-shared'))
    await writeFile(path.join(root, 'real-shared/cfg.json'), 'REAL\n')
    await symlink('real-shared', path.join(root, 'shared'))
    expect(await outcome('cat < ../../shared/cfg.json || true')).toEqual([
      'success',
      [
        `vx: the sandbox hid paths outside the project that exist on this machine, which are ` +
          `not reported as violations: ${root}/shared/cfg.json. If the task reads one, grant ` +
          "it, e.g. `allow: { read: ['../../shared/cfg.json'] }`.",
      ],
    ])
    await addProject(root, 'app', {
      config: `export default { tasks: { t: { exec: {
        command: 'grep -q REAL ../../shared/cfg.json',
        sandbox: { allow: { read: ['.', '../../shared/cfg.json'] } },
      } } } }\n`,
    })
    const r = await run({ cwd: root, tasks: ['t'], log: quiet })
    expect([r.outcomes[0]?.status, r.outcomes[0]?.sandbox?.lines ?? []]).toEqual(['success', []])
  })

  // oxfmt asks git for ignore rules: every lint task in a worktree was
  // told to grant `.git` (a file there) and `.git/info/exclude`.
  it('CONTROL: the repository’s own data is not named on a pass', async () => {
    git(root, 'init', '-q')
    await writeFile(path.join(root, '.git/info/exclude'), '# x\n')
    expect(await outcome('cat < ../../.git/info/exclude || true')).toEqual(['success', []])
  })

  it('CONTROL: a link to a credential file is not named on a pass', async () => {
    await writeFile(path.join(root, '.env'), 'SECRET=1\n')
    await symlink('.env', path.join(root, 'local.cfg'))
    expect(await outcome('cat < ../../local.cfg || true')).toEqual(['success', []])
  })

  it('CONTROL: a path the host lacks too is the tool’s own miss', async () => {
    expect(await outcome('cat < ../../nope.json')).toEqual(['failed', []])
  })
})

// A folder above a grant lists only that grant on Linux (bwrap builds the
// path to it), so a tool that lists it finds nothing else and says so in
// its own words: `go test` in a module with `replace … => ../` saw no Go
// file in the parent module's folder and failed with no line from vx
// (uber-go/zap's exp, 2026-12-10). A failed task names such folders.
describe.skipIf(!available || process.platform !== 'linux')('a folder listed in part', () => {
  let root: string
  beforeEach(async () => {
    root = realpathSync(await makeWorkspace({ prefix: 'vx-listed-part-' }))
    await mkdir(path.join(root, 'lib'))
    await writeFile(path.join(root, 'lib', 'a.txt'), 'a\n')
    await writeFile(path.join(root, 'lib', 'b.txt'), 'b\n')
  })
  afterEach(() => rm(root, { recursive: true, force: true }))

  const outcome = async (command: string, read: string[], cache = false) => {
    await addProject(root, 'app', {
      config: `export default { tasks: { t: {
        exec: { command: ${JSON.stringify(command)}, sandbox: { allow: { read: ${JSON.stringify(read)} } } },
        ${cache ? "cache: true, inputs: { files: ['package.json'] }, outputs: { files: [] }," : ''}
      } } }\n`,
    })
    const r = await run({ cwd: root, tasks: ['t'], log: quiet })
    return [r.outcomes[0]?.status, r.outcomes[0]?.sandbox?.lines ?? []]
  }

  it('is named beside a failed task, with what it hid and the grant', async () => {
    expect(await outcome('ls ../../lib | grep -qx b.txt', ['.', '../../lib/a.txt'])).toEqual([
      'failed',
      [
        `vx: the task listed folders this sandbox shows only in part, so it saw nothing else ` +
          `there, and no violation names that: ${root}/lib (it hid b.txt). If the task reads ` +
          "what they hold, grant the folder, e.g. `allow: { read: ['../../lib'] }`.",
      ],
    ])
  })

  it('beside a cached task names the key entry too, and the grant applied passes', async () => {
    const [status, lines] = await outcome(
      'ls ../../lib | grep -qx b.txt',
      ['.', '../../lib/a.txt'],
      true,
    )
    expect([status, lines]).toEqual([
      'failed',
      [
        `vx: the task listed folders this sandbox shows only in part, so it saw nothing else ` +
          `there, and no violation names that: ${root}/lib (it hid b.txt). If the task reads ` +
          "what they hold, grant the folder, e.g. `allow: { read: ['../../lib'] }`, and, if the " +
          "output depends on it, key it: `inputs: { workspaceFiles: ['lib/**'] }`.",
      ],
    ])
    expect(await outcome('ls ../../lib | grep -qx b.txt', ['.', '../../lib'])).toEqual([
      'success',
      [],
    ])
  })

  it('CONTROL: never beside a passing task', async () => {
    expect(await outcome('ls ../../lib', ['.', '../../lib/a.txt'])).toEqual(['success', []])
  })

  // An agent applies a suggested grant as given, and the root's reads
  // every project: a walk up that listed the root gets none.
  it('names the workspace root it listed with no grant for it', async () => {
    const [status, lines] = await outcome('ls ../.. | grep -qx lib', ['.'])
    expect(status).toBe('failed')
    expect(lines).toHaveLength(1)
    expect((lines as string[])[0]).toStartWith(
      `vx: the task listed folders this sandbox shows only in part, so it saw nothing else ` +
        `there, and no violation names that: ${root} (it hid `,
    )
    expect((lines as string[])[0]).toEndWith(
      'If the task reads what they hold, grant what it reads there.',
    )
  })

  it('CONTROL: a folder a glob grant shows whole is not named', async () => {
    await mkdir(path.join(root, 'lib', 'sub'))
    await writeFile(path.join(root, 'lib', 'sub', 'c.txt'), 'c\n')
    expect(await outcome('ls ../../lib && false', ['.', '../../lib/**/*.txt'])).toEqual([
      'failed',
      [],
    ])
  })

  // Following its first fix line (`read: ['go.mod']`), `go build ./...`
  // listed the project, found no package, built nothing and passed, cached
  // under a key folding every Go file.
  const hollow = async (read: string[], cache = true) => {
    const app = await addProject(root, 'app', {
      config: `export default { tasks: { t: {
        exec: { command: 'ls > /dev/null', sandbox: { allow: { read: ${JSON.stringify(read)} } } },
        cache: ${cache}, inputs: { files: ['src/**', 'package.json'] }, outputs: { files: [] },
      } } }\n`,
    })
    await mkdir(path.join(app, 'src'))
    await writeFile(path.join(app, 'src', 'main.go'), 'package main\n')
    const r = await run({ cwd: root, tasks: ['t'], log: quiet })
    return [r.outcomes[0]?.status, r.outcomes[0]?.sandbox?.lines ?? []]
  }

  it('is named beside a cached pass that listed its project and missed keyed files', async () => {
    expect(await hollow(['package.json'])).toEqual([
      'success',
      [
        `vx: the task passed after listing folders this sandbox shows only in part, which hid ` +
          `its inputs, so it never saw them and the pass may be hollow: ` +
          `${root}/packages/app (it hid src). If the task reads what they hold, grant the ` +
          "folder, e.g. `allow: { read: ['.'] }`.",
      ],
    ])
  })

  // A test task is often uncached: green having tested nothing is the same
  // miss. vx keys no file list for it, so it is resolved when asked.
  it('is named beside an uncached pass by its input files', async () => {
    expect(await hollow(['package.json'], false)).toEqual([
      'success',
      [
        `vx: the task passed after listing folders this sandbox shows only in part, which hid ` +
          `its inputs, so it never saw them and the pass may be hollow: ` +
          `${root}/packages/app (it hid src). If the task reads what they hold, grant the ` +
          "folder, e.g. `allow: { read: ['.'] }`.",
      ],
    ])
  })

  // vitest under `read: ['src/**']`, inputs `src/**`: it listed its project,
  // never saw `test/`, passed and was cached, its failing test never run.
  const alike = async (files: Record<string, string>) => {
    await addProject(root, 'app', {
      config: `export default { tasks: { t: {
        exec: { command: 'ls > /dev/null', sandbox: { allow: { read: ['src/**', 'package.json'] } } },
        cache: true, inputs: { files: ['src/**', 'package.json'] }, outputs: { files: [] },
      },
      b: { exec: { command: 'true' }, cache: true, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] } },
      c: { exec: { command: 'true' }, cache: true, inputs: { files: ['src/**'] }, outputs: { files: ['gen/*.go'] } },
      } }\n`,
      files: { 'src/main.go': 'package main\n', ...files },
    })
    const r = await run({ cwd: root, tasks: ['app#t'], log: quiet })
    return [r.outcomes[0]?.status, r.outcomes[0]?.sandbox?.lines ?? []]
  }

  it('is named beside a pass that hid a folder of files like its inputs', async () => {
    expect(await alike({ 'test/main_test.go': 'package main\n' })).toEqual([
      'success',
      [
        `vx: the task passed after listing folders this sandbox shows only in part, which hid ` +
          `folders holding files like its inputs, so it never saw them and the pass may be ` +
          `hollow: ${root}/packages/app (it hid test). If the task reads what they hold, grant ` +
          "them, e.g. `allow: { read: ['test/'] }`, and, if the output depends on it, key it: " +
          "`inputs: { files: ['test/**'] }`.",
      ],
    ])
  })

  it('CONTROL: a root task names no nested project it hid', async () => {
    await addProject(root, 'app', { files: { 'src/main.go': '' } })
    await mkdir(path.join(root, 'lib', 'sub'), { recursive: true })
    await writeFile(path.join(root, 'lib', 'sub', 'a.go'), '')
    await writeFile(
      path.join(root, 'vx.config.mjs'),
      `export default { tasks: { t: {
        exec: { command: 'ls > /dev/null', sandbox: { allow: { read: ['lib/**', 'package.json'] } } },
        cache: true, inputs: { files: ['lib/**', 'package.json'] }, outputs: { files: [] },
      } } }\n`,
    )
    const r = await run({ cwd: root, tasks: ['t'], log: quiet })
    expect([r.outcomes[0]?.status, r.outcomes[0]?.sandbox?.lines ?? []]).toEqual(['success', []])
  })

  it('CONTROL: a hidden file, another kind, a dot folder or an output, a glob one too, names nothing', async () => {
    expect(
      await alike({
        'notes.go': '',
        'docs/a.md': '',
        '.ci/a.go': '',
        'node_modules/x/a.go': '',
        'dist/a.go': '',
        'gen/a.go': '',
      }),
    ).toEqual(['success', []])
  })

  it('CONTROL: an uncached pass that hid no input file names nothing', async () => {
    const app = await addProject(root, 'app', {
      config: `export default { tasks: { t: {
        exec: { command: 'ls src > /dev/null; ls > /dev/null', sandbox: { allow: { read: ['package.json', 'src/main.go'] } } },
        inputs: { files: ['**/*.go', '!src/gen/**', 'package.json'] },
      } } }\n`,
      files: { 'src/main.go': '', 'src/gen/g.go': '', 'docs/notes.md': '' },
    })
    expect(app).toBeTruthy()
    const r = await run({ cwd: root, tasks: ['t'], log: quiet })
    expect([r.outcomes[0]?.status, r.outcomes[0]?.sandbox?.lines ?? []]).toEqual(['success', []])
  })

  it('names the workspace root project with no grant for it on a pass', async () => {
    await writeFile(
      path.join(root, 'vx.config.mjs'),
      `export default { tasks: { t: {
        exec: { command: 'ls > /dev/null', sandbox: { allow: { read: ['package.json'] } } },
        cache: true, inputs: { files: ['lib/**'] }, outputs: { files: [] },
      } } }\n`,
    )
    const r = await run({ cwd: root, tasks: ['t'], log: quiet })
    const lines = r.outcomes[0]?.sandbox?.lines ?? []
    expect([r.outcomes[0]?.status, lines.length]).toEqual(['success', 1])
    expect(lines[0]).toStartWith(`vx: the task passed after listing folders`)
    expect(lines[0]).toContain(`${root} (it hid lib)`)
    expect(lines[0]).toEndWith('If the task reads what they hold, grant what it reads there.')
  })

  it('CONTROL: a cached pass that saw its project whole names nothing', async () => {
    expect(await hollow(['.'])).toEqual(['success', []])
  })

  it('CONTROL: a folder granted whole is not named beside a failure', async () => {
    expect(await outcome('ls ../../lib && false', ['.', '../../lib'])).toEqual(['failed', []])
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

  // `vx run build --all` prints no passing task's frame, so that note was
  // never seen and the footer read clean (vite missing a root
  // `postcss.config.js`, 2026-12-09). It is the run's warning now.
  it.skipIf(process.platform !== 'linux')(
    'a pass that names a hidden file warns, in a run of many tasks too',
    async () => {
      await addProject(root, 'app', {
        config: cached('(cat < ../../tsconfig.base.json || echo fallback) > out.txt', ['.'], []),
      })
      await addProject(root, 'lib', { config: cached('echo ok > out.txt', ['.'], []) })
      const warned: string[] = []
      const r = await run({
        cwd: root,
        tasks: ['t'],
        log: { ...quiet, warn: (l: string) => warned.push(l) },
      })
      expect(r.outcomes.map((o) => o.status)).toEqual(['success', 'success'])
      expect(warned.filter((l) => l.includes('sandbox'))).toEqual([
        `[vx] app#t: the sandbox hid paths outside the project that exist on this machine, which ` +
          `are not reported as violations: ${root}/tsconfig.base.json. If the task reads one, grant ` +
          "it, e.g. `allow: { read: ['../../tsconfig.base.json'] }`, and, if the output depends " +
          "on it, key it: `inputs: { workspaceFiles: ['tsconfig.base.json'] }`.",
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

// A stat no trace records leaves no violation: what vx says then comes
// from the sandbox alone (the cwd it lists empty), never the tool's words.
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
  // looks without following links.
  const tsc = (file: string, to = '') =>
    `ls -d ${file} >/dev/null 2>&1 || { echo "error TS5058: The specified path does not exist: '${file}'." ${to}; exit 1; }`

  // Ubuntu 26's cat (uutils) statx-es a file and, on ENOENT, never opens
  // it: `cat cfg || echo default` passed and cached the fallback. A stat
  // that follows links is reported as a refused read, as an open is.
  it.each([
    ['test -e', '[ -e tsconfig.json ] || echo default'],
    ['stat -L', 'stat -L tsconfig.json >/dev/null 2>&1 || echo default'],
    // vite's tsconfig lookup lstats `../../tsconfig.build.json`, meets
    // ENOENT and never opens it: the task failed named nowhere (hono,
    // 2026-12-10). An lstat is observed too.
    ['ls -d', 'ls -d tsconfig.json >/dev/null 2>&1 || echo default'],
    // The old `lstat` call itself, which glibc no longer makes.
    ...(process.arch === 'x64'
      ? [
          [
            'lstat(2)',
            `perl -e '$p = "tsconfig.json"; $b = "\\0" x 256; exit(syscall(6, $p, $b) == -1)' || echo default`,
          ],
        ]
      : []),
  ])('a fallback past a hidden file fails: %s', async (_, command) => {
    const [status, lines] = await outcome(command)
    expect(status).toBe('failed')
    expect((lines as string[]).join('\n')).toMatch(/stat.*tsconfig\.json\) = -1 ENOENT/)
  })

  it('CONTROL: an lstat of a link whose target is hidden is no refusal', async () => {
    await addProject(root, 'app', {
      config: `export default { tasks: { t: { exec: {
        command: 'ls -d src/lnk && echo seen',
        sandbox: { allow: { read: ['src/'] } },
      } } } }\n`,
      files: { 'tsconfig.json': '{}\n', 'src/a.ts': '' },
    })
    await symlink('../tsconfig.json', path.join(root, 'packages/app/src/lnk'))
    const r = await run({ cwd: root, tasks: ['t'], log: quiet })
    expect([r.outcomes[0]?.status, r.outcomes[0]?.sandbox?.lines ?? []]).toEqual(['success', []])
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

  // A write grant's bind reads too: the cwd lists whole, so no note said
  // it lists empty.
  it('says nothing of the cwd when a write grant covers it', async () => {
    expect(await outcome(tsc('tsconfig.other.json'), "{ allow: { write: ['.'] } }")).toEqual([
      'failed',
      [],
    ])
  })

  // `node --test` under `sandbox: {}` listed its cwd empty, found no test
  // file, exited 0, and the hollow pass was saved under a key folding
  // files it never saw: nothing said so.
  it.each([
    ['{}', true],
    ["{ allow: { read: ['.'] } }", false],
    ["{ allow: { read: ['src/'] } }", false],
    // A write grant's bind reads too: the task read its sources.
    ["{ allow: { write: ['.'] } }", false],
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
})
