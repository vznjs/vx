// A distributed run end to end on `local()`: the worktrees it checks out,
// starts workers in and stops, and what a worker runs from them
// (local-e2e-fixture.ts).

import { mkdir, mkdtemp, readFile, realpath, rm, writeFile, readdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { local } from './local-adapter.ts'
import { snapshot } from '../src/tree.ts'
import { DTE, LOCAL, root, setup, teardown, vx } from './local-e2e-fixture.ts'
import { warned } from './warned.js'

beforeEach(setup)
afterEach(teardown)

async function commitProject(
  dir: string,
  config: string,
  files: Record<string, string> = {},
): Promise<void> {
  for (const [rel, text] of Object.entries({
    'vx.config.mjs': config,
    '.gitignore': 'dist\ngen\n',
    ...files,
  })) {
    await mkdir(path.dirname(path.join(root, dir, rel)), { recursive: true })
    await writeFile(path.join(root, dir, rel), text)
  }
  expect(vx(['lock']).exitCode).toBe(0)
  commit()
}

const commit = (): void => {
  Bun.spawnSync(['git', 'add', '-A'], { cwd: root })
  Bun.spawnSync(['git', '-c', 'user.email=t@vx.local', '-c', 'user.name=t', 'commit', '-qm', 'c'], {
    cwd: root,
  })
}

// A restore lays files and removes none: an uncached task's `rm -rf dist`
// on its worker left this machine's old file beside its new one, where a
// local run leaves only the new (2026-11-10).
it('leaves an uncached task’s outputs as its worker left them, an old one gone', async () => {
  await commitProject(
    'sh',
    `export default { name: 'sh', tasks: { build: {
  exec: { command: 'rm -rf dist; mkdir -p dist && cp src/* dist/' },
  inputs: { files: ['src/**'] },
  outputs: { files: ['dist/**'] },
} } }
`,
    { 'src/one.txt': '1\n' },
  )
  const first = vx(['run', 'sh#build'], 'shrink-1')
  expect([first.exitCode, await readdir(path.join(root, 'sh/dist'))]).toEqual([0, ['one.txt']])
  Bun.spawnSync(['git', 'mv', 'sh/src/one.txt', 'sh/src/two.txt'], { cwd: root })
  commit()
  const again = vx(['run', 'sh#build'], 'shrink-2')
  expect([again.exitCode, await readdir(path.join(root, 'sh/dist'))]).toEqual([0, ['two.txt']])
}, 60_000)

// A committed file under a task's outputs it deleted on its worker stayed
// here: a local run leaves it gone (2026-11-10).
it('removes a committed file under its outputs the task deleted on its worker', async () => {
  await commitProject(
    'td',
    `export default { name: 'td', tasks: { build: {
  exec: { command: 'rm -rf out && mkdir -p out && echo new > out/new.txt' },
  outputs: { files: ['out/**'] },
} } }
`,
    { 'out/old.txt': 'old\n' },
  )
  const run = vx(['run', 'td#build'], 'tdel')
  expect([run.exitCode, await readdir(path.join(root, 'td/out'))]).toEqual([0, ['new.txt']])
}, 60_000)

// A key reading an uncached dependency's output was refused as a file the
// commit lacks: the dependency runs on its worker first (2026-11-10).
it('runs a task whose key reads an uncached dependency’s output', async () => {
  await commitProject(
    'ud',
    `export default { name: 'ud', tasks: {
  gen: { exec: { command: 'mkdir -p gen && echo g > gen/g.txt' }, inputs: { files: ['src/**'] }, outputs: { files: ['gen/**'] } },
  build: { dependsOn: ['gen'], exec: { command: 'mkdir -p dist && cp gen/g.txt dist/' }, inputs: { files: ['src/**', 'gen/**'], tasks: [] }, outputs: { files: ['dist/**'] }, cache: true },
} }
`,
    { 'src/s.txt': 's\n' },
  )
  const run = vx(['run', 'ud#build'], 'udo')
  expect([run.exitCode, run.stdout.toString() + run.stderr.toString()]).toEqual([
    0,
    expect.any(String),
  ])
  expect(await readFile(path.join(root, 'ud/dist/g.txt'), 'utf8')).toBe('g\n')
}, 60_000)

// Each worker that builds from a formatter's sources formats its own, and this
// machine gets them: nothing is built or saved from the old text.
it('builds from the sources a formatter rewrote, wherever each runs', async () => {
  const build = (out: string) =>
    `{ dependsOn: ['format'], exec: { command: 'sleep 0.5; mkdir -p ${out} && cat src/* > ${out}/o' }, inputs: { files: ['src/**'] }, outputs: { files: ['${out}/**'] }, cache: true }`
  await commitProject(
    'fm',
    `export default { name: 'fm', tasks: {
  format: { exec: { command: 'for f in src/*; do tr a-z A-Z < $f > t && cat t > $f; done; rm t' }, inputs: { files: ['src/**'] }, outputs: { files: ['src/**'], clean: false } },
  one: ${build('dist/one')}, two: ${build('dist/two')}, three: ${build('dist/three')},
} }
`,
    { 'src/a': 'a\n', 'src/b': 'b\n' },
  )
  const all = ['run', 'fm#one', 'fm#two', 'fm#three']
  const read = (rel: string) => readFile(path.join(root, 'fm', rel), 'utf8')
  const first = vx(all, 'fmt-1')
  expect([first.exitCode, first.stdout.toString() + first.stderr.toString()]).toEqual([
    0,
    expect.any(String),
  ])
  for (const d of ['one', 'two', 'three']) expect(await read(`dist/${d}/o`)).toBe('A\nB\n')
  expect([await read('src/a'), await read('src/b')]).toEqual(['A\n', 'B\n'])
  commit()
  vx(all, 'fmt-2')
  const again = vx(all, 'fmt-3')
  expect(again.stdout.toString().match(/> up-to-date/g)).toHaveLength(3)
}, 90_000)

// A codegen's output was a stray of its dependant's on their worker,
// untracked or committed: the dependant and every task after it
// were never saved, where a local run saves them (2026-12-17).
for (const [name, files, cached] of [
  ['untracked', {}, ''],
  ['committed', { 'src/gen.txt': 'old\n' }, ''],
  // A cached one that ran on the worker too (2026-12-17).
  ['committed, cached', { 'src/gen.txt': 'old\n' }, ', cache: true'],
] as const)
  it(`saves the dependant of a codegen whose ${name} output it keys`, async () => {
    await commitProject(
      'cg',
      `export default { name: 'cg', tasks: {
  gen: { exec: { command: 'cat schema.txt > src/gen.txt' }, inputs: { files: ['schema.txt'] }, outputs: { files: ['src/gen.txt'] }${cached} },
  build: { dependsOn: ['gen'], exec: { command: 'mkdir -p dist && cat src/* > dist/out.txt' }, inputs: { files: ['src/**'], tasks: [] }, outputs: { files: ['dist/**'] }, cache: true },
} }
`,
      { 'schema.txt': 'new\n', 'src/s.txt': 's\n', ...files },
    )
    const first = vx(['run', 'cg#build'], `cg-${name.replace(/\W+/g, '-')}-1`)
    const said = first.stdout.toString() + first.stderr.toString()
    expect([
      first.exitCode,
      /changed after its key|where it ran, but not in this one/.test(said),
    ]).toEqual([0, false])
    const again = vx(['run', 'cg#build'], `cg-${name.replace(/\W+/g, '-')}-2`)
    expect([again.exitCode, /cg#build · linux\.small#/.test(again.stdout.toString())]).toEqual([
      0,
      false,
    ])
    expect(await readFile(path.join(root, 'cg/dist/out.txt'), 'utf8')).toBe('new\ns\n')
    // Its key read the codegen's new bytes, not the checkout's: a new schema misses.
    await writeFile(path.join(root, 'cg/schema.txt'), 'newer\n')
    commit()
    const third = vx(['run', 'cg#build'], `cg-${name.replace(/\W+/g, '-')}-3`)
    expect([third.exitCode, /cg#build · linux\.small#/.test(third.stdout.toString())]).toEqual([
      0,
      true,
    ])
    expect(await readFile(path.join(root, 'cg/dist/out.txt'), 'utf8')).toBe('newer\ns\n')
  }, 60_000)

// The same dependant appending to that output read bytes the key never
// saw: still not saved (2026-12-17).
for (const [name, files] of [
  ['untracked', {}],
  ['committed', { 'src/gen.txt': 'old\n' }],
] as const)
  it(
    `saves no dependant that rewrote its uncached upstream’s ${name} output`,
    warned(async () => {
      await commitProject(
        'cw',
        `export default { name: 'cw', tasks: {
  gen: { exec: { command: 'mkdir -p src && cat schema.txt > src/gen.txt' }, inputs: { files: ['schema.txt'] }, outputs: { files: ['src/gen.txt'] } },
  build: { dependsOn: ['gen'], exec: { command: 'echo z >> src/gen.txt && mkdir -p dist && cat src/* > dist/out.txt' }, inputs: { files: ['src/**'], tasks: [] }, outputs: { files: ['dist/**'] }, cache: true },
} }
`,
        { 'schema.txt': 'new\n', ...files },
      )
      const first = vx(['run', 'cw#build'], `cw-${name}`)
      const said = first.stdout.toString() + first.stderr.toString()
      expect([
        first.exitCode,
        /`cw\/src\/gen\.txt` (changed after|is in the checkout)/.test(said),
      ]).toEqual([0, true])
    }),
    60_000,
  )

// A worker saved a task that rewrote its own input under its key: this
// machine never saw the rewrite, and the next run hit it (2026-10-24).
it(
  'saves no entry under its key for a task that changed its input on its worker',
  warned(async () => {
    const first = vx(['run', 'f#fmt'], 'fmt-1')
    const said = first.stdout.toString() + first.stderr.toString()
    // Said once: the verdict taken before its files landed was taken again
    // after, and the line said twice (2026-12-02).
    expect([
      first.exitCode,
      said.split('`f/in.txt` changed after its key was taken').length - 1,
    ]).toEqual([0, 1])
    const again = vx(['run', 'f#fmt'], 'fmt-2')
    expect([again.exitCode, again.stdout.toString().includes('linux.small#')]).toEqual([0, true])
  }),
  60_000,
)

// local() took a snapshot of its own at its first worker, after a hit had
// restored a committed file: another tree, and every worker was refused
// (2026-10-25).

it('local() checks out the run’s commit, not the tree as it is at its first worker', async () => {
  const { commit } = await snapshot(root)
  await writeFile(path.join(root, 'package.json'), '{"name":"changed"}')
  const a = local()
  await a.relay!()
  await a.spawn({
    run: crypto.randomUUID(),
    relay: '',
    size: 'small',
    max: 1,
    cpu: 1,
    memory: 1e9,
    index: 1,
    id: 'linux.small#1',
    workspaceRoot: root,
    commit,
    env: {},
    exited: () => {},
  })
  const list = Bun.spawnSync(['git', 'worktree', 'list', '--porcelain'], { cwd: root })
  const dir = list.stdout
    .toString()
    .match(/^worktree (.+)$/gm)![1]!
    .slice('worktree '.length)
  expect(await readFile(path.join(dir, 'package.json'), 'utf8')).toBe(
    JSON.stringify({ name: 'ws', private: true }),
  )
  await a.close!()
}, 60_000)

// From the worktree's root, a workspace in a subdirectory of its
// repository had no `.vx/workspace` above: every worker exited
// `unknown command: dte` (2026-10-25).
it('local() starts a worker at the workspace’s place in its repository', async () => {
  const repo = await mkdtemp(path.join(os.tmpdir(), 'vx-dte-sub-'))
  const said = await mkdtemp(path.join(os.tmpdir(), 'vx-dte-pwd-'))
  try {
    const ws = path.join(repo, 'ws')
    await mkdir(ws, { recursive: true })
    await writeFile(path.join(ws, 'package.json'), '{}')
    const git = (...a: string[]) => Bun.spawnSync(['git', ...a], { cwd: repo })
    git('init', '-q')
    git('add', '-A')
    git('-c', 'user.email=t@vx.local', '-c', 'user.name=t', 'commit', '-qm', 'i')
    const a = local({ prepare: `pwd -P > ${JSON.stringify(path.join(said, 'pwd'))}; exit 1` })
    await a.relay!()
    await Promise.resolve(
      a.spawn({
        run: crypto.randomUUID(),
        relay: '',
        size: 'small',
        max: 1,
        cpu: 1,
        memory: 1e9,
        index: 1,
        id: 'linux.small#1',
        workspaceRoot: ws,
        commit: (await snapshot(ws)).commit,
        env: {},
        exited: () => {},
      }),
    ).catch(() => {})
    const list = git('worktree', 'list', '--porcelain')
    const dir = list.stdout
      .toString()
      .match(/^worktree (.+)$/gm)![1]!
      .slice('worktree '.length)
    expect((await readFile(path.join(said, 'pwd'), 'utf8')).trim()).toBe(
      await realpath(path.join(dir, 'ws')),
    )
    await a.close!()
  } finally {
    await rm(repo, { recursive: true, force: true })
    await rm(said, { recursive: true, force: true })
  }
}, 60_000)

// `vx watch` runs again in one process: a `local()` the last run closed
// started no worker, and the run's tasks were aborted (2026-10-24).
it('local() starts workers again after a run closed it', async () => {
  const a = local()
  await a.relay!()
  await a.close!()
  await a.relay!()
  await a.spawn({
    run: crypto.randomUUID(),
    relay: '',
    size: 'small',
    max: 1,
    cpu: 1,
    memory: 1e9,
    index: 1,
    id: 'linux.small#1',
    workspaceRoot: root,
    commit: (await snapshot(root)).commit,
    env: {},
    exited: () => {},
  })
  const trees = Bun.spawnSync(['git', 'worktree', 'list', '--porcelain'], { cwd: root })
  expect(trees.stdout.toString().match(/^worktree /gm)?.length).toBe(2)
  await a.close!()
}, 60_000)

// A closed run stopped a prepare's shell alone: an install it started
// (`bun install && …` keeps the shell) kept running, writing into a
// worktree being removed.
it('local() stops a prepare’s whole process tree at close', async () => {
  const said = await mkdtemp(path.join(os.tmpdir(), 'vx-dte-prep-'))
  const began = path.join(said, 'began')
  const late = path.join(said, 'late')
  // Liveness by what it writes, not by pid: a killed child under a pid 1
  // that does not reap still answers `kill -0`.
  try {
    const a = local({
      prepare: `(touch ${JSON.stringify(began)}; sleep 1; touch ${JSON.stringify(late)}) & wait; true`,
    })
    await a.relay!()
    const spawned = Promise.resolve(
      a.spawn({
        run: crypto.randomUUID(),
        relay: '',
        size: 'small',
        max: 1,
        cpu: 1,
        memory: 1e9,
        index: 1,
        id: 'linux.small#1',
        workspaceRoot: root,
        commit: (await snapshot(root)).commit,
        env: {},
        exited: () => {},
      }),
    ).catch(() => {})
    for (let i = 0; i < 400 && !(await Bun.file(began).exists()); i++) await Bun.sleep(25)
    expect(await Bun.file(began).exists()).toBe(true)
    await a.close!()
    await spawned
    await Bun.sleep(1_500)
    expect(await Bun.file(late).exists()).toBe(false)
  } finally {
    await rm(said, { recursive: true, force: true })
  }
}, 60_000)

it('says why a worker never joined, and fails the run when none can', async () => {
  await writeFile(
    path.join(root, '.vx/workspace.mjs'),
    `import { dte } from ${JSON.stringify(DTE)}
import { local } from ${JSON.stringify(LOCAL)}
export default { plugins: [dte({ workers: { linux: { machines: { small: { max: 1, cpu: 1, memory: '1GB' } } } }, adapter: local({ prepare: 'echo no bun here >&2; exit 4' }) })] }
`,
  )
  Bun.spawnSync(
    ['git', '-c', 'user.email=t@vx.local', '-c', 'user.name=t', 'commit', '-qam', 'p'],
    {
      cwd: root,
    },
  )
  const r = vx(['run', 'a#gen'], 'e2e-none')
  const out = r.stdout.toString() + r.stderr.toString()
  expect(r.exitCode).not.toBe(0)
  expect(out).toMatch(/linux.small#1  failed  prepare exited 4: no bun here/)
  expect(out).toContain('no worker could start')
  const log = out.match(/\(log: ([^)]+)\)/)?.[1]
  expect(log === undefined ? '' : await readFile(log, 'utf8')).toBe('no bun here\n')
  if (log !== undefined) await rm(path.dirname(log), { recursive: true, force: true })
}, 60_000)

// pnpm prints an install's error on stdout: a prepare that said only there
// failed with no reason and no log.
it("says a prepare's reason it printed on stdout", async () => {
  await writeFile(
    path.join(root, '.vx/workspace.mjs'),
    `import { dte } from ${JSON.stringify(DTE)}
import { local } from ${JSON.stringify(LOCAL)}
export default { plugins: [dte({ workers: { linux: { machines: { small: { max: 1, cpu: 1, memory: '1GB' } } } }, adapter: local({ prepare: 'echo ERR_PNPM_NO_LOCKFILE none; exit 4' }) })] }
`,
  )
  Bun.spawnSync(
    ['git', '-c', 'user.email=t@vx.local', '-c', 'user.name=t', 'commit', '-qam', 'p'],
    { cwd: root },
  )
  const r = vx(['run', 'a#gen'], 'e2e-stdout')
  const out = r.stdout.toString() + r.stderr.toString()
  const log = out.match(/\(log: ([^)]+)\)/)?.[1]
  if (log !== undefined) await rm(path.dirname(log), { recursive: true, force: true })
  expect(out).toMatch(/linux.small#1  failed  prepare exited 4: ERR_PNPM_NO_LOCKFILE none/)
}, 60_000)

// A worker stayed on the snapshot's own commit: keyed on the commit id, every
// worker was refused, and an uncached tag named a commit that exists nowhere
// (2026-12-23).
it('a task reads the checkout’s own commit id with uncommitted changes', async () => {
  await commitProject(
    'id',
    `export default { name: 'id', tasks: {
  keyed: { exec: { command: 'mkdir -p dist && git rev-parse HEAD > dist/id && cat src >> dist/id' },
    inputs: { files: ['src'], workspaceRuntime: ['git rev-parse HEAD'] },
    outputs: { files: ['dist/**'] }, cache: true },
  tag: { exec: { command: 'mkdir -p gen && git rev-parse HEAD > gen/id' }, outputs: { files: ['gen/**'] } },
} }
`,
    { src: 'committed\n' },
  )
  await writeFile(path.join(root, 'id/src'), 'uncommitted\n')
  const head = Bun.spawnSync(['git', 'rev-parse', 'HEAD'], { cwd: root }).stdout.toString()
  const run = vx(['run', 'id#keyed', 'id#tag'], 'commit-id')
  expect(run.exitCode, run.stderr.toString()).toBe(0)
  expect(await readFile(path.join(root, 'id/dist/id'), 'utf8')).toBe(`${head}uncommitted\n`)
  expect(await readFile(path.join(root, 'id/gen/id'), 'utf8')).toBe(head)
}, 60_000)

it('workers run the tracked files as they are, uncommitted changes too', async () => {
  // Committed without dte(), as a user trying it first: a worktree of HEAD
  // alone had no `dte` verb, so every worker exited.
  const ws = path.join(root, '.vx/workspace.mjs')
  const withDte = await readFile(ws, 'utf8')
  await writeFile(ws, 'export default { plugins: [] }\n')
  const git = (...a: string[]) =>
    Bun.spawnSync(['git', '-c', 'user.email=t@vx.local', '-c', 'user.name=t', ...a], { cwd: root })
  git('commit', '-qam', 'no dte')
  await writeFile(ws, withDte)
  const r = vx(['run', 'a#gen'], 'e2e-dirty')
  const out = r.stdout.toString() + r.stderr.toString()
  expect([r.exitCode, out]).toEqual([0, expect.stringContaining(' · linux.small#')])
  // Nothing was committed or reset to get there.
  expect(git('status', '--porcelain').stdout.toString()).toContain(' M .vx/workspace.mjs\n')
}, 60_000)

// A `.gitattributes` committed after the file: this disk kept LF, which
// the key read, the worker's worktree checked it out CRLF, and the CRLF
// copy was saved under that key, a stale hit for the next run (2026-11-08).
it('runs a task on the bytes its key read, not those a git filter checks out', async () => {
  const git = (...a: string[]) =>
    Bun.spawnSync(['git', '-c', 'user.email=t@vx.local', '-c', 'user.name=t', ...a], { cwd: root })
  await writeFile(path.join(root, '.gitattributes'), 'e/src/*.txt text eol=crlf\n')
  git('add', '.gitattributes')
  git('commit', '-qm', 'crlf')
  const r = vx(['run', 'e#copy'], 'e2e-eol')
  const out = r.stdout.toString() + r.stderr.toString()
  expect([r.exitCode, out]).toEqual([0, expect.stringContaining(' · linux.small#')])
  expect(await readFile(path.join(root, 'e/out/t.txt'), 'utf8')).toBe('a\nb\n')
  // Checked out CRLF here too: the commit holds LF, so no worker has the bytes the key reads.
  await rm(path.join(root, 'e/src/t.txt'))
  git('checkout', 'e/src/t.txt')
  const crlf = vx(['run', 'e#copy'], 'e2e-crlf')
  expect([crlf.exitCode, crlf.stdout.toString() + crlf.stderr.toString()]).toEqual([
    1,
    expect.stringContaining(
      'e#copy keys e/src/t.txt, which is on disk other than the commit workers check out holds it',
    ),
  ])
}, 60_000)

// A committed build output (a GitHub Action's dist/) is keyed by the
// commit's bytes (core, #5570); its own build rewrote it here, and the run
// was refused as a file on disk other than the commit (2026-11-28).
it('runs a task whose committed output its last build rewrote', async () => {
  await commitProject(
    'co',
    `export default { name: 'co', tasks: { build: { cache: true,
  exec: { command: 'cat src/f > out.txt; date +%N >> out.txt' },
  inputs: { files: ['src/**'] },
  outputs: { files: ['out.txt'] },
} } }
`,
    { 'src/f': 'f\n', 'out.txt': 'committed\n' },
  )
  for (const n of [1, 2, 3]) {
    await writeFile(path.join(root, 'co/src/f'), `${n}\n`)
    const r = vx(['run', 'co#build'], `own-out-${n}`)
    expect([r.exitCode, r.stdout.toString() + r.stderr.toString()]).toEqual([
      0,
      expect.stringContaining(' · linux.small#'),
    ])
    expect(await readFile(path.join(root, 'co/out.txt'), 'utf8')).toStartWith(`${n}\n`)
  }
}, 60_000)

// A worker cleared every file under a task's output globs, its upstream's
// too: an additive task (outputs over its upstream's tree) found the files
// it builds on gone (2026-10-24).
it('leaves an upstream’s files in place for an additive task on its worker', async () => {
  const ws = path.join(root, '.vx/workspace.mjs')
  await writeFile(
    ws,
    (await readFile(ws, 'utf8')).replace(
      'export default {',
      'export default { run: { rules: { exclusiveOutputs: false } },',
    ),
  )
  await mkdir(path.join(root, 'ad'))
  await writeFile(
    path.join(root, 'ad/vx.config.mjs'),
    `const outputs = { files: ['dist/**'] }
export default { name: 'ad', tasks: {
  up: { exec: { command: 'mkdir -p dist && echo up > dist/a.txt' }, inputs: { files: ['vx.config.mjs'] }, outputs, cache: true },
  dep: { dependsOn: ['up'], exec: { command: 'mkdir -p dist/ind && cp dist/a.txt dist/ind/b.txt' }, inputs: { files: ['vx.config.mjs'] }, outputs, cache: true },
} }
`,
  )
  await writeFile(path.join(root, 'ad/.gitignore'), 'dist\n')
  expect(vx(['lock']).exitCode).toBe(0)
  const git = (...a: string[]) =>
    Bun.spawnSync(['git', '-c', 'user.email=t@vx.local', '-c', 'user.name=t', ...a], { cwd: root })
  git('add', '-A')
  git('commit', '-qm', 'ad')
  const r = vx(['run', 'ad#dep'], 'additive')
  expect([r.exitCode, r.stdout.toString() + r.stderr.toString()]).toEqual([0, expect.any(String)])
  expect(await readFile(path.join(root, 'ad/dist/ind/b.txt'), 'utf8')).toBe('up\n')
}, 60_000)

// A worker saved an additive task's upstream files in its entry: a hit
// whose key did not fold the upstream's replayed its old bytes over the
// new ones (2026-10-24). `none` keeps this machine's save from replacing
// the worker's entry.
it('saves only the files an additive task wrote on its worker', async () => {
  const ws = path.join(root, '.vx/workspace.mjs')
  await writeFile(
    ws,
    (await readFile(ws, 'utf8')).replace(
      'export default {',
      'export default { run: { rules: { exclusiveOutputs: false } },',
    ),
  )
  await mkdir(path.join(root, 'ad'))
  await writeFile(path.join(root, 'ad/v.txt'), '1\n')
  await writeFile(
    path.join(root, 'ad/vx.config.mjs'),
    `const outputs = { files: ['dist/**'] }
export default { name: 'ad', tasks: {
  up: { exec: { command: 'mkdir -p dist && cp v.txt dist/a.txt' }, inputs: { files: ['v.txt'] }, outputs, cache: true },
  add: { dependsOn: ['up'], exec: { command: 'echo b > dist/b.txt' }, inputs: { files: ['vx.config.mjs'], tasks: [] }, outputs, cache: true },
} }
`,
  )
  await writeFile(path.join(root, 'ad/.gitignore'), 'dist\n')
  expect(vx(['lock']).exitCode).toBe(0)
  const git = (...a: string[]) =>
    Bun.spawnSync(['git', '-c', 'user.email=t@vx.local', '-c', 'user.name=t', ...a], { cwd: root })
  git('add', '-A')
  git('commit', '-qm', 'ad')
  const first = vx(['run', 'ad#add', '--cache-download=none'], 'add-1')
  expect([first.exitCode, first.stdout.toString() + first.stderr.toString()]).toEqual([
    0,
    expect.any(String),
  ])
  await writeFile(path.join(root, 'ad/v.txt'), '2\n')
  git('commit', '-qam', 'v2')
  const again = vx(['run', 'ad#add'], 'add-2')
  expect([again.exitCode, await readFile(path.join(root, 'ad/dist/a.txt'), 'utf8')]).toEqual([
    0,
    '2\n',
  ])
}, 60_000)

// An additive task that removed an upstream's file was saved under its
// key: a hit left the file it removes in place. Core saves none (2026-10-24).
it('saves no entry for an additive task that removed an upstream’s file', async () => {
  const ws = path.join(root, '.vx/workspace.mjs')
  await writeFile(
    ws,
    (await readFile(ws, 'utf8')).replace(
      'export default {',
      'export default { run: { rules: { exclusiveOutputs: false } },',
    ),
  )
  await mkdir(path.join(root, 'ad'))
  await writeFile(
    path.join(root, 'ad/vx.config.mjs'),
    `const outputs = { files: ['dist/**'] }
export default { name: 'ad', tasks: {
  up: { exec: { command: 'mkdir -p dist && echo up > dist/a.txt' }, inputs: { files: ['vx.config.mjs'] }, outputs, cache: true },
  prune: { dependsOn: ['up'], exec: { command: 'rm dist/a.txt && echo b > dist/b.txt' }, inputs: { files: ['vx.config.mjs'] }, outputs, cache: true },
} }
`,
  )
  await writeFile(path.join(root, 'ad/.gitignore'), 'dist\n')
  expect(vx(['lock']).exitCode).toBe(0)
  const git = (...a: string[]) =>
    Bun.spawnSync(['git', '-c', 'user.email=t@vx.local', '-c', 'user.name=t', ...a], { cwd: root })
  git('add', '-A')
  git('commit', '-qm', 'ad')
  const first = vx(['run', 'ad#prune'], 'prune-1')
  expect([first.exitCode, first.stdout.toString() + first.stderr.toString()]).toEqual([
    0,
    expect.any(String),
  ])
  await rm(path.join(root, 'ad/dist'), { recursive: true, force: true })
  const again = vx(['run', 'ad#prune'], 'prune-2')
  expect([again.exitCode, await Bun.file(path.join(root, 'ad/dist/a.txt')).exists()]).toEqual([
    0,
    false,
  ])
}, 60_000)

// The second task of a committed `dist` removes the page of a deleted source.
// A worker's build of it was saved, and every hit left the page there.
it('saves no build of a worker that removed a committed page of a shared dist', async () => {
  const ws = path.join(root, '.vx/workspace.mjs')
  const text = await readFile(ws, 'utf8')
  const rules = 'export default { run: { rules: { exclusiveOutputs: false } },'
  await writeFile(ws, text.replace('export default {', rules))
  const git = (...a: string[]) =>
    Bun.spawnSync(['git', '-c', 'user.email=t@vx.local', '-c', 'user.name=t', ...a], { cwd: root })
  const page = (kind: string, more = '') => `${kind}: { ${more} exec: { command:
    'mkdir -p dist; for f in ${kind}/*; do cp $f dist/$(basename $f).${kind}; done; for o in dist/*.${kind}; do [ -f ${kind}/$(basename $o .${kind}) ] || rm $o; done' },
    inputs: { files: ['${kind}/**'] }, outputs: { files: ['dist/**'] }, cache: true }`
  await commitProject(
    'cd',
    `export default { name: 'cd', tasks: { ${page('js')}, ${page('css', "dependsOn: ['js'],")} } }`,
    {
      '.gitignore': '',
      'js/a': '1\n',
      'css/a': '1\n',
      'css/b': '1\n',
      'dist/a.js': '1\n',
      'dist/a.css': '1\n',
      'dist/b.css': '1\n',
    },
  )
  const run = (id: string) => {
    const r = vx(['run', 'cd#css'], id)
    expect([r.exitCode, r.stdout.toString() + r.stderr.toString()]).toEqual([0, expect.any(String)])
  }
  run('cd-1')
  await rm(path.join(root, 'cd/css/b'))
  git('commit', '-qam', 'no b')
  run('cd-2')
  // Another checkout of this commit has the page.
  git('checkout', '-q', '--', 'cd/dist')
  run('cd-3')
  expect((await readdir(path.join(root, 'cd/dist'))).toSorted()).toEqual(['a.css', 'a.js'])
}, 60_000)

/** Project `dir` of `config`, its other `files` and a `.gitignore` of `dist`, committed. */

// A run whose vx was killed never closed: its worktrees stay until the next
// `local()` run that starts a worker removes them, once their owner is gone.
// One whose owner still runs is another run's, and stays.
it('local() reclaims the worktrees of a run whose vx was killed, not a live one’s', async () => {
  const dead = Bun.spawn(['true'])
  await dead.exited
  const leftover = async (owner: number): Promise<string> => {
    const base = await mkdtemp(path.join(os.tmpdir(), 'vx-dte-'))
    await writeFile(path.join(base, 'owner'), String(owner))
    const add = Bun.spawnSync(['git', 'worktree', 'add', '-q', '--detach', path.join(base, '1')], {
      cwd: root,
    })
    expect(add.exitCode).toBe(0)
    return base
  }
  const killed = await leftover(dead.pid)
  const live = await leftover(process.pid)
  const trees = (): string[] =>
    Bun.spawnSync(['git', 'worktree', 'list', '--porcelain'], { cwd: root })
      .stdout.toString()
      .split('\n')
      .filter((l) => l.startsWith('worktree '))
      .map((l) => path.dirname(l.slice('worktree '.length)))
  const exists = async (d: string) => (await readdir(d).catch(() => null)) !== null
  try {
    const a = local()
    await a.relay!()
    await a.spawn({
      run: crypto.randomUUID(),
      relay: '',
      size: 'small',
      max: 1,
      cpu: 1,
      memory: 1e9,
      index: 1,
      id: 'linux.small#1',
      workspaceRoot: root,
      commit: (await snapshot(root)).commit,
      env: {},
      exited: () => {},
    })
    await a.close!()
    for (let i = 0; i < 200 && (await exists(killed)); i++) await Bun.sleep(50)
    for (let i = 0; i < 200 && trees().includes(killed); i++) await Bun.sleep(50)
    expect({
      killed: await exists(killed),
      killedListed: trees().includes(killed),
      live: await exists(live),
      liveListed: trees().includes(live),
    }).toEqual({ killed: false, killedListed: false, live: true, liveListed: true })
  } finally {
    await rm(killed, { recursive: true, force: true })
    await rm(live, { recursive: true, force: true })
    Bun.spawnSync(['git', 'worktree', 'prune'], { cwd: root })
  }
}, 60_000)

// Two workers' worktrees added at once: git read the first's half-written
// record while adding the second, refused it ("failed to read
// .git/worktrees/1/commondir: Success"), and that worker never joined
// (2026-11-24). A `git` that refuses the first add the same way stands in.
it('adds a worktree again that git refused over another one being added', async () => {
  const bin = await mkdtemp(path.join(os.tmpdir(), 'vx-dte-git-'))
  try {
    const marker = path.join(bin, 'refused')
    await writeFile(
      path.join(bin, 'git'),
      `#!/bin/sh
if [ "$1 $2" = "worktree add" ] && [ ! -e ${marker} ]; then
  : > ${marker}
  echo 'fatal: failed to read .git/worktrees/1/commondir: Success' >&2
  exit 128
fi
exec ${Bun.which('git')} "$@"
`,
      { mode: 0o755 },
    )
    const r = vx(['run', 'a#gen'], 'refused-add', { PATH: `${bin}:${process.env['PATH']}` })
    const out = r.stdout.toString() + r.stderr.toString()
    expect([r.exitCode, await Bun.file(marker).exists(), out.includes('git worktree add')]).toEqual(
      [0, true, false],
    )
  } finally {
    await rm(bin, { recursive: true, force: true })
  }
}, 60_000)
