// A SIGINT/SIGTERM mid-run stops the run the way `RunOptions.signal` does
// — the scheduler dispatches nothing more, and the signal is forwarded to
// everything live, SIGKILLed after a bounded grace — then waits, bounded,
// for run() to leave its own end-of-run path (telemetry flush, each
// plugin's teardown, the cache close), and dies of the signal (130/143 to
// its parent). A second signal does so at once. Without the forward, a
// programmatic signal to the vx process alone (CI cancellation,
// `kill <pid>`) orphans every running child — terminal Ctrl-C only worked
// via process-group propagation. Without the escalation a child that traps TERM — a dev server mid-cleanup, a test
// runner that ignores it — outlived the run that owned it: vx exited
// 143 and left it running under init. The registries it reads stay with `run()`, which hands
// them to the runner around every spawn.

import { fstatSync, readFileSync, statSync, writeSync } from 'node:fs'
import { signalExitCode } from '../exec/index.js'
import {
  claimExitForSignal,
  dieOf,
  startedIgnoring,
  killGraceMs,
  relayedCopy,
  settleStranded,
  settleWithin,
  stopActedOn,
  awaitedStageHooks,
  ciProvider,
  markStopped,
} from '../util/index.js'
import {
  holdGroups,
  killTree,
  pauseTree,
  restoreTerminalModes,
  untilGroupsGone,
} from '../exec/index.js'
import type { Logger } from '../report/index.js'

/**
 * How long a SIGTERMed child gets before SIGKILL on the way out. The
 * end-of-run persistent shutdown grants the same two seconds; both read
 * `killGraceMs` (util/settle.ts) so the suites that prove the escalation
 * do not wait the full grace.
 */
export const SIGNAL_SHUTDOWN_GRACE_MS = 2000

type Child = ReturnType<typeof Bun.spawn>

/**
 * SIGHUP too: a task runs in its own session (kill-tree.ts), so the
 * terminal closing no longer reaches it — only vx hears the hang-up,
 * and vx must pass it on or the tree outlives the window.
 */
export type StopSignal = 'SIGINT' | 'SIGTERM' | 'SIGHUP'

/** What a teardown sends a task's group before the SIGKILL. */
export type ForwardedSignal = 'SIGINT' | 'SIGTERM'

/**
 * The signal a stop forwards to every task group: the one vx received. A task
 * runs in its own session, so a terminal's Ctrl-C reaches vx alone; forwarding
 * SIGTERM in its place skipped every SIGINT-only cleanup — a Node SIGINT
 * listener, a shell's `trap … INT` (turborepo#444, #12652, #13097 and nx#23585
 * reproduced on vx). A hang-up forwards SIGTERM: to many servers SIGHUP means
 * "reload", not "stop". Anything else — an embedder's abort reason that names
 * no signal — is a SIGTERM.
 */
export function forwardedSignal(received: unknown): ForwardedSignal {
  return received === 'SIGINT' ? 'SIGINT' : 'SIGTERM'
}

/**
 * Send `signal` to every child `live()` returns, wait the grace for each one's
 * process GROUP to go, then SIGKILL every group with a member left and
 * whatever `live()` returns NOW — re-read, because the run loop may still
 * be dispatching during the grace and a child spawned after the first
 * sweep must not survive the second. The group, not the leader: a shell
 * that dies at once on the SIGTERM ended the wait, and its backgrounded
 * server was SIGKILLed mid-cleanup or, once the runner had dropped the
 * shell, not at all. Resolves once the survivors are reaped. The one
 * teardown behind the process-signal handler below, `RunOptions.signal`,
 * and the foreground keep-alive.
 */
export async function terminateChildren(
  live: () => Child[],
  signal: ForwardedSignal = 'SIGTERM',
  graceMs: number = killGraceMs(SIGNAL_SHUTDOWN_GRACE_MS),
): Promise<void> {
  // A ready server is in both of run()'s lists: signalled twice, it read
  // the second as a repeated Ctrl-C (force quit).
  const children = [...new Set(live())]
  // On the group guard's list until the sweep below is done: a shell that
  // dies on the signal lets its group go while what it forked runs out
  // the grace (kill-tree.ts, `holdGroups`).
  const letGo = holdGroups(children)
  try {
    for (const child of children) killTree(child, signal)
    const left = await untilGroupsGone(children, graceMs)
    const survivors = [...new Set([...left, ...live()])]
    for (const child of survivors) killTree(child, 'SIGKILL')
    await Promise.allSettled(survivors.map((c) => c.exited))
  } finally {
    letGo()
  }
}

