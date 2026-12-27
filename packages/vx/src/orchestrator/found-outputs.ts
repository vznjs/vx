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
  linkSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  lutimesSync,
  utimesSync,
} from 'node:fs'
import path from 'node:path'
import {
  dropStage,
  holdStage,
  type OutputStamp,
  removeStage,
  rewrittenYoung,
  siblingTemp,
  stampFound,
  stampOf,
} from '../cache/index.js'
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

/**
 * Whether a file's ctime may have moved with no write: a sandbox links a
 * task's outputs aside. Its bytes tell.
 */
export const renamed = (was: Omit<OutputStamp, 'ctimeMs'>, now: OutputStamp): boolean =>
  was.ino === now.ino && was.size === now.size && was.mtimeMs === now.mtimeMs

const sameBytes = (file: string, copy: Copy): boolean =>
  copy.at !== undefined && readFileSync(file).equals(readFileSync(copy.at))

export class FoundOutputs {
  private dir: string | undefined
  private readonly copies = new Map<string, Copy>()
  /** What `putBack` replaced that may be a user's edit, and the file as it left it. */
  private readonly replaced = new Map<string, { at: string; left: OutputStamp | undefined }>()

  private asides = 0

  /** By folder on the way to a found file: its rights, or where it led for one that was a link. */
  private readonly ways = new Map<string, number | string>()

  constructor(private readonly workspaceRoot: string) {}

  /**
   * Before a retry's command: a file that no longer holds what was put back was
   * saved by a user since, and is put back so after this attempt. Answers one.
   */
  savedSince(): string | undefined {
    let saved: string | undefined
    for (const [f, copy] of this.copies) {
      const st = lstatOrAbsent(f)
      if (st?.isFile() !== true || copy.at === undefined || sameBytes(f, copy)) continue
      const at = path.join(this.stage(), `saved-${String(this.asides++)}`)
      copyFileSync(f, at, constants.COPYFILE_FICLONE)
      this.copies.set(f, { mode: st.mode, atime: st.atime, mtime: st.mtime, at })
      saved = f
    }
    return saved
  }

