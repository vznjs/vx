// A save or a command start asks only the tasks its own key folds. Both
// scanned the run's whole dirty set, and each task kept a bit-set as wide
// as the graph: 101,000 per-file test tasks (1,000 projects of a build and
// 100 tests on it) ran past 11 min cold at 3.5 GB; 96 s once each walks
// only its own closure.

import * as fs from 'node:fs'
import { readFileSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, spyOn } from 'bun:test'
import {
  addedInput,
  GitFilesCache,
  type InputListing,
  resolveInputs,
  SharedLooks,
  throughLooks,
} from '../src/cache/index.js'
import type { TaskNode, TaskOutcome } from '../src/graph/index.js'
import { commandWindows } from '../src/orchestrator/command-windows.js'
import type { ExecuteArgs, RunContext } from '../src/orchestrator/execute-task.js'
import { KeyedTasks } from '../src/orchestrator/upstream-inputs.js'
import { run } from './helpers/orchestrator.js'
import { addProject, gitInitCommit, makeWorkspace } from './helpers/workspace.js'
import type { Logger } from '../src/report/index.js'

let root: string | undefined
afterEach(async () => {
  if (root !== undefined) await rm(root, { recursive: true, force: true })
})

const PROJECTS = 40
const TESTS = 25

it('a save and a start ask only their own closure, not every dirty task', async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'vx-scale-'))
  const nodes = new Map<string, TaskNode>()
  const node = (id: string, dir: string, deps: string[]) =>
    nodes.set(id, {
      id,
      projectName: path.basename(dir),
      projectDir: dir,
      taskName: id.split('#')[1],
      config: { exec: { command: 'true' }, inputs: { files: ['src/**'] }, outputs: { files: [] } },
      deps,
      requested: false,
    } as unknown as TaskNode)
  for (let p = 0; p < PROJECTS; p++) {
    const dir = path.join(root, `p${p}`)
    await mkdir(path.join(dir, 'src'), { recursive: true })
    writeFileSync(path.join(dir, 'src/a'), 'A\n')
    node(`p${p}#build`, dir, [])
    for (let t = 0; t < TESTS; t++) node(`p${p}#t${t}`, dir, [`p${p}#build`])
  }
  const keyed = new KeyedTasks(nodes, 0, 0)
  const run = {
    workspaceRoot: root,
    cacheDir: root,
    cache: { memo: { hashFile: async () => 'A' } },
  }
  const args = (id: string) =>
    ({ node: nodes.get(id)!, run, executor: {} }) as unknown as ExecuteArgs
  for (const id of nodes.keys()) {
    keyed.dispatched(args(id))
    const file = path.join(nodes.get(id)!.projectDir, 'src/a')
    const since = fs.lstatSync(file).ctimeMs + 10_000
    keyed.ran(args(id), { facts: [{ path: file, digest: 'A', since }] }, since)
  }
  // Every lookup the asks make, whatever map: the dirty scan paid one per dirty task.
  const gets = spyOn(Map.prototype, 'get')
  try {
    const last = args(`p${PROJECTS - 1}#t0`)
    await keyed.starting(last)
    expect(await keyed.moved(last)).toBeUndefined()
    expect(gets.mock.calls.length).toBeLessThan(TESTS)
  } finally {
    gets.mockRestore()
  }
})

