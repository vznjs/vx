// M, 2026-12-06, the DTE rules every case here holds a run to:
// 1. It ends by the first worker's startup + the critical path (the line).
// 2. No worker joins and runs nothing.
// Small graphs a person can check by hand, every task as history, one task
// at a time shorter or longer than history, and with no history at all.
import { expect, it } from 'bun:test'
import { simulate, type SimResult, type SimTask } from './sim.js'

type Row = readonly [id: string, deps: readonly string[], history: number, ms: number]

const graphOf = (rows: readonly Row[], known: boolean): SimTask[] =>
  rows.map(([id, deps, h, ms]): SimTask => ({
    id,
    deps,
    exec: true,
    cache: true,
    ran: { ms, cores: 1, memory: 1e8 },
    known: known ? { ms: h, cores: 1, memory: 1e8 } : null,
  }))

function check(rows: readonly Row[], known: boolean, cpu: number, startup: number): SimResult {
  const r = simulate(graphOf(rows, known), {
    sizes: [{ name: 'w', max: 4, cpu, memory: 16e9 }],
    warmUpMs: () => startup,
    warmUpsMs: new Map([['w', startup]]),
  })
  const end = new Map<string, number>()
  for (const [id, deps, , ms] of rows)
    end.set(id, Math.max(0, ...deps.map((d) => end.get(d)!)) + ms)
  expect(r.workers.filter((w) => w.tasks === 0).map((w) => w.id)).toEqual([])
  expect(r.endMs).toBeLessThanOrEqual(startup + Math.max(...end.values()) + 1e-6)
  return r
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
      it(name, () => {
        check(rows, known, g.cpu, g.startup)
      })
    }

// Two tasks, one core a worker: c's history says 60 s, it runs 80. Main asked
// c's worker at c's latest start (a 20 s wait for a 1-core worker), so c ended
// 20 s past the line: a worker is asked by its task's ready time.
it("asks a worker by its task's ready time, not its latest start", () => {
  const r = check(
    [
      ['a', [], 80e3, 80e3],
      ['c', [], 60e3, 80e3],
    ],
    true,
    1,
    20e3,
  )
  expect(r.endMs).toBe(100e3)
})

// M's lab case (2026-12-06): api#test runs 60 s on 40 s of history, web#test
// has none. Main ended 110 s on 315 core-s; M drew 100 s on 320. Least slack
// first gave ui#test the worker api#test was ready on and api#test a worker
// of its own; in ready order the run holds less.
it("ends M's three-project run on the line, holding less than M drew", () => {
  const t = (id: string, deps: string[], ms: number, known: number | null = ms): SimTask => ({
    id,
    deps,
    exec: true,
    cache: true,
    ran: { ms, cores: 1, memory: 5e8 },
    known: known === null ? null : { ms: known, cores: 1, memory: 5e8 },
  })
  const r = simulate(
    [
      t('ui#build', [], 30e3),
      t('ui#test', ['ui#build'], 45e3),
      t('api#build', [], 20e3),
      t('api#test', ['api#build'], 60e3, 40e3),
      t('web#build', ['ui#build', 'api#build'], 40e3),
      t('web#test', ['ui#build'], 30e3, null),
      t('web#lint', ['web#build'], 10e3),
    ],
    {
      sizes: [1, 2, 4].map((cpu) => ({ name: `c${cpu}`, max: Infinity, cpu, memory: 64e9 })),
      warmUpMs: () => 20e3,
      warmUpsMs: new Map(['c1', 'c2', 'c4'].map((z) => [z, 20e3])),
    },
  )
  expect(r.workers.filter((w) => w.tasks === 0)).toEqual([])
  expect(r.endMs).toBeLessThanOrEqual(100e3)
  expect(r.heldMs).toBeLessThan(320e3)
})

// Two chains on 2-core workers, 20 s startup, every time as history: d has
// more slack than its own time. Main asked d a worker of its own (380 core-s);
// waiting for a core on the first holds 300 on the same 150 s line.
it('lets a known task with slack wait instead of asking a worker', () => {
  const r = check(
    [
      ['a', [], 30e3, 30e3],
      ['b', ['a'], 100e3, 100e3],
      ['c', [], 20e3, 20e3],
      ['d', ['c'], 20e3, 20e3],
      ['e', ['c'], 40e3, 40e3],
    ],
    true,
    2,
    20e3,
  )
  expect(r.endMs).toBe(150e3)
  expect(r.workers.length).toBe(1)
  expect(r.heldMs).toBe(300e3)
})

