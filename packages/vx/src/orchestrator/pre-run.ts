// What lay under a task's outputs before its command, where a later task adds to them.

import { type OutputStamp, rewrittenYoung } from '../cache/index.js'
import { lstatOrAbsent } from '../util/index.js'
import { lastAdded } from './added-notes.js'
import type { TaskNode } from '../graph/index.js'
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

const ran = new WeakMap<object, Map<string, readonly string[]>>()

/** The keys an uncached task's folder was made from before it ran in this run. */
export function noteRanBefore(args: ExecuteArgs, keys: readonly string[]): void {
  let byTask = ran.get(args.run)
  if (byTask === undefined) ran.set(args.run, (byTask = new Map()))
  byTask.set(args.node.id, keys)
}

/** Whether an uncached task ran here before, each time under another key than `hash` (`?`, `!`: one unknown). */
export function keyMoved(run: object, taskId: string, hash: string | undefined): boolean {
  const keys = ran.get(run)?.get(taskId) ?? []
  return (
    hash !== undefined && keys.length > 0 && !keys.some((k) => k === hash || k === '?' || k === '!')
  )
}

const keyed = new WeakMap<object, Map<string, string>>()

/** The keys the tasks right above one have in this run, for `keyedAs`. */
export function noteKeysAbove({ run, upstream }: ExecuteArgs): void {
  let byTask = keyed.get(run)
  if (byTask === undefined) keyed.set(run, (byTask = new Map()))
  for (const { node, hash } of upstream) if (hash !== undefined) byTask.set(node.id, hash)
}

/** The key of a task in this run, as a task behind it was told. */
export function keyedAs(run: object, taskId: string): string | undefined {
  return keyed.get(run)?.get(taskId)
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

/** `look`: how a file is stated, where a look taken before still holds. */
export function liesAs(
  abs: string,
  was: OutputStamp | undefined,
  look: (abs: string) => OutputStamp | undefined = lstatOrAbsent,
): boolean {
  if (was === undefined) return false
  const st = look(abs)
  return (
    st !== undefined &&
    st.size === was.size &&
    st.mtimeMs === was.mtimeMs &&
    st.ino === was.ino &&
    st.ctimeMs === was.ctimeMs &&
    !rewrittenYoung(abs, was)
  )
}

/** The other tasks that fill the folder of `args`'s: those it adds to, and those that add to it. */
export const sharers = ({ node, run }: ExecuteArgs): TaskNode[] => [
  ...(node.addsToOutputsOf ?? []).flatMap((id) => run.laterWriters?.node(id) ?? []),
  ...(run.overlapping?.get(node.id) ?? []),
]
