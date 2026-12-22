// `--profile[=<path>]`: Chrome-trace JSON of the run. Each task is a single
// complete event (`ph: 'X'`) with ts / dur in microseconds derived from the
// hrtime spans the runner already captures. Default path: profile.json
// (cwd-relative).

import path from 'node:path'
import { machineMemoryBytes, machineParallelism } from '../util/index.js'
import type { DistributionGraph } from '../exec/index.js'
import { deriveCacheSource, type TaskOutcome } from '../graph/index.js'

export interface ProfileArgs {
  target: string
  cwd: string
  outcomes: readonly TaskOutcome[]
  /** `process.hrtime.bigint()` at the run's start: a task's span is taken from it. */
  runStartNs: bigint
  /** Each executor's own events (`TaskExecutor.profile`), `ts` on `performance.now()`. */
  executors?: readonly (readonly Record<string, unknown>[])[]
  /** The run's own events beside its tasks (the cache probe), `ts` on `performance.now()`. */
  spans?: readonly Record<string, unknown>[]
}

// ns → us; bigint arithmetic to avoid precision loss before converting to
// a JSON-safe number.
function spanUs(o: TaskOutcome): { startUs: number; durUs: number } {
  const { startNs, endNs } = o.timing!
  return {
    startUs: Number(startNs! / 1000n),
    durUs: Number((endNs! - startNs!) / 1000n),
  }
}

/**
 * Each task's `tid`: its project's lane, or the project's next lane when it
 * overlaps a task already there. Slices on one thread must nest, and two
 * tasks of one project running side by side do not: Perfetto drops one.
 */
function lanes(timed: readonly TaskOutcome[]): Map<TaskOutcome, number> {
  const ends = new Map<string, { tid: number; endUs: number }[]>()
  const tidOf = new Map<TaskOutcome, number>()
  let tids = 0
  const byStart = timed.map((o) => ({ o, ...spanUs(o) })).sort((a, b) => a.startUs - b.startUs)
  for (const { o, startUs, durUs } of byStart) {
    let own = ends.get(o.node.projectName)
    if (own === undefined) ends.set(o.node.projectName, (own = []))
    let lane = own.find((l) => l.endUs <= startUs)
    if (lane === undefined) own.push((lane = { tid: ++tids, endUs: 0 }))
    lane.endUs = startUs + durUs
    tidOf.set(o, lane.tid)
  }
  return tidOf
}

/**
 * Chrome trace JSON. Spec:
 *   https://docs.google.com/document/d/1CvAClvFfyA5R-PhYUmn5OOQtYMH4h6I0nSsKchNAySU
 *
 * One complete event (`ph: 'X'`) per task with `ts` and `dur` in
 * microseconds (Chrome's unit; we have ns from hrtime, divide by 1000).
 * Each project gets its own `tid`, and one more for each task it runs
 * beside another, so concurrent tasks render on distinct rows.
 */
export async function writeRunProfile(args: ProfileArgs): Promise<string> {
  const outPath = path.resolve(args.cwd, args.target)
  const timed = args.outcomes.filter(
    (o) => o.timing?.startNs !== undefined && o.timing?.endNs !== undefined,
  )
  const tidOf = lanes(timed)
  const traceEvents = timed.map((o) => {
    const tid = tidOf.get(o)!
    const { startUs, durUs } = spanUs(o)
    return {
      name: o.node.id,
      cat: o.status,
      ph: 'X',
      ts: startUs,
      dur: durUs,
      pid: 1,
      tid,
      args: {
        exitCode: o.exitCode,
        hash: o.hash ?? null,
        ...(o.usage?.cpuMs !== undefined ? { cpuMs: o.usage?.cpuMs } : {}),
        ...(o.usage?.peakRssBytes !== undefined ? { peakRssBytes: o.usage?.peakRssBytes } : {}),
        // A remote hit's download and ingest: the rest of its span is vx's.
        ...(o.timing?.fetchMs !== undefined ? { fetchMs: o.timing?.fetchMs } : {}),
      },
    }
  })
  // An executor's processes follow the run's own, each executor's after
  // the last; its times move onto the tasks' clock, the run's start on
  // hrtime. Without the start, a DTE mark sat ~the run's setup late.
  const shiftUs =
    Number((process.hrtime.bigint() - args.runStartNs) / 1000n) - performance.now() * 1000
  let next = 2
  const theirs: Record<string, unknown>[] = []
  for (const events of args.executors ?? []) {
    let top = 0
    for (const e of events) {
      const pid = typeof e['pid'] === 'number' ? e['pid'] : 1
      top = Math.max(top, pid)
      theirs.push({
        ...e,
        pid: next - 1 + pid,
        ...(typeof e['ts'] === 'number' ? { ts: Math.round(e['ts'] + shiftUs) } : {}),
      })
    }
    next += top
  }
  const own = (args.spans ?? []).map((e) => ({
    ...e,
    ...(typeof e['ts'] === 'number' ? { ts: Math.round(e['ts'] + shiftUs) } : {}),
  }))
  const named =
    theirs.length === 0
      ? []
      : [{ ph: 'M', name: 'process_name', pid: 1, tid: 0, args: { name: 'run' } }]
  await Bun.write(
    outPath,
    JSON.stringify({ traceEvents: [...named, ...traceEvents, ...own, ...theirs] }, null, 2),
  )
  return outPath
}

