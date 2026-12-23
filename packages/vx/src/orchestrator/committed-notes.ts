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
  lstatSync,
  lutimesSync,
  mkdirSync,
  readdirSync,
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
import { warnOf } from '../report/index.js'
import { firstThree, LAID_DATE_S, lstatOrAbsent, relPosix, xxh3hex } from '../util/index.js'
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
  /**
   * First changed while a command ran that had left it alone before: maybe a
   * user's save. `new`: no pass here says what the command leaves alone.
   */
  readonly unsure?: true | 'new'
}

/** What a command found of a committed output, noted before it starts. */
interface Found {
  /** `ino:ctime` before it. */
  readonly at: string
  readonly start?: OwnStart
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

const runningIn = (root: string): string => path.join(dirOf(root), 'running')
const runningOf = (root: string, taskId: string): string =>
  path.join(runningIn(root), xxh3hex(taskId))

/**
 * Notes what `taskId`'s command is about to find of its committed outputs. A
 * vx killed with it (out of memory) notes nothing after, and what the command
 * had written would read as a user's edit: one that adds added twice.
 */
export function noteRunning(
  root: string,
  taskId: string,
  starts: ReadonlyMap<string, { at: string | undefined; own: OwnStart | undefined }>,
): void {
  const found = [...starts].flatMap(([abs, { at, own }]): [string, Found][] =>
    at === undefined
      ? []
      : [[relPosix(root, abs), { at, ...(own === undefined ? {} : { start: own }) }]],
  )
  if (found.length === 0) return
  try {
    mkdirSync(runningIn(root), { recursive: true })
    writeFileSync(runningOf(root, taskId), JSON.stringify(found))
  } catch {
    // A tree vx cannot write.
  }
}

/**
 * `files`, `taskId`'s committed outputs, are noted as they are now, by its run
 * or by a hit. A note another task left on one (killed, then renamed) goes too.
 */
export function dropRunning(root: string, taskId: string, files: Iterable<string>): void {
  rmSync(runningOf(root, taskId), { force: true })
  const killed = killedRuns(root)
  if (killed.size === 0) return
  const rels = new Set([...files].map((f) => relPosix(root, f)))
  for (const file of new Set([...killed].flatMap(([rel, k]) => (rels.has(rel) ? k.files : [])))) {
    const rest = foundIn(file).filter(([rel]) => !rels.has(rel))
    try {
      if (rest.length === 0) rmSync(file, { force: true })
      else {
        // Renamed in: half written, it would say nothing of the rest.
        const temp = path.join(dirOf(root), `${path.basename(file)}.${process.pid}`)
        writeFileSync(temp, JSON.stringify(rest))
        renameSync(temp, file)
      }
    } catch {
      // A tree vx cannot write, or a full disk: the note stays as it was.
    }
  }
}

/** What the running note `file` says; nothing for one half written, killed before its command. */
function foundIn(file: string): [string, Found][] {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as [string, Found][]
  } catch {
    return []
  }
}

/** What killed commands found, by workspace-relative path. */
function killedRuns(root: string): ReadonlyMap<string, Found & { files: string[] }> {
  const out = new Map<string, Found & { files: string[] }>()
  let names: string[] = []
  try {
    names = readdirSync(runningIn(root))
  } catch {
    // None was ever noted.
  }
  for (const name of names) {
    const file = path.join(runningIn(root), name)
    for (const [rel, f] of foundIn(file))
      out.set(rel, { ...f, files: [...(out.get(rel)?.files ?? []), file] })
  }
  return out
}

/** The note on `abs`, unmoved since. */
export function noteAt(root: string, abs: string, st: Stats): Note | undefined {
  const note = read(root, relPosix(root, abs))
  return note?.at === identityOf(st) ? note : undefined
}

/** Notes that `files` (absolute), as they are now, were left by a task that started from `start` (absent: git's). */
export function noteCommitted(
  root: string,
  files: readonly { abs: string; start?: OwnStart | undefined; unsure?: Note['unsure'] }[],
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
        ...(unsure !== undefined && read(root, rel) === undefined ? { unsure } : {}),
      }
      writeFileSync(noteOf(root, rel), JSON.stringify(note))
      if (start === undefined) rmSync(copyOf(root, rel), { force: true })
    }
  } catch {
    // A tree vx cannot write: the next key folds the bytes, as without a note.
  }
}

