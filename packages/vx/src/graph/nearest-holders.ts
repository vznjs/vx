// `^name` for many tasks: the nearest holders below each package, found once.
// One walk per task went over the shared lower packages again for every
// package above them: 9.4 s of a dry run of 8,000 where three declare `gen`.

import type { PackageGraph } from '../workspace/index.js'

/** The nearest holders below a package, in the order a depth-first walk meets them. */
export type HoldersBelow = (name: string) => readonly string[]

/**
 * `holds` says which packages stop the walk; any other is passed through. A
 * package on a cycle may be its own holder: a caller leaves itself out.
 */
export function nearestHolders(
  packageGraph: PackageGraph,
  holds: (name: string) => boolean,
): HoldersBelow {
  const below = new Map<string, readonly string[]>()
  const held = new Map<string, boolean>()
  const isHolder = (name: string): boolean => {
    let h = held.get(name)
    if (h === undefined) held.set(name, (h = holds(name)))
    return h
  }

  // What `members` (packages on one cycle, or one) reach outside themselves.
  // Lists alike are one array: most packages of a workspace share theirs.
  const join = (members: readonly string[]): readonly string[] => {
    const parts = new Set<readonly string[]>()
    let only: readonly string[] | undefined
    const out = new Set<string>()
    for (const member of members) {
      const deps = packageGraph.directDeps(member)
      // Last first, as the walk pops them.
      for (let i = deps.length - 1; i >= 0; i--) {
        const dep = deps[i]!
        if (isHolder(dep)) {
          out.add(dep)
          continue
        }
        const list = below.get(dep)
        // On this same cycle: its own deps are read above or below.
        if (list === undefined || parts.has(list)) continue
        parts.add(list)
        if (out.size === 0) only = list
        for (const h of list) out.add(h)
      }
    }
    return only !== undefined && only.length === out.size ? only : [...out]
  }

  // Tarjan, iterative, over the packages passed through alone.
  const find = (start: string): void => {
    const index = new Map<string, number>()
    const low = new Map<string, number>()
    const open: string[] = []
    const work: Array<[name: string, next: number]> = []
    const enter = (name: string): void => {
      low.set(name, index.size)
      index.set(name, index.size)
      open.push(name)
      work.push([name, 0])
    }
    enter(start)
    while (work.length > 0) {
      const top = work[work.length - 1]!
      const [name] = top
      const deps = packageGraph.directDeps(name)
      if (top[1] < deps.length) {
        const dep = deps[top[1]++]!
        if (isHolder(dep) || below.has(dep)) continue
        if (!index.has(dep)) enter(dep)
        else low.set(name, Math.min(low.get(name)!, index.get(dep)!))
        continue
      }
      work.pop()
      const parent = work[work.length - 1]
      if (parent !== undefined) low.set(parent[0], Math.min(low.get(parent[0])!, low.get(name)!))
      if (low.get(name) !== index.get(name)) continue
      const members = open.splice(open.lastIndexOf(name))
      const list = join(members)
      for (const member of members) below.set(member, list)
    }
  }

  return (name) => {
    const out = new Set<string>()
    const deps = packageGraph.directDeps(name)
    let only: readonly string[] | undefined
    for (let i = deps.length - 1; i >= 0; i--) {
      const dep = deps[i]!
      if (isHolder(dep)) {
        out.add(dep)
        continue
      }
      if (!below.has(dep)) find(dep)
      const list = below.get(dep)!
      if (list === only) continue
      if (out.size === 0) only = list
      for (const h of list) out.add(h)
    }
    return only !== undefined && only.length === out.size ? only : [...out]
  }
}
