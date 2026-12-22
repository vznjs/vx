// The OTLP telemetry sink — accumulates a run's records into OTLP trace +
// metric payloads and ships them over HTTP/JSON, at the run's end or, live,
// as each task ends. Observe-only: it implements
// core's TelemetrySink (records in, nothing out). Never-fail: every network
// error is swallowed, the POST is time-bounded, and the upload is idempotent —
// a down collector can never affect a run.

import { TaskLogBuffer } from '@vzn/vx'
import type {
  RunContextRecord,
  RunSummaryRecord,
  TaskLogEntry,
  TaskTelemetry,
  TelemetryRecord,
  TelemetrySink,
} from '@vzn/vx'
import {
  buildEventLogsRequest,
  buildLogsRequest,
  buildMetricsRequest,
  buildTaskMetricsRequest,
  buildTraceRequest,
  type LiveEvent,
  type OtlpSpan,
  type TaskMetricPoint,
  runResource,
  runSpanAttributes,
  SPAN_KIND_INTERNAL,
  dependencyLink,
  stageSpan,
  taskSpanEvents,
  runStatusCode,
  taskSpanAttributes,
  taskStatusCode,
} from './otlp.js'

/** A POST function — injected in tests, defaults to fetch. Returns nothing;
 *  errors are the sink's to swallow. */
export type PostFn = (
  url: string,
  body: string,
  headers: Record<string, string>,
  signal?: AbortSignal,
  tls?: OtlpTls,
) => Promise<void>

/** PEM text from `OTEL_EXPORTER_OTLP_*CERTIFICATE` / `*CLIENT_KEY`, as fetch takes it. */
export interface OtlpTls {
  ca?: string
  cert?: string
  key?: string
}

type OtelSignal = 'traces' | 'metrics' | 'logs'

export interface OtelSinkConfig {
  tracesUrl: string
  metricsUrl: string
  logsUrl: string
  serviceName: string
  /** `OTEL_RESOURCE_ATTRIBUTES`, under vx's own service identity. */
  resource?: Readonly<Record<string, string>>
  /** Signals the env asks to export over gRPC, which vx does not speak. */
  grpc?: readonly OtelSignal[]
  headers: Record<string, string>
  /** Per signal, over `headers`. */
  signalHeaders?: Partial<Record<OtelSignal, Record<string, string>>>
  /** Signals sent gzipped (`OTEL_EXPORTER_OTLP_COMPRESSION=gzip`). */
  gzip?: readonly OtelSignal[]
  /** Per signal: a collector's CA, and a client certificate for mutual TLS. */
  tls?: Partial<Record<OtelSignal, OtlpTls>>
  /** Send each task's span, metrics and log as it ends, not all at the run's end. */
  live?: boolean
  /** Live mode's batch window (ms): what ends within it goes in one send. Default 1000. */
  liveBatchMs?: number
  /** False when `OTEL_TRACES_EXPORTER` names no `otlp` (e.g. `none`); absent is true. */
  tracesEnabled?: boolean
  metricsEnabled: boolean
  cumulative?: boolean
  logsEnabled: boolean
  timeoutMs: number
  /** Per signal, over `timeoutMs` (`OTEL_EXPORTER_OTLP_<SIGNAL>_TIMEOUT`). */
  signalTimeoutMs?: Partial<Record<OtelSignal, number>>
  post?: PostFn
  warn?: (message: string) => void
}

const defaultPost =
  (timeoutMs: number): PostFn =>
  async (url, json, headers, deadline, tls) => {
    // Compressed once, not per attempt; the header says the sink asked.
    const body = headers['content-encoding'] === 'gzip' ? Bun.gzipSync(json) : json
    // A collector that sheds load (429, 502, 503, 504, or a dropped connection)
    // is retried twice, as the OTLP spec asks of exporters: the export was
    // dropped whole on the first 503. The flush deadline still bounds it all.
    for (let attempt = 0; ; attempt++) {
      try {
        return await postOnce(url, body, headers, timeoutMs, deadline, tls)
      } catch (err) {
        const retry = err instanceof OtlpRetryable ? err.afterMs : undefined
        const delay = RETRY_DELAYS_MS[attempt]
        if (retry === undefined || delay === undefined || deadline?.aborted === true) {
          throw err instanceof OtlpRetryable ? err.refused : err
        }
        // The deadline ended the wait: core has given up on the flush, and the
        // refusal is what to tell.
        if (await sleepUnless(retry > 0 ? Math.min(retry, MAX_RETRY_AFTER_MS) : delay, deadline)) {
          throw err instanceof OtlpRetryable ? err.refused : err
        }
      }
    }
  }

