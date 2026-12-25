// Local cache short-circuit (default-on) — the classify phase. The
// owner's scheduling policy: "prioritize running cache MISSES; only if
// required, or if there are free workers, add cache restores." So a
// confirmed stable-key LOCAL cache HIT should not have to wait for its
// dependencies to finish RUNNING — its bytes are derivable now and its
// restore needs none of its deps' output — but it must NOT preempt a
// real cache MISS for a worker slot.
//
// This module owns the UP-FRONT CLASSIFY: for every STABLE-key,
// cacheable, local-read task it derives the key (reusing the run's
// hashCache memo) and probes `cache.get` ONCE, building a `preProbed`
// map that covers stable HITS and stable MISSES alike. The scheduler
// (two-tier) and execute-task (probe reuse) consume it:
//
//   - hit → RESTORE-TIER: scheduler makes it ready immediately (LOW
//            priority), execute reuses the probed entry → restoreHit
//            (no second cache.get).
//   - miss → EXEC-TIER (stable): scheduler runs it dep-gated at normal
//            priority; execute skips the first cache.get (it's a known
//            miss) and goes to the run path.
//   - unstable / not-probed → EXEC-TIER: execute probes lazily, exactly
//            as today (a codegen-consumer's key isn't computable until
//            its upstream runs — see dependsOnSiblingOutputs).
//
// Because EVERY task still runs through execute(), the logger emits the
// same taskStart + stdout replay + taskComplete it always did — the
// focused live frame is preserved with zero special-casing — and the
// up-front probes are just the probes execute() would have done,
// hoisted (no double work — the warm path stays free).
//
// SCOPE / safety:
//   - Only STABLE-key, cacheable, local-read tasks are classified. A
//     stable miss stays in the normal (dep-gated) schedule; an unstable
//     task is never probed here.
//   - A task that declares `outputs.workspaceFiles` (the
//     boundary-ignoring escape hatch) can write where a restore touches,
//     so every task whose project directory a workspace-output glob's
//     static prefix REACHES stays out of the restore tier, and so does
//     every transitive dependant of one (its up-front key folds a key
//     that is preliminary). A glob with no literal prefix reaches every
//     project, which is the old graph-wide rule. Excluded tasks still get
//     an exec-tier probe reuse entry so there's no double work.

import { relPosix, span } from '../util/index.js'
import {
  type CacheEntry,
  type CacheLayer,
  type GitFilesCache,
  readLinksOnce,
} from '../cache/index.js'
import type { TaskNode } from '../graph/index.js'
import {
  deriveStableKeys,
  earlyKeysLate,
  lateAbove,
  foldersAbove,
  headsOf,
  literalPrefix,
  rederiveKeys,
  type StableKey,
  topoOrder,
} from './stable-keys.js'
import {
  readRunDelta,
  readRunKeys,
  runKeysToken,
  stillNamed,
  writeRunDelta,
  writeRunKeys,
} from './run-keys.js'
import { earlyHashCache, type HashCache, type UpfrontGroupKey } from './task-hash.js'
import { getContext } from './remote-prefetch.js'

export interface ShortCircuitArgs {
  nodes: Map<string, TaskNode>
  cache: CacheLayer
  workspaceRoot: string
  /** The root files the plugins claim (`DeriveStableKeysArgs.claimedFiles`). */
  claimedFiles: readonly string[]
  forwardArgs?: readonly string[] | undefined
  nestedDirsByProject: Map<string, string[]>
  gitFilesCache: GitFilesCache
  hashCache: HashCache
  /** Cap on concurrent probes — the run's concurrency. */
  concurrency: number
  /**
   * `cache` is the local store in front of a remote: a hit is certain, a
   * miss is not (the remote may hold it), so only hits are recorded and
   * execute probes every other task through the layers.
   */
  localOnly?: boolean | undefined
  /**
   * `exec.remote: 'only'` tasks a remote executor took: never probed, as
   * nothing here restores them. One this store held counted as a restore,
   * so the run planned no remote work for it, and it waited on a worker
   * none started.
   */
  remoteOnly?: ReadonlySet<string> | undefined
  /** Told the candidates' keys before any is looked up (`settleUnswept`). */
  settle?: ((keys: readonly StableKey[]) => Promise<void>) | undefined
}

