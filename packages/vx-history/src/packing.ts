// The run's packing: which ready task may start beside what runs, by the
// memory and cores each reserves. The rule for one task is `admits`; this
// holds what a rule over one moment cannot see: the servers that are up, and
// how much of the run is left.

import type { TaskNode } from '@vzn/vx'

export interface ResourceEstimate {
  readonly cpus?: number
  readonly memory?: number
}

export interface Budgets {
  /** Cores: the run's worker count, which the count gate already applies. */
  readonly cpus: number
  /** Megabytes. */
  readonly memory: number
}

/**
 * The packing rule, per axis: a task reserving nothing is admitted; one
 * within the budget needs the headroom left by what runs; one over the
 * whole budget can never have it, so it runs alone — admitted only when
 * nothing else runs, which an idle machine always reaches, so it never
 * starves. Whole megabytes and cores, so sums are exact.
 */
export function admits(
  id: string,
  running: readonly string[],
  reservations: ReadonlyMap<string, ResourceEstimate>,
  budgets: Budgets,
): boolean {
  const mine = reservations.get(id)
  if (mine === undefined) return true
  let cpus = 0
  let memory = 0
  for (const r of running) {
    const theirs = reservations.get(r)
    if (theirs === undefined) continue
    cpus += theirs.cpus ?? 0
    memory += theirs.memory ?? 0
  }
  return (
    fitsAxis(mine.cpus ?? 0, cpus, running.length, budgets.cpus) &&
    fitsAxis(mine.memory ?? 0, memory, running.length, budgets.memory)
  )
}

function fitsAxis(cost: number, reserved: number, holders: number, budget: number): boolean {
  if (cost === 0) return true
  return cost <= budget ? reserved + cost <= budget : holders === 0
}

export class Packing {
  /** What each task reserves; replaced when a history server's numbers land. */
  reservations: ReadonlyMap<string, ResourceEstimate>
  private nodes: readonly TaskNode[] = []
  private chains: ReadonlyMap<string, number> | undefined
  private readonly done = new Set<string>()
  /**
   * Servers that got ready: out of the running tasks, and still in memory. Each
   * with its config, as `vx watch` keeps one up into its next run while that is
   * the same.
   */
  private readonly servers = new Map<string, string>()
  /** Who still needs each server or group, dropped from the end as they finish. */
  private dependants: Map<string, { requested: boolean; needing: TaskNode[] }> | undefined
  private held: string | undefined
  private left: Left | undefined

  constructor(reservations: ReadonlyMap<string, ResourceEstimate>) {
    this.reservations = reservations
  }

  /** The tasks as `schedule` orders them, each with its remaining chain in ms. */
  order(nodes: readonly TaskNode[], chains: ReadonlyMap<string, number>): void {
    this.nodes = nodes
    this.chains = chains
    this.dependants = undefined
    if (this.servers.size === 0) return
    const configs = new Map(nodes.map((n) => [n.id, n.config]))
    for (const [id, config] of this.servers)
      if (JSON.stringify(configs.get(id)) !== config) this.servers.delete(id)
  }

  /** A run begins: one plugin serves every run of `vx watch`, and its servers outlive each. */
  begin(): void {
    this.done.clear()
    this.dependants = undefined
    this.held = undefined
    this.left = undefined
  }

  finished(node: TaskNode, ok: boolean): void {
    this.done.add(node.id)
    if (ok && node.config.exec?.persistent !== undefined && this.reservations.has(node.id))
      this.servers.set(node.id, JSON.stringify(node.config))
    else this.servers.delete(node.id)
    this.left?.take(node.id)
    for (const s of this.servers.keys()) if (!this.serves(s)) this.servers.delete(s)
  }

  admit(id: string, running: readonly string[], budgets: Budgets): boolean {
    // With nothing running, no task's end would ask again: anything starts,
    // beside any server.
    if (running.length === 0) {
      this.held = undefined
      return true
    }
    if (this.held === id) this.held = undefined
    // Up since the last run: its memory is counted already.
    if (this.servers.has(id)) return true
    const beside =
      this.servers.size === 0
        ? running
        : [...this.servers.keys(), ...running.filter((r) => !this.servers.has(r))]
    if (admits(id, beside, this.reservations, budgets))
      // Not into the room a held task waits for.
      return (
        this.held === undefined || admits(this.held, [...beside, id], this.reservations, budgets)
      )
    if (this.held === undefined && this.decides(id, budgets)) this.held = id
    return false
  }

  /**
   * Does the run end no sooner than this task's chain does? Then every small
   * task let past it moves the end. Before that, the small ones cost nothing,
   * and holding room for it idles workers: held always, 60 to 92 % of
   * simulated runs got slower.
   */
  private decides(id: string, budgets: Budgets): boolean {
    const chain = this.chains?.get(id)
    if (this.chains === undefined || chain === undefined) return false
    if (this.left?.chains !== this.chains || this.left.reservations !== this.reservations)
      this.left = leftOf(this.nodes, this.chains, this.reservations, this.done, budgets)
    return chain >= Math.max(this.left.ms / budgets.cpus, this.left.mbMs / budgets.memory)
  }

  /** Is this server or group still needed? As core stops one nothing needs, unless it was asked for. */
  private serves(id: string): boolean {
    this.dependants ??= dependantsOf(this.nodes)
    const of = this.dependants.get(id)
    if (of === undefined || of.requested) return true
    const { needing } = of
    while (needing.length > 0) {
      const n = needing.at(-1)!
      if (!this.done.has(n.id)) return true
      const holds = n.config.exec === undefined || n.config.exec.persistent !== undefined
      if (holds && this.serves(n.id)) return true
      needing.pop()
    }
    return false
  }
}

function dependantsOf(
  nodes: readonly TaskNode[],
): Map<string, { requested: boolean; needing: TaskNode[] }> {
  const out = new Map(
    nodes.map((n) => [n.id, { requested: n.requested, needing: [] as TaskNode[] }]),
  )
  for (const n of nodes) for (const d of n.deps) out.get(d)?.needing.push(n)
  return out
}

/** What is left of a run: its time, and its time by the memory it reserves. */
interface Left {
  readonly chains: ReadonlyMap<string, number>
  readonly reservations: ReadonlyMap<string, ResourceEstimate>
  ms: number
  mbMs: number
  take(id: string): void
}

/** Summed once an ordering, then kept as tasks end: a refusal walks nothing. */
function leftOf(
  nodes: readonly TaskNode[],
  chains: ReadonlyMap<string, number>,
  reservations: ReadonlyMap<string, ResourceEstimate>,
  done: ReadonlySet<string>,
  budgets: Budgets,
): Left {
  // A task's own time is its chain less the longest chain after it.
  const after = new Map<string, number>()
  for (const n of nodes)
    for (const d of n.deps) after.set(d, Math.max(after.get(d) ?? 0, chains.get(n.id) ?? 0))
  const own = new Map<string, number>()
  const mbMs = (id: string, ms: number): number =>
    ms * Math.min(reservations.get(id)?.memory ?? 0, budgets.memory)
  const left: Left = {
    chains,
    reservations,
    ms: 0,
    mbMs: 0,
    take(id) {
      const ms = own.get(id)
      if (ms === undefined) return
      own.delete(id)
      left.ms -= ms
      left.mbMs -= mbMs(id, ms)
    },
  }
  for (const n of nodes) {
    if (done.has(n.id)) continue
    const ms = (chains.get(n.id) ?? 0) - (after.get(n.id) ?? 0)
    own.set(n.id, ms)
    left.ms += ms
    left.mbMs += mbMs(n.id, ms)
  }
  return left
}
