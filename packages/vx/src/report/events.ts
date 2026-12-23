// The run event stream every output surface subscribes to: the
// orchestrator emits RunEvents through a bus, and the terminal renderer
// (or an embedder's logger) is the default in-process subscriber. See
// docs/design/event-stream-2026-06.md.

import { exitSignal } from '../exec/index.js'
import type { InputChanges, TaskNode, TaskOutcome } from '../graph/index.js'
import {
  exitCodeOf,
  failedOnRefusals,
  isGroupTask,
  isKeyFailed,
  isStarting,
  markOutputsFailed,
  outputsFailedOf,
} from '../graph/index.js'
import { heldSecrets, maskedCommand, type SecretMask, secretMask } from '../util/index.js'
import type { Logger } from './logger.js'
import type { RunContext } from './summary.js'

/**
 * A task no cache answered for: it has no `cache: true`, or the run's policy
 * read and wrote nothing. Its run is `no-cache`, never a miss, on every
 * surface — `--dry`'s plan, the frame, the footer, the run history.
 */
export function ranNoCache(o: { node: TaskNode; cache?: { off?: true } }): boolean {
  return o.node.config.cache !== true || o.cache?.off === true
}

/** Payload of the `run:start` event — mirrors the Logger.runStart hook. */
export interface RunStartInfo {
  total: number
  concurrency?: number
  requestedCount?: number
  /** Run banner context so a live footer can match the final summary. */
  context?: RunContext
  /** The run's canonical start (epoch ms) — the SAME value the end-of-run
   *  summary reports as `startedAt`. A telemetry sink needs it during the run
   *  (e.g. to derive per-task started_at consistently with the batch summary
   *  for idempotent incremental ingest). */
  startedAtMs?: number
}

/**
 * What a plugin measured that is no task of the graph (a worker's
 * warm-up), timed as a task is: an id under the plugin's name
 * (`<plugin>#<name>`), a definition hash that starts its history over
 * when what it measures changes, its milliseconds and, if any, the cores
 * it kept busy.
 */
export interface Measure {
  readonly id: string
  readonly def: string
  readonly durationMs: number
  readonly cores?: number
}

/**
 * The in-process event vocabulary. Carries LIVE `TaskNode` / `TaskOutcome`
 * refs — zero-copy, because the default terminal subscriber runs on the
 * same thread and reads those objects directly. Crossing a thread or RPC
 * needs the serializable WireEvent form (see `projectNode` / `toWireEvent`
 * below); that mapping is the boundary's job, not the producer's. A
 * plugin gets read-only views of them (orchestrator/read-only.ts).
 */
export type RunEvent =
  | { kind: 'run:start'; info: RunStartInfo }
  | { kind: 'task:start'; node: TaskNode }
  | { kind: 'task:stdout'; node: TaskNode; chunk: string }
  | { kind: 'task:stderr'; node: TaskNode; chunk: string }
  | { kind: 'task:complete'; node: TaskNode; outcome: TaskOutcome }
  /** A plugin's measure (`PluginSetupContext.measure`): kept in history as a task's timing. */
  | { kind: 'task:measure'; measure: Measure }
  | { kind: 'run:status'; line: string }
  /** A warning, which the terminal prints on stderr. */
  | { kind: 'run:status'; line: string; warn: true }
  | { kind: 'step:start'; id: string }
  | { kind: 'step:end'; id: string; durationMs: number; ok: boolean }
  | { kind: 'run:end' }
  | { kind: 'run:stop' }
  | { kind: 'run:done' }

export type RunEventSubscriber = (event: RunEvent) => void

export interface EventBus {
  emit(event: RunEvent): void
  /** Register a subscriber; returns a disposer that removes it. */
  subscribe(subscriber: RunEventSubscriber): () => void
}

const replayOf = new WeakMap<RunEventSubscriber, (node: TaskNode) => boolean>()
const heardOn = new WeakMap<EventBus, (node: TaskNode) => boolean>()

/** Name the tasks whose hit's replayed output `subscriber` uses; one with none named uses every task's. */
export function hearsReplay(
  subscriber: RunEventSubscriber,
  uses: (node: TaskNode) => boolean,
): RunEventSubscriber {
  replayOf.set(subscriber, uses)
  return subscriber
}

/**
 * Whether anything on `bus` uses a passing hit's replayed output. Read,
 * masked and spooled for a view that drops it, 1,000 hits' logs took half of
 * an up-to-date run.
 */
