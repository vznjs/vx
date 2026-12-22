// The Trees a server's output directories name: read once, measured before
// anything of them is written.

import { statfs } from 'node:fs/promises'
import path from 'node:path'
import { decodeTreeWithBytes } from './merkle.js'
import type { Digest, Directory, ReapiClient } from './wire.js'

/** A Tree read, its children by digest, and what it writes. */
export interface ReadTree extends TreeShape {
  readonly root: Directory
  readonly byDigest: ReadonlyMap<string, Directory>
  /** Each child's bytes as the worker sent them, by their digest. */
  readonly bytesOf: ReadonlyMap<string, Uint8Array>
}

/** Encoded bytes of the Trees one client keeps read: an install's lists every file it wrote. */
const KEPT_TREE_BYTES = 64 * 1024 * 1024

interface KeptTrees {
  readonly byHash: Map<string, { bytes: number; tree: Promise<ReadTree | 'rootless' | null> }>
  bytes: number
}
const kept = new WeakMap<ReapiClient, KeptTrees>()

/**
 * The Tree an `OutputDirectory` names: null when the CAS lacks it,
 * `rootless` when its blob holds no root. Read and decoded once for every
 * task that asks (a client lives for one run): each dependant of one install
 * read and hashed the listing of its whole node_modules, 60 builds over
 * 60,000 files 53 s of CPU.
 *
 * The digest is that of an encoded **`Tree` proto** (root Directory + every
 * descendant), NOT of a Directory to be walked with the `GetTree` RPC, which
 * would either error or, worse, traverse something else.
 */
export function readTree(
  client: ReapiClient,
  digest: Digest,
): Promise<ReadTree | 'rootless' | null> {
  let trees = kept.get(client)
  if (trees === undefined) kept.set(client, (trees = { byHash: new Map(), bytes: 0 }))
  const { byHash } = trees
  const had = byHash.get(digest.hash)
  if (had !== undefined) return had.tree
  const drop = (hash: string): void => {
    const entry = byHash.get(hash)
    if (entry === undefined) return
    byHash.delete(hash)
    trees.bytes -= entry.bytes
  }
  const bytes = Number(digest.size_bytes)
  const tree = client.readBlob(digest).then((blob) => (blob === null ? null : decoded(blob)))
  byHash.set(digest.hash, { bytes, tree })
  trees.bytes += bytes
  for (const oldest of byHash.keys()) {
    if (trees.bytes <= KEPT_TREE_BYTES) break
    drop(oldest)
  }
  // A failed read is its asker's; the next one reads again.
  tree.then(
    (t) => t === null && drop(digest.hash),
    () => drop(digest.hash),
  )
  return tree
}

function decoded(blob: Uint8Array): ReadTree | 'rootless' {
  const tree = decodeTreeWithBytes(blob)
  if (tree.root === undefined) return 'rootless'
  // Children are addressed by the digest of the bytes the WORKER encoded.
  // Re-encoding our parse reproduces it only when both encoders agree byte for
  // byte: it resolved 4 of 649 directories of a real one.
  const byDigest = new Map<string, Directory>()
  const bytesOf = new Map<string, Uint8Array>()
  tree.children.forEach((child, i) => {
    byDigest.set(tree.childDigests[i]!, child)
    bytesOf.set(tree.childDigests[i]!, tree.childBytes[i]!)
  })
  return { root: tree.root, byDigest, bytesOf, ...treeShape(tree.root, byDigest) }
}

/** What a Tree writes: its paths, and the bytes of its longest one. */
interface TreeShape {
  entries: number
  longest: number
  /** A name some directory of the Tree holds more than once. */
  twice?: string
}

/** Bytes a path may hold, its terminating NUL included (limits.h). */
export const PATH_MAX = process.platform === 'darwin' ? 1024 : 4096

/**
 * The paths `root` expands to on disk, itself included, and the bytes of
 * the longest below it. A Tree may name one subtree under many names, so 41
 * directories can expand to 2^41 paths, and the walk wrote until the disk
 * gave out: counted once per distinct directory, a Tree that expands past
 * what the file system has free is refused unwritten. Walked without
 * recursion: a Tree 100 000 directories deep overflowed the stack.
 */
function treeShape(root: Directory, byDigest: ReadonlyMap<string, Directory>): TreeShape {
  const shapes = new Map<string, TreeShape>()
  const shapeOf = (dir: Directory): TreeShape => {
    // REAPI holds a Directory's names unique: two entries of one name were
    // written at once, and the file could end up the bytes of neither.
    const names = new Set<string>()
    let twice: string | undefined
    for (const n of [...dir.files, ...dir.directories, ...dir.symlinks]) {
      if (names.has(n.name)) twice ??= n.name
      names.add(n.name)
    }
    let entries = 1 + dir.files.length + dir.symlinks.length
    let longest = 0
    for (const f of [...dir.files, ...dir.symlinks]) {
      longest = Math.max(longest, 1 + Buffer.byteLength(f.name))
    }
    for (const d of dir.directories) {
      const below = shapes.get(d.digest.hash)
      if (below === undefined) continue
      entries += below.entries
      longest = Math.max(longest, 1 + Buffer.byteLength(d.name) + below.longest)
      twice ??= below.twice
    }
    return { entries, longest, ...(twice === undefined ? {} : { twice }) }
  }
  // Each directory after its children: a child under many names is shaped once.
  const stack: Array<{ dir: Directory; hash: string; open: boolean }> = [
    { dir: root, hash: '', open: false },
  ]
  for (;;) {
    const top = stack.at(-1)!
    if (top.hash !== '' && shapes.has(top.hash)) {
      stack.pop()
      continue
    }
    if (!top.open) {
      top.open = true
      for (const d of top.dir.directories) {
        const node = byDigest.get(d.digest.hash)
        if (node !== undefined && !shapes.has(d.digest.hash)) {
          stack.push({ dir: node, hash: d.digest.hash, open: false })
        }
      }
      continue
    }
    stack.pop()
    const shape = shapeOf(top.dir)
    if (top.hash === '') return shape
    shapes.set(top.hash, shape)
  }
}

/**
 * The files `dir`'s file system can still create: its free inodes, or its
 * free blocks where it keeps no inode count (btrfs reports 0 of 0). Asked of
 * the nearest ancestor that exists; unbounded when none answers.
 */
export async function freeEntries(dir: string): Promise<number> {
  for (let at = dir; ; at = path.dirname(at)) {
    // quiet: a path not there yet: its parent answers
    const fs = await statfs(at).catch(() => null)
    if (fs !== null) return fs.files > 0 ? fs.ffree : fs.bavail
    if (path.dirname(at) === at) return Infinity
  }
}
