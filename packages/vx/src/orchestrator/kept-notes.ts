// A task that keeps its outputs (`outputs.clean: false`) builds on what it
// finds. A vx killed outright, or a command stopped or crashed half way, leaves
// files part old, part new: a tool that trusts its own record (`tsc`'s
// `.tsbuildinfo`) or a file's date took them for done, and the mix was saved
// under the next key. So a note names the task, the run's start and its key
// before its files are touched, and goes when the run ends. One still there is
// a killed run's, or stays for a command that did not end by itself: what it
// wrote is set aside. The next command that passes makes it again, or its tool
// recorded it as made: then it goes back, or the command starts clean.

import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { committedFiles } from '../cache/index.js'
import { fsClockNow, onSourceDisk, runClockDir } from '../memo/index.js'
import { lstatOrAbsent, xxh3hex } from '../util/index.js'
import type { TaskNode, TaskOutcome } from '../graph/index.js'
import type { ExecuteArgs } from './execute-task.js'
import {
  type Made,
  anyNote,
  dropNote,
  forgetMade,
  hasNote,
  lastAdded,
  lastMade,
  lastStamped,
  noteOf,
  noteText,
  writeNote,
} from './added-notes.js'
import {
  backdateOutputs,
  outputsListed,
  outputsMovedSince,
  outputsWrittenSince,
} from './input-recheck.js'
import { laidRows } from './laid-rows.js'
import { isLocalExecutor } from './local-executor.js'
import { keepsOutputs } from './task-hash.js'
import { taskPolicy } from './task-policy.js'

type KeyRows = NonNullable<ReturnType<NonNullable<ExecuteArgs['run']['keyRowsOf']>>>

interface RunNotes {
  /** The notes this run wrote, gone at its end. */
  readonly written: Set<string>
  /** The tasks whose files an earlier run left half way. */
  readonly half: Set<string>
  /** By note, when the first of the stopped runs began that this one goes on from. */
  readonly since: Map<string, number>
  /** By note, the tasks at work that add to that task's outputs. */
  readonly later: Map<string, Set<string>>
  /** By note, the key its task ran or was restored under. */
  readonly keys: Map<string, string>
  /** By note, `lastWrote` as it was before. */
  readonly wrote: Map<string, number>
}
const notesOf = new WeakMap<object, RunNotes>()

const fileOf = (args: ExecuteArgs): string => noteOf(args.run.workspaceRoot, args.node.id)

/** Before a keeper's command or restore under `hash`: a killed run's files dated back, and this run's own note. */
export async function noteKept(
  args: ExecuteArgs,
  hash: string,
  hit = false,
  /** Whether a task above that starts clean laid the file (`laidByCleanAbove`). */
  laid: (args: ExecuteArgs) => (abs: string) => boolean = () => () => false,
): Promise<void> {
  const policy = taskPolicy(args)
  const run = args.run.keyedTasks
  noteLater(args, true)
  if (!policy.keepOutputs || run === undefined) return
  const file = fileOf(args)
  let notes = notesOf.get(run)
  if (notes === undefined)
    notesOf.set(
      run,
      (notes = {
        written: new Set(),
        half: new Set(),
        since: new Map(),
        later: new Map(),
        keys: new Map(),
        wrote: new Map(),
      }),
    )
  if (notes.written.has(file)) return
  const [sinceMs, key, stopped, endedAt, at] = readNote(file)
  if (Number.isFinite(sinceMs)) {
    // Stopped, not killed, the command could end its last file. Under the same
    // key what it left is of these very sources, and going on from it is how a
    // build longer than its timeout gets done. One that had ended left nothing half way, unless
    // another task has written there since.
    const goesOn = stopped === 'stopped' && key === hash
    const whole =
      goesOn ||
      (stopped === 'ended' &&
        !(await outputsMovedSince(args, policy.outputs, policy.wsOutputs, Number(endedAt))))
    // What a command that did not end wrote may be half a file, or of a source edited since. The
    // rest is as the last whole build left it, and its tool's record tells of that one.
    const cut =
      !whole &&
      !hit &&
      stopped !== 'ended' &&
      (await (stopped === 'later'
        ? cutBack(args, key, Number(endedAt), at)
        : cutOff(args, key, sinceMs, laid)))
    if (!whole && !cut) notes.half.add(args.node.id)
    if (goesOn) notes.since.set(file, sinceMs)
    await backdateOutputs(args, policy.outputs, policy.wsOutputs, sinceMs)
  }
  // It failed so before without a file that was cut: only a clean start gives that one back.
  if (!hit && cutNote(args)?.failed === hash) notes.half.add(args.node.id)
  notes.written.add(file)
  // Gone till this ends: after a power cut an old time would tell its pages for later ones.
  notes.wrote.set(file, readNote(wroteOf(args.run.workspaceRoot, args.node.id))[0])
  dropNote(wroteOf(args.run.workspaceRoot, args.node.id))
  // The run's start: the key was taken before this, and an edit since then is not in it.
  // With no key, one that is killed before its clean leaves that to the next run.
  const word = notes.half.has(args.node.id) ? '' : hash
  notes.keys.set(file, word)
  writeNote(file, [startOf(args), word])
}

