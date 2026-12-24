// The folders the sandbox makes for a write grant that names one not there
// yet: a bind needs one on Linux. They are vx's until the task writes in
// them, so one it never touched is no output (`sweepMadeFolders`).

import { rmdirSync } from 'node:fs'
import path from 'node:path'
import { lstatOrAbsent } from '../util/index.js'
import { atOrUnder, grantAlternatives, namedPath } from './paths.js'

/** A folder vx made, and its mtime once all of them were. */
export interface MadeFolder {
  path: string
  mtimeMs: number
}

/** The outputs that name a file or folder itself (`dist`, `dist/`), absolute: a run starts without it. */
function namedOutputs(cwd: string, files: readonly string[]): string[] {
  return files
    .filter((f) => !f.startsWith('!'))
    .flatMap(grantAlternatives)
    .flatMap((f) => namedPath(f) ?? [])
    .map((f) => path.resolve(cwd, f))
}

/** `namedOutputs` of a task: its `files`, and its `workspaceFiles` from the root. */
export function namedTaskOutputs(
  projectDir: string,
  workspaceRoot: string,
  outputs: { readonly files?: readonly string[]; readonly workspaceFiles?: readonly string[] } = {},
): string[] {
  return [
    ...namedOutputs(projectDir, outputs.files ?? []),
    ...namedOutputs(workspaceRoot, outputs.workspaceFiles ?? []),
  ]
}

/**
 * The folders a task's `workspaceFiles` name by all that is in them
 * (`out/web/**`), absolute: a grant of one is a folder's, however spelled.
 */
export function namedOutputFolders(
  workspaceRoot: string,
  outputs: { readonly workspaceFiles?: readonly string[] } = {},
): string[] {
  const folders = (outputs.workspaceFiles ?? []).filter((f) => f.endsWith('/**'))
  return namedOutputs(
    workspaceRoot,
    folders.map((f) => f.slice(0, -'/**'.length)),
  )
}

/**
 * Removes the folders the task left as vx made them, at or under an output
 * the task names: a build that wrote nothing passed, and its empty `dist`
 * was saved. No other: a task beside may be bound to the same one.
 */
export function sweepMadeFolders(made: readonly MadeFolder[], outputs: readonly string[]): void {
  const untouched = made.filter(
    (m) =>
      outputs.some((o) => atOrUnder(m.path, o)) && lstatOrAbsent(m.path)?.mtimeMs === m.mtimeMs,
  )
  for (const { path: dir } of untouched.sort((a, b) => b.path.length - a.path.length)) {
    try {
      rmdirSync(dir)
    } catch {
      // Holds what the task wrote below it.
    }
  }
}

/** Each of `dirs` as it is now; one another task took away since is not vx's to sweep. */
export function madeFolders(dirs: readonly string[]): MadeFolder[] {
  return dirs.flatMap((dir) => {
    const st = lstatOrAbsent(dir)
    return st === undefined ? [] : [{ path: dir, mtimeMs: st.mtimeMs }]
  })
}
