// One watch cycle's run, stoppable on its own. A cycle whose dev server never
// prints its `readyWhen` line and has no `exec.timeout` never ended, so every
// later edit (the fix included) waited behind it for good. While nothing but
// persistent tasks is in flight, an edit stops the cycle as Ctrl-C would and
// the loop starts the next one; a cycle running any other work is never
// stopped.

import { CYCLE_INTERRUPT, CYCLE_KEEP_STARTING, type CoreRunOptions } from '../orchestrator/index.js'
import { createEventBus, hearsReplay, type RunEvent } from '../report/index.js'
import { sayNotice } from '../ui/index.js'
import { maskedLine, thrownMessage } from '../util/index.js'

export interface WatchCycle {
  /** The options for this cycle's run: its own bus and a stop of its own beside watch's. */
  readonly opts: CoreRunOptions
  /** Every task in flight is a persistent one not yet ready. */
  waitsOnReadiness(): boolean
  /** The project directories of every server this cycle started, ready or not. */
  startedServerDirs(): string[]
  /** The projects the servers not yet ready are in, and those of every task they depend on. */
  waitingProjects(): Set<string>
  /**
   * Stop the run's own work as a SIGTERM would, sparing the servers that are up
   * and, with `keepStarting`, those still starting; watch keeps going.
   */
  interrupt(keepStarting?: boolean): void
  readonly interrupted: boolean
  /** An edit waits for this cycle to end: its uploads go on without it. */
  edited(): void
  /** The run's task count, once it has started. */
  readonly tasks: number | undefined
}

/** `onWaiting` hears each task event after which the cycle waits on readiness alone. */
export function watchCycle(
  opts: CoreRunOptions,
  stop: AbortSignal,
  onWaiting: () => void,
  /** The ends of runs whose uploads outlived them (`RunHandoff.uploadsLater`), for the watch's own end to await. */
  landing: Set<Promise<void>>,
): WatchCycle {
  const own = new AbortController()
  const edited = new AbortController()
  const uploadsLater = {
    edited: edited.signal,
    stop,
    keep(rest: Promise<void>): void {
      const ended: Promise<void> = rest
        .catch((err: unknown) => {
          sayNotice('warn', 'vx watch', `a run's end failed: ${maskedLine(thrownMessage(err))}`)
        })
        .finally(() => landing.delete(ended))
      landing.add(ended)
    },
  }
  const bus = createEventBus()
  // id → persistent; a group task has no process and holds nothing up.
  const active = new Map<string, boolean>()
  const started = new Set<string>()
  // id → what it depends on, of every task heard.
  const deps = new Map<string, readonly string[]>()
  let tasks: number | undefined
  const waitsOnReadiness = (): boolean =>
    active.size > 0 && [...active.values()].every((persistent) => persistent)
  const hear = (e: RunEvent): void => {
    if (e.kind === 'task:start') deps.set(e.node.id, e.node.deps)
    else if (e.kind === 'task:complete') deps.set(e.outcome.node.id, e.outcome.node.deps)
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
    opts: {
      ...opts,
      handoff: { ...opts.handoff, uploadsLater },
      bus,
      footer: false,
      signal: AbortSignal.any([stop, own.signal]),
    },
    waitsOnReadiness,
    startedServerDirs: () => [...started],
    waitingProjects: () => {
      const ids = new Set(active.keys())
      for (const id of ids) for (const d of deps.get(id) ?? []) ids.add(d)
      return new Set([...ids].map((id) => id.slice(0, id.lastIndexOf('#'))))
    },
    interrupt: (keepStarting) =>
      own.abort(keepStarting === true ? CYCLE_KEEP_STARTING : CYCLE_INTERRUPT),
    edited: () => edited.abort(),
    get interrupted() {
      return own.signal.aborted
    },
    get tasks() {
      return tasks
    },
  }
}