/**
 * A task that adds to others' outputs begins or is done: a vx killed in between may
 * have left a file of theirs half way that is none of their own runs'.
 */
export function noteLater(args: ExecuteArgs, begins: boolean): void {
  const above = args.node.addsToOutputsOf ?? []
  const notes = args.run.keyedTasks && notesOf.get(args.run.keyedTasks)
  if (above.length === 0 || notes === undefined) return
  for (const id of above) {
    const file = noteOf(args.run.workspaceRoot, id)
    if (!notes.written.has(file)) continue
    const at = notes.later.get(file) ?? new Set()
    // One restored without a word of its start is none of them.
    if (at.has(args.node.id) === begins) continue
    const first = at.size === 0
    if (begins) at.add(args.node.id)
    else at.delete(args.node.id)
    notes.later.set(file, at)
    const start = [onSourceDisk(args.run.runStartedAtMs), notes.keys.get(file) ?? '']
    if (first) writeNote(file, [...start, 'later', endedNow(args), xxh3hex(args.node.id)])
    else if (at.size === 0) writeNote(file, [...start, 'ended', endedNow(args)])
  }
}

/** After a save withheld dated the outputs back: what had ended here has so still. */
export function noteDatedBack(args: ExecuteArgs, hash: string): void {
  noteWhole(args, hash)
  const notes = args.run.keyedTasks && notesOf.get(args.run.keyedTasks)
  for (const id of args.node.addsToOutputsOf ?? []) {
    const file = noteOf(args.run.workspaceRoot, id)
    if (notes?.written.has(file) !== true || notes.later.get(file)?.size !== 0) continue
    const start = [onSourceDisk(args.run.runStartedAtMs), notes.keys.get(file) ?? '']
    writeNote(file, [...start, 'ended', endedNow(args)])
  }
}

const endedNow = (args: ExecuteArgs): number =>
  fsClockNow(runClockDir(args.run.cacheDir, args.run.workspaceRoot))

function startOf(args: ExecuteArgs): number {
  const notes = args.run.keyedTasks && notesOf.get(args.run.keyedTasks)
  return notes?.since.get(fileOf(args)) ?? onSourceDisk(args.run.runStartedAtMs)
}

const cutOf = (args: ExecuteArgs): string => `${fileOf(args)}.cut`

interface Cut {
  /** Workspace-relative. */
  readonly files: readonly string[]
  /** The key under which a command failed without them. */
  readonly failed?: string
  /** By file, the key of the run that wrote what `asideOf` holds of it. */
  readonly by?: Readonly<Record<string, string>>
  /** By folder, its change time once files of it went aside: the stopped run after that took none. */
  readonly folders?: Readonly<Record<string, number>>
  /** The keys of the runs that made anew all that lay there. */
  readonly emptied?: readonly string[]
}

const asideDir = (args: ExecuteArgs): string => `${fileOf(args)}.aside`
const asideOf = (args: ExecuteArgs, rel: string): string => path.join(asideDir(args), xxh3hex(rel))

/** A cached task that adds to others' outputs starts clean: its entry is to hold its own files alone. */
const mayCut = ({ node }: ExecuteArgs): boolean =>
  node.config.cache !== true || (node.addsToOutputsOf?.length ?? 0) === 0

/**
 * Whether what a run under `key` read is known, and each run before it (`putCutBack`). Asked for a
 * task behind others alone: most of its pages stay when it starts clean.
 */
function runsKnown(args: ExecuteArgs, key: string): boolean {
  if ((args.node.addsToOutputsOf?.length ?? 0) === 0) return true
  const ran = lastRan(args)
  if (ran.length === 0 || ran.includes(UNKNOWN)) return false
  return [...ran, key].every((k) => (args.run.keyRowsOf?.(k)?.length ?? 0) > 0)
}

/**
 * Whether a clean start would cost a task pages for good: alone, or behind tasks that start clean,
 * its own are told apart and all go, and it declares one folder alone, so no record beside that goes with them.
 */
function cleanLoses(args: ExecuteArgs): boolean {
  const { node, run } = args
  const cleans = (id: string): boolean => {
    const up = run.laterWriters?.node(id)
    return up !== undefined && !keepsOutputs(up, run.cleanOutputs)
  }
  if (!(node.addsToOutputsOf ?? []).every(cleans)) return false
  const { outputs, wsOutputs } = taskPolicy(args)
  const tops = (globs: readonly string[]): string[] =>
    globs.filter((g) => !g.startsWith('!')).map((g) => g.split('/', 1)[0]!)
  return new Set([...tops(outputs), ...tops(wsOutputs).map((t) => `/${t}`)]).size === 1
}

/** All but what a task before `args`'s made there, in the stopped run or in this one: that is whole. */
function notAbove(args: ExecuteArgs): (abs: string) => boolean {
  const { node, run } = args
  const above = (node.addsToOutputsOf ?? []).map((id) => {
    const up = run.laterWriters?.node(id)
    const own = up === undefined ? undefined : lastOwnFiles({ ...args, node: up })
    return own ?? lastMade(run.workspaceRoot, id)?.made
  })
  return (abs) => !above.some((files) => files?.has(abs) === true)
}

