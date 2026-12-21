// Failing planner cases of org/hardening-findings/distributed.md (D4, D5):
// exact history, exact 20 s starts, no cap on workers.
import { expect, it } from 'bun:test'
import { simulate, type SimTask } from './sim.js'

const W = 20_000
const LINUX = 'linux-x64'
const MAC = 'darwin-arm64'
const task = (id: string, ms: number, cores: number, deps: string[] = [], platform = LINUX) =>
  ({
    id,
    deps,
    exec: true,
    cache: true,
    platform,
    ran: { ms, cores, memory: 1e8 },
  }) as SimTask
const size = (name: string, platform: string) => ({ name, cpu: 2, max: 9, memory: 64e9, platform })
const play = (graph: SimTask[]) => {
  const r = simulate(graph, {
    sizes: [size('small', LINUX), size('mac', MAC)],
    warmUpMs: () => W,
    home: LINUX,
    likely: new Set(graph.map((t) => t.id)),
  })
  return {
    endMs: r.endMs,
    ranNothing: r.workers
      .filter((w) => w.joinedAt !== undefined && w.ran.length === 0)
      .map((w) => w.id),
  }
}

it('D4: a Mac worker is asked in time for a task after a long Linux one, short tasks beside it', () => {
  const graph = [
    task('lin', 600_000, 1),
    task('mac', 1_000, 1, ['lin'], MAC),
    task('f1', 10_000, 1.5),
    task('f2', 1_000, 1),
    task('f3', 30_000, 0.5),
  ]
  expect(play(graph).endMs).toBeLessThanOrEqual(601_000 + W + 1)
})

it('D5: a 10 s task with slack does not hold the cores the longest chain needs next', () => {
  const graph = [
    task('a', 1_000, 0.5),
    task('long', 100_000, 1, ['a']),
    task('filler', 10_000, 1.5),
  ]
  const r = play(graph)
  expect(r.ranNothing).toEqual([])
  expect(r.endMs).toBeLessThanOrEqual(101_000 + W + 1)
})
