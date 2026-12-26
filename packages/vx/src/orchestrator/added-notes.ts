// Which files the last run of a task left in outputs it shares with the tasks
// before it: a run that saved no entry has no other list of them.

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { lstatOrAbsent, xxh3hex } from '../util/index.js'
import { stampGrainMs } from '../memo/index.js'
import { digestOf, identityOf } from './committed-notes.js'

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

/** What a note says of `abs`, now `st`: its bytes too where a write in the same whole second would keep its stamp. */
export const addedAs = (abs: string, st: { ino: number; ctimeMs: number }): string =>
  stampGrainMs(st.ctimeMs) === 0 ? identityOf(st) : `${identityOf(st)}:${digestOf(abs) ?? ''}`

const addedOf = (root: string, taskId: string): string => `${noteOf(root, taskId)}.added`

/**
 * What the last run here of a task that saves no entry added to another's
 * outputs, each file (absolute) as it was then (`addedAs`).
 */
export function lastAdded(root: string, taskId: string): ReadonlyMap<string, string> {
  try {
    const rows = JSON.parse(readFileSync(addedOf(root, taskId), 'utf8')) as [string, string][]
    return new Map(rows.map(([rel, id]) => [path.join(root, rel), id]))
  } catch {
    return new Map()
  }
}

const unknownOf = (root: string, taskId: string): string => `${noteOf(root, taskId)}.unknown`

/** Files a task's first run here with no note of it found beside another's, that no entry names. */
export interface Unknown {
  /** Workspace-relative. */
  readonly files: readonly string[]
  /** One of them it wrote again since: its tool's record, which may name the others. */
  readonly rewrote: boolean
}

/** Undefined where vx forgot, never knew, or was killed under the task's last command. */
export function lastUnknown(root: string, taskId: string): Unknown | undefined {
  try {
    return JSON.parse(readFileSync(unknownOf(root, taskId), 'utf8')) as Unknown
  } catch {
    return undefined
  }
}

/** Before its command, which notes them anew: a run killed under it leaves none. */
export function dropUnknown(root: string, taskId: string): void {
  rmSync(unknownOf(root, taskId), { force: true })
}

/**
 * Whether what `lastAdded` names may go before the task runs. Not where its tool's record
 * may lie there unnamed: cleared in part, that tells of pages that went.
 */
export function addedMayGo(root: string, taskId: string): boolean {
  const unknown = lastUnknown(root, taskId)
  if (unknown === undefined) return false
  return !unknown.rewrote || !unknown.files.some((f) => existsSync(path.join(root, f)))
}

export function noteUnknown(root: string, taskId: string, unknown: Unknown): void {
  writeNote(unknownOf(root, taskId), [JSON.stringify(unknown)])
}

export function noteAddedFiles(
  root: string,
  taskId: string,
  files: ReadonlyMap<string, string>,
): void {
  const rows = [...files].map(([abs, id]) => [path.relative(root, abs), id])
  writeNote(addedOf(root, taskId), [JSON.stringify(rows)])
}

/** After vx dated files anew, each by how it was before (`addedAs`): the task's note of them goes along. */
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
    files.set(f, addedAs(f, st))
    moved = true
  }
  if (moved) noteAddedFiles(root, taskId, files)
}
