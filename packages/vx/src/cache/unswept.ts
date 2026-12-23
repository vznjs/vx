// A run looks at the inputs under its saves once more after them
// (upstream-inputs.ts), and drops an entry built over one that moved. Until
// then no other run may take what it saved: another worktree took an entry
// built from this one's edit, and saved its own build of it. Nor may one after
// it, had it been killed before that look: an edit undone since left no trace.
//
// The entry's name stands in `store_meta` from its save to that look, and it
// answers no other run while it does. The look is taken as the run goes
// (`SaveSettler`), and for what is left at its end. A run of the same root
// holds that root's lock, so one whose entries it finds named is over: it looks
// at the inputs in its stead (`settle-unswept.ts`).

import type { StoreIndex } from './store-index.js'

export const UNSWEPT_PREFIX = 'unswept:'
/** The first key past every one with the prefix. */
export const UNSWEPT_END = 'unswept;'

/** What a lookup reads of an entry's run. */
export interface RunRow {
  run_id: string | null
  unswept: number | null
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
  if (row.unswept !== 1 || row.run_id === ix.runId || ix.readsUnswept) return false
  return ix.sweeps === undefined || live.get(row.run_id!) !== ix.sweeps.root
}

/** In the transaction that writes the entry. */
export function markUnswept(ix: StoreIndex, hash: string): void {
  const { sweeps } = ix
  if (sweeps === undefined || ix.runId === undefined) return
  ix.markUnswept.run(
    UNSWEPT_PREFIX + hash,
    JSON.stringify({ root: sweeps.root, sinceMs: sweeps.sinceMs }),
  )
  sweeps.left.add(hash)
  live.set(ix.runId, sweeps.root)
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

export function unsweptOf(
  ix: StoreIndex,
  root: string,
  hashes: readonly string[],
): Map<string, number> {
  const out = new Map<string, number>()
  const rows = ix.db
    .query('SELECT key, value FROM store_meta WHERE key >= ? AND key < ?')
    .all(UNSWEPT_PREFIX, UNSWEPT_END) as { key: string; value: string }[]
  if (rows.length === 0) return out
  const asked = new Set(hashes)
  for (const { key, value } of rows) {
    const hash = key.slice(UNSWEPT_PREFIX.length)
    if (!asked.has(hash)) continue
    const at = JSON.parse(value) as { root: string; sinceMs: number }
    if (at.root === root) out.set(hash, at.sinceMs)
  }
  if (!ix.write) return out
  // Named by a run that was killed, and pruned since.
  const gone = ix.db
    .query(
      `SELECT substr(key, ${UNSWEPT_PREFIX.length + 1}) AS hash FROM store_meta m WHERE key >= ? AND key < ? AND NOT EXISTS (SELECT 1 FROM entries WHERE hash = substr(m.key, ${UNSWEPT_PREFIX.length + 1}))`,
    )
    .all(UNSWEPT_PREFIX, UNSWEPT_END) as { hash: string }[]
  passSwept(
    ix,
    gone.map((r) => r.hash),
  )
  return out
}

/** Nothing under these moved, or nothing of them is left: any run may take them. */
export function passSwept(ix: StoreIndex, hashes: readonly string[]): void {
  if (hashes.length === 0 || !ix.write) return
  ix.db
    .query('DELETE FROM store_meta WHERE key IN (SELECT ? || value FROM json_each(?))')
    .run(UNSWEPT_PREFIX, JSON.stringify(hashes))
  for (const hash of hashes) ix.sweeps?.left.delete(hash)
}
