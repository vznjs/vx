// Restoring an entry's outputs into the tree, and replaying its log.

import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  readlinkSync,
  renameSync,
  rmdirSync,
  rmSync,
  type Stats,
  utimesSync,
  writeSync,
} from 'node:fs'
import { chmod, mkdir, rm, symlink, utimes } from 'node:fs/promises'
import path from 'node:path'
import { isIndexFull, recordEntryPasses } from '../index-db/index.js'
import {
  braceAlternatives,
  isLiteralPattern,
  isDiskFull,
  isFsRefusal,
  isOutOfFds,
  lstatOrAbsent,
  modeMatches,
  OUT_OF_FDS_HINT,
  readUmask,
  relPosix,
  renameNew,
  renameOver,
  restorableOutput,
  restorableOutputDir,
  takenElsewhere,
  restoredMode,
  settleEach,
  span,
  assertWritten,
  printable,
  statOrAbsent,
  UserError,
} from '../util/index.js'
import {
  ArchiveSecurityError,
  type ArtifactPlan,
  Dated,
  type ExecUsage,
  copyStaging,
  extractArtifactStream,
  inlineTree,
  linksRestorable,
  stagingRoot,
  packArtifactStream,
  planOfTree,
  siblingTemp,
  stagesInto,
} from './archive.js'
import { ArtifactVanishedError, CorruptArtifactError, type DeclaredOutputs } from './layer.js'
import {
  type OutputFileRow,
  WORKSPACE_OUTPUT_PREFIX,
  DIR_MODE,
  LINK_MODE,
  rowAncestors,
  wideDirMode,
  onSourceDisk,
} from '../memo/index.js'
import { linkTarget } from './inputs.js'
import { tarEntries } from './tar-stream.js'
import { decodedTar, decodedTarBytes } from './zstd.js'
import {
  StoreIndex,
  guard,
  stdoutText,
  tarPath,
  tempPath,
  tempTreePath,
  treePathOf,
} from './store-index.js'

/** A kept link's target, read as `planOfTree` reads it. */
const LINK_TEXT = new TextDecoder('utf-8', { ignoreBOM: true })

/** The sidecar's `exec` from a save's entry: only the axes the runner reported. */
export function usageOfEntry(entry: {
  cpuMs?: number
  peakRssBytes?: number
}): ExecUsage | undefined {
  if (entry.cpuMs === undefined && entry.peakRssBytes === undefined) return undefined
  return {
    ...(entry.cpuMs !== undefined ? { cpuMs: entry.cpuMs } : {}),
    ...(entry.peakRssBytes !== undefined ? { peakRssBytes: entry.peakRssBytes } : {}),
  }
}

/**
 * The directories with a mode to restore that are absent or stand with another
 * mode, deepest first: each gets the mode the miss left, minus the umask. A
 * standing one must be set too, or a branch switch A → B → A keeps B's 0755 on
 * A's `chmod 700 dist/keys`. A symlink is never followed; a mode only ever
 * narrows mkdir's default.
 */
function modedDirs(
  rows: readonly OutputFileRow[],
  projectDir: string,
  workspaceRoot: string | undefined,
): Array<[string, number]> {
  const out: Array<[string, number]> = []
  for (const r of rows) {
    if ((r.mode & 0o170000) !== DIR_MODE || !r.path.endsWith('/')) continue
    const dir = rowDir(r.path.slice(0, -1), projectDir, workspaceRoot)
    if (dir === undefined) continue
    const st = lstatOrAbsent(dir)
    if (st === undefined || (st.isDirectory() && !modeMatches(st.mode, r.mode)))
      out.push([dir, r.mode & 0o777])
  }
  return out
}

/** A row's directory on disk; a workspace one with no workspace, none. */
function rowDir(
  rel: string,
  projectDir: string,
  workspaceRoot: string | undefined,
): string | undefined {
  if (!rel.startsWith(WORKSPACE_OUTPUT_PREFIX)) return path.join(projectDir, rel)
  return workspaceRoot === undefined
    ? undefined
    : path.join(workspaceRoot, rel.slice(WORKSPACE_OUTPUT_PREFIX.length))
}

/**
 * The directories with no recorded mode that stood narrower than 0755 (a switch
 * from an entry that chmods one, a hand's chmod), each to get 0755. One the
 * restore made is 0755 already.
 */
function narrowedDirs(
  rows: readonly OutputFileRow[],
  projectDir: string,
  workspaceRoot: string | undefined,
  made: ReadonlySet<string>,
): Array<[string, number]> {
  const out: Array<[string, number]> = []
  const wide = (rel: string): void => {
    const dir = rowDir(rel, projectDir, workspaceRoot)
    if (dir === undefined || made.has(dir)) return
    for (let up = path.dirname(dir); up !== dir && up.length > 1; up = path.dirname(up))
      if (made.has(up)) return
    const st = lstatOrAbsent(dir)
    if (st?.isDirectory() === true && !wideDirMode(st.mode)) out.push([dir, 0o755])
  }
  for (const r of rows)
    if (r.path.endsWith('/') && (r.mode & 0o170000) !== DIR_MODE) wide(r.path.slice(0, -1))
  for (const rel of rowAncestors(rows)) wide(rel)
  return out
}

/** `code: message`, where Bun's message does not already open with the code. */
function codeFirst(code: string | undefined, message: string): string {
  return code === undefined || message.startsWith(code) ? message : `${code}: ${message}`
}

function inTree(p: string | undefined, tree: string): boolean {
  return p !== undefined && (p === tree || p.startsWith(`${tree}/`))
}

/**
 * Whether an artifact entry names one of the task's declared outputs as the
 * save could have packed it. Asked at ingest and at every restore, so an entry
 * reaching the local store by any route writes nothing it should not.
 */
export function declaredName(declared: DeclaredOutputs): (name: string, dir?: boolean) => boolean {
  const isFile = restorableOutput(declared.files)
  const isWsFile = restorableOutput(declared.workspaceFiles, 'workspace')
  const isDir = restorableOutputDir(declared.files)
  const isWsDir = restorableOutputDir(declared.workspaceFiles, 'workspace')
  return (name, dir = false) =>
    name.startsWith('outputs/')
      ? (dir ? isDir : isFile)(name.slice('outputs/'.length))
      : name.startsWith(WORKSPACE_OUTPUT_PREFIX)
        ? (dir ? isWsDir : isWsFile)(name.slice(WORKSPACE_OUTPUT_PREFIX.length))
        : true
}

/** Whether another repository in the checkout has the output at a path in its git (`takenElsewhere`). */
function takenAt(
  declared: DeclaredOutputs,
  projectDir: string,
  workspaceRoot: string | undefined,
): ((abs: string) => boolean) | undefined {
  const own = takenElsewhere(declared.files, projectDir)
  const ws = takenElsewhere(declared.workspaceFiles, workspaceRoot)
  if (own === undefined && ws === undefined) return undefined
  return (abs) =>
    own?.(relPosix(projectDir, abs)) === true || ws?.(relPosix(workspaceRoot!, abs)) === true
}

/** A restore's ENOENT on a path it was laying out: the outputs moved under it, so it restores again. */
class OutputPathGoneError extends CorruptArtifactError {
  constructor(hash: string, cause: unknown) {
    super(hash, 'a path its restore was laying out is gone', cause)
  }
}

