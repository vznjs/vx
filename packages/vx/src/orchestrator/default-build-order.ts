import { isDefaultBuild, isGroupTask, setTwinOf, type TaskNode } from '../graph/index.js'
import { undeclaredWriteReach } from '../sandbox/index.js'
import { topoOrder } from './stable-keys.js'

/** Whether `node` may leave a file in its project before a dependant starts. */
function writesProject(node: TaskNode, workspaceRoot: string): boolean {
  const { exec, outputs } = node.config
  if (exec === undefined || exec.persistent !== undefined) return false
  if (node.config.cache === true) return (outputs?.files?.length ?? 0) > 0
  // Any reach at all: which nested project it is does not matter here.
  return undeclaredWriteReach(node, workspaceRoot, []) !== 'none'
}

/** Bits over the writers at hand. */
type Bits = Uint32Array

const has = (bits: Bits, i: number): boolean => (bits[i >>> 5]! & (1 << (i & 31))) !== 0
const add = (bits: Bits, i: number): void => {
  bits[i >>> 5]! |= 1 << (i & 31)
}
const keyOf = (bits: Bits): string => (bits.some((w) => w !== 0) ? bits.join() : '')
function both(a: Bits, b: Bits): Bits {
  const out = new Uint32Array(a.length)
  for (let i = 0; i < out.length; i++) out[i] = a[i]! & b[i]!
  return out
}

/** For each node, the union of what `of` says of its deps. Same deps share one row. */
function unionBelow(
  order: readonly TaskNode[],
  words: number,
  from: (node: TaskNode) => boolean,
  of: (dep: string, rows: ReadonlyMap<string, Bits>) => [Bits | undefined, number | undefined],
): Map<string, Bits> {
  const rows = new Map<string, Bits>()
  const byDeps = new Map<string, Bits | undefined>()
  for (const node of order) {
    if (!from(node)) continue
    const key = node.deps.join('\0')
    let bits = byDeps.get(key)
    if (bits === undefined && !byDeps.has(key)) {
      for (const dep of node.deps) {
        const [under, bit] = of(dep, rows)
        if (under === undefined && bit === undefined) continue
        bits ??= new Uint32Array(words)
        if (under !== undefined) for (let i = 0; i < words; i++) bits[i]! |= under[i]!
        if (bit !== undefined) add(bits, bit)
      }
      byDeps.set(key, bits)
    }
    if (bits !== undefined) rows.set(node.id, bits)
  }
  return rows
}

/**
 * Order each default `build` behind the tasks of its project that may write
 * the files it is keyed on, for each command that waits for both: keyed first,
 * the build named the files of before, and that command's result was saved
 * under them. Its config cannot say so, as vx wrote it.
 *
 * The order is that command's alone. Where another waits for the same build
 * and not for the writer, the first gets a twin of the build (and of the groups
 * between) that waits: ordered for all, a failed type check of a library
 * skipped every build that uses it, and a slow one held them up.
 */