// The lab's no-history shape: a#test has no history, a#build and b#lint do,
// 1-core workers with a 20 s startup. b#lint has more slack than its time, so
// its worker is asked late enough for a#test to take it after: 120 core-s, not
// the 160 of a worker asked for b#lint at the start.
it("asks a slack task's worker late enough for a later task to share it", () => {
  const t = (id: string, deps: string[], ms: number, known: number | null = ms): SimTask => ({
    id,
    deps,
    exec: true,
    cache: true,
    ran: { ms, cores: 1, memory: 5e8 },
    known: known === null ? null : { ms: known, cores: 1, memory: 5e8 },
  })
  const r = simulate(
    [t('a#build', [], 30e3), t('a#test', ['a#build'], 30e3, null), t('b#lint', [], 20e3)],
    {
      sizes: [{ name: 'xs', max: Infinity, cpu: 1, memory: 64e9 }],
      warmUpMs: () => 20e3,
      warmUpsMs: new Map([['xs', 20e3]]),
    },
  )
  expect(r.workers.filter((w) => w.tasks === 0)).toEqual([])
  expect(r.endMs).toBe(80e3)
  expect(r.heldMs).toBe(120e3)
})

// The lab's wide-or-many shape: five 30 s tasks, 1-core and 4-core workers,
// 20 s startup. Five 1-core workers and one of each hold the same 250 core-s
// on the same 50 s: the fewer workers win.
it('asks one wide worker, not many small ones, when they hold the same', () => {
  const r = simulate(
    ['a', 'b', 'c', 'd', 'e'].map((id): SimTask => ({
      id,
      deps: [],
      exec: true,
      cache: true,
      ran: { ms: 30e3, cores: 1, memory: 5e8 },
      known: { ms: 30e3, cores: 1, memory: 5e8 },
    })),
    {
      sizes: [
        { name: 'xs', max: Infinity, cpu: 1, memory: 64e9 },
        { name: 'md', max: Infinity, cpu: 4, memory: 64e9 },
      ],
      warmUpMs: () => 20e3,
      warmUpsMs: new Map([
        ['xs', 20e3],
        ['md', 20e3],
      ]),
    },
  )
  expect(r.endMs).toBe(50e3)
  expect(r.heldMs).toBe(250e3)
  expect(r.workers.length).toBe(2)
})

// The same with one task 45 s: placed first it took the wide worker the
// others share, and each of them a small one of its own. Five workers held
// what two do: the wide one for the four, a small one for the long task.
it('gives the long task a small worker when the short ones share a wide one', () => {
  const r = simulate(
    ['a', 'b', 'c', 'd', 'e'].map((id): SimTask => {
      const ms = id === 'a' ? 45e3 : 30e3
      return {
        id,
        deps: [],
        exec: true,
        cache: true,
        ran: { ms, cores: 1, memory: 5e8 },
        known: { ms, cores: 1, memory: 5e8 },
      }
    }),
    {
      sizes: [
        { name: 'xs', max: Infinity, cpu: 1, memory: 64e9 },
        { name: 'md', max: Infinity, cpu: 4, memory: 64e9 },
      ],
      warmUpMs: () => 20e3,
      warmUpsMs: new Map([
        ['xs', 20e3],
        ['md', 20e3],
      ]),
    },
  )
  expect(r.endMs).toBe(65e3)
  expect(r.heldMs).toBe(265e3)
  expect(r.workers.length).toBe(2)
})

