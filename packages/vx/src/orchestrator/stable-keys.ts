// Stable-key derivation, shared by remote prefetch and the local short-circuit
// so they cannot drift: both need the tasks whose key cannot depend on any
// upstream's outputs, the only ones safe to probe or restore ahead of the
// schedule.
//
// A key is stable only if no upstream's outputs can alter its inputs (an
// `inputs.files` glob that may match a sibling's output has a preliminary key
// until it runs). Unstable tasks fall back to lazy read-through in
// execute-task. When unsure, unstable.

import { readlinkSync, realpathSync } from 'node:fs'
import path from 'node:path'
import {
  foldedDeps,
  isGroupTask,
  outputTakenBack,
  standInsOf,
  type TaskNode,
  type TaskOutcome,
} from '../graph/index.js'
import {
  type CacheLayer,
  freshProbe,
  ignoresAllIn,
  type GitEnumeration,
  type GitFilesCache,
  namedOutright,
  readsFromDisk,
} from '../cache/index.js'
import {
  GLOB_WILDCARDS,
  braceAlternatives,
  checkIgnore,
  ignoreProbes,
  ignoredByContents,
  isLiteralPattern,
  lstatOrAbsent,
  normalizeGlob,
  relPosix,
  taskGlob,
  wholeIgnored,
} from '../util/index.js'
import {
  commandWriteReach,
  grantedWriteGlobs,
  mayWriteFingerprint,
  undeclaredWriteReach,
} from '../sandbox/index.js'
import {
  askProbes,
  computeGroupHash,
  computeTaskHash,
  type HashCache,
  type UpfrontGroupKey,
} from './task-hash.js'
import { filterUpstreamHashes, keyedOutcome, keyUpstream } from './upstream.js'

export interface DeriveStableKeysArgs {
  nodes: Map<string, TaskNode>
  cache: CacheLayer
  workspaceRoot: string
  /** The root files the plugins claim (`VxPlugin.fingerprint`), for `mayWriteFingerprint`. */
  claimedFiles: readonly string[]
  forwardArgs?: readonly string[] | undefined
  nestedDirsByProject: Map<string, string[]>
  gitFilesCache: GitFilesCache
  hashCache: HashCache
  /**
   * Filled with each uncached task's key when no upstream can write where
   * that key reads, so execute-task need not derive it a second time.
   */
  uncachedKeys?: Map<string, string>
  /**
   * Filled with each group's key and the upstream it folded:
   * execute-task reuses the key when the live upstream matches.
   */
  groupKeys?: Map<string, UpfrontGroupKey>
  /** Filled with every key the walk makes, in the order it makes them (`RunDerivation`). */
  keys?: Map<string, string>
  /**
   * The tasks that get no key, `probesAfterWrites` unless given. With fewer, a
   * probe is asked before what it may read is written: a key made this way may
   * be trusted for a hit only (`earlyKeysLate`).
   */
  late?: ReadonlySet<string>
  /**
   * Keys to fetch under, not to restore ahead: a task that writes inside
   * another's outputs counts too. Its key reads none of them.
   */
  fetchOnly?: boolean
  /** Tasks that are over: what they write lies on disk, so a key that reads it can be taken. */
  settled?: ReadonlySet<string>
  /** Keys an earlier walk of this run made and found stable: not made again. */
  known?: ReadonlyMap<string, string>
  /** Filled with the tasks whose key an upstream may still change. */
  unstable?: Set<string>
  /** Tasks whose probes are answered for each alone (`ComputeHashArgs.probesAfterWrites`). */
  probesAfterWrites?: ReadonlySet<string>
}

export interface StableKey {
  hash: string
  node: TaskNode
}

/**
 * Every project's declared `outputs.files`, over all its tasks: a superset of
 * what any one reader's upstream producers declare. Also where an uncached
 * sandboxed task's write grants let it write in its project: those writes are
 * bounded like declared outputs, so the task is not one whose writes land
 * anywhere (`grantedWriteGlobs`); `boundedWriters` names those tasks.
 */
function projectWriteGlobs(
  nodes: ReadonlyMap<string, TaskNode>,
  workspaceRoot: string,
  nestedDirsByProject: ReadonlyMap<string, string[]>,
): { outputsOf: Map<string, string[]>; boundedWriters: Set<string> } {
  const outputsOf = new Map<string, string[]>()
  const boundedWriters = new Set<string>()
  for (const n of nodes.values()) {
    // Each brace alternative is its own output, as `vx lock` reads them: with
    // only `dist` ignored, `{dist,zz}` is an ignored `dist` and a `zz`.
    let files = (n.config.outputs?.files ?? []).flatMap(outputAlternatives)
    if (
      n.config.exec?.sandbox !== undefined &&
      undeclaredWriteReach(n, workspaceRoot, nestedDirsByProject.get(n.projectName) ?? []) ===
        'project'
    ) {
      const granted = grantedWriteGlobs(n)
      if (granted !== undefined) {
        boundedWriters.add(n.id)
        files = [...files, ...granted]
      }
    }
    if (files.length === 0) continue
    const list = outputsOf.get(n.projectName)
    if (list === undefined) outputsOf.set(n.projectName, [...files])
    else list.push(...files)
  }
  return { outputsOf, boundedWriters }
}

/** A positive output's brace alternatives; a `!` entry as written. */
const outputAlternatives = (glob: string): string[] =>
  glob.startsWith('!') ? [glob] : braceAlternatives(glob)

/** Whether any task's key leaves a dependency out (`inputs.tasks`). */
function anyTaskFilter(nodes: ReadonlyMap<string, TaskNode>): boolean {
  for (const n of nodes.values()) if (n.config.inputs?.tasks !== undefined) return true
  return false
}

/** Each project's directory relative to the workspace root. */
function projectDirs(
  nodes: ReadonlyMap<string, TaskNode>,
  workspaceRoot: string,
): Map<string, string> {
  const dirs = new Map<string, string>()
  for (const node of nodes.values()) {
    if (!dirs.has(node.projectName))
      dirs.set(node.projectName, relPosix(workspaceRoot, node.projectDir))
  }
  return dirs
}

/** `a/b/c` → `a`, `a/b`. */
export function foldersAbove(p: string): string[] {
  const out: string[] = []
  for (let at = p.indexOf('/'); at !== -1; at = p.indexOf('/', at + 1)) out.push(p.slice(0, at))
  return out
}

/** The leading folder or file of each positive glob, per brace alternative. */
export const headsOf = (globs: readonly string[] | undefined): string[] =>
  (globs ?? [])
    .filter((g) => !g.startsWith('!'))
    .flatMap((g) => braceAlternatives(g).map(literalPrefix))

/** The heads of every task's root outputs, and how many tasks write at each. */
function rootOutputHeadsOf(nodes: ReadonlyMap<string, TaskNode>): Map<string, number> {
  const writers = new Map<string, number>()
  for (const n of nodes.values())
    for (const h of new Set(headsOf(n.config.outputs?.workspaceFiles)))
      writers.set(h, (writers.get(h) ?? 0) + 1)
  return writers
}

/**
 * Beside root outputs, each link on the way to one, and each link a key may
 * read through with what it names: `lnk -> dist` read by one task makes `dist`
 * read. Those are the `tracked` ones, any of `loose` (the untracked and edited
 * files), and one git ignores that a task's inputs name. Part of the token a
 * remembered key stands on.
 */
export function rootOutputLinks(
  nodes: ReadonlyMap<string, TaskNode>,
  workspaceRoot: string,
  tracked: readonly string[],
  loose: readonly string[],
): string[] {
  const heads = rootOutputHeadsOf(nodes)
  if (heads.size === 0) return []
  const out = new Set<string>()
  const folders = new Set<string>()
  for (const h of heads.keys()) for (const f of [...foldersAbove(h), h]) folders.add(f)
  const isLink = (rel: string): boolean =>
    lstatOrAbsent(path.join(workspaceRoot, rel))?.isSymbolicLink() === true
  for (const f of folders) if (isLink(f)) out.add(f)
  const named = new Set(loose)
  for (const n of nodes.values()) {
    const { files, workspaceFiles } = n.config.inputs ?? {}
    const project = relPosix(workspaceRoot, n.projectDir)
    for (const h of headsOf(files))
      for (const f of [...foldersAbove(h), h])
        if (f !== '') named.add(project === '' ? f : `${project}/${f}`)
    for (const h of headsOf(workspaceFiles))
      for (const f of [...foldersAbove(h), h]) if (f !== '') named.add(f)
  }
  for (const l of tracked) named.delete(l)
  let real: string | undefined
  for (const l of [...tracked, ...[...named].filter(isLink)]) {
    out.add(l)
    const at = path.join(workspaceRoot, l)
    let to: string
    try {
      to = readlinkSync(at)
    } catch {
      continue // Gone, or a file now: `git status` names it, and its bytes are keyed.
    }
    const abs = path.resolve(path.dirname(at), to)
    out.add(relPosix(workspaceRoot, abs))
    if (path.isAbsolute(to)) out.add(relPosix((real ??= realpathSync(workspaceRoot)), abs))
  }
  return [...out].sort()
}