export async function restoreOutputs(
  ix: StoreIndex,
  hash: string,
  projectDir: string,
  workspaceRoot?: string,
  outputs?: DeclaredOutputs,
): Promise<void> {
  const used: { rows: readonly OutputFileRow[] } = { rows: [] }
  try {
    await restoreOutputsOnce(ix, hash, projectDir, workspaceRoot, outputs, used, false)
  } catch (err) {
    if (!(err instanceof CorruptArtifactError)) throw err
    let failed = err
    // A file artifact has no `at` to say another process re-saved it since the
    // probe; the probe's rows then name another build's files and this one
    // reads as corrupt. Rows that changed are that race: restore again on the
    // rows read now, and drop an entry only while its rows are the ones that
    // failed.
    // An output path another process removed mid-restore is asked again too:
    // a restore over a tree left still is whole, and a dropped entry would
    // cost the task's run and its save.
    if (err instanceof OutputPathGoneError || entryChanged(ix, hash, used.rows)) {
      try {
        await restoreOutputsOnce(ix, hash, projectDir, workspaceRoot, outputs, used, true)
        return
      } catch (again) {
        // Lost again: another process keeps cleaning those outputs (a `vx
        // watch` beside the run). A miss that keeps the entry; the task's save
        // replaces it. Any other failure is reported as itself.
        if (again instanceof OutputPathGoneError)
          throw new ArtifactVanishedError(
            hash,
            'another process removed an output folder as its restore wrote it; kept the entry',
          )
        if (!(again instanceof CorruptArtifactError)) throw again
        failed = again
      }
    }
    // Bad bytes under a good key would fail the task every run, since nothing
    // rewrites them. The entry goes and the task runs; its save stores it
    // again.
    if (ix.write && !(await dropUnchanged(ix, hash, used.rows)))
      throw new ArtifactVanishedError(hash)
    throw new ArtifactVanishedError(
      hash,
      `${failed.message}; ${ix.write ? 'dropped it' : 'left it (this cache is read-only)'}`,
      failed,
    )
  }
}

/**
 * Whether the stored entry holds, for each of `rows`' files, the bytes the file
 * at `fileOf` has now. Read in full: the same names and sizes prove nothing of
 * a build that writes a random id. Any failure to read either is a no.
 */
export async function storedHere(
  ix: StoreIndex,
  hash: string,
  rows: readonly OutputFileRow[],
  fileOf: (rel: string) => string,
): Promise<boolean> {
  const alike = await storedAlike(ix, hash, rows, fileOf, true)
  return rows.every((r) => r.path.endsWith('/') || r.mode === LINK_MODE || alike.has(r.path))
}

/** The entry's tar, decoded, whichever way it is stored. */
async function tarOf(
  ix: StoreIndex,
  hash: string,
  rows: readonly OutputFileRow[],
): Promise<ReadableStream<Uint8Array>> {
  const blob = guard(ix, () => ix.selectBlob.get(hash)) as { bytes: Uint8Array } | null
  const tree = treePathOf(ix, hash)
  return blob === null && lstatOrAbsent(tree) !== undefined
    ? packArtifactStream(treePlan(ix, hash, tree, rows))
    : decodedTar(blob?.bytes ?? Bun.file(tarPath(ix, hash)), hash, ix.artifactCeiling)
}

/**
 * Writes the entry's files `wanted` names (as its rows do) in `dir`, each under a name of its
 * own; none of its links or folders. Undefined where the entry lacks one, or cannot be read.
 */
export async function layFiles(
  ix: StoreIndex,
  hash: string,
  wanted: ReadonlySet<string>,
  dir: string,
): Promise<ReadonlyMap<string, string> | undefined> {
  const rows = guard(ix, () => ix.outputs.loadOutputFilesBatch([hash]).get(hash) ?? [])
  const left = new Map(
    rows
      .filter((r) => wanted.has(r.path) && !r.path.endsWith('/') && r.mode !== LINK_MODE)
      .map((r) => [r.path, r]),
  )
  if (left.size !== wanted.size) return undefined
  const laid = new Map<string, string>()
  for await (const e of tarEntries(await tarOf(ix, hash, rows))) {
    const rel = e.name.startsWith('outputs/') ? e.name.slice('outputs/'.length) : e.name
    const row = left.get(rel)
    if (row === undefined) {
      for await (const _ of e.body);
      continue
    }
    left.delete(rel)
    const to = path.join(dir, String(laid.size))
    const fd = openSync(to, 'wx')
    try {
      for await (const chunk of e.body)
        for (let at = 0; at < chunk.byteLength;) at += writeSync(fd, chunk, at)
    } finally {
      closeSync(fd)
    }
    chmodSync(to, row.mode)
    utimesSync(to, row.mtimeMs / 1000, row.mtimeMs / 1000)
    laid.set(rel, to)
  }
  return left.size === 0 ? laid : undefined
}

/** The files among `rows` it holds of; `all`: it stops at the first it does not. */
export async function storedAlike(
  ix: StoreIndex,
  hash: string,
  rows: readonly OutputFileRow[],
  fileOf: (rel: string) => string,
  all = false,
): Promise<ReadonlySet<string>> {
  const alike = new Set<string>()
  try {
    const left = new Set(
      rows.filter((r) => !r.path.endsWith('/') && r.mode !== LINK_MODE).map((r) => r.path),
    )
    if (left.size === 0) return alike
    for await (const e of tarEntries(await tarOf(ix, hash, rows))) {
      const rel = e.name.startsWith('outputs/') ? e.name.slice('outputs/'.length) : e.name
      if (left.delete(rel)) {
        if (await holds(fileOf(rel), e.body).catch(() => false)) alike.add(rel)
        else if (all) return alike
        // One gone was never opened, nor its entry read.
        else for await (const _ of e.body);
      } else for await (const _ of e.body);
    }
    return alike
  } catch {
    // Read in part: what was compared before the damage proves nothing of the entry.
    return new Set()
  }
}

/** Whether `file` holds exactly the bytes of `body`, which is read to its end: the next entry follows it. */
async function holds(file: string, body: AsyncIterable<Uint8Array>): Promise<boolean> {
  const fd = openSync(file, 'r')
  try {
    let at = 0
    let same = true
    for await (const chunk of body) {
      if (!same) continue
      const here = Buffer.allocUnsafe(chunk.byteLength)
      let got = 0
      while (got < here.length) {
        const n = readSync(fd, here, got, here.length - got, at + got)
        if (n === 0) break
        got += n
      }
      same = got === here.length && here.equals(chunk)
      at += got
    }
    return same && fstatSync(fd).size === at
  } finally {
    closeSync(fd)
  }
}

/** Whether `hash`'s committed rows are no longer `rows` (path, size, mode, mtime). */
function entryChanged(ix: StoreIndex, hash: string, rows: readonly OutputFileRow[]): boolean {
  const now = guard(ix, () => ix.outputs.loadOutputFilesBatch([hash]).get(hash) ?? [])
  if (now.length !== rows.length) return true
  const was = new Map(rows.map((r) => [r.path, r]))
  return now.some((r) => {
    const w = was.get(r.path)
    return w === undefined || w.size !== r.size || w.mode !== r.mode || w.mtimeMs !== r.mtimeMs
  })
}

/**
 * Restore a tree-form entry by copying (or cloning) its files out and laying
 * its links where the outputs are absent, as after a clean. Anything else goes
 * through the tar extractor, fed the tree packed back into its tar.
 */
