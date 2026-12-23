// One model for a distributed run (docs/design/dte-planner-2026-11.md). Pure:
// the caller tells it what happened (a task ready, started, ended; a worker
// asked, joined, lost) and asks what to do now; it reads no clock.
//
// The machine: a worker's tasks share its cores; past its cores each runs at
// cores / Σ cores. The forecast: each task's time is history's mean, scaled
// by how this run's finished tasks compared to history, with its spread; a
// running task's rest is the lognormal residual of what it has run. One
// backward pass (Clark's moments of a maximum) gives each task's tail to the
// run's end and the end's mean and variance.
//
// The objective, compared in order: the run's expected end, then the
// core-time workers are held (warm-ups included), then fewer workers. The
// plan (`plan3`) inserts each task, least slack first, where it adds least
// expected lateness, then least held time: a joined worker's free room, a
// wait for room, or a new worker asked one warm-up before it is needed. A
// filler placed before a task whose ready time has spread pays the lateness
// its overrun adds. When every open time is a fact, restarts draw each
// start within its slack and keep the best plan. Past `BIG` open tasks times workers one
// forward pass (`plan4`, list scheduling with backfill) plans instead, so a
// million tasks plan in about a second and a half. Every constant here bounds
// the solver's own work; none is a guess about the world.

/** A kind of worker the run may ask for. */
export interface EngineSize {
  readonly cores: number
  /** How many may run at once. */
  readonly max: number
  /** Its platform, as tasks name theirs. */
  readonly platform: string
  /** Its warm-up as history knew it (ms); this run's joins replace it. */
  readonly warmUpMs: number
  /** How much later each next worker of it joined than the one before, as history knew it (ms). */
  readonly spreadMs?: number
  /** How many times history's time its tasks took, as an earlier run knew it; this run's replaces it. */
  readonly pace?: number
  /**
   * How far its tasks' times strayed from history's, as an earlier run knew it: the spread of took / history over
   * its mean. This run's replaces it. Without it a plan's first decides took every time as a fact, planned each
   * lane to end on the dot and asked workers at the last moment: main 9600386's docs chain began 39 s in.
   */
  readonly paceSpread?: number
}

/** The run's graph and what history knew of each task. */
export interface EngineGraph {
  readonly deps: readonly (readonly number[])[]
  readonly platform: readonly string[]
  /** History's mean time (ms); null: never measured. */
  readonly ms: readonly (number | null)[]
  /** History's spread of it (ms); null: one sample or none. */
  readonly sd: readonly (number | null)[]
  /** The cores it keeps busy, as history measured. */
  readonly cores: readonly number[]
  /**
   * What its end waits past its command, its cores free (ms): servers it starts, its save. Main 4c30e53's
   * plan put a 10 s test last that started its services for 14 s first: 150 s for 130 (2026-11-19).
   */
  readonly after?: readonly (number | null)[]
}

export interface EngineOptions {
  /** Tasks start only once handed over (`ready`), as a live run's core hands each over when it misses. */
  readonly gated?: boolean
  /** What a task history never measured keeps busy (`dte({ unmeasured })`); absent, history's mean. */
  readonly unmeasuredCores?: number
  /**
   * Whether a decide restarts once every open time is a fact (default true). A replay judging many fleets
   * plans plain, as a live run under history's spread does.
   */
  readonly restarts?: boolean
}

/** What may run where: a pin to or away from a worker, its memory. */
export interface Fits {
  /** Task `i` may run on worker `w`: now (`now`), or once room frees there. */
  on?(i: number, w: number, now: boolean): boolean
  /** Task `i` may run on a new worker of size `z`. */
  size?(i: number, z: number): boolean
  /** Idle worker `w` stays: it holds what a task to come reads (files no cache has). */
  stay?(w: number): boolean
  /** Cores worker `w` uses now, as measured, booked or besides its tasks: what room it has. */
  load?(w: number): number
  /** Cores worker `w`'s tasks use now, as measured: their pace. Undefined: not measured yet. */
  use?(w: number): number | undefined
  /** Task `i` starts on worker `w` now, after those this decision started before it; false: it waits. */
  admit?(i: number, w: number): boolean
}

export interface Decision {
  /** Tasks to start now, on workers already joined. */
  readonly start: readonly (readonly [task: number, worker: number])[]
  /** Workers to ask now: each a new worker index and its size. */
  readonly ask: readonly (readonly [worker: number, size: number])[]
  /** Idle workers no forecast task needs: let go. */
  readonly leave: readonly number[]
  /** When to decide again with nothing else happening (ms), or Infinity. */
  readonly due: number
  /** When its plan ends the run (ms). */
  readonly end: number
}

const phi = (z: number): number => Math.exp(-0.5 * z * z) / Math.sqrt(2 * Math.PI)
/** The standard normal's distribution function (Abramowitz and Stegun 26.2.17). */
const Phi = (z: number): number => {
  const x = Math.abs(z)
  const k = 1 / (1 + 0.2316419 * x)
  const p =
    1 -
    phi(x) *
      k *
      (0.31938153 + k * (-0.356563782 + k * (1.781477937 + k * (-1.821255978 + k * 1.330274429))))
  return z >= 0 ? p : 1 - p
}
// the last k with T[k] <= x (0 when none): T is sorted
const at = (T: readonly number[], x: number): number => {
  let lo = 0
  let hi = T.length - 1
  while (lo < hi) {
    const m = (lo + hi + 1) >> 1
    if (T[m]! <= x) lo = m
    else hi = m - 1
  }
  return lo
}
/** The spread over the mean of n draws with sum s and sum of squares sq. */
const cvFrom = (n: number, s: number, sq: number): number => {
  const m = s / n
  const v = (sq - n * m * m) / (n - 1)
  return m > 0 && v > 0 ? Math.sqrt(v) / m : 0
}
/** E[max(X, Y)] for independent normals X ~ N(a, va), Y ~ N(b, vb) (Clark 1961). */
const clarkMean = (a: number, va: number, b: number, vb: number): number => {
  const th = Math.sqrt(va + vb)
  if (th === 0) return Math.max(a, b)
  const al = (a - b) / th
  return a * Phi(al) + b * Phi(-al) + th * phi(al)
}

/** Past this many open tasks times live workers a decide plans forward once (plan4): the insertion plan (plan3)
 * checks each task against every worker's room over time, so a run's decides cost open × workers each, and a
 * replay of 2,000 tasks on 16 workers took 63 s against plan4's 2.3 s. Set where plan3's time saved outweighs
 * plan4's longer plan (the commit that set it holds the table). */
const BIG = 2_000
/** Restarts a decide draws, and their budget in tasks planned: the solver's time per decide, with the best order
 * found carried to the next decide. */
const RESTARTS = 16
const RESTART_BUDGET = 1_600

/** How far past its time a running task is before its end counts as unknown (M, 2026-12-06: "more than 5%"). */
const OVERRUN = 1.05

const BLOCKED = 0
const READY = 1
const RUNNING = 2 // or waiting for the worker asked for it
const DONE = 3

interface Worker {
  readonly ix: number
  readonly size: number
  /** What its tasks have: its size's, then as its machine is measured (`resize`). */
  cores: number
  readonly askedAt: number
  /** Started without the plan (CI before the run, or on its own): its join is no warm-up. */
  readonly adopted?: true
  joinedAt?: number
  leftAt?: number
  readonly run: Set<number>
  /** Tasks it was asked for: ready again when it joins. */
  reserved: number[]
  /** The task the plan asked it for: room kept for it until it starts. */
  for?: number
  /** It has run a task. */
  used?: true
}

const push = (h: [number, number][], x: [number, number]): void => {
  h.push(x)
  let k = h.length - 1
  while (k > 0) {
    const q = (k - 1) >> 1
    if (h[q]![0] <= h[k]![0]) break
    ;[h[q], h[k]] = [h[k]!, h[q]!]
    k = q
  }
}
const pop = <T extends [number, unknown]>(h: T[]): T => {
  const top = h[0]!
  const last = h.pop()!
  if (h.length > 0) {
    h[0] = last
    let k = 0
    for (;;) {
      const l = 2 * k + 1
      const r = l + 1
      let m = k
      if (l < h.length && h[l]![0] < h[m]![0]) m = l
      if (r < h.length && h[r]![0] < h[m]![0]) m = r
      if (m === k) break
      ;[h[m], h[k]] = [h[k]!, h[m]!]
      k = m
    }
  }
  return top
}

/** A min-heap of task numbers by a key each has. */
class KeyHeap {
  readonly h: number[] = []
  constructor(private readonly key: Float64Array) {}
  get size(): number {
    return this.h.length
  }
  top(): number {
    return this.h[0]!
  }
  push(i: number): void {
    const { h, key } = this
    const v = key[i]!
    let k = h.push(i) - 1
    while (k > 0) {
      const q = (k - 1) >> 1
      if (key[h[q]!]! <= v) break
      h[k] = h[q]!
      k = q
    }
    h[k] = i
  }
  pop(): number {
    const { h, key } = this
    const top = h[0]!
    const last = h.pop()!
    if (h.length > 0) {
      const v = key[last]!
      const m = h.length
      let k = 0
      for (;;) {
        const l = 2 * k + 1
        if (l >= m) break
        const r = l + 1
        const c = r < m && key[h[r]!]! < key[h[l]!]! ? r : l
        if (key[h[c]!]! >= v) break
        h[k] = h[c]!
        k = c
      }
      h[k] = last
    }
    return top
  }
}

/** A plan of the rest of the run: what starts now, the workers it asks and when, its end and the core-time held. */
interface Plan {
  readonly asks: [size: number, at: number][]
  readonly start: [task: number, worker: number][]
  /** When each live worker is next given work. */
  readonly next: Map<Worker, number>
  readonly end: number
  /** How much later it ends for the tasks it starts past a worker's cores (`plan3`): `end` counts none of it. */
  readonly crowd?: number
  readonly held: number
  /** Per task, the worker it is planned on (see Slot.tag), NaN when none. */
  readonly tags?: Float64Array
  /** When each extra worker asked now is first given work. */
  readonly firstX?: number[]
  /** Per ask, the task it is asked for. */
  readonly askFor?: number[]
  /** When the plan next starts a task with nothing else happening. */
  readonly nextStart?: number
}

export class Engine {
  private readonly n: number
  private readonly dOff: Int32Array
  private readonly dArr: Int32Array
  private readonly kOff: Int32Array
  private readonly kArr: Int32Array
  private readonly order: Int32Array
  private readonly plat: Int32Array
  private readonly sizePlat: Int32Array
  private readonly platforms: number
  private readonly restarts: boolean
  /** The most workers of each size a full fleet has. */
  private readonly fleet: Float64Array
  private readonly platIx: ReadonlyMap<string, number>
  /** What history knew of each task, as `learn` last said. */
  private readonly kms: (number | null)[]
  private readonly ksd: (number | null)[]
  private readonly kcores: Float64Array
  private readonly cEst: Float64Array
  /** A running task's cores as its worker last measured them, NaN unmeasured: what its pace is read from. */
  private readonly cUse: Float64Array
  private meanKnown = 0
  /** The order a fact-only run's restarts chose last, while it still beats the plain order: tried first next decide. */
  private kept: Float64Array | undefined
  /** Known tasks' cores and their share: what an unmeasured task's cores may be. */
  private coresHist: [number, number][] = []
  /** How many tasks history measured, and the sum of their squared means: the unmeasured's prior. */
  private knownN = 0
  private knownSq = 0
  /** A task's cores while history knows none of it: the run's own prior, else history's mean. */
  private readonly unmeasured: number | undefined
  /** Tasks wait for `ready` (the caller hands each over), not only for their upstreams. */
  private readonly gated: boolean

  private readonly state: Uint8Array
  private readonly left: Int32Array
  private readonly progress: Float64Array
  /** How long each task has run by the clock: more than `progress` on a worker filled past its cores. */
  private readonly onClock: Float64Array
  /** Handed over to run at least once (gated). */
  private readonly handed: Uint8Array
  /** Done as a likely hit (`assume`), not yet known to be one. */
  private readonly guessed: Uint8Array
  private readonly doneAt: Float64Array
  private readonly ranMs: Float64Array
  /** What each task's end waits past its command (`EngineGraph.after`). */
  private aft: Float64Array
  /** 1: ended, its command's time not yet told; 2: that time counted in this run's speed. */
  private readonly timed: Uint8Array
  private readonly onWorker: Int32Array
  /** The worker the last plan had each task on (-1: none). */
  private readonly planned: Int32Array
  readonly workers: Worker[] = []
  private readonly joins: number[][]
  /** Each size's warm-up and join spread, cleared when one of it joins. */
  private readonly warms: Float64Array
  private readonly spreads: Float64Array
  private readonly firstRun: Float64Array
  private t = 0
  // this run against history: Σ known, Σ ran, and the ratio's moments
  private finishedKnown = 0
  private finishedKnownRan = 0
  /** Per platform: history's time of its measured tasks that ended, what they took, and an earlier run's pace. */
  private readonly paceKnown: Float64Array
  private readonly paceRan: Float64Array
  private readonly pacePrior: Float64Array
  /** Per platform: its ended measured tasks' took / history, count and moments, and an earlier run's spread of it. */
  private readonly qN: Float64Array
  private readonly qSum: Float64Array
  private readonly qSq: Float64Array
  private readonly cvPrior: Float64Array
  private ratioN = 0
  private ratioSum = 0
  private ratioSq = 0
  private finishedSum = 0
  private finishedSq = 0
  private finishedN = 0
  /** What each unmeasured task running has run, longest first, and their censored mean (NaN: not yet). */
  private runningRan: number[] = []
  private uMean = NaN

  // the forecast, per task
  private readonly E: Float64Array
  private readonly S2: Float64Array
  private readonly tail: Float64Array
  private readonly tv: Float64Array
  private readonly efs: Float64Array
  /** The variance of `efs`, carried along each task's latest upstream. */
  private readonly efsV: Float64Array
  /** `efs` and `D` with each task past its time on a guess ending now: the line a late ask is timed by. */
  private efs0: Float64Array
  /** Where `efs0` is kept while a task runs past its time. */
  private readonly efsOver: Float64Array
  private line = 0
  private readonly avail: Float64Array

