// A run looks at the inputs under its saves once more when its graph is done
// (upstream-inputs.ts), and drops an entry built over one that moved. Until
// then no other run may take what it saved: another worktree took an entry
// built from this one's edit, and saved its own build of it. Nor may one after
// it, had it been killed before that look: an edit undone since left no trace.
//
// The run's name stands in `store_meta` from its first save to that look, and
// its entries (`entries.run_id`) answer no other run while it does. A run of
// the same root holds that root's lock, so the one it finds named is over: it
// looks at the inputs in its stead (`settle-unswept.ts`).

import type { StoreIndex } from './store-index.js'

export const UNSWEPT_PREFIX = 'unswept:'
/** The first key past every one with the prefix. */
export const UNSWEPT_END = 'unswept;'

/** What a lookup reads of an entry's run. */
export interface RunRow {
  run_id: string | null
  unswept: number | null
}

/** Whether an entry is one only its own run may take. */
export function unsweptElsewhere(ix: StoreIndex, row: RunRow): boolean {
  return row.unswept === 1 && row.run_id !== ix.runId
}

/** In a save's transaction, until one commits (`flushIndex` sets `marked`): any may roll back. */
export function markUnswept(ix: StoreIndex): void {
  const { sweeps } = ix
  if (sweeps === undefined || sweeps.marked || ix.runId === undefined) return
  ix.db
    .query('INSERT INTO store_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING')
    .run(UNSWEPT_PREFIX + ix.runId, JSON.stringify({ root: sweeps.root, sinceMs: sweeps.sinceMs }))
}

export function swept(ix: StoreIndex): void {
  const marked = ix.sweeps?.marked === true
  ix.sweeps = undefined
  if (marked) forget(ix, ix.runId!)
}

function forget(ix: StoreIndex, runId: string): void {
  ix.db.query('DELETE FROM store_meta WHERE key = ?').run(UNSWEPT_PREFIX + runId)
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
  for (const { key, value } of rows) {
    const runId = key.slice(UNSWEPT_PREFIX.length)
    const at = JSON.parse(value) as { root: string; sinceMs: number }
    if (at.root !== root || runId === ix.runId) continue
    const left = ix.db.query('SELECT hash FROM entries WHERE run_id = ?').all(runId) as {
      hash: string
    }[]
    if (left.length === 0) {
      if (ix.write) forget(ix, runId)
      continue
    }
    const asked = new Set(hashes)
    for (const { hash } of left) if (asked.has(hash)) out.set(hash, at.sinceMs)
  }
  return out
}

/** The run that saved them left no record of its own: its name is worth nothing. */
export function passSwept(ix: StoreIndex, hashes: readonly string[]): void {
  if (hashes.length === 0 || !ix.write) return
  ix.db
    .query('UPDATE entries SET run_id = NULL WHERE hash IN (SELECT value FROM json_each(?))')
    .run(JSON.stringify(hashes))
}
