// Which settled paths are changes: `vx watch`'s judgement, run one debounce
// window after events stop, on what the tree settled to. The loop in
// watch.ts owns when to judge and what to run; this owns what counts.

import fs from 'node:fs'
import path from 'node:path'
import { FILE_HASH_RACY_MS, clockOffset, onClockNow, racyWindowMs } from '../memo/index.js'
import { filesBehind } from '../cache/index.js'
import { commandWindows, type CommandWindows } from '../orchestrator/index.js'
import { printable, trackedSync, xxh3 } from '../util/index.js'
import * as ui from '../ui/index.js'
import { gitIgnored, gitSpeller, gitTracks, indexLocked, indexStamp } from './watch-filter.js'
import { WATCH_PROBE, modifiedBefore } from './watch-fs.js'

const ABSENT = -1n
/** A state no judgement saw (`unseen`): equal to none, since a digest is never negative. */
const UNSEEN = -2n

const MAC = process.platform === 'darwin'
/** `settledState` of a directory with no entries. */
const EMPTY_DIR = xxh3(Buffer.from(''))

/** One read's worth of `contentState`: a file is hashed in chunks of this, never whole. */
const CHUNK_BYTES = 1 << 20
let chunk: Buffer | undefined

/**
 * A file's bytes as one digest, read a chunk at a time. Read whole, a file
 * over 4 GiB threw (ENOMEM) and read as gone, so every edit after the first
 * settled to "the same" and ran nothing; one under it cost its size in
 * memory at each judgement.
 */
function contentState(abs: string): bigint {
  const fd = fs.openSync(abs, 'r')
  try {
    chunk ??= Buffer.allocUnsafe(CHUNK_BYTES)
    let state = 0n
    for (let at = 0; ;) {
      const n = fs.readSync(fd, chunk, 0, CHUNK_BYTES, at)
      if (n === 0) return state
      state = xxh3(chunk.subarray(0, n), state)
      at += n
    }
  } finally {
    fs.closeSync(fd)
  }
}

function settledState(abs: string): bigint {
  let st: fs.Stats
  try {
    // A link is its target string and what it points to, as the key folds
    // it: following it alone saw a retarget to equal bytes as "the same".
    if (fs.lstatSync(abs).isSymbolicLink())
      return xxh3(`link:${fs.readlinkSync(abs)}\0${behindState(abs)}`)
    st = fs.statSync(abs)
  } catch {
    return ABSENT
  }
  // A named pipe, socket or device holds no bytes a key folds (the run
  // skips it): opening a pipe with no writer blocked the watch for good.
  if (!st.isFile() && !st.isDirectory()) return ABSENT
  if (!st.isDirectory()) {
    // The mode too: the key reads it (an executable bit can change what a
    // task does), and with the bytes alone a judged file's `chmod -x`
    // settled to "the same" and ran nothing.
    try {
      return xxh3(`${contentState(abs)}:${st.mode & 0o7777}`)
    } catch {
      return ABSENT
    }
  }
  const entries: string[] = []
  try {
    for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
      let size = 0
      if (e.isFile()) {
        try {
          size = fs.statSync(path.join(abs, e.name)).size
        } catch {
          size = -1
        }
      }
      entries.push(`${e.name}\0${e.isDirectory() ? 'd' : size}`)
    }
  } catch {
    return ABSENT
  }
  entries.sort()
  return xxh3(Buffer.from(entries.join('\n')))
}

/** Whether all a link leads to was last modified before `t`; true for no link, or one that leads nowhere. */
function behindBefore(abs: string, t: number): boolean {
  let real: string
  let dir: boolean
  try {
    if (!fs.lstatSync(abs).isSymbolicLink()) return true
    real = fs.realpathSync(abs)
    dir = fs.statSync(real).isDirectory()
  } catch {
    return true
  }
  return (
    modifiedBefore(real, t) &&
    (!dir || filesBehind(real).every((rel) => modifiedBefore(path.join(real, rel), t)))
  )
}

function isDirectory(abs: string): boolean {
  try {
    return fs.statSync(abs).isDirectory()
  } catch {
    return false
  }
}

/** Whether `p` is one of `roots` or lies under one. */
function isUnder(roots: readonly string[], p: string): boolean {
  return roots.some((n) => p === n || p.startsWith(n + path.sep))
}

/**
 * What a link points to, as change detection reads it: a file's bytes and
 * mode, a directory's files by bytes and mode (cache/linked-inputs.ts keys
 * their bytes), nothing for a dangling link.
 */
function behindState(link: string, seen = new Map<string, string>()): string {
  let real: string
  let st: fs.Stats
  try {
    real = fs.realpathSync(link)
    st = fs.statSync(real)
  } catch {
    return ''
  }
  if (st.isFile()) return `${contentState(real)}:${st.mode & 0o7777}`
  if (!st.isDirectory()) return ''
  const known = seen.get(real)
  if (known !== undefined) return known
  // A loop of links ends where it began.
  seen.set(real, '')
  // The watch's own probe lands there while the link's arm goes live: seeded
  // with it, the first save behind the link read as a change.
  const state = filesBehind(real)
    .filter((rel) => path.basename(rel) !== WATCH_PROBE)
    .map((rel) => {
      try {
        return `${rel}\0${fileBehindState(path.join(real, rel), seen)}`
      } catch {
        return rel
      }
    })
    .join('\n')
  seen.set(real, state)
  return state
}

/** Each file behind a directory link: its digest, by the stat that saw it. */
const behind = new Map<string, { stat: string; state: bigint }>()

/**
 * A file behind a directory link by its bytes and mode, as a file in a
 * project is judged: by size and times, a save with no change (or a touch)
 * started an "up-to-date" cycle. A digest is reused only for the same stat,
 * and only once its write is past the racy window.
 */
