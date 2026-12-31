// Which files the last run of a task left in outputs it shares with the tasks
// before it: a run that saved no entry has no other list of them.

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import type { GitFilesCache } from '../cache/index.js'
import type { TaskNode } from '../graph/index.js'
import {
  expandEnvNames,
  isLiteralPattern,
  lstatOrAbsent,
  outputMatcher,
  relPosix,
  splitTaskId,
  taskEnvSource,
  xxh3hex,
} from '../util/index.js'
import { stampGrainMs } from '../memo/index.js'
import { PROJECT_CONFIG_FILENAMES } from '../workspace/index.js'
import { digestOf, identityOf } from './committed-notes.js'

const notesIn = (root: string): string => path.join(root, '.vx', 'cache', 'kept')

export const noteOf = (root: string, taskId: string): string =>
  path.join(notesIn(root), xxh3hex(taskId))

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

export const hasNote = (file: string): boolean => !listedLess(file) && existsSync(file)

const NO_NOTE = new Error('no such note')

/** The text of a note; throws where there is none. */
export function noteText(file: string): string {
  if (listedLess(file)) throw NO_NOTE
  return readFileSync(file, 'utf8')
}

export function writeNote(file: string, words: readonly (string | number)[]): void {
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

export interface AddedStat {
  readonly ino: number
  readonly ctimeMs: number
  readonly size: number
  readonly mtimeMs: number
}

const hollowOf = (root: string): string => path.join(notesIn(root), 'hollow')

/** The files a command here made empty or with a hole: a stop of the machine did not do it. */
export function lastHollow(root: string): ReadonlySet<string> {
  return new Set(filesOf(root, hollowOf(root)).keys())
}

/** `made`: of `found`, the hollow ones. */
export function noteHollow(root: string, made: readonly string[], found: readonly string[]): void {
  const before = lastHollow(root)
  if (before.size === 0 && made.length === 0) return
  const now = new Set(before)
  for (const f of found) now.delete(f)
  for (const f of made) now.add(f)
  if (now.size === before.size && [...now].every((f) => before.has(f))) return
  writeFiles(root, hollowOf(root), new Map([...now].map((f) => [f, ''])))
}

/**
 * What a note says of `abs`, now `st`: its bytes too where a write in the same whole second
 * would keep its stamp, or where its write time is one a tool gave it. `was`, an earlier
 * note's word of it, says them still where its change time does. `exact`: its bytes always,
 * as a task after it in the run gets the same write time from vx.
 */
export const addedAs = (abs: string, st: AddedStat, was?: string, exact = false): string => {
  const whole = stampGrainMs(st.ctimeMs) !== 0
  if (was !== undefined && !whole && was.startsWith(`${identityOf(st)}:`)) return was
  const bytes =
    exact || whole || Math.abs(st.ctimeMs - st.mtimeMs) > 1000 ? digestOf(abs) : undefined
  return wordOf(st, bytes ?? '')
}

const wordOf = (st: AddedStat, digest: string): string =>
  `${identityOf(st)}:${digest}:${st.size}:${st.mtimeMs}`

/**
 * Whether `abs`, now `st`, is the file `was` tells of (an `addedAs`), unwritten since. In a
 * copied or unpacked checkout each has a new inode and change time: its size and write time
 * tell, the latter in whole seconds out of a `tar`.
 */
export function sameAdded(was: string, abs: string, st: AddedStat): boolean {
  const [ino, ctime, digest, size, mtime] = was.split(':')
  const alike = (): boolean => !digest || digest === digestOf(abs)
  if (`${ino}:${ctime}` === identityOf(st)) return stampGrainMs(st.ctimeMs) === 0 || alike()
  if (size === undefined || Number(size) !== st.size) return false
  // Some copies keep the write time to the millisecond.
  const at = Number(mtime)
  const dated = Math.abs(at - st.mtimeMs) <= 1 || Math.floor(at / 1000) * 1000 === st.mtimeMs
  return dated && alike()
}

/**
 * Whether `abs` holds the bytes `was` tells of, whoever wrote them last. With `st`, its stat now,
 * they are read only where that does not tell.
 */
export function holdsBytesOf(was: string, abs: string, st?: AddedStat): boolean {
  const [ino, ctime, digest, size] = was.split(':')
  if (digest === undefined || digest === '') return false
  if (st !== undefined) {
    if (size !== undefined && Number(size) !== st.size) return false
    if (stampGrainMs(st.ctimeMs) === 0 && `${ino}:${ctime}` === identityOf(st)) return true
  }
  return digest === digestOf(abs)
}

/** `word`, an `addedAs`, with the rights the file had. */
export const withRights = (word: string, mode: number | undefined): string =>
  [...word.split(':').slice(0, 5), ...(mode === undefined ? [] : [mode & 0o777])].join(':')

export function rightsOf(word: string): number | undefined {
  const mode = word.split(':')[5]
  return mode === undefined ? undefined : Number(mode)
}

const addedOf = (root: string, taskId: string): string => `${noteOf(root, taskId)}.added`

/**
 * What the last run here of a task that saves no entry added to another's
 * outputs, each file (absolute) as it was then (`addedAs`).
 */
export function lastAdded(root: string, taskId: string): ReadonlyMap<string, string> {
  return filesOf(root, addedOf(root, taskId))
}

function filesOf(root: string, note: string): ReadonlyMap<string, string> {
  try {
    const rows = JSON.parse(noteText(note)) as [string, string][]
    return new Map(rows.map(([rel, id]) => [path.join(root, rel), id]))
  } catch {
    return new Map()
  }
}

function writeFiles(root: string, note: string, files: ReadonlyMap<string, string>): void {
  const rows = [...files].map(([abs, id]) => [path.relative(root, abs), id])
  writeNote(note, [JSON.stringify(rows)])
}

const NO_SOURCE = '?'
const tookOf = (root: string, taskId: string): string => `${noteOf(root, taskId)}.took`

/** A file a later task removed: what was made of it, and whether a source had its name. */
export interface Took {
  to: readonly string[]
  sourced: boolean
  /** What that task's key folded then (`OutputGuard.keyedBy`); '' where its command failed. */
  by: string
}

/**
 * The files of a task above that this one removed in an earlier run here, gone
 * still: the tool that made them may not write them again, so a run that finds nothing to
 * remove tells nothing. Till that task ran from nothing (`dropTook`). Of a cached one's
 * nothing is heeded till it is uncached (`tookOfUncached`).
 */
export function tookAs(root: string, taskId: string): ReadonlyMap<string, Took> {
  const took = [...filesOf(root, tookOf(root, taskId))]
  return new Map(
    took
      .filter(([f]) => lstatOrAbsent(f) === undefined)
      .map(([f, was]) => {
        const [first = '', ...rels] = was.split('\0')
        const sourced = !first.startsWith(NO_SOURCE)
        const to = rels.filter((rel) => rel !== '').map((rel) => path.join(root, rel))
        return [f, { to, sourced, by: sourced ? first : first.slice(NO_SOURCE.length) }]
      }),
  )
}

/** What it made of the files it removed (`x.mjs` of `x.js`). */
export const movedBy = (root: string, taskId: string): ReadonlySet<string> =>
  new Set([...tookAs(root, taskId).values()].flatMap(({ to }) => to))

/** Of what `tookAs` told once: what lies there again. */
export function tookBack(root: string, taskId: string): ReadonlySet<string> {
  const took = [...filesOf(root, tookOf(root, taskId)).keys()]
  return new Set(took.filter((f) => lstatOrAbsent(f) !== undefined))
}

export function noteTook(root: string, taskId: string, files: ReadonlyMap<string, Took>): void {
  const before = tookAs(root, taskId)
  if (files.size === 0 && before.size === 0 && !hasNote(tookOf(root, taskId))) return
  const took = [...before, ...files].map(([f, { to, sourced, by }]): [string, string] => [
    f,
    [(sourced ? '' : NO_SOURCE) + by, ...to.map((abs) => path.relative(root, abs))].join('\0'),
  ])
  writeFiles(root, tookOf(root, taskId), new Map(took))
}

const joinedOf = (root: string, taskId: string): string => `${noteOf(root, taskId)}.joined`

/**
 * What this task made of all the pages it removed (a bundle and its map), none of one page alone.
 * One named like inputs of its own may be of those: not told once they are all gone.
 */
export function lastJoined(root: string, taskId: string): string[] {
  const there = (rel: string): boolean => lstatOrAbsent(path.join(root, rel)) !== undefined
  return [...filesOf(root, joinedOf(root, taskId))].flatMap(([f, of]) =>
    of === '' || of.split('\0').some(there) ? [f] : [],
  )
}

/** `files`: each with the inputs that have its name. */
export function noteJoined(
  root: string,
  taskId: string,
  files: ReadonlyMap<string, readonly string[]>,
): void {
  if (files.size === 0) return
  // One of another run may hold pages nobody writes again.
  const joined = new Map(
    [...filesOf(root, joinedOf(root, taskId))].filter(([f]) => lstatOrAbsent(f) !== undefined),
  )
  for (const [f, of] of files) joined.set(f, of.map((p) => path.relative(root, p)).join('\0'))
  writeFiles(root, joinedOf(root, taskId), joined)
}

/** A task above made all of its files anew: what `taskId` removed of them before tells nothing now. */
export function dropTook(root: string, taskId: string, made: (abs: string) => boolean): void {
  const took = filesOf(root, tookOf(root, taskId))
  if (took.size === 0) return
  const others = [...took].filter(([f]) => !made(f))
  writeFiles(root, tookOf(root, taskId), new Map(others))
}

const stampedOf = (root: string, taskId: string): string => `${noteOf(root, taskId)}.stamped`

/**
 * The files its last run here found and wrote again (a stamp on another's page), each as it
 * left it: a run that saves nothing (`--no-cache`) leaves no entry that says so.
 */
export function lastStamped(root: string, taskId: string): ReadonlyMap<string, string> {
  return filesOf(root, stampedOf(root, taskId))
}

/** The key those were written under, by its run or its hit. */
export function stampedKey(root: string, taskId: string): string | undefined {
  try {
    return noteText(`${stampedOf(root, taskId)}by`).trim()
  } catch {
    return undefined
  }
}

/** None after a run that failed, half way maybe, or was made on another machine. */
export function noteStampedKey(root: string, taskId: string, hash: string | undefined): void {
  if (hash === undefined) return dropNote(`${stampedOf(root, taskId)}by`)
  const noted = hasNote(stampedOf(root, taskId)) || hasNote(tookOf(root, taskId))
  if (noted && stampedKey(root, taskId) !== hash) writeNote(`${stampedOf(root, taskId)}by`, [hash])
}

const intoOf = (root: string, taskId: string): string => `${noteOf(root, taskId)}.into`

/**
 * The pages it wrote again that an uncached step above has written into since, with this task's
 * bytes in them maybe, in runs that never got to this task (the step failed half way).
 */
export function lastInto(root: string, taskId: string): ReadonlySet<string> {
  return new Set(filesOf(root, intoOf(root, taskId)).keys())
}

export function noteInto(root: string, taskId: string, files: readonly string[]): void {
  if (files.length === 0) return
  const into = new Set([...lastInto(root, taskId), ...files])
  writeFiles(root, intoOf(root, taskId), new Map([...into].map((f) => [f, ''])))
}

export function noteStamped(root: string, taskId: string, files: ReadonlyMap<string, string>) {
  if (files.size > 0 || hasNote(stampedOf(root, taskId)))
    writeFiles(root, stampedOf(root, taskId), files)
}

/** Those of `lastInto` it wrote or laid since, or that were made from nothing: told no more. */
export function dropInto(root: string, taskId: string, told: (abs: string) => boolean): void {
  const into = filesOf(root, intoOf(root, taskId))
  if (into.size === 0) return
  writeFiles(root, intoOf(root, taskId), new Map([...into].filter(([f]) => !told(f))))
}

const overOf = (root: string, taskId: string): string => `${noteOf(root, taskId)}.over`

/**
 * Whether a step that keeps its outputs wrote into a later task's page where it found one (a
 * banner): `new` till a run of it that started clean told whose they are.
 */
export function writesOver(root: string, taskId: string): 'new' | 'known' | undefined {
  try {
    return noteText(overOf(root, taskId)) === 'new' ? 'new' : 'known'
  } catch {
    return undefined
  }
}

export function noteOver(root: string, taskId: string, over: 'new' | 'known' | undefined): void {
  if (over === undefined) dropNote(overOf(root, taskId))
  else writeNote(overOf(root, taskId), [over])
}

const addersOf = (root: string, taskId: string): string => `${noteOf(root, taskId)}.adders`

/** A task that added to another's outputs here. */
export interface Adder {
  readonly id: string
  readonly projectDir: string
  /** What an uncached one does, but for its name: a hash of its command, `define`s and outputs. */
  readonly does?: string | undefined
  /** One such with `clean: false`, unless another may do its work since. */
  readonly keeps?: true | undefined
}

/** The tasks that added to a task's outputs here: one may be in the config of another branch only. */
export function lastAdders(run: object, root: string, taskId: string): readonly Adder[] {
  if (!anyNote(run, root, '.adders')) return []
  return addersNoted(root, taskId)
}

function addersNoted(root: string, taskId: string): readonly Adder[] {
  try {
    const rows = JSON.parse(noteText(addersOf(root, taskId))) as string[][]
    return rows.map(([id, dir, does, keeps]) => ({
      id: id!,
      projectDir: path.join(root, dir!),
      does,
      keeps: keeps === undefined ? undefined : true,
    }))
  } catch {
    return []
  }
}

/** Whether `taskId` ran here before, adding to another's outputs. */
export function hasAdded(root: string, taskId: string): boolean {
  return hasNote(addedOf(root, taskId))
}

/**
 * `adder` ran or was laid here beside what task `taskId` left. A new uncached one may have taken
 * the place of those out of the config (not in `here`): their pages are kept for them no more.
 */
export function noteAdder(
  root: string,
  taskId: string,
  adder: Adder,
  here: readonly { readonly id: string }[] = [],
): void {
  const adders = addersNoted(root, taskId)
  const was = adders.find((a) => a.id === adder.id)
  if (was?.projectDir === adder.projectDir && was.does === adder.does && was.keeps === adder.keeps)
    return
  const others = adders.filter((a) => a !== was)
  const replaces = was === undefined && adder.does !== undefined
  const goes = (a: Adder): boolean => replaces && !here.some((h) => h.id === a.id)
  writeAdders(root, taskId, [
    ...others.map((a) => (goes(a) ? { ...a, keeps: undefined } : a)),
    adder,
  ])
}

function writeAdders(root: string, taskId: string, adders: readonly Adder[]): void {
  const rows = adders.map((a) => [
    a.id,
    path.relative(root, a.projectDir),
    ...(a.does === undefined ? [] : [a.does]),
    ...(a.keeps === undefined ? [] : ['keeps']),
  ])
  writeNote(addersOf(root, taskId), [JSON.stringify(rows)])
}

interface BesideArgs {
  readonly node: { readonly id: string; readonly addsToOutputsOf?: readonly string[] }
  readonly run: {
    readonly workspaceRoot: string
    readonly overlapping?: ReadonlyMap<string, readonly { readonly id: string }[]>
  }
}

const besideOf = (root: string, taskId: string): string => `${noteOf(root, taskId)}.beside`

/** Each entry of the task with the steps it shared its outputs with then, the one laid last at the end. */
function besideRows(root: string, taskId: string): [hash: string, steps: string[]][] {
  try {
    return JSON.parse(noteText(besideOf(root, taskId))) as [string, string[]][]
  } catch {
    return []
  }
}

/**
 * The entries of `taskId` saved or laid here while it shared its outputs with `step`: one that
 * is not among them may be of a branch where both are one step.
 */
export function laidBeside(root: string, taskId: string, step: string): ReadonlySet<string> {
  const rows = besideRows(root, taskId).filter(([, steps]) => steps.includes(step))
  return new Set(rows.map(([hash]) => hash))
}

/** Of `entries`, the one of `taskId` saved or laid here last while it shared its outputs with others. */
export function laidLast(
  root: string,
  taskId: string,
  entries: readonly string[],
): string | undefined {
  const known = new Set(entries)
  // A run that failed or was not saved has a row and no entry.
  return besideRows(root, taskId).findLast(([hash]) => known.has(hash))?.[0]
}

export function noteLaidBeside({ node, run }: BesideArgs, hash: string): void {
  const later = run.overlapping?.get(node.id) ?? []
  const steps = [...(node.addsToOutputsOf ?? []), ...later.map((a) => a.id)]
  if (steps.length === 0) return
  const rows = besideRows(run.workspaceRoot, node.id)
  const last = rows.at(-1)
  if (last?.[0] === hash && steps.every((s) => last[1].includes(s))) return
  const now: [string, string[]] = [hash, steps]
  const others = rows.filter(([h]) => h !== hash).slice(-99)
  writeNote(besideOf(run.workspaceRoot, node.id), [JSON.stringify([...others, now])])
}

const elsewhereOf = (root: string, taskId: string): string => `${noteOf(root, taskId)}.elsewhere`

/** Another machine ran the task: what it sent is in no note here, and `lastAdded` is an older run's. */
export function noteElsewhere(root: string, taskId: string): void {
  writeNote(elsewhereOf(root, taskId), [])
}

export const ranElsewhere = (root: string, taskId: string): boolean =>
  hasNote(elsewhereOf(root, taskId))

const unknownOf = (root: string, taskId: string): string => `${noteOf(root, taskId)}.unknown`

/** Files a task's first run here with no note of it found beside another's, that no entry names. */
export interface Unknown {
  /** Each workspace-relative, with its mtime as the task's last command left it. */
  readonly files: readonly (readonly [rel: string, mtimeMs: number])[]
  /** One of them it wrote again since: its tool's record, which may name the others. */
  readonly rewrote: boolean
  /** The task's command had not ended: it may have written any of them. */
  readonly running?: boolean
}

/** Undefined where vx forgot, never knew, or did not look. */
export function lastUnknown(root: string, taskId: string): Unknown | undefined {
  try {
    return JSON.parse(noteText(unknownOf(root, taskId))) as Unknown
  } catch {
    return undefined
  }
}

/**
 * Those that lie there still (absolute). One newer than the note another task wrote, or a
 * person: no record of this one's. vx dates files back only, a killed run's among them.
 */
export function stillUnknown(root: string, unknown: Unknown): string[] {
  return unknown.files.flatMap(([rel, mtimeMs]) => {
    const abs = path.join(root, rel)
    const at = lstatOrAbsent(abs)?.mtimeMs
    return at !== undefined && (unknown.running === true || at <= mtimeMs) ? [abs] : []
  })
}

/**
 * Whether what `lastAdded` names may go before the task runs. Not where its tool's record
 * may lie there unnamed: cleared in part, that tells of pages that went.
 */
export function addedMayGo(root: string, taskId: string): boolean {
  const unknown = lastUnknown(root, taskId)
  if (unknown === undefined || unknown.running === true) return false
  return !unknown.rewrote || stillUnknown(root, unknown).length === 0
}

export function noteUnknown(root: string, taskId: string, unknown: Unknown): void {
  writeNote(unknownOf(root, taskId), [JSON.stringify(unknown)])
}

const allNamedOf = (root: string, taskId: string): string => `${noteOf(root, taskId)}.named`

/**
 * Before anyone looked for unknown files: whether `lastAdded` names each file the task wrote
 * since its first note. One it had found and wrote again it does not: its tool's record, perhaps.
 */
export function allNamed(root: string, taskId: string): boolean {
  try {
    return noteText(allNamedOf(root, taskId)) === 'yes'
  } catch {
    // None yet, or notes an older vx left: only a first one can tell.
    return !hasNote(addedOf(root, taskId))
  }
}

const theirsOf = (root: string, taskId: string): string => `${noteOf(root, taskId)}.theirs`

/**
 * The files beside a task's own that were another's for sure when it last ran or was laid
 * here: made while it was not running. Each as it was then (`addedAs`).
 */
export function lastTheirs(root: string, taskId: string): ReadonlyMap<string, string> {
  return filesOf(root, theirsOf(root, taskId))
}

export function noteTheirs(root: string, taskId: string, files: ReadonlyMap<string, string>): void {
  writeFiles(root, theirsOf(root, taskId), files)
}

const laidOf = (root: string, taskId: string): string => `${noteOf(root, taskId)}.laid`

/** The files an uncached task that keeps its outputs wrote here, each as it left it (`addedAs`): no entry names them. */
export function lastLaid(root: string, taskId: string): ReadonlyMap<string, string> {
  return filesOf(root, laidOf(root, taskId))
}

export function noteLaid(root: string, taskId: string, files: ReadonlyMap<string, string>): void {
  writeFiles(root, laidOf(root, taskId), files)
}

const madeOf = (root: string, taskId: string): string => `${noteOf(root, taskId)}.made`

/** Whose the files in the folder of an uncached task that keeps its outputs are, by path: whoever wrote them last. */
export interface Made {
  /** Not there before a run of it, there after: its own, and never lost since. */
  readonly made: ReadonlySet<string>
  /** There before the first run that noted anything, or since one that was killed: anyone's. */
  readonly unknown: ReadonlySet<string>
  /** Its command had not ended. */
  readonly running: boolean
  /** A hash of the command that ran last (it may hold a secret); undefined in a note taken from another. */
  readonly by?: string
  /** Of `made`: what an earlier command wrote and that one left. */
  readonly older?: ReadonlySet<string>
  /** Of `made`: what it wrote while a task that adds to it was not in the config, by that one's id; `*`: while none was. */
  readonly alone?: ReadonlyMap<string, ReadonlySet<string>>
}

/** Undefined where vx forgot, or never knew. */
export function lastMade(root: string, taskId: string): Made | undefined {
  try {
    const note = JSON.parse(noteText(madeOf(root, taskId))) as {
      made: string[]
      unknown: string[]
      running?: boolean
      by?: string
      older?: string[]
      alone?: Record<string, string[]>
    }
    const at = (rels: string[]): Set<string> => new Set(rels.map((r) => path.join(root, r)))
    const { made, unknown, running, by, older, alone } = note
    return {
      made: at(made),
      unknown: at(unknown),
      running: running === true,
      ...(by === undefined ? {} : { by }),
      ...(older === undefined ? {} : { older: at(older) }),
      ...(alone === undefined
        ? {}
        : { alone: new Map(Object.entries(alone).map(([id, f]) => [id, at(f)])) }),
    }
  } catch {
    return undefined
  }
}

/** The files a task wrote while `step`, which adds to it, was not in the config. */
export const madeWithout = (last: Made | undefined, step: string): ReadonlySet<string> =>
  new Set([...(last?.alone?.get('*') ?? []), ...(last?.alone?.get(step) ?? [])])

const kinds = new WeakMap<object, ReadonlySet<string>>()

/** Whether a run before `run` left a note of this kind at all: asked once a run, a hash per task spared. */
export function anyNote(run: object, root: string, kind: string): boolean {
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

const aloneOf = (root: string, taskId: string): string => `${noteOf(root, taskId)}.alone`

/**
 * An uncached task that keeps its outputs ran with none that adds to them: all that lies there
 * is its own, while it is one command (told by a hash: it may hold a secret). Not once another
 * ran there: what that one made this one may not.
 */
export function noteAlone(root: string, taskId: string, command: string): void {
  const note = aloneOf(root, taskId)
  const by = xxh3hex(command)
  const was = readAlone(note)
  if (was !== by && was !== 'several') writeNote(note, [was === undefined ? by : 'several'])
}

/**
 * Of the tasks that add to each keeper's outputs: one that never ran here takes over the notes of
 * one that is out of the config, was in its place and did the very same (a renamed task). Its
 * tool, up to date, writes nothing, so no run of its own would tell whose the pages are.
 */
export function followRenames<T extends Adder>(
  root: string,
  adders: ReadonlyMap<string, readonly T[]>,
  adderOf: (task: T) => Adder,
): void {
  if (!anyNote(adders, root, '.adders')) return
  const moved = new Map<string, string>()
  for (const [keeper, here] of adders) {
    const noted = addersNoted(root, keeper)
    const away = noted.filter((a) => a.does !== undefined && !here.some((n) => n.id === a.id))
    for (const was of away) {
      const same = (n: T): boolean =>
        adderOf(n).does === was.does && n.projectDir === was.projectDir && !hasAdded(root, n.id)
      const fits = moved.has(was.id)
        ? here.filter((n) => n.id === moved.get(was.id))
        : here.filter(same)
      if (fits.length !== 1) continue
      const [now] = fits
      if (!moved.has(was.id)) moveNotes(root, was.id, now!.id)
      moved.set(was.id, now!.id)
      const rows = addersNoted(root, keeper)
        .filter((a) => a.id !== was.id && a.id !== now!.id)
        .concat(adderOf(now!))
      writeAdders(root, keeper, rows)
    }
  }
}

/** `keep`: that one's stay too. */
function moveNotes(root: string, from: string, to: string, keep = false): void {
  const [was, now] = [noteOf(root, from), noteOf(root, to)]
  try {
    for (const f of readdirSync(path.dirname(was)))
      if (path.parse(f).name === path.basename(was)) {
        const to = `${now}${path.extname(f)}`
        listNote(to)
        ;(keep ? copyFileSync : renameSync)(path.join(path.dirname(was), f), to)
      }
  } catch {
    // A tree vx cannot write: as `writeNote`.
  }
}

const pagesNote = (root: string, taskId: string): string => `${noteOf(root, taskId)}.pages`

/** What stood for the pages of a cached task under this key (`pagesOf`). */
export function lastPages(root: string, taskId: string, key: string): string | undefined {
  const [of, pages] = readAlone(pagesNote(root, taskId))?.split(' ') ?? []
  return of === key ? pages : undefined
}

export const notePages = (root: string, taskId: string, key: string, pages: string): void =>
  writeNote(pagesNote(root, taskId), [key, pages])

const compilesOf = (root: string, taskId: string): string => `${noteOf(root, taskId)}.compiles`

/** Whether the task of this command was last seen to make its pages of its own inputs (`compiles`). */
export const lastCompiled = (root: string, taskId: string, command: string): boolean =>
  readAlone(compilesOf(root, taskId)) === xxh3hex(command)

export function noteCompiles(root: string, taskId: string, command: string, is: boolean): void {
  if (is === lastCompiled(root, taskId, command)) return
  if (is) writeNote(compilesOf(root, taskId), [xxh3hex(command)])
  else dropNote(compilesOf(root, taskId))
}

export const ranAlone = (root: string, taskId: string): boolean => hasNote(aloneOf(root, taskId))

const olderOf = (root: string, taskId: string): string => `${noteOf(root, taskId)}.older`

/**
 * Till when a vx that kept no notes made the pages of `taskId`'s folder: 0 where the task is newer
 * than that, as one of a script split in two since.
 */
export const olderTill = (root: string, taskId: string): number =>
  Number(readAlone(olderOf(root, taskId)) ?? 0)

export const noteOlder = (root: string, taskId: string, tillMs: number): void =>
  writeNote(olderOf(root, taskId), [tillMs])

/** Whose command did till now; asked once: what is noted from then on tells more. */
export function wasAlone(
  root: string,
  taskId: string,
  command: string,
): 'same' | 'another' | undefined {
  const note = aloneOf(root, taskId)
  const was = readAlone(note)
  if (was === undefined) return undefined
  dropNote(note)
  return was === xxh3hex(command) ? 'same' : 'another'
}

function readAlone(note: string): string | undefined {
  try {
    return noteText(note)
  } catch {
    return undefined
  }
}

export function forgetMade(run: object, root: string, taskId: string): void {
  if (anyNote(run, root, '.made')) dropNote(madeOf(root, taskId))
  if (anyNote(run, root, '.alone')) dropNote(aloneOf(root, taskId))
}

export function dropNote(file: string): void {
  if (listedLess(file)) return
  try {
    rmSync(file, { force: true })
  } catch {
    // A tree vx cannot write: as `writeNote`.
  }
}

export function noteMade(
  root: string,
  taskId: string,
  { made, unknown, running, by, older, alone }: Made,
): void {
  const rels = (files: ReadonlySet<string>): string[] =>
    [...files].map((f) => path.relative(root, f))
  writeNote(madeOf(root, taskId), [
    JSON.stringify({
      made: rels(made),
      unknown: rels(unknown),
      ...(running ? { running: true } : {}),
      ...(by === undefined ? {} : { by }),
      ...(older === undefined || older.size === 0 ? {} : { older: rels(older) }),
      ...(alone === undefined || alone.size === 0
        ? {}
        : { alone: Object.fromEntries([...alone].map(([id, f]) => [id, rels(f)])) }),
    }),
  ])
}

export function noteAllNamed(root: string, taskId: string, named: boolean): void {
  writeNote(allNamedOf(root, taskId), [named ? 'yes' : 'no'])
}

export function noteAddedFiles(
  root: string,
  taskId: string,
  files: ReadonlyMap<string, string>,
): void {
  writeFiles(root, addedOf(root, taskId), files)
}

/** The task ran here: its note is its last run's again. */
export function noteHere(root: string, taskId: string): void {
  dropNote(elsewhereOf(root, taskId))
}

/** After vx dated files anew, each by how it was before: the task's notes of them go along. */
export function followAdded(
  root: string,
  taskId: string,
  dated: ReadonlyMap<string, AddedStat>,
): void {
  for (const note of [addedOf(root, taskId), theirsOf(root, taskId), laidOf(root, taskId)]) {
    const files = new Map(filesOf(root, note))
    let moved = false
    for (const [f, was] of files) {
      const at = dated.get(f)
      const st = at !== undefined && sameAdded(was, f, at) ? lstatOrAbsent(f) : undefined
      if (st === undefined) continue
      files.set(f, withRights(wordOf(st, was.split(':')[2] ?? ''), rightsOf(was)))
      moved = true
    }
    if (moved) writeFiles(root, note, files)
  }
}

const thereOf = (root: string, taskId: string): string => `${noteOf(root, taskId)}.there`
const THERE_KEYS = 8

/** By key, the pages of uncached steps above that lay there as a run or hit of it ended. */
export function lastThere(
  root: string,
  taskId: string,
  hash: string,
): ReadonlySet<string> | undefined {
  const rels = readThere(root, taskId).find(([key]) => key === hash)?.[1]
  return rels && new Set(rels.map((r) => path.join(root, r)))
}

export function noteThere(
  root: string,
  taskId: string,
  hash: string,
  files: readonly string[],
): void {
  if (files.length === 0) return
  const was = readThere(root, taskId)
  const row: [string, string[]] = [hash, files.map((f) => path.relative(root, f))]
  if (Bun.deepEquals(was.at(-1), row)) return
  const rows = was.filter(([key]) => key !== hash)
  rows.push(row)
  writeNote(thereOf(root, taskId), [JSON.stringify(rows.slice(-THERE_KEYS))])
}

function readThere(root: string, taskId: string): [string, string[]][] {
  try {
    return JSON.parse(noteText(thereOf(root, taskId))) as [string, string[]][]
  } catch {
    return []
  }
}

const sourcesOf = (root: string, taskId: string): string => `${noteOf(root, taskId)}.sources`

interface Sources {
  /** A hash of each input file's name. */
  readonly files: readonly string[]
  /** What each is called, up to the first dot. */
  readonly names?: readonly string[]
  /** Workspace-relative: the pages it did not write again since one of its sources went. */
  readonly old: readonly string[]
}

function readSources(root: string, taskId: string): Sources | undefined {
  try {
    return JSON.parse(noteText(sourcesOf(root, taskId))) as Sources
  } catch {
    return undefined
  }
}

/** The pages of an uncached task that may be of a source that is gone: not written again since. */
export function lastOldPages(root: string, taskId: string): ReadonlySet<string> {
  return new Set(readSources(root, taskId)?.old.map((r) => path.join(root, r)))
}

/** What the files an uncached task read in its last run are called, up to the first dot. */
export function lastSources(root: string, taskId: string): ReadonlySet<string> {
  return new Set(readSources(root, taskId)?.names)
}

/** Whether each file it read in its last run, by its note, is there still: no page is of a source that is gone. */
export function sourcesThere(root: string, taskId: string, files: readonly string[]): boolean {
  const was = readSources(root, taskId)?.files
  if (was === undefined) return false
  const now = new Set(files.map(nameHash))
  return was.every((f) => now.has(f))
}

export const dropSources = (root: string, taskId: string): void => dropNote(sourcesOf(root, taskId))

const nameHash = (file: string): string => Bun.hash(file).toString(36)

/** After a run of one over `files`; `rested`: the pages its command left as they lay. */
export function noteSources(
  root: string,
  taskId: string,
  files: readonly string[],
  rested: () => readonly string[],
  /** Not one that starts clean: a page not named after a source may be of one that is gone. */
  named = true,
): void {
  const was = readSources(root, taskId)
  const now = new Set(files.map(nameHash))
  const gone = was?.files.some((f) => !now.has(f)) === true
  const lie = gone || (was !== undefined && was.old.length > 0) ? rested() : []
  const rels = lie.map((f) => path.relative(root, f))
  const before = new Set(was?.old)
  const old = gone ? rels : rels.filter((r) => before.has(r))
  const names = named ? [...new Set(files.map((f) => path.basename(f).split('.')[0]!))] : []
  const known =
    was?.names !== undefined &&
    was.files.length === now.size &&
    was.names.length > 0 === names.length > 0
  if (!gone && known && old.length === was.old.length) return
  writeNote(sourcesOf(root, taskId), [JSON.stringify({ files: [...now], names, old })])
}

const workOf = (root: string, taskId: string): string => `${noteOf(root, taskId)}.work`

/** What a step does, by its id: its own and that of each other one that fills the folder. */
type Work = Readonly<Record<string, string>>
interface Works {
  /** Files the commands name that a page is called after: a source, an edit of which is no other work. */
  readonly sources: readonly string[]
  /**
   * The work under which it last wrote each page: workspace-relative. `found`: another may have.
   * `marks`: as a banner, into the pages of others.
   */
  readonly made: readonly {
    readonly work: Work
    readonly files: readonly string[]
    readonly found?: true
    readonly marks?: true
  }[]
  /** Pages its outputs name no more, that lie there still as it last wrote them under that work. */
  readonly past?: Works['made']
  /** Its own work under which it wrote into a page another step wrote in that run. */
  readonly over?: string | undefined
  /** Its work as it began to write such pages, which it had left alone till then: it may make them now. */
  readonly began?: string | undefined
  /** The work beside which it last passed, whether it wrote anything or not. */
  readonly beside?: Work | undefined
  /** Each work of its own it ran, the first one first. */
  readonly did?: readonly string[] | undefined
  /** It last ran as the first step of the folder. */
  readonly first?: true
  /** Its outputs and whether it was cached: another task's differ, a renamed one's do not. */
  readonly kind?: string
}

/** So many works a note keeps in `did`: a page left alone for more changes is rare. */
const WORKS_KEPT = 50

const kindOf = ({ config }: TaskNode): string =>
  xxh3hex(JSON.stringify([config.outputs, config.cache === true]))

/** What it wrote as the only one of its folder in the config (`settleAlone`). */
const aloneWorkOf = (root: string, taskId: string): string => `${noteOf(root, taskId)}.lone`

/** As that, where it is back to what it did beside others: whose those pages are is in doubt. */
const betweenOf = (root: string, taskId: string): string => `${noteOf(root, taskId)}.between`

function readWorks(
  root: string,
  taskId: string,
  file = workOf(root, taskId),
): readonly [Works, string] | undefined {
  try {
    const text = noteText(file)
    return [JSON.parse(text) as Works, text]
  } catch {
    return undefined
  }
}

/** The pages steps that share a folder wrote in this run: whose they are is known. */
const writtenNow = new WeakMap<object, Map<string, string>>()

/** The step that wrote a page in this run. */
export const writtenIn = (run: object, abs: string): string | undefined =>
  writtenNow.get(run)?.get(abs)

/** A name as a disk that heeds neither case nor how a letter is written has it. */
const folded = (name: string): string => name.normalize('NFC').toLowerCase()

function namesIn(dir: string): ReadonlySet<string> | undefined {
  try {
    return new Set(readdirSync(dir).map(folded))
  } catch {
    return undefined
  }
}

function namesOf(dir: string): string[] {
  try {
    return readdirSync(dir).toSorted()
  } catch {
    return []
  }
}

const scripts = new WeakMap<object, Map<string, ReadonlyMap<string, string>>>()

/** The files a step's command names but its outputs, by a hash of each: read once a run, and again as its command ended. */
function filesNamed(
  run: object,
  { id, config, projectDir }: TaskNode,
): ReadonlyMap<string, string> {
  let byTask = scripts.get(run)
  if (byTask === undefined) scripts.set(run, (byTask = new Map()))
  let files = byTask.get(id)
  if (files !== undefined) return files
  const found = new Map<string, string>()
  let output: ((rel: string) => boolean) | undefined
  const words = new Set(config.exec?.command.match(/[^\s'"`;|&()<>=$]+/g))
  // One listing for the many words that name no file.
  const there = words.size > 1 ? namesIn(projectDir) : undefined
  for (const word of words) {
    const [first] = word.split('/', 1)
    if (
      there !== undefined &&
      first !== '' &&
      !first!.startsWith('.') &&
      !there.has(folded(first!))
    )
      continue
    const file = path.resolve(projectDir, word)
    try {
      if (lstatOrAbsent(file)?.isFile() !== true) continue
      output ??= outputMatcher(config.outputs?.files ?? [])
      if (!output(relPosix(projectDir, file))) found.set(file, xxh3hex(readFileSync(file)))
    } catch {
      // One vx cannot read tells nothing.
    }
  }
  byTask.set(id, (files = found))
  return files
}

const configs = new WeakMap<object, Map<string, ReadonlyMap<string, string>>>()

/**
 * What else tells a step its work, by a hash of each file: `make js` and `bun run js` name no
 * Makefile or package.json. The inputs its config names one by one, and the committed ones in the
 * project's own folder. The project's config is none: what it gives is compared itself.
 */
function filesBeside(
  run: Noted,
  { id, config, projectDir }: TaskNode,
): ReadonlyMap<string, string> {
  let byTask = configs.get(run)
  if (byTask === undefined) configs.set(run, (byTask = new Map()))
  let files = byTask.get(id)
  if (files !== undefined) return files
  const found = new Map<string, string>()
  const { files: globs = [], workspaceFiles = [] } = config.inputs ?? {}
  const [input, output] = [outputMatcher(globs), outputMatcher(config.outputs?.files ?? [])]
  const committed = run.gitFilesCache?.committedIn(projectDir)
  const alone = (glob: string): boolean => !glob.startsWith('!') && isLiteralPattern(glob)
  const asked = [
    ...namesOf(projectDir)
      .filter((n) => input(n))
      .map((n) => path.join(projectDir, n))
      .filter((f) => committed?.(f) === true),
    ...globs.filter(alone).map((f) => path.join(projectDir, f)),
    ...workspaceFiles.filter(alone).map((f) => path.join(run.workspaceRoot, f)),
  ]
  for (const file of new Set(asked)) {
    if (PROJECT_CONFIG_FILENAMES.includes(path.basename(file))) continue
    try {
      if (lstatOrAbsent(file)?.isFile() === true && !output(relPosix(projectDir, file)))
        found.set(file, xxh3hex(readFileSync(file)))
    } catch {
      // As in `filesNamed`.
    }
  }
  byTask.set(id, (files = found))
  return files
}

/** The values the config gives a step's command, and those of the variables among its inputs. */
function valuesOf({ config }: TaskNode): string {
  const source = taskEnvSource()
  const read = expandEnvNames(config.inputs?.env ?? []).toSorted()
  const given = Object.entries(config.exec?.env?.define ?? {}).toSorted(([a], [b]) =>
    a < b ? -1 : 1,
  )
  return JSON.stringify([given, read.map((n) => [n, source[n]])])
}

const hashOf = (files: ReadonlyMap<string, string>, sources: ReadonlySet<string>): string[] =>
  [...files].flatMap(([f, hash]) => (sources.has(f) ? [] : [hash]))

/** A step's command, and each file it names (a script) but `sources`; behind a dot, `filesBeside` and `valuesOf`. */
const doneBy = (run: Noted, node: TaskNode, sources: ReadonlySet<string>): string =>
  [
    [node.config.exec?.command, ...hashOf(filesNamed(run, node), sources)],
    [valuesOf(node), ...hashOf(filesBeside(run, node), sources)],
  ]
    .map((parts) => xxh3hex(parts.join('\0')))
    .join('.')

/** `doneBy` as far as the command tells. */
const told = (work: string | undefined): string | undefined => work?.split('.', 1)[0]

type Noted = { readonly workspaceRoot: string; readonly gitFilesCache?: GitFilesCache | undefined }

/**
 * Whether one of `pages` is called after a file: made of it. Not of a script that names that page
 * or its folder, from its project or the workspace: an edit there may be other work.
 */
function sourceOf(
  pages: readonly string[],
  root: string,
  projectDir: string,
): (file: string) => boolean {
  const folders = new Map<string, Set<string>>()
  for (const page of pages) {
    const name = stem(page)
    const of = folders.get(name) ?? new Set()
    const rel = path.relative(page.startsWith(projectDir + path.sep) ? projectDir : root, page)
    const folder = path.dirname(rel)
    folders.set(name, of.add(folder === '.' ? rel : `${folder}/`))
  }
  return (file) => {
    const of = folders.get(stem(file))
    if (of === undefined) return false
    try {
      const text = readFileSync(file, 'utf8')
      return ![...of].some((folder) => text.includes(folder))
    } catch {
      return true
    }
  }
}

const stem = (file: string): string => path.basename(file).split('.')[0]!

/** Pages of a step's earlier work it left alone, that an uncached step, or a cached `later` one, may make by now. */
interface OldPages {
  readonly all: readonly string[]
  readonly beside: readonly string[]
  readonly later: readonly string[]
  /** As `later`, where that one marks the pages of others (a banner). */
  readonly marked: readonly string[]
}
export const NONE_OLD: OldPages = { all: [], beside: [], later: [], marked: [] }

/** Whether its outputs name a file by its whole path, no glob. */
function namesOneByOne(run: Noted, node: TaskNode): (abs: string) => boolean {
  const { files = [], workspaceFiles = [] } = node.config.outputs ?? {}
  const named = new Set([
    ...files.filter(isLiteralPattern).map((g) => path.join(node.projectDir, g)),
    ...workspaceFiles.filter(isLiteralPattern).map((g) => path.join(run.workspaceRoot, g)),
  ])
  return (abs) => named.has(abs)
}

/**
 * After a command that fills a folder with others: under which work of it and of each of `others`
 * it last wrote a page there. `wrote`: whether this run wrote it. A hit writes all. Gives the pages
 * of its work before that it left alone and another step may make by now.
 */
export function noteWork(
  run: Noted,
  node: TaskNode,
  others: readonly TaskNode[],
  pages: readonly string[],
  wrote: (f: string) => boolean,
  mayBeOwn: (f: string) => boolean = () => false,
  passed = true,
  later: readonly TaskNode[] = [],
): OldPages {
  const root = run.workspaceRoot
  // A task before it may have written its script since a step above asked.
  scripts.get(run)?.delete(node.id)
  configs.get(run)?.delete(node.id)
  const file = others.length === 0 ? aloneWorkOf(root, node.id) : workOf(root, node.id)
  const lone = others.length === 0 ? readWorks(root, node.id, file) : undefined
  const [was, text] = lone ?? readWorks(root, node.id) ?? []
  const steps = [node, ...others]
  const before = new Set(was?.sources)
  const named = steps
    .flatMap((t) => [...filesNamed(run, t).keys(), ...filesBeside(run, t).keys()])
    .filter((f) => !before.has(f))
  const sources = [
    ...before,
    ...(named.length === 0 ? [] : named.filter(sourceOf(pages, root, node.projectDir))),
  ]
  const but = new Set(sources)
  const now: Work = Object.fromEntries(steps.map((t) => [t.id, doneBy(run, t, but)]))
  let written = writtenNow.get(run)
  if (written === undefined) writtenNow.set(run, (written = new Map()))
  type Row = { work: Work; files: string[]; found?: true; marks?: true }
  // Its own, and those it wrote into after another step did.
  const [own, marked]: [Row, Row] = [
    { work: now, files: [] },
    { work: now, files: [], marks: true },
  ]
  const made: Row[] = [own, marked]
  const under = new Map<string, Row>()
  // One named again and found as it was is its own again.
  for (const { work, files, found, marks } of [...(was?.past ?? []), ...(was?.made ?? [])]) {
    const row: Row =
      found === undefined && Bun.deepEquals(work, now)
        ? marks
          ? marked
          : own
        : { work, files: [], ...(found && { found }), ...(marks && { marks }) }
    if (row.work !== now) made.push(row)
    for (const f of files) under.set(f, row)
  }
  // With no note yet, any page may be its own.
  const first: Row | undefined =
    was === undefined ? { work: now, files: [], found: true } : undefined
  if (first !== undefined) made.push(first)
  let { over, began } = was ?? {}
  // A banner writes into them from its first run on, and again once that work is back.
  const last = was?.beside?.[node.id]
  const begins =
    last !== undefined &&
    last !== now[node.id] &&
    over !== now[node.id] &&
    (!lastAsBanner(was, node) || began === last)
  const exact = namesOneByOne(run, node)
  for (const f of pages) {
    const rel = path.relative(root, f)
    const its = wrote(f)
    if (its) {
      const into = (written.get(f) ?? node.id) !== node.id
      if (into) {
        over = now[node.id]
        if (begins) began = over
      }
      written.set(f, node.id)
      // One it marked by this work before is no more its own, whatever the others do now.
      const row = under.get(rel)
      const marks = into
        ? began !== over
        : row?.marks === true && row.work[node.id] === now[node.id]
      ;(marks ? marked : own).files.push(rel)
    } else if (written.has(f)) continue
    // One no run of it noted, that its outputs name one by one: it found that up to date.
    else if (first === undefined) (under.get(rel) ?? (exact(f) ? own : undefined))?.files.push(rel)
    else if (mayBeOwn(f)) first.files.push(rel)
  }
  // One its outputs name no more, that lies there still: a step above may have found it.
  const names = new Set(pages)
  const past = [
    ...(was?.past ?? []),
    ...(was?.made ?? []).filter(({ work }) => !Bun.deepEquals(work, now)),
  ]
    .map(({ work, files, found, marks }) => ({
      work,
      ...(found && { found }),
      ...(marks && { marks }),
      files: files.filter((rel) => {
        const abs = path.join(root, rel)
        return !names.has(abs) && !written.has(abs) && existsSync(abs)
      }),
    }))
    .filter((row) => row.files.length > 0)
  const rows = made.filter((row) => row.files.length > 0)
  const beside = passed ? now : was?.beside
  const mine = now[node.id]!
  const did = was?.did?.includes(mine) === true ? was.did : [...(was?.did ?? []), mine]
  const note = JSON.stringify({
    sources,
    made: rows,
    ...(past.length > 0 && { past }),
    over,
    began,
    beside,
    did: did.slice(-WORKS_KEPT),
    ...(later.length > 0 && later.length === others.length && { first: true }),
    kind: kindOf(node),
  })
  if (note !== text) writeNote(file, [note])
  // Till another step has run beside this work, it may be to make those this one left alone.
  const old = rows.filter((row) => row.work[node.id] !== now[node.id])
  if (old.length === 0) return NONE_OLD
  const marks = (to: TaskNode): boolean => lastAsBanner(readWorks(root, to.id)?.[0], to)
  const untold = (to: TaskNode): boolean => {
    const its = readWorks(root, to.id)?.[0]
    return its?.beside?.[node.id] !== doneBy(run, node, new Set(its?.sources))
  }
  const pagesOf = (from: readonly Row[]): string[] =>
    from.flatMap((row) => row.files.map((rel) => path.join(root, rel)))
  // The entries of a cached one tell what it made till now: only where its work changed too.
  const cached = later.filter((to) => to.config.cache === true && untold(to))
  const since = (steps: readonly TaskNode[]): string[] =>
    pagesOf(old.filter((row) => steps.some((to) => row.work[to.id] !== now[to.id])))
  return {
    all: pagesOf(old),
    beside: others.some((to) => to.config.cache !== true && untold(to)) ? pagesOf(old) : [],
    later: since(cached.filter((to) => !marks(to))),
    marked: since(cached.filter(marks)),
  }
}

/** Whether it filled a folder with others till now: alone there, it may make what they did. */
export const sharedOnce = (run: Noted, taskId: string): boolean =>
  anyNote(run, run.workspaceRoot, '.work') && hasNote(workOf(run.workspaceRoot, taskId))

const sameWork = (run: Noted, node: TaskNode, was: Works): boolean =>
  was.beside?.[node.id] === doneBy(run, node, new Set(was.sources))

/** The steps beside which it last passed, while it does what it did then. */
export function ranBeside(run: Noted, node: TaskNode): ReadonlySet<string> {
  const was = readWorks(run.workspaceRoot, node.id)?.[0]
  return new Set(
    was === undefined || !sameWork(run, node, was) ? [] : Object.keys(was.beside ?? {}),
  )
}

/**
 * Before a run of steps that fill a folder together: what one of them wrote while alone there
 * counts. Not where it is back to what it did beside them: whose the pages are is in doubt then.
 */
export function settleAlone(run: Noted, steps: Iterable<TaskNode>): void {
  const root = run.workspaceRoot
  const [lone, between] = [anyNote(run, root, '.lone'), anyNote(run, root, '.between')]
  if (!lone && !between) return
  for (const node of steps) {
    const doubt = between ? readWorks(root, node.id, betweenOf(root, node.id))?.[0] : undefined
    // Till all of them are gone.
    if (doubt?.made.some((row) => row.files.some((f) => existsSync(path.join(root, f)))) === false)
      dropNote(betweenOf(root, node.id))
    const file = aloneWorkOf(root, node.id)
    const its = lone ? readWorks(root, node.id, file) : undefined
    if (its === undefined) continue
    const before = readWorks(root, node.id)?.[0]
    const back = before?.did?.includes(doneBy(run, node, new Set(before.sources))) === true
    const counts = !back || sameWork(run, node, its[0])
    writeNote((counts ? workOf : betweenOf)(root, node.id), [its[1]])
    dropNote(file)
  }
}

/**
 * Before a run of steps that fill a folder together: one that never ran takes over the notes of the
 * one step out of the config that did the very same beside them (a task with a new name), or, as the
 * only new one, of the only one that is gone, where that one's pages are mixed with those of others
 * (its command changed too). Theirs tell of it by that name. Its tool, up to date, writes nothing,
 * so no run would tell whose the pages are.
 */
export function followNames(
  run: Noted,
  steps: ReadonlyMap<string, TaskNode>,
  inConfig: (id: string) => boolean,
): void {
  const root = run.workspaceRoot
  if (!anyNote(run, root, '.work')) return
  const fresh = [...steps.values()].filter(({ id }) => !hasNote(workOf(root, id)))
  if (fresh.length === 0) return
  const beside = [...steps.keys()].flatMap((id) =>
    Object.keys(readWorks(root, id)?.[0].beside ?? {}),
  )
  const away = [...new Set(beside)].flatMap((id) => {
    const was = steps.has(id) || inConfig(id) ? undefined : readWorks(root, id)?.[0]
    return was?.beside?.[id] === undefined ? [] : [{ id, was, did: was.beside[id] }]
  })
  const inProject = (id: string, of: readonly TaskNode[]): TaskNode[] =>
    of.filter((n) => n.projectName === splitTaskId(id)[0])
  const same = away.map(({ id, was, did }) =>
    inProject(id, fresh).filter((n) => doneBy(run, n, new Set(was.sources)) === did),
  )
  const its = same.map((of) =>
    of.length === 1 && same.filter((o) => o.includes(of[0]!)).length === 1 ? of[0] : undefined,
  )
  const left = fresh.filter((n) => !its.includes(n))
  const gone = away.filter((_a, i) => its[i] === undefined)
  // With another command its own pages just go. Not those a banner wrote into, nor where one step
  // made its pages of another's, which it took: nobody would make them again.
  const mixed = (id: string, was: Works): boolean => {
    const beside = [id, ...inProject(id, [...steps.values()]).map((n) => n.id)]
    const own = new Set(was.made.flatMap((row) => row.files))
    return beside.some(
      (step) =>
        tookAs(root, step).size > 0 ||
        readWorks(root, step)?.[0].made.some(
          (row) => row.marks === true && row.files.some((f) => own.has(f)),
        ) === true,
    )
  }
  const mayBe = (n: TaskNode | undefined, was: Works): boolean =>
    n !== undefined && was.kind === kindOf(n)
  for (const [i, { id, was }] of away.entries()) {
    const [only, ...more] = inProject(id, left)
    const alone = gone.filter((a) => splitTaskId(a.id)[0] === splitTaskId(id)[0]).length === 1
    const now =
      its[i] ??
      (alone && more.length === 0 && mayBe(only, was) && mixed(id, was) ? only : undefined)
    if (now === undefined) continue
    // One that did other work may be another step: the one gone keeps its notes, and may come back.
    moveNotes(root, id, now.id, now !== its[i])
    for (const step of steps.keys())
      for (const of of [workOf, aloneWorkOf, betweenOf, besideOf, addersOf]) {
        const text = readAlone(of(root, step))
        const [from, to] = [JSON.stringify(id), JSON.stringify(now.id)]
        if (text?.includes(from) === true) writeNote(of(root, step), [text.replaceAll(from, to)])
      }
  }
}

/** Notes a page that a later step gave up as one of `maker`, which found it in this run. */
export function noteMovedUp(run: Noted, maker: TaskNode, abs: string): void {
  const root = run.workspaceRoot
  const was = readWorks(root, maker.id)?.[0]
  const work = was?.beside
  if (was === undefined || work === undefined) return
  const rel = path.relative(root, abs)
  if (was.made.some((row) => row.files.includes(rel))) return
  const now = was.made.find((row) => !row.found && !row.marks && Bun.deepEquals(row.work, work))
  const made = [
    { work, files: [...(now?.files ?? []), rel] },
    ...was.made.filter((row) => row !== now),
  ]
  writeNote(workOf(root, maker.id), [JSON.stringify({ ...was, made })])
}

export const NO_PAGE = (): boolean => false

/**
 * Which pages `maker` last wrote while both it and `node` did other work than now: the making may
 * have moved from one to the other, and a tool that finds its page up to date does not tell.
 * `commands`: only where the command of `one` of them changed, or those of `both`.
 */
export function mayHaveMoved(
  run: Noted,
  maker: TaskNode,
  node: TaskNode,
  commands?: 'one' | 'both',
): (abs: string) => boolean {
  const root = run.workspaceRoot
  const was = readWorks(root, maker.id)?.[0]
  if (was === undefined) return NO_PAGE
  const sources = new Set(was.sources)
  const [by, here] = [doneBy(run, maker, sources), doneBy(run, node, sources)]
  const old = [...was.made, ...(was.past ?? [])].filter(({ work }) => {
    const [then, there] = [work[maker.id], work[node.id]]
    if (then === by || there === here) return false
    const [its, other] = [told(then) !== told(by), told(there) !== told(here)]
    return commands === undefined || (commands === 'both' ? its && other : its || other)
  })
  if (old.length === 0) return NO_PAGE
  const files = new Set(old.flatMap((o) => o.files.map((r) => path.join(root, r))))
  return (abs) => files.has(abs) && writtenIn(run, abs) === undefined
}

/**
 * The pages only `maker` ever wrote, of all `steps`, and last while it or `node` did other work
 * than now: no other step's record names one.
 */
export function onlyMadeBy(
  run: Noted,
  maker: TaskNode,
  node: TaskNode,
  steps: readonly TaskNode[],
  /** Whatever the work of either. */
  any = false,
): string[] {
  const root = run.workspaceRoot
  const was = readWorks(root, maker.id)?.[0]
  if (was === undefined) return []
  const sources = new Set(was.sources)
  const now = [maker, node].map((t) => [t.id, doneBy(run, t, sources)] as const)
  // Work that writes into the pages of others (a banner) makes none of them.
  const old = any
    ? was.made.filter((row) => row.marks !== true)
    : was.made.filter(
        ({ work }) => work[maker.id] !== was.over && now.some(([id, by]) => work[id] !== by),
      )
  if (old.length === 0) return []
  const others = new Set(
    steps
      .filter((t) => t.id !== maker.id)
      .flatMap((t) => readWorks(root, t.id)?.[0]?.made.flatMap((row) => row.files) ?? []),
  )
  const only = (rows: readonly { files: readonly string[] }[]): string[] =>
    rows
      .flatMap((row) => row.files)
      .filter((r) => !others.has(r))
      .map((r) => path.join(root, r))
      .filter((f) => writtenIn(run, f) === undefined)
  // All or none: a record it wrote as a banner would call those that went done.
  return only(old).length === 0 ? [] : only(any ? old : was.made)
}

/**
 * The pages of a step out of the config that `node` last ran beside: all of them, where `node` once
 * made one of them (`held`), and no step of the folder names any.
 */
export function madeByGone(
  run: Noted,
  node: TaskNode,
  steps: readonly TaskNode[],
  held: (abs: string) => boolean,
  inConfig: (id: string) => boolean,
): [file: string, id: string][] {
  const root = run.workspaceRoot
  const beside = Object.keys(readWorks(root, node.id)?.[0].beside ?? {})
  const away = beside.filter((id) => !steps.some((t) => t.id === id) && !inConfig(id))
  if (away.length === 0) return []
  const theirs = new Set(
    steps.flatMap((t) => [
      ...(readWorks(root, t.id)?.[0].made.flatMap((row) => row.files) ?? []),
      ...[...tookAs(root, t.id).keys()].map((f) => path.relative(root, f)),
    ]),
  )
  return away.flatMap((id) => {
    const its = readWorks(root, id)?.[0].made.flatMap((row) => row.files) ?? []
    const files = its.map((r) => path.join(root, r))
    return files.some(held) && !its.some((r) => theirs.has(r))
      ? files.map((f): [string, string] => [f, id])
      : []
  })
}

/**
 * Which pages `node` wrote only while it did other work than now, and `to` since: the making moved
 * to that one, though an entry of `node` names them still.
 */
export function gaveAway(
  run: Noted,
  node: TaskNode,
  to: TaskNode,
  /**
   * Only asked whether it may stay: also one that one wrote while `node` did other work. `both`:
   * one that both wrote in one run too, where that one began to then (`began`).
   */
  stays: boolean | 'both' = false,
): (abs: string) => boolean {
  const root = run.workspaceRoot
  const mine = readWorks(root, node.id)?.[0]
  const theirs = readWorks(root, to.id)?.[0]
  if (mine === undefined || theirs === undefined) return () => false
  // One that writes into the pages of others (a banner) makes none of those it marked.
  const marks = stays === false && theirs.over === doneBy(run, to, new Set(theirs.sources))
  if (marks && theirs.began === theirs.over) return () => false
  // Whichever work it did then: a script may change again before the lock follows.
  const both = stays === 'both' && theirs.began !== undefined
  const now = doneBy(run, node, new Set(mine.sources))
  const under = (made: Works['made']): Map<string, string | undefined> =>
    new Map(made.flatMap((row) => row.files.map((r) => [r, row.work[node.id]] as const)))
  const [then, since] = [under(mine.made), under(theirs.made.filter((r) => !marks || !r.marks))]
  const did = mine.did ?? []
  // That one last ran with `node` out of the config: what it wrote then it wrote since.
  const meanwhile = new Set(
    theirs.beside === undefined || Object.hasOwn(theirs.beside, node.id)
      ? []
      : theirs.made.flatMap((row) =>
          row.found === true || row.work[node.id] !== undefined ? [] : row.files,
        ),
  )
  // One its run of this work left out, and that one wrote beside the same work.
  const ran = mine.made.some((row) => row.found !== true && row.work[node.id] === now)
  return (abs) => {
    const rel = path.relative(root, abs)
    if (!since.has(rel)) return false
    if (!then.has(rel)) return stays !== false || (ran && since.get(rel) === now)
    if (then.get(rel) === now) return false
    if (then.get(rel) === since.get(rel)) return both
    if (since.get(rel) === now || meanwhile.has(rel)) return true
    // Not one it wrote after that one did, which was while it did other work before.
    if (then.get(rel) === mine.beside?.[node.id]) return false
    // Wrote beside its last run, which left it alone.
    if (since.get(rel) === mine.beside?.[node.id]) return true
    const [its, other] = [did.indexOf(then.get(rel)!), did.indexOf(since.get(rel)!)]
    return other === -1 || other > its
  }
}

/**
 * Whether one of `later` last ran with `node` out of the config, and names a page as its own that
 * `node` made before: that one found it there.
 */
export function wasAway(run: Noted, node: TaskNode, later: readonly TaskNode[]): boolean {
  const root = run.workspaceRoot
  const wrote = (was: Works | undefined): string[] =>
    was?.made.flatMap((row) => (row.found === true ? [] : row.files)) ?? []
  const mine = wrote(readWorks(root, node.id)?.[0])
  if (mine.length === 0) return false
  return later.some((to) => {
    const its = readWorks(root, to.id)?.[0]
    if (its?.beside === undefined || Object.hasOwn(its.beside, node.id)) return false
    const names = new Set(wrote(its))
    return mine.some((rel) => names.has(rel))
  })
}

/** Whether it wrote into the pages of others as it last ran (a banner): it makes none of them. */
const lastAsBanner = (was: Works | undefined, node: TaskNode): boolean =>
  was?.over !== undefined && was.over === was.beside?.[node.id]

export const isBanner = (root: string, node: TaskNode): boolean =>
  lastAsBanner(readWorks(root, node.id)?.[0], node)

/** Whether any run of it wrote into the pages of others: its note names more than it makes. */
export const everBanner = (root: string, node: TaskNode): boolean =>
  readWorks(root, node.id)?.[0].over !== undefined

/** Which pages a step makes by the work it does now: one a banner step marked since too. */
export function madeUnder(run: Noted, node: TaskNode): (abs: string) => boolean {
  const was = readWorks(run.workspaceRoot, node.id)?.[0]
  if (was === undefined || lastAsBanner(was, node)) return NO_PAGE
  const now = doneBy(run, node, new Set(was.sources))
  const files = new Set(
    was.made
      .filter((row) => row.found !== true && row.work[node.id] === now)
      .flatMap((row) => row.files.map((r) => path.join(run.workspaceRoot, r))),
  )
  return (abs) => files.has(abs)
}

/**
 * Which pages a step made as the first one of its folder, while it and each other one there did
 * what they do now: only their order changed.
 */
export function madeAsNow(
  run: Noted,
  node: TaskNode,
  others: readonly TaskNode[],
): (abs: string) => boolean {
  const root = run.workspaceRoot
  const was = readWorks(root, node.id)?.[0]
  // No page there may be another's than the notes say.
  const inDoubt = [node, ...others].some(
    (t) =>
      hasNote(betweenOf(root, t.id)) ||
      readWorks(root, t.id)?.[0].made.some((row) => row.found) === true,
  )
  if (was?.first !== true || inDoubt) return NO_PAGE
  const but = new Set(was.sources)
  const now: Work = Object.fromEntries([node, ...others].map((t) => [t.id, doneBy(run, t, but)]))
  const rows = was.made.filter((row) => !row.marks && Bun.deepEquals(row.work, now))
  const files = new Set(rows.flatMap((row) => row.files))
  return (abs) => files.has(path.relative(root, abs))
}

/**
 * Whether a banner step ran under a new work of its own before `node`'s work changed: of a page it
 * marked then it may be the maker by now (a script saved before the lock), its record tells.
 */
export function mayMakeSince(run: Noted, banner: TaskNode, node: TaskNode): boolean {
  const its = readWorks(run.workspaceRoot, banner.id)?.[0]
  const mine = readWorks(run.workspaceRoot, node.id)?.[0]
  if (its?.beside === undefined || mine === undefined || !lastAsBanner(its, banner)) return false
  const [by, then] = [its.beside[banner.id], its.beside[node.id]]
  if (by !== doneBy(run, banner, new Set(its.sources))) return false
  if (then === undefined || then === doneBy(run, node, new Set(its.sources))) return false
  if (!its.made.some((row) => row.marks !== true && row.work[banner.id] !== by)) return false
  const own = new Set(mine.made.flatMap((row) => row.files))
  return its.made.some(
    (row) => row.marks === true && row.work[banner.id] === by && row.files.some((f) => own.has(f)),
  )
}

/** Which pages a step last wrote into as a banner: it made none of them, though it does other work now. */
export function markedBy(run: Noted, node: TaskNode): (abs: string) => boolean {
  const was = readWorks(run.workspaceRoot, node.id)?.[0]
  if (was === undefined) return NO_PAGE
  const files = new Set(
    was.made
      .filter((row) => row.marks === true)
      .flatMap((row) => row.files.map((r) => path.join(run.workspaceRoot, r))),
  )
  return (abs) => files.has(abs)
}

/**
 * Which pages a step wrote in its last run that passed, and `other` made none of since: it has not
 * run beside that work yet, or is a banner, which only marked them.
 */
export function wroteAfter(run: Noted, node: TaskNode, other: TaskNode): (abs: string) => boolean {
  const was = readWorks(run.workspaceRoot, node.id)?.[0]
  const its = readWorks(run.workspaceRoot, other.id)?.[0]
  const last = was?.beside?.[node.id]
  if (last === undefined || its?.beside === undefined) return NO_PAGE
  const marks = lastAsBanner(its, other) && its.began !== its.over
  // One it did later, perhaps in a run that failed, or no work of its own by these notes: no.
  const did = was!.did ?? []
  const then = did.indexOf(its.beside[node.id] ?? '')
  const older = then !== -1 && then < did.indexOf(last)
  if (!older && !(marks && its.beside[node.id] === last)) return NO_PAGE
  const files = new Set(
    was!.made
      .filter((row) => row.found !== true && row.work[node.id] === last)
      .flatMap((row) => row.files.map((r) => path.join(run.workspaceRoot, r))),
  )
  return (abs) => files.has(abs)
}

/** Whether `maker`'s note says it wrote a page itself: undefined where it cannot tell. */
export function wroteLast(
  run: Noted,
  maker: TaskNode,
  /** Not one that writes into the pages of others (a banner), from its first run on (`began`). */
  alone = false,
): (abs: string) => boolean | undefined {
  const root = run.workspaceRoot
  const was = readWorks(root, maker.id)?.[0]
  if (was === undefined) return () => undefined
  const marks = was.over !== was.began
  if (alone && marks && was.over === doneBy(run, maker, new Set(was.sources))) return NO_PAGE
  const files = new Map(
    was.made.flatMap((row) =>
      row.files.map((r) => [path.join(root, r), row.found === true ? undefined : true] as const),
    ),
  )
  return (abs) => (files.has(abs) ? files.get(abs) : false)
}
