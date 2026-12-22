// Telemetry consultation — sibling to plugin-host.ts, for the observe-only
// `telemetry` capability. Asks each declared plugin for its sink(s),
// collects them, and (only if at least one exists) wires a TelemetrySource
// onto the run event bus.
//
// PERF INVARIANT: with zero registered sinks, NOTHING subscribes to the bus
// and the returned handle is a no-op — the hot path is byte-identical to a
// run with no telemetry plugin. A plugin that declines (returns undefined,
// e.g. otel() with no OTLP endpoint) contributes no sink, so it costs
// nothing. This is what keeps telemetry off the critical path entirely.
//
// See docs/design/observability-architecture-2026-06.md §1, §3.

import { type EventBus, hearsReplay } from '../report/index.js'
import type { TaskNode, TaskOutcome } from '../graph/index.js'
import type {
  RunContextRecord,
  RunSummaryRecord,
  TelemetryContext,
  TelemetryRecord,
  TelemetrySink,
  TreeLoad,
} from './telemetry.js'
import { settleWithin, teardownTimeoutMs } from '../util/index.js'
import { pluginThrew } from './plugin-throw.js'
import { createTelemetrySource } from './telemetry.js'
import type { VxPlugin } from './plugin.js'

/** A wired telemetry handle, present ONLY when at least one sink exists. */
export interface TelemetryHandle {
  /** Emit the per-run summary to every sink (crash-isolated). */
  emitSummary(summary: RunSummaryRecord): void
  /** Await every sink's flush (crash-isolated, time-bounded by the sink), each as a `<plugin>:telemetry` step. */
  flush(step?: <T>(id: string, work: () => Promise<T>) => Promise<T>): Promise<void>
  /** Send the held `task.end` of each server not in `keep`; see `TelemetrySource.endServers`. */
  endServers(final: readonly TaskOutcome[], keep?: ReadonlySet<string>): void
  /** Remove the bus subscription. Idempotent. */
  dispose(): void
  /** Sample a running task's process tree; see `TelemetrySource.track`. */
  readonly track?: (taskId: string, pid: number) => () => TreeLoad | undefined
}

// Every kind once: a kind added to `TelemetryRecord` fails to compile here.
const RECORD_KINDS: Record<TelemetryRecord['kind'], true> = {
  'run.start': true,
  'task.start': true,
  'task.log': true,
  'task.sample': true,
  'task.end': true,
  'run.end': true,
}

/**
 * Reject anything that is not sink-shaped, naming what arrived, and return
 * a copy of its members read once here. The sink is user input: a getter
 * read again downstream, outside this try, threw past every guard and
 * failed a green run.
 */
function checkSink(sink: unknown): TelemetrySink {
  if (typeof sink !== 'object' || sink === null) {
    throw new Error(`telemetry sink must be an object, got ${sink === null ? 'null' : typeof sink}`)
  }
  const { name, wants, onRecord, onRunSummary, flush } = sink as TelemetrySink
  if (wants !== undefined && !Array.isArray(wants)) {
    throw new Error(`telemetry sink 'wants' must be an array, got ${typeof wants}`)
  }
  // A misspelt kind (`task.logs`) was a sink that never heard it, with no word.
  const unknown = (wants as readonly unknown[] | undefined)?.find(
    (k) => typeof k !== 'string' || !Object.hasOwn(RECORD_KINDS, k),
  )
  if (unknown !== undefined) {
    throw new Error(
      `telemetry sink 'wants' names ${typeof unknown === 'string' ? JSON.stringify(unknown) : typeof unknown}, which is no record kind (${Object.keys(RECORD_KINDS).join(', ')})`,
    )
  }
  // Every handler is optional, so `{ nope: true }` was a valid sink that
  // subscribed to the bus and heard nothing — the plugin was "on" and did
  // nothing. Refused here, which the caller turns into the same warning
  // a throwing hook gets: never a failed run.
  if (typeof onRecord !== 'function' && typeof onRunSummary !== 'function') {
    throw new Error(
      'telemetry sink handles nothing: neither onRecord nor onRunSummary is a function',
    )
  }
  for (const [key, fn] of Object.entries({ onRecord, onRunSummary, flush })) {
    if (fn !== undefined && typeof fn !== 'function') {
      throw new Error(`telemetry sink '${key}' must be a function, got ${typeof fn}`)
    }
  }
  // Bound: a sink written as a class reads its own state through `this`.
  return {
    ...(typeof name === 'string' ? { name } : {}),
    ...(wants !== undefined ? { wants: [...wants] } : {}),
    ...(onRecord !== undefined ? { onRecord: onRecord.bind(sink) } : {}),
    ...(onRunSummary !== undefined ? { onRunSummary: onRunSummary.bind(sink) } : {}),
    ...(flush !== undefined ? { flush: flush.bind(sink) } : {}),
  }
}

