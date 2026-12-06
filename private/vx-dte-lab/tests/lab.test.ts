import { expect, it } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { capture, titleAt } from '../src/cases.ts'
import { play } from '../src/play.ts'
import { read, report } from '../src/report.ts'
import { solve } from '../src/solve.ts'
import { stress } from '../src/stress.ts'
import { FORMAT, starter, type Scenario, type SimTask } from '../src/scenario.ts'
import { cannotRun, metrics, place, settle, type Schedule } from '../src/schedule.ts'

const t = (id: string, deps: string[], s: number, cores = 1): SimTask => ({
  id,
  deps,
  exec: true,
  cache: true,
  ran: { ms: s * 1000, cores, memory: 5e8 },
})

const two: Scenario = {
  format: FORMAT,
  name: 'two',
  sizes: [{ name: 'w', max: 4, cpu: 2, memory: 16e9, startupMs: 10_000 }],
  options: {},
  tasks: [t('a#build', [], 10), t('a#test', ['a#build'], 20), t('b#lint', [], 5)],
}

it('replays every sim test case to the end the suite saw', async () => {
  const cases = await capture(mkdtempSync(path.join(tmpdir(), 'vx-dte-lab-')))
  expect(cases.length).toBeGreaterThan(100)
  const off = cases
    .map((c) => ({
      name: c.name,
      endMs: play(JSON.parse(JSON.stringify(c))).endMs,
      want: c.source?.endMs,
    }))
    .filter((r) => r.want === undefined || Math.abs(r.endMs - r.want) > 1e-6)
  expect(off).toEqual([])
}, 300_000)

it('measures a run against its line and its floor', () => {
  const m = metrics(two, play(two))
  // First startup 10 s, then a#build and a#test: 30 s.
  expect(m.lineMs).toBe(40_000)
  expect(m.criticalPath).toEqual(['a#build', 'a#test'])
  // 35 core·s of work fits one 2-core worker by the line: one startup of 2 cores.
  expect(m.floorCoreMs).toBe(35_000 + 10_000 * 2)
  expect(m.minWorkers).toBe(1)
})

it('names empty workers, idle gaps, fake waits and an impossible start', () => {
  const sched: Schedule = {
    lanes: [
      { id: 'w#1', size: 'w', cores: 2, platform: '', spawnAt: 0, joinAt: 10_000, leaveAt: 0 },
      { id: 'w#2', size: 'w', cores: 2, platform: '', spawnAt: 0, joinAt: 10_000, leaveAt: 0 },
    ],
    slots: [
      { id: 'a#build', worker: 'w#1', start: 10_000, free: 0, end: 0 },
      // Ready at 20 s with a core free on w#1: 5 s of a fake wait, then a gap before it.
      { id: 'a#test', worker: 'w#1', start: 25_000, free: 0, end: 0 },
      // Before its worker joins.
      { id: 'b#lint', worker: 'w#1', start: 5_000, free: 0, end: 0 },
    ],
    endMs: 0,
  }
  const m = metrics(two, settle(two, sched))
  expect(m.endMs).toBe(45_000)
  expect(m.empty).toEqual(['w#2'])
  expect(m.fakeWaits).toEqual([{ task: 'a#test', readyAt: 20_000, startAt: 25_000, freeMs: 5_000 }])
  expect(m.gaps).toEqual([{ worker: 'w#1', from: 20_000, to: 25_000 }])
  expect(m.violations).toEqual(['b#lint starts at 5.0 s, before w#1 joins at 10.0 s'])
})

it('pulls each task to its earliest start on its own worker', () => {
  const sched: Schedule = {
    lanes: [
      { id: 'w#1', size: 'w', cores: 1, platform: '', spawnAt: 0, joinAt: 10_000, leaveAt: 0 },
    ],
    slots: [
      { id: 'b#lint', worker: 'w#1', start: 60_000, free: 0, end: 0 },
      { id: 'a#build', worker: 'w#1', start: 12_000, free: 0, end: 0 },
      { id: 'a#test', worker: 'w#1', start: 50_000, free: 0, end: 0 },
    ],
    endMs: 0,
  }
  const c = place(two, sched)
  expect(c.slots.map((x) => [x.id, x.start])).toEqual([
    ['a#build', 10_000],
    ['a#test', 20_000],
    ['b#lint', 40_000],
  ])
  expect(metrics(two, c).violations).toEqual([])
})

