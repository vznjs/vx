// End-to-end wiring: discover, load configs, build the graph, run with caching.
// Each step is a sibling file.

import type { InputStability, ProjectConfig } from '../config.js'
import {
  type ProjectEntry,
  EMPTY_LOCK,
  readLockfile,
  inputStabilityEnv,
  LOCK_INVALID,
  lockEntryBroken,
  startDeferredBuilds,
} from '../workspace/index.js'
import { realpathSync } from 'node:fs'
import path from 'node:path'
import { fsClockNow, runClockDir } from '../memo/index.js'
import {
  indexDb,
  Cache,
  LayeredCache,
  type CachePolicy,
  cachesNothing,
  deferRemovals,
  formatCachePolicy,
  holdCacheDir,
  networkConcurrency,
  movedProbes,
  readLinksOnce,
  stopRuntimeProbes,
  sweepStaging,
  type TaskInputComponent,
  workspaceReadsAt,
} from '../cache/index.js'
import {
  runHistory,
  keepRunNotes,
  createMissExplainer,
  detectFlaky,
  type FlakyCandidate,
  keepKeyRows,
  keyRowsKept,
  keyRowsOf,
  knownFlaky,
  LocalHistoryProvider,
} from '../history/index.js'
import { VERSION } from '../version.js'
import {
  hostPlatform,
  primeSpares,
  signalExitCode,
  VX_RUN_TASK_ENV,
  outerRunEnded,
  VX_RUN_WORKSPACE_ENV,
  type DistributionGraph,
  type MachineReport,
  type TaskExecutor,
  type WorkerAdvice,
} from '../exec/index.js'
import { resetSandbox } from '../sandbox/index.js'
import { DeferredOutputs } from './deferred-outputs.js'
import { encodeOutputLog } from './output-log.js'
import { keepKeyRowsOf, setRunProbes, workspaceCleanOf } from './task-hash.js'
import { markSecretRows, sayUnmatchedInputs } from './miss-inputs.js'
import { resolveDownloadModes } from './download-policy.js'
import { lateKeys, trailable, TrailingOutputs } from './trailing-outputs.js'
import {
  deadServerBehind,
  declaredTask,
  foldedDeps,
  isGroupTask,
  observesKey,
  keyedDeps,
  markSurfacedDeps,
  runGraph,
  taskDefinitions,
  type AbortedOutcome,
  type SucceededOutcome,
  type TaskNode,
  type TaskOutcome,
  RestoreDemoted,
  isDefaultBuild,
  isPassStatus,
} from '../graph/index.js'
import { graphCounts } from './graph-memo.js'
import {
  mark,
  stageTimes,
  wallNow,
  MAX_TIMEOUT_MS,
  timingLines,
  ulid,
  isLiteralPattern,
  listed,
  nearest,
  UserError,
  machineParallelism,
  secretMask,
  isFsRefusal,
  isOutOfFds,
  isUserError,
  ProcessSecrets,
  SecretBroker,
  thrownMessage,
  owedIfStranded,
  relPosix,
  rootedGlob,
  ignoredUnder,
  mayWriteIn,
} from '../util/index.js'
import * as ui from '../ui/index.js'

/** The stage table `VX_DEBUG_TIMING=1` asks for, on stderr. */
function printTimings(): void {
  const lines = timingLines()
  if (lines !== undefined) ui.print('err', ui.trace(lines))
}
import { detectColors, type ColorSupport } from '../ui/index.js'
import {
  keyedProjects,
  keyHolders,
  nestedDirsOf,
  readableDeps,
  unkeyedIgnoredOf,
} from './keyed-projects.js'
import {
  commandWriteReach,
  type OutputOwner,
  prepareSandbox,
  standAtRoot,
} from '../sandbox/index.js'
import {
  recordOutputDirSnapshots,
  snapshotWhileRunning,
  type OutputDirSnapshot,
  type SaveFacts,
  withSaveFacts,
} from './miss-save.js'
import { type PreparedKey, prepareKey } from './cached-task.js'
import { followNames, followRenames, listNotes, settleAlone } from './added-notes.js'
import { adderOf } from './hit-restore.js'
import { admitTasks, taintTracker } from './admission.js'
import {
  restoreAgain,
  settleProbedHit,
  unkeyedGroupOutcome,
  type ExecuteArgs,
  type RunContext,
} from './execute-task.js'
import { DependencyClosure } from './dependency-closure.js'
import { executeArgsOf } from './execute-args.js'
import { excludedTaint } from './excluded-keys.js'
import { dependedOn, keyUpstream, laterWritersOf, tasksUnder } from './upstream.js'
import { createLiveUsage } from './live-usage.js'
import {
  busLogger,
  createEventBus,
  createForecast,
  defaultLogger,
  type DefaultLogger,
  type EventBus,
  formatOutcomeTable,
  hearsReplay,
  replayHeard,
  formatPersistentList,
  formatRunSummary,
  type Logger,
  type Measure,
  neverStarted,
  plainOutput,
  terminalOutput,
  resolveOutputView,
  type RunEvent,
  terminalSubscriber,
  warnOf,
} from '../report/index.js'
import { installPlugins, PluginSetupError, type RunReport } from './plugin.js'
import { frozenReport, keepsFailures, RunKeeper } from './run-report.js'
import {
  buildAdmission,
  executorDemand,
  executorFailedOn,
  type ExecutorFailure,
  executorLabel,
  resolveExecutors,
  teardownPlugins,
} from './plugin-host.js'
import { createSteps } from './steps.js'
import { liveSocketOf, serveLive } from './run-live.js'
import { subscribeTelemetry, type TelemetryHandle } from './telemetry-host.js'
import { claimOutput, guardedOutput } from './output-host.js'
import { assembleRunSummary, type RunContextRecord } from './telemetry.js'
import { plan, type PlanArgs, type RunPlan } from './plan.js'
import type { AffectedReason } from './affected-tasks.js'
import {
  namesRemote,
  openRemotes,
  outputWallsOf,
  prepareRunLocked,
  type PreparedRun,
} from './prepare.js'
import { acquireRunLock, runLockPath, type RunLockRelease } from './run-lock.js'
import {
  exitOfSignal,
  type HeldSignals,
  holdSignals,
  terminateChildren,
  unlessStopped,
} from './signals.js'
import { CYCLE_KEEP_STARTING, endsCycle, runStop, stoppedUploadsMs } from './run-stop.js'
import {
  hasPooledExecutor,
  placeTasks,
  planExecutorOf,
  platformVerdict,
  poolOfPlacement,
  terminalHolders,
  locallyPlaced,
} from './placement.js'
import {
  telemetryRunContext,
  captureGitContext,
  captureHostContext,
  detectCi,
} from './run-context.js'
import { startRemotePrefetch } from './remote-prefetch.js'
import { type UpfrontKeys, upfrontKeys } from './upfront-keys.js'
import {
  aboveUnheld,
  restoreTierExclusions,
  startLocalShortCircuit,
  type ShortCircuit,
} from './local-shortcircuit.js'
import { SaveSettler, settleUnswept } from './settle-unswept.js'
import { deriveStableKeys, probesAfterWrites } from './stable-keys.js'
import { askRemote, serversToHold } from './held-servers.js'
import { lateHits, type LateServers, lateServers } from './late-servers.js'

import { writeRunFailures } from './run-failures.js'
import {
  assembleRunRecords,
  foldOutcomes,
  LiveRows,
  recordLateRemoteErrors,
  type RunRecordContext,
} from './run-records.js'
import {
  hasEnded,
  asksForServer,
  disposeServers,
  failServer,
  askedBefore,
  forgetServer,
  holdServers,
  keyedServers,
  livedOf,
  onServerExit,
  sessionEnd,
  serverRelease,
  stopServer,
  takeExitNotes,
  takeHeldServers,
  starting,
} from './persistent.js'
import { decodeOutputLog } from './output-log.js'
import { awaitStarted, serverKey } from './persistent-task.js'
import { noteUnsavedPass } from './watch-kept.js'
import {
  type GraphHistory,
  isDistributionGraph,
  runMachines,
  writeRunGraph,
  writeRunProfile,
} from './run-artifacts.js'
import { createSaveLane } from './save-lane.js'
import { commandWindows } from './command-windows.js'
import type {
  CoreRunOptions,
  HeldPersistent,
  RunOptions,
  RunSummary,
  ServerOut,
} from './options.js'
import { withRunSettings } from './run-settings.js'
import { KeyedTasks } from './upstream-inputs.js'
import { backdateOutputs } from './input-recheck.js'
import { clearKeptNotes } from './kept-notes.js'
import { taskPolicy } from './task-policy.js'
import { markAllowed } from './allowed-failure.js'
import { cacheFacts, taskArtifacts } from './task-artifacts.js'
import { resolveSetting } from '../settings.js'

// Per run, never shared: a `vx watch` process runs many, and a shared map
// is one `preProbed.set` away from leaking a hit across cycles.
const emptyShortCircuit = (): ShortCircuit => ({
  preProbed: new Map(),
  restoreTier: new Set(),
  uncachedKeys: new Map(),
  groupKeys: new Map(),
  remoteAsk: new Map(),
})

/**
 * The policy that governs the run: the remote axes are inert without a remote
 * layer. Normalised here, the one place `run()` and `planRun()` read it, so
 * `--dry` describes the run you get (a raw `local:,remote:rw` was labelled
 * "would exec" in a run with caching off).
 */
function effectiveCachePolicy(requested: CachePolicy, hasRemoteLayer: boolean): CachePolicy {
  return hasRemoteLayer ? requested : { ...requested, remoteRead: false, remoteWrite: false }
}

/**
 * Gates for the local short-circuit, correctness only: the policy reads
 * locally, and there is a task. A remote does not close it: the local store
 * sits in front, so a local hit still runs ahead of its deps while remote GETs
 * prefetch in the background (else a local hit waited 18 s on a dep it never
 * read). A flat graph gains too: one batched `getMany` beats a `cache.get` per
 * task (1,000 tasks: 249 to 237 ms).
 */
export function shouldShortCircuit(nodes: Map<string, TaskNode>, policy: CachePolicy): boolean {
  if (!policy.localRead) return false
  return nodes.size > 0
}

/**
 * The run's secrets: vx's environment plus every selected task's `define` and
 * `exec.env.secret`. With the environment's alone, a secret only a config named
 * reached the stored line `vx last` prints.
 */
function invocationMask(nodes: Iterable<TaskNode>): (command: string) => string {
  const sources: Array<Readonly<Record<string, string>>> = [process.env as Record<string, string>]
  const named = new Set<string>()
  for (const n of nodes) {
    const env = n.config.exec?.env
    if (env?.define !== undefined) sources.push(env.define)
    for (const name of env?.secret ?? []) named.add(name)
  }
  const mask = secretMask(sources, [...named])
  return (command) => mask?.mask(command) ?? command
}

/**
 * The command line handed to telemetry sinks, with what follows `--` counted,
 * not quoted: those are the task's arguments, often a token. Local history
 * keeps the whole line.
 */
