// A shared run graph (`profile.jsonl`, no names) read into the sim's own
// input, and every graph kept in tests/fixtures/graphs/ played on the
// planner: each must end and run every task that missed (M 2026-12-07:
// anyone shares a run, the planner is tested on it).

import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { expect, it } from 'bun:test'
import { GRAPHS_DIR, graphFixture, graphId, graphShape, parseGraph } from '../scripts/fixture.js'
import { simulate, type SimResult } from './sim.js'

const SAMPLE = `[2,null]
["s",4,16000,3,0,31000,28500.5,400,1.1,0.2]
["s",2,8000,null,1,null,null,null,null,null]
["w",0,10,28510.5,null]
["w",0,20,null,null]
["w",0,30,30030,40000]
["w",null,null,500,9000]
[1000.5,900.5,299.5,1.75,2,100,123.5,0.25,0,[],0,0,28600,29700,50,49.5,null,null]
[12.25,1000,0,2,null,80,null,1,1,[0],1,null,29700,29712.25,null,null,null,null]
[4000,4000,0,1,1,50,50,0,0,[0],0,2,29800,33900,20,80,700,700]
[null,null,null,null,null,null,null,null,null,[1,2],null,null,null,null,null,null,null,null]
`

it('reads every line of a run graph', () => {
  const g = parseGraph(SAMPLE)
  expect(g.max).toBeNull()
  expect(g.sizes).toEqual([
    [4, 16000, 3, 0, 31000, 28500.5, 400, 1.1, 0.2],
    [2, 8000, null, 1, null, null, null, null, null],
  ])
  expect(g.workers).toHaveLength(4)
  expect(g.tasks).toHaveLength(4)
  expect(graphShape(g)).toEqual({ tasks: 4, depth: 3, width: 2 })
  expect(graphId(g)).toBe(graphId(parseGraph(SAMPLE.replace(/\n/g, '\n\n'))))
})

it('refuses a bad line, naming it', () => {
  const lines = SAMPLE.trimEnd().split('\n')
  const at = (n: number, line: string) => () =>
    parseGraph([...lines.slice(0, n), line, ...lines.slice(n + 1)].join('\n'))
  const task = (over: Record<number, unknown>) =>
    JSON.stringify(Object.assign(JSON.parse(lines[7]!) as unknown[], over))
  expect(at(0, '[1,3]')).toThrow('line 1: not a version 2 header')
  expect(at(1, '{"s":1}')).toThrow('line 2: not an array')
  expect(at(1, '["s",4,16000,31000,28500.5]')).toThrow('line 2: not ["s"')
  // A platform is numbered in the order sizes name them: the first is 0.
  expect(at(1, '["s",4,16000,3,1,null,null,null,null,null]')).toThrow('line 2: not ["s"')
  expect(at(1, '["s",4,16000,"9",0,null,null,null,null,null]')).toThrow('line 2: not ["s"')
  expect(at(1, '["s",4,16000,1.5,0,null,null,null,null,null]')).toThrow('line 2: not ["s"')
  expect(at(3, '["w",5,1,2,null]')).toThrow('line 4: not ["w"')
  expect(at(7, task({ 9: [3] }))).toThrow('line 8: not a task')
  expect(at(7, task({ 1: 'app#build' }))).toThrow('line 8: not a task')
  expect(at(7, task({ 10: 2 }))).toThrow('line 8: not a task')
  expect(at(7, task({ 11: 4 }))).toThrow('line 8: not a task')
  expect(at(7, task({ 14: -1 }))).toThrow('line 8: not a task')
  expect(at(7, JSON.stringify((JSON.parse(lines[7]!) as unknown[]).slice(0, 10)))).toThrow(
    'line 8: not a task',
  )
  expect(at(7, 'nope')).toThrow('line 8: not JSON')
})

