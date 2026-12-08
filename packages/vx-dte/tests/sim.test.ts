// What a distributed run must look like, played by `sim.ts` on the run's
// own planner over runs main really had. A scheduling change lands
// only when these hold. `it.failing` marks what does not hold yet (2026-10-23):
// it fails the suite once fixed, so the mark comes off with the fix.

import { describe, expect, it, setDefaultTimeout } from 'bun:test'
import type { Size } from '../src/plan/model.js'
import a09 from './fixtures/main-run-a09b987.json'
import f2163 from './fixtures/main-run-2026-10-23.json'
import q2f0 from './fixtures/pr-run-2f0e2a4.json'
import d36 from './fixtures/main-run-d36eed9.json'
import a2c from './fixtures/main-run-a2c25b0.json'
import m4c3 from './fixtures/main-run-4c30e53.json'
import m960 from './fixtures/main-run-9600386.json'
import { compare } from '../scripts/compare.js'
import { bestMs, simulate, type SimResult, type SimTask } from './sim.js'
import { rng } from './families.js'
import { Planner, type PlannerSize } from '../src/plan/planner.js'
import type { TaskNode } from '@vzn/vx'

// Each test replays the planner on a simulated clock and asserts only on
// that clock, so no load changes an answer; the planner's CPU does change
// the wall time, and a replay took 38 s on 4 cores at load 45, past the
// task's 30 s. The timeout guards a hang, nothing else.
setDefaultTimeout(300_000)

const small: Size = { name: 'small', max: 12, cpu: 4, memory: 16e9 }
type Ran = { ms: number; cores: number; memory: number }

interface Fixture {
  readonly nodes: readonly { id: string; deps: string[]; exec: boolean; cache: boolean }[]
  readonly ran: Record<string, readonly number[]>
}

/** The fixture's graph; `known` is what history said before the run (default: how it ran). */
function load(f: Fixture, known?: (r: Ran) => NonNullable<SimTask['known']> | null): SimTask[] {
  return f.nodes.map((n) => {
    const r = f.ran[n.id]
    if (r === undefined) return n
    const ran = {
      ms: r[0]!,
      cores: r[1]!,
      memory: r[2]! * 1e6,
      ...(r[3] === undefined ? {} : { afterMs: r[3] }),
    }
    return { ...n, ran, ...(known === undefined ? {} : { known: known(ran) }) }
  })
}

/** A build, then 32 tests on it, then 8 checks each on four tests: misses arrive in waves. */
function growing(): SimTask[] {
  const t = (id: string, deps: string[], ms: number, cores: number): SimTask => ({
    id,
    deps,
    exec: true,
    cache: true,
    ran: { ms, cores, memory: 5e8 },
  })
  const tests = Array.from({ length: 32 }, (_, i) =>
    t(`test${i}`, ['build'], 20_000 + (i % 5) * 4_000, 1),
  )
  const checks = Array.from({ length: 8 }, (_, i) =>
    t(
      `check${i}`,
      tests.slice(i * 4, i * 4 + 4).map((x) => x.id),
      15_000,
      2,
    ),
  )
  return [t('build', [], 10_000, 3), ...tests, ...checks]
}

const joined = (r: SimResult) => r.workers.filter((w) => w.joinedAt !== undefined)

/**
 * Workers that joined to run nothing while a task was still to start, or stayed once joined: a CI starts every
 * worker asked (M, 2026-12-07), so one the CI let in after every task started can only leave at its join.
 */
const joinedForNothing = (r: SimResult) => {
  const last = Math.max(...r.startedAt.values())
  return r.workers
    .filter((w) => w.joinedAt !== undefined && w.tasks === 0)
    .filter((w) => w.joinedAt! < last || w.leftAt !== w.joinedAt)
    .map((w) => w.id)
}

interface Case {
  readonly name: string
  readonly graph: SimTask[]
  /** Its history is real, so utilization and makespan are judged. */
  readonly measured: boolean
  /** Invariants it breaks today. */
  readonly failing?: readonly string[]
  /** What the forecast says misses before any does (`likelyMisses`). */
  readonly likely?: ReadonlySet<string>
  /** Core's cache probe answered before the first plan (default true). */
  readonly probe?: boolean
  /** How long a hit takes to restore (default: it ends at once). */
  readonly restoreMs?: number
  /** A worker's start, from its ask to its join (default sim.ts's). */
  readonly warmUpMs?: number
}

/** Its true misses: a forecast that guessed right. */
const misses = (g: SimTask[]) =>
  new Set(g.filter((t) => t.ran !== undefined && t.cache).map((t) => t.id))

/** Two of a09b987's misses that the probe called hits. */
const LATE = [...misses(load(a09))].sort().slice(-2)

const cases: Case[] = [
  {
    name: 'main a09b987, its misses forecast',
    graph: load(a09),
    measured: true,
    likely: misses(load(a09)),
  },
  // The probe said a remote held these two; each GET then 404'd and core
  // ran them as misses (2026-10-23). They must join the queue and run
  // on a worker like any other.
  {
    name: 'main a09b987, two probed hits gone by their GET',
    graph: load(a09),
    measured: true,
    likely: new Set([...misses(load(a09))].filter((id) => !LATE.includes(id))),
  },
  {
    name: 'main a09b987 (65 misses)',
    graph: load(a09),
    measured: true,
  },
  {
    name: 'main 2163fff (23 misses)',
    graph: load(f2163),
    measured: true,
    failing: ['utilization'],
  },
  {
    name: 'a growing graph',
    graph: growing(),
    measured: true,
  },
  // Its lints booked over 4 cores, and were packed once over-core tasks
  // took a whole worker (2026-11-12). Its misses show only as their
  // upstreams end: packed onto the busy worker, the one that reveals them
  // ended 1 s later, the idle one went, and the next plan asked 10.
  {
    name: 'main a09b987, history 40% high on cores',
    graph: load(a09, (r) => ({ ...r, cores: r.cores * 1.4 })),
    measured: true,
    failing: ['utilization'],
  },
  // Each unmeasured task on a free core, the run sized as if each held 2
  // (2026-10-23): it ends at 174 s where a whole worker each took 350 s.
  // An asked worker the plan gives a task stays, though tasks pack onto
  // one core each.
  {
    name: 'main a09b987, no history',
    graph: load(a09, () => null),
    measured: false,
  },
  { name: 'main 2163fff, no history', graph: load(f2163, () => null), measured: false },
  // A third of the tasks new, the rest measured: the common run.
  {
    name: 'main a09b987, a third of its tasks unmeasured',
    graph: aThirdUnmeasured(),
    measured: false,
    likely: misses(load(a09)),
  },
  // main f71b377: the last commit's changes forecast nearly every task a
  // miss, a remote held most, and its batch probe gave no answer: demand
  // counted every forecast task, 15 workers were asked for 116 tasks, 11
  // cancelled, and one joined to an empty queue. Core now asks each key
  // when the batch has no answer (`remoteHasEach`), so the probe answers.
  {
    name: 'main a09b987, all forecast, its hits measured',
    graph: hitsMeasured(),
    measured: true,
    likely: forecastAll(),
    restoreMs: 1_000,
  },
  {
    name: 'main a09b987, all forecast, no probe answer',
    graph: hitsMeasured(),
    measured: true,
    likely: forecastAll(),
    probe: false,
    restoreMs: 1_000,
  },
  // The forecast knows some keys: half its misses.
  {
    name: 'main a09b987, half its misses forecast',
    graph: load(a09),
    measured: true,
    likely: new Set([...misses(load(a09))].filter((_, i) => i % 2 === 0)),
  },
  // Short tasks: the work is gone before a worker started for it joins.
  { name: 'forty short tasks', graph: short(40, 400), measured: false },
  {
    name: 'forty short tasks, a slow start',
    graph: short(40, 400),
    measured: false,
    warmUpMs: 40_000,
  },
  {
    name: 'forty short tasks, no probe answer',
    graph: short(40, 400),
    measured: false,
    probe: false,
    restoreMs: 1_000,
  },
]

/** a09b987, each hit measured as a 10 s task on one core: it ran on an earlier run. */
function hitsMeasured(): SimTask[] {
  return load(a09).map((t) =>
    t.ran === undefined && t.exec && t.cache
      ? { ...t, known: { ms: 10_000, cores: 1, memory: 5e8 } }
      : t,
  )
}

/** Every cached task that runs a command: a forecast of a change under all of them. */
function forecastAll(): Set<string> {
  return new Set(
    load(a09)
      .filter((t) => t.exec && t.cache)
      .map((t) => t.id),
  )
}

/** `n` misses of `ms` each on one core, beside as many hits, none depending on another. */
function short(n: number, ms: number): SimTask[] {
  return Array.from({ length: n * 2 }, (_, i) => ({
    id: `t${i}`,
    deps: [],
    exec: true,
    cache: true,
    ...(i % 2 === 0 ? { ran: { ms, cores: 1, memory: 2e8 } } : {}),
  }))
}

/** a09b987 with every third task that ran never measured. */
function aThirdUnmeasured(): SimTask[] {
  let i = 0
  return load(a09).map((t) => (t.ran !== undefined && i++ % 3 === 0 ? { ...t, known: null } : t))
}

// 2026-10-23: "we can't waste whole worker for one task", "pack them
// where we have free capability". Booking each unmeasured task a whole
// worker ended this run at 195 s, its workers 37% busy. Started only as
// its tasks need them, so its critical path waits on none, it ends at
// 134 s, not 161, for 8% more worker time (2026-11-10).
it('a run a third unmeasured ends within 140 s, its workers 65% busy', () => {
  const r = simulate(aThirdUnmeasured(), { sizes: [small], likely: misses(load(a09)) })
  expect(r.endMs).toBeLessThanOrEqual(140_000)
  // 65% before each task booked a whole core (`MIN_CORES`): a sim has no
  // bursts, so a floor shows here only as idle booked cores.
  expect(r.utilization).toBeGreaterThanOrEqual(0.6)
})

for (const c of cases) {
  describe(c.name, () => {
    const r = simulate(c.graph, {
      sizes: [small],
      ...(c.likely ? { likely: c.likely } : {}),
      ...(c.probe === undefined ? {} : { probe: c.probe }),
      ...(c.restoreMs === undefined ? {} : { restoreMs: c.restoreMs }),
      ...(c.warmUpMs === undefined ? {} : { warmUpMs: () => c.warmUpMs! }),
    })
    const check = (name: string, body: () => void) =>
      (c.failing?.includes(name) === true ? it.failing : it)(name, body)

    check('every worker that joins runs a task', () => {
      expect(
        joined(r)
          .filter((w) => w.tasks === 0)
          .map((w) => w.id),
      ).toEqual([])
    })
    check('every miss runs on a worker, once', () => {
      expect(r.workers.reduce((n, w) => n + w.tasks, 0)).toBe(r.executed)
    })
    check('no worker idles while a task waits', () => {
      for (const w of r.workers) expect(w.idleQueuedMs).toBeLessThan(1_000)
    })
    check('churn', () => {
      expect(r.churn).toBe(0)
    })
    if (!c.measured) return
    // A worker fills to its last core, a task may run past it there (it
    // slows what shares it); none is sent to one its history says is full.
    check('no task is sent to a full worker', () => {
      expect(r.overSent).toBe(0)
    })
    check('utilization', () => {
      expect(r.utilization).toBeGreaterThanOrEqual(0.9)
    })
    check('makespan', () => {
      const best = bestMs(c.graph, small)
      expect(r.endMs).toBeLessThanOrEqual(Math.max(best * 1.05, best + 5_000))
    })
  })
}

