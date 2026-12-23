// One stop for the run: an embedder's `RunOptions.signal` and a process
// signal both abort it. The scheduler stops dispatching (it reads the
// signal), the children are torn down, and run() returns through its own
// end-of-run path. Owns the run-scoped registries of live subprocesses:
//   - `liveChildren`: in-flight children. The runner adds/removes each
//     child around its spawn (persistent children stay until they exit).
//   - `persistentRegistry`: ready persistent tasks (dev servers,
//     watchers). executeTask spawns them but does NOT await their exit;
//     ownership moves here so the orchestrator can SIGTERM them once the
//     rest of the graph finishes.
// A SIGINT/SIGTERM mid-run forwards that signal to everything in both
// (`signals.ts`); `detach` removes the handlers so repeated run() calls
// (test suites) never stack listeners.

import { killGraceMs, teardownTimeoutMs } from '../util/index.js'
import { type Logger, warnOf } from '../report/index.js'
import { awaited, hasEnded, onServerExit, starting, takeExitNotes } from './persistent.js'
import {
  forwardedSignal,
  forwardSignals,
  type HeldSignals,
  SIGNAL_SHUTDOWN_GRACE_MS,
  type StopSignal,
  terminateChildren,
} from './signals.js'

type Child = ReturnType<typeof Bun.spawn>

/**
 * The abort reason that stops a run's own work and spares its ready servers,
 * handed in (`RunHandoff.keep`) or made ready by the run, which it hands back.
 * `vx watch` stops a cycle waiting on a server that never becomes ready; any
 * other stop took the unchanged servers down with it, and they restarted.
 */
export const CYCLE_INTERRUPT = 'vx:cycle-interrupt'

/** As `CYCLE_INTERRUPT`, and a server still starting goes on starting: the edit cannot reach it. */
export const CYCLE_KEEP_STARTING = 'vx:cycle-keep-starting'

/** Whether an abort is `vx watch` ending one cycle for the next. */
export function endsCycle(reason: unknown): boolean {
  return reason === CYCLE_INTERRUPT || reason === CYCLE_KEEP_STARTING
}

/** A stopped run's time for its finished tasks' uploads: 3 s where `run.pluginTimeout` is off. */
export function stoppedUploadsMs(): number {
  return teardownTimeoutMs() || 3_000
}

export interface RunStop {
  readonly signal: AbortSignal
  readonly liveChildren: Set<Child>
  readonly persistentRegistry: Map<string, Child>
  /**
   * The process signal that stopped the run. A run a process signal stopped
   * records no history: otherwise a Ctrl-C'd run would read in `vx last` as
   * FAILED with 0 tasks.
   * So does an embedder's abort whose reason names one (`'SIGINT'`,
   * `'SIGTERM'`, `'SIGHUP'`): the signal the embedder received, as the watch
   * loop relays a Ctrl-C to its cycle. Any other abort is the embedder's own
   * call and keeps its record.
   */
  readonly stoppedBy: StopSignal | undefined
  /**
   * The stop's teardown of every child, awaited before run() leaves: a
   * task's shell can die of the signal at once while a child it
   * backgrounded ignores it and dies only to the SIGKILL after the grace,
   * and a run that returned first left that child running past vx's exit
   * (turborepo#14043's class).
   */
  readonly aborting: Promise<void> | undefined
  /**
   * The servers that had ended when the stop landed: those crashed. One that
   * ends after it is the stop's own kill, and was named a crash.
   */
  readonly endedBeforeStop: ReadonlySet<Child> | undefined
  /** Under `CYCLE_KEEP_STARTING`, the servers that were still starting: spared, whether ready since or not. */
  readonly booting: ReadonlySet<Child>
  /** The graph finished: a server ending from here on is said by the end of the run. */
  graphDone(): void
  /**
   * `--fail-fast` tripped: its kill takes the servers too, so one that ends
   * from here on is its doing, as with a stop (`endedBeforeStop`), no crash.
   */
  failFast(): void
  /** Removes the signal handlers and abort listeners. */
  detach(): void
  /** run() has left its `finally`: a process signal waits for this before it exits. */
  left(): void
}

