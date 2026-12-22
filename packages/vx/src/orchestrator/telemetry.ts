// The telemetry contract: the one versioned export shape
// (docs/design/observability-architecture-2026-06.md). Core projects its
// `RunEvent` stream into these records once (`createTelemetrySource`) and hands
// them to every `TelemetrySink`, so exporters read the same records, analytics
// and git/CI context folded in, instead of each re-deriving from the
// rendering-oriented `WireEvent` stream.
//
// A sink is observe-only by construction: its input is a plain-data record, deep-frozen
// once (a sink that cleared a `task.end`'s `failedAttempts` cleared the
// outcome's own and crashed the failure log), and its `TelemetryContext` holds
// no run handle. No path leads from a sink back into scheduling, caching or
// exec, unlike `cache` and `executor`, which core calls into.

import { sampleTrees, type MachineReport, type WorkerAdvice } from '../exec/index.js'
import {
  type CacheSource,
  deriveCacheSource,
  exitCodeOf,
  failedOnRefusals,
  isCacheHit,
  isGroupTask,
  isKeyFailed,
  outputsFailedOf,
  type InputChanges,
  type TaskNode,
  type TaskOutcome,
  type TaskStatus,
} from '../graph/index.js'
import {
  maskedCommand,
  type SecretMask,
  settleWithin,
  stageTimes,
  teardownTimeoutMs,
} from '../util/index.js'
import {
  neverStarted,
  outcomeLabel,
  ranNoCache,
  type RunEvent,
  type RunEventSubscriber,
} from '../report/index.js'
import { pluginThrew } from './plugin-throw.js'
import { freezeDeep } from './read-only.js'

/**
 * Each running task's secret mask. Live chunks were masked by a stream that
 * releases a held piece after a 25 ms pause, so a slowly printed value reached
 * `task.log` in pieces a sink joins whole: telemetry masks again, holding a
 * piece until more bytes or the task's end.
 */
export const taskLogMasks = new WeakMap<TaskNode, SecretMask>()

/** Bumped when the record shape changes. Readers MUST check `v`. */
export const TELEMETRY_SCHEMA_VERSION = 5

/** Identifies which run a record belongs to + its captured context. Maps
 *  cleanly onto OTel CI/CD + VCS resource attributes. */
export interface RunContextRecord {
  /** ULID, shared by every record in one `vx run`. */
  runId: string
  vxVersion: string
  /** The invocation command line (process.argv-derived), what follows `--` counted, not quoted. */
  command: string
  requestedTasks: readonly string[]
  /** The `--cache-policy` spec, e.g. `'local:rw,remote:r'`. */
  cachePolicy: string
  concurrency: number
  flow: 'focused' | 'broad' | null
  /**
   * Stable workspace identity (v2), the multi-workspace server key, from the
   * normalized git remote (run-context.ts). A v1 consumer synthesizes
   * 'default'.
   */
  workspaceId: string
  workspaceName: string
  /** The origin remote, normalized (`github.com/org/repo`); absent without one. Additive. */
  repository?: string
  /** The workspace root relative to its git work tree, `.` at the top; absent outside git. Additive. */
  workspacePath?: string
  // git / CI / host — straight from run-context.ts.
  commitSha: string | null
  branch: string | null
  /**
   * The repository's default branch, when detectable (v2). A run is a trunk run
   * iff `branch === defaultBranch`; consumers keep other branches' timings out
   * of the shared baseline. Null means count all runs; a v1 push lacks it, read
   * as null.
   */
  defaultBranch: string | null
  dirty: boolean | null
  ci: boolean
  ciProvider: string | null
  /** The CI provider's page for this run. */
  ciRunUrl?: string
  /** The pull or merge request number the run builds. */
  ciChange?: string
  /** The CI workflow or pipeline name. */
  ciPipeline?: string
  /** The CI job (or step) within it. */
  ciJob?: string
  /** 1 on a first run, 2 on its first re-run. */
  ciAttempt?: number
  host: string | null
  os: string
  arch: string
}

/** One attempt of a retried task that failed and was run again. */
export interface FailedAttempt {
  /** When the attempt ended, epoch ms. */
  endedAt: number
  exitCode: number
  /** vx's own `timeout` ended it. */
  timedOut?: true
}

/** Denormalized per-task analytics — shared by the streaming `task.end`
 *  record and the per-run summary's `tasks[]`. */
