// Planning: walk the task graph, compute every task's cache key, and
// probe the cache to predict what would happen if `vx run` actually
// ran. Used by `--dry`.
//
// No TASK execution happens: no task spawn, no cleanOutputs, no
// restoreOutputs. Cache probing uses the byte-free `cache.has()`
// existence probe (a remote layer answers it its own way — no
// artifact download, no local ingest), so the plan is read-only — with
// one deliberate exception: `inputs.runtime` / `workspaceRuntime`
// probe commands DO run, because predicting a task's key requires
// resolving them (same as a real run). Keep runtime inputs
// side-effect-free pure probes.

import type { CacheLayer, CachePolicy, GitFilesCache } from '../cache/index.js'
import { cachesNothing, FULL_CACHE_POLICY, networkConcurrency } from '../cache/index.js'
import { ranNoCache, shownCommand } from '../report/index.js'
import {
  idleServers,
  idOfTask,
  isGroupTask,
  isKeyFailed,
  isTwin,
  markKeyFailed,
  runGraph,
  type TaskNode,
  type TaskOutcome,
} from '../graph/index.js'
import type { AffectedReason } from './affected-tasks.js'
import type { HistoryProvider } from '../history/index.js'
import { hostPlatform } from '../exec/index.js'
import { braceAlternatives, normalizeGlob, relPosix, secretMask } from '../util/index.js'
import {
  dependsOnSiblingOutputs,
  foldedBy,
  literalPrefix,
  topoOrder,
  workspaceInputsReach,
} from './stable-keys.js'
import {
  askProbes,
  type ComputeHashArgs,
  computeGroupKey,
  computeTaskHash,
  keyOf,
} from './task-hash.js'
import { madeKey } from './made-key.js'
import { dependedOn, keyedByOutputs, keyedOutcome, keylessServer, keyUpstream } from './upstream.js'

export type CacheStatus =
  | 'hit-local' // entry exists in local cache
  | 'hit-remote' // entry exists in the remote layer (would be fetched)
  | 'miss' // caching enabled but no entry — would execute
  | 'no-cache' // task opts out of caching (no `cache: true`) or --no-cache
  | 'group' // no `exec`; just an aggregator
  | 'not-started' // a server every dependant of which restores early: the run never spawns it
  | 'fails' // no key (an `inputs.runtime` command that fails): the run fails it before its command
  | 'skipped' // `exec.platforms` leave this machine out, or a task it depends on fails or is skipped

export interface PlannedTask {
  node: TaskNode
  hash: string
  cacheStatus: CacheStatus
  /** Sorted task ids this task depends on (same as TaskNode.deps). */
  deps: readonly string[]
  /** The command as the run would run it, a requested task's with the args after `--`; absent on a group. */
  command?: string
  /** Set when `command` carries args forwarded after `--`. */
  forwarded?: true
  /**
   * The task's typical executed duration (wall-clock p50 over its recent
   * non-hit runs in the local cache.db), when history exists. Attached to
   * every real task so a would-run task can show what it usually costs.
   */
  p50Ms?: number
  /**
   * Name of the executor this task would be PLACED on. Attached only when
   * the workspace declares more than one executor — with a single one every
   * line would carry the same label and say nothing — except `'noop'`: a
   * remote-only task no remote executor takes, which the run skips. Absent for group tasks
   * and persistent tasks, which never reach an executor.
   */
  executor?: string
  /**
   * `'deferred'` when this task's outputs would stay in the remote store
   * (`--cache-download=none` / `toplevel`). Attached only when it is TRUE — an
   * eager task is the default and saying so on every line says nothing.
   */
  download?: 'deferred'
  /** A remote hit's stored size, when the remote said it: what restoring it downloads. */
  remoteBytes?: number
  /** Why `--affected` kept this requested task; absent without `--affected` and on a dependency it pulled in. */
  affected?: AffectedReason
  /** A `skipped` task's own platforms, and this machine's. */
  otherPlatform?: { readonly needs: readonly string[]; readonly host: string }
  /** A `skipped` task's root: the task it depends on that fails or is off this machine's platform. */
  blockedBy?: string
}

/**
 * Time prediction over the plan: what would this run cost? Derived purely
 * from recorded history (each task's p50) — cache hits and groups cost 0
 * (a restore is a tar extract, near-instant next to execution).
 */