// Sizes declared smallest first: a 4-core task ran on 2-core workers at
// half speed and the run started no bigger one, 59% late on a lab of 2-
// to 16-core sizes (2026-11-11).
describe('sizes declared smallest first', () => {
  const sizes: Size[] = [2, 4, 8, 16].map((cpu) => ({
    name: `c${cpu}`,
    max: 8,
    cpu,
    memory: cpu * 4e9,
  }))
  const graph: SimTask[] = Array.from({ length: 24 }, (_, i) => ({
    id: `t${i}`,
    deps: i < 4 ? [] : [`t${i - 4}`],
    exec: true,
    cache: true,
    ran: { ms: 30_000, cores: 4, memory: 1e9 },
  }))
  const r = simulate(graph, { sizes, likely: new Set(graph.map((t) => t.id)) })
  it('runs no task on a worker with fewer cores than it asks', () => {
    expect(r.workers.filter((w) => w.tasks > 0 && w.cores < 4).map((w) => w.id)).toEqual([])
  })
  it('ends in its chain and a warm-up', () => {
    expect(r.endMs).toBeLessThanOrEqual(6 * 30_000 + 20_000 + 5_000)
  })
})

// Tasks core placed on a platform (`exec.platforms`) go only to workers of
// it, and the run starts a worker of each platform its work needs, though
// that size is declared after another the work fills.
describe('a graph over two platforms', () => {
  const linux: Size = { ...small, platform: 'linux-x64' }
  const mac: Size = { name: 'mac', max: 4, cpu: 4, memory: 16e9, platform: 'darwin-arm64' }
  const graph = growing().map((t, i) => (i % 3 === 0 ? { ...t, platform: 'darwin-arm64' } : t))
  const byId = new Map(graph.map((t) => [t.id, t]))
  const r = simulate(graph, { sizes: [linux, mac] })
  it('no task runs on a worker outside its platform', () => {
    const off = r.workers.flatMap((w) =>
      w.ran.filter((id) => {
        const p = byId.get(id)!.platform
        return p !== undefined && p !== w.platform
      }),
    )
    expect(off).toEqual([])
    expect(r.workers.some((w) => w.platform === 'darwin-arm64' && w.tasks > 0)).toBe(true)
  })
  it('every miss runs on a worker, once', () => {
    expect(r.workers.reduce((n, w) => n + w.tasks, 0)).toBe(r.executed)
  })
})

// 2026-10-23: "the Mac would be only for Mac tasks". With a size of
// this machine's platform, a task naming none runs on it only: a Mac worker
// is never filled with the rest while its own tasks wait, and leaves once
// they are done.
describe('a Mac worker beside Linux ones', () => {
  const linux: Size = { ...small, platform: 'linux-x64' }
  const mac: Size = { name: 'mac', max: 1, cpu: 4, memory: 16e9, platform: 'darwin-arm64' }
  const graph = growing().map((t, i) =>
    i >= 1 && i <= 4 ? { ...t, platform: 'darwin-arm64', ran: { ...t.ran!, ms: 60_000 } } : t,
  )
  const pinned = graph.filter((t) => t.platform !== undefined).map((t) => t.id)
  const r = simulate(graph, { sizes: [linux, mac], home: 'linux-x64' })
  const macs = r.workers.filter((w) => w.platform === 'darwin-arm64' && w.joinedAt !== undefined)
  it('runs only the Mac tasks on it, none of them waiting past its warm-up', () => {
    expect(macs.flatMap((w) => w.ran).sort()).toEqual([...pinned].sort())
    for (const id of pinned) expect(r.waitedMs.get(id)!).toBeLessThanOrEqual(20_000)
  })
  it('lets it go once they are done, before the run ends', () => {
    const last = Math.max(...pinned.map((id) => r.endedAt.get(id)!))
    for (const w of macs) expect(w.leftAt!).toBeLessThan(r.endMs)
    for (const w of macs) expect(w.leftAt! - last).toBeLessThan(1_000)
  })
})

// `backlog` counted every core alike: Linux workers with cores to spare
// started no Mac worker, and the Mac task waited for one forever.
it('starts a worker of the platform a ready task needs, though others are spare', () => {
  const linux: Size = { ...small, platform: 'linux-x64' }
  const mac: Size = { name: 'mac', max: 2, cpu: 4, memory: 16e9, platform: 'darwin-arm64' }
  const t = (id: string, deps: string[], platform?: string): SimTask => ({
    id,
    deps,
    exec: true,
    cache: true,
    ran: { ms: 10_000, cores: 1, memory: 5e8 },
    ...(platform === undefined ? {} : { platform }),
  })
  const graph = [t('build', []), t('lint', []), t('mac', ['lint'], 'darwin-arm64')]
  const r = simulate(graph, {
    sizes: [linux, mac],
    home: 'linux-x64',
  })
  expect(r.workers.find((w) => w.platform === 'darwin-arm64')?.ran).toEqual(['mac'])
})

// 2026-11-20: a size with no `max` and no learned spread asked its
// first worker `Infinity × 0` (NaN) ms early, so two platforms of such
// sizes asked none and the run never ended.
it('asks workers of sizes with no max on their first run', () => {
  const t = (id: string, deps: string[], platform: string): SimTask => ({
    id,
    deps,
    exec: true,
    cache: true,
    ran: { ms: 30_000, cores: 1, memory: 5e8 },
    platform,
  })
  const graph = [
    t('a', [], 'linux-x64'),
    ...Array.from({ length: 8 }, (_, i) => t(`mac${i}`, ['a'], 'darwin-arm64')),
    ...Array.from({ length: 16 }, (_, i) => t(`l${i}`, ['a'], 'linux-x64')),
  ]
  const r = simulate(graph, {
    sizes: [
      { ...small, max: Infinity, platform: 'linux-x64' },
      { name: 'mac', max: Infinity, cpu: 2, memory: 16e9, platform: 'darwin-arm64' },
    ],
    home: 'linux-x64',
  })
  expect(r.executed).toBe(graph.length)
  expect(r.workers.some((w) => w.platform === 'darwin-arm64')).toBe(true)
})

// 2026-10-23: history is an estimate; a suite given more workers (a
// Playwright config from 3 to 10) uses far more than it says. Four shards
// that used 0.75 cores now fill a worker: none is sent work while its
// tasks use all its cores.
it('sends no task to a worker its tasks use whole, whatever history said', () => {
  const heavy = new Set([
    '@vzn/vx#test.bun.shard-1',
    '@vzn/vx#test.bun.shard-2',
    '@vzn/vx#test.bun.shard-3',
    '@vzn/vx#test.bun.shard-4',
  ])
  const graph = load(a09).map((t) =>
    heavy.has(t.id) && t.ran !== undefined
      ? { ...t, known: t.ran, ran: { ...t.ran, cores: 4 } }
      : t,
  )
  const r = simulate(graph, { sizes: [small], likely: misses(graph) })
  expect(r.overSent).toBe(0)
  expect(r.workers.reduce((n, w) => n + w.tasks, 0)).toBe(r.executed)
})

describe('the blog post: other ways to split a run', () => {
  // one-run-on-your-own-runners: vx DTE ends no later than one machine, a
  // static matrix, a build stage or naive DTE, on each of its four runs.
  for (const c of compare())
    it(c.name, () => {
      const dte = c.ways.at(-1)!
      for (const o of c.ways.slice(0, -1)) expect(dte.endMs).toBeLessThanOrEqual(o.endMs + 1e-6)
    })
})

/** A graph of 20-120 tasks whose history was 1.5-3x too short, from a seed. */
function slowerThanHistory(seed: number): SimTask[] {
  let s = seed
  const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647
  const n = 20 + Math.floor(rnd() * 100)
  const k = 1.5 + rnd() * 1.5
  return Array.from({ length: n }, (_, i) => {
    const deps = i > 0 && rnd() < 0.5 ? [`t${Math.floor(rnd() * i)}`] : []
    const ms = 3_000 + rnd() * 40_000
    const cores = rnd() < 0.2 ? 3 : 1
    return {
      id: `t${i}`,
      deps,
      exec: true,
      cache: true,
      known: { ms, cores, memory: 2e8 },
      ran: { ms: ms * k, cores, memory: 2e8 },
    }
  })
}

// PR #4192's run: its tasks took twice their history, a running task past
// its forecast was planned to end now, and the plan asked a worker every
// 10 s and cancelled each as not needed. What is left takes as much longer
// as what ended did. Seeds that cancelled (195 also asked one again), and
// two whose plan spun on a sub-millisecond `againInMs` (74, 283). Packed,
// 283 lets go one asked a moment before the run's end moved out, before
// it joins, and asks none again: ending as soon, on 16% less worker time
// (2026-11-11). 151 lets one go whose next task was planned past a
// warm-up and two away, and asks one for it 10 s later, as planned: the
// seeds end as soon on 1% less worker time (2026-11-11). 29 asks two at its
// start, as a plan whose next count is judged where one more changes nothing
// (main a2c25b0), lets one go idle at 176 s and asks one at 200 s for the
// tail its history put short: ending as soon (2026-11-19). 14 lets one go
// idle 34 s, more than a warm-up, and asks one 14 s later (2026-12-06).
it.each([14, 29, 74, 90, 151, 195, 283])(
  'a run slower than its history asks for more, not workers it then cancels (seed %d)',
  (seed) => {
    const r = simulate(slowerThanHistory(seed), { sizes: [small] })
    expect(r.workers.filter((w) => w.cancelledAt !== undefined).length).toBeLessThanOrEqual(1)
    expect(r.churn).toBeLessThanOrEqual(seed === 151 || seed === 29 || seed === 14 ? 1 : 0)
  },
)

// Seed 283's cause, cut to six tasks, each twice its history. Past its time,
// build's end was guessed "as long again as it ran", so lint went into the
// room beside it as ending first; build ended at once, and bundle (3 cores)
// waited 17 s behind lint, ending the run 13 s late (2026-12-07).
it('a task past its time keeps the room its dependant needs', () => {
  const t = (id: string, deps: string[], s: number, cores: number): SimTask => ({
    id,
    deps,
    exec: true,
    cache: true,
    known: { ms: s * 1_000, cores, memory: 2e8 },
    ran: { ms: s * 2_000, cores, memory: 2e8 },
  })
  const graph = [
    t('slow', [], 36, 1),
    t('docs', ['slow'], 34, 3),
    t('build', [], 9.5, 1),
    t('bundle', ['build'], 40, 3),
    t('test', ['bundle'], 18.5, 1),
    t('lint', [], 11.5, 1),
  ]
  const r = simulate(graph, { sizes: [small] })
  expect(r.startedAt.get('bundle')).toBe(r.endedAt.get('build')!)
  expect(r.endMs).toBe(bestMs(graph, small))
})

// Every task twice its history: once two ended, the run's pace is known and
// each task's time with it. y and z wait on m with 52 s of slack past the
// chain; the no-wait rule read a task on a slower platform as uncertain and
// asked z a worker of its own for 10 s, though z after y still ends long
// before the chain (2026-12-07).
it('a run slower than its history lets a task with slack wait at its pace', () => {
  const t = (id: string, deps: string[], s: number): SimTask => ({
    id,
    deps,
    exec: true,
    cache: true,
    known: { ms: s * 1_000, cores: 1, memory: 1e8 },
    ran: { ms: s * 2_000, cores: 1, memory: 1e8 },
  })
  const r = simulate(
    [
      t('a', [], 1),
      t('b', [], 1),
      t('long', ['a'], 50),
      t('m', ['b'], 20),
      t('y', ['m'], 5),
      t('z', ['m'], 5),
    ],
    { sizes: [{ name: 'small', max: 2, cpu: 2, memory: 16e9 }] },
  )
  expect(r.endMs).toBe(122_000)
  expect(r.workers.map((w) => w.id)).toEqual(['small#1'])
})

// Cold main bcc84f1: no task had a measured need, so the plan counted each
// as `unmeasured` (2 cores) while it waited and as the one core it held
// once it ran. Each start freed a core the plan then found spare, and 11
// of the 25 workers it asked were cancelled as not needed.
it('a run of unmeasured needs keeps the workers it asks', () => {
  const graph = load(a09, (r) => ({ ms: r.ms, memory: r.memory }))
  const r = simulate(graph, { sizes: [small] })
  expect(r.workers.filter((w) => w.cancelledAt !== undefined).map((w) => w.id)).toEqual([])
})

