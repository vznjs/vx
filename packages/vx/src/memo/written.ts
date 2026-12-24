import { type Stats, statSync } from 'node:fs'
import path from 'node:path'
import { lstatOrAbsent } from '../util/index.js'
import { FS_CLOCK_TICK_MS } from './fs-clock.js'

/**
 * When `file`'s content was last written, for a check that asks whether it
 * moved: its ctime, which an edit undone with its mtime put back moves too.
 * Another name made for the file elsewhere (a hard link), or taken away with
 * the outputs vx clears, moves the ctime and leaves the content: told by
 * `nameMoved`, by an mtime that stayed, and by its folder, which a file moved
 * away and back changes.
 */
export function writtenMs(file: string, st: Stats): number {
  if (st.mtimeMs >= st.ctimeMs || !nameMoved(st)) return st.ctimeMs
  try {
    return Math.min(st.ctimeMs, Math.max(st.mtimeMs, statSync(path.dirname(file)).mtimeMs))
  } catch {
    return st.ctimeMs
  }
}

/**
 * When `dir` or a folder above it was last renamed, or 0: a rename moves a
 * folder's ctime and leaves its mtime, where a file made or removed in it
 * moves both. `seen` holds each folder's answer.
 */
export function folderMovedMs(dir: string, seen: Map<string, number>): number {
  let at = seen.get(dir)
  if (at !== undefined) return at
  const above = path.dirname(dir)
  at = above === dir ? 0 : folderMovedMs(above, seen)
  const st = lstatOrAbsent(dir)
  // A rename writes the folder it happens in too: a chmod, `cp -a x/. .` or an
  // unpacked archive's date moves the ctime alone.
  if (
    st !== undefined &&
    st.ctimeMs > st.mtimeMs &&
    (lstatOrAbsent(above)?.mtimeMs ?? 0) + FS_CLOCK_TICK_MS >= st.ctimeMs
  )
    at = Math.max(at, st.ctimeMs)
  seen.set(dir, at)
  return at
}

/** Whether a name of the file, made or cleared elsewhere, explains its ctime: an edit put back with its mtime is none. */
export function nameMoved(st: Stats): boolean {
  if (!st.isFile()) return false
  if (st.nlink > 1) return true
  // The first bound first: a file of an earlier day is asked nothing more.
  const from = st.ctimeMs + FS_CLOCK_TICK_MS
  return removals.length > 0 && from >= removals[0]!.from
    ? removals.some((r) => from >= r.from && st.ctimeMs <= r.to && r.linked.has(st.ino))
    : false
}

/** When vx removed files of a task's outputs, the newest `REMOVALS_MAX`. */
const removals: { from: number; to: number; linked: Set<number> }[] = []
const REMOVALS_MAX = 4096

/** One clear of a task's outputs, as `removalStarted` opened it. */
export interface Removal {
  /** Told each file before it goes: only one with another name moves that name's ctime. */
  readonly going: (file: string) => void
  /** They are gone. */
  readonly ended: () => void
}

/** vx starts to remove outputs. */
export function removalStarted(): Removal {
  const r = { from: Date.now(), to: Number.POSITIVE_INFINITY, linked: new Set<number>() }
  if (removals.push(r) > REMOVALS_MAX) removals.shift()
  return {
    going: (file) => {
      try {
        const st = lstatOrAbsent(file)
        if (st !== undefined && st.nlink > 1 && st.isFile()) r.linked.add(st.ino)
      } catch {
        // Not readable: the remove says so.
      }
    },
    ended: () => {
      // Whole milliseconds, where a ctime holds parts of one.
      r.to = Date.now() + 1
    },
  }
}