export function orderDefaultBuilds(nodes: Map<string, TaskNode>, workspaceRoot: string): void {
  const builds = new Map<string, TaskNode>()
  for (const n of nodes.values()) if (isDefaultBuild(n.config)) builds.set(n.projectName, n)
  if (builds.size === 0) return
  const depended = new Set<string>()
  for (const n of nodes.values()) for (const d of n.deps) depended.add(d)
  // Numbered past the builds: a bit each, whatever project they are of.
  const writers: TaskNode[] = []
  for (const n of nodes.values())
    if (builds.has(n.projectName) && depended.has(n.id) && writesProject(n, workspaceRoot))
      writers.push(n)
  if (writers.length === 0) return
  const written = [...new Set(writers.map((w) => builds.get(w.projectName)!))]
  const bitOf = new Map([...writers, ...written].map((n, i) => [n.id, i]))
  const words = (bitOf.size + 31) >>> 5

  const order = topoOrder(nodes).map((id) => nodes.get(id)!)
  const below = unionBelow(
    order,
    words,
    () => true,
    (dep, rows) => [rows.get(dep), bitOf.get(dep)],
  )
  const writersOf = new Map<string, Bits>()
  for (const [i, w] of writers.entries()) {
    const build = builds.get(w.projectName)!
    // One that waits for the build has its own look at the files.
    const under = below.get(w.id)
    if (under !== undefined && has(under, bitOf.get(build.id)!)) continue
    const own = writersOf.get(build.id) ?? new Uint32Array(words)
    add(own, i)
    writersOf.set(build.id, own)
  }
  if (writersOf.size === 0) return
  // The writers of the default builds a dependant reaches through groups alone.
  const reach = unionBelow(order, words, isGroupTask, (dep, rows) => {
    const own = writersOf.get(dep)
    const under = rows.get(dep)
    if (own === undefined || under === undefined) return [own ?? under, undefined]
    return [own.map((w, i) => w | under[i]!), undefined]
  })
  for (const [id, own] of writersOf) {
    const under = reach.get(id)
    reach.set(id, under === undefined ? own : own.map((w, i) => w | under[i]!))
  }

  // What is asked of each group, by its dependants: the writers to wait for.
  const asked = new Map<string, Map<string, Bits>>()
  const ask = (node: TaskNode, waits: Bits): void => {
    for (const dep of node.deps) {
      const at = reach.get(dep)
      if (at === undefined) continue
      const wanted = both(at, waits)
      let sets = asked.get(dep)
      if (sets === undefined) asked.set(dep, (sets = new Map()))
      sets.set(keyOf(wanted), wanted)
    }
  }
  const nothing = new Uint32Array(words)
  const seen = new Set<string>()
  const commands = order.filter((node) => {
    if (isGroupTask(node) || !node.deps.some((d) => reach.has(d))) return false
    const deps = node.deps.join('\0')
    if (!seen.has(deps)) ask(node, below.get(node.id) ?? nothing)
    seen.add(deps)
    return true
  })
  for (const node of order.toReversed())
    if (isGroupTask(node)) for (const waits of asked.get(node.id)?.values() ?? []) ask(node, waits)

  // By group and what is asked of it, the node that answers.
  const answers = new Map<string, Map<string, string>>()
  const depsFor = (deps: readonly string[], waits: Bits): string[] =>
    deps.map((d) => {
      const at = reach.get(d)
      return at === undefined ? d : answers.get(d)!.get(keyOf(both(at, waits)))!
    })
  for (const node of order) {
    const sets = asked.get(node.id)
    if (sets === undefined || !isGroupTask(node)) continue
    const ids = new Map<string, string>()
    answers.set(node.id, ids)
    const own = writersOf.get(node.id)
    const { deps } = node
    for (const [key, waits] of sets) {
      if (key === '') {
        ids.set(key, node.id)
        continue
      }
      const at = sets.size === 1 ? node : twinOf(node, nodes)
      ids.set(key, at.id)
      const next = depsFor(deps, waits)
      if (own !== undefined) {
        const first = writers.filter((w, i) => has(own, i) && has(waits, i) && !next.includes(w.id))
        if (first.length > 0) {
          at.orderOnly = [...(node.orderOnly ?? []), ...first.map((w) => w.id)].sort()
          next.push(...first.map((w) => w.id))
        }
      }
      at.deps = next.sort()
    }
  }
  for (const node of commands) node.deps = depsFor(node.deps, below.get(node.id) ?? nothing).sort()
}

/** A second node for `node`, keyed and named as it is. */
function twinOf(node: TaskNode, nodes: Map<string, TaskNode>): TaskNode {
  let n = 2
  while (nodes.has(`${node.id} (${n})`)) n++
  const twin: TaskNode = { ...node, id: `${node.id} (${n})`, requested: false }
  delete twin.surfaced
  setTwinOf(twin, node.id)
  nodes.set(twin.id, twin)
  return twin
}
