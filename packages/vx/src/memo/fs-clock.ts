// How far the workspace's file system clock runs behind this process's. A
// racy window (`racyWindowMs`) compares a file's stamp, on the clock of the
// file system that holds it, with a moment vx read from `Date.now()`, as if
// they were one clock. A file system behind it (a WSL2 VM drifted from the
// Windows host that stamps `/mnt/c`, a Docker Desktop bind mount, an NFS
// server) dated an edit made while a command ran before the command, and the
// entry filed the edit's output under the key of the bytes before it. A
// clock ahead only makes a stamp look newer, which every window reads the
// safe way.

import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import path from 'node:path'
import { timesMayMove } from './share-bytes.js'

/**
 * A lag at or under this is the kernel's coarse tick, which stamps a write
 * up to ~10 ms behind `Date.now()` on every box and which each window
 * already holds; widening by it withheld saves after a fast upstream.
 */
export const FS_CLOCK_TICK_MS = 20

let lagMs = 0
/** How much of it is the machine's clock set back since the run began (`noticeClockStep`). */
let steppedMs = 0
/** How far the clock of the sources' disk is from this process's, either way (`onSourceDisk`). */
let sourceOffsetMs = 0
/** When the lag was measured, on both clocks (`noticeClockStep`). */
let base: { wall: number; mono: number } | undefined

/** The lag every racy window is widened by: 0 unless measured past the tick. */
function fsClockLag(): number {
  return lagMs
}

/** Widen every racy window by `ms`, when it is past the tick; no step is noticed until the next measure. */
export function setFsClockLag(ms: number): void {
  lagMs = ms > FS_CLOCK_TICK_MS ? ms : 0
  base = undefined
}

/**
 * What a stamp's own precision may hide (see `racyWindowMs`): a stamp with
 * no sub-second part stands for any moment in its second, an even one for
 * FAT's two.
 */
export function stampGrainMs(stampMs: number): number {
  if (stampMs % 2000 === 0) return 2000
  return stampMs % 1000 === 0 ? 1000 : 0
}

/**
 * "Now" as the file system will stamp the next write, not as `Date.now()`
 * reads it: a stamp read off a file written in `dir` (the run's cache
 * dir), and every later write's mtime and ctime is at or after it. Linux before 6.13 stamps from its coarse clock, a tick behind the
 * fine clock `Date.now()` reads — on a Linux box, 2 of
 * 3,000 tight writes carried an mtime 5.8 ms EARLIER than a `Date.now()`
 * taken before the write, and more under CPU load. That lag is under the
 * one `measureFsClockLag` applies, so a window that asks "written after
 * this moment?" takes the moment from here: `vx watch`'s arm and cycle
 * start (an edit right after the ready line was dropped as "before the
 * arm"), and the re-check's command start. A dir that cannot take the
 * file falls back to `Date.now()` less the measured lag.
 */
export function fsClockNow(dir: string): number {
  return stampIn(dir) ?? Date.now() - lagMs
}

/**
 * One moment on the file system's clock (`at`) and on `Date.now()` (`atMs`),
 * for times of the one read on the other. Held up between the two reads by a
 * busy machine, a file written before the moment read as written after it: read again.
 */
export function bothClocksNow(
  dir: string,
  now: () => number = Date.now,
): { at: number; atMs: number } {
  for (let tries = 3; ; tries--) {
    const before = now()
    const stamp = stampIn(dir)
    const at = stamp ?? now() - lagMs
    const atMs = now()
    if (atMs - before < FS_CLOCK_TICK_MS / 2 || tries === 1) {
      // An SMB share dates an open file, as the stamp's is, by this machine's clock.
      if (stamp !== undefined && !timesMayMove(dir)) noteStamp(atMs, stamp)
      return { at, atMs }
    }
  }
}

/** The disk's own stamp beside a moment of `Date.now()`, for `writtenSince`. */
interface Stamped {
  at: number
  devs: readonly number[]
  offset: number
}
/** By moment, of this run: of two in one millisecond the earlier, which hides no write. */
const stamps = new Map<number, Stamped>()

function noteStamp(atMs: number, at: number): void {
  const had = stamps.get(atMs)
  if (had === undefined || at < had.at)
    stamps.set(atMs, { at, devs: held!.devs, offset: clockOffset() })
}

/** `Date.now()`, with the stamp of the run's disk beside it (`runClockDir`), where one can be taken. */
export function momentNow(): number {
  return asked === undefined ? Date.now() : bothClocksNow(asked.dir).atMs
}

/**
 * Whether a file was written since `sinceMs`, a moment on this process's clock.
 * With the file's disk's own stamp beside the moment the two compare as they are:
 * in `windowMs`, what a step wrote just before a key read as written after it, and
 * on a disk whose clock is ahead all that it wrote in the lead.
 */