  constructor(
    g: EngineGraph,
    private sizes: readonly EngineSize[],
    opts: EngineOptions = {},
  ) {
    const n = (this.n = g.deps.length)
    this.gated = opts.gated === true
    this.unmeasured = opts.unmeasuredCores
    this.restarts = opts.restarts !== false
    const names: string[] = []
    const ix = (p: string): number => {
      let k = names.indexOf(p)
      if (k < 0) k = names.push(p) - 1
      return k
    }
    this.sizePlat = Int32Array.from(sizes, (s) => ix(s.platform))
    this.plat = Int32Array.from(g.platform, ix)
    this.platforms = names.length
    // an uncapped size's fleet: no more workers than its platform has tasks (Infinity × 0 read NaN, and nothing was asked)
    const tasksOn = new Float64Array(names.length)
    for (const q of this.plat) tasksOn[q]!++
    this.fleet = Float64Array.from(sizes, (s, z) => Math.min(s.max, tasksOn[this.sizePlat[z]!]!))
    this.platIx = new Map(names.map((p, k) => [p, k]))
    this.paceKnown = new Float64Array(names.length)
    this.paceRan = new Float64Array(names.length)
    // a platform's sizes' paces, each a size's machines: one size a platform on CI
    const pn = new Float64Array(names.length)
    this.pacePrior = new Float64Array(names.length)
    sizes.forEach((s, z) => {
      if (s.pace === undefined || !(s.pace > 0)) return
      this.pacePrior[this.sizePlat[z]!]! += s.pace
      pn[this.sizePlat[z]!]!++
    })
    for (let q = 0; q < names.length; q++)
      this.pacePrior[q] = pn[q]! > 0 ? this.pacePrior[q]! / pn[q]! : NaN
    this.qN = new Float64Array(names.length)
    this.qSum = new Float64Array(names.length)
    this.qSq = new Float64Array(names.length)
    const cn = new Float64Array(names.length)
    this.cvPrior = new Float64Array(names.length)
    sizes.forEach((s, z) => {
      if (s.paceSpread === undefined || !(s.paceSpread > 0)) return
      this.cvPrior[this.sizePlat[z]!]! += s.paceSpread
      cn[this.sizePlat[z]!]!++
    })
    for (let q = 0; q < names.length; q++)
      this.cvPrior[q] = cn[q]! > 0 ? this.cvPrior[q]! / cn[q]! : NaN
    // adjacency as flat arrays: a million tasks stay in cache
    const dOff = (this.dOff = new Int32Array(n + 1))
    const kOff = (this.kOff = new Int32Array(n + 1))
    for (let i = 0; i < n; i++) {
      const ds = g.deps[i]!
      dOff[i + 1] = dOff[i]! + ds.length
      for (const d of ds) kOff[d + 1]!++
    }
    for (let i = 0; i < n; i++) kOff[i + 1]! += kOff[i]!
    const dArr = (this.dArr = new Int32Array(dOff[n]!))
    const kArr = (this.kArr = new Int32Array(dOff[n]!))
    const fill = kOff.slice(0, n)
    for (let i = 0; i < n; i++)
      g.deps[i]!.forEach((d, x) => {
        dArr[dOff[i]! + x] = d
        kArr[fill[d]!++] = i
      })
    this.left = new Int32Array(n)
    for (let i = 0; i < n; i++) this.left[i] = dOff[i + 1]! - dOff[i]!
    this.order = new Int32Array(n)
    {
      const ind = this.left.slice()
      const q = new Int32Array(n)
      // first in, first out: the graph's own order among tasks free together
      let qn = 0
      let qh = 0
      for (let i = 0; i < n; i++) if (ind[i] === 0) q[qn++] = i
      while (qh < qn) {
        const i = q[qh]!
        this.order[qh++] = i
        for (let x = kOff[i]!; x < kOff[i + 1]!; x++) {
          const k = kArr[x]!
          ind[k] = ind[k]! - 1
          if (ind[k] === 0) q[qn++] = k
        }
      }
    }
    this.kms = Array.from(g.ms)
    this.aft = Float64Array.from(g.after ?? [], (a) => a ?? 0)
    if (this.aft.length < n) this.aft = new Float64Array(n)
    this.ksd = Array.from(g.sd)
    this.kcores = Float64Array.from(g.cores)
    this.cEst = new Float64Array(n)
    this.cUse = new Float64Array(n).fill(NaN)
    this.pool()
    this.state = new Uint8Array(n)
    if (!this.gated) for (let i = 0; i < n; i++) if (this.left[i] === 0) this.state[i] = READY
    this.progress = new Float64Array(n)
    this.onClock = new Float64Array(n)
    this.handed = new Uint8Array(n)
    this.guessed = new Uint8Array(n)
    this.doneAt = new Float64Array(n)
    this.ranMs = new Float64Array(n)
    this.timed = new Uint8Array(n)
    this.onWorker = new Int32Array(n).fill(-1)
    this.planned = new Int32Array(n).fill(-1)
    this.joins = sizes.map(() => [])
    this.warms = new Float64Array(sizes.length).fill(NaN)
    this.spreads = new Float64Array(sizes.length).fill(NaN)
    this.firstRun = new Float64Array(this.platforms)

    this.E = new Float64Array(n)
    this.S2 = new Float64Array(n)
    this.tail = new Float64Array(n)
    this.tv = new Float64Array(n)
    this.efs = new Float64Array(n)
    this.efsV = new Float64Array(n)
    this.efs0 = this.efs
    this.efsOver = new Float64Array(n)
    this.avail = new Float64Array(this.platforms)
  }

  /** History's pooled facts, for the tasks it does not know. */
  private pool(): void {
    const { n, kms, kcores } = this
    let kc = 0
    let kn = 0
    let km = 0
    for (let i = 0; i < n; i++) {
      const k = kms[i]
      if (k === null || k === undefined) continue
      kc += kcores[i]!
      kn++
      km += k
    }
    const meanCores = this.unmeasured ?? (kn > 0 ? kc / kn : 1)
    const hist = new Map<number, number>()
    for (let i = 0; i < n; i++)
      if (kms[i] != null) hist.set(kcores[i]!, (hist.get(kcores[i]!) ?? 0) + 1)
    this.coresHist = [...hist].map(([c, k]) => [c, k / kn] as [number, number])
    this.meanKnown = kn > 0 ? km / kn : 0
    let sq = 0
    for (let i = 0; i < n; i++) {
      const k = kms[i]
      if (k !== null && k !== undefined) sq += k * k
    }
    this.knownN = kn
    this.knownSq = sq
    this.uMean = NaN
    for (let i = 0; i < n; i++) this.cEst[i] = kms[i] === null ? meanCores : kcores[i]!
  }

  /** History landed (or changed): what it knows of each task. */
  learn(
    ms: readonly (number | null)[],
    sd: readonly (number | null)[],
    cores: readonly number[],
    after?: readonly (number | null)[],
  ): void {
    for (let i = 0; i < this.n; i++) {
      if (after !== undefined) this.aft[i] = after[i] ?? 0
      this.kms[i] = ms[i] ?? null
      this.ksd[i] = sd[i] ?? null
      this.kcores[i] = cores[i]!
    }
    this.pool()
  }

  /** Task `i` will not run (a cache hit): done at `t`, having taken nothing. */
  drop(i: number, t: number): void {
    this.guessed[i] = 0
    if (this.state[i] === DONE) return
    this.advance(t)
    this.unplace(i)
    this.done(i, t)
  }

  /** Not expected to run (a likely hit): done at the start until it is handed over. */
  assume(i: number): void {
    if (this.state[i] === DONE) return
    this.done(i, 0)
    this.guessed[i] = 1
  }

  /** A probe's hit the run has not handed over: it is handed over, restored, after its upstreams. */
  private unhanded(i: number): boolean {
    return this.state[i] === DONE && this.timed[i] === 0 && this.handed[i] === 0
  }

  /** Task `i` is handed over to run (gated): it may start. */
  ready(i: number): void {
    if (this.state[i] === RUNNING) return
    this.state[i] = READY
    if (!this.gated || this.handed[i] === 1) return
    this.handed[i] = 1
    // its upstreams never handed over were not run: hits
    const stack = [i]
    while (stack.length > 0) {
      const k = stack.pop()!
      for (let q = this.dOff[k]!; q < this.dOff[k + 1]!; q++) {
        const d = this.dArr[q]!
        if (this.handed[d] === 1 || this.state[d] === DONE) continue
        this.assume(d)
        stack.push(d)
      }
    }
  }

  /** Task `i` is not to be placed until `ready` again (it waits on something outside the plan). */
  hold(i: number): void {
    if (this.state[i] !== READY) return
    this.state[i] = BLOCKED
  }

  /** Task `i` started on worker `w` without the engine (it lets the caller place by hand). */
  private unplace(i: number): void {
    const w = this.workers[this.onWorker[i]!]
    if (w !== undefined) {
      w.run.delete(i)
      const r = w.reserved.indexOf(i)
      if (r >= 0) w.reserved.splice(r, 1)
    }
    this.onWorker[i] = -1
  }

  private done(i: number, t: number): void {
    this.state[i] = DONE
    this.guessed[i] = 0
    this.doneAt[i] = t
    this.ranMs[i] = 0
    for (let x = this.kOff[i]!; x < this.kOff[i + 1]!; x++) {
      const k2 = this.kArr[x]!
      if (--this.left[k2]! === 0 && !this.gated && this.state[k2] === BLOCKED)
        this.state[k2] = READY
    }
  }

  /** A worker of size `z` the engine did not ask for (started before the run, or joining on its own), from `t`. */
  adopt(z: number, t: number, cores = this.sizes[z]!.cores): number {
    this.advance(t)
    return this.ask(z, cores, true)
  }

  /**
   * Task `i` runs again (its worker failed it, or a dependant needs its
   * files made again), on `platform` when given: a dependant on another
   * platform has it made on a worker of its own.
   */
  again(i: number, platform?: string): void {
    const q = platform === undefined ? undefined : this.platIx.get(platform)
    if (q !== undefined) this.plat[i] = q
    this.unplace(i)
    this.progress[i] = 0
    this.onClock[i] = 0
    this.cUse[i] = NaN
    this.timed[i] = 0
    this.state[i] = READY
  }

  /** How long `i` has run, at the rate the engine believes, through `t`. */
  advance(t: number): void {
    const dt = t - this.t
    if (dt > 0)
      for (const w of this.workers) {
        if (w.leftAt !== undefined || w.run.size === 0) continue
        const s = Math.max(1, this.loadUse(w) / w.cores)
        for (const j of w.run) {
          this.progress[j]! += dt / s
          this.onClock[j]! += dt
        }
      }
    this.t = Math.max(this.t, t)
  }

  /**
   * Task `i` ended at `t` after `ms` of its command alone. Absent, its cores are free and it counts as having
   * run as long as the engine believes, but that is no time of its command: it holds the send, the restore of
   * its inputs and the wait for its worker's next message. A 126 ms task seen as 1 s read the run 6x slower
   * than history and forecast its end at 790 s for 130 (main 4c30e53, 2026-11-19). Its time counts once told.
   */
  finished(i: number, t: number, ms?: number): void {
    this.advance(t)
    if (this.state[i] === DONE) {
      if (ms !== undefined && this.timed[i] === 1) this.time(i, ms)
      return
    }
    this.unplace(i)
    this.done(i, t)
    this.ranMs[i] = ms ?? this.progress[i]!
    this.timed[i] = 1
    if (ms !== undefined) this.time(i, ms)
  }

  /** What task `i`'s command took says of this run: its speed against history, or what an unmeasured task takes. */
  private time(i: number, ms: number): void {
    // The stretch the plan itself caused is no speed of the machine: the
    // forecast adds it again wherever it fills a worker past its cores.
    const clock = this.onClock[i]!
    const took = clock > 0 ? (ms * this.progress[i]!) / clock : ms
    this.timed[i] = 2
    // only an unmeasured task's time is a draw of what an unmeasured task takes
    if (this.kms[i] == null) {
      this.finishedSum += took
      this.finishedSq += took * took
      this.finishedN++
    }
    this.uMean = NaN
    const k = this.kms[i]
    if (k !== null && k !== undefined) {
      this.finishedKnown += k
      this.finishedKnownRan += took
      this.paceKnown[this.plat[i]!]! += k
      this.paceRan[this.plat[i]!]! += took
      if (k > 0) {
        const r = took / k
        this.ratioN++
        this.ratioSum += r
        this.ratioSq += r * r
        const q = this.plat[i]!
        this.qN[q]!++
        this.qSum[q]! += r
        this.qSq[q]! += r * r
      }
    }
  }

  /** The cores the plan counts `i` for. */
  coresOf(i: number): number {
    return this.cEst[i]!
  }

  /** Worker `w`'s tasks have `cores` from `t`. */
  resize(w: number, cores: number, t: number): void {
    this.advance(t)
    this.workers[w]!.cores = cores
  }

  /** Worker `w` joined at `t`: what it was asked for is ready to place again. */
  joined(w: number, t: number): void {
    this.advance(t)
    const x = this.workers[w]!
    x.joinedAt = t
    // An adopted worker was up before the run knew it: its join at once taught a warm-up of 0, and a
    // joined worker was let go for one asked in its place that never came (main 02dce35, 2026-11-22).
    if (x.adopted !== true) {
      this.joins[x.size]!.push(t - x.askedAt)
      this.warms[x.size] = NaN
      this.spreads[x.size] = NaN
    }
    for (const i of x.reserved) this.state[i] = READY
    x.reserved = []
  }

  /** Worker `w` is gone at `t`: what ran there runs again. */
  lost(w: number, t: number): void {
    this.advance(t)
    const x = this.workers[w]!
    if (x.leftAt !== undefined) return
    x.leftAt = t
    for (const i of [...x.run, ...x.reserved]) {
      this.state[i] = READY
      this.progress[i] = 0
      this.onClock[i] = 0
      this.onWorker[i] = -1
    }
    x.run.clear()
    x.reserved = []
  }

  /** Worker `w` left or was lost. */
  gone(w: number): boolean {
    return this.workers[w]!.leftAt !== undefined
  }

  /** Task `i` ended, or will not run here (a hit, or dropped); a likely hit not yet known is not. */
  ended(i: number): boolean {
    return this.state[i] === DONE && this.guessed[i] === 0
  }

  isDone(): boolean {
    for (let i = 0; i < this.n; i++) if (this.state[i] !== DONE) return false
    return true
  }