export function runStop(args: {
  log: Logger
  cache: { close(): void }
  /** `RunOptions.signal`. */
  external: AbortSignal | undefined
  /** `RunOptions.handleSignals`. */
  handleSignals: boolean
  handsTerminal: boolean
  /** What the run heard since it went for its lock (`holdSignals`). */
  held: HeldSignals | undefined
  /** How many plugins have a teardown: each gets its own bound before a signal exits. */
  teardowns: number
  /** Resolves once the renderer has written all it holds (a frame paced by a slow reader). */
  drained?: () => Promise<void>
  /** The run asks for a server, which `npm run dev &` leaves up for a later step: its shell's end stops nothing. */
  asksForServer: boolean
  /** Called first when the run is stopped, with why. */
  onStop: (reason: unknown) => void
}): RunStop {
  const { log, external } = args
  const liveChildren = new Set<Child>()
  // A server that ends on its own while the graph still runs is said at once:
  // its dependants were failing against it, and the end of the run was the
  // first word of it. Not once the graph is done (the end of the run and the
  // keep-alive wait say it) nor under a stop, nor once the run took it out to
  // stop it (no task left needed it).
  let graphDone = false
  let endedBeforeStop: ReadonlySet<Child> | undefined
  const markStopped = (): void => {
    endedBeforeStop ??= new Set([...persistentRegistry.values()].filter(hasEnded))
  }
  const persistentRegistry = new (class extends Map<string, Child> {
    override set(id: string, child: Child): this {
      super.set(id, child)
      onServerExit(child, 'graph', (code) => {
        if (
          code === 0 ||
          graphDone ||
          endedBeforeStop !== undefined ||
          controller.signal.aborted ||
          this.get(id) !== child ||
          awaited.has(child)
        )
          return
        warnOf(log)(`vx: ${id} exited with code ${code} while the run went on`)
        for (const line of takeExitNotes(child, code)) warnOf(log)(line)
      })
      return this
    }
  })()
  const controller = new AbortController()
  let stoppedBy: StopSignal | undefined
  const forwardAbort = (): void => {
    const reason: unknown = external?.reason
    if (reason === 'SIGINT' || reason === 'SIGTERM' || reason === 'SIGHUP') stoppedBy = reason
    controller.abort(reason)
  }
  if (external?.aborted === true) forwardAbort()
  else external?.addEventListener('abort', forwardAbort, { once: true })
  let left = (): void => {}
  const runLeft = new Promise<void>((resolve) => {
    left = resolve
  })
  const signals = forwardSignals({
    enabled: args.handleSignals,
    log,
    cache: args.cache,
    liveChildren,
    persistentRegistry,
    stop: (signal) => {
      stoppedBy = signal
      controller.abort(signal)
    },
    done: runLeft,
    ...(args.drained !== undefined ? { drained: args.drained } : {}),
    handsTerminal: args.handsTerminal,
    held: args.held,
    withShell: !args.asksForServer,
    // The grace, then the finished tasks' uploads, one flush and each teardown
    // at their own bound, and slack for the summary and the cache close.
    boundMs:
      killGraceMs(SIGNAL_SHUTDOWN_GRACE_MS) +
      stoppedUploadsMs() +
      teardownTimeoutMs() * (1 + args.teardowns) +
      2_000,
  })
  let aborting: Promise<void> | undefined
  let booting: ReadonlySet<Child> = new Set()
  const onAbort = (): void => {
    args.onStop(controller.signal.reason)
    // After a fail-fast, a server its kill ended is still no crash.
    markStopped()
    // Every ready server is in the registry, the handed ones included: the
    // initial watch run is handed none, and its ready servers restarted.
    const ready = new Set(persistentRegistry.values())
    // As they are now: one ready a moment later was neither spared nor taken.
    const boots = new Set([...liveChildren, ...ready].filter((c) => starting.has(c)))
    const { reason } = controller.signal
    if (reason === CYCLE_KEEP_STARTING) booting = boots
    const spare = (c: Child): boolean =>
      boots.has(c) ? reason === CYCLE_KEEP_STARTING : endsCycle(reason) && ready.has(c)
    aborting = terminateChildren(
      () => [...liveChildren, ...persistentRegistry.values()].filter((c) => !spare(c)),
      forwardedSignal(controller.signal.reason),
    )
  }
  if (controller.signal.aborted) onAbort()
  else controller.signal.addEventListener('abort', onAbort, { once: true })
  return {
    signal: controller.signal,
    liveChildren,
    persistentRegistry,
    get stoppedBy() {
      return stoppedBy
    },
    get aborting() {
      return aborting
    },
    get booting() {
      return booting
    },
    get endedBeforeStop() {
      return endedBeforeStop
    },
    graphDone: () => {
      graphDone = true
    },
    failFast: markStopped,
    detach: () => {
      signals.remove()
      external?.removeEventListener('abort', forwardAbort)
      controller.signal.removeEventListener('abort', onAbort)
    },
    left: () => left(),
  }
}
