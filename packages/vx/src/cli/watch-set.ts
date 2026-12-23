// What `vx watch` watches: the projects a cycle can run, what their configs
// declare (outputs to ignore, inputs, workspace-wide globs) and the member
// directories a package glob can grow. Read at start and again whenever an
// edit reshapes the set; the loop in watch.ts decides when.

import path from 'node:path'
import type { ProjectConfig } from '../config.js'
import { namedOutright } from '../cache/index.js'
import {
  buildPackageGraph,
  lockKey,
  configImports,
  readLockfile,
  WORKSPACE_CONFIG_FILENAMES,
  type ProjectEntry,
  type ProjectMeta,
} from '../workspace/index.js'
import { taskEdges, taskEdgesFrom } from './select.js'
import { type CliLoadOptions, loadCliProjects } from './workspace-config.js'

/**
 * The projects a cycle can run, so both watcher arms cover the same dirs:
 * the scope plus its transitive dependencies through the package graph
 * and the cross-project `dependsOn` edges the task graph adds
 * (`e2e` → `app` from `dependsOn: ['app#build']`). Before this, the
 * per-project arm watched the filter's answer only, so
 * `vx watch build --filter app` never re-ran on a `lib` edit that
 * `vx run build --filter app` would have rebuilt. A whole-workspace
 * scope is every project already and walks nothing. When the edges cannot
 * be read (a config the loader rejects, a dependency's directory removed)
 * every project is watched: the scope alone dropped the dependencies a
 * cycle runs, and nothing heard them again until a `vx lock`.
 */
export async function watchedProjects(
  workspaceRoot: string,
  allProjects: readonly ProjectMeta[],
  scope: readonly ProjectMeta[],
  load: CliLoadOptions = {},
  staged: ReadonlyMap<string, ProjectEntry> | null = null,
): Promise<ProjectMeta[]> {
  if (scope.length === allProjects.length) return [...allProjects]
  let edges: Map<string, string[]>
  try {
    edges =
      staged !== null
        ? taskEdgesFrom(staged)
        : (await taskEdges(workspaceRoot, allProjects, load)).edges
  } catch {
    return [...allProjects]
  }
  const graph = buildPackageGraph([...allProjects], edges)
  const names = new Set(scope.map((p) => p.name))
  for (const d of graph.depsOf(scope.map((p) => p.name))) names.add(d)
  return allProjects.filter((p) => names.has(p.name))
}

/** What one sweep over every config tells the loop. */
export interface ConfigSweep {
  workspaceWide: boolean
  workspaceInputs: string[]
  /** Each task's output globs per directory: one task's `!` takes nothing from another's. */
  outputs: Map<string, string[][]>
  /**
   * Each task's input globs per directory they are relative to, the
   * counterweight to `outputs`; the task's own outputs ride along as `!`
   * entries, as its key leaves them out.
   */
  inputs: Map<string, string[][]>
  /**
   * Projects with a task that has a command and no cache, or an
   * `inputs.runtime` probe: it reads what it likes, git-ignored files included.
   * The workspace root is one when a task has an `inputs.workspaceRuntime` probe.
   */
  uncached: Set<string>
  /** Paths a task's inputs name outright (`namedOutright`), absolute: a git-ignored one is an input. */
  namedIgnored: string[]
  /** Files the project configs import by relative path. */
  configImports: string[]
  /** Files the workspace config imports by relative path: loaded once per process. */
  workspaceConfigImports: string[]
  /** The staged load the sweep read, when the run path's load succeeded; `watchedProjects` reads the same one. */
  staged: Map<string, ProjectEntry> | null
}

/** The first index of sorted `list` not below `key`. */
export function firstFrom(list: readonly string[], key: string): number {
  let lo = 0
  let hi = list.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (list[mid]! < key) lo = mid + 1
    else hi = mid
  }
  return lo
}

/**
 * One sweep over every config for the two things the loop needs: whether
 * any task declares `inputs.workspaceFiles` — globs with no project
 * prefix, so the whole tree has to be watched — and every project's
 * declared outputs, so their writes are not taken for edits. The run
 * path's load (`loadProjects`): the plugin `project` stage applies, so an
 * output a plugin gave a config-less package is ignored like a declared
 * one. Configs come from the lock. A load that fails is out of this
 * concern's scope — the run that just happened already said so, or will —
 * and the sweep falls back to the lock's entries, one by one.
 */