function fileBehindState(abs: string, seen: Map<string, string>): string {
  const f = fs.statSync(abs, { bigint: true })
  const stat = `${f.ino}:${f.size}:${f.mtimeNs}:${f.ctimeNs}`
  const mode = Number(f.mode) & 0o7777
  // A link in there to a folder: the key follows it too.
  if (f.isDirectory()) return behindState(abs, seen)
  // A link to a pipe or device is named, never read, as the key does.
  if (!f.isFile()) return `special:${mode}`
  const known = behind.get(abs)
  if (known?.stat === stat) return `${known.state}:${mode}`
  const state = contentState(abs)
  const ms = Number(f.mtimeNs / 1_000_000n)
  if (Date.now() - ms > racyWindowMs(ms, FILE_HASH_RACY_MS)) behind.set(abs, { stat, state })
  else behind.delete(abs)
  return `${state}:${mode}`
}

/** A cycle that failed, its span on the mtime clock (`ChangeJudge.failed`). */
export interface FailedCycle {
  start: number
  end: number
}

/** What the judgement reads from the loop, which owns it and may replace it. */
export interface JudgeContext {
  workspaceRoot: string
  /** The instant the watchers went live, on the mtime clock (`fsClockNow`). */
  armedAt: number
  /** Whether a persistent server the last cycle started is still running. */
  held(): boolean
  /** The project directories of the servers `held` says run; absent, a server may write anywhere. */
  serverDirs?(): readonly string[]
  /** The project directories of the servers the cycle that ended started, stopped with it or not; none once the next begins. */
  cycleServerDirs?(): readonly string[]
  /** Dirs a task may read any file in (`ConfigSweep.uncached`), git-ignored ones included. */
  uncached(): ReadonlySet<string>
  /** Paths a task's inputs name outright: a git-ignored file at or under one is an input. */
  namedIgnored?(): readonly string[]
  /** The dependency copies and folders `.vx/dependencies.lock` records, each as a path and as its link's target. */
  extras?(): readonly string[]
  /** Whether `abs`, under the project at `ownDir`, lies in a project nested there (`makeFence`). */
  fenced?(ownDir: string, abs: string): boolean
  /** Whether a watch waits on `abs` itself: a project's directory, or one above it. */
  awaited?(abs: string): boolean
  /** The files git ignored as the watch started, outside the folders it ignores whole. */
  ignoredAtStart?(): ReadonlySet<string>
  /** The files git listed at the arm; absent when git could not answer. */
  existedAtArm?: ReadonlySet<string>
  /** "Now" on the mtime clock (`fsClockNow`); `Date.now()` when absent. */
  clock?(): number
  /** The files git tracked at the arm; absent when git could not answer. */
  trackedAtArm?: ReadonlySet<string>
  /** Whether the watched set waits on a re-read, which only a cycle makes. */
  rereadPending?(): boolean
  /** Whether `abs` is a task's declared output (a tracked one still counts as an edit). */
  declaredOutput?(abs: string): boolean
  /** Whether a task's `inputs.files` names `abs`. */
  input?(abs: string): boolean
  /** Hears `abs` once more (`ChangeJudge.resume`) after `ms`. */
  resumeIn?(abs: string, label: string, ms: number): void
}

/** Runs in a row that find an input in another state and put back, before it is taken for a tool's write. */
const TRIED_RUNS = 4
/** How many cycles in a row write a `guess` before the next waits: past the third, `judge` has named it. */
const GUESSED_CYCLES = 4
/** Those next cycles' waits (ms). A person saves in one of them; written by every cycle still, it is the task's. */
const GUESS_WAITS_MS = [1_000, 2_000, 4_000, 8_000]
/** The cycles in a row after which a `guess` is the task's own. */
const GUESSED_ROWS = GUESSED_CYCLES + GUESS_WAITS_MS.length
/** No person undoes an edit faster (ms); a tool's half-written file stands for less. */
const TRY_MS = 200

/**
 * Whether `abs`, ignored and written during a run that began at `start`, may
 * be the user's edit: it stood before that run, and only tasks that declare
 * what they write ran beside it. `stood`: its name did, though an editor that
 * saves by renaming made it a new file.
 */
export function savedBesideCached(
  abs: string,
  start: number,
  windows: CommandWindows | undefined,
  stood: boolean,
): boolean {
  try {
    const st = fs.lstatSync(abs)
    const t = st.ctimeMs
    return (
      st.isFile() &&
      (stood || (st.birthtimeMs > 0 && st.birthtimeMs < start)) &&
      windows?.onlyCachedDuring(abs, t, t + racyWindowMs(t, FILE_HASH_RACY_MS)) === true
    )
  } catch {
    return false
  }
}

