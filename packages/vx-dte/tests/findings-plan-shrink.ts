// Shrinks a findings-plan-fuzz.ts seed: bun tests/findings-plan-shrink.ts <seed> late|empty
import { simulate, type SimTask } from './sim.js'
import { chainOf, graphOf } from './findings-plan-fuzz.js'
const seed = Number(process.argv[2]),
  what = process.argv[3]!
const W = 20_000
let { graph, sizes } = graphOf(seed)
const play = (g: SimTask[], z = sizes) =>
  simulate(g, {
    sizes: z,
    warmUpMs: () => W,
    home: 'linux-x64',
    likely: new Set(g.map((t) => t.id)),
  })
const bad = (g: SimTask[], z = sizes): boolean => {
  if (g.length === 0) return false
  try {
    const x = play(g, z)
    if (what === 'late') return x.endMs - chainOf(g) - W > Number(process.env.OVER ?? 5_000)
    return x.workers.some((w) => w.joinedAt !== undefined && w.ran.length === 0)
  } catch {
    return false
  }
}
if (!bad(graph)) {
  console.log('not bad')
  process.exit(1)
}
for (let moved = true; moved;) {
  moved = false
  const take = (g: SimTask[]) => {
    if (bad(g)) {
      graph = g
      moved = true
      return true
    }
    return false
  }
  for (const t of [...graph])
    take(
      graph
        .filter((x) => x !== graph.find((y) => y.id === t.id))
        .map((x) => ({ ...x, deps: x.deps.filter((d) => d !== t.id) })),
    )
  for (const t of graph.map((x) => x.id))
    for (const d of graph.find((x) => x.id === t)!.deps)
      take(graph.map((x) => (x.id === t ? { ...x, deps: x.deps.filter((y) => y !== d) } : x)))
  for (const id of graph.map((x) => x.id)) {
    const set = (ran: object) =>
      graph.map((x) => (x.id === id ? { ...x, ran: { ...x.ran!, ...ran } } : x))
    const t = graph.find((x) => x.id === id)!.ran!
    if (t.cores !== 1) take(set({ cores: 1 }))
    for (const ms of [1_000, 10_000, 30_000, 60_000, 100_000])
      if (ms < graph.find((x) => x.id === id)!.ran!.ms) {
        if (take(set({ ms }))) break
      }
  }
  for (const s of [...sizes])
    if (
      sizes.length > 1 &&
      bad(
        graph,
        sizes.filter((x) => x !== s),
      )
    ) {
      sizes = sizes.filter((x) => x !== s)
      moved = true
    }
}
const x = play(graph)
console.log(
  `seed ${seed} ${what}: sizes ${JSON.stringify(sizes.map((s) => [s.name, s.cpu, s.platform]))}; chain ${chainOf(graph)} end ${x.endMs} bound ${chainOf(graph) + W}`,
)
for (const t of graph)
  console.log(
    `  ${t.id} ${t.platform} ms=${t.ran!.ms} cores=${t.ran!.cores} deps=${t.deps} start=${x.startedAt.get(t.id)} end=${x.endedAt.get(t.id)}`,
  )
for (const w of x.workers)
  console.log(
    `  ${w.id} asked ${w.spawnedAt} joined ${w.joinedAt} left ${w.leftAt ?? w.cancelledAt} ran ${w.ran}`,
  )
