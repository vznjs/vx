// LayeredCache: the local cache with the declared remotes behind it.
//
// Read: local first; on a miss each readable remote in declared order, the
// first hit streamed into local. Write: local at once, then a background upload
// to every writable remote once the run drains; an upload failure warns and
// never fails the run.
// Each remote's boundary, pool and warnings are its `RemoteLane`. Local and
// remote share the same `<hash>.tar.zst` bytes; metadata travels apart (`ctx`,
// the remote's `durationMs`).

import { rmSync } from 'node:fs'
import { unlink } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import {
  type Cache,
  type CacheEntry,
  type CacheGetContext,
  type TaskInputRow,
  type DeclaredOutputs,
  type CacheKeyInput,
  type CacheLayer,
  type CacheStats,
  type CacheStatsOptions,
  type IngestMeta,
  type PruneOptions,
  type PruneResult,
  type SaveArgs,
} from './cache.js'
import {
  isCorruptArtifact,
  type TaskInputComponent,
  type TaskMemo,
  type Uploaded,
} from './layer.js'
import { OutputMovedError } from './archive.js'
import { RemoteLane, BrokeOff, Stalled, type ResolvedRemote } from './remote-lane.js'
import {
  savedDownloadBudgetMs,
  teardownTimeoutMs,
  type PluginSecrets,
  afterRunTime,
  runTime,
} from '../util/index.js'

const STOPPED: unique symbol = Symbol('stopped')

/**
 * A body that errors once the run stops, so the ingest reading it fails at
 * once, removes its temp and releases the connection; and once no bytes
 * came for `idleMs` (`run.pluginTimeout`; 0: never), so a remote that
 * stops sending is a miss while a slow one that keeps sending finishes.
 */
function endsOnStop(
  body: Blob | Response,
  stopped: Promise<typeof STOPPED>,
  onChunk: (bytes: number) => void = () => {},
  idleMs = 0,
): Blob | Response {
  if (body instanceof Blob || body.body === null) return body
  const reader = body.body.getReader()
  let stop = false
  let idle = false
  // Once, not raced per chunk: a cancel ends the pending read as `done`, which
  // the flag turns into an error, not a short body.
  void stopped.then(() => {
    stop = true
    // quiet: stopping: a reader already done has nothing to cancel
    void reader.cancel().catch(() => undefined)
  })
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const timer =
        idleMs > 0
          ? afterRunTime(idleMs, () => {
              idle = true
              // quiet: the flag says why; a reader already done has nothing to cancel
              void reader.cancel().catch(() => undefined)
            })
          : undefined
      // A body that broke off (a reset, a plugin's pace floor) is the
      // remote's transfer, not its answer: asked again by `getSaved`, as a
      // stall is. Bad bytes stay what they are.
      const next = await reader
        .read()
        .catch((err: unknown) => {
          throw stop || isCorruptArtifact(err) || !(err instanceof Error)
            ? err
            : new BrokeOff(err.message, { cause: err })
        })
        .finally(() => timer?.clear())
      if (stop) controller.error(new Error('the run was stopped'))
      else if (idle)
        controller.error(
          new Stalled(`no bytes for ${idleMs} ms (run.pluginTimeout) — degraded to a miss`),
        )
      else if (next.done) controller.close()
      else {
        onChunk(next.value.byteLength)
        controller.enqueue(next.value)
      }
    },
    cancel: (reason) => reader.cancel(reason),
  })
  return new Response(stream, { headers: body.headers })
}

const judged = (i: ArtifactInfo): i is { size: number; durationMs: number } =>
  // 0 is a remote that gave no time (`durationOf`): nothing says the task is quick.
  i.size !== undefined && (i.durationMs ?? 0) > 0

/** How often a task waiting on its download weighs running instead. */
const JUDGE_EVERY_MS = 25

/**
 * The least a download is given against running its task. A stored duration may
 * be 0 (Turbo's wire sends 0 for a sub-ms task), and that budget gave up every
 * body not in by the first weighing.
 */
const LEAST_BUDGET_MS = JUDGE_EVERY_MS

interface Download {
  readonly start: number
  received: number
  abandon(): void
}

/** What a remote's `open` is handed: the run's CI verdict and its plugin's keychain. */
export interface RemoteOpenContext extends PluginSecrets {
  /** The run is on CI: nobody may be asked. */
  readonly ci: boolean
  /** One line naming the plugin, for a fact that leaves the remote on. */
  warn(message: string): void
}

/**
 * What a remote knows of an artifact before download: its size and the
 * producing task's duration, when the wire carries them.
 */
export interface ArtifactInfo {
  readonly size?: number
  readonly durationMs?: number
}

/** A run's access to a remote, lent to a machine that runs its tasks (`RemoteCacheLayer.lend`). */
export interface LentAccess {
  readonly token: string
  /** Epoch ms; asked again before it. */
  readonly expiresAt?: number
}

