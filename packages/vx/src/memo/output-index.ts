// The output fingerprint index: per-entry `output_files` rows (size, mode, ms
// mtime), this workspace's `output_stamps` (inode, ctime) and `output_dirs`
// (directory mtimes), and the two proofs a hit runs before deciding not to
// restore. `Cache` delegates; file rows are written inside its save
// transaction.

/** `mtime_ms` of a recorded output prefix that did not exist when the snapshot was taken. */
const ABSENT_DIR_MTIME = -1
/**
 * `mtime_ms` of a recorded output prefix that was a regular file (a literal
 * output naming one): its set is the file alone.
 */
const FILE_PREFIX_MTIME = -2

import type { Database } from 'bun:sqlite'
import { inHashes, joinKeyRows, lazyStatement, isIndexFull } from '../index-db/index.js'
import { lstatOrAbsent, modeMatches, statOrAbsent } from '../util/index.js'
import { stampGrainMs, racyWindowMs } from './fs-clock.js'
import { seeAll, type SeenBytes } from './share-bytes.js'
import { STAT_FIELDS } from './stat-thread.js'
import {
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
  type Stats,
} from 'node:fs'
import path from 'node:path'

/**
 * The mode a symlink output's row carries (S_IFLNK): its size is the
 * target's byte length and its mtime the target's CRC-32.
 */
export const LINK_MODE = 0o120000

/**
 * The type bits a directory row carries beside a mode the restore applies
 * (`MetaFile.dirModes`); an empty directory's row without one is mode 0.
 */
export const DIR_MODE = 0o040000

/**
 * A directory with no recorded mode holds what it was left with: the save
 * records only modes narrower than 0755 (`narrowDirModes`).
 */
export function wideDirMode(disk: number): boolean {
  return (disk & 0o755) === 0o755 || modeMatches(disk, 0o755)
}

/**
 * The directories on the way to `rows` with no row of their own: those the
 * entry records no mode for besides its empty ones.
 */
export function rowAncestors(rows: readonly OutputFileRow[]): string[] {
  const seen = new Set<string>()
  for (const r of rows) if (r.path.endsWith('/')) seen.add(r.path.slice(0, -1))
  const out: string[] = []
  for (const r of rows) {
    const top = r.path.startsWith(WORKSPACE_OUTPUT_PREFIX) ? WORKSPACE_OUTPUT_PREFIX.length : 0
    const end = r.path.endsWith('/') ? r.path.length - 2 : r.path.length - 1
    for (let i = r.path.lastIndexOf('/', end); i > top; i = r.path.lastIndexOf('/', i - 1)) {
      const dir = r.path.slice(0, i)
      if (seen.has(dir)) break
      seen.add(dir)
      out.push(dir)
    }
  }
  return out
}

/**
 * A file system that keeps whole (or FAT's even) seconds stored a restore's
 * millisecond "now" as the second it falls in: that stamp, not a write.
 */
function secondOf(statMs: number, datedMs: number): boolean {
  const grain = stampGrainMs(statMs)
  return grain > 0 && datedMs >= statMs && datedMs - statMs < grain
}

/** Whether a file's mtime is the one its save or restore left it with. */
const datedAt = (s: Stats, datedMs: number): boolean =>
  Math.abs(s.mtimeMs - datedMs) < 1 || secondOf(s.mtimeMs, datedMs)

/** Stats taken at a command's end; a link's carry its target then. */
export type TakenStats = Stats & { linkTarget?: Uint8Array }

/**
 * A link's target bytes, as a row's length and CRC-32 hold them (a save
 * refuses a target that is not UTF-8, so its text is these bytes).
 */
export function linkTargetBytes(abs: string): Uint8Array | undefined {
  try {
    return readlinkSync(abs, 'buffer')
  } catch {
    return undefined
  }
}

/** Whether `now` is the link target `at` taken earlier, or the relative form a save writes. */
function sameLink(abs: string, at: Uint8Array, now: Uint8Array): boolean {
  if (Buffer.from(at).equals(now)) return true
  const text = Buffer.from(at).toString('utf8')
  if (!path.isAbsolute(text)) return false
  return Buffer.from(path.relative(path.dirname(abs), text) || '.').equals(now)
}

/**
 * A link row is current while a link with that target stands there; never
 * followed. Not one naming U+FFFD: an entry from before the save refused it
 * held another name, and its restore is refused.
 */
function linkCurrent(abs: string, e: { size: number; mtimeMs: number }): boolean {
  if (!lstatSync(abs).isSymbolicLink()) return false
  const to = linkTargetBytes(abs)
  return (
    to !== undefined &&
    to.byteLength === e.size &&
    Bun.hash.crc32(to) === e.mtimeMs &&
    !Buffer.from(to).toString('utf8').includes('\uFFFD')
  )
}

const SAVED_KEPT = 1024
const FILES_SELECT =
  'SELECT f.entry_hash, f.path, f.size_bytes, f.mode, f.mtime_ms, s.ino, s.ctime_ms, s.mtime_ms AS stamp_mtime_ms'
const FILES_STAMPS =
  'LEFT JOIN output_stamps s ON s.entry_hash = f.entry_hash AND s.root = ? AND s.path = f.path'
const FILES_JOINED = `${FILES_SELECT} FROM json_each(?) q JOIN output_files f ON f.entry_hash = q.value ${FILES_STAMPS}`
/**
 * A row as loaded, with its stamp's mtime: a restore that wrote the file dated
 * it now.
 */
interface StampedRow extends OutputFileRow {
  stampMtimeMs?: number
  /** The bytes' hash, for a stamp taken in its own whole second (`takeYoung`, `stampUnstored`'s `racyKept`). */
  racyDigest?: number | bigint
  /** Where times move by themselves (`timesMayMove`): the digest of the file's bytes as stamped. */
  bytes?: string
}

/** Whether a later write could still leave `s` as it is: a whole-second ctime whose second is not over. */
const inItsSecond = (s: Stats, now: number): boolean =>
  stampGrainMs(s.ctimeMs) !== 0 && s.ctimeMs >= now - racyWindowMs(s.ctimeMs, 0)

/** `r` as `s` stamps it in its own second. */
const youngRow = (r: OutputFileRow, s: Stats, bytes?: string): StampedRow => ({
  ...r,
  ino: s.ino,
  ctimeMs: Math.floor(s.ctimeMs),
  stampMtimeMs: s.mtimeMs,
  ...(bytes !== undefined ? { bytes } : {}),
})

