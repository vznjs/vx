// One declared remote as `LayeredCache` reaches it: what the run lets it do,
// the boundary its answers cross (a plugin's shape is checked, a throw becomes
// a miss), its upload pool, and its failures said once per class. Order across
// remotes and provenance are `LayeredCache`'s.

import {
  hookStarted,
  machineParallelism,
  maskedLine,
  notify,
  teardownTimeoutMs,
  thrownMessage,
  afterRunTime,
} from '../util/index.js'
import type { RemoteKeyTraffic, RemoteTraffic } from './cache.js'
import { NeverSent, type Uploaded } from './layer.js'
import type { ArtifactInfo, RemoteCacheLayer } from './layered-cache.js'

/**
 * A remote that went quiet past `run.pluginTimeout`: no answer, or no bytes.
 * The one failure worth asking again for an entry that must come home; a
 * refusal, a bad answer or bad bytes come back the same.
 */
export class Stalled extends Error {}
/** A body that broke off (a reset, a plugin's pace floor): worth asking again as well, though its remote answers. */
export class BrokeOff extends Stalled {}

/** One remote, resolved: its wire and what the run's policy and its `access` let it do. */
export interface ResolvedRemote {
  readonly remote: RemoteCacheLayer
  /** The plugin that supplied it, whose keychain its `open` reads; none for an injected layer. */
  readonly plugin?: string
  /** Cleared, with `write`, when the remote's `open` fails: off for the rest of the run. */
  read: boolean
  write: boolean
  /** Told of each failure this remote degrades to a miss; the default writes stderr. */
  readonly onError?: (err: Error) => void
}

/**
 * A fault of `r` degraded to a miss outside its lane, said as the lane says its
 * own: to `onError`, else stderr.
 */
export function sayRemoteFault(r: ResolvedRemote, e: Error): void {
  try {
    if (r.onError) r.onError(e)
    else notify({ kind: 'line', tone: 'warn', text: `[vx] remote cache: ${e.message}\n` })
    // quiet: a throwing reporter must never fail the run
  } catch {}
}

/**
 * Requests at once to a remote, by default: pnpm's network concurrency. A
 * request waits on the network, so the cap follows cores only past 21.
 */
export function networkConcurrency(): number {
  return Math.min(96, Math.max(machineParallelism() * 3, 64))
}

/** The seam call a failure happened in, as the warning names it. */
export type RemoteOp = 'probe' | 'download' | 'upload'

const PREPOSITION: Record<RemoteOp, string> = { probe: 'at', download: 'from', upload: 'to' }

/**
 * What a remote layer resolves is a plugin's, so its shape is a boundary: a
 * malformed answer is named and degraded to a miss, not blamed on the bytes.
 */
function invalidRemoteResult(what: string): Error {
  return new Error(
    `remote cache layer returned an invalid result: ${what} — a plugin bug, degraded to a miss`,
  )
}

/** A plugin's `ArtifactInfo`, keeping only the fields that are finite, non-negative numbers; null when it is no object. */
function artifactInfo(value: unknown): ArtifactInfo | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const { size, durationMs } = value as Record<string, unknown>
  const ok = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0
  return { ...(ok(size) ? { size } : {}), ...(ok(durationMs) ? { durationMs } : {}) }
}

function isBody(value: unknown): value is Blob | Response {
  return value instanceof Blob || value instanceof Response
}

function describeValue(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'an array'
  // The pre-stream contract's shape, named so an unported layer reads its fix.
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value))
    return `a ${value.constructor.name}`
  return typeof value === 'object' ? 'an object' : typeof value
}