/**
 * What a remote cache layer provides: the plugin seam for remote caching. Core
 * ships no wire; a plugin's `cache` hook returns one (or
 * `RunOptions.remoteCache`), and `LayeredCache` owns policy, in-flight dedup,
 * provenance and the never-fail contract: a layer THROWS on failure, and every
 * throw is a miss reported to `onError`. The bytes are the local
 * `<hash>.tar.zst` verbatim. See docs/modules/cache.md.
 *
 * Core bounds only a download's waiting (`run.pluginTimeout` for the answer,
 * then between bytes; a miss), so each request carries the layer's own
 * deadline too.
 */
export interface RemoteCacheLayer {
  /**
   * Where the artifacts live, named in degrade warnings: a base URL or
   * `host:port`, with any `user:pass@`, query and fragment dropped before
   * printing.
   */
  readonly endpoint?: string
  /**
   * Optional: true once a failure turned the layer off for the run. That
   * failure is the run's, said once, never charged to whichever task asked
   * first.
   */
  readonly off?: boolean
  /**
   * Optional: make the layer ready (read or ask for a credential). Called once
   * per run, in declared order, before the first task, and only when the policy
   * lets this remote read or write; `--dry` and `vx show` never call it. A
   * throw warns, naming the plugin, and turns the remote off for the run.
   * `ctx.secret` reads the plugin's keychain.
   */
  open?(ctx: RemoteOpenContext): Promise<void>
  /**
   * Optional: this run's access, for a machine that runs its tasks elsewhere
   * (`ExecutorContext.cacheFacts`); that machine's plugin reads it as
   * `CacheContext.lent`. Only access made for this run, never a stored secret.
   * Asked after `open`.
   */
  lend?(): Promise<LentAccess | undefined>
  /**
   * Optional: how long a `get` may take to answer, its own tries included, once
   * the layer knows its server is there. Read when `run.pluginTimeout` passes
   * with no answer: a longer one is waited for instead.
   */
  readonly answerMs?: number | undefined
  /**
   * Existence probe: what the remote knows of the artifact, or null. `--dry`
   * and `--force` ask it per key when the remote cannot batch.
   */
  has(hash: string): Promise<ArtifactInfo | null>
  /**
   * Optional batch existence probe: the stored hashes of N and what the remote
   * knows of each, in one round trip. A run asks it once for its keys; without
   * it a run GETs each key. `null` means use per-hash.
   */
  hasMany?(hashes: readonly string[]): Promise<Map<string, ArtifactInfo> | null>
  /**
   * Fetch an artifact: `null` a miss, `undefined` no answer (the layer is off,
   * its refusal already said). Core reads `body` once, into the local cache: a
   * `fetch` Response, `new Response(stream)` or `new Blob([bytes])`. A body
   * that errors before its end stores nothing, so a layer can check bytes as
   * they pass and refuse at the end.
   */
  get(
    hash: string,
  ): Promise<{ body: Blob | Response; durationMs: number | undefined } | null | undefined>
  /**
   * Store an artifact. `body` is file-backed when the local store holds it, so
   * a streaming plugin never holds it whole. An entry is immutable: a `put` of
   * a held key keeps the stored bytes. Core never asks `has` first.
   *
   * `replace`: the remote's copy did not read back, so these bytes go over it;
   * a wire that cannot overwrite returns `false`. `false`: nothing was sent and
   * nothing failed, so no upload is counted. `'held'`: the remote keeps the copy
   * it had, maybe another build's, and no upload is counted. `{ refused }`: not
   * sent either, and this artifact never can be, the reason given (over the
   * server's upload limit). `taskId`: the task a message names; absent on what
   * is no task's entry.
   */
  put(
    hash: string,
    body: Blob,
    meta: { durationMs: number; taskId?: string; replace?: true },
  ): Promise<void | false | 'held' | { readonly refused: string }>
  /**
   * The run found `hash` in no remote and a `put` follows: a wire that checks
   * before writing may skip that request.
   */
  missing?(hash: string): void
}

export class LayeredCache implements CacheLayer {
  /** A remote layer is composed in by construction — see `CacheLayer.hasRemote`. */
  readonly hasRemote = true
  /**
   * The key rows this machine derived `hash` from, kept with an entry a
   * remote serves in its ingest's own transaction (`vx why`): an artifact
   * carries none. Set by a run outside CI.
   */
  keyRowsFor?: (hash: string) => readonly TaskInputRow[] | undefined

  private readonly lanes: readonly RemoteLane[]
  /** Each key `save` uploaded: whether a remote took it (`uploaded`). */
  private readonly sent = new Map<string, Promise<Uploaded>>()
  /** Each key `save` stored whose upload waits for the run's drain: send (true) or drop it. */
  private readonly held = new Map<string, (go: boolean) => void>()