  /** How this run's tasks took against history. */
  private speed(): number {
    // one ended task is no pace: the demo's ui#build 1.5x long had every other task planned 1.5x and a worker
    // asked for time that never came (M, 2026-12-06: "never shrink other estimates from one task")
    if (this.ratioN < 2) return 1
    return this.finishedKnown > 0 ? this.finishedKnownRan / this.finishedKnown : 1
  }
  /**
   * How task `i`'s platform's tasks take against history: its ended ones' once two ended, else an earlier run's
   * pace, else the run's. History keeps a task's time alone: main 4c30e53's Linux tasks, four to a small, took 1.47 times
   * it and its Macs 1.05 (2026-11-19). Read as one speed, the first plan saw its Linux lane end before its Mac
   * one and asked 5 smalls of 9; the other 4 joined 17 s late.
   */
  private speedOf(i: number): number {
    const q = this.plat[i]!
    if (this.qN[q]! >= 2) return this.paceRan[q]! / this.paceKnown[q]!
    const p = this.pacePrior[q]!
    return p === p ? p : this.speed()
  }
  /** Each platform's pace this run: how many times history's time its ended measured tasks took. */
  paces(): Map<string, number> {
    const out = new Map<string, number>()
    for (const [name, q] of this.platIx)
      if (this.paceKnown[q]! > 0) out.set(name, this.paceRan[q]! / this.paceKnown[q]!)
    return out
  }
  /**
   * A platform's task's spread relative to its mean when history knows none: the run's once
   * two of its measured tasks ended, else an earlier run's of the platform (`paceSpread`). The run's, not the
   * platform's own: two Macs' tasks ended said little, and main d36eed9's sim ended 8 s later on them.
   */
  private cvOf(q: number): number {
    if (this.ratioN >= 2) return cvFrom(this.ratioN, this.ratioSum, this.ratioSq)
    const p = this.cvPrior[q]!
    return p === p ? p : 0
  }
  /** Each platform's spread of took / history this run (`paceSpread`): each two of whose measured tasks ended. */
  paceSpreads(): Map<string, number> {
    const out = new Map<string, number>()
    for (const [name, q] of this.platIx)
      if (this.qN[q]! >= 2) out.set(name, cvFrom(this.qN[q]!, this.qSum[q]!, this.qSq[q]!))
    return out
  }
  private est(i: number): number {
    const k = this.kms[i]
    if (k !== null && k !== undefined) return k * this.speedOf(i)
    return this.unmeasuredMean()
  }
  /**
   * An unmeasured task's mean, censored: one still running past it counts as ended at what it has run, the
   * least it takes, so the first to end, the short ones, do not alone say what all take. The fixed point
   * `m = (s1 + Σ ran > m) / (n + #(ran > m))`, over the runs sorted longest first.
   */
  private unmeasuredMean(): number {
    const c = this.uMean
    if (c === c) return c
    const [n, s1] = this.unmeasuredMoments()
    const ran = this.runningRan
    let s = s1
    let k = n
    let m = n > 0 ? s / k : 0
    for (const r of ran) {
      if (r <= m) break
      s += r
      k++
      m = s / k
    }
    return (this.uMean = m)
  }
  /**
   * What an unmeasured task takes, as one sample: the measured tasks' times at this run's speed, and the
   * unmeasured tasks that finished. The run's finished tasks alone are the short ones: the first to end.
   */
  private unmeasuredMoments(): [n: number, sum: number, sumSq: number] {
    const sp = this.speed()
    return [
      this.knownN + this.finishedN,
      this.knownN * this.meanKnown * sp + this.finishedSum,
      this.knownSq * sp * sp + this.finishedSq,
    ]
  }
  private sdOf(i: number): number {
    const k = this.kms[i]
    const sd = this.ksd[i]
    if (k !== null && k !== undefined)
      return (sd !== null && sd !== undefined ? sd : this.cvOf(this.plat[i]!) * k) * this.speedOf(i)
    const [n, s1, s2] = this.unmeasuredMoments()
    return n > 1 ? Math.sqrt(Math.max(0, (s2 - (s1 * s1) / n) / (n - 1))) : 0
  }
  /** A size's warm-up: the mean of this run's joins, else history's. */
  private warm(z: number): number {
    const c = this.warms[z]!
    if (c === c) return c
    const j = this.joins[z]!
    return (this.warms[z] =
      j.length > 0 ? j.reduce((a, b) => a + b, 0) / j.length : this.sizes[z]!.warmUpMs)
  }
  /**
   * When to ask a worker of size `z` for a task ready at `r`, asked by `by` (its ready time, or a known task's
   * latest start when its joins keep exactly). A size whose spread no run has learned is asked now: when it joins
   * is not known (main 4c30e53, no spread learned: two smalls asked one mean warm-up ahead joined 4 s late). A
   * size whose joins spread is asked a lead ahead of the ready time; a warm-up ahead when the task's slack covers
   * the spread the lead allows. Asked now it joins, as CI starts every worker asked, and waits for its task held
   * whole (a learned spread of 15% of each warm-up: asking now held 6.5% more core-time than main).
   */
  private askAt(z: number, t: number, r: number, by: number, ls: number): number {
    const sp = this.sizes[z]!.spreadMs
    if (sp === undefined) return t
    if (sp === 0) return Math.max(t, by - this.lead(z))
    // joins spread: by its ready time, as the worker joined serves what follows too. A join late by the spread
    // the lead allows eats the task's slack (to its latest start `ls`), not the run's end: asked a warm-up ahead
    return Math.max(
      t,
      r - (ls - r >= this.lead(z) - this.warm(z) - 1e-6 ? this.warm(z) : this.lead(z)),
    )
  }
  /** How long before a worker is needed to ask for it: the slowest join this run has seen, else history's warm-up. */
  private lead(z: number): number {
    const j = this.joins[z]!
    // none joined yet: the slowest join history's spread allows a full fleet of it
    if (j.length === 0)
      return this.warm(z) + (this.sizes[z]!.spreadMs ?? 0) * Math.max(0, this.fleet[z]! - 1)
    return Math.max(this.warm(z), ...j)
  }
  /**
   * How much later each next worker of a size asked at once joins than the one before: this run's, from the
   * workers asked together, else history's.
   */
  private spread(z: number): number {
    const c = this.spreads[z]!
    if (c === c) return c
    const by = new Map<number, number[]>()
    for (const w of this.workers)
      if (w.size === z && w.joinedAt !== undefined && w.adopted !== true) {
        const g = by.get(w.askedAt)
        if (g === undefined) by.set(w.askedAt, [w.joinedAt])
        else g.push(w.joinedAt)
      }
    let sum = 0
    let gaps = 0
    for (const g of by.values())
      if (g.length > 1) {
        sum += Math.max(...g) - Math.min(...g)
        gaps += g.length - 1
      }
    return (this.spreads[z] = gaps > 0 ? sum / gaps : (this.sizes[z]!.spreadMs ?? 0))
  }
  /**
   * When each worker asked and not joined is due: its warm-up from its ask, and a spread after the one of its
   * size before it, as a CI queue lets them in one after another.
   */
  private dues(): Float64Array {
    const due = new Float64Array(this.workers.length)
    const last = new Float64Array(this.sizes.length).fill(-Infinity)
    for (const w of this.workers) {
      if (w.joinedAt !== undefined || w.leftAt !== undefined) continue
      const z = w.size
      const d = Math.max(w.askedAt + this.warm(z), last[z]! + this.spread(z))
      // past it, as late again as it is: due the next tick, each tick was planned again until it joined
      // (main's Macs join a minute past a 20 s warm-up). Those of its size asked after it join after it, as
      // a CI queue lets them in.
      due[w.ix] = d > this.t ? d : this.t + Math.max(1, this.t - d)
      last[z] = due[w.ix]!
    }
    return due
  }
  /**
   * When a worker of size `z` asked at `ask` joins (`at`), and the same counting it asked (`join`): its
   * warm-up, and a spread after the last of its size asked no later, waiting before it.
   */
  private queue(due: Float64Array): {
    at(z: number, ask: number): number
    join(z: number, ask: number): number
  } {
    const asks: [ask: number, join: number][][] = this.sizes.map(() => [])
    for (const w of this.workers)
      if (w.joinedAt === undefined && w.leftAt === undefined)
        asks[w.size]!.push([w.askedAt, due[w.ix]!])
    const at = (z: number, ask: number): number => {
      let m = -Infinity
      for (const [a, j] of asks[z]!) if (a <= ask + 1e-9 && j > m) m = j
      return Math.max(ask + this.warm(z), m + this.spread(z))
    }
    return {
      at,
      join: (z, ask) => {
        const j = at(z, ask)
        asks[z]!.push([ask, j])
        return j
      },
    }
  }
  /** What `w`'s tasks use: as measured where it was, else as planned. A task's pace is its worker's. */
  private loadUse(w: Worker): number {
    let s = 0
    for (const j of w.run) s += Number.isNaN(this.cUse[j]!) ? this.cEst[j]! : this.cUse[j]!
    for (const j of w.reserved) s += this.cEst[j]!
    return s
  }
  private loadEst(w: Worker, extra = 0): number {
    let s = extra
    for (const j of w.run) s += this.cEst[j]!
    for (const j of w.reserved) s += this.cEst[j]!
    return s
  }
  /** Its expected rest: the lognormal with its mean and spread, given it ran this long. */
  private rem(j: number): number {
    // it holds its cores until it ends: no sooner than the clock's next tick
    return Math.max(1, this.rest(j))
  }
  private rest(j: number): number {
    const e = this.est(j)
    const a = this.progress[j]!
    const sd = this.sdOf(j)
    if (sd > 0 && a > 0 && e > 0) {
      const s2 = Math.log(1 + (sd / e) ** 2)
      const sg = Math.sqrt(s2)
      const mu = Math.log(e) - s2 / 2
      const surv = Phi((mu - Math.log(a)) / sg)
      if (surv > 0) return Math.max(0, (e * Phi((mu + s2 - Math.log(a)) / sg)) / surv - a)
    }
    // past its mean with no spread known: as long again as it ran (the most uncertain guess)
    return e - a > 0 ? e - a : Math.max(e, a)
  }
  /** Running past its time with no spread known: its rest is the guess `rest` makes. */
  private overrun(i: number): boolean {
    return this.state[i] === RUNNING && this.sdOf(i) <= 0 && this.progress[i]! >= this.est(i)
  }
  private live(): Worker[] {
    return this.workers.filter((w) => w.leftAt === undefined)
  }
  private ask(z: number, cores = this.sizes[z]!.cores, adopted = false): number {
    this.workers.push({
      ix: this.workers.length,
      size: z,
      cores,
      askedAt: this.t,
      ...(adopted ? { adopted } : {}),
      run: new Set(),
      reserved: [],
    })
    return this.workers.length - 1
  }

  /**
   * The forecast: each task's expected chain after it (`tail`), and the end
   * the facts allow with no decision's delay in it (`D`): every task as soon
   * as its upstreams, from the first moment a worker of its platform could
   * run, done tasks at what they took.
   */
  private forecast(): { D: number; Dv: number } {
    const { n, order, dOff, dArr, kOff, kArr, E, S2, tail, tv, efs, state } = this
    const t = this.t
    const ran: number[] = []
    for (let i = 0; i < n; i++)
      if (state[i] === RUNNING && this.kms[i] == null) ran.push(this.progress[i]!)
    this.runningRan = ran.sort((a, b) => b - a)
    this.uMean = NaN
    for (let i = 0; i < n; i++)
      if (state[i] !== DONE) {
        // a task holds its cores while it runs: it ends no sooner than the clock's next tick (with nothing
        // measured yet, its estimate is 0)
        E[i] = Math.max(1, this.est(i))
        S2[i] = this.sdOf(i) ** 2
      }
    for (let x = n - 1; x >= 0; x--) {
      const i = order[x]!
      let m = 0
      let v = 0
      for (let q = kOff[i]!; q < kOff[i + 1]!; q++) {
        const k = kArr[q]!
        // the longest chain after it carries its spread
        if (tail[k]! > m) {
          m = tail[k]!
          v = tv[k]!
        }
      }
      // a probe's hit not yet handed over: the chain after it still waits on its upstreams
      const h = this.unhanded(i)
      tail[i] = h ? m : E[i]! + this.aft[i]! + m
      tv[i] = h ? v : S2[i]! + v
    }
    const { avail, firstRun, sizePlat } = this
    const due = this.dues()
    avail.fill(Infinity)
    for (let z = 0; z < this.sizes.length; z++)
      if (this.sizes[z]!.max > 0)
        avail[sizePlat[z]!] = Math.min(avail[sizePlat[z]!]!, t + this.warm(z))
    for (const w of this.live())
      avail[sizePlat[w.size]!] = Math.min(
        avail[sizePlat[w.size]!]!,
        w.joinedAt ?? Math.max(t, due[w.ix]!),
      )
    for (let q = 0; q < this.platforms; q++) {
      // a fact replaces the forecast: the first join once it happened, else no sooner than now
      let j = Infinity
      for (const w of this.workers)
        if (sizePlat[w.size] === q && w.joinedAt !== undefined) j = Math.min(j, w.joinedAt)
      firstRun[q] = j < Infinity ? j : Math.max(firstRun[q] || avail[q]!, t)
    }
    let D = 0
    let Dv = 0
    // a task past its time with no spread known ends "as long again as it ran": a guess that moves the line each
    // decide it runs on. Its rest guessed is no slack a late ask may spend: the line ends it now (a past its time
    // took the line, and the ask of w -> e's worker, timed by it, slid each decide and e ended 20 s late)
    let over = false
    for (let i = 0; i < n && !over; i++) over = this.overrun(i)
    const e0 = (this.efs0 = over ? this.efsOver : efs)
    let line = 0
    for (let x = 0; x < n; x++) {
      const i = order[x]!
      let m = firstRun[this.plat[i]!]!
      // done where no worker may ever join (a dev server of no worker type, a hit): it waits for none
      if (m === Infinity && state[i] === DONE) m = 0
      let mv = 0
      for (let q = dOff[i]!; q < dOff[i + 1]!; q++)
        if (efs[dArr[q]!]! > m) {
          m = efs[dArr[q]!]!
          mv = this.efsV[dArr[q]!]!
        }
      const took =
        state[i] === DONE
          ? this.ranMs[i]!
          : state[i] === RUNNING && this.progress[i]! > 0
            ? this.progress[i]! + this.rem(i)
            : E[i]!
      const af = state[i] === DONE && this.timed[i] === 0 ? 0 : this.aft[i]!
      efs[i] = m + took + af
      this.efsV[i] = state[i] === DONE ? mv : mv + S2[i]!
      if (efs[i]! > D) {
        D = efs[i]!
        Dv = this.efsV[i]!
      }
      if (over) {
        let m0 = firstRun[this.plat[i]!]!
        for (let q = dOff[i]!; q < dOff[i + 1]!; q++) m0 = Math.max(m0, e0[dArr[q]!]!)
        // running past its time, it ends now: queued behind its worker's tasks, it began after m0
        e0[i] = (this.overrun(i) ? Math.max(t, m0 + this.progress[i]!) : m0 + took) + af
        line = Math.max(line, e0[i]!)
      }
    }
    this.line = over ? line : D
    return { D, Dv }
  }

