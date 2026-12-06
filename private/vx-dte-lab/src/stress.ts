// A drawn run against the planner under other task times: the same graph,
// each task faster, as history or slower, in every combination while that
// stays small, with history kept and with none. The drawn run keeps each
// task's worker, core and order and starts it as soon as it can; the
// planner plays each variation itself.

import { play } from './play.ts'
import { firstStartup, kindsOf, revive, runs, type Scenario } from './scenario.ts'
import { metrics, place, type Schedule } from './schedule.ts'

/** How a variation scales a task's time: faster, as history, slower. */
const FACTORS = [0.5, 1, 1.5] as const
/** Past this many combinations, each task varies alone, then all together. */
const MAX_COMBINATIONS = 729

export interface Row {
  /** Each changed task and its factor, e.g. `web#build ×1.5`; empty is the run as drawn. */
  readonly change: string
  readonly history: boolean
  readonly lineMs: number
  readonly planner: { readonly endMs: number; readonly heldCoreMs: number }
  readonly mine: { readonly endMs: number; readonly heldCoreMs: number }
  /** For a mix either run fails: its task times and both runs, to draw. */
  readonly drawn?: {
    readonly tasks: Scenario['tasks']
    readonly planner: Schedule
    readonly mine: Schedule
  }
}

/** Past the line, beyond the sim's own message latency of a few ms. */
const over = (endMs: number, lineMs: number): boolean => endMs > lineMs + 0.5
/** The planner's run beats yours: sooner, or as soon with less CPU. */
const beats = (p: Row['planner'], m: Row['mine']): boolean =>
  p.endMs < m.endMs - 0.5 ||
  (Math.abs(p.endMs - m.endMs) < 0.5 && p.heldCoreMs < m.heldCoreMs - 0.5)

/** Every mix of task times while that stays small, else each task alone and all together. */
export function variations(ids: readonly string[]): number[][] {
  const n = ids.length
  if (FACTORS.length ** n <= MAX_COMBINATIONS) {
    let out: number[][] = [[]]
    for (let i = 0; i < n; i++) out = out.flatMap((v) => FACTORS.map((f) => [...v, f]))
    return out
  }
  const out: number[][] = [ids.map(() => 1)]
  for (let i = 0; i < n; i++)
    for (const f of FACTORS) if (f !== 1) out.push(ids.map((_, j) => (j === i ? f : 1)))
  for (const f of FACTORS) if (f !== 1) out.push(ids.map(() => f))
  return out
}

/** The run's workers that ran a task: one that ran none costs nothing. */
const used = (r: Schedule): Schedule => ({
  ...r,
  lanes: r.lanes.filter((l) => r.slots.some((x) => x.worker === l.id)),
})

/** `s` with each task's time scaled, keeping what history said of it, or with no history. */
export function vary(s: Scenario, scale: ReadonlyMap<string, number>, history: boolean): Scenario {
  return {
    ...s,
    // A history run knows each kind's startup, as a real run does from its last one.
    ...(history
      ? {
          options: {
            ...s.options,
            warmUpsMs: {
              ...Object.fromEntries(kindsOf(s).map((z) => [z.name, firstStartup(s, z)])),
              ...s.options.warmUpsMs,
            },
          },
        }
      : {}),
    tasks: s.tasks.map((t) => {
      const f = scale.get(t.id) ?? 1
      const { known: _known, ...rest } = t
      const ran = t.ran === undefined ? undefined : { ...t.ran, ms: t.ran.ms * f }
      return { ...(history ? t : rest), ...(ran === undefined ? {} : { ran }) }
    }),
  }
}

export function stress(json: Scenario, mine: Schedule): Row[] {
  const s = revive(json)
  const ids = s.tasks.filter(runs).map((t) => t.id)
  const rows: Row[] = []
  for (const factors of variations(ids)) {
    const scale = new Map(ids.map((id, i) => [id, factors[i]!]))
    const change = ids
      .filter((id) => scale.get(id) !== 1)
      .map((id) => `${id} ×${scale.get(id)}`)
      .join(', ')
    for (const history of [true, false]) {
      const v = vary(s, scale, history)
      const p = play(v)
      const pm = metrics(v, p)
      const m = place(v, mine)
      const mm = metrics(v, used(m))
      const planner = { endMs: p.endMs, heldCoreMs: pm.heldCoreMs }
      const mineM = { endMs: m.endMs, heldCoreMs: mm.heldCoreMs }
      const fails = over(m.endMs, pm.lineMs) || over(p.endMs, pm.lineMs) || beats(planner, mineM)
      rows.push({
        change,
        history,
        lineMs: pm.lineMs,
        planner,
        mine: mineM,
        ...(fails ? { drawn: { tasks: v.tasks, planner: p, mine: m } } : {}),
      })
    }
  }
  return rows
}
