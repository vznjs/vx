// The importers each importer reaches through installed packages, from the
// graph its digest folds: a registry package's dependency the install
// resolved to a workspace package (npm and bun link it when the workspace
// satisfies the range, Yarn's transparent workspaces, a pnpm override to
// `workspace:`). Read from each importer's own dependencies alone, such a
// workspace was no edge, so the dependent's key folded none of its task's
// key, and an edit to it replayed the dependent's old output.

/**
 * What a lockfile records of one importer's links to the workspace's other
 * importers: dependency name → importer directory (root-relative POSIX,
 * `.` for the root). Core's claim keeps it in its memo as the claim's links.
 */
export interface LockfileImporter {
  /** The entries it installs that resolve to an importer. */
  readonly deps: Readonly<Record<string, string>>
  /** Its peers that resolve to an importer, each with no installed entry of the same name. */
  readonly peers: Readonly<Record<string, string>>
  /**
   * The importers it reaches only through installed packages, sorted: a
   * registry package's dependency the install resolved to a workspace.
   */
  readonly transitive?: readonly string[]
}

/**
 * Each importer's other importers it reaches by a path through one or more
 * package nodes, sorted; one with none is left out. `nodes` maps each node
 * that stands for an importer to its dir: the importer's own, and an entry
 * that only links it (npm's `link: true`, bun's `workspace:` package, a
 * yarn `link:`), so a direct link is no path through a package. Walked
 * backwards from each package node with an edge into an importer, through
 * package nodes alone: a lockfile with no such path costs a pass over the
 * edges.
 */
export function reachedImporters(
  edges: readonly (readonly number[])[],
  nodes: ReadonlyMap<number, string>,
): Map<string, string[]> {
  const into: number[][] = Array.from({ length: edges.length }, () => [])
  for (let v = 0; v < edges.length; v++) for (const w of edges[v]!) into[w]!.push(v)
  const targets = new Map<string, number[]>()
  for (const [i, dir] of nodes) {
    const list = targets.get(dir)
    if (list === undefined) targets.set(dir, [i])
    else list.push(i)
  }
  const found = new Map<string, Set<string>>()
  // Which target last visited a node: no set to clear per target.
  const seen = new Int32Array(edges.length)
  let stamp = 0
  for (const [target, own] of targets) {
    stamp++
    const stack: number[] = []
    const visit = (u: number): void => {
      const dir = nodes.get(u)
      if (dir === undefined) {
        if (seen[u] !== stamp) {
          seen[u] = stamp
          stack.push(u)
        }
      } else if (dir !== target) {
        let set = found.get(dir)
        if (set === undefined) found.set(dir, (set = new Set()))
        set.add(target)
      }
    }
    for (const t of own) for (const u of into[t]!) if (!nodes.has(u)) visit(u)
    while (stack.length > 0) for (const v of into[stack.pop()!]!) visit(v)
  }
  return new Map([...found].map(([dir, set]) => [dir, [...set].sort()]))
}

/**
 * `links` with `transitive` set to what `reached` names beyond its deps and
 * peers; unchanged when that is nothing, so a lockfile with no such path
 * memoises what it did.
 */
export function withTransitive<T extends { deps: object; peers: object }>(
  links: T,
  reached: readonly string[] | undefined,
): T & { transitive?: readonly string[] } {
  if (reached === undefined) return links
  const direct = new Set<string>([
    ...(Object.values(links.deps) as string[]),
    ...(Object.values(links.peers) as string[]),
  ])
  const transitive = reached.filter((d) => !direct.has(d))
  return transitive.length === 0 ? links : { ...links, transitive }
}

/** An empty lockfile graph; `node` adds an id once, with what it folds of its own, and returns its index. */
export function newGraph(): {
  index: Map<string, number>
  material: string[]
  edges: number[][]
  node: (id: string, own: string) => number
} {
  const index = new Map<string, number>()
  const material: string[] = []
  const edges: number[][] = []
  const node = (id: string, own: string): number => {
    let i = index.get(id)
    if (i === undefined) {
      i = material.length
      index.set(id, i)
      material.push(own)
      edges.push([])
    }
    return i
  }
  return { index, material, edges, node }
}

/**
 * What each declared name of an importer brings, for a task's
 * `inputs.external`: the nodes its edges reach and the material only it
 * adds (an unresolved spec, a copy's content, which field declares it).
 */
export type NamedEdges = Map<number, Map<string, { targets: number[]; material: string }>>

/** Records that `name`, declared by the importer at `from`, brings `target` and/or `material`. */
export function tagName(
  named: NamedEdges,
  from: number,
  name: string,
  target?: number,
  material?: string,
): void {
  let byName = named.get(from)
  if (byName === undefined) named.set(from, (byName = new Map()))
  let held = byName.get(name)
  if (held === undefined) byName.set(name, (held = { targets: [], material: '' }))
  if (target !== undefined) held.targets.push(target)
  if (material !== undefined) held.material += `\n${material}`
}

/** `sectionsOf`'s lines (`field\0name`) by name. */
export function sectionsByName(sections: string | undefined): Map<string, string> {
  const out = new Map<string, string>()
  for (const line of (sections ?? '').split('\n')) {
    if (line === '') continue
    const name = line.slice(line.indexOf('\0') + 1)
    out.set(name, out.has(name) ? `${out.get(name)}\n${line}` : line)
  }
  return out
}

const hex = (s: string): string => Bun.hash.xxHash3(s).toString(16).padStart(16, '0')

/**
 * Each importer's external digests (`LockfileClaimOptions.external`) over
 * the graph `importerDigests` folded: a name is its material and its
 * targets' reach digests; `install` is the global digest, the importer's
 * own material (`own`, what it holds beyond its names) and every edge no
 * name claims (an extension, a link the parser added after). An edge a
 * name claims that the final graph no longer holds (an override that
 * rewired it) cannot be told apart, so that importer keys every name on
 * its whole reach: never narrower than the graph.
 */
export function externalDigests(
  edges: readonly (readonly number[])[],
  reach: readonly string[],
  importers: ReadonlyMap<string, number>,
  own: ReadonlyMap<number, string>,
  named: NamedEdges,
  global: string,
): Map<string, { install: string; names: Map<string, string> }> {
  const out = new Map<string, { install: string; names: Map<string, string> }>()
  for (const [dir, i] of importers) {
    const byName = named.get(i) ?? new Map<string, { targets: number[]; material: string }>()
    const left = new Map<number, number>()
    for (const t of edges[i]!) left.set(t, (left.get(t) ?? 0) + 1)
    let rewired = false
    for (const { targets } of byName.values())
      for (const t of targets) {
        const n = left.get(t) ?? 0
        if (n === 0) rewired = true
        else left.set(t, n - 1)
      }
    const names = new Map<string, string>()
    if (rewired) {
      const whole = hex(`${global}\0${reach[i]!}`)
      for (const name of byName.keys()) names.set(name, whole)
      out.set(dir, { install: whole, names })
      continue
    }
    for (const [name, { targets, material }] of byName) {
      const reached = targets.map((t) => reach[t]!).sort()
      names.set(name, hex(`${name}\0${material}\0${reached.join('\0')}`))
    }
    const loose = [...left].flatMap(([t, n]) => Array.from({ length: n }, () => reach[t]!)).sort()
    out.set(dir, { install: hex(`${global}\0${own.get(i) ?? ''}\0${loose.join('\0')}`), names })
  }
  return out
}