/** The layer's `endpoint` as it may be printed: no userinfo, query or fragment. */
function printableEndpoint(endpoint: unknown): string | undefined {
  if (typeof endpoint !== 'string' || endpoint === '') return undefined
  // One no parser reads (a password with `/`, `?` or `#` unescaped): its
  // userinfo ends at the last `@`, and was printed whole.
  if (!URL.canParse(endpoint)) return endpoint.replace(/^([a-z][a-z0-9+.-]*:\/\/)?.*@/is, '$1***@')
  const u = new URL(endpoint)
  // `u:123/ss@host` parses, its password read as a port and a path; a
  // path `@` with no port before it is kept.
  const portShaped = /^([a-z][a-z0-9+.-]*:\/\/)[^/?#@]*:\d+\/[^?#]*@/i
  if (u.username === '' && u.password === '' && portShaped.test(endpoint)) {
    return endpoint.replace(portShaped, '$1***@').replace(/[?#].*$/s, '')
  }
  if (u.username === '' && u.password === '' && u.search === '' && u.hash === '') return endpoint
  u.username = ''
  u.password = ''
  u.search = ''
  u.hash = ''
  return u.toString()
}

/**
 * What makes two failures one class: the error's `code` when it has one (gRPC
 * writes elapsed time into its message), else the message without the hash. Not
 * the operation: an unreachable server fails probe, download and upload alike.
 */
function failureClass(err: Error, hash: string | undefined): string {
  const code = (err as { code?: unknown }).code
  if (typeof code === 'string' || typeof code === 'number') return `${err.name}\0${code}`
  return hash === undefined ? err.message : err.message.replaceAll(hash, '\0')
}

/** A batch probe names no one hash, so its line counts them. */
function batchOf(hashes: readonly string[]): { batch: string } {
  return { batch: `of ${hashes.length} artifact${hashes.length === 1 ? '' : 's'}` }
}

/**
 * Until when (`performance.now()`) the next runs of this process do not wait for
 * a remote that gave a whole run no answer, by endpoint: with the server out of
 * reach, each save under `vx watch` waited for it anew.
 */
const outOfReach = new Map<string, number>()
const OUT_OF_REACH_MS = 30_000

export class RemoteLane {
  private readonly resolved: ResolvedRemote
  private readonly remote: RemoteCacheLayer
  private readonly endpoint: string | undefined
  private readonly onError: ((err: Error) => void) | undefined

  /**
   * Hashes a batch probe found absent here, so a later fetch skips this
   * remote without a round-trip. Same point-in-time staleness as the probe.
   */
  private readonly absent = new Set<string>()
  /** What a `hasMany` said this remote holds, as `absent` records the rest. */
  private readonly held = new Map<string, ArtifactInfo>()
  /** Keys whose bytes here did not read back (`distrust`). */
  private readonly distrusted = new Set<string>()
  /** Keys another machine of the run saved where this one reads (`savedByRun`). */
  private readonly savedElsewhere = new Set<string>()
  /** Keys whose bytes this remote can never take, each with why. */
  readonly refused = new Map<string, string>()

  /**
   * A remote the run writes but does not read (`--force`): which up-front keys
   * it holds, from one `hasMany`. `found` is null when the probe failed.
   */
  private presence:
    | Promise<{ asked: Set<string>; found: Map<string, ArtifactInfo> | null } | null>
    | undefined

  private readonly uploadQueue: Array<() => Promise<void>> = []
  private activeUploads = 0
  private drainWaiters: Array<() => void> = []
  /** Set by `stop()`: no upload starts and the drain waits on none. */
  private stopped = false
  private onStop: () => void = () => {}
  private readonly stopping = new Promise<void>((resolve) => {
    this.onStop = resolve
  })

  /**
   * One entry per failure class said; `repeats` counts the ones held back,
   * since concurrent requests would print one line each.
   */
  private readonly reported = new Map<
    string,
    { cause: string; repeats: number; asked: Set<string> }
  >()

  constructor(
    resolved: ResolvedRemote,
    private readonly traffic: RemoteTraffic,
    /** Background PUTs at once; excess uploads queue and drain FIFO. */
    private readonly uploadConcurrency: number = networkConcurrency(),
  ) {
    this.resolved = resolved
    this.remote = resolved.remote
    this.onError = resolved.onError
    this.endpoint = printableEndpoint(resolved.remote.endpoint)
    if (performance.now() < (outOfReach.get(this.endpoint ?? '') ?? 0))
      this.skipped = new Stalled('it gave no answer a moment ago')
  }

  /** An earlier run got no answer, and said so: this one's reads miss at once. */
  private readonly skipped: Stalled | undefined
  /** Any answer in this run: the server is there, however slow one download is. */
  private reached = false

  private answered(): void {
    // Off, a layer answers by itself.
    if (this.remote.off === true) return
    this.reached = true
    if (this.endpoint !== undefined) outOfReach.delete(this.endpoint)
  }

  private noAnswer(err: unknown): void {
    if (this.reached || this.endpoint === undefined || err instanceof BrokeOff) return
    const code = (err as { code?: unknown } | null | undefined)?.code
    if (err instanceof Stalled || code === 'ECONNREFUSED' || code === 'ConnectionRefused')
      outOfReach.set(this.endpoint, performance.now() + OUT_OF_REACH_MS)
  }

  /**
   * A call into the plugin's layer, marked as its hook until it settles: one
   * that never does strands the run, and the exit names the plugin.
   */
  private async asked<T>(method: string, call: () => T | Promise<T>): Promise<T> {
    if (this.resolved.plugin === undefined) return call()
    const settled = hookStarted(this.resolved.plugin, `cache ${method}`)
    try {
      return await call()
    } finally {
      settled()
    }
  }

  /**
   * `answer`, or a throw once `run.pluginTimeout` passes with none: a remote
   * never breaks a run, and a `get` or `has` that never settled held its task and the
   * run forever. It bounds the wait for an answer; the body's bytes are
   * bounded apart, by the time between them (`endsOnStop`). The throw is a
   * miss, said as every failure is; `'0ms'` bounds nothing. A layer whose server
   * is there names its own bound (`answerMs`): one that starts on the first
   * request answered after 4 s, and each hit asked meanwhile was run instead.
   */
  private bounded<T>(method: string, answer: Promise<T>): Promise<T> {
    const ms = teardownTimeoutMs()
    if (ms === 0) return answer
    let timer: { clear: () => void } | undefined
    const late = new Promise<never>((_, reject) => {
      const say = (after: string): Stalled => {
        const err = new Stalled(`${method}() did not answer within ${after} — degraded to a miss`)
        reject(err)
        return err
      }
      timer = afterRunTime(ms, () => {
        const own = this.remote.answerMs
        if (typeof own === 'number' && own > ms)
          timer = afterRunTime(own - ms, () => say(`${own} ms`))
        else {
          const err = say(`${ms} ms (run.pluginTimeout)`)
          // Only a layer that names `answerMs` tells a server reached from one not.
          if ('answerMs' in this.remote) this.unreached = err
        }
      })
    })
    return Promise.race([answer, late]).finally(() => timer?.clear())
  }

  /** The answer waited out for a server no connection had reached. */
  private unreached: Stalled | undefined
  /**
   * Downloads that got no answer, or no end to one, each begun after the one
   * before had failed: past a second, the server is gone until one lands. Only
   * where the user limits them (`fewAtOnce`): there each of the rest waited as
   * long again, where 64 at once are soon through. All under way at once go silent in one short pause: they count once.
   */
  fewAtOnce = false
  private silent: { count: number; at: number; err: Stalled } | undefined
  /** A download begun at `begun` (`performance.now()`) failed with `err`, or ended well with none. */
  wentSilent(begun: number, err?: unknown): void {
    if (!(err instanceof Stalled) || err instanceof BrokeOff) this.silent = undefined
    else if (this.silent === undefined || begun >= this.silent.at)
      this.silent = { count: (this.silent?.count ?? 0) + 1, at: performance.now(), err }
  }

  get read(): boolean {
    return this.resolved.read
  }

  get write(): boolean {
    return this.resolved.write
  }

  /**
   * Existence probe; a failure is a miss. A key a `hasMany` this run
   * answered for is not asked again: `--dry` batches its keys first.
   */
  async has(hash: string): Promise<ArtifactInfo | null> {
    const held = this.held.get(hash)
    if (held !== undefined) return held
    if (this.absent.has(hash)) return null
    let found: unknown
    try {
      found = await this.bounded(
        'has',
        this.asked('has', () => this.remote.has(hash)),
      )
    } catch (err) {
      this.report('probe', hash, err)
      return null
    }
    this.answered()
    if (found === null || found === undefined) return null
    const info = artifactInfo(found)
    if (info === null)
      this.report(
        'probe',
        hash,
        invalidRemoteResult(
          `has() resolved ${describeValue(found)} (expected { size, durationMs } or null)`,
        ),
      )
    return info
  }

  /**
   * The subset of `hashes` stored here in one round trip, recording the rest
   * absent; `null` when this remote cannot batch or the probe failed.
   */
  async hasMany(hashes: readonly string[]): Promise<Map<string, ArtifactInfo> | null> {
    const remote = this.remote
    if (remote.hasMany === undefined) return null
    let found: unknown
    try {
      found = await this.bounded(
        'hasMany',
        this.asked('hasMany', () => remote.hasMany!(hashes)),
      )
    } catch (err) {
      this.report('probe', batchOf(hashes), err)
      return null
    }
    this.answered()
    if (found === null || found === undefined) return null
    if (!(found instanceof Map)) {
      this.report(
        'probe',
        batchOf(hashes),
        invalidRemoteResult(
          `hasMany() resolved ${describeValue(found)} (expected a Map of the hashes present, or null)`,
        ),
      )
      return null
    }
    const out = new Map<string, ArtifactInfo>()
    for (const h of hashes) {
      const info = found.has(h) ? (artifactInfo(found.get(h)) ?? {}) : undefined
      if (info === undefined) this.absent.add(h)
      else {
        this.held.set(h, info)
        out.set(h, info)
      }
    }
    return out
  }

  /**
   * `hashes` asked one by one, `concurrency` at a time, recording the rest
   * absent. Null when any probe failed: the answer is not complete.
   */
  async hasEach(
    hashes: readonly string[],
    concurrency: number,
  ): Promise<Map<string, ArtifactInfo> | null> {
    const out = new Map<string, ArtifactInfo>()
    const absent: string[] = []
    let failed = false
    let next = 0
    const one = async (): Promise<void> => {
      while (!failed && next < hashes.length) {
        const h = hashes[next++]!
        let found: unknown
        try {
          found =
            this.held.get(h) ??
            (this.absent.has(h) ? null : await this.asked('has', () => this.remote.has(h)))
        } catch (err) {
          this.report('probe', h, err)
          failed = true
          return
        }
        if (found === null || found === undefined) absent.push(h)
        else out.set(h, artifactInfo(found) ?? {})
      }
    }
    await Promise.all(Array.from({ length: Math.max(1, concurrency) }, one))
    if (failed) return null
    for (const h of absent) this.absent.add(h)
    for (const [h, info] of out) this.held.set(h, info)
    return out
  }

  /**
   * The artifact's body: null on a miss or known absence (unless `fresh`: saved
   * since the probe), `Stalled` when no answer came in time, undefined on any
   * other failure or a malformed answer.
   */
  async get(
    hash: string,
    fresh = false,
  ): Promise<{ body: Blob | Response; durationMs?: number } | null | undefined | Stalled> {
    if (!fresh && this.absent.has(hash)) return null
    // The first downloads waited for a server no connection reaches: each of
    // the rest would wait as long, a few at a time (300 of them: a minute).
    if (!fresh && this.unreached !== undefined && this.remote.answerMs === undefined) {
      this.report('download', hash, this.unreached)
      return this.unreached
    }
    if (!fresh && this.fewAtOnce && this.silent !== undefined && this.silent.count > 1) {
      this.report('download', hash, this.silent.err)
      return this.silent.err
    }
    if (!fresh && this.skipped !== undefined && !this.reached) return this.skipped
    const begun = performance.now()
    let result: unknown
    try {
      result = await this.bounded(
        'get',
        this.asked('get', () => this.remote.get(hash)),
      )
    } catch (err) {
      // Asked again and again, one entry that must come home would be a second by itself.
      if (!fresh) this.wentSilent(begun, err)
      this.noAnswer(err)
      this.report('download', hash, err)
      return err instanceof Stalled ? err : undefined
    }
    if (result === undefined) return undefined
    this.answered()
    if (!result) {
      this.wentSilent(begun)
      // Gone, whatever a probe said: the re-run's save uploads it.
      this.held.delete(hash)
      return null
    }
    if (typeof result !== 'object' || !isBody((result as { body?: unknown }).body)) {
      const shape =
        typeof result !== 'object'
          ? describeValue(result)
          : `body is ${describeValue((result as { body?: unknown }).body)}`
      this.report(
        'download',
        hash,
        invalidRemoteResult(
          `get() resolved ${shape} (expected { body: Blob | Response, durationMs } or null)`,
        ),
      )
      return undefined
    }
    // It holds the key: a save of it after this restore uploads nothing.
    const got = result as { body: Blob | Response; durationMs?: number }
    this.held.set(hash, got.durationMs === undefined ? {} : { durationMs: got.durationMs })
    return got
  }

  /**
   * Another machine of the run saved `hash` where this one reads (a store
   * `docker()` workers share), and uploaded it: an upload asks first, past the
   * run's probe, which ran before that save. Asked by its `restore`, a
   * worker's entry went up twice, from it and from here.
   */
  savedByRun(hash: string): void {
    this.absent.delete(hash)
    this.savedElsewhere.add(hash)
  }

  /** `hash`'s bytes here are unreadable: a save of it uploads, held or not. */
  distrust(hash: string): void {
    this.distrusted.add(hash)
  }

  /**
   * `hash` came from here after a download of it failed: the task's row does
   * not say a failure its entry got past.
   */
  landed(hash: string): void {
    const key = this.traffic.keys.get(hash)
    if (key !== undefined) key.failures = key.failures.filter((f) => !f.startsWith('download: '))
  }

  /**
   * `hash` was read from here after another machine of the run saved it: the
   * task's save is this remote's, though this machine sent nothing.
   */
  savedByWorker(hash: string): void {
    this.trafficOf(hash).landed = true
  }

  /** `savedByWorker`, of an entry this machine never read: this remote holds it. */
  tookFromWorker(hash: string): void {
    this.held.set(hash, {})
    this.savedByWorker(hash)
  }

  /**
   * Start the batch probe `presence` reads. A lane that reads, never writes, or
   * cannot batch ignores it.
   */
  probeBeforeUpload(hashes: Promise<readonly string[]>): void {
    if (this.read || !this.write || this.remote.hasMany === undefined) return
    this.presence = hashes.then(
      async (asked) =>
        asked.length === 0 ? null : { asked: new Set(asked), found: await this.hasMany(asked) },
      () => null,
    )
  }

  /**
   * Whether this remote holds `hash`, asked only by a lane the run does not
   * read: an entry is immutable, so it is not sent again. From the batch probe,
   * else one `has`; a failure reads as absent.
   */
  private async holds(hash: string): Promise<boolean> {
    const probed = this.savedElsewhere.has(hash) ? undefined : await this.presence
    if (probed !== undefined && probed !== null && probed.found !== null && probed.asked.has(hash))
      return probed.found.has(hash)
    return (await this.has(hash)) !== null
  }

  /**
   * Queue a PUT in this remote's pool; `body` is asked for when the job starts.
   * Resolves true once the remote took `hash`, `'held'` where it kept the copy it
   * had. `absent`: no remote held it when the run asked.
   */
  upload(
    hash: string,
    about: { durationMs: number; taskId?: string },
    body: () => Promise<{ body: Blob; release?: () => Promise<void> }>,
    tally: { count: number; bytes: number; ms: number; failed: number },
    absent = false,
  ): Promise<Uploaded> {
    const key = this.trafficOf(hash)
    key.uploading++
    this.traffic.inFlight++
    const { promise, resolve } = Promise.withResolvers<Uploaded>()
    this.uploadQueue.push(async () => {
      let release: (() => Promise<void>) | undefined
      let holds: Uploaded = false
      try {
        if (this.stopped) return
        // A key whose bytes here did not read back is sent over them.
        const distrusted = this.distrusted.has(hash)
        const elsewhere = this.savedElsewhere.has(hash)
        const known = !distrusted && !elsewhere && (absent || this.absent.has(hash))
        if (!distrusted) {
          if (this.held.has(hash)) return void (holds = 'held')
          if (!known && (!this.read || elsewhere) && (await this.holds(hash)))
            return void (holds = 'held')
        }
        if (this.stopped) return
        const start = performance.now()
        const got = await body()
        release = got.release
        if (known) this.remote.missing?.(hash)
        const meta = distrusted ? { ...about, replace: true as const } : about
        const answer = await this.asked('put', () => this.remote.put(hash, got.body, meta))
        if (answer === false) return
        this.answered()
        if (answer === 'held') return void (holds = 'held')
        if (typeof answer === 'object') return void this.refused.set(hash, answer.refused)
        holds = true
        tally.count++
        tally.bytes += got.body.size
        tally.ms += Math.round(performance.now() - start)
        key.landed = true
      } catch (err) {
        tally.failed++
        if (err instanceof NeverSent) this.refused.set(hash, err.message)
        this.report('upload', hash, err)
      } finally {
        await release?.()
        key.uploading--
        this.traffic.inFlight--
        // Nothing sent and nothing failed (the remote held it, or the run
        // stopped first): no traffic, so the footer counts no upload.
        if (key.uploading === 0 && !key.landed && key.failures.length === 0)
          this.traffic.keys.delete(hash)
        if (holds !== false) this.traffic.saves.set(hash, true)
        else if (this.remote.off === true && !this.traffic.saves.has(hash))
          this.traffic.saves.set(hash, false)
        resolve(holds)
      }
    })
    this.pump()
    return promise
  }

  /** Settles when the run is stopped (`stopReads`). */
  get whenStopped(): Promise<void> {
    return this.stopping
  }

  /** Resolves once every queued and in-flight upload has settled, or the run was stopped. */
  async drain(): Promise<void> {
    // A probe no upload waited on still runs: settled before the run tears
    // the plugin down.
    await Promise.race([this.presence, this.stopping])
    if (this.stopped || (this.activeUploads === 0 && this.uploadQueue.length === 0)) return
    await new Promise<void>((resolve) => this.drainWaiters.push(resolve))
  }

  /** The run was stopped: it waits on no read. */
  stopReads(): void {
    this.onStop()
  }

  /**
   * Queued uploads never start and the drain stops waiting on ones in flight,
   * which a plugin cannot be asked to cancel. A slow remote must not hold a
   * stopped run past the signal's exit bound.
   */
  stop(): void {
    this.stopped = true
    this.stopReads()
    for (const resolve of this.drainWaiters.splice(0)) resolve()
  }

  /** Say the held-back repeats; the run drained first, so the counts are final. */
  close(): void {
    for (const { cause, repeats } of this.reported.values()) {
      if (repeats === 0) continue
      this.emit(
        new Error(
          `${repeats} more request${repeats === 1 ? '' : 's'} failed the same way: ${cause}`,
        ),
      )
    }
    this.reported.clear()
  }

  /**
   * `subject` is the hash, or the batch for `hasMany`: the wire's own message
   * says what went wrong, not on what or where.
   */
  report(op: RemoteOp, subject: string | { batch: string }, err: unknown): void {
    const e = err instanceof Error ? err : new Error(thrownMessage(err))
    const hash = typeof subject === 'string' ? subject : undefined
    // A batch probe's failure is no one task's: each hash is asked again alone,
    // and that ask counts. Nor is one that turned the remote off: it is the
    // run's.
    if (hash !== undefined && this.remote.off !== true) {
      const failures = this.trafficOf(hash).failures
      // A server's reply may echo the token it was sent: the row and the
      // telemetry record keep it, as the warning does, masked.
      const said = maskedLine(`${op}: ${e.message}`)
      if (!failures.includes(said)) failures.push(said)
    }
    const cls = failureClass(e, hash)
    const seen = this.reported.get(cls)
    if (seen !== undefined) {
      // A key asked again (`getSaved`) is one request that failed, not more.
      const asked = hash === undefined ? undefined : `${op}\0${hash}`
      if (asked === undefined || !seen.asked.has(asked)) seen.repeats++
      if (asked !== undefined) seen.asked.add(asked)
      return
    }
    // The repeats are other artifacts, so the line that counts them must not
    // name this one.
    const cause = hash === undefined ? e.message : e.message.replaceAll(hash, '<hash>')
    this.reported.set(cls, {
      cause,
      repeats: 0,
      asked: new Set(hash === undefined ? [] : [`${op}\0${hash}`]),
    })
    const what = typeof subject === 'string' ? subject : subject.batch
    const where = this.endpoint === undefined ? '' : ` ${PREPOSITION[op]} ${this.endpoint}`
    this.emit(new Error(`${op} ${what}${where} failed: ${e.message}`, { cause: e }))
  }

  private trafficOf(hash: string): RemoteKeyTraffic {
    let key = this.traffic.keys.get(hash)
    if (key === undefined) {
      key = { uploading: 0, landed: false, failures: [] }
      this.traffic.keys.set(hash, key)
    }
    return key
  }

  private pump(): void {
    while (this.activeUploads < this.uploadConcurrency && this.uploadQueue.length > 0) {
      const job = this.uploadQueue.shift()!
      this.activeUploads++
      // Jobs never reject (each wraps its PUT in the never-fail guard).
      void job().finally(() => {
        this.activeUploads--
        this.pump()
      })
    }
    if (this.activeUploads === 0 && this.uploadQueue.length === 0 && this.drainWaiters.length > 0) {
      const waiters = this.drainWaiters
      this.drainWaiters = []
      for (const w of waiters) w()
    }
  }

  private emit(e: Error): void {
    // The remote cache is optional: NO remote failure, a throwing reporter
    // included, may fail the run.
    try {
      if (this.onError) this.onError(e)
      else notify({ kind: 'line', tone: 'warn', text: `[vx] remote cache: ${e.message}\n` })
    } catch {
      // swallow — reporting must never escalate
    }
  }
}
