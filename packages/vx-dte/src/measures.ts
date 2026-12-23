// What a run learns of its workers and servers, kept as tasks are: each size
// and server is a measure core keeps in history and a history plugin shares,
// read back next run by its definition. A size changed (cores, memory,
// platform, runner) starts over.

import { taskDefinitions, type Measure, type TaskNode } from '@vzn/vx'

/** The plugin's name: core keeps a plugin's measures under it. */
const PLUGIN = '@vzn/vx-dte'

/** A worker size as its measures are defined by: its name and what it is. */
export interface MeasuredSize {
  readonly name: string
  readonly platform: string
  readonly cpu: number
  readonly memory: number
  readonly runsOn: string | undefined
}

/** A size's worker as a task: its warm-up (ms), and the cores its machine spends besides the run's tasks. */
export const workerId = (size: string): string => `${PLUGIN}#worker:${size}`
/** How much later each next worker of a size joins than the one before (ms). */
export const spreadId = (size: string): string => `${PLUGIN}#join-spread:${size}`
/**
 * How long a size's tasks took against history's time for them: ms per 1000 ms history said. History keeps a
 * task's time alone; packed four to a small, main 4c30e53's shards took 1.6 to 2 times it, Mac tasks 1.05
 * (2026-11-19), so a plan read from history alone asked for too few smalls.
 */
export const paceId = (size: string): string => `${PLUGIN}#pace:${size}`
/**
 * How far a size's tasks' times strayed from history's: the spread of took / history over its mean, per 1000.
 * Main runs' was 0.22-0.25 every run; a plan that read it as 0 at its start planned each lane to end on the dot
 * (main 9600386, 2026-11-19).
 */
export const paceSpreadId = (size: string): string => `${PLUGIN}#pace-spread:${size}`
/** A server as a task: its start (ms, spawn to ready) and its base, the cores it uses with no dependant's work (`server-fit.ts`). */
export const baseId = (server: string): string => `${PLUGIN}#server-base:${server}`
/** The most memory a server's process tree held, MiB: a measure keeps a time, whole numbers. */
export const serverMemoryId = (server: string): string => `${PLUGIN}#server-memory:${server}`
const MIB = 1024 * 1024

const hash = (s: string): string => Bun.hash.xxHash3(s).toString(16).padStart(16, '0')

/** Each measure of `sizes` and of the graph's servers, id → definition hash. */
export function measureDefs(
  sizes: readonly MeasuredSize[],
  nodes: ReadonlyMap<string, TaskNode>,
): Map<string, string> {
  const out = new Map<string, string>()
  for (const s of sizes) {
    const def = JSON.stringify([s.platform, s.cpu, s.memory, s.runsOn ?? null])
    for (const id of [workerId(s.name), spreadId(s.name), paceId(s.name), paceSpreadId(s.name)])
      out.set(id, hash(`${id}\0${def}`))
  }
  const servers = [...nodes.values()].filter((n) => n.config.exec?.persistent !== undefined)
  for (const [server, def] of taskDefinitions(servers)) {
    for (const id of [baseId(server), serverMemoryId(server)]) out.set(id, hash(`${id}\0${def}`))
  }
  return out
}

/** What a run learned, as the plan reads it. */
export interface Learned {
  /** Each size's warm-up (ms). */
  readonly warmUps: Map<string, number>
  /** Each size's join spread (ms). */
  readonly spreads: Map<string, number>
  /** Each size's pace: how many times history's time its tasks took. */
  readonly paces: Map<string, number>
  /** Each size's spread of took / history over its mean. */
  readonly paceSpreads: Map<string, number>
  /** Each server's base (cores). */
  readonly bases: Map<string, number>
  /** Each server's start (ms): what the first task needing it on a worker waits. */
  readonly starts: Map<string, number>
  /** The memory each server holds (bytes). */
  readonly memories: Map<string, number>
}

/** The measures history forecast (`measuresFor`), by what each is of. */
export function learnedOf(
  got: ReadonlyMap<string, { durationMs: number; cores?: number }>,
): Learned {
  const out: Learned = {
    warmUps: new Map(),
    spreads: new Map(),
    paces: new Map(),
    paceSpreads: new Map(),
    bases: new Map(),
    starts: new Map(),
    memories: new Map(),
  }
  for (const [id, m] of got) {
    const name = id.slice(id.indexOf(':') + 1)
    if (id.startsWith(`${PLUGIN}#worker:`)) {
      out.warmUps.set(name, m.durationMs)
    } else if (id.startsWith(`${PLUGIN}#join-spread:`)) out.spreads.set(name, m.durationMs)
    else if (id.startsWith(`${PLUGIN}#pace:`)) {
      if (m.durationMs > 0) out.paces.set(name, m.durationMs / 1000)
    } else if (id.startsWith(`${PLUGIN}#pace-spread:`)) {
      if (m.durationMs > 0) out.paceSpreads.set(name, m.durationMs / 1000)
    } else if (id.startsWith(`${PLUGIN}#server-base:`)) {
      if (m.cores !== undefined) out.bases.set(name, m.cores)
      if (m.durationMs > 0) out.starts.set(name, m.durationMs)
    } else if (id.startsWith(`${PLUGIN}#server-memory:`)) out.memories.set(name, m.durationMs * MIB)
  }
  return out
}

/**
 * A warm-up past this many times history's is mostly the CI's queue, not
 * the worker's start: kept whole, main ef6a822's Macs, queued 322 s, made
 * the next run plan its Linux work to a 139 s Mac join; the Mac joined at
 * 25 s, and the run ended 34 s past its ideal asking workers late
 * (2026-11-12). Capped, a slower start is still learned, a run at a time.
 */
const QUEUED_PAST = 2

/**
 * This run's measures: each size a worker of joined (its least warm-up,
 * capped at `QUEUED_PAST` times history's `known`), each size two joined
 * (its spread), each server this run
 * fitted a base of or started (`starts`), and each one's memory. Only those `defs` defines.
 */
export function runMeasures(
  defs: ReadonlyMap<string, string>,
  run: {
    warmUps: ReadonlyMap<string, number>
    spreads: ReadonlyMap<string, number>
    paces?: ReadonlyMap<string, number>
    paceSpreads?: ReadonlyMap<string, number>
    bases: ReadonlyMap<string, number>
    starts?: ReadonlyMap<string, number>
    memories?: ReadonlyMap<string, number>
  },
  known: ReadonlyMap<string, number> = new Map(),
): Measure[] {
  const out: Measure[] = []
  const add = (id: string, durationMs: number, cores?: number): void => {
    const def = defs.get(id)
    if (def === undefined) return
    out.push(cores === undefined ? { id, def, durationMs } : { id, def, durationMs, cores })
  }
  for (const [size, ms] of run.warmUps)
    add(workerId(size), Math.min(ms, QUEUED_PAST * (known.get(size) ?? Infinity)))
  for (const [size, ms] of run.spreads) add(spreadId(size), ms)
  for (const [size, pace] of run.paces ?? []) add(paceId(size), Math.round(pace * 1000))
  for (const [size, cv] of run.paceSpreads ?? []) add(paceSpreadId(size), Math.round(cv * 1000))
  for (const [server, cores] of run.bases) add(baseId(server), run.starts?.get(server) ?? 0, cores)
  for (const [server, bytes] of run.memories ?? [])
    add(serverMemoryId(server), Math.ceil(bytes / MIB))
  return out
}