/** What history knew of a task before the run (`LocalHistory`), for its row in the graph. */
export interface GraphHistory {
  readonly ms?: number | undefined
  readonly slowMs?: number | undefined
  readonly cores?: number | undefined
  readonly peakBytes?: number | undefined
  readonly hitRate?: number | undefined
}

export interface RunGraphArgs {
  /** The profile's path: the graph is written beside it, its base name with `.jsonl`. */
  target: string
  cwd: string
  outcomes: readonly TaskOutcome[]
  history: ReadonlyMap<string, GraphHistory>
  /** The machines on offer and used, times in ms from the run's start. */
  machines: RunMachines
  /** The shuffle's source of randomness (tests pin it). */
  random?: () => number
}

/** The machines of a run, as `Distribution.graph` reports them, its times moved to the run's start. */
export interface RunMachines {
  readonly max: number | null
  readonly sizes: DistributionGraph['sizes']
  readonly workers: readonly {
    readonly size: number | null
    readonly askedMs: number | null
    readonly joinedMs: number | null
    readonly lostMs: number | null
  }[]
  readonly tasks: DistributionGraph['tasks']
  /** No executor's record: every task is this machine's, worker 0, unless an executor says it ran elsewhere. */
  readonly local: boolean
}

/** `profile.json` -> `profile.jsonl`; a path with no `.json` gets `.jsonl` added. */
export function graphPath(profile: string): string {
  return profile.endsWith('.json') ? `${profile}l` : `${profile}.jsonl`
}

const GRAPH_VERSION = 2
const MB = 1e6

/**
 * The run's graph with no name in it, one JSON array per line (docs/cli.md
 * "The run's graph"): the header `[version, maxWorkers]`, each worker size
 * on offer (`"s"`), each worker used (`"w"`), then each task. Tasks are rows
 * in a shuffled topological order, so no row's place names a task; deps are
 * earlier rows. A group or a no-op is no row: its dependants depend on what
 * it depends on. Platforms are numbers, in the order sizes first name them.
 * `null` is unknown.
 */
export function runGraphLines(args: Omit<RunGraphArgs, 'target' | 'cwd'>): unknown[][] {
  const random = args.random ?? Math.random
  const byId = new Map(args.outcomes.map((o) => [o.node.id, o]))
  // Each task's deps past groups and no-ops.
  const through = new Map<string, Set<string>>()
  const depsOf = (id: string): Set<string> => {
    const had = through.get(id)
    if (had !== undefined) return had
    const out = new Set<string>()
    through.set(id, out)
    for (const d of byId.get(id)?.node.deps ?? []) {
      const dep = byId.get(d)
      if (dep === undefined) continue
      if (dep.node.config.exec !== undefined) out.add(d)
      else for (const x of depsOf(d)) out.add(x)
    }
    return out
  }
  const tasks = args.outcomes.filter((o) => o.node.config.exec !== undefined)
  const waiting = new Map(tasks.map((o) => [o.node.id, depsOf(o.node.id).size]))
  const dependants = new Map<string, string[]>()
  for (const o of tasks)
    for (const d of depsOf(o.node.id))
      (dependants.get(d) ?? dependants.set(d, []).get(d)!).push(o.node.id)
  const ready = tasks.filter((o) => waiting.get(o.node.id) === 0).map((o) => o.node.id)
  const row = new Map<string, number>()
  const order: string[] = []
  while (ready.length > 0) {
    const i = Math.floor(random() * ready.length)
    const id = ready[i]!
    ready[i] = ready[ready.length - 1]!
    ready.pop()
    row.set(id, order.length)
    order.push(id)
    for (const next of dependants.get(id) ?? []) {
      const left = waiting.get(next)! - 1
      waiting.set(next, left)
      if (left === 0) ready.push(next)
    }
  }
  const m = args.machines
  const platforms = [...new Set(m.sizes.map((s) => s.platform))]
  const platformOf = (p: string | undefined): number | null => {
    const i = p === undefined ? -1 : platforms.indexOf(p)
    return i === -1 ? null : i
  }
  const lines: unknown[][] = [[GRAPH_VERSION, m.max]]
  for (const s of m.sizes)
    lines.push([
      's',
      s.cores,
      s.memoryBytes / MB,
      s.max,
      platformOf(s.platform),
      s.startupHistMs,
      s.startupRealMs,
      s.joinSpreadMs,
      s.pace,
      s.paceSpread,
    ])
  for (const w of m.workers) lines.push(['w', w.size, w.askedMs, w.joinedMs, w.lostMs])
  const ms = (ns: bigint | undefined): number | null => (ns === undefined ? null : Number(ns) / 1e6)
  for (const id of order) {
    const o = byId.get(id)!
    const h = args.history.get(id)
    const t = m.tasks[id]
    // A stopped task's time is to its stop, not its end: unknown.
    const ran = o.status !== 'skipped' && o.status !== 'aborted'
    const cpu = ran ? o.usage?.cpuMs : undefined
    const peak = ran ? o.usage?.peakRssBytes : undefined
    const source = deriveCacheSource(o.status)
    // An executor with no graph (remote execution) that ran it elsewhere: unknown.
    const here = m.local && o.placement?.where === undefined
    lines.push([
      ran ? o.durationMs : null,
      h?.ms ?? null,
      h?.ms !== undefined && h.slowMs !== undefined ? h.slowMs - h.ms : null,
      h?.cores ?? null,
      cpu !== undefined && o.durationMs > 0 ? cpu / o.durationMs : null,
      h?.peakBytes === undefined ? null : h.peakBytes / MB,
      peak === undefined ? null : peak / MB,
      h?.hitRate ?? null,
      o.node.config.cache !== true || source === 'none' ? null : source === 'miss' ? 0 : 1,
      [...depsOf(id)].map((d) => row.get(d)!).sort((a, b) => a - b),
      t === undefined ? (here ? 0 : null) : platformOf(t.platform),
      t?.worker ?? (here && source === 'miss' ? 0 : null),
      ms(o.timing?.startNs),
      ms(o.timing?.endNs),
      t?.restoreMs ?? null,
      t?.saveMs ?? null,
      t?.histServersMs ?? null,
      t?.realServersMs ?? null,
    ])
  }
  return lines
}