/** Sets aside what a run that did not end wrote, noted for `lacksCut`; false where the outputs start clean. */
async function cutOff(
  args: ExecuteArgs,
  key: string | undefined,
  sinceMs: number,
  laid: (args: ExecuteArgs) => (abs: string) => boolean,
): Promise<boolean> {
  const { run } = args
  if (!key || !mayCut(args)) return false
  const { outputs, wsOutputs } = taskPolicy(args)
  const held = heldByGit(args)
  const { folders = {}, by: was = {}, emptied = [] } = cutNote(args) ?? {}
  const written = await outputsWrittenSince(
    args,
    outputs,
    wsOutputs,
    sinceMs,
    held,
    (dir, ctimeMs) => folders[path.relative(run.workspaceRoot, dir)] === ctimeMs,
  )
  if (written === undefined) return false
  const byCleanAbove = laid(args)
  const files = written.filter(notAbove(args)).filter((f) => !byCleanAbove(f))
  // One that wrote none left nothing half way, whatever ran before it.
  if (files.length > 0 && !runsKnown(args, key) && !cleanLoses(args)) return false
  noteRan(args, key, false)
  if (files.length === 0) return true
  const anew = files.every((f) => (lstatOrAbsent(f)?.birthtimeMs ?? 0) >= sinceMs)
  const by: Record<string, string> = { ...was }
  // First: killed in between, the next run still asks for them.
  try {
    for (const f of files) {
      const rel = path.relative(run.workspaceRoot, f)
      rmSync(asideOf(args, rel), { force: true })
      by[rel] = key
    }
    mkdirSync(asideDir(args), { recursive: true })
  } catch {
    return false
  }
  noteCut(args, [...lastCut(args), ...files], { by, folders, emptied })
  // A disk with no room for the note: nothing would ask for them.
  const noted = new Set(lastCut(args))
  if (files.some((f) => !noted.has(f))) return false
  try {
    for (const f of files)
      try {
        renameSync(f, asideOf(args, path.relative(run.workspaceRoot, f)))
      } catch {
        // Another disk.
        rmSync(f, { force: true })
      }
  } catch {
    return false
  }
  // All that lay there was that run's: none came before it.
  const ran = lastRan(args)
  const listed = await outputsListed(args, outputs, wsOutputs)
  const bare = listed?.length === 0
  const itsGone = listed?.filter(notAbove(args)).every(byCleanAbove) === true
  if (itsGone && ran.includes(UNKNOWN))
    writeNote(
      ranOf(args),
      ran.filter((k) => k !== UNKNOWN),
    )
  const left = Object.fromEntries(
    [...new Set(files.map((f) => path.dirname(f)))].map((dir) => [
      path.relative(run.workspaceRoot, dir),
      lstatOrAbsent(dir)?.ctimeMs ?? 0,
    ]),
  )
  noteCut(args, lastCut(args), {
    by,
    folders: { ...folders, ...left },
    emptied: anew && bare ? [...emptied, key] : emptied,
  })
  return true
}

/** Git's own go back by a clean start. */
function heldByGit({ node, run }: ExecuteArgs): (abs: string) => boolean {
  const git = [node.projectDir, run.workspaceRoot].map((at) =>
    committedFiles(run.gitFilesCache, at),
  )
  return (f) => git.some((held) => held(f))
}

const writtenOf = (args: ExecuteArgs): string => `${fileOf(args)}.written`

/** What a command here wrote, each file (absolute) as it left it (`addedAs`, exact). */
type Words = ReadonlyMap<string, string>
const wroteNow = new WeakMap<ExecuteArgs, Words>()
/** What `cutBack` left as an earlier run had. */
const proven = new WeakMap<ExecuteArgs, Words>()

/** For the note of a run that passes: a task after it writes into those files (a banner). */
export function noteWrote(args: ExecuteArgs, files: Words): void {
  wroteNow.set(args, files)
}

/** The last run here that passed, by its key: bytes of another run may be older ones of a page. */
function lastWritten(args: ExecuteArgs, key: string): Words | undefined {
  try {
    const note = JSON.parse(noteText(writtenOf(args))) as {
      key: string
      files: [string, string][]
    }
    if (note.key !== key) return undefined
    return new Map(note.files.map(([r, word]) => [path.join(args.run.workspaceRoot, r), word]))
  } catch {
    return undefined
  }
}

function noteWritten(args: ExecuteArgs, hash: string, passed: boolean): void {
  const files = wroteNow.get(args)
  if (files === undefined) return
  if (!passed || !isLocalExecutor(args.executor)) return rmNote(writtenOf(args))
  const before = [...(lastWritten(args, hash) ?? []), ...(proven.get(args) ?? [])]
  const lies = before.filter(([f]) => lstatOrAbsent(f) !== undefined)
  const rows = [...new Map([...lies, ...files])].map(([f, word]) => [
    path.relative(args.run.workspaceRoot, f),
    word,
  ])
  writeNote(writtenOf(args), [JSON.stringify({ key: hash, files: rows })])
}

/**
 * vx was killed while a later task wrote there, from `laterMs` on. This one had ended, so its
 * tool's record tells of that run: a file not written since is whole, and one that holds its own
 * bytes with more before or after them (a banner) is cut back to those. A file of the later task
 * (`at`, a hash of its id) goes. False where another was written: that one may be half a file.
 */