  /**
   * In-flight remote pulls by hash, shared by `prefetch` and `get` so
   * concurrent asks make one walk. Each resolves true iff the artifact was
   * ingested. Kept for the run: a settled false spares `get` a second probe of
   * a dead hash.
   */
  private readonly inflight = new Map<string, Promise<boolean>>()
  /** The run's: a task gives its slot away while it waits for a download. */
  lend?: (taskId: string, download: Promise<unknown>) => Promise<void>
  /** Downloads tasks wait for, by task: one begun before its task had a slot lent none. */
  private readonly downloading = new Map<string, Promise<unknown>>()
  /** `taskId` has its slot now, and waits for the lookup begun before: it lends the slot too. */
  async waitsWithSlot(taskId: string): Promise<void> {
    const download = this.downloading.get(taskId)
    if (download !== undefined) await this.lend?.(taskId, download)
  }

  /**
   * Hashes whose local artifact came FROM a remote this run, mapped to how long
   * the pull took. A later local `get` then reports `cache-hit-remote`, not
   * local.
   */
  private readonly remoteSourced = new Map<string, number>()
  /** What the batch probe said of each held key: its size and stored duration. */
  private readonly infos = new Map<string, ArtifactInfo>()
  /** Bodies being read now, by key: how far along, and how to give one up. */
  private readonly downloads = new Map<string, Download>()

  /** Remotes in declared order: the first readable one holding a hash answers it. */
  constructor(
    readonly local: Cache,
    remotes: readonly ResolvedRemote[],
    uploadConcurrency?: number,
  ) {
    this.lanes = remotes.map((r) => new RemoteLane(r, local.traffic, uploadConcurrency))
  }

  get memo(): TaskMemo {
    return this.local.memo
  }

  // Asked, not kept: a remote whose `open` failed leaves the run after this is built.
  private get readable(): RemoteLane[] {
    return this.lanes.filter((l) => l.read)
  }

  key(input: CacheKeyInput): Promise<string> {
    return this.local.key(input)
  }

  async prefetch(hash: string, ctx?: CacheGetContext): Promise<boolean> {
    // No-op when no remote may be read — there's nothing to warm from.
    if (this.readable.length === 0) return false
    // The local-first skip lives in doPullFromRemote: pullFromRemote registers
    // `inflight` synchronously, so a concurrent markRemoteAbsent cannot clobber
    // a pending pull.
    return this.pullFromRemote(hash, ctx)
  }

  localHasMany(hashes: readonly string[]): Promise<Set<string>> {
    return this.local.localHasMany(hashes)
  }

  remoteKnown(hashes: readonly string[]): Map<string, ArtifactInfo> {
    if (this.readable.length === 0) return new Map()
    const known = this.local.remoteHits.get(hashes)
    for (const [h, info] of known) if (!this.infos.has(h)) this.infos.set(h, info)
    return known
  }

  /**
   * Batch existence probe over the readable remotes: the hashes some remote
   * holds, or `null` when any cannot batch or none may be read. A non-null
   * answer is complete, so the prefetch fetches only hits and marks the rest
   * absent. Each remote keeps its own absences. Never throws.
   */
  async remoteHasMany(hashes: readonly string[]): Promise<Map<string, ArtifactInfo> | null> {
    if (this.readable.length === 0) return null
    const found = await this.probeMany(hashes)
    if (found !== null) {
      for (const [h, info] of found) this.infos.set(h, info)
      // The whole answer, kept for the next run and the next process.
      this.local.remoteHits.record(hashes, found)
    }
    return found
  }

  /**
   * Each readable remote asked key by key, skipping keys its batch answer
   * covered: a complete answer, for a run that plans on it. Null when a probe
   * failed or none may be read.
   */
  async remoteHasEach(
    hashes: readonly string[],
    concurrency: number,
  ): Promise<Map<string, ArtifactInfo> | null> {
    if (this.readable.length === 0) return null
    const out = new Map<string, ArtifactInfo>()
    for (const lane of this.readable) {
      const found = await lane.hasEach(hashes, concurrency)
      if (found === null) return null
      for (const [h, info] of found) if (!out.has(h)) out.set(h, info)
    }
    for (const [h, info] of out) this.infos.set(h, info)
    this.local.remoteHits.record(hashes, out)
    return out
  }

  private async probeMany(hashes: readonly string[]): Promise<Map<string, ArtifactInfo> | null> {
    let out: Map<string, ArtifactInfo> | null = new Map()
    for (const lane of this.readable) {
      const found = await lane.hasMany(hashes)
      if (found === null) out = null
      else if (out !== null) for (const [h, info] of found) if (!out.has(h)) out.set(h, info)
    }
    return out
  }