it('lands a dropped task the moment the graph lets it, never later', () => {
  const lane = (id: string, cores: number) =>
    ({ id, size: 'w', cores, platform: '', spawnAt: 0, joinAt: 10_000, leaveAt: 0 }) as const
  const at = (sched: Schedule) => Object.fromEntries(sched.slots.map((x) => [x.id, x.start]))
  const base: Schedule = {
    lanes: [lane('w#1', 1), lane('w#2', 1)],
    slots: [
      { id: 'a#build', worker: 'w#1', start: 0, free: 0, end: 0 },
      { id: 'a#test', worker: 'w#1', start: 0, free: 0, end: 0 },
      { id: 'b#lint', worker: 'w#2', start: 0, free: 0, end: 0 },
    ],
    endMs: 0,
  }
  const drop = (sched: Schedule, id: string, worker: string, ms: number) =>
    place(two, {
      ...sched,
      slots: sched.slots.map((x) => (x.id === id ? { ...x, worker, start: ms } : x)),
    })
  const run = place(two, base)
  expect(at(run)).toEqual({ 'a#build': 10_000, 'a#test': 20_000, 'b#lint': 10_000 })
  // Dropped at 5 s on w#2: it waits for a#build, then starts at once (b#lint is done by 15 s).
  expect(at(drop(run, 'a#test', 'w#2', 5_000))['a#test']).toBe(20_000)
  // Dropped at 90 s: no delay, it still starts when a#build ends.
  expect(at(drop(run, 'a#test', 'w#1', 90_000))['a#test']).toBe(20_000)
  // Dropped at 15 s on w#1, ahead of a#test: it takes the core first, a#test follows.
  expect(at(drop(run, 'b#lint', 'w#1', 15_000))).toEqual({
    'a#build': 10_000,
    'b#lint': 20_000,
    'a#test': 25_000,
  })
  expect(metrics(two, drop(run, 'b#lint', 'w#1', 15_000)).violations).toEqual([])
  expect(cannotRun(two, { ...lane('m#1', 1), platform: 'mac' }, 'a#test')).toBe(
    'm#1 is another platform',
  )
  expect(cannotRun(two, lane('w#1', 1), 'a#test')).toBeUndefined()
  expect(cannotRun({ ...two, tasks: [t('a#test', [], 1, 2)] }, lane('w#1', 1), 'a#test')).toBe(
    'needs 2 cores, w#1 has 1',
  )
  const { joinAt: _never, ...cancelled } = lane('w#3', 1)
  expect(cannotRun(two, cancelled, 'a#test')).toBe('w#3 never joins')
})

it('runs a task dropped on a core there, after what is ahead of it on that core', () => {
  const lane = {
    id: 'w#1',
    size: 'w',
    cores: 2,
    platform: '',
    spawnAt: 0,
    joinAt: 10_000,
    leaveAt: 0,
  }
  const run = place(two, {
    lanes: [lane],
    slots: [
      { id: 'a#build', worker: 'w#1', start: 0, free: 0, end: 0, core: 0 },
      { id: 'b#lint', worker: 'w#1', start: 15_000, free: 0, end: 0, core: 0 },
      { id: 'a#test', worker: 'w#1', start: 16_000, free: 0, end: 0 },
    ],
    endMs: 0,
  })
  const got = Object.fromEntries(run.slots.map((x) => [x.id, [x.start, x.row]]))
  // b#lint waits for its core, a#build's; a#test, on no core, takes the free one at once.
  expect(got).toEqual({ 'a#build': [10_000, 0], 'b#lint': [20_000, 0], 'a#test': [20_000, 1] })
})

