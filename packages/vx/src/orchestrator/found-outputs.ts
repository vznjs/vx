// The files a task found under its outputs, which no clean removes before a
// retry: an upstream's (an additive task) and committed ones. A failed attempt
// that changed or removed one left it so for the retry, whose pass was then
// built over by the tasks after it and saved. So while `retries` can follow,
// each is copied aside before the first attempt and put back before the next.
// A retry only the run history asks for has no copies: it is given up where a
// found file moved, and the first failure stands.

import {
  chmodSync,
  constants,
  copyFileSync,
  mkdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  utimesSync,
} from 'node:fs'
import path from 'node:path'
import { dropStage, holdStage, type OutputStamp, removeStage, stampOf } from '../cache/index.js'
import { lstatOrAbsent } from '../util/index.js'

let seq = 0

interface Copy {
  /** Where its bytes are, or where a link led. */
  readonly at?: string
  readonly link?: string
  readonly mode: number
  readonly atime: Date
  readonly mtime: Date
}

export class FoundOutputs {
  private dir: string | undefined
  private readonly copies = new Map<string, Copy>()

  constructor(private readonly workspaceRoot: string) {}

  /** Copies `files` aside, sharing their blocks where the disk can. */
  keep(files: Iterable<string>): void {
    for (const f of files) {
      const st = lstatOrAbsent(f)
      if (st === undefined || this.copies.has(f)) continue
      const meta = { mode: st.mode, atime: st.atime, mtime: st.mtime }
      if (st.isSymbolicLink()) {
        this.copies.set(f, { ...meta, link: readlinkSync(f) })
        continue
      }
      if (!st.isFile()) continue
      const at = path.join(this.stage(), String(this.copies.size))
      copyFileSync(f, at, constants.COPYFILE_FICLONE)
      this.copies.set(f, { ...meta, at })
    }
  }

  /** The files of `before` a failed attempt changed or removed. */
  moved(before: ReadonlyMap<string, OutputStamp> | undefined): string[] {
    const out: string[] = []
    for (const [f, was] of before ?? []) {
      const now = stampOf(f)
      if (
        now === undefined ||
        now.ino !== was.ino ||
        now.size !== was.size ||
        now.mtimeMs !== was.mtimeMs ||
        now.ctimeMs !== was.ctimeMs
      )
        out.push(f)
    }
    return out
  }

  /** `before` as the retry finds it, each file a failed attempt moved put back. */
  putBack(before: ReadonlyMap<string, OutputStamp>): ReadonlyMap<string, OutputStamp> {
    const moved = this.moved(before)
    if (moved.length === 0) return before
    const out = new Map(before)
    for (const f of moved) {
      const copy = this.copies.get(f)
      if (copy === undefined) continue
      rmSync(f, { recursive: true, force: true })
      mkdirSync(path.dirname(f), { recursive: true })
      if (copy.link !== undefined) symlinkSync(copy.link, f)
      else {
        copyFileSync(copy.at!, f, constants.COPYFILE_FICLONE)
        chmodSync(f, copy.mode & 0o7777)
        utimesSync(f, copy.atime, copy.mtime)
      }
      const now = stampOf(f)
      if (now !== undefined) out.set(f, now)
    }
    return out
  }

  /** The attempts are over. */
  drop(): void {
    if (this.dir === undefined) return
    removeStage(this.dir)
    dropStage(this.dir)
    this.dir = undefined
    this.copies.clear()
  }

  private stage(): string {
    if (this.dir === undefined) {
      const name = `${process.pid.toString(36)}-found${(seq++).toString(36)}`
      this.dir = path.join(this.workspaceRoot, '.vx', 'tmp', name)
      mkdirSync(this.dir, { recursive: true })
      holdStage(this.dir)
    }
    return this.dir
  }
}
