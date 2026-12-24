// The outputs a task reads of a dependency its key does not fold
// (`inputs.tasks`), where git ignores them. Its key waits for that dependency
// and hashes the bytes, but a glob lists its files through git, which leaves
// an ignored one out: `src/*.css` under `*.css` was in no key, and an edit of
// its source replayed the old bundle.

import path from 'node:path'
import { declaresInput } from '../cache/index.js'
import { foldedDeps, outputsOverlap, type TaskNode } from '../graph/index.js'
import { relPosix, rootedGlob, staticPrefix } from '../util/index.js'
import { outputsLeft } from './run-report.js'

const positive = (globs: readonly string[] | undefined): readonly string[] =>
  (globs ?? []).filter((g) => !g.startsWith('!'))

/** Every task below `root` by `next`. */
function closure(root: TaskNode, next: (n: TaskNode) => readonly TaskNode[]): Set<TaskNode> {
  const out = new Set<TaskNode>()
  const stack = [...next(root)]
  while (stack.length > 0) {
    const n = stack.pop()!
    if (out.has(n)) continue
    out.add(n)
    stack.push(...next(n))
  }
  return out
}

/**
 * Each task of `nodes` with the dependencies its key does not fold whose
 * outputs its input globs meet. Undefined for none: a graph with no
 * `inputs.tasks` and no order-only edge folds every dependency, and asks no
 * more.
 */
export function unkeyedWriters(
  nodes: ReadonlyMap<string, TaskNode>,
  workspaceRoot: string,
): ReadonlyMap<string, readonly TaskNode[]> | undefined {
  const all = [...nodes.values()]
  if (!all.some((n) => n.orderOnly !== undefined || n.config.inputs?.tasks !== undefined))
    return undefined
  const met = new Map<string, boolean>()
  const meets = (reads: readonly string[], writes: readonly string[]): boolean =>
    reads.some((r) =>
      writes.some((w) => {
        const key = `${r}\0${w}`
        let m = met.get(key)
        if (m === undefined) met.set(key, (m = outputsOverlap(r, w)))
        return m
      }),
    )
  // By globs before by closure, the dearer question. A task's `files` reach
  // its own project's writers and the root-anchored outputs, no others.
  const ownWrites = new Map<string, Map<TaskNode, readonly string[]>>()
  const anchored: TaskNode[] = []
  const rootWrites = new Map<TaskNode, readonly string[]>()
  for (const n of all) {
    const own = positive(n.config.outputs?.files)
    const root = positive(n.config.outputs?.workspaceFiles)
    if (root.length > 0) anchored.push(n)
    if (own.length + root.length === 0) continue
    const at = relPosix(workspaceRoot, n.projectDir)
    rootWrites.set(n, [...own.map((g) => rootedGlob(at, g)), ...root])
    if (own.length === 0) continue
    const writers = ownWrites.get(n.projectDir)
    if (writers === undefined) ownWrites.set(n.projectDir, new Map([[n, own]]))
    else writers.set(n, own)
  }
  // Most tasks share a workspace declaration: each asked of every writer once.
  const bySharedGlobs = new Map<string, readonly TaskNode[]>()
  const writersInto = (shared: readonly string[]): readonly TaskNode[] => {
    if (shared.length === 0) return []
    const key = shared.join('\0')
    let hit = bySharedGlobs.get(key)
    if (hit === undefined) {
      hit = [...writersNear(shared, everyWrite())].filter((n) => meets(shared, rootWrites.get(n)!))
      bySharedGlobs.set(key, hit)
    }
    return hit
  }
  let every: ByFolder | undefined
  const everyWrite = (): ByFolder => (every ??= byFolder(rootWrites))
  const anchoredWrites = byFolder(
    new Map(anchored.map((n) => [n, positive(n.config.outputs?.workspaceFiles)])),
  )
  const ownByFolder = new Map([...ownWrites].map(([dir, writes]) => [dir, byFolder(writes)]))
  const out = new Map<string, readonly TaskNode[]>()
  for (const reader of all) {
    const files = positive(reader.config.inputs?.files)
    const near = new Set(writersInto(positive(reader.config.inputs?.workspaceFiles)))
    if (files.length > 0) {
      const own = ownByFolder.get(reader.projectDir)
      for (const w of own === undefined ? [] : writersNear(files, own))
        if (meets(files, positive(w.config.outputs?.files))) near.add(w)
      if (anchored.length > 0) {
        const at = relPosix(workspaceRoot, reader.projectDir)
        const rooted = files.map((g) => rootedGlob(at, g))
        for (const w of writersNear(rooted, anchoredWrites))
          if (meets(rooted, positive(w.config.outputs?.workspaceFiles))) near.add(w)
      }
    }
    near.delete(reader)
    if (near.size === 0) continue
    const unfolded = unfoldedOf(reader, near, nodes)
    if (unfolded.length > 0) out.set(reader.id, unfolded)
  }
  return out.size === 0 ? undefined : out
}

