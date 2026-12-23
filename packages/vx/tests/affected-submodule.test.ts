// --affected owners for a project that is a real submodule (`git submodule
// add`, a `.gitmodules` entry), beside affected.test's gitlink row: the
// parent's diff sees only the pointer, "modified content" and "untracked
// content", and `.gitmodules` may ask git to hide all three. Probed end to
// end; these rows pin what that row leaves undriven.
import { mkdir, mkdtemp, readFile, realpath, rm, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { affectedChanges, affectedProjects } from '../src/workspace/affected.js'
import { affectedRoots } from '../src/orchestrator/affected-tasks.js'
import type { TaskNode } from '../src/graph/index.js'
import type { TaskConfig } from '../src/config.js'
import type { PackageGraph, ProjectEntry } from '../src/workspace/index.js'
import { gitIn, gitInitCommit } from './helpers/workspace.js'

let tmp: string
let root: string
let git: (...args: string[]) => string
let sub: (...args: string[]) => string

beforeEach(async () => {
  tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'vx-aff-sub-')))
  const upstream = path.join(tmp, 'up')
  await mkdir(upstream)
  await writeFile(path.join(upstream, 'f.txt'), '1\n')
  gitInitCommit(upstream)
  root = path.join(tmp, 'ws')
  await mkdir(path.join(root, 'packages', 'a'), { recursive: true })
  await writeFile(path.join(root, 'packages', 'a', 'x.txt'), 'a\n')
  gitInitCommit(root)
  git = gitIn(root)
  git('-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', upstream, 'packages/sub')
  git('commit', '-q', '-m', 'add submodule')
  sub = gitIn(path.join(root, 'packages', 'sub'))
  sub('config', 'user.email', 'test@vx.local')
  sub('config', 'user.name', 'vx test')
})

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true })
})

const projects = (dirs: Record<string, string>) =>
  Object.entries(dirs).map(([name, dir]) => ({
    name,
    dir: path.join(root, dir),
    packageJson: { name } as never,
    configPath: null,
  }))

const owners = async (since: string) =>
  [
    ...(await affectedProjects({
      workspaceRoot: root,
      since,
      projects: projects({ a: 'packages/a', sub: 'packages/sub' }),
    })),
  ].sort()

it('CONTROL: a clean submodule selects nothing', async () => {
  expect(await owners('HEAD')).toEqual([])
})

it('an edit inside a submodule selects its project', async () => {
  await writeFile(path.join(root, 'packages', 'sub', 'f.txt'), '2\n')
  expect(await owners('HEAD')).toEqual(['sub'])
})

it('an untracked file inside a submodule selects its project', async () => {
  await writeFile(path.join(root, 'packages', 'sub', 'new.txt'), 'n\n')
  expect(await owners('HEAD')).toEqual(['sub'])
})

it('an untracked file inside a submodule selects it where git hides untracked files', async () => {
  git('config', 'status.showUntrackedFiles', 'no')
  sub('config', 'status.showUntrackedFiles', 'no')
  await writeFile(path.join(root, 'packages', 'sub', 'new.txt'), 'n\n')
  expect(await owners('HEAD')).toEqual(['sub'])
})

// `vx lock` writes a review copy beside each package, a submodule's too: git
// names the submodule as one changed path, so the lock alone selected it.
it('the review copy `vx lock` writes in a submodule selects nothing, anything beside it does', async () => {
  const copy = path.join(root, 'packages', 'sub', 'vx.lock.json')
  await writeFile(copy, '{}\n')
  // Stat-dirty, which a git that takes the submodule's `index.lock` writes back.
  const index = path.join(root, '.git/modules/packages/sub/index')
  await utimes(path.join(root, 'packages', 'sub', 'f.txt'), 1e9, 1e9)
  const before = await readFile(index)
  expect(await owners('HEAD')).toEqual([])
  expect((await readFile(index)).equals(before)).toBe(true)
  await writeFile(path.join(root, 'packages', 'sub', 'f.txt'), '2\n')
  expect(await owners('HEAD')).toEqual(['sub'])
  sub('checkout', '-q', 'f.txt')
  // Below no project it is a file like any other.
  await mkdir(path.join(root, 'packages', 'sub', 'd'))
  await writeFile(path.join(root, 'packages', 'sub', 'd', 'vx.lock.json'), '{}\n')
  expect(await owners('HEAD')).toEqual(['sub'])
  await rm(path.join(root, 'packages', 'sub', 'd'), { recursive: true })
  // Committed there: edited, it is still the lock's own; the moved commit is not.
  sub('add', '-A')
  sub('commit', '-q', '-m', 'lock')
  expect(await owners('HEAD')).toEqual(['sub'])
  git('commit', '-q', '-a', '-m', 'bump')
  await writeFile(copy, '{"a":1}\n')
  expect(await owners('HEAD')).toEqual([])
})