export interface PlanPrediction {
  /**
   * Predicted wall-clock: the longest dependency chain of would-run cost, or
   * this machine's share of the work spread over its workers when longer.
   */
  wallMs: number
  /** Total predicted execution across would-run tasks (the CPU-time story). */
  workMs: number
  /** Would-run tasks with NO history — their cost is unknown and counted as
   *  0, so wallMs/workMs are lower bounds when this is > 0. */
  unknownCount: number
  /** The would-run tasks with history along the longest chain,
   *  dependencies first; empty when nothing with history would run. */
  criticalPath: string[]
}

export interface RunPlan {
  tasks: PlannedTask[]
  /** Present when a history provider was available and usable. */
  predicted?: PlanPrediction
  /**
   * Requested task specs that matched no project. Non-empty means the
   * plan was abandoned: planning what WOULD run is meaningless when the
   * equivalent `vx run` would refuse to start.
   */
  unresolvedTasks?: readonly string[]
  /** What `vx run` appends to that refusal: the nearest declared names, or how to declare one. */
  unresolvedHint?: string
  /** Set when `--affected` left nothing to run: the line the run would print, and why. */
  noneAffected?: string
  /**
   * Producers `--cache-download` WANTED to defer but could not, mapped to why.
   * Without this the gate is invisible: a user asks for `--cache-download=none`,
   * gets no deferral, and has nothing to read. Empty/absent under
   * `--cache-download=all`, which defers nothing by definition.
   */
  downloadDowngrades?: ReadonlyArray<{ taskId: string; reason: string }>
}

export interface PlanArgs {
  nodes: Map<string, TaskNode>
  /** Per-task `--cache-download` decision, when the policy is not `all`. */
  downloadOf?: (id: string) => 'eager' | 'deferred' | 'never' | undefined
  /** See `RunPlan.downloadDowngrades`. */
  downloadDowngrades?: ReadonlyArray<{ taskId: string; reason: string }>
  workspaceRoot: string
  cache: CacheLayer
  cachePolicy?: CachePolicy
  forwardArgs?: readonly string[] | undefined
  nestedDirsByProject: Map<string, string[]>
  gitFilesCache?: GitFilesCache
  hashCache?: import('./task-hash.js').HashCache
  /** When provided, per-task p50s are attached and `RunPlan.predicted` is
   *  computed. Failing open: a history error yields a plan without them. */
  history?: HistoryProvider
  /** Tasks this machine runs at once: what `predicted.wallMs` spreads its work over. */
  concurrency?: number
  /** Placement lookup (`placement.ts`): >1 executor declared, or a `noop` task. */
  executorOf?: (id: string) => string | undefined
  /**
   * The tasks the run's short-circuit would restore ahead of their deps on
   * a hit (stable key, no workspace-output reach). A server whose every
   * dependant is one of those and a hit, local or remote, is never spawned:
   * the run holds it for the remote's answer (`held-servers.ts`).
   */
  restorable?: ReadonlySet<string>
  /**
   * The tasks the run finds cached once the ones before them ended, given the
   * ones it restores ahead of them (`late-servers.ts`).
   */
  lateHits?: (restoreTier: ReadonlySet<string>) => Promise<readonly string[]>
  /** Tasks whose `exec.platforms` leave this machine out (`placement.ts`), each → its platforms. */
  otherPlatform?: ReadonlyMap<string, readonly string[]>
}

/**
 * Walk the task graph in topological order and produce a `RunPlan`.
 * We piggyback on the existing `runGraph` scheduler with a planning
 * `execute` closure — gets us topo ordering + upstream propagation
 * for free. Concurrency is capped at 1 because planning is fast and
 * sequential is easier to reason about.
 *
 * For each node we compute the cache key (same key the real run
 * would) and probe `cache.has(hash)` to decide hit vs miss. The probe
 * is a pure existence check — no artifact bytes move, no accessed_at
 * bump, no remote download/ingest.
 */