export function writtenSince(
  st: { dev: number; ctimeMs: number },
  sinceMs: number,
  windowMs: number,
): boolean {
  const stamp = stamps.get(sinceMs)
  if (stamp === undefined || !stamp.devs.includes(st.dev))
    return st.ctimeMs >= sinceMs - racyWindowMs(st.ctimeMs, windowMs)
  // The clock set back since, by however little.
  return st.ctimeMs >= stamp.at - Math.max(0, stamp.offset - clockOffset())
}

/**
 * The file `stampIn` writes: open, already unlinked, in `dir`. `devs`: its
 * device and its folder's, which overlayfs (a container) numbers apart.
 */
let held: { dir: string; fd: number; devs: readonly number[] } | undefined
const BYTE = new Uint8Array(1)

/**
 * The stamp of a one-byte write to a file held open in `dir` and unlinked
 * at once, so nothing is left there and a later call is a write and an
 * fstat. A file made, stat'ed and removed per call cost every cached task
 * 91 us of the main thread on a cold 9,603-task run (0.9 s):
 * a create and an unlink take the directory's lock beside the tasks'
 * writes. One fd for the last dir asked: a process that runs many
 * workspaces (a test file) holds no more. Undefined when `dir` cannot take
 * the file. Since 6.13 Linux stamps a file whose times were read since its
 * last change from its fine clock, as this one's are, and raises the floor
 * of every coarse stamp after it to that: no later write to another file
 * was stamped before it (0 of 20,000 on 6.18).
 */
function stampIn(dir: string): number | undefined {
  try {
    if (held?.dir !== dir) {
      const was = held
      held = undefined
      if (was !== undefined) closeSync(was.fd)
      const name = path.join(dir, `.vx-clock-${process.pid}`)
      const fd = openSync(name, 'w')
      held = { dir, fd, devs: [] }
      unlinkSync(name)
      // Read its times before its first stamp, or that stamp is coarse: the
      // tick of a write just before, so a lock renamed in a moment earlier
      // read as written after `vx watch` started (49 of 50 tight pairs).
      held.devs = [fstatSync(fd).dev, statSync(dir).dev]
    }
    writeSync(held.fd, BYTE, 0, 1, 0)
    return fstatSync(held.fd).mtimeMs
  } catch {
    return undefined
  }
}

/**
 * Measure the lag from a file written and removed in `dir` (the run's cache
 * dir: on the workspace's file system by default, and ignored by git and
 * `vx watch`), and apply it. Once a run, on the file `fsClockNow` then
 * writes too. A directory that cannot take the file measures no lag.
 */
export function measureFsClockLag(dir: string, workspaceDir?: string): void {
  let ms = 0
  try {
    mkdirSync(dir, { recursive: true })
  } catch {
    // unmeasured below: no lag, as before
  }
  const measure = (at: string): void => {
    const from = Date.now()
    const stamp = stampIn(at)
    sourceOffsetMs = 0
    if (stamp === undefined) return
    ms = Math.max(ms, behind(stamp))
    // Outside the moment it took, however long a busy machine made that.
    sourceOffsetMs = apart(stamp, stamp - Math.min(Math.max(stamp, from), Date.now()))
  }
  measure(dir)
  // A cache dir on another file system (`cache.dir`, `VX_CACHE_DIR`) says
  // nothing of the clock that stamps the sources: ask theirs too.
  if (workspaceDir !== undefined && otherDevice(dir, workspaceDir)) measure(workspaceDir)
  setFsClockLag(ms)
  steppedMs = 0
  stamps.clear()
  base = { wall: Date.now(), mono: performance.now() }
}

/**
 * How far behind this process's clock a stamp just made says its disk is. A
 * whole-second stamp hides up to its grain, so a difference within it says
 * nothing; past it the lag may be all of it, and less let a window end early.
 */
function behind(at: number): number {
  const ms = Date.now() - at
  return ms - stampGrainMs(at) > FS_CLOCK_TICK_MS ? ms : 0
}

/**
 * A moment of this process as the sources' disk dates a write made then: on a
 * network share a few seconds behind, a page saved during a run read as older than
 * the run. By the stamp taken beside the moment, else by how far the two clocks
 * were apart as the run began, which a clock corrected since makes wrong.
 */
export function onSourceDisk(ms: number): number {
  const at = stamps.get(ms)?.at
  return ms + (at === undefined ? sourceOffsetMs : apart(at, at - ms))
}

/** A stamp of the sources' disk, as this process's clock read that moment. */
export function offSourceDisk(stampMs: number): number {
  return stampMs - sourceOffsetMs
}