/** fetch refused the server's certificate (untrusted, expired, wrong name). */
function isCertificateRefusal(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code
  return (
    typeof code === 'string' &&
    (code.includes('CERT') || code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE')
  )
}

const RETRY_DELAYS_MS = [200, 800] as const
const LIVE_BATCH_MS = 1000
const MAX_TIMER_MS = 2 ** 31 - 1
const MAX_RETRY_AFTER_MS = 2000
const RETRYABLE_STATUS = new Set([429, 502, 503, 504])

/** A 413: the collector's limit is under this body, so it goes again in halves. */
class OtlpTooLarge extends Error {}

/** A failure worth another attempt; `afterMs` is the collector's Retry-After, or 0. */
class OtlpRetryable extends Error {
  constructor(
    readonly refused: Error,
    readonly afterMs: number,
  ) {
    super(refused.message)
  }
}

/** Resolves true when `deadline` ended the wait. */
function sleepUnless(ms: number, deadline: AbortSignal | undefined): Promise<boolean> {
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer)
      deadline?.removeEventListener('abort', done)
      resolve(deadline?.aborted === true)
    }
    const timer = setTimeout(done, ms)
    deadline?.addEventListener('abort', done, { once: true })
  })
}

// Takes the CONFIGURED timeout. It used to abort on a literal 15 s while
// `timeoutMs` was resolved, defaulted and stored and then read by nobody, so
// `otel({ timeoutMs: 1000 })` waited fifteen seconds on a hanging collector.
// Clearable timer, not AbortSignal.timeout: the latter's internal timer is not
// unref'd and would keep a CLI process alive until it fires, well after the
// POST resolved.
async function postOnce(
  url: string,
  body: string | Uint8Array,
  headers: Record<string, string>,
  timeoutMs: number,
  deadline: AbortSignal | undefined,
  tls: OtlpTls | undefined,
): Promise<void> {
  const controller = new AbortController()
  // A timer past 2^31-1 ms fires after 1 ms: OTEL_EXPORTER_OTLP_TIMEOUT=1e10
  // aborted every export at once. The spec defines that value, so it is held to
  // the longest a timer waits; the option is refused at the call. The reason is
  // what fetch rejects with, so the warning names the timeout spent; a bare
  // abort said only "The operation was aborted."
  const timer = setTimeout(
    () => controller.abort(new Error(`no answer within ${timeoutMs} ms`)),
    Math.min(timeoutMs, MAX_TIMER_MS),
  )
  // Core's flush deadline ends the POST too: `timeoutMs` (15 s by default)
  // alone held the process that long after the run.
  const onDeadline = (): void => controller.abort(deadline?.reason)
  deadline?.addEventListener('abort', onDeadline, { once: true })
  try {
    let res: Response
    try {
      res = await fetch(url, {
        method: 'POST',
        body,
        headers,
        signal: controller.signal,
        // An OTLP header is often the vendor's API key, and fetch drops only
        // `Authorization` on a redirect to another origin: a collector's 307
        // sent the key there. The OTel SDK exporters follow none.
        redirect: 'manual',
        ...(tls === undefined ? {} : { tls }),
      })
    } catch (err) {
      // A connection that failed is worth a retry; one this side aborted is
      // not, nor a certificate this side refused, nor a port nothing listens
      // on: each fails the same way every time, and the retries spent a second
      // of the flush on it, a warm no-op's too.
      if (controller.signal.aborted) throw err
      if ((err as { code?: unknown } | null)?.code === 'ECONNREFUSED') throw err
      if (isCertificateRefusal(err)) {
        throw new Error(
          `${err instanceof Error ? err.message : String(err)} — for a collector behind a private CA, set OTEL_EXPORTER_OTLP_CERTIFICATE to its CA's PEM file`,
        )
      }
      throw new OtlpRetryable(err instanceof Error ? err : new Error(String(err)), 0)
    }
    // A collector that REFUSES the export still ANSWERS: only one that cannot
    // be reached throws. Until this read the status, a 401 from a wrong token,
    // a 404 from a wrong path and a 500 from a wedged collector each exported
    // nothing and said nothing, for every run (walked the adopter's path). The
    // body is the collector's own explanation, so a line of it rides the
    // message. quiet: the status alone still names the refusal
    const text = hideHeaders(await upTo(res, REPLY_BYTES).catch(() => ''), headers)
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location')
      const to = location === null ? null : URL.parse(location, url)
      throw new Error(
        `HTTP ${res.status}: the collector redirected${to === null ? '' : ` to ${shownUrl(to.href)}`}; OTLP exporters follow no redirect — set the endpoint to where it points`,
      )
    }
    if (!res.ok) {
      const refused =
        res.status === 413
          ? new OtlpTooLarge(`HTTP 413${detail(text)}`)
          : new Error(`HTTP ${res.status}${detail(text)}`)
      if (!RETRYABLE_STATUS.has(res.status)) throw refused
      throw new OtlpRetryable(refused, retryAfterMs(res.headers.get('retry-after')))
    }
    // OTLP's other silent loss: a 200 whose body says part of the export
    // was dropped (over quota, past a limit). Success at the transport,
    // missing data in the collector.
    const rejected = partialSuccess(text)
    if (rejected !== undefined) throw rejected
  } finally {
    clearTimeout(timer)
    deadline?.removeEventListener('abort', onDeadline)
  }
}