/**
 * Writers by the fixed folder of what they write. Globs whose folders do not
 * contain one another never meet, and asking each pair was tasks squared: 34 s
 * and 6 GB at 3,200 packages once one task left a dependency out of its key.
 */
interface ByFolder {
  /** Writers whose fixed folder is this one. */
  at: Map<string, TaskNode[]>
  /** Writers whose fixed folder is below this one. */
  below: Map<string, TaskNode[]>
  /** Writers whose text does not tell their folder. */
  unknown: TaskNode[]
}

const folderOf = (glob: string): string | null => {
  const f = staticPrefix(glob)
  return glob.includes('{') || /^[!/]|(^|\/)\.\.?(\/|$)/.test(f) ? null : f
}

function parents(folder: string): string[] {
  const out: string[] = []
  for (let i = folder.lastIndexOf('/'); i > 0; i = folder.lastIndexOf('/', i - 1))
    out.push(folder.slice(0, i))
  if (folder !== '') out.push('')
  return out
}

function byFolder(writes: ReadonlyMap<TaskNode, readonly string[]>): ByFolder {
  const by: ByFolder = { at: new Map(), below: new Map(), unknown: [] }
  const add = (m: Map<string, TaskNode[]>, k: string, n: TaskNode): void => {
    const list = m.get(k)
    if (list === undefined) m.set(k, [n])
    else list.push(n)
  }
  for (const [n, globs] of writes)
    for (const g of globs) {
      const f = folderOf(g)
      if (f === null) {
        by.unknown.push(n)
        continue
      }
      add(by.at, f, n)
      for (const up of parents(f)) add(by.below, up, n)
    }
  return by
}

function writersNear(reads: readonly string[], by: ByFolder): Set<TaskNode> {
  const near = new Set(by.unknown)
  for (const r of reads) {
    const f = folderOf(r)
    const folders = f === null ? [...by.at.keys()] : [f, ...parents(f)]
    for (const at of folders) for (const n of by.at.get(at) ?? []) near.add(n)
    if (f !== null) for (const n of by.below.get(f) ?? []) near.add(n)
  }
  return near
}

/** Those of `near` that run before `reader` with no path of folded keys to it. */
function unfoldedOf(
  reader: TaskNode,
  near: ReadonlySet<TaskNode>,
  nodes: ReadonlyMap<string, TaskNode>,
): TaskNode[] {
  const direct = foldedDeps(reader, (id) => nodes.get(id)!).map((c) => c.node)
  let left = [...near].filter((w) => !direct.includes(w))
  if (left.some((w) => !reader.deps.includes(w.id))) {
    const ran = closure(reader, (n) => n.deps.flatMap((d) => nodes.get(d) ?? []))
    left = left.filter((w) => ran.has(w))
  }
  if (left.length === 0 || direct.length === 0) return left
  // One `--exclude-dependencies` dropped is keyed and not scheduled: its own
  // dependencies wrote nothing in this run.
  const folded = closure(reader, (n) =>
    nodes.has(n.id) ? foldedDeps(n, (id) => nodes.get(id)!).map((c) => c.node) : [],
  )
  return left.filter((w) => !folded.has(w))
}

/** The files (absolute) `writers` left that `reader`'s input globs match, whatever git says of them. */
export async function writtenInputs(
  reader: TaskNode,
  writers: readonly TaskNode[],
  workspaceRoot: string,
  nestedProjectDirs: readonly string[],
): Promise<string[]> {
  const found = new Set<string>()
  const left = await Promise.all(writers.map((w) => outputsLeft(w, workspaceRoot, [])))
  for (const rel of left.flat()) {
    const abs = path.join(workspaceRoot, rel)
    const inProject =
      abs.startsWith(reader.projectDir + path.sep) &&
      !nestedProjectDirs.some((d) => abs.startsWith(d + path.sep))
    const own = inProject ? relPosix(reader.projectDir, abs) : null
    if (declaresInput(reader.config, own, rel, false, true, reader.projectDir)) found.add(abs)
  }
  return [...found]
}