export function replayHeard(bus: EventBus, node: TaskNode): boolean {
  return heardOn.get(bus)?.(node) ?? true
}

export function createEventBus(): EventBus {
  // Replaced, never mutated: an emit walks the list it started with, so a
  // subscriber that unsubscribes itself (an embedder's `off()` on `run:end`) no
  // longer shifts the next one past the event — the terminal renderer after it
  // missed `run:end`. A subscriber added during an emit hears the next event,
  // not this one.
  let subscribers: readonly RunEventSubscriber[] = []
  const bus: EventBus = {
    emit(event) {
      // Synchronous and in subscription order: the terminal renderer
      // needs a stdout chunk before the task's completion block. A
      // throwing subscriber never breaks the run.
      for (const subscriber of subscribers) {
        try {
          // A subscriber typed `void` may still be async: its rejection is
          // isolated as its throw is.
          const ret: unknown = subscriber(event)
          if (ret instanceof Promise) ret.catch(() => {})
        } catch {}
      }
    },
    subscribe(subscriber) {
      subscribers = [...subscribers, subscriber]
      return () => {
        const i = subscribers.indexOf(subscriber)
        if (i >= 0) subscribers = subscribers.toSpliced(i, 1)
      }
    },
  }
  heardOn.set(bus, (node) => subscribers.some((s) => replayOf.get(s)?.(node) ?? true))
  return bus
}

/**
 * A `Logger`-shaped facade that turns every call into a RunEvent. The
 * orchestrator holds one of these as its `log`, so every existing
 * `log.X(...)` call site emits through the bus unchanged — the concrete
 * renderer subscribes via `terminalSubscriber`.
 */
export function busLogger(bus: EventBus): Logger {
  // run() reaches runEnd on its success path, in its finally and from a
  // signal; a plugin's onRunEnd hears the first only.
  let ended = false
  let stopped = false
  let done = false
  // A status line carries plugin warnings, and a remote layer's warning quotes
  // the server's reply, which may echo what it was sent. Built again once a
  // plugin's keychain answered: its token is in no env.
  let secrets: SecretMask | null = null
  let built = -1
  const masked = (line: string): string => {
    if (built !== heldSecrets()) {
      built = heldSecrets()
      secrets = secretMask([process.env])
    }
    return secrets?.mask(line) ?? line
  }
  return {
    status: (line) => bus.emit({ kind: 'run:status', line: masked(line) }),
    warn: (line) => bus.emit({ kind: 'run:status', line: masked(line), warn: true }),
    taskStdout: (node, chunk) => bus.emit({ kind: 'task:stdout', node, chunk }),
    taskStderr: (node, chunk) => bus.emit({ kind: 'task:stderr', node, chunk }),
    taskComplete: (node, outcome) => bus.emit({ kind: 'task:complete', node, outcome }),
    runStart: (info) => bus.emit({ kind: 'run:start', info }),
    taskStart: (node) => bus.emit({ kind: 'task:start', node }),
    runEnd: () => {
      if (ended) return
      ended = true
      bus.emit({ kind: 'run:end' })
    },
    stepStart: (id) => bus.emit({ kind: 'step:start', id }),
    stepEnd: (id, info) => bus.emit({ kind: 'step:end', id, ...info }),
    runStop: () => {
      if (stopped) return
      stopped = true
      bus.emit({ kind: 'run:stop' })
    },
    runDone: () => {
      if (done) return
      done = true
      bus.emit({ kind: 'run:done' })
    },
  }
}

/**
 * Translate events back into `Logger` calls on a concrete renderer (the
 * default terminal logger, or a custom embedder logger). This IS the
 * in-process terminal surface: synchronous, full-fidelity, always-on.
 * Output is byte-identical to calling the renderer directly because the
 * bus fan-out is synchronous and order-preserving.
 */
export function terminalSubscriber(sink: Logger): RunEventSubscriber {
  return (event) => {
    switch (event.kind) {
      case 'run:start':
        sink.runStart?.(event.info)
        return
      case 'task:start':
        sink.taskStart?.(event.node)
        return
      case 'task:stdout':
        sink.taskStdout(event.node, event.chunk)
        return
      case 'task:stderr':
        sink.taskStderr(event.node, event.chunk)
        return
      case 'task:complete':
        sink.taskComplete(event.node, event.outcome)
        return
      case 'run:status':
        if ('warn' in event && sink.warn !== undefined) sink.warn(event.line)
        else sink.status(event.line)
        return
      case 'step:start':
        sink.stepStart?.(event.id)
        return
      case 'step:end':
        sink.stepEnd?.(event.id, { durationMs: event.durationMs, ok: event.ok })
        return
      case 'run:end':
        sink.runEnd?.()
        return
      case 'run:stop':
        sink.runStop?.()
        return
      case 'run:done':
        sink.runDone?.()
        return
    }
  }
}

