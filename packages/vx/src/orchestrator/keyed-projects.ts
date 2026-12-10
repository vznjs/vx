// The projects a task's cache key answers for: K(T) in
// docs/design/linked-sibling-reads-2026-09.md. A sandboxed task that
// declares `inputs`, cached or not, is granted a sibling's `node_modules` link only when its
// key already moves with that sibling's files, and this is where "already"
// is decided — on the graph, before any hash exists, through the same
// selection the hash path applies (`selectFoldedDeps`).

import path from 'node:path'
import type { TaskConfig } from '../config.js'
import { foldedDeps, isGroupTask, type FoldCandidate, type TaskNode } from '../graph/index.js'
import { grantPrefix } from '../util/index.js'

/**
 * A run's keyed-set lookup: for a task, the directories of every project
 * holding an exec task whose key the task's key folds, transitively. The
 * task itself is not counted.
 *
 * The fold relation is the hash path's, computed on the graph:
 *   - an exec task folds its dependencies as its own `inputs.tasks`
 *     selects them (absent means all);
 *   - a group folds every dependency (`computeGroupKey`); a keyed one
 *     (`inputs`, the default `build`) folds its project's files as a task
 *     does;
 *   - a persistent task is keyed as any task with no `cache`.
 *
 * Every exec task reached contributes its project, cached or not: its key
 * folds its own project's files through its `inputs`, and one with no
 * `inputs` is keyless, so a key that folds it is never stored or read.
 * `tests/keyed-projects.test.ts` holds that to the key itself.
 *
 * Lazy and memoized by task id: only a sandboxed task that executes asks,
 * so a run of hits walks nothing, and a shared subgraph is walked once.
 */
export function keyedProjects(
  nodes: ReadonlyMap<string, TaskNode>,
  keyOnly: ReadonlyMap<string, TaskNode> = new Map(),
): (node: TaskNode) => ReadonlySet<string> {
  const nodeOf = (id: string): TaskNode => nodes.get(id) ?? keyOnly.get(id)!
  const below = new Map<string, ReadonlySet<string>>()
  // Post-order on an explicit stack: a fold is as deep as the graph, and a
  // recursion per edge threw `RangeError` at the 50,000 the builder takes. A
  // frame's folded dependencies are listed when it is first reached and
  // combined once each has its set.
  return (root) => {
    const stack: Array<[node: TaskNode, deps: FoldCandidate[] | undefined]> = [[root, undefined]]
    while (stack.length > 0) {
      const frame = stack[stack.length - 1]!
      const [node, deps] = frame
      if (below.has(node.id)) {
        stack.pop()
        continue
      }
      if (deps === undefined) {
        frame[1] = foldedDeps(node, nodeOf)
        for (const { node: dep } of frame[1]) if (!below.has(dep.id)) stack.push([dep, undefined])
        continue
      }
      stack.pop()
      const out = new Set<string>()
      for (const { node: dep } of deps) {
        if (!isGroupTask(dep) || dep.config.inputs !== undefined) out.add(dep.projectDir)
        for (const dir of below.get(dep.id)!) out.add(dir)
      }
      below.set(node.id, out)
    }
    return below.get(root.id)!
  }
}

/**
 * A run's lookup of the exec tasks whose outputs a sandboxed task may read:
 * those its key folds, through a group to its members, never past an exec
 * task. Their outputs are what their keys answer for, and this key folds
 * those keys, so a read of them can never replay stale (the toolchain
 * rule: a `tools` project builds Node, every dependant runs it). A
 * dependency `inputs.tasks` leaves out is ordered, not read.
 */
export function readableDeps(
  nodes: ReadonlyMap<string, TaskNode>,
  keyOnly: ReadonlyMap<string, TaskNode> = new Map(),
): (node: TaskNode) => readonly TaskNode[] {
  const nodeOf = (id: string): TaskNode => nodes.get(id) ?? keyOnly.get(id)!
  return (root) => {
    const out = new Map<string, TaskNode>()
    const seen = new Set<string>()
    const stack = foldedDeps(root, nodeOf).map((c) => c.node)
    while (stack.length > 0) {
      const dep = stack.pop()!
      if (seen.has(dep.id)) continue
      seen.add(dep.id)
      if (!isGroupTask(dep)) out.set(dep.id, dep)
      else for (const { node } of foldedDeps(dep, nodeOf)) stack.push(node)
    }
    return [...out.values()]
  }
}

/**
 * A run's lookup of the projects nested in a keyed one, by its directory.
 * A sandboxed task granted a linked package is walled from them: that
 * package's key stops at a nested project (sandbox/request.ts). Built on
 * the first ask, from every node the walk can reach.
 */
export function nestedDirsOf(
  nodes: ReadonlyMap<string, TaskNode>,
  keyOnly: ReadonlyMap<string, TaskNode>,
  nestedDirsByProject: ReadonlyMap<string, readonly string[]>,
): (projectDir: string) => readonly string[] {
  let byDir: Map<string, readonly string[]> | undefined
  return (dir) => {
    if (byDir === undefined) {
      byDir = new Map()
      for (const map of [nodes, keyOnly]) {
        for (const n of map.values()) {
          byDir.set(n.projectDir, nestedDirsByProject.get(n.projectName) ?? [])
        }
      }
    }
    return byDir.get(dir) ?? []
  }
}

/**
 * A run's lookup of the paths git ignores in a project, by its directory,
 * that no task of it names: neither in its outputs (a dependant reads
 * those as `dependencyReads` grants them) nor under a narrower input glob
 * (a directory of ignored files a glob names is keyed). No key answers for
 * them, and no hit lays them: `dist/` a producer wrote under
 * `outputs: { files: [] }` held the last build of any branch, and a
 * dependant granted that package whole read it and cached what it made.
 * `node_modules` stays: the package's own imports resolve there. A task
 * whose outputs may lie anywhere in its project (`*.tsbuildinfo`) walls
 * nothing there. Git is asked each time: a task before this one may have
 * written there.
 */
export function unkeyedIgnoredOf(
  ignoredIn: (dir: string) => Promise<readonly string[]>,
  tasksOf: (projectDir: string) => readonly TaskConfig[],
  workspaceRoot: string,
): (projectDir: string) => Promise<readonly string[]> {
  const claims = new Map<string, readonly string[] | undefined>()
  const claimsOf = (dir: string): readonly string[] | undefined => {
    if (claims.has(dir)) return claims.get(dir)
    const named: string[] = []
    let anywhere = false
    const heads = (base: string, globs: readonly string[] | undefined, output: boolean): void => {
      for (const g of globs ?? []) {
        if (g.startsWith('!')) continue
        const head = grantPrefix(g)
        if (head === '.' || head === '' || head === '/') anywhere ||= output && base === dir
        else named.push(path.join(base, head))
      }
    }
    for (const t of tasksOf(dir)) {
      heads(dir, t.outputs?.files, true)
      heads(workspaceRoot, t.outputs?.workspaceFiles, true)
      heads(dir, t.inputs?.files, false)
      heads(workspaceRoot, t.inputs?.workspaceFiles, false)
    }
    const out = anywhere ? undefined : named
    claims.set(dir, out)
    return out
  }
  const meets = (a: string, b: string): boolean =>
    a === b || a.startsWith(b + path.sep) || b.startsWith(a + path.sep)
  return async (dir) => {
    const named = claimsOf(dir)
    if (named === undefined) return []
    return (await ignoredIn(dir)).filter(
      (p) =>
        !path.relative(dir, p).split(path.sep).includes('node_modules') &&
        !named.some((n) => meets(p, n)),
    )
  }
}