export async function sweepConfigs(
  projects: readonly ProjectMeta[],
  workspaceRoot: string,
  load: CliLoadOptions = {},
  tasks?: readonly string[],
): Promise<ConfigSweep> {
  const outputs = new Map<string, string[][]>()
  const inputs = new Map<string, string[][]>()
  // One task's inputs, less what it writes itself: the key leaves a task's
  // own outputs out of its inputs, so a turbo() task reading `**/*` does not
  // read the `dist/` it builds, and its write is no edit to watch.
  // A project's globs never reach into a project nested in it, as its key
  // does not: the root's `**` (its default `build`) took a package's own
  // `dist/` write for an edit, a second cycle after each.
  // Sorted, so the projects under one are a range: asked of every project for
  // every task, 9,600 packages took 11 s of a watch's start and re-arm.
  const sortedDirs = projects.map((p) => p.dir).sort()
  const nestedOf = new Map<string, string[]>()
  const nested = (dir: string): string[] => {
    let out = nestedOf.get(dir)
    if (out === undefined) {
      nestedOf.set(dir, (out = []))
      const under = dir + path.sep
      for (let i = firstFrom(sortedDirs, under); sortedDirs[i]?.startsWith(under) === true; i++)
        out.push(`!${path.relative(dir, sortedDirs[i]!).split(path.sep).join('/')}/**`)
    }
    return out
  }
  const addInputs = (
    dir: string,
    files: readonly string[] | undefined,
    own: readonly string[] | undefined,
    workspaceWide = false,
  ): void => {
    if (files === undefined || files.length === 0) return
    const minus = (own ?? []).filter((o) => !o.startsWith('!')).map((o) => `!${o}`)
    const fenced = workspaceWide ? [] : nested(dir)
    inputs.set(dir, [...(inputs.get(dir) ?? []), [...files, ...minus, ...fenced]])
  }
  const add = (dir: string, globs: readonly string[] | undefined): void => {
    if (globs === undefined || globs.length === 0) return
    const lists = outputs.get(dir)
    if (lists === undefined) outputs.set(dir, [[...globs]])
    else lists.push([...globs])
  }
  const workspaceInputs = new Set<string>()
  const uncached = new Set<string>()
  const namedIgnored = new Set<string>()
  const folded: [string, ProjectConfig][] = []
  const fold = (dir: string, config: ProjectConfig): void => {
    folded.push([dir, config])
  }
  // Only the tasks the run can reach are judged: `vx watch build` over a
  // turbo() package whose `lint` reads `**/*` took build's own `dist/`
  // write for lint's input, and re-ran build.
  const foldAll = (): void => {
    const names = tasks === undefined ? null : reachableNames(folded, tasks)
    for (const [dir, config] of folded) foldTasks(dir, config, names)
  }
  const foldTasks = (dir: string, config: ProjectConfig, names: Set<string> | null): void => {
    for (const [name, task] of Object.entries(config.tasks ?? {})) {
      add(dir, task.outputs?.files)
      add(workspaceRoot, task.outputs?.workspaceFiles)
      if (names !== null && !names.has(name)) continue
      // A runtime probe reads what it likes too, git-ignored files included:
      // turbo()'s `.env` probe keys `.env.local`, and its edit re-ran nothing.
      if (
        task.exec?.persistent === undefined &&
        (task.inputs === undefined
          ? task.exec !== undefined
          : (task.inputs.runtime?.length ?? 0) > 0)
      )
        uncached.add(dir)
      // Its workspace-root twin reads from the root: turbo()'s root `.env` probe.
      if (task.exec?.persistent === undefined && (task.inputs?.workspaceRuntime?.length ?? 0) > 0)
        uncached.add(workspaceRoot)
      // A no-op task's too: what depends on it folds its key.
      if (task.inputs !== undefined) {
        const named = namedOutright(task)
        for (const rel of named.files) namedIgnored.add(path.join(dir, rel))
        for (const rel of named.workspaceFiles) namedIgnored.add(path.join(workspaceRoot, rel))
      }
      for (const g of task.inputs?.workspaceFiles ?? []) workspaceInputs.add(g)
      addInputs(dir, task.inputs?.files, task.outputs?.files)
      addInputs(workspaceRoot, task.inputs?.workspaceFiles, task.outputs?.workspaceFiles, true)
    }
  }
  const result = (staged: Map<string, ProjectEntry> | null): ConfigSweep => ({
    workspaceWide: workspaceInputs.size > 0,
    workspaceInputs: [...workspaceInputs],
    outputs,
    inputs,
    uncached,
    namedIgnored: [...namedIgnored],
    configImports: [...projectImports],
    workspaceConfigImports: [...wsImports],
    staged,
  })
  const projectImports = new Set<string>()
  const wsImports = new Set<string>()
  await Promise.all([
    ...projects.map(async (p) => {
      if (p.configPath === null) return
      for (const f of await configImports(p.configPath)) projectImports.add(f)
    }),
    ...WORKSPACE_CONFIG_FILENAMES.map(async (name) => {
      for (const f of await configImports(path.join(workspaceRoot, name))) wsImports.add(f)
    }),
  ])
  let staged: Map<string, ProjectEntry> | null = null
  try {
    staged = await loadCliProjects(workspaceRoot, projects, 'all', load)
  } catch {
    staged = null
  }
  if (staged !== null) {
    for (const p of staged.values()) fold(p.dir, p.config)
    foldAll()
    return result(staged)
  }
  // The lock's entries one by one: a project it does not hold, or a
  // hand-edited entry, is out of this concern's scope.
  const lock = await readLockfile(workspaceRoot).catch(() => null)
  for (const p of projects) {
    const dir = lockKey(workspaceRoot, p.dir)
    if (p.configPath === null || lock === null || !Object.hasOwn(lock.projects, dir)) continue
    try {
      fold(p.dir, lock.projects[dir]!.config!)
    } catch {
      // malformed entry
    }
  }
  foldAll()
  return result(null)
}

/**
 * The task names a run of `requested` reaches through `dependsOn`, by name
 * in any project: a superset of the graph's tasks, so a file is never
 * dropped that one of them reads. Null when a name pattern (`build.*`)
 * makes the set unknowable without the graph: every task then counts.
 */
function reachableNames(
  configs: ReadonlyArray<readonly [string, ProjectConfig]>,
  requested: readonly string[],
): Set<string> | null {
  const name = (spec: string): string => spec.slice(spec.indexOf('#') + 1).replace(/^\^/, '')
  const names = new Set(requested.map(name))
  for (let grew = true; grew;) {
    grew = false
    for (const [, config] of configs) {
      for (const [task, def] of Object.entries(config.tasks ?? {})) {
        if (!names.has(task)) continue
        for (const dep of def.dependsOn ?? []) {
          const n = name(dep)
          if (!names.has(n)) {
            names.add(n)
            grew = true
          }
        }
      }
    }
  }
  return [...names].some((n) => n.includes('*')) ? null : names
}