async function cutBack(
  args: ExecuteArgs,
  key: string | undefined,
  laterMs: number,
  at: string | undefined,
): Promise<boolean> {
  const { node, run } = args
  if (!key || !Number.isFinite(laterMs) || (node.addsToOutputsOf?.length ?? 0) > 0) return false
  if (lastCut(args).length > 0) return false
  const { outputs, wsOutputs } = taskPolicy(args)
  const files = await outputsWrittenSince(
    args,
    outputs,
    wsOutputs,
    laterMs,
    heldByGit(args),
    () => false,
  )
  if (files === undefined) return false
  const root = run.workspaceRoot
  const wrote = lastWritten(args, key)
  const made = lastMade(root, node.id)
  const own = lastOwnFiles(args) ?? made?.made
  // One the later task took away or moved.
  if ([...(own ?? []), ...(wrote?.keys() ?? [])].some((f) => lstatOrAbsent(f) === undefined))
    return false
  if (wrote !== undefined) proven.set(args, wrote)
  if (files.length === 0) return true
  if (wrote === undefined) return false
  try {
    const doubted = doubtedOwn(args)
    const cut: { f: string; bytes: Buffer; mode: number }[] = []
    const theirs: string[] = []
    for (const f of files) {
      const st = lstatOrAbsent(f)
      const word = wrote.get(f)
      if (st?.isFile() !== true) return false
      if (word === undefined) {
        if (own?.has(f) !== false || made?.unknown.has(f) === true || doubted.has(f)) return false
        theirs.push(f)
        continue
      }
      const [, , digest, size] = word.split(':')
      const all = readFileSync(f)
      const len = Number(size)
      if (!digest || !(all.length >= len)) return false
      const bytes = [all.subarray(0, len), all.subarray(all.length - len)].find(
        (b) => xxh3hex(b) === digest,
      )
      if (bytes === undefined) return false
      if (bytes.length < all.length) cut.push({ f, bytes, mode: st.mode & 0o7777 })
    }
    for (const { id } of run.overlapping?.get(node.id) ?? []) {
      const [added, stamped] = [lastAdded(root, id), lastStamped(root, id)]
      if (xxh3hex(id) === at) {
        // It starts clean, its record of the pages it stamped with it: it would stamp the others twice.
        const stamps = cut.length > 0 || [...stamped.keys()].some((f) => own?.has(f) !== false)
        if (stamps && added.size + theirs.length > 0) return false
      }
      // Work of a task that had ended: its record may name it.
      else if (theirs.some((f) => added.has(f)) || cut.some(({ f }) => stamped.has(f))) return false
    }
    // Beside, then over it: the file may have other names, and a vx killed here leaves it whole.
    const next = asideOf(args, '')
    if (cut.length > 0) mkdirSync(asideDir(args), { recursive: true })
    for (const { f, bytes, mode } of cut) {
      rmSync(next, { force: true })
      writeFileSync(next, bytes)
      chmodSync(next, mode)
      renameSync(next, f)
    }
    for (const f of theirs) rmSync(f, { force: true })
  } catch {
    return false
  }
  return true
}

const cuts = new WeakMap<ExecuteArgs['run'], Set<string>>()

function cutNote(args: ExecuteArgs): Cut | undefined {
  const { run, node } = args
  if (cuts.get(run)?.has(node.id) !== true && !anyNote(run, run.workspaceRoot, '.cut'))
    return undefined
  try {
    return JSON.parse(noteText(cutOf(args))) as Cut
  } catch {
    return undefined
  }
}

/** What `cutOff` removed and no command has made good since. */
export function lastCut(args: ExecuteArgs): readonly string[] {
  return (cutNote(args)?.files ?? []).map((r) => path.join(args.run.workspaceRoot, r))
}

function noteCut(args: ExecuteArgs, files: readonly string[], more: Omit<Cut, 'files'>): void {
  const { run, node } = args
  cuts.set(run, (cuts.get(run) ?? new Set()).add(node.id))
  const rels = new Set(files.map((f) => path.relative(run.workspaceRoot, f)))
  const note: Cut = { ...more, files: [...rels] }
  writeNote(cutOf(args), [JSON.stringify(note)])
}

/** A file that a stopped run had cut short and the command has not written again: its tool takes it for made. */
export function lacksCut(args: ExecuteArgs): string | undefined {
  return lastCut(args).find((f) => lstatOrAbsent(f) === undefined)
}

/** The outputs start clean, or are whole. */
export function dropCut(args: ExecuteArgs): void {
  if (lastCut(args).length === 0) return
  rmNote(cutOf(args))
  rmNote(asideDir(args))
}

const ranOf = (args: ExecuteArgs): string => `${fileOf(args)}.ran`

/** In `.ran`: runs before it left no note. */
const UNKNOWN = '?'
/** In `.ran`: another machine's files came here. */
const ELSEWHERE = '!'

/** The keys a tool's own record may tell of: of the last run that passed here, and of each run and restore since. */
export function lastRan(args: ExecuteArgs): readonly string[] {
  try {
    return noteText(ranOf(args)).split(' ')
  } catch {
    return []
  }
}

