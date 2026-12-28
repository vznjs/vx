// What a power cut leaves behind, told on the first open after another boot.

import { closeSync, openSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import type { Stats } from 'node:fs'
import path from 'node:path'
import type { Database } from 'bun:sqlite'
import { isIndexLocked } from '../index-db/index.js'

/** How long before the newest record a file's bytes may still have been in memory only. */
const UNFLUSHED_MS = 60_000

/** macOS has no such file, and no cut there was seen to leave zeros. */
const BOOT_ID = '/proc/sys/kernel/random/boot_id'

function bootId(): string | undefined {
  try {
    return readFileSync(BOOT_ID, 'latin1').trim()
  } catch {
    return undefined
  }
}

/**
 * A stop of the whole machine keeps a file's size and dates and can lose its
 * bytes: ext4 commits them apart, and the index's own commit pushes the dates
 * out first. An output still matched its stamp over zeros, and an entry copied
 * from another disk its row's size. So the first writing open after another
 * boot drops the stamps of files written in the minute before the newest, and
 * the entries of that minute that hold a file with bytes never written.
 */
export function distrustLastBoot(
  db: Database,
  /** The boot each was last opened on, as its `boot` row holds it. */
  last: { readonly index: string | undefined; readonly store: string | undefined },
  treeOf: (hash: string) => string,
  busyTimeoutMs: number,
): void {
  const boot = bootId()
  if (boot === undefined) return
  const metas = [
    ...(last.index === boot ? [] : ['main.schema_meta']),
    ...(last.store === boot ? [] : ['store_meta']),
  ]
  if (metas.length === 0) return
  const damaged = metas.includes('store_meta') ? damagedTrees(db, treeOf) : []
  // A writer holding the index is another vx, which did this at its own open.
  const openedMs = Date.now()
  db.exec('PRAGMA busy_timeout = 0')
  try {
    db.transaction(() => {
      if (metas.includes('main.schema_meta')) {
        // A new index knows of no boot before.
        if (last.index !== undefined)
          db.prepare(
            `INSERT OR REPLACE INTO main.schema_meta(key, value)
           SELECT 'cut', printf('%d %d', coalesce(max(ctime_ms), ?1) - ${UNFLUSHED_MS}, ?1) FROM main.output_stamps`,
          ).run(openedMs)
        for (const table of ['output_stamps', 'file_hashes'])
          db.exec(
            `DELETE FROM main.${table} WHERE ctime_ms > (SELECT max(ctime_ms) FROM main.${table}) - ${UNFLUSHED_MS}`,
          )
      }
      for (const hash of damaged) db.prepare('DELETE FROM entries WHERE hash = ?').run(hash)
      for (const table of metas)
        db.prepare(
          `INSERT INTO ${table}(key, value) VALUES ('boot', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        ).run(boot)
    }).immediate()
    for (const hash of damaged) rmSync(treeOf(hash), { recursive: true, force: true })
  } catch (err) {
    if (!isIndexLocked(err)) throw err
  } finally {
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`)
  }
}

/**
 * When a file must have been written for its bytes to be in doubt since the
 * last boot: from the minute before the newest stamp to the first open after.
 */
export function cutWindow(db: Database): readonly [fromMs: number, toMs: number] | undefined {
  const row = db.query("SELECT value FROM main.schema_meta WHERE key = 'cut'").get() as {
    value: string
  } | null
  if (row === null) return undefined
  const [from, to] = row.value.split(' ').map(Number)
  return [from!, to!]
}

let probe: ReturnType<typeof holeProbe> | undefined

/**
 * Whether `file` is empty or holds a range never written, as a cut leaves one. A command makes
 * such files too (`.nojekyll`, a sparse archive): `hollowAsMade` tells those.
 */
export function lostBytes(file: string): boolean {
  try {
    return statSync(file).size === 0 || (probe ??= holeProbe())(file)
  } catch {
    return false
  }
}

/** `lostBytes` of a file just made, now `st`: one with a block for each of its bytes has no hole. */
export function hollowAsMade(file: string, st: Stats): boolean {
  // Where no boot is told, nothing is asked later.
  if (process.platform !== 'linux' || !st.isFile()) return false
  return st.size === 0 || (st.blocks * 512 < st.size && lostBytes(file))
}

/** The keys saved in the last minute whose tree holds a file with a hole. */
function damagedTrees(db: Database, treeOf: (hash: string) => string): string[] {
  const rows = db
    .prepare(
      `SELECT hash FROM entries WHERE created_at > (SELECT max(created_at) FROM entries) - ${UNFLUSHED_MS}`,
    )
    .all() as Array<{ hash: string }>
  if (rows.length === 0) return []
  const holed = holeProbe()
  return rows
    .map((r) => r.hash)
    .filter((hash) => {
      const tree = treeOf(hash)
      try {
        return readdirSync(tree, { recursive: true, withFileTypes: true }).some(
          (e) => e.isFile() && holed(path.join(e.parentPath, e.name)),
        )
      } catch {
        // Inline, an archive, or gone: each proves itself where it is read.
        return false
      }
    })
}

/**
 * Whether a file holds a range never written: `SEEK_HOLE` finds it, a block
 * allocated and not yet filled included, without reading the file.
 */
function holeProbe(): (file: string) => boolean {
  const { dlopen, FFIType } = require('bun:ffi') as typeof import('bun:ffi')
  const SEEK_HOLE = 4
  // glibc's soname; musl's loader answers it with itself.
  const libc = dlopen('libc.so.6', {
    lseek: { args: [FFIType.i32, FFIType.i64, FFIType.i32], returns: FFIType.i64_fast },
  })
  return (file) => {
    const { size } = statSync(file)
    if (size === 0) return false
    const fd = openSync(file, 'r')
    try {
      const hole = Number(libc.symbols.lseek(fd, 0, SEEK_HOLE))
      return hole >= 0 && hole < size
    } finally {
      closeSync(fd)
    }
  }
}
