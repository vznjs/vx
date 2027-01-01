// A key folds each dependency's input key, never its bytes. An edit to a
// dependency's input while its dependant ran (an editor, a sibling task
// writing there) let the dependant build from bytes no key names, and the
// save filed them under the dependency's old key: once the edit was undone,
// every later hit replayed the edited build under a green run.

import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, spyOn } from 'bun:test'
import type { RemoteCacheLayer } from '../src/cache/index.js'
import { KeyedTasks } from '../src/orchestrator/upstream-inputs.js'
import type { Logger } from '../src/report/index.js'
import { run } from './helpers/orchestrator.js'
import { addProject, git, makeWorkspace } from './helpers/workspace.js'
import { warnOnMove } from './helpers/warn-on-move.js'

warnOnMove()

let root: string
let marks: string
let status: string[]
const logger: Logger = {
  status: (line) => status.push(line),
  taskStdout: () => {},
  taskStderr: () => {},
  taskComplete: () => {},
}

beforeEach(async () => {
  root = await makeWorkspace({ prefix: 'vx-upstream-input-', edges: { app: ['lib'] } })
  marks = await mkdtemp(path.join(os.tmpdir(), 'vx-upstream-input-marks-'))
  status = []
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
  await rm(marks, { recursive: true, force: true })
})

