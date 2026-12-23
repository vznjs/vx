// The files the plugins claim (`VxPlugin.fingerprint`) are read once per run,
// before any task, and every key folds what their claimant takes from them (a
// lockfile plugin's per-project parts). A task in the root project may rewrite
// one of those files — `pnpm install` without `--frozen-lockfile` — and every
// key taken before it then names a lockfile the tree no longer holds: a save
// under one filed bytes built against the new install under the old lockfile's
// key, replayed whenever the tree went back. The watch answers "has a claimed
// file moved since the run read it", re-learning the fact only after a task
// that may have written one ran (`wrote`), so a run with no such task never
// touches the files again.

import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import type { TaskNode } from '../graph/index.js'
import { FILE_HASH_RACY_MS, racyWindowMs } from '../memo/index.js'
import { type Logger, warnOf } from '../report/index.js'
import { statOrAbsent } from '../util/index.js'
import {
  type BuiltFiles,
  builtMoved,
  type OutputWriters,
  type ExtraHashes,
  hashExtra,
  UNHASHED,
} from './lockfile-claim.js'

export class FingerprintWatch {
  private pending = false
  private writes = 0
  private movedFiles: string[] | undefined
  private said = false
  private fresh: ExtraHashes | undefined

  /**
   * `names`: the claimed files; `read`: the bytes of those that existed;
   * `at`: when the run started reading them (ms since the epoch).
   */
  constructor(
    private readonly workspaceRoot: string,
    readonly names: readonly string[],
    private readonly read: ReadonlyMap<string, Uint8Array>,
    private readonly at: number,
    /** The extra files keys folded (a patch a lockfile names), root-relative, with their hashes. */
    private readonly extras: ReadonlyMap<string, string> = new Map(),
    /** The run's own hashes of them, and what they left out. */
    private readonly run?: ExtraHashes,
  ) {}

  /** The same files, asked what happened to them since `at`: a killed run's start. */
  asOf(at: number): FingerprintWatch {
    return new FingerprintWatch(
      this.workspaceRoot,
      this.names,
      this.read,
      at,
      this.extras,
      this.run,
    )
  }

  /** A task that may rewrite a claimed file (`mayWriteFingerprint`) ran a command. */
  wrote(): void {
    this.writes++
    this.pending = true
  }

  /**
   * The claimed files that no longer hold what the run read, or undefined. Once
   * one has, the run stays moved: every key already taken folded the old bytes.
   * One `stat` per claimed file after each writer; a file written since the
   * read (by ctime, with git's racy window) is read and compared. The stat
   * follows a link as both reads do: a lockfile that is a symlink, rewritten
   * through it, moves its target's ctime and never the link's, and an `lstat`
   * here skipped it once the link had aged past the window — a stale hit on
   * every later run.
   */
  moved(): readonly string[] | undefined {
    if (this.movedFiles !== undefined || !this.pending) return this.movedFiles
    this.pending = false
    const moved: string[] = []
    for (const f of this.names) {
      const abs = path.join(this.workspaceRoot, f)
      const before = this.read.get(f)
      let ctimeMs: number
      try {
        ctimeMs = statSync(abs).ctimeMs
      } catch {
        if (before !== undefined) moved.push(f)
        continue
      }
      // A whole-second stamp widens the window by that second: a rewrite 400 ms
      // after the read was stamped before it.
      if (before !== undefined && ctimeMs < this.at - racyWindowMs(ctimeMs, FILE_HASH_RACY_MS))
        continue
      let now: Uint8Array | undefined
      try {
        now = readFileSync(abs)
      } catch {
        // Not a file (the run-start read skipped it the same way).
      }
      if (
        now === undefined ? before !== undefined : before === undefined || !sameBytes(now, before)
      ) {
        moved.push(f)
      }
    }
    if (moved.length > 0) this.movedFiles = moved
    return this.movedFiles
  }

  /**
   * `moved`, asked once more whether or not a task wrote: at the run's end,
   * for a writer outside the run (`bun install` in another terminal), which
   * no task's command announces. Undefined when it had moved before (the
   * run already withheld what followed) or has not moved.
   */
  movedOutside(): readonly string[] | undefined {
    if (this.movedFiles !== undefined) return undefined
    this.pending = true
    const moved = this.moved()
    if (moved !== undefined) this.said = true
    return moved
  }

  /** Whether git switched branches since the run began, for `holds`: an extra put back by now is no proof either. */
  switched = false

  /**
   * Whether every one still holds what the run read, asked while it goes: one
   * that does not is `movedOutside`'s to find at the end, as if never asked.
   */
  async holds(): Promise<boolean> {
    if (this.movedFiles !== undefined) return false
    const { pending, writes } = this
    const extras = (): Promise<readonly string[] | undefined> =>
      this.movedExtrasBut(() => false, this.switched)
    if ((this.movedOutside() ?? (await extras())) === undefined)
      return this.movedFiles === undefined
    this.movedFiles = undefined
    this.said = false
    // Not `true`: the next save would take it for a task's own write, and the end look drop nothing.
    // Unless one wrote during this look: its move, found or not, is asked about again.
    this.pending ||= pending || this.writes !== writes
    return false
  }

