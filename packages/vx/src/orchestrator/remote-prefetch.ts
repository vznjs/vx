// Remote-cache prefetch (remote-only). When a run is backed by a
// LayeredCache, the network latency of every remote cache GET would
// otherwise sit on the critical path of the task that needs it. This
// module derives every cacheable task's pure-input key UP FRONT
// (reusing the run's hashCache memo, so execute-task's later
// computeTaskHash for the same task hits the memo — no double hashing)
// and fires the remote GETs concurrently, in the background, before
// execution starts. LayeredCache.prefetch ingests each hit into the
// LOCAL cache and de-dups against the lazy read-through, so when
// execute-task calls cache.get it transparently awaits the already
// in-flight (resolved-or-pending) remote promise — at most ONE remote
// GET per key.
//
// HARD SCOPE: this runs ONLY when a remote layer is configured. It asks the
// local index only which keys it holds (no local get / no isOutputsCurrent),
// and probes the remote for the rest: a run the local cache answers makes no
// remote call. Local-only runs are byte-identical to before; the caller gates
// on the layer's own `hasRemote`, so a third-party remote layer gets the
// overlap too. The two batch-probe hooks are OPTIONAL on the contract: a remote
// layer that implements neither still prefetches, per-hash.

import type { TaskNode } from '../graph/index.js'
import { afterRunTime, maskedCommand, teardownTimeoutMs } from '../util/index.js'
import type { CacheLayer, GitFilesCache } from '../cache/index.js'
import { earlyHashCache, type HashCache } from './task-hash.js'
import {
  deriveStableKeys,
  earlyKeysLate,
  lateAbove,
  topoOrder,
  type StableKey,
} from './stable-keys.js'
import type { UpfrontKeys } from './upfront-keys.js'

export interface PrefetchArgs {
  nodes: Map<string, TaskNode>
  /** A layer whose `hasRemote` is true — the caller's gate. */
  cache: CacheLayer
  workspaceRoot: string
  /** The root files the plugins claim (`DeriveStableKeysArgs.claimedFiles`). */
  claimedFiles: readonly string[]
  forwardArgs?: readonly string[] | undefined
  nestedDirsByProject: Map<string, string[]>
  gitFilesCache: GitFilesCache
  hashCache: HashCache
  /** Cap on concurrent in-flight prefetches (`cache.concurrency.download`). */
  concurrency: number
  /** The keys the local probe takes before the first task starts; absent when none does. */
  upfront?: (() => Promise<UpfrontKeys>) | undefined
  /** When false (remote reads disabled), no prefetch fires. */
  remoteRead: boolean
  /**
   * With reads off and writes on (`--force`), the keys go to
   * `probeBeforeUpload` instead, so a key a remote holds is not re-sent.
   */
  remoteWrite: boolean
  /**
   * Settles once the graph is done: nothing is left to fetch for, so a run that
   * writes no remote stops waiting for the probe and starts no more pulls.
   */
  ended?: Promise<void> | undefined
  /**
   * Told once, after the probe, the stable tasks a store holds, local or
   * remote, and those every store answered it does not: they run.
   */
  held?: ((ids: readonly string[], missed: readonly string[]) => void) | undefined
  /** Told the remote's hits under keys whose probes were asked before their writers ran (`earlyKeysLate`), by task. */
  earlyHeld?: ((hits: readonly StableKey[]) => void) | undefined
  /** Settles once each of `ids` is over. */
  over?: ((ids: readonly string[]) => Promise<void>) | undefined
  isOver?: ((id: string) => boolean) | undefined
  /** `--profile`'s run events: the keys' derivation and the batch probe, `ts` on `performance.now()`. */
  spans?: Record<string, unknown>[] | undefined
}

function span(spans: PrefetchArgs['spans'], name: string, start: number, args: object): void {
  const end = performance.now()
  spans?.push({
    name,
    cat: 'cache',
    ph: 'X',
    ts: start * 1000,
    dur: (end - start) * 1000,
    pid: 1,
    tid: 0,
    args,
  })
}