  /**
   * Each task's cores as planned, with what a worker measures: a worker using
   * more than its tasks' estimates says spreads the excess over its unmeasured tasks, else over all.
   */
  private measured(fits: Fits): Float64Array {
    let cEst = this.cEst
    if (fits.load === undefined) return cEst
    for (const w of this.live()) {
      if (w.joinedAt === undefined) continue
      const m = fits.load(w.ix)
      let S = 0
      let u = 0
      for (const j of w.run) {
        S += cEst[j]!
        if (this.kms[j] == null) u++
      }
      if (m > S + 1e-9 && w.run.size > 0) {
        if (cEst === this.cEst) cEst = Float64Array.from(cEst)
        // none unmeasured: history was wrong of them all, each by its share
        if (u > 0) {
          for (const j of w.run) if (this.kms[j] == null) cEst[j] = cEst[j]! + (m - S) / u
        } else for (const j of w.run) cEst[j] = (cEst[j]! * m) / S
      }
    }
    return cEst
  }
  /** A restart's order: each task's start drawn `u` of the way into its slack, never before an upstream's. */
  private drawKeys(u: Float64Array, D: number): Float64Array {
    const { n, state, tail, E, dOff, dArr, order } = this
    const key = new Float64Array(n)
    for (let x = 0; x < n; x++) {
      const i = order[x]!
      if (state[i] === DONE) continue
      const es = this.efs[i]! - E[i]!
      let k = es + u[i]! * Math.max(0, D - tail[i]! - es)
      for (let q = dOff[i]!; q < dOff[i + 1]!; q++) k = Math.max(k, key[dArr[q]!]!)
      key[i] = k
    }
    return key
  }
  private plan3(
    t: number,
    D: number,
    fits: Fits,
    extra: readonly number[] = [],
    eager = false,
    soon = false,
    Dv = 0,
    key?: Float64Array,
    late = false,
  ): Plan {
    const { n, state, tail, E, dOff, dArr, plat, order } = this
    const cEst = this.measured(fits)
    // the widest worker each platform may have: a size the run may ask, or one online (a size of `max` 0, as with no
    // adapter, only by a worker that joined on its own)
    const widest = new Float64Array(this.platforms)
    const narrowest = new Float64Array(this.platforms).fill(Infinity)
    const counts = (p: number, cores: number): void => {
      widest[p] = Math.max(widest[p]!, cores)
      narrowest[p] = Math.min(narrowest[p]!, cores)
    }
    for (let z = 0; z < this.sizes.length; z++)
      if (this.sizes[z]!.max > 0) counts(this.sizePlat[z]!, this.sizes[z]!.cores)
    const online = this.live()
    for (const w of online) counts(this.sizePlat[w.size]!, w.cores)
    interface Slot {
      readonly plat: number
      readonly size: number
      readonly cores: number
      readonly joinAt: number
      /** Held from (ms): now for a live one, its ask for a new one. */
      readonly from: number
      /** Its room over time: load on [T[k], T[k+1]). */
      readonly T: number[]
      readonly L: number[]
      /** Per load threshold, where the load reaches it, as sorted disjoint runs [starts, ends): a task too wide
       * for that load skips a run in one step. Made on first use, kept as tasks are taken. */
      runs?: Map<number, [number[], number[]]>
      first: number
      /** How much later its first task may be ready: the spread of a guessed ready time (asked by it, as `askAt`). */
      guess?: number
      /** Its place in byPlat, which runs from the latest profile end to the soonest. */
      o?: number
      readonly w?: Worker
      /** Which worker it is: a live one's index; -1 - k the k-th asked now; -1e6 - k the k-th asked by the plan. */
      tag?: number
      /** Its running tasks whose ends are uncertain: what a task after them may wait for. */
      unc?: { F: number; sd: number; c: number; i: number }[]
      /** The tasks on it, running or placed: what a task overfilling it stretches. */
      mem?: number[]
      /** Tasks placed on it whose ready time has spread: what a task before them risks delaying. */
      res?: {
        K: number
        m: number
        sd: number
        c: number
        Fk: number
        tk: number
        ek: number
        vk: number
        /** The cores its upstream frees on this worker when its guessed end comes: what it is ready with. */
        fc: number
      }[]
    }
    const slots: Slot[] = []
    const byPlat: Slot[][] = Array.from({ length: this.platforms }, () => [])
    const count = Array.from({ length: this.sizes.length }, () => 0)
    // keep byPlat from the latest profile end to the soonest (stable)
    const lift = (s: Slot): void => {
      const o = byPlat[s.plat]!
      // an idle worker's profile ends now, however long ago it joined: a tie keeps the order joined
      const e = Math.max(t, s.T[s.T.length - 1]!)
      let k = s.o!
      while (k > 0 && Math.max(t, o[k - 1]!.T[o[k - 1]!.T.length - 1]!) < e) {
        o[k] = o[k - 1]!
        o[k]!.o = k
        k--
      }
      o[k] = s
      s.o = k
    }
    const add = (s: Slot): Slot => {
      s.runs = new Map()
      slots.push(s)
      const o = byPlat[s.plat]!
      s.o = o.length
      o.push(s)
      lift(s)
      count[s.size]!++
      return s
    }
    const slotOf = new Map<Worker, Slot>()
    const due = this.dues()
    const q = this.queue(due)
    for (const w of this.live()) {
      const joinAt = w.joinedAt ?? Math.max(due[w.ix]!, t + 1)
      slotOf.set(
        w,
        add({
          plat: this.sizePlat[w.size]!,
          size: w.size,
          cores: w.cores,
          joinAt,
          from: t,
          T: [joinAt],
          L: [0],
          first: Infinity,
          w,
          tag: w.ix,
        }),
      )
    }
    let xk = 0
    for (let z = 0; z < extra.length; z++)
      for (let k = 0; k < extra[z]!; k++) {
        const joinAt = q.join(z, t)
        add({
          plat: this.sizePlat[z]!,
          size: z,
          cores: this.sizes[z]!.cores,
          joinAt,
          from: t,
          T: [joinAt],
          L: [0],
          first: Infinity,
          tag: -1 - xk++,
        })
      }
    const fits1 = (s: Slot, load: number, c: number): boolean =>
      load < s.cores - 1e-9 && load + Math.min(c, s.cores) < s.cores + 1 - 1e-9
    // the soonest start from r with room for c cores for d ms (stretched by what overfills)
    // the load at which a task of c cores no longer fits (fits1)
    const thr = (s: Slot, c: number): number =>
      Math.min(s.cores, s.cores + 1 - Math.min(c, s.cores)) - 1e-9
    const runsOf = (s: Slot, h: number): [number[], number[]] | undefined => {
      if (s.runs === undefined) return undefined
      let x = s.runs.get(h)
      if (x === undefined) {
        const Rs: number[] = []
        const Re: number[] = []
        const { T, L } = s
        for (let k = 0; k < T.length - 1; k++)
          if (L[k]! >= h) {
            if (Re.length > 0 && Re[Re.length - 1]! >= T[k]!) Re[Re.length - 1] = T[k + 1]!
            else {
              Rs.push(T[k]!)
              Re.push(T[k + 1]!)
            }
          }
        x = [Rs, Re]
        s.runs.set(h, x)
      }
      return x
    }
    // a task wider than the worker, ready now: on the whole cores free now, as many times as long as it is
    // short of its cores, when that ends sooner than the worker whole later (a gap planned later moves as tasks end)
    const soonest = (s: Slot, r: number, c: number, e: number, pad = 0): [number, number] => {
      const a = soonest1(s, r, c, e, pad)
      const S = Math.max(r, s.joinAt)
      if (c <= s.cores || S > t + 1e-6) return a
      const { T, L } = s
      const k = at(T, S)
      const f = Math.floor(s.cores - L[k]! + 1e-9)
      if (f < 1) return a
      const d = e * (c / f)
      if (S + d >= a[0] + a[1]) return a
      for (let j = k + 1; j < T.length && T[j]! < S + d + pad; j++)
        if (L[j]! > s.cores - f + 1e-9) return a
      return [S, d]
    }
    const soonest1 = (s: Slot, r: number, c: number, e: number, pad: number): [number, number] => {
      const { T, L } = s
      let S = Math.max(r, s.joinAt)
      const R = runsOf(s, thr(s, c))
      if (R !== undefined) {
        const [Fs, Fe] = R
        // it fits wherever the slot is not full: only a full run can push it later
        let q = Fe.length === 0 ? 0 : at(Fe, S)
        if (q < Fe.length && Fe[q]! <= S) q++
        for (;;) {
          if (q < Fs.length && Fs[q]! <= S) {
            S = Fe[q++]!
            continue
          }
          const d = e * Math.max(1, (L[at(T, S)]! + c) / s.cores)
          if (q < Fs.length && Fs[q]! < S + d + pad) {
            S = Fe[q++]!
            continue
          }
          return [S, d]
        }
      }
      let k = at(T, S)
      for (;;) {
        const d = e * Math.max(1, (L[k]! + c) / s.cores)
        let ok = true
        for (let j = k; j < T.length && (j === k || T[j]! < S + d + pad); j++)
          if (!fits1(s, L[j]!, c)) {
            if (j + 1 >= T.length) return [Infinity, 0]
            S = T[j + 1]!
            k = j + 1
            ok = false
            break
          }
        if (ok) return [S, d]
      }
    }
    // c more cores on [S, F)
    const bump = (T: number[], L: number[], S: number, F: number, c: number): [number, number] => {
      const cut = (x: number): number => {
        const k = at(T, x)
        if (T[k] === x) return k
        T.splice(k + 1, 0, x)
        L.splice(k + 1, 0, L[k]!)
        return k + 1
      }
      const a = cut(S)
      const b = cut(F)
      for (let k = a; k < b; k++) L[k]! += c
      return [a, b]
    }
    const take = (s: Slot, S: number, F: number, c: number): void => {
      const { T, L } = s
      const [a, b] = bump(T, L, S, F, c)
      if (s.o !== undefined) lift(s)
      if (s.runs === undefined) return
      for (const [h, [Fs, Fe]] of s.runs)
        for (let k = a; k < b; k++) {
          if (L[k]! < h) continue
          let x = T[k]!
          let y = T[k + 1]!
          while (k + 1 < b && L[k + 1]! >= h) y = T[++k + 1]!
          // merge with the runs it touches
          // a gap no task fits (shorter than the shortest left) is no gap
          let q = Fe.length === 0 ? 0 : at(Fe, x)
          if (Fe.length > 0 && Fe[q]! < x) q++
          let u = q
          while (u < Fs.length && Fs[u]! <= y) {
            x = Math.min(x, Fs[u]!)
            y = Math.max(y, Fe[u]!)
            u++
          }
          Fs.splice(q, u - q, x)
          Fe.splice(q, u - q, y)
        }
    }
    // core-ms slot s is held: from its ask (or now) to its last end, an idle gap longer than a warm-up costing a warm-up
    const holdOf = (s: Slot, T: readonly number[], L: readonly number[]): number => {
      // one the plan may ask later is asked a warm-up before its first work: nothing held before
      const later = s.tag !== undefined && s.tag < 0 && s.tag > -1e5
      if (T.length === 1)
        return later
          ? 0
          : s.w === undefined || s.w.joinedAt === undefined
            ? (s.joinAt - s.from) * s.cores
            : 0
      let h = s.joinAt > s.from ? s.joinAt - s.from : 0
      let idleFrom = Math.max(s.from, s.joinAt)
      if (later) {
        let k = 0
        while (k < T.length - 1 && L[k]! <= 1e-9) k++
        h = this.warm(s.size)
        idleFrom = T[k]!
      }
      for (let k = 0; k < T.length - 1; k++)
        if (L[k]! > 1e-9) {
          if (idleFrom < T[k]!) h += Math.min(T[k]! - idleFrom, this.warm(s.size))
          h += T[k + 1]! - T[k]!
          idleFrom = T[k + 1]!
        }
      return h * s.cores
    }
    // what a task on [S, F) adds to it
    const addedHold = (s: Slot, S: number, F: number, c: number): number => {
      const { T, L } = s
      const last = T.length - 1
      // the profile before the last busy stretch ending by S, and after the first starting at F, holds the same
      let k0 = at(T, S) - 1
      while (k0 >= 0 && L[k0]! <= 1e-9) k0--
      const later = s.tag !== undefined && s.tag < 0 && s.tag > -1e5
      if (last === 0 || (k0 < 0 && later)) {
        const T2 = T.slice()
        const L2 = L.slice()
        bump(T2, L2, S, F, c)
        return holdOf(s, T2, L2) - holdOf(s, T, L)
      }
      const ks = k0 + 1
      const from = k0 < 0 ? Math.max(s.from, s.joinAt) : T[ks]!
      let k1 = at(T, F)
      if (T[k1]! < F) k1++
      while (k1 < last && L[k1]! <= 1e-9) k1++
      const e1 = Math.min(k1 + 1, last)
      const part = (T: readonly number[], L: readonly number[]): number => {
        let h = 0
        let idleFrom = from
        for (let k = 0; k < T.length - 1; k++)
          if (L[k]! > 1e-9) {
            if (idleFrom < T[k]!) h += Math.min(T[k]! - idleFrom, this.warm(s.size))
            h += T[k + 1]! - T[k]!
            idleFrom = T[k + 1]!
          }
        return h
      }
      const Tw = T.slice(ks, e1 + 1)
      const Lw = L.slice(ks, e1 + 1)
      const before = part(Tw, Lw)
      bump(Tw, Lw, S, F, c)
      return (part(Tw, Lw) - before) * s.cores
    }
    const fin = new Float64Array(n)
    // when its dependants may start: its cores' end and what its end waits past them
    const own = (i: number): number =>
      fin[i]! + (state[i] === DONE && this.timed[i] === 0 ? 0 : this.aft[i]!)
    // a hit not yet handed over is handed over after its upstreams: what waits on it waits on theirs. Once a
    // plan: upstreams are placed before what waits on them, as for a task's own deps.
    const thru = new Float64Array(n).fill(-1)
    const walk: number[] = []
    const out = (i: number): number => {
      if (!this.unhanded(i)) return own(i)
      walk.push(i)
      while (walk.length > 0) {
        const v = walk[walk.length - 1]!
        const before = walk.length
        if (thru[v]! < 0)
          for (let q = dOff[v]!; q < dOff[v + 1]!; q++) {
            const d = dArr[q]!
            if (this.unhanded(d) && thru[d]! < 0) walk.push(d)
          }
        if (walk.length > before) continue
        walk.pop()
        if (thru[v]! >= 0) continue
        let m = own(v)
        for (let q = dOff[v]!; q < dOff[v + 1]!; q++) {
          const d = dArr[q]!
          const o = this.unhanded(d) ? thru[d]! : own(d)
          if (o > m) m = o
        }
        thru[v] = m
      }
      return thru[i]!
    }
    const st = new Float64Array(n).fill(-1)
    const on: (Slot | undefined)[] = Array.from({ length: n })
    let end = t
    let crowd = 0
    let open = 0
    const todo: number[] = []
    for (let x = 0; x < n; x++) {
      const i = order[x]!
      if (state[i] === DONE) {
        fin[i] = this.doneAt[i]!
        continue
      }
      open++
      if (state[i] === RUNNING && this.onWorker[i]! >= 0) {
        const w = this.workers[this.onWorker[i]!]!
        const f = t + this.rem(i) * Math.max(1, this.loadUse(w) / w.cores)
        fin[i] = f
        const s = slotOf.get(w)
        if (s !== undefined) take(s, t, f, cEst[i]!)
        if (s !== undefined) {
          st[i] = t
          ;(s.mem ??= []).push(i)
          const sd = this.sdOf(i)
          if (sd > 0) (s.unc ??= []).push({ F: f, sd, c: cEst[i]!, i })
        }
        if (f + this.aft[i]! > end) end = f + this.aft[i]!
        open--
        continue
      }
      todo.push(i)
    }
    // the latest start first; upstreams before (a longer tail), the graph's order on ties
    const pos = new Int32Array(n)
    for (let x = 0; x < n; x++) pos[order[x]!] = x
    // one the run has not handed over though nothing it waits for is open (a probe or a save still out), and
    // what waits on it: placed after the rest, so a guess at when it comes keeps no handed task from its room
    const wait = new Uint8Array(n)
    if (this.gated)
      for (let x = 0; x < n; x++) {
        const i = order[x]!
        if (state[i] !== BLOCKED || this.handed[i] === 1) continue
        let open = false
        let w = false
        for (let q = dOff[i]!; q < dOff[i + 1]!; q++) {
          const d = dArr[q]!
          if (wait[d] === 1) w = true
          else if (state[d] !== DONE) open = true
        }
        if (w || !open) wait[i] = 1
      }
    if (key === undefined)
      todo.sort((a, b) => wait[a]! - wait[b]! || tail[b]! - tail[a]! || pos[a]! - pos[b]!)
    else
      todo.sort(
        (a, b) =>
          wait[a]! - wait[b]! || key[a]! - key[b]! || tail[b]! - tail[a]! || pos[a]! - pos[b]!,
      )
    const asks: [number, number][] = []
    const askFor: number[] = []
    // the run's lateness a filler on s ending at F adds by delaying a task placed after it whose ready time is uncertain.
    // None on the worker asked for the task itself: what the plan placed there since waits for its room (a run a
    // third unmeasured asked a new worker each decide for one ready task, 1 to 3 ms of risk on each worker it had)
    const risk = (s: Slot, S: number, F: number, c: number, sj = 0, i = -1): number => {
      if (s.res === undefined || (i >= 0 && s.w?.for === i)) return 0
      let p = 0
      for (const q of s.res) {
        if (q.K < F - 1e-6) continue
        // an upstream here with a guessed end: what else the worker holds while the filler runs, as q may be
        // ready any moment and wants its upstream's cores and the rest (sim seed 283: a 1-core filler took the
        // room a 3-core task on the chain needed, and its worker came 20 s later)
        let m = 0
        if (q.fc > 0)
          for (let k = at(s.T, S); k < s.T.length && s.T[k]! < Math.min(F, q.K); k++)
            m = Math.max(m, s.L[k]!)
        if (Math.max(0, m - q.fc) + c + q.c <= s.cores + 1e-9) continue
        const sd = Math.sqrt(q.sd * q.sd + sj * sj)
        if (sd <= 0) continue
        const z = (F - q.m) / sd
        const d = (F - q.m) * Phi(z) + sd * phi(z)
        if (d <= 1e-6) continue
        const l0 = Math.max(0, clarkMean(q.Fk + q.tk - q.ek, q.vk, D, Dv) - D)
        p += Math.max(0, clarkMean(q.Fk + d + q.tk - q.ek, q.vk, D, Dv) - D) - l0
      }
      return p
    }
    // the run's lateness c more cores on [S, F) add by stretching the tasks already on s: past its cores, every
    // task there runs slower (the sim's and a machine's sharing), and one on the critical path ends the run later.
    // Only one running or started now, or any while c starts now, as it cannot be moved again then: one the plan
    // starts later is planned again then, beside what runs. On a
    // worker asked now, a task starting as it joins counts those starting with it: the ask is made now, and
    // two that fit on one by history's cores but stretch each other's run past its end need two (blog's vx PR:
    // 93.0 s on two smalls, 90.1 s asking the third at once)
    const co = (s: Slot, S: number, F: number, c: number): number => {
      if (s.mem === undefined) return 0
      const from = s.w === undefined && S <= s.joinAt + 1e-6 ? s.joinAt : t
      const { T, L } = s
      let over = false
      for (let k = at(T, S); k < T.length - 1 && T[k]! < F && !over; k++)
        over = L[k]! + c > s.cores + 1e-9
      if (!over) return 0
      let p = 0
      for (const j of s.mem) {
        if (st[j]! > from + 1e-6 && S > t + 1e-6) continue
        const a = Math.max(S, st[j]!)
        const b = Math.min(F, fin[j]!)
        if (b <= a + 1e-6) continue
        let lost = 0
        for (let k = at(T, a); k < T.length - 1 && T[k]! < b; k++) {
          const l = L[k]!
          if (l + c <= s.cores + 1e-9) continue
          const w = Math.min(b, T[k + 1]!) - Math.max(a, T[k]!)
          if (w > 0) lost += w * (Math.min(1, s.cores / l) - s.cores / (l + c))
        }
        if (lost <= 1e-6) continue
        const f = fin[j]! + tail[j]! - E[j]! - D
        p += Math.max(0, f + lost) - Math.max(0, f)
      }
      return p
    }
    // a start at S on s, expected: past the running tasks it waits for, whose ends are uncertain, and its upstream's
    const expStart = (
      s: Slot,
      S: number,
      c: number,
      r: number,
      rsd: number,
      rd: number,
    ): number => {
      let m = S
      let v = 0
      let late = false
      if (s.unc !== undefined)
        for (const q of s.unc) {
          // its upstream's end is its ready time's spread, counted once, below
          if (q.i === rd || q.F > S + 1e-6 || q.F < S - 4 * q.sd || c + q.c <= s.cores + 1e-9)
            continue
          const m2 = clarkMean(m, v, q.F, q.sd * q.sd)
          late = true
          v = Math.max(v, q.sd * q.sd)
          m = m2
        }
      if (!late) return S
      if (rsd > 0 && r >= S - 4 * rsd) m = clarkMean(m, v, r, rsd * rsd)
      return Math.max(S, m)
    }
    for (const i of todo) {
      let r = t
      let rd = -1
      for (let x = dOff[i]!; x < dOff[i + 1]!; x++) {
        const d = dArr[x]!
        const o = out(d)
        if (o > r) {
          r = o
          rd = d
        }
      }
      const c = cEst[i]!
      const e = E[i]!
      // the spread of when its upstream still running ends
      const rsd = rd >= 0 && state[rd] === RUNNING ? this.sdOf(rd) : 0
      const p = plat[i]!
      // never on fewer cores than it uses while its platform has a size with as many, unless pinned to a worker
      // (it reads files left there): no new worker may take it (M, 2026-12-06: "a task can never run on smaller cpu")
      let pinned = fits.size !== undefined
      // the widest it may run on: where the widest refuse it (a retry's own worker, one whose memory it filled),
      // counted by them it had nowhere to go
      const tight = c > narrowest[p]! + 1e-9
      let most = tight ? 0 : widest[p]!
      for (let z = 0; z < this.sizes.length && (pinned || tight); z++) {
        if (this.sizePlat[z] !== p || fits.size?.(i, z) === false) continue
        pinned = false
        // one more of it may come: with all of them online, only those that take it count, below
        if (tight && this.sizes[z]!.max > online.reduce((k, w) => k + (w.size === z ? 1 : 0), 0))
          most = Math.max(most, this.sizes[z]!.cores)
      }
      if (tight && most < widest[p]! - 1e-9)
        for (const w of online)
          if (w.cores > most && this.sizePlat[w.size] === p && fits.on?.(i, w.ix, false) !== false)
            most = w.cores
      const wide = (cores: number): boolean => pinned || cores >= Math.min(c, most) - 1e-9
      let bs: Slot | undefined
      let bS = Infinity
      let bK = Infinity
      let bF = Infinity
      let bX = Infinity
      let bL = Infinity
      // what its place there stretches the tasks already there by
      let bC = 0
      // how much ending at F is expected to end the run late: E[max(its path, the run's end)] − E[the run's end]
      const sdi = this.sdOf(i)
      const pathV = sdi * sdi + Math.max(0, this.tv[i]! - sdi * sdi)
      const lf = D - tail[i]! + e
      // only a worker free when it is ready: waiting behind an unrelated task is a dependency the graph does not
      // have (M, 2026-12-06: "we create fake blockers"); relaxed below when no worker can be had by then. A task
      // whose history keeps exactly (no spread; a pace learned is in its time) with at least its own time of slack may
      // wait: twice as long it still does not end the run
      const exact = this.kms[i] != null && pathV <= 0
      const slack = D - (this.efs[i]! - E[i]! - this.aft[i]! + tail[i]!)
      let strict = !exact || slack < e - 1e-6
      // its worker asked by its ready time, else by its latest start, so a worker the plan asks later for another
      // task can take it too; with just its own time of slack, by its ready time: a late ask spends that slack
      // a late plan asks by its latest start a known task's worker whose ready time cannot move earlier. Both against
      // the line, which counts no rest guessed of a task past its time
      const ls = this.line - tail[i]!
      const askBy =
        !exact ||
        ((!late || state[i] !== READY) && ls - (this.efs0[i]! - E[i]! - this.aft[i]!) <= e + 1e-6)
          ? r
          : Math.max(r, ls)
      // ready on an upstream no history measured: its end a guess, as likely a spread later as sooner. Asked by
      // its ready time, a worker that joins on the guess waits joined, held whole, while the guess moves (a run a
      // third unmeasured held up to 4.1% more than main); a spread later when its slack covers that, which only slack pays
      const guess = rd >= 0 && this.kms[rd] == null && rsd > 0 && lf - e - r >= rsd ? rsd : 0
      const later = askBy === r ? guess : 0
      const lateBy = (F: number): number =>
        pathV > 0 || Dv > 0
          ? Math.max(0, clarkMean(F + tail[i]! - e, pathV, D, Dv) - D)
          : Math.max(0, F - lf)
      // a joined or asked worker it may run on, or one the plan would ask of a size it may ask for
      // a worker is as wide as its size: measured below it (its machine busy besides), no new one of that size has more
      const allowed = (s: Slot): boolean =>
        wide(Math.max(s.cores, this.sizes[s.size]!.cores)) &&
        (s.w !== undefined
          ? fits.on === undefined || fits.on(i, s.w.ix, false)
          : fits.size === undefined || fits.size(i, s.size))
      // a joined worker that cannot take it now (its memory taken): from when one of its tasks ends
      const refusedNow = (s: Slot, K: number): boolean =>
        K <= t + 1e-6 &&
        s.w?.joinedAt !== undefined &&
        fits.on !== undefined &&
        !fits.on(i, s.w.ix, true)
      const consider = (s: Slot): void => {
        if (!allowed(s)) return
        let [K, d] = soonest(s, r, c, e)
        if (refusedNow(s, K)) {
          // which of its tasks holds the memory is not known: once they all end
          if (s.T[s.T.length - 1]! > t + 1e-6)
            [K, d] = soonest(s, Math.max(r, s.T[s.T.length - 1]!), c, e)
          // idle and refusing it now (it lacks files left on another): nothing ends there that lets it in, so not while
          // another online takes it; planned here, neither started it and the run waited for good
          else if (
            byPlat[p]!.some(
              (o) => o !== s && o.w?.joinedAt != null && allowed(o) && !refusedNow(o, t),
            )
          )
            return
        }
        if (K === Infinity) return
        if (strict && K > Math.max(r, t, s.joinAt) + 1e-6) return
        const S = K
        // its expected start there: past the uncertain ends it waits for
        const xs = expStart(s, S, c, r, rsd, rd) - S
        const F = K + d + xs
        // in time: the one it adds least held time to, then the soonest end; late: the soonest end
        const sc = co(s, S, F, c)
        const lt = lateBy(F) + risk(s, S, F, c, sdi, i) + sc
        const X = !soon ? (lt <= 1e-6 ? addedHold(s, S, F, c) : Infinity) : 0
        const bOn = bL <= 1e-6
        const on = lt <= 1e-6
        // on a tie, the worker the last plan had it on: a plan followed is not remade
        const kept = s.w !== undefined && this.planned[i] === s.w.ix
        if (
          bs === undefined ||
          (on && !bOn) ||
          (on &&
            bOn &&
            (X < bX - 1e-6 || (X <= bX + 1e-6 && (F < bF - 1e-6 || (F <= bF + 1e-6 && kept))))) ||
          (!on &&
            !bOn &&
            (lt < bL - 1e-6 ||
              (lt <= bL + 1e-6 &&
                (F < bF - 1e-6 ||
                  (F <= bF + 1e-6 && s.T[s.T.length - 1]! > bs.T[bs.T.length - 1]!)))))
        ) {
          bs = s
          bS = S
          bK = K
          bF = F
          bX = X
          bL = lt
          bC = sc
        }
      }
      // a slot that runs it from r unstretched (and, in time, adds nothing held): nothing ends it sooner
      const l0 = lateBy(r + e)
      const ext0 = !soon && l0 <= 1e-6
      const now = (s: Slot): boolean => {
        if (s.joinAt > r) return false
        const { T, L } = s
        let k = at(T, r)
        if (L[k]! + c > s.cores + 1e-9) return false
        const end = r + e
        const R = runsOf(s, thr(s, c))
        if (R !== undefined) {
          const [Fs, Fe] = R
          let q = Fe.length === 0 ? 0 : at(Fe, r)
          if (q < Fe.length && Fe[q]! <= r) q++
          if (q < Fs.length && Fs[q]! < end) return false
        } else
          for (; k < T.length && (T[k]! < end || T[k]! <= r); k++)
            if (!fits1(s, L[k]!, c)) return false
        // unstretched to its end, not only as it starts
        for (let j = at(T, r); j < T.length - 1 && T[j]! < end; j++)
          if (L[j]! + c > s.cores + 1e-9) return false
        if (!allowed(s) || refusedNow(s, r)) return false
        if (ext0 && addedHold(s, r, end, c) > 1e-6) return false
        if (risk(s, r, end, c, sdi, i) > 1e-6) return false
        if (expStart(s, r, c, r, rsd, rd) > r + 1e-6) return false
        return true
      }
      {
        // the slot the last plan had it on first: a plan followed is not remade
        const ks = this.planned[i]!
        const kw = ks >= 0 ? this.workers[ks] : undefined
        let kslot = kw === undefined ? undefined : slotOf.get(kw)
        if (kslot !== undefined && (kslot.plat !== p || !now(kslot))) kslot = undefined
        // else the first such from the latest profile end: the busiest, which a tie prefers
        if (kslot === undefined)
          for (const s of byPlat[p]!)
            if (now(s)) {
              kslot = s
              break
            }
        if (kslot !== undefined) {
          bs = kslot
          bS = r
          bK = r
          bF = r + e
          bX = 0
          bL = l0
        } else for (const s of byPlat[p]!) consider(s)
      }
      // free now only by slowing what runs there past the run's end: room soon after may end the run sooner
      if (bC > 1e-6) {
        strict = false
        for (const s of byPlat[p]!) consider(s)
      }
      // no worker runs it the moment it is ready: a new one does when it can join by then, else it waits for room
      if (bs === undefined) {
        strict = false
        let joins = false
        for (let z = 0; z < this.sizes.length; z++)
          if (
            this.sizePlat[z] === p &&
            count[z]! < this.sizes[z]!.max &&
            t + this.lead(z) <= r + 1e-6
          )
            joins = true
        // none joins by then: it waits for room behind what runs, but in a late plan a known ready task takes a
        // worker of its own, asked by its latest start
        if (!joins && !(late && exact && state[i] === READY))
          for (const s of byPlat[p]!) consider(s)
      }
      if (bL > 1e-6 || (eager && bF > r + e + 1e-6)) {
        // a new worker: asked the slowest warm-up seen before it is needed, no sooner than now
        let bz = -1
        let zF = Infinity
        let zC = Infinity
        for (let z = 0; z < this.sizes.length; z++) {
          if (this.sizePlat[z] !== p || count[z]! >= this.sizes[z]!.max) continue
          if (fits.size !== undefined && !fits.size(i, z)) continue
          if (!wide(this.sizes[z]!.cores)) continue
          const ez = e * Math.max(1, c / this.sizes[z]!.cores)
          const a = this.askAt(z, t, r + later, askBy + later, ls)
          const F = Math.max(r, q.at(z, a)) + ez
          const cc = this.sizes[z]!.cores * (this.warm(z) + ez)
          if (F < zF - 1e-6 || (F <= zF + 1e-6 && cc < zC)) {
            bz = z
            zF = F
            zC = cc
          }
        }
        if (
          bz >= 0 &&
          (lateBy(zF) < bL - 1e-6 || (lateBy(zF) <= bL + 1e-6 && zF < bF - 1e-6 && eager))
        ) {
          const ez = e * Math.max(1, c / this.sizes[bz]!.cores)
          const ask = this.askAt(bz, t, r + later, askBy + later, ls)
          const joinAt = q.join(bz, ask)
          const s = add({
            plat: p,
            size: bz,
            cores: this.sizes[bz]!.cores,
            joinAt,
            from: ask,
            T: [joinAt],
            L: [0],
            first: Infinity,
            tag: -1e6 - asks.length,
          })
          asks.push([bz, ask])
          askFor.push(i)
          bs = s
          bC = 0
          bS = Math.max(r, joinAt)
          bK = Infinity
          bF = bS + ez
        }
      }
      if (bs === undefined) continue
      {
        // a task whose ready time has spread, placed as soon as ready: a task before it risks delaying it
        // an upstream running past its time with no spread known ends "as long again as it ran": a guess, as
        // likely any moment as late, so as spread as it is long
        const guess = rd >= 0 && this.overrun(rd)
        const sd =
          rd >= 0 && bS <= r + 1e-6
            ? guess
              ? this.rest(rd)
              : Math.sqrt(state[rd] === RUNNING ? this.sdOf(rd) ** 2 : this.efsV[rd]!)
            : 0
        const sp = Math.sqrt(sd * sd + pathV + Dv)
        if (sp > 0 && clarkMean(bF + 3 * sp + tail[i]! - e, pathV, D, Dv) - D > 1e-6)
          (bs.res ??= []).push({
            K: bS,
            m: bS,
            sd,
            c,
            Fk: bF,
            tk: tail[i]!,
            ek: e,
            vk: pathV,
            fc: guess && this.onWorker[rd] === bs.w?.ix ? cEst[rd]! : 0,
          })
      }
      take(bs, bK < Infinity ? bK : bS, bF, c)
      ;(bs.mem ??= []).push(i)
      if (bS < bs.first) {
        bs.first = bS
        bs.guess = guess
      }
      fin[i] = bF
      st[i] = bS
      on[i] = bs
      open--
      crowd += bC
      if (bF + this.aft[i]! > end) end = bF + this.aft[i]!
    }
    const start: [number, number][] = []
    for (const i of todo)
      if (state[i] === READY && st[i]! >= 0 && st[i]! <= t + 1e-6) {
        const s = on[i]!
        if (
          s.w !== undefined &&
          s.w.joinedAt !== undefined &&
          (fits.on === undefined || fits.on(i, s.w.ix, true))
        )
          start.push([i, s.w.ix])
      }
    let held = 0
    for (const s of slots) held += holdOf(s, s.T, s.L)
    const next = new Map<Worker, number>()
    for (const s of slots) if (s.w !== undefined) next.set(s.w, s.first)
    const tags = new Float64Array(n).fill(NaN)
    for (const i of todo) if (on[i] !== undefined) tags[i] = on[i]!.tag!
    const firstX: number[] = []
    for (const s of slots)
      if (s.tag !== undefined && s.tag < 0 && s.tag > -1e5)
        firstX[-1 - s.tag] = s.first + (s.guess ?? 0)
    return { asks, start, next, end: open > 0 ? Infinity : end, crowd, held, tags, firstX, askFor }
  }

