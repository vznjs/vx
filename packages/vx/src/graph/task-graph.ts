import { readFileSync } from 'node:fs'
import path from 'node:path'
import type { ProjectConfig, TaskConfig, WorkspaceRules } from '../config.js'
import {
  anyTaskGlob,
  asTrees,
  braceAlternatives,
  checkIgnoreSync,
  ignoreProbes,
  probePaths,
  isLiteralPattern,
  literalPath,
  listedSync,
  nearest,
  normalizeGlob,
  relPosix,
  splitNegations,
  staticPrefix,
  taskGlob,
  isUserError,
  refusal,
  UserError,
  wholeIgnored,
  wholeSubtreePrefixes,
  DependencySpecError,
  compileTaskPattern,
  dependsOnProblem,
  isTaskPattern,
  parseDependencySpec,
  type DependencySpec,
  rootedGlob,
  taskGlobOf,
  statOrAbsent,
} from '../util/index.js'
import type { PackageGraph, ProjectEntry } from '../workspace/index.js'
import { isDefaultBuild } from './default-build.js'
import { foldedDeps, isGroupTask } from './folds.js'
import { globsMeet } from './glob-meet.js'
import type { TaskOutcome } from './outcome.js'
import { type HoldersBelow, nearestHolders } from './nearest-holders.js'
import { addStandIn } from './stand-ins.js'

export interface TaskNode {
  /** Stable id: `${projectName}#${taskName}`. */
  id: string
  projectName: string
  projectDir: string
  taskName: string
  config: TaskConfig
  /** Ids of tasks that must complete before this one runs. */
  deps: string[]
  /**
   * Members of `deps` that order the run but fold into no key:
   * `--exclude-dependencies` dropped a task between, whose derived key already
   * folds theirs.
   */
  orderOnly?: string[]
  /**
   * True for the tasks the user asked for; false for deps `dependsOn` pulled
   * in. Scopes `forwardArgs` to the addressed tasks.
   */
  requested: boolean
  /**
   * Display-only: a same-project, non-group, direct `dependsOn` task of a
   * REQUESTED GROUP, shown like a requested task since a group has no output of
   * its own (`markSurfacedDeps`). Never `requested`, so `forwardArgs` is
   * unaffected.
   */
  surfaced?: boolean
  /**
   * Plugins' `key` stage material as sorted `[name, value]` pairs; set by
   * `prepareRun`, folded by `Cache.key`.
   */
  keyParts?: ReadonlyArray<readonly [name: string, value: string]>
  /**
   * The platform this run runs it on, when it or a server started beside it
   * declares `exec.platforms`: set by placement, folded into its key when its own.
   */
  platform?: string
  /**
   * The worker type its executor runs it on (`TaskExecutor.workers`), set
   * by placement when that executor names types: placement only, unkeyed.
   */
  worker?: string
  /**
   * Its declared outputs overlap another task's (`run.rules.exclusiveOutputs: false`), in the run
   * or not. Nothing tells whose a file is, so it runs every time and is never saved (`config.cache`
   * is off). `first` clears its outputs as any task does; one that runs `after` another leaves them.
   */
  sharesOutputs?: 'first' | 'after'
  /**
   * The dependencies `--exclude-dependencies` took out of the schedule, as
   * outcomes carrying the key each would have. The key folds them beside
   * `deps`, so a key is the same whatever the selection.
   */
  excludedUpstream?: TaskOutcome[]
  /** Of `excludedUpstream`, groups looked through, the tasks with outputs: this disk alone has their files. */
  excludedMakers?: string[]
  /**
   * Folders inside `projectDir` its outputs never reach, absolute: every nested
   * project of the workspace, in the run or not, and every nested workspace.
   */
  outputWalls?: readonly string[]
}

export function taskId(project: string, task: string): string {
  return `${project}#${task}`
}

/**
 * A no-op task that is only its dependencies' own `name` (`^name`), like the
 * default `build`: only this shape walks last on a package cycle and is passed
 * through.
 */
function isChainGroup(task: TaskConfig, name: string): boolean {
  return (
    task.exec === undefined &&
    task.inputs !== undefined &&
    task.dependsOn?.length === 1 &&
    task.dependsOn[0] === `^${name}`
  )
}

/**
 * Mark for display the real tasks a requested GROUP stands for, or `vx run
 * build` on a group prints nothing. Walk `dependsOn` from the group through
 * nested same-project groups and surface the first real task on each path,
 * never leaving the project and never past a real task. Never flips
 * `requested`. Returns how many were newly surfaced.
 */
export function markSurfacedDeps(nodes: Map<string, TaskNode>): number {
  let surfaced = 0
  for (const node of nodes.values()) {
    if (!node.requested || !isGroupTask(node)) continue
    const project = node.projectName
    const stack = [...node.deps]
    const visited = new Set<string>()
    while (stack.length > 0) {
      const depId = stack.pop()!
      if (visited.has(depId)) continue
      visited.add(depId)
      const dep = nodes.get(depId)
      // Stay inside the requested project; `^`/cross-project deps are
      // neither surfaced nor traversed.
      if (!dep || dep.projectName !== project) continue
      if (isGroupTask(dep)) {
        // A nested group: keep descending, don't surface the group.
        for (const next of dep.deps) stack.push(next)
        continue
      }
      if (dep.surfaced !== true) {
        dep.surfaced = true
        surfaced++
      }
    }
  }
  return surfaced
}

/**
 * Expand the requested list into `{project, task}` pairs. A bare name gives one
 * per project in `candidates` declaring it (missing is normal; an `unselected`
 * task is no match). `pkg#task` gives exactly one, dropped silently if absent
 * (the CLI validated it). Deduped.
 */
export function expandRequested(
  tasks: readonly string[],
  candidates: readonly string[],
  projects: Map<string, ProjectEntry>,
  unselected?: (task: TaskConfig) => boolean,
): Array<{ project: string; task: string }> {
  const seen = new Set<string>()
  const out: Array<{ project: string; task: string }> = []
  const push = (project: string, task: string): void => {
    const key = `${project}#${task}`
    if (seen.has(key)) return
    seen.add(key)
    out.push({ project, task })
  }
  for (const spec of tasks) {
    const idx = spec.indexOf('#')
    if (idx >= 0) {
      const project = spec.slice(0, idx)
      const task = spec.slice(idx + 1)
      if (declaresTask(projects, project, task)) push(project, task)
      continue
    }
    for (const name of candidates) {
      if (selectsTask(projects, name, spec, unselected)) push(name, spec)
    }
  }
  return out
}

/**
 * The task a config declares under `name`, by OWN property:
 * `tasks['constructor']` is Object.prototype's.
 */
export function declaredTask(
  config: ProjectConfig | null | undefined,
  name: string,
): TaskConfig | undefined {
  const tasks = config?.tasks
  return tasks !== undefined && Object.hasOwn(tasks, name) ? tasks[name] : undefined
}

/** Shared by `expandRequested` + `unresolvedRequests` so the two can't drift. */
function declaresTask(projects: Map<string, ProjectEntry>, project: string, task: string): boolean {
  return declaredTask(projects.get(project)?.config, task) !== undefined
}

/** What a bare name matches: a declared task `unselected` leaves alone. */
function selectsTask(
  projects: Map<string, ProjectEntry>,
  project: string,
  task: string,
  unselected: ((task: TaskConfig) => boolean) | undefined,
): boolean {
  const config = declaredTask(projects.get(project)?.config, task)
  return config !== undefined && unselected?.(config) !== true
}

/**
 * The requested specs `expandRequested` dropped because they matched NO
 * project. A name matching only some projects is normal, and an empty scope is
 * the selection's own message. Deduped.
 */
export function unresolvedRequests(
  tasks: readonly string[],
  candidates: readonly string[],
  projects: Map<string, ProjectEntry>,
  unselected?: (task: TaskConfig) => boolean,
): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const spec of tasks) {
    if (seen.has(spec)) continue
    const idx = spec.indexOf('#')
    const resolved =
      idx >= 0
        ? declaresTask(projects, spec.slice(0, idx), spec.slice(idx + 1))
        : candidates.length === 0 ||
          candidates.some((name) => selectsTask(projects, name, spec, unselected))
    if (resolved) continue
    seen.add(spec)
    out.push(spec)
  }
  return out
}

export interface BuildGraphOptions {
  projects: Map<string, ProjectEntry>
  packageGraph: PackageGraph
  /** Initial set: `{ project, task }` pairs the user asked to run. */
  requested: Array<{ project: string; task: string }>
  /**
   * Set when `projects` is a scoped load. A `^name` no loaded project declares
   * may be declared by one not loaded, so the caller judges it
   * (`undeclaredDepsError`). Unset, the builder refuses it.
   */
  undeclaredDeps?: (taskId: string, name: string) => void
  /**
   * The workspace root anchoring `outputs.workspaceFiles`. Given, a
   * root-anchored output is compared with every project's outputs too.
   */
  workspaceRoot?: string
  /** The workspace's `run.rules`; each is on unless set to `false`. */
  rules?: GraphRules | undefined
  /**
   * By project name, every project rooted inside its dir, and every nested
   * workspace. Given with `workspaceRoot` at `vx lock`, a `files` entry rooted
   * inside a nested project or workspace is refused (`refuseNestedGlobs`).
   */
  nestedProjects?: ReadonlyMap<
    string,
    ReadonlyArray<{ name: string; dir: string; workspace?: boolean }>
  >
  /**
   * Every project's config file (absolute). Given with `workspaceRoot`, an
   * `outputs.workspaceFiles` glob covering one is refused (`refuseConfigOutputs`).
   */
  projectConfigs?: ReadonlyArray<{ name: string; configPath: string }>
  /**
   * Every discovered project, one with no config included (`projects` leaves
   * it out): the outputs of the project around it never reach into it.
   */
  packages?: Iterable<{ readonly dir: string }>
  /**
   * Given at a refused `vx lock`: each `dependsOn` entry's refusal is pushed
   * here and the entry skipped, so a task's every bad entry is named.
   */
  refusals?: UserError[]
}

/**
 * `run.rules` as the graph applies them. `locked`: a run, which never checks
 * them; `vx lock` and `vx lock --check` do.
 */
export type GraphRules = WorkspaceRules & { readonly locked?: boolean }

/**
 * Refuse a literal `^name` no project declares: it can only be a typo (nx#32779
 * ran one as no edge, green). A name SOME project declares stays legal without
 * a holder.
 */
export function undeclaredDepsError(
  taskId: string,
  name: string,
  declared: Iterable<string>,
): UserError {
  const meant = nearest(name, declared)
  return new UserError(
    `${taskId}: dependsOn ^${name} but no project in the workspace declares ${name}${meant === undefined ? '' : `. Did you mean ^${meant}?`}`,
    'VX_E_DEPENDS_ON',
  )
}

/**
 * The `pkg#task` to offer for a cross-project miss: the nearest task in the
 * project named, or the one whose directory or path suffix it is, or the
 * nearest project declaring `task`. Never a default build (it orders nothing),
 * nor one already in `listed`.
 */
function nearestTarget(
  projects: ReadonlyMap<string, ProjectEntry>,
  project: string,
  task: string,
  listed: ReadonlySet<string> = new Set(),
): string | undefined {
  const all = [...projects.values()]
  const declared = (p: ProjectEntry): string[] =>
    Object.entries(p.config.tasks ?? {})
      .filter(([n, t]) => !isDefaultBuild(t) && !listed.has(taskId(p.name, n)))
      .map(([n]) => n)
  const holder =
    projects.get(project) ??
    onlyOne(all.filter((p) => p.dir.endsWith(`/${project}`))) ??
    projects.get(
      nearest(
        project,
        all.filter((p) => declared(p).includes(task)).map((p) => p.name),
      ) ??
        nearest(project, projects.keys()) ??
        '',
    ) ??
    onlyOne(all.filter((p) => p.name.endsWith(`/${project}`)))
  if (holder === undefined) return undefined
  const tasks = declared(holder)
  const name = tasks.includes(task) ? task : nearest(task, tasks)
  return name === undefined ? undefined : taskId(holder.name, name)
}

/** The targets a task's `dependsOn` names by `pkg#task` or a bare task name. */
function listedTargets(node: TaskNode): Set<string> {
  const out = new Set<string>()
  for (const raw of node.config.dependsOn ?? []) {
    let spec: DependencySpec
    try {
      spec = parseDependencySpec(raw, 'dependsOn')
    } catch {
      continue
    }
    if (spec.kind === 'cross') out.add(taskId(spec.project, spec.task))
    else if (spec.kind === 'self') out.add(taskId(node.projectName, spec.task))
  }
  return out
}

function onlyOne<T>(list: readonly T[]): T | undefined {
  return list.length === 1 ? list[0] : undefined
}

/** One task mid-expansion in `buildTaskGraph`'s walk. */
interface Frame {
  node: TaskNode
  /** Index of the next `dependsOn` entry to resolve. */
  entry: number
  /** Whether the current entry has added a new node yet. */
  added: boolean
  /** The current entry's later new nodes, not yet in the graph. */
  pending: TaskNode[] | null
  /** Index into `pending` of the next one to add. */
  next: number
}

function newFrame(node: TaskNode): Frame {
  return { node, entry: 0, added: false, pending: null, next: 0 }
}

/** The package cycles a default `build` must walk around. */
interface PackageCycles {
  /** True when `name` sits on a package cycle. */
  onCycle(name: string): boolean
  /** True when `a` and `b` sit on the same package cycle. */
  sameCycle(a: string, b: string): boolean
}

/**
 * Each project's strongly connected component in the package graph, found on
 * first ask (iterative Tarjan in the `^name` walk's order).
 */
function packageCycles(packageGraph: PackageGraph): PackageCycles {
  const component = new Map<string, number>()
  const cyclic = new Set<number>()
  let components = 0

  function componentOf(start: string): number {
    const known = component.get(start)
    if (known !== undefined) return known
    const index = new Map<string, number>()
    const low = new Map<string, number>()
    const open: string[] = []
    const work: Array<[name: string, next: number]> = []
    const enter = (name: string): void => {
      index.set(name, index.size)
      low.set(name, index.size - 1)
      open.push(name)
      work.push([name, 0])
    }
    enter(start)
    while (work.length > 0) {
      const top = work[work.length - 1]!
      const deps = packageGraph.directDeps(top[0])
      if (top[1] < deps.length) {
        const dep = deps[top[1]++]!
        if (component.has(dep)) continue
        if (!index.has(dep)) enter(dep)
        else low.set(top[0], Math.min(low.get(top[0])!, index.get(dep)!))
        continue
      }
      work.pop()
      const name = top[0]
      const parent = work[work.length - 1]
      if (parent !== undefined) low.set(parent[0], Math.min(low.get(parent[0])!, low.get(name)!))
      if (low.get(name) !== index.get(name)) continue
      const id = components++
      let size = 0
      for (let member = ''; member !== name; size++) {
        member = open.pop()!
        component.set(member, id)
      }
      if (size > 1) cyclic.add(id)
    }
    return component.get(start)!
  }

  const onCycle = (name: string): boolean => cyclic.has(componentOf(name))
  return {
    onCycle,
    sameCycle: (a, b) => onCycle(a) && componentOf(a) === componentOf(b),
  }
}

/**
 * Refuse the `dependsOn` forms that cannot add a task: bare wildcards and
 * negation belong to `inputs.tasks`, and `pkg#task` takes no pattern. Partial
 * patterns (`build.*`) name a namespace to add (Nx 19.5 parity).
 */
function refuseUnaddable(id: string, raw: string, spec: DependencySpec): void {
  const why = dependsOnProblem(raw, spec)
  if (why !== null) throw new UserError(`${id}: ${why}`, 'VX_E_DEPENDS_ON')
}

/** A same-project `dependsOn` names a task its project does not declare. */
function missingSelfTargetError(node: TaskNode, project: ProjectEntry, task: string): UserError {
  const others = Object.keys(project.config.tasks ?? {}).filter((n) => n !== node.taskName)
  const meant = nearest(task, others)
  return new UserError(
    `${node.id}: dependsOn ${taskId(node.projectName, task)} but no such task is declared${otherForm(task, others) ?? (meant === undefined ? '' : `. Did you mean ${meant}?`)}`,
    'VX_E_DEPENDS_ON',
  )
}

