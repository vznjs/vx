// The planner on graph families, not on vx's own runs: a run should end
// at its longest chain after one warm-up, the critical path never
// waiting for a worker, on the least worker time that allows. Exact history; seeded, so each number is fixed.
import { expect, it, setDefaultTimeout } from 'bun:test'
import { layered, random, run, trap, type Task } from './families.js'

// Each test replays the planner on a simulated clock and asserts only on
// that clock, so no load changes an answer; the planner's CPU does change
// the wall time, and a replay took 38 s on 4 cores at load 45, past the
// task's 30 s. The timeout guards a hang, nothing else.
setDefaultTimeout(300_000)

// Over ten graphs a family, each ends by its chain and one warm-up, not a
// second later, and its worker time on its floor (all its work on
// cores, one warm-up) is at most `cost`. Wall time first, then worker time.
const families: [name: string, cores: number, make: (r: () => number) => Task[], cost: number][] = [
  ['random', 4, (r) => random(r, 40, 0.05, 4), 1.4],
  ['dense', 4, (r) => random(r, 80, 0.15, 4), 1.67],
  ['layered', 4, (r) => layered(r, 6, 12, 4), 1.55],
  ['wide', 8, (r) => layered(r, 3, 40, 8), 1.55],
  ['trap', 4, (r) => trap(r, 10, 30, 4), 1.35],
]

for (const [name, cores, make, cost] of families)
  it(`${name} graphs end at their chain on little worker time`, () => {
    let spent = 0
    let floor = 0
    for (let seed = 1; seed <= 10; seed++) {
      const r = run(cores, make, seed)
      expect({ seed, lateMs: Math.max(0, r.lateMs) }).toEqual({ seed, lateMs: 0 })
      spent += r.spent
      floor += r.floor
    }
    expect(spent / floor).toBeLessThanOrEqual(cost)
  })

// Real tasks use parts of a core (0.1 to 2 here), so a worker can be filled past its cores by less than one more.
// Filled so at its start only, a short task with slack was placed there as if nothing slowed, and the longest chain's
// next task waited for it: 0.18% late in total on 2 cores, 0.12% on 4.
const parts = (r: () => number, n: number, p: number, cores: number): Task[] =>
  random(r, n, p, cores).map((t) => ({ ...t, cores: Math.round((0.1 + r() * 1.9) * 100) / 100 }))
for (const [name, cores, make, cost, most] of [
  ['two cores', 2, (r) => parts(r, 12, 0.15, 2), 1.4, 0.0012],
  ['four cores', 4, (r) => parts(r, 40, 0.05, 4), 1.3, 0.0003],
] as [string, number, (r: () => number) => Task[], number, number][])
  it(`graphs whose tasks use parts of a core end near their chain on ${name}`, () => {
    let late = 0
    let chain = 0
    let spent = 0
    let floor = 0
    for (let seed = 1; seed <= 60; seed++) {
      const r = run(cores, make, seed)
      late += Math.max(0, r.lateMs)
      chain += r.chain
      spent += r.spent
      floor += r.floor
    }
    expect(late / chain).toBeLessThanOrEqual(most)
    expect(spent / floor).toBeLessThanOrEqual(cost)
  })

// A third of the tasks of no history, each guessed at 30 s: a chain
// through one has no slack the plan can prove, so it starts as it gets
// ready. Waiting on the guess, the plan before ended 3.5 to 13% late on
// average. A guessed task books what it guesses and slows
// what shares its worker, so one graph moves a family's average: wide
// seed 9 went from 12% to 18% with ready holds, while 30 more seeds
// went from 9.9% to 9.5%. A big worker's last work moved to a small one
// and the plan's own placing followed: 2.4 to 5.7%.
// Worker time on the floor, as above: every idle joined worker kept while any
// unmeasured task was open held 2.2 to 3.4x it; kept only for the cores the
// unmeasured tasks a warm-up from their handover need, 1.5 to 2.1x. No
// ready-order plan while a task waits on a guessed time: dense 2.05 to 1.94,
// layered 1.88 to 2.12, and 10 fewer sim runs ending later than main.
const unmeasuredCost: Record<string, number> = {
  random: 1.6,
  dense: 2.05,
  layered: 2.15,
  wide: 1.75,
  trap: 1.55,
}
for (const [name, cores, make] of families)
  it(`${name} graphs a third unmeasured end within 6% of their chain`, () => {
    let late = 0
    let spent = 0
    let floor = 0
    for (let seed = 1; seed <= 10; seed++) {
      const r = run(cores, make, seed, 0.3)
      late += r.late / 10
      spent += r.spent
      floor += r.floor
    }
    expect(late).toBeLessThanOrEqual(0.06)
    expect(spent / floor).toBeLessThanOrEqual(unmeasuredCost[name]!)
  })

// Each task 30% off its history either way: placed at its latest start, a
// task that ran slow ended the run late, 5.2, 6.8, 5.3, 7 and 11% past
// the chain. Its room sought with a margin on its chain, on 0-3% more
// worker time.
const hedged: Record<string, number> = { random: 4, dense: 6, layered: 2, wide: 6, trap: 8 }
for (const [name, cores, make] of families)
  it(`${name} graphs 30% off their history end within ${hedged[name]}% of their chain`, () => {
    let late = 0
    let chain = 0
    for (let seed = 1; seed <= 10; seed++) {
      const r = run(cores, make, seed, 0, 0.3)
      late += Math.max(0, r.lateMs)
      chain += r.chain
    }
    expect((100 * late) / chain).toBeLessThanOrEqual(hedged[name]!)
  })

// Dense seed 2, a third unmeasured: planned in ready order too, the order
// that held less on the guessed times ended 61.5 s past the chain and a
// warm-up on 8.3 M worker-ms; main ended 15.08 s past it (15077 ms). An order is judged
// on a guess only where no task waits on the guess.
it('plans no order on a guess a task waits on', () => {
  const r = run(4, (r) => random(r, 80, 0.15, 4), 2, 0.3)
  expect(r.lateMs).toBeLessThanOrEqual(15_077.21)
  expect(r.spent).toBeLessThan(6.7e6)
})

// Random seed 168 of 12 tasks, a third unmeasured: `t1`, no history, asked a
// worker at 0 s; at its join the plan had placed a task of guessed ready time
// there, 1 to 3 ms of risk that `t1` delays it, and asked `t1` another worker,
// which then waited joined for later work: 1.142 M worker-ms (main 0.900 M). The
// worker asked for a task keeps its room for it.
it('gives the worker asked for a task to it, not to a task placed after it', () => {
  const r = run(4, (r) => random(r, 12, 0.15, 4), 168, 0.3)
  expect(r.lateMs).toBeLessThanOrEqual(0)
  expect(r.spent).toBeLessThan(900_000)
})