/**
 * A bus subscriber that hands each event's `WireEvent` to `send`, for
 * whatever an embedder builds on it (core ships no consumer). Group tasks
 * are dropped: no command. `send` must be fire-and-forget.
 */
export function wireForwarder(send: (event: WireEvent) => void): RunEventSubscriber {
  const started = new Set<string>()
  return (event) => {
    if (event.kind === 'task:start' || event.kind === 'task:complete') {
      if (isGroupTask(event.node)) return
      // A skipped task never starts, and a consumer resolves a completion's
      // node from its start: the start is sent here, from the live node.
      if (event.kind === 'task:complete' && !started.has(event.node.id))
        send({ kind: 'task:start', task: projectNode(event.node) })
      started.add(event.node.id)
    }
    send(toWireEvent(event))
  }
}

// The wire form: ids instead of the node graph a `TaskOutcome` drags along,
// decimal strings instead of the bigints JSON.stringify throws on.

/** Display projection of a TaskNode — exactly the fields renderers read. */
export interface TaskView {
  id: string
  project: string
  task: string
  isGroup: boolean
  requested: boolean
  surfaced: boolean
  persistent: boolean
  command?: string
}

/** Serializable projection of a TaskOutcome (no node ref, ns as strings). */
export interface OutcomeView {
  taskId: string
  status: TaskOutcome['status']
  exitCode: number
  durationMs: number
  /**
   * Group node (no `exec`) — organizational, not work. `TaskView` carries
   * this too, but a consumer that only holds outcomes has no node to ask,
   * and counting groups as executed tasks drifts from the terminal.
   */
  isGroup?: boolean
  /** Executed without `cache: true`: never consulted the cache, not a miss. */
  noCache?: boolean
  /** A failed hit whose restore threw (see `TaskOutcome`): neither a miss nor a hit. */
  restoreFailed?: true
  /** Cache hits only: the exec time the entry was stored with — the work
   *  this hit skipped, as opposed to `durationMs`, the restore it cost. */
  storedDurationMs?: number
  /** Cache hits only: what the producing execution used (see `TaskOutcome`). */
  storedCpuMs?: number
  storedPeakRssBytes?: number
  hash?: string
  cpuMs?: number
  peakRssBytes?: number
  /** A failure vx's own `timeout` killed (see `TaskOutcome`). */
  timedOut?: true
  /** A persistent task that never became ready, and why (see `TaskOutcome`). */
  notReady?: 'timeout' | 'exited' | 'spawn'
  /** The input that changed while the command ran (see `TaskOutcome`). */
  inputMoved?: string
  /** The output globs an exit 0 left matching nothing (see `TaskOutcome`). */
  outputsMissing?: readonly string[]
  /** The command exited 0 and the sandbox's refusals alone failed it (see `TaskOutcome`). */
  sandboxFailed?: true
  /** The executor plugin threw: `exitCode` is vx's 1. */
  executorFailed?: true
  /** A failure its `exec.allowFailures` allows: it fails no run (see `TaskOutcome`). */
  allowed?: true
  /** A skipped task: the failed (or aborted) task at the root of the block
   *  (see `TaskOutcome`); absent for fail-fast's skip, which nothing blocked. */
  blockedBy?: string
  /** A skipped task whose `exec.platforms` leave out this machine (see `TaskOutcome`). */
  otherPlatform?: { readonly needs: readonly string[]; readonly host: string }
  /** How long an `admit` policy held the task with a worker free (see `TaskOutcome`). */
  admissionHeldMs?: number
  /** How long the task waited ready for a worker (see `TaskOutcome`). */
  queuedMs?: number
  /** How many files a cacheable task's key read when it ran (see `TaskOutcome`). */
  inputFiles?: number
  /** What a missed task's key changed since its last saved entry (see `TaskOutcome`). */
  inputChanges?: InputChanges
  /** The artifact's compressed size, a hit's or a measured save's (see `TaskOutcome`). */
  artifactBytes?: number
  /** A remote hit's download and ingest (see `TaskOutcome`). */
  fetchMs?: number
  /** A measured save's own time (see `TaskOutcome`). */
  saveMs?: number
  restored?: boolean
  sandboxViolations?: number
  sandboxViolationLines?: string[]
  /** bigint hrtime ns encoded as a decimal string (JSON/RPC-safe). */
  wallclockStartNs?: string
  wallclockEndNs?: string
}