/** What says `f`'s bytes are a task's: a note on them, or a killed command that found others. */
function heldNote(
  root: string,
  f: NoteProbe,
  killed: ReadonlyMap<string, Found>,
): Pick<Note, 'start'> | undefined {
  const note = read(root, f.rel)
  try {
    if (note?.at === identityOf(f)) return note
    if (note !== undefined && note.bytes === bytesOf(path.join(root, f.rel))) return note
  } catch {
    return undefined
  }
  const found = killed.get(f.rel)
  return found === undefined || found.at === identityOf(f) ? undefined : found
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
  const killed = killedRuns(root)
  for (const f of files) {
    const note = heldNote(root, f, killed)
    if (note === undefined) continue
    // Git's version moved since a user's edit was the start: forward (staged,
    // committed) it may hold that edit, back (unstaged, stashed, reset) it does
    // not. Its bytes are keyed then, and nothing is written over them.
    if (note.start !== undefined && (note.start.git ?? f.oid) !== f.oid) continue
    const own = note.start !== undefined && lstatOrAbsent(copyOf(root, f.rel)) !== undefined
    out.set(f.rel, own ? note.start?.id : undefined)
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
  const { run } = args
  const git = run.gitFilesCache!
  const oid = git.stagedOids.get(abs)
  if (held !== undefined)
    return oid === held && !git.isFiltered(abs)
      ? undefined
      : { id: held, ...(oid === undefined ? {} : { git: oid }) }
  // Laid in this run by a hit, or by a task this one adds to.
  const note = noteAt(run.workspaceRoot, abs, st)
  if (note !== undefined && (note.start?.git ?? oid) === oid) return note.start
  // Committed since, or never changed: git's version is what it starts from.
  if (oid === undefined && st.ctimeMs < run.runStartedAtMs && git.cleanAtListing(abs))
    return undefined
  if (note !== undefined && oid === undefined) return note.start
  // Changed by a user, before the run or while the task waited, or a file
  // git's version is not the bytes of (Git LFS): the next run starts from it
  // too, and never writes git's version over it.
  const id = await run.cache.memo.hashFile(abs)
  keepStart(run.workspaceRoot, abs)
  return { id, ...(oid === undefined ? {} : { git: oid }) }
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

export interface Unsure {
  readonly abs: string
  /** The copy, workspace-relative. */
  readonly kept: string
  readonly why: true | 'new' | 'killed'
}

/**
 * Before `files` are written over: a copy of each whose bytes may be a user's
 * (`Note.unsure`), or were written by a killed command or after it.
 */
export function keepUnsure(root: string, files: Iterable<string>): Unsure[] {
  const out: Unsure[] = []
  const killed = killedRuns(root)
  for (const abs of files) {
    const st = lstatOrAbsent(abs)
    if (st === undefined) continue
    const rel = relPosix(root, abs)
    const note = read(root, rel)
    const known = note !== undefined && (note.at === identityOf(st) || note.bytes === bytesOf(abs))
    const why = !known && killed.has(rel) ? 'killed' : note?.unsure
    if (why !== undefined) out.push({ abs, kept: keepReplaced(root, abs), why })
  }
  return out
}

/**
 * Names the copies `keepUnsure` made of what a user typed: of a file the
 * command left alone since (`alone`), or one a killed run may have written. A
 * file the command wrote again held a build's bytes.
 */
export function settleUnsure(
  args: ExecuteArgs,
  kept: readonly Unsure[],
  alone: (k: Unsure) => boolean,
): void {
  const typed = kept.filter((k) => k.why === 'killed' || alone(k))
  for (const k of kept)
    if (k.why === 'new' && !typed.includes(k))
      rmSync(path.join(args.run.workspaceRoot, k.kept), { force: true })
  sayReplaced(args, typed)
}

function sayReplaced(args: ExecuteArgs, kept: readonly Unsure[]): void {
  for (const [some, what] of [
    [kept.filter((k) => k.why !== 'killed'), 'changed during its last run for the first time'],
    [kept.filter((k) => k.why === 'killed'), 'changed during or after a run that was killed'],
  ] as const)
    if (some.length > 0)
      warnOf(args.log)(
        `[vx] ${args.node.id}: ${some.length === 1 ? 'a committed output' : `${some.length} committed outputs`} ${what}; ` +
          `what it held is kept: ${firstThree(some.map((k) => k.kept))}`,
      )
}

/** Whether a user's edit is kept that `abs`'s command starts from. */
export const hasStart = (root: string, abs: string): boolean =>
  lstatOrAbsent(copyOf(root, relPosix(root, abs))) !== undefined

/** Keeps `from` as what `abs` held before vx wrote it, where no later copy replaces it; answers where. */
export function keepReplaced(root: string, abs: string, from = abs): string {
  const to = path.join(dirOf(root), 'replaced', relPosix(root, abs))
  for (let n = 1; ; n++) {
    const at = n === 1 ? to : `${to}.${n}`
    if (lstatOrAbsent(at) !== undefined) continue
    mkdirSync(path.dirname(at), { recursive: true })
    // No second name: that moves the ctime by which its bytes are told a task's.
    copyAs(from, at)
    return relPosix(root, at)
  }
}

/** The committed outputs (workspace-relative) `taskId`'s last pass here left as it found them; undefined before one. */
export function leftAlone(root: string, taskId: string): ReadonlySet<string> | undefined {
  try {
    return new Set(JSON.parse(readFileSync(leftOf(root, taskId), 'utf8')) as string[])
  } catch {
    return undefined
  }
}

export function noteLeftAlone(root: string, taskId: string, rels: readonly string[]): void {
  // It started from git's version and was left so: that save was a user's.
  for (const rel of rels)
    if (read(root, rel)?.unsure !== undefined) rmSync(noteOf(root, rel), { force: true })
  const file = leftOf(root, taskId)
  const text = JSON.stringify(rels.toSorted())
  try {
    if (lstatOrAbsent(file) !== undefined && readFileSync(file, 'utf8') === text) return
    mkdirSync(dirOf(root), { recursive: true })
    writeFileSync(file, text)
  } catch {
    // A tree vx cannot write.
  }
}