it('a task marked dirty while a save awaits is still asked by that save', async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'vx-scale-'))
  const nodes = new Map<string, TaskNode>()
  const file = (p: string) => path.join(root!, p, 'src/a')
  const node = (id: string, deps: string[]) => {
    const dir = path.join(root!, id.split('#')[0]!)
    nodes.set(id, {
      id,
      projectName: path.basename(dir),
      projectDir: dir,
      taskName: id.split('#')[1],
      config: { exec: { command: 'true' }, inputs: { files: ['src/**'] }, outputs: { files: [] } },
      deps,
      requested: false,
    } as unknown as TaskNode)
  }
  for (const p of ['lib', 'other']) {
    await mkdir(path.dirname(file(p)), { recursive: true })
    writeFileSync(file(p), 'A\n')
  }
  node('lib#build', [])
  node('other#build', [])
  node('probe#build', ['other#build'])
  node('app#build', ['lib#build', 'other#build'])
  let release = () => {}
  const gate = new Promise<void>((r) => (release = r))
  const run = {
    workspaceRoot: root,
    cacheDir: root,
    cache: {
      memo: {
        // lib's hash waits on the gate: the save awaits it.
        hashFile: async (f: string) =>
          f === file('lib') ? gate.then(() => 'A') : readFileSync(f, 'utf8').trim(),
      },
    },
  }
  const windows = commandWindows()
  const keyed = new KeyedTasks(nodes, 0, 0, windows)
  const args = (id: string) =>
    ({ node: nodes.get(id)!, run, executor: {} }) as unknown as ExecuteArgs
  for (const p of ['lib', 'other']) {
    const ctime = fs.lstatSync(file(p)).ctimeMs
    keyed.dispatched(args(`${p}#build`))
    // Read in its own tick: judged by its bytes.
    keyed.ran(
      args(`${p}#build`),
      { facts: [{ path: file(p), digest: 'A', since: ctime }] },
      ctime + 1,
    )
  }
  // other's inputs found unmoved: it leaves the dirty set.
  expect(await keyed.moved(args('probe#build'))).toBeUndefined()
  const checking = keyed.moved(args('app#build'))
  // While app's save awaits lib's hash, other#gen writes other.
  const close = windows.open('other#gen', path.join(root, 'other'), 'project')
  await Bun.sleep(20)
  writeFileSync(file('other'), 'B\n')
  close()
  release()
  // Before the fix: the walk was taken before the window; app saved over B.
  expect((await checking)?.file).toBe(file('other'))
})

it('a save reads a folder its tasks share once, however many list it', async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'vx-scale-'))
  const dir = path.join(root, 'a')
  const file = path.join(dir, 'src/a')
  await mkdir(path.dirname(file), { recursive: true })
  writeFileSync(file, 'A\n')
  const N = 200
  const nodes = new Map<string, TaskNode>()
  for (let i = 0; i < N; i++)
    nodes.set(`a#t${i}`, {
      id: `a#t${i}`,
      projectName: 'a',
      projectDir: dir,
      taskName: `t${i}`,
      config: { exec: { command: 'true' }, inputs: { files: ['src/**'] }, outputs: { files: [] } },
      deps: i === 0 ? [] : [`a#t${i - 1}`],
      requested: false,
    } as unknown as TaskNode)
  const listing: InputListing = {
    root: dir,
    workspaceRoot: root,
    listed: ['src/a'],
    isInput: () => true,
    linked: () => false,
    nested: () => false,
    prefixes: ['src'],
    below: () => true,
    literals: [],
  }
  // Listed after every write here: only a read finds nothing new.
  const listedAt = Date.now() + 60_000
  const added = (quick?: boolean) => addedInput([listing], new Set([file]), listedAt, quick)
  const keyed = new KeyedTasks(nodes, 0, 0, commandWindows())
  const run = {
    workspaceRoot: root,
    cacheDir: root,
    cache: { memo: { hashFile: async () => 'A' } },
  }
  const args = (i: number) =>
    ({ node: nodes.get(`a#t${i}`)!, run, executor: {} }) as unknown as ExecuteArgs
  const since = fs.lstatSync(file).ctimeMs + 10_000
  for (let i = 0; i < N; i++) {
    keyed.dispatched(args(i))
    keyed.ran(args(i), { facts: [{ path: file, digest: 'A', since }], added }, since)
  }
  const reads = spyOn(fs, 'readdirSync')
  try {
    expect(await keyed.moved(args(N - 1))).toBeUndefined()
    // Before the fix: once per task under the save, N - 1.
    expect(reads.mock.calls.filter(([p]) => p === path.join(dir, 'src')).length).toBe(1)
  } finally {
    reads.mockRestore()
  }
})