/**
 * The one outcome vocabulary every renderer prints — the framed block
 * header and footer, the focused one-liner, the hash-only audit line,
 * the verbose summary table: `success` / `restored-local` /
 * `restored-remote` / `up-to-date` / `failed` / `skipped`. A hit that
 * materialized nothing is up-to-date; a remote hit always restored
 * (`hitOutcome`), so it is never up to date.
 */
export function outcomeWord(
  o: TaskOutcome | Pick<OutcomeView, 'taskId' | 'status' | 'restored'>,
): string {
  const restored = 'taskId' in o ? o.restored : o.cache?.restored
  switch (o.status) {
    case 'cache-hit':
      return restored === false ? 'up-to-date' : 'restored-local'
    case 'cache-hit-remote':
      return restored === false ? 'up-to-date' : 'restored-remote'
    default:
      return isStarting(o) ? 'starting' : o.status
  }
}

/**
 * `outcomeWord` with the exit code a failure carries: `failed (exit 9)`.
 * A hit whose restore failed ran nothing, so it has no exit to name, nor
 * does a task whose key could not be derived (`isKeyFailed`) or whose
 * output clean or save vx refused (`outputsFailedOf`): the step reads. Nor
 * does one whose executor plugin threw.
 */
export function outcomeLabel(
  o:
    | TaskOutcome
    | Pick<
        OutcomeView,
        | 'taskId'
        | 'status'
        | 'restored'
        | 'restoreFailed'
        | 'exitCode'
        | 'timedOut'
        | 'sandboxViolations'
        | 'notReady'
        | 'inputMoved'
        | 'outputsMissing'
        | 'sandboxFailed'
        | 'executorFailed'
        | 'allowed'
        | 'blockedBy'
        | 'otherPlatform'
      >,
): string {
  if (o.status === 'failed' && o.restoreFailed === true) return 'failed (cache restore failed)'
  if (o.status === 'failed' && isKeyFailed(o)) return 'failed (cache key not derived)'
  if (o.status === 'failed' && o.executorFailed === true) return 'failed (executor failed)'
  const step = o.status === 'failed' ? outputsFailedOf(o) : undefined
  if (step !== undefined)
    return step === 'save' ? 'failed (cache save failed)' : 'failed (output clean failed)'
  if (o.status === 'failed') {
    const violations = 'taskId' in o ? o.sandboxViolations : o.sandbox?.violations
    if (o.outputsMissing !== undefined) return missingOutputsLabel(o.outputsMissing, violations)
    // The shell's exit 0 failed on the refusals alone: `exit 1` names
    // nothing the command did.
    if (failedOnRefusals(o) && violations !== undefined && violations > 0)
      return `failed (exited 0, ${violations} sandbox violation${violations === 1 ? '' : 's'})`
    const label = failedLabel(o.exitCode, o.timedOut, violations, o.notReady, o.inputMoved)
    return o.allowed === true ? `${label.slice(0, -1)}, allowed)` : label
  }
  if (o.status === 'skipped') return skippedLabel(o)
  return outcomeWord(o)
}

/**
 * Why a task was skipped, one copy for every surface: `needs darwin-arm64,
 * this is linux-x64` (its `exec.platforms`), `blocked by lib#build` (the
 * task at the root of the block), or '' for fail-fast's skip — the run stopped,
 * nothing blocked it, and a label claiming an upstream failure would lie.
 */
export function skippedReason(o: SkipView = {}): string {
  if (o.otherPlatform !== undefined)
    return `needs ${o.otherPlatform.needs.join(' or ')}, this is ${o.otherPlatform.host}`
  return o.blockedBy === undefined ? '' : `blocked by ${o.blockedBy}`
}

type SkipView = Pick<OutcomeView, 'blockedBy' | 'otherPlatform'>

/** `skipped (blocked by lib#build)`, or a bare `skipped` for fail-fast's. */
function skippedLabel(o: SkipView): string {
  const why = skippedReason(o)
  return why === '' ? 'skipped' : `skipped (${why})`
}

