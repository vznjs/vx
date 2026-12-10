// The projects a task's cache key answers for: K(T) in
// docs/design/linked-sibling-reads-2026-09.md. A sandboxed task that
// declares `inputs`, cached or not, is granted a sibling's `node_modules` link only when its
// key already moves with that sibling's files, and this is where "already"
// is decided — on the graph, before any hash exists, through the same
// selection the hash path applies (`selectFoldedDeps`).

import { readdirSync } from 'node:fs'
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
 * that no key answers for. No hit lays them: `dist/` a producer wrote
 * under `outputs: { files: [] }` held the last build of any branch, and a
 * dependant granted that package whole read it and cached what it made.
 * A read of one is noted, never refused: a task may keep its own cache
 * undeclared (M 2026-12-10, "maybe it should be a warn").
 *
 * Left out: a path under any task's declared output, from any project
 * (`dependencyReads` grants what a dependant may read of those); an input
 * glob's head git ignores whole, which the glob then keys; and
 * `node_modules`, where the package's own imports resolve. An ignored
 * directory holding one of those is split around it. A path under a
 * narrower input glob is named: a glob keys no ignored file. Where an
 * output may lie anywhere (`*.tsbuildinfo`), none is.
 *
 * Git is asked on each request, never memoized: a task before this one
 * may have written there, and the run's own enumeration ran before it
 * (~2 ms a package, measured 2026-12-10, in parallel).
 */
export function unkeyedIgnoredOf(
  ignoredIn: (dir: string) => Promise<readonly string[]>,
  projects: () => Promise<
    Iterable<{ readonly dir: string; readonly tasks: readonly TaskConfig[] }>
  >,
  workspaceRoot: string,
): (projectDir: string) => Promise<readonly string[]> {
  let claims: Promise<{ outputs: string[]; inputs: string[]; anywhere: string[] }> | undefined
  const claimed = async () => {
    const c: { outputs: string[]; inputs: string[]; anywhere: string[] } = {
      outputs: [],
      inputs: [],
      anywhere: [],
    }
    const add = (base: string, globs: readonly string[] | undefined, output: boolean): void => {
      for (const g of globs ?? []) {
        if (g.startsWith('!')) continue
        const head = grantPrefix(g)
        const at = head === '.' || head === '' ? base : path.join(base, head)
        if (output) (at === base ? c.anywhere : c.outputs).push(at)
        else c.inputs.push(at)
      }
    }
    for (const { dir, tasks } of await projects()) {
      for (const t of tasks) {
        add(dir, t.outputs?.files, true)
        add(workspaceRoot, t.outputs?.workspaceFiles, true)
        add(dir, t.inputs?.files, false)
        add(workspaceRoot, t.inputs?.workspaceFiles, false)
      }
    }
    return c
  }
  const under = (p: string, d: string): boolean => p === d || p.startsWith(d + path.sep)
  return async (dir) => {
    const c = await (claims ??= claimed())
    if (c.anywhere.some((a) => under(dir, a) || under(a, dir))) return []
    const walls: string[] = []
    const visit = (p: string): void => {
      if (c.outputs.some((o) => under(p, o)) || c.inputs.includes(p)) return
      if (![...c.outputs, ...c.inputs].some((h) => h !== p && under(h, p))) {
        walls.push(p)
        return
      }
      let names: string[]
      try {
        names = readdirSync(p)
      } catch {
        walls.push(p)
        return
      }
      for (const n of names) if (n !== 'node_modules') visit(path.join(p, n))
    }
    for (const p of await ignoredIn(dir)) {
      if (!path.relative(dir, p).split(path.sep).includes('node_modules')) visit(p)
    }
    return walls
  }
}