it('a file added while a save awaits is seen by the tasks it asks after', async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'vx-scale-'))
  const dir = path.join(root, 'a')
  const file = path.join(dir, 'src/a')
  await mkdir(path.dirname(file), { recursive: true })
  writeFileSync(file, 'A\n')
  Bun.spawnSync({ cmd: ['git', 'init', '-q'], cwd: root })
  const nodes = new Map<string, TaskNode>()
  const add = (id: string, deps: string[]) =>
    nodes.set(id, {
      id,
      projectName: 'a',
      projectDir: dir,
      taskName: id.split('#')[1],
      config: { exec: { command: 'true' }, inputs: { files: ['src/**'] }, outputs: { files: [] } },
      deps,
      requested: false,
    } as unknown as TaskNode)
  add('a#t0', [])
  add('a#t1', [])
  add('a#t2', [])
  add('a#save', ['a#t2', 'a#t1', 'a#t0'])
  const listing: InputListing = {
    root: dir,
    workspaceRoot: root,
    listed: ['src/a'],
    isInput: () => true,
    linked: () => false,
    nested: () => false,
    prefixes: ['src'],
    below: () => true,
    literals: [],
  }
  await Bun.sleep(50)
  const listedAt = Date.now()
  const added = (quick?: boolean) => addedInput([listing], new Set([file]), listedAt, quick)
  let release = () => {}
  const gate = new Promise<void>((r) => (release = r))
  const hashed = path.join(dir, 'h')
  writeFileSync(hashed, 'H\n')
  const run = {
    workspaceRoot: root,
    cacheDir: root,
    cache: { memo: { hashFile: async () => gate.then(() => 'H') } },
  }
  const windows = commandWindows()
  const keyed = new KeyedTasks(nodes, 0, 0, windows)
  const args = (id: string) =>
    ({ node: nodes.get(id)!, run, executor: {} }) as unknown as ExecuteArgs
  const later = fs.lstatSync(file).ctimeMs + 10_000
  for (const id of ['a#t0', 'a#t2']) {
    keyed.dispatched(args(id))
    keyed.ran(args(id), { facts: [{ path: file, digest: 'A', since: later }], added }, later)
  }
  // t1 is judged by its bytes: the save awaits its hash between t0 and t2.
  const ctime = fs.lstatSync(hashed).ctimeMs
  keyed.dispatched(args('a#t1'))
  keyed.ran(args('a#t1'), { facts: [{ path: hashed, digest: 'H', since: ctime }] }, ctime + 1)
  const checking = keyed.moved(args('a#save'))
  const close = windows.open('a#gen', dir, 'project')
  writeFileSync(path.join(dir, 'src/new'), 'N\n')
  close()
  release()
  // Before the fix: t2 looked at src/ as t0 read it, before the window.
  expect((await checking)?.file).toBe(path.join(dir, 'src/new'))
})

it('a command window costs its projects, not each of their tasks', async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'vx-scale-'))
  const dir = path.join(root, 'p')
  await mkdir(path.join(dir, 'src'), { recursive: true })
  const file = path.join(dir, 'src/a')
  writeFileSync(file, 'A\n')
  const nodes = new Map<string, TaskNode>()
  const TASKS = 2_000
  for (let t = 0; t < TASKS; t++)
    nodes.set(`p#t${t}`, {
      id: `p#t${t}`,
      projectName: 'p',
      projectDir: dir,
      taskName: `t${t}`,
      config: { exec: { command: 'true' }, inputs: { files: ['src/**'] }, outputs: { files: [] } },
      deps: t === 0 ? [] : ['p#t0'],
      requested: false,
    } as unknown as TaskNode)
  const windows = commandWindows()
  const keyed = new KeyedTasks(nodes, 0, 0, windows)
  const run = {
    workspaceRoot: root,
    cacheDir: root,
    cache: { memo: { hashFile: async () => 'A' } },
  }
  const args = (id: string) =>
    ({ node: nodes.get(id)!, run, executor: {} }) as unknown as ExecuteArgs
  const since = fs.lstatSync(file).ctimeMs
  for (const id of nodes.keys()) {
    keyed.dispatched(args(id))
    keyed.ran(args(id), { facts: [{ path: file, digest: 'A', since }] }, since)
  }
  // A save finds them unmoved: clean.
  expect(await keyed.moved(args('p#t1'))).toBeUndefined()
  // The first window lists the project directories once.
  windows.open('p#t0', dir, 'project')()
  // Each window marked every keyed task of its project: tasks² per project.
  const adds = spyOn(Set.prototype, 'add')
  try {
    for (let t = 0; t < 50; t++) windows.open(`p#t${t}`, dir, 'project')()
    expect(adds.mock.calls.length).toBeLessThan(100)
  } finally {
    adds.mockRestore()
  }
  // Still asked: t0 moved under a window, so a save that folds it sees it.
  await Bun.sleep(20)
  writeFileSync(file, 'B\n')
  const hashed = { ...run, cache: { memo: { hashFile: async () => 'B' } } }
  const last = { node: nodes.get('p#t1')!, run: hashed, executor: {} } as unknown as ExecuteArgs
  windows.open('p#t1', dir, 'project')
  expect(await keyed.moved(last)).toBeDefined()
})