/**
 * A command that exited 0 but left a declared output matching nothing: its
 * exit 1 is vx's, so the globs are the reason, not `exit 1`.
 */
function missingOutputsLabel(globs: readonly string[], sandboxViolations?: number): string {
  const violations =
    sandboxViolations === undefined || sandboxViolations === 0
      ? ''
      : `, ${sandboxViolations} sandbox violation${sandboxViolations === 1 ? '' : 's'}`
  return `failed (${missingOutputsReason(globs)}${violations})`
}

/** Why a task whose exit 0 wrote none of `globs` failed, as its row and `vx last` say it. */
export function missingOutputsReason(globs: readonly string[]): string {
  return `exited 0, no file matched ${globs.join(', ')}`
}

/**
 * A failure's label, one copy for every surface (the frame's footer, the
 * status line, the run report, the Actions annotation): the exit code, and
 * above 128 the signal it stands for — `failed (exit 137, 128 + SIGKILL)` —
 * or, for vx's own timeout, `failed (timed out, exit 143)`, or a persistent
 * task that never became ready, `failed (never ready: timed out, exit 1)`,
 * or an input changed under `inputStability.severity: 'error'`,
 * `failed (src/a.ts changed during the run, exit 1)`; a
 * sandboxed task's violations are counted after: `failed (exit 1, 2 sandbox
 * violations)`.
 */
export function failedLabel(
  exitCode: number,
  timedOut?: true,
  sandboxViolations?: number,
  notReady?: 'timeout' | 'exited' | 'spawn',
  inputMoved?: string,
): string {
  // A sandboxed task that touched what it never declared fails on that
  // alone (its exit is forced to 1 when it was 0): the count is the reason.
  const violations =
    sandboxViolations === undefined || sandboxViolations === 0
      ? ''
      : `, ${sandboxViolations} sandbox violation${sandboxViolations === 1 ? '' : 's'}`
  // A persistent task that never became ready: the reason reads first; its
  // exit is the child's own when it exited, else vx's 1.
  if (notReady !== undefined) {
    const why =
      notReady === 'timeout' ? 'timed out' : notReady === 'exited' ? 'exited' : 'spawn failed'
    return `failed (never ready: ${why}, exit ${exitCode}${violations})`
  }
  // `inputStability.severity: 'error'` forced the 1: the input is the reason.
  if (inputMoved !== undefined)
    return `failed (${inputMoved === '' ? 'an input' : inputMoved} changed during the run, exit ${exitCode}${violations})`
  // A timeout's 143 is vx's own SIGTERM: the reason, not the signal, reads.
  if (timedOut === true) return `failed (timed out, exit ${exitCode}${violations})`
  const signal = exitSignal(exitCode)
  return `failed (exit ${exitCode}${signal === undefined ? '' : `, 128 + ${signal}`}${violations})`
}

export function projectNode(node: TaskNode): TaskView {
  const view: TaskView = {
    id: node.id,
    project: node.projectName,
    task: node.taskName,
    isGroup: isGroupTask(node),
    requested: node.requested,
    surfaced: node.surfaced === true,
    persistent: node.config.exec?.persistent !== undefined,
  }
  if (node.config.exec?.command !== undefined)
    view.command = maskedCommand(node.config.exec.command, node.config.exec.env)
  return view
}

