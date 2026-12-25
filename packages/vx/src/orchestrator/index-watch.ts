// Whether a file came from git while a command ran. Git holds its index's lock
// from before it writes files until it renames that lock over the index, so an
// index was begun at its birth and done at its change, and a file made outside
// each of these times is not git's. `git status` and a commit write the index
// too, and a later one records a file the command wrote as a checkout does. One
// made while git had the lock is git's where that very index records it: git
// status looks at the files before it takes the lock.

import { closeSync, type FSWatcher, openSync, type Stats, watch } from 'node:fs'
import path from 'node:path'
import { type GitFilesCache, recordedByGit } from '../cache/index.js'

interface Index {
  id: string
  /** When git began and ended it (ms); no birth where the disk keeps none. */
  from: number
  to: number
  /** When it was last seen to be the index. */
  seen: number
  /** The renames told since the one before it: more than one is an index never seen. */
  told: number
  /** Holds the file open: git replaces it. */
  fd?: number | undefined
}

/** The kernel's clock ticks up to 10 ms behind. */
const TICK_MS = 10
/** How many of the last indexes stay open: each keeps its bytes on disk. */
const KEPT_OPEN = 8

export class IndexWatch {
  private readonly seen: Index[] = []
  private watcher: FSWatcher | undefined
  private timer: ReturnType<typeof setInterval> | undefined

  /** `file`: the index of the repository to watch, the workspace's unless told. */
  constructor(
    private readonly git: GitFilesCache,
    private readonly file = git.indexFile(),
  ) {}

  start(): void {
    this.stop()
    const { file } = this
    if (file === undefined) return
    // Only Linux tells each rename; elsewhere, and with no watch to be had, a look now and then.
    if (process.platform === 'linux')
      try {
        const name = path.basename(file)
        this.watcher = watch(path.dirname(file), { persistent: false }, (_event, changed) => {
          if (changed === name) this.look(true)
        })
        this.watcher.on('error', () => this.poll())
      } catch {
        // `fs.inotify.max_user_watches` is used up.
      }
    if (this.watcher === undefined) this.poll()
    this.look()
  }

  private poll(): void {
    this.watcher?.close()
    this.watcher = undefined
    clearInterval(this.timer)
    this.timer = setInterval(() => this.look(), 250)
    this.timer.unref()
  }

  stop(): void {
    clearInterval(this.timer)
    this.watcher?.close()
    this.watcher = undefined
    for (const index of this.seen) this.letGo(index)
  }

  private letGo(index: Index | undefined): void {
    if (index?.fd === undefined) return
    closeSync(index.fd)
    index.fd = undefined
  }

  private now(): ReturnType<GitFilesCache['indexNow']> {
    return this.file === undefined ? undefined : this.git.indexAt(this.file)
  }

  look(told = false): void {
    const at = Date.now()
    const index = this.now()
    if (index === undefined) return
    let last = this.seen.at(-1)
    if (last?.id !== index.id) {
      last = { ...index, seen: at, told: 0, fd: this.hold(index.id) }
      this.seen.push(last)
      this.letGo(this.seen.at(-1 - KEPT_OPEN))
    }
    last.seen = at
    if (told) last.told++
  }

  /** Looks once more, and waits a moment for a rename that is still to be told. */
  private async settle(): Promise<void> {
    this.look()
    for (let i = 0; i < 10 && this.watcher !== undefined && this.unsure(this.seen.length - 1); i++)
      await Bun.sleep(2)
  }

  private unsure(i: number): boolean {
    return i > 0 && this.seen[i]!.told !== 1
  }

  /** Opens the index where it still is the one with `id`. Only Linux names an open file. */
  private hold(id: string): number | undefined {
    if (this.watcher === undefined) return undefined
    let fd: number
    try {
      fd = openSync(this.file!, 'r')
    } catch {
      return undefined
    }
    if (this.now()?.id === id) return fd
    closeSync(fd)
    return undefined
  }

  /** The ones of `files` that git may have made, by when they were made: true where it did. */
  async mayHaveMade(
    root: string,
    files: ReadonlyMap<string, Stats>,
  ): Promise<Map<string, boolean>> {
    await this.settle()
    const out = new Map<string, boolean>()
    const within = new Map<Index, string[]>()
    for (const [abs, st] of files) {
      // Git makes a new file. Zero where the disk keeps no such time.
      const at = st.birthtimeMs || st.ctimeMs
      for (const [i, index] of this.seen.entries()) {
        const { from, to, fd } = index
        if (at > to) continue
        // One never seen lies between the look before and this one's birth.
        const before = i === 0 ? 0 : this.seen[i - 1]!.seen - TICK_MS
        if (from !== 0 && at >= from && fd !== undefined)
          within.set(index, [...(within.get(index) ?? []), abs])
        else if (at >= (from === 0 ? before : this.unsure(i) ? Math.min(before, from) : from))
          out.set(abs, false)
      }
    }
    for (const [{ fd }, asked] of within) {
      const recorded = await recordedByGit(root, asked, fd)
      for (const abs of asked) {
        const { ino, mtimeMs } = files.get(abs)!
        const is = recorded.get(abs)
        // The index keeps 32 bits of an inode; a `chmod` since moved the ctime.
        if (is === undefined) out.set(abs, out.get(abs) ?? false)
        else if (is.ino === ino % 2 ** 32 && Math.abs(is.mtimeMs - mtimeMs) < 0.01)
          out.set(abs, true)
      }
    }
    return out
  }
}
