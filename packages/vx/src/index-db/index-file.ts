// Where an index lives: `cache.db` in a workspace's cache directory,
// `store.db` in a store, both in WAL mode. WAL keeps a part of its state in
// memory that only processes of one machine share, so a directory another
// machine may have open (a network disk, a folder shared into a dev container's
// machine) holds a file of its own there, without WAL. The host of a shared
// folder sees a local disk and keeps the WAL file: two files, never one opened
// both ways, which destroyed it.

import { constants, Database } from 'bun:sqlite'
import path from 'node:path'
import { onNetworkFs, onSmbShare } from '../util/index.js'

export type IndexKind = 'cache' | 'store'

const NAMES = {
  cache: { local: 'cache.db', shared: 'cache.shared.db' },
  store: { local: 'store.db', shared: 'store.shared.db' },
} as const

/** The index file of `dir`, for this machine. */
export function indexFileIn(dir: string, kind: IndexKind): string {
  return path.join(dir, NAMES[kind][onNetworkFs(dir) ? 'shared' : 'local'])
}

/** Whether `file` is one other machines may open: no WAL. */
export function isSharedIndex(file: string): boolean {
  return file.endsWith('.shared.db')
}

/** `kind`'s file under both names, and what SQLite keeps beside each. */
export function indexNames(kind: IndexKind): string[] {
  return Object.values(NAMES[kind]).flatMap((n) => [n, ...INDEX_SIDES.map((s) => n + s)])
}

/** What SQLite keeps beside a database file. */
export const INDEX_SIDES = ['-wal', '-shm', '-journal'] as const

/**
 * The name SQLite opens an index file by: on an SMB share, `soleName`, so two
 * runs there take turns.
 */
export function sqliteName(file: string): string {
  return isSharedIndex(file) ? soleName(file) : file
}

/**
 * The name to open `file` by where the connection writes it or locks it alone.
 * Linux's SMB client turns SQLite's byte-range locks into the server's, which
 * stop SQLite's own second lock on the file: each such open was "database is
 * locked". `unix-excl` takes one lock for the whole connection.
 */
export function soleName(file: string): string {
  if (!onSmbShare(path.dirname(file))) return file
  return `file:${encodeURI(file).replace(/[?#]/g, encodeURIComponent)}?vfs=unix-excl`
}

const { SQLITE_OPEN_READWRITE, SQLITE_OPEN_CREATE, SQLITE_OPEN_URI } = constants

/** SQLite's own stat (`SQLITE_FCNTL_HAS_MOVED`), which bun:sqlite does not name. */
const HAS_MOVED = 20

/** Whether the file `db` holds open as `schema` is no longer the one at its name. */
export function hasMoved(db: Database, schema: 'main' | 'store'): boolean {
  const moved = new Int32Array(2)
  db.fileControl(schema, HAS_MOVED, moved)
  return moved[0] !== 0
}

/** Opens a `sqliteName` or `soleName`, made where `create` says so; an `ATTACH` on it takes one too. */
export function openNamed(name: string, create: boolean): Database {
  const flags = SQLITE_OPEN_READWRITE | SQLITE_OPEN_URI
  return new Database(name, create ? flags | SQLITE_OPEN_CREATE : flags)
}