export class ChangeJudge {
  // Paths that fired since the last judgement, first label wins. The state
  // check runs when the timer fires, on SETTLED state: per event it is wrong on
  // Linux, where a shell redirect truncates the file (one event, empty) and
  // then writes it (another, full), so consecutive events never agree and a
  // self-write loops anyway (CI: 9 re-runs where macOS, which coalesces the
  // two, saw 2). While a cycle runs, nothing is judged: the run's own writes
  // are mid-flight (a `dist` deleted and not yet rebuilt is a state the tree
  // will not keep), so the paths wait and are judged one window after the run
  // ends, all together — an edit made meanwhile still differs from what the
  // loop last saw and re-runs.
  readonly pending = new Map<string, string>()
  /** The paths the last judgement found changed. */
  changed: readonly string[] = []
  /** The last cycle's window, its start on the mtime clock (`fsClockNow`); a write inside it is the run's own. */
  lastCycle: { start: number; end: number; offset?: number } | undefined
  /** The clock's offset at the arm (`onClockNow`). */
  private readonly armedOffset = clockOffset()
  /**
   * The cycle the last change-finding judgement started: from that
   * judgement on the mtime clock, until the loop sets `to` when its run
   * ends, with the run's command windows (`RunHandoff.commandWindows`).
   */
  cycle: { from: number; to: number; windows: CommandWindows } | undefined
  /**
   * The window of the last cycle, when it failed (a plugin refused it, a
   * config threw), on the mtime clock: what failed it is not always a file
   * the watch judges, so any event after it, even one that settles to "the
   * same", tries again. After a branch switch the install that answers "run
   * `npm install`" writes only `node_modules` and the lockfile's same bytes,
   * and the loop stayed idle on the old build. An install the watch hears
   * nothing of (a workspace link pnpm adds under an ignored `node_modules`)
   * waits for the loop's timed retry.
   */
  failed: FailedCycle | undefined
  /** Whether the last judgement started a cycle only because `failed` let it. */
  retry = false
  // Declared outputs are ignored by PATH above. A task with no `cache` block
  // declares none and still writes into its project, and the watcher sees the
  // write: run 1 writes dist/x, the event re-runs, run 2 writes the same bytes,
  // the event re-runs — forever (the init walkthrough: every fresh workspace,
  // since `init` emits no cache block). An undeclared write is caught by STATE,
  // judged on what has settled (see `trigger`): a path whose settled state
  // equals what this loop last saw for it is not a change. A file's state is
  // its bytes; a directory's is its entries' names and sizes (a nested edit
  // arrives as that path's own event); a path that is gone is one more state. A
  // real edit changes the state; a first sighting passes through. So `rm -rf
  // dist && tsc` — the shape of most build scripts — settles to the same `dist`
  // it left and is one redundant cycle, not a loop (780 executions in two
  // minutes from one edit, when a deletion and a directory each passed the gate
  // unconditionally).
  private readonly lastState = new Map<string, bigint>()
  // A path that starts cycle after cycle from the run's own writes is a task
  // rewriting a file with different bytes every run (a pid file, a timestamped
  // log): the state gate cannot settle it, and nothing here can tell the third
  // such write from a user's third save mid-run — so watch names it once, with
  // the remedy, and keeps going. "The run's own write" is read off the path
  // itself: its mtime falls inside the previous cycle's window. Not off which
  // judgement started the cycle: macOS delivers a run's writes late, after the
  // loop's own post-run judgement found nothing and broke out, so there every
  // such cycle starts from the idle timer (CI: the storm ran, the notice never
  // came).
  private readonly streak = { abs: '', n: 0 }
  /** The same, by folder, where each cycle's file is another one: a log named by its time. */
  private readonly filesIn = { dir: '', n: 0 }
  private readonly noticed = new Set<string>()
  /** Committed outputs this cycle's commands rewrote (`outputWritten`). */
  private readonly rewritten = new Set<string>()
  /** Those that then stood as before the cycle, or were written after its run: git's doing if its index moved. */
  private readonly maybeTakenBack = new Set<string>()
  private indexAtBegin = ''
  /** Whether outputs git took back have started a cycle since an edit or a quiet judgement. */
  private takenBack = false
  /** The inputs the last cycle's run moved under its keys (`drifted`). */
  private driftedLast = new Set<string>()
  /** What a path written before the cycle began was when its late event came (a poll's). */
  private readonly late = new Map<string, bigint>()
  /** Each judged folder's identity (`replacedDir`). */
  private readonly dirs = new Map<string, string>()
  /** Inputs seen in a state other than the judged one while the cycle ran, a command of it under way. */
  private readonly movedMidCycle = new Set<string>()
  /** Those of them, no task's output, with when they were first in another state. */
  private readonly tried = new Map<string, number>()
  /** For how many runs in a row each was (`tried`). */
  private triedRuns = new Map<string, number>()
  /** Files git came to track after the arm (`tracked`). */
  private readonly trackedSince = new Set<string>()

  constructor(private readonly ctx: JudgeContext) {}

  /**
   * Record a path's state as it is, if this loop has not: a link armed for
   * what it points to, whose own times say "before the arm" whatever
   * changed behind it, so its first sighting compares against this.
   */
  seed(abs: string): void {
    if (!this.lastState.has(abs)) this.lastState.set(abs, settledState(abs))
  }

  /** Whether this loop has a state of `abs`. */
  saw(abs: string): boolean {
    return this.lastState.has(abs)
  }

  /**
   * `abs` changed under the initial run while a command that may have written
   * it ran: an edit, or that command's own. A cycle builds it. Written again
   * in each of the next cycles, it is the command's (`rewrittenGuess`): a build
   * stamping the time into a tracked file ran for ever with no edit made.
   */
  guess(abs: string): void {
    this.guessed.set(abs, 0)
  }

  /** Each `guess`, by the cycles in a row that wrote it since. */
  private readonly guessed = new Map<string, number>()

  /** The changed ones whose cycle waits (`GUESS_WAITS_MS`), and whether the wait is over. */
  private readonly waiting = new Map<string, 'waits' | 'over'>()

  /** The wait of `abs` is over: true when it still is a change to judge. */
  resume(abs: string): boolean {
    if (!this.waiting.has(abs)) return false
    this.waiting.set(abs, 'over')
    this.lastState.set(abs, UNSEEN)
    return true
  }

  /**
   * Whether a changed `guess` starts no cycle now. One a cycle since left alone
   * is a person's. Saves during each of several builds look like the task's own
   * writes: dropped after four, the last save stayed unbuilt with no word, so
   * the next cycles only wait, each longer.
   */
  private rewrittenGuess(abs: string, label: string, byUser: boolean): boolean {
    const n = this.guessed.get(abs)
    if (n === undefined) return false
    const over = this.waiting.get(abs) === 'over'
    this.waiting.delete(abs)
    if (over) return false
    const row = !byUser && this.writtenDuringLastCycle(abs) ? n + 1 : 0
    this.guessed.set(abs, row)
    if (row < GUESSED_CYCLES) return false
    const ms = GUESS_WAITS_MS[row - GUESSED_CYCLES]
    if (ms !== undefined) {
      this.waiting.set(abs, 'waits')
      this.ctx.resumeIn?.(abs, label, ms)
    } else if (row === GUESSED_ROWS)
      ui.say(
        'warn',
        `vx watch: ${printable(label)} was written during ${row} cycles in a row, so it is taken for the task's own write and starts no more. If you saved it, save it again.\n`,
        'out',
      )
    return true
  }

