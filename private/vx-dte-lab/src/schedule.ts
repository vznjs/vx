// A run as a timeline: each worker's lane and each task's slot on it, the
// planner's or one drawn by hand. Pure, so the browser and the tests share it.

import { bookedCores } from '../node_modules/@vzn/vx-dte/src/plan/model.ts'
import { firstStartup, platformOf, runs, type Scenario, type SimTask } from './scenario.ts'

export interface Lane {
  readonly id: string
  readonly size: string
  readonly cores: number
  readonly platform: string
  readonly spawnAt: number
  /** None: it never joined (cancelled before its startup ended). */
  readonly joinAt?: number
  readonly leaveAt: number
  readonly cancelled?: boolean
  readonly lost?: boolean
}

export interface Slot {
  readonly id: string
  readonly worker: string
  readonly start: number
  /** Its command's end: its cores are free from here. */
  readonly free: number
  /** Checked and saved: its dependants may start. */
  readonly end: number
}

export interface Schedule {
  readonly lanes: readonly Lane[]
  readonly slots: readonly Slot[]
  readonly endMs: number
}

export interface Gap {
  readonly worker: string
  readonly from: number
  readonly to: number
}

export interface Wait {
  readonly task: string
  readonly readyAt: number
  readonly startAt: number
  /** Of the wait, how long a worker it could run on had the cores free. */
  readonly freeMs: number
}

export interface Metrics {
  readonly endMs: number
  /** Each task at its earliest: its platform's first startup, then its chain. The end to reach. */
  readonly lineMs: number
  readonly overLineMs: number
  /** The longest chain of task times, no startup. */
  readonly criticalPathMs: number
  readonly criticalPath: readonly string[]
  /** Core-ms the workers were held, each from its ask to its leave, startup included. */
  readonly heldCoreMs: number
  /** The least compute the run can take: every task's core time, and the startups of the fewest workers that fit it by the line. */
  readonly floorCoreMs: number
  readonly overFloorCoreMs: number
  readonly workers: number
  readonly minWorkers: number
  /** Joined and ran nothing. */
  readonly empty: readonly string[]
  /** Asked, then let go before it joined. */
  readonly cancelled: readonly string[]
  readonly gaps: readonly Gap[]
  readonly gapMs: number
  /** Online cores no task used. */
  readonly idleCoreMs: number
  /** Tasks that waited while a worker of their platform had the cores free. */
  readonly fakeWaits: readonly Wait[]
  readonly fakeWaitMs: number
  /** Moments a worker's tasks booked more cores than it has: each runs slower. */
  readonly overbooked: readonly string[]
  /** What makes the run impossible: a task before its dependencies, on a worker not there yet, or never. */
  readonly violations: readonly string[]
}

const msOf = (t: SimTask): number => t.ran?.ms ?? 0
const afterOf = (t: SimTask): number => t.ran?.afterMs ?? 0
/** The cores a task books, as the planner books them: a whole core at least. */
export const coresOf = (t: SimTask): number => bookedCores(t.ran?.cores ?? 1)

/** Each platform's earliest startup: the first worker of its quickest size. */
function startups(s: Scenario): Map<string, number> {
  const out = new Map<string, number>()
  for (const z of s.sizes) {
    const p = z.platform ?? s.options.home ?? s.sizes[0]?.platform ?? ''
    out.set(p, Math.min(out.get(p) ?? Infinity, firstStartup(s, z)))
  }
  return out
}

/** The graph in an order where each task follows its dependencies. */
function ordered(tasks: readonly SimTask[]): SimTask[] {
  const byId = new Map(tasks.map((t) => [t.id, t]))
  const seen = new Set<string>()
  const out: SimTask[] = []
  const visit = (t: SimTask): void => {
    if (seen.has(t.id)) return
    seen.add(t.id)
    for (const d of t.deps) {
      const u = byId.get(d)
      if (u !== undefined) visit(u)
    }
    out.push(t)
  }
  for (const t of tasks) visit(t)
  return out
}

