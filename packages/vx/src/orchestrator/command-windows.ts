// When each command of the run ran, and each restore or deferred fetch, and where it
// may write, so `inputs.stability.strategy: 'mutable'` can tell a task's
// own identical rewrite from another task's write and restore, and `vx
// watch` a user's write from the run's own: a file whose bytes match the key after a write is the task's own only if no
// other command that may write it ran between the describe and that write.

import path from 'node:path'
import type { WriteReach } from '../sandbox/index.js'

interface Window {
  id: string
  projectDir: string
  reach: WriteReach
  /** Folders outside `projectDir` its declared root outputs are in. */
  roots: readonly string[]
  /** The command of a task with a cache: it declares what it writes. */
  cached: boolean
  from: number
  to: number
  /** Its place in the order they opened. */
  at: number
}

export interface CommandWindows {
  /** A command, a hit's restore or a deferred fetch starts; the returned function marks its end. A server never calls it. */
  open(
    id: string,
    projectDir: string,
    reach: WriteReach,
    /** Folders its declared root outputs are in, absolute: written too, whatever `reach`. */
    roots?: readonly string[],
    cached?: boolean,
  ): () => void
  /** Whether only commands of cached tasks may have written `file` in [from, to]. */
  onlyCachedDuring(file: string, from: number, to: number): boolean
  /** Another command that may write `file` and ran at some point in [from, to]. */
  writerDuring(
    self: string,
    file: string,
    from: number,
    to: number,
    /** A second task whose own window is no writer of interest (the asking dependant). */
    asker?: string,
  ): string | undefined
  /** Every task whose command, restore or fetch may write `file` and ran at some point in [from, to]. */
  writersDuring(file: string, from: number, to: number): string[]
  /** When the commands, restores and fetches of the tasks `which` takes ran, so far. */
  spansOf(which: (id: string) => boolean): { from: number; to: number }[]
  /**
   * Whether any command, restore or fetch whose reach covers `dir` (one in
   * `dir` or a directory above it, or one reaching the workspace) was
   * running at some point after `from` and at or before `to`. A write in
   * contract to a file under `dir` in that span needs one. One opened after
   * `to` counts too: callers pass now, and a yes only re-checks more.
   */
  reachedSince(
    dir: string,
    from: number,
    to: number,
    /** Count every window with root outputs a `workspaceFiles` reader may read (`readRoots`). */
    anyRoots?: boolean,
  ): boolean
  /** Which folders of root outputs `reachedSince` counts under `anyRoots`; until told, each. */
  readRoots(mayRead: (root: string) => boolean): void
  /** Told of each window as it opens, before its command may write. */
  onOpen(listener: (projectDir: string, reach: WriteReach, roots: readonly string[]) => void): void
}

/**
 * A directory's windows as `reachedSince` asks them: how many are open, and
 * the latest a closed one ended. A save asks it of each task under it, so
 * scanning a project's every window made a 10,000-task chain cubic.
 */
interface Reach {
  open: number
  closedTo: number
}

const inRoots = (w: Window, file: string): boolean =>
  w.roots.some((d) => file === d || file.startsWith(d + path.sep))

const mayHaveWritten = (w: Window, file: string, from: number, to: number): boolean =>
  w.from <= to &&
  w.to >= from &&
  (w.reach === 'workspace' ||
    (w.reach === 'project' && file.startsWith(w.projectDir + path.sep)) ||
    inRoots(w, file))