/**
 * The links a task that has dependencies may read through, with what each names, workspace-relative: `shared/**` over `shared ->
 * packages/lib/gen` reads what `lib` generates, by a name no output has.
 */
export function readerLinks(
  nodes: ReadonlyMap<string, TaskNode>,
  workspaceRoot: string,
  tracked: readonly string[],
  loose: readonly string[],
): Map<string, string> {
  const out = new Map<string, string>()
  const heads = new Set<string>()
  // A task whose key folds its dependencies reads them early all the same: the
  // links git lists are enough there, as a look at every folder that every
  // task names cost each run.
  const folding = new Set<string>()
  const listed = [...tracked, ...loose]
  for (const n of nodes.values()) {
    const { inputs } = n.config
    const leavesOut = inputs?.tasks !== undefined || n.orderOnly !== undefined
    if (!leavesOut && (inputs === undefined || n.deps.length === 0 || listed.length === 0)) continue
    const into = leavesOut ? heads : folding
    const at = relPosix(workspaceRoot, n.projectDir)
    for (const h of headsOf(inputs?.workspaceFiles)) into.add(h)
    for (const h of headsOf(inputs?.files)) into.add(h === '' ? at : path.posix.join(at, h))
  }
  if (heads.size + folding.size === 0) return out
  const at = new Set<string>()
  for (const h of heads) for (const f of [...foldersAbove(h), h]) if (f !== '') at.add(f)
  const through = new Set<string>()
  for (const h of folding) for (const f of [...foldersAbove(h), h]) through.add(f)
  const isRead = (f: string): boolean => heads.has(f) || folding.has(f)
  for (const l of listed)
    if (through.has(l) || isRead('') || foldersAbove(l).some(isRead)) at.add(l)
  for (const l of at) {
    let to: string
    try {
      to = readlinkSync(path.join(workspaceRoot, l))
    } catch {
      continue
    }
    const base = path.isAbsolute(to) ? realpathSync(workspaceRoot) : workspaceRoot
    const target = relPosix(base, path.resolve(base, path.dirname(l), to))
    out.set(l, target)
    // A link to a link, or through one.
    if (!target.startsWith('..')) for (const f of [...foldersAbove(target), target]) at.add(f)
  }
  return out
}

/** Per `readerLinks`, the links below each folder. */
const linksBelow = new WeakMap<ReadonlyMap<string, string>, Map<string, string[]>>()

/** `globs`, and each folder a positive one reads through a link of `links`. */
export function throughReaderLinks(
  globs: readonly string[],
  links: ReadonlyMap<string, string> | undefined,
): readonly string[] {
  if (links === undefined || links.size === 0 || globs.length === 0) return globs
  let below = linksBelow.get(links)
  if (below === undefined) {
    linksBelow.set(links, (below = new Map()))
    for (const l of links.keys())
      for (const f of ['', ...foldersAbove(l)]) {
        const list = below.get(f)
        if (list === undefined) below.set(f, [l])
        else list.push(l)
      }
  }
  const reached = new Set<string>()
  // A target that is or holds a link itself is followed too.
  const heads = headsOf(globs)
  const reach = (at: string): void => {
    if (reached.has(at)) return
    reached.add(at)
    // Links in a circle name ever longer paths.
    if (heads.length < 100) heads.push(at)
  }
  for (const h of heads) {
    for (const f of [...foldersAbove(h), h]) {
      const to = links.get(f)
      if (to !== undefined) reach(path.posix.join(to, h.slice(f.length + 1)))
    }
    for (const l of below.get(h) ?? []) reach(links.get(l)!)
  }
  return reached.size === 0 ? globs : [...globs, ...reached]
}

/** `files`, and each name one has through a link of `links`. */
export function namesThroughLinks(
  files: readonly string[],
  links: ReadonlyMap<string, string> | undefined,
): readonly string[] {
  if (links === undefined || links.size === 0) return files
  const out = new Set(files)
  for (const f of out)
    for (const [at, to] of links) {
      // Links in a circle name ever longer paths.
      if (out.size >= files.length + 1000) return [...out]
      if (f === to || f.startsWith(`${to}/`)) out.add(at + f.slice(to.length))
    }
  return [...out]
}

/**
 * Whether a task's root outputs may lie where any task of the graph reads or
 * writes: at, above or below a project's folder (of the root package, what its
 * tasks name), a root input, a file a plugin keys on, a link (`rootOutputLinks`) or another task's root output. Each
 * package's own folder of one root `dist` is in no key, and a workspace of
 * them keyed every dependant late, its entry read one by one. Where a key
 * leaves a dependency out, every root output is taken as read: only a key
 * that folds its producers misses when a link this does not see leads there.
 */
function rootOutputReach(
  args: Pick<DeriveStableKeysArgs, 'nodes' | 'workspaceRoot' | 'claimedFiles' | 'gitFilesCache'>,
): (outputs: readonly string[] | undefined) => boolean {
  const { nodes, workspaceRoot } = args
  const writers = rootOutputHeadsOf(nodes)
  if (writers.size === 0) return () => false
  const any = (outputs: readonly string[] | undefined): boolean => (outputs?.length ?? 0) > 0
  if (anyTaskFilter(nodes)) return any
  const read = new Set<string>([...args.claimedFiles, ...args.gitFilesCache.outputLinks])
  // Whether a wildcard such as `*.json` reads what lies right at the root.
  let atRoot = false
  for (const n of nodes.values()) {
    if (n.orderOnly !== undefined) return any
    const project = relPosix(workspaceRoot, n.projectDir)
    if (project !== '') read.add(project)
    const globs = [
      ...(n.config.inputs?.workspaceFiles ?? []),
      // The root package's own folder holds every root output: what its tasks name there.
      ...(project === ''
        ? [...(n.config.inputs?.files ?? []), ...(n.config.outputs?.files ?? [])]
        : []),
    ]
    for (const g of globs)
      if (g.startsWith('!')) continue
      else if (oneLevel(g)) atRoot = true
      else for (const h of headsOf([g])) read.add(h)
  }
  if (read.has('') || read.has('.')) return any
  const above = new Set<string>()
  for (const p of [...read, ...writers.keys()]) for (const a of foldersAbove(p)) above.add(a)
  const free = (head: string): boolean =>
    head !== '' &&
    !(atRoot && !head.includes('/')) &&
    writers.get(head) === 1 &&
    !read.has(head) &&
    !above.has(head) &&
    !foldersAbove(head).some((a) => read.has(a) || writers.has(a))
  const reached = new Map<string, boolean>()
  return (outputs) =>
    headsOf(outputs).some((h) => {
      let is = reached.get(h)
      if (is === undefined) reached.set(h, (is = !free(h)))
      return is
    })
}

/**
 * Whether `node` names a place some task's root output may lie in: its own
 * folder, a root input, a link. For a key that only fetches (`fetchOnly`): the
 * task keys itself again as it starts, so a place this does not see costs one
 * needless answer. One task anywhere that leaves a dependency out of its key
 * had every package that writes to a root `dist` fetched layer by layer.
 */