/** The file a row names in this checkout. */
export const rowPath = (rel: string, projectDir: string, workspaceRoot: string): string =>
  rel.startsWith(WORKSPACE_OUTPUT_PREFIX)
    ? path.join(workspaceRoot, rel.slice(WORKSPACE_OUTPUT_PREFIX.length))
    : path.join(projectDir, rel)

/** `dir` and a slash: a row's path is normalized, so appending it is the join. */
export const baseOf = (dir: string): string => (dir.endsWith('/') ? dir : `${dir}/`)

/** `rowPath` for many rows: `base` and `wsBase` are `baseOf` the two roots. */
export const underBases = (rel: string, base: string, wsBase: string | undefined): string =>
  wsBase !== undefined && rel.startsWith(WORKSPACE_OUTPUT_PREFIX)
    ? wsBase + rel.slice(WORKSPACE_OUTPUT_PREFIX.length)
    : rel === ''
      ? base.slice(0, -1) || base
      : base + rel

/** Stats taken ahead of a check (`noteWarmStats`): `STAT_FIELDS` numbers per row, in the rows' order. */
interface WarmStats {
  base: string
  epoch: number
  stats: Float64Array
}

const DIRS_JOINED =
  'SELECT d.entry_hash, d.path, d.mtime_ms FROM json_each(?) q JOIN output_dirs d ON d.entry_hash = q.value AND d.root = ?'

export class OutputIndex {
  /** Rows read ahead of the probe (`warmRows`), by entry hash; the probe's read takes them. */
  private readonly warmed = new Map<string, OutputFileRow[]>()
  /** The stats a rows array was given ahead of its check, while `warmEpoch` stands. */
  private warmStats = new WeakMap<readonly OutputFileRow[], WarmStats>()
  private warmEpoch = 0
  private readonly insertOutputFile: ReturnType<Database['prepare']>
  private readonly deleteOutputFiles: ReturnType<Database['prepare']>
  private readonly insertOutputDir: ReturnType<Database['prepare']>
  private readonly deleteOutputDirs: ReturnType<Database['prepare']>
  private readonly entryExists: ReturnType<Database['prepare']>
  private readonly stampOutputFile: ReturnType<Database['prepare']>
  private readonly deleteStamps: ReturnType<Database['prepare']>
  /**
   * Snapshots not yet written, last per hash. Read only by the next run's hit
   * check, so they land in one transaction at the first read, prune, stats or
   * close, like `accessed_at` bumps: a commit per task was 47-72 ms at run end
   * for 1,000.
   */
  private readonly pendingDirs = new Map<string, Array<[string, number]> | null>()
  /**
   * Directory modes a `true` `outputDirsCurrent` just read, so the
   * `isOutputsCurrent` asked next in the same check reads them here, not by a
   * second stat. Taken by that call, never read past it.
   */
  private dirModes: Map<string, number> | undefined
  /**
   * Stamps not yet written, flushed with the snapshots, by path: rows × stamps
   * scanning was ~7 s for a 40,000-file output.
   */
  private readonly pendingStamps = new Map<string, Map<string, [number, number, number]>>()
  /**
   * The rows the last batched probe loaded: a hit's restore and the stamps
   * after it read here, not the index. A stamp taken since is overlaid by
   * `loadOutputFilesBatch`. Dropped when an entry's rows are replaced; rows of
   * a since-pruned entry serve a restore that finds no artifact.
   */
  private readonly held = new Map<string, readonly OutputFileRow[]>()
  /**
   * Each entry's rows as this process last stamped them, by hash: what a read
   * after the stamp returns, so a dependant's save checks a dependency's
   * outputs with no statement (`stampedRowsOf`). Dropped with the rows.
   */
  private readonly stamped = new Map<string, readonly OutputFileRow[]>()
  /** Rows found in their own second on a whole-second file system, until `takeYoung`. */
  private readonly young = new Map<string, ReadonlyMap<string, StampedRow>>()
  /**
   * The rows a save just committed, by hash, until its stamps take them: the
   * read back cost ~50 µs a save on a cold run's main thread (0.4 s at
   * 8,002 saves), for rows this process wrote. Each with the store's
   * `data_version` as last read, at the latest inside the save's
   * transaction: another process's commit since (a workspace sharing the
   * store re-saving the key) moves it, and the rows are read again. An
   * older reading only sends more stamps to the read.
   */
  private readonly saved = new Map<string, { rows: readonly OutputFileRow[]; version: number }>()
  /** `data_version` as each uncommitted `replaceFileRows` took it. */
  private readonly savingAt = new Map<string, number>()
  private versionQuery: (() => number) | undefined
  private knownVersion: number | undefined
  private rootKey: number | undefined

  /**
   * `memo` false: an unwritable cache dir. Hits still restore, but stamps and
   * snapshots are not queued (the flush failed the task with SQLITE_READONLY).
   * `sharedRoot`: the root of an index other workspaces may share, which keys
   * this one's stamps and snapshots.
   */
  constructor(
    private readonly db: Database,
    private readonly memo = true,
    private readonly sharedRoot?: string,
  ) {
    this.insertOutputFile = lazyStatement(
      this.db,
      `
      INSERT INTO output_files(entry_hash, path, size_bytes, mode, mtime_ms)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(entry_hash, path) DO UPDATE SET
        size_bytes = excluded.size_bytes,
        mode       = excluded.mode,
        mtime_ms   = excluded.mtime_ms
    `,
    )
    this.deleteOutputFiles = lazyStatement(this.db, 'DELETE FROM output_files WHERE entry_hash = ?')
    this.insertOutputDir = lazyStatement(
      this.db,
      'INSERT INTO output_dirs(entry_hash, root, path, mtime_ms) VALUES (?, ?, ?, ?)',
    )
    this.deleteOutputDirs = lazyStatement(
      this.db,
      'DELETE FROM output_dirs WHERE entry_hash = ? AND root = ?',
    )
    this.entryExists = lazyStatement(this.db, 'SELECT 1 FROM entries WHERE hash = ?')
    this.stampOutputFile = lazyStatement(
      this.db,
      'INSERT INTO output_stamps(entry_hash, root, path, ino, ctime_ms, mtime_ms) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(entry_hash, root, path) DO UPDATE SET ino = excluded.ino, ctime_ms = excluded.ctime_ms, mtime_ms = excluded.mtime_ms',
    )
    this.deleteStamps = lazyStatement(this.db, 'DELETE FROM output_stamps WHERE entry_hash = ?')
  }