/**
 * Where `name` and a declared one are one name in two Unicode forms (NFC
 * typed, NFD pasted): printed alike, the refusal read as nonsense.
 */
function otherForm(name: string, declared: Iterable<string>): string | undefined {
  const nfc = name.normalize('NFC')
  for (const d of declared)
    if (d !== name && d.normalize('NFC') === nfc)
      return ` — the declared ${d} looks the same, but the two are written in different Unicode forms (NFC and NFD): retype one so both match`
  return undefined
}

/** What a missing target's refusal says of the target alone, whoever names it. */
interface MissingTarget {
  /** The nearest target of all, one the asking task may already list. */
  readonly near: string | undefined
  /** The projects there are. */
  readonly known: string
  readonly form: string | undefined
  readonly pkg: string | undefined
}

/**
 * By missing target, in one build. Each looks through every project, and one
 * wrong name in a shared preset is every project's: 2,000 took 16 s.
 */
type MissingTargets = Map<string, MissingTarget>

/** The missing targets given a hint: `vx lock` shows five refusals, and each hint reads every project. */
const HINTED_TARGETS = 50

/** A `pkg#task` `dependsOn` names a project or task nobody declares. */
function missingCrossTargetError(
  projects: ReadonlyMap<string, ProjectEntry>,
  node: TaskNode,
  project: string,
  task: string,
  seen: MissingTargets,
): UserError {
  const target = taskId(project, task)
  // The loader spells `//` as the root project's name when there is one.
  if (project === '//')
    return new UserError(
      `${node.id}: dependsOn //#${task}, the workspace root's task, but the root declares no such task: add a vx.config at the root declaring it and run \`vx lock\``,
      'VX_E_DEPENDS_ON',
    )
  // Which half is missing: a project that exists was told "no such project or
  // task", though only its task was.
  const owner = projects.get(project)
  const tasks = Object.keys(owner?.config.tasks ?? {})
  let facts = seen.get(target)
  if (facts === undefined) {
    if (seen.size >= HINTED_TARGETS)
      return new UserError(
        `${node.id}: dependsOn ${target}, but ${owner === undefined ? `no project is named ${project}` : `${project} declares no task ${task}`}`,
        'VX_E_DEPENDS_ON',
      )
    // Nothing near and no such project: the projects there are, as the
    // refusal of a run's unknown project lists them, and the way out.
    const names = [...projects.keys()].sort()
    facts = {
      near: nearestTarget(projects, project, task),
      known:
        names.length > 12
          ? `${names.slice(0, 12).join(', ')} and ${names.length - 12} more`
          : names.join(', '),
      form: owner === undefined ? otherForm(project, projects.keys()) : otherForm(task, tasks),
      pkg: owner === undefined ? packageNamed(projects, project) : undefined,
    }
    seen.set(target, facts)
  }
  const { near, known, form, pkg } = facts
  const listed = listedTargets(node)
  // Nor the task itself: a moved project's one near name is its dependant.
  const meant =
    near !== undefined && (listed.has(near) || near === node.id)
      ? nearestTarget(projects, project, task, new Set([...listed, node.id]))
      : near
  // The only near target is one the list already has (a deleted project's
  // entry beside its sibling's): the entry is the fix.
  const remove = meant === undefined && listed.has(near ?? '')
  const what =
    owner === undefined
      ? `no project is named ${project}`
      : `${project} declares no task ${task}${meant === undefined && tasks.length > 0 ? ` (its tasks: ${tasks.join(', ')})` : ''}`
  const fix =
    form !== undefined
      ? form
      : pkg !== undefined
        ? ` — ${pkg}'s package.json names it ${project}, but a project is named by its path unless its vx.config sets \`name\` or a lockfile plugin (bun(), pnpm(), npm(), yarn()) names it: write ${taskId(pkg, task)}`
        : remove
          ? ` — remove ${target} from dependsOn`
          : meant !== undefined
            ? `. Did you mean ${meant}?`
            : owner === undefined
              ? ` (projects: ${known}) — name one of them, or remove ${target} from dependsOn`
              : ''
  return new UserError(`${node.id}: dependsOn ${target}, but ${what}${fix}`, 'VX_E_DEPENDS_ON')
}

/**
 * The project whose `package.json` is named `name`: `@acme/ui#build` with no
 * lockfile plugin was told only that no project has that name. Read on this
 * refusal alone; a name never comes from it.
 */
function packageNamed(
  projects: ReadonlyMap<string, ProjectEntry>,
  name: string,
): string | undefined {
  for (const [key, entry] of projects) {
    try {
      const pkg = JSON.parse(readFileSync(path.join(entry.dir, 'package.json'), 'utf8')) as unknown
      if ((pkg as { name?: unknown } | null)?.name === name) return key
    } catch {
      // No package.json, or none that parses: no hint from it.
    }
  }
  return undefined
}

/** Drop every node no requested task reaches. */
function keepReachedFromRequested(nodes: Map<string, TaskNode>): void {
  const keep = new Set<string>()
  const roots = [...nodes.values()].filter((n) => n.requested).map((n) => n.id)
  while (roots.length > 0) {
    const id = roots.pop()!
    if (keep.has(id)) continue
    keep.add(id)
    roots.push(...nodes.get(id)!.deps)
  }
  for (const id of nodes.keys()) if (!keep.has(id)) nodes.delete(id)
}

/** Sorted for deterministic scheduling and keys, and deduped: a target named twice is one edge. */
function settleDeps(node: TaskNode): void {
  node.deps = [...new Set(node.deps)].sort()
}

export function buildTaskGraph(options: BuildGraphOptions): Map<string, TaskNode> {
  const { projects, packageGraph, requested, undeclaredDeps, refusals } = options
  const nodes = new Map<string, TaskNode>()
  const { onCycle, sameCycle } = packageCycles(packageGraph)

  // An explicit stack, not recursion per edge: a chain ~20,000 deep overflowed
  // V8's stack (nx#28788) before `detectCycle` could name the cycle. Nodes are
  // added in the recursion's depth-first order, so the same cycle is named. A
  // frame's targets are all found first; the first new one is added at once,
  // the rest wait in `pending`.
  const stack: Frame[] = []
  // Default builds on a package cycle, expanded once the rest is built.
  const deferred: TaskNode[] = []
  const missingTargets: MissingTargets = new Map()

  function add(node: TaskNode): void {
    nodes.set(node.id, node)
    if (isChainGroup(node.config, node.taskName) && onCycle(node.projectName)) deferred.push(node)
    else if ((node.config.dependsOn?.length ?? 0) > 0) stack.push(newFrame(node))
  }

  // Adds `projectName#taskName` if new, with the edge from `frame`'s task (null
  // when requested). False when the project or task is not declared.
  function visit(
    frame: Frame | null,
    projectName: string,
    taskName: string,
    requested: boolean,
  ): boolean {
    const id = taskId(projectName, taskName)
    const existing = nodes.get(id)
    if (existing) {
      // Promote an already-added node to requested if any caller asked
      // for it directly. Once requested, never demoted.
      if (requested) existing.requested = true
      frame?.node.deps.push(id)
      return true
    }

    const project = projects.get(projectName)
    if (!project) return false
    const taskConfig = declaredTask(project.config, taskName)
    if (!taskConfig) return false

    const node: TaskNode = {
      id,
      projectName,
      projectDir: project.dir,
      taskName,
      config: taskConfig,
      deps: [],
      requested,
    }
    if (frame === null) {
      add(node)
      return true
    }
    frame.node.deps.push(id)
    if (frame.added) (frame.pending ??= []).push(node)
    else {
      frame.added = true
      add(node)
    }
    return true
  }

  // Every task name `projects` declares, built on the first `^name` that
  // finds no holder and whose own project does not declare it either.
  let declared: Set<string> | null = null
  function declaredAnywhere(projectName: string, name: string): boolean {
    if (declaresTask(projects, projectName, name)) return true
    if (declared === null) {
      declared = new Set()
      for (const p of projects.values()) {
        for (const t of Object.keys(p.config.tasks ?? {})) declared.add(t)
      }
    }
    return declared.has(name)
  }

  // True when `project`'s `name` is a default build on a package cycle.
  function isCycleBuild(project: string, name: string): boolean {
    const task = declaredTask(projects.get(project)!.config, name)!
    return isChainGroup(task, name) && onCycle(project)
  }

  // `^name` from `start`: edges to the nearest holders of `name` below it,
  // passing through visited packages, ones declaring no `name`, and a default
  // build on a cycle. True when it found a holder. `past` is the edge the walk
  // goes on from, which each new edge stands in for.
  function walkHolders(
    frame: Frame,
    name: string,
    visited: Set<string>,
    start: string,
    past?: string,
  ): boolean {
    const frontier: Array<[project: string, past: string | undefined]> = packageGraph
      .directDeps(start)
      .map((d) => [d, past])
    let held = false
    while (frontier.length > 0) {
      const [target, via] = frontier.pop()!
      if (visited.has(target)) continue
      visited.add(target)
      if (visit(frame, target, name, false)) {
        held = true
        const id = taskId(target, name)
        if (via !== undefined) addStandIn(frame.node, id, via)
        if (isCycleBuild(target, name)) {
          for (const d of packageGraph.directDeps(target)) frontier.push([d, id])
        }
      } else for (const d of packageGraph.directDeps(target)) frontier.push([d, via])
    }
    return held
  }

  // An edge to a default build on a package cycle goes on past it, as `^build`
  // does: that build folds nothing of its cycle's builds, so a dependant would
  // hit after a cycle member changed.
  function goPast(frame: Frame, project: string, name: string, visited: Set<string>): void {
    if (isCycleBuild(project, name))
      walkHolders(frame, name, visited, project, taskId(project, name))
  }

  // `task` or `build.*` in the declaring project.
  function resolveSelf(frame: Frame, task: string): void {
    const { node } = frame
    const project = projects.get(node.projectName)!
    if (!isTaskPattern(task)) {
      // A missing target is a hard error: the user typed a name that does not
      // resolve in this project.
      if (!visit(frame, node.projectName, task, false))
        throw missingSelfTargetError(node, project, task)
      goPast(frame, node.projectName, task, new Set([node.projectName]))
      return
    }
    // `build.*`: every OTHER same-project task matching; the declaring task
    // never matches itself. Zero matches is legal.
    const re = compileTaskPattern(task)
    for (const name of Object.keys(project.config.tasks ?? {})) {
      if (name === node.taskName || !re.test(name)) continue
      visit(frame, node.projectName, name, false)
      goPast(frame, node.projectName, name, new Set([node.projectName]))
    }
  }

  // The nearest holders of a name or pattern below each package, by the name.
  const holderLists = new Map<string, HoldersBelow>()
  function holdersOf(task: string, holds: (project: string) => boolean): HoldersBelow {
    let below = holderLists.get(task)
    if (below === undefined) holderLists.set(task, (below = nearestHolders(packageGraph, holds)))
    return below
  }

  // `^task` or `^build.*`: the nearest holders below the declaring project.
  //
  // Nearest-holder frontier (Turbo and Nx parity): walk the package graph from
  // this project's deps; each path stops at the FIRST package declaring the
  // task, whose own dependsOn covers the rest. Packages without it are passed
  // through (`nearestHolders`). The declaring project, met again round a package
  // cycle, is left out: a task never depends on itself.
  //
  // With a pattern, a holder declares at least one match and gets edges to all
  // of them; holder-ness is declaration, so it stops the walk even when
  // `--exclude-dependencies` drops every edge to it.
  //
  // The default `build` on a package cycle would make a task cycle no config
  // declares: it walks last (`resolveDeferred`), and a walk meeting it takes
  // the edge and goes past.
  function resolveDeps(frame: Frame, task: string): void {
    const { node } = frame
    const { id, projectName } = node
    // With no edge source every `^` would resolve to nothing, so its upstream
    // would fold into no key.
    if (!packageGraph.edgeSource) {
      throw new UserError(
        `${id}: ${isDefaultBuild(node.config) ? `${projectName} declares no build, so it is the default build, whose ` : ''}^${task} needs project edges; add pnpm()/bun()/npm()/yarn() from @vzn/vx-lockfile to plugins in .vx/workspace.ts and install so its lockfile exists, or a plugin that returns \`deps\``,
        'VX_E_DEPENDS_ON',
      )
    }
    if (!isTaskPattern(task)) {
      const holders = holdersOf(task, (p) => declaresTask(projects, p, task))(projectName)
      // Past a default build on a cycle the walk goes on, naming what it passed.
      const held = holders.some((p) => p !== projectName && isCycleBuild(p, task))
        ? walkHolders(frame, task, new Set([projectName]), projectName)
        : holders.filter((p) => p !== projectName && visit(frame, p, task, false)).length > 0
      if (!held && !declaredAnywhere(projectName, task)) {
        if (undeclaredDeps === undefined) throw undeclaredDepsError(id, task, declared ?? [])
        undeclaredDeps(id, task)
      }
      return
    }
    // A pattern that matches nothing stays legal, as `build.*` does.
    const re = compileTaskPattern(task)
    const matching = (p: string): string[] =>
      Object.keys(projects.get(p)?.config.tasks ?? {}).filter((n) => re.test(n))
    for (const target of holdersOf(task, (p) => matching(p).length > 0)(projectName)) {
      if (target === projectName) continue
      for (const name of matching(target)) {
        visit(frame, target, name, false)
        goPast(frame, target, name, new Set([projectName, target]))
      }
    }
  }

  // `pkg#task`. A missing target is a hard error: the user named the package
  // and task explicitly.
  function resolveCross(frame: Frame, project: string, task: string): void {
    if (!visit(frame, project, task, false))
      throw missingCrossTargetError(projects, frame.node, project, task, missingTargets)
    goPast(frame, project, task, new Set([frame.node.projectName, project]))
  }

  // Resolves one `dependsOn` entry of `frame`'s task into its edges.
  function resolveEntry(frame: Frame, raw: string): void {
    let spec: DependencySpec
    try {
      spec = parseDependencySpec(raw, 'dependsOn')
    } catch (err) {
      if (err instanceof DependencySpecError) {
        throw new UserError(`${frame.node.id}: ${err.message}`, 'VX_E_DEPENDS_ON')
      }
      throw err
    }
    refuseUnaddable(frame.node.id, raw, spec)
    if (spec.kind === 'self') resolveSelf(frame, spec.task)
    else if (spec.kind === 'deps') resolveDeps(frame, spec.task)
    else if (spec.kind === 'cross') resolveCross(frame, spec.project, spec.task)
  }

  // Resolves the entry, or with `refusals` records its refusal and goes on.
  function resolveOrRefuse(frame: Frame, raw: string): void {
    if (refusals === undefined) {
      resolveEntry(frame, raw)
      return
    }
    try {
      resolveEntry(frame, raw)
    } catch (err) {
      if (!isUserError(err)) throw err
      refusals.push(err)
    }
  }

  // Expands every frame on the stack until each task's entries are resolved.
  const drain = (): void => {
    while (stack.length > 0) {
      const frame = stack[stack.length - 1]!
      const { node, pending } = frame
      if (pending !== null && frame.next < pending.length) {
        // An earlier target's subtree may have added it meanwhile.
        const next = pending[frame.next++]!
        if (!nodes.has(next.id)) add(next)
        continue
      }
      const entries = node.config.dependsOn!
      if (frame.entry < entries.length) {
        frame.added = false
        frame.pending = null
        frame.next = 0
        resolveOrRefuse(frame, entries[frame.entry++]!)
        continue
      }
      settleDeps(node)
      stack.pop()
    }
  }

  for (const { project, task } of requested) {
    visit(null, project, task, true)
    drain()
  }

  // A default build on a package cycle: its `^build` walk, run once the graph
  // holds everything else. A build on its cycle that reaches it is passed
  // through (an edge would close a cycle); any other is a holder, waited for
  // and folded. A build no other edge brought is expanded to ask and pruned if
  // it reaches back. Each walk sees the edges before it took, so none closes a
  // cycle.
  let expanded = false
  const resolveDeferred = (x: TaskNode): void => {
    // The default build's one entry is `^` and its own name.
    const name = x.taskName
    const frame = newFrame(x)
    let reaching: Set<string> | null = null
    const visited = new Set<string>([x.projectName])
    const frontier: Array<[project: string, past: string | undefined]> = packageGraph
      .directDeps(x.projectName)
      .map((d) => [d, undefined])
    const push = (from: string, via: string | undefined): void => {
      for (const d of packageGraph.directDeps(from)) frontier.push([d, via])
    }
    while (frontier.length > 0) {
      const [target, via] = frontier.pop()!
      if (visited.has(target)) continue
      visited.add(target)
      const task = declaredTask(projects.get(target)?.config, name)
      if (task === undefined) {
        push(target, via)
        continue
      }
      const to = taskId(target, name)
      if (sameCycle(x.projectName, target)) {
        if (!isChainGroup(task, name) && !nodes.has(to)) {
          visit(null, target, name, false)
          drain()
          expanded = true
          reaching = null
        }
        if (isChainGroup(task, name) || (reaching ??= reachingTo(nodes, x.id)).has(to)) {
          push(target, via)
          continue
        }
      }
      const size = nodes.size
      frame.added = false
      visit(frame, target, name, false)
      drain()
      if (nodes.size !== size) reaching = null
      if (via !== undefined) addStandIn(x, to, via)
      if (isChainGroup(task, name) && onCycle(target)) push(target, to)
    }
    settleDeps(x)
  }
  for (let i = 0; i < deferred.length; i++) resolveDeferred(deferred[i]!)
  // A build expanded only to ask whether it reaches back stays only if a
  // requested task still reaches it.
  if (expanded) keepReachedFromRequested(nodes)

  checkGraph(nodes, options.workspaceRoot, options.rules, {
    refusals,
    packageGraph,
    projects: options.packages ?? projects.values(),
  })
  if (options.nestedProjects !== undefined && options.rules?.locked !== true)
    refuseNestedGlobs(nodes, options.nestedProjects, options.workspaceRoot, options.projectConfigs)
  if (options.projectConfigs !== undefined && options.workspaceRoot !== undefined)
    refuseConfigOutputs(nodes, options.projectConfigs, options.workspaceRoot)
  return nodes
}