/** Shorter values are not hidden, as core masks none under 6 characters: each would blank common words. */
const MIN_HIDDEN_CHARS = 6

/**
 * `text` with each header value the user gave written `***`, and the
 * credential of a `<scheme> <credential>` one: a header is often the
 * vendor's key, and a collector that echoed what it refused printed it in
 * the warning. vx-otel's own `content-type` and `content-encoding` are no secret.
 */
function hideHeaders(text: string, headers: Record<string, string>): string {
  const values = new Set<string>()
  for (const [k, v] of Object.entries(headers)) {
    if (k === 'content-type' || k === 'content-encoding') continue
    values.add(v)
    const credential = /^\S+\s+(\S+)$/.exec(v)?.[1]
    if (credential !== undefined) values.add(credential)
  }
  let out = text
  for (const v of [...values].sort((a, b) => b.length - a.length))
    if (v.length >= MIN_HIDDEN_CHARS) out = out.replaceAll(v, '***')
  return out
}

/**
 * Room for a collector's error line or partial-success JSON: read whole,
 * an endless 200 grew vx to 2.1 GB RSS within the flush deadline.
 */
const REPLY_BYTES = 64 * 1024

/**
 * A body's first `max` bytes as text, the rest cancelled unread
 * (vx-history's and vx-cache's `upTo`).
 */
async function upTo(res: Response, max: number): Promise<string> {
  const reader = res.body?.getReader()
  if (reader === undefined) return ''
  const parts: Uint8Array[] = []
  let n = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    parts.push(value)
    n += value.byteLength
    if (n > max) {
      // quiet: the rest is unwanted; its cancel adds nothing
      await reader.cancel().catch(() => {})
      return Buffer.concat(parts).subarray(0, max).toString('utf8')
    }
  }
  return Buffer.concat(parts).toString('utf8')
}

/**
 * A `Retry-After` in ms, or 0: seconds, or an HTTP date (RFC 9110), which
 * `Number()` read as NaN and the retry came at the default delay.
 */
function retryAfterMs(value: string | null): number {
  if (value === null) return 0
  const seconds = Number(value)
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now()
  return Number.isFinite(ms) && ms > 0 ? ms : 0
}

/**
 * One line of a collector's error body, bounded, each control written as
 * `\xNN`: it is remote text, and an `ESC ]` in it retitled the terminal the
 * warning printed to.
 */
function detail(body: string): string {
  const line = body
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200)
    // oxlint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f-\x9f]/g, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}`)
  return line === '' ? '' : `: ${line}`
}

/** An export the collector accepted whole, with a word about it. */
class OtlpWarning extends Error {}

/**
 * The OTLP `partialSuccess` shape, when it says something: the rejected
 * counts are int64-as-string, and a response with the field present but
 * everything zero is a plain success (the spec's own example). Counts of
 * zero with a message is the spec's warning: the export was accepted.
 */
function partialSuccess(body: string): Error | undefined {
  if (!body.includes('partialSuccess')) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
    // quiet: not JSON: the caller says the body as text
  } catch {
    return undefined
  }
  const ps = (parsed as { partialSuccess?: Record<string, unknown> })?.partialSuccess
  if (ps === undefined || ps === null) return undefined
  const counts = (['rejectedSpans', 'rejectedDataPoints', 'rejectedLogRecords'] as const)
    .map((k) => [k, Number(ps[k] ?? 0)] as const)
    .filter(([, n]) => Number.isFinite(n) && n > 0)
  const message = typeof ps['errorMessage'] === 'string' ? ps['errorMessage'].trim() : ''
  if (counts.length === 0)
    return message === '' ? undefined : new OtlpWarning(detail(message).slice(2))
  const what = counts.map(([k, n]) => `${n} ${k.replace('rejected', '').toLowerCase()}`).join(', ')
  return new Error(`the collector dropped part of the export: ${what}${detail(message)}`)
}

function genId(bytes: number): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString('hex')
}

/** ms → unix-nano decimal string (OTLP int64-as-string). */
function nanos(ms: number): string {
  return String(Math.trunc(ms) * 1_000_000)
}