function rootOutputReader(
  args: Pick<DeriveStableKeysArgs, 'nodes' | 'workspaceRoot' | 'gitFilesCache'>,
): (node: TaskNode) => boolean {
  const { nodes, workspaceRoot } = args
  const writers = rootOutputHeadsOf(nodes)
  if (writers.size === 0) return () => false
  const above = new Set<string>()
  for (const p of writers.keys()) for (const a of foldersAbove(p)) above.add(a)
  const meets = (head: string): boolean =>
    head === '' ||
    writers.has(head) ||
    above.has(head) ||
    foldersAbove(head).some((a) => writers.has(a))
  // Every task of a project, and every one with the same root inputs, asks alike.
  const met = new Map<string, boolean>()
  const asked = (key: string, heads: () => readonly string[]): boolean => {
    let is = met.get(key)
    if (is === undefined) met.set(key, (is = heads().some(meets)))
    return is
  }
  return ({ projectDir, config: { inputs } }) => {
    const at = relPosix(workspaceRoot, projectDir)
    const files = inputs?.files ?? []
    if (files.length > 0) {
      // The root package's folder holds every root output: what it names counts.
      if (at !== '' ? asked(at, () => [at]) : asked(`\0${files.join('\0')}`, () => headsOf(files)))
        return true
    }
    // `*.json` starts nowhere, yet names files right at the root alone.
    const root = (inputs?.workspaceFiles ?? []).filter(
      (g) => g.includes('/') || !GLOB_WILDCARDS.test(g),
    )
    return (
      root.length > 0 &&
      asked(`\0\0${root.join('\0')}`, () =>
        headsOf(throughReaderLinks(root, args.gitFilesCache.readerLinks)),
      )
    )
  }
}

/** What `computeTaskHash` reads for `node`. */
function hashInputs(
  args: DeriveStableKeysArgs,
  node: TaskNode,
  upstream: Parameters<typeof computeTaskHash>[0]['upstream'],
): Parameters<typeof computeTaskHash>[0] {
  return {
    node,
    upstream,
    workspaceRoot: args.workspaceRoot,
    cache: args.cache,
    forwardArgs: args.forwardArgs,
    nestedProjectDirs: args.nestedDirsByProject.get(node.projectName) ?? [],
    gitFilesCache: args.gitFilesCache,
    hashCache: args.hashCache,
    ...(args.probesAfterWrites !== undefined ? { probesAfterWrites: args.probesAfterWrites } : {}),
  }
}

/**
 * Walk the graph in topo order, deriving each task's key as execute-task does
 * and classifying it stable or unstable. Returns the stable, cached, non-group
 * tasks with their keys.
 *
 * Reuses the run's `hashCache`, so execute-task's later hash hits the memo.
 * Touches no cache layer.
 */
export async function deriveStableKeys(args: DeriveStableKeysArgs): Promise<StableKey[]> {
  const order = topoOrder(args.nodes)
  const late = args.late ?? probesAfterWrites(args.nodes, args.workspaceRoot)
  askProbes(
    order.flatMap((id) => (late.has(id) ? [] : [args.nodes.get(id)!])),
    (n) => hashInputs(args, n, []),
  )
  const keyById = args.keys ?? new Map<string, string>()
  const unstableById = args.unstable ?? new Set<string>()
  // Transitive-upstream output producers in topo order, the stability gate's
  // inputs. The reach is transitive: a producer behind a no-output intermediate
  // still poisons the key.
  // - outputProjects: projects of every upstream declaring `outputs.files`, or
  //   uncached and able to write its own project (`undeclaredWriteReach`). A
  //   bitset: a string Set per dep was 101 ms of a 513 ms warm run.
  // - wsOutputUpstream: any upstream with an `outputs.workspaceFiles` that some
  //   task may read or also write (`rootOutputReach`), an uncached
  //   one with a write grant elsewhere, or one that may rewrite a
  //   plugin-claimed root file (a root `pnpm install`).
  // - rewritersById / unfoldedById: projects of upstream cached tasks that may
  //   rewrite their own inputs (a formatter; `commandWriteReach`), and the
  //   subset this key does not fold. A key folding the rewriter's covers its
  //   writes, so only a reader folding no path to it (`tasks: []`) is
  //   preliminary.
  // - wsRewriters: the same for a cached rewriter reaching every project
  //   (`mayWriteFingerprint`).
  // - wideById: producers whose writes are undeclared and may land anywhere in
  //   the project (a sandboxed one's only in its grants, `boundedWriters`). A
  //   declared producer reaches a same-project reader only where its globs meet
  //   the reader's (`outputsOf`).
  const projects = new ProjectIndex(args.nodes)
  const outputProjectsById = new Map<string, ProjectSet>()
  const wideById = new Map<string, ProjectSet>()
  const { outputsOf, boundedWriters } = projectWriteGlobs(
    args.nodes,
    args.workspaceRoot,
    args.nestedDirsByProject,
  )
  const readableOf = readableOutputs(outputsOf, args.nodes, args.workspaceRoot, args.gitFilesCache)
  const fromDisk: FromDisk = (dir, folder) =>
    readsFromDisk(path.resolve(args.workspaceRoot, dir), folder, args.gitFilesCache)
  const rewritersById = new Map<string, ProjectSet>()
  const unfoldedById = new Map<string, ProjectSet>()
  const wsRewriters = new Set<string>()
  // A cached rewriter matters only to a key that leaves a dependency out (an
  // `inputs.tasks` filter). With none in the graph the sets stay empty and are
  // not built.
  const anyUnfolded = anyTaskFilter(args.nodes)
  const wsOutputUpstreamById = new Map<string, boolean>()
  // The declared ones among them, apart for a key that only fetches.
  const rootOutputUpstreamById = new Map<string, boolean>()
  const upstreamByDeps = new Map<
    string,
    {
      outputProjects: ProjectSet
      wide: ProjectSet | undefined
      wsOutputUpstream: boolean
      rootOutputUpstream: boolean
    }
  >()
  const noProjects = projects.empty()
  const reached: ReachedOutputs = new Map()
  const rootOutputRead = rootOutputReach(args)
  const readsRootOutput = args.fetchOnly === true ? rootOutputReader(args) : () => true
  const stableKeys: StableKey[] = []
  // Workspace-relative project dirs, for the reach test of a
  // `workspaceFiles` reader against its upstream producers.
  const dirByProject = projectDirs(args.nodes, args.workspaceRoot)

  for (const id of order) {
    const node = args.nodes.get(id)!
    const upstream = synthUpstream(node, args.nodes, keyById)

    // Fold each dep's accumulated producers and declared outputs into this
    // node's sets. They depend on the deps alone, so a `^build` reader shares
    // its project group's list: at 5,000 projects the repeats were half of 52
    // ms.
    const depsKey = node.deps.length === 1 ? node.deps[0]! : node.deps.join('\0')
    let up = upstreamByDeps.get(depsKey)
    if (up === undefined) {
      const outputs = new Union(projects)
      const wideUnion = new Union(projects)
      let wsOutputUpstream = false
      let rootOutputUpstream = false
      for (const dep of node.deps) {
        const depNode = args.nodes.get(dep)
        if (!depNode) continue
        const upstreamOfDep = outputProjectsById.get(dep)
        if (upstreamOfDep !== undefined) outputs.addAll(upstreamOfDep)
        const wideOfDep = wideById.get(dep)
        if (wideOfDep !== undefined) wideUnion.addAll(wideOfDep)
        if (wsOutputUpstreamById.get(dep) === true) wsOutputUpstream = true
        if (rootOutputUpstreamById.get(dep) === true) rootOutputUpstream = true
        if (args.settled?.has(dep) === true) continue
        const depOut = depNode.config.outputs
        if ((depOut?.files?.length ?? 0) > 0) outputs.add(depNode.projectName)
        if (rootOutputRead(depOut?.workspaceFiles)) rootOutputUpstream = true
        // An uncached producer declares no outputs, yet a same-project reader
        // after it (`tasks: []` decouples the key, not the order) read what it
        // wrote: the up-front key was the pre-producer one (turborepo#13788).
        const reach = undeclaredWriteReach(
          depNode,
          args.workspaceRoot,
          args.nestedDirsByProject.get(depNode.projectName) ?? [],
        )
        if (reach === 'project') {
          outputs.add(depNode.projectName)
          if (!boundedWriters.has(dep)) wideUnion.add(depNode.projectName)
        } else if (reach === 'workspace') wsOutputUpstream = true
        if (
          depNode.config.cache !== true &&
          mayWriteFingerprint(depNode, args.workspaceRoot, args.claimedFiles)
        )
          wsOutputUpstream = true
      }
      up = {
        outputProjects: outputs.result() ?? noProjects,
        wide: wideUnion.result(),
        wsOutputUpstream,
        rootOutputUpstream,
      }
      upstreamByDeps.set(depsKey, up)
    }
    const { outputProjects, wide, rootOutputUpstream } = up
    const wsOutputUpstream = up.wsOutputUpstream || (rootOutputUpstream && readsRootOutput(node))
    let rewriters: ProjectSet | undefined
    let unfolded: ProjectSet | undefined
    let folds: ((dep: string) => boolean) | undefined
    let wsRewriter = false
    let wsUnfoldedHere = false
    for (const dep of anyUnfolded ? node.deps : []) {
      const depNode = args.nodes.get(dep)
      if (!depNode || args.settled?.has(dep) === true) continue
      const cached = depNode.config.cache === true
      // The cached twin: a formatter rewriting its own input ahead of a reader
      // that folds no key of it replayed seed B's build under seed A on the
      // fourth run, the same way.
      const rewrites = cached
        ? commandWriteReach(
            depNode,
            args.workspaceRoot,
            args.nestedDirsByProject.get(depNode.projectName) ?? [],
          )
        : 'none'
      const rewritesWs =
        cached &&
        (rewrites === 'workspace' ||
          mayWriteFingerprint(depNode, args.workspaceRoot, args.claimedFiles))
      const rewritersOfDep = rewritersById.get(dep)
      const wsRewriterOfDep = wsRewriters.has(dep)
      if (
        rewritersOfDep === undefined &&
        rewrites !== 'project' &&
        !wsRewriterOfDep &&
        !rewritesWs
      ) {
        continue
      }
      rewriters ??= projects.empty()
      if (rewritersOfDep !== undefined) rewriters.addAll(rewritersOfDep)
      if (rewrites === 'project') rewriters.add(depNode.projectName)
      if (wsRewriterOfDep || rewritesWs) wsRewriter = true
      folds ??= foldedBy(node, upstream, keyById)
      if (folds(dep)) {
        const unfoldedOfDep = unfoldedById.get(dep)
        if (unfoldedOfDep !== undefined) (unfolded ??= projects.empty()).addAll(unfoldedOfDep)
        continue
      }
      unfolded ??= projects.empty()
      if (rewritersOfDep !== undefined) unfolded.addAll(rewritersOfDep)
      if (rewrites === 'project') unfolded.add(depNode.projectName)
      if (wsRewriterOfDep || rewritesWs) wsUnfoldedHere = true
    }
    outputProjectsById.set(id, outputProjects)
    if (wide !== undefined) wideById.set(id, wide)
    wsOutputUpstreamById.set(id, up.wsOutputUpstream)
    rootOutputUpstreamById.set(id, rootOutputUpstream)
    if (rewriters !== undefined) rewritersById.set(id, rewriters)
    if (unfolded !== undefined) unfoldedById.set(id, unfolded)
    if (wsRewriter) wsRewriters.add(id)

    // Its probes answer only once its writers have run, so it has no key
    // up front, and its dependants inherit that.
    if (late.has(id)) {
      unstableById.add(id)
      continue
    }

    if (isGroupTask(node)) {
      // Groups only fold upstream keys, so dependents filtering through a group
      // still cascade; they forward producers and inherit any member's
      // instability. `computeGroupKey`, with the unkeyed branch kept
      // synchronous.
      if (node.config.inputs === undefined) {
        const key = computeGroupHash(node, upstream)
        keyById.set(id, key)
        args.groupKeys?.set(id, { key, upstream })
      } else {
        keyById.set(id, await computeTaskHash(hashInputs(args, node, upstream)))
      }
      if (
        node.deps.some((d) => unstableById.has(d)) ||
        (node.config.inputs !== undefined &&
          dependsOnSiblingOutputs(
            node,
            unfolded === undefined ? outputProjects : unfolded.or(outputProjects),
            wsOutputUpstream || wsUnfoldedHere,
            dirByProject,
            {
              wide:
                unfolded === undefined ? wide : wide === undefined ? unfolded : wide.or(unfolded),
              outputsOf,
              readableOf,
              fromDisk,
              fetchOnly: args.fetchOnly,
              links: args.gitFilesCache.readerLinks,
              reached,
            },
          ))
      )
        unstableById.add(id)
      continue
    }

    let hash: string
    try {
      hash = args.known?.get(id) ?? (await computeTaskHash(hashInputs(args, node, upstream)))
    } catch (err) {
      // Asked before its writer ran, a probe may fail: it has no key yet.
      if (args.late === undefined) throw err
      unstableById.add(id)
      continue
    }
    keyById.set(id, hash)

    const unstable =
      node.deps.some((d) => unstableById.has(d)) ||
      dependsOnSiblingOutputs(
        node,
        unfolded === undefined ? outputProjects : unfolded.or(outputProjects),
        wsOutputUpstream || wsUnfoldedHere,
        dirByProject,
        {
          wide: unfolded === undefined ? wide : wide === undefined ? unfolded : wide.or(unfolded),
          outputsOf,
          readableOf,
          fromDisk,
          fetchOnly: args.fetchOnly,
          links: args.gitFilesCache.readerLinks,
          reached,
        },
      )
    if (unstable) unstableById.add(id)

    const cacheEnabled = node.config.cache === true
    if (cacheEnabled && !unstable) stableKeys.push({ hash, node })
    // An uncached key stays preliminary behind any upstream that may write
    // into this project, or anywhere: none of its writes is declared.
    else if (
      !cacheEnabled &&
      !unstable &&
      !outputProjects.has(node.projectName) &&
      unfolded?.has(node.projectName) !== true &&
      !wsOutputUpstream &&
      !rootOutputUpstream &&
      !wsUnfoldedHere
    )
      args.uncachedKeys?.set(id, hash)
  }
  return stableKeys
}

