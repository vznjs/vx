// Planner fuzz with exact history on the simulator: bun tests/findings-plan-fuzz.ts <from> <count>
// Rules held: the run ends by its longest chain plus one warm-up; no worker joins and runs nothing.
// NOISE=0.3: each task off its history by up to 30 %; JIT=0.5: joins off the learned warm-up by up to 50 %; MAXN: size max.
import { rng } from './families.js'
import { simulate, type SimTask } from './sim.js'
const W = 20_000
const env = (k: string, d: number) => Number(process.env[k] ?? d)
const NOISE = env('NOISE', 0),
  JIT = env('JIT', 0),
  MAXN = env('MAXN', 1000),
  PLATS = env('PLATS', 2),
  UNK = env('UNK', 0),
  LOSE = env('LOSE', 0)
export function graphOf(seed: number) {
  const r = rng(seed * 7919)
  const n = 1 + Math.floor(r() ** 2 * 60)
  const p = r() * 3
  const plats = r() < 0.5 ? 1 : PLATS
  const PL = ['linux-x64', 'darwin-arm64', 'linux-arm64']
  const frac = r() < 0.6
  const scale = [1_000, 10_000, 60_000][Math.floor(r() * 3)]!
  const cpus = [2, 4, 8]
  const sizes = Array.from({ length: plats }, (_, i) => i).flatMap((i) => {
    const c = cpus[Math.floor(r() * 3)]!
    const one = { name: `s${i}`, max: MAXN, cpu: c, memory: c * 4e9, platform: PL[i]! }
    return r() < 0.3
      ? [one, { name: `b${i}`, max: MAXN, cpu: c * 2, memory: c * 8e9, platform: PL[i]! }]
      : [one]
  })
  const graph: SimTask[] = Array.from({ length: n }, (_, i) => {
    const ms = Math.round(scale * (0.1 + r() * (r() < 0.1 ? 10 : 2)))
    const platform = PL[Math.floor(r() * plats)]!
    const cap = Math.min(...sizes.filter((s) => s.platform === platform).map((s) => s.cpu))
    const cores = frac ? Math.round((0.1 + r() * 1.9) * 100) / 100 : 1 + Math.floor(r() * cap)
    const deps = Array.from({ length: i }, (_, j) => j)
      .filter(() => r() < p / (i + 1))
      .map((j) => `t${j}`)
    const took = Math.max(1, Math.round(ms * (1 + NOISE * (2 * r() - 1))))
    return {
      id: `t${i}`,
      deps,
      exec: true,
      cache: true,
      platform,
      ran: { ms: took, cores: Math.min(cores, cap), memory: 1e8 },
      ...(r() < UNK
        ? { known: null }
        : NOISE > 0
          ? { known: { ms, cores: Math.min(cores, cap), memory: 1e8 } }
          : {}),
    } as SimTask
  })
  const j = rng(seed * 31)
  const warm = new Map<number, number>()
  const warmUpMs = (n: number) => {
    if (!warm.has(n)) warm.set(n, Math.round(W * (1 + JIT * (2 * j() - 1))))
    return warm.get(n)!
  }
  return { graph, sizes, warmUpMs, j }
}
export function chainOf(graph: readonly SimTask[]): number {
  const end = new Map<string, number>()
  for (const t of graph) end.set(t.id, Math.max(0, ...t.deps.map((d) => end.get(d)!)) + t.ran!.ms)
  return Math.max(...end.values())
}
if (import.meta.main) {
  const from = Number(process.argv[2]),
    count = Number(process.argv[3])
  let late = 0,
    empty = 0,
    threw = 0,
    worst = 0
  for (let seed = from; seed < from + count; seed++) {
    const { graph, sizes, warmUpMs, j } = graphOf(seed)
    try {
      const x = simulate(graph, {
        sizes,
        warmUpMs,
        home: 'linux-x64',
        likely: new Set(graph.map((t) => t.id)),
        ...(LOSE > 0 ? { lostAfterMs: () => (j() < LOSE ? j() * 60_000 : undefined) } : {}),
      })
      const chain = chainOf(graph)
      const max = Math.max(W, ...x.workers.map((w) => (w.joinedAt ?? 0) - w.spawnedAt))
      const over = x.endMs - chain - max
      const none = x.workers.filter((w) => w.joinedAt !== undefined && w.ran.length === 0)
      const floor = graph.reduce((a, t) => a + t.ran!.ms * t.ran!.cores, 0)
      const tag = `seed ${seed} n=${graph.length} sizes=${sizes.map((s) => `${s.name}:${s.cpu}`)} chain=${(chain / 1e3).toFixed(1)} end=${(x.endMs / 1e3).toFixed(1)} workers=${x.workers.length} held/work=${(x.heldMs / floor).toFixed(2)}`
      if (over > 1) {
        late++
        worst = Math.max(worst, over)
        console.log(`LATE ${(over / 1e3).toFixed(2)}s ${tag}`)
      }
      if (none.length > 0) {
        empty++
        console.log(`EMPTY ${none.map((w) => w.id)} ${tag}`)
      }
    } catch (e) {
      threw++
      console.log(`THREW seed ${seed} n=${graph.length} ${(e as Error).message.slice(0, 200)}`)
    }
  }
  console.log(
    `seeds ${count}: late ${late} (worst ${(worst / 1e3).toFixed(1)}s) empty ${empty} threw ${threw}`,
  )
}
