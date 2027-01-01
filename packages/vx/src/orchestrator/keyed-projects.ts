// The projects a task's cache key answers for: K(T) in
// docs/design/linked-sibling-reads-2026-09.md. A sandboxed task that
// declares `inputs`, cached or not, is granted a sibling's `node_modules` link only when its
// key already moves with that sibling's files, and this is where "already"
// is decided — on the graph, before any hash exists, through the same
// selection the hash path applies (`selectFoldedDeps`).

import { readdirSync, type Dirent } from 'node:fs'
import path from 'node:path'
import type { TaskConfig } from '../config.js'
import { foldedDeps, isGroupTask, type FoldCandidate, type TaskNode } from '../graph/index.js'
import { isKeyless } from './task-hash.js'
import { keyedByOutputs } from './upstream.js'
import {
  asTrees,
  grantPrefix,
  literalPath,
  lstatOrAbsent,
  outputMatcher,
  splitNegations,
} from '../util/index.js'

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
 * `inputs` is keyless, so a key that folds it is never stored or read,
 * except by the outputs it left: a key that folds those holds no other file
 * of its project.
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
        if (isKeyless(dep.config) ? !keyedByOutputs(dep) : dep.config.inputs !== undefined)
          out.add(dep.projectDir)
        for (const dir of below.get(dep.id)!) out.add(dir)
      }
      below.set(node.id, out)
    }
    return below.get(root.id)!
  }
}

/**
 * A run's lookup of the tasks behind `keyedProjects` in the given project
 * directories: each one whose key the task's key folds, transitively, that
 * declares `inputs` (the default `build` too). Their inputs and outputs are
 * the files of that project the key holds (and a task's workspace globs, in
 * any project); a read of another file there is
 * noted (`uncoveredReadsNote`): `ui#build` keyed on `src/**` left
 * `ui/package.json` unkeyed, and an edit to its `main` replayed the app's
 * build. Walked per ask, not memoized: a map of every task below each node
 * grows with the square of a chain's depth, and only an executing
 * sandboxed task that reaches such a project asks.
 */