/** Per-task result of the up-front probe. `hit` null = a confirmed
 *  stable miss (skips the lazy probe in execute, goes to the run path).
 *  `hash` is the up-front-derived stable key (reused so a restore-tier
 *  task that runs before its deps doesn't recompute against an
 *  incomplete upstream). */
export interface ProbedEntry {
  hash: string
  hit: CacheEntry | null
}

export interface ShortCircuit {
  /**
   * Every stable, cacheable, local-read task → its up-front probe.
   * Threaded into executeCachedTask so it reuses the probe (no second
   * cache.get). Covers hits AND stable misses.
   */
  preProbed: Map<string, ProbedEntry>
  /**
   * Task ids that are confirmed stable LOCAL hits — the restore-tier.
   * The scheduler makes these ready immediately (dep-independent) and
   * LOW priority (backfill only). A subset of `preProbed` keys (those
   * with a non-null hit, minus the workspace-outputs exclusion).
   */
  restoreTier: Set<string>
  /**
   * Uncached task id → its up-front key, for the tasks whose key no
   * upstream can change: execute-task reuses it instead of deriving it
   * again (`deriveStableKeys`' `uncachedKeys`).
   */
  uncachedKeys: Map<string, string>
  /** Group id → its up-front key (`deriveStableKeys`' `groupKeys`). */
  groupKeys: Map<string, UpfrontGroupKey>
  /** Behind a remote, each stable task the local store missed → its key: the remote may hold it. */
  remoteAsk: Map<string, string>
}

/**
 * Classify the graph's stable tasks: derive keys + probe local ONCE,
 * returning the `preProbed` map (probe reuse) and the `restoreTier` set
 * (confirmed hits the scheduler may run ahead of their deps).
 *
 * Never throws — any error in derivation / probing degrades to "no
 * short-circuit" (an empty result), so every task falls back to the
 * normal lazy-probe schedule, identical to today.
 */
export async function startLocalShortCircuit(args: ShortCircuitArgs): Promise<ShortCircuit> {
  const found = await classify(args)
  try {
    await addEarlyHits(args, found)
  } catch {
    // Each such task then asks once its writers ran.
  }
  return found
}

/**
 * The tasks whose probes wait for a cached writer (`earlyKeysLate`), and those
 * above them, whose key hits as the tree stands. The hit proves the answers
 * under it: an entry is saved only under what was answered after the writers
 * whose keys are folded beside it. A miss proves nothing and is left unsaid.
 */
async function addEarlyHits(args: ShortCircuitArgs, found: ShortCircuit): Promise<void> {
  const late = earlyKeysLate(args.nodes, args.workspaceRoot)
  if (late === undefined) return
  const missed = [...found.remoteAsk.keys()]
  for (const [id, { hit }] of found.preProbed) if (hit === null) missed.push(id)
  const kept = lateAbove(args.nodes, late, missed)
  const keys = new Map<string, string>()
  const stable = (
    await deriveStableKeys({
      ...args,
      hashCache: earlyHashCache(args.hashCache),
      keys,
      late: new Set([...kept.late, ...kept.above]),
    })
  ).filter(
    ({ node }) =>
      !found.preProbed.has(node.id) &&
      !found.remoteAsk.has(node.id) &&
      args.remoteOnly?.has(node.id) !== true,
  )
  const byHash = new Map(stable.map((c) => [c.hash, c.node]))
  const contextOf = (hash: string) => {
    const node = byHash.get(hash)!
    return getContext(node, node.config.exec?.command ?? '')
  }
  const hits =
    (await args.cache.getMany?.(
      stable.map((c) => c.hash),
      contextOf,
    )) ?? new Map<string, CacheEntry | null>()
  const keptOut = restoreTierExclusions(args.nodes, args.workspaceRoot)
  for (const { hash, node } of stable) {
    const hit = hits.get(hash) ?? null
    if (hit === null) continue
    found.preProbed.set(node.id, { hash, hit })
    if (!keptOut.has(node.id)) found.restoreTier.add(node.id)
  }
}

