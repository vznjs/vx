#!/usr/bin/env bun
// The best possible runs, written once on a developer's machine and committed: every
// shape, the starter and each small sim test case, under every mix of task times the
// Test button plays. The solver tries every move, so it is slow and never runs in CI;
// the planner is scored against what it wrote (`src/score.ts`, `tests/lab.test.ts`).
//
//   bun src/benchmark.ts          writes tests/best.json

import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { kindsOf, revive, runs, starter, type Scenario } from './scenario.ts'
import { play } from './play.ts'
import { metrics } from './schedule.ts'
import { SHAPES } from './shapes.ts'
import { solve } from './solve.ts'
import { variations, vary } from './stress.ts'

export const BEST = path.resolve(import.meta.dir, '../tests/best.json')
/** Enough for every case listed: the run says when one stops short, and leaves it out. */
const BUDGET = 20_000_000

/** One mix: each changed task's factor, its ideal line, and the least a run there can cost. */
export interface Best {
  readonly change: Readonly<Record<string, number>>
  readonly lineMs: number
  readonly wallMs: number
  readonly heldCoreMs: number
  readonly workers: number
}

export interface BestCase {
  readonly scenario: Scenario
  readonly mixes: readonly Best[]
}

/** The recorded sim test cases the lab lists: at most 3 projects and 10 tasks. */
function recorded(): Scenario[] {
  try {
    const saved = JSON.parse(
      readFileSync(path.resolve(import.meta.dir, '../.cases/cases.json'), 'utf8'),
    ) as {
      cases: Scenario[]
    }
    return saved.cases.filter(
      (c) =>
        c.tasks.length <= 10 &&
        new Set(c.tasks.map((t) => t.id.slice(0, Math.max(0, t.id.lastIndexOf('#'))))).size <= 3,
    )
  } catch {
    return []
  }
}

if (import.meta.main) {
  const all = [
    ...SHAPES,
    starter(),
    { ...starter(), name: 'Three projects, any size', anyKind: true },
    ...recorded(),
  ]
  const out: BestCase[] = []
  for (const json of all) {
    const { layout: _l, expected: _e, ...scenario } = json
    const s = revive(scenario as Scenario)
    if (kindsOf(s).length === 0) continue
    const ids = s.tasks.filter(runs).map((t) => t.id)
    const mixes: Best[] = []
    for (const factors of variations(ids)) {
      const scale = new Map(ids.map((id, i) => [id, factors[i]!]))
      const v = vary(s, scale, true)
      // The planner's own plays seed it: where tasks share a worker's cores past its size
      // (each slowed, as the sim runs them) the solver has no move, and a played run may win.
      const r = solve(v, BUDGET, [play(v), play(vary(s, scale, false))])
      if (!r.exhaustive) {
        console.error(`${s.name}: stopped short of every move, left out`)
        continue
      }
      const m = metrics(v, r.schedule)
      mixes.push({
        change: Object.fromEntries([...scale].filter(([, f]) => f !== 1)),
        lineMs: m.lineMs,
        wallMs: r.schedule.endMs,
        heldCoreMs: m.heldCoreMs,
        workers: new Set(r.schedule.slots.map((x) => x.worker)).size,
      })
    }
    out.push({ scenario: scenario as Scenario, mixes })
    console.error(`${s.name}: ${mixes.length} mixes`)
  }
  writeFileSync(BEST, `${JSON.stringify({ format: 'vx-dte-lab/best/1', cases: out })}\n`)
  console.error(
    `${out.reduce((n, c) => n + c.mixes.length, 0)} best runs in ${out.length} cases → ${BEST}`,
  )
}