/**
 * The keys `deriveStableKeys` would make, from a derivation under the same
 * graph, configs and ignored outputs (`readRunDelta`): remembered unless
 * `dirty`; a dirty task's is derived over its deps' keys in walk order.
 * Stability and kept uncached keys are the remembered verdicts. `keys` is
 * updated in place.
 */
export async function rederiveKeys(
  args: Omit<DeriveStableKeysArgs, 'keys' | 'groupKeys'>,
  keys: Map<string, string>,
  dirty: ReadonlySet<string>,
): Promise<void> {
  // Side by side, as the whole walk asks them; one that waits for its writers is not.
  if (args.probesAfterWrites === undefined)
    askProbes(
      [...keys.keys()].flatMap((id) => (dirty.has(id) ? [args.nodes.get(id)!] : [])),
      (n) => hashInputs(args, n, []),
    )
  for (const [id] of keys) {
    if (!dirty.has(id)) continue
    const node = args.nodes.get(id)!
    const upstream = synthUpstream(node, args.nodes, keys)
    keys.set(
      id,
      isGroupTask(node) && node.config.inputs === undefined
        ? computeGroupHash(node, upstream)
        : await computeTaskHash(hashInputs(args, node, upstream)),
    )
  }
}

/**
 * Positive outputs indexed by literal head, so a reader finds those its inputs
 * reach without testing each: one 9,000-task project tested 81 million pairs, 6
 * s of a plan.
 */
class ProjectOutputs {
  private readonly globs: string[] = []
  private readonly byHead = new Map<string, number[]>()
  private sorted: string[] | undefined

  add(glob: string, head: string): void {
    const key = head === '.' ? '' : head
    let at = this.byHead.get(key)
    if (at === undefined) this.byHead.set(key, (at = []))
    at.push(this.globs.length)
    this.globs.push(glob)
    this.sorted = undefined
  }

  /** The globs `inputs` reach, in the order they were added. */
  reachedBy(inputs: readonly string[]): string[] {
    const hit = new Set<number>()
    const take = (head: string) => {
      for (const i of this.byHead.get(head) ?? []) hit.add(i)
    }
    for (const raw of inputs) {
      if (raw.startsWith('!')) continue
      take('')
      const p = literalPrefix(raw)
      if (p === '') return [...this.globs]
      for (let at = p.indexOf('/'); at !== -1; at = p.indexOf('/', at + 1)) take(p.slice(0, at))
      take(p)
      const sorted = (this.sorted ??= [...this.byHead.keys()].sort())
      const from = `${p}/`
      let lo = 0
      let hi = sorted.length
      while (lo < hi) {
        const mid = (lo + hi) >> 1
        if (sorted[mid]! < from) lo = mid + 1
        else hi = mid
      }
      for (let i = lo; i < sorted.length && sorted[i]!.startsWith(from); i++) take(sorted[i]!)
    }
    return [...hit].sort((a, b) => a - b).map((i) => this.globs[i]!)
  }
}