  /**
   * Record that no remote has each of `hashes`, so a later `get` misses with no
   * round trip: as if a prefetch had settled false. Never overwrites an entry
   * in flight.
   */
  markRemoteAbsent(hashes: Iterable<string>): void {
    for (const hash of hashes) {
      if (!this.inflight.has(hash)) this.inflight.set(hash, Promise.resolve(false))
    }
  }

  probeBeforeUpload(hashes: Promise<readonly string[]>): void {
    for (const lane of this.lanes) lane.probeBeforeUpload(hashes)
  }

  async get(hash: string, ctx?: CacheGetContext): Promise<CacheEntry | null> {
    const localHit = await this.local.get(hash, ctx)
    if (localHit) {
      // A prefetch may have pulled this entry from a remote: provenance stays
      // 'remote'. Its row lands a tick before the pull settles; wait for that.
      await this.inflight.get(hash)
      return this.asRemote(hash, localHit)
    }

    // Remote reads off: a local miss is a miss.
    if (this.readable.length === 0) return null

    // Await the shared pull: at most one remote walk per key. A lookup never
    // waits on the run's batch probe: a hit would pay two round trips before
    // its first byte.
    const pulled = this.awaitOrRun(hash, this.pullFromRemote(hash, ctx))
    let ingested: boolean
    if (ctx !== undefined && ctx.ahead !== true && this.lend !== undefined) {
      this.downloading.set(ctx.taskId, pulled)
      try {
        await this.lend(ctx.taskId, pulled)
        ingested = await pulled
      } finally {
        this.downloading.delete(ctx.taskId)
      }
    } else ingested = await pulled
    if (!ingested) return null

    // Read past the local READ gate: the gate keeps PRE-EXISTING local entries
    // from serving hits, not what this pull just wrote. Through the gated
    // `get`, `local:,remote:rw` re-ran and re-uploaded every task each run.
    const materialized = await this.local.getIngested(hash)
    if (!materialized) return null

    // `remoteSourced`, not the pull's true, says the remote saved this work:
    // the local-first skip also returns true with no GET.
    return this.asRemote(hash, materialized)
  }

  copyOf(hash: string): Promise<string | undefined> {
    return this.local.copyOf(hash)
  }

  savedElsewhere(hash: string): void {
    const writable = this.lanes.filter((l) => l.write)
    // One of several took it: each is asked before it is sent a copy.
    if (writable.length === 1) writable[0]!.tookFromWorker(hash)
    else for (const lane of writable) lane.savedByRun(hash)
  }

  getSaved(hash: string, ctx?: CacheGetContext): Promise<CacheEntry | null> {
    return this.bringHome(hash, ctx, 'saved')
  }

  /** `getSaved`'s read, counted as what the entry is: this run's own save, or another run's result. */
  private async bringHome(
    hash: string,
    ctx: CacheGetContext | undefined,
    whose: 'saved' | 'cached',
  ): Promise<CacheEntry | null> {
    const here = await this.local.getIngested(hash)
    if (here && (ctx?.copy === undefined || (await this.local.copyOf(hash)) === ctx.copy)) {
      for (const lane of this.lanes) if (lane.write) lane.savedByRun(hash)
      return here
    }
    // Every remote, read or not, and past a probe's absence: the probe ran
    // before the agent saved it. This entry must come home: two stalled
    // downloads from the cache Worker failed a run whose every task passed
    // (2026-11-25). So a remote that stalled is asked again, backing off,
    // until the budget; one that holds none once more, a CDN's 404 may
    // predate the upload. A refusal, a bad answer or bad bytes would come
    // back the same, and are not asked again. The budget, counted from the
    // first ask's end, bounds when a later ask starts: from the call, a body
    // a pace floor broke off at 30 s had spent it, and was never asked
    // again (CI, 2026-12-04). Each ask is bounded by its own stall bound,
    // so a body that keeps streaming is never cut.
    const budget = savedDownloadBudgetMs()
    let until = Number.POSITIVE_INFINITY
    const stopped = Promise.race(this.lanes.map((l) => l.whenStopped)).then(() => true)
    const nonePast = new Set<RemoteLane>()
    let asking: readonly RemoteLane[] = this.lanes
    for (let wait = budget / 100; ; wait = Math.min(wait * 2, budget / 10)) {
      const again: RemoteLane[] = []
      for (const lane of asking) {
        const got = await this.pullFrom(lane, hash, ctx, true)
        if (got === 'hit') {
          if (asking !== this.lanes) lane.landed(hash)
          if (whose === 'saved') lane.savedByWorker(hash)
          const entry = await this.local.getIngested(hash)
          return entry !== null && whose === 'cached' ? this.asRemote(hash, entry) : entry
        }
        if (got === 'stalled' || (got === 'none' && !nonePast.has(lane))) again.push(lane)
        if (got === 'none') nonePast.add(lane)
      }
      if (until === Number.POSITIVE_INFINITY) until = performance.now() + budget
      if (again.length === 0 || performance.now() + wait > until) return null
      if (await Promise.race([stopped, Bun.sleep(wait).then(() => false)])) return null
      asking = again
    }
  }

