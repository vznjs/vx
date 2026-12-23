// Opening the cache while another process holds its database's lock. Two
// CLI runs on one workspace open the cache before the run lock is taken —
// the open is the one moment they still overlap — and the journal-mode
// pragma takes a lock of its own. With `busy_timeout` set AFTER it, the
// second opener met `database is locked` at once (macOS CI, 2026-09-16);
// set first, it waits for the holder instead.

import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { Cache } from '../src/cache/cache.js'
import { indexDb } from '../src/cache/index.js'
import { FILE_HASH_RACY_MS } from '../src/memo/index.js'

const TIMEOUT = 30_000

// Each holder waits as a vx does (`busy_timeout`): its commit met this open's
// read and died "database is locked" (CI, 2026-12-23).

/** Hold an EXCLUSIVE lock on `dbPath` for `ms` from another process; prints `held` once it has it. */
function holder(dbPath: string, ms: number): ReturnType<typeof Bun.spawn> {
  const script = `
    import { Database } from 'bun:sqlite'
    const db = new Database(${JSON.stringify(dbPath)}, { create: true })
    db.exec('PRAGMA busy_timeout = 5000')
    db.exec('BEGIN EXCLUSIVE')
    console.log('held')
    await Bun.sleep(${ms})
    db.exec('COMMIT')
    db.close()
  `
  return Bun.spawn([process.execPath, '-e', script], { stdout: 'pipe', stderr: 'pipe' })
}

describe('opening the cache under another process’s lock', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'vx-cache-open-busy-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it(
    'waits for the holder instead of failing with `database is locked`',
    async () => {
      const cacheDir = path.join(dir, 'cache')
      await Bun.write(path.join(cacheDir, '.keep'), '')
      const proc = holder(path.join(cacheDir, 'cache.db'), 1500)
      const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader()
      const first = await reader.read()
      expect(new TextDecoder().decode(first.value)).toContain('held')
      const started = Date.now()
      // Without the timeout in front of the journal-mode switch this threw at
      // once; with it, the open waits out the holder's 1.5 s.
      const cache = new Cache(cacheDir)
      const waited = Date.now() - started
      cache.close()
      await proc.exited
      expect(waited).toBeGreaterThan(500)
    },
    TIMEOUT,
  )

  // Two runs' first opens of one new cache: the other opener's write lock
  // on the still rollback-journaled file makes the WAL switch answer
  // SQLITE_BUSY at once, the busy handler skipped. The run failed "locked
  // … past 5s" in 0.2 s (2 in ~800 paired first runs under load).
  it(
    'a new cache another opener is writing waits for its WAL switch',
    async () => {
      const cacheDir = path.join(dir, 'cache')
      await Bun.write(path.join(cacheDir, '.keep'), '')
      const script = `
        import { Database } from 'bun:sqlite'
        const db = new Database(${JSON.stringify(path.join(cacheDir, 'cache.db'))}, { create: true })
        db.exec('PRAGMA busy_timeout = 5000')
        db.exec('BEGIN IMMEDIATE')
        console.log('held')
        await Bun.sleep(1000)
        db.exec('COMMIT')
        db.close()
      `
      const proc = Bun.spawn([process.execPath, '-e', script], { stdout: 'pipe', stderr: 'pipe' })
      const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader()
      const first = await reader.read()
      expect(new TextDecoder().decode(first.value)).toContain('held')
      const started = Date.now()
      const cache = new Cache(cacheDir)
      const waited = Date.now() - started
      cache.close()
      expect(await proc.exited).toBe(0)
      expect(waited).toBeGreaterThan(500)
    },
    TIMEOUT,
  )

  // Two processes opening one NEW cache: both read no version row, both
  // insert one, and the second died with `UNIQUE constraint failed:
  // schema_meta.key` (2 in 100 paired runs on a fresh `.vx`, upstream survey
  // nx#28608). The holder plays the first opener, stopped between its insert
  // and its commit, so this open reads no row and writes after it.
  it(
    'a version row another opener is committing is read, not inserted twice',
    async () => {
      const cacheDir = path.join(dir, 'cache')
      await Bun.write(path.join(cacheDir, '.keep'), '')
      const script = `
        import { Database } from 'bun:sqlite'
        import { SCHEMA_VERSION } from ${JSON.stringify(path.resolve(import.meta.dir, '../src/index-db/index.ts'))}
        const db = new Database(${JSON.stringify(path.join(cacheDir, 'cache.db'))}, { create: true })
        db.exec('PRAGMA journal_mode = WAL')
        db.exec('CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
        db.exec('BEGIN IMMEDIATE')
        db.query("INSERT INTO schema_meta(key, value) VALUES ('version', ?)").run(SCHEMA_VERSION)
        console.log('held')
        await Bun.sleep(1000)
        db.exec('COMMIT')
        db.close()
      `
      const proc = Bun.spawn([process.execPath, '-e', script], { stdout: 'pipe', stderr: 'pipe' })
      const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader()
      const first = await reader.read()
      expect(new TextDecoder().decode(first.value)).toContain('held')
      const cache = new Cache(cacheDir)
      expect(cache.schemaReset).toBeNull()
      cache.close()
      expect(await proc.exited).toBe(0)
    },
    TIMEOUT,
  )

  // A tool holding `cache.db` in a transaction past the busy timeout: the
  // memo row's write threw `database is locked`, and the task failed as
  // "internal error … cache key not derived". The memo gives way instead.
  it('a file-hash memo write the holder blocks is skipped: the digest stands', async () => {
    const cacheDir = path.join(dir, 'cache')
    const cache = new Cache(cacheDir)
    const other = new Database(path.join(cacheDir, 'cache.db'))
    try {
      indexDb(cache).exec('PRAGMA busy_timeout = 0')
      const a = path.join(dir, 'a.txt')
      const b = path.join(dir, 'b.txt')
      await Bun.write(a, 'alpha')
      await Bun.write(b, 'beta')
      await Bun.sleep(FILE_HASH_RACY_MS + 20) // past the racy window: a row would be written
      other.exec('BEGIN EXCLUSIVE')
      expect(await cache.memo.hashFile(a)).toMatch(/^[0-9a-f]{40}$/)
      expect((await cache.memo.hashFiles([b])).get(b)).toMatch(/^[0-9a-f]{40}$/)
      other.exec('COMMIT')
      const rows = indexDb(cache).query('SELECT COUNT(*) AS n FROM file_hashes').get()
      expect(rows).toEqual({ n: 0 })
    } finally {
      other.close()
      cache.close()
    }
  })
})