interface GatedOutput {
  readonly projectDir: string
  readonly glob: string
  /** No reader reaches it: left out once git refuses a path. */
  readonly unread?: true
}

/**
 * The outputs a reader's inputs reach, root-relative, with project dir and
 * project-relative glob: those the gate would key the reader late over, unless
 * git ignores them (`askIgnoredOutputs`).
 */
export function gatedOutputs(
  nodes: ReadonlyMap<string, TaskNode>,
  workspaceRoot: string,
): Map<string, GatedOutput> {
  const out = new Map<string, GatedOutput>()
  // Each project's positive outputs with their literal heads, read once:
  // 1,000 projects' tasks spent 5-8 ms here re-splitting the same globs.
  const outputsOf = new Map<string, ProjectOutputs>()
  for (const n of nodes.values()) {
    const files = n.config.outputs?.files
    if (files === undefined || files.length === 0) continue
    let po = outputsOf.get(n.projectName)
    if (po === undefined) outputsOf.set(n.projectName, (po = new ProjectOutputs()))
    for (const glob of files)
      if (!glob.startsWith('!'))
        for (const alt of braceAlternatives(glob)) po.add(alt, literalPrefix(alt))
  }
  // Most projects take back the same outputs with the same entries: asked once.
  const taken = new Map<string, boolean>()
  const takenBack = (o: string, back: readonly string[]): boolean => {
    if (back.length === 0) return false
    const key = `${o}\0${back.join('\0')}`
    let is = taken.get(key)
    if (is === undefined) taken.set(key, (is = outputTakenBack(o, back)))
    return is
  }
  for (const n of nodes.values()) {
    const inputs = n.config.inputs?.files
    const outputs = outputsOf.get(n.projectName)
    // A no-op's inputs too: `**` of vx's own `build` covers the package's outputs.
    if (inputs === undefined || outputs === undefined) continue
    let back: string[] | undefined
    let rel: string | undefined
    for (const o of outputs.reachedBy(inputs)) {
      rel ??= relPosix(workspaceRoot, n.projectDir)
      back ??= inputs.filter((g) => g.startsWith('!')).map((g) => g.slice(1))
      const rooted = rel === '' ? o : `${rel}/${o}`
      if (out.has(rooted) || takenBack(o, back)) continue
      out.set(rooted, { projectDir: n.projectDir, glob: o })
    }
  }
  // A `workspaceFiles` reader reaches other projects' outputs as well, and
  // is keyed late over them unless git ignores them whole too.
  let rootedOutputs: ProjectOutputs | undefined
  const owner = new Map<string, GatedOutput>()
  for (const n of nodes.values()) {
    const ws = n.config.inputs?.workspaceFiles
    if (ws === undefined || ws.length === 0) continue
    if (rootedOutputs === undefined) {
      rootedOutputs = new ProjectOutputs()
      for (const m of nodes.values()) {
        const rel = relPosix(workspaceRoot, m.projectDir)
        for (const glob of (m.config.outputs?.files ?? []).flatMap(outputAlternatives)) {
          if (glob.startsWith('!')) continue
          const rooted = rel === '' ? glob : `${rel}/${glob}`
          if (owner.has(rooted)) continue
          owner.set(rooted, { projectDir: m.projectDir, glob })
          rootedOutputs.add(rooted, literalPrefix(rooted))
        }
        // A root output too: unasked, a reader of a root `dist` git ignores had
        // git list the whole repository after each build that wrote there.
        for (const glob of (m.config.outputs?.workspaceFiles ?? []).flatMap(outputAlternatives)) {
          if (glob.startsWith('!') || owner.has(glob)) continue
          owner.set(glob, { projectDir: workspaceRoot, glob })
          rootedOutputs.add(glob, literalPrefix(glob))
        }
      }
    }
    for (const rooted of rootedOutputs.reachedBy(ws))
      if (!out.has(rooted)) out.set(rooted, owner.get(rooted)!)
  }
  // An uncached command drops its project's listing. A folder it made that git
  // was never asked about had git list each package again in a fresh clone.
  for (const n of nodes.values()) {
    if (n.config.cache === true || !outputsOf.has(n.projectName)) continue
    const rel = relPosix(workspaceRoot, n.projectDir)
    for (const glob of (n.config.outputs?.files ?? []).flatMap(outputAlternatives)) {
      const rooted = rel === '' ? glob : `${rel}/${glob}`
      if (!glob.startsWith('!') && !out.has(rooted))
        out.set(rooted, { projectDir: n.projectDir, glob, unread: true })
    }
  }
  return out
}

/**
 * Asks git which of `gated` it ignores, beside the run's enumeration; settles
 * `files.ignoredOutputs` once that is in. Nothing gated: no spawn.
 *
 * The same spawn asks whether git ignores a new file in each directory a task
 * names outright (`namedOutright`), which was a synchronous `check-ignore` on
 * the key path. A probe git refuses (past a symlink) fails the whole spawn, so the outputs a reader reaches are
 * then asked alone and the directories later.
 */
export function askIgnoredOutputs(
  gated: ReadonlyMap<string, GatedOutput>,
  workspaceRoot: string,
  nodes: ReadonlyMap<string, TaskNode>,
): (files: GitFilesCache, git: GitEnumeration) => Promise<void> {
  const later = (files: GitFilesCache): void => {
    files.namedDirs = () => namedDirs(nodes, workspaceRoot)
  }
  if (gated.size === 0) return async (files) => later(files)
  const probesOf = (globs: readonly string[]): string[] =>
    globs.flatMap((g) => (ignoreProbes(g) ?? []).flatMap((a) => a.paths))
  const paths = probesOf([...gated.keys()])
  if (paths.length === 0) return async (files) => later(files)
  const dirs = namedDirs(nodes, workspaceRoot)
  // The run's own listing, where it covers every path asked.
  const enumeration = Promise.withResolvers<GitEnumeration>()
  const tracked = async (): Promise<readonly string[] | null> => {
    const git = await enumeration.promise
    const covered = (p: string): boolean =>
      git.scopes.some((s) => s === '.' || p === s || p.startsWith(`${s}/`))
    return paths.every(covered) ? git.tracked : null
  }
  const asked = checkIgnore(workspaceRoot, [...paths, ...dirs.map(freshProbe)], tracked).then(
    async (hit): Promise<{ hit: Set<string> | null; dirs: readonly string[] }> => {
      if (hit !== null) return { hit, dirs }
      const read = probesOf([...gated].filter(([, o]) => o.unread !== true).map(([g]) => g))
      if (read.length === 0 || read.length === paths.length + dirs.length) return { hit, dirs: [] }
      return { hit: await checkIgnore(workspaceRoot, read, tracked), dirs: [] }
    },
  )
  return async (files, git) => {
    later(files)
    enumeration.resolve(git)
    const { hit, dirs: answered } = await asked
    const whole = wholeIgnored(gated.keys(), hit, (g) => {
      const { projectDir, glob } = gated.get(g)!
      const listed = files.get(projectDir)
      return listed === undefined || listed.some((f) => taskGlob(glob).match(f))
    })
    // `gen/*` with `!gen/index.ts`: a reader takes that one, new in this run or not.
    files.ignoredOutputs = new Set(
      [...whole].filter((g) =>
        (ignoreProbes(g) ?? []).every(
          (ask) =>
            !ask.paths.some((p) => ignoredByContents(hit!, p)) ||
            ignoresAllIn(path.join(workspaceRoot, ask.dir)),
        ),
      ),
    )
    if (hit !== null && answered.length > 0)
      files.answerNewFilesIgnored(answered, (d) => hit.has(freshProbe(d)))
  }
}

/** Every directory a task's inputs name outright, root-relative, once each; none above the root. */
function namedDirs(nodes: ReadonlyMap<string, TaskNode>, workspaceRoot: string): string[] {
  const out = new Set<string>()
  const seen = new Set<string>()
  for (const n of nodes.values()) {
    if (n.config.inputs === undefined || isGroupTask(n)) continue
    const named = namedOutright(n.config)
    for (const [base, entries] of [
      [n.projectDir, named.files],
      [workspaceRoot, named.workspaceFiles],
    ] as const) {
      for (const e of entries) {
        const at = `${base}\0${e}`
        if (seen.has(at)) continue
        seen.add(at)
        const rel = relPosix(workspaceRoot, path.resolve(base, e))
        if (rel !== '' && !rel.startsWith('../') && !path.isAbsolute(rel)) out.add(rel)
      }
    }
  }
  return [...out]
}