export function projectOutcome(outcome: TaskOutcome): OutcomeView {
  const view: OutcomeView = {
    taskId: outcome.node.id,
    status: outcome.status,
    exitCode: exitCodeOf(outcome),
    durationMs: outcome.durationMs,
  }
  if (isGroupTask(outcome.node)) view.isGroup = true
  else if (ranNoCache(outcome)) view.noCache = true
  if (outcome.restoreFailed === true) view.restoreFailed = true
  const step = outputsFailedOf(outcome)
  if (step !== undefined) markOutputsFailed(view, step)
  if (outcome.cache?.stored?.durationMs !== undefined)
    view.storedDurationMs = outcome.cache?.stored?.durationMs
  if (outcome.cache?.stored?.cpuMs !== undefined) view.storedCpuMs = outcome.cache.stored.cpuMs
  if (outcome.cache?.stored?.peakRssBytes !== undefined)
    view.storedPeakRssBytes = outcome.cache?.stored?.peakRssBytes
  if (outcome.hash !== undefined) view.hash = outcome.hash
  if (outcome.usage?.cpuMs !== undefined) view.cpuMs = outcome.usage.cpuMs
  if (outcome.usage?.peakRssBytes !== undefined) view.peakRssBytes = outcome.usage.peakRssBytes
  if (outcome.timing?.admissionHeldMs !== undefined)
    view.admissionHeldMs = outcome.timing?.admissionHeldMs
  if (outcome.timing?.queuedMs !== undefined) view.queuedMs = outcome.timing.queuedMs
  if (outcome.cache?.inputFiles !== undefined) view.inputFiles = outcome.cache.inputFiles
  if (outcome.cache?.inputChanges !== undefined) view.inputChanges = outcome.cache.inputChanges
  if (outcome.cache?.artifactBytes !== undefined) view.artifactBytes = outcome.cache.artifactBytes
  if (outcome.timing?.fetchMs !== undefined) view.fetchMs = outcome.timing.fetchMs
  if (outcome.timing?.saveMs !== undefined) view.saveMs = outcome.timing.saveMs
  if (outcome.timedOut === true) view.timedOut = true
  if (outcome.notReady !== undefined) view.notReady = outcome.notReady
  if (outcome.inputMoved !== undefined) view.inputMoved = outcome.inputMoved
  if (outcome.outputsMissing !== undefined) view.outputsMissing = outcome.outputsMissing
  if (outcome.sandboxFailed === true) view.sandboxFailed = true
  if (outcome.executorFailed === true) view.executorFailed = true
  if (outcome.allowed === true) view.allowed = true
  if (outcome.blockedBy !== undefined) view.blockedBy = outcome.blockedBy
  if (outcome.otherPlatform !== undefined) view.otherPlatform = outcome.otherPlatform
  if (outcome.cache?.restored !== undefined) view.restored = outcome.cache.restored
  if (outcome.sandbox?.violations !== undefined)
    view.sandboxViolations = outcome.sandbox?.violations
  if (outcome.sandbox?.lines !== undefined) view.sandboxViolationLines = outcome.sandbox.lines
  if (outcome.timing?.startNs !== undefined)
    view.wallclockStartNs = outcome.timing?.startNs.toString()
  if (outcome.timing?.endNs !== undefined) view.wallclockEndNs = outcome.timing.endNs.toString()
  return view
}

/**
 * The serializable form of a RunEvent — JSON / structured-clone safe, the
 * wire contract a non-local consumer (an embedder's client) reads.
 * `task:start` carries the full `TaskView` so a consumer can rebuild a
 * node-shaped object incrementally (no upfront table needed); later
 * task events reference the id, which the consumer already holds.
 */
export type WireEvent =
  | { kind: 'run:start'; info: Omit<RunStartInfo, 'context'> }
  | { kind: 'task:start'; task: TaskView }
  | { kind: 'task:stdout'; taskId: string; chunk: string }
  | { kind: 'task:stderr'; taskId: string; chunk: string }
  | { kind: 'task:complete'; outcome: OutcomeView }
  | { kind: 'task:measure'; measure: Measure }
  | { kind: 'run:status'; line: string }
  /** A warning, which the terminal prints on stderr. */
  | { kind: 'run:status'; line: string; warn: true }
  | { kind: 'step:start'; id: string }
  | { kind: 'step:end'; id: string; durationMs: number; ok: boolean }
  | { kind: 'run:end' }
  | { kind: 'run:stop' }
  | { kind: 'run:done' }

/** Map an in-process event to its serializable wire form. */
export function toWireEvent(event: RunEvent): WireEvent {
  switch (event.kind) {
    case 'run:start': {
      // `context` is the footer's live state (functions, maps), not data.
      const { context: _, ...info } = event.info
      return { kind: 'run:start', info }
    }
    case 'task:start':
      return { kind: 'task:start', task: projectNode(event.node) }
    case 'task:stdout':
      return { kind: 'task:stdout', taskId: event.node.id, chunk: event.chunk }
    case 'task:stderr':
      return { kind: 'task:stderr', taskId: event.node.id, chunk: event.chunk }
    case 'task:complete':
      return { kind: 'task:complete', outcome: projectOutcome(event.outcome) }
    case 'run:status':
      return 'warn' in event
        ? { kind: 'run:status', line: event.line, warn: true }
        : { kind: 'run:status', line: event.line }
    case 'task:measure':
    case 'step:start':
    case 'step:end':
    case 'run:end':
    case 'run:stop':
    case 'run:done':
      return event
  }
}