  /** Keys whose download `awaitOrRun` gave up: a remote holds them still. */
  private readonly dropped = new Set<string>()
  async getGivenUp(hash: string, ctx?: CacheGetContext): Promise<CacheEntry | null> {
    return this.dropped.has(hash) ? this.bringHome(hash, ctx, 'cached') : null
  }

  /**
   * A pull the task waits on is given up when the rest of its body would take
   * longer than running the task (its stored duration, doubled for the save).
   * Only a key the batch probe sized and timed is judged, from its own pace so
   * far. And only while the machine has room to run it now: 32 downloads each
   * have a 32nd of the line, so all looked slower than their 8 s builds at once
   * and stood in line to be built, where the line had them all in 19 s.
   */
  private async awaitOrRun(hash: string, pull: Promise<boolean>): Promise<boolean> {
    if (this.infos.has(hash) && !judged(this.infos.get(hash)!)) return pull
    for (;;) {
      const done = await Promise.race([pull, Bun.sleep(JUDGE_EVERY_MS).then(() => undefined)])
      if (done !== undefined) return done
      const info = this.infos.get(hash)
      if (info === undefined) continue
      if (!judged(info)) return pull
      const budget = Math.max(info.durationMs * 2, LEAST_BUDGET_MS)
      const dl = this.downloads.get(hash)
      if (dl === undefined) continue
      const elapsed = runTime() - dl.start
      const left =
        dl.received === 0
          ? elapsed > budget
            ? Infinity
            : 0
          : ((info.size - dl.received) * elapsed) / dl.received
      if (left > budget && this.roomToRun(info.durationMs)) {
        dl.abandon()
        this.dropped.add(hash)
        await pull
        return false
      }
    }
  }

  /** When each task run in place of its download is over, by its stored time. */
  private readonly runsUntil: number[] = []
  /** The run's `concurrency`. */
  places = Number.POSITIVE_INFINITY
  private roomToRun(durationMs: number): boolean {
    const now = runTime()
    const free = this.runsUntil.findIndex((until) => until <= now)
    if (free !== -1) this.runsUntil[free] = now + durationMs
    else if (this.runsUntil.length < Math.min(this.places, os.availableParallelism()))
      this.runsUntil.push(now + durationMs)
    else return false
    return true
  }

  private asRemote(hash: string, entry: CacheEntry): CacheEntry {
    const fetchMs = this.remoteSourced.get(hash)
    return fetchMs === undefined ? entry : { ...entry, source: 'remote', fetchMs }
  }

  // Existence probe: local first, then each remote's HEAD. No transfer, so
  // planning stays read-only. Remote errors read as a miss.
  async has(hash: string): Promise<'local' | 'remote' | null> {
    if ((await this.local.has(hash)) === 'local') return 'local'
    for (const lane of this.readable) if ((await lane.has(hash)) !== null) return 'remote'
    return null
  }

  /**
   * The one remote read-through, shared by `prefetch` and `get` and idempotent
   * per hash via `inflight`. Resolves true when the artifact is in local, false
   * on a miss, an error or corruption (reported, never thrown).
   */
  private pullFromRemote(hash: string, ctx?: CacheGetContext): Promise<boolean> {
    const existing = this.inflight.get(hash)
    if (existing) return existing
    const p = this.doPullFromRemote(hash, ctx)
    this.inflight.set(hash, p)
    return p
  }

  private async doPullFromRemote(hash: string, ctx?: CacheGetContext): Promise<boolean> {
    // Local first: if local already holds it, skip the GET and do not mark it
    // `remoteSourced`. True still means the artifact is in local.
    if ((await this.local.has(hash)) === 'local') return true
    let absent = true
    if (!(await this.takeTurn(hash))) return false
    try {
      for (const lane of this.readable) {
        const got = await this.pullFrom(lane, hash, ctx)
        if (got === 'hit') return true
        if (got !== 'none') absent = false
      }
    } finally {
      this.endTurn()
    }
    // Every remote answered it holds none: a hit the index kept is gone.
    if (absent) this.local.remoteHits.forget(hash)
    return false
  }

  /** `cache.concurrency.download`, when the user set one. */
  private atOnce = Number.POSITIVE_INFINITY
  get downloadsAtOnce(): number {
    return this.atOnce
  }
  set downloadsAtOnce(limit: number) {
    this.atOnce = limit
    for (const lane of this.lanes) lane.fewAtOnce = limit !== Number.POSITIVE_INFINITY
  }
  private pulling = 0
  /** Downloads past the limit, first come first served; each told whether it may start. */
  private readonly turns = new Map<string, (go: boolean) => void>()