export async function plan(args: PlanArgs): Promise<RunPlan> {
  const cacheStatusById = new Map<string, CacheStatus>()
  const remoteBytesById = new Map<string, number>()
  // Keyed first, probed after: a remote that can batch (`hasMany`) is
  // asked once for every key, one that cannot is asked per key.
  const probed = new Map<string, string>()
  const depended = dependedOn(args.nodes.values())
  const hashArgsOf = (node: TaskNode, upstream: TaskOutcome[]): ComputeHashArgs => ({
    node,
    upstream,
    workspaceRoot: args.workspaceRoot,
    cache: args.cache,
    forwardArgs: args.forwardArgs,
    nestedProjectDirs: args.nestedDirsByProject.get(node.projectName) ?? [],
    ...(args.gitFilesCache !== undefined ? { gitFilesCache: args.gitFilesCache } : {}),
    ...(args.hashCache !== undefined ? { hashCache: args.hashCache } : {}),
  })
  askProbes(args.nodes.values(), (n) => hashArgsOf(n, []))

  const outcomes = await runGraph({
    nodes: args.nodes,
    concurrency: 1,
    // A plan's keys and probes do not depend on the order it walks in, so
    // it ranks nothing: the default ranking's closure over every task was
    // ~30 ms of a 1,000-project `--dry`.
    strategy: 'ready-order',
    execute: async (node, live) => {
      const upstream = keyUpstream(node, live)
      const hashArgs = hashArgsOf(node, upstream)
      if (isGroupTask(node)) {
        cacheStatusById.set(node.id, 'group')
        return keyedOutcome(node, await keyOf(computeGroupKey(hashArgs)))
      }

      const hash = keylessServer(node, depended)
        ? undefined
        : await keyOf(computeTaskHash(hashArgs))

      // Prediction keys off READS: a no-read policy re-executes every task, so
      // nothing is probed. Whether that run is a miss or no cache at all is the
      // WRITE axes': `--force` and `--cache-policy=local:w` save what they run,
      // and the plan called them `no-cache`, the label a task with no `cache:
      // true` gets. The probe below routes through the policy-aware cache
      // layer, which itself respects read gating.
      const policy = args.cachePolicy ?? FULL_CACHE_POLICY
      const reads = policy.localRead || policy.remoteRead
      let status: CacheStatus
      if (
        hash === undefined ||
        ranNoCache(cachesNothing(policy) ? { node, cache: { off: true } } : { node })
      ) {
        status = 'no-cache'
      } else if (!reads) {
        status = 'miss'
      } else {
        probed.set(node.id, hash)
        return keyedOutcome(node, hash)
      }
      cacheStatusById.set(node.id, status)
      const o = keyedOutcome(node, hash)
      // As its last run left them: the plan runs nothing.
      if (hash !== undefined && keyedByOutputs(node))
        o.made = await keyOf(madeKey({ ...hashArgs, run: args }, hash))
      return o
    },
  })
  if (probed.size > 0) {
    const infos = await args.cache.remoteHasMany?.([...new Set(probed.values())])
    // Asked at once, as a run pulls: in series, a remote that cannot batch
    // cost its round-trip, or its timeout, once per key.
    const pending = [...probed]
    let next = 0
    const one = async (): Promise<void> => {
      while (next < pending.length) {
        const [id, hash] = pending[next++]!
        const where = await args.cache.has(hash)
        cacheStatusById.set(
          id,
          where === null ? 'miss' : where === 'remote' ? 'hit-remote' : 'hit-local',
        )
        const size = where === 'remote' ? infos?.get(hash)?.size : undefined
        if (size !== undefined) remoteBytesById.set(id, size)
      }
    }
    await Promise.all(Array.from({ length: Math.min(pending.length, networkConcurrency()) }, one))
  }

  for (const id of keyedAfterRebuild(args.nodes, args.workspaceRoot, cacheStatusById))
    cacheStatusById.set(id, 'miss')

  if (args.restorable !== undefined) {
    const restoreTier = new Set([...args.restorable].filter((id) => isHit(cacheStatusById.get(id))))
    for (const id of (await args.lateHits?.(restoreTier)) ?? [])
      if (isHit(cacheStatusById.get(id))) restoreTier.add(id)
    const dependents = new Map<string, string[]>()
    for (const node of args.nodes.values())
      for (const dep of node.deps) {
        const ds = dependents.get(dep)
        if (ds === undefined) dependents.set(dep, [node.id])
        else ds.push(node.id)
      }
    for (const id of idleServers(args.nodes, dependents, restoreTier))
      cacheStatusById.set(id, 'not-started')
  }

  // A task whose key could not be derived fails the run, so the plan is
  // marked (`isKeyFailed`) and `--dry` exits 1; the scheduler printed the
  // run's own line for each.
  const failed = [...outcomes.values()].some(isKeyFailed)
  const mark = (p: RunPlan): RunPlan => (failed ? markKeyFailed(p) : p)
  const skips = platformSkips(args.nodes, args.otherPlatform)
  const tasks: PlannedTask[] = []
  // One look at the environment for the plan, not one per task.
  const mask = secretMask([process.env])
  const masked = (command: string): string => mask?.mask(command) ?? command
  for (const id of args.nodes.keys()) {
    const o = outcomes.get(id)
    const node = args.nodes.get(id)
    if (!o || !node || isTwin(node)) continue
    const executor = args.executorOf?.(id)
    const skip =
      skips.get(id) ??
      (o.status === 'skipped' && o.blockedBy !== undefined
        ? { blockedBy: idOfTask(args.nodes.get(o.blockedBy)!) }
        : undefined)
    tasks.push({
      node,
      hash: o.hash ?? '',
      cacheStatus:
        skip !== undefined
          ? 'skipped'
          : isKeyFailed(o)
            ? 'fails'
            : (cacheStatusById.get(id) ?? 'no-cache'),
      deps: tasksOf(node, args.nodes),
      ...(node.config.exec !== undefined
        ? { command: shownCommand(node, args.forwardArgs ?? [], masked) }
        : {}),
      ...(node.requested && node.config.exec !== undefined && (args.forwardArgs?.length ?? 0) > 0
        ? { forwarded: true as const }
        : {}),
      ...(executor !== undefined ? { executor } : {}),
      ...(args.downloadOf?.(id) === 'deferred' ? { download: 'deferred' as const } : {}),
      ...(remoteBytesById.has(id) ? { remoteBytes: remoteBytesById.get(id)! } : {}),
      ...skip,
    })
  }

  if (args.history !== undefined) {
    try {
      const realIds = tasks.filter((t) => t.cacheStatus !== 'group').map((t) => t.node.id)
      const p50s =
        args.history.p50sFor !== undefined
          ? await args.history.p50sFor(realIds)
          : new Map(
              [...(await args.history.loadFor(realIds))].flatMap(([id, h]) =>
                h.p50DurationMs === undefined ? [] : [[id, h.p50DurationMs] as const],
              ),
            )
      for (const t of tasks) {
        const p50 = p50s.get(t.node.id)
        if (p50 !== undefined) t.p50Ms = p50
      }
      return mark({
        tasks,
        predicted: predictPlan(tasks, args.concurrency ?? Infinity),
        ...downgradeField(args),
      })
    } catch {
      // Failing open: prediction is a nicety — a broken history read must
      // never break `--dry`.
    }
  }
  return mark({ tasks, ...downgradeField(args) })
}