  /**
   * The extra files keys folded (a patch a lockfile names) that moved since:
   * edited and installed with the lockfile's bytes left as they were.
   * One written since the read moved, whatever it holds now: an edit put back
   * by the end left the bytes keys folded, and a task had read others. Only a
   * write `spared` answers for (a command of the run rewriting its own
   * output) is judged by its bytes. Asked at the run's end after `movedOutside`.
   */
  async movedExtras(): Promise<readonly string[] | undefined> {
    return this.movedExtrasBut(() => false)
  }

  /**
   * `movedExtras`, with what one of the run's own commands wrote judged by its
   * bytes. `switched`: git moved to other files since, so a claimed file
   * written since moved as well, whatever it holds now.
   */
  async movedExtrasBut(
    spared: (abs: string, ctimeMs: number) => boolean,
    switched = false,
  ): Promise<readonly string[] | undefined> {
    if (this.movedFiles !== undefined) return undefined
    const moved: string[] = []
    // Hashed afresh, as the run's own hashes are of the start.
    const declared = this.run?.declared
    const built = new Map<string, BuiltFiles>()
    const fresh: ExtraHashes = {
      held: new Map(),
      built,
      ...(declared === undefined ? {} : { declared }),
    }
    this.fresh = fresh
    // Put back too: another branch checked out, installed, and this one again.
    // Without the switch, an install that rewrites its lockfile as it was.
    if (switched)
      for (const f of this.names) {
        const abs = path.join(this.workspaceRoot, f)
        const st = this.read.has(f) ? statOrAbsent(abs) : undefined
        if (st !== undefined && this.since(st.ctimeMs) && !spared(abs, st.ctimeMs)) moved.push(f)
      }
    for (const [rel, hash] of this.extras) {
      const abs = path.resolve(this.workspaceRoot, rel)
      const touched = new Set<string>()
      let st
      try {
        st = statSync(abs)
      } catch {
        if (hash !== '') moved.push(rel)
        continue
      }
      if (st.isFile() && st.ctimeMs < this.at - racyWindowMs(st.ctimeMs, FILE_HASH_RACY_MS))
        continue
      if (
        st.isDirectory()
          ? this.writtenUnder(realpathSync(abs), spared, await declared?.(), touched)
          : this.since(st.ctimeMs) && !spared(abs, st.ctimeMs)
      ) {
        moved.push(rel)
        continue
      }
      if ((await hashExtra(this.workspaceRoot, rel, fresh).catch(() => '')) !== hash)
        moved.push(rel)
      // Put back by the end, a file read others in between: no hash is that.
      for (const files of built.get(abs) ?? [])
        if (files.by.some((id) => touched.has(id))) files.hash += '\0written'
    }
    if (moved.length === 0) return undefined
    this.movedFiles = moved
    this.said = true
    return moved
  }

  /** Of `tasks`, those whose key took a built file that `movedExtrasBut` found moved. */
  async movedBuilt(tasks: Iterable<TaskNode>): Promise<readonly string[]> {
    if (this.run === undefined || this.fresh === undefined) return []
    return builtMoved(tasks, this.run, this.fresh)
  }

  /** One written just before the read (an install, then the run at once) is judged by its bytes. */
  private since(ctimeMs: number): boolean {
    return ctimeMs >= this.at
  }

  /** Whether a file under `dir` (a real path), of those its hash reads, was written since the run read it. */
  private writtenUnder(
    dir: string,
    spared: (abs: string, ctimeMs: number) => boolean,
    declared: OutputWriters | undefined,
    /** Filled with the tasks declaring a file so written. */
    touched: Set<string>,
    seen = new Set<string>(),
  ): boolean {
    if (seen.has(dir)) return false
    seen.add(dir)
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (UNHASHED.has(e.name)) continue
      const at = path.join(dir, e.name)
      const st = e.isDirectory() ? undefined : statOrAbsent(at)
      // A link is followed to its real place, as the hash does.
      const abs = st !== undefined && !e.isFile() ? realpathSync(at) : at
      if (e.isDirectory() || st?.isDirectory() === true) {
        if (this.writtenUnder(abs, spared, declared, touched, seen)) return true
        continue
      }
      if (st !== undefined && this.since(st.ctimeMs) && !spared(abs, st.ctimeMs)) {
        const by = declared?.(abs) ?? []
        if (by.length === 0) return true
        for (const id of by) touched.add(id)
      }
    }
    return false
  }

  /** The run's one line about it, however many tasks it withholds. */
  say(log: Logger): void {
    if (this.said || this.movedFiles === undefined) return
    this.said = true
    warnOf(log)(
      `[vx] a task rewrote \`${this.movedFiles.join('`, `')}\` during the run, which a plugin ` +
        `puts into every key: nothing keyed before it is restored or saved from here on`,
    )
  }
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && Buffer.compare(a, b) === 0
}
