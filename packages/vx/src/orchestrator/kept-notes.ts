// A task that keeps its outputs (`outputs.clean: false`) is judged by file
// times (`make`, `tsc -b`): what it wrote after an edit reads as built from
// it, so a run dates such outputs back (input-recheck.ts). A vx killed
// outright never does, and left nothing to say so: the next run's tool found
// itself up to date and the old bytes were saved under the edit's key. So a
// note names the task and the run's start before its files are touched, and
// goes when the run ends. One still there is a killed run's.

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { xxh3hex } from '../util/index.js'
import type { ExecuteArgs } from './execute-task.js'
import { backdateOutputs } from './input-recheck.js'
import { taskPolicy } from './task-policy.js'

/** By run (its `keyedTasks`): the notes it wrote. */
const written = new WeakMap<object, Set<string>>()

/** Before a keeper's command or restore: a killed run's files dated back, and this run's own note. */
export async function noteKept(args: ExecuteArgs): Promise<void> {
  const policy = taskPolicy(args)
  const run = args.run.keyedTasks
  if (!policy.keepOutputs || run === undefined) return
  const dir = path.join(args.run.workspaceRoot, '.vx', 'cache', 'kept')
  const file = path.join(dir, xxh3hex(args.node.id))
  let mine = written.get(run)
  if (mine === undefined) written.set(run, (mine = new Set()))
  if (mine.has(file)) return
  let left = Number.NaN
  try {
    left = Number.parseFloat(readFileSync(file, 'utf8'))
  } catch {
    // None: the last run that touched it ended.
  }
  if (Number.isFinite(left)) await backdateOutputs(args, policy.outputs, policy.wsOutputs, left)
  mine.add(file)
  try {
    mkdirSync(dir, { recursive: true })
    // The run's start: the key was taken before this, and an edit since then is not in it.
    const ranMs = Number(process.hrtime.bigint() - args.run.runStartHrTimeNs) / 1e6
    writeFileSync(file, String(Date.now() - ranMs))
  } catch {
    // A tree vx cannot write: the run goes on as it did without a note.
  }
}

/** The run ended and dated what it had to: its notes go. */
export function clearKeptNotes(run: object): void {
  for (const file of written.get(run) ?? []) rmSync(file, { force: true })
  written.delete(run)
}