export function noteRan(args: ExecuteArgs, hash: string, passed: boolean): void {
  if (!taskPolicy(args).keepOutputs) return
  let before: readonly string[] = passed ? [] : lastRan(args)
  if (!passed && before.length === 0) before = [UNKNOWN]
  // In the order they ran: the last one last (`pagesOfGone`).
  if (before.at(-1) !== hash) writeNote(ranOf(args), [...before.filter((k) => k !== hash), hash])
}

/**
 * For `putCutBack` where a clean start would lose the rest: a page is asked for by the source of
 * its name, one of no such name (a bundle) by all. The pages of a source that is gone, which stay
 * away; undefined where one may be of another state than the tool's record tells of.
 */
function pagesOfGone(
  lacks: readonly string[],
  by: Readonly<Record<string, string>>,
  emptied: readonly string[],
  ran: readonly string[],
  holds: ReadonlyMap<string, ReadonlyMap<string, string>>,
  is: ReadonlyMap<string, string>,
): ReadonlySet<string> | undefined {
  const ids = new Set([...is.keys(), ...[...holds.values()].flatMap((r) => [...r.keys()])])
  const stem = (f: string): string => path.basename(f).split('.', 1)[0]!
  const file = (id: string): string => id.slice(id.indexOf('\0') + 1)
  const byName = new Map<string, string[]>()
  for (const id of ids) {
    const name = stem(file(id))
    const same = byName.get(name)
    if (same === undefined) byName.set(name, [id])
    else same.push(id)
  }
  const away = new Set<string>()
  for (const r of lacks) {
    const read = holds.get(by[r]!)
    if (read === undefined) return undefined
    // Of `a/index` and `b/index`, the one whose folders end as the page's do.
    const alike = (byName.get(stem(r)) ?? []).map((id) => [id, foldersAlike(file(id), r)] as const)
    const most = Math.max(...alike.map(([, n]) => n))
    const named = alike.filter(([, n]) => n === most).map(([id]) => id)
    if (named.length > 0 && !named.some((id) => is.has(id))) {
      away.add(r)
      continue
    }
    const moved = [...ids].filter((id) => read.get(id) !== is.get(id))
    // An input as a run before that one read it: the tool's record may be of then, and the page is
    // not. Where nobody knows those runs, only the page's own source counts.
    const at = ran.indexOf(by[r]!)
    const before = ran.slice(0, at).flatMap((k) => holds.get(k) ?? [])
    if (moved.some((id) => before.some((of) => of.get(id) === is.get(id)))) return undefined
    const its = named.length > 0 ? moved.filter((id) => named.includes(id)) : moved
    if (its.length === 0) continue
    if (ran.includes(UNKNOWN)) return undefined
    const others = [...holds].filter(([k]) => k !== by[r]).map(([, of]) => of)
    if (its.some((id) => others.some((of) => of.get(id) === is.get(id)))) return undefined
    // Edited anew: a page of the edit before is none of a command that empties its folder.
    if (
      emptied.includes(by[r]!) &&
      its.some((id) => others.some((of) => of.get(id) !== read.get(id)))
    )
      return undefined
  }
  return away
}

/** How many folders right above two files have the same names. */
function foldersAlike(a: string, b: string): number {
  const [x, y] = [a, b].map((f) => path.dirname(f).split('/').toReversed())
  let n = 0
  while (n < x!.length && x![n] === y![n]) n++
  return n
}

/**
 * After a command under `hash` passed: lays again what it left out of the files a stopped run had
 * cut, which its tool then recorded as made from what that run read. Not where the record may tell
 * of another run: an input holds what one of those read there, or is gone.
 * False: nothing was laid.
 */
export function putCutBack(args: ExecuteArgs, hash: string, now: KeyRows): boolean {
  const root = args.run.workspaceRoot
  const { by = {}, emptied = [] } = cutNote(args) ?? {}
  const lacks = lastCut(args)
    .filter((f) => lstatOrAbsent(f) === undefined)
    .map((f) => path.relative(root, f))
  if (lacks.some((r) => by[r] === undefined || lstatOrAbsent(asideOf(args, r)) === undefined))
    return false
  const rows = (key: string): ReadonlyMap<string, string> =>
    new Map((args.run.keyRowsOf?.(key) ?? []).map((c) => [`${c.kind}\0${c.name}`, c.hash]))
  const ran = lastRan(args)
  const loses = cleanLoses(args)
  const holds = new Map(ran.filter((k) => !loses || k !== UNKNOWN).map((key) => [key, rows(key)]))
  const is = now.length > 0 ? new Map(now.map((c) => [`${c.kind}\0${c.name}`, c.hash])) : rows(hash)
  if (is.size === 0 || [...holds.values()].some((r) => r.size === 0)) return false
  const away = loses ? pagesOfGone(lacks, by, emptied, ran, holds, is) : new Set<string>()
  if (away === undefined) return false
  for (const key of loses ? [] : new Set(lacks.map((r) => by[r]!))) {
    const read = holds.get(key)
    if (read === undefined) return false
    const others = [...holds].filter(([k]) => k !== key).map(([, r]) => r)
    if ([...read.keys()].some((id) => !is.has(id))) return false
    for (const [id, h] of is) {
      const was = read.get(id)
      if (was === h) continue
      if (others.some((r) => r.get(id) === h)) return false
      // Edited anew: a page of the edit before is none of a command that empties its folder.
      if (emptied.includes(key) && others.some((r) => r.get(id) !== was)) return false
    }
  }
  try {
    for (const r of lacks) {
      if (away.has(r)) continue
      const f = path.join(root, r)
      mkdirSync(path.dirname(f), { recursive: true })
      renameSync(asideOf(args, r), f)
    }
  } catch {
    return false
  }
  if (away.size > 0) {
    const { files, ...more } = cutNote(args)!
    noteCut(
      args,
      files.filter((r) => !away.has(r)).map((r) => path.join(root, r)),
      more,
    )
  }
  return true
}