export function invocationCommand(line: readonly string[] | string): string {
  // A line is shell-quoted (the CLI's): its words as written, so `'a b'`
  // counts one argument, not the two a split at blanks made.
  const argv =
    typeof line === 'string'
      ? (line.match(/(?:[^\s'"\\]|\\.|'[^']*'|"(?:[^"\\]|\\.)*")+/g) ?? [])
      : line
  const sep = argv.indexOf('--')
  if (sep === -1) return argv.join(' ')
  const rest = argv.length - sep - 1
  return [...argv.slice(0, sep), '--', `<${rest} argument${rest === 1 ? '' : 's'}>`].join(' ')
}

/**
 * The bounds the CLI and workspace config already hold, enforced at the façade:
 * a `concurrency` of 0 or NaN left no slot and the run waited forever; a NaN
 * `retries` retried without end; a `timeout` of 0, NaN or out of range killed
 * every task. A wrong-typed `failFast` silently lost fail-fast; wrong-typed
 * `excludeDependencies`, `projects` or `signal` failed inside the run.
 */
function refuseRunOptions(options: CoreRunOptions): void {
  const refuse = (name: string, value: unknown, rule: string): never => {
    const shown =
      typeof value === 'string'
        ? JSON.stringify(value)
        : typeof value === 'number'
          ? String(value)
          : value === null
            ? 'null'
            : Array.isArray(value)
              ? 'an array'
              : typeof value === 'object'
                ? 'an object'
                : `a ${typeof value}`
    throw new UserError(`RunOptions.${name} is ${shown}: it must be ${rule}`)
  }
  const names = (v: unknown): boolean => Array.isArray(v) && v.every((s) => typeof s === 'string')
  if (!names(options.tasks)) refuse('tasks', options.tasks, 'an array of task names')
  // No task named read "No projects declare task(s):.".
  if (options.tasks.length === 0 || options.tasks.includes(''))
    throw new UserError(`RunOptions.tasks names no task: give at least one task name`)
  if (options.projects !== undefined && !names(options.projects))
    refuse('projects', options.projects, 'an array of project names')
  if (options.forwardArgs !== undefined && !names(options.forwardArgs))
    refuse('forwardArgs', options.forwardArgs, 'an array of strings')
  const oneOf = (name: string, value: unknown, words: readonly string[]): void => {
    if (value !== undefined && !words.includes(value as string))
      refuse(name, value, `one of ${words.map((w) => `'${w}'`).join(', ')}`)
  }
  oneOf('outputLogs', options.outputLogs, ['full', 'errors-only', 'none', 'hash-only'])
  oneOf('download', options.download, ['all', 'toplevel', 'none'])
  oneOf('flow', options.flow, ['focused', 'broad'])
  oneOf('schedule', options.schedule, [
    'most-work',
    'critical-path',
    'direct-dependents',
    'ready-order',
  ])
  const exclude = options.excludeDependencies
  if (exclude !== undefined && exclude !== 'all' && !names(exclude))
    refuse('excludeDependencies', exclude, "'all' or an array of task names")
  if (options.failFast !== undefined && typeof options.failFast !== 'boolean')
    refuse('failFast', options.failFast, 'true or false')
  if (options.allowFailures !== undefined && typeof options.allowFailures !== 'boolean')
    refuse('allowFailures', options.allowFailures, 'true or false')
  if (options.signal !== undefined && !(options.signal instanceof AbortSignal))
    refuse('signal', options.signal, 'an AbortSignal')
  const { concurrency, retries, timeout } = options
  if (concurrency !== undefined && !(Number.isInteger(concurrency) && concurrency > 0))
    refuse('concurrency', concurrency, 'a positive integer')
  for (const field of ['downloadConcurrency', 'uploadConcurrency', 'restoreConcurrency'] as const) {
    const v = options[field]
    if (v !== undefined && !(Number.isInteger(v) && v > 0)) refuse(field, v, 'a positive integer')
  }
  if (retries !== undefined && !(Number.isInteger(retries) && retries >= 0))
    refuse('retries', retries, 'a non-negative integer')
  if (
    timeout !== undefined &&
    !(Number.isInteger(timeout) && timeout > 0 && timeout <= MAX_TIMEOUT_MS)
  )
    refuse('timeout', timeout, `a positive integer of ms, at most ${MAX_TIMEOUT_MS}`)
}

export async function run(options: RunOptions): Promise<RunSummary> {
  return runCore(options)
}

/** `run` as vx's CLI calls it, with its hand-off. */
export async function runCore(options: CoreRunOptions): Promise<RunSummary> {
  refuseRunOptions(options)
  // A custom logger formats its own output and asserts on plain strings, so
  // only the default logger gets colour, gated by NO_COLOR / FORCE_COLOR /
  // isTTY.
  const colors = options.log ? { enabled: false } : detectColors()
  // The renderer subscribes to the run event bus like any surface: every
  // `log.X(...)` emits a RunEvent through `busLogger`. The fan-out is
  // synchronous and order-preserving, so terminal output is unchanged. See
  // docs/design/event-stream-2026-06.md.
  const terminal =
    options.log === undefined
      ? defaultLogger(colors, resolveOutputView(options), process.stdout, {
          coalesce: true,
          ...(options.tty === true ? { tty: true } : {}),
          ...(options.forwardArgs !== undefined ? { forwardArgs: options.forwardArgs } : {}),
          ...(options.footer === false ? { footer: false } : {}),
        })
      : null
  const sink = options.log ?? terminal!
  // An injected bus outlives the run: the terminal renderer is added for this
  // run and taken off on every way out, or it reported the next run twice.
  const bus = options.bus ?? createEventBus()
  // Tasks run with colour forced (exec/env.ts); where the terminal prints
  // plain, their escapes are stripped, and where it is coloured only their
  // colours and links are kept. A custom logger gets the task's bytes as
  // written, as the cache holds them: it formats its own output.
  const render = terminalSubscriber(
    terminal === null ? sink : colors.enabled ? terminalOutput(sink) : plainOutput(sink),
  )
  if (terminal !== null) hearsReplay(render, (node) => terminal.showsReplay(node))
  let unsubscribeTerminal = bus.subscribe(render)
  // What the run warned of, no task's: the footer repeats it (`warn`).
  const warned: string[] = []
  const unsubscribeWarned = bus.subscribe(
    hearsReplay(
      (e) => {
        if (e.kind === 'run:status' && 'warn' in e) warned.push(e.line)
      },
      () => false,
    ),
  )
  const detach = (): void => {
    unsubscribeTerminal()
    unsubscribeWarned()
    // Uploads that outlive the run still say when one failed.
    if (options.handoff?.uploadsLater !== undefined)
      bus.subscribe(
        hearsReplay(
          (e) => {
            if (e.kind === 'run:status' && 'warn' in e) render(e)
          },
          () => false,
        ),
      )
    // A run refused or thrown before its tasks never reached the end that takes
    // the live region down: a slow load left `vx:load running` on screen and
    // the refusal was written over it.
    terminal?.runDone?.()
    terminal?.settle()
  }
  // A plugin's `output` renders the run from its start; core's renderer
  // stays the fallback. Only core's own renderer is replaceable: an
  // embedder's `log` is never consulted away.
  const takeOutput =
    terminal === null
      ? undefined
      : (claimed: { logger: Logger; owner: string }): void => {
          terminal.settle()
          unsubscribeTerminal()
          unsubscribeTerminal = bus.subscribe(guardedOutput(claimed, render))
        }
  let held = false
  const signals: { held?: HeldSignals } = {}
  try {
    // vx's own steps are timed only where something renders them.
    const showsSteps =
      terminal !== null ? terminal.showsSteps : options.log?.stepStart !== undefined
    const summary = await runOnBus(
      options,
      bus,
      warned,
      colors,
      terminal,
      showsSteps,
      signals,
      takeOutput,
    )
    if (summary.persistent === undefined) return summary
    // Servers handed back still running still write: the renderer stays until
    // the caller stops them, or `vx watch dev` printed none of its server's
    // log.
    held = true
    return { ...summary, persistent: detachOnStop(summary.persistent, detach) }
  } finally {
    if (!held) detach()
    // A frame paced by a slow reader is still being written: what the caller
    // prints next comes after it.
    await terminal?.drained()
    // A signal heard before the run's stop took over: the run left before
    // its tasks (a refusal, a setup that threw), its plugins torn down and
    // its lock released, and vx leaves as that signal says.
    const heard = signals.held?.takeOver()
    if (heard !== undefined) await exitOfSignal(heard)
  }
}

/**
 * The hand-back whose stop also takes the renderer off the bus. Once stopped it
 * lets go of the run, or `vx watch dev` held every cycle's run through its
 * closures.
 */
function detachOnStop(held: HeldPersistent, detach: () => void): HeldPersistent {
  let live: { stop: HeldPersistent['stop']; detach: () => void } | undefined = {
    stop: held.stop,
    detach,
  }
  return {
    ids: held.ids,
    servers: held.servers,
    stop: (signal) => {
      const run = live
      if (run === undefined) return Promise.resolve()
      live = undefined
      return run.stop(signal).finally(run.detach)
    },
  }
}

/** Thrown out of a load that waited for the run lock, to load again holding it. */
const LOADED_BEFORE_WAIT = new Error('loaded before the run lock was free')

async function runOnBus(
  options: CoreRunOptions,
  bus: EventBus,
  warned: readonly string[],
  colors: ColorSupport,
  terminal: DefaultLogger | null,
  showsSteps: boolean,
  signals: { held?: HeldSignals },
  takeOutput?: (claimed: { logger: Logger; owner: string }) => void,
): Promise<RunSummary> {
  const log = busLogger(bus)
  const steps = createSteps(log, showsSteps)
  const { step, stepSync } = steps
  const serverOut = serverOutputs(bus, log)

  // Taken before the cache opens: a run holding the store while waiting here,
  // and a `vx cache clean` holding this lock while waiting for open stores,
  // deadlocked; a clear also deleted the store under a run opening it.
  let heldLock: RunLockRelease | undefined
  /**
   * When the run began asking for its lock: its time counts a wait behind
   * another run (`time 33ms` after a 3 s wait), as the user's did.
   */
  let lockAskedAt: { ns: bigint; ms: number } | undefined
  /** What `heldLock` holds: the root and shared cache directory it was taken for. */
  let takenFor: string | undefined
  const takeRunLock = async (root: string, sharedCacheDir: string | undefined): Promise<void> => {
    const wanted = `${canonical(root)}\0${sharedCacheDir ?? ''}`
    if (heldLock !== undefined) {
      // The load after a wait, below: this run already holds its turn,
      // unless the wait moved the root or the cache directory it names.
      if (wanted === takenFor) return
      const release = heldLock
      heldLock = undefined
      await release()
    }
    // A nested run is refused below with its own reason, holding nothing.
    if (ownRunTask(root) !== undefined) return
    // Heard from here, not only from the stop below: a signal between the
    // lock and that stop killed vx with the lock held (`holdSignals`).
    if (options.handleSignals ?? true) signals.held = holdSignals()
    const held = signals.held?.signal
    const signal =
      held !== undefined && options.signal !== undefined
        ? AbortSignal.any([options.signal, held])
        : (held ?? options.signal)
    // Waiting is taking turns, a status line; only a lock vx could not take warns.
    const wait = (line: string): void => log.status(line)
    lockAskedAt = { ns: process.hrtime.bigint(), ms: wallNow() }
    const lock = await step('vx:run-lock', () =>
      acquireRunLock(root, {
        log: warnOf(log),
        wait,
        signal,
        holder: options.handoff?.watch === true ? 'watch' : 'run',
      }),
    )
    // Not taken (`waited` unset), another run may write notes meanwhile.
    const forgetNotes = lock.waited === undefined ? undefined : listNotes(root)
    const release = async (): Promise<void> => {
      forgetNotes?.()
      await lock()
    }
    heldLock = Object.assign(release, { path: lock.path })
    takenFor = wanted
    let waited = lock.waited === true
    // Another workspace's clean of a shared cache directory takes no lock of
    // this one's: it waits for this hold, and this for it. Released with the
    // run lock.
    if (sharedCacheDir !== undefined) {
      const dir = await holdCacheDir(sharedCacheDir, 'shared', wait, signal, root)
      waited ||= dir.waited === true
      heldLock = Object.assign(
        async (): Promise<void> => {
          dir()
          await release()
        },
        { path: lock.path },
      )
    }
    // A wait the signal ended holds no lock: opening the store now could
    // meet a `vx cache clean` deleting it. run() exits of the signal.
    if (held?.aborted === true) throw new Error(`stopped by ${String(held.reason)}`)
    if (waited) throw LOADED_BEFORE_WAIT
  }
  let prepared: PreparedRun
  try {
    for (;;) {
      // The sentinel is caught inside the step: a load thrown away is no failed row.
      const loaded = await step('vx:load', () =>
        prepareRunLocked(options, log, takeRunLock, true).catch((err: unknown) => {
          if (err === LOADED_BEFORE_WAIT) return undefined
          throw err
        }),
      )
      if (loaded !== undefined) {
        prepared = loaded
        break
      }
      // The load before the lock (the worktree's file list, the lock files,
      // the configs, the CLI's own discovery among them) is as old as the
      // wait: a file saved while another run held the turn was not in it,
      // and this run called its task up to date over the old output. Loaded
      // again, holding the turn; what the user selected stands.
      if (options.handoff !== undefined) {
        const { discovered: _, staged: __, ...handoff } = options.handoff
        options = { ...options, handoff }
      }
    }
  } catch (err) {
    await heldLock?.()
    throw err
  }
  terminal?.spoolIn(prepared.cacheDir)
  const releaseRunLock: RunLockRelease =
    heldLock ?? Object.assign(async () => {}, { path: runLockPath(prepared.workspaceRoot) })
  mark('plugin stages')
  // Every exit from here tears the plugins down: their capability factories ran
  // in prepareRun, and teardown releases what they opened. A plugin whose own
  // setup threw set up nothing and is left out.
  let tornDown = false
  // The uploads and the cache's close outlive this run (`handoff.uploadsLater`).
  let handedOn = false
  let handOn: ((errors?: () => void) => void) | undefined
  // A hook that never settles strands the run with no exit of its own:
  // bin.ts tears the plugins down before the process ends.
  let unowe = (): void => {}
  const teardown = async (except?: unknown, report?: RunReport): Promise<void> => {
    if (tornDown) return
    tornDown = true
    unowe()
    const plugins = prepared.plugins.filter((p) => p !== except)
    await teardownPlugins(plugins, warnOf(log), report, step)
  }
  unowe = owedIfStranded(() => teardown())
  // Plugins subscribe before the run emits (`installPlugins`, below).
  let disposePlugins: (() => void) | undefined
  // Every exit before the run's own try: the plugins off the bus and torn
  // down, then the cache and the lock, which go together.
  const leaveUnrun = async (except?: unknown): Promise<void> => {
    disposePlugins?.()
    await teardown(except)
    prepared.cache.close()
    await releaseRunLock()
  }
  // Until the run's own try below, a throw leaves through here.
  const abandoning = async <T>(step: () => T | Promise<T>): Promise<T> => {
    try {
      return await step()
    } catch (err) {
      await leaveUnrun()
      throw err
    }
  }
  // Setting variables are read before any task, so a bad value is refused here,
  // not mid-run, and never throws past the teardown and cache close.
  options = await abandoning(() => withRunSettings(options, prepared.workspaceConfig))
  setRunProbes(prepared.hashCache, options.timeout, warnOf(log))
  const inputStability: { run: InputStability; workspace?: InputStability } = await abandoning(
    () => ({
      run: inputStabilityEnv(),
      ...(prepared.workspaceConfig?.inputs?.stability !== undefined
        ? { workspace: prepared.workspaceConfig.inputs.stability }
        : {}),
    }),
  )
  // Resolved once, beside the keys that fold it (prepare.ts).
  const cleanOutputs = await abandoning(() => workspaceCleanOf(prepared.hashCache))
  const nested = nestedRunRefusal(
    prepared.workspaceRoot,
    // `vx pipeline pr` is no `vx run` to the user who typed it.
    /^vx [\w-]+/.exec(options.command ?? '')?.[0] ?? 'vx run',
  )
  if (nested !== undefined) {
    await leaveUnrun()
    throw nested
  }
  const nothing = await abandoning(() => nothingToRun(prepared, options, log))
  if (nothing !== undefined) {
    await leaveUnrun()
    return nothing
  }
  // A throwing `setup` fails fast with a UserError naming the plugin.
  let telemetry: TelemetryHandle | undefined
  // One run id per invocation, on every task, so analytics can group by run.
  const runId = ulid()
  prepared.localCache.runId = runId
  prepared.localCache.sweepsFor(prepared.workspaceRoot, lockAskedAt?.ms ?? wallNow())
  // A killed run's restore staging (`.vx/tmp/<pid>-<x>`), once per run.
  sweepStaging(prepared.workspaceRoot)
  const head = captureGitContext(prepared.workspaceRoot)
  const ciContext = detectCi(process.env)
  const keepRun =
    prepared.keepRunEntry === undefined
      ? undefined
      : {
          failures: keepsFailures(
            resolveSetting('cache.upload.failures', prepared.workspaceConfig).value,
            ciContext.ci,
          ),
        }
  const keeper =
    prepared.keepRunEntry === undefined || keepRun === undefined
      ? undefined
      : new RunKeeper({
          runId,
          workspaceRoot: prepared.workspaceRoot,
          nestedDirsByProject: outputWallsOf(prepared.nestedDirsByProject),
          keep: prepared.keepRunEntry,
          failures: keepRun.failures,
          traffic: prepared.localCache.traffic,
        })
  // Before setup and the status line: a remote's `open` may ask on the terminal.
  const secrets = new SecretBroker(
    ciContext.ci,
    warnOf(log),
    undefined,
    undefined,
    terminal === null ? undefined : () => terminal.holdStatus(),
    options.handoff?.secretAnswers,
  )
  const remotesClosed = await openRemotes(prepared.remotes, ciContext.ci, secrets)
  // Each plugin measure's last (`ctx.measure`), kept with the run's history.
  const measured = new Map<string, Measure>()
  signals.held?.arm()
  try {
    disposePlugins = await installPlugins({
      plugins: prepared.plugins,
      bus,
      workspaceRoot: prepared.workspaceRoot,
      cacheDir: prepared.cacheDir,
      warn: warnOf(log),
      cache: prepared.cacheFor,
      ci: ciContext.ci,
      branch: prepared.branch(),
      forwardsArgs: (options.forwardArgs?.length ?? 0) > 0,
      secrets,
      step,
      signal: signals.held?.signal,
      measured,
    })
  } catch (err) {
    await leaveUnrun(err instanceof PluginSetupError ? err.plugin : undefined)
    throw err
  }
  const {
    workspaceRoot,
    cacheDir,
    cache,
    nodes,
    fingerprintWatch,
    nestedDirsByProject,
    gitFilesCache,
    hashCache,
    workspaceProjectCount,
  } = prepared
  const maskInvocation = invocationMask(nodes.values())
  const concurrency = options.concurrency ?? machineParallelism()
  if (prepared.cache instanceof LayeredCache) {
    prepared.cache.places = concurrency
    prepared.cache.downloadsAtOnce = options.downloadConcurrency ?? Number.POSITIVE_INFINITY
  }
  // An earlier cycle's servers: those this graph starts again unchanged stay
  // up; the rest go now, before anything binds their ports. A stop meanwhile
  // ends the run here, having run nothing.
  const heldBefore = takeHeldServers(options.handoff?.keep?.servers, nodes, options.forwardArgs)
  // The kept servers whose key moved since they started: for good, since the
  // process may still be on its way back when the edit is undone.
  const outrun = new Set<string>()
  const keyedHeld: ReadonlySet<string> =
    options.handoff?.holdPersistent === true ? keyedServers(nodes) : new Set()
  for (const server of heldBefore.kept.values()) server.out.bus = bus
  if (heldBefore.stale.length > 0) {
    await terminateChildren(() => heldBefore.stale)
    if (options.signal?.aborted === true) {
      await leaveUnrun()
      return { ok: true, outcomes: [] }
    }
  }

  // Resolved once per run, in declaration order, the local executor last. A
  // broken factory aborts before any task; a held signal ends the wait on one
  // that never settles.
  const executors: readonly TaskExecutor[] = await abandoning(() =>
    unlessStopped(
      resolveExecutors(prepared.plugins, {
        workspaceRoot: prepared.workspaceRoot,
        cacheDir: prepared.cacheDir,
        warn: warnOf(log),
        status: (line) => log.status(line),
        concurrency,
        artifacts: taskArtifacts(prepared.cache, prepared.workspaceRoot),
        cacheFacts: () => cacheFacts(prepared.remotes, prepared.cacheRefs),
      }),
      signals.held?.signal,
    ),
  )
  // Placement, decided once per task before scheduling, so a remote-pooled task
  // is admitted against its pool, not a local slot. Groups and persistent tasks
  // stay off the map.
  const placements = await abandoning(() => placeTasks(nodes, executors))
  const holders = await abandoning(() => terminalHolders(nodes, options.tty === true))
  const holding = [...holders].find((id) => heldBefore.kept.has(id) && !keyedHeld.has(id))
  const asked =
    holding === undefined ? undefined : askedBefore.get(heldBefore.kept.get(holding)!.child)
  if (asked !== undefined) for (const id of asked.keys()) holders.delete(id)
  // A `remote: 'only'` task nobody takes succeeds without running (with no
  // remote pool the ambient state is its result), but not silently: a no-op
  // success looks like one that worked, and the usual cause (no `cache: true`,
  // so no executor can describe its inputs) is invisible in the outcome.
  if (placements.remoteOnlyNoop.size > 0) {
    const anyRemote = executors.some((e) => e.capabilities?.remote === true)
    for (const id of placements.remoteOnlyNoop) {
      const why = !anyRemote
        ? 'no remote executor is declared'
        : nodes.get(id)?.config.cache !== true
          ? 'no remote executor accepted it — the task has no `cache: true`, so there is no input set to ship'
          : 'no remote executor accepted it'
      warnOf(log)(`[vx] ${id}: exec.remote is 'only' and ${why} — nothing ran`)
    }
  }
  const platforms = platformVerdict(placements, ciContext.ci)
  if (platforms !== undefined && 'refuse' in platforms) {
    await abandoning(() => {
      throw new UserError(platforms.refuse)
    })
  }
  if (platforms !== undefined && 'warn' in platforms) warnOf(log)(platforms.warn)
  /** A task its `exec.platforms` skip here: it never starts, and nor does what depends on it. */
  const platformSkip = (node: TaskNode): TaskOutcome | undefined => {
    const needs = placements.otherPlatform.get(node.id)
    return needs === undefined
      ? undefined
      : {
          node,
          status: 'skipped',
          durationMs: 0,
          otherPlatform: { needs, host: hostPlatform() },
          platform: true,
        }
  }
  // Demand: what each executor still has left to run (`executorDemand`),
  // told once the cache has said what it answers.
  const demand = executorDemand(
    placements.executors,
    warnOf(log),
    [...nodes].flatMap(([id, n]) =>
      n.config.exec?.command !== undefined && n.config.cache !== true ? [id] : [],
    ),
  )

  // `cache.download` (default `all`) decides ONCE per task, here, whether a
  // remote execution's outputs come home.
  const downloadPolicy = options.download ?? 'all'
  const localPlaced = locallyPlaced(placements)
  // `all` keeps every task eager: no per-task map to say so, as `--dry`'s.
  const download =
    downloadPolicy === 'all'
      ? undefined
      : resolveDownloadModes({
          nodes,
          policy: downloadPolicy,
          localPlaced,
          remoteOnly: placements.remoteOnly,
          executors: placements.executors,
          cleanOutputs: workspaceCleanOf(hashCache),
        })

  // `run.timeout` (ms), for any task WITHOUT its own `exec.timeout`.
  const taskTimeoutDefault = options.timeout

  const stop = runStop({
    log,
    cache,
    external: options.signal,
    handleSignals: options.handleSignals ?? true,
    handsTerminal: holders.size > 0,
    held: signals.held,
    asksForServer: asksForServer(nodes),
    ...(terminal !== null ? { drained: () => terminal.drained() } : {}),
    teardowns: prepared.plugins.filter((p) => p.teardown).length,
    onStop: (reason) => {
      log.runStop?.()
      stopRuntimeProbes(hashCache.runtime, hashCache.workspaceRuntime)
      // What finished goes out once the sweep has judged it (`vx:uploads`); an
      // interrupted watch cycle starts its next one at once.
      if (endsCycle(reason)) cache.stopUploads?.()
      else cache.stopReads?.()
      keeper?.stop()
    },
  })
  const { liveChildren, persistentRegistry } = stop
  // The cache handle closes on every exit: `close()` also flushes the run's
  // deferred `accessed_at` bumps, so a throw leaked the SQLite handle and lost
  // the touch record, and LRU `vx cache clean` could evict entries the run just
  // hit. Once only: the normal path closes before a persistent task's wait.
  let live: ReturnType<typeof serveLive> | undefined
  /** A foreground server outlives the lock: `vx last --live` still answers until it ends. */
  let liveOutlivesLock = false
  let unfold = (): void => {}
  let leaveRoot = (): void => {}
  let cacheClosed = false
  // Stops the snapshots the run takes while it goes; every exit, before the close.
  let stopSnapshots: (() => Promise<unknown>) | undefined
  /** The config bundle builds the run started (`startDeferredBuilds`), awaited at its end. */
  let bundling: Promise<void> | undefined
  // Kept in the run's history transaction, or at the close on an exit that
  // wrote none: a write per key contended with the saves' (`keepKeyRows`).
  const keyRows = new Map<string, readonly TaskInputComponent[]>()
  // Outside CI, where `vx why` is asked, a remote hit's entry keeps the rows
  // this machine derived its key from (an artifact carries none): taken by
  // the derivation the key needed anyway, kept by the ingest's own
  // transaction. A CI machine's remote hits are most of its run.
  const ingestRows = ciContext.ci
    ? undefined
    : new Map<string, { node: TaskNode; rows: TaskInputComponent[] }>()
  let envMask: ReturnType<typeof secretMask> | undefined
  // What a task without a command says of a key that matched no file, by that
  // key: said once the task ends with it. One taken before the files a
  // dependency restores were back named a declaration that was right.
  const unmatchedAt = new Map<string, () => void>()
  const rowsKept = (hash: string): boolean => {
    if (keyRows.has(hash)) return true
    try {
      return keyRowsKept(indexDb(prepared.localCache), hash)
    } catch {
      // History is observability: an unreadable one describes nothing more.
      return true
    }
  }
  keepKeyRowsOf(prepared.hashCache, {
    all: ingestRows !== undefined && prepared.hasRemoteLayer,
    take: (node, hash, rows) => {
      if (node.config.exec !== undefined) return void ingestRows?.set(hash, { node, rows })
      if (!rowsKept(hash)) {
        const files = rows.filter((r) => r.kind === 'file')
        unmatchedAt.set(hash, () =>
          sayUnmatchedInputs(
            node,
            files.map((r) => ({ path: r.name })),
            prepared.workspaceRoot,
            log,
          ),
        )
      }
      // One mask for the run: a no-op's rows name no `exec.env`.
      if (envMask === undefined) envMask = secretMask([process.env], undefined)
      markSecretRows(rows, undefined, { mask: envMask })
      keyRows.set(hash, rows)
    },
  })
  if (ingestRows !== undefined && prepared.cache instanceof LayeredCache)
    prepared.cache.keyRowsFor = (hash) => {
      const kept = ingestRows.get(hash)
      if (kept === undefined) return undefined
      // A copy: the miss a failed ingest becomes masks its own rows (`pre.captured`).
      // Kept until the task's lookup ends (`dropKeyRows`): a failed ingest is asked again.
      const rows = kept.rows.map((r) => ({ ...r }))
      const env = kept.node.config.exec?.env
      markSecretRows(rows, env?.secret, {
        mask: secretMask([process.env, env?.define], env?.secret),
      })
      return rows.map((r) => ({ entryHash: hash, ...r }))
    }
  let lockFreed: Promise<void> | undefined
  const freeRunLock = (): Promise<void> => (lockFreed ??= releaseRunLock())
  const closeCache = async (): Promise<void> => {
    if (cacheClosed) return
    cacheClosed = true
    await stopSnapshots?.()
    await prepared.localCache.stopCheckpoints()
    try {
      keepKeyRows(indexDb(prepared.localCache), keyRows, Date.now())
    } catch {
      // History is observability: a read-only or full index keeps none.
    }
    cache.close()
    if (!liveOutlivesLock) live?.unlisten()
    // Released with the handle, on every exit (see run-lock.ts). Awaited:
    // fire-and-forget lost the race with the CLI's exit and left a lock
    // directory per run in the temp dir.
    await freeRunLock()
  }
  // Answers `vx last --live` while the lock is held (run-live.ts).
  live = serveLive({
    socketPath: liveSocketOf(releaseRunLock.path),
    bus,
    runId,
    command: maskInvocation(invocationCommand(options.command ?? process.argv.slice(1))),
    startedAt: Date.now(),
    nodes: () => nodes.values(),
    warnings: () => warned,
    serving: (id) => {
      const child = persistentRegistry.get(id)
      return child !== undefined && !hasEnded(child)
    },
  })
  try {
    // From the lock's ask, so a wait for another run counts. One instant with
    // the wall start below: a task's times are offsets from both.
    const runStartHrTimeNs = lockAskedAt?.ns ?? process.hrtime.bigint()
    // Whole ms, floored here and ceiled at the end, so every stage between
    // lies inside the run's window.
    const endedAtMsAtStart = Math.floor(lockAskedAt?.ms ?? wallNow())
    // Every remote turned off by its `open` is no remote: a task must not clean
    // its outputs for a save that goes nowhere.
    const remoteCacheEnabled = prepared.hasRemoteLayer && !remotesClosed
    // Normalised once, so every consumer reads the policy that governed the
    // run: the raw request made tasks clean outputs for a save that never
    // happened.
    const policy: CachePolicy = effectiveCachePolicy(prepared.cachePolicy, remoteCacheEnabled)
    warnNoRemote(prepared, options, log)
    const windows = options.handoff?.commandWindows ?? commandWindows()
    const trailing = new TrailingOutputs()
    const deferredOutputs = new DeferredOutputs({
      nodes,
      cache,
      workspaceRoot,
      nestedDirsByProject: outputWallsOf(nestedDirsByProject),
      ...(gitFilesCache !== undefined ? { gitFilesCache } : {}),
      localWrite: policy.localWrite,
      log,
      commandWindows: windows,
    })

    // Context for the `invocations` header row, captured once: one git spawn
    // for commit and branch, never failing the run; `dirty` reuses the
    // populate's `git status`. `run.branch` overrides git's.
    const gitContext = {
      ...head,
      dirty: gitFilesCache.worktreeDirty,
      branch: prepared.branch(),
    }
    const hostContext = captureHostContext()

    // The run-context record shaped as the telemetry contract, built only when
    // a plugin contributes `telemetry`, before run:start so a sink sees the
    // whole stream. No sink: no record, no subscriber, no summary.
    let runContextRecord: RunContextRecord | undefined
    // Gated on a plugin that can contribute a sink, not on any plugin: a
    // cache-only plugin has nothing to consult, and the record costs two git
    // spawns and a workspace-id write. A plugin with the hook that declines
    // still pays: only asking tells.
    const hasTelemetryPlugin = prepared.plugins.some((p) => p.telemetry !== undefined)
    if (hasTelemetryPlugin || options.telemetrySinks !== undefined) {
      runContextRecord = telemetryRunContext({
        runId,
        // An embedder's `command` is redacted and masked as the argv is: a
        // flag's secret value can sit before the `--`.
        command: maskInvocation(invocationCommand(options.command ?? process.argv.slice(1))),
        requestedTasks: options.tasks,
        cachePolicy: formatCachePolicy(policy),
        concurrency,
        flow: options.flow ?? null,
        git: gitContext,
        ci: ciContext,
        host: hostContext,
        workspaceRoot,
        originUrl: gitFilesCache.configValue('remote.origin.url'),
      })
      telemetry = await subscribeTelemetry(
        prepared.plugins,
        bus,
        { workspaceRoot, cacheDir, warn: warnOf(log) },
        runContextRecord,
        options.telemetrySinks,
        nodes,
      )
    }

    const sandboxArmer = prepareSandbox(nodes.values())
    // Before any task, so every sandboxed task of the run, hit or miss, and
    // each plugin hook see one cwd; moved back at the run's end.
    if (sandboxArmer !== null) leaveRoot = standAtRoot(workspaceRoot)
    // The sandbox probe is ~220 ms of spawns, paid by the first sandboxed task.
    // A task no cache can answer is sure to run, so start the probe now, under
    // the classify. The task's `arm()` rethrows a refusal, and the run's end
    // awaits it: one landing after the reset left SRT's proxies holding the
    // process open.
    const surelyRuns = (n: TaskNode): boolean =>
      n.config.exec?.persistent !== undefined ||
      n.config.cache !== true ||
      !(policy.localRead || policy.remoteRead)
    // Only what runs here arms this machine's sandbox: a `sandbox` executor
    // enforces it where it runs.
    const sandboxed =
      sandboxArmer === null
        ? []
        : [...nodes.values()].filter(
            (n) =>
              n.config.exec?.sandbox !== undefined &&
              (n.config.exec.persistent === undefined
                ? localPlaced(n.id)
                : !placements.carried.has(n.id)),
          )
    let prewarming: Promise<void> | undefined
    const prewarm = (): void => {
      prewarming ??= sandboxArmer?.arm().catch(() => {})
    }
    if (sandboxed.some(surelyRuns)) prewarm()
    const keyed = keyedProjects(nodes, prepared.keyOnly)
    const locked = lockedProjectsOf(workspaceRoot, prepared.projects)
    const readable = readableDeps(nodes, prepared.keyOnly)
    const outputDirSnapshots: OutputDirSnapshot[] = []
    const snapshotsLeft = snapshotWhileRunning(cache, outputDirSnapshots)
    stopSnapshots = snapshotsLeft
    // Saves run off the execution slot, at twice the cap (each pack holds an
    // artifact's bytes). A failed save is said once, with its task (the work
    // ran); a full disk fails every save after, named once the graph ends.
    const unsaved: string[] = []
    const saveLane = createSaveLane(2 * concurrency, (err, taskId) => {
      if (unsaved.push(taskId) > 1) return
      const msg = err instanceof Error ? err.message : String(err)
      // The artifact ceiling's refusal names its task itself.
      warnOf(log)(
        `[vx] cache save failed: ${msg.startsWith(`${taskId} `) ? msg : `${taskId}: ${msg}`}`,
      )
    })
    const deferredSaves = new Map<string, Promise<SaveFacts>>()
    const preparedKeys = new Map<string, Promise<PreparedKey>>()
    const trailingSaves = new Set<string>()
    // A server held from an earlier run (`vx watch`) runs through this one
    // too, so it may write a mutable input while it is described.
    for (const id of heldBefore.kept.keys()) {
      const node = nodes.get(id)!
      windows.open(
        id,
        node.projectDir,
        commandWriteReach(node, workspaceRoot, nestedDirsByProject.get(node.projectName) ?? []),
      )
    }

    // A requested group has no output of its own: surface its same-project
    // non-group tasks (one level) for display, marking `node.surfaced` without
    // touching `requested`.
    markSurfacedDeps(nodes)

    // Header counts: projects with a real task in the graph (deps included; a
    // `^build` placeholder is not one), and real task executions, matching the
    // summary's total. Surfaced nodes count as requested for the
    // live-vs-buffered choice: they display alike.
    const packagesInScope = new Set<string>()
    let taskCount = 0
    let requestedCount = 0
    for (const node of nodes.values()) {
      if (!isGroupTask(node)) {
        packagesInScope.add(node.projectName)
        taskCount++
        if (node.requested || node.surfaced === true) requestedCount++
      }
    }
    // Admission over the worker count is a plugin's (`admit`), built once into
    // the predicate the scheduler asks at each local dispatch. No plugin: count
    // only.
    const admit = buildAdmission(prepared.plugins, nodes, concurrency, warnOf(log))

    // Run context for the footer. The top-of-run header is gone — the
    // banner now lives in the summary, where the eye lands at the end.
    const reports = executorReports(warnOf(log))
    const footers = executors.filter((e) => e.distribution?.footer !== undefined)
    const placers = executors.filter((e) => e.distribution?.running !== undefined)
    // The scheduler's dependents count, and every row's `blocks` (the live
    // list's and the results'): one closure over the graph, counted by
    // `prepareRun` beside git when it could, else on the first that asks.
    let counted: ReadonlyMap<string, number> | undefined = prepared.dependents
    const blocksNow = (): ReadonlyMap<string, number> =>
      (counted ??= graphCounts(nodes, hashCache.folds, hashCache.graph))
    // Local short-circuit: derive every stable, cacheable, locally-read task's
    // key and probe local once. Confirmed hits become the restore tier, run
    // ahead of their deps as slot backfill; execute reuses each probe. Off:
    // both maps are empty.
    // Set below, once the keys are taken: a row may ask before.
    let shortCircuit: ShortCircuit = emptyShortCircuit()
    // Every row's `usual` and the forecast's timings: history read on the
    // first row that asks, so a run that executes nothing never reads it. A
    // row asks for the tasks not known to replay: after one edit in 200
    // projects, 3 of 600. The forecast, or a replayed task's row, asks for all.
    const readP50s = (known: (id: string) => boolean): ReadonlyMap<string, number> => {
      const ids: string[] = []
      for (const n of nodes.values()) if (!isGroupTask(n) && !known(n.id)) ids.push(n.id)
      try {
        return new LocalHistoryProvider(
          indexDb(prepared.localCache),
          undefined,
          prepared.branch(),
          taskDefinitions(nodes.values()),
        ).p50sNow(ids)
      } catch {
        // History is observability: an unreadable one knows no task.
        return new Map()
      }
    }
    let p50s: ReadonlyMap<string, number> | undefined
    const p50sNow = (): ReadonlyMap<string, number> => (p50s ??= readP50s(() => false))
    let ranP50s: { left: ReadonlySet<string>; of: ReadonlyMap<string, number> } | undefined
    const usualOf = (id: string): number | undefined => {
      if (p50s === undefined) {
        if (ranP50s === undefined) {
          const left = new Set(shortCircuit.restoreTier)
          ranP50s = { left, of: readP50s((n) => left.has(n)) }
        }
        if (!ranP50s.left.has(id)) return ranP50s.of.get(id)
      }
      return p50sNow().get(id)
    }
    // The live rows' `cpu` and `mem`; it looks only once the live list asks.
    const liveUsage = createLiveUsage()
    const runContext = {
      blocks: blocksNow,
      usual: usualOf,
      usage: liveUsage.usage,
      ...(footers.length > 0 ? { executorRows: () => footers.flatMap(reports.footer) } : {}),
      ...(placers.length > 0
        ? {
            whereRunning: (id: string) =>
              placers.map((e) => reports.where(e, id)).find((w) => w !== undefined),
          }
        : {}),
      version: VERSION,
      workspaceRoot,
      packageCount: packagesInScope.size,
      remoteCacheEnabled,
      cacheScope: prepared.cacheScope,
      cache: {
        local: policy.localRead || policy.localWrite,
        localWrite: policy.localWrite,
        remote: remoteCacheEnabled && (policy.remoteRead || policy.remoteWrite),
        traffic: prepared.localCache.traffic,
        downloads: prepared.localCache.downloads,
        uploads: prepared.localCache.uploads,
        notDownloaded: () => deferredOutputs.pending().length,
      },
      concurrency,
      workspaceProjectCount,
      // Live too: a long run is read while it runs.
      runId,
      warnings: () => warned,
    }

    // Asked only when a plugin declares `output`: a plain run pays nothing.
    if (takeOutput !== undefined && prepared.plugins.some((p) => p.output !== undefined)) {
      const claimed = await claimOutput(prepared.plugins, {
        workspaceRoot,
        cacheDir,
        warn: warnOf(log),
        isTTY: process.stdout.isTTY === true,
        ci: ciContext.ci,
      })
      if (claimed !== undefined) takeOutput(claimed)
    }

    // Lifecycle hooks drive the default logger's TTY status line; it starts
    // here, so a prompt now would be drawn over.
    secrets.closePrompts()
    log.runStart?.({
      total: taskCount,
      concurrency,
      requestedCount,
      context: runContext,
      startedAtMs: endedAtMsAtStart,
    })
    // The live forecast: the graph's from the first free row, history's only if
    // the region is still up a second in, so a warm run never reads history.
    terminal?.forecast(
      () => createForecast(nodes, new Map(), concurrency, blocksNow()),
      async () => createForecast(nodes, p50sNow(), concurrency, blocksNow()),
    )

    // Before any key: what an up-front key answers for from (upstream-inputs.ts).
    const keyedTasks = new KeyedTasks(
      nodes,
      fsClockNow(runClockDir(cacheDir, workspaceRoot)),
      Date.now(),
      windows,
      workspaceReadsAt(
        workspaceRoot,
        [...nodes.values()].flatMap((n) => {
          const read = n.config.inputs?.workspaceFiles
          return read === undefined ? [] : [read]
        }),
        gitFilesCache,
      ),
    )
    // An empty local cache misses every probe: each task derives its key as it
    // starts instead (~100 ms before a cold 1,090-package run's first spawn).
    const remote = cache.hasRemote === true
    const coldLocal =
      shouldShortCircuit(nodes, policy) && (remote || cache === prepared.localCache)
        ? prepared.localCache.holdsNothing()
        : false
    // Behind a remote, a server's dependants need their keys up front even
    // on an empty store: the remote may hold them all, and then the server
    // never starts (`held-servers.ts`).
    const askForServers =
      remote &&
      policy.remoteRead &&
      [...nodes.values()].some(
        (n) => n.config.exec?.persistent !== undefined && !n.requested && n.surfaced !== true,
      )
    const placedElsewhere = [...placements.executors.values()].some(
      (e) => e.capabilities?.remote === true,
    )
    // A task on another machine is done before its files are here only where
    // its dependants' keys are taken: cold, each waited for a download.
    const probesLocal =
      (!coldLocal || askForServers || placedElsewhere) && shouldShortCircuit(nodes, policy)
    let taken: Promise<UpfrontKeys> | undefined
    const takeUpfront = async (): Promise<UpfrontKeys> => {
      const keys = await upfrontKeys({
        nodes,
        cache,
        workspaceRoot,
        claimedFiles: fingerprintWatch.names,
        forwardArgs: options.forwardArgs,
        nestedDirsByProject,
        gitFilesCache,
        hashCache,
      })
      // Before either asks the store: an entry a killed run left would be
      // fetched, or counted as a miss, and found here a moment later.
      await settleUnswept({
        localCache: prepared.localCache,
        keys: keys.stableKeys.filter((k) => !placements.remoteOnly.has(k.node.id)),
        nodes,
        workspaceRoot,
        nestedDirsByProject,
        gitFilesCache,
        hashCache,
        fingerprintWatch,
      }).catch(() => {
        // Not looked at: they stay a miss, as any other run finds them.
      })
      return keys
    }
    const upfront = (): Promise<UpfrontKeys> => (taken ??= takeUpfront())
    // Remote only: background prefetches overlap remote-GET latency with
    // execution. The layer ingests hits locally and dedups, so execute-task's
    // `cache.get` awaits the in-flight promise (one GET per key).
    let prefetchDone: Promise<void> = Promise.resolve()
    const earlyHeld = Promise.withResolvers<ReadonlyMap<string, string>>()
    const graphDone = Promise.withResolvers<void>()
    const overs = new Set<string>()
    /** Each task somebody waits for, settled once it is over. */
    const overWaits = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>()
    const overOf = (id: string): ReturnType<typeof Promise.withResolvers<void>> => {
      let one = overWaits.get(id)
      if (one === undefined) overWaits.set(id, (one = Promise.withResolvers<void>()))
      return one
    }
    /** `--profile`'s run events beside the tasks: the cache probe's. */
    const runSpans: Record<string, unknown>[] = []
    // A remote that is read answers which tasks it holds: demand settles
    // on that answer, a failed prefetch settling it on none.
    const prefetchSettles = prepared.hasRemoteLayer && policy.remoteRead
    if (prepared.hasRemoteLayer) {
      prefetchDone = steps.background('vx:prefetch', () =>
        startRemotePrefetch({
          ...(demand.any
            ? {
                held: (ids: readonly string[], missed: readonly string[]) =>
                  demand.settle(ids, missed),
              }
            : {}),
          nodes,
          cache,
          workspaceRoot,
          claimedFiles: fingerprintWatch.names,
          forwardArgs: options.forwardArgs,
          nestedDirsByProject,
          gitFilesCache,
          hashCache,
          ...(probesLocal ? { upfront } : {}),
          concurrency: options.downloadConcurrency ?? networkConcurrency(),
          remoteRead: policy.remoteRead,
          remoteWrite: policy.remoteWrite,
          ended: graphDone.promise,
          earlyHeld: (hits) => {
            earlyHeld.resolve(new Map(hits.map((k) => [k.node.id, k.hash])))
          },
          isOver: (id) => overs.has(id),
          over: (ids) => Promise.all(ids.map((id) => overOf(id).promise)).then(() => {}),
          spans: options.profile === undefined ? undefined : runSpans,
        }).finally(() => earlyHeld.resolve(new Map())),
      )
    } else earlyHeld.resolve(new Map())

    // A remote may still hold what an empty local store does not: the
    // prefetch asks it, and no confirmed miss warms the sandbox early.
    let late: LateServers | undefined
    if (coldLocal && !remote && sandboxed.length > 0) prewarm()
    else if (probesLocal) {
      shortCircuit = await step('vx:keys', () =>
        startLocalShortCircuit({
          nodes,
          // Behind a remote, the local store alone: its hits are certain
          // now, and a local miss may still be a remote hit.
          cache: remote ? prepared.localCache : cache,
          localOnly: remote,
          remoteOnly: placements.remoteOnly,
          workspaceRoot,
          claimedFiles: fingerprintWatch.names,
          forwardArgs: options.forwardArgs,
          nestedDirsByProject,
          gitFilesCache,
          hashCache,
          concurrency,
          upfront,
        }),
      )
      if (!coldLocal || askForServers)
        late = await lateServers(
          {
            nodes,
            cache,
            workspaceRoot,
            claimedFiles: fingerprintWatch.names,
            forwardArgs: options.forwardArgs,
            nestedDirsByProject,
            gitFilesCache,
            hashCache,
          },
          cache,
          shortCircuit,
          placements.remoteOnly,
        )
      // A confirmed miss runs too.
      if (!remote && sandboxed.some((n) => shortCircuit.preProbed.get(n.id)?.hit === null))
        prewarm()
    }
    if (demand.any) {
      if (prefetchSettles) void prefetchDone.finally(() => demand.settle([]))
      else {
        const hits: string[] = []
        const missed: string[] = []
        for (const [id, probe] of shortCircuit.preProbed)
          (probe.hit !== null ? hits : missed).push(id)
        // An empty store was not asked: it holds none of them.
        if (coldLocal && !remote)
          for (const [id, n] of nodes) if (n.config.cache === true) missed.push(id)
        demand.settle(hits, missed)
      }
    }

    // Whether this task runs on the key of a dep `--exclude-dependencies`
    // kept from running: its save is withheld and the taint propagates
    // (admission.ts).
    const excluded = excludedTaint(nodes)
    if (excluded.unsaved > 0) {
      warnOf(log)(
        `[vx] --exclude-dependencies: ${excluded.unsaved} cached task(s) build on a skipped dependency; what they build is not saved`,
      )
    }
    // A server that ended on its own is failed (the end of the run says so);
    // what has not yet started hears it before it dispatches.
    // Carried servers that died where they ran (`carriedDied`).
    const carriedDead = new Set<string>()
    // And those a machine was sent with a dependant.
    const carriedRan = new Set<string>()
    const serverDied = (id: string): boolean => {
      if (carriedDead.has(id)) return true
      const child = persistentRegistry.get(id)
      return child !== undefined && hasEnded(child) && child.exitCode !== 0
    }
    // `serverDiedUnder` seeds a server's death during a task, as does a
    // leftover process (`leftRunning`).
    const taintSeeds = new Set(excluded.seeds)
    const hasServers = [...nodes.values()].some((n) => n.config.exec?.persistent !== undefined)
    let taint = taintTracker(taintSeeds, nodes, hasServers)
    let taintOn = taintSeeds.size > 0 || hasServers
    // Each task that ran tainted, and the task at the root of it: its
    // outcome's `taintedBy` once it finishes.
    const taintedRan = new Map<string, string>()
    const depended = dependedOn(nodes.values())

    // Why a task missed, for a sink: a read of the history per miss, so only
    // when a sink exists.
    const explainMiss =
      telemetry === undefined ? undefined : createMissExplainer(indexDb(prepared.localCache))
    const endedIn = new Map<string, number>()
    const ignoredIn = new Map<string, { ended: number; paths: Promise<string[]> }>()
    const lateProbes = probesAfterWrites(nodes, workspaceRoot)
    let ownSecrets: ProcessSecrets | undefined
    // The scheduler's fail-fast stop, as the retry loop of a task already
    // in flight sees it. Under `--fail-fast` it is also each attempt's stop:
    // what it kills ends `aborted`, never cached.
    const failFast = new AbortController()
    let failFastKill: Promise<void> | undefined
    // The scheduler's ear for a ready server's own death (`watchServers`).
    let serverCrashed: (() => void) | undefined
    // Tasks a plugin's shared record names flaky (`ctx.flaky`).
    const sharedFlaky = new Set<string>()
    const nestedOf = nestedDirsOf(nodes, prepared.keyOnly, nestedDirsByProject)
    const closure = new DependencyClosure(nodes, prepared.keyOnly, prepared.excluded, nestedOf)
    const scope: RunContext = {
      workspaceRoot,
      cache,
      cachePolicy: policy,
      forwardArgs: options.forwardArgs,
      deferred: deferredOutputs,
      trailing,
      cacheDir,
      runStartHrTimeNs,
      runStartedAtMs: endedAtMsAtStart,
      staleTrees: new Map(),
      persistentRegistry,
      liveChildren,
      gitFilesCache,
      hashCache,
      probesAfterWrites: lateProbes,
      earlyHeld: earlyHeld.promise,
      processSecrets: () => (ownSecrets ??= new ProcessSecrets()),
      steps: () => [...nodes.values(), ...prepared.keyOnly.values()],
      othersWriteInto: (folder, id) => othersWriteInto(workspaceRoot, nodes, folder, id),
      ...overlappingOf(
        workspaceRoot,
        gitFilesCache,
        nodes,
        prepared.keyOnly,
        prepared.outsideWriters,
        prepared.configured,
      ),
      fingerprintWatch,
      keyedProjects: keyed,
      closure,
      keyHolders: keyHolders(nodes, prepared.keyOnly),
      readableDeps: readable,
      outputOwners: outputOwners(locked, workspaceRoot, nodes, prepared.keyOnly),
      nestedDirsOf: nestedOf,
      outputDirsWalledIn: nestedDirsOf(nodes, prepared.keyOnly, outputWallsOf(nestedDirsByProject)),
      unkeyedIgnoredOf: unkeyedIgnoredOf(
        // Asked again once a task of that project has ended: it may have
        // written there, as one that may write anywhere has. A project per
        // dependency per task was 5 s of 17.
        (dir) => {
          const ended = endedIn.get(dir) ?? 0
          const known = ignoredIn.get(dir)
          if (known?.ended === ended) return known.paths
          const paths = ignoredUnder(dir)
          ignoredIn.set(dir, { ended, paths })
          return paths
        },
        // Every locked project: one outside a scoped run's closure may
        // declare an output inside a dependency (`outputs.workspaceFiles`).
        async () =>
          (await locked()).map((p) => ({ dir: p.dir, tasks: Object.values(p.config.tasks ?? {}) })),
        workspaceRoot,
      ),
      // Every locked project: a scoped run (`vx run web#build`) loads only its
      // closure, and a link into another project read "it is no project".
      projectAt: async (rel) => {
        const projects = await locked()
        const name = projectAtDir(rel, workspaceRoot, projects)
        const tasks = projects.find((p) => p.name === name)?.config.tasks ?? {}
        const keying = Object.entries(tasks)
          .filter(([, t]) => t.inputs !== undefined)
          .map(([t]) => t)
        // The lock holds what a config wrote; a project with no build gets
        // the default one, keyed on its files: a source-only package read
        // through its link was told no task keys it, and the grant offered
        // instead replayed stale hits. A task its config wrote is named first.
        if (keying.length === 0 && tasks['build'] === undefined) keying.push('build')
        return name === undefined ? undefined : { name, keying: keying.sort() }
      },
      outputDirSnapshots,
      deferSave: saveLane.defer,
      deferredSaves,
      preparedKeys,
      ...(cache instanceof LayeredCache ? { waitsWithSlot: (id) => cache.waitsWithSlot(id) } : {}),
      trailingSaves,
      replayHeard: (node) => replayHeard(bus, node),
      commandWindows: windows,
      ...(options.handoff?.kept !== undefined ? { kept: options.handoff.kept } : {}),
      keyedTasks,
      stopSignal:
        options.failFast === true ? AbortSignal.any([stop.signal, failFast.signal]) : stop.signal,
      failFast: failFast.signal,
      colors,
      inputStability,
      serverReady: serverOut.ready,
      carriedDied: (id) => carriedDead.add(id),
      carriedRan: (ids) => {
        for (const id of ids) carriedRan.add(id)
      },
    }
    if (hasServers)
      scope.serverDiedUnder = async (node) => {
        const behind = (pick: (id: string) => boolean): string | undefined => {
          for (const d of node.deps) {
            const s = deadServerBehind(nodes, pick, d)
            if (s !== undefined) return s
          }
          return undefined
        }
        let dead = behind(serverDied)
        // A server that died just before the task ended may be heard after it:
        // both exits can land in one event-loop turn, the task's first. The
        // next turn has handled the rest.
        if (dead === undefined && behind((id) => persistentRegistry.has(id)) !== undefined) {
          await new Promise<void>((resolve) => setImmediate(resolve))
          dead = behind(serverDied)
        }
        if (dead === undefined) return undefined
        taintSeeds.add(node.id)
        taintedRan.set(node.id, dead)
        return dead
      }
    scope.leftRunning = (node) => {
      // The check stays off until the first leftover: it is seeded before
      // the task settles, so every outcome a dependent's judge reads is
      // recorded by the tracker made here.
      if (!taintOn) {
        taint = taintTracker(taintSeeds, nodes, true)
        taintOn = true
      }
      taintSeeds.add(node.id)
    }
    if (options.retries !== undefined) scope.retries = options.retries
    scope.knownFlaky = (node, hash) => {
      if (sharedFlaky.has(node.id)) return true
      try {
        return knownFlaky(indexDb(prepared.localCache), node.projectName, node.taskName, hash)
      } catch {
        // History is observability: an unreadable one retries nothing.
        return false
      }
    }
    scope.keyRowsKept = rowsKept
    if (ingestRows !== undefined) scope.dropKeyRows = (hash) => void ingestRows.delete(hash)
    scope.keepKeyRows = (hash, rows) => keyRows.set(hash, rows)
    scope.keyRowsOf = (hash) => {
      const own = keyRows.get(hash)
      if (own !== undefined) return own
      try {
        return keyRowsOf(indexDb(prepared.localCache), hash)
      } catch {
        // History is observability: an unreadable one tells nothing.
        return []
      }
    }
    if (taskTimeoutDefault !== undefined) scope.timeout = taskTimeoutDefault
    if (cleanOutputs !== undefined) scope.cleanOutputs = cleanOutputs
    const sinkTrack = telemetry?.track
    scope.track = (taskId, pid) => {
      const untrack = liveUsage.track(taskId, pid)
      const sunk = sinkTrack?.(taskId, pid)
      return () => {
        untrack()
        return sunk?.()
      }
    }
    if (explainMiss !== undefined) scope.explainMiss = explainMiss
    if (keepRun !== undefined) scope.keepRun = keepRun
    if (options.handoff?.watch === true) scope.watch = true
    if (sandboxArmer !== null) scope.armSandbox = () => sandboxArmer.arm()
    if (demand.any) scope.executing = demand.executing
    // Nothing trails where every task runs here.
    const away =
      placements.carried.size > 0 ||
      [...placements.executors.values()].some((e) => e.capabilities?.remote === true)
    const argsOf = executeArgsOf(scope, {
      log: (node) => (node.config.exec?.persistent !== undefined ? serverOut.log(node.id) : log),
      placements,
      nestedDirsByProject,
      downloadModeOf: download?.modeOf,
      shortCircuit,
      // Under a download policy the run's outputs stay where the policy says.
      ...(download === undefined && away
        ? {
            trailable: trailable(
              nodes,
              (id) =>
                shortCircuit.preProbed.has(id) ||
                shortCircuit.uncachedKeys.has(id) ||
                shortCircuit.remoteAsk.has(id),
              // A server its machine starts reads nothing here.
              (id) =>
                placements.executors.get(id)?.capabilities?.remote === true ||
                placements.carried.has(id),
              lateKeys(workspaceRoot, gitFilesCache.listedAtStart),
              (id) => trailing.readLate.add(id),
            ),
          }
        : {}),
      dependedOn: depended,
      holders,
    })
    const buildExecuteArgs = (
      node: TaskNode,
      upstream: TaskOutcome[],
      reuseProbe = true,
    ): ExecuteArgs => {
      const tainted = taint.judge(node, upstream)
      if (tainted) taintedRan.set(node.id, taint.cause(node, upstream))
      const a = argsOf(node, upstream, reuseProbe, tainted)
      keyedTasks.dispatched(a)
      return a
    }

    const executeWithDedup = admitTasks({
      inflight: options.inflight,
      policy,
      shortCircuit,
      hashArgs: {
        workspaceRoot,
        cache,
        forwardArgs: options.forwardArgs,
        nestedDirsByProject,
        gitFilesCache,
        hashCache,
        probesAfterWrites: lateProbes,
        trailing,
      },
      buildExecuteArgs,
    })

    mark('classify + probe')
    // A run of only confirmed local hits dispatches only restores, which no
    // weight orders, so the `schedule` stage is not asked. A plugin's later
    // weights (`ctx.refine`) re-rank the queues while the graph runs.
    let reprioritize: ((weights: ReadonlyMap<string, number>) => void) | undefined
    let refinedEarly: ReadonlyMap<string, number> | undefined
    let graphOver = false
    const priorities = [...nodes.values()].every(
      (n) => n.config.exec?.command === undefined || shortCircuit.restoreTier.has(n.id),
    )
      ? new Map<string, number>()
      : // A stop ends the wait on a hook that never settles: a first Ctrl-C
        // waited out the whole signal bound (7 s) for it. Unranked, the
        // stopped graph then dispatches nothing and the run ends as stopped.
        await Promise.race([
          prepared.priorities({
            step,
            refined: (merged) => {
              if (reprioritize !== undefined) reprioritize(merged)
              else if (!graphOver) refinedEarly = merged
            },
            flaky: (ids) => {
              for (const id of ids) if (nodes.has(id)) sharedFlaky.add(id)
            },
          }),
          new Promise<ReadonlyMap<string, number>>((resolve) => {
            if (stop.signal.aborted) resolve(new Map())
            else stop.signal.addEventListener('abort', () => resolve(new Map()), { once: true })
          }),
        ])
    // The stats a thread took while git walked (`warmOutputs`): in by now,
    // it has had the stages since.
    await prepared.localCache.memo.warmSettled()
    mark('schedule')
    // The config's bundle for the next run, built while the tasks run, not
    // after the run answered.
    bundling = startDeferredBuilds()
    // Judged as each task finishes, against history before this run's rows
    // land, so the row carries the verdict and nothing prints below the footer.
    // A hit or skip asks nothing; a green miss is one probe of the failed-row
    // index.
    const historyDb = indexDb(prepared.localCache)
    const cacheOff = cachesNothing(policy)
    // A cache only read (`local:r`) holds no pass of this run. One only
    // written (`--force`) asks for every task to run.
    const readOnly = !policy.localWrite && (policy.localRead || policy.remoteRead)
    const judgeFlaky = (o: TaskOutcome): void => {
      const candidates = flakyCandidates([o])
      if (candidates.length === 0) return
      try {
        const found = detectFlaky(historyDb, candidates)[0]
        if (found === undefined) return
        ;(o.attempts ??= {}).flaky = { passes: found.passes, failures: found.failures }
      } catch {
        // History is observability: an unreadable one judges nothing.
      }
    }
    const keepServer = (node: TaskNode): SucceededOutcome | undefined => {
      const server = heldBefore.kept.get(node.id)
      if (server === undefined) return undefined
      heldBefore.kept.delete(node.id)
      if (hasEnded(server.child)) return undefined
      server.handOver()
      server.out.bus = bus
      serverOut.adopt(node.id, server.out)
      persistentRegistry.set(node.id, server.child)
      terminal?.serverKept(node.id)
      const at = process.hrtime.bigint() - runStartHrTimeNs
      return {
        node,
        status: 'success',
        exitCode: 0,
        durationMs: 0,
        timing: { startNs: at, endNs: at },
        // Up since an earlier cycle: what ran against it stands (watch-kept.ts).
        cache: { kept: true },
      }
    }
    let lockBroken: boolean | undefined
    prepared.localCache.memo.storeHeldBlobSizes()
    prepared.localCache.checkpointOffThread()
    const rows = new LiveRows(
      prepared.localCache,
      (): RunRecordContext => ({
        runId,
        startedAtMs: endedAtMsAtStart,
        endedAtMs: endedAtMsAtStart,
        blocks: blocksNow(),
        remoteTraffic: prepared.localCache.traffic.keys,
      }),
      gitContext,
      (options.forwardArgs?.length ?? 0) > 0,
    )
    // History, the kept bytes and the report read the graph's outcomes
    // from the stream, as every other surface does.
    const fold = foldOutcomes(
      nodes,
      keeper === undefined && !rows.keeps
        ? undefined
        : (o) => {
            keeper?.taskDone(o)
            rows.done(o)
          },
    )
    unfold = bus.subscribe(hearsReplay(fold.subscriber, () => false))
    // A dependency-only server stops once no task left uses it, freeing its
    // cores; not under a hold, whose next cycle may reuse it.
    const servers = serverRelease({
      nodes,
      hold: options.handoff?.holdPersistent === true,
      foreground: options.log === undefined && (options.handleSignals ?? true),
      executors,
      registry: persistentRegistry,
      // A stop signals every server once and waits out its grace: a second
      // signal here cut a server's cleanup short.
      stopped: () => stop.signal.aborted,
    })
    // Tasks a plugin's executor threw on, and its name: the throw left no `where`.
    const thrownOn = new Map<string, ExecutorFailure>()
    // The line vx said for a task whose execute threw: what `vx last --log`
    // keeps when the task printed nothing (its key not derived, a restore
    // that threw), or it read as a log the history dropped.
    const thrownSaid = new Map<string, string>()
    // A spare shell for each slot the first tasks fill (`primeSpares`).
    let firstWave = 0
    for (const n of nodes.values()) {
      if (firstWave === concurrency) break
      if (n.config.exec === undefined || n.config.exec.sandbox !== undefined) continue
      if (shortCircuit.restoreTier.has(n.id) || holders.has(n.id) || !localPlaced(n.id)) continue
      // A hit runs nothing.
      if (shortCircuit.preProbed.get(n.id)?.hit != null) continue
      firstWave++
    }
    primeSpares(firstWave)
    // A clear before a command renames into here and unlinks off the slot.
    deferRemovals(path.join(workspaceRoot, '.vx', 'cache', 'trash'))
    // `exec.allowFailures`: a failure its list allows is marked as the task
    // ends, before fail-fast reads it; `--allow-failures=false` marks none.
    // A run with no list adds nothing per task.
    const marks =
      options.allowFailures !== false &&
      [...nodes.values()].some((n) => (n.config.exec?.allowFailures?.length ?? 0) > 0)
    const runNode = (node: TaskNode, upstream: TaskOutcome[]): Promise<TaskOutcome> => {
      const skip = platformSkip(node)
      if (skip !== undefined) return Promise.resolve(skip)
      // A command that is no probed hit may write anywhere: what was
      // statted before the graph started proves no hit from here on. A
      // hit drops them itself when it restores (`restoreHit`).
      if (node.config.exec !== undefined && !shortCircuit.restoreTier.has(node.id))
        cache.memo.dropWarm?.()
      const held = heldBefore.kept.get(node.id)
      const up = keyUpstream(node, upstream)
      const askedThen = asked?.get(node.id)
      if (askedThen !== undefined && !shortCircuit.restoreTier.has(node.id))
        return Promise.resolve(serverKey(argsOf(node, up, true, false))).then((hash) => {
          // What it left was made under another key: nothing above is saved over it.
          if (hash !== askedThen.hash) {
            outrun.add(node.id)
            taintSeeds.add(node.id)
          }
          const at = process.hrtime.bigint() - runStartHrTimeNs
          return {
            node,
            status: 'success',
            exitCode: 0,
            durationMs: 0,
            ...(hash === undefined ? {} : { hash }),
            timing: { startNs: at, endNs: at },
            cache: { ...askedThen.cache, kept: true },
          }
        })
      if (held === undefined) return executeWithDedup(node, up)
      // Keyed as a started server is: a cached dependant folds its key,
      // and without it an edit to the server's sources hit stale.
      return Promise.resolve(serverKey(argsOf(node, up, true, false))).then(async (hash) => {
        // A dependency-only server whose key moved is replaced, the old
        // one gone first so the two never hold one port.
        if (
          keyedHeld.has(node.id) &&
          (hash === undefined ? held.spared !== true : hash !== held.key)
        ) {
          heldBefore.kept.delete(node.id)
          held.handOver()
          await stopServer(held.child)
        }
        const { reason } = stop.signal
        // A stop while its key was read: not taken, so the earlier run stops it.
        if (
          stop.signal.aborted &&
          heldBefore.kept.has(node.id) &&
          (!endsCycle(reason) || (reason !== CYCLE_KEEP_STARTING && starting.has(held.child)))
        )
          return { node, status: 'aborted', exitCode: 0, durationMs: 0 }
        // Still starting as the last cycle ended: this one waits on it.
        const boot = starting.get(held.child)
        const kept = keepServer(node)
        // A requested server stays up past its own key and may still serve the
        // old source, so a dependant is not saved under the new one.
        if (kept !== undefined) {
          if (hash !== held.key) {
            outrun.add(node.id)
            taintSeeds.add(node.id)
          }
          const up = hash === undefined ? kept : { ...kept, hash }
          if (boot === undefined) return up
          // The cycle that started it kept its lines for a frame only `full` prints.
          if (!node.requested && options.outputLogs !== 'full')
            for (const c of decodeOutputLog(livedOf(held.child)?.soFar() ?? ''))
              if (c.err === true) log.taskStderr(node, c.text)
              else log.taskStdout(node, c.text)
          const o = await awaitStarted(up, held.child, boot, stop.signal, {
            startNs: runStartHrTimeNs,
            log,
          })
          if (o.status === 'failed') persistentRegistry.delete(node.id)
          return o
        }
        // Computed once: the spawn reads it back.
        if (hash !== undefined) shortCircuit.uncachedKeys.set(node.id, hash)
        return executeWithDedup(node, up)
      })
    }
    const probesMoved = (askers: ReadonlySet<string>): Promise<ReadonlyMap<string, string>> =>
      movedProbes([hashCache.runtime, hashCache.workspaceRuntime], askers)
    const settler = new SaveSettler(
      scope,
      keyedTasks,
      prepared.localCache,
      (id) => closure.outcomeOf(id),
      probesMoved,
      cache instanceof LayeredCache ? cache : undefined,
    )
    // What a remote answers for a held server joins the tier later.
    const unheld =
      shortCircuit.restoreTier.size > 0 || askForServers || late !== undefined
        ? aboveUnheld(nodes)
        : new Set<string>()
    const outcomes = await runGraph({
      nodes,
      concurrency,
      restoreConcurrency: options.restoreConcurrency ?? 2 * concurrency,
      reverseDeps: blocksNow,
      settledOf: (o) => deferredSaves.get(o.node.id)?.then((facts) => withSaveFacts(o, facts)),
      prepare: (node, upstream) => {
        if (
          node.config.exec === undefined ||
          node.config.exec.persistent !== undefined ||
          isGroupTask(node) ||
          shortCircuit.restoreTier.has(node.id) ||
          heldBefore.kept.has(node.id) ||
          platformSkip(node) !== undefined
        )
          return
        prepareKey(argsOf(node, keyUpstream(node, upstream), true, false))
      },
      ...(cache instanceof LayeredCache ? { lends: (lend) => void (cache.lend = lend) } : {}),
      trails: (o) => trailingSaves.has(o.node.id),
      ...(hasPooledExecutor(executors) ? { poolOf: poolOfPlacement(placements) } : {}),
      ...(admit !== undefined ? { admit } : {}),
      ...(holders.size > 0 ? { exclusive: holders } : {}),
      ...(options.failFast === true ? { failFast: true } : {}),
      serverDied,
      watchServers: (died) => {
        serverCrashed = died
      },
      onFailFast: () => {
        failFast.abort()
        cache.stopReads?.()
        // The servers too (`liveChildren` holds them until they exit): the
        // stop's, so not crashes nor kept for the session.
        stop.failFast()
        failFastKill = terminateChildren(() => [...liveChildren])
      },
      signal: stop.signal,
      onStart: (node) => {
        // A platform skip never starts, like a skip blocked upstream: its
        // start opened a single task's frame that nothing closed.
        if (placements.otherPlatform.has(node.id)) return
        log.taskStart?.(node)
      },
      onFinish: (o) => {
        overs.add(o.node.id)
        overOf(o.node.id).resolve()
        if (o.hash !== undefined && o.node.config.exec === undefined) {
          unmatchedAt.get(o.hash)?.()
          unmatchedAt.delete(o.hash)
        }
        if (thrownOn.size > 0 && o.placement?.where === undefined) {
          const failure = thrownOn.get(o.node.id)
          if (failure !== undefined) {
            ;(o.placement ??= {}).where = failure.where
            if (o.status === 'failed') o.executorFailed = true
            if (failure.hash !== undefined) o.hash = failure.hash
            if (failure.durationMs !== undefined) o.durationMs = failure.durationMs
            o.timing = { ...failure.timing, ...o.timing }
          }
        }
        if (o.status === 'failed' && o.failedOutput === undefined) {
          const said = thrownSaid.get(o.node.id)
          if (said !== undefined)
            o.failedOutput = encodeOutputLog([{ text: maskInvocation(said), err: true }])
        }
        if (cacheOff) (o.cache ??= {}).off = true
        if (readOnly && o.status === 'success') noteUnsavedPass(o)
        const root = taintedRan.get(o.node.id)
        if (root !== undefined && o.blockedBy === undefined) {
          o.taintedBy = root
          if (outrun.has(root)) o.serverOutrun = true
        }
        taint.settled(o)
        endedIn.set(o.node.projectDir, (endedIn.get(o.node.projectDir) ?? 0) + 1)
        if (writesElsewhere(o.node.config.exec)) ignoredIn.clear()
        closure.settle(o)
        if (keyedTasks.hasSaves) settler.saved()
        judgeFlaky(o)
        log.taskComplete(o.node, o)
        serverOut.release(o.node.id)
        demand.finished(o.node.id)
        late?.finished(o)
        servers.release(o.node.id)
        // A server that dies while the graph runs is no longer running:
        // its pin stayed `running` under the line naming its exit.
        const server = o.status === 'success' ? persistentRegistry.get(o.node.id) : undefined
        if (server !== undefined && o.serverExit === undefined)
          onServerExit(server, 'outcome', (code) => {
            if (
              code !== 0 &&
              !graphOver &&
              !stop.signal.aborted &&
              !servers.released.has(o.node.id)
            ) {
              o.serverExit = code
              serverCrashed?.()
            }
          })
      },
      // A crash a hand-broken lock entry caused is named as that; asked
      // only here, so a run that does not crash pays nothing.
      onError: (node, line, err) => {
        const on = executorFailedOn(err)
        if (on !== undefined) thrownOn.set(node.id, on)
        const said =
          !isUserError(err) &&
          !isFsRefusal(err) &&
          !isOutOfFds(err) &&
          (lockBroken ??= lockEntryBroken(workspaceRoot))
            ? `[vx] ${node.id}: ${LOCK_INVALID}\n`
            : line
        thrownSaid.set(node.id, said)
        log.taskStderr(node, said)
      },
      execute: marks ? (node, upstream) => runNode(node, upstream).then(markAllowed) : runNode,
      // A group runs nothing, and a restore-tier hit whose tree is
      // current restores nothing: settled in place, unless a taint may ride it.
      ...(taintSeeds.size === 0
        ? {
            settleNow: (node: TaskNode, upstream: TaskOutcome[]) => {
              const skip = platformSkip(node)
              if (skip !== undefined) return () => skip
              if (isGroupTask(node) && node.config.inputs === undefined)
                return () =>
                  unkeyedGroupOutcome(
                    node,
                    keyUpstream(node, upstream),
                    shortCircuit.groupKeys.get(node.id),
                    runStartHrTimeNs,
                  )
              if (!shortCircuit.restoreTier.has(node.id) || heldBefore.kept.has(node.id))
                return undefined
              return settleProbedHit(buildExecuteArgs(node, keyUpstream(node, upstream)))
            },
          }
        : {}),
      // A `schedule` plugin's weights; the scheduler keeps its structural
      // baseline as the tie-break. Empty map → baseline only.
      ...(priorities.size > 0 ? { priorities } : {}),
      reprioritize: (apply) => {
        if (refinedEarly !== undefined) apply(refinedEarly)
        reprioritize = apply
      },
      // The baseline under them; `most-work` when the workspace names none.
      ...(options.schedule !== undefined ? { strategy: options.schedule } : {}),
      // Confirmed stable local hits the scheduler runs ahead of their deps as
      // slot backfill. Empty when the short-circuit did not fire.
      restoreTier: shortCircuit.restoreTier,
      ...(unheld.size > 0
        ? {
            beforeRelease: (node) => {
              const probed = shortCircuit.preProbed.get(node.id)
              if (!unheld.has(node.id) || probed?.hit == null || stop.signal.aborted)
                return undefined
              return restoreAgain(argsOf(node, [], true, false), {
                ...probed,
                hit: probed.hit,
              }).catch((err: unknown) => {
                // It runs instead: not from the entry that is gone.
                if (err instanceof RestoreDemoted) shortCircuit.preProbed.delete(node.id)
                throw err
              })
            },
          }
        : {}),
      ...(askForServers || late !== undefined
        ? {
            heldServers: new Map([
              ...(late?.held ?? []),
              ...(askForServers
                ? askRemote(
                    serversToHold(nodes, shortCircuit.restoreTier, shortCircuit.remoteAsk),
                    nodes,
                    shortCircuit,
                    cache,
                  )
                : []),
            ]),
            ...(late === undefined ? {} : { promoted: late.promoted }),
          }
        : {}),
    })
    // A child of a killed task's group may outlive its leader: reaped first.
    await failFastKill
    // What is still coming to this machine is the run's too: it ends with
    // every file here, as a run that waited for each did.
    await trailing.settle()
    for (const l of trailing.lost)
      warnOf(log)(`[vx] ${l.id} ran, and its files did not come back to this machine: ${l.message}`)
    // A stopped task's process may still write in its grace.
    if (stop.signal.aborted) await stop.aborting?.catch(() => {})
    // Every save has landed: the inputs under them, once more (upstream-inputs.ts).
    await settler.stop()
    const removed = await keyedTasks.sweep(scope, log, probesMoved, outcomes)
    prepared.localCache.swept()
    // The footer said `↑` for an entry the sweep took back.
    for (const id of removed) {
      const c = outcomes.get(id)?.cache
      if (c !== undefined) delete c.saved
    }
    // A dependency's kept outputs a dependant rebuilt over an edit (`tsc -b`
    // builds its references) were dated after it: its next tool run judged
    // itself up to date and saved the old bytes under the edit's key.
    for (const dep of await keyedTasks.movedKeepers()) {
      const p = taskPolicy(dep)
      await backdateOutputs(dep, p.outputs, p.wsOutputs)
    }
    clearKeptNotes(keyedTasks)
    stop.graphDone()
    reprioritize = undefined
    graphOver = true
    // Each task finishes once its save settles (`settledOf`): the list is whole.
    if (unsaved.length > 1) {
      const more = unsaved.slice(1)
      const named = more.slice(0, 5).join(', ') + (more.length > 5 ? ', …' : '')
      warnOf(log)(
        `[vx] cache save failed for ${more.length} more task${more.length === 1 ? '' : 's'}: ${named}`,
      )
    }

    // Which persistent children outlive the graph, and the bounded SIGTERM of
    // the rest, before the summary. Only in the CLI foreground (`options.log
    // === undefined`, signals handled): watch mode and embedders expect run()
    // to return.
    const foreground = options.log === undefined && (options.handleSignals ?? true)
    // An aborted run's children are already being torn down: nothing to
    // hold, but the servers the next cycle keeps. Fail-fast's kill
    // took its servers too: nothing to keep.
    const tornDown = failFast.signal.aborted
    const hold =
      options.handoff?.holdPersistent === true &&
      !tornDown &&
      (!stop.signal.aborted || endsCycle(stop.signal.reason))
    // A stop already signalled every server once and waits out its grace:
    // a SIGTERM here, while a server ran its cleanup, cut it short.
    await Promise.all(servers.stopping)
    // A dependency that failed this cycle keeps a requested server from
    // starting, and is no reason to stop the one already up.
    for (const id of heldBefore.kept.keys())
      if (!keyedHeld.has(id) && outcomes.get(id)?.blockedBy !== undefined)
        keepServer(nodes.get(id)!)
    const spared = new Set(stop.booting)
    if (stop.signal.reason === CYCLE_KEEP_STARTING)
      for (const c of persistentRegistry.values()) if (starting.has(c)) spared.add(c)
    const { keepAlive, crashed: crashedPersistent } = await disposeServers({
      registry: persistentRegistry,
      nodes,
      outcomes,
      keep: (foreground || hold) && !tornDown,
      hold,
      spared,
      keyed: keyedHeld,
      endedBeforeStop: stop.endedBeforeStop,
    })
    if (hold)
      for (const [i, n] of keepAlive.nodes.entries())
        if (holders.has(n.id) && !askedBefore.has(keepAlive.children[i]!)) {
          const before = [...holders].filter((id) => id !== n.id)
          askedBefore.set(
            keepAlive.children[i]!,
            new Map(before.flatMap((id) => (outcomes.has(id) ? [[id, outcomes.get(id)!]] : []))),
          )
        }
    // What a server wrote since ready prints at runEnd, after this: one vx
    // stopped closes `stopped`, not `running`.
    for (const id of servers.released) terminal?.serverStopped(id)
    for (const id of persistentRegistry.keys())
      if (!keepAlive.nodes.some((n) => n.id === id)) terminal?.serverStopped(id)
    // A Ctrl-C stopped the asked-for servers too.
    if (stop.signal.aborted)
      for (const [i, n] of keepAlive.nodes.entries())
        if (hasEnded(keepAlive.children[i]!)) terminal?.serverStopped(n.id)
    // A `setup` hook may have written: what was stat'ed before it proves no hit.
    if (prepared.plugins.some((p) => p.setup !== undefined)) prepared.localCache.memo.dropWarm()

    // A carried server no machine was sent ran nowhere: as one left idle, it has no outcome.
    for (const id of placements.carried) {
      const at = carriedRan.has(id) ? -1 : fold.outcomes.findIndex((o) => o.node.id === id)
      if (at < 0 || fold.outcomes[at]!.status !== 'success') continue
      fold.outcomes.splice(at, 1)
      outcomes.delete(id)
    }

    // A packed hit is kept with the bundle, and a written row is in: neither
    // is a row of the bundle.
    unfold()
    const landed = rows.landed()
    prepared.localCache.memo.dropWarm()
    mark('run graph')

    // Clear the status line for good before the summary prints.
    log.runEnd?.()
    const list = fold.outcomes
    // A platform skip, and a skip it blocked, is no failure: the task is not this machine's.
    // A group an allowed failure blocked is none either: it runs nothing, and
    // `vx run e2e` over an allowed `e2e.*` task would otherwise always fail.
    const allowedIds = new Set(list.filter((o) => o.allowed === true).map((o) => o.node.id))
    const ok =
      list.every(
        (o) =>
          isPassStatus(o.status) ||
          o.allowed === true ||
          (o.status === 'skipped' &&
            (o.otherPlatform !== undefined ||
              (o.blockedBy !== undefined &&
                (placements.otherPlatform.has(o.blockedBy) ||
                  (allowedIds.has(o.blockedBy) && isGroupTask(o.node)))))),
      ) && trailing.lost.length === 0

    // The summary, artifacts and history all exclude groups through
    // `tallyOutcomes`, so each gets the full list.
    const endedAtMs = Math.ceil(wallNow())
    const totalMs = Number(process.hrtime.bigint() - runStartHrTimeNs) / 1_000_000
    // Foreground dev mode: list the persistent tasks still up between the task
    // frames and the footer. A requested server that crashed meanwhile is dead,
    // and the wait below says so.
    const stillUp = keepAlive.nodes.filter((_, i) => !hasEnded(keepAlive.children[i]!))
    if (stillUp.length > 0) {
      const booting = new Set(
        keepAlive.nodes.filter((_, i) => starting.has(keepAlive.children[i]!)),
      )
      for (const line of formatPersistentList(stillUp, colors, booting)) log.status(line)
    }
    // A dependency-only server that died before the graph's end stopped it: the
    // footer counts it failed, this says why. A signal death is named as its
    // exit code, as the keep-alive wait names it.
    for (const c of crashedPersistent) {
      const code = typeof c.code === 'number' ? c.code : signalExitCode(c.code)
      warnOf(log)(`vx: ${c.id} exited with code ${code} before the run stopped it`)
      for (const line of takeExitNotes(persistentRegistry.get(c.id), code)) warnOf(log)(line)
    }
    // Outputs that never came home are not an error, but a silently empty or
    // stale `dist/` would be: name every task whose bytes are still remote.
    const stillDeferred = deferredOutputs.pending()
    if (stillDeferred.length > 0) {
      log.status(
        `  Deferred: left outputs remote${downloadPolicy === 'all' ? '' : ` (--cache-download=${downloadPolicy})`}: ${stillDeferred.join(', ')}`,
      )
    }

    // Optional artifacts: errors are shown but never change the exit code.
    // Written again after the keep-alive wait, whose crash or Ctrl-C is the
    // process's real exit.
    const profile = options.profile
    if (profile !== undefined) {
      try {
        const wrote = await step('vx:profile', () =>
          writeRunProfile({
            target: profile,
            cwd: options.cwd,
            outcomes: list,
            runStartNs: runStartHrTimeNs,
            executors: executors.map(reports.profile),
            spans: runSpans,
          }),
        )
        log.status(`vx: profile written to ${wrote}`)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        warnOf(log)(
          `vx: failed to write profile: ${msg} — the run's verdict stands; fix the path and re-run`,
        )
      }
      try {
        const graph = await step('vx:profile', async () =>
          writeRunGraph({
            target: profile,
            cwd: options.cwd,
            outcomes: list,
            history: await graphHistory(prepared.localCache, prepared.branch(), nodes),
            machines: runMachines(
              executors.map(reports.graph),
              performance.now() - Number(process.hrtime.bigint() - runStartHrTimeNs) / 1e6,
              hostPlatform(),
            ),
          }),
        )
        log.status(`vx: run graph written to ${graph}`)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        warnOf(log)(`vx: failed to write the run graph: ${msg} — the run's verdict stands`)
      }
    }
    // Record the run in one SQLite transaction (one fsync), with the invocation
    // header (`recordRunBundle`). The input-fingerprint rows are saved inside
    // each miss's save transaction, so an all-hit run records nothing extra.
    // The telemetry mirror is built in the same pass, only with a sink.
    const recordsOf = (final: TaskOutcome[], runOk: boolean) =>
      assembleRunRecords({
        outcomes: final,
        runId,
        startedAtMs: endedAtMsAtStart,
        endedAtMs,
        totalMs,
        ok: runOk,
        // `vx last` prints the stored invocation: a secret after `--` is masked
        // here as task output masks it, so cache.db holds no plaintext.
        command: maskInvocation(options.command ?? process.argv.slice(1).join(' ')),
        requestedTasks: options.tasks,
        cachePolicy: formatCachePolicy(policy),
        concurrency,
        flow: options.flow ?? null,
        forwardArgs: options.forwardArgs,
        git: gitContext,
        ci: ciContext,
        host: hostContext,
        withTelemetry: telemetry !== undefined,
        blocks: blocksNow(),
        remoteTraffic: prepared.localCache.traffic.keys,
        landed,
      })
    const records = recordsOf(list, ok)
    const recordHistory = (write: () => void): void => {
      try {
        write()
      } catch (err) {
        // History is observability: a full disk at the very end must not turn a
        // finished run into a stack trace and exit 1.
        const message = err instanceof Error ? err.message : String(err)
        warnOf(log)(`[vx] run history not recorded: ${message} — the verdict above stands`)
      }
    }
    // A foreground server can still fail the run after the cache closes: its
    // history is written once the wait decides, or it recorded `ok` over exit 1
    // and fed the flaky list a pass.
    const historyAfterWait = keepAlive.children.length > 0 && !hold && stop.stoppedBy === undefined
    // The servers this run is done with end now; the kept ones once the wait decides.
    telemetry?.endServers(
      list,
      historyAfterWait ? new Set(keepAlive.nodes.map((n) => n.id)) : undefined,
    )
    // A failed task's output, for `vx last` and an agent (run-failures.ts).
    // A cache directory this user cannot write keeps none of the run's
    // records: the run's one notice said so.
    const keeps = prepared.localCache.readOnlyNotice() === null
    const recordFailures = (
      final: readonly TaskOutcome[],
      into: Cache = prepared.localCache,
    ): void => {
      if (keeps) writeRunFailures(into, runId, final, warnOf(log), workspaceRoot)
    }
    const bundled = stop.stoppedBy === undefined && !historyAfterWait
    if (bundled) {
      stepSync('vx:history', () => {
        recordHistory(() =>
          runHistory(prepared.localCache).recordRunBundle({
            ...records,
            hits: rows.hits(runId, endedAtMsAtStart),
            keyRows,
          }),
        )
        // In the run's own transaction: the close writes none again.
        keyRows.clear()
        recordHistory(() =>
          runHistory(prepared.localCache).recordMeasures([...measured.values()], head),
        )
        recordFailures(list)
      })
    } else if (stop.stoppedBy !== undefined) {
      // Stopped: not a run `vx last` lists, but what finished is measured, or
      // the next run knows none of it.
      const ended = list.filter((o) => o.status !== 'aborted' && o.status !== 'skipped')
      stepSync('vx:history', () => {
        recordHistory(() =>
          runHistory(prepared.localCache).recordRuns(
            recordsOf(ended, false).runs,
            head,
            rows.hits(runId, endedAtMsAtStart),
            keyRows,
          ),
        )
        keyRows.clear()
        recordHistory(() =>
          runHistory(prepared.localCache).recordMeasures([...measured.values()], head),
        )
        recordFailures(ended)
      })
    }
    mark('record history')
    // Drain in-flight prefetches and write-through uploads before closing the
    // cache: a prefetch ingesting into a closed database throws, and local hits
    // never awaited theirs.
    //
    // Before teardownPlugins: the drain pushes bytes through a plugin's layer,
    // and a plugin releasing its client in `teardown()` would silently lose
    // every remote write. A cache layer stays usable until the run's uploads
    // settle. Deferred saves have all settled: the scheduler finishes a task
    // only once its save landed.
    // Not past a cache plugin's teardown, which may take the client the next
    // cycle uploads through, nor with a run record a teardown may read.
    // Nor with a telemetry sink: its summary counts the uploads.
    const later =
      telemetry !== undefined ||
      prepared.plugins.some(
        (p) => p.teardown !== undefined && (p.cache !== undefined || keeper !== undefined),
      )
        ? undefined
        : options.handoff?.uploadsLater
    const stopUploadsAt = later?.stop ?? stop.signal
    await step('vx:uploads', async () => {
      graphDone.resolve()
      await prefetchDone
      // A cancelled CI job's finished tasks were run again by the next one: a
      // stop sends them too, for as long as a CI waits before it kills.
      let late: ReturnType<typeof setTimeout> | undefined
      const bound = (): void => {
        late = setTimeout(() => cache.stopUploads?.(), stoppedUploadsMs())
      }
      if (stopUploadsAt.aborted) bound()
      else stopUploadsAt.addEventListener('abort', bound, { once: true })
      const landing = Promise.all([cache.drainUploads?.(), keeper?.settled()])
        .then(() => {})
        .finally(() => {
          stopUploadsAt.removeEventListener('abort', bound)
          clearTimeout(late)
        })
      if (later === undefined) await landing
      else if (await abortedFirst(landing, later.edited)) {
        handedOn = true
        handOn = (errors) => {
          handOn = undefined
          // Another process's run takes its turn: nothing left here writes in the workspace.
          later.keep(Promise.all([freeRunLock(), landing.then(errors)]).then(closeCache))
        }
      }
    })
    // The run ends once its uploads have: the footer is printed after them, and
    // a slow remote's drain read as no time at all (a 6.4 s run said 3.2 s).
    let runEnd = prepared.hasRemoteLayer
      ? {
          at: Math.ceil(wallNow()),
          totalMs: Number(process.hrtime.bigint() - runStartHrTimeNs) / 1_000_000,
        }
      : { at: endedAtMs, totalMs }
    if (runEnd.at !== endedAtMs && bundled)
      recordHistory(() =>
        runHistory(prepared.localCache).recordRunEnd(runId, runEnd.at, Math.round(runEnd.totalMs)),
      )
    if (keeps) {
      // Beside the run's rows (cache/run-notes.ts); a refused write costs only them.
      try {
        keepRunNotes(indexDb(prepared.localCache), runId, {
          steps: steps.ended,
          warnings: warned.map((w) => Bun.stripANSI(w)),
        })
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        warnOf(log)(
          `[vx] background steps and warnings not kept: ${message} — the verdict above stands`,
        )
      }
    }
    // An upload that failed after the rows went in: its row says so too.
    const lateErrors = (): void => {
      if (
        prepared.localCache.uploads.failed > 0 &&
        stop.stoppedBy === undefined &&
        !historyAfterWait
      )
        recordHistory(() =>
          recordLateRemoteErrors(prepared.localCache, [...records.runs, ...rows.rows()], runId),
        )
    }
    if (!handedOn) lateErrors()
    // A stop passes none (`VxPlugin.teardown`): the run did not reach its end.
    // Only for a teardown, its tasks built only when one reads them.
    const report =
      stop.stoppedBy === undefined && prepared.plugins.some((p) => p.teardown !== undefined)
        ? frozenReport(list, { runId, commit: head.commitSha, ciRun: ciContext, ok }, keeper)
        : undefined
    // Hand the summary to the telemetry sinks and drain them, only with a sink.
    // Crash-isolated, so a faulty sink cannot fail the run. After the upload
    // drain, so the summary says what uploads moved.
    const sinks = telemetry
    // At the graph's end, or with `after` once a kept server's wait has
    // decided: its outcome changed in place, so its records are built again.
    const summarize = async (
      final: TaskOutcome[],
      runOk: boolean,
      after?: { at: number; totalMs: number },
    ): Promise<void> => {
      if (sinks === undefined || runContextRecord === undefined) return
      sinks.endServers(final)
      const ended = after ?? runEnd
      const timed = after === undefined ? step : undefined
      const tasks =
        after === undefined ? records.telemetryTasks : recordsOf(final, runOk).telemetryTasks
      const summary = assembleRunSummary(runContextRecord, tasks, {
        startedAt: endedAtMsAtStart,
        endedAt: ended.at,
        totalDurationMs: Math.round(ended.totalMs),
        exitOk: runOk,
        // As the terminal counts them: `1 aborted · 1 not run`.
        abortedCount: tasks.filter((t) => t.status === 'aborted').length,
        ...(() => {
          const notRun = final
            .filter((o) => neverStarted(o) && !isGroupTask(o.node))
            .map((o) => o.node.id)
          return { notRunCount: notRun.length, notRun }
        })(),
        stages: stageTimes(),
        uploads: prepared.localCache.uploads,
        machines: executors.flatMap(reports.machines),
        idealMs: executors.map(reports.idealMs).find((ms) => ms !== undefined),
        advice: executors.flatMap(reports.advice),
      })
      // A sink may print (a one-line run report): with the live region up it
      // wrote onto the region's last row, and the next draw erased it.
      const release = terminal?.holdStatus()
      try {
        sinks.emitSummary(summary)
        await sinks.flush(timed)
      } finally {
        release?.()
      }
    }
    // A kept server can still fail the run in the wait below: its summary goes
    // out once the wait decides, or sinks read a pass over exit 1.
    if (!historyAfterWait) await summarize(list, ok)
    // The footer is printed after the flush too: a slow collector's 3 s read
    // as no time. The summary just sent cannot count its own flush.
    if (sinks !== undefined && !historyAfterWait) {
      runEnd = {
        at: Math.ceil(wallNow()),
        totalMs: Number(process.hrtime.bigint() - runStartHrTimeNs) / 1_000_000,
      }
      if (bundled)
        recordHistory(() =>
          runHistory(prepared.localCache).recordRunEnd(
            runId,
            runEnd.at,
            Math.round(runEnd.totalMs),
          ),
        )
    }
    // Each plugin's teardown, crash-isolated and time-bounded, after the drains
    // above; other exits reach it through `teardown`. Output-directory
    // snapshots first (miss-save.ts).
    await step('vx:snapshots', async () => recordOutputDirSnapshots(cache, await snapshotsLeft()))
    mark('output dir snapshots')
    // A plugin hears the run until its teardown and nothing after, or its
    // handlers heard a kept server through the whole wait. Idempotent.
    disposePlugins?.()
    telemetry?.dispose()
    await teardown(undefined, report)
    await bundling
    liveOutlivesLock = keepAlive.children.length > 0 && !hold
    if (handedOn) handOn?.(lateErrors)
    else await step('vx:close', closeCache)
    mark('close')
    printTimings()

    // Tear down SRT's network bridge and (macOS) log monitor, or the next run
    // inits on stale proxies. No-op with no sandboxed task.
    await step('vx:sandbox', async () => {
      await prewarming
      if (sandboxArmer?.armed) {
        try {
          await resetSandbox()
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          warnOf(log)(`vx: sandbox cleanup failed: ${msg} — the run's verdict stands`)
        }
      }
    })

    // The footer is the run's last word, printed once history, uploads,
    // teardown and the sandbox reset are done, so their warnings land above it.
    // Only a kept server's output follows. It replaces the live region in
    // place.
    log.runDone?.()
    if (options.handoff?.summaryTable === true)
      for (const line of formatOutcomeTable(list, colors)) log.status(line)
    // A stopped run keeps the tasks that ended under its id, which `vx last
    // <id> --log` and `vx why --run` open: the footer names it as any run's.
    // One stopped before any task ended keeps nothing: its id answered "no
    // recorded run".
    const keptNothing =
      stop.stoppedBy !== undefined &&
      !list.some((o) => o.status !== 'aborted' && o.status !== 'skipped' && !isGroupTask(o.node))
    // A pipe with no colour gets no meters: their counts say it all.
    const meters = options.log !== undefined || colors.enabled || process.stdout.isTTY === true
    const footerContext = {
      ...runContext,
      ...(meters ? {} : { meters: false }),
      ...(keptNothing ? { runId: undefined } : {}),
    }
    if (options.footer !== false)
      for (const line of formatRunSummary(list, runEnd.totalMs, colors, footerContext))
        log.status(line)

    // A requested persistent task (dev server, watcher): the run is done in
    // every bookkeeping sense but the server is the point, so stay in the
    // foreground until one of them exits. Ctrl-C hits the process group; a
    // crash ends the session, the others are torn down (SIGTERM, grace,
    // SIGKILL), and a non-zero exit fails the run, so `vx run dev` in a script
    // fails when its server fell over. One line names the server that ended it
    // and its code: the summary said `success`.
    if (keepAlive.children.length > 0 && hold) {
      return {
        ok,
        outcomes: list,
        persistent: holdServers(keepAlive, {
          forwardArgs: options.forwardArgs,
          outOf: serverOut.outOf,
          keyOf: (id) => (outrun.has(id) ? undefined : outcomes.get(id)?.hash),
          // `vx watch dev | head`: the reader's EPIPE stops the watch as this
          // run prints its "running" list, and the kill it sends is no crash.
          stopped: () => stop.signal.aborted && !endsCycle(stop.signal.reason),
          spared,
        }),
      }
    }
    if (keepAlive.children.length > 0) {
      const first = await sessionEnd(keepAlive)
      const node = keepAlive.nodes[first.i]!
      // Only the ones still up are stopped: a kept server already dead was
      // counted as one.
      const others = keepAlive.children.filter((c, j) => j !== first.i && !hasEnded(c)).length
      // The server that ended the session on its own, not cleanly, failed.
      // A stop's own kill is no crash: the user ended the session. Failed
      // before the line naming it: under errors-only that prints its tail.
      const crashed = !stop.signal.aborted && first.code !== 0
      if (crashed) failServer(outcomes, node.id, first.code, keepAlive.children[first.i])
      // Not when the run was stopped: the user ended the server, and "exited
      // with code 130" read as a crash.
      if (!stop.signal.aborted) {
        warnOf(log)(
          `vx: ${node.id} exited with code ${first.code}` +
            (others > 0
              ? `; stopping ${others} other persistent task${others === 1 ? '' : 's'}`
              : ''),
        )
        for (const line of takeExitNotes(keepAlive.children[first.i], first.code)) warnOf(log)(line)
      }
      // Under a stop the abort is already sending its signal: a second SIGTERM
      // in the grace cut short a graceful shutdown.
      if (stop.signal.aborted) await stop.aborting?.catch(() => {})
      else await terminateChildren(() => keepAlive.children)
      if (historyAfterWait) {
        recordHistory(() => {
          // A writer's open: another vx version may have reset the index
          // to its schema during the session, and a mismatch resets silently.
          const local = new Cache(prepared.cacheDir, undefined, prepared.workspaceRoot)
          try {
            runHistory(local).recordRunBundle({
              ...recordsOf(list, ok && !crashed),
              hits: rows.hits(runId, endedAtMsAtStart),
            })
            runHistory(local).recordMeasures([...measured.values()], head)
            recordFailures(list, local)
          } finally {
            local.close()
          }
        })
        // After the footer and teardown: no step line. A stop reads as one
        // anywhere: the servers it took down are aborted; history keeps them as
        // a dev session's usual end.
        const stopped = stop.signal.aborted
        const told = stopped
          ? list.map((o) =>
              keepAlive.nodes.some((n) => n.id === o.node.id) && isPassStatus(o.status)
                ? ({
                    ...o,
                    status: 'aborted',
                    exitCode:
                      typeof first.code === 'number' ? first.code : signalExitCode(first.code),
                  } as AbortedOutcome)
                : o,
            )
          : list
        await summarize(told, ok && !crashed && !stopped, {
          at: Math.ceil(wallNow()),
          totalMs: Number(process.hrtime.bigint() - runStartHrTimeNs) / 1_000_000,
        })
      }
      return { ok: ok && !crashed, outcomes: list }
    }

    return { ok, outcomes: list }
  } finally {
    // Idempotent. Every call between the ticker's start and runEnd is
    // crash-isolated today, so this is the floor for a throw a later change
    // adds.
    log.runEnd?.()
    log.runDone?.()
    unfold()
    live?.unlisten()
    live?.dispose()
    stop.detach()
    // A probe past its task's timeout runs on until here: a `vx watch` cycle
    // left each one it timed out under the long-lived process.
    stopRuntimeProbes(hashCache.runtime, hashCache.workspaceRuntime)
    // Plugins installed at the top of run() get their bus subscriptions
    // released here. Idempotent; safe even if installPlugins threw.
    disposePlugins?.()
    telemetry?.dispose()
    for (const { child } of options.handoff?.keep?.servers.values() ?? [])
      if (hasEnded(child)) forgetServer(child)
    // No-op after the normal path's teardown; on a throw, the only one.
    await teardown()
    // No-op after the normal close. On a throw this is the only close, and it
    // must not throw itself, or it replaces the real error. Uploads are not
    // drained: they hold no database state, and a wedged remote would turn a
    // failing run into a hanging one.
    try {
      if (handedOn) handOn?.()
      else await closeCache()
    } catch {
      // teardown must not throw on the way out
    }
    await stop.aborting?.catch(() => {})
    leaveRoot()
    // Last: a process signal waits for this before it exits.
    stop.left()
  }
}

/** Whether `signal` aborted before `work` settled. */
async function abortedFirst(work: Promise<void>, signal: AbortSignal): Promise<boolean> {
  const { promise, resolve } = Promise.withResolvers<boolean>()
  const onAbort = (): void => resolve(true)
  // After a turn, so work with nothing left to do wins over a signal long aborted.
  if (signal.aborted) setImmediate(onAbort)
  else signal.addEventListener('abort', onAbort, { once: true })
  try {
    return await Promise.race([work.then(() => false), promise])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

/**
 * Where each server's output goes. A cell of its own per server: a later
 * watch cycle that keeps the server points it at that cycle's bus
 * (`RunHandoff.keep`). What a server writes between ready and its logged
 * outcome is held, in its cell, for one ready only in a later cycle: renderers keep pre-outcome output for a frame a ready
 * server never prints, so its first lines were lost.
 */
function serverOutputs(bus: EventBus, log: Logger) {
  const outs = new Map<string, ServerOut>()
  return {
    log(id: string): Logger {
      const out: ServerOut = { bus }
      outs.set(id, out)
      const emit = (event: RunEvent): void => {
        if (out.sinceReady === undefined) out.bus.emit(event)
        else out.sinceReady.push(event)
      }
      return {
        ...log,
        taskStdout: (node, chunk) => emit({ kind: 'task:stdout', node, chunk }),
        taskStderr: (node, chunk) => emit({ kind: 'task:stderr', node, chunk }),
      }
    },
    /** The server matched `readyWhen`: what it writes now waits for its outcome. */
    ready(id: string): void {
      const out = outs.get(id)
      if (out !== undefined) out.sinceReady = []
    },
    /** Its outcome is logged: what it held goes out. */
    release(id: string): void {
      const out = outs.get(id)
      const held = out?.sinceReady
      if (out === undefined || held === undefined) return
      delete out.sinceReady
      for (const event of held) out.bus.emit(event)
    },
    /** A server an earlier run held writes through its own cell. */
    adopt(id: string, out: ServerOut): void {
      outs.set(id, out)
    },
    outOf: (id: string): ServerOut => outs.get(id) ?? { bus },
  }
}

/**
 * The summary of a run with nothing to run, or undefined. A requested name
 * that matched no project fails the whole run, even when others resolved: a
 * CI job that renames a task must go red, not silently stop running it. The
 * caller prints the refusal on stderr; as a status line it reached stdout and
 * whatever a script piped there.
 */
async function nothingToRun(
  prepared: PreparedRun,
  options: CoreRunOptions,
  log: Logger,
): Promise<RunSummary | undefined> {
  if (prepared.unresolvedTasks.length > 0) {
    const refused = `no projects declare task(s): ${prepared.unresolvedTasks.join(', ')}.${await unresolvedHint(prepared, options.projects, options.handoff?.selectedByFilter === true)}`
    return { ok: false, outcomes: [], refused }
  }
  if (prepared.empty === 'none-affected') {
    log.status(noneAffected(prepared, options))
    return { ok: true, outcomes: [] }
  }
  if (prepared.empty === null) return undefined
  // `no-tasks-declared` is almost always a CI typo: a clear message and exit
  // 1. `empty-graph` is defensive, unreachable today.
  const refused =
    prepared.empty === 'no-tasks-declared'
      ? `no projects declare task(s): ${options.tasks.join(', ')}.${elsewhereHint(
          prepared.declaredElsewhere,
          true,
          options.projects,
          prepared.projects,
          options.handoff?.selectedByFilter === true,
        )}${initHint(prepared)}`
      : 'no tasks to run.'
  return { ok: false, outcomes: [], refused }
}

/** Whether a task may write outside its own project. */
function writesElsewhere(exec: TaskNode['config']['exec']): boolean {
  if (exec === undefined) return false
  const allow = exec.sandbox?.allow
  return (
    exec.sandbox === undefined ||
    allow?.writeRoot === true ||
    (allow?.write ?? []).some((g) => /^(?:\/|~|\.\.(?:\/|$))/.test(path.posix.normalize(g)))
  )
}

/** Why an `--affected` run has nothing to run, said alike by the run and its `--dry` plan. */
function noneAffected(prepared: PreparedRun, options: CoreRunOptions): string {
  // A changed project declares the task, so `--affected`'s task walk is
  // what left nothing (affected-tasks.ts), not the scope.
  const inScope = new Set(options.projects ?? [])
  const reachedNone =
    options.affected !== undefined &&
    [...prepared.projects.values()].some(
      (p) =>
        inScope.has(p.name) && options.tasks.some((t) => declaredTask(p.config, t) !== undefined),
    )
  return reachedNone
    ? `Nothing affected: the change reaches no ${options.tasks.join(', ')} task.`
    : `No affected project declares task(s): ${options.tasks.join(', ')}.`
}

/**
 * One line when a policy (flag or workspace `cache.policy`) names the remote
 * cache and no plugin supplies one; `--dry` gets it too.
 */
function warnNoRemote(prepared: PreparedRun, options: CoreRunOptions, log: Logger): void {
  if (prepared.hasRemoteLayer) return
  const remoteNamed =
    options.handoff?.remoteRequested ??
    (options.cache === undefined &&
    options.cacheFlags?.noCache !== true &&
    namesRemote(prepared.workspaceConfig?.cache?.policy)
      ? 'cache.policy'
      : undefined)
  if (remoteNamed === undefined) return
  warnOf(log)(
    `vx: ${remoteNamed} named the remote cache, but no cache plugin in .vx/workspace.* supplies one — the remote axes are off for this run`,
  )
}

/**
 * Planning mode (`--dry`): the same setup as `run()`, stopping short of
 * execution, returning a `RunPlan` predicting each task's hit or miss.
 *
 * Side effects: only `inputs.runtime` probes, which keys need. With no remote
 * the cache opens read-only; with one, remote hits found are kept for the next
 * run. Probing is the byte-free `cache.has()`: no download, ingest or
 * `accessed_at` bump.
 */
export async function planRun(options: RunOptions): Promise<RunPlan> {
  return planCore(options)
}

/** `planRun` as vx's CLI calls it, with its hand-off. */
export async function planCore(options: CoreRunOptions): Promise<RunPlan> {
  refuseRunOptions(options)
  // The plan is the product and goes to stdout (`--dry --format json` is parsed): what a
  // stage says on the way goes to stderr.
  const log = options.log ?? defaultLogger(undefined, undefined, process.stderr)
  const reasons = new Map<string, AffectedReason>()
  const prepared = await prepareRunLocked(
    { ...options, handoff: { ...options.handoff, affectedReasons: reasons } },
    log,
    undefined,
    false,
    true,
  )
  // A plan runs no task: what lies behind a link holds for all of it.
  const linksRead = readLinksOnce(prepared.workspaceRoot)
  try {
    options = withRunSettings(options, prepared.workspaceConfig)
    setRunProbes(prepared.hashCache, options.timeout, warnOf(log))
    if (prepared.unresolvedTasks.length > 0) {
      return {
        tasks: [],
        unresolvedTasks: prepared.unresolvedTasks,
        unresolvedHint: await unresolvedHint(
          prepared,
          options.projects,
          options.handoff?.selectedByFilter === true,
        ),
      }
    }
    if (prepared.empty === 'no-tasks-declared' && prepared.declaredElsewhere.length > 0) {
      return {
        tasks: [],
        unresolvedTasks: prepared.declaredElsewhere,
        unresolvedHint: elsewhereHint(
          prepared.declaredElsewhere,
          true,
          options.projects,
          prepared.projects,
          options.handoff?.selectedByFilter === true,
        ),
      }
    }
    if (prepared.empty === 'none-affected')
      return { tasks: [], noneAffected: noneAffected(prepared, options) }
    if (prepared.empty !== null) return { tasks: [] }
    warnNoRemote(prepared, options, log)
    // The plan orders nothing, but it refuses what the run would refuse.
    await prepared.priorities()
    terminalHolders(prepared.nodes, options.tty === true)
    // Its own mark: the plan's work was booked under `close` and read as 105 ms
    // of closing a cache.
    const policy = effectiveCachePolicy(prepared.cachePolicy, prepared.hasRemoteLayer)
    const planned = await plan({
      nodes: prepared.nodes,
      workspaceRoot: prepared.workspaceRoot,
      cache: prepared.cache,
      cachePolicy: policy,
      forwardArgs: options.forwardArgs,
      nestedDirsByProject: prepared.nestedDirsByProject,
      gitFilesCache: prepared.gitFilesCache,
      hashCache: prepared.hashCache,
      concurrency: options.concurrency ?? machineParallelism(),
      // The same history p50s the predictive scheduler reads, folded into the
      // plan with a predicted wall clock. `--dry` is an explicit inspection, so
      // the read is fine here.
      history: new LocalHistoryProvider(
        indexDb(prepared.localCache),
        undefined,
        prepared.branch(),
        taskDefinitions(prepared.nodes.values()),
      ),
      // Placement by the run's rules, shown only with more than one executor.
      // Resolving executors is the factory call `prepareRun` already makes, so
      // planning gains no new side effect.
      ...(await planExecutorOf(prepared, log, options.download ?? 'all', detectCi(process.env).ci)),
      ...(await planRestorable(prepared, policy, options.forwardArgs)),
    })
    mark('plan')
    for (const t of planned.tasks) {
      const why = reasons.get(t.node.id)
      if (why !== undefined) t.affected = why
    }
    return planned
  } finally {
    linksRead()
    // The plan called the cache and executor factories; teardown releases what
    // they opened, as a run's end does.
    stopRuntimeProbes(prepared.hashCache.runtime, prepared.hashCache.workspaceRuntime)
    await teardownPlugins(prepared.plugins, warnOf(log))
    prepared.cache.close()
    // The same table a run prints: a dry run profiles the prepare stages on a
    // repo with no install or cache.
    mark('close')
    printTimings()
  }
}

/**
 * What the run's short-circuit would restore, so the plan can tell a server
 * nobody needs (every dependant a local hit, never spawned) from one that
 * starts. The run's own gates, asked only when a server could idle.
 */
async function planRestorable(
  prepared: PreparedRun,
  policy: CachePolicy,
  forwardArgs: readonly string[] | undefined,
): Promise<Pick<PlanArgs, 'restorable' | 'lateHits'>> {
  const { nodes } = prepared
  const serves = [...nodes.values()].some(
    (n) => n.config.exec?.persistent !== undefined && !n.requested && n.surfaced !== true,
  )
  if (!serves || !shouldShortCircuit(nodes, policy)) return {}
  const keptOut = restoreTierExclusions(nodes, prepared.workspaceRoot)
  const keyArgs = {
    nodes,
    cache: prepared.cache,
    workspaceRoot: prepared.workspaceRoot,
    claimedFiles: prepared.fingerprintWatch.names,
    forwardArgs,
    nestedDirsByProject: prepared.nestedDirsByProject,
    gitFilesCache: prepared.gitFilesCache,
    hashCache: prepared.hashCache,
  }
  const stable = new Set((await deriveStableKeys(keyArgs)).map((k) => k.node.id))
  return {
    restorable: new Set([...stable].filter((id) => !keptOut.has(id))),
    lateHits: (restoreTier) =>
      lateHits(keyArgs, prepared.cache, restoreTier, (id) => stable.has(id)),
  }
}

const LOCK_HINT = ' A run reads the lock: after editing a vx.config, run `vx lock`.'

/**
 * The names a project outside the run's selection declares, and how to
 * reach them; `lock` adds that a task just added to a selected project's
 * config is declared only outside the selection until `vx lock`.
 */
function elsewhereHint(
  names: readonly string[],
  lock: boolean,
  selected: readonly string[] | undefined,
  projects: ReadonlyMap<string, ProjectEntry>,
  byFilter: boolean,
): string {
  if (names.length === 0) return ''
  const own = ownDefaultBuild(names, selected, projects)
  const reach = byFilter
    ? 'widen --filter to include them, or drop it'
    : 'pass --all, or a --filter that includes them'
  return ` Only projects outside the selection declare ${names.join(', ')} — ${reach}.${own}${lock && own === '' ? LOCK_HINT : ''}`
}

/**
 * Why a selected project with a build does not run it: the build is the default
 * one, which no bare name takes.
 */
function ownDefaultBuild(
  names: readonly string[],
  selected: readonly string[] | undefined,
  projects: ReadonlyMap<string, ProjectEntry>,
): string {
  if (selected === undefined || !names.includes('build')) return ''
  const own = selected.filter((p) => isDefaultBuild(projects.get(p)?.config.tasks?.['build']))
  if (own.length === 0) return ''
  const one = own.length === 1
  return ` ${own.join(', ')} declare${one ? 's' : ''} no build of ${one ? 'its' : 'their'} own: \`vx show\` counts ${one ? 'its' : 'their'} default build, which a bare name does not run.`
}

/**
 * What follows "no projects declare task(s): …": where the name is, its
 * nearest spelling, and, with neither, the lock a run reads its configs
 * from: a task just added to a vx.config is not in it until `vx lock`.
 */
async function unresolvedHint(
  prepared: {
    workspaceRoot: string
    unresolvedTasks: readonly string[]
    hintProjects: ReadonlyMap<string, ProjectEntry>
    declaredElsewhere: readonly string[]
    anyProjectConfig: boolean
    taskless: (name: string) => boolean
    projects: ReadonlyMap<string, ProjectEntry>
  },
  selected: readonly string[] | undefined,
  byFilter: boolean,
): Promise<string> {
  const elsewhere = elsewhereHint(
    prepared.declaredElsewhere,
    false,
    selected,
    prepared.projects,
    byFilter,
  )
  const near = didYouMean(
    prepared.unresolvedTasks,
    prepared.hintProjects,
    prepared.declaredElsewhere,
    prepared.taskless,
    prepared.workspaceRoot,
    selected ?? [...prepared.projects.keys()],
    byFilter,
    prepared.projects,
  )
  const init = initHint(prepared)
  // Beside `--all` too: a task just added to the selected project's config
  // is declared only outside the selection until `vx lock`.
  const lock =
    init === '' &&
    !near.startsWith(' Did you mean') &&
    !near.includes(NO_TASK) &&
    !near.includes(' is a project: ') &&
    ownDefaultBuild(prepared.declaredElsewhere, selected, prepared.projects) === ''
      ? LOCK_HINT
      : ''
  return `${elsewhere}${near}${init}${lock}`
}

/** The first run, told apart from a typo: the lock holds no project. Error path only. */
function initHint(prepared: { anyProjectConfig: boolean }): string {
  return prepared.anyProjectConfig ? '' : ` ${EMPTY_LOCK}.`
}

// The state right after `vx init`: the lock is current, so the lock hint
// alone sent a new user to a command that changed nothing.
const NO_TASK =
  'No project declares a task yet: add one under `tasks` in a vx.config, then run `vx lock`.'

/**
 * A typo's nearest declared name within two edits, so the message names the
 * fix. A bare name matches every declared task; `pkg#task` matches project
 * names first, then that project's tasks, so the hint runs.
 */
function didYouMean(
  unresolved: readonly string[],
  projects: ReadonlyMap<string, ProjectEntry>,
  elsewhere: readonly string[],
  taskless: (name: string) => boolean,
  root: string,
  selected?: readonly string[],
  byFilter = false,
  loaded: ReadonlyMap<string, ProjectEntry> = projects,
): string {
  // A default `build` is no declared task: no match, menu item or hint
  // (`p#build` would be refused).
  const tasksOf = (p: ProjectEntry | undefined): string[] =>
    Object.entries(p?.config.tasks ?? {})
      .filter(([, c]) => !isDefaultBuild(c))
      .map(([t]) => t)
  const allTasks = new Set<string>()
  for (const p of projects.values()) for (const t of tasksOf(p)) allTasks.add(t)
  // With nothing near, the list is of what this run could take: the loaded
  // projects' tasks, or every task when they declare none.
  const here = new Set<string>()
  for (const p of loaded.values()) for (const t of tasksOf(p)) here.add(t)
  const listable = here.size > 0 ? here : allTasks
  // A Set: two typos of the same task hint it once, not once per typo.
  const hints = new Set<string>()
  // A typo past two edits named nothing to pick from: with no near name, say
  // what exists instead.
  const lists = new Set<string>()
  for (const spec of unresolved) {
    const at = spec.indexOf('#')
    if (at < 0) {
      // A project's name where a task goes (`vx run lib`): it listed every
      // task and said to run `vx lock`.
      const named = projectNamed(spec, projects)
      const own = named === undefined ? [] : tasksOf(projects.get(named))
      if (own.length > 0) {
        lists.add(
          `${named} is a project: name one of its tasks, as ${own
            .slice(0, 3)
            .map((t) => `${named}#${t}`)
            .join(', ')}.`,
        )
        continue
      }
      const look = otherForm(spec, allTasks)
      if (look !== undefined) {
        lists.add(lookAlike(spec, 'the task', look))
        continue
      }
      const t = nearest(spec, allTasks)
      if (t !== undefined) {
        hints.add(t)
        // The nearest name may be declared only outside the selection: a
        // run of it would be refused in turn.
        if (selected !== undefined && !selected.some((p) => tasksOf(projects.get(p)).includes(t)))
          lists.add(
            `Only projects outside the selection declare ${t} — ${byFilter ? 'widen --filter to include them, or drop it' : 'pass --all, or a --filter that includes them'}.`,
          )
      }
      // A name outside the selection is already said, with `--all`.
      else if (allTasks.size > 0 && !elsewhere.includes(spec)) {
        lists.add(`Tasks: ${listed(listable)}.`)
      } else if (allTasks.size === 0 && elsewhere.length === 0) lists.add(NO_TASK)
      continue
    }
    let [proj, task] = [spec.slice(0, at), spec.slice(at + 1)]
    // `//` is two edits from any two-letter name: it hinted `ui#build`. With
    // a root project, `//` is it: `//#tset` said the root is no project.
    if (proj === '//') {
      const rootName = [...projects.values()].find(
        (p) => path.resolve(root, p.dir) === path.resolve(root),
      )?.name
      if (rootName === undefined) {
        lists.add(
          '`//` is the workspace root, which is no project here: add a vx.config there with that task and run `vx lock`.',
        )
        continue
      }
      proj = rootName
    }
    // `*` is one edit from any one-letter name and two from `ui`: `*#lint`
    // hinted `ui#lint`, though the user meant every project.
    if (!isLiteralPattern(proj) && !projects.has(proj)) {
      lists.add(
        `\`${spec}\` names one project, not a pattern: run \`${task}\` with --filter '${proj}' instead.`,
      )
      continue
    }
    if (taskless(proj)) {
      lists.add(
        `${proj} has no vx config, and no configured project depends on it: it has no tasks.`,
      )
      continue
    }
    if (!projects.has(proj)) {
      // NFC typed, NFD on disk (or back): two edits apart, so no hint, and
      // the list named the project exactly as typed.
      const form = [...projects.keys()].find((n) => n.normalize('NFC') === proj.normalize('NFC'))
      if (form !== undefined) {
        lists.add(
          `${proj} is not the project ${form}, though they look the same: the two are written in different Unicode forms (NFC and NFD). Set \`name\` in its vx.config to the form you type.`,
        )
        continue
      }
      // A project's directory first: by edit distance, `p/a` hinted `p/b`.
      const p =
        projectNamed(proj, projects) ??
        projectAtDir(proj, root, projects.values()) ??
        nearest(proj, projects.keys())
      if (p !== undefined) {
        const tasks = tasksOf(projects.get(p))
        const t = tasks.includes(task) ? task : nearest(task, tasks)
        if (t !== undefined) hints.add(`${p}#${t}`)
        else lists.add(`No project is named ${proj}; ${p}'s tasks: ${listed(tasks)}.`)
      } else if (projects.size > 0) {
        lists.add(`No project is named ${proj}; projects: ${listed(projects.keys())}.`)
      }
      continue
    }
    const look = otherForm(task, tasksOf(projects.get(proj)))
    if (look !== undefined) {
      lists.add(lookAlike(task, `${proj}'s task`, look))
      continue
    }
    const t = nearest(task, tasksOf(projects.get(proj)))
    if (t !== undefined) hints.add(`${proj}#${t}`)
    else if (tasksOf(projects.get(proj)).length > 0) {
      lists.add(`${proj}'s tasks: ${listed(tasksOf(projects.get(proj)))}.`)
    }
  }
  return (
    (hints.size === 0 ? '' : ` Did you mean ${[...hints].join(', ')}?`) +
    [...lists].map((l) => ` ${l}`).join('')
  )
}

/** The name in `names` that `typed` is in its other Unicode form (NFC typed, NFD declared, or back). */
function otherForm(typed: string, names: Iterable<string>): string | undefined {
  const want = typed.normalize('NFC')
  for (const n of names) if (n !== typed && n.normalize('NFC') === want) return n
  return undefined
}

// Two edits apart, so no near-name hint, and the list named it exactly as typed.
const lookAlike = (typed: string, what: string, form: string): string =>
  `${typed} is not ${what} ${form}, though they look the same: the two are written in different Unicode forms (NFC and NFD).`

/**
 * The project a typed name means: itself, else the one project whose scoped
 * name ends in it (`cart` for `@nx-example/cart`).
 */
export function projectNamed(
  typed: string,
  projects: ReadonlyMap<string, ProjectEntry>,
): string | undefined {
  if (projects.has(typed)) return typed
  if (typed.includes('/')) return undefined
  const scoped = [...projects.keys()].filter((n) => n.startsWith('@') && n.endsWith(`/${typed}`))
  return scoped.length === 1 ? scoped[0] : undefined
}

/**
 * The project whose directory a typed name is, relative to the workspace
 * root, as `--filter p/a` reads it: `alpha` for `p/a`.
 */
export function projectAtDir(
  typed: string,
  root: string,
  projects: Iterable<{ name: string; dir: string }>,
): string | undefined {
  const dir = path.resolve(root, typed)
  for (const p of projects) if (path.resolve(p.dir) === dir) return p.name
  return undefined
}

/** The executed, keyed outcomes of a run — what flakiness is judged on. */
function flakyCandidates(outcomes: readonly TaskOutcome[]): FlakyCandidate[] {
  const out: FlakyCandidate[] = []
  for (const o of outcomes) {
    if (o.status !== 'success' && o.status !== 'failed') continue
    // "Same inputs, failed after passing" needs declared inputs: a task without
    // `cache: true` runs every time, and one bad network day would read as a
    // flake for thirty days. Groups do no work.
    if (o.hash === undefined || o.node.config.cache !== true || isGroupTask(o.node)) continue
    // Behind a failed dependency the outcome is not the key's: a later failure
    // relapsing from it would read as a flake.
    // Nor when the command never ran, or on other bytes than its key names.
    if (o.taintedBy !== undefined || !observesKey(o)) continue
    out.push({
      project: o.node.projectName,
      task: o.node.taskName,
      hash: o.hash,
      status: o.status,
      attempts: o.attempts?.count ?? 1,
    })
  }
  return out
}

/** `dir` with its links resolved; as written when it is gone (a stale marker). */
function canonical(dir: string): string {
  try {
    return realpathSync(dir)
  } catch {
    return path.resolve(dir)
  }
}

/**
 * What each executor reports, read through its `distribution` hooks. A report
 * that throws or has the wrong shape is left out, and a throw is said once:
 * isolated, it was dropped with nothing said, a summary short its machines.
 */
function executorReports(warn: (line: string) => void) {
  const said = new Set<string>()
  const ask = <T>(
    e: TaskExecutor,
    what: string,
    read: () => unknown,
    shape: (v: unknown) => T,
    none: T,
  ): T => {
    try {
      return shape(read())
    } catch (err) {
      const k = `${e.name}\0${what}`
      if (!said.has(k)) {
        said.add(k)
        warn(`[vx] ${executorLabel(e)}: ${what}() threw: ${thrownMessage(err)} — left out`)
      }
      return none
    }
  }
  const list = <T>(v: unknown): readonly T[] => (Array.isArray(v) ? v : [])
  return {
    footer: (e: TaskExecutor): (readonly [string, ui.Inline])[] =>
      ask(
        e,
        'footer',
        () => e.distribution?.footer?.(),
        (rows) =>
          list<unknown>(rows).filter(
            (r): r is readonly [string, ui.Inline] =>
              Array.isArray(r) &&
              typeof r[0] === 'string' &&
              (typeof r[1] === 'string' || (typeof r[1] === 'object' && r[1] !== null)),
          ),
        [],
      ),
    /** Its `--profile` events. */
    profile: (e: TaskExecutor): readonly Record<string, unknown>[] =>
      ask(
        e,
        'profile',
        () => e.distribution?.profile?.(),
        (events) =>
          list<unknown>(events).filter(
            (x): x is Record<string, unknown> => typeof x === 'object' && x !== null,
          ),
        [],
      ),
    graph: (e: TaskExecutor): DistributionGraph | undefined =>
      ask(
        e,
        'graph',
        () => e.distribution?.graph?.(),
        (g) => {
          if (g === undefined) return undefined
          if (!isDistributionGraph(g))
            throw new Error('not a DistributionGraph (max, sizes, workers of finite numbers)')
          return g
        },
        undefined,
      ),
    machines: (e: TaskExecutor): readonly MachineReport[] =>
      ask(e, 'machines', () => e.distribution?.machines?.(), list<MachineReport>, []),
    advice: (e: TaskExecutor): readonly WorkerAdvice[] =>
      ask(e, 'advice', () => e.distribution?.advice?.(), list<WorkerAdvice>, []),
    idealMs: (e: TaskExecutor): number | undefined =>
      ask(
        e,
        'idealMs',
        () => e.distribution?.idealMs?.(),
        (ms) =>
          typeof ms === 'number' && Number.isFinite(ms) && ms >= 0 ? Math.round(ms) : undefined,
        undefined,
      ),
    /** Where `e` says a task runs, or `null` while it waits. */
    where: (e: TaskExecutor, id: string): string | null | undefined =>
      ask(
        e,
        'running',
        () => e.distribution?.running?.(id),
        (w) => (w === null ? null : typeof w === 'string' && w !== '' ? w : undefined),
        undefined,
      ),
  }
}

/**
 * The refusal of a task whose command re-enters `vx run`, `vx pipeline` or
 * `vx watch` in this workspace, or undefined: reaching the same task again
 * forks runs until the machine gives out, and otherwise (`ci` shelling out
 * to `vx run lint`) the nested run escapes the schedule, the concurrency
 * budget and the task's key. The markers `taskEnv` sets on every child name
 * the task. Roots compare canonical (symlinked cwd, macOS /var/folders);
 * empty is unset. `vx watch` asks before its first run: a refusal there was
 * a failed cycle, and the watch held its task open forever.
 */
export function nestedRunRefusal(workspaceRoot: string, verb: string): UserError | undefined {
  const task = ownRunTask(workspaceRoot)
  if (task === undefined) return undefined
  return new UserError(
    `task ${task} runs \`${verb}\` inside its own workspace: a nested run is invisible to the outer graph (its tasks escape the schedule, the concurrency budget and the cache key) and a loop back to this task forks without bound. Declare what it needs with dependsOn instead.`,
  )
}

/**
 * The task (`project#task`, or `<unknown>`) this process runs under when a
 * run on `workspaceRoot` started it, else undefined: one workspace holds
 * one run at a time, so a run there is the task's own.
 */
export function ownRunTask(workspaceRoot: string): string | undefined {
  const outerRoot = process.env[VX_RUN_WORKSPACE_ENV] || undefined
  if (outerRoot === undefined || outerRunEnded()) return undefined
  if (canonical(outerRoot) !== canonical(workspaceRoot)) return undefined
  return process.env[VX_RUN_TASK_ENV] || '<unknown>'
}

/** Whether a task but `id` may write into `folder` or below it. */
function othersWriteInto(
  root: string,
  nodes: ReadonlyMap<string, TaskNode>,
  folder: string,
  id: string,
): boolean {
  const reaches = (globs: readonly string[] | undefined, from: string): boolean => {
    const rel = relPosix(from, folder)
    return !rel.startsWith('../') && globs?.some((g) => mayWriteIn(g, rel)) === true
  }
  return [...nodes.values()].some(
    ({ id: other, projectDir, config: { outputs } }) =>
      other !== id &&
      (reaches(outputs?.files, projectDir) || reaches(outputs?.workspaceFiles, root)),
  )
}

/** By task id, the dependants that add into its outputs, in the run or not; nothing when no pair overlaps. */
function overlappingOf(
  root: string,
  gitFilesCache: RunContext['gitFilesCache'],
  nodes: ReadonlyMap<string, TaskNode>,
  keyOnly: ReadonlyMap<string, TaskNode>,
  outsideWriters: (() => ReadonlyMap<string, TaskNode>) | undefined,
  configured: ((id: string) => boolean) | undefined,
): Pick<RunContext, 'overlapping' | 'laterWriters'> {
  const adders = new Map<string, TaskNode[]>()
  const add = (up: string, n: TaskNode): void => {
    const list = adders.get(up)
    if (list === undefined) adders.set(up, [n])
    else list.push(n)
  }
  for (const n of nodes.values()) {
    for (const up of n.addsToOutputsOf ?? []) add(up, n)
    for (const outside of n.outsideAdders ?? []) add(n.id, outside)
  }
  if (adders.size === 0) return {}
  const shared = new Map(
    [...adders].flatMap(([id, of]) =>
      [nodes.get(id) ?? keyOnly.get(id) ?? [], of].flat().map((n) => [n.id, n] as const),
    ),
  )
  const run = { workspaceRoot: root, gitFilesCache }
  followNames(run, shared, (id) => nodes.has(id) || keyOnly.has(id) || configured?.(id) === true)
  followRenames(root, new Map([...adders].filter(([id]) => nodes.has(id))), adderOf)
  settleAlone(run, shared.values())
  // Only a miss asks.
  let later: ReadonlyMap<string, readonly TaskNode[]> | undefined
  let outside: typeof later
  let beside: ReadonlyMap<string, TaskNode> | undefined
  const writers = (): ReadonlyMap<string, TaskNode> => (beside ??= outsideWriters?.() ?? new Map())
  return {
    overlapping: adders,
    laterWriters: {
      of: (id) => (later ??= laterWritersOf(nodes)).get(id) ?? [],
      outside: (id) =>
        outsideWriters === undefined
          ? []
          : ((outside ??= laterWritersOf(writers())).get(id) ?? []).filter((w) => !nodes.has(w.id)),
      under: (id) => tasksUnder(nodes, id),
      node: (id) => nodes.get(id) ?? keyOnly.get(id),
      anywhere: (id) => nodes.get(id) ?? keyOnly.get(id) ?? writers().get(id),
    },
  }
}

/**
 * What history knew of each task as the run ends, before its own rows land:
 * the timings a plan read (a history server's imported ones too). An
 * unreadable history knows none.
 */
async function graphHistory(
  cache: Cache,
  branch: string | null,
  nodes: ReadonlyMap<string, TaskNode>,
): Promise<ReadonlyMap<string, GraphHistory>> {
  const ids: string[] = []
  for (const n of nodes.values()) if (!isGroupTask(n)) ids.push(n.id)
  const out = new Map<string, GraphHistory>()
  try {
    const h = new LocalHistoryProvider(
      indexDb(cache),
      undefined,
      branch,
      taskDefinitions(nodes.values()),
    )
    const needs = await h.resourcesFor(ids)
    const table = await h.loadFor(ids)
    for (const id of ids) {
      const n = needs.get(id)
      const t = table.get(id)
      if (n === undefined && t === undefined) continue
      out.set(id, {
        ms: n?.p50DurationMs,
        slowMs: n?.slowDurationMs,
        cores: n?.maxCpuParallelism,
        peakBytes: n?.maxPeakRssBytes,
        hitRate: t?.hitRate,
      })
    }
  } catch {
    // History is observability: an unreadable one knows no task.
  }
  return out
}

/** A locked project as a sandbox note reads it: its name, absolute dir and recorded config. */
interface LockedProjectAt {
  readonly name: string
  readonly dir: string
  readonly config: ProjectConfig
}

/**
 * Every locked project, read from the lock on first ask: a scoped run
 * (`vx run web#build`) loads only its closure, and a sandbox note naming
 * another project or task read "it is no project". The lock as written,
 * never a config load: a note must not fail the run (a sparse checkout
 * refuses a load of what it left out). Never throws: the loaded projects then.
 */
function lockedProjectsOf(
  workspaceRoot: string,
  loaded: ReadonlyMap<string, ProjectEntry>,
): () => Promise<readonly LockedProjectAt[]> {
  let all: Promise<readonly LockedProjectAt[]> | undefined
  return () =>
    (all ??= readLockfile(workspaceRoot)
      .then((lock) =>
        lock === null
          ? [...loaded.values()]
          : Object.entries(lock.projects).map(([dir, p]) => ({
              name: p.name,
              dir: path.join(workspaceRoot, dir),
              config: p.config ?? { tasks: {} },
            })),
      )
      .catch(() => [...loaded.values()]))
}

/**
 * The other tasks' declared outputs, from every locked task, not only the
 * run's: a task run alone still must not write another's output, nor read
 * it without the edge. Built from the lock when first asked, once a run.
 */
function outputOwners(
  lockedProjects: () => Promise<readonly LockedProjectAt[]>,
  workspaceRoot: string,
  nodes: ReadonlyMap<string, TaskNode>,
  keyOnly: ReadonlyMap<string, TaskNode>,
): (node: TaskNode) => Promise<readonly OutputOwner[]> {
  let all: Promise<OutputOwner[]> | undefined
  const build = async (): Promise<OutputOwner[]> => {
    const owners: OutputOwner[] = []
    for (const p of await lockedProjects()) {
      const rel = relPosix(workspaceRoot, p.dir)
      for (const [task, config] of Object.entries(p.config.tasks ?? {})) {
        const files = [
          ...(config.outputs?.files ?? []).map((g) => rootedGlob(rel, g)),
          ...(config.outputs?.workspaceFiles ?? []),
        ]
        if (files.length > 0) owners.push({ id: `${p.name}#${task}`, files })
      }
    }
    return owners
  }
  // The config's own edges: `--exclude-dependencies` keeps a dropped task
  // in `keyOnly`, its edge in the dependant's `excludedUpstream`, and the
  // `orderOnly` edges it adds name nothing `dependsOn` does.
  const nodeOf = (id: string): TaskNode | undefined => nodes.get(id) ?? keyOnly.get(id)
  // Asked of each node once per task's walk: learned once per run.
  const memo = <T>(f: (n: TaskNode) => T): ((n: TaskNode) => T) => {
    const seen = new Map<string, T>()
    return (n) => {
      let v = seen.get(n.id)
      if (v === undefined) seen.set(n.id, (v = f(n)))
      return v
    }
  }
  const depsOf = memo((n): readonly string[] => [
    ...keyedDeps(n),
    ...(n.excludedUpstream ?? []).map((u) => u.node.id),
  ])
  // The `dependsOn` closure, as `vx lock` walks it for an input over an output.
  const closure = (node: TaskNode, next: (n: TaskNode) => readonly string[]): Set<string> => {
    const seen = new Set<string>()
    const todo = [node]
    for (let n = todo.pop(); n !== undefined; n = todo.pop())
      for (const d of next(n))
        if (!seen.has(d)) {
          seen.add(d)
          const dep = nodeOf(d)
          if (dep !== undefined) todo.push(dep)
        }
    return seen
  }
  // The part of it a key on the way folds: `inputs.tasks: []` keeps the
  // order and cuts the key link, so a cached task's read of that output
  // replays old bytes.
  const foldedNext = memo((n): readonly string[] =>
    foldedDeps(n, (id) => nodeOf(id)!).map((c) => c.node.id),
  )
  const folded = (node: TaskNode): Set<string> | undefined => {
    try {
      return closure(node, foldedNext)
    } catch {
      return undefined // a dependency outside the run: nothing is told, as before
    }
  }
  return async (node) => {
    const deps = closure(node, depsOf)
    const keyed = folded(node)
    // Only a cached task replays what it read: an uncached one gets no note.
    const cached = node.config.cache === true
    // Behind a direct dependency its own `inputs.tasks` leaves out, by
    // that dependency: counted, its key folds what its own folds (a group
    // between, its members). One walk from them all along folded edges,
    // each id tagged by the first to reach it; one a task between cuts
    // stays `upstream`.
    const via = new Map<string, string>()
    const todo = keyed === undefined || !cached ? [] : depsOf(node).filter((d) => !keyed.has(d))
    for (const d of todo) via.set(d, d)
    try {
      for (let i = 0; i < todo.length; i++) {
        const n = nodeOf(todo[i]!)
        for (const c of n === undefined ? [] : foldedNext(n))
          if (!via.has(c)) {
            via.set(c, via.get(todo[i]!)!)
            todo.push(c)
          }
      }
    } catch {
      // A dependency outside the run: what was tagged stands.
    }
    return (await (all ??= build()))
      .filter((o) => o.id !== node.id)
      .map((o): OutputOwner => {
        if (!deps.has(o.id))
          return nodeOf(o.id)?.addsToOutputsOf?.includes(node.id) === true ||
            node.outsideAdders?.some((n) => n.id === o.id) === true
            ? { ...o, adds: true }
            : o
        if (keyed === undefined) return { ...o, dependency: true }
        if (keyed.has(o.id)) return { ...o, dependency: true, folded: true }
        if (!cached) return { ...o, dependency: true }
        const d = via.get(o.id)
        if (d === undefined) return { ...o, dependency: true, unkeyed: 'upstream' }
        return { ...o, dependency: true, unkeyed: 'here', ...(d === o.id ? {} : { via: d }) }
      })
  }
}
