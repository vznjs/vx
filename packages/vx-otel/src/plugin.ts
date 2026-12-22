// The `otel()` telemetry plugin. Contributes one observe-only telemetry sink
// that exports a vx run as OTLP traces + metrics. Zero-config via the standard
// OTel env vars; declines (returns undefined) when no endpoint is configured,
// so declaring `otel()` is safe in every environment.
//
// This replaces core's old hardcoded `attachOtelEmit` (logs-only, fired
// unconditionally when OTEL_EXPORTER_OTLP_ENDPOINT was set). OTel is now a
// plugin — declare it in.vx/workspace.ts. The trade: the env var ALONE no
// longer auto-exports; you must `defineWorkspace({ plugins: [otel()] })`.

import {
  refuseUnknownOptions,
  type PluginOptionKinds,
  definePlugin,
  type TelemetryContext,
  type TelemetrySink,
  UserError,
  type VxPlugin,
} from '@vzn/vx'
import { readFileSync } from 'node:fs'
import type { OtelSinkConfig, OtlpTls } from './sink.js'

export interface OtelPluginOptions {
  /** OTLP base endpoint. Falls back to `OTEL_EXPORTER_OTLP_ENDPOINT`. */
  endpoint?: string
  /** Full traces URL override. Falls back to `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, else `<endpoint>/v1/traces`. */
  tracesEndpoint?: string
  /** Full metrics URL override. Falls back to `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT`, else `<endpoint>/v1/metrics`. */
  metricsEndpoint?: string
  /** Full logs URL override. Falls back to `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT`, else `<endpoint>/v1/logs`. */
  logsEndpoint?: string
  /** Service name. Falls back to `OTEL_SERVICE_NAME`, then `OTEL_RESOURCE_ATTRIBUTES`' `service.name`, else `'vx'`. */
  serviceName?: string
  /**
   * Extra OTLP headers, merged over `OTEL_EXPORTER_OTLP_HEADERS` and each
   * signal's own. An unset value (`process.env.X`, X unset) is left out,
   * as `vxCache({ headers })` leaves it.
   */
  headers?: Record<string, string | undefined>
  /** Emit run/task metrics in addition to traces. Default: true. */
  metrics?: boolean
  /**
   * Ship each executed task's captured output tail as an OTel log record.
   * Default: true — an endpoint is configured, so the intent is to export.
   * Set false (or `OTEL_LOGS_EXPORTER=none`) to export traces + metrics only.
   */
  logs?: boolean
  /**
   * Send each task's span, metrics and log as it ends, and a log record as
   * the run and each task start, instead of everything at the run's end: a
   * dashboard follows the run while it runs. Default: true; `false` sends
   * everything at the run's end.
   */
  live?: boolean
  /** Per-request timeout (ms, above 0, up to 2³¹−1). Falls back to `OTEL_EXPORTER_OTLP_TIMEOUT`, else 15000. */
  timeoutMs?: number
  /**
   * `'gzip'` sends every signal gzipped. Falls back to each signal's
   * `OTEL_EXPORTER_OTLP_<SIGNAL>_COMPRESSION`, then `OTEL_EXPORTER_OTLP_COMPRESSION`,
   * else `'none'`.
   */
  compression?: 'gzip' | 'none'
}

/**
 * Parse an `OTEL_EXPORTER_OTLP_HEADERS`-style `k=v,k=v` string. The spec's
 * format is W3C Baggage's, so keys and values are percent-decoded:
 * `Authorization=Basic%20…`, as vendors document it, was sent literally and
 * every export was refused 401. A malformed escape is kept as written.
 */
export function parseOtlpHeaders(raw: string | undefined): Record<string, string> {
  if (!raw) return {}
  const decode = (s: string): string => {
    try {
      return decodeURIComponent(s)
      // quiet: a value that is not percent-encoded is taken as written
    } catch {
      return s
    }
  }
  const out: Record<string, string> = {}
  for (const pair of raw.split(',')) {
    const eq = pair.indexOf('=')
    if (eq <= 0) continue
    const key = decode(pair.slice(0, eq).trim())
    const value = decode(pair.slice(eq + 1).trim())
    if (key) out[key] = value
  }
  return out
}