export class OtelSink implements TelemetrySink {
  readonly name = '@vzn/vx-otel'
  /**
   * Which record kinds this sink takes. `task.log` is included ONLY when the
   * logs signal is on: core checks this before it projects a chunk at all, so
   * a logs-off exporter costs a run exactly nothing on the output path.
   */
  readonly wants: ReadonlyArray<TelemetryRecord['kind']>

  private readonly cfg: Required<Omit<OtelSinkConfig, 'warn'>> & { warn?: (m: string) => void }
  private traceId = ''
  private rootSpanId = ''
  private run: RunContextRecord | undefined
  private rootStartNano = '0'
  private rootEndNano = '0'
  private readonly spans: OtlpSpan[] = []
  private readonly taskPoints: TaskMetricPoint[] = []
  private readonly taskNames = new Map<string, { project: string; task: string; startMs: number }>()
  private readonly lastSample = new Map<string, { ts: number; cpuMs: number }>()
  private readonly taskSpanId = new Map<string, string>()
  private readonly taskStartNano = new Map<string, string>()
  private readonly taskDeps = new Map<string, readonly string[]>()
  private readonly taskCommand = new Map<string, string>()
  private readonly taskEndNano = new Map<string, string>()
  /** Resource attributes: the run's, under `OTEL_RESOURCE_ATTRIBUTES`. */
  private resource: Readonly<Record<string, string>> = {}
  // Live mode: what ended since the last send; one send in flight at a time.
  private readonly liveLogs: TaskLogEntry[] = []
  private readonly liveEvents: LiveEvent[] = []
  private pumping: Promise<void> | undefined
  private window: ReturnType<typeof setTimeout> | undefined
  private readonly warned = new Set<OtelSignal>()
  /** Signals whose collector warned about an export it accepted (`partialSuccess`). */
  private readonly cautioned = new Set<OtelSignal>()
  private summary: RunSummaryRecord | undefined
  private uploaded = false
  // Core's own bounded capture buffer, so which task's output survives a
  // chatty run is core's rule, not this sink's.
  private readonly logs = new TaskLogBuffer()
  private runId = ''
  private runStartedAt = 0
  /** The run's t=0, which each `wallclockStartNs` counts from. */
  private runClockMs = 0
  private readonly injected: boolean

  constructor(config: OtelSinkConfig) {
    this.injected = config.post !== undefined
    this.cfg = {
      tracesUrl: config.tracesUrl,
      metricsUrl: config.metricsUrl,
      logsUrl: config.logsUrl,
      serviceName: config.serviceName,
      resource: config.resource ?? {},
      grpc: config.grpc ?? [],
      gzip: config.gzip ?? [],
      tls: config.tls ?? {},
      headers: config.headers,
      signalHeaders: config.signalHeaders ?? {},
      live: config.live === true,
      liveBatchMs: config.liveBatchMs ?? LIVE_BATCH_MS,
      tracesEnabled: config.tracesEnabled !== false,
      metricsEnabled: config.metricsEnabled,
      cumulative: config.cumulative === true,
      logsEnabled: config.logsEnabled,
      timeoutMs: config.timeoutMs,
      signalTimeoutMs: config.signalTimeoutMs ?? {},
      post: config.post ?? defaultPost(config.timeoutMs),
      ...(config.warn ? { warn: config.warn } : {}),
    }
    this.wants = [
      'run.start',
      'task.start',
      ...(config.logsEnabled ? (['task.log'] as const) : []),
      ...(config.metricsEnabled ? (['task.sample'] as const) : []),
      'task.end',
      'run.end',
    ]
  }

