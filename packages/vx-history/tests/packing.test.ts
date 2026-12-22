// The packing over a whole run, which the rule for one moment (`admits`)
// cannot see: a server that is up holds its memory though core no longer
// counts it as running, and a task the run's end waits on gets its room.

import { describe, expect, it } from 'bun:test'
import { criticalPath, type TaskNode } from '@vzn/vx'
import { admits, Packing } from '../src/packing.js'
import { vxHistory } from '../src/index.js'

type Fixture = { deps?: string[]; server?: true; group?: true; requested?: true }

function nodes(of: Record<string, Fixture>): Map<string, TaskNode> {
  return new Map(
    Object.entries(of).map(([id, f]) => {
      const [projectName, taskName] = id.split('#') as [string, string]
      const exec =
        f.group === true
          ? undefined
          : { command: 'x', ...(f.server === true ? { persistent: {} } : {}) }
      const node = {
        id,
        projectName,
        projectDir: `/ws/${projectName}`,
        taskName,
        config: exec === undefined ? {} : { exec },
        deps: f.deps ?? [],
        requested: f.requested === true,
      }
      return [id, node as unknown as TaskNode]
    }),
  )
}

const mb = (of: Record<string, number>) =>
  new Map(Object.entries(of).map(([id, memory]) => [id, { memory }]))

describe('a server that is up', () => {
  const graph = nodes({
    'app#dev': { server: true },
    'app#e2e': { deps: ['app#dev'] },
    'app#e2e2': { deps: ['app#dev'] },
    'lib#a': {},
    'lib#b': {},
  })
  const budgets = { cpus: 4, memory: 1000 }
  const reserve = { 'app#e2e': 300, 'app#e2e2': 300, 'lib#a': 300, 'lib#b': 300 }
  const packed = (server: number, g = graph) => {
    const p = new Packing(mb({ ...reserve, 'app#dev': server }))
    p.order([...g.values()], new Map())
    p.begin()
    p.finished(g.get('app#dev')!, true)
    return p
  }

  it('keeps its reservation after it is ready', () => {
    const p = packed(600)
    expect(p.admit('lib#a', [], budgets)).toBe(true)
    expect(p.admit('lib#b', ['lib#a'], budgets)).toBe(false)
    // CONTROL: beside a small one there is room for two.
    expect(packed(300).admit('lib#b', ['lib#a'], budgets)).toBe(true)
  })

  it('a hook tells of one that holds memory here alone: not carried, not exited', async () => {
    const g = graph.get('app#dev')!
    for (const [outcome, second] of [
      [{}, false],
      [{ placement: { carried: true } }, true],
      [{ serverExit: 0 }, true],
    ] as const) {
      const plugin = vxHistory({
        memory: 1000,
        reservations: {
          'app#dev': { memory: 600 },
          'lib#a': { memory: 300 },
          'lib#b': { memory: 300 },
        },
      })!
      let done: (n: TaskNode, o: unknown) => void = () => {}
      await plugin.setup!({
        on: (e: string, h: never) => void (e === 'onTaskComplete' && (done = h)),
        warn: () => {},
        ci: false,
      } as never)
      done(g, { node: g, status: 'success', ...outcome })
      expect(
        plugin.admit!(graph.get('lib#b')!, { running: [graph.get('lib#a')!], concurrency: 4 }),
      ).toBe(second)
    }
  })

  it('larger than the budget, it still lets one task run at a time', () => {
    const p = packed(4000)
    expect(p.admit('app#e2e', [], budgets)).toBe(true)
    expect(p.admit('app#e2e2', ['app#e2e'], budgets)).toBe(false)
  })

  it("keeps it into the next run of `vx watch`, until the server's config changes", () => {
    const next = (g: Map<string, TaskNode>) => {
      const p = packed(600)
      p.begin()
      p.order([...g.values()], new Map())
      return p
    }
    expect(next(graph).admit('lib#b', ['lib#a'], budgets)).toBe(false)
    // Its own task, asked again, takes no second room.
    expect(next(graph).admit('app#dev', ['lib#a', 'lib#b'], budgets)).toBe(true)
    const p = next(graph)
    expect(p.admit('lib#a', ['app#dev'], budgets)).toBe(true)
    p.finished(graph.get('app#dev')!, false)
    expect(p.admit('lib#b', ['lib#a'], budgets)).toBe(true)
    const edited = new Map(graph)
    edited.set('app#dev', {
      ...graph.get('app#dev')!,
      config: { exec: { command: 'y', persistent: {} } },
    } as unknown as TaskNode)
    expect(next(edited).admit('lib#b', ['lib#a'], budgets)).toBe(true)
    edited.delete('app#dev')
    expect(next(edited).admit('lib#b', ['lib#a'], budgets)).toBe(true)
  })

  it('gives it back once nothing needs it, as core stops it then', () => {
    const p = packed(600)
    p.finished(graph.get('app#e2e')!, true)
    expect(p.admit('lib#b', ['lib#a'], budgets)).toBe(false)
    p.finished(graph.get('app#e2e2')!, false)
    expect(p.admit('lib#b', ['lib#a'], budgets)).toBe(true)
  })

  it('needed through a group and another server, it stays; asked for, it stays to the end', () => {
    const through = nodes({
      'app#dev': { server: true },
      'app#up': { group: true, deps: ['app#dev'] },
      'app#proxy': { server: true, deps: ['app#up'] },
      'app#e2e': { deps: ['app#proxy'] },
    })
    const p = packed(600, through)
    p.finished(through.get('app#up')!, true)
    p.finished(through.get('app#proxy')!, true)
    expect(p.admit('lib#b', ['lib#a'], budgets)).toBe(false)
    p.finished(through.get('app#e2e')!, true)
    expect(p.admit('lib#b', ['lib#a'], budgets)).toBe(true)

    const asked = nodes({
      'app#dev': { server: true, requested: true },
      'app#e2e': { deps: ['app#dev'] },
    })
    const q = packed(600, asked)
    q.finished(asked.get('app#e2e')!, true)
    expect(q.admit('lib#b', ['lib#a'], budgets)).toBe(false)
  })
})