/**
 * An EMPTY value is as absent as an unset one. A workflow writing
 * `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: ${{ secrets.X }}` with the secret unset
 * exports an empty string, and `??` does not fall through on it — so an empty
 * signal URL used to survive the `tracesUrl === undefined` guard and produce a
 * sink that POSTed to '' on every run. Whitespace-only counts too (a stray
 * newline from a shell here-doc). Every option and env read goes through this,
 * so they cannot disagree the way they did.
 */
function present(v: string | undefined): string | undefined {
  return v === undefined || v.trim() === '' ? undefined : v
}

/**
 * Why a string cannot be an HTTP header value, or null. Bun's `fetch`
 * refuses a line break, a NUL or a character past Latin-1 once it has
 * trimmed the ends (measured on 1.4.2), and quotes the value in its error.
 */
function headerValueFault(value: string): string | null {
  let past = false
  for (const ch of value.trim()) {
    const c = ch.codePointAt(0)!
    if (c === 0x0a || c === 0x0d || c === 0) return 'a line break or NUL'
    if (c > 0xff) past = true
  }
  return past ? 'a character past Latin-1' : null
}

/** The hosts an http:// endpoint may name: this machine. */
const LOOPBACK = new Set(['127.0.0.1', '[::1]', 'localhost'])

/** An HTTP header name: an RFC 7230 token. */
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/

/**
 * `OTEL_EXPORTER_OTLP_TIMEOUT`: milliseconds; anything but a positive
 * number is unset, and said, as the spec asks of an invalid value.
 */
function envTimeout(
  env: Record<string, string | undefined>,
  name: string,
  warn: ((m: string) => void) | undefined,
): number | undefined {
  const raw = present(env[name])
  if (raw === undefined) return undefined
  const ms = Number(raw)
  if (Number.isFinite(ms) && ms > 0) return ms
  warn?.(`[vx] vx-otel: ${name} ${JSON.stringify(raw)} is not a positive number of ms — not used`)
  return undefined
}

/**
 * `v1/<signal>` appended to the base URL's PATH, as the exporter spec says: a
 * base with a query had it glued onto the query's last value. A base that is
 * no URL stays as written, for the scheme check to refuse: joined as text,
 * `https://` became `https://v1/traces`, a host named `v1`.
 */
