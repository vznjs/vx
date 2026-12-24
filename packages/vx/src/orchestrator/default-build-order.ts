import { isDefaultBuild, isGroupTask, setTwinOf, type TaskNode } from '../graph/index.js'
import { undeclaredWriteReach } from '../sandbox/index.js'
import { mayWriteIn, relPosix, staticPrefix } from '../util/index.js'
import { topoOrder } from './stable-keys.js'

/**
 * Whether `node` may leave a file in its project before a dependant starts:
 * one it declares (`'declared'`), or one no config names (`'may'`). A file
 * git ignores is in no build's key.
 */
function writesProject(
  node: TaskNode,
  workspaceRoot: string,
  ignored: ReadonlySet<string>,
): 'declared' | 'may' | undefined {
  const { exec, outputs } = node.config
  if (exec === undefined || exec.persistent !== undefined) return undefined
  const rel = relPosix(workspaceRoot, node.projectDir)
  if (
    outputs?.files?.some(
      (o) => !o.startsWith('!') && !ignored.has(rel === '' ? o : `${rel}/${o}`),
    ) === true
  )
    return 'declared'
  if (node.config.cache === true) return undefined
  // Any reach at all: which nested project it is does not matter here.
  return undeclaredWriteReach(node, workspaceRoot, []) === 'none' ? undefined : 'may'
}

/**
 * The default builds whose projects a task's root outputs may lie in: a schema
 * package's generator writes a client package's sources. Found up from each
 * path: every output against every project was tasks times packages.
 */