/**
 * Fire remote prefetches for every STABLE cached task in the graph.
 * Fire-and-forget from the caller's perspective: this kicks off an
 * async derivation + bounded prefetch pool and returns immediately so
 * execution starts concurrently. A remote-read-off policy short-circuits.
 *
 * Stability gate: see `deriveStableKeys` — a task's key is "stable"
 * only if its inputs can't be altered by an upstream task's outputs.
 * Unstable tasks fall back to lazy read-through in execute-task, which
 * is always correct.
 */
export function startRemotePrefetch(args: PrefetchArgs): Promise<void> {
  if (!args.remoteRead) {
    if (!args.remoteWrite || args.cache.probeBeforeUpload === undefined) return Promise.resolve()
    const hashes = deriveStableKeys(args).then((keys) => [...new Set(keys.map((k) => k.hash))])
    args.cache.probeBeforeUpload(hashes)
    return hashes.then(
      () => {},
      () => {},
    )
  }
  // Detached from EXECUTION: the caller does NOT await this before
  // scheduling, so prefetch network latency overlaps the run. But the
  // caller DOES await the returned handle before closing the cache, so
  // a still-in-flight prefetch can never ingest into a closed DB. Errors
  // degrade inside LayeredCache.prefetch; the catch keeps the handle
  // from ever rejecting.
  return runPrefetch(args).catch(() => {})
}

const OVER: unique symbol = Symbol('the graph is done')

/** The keys some store holds; `complete`: every store asked answered for every key, so one not `held` is a miss. */
interface Answer {
  readonly held: ReadonlySet<string>
  readonly complete: boolean
  /** This machine held them all: no remote was asked. */
  readonly local?: boolean
  /** The keys this machine holds. */
  readonly here?: ReadonlySet<string>
}

function cachedTasks(nodes: ReadonlyMap<string, TaskNode>): number {
  let n = 0
  for (const { config } of nodes.values())
    if (config.cache === true && config.exec !== undefined) n++
  return n
}

async function runPrefetch(args: PrefetchArgs): Promise<void> {
  const keysAt = performance.now()
  const unstable = new Set<string>()
  // `fetchOnly` adds the keys another task's output holds up, and changes none:
  // with a key for every cached task there is nothing to add.
  const taken = (await args.upfront?.())?.stableKeys
  const sure =
    taken?.length === cachedTasks(args.nodes)
      ? taken
      : await deriveStableKeys({
          ...args,
          fetchOnly: true,
          unstable,
          ...(taken === undefined ? {} : { known: new Map(taken.map((k) => [k.node.id, k.hash])) }),
        })
  span(args.spans, 'stable keys', keysAt, { keys: sure.length })
  let ended = false
  void args.ended?.then(() => (ended = true))
  const first = fetchKeys(args, sure)
  const late = earlyKeysLate(args.nodes, args.workspaceRoot)
  // A task waits on `earlyHeld`: a remote that never answers holds it as long
  // as it holds a `get`, not for the plugin's own bound (60 s in all).
  const bounded = async (answer: Promise<Answer>): Promise<void> => {
    const ms = teardownTimeoutMs()
    if (ms === 0) return
    const timer = afterRunTime(ms, () => args.earlyHeld?.([]))
    await answer
    timer.clear()
  }
  void bounded(first.answer)
  const answer = await first.answer
  const missed = answer.complete ? sure.filter((k) => !answer.held.has(k.hash)) : []
  // Keys whose probes are asked again once their writers ran: fetched ahead,
  // told as missed only above a miss.
  let early: StableKey[] = []
  let above: ReadonlySet<string> = new Set()
  if (late !== undefined && !ended) {
    const known = new Set(sure.map((k) => k.node.id))
    // Above a miss too, where that asks no command again: a remote says once for
    // all that it has none of them, not to each layer as its turn comes.
    const kept = lateAbove(
      args.nodes,
      late,
      missed.map((k) => k.node.id),
      new Set(sure.flatMap((k) => k.node.config.inputs?.workspaceRuntime ?? [])),
    )
    above = kept.above
    early = await deriveStableKeys({
      ...args,
      fetchOnly: true,
      hashCache: earlyHashCache(args.hashCache),
      late: kept.late,
    }).then(
      (keys) => keys.filter((k) => !known.has(k.node.id)),
      () => [],
    )
  }
  const second = fetchKeys(args, early)
  void bounded(second.answer)
  const there = (await second.answer).held
  const earlyHits = early.filter((k) => there.has(k.hash) && !above.has(k.node.id))
  args.earlyHeld?.(earlyHits)
  args.held?.(
    [...sure.filter((k) => answer.held.has(k.hash)), ...earlyHits].map((k) => k.node.id),
    withFolding(args.nodes, sure, missed),
  )
  await Promise.all([
    first.done,
    second.done,
    answer.local === true
      ? undefined
      : fetchAsSettled(args, sure, unstable, answer.here ?? new Set(), () => ended),
  ])
}

