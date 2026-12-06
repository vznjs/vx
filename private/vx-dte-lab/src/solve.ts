// The best run a scenario allows, found by trying every move, not by an algorithm:
// each task, in every order its dependencies allow, on every worker that can run it
// (one already asked, or a new one of each kind), on every distinct set of its cores,
// at every start that lines up with another task. Every worker joins as its first task
// starts. Best = least wall time, then least CPU (cores from ask to leave), then fewest
// workers. A branch that cannot beat the best found is cut; past `budget` moves the
// search stops and says so.

import { kindsOf, platformOf, revive, runs, type Scenario, type SimTask } from './scenario.ts'
import { coresOf, fitRows, type Lane, type Rows, type Schedule, type Slot } from './schedule.ts'

export interface Solution {
  readonly schedule: Schedule
  /** Every move was tried: no run of this scenario is better. */
  readonly exhaustive: boolean
  readonly moves: number
}

interface Worker {
  readonly kind: string
  readonly k: number
  readonly cores: number
  readonly platform: string
  readonly startup: number
  rows: Rows
  first: number
  last: number
}

interface Best {
  wall: number
  held: number
  workers: number
  slots: Slot[]
  lanes: Lane[]
}

const EPS = 1e-6

export function solve(json: Scenario, budget = 2_000_000): Solution {
  const s = revive(json)
  const tasks = s.tasks
  const byId = new Map(tasks.map((t) => [t.id, t]))
  const ms = (t: SimTask): number => t.ran?.ms ?? 0
  const after = (t: SimTask): number => t.ran?.afterMs ?? 0
  const hit = (t: SimTask): number =>
    t.cache && t.ran === undefined ? (s.options.restoreMs ?? 0) : 0
  // Smaller kinds first: the first runs tried hold fewer cores, so the CPU bound cuts early.
  const kinds = kindsOf(s)
    .map((z) => ({
      name: z.name,
      cores: z.cpu,
      max: z.max,
      platform: z.platform ?? s.options.home ?? s.sizes[0]?.platform ?? '',
      startup: (k: number) =>
        s.warmUps?.find((w) => w.size === z.name && w.k === k)?.ms ?? z.startupMs,
    }))
    .sort((a, b) => a.cores - b.cores)
  const deps = new Map(tasks.map((t) => [t.id, t.deps.filter((d) => byId.has(d))]))
  const dependants = new Map<string, string[]>(tasks.map((t) => [t.id, []]))
  for (const [id, ds] of deps) for (const d of ds) dependants.get(d)!.push(id)
  // The longest chain from each task to the end, itself included: no run ends sooner.
  const tail = new Map<string, number>()
  const tailOf = (id: string): number => {
    const v = tail.get(id)
    if (v !== undefined) return v
    const t = byId.get(id)!
    const own = runs(t) ? ms(t) + after(t) : hit(t)
    const out = own + Math.max(0, ...dependants.get(id)!.map(tailOf))
    tail.set(id, out)
    return out
  }
  for (const t of tasks) tailOf(t.id)
  const quickest = new Map<string, number>()
  for (const z of kinds)
    quickest.set(z.platform, Math.min(quickest.get(z.platform) ?? Infinity, z.startup(1)))
  const widest = new Map<string, number>()
  for (const z of kinds) widest.set(z.platform, Math.max(widest.get(z.platform) ?? 0, z.cores))
  const work = new Map(tasks.map((t) => [t.id, runs(t) ? ms(t) * coresOf(t) : 0]))

  const end = new Map<string, number>()
  const slots: Slot[] = []
  const workers: Worker[] = []
  let moves = 0
  // Tasks are placed in the order they start: every run where no task could start sooner is
  // reached this way once, not once per order of tasks that do not touch.
  let lastStart = 0
  let lastId = ''
  let best: Best | undefined
  let left = tasks.filter(runs).reduce((n, t) => n + work.get(t.id)!, 0)

  const ready = (t: SimTask): number => Math.max(0, ...deps.get(t.id)!.map((d) => end.get(d)!))
  const held = (): number =>
    workers.reduce((n, w) => n + w.cores * (w.last - w.first + w.startup), 0)

  /** Hits whose dependencies are done end after them, on no worker. */
  const settleHits = (): string[] => {
    const done: string[] = []
    for (let again = true; again;) {
      again = false
      for (const t of tasks)
        if (!runs(t) && !end.has(t.id) && deps.get(t.id)!.every((d) => end.has(d))) {
          end.set(t.id, ready(t) + hit(t))
          done.push(t.id)
          again = true
        }
    }
    return done
  }

  /** No kind ever had more workers at once than its max. */
  const withinMax = (): boolean =>
    kinds.every((z) => {
      const spans = workers
        .filter((w) => w.kind === z.name)
        .map((w) => [w.first - w.startup, w.last] as const)
      return spans.every(
        ([a]) => spans.filter(([b, c]) => b <= a + EPS && c > a + EPS).length <= z.max,
      )
    })

  const record = (): void => {
    if (!withinMax()) return
    const wall = Math.max(0, ...end.values())
    const h = held()
    if (
      best !== undefined &&
      (wall > best.wall + EPS ||
        (wall > best.wall - EPS &&
          (h > best.held + EPS || (h > best.held - EPS && workers.length >= best.workers))))
    )
      return
    best = {
      wall,
      held: h,
      workers: workers.length,
      slots: slots.map((x) => ({ ...x })),
      lanes: workers.map((w) => ({
        id: `${w.kind}#${w.k}`,
        size: w.kind,
        cores: w.cores,
        platform: w.platform,
        spawnAt: w.first - w.startup,
        joinAt: w.first,
        leaveAt: w.last,
      })),
    }
  }

  const search = (): void => {
    if (++moves > budget) return
    const todo = tasks.filter((t) => runs(t) && !end.has(t.id))
    if (todo.length === 0) return record()
    // No run from here ends sooner than each task's chain from its earliest start.
    let wallLb = Math.max(0, ...end.values())
    for (const t of todo) {
      const known = deps.get(t.id)!.filter((d) => end.has(d))
      const from = Math.max(quickest.get(platformOf(s, t)) ?? 0, ...known.map((d) => end.get(d)!))
      wallLb = Math.max(wallLb, from + tailOf(t.id))
    }
    if (best !== undefined && wallLb > best.wall + EPS) return
    // Nor holds less than the work left beside the workers asked so far.
    const heldLb = Math.max(held(), left + workers.reduce((n, w) => n + w.cores * w.startup, 0))
    if (best !== undefined && wallLb > best.wall - EPS && heldLb > best.held + EPS) return

    const eligible = todo
      .filter((t) => deps.get(t.id)!.every((d) => end.has(d)))
      // Sooner ready first, in the order a tie is placed: the first runs tried start every task
      // as soon as it can, so the bounds cut early.
      .sort((a, b) => ready(a) - ready(b) || (a.id < b.id ? -1 : 1))
    for (const t of eligible) {
      // A task never runs on fewer cores than it books, unless no kind has that many: then
      // on the biggest, as the sim runs it.
      const need = Math.min(coresOf(t), widest.get(platformOf(s, t)) ?? 0)
      const n = Math.ceil(need - 1e-9)
      const from = ready(t)
      const p = platformOf(s, t)
      const tryOn = (w: Worker, fresh: boolean): void => {
        const lo = fresh ? Math.max(from, w.startup) : Math.max(from, w.first)
        // Cores with the same bookings are the same choice; the soonest free are tried first.
        const seen = new Set<string>()
        const choices: { r: number; earliest: number }[] = []
        for (let r = 0; r + n <= w.cores; r++) {
          const shape = JSON.stringify(w.rows.slice(r, r + n))
          if (seen.has(shape)) continue
          seen.add(shape)
          choices.push({ r, earliest: fitRows(w.rows, r, n, ms(t), lo) })
        }
        choices.sort((x, y) => x.earliest - y.earliest)
        for (const { r, earliest } of choices) {
          // Its earliest start, or later to end with or start beside a task already placed:
          // a later start can share a worker that a sooner one would have to ask.
          // Ready times of tasks not placed yet count too: a task may wait to start with one.
          const soon = eligible.filter((u) => u !== t).map(ready)
          const marks = [...end.values(), ...slots.map((x) => x.start), ...soon]
          const starts = [
            ...new Set([earliest, ...marks, ...marks.map((e) => e - ms(t) - after(t))]),
          ]
            .filter((at) => at >= earliest - EPS)
            .sort((x, y) => x - y)
          for (const start of starts) {
            if (fitRows(w.rows, r, n, ms(t), start) > start + EPS) continue
            // A worker joins as its first task starts: one that would join sooner moves later.
            if (!fresh && start < w.first - EPS) continue
            if (start < lastStart - EPS || (start < lastStart + EPS && t.id < lastId)) continue
            const was = { first: w.first, last: w.last, rows: w.rows }
            w.rows = w.rows.map((row, i) =>
              i >= r && i < r + n ? [...row, { from: start, to: start + ms(t) }] : row,
            )
            if (fresh) w.first = start
            w.last = Math.max(w.last, start + ms(t) + after(t))
            end.set(t.id, start + ms(t) + after(t))
            slots.push({
              id: t.id,
              worker: `${w.kind}#${w.k}`,
              start,
              row: r,
              free: start + ms(t),
              end: start + ms(t) + after(t),
            })
            left -= work.get(t.id)!
            const prev = [lastStart, lastId] as const
            ;[lastStart, lastId] = [start, t.id]
            const hits = settleHits()
            search()
            ;[lastStart, lastId] = prev
            for (const h of hits) end.delete(h)
            left += work.get(t.id)!
            slots.pop()
            end.delete(t.id)
            w.first = was.first
            w.last = was.last
            w.rows = was.rows
            if (moves > budget) return
          }
        }
      }
      for (const w of workers)
        if (w.platform === p && w.cores >= need) {
          tryOn(w, false)
          if (moves > budget) return
        }
      for (const z of kinds) {
        if (z.platform !== p || z.cores < need) continue
        // A kind's max is how many run at once: one that left frees its place.
        const same = workers.filter((w) => w.kind === z.name)
        const k = same.length + 1
        if (same.filter((w) => w.last > from - z.startup(k) + EPS).length >= z.max) continue
        const w: Worker = {
          kind: z.name,
          k,
          cores: z.cores,
          platform: z.platform,
          startup: z.startup(k),
          rows: Array.from({ length: z.cores }, () => []),
          first: Infinity,
          last: 0,
        }
        workers.push(w)
        tryOn(w, true)
        workers.pop()
        if (moves > budget) return
      }
    }
  }

  settleHits()
  search()
  const b = best
  return {
    schedule:
      b === undefined
        ? { lanes: [], slots: [], endMs: 0 }
        : { lanes: b.lanes, slots: b.slots, endMs: b.wall },
    exhaustive: moves <= budget,
    moves,
  }
}
