import { lstatOrAbsent } from './real-path.js'

/** Each write-grant placeholder this process made, by path, with its mtime. */
const madeHere = new Map<string, number>()

/** Record a placeholder the sandbox just made (sandbox/request.ts). */
export function notePlaceholder(abs: string, mtimeMs: number): void {
  madeHere.set(abs, mtimeMs)
}

/** A placeholder its task wrote over, or that was swept: no longer vx's. */
export function forgetPlaceholder(abs: string): void {
  madeHere.delete(abs)
}

/**
 * Whether `abs` is a placeholder vx made, as it made it or swept away:
 * `vx watch` hears both, and neither is an edit. Read as the user's, a
 * write grant under a task's inputs (`src/scratch.txt` beside `src/**`)
 * started a cycle each run, and an uncached task looped forever. Here, not
 * in sandbox/, so a restore can tell one from an empty output it keeps.
 */
export function isPlaceholder(abs: string): boolean {
  const mtimeMs = madeHere.get(abs)
  if (mtimeMs === undefined) return false
  const st = lstatOrAbsent(abs)
  if (st === undefined || (st.isFile() && st.size === 0 && st.mtimeMs === mtimeMs)) return true
  madeHere.delete(abs)
  return false
}