/**
 * The keys that read what another task writes (a build over its `gen`'s
 * files), fetched once those writers are over. Left to each task's own lookup,
 * a chain of such builds was downloaded one after another: 30 packages at 60 ms
 * an answer took 2.5 s. Only a download follows: the task still takes its own
 * key as it starts.
 */
async function fetchAsSettled(
  args: PrefetchArgs,
  sure: readonly StableKey[],
  unstable: ReadonlySet<string>,
  here: ReadonlySet<string>,
  ended: () => boolean,
): Promise<void> {
  if (args.over === undefined) return
  const mine = new Set(sure.flatMap((k) => (here.has(k.hash) ? [k.node.id] : [])))
  const { asked, late } = aboveWhatMoved(args.nodes, unstable, mine)
  const settled = new Set<string>()
  const known = new Map(sure.map((k) => [k.node.id, k.hash]))
  const pulls: Promise<void>[] = []
  let left = asked
  // Each time costs a walk of the graph: a chain that keys on built files has a
  // time for each of its layers.
  for (let times = 0; times < 4 && left.size > 0 && !ended(); times++) {
    // Every writer is a dependency of a task without a key that has one itself.
    const writers = new Set<string>()
    for (const id of left)
      for (const d of args.nodes.get(id)!.deps)
        if (!left.has(d) && !settled.has(d) && args.nodes.get(d)?.config.exec !== undefined)
          writers.add(d)
    if (writers.size === 0) break
    await Promise.race([args.over([...writers]), args.ended])
    if (ended()) break
    for (const d of writers) settled.add(d)
    // One that waits for no other of them asks for itself now: the walk below
    // would only hold up its command.
    const behind = (id: string): boolean =>
      args.nodes.get(id)!.deps.some((d) => left.has(d) && args.isOver?.(d) !== true)
    if (![...left].some(behind)) break
    const still = new Set<string>()
    const keys = await deriveStableKeys({
      ...args,
      fetchOnly: true,
      hashCache: earlyHashCache(args.hashCache),
      late,
      settled,
      known,
      unstable: still,
    })
    const before = left
    for (const k of keys) known.set(k.node.id, k.hash)
    pulls.push(
      fetchKeys(
        args,
        keys.filter((k) => before.has(k.node.id)),
      ).done,
    )
    left = new Set([...still].filter((id) => asked.has(id)))
  }
  await Promise.all(pulls)
}

/**
 * Of the tasks without a key (`unstable`): those above one that runs or comes
 * from a remote, with what their keys fold (`asked`), and the rest (`late`),
 * which most likely stand as they were. Keyed again too, 800 packages with a
 * generator each cost every edit 64 ms.
 */
function aboveWhatMoved(
  nodes: ReadonlyMap<string, TaskNode>,
  unstable: ReadonlySet<string>,
  /** The tasks whose results this machine holds. */
  mine: ReadonlySet<string>,
): { asked: ReadonlySet<string>; late: ReadonlySet<string> } {
  const moved = new Set<string>()
  const order = topoOrder(nodes)
  for (const id of order) {
    if (mine.has(id)) continue
    const node = nodes.get(id)!
    if (
      node.deps.some((d) => moved.has(d)) ||
      (!unstable.has(id) && node.config.exec !== undefined)
    )
      moved.add(id)
  }
  const asked = new Set([...unstable].filter((id) => moved.has(id)))
  for (const id of order.reverse())
    if (asked.has(id)) for (const d of nodes.get(id)!.deps) if (unstable.has(d)) asked.add(d)
  return { asked, late: new Set([...unstable].filter((id) => !asked.has(id))) }
}

/**
 * The `missed` tasks and each cached one whose key folds one of theirs: no
 * store holds it either, whatever its own commands answer. Left out, a
 * distributed run took them for hits to come and let a worker go.
 */