export interface TaskTelemetry {
  taskId: string
  project: string
  task: string
  status: TaskStatus
  cacheSource: CacheSource
  exitCode: number
  durationMs: number
  hash?: string
  cpuMs?: number
  peakRssBytes?: number
  /** Executor-reported placement (a worker id) — absent for local runs.
   *  Additive-optional, no schema bump (the `attempts` precedent). */
  where?: string
  /** A persistent task each dependant's executor started where that ran:
   *  part of those runs, never an execution of its own (nothing
   *  runs on a distributed run's orchestrator). Additive-optional. */
  carried?: true
  /** `'deferred'` when the outputs stayed remote (`--cache-download=none`).
   *  Additive-optional, same no-bump precedent as `where`. */
  outputs?: 'deferred'
  /** Total attempts when the task RETRIED (>1) — set only when `exec.retries`
   *  / `--retries` produced more than one attempt. A retried-then-passed task is
   *  flaky by definition; this is the telemetry-side flaky signal. */
  attempts?: number
  /**
   * On a `skipped` task: the id of the failed (or aborted) task at the
   * root of what blocked it, through any chain of skips. Absent on a
   * fail-fast skip and on every other status. Additive (schema stays 2).
   */
  blockedBy?: string
  /** On a `skipped` task: its `exec.platforms` leave out the machine that ran the run. Additive. */
  otherPlatform?: { readonly needs: readonly string[]; readonly host: string }
  /** On a `failed` task: vx's own `timeout` killed it (exit 143 is the deadline, not a signal). Additive. */
  timedOut?: true
  /** On a `failed` task: its `exec.allowFailures` allowed the exit, so it failed no run. Additive. */
  allowed?: true
  /**
   * On a `failed` task whose `exitCode` is vx's own, not its command's: why,
   * as the terminal says it (`cache key not derived`, `exited 0, 2 sandbox
   * violations`). Additive.
   */
  failReason?: string
  /**
   * On a `failed` task whose command exited 0: the declared outputs that
   * matched no file (`exitCode` 1 is vx's, not the command's). Additive.
   */
  outputsMissing?: readonly string[]
  /** On a sandboxed task: how many declared-boundary violations the sandbox recorded (a failure on its own). Additive. */
  sandboxViolations?: number
  /** On a failed persistent task: why it never became ready. `exitCode` is the child's own when it exited. Additive. */
  notReady?: 'timeout' | 'exited' | 'spawn'
  /** On a task that retried: each attempt that failed before the last, in order. Additive. */
  failedAttempts?: readonly FailedAttempt[]
  /** On a task proved flaky this run: its key's passes and failures on record. Additive. */
  flaky?: { passes: number; failures: number }
  /** On a sandboxed task: the violation lines themselves, one per denial. Additive. */
  sandboxViolationLines?: readonly string[]
  /** On a cache hit: how long the run that stored the entry took — the time this hit saved. Additive. */
  storedDurationMs?: number
  /** On a cache hit: the CPU and peak memory of the run that stored it. Additive. */
  storedCpuMs?: number
  storedPeakRssBytes?: number
  /** How long an `admit` policy held the task once it was ready. Additive. */
  admissionHeldMs?: number
  /** How long the task waited ready for a worker, any admission hold included. Additive. */
  queuedMs?: number
  /** On a cacheable task that ran: how many files its key read. Additive. */
  inputFiles?: number
  /**
   * On a cacheable task that ran, when the cache holds an earlier entry for
   * it: what its key changed since, the first ten named. Additive.
   */
  inputChanges?: InputChanges
  /** The artifact's compressed size: on a hit the entry's, on a miss the save's. Additive. */
  artifactBytes?: number
  /** On a remote hit this run pulled: the download and its ingest. Additive. */
  fetchMs?: number
  /** On a miss that saved: the save's own time (pack, write, index). Additive. */
  saveMs?: number
  /**
   * On a cache hit: whether outputs were written this run (`true`) or the
   * disk already matched the entry and nothing was restored (`false`, an
   * up-to-date hit). Absent on every other status. Additive.
   */
  restored?: boolean
  /** bigint hrtime ns relative to run t=0, encoded as a decimal string. */
  wallclockStartNs?: string
  wallclockEndNs?: string
}

/**
 * A streaming record, one per lifecycle event: the `WireEvent` plus run context
 * and per-task analytics. `task.log` records are large and opt-in
 * (`TelemetrySink.wants`).
 */
export type TelemetryRecord =
  | {
      v: number
      kind: 'run.start'
      run: RunContextRecord
      total: number
      ts: number
      /** The run's canonical start (epoch ms) — equals the summary's
       *  `startedAt`; a sink derives per-task timing from it during the run. */
      startedAt: number
      /** Where the run's stage table begins (epoch ms), the first stage's
       *  start: at or before `startedAt`. A sink that draws the stages
       *  starts the run here. Additive. */
      originAt?: number
    }
  | {
      v: number
      kind: 'task.start'
      runId: string
      taskId: string
      project: string
      task: string
      command?: string
      /**
       * The tasks with a command this one waits on: its direct dependencies,
       * a group's seen through to the tasks with a command behind it.
       * Additive.
       */
      dependsOn?: readonly string[]
      ts: number
    }
  | {
      v: number
      kind: 'task.log'
      runId: string
      taskId: string
      stream: 'stdout' | 'stderr'
      chunk: string
      ts: number
    }
  | {
      v: number
      kind: 'task.sample'
      runId: string
      taskId: string
      ts: number
      /** CPU time of the task's live process tree so far, in ms. */
      cpuMs: number
      /** Resident memory of the task's live process tree, in bytes. */
      rssBytes: number
    }
  | ({ v: number; kind: 'task.end'; runId: string; ts: number } & TaskTelemetry)
  | { v: number; kind: 'run.end'; runId: string; ts: number }

