// What the orchestrator and its workers say to each other through the relay
// (the relay never reads it): orders and status only. Every task's files
// and output go through the workspace's cache, by the keys these name.

import type { CacheFacts, CapturedChunk, ExecuteResult, KeyFact, SettledElsewhere } from '@vzn/vx'

/** How many tracked files a worker's `changed` names: one past it says there are more. */
export const CHANGED_NAMED = 3

/** A worker's `join` info. */
export interface WorkerInfo {
  readonly v: 1
  /** `WorkerSpawn.id` (`VX_DTE_WORKER`), for a worker the run started. */
  readonly id?: string
  /** What its machine has (core's `machineParallelism`, `machineMemoryBytes`), not what its size says. */
  readonly cores: number
  readonly memory: number
  /** Its machine's platform, `os-arch` (`linux-x64`): a task naming `exec.platforms` goes only to a worker of its platform. */
  readonly platform?: string
  /** Its checkout's tree: a worker with other tracked files than the run is refused. */
  readonly tree: string
  /** Tracked files it changed after checkout (`changedFiles`), a few: a refusal for another tree names them. */
  readonly changed?: readonly string[]
  /** When its `vx` started, wall-clock ms: the run's trace splits its warm-up there. */
  readonly booted?: number
}

/** What the run knows of a task that did not run on this worker. */
export interface EndedOrder {
  task: string
  /** Its key. */
  key?: string
  /** What an uncached one made (`TaskOutcome.made`): its dependants' keys fold it. */
  made?: string
  /** The entry its files lie under: none for one that left none, or whose files go to no other machine. */
  entry?: string
  /** The copy of `entry` the run took (`TaskArtifacts.copyOf`): a worker that kept its cache may hold an older build of it. */
  copy?: string
  /** Committed files its command removed (`SettledElsewhere.gone`). */
  gone?: readonly string[]
}

/**
 * The settings a worker applies itself, from its own environment and its
 * checkout's `.vx/workspace`: given to the run's alone, a worker's upload
 * limit refused what the run allowed. A task's own travel in its order.
 */
export const SETTINGS = ['VX_CACHE_ARTIFACT_CEILING', 'VX_RUN_KILL_GRACE'] as const

/** One task a worker is sent: its name, and what the run alone knows of it. */
export interface RunOrder {
  task: string
  /** Its key as the run has it: a worker that derives another says what it read, and waits for `go`. */
  key?: string
  /** The run keeps no entry of it under its key. */
  unsaved?: true
  /** What anything else it leaves is saved under: no hit ever serves it. */
  runKey: string
  /**
   * The run reads no cache (`--force`): a success is saved under its key, which
   * keeps an entry it holds, and under `runKey`, whose fresh bytes this run's
   * machines restore.
   */
  fresh?: true
  /** The run asked no cache for `key`: the worker asks. */
  unread?: true
  /** The run's probe found `key` in no cache: its upload asks the remote nothing first. */
  absent?: true
  /** It may run again if it fails: a failed try gives its outputs back as it found them. */
  again?: true
  /** An uncached task made again for a dependant there: its files go nowhere. */
  copy?: true
  /** Nothing in the run reads its files, this machine included: one no remote can take is no failure. */
  spare?: true
  /** The tasks it depends on, transitively, that this worker was not told of yet, each after its own. */
  deps: EndedOrder[]
}

export type ToWorker =
  /**
   * Tasks that fit what it has free: taken, each runs at once. `n` counts
   * its batches, so its report says which it had read.
   */
  | { type: 'batch'; n: number; tasks: RunOrder[] }
  /** Part of an order's `deps`, ahead of the batch whose order was too long for one frame. */
  | { type: 'deps'; deps: EndedOrder[] }
  /** The run itself (core's `LedRequest`), as JSON in pieces; the welcome follows the last. */
  | { type: 'led'; text: string }
  /** Task `task` runs under the key its worker derived: only what an uncached task made there differs. */
  | { type: 'go'; task: string; key: string }
  | { type: 'cancel'; task: string }
  /** No task left in the run uses persistent task `task`: it stops here. */
  | { type: 'unserve'; task: string }
  /**
   * It was taken into the run, under the name the run's output gives it,
   * and reads the cache as the run does: its refs, and the access the
   * run's remotes lend, for one with none of its own.
   */
  | {
      type: 'welcome'
      name: string
      cache: CacheFacts
      /** The run's `SETTINGS` its environment names, by variable. */
      settings?: Record<string, string>
    }
  /** The run's remotes lent again, before the last tokens end. */
  | { type: 'cache'; cache: CacheFacts }
  | { type: 'refused'; reason: string }
  /** The run needs it no more: it leaves. */
  | { type: 'exit' }

