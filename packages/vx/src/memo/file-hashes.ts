// The per-file content-hash memo. A file's cache-key contribution is its
// git blob OID; a clean tracked file takes it from the index (inputs.ts),
// everything else is hashed here from the worktree bytes — memoized on
// (mtime, size, ctime, ino) in `file_hashes`, the same four fields git's
// own index keys on — and a symlink hashes as the blob of its target
// string, exactly as the index stores it. Owns its two statements over
// the store's handle; `Cache` delegates.

import type { Database } from 'bun:sqlite'
import { lazyStatement, isIndexFull, isIndexLocked } from '../index-db/index.js'
import { lstatSync, readlinkSync, statSync } from 'node:fs'
import { open } from 'node:fs/promises'
import path from 'node:path'

import { FILE_HASH_RACY_MS, racyWindowMs } from './fs-clock.js'
import { isPermissionError, UserError } from '../util/index.js'

/**
 * A file past this streams through the hasher: read whole, the inputs git
 * vouches no OID for (LFS and other filtered files, untracked ones) held
 * every byte at once, ~650 MiB over the floor for four 150 MiB files.
 */
const STREAM_HASH_BYTES = 256 * 1024
/** Files hashed at once in a batch: a run's misses, each up to one stream's buffers. */
const HASH_WIDTH = 32
interface FileHashRow {
  mtime_ms: number
  size_bytes: number
  ctime_ms: number
  ino: number
  content_hash: string
}

/** What one streamed file holds at a time. */
const STREAM_CHUNK_BYTES = 1024 * 1024

export class FileHashStore {
  private readonly met = new Map<string, FileHashRow>()
  private readonly selectFileHash: ReturnType<Database['prepare']>
  private readonly upsertFileHash: ReturnType<Database['prepare']>
  private objectFormat: 'sha1' | 'sha256' | null = null
  /**
   * Another process held the index past its busy timeout (a tool with
   * `cache.db` open in a transaction): the memo is skipped from then on, so
   * each later write does not wait that timeout out again.
   */
  private locked = false

  constructor(
    private readonly db: Database,
    /** The object format of the repository at a directory; undefined outside one. */
    private readonly formatOf: (dir: string) => 'sha1' | 'sha256' | undefined,
    /** Where the object format is asked when no `repoDir` is given and no file is named. */
    private readonly cacheDir: string,
    /** The local WRITE axis: off, and a miss is hashed but not remembered (a read-only cache). */
    private readonly write: boolean = true,
    /**
     * The directory whose repository answers the object format — the
     * workspace root, in a run: the enumeration asks git there too, and
     * `repoFacts` answers both from one spawn. Absent, the directory of the
     * first file hashed answers.
     */
    private readonly repoDir?: string,
  ) {
    this.selectFileHash = lazyStatement(
      this.db,
      'SELECT mtime_ms, size_bytes, ctime_ms, ino, content_hash FROM file_hashes WHERE path = ?',
    )
    this.upsertFileHash = lazyStatement(
      this.db,
      `
      INSERT INTO file_hashes(path, mtime_ms, size_bytes, ctime_ms, ino, content_hash, seen_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(path) DO UPDATE SET
        mtime_ms     = excluded.mtime_ms,
        size_bytes   = excluded.size_bytes,
        ctime_ms     = excluded.ctime_ms,
        ino          = excluded.ino,
        content_hash = excluded.content_hash,
        seen_at      = excluded.seen_at
    `,
    )
  }

  /**
   * Drop the memo rows last written before `cutoff`: a path that is gone
   * (a deleted generated input, a worktree removed, a CI checkout at a new
   * path) keeps its row forever otherwise, and `cache.db` grows with every
   * path ever hashed. A hit does not refresh `seen_at` (a write per file
   * per run), so a file unchanged for the window loses its row too and is
   * read once more; a dropped row is only a memo miss. Returns the rows dropped.
   */
  pruneOlderThan(cutoff: number): number {
    return this.db.transaction(
      () =>
        this.db.prepare('DELETE FROM file_hashes WHERE seen_at < ?').run(cutoff).changes +
        this.db.prepare('DELETE FROM blob_sizes WHERE seen_at < ?').run(cutoff).changes +
        this.db.prepare('DELETE FROM blob_verdicts WHERE seen_at < ?').run(cutoff).changes,
    )()
  }

