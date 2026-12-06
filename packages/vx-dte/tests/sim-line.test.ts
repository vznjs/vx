// M, 2026-12-06, the DTE rules every case here holds a run to:
// 1. It ends by the first worker's startup + the critical path (the line).
// 2. No worker joins and runs nothing.
// Small graphs a person can check by hand, every task as history, one task
// at a time shorter or longer than history, and with no history at all.
// A case main's planner still fails is `it.failing`: it errors once fixed.
import { expect, it } from 'bun:test'
import { simulate, type SimTask } from './sim.js'

type Row = readonly [id: string, deps: readonly string[], history: number, ms: number]

function check(rows: readonly Row[], known: boolean, cpu: number, startup: number): void {
  const graph = rows.map(([id, deps, h, ms]): SimTask => ({
    id,
    deps,
    exec: true,
    cache: true,
    ran: { ms, cores: 1, memory: 1e8 },
    known: known ? { ms: h, cores: 1, memory: 1e8 } : null,
  }))
  const r = simulate(graph, {
    sizes: [{ name: 'w', max: 4, cpu, memory: 16e9 }],
    warmUpMs: () => startup,
    warmUpsMs: new Map([['w', startup]]),
  })
  const end = new Map<string, number>()
  for (const [id, deps, , ms] of rows)
    end.set(id, Math.max(0, ...deps.map((d) => end.get(d)!)) + ms)
  expect(r.workers.filter((w) => w.tasks === 0).map((w) => w.id)).toEqual([])
  expect(r.endMs).toBeLessThanOrEqual(startup + Math.max(...end.values()) + 1e-6)
}

// The docs demo: ui#build -> web#test is the critical path.
const DEMO: readonly Row[] = [
  ['ui#build', [], 260, 260],
  ['ui#test', [], 430, 430],
  ['ui#lint', [], 80, 80],
  ['web#build', ['ui#build'], 236, 236],
  ['web#test', ['ui#build'], 430, 430],
  ['web#lint', [], 70, 70],
]
// The lab's starter graph: ui#build -> web#build -> web#test is the critical path.
const STARTER: readonly Row[] = [
  ['ui#build', [], 30e3, 30e3],
  ['ui#test', ['ui#build'], 45e3, 45e3],
  ['api#build', [], 20e3, 20e3],
  ['api#test', ['api#build'], 40e3, 40e3],
  ['web#build', ['ui#build', 'api#build'], 40e3, 40e3],
  ['web#test', ['web#build'], 30e3, 30e3],
  ['web#lint', [], 10e3, 10e3],
]
const GRAPHS = [
  { name: 'demo', rows: DEMO, cpu: 2, startup: 200 },
  { name: 'starter', rows: STARTER, cpu: 2, startup: 20e3 },
]
// Main's planner misses these today (2026-12-06): asks a worker at the last moment, or for a short
// task while a long one waits, and with no history asks one startup late.
const FAILING = new Set([
  'demo, ui#build at 0.5x history, history',
  'demo, ui#test at 1.5x history, history',
  'demo, ui#lint at 1.5x history, history',
  'demo, web#build at 1.5x history, history',
  'demo, web#test at 0.5x history, history',
  'demo, web#lint at 1.5x history, history',
  'demo, every task as history, no history',
  'demo, ui#build at 0.5x history, no history',
  'demo, ui#build at 1.5x history, no history',
  'demo, ui#test at 1.5x history, no history',
  'demo, ui#lint at 0.5x history, no history',
  'demo, ui#lint at 1.5x history, no history',
  'demo, web#build at 0.5x history, no history',
  'demo, web#build at 1.5x history, no history',
  'demo, web#test at 0.5x history, no history',
  'demo, web#test at 1.5x history, no history',
  'demo, web#lint at 0.5x history, no history',
  'demo, web#lint at 1.5x history, no history',
  'starter, ui#test at 0.5x history, history',
  'starter, api#test at 1.5x history, history',
  'starter, web#build at 0.5x history, history',
  'starter, web#test at 0.5x history, history',
  'starter, ui#build at 0.5x history, no history',
])

for (const g of GRAPHS)
  for (const known of [true, false])
    for (const [task, f] of [
      ['', 1],
      ...g.rows.flatMap(
        ([id]) =>
          [
            [id, 0.5],
            [id, 1.5],
          ] as const,
      ),
    ] as const) {
      const name = `${g.name}, ${task === '' ? 'every task as history' : `${task} at ${f}x history`}, ${known ? 'history' : 'no history'}`
      const rows = g.rows.map(([id, deps, h, ms]): Row => [id, deps, h, id === task ? ms * f : ms])
      ;(FAILING.has(name) ? it.failing : it)(name, () => check(rows, known, g.cpu, g.startup))
    }
