// `--affected` per task. The diff seeds the tasks it reaches; a requested task
// runs when its `dependsOn` closure holds one, through the edges its key folds
// (`inputs.tasks`) or to a dependency whose outputs its inputs read. So a
// change reaches another project only along a keyed task edge: `web#test` behind `^build` runs when `ui#build` (or what it
// depends on) is reached, and a spec edit `ui#build`'s inputs leave out stops
// at `ui`'s own tasks.

import path from 'node:path'
import type { WorkspaceRules } from '../config.js'
import { declaresInput, underRootGlobs, workspaceFilesReachInto } from '../cache/index.js'
import {
  buildTaskGraph,
  compileTaskPattern,
  expandRequested,
  foldedDeps,
  isGroupTask,
  isTaskPattern,
  leavingTasks,
  outputsOverlap,
  parseDependencySpec,
  type TaskNode,
} from '../graph/index.js'
import {
  type AffectedChanges,
  externalSelects,
  LOCKFILE_NAME,
  type PackageGraph,
  PROJECT_CONFIG_FILENAMES,
  type ProjectEntry,
  type ProjectMeta,
  WORKSPACE_CONFIG_FILENAMES,
} from '../workspace/index.js'
import { applyGraphStage } from './graph-stage.js'
import { hasHook } from './plugin-host.js'
import { readerLinks, throughReaderLinks } from './stable-keys.js'
import type { VxPlugin } from './plugin.js'
import { isDefaultBuild } from '../graph/index.js'
import { relPosix } from '../util/index.js'

/**
 * vx's configs: no reason by themselves (M, 2026-11-25). They only generate
 * the locks, whose diff says which tasks moved.
 */
const CONFIGS: ReadonlySet<string> = new Set([
  ...PROJECT_CONFIG_FILENAMES,
  ...WORKSPACE_CONFIG_FILENAMES,
])
const isConfig = (rel: string): boolean => CONFIGS.has(path.posix.basename(rel))

/**
 * Why `--affected` kept a requested task (`vx run --affected --dry`):
 * `input`, a changed `file` is one of its declared inputs; `always`, it has
 * `exec` and no `inputs` in an affected project (one changed, or a package
 * dependant of one); `project`, its key's material moved for the whole
 * project (no single `file`: a lockfile claim, a manifest edge); `workspace`,
 * a workspace-wide `file` (a root file a plugin claims) moved its key; `package`, a `^` edge passes through `project`, a
 * changed package with no such task; `named`, asked as `pkg#task`;
 * `selected`, another filter selected its project outright. `via` is the
 * `dependsOn` chain, nearest first, to the task the change seeded.
 */
export interface AffectedReason {
  kind: 'input' | 'always' | 'project' | 'workspace' | 'package' | 'named' | 'selected'
  /** Workspace-relative. */
  file?: string
  project?: string
  via?: string[]
  /** `workspace`: the file reached every project. The text label's, never on the JSON wire. */
  wide?: true
}

/** Collects each kept task's `AffectedReason` when given; a run without one pays nothing. */
export interface AffectedExplain {
  reasons: Map<string, AffectedReason>
}

/**
 * The task ids of `ids` whose closure the change reaches, in their order.
 * A task with `exec` and no `inputs` seeds in an affected project. One with `inputs` seeds
 * when a changed path is one of them, its own definition moved, or its
 * key's material did (`whole`). A config file is no change itself: the
 * lock's entries are. A group seeds only when its definition moved, or when keyed (the
 * default `build`) as a task with inputs does. A `^name` edge the
 * graph passes through a package it loaded no config for reaches it as the
 * default `build` would: any change there reaches the task.
 */
