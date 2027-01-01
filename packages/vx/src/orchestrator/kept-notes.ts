// A task that keeps its outputs (`outputs.clean: false`) builds on what it
// finds. A vx killed outright, or a command stopped or crashed half way, leaves
// files part old, part new: a tool that trusts its own record (`tsc`'s
// `.tsbuildinfo`) or a file's date took them for done, and the mix was saved
// under the next key. So a note names the task, the run's start and its key
// before its files are touched, and goes when the run ends. One still there is
// a killed run's, or stays for a command that did not end by itself: what it
// wrote is set aside. The next command that passes makes it again, or its tool
// recorded it as made: then it goes back, or the command starts clean.

import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { committedFiles } from '../cache/index.js'
import { fsClockNow, onSourceDisk, runClockDir } from '../memo/index.js'
import { lstatOrAbsent, xxh3hex } from '../util/index.js'
import type { TaskOutcome } from '../graph/index.js'
import type { ExecuteArgs } from './execute-task.js'
import {
  backdateOutputs,
  outputsListed,
  outputsMovedSince,
  outputsWrittenSince,
} from './input-recheck.js'
import { laidRows } from './laid-rows.js'
import { isLocalExecutor } from './local-executor.js'

import { taskPolicy } from './task-policy.js'

const notesIn = (root: string): string => path.join(root, '.vx', 'cache', 'kept')

const noteOf = (root: string, taskId: string): string => path.join(notesIn(root), xxh3hex(taskId))

/** By folder of notes: the names in it as a run took its turn, and what this process wrote since. */
const listed = new Map<string, { names: Set<string>; runs: number }>()

/**
 * Lists the notes of `root` once for a run that holds its lock, so that asking for one that is not
 * there costs no call: most are not. No other process writes one until the function returned is called.
 */
export function listNotes(root: string): () => void {
  const dir = notesIn(root)
  let is = listed.get(dir)
  if (is === undefined) {
    let names: string[] = []
    try {
      names = readdirSync(dir)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return () => {}
    }
    listed.set(dir, (is = { names: new Set(names), runs: 0 }))
  }
  const its = is
  its.runs++
  return () => {
    if (--its.runs === 0) listed.delete(dir)
  }
}

const listedLess = (file: string): boolean =>
  listed.get(path.dirname(file))?.names.has(path.basename(file)) === false

const listNote = (file: string): void =>
  void listed.get(path.dirname(file))?.names.add(path.basename(file))

const NO_NOTE = new Error('no such note')

/** The text of a note; throws where there is none. */
function noteText(file: string): string {
  if (listedLess(file)) throw NO_NOTE
  return readFileSync(file, 'utf8')
}

function writeNote(file: string, words: readonly (string | number)[]): void {
  const text = words.join(' ')
  listNote(file)
  try {
    try {
      writeFileSync(file, text)
    } catch {
      mkdirSync(path.dirname(file), { recursive: true })
      writeFileSync(file, text)
    }
  } catch {
    // A tree vx cannot write: the run goes on as it did without a note.
  }
}

const kinds = new WeakMap<object, ReadonlySet<string>>()

/** Whether a run before `run` left a note of this kind at all: asked once a run, a hash per task spared. */
function anyNote(run: object, root: string, kind: string): boolean {
  let left = kinds.get(run)
  if (left === undefined) {
    try {
      left = new Set(readdirSync(notesIn(root)).map(path.extname))
    } catch {
      left = new Set()
    }
    kinds.set(run, left)
  }
  return left.has(kind)
}

function dropNote(file: string): void {
  if (listedLess(file)) return
  try {
    rmSync(file, { force: true })
  } catch {
    // A tree vx cannot write: as `writeNote`.
  }
}

type KeyRows = NonNullable<ReturnType<NonNullable<ExecuteArgs['run']['keyRowsOf']>>>

interface RunNotes {
  /** The notes this run wrote, gone at its end. */
  readonly written: Set<string>
  /** The tasks whose files an earlier run left half way. */
  readonly half: Set<string>
  /** By note, when the first of the stopped runs began that this one goes on from. */
  readonly since: Map<string, number>
  /** By note, the key its task ran or was restored under. */
  readonly keys: Map<string, string>
  /** By note, `lastWrote` as it was before. */
  readonly wrote: Map<string, number>
}
const notesOf = new WeakMap<object, RunNotes>()

