// A task that keeps its outputs (`outputs.clean: false`) builds on what it
// finds. A vx killed outright, or a command stopped or crashed half way, leaves
// files part old, part new: a tool that trusts its own record (`tsc`'s
// `.tsbuildinfo`) or a file's date took them for done, and the mix was saved
// under the next key. So a note names the task, the run's start and its key
// before its files are touched, and goes when the run ends. One still there is
// a killed run's, or stays for a command that did not end by itself, and the
// next first attempt starts clean.

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fsClockNow } from '../memo/index.js'
import { xxh3hex } from '../util/index.js'
import type { TaskOutcome } from '../graph/index.js'
import type { ExecuteArgs } from './execute-task.js'
import { backdateOutputs } from './input-recheck.js'
import { laidRows } from './laid-rows.js'
import { taskPolicy } from './task-policy.js'

interface RunNotes {
  /** The notes this run wrote, gone at its end. */
  readonly written: Set<string>
  /** The tasks whose files an earlier run left half way. */
  readonly half: Set<string>
}
const notesOf = new WeakMap<object, RunNotes>()

const noteOf = (root: string, taskId: string): string =>
  path.join(root, '.vx', 'cache', 'kept', xxh3hex(taskId))
const fileOf = (args: ExecuteArgs): string => noteOf(args.run.workspaceRoot, args.node.id)

/** Before a keeper's command or restore under `hash`: a killed run's files dated back, and this run's own note. */
export async function noteKept(args: ExecuteArgs, hash: string): Promise<void> {
  const policy = taskPolicy(args)
  const run = args.run.keyedTasks
  if (!policy.keepOutputs || run === undefined) return
  const file = fileOf(args)
  let notes = notesOf.get(run)
  if (notes === undefined) notesOf.set(run, (notes = { written: new Set(), half: new Set() }))
  if (notes.written.has(file)) return
  const [sinceMs, key, stopped] = readNote(file)
  if (Number.isFinite(sinceMs)) {
    // Stopped, not killed, the command could end its last file. Under the same
    // key what it left is of these very sources, and going on from it is how a
    // build longer than its timeout gets done.
    if (stopped !== 'stopped' || key !== hash) notes.half.add(args.node.id)
    await backdateOutputs(args, policy.outputs, policy.wsOutputs, sinceMs)
  }
  notes.written.add(file)
  // The run's start: the key was taken before this, and an edit since then is not in it.
  writeNote(file, [args.run.runStartedAtMs, hash])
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
  if (mixed.has(args)) {
    const kept = args.run.keyedTasks && notesOf.get(args.run.keyedTasks)
    if (kept?.written.delete(fileOf(args)) === true) return
  }
  const stopped =
    out.status === 'aborted' || out.timedOut === true || STOPPED.has(out.exitCode ?? 0)
  if (!stopped && (out.exitCode ?? 0) <= 128) return
  const notes = args.run.keyedTasks && notesOf.get(args.run.keyedTasks)
  const file = fileOf(args)
  if (notes?.written.delete(file) !== true) {
    // Another machine ran it, and its files came here half written. An earlier
    // run's note stands: this one laid its files beside what that one left.
    if (laidRows(args.run.cache, args.node.id) === undefined || !taskPolicy(args).keepOutputs)
      return
    if (Number.isFinite(readNote(file)[0])) return
    writeNote(file, [args.run.runStartedAtMs, hash])
  }
  if (stopped) writeNote(file, [args.run.runStartedAtMs, hash, 'stopped'])
}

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
  writeNote(endOf(args), [
    fsClockNow(args.run.cacheDir ?? path.join(args.run.workspaceRoot, '.vx')),
  ])
}

const ownOf = (args: ExecuteArgs): string => `${fileOf(args)}.own`

/** The files a keeper's last command here left as its own; undefined where none was noted. */
export function lastOwnFiles(args: ExecuteArgs): ReadonlySet<string> | undefined {
  try {
    const rels = JSON.parse(readFileSync(ownOf(args), 'utf8')) as string[]
    return new Set(rels.map((r) => path.join(args.run.workspaceRoot, r)))
  } catch {
    return undefined
  }
}

export function noteOwnFiles(args: ExecuteArgs, files: readonly string[]): void {
  writeNote(ownOf(args), [
    JSON.stringify(files.map((f) => path.relative(args.run.workspaceRoot, f))),
  ])
}

const addedOf = (root: string, taskId: string): string => `${noteOf(root, taskId)}.added`

/**
 * What the last run here of a task that saves no entry added to another's
 * outputs, each file (absolute) with its identity then.
 */
export function lastAdded(root: string, taskId: string): ReadonlyMap<string, string> {
  try {
    const rows = JSON.parse(readFileSync(addedOf(root, taskId), 'utf8')) as [string, string][]
    return new Map(rows.map(([rel, id]) => [path.join(root, rel), id]))
  } catch {
    return new Map()
  }
}

export function noteAddedFiles(
  root: string,
  taskId: string,
  files: ReadonlyMap<string, string>,
): void {
  const rows = [...files].map(([abs, id]) => [path.relative(root, abs), id])
  writeNote(addedOf(root, taskId), [JSON.stringify(rows)])
}

const globsOf = (args: ExecuteArgs): string => `${fileOf(args)}.globs`

/** The output globs the last pass here of an uncached keeper left files under: no entry of it says so. */
export function lastGlobs(args: ExecuteArgs): readonly string[] {
  try {
    return JSON.parse(readFileSync(globsOf(args), 'utf8')) as string[]
  } catch {
    return []
  }
}

export function noteGlobs(args: ExecuteArgs, globs: readonly string[]): void {
  writeNote(globsOf(args), [JSON.stringify(globs)])
}

function readNote(
  file: string,
): [sinceMs: number, key?: string | undefined, stopped?: string | undefined] {
  try {
    const [since, key, stopped] = readFileSync(file, 'utf8').split(' ')
    return [Number.parseFloat(since!), key, stopped]
  } catch {
    // None: the last run that touched it ended.
    return [Number.NaN]
  }
}

function writeNote(file: string, words: readonly (string | number)[]): void {
  try {
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, words.join(' '))
  } catch {
    // A tree vx cannot write: the run goes on as it did without a note.
  }
}

/** By run: the tasks whose clean or restore took files away, a dependant's additions among them. */
const tookOf = new WeakMap<object, Set<string>>()

export function tookFiles(args: ExecuteArgs): void {
  const took = tookOf.get(args.run)
  if (took === undefined) tookOf.set(args.run, new Set([args.node.id]))
  else took.add(args.node.id)
}

/** Whether a task `args`'s adds to took files away this run: its tool's record may name them still. */
export function additionsTaken(args: ExecuteArgs): boolean {
  const took = tookOf.get(args.run)
  return took !== undefined && (args.node.addsToOutputsOf ?? []).some((id) => took.has(id))
}

/** The run ended and dated what it had to: its notes go. */
export function clearKeptNotes(run: object): void {
  for (const file of notesOf.get(run)?.written ?? []) rmSync(file, { force: true })
  notesOf.delete(run)
}