  /** `abs` moved under the initial run and stands as before: a run that moves it again ends the chain (`drifted`). */
  putBack(abs: string): void {
    this.driftedLast.add(abs)
  }

  /** Whether `abs` stands otherwise than this loop last saw it; false for one it has not seen. */
  moved(abs: string): boolean {
    const was = this.lastState.get(abs)
    return was !== undefined && was !== settledState(abs)
  }

  /**
   * An event on `abs`. A write that lands after the judgement that started
   * a cycle and before its run ends, where no command of the run may write
   * (`CommandWindows.writerDuring`) and no server the loop holds may have,
   * is the user's: the run may have keyed its bytes, so the path is a
   * change at its next judgement whatever it settles to. Judged against
   * the state that judgement recorded, an edit landing before the keys and
   * put back while the cycle ran settled to "the same", and the outputs
   * stood built from bytes the tree no longer held. A write inside a
   * command's window is judged by state as before: a task rewriting a file
   * with the same bytes every run is no change, and so is a user's write
   * there, which the run cannot tell from its own. Read when the event
   * comes, not at the judgement: the edit's own time, before a revert
   * stamps over it. The stamp runs up to a tick behind `Date.now()`, which
   * dates the windows: a task's write was dated before its window opened,
   * and every such write re-ran the loop, so the window widens by the racy
   * window, as the hash memo judges a stamp.
   */
  sawEvent(abs: string): void {
    const c = this.cycle
    if (c === undefined) return
    let t: number
    let gone = false
    try {
      t = fs.lstatSync(abs).ctimeMs
    } catch {
      // Gone has no date: it is as old as its event. Only a path seen there
      // before counts, not one born and gone in the cycle.
      const was = this.lastState.get(abs)
      if (was === undefined || was === ABSENT) return
      t = this.ctx.clock?.() ?? Date.now()
      gone = true
    }
    // Written before the cycle began and heard after it, a poll's sweep being up
    // to one interval late: the run read this state, and no judgement saw it.
    if (t < c.from) this.late.set(abs, settledState(abs))
    if (
      t > c.to &&
      this.lastState.has(abs) &&
      c.windows.writerDuring('', abs, c.from, c.to) !== undefined &&
      this.committedOutput(abs)
    )
      this.maybeTakenBack.add(abs)
    if (t < c.from || t > c.to) return
    // Heard late, a deletion may be any command's of the cycle that has ended
    // since: a task emptying a folder a later one fills ran the loop for ever.
    const from = gone ? c.from : t
    if (
      c.windows.writerDuring('', abs, from, t + racyWindowMs(t, FILE_HASH_RACY_MS)) !== undefined
    ) {
      const was = this.lastState.get(abs)
      if (
        c.to === Infinity &&
        typeof was === 'bigint' &&
        this.ctx.input?.(abs) === true &&
        settledState(abs) !== was
      ) {
        this.movedMidCycle.add(abs)
        // Beside a server too: a file git does not track yet may be a person's new one.
        if (!this.tried.has(abs) && this.ctx.declaredOutput?.(abs) !== true) this.tried.set(abs, t)
      }
      if (was !== undefined && was >= 0n) this.outputWritten(abs, was)
      return
    }
    if (this.serverMayHaveWritten(abs) || this.cycleServerMayHaveWritten(abs)) return
    this.lastState.set(abs, UNSEEN)
  }

  /** Whether a committed output waits to be judged: another vx may be writing it now. */
  committedOutputWaits(): boolean {
    for (const abs of this.pending.keys()) if (this.committedOutput(abs)) return true
    return false
  }

  private committedOutput(abs: string): boolean {
    return this.ctx.declaredOutput?.(abs) === true && this.tracked(abs)
  }

  /**
   * A committed output written while its command ran: rewritten, then as it
   * stood before the cycle (`was`). `git checkout -- dist` does that, and so
   * does a tool that writes the same page every run; git's index tells them
   * apart (`takeBacks`).
   */
  private outputWritten(abs: string, was: bigint): void {
    if (!this.committedOutput(abs)) return
    if (settledState(abs) !== was) this.rewritten.add(abs)
    else if (this.rewritten.has(abs)) this.maybeTakenBack.add(abs)
  }

  /**
   * Outputs git took back under the run, or after it and before this
   * judgement, are changes whatever they settle to: judged against the state
   * before the run, the old page read as "the same" and stood. Once an edit,
   * whichever the output: an editor's `git status` moves the index as well, and
   * beside a build that empties its folder first, two pages that took turns
   * ran the loop for ever.
   */
  private takeBacks(): void {
    const root = this.ctx.workspaceRoot
    // Git writes the files first and its index last, under a lock.
    if (
      this.maybeTakenBack.size > 0 &&
      !this.takenBack &&
      (indexStamp(root) !== this.indexAtBegin || indexLocked(root))
    ) {
      this.takenBack = true
      for (const abs of this.maybeTakenBack) this.lastState.set(abs, UNSEEN)
    }
    this.maybeTakenBack.clear()
  }

  /**
   * The inputs a run read in a state no judgement saw (`TaskOutcome.cache.driftedInput`):
   * edited and put back while the task ran, a file settles to the state this
   * loop last saw, and judged against it, the output built from the other
   * state stood with no cycle after it. Each is a change at its next
   * judgement; null (the input unnamed) makes every pending path one.
   */
  unseen(moved: readonly (string | null)[]): void {
    for (const abs of moved)
      for (const p of abs === null ? [...this.pending.keys()] : [abs]) {
        this.lastState.set(p, UNSEEN)
        // macOS names only the folder that was put in place of another.
        if (this.pending.has(p)) continue
        for (const [dir, label] of this.pending)
          if (p.startsWith(dir + path.sep)) {
            this.pending.set(p, label)
            break
          }
      }
  }