/**
 * Refuse an `outputs.workspaceFiles` glob covering a project's config: outputs
 * are cleaned before a run. A root-anchored glob can reach any project, so it
 * is judged here, where every config is known.
 */
function refuseConfigOutputs(
  nodes: ReadonlyMap<string, TaskNode>,
  configs: ReadonlyArray<{ name: string; configPath: string }>,
  workspaceRoot: string,
): void {
  let rels: Array<{ name: string; rel: string }> | undefined
  for (const n of nodes.values()) {
    const ws = n.config.outputs?.workspaceFiles
    if (ws === undefined || ws.length === 0) continue
    const { positive, negative } = splitNegations(ws)
    rels ??= configs.map((c) => ({ name: c.name, rel: relPosix(workspaceRoot, c.configPath) }))
    const back = asTrees(negative)
    for (const g of positive) {
      // Only a config under the glob's fixed prefix can match it.
      const root = rootless(staticPrefix(g))
      const trees = asTrees([g])
      const hit = rels.find(
        (c) =>
          (root === '' || c.rel === root || c.rel.startsWith(`${root}/`)) &&
          trees.some((t) => taskGlob(t).match(c.rel)) &&
          !back.some((t) => taskGlob(t).match(c.rel)),
      )
      if (hit === undefined) continue
      // The root project's name is `//`, which says nothing to a reader.
      const [whose, who] =
        hit.name === '//'
          ? ["the workspace root's config", 'the root']
          : [`the config of the project ${hit.name}`, 'the project']
      throw new UserError(
        `${n.id}: outputs.workspaceFiles ${JSON.stringify(g)} covers ${hit.rel}, ${whose} — ` +
          `vx deletes a task's outputs before it runs and restores ` +
          `them on a hit, so ${who} would lose its config. Name the directory the task ` +
          `writes, or take the file back with "!${hit.rel}".`,
      )
    }
  }
}

/**
 * Refuse an `inputs.files` or `outputs.files` entry rooted inside a nested
 * project (or an output inside a nested workspace): its files belong to that
 * project. An input would key nothing, so an edit there hits; an output saves
 * nothing. An input still reaches into a nested workspace. Judged per brace
 * alternative's fixed prefix.
 */
