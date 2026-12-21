// The Merkle input root: vx's flat list of workspace-relative input paths
// becomes REAPI's nested `Directory` tree, and every node is a CAS blob.
//
// Why the file digests are recomputed rather than reused: vx's `InputFile`
// carries a GIT BLOB OID (sha1 over `blob <len>\0` + content), which is a
// different function over different bytes than REAPI's sha256-of-content. The
// key's digest cannot transfer, so the plugin hashes the worktree bytes itself,
// from the bytes it reads for the upload anyway. A memo keyed by (path, size,
// mtime) saved only that hash and served a stale digest for a same-size rewrite
// within the mtime's resolution. A big input is hashed as it streams past and
// held by path: the upload reads it again and checks the bytes still carry the
// digest (`wire.ts`, `FileBlob`).

import { createHash, type Hash } from 'node:crypto'
import { lstat, open, readlink } from 'node:fs/promises'
import path from 'node:path'
import type { Digest, Directory, DirectoryNode, FileBlob, FileNode, SymlinkNode } from './wire.js'

// A default decoder strips a leading U+FEFF, which is part of a name.
const PATH_UTF8 = new TextDecoder('utf-8', { ignoreBOM: true })

export interface Blob {
  digest: Digest
  data: Uint8Array
}

/** Inputs past this are hashed in `STREAM_CHUNK_BYTES` reads and held by path, not bytes. */
const HOLD_MAX_BYTES = 1024 * 1024
const STREAM_CHUNK_BYTES = 1024 * 1024

interface InputTree {
  /** Digest of the root `Directory` — goes in `Action.input_root_digest`. */
  root: Digest
  /** Every blob the server needs: file contents (a big one by path) plus the Directory nodes. */
  blobs: (Blob | FileBlob)[]
  /** File count, for logging/metrics. */
  fileCount: number
  /**
   * Paths where a grafted subtree SHADOWED declared input files read from
   * disk under the same name. The graft wins (it is the upstream's
   * authoritative output; the disk copy at best a stale materialisation) —
   * but those files are absent from the tree, so the caller should surface
   * these. Another upstream's output under a graft is merged in instead.
   */
  shadowed: string[]
  /**
   * Paths whose bytes as read no longer carry the digest `expected` gave
   * them: the key describes one state of the tree and this is another.
   */
  moved: string[]
}

/** `git hash-object` of `bytes` in the object format `oid` is written in. */
function carriesOid(bytes: Uint8Array, oid: string): boolean {
  // A key digest may carry a mode (`100755:<oid>`); the bytes answer for the oid.
  const bare = oid.slice(oid.lastIndexOf(':') + 1)
  const hash = createHash(bare.length === 64 ? 'sha256' : 'sha1')
  return hash.update(`blob ${bytes.byteLength}\0`).update(bytes).digest('hex') === bare
}

/** The hasher `carriesOid` would use for `oid`, fed the header for `size` bytes. */
function oidHasher(oid: string, size: number): { hash: Hash; bare: string } {
  const bare = oid.slice(oid.lastIndexOf(':') + 1)
  const hash = createHash(bare.length === 64 ? 'sha256' : 'sha1').update(`blob ${size}\0`)
  return { hash, bare }
}

/**
 * `abs`'s sha256 and whether it carries `oid`, read a chunk at a time; null
 * when it is not `size` bytes long now (it moved under the read).
 */
async function streamDigest(
  abs: string,
  size: number,
  oid: string | undefined,
): Promise<{ digest: Digest; carries: boolean } | null> {
  const sha = createHash('sha256')
  const git = oid === undefined ? undefined : oidHasher(oid, size)
  const buf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES)
  const fh = await open(abs, 'r')
  try {
    let at = 0
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, at)
      if (bytesRead === 0) break
      at += bytesRead
      if (at > size) return null
      const piece = buf.subarray(0, bytesRead)
      sha.update(piece)
      git?.hash.update(piece)
    }
    if (at !== size) return null
    return {
      digest: { hash: sha.digest('hex'), size_bytes: size },
      carries: git === undefined || git.hash.digest('hex') === git.bare,
    }
  } finally {
    await fh.close()
  }
}

export function sha256(data: Uint8Array): Digest {
  return { hash: createHash('sha256').update(data).digest('hex'), size_bytes: data.length }
}

interface DirNode {
  files: Map<string, FileNode>
  dirs: Map<string, DirNode>
  symlinks: Map<string, SymlinkNode>
  /** Pre-digested subtrees grafted by reference — no bytes on this machine. */
  rawDirs: Map<string, Digest>
}

const emptyDir = (): DirNode => ({
  files: new Map(),
  dirs: new Map(),
  symlinks: new Map(),
  rawDirs: new Map(),
})

/** A file grafted into the tree by DIGEST — its bytes are already in the CAS. */
export interface FileGraft {
  /** Workspace-relative POSIX path. */
  path: string
  digest: Digest
  isExecutable: boolean
}

