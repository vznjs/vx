// One watch cycle's run, stoppable on its own. A cycle whose dev server never
// prints its `readyWhen` line and has no `exec.timeout` never ended, so every
// later edit (the fix included) waited behind it for good. While nothing but
// persistent tasks is in flight, an edit stops the cycle as Ctrl-C would and
// the loop starts the next one; a cycle running any other work is never
// stopped.

import { CYCLE_INTERRUPT, type CoreRunOptions } from '../orchestrator/index.js'
import { createEventBus, hearsReplay, type RunEvent } from '../report/index.js'

export interface WatchCycle {
  /** The options for this cycle's run: its own bus and a stop of its own beside watch's. */
  readonly opts: CoreRunOptions
  /** Every task in flight is a persistent one not yet ready. */
  waitsOnReadiness(): boolean
  /** The project directories of every server this cycle started, ready or not. */
  startedServerDirs(): string[]
  /** Stop the run's own work as a SIGTERM would, sparing the servers it was handed; watch keeps going. */
  interrupt(): void
  readonly interrupted: boolean
  /** The run's task count, once it has started. */
  readonly tasks: number | undefined
}

/** `onWaiting` hears each task event after which the cycle waits on readiness alone. */
export function watchCycle(
  opts: CoreRunOptions,
  stop: AbortSignal,
  onWaiting: () => void,
): WatchCycle {
  const own = new AbortController()
  const bus = createEventBus()
  // id → persistent; a group task has no process and holds nothing up.
  const active = new Map<string, boolean>()
  const started = new Set<string>()
  let tasks: number | undefined
  const waitsOnReadiness = (): boolean =>
    active.size > 0 && [...active.values()].every((persistent) => persistent)
  const hear = (e: RunEvent): void => {
    if (e.kind === 'run:start') tasks = e.info.total
    else if (e.kind === 'task:start' && e.node.config.exec !== undefined) {
      active.set(e.node.id, e.node.config.exec.persistent !== undefined)
      if (e.node.config.exec.persistent !== undefined) started.add(e.node.projectDir)
    } else if (e.kind === 'task:complete') active.delete(e.node.id)
    else return
    if (waitsOnReadiness()) onWaiting()
  }
  bus.subscribe(hearsReplay(hear, () => false))
  return {
    opts: { ...opts, bus, footer: false, signal: AbortSignal.any([stop, own.signal]) },
    waitsOnReadiness,
    startedServerDirs: () => [...started],
    interrupt: () => own.abort(CYCLE_INTERRUPT),
    get interrupted() {
      return own.signal.aborted
    },
    get tasks() {
      return tasks
    },
  }
}
