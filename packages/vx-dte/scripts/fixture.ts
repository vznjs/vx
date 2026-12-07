#!/usr/bin/env bun
// A sim fixture from a real run: the graph `vx run --dry --format json` printed for
// the run's tasks, and how each task that ran took from the run's
// `--profile` (its ms, cores as cpu over wall, peak RSS, and the platform
// of the worker it ran on). What tests/sim.test.ts plays.
//
//   bun packages/vx-dte/scripts/fixture.ts dry.json profile.json "main <sha>, <date>" > fixture.json
//
// And a shared run graph (`profile.jsonl`, no names) checked and kept as a
// fixture in tests/fixtures/graphs/, which tests/graph-fixture.test.ts plays:
//
//   bun packages/vx-dte/scripts/fixture.ts graph profile.jsonl
//
// Each kept graph's score on main's planner is in graphs/baseline.json; a
// planner that scores worse on any graph fails the test, one that scores
// better writes it again (VX_UPDATE_BASELINE=1).

import { readFileSync } from 'node:fs'

interface DryTask {
  id: string
  cacheStatus: string
  deps: string[]
}
interface TraceEvent {
  ph: string
  name: string
  pid: number
  tid?: number
  ts?: number
  dur?: number
  args?: { name?: string; cpuMs?: number; peakRssBytes?: number; input?: string }
}

interface PlanInput {
  tasks: { id: string; ms?: number; afterMs?: number; cores: number; memory: number }[]
  warmUps?: Record<string, number>
  spreads?: Record<string, number>
  paces?: Record<string, number>
  paceSpreads?: Record<string, number>
}

/** `hosted.small#3` -> `small`: the size as `.vx/workspace.ts` names it. */
const sizeOf = (worker: string): string => worker.split('#')[0]!.split('.').at(-1)!

/**
 * A worker's platform by its size's name, as .vx/workspace.ts declares
 * them. A profile names a worker by its adapter group too (`hosted.mac#2`):
 * read whole, no Mac task got its platform, and the sims of three planner
 * changes ran the Mac's shards on Linux workers (2026-11-18).
 */
const PLATFORMS: Record<string, string> = {
  small: 'linux-x64',
  arm: 'linux-arm64',
  mac: 'darwin-arm64',
}