// PR 2f0e2a4 (2026-10-24): GitHub queued 9 of the 11 workers asked at 1 s
// for 30-85 s. The run planned each to join at once and asked 4 more, then
// 3 to replace those its join limit gave up on; none of the 7 got a
// runner before it was cancelled. Now none is given up or replaced; one the
// plan needs is asked, and the run packs onto the workers that join.
it('ends near its ideal while the CI queues most workers it asks', () => {
  const unmeasured = new Set([
    '@vzn/vx#check.bun',
    '@vzn/vx-docs#build',
    '@vzn/vx-docs#import',
    '@vzn/vx-docs#test',
    '@vzn/vx-dte#lint.oxlint',
    '@vzn/vx-dte#lint.oxfmt',
    '@vzn/vx-dte#test.wire',
    '@vzn/vx-dte#test.local-e2e',
    '@vzn/vx-dte#test.units',
    '@vzn/vx-dte#test.gitlab',
    '@vzn/vx-dte#test.rest',
  ])
  const graph = load(q2f0).map((t) =>
    t.ran !== undefined && unmeasured.has(t.id) ? { ...t, known: null } : t,
  )
  // Each Linux worker's join, in the order the run asked them; later ones queue behind. A Mac
  // queues for a Mac runner, not behind them: played by its global ask order, the one Mac a
  // plan asked after 11 smalls in one decide drew the 90 s fallback.
  const joins = [16.5, 84.3, 78.5, 67.4, 44.9, 85.9, 80.0, 18.1, 78.3, 74.3, 13.9]
  const r = simulate(graph, {
    sizes: [
      { ...small, platform: 'linux-x64' },
      { name: 'arm', max: 1, cpu: 4, memory: 16e9, platform: 'linux-arm64' },
      { name: 'mac', max: 4, cpu: 3, memory: 7e9, platform: 'darwin-arm64' },
    ],
    home: 'linux-x64',
    warmUpMs: (_, size, k) => (size === 'small' ? (joins[k - 1] ?? 90) : 30) * 1_000,
    // As the next run knows them: each next worker joined (85.9 − 13.9) / 10 s later than the one before.
    spreadsMs: new Map([
      ['small', 7_200],
      ['mac', 7_200],
    ]),
  })
  // Asked at once for tasks of no history, which no guess gives slack:
  // the rest packs onto the workers that joined, and one the CI queued
  // past every task's start leaves at its join, its startup paid all the
  // same (M, 2026-12-07: a worker asked cannot be cancelled before it joins).
  expect(joinedForNothing(r)).toEqual([])
  // The run's ideal, 121.6 s, within the plan's 5% margin: a plan that
  // holds is followed, not played again at each join for a closer end.
  // With a whole core a task (`MIN_CORES`) on the few workers the CI let
  // join early, 136.5 s.
  expect(r.endMs).toBeLessThanOrEqual(137_000)
})

// No worker is promised (2026-11-19): a CI may give a run one worker or
// none. Each the plan needs is asked once and waited on; none is given up
// or asked in its place, so the asks never pass the size's max.
describe('a CI that gives few of the workers asked', () => {
  const sizes: Size[] = [{ ...small, max: 6 }]
  it('ends on the one worker it got, asking no more than its max', () => {
    const asked: number[] = []
    const r = simulate(growing(), {
      sizes,
      warmUpMs: (n) => (asked.push(n), n === 1 ? 20_000 : Infinity),
    })
    expect(r.executed).toBe(growing().filter((t) => t.exec).length)
    expect(asked.length).toBeLessThanOrEqual(6)
    expect(r.workers.filter((w) => w.joinedAt !== undefined).map((w) => w.id)).toEqual(['small#1'])
  })
  it('waits with none, asking no more than its max', () => {
    const asked: number[] = []
    expect(() =>
      simulate(growing(), { sizes, warmUpMs: (n) => (asked.push(n), Infinity) }),
    ).toThrow(/^sim: stuck at/)
    expect([asked.length > 0, asked.length <= 6]).toEqual([true, true])
  })
})

// Main, 2026-11-06: the one arm worker (max 1) was let go idle, then
// check.binary.linux-arm64, which core's probe had found held, came back
// as a miss. No arm worker could start again, and each main run waited
// out its 25-minute timeout. Its size can be asked again: arm#1 leaves once
// m0 ends (a held task holds no worker 118 s, M 2026-12-06 rule 2), and the
// miss asks another, one startup past the line.
it('asks a worker again for a held task that comes back a miss', () => {
  const ran = (ms: number) => ({ ms, cores: 1, memory: 1e9 })
  const graph: SimTask[] = [
    { id: 'm0', deps: [], exec: true, cache: true, ran: ran(2_000), platform: 'linux-arm64' },
    { id: 'a', deps: [], exec: true, cache: true, ran: ran(60_000), platform: 'linux-x64' },
    { id: 'b', deps: ['a'], exec: true, cache: true, ran: ran(60_000), platform: 'linux-x64' },
    {
      id: 'm1',
      deps: ['b'],
      exec: true,
      cache: true,
      ran: ran(2_000),
      platform: 'linux-arm64',
      restoreFails: true,
    },
  ]
  const r = simulate(graph, {
    sizes: [
      { name: 'small', max: 1, cpu: 4, memory: 16e9, platform: 'linux-x64' },
      { name: 'arm', max: 1, cpu: 4, memory: 16e9, platform: 'linux-arm64' },
    ],
    home: 'linux-x64',
  })
  expect(r.endedAt.has('m1')).toBe(true)
  expect(r.endMs).toBeLessThanOrEqual(20_000 + 122_000 + 20_000)
})

// PR #4989's first CI run: a plan that played a window let a Mac worker go
// once it was idle past its work there, though a Mac task waited past it.
// Its size's one start was spent, so no Mac worker could start again and
// the run never ended.
it('keeps a worker needed past the plan window when its size can start no other', () => {
  const ran = (ms: number) => ({ ms, cores: 1, memory: 1e9 })
  const graph: SimTask[] = [
    { id: 'm0', deps: [], exec: true, cache: true, ran: ran(5_000), platform: 'darwin-arm64' },
    { id: 'a', deps: [], exec: true, cache: true, ran: ran(60_000), platform: 'linux-x64' },
    { id: 'b', deps: ['a'], exec: true, cache: true, ran: ran(60_000), platform: 'linux-x64' },
    { id: 'm1', deps: ['b'], exec: true, cache: true, ran: ran(5_000), platform: 'darwin-arm64' },
  ]
  const r = simulate(graph, {
    sizes: [
      { name: 'small', max: 1, cpu: 4, memory: 16e9, platform: 'linux-x64' },
      { name: 'mac', max: 1, cpu: 3, memory: 7e9, platform: 'darwin-arm64' },
    ],
    home: 'linux-x64',
  })
  expect(r.endMs).toBeLessThan(160_000)
})

/**
 * Main 1c91c9d's CI run (2026-11-07), as history said of it: long roots,
 * short lints, and 46 core shards ready after `check.bun`.
 */
function ciShaped(): SimTask[] {
  const t = (id: string, deps: string[], ms: number, cores: number): SimTask => ({
    id,
    deps,
    exec: true,
    cache: true,
    ran: { ms, cores, memory: 3e8 },
  })
  const long = [
    t('dte#test.wire', [], 73_200, 0.25),
    t('reapi#test', [], 64_900, 0.44),
    t('dte#test.units', [], 59_800, 0.43),
    t('dte#test.rest', [], 49_800, 0.38),
    t('lockfile#test', [], 49_100, 1.13),
    t('migrate#test.shard-4', [], 48_200, 1.31),
    t('dte#test.local-e2e', [], 46_700, 1.11),
    t('dte#test.local-e2e-saves', [], 36_300, 0.99),
  ]
  const lints = Array.from({ length: 30 }, (_, i) =>
    t(`lint${i}`, [], 4_000 + (i % 4) * 1_000, 1.5),
  )
  const shards = Array.from({ length: 46 }, (_, i) =>
    t(`vx#test.bun.shard-${i + 1}`, ['vx#check.bun'], 20_000 + ((i * 7) % 41) * 1_000, 1.3),
  )
  return [t('vx#check.bun', [], 400, 0.25), ...long, ...lints, ...shards]
}

// CI runners asked at once join 2.5 s apart. Packed on each joining as
// the first, the run asked 11 and ended at 149.5 s; told the spread an
// earlier run saw, it asks more, each sooner, and ends on its chain
// (2026-11-11).
it('a run told its runners join one after another ends on its chain', () => {
  const graph = ciShaped()
  const stagger = (n: number): number => 55_000 + n * 2_500
  const r = simulate(graph, {
    sizes: [{ ...small, max: 25 }],
    warmUpMs: stagger,
    likely: misses(graph),
    spreadsMs: new Map([['small', 2_500]]),
  })
  // The first joins at 57.5 s; the longest root runs 73.2 s.
  expect(r.endMs).toBeLessThanOrEqual(57_500 + 73_200 + 1_000)
})

// Booked as measured, a task may overshoot a worker's cores by under one (the fill rule): the plan put a
// 2.25-core task beside a 2-core chain on one 4-core worker, every task there ran 4.25/4 as long, and the
// chain ended 3.1 s late (2026-12-07). What it stretches the tasks already there by counts as its lateness.
it('puts no task where it stretches the chain past its end', () => {
  const task = (id: string, ms: number, cores: number): SimTask => ({
    id,
    deps: [],
    exec: true,
    cache: true,
    ran: { ms, cores, memory: 1e9 },
    known: { ms, cores, memory: 1e9 },
  })
  const r = simulate([task('chain', 100_000, 2), task('other', 50_000, 2.25)], {
    sizes: [{ name: 's', max: 2, cpu: 4, memory: 16e9 }],
    warmUpMs: () => 20_000,
  })
  expect(r.endMs).toBe(20_000 + 100_000)
})

// The stretch counted only tasks running or started now, so a first plan, before any worker joined, put the
// chain and a 2.25-core task on one worker as it joins; at the join the stretch showed, and the second worker
// it asked joined too late (125.6 s; the blog's vx PR 93.0 s for 90.1). Tasks a worker asked now starts with as
// it joins stretch each other there.
it('asks the second worker at once when two starting together on one stretch the chain', () => {
  const task = (id: string, ms: number, cores: number): SimTask => ({
    id,
    deps: [],
    exec: true,
    cache: true,
    ran: { ms, cores, memory: 1e9 },
    known: { ms, cores, memory: 1e9 },
  })
  const r = simulate([task('chain', 100_000, 2), task('other', 90_000, 2.25)], {
    sizes: [{ name: 's', max: 2, cpu: 4, memory: 16e9 }],
    warmUpMs: () => 20_000,
  })
  expect(r.endMs).toBe(20_000 + 100_000)
})

// A running task's pace was read from history's cores: two tasks history booked 1.2 cores each, using 0.6, ran
// at full speed on a 2-core worker while the plan paced them at 1/1.2. Their end forecast 12 s late, the task
// waiting for that worker asked a third, which joined to an empty queue (main 4c30e53's Macs: 1.14 + 1.46).
it("paces a running task by its worker's measured use", () => {
  const task = (
    id: string,
    ms: number,
    cores: number,
    deps: string[] = [],
    used = cores,
  ): SimTask => ({
    id,
    deps,
    exec: true,
    cache: true,
    ran: { ms, cores: used, memory: 1e9 },
    known: { ms, cores, memory: 1e9 },
  })
  const r = simulate(
    [
      task('chain', 100_000, 2),
      task('x', 60_000, 1.2, [], 0.6),
      task('y', 60_000, 1.2, [], 0.6),
      task('q', 25_000, 0.1),
      task('w', 35_000, 1, ['q']),
    ],
    { sizes: [{ name: 's', max: 3, cpu: 2, memory: 16e9 }], warmUpMs: () => 20_000 },
  )
  expect(r.endMs).toBe(20_000 + 100_000)
  expect(r.workers.every((w) => w.tasks > 0)).toBe(true)
  expect(r.workers).toHaveLength(2)
})

