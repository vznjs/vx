// A key folds each dependency's input key, never its bytes. A checkout or
// stash that put a dependency's committed output back while its dependant
// ran let the dependant build from bytes no key names, and the save filed
// them under one that does: every later hit replayed them under a green
// run. The dependant's save is withheld when a dependency's output no
// longer holds what that task left.

import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { parseCachePolicy, type RemoteCacheLayer } from '../src/cache/index.js'
import type { Logger } from '../src/report/index.js'
import { run } from './helpers/orchestrator.js'
import { addProject, gitIn, makeWorkspace } from './helpers/workspace.js'

// macOS refuses a file name that is not UTF-8 (EILSEQ).
function rawNamesWork(): boolean {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'vx-raw-'))
  try {
    writeFileSync(Buffer.concat([Buffer.from(`${dir}/`), Buffer.from([0xff])]), '')
    return true
  } catch {
    return false
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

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
  root = await makeWorkspace({ prefix: 'vx-upstream-moved-', edges: { app: ['lib'] } })
  marks = await mkdtemp(path.join(os.tmpdir(), 'vx-upstream-marks-'))
  status = []
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
  await rm(marks, { recursive: true, force: true })
})

it('a dependency output a checkout puts back mid-run leaves the dependant unsaved', async () => {
  const lib = await addProject(root, 'lib', {
    config: `export default { tasks: { build: {
      exec: { command: 'mkdir -p dist && cat src/a > dist/o' },
      inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
    files: { 'src/a': 'A\n' },
  })
  const app = await addProject(root, 'app', {
    config: `export default { tasks: { build: {
      exec: { command: 'touch ${marks}/started && while [ ! -f ${marks}/go ]; do sleep 0.01; done && mkdir -p dist && cat ../lib/dist/o > dist/o' },
      dependsOn: ['^build'], inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
    files: { 'src/a': 'x\n' },
  })
  await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n')
  await writeFile(path.join(marks, 'go'), '')
  expect((await run({ cwd: root, tasks: ['build'], log: logger })).ok).toBe(true)
  // The outputs are committed, as generated code often is.
  gitIn(root)('add', '-A')
  gitIn(root)('commit', '-q', '-m', 'fixture')

  await rm(path.join(marks, 'go'))
  await rm(path.join(marks, 'started'))
  await writeFile(path.join(lib, 'src/a'), 'B\n')
  status = []
  const running = run({ cwd: root, tasks: ['build'], log: logger })
  while (!existsSync(path.join(marks, 'started'))) await Bun.sleep(5)
  gitIn(root)('checkout', '--', 'packages/lib/dist')
  await writeFile(path.join(marks, 'go'), '')
  expect((await running).ok).toBe(true)
  expect(status.filter((l) => l.includes('changed while it ran'))).toEqual([
    '[vx] app#build: an output of lib#build changed while it ran (the task itself, a checkout, a stash, another process): `packages/lib/dist/o` — the result stands, but is not saved under a key that names the bytes it was built from',
  ])

  // Before the fix: app#build was up-to-date here and kept lib's old bytes.
  expect((await run({ cwd: root, tasks: ['build'], log: logger })).ok).toBe(true)
  expect(await readFile(path.join(lib, 'dist/o'), 'utf8')).toBe('B\n')
  expect(await readFile(path.join(app, 'dist/o'), 'utf8')).toBe('B\n')
}, 30_000)

// Ignored outputs too: a sibling task or another process rewrites them as
// readily as a checkout puts committed ones back.
it('a dependency output git ignores, rewritten mid-run, is not replayed', async () => {
  const lib = await addProject(root, 'lib', {
    config: `export default { tasks: { build: {
      exec: { command: 'mkdir -p dist && cat src/a > dist/o' },
      inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
    files: { 'src/a': 'A\n' },
  })
  const app = await addProject(root, 'app', {
    config: `export default { tasks: { build: {
      exec: { command: 'touch ${marks}/started && while [ ! -f ${marks}/go ]; do sleep 0.01; done && mkdir -p dist && cat ../lib/dist/o > dist/o' },
      dependsOn: ['^build'], inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
    files: { 'src/a': 'x\n' },
  })
  await writeFile(path.join(root, '.gitignore'), '.vx/cache/\ndist/\n')
  gitIn(root)('add', '-A')
  gitIn(root)('commit', '-q', '-m', 'fixture')

  const running = run({ cwd: root, tasks: ['build'], log: logger })
  while (!existsSync(path.join(marks, 'started'))) await Bun.sleep(5)
  await writeFile(path.join(lib, 'dist/o'), 'B\n')
  await writeFile(path.join(marks, 'go'), '')
  expect((await running).ok).toBe(true)
  expect(await readFile(path.join(app, 'dist/o'), 'utf8')).toBe('B\n')

  await rm(path.join(lib, 'dist'), { recursive: true })
  await rm(path.join(app, 'dist'), { recursive: true })
  // Before the fix: lib restored A and app hit, replaying B.
  expect((await run({ cwd: root, tasks: ['build'], log: logger })).ok).toBe(true)
  expect(await readFile(path.join(lib, 'dist/o'), 'utf8')).toBe('A\n')
  expect(await readFile(path.join(app, 'dist/o'), 'utf8')).toBe('A\n')
}, 30_000)

// A link the dependency wrote, repointed while the dependant ran: the
// check skipped link rows, so the dependant saved the other target's bytes
// and hit them once lib restored the link as it was.
// Uncached, its rows are stamped in memory only, links too.
it.each([true, false])(
  'a dependency output link repointed mid-run is not replayed (cached: %p)',
  async (cached) => {
    const lib = await addProject(root, 'lib', {
      config: `export default { tasks: { build: {
      exec: { command: 'mkdir -p dist && cat src/a > dist/real && echo OTHER > dist/other && ln -sfn real dist/cur' },
      inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: ${cached},
    } } }`,
      files: { 'src/a': 'A\n' },
    })
    const app = await addProject(root, 'app', {
      config: `export default { tasks: { build: {
      exec: { command: 'touch ${marks}/started && while [ ! -f ${marks}/go ]; do sleep 0.01; done && mkdir -p dist && cat ../lib/dist/cur > dist/o' },
      dependsOn: ['^build'], inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
      files: { 'src/a': 'x\n' },
    })
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\ndist/\n')
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'fixture')

    const running = run({ cwd: root, tasks: ['build'], log: logger })
    while (!existsSync(path.join(marks, 'started'))) await Bun.sleep(5)
    await rm(path.join(lib, 'dist/cur'))
    await symlink('other', path.join(lib, 'dist/cur'))
    await writeFile(path.join(marks, 'go'), '')
    expect((await running).ok).toBe(true)
    expect(await readFile(path.join(app, 'dist/o'), 'utf8')).toBe('OTHER\n')

    await rm(path.join(lib, 'dist'), { recursive: true })
    await rm(path.join(app, 'dist'), { recursive: true })
    // Before the fix: lib restored (or, uncached, ran) cur -> real and app
    // hit, replaying OTHER.
    expect((await run({ cwd: root, tasks: ['build'], log: logger })).ok).toBe(true)
    expect(await readFile(path.join(lib, 'dist/cur'), 'utf8')).toBe('A\n')
    expect(await readFile(path.join(app, 'dist/o'), 'utf8')).toBe('A\n')
  },
  30_000,
)

// A save refuses a link target that is not UTF-8; an uncached task's rows,
// in memory, hold its raw bytes. As text both targets were U+FFFD: equal.
// APFS refuses a name that is not UTF-8.
it.skipIf(!rawNamesWork())(
  'a dependency output link repointed between names that are not UTF-8 is not saved over',
  async () => {
    const lib = await addProject(root, 'lib', {
      config: `export default { tasks: { build: {
      exec: { command: 'mkdir -p dist && sh mk.sh' },
      inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: false,
    } } }`,
      files: {
        'src/a': 'A\n',
        'mk.sh':
          // Its targets stay out of the outputs: vx refuses an output name that is not UTF-8.
          'ln -sfn "../keep/$(printf \'\\377\')" dist/cur\n',
      },
    })
    const app = await addProject(root, 'app', {
      config: `export default { tasks: { build: {
      exec: { command: 'touch ${marks}/started && while [ ! -f ${marks}/go ]; do sleep 0.01; done && mkdir -p dist && cat ../lib/dist/cur > dist/o' },
      dependsOn: ['^build'], inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
      files: { 'src/a': 'x\n' },
    })
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\ndist/\nkeep/\n')
    await mkdir(path.join(lib, 'keep'))
    const keep = Buffer.from(`${path.join(lib, 'keep')}/`)
    await writeFile(Buffer.concat([keep, Buffer.from([0xff])]), 'A\n')
    await writeFile(Buffer.concat([keep, Buffer.from([0xfe])]), 'OTHER\n')
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'fixture')

    const running = run({ cwd: root, tasks: ['build'], log: logger })
    while (!existsSync(path.join(marks, 'started'))) await Bun.sleep(5)
    await rm(path.join(lib, 'dist/cur'))
    await symlink(Buffer.from([...Buffer.from('../keep/'), 0xfe]), path.join(lib, 'dist/cur'))
    await writeFile(path.join(marks, 'go'), '')
    expect((await running).ok).toBe(true)
    expect(await readFile(path.join(app, 'dist/o'), 'utf8')).toBe('OTHER\n')
    expect(status.filter((l) => l.includes('changed while it ran'))).toEqual([
      '[vx] app#build: an output of lib#build changed while it ran (the task itself, a checkout, a stash, another process): `packages/lib/dist/cur` — the result stands, but is not saved under a key that names the bytes it was built from',
    ])
  },
  30_000,
)

// The dependant's bytes are wrong under a right key, so its own dependant,
// whose key folds that one, saved them too and hit them once the chain ran
// again over the restored dependency.
it.each([
  ['a cached', 'true'],
  ['an uncached', 'false'],
])(
  'a task over a %s dependant built from a moved dependency output saves nothing',
  async (_, cached) => {
    await rm(root, { recursive: true, force: true })
    root = await makeWorkspace({
      prefix: 'vx-upstream-moved-',
      edges: { app: ['lib'], top: ['app'] },
    })
    const lib = await addProject(root, 'lib', {
      config: `export default { tasks: { build: {
      exec: { command: 'mkdir -p dist && cat src/a > dist/o' },
      inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
      files: { 'src/a': 'A\n' },
    })
    await addProject(root, 'app', {
      config: `export default { tasks: { build: {
      exec: { command: 'touch ${marks}/started && while [ ! -f ${marks}/go ]; do sleep 0.01; done && mkdir -p dist && cat ../lib/dist/o > dist/o' },
      dependsOn: ['^build'], inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: ${cached},
    } } }`,
      files: { 'src/a': 'x\n' },
    })
    const top = await addProject(root, 'top', {
      config: `export default { tasks: { build: {
      exec: { command: 'mkdir -p dist && cat ../app/dist/o > dist/o' },
      dependsOn: ['^build'], inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
      files: { 'src/a': 'y\n' },
    })
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\ndist/\n')
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'fixture')

    const running = run({ cwd: root, tasks: ['build'], log: logger })
    while (!existsSync(path.join(marks, 'started'))) await Bun.sleep(5)
    await writeFile(path.join(lib, 'dist/o'), 'B\n')
    await writeFile(path.join(marks, 'go'), '')
    expect((await running).ok).toBe(true)
    expect(status).toContain(
      "[vx] top#build: ran over app#build's outputs, which its key no longer describes — the result stands, but is not saved",
    )

    // Before the fix: lib restored A, app ran, and top hit, replaying B.
    // An uncached app warned nothing at all.
    expect((await run({ cwd: root, tasks: ['build'], log: logger })).ok).toBe(true)
    expect(await readFile(path.join(lib, 'dist/o'), 'utf8')).toBe('A\n')
    expect(await readFile(path.join(top, 'dist/o'), 'utf8')).toBe('A\n')
  },
  30_000,
)

// `--force` re-runs a stored key. The dependency's own fresh write is not a
// move: once every forced chain warned here and saved no dependant.
it('a --force run over a stored chain saves its dependants', async () => {
  await addProject(root, 'lib', {
    config: `export default { tasks: { build: {
      exec: { command: 'mkdir -p dist && cat src/a > dist/o' },
      inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
    files: { 'src/a': 'A\n' },
  })
  await addProject(root, 'app', {
    config: `export default { tasks: { build: {
      exec: { command: 'mkdir -p dist && cat ../lib/dist/o > dist/o' },
      dependsOn: ['^build'], inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
    files: { 'src/a': 'x\n' },
  })
  await writeFile(path.join(root, '.gitignore'), '.vx/cache/\ndist/\n')
  gitIn(root)('add', '-A')
  gitIn(root)('commit', '-q', '-m', 'fixture')
  expect((await run({ cwd: root, tasks: ['build'], log: logger })).ok).toBe(true)
  // Past the mtime grain, so the forced write is another mtime.
  await Bun.sleep(1_100)

  status = []
  expect(
    (await run({ cwd: root, tasks: ['build'], log: logger, cacheFlags: { force: true } })).ok,
  ).toBe(true)
  expect(status.filter((l) => l.includes('changed while it ran'))).toEqual([])
}, 30_000)

it('a --force run still withholds a dependant whose dependency output moved', async () => {
  const lib = await addProject(root, 'lib', {
    config: `export default { tasks: { build: {
      exec: { command: 'mkdir -p dist && cat src/a > dist/o' },
      inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
    files: { 'src/a': 'A\n' },
  })
  const app = await addProject(root, 'app', {
    config: `export default { tasks: { build: {
      exec: { command: 'touch ${marks}/started && while [ ! -f ${marks}/go ]; do sleep 0.01; done && mkdir -p dist && cat ../lib/dist/o > dist/o' },
      dependsOn: ['^build'], inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
    files: { 'src/a': 'x\n' },
  })
  await writeFile(path.join(root, '.gitignore'), '.vx/cache/\ndist/\n')
  gitIn(root)('add', '-A')
  gitIn(root)('commit', '-q', '-m', 'fixture')
  await writeFile(path.join(marks, 'go'), '')
  expect((await run({ cwd: root, tasks: ['build'], log: logger })).ok).toBe(true)
  await rm(path.join(marks, 'go'))
  await rm(path.join(marks, 'started'))
  await rm(path.join(app, 'dist'), { recursive: true })

  status = []
  const running = run({ cwd: root, tasks: ['build'], log: logger, cacheFlags: { force: true } })
  while (!existsSync(path.join(marks, 'started'))) await Bun.sleep(5)
  await writeFile(path.join(lib, 'dist/o'), 'B\n')
  await writeFile(path.join(marks, 'go'), '')
  expect((await running).ok).toBe(true)
  expect(status.filter((l) => l.includes('changed while it ran'))).toHaveLength(1)
}, 30_000)

it('a dependant that deletes its dependency output is named among the causes', async () => {
  await addProject(root, 'lib', {
    config: `export default { tasks: { build: {
      exec: { command: 'mkdir -p dist && cat src/a > dist/o && echo j > dist/junk' },
      inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
    files: { 'src/a': 'A\n' },
  })
  await addProject(root, 'app', {
    config: `export default { tasks: { build: {
      exec: { command: 'rm ../lib/dist/junk && mkdir -p dist && cat ../lib/dist/o > dist/o' },
      dependsOn: ['^build'], inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
    files: { 'src/a': 'x\n' },
  })
  await writeFile(path.join(root, '.gitignore'), '.vx/cache/\ndist/\n')
  expect((await run({ cwd: root, tasks: ['build'], log: logger })).ok).toBe(true)
  expect(status.filter((l) => l.includes('changed while it ran'))).toEqual([
    '[vx] app#build: an output of lib#build changed while it ran (the task itself, a checkout, a stash, another process): `packages/lib/dist/junk` — the result stands, but is not saved under a key that names the bytes it was built from',
  ])
}, 30_000)

// With local writes off (`--cache-policy local:,remote:rw`) a dependency's
// save left the local store as an earlier run had it, and its rows were
// stamped against the files it had just written: the dependant read them
// as changed mid-run and its upload was withheld, every run.
it('a dependency that ran with local writes off leaves its dependant saved', async () => {
  await addProject(root, 'lib', {
    config: `export default { tasks: { build: {
      exec: { command: 'mkdir -p dist && cat src/a > dist/o' },
      inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
    files: { 'src/a': 'A\n' },
  })
  const app = await addProject(root, 'app', {
    config: `export default { tasks: { build: {
      exec: { command: 'mkdir -p dist && cat src/a ../lib/dist/o > dist/o' },
      dependsOn: ['^build'], inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
    files: { 'src/a': 'x\n' },
  })
  // The local store holds lib's entry under the key the next run computes.
  expect((await run({ cwd: root, tasks: ['build'], log: logger })).ok).toBe(true)
  const { store, remoteCache } = memoryRemote()
  await writeFile(path.join(app, 'src/a'), 'y\n')
  status = []
  const r = await run({
    cwd: root,
    tasks: ['build'],
    log: logger,
    remoteCache,
    cache: parseCachePolicy('local:,remote:rw'),
  })
  expect(r.ok).toBe(true)
  expect(status.filter((l) => l.includes('changed while it ran'))).toEqual([])
  expect(r.outcomes.map((o) => o.status)).toEqual(['success', 'success'])
  expect(store.size).toBe(2)
}, 30_000)

// Its links too: an absolute one the save rewrites in place, as the relative
// link landing on the same path, is the link the task left.
it('with local writes off, a dependency output link the save rewrites leaves its dependant saved', async () => {
  await addProject(root, 'lib', {
    config: `export default { tasks: { build: {
      exec: { command: 'mkdir -p dist && cat src/a > dist/real && ln -sfn "$PWD/dist/real" dist/cur' },
      inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
    files: { 'src/a': 'A\n' },
  })
  await addProject(root, 'app', {
    config: `export default { tasks: { build: {
      exec: { command: 'mkdir -p dist && cat ../lib/dist/cur > dist/o' },
      dependsOn: ['^build'], inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
    files: { 'src/a': 'x\n' },
  })
  const { store, remoteCache } = memoryRemote()
  status = []
  const r = await run({
    cwd: root,
    tasks: ['build'],
    log: logger,
    remoteCache,
    cache: parseCachePolicy('local:,remote:rw'),
  })
  expect(r.ok).toBe(true)
  expect(status.filter((l) => l.includes('changed while it ran'))).toEqual([])
  expect(store.size).toBe(2)
}, 30_000)

// Off the local store, the dependency's fresh files are stamped in memory,
// so an output rewritten mid-run still withholds the upload.
it('with local writes off, a dependency output rewritten mid-run is not uploaded', async () => {
  const lib = await addProject(root, 'lib', {
    config: `export default { tasks: { build: {
      exec: { command: 'mkdir -p dist && cat src/a > dist/o' },
      inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
    files: { 'src/a': 'A\n' },
  })
  await addProject(root, 'app', {
    config: `export default { tasks: { build: {
      exec: { command: 'touch ${marks}/started && while [ ! -f ${marks}/go ]; do sleep 0.01; done && mkdir -p dist && cat ../lib/dist/o > dist/o' },
      dependsOn: ['^build'], inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
    files: { 'src/a': 'x\n' },
  })
  const { store, remoteCache } = memoryRemote()
  status = []
  const running = run({
    cwd: root,
    tasks: ['build'],
    log: logger,
    remoteCache,
    cache: parseCachePolicy('local:,remote:rw'),
  })
  while (!existsSync(path.join(marks, 'started'))) await Bun.sleep(5)
  await writeFile(path.join(lib, 'dist/o'), 'B\n')
  await writeFile(path.join(marks, 'go'), '')
  expect((await running).ok).toBe(true)
  expect(status.filter((l) => l.includes('changed while it ran'))).toHaveLength(1)
  expect(store.size).toBe(1)
}, 30_000)

// With local writes off, a save packed its bytes and sent them at once: the
// end-of-run sweep that drops an entry built over an input written after its
// key was taken (an editor, a task writing another project) found it already
// in the remote, and every machine replayed it.
it('with local writes off, an entry the run-end sweep drops is never uploaded', async () => {
  const lib = await addProject(root, 'lib', {
    config: `export default { tasks: { build: {
      exec: { command: 'mkdir -p dist && cat src/a > dist/o' },
      inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
    files: { 'src/a': 'A\n' },
  })
  const app = await addProject(root, 'app', {
    config: `export default { tasks: { build: {
      exec: { command: 'mkdir -p dist && cat ../lib/src/a > dist/o' },
      dependsOn: ['^build'], inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
    files: { 'src/a': 'x\n' },
  })
  // Holds the run open past app's save.
  await addProject(root, 'slow', {
    config: `export default { tasks: { build: {
      exec: { command: 'while [ ! -f ${marks}/go ]; do sleep 0.01; done' },
    } } }`,
  })
  const { store, remoteCache } = memoryRemote()
  const running = run({
    cwd: root,
    tasks: ['build'],
    log: logger,
    remoteCache,
    cache: parseCachePolicy('local:,remote:rw'),
  })
  while (!existsSync(path.join(app, 'dist/o'))) await Bun.sleep(5)
  // app's save lands (its upload, before the fix).
  await Bun.sleep(1_000)
  await writeFile(path.join(lib, 'src/a'), 'B\n')
  await writeFile(path.join(marks, 'go'), '')
  expect((await running).ok).toBe(true)
  expect(status.filter((l) => l.includes('the entries of app#build are dropped'))).toHaveLength(1)
  // lib's entry holds what its key names; app's is gone everywhere.
  expect(store.size).toBe(1)
}, 30_000)

// A dependency restored from the remote has its own status, which the check
// left out: its output deleted or rewritten before the dependant read it was
// built over and uploaded, every machine replaying it.
it('a remote-hit dependency output rewritten mid-run is not uploaded', async () => {
  const lib = await addProject(root, 'lib', {
    config: `export default { tasks: { build: {
      exec: { command: 'mkdir -p dist && cat src/a > dist/o' },
      inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
    files: { 'src/a': 'A\n' },
  })
  const app = await addProject(root, 'app', {
    config: `export default { tasks: { build: {
      exec: { command: 'touch ${marks}/started && while [ ! -f ${marks}/go ]; do sleep 0.01; done && mkdir -p dist && cat src/a ../lib/dist/o > dist/o' },
      dependsOn: ['^build'], inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
    files: { 'src/a': 'x\n' },
  })
  const { store, remoteCache } = memoryRemote()
  const remote = { remoteCache, cache: parseCachePolicy('local:,remote:rw') }
  await writeFile(path.join(marks, 'go'), '')
  expect((await run({ cwd: root, tasks: ['build'], log: logger, ...remote })).ok).toBe(true)
  expect(store.size).toBe(2)
  // Untouched, the remote hit lets its dependant save.
  await rm(path.join(lib, 'dist'), { recursive: true })
  await writeFile(path.join(app, 'src/a'), 'w\n')
  status = []
  const quiet = await run({ cwd: root, tasks: ['build'], log: logger, ...remote })
  expect(quiet.outcomes.map((o) => o.status)).toEqual(['cache-hit-remote', 'success'])
  expect(status.filter((l) => l.includes('changed while it ran'))).toEqual([])
  expect(store.size).toBe(3)
  await rm(path.join(marks, 'go'))
  await rm(path.join(marks, 'started'))
  await rm(path.join(lib, 'dist'), { recursive: true })
  await writeFile(path.join(app, 'src/a'), 'y\n')
  status = []
  const running = run({ cwd: root, tasks: ['build'], log: logger, ...remote })
  while (!existsSync(path.join(marks, 'started'))) await Bun.sleep(5)
  await writeFile(path.join(lib, 'dist/o'), 'B\n')
  await writeFile(path.join(marks, 'go'), '')
  const r = await running
  expect(r.ok).toBe(true)
  expect(r.outcomes.find((o) => o.node.id === 'lib#build')?.status).toBe('cache-hit-remote')
  expect(status.filter((l) => l.includes('changed while it ran'))).toHaveLength(1)
  expect(store.size).toBe(3)
}, 30_000)

function memoryRemote(): { store: Map<string, Uint8Array>; remoteCache: RemoteCacheLayer } {
  const store = new Map<string, Uint8Array>()
  const remoteCache: RemoteCacheLayer = {
    has: async (h) => (store.has(h) ? {} : null),
    get: async (h) => {
      const b = store.get(h)
      return b === undefined ? null : { body: new Blob([b]), durationMs: undefined }
    },
    put: async (h, body) => void store.set(h, new Uint8Array(await body.arrayBuffer())),
  }
  return { store, remoteCache }
}

// An uncached dependency's outputs had no stamps, so none was checked: a
// codegen output a checkout deleted or rewrote while its dependant ran
// was saved under the dependant's key, and every later run replayed it.
it('an uncached dependency output deleted or rewritten mid-run is not replayed', async () => {
  for (const edit of ['delete', 'rewrite'] as const) {
    await rm(path.join(marks, 'go'), { force: true })
    await rm(path.join(marks, 'started'), { force: true })
    const lib = await addProject(root, 'lib', {
      config: `export default { tasks: { build: {
        exec: { command: 'mkdir -p dist && cat src/a > dist/o' },
        inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] },
      } } }`,
      files: { 'src/a': 'A\n' },
    })
    const app = await addProject(root, 'app', {
      config: `export default { tasks: { build: {
        exec: { command: 'touch ${marks}/started && while [ ! -f ${marks}/go ]; do sleep 0.01; done && mkdir -p dist && (cat ../lib/dist/o || true) > dist/o' },
        dependsOn: ['^build'], inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
      } } }`,
      // Another key each round: the round before saved app#build.
      files: { 'src/a': `${edit}\n` },
    })
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\ndist/\n')
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', `fixture ${edit}`)

    status = []
    const running = run({ cwd: root, tasks: ['build'], log: logger })
    while (!existsSync(path.join(marks, 'started'))) await Bun.sleep(5)
    if (edit === 'delete') await rm(path.join(lib, 'dist/o'))
    else await writeFile(path.join(lib, 'dist/o'), 'EDITED\n')
    await writeFile(path.join(marks, 'go'), '')
    expect((await running).ok).toBe(true)
    expect(status.some((l) => l.includes('an output of lib#build changed while it ran'))).toBe(true)

    // Before the fix: app#build hit here, keeping the missing or edited bytes.
    expect((await run({ cwd: root, tasks: ['build'], log: logger })).ok).toBe(true)
    expect(await readFile(path.join(app, 'dist/o'), 'utf8')).toBe('A\n')
    await rm(path.join(app, 'dist'), { recursive: true })
    await rm(path.join(lib, 'dist'), { recursive: true })
  }
}, 30_000)

it('a task that rewrites an output after its reader was saved costs that entry nothing', async () => {
  const lib = await addProject(root, 'lib', {
    config: `export default { tasks: {
      build: { exec: { command: 'mkdir -p dist && cat src/a > dist/o' },
        inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true },
      stamp: { dependsOn: ['build', 'late#wait'], exec: { command: 'echo stamped >> dist/o' }, cache: false },
    } }`,
    files: { 'src/a': 'A\n' },
  })
  await addProject(root, 'late', {
    config: `export default { tasks: { wait: { exec: { command: 'while [ ! -f ${marks}/ran ]; do sleep 0.01; done; sleep 1' }, cache: false } } }`,
  })
  await addProject(root, 'app', {
    config: `export default { tasks: { build: { dependsOn: ['^build'],
      exec: { command: 'mkdir -p dist && cat ../lib/dist/o > dist/o && echo x >> ${marks}/ran' },
      inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true } } }`,
    files: { 'src/a': 'x\n' },
  })
  const go = () => run({ cwd: root, tasks: ['build', 'stamp'], log: logger })
  expect((await go()).ok).toBe(true)
  expect(await readFile(path.join(lib, 'dist/o'), 'utf8')).toBe('A\nstamped\n')
  expect(status.filter((l) => l.includes('are dropped'))).toEqual([])
  expect((await go()).ok).toBe(true)
  expect(await readFile(path.join(marks, 'ran'), 'utf8')).toBe('x\n')
}, 30_000)

// The first writer's stamp of a file is from before the second one wrote it.
it('a task after two writers of one file is saved, and not when that file moves', async () => {
  const shared = path.join(root, '.vx/workspace.ts')
  await writeFile(shared, 'export default { run: { rules: { exclusiveOutputs: false } } }')
  await addProject(root, 'app', {
    config: `const slow = 'if [ -f ${marks}/move ]; then echo edited > dist/o; fi'
      export default { tasks: {
        build: { exec: { command: 'mkdir -p dist && cat src/a > dist/o' },
          inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true },
        stamp: { dependsOn: ['build'], exec: { command: 'echo stamped >> dist/o' },
          inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true },
        use: { dependsOn: ['build', 'stamp'], exec: { command: 'cat dist/o; ' + slow },
          inputs: { files: ['src/**', 'package.json'] }, outputs: { files: [] }, cache: true },
    } }`,
    files: { 'src/a': 'A\n' },
  })
  await writeFile(path.join(root, '.gitignore'), '.vx/cache/\ndist\n')
  const use = async () => {
    const r = await run({ cwd: root, tasks: ['use'], log: logger })
    expect(r.ok).toBe(true)
    return r.outcomes.find((o) => o.node.id.endsWith('app#use'))!
  }
  expect((await use()).cache?.saved).toBe(true)
  expect((await use()).status).toBe('cache-hit')
  expect(status.filter((l) => l.includes('changed while it ran'))).toEqual([])

  await writeFile(path.join(root, 'packages/app/package.json'), '{"name":"app","v":1}')
  await writeFile(path.join(marks, 'move'), '')
  expect((await use()).cache?.saved).not.toBe(true)
  expect(status.join('\n')).toContain('app#stamp changed while it ran')
})

// Only the files the dependency's entry names were looked at: a build of it
// run by hand, or a bundler left open, put a new one beside them.
const WAIT = (marks: string): string =>
  `touch ${marks}/started && while [ ! -f ${marks}/go ]; do sleep 0.01; done`

it.each([
  ['beside its files', false, 'dist/b', false],
  ['in a new folder', false, 'dist/new/deep/b', false],
  ['in a folder of its folders', false, 'dist/sub/b', false],
  ['beside its root outputs', true, 'dist/b', false],
  ['in an output folder it did not make', false, 'types/b', false],
  ['in a folder of packages', false, 'dist/node_modules/p/b', false],
  ['in a folder moved there', false, 'dist/moved/b', true],
])(
  'a file added to a dependency output %s mid-run is not replayed',
  async (_, atRoot, file, whole) => {
    const lib = await addProject(root, 'lib', {
      config: `export default { tasks: { build: {
        exec: { command: 'mkdir -p ${atRoot ? '../../out/' : ''}dist/sub/own && cd ${atRoot ? '../../out/' : ''}dist && echo A > a && echo A > sub/own/a' },
        inputs: { files: ['src/**'] }, outputs: { ${atRoot ? "files: [], workspaceFiles: ['out/dist/**']" : "files: ['dist/**', 'types/**']"} }, cache: true,
      } } }`,
      files: { 'src/a': 'A\n' },
    })
    const out = atRoot ? path.join(root, 'out') : lib
    const app = await addProject(root, 'app', {
      config: `export default { tasks: { build: {
        exec: { command: '${WAIT(marks)} && mkdir -p dist && (cd ${out} && find dist types -type f 2>/dev/null | LC_ALL=C sort) > dist/o' },
        dependsOn: ['^build'], inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
      } } }`,
      files: { 'src/a': 'x\n' },
    })
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\ndist/\ntypes/\n')
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'fixture')
    const made = whole ? path.join(marks, 'made') : path.dirname(path.join(out, file))
    const add = async () => {
      await mkdir(made, { recursive: true })
      await writeFile(path.join(made, 'b'), 'STRAY\n')
    }
    // Built before the run, and moved in with its files' times.
    if (whole) await add()
    await Bun.sleep(20)

    const running = run({ cwd: root, tasks: ['build'], log: logger })
    while (!existsSync(path.join(marks, 'started'))) await Bun.sleep(5)
    if (whole) await rename(made, path.dirname(path.join(out, file)))
    else await add()
    await writeFile(path.join(marks, 'go'), '')
    expect((await running).ok).toBe(true)
    expect(await readFile(path.join(app, 'dist/o'), 'utf8')).toContain('/b')
    expect(status.filter((l) => l.includes('changed while it ran')).join()).toContain(file)

    await rm(path.join(out, 'dist'), { recursive: true })
    await rm(path.join(out, 'types'), { recursive: true, force: true })
    await rm(path.join(app, 'dist'), { recursive: true })
    expect((await run({ cwd: root, tasks: ['build'], log: logger })).ok).toBe(true)
    expect(await readFile(path.join(app, 'dist/o'), 'utf8')).toBe('dist/a\ndist/sub/own/a\n')
    // Saved then, and nothing more is said of it.
    status = []
    const again = await run({ cwd: root, tasks: ['build'], log: logger })
    expect(again.outcomes.map((o) => o.status)).toEqual(['cache-hit', 'cache-hit'])
    expect(status.filter((l) => l.includes('changed'))).toEqual([])
  },
  30_000,
)

it('a file added to an output further below is not replayed', async () => {
  const lib = await addProject(root, 'lib', {
    config: `export default { tasks: { build: {
      exec: { command: 'mkdir -p dist && echo A > dist/a' },
      inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
    files: { 'src/a': 'A\n' },
  })
  await addProject(root, 'mid', {
    config: `export default { tasks: { build: { dependsOn: ['lib#build'],
      exec: { command: 'mkdir -p dist && echo M > dist/m' },
      inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
    files: { 'src/a': 'A\n' },
  })
  const app = await addProject(root, 'app', {
    config: `export default { tasks: { build: { dependsOn: ['mid#build'],
      exec: { command: '${WAIT(marks)} && mkdir -p dist && ls ../lib/dist > dist/o' },
      inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
    files: { 'src/a': 'x\n' },
  })
  await writeFile(path.join(root, '.gitignore'), '.vx/cache/\ndist/\n')
  gitIn(root)('add', '-A')
  gitIn(root)('commit', '-q', '-m', 'fixture')

  const running = run({ cwd: root, tasks: ['build'], log: logger })
  while (!existsSync(path.join(marks, 'started'))) await Bun.sleep(5)
  await writeFile(path.join(lib, 'dist/b'), 'STRAY\n')
  await writeFile(path.join(marks, 'go'), '')
  expect((await running).ok).toBe(true)
  expect(status.filter((l) => l.includes('changed after lib#build left it')).length).toBe(1)

  await rm(path.join(lib, 'dist'), { recursive: true })
  await rm(path.join(app, 'dist'), { recursive: true })
  expect((await run({ cwd: root, tasks: ['build'], log: logger })).ok).toBe(true)
  expect(await readFile(path.join(app, 'dist/o'), 'utf8')).toBe('a\n')
}, 30_000)

// A step after the build that says nothing of the file it adds: the dependant
// runs after it on every run, and reads the same each time.
it('a file a step adds before the dependant starts costs no save, a stray beside it does', async () => {
  const stamp = `stamp: { dependsOn: ['lib#build'],
      exec: { command: 'sleep 0.1; echo S > ../lib/dist/s; sleep 0.1' },
      inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: false }`
  const lib = await addProject(root, 'lib', {
    config: `export default { tasks: {
        build: { exec: { command: 'mkdir -p dist && echo A > dist/a' },
          inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true },
        ${stamp}
      } }`,
    files: { 'src/a': 'A\n' },
  })
  await addProject(root, 'mid', {
    config: `export default { tasks: { build: { dependsOn: ['lib#build', 'lib#stamp'],
        exec: { command: 'mkdir -p dist && ls ../lib/dist > dist/o' },
        inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
      } } }`,
    files: { 'src/a': 'x\n' },
  })
  const app = await addProject(root, 'app', {
    config: `export default { tasks: { build: { dependsOn: ['mid#build'],
        exec: { command: '${WAIT(marks)} && mkdir -p dist && ls ../lib/dist > dist/o' },
        inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
      } } }`,
    files: { 'src/a': 'x\n' },
  })
  const go = async (stray: boolean) => {
    status = []
    const running = run({ cwd: root, tasks: ['build'], log: logger })
    if (stray) {
      while (!existsSync(path.join(marks, 'started'))) await Bun.sleep(5)
      await writeFile(path.join(lib, 'dist/z'), 'STRAY\n')
      await writeFile(path.join(marks, 'go'), '')
    }
    const r = await running
    expect(r.ok).toBe(true)
    return (id: string) => r.outcomes.find((o) => o.node.id.endsWith(id))!.status
  }
  await writeFile(path.join(marks, 'go'), '')
  await go(false)
  const again = await go(false)
  expect([again('mid#build'), again('app#build')]).toEqual(['cache-hit', 'cache-hit'])
  expect(status.filter((l) => l.includes('changed'))).toEqual([])

  await rm(path.join(marks, 'go'))
  await rm(path.join(marks, 'started'))
  await writeFile(path.join(app, 'src/a'), 'y\n')
  await go(true)
  expect(status.filter((l) => l.includes('`packages/lib/dist/z`')).length).toBe(1)
  await writeFile(path.join(marks, 'go'), '')
  expect((await go(false))('app#build')).toBe('success')
  expect(await readFile(path.join(app, 'dist/o'), 'utf8')).toBe('a\ns\n')
}, 30_000)

// It is not looked at itself, as it may be there to add the file: what is
// built on it is, at the run's end.
it('a file added while an uncached task reads it is in no entry above that task', async () => {
  const lib = await addProject(root, 'lib', {
    config: `export default { tasks: { build: {
      exec: { command: 'mkdir -p dist && echo A > dist/a' },
      inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
    files: { 'src/a': 'A\n' },
  })
  await addProject(root, 'app', {
    config: `export default { tasks: { build: { dependsOn: ['lib#build'],
      exec: { command: '${WAIT(marks)} && mkdir -p dist && ls ../lib/dist > dist/o' },
      inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: false,
    } } }`,
    files: { 'src/a': 'x\n' },
  })
  const pack = await addProject(root, 'pack', {
    config: `export default { tasks: { build: { dependsOn: ['app#build'],
      exec: { command: 'mkdir -p dist && cp ../app/dist/o dist/o' },
      inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
    files: { 'src/a': 'x\n' },
  })
  const running = run({ cwd: root, tasks: ['build'], log: logger })
  while (!existsSync(path.join(marks, 'started'))) await Bun.sleep(5)
  await writeFile(path.join(lib, 'dist/z'), 'STRAY\n')
  await writeFile(path.join(marks, 'go'), '')
  expect((await running).ok).toBe(true)
  expect(await readFile(path.join(pack, 'dist/o'), 'utf8')).toBe('a\nz\n')

  await rm(path.join(lib, 'dist'), { recursive: true })
  expect((await run({ cwd: root, tasks: ['build'], log: logger })).ok).toBe(true)
  expect(await readFile(path.join(pack, 'dist/o'), 'utf8')).toBe('a\n')
}, 30_000)

// A server declares no outputs, so its user had no way to say so.
it.each(['app', 'e2e'])(
  'a page a server adds to a dist while a test in %s runs costs no save',
  async (where) => {
    const e2e = `e2e: { dependsOn: ['app#build', 'app#serve'],
      exec: { command: 'while [ ! -f ../app/dist/slug ]; do sleep 0.01; done; mkdir -p out && echo ok > out/r' },
      inputs: { files: ['src/**'] }, outputs: { files: ['out/**'] }, cache: true }`
    await addProject(root, 'app', {
      config: `export default { tasks: {
        build: { exec: { command: 'mkdir -p dist && cp src/a dist/index' },
          inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true },
        serve: { dependsOn: ['build'], inputs: { files: ['src/**'] },
          exec: { command: 'echo ready; sleep 0.3; echo S > dist/slug; exec sleep 100', persistent: { readyWhen: 'ready' } } },
        ${where === 'app' ? e2e : ''}
      } }`,
      files: { 'src/a': 'A\n' },
    })
    await addProject(root, 'e2e', {
      config: `export default { tasks: { ${where === 'e2e' ? e2e : ''} } }`,
      files: { 'src/a': 'x\n' },
    })
    const go = async () => {
      const r = await run({ cwd: root, tasks: ['e2e'], log: logger })
      expect(r.ok).toBe(true)
      return r.outcomes.find((o) => o.node.id.endsWith('#e2e'))!.status
    }
    expect(await go()).toBe('success')
    expect(await go()).toBe('cache-hit')
    expect(status.filter((l) => l.includes('changed'))).toEqual([])
  },
  30_000,
)