  /** Each of `oids` whose size a `rememberBlobSizes` stored: one `IN` query per 900. */
  knownBlobSizes(oids: readonly string[]): Map<string, number> {
    const out = new Map<string, number>()
    // An empty memo (a cold cache) answers nothing: 40,030 lookups there
    // cost a 9,603-task run 57 ms before its first task.
    if (this.db.query('SELECT 1 FROM blob_sizes LIMIT 1').get() === null) return out
    for (let i = 0; i < oids.length; i += 900) {
      const chunk = oids.slice(i, i + 900)
      const rows = this.db
        .query(`SELECT oid, size FROM blob_sizes WHERE oid IN (${chunk.map(() => '?').join(',')})`)
        .all(...chunk) as Array<{ oid: string; size: number }>
      for (const r of rows) out.set(r.oid, r.size)
    }
    return out
  }

  /** Store blob sizes in one transaction; a memo, so a full disk skips it. */
  rememberBlobSizes(sizes: ReadonlyMap<string, number>): void {
    if (!this.write || this.locked || sizes.size === 0) return
    const now = Date.now()
    const insert = this.db.prepare(
      'INSERT OR REPLACE INTO blob_sizes(oid, size, seen_at) VALUES (?, ?, ?)',
    )
    try {
      this.db.transaction(() => {
        for (const [oid, size] of sizes) insert.run(oid, size, now)
      })()
    } catch (err) {
      this.skipped(err)
    }
  }

  /** A memo write that failed: a full disk or a held lock skips it, the answer stands. */
  private skipped(err: unknown): void {
    if (isIndexLocked(err)) this.locked = true
    else if (!isIndexFull(err)) throw err
  }

  /** The paths a stored verdict distrusts, or undefined when none is stored for `digest`. */
  blobVerdict(digest: string): string[] | undefined {
    const row = this.db.query('SELECT paths FROM blob_verdicts WHERE digest = ?').get(digest) as {
      paths: string
    } | null
    return row === null ? undefined : (JSON.parse(row.paths) as string[])
  }

  /** Store a verdict; a memo, so a full disk skips it. */
  rememberBlobVerdict(digest: string, paths: readonly string[]): void {
    if (!this.write || this.locked) return
    try {
      this.db
        .query('INSERT OR REPLACE INTO blob_verdicts(digest, paths, seen_at) VALUES (?, ?, ?)')
        .run(digest, JSON.stringify(paths), Date.now())
    } catch (err) {
      this.skipped(err)
    }
  }