export function affectedRoots(
  nodes: ReadonlyMap<string, TaskNode>,
  ids: readonly string[],
  changes: AffectedChanges,
  projects: ReadonlyMap<string, ProjectEntry>,
  packageGraph: PackageGraph,
  workspaceRoot: string,
  explain?: AffectedExplain,
): string[] {
  const whole = changes.whole
  const seeds = explain === undefined ? null : new Map<string, AffectedReason>()
  const through = explain === undefined ? null : new Map<string, string>()
  const inProject = (name: string, rel: string | undefined): AffectedReason => {
    if (rel === undefined) {
      const file = changes.wholeBy?.get(name)
      if (file === undefined) return { kind: 'project' }
      return changes.wide === true
        ? { kind: 'workspace', file, wide: true }
        : { kind: 'workspace', file }
    }
    const dir = path.relative(workspaceRoot, projects.get(name)!.dir)
    return { kind: 'project', file: dir === '' ? rel : path.posix.join(dir, rel) }
  }
  // The builder's `^name` walk (task-graph.ts), keeping only the packages
  // it passes through: a holder's own node is already in `deps`. A package
  // that lost a matching task is an upstream the key folded at the base, and
  // no node stands for it now.
  const passesChanged = (n: TaskNode): boolean => {
    const lost = (name: string, matches: (task: string) => boolean): boolean => {
      if (changes.removedTasks?.get(name)?.some(matches) !== true) return false
      seeds?.set(n.id, { kind: 'package', project: name })
      return true
    }
    for (const raw of n.config.dependsOn ?? []) {
      const spec = parseDependencySpec(raw, 'dependsOn')
      if (!('task' in spec) || spec.negated) continue
      const re = isTaskPattern(spec.task) ? compileTaskPattern(spec.task) : null
      const matches = (task: string): boolean => re?.test(task) ?? task === spec.task
      if (spec.kind !== 'deps') {
        if (lost(spec.kind === 'cross' ? spec.project : n.projectName, matches)) return true
        continue
      }
      const holds = (name: string): boolean => {
        const tasks = Object.keys(projects.get(name)?.config.tasks ?? {})
        return re === null ? tasks.includes(spec.task) : tasks.some((t) => re.test(t))
      }
      const visited = new Set([n.projectName])
      const frontier = [...packageGraph.directDeps(n.projectName)]
      while (frontier.length > 0) {
        const target = frontier.pop()!
        if (visited.has(target)) continue
        visited.add(target)
        if (lost(target, matches)) return true
        if (holds(target)) continue
        // A loaded project without the task folds nothing into the key; the
        // holders past it seed as nodes of their own.
        if (!projects.has(target) && changes.projects.has(target)) {
          seeds?.set(n.id, { kind: 'package', project: target })
          return true
        }
        frontier.push(...packageGraph.directDeps(target))
      }
    }
    return false
  }
  // The affected projects (M, 2026-11-25): those with a change of their own
  // (a file other than a config, a moved lock entry, key material moved
  // whole) and their package dependants. Only their tasks are scanned.
  const own = new Set<string>(whole)
  for (const [name, rels] of changes.paths) if (rels.some((r) => !isConfig(r))) own.add(name)
  for (const [name, moved] of changes.configTasks ?? []) if (moved.size > 0) own.add(name)
  const affectedSet = packageGraph.dependentsOf(own)
  for (const name of own) affectedSet.add(name)
  const changedProject = (name: string): boolean => affectedSet.has(name)
  // The workspace config loads live every run, and a `key` plugin claiming
  // no file may key from what it hands the plugin: its edit reaches every
  // keyed task. Else the lock says what it moved (M, 2026-11-25).
  const wsReason: AffectedReason | undefined =
    changes.workspaceKeyed === undefined
      ? undefined
      : { kind: 'workspace', file: changes.workspaceKeyed, wide: true }
  // The workspace config moved a key no lock entry names: declaring a
  // sandbox plugin moves every sandboxed task's (with none, a run drops
  // `exec.sandbox` as it loads, projects.ts), and a default a key folds
  // (caching.md) every task's that sets none of its own.
  const defaults = changes.workspaceDefaults
  const movedByWorkspace = (n: TaskNode): string | undefined => {
    const { exec, inputs, outputs } = n.config
    if (changes.workspaceSandboxed !== undefined && exec?.sandbox !== undefined)
      return changes.workspaceSandboxed
    if (
      defaults !== undefined &&
      inputs !== undefined &&
      ((defaults.clean && outputs?.clean === undefined) ||
        (defaults.strategy && inputs.stability?.strategy === undefined))
    )
      return defaults.file
    return undefined
  }
  // The changed paths each `workspaceFiles` list matches (a committed file under
  // the root outputs is in the key too), asked once per list:
  // per task it was every task by every changed file (3.6 s for 4,000 by 10,000).
  const plain = changes.changed.filter((rel) => !isConfig(rel))
  const byGlobs = new Map<string, string[]>()
  const globbed = (task: TaskNode['config']): readonly string[] => {
    const globs = task.inputs?.workspaceFiles ?? []
    const outs = task.outputs?.workspaceFiles ?? []
    if (globs.length === 0 && outs.length === 0) return []
    const key = JSON.stringify([globs, outs])
    let hit = byGlobs.get(key)
    if (hit === undefined) {
      hit = underRootGlobs(plain, [...globs, ...outs]).filter((rel) =>
        declaresInput(task, null, rel, changes.dirLinks?.has(rel)),
      )
      byGlobs.set(key, hit)
    }
    return hit
  }
  const seeded = (n: TaskNode): boolean => {
    const task = n.config
    const keyed = task.inputs !== undefined
    const group = isGroupTask(n)
    // Nothing it declares rules out a change in its own project (M,
    // 2026-11-25): only there, never in a project with no change.
    if (!keyed && !group) {
      if (!changedProject(n.projectName)) return false
      seeds?.set(n.id, { kind: 'always' })
      return true
    }
    // Its own definition moved in the lock: a new task, for a group too.
    const rels = (changes.paths.get(n.projectName) ?? []).filter((r) => !isConfig(r))
    if (
      changes.configTasks?.get(n.projectName)?.has(n.taskName) === true ||
      (group && changes.movedGroups?.get(n.projectName)?.has(n.taskName) === true)
    ) {
      seeds?.set(n.id, { kind: 'input', file: LOCKFILE_NAME })
      return true
    }
    // A group is reached through its deps.
    if (!keyed) return false
    // Asked of every node, not only the changed projects' (the
    // `workspaceFiles` owners): a `graph` hook may have given the glob.
    let projectDir: string | undefined
    const file = globbed(task).find((rel) => {
      if (changes.untracked?.has(rel) !== true) return true
      projectDir ??= relPosix(workspaceRoot, n.projectDir)
      return declaresInput(task, null, rel, changes.dirLinks?.has(rel), true, projectDir)
    })
    const dir =
      file === undefined
        ? (changes.nested ?? []).find((d) => workspaceFilesReachInto(task, d))
        : undefined
    if (file !== undefined || dir !== undefined) {
      seeds?.set(n.id, { kind: 'input', file: (file ?? dir)! })
      return true
    }
    const links = changes.dirLinksIn?.get(n.projectName)
    const loose = changes.untrackedIn?.get(n.projectName)
    const rel = rels.find((r) => declaresInput(task, r, null, links?.has(r), loose?.has(r)))
    if (rel !== undefined) {
      if (seeds !== null) seeds.set(n.id, { ...inProject(n.projectName, rel), kind: 'input' })
      return true
    }
    // Its key's material moved for the whole project (a lockfile claim),
    // or, for a task keying some of its external dependencies, one of those.
    const moved = changes.externalMoved?.get(n.projectName)
    const external = task.inputs?.external
    if (
      whole.has(n.projectName) &&
      (moved === undefined ||
        external === undefined ||
        [...moved].some((name) => name === '' || externalSelects(external, name)))
    ) {
      seeds?.set(n.id, inProject(n.projectName, undefined))
      return true
    }
    if (wsReason !== undefined) {
      seeds?.set(n.id, wsReason)
      return true
    }
    const byWorkspace = movedByWorkspace(n)
    if (byWorkspace !== undefined) {
      seeds?.set(n.id, { kind: 'workspace', file: byWorkspace, wide: true })
      return true
    }
    return false
  }
  // Only the affected projects' tasks are matched, and those a path names
  // (a `workspaceFiles` glob's owner). Elsewhere only a task whose
  // `workspaceFiles` a `graph` hook may have given is asked: its key moves.
  const touched = new Set<string>([...changes.projects, ...affectedSet])
  // A `^name` walk passes a changed package only when one has no config.
  const passes =
    changes.removedTasks !== undefined || [...changes.projects].some((p) => !projects.has(p))
  const wide = changes.changed.length > 0 || changes.nested !== undefined
  const asked = (n: TaskNode): boolean =>
    touched.has(n.projectName) || wsReason !== undefined || movedByWorkspace(n) !== undefined
      ? seeded(n)
      : wide && (n.config.inputs?.workspaceFiles?.length ?? 0) > 0 && seeded(n)
  // The deps a key folds (`inputs.tasks`, less order-only edges): one whose
  // hash the key leaves out cannot move it, so a change there reaches the
  // task no more than a run would miss it (nx task-level affected agrees).
  // Walked forward from each seed to the tasks that fold it, across projects
  // where the edges go; a task is never marked for its project alone.
  const dependants = new Map<string, string[]>()
  const edge = (up: string, id: string): void => {
    const list = dependants.get(up)
    if (list === undefined) dependants.set(up, [id])
    else list.push(id)
  }
  const folded = new Map<string, string[]>()
  const reached = new Set<string>()
  const queue: string[] = []
  for (const n of nodes.values()) {
    const ups = foldedDeps(n, (id) => nodes.get(id)!).map((c) => c.node.id)
    folded.set(n.id, ups)
    for (const up of ups) edge(up, n.id)
  }
  // An unfolded dependency's outputs its key hashes move it all the same: the
  // reading the input-is-output refusal advises (`inputs.tasks: []`, files
  // over the dep's outputs).
  for (const [up, id] of outputReaders(nodes, folded, workspaceRoot, changes.links ?? []))
    edge(up, id)
  let next = 0
  const seed = (is: (n: TaskNode) => boolean): void => {
    for (const n of nodes.values()) {
      if (reached.has(n.id) || !is(n)) continue
      reached.add(n.id)
      queue.push(n.id)
    }
    while (next < queue.length) {
      const up = queue[next++]!
      for (const id of dependants.get(up) ?? []) {
        if (reached.has(id)) continue
        reached.add(id)
        through?.set(id, up)
        queue.push(id)
      }
    }
  }
  seed(asked)
  // Last: a task another change reaches too names that one.
  if (passes) seed(passesChanged)
  const reaches = (id: string): boolean => reached.has(id)
  const kept = ids.filter(reaches)
  if (explain !== undefined) {
    for (const root of kept) {
      const via: string[] = []
      let id = root
      for (let next = through!.get(id); next !== undefined; next = through!.get(id)) {
        via.push(next)
        id = next
      }
      const seed = seeds!.get(id)!
      explain.reasons.set(root, via.length > 0 ? { ...seed, via } : seed)
    }
  }
  return kept
}