it('a file moved mid-run costs the end sweep one walk, not one per saved entry', async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'vx-scale-'))
  const N = 400
  const MOVED = N - 3
  const nodes = new Map<string, TaskNode>()
  const file = (i: number) => path.join(root!, `p${i}`, 'src/a')
  for (let i = 0; i < N; i++) {
    await mkdir(path.dirname(file(i)), { recursive: true })
    writeFileSync(file(i), 'A\n')
    nodes.set(`p${i}#build`, {
      id: `p${i}#build`,
      projectName: `p${i}`,
      projectDir: path.join(root, `p${i}`),
      taskName: 'build',
      config: { exec: { command: 'true' }, inputs: { files: ['src/**'] }, outputs: { files: [] } },
      deps: i === 0 ? [] : [`p${i - 1}#build`],
      requested: false,
    } as unknown as TaskNode)
  }
  const discarded: string[] = []
  const run = {
    workspaceRoot: root,
    cacheDir: root,
    cache: {
      memo: { hashFile: async (f: string) => readFileSync(f, 'utf8').trim() },
      discard: async (hash: string) => void discarded.push(hash),
    },
  }
  const keyed = new KeyedTasks(nodes, 0, 0)
  for (let i = 0; i < N; i++) {
    const args = { node: nodes.get(`p${i}#build`)!, run, executor: {} } as unknown as ExecuteArgs
    const since = fs.lstatSync(file(i)).ctimeMs
    keyed.dispatched(args)
    keyed.ran(args, { facts: [{ path: file(i), digest: 'A', since }] }, since + 1)
    keyed.saved(args, `h${i}`)
  }
  await Bun.sleep(20)
  writeFileSync(file(MOVED), 'B\n')
  const log = { warn: () => {}, info: () => {}, status: () => {} } as unknown as Logger
  // A set per entry, filled with its whole closure: N² / 2 adds on this chain.
  const adds = spyOn(Set.prototype, 'add')
  try {
    const removed = await keyed.sweep(run as unknown as RunContext, log)
    expect([...removed]).toEqual([`p${N - 2}#build`, `p${N - 1}#build`])
    expect(adds.mock.calls.length).toBeLessThan(10 * N)
  } finally {
    adds.mockRestore()
  }
  expect(discarded).toEqual([`h${N - 2}`, `h${N - 1}`])
})

it('a run that saves nothing looks at no upstream inputs; one that may save still does', async () => {
  const root = await makeWorkspace({ prefix: 'vx-scale-' })
  const task = (name: string, dep: string | undefined, cached: boolean) =>
    `${name}: { exec: { command: 'true' }, inputs: { files: ['src/**'] }, outputs: { files: [] },
      ${dep === undefined ? '' : `dependsOn: ['${dep}'],`} ${cached ? 'cache: true' : ''} }`
  await addProject(
    root,
    'a',
    `export default { tasks: {
      ${task('u0', undefined, false)}, ${task('u1', 'u0', false)}, ${task('u2', 'u1', false)},
      ${task('c0', undefined, true)}, ${task('c1', 'c0', true)}, ${task('c2', 'c1', true)},
      ${task('top', 'u1', true)},
    } }`,
  )
  const starting = spyOn(KeyedTasks.prototype, 'starting')
  const looks = async (options: Partial<Parameters<typeof run>[0]>): Promise<string[]> => {
    starting.mockClear()
    const { ok } = await run({ cwd: root, ...options } as Parameters<typeof run>[0])
    expect(ok).toBe(true)
    return starting.mock.calls.map(([args]) => args.node.id.split('#')[1]!).sort()
  }
  try {
    // Before the fix: every folded task looked at all under it, tasks² a run.
    expect(await looks({ tasks: ['u2'] })).toEqual([])
    expect(await looks({ tasks: ['c2'], cacheFlags: { noCache: true } })).toEqual([])
    // `top` saves over u1's key: u0 and u1 still look before their commands.
    expect(await looks({ tasks: ['top'] })).toEqual(['top', 'u0', 'u1'])
  } finally {
    starting.mockRestore()
    await rm(root, { recursive: true, force: true })
  }
})