function withFolding(
  nodes: ReadonlyMap<string, TaskNode>,
  asked: readonly StableKey[],
  missed: readonly StableKey[],
): string[] {
  if (missed.length === 0) return []
  const answered = new Set(asked.map((k) => k.node.id))
  const run = new Set(missed.map((k) => k.node.id))
  for (const id of topoOrder(nodes)) {
    const node = nodes.get(id)!
    const { exec, inputs } = node.config
    // One with no inputs has no key to pass on; a group passes its members'.
    if (answered.has(id) || (exec !== undefined && inputs === undefined)) continue
    if (inputs?.tasks !== undefined) continue
    if (node.deps.some((d) => run.has(d) && node.orderOnly?.includes(d) !== true)) run.add(id)
  }
  return [...run].filter((id) => {
    const { cache, exec } = nodes.get(id)!.config
    return cache === true && exec !== undefined
  })
}

function fetchKeys(
  args: PrefetchArgs,
  stableKeys: readonly StableKey[],
): { answer: Promise<Answer>; done: Promise<void> } {
  const { promise, resolve } = Promise.withResolvers<Answer>()
  const done = pullKeys(args, stableKeys, resolve)
    .catch(() => {})
    .then(() => resolve({ held: new Set(), complete: false }))
  return { answer: promise, done }
}

/** Pulls the keys a remote holds; `answered` once it is known which do. */
async function pullKeys(
  args: PrefetchArgs,
  stableKeys: readonly StableKey[],
  answered: (a: Answer) => void,
): Promise<void> {
  const tell = (holds: (hash: string) => boolean, complete: boolean): void =>
    answered({
      held: new Set(stableKeys.map((k) => k.hash).filter(holds)),
      complete,
      ...(held === null ? {} : { here: held }),
    })
  if (stableKeys.length === 0) {
    tell(() => false, true)
    return
  }

  // Batch existence probe FIRST (when the remote supports it): one round-trip
  // tells us which of the N stable hashes exist remotely, so we GET only the
  // hits and pre-mark the misses — their lazy `get` then short-circuits with
  // no network. This collapses N probe waves into 1 and skips every GET that
  // would 404. When the remote can't batch (`null` — an older remote, reads
  // disabled, or a layer that doesn't implement the hook at all), fall back to
  // prefetching every stable key, exactly as before.
  const held =
    (await args.cache.localHasMany?.([...new Set(stableKeys.map((k) => k.hash))])) ?? null
  let toPrefetch = held === null ? stableKeys : stableKeys.filter((k) => !held.has(k.hash))
  if (toPrefetch.length === 0) {
    answered({ held: new Set(stableKeys.map((k) => k.hash)), complete: true, local: true })
    return
  }
  const uniqueHashes = [...new Set(toPrefetch.map((k) => k.hash))]
  const pool = fetchPool(args.concurrency, (k) =>
    args.cache.prefetch(k.hash, getContext(k.node, k.node.config.exec?.command ?? '')),
  )
  // Trusted at once: a key the index says a remote holds is a hit and its pull
  // starts now, before any remote answers. The probe below still asks for all
  // of them. One that knows none of them says nothing: a fresh CI runner's
  // empty index called every key a miss, and main asked 15 workers for 16
  // misses (75f58f9). The probe answers them.
  const kept = args.cache.remoteKnown?.(uniqueHashes)
  const known = kept === undefined || kept.size === 0 ? undefined : kept
  if (known !== undefined) pool.push(toPrefetch.filter((k) => known.has(k.hash)))
  const probeAt = performance.now()
  const asked = args.cache.remoteHasMany?.(uniqueHashes)
  // The first keys in graph order are pulled now too, the probe unanswered: on
  // CI it answered ~490 ms in, after a GET did (~250 ms), and a hit's dependant
  // waited on its own GET once its upstream hit landed. At most one pool's
  // worth of these can 404.
  const eager = toPrefetch.filter((k) => known?.has(k.hash) !== true).slice(0, args.concurrency)
  if (asked !== undefined) pool.push(eager)
  // Demand hears the index only when no probe will answer: a key the index
  // lacks may still be held (a PR's CI stored main's next tree), and calling it
  // a miss asked 14 workers for 71 tasks, 17 of which ran. The probe is one
  // round-trip.
  const early = known !== undefined && asked === undefined
  if (early) tell((h) => held?.has(h) === true || known.has(h), true)

  // Batch existence probe (when the remote supports it): one round-trip tells
  // us which of the N stable hashes exist remotely, so we GET only the hits and
  // pre-mark the misses — their lazy `get` then short-circuits with no network.
  // This collapses N probe waves into 1 and skips every GET that would 404.
  // When the remote can't batch (`null` — an older remote, reads disabled, or a
  // layer that doesn't implement the hook at all), fall back to prefetching
  // every stable key, exactly as before. A remote that answered no batch query
  // is asked key by key when demand plans on the answer: a run that asked 15
  // workers for 116 tasks restored 107, and one worker joined to nothing. A run
  // that plans nothing pulls instead, as before.
  const over = args.remoteWrite ? undefined : args.ended?.then((): typeof OVER => OVER)
  void over?.then(() => pool.stop())
  const answer = await (over === undefined ? asked : Promise.race([asked, over]))
  if (answer === OVER) {
    await pool.settled()
    return
  }
  let present = answer ?? null
  if (asked !== undefined)
    span(args.spans, 'remote probe', probeAt, {
      keys: uniqueHashes.length,
      held: present?.size ?? null,
    })
  if (present === null && args.held !== undefined && asked !== undefined)
    present = (await args.cache.remoteHasEach?.(uniqueHashes, args.concurrency)) ?? null
  if (!early) tell((h) => held?.has(h) === true || present?.has(h) === true, present !== null)
  if (present !== null) {
    args.cache.markRemoteAbsent?.(uniqueHashes.filter((h) => !present.has(h)))
    // The pre-mark above already answers a pull for an absent hash from the
    // in-flight map, so on the wire this filter is the pump's economy: deleting
    // it alone GETs nothing extra, deleting both GETs every absent key. What it
    // decides is which hashes the pump asks the layer for, and that is what the
    // row pins.
    toPrefetch = toPrefetch.filter((k) => present.has(k.hash))
  }
  const pulled = new Set(asked === undefined ? [] : eager)
  pool.push(toPrefetch.filter((k) => known?.has(k.hash) !== true && !pulled.has(k)))
  await pool.settled()
}

