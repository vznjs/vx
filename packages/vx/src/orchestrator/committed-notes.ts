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
  closeSync,
  constants,
  copyFileSync,
  fsyncSync,
  lstatSync,
  lutimesSync,
  mkdirSync,
  openSync,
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
import { type GitFilesCache, indexOids, storedOids, writeBlobsTo } from '../cache/index.js'
import { stampGrainMs } from '../memo/index.js'
import { warnOf } from '../report/index.js'
import {
  firstThree,
  LAID_DATE_S,
  lstatOrAbsent,
  relPosix,
  replaceSeen,
  type Seen,
  xxh3hex,
} from '../util/index.js'
import type { ExecuteArgs } from './execute-task.js'

const dirOf = (root: string): string => path.join(root, '.vx', 'cache', 'committed')
const noteOf = (root: string, rel: string): string => path.join(dirOf(root), xxh3hex(rel))
const copyOf = (root: string, rel: string): string => `${noteOf(root, rel)}.start`
const leftOf = (root: string, taskId: string): string => `${noteOf(root, taskId)}.left`
const removedOf = (root: string, taskId: string): string => `${noteOf(root, taskId)}.removed`
const goneOf = (root: string, taskId: string): string => `${noteOf(root, taskId)}.gone`
const wipedOf = (root: string, taskId: string): string => `${noteOf(root, taskId)}.wiped`

/** The edit of a user a command started from: its identity as a key folds it, and what git held then. */
export interface OwnStart {
  readonly id: string
  /** Absent: git trusts the file's version in no run (a filter, a weakened stat), and could not say. */
  readonly git?: string
  /** The bytes of its kept copy, once noted. */
  readonly kept?: string
}

interface Note {
  /** `ino:ctime` as the run left it. */
  readonly at: string
  readonly bytes: string
  readonly start?: OwnStart
  /** Git's version the command started from, where no edit was; absent where git trusts the file in no run. */
  readonly git?: string
  /**
   * First changed while a command ran that had left it alone before: maybe a
   * user's save. `new`: no pass here says what the command leaves alone.
   */
  readonly unsure?: true | 'new'
  /** No command was seen to write it here: this task leaves it alone, or a hit laid it. */
  readonly left?: true
  /** `bytes` as git names them: one of a commit is told from a user's by it. */
  readonly blob?: string
  readonly made?: Made
  /** A hit left other bytes lie here since (git put the file back): the task's last pass wrote none of this. */
  readonly undone?: true
}

/**
 * Bytes a task made here before: git holding them since (staged, committed)
 * makes them no user's edit once that is undone. Only of a task whose outputs
 * are cleared: a tool that keeps them finds all as they are.
 */