  /**
   * The `root` column of this workspace's stamps and snapshots: clones sharing
   * a cache dir each saw their own disk. A hash of the real path; 0 for an
   * index only this workspace opens.
   */
  private get root(): number {
    if (this.rootKey !== undefined) return this.rootKey
    let real = this.sharedRoot
    if (real !== undefined) {
      try {
        real = realpathSync(real)
      } catch {
        // A root gone: its spelling keys it.
      }
    }
    this.rootKey = real === undefined ? 0 : Number(BigInt.asUintN(52, BigInt(Bun.hash(real))))
    return this.rootKey
  }

  /**
   * Drop every workspace's stamps and snapshots of `hashes`: they live apart
   * from the entry, so no cascade takes them.
   */
  forget(hashes: readonly string[]): void {
    if (hashes.length === 0) return
    for (const h of hashes) {
      this.pendingStamps.delete(h)
      this.pendingDirs.delete(h)
      this.stamped.delete(h)
      this.young.delete(h)
    }
    const { test, params } = inHashes(hashes)
    this.db.prepare(`DELETE FROM output_stamps WHERE entry_hash ${test}`).run(...params)
    this.db.prepare(`DELETE FROM output_dirs WHERE entry_hash ${test}`).run(...params)
  }

  /** `forget` every entry no longer stored: another workspace's prune of a shared store. */
  forgetGone(): void {
    this.db.transaction(() => {
      this.db.exec(
        'DELETE FROM output_stamps WHERE entry_hash NOT IN (SELECT hash FROM entries); DELETE FROM output_dirs WHERE entry_hash NOT IN (SELECT hash FROM entries)',
      )
    })()
  }

  /**
   * Replace an entry's file rows, inside the store's save transaction, so entry
   * and fingerprints land together. Answers the files' bytes.
   */
  replaceFileRows(hash: string, rows: ReadonlyArray<[string, number, number, number]>): number {
    // A stamp taken for the rows this replaces describes their files, not these.
    this.held.delete(hash)
    this.warmed.delete(hash)
    this.replaced.set(hash, (this.replaced.get(hash) ?? 0) + 1)
    this.saved.delete(hash)
    this.savingAt.delete(hash)
    this.pendingStamps.delete(hash)
    this.stamped.delete(hash)
    this.young.delete(hash)
    this.deleteOutputFiles.run(hash)
    this.deleteStamps.run(hash)
    let bytes = 0
    for (const [rel, size, mode, mtime] of rows) {
      this.insertOutputFile.run(hash, rel, size, mode, mtime)
      bytes += size
    }
    // Under the save's write lock no other process commits until this one
    // has, which leaves this connection's count as it is.
    this.savingAt.set(hash, (this.knownVersion ??= this.dataVersion()))
    return bytes
  }

  /** The store's `data_version`: moved by another connection's commit only. */
  private dataVersion(): number {
    if (this.versionQuery === undefined) {
      // The rows' schema: the shared store attached beside the index, or the
      // index itself; each counts its own commits.
      const { schema } = this.db
        .query("SELECT schema FROM pragma_table_list WHERE name = 'output_files'")
        .get() as { schema: string }
      const q = this.db.query(`PRAGMA "${schema}".data_version`)
      this.versionQuery = () => (q.get() as { data_version: number }).data_version
    }
    return this.versionQuery()
  }

  /** Hold a probe's rows for its restores (`held`), in place of the last probe's. */
  hold(rows: ReadonlyMap<string, readonly OutputFileRow[]>): void {
    this.held.clear()
    for (const [hash, list] of rows) this.held.set(hash, list)
  }

  /** `hash`'s rows as this process last stamped them, stamps included: no read. */
  stampedRowsOf(hash: string): readonly OutputFileRow[] | undefined {
    return this.stamped.get(hash)
  }

  /**
   * Each of `files` (`rel\0ino:ctime`, ctime floored) a stamp holds under an
   * entry whose key folded its `oid` at its `rel` (that entry's
   * `entry_inputs`): bytes a save or restore here left under a key that took
   * git's version, not a hand edit some miss saved. Flushed and pending
   * stamps; one scan of them. An ingest writes no inputs: a remote hit that
   * restores a committed file records the ones this machine derived its key
   * from (`recordInputs`).
   */
  foldedStamps(files: readonly StampProbe[]): Set<string> {
    const out = new Set<string>()
    if (files.length === 0) return out
    const byId = new Map<string, StampProbe[]>()
    for (const f of files) {
      const id = `${f.ino}:${Math.floor(f.ctimeMs)}`
      const same = byId.get(id)
      if (same === undefined) byId.set(id, [f])
      else same.push(f)
    }
    const under = new Map<string, Set<string>>()
    const note = (id: string, hash: string): void => {
      if (!byId.has(id)) return
      let hashes = under.get(id)
      if (hashes === undefined) under.set(id, (hashes = new Set()))
      hashes.add(hash)
    }
    for (const [hash, stamps] of this.pendingStamps)
      for (const [ino, ctime] of stamps.values()) note(`${ino}:${ctime}`, hash)
    const rows = this.db
      .query(
        'SELECT entry_hash, ino, ctime_ms FROM output_stamps WHERE root = ? AND ino IN (SELECT value FROM json_each(?))',
      )
      .all(this.root, JSON.stringify(files.map((f) => f.ino))) as Array<{
      entry_hash: string
      ino: number
      ctime_ms: number
    }>
    for (const r of rows) note(`${r.ino}:${r.ctime_ms}`, r.entry_hash)
    if (under.size === 0) return out
    const hashes = new Set<string>()
    for (const hs of under.values()) for (const h of hs) hashes.add(h)
    const folded = new Map<string, Set<string>>()
    for (const r of this.db
      .query(
        'SELECT entry_hash, components, l.files AS list FROM entry_inputs LEFT JOIN file_lists l ON l.hash = entry_inputs.files WHERE entry_hash IN (SELECT value FROM json_each(?))',
      )
      .all(JSON.stringify([...hashes])) as Array<{
      entry_hash: string
      components: string
      list: Uint8Array | null
    }>) {
      const files = new Set<string>()
      for (const [kind, name, digest] of joinKeyRows(r.components, r.list))
        if (kind === 'file') files.add(`${name}\0${digest}`)
      folded.set(r.entry_hash, files)
    }
    for (const [id, hs] of under)
      for (const f of byId.get(id)!)
        for (const h of hs)
          if (folded.get(h)?.has(`${f.rel}\0${f.oid}`) === true) {
            out.add(`${f.rel}\0${id}`)
            break
          }
    return out
  }