it('a folder every task lists is asked for the run, not by each task again for its dependencies', async () => {
  root = await makeWorkspace({ prefix: 'vx-scale-' })
  const N = 16
  const names = Array.from({ length: N }, (_, i) => `p${String(i).padStart(2, '0')}`)
  for (const [i, name] of names.entries())
    await addProject(root, name, {
      config: `export default { tasks: { build: { cache: true, exec: { command: 'true' },
        dependsOn: ${JSON.stringify(names.slice(0, i).map((n) => `${n}#build`))},
        inputs: { files: ['src/**'], workspaceFiles: ['**/*.conf'] }, outputs: { files: [] } } } }`,
      files: { 'src/a': name },
    })
  const docs = path.join(root, 'docs')
  await mkdir(docs)
  writeFileSync(path.join(docs, 'a.md'), 'a')
  gitInitCommit(root)
  const stats = spyOn(fs, 'lstatSync')
  try {
    expect((await run({ cwd: root, tasks: ['build'] } as Parameters<typeof run>[0])).ok).toBe(true)
    const asked = stats.mock.calls.filter(([p]) => p === docs).length
    expect(asked).toBeGreaterThan(0)
    // Before the fix: 33 times.
    expect(asked).toBeLessThan(N)
  } finally {
    stats.mockRestore()
  }
})

it('a save asks once whether a file its dependencies share is a link, not once for each', async () => {
  root = await makeWorkspace({ prefix: 'vx-scale-' })
  const N = 16
  const names = Array.from({ length: N }, (_, i) => `p${i}`)
  const lib = `exec: { command: 'true' }, inputs: { files: ['src/**'], workspaceFiles: ['shared/*'] },
    outputs: { files: [] }`
  for (const name of names)
    await addProject(root, name, {
      config: `export default { tasks: { build: { cache: true, ${lib} },
        step: { dependsOn: ['build'], ${lib} } } }`,
      files: { 'src/a': name },
    })
  // After uncached commands git's ids of the shared file are gone, and each build is asked about.
  await addProject(root, 'app', {
    config: `export default { tasks: { build: { cache: true,
      dependsOn: ${JSON.stringify(names.flatMap((n) => [`${n}#build`, `${n}#step`]))}, ${lib} } } }`,
    files: { 'src/a': 'app' },
  })
  await mkdir(path.join(root, 'shared'))
  const shared = path.join(root, 'shared', 'a')
  writeFileSync(shared, 'a')
  gitInitCommit(root)
  const go = async (): Promise<void> => {
    const { ok } = await run({ cwd: root, tasks: ['app#build'] } as Parameters<typeof run>[0])
    expect(ok).toBe(true)
  }
  await go()
  writeFileSync(path.join(root, 'packages/app/src/a'), 'edited')
  const stats = spyOn(fs, 'lstatSync')
  try {
    await go()
    const asked = stats.mock.calls.filter(([p]) => p === shared).length
    expect(asked).toBeGreaterThan(0)
    // 29 here; with a look for a link at each task under the save: 61.
    expect(asked).toBeLessThan(3 * N)
  } finally {
    stats.mockRestore()
  }
})

it("a dependency's folder is left to an earlier look only where the run's end looks again", async () => {
  root = await makeWorkspace({ prefix: 'vx-scale-' })
  for (const p of ['lib', 'app', 'docs']) await addProject(root, p, { files: { 'src/a': p } })
  gitInitCommit(root)
  await Bun.sleep(50)
  const at = (p: string): string => path.join(root!, 'packages', p)
  const node = (p: string, deps: string[]): TaskNode =>
    ({
      id: `${p}#t`,
      projectName: p,
      projectDir: at(p),
      taskName: 't',
      config: {
        exec: { command: 'true' },
        inputs: { files: ['src/**'], workspaceFiles: ['**/*.conf'] },
        outputs: { files: [] },
      },
      deps,
      requested: false,
    }) as unknown as TaskNode
  const nodes = new Map(
    [node('lib', []), node('app', ['lib#t'])].map((n): [string, TaskNode] => [n.id, n]),
  )
  const added = path.join(at('docs'), 'new.conf')
  const looked = async (discard: boolean, remote: boolean) => {
    const listedAt = Date.now()
    const { files, listings } = await resolveInputs({
      projectDir: at('lib'),
      workspaceRoot: root!,
      envSource: {},
      inputs: { files: ['src/**'], workspaceFiles: ['**/*.conf'] },
      ownOutputs: [],
      nestedProjectDirs: [],
      gitFilesCache: new GitFilesCache(),
      workspaceFilesCache: new Map(),
    })
    const keyFiles = new Set(files)
    const dropped: string[] = []
    const run = {
      workspaceRoot: root,
      cacheDir: root,
      cache: {
        memo: { hashFile: async () => 'A' },
        ...(discard ? { discard: async (hash: string) => void dropped.push(hash) } : {}),
      },
    }
    const args = (id: string, executor = {}) =>
      ({ node: nodes.get(id)!, run, executor }) as unknown as ExecuteArgs
    // `lib` is dirty again at each ask: a command runs in it.
    const windows = commandWindows()
    const keyed = new KeyedTasks(nodes, 0, 0, windows)
    keyed.dispatched(args('lib#t'))
    keyed.ran(
      args('lib#t'),
      { facts: [], added: (quick) => addedInput(listings, keyFiles, listedAt, quick) },
      listedAt,
    )
    windows.open('lib#t', at('lib'), 'project')
    const app = args('app#t', remote ? { capabilities: { remote: true } } : {})
    expect(await keyed.moved(app)).toBeUndefined()
    // No command did: a person.
    writeFileSync(added, 'x')
    const found = (await keyed.moved(app))?.file
    if (found === undefined) {
      keyed.saved(app, 'h')
      const log = { warn: () => {}, info: () => {}, status: () => {} } as unknown as Logger
      await keyed.sweep(run as unknown as RunContext, log)
    }
    await rm(added)
    await Bun.sleep(50)
    return { found, dropped }
  }
  expect(await looked(true, false)).toEqual({ found: undefined, dropped: ['h'] })
  expect(await looked(false, false)).toEqual({ found: added, dropped: [] })
  expect(await looked(true, true)).toEqual({ found: added, dropped: [] })
})