export function keyHolders(
  nodes: ReadonlyMap<string, TaskNode>,
  keyOnly: ReadonlyMap<string, TaskNode> = new Map(),
): (node: TaskNode, dirs: ReadonlySet<string>) => ReadonlyMap<string, readonly TaskNode[]> {
  const nodeOf = (id: string): TaskNode => nodes.get(id) ?? keyOnly.get(id)!
  return (root, dirs) => {
    const out = new Map<string, TaskNode[]>()
    if (dirs.size === 0) return out
    const seen = new Set<string>()
    const stack = [root]
    while (stack.length > 0) {
      const node = stack.pop()!
      for (const { node: dep } of foldedDeps(node, nodeOf)) {
        if (seen.has(dep.id)) continue
        seen.add(dep.id)
        stack.push(dep)
        if (dep.config.inputs === undefined) continue
        // Its workspace globs may hold files in any project (a generator
        // writing another package's `channels.d.ts`): a holder of each one
        // asked, whose claims the reader's check narrows to what they reach.
        const wide =
          (dep.config.inputs.workspaceFiles?.length ?? 0) +
            (dep.config.outputs?.workspaceFiles?.length ?? 0) >
          0
        for (const dir of wide ? dirs : dirs.has(dep.projectDir) ? [dep.projectDir] : []) {
          const at = out.get(dir)
          if (at === undefined) out.set(dir, [dep])
          else at.push(dep)
        }
      }
    }
    return out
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
  // Every task behind a group asks for its members: listed once a run.
  const members = new Map<string, readonly FoldCandidate[]>()
  const membersOf = (group: TaskNode): readonly FoldCandidate[] => {
    let of = members.get(group.id)
    if (of === undefined) members.set(group.id, (of = foldedDeps(group, nodeOf)))
    return of
  }
  return (root) => {
    const out = new Map<string, TaskNode>()
    const seen = new Set<string>()
    const stack = foldedDeps(root, nodeOf).map((c) => c.node)
    while (stack.length > 0) {
      const dep = stack.pop()!
      if (seen.has(dep.id)) continue
      seen.add(dep.id)
      if (!isGroupTask(dep)) out.set(dep.id, dep)
      else for (const { node } of membersOf(dep)) stack.push(node)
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
): (projectDir: string, projectName?: string) => readonly string[] {
  let byDir: Map<string, readonly string[]> | undefined
  return (dir, name) => {
    if (byDir === undefined) {
      byDir = new Map()
      for (const map of [nodes, keyOnly]) {
        for (const n of map.values()) {
          byDir.set(n.projectDir, nestedDirsByProject.get(n.projectName) ?? [])
        }
      }
    }
    // One with no task in the run is found by its name.
    return byDir.get(dir) ?? (name === undefined ? undefined : nestedDirsByProject.get(name)) ?? []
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
  let claims: Promise<Claims> | undefined
  const claimed = async () => {
    const c: Claims = { outputs: [], inputs: [], anywhere: [], scopes: new Map() }
    const heads = (base: string, globs: readonly string[] | undefined, into: string[]) => {
      for (const g of globs ?? []) {
        if (g.startsWith('!')) continue
        const head = grantPrefix(g)
        into.push(head === '.' || head === '' ? base : path.join(base, head))
      }
    }
    // One list's `!` takes back from that list only, so each task's outputs
    // are one scope, matched as the save matches them (`outputMatcher`).
    // Repeated lists (a mapped config's) are one.
    const scope = (base: string, globs: readonly string[] | undefined): void => {
      if (globs === undefined || globs.length === 0) return
      const key = `${base}\0${globs.join('\0')}`
      if (c.scopes.has(key)) return
      const { positive, negative } = splitNegations(globs)
      const trees = (list: readonly string[]) =>
        asTrees(list).flatMap((t) => {
          const lit = t.endsWith('/**') ? literalPath(t.slice(0, -3)) : null
          return lit === null ? [] : [path.join(base, lit)]
        })
      c.scopes.set(key, {
        base,
        match: outputMatcher(globs),
        trees: trees(positive),
        takenBack: negative.map((n) => path.join(base, grantPrefix(n))),
      })
    }
    for (const { dir, tasks } of await projects()) {
      for (const t of tasks) {
        const outs: string[] = []
        heads(dir, t.outputs?.files, outs)
        heads(workspaceRoot, t.outputs?.workspaceFiles, outs)
        for (const at of outs)
          (at === dir || at === workspaceRoot ? c.anywhere : c.outputs).push(at)
        scope(dir, t.outputs?.files)
        scope(workspaceRoot, t.outputs?.workspaceFiles)
        heads(dir, t.inputs?.files, c.inputs)
        heads(workspaceRoot, t.inputs?.workspaceFiles, c.inputs)
      }
    }
    return c
  }
  const under = (p: string, d: string): boolean => p === d || p.startsWith(d + path.sep)
  return async (dir) => {
    const c = await (claims ??= claimed())
    if (c.anywhere.some((a) => under(dir, a) || under(a, dir))) return []
    const scopes = [...c.scopes.values()].filter((s) => under(dir, s.base) || under(s.base, dir))
    // Every file below `p` is declared: one list names its tree (`dist`,
    // `dist/**`, `dist/{types,lib}`) and takes back nothing near it.
    const whole = (p: string): boolean =>
      scopes.some(
        (s) =>
          s.trees.some((t) => under(p, t)) && !s.takenBack.some((n) => under(p, n) || under(n, p)),
      )
    const declared = (p: string): boolean =>
      scopes.some(
        (s) => under(p, s.base) && s.match(path.relative(s.base, p).split(path.sep).join('/')),
      )
    const walls: string[] = []
    // Inside a declared output's folder, a narrower glob (`dist/*.js`)
    // leaves the files beside it undeclared: `dist/types.d.ts` a dependant
    // read after a branch switch was the other branch's. Named file by
    // file; a folder none of whose files is declared, whole.
    const beside = (p: string, folder: boolean): boolean => {
      if (whole(p)) return false
      if (!folder) {
        if (declared(p)) return false
        walls.push(p)
        return true
      }
      let entries: Dirent[]
      try {
        entries = readdirSync(p, { withFileTypes: true })
      } catch {
        return false
      }
      const at = walls.length
      let all = entries.length > 0
      for (const e of entries) {
        // A link is laid by the build, not read through here: its target is
        // judged where it lies (`dist/assets -> ../public` is sources).
        if (e.name === 'node_modules' || e.isSymbolicLink()) all = false
        else if (!beside(path.join(p, e.name), e.isDirectory())) all = false
      }
      if (all) walls.splice(at, walls.length - at, p)
      return all
    }
    const visit = (p: string): void => {
      if (c.inputs.includes(p)) return
      if (c.outputs.some((o) => under(p, o))) {
        const st = lstatOrAbsent(p)
        if (st !== undefined && !st.isSymbolicLink()) beside(p, st.isDirectory())
        return
      }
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

/** One task's output list, as the save matches it. */
interface OutputScope {
  base: string
  match: (rel: string) => boolean
  /** The folders it names whole. */
  trees: string[]
  /** Where its `!` entries start. */
  takenBack: string[]
}

interface Claims {
  outputs: string[]
  inputs: string[]
  anywhere: string[]
  scopes: Map<string, OutputScope>
}