  /**
   * The inputs a cycle's run moved under its keys (`unseen`), less the
   * task's own rewrite: one the last cycle's run moved too, which this run
   * left as the judgement that started it saw it. That ends the chain: the
   * next run to move it starts one again. A tool that writes even
   * when nothing changed (`sort -o`, `sed -i`) moves its input every run,
   * and each move started the next cycle, forever (~9 a second). The
   * first move still starts one: an editor's save over a formatter's write
   * settles to the state judged before the run, and only that cycle formats
   * it. An input seen in another state while the run was under way counts
   * too: a task that failed or saves nothing never re-checks what it read.
   * One that stood so for `TRY_MS` is more likely a person's try, undone again,
   * than a tool's half-written file, so its chain goes on to `TRIED_RUNS`.
   */
  drifted(reported: readonly (string | null)[]): void {
    const before = this.driftedLast
    this.driftedLast = new Set()
    const moved = new Set(reported)
    for (const abs of this.movedMidCycle)
      if (this.lastState.get(abs) === settledState(abs)) moved.add(abs)
    this.movedMidCycle.clear()
    const runs = new Map<string, number>()
    for (const [abs, since] of this.tried)
      if (moved.has(abs) && !modifiedBefore(abs, since + TRY_MS))
        runs.set(abs, (this.triedRuns.get(abs) ?? 0) + 1)
    this.tried.clear()
    this.triedRuns = runs
    const unseen: (string | null)[] = []
    const ended: string[] = []
    for (const abs of moved) {
      if (abs !== null) {
        const was = this.lastState.get(abs)
        const tried = (runs.get(abs) ?? TRIED_RUNS) < TRIED_RUNS
        if (before.has(abs) && !tried && was !== undefined && was === settledState(abs)) {
          // The run's line said the next cycle runs on it; none does. Another
          // task's declared output is no rewrite in place.
          if (!this.noticed.has(abs) && this.ctx.declaredOutput?.(abs) !== true) {
            this.noticed.add(abs)
            ui.say(
              'info',
              `vx watch: ${printable(path.relative(this.ctx.workspaceRoot, abs))} is rewritten in place by its own task every run, so its rewrite starts no cycle. Set inputs.stability: { strategy: 'mutable' } to cache that task.\n`,
              'out',
            )
          }
          ended.push(abs)
          continue
        }
        this.driftedLast.add(abs)
      }
      unseen.push(abs)
    }
    // Another path keeps the chain going, so its next run moves these again:
    // forgotten here, two sets took turns to start a cycle, for ever.
    if (unseen.length > 0) for (const abs of ended) this.driftedLast.add(abs)
    this.unseen(unseen)
  }

  // A path this loop has never judged is a change only if it moved since the
  // watchers went live (its mtime or ctime, `modifiedBefore`). macOS delivers
  // the initial run's own writes AFTER the arm (CI: `app dist; re-running...`
  // with no edit made — FSEvents hands a stream what landed just before it
  // started), and a first sighting used to pass unconditionally; the path's
  // mtime says which side of the arm it belongs to. A path already gone is a
  // change: a deletion has no date to read. One exception: a path git did not
  // list at the arm, and gone now, was born and removed since (vim's `4913`
  // write probe, a tool's lock file), unless a nested repository holds it
  // (`inNestedRepo`); it started a cycle with nothing changed. One born during
  // a cycle where no command of it may write is a change all the same
  // (`sawEvent`): the run may have read it. The blind spot left: one gone again
  // before its event is read, which has no time to judge by. Git lists no
  // ignored path, so one of those is a deletion as before.
  private sameState(abs: string, ignored: boolean, spell: (p: string) => string): boolean {
    const state = this.stateOf(abs)
    const prev = this.lastState.get(abs)
    this.lastState.set(abs, state)
    // A folder that went or was put in place of another is one event, none on
    // its files: a save giving one the bytes seen before that read as no change.
    // Not in a recorded dependency copy: each cycle records that anew (`resettle`).
    if (state === ABSENT || isDirectory(abs)) {
      const extras = this.ctx.extras?.() ?? []
      for (const p of this.lastState.keys())
        if (
          p.startsWith(abs + path.sep) &&
          !isUnder(extras, p) &&
          this.moved(p) &&
          !this.writtenDuringLastCycle(p)
        )
          this.lastState.set(p, UNSEEN)
    }
    // A name not valid UTF-8 reaches a watcher with U+FFFD for its bad
    // bytes, a path no file has: read as gone, its edit started no cycle,
    // where `vx run` refuses the key. The run names it.
    if (state === ABSENT && abs.includes('\uFFFD')) return false
    const late = this.late.get(abs)
    this.late.delete(abs)
    const replaced = MAC && this.replacedDir(abs)
    if (prev !== undefined)
      return prev === state && (late === undefined || late === state) && !replaced
    // A new empty directory holds nothing a key reads: a file made in it
    // is the edit.
    // One a watch waits on (a project directory made again) is a change:
    // its cycle re-arms the project.
    if (state === EMPTY_DIR && isDirectory(abs) && this.ctx.awaited?.(abs) !== true) return true
    if (state === ABSENT) {
      const listed = this.ctx.existedAtArm
      return (
        !ignored &&
        listed !== undefined &&
        !listed.has(spell(abs)) &&
        !this.inNestedRepo(abs) &&
        !this.inArrivedDir(abs)
      )
    }
    const since = this.readSince()
    // A link's own times say nothing of what it leads to: the run read it with
    // nothing there, and the folder made since was recorded here as seen.
    return modifiedBefore(abs, since) && behindBefore(abs, since)
  }

  // macOS reports a folder renamed over another as one event on the folder,
  // and the two may hold the same names: only its identity tells them apart.
  // One a task makes again every run (its `dist`) is no change.
  private replacedDir(abs: string): boolean {
    let id: string | undefined
    try {
      const st = fs.statSync(abs)
      if (st.isDirectory()) id = `${st.ino}:${st.birthtimeMs}`
    } catch {}
    const was = this.dirs.get(abs)
    if (id === undefined) this.dirs.delete(abs)
    else this.dirs.set(abs, id)
    return id !== undefined && was !== undefined && was !== id && !this.writtenDuringLastCycle(abs)
  }