async function restoreTree(
  ix: StoreIndex,
  hash: string,
  tree: string,
  treeIno: number,
  rows: readonly OutputFileRow[],
  projectDir: string,
  workspaceRoot: string | undefined,
  verify: (provided: ReadonlySet<string>) => void,
  accept: ((name: string, dir?: boolean) => boolean) | undefined,
  dated: Dated,
  absentDirs: Set<string>,
  walkedAbsent: ReadonlySet<string> | undefined,
): Promise<void> {
  // No ceiling: a tree is this machine's own save, or a remote's artifact
  // the ceiling already bounded as it was decoded into one.
  const files = rows.filter((r) => !r.path.endsWith('/') && r.mode !== LINK_MODE)
  if (
    await copyTree(
      hash,
      treeSource(hash, tree, treeIno),
      rows,
      files,
      projectDir,
      workspaceRoot,
      accept,
      dated,
      absentDirs,
      walkedAbsent,
    )
  )
    return
  await extractArtifactStream(
    packArtifactStream(treePlan(ix, hash, tree, rows)),
    projectDir,
    workspaceRoot,
    verify,
    accept,
    workspaceRoot,
    undefined,
    dated,
    absentDirs,
  )
}

/**
 * A small inline artifact written in place the copy-out's way: false, having
 * written nothing, where it does not apply. Its stream through the extractor
 * staged and renamed every file, ~4x the copy-out's cost per file (unocss).
 */
async function restoreInline(
  ix: StoreIndex,
  hash: string,
  inline: Uint8Array,
  rows: readonly OutputFileRow[],
  projectDir: string,
  workspaceRoot: string | undefined,
  accept: ((name: string, dir?: boolean) => boolean) | undefined,
  dated: Dated,
  absentDirs: Set<string>,
  walkedAbsent: ReadonlySet<string> | undefined,
): Promise<boolean> {
  const tar = await decodedTarBytes(inline, hash, ix.artifactCeiling)
  if (tar === undefined) return false
  const art = inlineTree(tar)
  if (art === undefined) return false
  // Exactly the rows' files at the rows' sizes; anything else is the
  // extractor's to name.
  const files = rows.filter((r) => !r.path.endsWith('/') && r.mode !== LINK_MODE)
  if (files.length !== art.files.size) return false
  for (const r of files) if (art.files.get(r.path)?.byteLength !== r.size) return false
  return await copyTree(
    hash,
    inlineSource(art, workspaceRoot !== undefined),
    rows,
    files,
    projectDir,
    workspaceRoot,
    accept,
    dated,
    absentDirs,
    walkedAbsent,
  )
}

/**
 * The tree packed back into its tar, its sidecar rebuilt from the rows and each
 * file held to its row's size: the tree form keeps no checksum, and a file cut
 * short at rest must not be restored or uploaded under a fresh sum.
 */
export function treePlan(
  ix: StoreIndex,
  hash: string,
  tree: string,
  rows: readonly OutputFileRow[],
): ArtifactPlan {
  const usage = ix.selectUsage.get(hash) as {
    cpu_ms: number | null
    peak_rss_bytes: number | null
  } | null
  const exec = usageOfEntry({
    ...(usage?.cpu_ms != null ? { cpuMs: usage.cpu_ms } : {}),
    ...(usage?.peak_rss_bytes != null ? { peakRssBytes: usage.peak_rss_bytes } : {}),
  })
  let plan: ArtifactPlan
  try {
    plan = planOfTree(tree, stdoutText(ix, hash), rows, hash, exec)
  } catch (err) {
    // A kept link retargeted at rest, as a file is cut short: named as the damage it is.
    if (err instanceof ArchiveSecurityError) throw new CorruptArtifactError(hash, err.message, err)
    throw err
  }
  const size = new Map(rows.map((r) => [r.path, r.size]))
  for (const i of plan.inputs) {
    const rel = i.name.startsWith('outputs/') ? i.name.slice('outputs/'.length) : i.name
    const want = size.get(rel)
    if (want !== undefined && want !== i.size)
      throw new CorruptArtifactError(hash, `${i.name} holds ${i.size} bytes, recorded ${want}`)
  }
  return plan
}

/** Where a copy-out reads an entry's files: its stored tree, or its inline artifact in memory. */
interface CopySource {
  /** A link row's text as kept, undefined where it does not match its row. */
  link(r: OutputFileRow): string | undefined
  bytes(rel: string): Uint8Array
  /** Whether the file at `abs`, of the row's size, holds the row's bytes. */
  same(abs: string, rel: string): boolean
  /** Writes `rel`'s bytes at `to`, answering how many. */
  write(to: string, rel: string): Promise<number>
  /** Whether `rel`'s source still stands: an ENOENT then is the destination's. */
  holds(rel: string): boolean
  /** Whether another process's re-save replaced the source mid-copy. */
  swapped(): boolean
  /**
   * Whether a write may open a standing directory of this user's that
   * withholds its own write, as the extractor's rename out of `.vx/tmp/`
   * does. With no workspace the extractor stages beside the target and
   * refuses, and an inline entry keeps that refusal.
   */
  reopens: boolean
  /**
   * Whether a write dates its file now. A clone or copy of a stored file can
   * carry the stored mtime (APFS's clonefile does), so its date is set; bytes
   * written from memory are already dated now, and a `utimes` per file was
   * half an inline restore's thread-pool round trips.
   */
  writesNow: boolean
}

function treeSource(hash: string, tree: string, ino: number): CopySource {
  return {
    // The link as kept, held to its row as `planOfTree` holds it: one
    // retargeted at rest is the extractor's to refuse, and name.
    link: (r) => {
      let to: Buffer
      try {
        to = readlinkSync(path.join(tree, r.path), 'buffer')
      } catch {
        return undefined
      }
      return keptLink(to, r)
    },
    bytes: (rel) => readFileSync(path.join(tree, rel)),
    same: (abs, rel) => sameFiles(abs, path.join(tree, rel)),
    // Per file, not `fs.promises.cp` of the tree (7× slower) nor a Worker (its
    // start costs more than the copies). A tree file's type is asked first: a
    // FIFO at its place (damage at rest) would hang the copy's open. An lstat:
    // Bun clones only from a path.
    write: async (to, rel) => {
      const from = path.join(tree, rel)
      if (lstatOrAbsent(from)?.isFile() === false)
        throw new CorruptArtifactError(hash, `${rel} is not a file in its stored tree`)
      return await Bun.write(to, Bun.file(from), { createPath: false })
    },
    // The tree renamed aside mid-copy would give later files from another
    // build. A changed inode is that race: a miss, and the other process's
    // entry is kept.
    holds: (rel) =>
      lstatOrAbsent(path.join(tree, rel)) !== undefined && lstatOrAbsent(tree)?.ino === ino,
    swapped: () => lstatOrAbsent(tree)?.ino !== ino,
    reopens: true,
    writesNow: false,
  }
}

const COMPARE_BYTES = 1 << 20
let compareA: Buffer | undefined
let compareB: Buffer | undefined

/** Two files of one size, a piece at a time: read whole, a 2 GB output took 4 GB. */
function sameFiles(a: string, b: string): boolean {
  compareA ??= Buffer.allocUnsafe(COMPARE_BYTES)
  compareB ??= Buffer.allocUnsafe(COMPARE_BYTES)
  const fa = openSync(a, 'r')
  try {
    const fb = openSync(b, 'r')
    try {
      for (let at = 0; ;) {
        const n = readSync(fa, compareA, 0, COMPARE_BYTES, at)
        if (n === 0) return readSync(fb, compareB, 0, 1, at) === 0
        for (let got = 0; got < n;) {
          const m = readSync(fb, compareB, got, n - got, at + got)
          if (m === 0) return false
          got += m
        }
        if (compareA.compare(compareB, 0, n, 0, n) !== 0) return false
        at += n
      }
    } finally {
      closeSync(fb)
    }
  } finally {
    closeSync(fa)
  }
}