  /**
   * Waits until `hash` may be downloaded; false when no remote holds it or its
   * task gave it up (`awaitOrRun`). Past the limit a key no one asked for is
   * asked first: a miss is one short answer, and the build behind it must not
   * wait for the downloads of others.
   */
  private async takeTurn(hash: string): Promise<boolean> {
    if (this.pulling < this.downloadsAtOnce) {
      this.pulling++
      return true
    }
    if (!this.infos.has(hash) && !(await this.heldByRemote(hash))) return false
    if (this.pulling < this.downloadsAtOnce) {
      this.pulling++
      return true
    }
    return new Promise((resolve) => {
      this.turns.set(hash, resolve)
      const abandon = (): void => {
        if (this.turns.delete(hash)) resolve(false)
      }
      this.downloads.set(hash, { start: runTime(), received: 0, abandon })
    })
  }

  private endTurn(): void {
    for (const [hash, start] of this.turns) {
      // The turn goes from hand to hand: `pulling` stands.
      this.turns.delete(hash)
      this.downloads.delete(hash)
      return start(true)
    }
    this.pulling--
  }

  private async heldByRemote(hash: string): Promise<boolean> {
    for (const lane of this.readable) {
      const info = await Promise.race([lane.has(hash), lane.whenStopped.then(() => null)])
      if (info === null) continue
      if (!this.infos.has(hash)) this.infos.set(hash, info)
      return true
    }
    return false
  }

  /**
   * One ask of one remote: `hit` once the artifact is in local, `none` when
   * the remote holds none, `stalled` when it went quiet (`Stalled`), `failed`
   * on any other failure or a stop. `fresh` (`getSaved`): past a probe's
   * absence, and kept out of `downloads`, which `awaitOrRun` may abandon.
   */
  private async pullFrom(
    lane: RemoteLane,
    hash: string,
    ctx?: CacheGetContext,
    fresh = false,
  ): Promise<'hit' | 'none' | 'stalled' | 'failed'> {
    const fetchStart = performance.now()
    // A stopped run waits on no read: a download in flight held Ctrl-C until
    // its last byte. The body is cancelled.
    const stopped = lane.whenStopped.then((): typeof STOPPED => STOPPED)
    const pending = lane.get(hash, fresh)
    const remoteBody = await Promise.race([pending, stopped])
    if (remoteBody === STOPPED) {
      // A late answer's body would hold its connection to the exit.
      void pending.then((r) =>
        r !== undefined && r !== null && !(r instanceof Stalled) && r.body instanceof Response
          ? r.body.body?.cancel()
          : undefined,
      )
      return 'failed'
    }
    // The remote holds none: the one answer that says the key is gone.
    if (remoteBody === null) return 'none'
    if (remoteBody === undefined) return 'failed'
    if (remoteBody instanceof Stalled) return 'stalled'

    // Ingest the remote body with the caller's taskId and command and the
    // remote's durationMs. Without `ctx`, placeholders.
    const meta: IngestMeta = {
      taskId: ctx?.taskId ?? `${hash}#unknown`,
      command: ctx?.command ?? '',
      // Only a finite non-negative number is taken: a NaN failed the row's NOT
      // NULL after the rename and orphaned a valid hit's bytes.
      durationMs: durationOf(remoteBody.durationMs),
      ...(ctx?.outputs !== undefined ? { outputs: ctx.outputs } : {}),
    }
    const rows = this.keyRowsFor?.(hash)
    if (rows !== undefined) meta.inputComponents = rows
    let abandon = (): void => {}
    const abandoned = new Promise<typeof STOPPED>((resolve) => (abandon = () => resolve(STOPPED)))
    const dl: Download = { start: runTime(), received: 0, abandon }
    if (!fresh) this.downloads.set(hash, dl)
    const ends = Promise.race([stopped, abandoned])
    try {
      const ingest = this.local.ingest(
        hash,
        endsOnStop(remoteBody.body, ends, (n) => (dl.received += n), teardownTimeoutMs()),
        meta,
      )
      // quiet: raced and awaited below, where its error is reported
      ingest.catch(() => undefined)
      if ((await Promise.race([ingest, ends])) === STOPPED) return 'failed'
    } catch (err) {
      // Network bytes: a corrupt or truncated artifact is a miss, never a
      // crash. A corrupt local one is too (`Cache.restoreOutputs` drops it).
      lane.report('download', hash, err)
      if (!fresh) lane.wentSilent(fetchStart, err)
      // Bad bytes there: the re-run's save sends good ones over them.
      if (isCorruptArtifact(err)) lane.distrust(hash)
      return err instanceof Stalled ? 'stalled' : 'failed'
    } finally {
      // A `getSaved` pull beside this one is not in the map; another `get`'s is.
      if (this.downloads.get(hash) === dl) this.downloads.delete(hash)
    }
    lane.wentSilent(fetchStart)
    this.remoteSourced.set(hash, Math.round(performance.now() - fetchStart))
    const bytes = remoteBody.body instanceof Blob ? remoteBody.body.size : dl.received
    this.local.downloads.count++
    this.local.downloads.bytes += bytes
    // No probe answered for it (one failed, or the remote has no batch query):
    // the GET is the answer, kept as a probe's would be.
    if (!this.infos.has(hash)) {
      const info = { size: bytes, durationMs: meta.durationMs }
      this.infos.set(hash, info)
      this.local.remoteHits.record([hash], new Map([[hash, info]]))
    }
    return 'hit'
  }