  // A first sighting is a change only if written after the last run began,
  // less the racy window: that run read the tree as it was. macOS FSEvents
  // can split one `git checkout` into batches past a debounce window, and
  // the late half, already read by the cycle the first half started, ran a
  // second cycle (macOS CI, 2026-11-12). A pending re-read still needs a
  // cycle, so then only the arm counts, as before.
  private readSince(): number {
    const armed = onClockNow(this.ctx.armedAt, this.armedOffset)
    const last = this.lastCycle
    if (last === undefined || this.ctx.rereadPending?.() === true) return armed
    const ran = last.offset === undefined ? last.start : onClockNow(last.start, last.offset)
    return Math.max(armed, ran - racyWindowMs(last.start, FILE_HASH_RACY_MS))
  }

  // macOS reports a folder moved in whole as one event on the folder, none on
  // its files: a cycle has read them all, and the first word of one is its
  // deletion.
  private inArrivedDir(abs: string): boolean {
    const root = this.ctx.workspaceRoot + path.sep
    for (let dir = path.dirname(abs); dir.startsWith(root); dir = path.dirname(dir)) {
      const state = this.lastState.get(dir)
      if (state === undefined || state === ABSENT || state === EMPTY_DIR) continue
      // Git's listing holds each folder above a file.
      if (this.ctx.existedAtArm?.has(dir) !== true) return true
    }
    return false
  }

  // Git lists a nested repository (a submodule, a vendored clone) as one
  // entry, never the files in it, and keys read them: under one, a gone
  // path the arm did not list may have existed, so it is a deletion.
  private inNestedRepo(abs: string): boolean {
    const root = this.ctx.workspaceRoot
    for (let dir = path.dirname(abs); dir !== root && dir.startsWith(root); dir = path.dirname(dir))
      if (fs.existsSync(path.join(dir, '.git'))) return true
    return false
  }

  /**
   * Whether git tracks `abs`: at the arm, or since (a commit, a checkout),
   * asked of git then; false when git could not answer at the arm.
   */
  tracked(abs: string): boolean {
    const atArm = this.ctx.trackedAtArm
    if (atArm === undefined) return false
    const spelled = gitSpeller(this.ctx.workspaceRoot)(abs)
    if (atArm.has(spelled) || this.trackedSince.has(spelled)) return true
    if (!this.trackedNow(spelled)) return false
    this.trackedSince.add(spelled)
    return true
  }

  /** The files git tracks and the folders that hold one, by the index as `stamp` names it. */
  private listed: { stamp: string; paths: ReadonlySet<string> } | undefined

  /** `gitTracks` from one listing an index: a deleted tree started a git for each path in it. */
  private trackedNow(spelled: string): boolean {
    const root = this.ctx.workspaceRoot
    const stamp = indexStamp(root)
    if (stamp !== '' && this.listed?.stamp !== stamp) {
      this.listed = undefined
      const files = trackedSync(root)
      if (files !== null) {
        const paths = new Set<string>()
        for (const f of files)
          if (f !== '')
            for (let p = path.join(root, f); p !== root && !paths.has(p); p = path.dirname(p))
              paths.add(p)
        this.listed = { stamp, paths }
      }
    }
    return stamp === '' || this.listed === undefined
      ? gitTracks(root, spelled)
      : this.listed.paths.has(spelled)
  }

  /**
   * Whether a server still running may have written `abs`: a file in its own
   * project (not one nested there) that git does not track. A file git tracks
   * is the user's: three saves of one source file were told to .gitignore it as
   * a server's write, and so were a file committed since the arm and a new file
   * in another project.
   */
  private serverMayHaveWritten(abs: string): boolean {
    if (!this.ctx.held()) return false
    const dirs = this.ctx.serverDirs?.()
    return (dirs === undefined || this.inServerDir(dirs, abs)) && !this.tracked(abs)
  }

  /**
   * Whether a server the last cycle started may have written `abs` in it. One
   * only a test needs stops with the cycle, and a write heard after that (macOS
   * is late under load) had no server to own it: taken for the user's, it
   * started a cycle, whose server wrote again, for ever.
   */
  private cycleServerMayHaveWritten(abs: string): boolean {
    return this.inServerDir(this.ctx.cycleServerDirs?.() ?? [], abs) && !this.tracked(abs)
  }

  private inServerDir(dirs: readonly string[], abs: string): boolean {
    return dirs.some((d) => abs.startsWith(d + path.sep) && this.ctx.fenced?.(d, abs) !== true)
  }

  /**
   * Whether the failed cycle (`failed`) or a server still running may have
   * written `abs`. By the cycle's span, not its commands' windows: a plugin
   * or vx itself can write before any command opens one. An install still
   * writing while the refused cycle ran is the timed retry's.
   */
  private writtenBy(failed: FailedCycle, abs: string): boolean {
    try {
      const st = fs.statSync(abs)
      const m = Math.max(st.mtimeMs, st.ctimeMs)
      if (m >= failed.start && m <= failed.end) return true
    } catch {
      // Gone: a deletion is anyone's.
    }
    return this.serverMayHaveWritten(abs)
  }

  /** Ignored files a cycle wrote: a task's own log from the second time on. */
  private readonly rewrittenIgnored = new Set<string>()

  /**
   * Whether `abs`, ignored and written during the last cycle, is the user's
   * edit: no cycle had written it (`savedBesideCached`). A log a task with a
   * cache rewrites undeclared costs one cycle, once.
   */
  private firstRewrite(abs: string): boolean {
    const last = this.lastCycle
    if (last === undefined || this.rewrittenIgnored.has(abs)) return false
    this.rewrittenIgnored.add(abs)
    const stood = this.ctx.ignoredAtStart?.().has(abs) === true
    return savedBesideCached(abs, last.start, this.cycle?.windows, stood)
  }