it('turns a graph into the sim’s tasks and fleet', () => {
  const { tasks, options } = graphFixture(parseGraph(SAMPLE))
  expect(tasks).toEqual([
    {
      id: 't0',
      deps: [],
      exec: true,
      cache: true,
      platform: 'p0',
      ran: { ms: 1000.5, cores: 2, memory: 123.5e6, afterMs: 49.5 },
      known: { ms: 900.5, cores: 1.75, memory: 100e6 },
    },
    {
      id: 't1',
      deps: ['t0'],
      exec: true,
      cache: true,
      platform: 'p1',
      known: { ms: 1000, cores: 2, memory: 80e6 },
    },
    {
      id: 't2',
      deps: ['t0'],
      exec: true,
      cache: true,
      platform: 'p0',
      ran: { ms: 4000, cores: 1, memory: 50e6, afterMs: 780 },
      known: { ms: 4000, cores: 1, memory: 50e6, afterMs: 700 },
    },
    { id: 't3', deps: ['t1', 't2'], exec: true, cache: false, known: null },
  ])
  // Each size its own cap and platform; one with no cap, uncapped as the run.
  expect(options.sizes).toEqual([
    { name: 's0', max: 3, cpu: 4, memory: 16e9, platform: 'p0' },
    { name: 's1', max: Infinity, cpu: 2, memory: 8e9, platform: 'p1' },
  ])
  expect([options.warmUpsMs, options.spreadsMs, options.paces, options.paceSpreads]).toEqual([
    new Map([['s0', 31000]]),
    new Map([['s0', 400]]),
    new Map([['s0', 1.1]]),
    new Map([['s0', 0.2]]),
  ])
  // Workers join after their real warm-ups, in the order asked; past them, this run's mean.
  expect([1, 2, 3].map((k) => options.warmUpMs(k, 's0', k))).toEqual([28500.5, 30000, 28500.5])
  // The second of s0 to join (its third asked) was lost 9970 ms after it joined.
  expect([options.lostAfterMs('s0#2'), options.lostAfterMs('s0#1')]).toEqual([9970, undefined])
})

it('plays a graph of two platforms, each on its own size', () => {
  const g = parseGraph(SAMPLE)
  const { tasks, options } = graphFixture({
    ...g,
    // Its one hit missed: both platforms run.
    tasks: g.tasks.map((t, i) =>
      i === 1 ? ([12.25, ...t.slice(1, 8), 0, ...t.slice(9)] as typeof t) : t,
    ),
  })
  const r = simulate(tasks, { ...options, lostAfterMs: () => undefined })
  expect(r.executed).toBe(3)
  const ranOn = new Map(r.workers.flatMap((w) => w.ran.map((id) => [id, w.platform] as const)))
  expect(['t0', 't1', 't2'].map((id) => ranOn.get(id))).toEqual(['p0', 'p1', 'p0'])
})

const kept = (): string[] => {
  try {
    return readdirSync(GRAPHS_DIR)
      .filter((f) => f.endsWith('.jsonl'))
      .sort()
  } catch {
    return []
  }
}

/** What a play is judged by (M 2026-12-06): its end, then the core-time it held, then its workers. */
const score = (r: SimResult) => ({
  endMs: r.endMs,
  heldMs: r.heldMs,
  workers: r.workers.length,
  empty: r.workers.filter((w) => w.joinedAt !== undefined && w.tasks === 0).length,
})

/**
 * Each kept graph's score on main's planner. A planner change that scores
 * better on every graph writes it again: VX_UPDATE_BASELINE=1 bun test
 * tests/graph-fixture.test.ts. One that scores worse on any graph fails.
 */
const BASELINE = `${GRAPHS_DIR}baseline.json`

it('plays every kept run graph to its end, no worse than main did', () => {
  const update = process.env['VX_UPDATE_BASELINE'] === '1'
  let baseline: Record<string, ReturnType<typeof score>> = {}
  try {
    baseline = JSON.parse(readFileSync(BASELINE, 'utf8'))
  } catch {}
  const now: Record<string, ReturnType<typeof score>> = {}
  for (const f of kept()) {
    const { tasks, options } = graphFixture(parseGraph(readFileSync(GRAPHS_DIR + f, 'utf8')))
    const r = simulate(tasks, options)
    expect([f, Number.isFinite(r.endMs)]).toEqual([f, true])
    expect([f, r.executed]).toEqual([f, tasks.filter((t) => 'ran' in t).length])
    now[f] = score(r)
    const was = baseline[f]
    if (update) continue
    expect([f, was === undefined]).toEqual([f, false])
    // in that order: a play ending sooner may hold more (M, 2026-12-07: "Wall first, then compute"); an empty
    // worker is never allowed more of (M, 2026-12-06: "EMPTY WORKERS SHOULD NEVER EVER HAPPEN")
    const a = now[f]!
    const b = was!
    let worse: string[] = []
    if (a.empty > b.empty) worse = [`empty ${b.empty} -> ${a.empty}`]
    else
      for (const k of ['endMs', 'heldMs', 'workers'] as const) {
        if (a[k] < b[k] - 1e-6) break
        if (a[k] > b[k] + 1e-6) {
          worse = [`${k} ${b[k]} -> ${a[k]}`]
          break
        }
      }
    expect([f, worse]).toEqual([f, []])
  }
  if (update) writeFileSync(BASELINE, `${JSON.stringify(now, null, 2)}\n`)
})