/** Bytes already checked against the artifact's sum, read in the snapshot that read its rows. */
function inlineSource(
  art: { files: ReadonlyMap<string, Uint8Array>; links: ReadonlyMap<string, string> },
  reopens: boolean,
): CopySource {
  return {
    link: (r) => {
      const to = art.links.get(r.path)
      return to === undefined ? undefined : keptLink(Buffer.from(to), r)
    },
    bytes: (rel) => art.files.get(rel)!,
    same: (abs, rel) => readFileSync(abs).equals(art.files.get(rel)!),
    write: (to, rel) => Bun.write(to, art.files.get(rel)!, { createPath: false }),
    holds: () => true,
    swapped: () => false,
    reopens,
    writesNow: true,
  }
}

function writable(dir: string): boolean {
  try {
    accessSync(dir, constants.W_OK)
    return true
  } catch {
    return false
  }
}

/** The folder on every workspace row's way: the workspace root itself. */
const WORKSPACE_TOP = WORKSPACE_OUTPUT_PREFIX.slice(0, -1)

const keptLink = (to: Buffer, r: OutputFileRow): string | undefined =>
  to.byteLength === r.size && Bun.hash.crc32(to) === r.mtimeMs ? LINK_TEXT.decode(to) : undefined

/**
 * The copy-out: false, having written nothing, where it does not apply. It
 * writes only where nothing stands: each file's place is absent, and every
 * directory on the way is real or absent and made here (solid keeps
 * `store/dist/**` beside sources, so asking the whole top be absent sent such
 * restores to the extractor). Each absent top directory is built in `.vx/tmp/`
 * and renamed in once, so a reader finds it complete or not at all; where
 * staging cannot rename as a write in place would land, the extractor takes it.
 */