function refuseNestedGlobs(
  nodes: ReadonlyMap<string, TaskNode>,
  nested: ReadonlyMap<string, ReadonlyArray<{ name: string; dir: string; workspace?: boolean }>>,
  workspaceRoot: string | undefined,
  configs: ReadonlyArray<{ name: string; configPath: string }> = [],
): void {
  for (const n of nodes.values()) {
    const inner = nested.get(n.projectName)
    if (inner === undefined || inner.length === 0) continue
    for (const side of ['inputs', 'outputs'] as const) {
      const globs = n.config[side]?.files
      // As the key reads a take-back: a literal folder is its tree.
      const back = anyTaskGlob(
        asTrees((globs ?? []).filter((g) => g.startsWith('!')).map((g) => g.slice(1))),
      )
      for (const g of positives(globs)) {
        for (const alt of braceAlternatives(g)) {
          const prefix = staticPrefix(alt)
          const abs = path.join(n.projectDir, prefix === '.' ? '' : prefix)
          const hit = inner.find(
            (p) =>
              (side === 'outputs' || p.workspace !== true) &&
              (abs === p.dir || abs.startsWith(p.dir + path.sep)),
          )
          if (hit === undefined) {
            refuseReach(n, side, g, alt, inner, back)
            continue
          }
          const rel =
            workspaceRoot === undefined
              ? hit.name
              : relPosix(workspaceRoot, path.join(n.projectDir, alt.replace(/^\.\//, '')))
          if (hit.workspace === true)
            throw new UserError(
              `${n.id} writes ${JSON.stringify(g)} in outputs.files, which lies inside the ` +
                `workspace ${hit.name} (it holds its own .vx/workspace.*): a project's outputs ` +
                `never reach another workspace's files, so it saves nothing. Let that ` +
                `workspace's own tasks write them, or name them in outputs.workspaceFiles ` +
                `(${JSON.stringify(rel)}).`,
              'VX_E_NESTED_OUTPUT',
            )
          throw new UserError(
            side === 'inputs'
              ? `${n.id} reads ${JSON.stringify(g)} in inputs.files, which lies inside the project ` +
                  `${hit.name}: a project's globs never reach another project's files, so it keys ` +
                  `nothing. Depend on a task of ${hit.name}, or name the files in inputs.workspaceFiles ` +
                  `(${JSON.stringify(rel)}).`
              : `${n.id} writes ${JSON.stringify(g)} in outputs.files, which lies inside the project ` +
                  `${hit.name}: a project's globs never reach another project's files, so it saves ` +
                  `nothing. Let a task of ${hit.name} write them, or ` +
                  nestedOutputSpelling(rel, hit.name, configs, workspaceRoot),
            side === 'inputs' ? 'VX_E_NESTED_INPUT' : 'VX_E_NESTED_OUTPUT',
          )
        }
      }
    }
  }
}

/**
 * The `outputs.workspaceFiles` spelling a nested output refusal offers. Over
 * the project's config (`dist`, `dist/**`) it is refused in turn, as the
 * clean before a run would delete that config: then only the files written.
 */
function nestedOutputSpelling(
  rel: string,
  project: string,
  configs: ReadonlyArray<{ name: string; configPath: string }>,
  workspaceRoot: string | undefined,
): string {
  const config = configs.find((c) => c.name === project)
  const configRel =
    config === undefined || workspaceRoot === undefined
      ? undefined
      : relPosix(workspaceRoot, config.configPath)
  if (configRel === undefined || !asTrees([rel]).some((t) => taskGlob(t).match(configRel)))
    return `name them in outputs.workspaceFiles (${JSON.stringify(rel)}).`
  return (
    `name in outputs.workspaceFiles only the files it writes there: ${JSON.stringify(rel)} ` +
    `covers ${configRel}, the config of ${project}, which the clean before a run would delete.`
  )
}

/**
 * Refuse a glob whose fixed prefix lies above a nested project but whose
 * pattern reaches into it (`*\/d.txt`, root `packages/**\/*.log`): the
 * boundary would drop those files without a word. A leading `**` is the
 * project's own "every file" and stays allowed, as does a `!` entry that
 * takes the nested project back.
 */
function refuseReach(
  n: TaskNode,
  side: 'inputs' | 'outputs',
  g: string,
  alt: string,
  inner: ReadonlyArray<{ name: string; dir: string; workspace?: boolean }>,
  back: (rel: string) => boolean,
): void {
  const segs = normalizeGlob(alt).split('/')
  if (segs[0] === '**') return
  // Every project it reaches, named at once: one per refusal took vitejs/vite
  // eight `vx lock` rounds over the fixture projects in its `src`.
  const reached: { name: string; rel: string }[] = []
  for (const p of inner) {
    if (p.workspace === true) continue
    const rel = relPosix(n.projectDir, p.dir)
    if (!reachesDir(segs, rel.split('/'))) continue
    if (back(`${rel}/vx-probe`)) continue
    // A project nested in one already named goes with its take-back.
    if (reached.some((r) => rel.startsWith(`${r.rel}/`))) continue
    for (let i = reached.length - 1; i >= 0; i--)
      if (reached[i]!.rel.startsWith(`${rel}/`)) reached.splice(i, 1)
    reached.push({ name: p.name, rel })
  }
  if (reached.length === 0) return
  const first = reached[0]!
  const projects =
    reached.length === 1
      ? `the project ${first.name}`
      : `${reached.length} projects, ${reached
          .slice(0, 3)
          .map((r) => r.name)
          .join(', ')}${reached.length > 3 ? ` and ${reached.length - 3} more` : ''}`
  const owner = reached.length === 1 ? `A task of ${first.name}` : 'A task of each'
  const takeBacks = reached.map((r) => JSON.stringify(`!${taskGlobOf(r.rel)}/**`)).join(', ')
  throw new UserError(
    side === 'inputs'
      ? `${n.id} reads ${JSON.stringify(g)} in inputs.files, which reaches into ${projects}: ` +
          `a project's globs never reach another project's files, so those would key ` +
          `nothing. ${owner} owns them: depend on it, or take them back ` +
          `with ${takeBacks}.`
      : `${n.id} writes ${JSON.stringify(g)} in outputs.files, which reaches into ${projects}: ` +
          `a project's globs never reach another project's files, so those would ` +
          `never be saved. ${owner} owns them: let it write them, or take ` +
          `them back with ${takeBacks}.`,
    side === 'inputs' ? 'VX_E_NESTED_INPUT' : 'VX_E_NESTED_OUTPUT',
  )
}

/** Whether a glob's segments can match a path under the directory `dir`. */
function reachesDir(glob: readonly string[], dir: readonly string[]): boolean {
  if (dir.length === 0) return glob.length > 0
  if (glob.length === 0) return false
  const [g, ...rest] = glob
  if (g === '**') return true
  return new Bun.Glob(g!).match(dir[0]!) && reachesDir(rest, dir.slice(1))
}

/** The ids of the tasks that reach `target` along `deps`, itself included. */
function reachingTo(nodes: Map<string, TaskNode>, target: string): Set<string> {
  const dependants = new Map<string, string[]>()
  for (const n of nodes.values()) {
    for (const d of n.deps) {
      const list = dependants.get(d)
      if (list === undefined) dependants.set(d, [n.id])
      else list.push(n.id)
    }
  }
  const out = new Set<string>()
  const stack = [target]
  while (stack.length > 0) {
    const id = stack.pop()!
    if (out.has(id)) continue
    out.add(id)
    stack.push(...(dependants.get(id) ?? []))
  }
  return out
}

/**
 * What a graph must hold before scheduling: each node under its own id, every
 * dep named once, no cycle, no two tasks deleting each other's outputs. The
 * builder holds the first two by construction; the `graph` stage runs this
 * again after plugins, which could move a node or drop the edge that made an
 * overlap one in order. The marks on shared outputs are re-derived from the current edges.
 */
export function checkGraph(
  nodes: Map<string, TaskNode>,
  workspaceRoot?: string,
  rules?: GraphRules,
  known: {
    /** Given at a refused `vx lock`: each input overlap's refusal is pushed here, not thrown. */
    refusals?: UserError[] | undefined
    packageGraph?: PackageGraph
    /** Every project: a `files` output of the one around another never lands in it. */
    projects?: Iterable<{ readonly dir: string }>
  } = {},
): void {
  for (const [key, node] of nodes) {
    if (node.id !== key) {
      throw new Error(`the task ${node.id} is stored under '${key}', not its own id`)
    }
    for (const dep of node.deps) {
      if (!nodes.has(dep)) {
        throw new Error(`${node.id} depends on '${dep}', which is not a task in this run's graph`)
      }
    }
    // A plugin's repeated edge, as the builder's own: folded into the key
    // twice, and owed twice by a server held on the remote's answer.
    if (node.deps.length > 1) {
      const unique = new Set(node.deps)
      if (unique.size < node.deps.length) node.deps = [...unique]
    }
    delete node.sharesOutputs
  }
  for (const node of nodes.values()) refuseSelfClean(node, workspaceRoot)
  detectCycle(nodes, known.packageGraph)
  const exclusive = rules?.exclusiveOutputs !== false
  const locked = rules?.locked === true
  // Under a lock an exclusive graph has no overlap to mark; a non-exclusive
  // one still needs the marks on shared outputs the walk derives.
  if (!locked || !exclusive) detectOutputCollisions(nodes, workspaceRoot, exclusive)
  if (!locked) detectInputOverlaps(nodes, workspaceRoot, known.refusals, known.projects)
}

/**
 * Mark the run's tasks that share outputs with a task outside it (`exclusiveOutputs: false`): run
 * alone, `build` would be saved without what `types` adds. One outside that overlaps one inside is
 * its dependant: an unordered pair is `vx lock`'s refusal.
 */
export function markSharedOutside(
  nodes: Map<string, TaskNode>,
  projects: ReadonlyMap<string, ProjectEntry>,
  workspaceRoot: string,
): void {
  const all = new Map(nodes)
  const outside = new Set<string>()
  for (const [projectName, project] of projects) {
    for (const [taskName, config] of Object.entries(project.config.tasks ?? {})) {
      const id = taskId(projectName, taskName)
      if (nodes.has(id) || config.outputs === undefined) continue
      outside.add(id)
      all.set(id, {
        id,
        projectName,
        projectDir: project.dir,
        taskName,
        config,
        deps: [],
        requested: false,
      })
    }
  }
  if (outside.size === 0) return
  detectOutputCollisions(all, workspaceRoot, false, outside)
}

function shareOutputs(first: TaskNode, after: TaskNode): void {
  markShared(first, first.sharesOutputs ?? 'first')
  markShared(after, 'after')
}

/** What `sharesOutputs` says, with the saving turned off. */
export function markShared(node: TaskNode, as: 'first' | 'after'): void {
  node.sharesOutputs = as
  if (node.config.cache === true) node.config = { ...node.config, cache: false }
}

/**
 * `--exclude-dependencies`: take `dependsOn` edges out of the SCHEDULE, not the
 * graph. `'all'` drops every edge; a name list drops edges to tasks with those
 * names. What the requested tasks still reach stays; the rest leaves `nodes`
 * with its deps intact, and each task that lost an edge is listed in `dropped`.
 * An edge to a task still scheduled is kept.
 *
 * Under `'all'` a group's own edges stay: a group is its members. A name list
 * still drops a group edge it names.
 *
 * Run after the `graph` and `key` stages: a dropped dependency is still KEYED,
 * since a key never depends on the selection (nx#35234).
 */
export function excludeDependencies(
  nodes: Map<string, TaskNode>,
  exclude: 'all' | readonly string[],
): { keyOnly: Map<string, TaskNode>; dropped: Map<string, string[]> } {
  const names = exclude === 'all' ? null : new Set(exclude)
  const keptBy =
    (node: TaskNode) =>
    (dep: string): boolean =>
      names === null ? isGroupTask(node) : !names.has(nodes.get(dep)!.taskName)
  const scheduled = new Set<string>()
  const stack = [...nodes.values()].filter((n) => n.requested).map((n) => n.id)
  while (stack.length > 0) {
    const id = stack.pop()!
    if (scheduled.has(id)) continue
    scheduled.add(id)
    const node = nodes.get(id)!
    const kept = keptBy(node)
    for (const dep of node.deps) if (kept(dep)) stack.push(dep)
  }
  const keyOnly = new Map<string, TaskNode>()
  const dropped = new Map<string, string[]>()
  // The excluded tasks with a scheduled one somewhere below, found once from
  // below: each task that lost an edge walked every excluded task under it.
  const above = new Map<string, string[]>()
  const leads = new Set<string>()
  for (const [id, node] of nodes) {
    if (scheduled.has(id)) continue
    for (const dep of node.deps) {
      if (scheduled.has(dep)) leads.add(id)
      const list = above.get(dep)
      if (list === undefined) above.set(dep, [id])
      else list.push(id)
    }
  }
  for (const id of leads) for (const up of above.get(id) ?? []) leads.add(up)
  for (const [id, node] of nodes) {
    if (!scheduled.has(id)) {
      keyOnly.set(id, node)
      continue
    }
    // An edge to a task this run schedules anyway stays, or the two run
    // unordered.
    const kept = keptBy(node)
    const stays = (d: string): boolean => kept(d) || scheduled.has(d)
    const lost = node.deps.filter((d) => !stays(d))
    if (lost.length === 0) continue
    dropped.set(id, lost)
    node.deps = node.deps.filter(stays)
    // A scheduled task reached through a dropped one still runs first: in `test
    // → gen → build` with `gen` excluded, `test` must still follow `build`.
    const order = new Set<string>()
    const seen = new Set<string>()
    const stack = [...lost]
    while (stack.length > 0) {
      const dep = stack.pop()!
      if (seen.has(dep)) continue
      seen.add(dep)
      if (scheduled.has(dep)) {
        if (!node.deps.includes(dep)) order.add(dep)
        continue
      }
      if (leads.has(dep)) stack.push(...nodes.get(dep)!.deps)
    }
    if (order.size === 0) continue
    node.orderOnly = [...order].sort()
    node.deps = [...node.deps, ...node.orderOnly].sort()
  }
  for (const id of keyOnly.keys()) nodes.delete(id)
  return { keyOnly, dropped }
}

/**
 * True only when two output globs PROVABLY overlap. Conservative, because the
 * caller REFUSES the run and a false positive breaks a working build:
 *
 * - both literal: equal paths;
 * - literal vs glob: does the glob match the literal;
 * - both globs: identical, or one is `P/**` and the other's literal prefix is P
 *   or under it. Anything else passes.
 *
 * A static-prefix comparison is unsound for a refusal: `dist/vx-*` and
 * `dist/other.txt` share `dist` and match disjoint sets.
 *
 * Each side goes through `asTrees` first, the rule `cleanOutputs` deletes by:
 * `./dist/**` is `dist/**`, and `outputs: ['dist']` is everything under `dist`.
 *
 * On the façade so `@vzn/vx-migrate` asks the same question at migration time.
 */
export function outputsOverlap(rawA: string, rawB: string): boolean {
  // Each brace alternative on its own: the checks read a brace as one opaque
  // segment.
  if (!rawA.includes('{') && !rawB.includes('{')) return overlapOne(rawA, rawB)
  const as = braceAlternatives(rawA)
  const bs = braceAlternatives(rawB)
  if (as.length === 1 && bs.length === 1) return overlapOne(rawA, rawB)
  return as.some((a) => bs.some((b) => overlapOne(a, b)))
}

/**
 * Does the clean of output `glob` reach `file`, a path known to be a file?
 * `outputsOverlap` reads a literal as a directory too (a folder output a glob
 * may write in), which a tracked file is not: `**\/*.xml` reaches no
 * `package.json`. On the façade for `@vzn/vx-migrate`'s tracked files.
 */
export function outputCovers(glob: string, file: string): boolean {
  return braceAlternatives(glob).some((g) =>
    asTrees([g]).some((t) => {
      const literal = literalPath(t)
      return literal !== null ? literal === file : taskGlob(t).match(file)
    }),
  )
}

/**
 * The folder every path of `raw` is in, or null where the text cannot tell.
 * Kept: a mapper asks every output against every task's, and reading the two
 * patterns again was all its time at 800 tasks in one project.
 */
const foldersOf = new Map<string, string | null>()
const FOLDERS_KEPT = 20_000

function folderOf(raw: string): string | null {
  let folder = foldersOf.get(raw)
  if (folder === undefined) {
    const prefix = staticPrefix(raw)
    folder = /^[!/]|^\.?$|(^|\/)\.\.(\/|$)/.test(prefix) ? null : prefix
    if (foldersOf.size >= FOLDERS_KEPT) foldersOf.clear()
    foldersOf.set(raw, folder)
  }
  return folder
}

function overlapOne(rawA: string, rawB: string): boolean {
  const fa = folderOf(rawA)
  const fb = folderOf(rawB)
  if (fa !== null && fb !== null && fa !== fb) {
    const [short, long] = fa.length < fb.length ? [fa, fb] : [fb, fa]
    if (long[short.length] !== '/' || !long.startsWith(short)) return false
  }
  // Every reader of a shared preset asks the same pairs of globs.
  let row = overlapMemo.get(rawB)
  let met = row?.get(rawA)
  if (met === undefined) {
    met = overlapPair(rawA, rawB)
    if (overlapsKept++ >= OVERLAPS_KEPT) {
      overlapMemo.clear()
      overlapsKept = 1
      row = undefined
    }
    if (row === undefined) overlapMemo.set(rawB, (row = new Map()))
    row.set(rawA, met)
  }
  return met
}

const OVERLAPS_KEPT = 100_000
const overlapMemo = new Map<string, Map<string, boolean>>()
let overlapsKept = 0

function overlapPair(rawA: string, rawB: string): boolean {
  for (const a of asTrees([rawA])) {
    for (const b of asTrees([rawB])) {
      const la = literalPath(a)
      const lb = literalPath(b)
      if (la !== null && lb !== null) {
        if (la === lb) return true
      } else if (la !== null) {
        if (taskGlob(b).match(la)) return true
      } else if (lb !== null) {
        if (taskGlob(a).match(lb)) return true
      } else if (a === b || covers(a, b) || covers(b, a) || globsMeet(a, b)) return true
    }
  }
  return false
}

/** `staticPrefix` names the project root `.`; a path built under it starts bare. */
const rootless = (prefix: string): string => (prefix === '.' ? '' : prefix)

/**
 * Does `P/**` match every path `glob` can? Yes when `glob`'s literal prefix is
 * P or under it. Undecided, `dist/**` beside `dist/extra/**` let a hit restore
 * a stale copy of the narrow task's files.
 */
const WHOLE_ROOT = new Set(['**', '**/*'])

function covers(tree: string, glob: string): boolean {
  // The root's tree has no directory to name: `**` covers everything under the
  // root.
  if (WHOLE_ROOT.has(normalizeGlob(tree))) {
    const g = normalizeGlob(glob)
    return !g.startsWith('!') && !g.startsWith('/') && !g.split('/').includes('..')
  }
  const dir = wholeSubtreePrefixes([tree])?.[0]
  if (dir === undefined) return false
  const prefix = staticPrefix(glob)
  return prefix === dir || prefix.startsWith(`${dir}/`)
}

/**
 * Refuse a graph where two tasks declare overlapping outputs. vx cleans a
 * task's outputs before it runs and before a restore, so ownership is STRICT:
 * two claims on one path destroy each other's work under a green run. Turbo
 * restores additively and never hits this.
 *
 * `outputs.files` is project-relative, so only one project's tasks collide;
 * `outputs.workspaceFiles` may collide across any two. No key changes.
 */
function detectOutputCollisions(
  nodes: Map<string, TaskNode>,
  workspaceRoot: string | undefined,
  exclusive: boolean,
  outside?: ReadonlySet<string>,
): void {
  // Does `from` reach `to` through deps? Asked only for a colliding pair,
  // memoised per source. With `outside`, a task outside the run reaches every
  // task in it, the only order the lock allows.
  const reachMemo = new Map<string, Set<string>>()
  const reaches = (from: string, to: string): boolean => {
    if (outside !== undefined) return outside.has(from) && !outside.has(to)
    let seen = reachMemo.get(from)
    if (seen === undefined) {
      seen = new Set<string>()
      const stack = [...(nodes.get(from)?.deps ?? [])]
      while (stack.length > 0) {
        const id = stack.pop()!
        if (seen.has(id)) continue
        seen.add(id)
        for (const d of nodes.get(id)?.deps ?? []) if (!seen.has(d)) stack.push(d)
      }
      reachMemo.set(from, seen)
    }
    return seen.has(to)
  }
  // INDEX first, never all-pairs over the graph (quadratic: 1.6 s at 1,000
  // projects × 10 tasks). `files` collide only within a project;
  // `workspaceFiles` across any tasks that declare it. Within a domain each
  // pair set is indexed by path again (`overlapCandidates`), so only pairs that
  // can overlap are compared, in all-pairs order. With `outside`, only pairs of
  // one task in the run and one outside are compared, to mark them: `vx lock`
  // refuses the rest.
  const pair = (a: TaskNode, b: TaskNode, compare: () => void): void => {
    if (outside === undefined) return compare()
    if (outside.has(a.id) === outside.has(b.id)) return
    try {
      compare()
    } catch {
      // A shape the lock refuses: no mark.
    }
  }
  const byProject = new Map<string, TaskNode[]>()
  const wsDeclarers: TaskNode[] = []
  for (const n of nodes.values()) {
    const outs = n.config.outputs
    if ((outs?.files?.length ?? 0) > 0) {
      const bucket = byProject.get(n.projectName)
      if (bucket) bucket.push(n)
      else byProject.set(n.projectName, [n])
    }
    if ((outs?.workspaceFiles?.length ?? 0) > 0) wsDeclarers.push(n)
  }

  // Where outputs MIGHT land: the positive globs. A `!` only narrows, so
  // leaving it out can refuse a pair it separates, never pass one; read as a
  // glob it is `Bun.Glob`'s negation, which overlaps nearly everything.
  const positiveOf = (globs: readonly string[] | undefined): readonly string[] | undefined =>
    globs === undefined ? undefined : splitNegations(globs).positive
  const filesOf = (n: TaskNode): readonly string[] | undefined =>
    positiveOf(n.config.outputs?.files)
  const wsFilesOf = (n: TaskNode): readonly string[] | undefined =>
    positiveOf(n.config.outputs?.workspaceFiles)
  const memo: RewrittenMemo = { rewritten: new Map(), root: workspaceRoot }
  for (const bucket of byProject.values()) {
    // Most projects hold one task with outputs, and a call per project
    // cost the cold build a measured 0.4 ms at 1,000 projects.
    if (bucket.length < 2) continue
    for (const [i, j] of overlapCandidates(bucket, filesOf)) {
      const a = bucket[i]!
      const b = bucket[j]!
      pair(a, b, () => collide(memo, a, b, filesOf(a), filesOf(b), 'files', reaches, exclusive))
    }
  }
  if (wsDeclarers.length >= 2) {
    for (const [i, j] of overlapCandidates(wsDeclarers, wsFilesOf)) {
      const a = wsDeclarers[i]!
      const b = wsDeclarers[j]!
      pair(a, b, () =>
        collide(memo, a, b, wsFilesOf(a), wsFilesOf(b), 'workspaceFiles', reaches, exclusive),
      )
    }
  }
  // A root-anchored output reaching into another project's `files` outputs must
  // be compared with them: each `files` declarer joins the root-anchored domain
  // rebased to the root, and only the mixed pairs are compared.
  if (wsDeclarers.length === 0 || workspaceRoot === undefined) return
  interface Entry {
    node: TaskNode
    globs: readonly string[]
    /** The project's root-relative dir for a rebased `files` entry; undefined for a root-anchored one. */
    rel?: string
  }
  const entries: Entry[] = wsDeclarers.map((node) => ({ node, globs: wsFilesOf(node) ?? [] }))
  for (const bucket of byProject.values()) {
    for (const node of bucket) {
      const rel = relPosix(workspaceRoot, node.projectDir)
      const globs = (filesOf(node) ?? []).map((g) => rootedGlob(rel, g))
      entries.push({ node, globs, rel })
    }
  }
  for (const [i, j] of overlapCandidates(
    entries,
    (e) => e.globs,
    (e) => e.rel !== undefined,
  )) {
    const x = entries[i]!
    const y = entries[j]!
    if (x.node === y.node) continue
    const [ws, files] = x.rel === undefined ? [x, y] : [y, x]
    pair(ws.node, files.node, () =>
      collideAcross(
        memo,
        ws.node,
        ws.globs,
        files.node,
        files.globs,
        files.rel!,
        reaches,
        exclusive,
      ),
    )
  }
}

/**
 * What a task's `!` outputs take back: a glob of the other task's taken back
 * whole is never cleaned or captured by this one.
 */
function takenBackOf(n: TaskNode, field: 'files' | 'workspaceFiles'): string[] {
  return splitNegations(n.config.outputs?.[field] ?? []).negative
}

/**
 * `collide` for a root-anchored output against another project's rebased
 * `files` output. With an edge they share it.
 */
function collideAcross(
  memo: RewrittenMemo,
  ws: TaskNode,
  wsGlobs: readonly string[],
  files: TaskNode,
  rebased: readonly string[],
  rel: string,
  reaches: (from: string, to: string) => boolean,
  exclusive: boolean,
): void {
  if (neverWritesLocally(ws) || neverWritesLocally(files)) return
  const wsBack = takenBackOf(ws, 'workspaceFiles')
  const filesBack = takenBackOf(files, 'files').map((g) => rootedGlob(rel, g))
  // `rel` as the rebased globs spell it.
  const at = taskGlobOf(rel)
  for (const ga of wsGlobs) {
    for (const gb of rebased) {
      if (!outputsOverlap(ga, gb) || outputTakenBack(gb, wsBack) || outputTakenBack(ga, filesBack))
        continue
      const ordered = reaches(files.id, ws.id) || reaches(ws.id, files.id)
      if (ordered && bothRewrite(memo, ws, ga, files, gb)) continue
      const head =
        `${ws.id} declares the output ${JSON.stringify(ga)} in outputs.workspaceFiles, ` +
        `inside ${files.id}'s ${JSON.stringify(gb.slice(at === '' ? 0 : at.length + 1))} in ` +
        `outputs.files — vx cleans a task's declared outputs before it runs and before a ` +
        `cache-hit restore, so whichever of these runs second DELETES the other's output`
      if (exclusive && ordered) {
        throw new UserError(`${head}. ${EXCLUSIVE_OUTPUTS_FIX}`, 'VX_E_OUTPUT_OVERLAP')
      }
      if (reaches(files.id, ws.id)) return shareOutputs(ws, files)
      if (reaches(ws.id, files.id)) return shareOutputs(files, ws)
      throw new UserError(
        `${head} and the run still reports success. Give each task its own output path` +
          (exclusive ? '.' : ', or make one depend on the other.'),
        'VX_E_OUTPUT_OVERLAP',
      )
    }
  }
}

/**
 * Where a glob's literal head ends: every character `Bun.Glob` may read as
 * other than itself (`*?{}`, `\` escapes, a leading `!`). Ending early only
 * widens the candidate set, which a fuzz of millions of pairs confirmed.
 */
const GLOB_HEAD_END = /[*?{}[\]\\!]/

/** `firstSegment`'s answer for a glob that can start anywhere. */
const ANYWHERE = ''

/** Where a glob's first segment ends: a separator, or anything `GLOB_HEAD_END` stops at. */
const FIRST_SEGMENT_END = /[*?{}[\]\\!/]/

const firstSegments = new Map<string, string>()

/**
 * The first path segment every path a glob (or its `asTrees` twin) can match
 * starts with, or `ANYWHERE`: globs with different first segments are disjoint.
 * Memoised by the raw string.
 */
function firstSegment(raw: string): string {
  let seg = firstSegments.get(raw)
  if (seg !== undefined) return seg
  const g = normalizeGlob(raw)
  const cut = g.search(FIRST_SEGMENT_END)
  seg = cut === -1 ? g : g[cut] === '/' ? g.slice(0, cut) : ANYWHERE
  if (seg === '.' || seg === '..') seg = ANYWHERE
  firstSegments.set(raw, seg)
  return seg
}

/**
 * False only when no candidate pair can overlap: every glob starts in a named
 * segment and no two members (on different sides, given `sideOf`) share one.
 * Most per-project buckets look like that, and building their indexes cost tens
 * of ms at 1,090 projects.
 */
function mayOverlap<T>(
  tasks: readonly T[],
  globsOf: (n: T) => readonly string[] | undefined,
  sideOf?: (n: T) => boolean,
): boolean {
  // Per segment: the first member seen (one side) or the sides seen as a mask.
  const seen = new Map<string, number>()
  for (let i = 0; i < tasks.length; i++) {
    const mark = sideOf === undefined ? i : sideOf(tasks[i]!) ? 2 : 1
    for (const g of globsOf(tasks[i]!) ?? []) {
      const seg = firstSegment(g)
      if (seg === ANYWHERE) return true
      const was = seen.get(seg)
      if (was === undefined) seen.set(seg, mark)
      else if (sideOf === undefined) {
        if (was !== i) return true
      } else if ((was | mark) === 3) return true
      else seen.set(seg, was | mark)
    }
  }
  return false
}

/**
 * The pairs `[i, j]` whose declared outputs CAN overlap, ascending: a superset
 * of what `outputsOverlap` accepts, so `collide` decides exactly as over all
 * pairs, in the same order.
 *
 * Two globs meet only when one's literal prefix lies at or under the other's;
 * equal literals meet; a glob matches a literal only under its head's directory
 * (a wildcard in the first segment meets every literal). So a literal meets the
 * globs filed at each of its ancestors.
 *
 * Given `sideOf`, only pairs across sides are wanted (a reader and a writer),
 * and each index is kept per side: readers sharing `src/**` are never paired
 * with each other.
 */
function overlapCandidates<T>(
  tasks: readonly T[],
  globsOf: (n: T) => readonly string[] | undefined,
  sideOf?: (n: T) => boolean,
): Iterable<[number, number]> {
  // Nearly every bucket stops here, so it starts no generator.
  return mayOverlap(tasks, globsOf, sideOf) ? indexedCandidates(tasks, globsOf, sideOf) : []
}

/** `overlapCandidates` past `mayOverlap`. */
function* indexedCandidates<T>(
  tasks: readonly T[],
  globsOf: (n: T) => readonly string[] | undefined,
  sideOf?: (n: T) => boolean,
): Generator<[number, number]> {
  const sides = sideOf === undefined ? 1 : 2
  // The index a member of side `s` looks up: its own side's, or the other's.
  const across = (s: number): number => (sides === 1 ? s : 1 - s)
  const perSide = (): Array<Map<string, number[]>> =>
    Array.from({ length: sides }, () => new Map<string, number[]>())
  const file = (index: Map<string, number[]>, key: string, i: number): void => {
    const list = index.get(key)
    if (list === undefined) index.set(key, [i])
    else list.push(i)
  }
  const fileAncestors = (index: Map<string, number[]>, key: string, i: number): void => {
    for (let sep = key.indexOf('/'); sep !== -1; sep = key.indexOf('/', sep + 1)) {
      file(index, key.slice(0, sep), i)
    }
  }
  // Each relation is filed from both ends, so a member finds every partner by
  // its own lookups and pairs are built one `i` at a time: 20,000 tasks sharing
  // `dist/**` are 200 million pairs, and the caller refuses at the first. Each
  // glob is filed at its prefix and at each ancestor.
  const byPrefix = perSide()
  const overPrefix = perSide()
  // Those of one prefix with what each name starts with: `r/a-*` never meets
  // `r/b-*`, and 2,000 reports in one folder were compared pair by pair.
  const samePrefix = Array.from(
    { length: sides },
    () => new Map<string, { i: number; name: string }[]>(),
  )
  // A literal meets the globs filed at each of its ancestors.
  const globsUnder = perSide()
  const literals = perSide()
  interface Tree {
    /** Its literal prefix, `''` at the root. */
    prefix: string
    /** The directory its literal head names. */
    head: string
    /** What the first name past `head` starts with, `''` when not certain. */
    name: string
  }
  const trees: Tree[][] = []
  const paths: string[][] = []
  const side: number[] = []
  for (let i = 0; i < tasks.length; i++) {
    const s = sideOf?.(tasks[i]!) === true ? 1 : 0
    side.push(s)
    const own: Tree[] = []
    const lits: string[] = []
    // Each brace alternative, as `outputsOverlap` reads them.
    for (const tree of asTrees((globsOf(tasks[i]!) ?? []).flatMap(braceAlternatives))) {
      const lit = literalPath(tree)
      if (lit !== null) {
        lits.push(lit)
        file(literals[s]!, '', i)
        fileAncestors(literals[s]!, lit, i)
        continue
      }
      const prefix = rootless(staticPrefix(tree))
      if (prefix !== '') file(overPrefix[s]!, '', i)
      fileAncestors(overPrefix[s]!, prefix, i)
      const lead = tree.slice(0, tree.search(GLOB_HEAD_END))
      const head = lead.slice(0, Math.max(0, lead.lastIndexOf('/')))
      file(globsUnder[s]!, head, i)
      file(byPrefix[s]!, prefix, i)
      const filed = { i, name: prefix === head ? lead.slice(lead.lastIndexOf('/') + 1) : '' }
      const same = samePrefix[s]!.get(prefix)
      if (same === undefined) samePrefix[s]!.set(prefix, [filed])
      else same.push(filed)
      own.push({ prefix, head, name: filed.name })
    }
    trees.push(own)
    paths.push(lits)
  }
  const n = tasks.length
  // The `i` each partner was last taken for, so one found twice is kept once.
  const takenFor = new Int32Array(n).fill(-1)
  let found: number[] = []
  const take = (i: number, list: readonly number[] | undefined): void => {
    if (list === undefined) return
    for (const j of list) {
      if (j > i && takenFor[j] !== i) {
        takenFor[j] = i
        found.push(j)
      }
    }
  }
  const takeAncestors = (i: number, index: Map<string, number[]>, key: string): void => {
    for (let sep = key.indexOf('/'); sep !== -1; sep = key.indexOf('/', sep + 1)) {
      take(i, index.get(key.slice(0, sep)))
    }
  }
  for (let i = 0; i < n; i++) {
    const o = across(side[i]!)
    for (const { prefix, head, name } of trees[i]!) {
      for (const same of samePrefix[o]!.get(prefix) ?? [])
        if (same.name.startsWith(name) || name.startsWith(same.name)) take(i, [same.i])
      if (prefix !== '') take(i, byPrefix[o]!.get(''))
      takeAncestors(i, byPrefix[o]!, prefix)
      take(i, overPrefix[o]!.get(prefix))
      take(i, literals[o]!.get(head))
    }
    for (const path of paths[i]!) {
      take(i, globsUnder[o]!.get(''))
      takeAncestors(i, globsUnder[o]!, path)
    }
    if (found.length === 0) continue
    const partners = found.sort((x, y) => x - y)
    found = []
    for (const j of partners) yield [i, j]
  }
}

/**
 * A `remote: 'only'` task never materialises its outputs here: no probe,
 * restore, clean or local save. The hazard is local cleaning, so a pair
 * including one cannot exhibit it.
 */
function neverWritesLocally(n: TaskNode): boolean {
  return n.config.exec?.remote === 'only'
}

/**
 * The way out of an edge-ordered overlap. With the rule off the pair runs each
 * time and is never saved: a hatch, not a supported shape.
 */
const EXCLUSIVE_OUTPUTS_FIX =
  'Give each task its own output path, or set run.rules.exclusiveOutputs: false in ' +
  '.vx/workspace.ts to run both each time, never saved.'

function collide(
  memo: RewrittenMemo,
  a: TaskNode,
  b: TaskNode,
  aGlobs: readonly string[] | undefined,
  bGlobs: readonly string[] | undefined,
  field: 'files' | 'workspaceFiles',
  reaches: (from: string, to: string) => boolean,
  exclusive: boolean,
): void {
  if (neverWritesLocally(a) || neverWritesLocally(b)) return
  const aBack = takenBackOf(a, field)
  const bBack = takenBackOf(b, field)
  for (const ga of aGlobs ?? []) {
    for (const gb of bGlobs ?? []) {
      if (!outputsOverlap(ga, gb) || outputTakenBack(gb, aBack) || outputTakenBack(ga, bBack))
        continue
      const [up, down] = reaches(b.id, a.id) ? [a, b] : reaches(a.id, b.id) ? [b, a] : []
      const rooted = (n: TaskNode, g: string): string =>
        field === 'files' && memo.root !== undefined
          ? rootedGlob(relPosix(memo.root, n.projectDir), g)
          : g
      const sources = bothRewrite(memo, a, rooted(a, ga), b, rooted(b, gb))
      if (sources && up !== undefined) continue
      if (sources)
        throw refusal(
          {
            headline: `${a.id} and ${b.id} both rewrite ${ga === gb ? ga : `${ga} / ${gb}`}`,
            why: 'nothing orders the two, so one may write over what the other just wrote',
            fix: 'make one depend on the other',
          },
          {
            code: 'VX_E_OUTPUT_OVERLAP',
            message:
              `${a.id} and ${b.id} both rewrite ${JSON.stringify(ga)}` +
              (ga === gb ? '' : ` / ${JSON.stringify(gb)}`) +
              ` in outputs.${field} and nothing orders the two, so one may write over what the ` +
              `other just wrote. Make one depend on the other.`,
          },
        )
      const head =
        `${a.id} and ${b.id} both declare the output ${JSON.stringify(ga)}` +
        (ga === gb ? '' : ` / ${JSON.stringify(gb)}`) +
        ` in outputs.${field} — vx cleans a task's declared outputs before it runs and ` +
        `before a cache-hit restore, so whichever of these runs second DELETES the other's ` +
        `output`
      // An overlap WITH an edge is allowed when `exclusiveOutputs` is off, and
      // marked on both. Without an edge the order is free, and the refusal stands.
      // One task may take the other's back. `dist` beside
      // `d*/y.js` is the common case since a literal reads as a folder. The
      // wider takes back the narrower: `!gen/**` on a task writing only
      // `gen/a/**` took back all it writes; so would one of a list.
      // One tree spelled twice (`dist/a` and `dist/a/**`) has no take-back.
      const aInB = outputTakenBack(ga, [gb])
      const bInA = outputTakenBack(gb, [ga])
      const takes = (n: TaskNode, glob: string): string | undefined => {
        const own = field === 'files' ? n.config.outputs?.files : n.config.outputs?.workspaceFiles
        return splitNegations(own ?? []).positive.some((o) => outputTakenBack(o, [glob]))
          ? undefined
          : `, or add ${JSON.stringify(`!${glob}`)} to ${n.id}'s outputs.${field}`
      }
      const back =
        ga === gb || (aInB && bInA)
          ? ''
          : ((aInB || namesFile(ga)
              ? (takes(b, ga) ?? takes(a, gb))
              : (takes(a, gb) ?? takes(b, ga))) ?? '')
      const folder = [
        [ga, gb],
        [gb, ga],
      ].find(([one, wide]) => namesFile(one!) && !outputCovers(wide!, one!))
      const parts = {
        headline: `${a.id} and ${b.id} both write ${ga === gb ? ga : `${ga} / ${gb}`}`,
        ...(field === 'files' ? {} : { what: ['in outputs.workspaceFiles'] }),
        why:
          (folder === undefined ? '' : `${folder[0]} may be a folder ${folder[1]} writes in: `) +
          "vx clears a task's outputs before it runs, so one deletes the other's",
      }
      if (up !== undefined && exclusive)
        throw refusal(
          {
            ...parts,
            fix: `give each task its own output path${back}, or set run.rules.exclusiveOutputs: false in .vx/workspace.ts`,
          },
          { code: 'VX_E_OUTPUT_OVERLAP', message: `${head}. ${EXCLUSIVE_OUTPUTS_FIX}` },
        )
      if (up !== undefined && down !== undefined) return shareOutputs(up, down)
      throw refusal(
        { ...parts, fix: `give each task its own output path${back}` },
        {
          code: 'VX_E_OUTPUT_OVERLAP',
          message: `${head} and the run still reports success. Give each task its own output path${back}.`,
        },
      )
    }
  }
}

/**
 * Does `negatives` take back every path `output` can select? Each `asTrees`
 * form must be a negative's form, sit inside a negative subtree, or as a
 * literal be matched by one. A partial take-back answers false. On the
 * façade since 2026-12-05.
 */
export function outputTakenBack(output: string, negatives: readonly string[]): boolean {
  if (negatives.length === 0) return false
  const neg = takers(negatives)
  const taken = (t: string): boolean =>
    neg.forms.has(t) ||
    (neg.root && covers('**', t)) ||
    underOne(neg.dirs, staticPrefix(t)) ||
    neg.wild.some((n) =>
      isLiteralPattern(t)
        ? // `!**/gen/**` takes back the folder `src/gen` as `!src/gen/**` does.
          taskGlob(n).match(t) || (n.endsWith('/**') && within(n, `${t}/**`))
        : within(n, t),
    )
  return braceAlternatives(output).every((alt) => {
    const trees = asTrees([alt])
    // `!src/*.gen.ts` over `src/a.gen.ts` means the file.
    if (namesFile(trees[0]!)) return taken(trees[0]!)
    return trees.every(taken)
  })
}

/** Whether a literal's name ends as a file's does: `a.gen.ts`, not `dist`, `.next` or `v1.2`. */
function namesFile(glob: string): boolean {
  return /[^/]\.[a-z][\w-]*$/i.test(glob) && isLiteralPattern(glob)
}

/**
 * Whether `glob` names files under the literal `dir` as a folder: `build/A.app/**`
 * does, and a `*` for the folder's own name when `/**` ends it; `*.ts` in some folder says nothing.
 */
function readsUnder(glob: string, dir: string): boolean {
  if (glob.startsWith(`${dir}/`)) return true
  const at = glob.endsWith('/**') ? glob.slice(0, -3) : ''
  return at !== '' && at.split('/').length === dir.split('/').length && within(at, dir)
}

/** Whether `wide` selects all `narrow` can, segment by segment: a `**` spans any, `*` one, any other only itself. */
function within(wide: string, narrow: string): boolean {
  const a = wide.split('/')
  const b = narrow.split('/')
  const at = (i: number, j: number): boolean => {
    if (i === a.length) return j === b.length
    if (a[i] === '**') {
      if (i === a.length - 1) return j < b.length
      return at(i + 1, j) || (j < b.length && at(i, j + 1))
    }
    if (j === b.length || b[j] === '**') return false
    return (
      (a[i] === '*' ||
        a[i] === b[j] ||
        (isLiteralPattern(b[j]!) && taskGlob(a[i]!).match(b[j]!))) &&
      at(i + 1, j + 1)
    )
  }
  return at(0, 0)
}

interface Takers {
  size: number
  forms: ReadonlySet<string>
  /** One takes back the whole root. */
  root: boolean
  /** The directories the others take back whole. */
  dirs: ReadonlySet<string>
  /** Those with a wildcard before their end: each is matched. */
  wild: readonly string[]
}

/** A list is asked about every output of its project: its patterns are read once. */
const takersOf = new WeakMap<readonly string[], Takers>()

function takers(negatives: readonly string[]): Takers {
  const had = takersOf.get(negatives)
  if (had !== undefined && had.size === negatives.length) return had
  const trees = asTrees(negatives)
  const whole = trees.filter((n) => !WHOLE_ROOT.has(normalizeGlob(n)))
  const made: Takers = {
    size: negatives.length,
    forms: new Set(trees),
    root: whole.length < trees.length,
    dirs: new Set(whole.flatMap((n) => wholeSubtreePrefixes([n])?.[0] ?? [])),
    wild: whole.filter((n) => !isLiteralPattern(n) && wholeSubtreePrefixes([n]) === null),
  }
  takersOf.set(negatives, made)
  return made
}

/** Is `p`, or a directory above it, in `dirs`? */
function underOne(dirs: ReadonlySet<string>, p: string): boolean {
  if (dirs.size === 0) return false
  for (let at = p; ; at = at.slice(0, at.lastIndexOf('/'))) {
    if (dirs.has(at)) return true
    if (!at.includes('/')) return false
  }
}

/**
 * Whether what `node` declares as both input and output is a source it rewrites
 * in place (a formatter): `outputs.clean: false`, so no run clears it, and no
 * cache, whose hit would put back a folder without a file added since (such a
 * file is under its own outputs, so git alone tells whether its key names it).
 */
function rewritesSources(node: TaskNode): boolean {
  return node.config.outputs?.clean === false && node.config.cache !== true
}

/** Whether `output`, root-relative, is such a source of `writer`: its own inputs name it whole. */
function isRewrittenSource(memo: RewrittenMemo, writer: TaskNode, output: string): boolean {
  if (!rewritesSources(writer) || writer.config.inputs === undefined) return false
  let named = memo.rewritten.get(writer)
  if (named === undefined) {
    const { files, workspaceFiles } = writer.config.inputs
    const rel = memo.root === undefined ? '' : relPosix(memo.root, writer.projectDir)
    const rooted = [...files.map((g) => rootedGlob(rel, g)), ...(workspaceFiles ?? [])]
    // `a/**/*` names all that `a/**` does; only the second reads as a folder taken whole.
    named = splitNegations(rooted.map((g) => g.replace(/\/\*\*\/\*$/, '/**')))
    memo.rewritten.set(writer, named)
  }
  return outputTakenBack(output, named.positive) && !outputTakenBack(output, named.negative)
}

/** Whether both outputs are sources their tasks rewrite, which vx clears for neither: one after the other (`format`, then `lint --fix`) they share them. */
function bothRewrite(
  memo: RewrittenMemo,
  a: TaskNode,
  ga: string,
  b: TaskNode,
  gb: string,
): boolean {
  return (
    isRewrittenSource(memo, a, ga) &&
    isRewrittenSource(memo, b, gb) &&
    // A retry clears what git ignores.
    (memo.root === undefined ||
      !checkIgnoreSync(
        memo.root,
        [ga, gb].map((g) => `${rootless(staticPrefix(g)) || '.'}/`),
      )?.size)
  )
}

/**
 * A task whose input entry its own outputs take back whole would clean its own
 * sources (a formatter declaring `src/**` as both deleted every committed file
 * under it). Refused, but for `rewritesSources`. Compared across fields too, `files` rebased to the
 * root.
 */
function refuseSelfClean(node: TaskNode, workspaceRoot: string | undefined): void {
  const outputs = node.config.outputs
  const inputs = node.config.inputs
  if (outputs === undefined || inputs === undefined || rewritesSources(node)) return
  selfClean(node, 'files', inputs.files, outputs.files)
  selfClean(node, 'workspaceFiles', inputs.workspaceFiles, outputs.workspaceFiles)
  const wsOut = (outputs.workspaceFiles?.length ?? 0) > 0
  const wsIn = (inputs.workspaceFiles?.length ?? 0) > 0
  if (workspaceRoot === undefined || (!wsOut && !wsIn)) return
  const rel = relPosix(workspaceRoot, node.projectDir)
  const rebased = (globs: readonly string[] | undefined) => globs?.map((g) => rootedGlob(rel, g))
  if (wsOut) selfClean(node, 'files', rebased(inputs.files), outputs.workspaceFiles, inputs.files)
  if (wsIn) selfClean(node, 'workspaceFiles', inputs.workspaceFiles, rebased(outputs.files))
}

/** Throws when an output in `out` takes back an entry of `ins` whole. `said` is `ins` as declared. */
function selfClean(
  node: TaskNode,
  field: 'files' | 'workspaceFiles',
  ins: readonly string[] | undefined,
  out: readonly string[] | undefined,
  said: readonly string[] | undefined = ins,
): void {
  if (!coversAny(ins, out)) return
  const inputs = splitNegations(ins ?? [])
  const declared = said === ins ? inputs : splitNegations(said ?? [])
  const taken = splitNegations(out ?? [])
  const outputs = taken.positive
  if (outputs.length === 0) return
  const roots = outputs.map((g) => rootless(staticPrefix(g)))
  for (const [i, gi] of inputs.positive.entries()) {
    // Only an output rooted at or above the input's prefix can cover it;
    // the prefix test keeps the glob matchers off the common disjoint pair.
    // Each brace alternative's own prefix: `{src,lib}/**` as one glob had
    // none, and no output counted as near it.
    const pis = asTrees([gi]).map((alt) => rootless(staticPrefix(alt)))
    const near = outputs.filter((_, k) => {
      const r = roots[k]!
      return r === '' || pis.some((pi) => pi === r || pi.startsWith(`${r}/`))
    })
    // Taken back by the task's own `!` inputs, or by an output `!` (no
    // output, so never cleaned), the entry reads what it says.
    if (near.length === 0 || outputTakenBack(gi, inputs.negative)) continue
    if (outputTakenBack(gi, taken.negative)) continue
    if (!outputTakenBack(gi, near)) continue
    throw new UserError(
      `${node.id}: every file ${JSON.stringify(declared.positive[i])} in inputs.${field} selects ` +
        `is also its own output — vx removes a task's outputs before it runs, so the task would ` +
        `delete its own sources. A task that rewrites files in place (a formatter) sets ` +
        `outputs.clean: false and is not cached.`,
      'VX_E_INPUT_IS_OUTPUT',
    )
  }
}

/**
 * False only when no positive output can cover a positive input: each starts in
 * a named first segment and none is shared.
 */
function coversAny(
  inputs: readonly string[] | undefined,
  outputs: readonly string[] | undefined,
): boolean {
  if (inputs === undefined || outputs === undefined) return false
  let anyOutput = false
  for (const go of outputs) {
    if (go.startsWith('!')) continue
    anyOutput = true
    if (firstSegment(go) === ANYWHERE) return true
  }
  if (!anyOutput) return false
  for (const gi of inputs) {
    if (gi.startsWith('!')) continue
    const seg = firstSegment(gi)
    if (seg === ANYWHERE) return true
    for (const go of outputs) if (!go.startsWith('!') && firstSegment(go) === seg) return true
  }
  return false
}

/** A glob list's positive entries: the list itself when it takes nothing back. */
function positives(globs: readonly string[] | undefined): readonly string[] {
  if (globs === undefined) return []
  for (const g of globs) if (g.startsWith('!')) return splitNegations(globs).positive
  return globs
}

/** One task's inputs (`reads`) or outputs in one namespace, for `detectInputOverlaps`. */
interface Side {
  node: TaskNode
  /** Every task that reads these `globs` and takes back the same: a shared list is matched once. */
  readers?: TaskNode[]
  globs: readonly string[]
  /** A writer's `!` entries, as `globs` are spelled: what they take whole is no output of its. */
  back?: readonly string[]
  reads: boolean
  /** The project's root-relative dir for rebased `files` globs. */
  rel?: string
  /** `rel` as the rebased globs spell it (`taskGlobOf`). */
  at?: string
  /** The root-relative dir project-relative `globs` sit in, for git, as a glob spells it. */
  anchor?: string | undefined
}

/**
 * Refuse a task whose input globs can match another task's declared outputs (no
 * opt-out): such a key reads bytes a producer writes this run, unknown until it
 * ran. Refused, every key can be derived before anything runs. A dependency's
 * key already cascades through `dependsOn`; the exception is `refuseOverlaps`'s
 * unfolded dependency.
 *
 * Proven overlaps only (`outputsOverlap`). Same scope as
 * `detectOutputCollisions`: `files` against same-project outputs, root-anchored
 * inputs against every `workspaceFiles` output and, with the root known,
 * rebased `files` outputs, and rebased `files` inputs against `workspaceFiles`
 * outputs. A task's own outputs and outputs taken back whole by the reader's
 * `!` are no overlap. A no-op task runs nothing and is exempt.
 */
function detectInputOverlaps(
  nodes: Map<string, TaskNode>,
  workspaceRoot?: string,
  refusals?: UserError[],
  projects: Iterable<{ readonly dir: string }> = [],
): void {
  const byProject = new Map<string, Side[]>()
  const rooted: Side[] = []
  const wsWriters: Side[] = []
  const filesReaders: TaskNode[] = []
  const filesWriters: TaskNode[] = []
  let projectReaders = false
  let rootReaders = false
  const memo: TakeBackMemo = {
    byTask: new Map(),
    byList: new Map(),
    files: new Map(),
    rewritten: new Map(),
    root: workspaceRoot,
    projects,
  }
  const byList = new Map<string, Side>()
  const found: Found = new Map()
  const bucket = (name: string): Side[] => {
    let list = byProject.get(name)
    if (list === undefined) byProject.set(name, (list = []))
    return list
  }
  for (const n of nodes.values()) {
    const declaredOutputs = n.config.outputs
    const inputs = n.config.inputs
    const outFiles = positives(declaredOutputs?.files ?? [])
    const outWs = positives(declaredOutputs?.workspaceFiles ?? [])
    if (outFiles.length > 0) {
      const anchor =
        workspaceRoot === undefined ? undefined : taskGlobOf(relPosix(workspaceRoot, n.projectDir))
      bucket(n.projectName).push({
        node: n,
        globs: outFiles,
        back: splitNegations(declaredOutputs!.files ?? []).negative,
        reads: false,
        anchor,
      })
      filesWriters.push(n)
    }
    if (outWs.length > 0) {
      const back = splitNegations(declaredOutputs!.workspaceFiles ?? []).negative
      const side = { node: n, globs: outWs, back, reads: false }
      rooted.push(side)
      wsWriters.push(side)
    }
    if (inputs === undefined || isGroupTask(n)) continue
    const inFiles = positives(inputs.files)
    const inWs = positives(inputs.workspaceFiles ?? [])
    if (inFiles.length > 0) {
      const anchor =
        workspaceRoot === undefined ? undefined : taskGlobOf(relPosix(workspaceRoot, n.projectDir))
      bucket(n.projectName).push({ node: n, globs: inFiles, reads: true, anchor })
      filesReaders.push(n)
      projectReaders = true
    }
    if (inWs.length > 0) {
      const list = inputs.workspaceFiles!.join('\0')
      const same = byList.get(list)
      if (same !== undefined) {
        same.readers!.push(n)
        continue
      }
      const side = { node: n, readers: [n], globs: inWs, reads: true }
      byList.set(list, side)
      rooted.push(side)
      rootReaders = true
    }
  }
  if (projectReaders) {
    for (const sides of byProject.values()) {
      if (sides.length < 2) continue
      for (const [i, j] of overlapCandidates(
        sides,
        (s) => s.globs,
        (s) => s.reads,
      )) {
        readsOutputs(memo, found, sides[i]!, sides[j]!, 'files')
      }
    }
  }
  if (projectReaders && wsWriters.length > 0 && workspaceRoot !== undefined) {
    const sides = [...wsWriters]
    for (const node of filesReaders) {
      const rel = relPosix(workspaceRoot, node.projectDir)
      const globs = positives(node.config.inputs!.files).map((g) => rootedGlob(rel, g))
      sides.push({ node, globs, reads: true, rel, at: taskGlobOf(rel) })
    }
    for (const [i, j] of overlapCandidates(
      sides,
      (s) => s.globs,
      (s) => s.reads,
    )) {
      readsOutputs(memo, found, sides[i]!, sides[j]!, 'files')
    }
  }
  if (rootReaders) readsRootedOutputs(memo, found, rooted, filesWriters, workspaceRoot)
  refuseOverlaps(found, nodes, workspaceRoot, refusals)
}

function readsRootedOutputs(
  memo: TakeBackMemo,
  found: Found,
  rooted: Side[],
  filesWriters: readonly TaskNode[],
  workspaceRoot: string | undefined,
): void {
  if (workspaceRoot !== undefined) {
    for (const node of filesWriters) {
      const rel = relPosix(workspaceRoot, node.projectDir)
      const globs = positives(node.config.outputs!.files).map((g) => rootedGlob(rel, g))
      const back = splitNegations(node.config.outputs!.files).negative.map((g) =>
        rootedGlob(rel, g),
      )
      rooted.push({ node, globs, back, reads: false, rel, at: taskGlobOf(rel) })
    }
  }
  for (const [i, j] of overlapCandidates(
    rooted,
    (s) => s.globs,
    (s) => s.reads,
  )) {
    readsOutputs(memo, found, rooted[i]!, rooted[j]!, 'workspaceFiles')
  }
}

/** The readers of another task's output through one glob list: where its globs reach it, root-relative. */
interface Overlap {
  readers: readonly TaskNode[]
  /** The reader's input field: each is judged alone, as one may name an ignored output the other does not. */
  field: 'files' | 'workspaceFiles'
  writer: TaskNode
  /** A source the writer rewrites (`isRewrittenSource`). */
  source: boolean
  /** The fixed prefix of each of the reader's globs, per brace alternative, that meets the output. */
  prefixes: string[]
  /**
   * Each of the reader's globs that reaches it, with its fixed prefix (one in an
   * ignored path is walked, so keys what it matches) and the output's
   * alternatives it covers whole.
   */
  reach: { glob: string; prefix: string; covers: string[] }[]
  /** The output's brace alternatives, each to be covered by a keying glob. */
  parts: string[]
  /** Whether what `reader` alone takes back (its own outputs) covers the output. */
  back: (reader: TaskNode) => boolean
  /** How a reader's list leaves the output out; undefined where no entry says it. */
  without: Without | undefined
  /**
   * `left`: what the reader's key would do with the writer left out of it (hash
   * the bytes), or only folded. `waits`: the writer runs after the reader.
   * `through`: the dependency that brings the writer's key into the reader's.
   */
  refuse: (
    reader: TaskNode,
    left: 'keyed' | 'folded' | 'neither',
    waits: boolean,
    through: TaskNode | undefined,
  ) => UserError
  /** The refusal when the reader depends on the writer unfolded, yet `glob` keys none of the output. */
  unkeyed: (reader: TaskNode, glob: string, unknown: boolean, fold: string) => UserError
  /** The error for a reader that leaves out of its key a writer whose files stay on another machine. */
  remote: (reader: TaskNode, fold: string) => UserError
}

/** The entries of an input list to drop, as it spells them, and the one to add. */
interface Without {
  readonly drop: readonly string[]
  readonly add?: string
}

/** Each overlapped output, root-relative, and what reads it, by glob list and field. */
type Found = Map<string, Map<string, Overlap>>

/** Whether a path is a file, or undefined where nothing is there. */
function isFile(p: string): boolean | undefined {
  try {
    return statOrAbsent(p)?.isFile()
  } catch {
    return false
  }
}

/**
 * Which overlaps stand. A reader may read outputs of a task in its `dependsOn`
 * closure its key does not fold: its key waits and hashes the bytes, unless git
 * ignores the output whole and none of the reader's globs names the ignored
 * path, so its key hashes none of them (refused in turn). Otherwise
 * an output git ignores whole is no overlap, unless the reader's glob starts in
 * an ignored path (`dist/**`): naming it is asking for it. Git is asked once
 * for everything; what it cannot speak for is refused. A run's stability gate
 * asks again.
 */
function refuseOverlaps(
  found: Found,
  nodes: ReadonlyMap<string, TaskNode>,
  workspaceRoot: string | undefined,
  refusals: UserError[] | undefined,
): void {
  if (found.size === 0) return
  const refuse = (err: UserError): void => {
    if (refusals === undefined) throw err
    refusals.push(err)
  }
  const { dependsOn, folds, leftOut, leaving } = dependencyReads(nodes)
  // Reads of an unfolded dependency's output: they stand only where the
  // reader's glob keys the bytes, which it does not for an output git
  // ignores unless the glob names the ignored path. Found from what each reader
  // leaves out, usually nothing: every reader against every output was N².
  const decoupled = new Map<Overlap, Set<TaskNode>>()
  const decouple = (o: Overlap, reader: TaskNode): void => {
    const list = decoupled.get(o)
    if (list === undefined) decoupled.set(o, new Set([reader]))
    else list.add(reader)
  }
  // A few reads a task are asked pair by pair: all that lies below each reader
  // was 7 of 11 s for 6,000 packages reading their dependencies' `dist`.
  let pairs = 0
  for (const by of found.values()) for (const o of by.values()) pairs += o.readers.length
  const few = pairs <= 8 * nodes.size
  if (few && leaving.size > 0)
    for (const by of found.values())
      for (const o of by.values())
        for (const reader of o.readers)
          if (
            leaving.has(reader.id) &&
            reader.config.inputs !== undefined &&
            !o.back(reader) &&
            dependsOn(reader, o.writer) &&
            !folds(reader, o.writer)
          )
            decouple(o, reader)
  const byWriter = new Map<string, Overlap[]>()
  if (!few && leaving.size > 0)
    for (const by of found.values())
      for (const o of by.values()) {
        const list = byWriter.get(o.writer.id)
        if (list === undefined) byWriter.set(o.writer.id, [o])
        else list.push(o)
      }
  const readersOf = new Map<Overlap['readers'], ReadonlySet<TaskNode>>()
  const reads = (o: Overlap, reader: TaskNode): boolean => {
    if (o.readers.length === 1) return o.readers[0] === reader
    let set = readersOf.get(o.readers)
    if (set === undefined) readersOf.set(o.readers, (set = new Set(o.readers)))
    return set.has(reader)
  }
  for (const id of few ? [] : leaving) {
    const reader = nodes.get(id)!
    if (reader.config.inputs === undefined) continue
    for (const w of leftOut(reader))
      for (const o of byWriter.get(w) ?? []) {
        if (!reads(o, reader) || o.back(reader)) continue
        decouple(o, reader)
      }
  }
  const settle = (o: Overlap, reader: TaskNode, left: 'keyed' | 'folded' | 'neither'): void => {
    if (o.without !== undefined && folds(reader, o.writer))
      return leaveOut(reader, o.field, o.without)
    refuse(
      o.refuse(reader, left, dependsOn(o.writer, reader), through(folds, reader, o.writer, nodes)),
    )
  }
  /** The readers whose key folds the writer, or that do not depend on it. */
  const leftOf = function* (o: Overlap): Generator<TaskNode> {
    const out = decoupled.get(o)
    for (const reader of o.readers)
      if (reader !== o.writer && out?.has(reader) !== true && !o.back(reader)) yield reader
  }
  if (workspaceRoot === undefined) {
    for (const by of found.values())
      for (const o of by.values())
        for (const reader of leftOf(o))
          if (!o.source || folds(o.writer, reader)) settle(o, reader, 'keyed')
    return
  }
  const asks = [...found.keys()].flatMap((g) => ignoreProbes(g) ?? [])
  const prefixes = new Set<string>()
  for (const [g, by] of found) {
    let wild = false
    for (const o of by.values()) {
      for (const p of o.prefixes) if (p !== '') prefixes.add(p).add(`${p}/`)
      wild ||= o.reach.some((r) => wildFolder(r.glob))
    }
    // The output's own folders: `packages/*/dist/**` spells an ignored one too.
    if (wild) for (const d of literalFolders(g)) prefixes.add(d).add(`${d}/`)
  }
  const ignored = checkIgnoreSync(workspaceRoot, [...probePaths(asks, workspaceRoot), ...prefixes])
  let listed: string[] | null | undefined
  const pass = wholeIgnored(
    new Set(found.keys()),
    ignored,
    (g) => {
      listed ??= listedSync(workspaceRoot, [
        ...new Set(asks.flatMap((a) => (a.deep ? [a.dir] : []))),
      ])
      return listed === null || listed.some((f) => taskGlob(g).match(f))
    },
    workspaceRoot,
  )
  const named = (p: string): boolean =>
    p !== '' && ignored !== null && (ignored.has(p) || ignored.has(`${p}/`))
  // The glob of a reader that leaves the writer out of its key, yet keys
  // nothing it writes. Not ignored whole: the key waits and hashes the bytes. A
  // wildcard folder (`d*/o`) may be an ignored `dist` git was not asked about,
  // and a glob keys no ignored file: held as ignored. Without git nothing is.
  const blindOf = (g: string, o: Overlap): string | undefined => {
    if (!pass.has(g) && (ignored === null || !wildFolder(g))) return undefined
    // A glob in an ignored path keys what it matches; one that is not keys
    // none of it, unless a keying glob covers the whole output.
    const blind = o.reach.find((r) => !named(r.prefix))
    const keyed = (part: string): boolean =>
      o.reach.some((r) => named(r.prefix) && r.covers.includes(part))
    return blind === undefined || o.parts.every(keyed) ? undefined : blind.glob
  }
  for (const [g, by] of found) {
    // A literal folder after a wildcard (`packages/*/dist/**`) asks for an ignored
    // output by name as `packages/a/dist/**` does; `**/*` only happens on it.
    const hidden = literalFolders(g)
      .filter(named)
      .map((d) => d.slice(d.lastIndexOf('/') + 1))
    for (const o of by.values()) {
      // The reader's key holds a source's bytes, taken once its dependencies
      // ran, and a write while it runs fails it. None of an ignored file's. Nor
      // where the writer's key folds the reader (an end-to-end test after a
      // `build` that reads `**/*`): it then ran over what it changed below it.
      const source = o.source && !pass.has(g)
      const reached = !pass.has(g) || o.prefixes.some(named)
      const spelled =
        hidden.length > 0 &&
        o.reach.some((r) => afterWildcard(r.glob).some((seg) => hidden.includes(seg)))
      if (!reached && !spelled) continue
      // What leaving the writer out of the key, or folding it, would do.
      // Nor may its key hash the bytes of one whose files never come here.
      const left = neverWritesLocally(o.writer)
        ? 'neither'
        : blindOf(g, o) === undefined
          ? 'keyed'
          : pass.has(g)
            ? 'folded'
            : 'neither'
      for (const reader of leftOf(o)) {
        if (source && !folds(o.writer, reader)) continue
        // A reader whose key folds the writer needs none of its bytes: they come in through it.
        if (reached || !dependsOn(reader, o.writer)) settle(o, reader, left)
      }
    }
  }
  for (const [g, by] of found)
    for (const o of by.values()) {
      const readers = decoupled.get(o)
      if (readers === undefined || (o.source && !pass.has(g))) continue
      // Listed here, where the writer's files never are, its key named none of
      // them and never moved: the first result was a hit whatever they became.
      if (neverWritesLocally(o.writer)) {
        for (const reader of readers)
          refuse(o.remote(reader, foldWay(folds, reader, o.writer, nodes)))
        continue
      }
      const blind = blindOf(g, o)
      if (blind === undefined) continue
      for (const reader of readers)
        refuse(o.unkeyed(reader, blind, !pass.has(g), foldWay(folds, reader, o.writer, nodes)))
    }
}

/** Takes another task's output out of `reader`'s own list: its key has it from that task. */
function leaveOut(reader: TaskNode, field: Overlap['field'], { drop, add }: Without): void {
  const inputs = reader.config.inputs!
  const list = (inputs[field] ?? []).filter((g) => !drop.includes(g))
  if (add !== undefined && !list.includes(add)) list.push(add)
  // What is left only takes back: it names nothing.
  const names = list.some((g) => !g.startsWith('!'))
  reader.config = { ...reader.config, inputs: { ...inputs, [field]: names ? list : [] } }
}

/** The folders an output's literal start names, outermost first: `a`, `a/dist` of `a/dist/**`. */
function literalFolders(glob: string): string[] {
  const out: string[] = []
  for (const a of alternativesOf(glob)) {
    let at = ''
    for (const seg of a.split('/').slice(0, -1)) {
      const lit = literalPath(seg)
      if (lit === null) break
      at = at === '' ? lit : `${at}/${lit}`
      out.push(at)
    }
  }
  return out
}

/** The literal segments a glob spells below its first wildcard. */
function afterWildcard(glob: string): string[] {
  return alternativesOf(glob).flatMap((a) => {
    const segs = a.split('/').map((seg) => literalPath(seg))
    const first = segs.indexOf(null)
    return first === -1 ? [] : segs.slice(first).filter((seg) => seg !== null)
  })
}

/**
 * Whether git's answer about `glob` may miss an ignored folder: a wildcard
 * folder above its last segment (`d*\/o` over an ignored `dist`), asked of
 * only the literal folder above it. `**` is asked deep; an escaped segment
 * is literal.
 */
function wildFolder(glob: string): boolean {
  return alternativesOf(glob).some((a) =>
    a
      .split('/')
      .slice(0, -1)
      .some((seg) => seg !== '**' && literalPath(seg) === null),
  )
}

/**
 * The tasks with a dependency somewhere below them that a key on the way leaves
 * out: only they can depend on a task their own key does not fold.
 */
export function leavingTasks(
  nodes: ReadonlyMap<string, TaskNode>,
  folded: (id: string) => readonly string[],
): Set<string> {
  const leaving = new Set<string>()
  const above = new Map<string, string[]>()
  for (const n of nodes.values()) {
    const ups = new Set(folded(n.id))
    for (const d of n.deps) {
      if (!ups.has(d)) leaving.add(n.id)
      const list = above.get(d)
      if (list === undefined) above.set(d, [n.id])
      else list.push(n.id)
    }
  }
  for (const id of leaving) for (const up of above.get(id) ?? []) leaving.add(up)
  return leaving
}

/** Entries of kept closures: a reader's whole closure, one for each, was 3.9 GB at 9,600 packages. */
const CLOSURES_KEPT = 1_000_000

/** Whether one task reaches another along `next`, itself left out. */
function reachability(
  nodes: ReadonlyMap<string, TaskNode>,
  next: (id: string) => readonly string[],
): { reaches: (from: string, to: string) => boolean; closure: (from: string) => Set<string> } {
  const kept = new Map<string, Set<string>>()
  let size = 0
  const asked = new Map<string, number>()
  /** Nearest first, stopped at `to`, which is usually a direct dependency. */
  const walk = (from: string, to?: string): Set<string> => {
    const seen = new Set<string>()
    const queue = [from]
    for (let i = 0; i < queue.length; i++)
      for (const d of next(queue[i]!)) {
        if (seen.has(d) || !nodes.has(d)) continue
        seen.add(d)
        if (d === to) return seen
        queue.push(d)
      }
    return seen
  }
  const closure = (from: string): Set<string> => {
    let out = kept.get(from)
    if (out === undefined) {
      out = walk(from)
      if ((size += out.size) > CLOSURES_KEPT) {
        kept.clear()
        size = out.size
      }
      kept.set(from, out)
    }
    return out
  }
  return {
    closure,
    reaches: (from, to) => {
      // Kept short: a task over every package has them all as its next.
      const near = next(from)
      if (near.length <= 64 && nodes.has(to) && near.includes(to)) return true
      const times = asked.get(from) ?? 0
      asked.set(from, times + 1)
      // One task that reads every package's output asks once for each.
      return (times < 2 ? walk(from, to) : closure(from)).has(to)
    },
  }
}

interface DependencyReads {
  /** The writer is in the reader's `dependsOn` closure. */
  dependsOn: (reader: TaskNode, writer: TaskNode) => boolean
  /** The reader's key folds the writer's. */
  folds: (reader: TaskNode, writer: TaskNode) => boolean
  /** The tasks below the reader its key does not fold. */
  leftOut: (reader: TaskNode) => string[]
  /** `leavingTasks`: every other task's `leftOut` is empty. */
  leaving: ReadonlySet<string>
}

function dependencyReads(nodes: ReadonlyMap<string, TaskNode>): DependencyReads {
  const folded = new Map<string, readonly string[]>()
  const foldedOf = (id: string): readonly string[] => {
    let ups = folded.get(id)
    if (ups === undefined)
      folded.set(id, (ups = foldedDeps(nodes.get(id)!, (d) => nodes.get(d)!).map((c) => c.node.id)))
    return ups
  }
  const all = reachability(nodes, (id) => nodes.get(id)!.deps)
  const keyed = reachability(nodes, foldedOf)
  return {
    dependsOn: (reader, writer) => all.reaches(reader.id, writer.id),
    folds: (reader, writer) => keyed.reaches(reader.id, writer.id),
    leftOut: (reader) => {
      const seen = keyed.closure(reader.id)
      return [...all.closure(reader.id)].filter((id) => !seen.has(id))
    },
    leaving: leavingTasks(nodes, foldedOf),
  }
}

/** The dependency other than the writer itself that brings the writer's key into the reader's. */
function through(
  folds: DependencyReads['folds'],
  reader: TaskNode,
  writer: TaskNode,
  nodes: ReadonlyMap<string, TaskNode>,
): TaskNode | undefined {
  if (!folds(reader, writer)) return undefined
  return foldedDeps(reader, (id) => nodes.get(id)!)
    .map((c) => c.node)
    .find((n) => n !== writer && folds(n, writer))
}

/**
 * How a reader that leaves out a writer it depends on can fold it. `inputs.tasks`
 * names direct dependencies only, and one that leaves the writer out brings no key.
 */
function foldWay(
  folds: DependencyReads['folds'],
  reader: TaskNode,
  writer: TaskNode,
  nodes: ReadonlyMap<string, TaskNode>,
): string {
  const by = reader.deps.includes(writer.id)
    ? writer.id
    : reader.deps.find((d) => folds(nodes.get(d)!, writer))
  return by === undefined
    ? `depend on ${writer.id} and fold it into its inputs.tasks`
    : `fold ${by} into its inputs.tasks`
}

/**
 * Whether a reader's take-back list covers an output glob, asked once per list
 * and glob (per pair was 2.7 s of an astro plan).
 */
interface TakeBack {
  list: string[]
  verdicts: Map<string, boolean>
}
interface RewrittenMemo {
  /** The inputs of each task that rewrites some of them, root-relative (`isRewrittenSource`). */
  rewritten: Map<TaskNode, { positive: string[]; negative: string[] }>
  /** The folder `workspaceFiles` names sit in. */
  root: string | undefined
}
type TakeBackMemo = RewrittenMemo & {
  /** A task's own take-backs per field, and those its outputs hand back with a `!`. */
  byTask: Map<TaskNode, Map<string, { all: TakeBack; shared: TakeBack; handedBack: string[] }>>
  byList: Map<string, TakeBack>
  /** Whether a path is a file, stated once per build: every writer glob asks again. */
  files: Map<string, boolean | undefined>
  /** Every project, and their root-relative dirs once a glob asks. */
  projects: Iterable<{ readonly dir: string }>
  dirs?: Set<string>
}

/**
 * Whether the root-relative `glob` reads only inside a project nested in the
 * one at `rel`: a `files` glob of that outer one never crosses into it.
 */
function inNestedProject(memo: TakeBackMemo, glob: string, rel: string): boolean {
  const root = memo.root
  if (root === undefined) return false
  const dirs = (memo.dirs ??= new Set([...memo.projects].map((p) => relPosix(root, p.dir))))
  const outer = rel === '' ? 0 : rel.length + 1
  for (let dir = staticPrefix(glob); dir.length > outer;) {
    if (dirs.has(dir)) return true
    dir = dir.slice(0, Math.max(dir.lastIndexOf('/'), 0))
  }
  return false
}

/**
 * Whether a reader's key reads nothing of the output `go`: its `!` entries and,
 * unless `sharedOnly`, its own outputs take it back.
 */
function takenBack(
  memo: TakeBackMemo,
  reader: TaskNode,
  /** The reader's project as rebased globs spell it, with its `/`. */
  at: string,
  field: 'files' | 'workspaceFiles',
  go: string,
  /** What the reader reads, spelled as `go` is. */
  reads: readonly string[],
  sharedOnly = false,
): boolean {
  let byField = memo.byTask.get(reader)
  if (byField === undefined) memo.byTask.set(reader, (byField = new Map()))
  let own = byField.get(field + at)
  if (own === undefined) {
    const backOf = (list: readonly string[]): TakeBack => {
      const rebased = at === '' ? [...list] : list.map((g) => at + g)
      const key = rebased.join('\0')
      let tb = memo.byList.get(key)
      if (tb === undefined) memo.byList.set(key, (tb = { list: rebased, verdicts: new Map() }))
      return tb
    }
    const outputs = splitNegations(reader.config.outputs?.[field] ?? [])
    const { negative } = splitNegations(reader.config.inputs![field] ?? [])
    own = {
      all: backOf([...negative, ...outputs.positive]),
      shared: backOf(negative),
      handedBack: outputs.negative.map((g) => at + g),
    }
    byField.set(field + at, own)
  }
  // What its own outputs take back with a `!` stays an input (cache/inputs.ts).
  const handed = (n: string): boolean =>
    outputsOverlap(n, go) && reads.some((r) => outputsOverlap(r, n))
  const tb = sharedOnly || own.handedBack.some(handed) ? own.shared : own.all
  let verdict = tb.verdicts.get(go)
  if (verdict === undefined) tb.verdicts.set(go, (verdict = outputTakenBack(go, tb.list)))
  return verdict
}

function fileIn(memo: TakeBackMemo, p: string): boolean | undefined {
  if (!memo.files.has(p)) memo.files.set(p, isFile(p))
  return memo.files.get(p)
}

/** Whether `output` spells the folder `dir` itself above what it writes, as `**\/.next/**` does `.next`: a segment of wildcards alone names none. */
function namesFolder(output: string, dir: string): boolean {
  const segs = output.split('/')
  return segs.some(
    (seg, i) =>
      i > 0 &&
      !/^[*?.]+$/.test(segs[i - 1]!) &&
      seg !== '' &&
      taskGlob(segs.slice(0, i).join('/')).match(dir),
  )
}

/** A glob's brace alternatives, each normalized: asked per reader-writer pair, split once per glob string, which the configs bound. */
const alternatives = new Map<string, string[]>()
function alternativesOf(glob: string): string[] {
  let alts = alternatives.get(glob)
  if (alts === undefined)
    alternatives.set(glob, (alts = braceAlternatives(glob).map(normalizeGlob)))
  return alts
}

function readsOutputs(
  memo: TakeBackMemo,
  found: Found,
  x: Side,
  y: Side,
  field: 'files' | 'workspaceFiles',
): void {
  if (x.reads === y.reads) return
  const [reader, writer] = x.reads ? [x, y] : [y, x]
  const readers = reader.readers ?? [reader.node]
  if (readers.length === 1 && reader.node === writer.node) return
  const at = reader.at === undefined || reader.at === '' ? '' : `${reader.at}/`
  // The folder the reader's names sit in, `at` cut off.
  const named = field === 'files' ? reader.node.projectDir : memo.root
  const readerAt = reader.anchor === undefined || reader.anchor === '' ? '' : `${reader.anchor}/`
  // Each output alternative on its own: `{dist,zz}` with only `dist` ignored is
  // ignored where it meets a reader's `*/o`, as `dist` alone is.
  for (const [whole, go] of writer.globs.flatMap((w) =>
    alternativesOf(w).map((a) => [w, a] as const),
  )) {
    const rooted =
      writer.anchor === undefined || writer.anchor === '' ? go : `${writer.anchor}/${go}`
    // One record a reader, field and writer: of two tasks with this same output,
    // the reader may depend on the first alone, or be it.
    const who = `${field}\0${reader.node.id}\0${writer.node.id}`
    let by = found.get(rooted)
    if (by?.has(who) === true) continue
    // The part of the output in the reader's folder: `*/src/gen` is the reader's
    // `src/gen`, which its `!src/gen` takes back.
    const mine = at === '' ? go : outputWithin(go, reader.rel!, reader.at!)
    // Readers of one list differ by their own outputs alone: asked of each only
    // where the overlap may stand.
    if (takenBack(memo, reader.node, at, field, mine, reader.globs, readers.length > 1)) continue
    // `outputsOverlap` reads a literal as a folder an output may write in:
    // `tsconfig.json` met `**\/dist`. A literal that is a file on disk
    // meets an output only where the output covers it.
    const file = namesFile(go)
    const besideFile = (g: string): boolean => {
      // Unescaped, as `outputCovers` and the disk take it: a folder may be `[a]`.
      const name = named === undefined ? null : literalPath(g)
      if (name === null || outputCovers(go, name)) return false
      const there = fileIn(
        memo,
        path.join(named!, at === '' ? name : name.slice(reader.rel!.length + 1)),
      )
      // Nothing there may be a file git ignores (`.env`), absent on CI alone: a
      // name with a dot is one, unless the output names it a folder. `gen` is
      // the folder a build has yet to make.
      return there ?? (/\.[^/]*$/.test(name) && !namesFolder(go, name))
    }
    const meets = (g: string): boolean =>
      outputsOverlap(g, go) &&
      // Nor does `**\/*.ts` read a `schema.json/` nobody writes.
      (!file || outputCovers(g, go) || readsUnder(g, go)) &&
      !outputTakenBack(g, writer.back ?? []) &&
      !besideFile(g) &&
      (writer.rel === undefined || !inNestedProject(memo, g, writer.rel))
    // Each brace alternative on its own, as the key walks them: `{dist,src}/**`
    // names the ignored `dist` as `dist/**` does, and `{tsconfig.json,package.json}`
    // is two files, not a pattern that may write in `**\/dist`.
    const parts = (g: string): string[] => alternativesOf(g).filter(meets)
    const mineParts = alternativesOf(mine)
    for (const gi of reader.globs) {
      const hit = parts(gi)
      if (hit.length === 0) continue
      const local = (g: string): string =>
        writer.at === undefined || writer.at === '' ? g : g.slice(writer.at.length + 1)
      // The alternative it meets, beside the entry: each is refused alone.
      const shown =
        alternativesOf(whole).length === 1
          ? JSON.stringify(local(whole))
          : `${JSON.stringify(local(whole))} (its ${JSON.stringify(local(go))})`
      const out = at !== '' && mine.startsWith(at) ? mine.slice(at.length) : mine
      // An entry or alternative `!out` takes back whole is refused in turn:
      // drop those too, or name only the other way out when that is this entry,
      // or a source the writer leaves alone (`['lib/**', '!lib/keep/**']`).
      const exclude = (r: string): string | undefined => {
        const add = `add ${JSON.stringify(`!${out}`)} to ${r}'s inputs.${field}`
        const gone = new Set(
          reader.globs
            .flatMap(alternativesOf)
            .filter((alt) => outputTakenBack(alt.slice(at.length), [out])),
        )
        if (gone.size === 0) return add
        if (alternativesOf(gi).every((alt) => gone.has(alt))) return undefined
        const met = new Set(reader.globs.flatMap(parts))
        const names = [...gone].filter((alt) => met.has(alt))
        const drop = `drop its ${names.map((alt) => JSON.stringify(alt.slice(at.length))).join(' and ')}`
        if ([...met].every((alt) => gone.has(alt))) return drop
        return names.length === gone.size ? `${drop} and ${add}` : undefined
      }
      const without = (): Without | undefined => {
        if (at !== '' && !mine.startsWith(at)) return undefined
        const gone = (alt: string): boolean => outputTakenBack(alt.slice(at.length), [out])
        const drop: string[] = []
        let left = false
        for (const g of reader.globs) {
          const alts = alternativesOf(g)
          const met = alts.filter(meets)
          const all = alts.every(gone)
          // An entry half of which goes, or one of files the writer leaves alone.
          if (all ? met.length < alts.length : alts.some(gone)) return undefined
          if (all) drop.push(g.slice(at.length))
          else if (met.length > 0) left = true
          // `['gen/**', '!gen/index.ts']`: that one is the reader's own.
          if (!all && writer.back?.some((b) => outputsOverlap(b, go) && outputsOverlap(g, b)))
            return undefined
        }
        return left ? { drop, add: `!${out}` } : { drop }
      }
      const apart = without()
      if (by === undefined) found.set(rooted, (by = new Map()))
      by.set(who, {
        without: apart,
        readers,
        field,
        writer: writer.node,
        source: isRewrittenSource(memo, writer.node, rooted),
        // Every glob that reaches it: `['**/*.js', 'dist/**']` names the
        // ignored `dist` as `{**/*.js,dist/**}` does.
        prefixes: reader.globs.flatMap(parts).map((alt) => rootless(staticPrefix(readerAt + alt))),
        reach: reader.globs.flatMap((glob) =>
          parts(glob).map((alt) => ({
            glob,
            prefix: rootless(staticPrefix(readerAt + alt)),
            covers: mineParts.filter((m) => alt === m || covers(alt, m)),
          })),
        ),
        parts: mineParts,
        back: (task) => readers.length > 1 && takenBack(memo, task, at, field, mine, reader.globs),
        refuse: (task, left, waits, via) => {
          const [r, w] = [task.id, writer.node.id]
          const reads = reader.globs.flatMap(alternativesOf)
          const whole = mineParts.every((m) => outputTakenBack(m, reads))
          const leave =
            left !== 'keyed'
              ? undefined
              : `leave ${task.deps.includes(w) ? w : 'it'} out of ${r}'s inputs.tasks` +
                // A key that hashes only some of those bytes replays the others stale.
                (whole ? '' : ` and name every file it reads there in its inputs.${field}`) +
                ', so its key hashes those bytes instead'
          const other =
            // Left out, the writer's key still comes in through that dependency.
            via !== undefined
              ? undefined
              : task.deps.includes(w)
                ? leave
                : waits
                  ? undefined
                  : apart !== undefined
                    ? `depend on ${w}`
                    : leave !== undefined
                      ? `depend on ${w} and ${leave}`
                      : left === 'folded'
                        ? `depend on ${w}`
                        : undefined
          const fixes = [exclude(r), other].filter((f) => f !== undefined)
          const drop =
            via === undefined
              ? 'drop that entry'
              : `drop that entry, as ${r}'s key already covers those files through ${via.id}`
          return new UserError(
            `${r} reads ${JSON.stringify(gi.slice(at.length))} in inputs.${field}, which matches ` +
              `${w}'s output ${shown} — ` +
              // "or depend on it" told a task that already did to do it.
              (task.deps.includes(w)
                ? `it depends on ${w}, whose key its own already includes. `
                : waits
                  ? `${w} waits for it, so it reads what the run before wrote. `
                  : `a task's key must not read the outputs of a task it does not depend on, or whose key it already includes. `) +
              (fixes.length === 1 && other === `depend on ${w}`
                ? `Depend on ${w}.`
                : `Exclude it: ${fixes.length > 0 ? fixes.join(', or ') : drop}.`),
            'VX_E_INPUT_IS_OUTPUT',
          )
        },
        remote: (task, fold) =>
          new UserError(
            `${task.id} reads ${JSON.stringify(gi.slice(at.length))} in inputs.${field}, which matches ` +
              `${writer.node.id}'s output ${shown} — ${writer.node.id} is exec.remote: 'only', so its files ` +
              `never come to this machine and ${task.id}'s key never sees them. Drop that entry, and ${fold}.`,
            'VX_E_INPUT_IS_OUTPUT',
          ),
        unkeyed: (task, glob, unknown, fold) => {
          const fixes = [
            // A name with no folder of its own (`**/*.gen.ts`) is walked nowhere: only folding keys it.
            // Nor one git may ignore unasked: no glob keys it, named or not.
            ...(unknown || rootless(staticPrefix(out)) === ''
              ? []
              : [`add ${JSON.stringify(out)} to ${task.id}'s inputs.${field}`]),
            fold,
          ]
          return new UserError(
            `${task.id} reads ${JSON.stringify(glob.slice(at.length))} in inputs.${field}, which matches ` +
              `${writer.node.id}'s output ${shown} — ` +
              (unknown
                ? 'git may ignore that output (vx cannot ask git about a wildcard folder) and a glob keys '
                : 'git ignores that output and a glob keys ') +
              `no ignored file, so with ${writer.node.id} left out of its key, its key never sees ` +
              `those bytes. Key it: ${fixes.join(', or ')}.`,
            'VX_E_INPUT_IS_OUTPUT',
          )
        },
      })
      break
    }
  }
}

/**
 * `output`, a root-relative glob, cut to the files it names in `rel`: `rel/…`,
 * or `rel/**` when it names `rel` or a folder above. Unchanged when that is
 * not certain: a `**` above `rel` may name `rel` itself (`**` then `b` names `a/b`),
 * a brace may span the segments compared, and one naming nothing there is the
 * overlap check's to clear.
 */
function outputWithin(output: string, rel: string, at: string): string {
  const segs = output.split('/')
  const dirs = rel.split('/')
  if (segs.slice(0, dirs.length).some((g) => g.includes('{') || g.includes('}'))) return output
  for (let i = 0; i < dirs.length; i++) {
    if (i === segs.length) return `${at}/**`
    if (segs[i] === '**' || !taskGlob(segs[i]!).match(dirs[i]!)) return output
  }
  return segs.length === dirs.length ? `${at}/**` : `${at}/${segs.slice(dirs.length).join('/')}`
}

/** The packages without the task that a `^task` edge of a loop passed through, or none. */
function passedThrough(from: TaskNode, to: TaskNode, packages: PackageGraph): string[] {
  const came = new Map<string, string | undefined>([[from.projectName, undefined]])
  for (const at of came.keys())
    for (const d of packages.directDeps(at)) {
      if (d === to.projectName) {
        const way: string[] = []
        for (let p = at; p !== from.projectName; p = came.get(p)!) way.unshift(p)
        return way
      }
      if (!came.has(d)) came.set(d, at)
    }
  return []
}

function detectCycle(nodes: Map<string, TaskNode>, packages?: PackageGraph): void {
  // Iterative DFS over a Uint8Array of colors by node index: recursion
  // overflows on deep chains, and Map lookups dominated. 0 = WHITE, the
  // zero-init default.
  const GRAY = 1
  const BLACK = 2
  const idsArr = [...nodes.keys()]
  const idIdx = new Map<string, number>()
  for (let i = 0; i < idsArr.length; i++) idIdx.set(idsArr[i]!, i)
  const color = new Uint8Array(idsArr.length)

  // Each frame is `[idIndex, nextChildIdx]`, the child index advanced in place
  // so the frame resumes where it left off.
  const stack: number[] = []
  for (let start = 0; start < idsArr.length; start++) {
    if (color[start] === BLACK) continue
    stack.push(start, 0)
    color[start] = GRAY
    while (stack.length > 0) {
      const childIdx = stack[stack.length - 1]!
      const idx = stack[stack.length - 2]!
      const node = nodes.get(idsArr[idx]!)
      const deps = node ? node.deps : []
      if (childIdx < deps.length) {
        stack[stack.length - 1] = childIdx + 1
        const depIdx = idIdx.get(deps[childIdx]!)
        if (depIdx === undefined) continue
        const c = color[depIdx]!
        if (c === BLACK) continue
        if (c === GRAY) {
          // Reconstruct the cycle by walking the open stack until we
          // hit the id that triggered the GRAY-on-GRAY hit.
          const path: string[] = []
          for (let i = 0; i < stack.length; i += 2) path.push(idsArr[stack[i]!]!)
          const startInPath = path.indexOf(idsArr[depIdx]!)
          const loop = [...path.slice(startInPath), idsArr[depIdx]!]
          let through = false
          const cycle = loop.map((id, i) => {
            const [from, to] = [nodes.get(id)!, nodes.get(loop[i + 1] ?? '')]
            const way =
              packages === undefined || to === undefined || from.projectName === to.projectName
                ? []
                : passedThrough(from, to, packages)
            through ||= way.length > 0
            return way.length > 0 ? `${id} -> (${way.join(' -> ')})` : id
          })
          throw new UserError(
            `dependsOn cycle: ${cycle.join(' -> ')} — remove one edge of the loop` +
              (through ? '; the packages in parentheses lack the task and pass it on' : ''),
            'VX_E_CYCLE',
          )
        }
        color[depIdx] = GRAY
        stack.push(depIdx, 0)
      } else {
        color[idx] = BLACK
        stack.pop()
        stack.pop()
      }
    }
  }
}