/** `node`'s deps, a twin's named by its task: the plan shows each task once. */
function tasksOf(node: TaskNode, nodes: ReadonlyMap<string, TaskNode>): readonly string[] {
  const twins = node.deps.some((d) => isTwin(nodes.get(d)!))
  return twins ? node.deps.map((d) => idOfTask(nodes.get(d)!)).sort() : node.deps
}

/**
 * The hits whose key is not the run's: the task reads an output of one that
 * would run and leaves that one's key out (`inputs.tasks`), so its key was
 * taken from the old bytes. A task folding such a key goes with it.
 */
function keyedAfterRebuild(
  nodes: ReadonlyMap<string, TaskNode>,
  workspaceRoot: string,
  statusOf: ReadonlyMap<string, CacheStatus>,
): Set<string> {
  const moved = new Set<string>()
  // The tasks above one that would run and write: nothing below another
  // changes, and each walk goes down through these alone.
  const above = new Set<string>()
  const writes = (n: TaskNode): boolean => {
    const status = statusOf.get(n.id)
    if (status !== 'miss' && status !== 'no-cache' && !moved.has(n.id)) return false
    const out = n.config.outputs
    return (out?.files?.length ?? 0) + (out?.workspaceFiles?.length ?? 0) > 0
  }
  if (![...nodes.values()].some((n) => n.config.inputs?.tasks !== undefined)) return moved
  for (const id of topoOrder(nodes)) {
    const node = nodes.get(id)!
    if (node.deps.some((d) => above.has(d) || writes(nodes.get(d)!))) above.add(id)
    const status = statusOf.get(id)
    if (status === 'miss') continue
    const deps = node.deps.filter((d) => moved.has(d))
    const asKeys = new Map(deps.map((d) => [d, d]))
    const upstream = keyUpstream(
      node,
      deps.map((d) => keyedOutcome(nodes.get(d)!, d)),
    )
    if (deps.some(foldedBy(node, upstream, asKeys))) {
      moved.add(id)
      continue
    }
    // An uncached reader too: a cached task may fold its key.
    if (!above.has(id) || node.config.inputs?.tasks === undefined) continue
    const follow = (n: TaskNode): boolean => above.has(n.id) || writes(n)
    // What a direct dependency writes answers for most; only the rest walk down.
    const direct = node.deps.map((d) => nodes.get(d)!).filter(writes)
    if (
      readsWrites(node, direct, workspaceRoot) ||
      readsWrites(node, [...upstreamOf(node, nodes, follow)].filter(writes), workspaceRoot)
    )
      moved.add(id)
  }
  for (const id of moved) if (!isHit(statusOf.get(id))) moved.delete(id)
  return moved
}