/** `--profile`'s anonymous graph (`runGraphLines`), written beside the profile. */
export async function writeRunGraph(args: RunGraphArgs): Promise<string> {
  const outPath = graphPath(path.resolve(args.cwd, args.target))
  const lines = runGraphLines(args)
  await Bun.write(outPath, lines.map((l) => JSON.stringify(l)).join('\n') + '\n')
  return outPath
}

/**
 * The run's machines for the graph: the first distributing executor's
 * (`Distribution.graph`), its times moved to the run's start (`startMs`, on
 * `performance.now()`), else this one machine.
 */
export function runMachines(
  graphs: readonly (DistributionGraph | undefined)[],
  startMs: number,
  platform: string,
): RunMachines {
  const g = graphs.find((x) => x !== undefined)
  if (g !== undefined) {
    const at = (t: number | null): number | null => (t === null ? null : t - startMs)
    return {
      max: g.max,
      sizes: g.sizes,
      workers: g.workers.map((w) => ({
        size: w.size,
        askedMs: at(w.askedAt),
        joinedMs: at(w.joinedAt),
        lostMs: at(w.lostAt),
      })),
      tasks: g.tasks,
      local: false,
    }
  }
  return {
    max: 1,
    sizes: [
      {
        cores: machineParallelism(),
        memoryBytes: machineMemoryBytes(),
        max: 1,
        platform,
        startupHistMs: 0,
        startupRealMs: 0,
        joinSpreadMs: 0,
        pace: 1,
        paceSpread: 0,
      },
    ],
    workers: [{ size: 0, askedMs: 0, joinedMs: 0, lostMs: null }],
    tasks: {},
    local: true,
  }
}

/** `Distribution.graph`'s answer, checked whole: a bad one is left out, the graph this machine's. */
export function isDistributionGraph(g: unknown): g is DistributionGraph {
  const num = (v: unknown): boolean => typeof v === 'number' && Number.isFinite(v) && v >= 0
  const numOrNull = (v: unknown): boolean => v === null || num(v)
  const obj = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v)
  if (!obj(g)) return false
  const { max, sizes, workers, tasks } = g
  if (!numOrNull(max) || !Array.isArray(sizes) || !Array.isArray(workers) || !obj(tasks))
    return false
  const sizeOk = (r: unknown): boolean =>
    obj(r) &&
    num(r['cores']) &&
    num(r['memoryBytes']) &&
    numOrNull(r['max']) &&
    typeof r['platform'] === 'string' &&
    ['startupHistMs', 'startupRealMs', 'joinSpreadMs', 'pace', 'paceSpread'].every((k) =>
      numOrNull(r[k]),
    )
  const index = (v: unknown, of: number): boolean =>
    Number.isInteger(v) && (v as number) >= 0 && (v as number) < of
  const workerOk = (r: unknown): boolean =>
    obj(r) &&
    (r['size'] === null || index(r['size'], sizes.length)) &&
    numOrNull(r['askedAt']) &&
    numOrNull(r['joinedAt']) &&
    numOrNull(r['lostAt'])
  const taskOk = (r: unknown): boolean =>
    obj(r) &&
    (r['platform'] === undefined || typeof r['platform'] === 'string') &&
    (r['worker'] === undefined || index(r['worker'], workers.length)) &&
    ['restoreMs', 'saveMs', 'histServersMs', 'realServersMs'].every(
      (k) => r[k] === undefined || num(r[k]),
    )
  return sizes.every(sizeOk) && workers.every(workerOk) && Object.values(tasks).every(taskOk)
}