  onRecord(record: TelemetryRecord): void {
    switch (record.kind) {
      case 'run.start':
        this.traceId = genId(16)
        this.rootSpanId = genId(8)
        this.run = record.run
        this.runId = record.run.runId
        // Where the run's stages begin, else its canonical start: never when
        // this record was projected. The root span covers its stages from
        // here, and every task carries it, so a receiver derives one key
        // whichever span it reads.
        this.runStartedAt = record.originAt ?? record.startedAt
        this.rootStartNano = nanos(this.runStartedAt)
        this.runClockMs = record.startedAt
        this.resource = { ...runResource(record.run), ...this.cfg.resource }
        this.liveEvent({
          name: 'vx.run.start',
          timeUnixNano: this.rootStartNano,
          body: `${record.run.command}: ${record.total} tasks`,
        })
        return
      case 'task.start': {
        const spanId = genId(8)
        this.taskSpanId.set(record.taskId, spanId)
        this.taskStartNano.set(record.taskId, nanos(record.ts))
        if (record.command !== undefined) this.taskCommand.set(record.taskId, record.command)
        if (record.dependsOn !== undefined) this.taskDeps.set(record.taskId, record.dependsOn)
        this.liveEvent({
          name: 'vx.task.start',
          timeUnixNano: nanos(record.ts),
          body:
            record.command === undefined ? record.taskId : `${record.taskId}: ${record.command}`,
          taskId: record.taskId,
          spanId,
        })
        this.taskNames.set(record.taskId, {
          project: record.project,
          task: record.task,
          startMs: record.ts,
        })
        return
      }
      case 'task.sample': {
        // Usage is the CPU the tree spent since the last look, over the
        // wall time between: the first look counts from the task's start.
        const names = this.taskNames.get(record.taskId)
        if (names === undefined) return
        const prev = this.lastSample.get(record.taskId) ?? { ts: names.startMs, cpuMs: 0 }
        const wallMs = record.ts - prev.ts
        // A descendant that exited takes its CPU out of the sum: no negative usage.
        const cpuUsage = wallMs > 0 ? Math.max(0, record.cpuMs - prev.cpuMs) / wallMs : 0
        this.lastSample.set(record.taskId, { ts: record.ts, cpuMs: record.cpuMs })
        this.taskPoints.push({
          kind: 'sample',
          taskId: record.taskId,
          project: names.project,
          task: names.task,
          timeUnixNano: nanos(record.ts),
          cpuUsage,
          rssBytes: record.rssBytes,
          ...this.spanOf(record.taskId),
        })
        this.kick()
        return
      }
      case 'task.log':
        this.logs.append(record.taskId, record.chunk)
        return
      case 'task.end': {
        // A task that never started (a skip) still gets a span, and a later
        // task that waited on it links to it.
        let spanId = this.taskSpanId.get(record.taskId)
        if (spanId === undefined) {
          spanId = genId(8)
          this.taskSpanId.set(record.taskId, spanId)
        }
        const links = (this.taskDeps.get(record.taskId) ?? []).flatMap((dep) => {
          const depSpan = this.taskSpanId.get(dep)
          return depSpan === undefined ? [] : [dependencyLink(this.traceId, depSpan, dep)]
        })
        const events = taskSpanEvents(record, nanos(record.ts))
        let startNano =
          this.taskStartNano.get(record.taskId) ?? nanos(record.ts - record.durationMs)
        // An executor that held it waiting for a machine (a worker's warm-up)
        // started its window after that wait: queue time, not the span's.
        // Read off the run's clock: counted back from this record, sent once
        // the save landed, the span began as late as the save was long.
        if (record.queuedMs !== undefined && record.wallclockStartNs !== undefined) {
          const after = BigInt(nanos(this.runClockMs)) + BigInt(record.wallclockStartNs)
          if (after > BigInt(startNano)) startNano = String(after)
        }
        // A hit can start and end in one millisecond, and a span of no length
        // is flagged as broken by viewers.
        const endNano = String(
          [BigInt(nanos(record.ts)), BigInt(startNano) + 1000n].reduce((a, b) => (a > b ? a : b)),
        )
        const t: TaskTelemetry = record
        this.spans.push({
          traceId: this.traceId,
          spanId,
          ...(this.rootSpanId ? { parentSpanId: this.rootSpanId } : {}),
          name: 'vx.task',
          kind: SPAN_KIND_INTERNAL,
          startTimeUnixNano: startNano,
          endTimeUnixNano: endNano,
          attributes: taskSpanAttributes(t, {
            runId: this.runId,
            workspaceId: this.run?.workspaceId ?? '',
            startedAt: this.runStartedAt,
            ...(this.taskCommand.has(record.taskId)
              ? { command: this.taskCommand.get(record.taskId)! }
              : {}),
          }),
          status: { code: taskStatusCode(t) },
          ...(events.length > 0 ? { events } : {}),
          ...(links.length > 0 ? { links } : {}),
        })
        // A skipped task never ran: a zero duration would read as a fast one.
        // An aborted one (a stop) never ran or ran in part: a Ctrl-C charted
        // every pending task at 0 ms. Core keeps neither in its history.
        if (record.status !== 'skipped' && record.status !== 'aborted') {
          this.taskPoints.push({
            kind: 'end',
            task: t,
            startUnixNano: startNano,
            endUnixNano: nanos(record.ts),
            ...this.spanOf(record.taskId),
          })
        }
        this.lastSample.delete(record.taskId)
        this.taskEndNano.set(record.taskId, nanos(record.ts))
        // Decides retention: a cache hit's bytes belong to the run that
        // executed them, so only an executed success/failure keeps a tail.
        if (this.cfg.logsEnabled) {
          this.logs.finish(record.taskId, record.status, record.cacheSource, record.hash)
          if (this.cfg.live) {
            const entry = this.logs.takeEntry(record.taskId)
            if (entry !== undefined) this.liveLogs.push(entry)
          }
        }
        this.kick()
        return
      }
      case 'run.end':
        this.rootEndNano = nanos(record.ts)
        return
    }
  }