/**
 * Consult every plugin's `telemetry` capability, collect the sinks, and —
 * only if at least one sink results — create a TelemetrySource and subscribe
 * it to the bus. A plugin that throws during consultation is logged + skipped
 * (observability must never break a run). Returns `undefined` when no sink is
 * contributed, so the bus gains no subscriber AND the caller does zero
 * summary-building work — the no-telemetry hot path stays byte-identical.
 */
export async function subscribeTelemetry(
  plugins: readonly VxPlugin[],
  bus: EventBus,
  ctx: TelemetryContext,
  run: RunContextRecord,
  extraSinks?: readonly TelemetrySink[],
  nodes?: ReadonlyMap<string, TaskNode>,
): Promise<TelemetryHandle | undefined> {
  const sinks: TelemetrySink[] = extraSinks === undefined ? [] : [...extraSinks]
  const owners = new Map<TelemetrySink, string>()
  for (const plugin of plugins) {
    if (plugin.telemetry === undefined) continue
    // A plugin's return value is user input, so it is checked here rather
    // than trusted downstream: `createTelemetrySource` reads `.wants` off
    // every sink immediately, so one `null` in the list used to abort the
    // whole run with a raw TypeError before a single task had run. Staging
    // into `accepted` keeps a partly-bad array all-or-nothing, and the shape
    // check sits INSIDE the try so a throwing `wants` getter is caught too.
    let accepted: TelemetrySink[]
    try {
      // Bounded as flush and teardown are: a hook that never settles held the
      // run before its first task, forever or until the loop drained and Bun
      // exited 0.
      let result: Awaited<ReturnType<NonNullable<VxPlugin['telemetry']>>> | undefined
      const ms = teardownTimeoutMs()
      const arrived = await settleWithin(
        Promise.resolve(plugin.telemetry(ctx)).then((r) => {
          result = r
        }),
        ms,
      )
      if (!arrived) throw new Error(`did not initialize within ${ms} ms`)
      const list = result === undefined ? [] : Array.isArray(result) ? result : [result]
      accepted = list.map((sink) => checkSink(sink))
    } catch (err) {
      ctx.warn(
        `[vx] plugin '${plugin.name}' telemetry failed to initialize; disabled for this run: ${pluginThrew(err)}`,
      )
      continue
    }
    for (const [i, sink] of accepted.entries()) {
      owners.set(sink, accepted.length === 1 ? plugin.name : `${plugin.name} #${i + 1}`)
    }
    sinks.push(...accepted)
  }

  if (sinks.length === 0) return undefined

  const source = createTelemetrySource({
    sinks,
    run,
    warn: (m) => ctx.warn(m),
    owners,
    ...(nodes !== undefined ? { nodes } : {}),
  })
  // The bus's unsubscribe is idempotent, so it is the handle's dispose as
  // is.
  const dispose = bus.subscribe(hearsReplay(source.subscriber, () => source.wantsLog))
  return {
    emitSummary: (summary) => source.emitSummary(summary),
    flush: (step) => source.flush(step),
    endServers: (final, keep) => source.endServers(final, keep),
    dispose,
    ...(source.track !== undefined ? { track: source.track } : {}),
  }
}