  /**
   * The rest of the run played forward in time, as a list schedule: each moment, the waiting tasks in order
   * of their latest start take the busiest worker with room; only the first that cannot start holds room
   * back (its reservation: the soonest a worker frees enough for it), and any other starts in a gap when it
   * ends before that reservation or leaves it room (EASY backfilling). A first waiting task that would end
   * the run late asks for a new worker, the slowest join seen before it is needed.
   */
  private plan4(t: number, D: number, fits: Fits, Dv = 0): Plan {
    const { n, state, tail, E, dOff, dArr, kOff, kArr, plat, order } = this
    const cEst = this.measured(fits)
    // when a slot's last running task ends: the one busy longest takes work first, the rest may leave
    const untilOf = (s: { run: number[] }): number => {
      let u = -Infinity
      for (let k = 0; k < s.run.length; k++) if (fin[s.run[k]!]! > u) u = fin[s.run[k]!]!
      return u
    }
    interface Slot {
      readonly plat: number
      readonly size: number
      readonly cores: number
      readonly joinAt: number
      readonly from: number
      readonly w?: Worker
      readonly tag: number
      load: number
      /** Tasks on it. */
      readonly run: number[]
      first: number
      /** Its place in the platform's open list (joined, not full), else -1. */
      oi: number
      busyFrom: number
      idleFrom: number
      held: number
      worked: boolean
      /** The task it was asked for, while that waits: others start on it only if they leave it room. */
      resv: number
      /** Cores freed in a reservation's walk. */
      fr: number
      /** The first task the plan gives it. */
    }
    const P = this.platforms
    const slots: Slot[] = []
    const openL: Slot[][] = Array.from({ length: P }, () => [])
    const pend: Slot[][] = Array.from({ length: P }, () => [])
    const count = Array.from({ length: this.sizes.length }, () => 0)
    const joinsH: [number, number][] = []
    // a class per whole core a task asks, up to the widest worker of its platform
    const K = new Int32Array(P)
    for (let z = 0; z < this.sizes.length; z++)
      K[this.sizePlat[z]!] = Math.max(K[this.sizePlat[z]!]!, Math.ceil(this.sizes[z]!.cores))
    for (const w of this.workers)
      K[this.sizePlat[w.size]!] = Math.max(K[this.sizePlat[w.size]!]!, Math.ceil(w.cores))
    const classOf = (i: number): number =>
      Math.max(0, Math.min(K[plat[i]!]!, Math.ceil(cEst[i]! - 1e-9)) - 1)
    // per platform, whether the plan may still ask for one of its sizes (kept as workers are added)
    const canAsk = new Uint8Array(P)
    const recount = (p: number): void => {
      canAsk[p] = 0
      for (let z = 0; z < this.sizes.length; z++)
        if (this.sizePlat[z] === p && count[z]! < this.sizes[z]!.max) canAsk[p] = 1
    }
    const add = (s: Slot): Slot => {
      slots.push(s)
      count[s.size]!++
      recount(s.plat)
      if (s.joinAt > t) {
        push(joinsH, [s.joinAt, slots.length - 1])
        pend[s.plat]!.push(s)
      }
      return s
    }
    const mk = (
      pl: number,
      size: number,
      cores: number,
      joinAt: number,
      from: number,
      tag: number,
      w?: Worker,
    ): Slot =>
      add({
        plat: pl,
        size,
        cores,
        joinAt,
        from,
        ...(w === undefined ? {} : { w }),
        tag,
        load: 0,
        run: [],
        first: Infinity,
        oi: -1,
        busyFrom: 0,
        idleFrom: Math.max(from, joinAt),
        held: 0,
        worked: false,
        resv:
          w?.for !== undefined && (state[w.for] === READY || state[w.for] === BLOCKED) ? w.for : -1,
        fr: 0,
      })
    const slotOf = new Map<Worker, Slot>()
    const dueAt = this.dues()
    const q = this.queue(dueAt)
    for (const w of this.live()) {
      const joinAt = w.joinedAt ?? Math.max(dueAt[w.ix]!, t + 1)
      slotOf.set(w, mk(this.sizePlat[w.size]!, w.size, w.cores, joinAt, t, w.ix, w))
    }
    const isFull = (s: Slot): boolean => s.load >= s.cores - 1e-9
    const fitsOn = (s: Slot, load: number, c: number): boolean =>
      load < s.cores - 1e-9 && load + Math.min(c, s.cores) < s.cores + 1 - 1e-9
    const openAdd = (s: Slot): void => {
      if (s.oi >= 0) return
      const o = openL[s.plat]!
      s.oi = o.length
      o.push(s)
    }
    const openDel = (s: Slot): void => {
      if (s.oi < 0) return
      const o = openL[s.plat]!
      const last = o.pop()!
      if (last !== s) {
        o[s.oi] = last
        last.oi = s.oi
      }
      s.oi = -1
    }
    // the plan's own order: latest start first, the graph's order on ties
    const pos = new Int32Array(n)
    for (let x = 0; x < n; x++) pos[order[x]!] = x
    // one key: the longest tail first, then the graph's order (below a microsecond)
    const prio = new Float64Array(n)
    for (let i = 0; i < n; i++) prio[i] = -tail[i]! + (pos[i]! * 1e-3) / (n + 1)
    const before = (a: number, b: number): boolean => prio[a]! < prio[b]!
    const ready: KeyHeap[][] = Array.from({ length: P }, (_, p) =>
      Array.from({ length: Math.max(1, K[p]!) }, () => new KeyHeap(prio)),
    )
    const triedBuf = new Uint8Array(Math.max(1, ...K))
    // each waiting task's latest start: one still waiting then takes a new worker if that ends it sooner
    const dlT = new Float64Array(n)
    const dlH = new KeyHeap(dlT)
    // per class, the shortest waiting: what a gap before a reservation takes when the first in order is too long
    // (made the first time a class needs it)
    const short: (KeyHeap | undefined)[][] = Array.from({ length: P }, (_, p) =>
      Array.from({ length: Math.max(1, K[p]!) }),
    )
    const shortOf = (p: number, k: number): KeyHeap => {
      let h = short[p]![k]
      if (h === undefined) {
        h = short[p]![k] = new KeyHeap(E)
        for (const i of ready[p]![k]!.h) if (st[i]! < 0) h.push(i)
      }
      return h
    }
    // a size of each platform the plan may still ask for: only then is a latest start worth an event
    for (let p = 0; p < P; p++) recount(p)
    const askable = (p: number): boolean => canAsk[p] === 1
    const enqueue = (i: number, x: number): void => {
      const p = plat[i]!
      const k = classOf(i)
      ready[p]![k]!.push(i)
      short[p]![k]?.push(i)
      if (askable(p)) {
        dlT[i] = Math.max(x, D - tail[i]!)
        dlH.push(i)
      }
    }
    // the first in order among the classes a free room of `room` cores may take
    const headOf = (p: number, room = Infinity): number => {
      const rs = ready[p]!
      let b = -1
      for (let k = 0; k < rs.length && k < room + 1 - 1e-9; k++) {
        const h = rs[k]!
        while (h.h.length > 0 && st[h.top()]! >= 0) h.pop()
        if (h.h.length > 0 && (b < 0 || before(h.top(), b))) b = h.top()
      }
      return b
    }
    const fin = new Float64Array(n)
    const st = new Float64Array(n).fill(-1)
    const rdy = new Float64Array(n)
    const on: (Slot | undefined)[] = Array.from({ length: n })
    const deps = new Int32Array(n)
    // ends: a min-heap of tasks by fin
    const endsH: number[] = []
    const epush = (i: number): void => {
      let k = endsH.push(i) - 1
      const f = fin[i]!
      while (k > 0) {
        const q = (k - 1) >> 1
        if (fin[endsH[q]!]! <= f) break
        endsH[k] = endsH[q]!
        k = q
      }
      endsH[k] = i
    }
    const epop = (): number => {
      const top = endsH[0]!
      const last = endsH.pop()!
      if (endsH.length > 0) {
        let k = 0
        const m = endsH.length
        const f = fin[last]!
        for (;;) {
          const l = 2 * k + 1
          if (l >= m) break
          const r = l + 1
          const c = r < m && fin[endsH[r]!]! < fin[endsH[l]!]! ? r : l
          if (fin[endsH[c]!]! >= f) break
          endsH[k] = endsH[c]!
          k = c
        }
        endsH[k] = last
      }
      return top
    }
    const runIx = new Int32Array(n)
    const busy = (s: Slot, x: number): void => {
      if (s.load > 1e-9) return
      // an idle gap costs at most a warm-up: past that the worker leaves and is asked again
      s.held += Math.min(Math.max(0, x - s.idleFrom), this.warm(s.size))
      s.worked = true
      s.busyFrom = x
    }
    const take = (i: number, s: Slot, x: number, d: number): void => {
      lanes.delete(s)
      busy(s, x)
      if (s.resv === i) s.resv = -1
      s.load += cEst[i]!
      runIx[i] = s.run.push(i) - 1
      fin[i] = x + d
      on[i] = s
      st[i] = x
      if (x < s.first) s.first = x
      if (isFull(s)) openDel(s)
      epush(i)
    }
    let end = t
    let open = 0
    // a hit whose upstream is open: handed over after it, so what waits on the hit waits on that upstream
    const wait = new Uint8Array(n)
    for (let x = 0; x < n; x++) {
      const i = order[x]!
      if (state[i] === DONE) fin[i] = this.doneAt[i]!
      if (state[i] === DONE && !this.unhanded(i)) continue
      for (let q = dOff[i]!; q < dOff[i + 1]!; q++) {
        const d = dArr[q]!
        if (state[d] !== DONE || wait[d] === 1) deps[i]!++
      }
      if (state[i] !== DONE) open++
      else if (deps[i]! > 0) wait[i] = 1
    }
    for (let i = 0; i < n; i++) {
      if (state[i] === DONE) continue
      if (state[i] === RUNNING && this.onWorker[i]! >= 0) {
        const w = this.workers[this.onWorker[i]!]!
        const s = slotOf.get(w)
        fin[i] = t + this.rem(i) * Math.max(1, this.loadUse(w) / w.cores)
        if (s !== undefined) {
          if (s.load <= 1e-9) {
            s.worked = true
            s.busyFrom = t
          }
          s.load += cEst[i]!
          runIx[i] = s.run.push(i) - 1
          on[i] = s
        }
        epush(i)
        continue
      }
      if (deps[i] === 0) {
        rdy[i] = t
        enqueue(i, t)
      }
    }
    const asks: [number, number][] = []
    const askFor: number[] = []
    // `x`: when it would start; a joined worker that cannot take it now (its memory taken) waits for an end
    const okOn = (i: number, s: Slot, x = Infinity): boolean =>
      s.w === undefined ||
      fits.on === undefined ||
      fits.on(i, s.w.ix, x <= t + 1e-6 && s.w.joinedAt !== undefined)
    // the soonest a slot has room for i from x on, walking the run's ends in time order: [slot, time, load then]
    const aux: number[] = []
    const touched: Slot[] = []
    const auxFin = (k: number): number => fin[endsH[aux[k]!]!]!
    const shadow = (i: number, x: number, from = x): [Slot | undefined, number, number] => {
      const p = plat[i]!
      const c = cEst[i]!
      let b: Slot | undefined
      let bS = Infinity
      let bL = 0
      if (from > x) {
        // room now that lasts: an open one fits it at its ready time too (nothing starts there unless it leaves room)
        const o = openL[p]!
        for (let k = 0; k < o.length; k++) {
          const s = o[k]!
          if (okOn(i, s, from) && fitsOn(s, s.load, c) && (b === undefined || s.load > bL)) {
            b = s
            bS = from
            bL = s.load
          }
        }
      }
      const pd = pend[p]!
      for (let k = 0; k < pd.length; k++) {
        const s = pd[k]!
        if (
          Math.max(s.joinAt, from) < bS &&
          okOn(i, s, Math.max(s.joinAt, from)) &&
          fitsOn(s, s.load, c)
        ) {
          b = s
          bS = Math.max(s.joinAt, from)
          bL = s.load
        }
      }
      aux.length = 0
      if (endsH.length > 0) aux.push(0)
      while (aux.length > 0) {
        // the next end in time order: a heap of the ends heap's places
        const q = aux[0]!
        const lastA = aux.pop()!
        if (aux.length > 0) {
          let k = 0
          const m = aux.length
          const f = fin[endsH[lastA]!]!
          for (;;) {
            const l = 2 * k + 1
            if (l >= m) break
            const r = l + 1
            const cc = r < m && auxFin(r) < auxFin(l) ? r : l
            if (auxFin(cc) >= f) break
            aux[k] = aux[cc]!
            k = cc
          }
          aux[k] = lastA
        }
        const j = endsH[q]!
        const at = fin[j]!
        if (at >= bS && at >= from) break
        for (let ch = 2 * q + 1; ch <= 2 * q + 2 && ch < endsH.length; ch++) {
          let k = aux.push(ch) - 1
          const f = fin[endsH[ch]!]!
          while (k > 0) {
            const u = (k - 1) >> 1
            if (auxFin(u) <= f) break
            aux[k] = aux[u]!
            k = u
          }
          aux[k] = ch
        }
        const s = on[j]
        if (s === undefined || s.plat !== p) continue
        if (s.fr === 0) touched.push(s)
        s.fr += cEst[j]!
        const L = s.load - s.fr
        if (at >= s.joinAt && fitsOn(s, L, c) && okOn(i, s, Math.max(at, from))) {
          if (Math.max(at, from) < bS) {
            b = s
            bS = Math.max(at, from)
            bL = L
          }
          if (at >= from) break
        }
      }
      for (let k = 0; k < touched.length; k++) touched[k]!.fr = 0
      touched.length = 0
      return [b, bS, bL]
    }
    const lateOf = (i: number, F: number): number => {
      const e = E[i]!
      const sdi = this.sdOf(i)
      const pathV = sdi * sdi + Math.max(0, this.tv[i]! - sdi * sdi)
      return pathV > 0 || Dv > 0
        ? Math.max(0, clarkMean(F + tail[i]! - e, pathV, D, Dv) - D)
        : Math.max(0, F - (D - tail[i]! + e))
    }
    const hist = this.coresHist
    // its expected slowdown there: an unmeasured task's cores drawn from the known ones'
    const stretch = (i: number, s: Slot, c: number): number => {
      if (this.kms[i] != null || hist.length === 0 || this.unmeasured !== undefined)
        return Math.max(1, (s.load + c) / s.cores)
      let v = 0
      for (let k = 0; k < hist.length; k++)
        v += hist[k]![1] * Math.max(1, (s.load + hist[k]![0]) / s.cores)
      return v
    }
    // the run's lateness c more cores from x for d add by stretching the tasks running on s (plan3's `co`)
    const co = (s: Slot, c: number, x: number, d: number): number => {
      const l = s.load
      if (l + c <= s.cores + 1e-9) return 0
      const slow = Math.min(1, s.cores / l) - s.cores / (l + c)
      let p = 0
      for (let k = 0; k < s.run.length; k++) {
        const j = s.run[k]!
        if (st[j]! > t + 1e-6) continue
        const w = Math.min(fin[j]!, x + d) - x
        if (w <= 0) continue
        const f = fin[j]! + tail[j]! - E[j]! - D
        p += Math.max(0, f + w * slow) - Math.max(0, f)
      }
      return p
    }
    // the busiest open slot with room for i now; on the waiting task's reservation only in its gap
    const bestOpen = (
      i: number,
      p: number,
      c: number,
      x: number,
      hs?: Slot,
      hS = Infinity,
      hLoad = 0,
      hc = 0,
    ): Slot | undefined => {
      let b: Slot | undefined
      const kept = this.planned[i]!
      let bLate = Infinity
      let bCo = Infinity
      const o = openL[p]!
      for (let k = 0; k < o.length; k++) {
        const s = o[k]!
        if (!fitsOn(s, s.load, c) || !okOn(i, s, x)) continue
        // least stretch of the critical tasks running there first
        const sc = co(s, c, x, E[i]! * Math.max(1, (s.load + c) / s.cores))
        if (sc > bCo + 1e-6) continue
        const less = sc < bCo - 1e-6
        // one history never measured: the slot it is expected to end least late on
        if (this.kms[i] == null) {
          const L = lateOf(i, x + E[i]! * stretch(i, s, c))
          if (b === undefined || less || L < bLate - 1e-6) {
            b = s
            bLate = L
            bCo = sc
            continue
          }
          if (L > bLate + 1e-6) continue
        }
        // the one busy longest, then the busiest, then the one the last plan had it on
        if (b !== undefined && !less) {
          const us = untilOf(s)
          const ub = untilOf(b)
          if (
            !(
              us > ub + 1e-9 ||
              (us >= ub - 1e-9 &&
                (s.load > b.load + 1e-9 ||
                  (s.load >= b.load - 1e-9 && s.tag === kept && b.tag !== kept)))
            )
          )
            continue
        }
        // a task ready before it in the plan's order takes the room first: it waits its turn as any other
        if (
          s.resv >= 0 &&
          s.resv !== i &&
          !(deps[s.resv] === 0 && before(i, s.resv)) &&
          !fitsOn(s, s.load + c, cEst[s.resv]!)
        ) {
          // the task it was asked for: in a gap only if it ends before that can start
          const v = s.resv
          let r = 0
          for (let q = dOff[v]!; q < dOff[v + 1]!; q++) {
            const u = dArr[q]!
            r = Math.max(
              r,
              state[u] === DONE || st[u]! >= 0 || (state[u] === RUNNING && this.onWorker[u]! >= 0)
                ? fin[u]! + this.aft[u]!
                : this.efs[u]!,
            )
          }
          if (x + E[i]! * Math.max(1, (s.load + c) / s.cores) > r + 1e-6) continue
        }
        if (
          s === hs &&
          x + E[i]! * Math.max(1, (s.load + c) / s.cores) > hS + 1e-6 &&
          !fitsOn(s, hLoad + c, hc)
        )
          continue
        b = s
        bCo = sc
      }
      // no slot but by stretching a task the run waits on, and the run later by that than this task is started
      // there or once room frees: it waits (a 209-task CI graph: tasks put beside its 98 s test ended it 4 s late)
      if (b !== undefined && bCo > 1e-6) {
        const [ws, wS, wL] = shadow(i, x)
        const F = ws === undefined ? Infinity : wS + E[i]! * Math.max(1, (wL + c) / ws.cores)
        const own = lateOf(i, x + E[i]! * Math.max(1, (b.load + c) / b.cores))
        if (bCo > own + 1e-6 && bCo > lateOf(i, F) + 1e-6) return undefined
      }
      return b
    }
    // the first waiting task of each platform and its reservation [slot, start, load then], weighed once
    const wHead = new Int32Array(P).fill(-1)
    const wSlot: (Slot | undefined)[] = Array.from({ length: P })
    const wS = new Float64Array(P)
    const wL = new Float64Array(P)
    // a worker the plan asks at a task's latest start joins by its ready time: until that latest start it is free,
    // and the run starts a waiting task on a worker the moment it joins. Its cores' free times from its join, while
    // the plan has started nothing on it at or after the latest start (a large plan asked 11 smalls for 47 lints of
    // 0.1 s, each running 4 at their latest start and none in the 0.1 s it had joined before)
    const lanes = new Map<Slot, Float64Array>()
    const early = (i: number, x: number): boolean => {
      const k = Math.max(1, Math.ceil(cEst[i]! - 1e-9))
      for (const [s, L] of lanes) {
        if (s.plat !== plat[i] || k > L.length || !okOn(i, s, x)) continue
        L.sort()
        const S = Math.max(L[k - 1]!, rdy[i]!)
        const F = S + E[i]!
        if (F > x + 1e-6) continue
        L.fill(F, 0, k)
        st[i] = S
        fin[i] = F
        on[i] = s
        if (S < s.first) s.first = S
        s.worked = true
        s.held += Math.max(0, F - s.idleFrom)
        s.idleFrom = Math.max(s.idleFrom, F)
        // ended before now: what waits on it is ready at its end
        if (F + this.aft[i]! > end) end = F + this.aft[i]!
        open--
        const up = [i]
        while (up.length > 0) {
          const u = up.pop()!
          for (let q = kOff[u]!; q < kOff[u + 1]!; q++) {
            const d = kArr[q]!
            deps[d] = deps[d]! - 1
            if (deps[d] !== 0) continue
            if (state[d] === DONE) {
              if (wait[d] === 1) up.push(d)
              continue
            }
            rdy[d] = F
            enqueue(d, F)
          }
        }
        if (wHead[plat[i]!] === i) wHead[plat[i]!] = -1
        return true
      }
      return false
    }
    // a task at its latest start with no room: a new worker, asked the slowest warm-up seen before it is needed
    // (one still waiting after a dispatch has no room now: what fits started in order of latest start)
    const due = (i: number, x: number): boolean => {
      const p = plat[i]!
      const c = cEst[i]!
      const e = E[i]!
      if (early(i, x)) return true
      if (!askable(p)) return false
      // room now on a worker the plan asked a moment ago (its latest start the same as others'): dispatched there,
      // not one more asked (a large plan asked 43 workers for 50 lints, 31 joined to none)
      const so = bestOpen(i, p, c, x)
      if (so !== undefined) {
        const d = e * Math.max(1, (so.load + c) / so.cores)
        if (!(lateOf(i, x + d) > 1e-6)) {
          take(i, so, x, d)
          if (wHead[p] === i) wHead[p] = -1
          return true
        }
      }
      const [hs, hS, hL] = shadow(i, x)
      const F = hs === undefined ? Infinity : hS + e * Math.max(1, (hL + c) / hs.cores)
      const lt = lateOf(i, F)
      const r = rdy[i]!
      if (!(lt > 1e-6)) return false
      let bz = -1
      let zF = Infinity
      let zC = Infinity
      let zA = 0
      for (let z = 0; z < this.sizes.length; z++) {
        if (this.sizePlat[z] !== p || count[z]! >= this.sizes[z]!.max) continue
        if (fits.size !== undefined && !fits.size(i, z)) continue
        const ez = e * Math.max(1, c / this.sizes[z]!.cores)
        const a = Math.max(t, r - this.lead(z))
        const Fz = Math.max(x, q.at(z, a)) + ez
        const cc = this.sizes[z]!.cores * (this.warm(z) + ez)
        if (Fz < zF - 1e-6 || (Fz <= zF + 1e-6 && cc < zC)) {
          bz = z
          zF = Fz
          zC = cc
          zA = a
        }
      }
      const lz = lateOf(i, zF)
      if (bz < 0 || !(lz < lt - 1e-6)) return false
      const zJ = q.join(bz, zA)
      const s2 = mk(p, bz, this.sizes[bz]!.cores, zJ, zA, -1e6 - asks.length)
      asks.push([bz, zA])
      askFor.push(i)
      if (s2.joinAt <= x + 1e-9) {
        const pd = pend[p]!
        const k = pd.indexOf(s2)
        if (k >= 0) pd.splice(k, 1)
        openAdd(s2)
        if (s2.joinAt < x - 1e-6) {
          lanes.set(s2, new Float64Array(Math.max(1, Math.floor(s2.cores + 1e-9))).fill(s2.joinAt))
          if (early(i, x)) return true
        }
        take(i, s2, x, e * Math.max(1, c / s2.cores))
        if (wHead[p] === i) wHead[p] = -1
      } else {
        s2.resv = i
        if (wHead[p] === i) wHead[p] = -1
      }
      return true
    }
    const dispatch = (p: number, x: number): void => {
      const rs = ready[p]!
      for (;;) {
        const i = headOf(p)
        if (i < 0) return
        const c = cEst[i]!
        const s = bestOpen(i, p, c, x)
        if (s !== undefined) {
          rs[classOf(i)]!.pop()
          take(i, s, x, E[i]! * Math.max(1, (s.load + c) / s.cores))
          if (wHead[p] === i) wHead[p] = -1
          continue
        }
        if (wHead[p] !== i) {
          wHead[p] = i
          const [hs, hS, hL] = shadow(i, x)
          wSlot[p] = hs
          wS[p] = hS
          wL[p] = hL
        }
        // the rest start in gaps that leave the first waiting task its reservation
        const o = openL[p]!
        if (o.length === 0) return
        const hk = classOf(i)
        rs[hk]!.pop()
        const hs = wSlot[p]
        const hS = wS[p]!
        const tried = triedBuf
        tried.fill(0, 0, rs.length)
        for (;;) {
          let room = 0
          for (let k = 0; k < o.length; k++)
            if (o[k]!.cores - o[k]!.load > room) room = o[k]!.cores - o[k]!.load
          let j = -1
          let kj = -1
          for (let k = 0; k < rs.length && k < room + 1 - 1e-9; k++) {
            if (tried[k] === 1) continue
            const h = rs[k]!
            while (h.h.length > 0 && st[h.top()]! >= 0) h.pop()
            if (h.h.length > 0 && (j < 0 || before(h.top(), j))) {
              j = h.top()
              kj = k
            }
          }
          if (j < 0) break
          const cj = cEst[j]!
          let sj = bestOpen(j, p, cj, x, hs, hS, wL[p]!, c)
          if (sj === undefined) {
            // too long for the gap: the shortest of its class, else none of it fits now
            const q = shortOf(p, kj)
            while (q.h.length > 0 && st[q.top()]! >= 0) q.pop()
            const m = q.h.length > 0 ? q.top() : -1
            if (m >= 0 && m !== j) sj = bestOpen(m, p, cEst[m]!, x, hs, hS, wL[p]!, c)
            if (sj === undefined) {
              tried[kj] = 1
              continue
            }
            j = m
          }
          const cm = cEst[j]!
          const d = E[j]! * Math.max(1, (sj.load + cm) / sj.cores)
          if (sj === hs && x + d > hS + 1e-6) wL[p]! += cm
          take(j, sj, x, d)
          if (o.length === 0) break
        }
        rs[hk]!.push(i)
        return
      }
    }
    for (const s of slots) if (s.joinAt <= t && !isFull(s)) openAdd(s)
    for (let p = 0; p < P; p++) dispatch(p, t)
    const dirty = new Uint8Array(P)
    while (dlH.h.length > 0 && dlT[dlH.top()]! <= t) {
      const i = dlH.pop()
      if (st[i]! < 0 && due(i, t)) dirty[plat[i]!] = 1
    }
    const up: number[] = []
    for (;;) {
      const te = endsH.length > 0 ? fin[endsH[0]!]! : Infinity
      const tj = joinsH.length > 0 ? joinsH[0]![0] : Infinity
      const td = dlH.h.length > 0 ? dlT[dlH.top()]! : Infinity
      const x = Math.min(te, tj, td)
      if (x === Infinity) break
      while (endsH.length > 0 && fin[endsH[0]!]! <= x) {
        const i = epop()
        if (fin[i]! + this.aft[i]! > end) end = fin[i]! + this.aft[i]!
        open--
        const s = on[i]
        if (s !== undefined) {
          const k = runIx[i]!
          const last = s.run.pop()!
          if (last !== i) {
            s.run[k] = last
            runIx[last] = k
          }
          s.load -= cEst[i]!
          if (s.load <= 1e-9) {
            s.load = 0
            s.held += x - s.busyFrom
            s.idleFrom = x
          }
          if (x >= s.joinAt && !isFull(s)) openAdd(s)
          dirty[s.plat] = 1
        }
        up.push(i)
        while (up.length > 0) {
          const u = up.pop()!
          for (let q = kOff[u]!; q < kOff[u + 1]!; q++) {
            const k = kArr[q]!
            deps[k] = deps[k]! - 1
            if (deps[k] !== 0) continue
            if (state[k] === DONE) {
              if (wait[k] === 1) up.push(k)
              continue
            }
            rdy[k] = x
            enqueue(k, x)
            dirty[plat[k]!] = 1
          }
        }
      }
      while (joinsH.length > 0 && joinsH[0]![0] <= x) {
        const s = slots[pop(joinsH)[1]]!
        const pd = pend[s.plat]!
        const k = pd.indexOf(s)
        if (k >= 0) pd.splice(k, 1)
        if (!isFull(s)) openAdd(s)
        dirty[s.plat] = 1
        // a worker joining may run the first waiting task sooner than its reservation
        wHead[s.plat] = -1
      }
      for (let p = 0; p < P; p++)
        if (dirty[p] === 1) {
          dirty[p] = 0
          dispatch(p, x)
        }
      while (dlH.h.length > 0 && dlT[dlH.top()]! <= x) {
        const i = dlH.pop()
        if (st[i]! < 0 && due(i, x)) dirty[plat[i]!] = 1
      }
      for (let p = 0; p < P; p++)
        if (dirty[p] === 1) {
          dirty[p] = 0
          dispatch(p, x)
        }
    }
    let unplaced = 0
    for (let p = 0; p < P; p++)
      for (const h of ready[p]!) for (const i of h.h) if (st[i]! < 0) unplaced++
    const start: [number, number][] = []
    for (let i = 0; i < n; i++)
      if (state[i] === READY && st[i]! >= 0 && st[i]! <= t + 1e-6) {
        const s = on[i]!
        if (
          s.w !== undefined &&
          s.w.joinedAt !== undefined &&
          (fits.on === undefined || fits.on(i, s.w.ix, true))
        )
          start.push([i, s.w.ix])
      }
    let held = 0
    for (const s of slots) {
      if (!s.worked) {
        held += s.w === undefined || s.w.joinedAt === undefined ? (s.joinAt - s.from) * s.cores : 0
        continue
      }
      held += (s.held + (s.joinAt > s.from ? s.joinAt - s.from : 0)) * s.cores
    }
    const next = new Map<Worker, number>()
    for (const s of slots) if (s.w !== undefined) next.set(s.w, s.first)
    const tags = new Float64Array(n).fill(NaN)
    let nextStart = Infinity
    for (let i = 0; i < n; i++) {
      const s = on[i]
      if (s === undefined || state[i] === DONE || (state[i] === RUNNING && this.onWorker[i]! >= 0))
        continue
      tags[i] = s.tag
      if (st[i]! > t + 1e-6 && st[i]! < nextStart && s.w?.joinedAt !== undefined) nextStart = st[i]!
    }
    return {
      asks,
      askFor,
      start,
      next,
      end: unplaced > 0 || open > 0 ? Infinity : end,
      held,
      tags,
      nextStart,
    }
  }