it('a run looks at a file every task shares once per save at most, not twice', async () => {
  root = await makeWorkspace({ prefix: 'vx-scale-' })
  const N = 12
  const inputs = `{ files: ['src/**'], workspaceFiles: ['packages/*/package.json'] }`
  for (let i = 0; i < N; i++) {
    const dir = await addProject(
      root,
      `p${i}`,
      `export default { tasks: {
        build: { cache: true, exec: { command: 'mkdir -p dist && cp src/a dist/a' }, inputs: ${inputs}, outputs: { files: ['dist/**'] } },
        test: { cache: true, dependsOn: ['build'], exec: { command: 'true' }, inputs: ${inputs}, outputs: { files: [] } },
      } }`,
    )
    await mkdir(path.join(dir, 'src'), { recursive: true })
    writeFileSync(path.join(dir, 'src/a'), `${i}\n`)
  }
  await gitInitCommit(root)
  await Bun.sleep(100)
  const shared = path.join(root, 'packages/p0/package.json')
  const looks = spyOn(fs, 'lstatSync')
  try {
    const { ok } = await run({ cwd: root, tasks: ['test'], all: true } as Parameters<typeof run>[0])
    expect(ok).toBe(true)
    // 24 saves and the end sweep. Before the fix 37: a test's save looked for
    // itself and again for the build under it. Saves that wait together share
    // a look, which takes most of these away too.
    expect(looks.mock.calls.filter(([p]) => p === shared).length).toBeLessThanOrEqual(28)
  } finally {
    looks.mockRestore()
  }
})