/**
 * Bounded worker pool over the keys to fetch, fed as they are known. Each
 * prefetch is self-contained (LayeredCache owns the in-flight map +
 * ingest); the cap keeps a 1000-task run from opening 1000 sockets at
 * once. The pumps race alongside execution.
 */
function fetchPool(
  concurrency: number,
  fetch: (k: StableKey) => Promise<boolean>,
): { push(keys: readonly StableKey[]): void; stop(): void; settled(): Promise<unknown> } {
  const cap = Math.max(1, concurrency)
  const queue: StableKey[] = []
  const pumps: Promise<void>[] = []
  let next = 0
  let active = 0
  let stopped = false
  const pump = async (): Promise<void> => {
    active++
    try {
      while (next < queue.length) await fetch(queue[next++]!).catch(() => false)
    } finally {
      active--
    }
  }
  return {
    push(keys) {
      if (stopped) return
      queue.push(...keys)
      const room = Math.min(cap - active, queue.length - next)
      for (let i = 0; i < room; i++) pumps.push(pump())
    },
    stop() {
      stopped = true
      queue.length = next
    },
    settled: () => Promise.all(pumps),
  }
}

/**
 * What a cache lookup is told about the task: its id and command for the row a
 * remote hit inserts, and its declared outputs, the only names a remote
 * artifact may carry. Shared with execute-task's own lookup, the other one that
 * can reach a remote.
 */
export function getContext(node: TaskNode, command: string, ahead?: true) {
  const outputs = node.config.outputs
  let masked: string | undefined
  return {
    taskId: node.id,
    // Stored in the entry row a remote hit inserts: masked as a save's is, or
    // the token a config inlined sat in cache.db. Masked on the first read:
    // only an adopt or a remote hit reads it, and masking every lookup's
    // command cost a cold 1,090-package run ~20 ms before its first task.
    get command() {
      return (masked ??= maskedCommand(command, node.config.exec?.env))
    },
    outputs: { files: outputs?.files ?? [], workspaceFiles: outputs?.workspaceFiles ?? [] },
    ...(ahead === true ? { ahead } : {}),
  }
}