  outputsPath(hash: string): string {
    return this.local.outputsPath(hash)
  }

  get localWritesEnabled(): boolean {
    return this.local.localWritesEnabled
  }

  artifactSize(hash: string): number | undefined {
    return this.local.artifactSize(hash)
  }

  outputBytes(hash: string): number | undefined {
    return this.local.outputBytes(hash)
  }

  discard(hash: string): Promise<void> {
    this.release(hash, false)
    return this.local.discard(hash)
  }

  async restoreOutputs(
    hash: string,
    projectDir: string,
    workspaceRoot?: string,
    outputs?: DeclaredOutputs,
  ): Promise<void> {
    await this.local.restoreOutputs(hash, projectDir, workspaceRoot, outputs)
  }

  async save(args: SaveArgs): Promise<void> {
    // Cache.save honours the local write gate.
    await this.local.save(args)
    const writable = this.lanes.filter((l) => l.write)
    if (writable.length === 0) return
    // Upload off the task's critical path, in each remote's bounded pool;
    // `run()` awaits `drainUploads()` before closing the cache. Errors warn and
    // never fail the task.
    //
    // Each job hands the plugin a file-backed Blob pinned under a private name
    // when it starts (`pinArtifact`): a queued job holds a path, not a buffer,
    // and every read sees the same bytes. If `vx cache clean` removed the
    // artifact first, the upload is skipped.
    const hash = args.hash
    const about = { durationMs: args.entry.durationMs, taskId: args.entry.taskId }
    const absent = args.absent === true
    // Local writes off: no artifact on disk to read later, so pack the bytes
    // NOW, while the outputs are on disk.
    let packed: Uint8Array | undefined
    if (!this.local.localWritesEnabled) {
      try {
        packed = await this.local.packArtifactBytes(args)
      } catch (err) {
        this.sent.set(hash, Promise.resolve(false))
        // The run's to say: what is built on it is not saved either.
        if (err instanceof OutputMovedError) throw err
        for (const lane of writable) lane.report('upload', hash, err)
        return
      }
    }
    // Held as a stored entry's upload is (below), so the bytes wait on disk:
    // held in memory, a run's every artifact would sit there until its end.
    let spilled: string | undefined
    if (packed !== undefined) {
      const file = path.join(os.tmpdir(), `vx-upload-${process.pid}-${randomUUID()}.tar.zst`)
      try {
        await Bun.write(file, packed)
        spilled = file
        packed = undefined
      } catch {
        // quiet: a local temp, no remote: none writable holds the bytes in memory.
      }
    }
    this.hold(hash, about, absent, writable, packed, spilled)
  }

  /**
   * Holds the upload of `hash` until the run's look under it passes. Built outside `save`:
   * a closure made in an async method keeps its arguments, and `args.entry`
   * carries the task's whole log (up to 16 Mi characters), held to the end.
   */
  private hold(
    hash: string,
    about: { durationMs: number; taskId: string },
    absent: boolean,
    writable: readonly RemoteLane[],
    kept: Uint8Array | undefined,
    spill: string | undefined,
  ): void {
    if (spill !== undefined) this.spills.add(spill)
    // quiet: removing a local temp, no remote; a leftover is the OS temp's.
    const unspill = (): void => {
      if (spill !== undefined && this.spills.delete(spill))
        void unlink(spill).catch(() => undefined)
    }
    const body = (): Promise<{ body: Blob; release?: () => Promise<void> }> =>
      kept !== undefined
        ? Promise.resolve({ body: new Blob([kept]) })
        : spill !== undefined
          ? Promise.resolve({ body: Bun.file(spill) })
          : this.local.pinArtifact(hash)
    const send = (): Promise<Uploaded> =>
      Promise.all(
        writable.map((lane) => lane.upload(hash, about, body, this.local.uploads, absent)),
      ).then((held) => (held.includes('held') ? 'held' : held.includes(true)))
    // Held until the run has looked at the inputs under it again, as it goes
    // (`SaveSettler`) or once its graph is done: one written after its key was
    // taken (a task writing into another project, an editor) has the entry
    // dropped (`discard`), and another machine must never replay it. One that
    // asks for its upload (`uploaded`) sends it.
    this.release(hash, false)
    let settle!: (sent: Promise<Uploaded>) => void
    this.sent.set(hash, new Promise<Uploaded>((resolve) => (settle = resolve)))
    this.held.set(hash, (go) => {
      if (!go) {
        unspill()
        settle(Promise.resolve(false))
        return
      }
      const sent = send()
      // quiet: each lane reports its own upload fault; `settle` hands the same promise on.
      void sent.finally(unspill).catch(() => undefined)
      settle(sent)
    })
  }