interface Made {
  readonly bytes: string
  /**
   * The versions of git's it was made over, by this task alone: each start was
   * what it had made before. A line of a user's in one of them is in all after
   * it, so a version older than that is no start for the next command.
   */
  readonly over: readonly string[]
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

/** The bytes of a file, or where a link leads; undefined when it cannot be read. */
export function digestOf(abs: string): string | undefined {
  try {
    return bytesOf(abs)
  } catch {
    return undefined
  }
}

/** The bytes of the user's edit kept for `rel`; undefined where none is. */
function keptBytes(root: string, rel: string): string | undefined {
  try {
    return bytesOf(copyOf(root, rel))
  } catch {
    return undefined
  }
}

/**
 * Whether the edit `note` says the command started from is still kept as it
 * was. A power cut can take the copy's bytes and leave the note: laid, it put
 * zeros over the user's text.
 */
function startHeld(root: string, rel: string, note: Pick<Note, 'start'>): boolean {
  if (note.start === undefined) return true
  const kept = keptBytes(root, rel)
  return kept !== undefined && (note.start.kept ?? kept) === kept
}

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

/**
 * Whether git wrote a committed output under `taskId`'s last run for `key` too:
 * a command that itself runs `git add` looks the same as a checkout beside it,
 * and refused each time it would never be cached. The first time is noted.
 */
export function gitWroteAgain(root: string, taskId: string, key: string): boolean {
  const file = `${noteOf(root, taskId)}.git`
  try {
    if (readFileSync(file, 'utf8') === key) return true
  } catch {
    // Never yet.
  }
  try {
    mkdirSync(dirOf(root), { recursive: true })
    writeFileSync(file, key)
  } catch {
    // A tree vx cannot write.
  }
  return false
}

/** A run git left alone: only a second time in a row says that the command itself runs git. */
export function gitLeftAlone(root: string, taskId: string): void {
  rmSync(`${noteOf(root, taskId)}.git`, { force: true })
}

/**
 * Whether the file at `abs` is still the one noted. A whole-second ctime is
 * the same for a save made later in that second: the bytes tell.
 */
function isAsNoted(note: Note, abs: string, st: Parameters<typeof identityOf>[0]): boolean {
  if (note.at !== identityOf(st)) return false
  if (stampGrainMs(st.ctimeMs) === 0) return true
  try {
    return note.bytes === bytesOf(abs)
  } catch {
    return false
  }
}

/** The note on `abs`, unmoved since. */
export function noteAt(
  root: string,
  abs: string,
  st: Parameters<typeof identityOf>[0],
): Note | undefined {
  const rel = relPosix(root, abs)
  const note = read(root, rel)
  return note !== undefined && isAsNoted(note, abs, st) && startHeld(root, rel, note)
    ? note
    : undefined
}

/** vx dated `abs` anew, which lay as `was`: a note on it holds still, or the next run took it for a user's edit. */
export function followNote(root: string, abs: string, was: Parameters<typeof identityOf>[0]): void {
  const note = noteAt(root, abs, was)
  const st = note === undefined ? undefined : lstatOrAbsent(abs)
  if (st === undefined) return
  try {
    writeFileSync(
      noteOf(root, relPosix(root, abs)),
      JSON.stringify({ ...note, at: identityOf(st) }),
    )
  } catch {
    // A tree vx cannot write.
  }
}

/** `note` names the file as it is now, where the file still holds the note's bytes. */
function redate(root: string, rel: string, note: Note): void {
  const abs = path.join(root, rel)
  const st = lstatOrAbsent(abs)
  if (st === undefined || isAsNoted(note, abs, st)) return
  try {
    if (note.bytes !== bytesOf(abs)) return
    writeFileSync(noteOf(root, rel), JSON.stringify({ ...note, at: identityOf(st) }))
  } catch {
    // A tree vx cannot write.
  }
}

/** A hit left `abs` as it lay: a note of other bytes than those is of a build git undid. */
export function noteUndone(root: string, abs: string): void {
  const rel = relPosix(root, abs)
  const note = read(root, rel)
  if (note === undefined || note.undone === true) return
  try {
    if (note.bytes === bytesOf(abs)) return
    writeFileSync(noteOf(root, rel), JSON.stringify({ ...note, undone: true }))
  } catch {
    // A tree vx cannot write.
  }
}

/** The note on `abs`, whose bytes it holds again (`git stash pop`), where git still holds what the note says. */
export function noteOfBytes(root: string, abs: string, oid: string | undefined): Note | undefined {
  const rel = relPosix(root, abs)
  const note = read(root, rel)
  if (note === undefined || (note.start ?? note).git !== oid || !startHeld(root, rel, note))
    return undefined
  try {
    return note.bytes === bytesOf(abs) ? note : undefined
  } catch {
    return undefined
  }
}

/** Notes that `files` (absolute), as they are now, were left by a task that started from `start` (absent: git's). */
export function noteCommitted(
  root: string,
  files: readonly {
    abs: string
    start?: OwnStart | undefined
    /** Git's version its command started from, where it had no other start: its index may be another now. */
    git?: string | undefined
    unsure?: Note['unsure']
    /** Not written by a command now: `true` where one ran and left it alone, `'laid'` by a hit. */
    left?: true | 'laid'
    /** `ino:ctime` as it was judged: one saved over since holds a user's bytes, and gets no note. */
    seen?: string
    /** Git laid another version of it while the command ran, which wrote on: that version is its start. */
    moved?: boolean
    /** `Note.made`, where its note is gone. */
    made?: Made | undefined
  }[],
  git: GitFilesCache | undefined,
  /** The task's outputs are cleared before it runs, and it alone writes them (`Note.made`). */
  clears = false,
): void {
  if (files.length === 0) return
  try {
    mkdirSync(dirOf(root), { recursive: true })
    const known = (f: (typeof files)[number]): string | undefined =>
      f.moved === true
        ? undefined
        : (f.start?.git ?? f.git ?? git?.stagedOids.get(f.abs) ?? git?.cleanAtListing(f.abs))
    const oids = indexOids(
      root,
      files.filter((f) => known(f) === undefined).map((f) => f.abs),
    )
    for (const f of files) {
      const { abs, start: from, unsure, left } = f
      const at = known(f) ?? oids.get(abs)
      const kept = from && (from.kept ?? keptBytes(root, relPosix(root, abs)))
      const rel = relPosix(root, abs)
      const was = read(root, rel)
      const before = clears ? (f.made ?? madeBefore(was, at)) : undefined
      const start =
        // Staged as this task made it: git's version, and no edit of a user's.
        from === undefined || (before !== undefined && before.bytes === kept && from.id === at)
          ? undefined
          : { id: from.id, ...(at ? { git: at } : {}), ...(kept ? { kept } : {}) }
      const st = lstatOrAbsent(abs)
      if (st === undefined || !isFileOrLink(st)) continue
      if (f.seen !== undefined && f.seen !== identityOf(st)) {
        rmSync(noteOf(root, rel), { force: true })
        continue
      }
      const unwritten = was === undefined || was.left === true || left === true
      // Changed twice in a row, it may be saves still: one more pass tells.
      const bytes = bytesOf(abs)
      // Left alone with the very bytes that are in doubt (`git stash pop`): they still are.
      const still = left === true && was?.bytes === bytes ? was.unsure : undefined
      // Popped while the command ran, the same: it did not write them a second time.
      const popped = (): boolean =>
        was?.unsure === 'new' && was.bytes === bytes && git?.indexMoved() === true
      const doubted = still === true
      const doubt =
        doubted || (unwritten ? unsure : was.unsure === true || popped() ? 'new' : undefined)
      const made =
        !clears || start !== undefined
          ? undefined
          : left === 'laid'
            ? { bytes, over: [...(before?.over ?? []), ...(at === undefined ? [] : [at])] }
            : before
      const blob = clears && start === undefined && at !== undefined ? blobOf(abs, at) : undefined
      const note: Note = {
        at: identityOf(st),
        bytes,
        ...(blob === undefined ? {} : { blob }),
        ...(made === undefined ? {} : { made }),
        ...(start !== undefined ? { start } : at ? { git: at } : {}),
        ...(left !== undefined && unwritten && !doubted
          ? // Of a first build here, it may be the command's work too: the next one
            // starts without it, and names a copy where the command leaves it so.
            { left: true, ...(still === undefined ? {} : { unsure: still }) }
          : doubt !== undefined
            ? { unsure: doubt }
            : {}),
      }
      writeFileSync(noteOf(root, rel), JSON.stringify(note))
      if (start === undefined) rmSync(copyOf(root, rel), { force: true })
    }
  } catch {
    // A tree vx cannot write: the next key folds the bytes, as without a note.
  }
}

/** The `made` of a note after `was`, whose command started from git's `at`; `same`: which holds what `was` tells of. */
function madeBefore(was: Note | undefined, at: string | undefined, same = false): Made | undefined {
  if (was === undefined || was.git === at) return was?.made
  // An edit of a user's went into it, or git's version is of a user's commit.
  if (was.start !== undefined || was.unsure === true || at === undefined) return undefined
  if (was.left === true) return was.made?.bytes === was.bytes ? was.made : undefined
  if (!same && was.blob !== oidOf(at)) return undefined
  return {
    bytes: was.bytes,
    over: [...(was.made?.over ?? []), ...(was.git === undefined ? [] : [was.git])].slice(
      -MOST_OVER,
    ),
  }
}

/** How many of git's versions a note names: a commit after each build adds one. */
const MOST_OVER = 50

const oidOf = (held: string): string => held.slice(held.indexOf(':') + 1)

/** What git calls the bytes `abs` holds, where no filter changes them; as long as `like`. */
function blobOf(abs: string, like: string): string {
  const link = lstatSync(abs).isSymbolicLink()
  const bytes = link ? Buffer.from(readlinkSync(abs)) : readFileSync(abs)
  return new Bun.CryptoHasher(oidOf(like).length === 64 ? 'sha256' : 'sha1')
    .update(`blob ${bytes.byteLength}\0`)
    .update(bytes)
    .digest('hex')
}

/**
 * Whether a power cut took the bytes of the note on `f` (ext4 keeps the size
 * and dates, and zeros), and the file's last ones with them: what lies there
 * is still no user's edit.
 */
function lostNote(root: string, f: NoteProbe): boolean {
  const file = noteOf(root, f.rel)
  const st = lstatOrAbsent(file)
  return st !== undefined && Math.floor(st.ctimeMs) >= Math.floor(f.ctimeMs) && isZeros(file)
}

const isZeros = (file: string): boolean => readFileSync(file).every((b) => b === 0)

/**
 * What a task whose note is lost started from: the edit kept, else what git
 * holds. Neither where the cut took the copy too: the file holds the edit.
 */
function lostStart(root: string, f: NoteProbe): Pick<Note, 'start' | 'git'> | undefined {
  const kept = keptBytes(root, f.rel)
  if (kept === undefined) return { git: f.oid }
  if (isZeros(copyOf(root, f.rel))) return undefined
  return { start: { id: `kept ${kept}`, git: f.oid, kept } }
}

/** Whether the kept start of `abs` is git's `oid` itself: saved within its listing's grain, nothing vouched for it. */
export async function keptIsGits(args: ExecuteArgs, abs: string, oid: string): Promise<boolean> {
  const { cache, workspaceRoot } = args.run
  const copy = copyOf(workspaceRoot, relPosix(workspaceRoot, abs))
  return (await cache.memo.hashFile(copy).catch(() => null)) === oid
}

/** The start of the user's kept for `abs`, by the id it is keyed as. */
export function keptStart(root: string, abs: string): string | undefined {
  const kept = keptBytes(root, relPosix(root, abs))
  return kept === undefined ? undefined : `kept ${kept}`
}

/** What says `f`'s bytes are a task's: a note on them, or a killed command that found others. */
function heldNote(
  root: string,
  f: NoteProbe,
  killed: ReadonlyMap<string, Found>,
): Pick<Note, 'start' | 'git'> | undefined {
  const note = read(root, f.rel)
  try {
    if (note !== undefined && isAsNoted(note, path.join(root, f.rel), f)) return note
    if (note !== undefined && note.bytes === bytesOf(path.join(root, f.rel))) return note
    if (note === undefined && lostNote(root, f)) return lostStart(root, f)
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
  /** Filled with the ones git holds another version of since their note. */
  moved?: Set<string>,
): Map<string, string | undefined> {
  const out = new Map<string, string | undefined>()
  if (files.length === 0 || lstatOrAbsent(dirOf(root)) === undefined) return out
  const killed = killedRuns(root)
  const old = new Map<string, { f: NoteProbe; note: Note }>()
  const notes = files.flatMap((f) => {
    const note = heldNote(root, f, killed)
    return note === undefined ? [] : [{ f, note }]
  })
  const otherNow = ({ f, note }: (typeof notes)[number]): boolean =>
    ((note.start ?? note).git ?? f.oid) !== f.oid
  const results = heldByGit(
    new Map(notes.filter(otherNow).map(({ f }) => [path.join(root, f.rel), f.oid])),
  )
  for (const { f, note } of notes) {
    // Git holds another version since the command started. The result itself,
    // staged or committed: its bytes are keyed, and the next command starts from
    // them. Any other (that was undone, or a part staged): what the command
    // started from stays the start, the kept edit or git's version of then.
    if (otherNow({ f, note })) {
      if (results.has(path.join(root, f.rel))) {
        moved?.add(f.rel)
        continue
      }
      if (note.start === undefined) {
        const { left, made, bytes } = note as Partial<Note>
        if (left === true && made?.bytes === bytes && made!.over.includes(f.oid))
          startFromGit(root, f, note as Note, out)
        else if (bytes !== undefined && left !== true)
          old.set(path.join(root, f.rel), { f, note: note as Note })
        else moved?.add(f.rel)
        continue
      }
    }
    // Its edit not kept, its bytes are all that is left of it.
    if (!startHeld(root, f.rel, note)) {
      moved?.add(f.rel)
      continue
    }
    out.set(f.rel, note.start?.id)
  }
  if (old.size === 0) return out
  try {
    writeBlobsTo(new Map([...old].map(([abs, { note }]) => [abs, note.git!])), (abs) =>
      copyOf(root, old.get(abs)!.f.rel),
    )
    for (const { f, note } of old.values()) {
      if (note.made?.over.includes(f.oid) === true && note.made.bytes === keptBytes(root, f.rel)) {
        rmSync(copyOf(root, f.rel), { force: true })
        startFromGit(root, f, note, out)
        continue
      }
      const { git: id, ...rest } = note
      const start = { id: id!, git: f.oid }
      writeFileSync(noteOf(root, f.rel), JSON.stringify({ ...rest, start }))
      out.set(f.rel, id)
    }
  } catch {
    // Git no longer has one: the files' bytes are keyed.
    for (const { f } of old.values()) if (!out.has(f.rel)) moved?.add(f.rel)
  }
  return out
}

/** The version `note` tells of was the task's own, undone in git since: its command starts from git's now. */
function startFromGit(
  root: string,
  f: NoteProbe,
  note: Note,
  out: Map<string, string | undefined>,
): void {
  const { left: _, made, ...rest } = note
  const over = made!.over.slice(0, made!.over.indexOf(f.oid))
  // `unsure`: a copy is kept of what git's version goes over.
  const now: Note = {
    ...rest,
    git: f.oid,
    unsure: note.unsure ?? 'new',
    made: { bytes: '', over },
  }
  try {
    writeFileSync(noteOf(root, f.rel), JSON.stringify(now))
  } catch {
    // A tree vx cannot write.
  }
  out.set(f.rel, undefined)
}

/** The ones of `files` (absolute path → `stagedOid`) that are the version it names. */
function heldByGit(files: ReadonlyMap<string, string>): ReadonlySet<string> {
  const out = new Set<string>()
  const filtered: string[] = []
  for (const [abs, held] of files) {
    try {
      const link = lstatSync(abs).isSymbolicLink()
      if (blobOf(abs, held) === oidOf(held)) out.add(abs)
      else if (!link) filtered.push(abs)
    } catch {
      // Not there, or unreadable: no version of git's.
    }
  }
  // A line-end rule or a filter (Git LFS) stores other bytes than the file has.
  for (const [abs, oid] of storedOids(filtered)) if (oid === oidOf(files.get(abs)!)) out.add(abs)
  return out
}

/**
 * What git's index holds for the ones of `files` its status vouches for in no
 * run (a line-end rule, Git LFS): with nothing said of them, a result
 * committed since read as its command's old start.
 */
export function unvouched(
  args: ExecuteArgs,
  files: readonly string[],
): ReadonlyMap<string, string> {
  const { workspaceRoot, gitFilesCache: git } = args.run
  const asked = files.filter(
    (abs) => git!.stagedOids.get(abs) === undefined && git!.cleanAtListing(abs) === undefined,
  )
  return asked.length === 0 ? new Map() : indexOids(workspaceRoot, asked)
}

/** The user's edit a command, or the run a hit replays, starts from in `abs`: undefined for git's version. */
export async function ownStart(
  args: ExecuteArgs,
  abs: string,
  st: Stats,
  held: string | undefined,
  /** `unvouched` of the task's files. */
  now: ReadonlyMap<string, string>,
): Promise<OwnStart | undefined> {
  const { run } = args
  const git = run.gitFilesCache!
  const oid = git.stagedOids.get(abs) ?? now.get(abs)
  if (held !== undefined)
    return oid === held && !git.isFiltered(abs)
      ? undefined
      : { id: held, ...(oid === undefined ? {} : { git: oid }) }
  // Laid in this run by a hit, or by a task this one adds to.
  const note = noteAt(run.workspaceRoot, abs, st)
  if (note !== undefined && ((note.start ?? note).git ?? oid) === oid) return note.start
  // Committed since, or never changed: git's version is what it starts from.
  if (oid === undefined && cleanStill(git, abs, st)) return undefined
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

/** How long `flush` may take in a row: a codemod over 3,000 committed files waited for seconds. */
const FLUSH_MS = 200
const ROW_MS = 1000
let flushedMs = 0
let flushedAt = 0

function flush(file: string): void {
  const from = performance.now()
  // A watch goes on for days: each of its runs may flush.
  if (from - flushedAt > ROW_MS) flushedMs = 0
  if (flushedMs > FLUSH_MS) return
  const fd = openSync(file, 'r')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
    flushedAt = performance.now()
    flushedMs += flushedAt - from
  }
}

/** Copies a user's edit aside before the command that starts from it. */
function keepStart(root: string, abs: string): void {
  try {
    mkdirSync(dirOf(root), { recursive: true })
    const to = copyOf(root, relPosix(root, abs))
    rmSync(to, { force: true })
    copyAs(abs, to)
    // The one copy of a user's text once the command wrote over it: on disk
    // before that, or a power cut leaves zeros. Only after an edit, 1 to 10 ms.
    if (!lstatSync(to).isSymbolicLink()) flush(to)
  } catch {
    // Not kept: the next run starts from what git holds, or keys its bytes.
  }
}

/**
 * Lays the start kept for `abs` over what the task left, dated before every
 * input: `make` judges by file times, and a start written now read as built.
 */
export function layStart(root: string, abs: string, was: Seen): boolean {
  const from = copyOf(root, relPosix(root, abs))
  const temp = `${abs}.vx-${process.pid}-${Date.now().toString(36)}`
  try {
    mkdirSync(path.dirname(abs), { recursive: true })
    copyAs(from, temp)
    lutimesSync(temp, LAID_DATE_S, LAID_DATE_S)
    return replaceSeen(temp, abs, was)
  } catch (err) {
    rmSync(temp, { force: true })
    throw err
  }
}

/**
 * Whether `abs` holds the version git listed. By when git was asked, not when
 * the run began: a run that waited for another's end lists git after its wait.
 */
export function cleanStill(git: GitFilesCache, abs: string, st: Stats): boolean {
  if (git.cleanAtListing(abs) === undefined) return false
  // A file's time is of the kernel's last tick, up to 10 ms behind the clock.
  // A whole-second one is of any moment of its second.
  return st.ctimeMs + stampGrainMs(st.ctimeMs) < (git.enumeratedAtMs ?? 0) - 10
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
export function keepUnsure(
  { workspaceRoot: root, gitFilesCache: git }: ExecuteArgs['run'],
  files: Iterable<string>,
): Unsure[] {
  const out: Unsure[] = []
  const all = [...files]
  if (all.length === 0) return out
  const killed = killedRuns(root)
  for (const abs of all) {
    const st = lstatOrAbsent(abs)
    if (st === undefined) continue
    const rel = relPosix(root, abs)
    const note = read(root, rel)
    const known = note !== undefined && (isAsNoted(note, abs, st) || note.bytes === bytesOf(abs))
    const why = !known && killed.has(rel) ? 'killed' : note?.unsure
    if (why !== undefined) out.push({ abs, kept: keepReplaced(root, abs), why })
    // A save beside the command's own write is in no other place, but where
    // git holds these bytes: a copy of each of 6,000 doubled a run's time.
    if (
      why !== 'killed' &&
      note !== undefined &&
      note.left !== true &&
      !(git !== undefined && cleanStill(git, abs, st))
    )
      keepOverwritten(root, abs, all.length)
  }
  return out
}

/** Another copy, where the file holds other bytes than `last` by now. */
export function keepAgain(root: string, last: Unsure): Unsure | undefined {
  // Gone by now, or a folder in its place: nothing to copy.
  const now = digestOf(last.abs)
  if (now === undefined || now === digestOf(path.join(root, last.kept))) return undefined
  return { ...last, kept: keepReplaced(root, last.abs) }
}

/** Whether `abs` was saved over since the key was taken: no longer the bytes noted as a task's, and no killed run's. */
export function savedSince(root: string, abs: string): boolean {
  const st = lstatOrAbsent(abs)
  if (st === undefined || !isFileOrLink(st)) return false
  const rel = relPosix(root, abs)
  const note = read(root, rel)
  return (
    note !== undefined &&
    !isAsNoted(note, abs, st) &&
    note.bytes !== bytesOf(abs) &&
    !killedRuns(root).has(rel)
  )
}

/** Whether `abs` holds the version its note's build started from: what a key names, laid again as a task before it cleared. */
export function holdsStart(root: string, abs: string): boolean {
  const kept = read(root, relPosix(root, abs))?.start?.kept
  return kept !== undefined && kept === bytesOf(abs)
}

/**
 * Whether a task before this one took what lies at `abs` for a user's edit and
 * left it alone: this one's key, `keyed`, was taken before that was known.
 */
export function userSince(root: string, abs: string, keyed: string): boolean {
  const st = lstatOrAbsent(abs)
  const note = st === undefined ? undefined : noteAt(root, abs, st)
  return note?.left === true && note.start !== undefined && note.start.id !== keyed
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
  // Git took the file away and brought it back, say: it holds what it held.
  const held = (k: Unsure): boolean =>
    lstatOrAbsent(k.abs) !== undefined &&
    bytesOf(k.abs) === bytesOf(path.join(args.run.workspaceRoot, k.kept))
  const typed = kept.filter((k) => k.why === 'killed' || (alone(k) && !held(k)))
  for (const k of kept)
    if (!typed.includes(k)) rmSync(path.join(args.run.workspaceRoot, k.kept), { force: true })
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

/** How many of its last versions `keepOverwritten` always keeps of a file. */
const VERSIONS = 5
/**
 * Where a task writes few committed files, it keeps this many bytes of each:
 * every build uses a place up, so five more saves of a source took the only
 * copy of a line typed there. A committed `dist` of thousands costs disk.
 */
const FEW_FILES = 20
const FEW_FILES_BYTES = 1 << 20
const MOST_VERSIONS = 200

/**
 * Keeps what `abs` holds (or `from`, a copy of what it held) before the next
 * command's start goes over it, unsaid, as one of its last versions.
 */
export function keepOverwritten(root: string, abs: string, files: number, from = abs): void {
  const base = path.join(dirOf(root), 'overwritten', relPosix(root, abs))
  let to: string | undefined
  let oldest = Infinity
  let held = 0
  try {
    const bytes = bytesOf(from)
    const { size } = lstatSync(from)
    const more = (n: number): boolean =>
      n <= VERSIONS || (files <= FEW_FILES && n <= MOST_VERSIONS && held + size <= FEW_FILES_BYTES)
    for (let n = 1; more(n); n++) {
      const at = `${base}.${n}`
      const kept = lstatOrAbsent(at)
      if (kept === undefined) {
        to = at
        break
      }
      held += kept.size
      if (kept.size === size && bytesOf(at) === bytes) {
        // The newest again: the oldest goes first.
        to = at
        break
      }
      if (kept.ctimeMs < oldest) [to, oldest] = [at, kept.ctimeMs]
    }
    mkdirSync(path.dirname(base), { recursive: true })
    rmSync(to!, { force: true })
    copyAs(from, to!)
  } catch {
    // A tree vx cannot write, or a file gone: the build goes on.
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

/**
 * Whether `taskId`'s last pass here wrote the committed `abs`, which is not
 * there now: a build that starts without it makes it again. One the command
 * leaves alone stays deleted.
 */
export function wroteLast(root: string, taskId: string, abs: string): boolean {
  const rel = relPosix(root, abs)
  const note = read(root, rel)
  if (note === undefined || note.left === true || note.undone === true) return false
  // Built from an edit of theirs: that one is gone with the file.
  if (note.start !== undefined) return false
  return leftAlone(root, taskId)?.has(rel) === false
}

/** Notes that `taskId`, which keeps its outputs, found them gone whole; `false`: it passed since. */
export function noteWiped(root: string, taskId: string, wiped: boolean): void {
  const file = wipedOf(root, taskId)
  try {
    if (!wiped) return rmSync(file, { force: true })
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, '')
  } catch {
    // A tree vx cannot write: a failed build's next one may lack what it left out.
  }
}

/** Whether `taskId`'s outputs went whole and it has not passed since. */
export function wipedSince(root: string, taskId: string): boolean {
  return lstatOrAbsent(wipedOf(root, taskId)) !== undefined
}

/** Notes the committed outputs (workspace-relative) `taskId`'s pass removed, as their sources went. */
export function noteRemoved(root: string, taskId: string, rels: readonly string[]): void {
  const file = removedOf(root, taskId)
  try {
    if (rels.length === 0) rmSync(file, { force: true })
    else writeFileSync(file, JSON.stringify(rels))
  } catch {
    // A tree vx cannot write: a page put back is built once its source changes.
  }
}

interface GoneNote {
  readonly files: readonly string[]
  readonly outputs: readonly string[]
}

function readGone(root: string, taskId: string): GoneNote {
  const noted = JSON.parse(readFileSync(goneOf(root, taskId), 'utf8')) as GoneNote | string[]
  // Up to 12-24 it named the files alone.
  return Array.isArray(noted) ? { files: noted, outputs: [] } : noted
}

/** Whether any task has a note of `noteGone`'s, looked for once a run: most workspaces have none. */
const goneNoted = new WeakMap<GitFilesCache, boolean>()
function anyGone(root: string, git: GitFilesCache): boolean {
  let any = goneNoted.get(git)
  if (any === undefined) {
    try {
      any = readdirSync(dirOf(root)).some((f) => f.endsWith('.gone'))
    } catch {
      any = false
    }
    goneNoted.set(git, any)
  }
  return any
}

/**
 * Notes the committed files (absolute) that were gone from `taskId`'s project
 * as it passed or was restored, and the committed `outputs` that still are:
 * neither laid nor written, no page of its last pass's.
 */
export function noteGone(
  root: string,
  taskId: string,
  files: readonly string[],
  outputs: readonly string[],
  git: GitFilesCache,
): void {
  const none = files.length + outputs.length === 0
  if (none && !anyGone(root, git)) return
  if (!none) goneNoted.set(git, true)
  const file = goneOf(root, taskId)
  try {
    if (none) return rmSync(file, { force: true })
    mkdirSync(path.dirname(file), { recursive: true })
    const rels = (of: readonly string[]): string[] => of.map((f) => relPosix(root, f))
    const noted: GoneNote = { files: rels(files), outputs: rels(outputs) }
    writeFileSync(file, JSON.stringify(noted))
  } catch {
    // A tree vx cannot write.
  }
}

/** The committed outputs (workspace-relative) that were not there as `taskId` last passed or was restored. */
export function endedWithout(root: string, taskId: string): ReadonlySet<string> {
  try {
    return new Set(readGone(root, taskId).outputs)
  } catch {
    return new Set()
  }
}

/** Whether a file of `noteGone`'s is there again: what the last pass left tells of a tree without it. */
export function cameBack(root: string, taskId: string, git: GitFilesCache | undefined): boolean {
  if (git === undefined || !anyGone(root, git)) return false
  try {
    return readGone(root, taskId).files.some(
      (rel) => lstatOrAbsent(path.join(root, rel)) !== undefined,
    )
  } catch {
    return false
  }
}

/**
 * Whether `taskId`'s last pass here removed the committed `abs`. A tool's
 * record of git's version names it, so the next command starts with both.
 */
export function removedLast(root: string, taskId: string, abs: string): boolean {
  try {
    const rels = JSON.parse(readFileSync(removedOf(root, taskId), 'utf8')) as string[]
    return rels.includes(relPosix(root, abs))
  } catch {
    return false
  }
}

export function noteLeftAlone(
  root: string,
  taskId: string,
  rels: readonly string[],
  git: GitFilesCache | undefined,
  /** Noted in this run by a task before it, whose doubt this one can't settle. */
  others: ReadonlySet<string> = new Set(),
  clears = false,
): void {
  // It started from git's version and was left so: that save was a user's.
  // Nor does a note on other bytes say more; one on these is a task's before it.
  const users: { abs: string; start?: OwnStart; left: true; made?: Made | undefined }[] = []
  for (const rel of rels) {
    const note = read(root, rel)
    if (note === undefined) continue
    if (note.left === true) {
      // Laid again by vx, or linked by the sandbox: its bytes are still the ones
      // noted, and the next run would take the new times for a user's save.
      redate(root, rel, note)
      continue
    }
    if (note.unsure !== undefined && others.has(rel)) continue
    const abs = path.join(root, rel)
    const st = lstatOrAbsent(abs)
    const same = st !== undefined && isAsNoted(note, abs, st)
    // Committed since and left so: once that commit is undone, the version it
    // was made from is no start for a task that keeps its outputs.
    const clean = git?.cleanAtListing(abs)
    const committed = clean !== undefined && clean !== (note.start ?? note).git
    if (note.unsure === undefined && same && !committed) continue
    rmSync(noteOf(root, rel), { force: true })
    // Committed since: with no note, the entry of the run it was saved in
    // calls it the task's once that commit is undone.
    if (same && committed) users.push({ abs, left: true, made: madeBefore(note, clean, true) })
    // Saved while a command ran that then failed, say: the user's text is what
    // the next one starts from. Noted with git's version, that was laid over it.
    else if (same && clean === undefined) {
      const id = storedOids([abs]).get(abs)
      if (id === undefined) continue
      const oid = git?.stagedOid(abs)
      const made = clears && oid === id ? madeBefore(note, oid, true) : undefined
      if (made !== undefined) {
        users.push({ abs, left: true, made })
        continue
      }
      keepStart(root, abs)
      users.push({ abs, start: { id, ...(oid === undefined ? {} : { git: oid }) }, left: true })
    }
  }
  noteCommitted(root, users, git, clears)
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