  /**
   * Every POST's signal, live ones included: core's flush deadline aborts it,
   * so a send still hanging on a slow collector when the run ends is cut there,
   * not left holding the process open.
   */
  private readonly lifetime = new AbortController()
  private readonly deadline = this.lifetime.signal

  /** The task's span, for its metric points' exemplars; none with traces off. */
  private spanOf(taskId: string): { span?: { traceId: string; spanId: string } } {
    const spanId = this.taskSpanId.get(taskId)
    return this.cfg.tracesEnabled && this.traceId && spanId !== undefined
      ? { span: { traceId: this.traceId, spanId } }
      : {}
  }

  private liveEvent(event: LiveEvent): void {
    if (!this.cfg.live || !this.cfg.logsEnabled) return
    this.liveEvents.push(event)
    this.kick()
  }

  /**
   * Live mode: send what is waiting once the batch window has passed, unless
   * a window or a send is already open (it takes this too). A request per
   * task cost the run a millisecond of CPU each; a window holds them to a
   * few a second.
   */
  private kick(): void {
    if (!this.cfg.live || this.uploaded || this.window !== undefined) return
    if (this.pumping !== undefined) return
    this.window = setTimeout(() => {
      this.window = undefined
      this.pumping = this.pump().finally(() => {
        this.pumping = undefined
        if (this.waiting()) this.kick()
      })
    }, this.cfg.liveBatchMs)
    this.window.unref()
  }

  private waiting(): boolean {
    return (
      this.spans.length + this.taskPoints.length + this.liveLogs.length + this.liveEvents.length > 0
    )
  }

  /** Sends everything waiting now, as one request per signal (or a few, when large). */
  private async pump(points = this.taskPoints.splice(0)): Promise<void> {
    const spans = this.spans.splice(0)
    const logs = this.liveLogs.splice(0)
    const events = this.liveEvents.splice(0)
    await Promise.all([
      this.shipSpans(spans),
      this.shipPoints(points),
      this.shipLiveLogs(logs, events),
    ])
  }

  private async shipPoints(points: TaskMetricPoint[]): Promise<void> {
    if (!this.cfg.metricsEnabled || points.length === 0) return
    const vxVersion = this.run?.vxVersion ?? '0.0.0'
    const bodies = requestBodies(points, (group) =>
      JSON.stringify(
        buildTaskMetricsRequest(this.cfg.serviceName, vxVersion, group, this.resource),
      ),
    )
    await this.send('metrics', this.cfg.metricsUrl, bodies)
  }

  private async shipLiveLogs(logs: TaskLogEntry[], events: LiveEvent[]): Promise<void> {
    if (!this.cfg.logsEnabled) return
    const bodies = [
      ...(logs.length > 0 ? this.logBodies(logs) : []),
      ...(events.length > 0
        ? requestBodies(events, (group) =>
            JSON.stringify(
              buildEventLogsRequest({
                serviceName: this.cfg.serviceName,
                vxVersion: this.run?.vxVersion ?? '0.0.0',
                runId: this.runId,
                workspaceId: this.run?.workspaceId ?? '',
                events: group,
                resource: this.resource,
                ...(this.cfg.tracesEnabled && this.traceId ? { traceId: this.traceId } : {}),
              }),
            ),
          )
        : []),
    ]
    if (bodies.length > 0) await this.send('logs', this.cfg.logsUrl, bodies)
  }

  onRunSummary(summary: RunSummaryRecord): void {
    this.summary = summary
  }