it("a dependency's input edited while the dependant runs leaves the dependant unsaved", async () => {
  const lib = await addProject(root, 'lib', {
    config: `export default { tasks: { build: {
      exec: { command: 'true' },
      inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true,
    } } }`,
    files: { 'src/a': 'A\n' },
  })
  // app reads lib's source itself, as a bundler resolving a workspace package does.
  const app = await addProject(root, 'app', {
    config: `export default { tasks: { build: {
      exec: { command: 'touch ${marks}/started && while [ ! -f ${marks}/go ]; do sleep 0.01; done && mkdir -p dist && cat ../lib/src/a > dist/o' },
      dependsOn: ['^build'], inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
    files: { 'src/a': 'x\n' },
  })
  const running = run({ cwd: root, tasks: ['build'], log: logger })
  while (!existsSync(path.join(marks, 'started'))) await Bun.sleep(5)
  await writeFile(path.join(lib, 'src/a'), 'B\n')
  await writeFile(path.join(marks, 'go'), '')
  expect((await running).ok).toBe(true)
  expect(await readFile(path.join(app, 'dist/o'), 'utf8')).toBe('B\n')
  expect(status.some((l) => l.includes('app#build') && l.includes('packages/lib/src/a'))).toBe(true)

  // The edit undone. Before the fix: app#build hit and restored B.
  await writeFile(path.join(lib, 'src/a'), 'A\n')
  await rm(path.join(app, 'dist'), { recursive: true })
  expect((await run({ cwd: root, tasks: ['build'], log: logger })).ok).toBe(true)
  expect(await readFile(path.join(app, 'dist/o'), 'utf8')).toBe('A\n')
}, 30_000)

for (const warm of [false, true])
  it(`a no-op dependency's input deleted mid-run leaves its dependant unsaved${warm ? ' (warm)' : ''}`, async () => {
    // A branch switch mid-run deletes lib's b. lib's gate, which may write
    // anywhere in lib, drops the run's git snapshot of lib as it ends; app
    // lists lib#src's inputs after that, from the tree without b. Before the
    // fix app saved its build without b under the key that folded b, and the
    // switch back replayed it. Warm, lib#src's key comes from the fold memo,
    // which resolves no file.
    const lib = await addProject(root, 'lib', {
      config: `export default { tasks: {
      gate: { exec: { command: 'touch ${marks}/started && while [ ! -f ${marks}/go ]; do sleep 0.01; done' }, inputs: { files: [] } },
      src: { inputs: { files: ['src/**'] } },
    } }`,
      files: { 'src/a': 'A\n', 'src/b': 'B\n' },
    })
    const app = await addProject(root, 'app', {
      config: `export default { tasks: { build: {
      exec: { command: 'mkdir -p dist && cat ../lib/src/* > dist/o' },
      dependsOn: ['lib#src', 'lib#gate'], inputs: { files: ['src/**'], tasks: ['lib#src'] },
      outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
      files: { 'src/a': 'x\n' },
    })
    git(root, 'add', '-A')
    git(root, 'commit', '-qm', 'init')
    if (warm) {
      await writeFile(path.join(marks, 'go'), '')
      expect((await run({ cwd: root, tasks: ['app#build'], log: logger })).ok).toBe(true)
      await rm(path.join(marks, 'go'))
      await rm(path.join(marks, 'started'))
      await writeFile(path.join(app, 'src/a'), 'y\n')
    }
    const running = run({ cwd: root, tasks: ['app#build'], log: logger })
    while (!existsSync(path.join(marks, 'started'))) await Bun.sleep(5)
    git(root, 'rm', '-q', path.join(lib, 'src/b'))
    await writeFile(path.join(marks, 'go'), '')
    expect((await running).ok).toBe(true)
    expect(await readFile(path.join(app, 'dist/o'), 'utf8')).toBe('A\n')

    git(root, 'checkout', '-q', 'HEAD', '--', path.join(lib, 'src/b'))
    await rm(path.join(app, 'dist'), { recursive: true })
    expect((await run({ cwd: root, tasks: ['app#build'], log: logger })).ok).toBe(true)
    expect(await readFile(path.join(app, 'dist/o'), 'utf8')).toBe('A\nB\n')
  }, 30_000)

// A warm run takes lib#src's key from the fold memo, so the dependant is
// the first to list its files, after the delete: an untracked file gone from
// disk drops out of the listing while the run's snapshot, the one the key
// listed, still names it. The gone check compared only snapshots and let the
// save through.
it("a no-op dependency's input unstaged from the index, deleted mid-run on a warm run leaves its dependant unsaved", async () => {
  await addProject(root, 'gate', {
    config: `export default { tasks: { gate: {
      exec: { command: 'if [ -f ${marks}/wait ]; then touch ${marks}/started; while [ ! -f ${marks}/go ]; do sleep 0.01; done; fi; cp g.txt gate.out' },
      inputs: { files: ['g.txt'] }, outputs: { files: ['gate.out'] }, cache: true,
    } } }`,
    files: { 'g.txt': '1\n' },
  })
  const lib = await addProject(root, 'lib', {
    config: `export default { tasks: { src: { inputs: { files: ['src/**'] } } } }`,
    files: { 'src/a': 'A\n', 'src/b': 'b0\n' },
  })
  const app = await addProject(root, 'app', {
    config: `export default { tasks: { build: {
      exec: { command: 'mkdir -p dist && cat ../lib/src/* > dist/o' },
      dependsOn: ['lib#src', 'gate#gate'], inputs: { files: ['src/**'], tasks: ['lib#src'] },
      outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
    files: { 'src/a': 'x\n' },
  })
  await writeFile(path.join(root, '.gitignore'), 'gate.out\ndist/\n.vx/cache/\n')
  git(root, 'add', '-A')
  git(root, 'commit', '-qm', 'init')
  // `D ` and `??` at once: git's index dropped it, the disk keeps it.
  git(root, 'rm', '-q', '--cached', path.join(lib, 'src/b'))
  await writeFile(path.join(lib, 'src/b'), 'B\n')
  expect((await run({ cwd: root, tasks: ['app#build'], log: logger })).ok).toBe(true)
  expect(await readFile(path.join(app, 'dist/o'), 'utf8')).toBe('A\nB\n')

  await writeFile(path.join(root, 'packages/gate/g.txt'), '2\n')
  await writeFile(path.join(app, 'src/a'), 'y\n')
  await writeFile(path.join(marks, 'wait'), '')
  const running = run({ cwd: root, tasks: ['app#build'], log: logger })
  while (!existsSync(path.join(marks, 'started'))) await Bun.sleep(5)
  await rm(path.join(lib, 'src/b'))
  await writeFile(path.join(marks, 'go'), '')
  expect((await running).ok).toBe(true)
  expect(await readFile(path.join(app, 'dist/o'), 'utf8')).toBe('A\n')
  expect(status.join('\n')).toContain('`packages/lib/src/b`, an input of lib#src')

  await rm(path.join(marks, 'wait'))
  await writeFile(path.join(lib, 'src/b'), 'B\n')
  await rm(path.join(app, 'dist'), { recursive: true })
  expect((await run({ cwd: root, tasks: ['app#build'], log: logger })).ok).toBe(true)
  expect(await readFile(path.join(app, 'dist/o'), 'utf8')).toBe('A\nB\n')
}, 30_000)

it("a no-op dependency's edited tracked input deleted mid-run on a warm run leaves its dependant unsaved", async () => {
  await addProject(root, 'gate', {
    config: `export default { tasks: { gate: {
      exec: { command: 'if [ -f ${marks}/wait ]; then touch ${marks}/started; while [ ! -f ${marks}/go ]; do sleep 0.01; done; fi; cp g.txt gate.out' },
      inputs: { files: ['g.txt'] }, outputs: { files: ['gate.out'] }, cache: true,
    } } }`,
    files: { 'g.txt': '1\n' },
  })
  const lib = await addProject(root, 'lib', {
    config: `export default { tasks: { src: { inputs: { files: ['src/**'] } } } }`,
    files: { 'src/a': 'A\n', 'src/b': 'b0\n' },
  })
  const app = await addProject(root, 'app', {
    config: `export default { tasks: { build: {
      exec: { command: 'mkdir -p dist && cat ../lib/src/* > dist/o' },
      dependsOn: ['lib#src', 'gate#gate'], inputs: { files: ['src/**'], tasks: ['lib#src'] },
      outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
    files: { 'src/a': 'x\n' },
  })
  await writeFile(path.join(root, '.gitignore'), 'gate.out\ndist/\n.vx/cache/\n')
  git(root, 'add', '-A')
  git(root, 'commit', '-qm', 'init')
  await writeFile(path.join(lib, 'src/b'), 'B\n')
  expect((await run({ cwd: root, tasks: ['app#build'], log: logger })).ok).toBe(true)
  expect(await readFile(path.join(app, 'dist/o'), 'utf8')).toBe('A\nB\n')

  await writeFile(path.join(root, 'packages/gate/g.txt'), '2\n')
  await writeFile(path.join(app, 'src/a'), 'y\n')
  await writeFile(path.join(marks, 'wait'), '')
  const running = run({ cwd: root, tasks: ['app#build'], log: logger })
  while (!existsSync(path.join(marks, 'started'))) await Bun.sleep(5)
  await rm(path.join(lib, 'src/b'))
  await writeFile(path.join(marks, 'go'), '')
  expect((await running).ok).toBe(true)
  expect(await readFile(path.join(app, 'dist/o'), 'utf8')).toBe('A\n')
  expect(status.join('\n')).toContain('`packages/lib/src/b`, an input of lib#src')

  await rm(path.join(marks, 'wait'))
  await writeFile(path.join(lib, 'src/b'), 'B\n')
  await rm(path.join(app, 'dist'), { recursive: true })
  expect((await run({ cwd: root, tasks: ['app#build'], log: logger })).ok).toBe(true)
  expect(await readFile(path.join(app, 'dist/o'), 'utf8')).toBe('A\nB\n')
}, 30_000)

it("a no-op dependency's untracked input deleted mid-run on a warm run leaves its dependant unsaved", async () => {
  await addProject(root, 'gate', {
    config: `export default { tasks: { gate: {
      exec: { command: 'if [ -f ${marks}/wait ]; then touch ${marks}/started; while [ ! -f ${marks}/go ]; do sleep 0.01; done; fi; cp g.txt gate.out' },
      inputs: { files: ['g.txt'] }, outputs: { files: ['gate.out'] }, cache: true,
    } } }`,
    files: { 'g.txt': '1\n' },
  })
  const lib = await addProject(root, 'lib', {
    config: `export default { tasks: { src: { inputs: { files: ['src/**'] } } } }`,
    files: { 'src/a': 'A\n' },
  })
  const app = await addProject(root, 'app', {
    config: `export default { tasks: { build: {
      exec: { command: 'mkdir -p dist && cat ../lib/src/* > dist/o' },
      dependsOn: ['lib#src', 'gate#gate'], inputs: { files: ['src/**'], tasks: ['lib#src'] },
      outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
    files: { 'src/a': 'x\n' },
  })
  await writeFile(path.join(root, '.gitignore'), 'gate.out\ndist/\n.vx/cache/\n')
  git(root, 'add', '-A')
  git(root, 'commit', '-qm', 'init')
  await writeFile(path.join(lib, 'src/b'), 'B\n')
  expect((await run({ cwd: root, tasks: ['app#build'], log: logger })).ok).toBe(true)
  expect(await readFile(path.join(app, 'dist/o'), 'utf8')).toBe('A\nB\n')

  await writeFile(path.join(root, 'packages/gate/g.txt'), '2\n')
  await writeFile(path.join(app, 'src/a'), 'y\n')
  await writeFile(path.join(marks, 'wait'), '')
  const running = run({ cwd: root, tasks: ['app#build'], log: logger })
  while (!existsSync(path.join(marks, 'started'))) await Bun.sleep(5)
  await rm(path.join(lib, 'src/b'))
  await writeFile(path.join(marks, 'go'), '')
  expect((await running).ok).toBe(true)
  expect(await readFile(path.join(app, 'dist/o'), 'utf8')).toBe('A\n')
  expect(status.join('\n')).toContain('`packages/lib/src/b`, an input of lib#src')

  await rm(path.join(marks, 'wait'))
  await writeFile(path.join(lib, 'src/b'), 'B\n')
  await rm(path.join(app, 'dist'), { recursive: true })
  expect((await run({ cwd: root, tasks: ['app#build'], log: logger })).ok).toBe(true)
  expect(await readFile(path.join(app, 'dist/o'), 'utf8')).toBe('A\nB\n')
}, 30_000)

it("a no-op dependency's tracked input deleted before the run keeps its dependant saved", async () => {
  const lib = await addProject(root, 'lib', {
    // mk writes beside the deleted file while the run goes on.
    config: `export default { tasks: {
      src: { inputs: { files: ['*.txt'] } },
      mk: { exec: { command: 'mkdir -p out && echo x > out/x' }, inputs: { files: [] }, outputs: { files: ['out/**'] }, cache: true },
    } }`,
    files: { 'a.txt': 'A\n', 'old.txt': 'O\n' },
  })
  const app = await addProject(root, 'app', {
    config: `export default { tasks: { build: {
      exec: { command: 'mkdir -p dist && cat ../lib/*.txt > dist/o' },
      dependsOn: ['lib#src', 'lib#mk'], inputs: { files: ['src/**'], tasks: ['lib#src'] },
      outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
    files: { 'src/a': 'x\n' },
  })
  await writeFile(path.join(root, '.gitignore'), 'dist/\nout/\n.vx/cache/\n')
  git(root, 'add', '-A')
  git(root, 'commit', '-qm', 'init')
  // Unstaged: git still lists it, and its status says deleted.
  await rm(path.join(lib, 'old.txt'))
  await Bun.sleep(20)
  for (let i = 0; i < 2; i++) {
    expect((await run({ cwd: root, tasks: ['app#build'], log: logger })).ok).toBe(true)
    await rm(path.join(app, 'dist'), { recursive: true })
    await rm(path.join(lib, 'out'), { recursive: true })
  }
  expect(status.join('\n')).not.toContain('not saved')
  expect(status.join('\n')).not.toContain('changed after')
  expect((await run({ cwd: root, tasks: ['app#build'], log: logger })).ok).toBe(true)
  expect(await readFile(path.join(app, 'dist/o'), 'utf8')).toBe('A\n')
}, 30_000)

it('a no-op dependency keyed after its untracked input was deleted keeps its dependant saved', async () => {
  await addProject(root, 'gate', {
    config: `export default { tasks: { gate: {
      exec: { command: 'touch ${marks}/started && while [ ! -f ${marks}/go ]; do sleep 0.01; done; echo g > gate.out' },
      inputs: { files: [] }, outputs: { files: ['gate.out'] }, cache: true,
    } } }`,
  })
  // lib#src is keyed once the gate is done, after the delete: its key and the
  // build both lack b.
  const lib = await addProject(root, 'lib', {
    config: `export default { tasks: { src: { dependsOn: ['gate#gate'], inputs: { files: ['src/**'], tasks: [] } } } }`,
    files: { 'src/a': 'A\n' },
  })
  const app = await addProject(root, 'app', {
    config: `export default { tasks: { build: {
      exec: { command: 'mkdir -p dist && cat ../lib/src/* > dist/o' },
      dependsOn: ['lib#src'], inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
    files: { 'src/a': 'x\n' },
  })
  await writeFile(path.join(root, '.gitignore'), 'gate.out\ndist/\n.vx/cache/\n')
  git(root, 'add', '-A')
  git(root, 'commit', '-qm', 'init')
  await writeFile(path.join(lib, 'src/b'), 'B\n')
  const running = run({ cwd: root, tasks: ['app#build'], log: logger })
  while (!existsSync(path.join(marks, 'started'))) await Bun.sleep(5)
  await rm(path.join(lib, 'src/b'))
  await writeFile(path.join(marks, 'go'), '')
  expect((await running).ok).toBe(true)
  expect(await readFile(path.join(app, 'dist/o'), 'utf8')).toBe('A\n')
  expect(status.join('\n')).not.toContain('not saved')
}, 30_000)

it("a no-op dependency's input deleted before the run inside a nested repository keeps its dependant saved", async () => {
  const lib = await addProject(root, 'lib', {
    config: `export default { tasks: { src: { inputs: { files: ['vendor/**'] } } } }`,
  })
  const app = await addProject(root, 'app', {
    config: `export default { tasks: { build: {
      exec: { command: 'mkdir -p dist && cat ../lib/vendor/*.txt > dist/o' },
      dependsOn: ['lib#src'], inputs: { files: ['src/**'] },
      outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
    files: { 'src/a': 'x\n' },
  })
  await writeFile(path.join(root, '.gitignore'), 'dist/\nout/\n.vx/cache/\n')
  const vendor = path.join(lib, 'vendor')
  await Bun.write(path.join(vendor, 'a.txt'), 'A\n')
  await Bun.write(path.join(vendor, 'old.txt'), 'O\n')
  git(vendor, 'init', '-q')
  git(vendor, 'add', '-A')
  git(vendor, 'commit', '-qm', 'vendor')
  git(root, 'add', '-A')
  git(root, 'commit', '-qm', 'init')
  // Gone from the inner worktree only: the inner git still lists it.
  await rm(path.join(vendor, 'old.txt'))
  await Bun.sleep(20)
  for (let i = 0; i < 2; i++) {
    expect((await run({ cwd: root, tasks: ['app#build'], log: logger })).ok).toBe(true)
    await rm(path.join(app, 'dist'), { recursive: true })
  }
  expect(status.join('\n')).not.toContain('not saved')
  expect((await run({ cwd: root, tasks: ['app#build'], log: logger })).ok).toBe(true)
  expect(await readFile(path.join(app, 'dist/o'), 'utf8')).toBe('A\n')
}, 30_000)

it("a no-op dependency's workspace input deleted mid-run leaves its dependant unsaved", async () => {
  // The same switch on a workspace file: lib's gate declares a workspace
  // output, so its end drops the run's snapshot of the workspace root too.
  await addProject(root, 'lib', {
    config: `export default { tasks: {
      gate: {
        exec: { command: 'touch ${marks}/started && while [ ! -f ${marks}/go ]; do sleep 0.01; done && mkdir -p ../../gen && touch ../../gen/g' },
        inputs: { files: [] }, outputs: { files: [], workspaceFiles: ['gen/**'] },
      },
      src: { inputs: { files: [], workspaceFiles: ['shared/**'] } },
    } }`,
  })
  await Bun.write(path.join(root, 'shared/a'), 'A\n')
  await Bun.write(path.join(root, 'shared/b'), 'B\n')
  const app = await addProject(root, 'app', {
    config: `export default { tasks: { build: {
      exec: { command: 'mkdir -p dist && cat ../../shared/* > dist/o' },
      dependsOn: ['lib#src', 'lib#gate'], inputs: { files: ['src/**'], tasks: ['lib#src'] },
      outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
    files: { 'src/a': 'x\n' },
  })
  git(root, 'add', '-A')
  git(root, 'commit', '-qm', 'init')
  const running = run({ cwd: root, tasks: ['app#build'], log: logger })
  while (!existsSync(path.join(marks, 'started'))) await Bun.sleep(5)
  git(root, 'rm', '-q', path.join(root, 'shared/b'))
  await writeFile(path.join(marks, 'go'), '')
  expect((await running).ok).toBe(true)
  expect(await readFile(path.join(app, 'dist/o'), 'utf8')).toBe('A\n')

  git(root, 'checkout', '-q', 'HEAD', '--', path.join(root, 'shared/b'))
  await rm(path.join(app, 'dist'), { recursive: true })
  expect((await run({ cwd: root, tasks: ['app#build'], log: logger })).ok).toBe(true)
  expect(await readFile(path.join(app, 'dist/o'), 'utf8')).toBe('A\nB\n')
}, 30_000)

it("a no-op dependency's untracked workspace input deleted mid-run on a warm run leaves its dependant unsaved", async () => {
  await addProject(root, 'gate', {
    config: `export default { tasks: { gate: {
      exec: { command: 'if [ -f ${marks}/wait ]; then touch ${marks}/started; while [ ! -f ${marks}/go ]; do sleep 0.01; done; fi; cp g.txt gate.out' },
      inputs: { files: ['g.txt'] }, outputs: { files: ['gate.out'] }, cache: true,
    } } }`,
    files: { 'g.txt': '1\n' },
  })
  await addProject(root, 'lib', {
    config: `export default { tasks: { src: { inputs: { files: [], workspaceFiles: ['shared/**'] } } } }`,
  })
  await Bun.write(path.join(root, 'shared/a'), 'A\n')
  const app = await addProject(root, 'app', {
    config: `export default { tasks: { build: {
      exec: { command: 'mkdir -p dist && cat ../../shared/* > dist/o' },
      dependsOn: ['lib#src', 'gate#gate'], inputs: { files: ['src/**'], tasks: ['lib#src'] },
      outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
    files: { 'src/a': 'x\n' },
  })
  await writeFile(path.join(root, '.gitignore'), 'gate.out\ndist/\n.vx/cache/\n')
  git(root, 'add', '-A')
  git(root, 'commit', '-qm', 'init')
  await writeFile(path.join(root, 'shared/b'), 'B\n')
  expect((await run({ cwd: root, tasks: ['app#build'], log: logger })).ok).toBe(true)
  expect(await readFile(path.join(app, 'dist/o'), 'utf8')).toBe('A\nB\n')

  await writeFile(path.join(root, 'packages/gate/g.txt'), '2\n')
  await writeFile(path.join(app, 'src/a'), 'y\n')
  await writeFile(path.join(marks, 'wait'), '')
  const running = run({ cwd: root, tasks: ['app#build'], log: logger })
  while (!existsSync(path.join(marks, 'started'))) await Bun.sleep(5)
  await rm(path.join(root, 'shared/b'))
  await writeFile(path.join(marks, 'go'), '')
  expect((await running).ok).toBe(true)
  expect(await readFile(path.join(app, 'dist/o'), 'utf8')).toBe('A\n')

  await rm(path.join(marks, 'wait'))
  await writeFile(path.join(root, 'shared/b'), 'B\n')
  await rm(path.join(app, 'dist'), { recursive: true })
  expect((await run({ cwd: root, tasks: ['app#build'], log: logger })).ok).toBe(true)
  expect(await readFile(path.join(app, 'dist/o'), 'utf8')).toBe('A\nB\n')
}, 30_000)

it("a dependency's input edited under a deeper dependant never reaches the remote", async () => {
  // mid's save finds lib's input unmoved before app starts, so app's own save
  // has no window over lib: only the sweep once the graph is done finds the
  // edit. Its upload must wait for that sweep, or another machine replays it.
  await rm(root, { recursive: true, force: true })
  root = await makeWorkspace({
    prefix: 'vx-upstream-remote-',
    edges: { app: ['mid'], mid: ['lib'] },
  })
  const lib = await addProject(root, 'lib', {
    config: `export default { tasks: { build: {
      exec: { command: 'true' },
      inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true,
    } } }`,
    files: { 'src/a': 'A\n' },
  })
  await addProject(root, 'mid', {
    config: `export default { tasks: { build: {
      exec: { command: 'true' }, dependsOn: ['^build'],
      inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true,
    } } }`,
    files: { 'src/a': 'm\n' },
  })
  await addProject(root, 'app', {
    config: `export default { tasks: { build: {
      exec: { command: 'touch ${marks}/started && while [ ! -f ${marks}/go ]; do sleep 0.01; done && mkdir -p dist && cat ../lib/src/a > dist/o' },
      dependsOn: ['^build'], inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
    files: { 'src/a': 'x\n' },
  })
  const store = new Map<string, Uint8Array>()
  const remote: RemoteCacheLayer = {
    has: async (hash) => (store.has(hash) ? {} : null),
    get: async (hash) => {
      const bytes = store.get(hash)
      return bytes === undefined ? null : { body: new Blob([bytes]), durationMs: 1 }
    },
    put: async (hash, body) => {
      store.set(hash, new Uint8Array(await body.arrayBuffer()))
    },
  }
  const running = run({ cwd: root, tasks: ['build'], log: logger, remoteCache: remote })
  while (!existsSync(path.join(marks, 'started'))) await Bun.sleep(5)
  await writeFile(path.join(lib, 'src/a'), 'B\n')
  await writeFile(path.join(marks, 'go'), '')
  const first = await running
  expect(first.ok).toBe(true)
  expect(status.some((l) => l.includes('app#build') && l.includes('packages/lib/src/a'))).toBe(true)
  // The sweep drops every entry folding lib's moved key (mid's and app's):
  // only lib's went up. Before the fix app's, built over B under A's key, did too.
  expect(store.size).toBe(1)
}, 30_000)

it("a dependency's kept outputs a dependant rebuilt over an edit are dated before it", async () => {
  // `tsc -b` in app builds the lib it references: it read lib's source, the
  // editor saved, and it wrote lib's dist after the save. lib's next `tsc -b`
  // found dist newer than its source, passed as up to date, and saved the
  // old bytes under the edit's key.
  const build =
    'if [ -f dist/out ] && [ -n "$(find dist/out -newer src/a)" ]; then exit 0; fi; mkdir -p dist; cat src/a > dist/out'
  const lib = await addProject(root, 'lib', {
    config: `export default { tasks: { build: {
      exec: { command: '${build}' },
      inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'], clean: false }, cache: true,
    } } }`,
    files: { 'src/a': 'A\n' },
  })
  await addProject(root, 'app', {
    config: `export default { tasks: { build: {
      exec: { command: 'cat ../lib/src/a > ${marks}/read && touch ${marks}/started && while [ ! -f ${marks}/go ]; do sleep 0.01; done && cp ${marks}/read ../lib/dist/out && mkdir -p dist && cp ../lib/dist/out dist/o' },
      dependsOn: ['^build'], inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
    files: { 'src/a': 'x\n' },
  })
  const running = run({ cwd: root, tasks: ['build'], log: logger })
  while (!existsSync(path.join(marks, 'started'))) await Bun.sleep(5)
  await writeFile(path.join(lib, 'src/a'), 'B\n')
  await writeFile(path.join(marks, 'go'), '')
  expect((await running).ok).toBe(true)

  // Before the fix: `A`, saved under the key of `B`.
  expect((await run({ cwd: root, tasks: ['lib#build'], log: logger })).ok).toBe(true)
  expect(await readFile(path.join(lib, 'dist/out'), 'utf8')).toBe('B\n')
  await rm(path.join(lib, 'dist'), { recursive: true })
  expect((await run({ cwd: root, tasks: ['lib#build'], log: logger })).ok).toBe(true)
  expect(await readFile(path.join(lib, 'dist/out'), 'utf8')).toBe('B\n')
}, 30_000)

it("a dependency's kept outputs a killed dependant rebuilt over an edit are dated before it", async () => {
  // As above, but `--fail-fast` kills app once it has rewritten lib's dist.
  const build =
    'if [ -f dist/out ] && [ -n "$(find dist/out -newer src/a)" ]; then exit 0; fi; mkdir -p dist; cat src/a > dist/out'
  const lib = await addProject(root, 'lib', {
    config: `export default { tasks: { build: {
      exec: { command: '${build}' },
      inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'], clean: false }, cache: true,
    } } }`,
    files: { 'src/a': 'A\n' },
  })
  await addProject(root, 'app', {
    config: `export default { tasks: { build: {
      exec: { command: 'cat ../lib/src/a > ${marks}/read && touch ${marks}/started && while [ ! -f ${marks}/go ]; do sleep 0.01; done && cp ${marks}/read ../lib/dist/out && touch ${marks}/written && sleep 30' },
      dependsOn: ['^build'], inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
    files: { 'src/a': 'x\n' },
  })
  await addProject(root, 'z', {
    config: `export default { tasks: { build: {
      exec: { command: 'while [ ! -f ${marks}/written ]; do sleep 0.01; done; exit 1' },
    } } }`,
  })
  const running = run({ cwd: root, tasks: ['build'], log: logger, failFast: true })
  while (!existsSync(path.join(marks, 'started'))) await Bun.sleep(5)
  await writeFile(path.join(lib, 'src/a'), 'B\n')
  await writeFile(path.join(marks, 'go'), '')
  expect((await running).ok).toBe(false)

  // Before the fix: `A`, saved under the key of `B`.
  expect((await run({ cwd: root, tasks: ['lib#build'], log: logger })).ok).toBe(true)
  expect(await readFile(path.join(lib, 'dist/out'), 'utf8')).toBe('B\n')
}, 30_000)

it('a dependant that keeps its outputs over an unkeyed dependency is dated before its run', async () => {
  // `tsc -b` in app judges lib by lib's newest source: app built over lib's
  // dist while lib's source was edited mid-build, so lib withheld its save
  // and app (not saved, over lib's unkeyed key) kept a dist newer than the
  // edit. The next run rebuilt lib, app's `tsc -b` found itself up to date,
  // and its old dist was saved under the new key.
  const lib = await addProject(root, 'lib', {
    config: `export default { tasks: { build: {
      exec: { command: 'cat src/a > ${marks}/read && touch ${marks}/started && while [ ! -f ${marks}/go ]; do sleep 0.01; done && mkdir -p dist && cp ${marks}/read dist/out' },
      inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'], clean: false }, cache: true,
    } } }`,
    files: { 'src/a': 'A\n' },
  })
  const app = await addProject(root, 'app', {
    config: `export default { tasks: { build: {
      exec: { command: 'if [ -f dist/o ] && [ -z "$(find ../lib/src/a src/a -newer dist/o)" ]; then exit 0; fi; mkdir -p dist && cp ../lib/dist/out dist/o' },
      dependsOn: ['^build'], inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'], clean: false }, cache: true,
    } } }`,
    files: { 'src/a': 'x\n' },
  })
  const running = run({ cwd: root, tasks: ['build'], log: logger })
  while (!existsSync(path.join(marks, 'started'))) await Bun.sleep(5)
  await writeFile(path.join(lib, 'src/a'), 'B\n')
  await Bun.sleep(20)
  await writeFile(path.join(marks, 'go'), '')
  expect((await running).ok).toBe(true)
  expect(await readFile(path.join(app, 'dist/o'), 'utf8')).toBe('A\n')

  // Before the fix: `A`, as app's check found its dist newer than lib's source.
  expect((await run({ cwd: root, tasks: ['build'], log: logger })).ok).toBe(true)
  expect(await readFile(path.join(lib, 'dist/out'), 'utf8')).toBe('B\n')
  expect(await readFile(path.join(app, 'dist/o'), 'utf8')).toBe('B\n')
}, 30_000)

it("a codegen output its dependency restored before a hit's key leaves that hit's dependant saved", async () => {
  // gen -> build (keys gen's bytes, `inputs.tasks: []`) -> test. Back on a
  // cached source, gen and build restore: gen/g was written after git's
  // listing, before build's key, and build's key hashed those bytes.
  const app = await addProject(root, 'app', {
    config: `export default { tasks: {
      gen: { exec: { command: 'mkdir -p gen && cat src/a > gen/g' },
        inputs: { files: ['src/**'] }, outputs: { files: ['gen/'] }, cache: true },
      build: { exec: { command: 'mkdir -p out && cat gen/g > out/o' }, dependsOn: ['gen'],
        inputs: { files: ['gen/**'], tasks: [] }, outputs: { files: ['out/'] }, cache: true },
      test: { exec: { command: 'cat t > r' }, dependsOn: ['build'],
        inputs: { files: ['t'] }, outputs: { files: ['r'] }, cache: true },
    } }`,
    files: { 'src/a': '0\n', t: 't0\n' },
  })
  const tasks = ['app#test']
  expect((await run({ cwd: root, tasks, log: logger })).ok).toBe(true)
  await writeFile(path.join(app, 'src/a'), '1\n')
  expect((await run({ cwd: root, tasks, log: logger })).ok).toBe(true)
  await writeFile(path.join(app, 'src/a'), '0\n')
  await writeFile(path.join(app, 't'), 't1\n')
  status = []
  expect((await run({ cwd: root, tasks, log: logger })).ok).toBe(true)
  // Before the fix: "`packages/app/gen/g`, an input of app#build, changed after
  // that task's key was taken while app#test ran", and test was not saved.
  expect(status.filter((l) => l.includes('changed after'))).toEqual([])
  const again = await run({ cwd: root, tasks, log: logger })
  // Saved: the next run does not run it again.
  expect(again.outcomes.find((o) => o.node.id === 'app#test')?.status).toBe('cache-hit')
}, 30_000)

for (const lib of ['ran', 'hit'] as const) {
  it(`a file new to a dependency's globs (${lib}) while the dependant runs leaves it unsaved`, async () => {
    // An added file moves no file the key listed: only the dependency's own
    // re-check looked for one, never a dependant's save.
    const libDir = await addProject(root, 'lib', {
      config: `export default { tasks: { build: {
        exec: { command: 'true' },
        inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true,
      } } }`,
      files: { 'src/a': 'A\n' },
    })
    const app = await addProject(root, 'app', {
      config: `export default { tasks: { build: {
        exec: { command: 'touch ${marks}/started && while [ ! -f ${marks}/go ]; do sleep 0.01; done && mkdir -p dist && cat ../lib/src/* > dist/o' },
        dependsOn: ['^build'], inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
      } } }`,
      files: { 'src/a': 'x\n' },
    })
    if (lib === 'hit') expect((await run({ cwd: root, tasks: ['lib#build'] })).ok).toBe(true)
    const running = run({ cwd: root, tasks: ['build'], log: logger })
    while (!existsSync(path.join(marks, 'started'))) await Bun.sleep(5)
    await writeFile(path.join(libDir, 'src/b'), 'B\n')
    await writeFile(path.join(marks, 'go'), '')
    expect((await running).ok).toBe(true)
    expect(await readFile(path.join(app, 'dist/o'), 'utf8')).toBe('A\nB\n')
    expect(status.some((l) => l.includes('app#build') && l.includes('packages/lib/src/b'))).toBe(
      true,
    )

    // The file gone again. Before the fix: app#build hit and restored A and B.
    await rm(path.join(libDir, 'src/b'))
    await rm(path.join(app, 'dist'), { recursive: true })
    expect((await run({ cwd: root, tasks: ['build'], log: logger })).ok).toBe(true)
    expect(await readFile(path.join(app, 'dist/o'), 'utf8')).toBe('A\n')
  }, 30_000)
}

for (const how of ['rm', 'mv'] as const) {
  it(`an untracked input of a dependency hit gone (${how}) while the dependant runs leaves it unsaved`, async () => {
    // The hit's inputs were listed again at the dependant's save, after the
    // file went: nothing named it, so nothing saw it gone.
    const libDir = await addProject(root, 'lib', {
      config: `export default { tasks: { build: {
        exec: { command: 'true' },
        inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true,
      } } }`,
      files: { 'src/a': 'A\n' },
    })
    const app = await addProject(root, 'app', {
      config: `export default { tasks: { build: {
        exec: { command: 'touch ${marks}/started && while [ ! -f ${marks}/go ]; do sleep 0.01; done && mkdir -p dist && cat ../lib/src/* > dist/o' },
        dependsOn: ['^build'], inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
      } } }`,
      files: { 'src/a': 'x\n' },
    })
    await writeFile(path.join(libDir, 'src/u'), 'U\n')
    expect((await run({ cwd: root, tasks: ['lib#build'] })).ok).toBe(true)
    const running = run({ cwd: root, tasks: ['build'], log: logger })
    while (!existsSync(path.join(marks, 'started'))) await Bun.sleep(5)
    if (how === 'rm') await rm(path.join(libDir, 'src/u'))
    else await rename(path.join(libDir, 'src/u'), path.join(libDir, 'src/v'))
    await writeFile(path.join(marks, 'go'), '')
    expect((await running).ok).toBe(true)

    // Back as it was keyed. Before the fix: app#build hit and restored A alone.
    if (how === 'mv') await rm(path.join(libDir, 'src/v'))
    await writeFile(path.join(libDir, 'src/u'), 'U\n')
    await rm(path.join(app, 'dist'), { recursive: true })
    expect((await run({ cwd: root, tasks: ['build'], log: logger })).ok).toBe(true)
    expect(await readFile(path.join(app, 'dist/o'), 'utf8')).toBe('A\nU\n')
  }, 30_000)
}

// An uncached codegen writes into its project's build inputs (`inputs.tasks`
// leaves it out, so build keys the bytes). Its outputs were marked only by
// the clean before its command, so the write after it read as a move under
// build's key, and every dependant of build stayed unsaved on every run.
it("an uncached codegen's write into a dependency's inputs leaves the dependant saved", async () => {
  await addProject(root, 'lib', {
    config: `export default { tasks: {
      gen: { exec: { command: 'sleep 0.1 && cat schema > src/gen.txt' }, inputs: { files: ['schema'] }, outputs: { files: ['src/gen.txt'] } },
      build: {
        exec: { command: 'mkdir -p dist && cat src/* > dist/o' }, dependsOn: ['gen'],
        inputs: { files: ['src/**'], tasks: ['*', '^*', '!gen'] }, outputs: { files: ['dist/**'] }, cache: true,
      },
    } }`,
    files: { schema: 'S\n', 'src/a': 'A\n' },
  })
  const app = await addProject(root, 'app', {
    config: `export default { tasks: { build: {
      exec: { command: 'mkdir -p dist && cat src/a ../lib/dist/o > dist/o' },
      dependsOn: ['^build'], inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
    files: { 'src/a': 'x\n' },
  })
  git(root, 'add', '-A')
  git(root, 'commit', '-qm', 'init')
  const build = async (): Promise<string | undefined> => {
    status = []
    const r = await run({ cwd: root, tasks: ['app#build'], log: logger })
    expect(r.ok).toBe(true)
    return r.outcomes.find((o) => o.node.id === 'app#build')?.status
  }
  expect(await build()).toBe('success')
  await writeFile(path.join(app, 'src/a'), 'y\n')
  // lib#build hits; gen rewrote src/gen.txt before lib#build's key was taken.
  expect(await build()).toBe('success')
  expect(status.filter((l) => l.includes('changed after'))).toEqual([])
  // Before the fix: success again, never saved.
  expect(await build()).toBe('cache-hit')
  expect(await readFile(path.join(app, 'dist/o'), 'utf8')).toBe('y\nA\nS\n')
}, 30_000)

// The note of what the run wrote names the real file, and the link was asked for.
it.each([
  ['saved', true, false],
  ['saved in a workspace behind a link', true, true],
  ['unsaved after an edit beside it mid-run', false, false],
])(
  "an uncached codegen's write behind a linked input leaves the dependant %s",
  async (_, saved, behind) => {
    await addProject(root, 'lib', {
      config: `export default { tasks: {
      gen: { exec: { command: 'sleep 0.1; cat schema > ../../conf/gen.txt' }, inputs: { files: ['schema'] }, outputs: { files: [], workspaceFiles: ['conf/gen.txt'] } },
      build: {
        exec: { command: 'mkdir -p dist && cat ../../conf/* > dist/o' }, dependsOn: ['gen'],
        inputs: { files: [], workspaceFiles: ['lnk/**'], tasks: [] }, outputs: { files: ['dist/**'] }, cache: true,
      },
    } }`,
      files: { schema: 'S\n' },
    })
    const app = await addProject(root, 'app', {
      config: `export default { tasks: { build: {
      exec: { command: 'mkdir -p dist && cat src/a ../lib/dist/o > dist/o; touch ${marks}/started; while [ -f ${marks}/hold ]; do sleep 0.01; done' },
      dependsOn: ['^build'], inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
      files: { 'src/a': 'x\n' },
    })
    await Bun.write(path.join(root, 'conf/hand'), 'H\n')
    await symlink('conf', path.join(root, 'lnk'))
    const cwd = behind ? path.join(root, 'here') : root
    if (behind) await symlink('.', cwd)
    git(root, 'add', '-A')
    git(root, 'commit', '-qm', 'init')
    const build = async (): Promise<string | undefined> => {
      const r = await run({ cwd, tasks: ['app#build'], log: logger })
      expect(r.ok).toBe(true)
      return r.outcomes.find((o) => o.node.id === 'app#build')?.status
    }
    expect(await build()).toBe('success')
    await writeFile(path.join(app, 'src/a'), 'y\n')
    if (!saved) await writeFile(path.join(marks, 'hold'), '')
    await rm(path.join(marks, 'started'))
    const running = build()
    if (!saved) {
      while (!existsSync(path.join(marks, 'started'))) await Bun.sleep(5)
      await writeFile(path.join(root, 'conf/hand'), 'I\n')
      await rm(path.join(marks, 'hold'))
    }
    expect(await running).toBe('success')
    expect(status.some((l) => l.includes('app#build') && l.includes('not saved'))).toBe(!saved)
    if (saved) expect(await build()).toBe('cache-hit')
  },
  30_000,
)

// lib's generator writes a git-ignored file beside the source, which moves
// their folder in every run: a source deleted and not committed read as one
// that went during the run, and app was built again each time.
for (const back of [false, true])
  it(`a dependant is ${back ? 'not saved over an input put back, then deleted mid-run' : 'saved while a deleted input is not committed'}`, async () => {
    const wait = (name: string): string =>
      `touch ${marks}/${name}; while [ ! -f ${marks}/go-${name} ]; do sleep 0.01; done`
    const lib = await addProject(root, 'lib', {
      config: `export default { tasks: {
      gen: { exec: { command: '${wait('gen')}; echo g > src/gen' }, inputs: { files: [] }, outputs: { files: ['src/gen'] } },
      build: { exec: { command: 'true' }, dependsOn: ['gen'], inputs: { files: ['src/**', '!src/gen'] }, outputs: { files: [] }, cache: true },
      gate: { exec: { command: '${wait('gate')}' }, dependsOn: ['build'], inputs: { files: [] } },
    } }`,
      files: { 'src/a.t': 'A\n', 'src/b.t': 'B\n', '.gitignore': 'src/gen\n' },
    })
    const app = await addProject(root, 'app', {
      config: `export default { tasks: { build: {
      exec: { command: 'mkdir -p dist && cat ../lib/src/*.t > dist/o' },
      dependsOn: ['lib#build', 'lib#gate'], inputs: { files: ['src/**'], tasks: ['lib#build'] },
      outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
      files: { 'src/a': 'x\n' },
    })
    git(root, 'add', '-A')
    git(root, 'commit', '-qm', 'init')
    const b = path.join(lib, 'src/b.t')
    await rm(b)
    const at = async (name: string, act: () => Promise<void>): Promise<void> => {
      while (!existsSync(path.join(marks, name))) await Bun.sleep(5)
      if (back) await act()
      await writeFile(path.join(marks, `go-${name}`), '')
    }
    // lib#build is a hit in the run that counts: its key is older than the generator's write.
    const go = ['go-gen', 'go-gate'].map((f) => path.join(marks, f))
    for (const f of go) await writeFile(f, '')
    if (back) git(root, 'stash', '-q')
    expect((await run({ cwd: root, tasks: ['app#build'], log: logger })).ok).toBe(true)
    if (back) git(root, 'stash', 'pop', '-q')
    await writeFile(path.join(app, 'src/a'), 'y\n')
    for (const f of [...go, path.join(marks, 'gen'), path.join(marks, 'gate')]) await rm(f)
    const running = run({ cwd: root, tasks: ['app#build'], log: logger })
    await at('gen', () => writeFile(b, 'B\n'))
    await at('gate', () => rm(b))
    const { ok, outcomes } = await running
    expect(ok).toBe(true)
    expect(outcomes.find((o) => o.node.id === 'app#build')?.cache?.saved === true).toBe(!back)
  }, 30_000)

// Nothing above it is saved, so what lies under each task is nobody's to ask:
// a shared file saved during a run of 800 packages took 8 s of CPU, not 3.6.
it('a task over one whose input moved looks at nothing under it', async () => {
  const task = (command: string, deps: string): string =>
    `{ exec: { command: '${command}' }, dependsOn: [${deps}],
      inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true }`
  await addProject(root, 'lib', {
    config: `export default { tasks: { build: ${task('echo b > src/a', '')} } }`,
    files: { 'src/a': 'a\n' },
  })
  await addProject(root, 'app', {
    config: `export default { tasks: { build: ${task('true', "'^build'")}, pack: ${task('true', "'build'")} } }`,
    files: { 'src/a': 'x\n' },
  })
  const asked: string[] = []
  const { starting } = KeyedTasks.prototype
  const spy = spyOn(KeyedTasks.prototype, 'starting').mockImplementation(function (
    this: KeyedTasks,
    args,
  ) {
    asked.push(args.node.id)
    return starting.call(this, args)
  })
  try {
    const { outcomes } = await run({ cwd: root, tasks: ['pack'], log: logger })
    expect(outcomes.map((o) => o.cache?.saved === true)).toEqual([false, false, false])
  } finally {
    spy.mockRestore()
  }
  expect(asked.map((id) => id.split('/').at(-1))).toEqual(['lib#build'])
})