// The lab's "startups differ" with these times as history: a 2-core kind
// starts in 10 s, a 4-core in 40 s. A 15 s build before a 30 s test, and two
// 30 s tasks: one worker takes the build and a task, a second asked by the
// other task's latest start (15 s) takes it and the test, not asked at 10 s.
it('asks a ready task its own worker by its latest start when that holds less', () => {
  const task = (id: string, deps: string[], ms: number): SimTask => ({
    id,
    deps,
    exec: true,
    cache: true,
    ran: { ms, cores: 1, memory: 5e8 },
    known: { ms, cores: 1, memory: 5e8 },
  })
  const r = simulate(
    [
      task('a#build', [], 15e3),
      task('a#test', ['a#build'], 30e3),
      task('b', [], 30e3),
      task('c', [], 30e3),
    ],
    {
      sizes: [
        { name: 'sm', max: Infinity, cpu: 2, memory: 64e9 },
        { name: 'md', max: Infinity, cpu: 4, memory: 64e9 },
      ],
      warmUpMs: (_n, size) => (size === 'sm' ? 10e3 : 40e3),
      warmUpsMs: new Map([
        ['sm', 10e3],
        ['md', 40e3],
      ]),
    },
  )
  expect(r.endMs).toBe(55e3)
  expect(r.heldMs).toBe(160e3)
  expect(r.workers.length).toBe(2)
})

// The same with a 45 s test and a 45 s task: the build's worker takes the
// 30 s task, and the late worker both 45 s ones. Placed least slack first,
// the test took the build's worker and kept it to the end.
it('pairs the tasks a late worker shares in whichever order holds least', () => {
  const task = (id: string, deps: string[], ms: number): SimTask => ({
    id,
    deps,
    exec: true,
    cache: true,
    ran: { ms, cores: 1, memory: 5e8 },
    known: { ms, cores: 1, memory: 5e8 },
  })
  const r = simulate(
    [
      task('a#build', [], 15e3),
      task('a#test', ['a#build'], 45e3),
      task('b', [], 30e3),
      task('c', [], 45e3),
    ],
    {
      sizes: [
        { name: 'sm', max: Infinity, cpu: 2, memory: 64e9 },
        { name: 'md', max: Infinity, cpu: 4, memory: 64e9 },
      ],
      warmUpMs: (_n, size) => (size === 'sm' ? 10e3 : 40e3),
      warmUpsMs: new Map([
        ['sm', 10e3],
        ['md', 40e3],
      ]),
    },
  )
  expect(r.endMs).toBe(70e3)
  expect(r.heldMs).toBe(190e3)
  expect(r.workers.length).toBe(2)
})

// The lab's "two-core task": a 15 s task that uses 2 cores ran on a 1-core
// worker, twice as long, as that held less. A task never runs on fewer cores
// than it uses while a size has as many (M, 2026-12-06).
it('never runs a task on fewer cores than it uses', () => {
  const task = (id: string, ms: number, cores: number): SimTask => ({
    id,
    deps: [],
    exec: true,
    cache: true,
    ran: { ms, cores, memory: 5e8 },
  })
  const r = simulate([task('a', 15e3, 2), task('b', 30e3, 1)], {
    sizes: [
      { name: 'xs', max: Infinity, cpu: 1, memory: 64e9 },
      { name: 'sm', max: Infinity, cpu: 2, memory: 64e9 },
    ],
    warmUpMs: () => 20e3,
    warmUpsMs: new Map([
      ['xs', 20e3],
      ['sm', 20e3],
    ]),
  })
  expect(r.endedAt.get('a')! - r.startedAt.get('a')!).toBe(15e3)
  expect(r.endMs).toBe(50e3)
})

// The lab's fan-out shape with these times as history: after a 5 s build, a
// 20 s lint and four 10 s tasks, 1-core workers, 20 s startup. Two 10 s
// tasks one after the other end on the 45 s line: three workers, not five.
it('runs two tasks with exactly their time of slack one after the other', () => {
  const t = (id: string, deps: string[], ms: number): SimTask => ({
    id,
    deps,
    exec: true,
    cache: true,
    ran: { ms, cores: 1, memory: 5e8 },
    known: { ms, cores: 1, memory: 5e8 },
  })
  const r = simulate(
    [
      t('build', [], 5e3),
      t('lint', ['build'], 20e3),
      ...['a', 'b', 'c', 'd'].map((id) => t(id, ['build'], 10e3)),
    ],
    {
      sizes: [{ name: 'xs', max: Infinity, cpu: 1, memory: 64e9 }],
      warmUpMs: () => 20e3,
      warmUpsMs: new Map([['xs', 20e3]]),
    },
  )
  expect(r.workers.filter((w) => w.tasks === 0)).toEqual([])
  expect(r.endMs).toBe(45e3)
  expect(r.workers.length).toBe(3)
})