  /** What to do now, at `t`: it takes effect in the engine as it returns. */
  decide(t: number, fits: Fits = {}): Decision {
    this.advance(t)
    // what each running task uses, its share of its worker's measured use: history's cores paced 1.14 + 1.46 on
    // a 2-core Mac at 1/1.3 while it ran at full speed, and every forecast of their ends came late. Their own use,
    // not the worker's load: what it booked or spends besides never paces them
    if (fits.use !== undefined)
      for (const w of this.live()) {
        if (w.joinedAt === undefined || w.run.size === 0) continue
        let S = 0
        for (const j of w.run) S += this.cEst[j]!
        if (S <= 1e-9) continue
        const m = fits.use(w.ix)
        for (const j of w.run) this.cUse[j] = m === undefined ? NaN : (this.cEst[j]! * m) / S
      }
    // what waits for a worker not yet joined is decided again: another may take it sooner
    for (const w of this.workers)
      if (w.joinedAt === undefined && w.leftAt === undefined && w.reserved.length > 0) {
        for (const i of w.reserved) {
          this.state[i] = READY
          this.onWorker[i] = -1
        }
        w.reserved = []
      }
    const { D, Dv } = this.forecast()
    const { n, state, S2, sizePlat, plat } = this
    const start: [number, number][] = []
    const asked: [number, number][] = []
    const leave: number[] = []
    let nextAsk = Infinity
    let keepUntil = Infinity
    let open = 0
    for (let i = 0; i < n; i++) if (state[i] !== DONE) open++
    // a large plan is made forward, once a decide: an insertion plan checks each task against every
    // worker's room over time, open × workers a decide
    // the workers it plans on: those live, or, of a size with no max (a replay's), one a task: the
    // count search asks as many as end the run sooner, and planned on them all a replay of 1,000 tasks
    // took minutes
    let room = this.live().length
    if (this.sizes.some((z) => z.max === Infinity)) room = Math.max(room, open)
    const big = open * Math.max(1, room) > BIG
    let soon = false
    const P = (extra: readonly number[] = [], eager = false): Plan =>
      big ? this.plan4(t, D, fits, Dv) : this.plan3(t, D, fits, extra, eager, soon, Dv)
    const better = (o: Plan, b: Plan): boolean =>
      o.end < b.end - 1e-6 || (o.end <= b.end + 1e-6 && o.held < b.held - 1e-6)
    const same = (o: Plan, b: Plan): boolean =>
      Math.abs(o.end - b.end) <= 1e-6 && Math.abs(o.held - b.held) <= 1e-6
    const best = (): { p: Plan; extra: number[]; now: number[] } => {
      let p = P()
      const extra = Array.from({ length: this.sizes.length }, () => 0)
      // the workers the plan alone asks now, of each size: asked now whatever more are judged instead
      const now = Array.from({ length: this.sizes.length }, () => 0)
      for (const [z, at] of p.asks) if (at <= t + 1e-6) now[z]!++
      if (big) return { p, extra, now }
      // one more worker asked now while that ends the run sooner, or as soon and holds less. One more that
      // changes nothing is the one the plan asks now itself: the next count is judged instead (main a2c25b0,
      // its end bound by the Macs, asked 1 small of 9 at its start, as 2 more held less, and 7 30 s late)
      const cnt = Array.from({ length: this.sizes.length }, () => 0)
      for (const w of this.live()) cnt[w.size]!++
      for (;;) {
        let bz = -1
        let bk = 1
        let bp: Plan | undefined
        // workers a plan has: those judged now, and those it asks itself
        const X = extra.reduce((a, x) => a + x, 0)
        let bw = X + p.asks.length
        // the workers the plan itself asks now, of each size; none while no task's time is known, measured
        // or ended: then no count is judged better than another but by chance
        const own = Array.from({ length: this.sizes.length }, () => 0)
        if (this.knownN + this.finishedN > 0)
          for (const [z, at] of p.asks) if (at <= t + 1e-6) own[z]!++
        for (let z = 0; z < this.sizes.length; z++)
          for (let k = 1; cnt[z]! + extra[z]! + k <= this.sizes[z]!.max; k++) {
            extra[z]! += k
            const r = P(extra)
            extra[z]! -= k
            // as soon and holding as much on fewer workers is better too (M, 2026-12-06: the workers' amount third)
            const w = X + k + r.asks.length
            if (better(r, bp ?? p) || (same(r, bp ?? p) && w < bw)) {
              bz = z
              bk = k
              bp = r
              bw = w
            }
            if (k > own[z]! || !same(r, p)) break
          }
        if (bz < 0) break
        extra[bz]! += bk
        p = bp!
      }
      if (p.end > D + 1e-6) {
        // late even so: a worker asked as soon as a task waits for room, if that ends the run sooner. Its own
        // asks stand for the ones judged in place of the plan's; those judged past them are kept (main
        // 4c30e53, its Macs judged and its smalls not, asked its smalls one by one over 43 s)
        const past = extra.map((x, z) => Math.max(0, x - now[z]!))
        const e = P(past, true)
        if (e.end < p.end - 1e-6) {
          p = e
          for (let z = 0; z < extra.length; z++) extra[z] = past[z]!
        }
      }
      return { p, extra, now }
    }
    let r = best()
    // with restarts, an idle worker's leaving is judged plain against plain: a restart's plan is the least of
    // many draws, so a plan without the worker would never pass it
    let plain: Plan | undefined
    // restarts judge a draw by its mean outcome: sound only while every duration left is a fact
    let certain = !big && this.restarts
    for (let i = 0; i < n && certain; i++)
      if (state[i] !== DONE && (S2[i]! > 0 || this.kms[i] == null)) certain = false
    // as restarts: under spread a plan judged on means loses (main 4c30e53 with its pace spread, 1.5 s)
    let noSpread = true
    for (let i = 0; i < n && noSpread; i++)
      if (state[i] !== DONE && this.kms[i] != null && S2[i]! > 0) noSpread = false
    if (certain) {
      plain = r.p
      // the order kept from the decide before, then the draws: the best order found carries across decides
      if (this.kept !== undefined) {
        const o = this.plan3(t, D, fits, r.extra, false, soon, Dv, this.kept)
        if (better(o, r.p)) r = { p: o, extra: r.extra, now: r.now }
        else this.kept = undefined
      }
      // each task's start drawn a way into its slack; the draw that ends soonest, then holds least, is kept
      const tries = Math.min(RESTARTS, Math.floor(RESTART_BUDGET / Math.max(1, open)))
      // the same draws each decide: a plan moves with the run, not with a generator's state
      let seed = 1
      const rnd = (): number => (seed = (seed * 48271) % 2147483647) / 2147483647
      const u = new Float64Array(n)
      for (let k = 0; k < tries; k++) {
        for (let i = 0; i < n; i++) u[i] = rnd()
        const key = this.drawKeys(u, D)
        const o = this.plan3(t, D, fits, r.extra, false, soon, Dv, key)
        if (better(o, r.p)) {
          r = { p: o, extra: r.extra, now: r.now }
          this.kept = key
        }
      }
      // most slack first, on the workers judged and on one more of each size: the long task placed first takes the
      // wide worker the short ones share, and a small one of its own holds as much (lab "wide or many")
      // never before an upstream's
      const key = new Float64Array(n)
      for (let x = 0; x < n; x++) {
        const i = this.order[x]!
        if (state[i] === DONE) continue
        let k = this.tail[i]! - D
        for (let q = this.dOff[i]!; q < this.dOff[i + 1]!; q++) k = Math.max(k, key[this.dArr[q]!]!)
        key[i] = k
      }
      const workers = (p: Plan, x: readonly number[]): number =>
        x.reduce((a, v) => a + v, 0) + p.asks.length
      for (let z = -1; z < this.sizes.length; z++) {
        const x = r.extra.slice()
        if (z >= 0) {
          let c = 0
          for (const w of this.live()) if (w.size === z) c++
          if (c + x[z]! + 1 > this.sizes[z]!.max) continue
          x[z]!++
        }
        const o = this.plan3(t, D, fits, x, false, soon, Dv, key)
        if (better(o, r.p) || (same(o, r.p) && workers(o, x) < workers(r.p, r.extra))) {
          r = { p: o, extra: x, now: r.now }
          this.kept = key
        }
      }
    } else {
      this.kept = undefined
      // tasks in the order they can start, besides least slack first: least slack first gave the lab's ui#test the
      // worker api#test was ready on, and asked api#test a worker of its own (M, 2026-12-06). Not while a task waits
      // on a time no history gave: then which order holds less is the guess's, not the run's (a third unmeasured:
      // 14 runs ended later)
      let guessed = false
      for (let i = 0; i < n && !guessed; i++)
        if (state[i] !== DONE && this.kms[i] == null)
          for (let q = this.kOff[i]!; q < this.kOff[i + 1]! && !guessed; q++)
            if (state[this.kArr[q]!] !== DONE) guessed = true
      if (!big && noSpread && !guessed) {
        const o = this.plan3(
          t,
          D,
          fits,
          r.extra,
          false,
          soon,
          Dv,
          this.drawKeys(new Float64Array(n), D),
        )
        if (better(o, r.p)) r = { p: o, extra: r.extra, now: r.now }
      }
    }
    // each known task with no open upstream asked its worker by its latest start, on the workers judged and on
    // none judged: taken when it holds less (lab "startups differ": a 10 s startup asked 5 s before its task
    // could use it). Only while every time left is known: a task with none may need the room a late ask spends
    let known = !big && noSpread
    for (let i = 0; i < n && known; i++) if (state[i] !== DONE && this.kms[i] == null) known = false
    if (known) {
      const xs = [r.extra, r.extra.map(() => 0)]
      const keys: (Float64Array | undefined)[] = [this.kept]
      // few enough open tasks: every order the graph allows, as which task a worker asked late is shared with
      // depends on which is placed first (lab "startups differ": the build's worker took the other task, and the
      // test the late worker)
      const todo: number[] = []
      for (let i = 0; i < n; i++) if (state[i] === READY || state[i] === BLOCKED) todo.push(i)
      // within the restarts' budget of tasks planned
      let perms = xs.length
      for (let k = 2; k <= todo.length && perms <= RESTART_BUDGET; k++) perms *= k
      if (perms * todo.length <= RESTART_BUDGET) {
        // twins (the same time, cores, platform, state, upstreams and dependants) in one order only
        const sig = (i: number): string =>
          `${this.E[i]}\0${this.cEst[i]}\0${plat[i]}\0${state[i]}\0${this.dArr.subarray(this.dOff[i]!, this.dOff[i + 1]!).join()}\0${this.kArr.subarray(this.kOff[i]!, this.kOff[i + 1]!).join()}`
        const twin = new Int32Array(n).fill(-1)
        const seen = new Map<string, number>()
        for (const i of todo) {
          const g = sig(i)
          twin[i] = seen.get(g) ?? -1
          seen.set(g, i)
        }
        const placed = new Uint8Array(n)
        const key = new Float64Array(n)
        const walk = (k: number): void => {
          if (k === todo.length) {
            keys.push(key.slice())
            return
          }
          for (const i of todo) {
            if (placed[i] === 1 || (twin[i]! >= 0 && placed[twin[i]!] === 0)) continue
            let free = true
            for (let q = this.dOff[i]!; q < this.dOff[i + 1]! && free; q++)
              if (
                placed[this.dArr[q]!] === 0 &&
                (state[this.dArr[q]!] === READY || state[this.dArr[q]!] === BLOCKED)
              )
                free = false
            if (!free) continue
            placed[i] = 1
            key[i] = k
            walk(k + 1)
            placed[i] = 0
          }
        }
        walk(0)
      }
      for (const key of keys)
        for (const x of xs) {
          const o = this.plan3(t, D, fits, x, false, soon, Dv, key, true)
          if (better(o, r.p)) {
            r = { p: o, extra: x, now: r.now }
            if (key !== undefined) this.kept = key
          }
        }
    }
    if (!big) {
      // the same with each task at its soonest end: whichever holds less
      soon = true
      const r2 = best()
      if (better(r2.p, r.p)) r = r2
      else soon = false
    }
    // a worker asked once some joined earns its startup only when the run ends sooner with it: the plan's own asks
    // were never judged against none (real runs: 0.49 workers a run joined for nothing, 0.16 with this). Not while
    // a task's time is unknown: the plan's end is a guess then
    if (
      !big &&
      this.workers.some((w) => w.joinedAt !== undefined) &&
      (r.extra.some((x) => x > 0) || r.p.asks.some(([, at]) => at <= t + 1e-6))
    ) {
      let measured = true
      for (let i = 0; i < n && measured; i++)
        if (state[i] !== DONE && this.kms[i] == null) measured = false
      if (measured) {
        const all = this.sizes
        const live = all.map(() => 0)
        for (const w of this.live()) live[w.size]!++
        this.sizes = all.map((z, k) => ({ ...z, max: Math.min(z.max, live[k]!) }))
        const was = soon
        soon = false
        let q = best()
        soon = true
        const q2 = best()
        if (better(q2.p, q.p)) q = q2
        this.sizes = all
        const ends = (p: Plan): number => p.end + (p.crowd ?? 0)
        if (ends(q.p) < Infinity && ends(q.p) <= ends(r.p) + 1e-6) {
          r = q
          soon = q === q2
        } else soon = was
      }
    }
    // idle workers: a joined one leaves when the run without it ends no later and holds no more, unless it holds
    // what a task to come reads, or the run cannot ask for its size while its platform has work left
    const openOn = new Int32Array(this.platforms)
    // of those, the tasks not running: a worker not joined can take only these, less those the plan starts now
    const waitOn = new Int32Array(this.platforms)
    for (let i = 0; i < n; i++)
      if (state[i] !== DONE) {
        openOn[plat[i]!]!++
        if (state[i] !== RUNNING) waitOn[plat[i]!]!++
      }
    const toStart = (p: number): number => {
      let k = waitOn[p]!
      for (const [i] of r.p.start) if (plat[i] === p) k--
      return k
    }
    // the cores tasks wait for whose handover no forecast knows: a task history never measured, or one waiting
    // on a running task at or past its time. As many joined idle workers stay for them as they need, counting
    // only those handed over within a warm-up (one handed over later has a worker asked in time): all staying
    // while any was open held a run with a third unmeasured 2.4x main's, one 30% off history 1.3x
    const lead = new Float64Array(this.platforms).fill(Infinity)
    for (let z = 0; z < this.sizes.length; z++)
      lead[sizePlat[z]!] = Math.min(lead[sizePlat[z]!]!, this.lead(z))
    const need = new Float64Array(this.platforms)
    // a task is ready the moment its last running dependency ends, on whose worker that frees its cores: those
    // cores serve it, whichever dependency ends last, so each is charged on every one of them
    const freed = new Map<number, number>()
    for (let i = 0; i < n; i++) {
      if (state[i] === DONE || state[i] === RUNNING) continue
      let next = true
      let unknown = this.kms[i] == null
      let at = 0
      let room = Infinity
      for (let q = this.dOff[i]!; q < this.dOff[i + 1]! && next; q++) {
        const d = this.dArr[q]!
        if (state[d] !== DONE && state[d] !== RUNNING) next = false
        else if (state[d] === RUNNING) {
          room = plat[d] === plat[i] ? Math.min(room, freed.get(d) ?? this.cEst[d]!) : 0
          if (this.kms[d] == null) continue
          if (this.progress[d]! >= this.est(d)) unknown = true
          else at = Math.max(at, this.est(d) - this.progress[d]!)
        }
      }
      if (!(next && unknown && at <= lead[plat[i]!]! + 1e-6)) continue
      const c = Math.max(1, this.cEst[i]!)
      const got = room === Infinity ? 0 : Math.min(c, room)
      if (got > 0)
        for (let q = this.dOff[i]!; q < this.dOff[i + 1]!; q++) {
          const d = this.dArr[q]!
          if (state[d] === RUNNING) freed.set(d, (freed.get(d) ?? this.cEst[d]!) - got)
        }
      need[plat[i]!] = need[plat[i]!]! + c - got
    }
    const busy = new Set(r.p.start.map((x) => x[1]))
    // the cores a worker running tasks has free serve them too: an idle one kept beside it joins for nothing
    const startOn = new Float64Array(this.workers.length)
    for (const [j, x] of r.p.start) startOn[x] = startOn[x]! + this.cEst[j]!
    for (const w of this.live())
      if (w.joinedAt !== undefined && (w.run.size > 0 || busy.has(w.ix))) {
        const pl = sizePlat[w.size]!
        need[pl] = need[pl]! - Math.max(0, w.cores - this.loadEst(w, startOn[w.ix]!))
      }
    // whether a plan asks a worker of size z now: its own ask, or one judged that it first gives work within a warm-up
    const asksNow = (o: { p: Plan; extra: number[] }, z: number): boolean => {
      if (o.p.asks.some(([y, at]) => y === z && at <= t + 1e-6)) return true
      let xk = 0
      for (let y = 0; y < o.extra.length; y++)
        for (let k = 0; k < o.extra[y]!; k++, xk++)
          if (y === z && (o.p.firstX?.[xk] ?? t) <= t + this.lead(y) + 1e-6) return true
      return false
    }
    let gone = false
    // a joined worker that ran nothing and has no task in the plan: the task it takes now
    const took = new Map<number, number>()
    // no task's time known yet, measured or ended: the forecast has nothing to let a worker go by
    const blind = this.knownN + this.finishedN === 0
    // every task done: the run ends and stops its joined workers itself
    const ended = openOn.every((x) => x === 0)
    for (const w of this.live())
      if (
        !(ended && w.joinedAt !== undefined) &&
        w.run.size === 0 &&
        w.reserved.length === 0 &&
        !busy.has(w.ix) &&
        fits.stay?.(w.ix) !== true &&
        !(this.sizes[w.size]!.max <= 0 && openOn[sizePlat[w.size]!]! > 0)
      ) {
        const nx = r.p.next.get(w) ?? Infinity
        // one asked and not joined stays while its platform has a task to start: a CI starts every worker asked,
        // so cancelling it saves nothing, and it may leave once joined (M, 2026-12-07: "can't be cancelled only
        // after it joined so it's waster startup time"). With none left it is let go, for an adapter that can
        if (w.joinedAt === undefined) {
          if (nx < Infinity || toStart(sizePlat[w.size]!) > 0) continue
          w.leftAt = t
          leave.push(w.ix)
          gone = true
          continue
        }
        // joined and run nothing yet, with work planned: leaving would make it a worker that joined for nothing
        // (M, 2026-12-06: "EMPTY WORKERS SHOULD NEVER EVER HAPPEN")
        if (w.used !== true && nx < Infinity) {
          keepUntil = Math.min(keepUntil, nx)
          continue
        }
        // joined and planned nothing: it takes the ready task with the longest chain after it that the plan starts
        // later, which only starts sooner, rather than leave with none run
        if (w.used !== true) {
          let b = -1
          for (let i = 0; i < n; i++)
            if (
              state[i] === READY &&
              plat[i] === sizePlat[w.size] &&
              !took.has(i) &&
              !r.p.start.some(([j]) => j === i) &&
              this.cEst[i]! <= w.cores + 1e-9 &&
              (fits.on === undefined || fits.on(i, w.ix, true)) &&
              (b < 0 || this.tail[i]! > this.tail[b]!)
            )
              b = i
          if (b >= 0) {
            took.set(b, w.ix)
            continue
          }
        }
        const pl = sizePlat[w.size]!
        if (need[pl]! > 1e-9) {
          need[pl] = need[pl]! - w.cores
          continue
        }
        if (blind && openOn[pl]! > 0) continue
        w.leftAt = t
        if (nx === Infinity) {
          leave.push(w.ix)
          gone = true
          continue
        }
        const r2 = best()
        const ref = plain ?? r.p
        // the plan charges an idle gap a warm-up at most, as if the worker left and one were asked again; kept now,
        // it holds the whole wait for its next work. Not when the plan without it asks one of its size now: that
        // one waits as long
        const wait = asksNow(r2, w.size) ? 0 : Math.max(0, nx - t - this.warm(w.size)) * w.cores
        if (r2.p.end <= ref.end + 1e-6 && r2.p.held <= ref.held + wait + 1e-6) {
          leave.push(w.ix)
          r = r2
          plain = r2.p
        } else {
          delete w.leftAt
          keepUntil = Math.min(keepUntil, nx)
        }
      }
    if (gone) r = best()
    const p = r.p
    for (const [i, x] of took)
      if (!p.start.some(([j, y]) => j === i || y === x)) p.start.push([i, x])
    const tagIx = new Map<number, number>()
    let xk = 0
    for (let z = 0; z < r.extra.length; z++)
      for (let k = 0; k < r.extra[z]!; k++) {
        const f = p.firstX?.[xk] ?? t
        // one the plan first gives work later than a warm-up from now is asked then, as the plan held it: asked
        // now in place of one the plan alone asked now, it waits joined for its first task, held whole, as an
        // empty worker never leaves (a run 30% off history: asked at 260 s, its first task at 676 s)
        if (f > t + this.lead(z) + 1e-6) {
          if (f < Infinity) nextAsk = Math.min(nextAsk, f - this.lead(z))
          xk++
          continue
        }
        tagIx.set(-1 - xk++, this.ask(z))
        asked.push([this.workers.length - 1, z])
      }
    for (const [i, w] of p.start) {
      if (fits.admit !== undefined && !fits.admit(i, w)) continue
      const x = this.workers[w]!
      state[i] = RUNNING
      this.onWorker[i] = w
      this.progress[i] = 0
      x.run.add(i)
      x.used = true
      start.push([i, w])
    }
    p.asks.forEach(([z, at], k) => {
      if (at <= t + 1e-6) {
        const wi = this.ask(z)
        // a worker the forward plan asks for a task keeps room for it until it starts
        const f = p.askFor?.[k]
        if (f !== undefined) this.workers[wi]!.for = f
        tagIx.set(-1e6 - k, wi)
        asked.push([wi, z])
      } else nextAsk = Math.min(nextAsk, at)
    })
    // a task the forward plan starts later, with nothing else happening by then, starts at its time
    if (big) nextAsk = Math.min(nextAsk, p.nextStart ?? Infinity)
    const tags = p.tags
    if (tags !== undefined)
      for (let i = 0; i < n; i++) {
        const g = tags[i]!
        this.planned[i] = Number.isNaN(g) ? -1 : g >= 0 ? g : (tagIx.get(g) ?? -1)
      }
    // a running task 5% past its time: its end is no longer known, so the plan is made again then (M, 2026-12-06)
    let over = Infinity
    for (const w of this.live())
      if (w.run.size > 0) {
        const sl = Math.max(1, this.loadUse(w) / w.cores)
        for (const j of w.run)
          if (this.kms[j] != null) {
            const left = OVERRUN * this.est(j) - this.progress[j]!
            if (left > 1e-6) over = Math.min(over, t + left * sl)
          }
      }
    const due = Math.min(
      nextAsk > t + 1e-6 ? nextAsk : Infinity,
      keepUntil > t + 1e-6 ? keepUntil : Infinity,
      over,
    )
    return { start, ask: asked, leave, due, end: p.end }
  }
}