  /**
   * Content-hash a file (as a git blob OID, v20) with an mtime+size
   * fast path. If the `file_hashes` table has a row for `path` whose
   * `(mtime_ms, size_bytes, ctime_ms, ino)` all match the current
   * stat, we reuse the stored content_hash (a memory + SQLite lookup,
   * no disk read). Otherwise we read + hash + upsert. All four fields
   * are load-bearing — see the comment at the comparison.
   *
   * The OID is byte-identical to what `git hash-object` (and the git
   * index) computes for the same content — for a symlink, the index's
   * mode-120000 blob of the link text — so this fallback and the
   * `CacheKeyInput.fileHashes` index-OID fast path agree on any file
   * git stores verbatim. They do NOT agree when a clean filter
   * (`text`/`eol`/`ident`/`filter`/`working-tree-encoding`) is active: the index blob is the filtered
   * form while this hashes the worktree bytes, so `inputs.ts` drops
   * the index OID for those paths and routes them here. The one deliberate
   * exception: a committed own output no input glob names keys by its index
   * OID while its bytes differ (`changedCommittedOutputs`).
   */
  async hashFile(filePath: string, seen?: (ctimeMs: number, dev: number) => void): Promise<string> {
    // lstatSync intentional: a single stat is ~1.6µs (Bun 1.3); the
    // async-stat equivalent adds ~75µs of Promise machinery per call.
    // Promise.all over the batched callers (key derivation) gives no
    // I/O parallelism benefit because the stat is faster than the
    // threadpool dispatch overhead. lstat, not stat, so a symlink is
    // seen as one.
    let st
    try {
      st = lstatSync(filePath)
    } catch {
      // Caller is responsible for skipping files that don't exist;
      // fall through to the content-hash path which will throw with
      // a more useful error.
      return await this.hashFileFromDisk(filePath)
    }
    seen?.(st.ctimeMs, st.dev)
    // A symlink's identity is git's: the blob of its TARGET STRING, its
    // mode-120000 index OID, so a retarget moves it. What it points to
    // folds after it (linked-inputs.ts). No memo: readlink is one syscall,
    // and the row would be keyed on the link's own stat, not its target's.
    if (st.isSymbolicLink()) {
      return fileIdentity(
        '120000',
        this.hashBytes(new TextEncoder().encode(readlinkSync(filePath))),
      )
    }
    // git's mode for a regular file: 100755 when the owner may execute it.
    // The memo below holds the content alone; the mode rides this stat.
    const mode = (st.mode & 0o100) !== 0 ? '100755' : '100644'
    const mtimeMs = Math.floor(st.mtimeMs)
    const size = st.size
    // ctime + ino are what make this memo SAFE, not merely fast. mtime is
    // caller-settable, so (mtime, size) alone hands back the previous run's
    // digest for genuinely different bytes whenever a producer preserves
    // mtime — `tar -x`, `unzip`, `cp -p`, `rsync --times`, any
    // SOURCE_DATE_EPOCH generator — which is a stale cache hit. `utimes`
    // cannot suppress ctime without root, and an atomic write-then-rename
    // changes the inode; git's own index keys on ctime+ino+dev for exactly
    // this reason. Both fields come from the stat we already took.
    const ctimeMs = Math.floor(st.ctimeMs)
    const ino = Number(st.ino)
    const same = (r: FileHashRow | null | undefined): r is FileHashRow =>
      r != null &&
      r.mtime_ms === mtimeMs &&
      r.size_bytes === size &&
      r.ctime_ms === ctimeMs &&
      r.ino === ino
    // A row that matched once is asked of memory next: 1,600 test tasks over
    // 1,600 sources asked SQLite 2.5 million times. The stat still decides.
    const met = this.met.get(filePath)
    if (same(met)) return fileIdentity(mode, met.content_hash)
    const row = this.selectFileHash.get(filePath) as FileHashRow | null
    if (same(row)) {
      this.met.set(filePath, row)
      return fileIdentity(mode, row.content_hash)
    }
    const ch = await this.hashFileFromDisk(filePath)
    // git's racy-clean rule, applied to the memo: a stat taken in the same
    // tick as the file's last change cannot be trusted next time, because a
    // rewrite landing in that tick keeps ctime (and, with mtime restored,
    // every other field) equal and would hand back THIS digest for other
    // bytes — seen once on ubuntu CI, on a docs-only commit. So a file
    // changed within the window is hashed again on its next call rather
    // than memoised; the warm path never meets it (keys are derived long
    // after the files were written).
    if (
      this.write &&
      !this.locked &&
      Date.now() - ctimeMs >= racyWindowMs(st.ctimeMs, FILE_HASH_RACY_MS)
    ) {
      // A memo: on a full disk the digest stands and the row is skipped.
      try {
        this.upsertFileHash.run(filePath, mtimeMs, size, ctimeMs, ino, ch, Date.now())
      } catch (err) {
        this.skipped(err)
      }
    }
    return fileIdentity(mode, ch)
  }