/** A planner over `ids`, all handed over, each on `platformOf` its id, every task's history `known`. */
function plannerOf(
  ids: string[],
  sizes: PlannerSize[],
  known: (id: string) => { ms: number; cores: number },
  platformOf: (id: string) => string = () => 'linux',
): Planner {
  const nodes = new Map(
    ids.map((id) => [
      id,
      { id, deps: [], config: { exec: { command: 'x' } } } as unknown as TaskNode,
    ]),
  )
  const p = new Planner({
    nodes,
    platform: (n) => platformOf(n.id),
    sizes,
    known,
    expected: new Set(ids),
  })
  for (const id of ids) p.ready(id)
  return p
}

// PR 6108 review: a running task's pace was read from its worker's load as the
// orchestrator gives it (`used`: its booking at least, and what the machine
// spends besides), so live it was only ever paced slower than it ran. Two tasks
// booked 2.6 cores of a 2-core worker that used 2 end in their own time.
it("paces a running task by its tasks' own use, not its worker's booked load", () => {
  const p = plannerOf(
    ['x', 'y'],
    [{ name: 'mac', cores: 2, memory: 1e9, max: 1, platform: 'linux', warmUpMs: 20_000 }],
    () => ({ ms: 60_000, cores: 1.2 }),
  )
  p.adopt('mac#1', 'mac', 'linux', 2, 0)
  p.joined('mac#1', 0)
  expect(p.decide(0, (s) => `${s.name}#2`).start).toHaveLength(2)
  const d = p.decide(1_000, (s) => `${s.name}#2`, { load: () => 2.6, use: () => 2 })
  // its first second paced by history's 2.4 cores, unmeasured yet; the rest at full speed, not at 2 / 2.6
  expect(d.end).toBeCloseTo(1_000 + 60_000 - 1_000 / 1.2, 0)
})

// PR 6108 review: a platform's pace was its own once any two tasks of the run
// had ended, so one Mac task 2x its history planned every Mac task 2x (M,
// 2026-12-06: "never shrink other estimates from one task"). Two of its own first.
it("reads a platform's pace from two of its own tasks, not one", () => {
  const p = plannerOf(
    ['a1', 'a2', 'b1', 'b2'],
    [
      { name: 'small', cores: 1, memory: 1e9, max: 1, platform: 'linux', warmUpMs: 20_000 },
      { name: 'mac', cores: 1, memory: 1e9, max: 1, platform: 'darwin', warmUpMs: 20_000 },
    ],
    () => ({ ms: 10_000, cores: 1 }),
    (id) => (id.startsWith('a') ? 'linux' : 'darwin'),
  )
  const spawn = (s: PlannerSize): string => `${s.name}#2`
  for (const w of ['small', 'mac']) {
    p.adopt(`${w}#1`, w, w === 'mac' ? 'darwin' : 'linux', 1, 0)
    p.joined(`${w}#1`, 0)
  }
  expect(p.decide(0, spawn).start).toHaveLength(2)
  p.finished('a1', 10_000, 10_000)
  p.decide(10_000, spawn)
  p.finished('a2', 20_000, 10_000)
  p.finished('b1', 20_000, 20_000)
  const d = p.decide(20_000, spawn)
  expect(d.start).toEqual([['b2', 'mac#1']])
  // b2 at the run's pace, (10 + 10 + 20) / 30 of history, not the one Mac task's 2x
  expect(d.end).toBeCloseTo(20_000 + 40_000 / 3, 0)
})

// PR 6108 review: a task never runs on fewer cores than it uses while its
// platform has a size with as many, but that size counted even when the run
// can ask none (no adapter: every size `max` 0, workers join on their own).
// A 6-core task with only a 4-core worker online never started.
it('runs a task wider than every worker online when no wider one can be asked', () => {
  const p = plannerOf(
    ['build'],
    [
      { name: 'small', cores: 4, memory: 1e9, max: 0, platform: 'linux', warmUpMs: 20_000 },
      { name: 'large', cores: 16, memory: 1e9, max: 0, platform: 'linux', warmUpMs: 20_000 },
    ],
    () => ({ ms: 10_000, cores: 6 }),
  )
  p.adopt('small#1', 'small', 'linux', 4, 0)
  p.joined('small#1', 0)
  expect(p.decide(0, (s) => `${s.name}#2`).start).toEqual([['build', 'small#1']])
})

// Main 1c91c9d (2026-11-07): the roots joined the queue 0.7 s in, before
// the default branch's timings landed, each ranked as an unknown task's
// 30 s; the 46 shards ready after check.bun ranked by history and went
// first. test.wire (73 s) began 129 s in, test.rest 135 s, while workers
// took shards. The waiting rank again when history lands.
it('ranks the waiting again when history lands: a long root goes before later shards', () => {
  const graph = ciShaped()
  // Workers joined 56 to 83 s in, one at a time.
  const stagger = (n: number): number => 55_000 + n * 2_500
  const known = simulate(graph, { sizes: [small], warmUpMs: stagger, likely: misses(graph) })
  const late = simulate(graph, {
    sizes: [small],
    warmUpMs: stagger,
    likely: misses(graph),
    historyAt: 300,
  })
  // The second to join: check.bun books a whole core (`MIN_CORES`), so
  // the first holds three of the four roots.
  const second = joined(late)
    .map((w) => w.joinedAt!)
    .sort((a, b) => a - b)[1]!
  const shardStart = Math.min(
    ...[...late.startedAt].filter(([id]) => id.includes('shard')).map(([, at]) => at),
  )
  // Each long root with no slack begins on the first workers to join, before any shard (test.rest, 49.8 s,
  // ends by the shards' end however late it starts: the plan starts it after some).
  for (const id of ['dte#test.wire', 'reapi#test', 'dte#test.units']) {
    expect(late.startedAt.get(id)!).toBeLessThanOrEqual(second)
    expect(late.startedAt.get(id)!).toBeLessThanOrEqual(shardStart)
  }
  expect(late.endMs).toBeLessThanOrEqual(known.endMs * 1.02)
})

// The same queue told no join spread: as joins took longer, two workers
// asked at the first join for shards were planned no task, yet joined at
// 140 and 142.5 s to an empty queue. A worker asked cannot be cancelled
// before it joins (M, 2026-12-07): one joins to a task while any is left to
// start, and the 12th, which the CI let in at 148.2 s after every task
// started, leaves at its join.
it('gives an asked worker a task while any is left to start', () => {
  const graph = ciShaped()
  const r = simulate(graph, {
    sizes: [small],
    warmUpMs: (n: number): number => 55_000 + n * 2_500,
    likely: misses(graph),
    historyAt: 300,
  })
  expect(joinedForNothing(r)).toEqual([])
})

// Eight 60 s tasks, two workers asked, the second queued 100 s by the CI:
// at 70 s the first takes the last four, and the second, with nothing left
// to start, joined at 100 s to leave at once (2026-12-07: the CI-queue run
// joined two such). Cancelled, it starts all the same (M, 2026-12-07): it is
// let go and leaves at its join; holding back tasks for it ends at 160 s.
it('lets an asked worker go once every task it could take has started', () => {
  const graph: SimTask[] = Array.from({ length: 8 }, (_, i) => ({
    id: `t${i}`,
    deps: [],
    exec: true,
    cache: true,
    ran: { ms: 60_000, cores: 1, memory: 1e8 },
  }))
  const r = simulate(graph, {
    sizes: [{ ...small, max: 2 }],
    warmUpMs: (n) => (n === 1 ? 10_000 : 100_000),
    spreadsMs: new Map([['small', 5_000]]),
  })
  expect(r.endMs).toBe(130_000)
  expect(r.workers.map((w) => [w.id, w.cancelledAt, w.joinedAt, w.leftAt])).toEqual([
    ['small#1', undefined, 10_000, 130_000],
    ['small#2', 70_000, 100_000, 100_000],
  ])
  expect(joinedForNothing(r)).toEqual([])
})

// Nine tasks of a run 30% off its history: one worker more,
// judged better than the one the plan alone asked now, was asked at 68 s
// for `t33` at 108 s, joined at 88 s and waited 20 s for it, held whole.
// One the plan first gives work past a warm-up from now is asked then. One
// asked at 100.6 s as the tasks ran off history joins at 120.6 s after every
// task started, and leaves at its join (M, 2026-12-07: never cancelled before).
it('asks no worker that would wait joined for its first task', () => {
  const t = (
    id: string,
    ms: number,
    known: number,
    cores: number,
    deps: string[] = [],
  ): SimTask => ({
    id,
    deps,
    exec: true,
    cache: true,
    ran: { ms, cores, memory: 1e8 },
    known: { ms: known, cores, memory: 1e8 },
  })
  const r = simulate(
    [
      t('t14', 136_657, 108_000, 2),
      t('t15', 5_768, 6_000, 1),
      t('t20', 12_041, 15_000, 4),
      t('t21', 197_816, 159_000, 2),
      t('t26', 32_707, 30_000, 1),
      t('t27', 85_472, 105_000, 2),
      t('t28', 9_394, 12_000, 1),
      t('t29', 88_234, 102_000, 1),
      t('t33', 43_865, 45_000, 4, ['t29']),
    ],
    { sizes: [{ ...small, max: 1000 }] },
  )
  expect(r.endMs).toBe(20_000 + 197_816)
  expect(joinedForNothing(r)).toEqual([])
  for (const w of r.workers)
    if (w.tasks > 0)
      expect({
        w: w.id,
        waited: Math.min(...w.ran.map((id) => r.startedAt.get(id)!)) - w.joinedAt!,
      }).toEqual({
        w: w.id,
        waited: 0,
      })
})

// Eleven tasks of the a-third-unmeasured family: a worker asked at
// 38.75 s for `t20`, waiting on unmeasured `t11`'s worker; `t11` ended at
// 41.75 s and `t20` took its cores, and the one asked joined at 58.75 s
// to wait 21 s for `t24`. Cancelled, it would start all the same and join
// for nothing (M, 2026-12-07): it waits for `t24`, and the run ends on its chain.
it('keeps an asked worker whose first task the plan moved past a warm-up', () => {
  const t = (
    id: string,
    ms: number,
    cores: number,
    deps: string[] = [],
    known = true,
  ): SimTask => ({
    id,
    deps,
    exec: true,
    cache: true,
    ran: { ms, cores, memory: 1e8 },
    ...(known ? {} : { known: null }),
  })
  const graph = [
    t('t9', 9_000, 2),
    t('t11', 18_000, 4, [], false),
    t('t12', 27_000, 2),
    t('t13', 15_000, 1),
    t('t14', 108_000, 2),
    t('t19', 129_000, 2),
    t('t20', 15_000, 4, ['t9']),
    t('t21', 159_000, 2, ['t9']),
    t('t22', 33_000, 1, ['t13', 't12']),
    t('t23', 21_000, 4, ['t22'], false),
    t('t24', 12_000, 1, ['t22']),
  ]
  const r = simulate(graph, {
    sizes: [{ name: 'w', max: 1000, cpu: 4, memory: 64e9 }],
    likely: new Set(graph.map((x) => x.id)),
  })
  expect(r.endMs).toBe(20_000 + 9_000 + 159_000)
  expect(joinedForNothing(r)).toEqual([])
  expect(
    r.workers.map((w) => Math.min(...w.ran.map((id) => r.startedAt.get(id)!)) - w.joinedAt!),
  ).toEqual([0, 0, 0, 21_250])
})