async function copyTree(
  hash: string,
  src: CopySource,
  rows: readonly OutputFileRow[],
  files: readonly OutputFileRow[],
  projectDir: string,
  workspaceRoot: string | undefined,
  accept: ((name: string) => boolean) | undefined,
  dated: Dated,
  absentDirs: Set<string>,
  walkedAbsent: ReadonlySet<string> | undefined,
): Promise<boolean> {
  const inWorkspace = (rel: string): boolean => rel.startsWith(WORKSPACE_OUTPUT_PREFIX)
  /** A row's name in the artifact, as the extractor knows it. */
  const nameOf = (rel: string): string => (inWorkspace(rel) ? rel : `outputs/${rel}`)
  /** Where a row's path, or a folder on its way, goes. */
  const placeOf = (rel: string): string =>
    rel === WORKSPACE_TOP
      ? workspaceRoot!
      : inWorkspace(rel)
        ? path.join(workspaceRoot!, rel.slice(WORKSPACE_OUTPUT_PREFIX.length))
        : path.join(projectDir, rel)
  const links: Array<[string, string]> = []
  for (const r of rows) {
    // One in the project's own tree may be a project row's place too, and one
    // under `.git` is the extractor's to refuse.
    if (
      inWorkspace(r.path) &&
      (workspaceRoot === undefined ||
        r.mode === LINK_MODE ||
        inTree(placeOf(r.path), projectDir) ||
        r.path.split('/').includes('.git'))
    )
      return false
    if (accept !== undefined && !r.path.endsWith('/') && !accept(nameOf(r.path))) return false
    if (r.mode !== LINK_MODE) continue
    const to = src.link(r)
    if (to === undefined) return false
    links.push([r.path, to])
  }
  // Laid here only where the extractor lays each one; any refusal is its to name.
  if (links.length > 0 && !(await linksRestorable(links, rows, projectDir, workspaceRoot)))
    return false
  // What stands at each path, asked once: a real directory, nothing, or
  // anything else, which the extractor decides. Synchronous: the walk before
  // cached these dentries. A directory the walk found absent is not asked
  // again (a lstat per restored hit): it is built in staging and renamed in,
  // which refuses one made since. A file is written in place, so a link made
  // there since must be seen: a leaf is always asked.
  const standing = new Map<string, 'dir' | 'absent' | 'other'>([[WORKSPACE_TOP, 'dir']])
  const at = (rel: string, dir: boolean): 'dir' | 'absent' | 'other' => {
    let known = standing.get(rel)
    if (known === undefined) {
      const abs = placeOf(rel)
      if (dir && walkedAbsent?.has(abs) === true) {
        absentDirs.add(abs)
        return 'absent'
      }
      try {
        const st = lstatOrAbsent(abs)
        known = st === undefined ? 'absent' : st.isDirectory() ? 'dir' : 'other'
        if (known === 'absent') absentDirs.add(abs)
      } catch {
        known = 'other'
      }
      standing.set(rel, known)
    }
    return known
  }
  // The topmost absent directories this copy makes, and the files it
  // writes into a directory that stood: what a failure removes, and only that.
  const made = new Set<string>()
  const placed: string[] = []
  // A file the walk left in place (a hit over the last build's tree): its
  // copy goes to a temp, renamed over it once every copy landed. Sent to the
  // extractor instead, its 20,000 files were packed into a tar and unpacked,
  // 4x the copy (6.5 s against 1.6).
  const replaced = new Map<string, string>()
  // A link in the way is replaced the same, and one that reads as the entry's stays.
  const textOf = new Map(links)
  const keptLinks = new Set<string>()
  const fits = rows.every((r) => {
    const segs = r.path.replace(/\/$/, '').split('/')
    for (let i = 1; i <= segs.length; i++) {
      const rel = segs.slice(0, i).join('/')
      const isLeaf = i === segs.length
      const state = at(rel, !isLeaf || r.path.endsWith('/'))
      if (state === 'absent') {
        if (!isLeaf || r.path.endsWith('/')) made.add(rel)
        else placed.push(rel)
        return true
      }
      if (isLeaf && state === 'other' && !r.path.endsWith('/')) {
        const abs = placeOf(rel)
        const st = lstatOrAbsent(abs)
        if (r.mode === LINK_MODE) {
          if (st?.isSymbolicLink() !== true) return false
          if (readlinkSync(abs) === textOf.get(rel)) keptLinks.add(rel)
          else replaced.set(rel, abs)
          return true
        }
        if (st?.isFile() !== true) return false
        replaced.set(r.path, abs)
        return true
      }
      if (state === 'other' || (isLeaf && !r.path.endsWith('/'))) return false
    }
    return true
  })
  if (!fits) return false
  // A directory made under another one made here is the outer one's.
  const topOf = (rel: string): string | undefined => {
    for (let i = rel.indexOf('/'); i !== -1; i = rel.indexOf('/', i + 1))
      if (made.has(rel.slice(0, i))) return rel.slice(0, i)
    return made.has(rel) ? rel : undefined
  }
  const roots = [...made].filter((d) => topOf(d) === d)
  readUmask()
  const plain = restoredMode(0o666)
  // A standing directory of this user's withholding its own write (`chmod 555
  // dist/ro`) gets owner write and search for the copy and its mode back after,
  // as the extractor's rename does.
  const reopened = new Map<string, number>()
  const reopen = (dir: string): boolean => {
    if (reopened.has(dir)) return true
    const st = lstatOrAbsent(dir)
    if (st?.isDirectory() !== true || st.uid !== process.getuid?.()) return false
    if ((st.mode & 0o300) === 0o300) return false
    reopened.set(dir, st.mode & 0o7777)
    chmodSync(dir, (st.mode & 0o7777) | 0o300)
    return true
  }
  // A missing top directory is built in staging and renamed in once, as the
  // extractor does. A file missing from a standing directory is copied straight
  // to its place: a temp and rename cost a fifth to a third more.
  if (roots.length === 0 && placed.length === 0 && replaced.size === 0) return true
  // A restore into a project directory not there yet makes it. Its stat also
  // answers what a rename into it keeps.
  let projectStat: Stats | undefined
  try {
    projectStat = statOrAbsent(projectDir)
  } catch {
    projectStat = undefined
  }
  if (projectStat === undefined) await mkdir(projectDir, { recursive: true })
  const staging = roots.length > 0 || replaced.size > 0 ? copyStaging(workspaceRoot) : undefined
  if (staging?.stats !== undefined) {
    const fits = new Map<string, boolean>()
    for (const rel of roots) {
      const dir = path.dirname(placeOf(rel))
      let fit = fits.get(dir)
      if (fit === undefined) {
        const top = !rel.includes('/') && projectStat !== undefined
        fit = stagesInto(staging.stats, top ? projectStat : statOrAbsent(dir))
        fits.set(dir, fit)
      }
      if (!fit) return false
    }
  }
  // A replaced file's temp is staged too where it renames in as a write in
  // place lands: beside it, `vx watch` saw the temp and ran a cycle. Not
  // into a directory this user cannot write: the write beside it is what
  // reopens one of its own, or names the tree as the refusal.
  const into = new Map<string, boolean>()
  for (const [rel, abs] of replaced) {
    const dir = path.dirname(abs)
    let fit = into.get(dir)
    if (fit === undefined) {
      fit =
        staging?.stats !== undefined &&
        stagesInto(staging.stats, statOrAbsent(dir)) &&
        writable(dir)
      into.set(dir, fit)
    }
    replaced.set(rel, fit ? staging!.temp(abs) : siblingTemp(abs))
  }
  const temps = new Map(roots.map((rel) => [rel, staging!.temp(placeOf(rel))]))
  const target = (rel: string): string => {
    const temp = replaced.get(rel)
    if (temp !== undefined) return temp
    const d = topOf(rel)
    if (d !== undefined) return temps.get(d)! + rel.slice(d.length)
    return placeOf(rel)
  }
  const write = async (to: string, rel: string): Promise<number> => {
    const n = await src.write(to, rel)
    await assertWritten(to)
    return n
  }
  // Again, once the folder it was refused by is open.
  const opened =
    <T>(to: string, act: () => Promise<T>) =>
    (err: unknown): Promise<T> => {
      if (
        (err as NodeJS.ErrnoException).code !== 'EACCES' ||
        !src.reopens ||
        !reopen(path.dirname(to))
      )
        throw err
      return act()
    }
  const copy = (to: string, rel: string): Promise<number> =>
    write(to, rel).catch(opened(to, () => write(to, rel)))
  // A file left in place that already holds the entry's bytes stays, its
  // mtime with it, as the extractor keeps one: rewritten, a hit over an
  // unchanged tree dated every output now (a noop's restore rewrote dist/).
  const keptAsIs = (r: OutputFileRow): boolean => {
    const abs = placeOf(r.path)
    const st = lstatOrAbsent(abs)
    if (st?.isFile() !== true || st.nlink !== 1 || st.size !== r.size) return false
    if (!src.same(abs, r.path)) return false
    if ((st.mode & 0o7777) !== restoredMode(r.mode)) chmodSync(abs, restoredMode(r.mode))
    replaced.delete(r.path)
    dated.set(nameOf(r.path), Math.floor(st.mtimeMs))
    return true
  }
  // A write or rename into the project whose folder is gone: another
  // process removed it as the restore wrote there (a `git clean`, an
  // `rm -rf dist`, perhaps made again since). The artifact is whole; called
  // corrupt, it was dropped. An ENOENT whose source still stands is the
  // destination's, whatever path the error names (a clone names its source).
  // A staged root's own folder is made by the restore, so its writes are not
  // judged; a temp gone from `.vx/tmp/` stays the outer catch's (another vx
  // run cleaning it).
  const vanished = (err: unknown, rel: string, sourceStands: boolean): never => {
    if (
      (err as NodeJS.ErrnoException).code === 'ENOENT' &&
      (sourceStands || lstatOrAbsent(path.dirname(placeOf(rel))) === undefined)
    )
      throw new ArtifactVanishedError(
        hash,
        `another process removed the folder of ${printable(rel)} as its restore wrote it; kept the entry`,
      )
    throw err
  }
  const inRoot = (rel: string): boolean => topOf(rel) !== undefined
  const written = (rel: string) => (err: unknown) =>
    inRoot(rel) || (replaced.has(rel) && !isSibling(replaced.get(rel)!, rel))
      ? Promise.reject(err)
      : vanished(err, rel, src.holds(rel))
  const isSibling = (temp: string, rel: string): boolean =>
    path.dirname(temp) === path.dirname(placeOf(rel))
  const renamedIn = (temp: string, rel: string) => (err: unknown) =>
    vanished(err, rel, lstatOrAbsent(temp) !== undefined)
  const landed: string[] = []
  let landing = false
  // Every file here is written, so each is dated (see `Dated`).
  const now = dated.at ?? onSourceDisk(Date.now())
  const nowDate = new Date(now)
  try {
    const dirs = new Set<string>()
    for (const r of rows) {
      dirs.add(target(r.path.endsWith('/') ? r.path.slice(0, -1) : path.posix.dirname(r.path)))
    }
    // Only the deepest, at once: each makes its parents, and one after
    // another they cost solid's 13-directory restore ~1.5 ms of awaits.
    const sorted = [...dirs].sort()
    const leaves = sorted.filter((d, i) => !sorted[i + 1]?.startsWith(`${d}/`))
    if (leaves.length === 1) await mkdir(leaves[0]!, { recursive: true })
    else await Promise.all(leaves.map((d) => mkdir(d, { recursive: true })))
    // Removed since the restore's first look (a `git merge`): it stays gone.
    const goneSince = (rel: string): boolean => dated.savedOver?.(placeOf(rel)) === true
    // Every copy settles before a failure is handled, or one would write again
    // after the cleanup. A link is undated, as the extractor lays it.
    /** Whether it wrote the file. */
    const copyOne = async (r: OutputFileRow): Promise<boolean> => {
      if (replaced.has(r.path) ? keptAsIs(r) : goneSince(r.path)) return false
      const to = target(r.path)
      const n = await copy(to, r.path).catch(written(r.path))
      if (n !== r.size)
        throw new CorruptArtifactError(hash, `${r.path} holds ${n} bytes, recorded ${r.size}`)
      try {
        const mode = restoredMode(r.mode)
        if (mode !== plain) await chmod(to, mode)
        if (src.writesNow && dated.at === undefined) {
          dated.set(nameOf(r.path), Math.floor(lstatSync(to).mtimeMs))
          return true
        }
        // In place, a call of microseconds: a thread-pool trip per file was
        // half an inline restore's.
        if (src.writesNow) utimesSync(to, nowDate, nowDate)
        else await utimes(to, nowDate, nowDate)
        dated.set(nameOf(r.path), now)
        return true
      } catch (err) {
        // The file this restore just wrote is gone: another process removed
        // it (a `git clean`). The artifact is whole; called corrupt, it was
        // dropped. A miss: the task runs.
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
        throw new ArtifactVanishedError(
          hash,
          `another process removed ${printable(r.path)} as its restore wrote it; kept the entry`,
        )
      }
    }
    const inPlace = (rel: string): void => {
      if (!replaced.has(rel) && !inRoot(rel)) dated.laid?.(placeOf(rel))
    }
    await settleEach(files, (r) => copyOne(r).then((wrote) => void (wrote && inPlace(r.path))))
    const laid = links.filter(
      ([rel]) => !keptLinks.has(rel) && (replaced.has(rel) || !goneSince(rel)),
    )
    await settleEach(laid, ([rel, to]) => {
      const at = target(rel)
      return symlink(to, at)
        .catch(opened(at, () => symlink(to, at)))
        .then(() => inPlace(rel), written(rel))
    })
    if (src.swapped()) throw new ArtifactVanishedError(hash)
    // The caller asks of each file whether it was saved since it was laid.
    const filesOf = dated.laid === undefined ? undefined : new Map<string, string[]>()
    if (filesOf !== undefined)
      for (const { path: rel } of rows) {
        if (rel.endsWith('/') || replaced.has(rel)) continue
        const top = topOf(rel)
        if (top !== undefined && filesOf.get(top)?.push(rel) === undefined) filesOf.set(top, [rel])
      }
    landing = true
    // At once, every one settled before a failure is handled, as the
    // copies; one alone is awaited, as a 1,601-restore run felt the promises.
    const land = async (rel: string): Promise<void> => {
      const place = placeOf(rel)
      const temp = temps.get(rel)!
      await renameNew(temp, place)
        .catch(opened(place, () => renameNew(temp, place)))
        .catch(renamedIn(temp, rel))
      landed.push(rel)
      for (const file of filesOf?.get(rel) ?? []) dated.laid!(placeOf(file))
    }
    if (roots.length === 1) await land(roots[0]!)
    else if (roots.length > 1) {
      const renamed = await Promise.allSettled(roots.map(land))
      const unrenamed = renamed.find((c) => c.status === 'rejected')
      if (unrenamed !== undefined) throw unrenamed.reason
    }
    if (replaced.size > 0) {
      const over = await Promise.allSettled(
        [...replaced].map(([rel, temp]) =>
          (dated.savedOver?.(placeOf(rel)) === true
            ? rm(temp, { force: true })
            : renameOver(temp, placeOf(rel)).then(() => dated.laid?.(placeOf(rel)))
          ).catch(renamedIn(temp, rel)),
        ),
      )
      const failed = over.find((c) => c.status === 'rejected')
      if (failed !== undefined) throw failed.reason
    }
  } catch (err) {
    await Promise.all([
      ...[...temps.values()].map((t) => rm(t, { recursive: true, force: true })),
      ...[...replaced.values()].map((t) => rm(t, { force: true })),
    ])
    // Something made at a missing directory's place since the walk: what
    // landed holds the entry's bytes, and the extractor restores the rest.
    const code = landing ? (err as NodeJS.ErrnoException).code : undefined
    if (code === 'EEXIST' || code === 'ENOTEMPTY' || code === 'EISDIR' || code === 'ENOTDIR')
      return false
    await Promise.all([
      ...landed.map((rel) => rm(placeOf(rel), { recursive: true, force: true })),
      ...placed.map((rel) => rm(placeOf(rel), { force: true })),
    ])
    if (!(err instanceof ArtifactVanishedError) && src.swapped())
      throw new ArtifactVanishedError(hash)
    throw err
  } finally {
    for (const [dir, mode] of reopened) {
      try {
        chmodSync(dir, mode)
      } catch {
        // gone with the task's own cleanup since
      }
    }
  }
  return true
}