/** The next attempt of `args`'s task starts clean. */
export function startsCleanNow(args: ExecuteArgs): void {
  const run = args.run.keyedTasks
  if (run !== undefined) notesOf.get(run)?.half.add(args.node.id)
  dropCut(args)
}

/** By run and note: the tasks after it for which that run says that a task starts clean next time. */
const askedOf = new WeakMap<object, Map<string, Set<string>>>()

/**
 * That the next run of `up`, which this run built, starts clean, as `args`'s task asks, or no
 * longer does. A note that stands for another reason (a killed run) stays.
 */
export function noteStartsClean(
  args: ExecuteArgs,
  up: TaskNode,
  clean: boolean,
  why: 'hit' | 'took' = 'hit',
): void {
  const by = `${why} ${args.node.id}`
  const file = fileOf({ ...args, node: up })
  let askedBy = askedOf.get(args.run)
  if (askedBy === undefined) askedOf.set(args.run, (askedBy = new Map()))
  const asked = askedBy.get(file)
  if (!clean) {
    if (asked?.delete(by) !== true || asked.size > 0) return
    askedBy.delete(file)
    rmNote(file)
    return
  }
  const notes = args.run.keyedTasks && notesOf.get(args.run.keyedTasks)
  if (asked === undefined && notes?.written.delete(file) !== true && hasNote(file)) return
  askedBy.set(file, (asked ?? new Set()).add(by))
  writeNote(file, [onSourceDisk(Date.now()), ''])
}

/** Whether an earlier run left word that this task's next one starts clean (`noteStartsClean`). */
export function toStartClean(args: ExecuteArgs): boolean {
  const [since, key] = readNote(fileOf(args))
  return Number.isFinite(since) && key === ''
}

function rmNote(file: string): void {
  try {
    rmSync(file, { recursive: true, force: true })
  } catch {
    // Another user's note: the next run starts clean once more.
  }
}

/** Whether an earlier run left this task's files half way (`noteKept`). */
export function leftHalfWay(args: ExecuteArgs): boolean {
  const run = args.run.keyedTasks
  return run !== undefined && notesOf.get(run)?.half.has(args.node.id) === true
}

/** The exit codes of a command that was told to stop: `timeout`'s, SIGINT and SIGTERM. */
const STOPPED = new Set([124, 130, 143])

/** The tasks whose files git changed beside their command. */
const mixed = new WeakSet<ExecuteArgs>()

/** Git changed files a keeper's command was working on: its tool's record tells of files that went, so the next one starts clean. */
export function noteMixed(args: ExecuteArgs): void {
  mixed.add(args)
}

/** A keeper's command ended: one that did not end by itself leaves its note to the next run. */
export function keepNote(args: ExecuteArgs, hash: string, out: TaskOutcome): void {
  if (ended.has(args)) noteEnded(args)
  const stopped =
    out.status === 'aborted' || out.timedOut === true || STOPPED.has(out.exitCode ?? 0)
  const whole = !stopped && (out.exitCode ?? 0) <= 128
  // One stopped half way may have left half a page of theirs.
  if (whole) noteLater(args, false)
  if (!taskPolicy(args).keepOutputs && (args.node.addsToOutputsOf ?? []).length > 0)
    writeNote(wroteOf(args.run.workspaceRoot, args.node.id), [endedNow(args)])
  noteWritten(args, hash, whole && out.status !== 'failed' && out.status !== 'skipped')
  if (!isLocalExecutor(args.executor)) {
    noteRan(args, ELSEWHERE, false)
    // Its files land here later than any time noted.
    dropNote(wroteOf(args.run.workspaceRoot, args.node.id))
  } else if (out.status !== 'skipped') noteRan(args, hash, whole && out.status !== 'failed')
  if (mixed.has(args)) {
    const kept = args.run.keyedTasks && notesOf.get(args.run.keyedTasks)
    if (kept?.written.delete(fileOf(args)) === true) {
      writeNote(fileOf(args), [onSourceDisk(args.run.runStartedAtMs), ''])
      return
    }
  }
  if (whole) {
    noteWhole(args, hash)
    if (out.status === 'failed' && lacksCut(args) !== undefined)
      noteCut(args, lastCut(args), { ...cutNote(args), failed: hash })
    return
  }
  const notes = args.run.keyedTasks && notesOf.get(args.run.keyedTasks)
  const file = fileOf(args)
  if (notes?.written.delete(file) !== true) {
    // Another machine ran it, and its files came here half written. An earlier
    // run's note stands: this one laid its files beside what that one left.
    if (laidRows(args.run.cache, args.node.id) === undefined || !taskPolicy(args).keepOutputs)
      return
    if (Number.isFinite(readNote(file)[0])) return
    writeNote(file, [onSourceDisk(args.run.runStartedAtMs), hash])
  }
  if (!stopped) return
  writeNote(file, [startOf(args), hash, 'stopped'])
  writeNote(wroteOf(args.run.workspaceRoot, args.node.id), [endedNow(args)])
}