// Six tasks off history on 1-core workers: `t0` past its time at 71.45 s,
// the plan asked a third worker for `t3`, which waits behind it. `t0` ended
// at 85 s and `t3` took its worker; the third joined at 91.45 s with `t2`
// ready but planned after `t3`, and left having run nothing. A worker joined
// with no task in the plan takes the ready task the plan starts later.
it('gives a joined worker the plan gives no task a ready task it starts later', () => {
  const t = (id: string, ms: number, known: number, deps: string[] = []): SimTask => ({
    id,
    deps,
    exec: true,
    cache: true,
    ran: { ms, cores: 1, memory: 1e8 },
    known: { ms: known, cores: 1, memory: 1e8 },
  })
  const graph = [
    t('t0', 65_000, 49_000),
    t('t1', 85_000, 77_000),
    t('t2', 5_000, 6_000),
    t('t3', 30_000, 34_000),
    t('t4', 15_000, 16_000, ['t1']),
    t('t6', 85_000, 86_000, ['t0', 't3', 't4']),
  ]
  const r = simulate(graph, {
    sizes: [{ name: 'w', max: 1000, cpu: 1, memory: 64e9 }],
    likely: new Set(graph.map((x) => x.id)),
  })
  expect(r.endMs).toBe(20_000 + 85_000 + 15_000 + 85_000)
  expect(r.workers.filter((w) => w.joinedAt !== undefined && w.tasks === 0)).toEqual([])
})

// Joins that spread 5 s: `c` is ready at 40 s with 40 s of slack, more than
// the spread a fleet of three allows. Asked now (at 10 s), its worker joined
// at 30 s to wait 10 s held; asked a warm-up before it is ready, it joins as
// `c` is ready, and a join late by the spread eats slack, not the run's end.
it('asks a worker whose joins spread a warm-up before a task with slack is ready', () => {
  const t = (id: string, ms: number, deps: string[] = []): SimTask => ({
    id,
    deps,
    exec: true,
    cache: true,
    ran: { ms, cores: 1, memory: 1e8 },
  })
  const r = simulate([t('a', 20_000), t('b', 160_000, ['a']), t('c', 120_000, ['a'])], {
    sizes: [{ name: 'w', max: 1000, cpu: 1, memory: 64e9 }],
    spreadsMs: new Map([['w', 5_000]]),
  })
  expect(r.endMs).toBe(200_000)
  expect(r.workers.map((w) => [w.id, w.spawnedAt, w.joinedAt, w.ran])).toEqual([
    ['w#1', 0, 20_000, ['a', 'b']],
    ['w#2', 20_000, 40_000, ['c']],
  ])
})

// Forty-five tasks, the fewest the forward plan takes (a size of no max: one
// worker a task): `L`, the run's chain, shares a worker with 2.5-core `b`,
// and a 10 s task put there beside them stretched `L` by 1.25 s, though
// other workers had room 10 s later (a 209-task CI graph: 4 s past main).
it('starts no task where it stretches the chain past waiting for room', () => {
  const t = (id: string, ms: number, cores: number): SimTask => ({
    id,
    deps: [],
    exec: true,
    cache: true,
    ran: { ms, cores, memory: 1e8 },
  })
  const r = simulate(
    [
      t('L', 100_000, 1),
      t('b', 60_000, 2.5),
      ...Array.from({ length: 43 }, (_, k) => t(`f${k}`, 10_000, 1)),
    ],
    { sizes: [{ name: 'w', max: Infinity, cpu: 4, memory: 64e9 }] },
  )
  expect(r.endMs).toBe(20_000 + 100_000)
  expect(r.workers.filter((w) => w.joinedAt !== undefined && w.tasks === 0)).toEqual([])
})

// A worker that ran its short tasks stayed idle 60 s for `c`, a task
// history never measured, though `c` is ready the moment `a` ends and
// takes `a`'s own core there (2026-12-07: a CI-shaped run held a 4-core
// worker 61 s for nothing, 35% more core-time than main).
it("lets an idle worker go when the task it would wait for gets its dependency's cores", () => {
  const t = (id: string, ms: number, deps: string[], cores: number, known: boolean): SimTask => ({
    id,
    deps,
    exec: true,
    cache: true,
    ran: { ms, cores, memory: 2e8 },
    ...(known ? {} : { known: null }),
  })
  const r = simulate(
    [
      t('a', 60_000, [], 1, false),
      t('c', 5_000, ['a'], 1, false),
      t('b0', 5_000, [], 3, true),
      t('b1', 5_000, [], 3, true),
    ],
    { sizes: [small] },
  )
  expect(r.endMs).toBe(20_000 + 60_000 + 5_000)
  expect(r.workers.reduce((s, w) => s + w.cores * (w.leftAt! - w.spawnedAt), 0)).toBe(
    4 * 85_000 + 4 * 30_000,
  )
})

// The worker that ran `b2` stayed idle 55 s for `c0` and `c1`, which
// history never measured, though the worker running `a` had the cores
// free to take them when `a` ends, and did.
it('lets an idle worker go when a busy one has the free cores its tasks wait for', () => {
  const t = (id: string, ms: number, deps: string[], cores: number, known: boolean): SimTask => ({
    id,
    deps,
    exec: true,
    cache: true,
    ran: { ms, cores, memory: 2e8 },
    ...(known ? {} : { known: null }),
  })
  const r = simulate(
    [
      t('a', 60_000, [], 1, false),
      t('b0', 5_000, [], 2, true),
      t('b1', 5_000, [], 2, true),
      t('b2', 5_000, [], 2, true),
      t('c0', 5_000, ['a'], 1, false),
      t('c1', 5_000, ['a'], 1, false),
    ],
    { sizes: [small] },
  )
  expect(r.endMs).toBe(20_000 + 60_000 + 5_000)
  expect(r.workers.filter((w) => w.tasks === 0)).toEqual([])
  expect(r.workers.reduce((s, w) => s + w.cores * (w.leftAt! - w.spawnedAt), 0)).toBe(440_000)
})

// `u` has no history: guessed at the mean of the rest, 26 s of spread. Past its guess at 230 s, `d` (4 cores)
// asked its worker a warm-up before the guessed end; it joined at 250 s and waited 10 s for `u`. Its slack
// covers the spread: asked a spread later, it starts 11 s after `u` ends and the run still ends on its chain.
it('asks for a task ready on a guess a spread later when its slack covers it', () => {
  const t = (id: string, ms: number, deps: string[], cores: number, known: boolean): SimTask => ({
    id,
    deps,
    exec: true,
    cache: true,
    ran: { ms, cores, memory: 1e8 },
    ...(known ? {} : { known: null }),
  })
  const graph = [
    t('a', 100_000, [], 1, true),
    t('b', 110_000, ['a'], 1, true),
    t('c', 120_000, ['b'], 1, true),
    t('u', 240_000, [], 1, false),
    t('d', 60_000, ['u'], 4, true),
  ]
  const r = simulate(graph, {
    sizes: [{ name: 'w', max: 1000, cpu: 4, memory: 64e9 }],
    warmUpMs: () => 20_000,
    likely: new Set(graph.map((x) => x.id)),
  })
  expect(r.endMs).toBe(20_000 + 330_000)
  expect(r.heldMs).toBeLessThan(4 * 350_000 + 4 * 90_000)
})

// `t2` (4 cores) waits on `t0`, which has no history. At 23 s the plan's first
// task for one more worker was `t2` at its join, on `t0`'s guessed end: asked
// then, it joined at 43 s and waited 13 s for `t0`. Its slack covers the guess's
// spread: asked once that has passed, the run ends on its chain all the same.
it('asks one more worker a spread later when its first task is ready on a guess', () => {
  const t = (id: string, ms: number, deps: string[], cores: number, known = true): SimTask => ({
    id,
    deps,
    exec: true,
    cache: true,
    ran: { ms, cores, memory: 1e8 },
    ...(known ? {} : { known: null }),
  })
  const graph = [
    t('t0', 36_000, [], 1, false),
    t('t1', 30_000, ['t0'], 1),
    t('t2', 3_000, ['t0'], 4),
    t('t3', 3_000, ['t2'], 3),
    t('t4', 3_000, [], 1),
    t('t5', 3_000, ['t1'], 3),
  ]
  const r = simulate(graph, {
    sizes: [{ name: 'w', max: 1000, cpu: 4, memory: 64e9 }],
    warmUpMs: () => 20_000,
    likely: new Set(graph.map((x) => x.id)),
  })
  expect(r.endMs).toBe(20_000 + 36_000 + 30_000 + 3_000)
  expect(r.heldMs).toBeLessThan(4 * 89_000 + 4 * 36_000)
})

// Main's deploy (2026-11-11) read the files its uncached build left on
// its worker; the plan let that worker go, and the deploy ran the 25 s
// build again on the run's last worker, past the chain. Planned with the
// build's files where it ran, the deploy goes there: the run ends on its
// chain, 25 s sooner.
it('keeps the worker an uncached task left files on until its dependant runs there', () => {
  const t = (id: string, ms: number, deps: string[] = [], cores = 1, leaves = false): SimTask => ({
    id,
    deps,
    exec: true,
    cache: !leaves,
    ran: { ms, cores, memory: 2e8 },
    ...(leaves ? { leaves: true } : {}),
  })
  const r = simulate(
    [
      t('c1', 60_000, [], 4),
      t('c2', 40_000, ['c1'], 4),
      t('build', 25_000, [], 2, true),
      t('deploy', 10_000, ['c2', 'build']),
    ],
    { sizes: [small] },
  )
  expect(r.endMs).toBe(20_000 + 60_000 + 40_000 + 10_000)
})

// The sim let a new worker take a task pinned to an online one's files, as
// the run does not (`Orchestrator.pump`'s `size`): a dependant too big for
// the small worker its upstream ran on asked a bigger one, which joined,
// could not take it and left, again every warm-up, for good (2026-11-30).
it('asks no worker for a task pinned to an online one', () => {
  const r = simulate(
    [
      {
        id: 'gen',
        deps: [],
        exec: true,
        cache: false,
        leaves: true,
        ran: { ms: 5000, cores: 4, memory: 2e9 },
        known: { ms: 10, memory: 0 },
      },
      {
        id: 'use',
        deps: ['gen'],
        exec: true,
        cache: false,
        ran: { ms: 100, cores: 4, memory: 32e9 },
      },
    ],
    {
      sizes: [
        { name: 'big', max: 3, cpu: 4, memory: 16e9 },
        { name: 'tiny', max: 2, cpu: 2, memory: 1e9 },
      ],
      warmUpMs: () => 20_000,
      probe: false,
    },
  )
  expect(r.workers.map((w) => `${w.id} ${w.ran.join(',')}`)).toEqual(['tiny#1 gen,use'])
})

/** How many decisions `run`'s simulation made, and its result. */
const counted = (run: () => SimResult): [number, SimResult] => {
  let decides = 0
  const decide = Planner.prototype.decide
  Planner.prototype.decide = function (...a) {
    decides++
    return decide.apply(this, a)
  }
  try {
    const r = run()
    return [decides, r]
  } finally {
    Planner.prototype.decide = decide
  }
}

// A task far past a short history (10 ms, ran a minute) was expected to
// end within its 10 ms again at each decision: the idle worker kept for its
// dependant was due then, so the run decided every 10 ms while it ran,
// 5711 decisions in the sim (2026-11-30). Past its mean, it runs as long
// again as it ran.
it('decides no more often than a task overrunning its history', () => {
  const [decides] = counted(() =>
    simulate(
      [
        {
          id: 'slow',
          deps: [],
          exec: true,
          cache: true,
          ran: { ms: 60_000, cores: 2, memory: 32e9 },
          known: { ms: 10, cores: 0.5, memory: 1e9 },
        },
        {
          id: 'quick',
          deps: [],
          exec: true,
          cache: true,
          ran: { ms: 100, cores: 0.1, memory: 2e9 },
        },
        {
          id: 'after',
          deps: ['slow'],
          exec: true,
          cache: true,
          ran: { ms: 1, cores: 16, memory: 2e9 },
        },
      ],
      {
        sizes: [
          { name: 'tiny', max: 1, cpu: 2, memory: 1e9 },
          { name: 'big', max: 3, cpu: 4, memory: 16e9 },
        ],
        warmUpMs: () => 20_000,
      },
    ),
  )
  expect(decides).toBeLessThan(100)
})