it('a save shares the looks made since its command ended, and no older ones', async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'vx-scale-'))
  const file = path.join(root, 'a')
  writeFileSync(file, 'A\n')
  const ids = ['x#t', 'y#t', 'z#t']
  const node = (id: string) => ({ id, projectDir: root!, deps: [], config: {} })
  const nodes = new Map(ids.map((id) => [id, node(id) as unknown as TaskNode]))
  const keyed = new KeyedTasks(nodes, 0, 0)
  const args = (id: string) =>
    ({ node: nodes.get(id), run: { workspaceRoot: root }, executor: {} }) as unknown as ExecuteArgs
  for (const id of ids) keyed.dispatched(args(id))
  const ended = (id: string) => keyed.ran(args(id), undefined, Date.now())
  ended('x#t')
  ended('y#t')
  const one = keyed.saveLooks('x#t')
  const before = one.at(file)!.ctimeMs
  await Bun.sleep(20)
  // Its command had ended by then, however much later its save asks.
  expect(keyed.saveLooks('y#t')).toBe(one)
  // It asks again once files from another machine landed: that look is newer.
  keyed.landed('y#t')
  const again = keyed.saveLooks('y#t')
  expect(again).not.toBe(one)
  again.at(file)
  await Bun.sleep(20)
  // The command of this one may have read what was written meanwhile.
  writeFileSync(file, 'B\n')
  ended('z#t')
  expect(keyed.saveLooks('z#t').at(file)!.ctimeMs).toBeGreaterThan(before)
})

it("asks git's log only for a list that tasks share", async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'vx-scale-'))
  await mkdir(path.join(root, 'src'))
  writeFileSync(path.join(root, 'src/a'), 'A\n')
  Bun.spawnSync(['git', 'init', '-q'], { cwd: root })
  const { files, listings } = await resolveInputs({
    projectDir: root,
    workspaceRoot: root,
    envSource: {},
    inputs: { files: ['src/**'] },
    ownOutputs: [],
    nestedProjectDirs: [],
    gitFilesCache: new GitFilesCache(),
    workspaceFilesCache: new Map(),
  })
  let asked = 0
  const git = { switchedSince: () => (asked++, false) } as unknown as InputListing['git']
  const own = listings.map((l) => ({ ...l, git }))
  const looks = new SharedLooks(() => false)
  const look = () => addedInput(own, new Set(files), Date.now() + 60_000)
  expect(throughLooks(looks, root, look)).toEqual({ found: undefined, skipped: false })
  expect(asked).toBe(0)
})

it('a look at the outputs under the saves lets the scheduler in between', async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'vx-scale-'))
  const UNDER = 20
  const deps = Array.from({ length: UNDER }, (_, i) => `d${i}#t`)
  const nodes = new Map(
    [...deps, 'top#t'].map((id) => {
      const node = { id, projectDir: root!, deps: id === 'top#t' ? deps : [], config: {} }
      return [id, node as unknown as TaskNode]
    }),
  )
  let turns = 0
  const turnsAt: number[] = []
  // Each task's rows take 6 ms to look at, as a wide `dist` does.
  const slowRow = {
    get path() {
      Bun.sleepSync(6)
      turnsAt.push(turns)
      return 'dist/'
    },
  }
  const run = {
    workspaceRoot: root,
    runStartedAtMs: Date.now(),
    cache: {
      cacheDir: root,
      memo: { stampedRowsOf: () => [slowRow], loadOutputFilesBatch: () => new Map() },
    },
  } as unknown as RunContext
  const keyed = new KeyedTasks(nodes, 0, 0)
  const upstream = deps.map((id) => ({ node: nodes.get(id)!, status: 'success', hash: id }))
  const node = nodes.get('top#t')
  keyed.saved({ node, run, executor: {}, upstream } as unknown as ExecuteArgs, 'h')
  keyed.outputsLeft.add('top#t')
  let over = false
  const tick = () => {
    turns++
    if (!over) setImmediate(tick)
  }
  setImmediate(tick)
  const outcomeOf = (id: string) =>
    ({ node: nodes.get(id), status: 'success', hash: id }) as unknown as TaskOutcome
  expect(await keyed.unmoved(run, () => true, outcomeOf)).toEqual(['h'])
  over = true
  expect(keyed.pausedMs).toBeGreaterThan(0)
  expect(turnsAt.length).toBe(UNDER)
  expect(new Set(turnsAt).size).toBeGreaterThanOrEqual(UNDER - 1)
})