function joinSignal(base: string, signal: string): string {
  if (!URL.canParse(base)) return base
  const url = new URL(base)
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/v1/${signal}`
  return url.toString()
}

/**
 * `OTEL_RESOURCE_ATTRIBUTES`: `k=v,k=v`, percent-encoded. On a decoding error
 * the Resource SDK spec discards the whole variable; a malformed escape was
 * sent as written.
 */
function parseResourceAttributes(
  raw: string | undefined,
  warn: ((m: string) => void) | undefined,
): Record<string, string> {
  if (present(raw) === undefined) return {}
  const out: Record<string, string> = {}
  for (const pair of raw!.split(',')) {
    if (pair.trim() === '') continue
    const eq = pair.indexOf('=')
    try {
      if (eq <= 0) throw new Error('no key')
      const key = decodeURIComponent(pair.slice(0, eq).trim())
      if (key === '') throw new Error('no key')
      out[key] = decodeURIComponent(pair.slice(eq + 1).trim())
    } catch {
      warn?.(
        `[vx] vx-otel: OTEL_RESOURCE_ATTRIBUTES is malformed (${pair.trim()}) — none of it is used`,
      )
      return {}
    }
  }
  return out
}

/**
 * Resolve the export config from options + env. Returns undefined when no
 * endpoint is configured (the plugin then declines — zero-config safe).
 */
export function resolveOtelConfig(
  opts: OtelPluginOptions,
  env: Record<string, string | undefined>,
  warn?: (m: string) => void,
): OtelSinkConfig | undefined {
  // `OTEL_SDK_DISABLED=true` exports nothing, so nothing below may warn:
  // read after the endpoints, a bad one it would never use was warned about.
  if (env['OTEL_SDK_DISABLED']?.trim().toLowerCase() === 'true') return undefined
  // Each URL with the setting it came from, so a refusal can name it
  // without printing a value that may hold a credential.
  const option = (name: keyof OtelPluginOptions): [string, string] | undefined => {
    const o = present(opts[name] as string | undefined)
    return o === undefined ? undefined : [o, `the ${name} option`]
  }
  const fromEnv = (name: string): [string, string] | undefined => {
    const e = present(env[name])
    return e === undefined ? undefined : [e, name]
  }
  const joined = (
    base: [string, string] | undefined,
    signal: string,
  ): [string, string] | undefined =>
    base === undefined ? undefined : [joinSignal(base[0], signal), base[1]]
  // Any option beats any env: the `endpoint` option lost to a signal's
  // env endpoint, so a CI env set for another tool took vx's traces
  // while its metrics went where the config said.
  const pick = (
    name: keyof OtelPluginOptions,
    envName: string,
    signal: string,
  ): [string, string] | undefined =>
    option(name) ??
    joined(option('endpoint'), signal) ??
    fromEnv(envName) ??
    joined(fromEnv('OTEL_EXPORTER_OTLP_ENDPOINT'), signal)
  const picked = {
    traces: pick('tracesEndpoint', 'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT', 'traces'),
    metrics: pick('metricsEndpoint', 'OTEL_EXPORTER_OTLP_METRICS_ENDPOINT', 'metrics'),
    logs: pick('logsEndpoint', 'OTEL_EXPORTER_OTLP_LOGS_ENDPOINT', 'logs'),
  }
  // An endpoint with no http(s) scheme (`localhost:4318`) parses as a URL
  // of scheme `localhost:`: every export failed "Unable to connect", once
  // per signal, after a second of retries. It is refused here, once per
  // setting, and its signals are not exported. http:// is taken only to
  // this machine, as vxCache() and vxHistory() take it: an OTLP header is
  // often the vendor's API key, and http:// to another host sent it in
  // clear.
  const refused = new Map<string, string[]>()
  for (const signal of ['traces', 'metrics', 'logs'] as const) {
    const p = picked[signal]
    if (p === undefined) continue
    const u = URL.parse(p[0])
    if (u?.protocol === 'https:') continue
    if (u?.protocol === 'http:' && LOOPBACK.has(u.hostname)) continue
    refused.set(p[1], [...(refused.get(p[1]) ?? []), signal])
    picked[signal] = undefined
  }
  for (const [setting, signals] of refused) {
    const names = signals.length === 3 ? 'traces, metrics and logs' : signals.join(' and ')
    warn?.(
      `[vx] vx-otel: ${setting} is not an https:// URL (http only to 127.0.0.1, ::1 or localhost) — ${names} are not exported`,
    )
  }
  const tracesUrl = picked.traces?.[0]
  const metricsUrl = picked.metrics?.[0]
  const logsUrl = picked.logs?.[0]
  // Each signal has its own endpoint, as the spec has them: a pipeline that set
  // only a metrics (or logs) endpoint declined whole and exported nothing. The
  // plugin declines only when no signal has one.
  if (tracesUrl === undefined && metricsUrl === undefined && logsUrl === undefined) {
    return undefined
  }
  // The standard SDK exporter lists, honoured so a pipeline already configured
  // that way does not start receiving vx's telemetry because it upgraded vx.
  // Only the logs one was read; the traces and metrics `=none` were ignored and
  // still exported. As the spec has it, a signal goes over OTLP only when its
  // list names `otlp` (unset or empty is `otlp`): `console` or `prometheus`
  // exported OTLP all the same.
  const off = (name: string): boolean => {
    const v = env[name]?.trim().toLowerCase()
    return v ? !v.split(',').some((e) => e.trim() === 'otlp') : false
  }
  const tracesWanted = !off('OTEL_TRACES_EXPORTER')
  const logsWanted = opts.logs ?? !off('OTEL_LOGS_EXPORTER')
  const metricsWanted = opts.metrics ?? !off('OTEL_METRICS_EXPORTER')
  // A signal ships only to its OWN url. With only a traces endpoint set, the
  // metrics payload used to go to the traces url — a request the collector
  // refuses on every run. A signal asked for by name and given no url says so
  // once instead.
  for (const [signal, asked, url] of [
    ['metrics', opts.metrics, metricsUrl],
    ['logs', opts.logs, logsUrl],
  ] as const) {
    if (asked === true && url === undefined) {
      warn?.(
        `[vx] vx-otel: ${signal}: true but no ${signal} endpoint (OTEL_EXPORTER_OTLP_ENDPOINT or OTEL_EXPORTER_OTLP_${signal.toUpperCase()}_ENDPOINT) — ${signal} are not exported`,
      )
    }
  }
  const tracesOn = tracesWanted && tracesUrl !== undefined
  const metricsOn = metricsWanted && metricsUrl !== undefined
  const logsOn = logsWanted && logsUrl !== undefined
  // Nothing left to export declines as no endpoint does: a sink that sent
  // nothing still loaded the exporter and had core build its records.
  if (!tracesOn && !metricsOn && !logsOn) return undefined

  // A header value fetch refuses is refused here, by name: fetch's error quotes
  // the whole value, and the export warning printed it — an auth header's
  // secret in the log. A NAME fetch refuses is refused too, and never printed:
  // a curl-style `Authorization: Basic …=` split at its first `=` is a name
  // holding the credential, and every export failed quoting it. Names are
  // lower-cased so the later of two spellings replaces the earlier, as the spec
  // orders them: `Authorization` and `authorization` were both sent, joined
  // into one bad credential.
  const dropped = new Set<string>()
  let badName = false
  const clean = (h: Record<string, string>): Record<string, string> => {
    const out: Record<string, string> = {}
    for (const [raw, v] of Object.entries(h)) {
      if (!HEADER_NAME.test(raw)) {
        if (!badName) {
          badName = true
          warn?.(
            '[vx] vx-otel: a header name holds a character no HTTP header name can carry (a space, a colon, …) — not sent (neither its name nor its value is printed)',
          )
        }
        continue
      }
      const k = raw.toLowerCase()
      // The body is JSON whatever a header says; a `content-type` over it
      // made a collector parse it as protobuf and refuse every export.
      if (k === 'content-type') {
        if (!dropped.has(k)) {
          dropped.add(k)
          warn?.(
            '[vx] vx-otel: header "content-type" names the body\'s type, and vx-otel sends OTLP/HTTP JSON (application/json) — not sent',
          )
        }
        continue
      }
      // An option's value may be a number or an object: refused like a
      // value fetch cannot send, not left to throw `value.trim is not a
      // function` out of the plugin.
      const fault = typeof v === 'string' ? headerValueFault(v) : 'a non-string value'
      if (fault === null) out[k] = v
      else if (!dropped.has(k)) {
        dropped.add(k)
        warn?.(
          `[vx] vx-otel: header ${JSON.stringify(raw)} holds ${fault}, which no HTTP header can carry — not sent (its value is not printed)`,
        )
      }
    }
    return out
  }
  // `OTEL_RESOURCE_ATTRIBUTES` (deployment.environment, team, …) was not
  // read, so a pipeline's resource identity never reached vx's telemetry.
  const resource = parseResourceAttributes(env['OTEL_RESOURCE_ATTRIBUTES'], warn)
  const optionHeaders: Record<string, string> = {}
  for (const [k, v] of Object.entries(opts.headers ?? {})) if (v !== undefined) optionHeaders[k] = v
  // vx speaks OTLP/HTTP JSON only; a signal the env sends over gRPC most
  // likely points at a gRPC port, and its failure warning says so.
  const grpc = (['traces', 'metrics', 'logs'] as const).filter(
    (signal) =>
      (
        present(env[`OTEL_EXPORTER_OTLP_${signal.toUpperCase()}_PROTOCOL`]) ??
        env['OTEL_EXPORTER_OTLP_PROTOCOL']
      )
        ?.trim()
        .toLowerCase() === 'grpc',
  )
  // `OTEL_EXPORTER_OTLP_COMPRESSION=gzip` was not read, and a pipeline
  // configured for it sent every export uncompressed. Each bad variable said
  // once, by name: the warning named none of the three a value may come from,
  // and a second bad one went unsaid.
  const badCompression = new Set<string>()
  const gzip = (['traces', 'metrics', 'logs'] as const).filter((signal) => {
    // Read as otel() checked it, and as the variable is: `'GZIP'` was taken
    // and sent uncompressed.
    if (opts.compression !== undefined) return opts.compression.trim().toLowerCase() === 'gzip'
    const own = `OTEL_EXPORTER_OTLP_${signal.toUpperCase()}_COMPRESSION`
    const [name, raw] =
      present(env[own]) !== undefined
        ? [own, present(env[own])]
        : ['OTEL_EXPORTER_OTLP_COMPRESSION', present(env['OTEL_EXPORTER_OTLP_COMPRESSION'])]
    const value = raw?.trim().toLowerCase()
    if (value === undefined || value === 'none') return false
    if (value === 'gzip') return true
    if (!badCompression.has(name)) {
      badCompression.add(name)
      warn?.(`[vx] vx-otel: ${name} ${JSON.stringify(raw)} is not gzip or none — sent uncompressed`)
    }
    return false
  })
  // The spec's TLS files were not read: a collector behind a private CA failed
  // every export on its certificate, and one that asks for a client certificate
  // refused the connection. Each is a PEM file path; a signal's own wins. Read
  // once here; one that cannot be read warns once.
  const pem = new Map<string, string | undefined>()
  const read = (name: string, file: string): string | undefined => {
    if (!pem.has(file)) {
      try {
        pem.set(file, readFileSync(file, 'utf8'))
      } catch (err) {
        warn?.(
          `[vx] vx-otel: ${name}: cannot read ${file} (${(err as NodeJS.ErrnoException).code ?? String(err)}) — not used`,
        )
        pem.set(file, undefined)
      }
    }
    return pem.get(file)
  }
  const timeoutMs = opts.timeoutMs ?? envTimeout(env, 'OTEL_EXPORTER_OTLP_TIMEOUT', warn) ?? 15_000
  const tls: Partial<Record<'traces' | 'metrics' | 'logs', OtlpTls>> = {}
  for (const signal of ['traces', 'metrics', 'logs'] as const) {
    const one: OtlpTls = {}
    for (const [field, suffix] of [
      ['ca', 'CERTIFICATE'],
      ['cert', 'CLIENT_CERTIFICATE'],
      ['key', 'CLIENT_KEY'],
    ] as const) {
      const own = `OTEL_EXPORTER_OTLP_${signal.toUpperCase()}_${suffix}`
      const shared = `OTEL_EXPORTER_OTLP_${suffix}`
      const name = present(env[own]) !== undefined ? own : shared
      const file = present(env[name])
      const text = file === undefined ? undefined : read(name, file)
      if (text !== undefined) one[field] = text
    }
    if (Object.keys(one).length > 0) tls[signal] = one
  }
  return {
    tracesUrl: tracesUrl ?? '',
    metricsUrl: metricsUrl ?? '',
    logsUrl: logsUrl ?? '',
    serviceName:
      present(opts.serviceName) ??
      present(env['OTEL_SERVICE_NAME']) ??
      present(resource['service.name']) ??
      'vx',
    resource,
    grpc,
    gzip,
    ...(Object.keys(tls).length > 0 ? { tls } : {}),
    headers: clean({ ...parseOtlpHeaders(env['OTEL_EXPORTER_OTLP_HEADERS']), ...optionHeaders }),
    // A signal's own `OTEL_EXPORTER_OTLP_<SIGNAL>_HEADERS` wins over the shared
    // ones, as the spec orders them; they were not read. The plugin's `headers`
    // option stays on top of both.
    signalHeaders: {
      traces: clean({
        ...parseOtlpHeaders(env['OTEL_EXPORTER_OTLP_TRACES_HEADERS']),
        ...optionHeaders,
      }),
      metrics: clean({
        ...parseOtlpHeaders(env['OTEL_EXPORTER_OTLP_METRICS_HEADERS']),
        ...optionHeaders,
      }),
      logs: clean({
        ...parseOtlpHeaders(env['OTEL_EXPORTER_OTLP_LOGS_HEADERS']),
        ...optionHeaders,
      }),
    },
    ...(tracesOn ? {} : { tracesEnabled: false }),
    metricsEnabled: metricsOn,
    cumulative:
      env['OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE']?.toLowerCase() === 'cumulative',
    logsEnabled: logsOn,
    live: opts.live !== false,
    timeoutMs,
    // A signal's own `OTEL_EXPORTER_OTLP_<SIGNAL>_TIMEOUT` wins over the shared
    // one; it was not read. The option tops both.
    signalTimeoutMs: {
      traces:
        opts.timeoutMs ?? envTimeout(env, 'OTEL_EXPORTER_OTLP_TRACES_TIMEOUT', warn) ?? timeoutMs,
      metrics:
        opts.timeoutMs ?? envTimeout(env, 'OTEL_EXPORTER_OTLP_METRICS_TIMEOUT', warn) ?? timeoutMs,
      logs: opts.timeoutMs ?? envTimeout(env, 'OTEL_EXPORTER_OTLP_LOGS_TIMEOUT', warn) ?? timeoutMs,
    },
    ...(warn ? { warn } : {}),
  }
}