/**
 * What its machine uses now: cores busy over the last second and bytes of
 * memory in use. Each frame a worker sends carries it, so the run places by
 * what is free, not only by what history booked.
 */
export interface Load {
  readonly cpu: number
  readonly memory: number
  /** Cores its running tasks' process trees used over the last look: the rest of `cpu` is no task's. */
  readonly tasks?: number
  /**
   * Cores busy on average since the worker started: the summary's
   * `machine avg`. A worker sends few frames, so the run cannot average
   * `cpu` (one that sent 3, each as a task started, read 0.6 of 2.0 used).
   */
  readonly avg?: number
  /** Cores the worker's own process used on average since it started: what the run's bookkeeping costs it. */
  readonly self?: number
  /** When it was read, by the worker's clock: its task times are read against it. */
  readonly at?: number
  /** Each server it runs, its base as fitted (`server-fit.ts`): cores it uses with no dependant's work. */
  readonly servers?: Record<string, number>
  /** Each server it runs, the most memory its process tree held there (bytes). */
  readonly held?: Record<string, number>
  /** Each server it started, ms from its spawn to its first dependant's: what that task waited. */
  readonly starts?: Record<string, number>
}

/** A task's times on its worker, epoch ms by the worker's clock: begun, command ended. */
export interface Ran {
  readonly startedAt: number
  readonly ranAt: number
}

export type ToOrchestrator =
  /**
   * Its command is done; its outputs save now, its cores are free. Never
   * sent alone: it rides the next message, or its `end` says it.
   */
  | ({ type: 'ran'; task: string; load?: Load } & Ran)
  /**
   * A heartbeat with nothing else said: what it runs, the last batch it
   * read, its live load. A task of that batch or before it no longer
   * names goes back.
   */
  | { type: 'report'; running: string[]; batch: number; load: Load }
  /** Messages said at one moment, as one frame: waiting `ran`s and the event they ride. */
  | { type: 'together'; messages: ToOrchestrator[] }
  /** It could not run a task it began, not a non-zero exit: a full disk, a failed unpack. */
  | { type: 'fault'; task: string; reason: string; load?: Load }
  /** Its key here is another: what this worker derived it from. It waits for `go`. */
  | { type: 'differs'; task: string; key: string; facts: readonly KeyFact[]; load?: Load }
  /** It ran the task. */
  | ({
      type: 'end'
      task: string
      result: WiredResult
      endedAt: number
      /** Where its time since its command went, ms: checking and saving here, the remotes taking it. */
      spent?: { check: number; save: number; upload: number }
      /** Its output. Absent when too long for a frame: its entry has it. */
      log?: readonly CapturedChunk[]
      load?: Load
    } & Ran)
  /**
   * A piece of the JSON of a message too long for one relay frame; the `last`
   * makes it whole. One `end` with a sandboxed task's 9000 violations was over
   * the relay's 1 MiB, and the run waited for it.
   */
  | { type: 'part'; text: string; last?: true; load?: Load }

/**
 * A message's JSON in UTF-8 bytes, what a relay frame holds: counted in UTF-16
 * units, a part of CJK output sealed past the relay's 1 MiB and its result
 * never arrived.
 */
export const bytesOf = (body: unknown): number => Buffer.byteLength(JSON.stringify(body))

/** The longest output an `end` carries (`log`): past it, the orchestrator reads the entry. */
export const TRAIL_LOG_BYTES = 256 * 1024

/** The most of a message one send carries: a relay frame is 1 MiB, which sealing grows by a third. */
export const PART_BYTES = 256 * 1024

/** `text` in pieces that each fit a frame, whatever JSON and UTF-8 make of a character. */
export function pieces(text: string): string[] {
  const out: string[] = []
  for (let at = 0; at < text.length; at += PART_BYTES / 2)
    out.push(text.slice(at, at + PART_BYTES / 2))
  return out
}

/** What a worker says of a task it ran, as JSON carries it. */
export interface WiredResult extends Pick<
  ExecuteResult,
  'exitCode' | 'durationMs' | 'cpuMs' | 'peakRssBytes' | 'timedOut' | 'signal' | 'deadServers'
> {
  /** What core there said of it: its outcome, and the entry its files and output lie under. */
  settled?: SettledElsewhere
  /** Why its files reached no other machine, of a `spare` order: the result stands. */
  unsent?: string
  /** The share of a core each runnable thread got on the worker while it ran (`ExecuteResult.machine.cpuShare`). */
  cpuShare?: number
  /** Dependency entries whose remote copy did not read back: this machine sends its own over them. */
  unread?: string[]
}