/** `outputsOf` less what git ignores whole; the same map when it ignores none. */
function readableOutputs(
  outputsOf: ReadonlyMap<string, string[]>,
  nodes: ReadonlyMap<string, TaskNode>,
  workspaceRoot: string,
  files: GitFilesCache,
): ReadonlyMap<string, readonly string[]> {
  const ignored = files.ignoredOutputs
  if (ignored.size === 0) return outputsOf
  const dirOf = new Map<string, string>()
  for (const n of nodes.values()) dirOf.set(n.projectName, relPosix(workspaceRoot, n.projectDir))
  const out = new Map<string, readonly string[]>()
  for (const [project, outputs] of outputsOf) {
    const rel = dirOf.get(project)!
    out.set(
      project,
      outputs.filter((o) => !ignored.has(rel === '' ? o : `${rel}/${o}`)),
    )
  }
  return out
}

const probesAfterWritesOf = new WeakMap<ReadonlyMap<string, TaskNode>, ReadonlySet<string>>()
const uncoveredProbesOf = new WeakMap<ReadonlyMap<string, TaskNode>, ReadonlySet<string>>()

/**
 * `DeriveStableKeysArgs.late` for keys asked before the graph's writers ran, or
 * undefined where no probe waits. Where every writer below is cached and folded
 * by the key, no entry stands under it with an answer the writers' outputs do
 * not give: an answer taken early may be wrong and never hits wrongly.
 */
export function earlyKeysLate(
  nodes: ReadonlyMap<string, TaskNode>,
  workspaceRoot: string,
): ReadonlySet<string> | undefined {
  const late = probesAfterWrites(nodes, workspaceRoot)
  if (late.size === 0) return undefined
  const uncovered = probesAfterWrites(nodes, workspaceRoot, true)
  return uncovered.size < late.size ? uncovered : undefined
}

/**
 * `late` with the `missed` tasks and all above them: built on one that no store
 * holds, a task is held by none either, and asking its commands early only
 * asks them twice (a first build asked each `npm --version` again).
 * `asked`, the workspace commands this run has answers of, cost nothing more:
 * a task with no other command is not late, only in `above`.
 */
export function lateAbove(
  nodes: ReadonlyMap<string, TaskNode>,
  late: ReadonlySet<string>,
  missed: Iterable<string>,
  asked: ReadonlySet<string> = new Set(),
): { late: ReadonlySet<string>; above: ReadonlySet<string> } {
  const above = new Set(missed)
  if (above.size === 0) return { late, above }
  const all = new Set(late)
  for (const id of topoOrder(nodes)) {
    const node = nodes.get(id)!
    if (!node.deps.some((d) => above.has(d))) continue
    above.add(id)
    const { runtime, workspaceRuntime } = node.config.inputs ?? {}
    if ((runtime?.length ?? 0) > 0 || workspaceRuntime?.some((c) => !asked.has(c)) === true)
      all.add(id)
  }
  return { late: all, above }
}

/**
 * Tasks whose `inputs.runtime` / `workspaceRuntime` probes may read what an
 * upstream writes this run. A probe may read anywhere, so an answer taken
 * before the writer ran is the previous run's. Such a task is never stable,
 * and its probes are answered after its upstream ran.
 *
 * A writer is any upstream that may write (`commandWriteReach`) or declares
 * outputs; `early` leaves out those cached and folded, transitively
 * (`earlyKeysLate`).
 *
 * Once per graph: every pass asks the same map.
 */
export function probesAfterWrites(
  nodes: ReadonlyMap<string, TaskNode>,
  workspaceRoot: string,
  early = false,
): ReadonlySet<string> {
  const memos = early ? uncoveredProbesOf : probesAfterWritesOf
  const memo = memos.get(nodes)
  if (memo !== undefined) return memo
  const late = new Set<string>()
  memos.set(nodes, late)
  const probes = (n: TaskNode): boolean =>
    (n.config.inputs?.runtime?.length ?? 0) > 0 ||
    (n.config.inputs?.workspaceRuntime?.length ?? 0) > 0
  let anyProbe = false
  for (const n of nodes.values()) {
    if (probes(n)) {
      anyProbe = true
      break
    }
  }
  if (!anyProbe) return late
  // A sandbox with no write grant still writes the declared outputs. A
  // claimed root file is only writable where `commandWriteReach` is not
  // 'none' already (`mayWriteFingerprint`).
  const writers = new Set<string>()
  for (const n of nodes.values()) {
    if (
      commandWriteReach(n, workspaceRoot, []) !== 'none' ||
      (n.config.outputs?.files.length ?? 0) > 0 ||
      (n.config.outputs?.workspaceFiles?.length ?? 0) > 0
    )
      writers.add(n.id)
  }
  const nodeOf = (id: string): TaskNode => nodes.get(id)!
  // Any writer runs before the task; one its key does not fold does.
  const writerBelow = new Set<string>()
  const unfoldedBelow = new Set<string>()
  for (const id of topoOrder(nodes)) {
    const node = nodes.get(id)!
    let writer = false
    let unfolded = false
    // No filter and no order-only edge: the key folds every dependency.
    const foldsAll = node.orderOnly === undefined && node.config.inputs?.tasks === undefined
    let folds: Set<string> | undefined
    for (const dep of node.deps) {
      if (!nodes.has(dep)) continue
      const depWrites = writerBelow.has(dep) || writers.has(dep)
      if (depWrites) writer = true
      if (unfolded || !depWrites) continue
      const folded =
        foldsAll || (folds ??= new Set(foldedDeps(node, nodeOf).map((c) => c.node.id))).has(dep)
      // An uncached writer's writes are not a function of its key.
      const covers = folded && (!writers.has(dep) || (early && nodeOf(dep).config.cache === true))
      unfolded = covers ? unfoldedBelow.has(dep) : true
    }
    if (writer) writerBelow.add(id)
    if (unfolded) unfoldedBelow.add(id)
    if (unfolded && probes(node)) late.add(id)
  }
  return late
}

/**
 * Does this task's key fold the dependency's? What `computeTaskHash` folds; an
 * group folds every keyed member. A no-op task has its filter: read as
 * folding everything, its `tasks: []` hid a cached rewriter and its reader
 * restored the pre-rewrite key.
 */
export function foldedBy(
  node: TaskNode,
  upstream: TaskOutcome[],
  keyById: ReadonlyMap<string, string>,
): (dep: string) => boolean {
  const filter = node.config.inputs?.tasks
  if (filter === undefined) return (dep) => keyById.has(dep)
  const hashes = new Set(
    filterUpstreamHashes(upstream, filter, node.projectName, node.id, standInsOf(node)).map(
      ([, h]) => h,
    ),
  )
  return (dep) => {
    const h = keyById.get(dep)
    return h !== undefined && hashes.has(h)
  }
}

/**
 * Synthetic upstream outcomes for key derivation (`keyedOutcome`).
 */
function synthUpstream(
  node: TaskNode,
  nodes: Map<string, TaskNode>,
  keyById: Map<string, string>,
): TaskOutcome[] {
  const out: TaskOutcome[] = []
  for (const dep of node.deps) {
    const depNode = nodes.get(dep)
    if (!depNode) continue
    out.push(keyedOutcome(depNode, keyById.get(dep)))
  }
  return keyUpstream(node, out)
}

/**
 * Does any transitive-upstream producer whose outputs could land where this
 * task reads make its key preliminary? Producers are pre-folded by
 * `deriveStableKeys`, so one behind a no-output intermediate is caught.
 * - Project-relative inputs read this project's dir, so only a same-project
 *   `outputs.files` producer reaches them (boundaries are hard).
 * - `inputs.workspaceFiles` is boundary-free: any project's `outputs.files` or
 *   any `outputs.workspaceFiles` may reach it. Unstable means no prefetch and
 *   no probe reuse; execute-task keys lazily after the upstream ran. When in
 *   doubt, unstable.
 */