/** Each option `OtelPluginOptions` names, with its kind: derived from the type, so the two cannot drift. */
const OTEL_PLUGIN_KEYS: PluginOptionKinds<OtelPluginOptions> = {
  endpoint: 'string',
  tracesEndpoint: 'string',
  metricsEndpoint: 'string',
  logsEndpoint: 'string',
  serviceName: 'string',
  headers: 'object',
  metrics: 'boolean',
  logs: 'boolean',
  live: 'boolean',
  timeoutMs: 'number',
  compression: 'string',
}

/** The longest delay a timer holds; not sink.ts's, which loads only once a run exports. */
const MAX_TIMER_MS = 2 ** 31 - 1

/**
 * The OpenTelemetry exporter plugin. Declared in.vx/workspace.ts via
 * `defineWorkspace({ plugins: [otel()] })`. Contributes a telemetry sink that
 * maps each run to OTLP traces (a `vx.run` root span + `vx.task` children),
 * metrics, and one log record per executed task, over OTLP/HTTP JSON. Declines
 * when no OTLP endpoint is set.
 */
export function otel(opts: OtelPluginOptions = {}): VxPlugin {
  refuseUnknownOptions('otel()', opts, OTEL_PLUGIN_KEYS)
  // At the call, not when an endpoint is set: a laptop passed what failed
  // in CI. A zero, negative, NaN or past-the-longest-timer timeout aborted
  // every export as it started; a compression the option names is never the
  // env's to excuse.
  const ms = opts.timeoutMs
  if (ms !== undefined && !(ms > 0 && ms <= MAX_TIMER_MS)) {
    throw new UserError(
      `otel() option "timeoutMs" must be a positive number of ms up to ${MAX_TIMER_MS}, got ${ms}`,
    )
  }
  const { compression } = opts
  if (compression !== undefined && !/^\s*(gzip|none)\s*$/i.test(compression)) {
    throw new UserError(
      `otel() option "compression" must be "gzip" or "none", got ${JSON.stringify(compression)}`,
    )
  }
  return definePlugin(import.meta, {
    telemetry(ctx: TelemetryContext): Promise<TelemetrySink> | undefined {
      const config = resolveOtelConfig(opts, process.env, (m) => ctx.warn(m))
      if (config === undefined) return undefined
      // The exporter loads only when it will export: a declined otel() is
      // read by every run, and the sink was most of its import cost.
      return import('./sink.js').then(({ OtelSink }) => new OtelSink(config))
    },
  })
}