  /** Copies `files` aside, sharing their blocks where the disk can. */
  keep(files: Iterable<string>): void {
    for (const f of files) {
      const st = lstatOrAbsent(f)
      if (st === undefined || this.copies.has(f)) continue
      this.noteWay(path.dirname(f))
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

  /** Where the bytes of a file kept lie. */
  copyOf(file: string): string | undefined {
    return this.copies.get(file)?.at
  }

  /** Lays each of `files` again where nothing stands now, with the folders it needs. */
  layAgain(files: Iterable<string>): void {
    for (const f of files) {
      const copy = this.copies.get(f)
      if (copy === undefined) continue
      const dir = path.dirname(f)
      let held = dir
      while (lstatOrAbsent(held) === undefined) held = path.dirname(held)
      // One the command closed as it ended.
      const { mode } = statSync(held)
      const closed = (mode & 0o300) !== 0o300
      if (closed) chmodSync(held, (mode & 0o7777) | 0o700)
      try {
        mkdirSync(dir, { recursive: true })
        if (copy.link === undefined) layWhole(copy, f)
        else {
          symlinkSync(copy.link, f)
          lutimesSync(f, copy.atime, copy.mtime)
        }
      } finally {
        if (closed) chmodSync(held, mode & 0o7777)
      }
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
        now.ctimeMs !== was.ctimeMs ||
        rewrittenYoung(f, was)
      )
        out.push(f)
    }
    return out
  }

  /**
   * `before` as the retry finds it, each file a failed attempt moved put
   * back. What it held is kept where `theirs` says a user may have typed it,
   * and told to `keep`: the copy here goes with the next attempt's, or a kill.
   */
  putBack(
    before: ReadonlyMap<string, OutputStamp>,
    theirs: (file: string) => boolean = () => false,
    keep?: (file: string, copy: string) => void,
  ): ReadonlyMap<string, OutputStamp> {
    // First: a page the attempt left alone is reached no more once its link goes.
    this.putWaysBack()
    const moved = this.moved(before)
    if (moved.length === 0) return before
    const out = new Map(before)
    for (const f of moved) {
      const copy = this.copies.get(f)
      if (copy === undefined) continue
      let kept: string | undefined
      let away = false
      const st = theirs(f) ? lstatOrAbsent(f) : undefined
      if (st?.isFile() === true) {
        kept = path.join(this.stage(), `replaced-${String(this.asides++)}`)
        // Moved, not copied: an editor that has it open writes to what is kept.
        try {
          renameSync(f, kept)
          away = true
          // One the attempt closed is read all the same.
          if ((st.mode & 0o400) === 0) chmodSync(kept, (st.mode & 0o7777) | 0o400)
        } catch {
          copyFileSync(f, kept, constants.COPYFILE_FICLONE)
        }
        if (sameBytes(kept, copy)) kept = undefined
        else keep?.(f, kept)
      }
      if (!away) rmSync(f, { recursive: true, force: true })
      mkdirSync(path.dirname(f), { recursive: true })
      let laid = true
      if (copy.link !== undefined) {
        symlinkSync(copy.link, f)
        lutimesSync(f, copy.atime, copy.mtime)
      } else {
        laid = layWhole(copy, f)
      }
      const now = stampFound(f)
      if (now !== undefined) out.set(f, now)
      // A page saved there meanwhile is newer than the one moved aside.
      if (kept === undefined || !laid) this.replaced.delete(f)
      else this.replaced.set(f, { at: kept, left: now })
    }
    return out
  }

  /** Each folder down to `dir`, as `putWaysBack` and `putRightsBack` leave it. */
  noteWay(dir: string): void {
    for (
      let at = dir;
      at.length > this.workspaceRoot.length && !this.ways.has(at);
      at = path.dirname(at)
    ) {
      const st = lstatOrAbsent(at)
      if (st !== undefined)
        this.ways.set(at, st.isSymbolicLink() ? readlinkSync(at) : st.mode & 0o7777)
    }
  }

  /**
   * Makes each folder again, open to its owner. A file or a link a failed
   * attempt put in its place goes, and a link that stood there is laid again:
   * a page laid through another went over what that leads to. A folder in a
   * link's place stays.
   */
  putWaysBack(): void {
    for (const at of [...this.ways.keys()].sort((a, b) => a.length - b.length)) {
      const was = this.ways.get(at)
      const st = lstatOrAbsent(at)
      if (st?.isDirectory() === true) {
        if ((st.mode & 0o700) !== 0o700) chmodSync(at, (st.mode & 0o7777) | 0o700)
        continue
      }
      if (st !== undefined && !(st.isSymbolicLink() && readlinkSync(at) === was)) rmSync(at)
      const dir = path.dirname(at)
      mkdirSync(dir, { recursive: true })
      if (typeof was !== 'string') {
        mkdirSync(at)
        continue
      }
      if (lstatOrAbsent(at) === undefined) symlinkSync(was, at)
      // The folder it leads to may be gone, and no folder is made through a link to none.
      mkdirSync(path.resolve(realpathSync(dir), was), { recursive: true })
    }
  }

  /** After the files, and deepest first: a folder may have been found read-only. */
  putRightsBack(): void {
    for (const [at, was] of [...this.ways].sort(([a], [b]) => b.length - a.length)) {
      const st = lstatOrAbsent(at)
      if (typeof was === 'number' && st?.isDirectory() === true && (st.mode & 0o7777) !== was)
        chmodSync(at, was)
    }
  }

  /** `files` hold their start again, laid by vx after `putBack`: no attempt wrote them. */
  laidAgain(files: Iterable<string>): void {
    for (const f of files) {
      const was = this.replaced.get(f)
      if (was !== undefined) this.replaced.set(f, { at: was.at, left: stampFound(f) })
    }
  }

  /** What `putBack` replaced, a copy each until `drop`, and whether an attempt since wrote the file. */
  undone(): { file: string; copy: string; written: boolean }[] {
    const out: { file: string; copy: string; written: boolean }[] = []
    for (const [f, { at, left }] of this.replaced) {
      const now = stampOf(f)
      const same =
        now !== undefined &&
        left !== undefined &&
        (now.ctimeMs === left.ctimeMs
          ? now.ino === left.ino && now.size === left.size && !rewrittenYoung(f, left)
          : renamed(left, now) && sameBytes(f, this.copies.get(f)!))
      out.push({ file: f, copy: at, written: !same })
    }
    this.replaced.clear()
    return out
  }

  /** The attempts are over. */
  drop(): void {
    if (this.dir === undefined) return
    removeStage(this.dir)
    dropStage(this.dir)
    this.dir = undefined
    this.copies.clear()
    this.ways.clear()
  }

  private stage(): string {
    if (this.dir === undefined) {
      const name = `${process.pid.toString(36)}-found${(seq++).toString(36)}`
      const dir = path.join(this.workspaceRoot, '.vx', 'tmp', name)
      mkdirSync(dir, { recursive: true })
      this.dir = dir
      holdStage(dir)
    }
    return this.dir
  }
}

/**
 * Lays `copy` at `f`, there whole or not at all: an editor that opened a page
 * half copied saved a line, and the rest of the copy went over it. One saved
 * there meanwhile stays, and `savedSince` finds it: false.
 */
function layWhole(copy: Copy, f: string): boolean {
  const lay = (at: string): void => {
    copyFileSync(copy.at!, at, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL)
    chmodSync(at, copy.mode & 0o7777)
    utimesSync(at, copy.atime, copy.mtime)
  }
  const there = (e: unknown): boolean => (e as NodeJS.ErrnoException).code === 'EEXIST'
  const aside = siblingTemp(f)
  // A killed run's, where this one has its process id (a container's 1).
  rmSync(aside, { force: true })
  try {
    lay(aside)
    for (let again = false; ; again = true)
      try {
        try {
          linkSync(aside, f)
        } catch (e) {
          if (there(e)) throw e
          // A disk without hard links.
          lay(f)
        }
        return true
      } catch (e) {
        if (!there(e)) throw e
        if (lstatOrAbsent(f)?.isFile() === true) return false
        // A folder or a link is no save of a user's.
        if (again) throw e
        rmSync(f, { recursive: true, force: true })
      }
  } finally {
    rmSync(aside, { force: true })
  }
}
