// What the lab plays: a graph, how each task ran and what history said of
// it, and the workers a run may ask. The same shape is what the lab
// exports and imports, so a thread can write one and anyone can load it.

import type { SimOptions, SimTask } from '../node_modules/@vzn/vx-dte/tests/sim.ts'
import type { Size } from '../node_modules/@vzn/vx-dte/src/plan/model.ts'
import type { Schedule } from './schedule.ts'

export const FORMAT = 'vx-dte-lab/1'
/** A worker's start when nothing says otherwise: the sim's default. */
export const DEFAULT_STARTUP_MS = 20_000

export type { SimTask, Size }

/** One kind of worker: the sim's `Size`, and how long one takes from its ask to its join. */
export interface WorkerSpec extends Size {
  readonly startupMs: number
}

/** The sim's options a JSON can hold: its functions as the values a run asked of them. */
export type PlainOptions = Omit<
  SimOptions,
  | 'sizes'
  | 'warmUpMs'
  | 'lostAfterMs'
  | 'warmUpsMs'
  | 'spreadsMs'
  | 'paces'
  | 'paceSpreads'
  | 'others'
  | 'likely'
> & {
  readonly warmUpsMs?: Record<string, number>
  readonly spreadsMs?: Record<string, number>
  readonly paces?: Record<string, number>
  readonly paceSpreads?: Record<string, number>
  readonly others?: Record<string, number>
  readonly likely?: readonly string[]
}

export interface Scenario {
  readonly format: typeof FORMAT
  readonly name: string
  readonly note?: string
  /** The test that played it, for a case loaded from the suite. */
  readonly source?: {
    readonly file: string
    readonly line: number
    readonly title: string
    /** The end the suite's play reached, which a replay must match. */
    readonly endMs?: number
  }
  readonly sizes: readonly WorkerSpec[]
  readonly tasks: readonly SimTask[]
  readonly options: PlainOptions
  /** The n-th worker started, the k-th of its size: its startup, where it differs from its size's. */
  readonly warmUps?: readonly { n: number; size: string; k: number; ms: number }[]
  /** A worker by id (`size#k`): how long after its join it is lost. */
  readonly lost?: Readonly<Record<string, number>>
  /** Where each task sits in the graph editor. */
  readonly layout?: Readonly<Record<string, { x: number; y: number }>>
  /** Any size workers: the planner may also ask any number of each preset kind (`SIZES`). */
  readonly anyKind?: boolean
  /** The run as it should go, drawn by hand: each worker and each task's slot on it. */
  readonly expected?: Schedule
}

const map = (r: Record<string, number> | undefined) =>
  r === undefined ? undefined : new Map(Object.entries(r))

/** The kinds a run may ask: the scenario's, and with `anyKind` every default it lacks. */
export function kindsOf(s: Scenario): readonly WorkerSpec[] {
  if (s.anyKind !== true) return s.sizes
  return [...s.sizes, ...SIZES.filter((z) => !s.sizes.some((y) => y.name === z.name))]
}

/** The sim's graph and options for `s`. */
export function toSim(s: Scenario): { graph: SimTask[]; options: SimOptions } {
  const { warmUpsMs, spreadsMs, paces, paceSpreads, others, likely, ...rest } = s.options
  const kinds = kindsOf(s)
  const startup = new Map(kinds.map((z) => [z.name, z.startupMs]))
  const table = s.warmUps ?? []
  const lost = s.lost ?? {}
  const options: SimOptions = {
    ...rest,
    sizes: kinds.map(({ startupMs: _s, ...z }) => z),
    warmUpMs: (n, size, k) =>
      table.find((w) => w.n === n && w.size === size)?.ms ??
      table.find((w) => w.size === size && w.k === k)?.ms ??
      startup.get(size) ??
      DEFAULT_STARTUP_MS,
    lostAfterMs: (worker) => lost[worker],
    ...(warmUpsMs === undefined ? {} : { warmUpsMs: map(warmUpsMs)! }),
    ...(spreadsMs === undefined ? {} : { spreadsMs: map(spreadsMs)! }),
    ...(paces === undefined ? {} : { paces: map(paces)! }),
    ...(paceSpreads === undefined ? {} : { paceSpreads: map(paceSpreads)! }),
    ...(others === undefined ? {} : { others: map(others)! }),
    ...(likely === undefined ? {} : { likely: new Set(likely) }),
  }
  return { graph: [...s.tasks], options }
}

/** The startup of the run's first worker of `size`. */
export function firstStartup(s: Scenario, size: WorkerSpec): number {
  const t = s.warmUps ?? []
  return (
    t.find((w) => w.size === size.name && w.k === 1)?.ms ??
    t.find((w) => w.n === 1 && w.size === size.name)?.ms ??
    size.startupMs
  )
}

/** The platform `t` runs on. */
export function platformOf(s: Scenario, t: SimTask): string {
  return t.platform ?? s.options.home ?? s.sizes[0]?.platform ?? ''
}

/** The project a task id names: `web#build` is `web`; an id with no `#` is its own. */
export const projectOf = (id: string): string => {
  const i = id.lastIndexOf('#')
  return i <= 0 ? '' : id.slice(0, i)
}

