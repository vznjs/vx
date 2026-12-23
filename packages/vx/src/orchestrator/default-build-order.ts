import { isDefaultBuild, isGroupTask, type TaskNode } from '../graph/index.js'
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

/**
 * Order each default `build` behind the tasks of its project that may write
 * the files it is keyed on, where one command waits for both: keyed first, the
 * build named the files of before, and that command's result was saved under
 * them. Its config cannot say so, as vx wrote it. The command waits for no
 * more than it did.
 */
export function orderDefaultBuilds(nodes: Map<string, TaskNode>, workspaceRoot: string): void {
  const builds = new Map<string, TaskNode>()
  for (const n of nodes.values()) if (isDefaultBuild(n.config)) builds.set(n.projectName, n)
  if (builds.size === 0) return
  const own = new Map<string, TaskNode[]>()
  for (const n of nodes.values()) {
    if (!builds.has(n.projectName) || !writesProject(n, workspaceRoot)) continue
    const list = own.get(n.projectName)
    if (list === undefined) own.set(n.projectName, [n])
    else list.push(n)
  }
  if (own.size === 0) return

  // What each node waits for, as bits over the projects at hand: a row for
  // their builds, then one for each project's first writer, second, and so on.
  // Most writers first, so a row ends with the last project that has one: one
  // project's 300 end-to-end tasks made 300 rows as wide as the workspace.
  const names = [...own.keys()].sort((a, b) => own.get(b)!.length - own.get(a)!.length)
  const row = (names.length + 31) >>> 5
  /** Where each writer row starts; the last entry is the size of all. */
  const starts = [row]
  for (let k = 0; k < own.get(names[0]!)!.length; k++) {
    let wide = names.length
    while (own.get(names[wide - 1]!)!.length <= k) wide--
    starts.push(starts[k]! + ((wide + 31) >>> 5))
  }
  const size = starts.at(-1)!
  const bitOf = new Map<string, number>()
  for (const [i, name] of names.entries()) {
    bitOf.set(builds.get(name)!.id, i)
    for (const [k, w] of own.get(name)!.entries()) bitOf.set(w.id, starts[k]! * 32 + i)
  }
  const below = new Map<string, Uint32Array>()
  const byDeps = new Map<string, { bits: Uint32Array | undefined; met: boolean }>()
  const met = new Uint32Array(size)
  for (const id of topoOrder(nodes)) {
    const node = nodes.get(id)!
    // Dependants of one `^build` list wait for the same tasks.
    const key = node.deps.join('\0')
    let at = byDeps.get(key)
    if (at === undefined) {
      let bits: Uint32Array | undefined
      for (const dep of node.deps) {
        const under = below.get(dep)
        const bit = bitOf.get(dep)
        if (under === undefined && bit === undefined) continue
        bits ??= new Uint32Array(size)
        if (under !== undefined) for (let i = 0; i < bits.length; i++) bits[i]! |= under[i]!
        if (bit !== undefined) bits[bit >>> 5]! |= 1 << (bit & 31)
      }
      byDeps.set(key, (at = { bits, met: false }))
    }
    const { bits } = at
    if (bits === undefined) continue
    below.set(id, bits)
    if (at.met || isGroupTask(node)) continue
    at.met = true
    for (let k = 0; k + 1 < starts.length; k++)
      for (let i = starts[k]!; i < starts[k + 1]!; i++) met[i]! |= bits[i]! & bits[i - starts[k]!]!
  }

  const added: [build: TaskNode, writer: TaskNode][] = []
  for (const [i, name] of names.entries()) {
    const build = builds.get(name)!
    for (const [k, w] of own.get(name)!.entries()) {
      if ((met[starts[k]! + (i >>> 5)]! & (1 << (i & 31))) === 0) continue
      // One that waits for the build has its own look at the files.
      if (((below.get(w.id)?.[i >>> 5] ?? 0) & (1 << (i & 31))) !== 0) continue
      if (!build.deps.includes(w.id)) added.push([build, w])
    }
  }
  if (added.length === 0) return
  for (const [build, w] of added) {
    build.orderOnly = [...(build.orderOnly ?? []), w.id].sort()
    build.deps = [...build.deps, w.id].sort()
  }
  // Two packages whose generators each wait for the other's build: an order for
  // both is a loop, so each edge stays only where it closes none.
  if (topoOrder(nodes).length === nodes.size) return
  for (const [build, w] of added) drop(build, w.id)
  for (const [build, w] of added) {
    if (reaches(nodes, w, build.id)) continue
    build.orderOnly = [...(build.orderOnly ?? []), w.id].sort()
    build.deps = [...build.deps, w.id].sort()
  }
}

function drop(node: TaskNode, id: string): void {
  node.deps = node.deps.filter((d) => d !== id)
  const order = node.orderOnly!.filter((d) => d !== id)
  if (order.length > 0) node.orderOnly = order
  else delete node.orderOnly
}

function reaches(nodes: ReadonlyMap<string, TaskNode>, from: TaskNode, to: string): boolean {
  const seen = new Set<string>()
  const stack = [from.id]
  while (stack.length > 0) {
    const id = stack.pop()!
    if (id === to) return true
    if (seen.has(id)) continue
    seen.add(id)
    stack.push(...nodes.get(id)!.deps)
  }
  return false
}