  /** The probe's rows of `hash` when held: no read. */
  heldRowsOf(hash: string): readonly OutputFileRow[] | undefined {
    return this.held.get(hash)
  }

  /** `hash`'s rows: the probe's when held, else read. Path, size, mode and mtime only. */
  rowsOf(hash: string): readonly OutputFileRow[] {
    return this.held.get(hash) ?? this.loadOutputFilesBatch([hash]).get(hash) ?? []
  }

  /** `hash`'s rows as its save committed them, for the stamps that follow: no read. */
  noteSaved(hash: string, rows: readonly OutputFileRow[]): void {
    const version = this.savingAt.get(hash)
    this.savingAt.delete(hash)
    if (version === undefined) return
    // Bounded: a save no stamp follows (an ingest) leaves its rows; a long
    // `vx watch` keeps no more than this many.
    if (this.saved.size >= SAVED_KEPT) this.saved.clear()
    this.saved.set(hash, { rows, version })
  }

  noNotesTill(): number {
    const row = this.db
      .query("SELECT value FROM main.schema_meta WHERE key = 'no_notes_till'")
      .get() as { value: string } | null
    return Number(row?.value ?? 0)
  }

  /**
   * `distinct`: `hashes` as a JSON array with no repeats, which the probe has.
   * Rows are joined from it, not filtered by an `IN` that builds a lookup first
   * (~1.5 ms of 8,002 hits).
   */
  loadOutputFilesBatch(hashes: readonly string[], distinct?: string): Map<string, OutputFileRow[]> {
    if (hashes.length === 0) return new Map()
    const warmed = this.warmed
    if (warmed.size === 0) return this.readOutputFiles(hashes, distinct)
    const out = new Map<string, OutputFileRow[]>()
    const rest: string[] = []
    for (const h of hashes) {
      const rows = warmed.get(h)
      if (rows === undefined) rest.push(h)
      else {
        warmed.delete(h)
        if (rows.length > 0) out.set(h, rows)
      }
    }
    if (rest.length > 0) for (const [h, rows] of this.readOutputFiles(rest)) out.set(h, rows)
    return out
  }

  /** How often this process wrote rows of an entry: one saved again may name other files. */
  private readonly replaced = new Map<string, number>()

  /** Changes when the names in `hashes`' rows may have. */
  namesVersion(hashes: readonly string[]): string {
    // Another vx may have saved one of them again.
    const theirs = hashes.length === 0 ? 0 : this.dataVersion()
    return `${theirs},${hashes.map((h) => `${h}${this.replaced.get(h) ?? ''}`).join()}`
  }

  /** Each name `hashes`' rows give, once, and whether a link has it: no stamp is read. */
  loadOutputNames(hashes: readonly string[]): { path: string; link: boolean }[] {
    if (hashes.length === 0) return []
    const { test, params } = inHashes(hashes)
    const rows = this.db
      .query(
        `SELECT path, MAX(mode = ${LINK_MODE}) AS link FROM output_files WHERE entry_hash ${test} GROUP BY path`,
      )
      .all(...params) as Array<{ path: string; link: number }>
    return rows.map((r) => ({ path: r.path, link: r.link === 1 }))
  }

  /** The empty folders any of `hashes` holds, as its rows name them: no other row is read. */
  loadOutputFolders(hashes: readonly string[]): string[] {
    if (hashes.length === 0) return []
    const { test, params } = inHashes(hashes)
    const rows = this.db
      .query(
        `SELECT DISTINCT path FROM output_files WHERE entry_hash ${test} AND substr(path, -1) = '/'`,
      )
      .all(...params) as Array<{ path: string }>
    return rows.map((r) => r.path)
  }

  private readOutputFiles(
    hashes: readonly string[],
    distinct?: string,
  ): Map<string, OutputFileRow[]> {
    const out = new Map<string, OutputFileRow[]>()
    // `db.query` caches the compiled statement by SQL text, which `inHashes`
    // keeps to two. A reader in this process sees stamps taken, not only
    // flushed: overlaid from memory, since a flush per read committed a
    // transaction each.
    let sql = FILES_JOINED
    let params: Array<string | number> = [distinct!, this.root]
    if (distinct === undefined || hashes.length === 1) {
      const where = inHashes(hashes)
      sql = `${FILES_SELECT} FROM output_files f ${FILES_STAMPS} WHERE f.entry_hash ${where.test}`
      params = [this.root, ...where.params]
    }
    const rows = this.db.query(sql).all(...params) as Array<{
      entry_hash: string
      path: string
      size_bytes: number
      mode: number
      mtime_ms: number
      ino: number | null
      ctime_ms: number | null
      stamp_mtime_ms: number | null
    }>
    for (const r of rows) {
      let list = out.get(r.entry_hash)
      if (!list) {
        list = []
        out.set(r.entry_hash, list)
      }
      const row: StampedRow = {
        path: r.path,
        size: r.size_bytes,
        mode: r.mode,
        mtimeMs: r.mtime_ms,
      }
      if (r.ino !== null && r.ctime_ms !== null && r.stamp_mtime_ms !== null) {
        row.ino = r.ino
        row.ctimeMs = r.ctime_ms
        row.stampMtimeMs = r.stamp_mtime_ms
      }
      const stamp = this.pendingStamps.get(r.entry_hash)?.get(r.path)
      if (stamp !== undefined) {
        row.ino = stamp[0]
        row.ctimeMs = stamp[1]
        row.stampMtimeMs = stamp[2]
      }
      list.push(row)
    }
    return out
  }