/**
 * A per-run summary, emitted once at run:end: the invocation header plus
 * per-task outcomes, so a store persists a run in one write.
 */
export interface RunSummaryRecord {
  v: number
  run: RunContextRecord
  startedAt: number
  endedAt: number
  totalDurationMs: number
  /** Every task the run had, as the terminal's total: `tasks` plus `notRunCount`. */
  taskCount: number
  failedCount: number
  /**
   * Tasks a shutdown signal or an embedder's abort killed once started (v3),
   * each in `tasks` as `aborted`: without the count a stopped run read as a
   * failure with nothing failed.
   */
  abortedCount: number
  /**
   * Tasks the stop reached before they started: the terminal's `not run`.
   * Not in `tasks`, since they never ran. Absent when none. Additive.
   */
  notRunCount?: number
  /** Those tasks' ids, in the run's order: a sink lists them as the terminal counts them. Absent when none. Additive. */
  notRun?: readonly string[]
  hitCount: number
  /** Hits by the layer that answered, up-to-date ones included. */
  hitLocalCount: number
  hitRemoteCount: number
  /**
   * Hits by what they did to the disk, as the run's summary counts them:
   * nothing restored (up-to-date, from either layer), or outputs restored
   * from the local or the remote layer. The three sum to `hitCount`.
   */
  upToDateCount: number
  restoredLocalCount: number
  restoredRemoteCount: number
  exitOk: boolean
  tasks: readonly TaskTelemetry[]
  /**
   * The run's stages as `VX_DEBUG_TIMING` marks them (startup, load configs,
   * classify + probe, run graph, …), each a wall window in epoch ms. The
   * stages ahead of the run lock end before `startedAt`. Additive.
   */
  stages?: readonly RunStage[]
  /**
   * The run's uploads to a remote cache, once they settled: how many landed,
   * their bytes, their summed time (they overlap), and how many failed.
   * Absent when nothing was uploaded or tried. Additive.
   */
  uploads?: { count: number; bytes: number; ms: number; failed: number }
  /**
   * The machines an executor plugin ran tasks on, with what each did
   * (`TaskExecutor.machines`); a task's `where` names one. Absent when no
   * executor reports any. Additive.
   */
  machines?: readonly MachineReport[]
  /**
   * The run's end had an executor placed its tasks best on the machines it
   * may start (`TaskExecutor.idealMs`), beside `totalDurationMs`. Additive.
   */
  idealMs?: number
  /** The workers that would have run it best (`TaskExecutor.advice`). Additive. */
  advice?: readonly WorkerAdvice[]
}

/** One stage of a run, a wall window in epoch ms. */
export interface RunStage {
  name: string
  startedAt: number
  endedAt: number
}

/**
 * Assemble the run summary from per-task telemetry and run-level facts. The one
 * place its tallies are computed: local `run()` and the distributed controller
 * both call it, so their summaries are identical. Per-task tallies derive from
 * `tasks`, `taskCount` adds `notRunCount`; wall time and `exitOk` (which counts
 * skipped tasks beyond the list) are passed in.
 */