export function dependsOnSiblingOutputs(
  node: TaskNode,
  upstreamOutputProjects: ProjectNames,
  hasWsOutputUpstream: boolean,
  dirByProject?: ReadonlyMap<string, string>,
  sameProject?: {
    /** The producers whose writes may land anywhere in their project. */
    wide: ProjectNames | undefined
    /** Each project's declared `outputs.files`, over all its tasks. */
    outputsOf: ReadonlyMap<string, readonly string[]>
    /** The same less what git ignores whole: no key reads those. */
    readableOf?: ReadonlyMap<string, readonly string[]>
    /** Whether a key naming the folder, root-relative or of the project, reads it from disk. */
    fromDisk?: FromDisk
    /** `DeriveStableKeysArgs.fetchOnly`. */
    fetchOnly?: boolean | undefined
    /** `readerLinks`. */
    links?: ReadonlyMap<string, string> | undefined
    /** One derivation's answers: its outputs and dirs stay as they are. */
    reached?: ReachedOutputs
  },
): boolean {
  const declared = node.config.inputs
  // A task with no inputs has no key to take up front.
  if (declared === undefined) return false
  // A task that reads no file of its project and writes none there (a server
  // keyed on `files: []` behind another server in its project) is out of any
  // sibling's reach: that chain booted both servers on a warm run.
  const ownFiles = declared.files.length > 0 || (node.config.outputs?.files?.length ?? 0) > 0
  if (ownFiles && upstreamOutputProjects.has(node.projectName)) {
    // A same-project producer with all writes declared reaches these inputs
    // only where the globs meet: `test` over `src/**` after `build` writing
    // `dist/**` keys the same either way (classing it unstable hashed every
    // such key twice more at 5,000 projects). Undeclared writes, and an
    // unfolded rewriter, stay project-wide.
    if (sameProject === undefined || sameProject.wide?.has(node.projectName) === true) return true
    const inputs = declared.files
    const outputs = sameProject.outputsOf.get(node.projectName) ?? []
    if (outputs.length === 0) return true
    const { fromDisk } = sameProject
    const walked = fromDisk && ((folder: string) => fromDisk(node.projectDir, folder))
    if (readsOutputOf(node.projectName, inputs, outputs, sameProject, walked)) return true
    // Nor where it writes inside another task's tree: restored ahead of that
    // producer, it raced the producer's clean and extract (invariant 2,
    // docs/design/overlapping-outputs-2026-09.md). `outputsOf` holds this
    // task's own globs; set them aside once.
    const own = node.config.outputs?.files ?? []
    if (own.length > 0 && sameProject.fetchOnly !== true) {
      const others = outputs.filter((o) => !o.startsWith('!'))
      for (const g of own) {
        const i = others.indexOf(g)
        if (i !== -1) others.splice(i, 1)
      }
      if (others.length > 0 && workspaceInputsReach(own, others.map(literalPrefix))) return true
    }
  }
  // A root-anchored output ignores boundaries, so it can land in this task's
  // own dir, where a project-relative input reads it; neither other clause sees
  // that. That gap was a real stale hit (`pkgs/app/gen/**` written, `gen/**`
  // read by app), so a workspace-output producer upstream makes the key
  // preliminary, but for one whose folder is no task's (`rootOutputReach`).
  if (hasWsOutputUpstream) return true
  const wsInputs = throughReaderLinks(declared.workspaceFiles ?? [], sameProject?.links)
  if (wsInputs.length > 0 && upstreamOutputProjects.size > 0) {
    // Without dirs, a workspace reader over any producer is preliminary; with
    // them, only one whose globs reach a producer's directory. Turbo-mapped
    // `globalDependencies` root literals reach no package (medusa: 83 tasks
    // hashed twice).
    if (dirByProject === undefined) return true
    // A producer with all writes declared reaches the reader only where its
    // outputs meet the globs, and not through an output git ignores whole that
    // no entry names: vueuse's readers keyed late over an ignored `index.json`.
    // Undeclared writes: the whole project dir.
    const answers =
      sameProject?.reached === undefined ? undefined : reachOf(sameProject.reached, wsInputs)
    for (const p of upstreamOutputProjects) {
      const wide = sameProject === undefined || sameProject.wide?.has(p) === true
      const known = wide ? answers?.wide : answers?.declared
      let reached = known?.get(p)
      if (reached === undefined) {
        reached = reachesOutputsOf(p, wsInputs, dirByProject, wide ? undefined : sameProject)
        known?.set(p, reached)
      }
      if (reached) return true
    }
  }
  return false
}

/** Whether `wsInputs` reach project `p`'s declared outputs, or its whole dir without `declared`. */
function reachesOutputsOf(
  p: string,
  wsInputs: readonly string[],
  dirByProject: ReadonlyMap<string, string>,
  declared:
    | {
        outputsOf: ReadonlyMap<string, readonly string[]>
        readableOf?: ReadonlyMap<string, readonly string[]>
        fromDisk?: FromDisk
      }
    | undefined,
): boolean {
  const d = dirByProject.get(p)
  if (d === undefined) return true
  const outputs = declared?.outputsOf.get(p)
  if (outputs === undefined || outputs.length === 0) return workspaceInputsReach(wsInputs, [d])
  const rooted = (o: string): string => (d === '' || d === '.' ? o : `${d}/${o}`)
  const all = outputs.filter((o) => !o.startsWith('!')).map(rooted)
  const readable = (declared!.readableOf?.get(p) ?? outputs)
    .filter((o) => !o.startsWith('!'))
    .map(rooted)
  const { fromDisk } = declared!
  const rel = rooted('')
  const walked =
    fromDisk &&
    ((folder: string) => folder.startsWith(rel) && fromDisk(d, folder.slice(rel.length)))
  const heads = withNamedIgnored(wsInputs, all, readable, walked).map(literalPrefix)
  // None left: `*.json` at the root, which starts nowhere, reaches none either.
  return heads.length > 0 && workspaceInputsReach(wsInputs, heads)
}

/**
 * Per `workspaceFiles` list, which projects' outputs it reaches: thousands of
 * tasks name one root file, and each asked every package below it again.
 */
export type ReachedOutputs = Map<
  string,
  { declared: Map<string, boolean>; wide: Map<string, boolean> }
>

function reachOf(memo: ReachedOutputs, wsInputs: readonly string[]) {
  const key = wsInputs.join('\0')
  let of = memo.get(key)
  if (of === undefined) memo.set(key, (of = { declared: new Map(), wide: new Map() }))
  return of
}

/**
 * Per project's readable outputs and `!` list, the heads of those it leaves: a
 * project's tasks mostly share one list, and each asked every output against
 * every `!` of it (2,000 test tasks with 6 exclusions: 25 s of a cached run).
 */
const headsLeft = new WeakMap<readonly string[], Map<string, readonly string[]>>()

function readsOutputOf(
  project: string,
  inputs: readonly string[],
  outputs: readonly string[],
  sameProject: { readableOf?: ReadonlyMap<string, readonly string[]> },
  walked: ((folder: string) => boolean) | undefined,
): boolean {
  // An output the reader's own `!` inputs take back whole is not in its key,
  // nor one git ignores whole (a key reads only what git lists), unless an
  // entry starts inside it, or at a folder above it read from disk (`ignoredReach`
  // in cache/inputs.ts).
  const readable = withNamedIgnored(
    inputs,
    outputs,
    sameProject.readableOf?.get(project) ?? outputs,
    walked,
  )
  const back = inputs.filter((g) => g.startsWith('!')).map((g) => g.slice(1))
  let byBack = headsLeft.get(readable)
  if (byBack === undefined) headsLeft.set(readable, (byBack = new Map()))
  const key = `${readable.length}\0${back.join('\0')}`
  let heads = byBack.get(key)
  if (heads === undefined) {
    // A `!` output takes files away: it adds nothing a key could read.
    const reach = readable.filter((o) => !o.startsWith('!') && !outputTakenBack(o, back))
    byBack.set(key, (heads = reach.map(literalPrefix)))
  }
  return heads.length > 0 && workspaceInputsReach(inputs, heads)
}

/**
 * Whether `node` names a folder it reads from disk that an output git ignores
 * lies below: its key waits where a dependency writes there (`withNamedIgnored`).
 */
export function readsIgnoredFromDisk(
  node: TaskNode,
  { workspaceRoot, gitFilesCache }: { workspaceRoot: string; gitFilesCache: GitFilesCache },
): boolean {
  const { ignoredOutputs } = gitFilesCache
  if (ignoredOutputs.size === 0) return false
  const { files = [], workspaceFiles = [] } = node.config.inputs ?? {}
  return (
    [
      [node.projectDir, files],
      [workspaceRoot, workspaceFiles],
    ] as const
  ).some(([dir, globs]) => {
    const rel = relPosix(workspaceRoot, dir)
    return positiveStarts(globs).some((p) => {
      if (p === '') return false
      const above = rel === '' ? `${p}/` : `${rel}/${p}/`
      for (const o of ignoredOutputs)
        if (braceAlternatives(o).some((a) => literalPrefix(a).startsWith(above)))
          return readsFromDisk(dir, p, gitFilesCache)
      return false
    })
  })
}