/** A whole directory grafted from a decoded REAPI `Tree`. */
export interface TreeGraft {
  /** Workspace-relative POSIX path the subtree lands at. */
  path: string
  root: Directory
  children: Directory[]
  /**
   * Each child's digest over the bytes the worker SENT (`decodeTreeWithBytes`),
   * parallel to `children`: the only key a parent's `DirectoryNode` digest
   * is sure to match.
   */
  childDigests?: readonly string[]
}

/**
 * Re-canonicalise a Tree's directory graph bottom-up under OUR encoder.
 * The Tree's internal `DirectoryNode.digest` values were computed by the
 * WORKER's encoder; if its byte layout differs from ours in any way, reusing
 * them while re-encoding parents would produce parents that reference child
 * digests no blob matches. Rebuilding every digest from the leaves up makes
 * the graph self-consistent regardless of who produced it — file digests are
 * untouched (content-addressed, already in the CAS).
 */
/** Each upstream Tree's canonical form, by its decoded root: every dependant grafts the same one. */
const canonicalTrees = new WeakMap<Directory, CanonicalTree>()

interface CanonicalTree {
  root: Digest
  blobs: Blob[]
  /** Its directories by canonical digest. */
  known: Map<string, Directory>
}

function canonicaliseTree(graft: TreeGraft): CanonicalTree {
  const had = canonicalTrees.get(graft.root)
  if (had !== undefined) return had
  const known = new Map<string, Directory>()
  // Keyed by the worker's own bytes first: a child re-encoded by US matches its
  // parent's reference only when both encoders agree byte for byte, and one
  // that does not (a field order, a `node_properties` our decoder drops) stayed
  // unresolved, leaving the parent pointing at a Directory no blob here
  // matches.
  const byOldDigest = new Map<string, Directory>()
  graft.children.forEach((child, i) => {
    byOldDigest.set(sha256(encodeDirectory(child)).hash, child)
    const sent = graft.childDigests?.[i]
    if (sent !== undefined) byOldDigest.set(sent, child)
  })
  const blobs: Blob[] = []
  // Once per old digest: a subtree the Tree names under many names was
  // rebuilt per name, 2^depth times.
  const rebuilt = new Map<string, Digest>()
  const rebuild = (dir: Directory): Digest => {
    const directories: DirectoryNode[] = dir.directories.map((d) => {
      const child = byOldDigest.get(d.digest.hash)
      // A child we cannot resolve keeps its original digest — the blob may
      // exist server-side under the worker's encoding even if we cannot
      // re-derive it. Better a possibly-dangling reference than a wrong one.
      if (child === undefined) return d
      let digest = rebuilt.get(d.digest.hash)
      if (digest === undefined) {
        digest = rebuild(child)
        rebuilt.set(d.digest.hash, digest)
      }
      return { name: d.name, digest }
    })
    const canonical: Directory = { files: dir.files, directories, symlinks: dir.symlinks }
    const data = encodeDirectory(canonical)
    const digest = sha256(data)
    blobs.push({ digest, data })
    known.set(digest.hash, canonical)
    return digest
  }
  const canonical = { root: rebuild(graft.root), blobs, known }
  canonicalTrees.set(graft.root, canonical)
  return canonical
}

/** File-system reads `buildInputTree` keeps in flight. */
const READ_CONCURRENCY = 32

