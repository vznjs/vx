// A key folds each dependency's input key, never its bytes. A checkout or
// stash that put a dependency's committed output back while its dependant
// ran let the dependant build from bytes no key names, and the save filed
// them under one that does: every later hit replayed them under a green
// run. The dependant's save is withheld when a dependency's output no
// longer holds what that task left.

import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { parseCachePolicy, type RemoteCacheLayer } from '../src/cache/index.js'
import type { Logger } from '../src/report/index.js'
import { run } from './helpers/orchestrator.js'
import { addProject, gitIn, makeWorkspace } from './helpers/workspace.js'
import { warnOnMove } from './helpers/warn-on-move.js'

warnOnMove()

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
  root = await makeWorkspace({
    prefix: 'vx-upstream-moved-',
    edges: { app: ['lib'], first: ['lib'] },
  })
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

// A bundler reads what its dependency imports too: the save looks at `mid`'s
// outputs alone, the run's end at `lib`'s where git wrote files meanwhile.
it.each([
  ['checkout', ['--', 'packages/lib/dist']],
  ['stash', ['push', '-q', '--', 'packages/lib/dist']],
] as const)(
  'an output two packages down that `git %s` puts back mid-run is not replayed',
  async (verb, args) => {
    const lib = await addProject(root, 'lib', {
      config: `export default { tasks: { build: {
      exec: { command: 'mkdir -p dist && cat src/a > dist/o' },
      inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
      files: { 'src/a': 'A\n', 'dist/o': 'A\n' },
    })
    await addProject(root, 'mid', {
      config: `export default { tasks: { build: { dependsOn: ['lib#build'],
      exec: { command: 'mkdir -p dist && echo M > dist/o' },
      inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
      files: { 'src/a': 'M\n' },
    })
    const app = await addProject(root, 'app', {
      config: `export default { tasks: { build: { dependsOn: ['mid#build'],
      exec: { command: 'touch ${marks}/started && while [ ! -f ${marks}/go ]; do sleep 0.01; done && mkdir -p dist && cat ../lib/dist/o > dist/o' },
      inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
      files: { 'src/a': 'x\n' },
    })
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n/packages/app/dist/\n')
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'fixture')
    await writeFile(path.join(lib, 'src/a'), 'B\n')

    const running = run({ cwd: root, tasks: ['build'], log: logger })
    while (!existsSync(path.join(marks, 'started'))) await Bun.sleep(5)
    gitIn(root)(verb, ...args)
    await writeFile(path.join(marks, 'go'), '')
    expect((await running).ok).toBe(true)
    expect(await readFile(path.join(app, 'dist/o'), 'utf8')).toBe('A\n')
    expect(status.filter((l) => l.includes('changed after lib#build left it')).length).toBe(1)

    expect((await run({ cwd: root, tasks: ['build'], log: logger })).ok).toBe(true)
    expect(await readFile(path.join(app, 'dist/o'), 'utf8')).toBe('B\n')
  },
  30_000,
)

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
// Nor one that passes a look while the run goes on.
it.each(['local:,remote:rw', 'local:rw,remote:rw'])(
  'an entry built over an edit is never uploaded, what is right goes out as the run goes (%s)',
  async (policy) => {
    const lib = await addProject(root, 'lib', {
      config: `export default { tasks: { build: {
      exec: { command: 'mkdir -p dist && cat src/a > dist/o' },
      inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
      files: { 'src/a': 'A\n' },
    })
    await addProject(root, 'app', {
      config: `export default { tasks: { build: {
      exec: { command: 'touch ${marks}/started && while [ ! -f ${marks}/edited ]; do sleep 0.01; done && mkdir -p dist && cat ../lib/src/a > dist/o' },
      dependsOn: ['^build'], inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
      files: { 'src/a': 'x\n' },
    })
    // Saved before the edit: lib's files were found unmoved, so app's save does not ask of them.
    await addProject(root, 'first', {
      config: `export default { tasks: { build: {
      exec: { command: 'mkdir -p dist && cat ../lib/src/a > dist/o' },
      dependsOn: ['^build'], inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
      files: { 'src/a': 'x\n' },
    })
    // Saved after app: its upload says that app has had its look.
    await addProject(root, 'after', {
      config: `export default { tasks: { build: {
      exec: { command: 'while [ ! -f ${marks}/saved ]; do sleep 0.01; done && mkdir -p dist && echo after > dist/o' },
      inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
      files: { 'src/a': 'x\n' },
    })
    // Holds the run open until after's upload came, which it fails without.
    await addProject(root, 'slow', {
      config: `export default { tasks: { build: {
      exec: { command: 'i=0; while [ ! -f ${marks}/go ]; do sleep 0.01; i=$((i+1)); [ $i -lt 1000 ] || exit 1; done' },
    } } }`,
    })
    const { store, remoteCache } = memoryRemote()
    const sent: string[] = []
    let early: string[] = []
    const put = remoteCache.put.bind(remoteCache)
    remoteCache.put = async (hash, body, meta) => {
      sent.push(meta.taskId ?? '')
      if (meta.taskId === 'after#build') await writeFile(path.join(marks, 'go'), '')
      return put(hash, body, meta)
    }
    const running = run({
      cwd: root,
      tasks: ['build'],
      log: {
        ...logger,
        taskComplete: (node) => {
          if (node.id === 'first#build') writeFileSync(path.join(marks, 'first'), '')
          if (node.id === 'app#build') writeFileSync(path.join(marks, 'saved'), '')
          if (node.id === 'slow#build') early = [...sent]
        },
      },
      remoteCache,
      cache: parseCachePolicy(policy),
    })
    while (!existsSync(path.join(marks, 'started')) || !existsSync(path.join(marks, 'first')))
      await Bun.sleep(5)
    await writeFile(path.join(lib, 'src/a'), 'B\n')
    await writeFile(path.join(marks, 'edited'), '')
    expect((await running).ok).toBe(true)
    expect(status.filter((l) => /the entries of .*app#build.* are dropped/.test(l))).toHaveLength(1)
    // lib's entry holds what its key names, as the last look says; app's is gone everywhere.
    expect(early).toContain('after#build')
    expect(sent).toContain('lib#build')
    expect(sent).not.toContain('app#build')
    expect(store.size).toBe(sent.length)
  },
  30_000,
)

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
it('a task after two writers of one file is saved', async () => {
  const shared = path.join(root, '.vx/workspace.ts')
  await writeFile(shared, 'export default { run: { rules: { exclusiveOutputs: false } } }')
  await addProject(root, 'app', {
    config: `export default { tasks: {
        build: { exec: { command: 'mkdir -p dist && cat src/a > dist/o' },
          inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true },
        stamp: { dependsOn: ['build'], exec: { command: 'echo stamped >> dist/o' },
          inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true },
        use: { dependsOn: ['build', 'stamp'], exec: { command: 'cat dist/o' },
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
})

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

// `tsc -b` writes the types of the projects it references into their dist: no
// sandbox tells its file from a stranger's, and it was never saved again.
it('a file the dependant or a task beside it adds to a dist costs no save, nor above it', async () => {
  await addProject(root, 'lib', {
    config: `export default { tasks: { build: {
      exec: { command: 'mkdir -p dist && cp src/a dist/index' },
      inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true },
      check: { dependsOn: ['build'], exec: { command: 'sleep 0.1 && echo C > dist/checked' },
        inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true } } }`,
    files: { 'src/a': 'A\n' },
  })
  const uses = (dep: string, command: string): string => `export default { tasks: { build: {
    dependsOn: ['${dep}#build'], exec: { command: '${command} && mkdir -p dist && echo ok > dist/o' },
    inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true } } }`
  await addProject(root, 'app', {
    config: uses('lib', 'sleep 0.1 && echo T > ../lib/dist/types && sleep 0.1'),
    files: { 'src/a': 'x\n' },
  })
  await addProject(root, 'pack', { config: uses('app', 'true'), files: { 'src/a': 'x\n' } })
  const go = async () => {
    const r = await run({ cwd: root, tasks: ['build', 'check'], log: logger })
    expect(r.ok).toBe(true)
    return r.outcomes.map((o) => o.status)
  }
  await go()
  expect(await go()).toEqual(['cache-hit', 'cache-hit', 'cache-hit', 'cache-hit'])
  expect(status.filter((l) => l.includes('changed'))).toEqual([])
}, 30_000)