/**
 * Each `[writer, reader]` where the reader's `inputs` read outputs of a task in
 * its `dependsOn` closure its key does not fold. Over-reading is safe here: a
 * pair selects one task more, never one less.
 */
function outputReaders(
  nodes: ReadonlyMap<string, TaskNode>,
  folded: ReadonlyMap<string, readonly string[]>,
  workspaceRoot: string,
  tracked: readonly string[],
): Array<[string, string]> {
  const leaving = leavingTasks(nodes, (id) => folded.get(id)!)
  if (leaving.size === 0) return []
  /** All that `from` reaches along `next`. */
  const closure = (from: string, next: (id: string) => readonly string[]): Set<string> => {
    const seen = new Set<string>()
    const stack = [...next(from)]
    while (stack.length > 0) {
      const d = stack.pop()!
      if (seen.has(d) || !nodes.has(d)) continue
      seen.add(d)
      stack.push(...next(d))
    }
    return seen
  }
  // The literal folder a pattern starts with, '' for the root: two patterns
  // whose folders part ways share no path, told without the full glob question.
  const folderOf = (glob: string): string => {
    const parts = glob.replace(/\/+$/, '').split('/')
    const wild = parts.findIndex((s) => /[*?{}[\]\\()!]/.test(s))
    return (wild === -1 ? parts : parts.slice(0, wild)).filter((s) => s !== '.').join('/')
  }
  const at = (globs: readonly string[] | undefined, base: string) =>
    (globs ?? []).filter((g) => !g.startsWith('!')).map((g) => path.posix.join(base, g))
  // Every output by its folder, and by each folder above that one.
  interface Output {
    id: string
    glob: string
    /** The project of an `outputs.files` entry; undefined = `workspaceFiles`. */
    rel: string | undefined
  }
  const inFolder = new Map<string, Output[]>()
  const below = new Map<string, Output[]>()
  const put = (map: Map<string, Output[]>, key: string, o: Output): void => {
    const list = map.get(key)
    if (list === undefined) map.set(key, [o])
    else list.push(o)
  }
  const rels = new Map<string, string>()
  for (const n of nodes.values()) {
    const rel = relPosix(workspaceRoot, n.projectDir)
    rels.set(n.id, rel)
    const outputs: Output[] = [
      ...at(n.config.outputs?.files, rel).map((glob) => ({ id: n.id, glob, rel })),
      ...at(n.config.outputs?.workspaceFiles, '').map((glob) => ({
        id: n.id,
        glob,
        rel: undefined,
      })),
    ]
    for (const o of outputs) {
      const folder = folderOf(o.glob)
      put(inFolder, folder, o)
      if (folder !== '') for (const f of foldersAbove(folder)) put(below, f, o)
    }
  }
  // Asked once per pattern: a shared one (`tsconfig*.json`) meets every output.
  const met = new Map<string, readonly Output[]>()
  const meets = (read: string): readonly Output[] => {
    let found = met.get(read)
    if (found === undefined) {
      const folder = folderOf(read)
      const near = [...(inFolder.get(folder) ?? []), ...(below.get(folder) ?? [])]
      if (folder !== '') for (const f of foldersAbove(folder)) near.push(...(inFolder.get(f) ?? []))
      met.set(read, (found = near.filter((o) => outputsOverlap(read, o.glob))))
    }
    return found
  }
  const pairs: Array<[string, string]> = []
  // A fresh clone holds no built folder: nothing in the diff leads through a
  // link to one, so the link's own words say what it reads.
  const links = readerLinks(nodes, workspaceRoot, tracked, [])
  for (const n of nodes.values()) {
    if (!leaving.has(n.id)) continue
    const rel = rels.get(n.id)!
    const writers = new Set<string>()
    // `files` stop at the project: they meet its own outputs, the root
    // project's, and those anywhere (`workspaceFiles`).
    for (const read of at(n.config.inputs?.files, rel))
      for (const o of meets(read))
        if (o.rel === undefined || o.rel === rel || o.rel === '' || rel === '') writers.add(o.id)
    const own = at(n.config.inputs?.files, rel)
    for (const read of throughReaderLinks(own, links).slice(own.length))
      for (const o of meets(read)) writers.add(o.id)
    for (const read of at(throughReaderLinks(n.config.inputs?.workspaceFiles ?? [], links), ''))
      for (const o of meets(read)) writers.add(o.id)
    writers.delete(n.id)
    if (writers.size === 0) continue
    const under = closure(n.id, (id) => nodes.get(id)!.deps)
    let keyed: Set<string> | undefined
    for (const w of writers) {
      if (!under.has(w)) continue
      keyed ??= closure(n.id, (id) => folded.get(id) ?? [])
      if (!keyed.has(w)) pairs.push([w, n.id])
    }
  }
  return pairs
}

