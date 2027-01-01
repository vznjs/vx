import { lstatSync, type Stats, statSync } from 'node:fs'
import path from 'node:path'
import { lstatOrAbsent } from '../util/index.js'
import { FS_CLOCK_TICK_MS } from './fs-clock.js'

/**
 * When `file`'s content was last written, for a check that asks whether it
 * moved: its ctime, which an edit undone with its mtime put back moves too.
 * Another name made for the file elsewhere (a hard link), or taken away with
 * the outputs vx clears, moves the ctime and leaves the content: told by
 * `nameMoved`, by an mtime that stayed, and by its folder, which a file moved
 * away and back changes.
 */
export function writtenMs(file: string, st: Stats): number {
  if (st.mtimeMs >= st.ctimeMs || !nameMoved(st)) return st.ctimeMs
  try {
    return Math.min(st.ctimeMs, Math.max(st.mtimeMs, statSync(path.dirname(file)).mtimeMs))
  } catch {
    return st.ctimeMs
  }
}

const relaid = new Map<string, number>()

/** A save laid the link at `file` again in its relative form: its new ctime is vx's own. */
export function linkRelaid(file: string): void {
  const st = lstatOrAbsent(file)
  if (st !== undefined) relaid.set(file, st.ctimeMs)
}

/** The ctime `linkRelaid` noted of `file`. */
export const linkRelaidMs = (file: string): number | undefined => relaid.get(file)

/**
 * When `dir` or a folder above it was last renamed, or 0: a rename moves a
 * folder's ctime and leaves its mtime, where a file made or removed in it
 * moves both. `seen` holds each folder's answer; `look`, for a caller that
 * looks at the folders too.
 */
export function folderMovedMs(
  dir: string,
  seen: { get(dir: string): number | undefined; set(dir: string, ms: number): unknown },
  look: (dir: string) => Stats | undefined = lstatOrAbsent,
): number {
  let at = seen.get(dir)
  if (at !== undefined) return at
  const above = path.dirname(dir)
  at = above === dir ? 0 : folderMovedMs(above, seen, look)
  const st = look(dir)
  // A rename writes the folder it happens in too: a chmod, `cp -a x/. .` or an
  // unpacked archive's date moves the ctime alone.
  if (
    st !== undefined &&
    st.ctimeMs > st.mtimeMs &&
    (look(above)?.mtimeMs ?? 0) + FS_CLOCK_TICK_MS >= st.ctimeMs
  )
    at = Math.max(at, st.ctimeMs)
  seen.set(dir, at)
  return at
}

/** What one look at a file found. */
export interface FileLook {
  readonly ctimeMs: number
  /** `writtenMs` of the name itself. */
  readonly writtenMs: number
  readonly link: boolean
  /** Of a link: the later of its own times and those of the file behind it. */
  behindMs?: number
}

/** Every look a run took, by file and folder: what it found, and how many commands had ended by then. */
interface Looked {
  ended: number
  readonly files: Map<string, { readonly no: number; readonly look: FileLook | undefined }>
  readonly folders: Map<string, { readonly no: number; readonly ms: number }>
}

/**
 * Looks at files and the folders they lie in, below `root`, shared by a run:
 * one answers for every command that ended before it, and for no later one.
 */
export class FileLooks {
  constructor(
    root: string | undefined,
    private readonly looked: Looked = { ended: 0, files: new Map(), folders: new Map() },
    /** The command these are for: no look from before its end counts. */
    private readonly after = 0,
  ) {
    // The workspace itself is not looked at: a chmod above it is no move of a file in it.
    if (root !== undefined) looked.folders.set(root, { no: Infinity, ms: 0 })
  }

  /** A command ended, or its files landed: its number, for `since`. */
  ended(): number {
    return ++this.looked.ended
  }

  /** The looks that answer for the command `ended` numbered so. */
  since(no: number): FileLooks {
    return new FileLooks(undefined, this.looked, no)
  }

  /** Undefined when there is no such file. */
  at(file: string): FileLook | undefined {
    const had = this.looked.files.get(file)
    if (had !== undefined && had.no >= this.after) return had.look
    let look: FileLook | undefined
    try {
      const st = lstatSync(file)
      look = { ctimeMs: st.ctimeMs, writtenMs: writtenMs(file, st), link: st.isSymbolicLink() }
    } catch {
      // Gone, or not reachable.
    }
    this.looked.files.set(file, { no: this.looked.ended, look })
    return look
  }

  /** `at`'s `writtenMs`, of a link what lies behind it too. */
  writtenThrough(file: string): number | undefined {
    const look = this.at(file)
    if (look?.link !== true) return look?.writtenMs
    if (look.behindMs !== undefined) return look.behindMs
    look.behindMs = look.ctimeMs
    try {
      look.behindMs = Math.max(look.ctimeMs, writtenMs(file, statSync(file)))
    } catch {
      // It points nowhere: its own time stands.
    }
    return look.behindMs
  }

  /** `folderMovedMs` of the folder `file` lies in. */
  folderMovedMs(file: string): number {
    return folderMovedMs(path.dirname(file), this.seen)
  }

  private readonly seen = {
    get: (dir: string): number | undefined => {
      const had = this.looked.folders.get(dir)
      return had !== undefined && had.no >= this.after ? had.ms : undefined
    },
    set: (dir: string, ms: number): void => {
      this.looked.folders.set(dir, { no: this.looked.ended, ms })
    },
  }
}

/** Whether a name of the file, made or cleared elsewhere, explains its ctime: an edit put back with its mtime is none. */
export function nameMoved(st: Stats): boolean {
  if (!st.isFile()) return false
  if (st.nlink > 1) return true
  // The first bound first: a file of an earlier day is asked nothing more.
  const from = st.ctimeMs + FS_CLOCK_TICK_MS
  return removals.length > 0 && from >= removals[0]!.from
    ? removals.some((r) => from >= r.from && st.ctimeMs <= r.to && r.linked.has(st.ino))
    : false
}

/** When vx removed files of a task's outputs, the newest `REMOVALS_MAX`. */
const removals: { from: number; to: number; linked: Set<number> }[] = []
const REMOVALS_MAX = 4096

/** One clear of a task's outputs, as `removalStarted` opened it. */
export interface Removal {
  /** Told each file before it goes: only one with another name moves that name's ctime. */
  readonly going: (file: string) => void
  /** They are gone. */
  readonly ended: () => void
}

/** vx starts to remove outputs. */
export function removalStarted(): Removal {
  const r = { from: Date.now(), to: Number.POSITIVE_INFINITY, linked: new Set<number>() }
  if (removals.push(r) > REMOVALS_MAX) removals.shift()
  return {
    going: (file) => {
      try {
        const st = lstatOrAbsent(file)
        if (st !== undefined && st.nlink > 1 && st.isFile()) r.linked.add(st.ino)
      } catch {
        // Not readable: the remove says so.
      }
    },
    ended: () => {
      // Whole milliseconds, where a ctime holds parts of one.
      r.to = Date.now() + 1
    },
  }
}