/** Whether an output one of `writers` declares is among `node`'s input files. */
function readsWrites(node: TaskNode, writers: readonly TaskNode[], workspaceRoot: string): boolean {
  if (writers.length === 0) return false
  const outputsOf = new Map<string, string[]>()
  const dirs = new Map<string, string>()
  const atRoot: string[] = []
  for (const up of writers) {
    const { files, workspaceFiles = [] } = up.config.outputs!
    // Each brace alternative apart: `{dist,types}/**` has no fixed start.
    atRoot.push(...workspaceFiles.flatMap(braceAlternatives).filter((g) => !g.startsWith('!')))
    if (files.length === 0) continue
    dirs.set(up.projectName, relPosix(workspaceRoot, up.projectDir))
    outputsOf.set(up.projectName, [
      ...(outputsOf.get(up.projectName) ?? []),
      ...files.flatMap(braceAlternatives),
    ])
  }
  return (
    dependsOnSiblingOutputs(node, new Set(outputsOf.keys()), false, dirs, {
      wide: undefined,
      outputsOf,
    }) ||
    (atRoot.length > 0 &&
      workspaceInputsReach(rootedInputs(node, workspaceRoot), atRoot.map(literalPrefix)))
  )
}

const isHit = (status: CacheStatus | undefined): boolean =>
  status === 'hit-local' || status === 'hit-remote'

/** Every file glob of `node`'s inputs, from the workspace root. */
function rootedInputs(node: TaskNode, workspaceRoot: string): string[] {
  const dir = relPosix(workspaceRoot, node.projectDir)
  const { files = [], workspaceFiles = [] } = node.config.inputs ?? {}
  const own =
    dir === '' ? files : files.map((g) => (g.startsWith('!') ? g : `${dir}/${normalizeGlob(g)}`))
  return [...own, ...workspaceFiles]
}

/** Every task `node` waits for that `follow` takes, directly or through another it takes. */
function upstreamOf(
  node: TaskNode,
  nodes: ReadonlyMap<string, TaskNode>,
  follow: (n: TaskNode) => boolean,
): Set<TaskNode> {
  const seen = new Set<TaskNode>()
  const queue = [node]
  for (let n = queue.pop(); n !== undefined; n = queue.pop())
    for (const d of n.deps) {
      const dep = nodes.get(d)
      if (dep === undefined || seen.has(dep) || !follow(dep)) continue
      seen.add(dep)
      queue.push(dep)
    }
  return seen
}

/**
 * What the run skips here, as its scheduler does: a task its `exec.platforms`
 * leave this machine out of, and every task that depends on one, named by
 * the root of the block. With or without `--fail-fast`: a skip is no failure.
 */
