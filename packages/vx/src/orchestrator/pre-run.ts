// What lay under a task's outputs before its command, where a later task adds to them.

import { type OutputStamp, rewrittenYoung, stampOf } from '../cache/index.js'
import { lstatOrAbsent } from '../util/index.js'
import { lastAdded } from './added-notes.js'
import type { ExecuteArgs } from './execute-task.js'

/**
 * The stamps of the files under a task's outputs once it is cleaned, before
 * it runs here, when a dependant adds to them (its additions survive the
 * clean): what its run left alone is told from what it wrote. By run, then
 * task id.
 */
const stamps = new WeakMap<object, Map<string, ReadonlyMap<string, OutputStamp>>>()

export function notePreRun(args: ExecuteArgs, files: ReadonlyMap<string, OutputStamp>): void {
  let byTask = stamps.get(args.run)
  if (byTask === undefined) stamps.set(args.run, (byTask = new Map()))
  byTask.set(args.node.id, files)
}

export function preRunOf(
  args: ExecuteArgs,
  taskId: string,
): ReadonlyMap<string, OutputStamp> | undefined {
  return stamps.get(args.run)?.get(taskId)
}

const putBack = new WeakMap<object, Map<string, Set<string>>>()

/** A file vx itself put back after the command: still one this run found and left. */
export function notePutBack(args: ExecuteArgs, abs: string): void {
  const pre = preRunOf(args, args.node.id) as Map<string, OutputStamp> | undefined
  const st = stampOf(abs)
  if (st !== undefined) pre?.set(abs, st)
  let byTask = putBack.get(args.run)
  if (byTask === undefined) putBack.set(args.run, (byTask = new Map()))
  byTask.set(args.node.id, (byTask.get(args.node.id) ?? new Set()).add(abs))
}

export function wasPutBack(args: ExecuteArgs, taskId: string, abs: string): boolean {
  return putBack.get(args.run)?.get(taskId)?.has(abs) === true
}

const over = new WeakMap<object, Map<string, ReadonlySet<string>>>()

/** The pages of later tasks that a task wrote into in this run. */
export function noteOverNow(args: ExecuteArgs, files: ReadonlySet<string>): void {
  let byTask = over.get(args.run)
  if (byTask === undefined) over.set(args.run, (byTask = new Map()))
  byTask.set(args.node.id, files)
}

export function overNow(args: ExecuteArgs, taskId: string): ReadonlySet<string> | undefined {
  return over.get(args.run)?.get(taskId)
}

const added = new WeakMap<object, Map<string, ReadonlySet<string>>>()

/**
 * After an uncached task's command: which of `files`, under its outputs, a later
 * task added in a run before and this command left as they were. Only the later
 * tasks' notes say so: no entry of this one tells them from its own.
 */
export function noteAddedBefore(args: ExecuteArgs, files: readonly string[]): void {
  const pre = preRunOf(args, args.node.id)
  if (pre === undefined) return
  const notes = (args.run.overlapping?.get(args.node.id) ?? []).map((a) =>
    lastAdded(args.run.workspaceRoot, a.id),
  )
  const before = files.filter((f) => notes.some((n) => n.has(f)) && liesAs(f, pre.get(f)))
  if (before.length === 0) return
  let byTask = added.get(args.run)
  if (byTask === undefined) added.set(args.run, (byTask = new Map()))
  byTask.set(args.node.id, new Set(before))
}

/** What `noteAddedBefore` noted of a task in this run. */
export function addedBefore(run: object, taskId: string): ReadonlySet<string> | undefined {
  return added.get(run)?.get(taskId)
}

/** Whether a file lies as it did before this task's command: another run's page, or an earlier one's. */
export function leftAsFound(args: ExecuteArgs): (abs: string) => boolean {
  const pre = preRunOf(args, args.node.id)
  return (abs) => liesAs(abs, pre?.get(abs))
}

export function liesAs(abs: string, was: OutputStamp | undefined): boolean {
  if (was === undefined) return false
  const st = lstatOrAbsent(abs)
  return (
    st !== undefined &&
    st.size === was.size &&
    st.mtimeMs === was.mtimeMs &&
    st.ino === was.ino &&
    st.ctimeMs === was.ctimeMs &&
    !rewrittenYoung(abs, was)
  )
}
