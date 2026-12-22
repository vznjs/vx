// A committed file under a task's outputs is keyed by what git holds while
// its bytes are the task's own (`heldOutputs`), and a stored entry's stamps
// say whose they are. A run that saved nothing (failed, stopped,
// `--no-cache`) or whose entry was cleaned left no stamp: its write read as a
// hand edit, the next key folded its bytes, and as each build moves them the
// task never hit again. So a run notes each such file it leaves: one small
// file each, under `.vx/cache`, beside the stamps' store and not in it.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { lstatOrAbsent, relPosix, xxh3hex } from '../util/index.js'

const dirOf = (root: string): string => path.join(root, '.vx', 'cache', 'committed')

const identity = (st: { ino: number; ctimeMs: number }): string =>
  `${st.ino}:${Math.floor(st.ctimeMs)}`

/** `files` (absolute), as they are now, were left by a task whose outputs they are. */
export function noteCommitted(root: string, files: readonly string[]): void {
  if (files.length === 0) return
  try {
    mkdirSync(dirOf(root), { recursive: true })
    for (const abs of files) {
      const st = lstatOrAbsent(abs)
      if (st?.isFile() === true)
        writeFileSync(path.join(dirOf(root), xxh3hex(relPosix(root, abs))), identity(st))
    }
  } catch {
    // A tree vx cannot write: the next key folds the bytes, as without a note.
  }
}

/** The ones of `files` a run noted, their inode and ctime unmoved since. */
export function notedCommitted(
  root: string,
  files: readonly { rel: string; ino: number; ctimeMs: number }[],
): string[] {
  if (files.length === 0 || lstatOrAbsent(dirOf(root)) === undefined) return []
  return files.flatMap((f) => {
    try {
      const noted = readFileSync(path.join(dirOf(root), xxh3hex(f.rel)), 'utf8')
      return noted === identity(f) ? [`${f.rel}\0${noted}`] : []
    } catch {
      return []
    }
  })
}