// A worker whose memory a running task holds cannot take a task now: the
// plan placed it there anyway, then it could not start, and the next tick
// planned the same. The task waited 60 s for that task to end beside an idle
// worker, the run deciding every millisecond (2026-11-30). Refused now, it
// goes where it can start, or waits for an end there.
it('starts a task on an idle worker when the busy one has no memory for it', () => {
  const [decides, r] = counted(() =>
    simulate(
      [
        {
          id: 'long',
          deps: [],
          exec: true,
          cache: true,
          ran: { ms: 60_000, cores: 1, memory: 2e9 },
        },
        {
          id: 'gen',
          deps: [],
          exec: true,
          cache: true,
          ran: { ms: 0, cores: 16, memory: 2e9, afterMs: 500 },
        },
        { id: 'hit', deps: ['gen'], exec: true, cache: true },
        {
          id: 'check',
          deps: ['hit'],
          exec: true,
          cache: true,
          ran: { ms: 1, cores: 0.1, memory: 2e9 },
        },
        {
          id: 'pack',
          deps: ['check'],
          exec: true,
          cache: true,
          ran: { ms: 5000, cores: 16, memory: 32e9, afterMs: 500 },
        },
      ],
      {
        sizes: [{ name: 'small', max: 10, cpu: 8, memory: 1e9 }],
        warmUpMs: (n) => [20_002, 60_001][n - 1] ?? 20_000,
      },
    ),
  )
  // `long` ends at 80 s; `pack` ran beside it, on the worker that joined at 60 s.
  expect(r.endMs).toBeLessThan(81_000)
  expect(decides).toBeLessThan(100)
})

// A Mac asked with a 20 s warm-up joined at 60 s: past its due it was
// expected to join the next millisecond at each decision, the Linux worker
// its dependant needs was to be asked a warm-up after that, and the run
// decided every millisecond for 40 s (2026-11-30). Past its due, a worker
// is expected as late again as it is.
it('decides no more often than a worker joins late', () => {
  const [decides] = counted(() =>
    simulate(
      [
        {
          id: 'mac',
          deps: [],
          exec: true,
          cache: true,
          platform: 'mac',
          ran: { ms: 5000, cores: 4, memory: 1e6 },
        },
        { id: 'group', deps: ['mac'], exec: false, cache: true },
        {
          id: 'linux',
          deps: ['group'],
          exec: true,
          cache: false,
          ran: { ms: 60_000, cores: 4, memory: 2e9 },
        },
      ],
      {
        sizes: [
          { name: 'small', max: 2, cpu: 1, memory: 4e9, platform: 'linux' },
          { name: 'mac', max: 1, cpu: 1, memory: 1e9, platform: 'mac' },
        ],
        warmUpMs: (n, size) => (size === 'mac' ? 60_000 : 20_000),
      },
    ),
  )
  expect(decides).toBeLessThan(100)
})

// A Linux build that misses, a check of it that hits, then a Mac test with
// a long history: the hit is done at the probe, and the chain after it was
// cut there, so the build read as having the Mac test's whole history to
// spare. Its worker was asked late in that slack, later at each decision:
// none ever was, and the run never ended (2026-11-30).
it('asks for a task at once when a hit leads from it to the critical path', () => {
  const r = simulate(
    [
      {
        id: 'build',
        deps: [],
        exec: true,
        cache: true,
        ran: { ms: 60_000, cores: 1, memory: 1e6 },
      },
      { id: 'check', deps: ['build'], exec: true, cache: true },
      {
        id: 'test',
        deps: ['check'],
        exec: true,
        cache: true,
        platform: 'mac',
        ran: { ms: 5000, cores: 1, memory: 1e6 },
        known: { ms: 100_000, memory: 1e6 },
      },
    ],
    {
      sizes: [
        { name: 'small', max: 4, cpu: 4, memory: 16e9, platform: 'linux' },
        { name: 'mac', max: 2, cpu: 4, memory: 16e9, platform: 'mac' },
      ],
      warmUpMs: () => 20_000,
    },
  )
  expect(r.startedAt.get('build')).toBe(20_000)
})

// A hit is handed over only after its upstreams, so what waits on it waits
// on them. A plan read the hit as done at the probe: the task after it as
// ready now, its Mac dependant as due the next millisecond, and it decided
// every millisecond the build ran, in the small plan and the large one
// (2026-11-30).
for (const [plan, max, fill] of [
  ['small', 2, 0],
  ['large', Infinity, 50],
] as const)
  it(`decides no more often than a hit waits on its build (${plan} plan)`, () => {
    const [decides, r] = counted(() =>
      simulate(
        [
          {
            id: 'build',
            deps: [],
            exec: true,
            cache: true,
            ran: { ms: 60_000, cores: 1, memory: 1e6 },
          },
          { id: 'check', deps: ['build'], exec: true, cache: true },
          {
            id: 'pack',
            deps: ['check'],
            exec: true,
            cache: true,
            ran: { ms: 100, cores: 1, memory: 1e6 },
          },
          {
            id: 'test',
            deps: ['pack'],
            exec: true,
            cache: false,
            platform: 'mac',
            ran: { ms: 100, cores: 1, memory: 1e6 },
          },
          ...Array.from({ length: fill }, (_, k) => ({
            id: `lint-${k}`,
            deps: ['build'],
            exec: true,
            cache: false,
            ran: { ms: 100, cores: 1, memory: 1e6 },
          })),
        ],
        {
          sizes: [
            { name: 'small', max, cpu: 4, memory: 16e9, platform: 'linux' },
            { name: 'mac', max: 1, cpu: 4, memory: 16e9, platform: 'mac' },
          ],
          warmUpMs: () => 1000,
        },
      ),
    )
    expect(decides).toBeLessThan(100)
    // the mac asked ahead of an unknown warm-up joins early: it waits for its task, never leaves empty. The large
    // plan asked a worker per lint due at the same moment (43 for 50 lints, 31 joined to none): one asked a moment
    // before with room takes the next
    expect(r.workers.filter((w) => w.tasks === 0).map((w) => w.id)).toEqual([])
  })

// A large plan asks a worker at a task's latest start to join by its ready
// time, so it is free from its join to that latest start, and the run starts
// a task on it the moment it joins. Planned from the latest start alone, 45
// lints of 0.1 s with 0.1 s of slack asked 10 workers, each running 4 once; a
// worker asked for a lint later in order kept its room from lints before it,
// and the run ended 0.1 s late (2026-12-07).
it('a large plan fills the room a worker it asks has before the latest start', () => {
  const job = (id: string, deps: string[], ms: number): SimTask => ({
    id,
    deps,
    exec: true,
    cache: false,
    ran: { ms, cores: 1, memory: 1e6 },
  })
  const r = simulate(
    [
      job('build', [], 60_000),
      job('pack', ['build'], 200),
      ...Array.from({ length: 45 }, (_, k) => job(`lint-${k}`, ['build'], 100)),
    ],
    { sizes: [{ name: 'small', max: Infinity, cpu: 4, memory: 16e9 }] },
  )
  expect(r.endMs).toBe(80_200)
  expect(r.workers.filter((w) => w.tasks === 0).map((w) => w.id)).toEqual([])
  expect(r.workers.length).toBe(6)
})

// Files left on a worker of another platform pin nothing: the run makes
// them again where the dependant goes (`Orchestrator.pinUp`). The sim
// pinned the dependant to the Mac and churned Linux workers for good.
it('pins no task to files on a worker of another platform', () => {
  const r = simulate(
    [
      {
        id: 'gen',
        deps: [],
        exec: true,
        cache: false,
        leaves: true,
        platform: 'mac',
        ran: { ms: 1, cores: 0.1, memory: 2e9 },
      },
      {
        id: 'use',
        deps: ['gen'],
        exec: true,
        cache: true,
        ran: { ms: 1, cores: 0.1, memory: 2e9 },
      },
    ],
    {
      sizes: [
        { name: 'small', max: 3, cpu: 2, memory: 16e9, platform: 'linux' },
        { name: 'mac', max: 3, cpu: 1, memory: 16e9, platform: 'mac' },
      ],
      warmUpMs: () => 20_000,
    },
  )
  expect(r.endedAt.has('use')).toBe(true)
  expect(r.workers.filter((w) => w.platform === 'linux')).toHaveLength(1)
})

// Main 5ba7a05 (2026-11-13): Mac tasks took 1.4x their history, Linux
// ones 1.15x, and the plan stretched both by the run's 1.2x: the Mac
// work looked to have room, so two shards waited 8.5 s for a core beside
// an idle Mac and the Macs ended the run. Each platform stretched by its
// own slowdown, the Mac work is seen to be the tail and starts at once.
it('stretches a platform slower than the run by its own slowdown', () => {
  const t = (id: string, platform: string, known: number, k: number, cores = 1): SimTask => ({
    id,
    deps: [],
    exec: true,
    cache: true,
    platform,
    ran: { ms: known * k, cores, memory: 1e8 },
    known: { ms: known, cores, memory: 1e8 },
  })
  const tasks = [
    ...Array.from({ length: 8 }, (_, i) => t(`l${i}`, 'linux', 90_000 + i * 1000, 1.1)),
    ...Array.from({ length: 8 }, (_, i) => t(`k${i}`, 'linux', 90_000 - i * 1000, 1.1)),
    t('build', 'mac', 30_000, 1.5, 2),
    ...Array.from({ length: 4 }, (_, i) => t(`m${i}`, 'mac', 50_000 + i * 2000, 1.5)),
  ]
  const r = simulate(tasks, {
    sizes: [
      { name: 'small', max: 2, cpu: 4, memory: 16e9, platform: 'linux' },
      { name: 'mac', max: 2, cpu: 2, memory: 7e9, platform: 'mac' },
    ],
    warmUpMs: () => 20_000,
    likely: new Set(tasks.map((x) => x.id)),
  })
  const linux = Math.max(
    ...tasks.filter((x) => x.platform === 'linux').map((x) => r.endedAt.get(x.id)!),
  )
  expect(r.endMs).toBe(linux)
})

// A worker frees a task's cores when its command ends, and checks and saves
// it after (`Orchestrator.unhold`): main d36eed9's workers ran 4 commands at
// once on 4 cores, 0.73 s of each task past its command.
it("frees a miss's cores at its command's end, and readies its dependants after its save", () => {
  const one: Size = { name: 'one', max: 1, cpu: 1, memory: 16e9 }
  const t = (id: string, deps: string[], afterMs?: number): SimTask => ({
    id,
    deps,
    exec: true,
    cache: true,
    ran: { ms: 10_000, cores: 1, memory: 1e8, ...(afterMs === undefined ? {} : { afterMs }) },
  })
  const r = simulate([t('a', [], 5_000), t('b', []), t('c', ['a'])], {
    sizes: [one],
    likely: new Set(['a', 'b', 'c']),
  })
  const at = (id: string) => r.startedAt.get(id)! - r.startedAt.get('a')!
  expect(at('b')).toBe(10_000)
  expect(r.endedAt.get('a')! - r.startedAt.get('a')!).toBe(15_000)
  expect(at('c')).toBeGreaterThanOrEqual(20_000)
})

