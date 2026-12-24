// A run looks at the inputs under its saves once more after them
// (upstream-inputs.ts), and drops an entry built over one that moved. Until
// then no other run may take what it saved: another worktree took an entry
// built from this one's edit, and saved its own build of it. Nor may one after
// it, had it been killed before that look: an edit undone since left no trace.
//
// The entry's row says so (`entries.unswept`) from its save to that look, and
// it answers no other run while it does. The look is taken as the run goes
// (`SaveSettler`), and for what is left at its end. A run of the same root
// holds that root's lock, so one whose entries it finds named is over: it looks
// at the inputs in its stead (`settle-unswept.ts`).

import type { StoreIndex } from './store-index.js'

/** What a lookup reads of an entry's run. */
export interface RunRow {
  run_id: string | null
  unswept: string | null
}

/** A run that looks at the inputs under its saves again, and the entries it has not looked at yet. */
export interface Sweeps {
  readonly root: string
  readonly sinceMs: number
  readonly left: Set<string>
}

/**
 * The runs of this process that have saved and not ended → their root: two at
 * once on one root share their tasks (`RunOptions.inflight`), and the one that
 * waited for the other's save takes it.
 */
const live = new Map<string, string>()

/** Whether an entry is one only its own run may take. */
export function unsweptElsewhere(ix: StoreIndex, row: RunRow): boolean {
  if (row.unswept === null || row.run_id === ix.runId || ix.readsUnswept) return false
  return ix.sweeps === undefined || live.get(row.run_id!) !== ix.sweeps.root
}

/** What the row of an entry this run saves holds until the look (`entries.unswept`). */
export function sweepMark(ix: StoreIndex, hash: string): string | null {
  const { sweeps } = ix
  if (sweeps === undefined || ix.runId === undefined) return null
  sweeps.left.add(hash)
  live.set(ix.runId, sweeps.root)
  return JSON.stringify({ root: sweeps.root, sinceMs: sweeps.sinceMs })
}

/** The run looked at everything it saved. */
export function swept(ix: StoreIndex): void {
  const left = ix.sweeps === undefined ? [] : [...ix.sweeps.left]
  leave(ix)
  passSwept(ix, left)
}

/** The run ends, having looked or not. */
export function leave(ix: StoreIndex): void {
  ix.sweeps = undefined
  if (ix.runId !== undefined) live.delete(ix.runId)
}

/** Another vx's open of the store dropped the tables this run's statements name, and made its own. */
export function resetByAnotherVx(err: unknown): boolean {
  return /no such (?:column|table)|has no column named/.test(String((err as Error)?.message))
}

export function unsweptOf(
  ix: StoreIndex,
  root: string,
  hashes: readonly string[],
): Map<string, number> {
  const out = new Map<string, number>()
  let rows: { hash: string; unswept: string }[]
  try {
    rows = ix.db
      .query('SELECT hash, unswept FROM entries WHERE unswept IS NOT NULL')
      .all() as typeof rows
  } catch (err) {
    if (!resetByAnotherVx(err)) throw err
    return out
  }
  if (rows.length === 0) return out
  const asked = new Set(hashes)
  for (const { hash, unswept } of rows) {
    if (!asked.has(hash)) continue
    const at = JSON.parse(unswept) as { root: string; sinceMs: number }
    if (at.root === root) out.set(hash, at.sinceMs)
  }
  return out
}

/** Nothing under these moved: any run may take them. */
export function passSwept(ix: StoreIndex, hashes: readonly string[]): void {
  if (hashes.length === 0 || !ix.write) return
  try {
    ix.db
      .query('UPDATE entries SET unswept = NULL WHERE hash IN (SELECT value FROM json_each(?))')
      .run(JSON.stringify(hashes))
  } catch (err) {
    // The marks went with the tables.
    if (!resetByAnotherVx(err)) throw err
  }
  for (const hash of hashes) ix.sweeps?.left.delete(hash)
}