const fileOf = (args: ExecuteArgs): string => noteOf(args.run.workspaceRoot, args.node.id)

/** Before a keeper's command or restore under `hash`: a killed run's files dated back, and this run's own note. */
export async function noteKept(args: ExecuteArgs, hash: string, hit = false): Promise<void> {
  const policy = taskPolicy(args)
  const run = args.run.keyedTasks

  if (!policy.remembers || run === undefined) return
  const file = fileOf(args)
  let notes = notesOf.get(run)
  if (notes === undefined)
    notesOf.set(
      run,
      (notes = {
        written: new Set(),
        half: new Set(),
        since: new Map(),
        keys: new Map(),
        wrote: new Map(),
      }),
    )
  if (notes.written.has(file)) return
  const [sinceMs, key, stopped, endedAt] = readNote(file)
  if (Number.isFinite(sinceMs)) {
    // Stopped, not killed, the command could end its last file. Under the same
    // key what it left is of these very sources, and going on from it is how a
    // build longer than its timeout gets done. One that had ended left nothing half way, unless
    // something has written there since.
    const goesOn = stopped === 'stopped' && key === hash
    const whole =
      goesOn ||
      (stopped === 'ended' &&
        !(await outputsMovedSince(args, policy.outputs, policy.wsOutputs, Number(endedAt))))
    // What a command that did not end wrote may be half a file, or of a source edited since. The
    // rest is as the last whole build left it, and its tool's record tells of that one.
    const cut = !whole && !hit && stopped !== 'ended' && (await cutOff(args, key, sinceMs))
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

/** After a save withheld dated the outputs back: what had ended here has so still. */
export function noteDatedBack(args: ExecuteArgs, hash: string): void {
  noteWhole(args, hash)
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

/**
 * Whether a clean start would cost a task pages for good: all go, and it declares one folder
 * alone, so no record beside that goes with them.
 */
function cleanLoses(args: ExecuteArgs): boolean {
  const { outputs, wsOutputs } = taskPolicy(args)
  const tops = (globs: readonly string[]): string[] =>
    globs.filter((g) => !g.startsWith('!')).map((g) => g.split('/', 1)[0]!)
  return new Set([...tops(outputs), ...tops(wsOutputs).map((t) => `/${t}`)]).size === 1
}

/** Sets aside what a run that did not end wrote, noted for `lacksCut`; false where the outputs start clean. */
async function cutOff(
  args: ExecuteArgs,
  key: string | undefined,
  sinceMs: number,
): Promise<boolean> {
  const { run } = args
  if (!key) return false
  const { outputs, wsOutputs } = taskPolicy(args)
  const held = heldByGit(args)
  const { folders = {}, by: was = {}, emptied = [] } = cutNote(args) ?? {}
  const files = await outputsWrittenSince(
    args,
    outputs,
    wsOutputs,
    sinceMs,
    held,
    (dir, ctimeMs) => folders[path.relative(run.workspaceRoot, dir)] === ctimeMs,
  )
  if (files === undefined) return false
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
  if (bare && ran.includes(UNKNOWN))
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
function lastRan(args: ExecuteArgs): readonly string[] {
  try {
    return noteText(ranOf(args)).split(' ')
  } catch {
    return []
  }
}

export function noteRan(args: ExecuteArgs, hash: string, passed: boolean): void {
  if (!taskPolicy(args).remembers) return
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
  const stopped =
    out.status === 'aborted' || out.timedOut === true || STOPPED.has(out.exitCode ?? 0)
  const whole = !stopped && (out.exitCode ?? 0) <= 128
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
    if (laidRows(args.run.cache, args.node.id) === undefined || !taskPolicy(args).remembers) return
    if (Number.isFinite(readNote(file)[0])) return
    writeNote(file, [onSourceDisk(args.run.runStartedAtMs), hash])
  }
  if (!stopped) return
  writeNote(file, [startOf(args), hash, 'stopped'])
  writeNote(wroteOf(args.run.workspaceRoot, args.node.id), [endedNow(args)])
}

/** A keeper's files lie there whole: a vx killed later in the run leaves nothing half way. */
export function noteWhole(args: ExecuteArgs, hash: string): void {
  const written = args.run.keyedTasks && notesOf.get(args.run.keyedTasks)?.written
  if (written === undefined) return
  if (!taskPolicy(args).remembers) return
  const file = fileOf(args)
  if (!written.has(file)) return
  const now = endedNow(args)
  writeNote(file, [onSourceDisk(args.run.runStartedAtMs), hash, 'ended', now])
  writeNote(wroteOf(args.run.workspaceRoot, args.node.id), [now])
}

const wroteOf = (root: string, taskId: string): string => `${noteOf(root, taskId)}.wrote`

/** When the last command (stopped or not) or restore here was done of a keeper. Unlike `fileOf`'s, it outlives the run. */
export function lastWrote(args: ExecuteArgs): number {
  const { node, run } = args
  const notes = run.keyedTasks && notesOf.get(run.keyedTasks)
  const at = notes?.wrote.get(fileOf(args)) ?? readNote(wroteOf(run.workspaceRoot, node.id))[0]
  return Number.isFinite(at) ? at : Number.POSITIVE_INFINITY
}

const bootOf = (args: ExecuteArgs): string => `${fileOf(args)}.boot`

/** This task's files were read since the machine stopped, and none had lost its bytes. */
export function noteWholeSince(args: ExecuteArgs, bootMs: number): void {
  writeNote(bootOf(args), [bootMs])
}

export const wholeSince = (args: ExecuteArgs, bootMs: number): boolean =>
  readNote(bootOf(args))[0] === bootMs

const ownOf = (args: ExecuteArgs): string => `${fileOf(args)}.own`

/** The files a cached keeper's last command here left; undefined where none was noted. */
export function lastOwnFiles(args: ExecuteArgs): ReadonlySet<string> | undefined {
  try {
    const rels = JSON.parse(noteText(ownOf(args))) as string[]
    return new Set(rels.map((r) => path.join(args.run.workspaceRoot, r)))
  } catch {
    return undefined
  }
}

/** Undefined `files`: what is noted tells of older ones. */
export function noteOwnFiles(args: ExecuteArgs, files: readonly string[] | undefined): void {
  if (files === undefined) return dropNote(ownOf(args))
  writeNote(ownOf(args), [
    JSON.stringify(files.map((f) => path.relative(args.run.workspaceRoot, f))),
  ])
}

const hollowOf = (root: string): string => path.join(notesIn(root), 'hollow')

/** The files a command here made empty or with a hole: a stop of the machine did not do it. */
export function lastHollow(root: string): ReadonlySet<string> {
  try {
    const rels = JSON.parse(noteText(hollowOf(root))) as string[]
    return new Set(rels.map((rel) => path.join(root, rel)))
  } catch {
    return new Set()
  }
}

/** `made`: of `found`, the hollow ones. */
export function noteHollow(root: string, made: readonly string[], found: readonly string[]): void {
  const before = lastHollow(root)
  if (before.size === 0 && made.length === 0) return
  const now = new Set(before)
  for (const f of found) now.delete(f)
  for (const f of made) now.add(f)
  if (now.size === before.size && [...now].every((f) => before.has(f))) return
  writeNote(hollowOf(root), [JSON.stringify([...now].map((f) => path.relative(root, f)))])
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
): [sinceMs: number, key?: string, stopped?: string, endedAt?: string] {
  try {
    const [since, key, stopped, endedAt] = noteText(file).split(' ')
    return [Number.parseFloat(since!), key!, stopped!, endedAt!]
  } catch {
    // None: the last run that touched it ended.
    return [Number.NaN]
  }
}

/** The run ended and dated what it had to: its notes go. */
export function clearKeptNotes(run: object): void {
  for (const file of notesOf.get(run)?.written ?? []) rmSync(file, { force: true })
  notesOf.delete(run)
}