  /**
   * Each hash's rows, read ahead of the probe that will ask for them
   * (`loadOutputFilesBatch` hands these same arrays over, once). A hash with
   * no row is not answered.
   */
  warmRows(hashes: readonly string[]): Map<string, readonly OutputFileRow[]> {
    const out = new Map<string, readonly OutputFileRow[]>()
    const ask: string[] = []
    for (const h of hashes) {
      const rows = this.warmed.get(h)
      if (rows === undefined) ask.push(h)
      else out.set(h, rows)
    }
    if (ask.length === 0) return out
    const read = this.readOutputFiles(ask, JSON.stringify(ask))
    // A hash with no row is not remembered: a row written before the probe
    // (a store that lost its inventory takes its entries back) must be read.
    for (const [h, rows] of read) {
      this.warmed.set(h, rows)
      out.set(h, rows)
    }
    return out
  }

  /** Names the stats taken from now: `noteWarmStats` takes none of an older name. */
  get warmName(): number {
    return this.warmEpoch
  }

  /** `rows`' files as stat'ed under `base` since `name` was read: `isOutputsCurrent` asks none of them again. */
  noteWarmStats(
    rows: readonly OutputFileRow[],
    base: string,
    stats: Float64Array,
    name: number,
  ): void {
    if (name === this.warmEpoch) this.warmStats.set(rows, { base, epoch: name, stats })
  }

  /** What was read and stat'ed ahead answers nothing from here on: something may have written since. */
  dropWarm(): void {
    this.warmEpoch++
    this.warmed.clear()
  }

  /** `workspaceRoot`: `expected` may hold rows under `WORKSPACE_OUTPUT_PREFIX`, which anchor there. */
  isOutputsCurrent(
    projectDir: string,
    expected: readonly StampedRow[],
    workspaceRoot?: string,
  ): boolean {
    // No outputs: trivially current.
    const known = this.dirModes
    this.dirModes = undefined
    if (expected.length === 0) return true
    const base = baseOf(projectDir)
    const wsBase = workspaceRoot === undefined ? undefined : baseOf(workspaceRoot)
    const warm = this.warmStats.get(expected)
    const ahead =
      warm !== undefined && warm.epoch === this.warmEpoch && warm.base === base
        ? warm.stats
        : undefined
    // statSync, deliberately: since the directory short-circuit a warm hit
    // stats a handful of paths, and an async stat's thread-pool round trip
    // cannot be overlapped (1,000 warm hits: 422 to 368 ms). Many are
    // stat'ed ahead, on a thread (`LocalMemo.warmOutputs`).
    const results = expected.map((e, i) => {
      try {
        if (e.mode === LINK_MODE) return linkCurrent(underBases(e.path, base, wsBase), e)
        const at = i * STAT_FIELDS
        let s: { size: number; mode: number; mtimeMs: number; ino: number; ctimeMs: number }
        if (ahead !== undefined && !Number.isNaN(ahead[at + 1]!)) {
          s = {
            size: ahead[at]!,
            mode: ahead[at + 1]!,
            mtimeMs: ahead[at + 2]!,
            ino: ahead[at + 3]!,
            ctimeMs: ahead[at + 4]!,
          }
        } else s = statSync(underBases(e.path, base, wsBase))
        // An empty output directory: current while a directory stands there,
        // with the mode its row records, or one at least 0755 without.
        if (e.path.endsWith('/'))
          return (
            (s.mode & 0o170000) === DIR_MODE &&
            ((e.mode & 0o170000) === DIR_MODE ? modeMatches(s.mode, e.mode) : wideDirMode(s.mode))
          )
        return (
          s.size === e.size &&
          modeMatches(s.mode, e.mode) &&
          // Millisecond comparison (sub-ms tolerance for the utimes round trip)
          // against the mtime the file carried when stamped.
          Math.abs(s.mtimeMs - (e.stampMtimeMs ?? e.mtimeMs)) < 1 &&
          // And the file is the one this machine last saw: two entries whose
          // outputs share a fixed mtime (`tar -x`, `cp -p`, SOURCE_DATE_EPOCH)
          // and size matched each other's rows, leaving the other's bytes under
          // a green run. No task sets a ctime; the inode is weak (ext4 reuses a
          // freed one). A row without a stamp is never current. Residual: a
          // same-size rewrite inside the stamp's clock tick with the mtime
          // forged back.
          e.ino !== undefined &&
          s.ino === e.ino &&
          Math.floor(s.ctimeMs) === e.ctimeMs
        )
      } catch {
        return false
      }
    })
    if (!results.every(Boolean)) return false
    // A directory holding outputs has no row unless its mode is narrow, so
    // a chmod of one left the tree "current" (a stat per directory).
    for (const dir of rowAncestors(expected)) {
      const abs = underBases(dir, base, wsBase)
      const mode = known?.get(abs) ?? statOrAbsent(abs)?.mode
      if (mode === undefined || !wideDirMode(mode)) return false
    }
    return true
  }

  /**
   * Snapshot every directory under `prefixes` for `hash`, for a tree equal to
   * the entry. Taken at run end, past the racy window, when others may have
   * written: `holds` is asked with the files seen, and a refused tree records
   * nothing. Symlinked dirs are not descended. Over `OUTPUT_DIRS_CAP` one row
   * says so; on any error rows are cleared. Either way the next hit walks.
   * A prefix under `WORKSPACE_OUTPUT_PREFIX` anchors at `workspaceRoot`.
   */
  async recordOutputDirs(
    hash: string,
    projectDir: string,
    prefixes: readonly string[],
    holds?: (files: readonly string[]) => boolean,
    workspaceRoot?: string,
  ): Promise<void> {
    if (!this.memo) return
    const base = baseOf(projectDir)
    const wsBase = workspaceRoot === undefined ? undefined : baseOf(workspaceRoot)
    const rows: Array<[string, number]> = []
    const files: string[] = []
    let overCap = false
    // Synchronous: async lstat and readdir per directory are two thread-pool
    // round trips.
    const walk = (rel: string, isPrefix = false): boolean => {
      const abs = underBases(rel, base, wsBase)
      let st
      try {
        st = lstatSync(abs)
      } catch {
        // A declared prefix the task never produced (`build/**` beside
        // `dist/**`) is recorded absent, checked to still not exist. Refusing
        // the snapshot made every such task re-glob each warm hit (medusa: 210
        // ms of a 2.5 s no-op).
        if (isPrefix) {
          rows.push([rel, ABSENT_DIR_MTIME])
          return true
        }
        return false
      }
      if (!st.isDirectory()) {
        // A literal output naming a file walked its glob on every hit: two
        // of this repo's site tasks, ~6 ms of each warm run.
        if (!isPrefix || !st.isFile()) return false
        rows.push([rel, FILE_PREFIX_MTIME])
        files.push(rel)
        return true
      }
      rows.push([rel, st.mtimeMs])
      if (rows.length > OUTPUT_DIRS_CAP) {
        overCap = true
        return false
      }
      let entries
      try {
        entries = readdirSync(abs, { withFileTypes: true })
      } catch {
        return false
      }
      for (const e of entries) {
        // The project itself is the prefix `''` of a root-anchored glob.
        const child = rel === '' ? e.name : `${rel}/${e.name}`
        if (e.isDirectory() && !e.isSymbolicLink()) {
          if (!walk(child)) return false
        } else {
          files.push(child)
        }
      }
      return true
    }
    let ok = true
    for (const prefix of prefixes) {
      if (!walk(prefix, true)) {
        ok = false
        break
      }
    }
    if (overCap) {
      this.pendingDirs.set(hash, [[prefixes[0]!, OUTPUT_DIRS_OVER_CAP]])
      return
    }
    // All or nothing: a racy directory dropped alone would leave its
    // parent trusted while an addition inside it bumps only the dropped one.
    const now = Date.now()
    if (rows.some(([, mtime]) => mtime > now - racyWindowMs(mtime, OUTPUT_DIRS_RACY_MS))) ok = false
    if (ok && holds !== undefined && !holds(files)) ok = false
    this.pendingDirs.set(hash, ok ? rows : null)
  }