/** A hit's end after its dependencies: its restore, as the sim's `ready` waits it. */
const hitMs = (s: Scenario, t: SimTask): number =>
  t.cache && t.ran === undefined ? (s.options.restoreMs ?? 0) : 0

/** The line, the chain and its tasks. */
export function line(s: Scenario): { lineMs: number; criticalPathMs: number; path: string[] } {
  const up = startups(s)
  const ef = new Map<string, number>()
  const chain = new Map<string, number>()
  const via = new Map<string, string | undefined>()
  for (const t of ordered(s.tasks)) {
    const w = runs(t) ? msOf(t) + afterOf(t) : hitMs(s, t)
    let est = runs(t) ? (up.get(platformOf(s, t)) ?? 0) : 0
    let c = 0
    let from: string | undefined
    for (const d of t.deps) {
      est = Math.max(est, ef.get(d) ?? 0)
      if ((chain.get(d) ?? 0) > c) {
        c = chain.get(d)!
        from = d
      }
    }
    ef.set(t.id, est + w)
    chain.set(t.id, c + w)
    via.set(t.id, from)
  }
  let lineMs = 0
  for (const v of ef.values()) lineMs = Math.max(lineMs, v)
  let last: string | undefined
  let criticalPathMs = 0
  for (const [id, v] of chain)
    if (v > criticalPathMs) {
      criticalPathMs = v
      last = id
    }
  const path: string[] = []
  for (let at = last; at !== undefined; at = via.get(at)) path.unshift(at)
  return { lineMs, criticalPathMs, path }
}

/** Load over time on one lane: change points, and the cores in use from each. */
function loadOf(slots: readonly Slot[], cores: ReadonlyMap<string, number>, cap: number) {
  const ev: [number, number][] = []
  for (const x of slots) {
    if (x.free <= x.start) continue
    // One bigger than its worker takes the worker whole, slowed.
    const c = Math.min(cap, cores.get(x.id) ?? 1)
    ev.push([x.start, c], [x.free, -c])
  }
  ev.sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const at: number[] = []
  const used: number[] = []
  let u = 0
  for (const [t, d] of ev) {
    u += d
    if (at.length > 0 && at[at.length - 1] === t) used[used.length - 1] = u
    else {
      at.push(t)
      used.push(u)
    }
  }
  return {
    at,
    used,
    /** Cores in use at `t`. */
    get(t: number): number {
      let lo = 0
      let hi = at.length - 1
      let r = -1
      while (lo <= hi) {
        const m = (lo + hi) >> 1
        if (at[m]! <= t) {
          r = m
          lo = m + 1
        } else hi = m - 1
      }
      return r < 0 ? 0 : Math.max(0, used[r]!)
    },
  }
}

/** When each task can start under `sched`: its dependencies saved (a hit restored). */
function readyTimes(s: Scenario, sched: Schedule): Map<string, number> {
  const slot = new Map(sched.slots.map((x) => [x.id, x]))
  const ready = new Map<string, number>()
  const end = new Map<string, number>()
  for (const t of ordered(s.tasks)) {
    let r = 0
    for (const d of t.deps) r = Math.max(r, end.get(d) ?? 0)
    ready.set(t.id, r)
    const x = slot.get(t.id)
    end.set(t.id, x !== undefined ? x.end : runs(t) ? Infinity : r + hitMs(s, t))
  }
  return ready
}

