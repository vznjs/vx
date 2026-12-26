// What lay under a task's outputs before its command, where a later task adds to them.

import { type OutputStamp, rewrittenYoung } from '../cache/index.js'
import { lstatOrAbsent } from '../util/index.js'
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