/** A keeper's files lie there whole: a vx killed later in the run leaves nothing half way (`noteLater`). */
export function noteWhole(args: ExecuteArgs, hash: string): void {
  const written = args.run.keyedTasks && notesOf.get(args.run.keyedTasks)?.written
  if (written === undefined) return
  if (!taskPolicy(args).keepOutputs) return
  const file = fileOf(args)
  if (!written.has(file)) return
  const now = endedNow(args)
  writeNote(file, [onSourceDisk(args.run.runStartedAtMs), hash, 'ended', now])
  writeNote(wroteOf(args.run.workspaceRoot, args.node.id), [now])
}

const wroteOf = (root: string, taskId: string): string => `${noteOf(root, taskId)}.wrote`

/** When the last command (stopped or not) or restore here was done of a keeper, or of one that adds to it. Unlike `fileOf`'s, it outlives the run. */
export function lastWrote(args: ExecuteArgs): number {
  const { node, run } = args
  const notes = run.keyedTasks && notesOf.get(run.keyedTasks)
  const at = notes?.wrote.get(fileOf(args)) ?? readNote(wroteOf(run.workspaceRoot, node.id))[0]
  if (!Number.isFinite(at)) return Number.POSITIVE_INFINITY
  // None of these has run since: each comes after this one.
  const later = (run.overlapping?.get(node.id) ?? []).map(
    (a) => readNote(wroteOf(run.workspaceRoot, a.id))[0],
  )
  return Math.max(at, ...later.filter((ms) => Number.isFinite(ms)))
}

const bootOf = (args: ExecuteArgs): string => `${fileOf(args)}.boot`

/** This task's files were read since the machine stopped, and none had lost its bytes. */
export function noteWholeSince(args: ExecuteArgs, bootMs: number): void {
  writeNote(bootOf(args), [bootMs])
}

export const wholeSince = (args: ExecuteArgs, bootMs: number): boolean =>
  readNote(bootOf(args))[0] === bootMs

const endOf = (args: ExecuteArgs): string => `${fileOf(args)}.end`

/** When the last command here of a keeper others add to ended: what it left is older, what they add newer. */
export function lastEnded(args: ExecuteArgs): number {
  const [at] = readNote(endOf(args))
  return Number.isFinite(at) ? at : Number.NEGATIVE_INFINITY
}

/** The tasks whose command ran, not one that failed before it (a dependency's download). */
const ended = new WeakSet<ExecuteArgs>()

/** After the command, whatever it came to; again once its outputs were saved, which moves their ctime. */
export function noteEnded(args: ExecuteArgs): void {
  const { cache } = args.node.config
  if (cache !== true || (args.node.outputsAddedToBy?.length ?? 0) === 0) return
  if (!taskPolicy(args).keepOutputs) return
  ended.add(args)
  writeNote(endOf(args), [fsClockNow(runClockDir(args.run.cacheDir, args.run.workspaceRoot))])
}

const ownOf = (args: ExecuteArgs): string => `${fileOf(args)}.own`

/** The files a keeper's last command here left as its own, or made while it was not cached; undefined where none was noted. */
export function lastOwnFiles(args: ExecuteArgs): ReadonlySet<string> | undefined {
  try {
    const rels = JSON.parse(noteText(ownOf(args))) as string[]
    return new Set(rels.map((r) => path.join(args.run.workspaceRoot, r)))
  } catch {
    return madeUncached(args)
  }
}

function madeUncached(args: ExecuteArgs): ReadonlySet<string> | undefined {
  if (args.node.config.cache !== true) return undefined
  const last = lastMade(args.run.workspaceRoot, args.node.id)
  return last === undefined || last.running || last.unknown.size > 0 ? undefined : last.made
}

/** For a keeper not cached any more: what the note of its last cached run calls its own. */
export function cachedBefore(args: ExecuteArgs): Made | undefined {
  const made = lastOwnFiles(args)
  return made && { made, unknown: new Set(), running: false }
}

/** After a run or hit of a task that is cached or cleans: what it made since is not in the note of its uncached ones. */
export function dropMade(args: ExecuteArgs): void {
  forgetMade(args.run, args.run.workspaceRoot, args.node.id)
}

/** After a keeper's run that was not cached: the notes of its last cached one tell of older files. */
export function dropOwnNotes(args: ExecuteArgs): void {
  for (const note of [ownOf(args), endOf(args)]) dropNote(note)
}