/**
 * The signals a run hears from the moment it goes for its run lock until
 * `forwardSignals` takes over. A plugin's setup runs in between, so a
 * slow one held that window open for seconds, and a Ctrl-C in it killed
 * vx by the default action: no plugin's teardown, no sink's flush, the
 * lock's entry left in the temp dir. The first signal is noted and aborts
 * `signal` (the lock's wait reads it); `forwardSignals` replays it once
 * installed, or `run()` exits of it on a way out before that. A second
 * exits at once, as a second does later.
 */
export interface HeldSignals {
  readonly signal: AbortSignal
  /** Removes the listeners, once; the signal heard so far, if any. */
  takeOver(): StopSignal | undefined
  /**
   * From here a stop is held for the run's own end (plugin setup has
   * begun, so teardown is owed); before it, a stop leaves at once, its
   * exit hooks releasing the run lock: nothing earlier (a git listing, a
   * remote's open) waits on the stop, so holding it held the run. What
   * is owed by then (`owedIfStranded`) is torn down first.
   */
  arm(): void
}

export function holdSignals(): HeldSignals {
  const controller = new AbortController()
  let heard: StopSignal | undefined
  let armed = false
  const onSignal = (signal: StopSignal): void => {
    if (heard !== undefined) {
      if (relayedCopy(signal, heard)) return
      exitOf(heard, false)
    }
    if (!armed) {
      // Leaves at once, but a capability factory or stage that already
      // ran (a cache factory, a key hook that hangs) is owed its teardown
      // first, each bounded; a second signal exits without it.
      claimExitForSignal()
      heard = signal
      void settleStranded().then(() => exitOf(signal, false))
      return
    }
    heard = signal
    claimExitForSignal()
    controller.abort(signal)
    stopActedOn()
  }
  const onSigint = (): void => onSignal('SIGINT')
  const onSigterm = (): void => onSignal('SIGTERM')
  const onSighup = (): void => onSignal('SIGHUP')
  // A Ctrl-C vx was started deaf to (a script's `vx run … &`) stays ignored.
  if (!startedIgnoring('SIGINT')) process.on('SIGINT', onSigint)
  process.on('SIGTERM', onSigterm)
  if (!startedIgnoring('SIGHUP')) process.on('SIGHUP', onSighup)
  let taken = false
  return {
    signal: controller.signal,
    arm: () => {
      armed = true
    },
    takeOver: () => {
      if (taken) return undefined
      taken = true
      process.off('SIGINT', onSigint)
      process.off('SIGTERM', onSigterm)
      process.off('SIGHUP', onSighup)
      return heard
    },
  }
}

/**
 * `work`, or a rejection once `signal` aborts. A plugin's setup or
 * executor factory that never settles held a held signal with it: the
 * first was noted and waited, and only a second, which tears nothing
 * down, ended vx.
 */
export function unlessStopped<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return work
  if (signal.aborted) return Promise.reject(new Error(`stopped by ${String(signal.reason)}`))
  const { promise, resolve, reject } = Promise.withResolvers<T>()
  const onAbort = (): void => reject(new Error(`stopped by ${String(signal.reason)}`))
  signal.addEventListener('abort', onAbort, { once: true })
  work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  return promise
}

/**
 * A held signal no `forwardSignals` took over (the run returned or threw
 * before its tasks) leaves here, once the run's own end is done: stdout
 * drained, bounded, then `exitOf`.
 */
export async function exitOfSignal(signal: StopSignal): Promise<never> {
  await settleWithin(new Promise<void>((r) => process.stdout.end(() => r())), 2_000)
  return exitOf(signal, false)
}

/**
 * Die of the signal once the exit hooks have run: a shell running vx in
 * a script stops it on Ctrl-C only when its child died of SIGINT, and a
 * 130 exit ran the script's next line. The code stays the fallback
 * should the signal not land.
 */
function exitOf(signal: StopSignal, handsTerminal: boolean): never {
  // A hook still awaited on a live timer (a call with no deadline) kept the
  // run waiting with nothing said, and the stop left as silently.
  const hooks = awaitedStageHooks()
  if (hooks.length > 0)
    try {
      writeSync(2, `vx: the run stopped on ${signal} while it waited on ${hooks.join(', ')}\n`)
    } catch {}
  if (!handsTerminal) process.once('exit', () => dieOf(signal))
  process.exit(signalExitCode(signal))
}