export function metrics(s: Scenario, sched: Schedule): Metrics {
  const byId = new Map(s.tasks.map((t) => [t.id, t]))
  const cores = new Map(s.tasks.map((t) => [t.id, coresOf(t)]))
  const { lineMs, criticalPathMs, path } = line(s)
  const up = startups(s)
  const violations: string[] = []
  const overbooked: string[] = []

  // The floor: per platform, its work on the fewest of its biggest workers that end by the line.
  let floorCoreMs = 0
  let minWorkers = 0
  const work = new Map<string, number>()
  for (const t of s.tasks)
    if (runs(t))
      work.set(platformOf(s, t), (work.get(platformOf(s, t)) ?? 0) + msOf(t) * coresOf(t))
  for (const [p, w] of work) {
    const of = s.sizes.filter(
      (z) => (z.platform ?? s.options.home ?? s.sizes[0]?.platform ?? '') === p,
    )
    const cpu = Math.max(0, ...of.map((z) => z.cpu))
    const startup = up.get(p) ?? 0
    const window = Math.max(1, lineMs - startup)
    const n = cpu === 0 ? 0 : Math.max(1, Math.ceil(w / (cpu * window) - 1e-9))
    minWorkers += n
    floorCoreMs += w + n * startup * cpu
  }

  const lanes = new Map(sched.lanes.map((l) => [l.id, l]))
  const onLane = new Map<string, Slot[]>()
  for (const x of sched.slots) {
    const l = lanes.get(x.worker)
    if (l === undefined) {
      violations.push(`${x.id} is on ${x.worker}, which is no worker`)
      continue
    }
    onLane.set(l.id, [...(onLane.get(l.id) ?? []), x])
    const t = byId.get(x.id)
    if (t === undefined) {
      violations.push(`${x.id} is in no graph`)
      continue
    }
    if (platformOf(s, t) !== l.platform)
      violations.push(`${x.id} runs on ${platformOf(s, t)}, not ${l.id}'s ${l.platform}`)
    if (l.joinAt === undefined) violations.push(`${x.id} is on ${l.id}, which never joins`)
    else if (x.start < l.joinAt - 0.5)
      violations.push(`${x.id} starts at ${sec(x.start)}, before ${l.id} joins at ${sec(l.joinAt)}`)
  }
  for (const t of s.tasks)
    if (runs(t) && !sched.slots.some((x) => x.id === t.id)) violations.push(`${t.id} never runs`)
  const ready = readyTimes(s, sched)
  for (const x of sched.slots)
    if (x.start < (ready.get(x.id) ?? 0) - 0.5)
      violations.push(
        `${x.id} starts at ${sec(x.start)}, before its dependencies end at ${sec(ready.get(x.id)!)}`,
      )

  let heldCoreMs = 0
  let idleCoreMs = 0
  let gapMs = 0
  const gaps: Gap[] = []
  const empty: string[] = []
  const cancelled: string[] = []
  const loads = new Map<string, ReturnType<typeof loadOf>>()
  for (const l of sched.lanes) {
    heldCoreMs += l.cores * Math.max(0, l.leaveAt - l.spawnAt)
    const mine = onLane.get(l.id) ?? []
    const load = loadOf(mine, cores, l.cores)
    loads.set(l.id, load)
    if (l.joinAt === undefined) {
      cancelled.push(l.id)
      continue
    }
    if (mine.length === 0) empty.push(l.id)
    for (let i = 0; i < load.at.length; i++)
      if (load.used[i]! > l.cores + 1e-9 && load.at[i]! < l.leaveAt) {
        overbooked.push(
          `${l.id} books ${+load.used[i]!.toFixed(2)} cores of ${l.cores} at ${sec(load.at[i]!)}`,
        )
        break
      }
    // Its online time, piece by piece: idle cores, and spans with nothing running.
    const join = l.joinAt
    const points = [join, ...load.at.filter((t) => t > join && t < l.leaveAt), l.leaveAt]
    for (let i = 0; i + 1 < points.length; i++) {
      const a = points[i]!
      const b = points[i + 1]!
      if (b <= a) continue
      const u = load.get(a)
      idleCoreMs += Math.max(0, l.cores - u) * (b - a)
      if (u === 0) {
        const last = gaps[gaps.length - 1]
        if (last !== undefined && last.worker === l.id && last.to === a)
          gaps[gaps.length - 1] = { ...last, to: b }
        else gaps.push({ worker: l.id, from: a, to: b })
        gapMs += b - a
      }
    }
  }

  const fakeWaits: Wait[] = []
  let fakeWaitMs = 0
  for (const x of sched.slots) {
    const r = ready.get(x.id) ?? 0
    if (x.start <= r + 0.5) continue
    const t = byId.get(x.id)!
    const need = coresOf(t)
    const p = platformOf(s, t)
    const can = sched.lanes.filter(
      (l) => l.platform === p && l.joinAt !== undefined && l.joinAt < x.start && l.leaveAt > r,
    )
    const points = new Set<number>([r, x.start])
    for (const l of can) {
      if (l.joinAt! > r) points.add(l.joinAt!)
      if (l.leaveAt < x.start) points.add(l.leaveAt)
      for (const at of loads.get(l.id)!.at) if (at > r && at < x.start) points.add(at)
    }
    const ps = [...points].sort((a, b) => a - b)
    let free = 0
    for (let i = 0; i + 1 < ps.length; i++) {
      const a = ps[i]!
      const b = ps[i + 1]!
      const m = (a + b) / 2
      const any = can.some(
        (l) =>
          l.joinAt! <= m &&
          l.leaveAt > m &&
          l.cores - loads.get(l.id)!.get(m) >= Math.min(need, l.cores) - 1e-9,
      )
      if (any) free += b - a
    }
    if (free > 0.5) {
      fakeWaits.push({ task: x.id, readyAt: r, startAt: x.start, freeMs: free })
      fakeWaitMs += free
    }
  }
  fakeWaits.sort((a, b) => b.freeMs - a.freeMs)

  return {
    endMs: sched.endMs,
    lineMs,
    overLineMs: sched.endMs - lineMs,
    criticalPathMs,
    criticalPath: path,
    heldCoreMs,
    floorCoreMs,
    overFloorCoreMs: heldCoreMs - floorCoreMs,
    workers: sched.lanes.filter((l) => l.joinAt !== undefined).length,
    minWorkers,
    empty,
    cancelled,
    gaps,
    gapMs,
    idleCoreMs,
    fakeWaits,
    fakeWaitMs,
    overbooked,
    violations,
  }
}

