// The outputs as a task found them, kept beside it while it runs where
// another machine leads: a try that failed is given back what it changed, so
// its next try, here or after another machine's, starts from what the first did.

import {
  chmodSync,
  constants,
  copyFileSync,
  lstatSync,
  lutimesSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  rmdirSync,
  rmSync,
  symlinkSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { resolveOutputTree, resolveWorkspaceOutputTree } from '../cache/index.js'
import { lstatOrAbsent, relPosix } from '../util/index.js'
import type { ExecuteArgs } from './execute-task.js'

export interface HeldOutputs {
  /** Lays the outputs as they were found. */
  back(): Promise<void>
  drop(): void
}

/** Keeps a copy of the files that lie under the task's outputs now. */
export async function holdOutputs(args: ExecuteArgs): Promise<HeldOutputs> {
  const { files: was, emptyDirs } = await outputsNow(args)
  let dir: string | undefined
  if (was.length > 0) {
    // Beside the cache: a copy on the same disk can share its bytes.
    const at = args.run.cacheDir ?? tmpdir()
    mkdirSync(at, { recursive: true })
    dir = mkdtempSync(path.join(at, 'held-'))
  }
  const held = new Map<string, { copy: string; ino: number; ctimeMs: number }>()
  for (const [i, file] of was.entries()) {
    const copy = path.join(dir!, String(i))
    lay(file, copy)
    const { ino, ctimeMs } = lstatSync(file)
    held.set(file, { copy, ino, ctimeMs })
  }
  const dirs = new Set(emptyDirs)
  for (const file of was)
    for (let d = path.dirname(file); !dirs.has(d) && d !== path.dirname(d); d = path.dirname(d))
      dirs.add(d)
  return {
    async back() {
      const changed: string[] = []
      const now = await outputsNow(args)
      const made = new Set(now.emptyDirs)
      for (const file of now.files)
        if (!held.has(file)) {
          rmSync(file, { force: true })
          changed.push(file)
          made.add(path.dirname(file))
        }
      // The folders that held only what the try made.
      for (let dir of made)
        while (!dirs.has(dir) && dir !== args.node.projectDir && dir !== args.run.workspaceRoot)
          try {
            rmdirSync(dir)
            dir = path.dirname(dir)
          } catch {
            break // Something else lies in it.
          }
      for (const [file, { copy, ino, ctimeMs }] of held) {
        const now = lstatOrAbsent(file)
        if (now?.ino === ino && now.ctimeMs === ctimeMs) continue
        rmSync(file, { recursive: true, force: true })
        mkdirSync(path.dirname(file), { recursive: true })
        lay(copy, file)
        changed.push(file)
      }
      const { gitFilesCache, workspaceRoot } = args.run
      gitFilesCache?.markWorkspaceOutputsChanged(
        workspaceRoot,
        changed.map((f) => relPosix(workspaceRoot, f)),
      )
    },
    drop() {
      if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
    },
  }
}

async function outputsNow({
  node,
  run,
  ...args
}: ExecuteArgs): Promise<{ files: string[]; emptyDirs: string[] }> {
  const { files = [], workspaceFiles = [] } = node.config.outputs ?? {}
  const trees = [
    ...(files.length === 0
      ? []
      : [
          await resolveOutputTree({
            projectDir: node.projectDir,
            outputs: files,
            nestedProjectDirs: args.outputNestedDirs ?? args.nestedProjectDirs,
          }),
        ]),
    ...(workspaceFiles.length === 0
      ? []
      : [
          await resolveWorkspaceOutputTree({
            workspaceRoot: run.workspaceRoot,
            outputs: workspaceFiles,
          }),
        ]),
  ]
  return {
    files: trees.flatMap((t) => t.files),
    emptyDirs: trees.flatMap((t) => t.emptyDirs),
  }
}

/** `from` at `to`, its mode and date with it. */
function lay(from: string, to: string): void {
  const st = lstatSync(from)
  if (st.isSymbolicLink()) symlinkSync(readlinkSync(from), to)
  else {
    copyFileSync(from, to, constants.COPYFILE_FICLONE)
    chmodSync(to, st.mode & 0o7777)
  }
  lutimesSync(to, st.atimeMs / 1000, st.mtimeMs / 1000)
}