/** `offMs` between a stamp and this process's clock, where a tick and what the stamp hides leave any. */
const apart = (stamp: number, offMs: number): number =>
  Math.abs(offMs) > FS_CLOCK_TICK_MS + stampGrainMs(stamp) ? offMs : 0

function otherDevice(a: string, b: string): boolean {
  try {
    return statSync(a).dev !== statSync(b).dev
  } catch {
    return false
  }
}

/**
 * The machine's clock set back since the run measured its lag (NTP, a VM
 * resumed): a write since then is dated before moments the run took earlier.
 * Every racy window widens by the step, so the re-checks judge by bytes.
 */
export function noticeClockStep(): void {
  if (base === undefined) return
  const back = performance.now() - base.mono - (Date.now() - base.wall)
  if (back <= FS_CLOCK_TICK_MS) return
  setFsClockLag(lagMs + back)
  steppedMs += back
  base = { wall: Date.now(), mono: performance.now() }
}

/**
 * Where a reader that makes no cache dir takes its stamps: the cache dir
 * once a run made it, else the workspace's `.vx`. The stamp file is made and
 * unlinked at once, and in the committed `.vx` a `git add -A` that listed
 * it in between failed to stat it; the cache dir is git-ignored.
 */
export function clockDir(cacheDir: string, workspaceRoot: string): string {
  return existsSync(cacheDir) ? cacheDir : path.join(workspaceRoot, '.vx')
}

/**
 * Where the moments that date source edits are taken: `.vx`, on the
 * sources' own file system, when the cache dir is on another one, whose clock
 * may differ (a Docker Desktop mount, WSL2's `/mnt/c`).
 */
export function sourceClockDir(cacheDir: string, workspaceRoot: string): string {
  const own = path.join(workspaceRoot, '.vx')
  return otherDevice(cacheDir, own) ? own : cacheDir
}

/**
 * `sourceClockDir` for a run, asked before and after every task: the devices
 * of its folders are looked up once, when its cache dir is there.
 */
export function runClockDir(cacheDir: string | undefined, workspaceRoot: string): string {
  if (cacheDir === undefined) return path.join(workspaceRoot, '.vx')
  if (asked?.cacheDir === cacheDir && asked.workspaceRoot === workspaceRoot) return asked.dir
  const dir = sourceClockDir(cacheDir, workspaceRoot)
  if (existsSync(cacheDir)) asked = { cacheDir, workspaceRoot, dir }
  return dir
}

let asked: { cacheDir: string; workspaceRoot: string; dir: string } | undefined

/** The wall clock against one no process sets: taken beside a moment kept for later (`onClockNow`). */
export const clockOffset = (): number => Date.now() - performance.now()

/**
 * The kept moment `ms`, taken at `offset`, on the wall clock as it stands: a
 * clock set back since dates every write after it before the moment.
 */
export function onClockNow(ms: number, offset: number): number {
  const back = offset - clockOffset()
  return back > FS_CLOCK_TICK_MS ? ms - back : ms
}

/**
 * How far from a command's own time a stamp may lie and still be that
 * command's write. `racyWindowMs` errs wide, and a busy machine that read the
 * lag 200 ms high hid another process's write in it; the lag itself is in
 * `offSourceDisk` already.
 */
export function ownWriteWindowMs(stampMs: number): number {
  return FS_CLOCK_TICK_MS + stampGrainMs(stampMs) + steppedMs
}

/** The stat memo's twin of `OUTPUT_DIRS_RACY_MS`: a file changed within this window of the stat is not memoised. */
export const FILE_HASH_RACY_MS = 50

/**
 * The racy window for one timestamp. `windowMs` assumes a clock finer than
 * itself; a file system that keeps whole seconds (ext3, HFS+, FAT/exFAT,
 * some NFS mounts) stamps a write at 12:00:00.900 as 12:00:00, so a write
 * later in that second keeps the stamp, and a stat 120 ms after the first
 * write passed a 50 ms window: the memo served the first bytes' digest for
 * a same-size rewrite 120 ms on (reproduced on an ext2 mount). A stamp
 * with no sub-second part is read as such a second and widens the window by
 * it, as git judges racy entries at its index's own granularity. FAT32
 * keeps even seconds, so an even stamp widens by two: a hash 1.2 s after
 * one passed the single second and a rewrite later in the pair kept every
 * field. Pass the UNFLOORED stamp: a kernel's nanosecond stamp lands
 * on a whole second about once in 10^9, one set through a millisecond
 * `utimes` once in a thousand, and either is then trusted up to two seconds
 * later — never wrongly. And every window is widened by how far the file
 * system's clock runs behind this process's (`fsClockLag`, fs-clock.ts).
 */
export function racyWindowMs(stampMs: number, windowMs: number): number {
  return windowMs + stampGrainMs(stampMs) + fsClockLag()
}