export function commandWindows(): CommandWindows {
  let opened = 0
  // Every window by each folder its command may write under ('' for the whole
  // workspace), so a file asks its own folders' only: a branch switch under
  // `vx watch` asked each command of the round for each file restored.
  const byRoot = new Map<string, Window[]>()
  const reaching = (file: string): Window[] => {
    const found = new Set(byRoot.get(''))
    for (const w of byRoot.get(file) ?? []) found.add(w)
    for (const d of chainOf(path.dirname(file))) for (const w of byRoot.get(d) ?? []) found.add(w)
    return [...found].sort((a, b) => a.at - b.at)
  }
  // By directory, so `reachedSince` asks a project's own, not the run's.
  const byDir = new Map<string, Reach>()
  // Each folder above a root output's: a project there holds the output.
  const above = new Map<string, Reach>()
  const wide: Reach = { open: 0, closedTo: -Infinity }
  const rooted: Reach = { open: 0, closedTo: -Infinity }
  const listeners: ((projectDir: string, reach: WriteReach, roots: readonly string[]) => void)[] =
    []
  let mayRead = (_root: string): boolean => true
  const at = (map: Map<string, Reach>, dir: string): Reach => {
    let r = map.get(dir)
    if (r === undefined) map.set(dir, (r = { open: 0, closedTo: -Infinity }))
    return r
  }
  const ancestors = new Map<string, readonly string[]>()
  const chainOf = (dir: string): readonly string[] => {
    let chain = ancestors.get(dir)
    if (chain === undefined) {
      const dirs: string[] = []
      for (let d = dir; ;) {
        dirs.push(d)
        const up = path.dirname(d)
        if (up === d) break
        d = up
      }
      chain = dirs
      ancestors.set(dir, chain)
    }
    return chain
  }
  // A window that opened after `to` counts too: `to` is now at every call,
  // and counting more only re-checks more.
  const overlaps = (r: Reach | undefined, from: number): boolean =>
    r !== undefined && (r.open > 0 || r.closedTo > from)
  return {
    open(id, projectDir, reach, roots = [], cached = false) {
      if (reach === 'none' && roots.length === 0) return () => {}
      for (const l of listeners) l(projectDir, reach, roots)
      const w: Window = {
        id,
        projectDir,
        reach,
        roots,
        cached,
        from: Date.now(),
        to: Infinity,
        at: opened++,
      }
      const own = reach === 'workspace' ? [''] : reach === 'project' ? [projectDir] : []
      for (const dir of [...own, ...roots]) {
        const there = byRoot.get(dir)
        if (there === undefined) byRoot.set(dir, [w])
        else there.push(w)
      }
      const reached = new Set<Reach>()
      if (reach === 'workspace') reached.add(wide)
      else if (reach === 'project') reached.add(at(byDir, projectDir))
      for (const root of roots) {
        reached.add(at(byDir, root))
        if (mayRead(root)) reached.add(rooted)
        for (const dir of chainOf(root)) reached.add(at(above, dir))
      }
      for (const r of reached) r.open++
      return () => {
        if (w.to !== Infinity) return
        // `Date.now()` floors to the ms and a ctime does not: the command's
        // last write can be stamped up to a millisecond past it.
        w.to = Date.now() + 1
        for (const r of reached) {
          r.open--
          r.closedTo = Math.max(r.closedTo, w.to)
        }
      }
    },
    writerDuring(self, file, from, to, asker) {
      let may: string | undefined
      for (const w of reaching(file)) {
        if (w.id === self || w.id === asker || !mayHaveWritten(w, file, from, to)) continue
        // One that declares it, before a check that merely runs in that folder.
        if (inRoots(w, file)) return w.id
        may ??= w.id
      }
      return may
    },
    onlyCachedDuring(file, from, to) {
      return reaching(file).every((w) => w.cached || !mayHaveWritten(w, file, from, to))
    },
    writersDuring(file, from, to) {
      const ids = new Set<string>()
      for (const w of reaching(file)) if (mayHaveWritten(w, file, from, to)) ids.add(w.id)
      return [...ids]
    },
    spansOf(which) {
      const found = new Set<Window>()
      for (const windows of byRoot.values()) for (const w of windows) if (which(w.id)) found.add(w)
      return [...found].map(({ from, to }) => ({ from, to }))
    },
    reachedSince(dir, from, _to, anyRoots = false) {
      if (overlaps(wide, from) || (anyRoots && overlaps(rooted, from))) return true
      if (overlaps(above.get(dir), from)) return true
      for (const d of chainOf(dir)) if (overlaps(byDir.get(d), from)) return true
      return false
    },
    readRoots(reads) {
      mayRead = reads
    },
    onOpen(listener) {
      listeners.push(listener)
    },
  }
}