  /**
   * Stamp `hash`'s rows with each file's inode, ctime and mtime once a save or
   * restore left the tree equal to the entry. `dated` holds the mtime a restore
   * left each file with. A file whose size, mode or mtime differs, or whose
   * whole-second ctime is still racy, stays unstamped, so a later write is
   * never vouched for; `takeYoung` answers those for this run's own
   * checks: no dependant of a task just built was saved there. Written with the
   * snapshots in one transaction. `seen`: on a share whose times move by themselves, `seenOutputs`' answer.
   */
  recordOutputStamps(
    hash: string,
    projectDir: string,
    workspaceRoot: string,
    dated?: ReadonlyMap<string, number>,
    seen?: ReadonlyMap<string, SeenBytes>,
  ): readonly OutputFileRow[] | undefined {
    if (!this.memo) return undefined
    const saved = this.saved.get(hash)
    this.saved.delete(hash)
    let current: readonly OutputFileRow[] | undefined
    if (saved !== undefined && !this.held.has(hash)) {
      this.knownVersion = this.dataVersion()
      if (saved.version === this.knownVersion) current = saved.rows
    }
    const rows = current ?? this.rowsOf(hash)
    const stamps = new Map<string, [number, number, number]>()
    const young = new Map<string, StampedRow>()
    const now = Date.now()
    for (const e of rows) {
      if (e.path.endsWith('/') || e.mode === LINK_MODE) continue
      const abs = rowPath(e.path, projectDir, workspaceRoot)
      try {
        // lstat: a link swapped into a file's place stats as its target, and
        // a stamp vouched for it on every later hit.
        const s = seen === undefined ? lstatSync(abs) : seen.get(abs)?.st
        if (s === undefined) continue
        if (
          s.size === e.size &&
          modeMatches(s.mode, e.mode) &&
          (seen !== undefined || datedAt(s, dated?.get(e.path) ?? e.mtimeMs))
        ) {
          // Git's racy-clean rule: on whole-second file systems a same-size
          // rewrite in the same second keeps every stamped field. The store
          // gets no stamp; a sub-second ctime is trusted.
          if (!inItsSecond(s, now))
            stamps.set(e.path, [s.ino, Math.floor(s.ctimeMs), Math.floor(s.mtimeMs)])
          else young.set(e.path, youngRow(e, s, seen?.get(abs)?.digest))
        }
      } catch {
        // gone: left unstamped
      }
    }
    if (stamps.size > 0) this.pendingStamps.set(hash, stamps)
    this.young.delete(hash)
    if (young.size > 0) this.young.set(hash, young)
    this.stamped.set(
      hash,
      rows.map((r): StampedRow => {
        const t = stamps.get(r.path)
        if (t === undefined) return r
        const bytes = seen?.get(rowPath(r.path, projectDir, workspaceRoot))?.digest
        return {
          ...r,
          ino: t[0],
          ctimeMs: t[1],
          stampMtimeMs: t[2],
          ...(bytes !== undefined ? { bytes } : {}),
        }
      }),
    )
    if (saved === undefined || current !== undefined || saved.rows.length !== rows.length)
      return undefined
    // Another checkout re-saved the key since this one's save. Its rows hold
    // its files' times, so every dependant here read these files as moved.
    const theirs = new Map(rows.map((r) => [r.path, r]))
    const alike = saved.rows.every((r) => {
      const t = theirs.get(r.path)
      return (
        t !== undefined &&
        t.size === r.size &&
        t.mode === r.mode &&
        (r.mode !== LINK_MODE || t.mtimeMs === r.mtimeMs)
      )
    })
    return alike ? saved.rows : undefined
  }

  /**
   * The rows `recordOutputStamps` found in their own second, once, as stamped
   * then and, in that second still, with their bytes' hash now. `vouch` them when the entry holds
   * those bytes: a same-size rewrite in that second keeps every stat field.
   */
  takeYoung(
    hash: string,
    projectDir: string,
    workspaceRoot: string,
  ): ReadonlyMap<string, StampedRow> | undefined {
    const young = this.young.get(hash)
    if (young === undefined) return undefined
    const now = Date.now()
    const out = new Map<string, StampedRow>()
    const left = new Map<string, StampedRow>()
    for (const [rel, r] of young) {
      // Its second is over: a rewrite from here on moves the ctime.
      if (r.ctimeMs! < now - racyWindowMs(r.ctimeMs!, 0)) {
        out.set(rel, r)
        continue
      }
      const racyDigest = digestOrAbsent(rowPath(rel, projectDir, workspaceRoot), r.size)
      if (racyDigest !== undefined) out.set(rel, { ...r, racyDigest })
      // Too large to hash each time: asked again by the next dependant.
      else left.set(rel, r)
    }
    if (left.size > 0) this.young.set(hash, left)
    else this.young.delete(hash)
    return out
  }