export interface SignalForwarding {
  /** Detach the handlers — in `run()`'s finally, so repeated runs never stack listeners. */
  remove(): void
}

const SHELL_LOOK_MS = 200

/**
 * Calls `gone` once a process above vx has ended, under `CI`: its runner
 * signals a step's shell alone (GitHub: SIGINT, SIGTERM 7.5 s later, the kill
 * 2.5 s after that), bash passes neither on, and vx ran on to the kill with
 * nothing uploaded and no failure's output said. A step's `vx run … &` is
 * meant to outlive its shell: SIGINT ignored, or, below a package manager
 * (Node resets it), the /dev/null a shell gives it as stdin. So is a vx that
 * leads a process group of its own (`set -m`, a new session): a step's shell
 * has no job control.
 */
function onShellGone(gone: () => void): () => void {
  if (ciProvider() === null || startedIgnoring('SIGINT') || readsNothing() || leadsGroup())
    return () => {}
  const parent = process.ppid
  // Each one above: a package manager between vx and the shell outlives it too.
  const above: number[] = []
  for (let pid = parent; pid > 1; pid = parentOf(pid)) above.push(pid)
  // Started by a container's first process: when that ends, so does vx.
  if (above.length === 0) return () => {}
  const timer = setInterval(() => {
    if (process.ppid === parent && above.every(lives)) return
    clearInterval(timer)
    gone()
  }, SHELL_LOOK_MS)
  timer.unref()
  return () => clearInterval(timer)
}

/** A group of this process's own number exists only where it leads one. */
function leadsGroup(): boolean {
  try {
    process.kill(-process.pid, 0)
    return true
  } catch {
    return false
  }
}

function readsNothing(): boolean {
  try {
    const st = fstatSync(0)
    return st.isCharacterDevice() && st.rdev === statSync('/dev/null').rdev
  } catch {
    return false // quiet: closed
  }
}

const lives = (pid: number): boolean => {
  try {
    return process.kill(pid, 0)
  } catch (err) {
    return (err as { code?: string }).code === 'EPERM'
  }
}

/** The parent of `pid`; 0 where /proc does not say (a Mac: vx's own parent alone is watched). */
function parentOf(pid: number): number {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    return Number(stat.slice(stat.lastIndexOf(')') + 4).split(' ')[0])
  } catch {
    return 0 // quiet: gone, or no /proc
  }
}

/** The children of each run in flight whose caller owns the signals (`handleSignals: false`). */
const unowned = new Set<() => Iterable<Child>>()

/**
 * Ctrl-Z stops the terminal's foreground group, which is vx's alone: a
 * task runs in its own session. vx stopped and its tasks ran on, an
 * interactive one still reading the terminal the shell had taken back.
 * So vx stops each task's group, then itself; `fg` or `bg` continues vx,
 * and vx continues them. `vx watch` calls it once, with the servers it holds
 * between its runs; what it returns ends it.
 */
export function forwardSuspends(children: () => Iterable<Child>): () => void {
  const all = (): Set<Child> => new Set([...children(), ...[...unowned].flatMap((c) => [...c()])])
  const onSigtstp = (): void => {
    markStopped(true)
    for (const child of all()) pauseTree(child, 'SIGSTOP')
    process.kill(process.pid, 'SIGSTOP')
  }
  const onSigcont = (): void => {
    for (const child of all()) pauseTree(child, 'SIGCONT')
    markStopped(false)
  }
  process.on('SIGTSTP', onSigtstp)
  process.on('SIGCONT', onSigcont)
  return () => {
    process.off('SIGTSTP', onSigtstp)
    process.off('SIGCONT', onSigcont)
  }
}