export function fixture(dry: { tasks: DryTask[] }, trace: TraceEvent[], note: string) {
  const machine = new Map<number, string>()
  for (const e of trace)
    if (e.ph === 'M' && e.name === 'process_name' && e.args?.name !== undefined)
      machine.set(e.pid, e.args.name)
  // A task's command inside it on its worker's lane: the task's span past
  // it is the check and save, its cores free. Played whole, the sim held
  // each task's cores 0.73 s past its command, where main d36eed9's
  // workers ran 4 commands at once on 4 cores (2026-11-18).
  const commands = new Map<string, TraceEvent[]>()
  for (const e of trace)
    if (e.ph === 'X' && e.name === 'command')
      (
        commands.get(`${e.pid}:${e.tid}`) ??
        commands.set(`${e.pid}:${e.tid}`, []).get(`${e.pid}:${e.tid}`)!
      ).push(e)
  const commandOf = (e: TraceEvent): TraceEvent | undefined =>
    commands
      .get(`${e.pid}:${e.tid}`)
      ?.find((c) => c.ts! >= e.ts! && c.ts! + c.dur! <= e.ts! + e.dur! + 1)
  const ran: Record<string, [number, number, number] | [number, number, number, number]> = {}
  const platform = new Map<string, string>()
  for (const e of trace) {
    if (e.ph !== 'X' || e.args?.cpuMs === undefined || !(e.dur! > 0)) continue
    const command = commandOf(e)
    // The run's own lane spans a task from its queueing: a worker's says how it ran.
    if (command === undefined && e.name in ran) continue
    const ms = Math.max(1, Math.round((command ?? e).dur! / 1000))
    const after = Math.round(e.dur! / 1000) - ms
    ran[e.name] = [
      ms,
      Math.round((e.args.cpuMs / ms) * 100) / 100,
      Math.round((e.args.peakRssBytes ?? 0) / 1e6),
      ...(command !== undefined && after > 0 ? [after] : []),
    ] as [number, number, number] | [number, number, number, number]
    const p = PLATFORMS[sizeOf(machine.get(e.pid) ?? '')]
    if (p !== undefined && p !== 'linux-x64') platform.set(e.name, p)
  }
  // What the run's first plan knew: history's time, cores and memory of
  // each task, and each size's warm-up and join spread an earlier run
  // learned. Played without the spreads, the sim asked 11 workers where
  // main d36eed9 asked 13, and ended its Linux lane 159-178 s for the
  // run's 147-153 (2026-11-18).
  const first = trace.find((e) => e.ph === 'i' && e.name === 'plan' && e.args?.input !== undefined)
  const input: PlanInput | undefined =
    first === undefined ? undefined : JSON.parse(first.args!.input!)
  type Known = [ms: number, cores: number, mb: number, afterMs?: number]
  const known: Record<string, Known | null> = {}
  for (const t of input?.tasks ?? [])
    if (t.id in ran) {
      const k: Known = [t.ms ?? 0, t.cores, Math.round(t.memory / 1e6)]
      if (t.afterMs !== undefined) k.push(t.afterMs)
      known[t.id] = t.ms === undefined ? null : k
    }
  const bySize = (r: Record<string, number> = {}) =>
    Object.fromEntries(Object.entries(r).map(([k, v]) => [sizeOf(k), v]))
  // Each worker's warm-up, by size in the order they were numbered.
  const joins: Record<string, number[]> = {}
  for (const e of trace)
    if (e.ph === 'X' && e.name === 'warm-up') {
      const w = machine.get(e.pid) ?? ''
      ;(joins[sizeOf(w)] ??= [])[Number(w.split('#')[1]) - 1] = Math.round(e.dur! / 1000)
    }
  return {
    _: `${note}: the CI graph (cache: false for an uncached task), and the tasks that ran with how long each's command ran, its cores (cpu over wall), peak RSS in MB and the ms its worker took after the command; every other task hit. known: what the first plan's history said of each (ms, cores, MB; null: unmeasured); warmUps, spreads, paces, paceSpreads: what it had learned of each size; joins: each worker's warm-up (ms) by size`,
    nodes: dry.tasks.map((t) => ({
      id: t.id,
      deps: t.deps,
      exec: t.cacheStatus !== 'group',
      cache: t.cacheStatus !== 'no-cache',
      ...(platform.has(t.id) ? { platform: platform.get(t.id) } : {}),
    })),
    ran,
    ...(input === undefined
      ? {}
      : {
          known,
          warmUps: bySize(input.warmUps),
          spreads: bySize(input.spreads),
          ...(input.paces === undefined ? {} : { paces: bySize(input.paces) }),
          ...(input.paceSpreads === undefined ? {} : { paceSpreads: bySize(input.paceSpreads) }),
          joins,
        }),
  }
}

/** One task's line of a run graph (`profile.jsonl`, docs/cli.md "The run's graph"). */
type GraphTask = [
  realMs: number | null,
  histMs: number | null,
  spreadMs: number | null,
  histCores: number | null,
  realCores: number | null,
  histPeakMb: number | null,
  realPeakMb: number | null,
  histHit: number | null,
  realHit: number | null,
  deps: number[],
  platform: number | null,
  worker: number | null,
  startMs: number | null,
  endMs: number | null,
  restoreMs: number | null,
  saveMs: number | null,
  histServersMs: number | null,
  realServersMs: number | null,
]

type GraphSize = [
  cores: number,
  memMb: number,
  max: number | null,
  platform: number,
  startupHistMs: number | null,
  startupRealMs: number | null,
  joinSpreadMs: number | null,
  pace: number | null,
  paceSpread: number | null,
]

/** A run graph read whole: its header, sizes, workers and tasks. */
export interface Graph {
  readonly max: number | null
  readonly sizes: readonly GraphSize[]
  readonly workers: readonly [
    size: number | null,
    askedMs: number | null,
    joinedMs: number | null,
    lostMs: number | null,
  ][]
  readonly tasks: readonly GraphTask[]
}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0
const numOrNull = (v: unknown): boolean => v === null || isNum(v)
const indexOrNull = (v: unknown, of: number): boolean =>
  v === null || (Number.isInteger(v) && (v as number) >= 0 && (v as number) < of)

/**
 * A shared `profile.jsonl`, checked line by line: a file anyone attached to
 * an issue is data, so a bad line is refused naming it, never played.
 */