const sec = (ms: number): string => `${(ms / 1000).toFixed(1)} s`

/**
 * `sched` with each slot's command and save from its start, each lane's
 * join from its spawn and startup, and each lane leaving once its last
 * task is saved: what a drawn run takes.
 */
export function settle(s: Scenario, sched: Schedule): Schedule {
  const byId = new Map(s.tasks.map((t) => [t.id, t]))
  const slots = sched.slots.map((x) => {
    const t = byId.get(x.id)
    const start = Math.max(0, x.start)
    return t === undefined
      ? x
      : { ...x, start, free: start + msOf(t), end: start + msOf(t) + afterOf(t) }
  })
  const lanes = sched.lanes.map((l) => {
    const mine = slots.filter((x) => x.worker === l.id)
    const last = Math.max(l.joinAt ?? l.spawnAt, ...mine.map((x) => x.end))
    return { ...l, leaveAt: last }
  })
  const ready = readyTimes(s, { lanes, slots, endMs: 0 })
  let endMs = 0
  for (const x of slots) endMs = Math.max(endMs, x.end)
  // A hit after the last miss ends the run too.
  for (const t of s.tasks)
    if (!runs(t)) endMs = Math.max(endMs, (ready.get(t.id) ?? 0) + hitMs(s, t))
  return { lanes, slots, endMs }
}

/** The earliest start at or after `from` on `lane` for a task of `ms` and `need` cores beside `others`. */
function fitAt(
  lane: Lane,
  others: readonly Slot[],
  cores: ReadonlyMap<string, number>,
  need: number,
  ms: number,
  from: number,
): number {
  const load = loadOf(others, cores, lane.cores)
  const n = Math.min(lane.cores, need)
  const fits = (at: number): boolean =>
    [at, ...load.at.filter((p) => p > at && p < at + ms)].every(
      (p) => load.get(p) + n <= lane.cores + 1e-9,
    )
  const candidates = [from, ...others.map((y) => y.free).filter((f) => f > from)].sort(
    (a, b) => a - b,
  )
  return candidates.find(fits) ?? candidates[candidates.length - 1]!
}

/**
 * Where task `id` can start on worker `laneId`, at or after `from`: its
 * dependencies saved, the worker joined, its cores free for its whole
 * command beside every other task there. What a drag snaps to; undefined
 * where it can never run (a worker that never joined, another platform).
 */