export function forwardSignals(args: {
  /** `RunOptions.handleSignals` — an embedder that owns the process's signals opts out. */
  enabled: boolean
  log: Logger
  cache: { close(): void }
  /**
   * Stop the run as `RunOptions.signal` would: the scheduler stops
   * dispatching and run()'s abort listener tears the children down.
   */
  stop: (signal: StopSignal) => void
  /**
   * Settles when run() has left its `finally`. A signal waits for it before
   * exiting: `process.exit` runs no `finally`, and plugin.md promises a plugin
   * its teardown and a sink its flush at the end of every run — a Ctrl-C
   * skipped both.
   */
  done: Promise<void>
  /** Resolves once the renderer has written all it holds: frames wait on a slow reader. */
  drained?: () => Promise<void>
  /** How long a signal waits for `done` before it exits anyway. */
  boundMs: number
  /**
   * A task may be handed the terminal (`exec.interactive` on a TTY) and may
   * leave it raw or without echo. Bun puts back the terminal it started
   * with when it exits, not when a signal kills it, so this run exits with
   * the signal's code rather than dying of the signal.
   */
  handsTerminal?: boolean
  /** Stop, as on a SIGTERM, when the CI step's shell that started vx is gone. */
  withShell?: boolean
  /** The run's held signals: taken over here, and one already heard replayed. */
  held?: HeldSignals | undefined
  /** In-flight children; the runner adds and removes each around its spawn. */
  liveChildren: ReadonlySet<Child>
  /** Ready persistent tasks the orchestrator owns until the graph finishes. */
  persistentRegistry: ReadonlyMap<string, Child>
}): SignalForwarding {
  const everyChild = (): Child[] => [...args.liveChildren, ...args.persistentRegistry.values()]
  const exit = (signal: StopSignal): never => {
    // The run's own end already flushed the log; a second signal cut it
    // short, so the failure frames it holds print now (idempotent), and
    // the live region goes so a terminal keeps no frozen one.
    try {
      args.log.runEnd?.()
      args.log.runDone?.()
    } catch {
      // teardown must not throw on the way out
    }
    for (const child of everyChild()) killTree(child, 'SIGKILL')
    // The runner restores a task's terminal modes when the task exits,
    // which this exit does not wait for.
    restoreTerminalModes()
    try {
      args.cache.close()
    } catch {
      // double-close race with the normal path; we're exiting anyway
    }
    return exitOf(signal, args.handsTerminal === true)
  }
  let stopping: StopSignal | undefined
  const onSignal = (signal: StopSignal): void => {
    // A second signal during the grace is the user saying "now": SIGKILL
    // and go. The exit code stays the first signal's — that is the one
    // that ended the run. A stop's copy through a relaying parent is the
    // same stop (util/signal-relay.ts).
    if (stopping !== undefined) {
      if (relayedCopy(signal, stopping)) return
      exit(stopping)
    }
    stopping = signal
    claimExitForSignal()
    // The live region stays: the stop marks its rows `stopping` (run.ts's
    // onStop), and the run's own end replaces it with the footer. Cleared at
    // once, it left a blank screen for as long as the stop took (M).
    args.stop(signal)
    void settleWithin(args.done, args.boundMs)
      // What the renderer still holds goes to the pipe first (paced frames,
      // the summary after them), bounded as the pipe is, for a reader that
      // never takes it.
      .then(() => settleWithin(args.drained?.() ?? Promise.resolve(), 2_000))
      // The run's output may still be in the pipe: `process.exit` drops what a
      // reader has not taken (CLAUDE.md). An empty `write`'s callback fired
      // early, and a CI-mode run lost 0.8 of 2 MiB; `end`'s waits for the pipe
      // on Bun >= 1.4 (bin.ts). Bounded, for a reader that has gone and never
      // takes it.
      .then(() => settleWithin(new Promise<void>((r) => process.stdout.end(() => r())), 2_000))
      .then(() => exit(signal))
    stopActedOn()
  }
  const onSigint = (): void => onSignal('SIGINT')
  const onSigterm = (): void => onSignal('SIGTERM')
  const onSighup = (): void => onSignal('SIGHUP')
  const suspends = args.enabled ? forwardSuspends(everyChild) : undefined
  if (!args.enabled) unowned.add(everyChild)
  if (args.enabled) {
    // A Ctrl-C or hang-up vx was started deaf to (`&` in a script, nohup) stays ignored.
    if (!startedIgnoring('SIGINT')) process.on('SIGINT', onSigint)
    process.on('SIGTERM', onSigterm)
    if (!startedIgnoring('SIGHUP')) process.on('SIGHUP', onSighup)
  }
  const unwatch =
    args.enabled && args.withShell === true
      ? onShellGone(() => {
          // The signal that ended the shell reached vx too: one stop, not a second.
          if (stopping === undefined) onSignal('SIGTERM')
        })
      : undefined
  // After this module's own listeners are on, so no signal finds none.
  const heard = args.held?.takeOver()
  if (heard !== undefined) onSignal(heard)
  return {
    remove: () => {
      process.off('SIGINT', onSigint)
      process.off('SIGTERM', onSigterm)
      process.off('SIGHUP', onSighup)
      unwatch?.()
      suspends?.()
      unowned.delete(everyChild)
    },
  }
}