/** A task runs on a worker when it executes and missed. */
export const runs = (t: SimTask): boolean => t.exec && t.ran !== undefined

/** What is wrong with `v` as a scenario, or nothing. */
export function problems(v: unknown): string[] {
  const out: string[] = []
  const o = v as Partial<Scenario> | null
  if (o === null || typeof o !== 'object') return ['not an object']
  if (o.format !== FORMAT) out.push(`format must be "${FORMAT}"`)
  if (typeof o.name !== 'string') out.push('name must be a string')
  if (!Array.isArray(o.sizes) || (o.sizes.length === 0 && o.anyKind !== true))
    out.push('sizes must name a worker kind, or anyKind be on')
  else
    for (const z of o.sizes)
      if (
        typeof z?.name !== 'string' ||
        !(z.cpu > 0) ||
        !(z.max > 0 || z.max === null) ||
        !(z.startupMs >= 0)
      )
        out.push(`size ${JSON.stringify(z?.name)}: needs name, cpu > 0, max > 0, startupMs >= 0`)
  if (!Array.isArray(o.tasks)) return [...out, 'tasks must be a list']
  const ids = new Set<string>()
  for (const t of o.tasks) {
    if (typeof t?.id !== 'string') {
      out.push('a task has no id')
      continue
    }
    if (ids.has(t.id)) out.push(`task ${t.id} twice`)
    ids.add(t.id)
    if (!Array.isArray(t.deps)) out.push(`task ${t.id}: deps must be a list`)
    if (t.ran !== undefined && !(t.ran.ms >= 0 && t.ran.cores >= 0))
      out.push(`task ${t.id}: ran needs ms >= 0 and cores >= 0`)
  }
  for (const t of o.tasks)
    for (const d of t?.deps ?? []) if (!ids.has(d)) out.push(`task ${t.id}: no task ${d}`)
  if (out.length === 0 && cycle(o.tasks) !== undefined)
    out.push(`a cycle through ${cycle(o.tasks)}`)
  return out
}

function cycle(tasks: readonly SimTask[]): string | undefined {
  const byId = new Map(tasks.map((t) => [t.id, t]))
  const state = new Map<string, 1 | 2>()
  const visit = (id: string): string | undefined => {
    const s = state.get(id)
    if (s === 2) return undefined
    if (s === 1) return id
    state.set(id, 1)
    for (const d of byId.get(id)?.deps ?? []) {
      const c = visit(d)
      if (c !== undefined) return c
    }
    state.set(id, 2)
    return undefined
  }
  for (const t of tasks) {
    const c = visit(t.id)
    if (c !== undefined) return c
  }
  return undefined
}

/** `s` back from JSON, whose `null` stands for Infinity: a size with no max, a worker that never joins or is never lost. */
export function revive(s: Scenario): Scenario {
  const inf = (v: number | null | undefined): number => v ?? Infinity
  return {
    ...s,
    sizes: s.sizes.map((z) => ({ ...z, max: inf(z.max), memory: z.memory ?? 64e9 })),
    ...(s.warmUps === undefined
      ? {}
      : { warmUps: s.warmUps.map((w) => ({ ...w, ms: inf(w.ms) })) }),
    ...(s.lost === undefined
      ? {}
      : { lost: Object.fromEntries(Object.entries(s.lost).map(([k, v]) => [k, inf(v)])) }),
  }
}

/** The preset kinds: xs 1 core up to xxl 32. Any size workers lets the planner ask any number of them. */
export const SIZES: readonly WorkerSpec[] = (
  [
    ['xs', 1],
    ['sm', 2],
    ['md', 4],
    ['lg', 8],
    ['xl', 16],
    ['xxl', 32],
  ] as const
).map(([name, cpu]) => ({
  name,
  cpu,
  max: Infinity,
  memory: cpu * 4e9,
  startupMs: DEFAULT_STARTUP_MS,
}))

/** One worker of `cpu` cores, `w<n>`: a kind the run may ask once. */
export const worker = (n: number, cpu: number): WorkerSpec => ({
  name: `w${n}`,
  cpu,
  max: 1,
  memory: cpu * 4e9,
  startupMs: DEFAULT_STARTUP_MS,
})

/** A blank start: three projects, a build each, tests on the builds. */
export function starter(): Scenario {
  const t = (id: string, deps: string[], s: number, history: number | null = s): SimTask => ({
    id,
    deps,
    exec: true,
    cache: true,
    ran: { ms: s * 1000, cores: 1, memory: 5e8 },
    ...(history === s
      ? {}
      : { known: history === null ? null : { ms: history * 1000, memory: 5e8 } }),
  })
  return {
    format: FORMAT,
    name: 'Three projects',
    sizes: [worker(1, 4), worker(2, 4)],
    options: {},
    tasks: [
      t('ui#build', [], 30),
      t('ui#test', ['ui#build'], 45),
      t('api#build', [], 20),
      t('api#test', ['api#build'], 60, 40),
      t('web#build', ['ui#build', 'api#build'], 40),
      t('web#test', ['web#build'], 30, null),
      t('web#lint', [], 10),
    ],
  }
}
