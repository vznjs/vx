// What an execution record names: the declared outputs of a result, no more.

import path from 'node:path'
import { concat, encodeDirectory, lenField, sha256, type Blob } from './merkle.js'
import { type DeclaredOutputs, isOutputGlob, joinRel, outputJudge } from './output-globs.js'
import { freeEntries, PATH_MAX, readTree } from './tree.js'
import { type Digest, type Directory, errText, type ReapiClient } from './wire.js'

export interface DecomposedOutputs {
  directories: Array<{ path: string; tree_digest: Digest }>
  files: Array<{ path: string; digest: Digest; is_executable: boolean }>
  symlinks: Array<{ path: string; target: string }>
}

/**
 * The declared outputs in a directory the worker returned, by core's own rule:
 * a folder every file of which is one, whole, else its parts.
 *
 * REAPI `output_paths` are literal, so a glob is requested as the path before
 * its first wildcard (`packages/*&#47;node_modules/**` as `packages`) and the
 * worker returns that whole directory, sources and all. Recorded so, a
 * dependant read the sources of the producer's run in place of its own.
 *
 * Null when it cannot be told (its Tree is gone, or a restore would refuse it).
 */
export async function decomposeOutputDir(
  client: ReapiClient,
  entry: { path: string; tree_digest: Digest },
  declared: DeclaredOutputs,
  workspaceRoot: string,
  warn: (m: string) => void,
): Promise<DecomposedOutputs | null> {
  const whole: DecomposedOutputs = { directories: [entry], files: [], symlinks: [] }
  const judge = outputJudge(declared)
  // Named whole, nothing taken back: an install's Tree is not read here.
  const takenBack = [
    ...(declared.outputs?.files ?? []),
    ...(declared.outputs?.workspaceFiles ?? []),
  ].some((g) => !isOutputGlob(g))
  if (!takenBack && judge.namesAll(entry.path)) return whole

  const tree = await readTree(client, entry.tree_digest)
  if (tree === null || tree === 'rootless') {
    warn(`[vx] vx-reapi: the Tree for ${entry.path} is not in the store — not recorded`)
    return null
  }
  // A split Tree carries the worker's bytes, never vx's re-encoding: a
  // parent names its child by the digest of those bytes, and vx's encoder
  // drops what it does not decode (a Directory's `node_properties`).
  const { byDigest, bytesOf } = tree
  // What the download refuses (materialiseOutputs) is not split first: each
  // match's Tree is written by a replay, and a path past PATH_MAX is walked
  // here by recursion.
  const room = await freeEntries(path.join(workspaceRoot, entry.path))
  const deepest = Buffer.byteLength(path.join(workspaceRoot, entry.path)) + tree.longest
  if (tree.entries > room || deepest >= PATH_MAX || tree.twice !== undefined) {
    warn(`[vx] vx-reapi: the Tree for ${entry.path} is one no restore could write — not recorded`)
    return null
  }

  const out: DecomposedOutputs = { directories: [], files: [], symlinks: [] }
  // A match's Tree by its directory's digest: a subtree named under many
  // names was encoded, held and uploaded once per name, 4000 names over one
  // 4000-directory subtree 65 s and 3.9 GB.
  const encoded = new Map<string, Blob>()

  // Every transitive child of `dir`, which is what a Tree message must carry.
  // Each once: a subtree a Tree names under many names was walked per name,
  // 2^depth from a Tree of depth+1 directories.
  const descendants = (dir: Directory, acc: string[] = [], had = new Set<string>()): string[] => {
    for (const d of dir.directories) {
      const child = byDigest.get(d.digest.hash)
      if (child === undefined || had.has(d.digest.hash)) continue
      had.add(d.digest.hash)
      acc.push(d.digest.hash)
      descendants(child, acc, had)
    }
    return acc
  }
  const emit = (dir: Directory, at: string, hash: string): void => {
    let blob = encoded.get(hash)
    if (blob === undefined) {
      const data = concat([
        lenField(1, bytesOf.get(hash) ?? encodeDirectory(dir)),
        ...descendants(dir).map((d) => lenField(2, bytesOf.get(d)!)),
      ])
      blob = { digest: sha256(data), data }
      encoded.set(hash, blob)
    }
    out.directories.push({ path: at, tree_digest: blob.digest })
  }
  /** The first folder the Tree names and does not hold. */
  let absent: string | undefined
  /** True: every entry is an output, and none is in `out` yet. */
  const split = (dir: Directory, at: string): boolean => {
    if (dir.files.length + dir.symlinks.length + dir.directories.length === 0) {
      return judge.emptyDir(at)
    }
    const files = dir.files.filter((f) => judge.file(joinRel(at, f.name)))
    const symlinks = dir.symlinks.filter((l) => judge.file(joinRel(at, l.name)))
    const below: { dir: Directory; at: string; hash: string }[] = []
    let all = files.length === dir.files.length && symlinks.length === dir.symlinks.length
    for (const d of dir.directories) {
      const child = byDigest.get(d.digest.hash)
      const childAt = joinRel(at, d.name)
      if (child === undefined) absent ??= childAt
      if (child !== undefined && split(child, childAt)) {
        below.push({ dir: child, at: childAt, hash: d.digest.hash })
      } else all = false
    }
    if (all) return true
    for (const f of files) {
      out.files.push({
        path: joinRel(at, f.name),
        digest: f.digest,
        is_executable: f.is_executable,
      })
    }
    for (const l of symlinks) out.symlinks.push({ path: joinRel(at, l.name), target: l.target })
    for (const b of below) emit(b.dir, b.at, b.hash)
    return false
  }
  const isWhole = split(tree.root, entry.path)
  if (absent !== undefined) {
    warn(`[vx] vx-reapi: the Tree for ${entry.path} lacks its folder ${absent} — not recorded`)
    return null
  }
  if (isWhole) return whole

  // Upload the Tree blobs the new entries point at: one probe for all, the
  // small ones batched, one past the batch limit streamed. One probe and write
  // per entry cost 100 packages 3.4 s through 15 ms each way. A failed probe or
  // batch still uploads: each blob is written.
  const blobs = [...encoded.values()]
  await client.uploadBlobs(blobs).catch(async (err: unknown) => {
    warn(
      `[vx] vx-reapi: uploading ${entry.path}'s Tree blobs together failed (${errText(err)}) — writing each`,
    )
    for (const b of blobs) await client.writeBlob(b.digest, b.data)
  })
  return out
}