/**
 * Remove one entry while its rows are still `rows`: false, touching nothing,
 * once another process re-saved the key. Checked under the write lock a save
 * renames under, so no save lands between.
 */
async function dropUnchanged(
  ix: StoreIndex,
  hash: string,
  rows: readonly OutputFileRow[] | undefined,
): Promise<boolean> {
  const aside: string[] = []
  const drop = ix.db.transaction(() => {
    if (rows !== undefined && entryChanged(ix, hash, rows)) return false
    for (const [from, to] of [
      [tarPath(ix, hash), tempPath(ix, hash)],
      [treePathOf(ix, hash), tempTreePath(ix, hash)],
    ] as const) {
      try {
        renameSync(from, to)
        aside.push(to)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      }
    }
    ix.deleteBlob.run(hash)
    recordEntryPasses(ix.db, [hash])
    ix.deleteEntryRow.run(hash)
    ix.outputs.forget([hash])
    return true
  })
  let dropped: boolean
  try {
    dropped = drop.immediate()
  } catch (err) {
    if (!isIndexFull(err)) throw err
    dropped = drop.immediate()
  }
  for (const a of aside) await rm(a, { recursive: true, force: true })
  return dropped
}

/** Remove `hash`'s entry and artifact, whatever they hold (`CacheLayer.discard`). */
export async function discardEntry(ix: StoreIndex, hash: string): Promise<void> {
  await dropUnchanged(ix, hash, undefined)
}

/**
 * Take away a file or link that stands where the entry has a folder. The clean
 * keeps a committed one: the file failed every hit, and the link took the
 * entry's files to its target, over the sources there. Each is moved aside,
 * into `aside`, until the restore ends (`settleAside`).
 */
function clearFolderPlaces(
  rows: readonly OutputFileRow[],
  projectDir: string,
  workspaceRoot: string | undefined,
  outputs: DeclaredOutputs,
  accept: (name: string) => boolean,
  walkedAbsent: ReadonlySet<string> | undefined,
  aside: Map<string, string>,
): void {
  /** Each folder of a row, and whether anything can stand below it. */
  const seen = new Map<string, boolean>()
  for (const { path: p } of rows) {
    const ws = p.startsWith(WORKSPACE_OUTPUT_PREFIX)
    if (ws && workspaceRoot === undefined) continue
    const from = ws ? WORKSPACE_OUTPUT_PREFIX.length : 0
    for (let i = p.indexOf('/', from); i !== -1; i = p.indexOf('/', i + 1)) {
      const dir = p.slice(0, i)
      let there = seen.get(dir)
      if (there === undefined) {
        there = folderThere(dir.slice(from), ws)
        seen.set(dir, there)
      }
      if (!there) break
    }
  }
  // `current/**` over `current`, a link in this entry and a folder in the last
  // one: its clean emptied the folder and left it, in the link's place.
  for (const [prefix, base, declared] of [
    ['', projectDir, outputs.files],
    [WORKSPACE_OUTPUT_PREFIX, workspaceRoot, outputs.workspaceFiles],
  ] as const)
    for (const g of (declared ?? []).flatMap(braceAlternatives)) {
      if (base === undefined || !g.endsWith('/**') || !isLiteralPattern(g.slice(0, -3))) continue
      const head = g.slice(0, -3)
      if (!rows.some((r) => r.path === prefix + head)) continue
      try {
        rmdirSync(path.join(base, head))
      } catch {
        // No empty folder.
      }
    }

  function folderThere(rel: string, ws: boolean): boolean {
    const at = path.join(ws ? workspaceRoot! : projectDir, rel)
    if (walkedAbsent?.has(at) === true) return false
    const st = lstatOrAbsent(at)
    if (st === undefined) return false
    if (st.isDirectory()) return true
    if (!accept(ws ? WORKSPACE_OUTPUT_PREFIX + rel : `outputs/${rel}`))
      if (!st.isSymbolicLink() || (!intoOutputs(rel, ws) && !intoSources(rel, ws))) return true
    // A link that is the declared output folder itself is the user's: followed.
    // Not one into the task's other outputs (`current -> rel/2`): its build made it.
    const declared = ws ? outputs.workspaceFiles : outputs.files
    if (
      st.isSymbolicLink() &&
      declared?.some((g) => g === rel || g === `${rel}/`) &&
      !intoOutputs(rel, ws)
    )
      return true
    const to = siblingTemp(at)
    renameSync(at, to)
    aside.set(at, to)
    return false
  }

  /**
   * Whether the link leads into what the task reads: `dist/**\/*.css` names
   * no folder, and its files went through `dist/assets -> ../src/assets` onto
   * the sources.
   */
  function intoSources(rel: string, ws: boolean): boolean {
    if (outputs.readsBelow === undefined) return false
    const target = linkTarget(path.join(ws ? workspaceRoot! : projectDir, rel))
    return target !== undefined && outputs.readsBelow(target)
  }

  /** Whether a file of this entry below the link would land on another output of the task. */
  function intoOutputs(rel: string, ws: boolean): boolean {
    const base = ws ? workspaceRoot! : projectDir
    const target = linkTarget(path.join(base, rel))
    if (target === undefined) return false
    const under = `${ws ? WORKSPACE_OUTPUT_PREFIX : ''}${rel}/`
    const to = `${ws ? WORKSPACE_OUTPUT_PREFIX : 'outputs/'}${relPosix(base, target)}/`
    return rows.some((r) => r.path.startsWith(under) && accept(to + r.path.slice(under.length)))
  }
}