/** Every folder above `folder`, the root as `''`. */
function* foldersAbove(folder: string): Generator<string> {
  for (let i = folder.lastIndexOf('/'); i > 0; i = folder.lastIndexOf('/', i - 1))
    yield folder.slice(0, i)
  yield ''
}

/**
 * The requested tasks `--affected` keeps, in their order: one the user named
 * (`pkg#task`), one in a project another include selected outright, one an
 * earlier cycle of the watch ran, and one whose closure the change reaches.
 */
export function keptByAffected<R extends { project: string; task: string }>(
  nodes: ReadonlyMap<string, TaskNode>,
  requested: readonly R[],
  changes: AffectedChanges,
  projects: ReadonlyMap<string, ProjectEntry>,
  packageGraph: PackageGraph,
  workspaceRoot: string,
  keep: {
    named?: ReadonlySet<string>
    outright?: ReadonlySet<string>
    before?: ReadonlySet<string> | undefined
  } = {},
  explain?: AffectedExplain,
): R[] {
  const ids = requested.map((r) => `${r.project}#${r.task}`)
  const reached = new Set(
    affectedRoots(nodes, ids, changes, projects, packageGraph, workspaceRoot, explain),
  )
  return requested.filter((r, i) => {
    const id = ids[i]!
    const why: AffectedReason['kind'] | null =
      keep.named?.has(id) === true
        ? 'named'
        : keep.outright?.has(r.project) === true
          ? 'selected'
          : null
    if (why !== null) explain?.reasons.set(id, { kind: why })
    return why !== null || reached.has(id) || keep.before?.has(id) === true
  })
}

