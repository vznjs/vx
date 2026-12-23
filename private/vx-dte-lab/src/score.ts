#!/usr/bin/env bun
// The planner against the best possible runs (`tests/best.json`): every case and mix,
// played with history and with none. Prints how many end at the best and every gap, in
// the planner's order: wall, then CPU, then workers. Plays only; never runs the solver.
//
//   bun src/score.ts [--all]      --all lists every gap, not the worst 20

import { readFileSync } from 'node:fs'
import { type Best, BEST, type BestCase } from './benchmark.ts'
import { play } from './play.ts'
import { revive } from './scenario.ts'
import { metrics } from './schedule.ts'
import { vary } from './stress.ts'

export interface Score {
  readonly name: string
  readonly change: string
  readonly history: boolean
  readonly best: Best
  readonly wallMs: number
  readonly heldCoreMs: number
  readonly workers: number
  /** It broke a rule (a task on fewer cores than it books, …): no answer at all. */
  readonly broken: readonly string[]
}

/** Every case and mix played by the planner checked out beside the lab. */
export function score(cases: readonly BestCase[]): Score[] {
  const out: Score[] = []
  for (const c of cases) {
    const s = revive(c.scenario)
    for (const best of c.mixes) {
      for (const history of [true, false]) {
        const v = vary(s, new Map(Object.entries(best.change)), history)
        const p = play(v)
        const m = metrics(v, p)
        out.push({
          name: s.name,
          change: Object.entries(best.change)
            .map(([id, f]) => `${id} ×${f}`)
            .join(', '),
          history,
          best,
          wallMs: p.endMs,
          heldCoreMs: m.heldCoreMs,
          workers: new Set(p.slots.map((x) => x.worker)).size,
          broken: m.violations,
        })
      }
    }
  }
  return out
}

/** Gaps this small are the sim's steps (it decides a ms or two after an event), not a choice. */
export const SAME_MS = 5

/** How far a run is from the best, in the order that decides: 0 is the best. */
export const gap = (x: Score): [number, number, number] => [
  Math.max(0, x.wallMs - x.best.wallMs),
  Math.max(0, x.heldCoreMs - x.best.heldCoreMs),
  Math.max(0, x.workers - x.best.workers),
]

if (import.meta.main) {
  const { cases } = JSON.parse(readFileSync(BEST, 'utf8')) as { cases: BestCase[] }
  const rows = score(cases)
  const at = rows.filter((x) => x.broken.length === 0 && gap(x).every((g) => g < SAME_MS))
  const broken = rows.filter((x) => x.broken.length > 0)
  const off = rows
    .filter((x) => x.broken.length === 0 && !at.includes(x))
    .sort((a, b) => gap(b)[0] - gap(a)[0] || gap(b)[1] - gap(a)[1] || gap(b)[2] - gap(a)[2])
  const s = (ms: number) => `${(ms / 1000).toFixed(1)} s`
  console.log(
    `${rows.length} runs: ${at.length} at the best, ${off.length} behind, ${broken.length} break a rule`,
  )
  console.log(
    `behind on wall ${off.filter((x) => gap(x)[0] >= SAME_MS).length}, on CPU only ${off.filter((x) => gap(x)[0] < SAME_MS && gap(x)[1] >= SAME_MS).length}, on workers only ${off.filter((x) => gap(x)[0] < SAME_MS && gap(x)[1] < SAME_MS).length}`,
  )
  for (const x of process.argv.includes('--all') ? off : off.slice(0, 20)) {
    const [w, c, n] = gap(x)
    console.log(
      `${x.name} [${x.change || 'as is'}] ${x.history ? 'history' : 'no history'}: wall ${s(x.wallMs)} vs ${s(x.best.wallMs)}${w >= SAME_MS ? ` +${s(w)}` : ''}, CPU ${(x.heldCoreMs / 1000).toFixed(1)} vs ${(x.best.heldCoreMs / 1000).toFixed(1)} core·s, workers ${x.workers} vs ${x.best.workers}${n > 0 && w < SAME_MS && c < SAME_MS ? ' (+workers)' : ''}`,
    )
  }
  for (const x of broken.slice(0, 10))
    console.log(`breaks: ${x.name} [${x.change || 'as is'}]: ${x.broken.join('; ')}`)
}