function platformSkips(
  nodes: ReadonlyMap<string, TaskNode>,
  otherPlatform: ReadonlyMap<string, readonly string[]> | undefined,
): Map<string, Pick<PlannedTask, 'otherPlatform' | 'blockedBy'>> {
  const skips = new Map<string, Pick<PlannedTask, 'otherPlatform' | 'blockedBy'>>()
  if (otherPlatform === undefined || otherPlatform.size === 0) return skips
  const host = hostPlatform()
  const settled = new Set<string>()
  const visit = (id: string): void => {
    const stack = [id]
    while (stack.length > 0) {
      const top = stack[stack.length - 1]!
      if (settled.has(top)) {
        stack.pop()
        continue
      }
      const node = nodes.get(top)!
      const open = node.deps.filter((d) => !settled.has(d))
      if (open.length > 0) {
        stack.push(...open)
        continue
      }
      stack.pop()
      settled.add(top)
      const needs = otherPlatform.get(top)
      if (needs !== undefined) {
        skips.set(top, { otherPlatform: { needs, host } })
        continue
      }
      const via = node.deps.find((d) => skips.has(d))
      if (via !== undefined) skips.set(top, { blockedBy: skips.get(via)!.blockedBy ?? via })
    }
  }
  for (const id of nodes.keys()) visit(id)
  return skips
}

/** Carried onto the plan only when the gate actually refused something. */
function downgradeField(args: PlanArgs): {
  downloadDowngrades?: ReadonlyArray<{ taskId: string; reason: string }>
} {
  const d = args.downloadDowngrades
  return d !== undefined && d.length > 0 ? { downloadDowngrades: d } : {}
}

/** A task the plan expects to EXECUTE (a no-cache task executes every run). */
function wouldRun(t: PlannedTask): boolean {
  // A `noop` task succeeds without running (execute-task.ts), whatever its key.
  if (t.executor === 'noop') return false
  return t.cacheStatus === 'miss' || t.cacheStatus === 'no-cache'
}

/**
 * Longest dependency chain of predicted cost, via one pass over a Kahn
 * topological order — no recursion, so a pathologically deep chain can't
 * overflow the stack. Hits + groups cost 0; a would-run task with no
 * history also costs 0 (counted in `unknownCount`, making the totals
 * honest lower bounds). The wall is no shorter than this machine's tasks
 * spread over its workers, as the live forecast says; another executor's
 * tasks wait for none of them.
 */
function predictPlan(tasks: PlannedTask[], workers: number): PlanPrediction {
  const cost = (t: PlannedTask): number => (wouldRun(t) ? (t.p50Ms ?? 0) : 0)
  const byId = new Map(tasks.map((t) => [t.node.id, t]))
  const dependents = new Map<string, string[]>()
  const indeg = new Map<string, number>()
  // Every dep is a planned task: the task graph refuses a dep it does not
  // hold, and every task of it runs in plan().
  for (const t of tasks) {
    indeg.set(t.node.id, t.deps.length)
    for (const d of t.deps) {
      const list = dependents.get(d)
      if (list) list.push(t.node.id)
      else dependents.set(d, [t.node.id])
    }
  }
  const dist = new Map<string, number>()
  const queue: string[] = []
  for (const [id, n] of indeg) if (n === 0) queue.push(id)
  const via = new Map<string, string>()
  let head = 0
  let wallMs = 0
  let end: string | undefined
  while (head < queue.length) {
    const id = queue[head++]!
    const t = byId.get(id)!
    let best = 0
    for (const d of t.deps) {
      const v = dist.get(d)
      if (v !== undefined && v > best) {
        best = v
        via.set(id, d)
      }
    }
    const v = best + cost(t)
    dist.set(id, v)
    if (v > wallMs) {
      wallMs = v
      end = id
    }
    for (const dep of dependents.get(id) ?? []) {
      const n = indeg.get(dep)! - 1
      indeg.set(dep, n)
      if (n === 0) queue.push(dep)
    }
  }
  let workMs = 0
  let hereMs = 0
  let unknownCount = 0
  for (const t of tasks) {
    if (!wouldRun(t)) continue
    if (t.p50Ms === undefined) unknownCount++
    else {
      workMs += t.p50Ms
      if (t.executor === undefined || t.executor === 'local') hereMs += t.p50Ms
    }
  }
  const criticalPath: string[] = []
  for (let id = end; id !== undefined; id = via.get(id))
    if (cost(byId.get(id)!) > 0) criticalPath.push(id)
  return {
    wallMs: Math.max(wallMs, Math.round(hereMs / workers)),
    workMs,
    unknownCount,
    criticalPath: criticalPath.reverse(),
  }
}