/** What `clearFolderPlaces` moved: gone once the entry is in, back in its place where it is not. */
function settleAside(aside: ReadonlyMap<string, string>, restored: boolean): void {
  for (const [at, to] of aside) {
    if (restored) {
      rmSync(to, { force: true })
      continue
    }
    try {
      rmSync(at, { recursive: true, force: true })
      renameSync(to, at)
    } catch {
      // The restore's own failure is what the task is told.
    }
  }
}

async function restoreOutputsOnce(
  ix: StoreIndex,
  hash: string,
  projectDir: string,
  workspaceRoot: string | undefined,
  outputs: DeclaredOutputs | undefined,
  used: { rows: readonly OutputFileRow[] },
  fresh: boolean,
): Promise<void> {
  // In-process extraction, no `tar` subprocess. The skip-if-current check ran
  // before this; here the restore is committed. `stdout` entries are ignored:
  // `get()` surfaces them for replay.
  const src = tarPath(ix, hash)
  // The caller WIPED the outputs already, so a restore must fail rather than
  // report a green hit over an empty tree. The artifact existed at `get()`, so
  // its absence means another process removed it: `ArtifactVanishedError`,
  // which the caller turns into a miss. The `ENOENT` mapping below carries that
  // CLASS (a raced prune runs the task; bad bytes fail), so tests assert the
  // class, not only the failure.
  const endRows = span('restore: rows')
  // The index says exactly which files this entry restores; an archive missing
  // one would leave a hole no later check detects. Refused before anything is
  // renamed into place.
  //
  // An inline artifact and its rows are read in one transaction, one snapshot,
  // since a re-save replaces both in one commit. The probe's held rows serve
  // only while the blob carries the `at` the probe saw. A file artifact's
  // re-save is caught after, by its rows.
  let rows: readonly OutputFileRow[] = []
  let inline: Uint8Array | undefined
  // With the probe's rows held, no transaction: a standing file artifact's tree
  // is the live one, and an inline blob is read alone, its own snapshot.
  const held = fresh ? undefined : ix.outputs.heldRowsOf(hash)
  const heldAt = ix.heldInlineAt.get(hash)
  let treeIno: number | undefined
  let treeAsked = false
  if (held !== undefined && heldAt === undefined) {
    treeIno = lstatOrAbsent(treePathOf(ix, hash))?.ino
    treeAsked = true
    if (treeIno !== undefined) rows = held
  } else if (held !== undefined) {
    const blob = guard(ix, () => ix.selectBlob.get(hash)) as {
      at: number
      bytes: Uint8Array
    } | null
    if (blob?.at === heldAt) {
      inline = blob!.bytes
      rows = held
    }
  }
  if (treeIno === undefined && inline === undefined) {
    guard(ix, () =>
      ix.db.transaction(() => {
        const blob = ix.selectBlob.get(hash) as { at: number; bytes: Uint8Array } | null
        inline = blob?.bytes
        rows =
          !fresh && (blob === null || blob.at === ix.heldInlineAt.get(hash))
            ? ix.outputs.rowsOf(hash)
            : (ix.outputs.loadOutputFilesBatch([hash]).get(hash) ?? [])
      })(),
    )
    // A tree asked of above and absent: the artifact is the blob or the
    // tar, and a tree saved since is a miss at worst (the tar is gone).
    if (inline === undefined && !treeAsked) treeIno = lstatOrAbsent(treePathOf(ix, hash))?.ino
  }
  used.rows = rows
  const expected = rows
    .filter((r) => workspaceRoot !== undefined || !r.path.startsWith(WORKSPACE_OUTPUT_PREFIX))
    .map((r) => (r.path.startsWith(WORKSPACE_OUTPUT_PREFIX) ? r.path : `outputs/${r.path}`))
  endRows()
  const moded = modedDirs(rows, projectDir, workspaceRoot)
  // The directories the restore found missing: made 0755, not asked again.
  const absentDirs = new Set<string>()
  const verify = (provided: ReadonlySet<string>): void => {
    const missing = expected.filter((name) => !provided.has(name))
    if (missing.length > 0) {
      throw new CorruptArtifactError(
        hash,
        `artifact is missing ${missing.length} recorded output(s): ${missing.slice(0, 3).join(', ')}`,
      )
    }
  }

  // One tar reader and extractor; only the decode differs. A large artifact is
  // decoded as it streams, a chunk of memory instead of 4× the artifact. A
  // small one is decoded in one call: stream setup costs ~35 µs each. Validated
  // at ingest, so a missing declared size is allowed; the ceiling applies to
  // both.
  const tree = treeIno === undefined ? undefined : treePathOf(ix, hash)
  const taken = outputs === undefined ? undefined : takenAt(outputs, projectDir, workspaceRoot)
  const savedOver =
    taken === undefined
      ? outputs?.savedOver
      : (abs: string): boolean => taken(abs) || outputs?.savedOver?.(abs) === true
  const written = new Dated(outputs?.datedAt, savedOver, outputs?.laid)
  const aside = new Map<string, string>()
  let restored = false
  const endExtract = span('restore: extract')
  try {
    // Every step is async on purpose: a synchronous small restore is 2× faster
    // alone and 30% slower in a run, where workers overlap their round trips.
    const accept = outputs === undefined ? undefined : declaredName(outputs)
    // The caller's walk is of the tree before this restore; a retry's first
    // attempt may have laid something since.
    const walkedAbsent = fresh ? undefined : outputs?.absent
    if (outputs !== undefined)
      clearFolderPlaces(rows, projectDir, workspaceRoot, outputs, accept!, walkedAbsent, aside)
    if (tree !== undefined) {
      await restoreTree(
        ix,
        hash,
        tree,
        treeIno!,
        rows,
        projectDir,
        workspaceRoot,
        verify,
        accept,
        written,
        absentDirs,
        walkedAbsent,
      )
    } else if (
      inline === undefined ||
      !(await restoreInline(
        ix,
        hash,
        inline,
        rows,
        projectDir,
        workspaceRoot,
        accept,
        written,
        absentDirs,
        walkedAbsent,
      ))
    ) {
      const tar = await decodedTar(inline ?? Bun.file(src), hash, ix.artifactCeiling)
      await extractArtifactStream(
        tar,
        projectDir,
        workspaceRoot,
        verify,
        accept,
        workspaceRoot,
        undefined,
        written,
        absentDirs,
      )
    }
    // Keyed by row path: a project output's row drops the `outputs/`.
    const byRow = new Map<string, number>()
    for (const [name, t] of written)
      byRow.set(name.startsWith(WORKSPACE_OUTPUT_PREFIX) ? name : name.slice('outputs/'.length), t)
    ix.localMemo.datedMtimes.set(hash, byRow)
    const dirModes = [...moded, ...narrowedDirs(rows, projectDir, workspaceRoot, absentDirs)].sort(
      (a, b) => b[0].length - a[0].length,
    )
    for (const [dir, mode] of dirModes) await chmod(dir, restoredMode(mode))
    restored = true
  } catch (err) {
    // A UserError here is the extractor naming the tree's fault (an
    // output directory that links out of the project).
    if (
      err instanceof CorruptArtifactError ||
      err instanceof UserError ||
      err instanceof ArtifactVanishedError
    )
      throw err
    // Save and ingest proved every name safe, so one that reads unsafe now is
    // damaged or tampered (a pax record has no header checksum, and the name is
    // judged before the CRC). Corrupt, not a task failure every run.
    if (err instanceof ArchiveSecurityError) throw new CorruptArtifactError(hash, err.message, err)
    // What is on disk, not in the archive: a directory where the entry holds a
    // file, or the reverse. The restore removed what the globs select, so this
    // is a path it left (one the globs do not cover, or an empty directory
    // where a file goes). Named as such, not as a corrupt artifact. A link on
    // the way never lands here.
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'EISDIR' || code === 'ENOTDIR' || code === 'EEXIST' || code === 'ENOTEMPTY') {
      // Bun's message already opens with the code. EEXIST and ENOTDIR are a
      // FILE in a directory's place.
      const msg = (err as Error).message
      const what =
        code === 'EISDIR' || code === 'ENOTEMPTY'
          ? 'a directory stands where the entry holds a file'
          : 'a file stands where the entry needs a directory'
      throw new UserError(
        `restore of ${hash} into ${projectDir} was blocked by what is on disk (${codeFirst(code, msg)}): ${what}. ` +
          `A restore replaces what the output globs select, not this — remove it and re-run.`,
      )
    }
    // A legal name under a destination deep enough to pass PATH_MAX together:
    // the workspace's location is the problem.
    if (code === 'ENAMETOOLONG') {
      throw new UserError(
        `restore of ${hash} into ${projectDir} could not write its outputs (${code}: ${(err as Error).message}). ` +
          `An output path under this directory is longer than the file system allows — move the workspace to a shorter path.`,
      )
    }
    // A tree the process cannot write (another user's `dist/`, a read-only
    // checkout, a full disk): the artifact is intact. A refusal to READ the
    // artifact is the cache directory's.
    if (
      isFsRefusal(err) &&
      code !== 'ENOSPC' &&
      code !== 'EDQUOT' &&
      (err.path === src || (tree !== undefined && inTree(err.path, tree)))
    ) {
      throw new UserError(
        `restore of ${hash} could not read its artifact (${codeFirst(code, err.message)}). ` +
          `Make the cache directory readable by this user, or point cacheDir / --cache-dir at one that is.`,
      )
    }
    // The outputs may be writable while `.vx/tmp/`, where a restore stages, is
    // not.
    if (isFsRefusal(err)) {
      const top = workspaceRoot === undefined ? undefined : stagingRoot(workspaceRoot)
      // A rename out of staging into a directory this user cannot write names
      // the staged path first; staging took that file, so the refusal is the
      // destination's.
      const dest = (err as { dest?: unknown }).dest
      if (
        top !== undefined &&
        code !== 'ENOSPC' &&
        code !== 'EDQUOT' &&
        inTree(err.path, top) &&
        !(typeof dest === 'string' && !inTree(dest, top))
      ) {
        throw new UserError(
          `restore of ${hash} into ${projectDir} could not stage its outputs: restores stage in ${top}, ` +
            `which is not writable (${codeFirst(code, err.message)}). ` +
            `Make it writable by this user (a writable mount or volume over a read-only checkout).`,
        )
      }
      const remedy = isDiskFull(err)
        ? 'Free space on that disk and re-run.'
        : 'Make the declared output paths writable by this user, or stop declaring them as outputs.'
      throw new UserError(
        `restore of ${hash} into ${projectDir} could not write its outputs (${codeFirst(code, err.message)}). ${remedy}`,
      )
    }
    // The process is out of descriptors: the artifact is fine, and
    // calling it corrupt sent the reader after the cache.
    if (isOutOfFds(err)) {
      throw new UserError(
        `restore of ${hash} into ${projectDir} could not open a file (${err.message}) — ${OUT_OF_FDS_HINT}`,
      )
    }
    // The artifact itself is gone: the read names its path (`bytes()`
    // opens it; a staged file's ENOENT names the temp below).
    if (code === 'ENOENT' && (err as NodeJS.ErrnoException).path === src) {
      throw new ArtifactVanishedError(hash)
    }
    // So is a tree a prune or re-save moved aside mid-copy. The tree still in
    // place lacking a file is damage at rest, not a clean that never ran.
    const missing = (err as NodeJS.ErrnoException).path
    if (code === 'ENOENT' && tree !== undefined && inTree(missing, tree)) {
      if (lstatOrAbsent(tree)?.ino !== treeIno) throw new ArtifactVanishedError(hash)
      const rel = path.relative(tree, missing!).split(path.sep).join('/')
      throw new CorruptArtifactError(hash, `${rel} is missing from its stored tree`)
    }
    // A path the restore was laying out, gone: another process removed an
    // output folder as it wrote there (`rm -rf dist`, a `git clean`). Asked
    // again before the entry goes. A
    // rename whose staged file stood names its destination (`destinationGone`).
    const staged = workspaceRoot === undefined ? undefined : stagingRoot(workspaceRoot)
    if (
      code === 'ENOENT' &&
      typeof missing === 'string' &&
      // A rename into it (named by `destinationGone`) or a look at a folder
      // the restore made: other calls failing there (a chmod of a moded
      // folder, a link) are the artifact's.
      ['rename', 'lstat', 'stat'].includes((err as NodeJS.ErrnoException).syscall ?? '') &&
      !inTree(missing, ix.cacheDir) &&
      // An output folder that is a link to nowhere fails every run: its own.
      lstatOrAbsent(path.dirname(missing))?.isSymbolicLink() !== true &&
      !inTree(missing, ix.artifactDir) &&
      !(ix.storeDir !== undefined && inTree(missing, ix.storeDir)) &&
      !(staged !== undefined && inTree(missing, staged)) &&
      !missing.split(path.sep).some((part) => part.startsWith('.vx-tmp-')) &&
      (inTree(missing, projectDir) ||
        (workspaceRoot !== undefined && inTree(missing, workspaceRoot)))
    )
      throw new OutputPathGoneError(hash, err)
    // A file the restore just staged is gone before its commit: another process
    // cleaned the same outputs (a `vx watch` beside a `vx run`). The artifact
    // is intact; the tree was not ours alone.
    if (code === 'ENOENT' && /\.vx-tmp-|[\\/]\.vx[\\/]tmp[\\/]/.test((err as Error).message)) {
      throw new UserError(
        `restore of ${hash} into ${projectDir} was interrupted: a file it had just written vanished (${(err as Error).message}). ` +
          `Another vx run is using this workspace — re-run once it is done.`,
      )
    }
    throw new CorruptArtifactError(hash, 'artifact is not a readable archive', err)
  } finally {
    settleAside(aside, restored)
    endExtract()
  }
}
