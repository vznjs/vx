// A committed file under a task's outputs is keyed by what its command
// starts from while its bytes are the task's own (`heldOutputs`), and a miss
// writes that back first. Whose bytes they are, a run notes: one small file
// for each such file it wrote, under `.vx/cache`, beside the stamps' store
// and not in it. The note names the inode and ctime it left, and the bytes,
// as a `git stash pop`, a copied checkout or a `touch` moves the first two and
// leaves the third.
//
// Most start from what git holds. One that a user had edited starts from
// that edit, which git does not have: the note names it and a copy is kept.
// Without it the next key folded the build's own bytes, and a command that
// adds to its file added to it again on every run.

import {
  chmodSync,
  constants,
  copyFileSync,
  linkSync,
  lstatSync,
  lutimesSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  type Stats,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { indexOids } from '../cache/index.js'
import { LAID_DATE_S, lstatOrAbsent, relPosix, xxh3hex } from '../util/index.js'
import type { ExecuteArgs } from './execute-task.js'

const dirOf = (root: string): string => path.join(root, '.vx', 'cache', 'committed')
const noteOf = (root: string, rel: string): string => path.join(dirOf(root), xxh3hex(rel))
const copyOf = (root: string, rel: string): string => `${noteOf(root, rel)}.start`
const leftOf = (root: string, taskId: string): string => `${noteOf(root, taskId)}.left`

/** The edit of a user a command started from: its identity as a key folds it, and what git held then. */
export interface OwnStart {
  readonly id: string
  /** Absent: git trusts the file's version in no run (a filter, a weakened stat), and could not say. */
  readonly git?: string
}

interface Note {
  /** `ino:ctime` as the run left it. */
  readonly at: string
  readonly bytes: string
  readonly start?: OwnStart
  /** First changed while a command ran that had left it alone before: maybe a user's save. */
  readonly unsure?: true
}

/** A changed tracked file the notes are asked about. */
export interface NoteProbe {
  /** Workspace-relative, POSIX. */
  readonly rel: string
  readonly ino: number
  readonly ctimeMs: number
  readonly oid: string
}

export const identityOf = (st: { ino: number; ctimeMs: number }): string =>
  `${st.ino}:${Math.floor(st.ctimeMs)}`

export const isFileOrLink = (st: Stats): boolean => st.isFile() || st.isSymbolicLink()

const bytesOf = (abs: string): string =>
  lstatSync(abs).isSymbolicLink()
    ? `link ${xxh3hex(readlinkSync(abs))}`
    : xxh3hex(readFileSync(abs))

function read(root: string, rel: string): Note | undefined {
  try {
    return JSON.parse(readFileSync(noteOf(root, rel), 'utf8')) as Note
  } catch {
    // None, or one an older vx wrote.
    return undefined
  }
}

/** The note on `abs`, unmoved since. */
export function noteAt(root: string, abs: string, st: Stats): Note | undefined {
  const note = read(root, relPosix(root, abs))
  return note?.at === identityOf(st) ? note : undefined
}

/** Notes that `files` (absolute), as they are now, were left by a task that started from `start` (absent: git's). */
export function noteCommitted(
  root: string,
  files: readonly { abs: string; start?: OwnStart | undefined; unsure?: boolean }[],
): void {
  if (files.length === 0) return
  try {
    mkdirSync(dirOf(root), { recursive: true })
    const unknown = files.filter((f) => f.start !== undefined && f.start.git === undefined)
    const oids = indexOids(
      root,
      unknown.map((f) => f.abs),
    )
    for (const { abs, start: from, unsure } of files) {
      const git = from?.git ?? oids.get(abs)
      const start = from === undefined ? from : { id: from.id, ...(git ? { git } : {}) }
      const st = lstatOrAbsent(abs)
      if (st === undefined || !isFileOrLink(st)) continue
      const rel = relPosix(root, abs)
      const note: Note = {
        at: identityOf(st),
        bytes: bytesOf(abs),
        ...(start === undefined ? {} : { start }),
        ...(unsure === true && read(root, rel) === undefined ? { unsure } : {}),
      }
      writeFileSync(noteOf(root, rel), JSON.stringify(note))
      if (start === undefined) rmSync(copyOf(root, rel), { force: true })
    }
  } catch {
    // A tree vx cannot write: the next key folds the bytes, as without a note.
  }
}

/**
 * The ones of `files` whose bytes a run noted as a task's: their own start's
 * identity, or undefined where the task starts from what git holds.
 */
export function notedCommitted(
  root: string,
  files: readonly NoteProbe[],
): Map<string, string | undefined> {
  const out = new Map<string, string | undefined>()
  if (files.length === 0 || lstatOrAbsent(dirOf(root)) === undefined) return out
  for (const f of files) {
    const note = read(root, f.rel)
    if (note === undefined) continue
    try {
      if (note.at !== identityOf(f) && note.bytes !== bytesOf(path.join(root, f.rel))) continue
    } catch {
      continue
    }
    // Staged or committed since, git's version is the newer start.
    const own =
      note.start !== undefined &&
      (note.start.git ?? f.oid) === f.oid &&
      lstatOrAbsent(copyOf(root, f.rel)) !== undefined
    out.set(f.rel, own ? note.start.id : undefined)
  }
  return out
}

/** The user's edit a command, or the run a hit replays, starts from in `abs`: undefined for git's version. */
export async function ownStart(
  args: ExecuteArgs,
  abs: string,
  st: Stats,
  held: string | undefined,
): Promise<OwnStart | undefined> {
  const { run, node } = args
  const git = run.gitFilesCache!
  const oid = git.stagedOids.get(abs)
  if (held !== undefined)
    return oid === held && !git.isFiltered(abs)
      ? undefined
      : { id: held, ...(oid === undefined ? {} : { git: oid }) }
  // Laid in this run by a hit, or by a task this one adds to.
  const note = noteAt(run.workspaceRoot, abs, st)
  if (note !== undefined) return note.start
  const known = oid ?? git.oidsFor(node.projectDir)?.get(abs)
  if (oid === undefined && known !== undefined && st.ctimeMs < run.runStartedAtMs) return undefined
  // Changed by a user, before the run or while the task waited, or a file
  // git's version is not the bytes of (Git LFS): the next run starts from it
  // too, and never writes git's version over it.
  const id = await run.cache.memo.hashFile(abs)
  keepStart(run.workspaceRoot, abs)
  return { id, ...(known === undefined ? {} : { git: known }) }
}

/** `from`, a file with its mode or a link, copied to `to`, which is not there. */
function copyAs(from: string, to: string): void {
  const st = lstatSync(from)
  if (st.isSymbolicLink()) return symlinkSync(readlinkSync(from), to)
  copyFileSync(from, to, constants.COPYFILE_FICLONE)
  chmodSync(to, st.mode & 0o7777)
}

/** Copies a user's edit aside before the command that starts from it. */
function keepStart(root: string, abs: string): void {
  try {
    mkdirSync(dirOf(root), { recursive: true })
    const to = copyOf(root, relPosix(root, abs))
    rmSync(to, { force: true })
    copyAs(abs, to)
  } catch {
    // Not kept: the next run starts from what git holds, or keys its bytes.
  }
}

/**
 * Lays the start kept for `abs` over what the task left, dated before every
 * input: `make` judges by file times, and a start written now read as built.
 */
export function layStart(root: string, abs: string): void {
  const from = copyOf(root, relPosix(root, abs))
  const temp = `${abs}.vx-${process.pid}-${Date.now().toString(36)}`
  try {
    mkdirSync(path.dirname(abs), { recursive: true })
    copyAs(from, temp)
    lutimesSync(temp, LAID_DATE_S, LAID_DATE_S)
    renameSync(temp, abs)
  } catch (err) {
    rmSync(temp, { force: true })
    throw err
  }
}

/**
 * Before `abs` is written over: where its bytes went (workspace-relative),
 * if they may be a user's (`Note.unsure`).
 */
export function keepUnsure(root: string, abs: string): string | undefined {
  const rel = relPosix(root, abs)
  if (read(root, rel)?.unsure !== true || lstatOrAbsent(abs) === undefined) return undefined
  return keepReplaced(root, abs)
}

/** Keeps `from` as what `abs` held before vx wrote it, where no later copy replaces it; answers where. */
export function keepReplaced(root: string, abs: string, from = abs): string {
  const to = path.join(dirOf(root), 'replaced', relPosix(root, abs))
  for (let n = 1; ; n++) {
    const at = n === 1 ? to : `${to}.${n}`
    if (lstatOrAbsent(at) !== undefined) continue
    mkdirSync(path.dirname(at), { recursive: true })
    try {
      linkSync(from, at)
    } catch {
      copyAs(from, at)
    }
    return relPosix(root, at)
  }
}

/** The committed outputs (workspace-relative) `taskId`'s last pass here left as it found them. */
export function leftAlone(root: string, taskId: string): ReadonlySet<string> {
  try {
    return new Set(JSON.parse(readFileSync(leftOf(root, taskId), 'utf8')) as string[])
  } catch {
    return new Set()
  }
}

export function noteLeftAlone(root: string, taskId: string, rels: readonly string[]): void {
  // It started from git's version and was left so: that save was a user's.
  for (const rel of rels)
    if (read(root, rel)?.unsure === true) rmSync(noteOf(root, rel), { force: true })
  const file = leftOf(root, taskId)
  const text = JSON.stringify(rels.toSorted())
  try {
    if ((lstatOrAbsent(file) === undefined ? '[]' : readFileSync(file, 'utf8')) === text) return
    mkdirSync(dirOf(root), { recursive: true })
    writeFileSync(file, text)
  } catch {
    // A tree vx cannot write.
  }
}