  /**
   * `hashFile` for many paths at once, with ONE memo query. The per-file
   * form costs a SQLite point lookup each; a warm config load keys 1,000
   * closures that way (7.7 ms of `get` in a profile), where one
   * `IN` query over all of them costs well under a millisecond. Same stat
   * fields, same racy-clean rule, same digest. A path that cannot be
   * stat'ed is absent from the result (the caller decides what a missing
   * identity means) rather than thrown, so one vanished preset does not
   * fail the batch for every other config.
   */
  async hashFiles(paths: readonly string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>()
    if (paths.length === 0) return out
    interface Stat {
      /** git's mode for it, as `hashFile` spells the identity. */
      mode: string
      mtimeMs: number
      size: number
      ctimeMs: number
      /** Unfloored, for the racy window: a whole second is a whole-second clock only here. */
      ctimeRaw: number
      ino: number
    }
    const stats = new Map<string, Stat>()
    for (const p of paths) {
      if (stats.has(p) || out.has(p)) continue
      try {
        // lstat, not stat: `hashFile` identifies a symlink as git does —
        // the blob of its TARGET STRING — and this form promises the same
        // digest. Following the link here instead hashed the target's
        // BYTES, so the same path identified differently depending on
        // which entry point the caller used.
        const st = lstatSync(p)
        if (st.isSymbolicLink()) {
          // No memo, for `hashFile`'s reason: the row would be keyed on
          // the link's own stat, not its target's.
          out.set(
            p,
            fileIdentity('120000', this.hashBytes(new TextEncoder().encode(readlinkSync(p)))),
          )
          continue
        }
        stats.set(p, {
          mode: (st.mode & 0o100) !== 0 ? '100755' : '100644',
          mtimeMs: Math.floor(st.mtimeMs),
          size: st.size,
          ctimeMs: Math.floor(st.ctimeMs),
          ctimeRaw: st.ctimeMs,
          ino: Number(st.ino),
        })
      } catch {
        // absent from the result
      }
    }
    const wanted = [...stats.keys()]
    const misses: string[] = []
    // SQLite's bound-variable ceiling is 32,766 (999 on old builds); 500
    // keeps a closure list of any size inside either.
    for (let i = 0; i < wanted.length; i += 500) {
      const chunk = wanted.slice(i, i + 500)
      const rows = this.db
        .query(
          `SELECT path, mtime_ms, size_bytes, ctime_ms, ino, content_hash FROM file_hashes WHERE path IN (${chunk.map(() => '?').join(',')})`,
        )
        .all(...chunk) as Array<{
        path: string
        mtime_ms: number
        size_bytes: number
        ctime_ms: number
        ino: number
        content_hash: string
      }>
      const byPath = new Map(rows.map((r) => [r.path, r]))
      for (const p of chunk) {
        const st = stats.get(p)!
        const row = byPath.get(p)
        if (
          row &&
          row.mtime_ms === st.mtimeMs &&
          row.size_bytes === st.size &&
          row.ctime_ms === st.ctimeMs &&
          row.ino === st.ino
        ) {
          out.set(p, fileIdentity(st.mode, row.content_hash))
        } else misses.push(p)
      }
    }
    if (misses.length === 0) return out
    const digests: (string | undefined)[] = []
    let next = 0
    const lane = async (): Promise<void> => {
      while (next < misses.length) {
        const i = next++
        digests[i] = await this.hashFileFromDisk(misses[i]!).catch(() => undefined)
      }
    }
    await Promise.all(Array.from({ length: Math.min(HASH_WIDTH, misses.length) }, lane))
    const now = Date.now()
    const rows: Array<[string, Stat, string]> = []
    for (let i = 0; i < misses.length; i++) {
      const digest = digests[i]
      if (digest === undefined) continue
      const p = misses[i]!
      const st = stats.get(p)!
      out.set(p, fileIdentity(st.mode, digest))
      // The same racy-clean rule as `hashFile`: a stat taken within the
      // window of the file's last change is not memoised.
      if (
        this.write &&
        !this.locked &&
        now - st.ctimeMs >= racyWindowMs(st.ctimeRaw, FILE_HASH_RACY_MS)
      ) {
        rows.push([p, st, digest])
      }
    }
    // Every digest is in `out` before the memo is written: on a full disk the
    // rows are skipped and the answer stands.
    try {
      this.db.transaction(() => {
        for (const [p, st, digest] of rows) {
          this.upsertFileHash.run(p, st.mtimeMs, st.size, st.ctimeMs, st.ino, digest, now)
        }
      })()
    } catch (err) {
      this.skipped(err)
    }
    return out
  }

  private reading = 0
  private readonly waiting: (() => void)[] = []

  /** `readHash`, at most HASH_WIDTH files at once: a key asks for all of its files together. */
  private async hashFileFromDisk(filePath: string): Promise<string> {
    if (this.reading >= HASH_WIDTH) await new Promise<void>((go) => this.waiting.push(go))
    else this.reading++
    try {
      return await this.readHash(filePath)
    } finally {
      const next = this.waiting.shift()
      if (next === undefined) this.reading--
      else next()
    }
  }