  /** `byServer`: a server the last cycle left running counts as that cycle (`serverMayHaveWritten`). */
  private writtenDuringLastCycle(abs: string, byServer = false): boolean {
    // A server the last cycle left running is still that cycle's: its writes
    // land after the cycle ended, and with a closed window a dev server that
    // rewrites a log in its project restarted itself forever with no word of
    // it, 12 restarts in 8 s. The initial run's server is one too, from the arm
    // on.
    const last = this.lastCycle
    if (last === undefined && !(byServer && this.ctx.held())) return false
    let m: number
    try {
      // The later of the two clocks: a cache hit restores an output with the
      // mtime it was saved with, and read by mtime alone the restore was the
      // user's edit and ran one more cycle (solid). The restore's write moves
      // the ctime.
      const st = fs.statSync(abs)
      m = Math.max(st.mtimeMs, st.ctimeMs)
    } catch {
      return false
    }
    if (m < (last?.start ?? this.ctx.armedAt)) return false
    if (last !== undefined && m <= last.end) return true
    // Last: it may ask git.
    return byServer && this.serverMayHaveWritten(abs)
  }

  /**
   * Record the recorded dependency copies as the cycle about to run reads
   * them. pnpm and Bun hardlink a `file:` dependency's files into its copy,
   * so a save to the source rewrites the copy with no event on the copy's
   * path: its recorded state stayed the old bytes, and the install that put
   * them back after a checkout settled to "the same" though the run had read
   * others.
   */
  private resettle(): void {
    const extras = this.ctx.extras?.() ?? []
    if (extras.length === 0) return
    // A link and its target are both recorded: their tree is walked once.
    const seen = new Map<string, string>()
    for (const p of extras) this.lastState.set(p, this.stateOf(p, extras, seen))
    for (const p of this.lastState.keys())
      if (isUnder(extras, p)) this.lastState.set(p, this.stateOf(p, extras, seen))
  }

  /**
   * A directory in a recorded copy is its files' bytes, not its entries'
   * names and sizes: an install renames a new copy over it, and where the
   * watcher reports only the directory (macOS, polling, a re-arm after the
   * install) a same-size edit in the copy settled to "the same".
   */
  private stateOf(
    abs: string,
    extras: readonly string[] = this.ctx.extras?.() ?? [],
    seen?: Map<string, string>,
  ): bigint {
    if (!isUnder(extras, abs)) return settledState(abs)
    let link: string | undefined
    try {
      if (!fs.statSync(abs).isDirectory()) return settledState(abs)
      // The target string too, as `settledState` folds it: an install that
      // points the link at a copy with equal bytes still re-keys the task.
      if (fs.lstatSync(abs).isSymbolicLink()) link = fs.readlinkSync(abs)
      else if (fs.readdirSync(abs).length === 0) return EMPTY_DIR
    } catch {
      return settledState(abs)
    }
    return xxh3(`dir\0${link ?? ''}\0${behindState(abs, seen)}`)
  }

  /** A cycle starts at `at` (`cycle`), its copies' states as its run reads them (`resettle`). */
  begin(at: number = this.ctx.clock?.() ?? Date.now()): void {
    this.rewritten.clear()
    this.maybeTakenBack.clear()
    this.indexAtBegin = indexStamp(this.ctx.workspaceRoot)
    this.cycle = { from: at, to: Infinity, windows: commandWindows() }
    this.resettle()
  }