// The plugin's first ask reads each size's warm-up and join spread an
// earlier run learned (`learned.warmUps`, `learned.spreads`). Main d36eed9
// asked 13 workers at once and ended at 163.3 s, on its Mac lane; the
// planner before the engine played it at 160.7 s.
it('plays main d36eed9 sooner than it ran, asking its workers in the first second', () => {
  const graph = load(d36).map((t) => {
    const k = (d36.known as Record<string, number[] | null>)[t.id]
    return k === undefined
      ? t
      : { ...t, known: k === null ? null : { ms: k[0]!, cores: k[1]!, memory: k[2]! * 1e6 } }
  })
  const joins = d36.joins as Record<string, number[]>
  const r = simulate(graph, {
    sizes: [
      { name: 'small', max: 9, cpu: 4, memory: 16e9, platform: 'linux-x64' },
      { name: 'mac', max: 3, cpu: 2, memory: 7e9, platform: 'darwin-arm64' },
      { name: 'arm', max: 1, cpu: 4, memory: 16e9, platform: 'linux-arm64' },
    ],
    home: 'linux-x64',
    warmUpMs: (_, size, k) => joins[size]![k - 1]!,
    warmUpsMs: new Map(Object.entries(d36.warmUps)),
    spreadsMs: new Map(Object.entries(d36.spreads)),
    likely: misses(graph),
  })
  // the arm's task has more slack than its time: its worker is asked once it keeps just that much
  expect(r.workers.filter((w) => w.spawnedAt < 1_000).length).toBe(12)
  // main 136.2 s. Each platform's pace read from two of its own ended tasks put the mac chain behind two
  // unsafe shards: 145.7 s. A pace from two ratios of any platform keeps it first
  expect(r.endMs).toBeLessThan(137_000)
})

// Main 4c30e53 (2026-11-19): the reapi live test starts its two services for
// 14 s before its 10 s command. Its plan read 10 s, put it last, and the run
// waited on it to the end: the sim of the run ended 150.4 s, its ideal 129.6.
it("starts main 4c30e53's reapi live test early enough for its services", () => {
  const graph = load(m4c3).map((t) => {
    const k = (m4c3.known as Record<string, number[] | null>)[t.id]
    return k === undefined
      ? t
      : {
          ...t,
          known:
            k === null
              ? null
              : {
                  ms: k[0]!,
                  cores: k[1]!,
                  memory: k[2]! * 1e6,
                  ...(k[3] === undefined ? {} : { afterMs: k[3] }),
                },
        }
  })
  const joins = m4c3.joins as Record<string, number[]>
  // the run's workers' joins, each size's in five other orders
  const ends: number[] = []
  for (let seed = 1; seed <= 5; seed++) {
    const r0 = rng(seed * 7919 + 1)
    const js: Record<string, number[]> = {}
    for (const [k, v] of Object.entries(joins)) {
      const a = [...v]
      for (let i = a.length - 1; i > 0; i--) {
        const j = Math.floor(r0() * (i + 1))
        ;[a[i], a[j]] = [a[j]!, a[i]!]
      }
      js[k] = a
    }
    const r = simulate(graph, {
      sizes: [
        { name: 'small', max: 9, cpu: 4, memory: 16e9, platform: 'linux-x64' },
        { name: 'mac', max: 3, cpu: 2, memory: 7e9, platform: 'darwin-arm64' },
        { name: 'arm', max: 1, cpu: 4, memory: 16e9, platform: 'linux-arm64' },
      ],
      home: 'linux-x64',
      warmUpMs: (_, size, k) => js[size]![k - 1]!,
      warmUpsMs: new Map(Object.entries(m4c3.warmUps)),
      likely: misses(graph),
    })
    expect(r.endedAt.get('@vzn/vx-reapi#test.live')!).toBeLessThan(r.endMs - 10_000)
    ends.push(r.endMs)
  }
  // not knowing: 143.9-155.9 s, median 151.0
  expect(ends.sort((a, b) => a - b)[2]!).toBeLessThan(145_000)
})

// M, 2026-11-18: a task using 20 cores and only a 10-core worker, busy with a
// 150 s chain. Waiting for all ten: 290 s, 2,900 core-s held. On the 9 free
// cores now, twice and more as long: 236 s, 2,360 core-s.
it('runs a 20-core task on the 9 cores a busy 10-core worker has free: sooner, and less held', () => {
  const t = (id: string, ms: number, cores: number): SimTask => ({
    id,
    deps: [],
    exec: true,
    cache: true,
    ran: { ms, cores, memory: 1e9 },
    known: { ms, cores, memory: 1e9 },
  })
  const graph = [
    t('big', 60_000, 20),
    t('chain', 150_000, 1),
    ...Array.from({ length: 6 }, (_, i) => t(`f${i}`, 20_000, 1)),
  ]
  const r = simulate(graph, {
    sizes: [{ name: 'ten', max: 1, cpu: 10, memory: 64e9 }],
    warmUpMs: () => 20_000,
    likely: new Set(graph.map((x) => x.id)),
  })
  const held = r.workers.reduce((a, w) => a + w.cores * ((w.leftAt ?? r.endMs) - w.spawnedAt), 0)
  expect([r.startedAt.get('big'), r.endMs, held]).toEqual([20_000, 236_000, 2_360_000])
})

interface MainFixture {
  readonly nodes: readonly { id: string; deps: string[]; exec: boolean; platform?: string }[]
  readonly expected: readonly string[]
  readonly known: Record<string, readonly (number | null)[]>
  readonly warmUps: { small: number; arm: number; mac: number }
}

/** The planner main's run had at its start: its graph, history and sizes, its probe's hits dropped. */
function mainPlanner(f: MainFixture, smallSpreadMs?: number, smallPace?: number): Planner {
  const nodes = new Map(
    f.nodes.map((n) => [
      n.id,
      {
        id: n.id,
        deps: n.deps,
        platform: n.platform ?? 'linux-x64',
        config: n.exec ? { exec: { command: 'x' } } : {},
      } as unknown as TaskNode,
    ]),
  )
  const expected = new Set(f.expected)
  const planner = new Planner({
    nodes,
    platform: (n) => n.platform ?? 'linux-x64',
    sizes: [
      {
        name: 'small',
        cores: 4,
        memory: 16e9,
        max: 9,
        platform: 'linux-x64',
        warmUpMs: f.warmUps.small,
        ...(smallSpreadMs === undefined ? {} : { spreadMs: smallSpreadMs }),
        ...(smallPace === undefined ? {} : { pace: smallPace }),
      },
      {
        name: 'arm',
        cores: 4,
        memory: 16e9,
        max: 1,
        platform: 'linux-arm64',
        warmUpMs: f.warmUps.arm,
      },
      {
        name: 'mac',
        cores: 2,
        memory: 7e9,
        max: 3,
        platform: 'darwin-arm64',
        warmUpMs: f.warmUps.mac,
        ...(smallSpreadMs === undefined ? {} : { spreadMs: 3_000 }),
      },
    ],
    known: (id) => {
      const k = f.known[id]
      return k === undefined ? undefined : { ms: k[0] ?? undefined, cores: k[1] ?? undefined }
    },
    expected,
  })
  for (const id of planner.ids) if (!expected.has(id)) planner.drop(id, 0)
  return planner
}

// Main a2c25b0 (2026-11-19), its end bound by the Macs: at its first decide
// one more small worker changed nothing, being the one the plan asked now
// itself, and the search stopped there. The run asked 1 small of 9, the
// other 7 only once it joined, 30 s later, and took 197.5 s. How many it
// asked swung with the learned join spread (2 s: 9, 5 s: 1, 8 s: 9). With
// no spread a join is exact, and each worker is asked one warm-up before its
// task is ready, after check.bun, not at the first decide (2026-12-06).
it.each([2_000, 5_000, 8_000, 13_000])(
  'main a2c25b0 asks its Linux workers at its first decide (spread %d ms)',
  (spreadMs) => {
    const planner = mainPlanner(a2c, spreadMs)
    const asked: string[] = []
    const d = planner.decide(730, (s) => {
      asked.push(s.name)
      return `${s.name}#${asked.length}`
    })
    // what the footer says each ask's plan ends at: it said 0 s for every ask
    expect(d.end).toBeGreaterThan(a2c.warmUps.mac)
    // 107 tasks of ~40 s wait on check.bun: a third of the fleet or more, now
    expect(asked.filter((n) => n === 'small').length).toBeGreaterThanOrEqual(3)
  },
)

// Main 4c30e53 (2026-11-19): check.bun, 126 ms in history, ended 1 s after
// the plan started it, its send, restore and the wait for its worker's next
// message counted as its command. Read as the run going 8x slower than
// history, the plan's end moved from 121 s to 797 s; on it the run asked 5
// more workers and left the arm one for 20 s. Its command took 85 ms.
it('main 4c30e53 reads its speed from a command time, not from when it heard the end', () => {
  const planner = mainPlanner(m4c3)
  planner.ready('@vzn/vx#check.bun')
  const asked: string[] = []
  const spawn = (s: PlannerSize): string => {
    asked.push(s.name)
    return `${s.name}#${asked.filter((n) => n === s.name).length}`
  }
  const first = planner.decide(860, spawn).end
  planner.joined('small#1', 18_060)
  expect(planner.decide(18_060, spawn).start).toEqual([['@vzn/vx#check.bun', 'small#1']])
  planner.finished('@vzn/vx#check.bun', 19_080)
  const heard = planner.decide(19_080, spawn).end
  expect(heard).toBeLessThan(first * 1.1)
  planner.finished('@vzn/vx#check.bun', 19_500, 1_260)
  // told, its command 10x its history is one task's time, not the run's pace (M 2026-12-06: "never shrink
  // other estimates from one task"), so the plan's end holds
  expect(planner.decide(19_500, spawn).end).toBe(heard)
})

// Main 4c30e53 (2026-11-19): history keeps a task's time alone, and its
// Linux tasks, four to a small, took 1.47 times it, its Macs 1.05. Read as
// one speed, its first plan ended the Linux lane before the Mac one, asked
// 5 smalls of 9 and the other 4 when the first joined, 17 s later. With an
// earlier run's pace it asks all 9 at once. At the run's own pace, its first
// plan, late, judged the Macs and not the smalls, and left them to come one
// by one over 43 s.
it.each([1.13, 1.3, 1.47])('main 4c30e53 asks its smalls at its start at a pace of %d', (pace) => {
  const graph = load(m4c3).map((t) => {
    const k = (m4c3.known as Record<string, number[] | null>)[t.id]
    return k === undefined
      ? t
      : {
          ...t,
          known:
            k === null
              ? null
              : {
                  ms: k[0]!,
                  cores: k[1]!,
                  memory: k[2]! * 1e6,
                  ...(k[3] === undefined ? {} : { afterMs: k[3] }),
                },
        }
  })
  const joins = m4c3.joins as Record<string, number[]>
  const play = (paces?: Map<string, number>) =>
    simulate(graph, {
      sizes: [
        { name: 'small', max: 9, cpu: 4, memory: 16e9, platform: 'linux-x64' },
        { name: 'mac', max: 3, cpu: 2, memory: 7e9, platform: 'darwin-arm64' },
        { name: 'arm', max: 1, cpu: 4, memory: 16e9, platform: 'linux-arm64' },
      ],
      home: 'linux-x64',
      warmUpMs: (_, size, k) => joins[size]![k - 1]!,
      warmUpsMs: new Map(Object.entries(m4c3.warmUps)),
      // what it had learned: no join spread
      spreadsMs: new Map(Object.entries(m4c3.spreads)),
      likely: misses(graph),
      ...(paces === undefined ? {} : { paces }),
    })
  const smalls = (r: SimResult): number =>
    r.workers.filter((w) => w.id.startsWith('small') && w.spawnedAt < 1_000).length
  const before = play()
  const after = play(new Map([['small', pace]]))
  // no join spread learned: when a small joins is not known, so the smalls its first plan needs are asked at
  // once, with a pace or not (8 and 9: tasks booked by the cores they use pack tighter, and those a first plan
  // starts together on one stretch each other)
  expect([smalls(before), smalls(after)]).toEqual([8, 9])
  // main's planner: 139.3 s before; 134.1, 133.6, 133.1 at each pace. Each task booked the cores it used,
  // not a whole one (2026-12-07): 123.6 s on 7 smalls; 118.6, 115.8, 116.7. Counting the stretch of those
  // started together, each paced by what its worker measures: 119.8 s on 8; 118.5, 116.8, 118.6
  expect(before.endMs).toBeLessThan(124_000)
  expect(after.endMs).toBeLessThan(119_000)
})