async function classify(args: ShortCircuitArgs): Promise<ShortCircuit> {
  let stableKeys
  const uncachedKeys = new Map<string, string>()
  const groupKeys = new Map<string, UpfrontGroupKey>()
  const endKeys = span('stable keys')
  // Nothing of the run has started: no task writes behind a link yet.
  const linksRead = readLinksOnce(args.workspaceRoot)
  try {
    const at = runKeysToken(args)
    const remembered = at === undefined ? undefined : readRunKeys(args, at)
    if (remembered !== undefined) {
      stableKeys = remembered.stableKeys
      for (const [id, key] of remembered.uncachedKeys) uncachedKeys.set(id, key)
    } else {
      // An edit moved some files tokens: the last derivation under the same
      // graph keys again only the tasks the edit reaches.
      const delta = at === undefined ? undefined : readRunDelta(args, at)
      let derivation
      if (delta !== undefined) {
        derivation = delta.derivation
        await rederiveKeys(args, derivation.keys, delta.dirty)
        const keys = derivation.keys
        stableKeys = derivation.stable.map((id) => ({
          hash: keys.get(id)!,
          node: args.nodes.get(id)!,
        }))
        for (const id of derivation.uncached) uncachedKeys.set(id, keys.get(id)!)
      } else {
        const keys = new Map<string, string>()
        stableKeys = await deriveStableKeys({ ...args, uncachedKeys, groupKeys, keys })
        derivation = {
          keys,
          stable: stableKeys.map((k) => k.node.id),
          uncached: [...uncachedKeys.keys()],
        }
      }
      // A task no token names is derived again next run whatever a row says of it.
      const moved = at?.token !== undefined || delta?.edited !== false
      if (at !== undefined && moved && stillNamed(args, at)) {
        writeRunKeys(args, at, { stableKeys, uncachedKeys })
        writeRunDelta(args, at, derivation)
      }
    }
  } catch {
    return {
      preProbed: new Map(),
      restoreTier: new Set(),
      uncachedKeys: new Map(),
      groupKeys: new Map(),
      remoteAsk: new Map(),
    }
  } finally {
    linksRead()
    endKeys()
  }
  // Every stable key is a cacheable task's: deriveStableKeys pushes only
  // `cacheEnabled && !unstable`.
  const remoteOnly = args.remoteOnly
  const candidates =
    remoteOnly === undefined || remoteOnly.size === 0
      ? stableKeys
      : stableKeys.filter((k) => !remoteOnly.has(k.node.id))
  const preProbed = new Map<string, ProbedEntry>()
  const restoreTier = new Set<string>()
  const remoteAsk = new Map<string, string>()
  if (candidates.length === 0 && uncachedKeys.size === 0) {
    return { preProbed, restoreTier, uncachedKeys, groupKeys, remoteAsk }
  }

  const keptOut = restoreTierExclusions(args.nodes, args.workspaceRoot)
  // A root-anchored output may land in a project no edge leads from, so an
  // uncached key there is derived again once the writer may have run.
  for (const id of keptOut) uncachedKeys.delete(id)
  if (candidates.length === 0) return { preProbed, restoreTier, uncachedKeys, groupKeys, remoteAsk }

  // Bounded pool over the stable candidates: probe local ONCE each. A
  // confirmed hit becomes restore-tier (unless workspace outputs disable
  // it); a miss stays exec-tier with a known-miss reuse entry. The pool
  // keeps the up-front pass from being a serial pre-phase on a wide warm
  // graph — the probes parallelize at the run's concurrency.
  // A layer with a batched `get` answers every probe in a couple of
  // queries; the pool below is for layers without one.
  try {
    await args.settle?.(candidates)
  } catch {
    // Not looked at: they stay a miss, as any other run finds them.
  }
  if (args.cache.getMany !== undefined) {
    try {
      const endProbe = span('probe')
      const byHash = new Map(candidates.map((c) => [c.hash, c.node]))
      const hits = await args.cache.getMany(
        candidates.map((c) => c.hash),
        (hash) => {
          const node = byHash.get(hash)!
          return getContext(node, node.config.exec?.command ?? '')
        },
      )
      endProbe()
      for (const { hash, node } of candidates) {
        const hit = hits.get(hash) ?? null
        if (hit === null && args.localOnly === true) {
          if (!keptOut.has(node.id)) remoteAsk.set(node.id, hash)
          continue
        }
        preProbed.set(node.id, { hash, hit })
        if (hit !== null && !keptOut.has(node.id)) restoreTier.add(node.id)
      }
      return { preProbed, restoreTier, uncachedKeys, groupKeys, remoteAsk }
    } catch {
      // Fall through to the per-hash pool, which isolates a failing probe
      // to its own task.
    }
  }
  let next = 0
  const workers = Math.max(1, Math.min(args.concurrency, candidates.length))
  const pump = async (): Promise<void> => {
    while (next < candidates.length) {
      const { hash, node } = candidates[next++]!
      try {
        const hit = await args.cache.get(hash, getContext(node, node.config.exec?.command ?? ''))
        if (hit === null && args.localOnly === true) {
          if (!keptOut.has(node.id)) remoteAsk.set(node.id, hash)
          continue
        }
        preProbed.set(node.id, { hash, hit })
        if (hit !== null && !keptOut.has(node.id)) restoreTier.add(node.id)
      } catch {
        // Leave this task out of preProbed → it probes lazily in
        // execute(), exactly as today.
      }
    }
  }
  await Promise.all(Array.from({ length: workers }, () => pump()))

  return { preProbed, restoreTier, uncachedKeys, groupKeys, remoteAsk }
}