/** `f` over `items`, at most `limit` at once, results in input order; the first failure stops it. */
export async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  f: (item: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = []
  let next = 0
  let failed = false
  const worker = async (): Promise<void> => {
    while (!failed && next < items.length) {
      const i = next++
      out[i] = await f(items[i]!).catch((err: unknown) => {
        failed = true
        throw err
      })
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return out
}

/**
 * Build the input root from workspace-relative paths. `executableFor` decides
 * the executable bit, which REAPI carries per file and which a build that
 * runs a checked-in script depends on.
 */
export async function buildInputTree(args: {
  workspaceRoot: string
  paths: readonly string[]
  readFile?: (abs: string) => Promise<Uint8Array>
  /**
   * Directories that must EXIST in the tree even when nothing puts a file
   * inside them. REAPI requires an action's `working_directory` to exist in
   * the input root; a task with no file inputs (runtime-only keys, or a pure
   * generator) otherwise ships an empty tree and dies on the worker with an
   * ENOENT that reads exactly like a missing shell.
   */
  ensureDirs?: readonly string[]
  /** Files referenced by digest — upstream outputs already in the CAS. */
  fileGrafts?: readonly FileGraft[]
  /** An upstream record's symlinks, by workspace-relative path. */
  symlinkGrafts?: readonly { path: string; target: string }[]
  /** Directories grafted from upstream output Trees, re-canonicalised. */
  treeGrafts?: readonly TreeGraft[]
  /**
   * The git blob OID the cache key folded for a path (for a symlink, of its
   * target). A file read with other bytes is reported in `moved`.
   */
  expected?: ReadonlyMap<string, string>
}): Promise<InputTree> {
  const read =
    args.readFile ?? (async (abs: string) => new Uint8Array(await Bun.file(abs).arrayBuffer()))
  const root = emptyDir()
  const blobs: (Blob | FileBlob)[] = []
  const seen = new Set<string>()
  const moved: string[] = []
  let fileCount = 0
  // A graft's directories by canonical digest, and the nodes opened from
  // them: another upstream's output under a Tree graft is inserted into it,
  // never dropped by it (prisma's client under install's node_modules).
  const known: ReadonlyMap<string, Directory>[] = []
  const fromGraft = new WeakSet<DirNode>()
  const opened = (raw: Digest, at: string): Directory => {
    const dir = known.find((k) => k.has(raw.hash))?.get(raw.hash)
    if (dir === undefined) {
      throw new Error(
        `vx-reapi: cannot add an upstream output under ${at}: the upstream Tree that holds it does not list it`,
      )
    }
    return dir
  }
  const descend = (node: DirNode, seg: string, at: string): DirNode => {
    let next = node.dirs.get(seg)
    if (next !== undefined) return next
    const raw = node.rawDirs.get(seg)
    if (raw === undefined) {
      next = emptyDir()
    } else {
      const dir = opened(raw, at)
      next = {
        files: new Map(dir.files.map((f) => [f.name, f])),
        dirs: new Map(),
        symlinks: new Map(dir.symlinks.map((s) => [s.name, s])),
        rawDirs: new Map(dir.directories.map((d) => [d.name, d.digest])),
      }
      fromGraft.add(next)
      node.rawDirs.delete(seg)
    }
    node.dirs.set(seg, next)
    return next
  }
  const insertAt = (rel: string): { node: DirNode; leaf: string } => {
    const parts = rel.split('/')
    let node = root
    for (let i = 0; i < parts.length - 1; i++) {
      node = descend(node, parts[i]!, parts.slice(0, i + 1).join('/'))
    }
    return { node, leaf: parts[parts.length - 1]! }
  }
  /** A graft's directory laid over `target`, merging where both hold a directory. */
  const overlay = (target: DirNode, raw: Digest, at: string): void => {
    const dir = opened(raw, at)
    for (const f of dir.files) target.files.set(f.name, f)
    for (const s of dir.symlinks) target.symlinks.set(s.name, s)
    for (const d of dir.directories) {
      if (target.dirs.has(d.name) || target.rawDirs.has(d.name)) {
        overlay(descend(target, d.name, `${at}/${d.name}`), d.digest, `${at}/${d.name}`)
      } else {
        target.rawDirs.set(d.name, d.digest)
      }
    }
  }

  // Insertion order is NOT what makes the tree deterministic —
  // `encodeDirectory` sorts every node's names at encode time, and it has to,
  // because grafts are inserted after this loop and no ordering here could
  // reach them. Sorted anyway so a warning naming several paths reads the same
  // run to run. Read READ_CONCURRENCY at once, inserted in sorted order below:
  // one at a time, 2 000 small inputs cost 304 ms of file-system round trips.
  // Deduped: an upstream's output on disk that is also a declared input is
  // named twice, and was read and counted twice.
  const sorted = [...new Set(args.paths)].sort()
  const reads = await mapBounded(sorted, READ_CONCURRENCY, async (rel) => {
    const abs = path.join(args.workspaceRoot, rel)
    // lstat, not stat: a symlinked input must be REPRESENTED as a symlink.
    // Following it would upload the target's bytes under the link's path —
    // a tree that lies about its own shape, and a worker that materialises a
    // copy where the task expects a link.
    let st: Awaited<ReturnType<typeof lstat>>
    try {
      st = await lstat(abs)
    } catch (err) {
      // Gone since the key saw it: the key describes a file this tree lacks.
      if (args.expected?.has(rel) === true && (err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { kind: 'gone' as const }
      }
      throw err
    }
    if (st.isSymbolicLink()) return { kind: 'link' as const, target: await readlink(abs) }
    if (st.isDirectory()) return { kind: 'dir' as const }
    if (!st.isFile()) return { kind: 'other' as const }
    if (args.readFile === undefined && st.size > HOLD_MAX_BYTES) {
      const streamed = await streamDigest(abs, st.size, args.expected?.get(rel))
      if (streamed !== null) return { kind: 'big' as const, abs, ...streamed, mode: st.mode }
    }
    return { kind: 'file' as const, data: await read(abs), mode: st.mode }
  })
  // A declared input is placed before the Tree grafts, which replace one
  // under them (`shadowed`); an upstream's output read from disk after
  // them, as it is that upstream's own and lands beside theirs.
  const later: (() => void)[] = []
  const emptyDirs: string[] = []
  for (const [i, rel] of sorted.entries()) {
    const got = reads[i]!
    if (got.kind === 'gone') {
      moved.push(rel)
      continue
    }
    const deferred = args.expected !== undefined && !args.expected.has(rel)
    if (got.kind === 'link') {
      const target = got.target
      const want = args.expected?.get(rel)
      if (want !== undefined && !carriesOid(new TextEncoder().encode(target), want)) moved.push(rel)
      const place = (): void => {
        const { node, leaf } = insertAt(rel)
        node.symlinks.set(leaf, { name: leaf, target })
      }
      if (deferred) later.push(place)
      else place()
      continue
    }
    if (got.kind === 'dir' || got.kind === 'other') {
      // A keyed file that is now a directory (or a socket) is absent too.
      if (args.expected?.has(rel) === true) moved.push(rel)
      // An upstream's empty folder: a hit restores it here, so the worker has it.
      else if (got.kind === 'dir') emptyDirs.push(rel)
      continue
    }
    // The owner-execute bit is what REAPI models; group/other add nothing a
    // worker can act on.
    const isExecutable = (got.mode & 0o100) !== 0
    // The key folds that bit too (`100755:<oid>`): a chmod since it was
    // taken ships a tree the key does not describe.
    const want = args.expected?.get(rel)
    const modeMoved = want !== undefined && want.startsWith('100755:') !== isExecutable
    let digest: Digest
    if (got.kind === 'big') {
      if (!got.carries || modeMoved) moved.push(rel)
      digest = got.digest
      if (!seen.has(digest.hash)) {
        seen.add(digest.hash)
        blobs.push({ digest, file: got.abs })
      }
    } else {
      const data = got.data
      if (modeMoved || (want !== undefined && !carriesOid(data, want))) moved.push(rel)
      // Hashed from the bytes just read, never memoised by (path, size, mtime): a
      // same-size rewrite within the mtime's resolution kept the old digest while
      // `expected` checked the new bytes, and the worker ran the old blob under a
      // key naming the new one.
      digest = sha256(data)
      if (!seen.has(digest.hash)) {
        seen.add(digest.hash)
        blobs.push({ digest, data })
      }
    }
    const place = (): void => {
      const { node, leaf } = insertAt(rel)
      node.files.set(leaf, { name: leaf, digest, is_executable: isExecutable })
    }
    if (deferred) later.push(place)
    else place()
    fileCount++
  }

  // Ancestors first, so a nested graft finds the one above it to merge into.
  const shadowed: string[] = []
  const treeGrafts = [...(args.treeGrafts ?? [])].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  )
  for (const graft of treeGrafts) {
    const { node, leaf } = insertAt(graft.path)
    const canonical = canonicaliseTree(graft)
    known.push(canonical.known)
    for (const b of canonical.blobs) {
      if (!seen.has(b.digest.hash)) {
        seen.add(b.digest.hash)
        blobs.push(b)
      }
    }
    const there = node.dirs.get(leaf)
    if (node.rawDirs.has(leaf) || (there !== undefined && fromGraft.has(there))) {
      overlay(descend(node, leaf, graft.path), canonical.root, graft.path)
      continue
    }
    // The graft wins over declared inputs read from disk: it is the
    // upstream's authoritative output, the disk copy at best a stale
    // materialisation of it.
    if (there !== undefined) {
      shadowed.push(graft.path)
      node.dirs.delete(leaf)
    }
    node.rawDirs.set(leaf, canonical.root)
  }
  for (const place of later) place()
  for (const graft of args.fileGrafts ?? []) {
    const { node, leaf } = insertAt(graft.path)
    node.files.set(leaf, { name: leaf, digest: graft.digest, is_executable: graft.isExecutable })
    fileCount++
  }
  for (const graft of args.symlinkGrafts ?? []) {
    const { node, leaf } = insertAt(graft.path)
    node.symlinks.set(leaf, { name: leaf, target: graft.target })
  }
  for (const dir of [...(args.ensureDirs ?? []), ...emptyDirs]) {
    if (dir === '') continue
    const parts = dir.split('/')
    let node = root
    for (let i = 0; i < parts.length; i++) {
      node = descend(node, parts[i]!, parts.slice(0, i + 1).join('/'))
    }
  }

  const rootDigest = serialise(root, blobs, seen)
  return { root: rootDigest, blobs, fileCount, shadowed, moved }
}

/**
 * REAPI's sort: names by UTF-8 bytes, which servers compare (Go's string
 * order). JS's default sort is by UTF-16 units, which puts an astral name
 * (an emoji) before one in U+E000-U+FFFF; a server refused the Directory,
 * and another client hashed the same tree to another digest.
 */
function byUtf8(a: string, b: string): number {
  const n = Math.min(a.length, b.length)
  for (let i = 0; i < n; i++) {
    let x = a.charCodeAt(i)
    let y = b.charCodeAt(i)
    if (x === y) continue
    // Surrogates (D800-DFFF) are code points past FFFF: move them after E000-FFFF.
    if (x >= 0xd800 && y >= 0xd800) {
      x += x >= 0xe000 ? -0x800 : 0x2000
      y += y >= 0xe000 ? -0x800 : 0x2000
    }
    return x - y
  }
  return a.length - b.length
}

/** `xs` sorted by `byUtf8`; the default sort when no unit can differ. */
function utf8Sorted(xs: string[]): string[] {
  return xs.some((x) => /[\ud800-\uffff]/.test(x)) ? xs.sort(byUtf8) : xs.sort()
}

/**
 * Depth-first, children before parents: a Directory's digest covers its
 * children's digests, so they must be finalised first. REAPI requires `files`
 * and `directories` sorted by name — a server may reject an unsorted
 * Directory, and two orderings of the same tree would otherwise produce two
 * different action digests for identical inputs.
 */
function serialise(node: DirNode, blobs: (Blob | FileBlob)[], seen: Set<string>): Digest {
  const directories: DirectoryNode[] = []
  const dirNames = utf8Sorted([...new Set([...node.dirs.keys(), ...node.rawDirs.keys()])])
  for (const name of dirNames) {
    // A name is in one map or the other, never both (`buildInputTree`).
    const sub = node.dirs.get(name)
    directories.push({
      name,
      digest: sub === undefined ? node.rawDirs.get(name)! : serialise(sub, blobs, seen),
    })
  }
  const files = utf8Sorted([...node.files.keys()]).map((n) => node.files.get(n)!)
  const symlinks = utf8Sorted([...node.symlinks.keys()]).map((n) => node.symlinks.get(n)!)
  const dir: Directory = { files, directories, symlinks }
  const data = encodeDirectory(dir)
  const digest = sha256(data)
  if (!seen.has(digest.hash)) {
    seen.add(digest.hash)
    blobs.push({ digest, data })
  }
  return digest
}

// --- minimal protobuf encoding for the messages whose DIGEST must match ---
//
// The action/command/directory digests are computed from the SERIALISED
// bytes, so they must be encoded exactly as the server would. proto-loader's
// runtime does not expose a stable "encode this message" for arbitrary types
// without a client call, so the four messages whose bytes are load-bearing
// are encoded here, field by field, per the REAPI schema.

// Arithmetic, not bit operators: those are 32-bit, and a size of 4 GiB or more
// encoded modulo 2^32 — a Digest naming other bytes. Exact to 2^53, past any
// file.
function varint(n: number): Uint8Array {
  const out: number[] = []
  let v = n
  while (v >= 0x80) {
    out.push((v % 0x80) | 0x80)
    v = Math.floor(v / 0x80)
  }
  out.push(v)
  return new Uint8Array(out)
}

function tag(field: number, wire: number): Uint8Array {
  return varint((field << 3) | wire)
}

export function lenField(field: number, payload: Uint8Array): Uint8Array {
  return concat([tag(field, 2), varint(payload.length), payload])
}

// proto3 canonical encoding OMITS fields holding the default value, and every
// conformant implementation (Bazel's included) does so. Emitting an explicit
// zero would change the serialised bytes and therefore the DIGEST — most
// visibly for the empty blob, whose `size_bytes` is 0, so any tree containing
// an empty file would address differently from the server's view of it.
export function strField(field: number, value: string): Uint8Array {
  return value === '' ? EMPTY : lenField(field, new TextEncoder().encode(value))
}

/**
 * A REPEATED string element. Unlike a singular field, every element of a
 * repeated field is emitted even when it is the empty string — and REAPI
 * gives `output_paths: [""]` a meaning (the entire working directory), so
 * dropping it would silently discard the action's outputs.
 */
function repStrField(field: number, value: string): Uint8Array {
  return lenField(field, new TextEncoder().encode(value))
}

function boolField(field: number, value: boolean): Uint8Array {
  return value ? concat([tag(field, 0), varint(1)]) : EMPTY
}

function intField(field: number, value: number): Uint8Array {
  return value === 0 ? EMPTY : concat([tag(field, 0), varint(value)])
}

const EMPTY = new Uint8Array()

/** Spreading items into push throws RangeError past ~500k items (the engine's
 * argument limit); an output tree or graft can hold more files. */
export function append<T>(out: T[], items: readonly T[]): void {
  for (const item of items) out.push(item)
}

export function concat(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0)
  const out = new Uint8Array(total)
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}

/** `Digest { hash = 1 (string), size_bytes = 2 (int64) }` */
export function encodeDigest(d: Digest): Uint8Array {
  return concat([strField(1, d.hash), intField(2, d.size_bytes)])
}

/** `FileNode { name = 1, digest = 2, is_executable = 4, node_properties = 6 }`; 3 and 5 are reserved. */
function encodeFileNode(f: FileNode): Uint8Array {
  return concat([
    strField(1, f.name),
    lenField(2, encodeDigest(f.digest)),
    boolField(4, f.is_executable),
    ...(f.node_properties === undefined
      ? []
      : [lenField(6, encodeNodeProperties(f.node_properties))]),
  ])
}

/**
 * `NodeProperties { properties = 1, mtime = 2, unix_mode = 3 }`.
 *
 * `unix_mode` is a `google.protobuf.UInt32Value` — a WRAPPER message, so the
 * value is nested (`{ value = 1 }`), not a bare varint. Same for `mtime` as a
 * `Timestamp { seconds = 1, nanos = 2 }`. Getting either shape wrong changes
 * the Directory bytes and therefore every digest above it.
 */
function encodeNodeProperties(np: NodeProperties): Uint8Array {
  const parts: Uint8Array[] = []
  if (np.mtimeMs !== undefined) {
    const seconds = Math.floor(np.mtimeMs / 1000)
    const nanos = Math.round((np.mtimeMs - seconds * 1000) * 1e6)
    parts.push(lenField(2, concat([intField(1, seconds), intField(2, nanos)])))
  }
  if (np.unixMode !== undefined) parts.push(lenField(3, intField(1, np.unixMode)))
  return concat(parts)
}

/** `DirectoryNode { name = 1, digest = 2 }` */
function encodeDirectoryNode(d: DirectoryNode): Uint8Array {
  return concat([strField(1, d.name), lenField(2, encodeDigest(d.digest))])
}

/** `Directory { files = 1, directories = 2, symlinks = 3 }` */
export function encodeDirectory(dir: Directory): Uint8Array {
  return concat([
    ...dir.files.map((f) => lenField(1, encodeFileNode(f))),
    ...dir.directories.map((d) => lenField(2, encodeDirectoryNode(d))),
    ...dir.symlinks.map((s) => lenField(3, concat([strField(1, s.name), strField(2, s.target)]))),
  ])
}

/** REAPI `DigestFunction.Value`. SHA256 is the universal baseline. */
const DIGEST_FUNCTION = {
  UNKNOWN: 0,
  SHA256: 1,
  SHA1: 2,
  MD5: 3,
  VSO: 4,
  SHA384: 5,
  SHA512: 6,
  MURMUR3: 7,
  BLAKE3: 8,
} as const
export type DigestFunctionName = keyof typeof DIGEST_FUNCTION

/** Node.js hash names for the digest functions we can actually compute. */
const HASH_ALGO: Partial<Record<DigestFunctionName, string>> = {
  SHA256: 'sha256',
  SHA1: 'sha1',
  MD5: 'md5',
  SHA384: 'sha384',
  SHA512: 'sha512',
  BLAKE3: 'blake3',
}

/**
 * Digest under a negotiated function. Servers advertise what they accept via
 * `Capabilities.cache_capabilities.digest_functions`; mixing functions inside
 * one action is invalid, so the choice is made once per client.
 */
export function digestWith(fn: DigestFunctionName, data: Uint8Array): Digest {
  const algo = HASH_ALGO[fn]
  if (algo === undefined) throw new Error(`unsupported digest function ${fn}`)
  return { hash: createHash(algo).update(data).digest('hex'), size_bytes: data.length }
}

/** `fn` as an incremental hasher, for a blob read as a stream; `undefined` when `canDigest` is false. */
export function hasherFor(fn: DigestFunctionName): Hash | undefined {
  return canDigest(fn) ? createHash(HASH_ALGO[fn]!) : undefined
}

/** True when this build of Bun/Node can compute the function at all. */
export function canDigest(fn: DigestFunctionName): boolean {
  const algo = HASH_ALGO[fn]
  if (algo === undefined) return false
  try {
    createHash(algo)
    return true
    // quiet: a hash this runtime lacks is answered by false
  } catch {
    return false
  }
}

export interface NodeProperties {
  /** POSIX mode bits, as REAPI's `unix_mode` (a `UInt32Value` wrapper). */
  unixMode?: number
  /** Modification time in ms since the epoch. */
  mtimeMs?: number
}

interface CommandSpec {
  arguments: readonly string[]
  environmentVariables: ReadonlyArray<{ name: string; value: string }>
  outputPaths: readonly string[]
  workingDirectory: string
  platform: ReadonlyArray<{ name: string; value: string }>
  /**
   * DEPRECATED-in-v2.1 fields, still SET for v2.0 servers: a v2.1+ server
   * reads `output_paths` and ignores these; a v2.0 server does the inverse
   * (`output_paths` is an unknown field to it). Setting both is how one
   * Command works against either generation. The digest stays consistent
   * because both sides hash the bytes the CLIENT produced.
   */
  legacyOutputFiles?: readonly string[]
  legacyOutputDirectories?: readonly string[]
  /** `output_node_properties` — names of NodeProperties the client wants back. */
  outputNodeProperties?: readonly string[]
  /** `output_directory_format` — request Tree blobs, root digests, or both. */
  outputDirectoryFormat?: number
}

/**
 * `Command { arguments = 1, environment_variables = 2, output_files = 3,
 *            output_directories = 4, platform = 5, working_directory = 6,
 *            output_paths = 7, output_node_properties = 8,
 *            output_directory_format = 9 }`
 *
 * Env vars and every output list MUST be sorted per the spec — otherwise two
 * identical commands hash differently and never share a cache entry across
 * machines. Fields are emitted in FIELD-NUMBER ORDER because the digest is
 * over these bytes and canonical encoders write ascending field numbers.
 */
export function encodeCommand(c: CommandSpec): Uint8Array {
  const env = [...c.environmentVariables].sort((a, b) => byUtf8(a.name, b.name))
  const platform = [...c.platform].sort((a, b) => byUtf8(a.name, b.name))
  return concat([
    ...c.arguments.map((a) => repStrField(1, a)),
    ...env.map((e) => lenField(2, concat([strField(1, e.name), strField(2, e.value)]))),
    ...utf8Sorted([...(c.legacyOutputFiles ?? [])]).map((p) => repStrField(3, p)),
    ...utf8Sorted([...(c.legacyOutputDirectories ?? [])]).map((p) => repStrField(4, p)),
    ...(platform.length > 0
      ? [
          lenField(
            5,
            concat(
              platform.map((p) => lenField(1, concat([strField(1, p.name), strField(2, p.value)]))),
            ),
          ),
        ]
      : []),
    ...(c.workingDirectory === '' ? [] : [strField(6, c.workingDirectory)]),
    ...utf8Sorted([...c.outputPaths]).map((p) => repStrField(7, p)),
    ...utf8Sorted([...(c.outputNodeProperties ?? [])]).map((n) => repStrField(8, n)),
    ...(c.outputDirectoryFormat === undefined || c.outputDirectoryFormat === 0
      ? []
      : [intField(9, c.outputDirectoryFormat)]),
  ])
}

/**
 * `Action { command_digest = 1, input_root_digest = 2, timeout = 6,
 *           do_not_cache = 7 }`
 */
export function encodeAction(a: {
  commandDigest: Digest
  inputRootDigest: Digest
  timeoutSeconds?: number
  doNotCache?: boolean
  /** `salt` (field 9) — bytes that change the action digest without changing
   *  the work, so a caller can force a distinct cache entry. */
  salt?: Uint8Array
  /** `platform` (field 10) — REAPI v2.2 moved it here from `Command`. */
  platform?: ReadonlyArray<{ name: string; value: string }>
}): Uint8Array {
  const platform = [...(a.platform ?? [])].sort((x, y) => byUtf8(x.name, y.name))
  return concat([
    lenField(1, encodeDigest(a.commandDigest)),
    lenField(2, encodeDigest(a.inputRootDigest)),
    ...(a.timeoutSeconds === undefined || a.timeoutSeconds === 0
      ? []
      : [lenField(6, intField(1, Math.floor(a.timeoutSeconds)))]),
    boolField(7, a.doNotCache === true),
    ...(a.salt === undefined || a.salt.length === 0 ? [] : [lenField(9, a.salt)]),
    ...(platform.length === 0
      ? []
      : [
          lenField(
            10,
            concat(
              platform.map((pr) =>
                lenField(1, concat([strField(1, pr.name), strField(2, pr.value)])),
              ),
            ),
          ),
        ]),
  ])
}

/** `Tree { root = 1, children = 2 }` — the encode half of `decodeTree`. */
export function encodeTree(root: Directory, children: readonly Directory[]): Uint8Array {
  return concat([
    lenField(1, encodeDirectory(root)),
    ...children.map((c) => lenField(2, encodeDirectory(c))),
  ])
}

/** `Tree { root = 1, children = 2 }` — the shape an OutputDirectory points at. */
export function decodeTree(buf: Uint8Array): { root?: Directory; children: Directory[] } {
  const full = decodeTreeWithBytes(buf)
  return { ...(full.root === undefined ? {} : { root: full.root }), children: full.children }
}

/**
 * `decodeTree`, but each child also carries the RAW bytes it was decoded from.
 *
 * The only link between a `Directory` and its parent is a digest, and that
 * digest was computed by the WORKER over ITS encoding. Re-deriving one by
 * re-encoding our own parse is a guess: any byte-level difference — field
 * order, an omitted default, node properties we drop — makes the lookup miss,
 * and a miss is silent (the child is simply skipped). Hashing the bytes the
 * worker actually sent is exact, needs no round trip, and cannot drift.
 *
 * Measured before this existed: of the 649 directories in one captured tree,
 * only the 4 at the root resolved, so a walk two levels deep found almost
 * nothing and reported the whole tree instead.
 */
export function decodeTreeWithBytes(buf: Uint8Array): {
  root?: Directory
  children: Directory[]
  childDigests: string[]
  childBytes: Uint8Array[]
} {
  const out: {
    root?: Directory
    children: Directory[]
    childDigests: string[]
    childBytes: Uint8Array[]
  } = { children: [], childDigests: [], childBytes: [] }
  let i = 0
  while (i < buf.length) {
    const [key, k] = readVarintAt(buf, i)
    i = k
    const wire = key & 7
    if (wire !== 2) break
    const [len, l] = readVarintAt(buf, i)
    i = l
    const slice = buf.subarray(i, i + len)
    i += len
    if (key >>> 3 === 1) out.root = decodeDirectory(slice)
    else if (key >>> 3 === 2) {
      out.children.push(decodeDirectory(slice))
      out.childDigests.push(sha256(slice).hash)
      out.childBytes.push(slice)
    }
  }
  return out
}

/** `Directory { files = 1, directories = 2, symlinks = 3 }` */
export function decodeDirectory(buf: Uint8Array): Directory {
  const dir: Directory = { files: [], directories: [], symlinks: [] }
  let i = 0
  while (i < buf.length) {
    const [key, k] = readVarintAt(buf, i)
    i = k
    const wire = key & 7
    if (wire !== 2) break
    const [len, l] = readVarintAt(buf, i)
    i = l
    const slice = buf.subarray(i, i + len)
    i += len
    const field = key >>> 3
    if (field === 1) dir.files.push(decodeFileNode(slice))
    else if (field === 2) dir.directories.push(decodeDirectoryNode(slice))
    else if (field === 3) dir.symlinks.push(decodeSymlinkNode(slice))
  }
  return dir
}

function decodeFileNode(buf: Uint8Array): FileNode {
  const f: FileNode = { name: '', digest: { hash: '', size_bytes: 0 }, is_executable: false }
  let i = 0
  while (i < buf.length) {
    const [key, k] = readVarintAt(buf, i)
    i = k
    const field = key >>> 3
    const wire = key & 7
    if (wire === 2) {
      const [len, l] = readVarintAt(buf, i)
      i = l
      const slice = buf.subarray(i, i + len)
      i += len
      if (field === 1) f.name = PATH_UTF8.decode(slice)
      else if (field === 2) f.digest = decodeDigestBytes(slice)
      else if (field === 6) f.node_properties = decodeNodeProperties(slice)
    } else if (wire === 0) {
      const [v, n] = readVarintAt(buf, i)
      i = n
      if (field === 4) f.is_executable = v === 1
    } else break
  }
  return f
}

/**
 * The two `NodeProperties` fields vx reads back, the inverse of
 * `encodeNodeProperties`: `mtime = 2` (a `Timestamp`) and `unix_mode = 3` (a
 * `UInt32Value`). The executor honours `unix_mode` on materialise; before this
 * the decoder dropped the field, and that branch never ran.
 */
function decodeNodeProperties(buf: Uint8Array): NodeProperties {
  const np: NodeProperties = {}
  let i = 0
  while (i < buf.length) {
    const [key, k] = readVarintAt(buf, i)
    i = k
    if ((key & 7) !== 2) break
    const [len, l] = readVarintAt(buf, i)
    i = l
    const slice = buf.subarray(i, i + len)
    i += len
    const inner = varintFields(slice)
    if (key >>> 3 === 2) np.mtimeMs = (inner.get(1) ?? 0) * 1000 + (inner.get(2) ?? 0) / 1e6
    else if (key >>> 3 === 3) np.unixMode = inner.get(1) ?? 0
  }
  return np
}

/** A message of varint fields only (`Timestamp`, `UInt32Value`), by field number. */
function varintFields(buf: Uint8Array): Map<number, number> {
  const out = new Map<number, number>()
  let i = 0
  while (i < buf.length) {
    const [key, k] = readVarintAt(buf, i)
    i = k
    if ((key & 7) !== 0) break
    const [v, n] = readVarintAt(buf, i)
    i = n
    out.set(key >>> 3, v)
  }
  return out
}

function decodeDirectoryNode(buf: Uint8Array): DirectoryNode {
  const d: DirectoryNode = { name: '', digest: { hash: '', size_bytes: 0 } }
  let i = 0
  while (i < buf.length) {
    const [key, k] = readVarintAt(buf, i)
    i = k
    if ((key & 7) !== 2) break
    const [len, l] = readVarintAt(buf, i)
    i = l
    const slice = buf.subarray(i, i + len)
    i += len
    if (key >>> 3 === 1) d.name = PATH_UTF8.decode(slice)
    else if (key >>> 3 === 2) d.digest = decodeDigestBytes(slice)
  }
  return d
}

function decodeSymlinkNode(buf: Uint8Array): SymlinkNode {
  const sl: SymlinkNode = { name: '', target: '' }
  let i = 0
  while (i < buf.length) {
    const [key, k] = readVarintAt(buf, i)
    i = k
    if ((key & 7) !== 2) break
    const [len, l] = readVarintAt(buf, i)
    i = l
    const slice = buf.subarray(i, i + len)
    i += len
    if (key >>> 3 === 1) sl.name = PATH_UTF8.decode(slice)
    else if (key >>> 3 === 2) sl.target = PATH_UTF8.decode(slice)
  }
  return sl
}

export function decodeDigestBytes(buf: Uint8Array): Digest {
  const d: Digest = { hash: '', size_bytes: 0 }
  let i = 0
  while (i < buf.length) {
    const [key, k] = readVarintAt(buf, i)
    i = k
    const field = key >>> 3
    const wire = key & 7
    if (wire === 2) {
      const [len, l] = readVarintAt(buf, i)
      i = l
      if (field === 1) d.hash = new TextDecoder().decode(buf.subarray(i, i + len))
      i += len
    } else if (wire === 0) {
      const [v, n] = readVarintAt(buf, i)
      i = n
      if (field === 2) d.size_bytes = v
    } else break
  }
  return d
}

export function readVarintAt(buf: Uint8Array, at: number): [number, number] {
  let result = 0
  let low = 0
  let shift = 0
  let i = at
  for (;;) {
    const byte = buf[i++]
    if (byte === undefined) break
    // Added, not OR-ed: a size of 4 GiB or more wrapped to 32 bits. Past 2^53
    // the value is a negative int32 sent as ten bytes (an exit code): its low
    // 32 bits, which `| 0` reads back as the negative.
    result += (byte & 0x7f) * 2 ** shift
    if (shift < 32) low |= (byte & 0x7f) << shift
    if ((byte & 0x80) === 0) break
    shift += 7
  }
  return [result <= Number.MAX_SAFE_INTEGER ? result : low >>> 0, i]
}