  /** Hold `hash`'s `rows` as this run's checks ask them. */
  vouch(hash: string, rows: ReadonlyMap<string, StampedRow>): void {
    const now = this.stamped.get(hash)
    if (now !== undefined)
      this.stamped.set(
        hash,
        now.map((r) => rows.get(r.path) ?? r),
      )
  }

  /** `hash`'s files as they are on a share: what `recordOutputStamps` stamps there. */
  async seenOutputs(
    hash: string,
    projectDir: string,
    workspaceRoot: string,
    dated?: ReadonlyMap<string, number>,
  ): Promise<ReadonlyMap<string, SeenBytes>> {
    const files: [string, number][] = []
    for (const e of this.saved.get(hash)?.rows ?? this.rowsOf(hash))
      if (!e.path.endsWith('/') && e.mode !== LINK_MODE)
        files.push([rowPath(e.path, projectDir, workspaceRoot), dated?.get(e.path) ?? e.mtimeMs])
    return await seeAll(files, hash, datedAt)
  }

  /**
   * Stamp `hash`'s files by the rows this process saved, for the run's own
   * re-checks only: the store's rows are another checkout's save of the same
   * bytes (`recordOutputStamps` answered them). Taken before the caller
   * compares the bytes; the function answered holds them once they are alike.
   */
  stampOwnRows(
    hash: string,
    own: readonly OutputFileRow[],
    projectDir: string,
    workspaceRoot: string,
  ): () => void {
    const now = Date.now()
    const rows = own.map((r): StampedRow => {
      if (r.path.endsWith('/') || r.mode === LINK_MODE) return r
      const abs = rowPath(r.path, projectDir, workspaceRoot)
      const s = lstatOrAbsent(abs)
      if (
        s === undefined ||
        s.size !== r.size ||
        !modeMatches(s.mode, r.mode) ||
        !datedAt(s, r.mtimeMs)
      )
        return r
      if (inItsSecond(s, now)) {
        const racyDigest = digestOrAbsent(abs, s.size)
        return racyDigest === undefined ? r : { ...youngRow(r, s), racyDigest }
      }
      return {
        ...r,
        ino: s.ino,
        ctimeMs: Math.floor(s.ctimeMs),
        stampMtimeMs: Math.floor(s.mtimeMs),
      }
    })
    return () => void this.stamped.set(hash, rows)
  }

  /**
   * Stamp files a save left out of this store (local writes off), in memory
   * only: the store's rows for `hash` are an earlier save's, so nothing here
   * reaches them. A dependant's save checks its upstream's outputs by these.
   * `taken`: each file's stats when its command ended, before a dependant
   * could start; one that differs now, or whose whole-second ctime is still
   * racy, stays unstamped and reads as moved. `racyKept` stamps a racy one
   * with its bytes' hash: an uncached task writes every run, so on a
   * whole-second file system its dependant was never saved. `seen`: as
   * `recordOutputStamps`' own.
   */
  stampUnstored(
    hash: string,
    projectDir: string,
    workspaceRoot: string,
    taken: ReadonlyMap<string, Stats>,
    wsTaken: ReadonlyMap<string, Stats>,
    racyKept = false,
    seen?: ReadonlyMap<string, SeenBytes>,
  ): void {
    const rows: StampedRow[] = []
    const now = Date.now()
    const add = (abs: string, before: Stats, rel: string): void => {
      // A link's row as a save writes it: its target's length and CRC-32. One
      // gone can match nothing, so it reads as moved.
      if (before.isSymbolicLink()) {
        // Its target now, held to the one taken with its stats before a
        // dependant could start: the same, or the relative link a save with
        // local writes off rewrote an absolute one to in place.
        const now = lstatOrAbsent(abs)?.isSymbolicLink() === true ? linkTargetBytes(abs) : undefined
        const at = (before as TakenStats).linkTarget
        const to = at === undefined || now === undefined || sameLink(abs, at, now) ? now : undefined
        rows.push({
          path: rel,
          size: to?.byteLength ?? -1,
          mode: LINK_MODE,
          mtimeMs: to === undefined ? -1 : Bun.hash.crc32(to),
        })
        return
      }
      if (!before.isFile()) return
      const row: StampedRow = {
        path: rel,
        size: before.size,
        mode: before.mode,
        mtimeMs: Math.floor(before.mtimeMs),
      }
      const s = seen === undefined ? lstatOrAbsent(abs) : seen.get(abs)?.st
      if (
        s !== undefined &&
        s.ino === before.ino &&
        s.size === before.size &&
        s.mtimeMs === before.mtimeMs &&
        s.ctimeMs === before.ctimeMs &&
        (racyKept || !inItsSecond(s, now))
      ) {
        // A same-size rewrite later in that second keeps every stat field:
        // the bytes' hash tells it apart.
        if (inItsSecond(s, now)) {
          const digest = digestOrAbsent(abs, s.size)
          if (digest === undefined) return void rows.push(row)
          row.racyDigest = digest
        }
        row.ino = s.ino
        row.ctimeMs = Math.floor(s.ctimeMs)
        row.stampMtimeMs = s.mtimeMs
        const bytes = seen?.get(abs)?.digest
        if (bytes !== undefined) row.bytes = bytes
      }
      rows.push(row)
    }
    for (const [f, st] of taken) add(f, st, path.relative(projectDir, f).split(path.sep).join('/'))
    for (const [f, st] of wsTaken)
      add(
        f,
        st,
        WORKSPACE_OUTPUT_PREFIX + path.relative(workspaceRoot, f).split(path.sep).join('/'),
      )
    this.stamped.set(hash, rows)
  }

  /** Land every pending stamp and snapshot in one transaction each; a null snapshot clears its rows. */
  flushOutputDirs(): void {
    // A memo either way: on a full disk the pending rows are dropped (the
    // next hit walks, or restores), never a failed run.
    try {
      this.flushPending()
    } catch (err) {
      if (!isIndexFull(err)) throw err
    }
  }