/**
 * The projects whose `tasks` a `vx run <tasks> --affected` over `candidates`
 * keeps (`vx show [<task>] --affected`): the run's graph, `graph` stage and
 * selection, without opening a cache or keying a task.
 */
export async function affectedTaskProjects(args: {
  tasks: readonly string[]
  candidates: readonly string[]
  changes: AffectedChanges
  outright?: readonly string[] | undefined
  projects: Map<string, ProjectEntry>
  packageGraph: PackageGraph
  projectMetas: readonly ProjectMeta[]
  plugins: readonly VxPlugin[]
  workspaceRoot: string
  cacheDir: string
  rules?: WorkspaceRules | undefined
  warn: (message: string) => void
}): Promise<string[]> {
  const requested = expandRequested(args.tasks, args.candidates, args.projects, isDefaultBuild)
  const nodes = buildTaskGraph({
    projects: args.projects,
    packageGraph: args.packageGraph,
    requested,
    workspaceRoot: args.workspaceRoot,
    rules: args.rules,
    packages: args.projectMetas,
  })
  if (hasHook(args.plugins, 'graph')) await applyGraphStage(args.plugins, nodes, args)
  const kept = keptByAffected(
    nodes,
    requested,
    args.changes,
    args.projects,
    args.packageGraph,
    args.workspaceRoot,
    { outright: new Set(args.outright) },
    undefined,
  )
  return [...new Set(kept.map((r) => r.project))]
}