  /** Packed artifacts waiting in the OS temp folder for their upload. */
  private readonly spills = new Set<string>()

  /** Send the held upload of `hash` (`go`), or drop it. */
  private release(hash: string, go: boolean): void {
    const held = this.held.get(hash)
    if (held === undefined) return
    this.held.delete(hash)
    held(go)
  }

  /** Whether the upload of `hash` waits for the run's look (`hold`). */
  isHeld(hash: string): boolean {
    return this.held.has(hash)
  }

  uploaded(hash: string): Promise<Uploaded | undefined> {
    this.release(hash, true)
    return this.sent.get(hash) ?? Promise.resolve(undefined)
  }

  /**
   * True once a remote the run reads holds `hash`, uploading the local entry
   * where none does, to one it only writes too. A DTE worker restores from
   * remotes alone, so a hit only this cache held would fail its dependant there.
   */
  async share(hash: string): Promise<boolean> {
    for (const lane of this.readable) if ((await lane.has(hash)) !== null) return true
    return this.upload(hash, false)
  }

  /**
   * `share` for a run that writes no remote: under a key of its own, so what
   * the policy keeps from other runs stays kept, as `getSaved` reads past it.
   */
  async shareAs(hash: string, as: string): Promise<boolean> {
    const entry = await this.local.getIngested(hash)
    if (entry === null) return false
    const about = { durationMs: entry.durationMs, taskId: entry.taskId }
    return this.uploadTo(this.lanes, as, about, () => this.local.pinArtifactAs(hash, as))
  }

  refused(hash: string): string | undefined {
    for (const lane of this.lanes) {
      const why = lane.refused.get(hash)
      if (why !== undefined) return why
    }
    return undefined
  }

  /** `share`, over a remote copy another machine of the run found corrupt. */
  resend(hash: string): Promise<boolean> {
    return this.upload(hash, true)
  }

  private async upload(hash: string, over: boolean): Promise<boolean> {
    const lanes = this.lanes.filter((l) => l.write)
    if (lanes.length === 0) return false
    const entry = await this.local.getIngested(hash)
    if (entry === null) return false
    if (over) for (const lane of lanes) lane.distrust(hash)
    const about = { durationMs: entry.durationMs, taskId: entry.taskId }
    return this.uploadTo(lanes, hash, about, () => this.local.pinArtifact(hash))
  }

  private async uploadTo(
    lanes: readonly RemoteLane[],
    hash: string,
    about: { durationMs: number; taskId?: string },
    body: () => Promise<{ body: Blob; release: () => Promise<void> }>,
  ): Promise<boolean> {
    const held = await Promise.all(
      lanes.map((l) => l.upload(hash, about, body, this.local.uploads)),
    )
    return held.some((h) => h !== false)
  }

  /**
   * Resolves once every queued and in-flight upload settles; awaited before
   * `cache.close()`.
   */
  async drainUploads(): Promise<void> {
    for (const hash of [...this.held.keys()]) this.release(hash, true)
    await Promise.all(this.lanes.map((l) => l.drain()))
  }

  /** A stopped run waits on no remote read. */
  stopReads(): void {
    for (const lane of this.lanes) lane.stopReads()
  }

  /** Starts no more uploads and stops waiting on those in flight, nor on a read. */
  stopUploads(): void {
    for (const hash of [...this.held.keys()]) this.release(hash, false)
    for (const lane of this.lanes) lane.stop()
    // The process exits on this: an upload in flight never settles, and the
    // OS temp is a folder nothing of vx's cleans.
    for (const file of this.spills) rmSync(file, { force: true })
    this.spills.clear()
  }

  async ingest(hash: string, body: Blob | Response, meta: IngestMeta): Promise<void> {
    await this.local.ingest(hash, body, meta)
  }

  recordInputs(hash: string, components: readonly TaskInputComponent[]): void {
    this.local.recordInputs(hash, components)
  }

  stats(opts?: CacheStatsOptions): CacheStats {
    return this.local.stats(opts)
  }

  prune(options: PruneOptions): Promise<PruneResult> {
    return this.local.prune(options)
  }

  /** `run()` drains the uploads and prefetches first, so the repeat counts are final here. */
  close(): void {
    for (const lane of this.lanes) lane.close()
    this.local.close()
  }
}

function durationOf(ms: unknown): number {
  return typeof ms === 'number' && ms >= 0 && ms <= Number.MAX_SAFE_INTEGER ? Math.round(ms) : 0
}