  /**
   * Git blob OID of the file's bytes:
   * `hex(HASH("blob " + byteLength + "\0" + content))`, where HASH is
   * the repo's object format. Same value `git hash-object` prints and
   * the same value the index stores. Computed in-process — no git
   * spawn per file.
   */
  private async readHash(filePath: string): Promise<string> {
    let bytes: Uint8Array
    try {
      const file = Bun.file(filePath)
      // Not `file.size`: 0 when the stat fails, and `bytes()` then answers an
      // empty file, whose digest the memo kept under the file's real stat.
      const size = statSync(filePath).size
      if (size > STREAM_HASH_BYTES) {
        const streamed = await this.hashStream(filePath, size)
        if (streamed !== undefined) return streamed
      }
      bytes = await file.bytes()
    } catch (err) {
      // Left raw, the scheduler added the write hint to an input vx only
      // reads: "a path vx must write is not writable by this user".
      if (!isPermissionError(err)) throw err
      throw new UserError(
        `${filePath} is not readable by this user (${err.code}), and vx reads it to derive a ` +
          'cache key. Make it readable, or, for a task input, take it out of inputs.files.',
      )
    }
    return this.hashBytes(bytes, filePath)
  }

  /** Free buffers of `hashStream`, at most one per file hashed at once. */
  private readonly buffers: Buffer[] = []

  /**
   * `hashBytes` of `file` read a chunk at a time. The blob header names the
   * size before the bytes, so a file that grew or shrank under the read
   * answers undefined, and the caller reads it whole as before.
   */
  private async hashStream(filePath: string, size: number): Promise<string | undefined> {
    const hasher = new Bun.CryptoHasher(this.objectFormat ?? this.detectObjectFormat(filePath))
    hasher.update(`blob ${size}\0`)
    // One buffer reused: a Bun.file stream read ahead ~40 MiB a file.
    const fh = await open(filePath, 'r')
    // Reused across files: one a file was freed only by a later collection.
    const buf = this.buffers.pop() ?? Buffer.allocUnsafe(STREAM_CHUNK_BYTES)
    try {
      let read = 0
      for (;;) {
        const { bytesRead } = await fh.read(buf, 0, buf.length, read)
        if (bytesRead === 0) break
        read += bytesRead
        if (read > size) return undefined
        hasher.update(buf.subarray(0, bytesRead))
      }
      return read === size ? hasher.digest('hex') : undefined
    } finally {
      this.buffers.push(buf)
      await fh.close()
    }
  }

  /**
   * `git hash-object` of `bytes`: the blob OID in the repo's object format —
   * what `hashFile` returns for a file holding them, with no stat and no
   * memo row. `nearPath` says which repo's format applies (the cache dir's
   * when absent).
   */
  hashBytes(bytes: Uint8Array, nearPath?: string): string {
    const hasher = new Bun.CryptoHasher(
      this.objectFormat ?? this.detectObjectFormat(nearPath ?? this.cacheDir),
    )
    hasher.update(`blob ${bytes.byteLength}\0`)
    hasher.update(bytes)
    return hasher.digest('hex')
  }

  /**
   * Repo object format — sha1 unless the repo was created with
   * `--object-format=sha256`. Asked once per store, and only when at least
   * one file misses the mtime+size memo; `repoFacts` shares the spawn with
   * the input enumeration. Outside a repo (unit fixtures), or with no git,
   * sha1, which is still a deterministic blob-OID domain.
   */
  private detectObjectFormat(nearPath: string): 'sha1' | 'sha256' {
    const detected = this.formatOf(this.repoDir ?? path.dirname(nearPath)) ?? 'sha1'
    this.objectFormat = detected
    return detected
  }
}

/**
 * A file's identity as the key folds it: its blob OID, prefixed by its git
 * mode unless that is a plain file's (100644). A blob OID holds no mode, so
 * a `chmod +x` or a symlink swapped for a file of its target's bytes kept
 * the key while `git status` and `--affected` saw the change, and the task
 * replayed the old output. The plain mode stays unprefixed, so
 * only executables and symlinks moved key. `hashFile` spells it the same
 * way from a stat.
 */
export function fileIdentity(mode: string, oid: string): string {
  return mode === '100644' ? oid : `${mode}:${oid}`
}