it('exports a report that imports back as the same scenario and run', () => {
  const s: Scenario = { ...starter(), sizes: [{ ...starter().sizes[0]!, max: Infinity }] }
  const planner = play(s)
  const mine = { ...planner, slots: planner.slots.map((x) => ({ ...x, start: x.start + 1_000 })) }
  const r = report(s, planner, mine, ' too late ')
  expect(r.note).toBe('too late')
  expect(r.report.delta!.endMs).toBe(1_000)
  const back = read(JSON.stringify(r))
  expect(back.problems).toEqual([])
  expect(back.scenario!.sizes[0]!.max).toBe(Infinity)
  expect(back.scenario!.expected).toEqual(r.expected!)
  expect('report' in back.scenario!).toBe(false)
})

it('refuses JSON that is no scenario, naming what is wrong', () => {
  expect(read('{').problems[0]).toStartWith('not JSON')
  expect(read(JSON.stringify({ ...two, tasks: [t('x', ['y'], 1)] })).problems).toEqual([
    'task x: no task y',
  ])
  expect(
    read(JSON.stringify({ ...two, tasks: [t('x', ['y'], 1), t('y', ['x'], 1)] })).problems,
  ).toEqual(['a cycle through x'])
})

it('names a play by the test around it, a computed title as its expression', () => {
  const src = [
    "it('plain', () => {",
    '  run()',
    '})',
    'for (const c of cases)',
    '  describe(c.name, () => {',
    '    run()',
  ]
  expect(titleAt(src.join('\n'), 2)).toBe('plain')
  expect(titleAt(src.join('\n'), 6)).toBe('c.name')
  expect(titleAt("it.each([1, 2])(\n  'seed %d',\n  (s) => run(s),", 3)).toBe('seed %d')
})

it('tests a drawn run on every mix of task times while that stays small, else each task alone', () => {
  const two: Scenario = { ...starter(), tasks: starter().tasks.slice(0, 2) }
  const rows = stress(two, play(two))
  // 3 times for each of 2 tasks, with history and without.
  expect(rows.length).toBe(3 ** 2 * 2)
  const asDrawn = rows.find((r) => r.change === '' && r.history)!
  expect(asDrawn.mine.endMs).toBe(asDrawn.planner.endMs)
  const slower = rows.find((r) => r.change === `${two.tasks[0]!.id} ×1.5` && r.history)!
  expect(slower.mine.endMs).toBeGreaterThan(asDrawn.mine.endMs)
  // 7 tasks: as drawn, each faster and slower alone, all faster, all slower.
  expect(stress(starter(), play(starter())).length).toBe((1 + 7 * 2 + 2) * 2)
})

it('finds the best run by trying every move: on the line, then least CPU', () => {
  const any = { ...starter(), anyKind: true }
  const { schedule, exhaustive } = solve(any, 5_000_000)
  expect(exhaustive).toBe(true)
  expect(schedule.endMs).toBe(120_000)
  expect(metrics(any, schedule).heldCoreMs).toBe(295_000)
  // The planner's run is never better than every move tried.
  const planner = play(any)
  expect(planner.endMs).toBeGreaterThanOrEqual(schedule.endMs)
})

it('finds a run on the line even when the first runs tried end far past it', () => {
  const base = starter()
  const s: Scenario = {
    ...base,
    anyKind: true,
    sizes: [
      { ...base.sizes[0]!, name: 'w2', cpu: 2 },
      base.sizes[0]!,
      { ...base.sizes[0]!, name: 'w3', cpu: 2 },
    ],
    tasks: base.tasks.map((t) =>
      t.id === 'web#test'
        ? { ...t, deps: ['ui#build'] }
        : t.id === 'web#lint'
          ? { ...t, deps: ['web#build'] }
          : t,
    ),
  }
  const { schedule, exhaustive } = solve(s, 1_500_000)
  expect(exhaustive).toBe(true)
  expect(schedule.endMs).toBe(100_000)
  expect(metrics(s, schedule).heldCoreMs).toBe(315_000)
})