export function assembleRunSummary(
  run: RunContextRecord,
  tasks: readonly TaskTelemetry[],
  timing: {
    startedAt: number
    endedAt: number
    totalDurationMs: number
    exitOk: boolean
    abortedCount: number
    notRunCount?: number
    notRun?: readonly string[]
    stages?: readonly RunStage[]
    uploads?: { count: number; bytes: number; ms: number; failed: number }
    machines?: readonly MachineReport[]
    idealMs?: number | undefined
    advice?: readonly WorkerAdvice[]
  },
): RunSummaryRecord {
  let failedCount = 0
  let hitLocalCount = 0
  let hitRemoteCount = 0
  let upToDateCount = 0
  let restoredLocalCount = 0
  let restoredRemoteCount = 0
  for (const t of tasks) {
    if (t.status === 'failed') failedCount++
    if (t.cacheSource === 'local') hitLocalCount++
    else if (t.cacheSource === 'remote') hitRemoteCount++
    else continue
    if (t.restored !== true) upToDateCount++
    else if (t.cacheSource === 'local') restoredLocalCount++
    else restoredRemoteCount++
  }
  return {
    v: TELEMETRY_SCHEMA_VERSION,
    run,
    startedAt: timing.startedAt,
    endedAt: timing.endedAt,
    totalDurationMs: timing.totalDurationMs,
    // The terminal's total: the tasks a stop reached first are not in
    // `tasks`, yet a summary of 2 beside a terminal's 3 read as a lost task.
    taskCount: tasks.length + (timing.notRunCount ?? 0),
    failedCount,
    abortedCount: timing.abortedCount,
    ...(timing.notRunCount !== undefined && timing.notRunCount > 0
      ? { notRunCount: timing.notRunCount }
      : {}),
    ...(timing.notRun !== undefined && timing.notRun.length > 0 ? { notRun: timing.notRun } : {}),
    hitCount: hitLocalCount + hitRemoteCount,
    hitLocalCount,
    hitRemoteCount,
    upToDateCount,
    restoredLocalCount,
    restoredRemoteCount,
    exitOk: timing.exitOk,
    tasks,
    ...(timing.stages !== undefined && timing.stages.length > 0 ? { stages: timing.stages } : {}),
    ...(timing.uploads !== undefined && timing.uploads.count + timing.uploads.failed > 0
      ? { uploads: { ...timing.uploads } }
      : {}),
    ...(timing.machines !== undefined && timing.machines.length > 0
      ? { machines: timing.machines }
      : {}),
    ...(timing.idealMs !== undefined ? { idealMs: timing.idealMs } : {}),
    ...(timing.advice !== undefined && timing.advice.length > 0 ? { advice: timing.advice } : {}),
  }
}

/**
 * A telemetry consumer. Observe-only: receives records, frozen, holds no
 * run handle. A write to a record throws, and the sink is switched off for
 * the run as for any throw.
 */
export interface TelemetrySink {
  readonly name?: string
  /**
   * Which streaming kinds to receive. Default: all but `task.log`. Checked
   * before projecting, so a declined kind costs nothing.
   */
  readonly wants?: ReadonlyArray<TelemetryRecord['kind']>
  /** A streaming record. MUST return promptly — buffer; do NOT await I/O. */
  onRecord?(record: TelemetryRecord): void
  /**
   * The per-run summary, once at run:end; a requested persistent task the
   * foreground keeps sends it when that task exits, so it reads the run's
   * final verdict. MUST return promptly.
   */
  onRunSummary?(summary: RunSummaryRecord): void
  /**
   * Drain buffered data. Awaited at run:end under a deadline; a sink not
   * settled by then is abandoned with its records, better than `run()` never
   * returning and `vx` exiting 0 on a failed run.
   *
   * `signal` aborts at that deadline: an abandoned flush's request still in
   * flight keeps the process alive (a hanging GitHub API held `vx run` open
   * until the CI job's timeout). Pass it to `fetch`, or close the socket on it.
   */
  flush?(signal: AbortSignal): Promise<void>
}

/** Read-only context a sink is created with. No mutable run handle — the
 *  isolation guarantee is structural. */
export interface TelemetryContext {
  readonly workspaceRoot: string
  /** A STRING, not a Cache handle — a sink cannot reach the cache. */
  readonly cacheDir: string
  warn(message: string): void
}

/** A live telemetry source: a bus subscriber + the run-summary emit + flush. */
export interface TelemetrySource {
  /** Subscribe this to the run event bus to stream records to the sinks. */
  readonly subscriber: RunEventSubscriber
  /** A sink asked for `task.log` records. */
  readonly wantsLog: boolean
  /** Fan the per-run summary to every sink's `onRunSummary` (crash-isolated). */
  emitSummary(summary: RunSummaryRecord): void
  /**
   * Await every sink's `flush()` (each crash-isolated, all time-bounded),
   * each as the step `<plugin>:telemetry` through `step`.
   */
  flush(step?: <T>(id: string, work: () => Promise<T>) => Promise<T>): Promise<void>
  /**
   * Send the held `task.end` of each persistent task not in `keep`, read
   * from `final` (by id): a server's outcome can change after its ready,
   * when it dies before the run stops it or ends a kept session.
   */
  endServers(final: readonly TaskOutcome[], keep?: ReadonlySet<string>): void
  /**
   * Sample this task's process tree every `SAMPLE_MS` until stopped, the root
   * exits, or the run ends. Present only when a sink wants `task.sample`. The
   * stop returns what the samples saw, for history.
   */
  readonly track?: (taskId: string, pid: number) => () => TreeLoad | undefined
}

/**
 * What a tracked task's samples saw: the most cores one interval between
 * looks burned, and the mean resident memory over the looks. Undefined
 * when no look landed (a task shorter than `SAMPLE_MS`).
 */
export interface TreeLoad {
  peakCores: number
  avgRssBytes: number
}

