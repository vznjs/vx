// A shared run graph (`profile.jsonl`, no names) read into the sim's own
// input, and every graph kept in tests/fixtures/graphs/ played on the
// planner: each must end and run every task that missed (M 2026-12-07:
// anyone shares a run, the planner is tested on it).

import { readdirSync, readFileSync } from 'node:fs'
import { expect, it } from 'bun:test'
import { GRAPHS_DIR, graphFixture, graphId, graphShape, parseGraph } from '../scripts/fixture.js'
import { simulate } from './sim.js'

const SAMPLE = `[1,3]
["s",4,16000,31000,28500.5]
["w",0,10,28510.5,null]
["w",0,20,null,null]
["w",null,null,500,9000]
[1000.5,900.5,299.5,1.75,2,100,123.5,0.25,0,[]]
[12.25,1000,0,2,null,80,null,1,1,[0]]
[4000,4000,0,1,1,50,50,0,0,[0]]
[null,null,null,null,null,null,null,null,null,[1,2]]
`

it('reads every line of a run graph', () => {
  const g = parseGraph(SAMPLE)
  expect(g.max).toBe(3)
  expect(g.sizes).toEqual([[4, 16000, 31000, 28500.5]])
  expect(g.workers).toHaveLength(3)
  expect(g.tasks).toHaveLength(4)
  expect(graphShape(g)).toEqual({ tasks: 4, depth: 3, width: 2 })
  expect(graphId(g)).toBe(graphId(parseGraph(SAMPLE.replace(/\n/g, '\n\n'))))
})

it('refuses a bad line, naming it', () => {
  const lines = SAMPLE.trimEnd().split('\n')
  const at = (n: number, line: string) => () =>
    parseGraph([...lines.slice(0, n), line, ...lines.slice(n + 1)].join('\n'))
  expect(at(0, '[2,3]')).toThrow('line 1: not a version 1 header')
  expect(at(1, '{"s":1}')).toThrow('line 2: not an array')
  expect(at(2, '["w",5,1,2,null]')).toThrow('line 3: not ["w"')
  expect(at(5, '[1,null,null,null,null,null,null,null,null,[3]]')).toThrow('line 6: not a task')
  expect(at(5, '[1,"app#build",null,null,null,null,null,null,null,[]]')).toThrow(
    'line 6: not a task',
  )
  expect(at(5, 'nope')).toThrow('line 6: not JSON')
})

it('turns a graph into the sim’s tasks and fleet', () => {
  const { tasks, options } = graphFixture(parseGraph(SAMPLE))
  expect(tasks).toEqual([
    {
      id: 't0',
      deps: [],
      exec: true,
      cache: true,
      ran: { ms: 1000.5, cores: 2, memory: 123.5e6 },
      known: { ms: 900.5, cores: 1.75, memory: 100e6 },
    },
    {
      id: 't1',
      deps: ['t0'],
      exec: true,
      cache: true,
      known: { ms: 1000, cores: 2, memory: 80e6 },
    },
    { id: 't2', deps: ['t0'], exec: true, cache: true, ran: { ms: 4000, cores: 1, memory: 50e6 } },
    { id: 't3', deps: ['t1', 't2'], exec: true, cache: false, known: null },
  ])
  expect(options.sizes).toEqual([{ name: 's0', max: 3, cpu: 4, memory: 16e9 }])
  expect(options.warmUpsMs).toEqual(new Map([['s0', 31000]]))
  // The first asked joined after its real warm-up; past the ones that joined, this run's mean.
  expect([options.warmUpMs(1, 's0', 1), options.warmUpMs(2, 's0', 2)]).toEqual([28500.5, 28500.5])
  const r = simulate(tasks, options)
  expect(r.executed).toBe(2)
})

it('plays every kept run graph to its end', () => {
  let files: string[] = []
  try {
    files = readdirSync(GRAPHS_DIR).filter((f) => f.endsWith('.jsonl'))
  } catch {}
  for (const f of files) {
    const { tasks, options } = graphFixture(parseGraph(readFileSync(GRAPHS_DIR + f, 'utf8')))
    const r = simulate(tasks, options)
    expect([f, Number.isFinite(r.endMs)]).toEqual([f, true])
    expect([f, r.executed]).toEqual([f, tasks.filter((t) => 'ran' in t).length])
  }
})
