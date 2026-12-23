import { closeSync, openSync, readSync } from 'node:fs'
import { onSmbShare } from '../util/index.js'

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

/** What each output held as a save under `key` packed it, until the stamp takes it. */
const packed = new Map<string, { key: string; digest: string }>()

export function notePacked(abs: string, key: string, digest: string): void {
  packed.set(abs, { key, digest })
}

/** The digest the file at `abs` was packed with under `key`, once. */
export function takePacked(abs: string, key: string): string | undefined {
  const found = packed.get(abs)
  if (found?.key !== key) return undefined
  packed.delete(abs)
  return found.digest
}