/** How often a running task's process tree is sampled. */
const SAMPLE_MS = 1000
/** How long an aborted flush may take to end its own requests. */
const ABORT_GRACE_MS = 250

/** Call `fn` every `ms` until the returned stop is called. */
type Every = (ms: number, fn: () => Promise<void>) => () => void

const everyInterval: Every = (ms, fn) => {
  const timer = setInterval(() => void fn(), ms)
  timer.unref()
  return () => clearInterval(timer)
}

const DEFAULT_KINDS: ReadonlyArray<TelemetryRecord['kind']> = [
  'run.start',
  'task.start',
  'task.end',
  'run.end',
]

/**
 * A telemetry source over fixed sinks: `subscriber` projects each `RunEvent`
 * into a `TelemetryRecord` and fans it to the sinks wanting its kind,
 * crash-isolated (a throwing sink is disabled for the run). `task.log` is
 * projected only if some sink opted in.
 *
 * The `run` context is stamped on `run.start` and supplies every record's
 * `runId`.
 */
export function createTelemetrySource(args: {
  sinks: readonly TelemetrySink[]
  run: RunContextRecord
  /** Where a dropped-flush notice goes; absent = stay silent. */
  warn?: (message: string) => void
  /** What a sink with no `name` of its own is called: its plugin's (the host's map). */
  owners?: ReadonlyMap<TelemetrySink, string>
  /** The run's task graph, to see a group dependency through to the tasks behind it. */
  nodes?: ReadonlyMap<string, TaskNode>
  /** The sampler's clock; a test ticks it by hand instead of waiting on the wall. */
  every?: Every
}): TelemetrySource {
  const { sinks, run, warn } = args
  const runId = run.runId
  // `name` is optional, and a nameless sink was reported as 'undefined': it
  // goes by its plugin's name, else its place in the list.
  const label = (sink: TelemetrySink): string =>
    sink.name ?? args.owners?.get(sink) ?? `#${sinks.indexOf(sink) + 1}`
  // A sink is disabled the first time it throws, flush included: its buffer
  // stopped being fed then, so an export would look like a run with fewer
  // tasks.
  const disabled = new Set<TelemetrySink>()
  // Never silently: telemetry that vanishes without a word looks like telemetry
  // nobody configured. An async hook's later rejections are said once too.
  const disable = (sink: TelemetrySink, hook: string, err: unknown): void => {
    if (disabled.has(sink)) return
    disabled.add(sink)
    warn?.(
      `[vx] telemetry sink '${label(sink)}' threw in ${hook}; disabled for this run: ${pluginThrew(err)}`,
    )
  }
  // Precompute which sinks want each kind, so per-event fan-out is a plain
  // array walk with no per-record `wants` scanning.
  const wantsLog = sinks.some((s) => (s.wants ?? DEFAULT_KINDS).includes('task.log'))
  // A summary-only sink (vx-ci's) wants no start: building one masked the
  // command against the whole env per task, ~0.3 s at 10k tasks for nothing.
  // The mask itself is built per task (a task's env.secret, and an env a
  // plugin changed mid-run): never memoized.
  const wantsStart = sinks.some((s) => (s.wants ?? DEFAULT_KINDS).includes('task.start'))
  const wantsSample = sinks.some((s) => (s.wants ?? DEFAULT_KINDS).includes('task.sample'))

  // taskId → its running root and what the looks at it saw. One timer for
  // every task, alive only while one runs; a tick still reading when the
  // next is due is not doubled.
  interface Tracked {
    pid: number
    lastTs: number
    lastCpuMs: number
    peakCores: number
    rssSum: number
    looks: number
  }
  const tracked = new Map<string, Tracked>()
  const every = args.every ?? everyInterval
  let stopEvery: (() => void) | undefined
  let sampling = false
  let ended = false
  const stopTimer = (): void => {
    stopEvery?.()
    stopEvery = undefined
  }
  const untrack = (taskId: string, t: Tracked): void => {
    if (tracked.get(taskId) === t) tracked.delete(taskId)
    if (tracked.size === 0) stopTimer()
  }
  const tick = async (): Promise<void> => {
    if (sampling) return
    sampling = true
    try {
      const entries = [...tracked]
      const usage = await sampleTrees(entries.map(([, t]) => t.pid))
      const ts = Date.now()
      for (const [taskId, t] of entries) {
        if (ended || tracked.get(taskId) !== t) continue
        const u = usage.get(t.pid)
        if (u === undefined) {
          untrack(taskId, t)
          continue
        }
        // A descendant that exited takes its CPU out of the live sum, so an
        // interval can read negative: it says nothing of the peak.
        const ms = ts - t.lastTs
        if (ms > 0) t.peakCores = Math.max(t.peakCores, (u.cpuMs - t.lastCpuMs) / ms)
        t.lastTs = ts
        t.lastCpuMs = u.cpuMs
        t.rssSum += u.rssBytes
        t.looks++
        deliver({
          v: TELEMETRY_SCHEMA_VERSION,
          kind: 'task.sample',
          runId,
          taskId,
          ts,
          cpuMs: u.cpuMs,
          rssBytes: u.rssBytes,
        })
      }
    } catch {
      // A failed look is a missing point, never a broken run.
    } finally {
      sampling = false
    }
  }
  const track = (taskId: string, pid: number): (() => TreeLoad | undefined) => {
    if (ended) return () => undefined
    const t: Tracked = { pid, lastTs: Date.now(), lastCpuMs: 0, peakCores: 0, rssSum: 0, looks: 0 }
    tracked.set(taskId, t)
    stopEvery ??= every(SAMPLE_MS, tick)
    return () => {
      untrack(taskId, t)
      return t.looks === 0
        ? undefined
        : { peakCores: t.peakCores, avgRssBytes: Math.round(t.rssSum / t.looks) }
    }
  }

  function deliver(record: TelemetryRecord): void {
    // Once, for every sink: a `task.end` holds the outcome's own arrays, and
    // a sink that cleared `failedAttempts` crashed the run's failure log.
    freezeDeep(record)
    for (const sink of sinks) {
      if (disabled.has(sink) || sink.onRecord === undefined) continue
      const kinds = sink.wants ?? DEFAULT_KINDS
      if (!kinds.includes(record.kind)) continue
      try {
        // Typed `void`, yet an `async onRecord` rejects where no one listened:
        // an unhandled rejection killed the run.
        const ret: unknown = sink.onRecord(record)
        if (ret instanceof Promise) ret.catch((err) => disable(sink, 'onRecord', err))
      } catch (err) {
        disable(sink, 'onRecord', err)
      }
    }
  }

  // `${taskId}\0${stream}` → its telemetry mask stream (`taskLogMasks`).
  const logMasks = new Map<
    string,
    {
      mask: SecretMask
      s: ReturnType<SecretMask['stream']>
      taskId: string
      stream: 'stdout' | 'stderr'
    }
  >()
  const logRecord = (
    taskId: string,
    stream: 'stdout' | 'stderr',
    chunk: string,
    ts: number,
  ): void => {
    deliver({ v: TELEMETRY_SCHEMA_VERSION, kind: 'task.log', runId, taskId, stream, chunk, ts })
  }
  /** The held pieces of `taskId`'s streams (every task's when undefined), masked whole. */
  const endLogs = (taskId: string | undefined, ts: number): void => {
    for (const [key, held] of logMasks) {
      if (taskId !== undefined && held.taskId !== taskId) continue
      logMasks.delete(key)
      const rest = held.s.end()
      if (rest) logRecord(held.taskId, held.stream, rest, ts)
    }
  }

  const subscriber: RunEventSubscriber = (event: RunEvent) => {
    const ts = Date.now()
    switch (event.kind) {
      case 'run:start':
        deliver({
          v: TELEMETRY_SCHEMA_VERSION,
          kind: 'run.start',
          run,
          total: event.info.total,
          ts,
          startedAt: event.info.startedAtMs ?? ts,
          ...originOf(),
        })
        return
      case 'task:start': {
        const node = event.node
        if (node.config.exec === undefined || !wantsStart) return // group task — no command, skip
        const rec: TelemetryRecord = {
          v: TELEMETRY_SCHEMA_VERSION,
          kind: 'task.start',
          runId,
          taskId: node.id,
          project: node.projectName,
          task: node.taskName,
          ts,
        }
        if (node.config.exec.command !== undefined)
          rec.command = maskedCommand(node.config.exec.command, node.config.exec.env)
        const deps = commandDeps(node, args.nodes)
        if (deps.length > 0) rec.dependsOn = deps
        deliver(rec)
        return
      }
      case 'task:stdout':
      case 'task:stderr': {
        if (!wantsLog) return // nobody wants logs — pay nothing
        const stream = event.kind === 'task:stdout' ? 'stdout' : 'stderr'
        const taskId = event.node.id
        const mask = taskLogMasks.get(event.node)
        if (mask === undefined) {
          logRecord(taskId, stream, event.chunk, ts)
          return
        }
        const key = `${taskId}\0${stream}`
        let held = logMasks.get(key)
        if (held?.mask !== mask) {
          // The sandbox's token joined the mask: what the old one holds goes first.
          const rest = held?.s.end()
          if (rest) logRecord(taskId, stream, rest, ts)
          held = { mask, s: mask.stream(), taskId, stream }
          logMasks.set(key, held)
        }
        const out = held.s.push(event.chunk)
        if (out) logRecord(taskId, stream, out, ts)
        return
      }
      case 'task:complete': {
        const { node, outcome } = event
        if (wantsLog) endLogs(node.id, ts)
        if (node.config.exec === undefined) return // group task
        // The stop reached it first: no task.start, and the summary counts
        // it in `notRunCount`, not `tasks`, so no task.end either.
        if (neverStarted(outcome)) return
        // A server's end waits for its final outcome (`endServers`): one
        // task.end per task, and the one sent at ready read `success` over
        // a crash after it.
        if (node.config.exec.persistent !== undefined) {
          heldEnds.set(node.id, { ts, outcome, endNs: outcome.timing?.endNs })
          return
        }
        deliver({
          v: TELEMETRY_SCHEMA_VERSION,
          kind: 'task.end',
          runId,
          ts,
          ...taskTelemetryOf(outcome),
        })
        return
      }
      case 'run:status':
        return // status lines are terminal-rendering noise, not telemetry
      case 'run:end':
        if (wantsLog) endLogs(undefined, ts)
        ended = true
        tracked.clear()
        stopTimer()
        deliver({ v: TELEMETRY_SCHEMA_VERSION, kind: 'run.end', runId, ts })
        return
    }
  }

  const heldEnds = new Map<
    string,
    { ts: number; outcome: TaskOutcome; endNs: bigint | undefined }
  >()
  return {
    subscriber,
    wantsLog,
    ...(wantsSample ? { track } : {}),
    endServers(final, keep) {
      for (const [id, held] of heldEnds) {
        if (keep?.has(id) === true) continue
        heldEnds.delete(id)
        const outcome = final.find((o) => o.node.id === id) ?? held.outcome
        // A crash after ready moved its span's end (`failServer`): so does
        // the record's, or a trace ended the server at ready.
        const endNs = outcome.timing?.endNs
        const moved =
          endNs === undefined || held.endNs === undefined ? 0 : Number(endNs - held.endNs) / 1e6
        deliver({
          v: TELEMETRY_SCHEMA_VERSION,
          kind: 'task.end',
          runId,
          ts: held.ts + Math.max(0, Math.round(moved)),
          ...taskTelemetryOf(outcome),
        })
      }
    },
    emitSummary(summary: RunSummaryRecord): void {
      freezeDeep(summary)
      for (const sink of sinks) {
        if (disabled.has(sink) || sink.onRunSummary === undefined) continue
        try {
          const ret: unknown = sink.onRunSummary(summary)
          if (ret instanceof Promise) ret.catch((err) => disable(sink, 'onRunSummary', err))
        } catch (err) {
          disable(sink, 'onRunSummary', err)
        }
      }
    },
    async flush(step = <T>(_id: string, work: () => Promise<T>): Promise<T> => work()) {
      const ms = teardownTimeoutMs()
      // Bounded like plugin teardown: run() awaits this before closing the
      // cache, and bin.ts exits once run() returns, so a flush that never
      // settles drains the event loop with no exit code pending: Bun exits 0, a
      // failed run reports green, and the cache's bumps and later teardowns are
      // lost. Sinks race concurrently, each with the whole budget.
      const deadline = new AbortController()
      // The deadline's warning names the sinks still out, as a throw names its own.
      const pending = new Set<TelemetrySink>()
      const all = Promise.all(
        sinks.map(async (sink) => {
          if (disabled.has(sink) || sink.flush === undefined) return
          pending.add(sink)
          try {
            await step(`${args.owners?.get(sink) ?? label(sink)}:telemetry`, () =>
              sink.flush!(deadline.signal),
            )
          } catch (err) {
            // A flush failure can never break the run — but it still costs
            // this sink its export, so say so rather than dropping it.
            warn?.(`[vx] telemetry sink '${label(sink)}' failed to flush: ${pluginThrew(err)}`)
          } finally {
            pending.delete(sink)
          }
        }),
      )
      if (!(await settleWithin(all, ms))) {
        deadline.abort(new Error(`telemetry flush deadline (${ms}ms)`))
        const names = [...pending].map((s) => `'${label(s)}'`).join(', ')
        warn?.(
          `[vx] telemetry flush timed out after ${ms}ms (sink${pending.size === 1 ? '' : 's'} ${names}); buffered records lost`,
        )
        // A sink told of the abort says what it lost as its request ends; the
        // run ended first and that line was lost (vx-otel, on CI). Briefly.
        await settleWithin(all, ABORT_GRACE_MS)
      }
    },
  }
}

