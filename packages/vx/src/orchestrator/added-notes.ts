// Which files the last run of a task left in outputs it shares with the tasks
// before it: a run that saved no entry has no other list of them.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { lstatOrAbsent, xxh3hex } from '../util/index.js'
import { identityOf } from './committed-notes.js'

export const noteOf = (root: string, taskId: string): string =>
  path.join(root, '.vx', 'cache', 'kept', xxh3hex(taskId))

export function writeNote(file: string, words: readonly (string | number)[]): void {
  try {
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, words.join(' '))
  } catch {
    // A tree vx cannot write: the run goes on as it did without a note.
  }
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

/** After vx dated files anew, each by its identity before: the task's note of them goes along. */
export function followAdded(
  root: string,
  taskId: string,
  dated: ReadonlyMap<string, string>,
): void {
  const files = new Map(lastAdded(root, taskId))
  let moved = false
  for (const [f, was] of files) {
    const st = dated.get(f) === was ? lstatOrAbsent(f) : undefined
    if (st === undefined) continue
    files.set(f, identityOf(st))
    moved = true
  }
  if (moved) noteAddedFiles(root, taskId, files)
}