it('a moved submodule pointer selects its project, committed or not', async () => {
  await writeFile(path.join(root, 'packages', 'sub', 'f.txt'), '2\n')
  sub('commit', '-q', '-a', '-m', 'bump')
  expect(await owners('HEAD')).toEqual(['sub'])
  git('add', 'packages/sub')
  git('commit', '-q', '-m', 'bump pointer')
  expect(await owners('HEAD~1')).toEqual(['sub'])
  expect(await owners('HEAD')).toEqual([])
})

it('`.gitmodules` asking git to ignore the submodule hides none of it', async () => {
  git('config', '-f', '.gitmodules', 'submodule.packages/sub.ignore', 'all')
  git('commit', '-q', '-a', '-m', 'ignore sub')
  await writeFile(path.join(root, 'packages', 'sub', 'new.txt'), 'n\n')
  expect(await owners('HEAD')).toEqual(['sub'])
  await writeFile(path.join(root, 'packages', 'sub', 'f.txt'), '2\n')
  sub('commit', '-q', '-a', '-m', 'bump')
  expect(await owners('HEAD')).toEqual(['sub'])
})

// A nested repository INSIDE a project is one path to the parent's git
// (`vendor/lib`, `emb/`), while the project's key folds every file in it.
// Per-task selection matched that path as a file against each task's
// globs: `**` claimed it, `vendor/**/*.txt` did not, and the task whose key
// moved was left out ("Nothing affected"). A project inside such a
// repository was never reached: the walk stopped at the outer project.
it('a nested repository inside a project selects it, and the projects inside whole', async () => {
  const lib = path.join(tmp, 'lib')
  await mkdir(path.join(lib, 'c'), { recursive: true })
  await writeFile(path.join(lib, 'c', 'f.txt'), '1\n')
  gitInitCommit(lib)
  git('-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'packages/a/vendor/lib')
  git('commit', '-q', '-m', 'add nested submodule')
  const changes = async (
    dirs: Record<string, string> = { a: 'packages/a', c: 'packages/a/vendor/lib/c' },
  ) => {
    const c = await affectedChanges({
      workspaceRoot: root,
      since: 'HEAD',
      projects: projects(dirs),
    })
    return { projects: [...c.projects].sort(), whole: [...c.whole].sort() }
  }
  expect(await changes()).toEqual({ projects: [], whole: [] })
  const emb = path.join(root, 'packages', 'a', 'emb')
  await mkdir(emb)
  await writeFile(path.join(emb, 'e.txt'), 'e\n')
  gitInitCommit(emb)
  expect(await changes()).toEqual({ projects: ['a'], whole: [] })
  await rm(emb, { recursive: true })
  await writeFile(path.join(root, 'packages', 'a', 'vendor', 'lib', 'c', 'f.txt'), '2\n')
  expect(await changes()).toEqual({ projects: ['a', 'c'], whole: ['c'] })
  // Gone: the base's gitlink is the one side that says so.
  git('rm', '-q', '-f', 'packages/a/vendor/lib')
  expect(await changes({ a: 'packages/a' })).toEqual({ projects: ['a'], whole: [] })
})

// The repository inside a project is a directory standing for its files, as a
// link to one is: a task whose globs reach into it is affected, one whose
// globs cannot is not. Every task of the project was, so a submodule bump
// restored a lint that reads only src/ (2026-11-29).
it('a nested repository inside a project reaches only the tasks whose globs reach into it', async () => {
  const lib = path.join(tmp, 'lib')
  await mkdir(lib)
  await writeFile(path.join(lib, 'f.txt'), '1\n')
  gitInitCommit(lib)
  git('-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'packages/a/vendor/lib')
  git('commit', '-q', '-m', 'add nested submodule')
  const keyed = (...files: string[]): TaskConfig => ({
    exec: { command: 'true' },
    inputs: { files },
    outputs: { files: [] },
    cache: true,
  })
  const tasks: Record<string, TaskConfig> = {
    src: keyed('src/**'),
    vendored: keyed('vendor/**/*.txt'),
    literal: keyed('vendor/lib/f.txt'),
    all: keyed('**'),
    taken: keyed('**', '!vendor/**'),
  }
  const dir = path.join(root, 'packages', 'a')
  const nodes = new Map(
    Object.entries(tasks).map(([t, config]) => [
      `a#${t}`,
      {
        id: `a#${t}`,
        projectName: 'a',
        projectDir: dir,
        taskName: t,
        config,
        deps: [],
      } as unknown as TaskNode,
    ]),
  )
  const entries = new Map([['a', { name: 'a', dir, config: { tasks } }]]) as unknown as ReadonlyMap<
    string,
    ProjectEntry
  >
  const graph = { directDeps: () => [], dependentsOf: () => new Set() } as unknown as PackageGraph
  const kept = async () =>
    affectedRoots(
      nodes,
      [...nodes.keys()],
      await affectedChanges({
        workspaceRoot: root,
        since: 'HEAD',
        projects: projects({ a: 'packages/a' }),
      }),
      entries,
      graph,
      root,
    ).sort()
  expect(await kept()).toEqual([])
  await writeFile(path.join(root, 'packages', 'a', 'vendor', 'lib', 'f.txt'), '2\n')
  expect(await kept()).toEqual(['a#all', 'a#literal', 'a#vendored'])
})

// An untracked repository whose every path is a task's own output (a `dist/`
// that is its own clone, to publish from) holds no file that task's key folds,
// while a task that reads it is marked.
it("an untracked repository inside a task's own outputs does not mark that task", async () => {
  const keyed = (outputs: string[]): TaskConfig => ({
    exec: { command: 'true' },
    inputs: { files: ['**'] },
    outputs: { files: outputs },
    cache: true,
  })
  const tasks: Record<string, TaskConfig> = {
    build: keyed(['dist/**']),
    folder: keyed(['dist']),
    reader: keyed(['out/**']),
    // `dist/keep` is no output, so the key folds what the clone holds there.
    handedBack: keyed(['dist/**', '!dist/keep/**']),
  }
  const dir = path.join(root, 'packages', 'a')
  const nodes = new Map(
    Object.entries(tasks).map(([t, config]) => [
      `a#${t}`,
      {
        id: `a#${t}`,
        projectName: 'a',
        projectDir: dir,
        taskName: t,
        config,
        deps: [],
      } as unknown as TaskNode,
    ]),
  )
  const entries = new Map([['a', { name: 'a', dir, config: { tasks } }]]) as unknown as ReadonlyMap<
    string,
    ProjectEntry
  >
  const graph = { directDeps: () => [], dependentsOf: () => new Set() } as unknown as PackageGraph
  const dist = path.join(dir, 'dist')
  await mkdir(dist)
  await writeFile(path.join(dist, 'index.js'), 'x\n')
  gitInitCommit(dist)
  const changes = await affectedChanges({
    workspaceRoot: root,
    since: 'HEAD',
    projects: projects({ a: 'packages/a' }),
  })
  expect(affectedRoots(nodes, [...nodes.keys()], changes, entries, graph, root)).toEqual([
    'a#reader',
    'a#handedBack',
  ])
})

// A repository outside every project is the same one path: a `workspaceFiles`
// glob asks it as a directory. Asked as a file, `vendor/**` matched it past
// `!vendor/lib/**`, and a bump selected a task whose key folds none of it.
it('a nested repository outside the projects reaches only the workspaceFiles that reach into it', async () => {
  const lib = path.join(tmp, 'lib')
  await mkdir(lib)
  await writeFile(path.join(lib, 'f.txt'), '1\n')
  gitInitCommit(lib)
  git('-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'vendor/lib')
  git('commit', '-q', '-m', 'add root submodule')
  const keyed = (...workspaceFiles: string[]): TaskConfig => ({
    exec: { command: 'true' },
    inputs: { files: [], workspaceFiles },
    outputs: { files: [] },
    cache: true,
  })
  const tasks: Record<string, TaskConfig> = {
    all: keyed('vendor/**'),
    literal: keyed('vendor/lib/f.txt'),
    taken: keyed('vendor/**', '!vendor/lib/**'),
    folder: keyed('vendor/**', '!vendor/lib'),
  }
  const dir = path.join(root, 'packages', 'a')
  const nodes = new Map(
    Object.entries(tasks).map(([t, config]) => [
      `a#${t}`,
      {
        id: `a#${t}`,
        projectName: 'a',
        projectDir: dir,
        taskName: t,
        config,
        deps: [],
      } as unknown as TaskNode,
    ]),
  )
  const entries = new Map([['a', { name: 'a', dir, config: { tasks } }]]) as unknown as ReadonlyMap<
    string,
    ProjectEntry
  >
  const graph = { directDeps: () => [], dependentsOf: () => new Set() } as unknown as PackageGraph
  const lib2 = gitIn(path.join(root, 'vendor', 'lib'))
  lib2('config', 'user.email', 'test@vx.local')
  lib2('config', 'user.name', 'vx test')
  await writeFile(path.join(root, 'vendor', 'lib', 'f.txt'), '2\n')
  lib2('commit', '-q', '-a', '-m', 'bump')
  git('add', 'vendor/lib')
  git('commit', '-q', '-m', 'bump pointer')
  const changes = await affectedChanges({
    workspaceRoot: root,
    since: 'HEAD~1',
    projects: projects({ a: 'packages/a' }),
  })
  expect(affectedRoots(nodes, [...nodes.keys()], changes, entries, graph, root).sort()).toEqual([
    'a#all',
    'a#literal',
  ])
})
