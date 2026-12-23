import { closeSync, openSync, readSync, type Stats } from 'node:fs'
import path from 'node:path'
import { lstatOrAbsent, onSmbShare } from '../util/index.js'

const shares = new Map<string, boolean>()

/**
 * Whether file times under `root` may move with nobody writing. Linux's SMB
 * client keeps a file open for a second after its last writer (`closetimeo`)
 * and shows this machine's time until then, the server's after: mtime and
 * ctime move once, by up to 1.5 s, over the same inode, size and bytes. Read as
 * an edit, one build in four was not saved there. Asked of the disk once a root.
 */
export function timesMayMove(root: string): boolean {
  let known = shares.get(root)
  if (known === undefined) shares.set(root, (known = onSmbShare(root)))
  return known
}

/** The most a share moves a file's times by itself: `closetimeo`, and the write before it. */
const SETTLE_MS = 2_000

/**
 * Whether the file at `abs`, last written at `was` and dated `now`, may only
 * have settled (`timesMayMove`): its bytes say. Saved a moment before the run,
 * a source moved once its task ran, and the build was not saved. Unmoved, it
 * may still be dated past the command's start: by the server's clock.
 */
export const maySettle = (abs: string, was: number | undefined, now: number): boolean =>
  was !== undefined && now >= was && now - was <= SETTLE_MS && timesMayMove(path.dirname(abs))

/** A digest of bytes read in pieces, told apart by content where times tell nothing. */
export function bytesDigest(): { add(chunk: Uint8Array): void; done(): string } {
  const h = new Bun.CryptoHasher('blake2b256')
  return { add: (chunk) => void h.update(chunk), done: () => h.digest('hex') }
}

const PIECE = 1 << 20

/** `bytesDigest` of the file at `abs`; undefined when it cannot be read. */
export function fileDigest(abs: string): string | undefined {
  const digest = bytesDigest()
  try {
    const fd = openSync(abs, 'r')
    try {
      const piece = Buffer.allocUnsafe(PIECE)
      for (let n: number; (n = readSync(fd, piece, 0, PIECE, null)) > 0;)
        digest.add(piece.subarray(0, n))
    } finally {
      closeSync(fd)
    }
  } catch {
    return undefined
  }
  return digest.done()
}

/** `fileDigest` that lets other work run while the disk answers. */
export async function readDigest(abs: string): Promise<string | undefined> {
  const digest = bytesDigest()
  try {
    for await (const chunk of Bun.file(abs).stream()) digest.add(chunk)
  } catch {
    return undefined
  }
  return digest.done()
}

const sameStat = (a: Stats, b: Stats | undefined): boolean =>
  b !== undefined &&
  a.ino === b.ino &&
  a.size === b.size &&
  a.mtimeMs === b.mtimeMs &&
  a.ctimeMs === b.ctimeMs

/** A file on a share as it was found: its stats and the bytes they held. */
export interface SeenBytes {
  st: Stats
  digest: string
}

/**
 * The file at `abs` as it is now, for a stamp; undefined when it moved while
 * it was read. `near`: whether its times are those its task or its restore
 * left. A save under `key` read its bytes already: they are read again only
 * where its times moved since.
 */
export async function seeBytes(
  abs: string,
  key: string,
  near: (st: Stats) => boolean,
): Promise<SeenBytes | undefined> {
  const saved = takePacked(abs, key)
  const st = lstatOrAbsent(abs)
  if (st?.isFile() !== true) return undefined
  const held = near(st)
  if (saved !== undefined && held) return { st, digest: saved }
  if (saved === undefined && !held) return undefined
  const digest = await readDigest(abs)
  if (digest === undefined || (saved !== undefined && saved !== digest)) return undefined
  return sameStat(st, lstatOrAbsent(abs)) ? { st, digest } : undefined
}

/** Files read at once: a file is seen before its share moves its times, a second after its writer. */
const SEEN_AT_ONCE = 16

/** `seeBytes` of each file, with what `near` judges it by; one that moved is left out. */
export async function seeAll<T>(
  files: readonly (readonly [abs: string, was: T])[],
  key: string,
  near: (st: Stats, was: T) => boolean,
): Promise<ReadonlyMap<string, SeenBytes>> {
  const seen = new Map<string, SeenBytes>()
  const left = files.values()
  const next = async (): Promise<void> => {
    for (const [abs, was] of left) {
      const found = await seeBytes(abs, key, (st) => near(st, was))
      if (found !== undefined) seen.set(abs, found)
    }
  }
  await Promise.all(Array.from({ length: SEEN_AT_ONCE }, next))
  return seen
}

/** What each output held as a save under `key` packed it, until the stamp takes it. */
const packed = new Map<string, { key: string; digest: string }>()

export function notePacked(abs: string, key: string, digest: string): void {
  packed.set(abs, { key, digest })
}

/** The digest the file at `abs` was packed with under `key`, once. */
function takePacked(abs: string, key: string): string | undefined {
  const found = packed.get(abs)
  if (found?.key !== key) return undefined
  packed.delete(abs)
  return found.digest
}