export function earliestOn(
  s: Scenario,
  sched: Schedule,
  id: string,
  laneId: string,
  from: number,
): number | undefined {
  const t = s.tasks.find((u) => u.id === id)
  const l = sched.lanes.find((u) => u.id === laneId)
  if (t === undefined || l === undefined) return from
  if (l.joinAt === undefined || l.platform !== platformOf(s, t)) return undefined
  const others = sched.slots.filter((x) => x.id !== id)
  const ready = readyTimes(s, { ...sched, slots: others }).get(id) ?? 0
  const lo = Math.max(from, ready, l.joinAt ?? l.spawnAt)
  const cores = new Map(s.tasks.map((u) => [u.id, coresOf(u)]))
  return fitAt(
    l,
    others.filter((x) => x.worker === l.id),
    cores,
    coresOf(t),
    msOf(t),
    lo,
  )
}

/**
 * Every slot placed again, dependencies first: at its own start, or later
 * where its dependencies end later, its worker joins later or its cores
 * are taken (`keep` it); or at its earliest. A run drawn this way never
 * breaks the graph.
 */
export function place(s: Scenario, sched: Schedule, keep: (id: string) => boolean): Schedule {
  const byId = new Map(s.tasks.map((t) => [t.id, t]))
  const cores = new Map(s.tasks.map((t) => [t.id, coresOf(t)]))
  const lanes = new Map(sched.lanes.map((l) => [l.id, l]))
  const onLane = new Map<string, Slot[]>()
  const end = new Map<string, number>()
  const todo = [...sched.slots].sort((a, b) => a.start - b.start)
  const waiting = new Set(todo.map((x) => x.id))
  const out: Slot[] = []
  // Ends of tasks that run on no worker (hits, groups), as their dependencies end.
  const ready = (t: SimTask): number => {
    let r = 0
    for (const d of t.deps) r = Math.max(r, endOf(d))
    return r
  }
  const memo = new Map<string, number>()
  const endOf = (id: string): number => {
    if (end.has(id)) return end.get(id)!
    if (memo.has(id)) return memo.get(id)!
    const t = byId.get(id)
    const v = t === undefined ? 0 : ready(t) + hitMs(s, t)
    memo.set(id, v)
    return v
  }
  const upstream = (id: string, seen = new Set<string>()): boolean =>
    (byId.get(id)?.deps ?? []).some((d) => {
      if (seen.has(d)) return false
      seen.add(d)
      return waiting.has(d) || upstream(d, seen)
    })
  while (todo.length > 0) {
    let i = todo.findIndex((x) => !upstream(x.id))
    if (i < 0) i = 0
    const x = todo.splice(i, 1)[0]!
    waiting.delete(x.id)
    memo.clear()
    const t = byId.get(x.id)
    const l = lanes.get(x.worker)
    if (t === undefined || l === undefined) {
      end.set(x.id, x.end)
      out.push(x)
      continue
    }
    const mine = onLane.get(l.id) ?? []
    const lo = Math.max(keep(x.id) ? x.start : 0, ready(t), l.joinAt ?? l.spawnAt)
    const start = fitAt(l, mine, cores, coresOf(t), msOf(t), lo)
    const y = { ...x, start, free: start + msOf(t), end: start + msOf(t) + afterOf(t) }
    end.set(y.id, y.end)
    onLane.set(l.id, [...mine, y])
    out.push(y)
  }
  return settle(s, { ...sched, slots: out })
}

/** Every task that waits on `id`, directly or through others. */
export function dependants(s: Scenario, id: string): Set<string> {
  const out = new Set<string>()
  let grew = true
  while (grew) {
    grew = false
    for (const t of s.tasks)
      if (!out.has(t.id) && t.deps.some((d) => d === id || out.has(d))) {
        out.add(t.id)
        grew = true
      }
  }
  return out
}

/** Each slot at its earliest start on its own worker, in the order they start now. */
export function compact(s: Scenario, sched: Schedule): Schedule {
  return place(s, sched, () => false)
}