export function noteOwnFiles(args: ExecuteArgs, files: readonly string[]): void {
  writeNote(ownOf(args), [
    JSON.stringify(files.map((f) => path.relative(args.run.workspaceRoot, f))),
  ])
  dropMade(args)
}

const doubtOf = (args: ExecuteArgs): string => `${fileOf(args)}.doubt`

/**
 * What a keeper with nothing noted here kept without writing it, a dependant's files
 * perhaps: an entry that names them says nothing of whose they are.
 */
export function doubtedOwn(args: ExecuteArgs): ReadonlySet<string> {
  try {
    const rels = JSON.parse(noteText(doubtOf(args))) as string[]
    return new Set(rels.map((r) => path.join(args.run.workspaceRoot, r)))
  } catch {
    return new Set()
  }
}

export function noteDoubted(args: ExecuteArgs, files: readonly string[]): void {
  writeNote(doubtOf(args), [
    JSON.stringify(files.map((f) => path.relative(args.run.workspaceRoot, f))),
  ])
}

/** Drops those `lies` no longer says so of, for later runs too. */
export function stillDoubted(
  args: ExecuteArgs,
  lies: (abs: string) => boolean,
): ReadonlySet<string> {
  const was = doubtedOwn(args)
  const still = new Set([...was].filter((f) => lies(f) && lstatOrAbsent(f) !== undefined))
  if (still.size < was.size) noteDoubted(args, [...still])
  return still
}

const globsOf = (args: ExecuteArgs): string => `${fileOf(args)}.globs`

/** The output globs the last pass here of an uncached keeper left files under: no entry of it says so. */
export function lastGlobs(args: ExecuteArgs): readonly string[] {
  try {
    return JSON.parse(noteText(globsOf(args))) as string[]
  } catch {
    return []
  }
}

export function noteGlobs(args: ExecuteArgs, globs: readonly string[]): void {
  writeNote(globsOf(args), [JSON.stringify(globs)])
}

function readNote(
  file: string,
): [sinceMs: number, key?: string, stopped?: string, endedAt?: string, at?: string] {
  try {
    const [since, key, stopped, endedAt, at] = noteText(file).split(' ')
    return [Number.parseFloat(since!), key!, stopped!, endedAt!, at!]
  } catch {
    // None: the last run that touched it ended.
    return [Number.NaN]
  }
}

const takenOf = (root: string, taskId: string): string => `${noteOf(root, taskId)}.taken`

/** Whether an earlier run left that note, asked once a task. */
const takenBefore = new WeakMap<ExecuteArgs, boolean>()

/** By run: the tasks whose clean or restore took files away, a dependant's additions among them. */
const tookOf = new WeakMap<object, Map<string, ReadonlySet<string>>>()

/** `whole`: the dependants that lost none. */
export function tookFiles(args: ExecuteArgs, whole: ReadonlySet<string> = new Set()): void {
  const took = tookOf.get(args.run) ?? new Map<string, ReadonlySet<string>>()
  tookOf.set(args.run, took)
  const { id } = args.node
  took.set(id, new Set([...whole].filter((d) => took.get(id)?.has(d) !== false)))
}

/** For the next run of a task that lost files to one before it. */
export function noteTaken(root: string, taskId: string): void {
  writeNote(takenOf(root, taskId), [])
}

/** Whether a task `args`'s adds to took files away, this run or in one since its own last: its tool's record may name them still. */
export function additionsTaken(args: ExecuteArgs): boolean {
  const above = args.node.addsToOutputsOf ?? []
  if (above.length === 0) return false
  const took = tookOf.get(args.run)
  if (above.some((id) => took?.get(id)?.has(args.node.id) === false)) return true
  let before = takenBefore.get(args)
  if (before === undefined)
    takenBefore.set(args, (before = hasNote(takenOf(args.run.workspaceRoot, args.node.id))))
  return before
}

/** Once the task starts clean, or an entry of its lies there whole. */
export function takenMadeGood(args: ExecuteArgs): void {
  if ((args.node.addsToOutputsOf?.length ?? 0) === 0) return
  try {
    dropNote(takenOf(args.run.workspaceRoot, args.node.id))
  } catch {
    // Another user's note: the next run starts clean once more.
  }
}

const shortOf = (args: ExecuteArgs): string => `${fileOf(args)}.short`

/** What a step that starts clean wrote in a run that did not pass: no step after it has seen it. */
export function noteShort(args: ExecuteArgs, files: readonly string[]): void {
  const root = args.run.workspaceRoot
  if (files.length > 0)
    writeNote(shortOf(args), [JSON.stringify(files.map((f) => path.relative(root, f)))])
  else if (anyNote(args.run, root, '.short')) rmNote(shortOf(args))
}

export function lastShort(args: ExecuteArgs): ReadonlySet<string> {
  const root = args.run.workspaceRoot
  if (!anyNote(args.run, root, '.short')) return new Set()
  try {
    const files = JSON.parse(noteText(shortOf(args))) as string[]
    return new Set(files.map((f) => path.join(root, f)))
  } catch {
    return new Set()
  }
}

/** The run ended and dated what it had to: its notes go. */
export function clearKeptNotes(run: object): void {
  for (const file of notesOf.get(run)?.written ?? []) rmSync(file, { force: true })
  notesOf.delete(run)
}