function rootWrites(
  nodes: ReadonlyMap<string, TaskNode>,
  builds: ReadonlyMap<string, TaskNode>,
  workspaceRoot: string,
  ignored: ReadonlySet<string>,
): (node: TaskNode) => readonly TaskNode[] {
  const byDir = new Map<string, TaskNode | undefined>()
  const dirs = new Map<string, TaskNode | undefined>()
  for (const n of nodes.values()) dirs.set(n.projectDir, builds.get(n.projectName))
  for (const [dir, build] of dirs) byDir.set(relPosix(workspaceRoot, dir), build)
  const known = new Map<string, readonly TaskNode[]>()
  const of = (glob: string): readonly TaskNode[] => {
    const at = staticPrefix(glob)
    const prefix = at === '.' ? '' : at
    // The nearest project alone: no other reads into it.
    const found = new Set<TaskNode | undefined>()
    for (let dir = prefix; ; dir = dir.slice(0, Math.max(0, dir.lastIndexOf('/')))) {
      if (byDir.has(dir)) found.add(byDir.get(dir))
      if (byDir.has(dir) || dir === '') break
    }
    for (const [dir, build] of byDir)
      if (dir.startsWith(prefix) && dir !== prefix && mayWriteIn(glob, dir)) found.add(build)
    return [...found].filter((b) => b !== undefined)
  }
  return (node) =>
    (node.config.outputs?.workspaceFiles ?? []).flatMap((glob) => {
      if (glob.startsWith('!') || ignored.has(glob)) return []
      let at = known.get(glob)
      if (at === undefined) known.set(glob, (at = of(glob)))
      return at
    })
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

const within = (a: Bits, b: Bits): boolean => a.every((w, i) => (w & ~b[i]!) === 0)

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
 * The nodes that would wait for themselves were each to wait for what `more`
 * names too, by loop (Tarjan's strongly connected components, no recursion).
 */
function loops(
  order: readonly TaskNode[],
  more: (id: string) => readonly string[],
): Map<string, number> {
  const depsOf = new Map(order.map((n) => [n.id, [...n.deps, ...more(n.id)]]))
  const low = new Map<string, number>()
  const open: string[] = []
  const closed = new Set<string>()
  const found = new Map<string, number>()
  for (const { id: root } of order) {
    if (low.has(root)) continue
    const path: { id: string; at: number; next: number }[] = []
    const enter = (id: string): void => {
      path.push({ id, at: low.size, next: 0 })
      low.set(id, low.size)
      open.push(id)
    }
    enter(root)
    while (path.length > 0) {
      const { id, at, next } = path.at(-1)!
      const dep = depsOf.get(id)![next]
      if (dep !== undefined) {
        path.at(-1)!.next++
        if (!low.has(dep)) enter(dep)
        else if (!closed.has(dep)) low.set(id, Math.min(low.get(id)!, low.get(dep)!))
        continue
      }
      path.pop()
      const up = path.at(-1)
      if (up !== undefined) low.set(up.id, Math.min(low.get(up.id)!, low.get(id)!))
      if (low.get(id) !== at) continue
      const loop = open.splice(open.lastIndexOf(id))
      for (const n of loop) {
        closed.add(n)
        if (loop.length > 1) found.set(n, at)
      }
    }
  }
  return found
}

/** 1,600 packages whose tests wait for `^build` and `^typecheck` asked for 40,000: 19 s of planning. */
const MAX_TWINS = 500

/**
 * Order each default `build` behind the tasks that may write the files it is
 * keyed on, for each command that waits for both: keyed first,
 * the build named the files of before, and that command's result was saved
 * under them. Its config cannot say so, as vx wrote it.
 *
 * Behind a task that may write no file it names, the order is that command's
 * alone. Where another waits for the same build and not for the writer, the
 * first gets a twin of the build (and of the groups between) that waits:
 * ordered for all, a failed type check of a library skipped every build that
 * uses it, and a slow one held them up. Behind one that declares a file git
 * does not ignore the order is for all: a build beside a generator was keyed
 * before it wrote, and saved on no fresh machine.
 *
 * A graph gets no more than about `twins` of them. Past that a build waits for
 * the writers its askers share: one that then writes after the build's key was
 * taken leaves the command unsaved, never saved under it.
 *
 * `ignored`: `GitFilesCache.ignoredOutputs`.
 */
export function orderDefaultBuilds(
  nodes: Map<string, TaskNode>,
  workspaceRoot: string,
  ignored: ReadonlySet<string> = new Set(),
  twins = MAX_TWINS,
): void {
  const builds = new Map<string, TaskNode>()
  for (const n of nodes.values()) if (isDefaultBuild(n.config)) builds.set(n.projectName, n)
  if (builds.size === 0) return
  const depended = new Set<string>()
  for (const n of nodes.values()) for (const d of n.deps) depended.add(d)
  // Numbered past the builds: a bit each, whatever project they are of.
  // One that declares a file for one build and only may write for another is two.
  const writers: TaskNode[] = []
  const writes: ReadonlySet<TaskNode>[] = []
  const declared: boolean[] = []
  const write = (n: TaskNode, at: ReadonlySet<TaskNode>, declares: boolean): void => {
    if (at.size === 0) return
    writers.push(n)
    writes.push(at)
    declared.push(declares)
  }
  const rooted = rootWrites(nodes, builds, workspaceRoot, ignored)
  for (const n of nodes.values()) {
    const at = new Set(n.config.exec === undefined ? [] : rooted(n))
    const own = builds.get(n.projectName)
    const how =
      own === undefined || at.has(own) ? undefined : writesProject(n, workspaceRoot, ignored)
    if (how === 'declared') at.add(own!)
    write(n, at, true)
    // One that names no file matters only to who waits for it.
    if (how === 'may' && depended.has(n.id)) write(n, new Set([own!]), false)
  }
  if (writers.length === 0) return
  const written = [...new Set(writes.flatMap((at) => [...at]))]
  const bitOf = new Map([...writers, ...written].map((n, i) => [n.id, i]))
  const words = (writers.length + written.length + 31) >>> 5

  const order = topoOrder(nodes).map((id) => nodes.get(id)!)
  const below = unionBelow(
    order,
    words,
    () => true,
    (dep, rows) => [rows.get(dep), bitOf.get(dep)],
  )
  // `bitOf` names the second of a task that is two writers.
  const second = [...writers.keys()].filter((i) => i > 0 && writers[i] === writers[i - 1])
  for (const row of new Set(below.values()))
    for (const i of second) if (has(row, i)) add(row, i - 1)
  /** Whether `w` waits for its package's `build` by way of another package alone. */
  const inCircle = (w: TaskNode, build: TaskNode): boolean => {
    if (w.projectName !== build.projectName) return false
    const own = new Set([w])
    for (const n of own)
      for (const d of n.deps) {
        if (d === build.id) return false
        const dep = nodes.get(d)
        if (dep?.projectName === w.projectName) own.add(dep)
      }
    return true
  }
  const writersOf = new Map<string, Bits>()
  for (const [i, w] of writers.entries()) {
    const under = below.get(w.id)
    for (const build of writes[i]!) {
      // One that waits for the build has its own look at the files: not one its
      // package's circle has wait, beside which every other task keyed the old ones.
      if (under !== undefined && has(under, bitOf.get(build.id)!) && !inCircle(w, build)) continue
      const own = writersOf.get(build.id) ?? new Uint32Array(words)
      add(own, i)
      writersOf.set(build.id, own)
    }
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
  const commands = order.filter((n) => !isGroupTask(n) && n.deps.some((d) => reach.has(d)))
  // The declared writers some command waits for beside their build.
  const forAll = new Uint32Array(words)
  for (const node of commands) {
    const waits = below.get(node.id)
    if (waits === undefined) continue
    for (const dep of node.deps) {
      const at = reach.get(dep)
      if (at !== undefined) for (let i = 0; i < words; i++) forAll[i]! |= at[i]! & waits[i]!
    }
  }
  // Named beside a build that nothing says waits for it (`vx run gen build`).
  for (const [i, w] of writers.entries()) if (!depended.has(w.id)) add(forAll, i)
  for (const i of writers.keys()) if (declared[i] !== true) forAll[i >>> 5]! &= ~(1 << (i & 31))
  const shared = keyOf(forAll) !== ''
  // In a loop of writers that wait for each other's builds, a command waits
  // for those before it in one fixed order; for the rest, by its own config.
  const loopOf = shared
    ? loops(order, (id) => {
        const own = writersOf.get(id)
        return own === undefined
          ? []
          : writers.filter((_, i) => has(own, i) && has(forAll, i)).map((w) => w.id)
      })
    : new Map<string, number>()
  const place = new Map(loopOf.size === 0 ? [] : order.map((n, i) => [n.id, i]))
  /** The shared writers `node` can wait for: none that waits for it. */
  const sharedFor = (node: TaskNode): Bits => {
    const loop = loopOf.get(node.id)
    if (loop === undefined) return forAll
    const bits = forAll.slice()
    for (const [i, w] of writers.entries())
      if (loopOf.get(w.id) === loop && place.get(w.id)! >= place.get(node.id)!)
        bits[i >>> 5]! &= ~(1 << (i & 31))
    return bits
  }
  const waitsOf = (node: TaskNode): Bits => {
    const waits = below.get(node.id) ?? nothing
    if (!shared) return waits
    const more = sharedFor(node)
    return waits.map((w, i) => w | more[i]!)
  }
  const seen = new Set<string>()
  for (const node of commands) {
    const deps = `${loopOf.has(node.id) ? node.id : ''}\0${node.deps.join('\0')}`
    if (!seen.has(deps)) ask(node, waitsOf(node))
    seen.add(deps)
  }
  // Past the limit, by group: what each set asked of it comes down to. Never
  // more than was asked, so no command waits for a task it did not name.
  const fewer = new Map<string, (key: string) => string>()
  let made = 0
  for (const node of order.toReversed()) {
    let sets = asked.get(node.id)
    if (sets === undefined || !isGroupTask(node)) continue
    // A group's dependants have all asked by now: they come before it here.
    if (made + sets.size - 1 > twins && sets.size > 2) {
      const all = both(reach.get(node.id)!, forAll)
      const less = new Set<string>()
      let most: Bits | undefined
      let common: Bits | undefined
      for (const [key, waits] of sets) {
        if (within(all, waits)) {
          most = most === undefined ? waits : both(most, waits)
          continue
        }
        less.add(key)
        common = common === undefined ? waits : both(common, waits)
      }
      const few = new Map<string, Bits>()
      if (most !== undefined) few.set(keyOf(most), most)
      if (common !== undefined) few.set(keyOf(common), common)
      const [forMost, forLess] = [most, common].map((w) => (w === undefined ? '' : keyOf(w)))
      fewer.set(node.id, (key) => (less.has(key) ? forLess! : forMost!))
      asked.set(node.id, (sets = few))
    }
    made += sets.size - 1
    for (const waits of sets.values()) ask(node, waits)
  }

  // By group and what is asked of it, the node that answers.
  const answers = new Map<string, Map<string, string>>()
  const depsFor = (deps: readonly string[], waits: Bits): string[] =>
    deps.map((d) => {
      const at = reach.get(d)
      if (at === undefined) return d
      const key = keyOf(both(at, waits))
      return answers.get(d)!.get(fewer.get(d)?.(key) ?? key)!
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
  for (const node of commands) node.deps = depsFor(node.deps, waitsOf(node)).sort()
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