  judge(): string | undefined {
    // Before any state is read: a write after this is one the judgement may not have seen.
    const at = this.ctx.clock?.() ?? Date.now()
    const ignored = gitIgnored(this.ctx.workspaceRoot, [...this.pending.keys()])
    const spell = gitSpeller(this.ctx.workspaceRoot)
    this.takeBacks()
    let first: string | undefined
    let firstAbs: string | undefined
    let firstIsFile = false
    // `sameState` before the `first` test, never after it: it is what RECORDS a
    // path's settled state, and every path this judgement saw must be recorded
    // even though only the first change names the cycle. Short-circuiting after
    // the winner leaves the rest unjudged, and their next event is a first
    // sighting stamped after the arm — so a batch edit (a `git checkout`) makes
    // the same bytes written to any of the others a change. A git-ignored path
    // keys nothing, but a task with no cache has no key: it reads what it
    // likes, and its `.env.local` edit re-ran nothing. Under such a project an
    // ignored path is judged when the user wrote it; one the last cycle wrote
    // (the pid file an uncached task rewrites every run, the loop the filter
    // exists for) stays out, as does one in a project nested under it, which it
    // does not own. So is one a task's inputs name outright (`.env.local`,
    // `dist/**`). A write `sawEvent` found no command of the cycle could have
    // made is the user's though it lies in the cycle: taken for the run's own,
    // an edit to `node_modules/.gen/**` after its task ran never re-ran.
    const extras = this.ctx.extras?.() ?? []
    // One the inputs name is judged by state alone, as one git lists is: an
    // edit made while another task of the project ran was taken for that task's
    // own write, and the build that reads it stayed on the old bytes. Unless a
    // task declares it as its output.
    const inputs = this.ctx.namedIgnored?.() ?? []
    const editForUncached = (p: string): boolean =>
      (isUnder(inputs, p) &&
        (this.ctx.declaredOutput?.(p) !== true || !this.writtenDuringLastCycle(p))) ||
      ([...this.ctx.uncached()].some(
        (dir) => p.startsWith(dir + path.sep) && this.ctx.fenced?.(dir, p) !== true,
      ) &&
        // No task writes a dependency copy: an install mid-cycle is judged by state.
        (this.lastState.get(p) === UNSEEN ||
          isUnder(extras, p) ||
          !this.writtenDuringLastCycle(p) ||
          this.firstRewrite(p)))
    // A path still there names the cycle before a gone one: an editor or
    // `sed -i` saving through a temporary file fires that file first, and
    // the cycle was announced by a name already renamed away.
    let gone: [label: string, abs: string] | undefined
    // "+N more" counts the changes of the winner's kind: an edit's count
    // leaves out the editor's temporary file renamed away, and a file's
    // leaves out the directories made for it (500 files written in a new
    // directory read `+500 more`).
    let liveFiles = 0
    let liveDirs = 0
    let goneCount = 0
    const changed: string[] = []
    for (const [p, l] of this.pending) {
      if (ignored.has(p) && !editForUncached(p)) continue
      // Read before `sameState` records over it: no command of the cycle can have written this one.
      const byUser = this.lastState.get(p) === UNSEEN
      if (this.sameState(p, ignored.has(p), spell)) continue
      if (this.rewrittenGuess(p, l, byUser)) continue
      changed.push(p)
      if (!fs.existsSync(p)) {
        goneCount++
        if (gone === undefined || p < gone[1]) gone = [l, p]
        continue
      }
      // A file names the cycle before a directory: `mkdir -p` and a write
      // in it fire the directory first, and the cycle was named by it.
      // Within a kind the least path does, never the first event: macOS
      // FSEvents does not keep a batch's order, and the same edits were
      // named apart on Linux and a Mac.
      const isFile = !isDirectory(p)
      if (isFile) liveFiles++
      else liveDirs++
      if (
        first !== undefined &&
        ((firstIsFile && !isFile) || (firstIsFile === isFile && p > firstAbs!))
      )
        continue
      first = l
      firstAbs = p
      firstIsFile = isFile
    }
    if (first === undefined && gone !== undefined) [first, firstAbs] = gone
    this.retry = false
    if (firstAbs === undefined && this.failed !== undefined)
      for (const [p, l] of this.pending)
        // Not the failed run's own writes, nor a held server's log: each
        // retried the same failure, unheard, every window.
        if (
          path.basename(p) !== WATCH_PROBE &&
          (firstAbs === undefined || p < firstAbs) &&
          !this.writtenBy(this.failed, p)
        ) {
          first = l
          firstAbs = p
          this.retry = true
        }
    // A path is anyone's bytes, and a file named `ESC ]0;…` printed raw
    // in `changed …` retitled the terminal.
    if (first !== undefined) first = printable(first)
    this.pending.clear()
    this.changed = changed
    const live = firstIsFile === true ? liveFiles : liveDirs
    const more = (live > 0 ? live : goneCount) - 1
    const named = more > 0 ? `${first} (+${more} more)` : first
    if (changed.length === 0 || changed.some((p) => this.ctx.declaredOutput?.(p) !== true))
      this.takenBack = false
    // A judgement that found nothing starts no cycle, so it breaks no streak. A
    // server's log stamped to the second rewrites the same bytes between its
    // changes, and an event can land after the judgement that read its write;
    // resetting on either, the storm ran on unnamed (macOS CI).
    if (firstAbs === undefined) return named
    // Left alone by a cycle, its count starts over. One known as the task's own
    // stays known, or two edits elsewhere and it ran for ever again; the next
    // write says so anew, as it may be a person's.
    for (const [p, row] of this.guessed)
      if (!changed.includes(p) && !this.writtenDuringLastCycle(p))
        this.guessed.set(p, row < GUESSED_ROWS ? 0 : GUESSED_ROWS - 1)
    this.begin(at)
    const byServer = this.ctx.held()
    if (!this.writtenDuringLastCycle(firstAbs, true)) {
      this.streak.n = 0
      this.filesIn.n = 0
      return named
    }
    const dir = path.dirname(firstAbs)
    this.filesIn.n =
      this.streak.abs === firstAbs || !fs.existsSync(firstAbs)
        ? 0
        : this.filesIn.dir === dir
          ? this.filesIn.n + 1
          : 1
    this.filesIn.dir = dir
    this.streak.n = this.streak.abs === firstAbs ? this.streak.n + 1 : 1
    this.streak.abs = firstAbs
    if (this.streak.n >= 3 && !this.noticed.has(firstAbs)) {
      this.noticed.add(firstAbs)
      ui.say(
        'warn',
        byServer
          ? // A new source file, not yet added to git, looks the same: told
            // to .gitignore it, the user would take it out of every key.
            this.ctx.input?.(firstAbs) === true
            ? `vx watch: ${first} has started 3 cycles in a row, written while a server was running, and a task's inputs name it. If it is your new file, \`git add\` it (a file git tracks is never a server's); if a persistent task rewrites it, add it to .gitignore.\n`
            : `vx watch: ${first} has started 3 cycles in a row, written while a server was running — a persistent task rewrites it. Add it to .gitignore (a git-ignored path never starts a cycle); until then every write starts a cycle.\n`
          : this.ctx.declaredOutput?.(firstAbs) === true
            ? `vx watch: ${first} has started 3 cycles in a row, written by the cycle before each. It is a declared output, but git tracks it, so each write counts as an edit. Add it to .gitignore and remove it from git (git rm --cached); until then every run re-runs.\n`
            : // Saves during each of three slow builds look the same.
              this.ctx.input?.(firstAbs) === true
              ? `vx watch: ${first} has started 3 cycles in a row, written during the cycle before each, and a task's inputs name it. If you are saving it as the runs go, nothing is wrong; if a task rewrites it every run, declare it in outputs or add it to .gitignore.\n`
              : `vx watch: ${first} has started 3 cycles in a row, written by the cycle before each — a task rewrites it every run. Declare it in outputs (an output never starts a cycle) or add it to .gitignore (a git-ignored path never does); until then every run re-runs.\n`,
        'out',
      )
    }
    if (this.filesIn.n >= 3 && !this.noticed.has(dir) && !this.tracked(firstAbs)) {
      this.noticed.add(dir)
      const at = printable(`${path.relative(this.ctx.workspaceRoot, dir)}${path.sep}`)
      ui.say(
        'warn',
        `vx watch: files in ${at} have started 3 cycles in a row, written ${byServer ? 'while a server was running' : 'during the cycle before each'}. If a task writes them, declare them in outputs or add them to .gitignore; until then every run re-runs.\n`,
        'out',
      )
    }
    return named
  }
}