// Its save may yet find its output rewritten, and what was built on it must
// still be there to drop.
it('an entry over a build whose own save is under way waits for it', async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'vx-scale-'))
  const node = (id: string, deps: string[]) =>
    ({ id, projectDir: root!, deps, config: { cache: true } }) as unknown as TaskNode
  const nodes = new Map([node('lib#t', []), node('app#t', ['lib#t'])].map((n) => [n.id, n]))
  let rows: [] | undefined
  const run = {
    workspaceRoot: root,
    runStartedAtMs: Date.now(),
    cache: {
      cacheDir: root,
      memo: { stampedRowsOf: () => rows, loadOutputFilesBatch: () => new Map() },
    },
  } as unknown as RunContext
  const keyed = new KeyedTasks(nodes, 0, 0)
  keyed.saved({ node: nodes.get('app#t'), run, executor: {} } as unknown as ExecuteArgs, 'h')
  const outcomeOf = (id: string) =>
    ({ node: nodes.get(id), status: 'success', hash: id }) as unknown as TaskOutcome
  expect(await keyed.unmoved(run, () => true, outcomeOf)).toEqual([])
  rows = []
  expect(await keyed.unmoved(run, () => true, outcomeOf)).toEqual(['h'])
})

// The build, the checks and the tests of a package each walked the whole
// graph below it, at the start and at the save: 6 % of a cold run's main thread.
it('what lies below tasks that fold the same ones is walked once', () => {
  const nodes = new Map<string, TaskNode>()
  const add = (id: string, deps: string[], inputs?: object) =>
    nodes.set(id, {
      id,
      projectName: id,
      projectDir: `/ws/${id}`,
      config: inputs === undefined ? {} : { exec: { command: 'true' }, inputs },
      deps,
    } as unknown as TaskNode)
  const LAYERS = 1_500
  let below: string[] = []
  for (let l = 0; l < LAYERS; l++) {
    // A group between them, as `installDeps` is.
    add(`g${l}`, below)
    for (const t of ['build', 'lint']) add(`${t}${l}`, [`g${l}`], { files: [] })
    add(`types${l}`, below, { files: [] })
    below = [`build${l}`, `types${l}`]
  }
  const keyed = new KeyedTasks(nodes, 0, 0) as unknown as {
    dispatched(args: unknown): void
    drop(id: string): void
    dirtyUnder(node: TaskNode): string[]
    walkOver(ids: Int32Array): Int32Array
    closuresHeld: number
  }
  for (const node of nodes.values()) keyed.dispatched({ node, run: {}, executor: {} })
  const walks = spyOn(keyed, 'walkOver')
  const top = 20
  for (const t of ['build', 'lint', 'types', 'build'])
    expect(keyed.dirtyUnder(nodes.get(`${t}${top}`)!).filter((id) => !id.startsWith('g'))).toEqual(
      Array.from({ length: top }, (_, i) => [`build${top - 1 - i}`, `types${top - 1 - i}`]).flat(),
    )
  expect(walks).toHaveBeenCalledTimes(1)
  // The list is what may be dirty, not what is.
  keyed.drop('types3')
  expect(keyed.dirtyUnder(nodes.get(`build${top}`)!)).not.toContain('types3')
  // Every list of a long chain would be tasks² of memory: 2.2 million here.
  for (let l = 1; l < LAYERS; l++) keyed.dirtyUnder(nodes.get(`build${l}`)!)
  expect(keyed.closuresHeld).toBeLessThanOrEqual(1 << 20)
  expect(keyed.closuresHeld).toBeGreaterThan(1 << 19)
})