// M, 2026-12-06: "replan when expected tasks takes longer than they should (more than 5%". a keeps both cores of its
// worker 120 s on 60 s of history, and w -> e wait behind it in their slack. No event falls between a's start and
// its end: only the wake at 105% of a's time (63 s in, the run's 83 s) plans again and asks w a worker of its
// own. Waiting for a to end, e ended at 270 s.
it('plans again once a task runs 5% past its time, and asks the worker its overrun costs', () => {
  const t = (id: string, deps: string[], cores: number, ms: number, known = ms): SimTask => ({
    id,
    deps,
    exec: true,
    cache: true,
    ran: { ms, cores, memory: 1e8 },
    known: { ms: known, cores, memory: 1e8 },
  })
  const r = simulate(
    [
      t('a', [], 2, 120e3, 60e3),
      t('f', ['a'], 1, 80e3),
      t('b', [], 2, 200e3),
      t('w', [], 1, 30e3),
      t('e', ['w'], 1, 100e3),
    ],
    {
      sizes: [{ name: 'w', max: 4, cpu: 2, memory: 16e9 }],
      warmUpMs: () => 20e3,
      warmUpsMs: new Map([['w', 20e3]]),
    },
  )
  expect(r.workers.map((w) => w.spawnedAt)).toEqual([0, 0, 20e3 + 1.05 * 60e3])
  expect(r.endMs).toBe(233e3)
})

// M, 2026-12-06: "the third thing is the workers' amount". Four 4-core tasks at once: one 16-core worker, or an
// 8 and two 4s, end as soon and hold as much (800 core-s). The tie goes to the one worker.
it('asks the fewest workers when two plans end as soon and hold as much', () => {
  const r = simulate(
    ['a', 'b', 'c', 'd'].map((id): SimTask => ({
      id,
      deps: [],
      exec: true,
      cache: true,
      ran: { ms: 30e3, cores: 4, memory: 1e9 },
      known: { ms: 30e3, cores: 4, memory: 1e9 },
    })),
    {
      sizes: [4, 8, 16].map((cpu) => ({ name: `c${cpu}`, max: 8, cpu, memory: cpu * 4e9 })),
      warmUpMs: () => 20e3,
      warmUpsMs: new Map([4, 8, 16].map((cpu) => [`c${cpu}`, 20e3])),
    },
  )
  expect(r.endMs).toBe(50e3)
  expect(r.heldMs).toBe(800e3)
  expect(r.workers.map((w) => w.cores)).toEqual([16])
})

// Main 6604a3b's small#2 (2026-12-08): six test shards joined it at once as
// history (time alone, cores used), 4.28 cores on its 4 while the machine
// spent 0.86 besides them (its runner agent, the worker). Planned on all 4,
// each ran 1.17 to 1.28x its history here and 1.5 to 1.7x on CI, where one hit
// the 120 s timeout. Planned on what its tasks have, each runs as history says.
it("plans a worker's tasks on the cores its machine leaves them", () => {
  const shards: [id: string, ms: number, cores: number][] = [
    ['shard-8', 81_458, 0.58],
    ['shard-6', 80_327, 0.68],
    ['shard-13', 74_591, 0.47],
    ['shard-4', 66_544, 0.98],
    ['shard-21', 66_002, 0.94],
    ['shard-47', 34_286, 0.63],
  ]
  const r = simulate(
    shards.map(([id, ms, cores]): SimTask => {
      const h = { ms, cores, memory: 3e8 }
      return { id, deps: [], exec: true, cache: true, ran: h, known: h }
    }),
    {
      sizes: [{ name: 'small', max: 9, cpu: 4, memory: 16e9 }],
      warmUpMs: () => 20e3,
      warmUpsMs: new Map([['small', 20e3]]),
      others: new Map([['small', 0.86]]),
    },
  )
  expect(shards.map(([id, ms]) => (r.endedAt.get(id)! - r.startedAt.get(id)!) / ms)).toEqual(
    shards.map(() => 1),
  )
  expect(r.endMs).toBe(20e3 + 81_458)
  expect(r.workers.filter((w) => w.tasks === 0)).toEqual([])
})