/** `node`'s dependencies with a command; a group is seen through, once each. */
function commandDeps(node: TaskNode, nodes: ReadonlyMap<string, TaskNode> | undefined): string[] {
  if (nodes === undefined) return node.deps
  const out: string[] = []
  const seen = new Set<string>()
  const stack = [...node.deps].reverse()
  while (stack.length > 0) {
    const id = stack.pop()!
    if (seen.has(id)) continue
    seen.add(id)
    const dep = nodes.get(id)
    if (dep !== undefined && isGroupTask(dep)) stack.push(...[...dep.deps].reverse())
    else out.push(id)
  }
  return out
}

/**
 * The one projection of an outcome into `TaskTelemetry`, for `task.end` and the
 * summary alike: two copies drifted, and a streaming sink saw a timed-out or
 * blocked task as a plain failure.
 */
export function taskTelemetryOf(o: TaskOutcome): TaskTelemetry {
  const t: TaskTelemetry = {
    taskId: o.node.id,
    project: o.node.projectName,
    task: o.node.taskName,
    status: o.status,
    cacheSource: cacheSourceOf(o),
    exitCode: exitCodeOf(o),
    durationMs: o.durationMs,
  }
  if (o.hash !== undefined) t.hash = o.hash
  if (o.usage?.cpuMs !== undefined) t.cpuMs = o.usage.cpuMs
  if (o.usage?.peakRssBytes !== undefined) t.peakRssBytes = o.usage.peakRssBytes
  if (o.placement?.where !== undefined) t.where = o.placement.where
  if (o.placement?.carried === true) t.carried = true
  if (o.cache?.deferred === true) t.outputs = 'deferred'
  if (o.attempts?.count !== undefined) t.attempts = o.attempts.count
  if (o.blockedBy !== undefined) t.blockedBy = o.blockedBy
  if (o.otherPlatform !== undefined) t.otherPlatform = o.otherPlatform
  if (o.timedOut === true) t.timedOut = true
  if (o.allowed === true) t.allowed = true
  const why = failReasonOf(o)
  if (why !== undefined) t.failReason = why
  if (o.outputsMissing !== undefined) t.outputsMissing = o.outputsMissing
  if (o.sandbox?.violations !== undefined) t.sandboxViolations = o.sandbox.violations
  if (o.notReady !== undefined) t.notReady = o.notReady
  if (o.attempts?.failed !== undefined) t.failedAttempts = o.attempts.failed
  if (o.attempts?.flaky !== undefined) t.flaky = o.attempts.flaky
  if (o.sandbox?.lines !== undefined && o.sandbox.lines.length > 0) {
    t.sandboxViolationLines = o.sandbox.lines
  }
  if (o.cache?.stored?.durationMs !== undefined) t.storedDurationMs = o.cache.stored.durationMs
  if (o.cache?.stored?.cpuMs !== undefined) t.storedCpuMs = o.cache.stored.cpuMs
  if (o.cache?.stored?.peakRssBytes !== undefined)
    t.storedPeakRssBytes = o.cache?.stored?.peakRssBytes
  if (o.timing?.admissionHeldMs !== undefined) t.admissionHeldMs = o.timing.admissionHeldMs
  if (o.timing?.queuedMs !== undefined) t.queuedMs = o.timing.queuedMs
  if (o.cache?.inputFiles !== undefined) t.inputFiles = o.cache.inputFiles
  if (o.cache?.inputChanges !== undefined) t.inputChanges = o.cache.inputChanges
  if (o.cache?.artifactBytes !== undefined) t.artifactBytes = o.cache.artifactBytes
  if (o.timing?.fetchMs !== undefined) t.fetchMs = o.timing.fetchMs
  if (o.timing?.saveMs !== undefined) t.saveMs = o.timing.saveMs
  if (isCacheHit(o.status)) t.restored = o.cache?.restored === true
  if (o.timing?.startNs !== undefined) t.wallclockStartNs = o.timing.startNs.toString()
  if (o.timing?.endNs !== undefined) t.wallclockEndNs = o.timing.endNs.toString()
  return t
}

function cacheSourceOf(o: TaskOutcome): CacheSource {
  // A failed restore and a key that was never made are in no cache column.
  if (o.restoreFailed === true || isKeyFailed(o)) return 'none'
  const source = deriveCacheSource(o.status)
  return source === 'miss' && ranNoCache(o) ? 'no-cache' : source
}

/** Why vx failed a task whose exit code is vx's own, in the terminal's words. */
function failReasonOf(o: TaskOutcome): string | undefined {
  if (o.status !== 'failed') return undefined
  if (o.fetchFailed === true) return "a dependency's outputs could not be fetched"
  const vxs =
    o.restoreFailed === true ||
    isKeyFailed(o) ||
    outputsFailedOf(o) !== undefined ||
    o.executorFailed === true ||
    o.inputMoved !== undefined ||
    failedOnRefusals(o)
  return vxs && o.outputsMissing === undefined
    ? outcomeLabel(o).slice('failed ('.length, -1)
    : undefined
}

/** The stage table's start, when a stage was marked. */
function originOf(): { originAt?: number } {
  const first = stageTimes()[0]
  return first === undefined ? {} : { originAt: first.startedAt }
}