// Main 9600386 (2026-11-19): 98 s, its ideal 70.6. At its start no task had
// ended, so its plan took every history time as a fact: each lane planned to
// end on the dot, smalls asked at the last moment, and the docs chain (55 s)
// waited for them. Its tasks took 0.6 to 1.6 times history (0.23 the spread
// over the mean, as every main run's): an earlier run's spread plans for it.
it("main 9600386's plan allows its tasks' times the spread an earlier run's had", () => {
  const graph = load(m960).map((t) => {
    const k = (m960.known as Record<string, number[] | null>)[t.id]
    return k === undefined
      ? t
      : {
          ...t,
          known: k === null ? null : { ms: k[0]!, cores: k[1]!, memory: k[2]! * 1e6 },
        }
  })
  const joins = m960.joins as Record<string, number[]>
  const median = (paceSpreads?: Map<string, number>): number => {
    const ends: number[] = []
    for (let seed = 1; seed <= 5; seed++) {
      const r0 = rng(seed * 7919 + 1)
      const js: Record<string, number[]> = {}
      for (const [k, v] of Object.entries(joins)) {
        const a = [...v]
        for (let i = a.length - 1; i > 0; i--) {
          const j = Math.floor(r0() * (i + 1))
          ;[a[i], a[j]] = [a[j]!, a[i]!]
        }
        js[k] = a
      }
      ends.push(
        simulate(graph, {
          sizes: [
            { name: 'small', max: 9, cpu: 4, memory: 16e9, platform: 'linux-x64' },
            { name: 'mac', max: 3, cpu: 2, memory: 7e9, platform: 'darwin-arm64' },
            { name: 'arm', max: 1, cpu: 4, memory: 16e9, platform: 'linux-arm64' },
          ],
          home: 'linux-x64',
          // one that left and was asked again joins as the run's next did
          warmUpMs: (_, size, k) => js[size]![(k - 1) % js[size]!.length]!,
          warmUpsMs: new Map(Object.entries(m960.warmUps)),
          spreadsMs: new Map(Object.entries(m960.spreads)),
          paces: new Map(Object.entries(m960.paces)),
          likely: new Set(Object.keys(m960.ran)),
          ...(paceSpreads === undefined ? {} : { paceSpreads }),
        }).endMs,
      )
    }
    return ends.sort((a, b) => a - b)[2]!
  }
  // main 4c30e53's: Linux 0.22, Mac 0.24
  const spread = new Map([
    ['small', 0.22],
    ['arm', 0.22],
    ['mac', 0.24],
  ])
  const [before, after] = [median(), median(spread)]
  // 77.0 s before, 72.5 after (ideal 70.6); 75.9 before once workers are asked by their task's ready time
  expect(before).toBeGreaterThan(after)
  expect(after).toBeLessThan(74_000)
})

// Main 02dce35 (2026-11-22): a worker the CI started before the run joined
// the moment it was adopted, and that join taught the size a warm-up of 0.
// Its task not handed over yet, a worker asked in its place looked as soon
// and held less: the joined one was let go, and the run waited 58 s on the
// one asked, which its adapter never starts.
it('an adopted worker’s join teaches no warm-up: it is kept for the task to come', () => {
  const nodes = new Map(
    [
      { id: 'a#gen', deps: [] },
      { id: 'b#use', deps: ['a#gen'] },
    ].map((n) => [n.id, { ...n, config: { exec: { command: 'x' } } } as unknown as TaskNode]),
  )
  const planner = new Planner({
    nodes,
    platform: () => 'linux-x64',
    sizes: [
      { name: 'mac', cores: 1, memory: 1e9, max: 1, platform: 'linux-x64', warmUpMs: 20_000 },
    ],
    known: (id) => ({ ms: id === 'a#gen' ? 50 : 30, cores: 1 }),
    expected: new Set(['b#use']),
  })
  planner.drop('a#gen', 0)
  planner.adopt('mac#1', 'mac', 'linux-x64', 1, 100)
  planner.joined('mac#1', 100)
  const d = planner.decide(100, (s) => `${s.name}#2`)
  expect([d.leave, d.ask]).toEqual([[], []])
})

// A worker lost mid-task (`Orchestrator.lose`): its task runs again on
// another, from its start, and the run ends.
it('runs a lost worker’s task again on another', () => {
  const r = simulate(
    [
      {
        id: 'build',
        deps: [],
        exec: true,
        cache: true,
        ran: { ms: 10_000, cores: 1, memory: 1e6 },
      },
      {
        id: 'test',
        deps: ['build'],
        exec: true,
        cache: true,
        ran: { ms: 10_000, cores: 1, memory: 1e6 },
      },
    ],
    {
      sizes: [{ name: 'small', max: 2, cpu: 4, memory: 16e9, platform: 'linux' }],
      warmUpMs: () => 20_000,
      lostAfterMs: (worker) => (worker === 'small#1' ? 5000 : undefined),
    },
  )
  expect(r.workers.map((w) => [w.id, w.lostAt])).toEqual([
    ['small#1', 25_000],
    ['small#2', undefined],
  ])
  expect(r.startedAt.get('build')).toBeGreaterThanOrEqual(25_000)
  expect(r.endedAt.get('test')).toBe(r.endMs)
})

// A worker idle between tasks was kept when the plan without it held as much:
// the plan charges a gap a warm-up at most, as if the worker left and one were
// asked again, so keeping it always tied. Here the 3-core worker that ran a,
// b and e sat 90 s for g. Charged its whole wait, it leaves, and g's worker is
// asked to join as g is ready.
it('lets a worker go whose next task is more than a warm-up away', () => {
  const t = (id: string, deps: string[], s: number, cores: number): SimTask => ({
    id,
    deps,
    exec: true,
    cache: true,
    ran: { ms: s * 1000, cores, memory: 1e8 },
  })
  const graph = [
    t('a', [], 60, 1),
    t('b', [], 30, 2),
    t('c', [], 50, 2),
    t('d', ['a', 'b'], 70, 2),
    t('e', [], 50, 2),
    t('f', ['d'], 40, 1),
    t('g', ['f'], 90, 2),
  ]
  const r = simulate(graph, {
    sizes: [{ name: 'w', max: 4, cpu: 3, memory: 16e9 }],
    warmUpMs: () => 20_000,
    warmUpsMs: new Map([['w', 20_000]]),
  })
  expect(r.workers.filter((w) => w.tasks === 0)).toEqual([])
  // the line: a startup and the chain a, d, f, g
  expect(r.endMs).toBeLessThanOrEqual(20_000 + 260_000)
  for (const w of r.workers) {
    const spans = w.ran.map((id) => [r.startedAt.get(id)!, r.endedAt.get(id)!] as const)
    spans.sort((x, y) => x[0] - y[0])
    let busyTo = w.joinedAt!
    for (const [s, e] of spans) {
      expect(s - busyTo).toBeLessThanOrEqual(20_000)
      busyTo = Math.max(busyTo, e)
    }
  }
})

// The plan leaves what a machine spends besides its tasks (`other`) out of a
// size's cores, so a worker's load is its tasks' alone: counted in it too, a
// 4-core small spending 0.86 besides, running a 1-core task, looked too full
// for a 2.5-core one beside it (3.5 of its 3.14 cores, within the last one).
// And then full: a 1.4-core one waits.
it("counts a worker's own use once: out of its cores, not again in its tasks'", () => {
  const ms = new Map([
    ['a', { ms: 90_000, cores: 1 }],
    ['c', { ms: 40_000, cores: 2.5 }],
    ['d', { ms: 10_000, cores: 1.4 }],
  ])
  const nodes = new Map(
    [...ms.keys()].map((id) => [
      id,
      { id, deps: [], config: { exec: { command: 'x' } } } as unknown as TaskNode,
    ]),
  )
  const planner = new Planner({
    nodes,
    platform: () => 'linux-x64',
    sizes: [
      {
        name: 'small',
        cores: 4,
        memory: 16e9,
        max: 1,
        platform: 'linux-x64',
        warmUpMs: 20_000,
        other: 0.86,
      },
    ],
    known: (id) => ms.get(id),
    expected: new Set(['a', 'c', 'd']),
  })
  planner.adopt('small#1', 'small', 'linux-x64', 4, 0)
  planner.joined('small#1', 0)
  planner.hold('c')
  planner.hold('d')
  planner.ready('a')
  const spawn = (s: PlannerSize) => `${s.name}#2`
  const running = new Set<string>()
  const fits = { load: () => running.size }
  expect(planner.decide(0, spawn, fits).start).toEqual([['a', 'small#1']])
  running.add('a')
  planner.ready('c')
  planner.ready('d')
  expect(planner.decide(1000, spawn, fits).start).toEqual([['c', 'small#1']])
})

// PR 6176 review: a size's `other` leaves its tasks fewer cores, but CI holds
// its whole machine. Priced at its tasks' cores, a 4-core size spending 1
// besides cost what a 3-core one does, and the first listed won the tie.
it('prices a worker at its machine, not the cores its tasks have', () => {
  const nodes = new Map([
    ['a', { id: 'a', deps: [], config: { exec: { command: 'x' } } } as unknown as TaskNode],
  ])
  const size = (name: string, cores: number, other?: number): PlannerSize => ({
    name,
    cores,
    memory: 16e9,
    max: 1,
    platform: 'linux-x64',
    warmUpMs: 20_000,
    ...(other === undefined ? {} : { other }),
  })
  const planner = new Planner({
    nodes,
    platform: () => 'linux-x64',
    sizes: [size('four', 4, 1), size('three', 3)],
    known: () => ({ ms: 60_000, cores: 1 }),
    expected: new Set(['a']),
  })
  planner.ready('a')
  expect(planner.decide(0, (s) => `${s.name}#1`).ask).toEqual(['three#1'])
})

// PR 6176 review: a worker's load is its tasks' alone (`Fits.load`). The plan
// took its size's learned `other` off it again, so where the machine spent
// none (a bigger machine than its size) 3.3 cores of tasks read as 2.55, below
// the 2.8 booked: a third task went on a worker past its 3.25 cores.
it("reads a worker's load as its tasks', taking nothing more off it", () => {
  const ms = new Map([
    ['a', { ms: 90_000, cores: 1 }],
    ['b', { ms: 90_000, cores: 1.8 }],
    ['c', { ms: 10_000, cores: 1 }],
  ])
  const nodes = new Map(
    [...ms.keys()].map((id) => [
      id,
      { id, deps: [], config: { exec: { command: 'x' } } } as unknown as TaskNode,
    ]),
  )
  const planner = new Planner({
    nodes,
    platform: () => 'linux-x64',
    sizes: [
      {
        name: 'small',
        cores: 4,
        memory: 16e9,
        max: 1,
        platform: 'linux-x64',
        warmUpMs: 20_000,
        other: 0.75,
      },
    ],
    known: (id) => ms.get(id),
    expected: new Set(['a', 'b', 'c']),
  })
  planner.adopt('small#1', 'small', 'linux-x64', 4, 0)
  planner.joined('small#1', 0)
  planner.hold('c')
  planner.ready('a')
  planner.ready('b')
  const spawn = (s: PlannerSize) => `${s.name}#2`
  expect(planner.decide(0, spawn, { load: () => 0 }).start).toEqual([
    ['a', 'small#1'],
    ['b', 'small#1'],
  ])
  planner.ready('c')
  expect(planner.decide(1000, spawn, { load: () => 3.3 }).start).toEqual([])
})