export function parseGraph(text: string): Graph {
  const lines = text.split('\n').filter((l) => l.trim() !== '')
  const bad = (n: number, why: string): never => {
    throw new Error(`line ${n + 1}: ${why}`)
  }
  const rows = lines.map((l, n): unknown[] => {
    let v: unknown
    try {
      v = JSON.parse(l)
    } catch {
      return bad(n, 'not JSON')
    }
    return Array.isArray(v) ? v : bad(n, 'not an array')
  })
  const head = rows[0]
  if (head === undefined || head[0] !== 2 || head.length !== 2 || !numOrNull(head[1]))
    bad(0, 'not a version 2 header [2, maxWorkers]')
  const sizes: GraphSize[] = []
  const workers: Graph['workers'][number][] = []
  const tasks: GraphTask[] = []
  let platforms = 0
  for (const [n, r] of rows.entries()) {
    if (n === 0) continue
    if (r[0] === 's') {
      if (tasks.length + workers.length > 0) bad(n, 'a size after a worker or task')
      if (
        r.length !== 10 ||
        !isNum(r[1]) ||
        !isNum(r[2]) ||
        !(r[3] === null || Number.isInteger(r[3])) ||
        !numOrNull(r[3]) ||
        // platforms are numbered in the order sizes first name them
        !(Number.isInteger(r[4]) && (r[4] as number) >= 0 && (r[4] as number) <= platforms) ||
        !r.slice(5).every(numOrNull)
      )
        bad(
          n,
          'not ["s", cores, memMb, max, platform, startupHistMs, startupRealMs, joinSpreadMs, pace, paceSpread]',
        )
      platforms = Math.max(platforms, (r[4] as number) + 1)
      sizes.push(r.slice(1) as GraphSize)
    } else if (r[0] === 'w') {
      if (tasks.length > 0) bad(n, 'a worker after a task')
      if (
        r.length !== 5 ||
        !indexOrNull(r[1], sizes.length) ||
        !numOrNull(r[2]) ||
        !numOrNull(r[3]) ||
        !numOrNull(r[4])
      )
        bad(n, 'not ["w", size, askedMs, joinedMs, lostMs]')
      workers.push(r.slice(1) as Graph['workers'][number])
    } else {
      const deps = r[9]
      if (
        r.length !== 18 ||
        !r.slice(0, 9).every(numOrNull) ||
        !Array.isArray(deps) ||
        !deps.every((d) => Number.isInteger(d) && d >= 0 && d < tasks.length) ||
        !indexOrNull(r[10], platforms) ||
        !indexOrNull(r[11], workers.length) ||
        !r.slice(12).every(numOrNull)
      )
        bad(
          n,
          'not a task [realMs, histMs, spreadMs, histCores, realCores, histPeakMb, realPeakMb, histHit, realHit, [earlier rows], ' +
            'platform, worker, startMs, endMs, restoreMs, saveMs, histServersMs, realServersMs]',
        )
      tasks.push(r as GraphTask)
    }
  }
  if (sizes.length === 0) bad(0, 'no worker size')
  return { max: head![1] as number | null, sizes, workers, tasks }
}

/** The graph's content address: two shares of one run are one fixture. */
export function graphId(g: Graph): string {
  return new Bun.CryptoHasher('sha256').update(JSON.stringify(g)).digest('hex').slice(0, 12)
}

/** Its shape, for a fixture's name: tasks, longest chain, widest level. */
export function graphShape(g: Graph): { tasks: number; depth: number; width: number } {
  const level: number[] = []
  for (const t of g.tasks) level.push(t[9].reduce((m, d) => Math.max(m, level[d]! + 1), 0))
  const per = new Map<number, number>()
  for (const l of level) per.set(l, (per.get(l) ?? 0) + 1)
  return {
    tasks: g.tasks.length,
    depth: level.length === 0 ? 0 : Math.max(...level) + 1,
    width: Math.max(0, ...per.values()),
  }
}

/**
 * The sim's input from a run graph (`tests/sim.ts` `simulate(tasks, options)`):
 * each task `t<row>` on platform `p<n>`, a hit with no `ran`, `known` what
 * history said (null: nothing; left out when it said how the task ran). Sizes
 * `s<i>` with their own max (none: the run's); a size's k-th worker joins
 * after the k-th real warm-up of its workers that joined, in the order asked,
 * and is lost as long after its join as that one was. A task's `afterMs`,
 * its cores free past its command: its servers' start and its save as it
 * ran; as history knew it, its servers' start only (the planner's `known`).
 */
