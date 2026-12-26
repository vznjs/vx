// A key's components as the index keeps them: `[kind, name, hash]` triples in
// (kind, name) order as JSON text. A long run of file triples is a list of its
// own, kept once under its hash: a hundred tasks over one package's 2,000
// files wrote 200 KB each on every edit (411 MB after 20, 2026-12-22).

import type { Database } from 'bun:sqlite'
import { xxh3hex } from '../util/index.js'
import { lazyStatement } from './schema.js'

export type KeyRow = readonly [kind: string, name: string, hash: string]

/** Fewer files than this stay in the row: a list costs a row and a zstd frame. */
const SHARED_FROM = 64

export interface KeptKeyRows {
  components: string
  /** The shared list's hash; null when the row holds every component. */
  files: string | null
}

/**
 * Splits a key's components, sorted, the first of a repeat kept, into its own
 * text and the file list it shares.
 */
export function splitKeyRows(
  components: readonly { kind: string; name: string; hash: string }[],
): KeptKeyRows & { list: string | null } {
  // A stable sort, so the first of a repeat stays ahead of the others.
  const rows = components
    .map((c): KeyRow => [c.kind, c.name, c.hash])
    .sort(byKindAndName)
    .filter((r, i, all) => i === 0 || byKindAndName(all[i - 1]!, r) !== 0)
  const files = rows.filter((r) => r[0] === 'file')
  if (files.length < SHARED_FROM)
    return { components: JSON.stringify(rows), files: null, list: null }
  const list = JSON.stringify(files.map(([, name, hash]) => [name, hash]))
  return {
    components: JSON.stringify(rows.filter((r) => r[0] !== 'file')),
    files: xxh3hex(list),
    list,
  }
}

const byKindAndName = (a: KeyRow, b: KeyRow): number =>
  a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0

/** Writes a key's rows through `table`'s own list table, inside the caller's transaction. */
export class KeyRowWriter {
  private readonly has
  private readonly insert

  constructor(db: Database, lists: 'file_lists' | 'main.key_file_lists') {
    this.has = lazyStatement(db, `SELECT 1 FROM ${lists} WHERE hash = ?`)
    this.insert = lazyStatement(db, `INSERT OR IGNORE INTO ${lists}(hash, files) VALUES (?, ?)`)
  }

  keep(components: readonly { kind: string; name: string; hash: string }[]): KeptKeyRows {
    const { list, ...kept } = splitKeyRows(components)
    if (list !== null && this.has.get(kept.files!) === null)
      this.insert.run(kept.files!, Bun.zstdCompressSync(list))
    return kept
  }
}

/** A key's rows read back, its shared list in place. `list` is that list's blob. */
export function joinKeyRows(components: string, list: Uint8Array | null): KeyRow[] {
  const rows = JSON.parse(components) as KeyRow[]
  if (list === null) return rows
  const files = JSON.parse(Bun.zstdDecompressSync(list).toString()) as [string, string][]
  const at = rows.findIndex((r) => r[0] > 'file')
  const own = files.map(([name, hash]): KeyRow => ['file', name, hash])
  return at === -1 ? [...rows, ...own] : [...rows.slice(0, at), ...own, ...rows.slice(at)]
}
