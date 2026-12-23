import { type Stats, statSync } from 'node:fs'
import path from 'node:path'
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

/** Whether a name of the file, made or cleared elsewhere, explains its ctime. */
export function nameMoved(st: Stats): boolean {
  if (!st.isFile()) return false
  if (st.nlink > 1) return true
  // The first bound first: a file of an earlier day is asked nothing more.
  const from = st.ctimeMs + FS_CLOCK_TICK_MS
  return removals.length > 0 && from >= removals[0]!.from
    ? removals.some((r) => from >= r.from && st.ctimeMs <= r.to)
    : false
}

/** When vx removed files of a task's outputs, the newest `REMOVALS_MAX`. */
const removals: { from: number; to: number }[] = []
const REMOVALS_MAX = 4096

/** vx starts to remove outputs; the answer is called once they are gone. */
export function removalStarted(): () => void {
  const r = { from: Date.now(), to: Number.POSITIVE_INFINITY }
  if (removals.push(r) > REMOVALS_MAX) removals.shift()
  return () => {
    r.to = Date.now()
  }
}