export function graphFixture(g: Graph) {
  const MB = 1e6
  const tasks = g.tasks.map((t, i) => {
    const [realMs, histMs, , histCores, realCores, histPeakMb, realPeakMb, histHit, realHit, deps] =
      t
    const [platform, , , , , saveMs, histServersMs, realServersMs] = t.slice(10) as (
      | number
      | null
    )[]
    const realAfter = (saveMs ?? 0) + (realServersMs ?? 0)
    const ran =
      realMs === null || realHit === 1
        ? undefined
        : {
            ms: realMs,
            cores: realCores ?? histCores ?? 1,
            memory: (realPeakMb ?? histPeakMb ?? 0) * MB,
            ...(realAfter > 0 ? { afterMs: realAfter } : {}),
          }
    const known =
      histMs === null
        ? null
        : {
            ms: histMs,
            ...(histCores === null ? {} : { cores: histCores }),
            memory: (histPeakMb ?? 0) * MB,
            ...(histServersMs === null ? {} : { afterMs: histServersMs }),
          }
    const same =
      ran !== undefined &&
      known !== null &&
      known.ms === ran.ms &&
      known.cores === ran.cores &&
      known.memory === ran.memory &&
      known.afterMs === ran.afterMs
    return {
      id: `t${i}`,
      deps: deps.map((d) => `t${d}`),
      exec: true,
      cache: realHit !== null || histHit !== null,
      ...(platform === null ? {} : { platform: `p${platform}` }),
      ...(ran === undefined ? {} : { ran }),
      ...(same ? {} : { known }),
    }
  })
  const sizes = g.sizes.map(([cores, memMb, max, platform], i) => ({
    name: `s${i}`,
    max: max ?? g.max ?? Infinity,
    cpu: cores,
    memory: memMb * MB,
    platform: `p${platform}`,
  }))
  // Each size's real warm-ups and losses, in the order its workers were asked.
  const startups = new Map<string, number[]>()
  const lost = new Map<string, number>()
  for (const [size, asked, joined, gone] of [...g.workers].sort(
    (a, b) => (a[1] ?? Infinity) - (b[1] ?? Infinity),
  ))
    if (size !== null && asked !== null && joined !== null) {
      const of = startups.get(`s${size}`) ?? startups.set(`s${size}`, []).get(`s${size}`)!
      of.push(joined - asked)
      if (gone !== null) lost.set(`s${size}#${of.length}`, gone - joined)
    }
  const bySize = (at: 4 | 6 | 7 | 8): Map<string, number> => {
    const out = new Map<string, number>()
    for (const [i, s] of g.sizes.entries()) if (s[at] !== null) out.set(`s${i}`, s[at])
    return out
  }
  const fallback = (size: string): number => {
    const s = g.sizes[Number(size.slice(1))]
    return s?.[5] ?? s?.[4] ?? 20_000
  }
  return {
    tasks,
    options: {
      sizes,
      warmUpsMs: bySize(4),
      spreadsMs: bySize(6),
      paces: bySize(7),
      paceSpreads: bySize(8),
      warmUpMs: (_n: number, size: string, k: number): number =>
        startups.get(size)?.[k - 1] ?? fallback(size),
      lostAfterMs: (worker: string): number | undefined => lost.get(worker),
    },
  }
}

/** Where shared run graphs live, one file each, named by shape and content. */
export const GRAPHS_DIR = new URL('../tests/fixtures/graphs/', import.meta.url).pathname

if (import.meta.main && process.argv[2] === 'graph') {
  // bun packages/vx-dte/scripts/fixture.ts graph a.jsonl [b.jsonl ...]: check
  // each shared graph and keep it once, under its shape and content address.
  const { mkdirSync, existsSync, writeFileSync } = await import('node:fs')
  mkdirSync(GRAPHS_DIR, { recursive: true })
  for (const file of process.argv.slice(3)) {
    const text = readFileSync(file, 'utf8')
    let g: Graph
    try {
      g = parseGraph(text)
    } catch (e) {
      console.error(`${file}: refused, ${(e as Error).message}`)
      process.exitCode = 1
      continue
    }
    const { tasks, depth, width } = graphShape(g)
    const name = `${tasks}t-${depth}d-${width}w-${graphId(g)}.jsonl`
    const to = GRAPHS_DIR + name
    if (existsSync(to)) console.log(`${file}: already kept as ${name}`)
    else {
      writeFileSync(to, text.endsWith('\n') ? text : `${text}\n`)
      console.log(`${file}: kept as ${name}`)
    }
  }
} else if (import.meta.main) {
  const [dry, profile, note = 'a run'] = process.argv.slice(2)
  if (dry === undefined || profile === undefined) {
    console.error('usage: fixture.ts dry.json profile.json [note]')
    process.exit(2)
  }
  const p = JSON.parse(readFileSync(profile, 'utf8'))
  const trace: TraceEvent[] = Array.isArray(p) ? p : p.traceEvents
  console.log(JSON.stringify(fixture(JSON.parse(readFileSync(dry, 'utf8')), trace, note), null, 2))
}