/**
 * The tasks above an uncached command no sandbox holds to its project: it may
 * delete or rewrite what one of them restored before it ran (`rm -rf
 * packages/*\/dist`).
 */
export function aboveUnheld(nodes: ReadonlyMap<string, TaskNode>): ReadonlySet<string> {
  const above = new Set<string>()
  const unheld = new Set<string>()
  for (const n of nodes.values()) {
    const { exec, cache } = n.config
    if (exec !== undefined && cache !== true && exec.persistent === undefined && !exec.sandbox)
      unheld.add(n.id)
  }
  if (unheld.size === 0) return above
  for (const id of topoOrder(nodes))
    if (nodes.get(id)!.deps.some((d) => unheld.has(d) || above.has(d))) above.add(id)
  return above
}

/**
 * The tasks a workspace-output declaration keeps out of the restore tier.
 *
 * A root-anchored output can land in any project's directory, edge or no edge
 * (`tests/local-shortcircuit.test.ts` § "a workspace-output writer" rows), so
 * the question is not who depends on the writer but WHERE it can write: each
 * declared glob's static prefix is tested for reach against every project
 * directory, and against every task's own `workspaceFiles` inputs, with the
 * ancestor-or-equal relation `workspaceInputsReach` already uses. A prefix that
 * is the root reaches everything — the graph-wide rule this replaced. Exclusion
 * then follows the edges DOWN: a dependant's up-front key folds an excluded
 * task's key, which is preliminary, so it cannot restore early either. Cost:
 * one pass over the nodes, no filesystem.
 */
export function restoreTierExclusions(
  nodes: Map<string, TaskNode>,
  workspaceRoot: string,
): Set<string> {
  const prefixes: string[] = []
  let everything = false
  for (const node of nodes.values()) {
    // Less the `!` entries, which write nothing: `!**\/*.map` named the whole root.
    for (const head of headsOf(node.config.outputs?.workspaceFiles)) {
      if (head === '') everything = true
      else prefixes.push(head)
    }
  }
  const out = new Set<string>()
  if (everything) {
    for (const id of nodes.keys()) out.add(id)
    return out
  }
  if (prefixes.length === 0) return out
  // Every prefix and every folder above one, so a task looks its own path up:
  // a root output per package made testing each prefix packages squared.
  const written = new Set(prefixes)
  const above = new Set<string>()
  for (const p of written) for (const a of foldersAbove(p)) above.add(a)
  const reaches = (dir: string): boolean =>
    dir === '' ||
    written.has(dir) ||
    above.has(dir) ||
    foldersAbove(dir).some((a) => written.has(a))
  const dependants = new Map<string, string[]>()
  for (const node of nodes.values()) {
    const dir = relPosix(workspaceRoot, node.projectDir)
    const wsInputs = node.config.inputs?.workspaceFiles ?? []
    if (reaches(dir) || wsInputs.some((g) => !g.startsWith('!') && reaches(literalPrefix(g)))) {
      out.add(node.id)
    }
    for (const dep of node.deps) {
      const list = dependants.get(dep)
      if (list === undefined) dependants.set(dep, [node.id])
      else list.push(node.id)
    }
  }
  // Up the dependant edges on an explicit stack: a chain is as deep as the
  // graph, and a recursion per edge threw `RangeError` at the 50,000 the
  // builder takes.
  const stack = [...out]
  while (stack.length > 0) {
    for (const up of dependants.get(stack.pop()!) ?? []) {
      if (out.has(up)) continue
      out.add(up)
      stack.push(up)
    }
  }
  return out
}