/** Where each positive glob starts, per brace alternative. */
const positiveStarts = (globs: readonly string[]): string[] =>
  globs.filter((g) => !g.startsWith('!')).flatMap((g) => braceAlternatives(g).map(literalPrefix))

/** Whether a key whose input starts at `folder`, in the folder `dir`, reads it from disk. */
type FromDisk = (dir: string, folder: string) => boolean

/** Per project's outputs, those git ignores whole with the head of each brace alternative. */
const ignoredHeads = new WeakMap<
  readonly string[],
  {
    of: readonly string[]
    size: number
    heads: readonly { o: string; ats: readonly string[] }[]
  }
>()

/**
 * `readable`, plus each output git ignores whole that a positive entry of
 * `inputs` starts inside: its literal prefix at or below the output's, per
 * brace alternative of each. So is one below an entry's folder that the key
 * reads from disk (`walked`): `src/gen/**`, where all that lies in `src/gen` is
 * the generated file git ignores by its name. The key was taken before it was
 * written, so the task was never saved on a fresh machine.
 */
function withNamedIgnored(
  inputs: readonly string[],
  outputs: readonly string[],
  readable: readonly string[],
  walked?: (folder: string) => boolean,
): readonly string[] {
  if (readable.length === outputs.length) return readable
  // Each brace alternative on its own, as the key walks them: `{dist,src}/**`
  // starts inside an ignored `dist` as `dist/**` does. The inputs' heads and
  // the ignored outputs' are each read once, not once a pair.
  const starts = positiveStarts(inputs)
  let ignored = ignoredHeads.get(outputs)
  if (ignored === undefined || ignored.of !== readable || ignored.size !== outputs.length) {
    const seen = new Set(readable)
    const heads = outputs
      .filter((o) => !seen.has(o))
      .map((o) => ({
        o,
        ats: braceAlternatives(o)
          .map(literalPrefix)
          .filter((at) => at !== ''),
      }))
    ignored = { of: readable, size: outputs.length, heads }
    ignoredHeads.set(outputs, ignored)
  }
  const named = ignored.heads
    .filter(({ ats }) =>
      ats.some((at) =>
        starts.some(
          (p) =>
            p === at ||
            p.startsWith(`${at}/`) ||
            (p !== '' && at.startsWith(`${p}/`) && walked?.(p) === true),
        ),
      ),
    )
    .map(({ o }) => o)
  return named.length === 0 ? readable : [...readable, ...named]
}

/**
 * Can a positive `workspaceFiles` entry match a path in one of `dirs`? Its
 * reach is its literal prefix (segments before the first glob); it reaches a
 * dir when either is the other's ancestor or equal. No prefix (`**\/*`) reaches
 * everything. Conservative on unknown spellings.
 */
export function workspaceInputsReach(
  workspaceFiles: readonly string[],
  dirs: readonly string[],
): boolean {
  for (const raw of workspaceFiles) {
    if (raw.startsWith('!')) continue
    const prefix = literalPrefix(raw)
    if (prefix === '') {
      // `*.json` matches where it starts and in no folder below.
      if (oneLevel(raw) && dirs.every((d) => d.includes('/'))) continue
      return true
    }
    for (const dir of dirs) {
      if (dir === '' || dir === '.') return true
      if (prefix === dir || prefix.startsWith(`${dir}/`) || dir.startsWith(`${prefix}/`))
        return true
    }
  }
  return false
}

/** Whether a glob names files of one folder alone: a wildcard with no `/` and no `**`. */
const oneLevel = (glob: string): boolean => {
  const g = normalizeGlob(glob)
  return !g.includes('/') && !g.includes('**') && !isLiteralPattern(g)
}

/** A glob's leading literal segments, `''` when its first holds a wildcard. */
export function literalPrefix(glob: string): string {
  let prefix = literalPrefixes.get(glob)
  if (prefix !== undefined) return prefix
  const literal: string[] = []
  for (const seg of normalizeGlob(glob).replace(/\/+$/, '').split('/')) {
    if (!isLiteralPattern(seg)) break
    literal.push(seg)
  }
  literalPrefixes.set(glob, (prefix = literal.join('/')))
  return prefix
}

/** Per glob string, which the configs bound: every task repeats a few. */
const literalPrefixes = new Map<string, string>()

/** What the stability gate reads of a set of project names. */
interface ProjectNames extends Iterable<string> {
  has(name: string): boolean
  readonly size: number
}

/** Every project of the graph, numbered, so a set of them is a bitset. */
class ProjectIndex {
  readonly names: string[] = []
  readonly indexOf = new Map<string, number>()
  readonly words: number

  constructor(nodes: Map<string, TaskNode>) {
    for (const node of nodes.values()) {
      if (this.indexOf.has(node.projectName)) continue
      this.indexOf.set(node.projectName, this.names.length)
      this.names.push(node.projectName)
    }
    this.words = (this.names.length + 31) >>> 5
  }

  empty(): ProjectSet {
    return new ProjectSet(this, new Uint32Array(this.words))
  }
}

class ProjectSet implements ProjectNames {
  constructor(
    private readonly index: ProjectIndex,
    private readonly bits: Uint32Array,
  ) {}

  add(name: string): void {
    const i = this.index.indexOf.get(name)!
    this.bits[i >>> 5]! |= 1 << (i & 31)
  }

  addAll(other: ProjectSet): void {
    for (let w = 0; w < this.bits.length; w++) this.bits[w]! |= other.bits[w]!
  }

  copy(): ProjectSet {
    return new ProjectSet(this.index, this.bits.slice())
  }

  or(other: ProjectSet): ProjectSet {
    const bits = this.bits.slice()
    for (let w = 0; w < bits.length; w++) bits[w]! |= other.bits[w]!
    return new ProjectSet(this.index, bits)
  }

  has(name: string): boolean {
    const i = this.index.indexOf.get(name)
    return i !== undefined && (this.bits[i >>> 5]! & (1 << (i & 31))) !== 0
  }

  get size(): number {
    let n = 0
    for (const word of this.bits) {
      let v = word
      while (v !== 0) {
        v &= v - 1
        n++
      }
    }
    return n
  }

  *[Symbol.iterator](): Iterator<string> {
    for (let i = 0; i < this.index.names.length; i++) {
      if ((this.bits[i >>> 5]! & (1 << (i & 31))) !== 0) yield this.index.names[i]!
    }
  }
}

/** A union that shares its first set until another one would change it. */
class Union {
  private set: ProjectSet | undefined
  private owned = false

  constructor(private readonly index: ProjectIndex) {}

  addAll(other: ProjectSet): void {
    if (this.set === undefined) this.set = other
    else if (this.set !== other) this.own().addAll(other)
  }

  add(name: string): void {
    if (this.set?.has(name) !== true) this.own().add(name)
  }

  result(): ProjectSet | undefined {
    return this.set
  }

  private own(): ProjectSet {
    if (!this.owned) {
      this.set = this.set === undefined ? this.index.empty() : this.set.copy()
      this.owned = true
    }
    return this.set!
  }
}

export function topoOrder(nodes: ReadonlyMap<string, TaskNode>): string[] {
  const indegree = new Map<string, number>()
  const dependents = new Map<string, string[]>()
  for (const node of nodes.values()) {
    indegree.set(node.id, node.deps.length)
    for (const dep of node.deps) {
      const list = dependents.get(dep)
      if (list) list.push(node.id)
      else dependents.set(dep, [node.id])
    }
  }
  // Kahn's with a head pointer: `queue.shift()` reindexes the array, O(N²) on a
  // big graph. `out` doubles as the queue.
  const out: string[] = []
  for (const [id, deg] of indegree) if (deg === 0) out.push(id)
  for (let head = 0; head < out.length; head++) {
    for (const d of dependents.get(out[head]!) ?? []) {
      const rem = (indegree.get(d) ?? 0) - 1
      indegree.set(d, rem)
      if (rem === 0) out.push(d)
    }
  }
  return out
}