  async flush(signal?: AbortSignal): Promise<void> {
    if (this.uploaded) return
    this.uploaded = true
    clearTimeout(this.window)
    if (signal !== undefined) {
      if (signal.aborted) this.lifetime.abort(signal.reason)
      else
        signal.addEventListener('abort', () => this.lifetime.abort(signal.reason), { once: true })
    }
    // Finalize the root span now that the run is over (run.end set the end).
    if (this.run !== undefined && this.traceId) {
      // The root covers its stages: they start at the run's origin, before
      // the run lock and the summary's `startedAt`, and the last ends after
      // its `endedAt`. Drawn from those two, each stage sat outside its
      // parent. The attributes name the same window.
      const marked = this.summary?.stages ?? []
      const startMs = Math.min(this.runStartedAt, this.summary?.startedAt ?? Infinity)
      const endMs =
        this.summary !== undefined
          ? Math.max(this.summary.endedAt, Math.ceil(marked.at(-1)?.endedAt ?? 0))
          : undefined
      const end =
        endMs !== undefined
          ? nanos(endMs)
          : this.rootEndNano !== '0'
            ? this.rootEndNano
            : this.rootStartNano
      this.spans.unshift({
        traceId: this.traceId,
        spanId: this.rootSpanId,
        name: 'vx.run',
        kind: SPAN_KIND_INTERNAL,
        startTimeUnixNano: nanos(startMs),
        endTimeUnixNano: end,
        attributes: runSpanAttributes(
          this.run,
          this.summary === undefined
            ? undefined
            : { ...this.summary, startedAt: startMs, endedAt: endMs! },
        ),
        status: { code: runStatusCode(this.summary) },
      })
      const stages = marked.map((stage) =>
        stageSpan(this.traceId, this.rootSpanId, stage, genId(8)),
      )
      this.spans.splice(1, 0, ...stages)
    }
    // Live: a send still on its way is not waited for before the rest; the
    // pump takes what is left (the root span included) beside it, and the
    // last task points ride with the run's metrics: Prometheus refuses the
    // older of two requests that land out of order.
    await Promise.all([
      this.pumping,
      this.cfg.live ? this.pump(this.summary === undefined ? undefined : []) : undefined,
      this.shipTraces(),
      this.shipMetrics(),
      this.shipLogs(),
    ])
  }

  private async shipTraces(): Promise<void> {
    await this.shipSpans(this.spans)
  }

  private async shipSpans(spans: OtlpSpan[]): Promise<void> {
    if (this.cfg.tracesEnabled === false || spans.length === 0) return
    const vxVersion = this.run?.vxVersion ?? '0.0.0'
    const bodies = requestBodies(spans, (group) =>
      JSON.stringify(buildTraceRequest(this.cfg.serviceName, vxVersion, group, this.resource)),
    )
    await this.send('traces', this.cfg.tracesUrl, bodies)
  }

  private async shipMetrics(): Promise<void> {
    if (!this.cfg.metricsEnabled || this.summary === undefined) return
    const summary = this.summary
    const vxVersion = this.run?.vxVersion ?? '0.0.0'
    const first = this.taskPoints[0]
    // The run's own metrics ride with the first batch of per-task points.
    const bodies =
      first === undefined
        ? [{ json: this.runMetricsBody(summary, []) }]
        : requestBodies(this.taskPoints, (points) =>
            points[0] === first
              ? this.runMetricsBody(summary, points)
              : JSON.stringify(
                  buildTaskMetricsRequest(this.cfg.serviceName, vxVersion, points, this.resource),
                ),
          )
    await this.send('metrics', this.cfg.metricsUrl, bodies)
  }

  private runMetricsBody(summary: RunSummaryRecord, points: TaskMetricPoint[]): string {
    return JSON.stringify(
      buildMetricsRequest(
        this.cfg.serviceName,
        summary,
        nanos(summary.endedAt),
        nanos(summary.startedAt),
        this.resource,
        points,
        this.cfg.cumulative,
      ),
    )
  }

  private async shipLogs(): Promise<void> {
    if (!this.cfg.logsEnabled) return
    const bundle = this.logs.drain(this.runId, this.run?.workspaceId ?? '')
    if (bundle.tasks.length === 0) return
    await this.send('logs', this.cfg.logsUrl, this.logBodies(bundle.tasks))
  }

  private logBodies(tasks: readonly TaskLogEntry[]): RequestBody[] {
    const now = nanos(this.summary?.endedAt ?? Date.now())
    return requestBodies(tasks, (entries) =>
      JSON.stringify(
        buildLogsRequest({
          serviceName: this.cfg.serviceName,
          resource: this.resource,
          vxVersion: this.run?.vxVersion ?? '0.0.0',
          runId: this.runId,
          workspaceId: this.run?.workspaceId ?? '',
          entries,
          timeUnixNano: now,
          timeFor: (taskId) => this.taskEndNano.get(taskId),
          // Traces off: the trace and its spans are never exported, and a
          // record naming them links nowhere.
          ...(this.cfg.tracesEnabled && this.traceId
            ? { traceId: this.traceId, spanIdFor: (taskId) => this.taskSpanId.get(taskId) }
            : {}),
        }),
      ),
    )
  }

  /** The transport, under the signal's own timeout when it has one. */
  private postFor(signal: OtelSignal): PostFn {
    const own = this.cfg.signalTimeoutMs[signal]
    return own === undefined || this.injected ? this.cfg.post : defaultPost(own)
  }