  private flushPending(): void {
    if (this.pendingStamps.size > 0) {
      const stamps = [...this.pendingStamps]
      this.pendingStamps.clear()
      // IMMEDIATE: the body reads before it writes, and a deferred transaction
      // could not wait for the lock (run-history.ts).
      this.db
        .transaction(() => {
          for (const [hash, rows] of stamps) {
            // A stamp outlives nothing: an entry pruned since has no rows to vouch for.
            if (this.entryExists.get(hash) === null) continue
            for (const [rel, [ino, ctime, mtime]] of rows)
              this.stampOutputFile.run(hash, this.root, rel, ino, ctime, mtime)
          }
        })
        .immediate()
    }
    if (this.pendingDirs.size === 0) return
    const pending = [...this.pendingDirs]
    this.pendingDirs.clear()
    this.db.transaction(() => {
      for (const [hash, rows] of pending) {
        this.deleteOutputDirs.run(hash, this.root)
        // The rows describe the entry: one pruned by another process
        // between the snapshot and this flush has nothing to describe.
        if (rows === null || this.entryExists.get(hash) === null) continue
        for (const [rel, mtime] of rows) this.insertOutputDir.run(hash, this.root, rel, mtime)
      }
    })()
  }

  /** `distinct` as `loadOutputFilesBatch` takes it. */
  loadOutputDirsBatch(hashes: readonly string[], distinct?: string): Map<string, OutputDirRow[]> {
    const out = new Map<string, OutputDirRow[]>()
    if (hashes.length === 0) return out
    // A reader in the same process (`vx watch`'s next cycle, a test) sees
    // what was snapshotted, not what was flushed.
    this.flushOutputDirs()
    let sql = DIRS_JOINED
    let params: Array<string | number> = [distinct!, this.root]
    if (distinct === undefined || hashes.length === 1) {
      const where = inHashes(hashes)
      sql = `SELECT entry_hash, path, mtime_ms FROM output_dirs WHERE root = ? AND entry_hash ${where.test}`
      params = [this.root, ...where.params]
    }
    const rows = this.db.query(sql).all(...params) as Array<{
      entry_hash: string
      path: string
      mtime_ms: number
    }>
    for (const r of rows) {
      const list = out.get(r.entry_hash)
      const row = { path: r.path, mtimeMs: r.mtime_ms }
      if (list) list.push(row)
      else out.set(r.entry_hash, [row])
    }
    return out
  }

  /** True iff every recorded directory exists with its recorded mtime (ms). Same forged-mtime trade as the file check. */
  outputDirsCurrent(
    projectDir: string,
    rows: readonly OutputDirRow[],
    workspaceRoot?: string,
  ): boolean {
    this.dirModes = undefined
    if (rows.length === 0) return false
    const modes = new Map<string, number>()
    const base = baseOf(projectDir)
    const wsBase = workspaceRoot === undefined ? undefined : baseOf(workspaceRoot)
    const results = rows.map((r) => {
      const abs = underBases(r.path, base, wsBase)
      let st
      try {
        // No throw for a missing dir: every restore after a clean asks
        // about one, and an exception per hit cost more than the stat.
        st = lstatOrAbsent(abs)
      } catch {
        return r.mtimeMs === ABSENT_DIR_MTIME
      }
      if (st === undefined) return r.mtimeMs === ABSENT_DIR_MTIME
      if (r.mtimeMs === ABSENT_DIR_MTIME) return false
      if (r.mtimeMs === FILE_PREFIX_MTIME) return st.isFile()
      if (!st.isDirectory()) return false
      // A directory, not a link to one: its stat is this lstat.
      modes.set(abs, st.mode)
      return Math.abs(st.mtimeMs - r.mtimeMs) < 1
    })
    const current = results.every(Boolean)
    if (current) this.dirModes = modes
    return current
  }
}

/**
 * Artifact and `output_files` prefix for `outputs.workspaceFiles`: project
 * outputs keep project-relative rows, workspace rows the full
 * `workspace-outputs/<rel-to-root>` entry name, with no schema change. The name
 * is reserved: a project glob under it is refused at load (config-schema.ts), a
 * file another glob reaches there at save (`planArtifact`).
 */
export const WORKSPACE_OUTPUT_PREFIX = 'workspace-outputs/'

/**
 * Per-output-file fingerprint by entry, batch-loaded once per run
 * (`loadOutputFilesBatch`), so the currency probe is a Map lookup plus stats.
 *
 * `path` is project-relative, except workspace outputs, which carry the
 * `WORKSPACE_OUTPUT_PREFIX` entry name and anchor at the root.
 */
export interface OutputFileRow {
  path: string
  size: number
  mode: number
  mtimeMs: number
  /**
   * The inode and ctime this machine saw after the save or restore that left
   * the file equal to the entry. Absent until then and on any ingest: never
   * current.
   */
  ino?: number
  ctimeMs?: number
}

/** A file `foldedStamps` asks about: its inode and ctime now, and what git holds for it. */
export interface StampProbe {
  ino: number
  ctimeMs: number
  /** Workspace-relative, POSIX: as an `entry_inputs` file component names it. */
  rel: string
  oid: string
}

/** One directory under a whole-subtree output glob, as it stood after the last save or restore on THIS machine. */
export interface OutputDirRow {
  path: string
  mtimeMs: number
}

/**
 * More directories than this under a task's output prefixes: record
 * nothing, keep the walk. Rows are 60 bytes and the check one stat per
 * directory, so the cap bounds pathological trees, not a budget (256
 * refused a real 535-directory build, which then walked every warm hit).
 */
export const OUTPUT_DIRS_CAP = 8192

/**
 * `mtime_ms` of the row a snapshot over `OUTPUT_DIRS_CAP` leaves: never
 * current, so the hit walks and does not snapshot again.
 */
export const OUTPUT_DIRS_OVER_CAP = -3

/**
 * A directory mtime within this many ms of the snapshot is racy and drops the
 * snapshot: Linux timestamps are a kernel tick coarse (up to 10 ms), so a
 * same-tick write is invisible (git distrusts young stats for this too). Once
 * older, the tree is recorded.
 */
export const OUTPUT_DIRS_RACY_MS = 50

/** Past this, a racy file is left unstamped (read as moved) rather than read whole. */
const RACY_DIGEST_MAX_BYTES = 16 * 1024 * 1024

/**
 * A racy stamp's hash of the file's bytes; undefined when it cannot be read
 * or is too big to read whole. Only files written in the current second of
 * a whole-second file system come here.
 */
export function digestOrAbsent(abs: string, size: number): number | bigint | undefined {
  if (size > RACY_DIGEST_MAX_BYTES) return undefined
  try {
    return Bun.hash(readFileSync(abs))
  } catch {
    return undefined
  }
}