/** Plays the graph on `workers` in the order of its chains; when the run ends, and each start. */
function play(
  graph: ReadonlyMap<string, TaskNode>,
  ms: Record<string, number>,
  memory: Record<string, number>,
  budgets: { cpus: number; memory: number },
  hold: boolean,
): { end: number; startOf: Map<string, number> } {
  const chains = criticalPath(
    [...graph.values()],
    new Map(Object.entries(ms).map(([id, p50DurationMs]) => [id, { p50DurationMs }])),
  )
  const reservations = mb(memory)
  const p = new Packing(reservations)
  p.order([...graph.values()], chains)
  p.begin()
  const queue = [...graph.values()].sort((a, b) => chains.get(b.id)! - chains.get(a.id)!)
  const running = new Map<string, number>()
  const done = new Set<string>()
  const startOf = new Map<string, number>()
  let at = 0
  while (done.size < graph.size) {
    for (const n of queue) {
      if (running.size >= budgets.cpus) break
      if (startOf.has(n.id) || !n.deps.every((d) => done.has(d))) continue
      const ids = [...running.keys()]
      if (!(hold ? p.admit(n.id, ids, budgets) : admits(n.id, ids, reservations, budgets))) continue
      running.set(n.id, at + ms[n.id]!)
      startOf.set(n.id, at)
    }
    at = Math.min(...running.values())
    for (const [id, end] of running)
      if (end === at) {
        running.delete(id)
        done.add(id)
        p.finished(graph.get(id)!, true)
      }
  }
  return { end: at, startOf }
}

describe('a refused task the end of the run waits on', () => {
  const small = Array.from({ length: 40 }, (_, i) => `t${i}#test`)
  const graph = nodes({
    'app#gen': {},
    'app#build': { deps: ['app#gen'] },
    'app#deploy': { deps: ['app#build'] },
    ...Object.fromEntries(small.map((id) => [id, {}])),
  })
  const ms = {
    'app#gen': 300,
    'app#build': 1500,
    'app#deploy': 3000,
    // Never two ending together: the room is always one small task's.
    ...Object.fromEntries(small.map((id, i) => [id, 350 + ((i * Math.SQRT2) % 1) * 100])),
  }
  const memory = {
    'app#build': 768,
    ...Object.fromEntries(small.map((id) => [id, 256])),
  }
  const budgets = { cpus: 4, memory: 1000 }

  it('gets its room before the small ones are all done', () => {
    const packed = play(graph, ms, memory, budgets, true)
    const greedy = play(graph, ms, memory, budgets, false)
    // Without the hold the build starts as the last small task ends, and the
    // deploy after it is the run's tail.
    expect(greedy.startOf.get('app#build')).toBeGreaterThan(
      Math.max(...small.map((id) => greedy.startOf.get(id)!)),
    )
    expect(greedy.end - packed.end).toBeGreaterThanOrEqual(1500)
  })

  it('CONTROL: while the rest outlasts its chain, the small ones go first', () => {
    // 400 small tasks: 53 s of them beside a 4.5 s chain.
    const many = Array.from({ length: 400 }, (_, i) => `t${i}#test`)
    const g = nodes({
      'app#build': {},
      ...Object.fromEntries(many.map((id) => [id, {}])),
    })
    const p = new Packing(mb({ 'app#build': 768, 't0#test': 256, 't1#test': 256, 't2#test': 256 }))
    p.order(
      [...g.values()],
      new Map([['app#build', 4500], ...many.map((id): [string, number] => [id, 400])]),
    )
    p.begin()
    expect(p.admit('app#build', ['t0#test'], budgets)).toBe(false)
    expect(p.admit('t1#test', ['t0#test'], budgets)).toBe(true)
  })
})