  /** POSTs every body at once; one warning per signal for the run, however many fail. */
  private async send(
    signal: OtelSignal,
    url: string,
    bodies: readonly RequestBody[],
  ): Promise<void> {
    const gzip = this.cfg.gzip.includes(signal)
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      ...this.cfg.headers,
      ...this.cfg.signalHeaders[signal],
      ...(gzip ? { 'content-encoding': 'gzip' } : {}),
    }
    // A 413 sends the body again in halves, each half its own answer.
    const post = async (body: RequestBody): Promise<unknown[]> => {
      // Through a promise, so a transport that throws before it awaits is caught too.
      const err = await Promise.resolve()
        .then(() =>
          this.postFor(signal)(url, body.json, headers, this.deadline, this.cfg.tls[signal]),
        )
        .then(
          () => undefined,
          (e: unknown) => e,
        )
      const halves = err instanceof OtlpTooLarge ? body.halves?.() : undefined
      if (halves === undefined || this.deadline?.aborted === true) return [err]
      return (await Promise.all(halves.map(post))).flat()
    }
    const perBody = await Promise.all(bodies.map(post))
    const answers = perBody.flat()
    const failed = answers
      .filter((e) => e !== undefined && !(e instanceof OtlpWarning))
      .map((e) => (e instanceof Error ? e.message : String(e)))
    const said = answers.find((e) => e instanceof OtlpWarning)
    if (failed.length === 0 && said !== undefined && !this.cautioned.has(signal)) {
      this.cautioned.add(signal)
      this.cfg.warn?.(
        `[vx] vx-otel: the collector at ${shownUrl(url)} accepted the export and warned: ${said.message}`,
      )
    }
    // export is fully optional — a down collector never affects a run
    if (failed.length === 0 || this.warned.has(signal)) return
    this.warned.add(signal)
    // Name the URL: three signals ship concurrently and each is caught
    // here on its own, so a bare "export failed" cannot tell a down
    // collector from one misconfigured signal endpoint.
    // An HTTP POST to a gRPC port fails with a transport error that
    // names neither; the env that asked for gRPC is the likely cause.
    const hint = this.cfg.grpc.includes(signal)
      ? ` — the env asks for OTLP over gRPC, and vx sends OTLP/HTTP JSON only: point it at the collector's HTTP endpoint (port 4318)`
      : ''
    const lost = perBody.filter((a) =>
      a.some((e) => e !== undefined && !(e instanceof OtlpWarning)),
    ).length
    const share = bodies.length > 1 ? ` (${lost} of ${bodies.length} requests)` : ''
    this.cfg.warn?.(`[vx] vx-otel: export failed for ${shownUrl(url)}: ${failed[0]}${share}${hint}`)
  }
}

/**
 * Items per OTLP request. A run's spans went in ONE request, and 20 000 tasks
 * made 23 MiB, past a collector's 20 MiB default: `request body too large`, the
 * whole trace lost. 1 000 spans is ~1.2 MiB; the SDKs batch 512.
 */
const ITEMS_PER_REQUEST = 1000

/**
 * Bytes per OTLP request. A count bounds spans, not log tails: the run's log
 * budget counts characters, and JSON writes a control character as six bytes
 * (`\u0001`), so 64 tails of control bytes made one 23 MiB logs request. A body
 * past this is split in half until it fits or is one item.
 */
const BYTES_PER_REQUEST = 4 * 1024 * 1024

/** One request's JSON, and how to split it should the collector refuse its size (413). */
interface RequestBody {
  json: string
  halves?: () => RequestBody[]
}

/** `items` as request bodies, each at most ITEMS_PER_REQUEST items and BYTES_PER_REQUEST bytes. */
function requestBodies<T>(items: readonly T[], encode: (group: T[]) => string): RequestBody[] {
  const out: RequestBody[] = []
  const bodyOf = (group: T[], json = encode(group)): RequestBody => {
    if (group.length < 2) return { json }
    const half = Math.ceil(group.length / 2)
    return { json, halves: () => [bodyOf(group.slice(0, half)), bodyOf(group.slice(half))] }
  }
  const add = (group: T[]): void => {
    const json = encode(group)
    if (group.length > 1 && Buffer.byteLength(json) > BYTES_PER_REQUEST) {
      const half = Math.ceil(group.length / 2)
      add(group.slice(0, half))
      add(group.slice(half))
    } else out.push(bodyOf(group, json))
  }
  for (let i = 0; i < items.length; i += ITEMS_PER_REQUEST) {
    add(items.slice(i, i + ITEMS_PER_REQUEST))
  }
  return out
}

/**
 * `url` as a warning may print it: a credential in its userinfo or query
 * (`https://user:token@…`, `…?api-key=…`) is replaced, so a refused export
 * does not put the secret in a CI log.
 */
function shownUrl(url: string): string {
  let u: URL
  try {
    u = new URL(url)
    // quiet: not a URL: the caller says it
  } catch {
    return '(an unparsable URL)'
  }
  if (u.username !== '') u.username = '***'
  if (u.password !== '') u.password = '***'
  if (u.search !== '') u.search = '?***'
  return u.href
}
