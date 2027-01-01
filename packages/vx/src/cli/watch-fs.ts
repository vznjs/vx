// `vx watch`'s file-system side: the OS watcher and the proof it delivers,
// the stat poller that stands in where it cannot, and the clock both are
// judged against. Nothing here knows about tasks, cycles or the cache.

import { isUtf8 } from 'node:buffer'
import fs from 'node:fs'
import path from 'node:path'
import { FS_CLOCK_TICK_MS } from '../memo/index.js'
import * as ui from '../ui/index.js'
import { limitSetting, networkedDir } from '../util/index.js'

/** Directories whose changes never trigger a re-run, wherever they appear. */
export const IGNORED_SEGMENTS = ['node_modules', '.git']

/**
 * True for a directory, as `/`-separated segments, the watchers skip: an
 * `IGNORED_SEGMENTS` name, or vx's machine-local `.vx/cache`. The
 * workspace config and the lock beside it in `.vx` are watched.
 */
export function isIgnoredDir(segments: readonly string[]): boolean {
  const last = segments.length - 1
  if (IGNORED_SEGMENTS.includes(segments[last]!)) return true
  // vx's cache, and where its restores stage (archive.ts).
  return (segments[last] === 'cache' || segments[last] === 'tmp') && segments[last - 1] === '.vx'
}

/**
 * The file `armWatcher` writes under a watched directory to prove the
 * watcher delivers. Intercepted by name before any other handling, so it
 * can never trigger a cycle, and removed before "watching" is printed.
 */
export const WATCH_PROBE = '.vx-watch-probe'

/**
 * The Linux knob behind a watch refusal. ENOSPC is a full inotify watch
 * table; EMFILE is the user's inotify instances, which other watchers (an
 * editor, dev servers) already hold, or the open-file limit: naming
 * max_user_watches for it sent the reader to raise a limit that was not met.
 */
function limitKnob(code: string): string {
  return code === 'EMFILE'
    ? 'sysctl fs.inotify.max_user_instances, or the open-file limit (ulimit -n)'
    : 'sysctl fs.inotify.max_user_watches'
}

/** How long a watcher gets to report its own probe before the loop goes on without proof. */
export const WATCH_PROBE_TIMEOUT_MS = 2_000

/** Anything the loop needs to shut down at exit. */
export interface WatchHandle {
  close(): void
}

export interface ArmedWatcher {
  watcher: WatchHandle
  /** Resolves `true` once the watcher reported the probe, `false` on timeout. */
  ready: Promise<boolean>
}

/** How often the fallback re-walks a watched tree. */
const POLL_INTERVAL_MS = 250
/** `watch.pollInterval`, as set. */
const pollIntervalMs = (): number => limitSetting('VX_WATCH_POLL_INTERVAL', POLL_INTERVAL_MS)

/**
 * A watcher built from `stat`, for when the OS one cannot deliver.
 *
 * `fs.watch` on macOS is FSEvents, which needs `mach-lookup` on
 * `com.apple.FSEvents`; inside a sandbox that does not grant it the call
 * SUCCEEDS and then never fires (measured: 0 events recursive, 0 non-recursive,
 * against 3 and 2 for the same writes outside — while `fs.watchFile` polling
 * delivered in both). A network filesystem or a container bind mount fails the
 * same way. Polling is slower and coarser, and it is the difference between `vx
 * watch` working there and silently doing nothing.
 */
export function pollWatcher(
  dir: string,
  recursive: boolean,
  onEvent: (filename: string) => void,
  intervalMs = pollIntervalMs(),
  /**
   * Directories not worth descending into, by their path relative to `dir`.
   * The watch loop passes its own event filter, so the poller skips exactly
   * what the filter would drop anyway — every declared output container, not
   * a hard-coded name. The default covers the unconditional segments alone.
   */
  skipDir: (rel: string) => boolean = (rel) => isIgnoredDir(rel.split('/')),
): WatchHandle {
  let previous = new Map<string, string>()
  let first = true
  const scan = (): void => {
    const now = Date.now()
    const current = new Map<string, string>()
    const walk = (abs: string, rel: string): void => {
      let entries: fs.Dirent[]
      try {
        entries = fs.readdirSync(abs, { withFileTypes: true })
      } catch {
        return // vanished or unreadable: its files simply stop appearing
      }
      let lossy: Map<string, string> | undefined
      for (const e of entries) {
        if (e.name === WATCH_PROBE) continue
        const childRel = rel === '' ? e.name : `${rel}/${e.name}`
        // A name not valid UTF-8 decodes to one no file has (U+FFFD for its
        // bad bytes), which no stat finds: sampled by its bytes instead,
        // under the decoded name the judgement takes as a change.
        if (e.name.includes('\uFFFD')) {
          lossy ??= byteNamed(abs)
          const stamp = lossy.get(e.name)
          if (stamp !== undefined) {
            current.set(childRel, stamp)
            continue
          }
        }
        if (e.isDirectory()) {
          if (recursive && skipDir(childRel)) continue
          // A directory is sampled for a name coming or going (a project's
          // parent hears the project made again, one moved in names its
          // files, whose times predate the arm), as the OS watcher reports
          // it: by its identity, not its times, which every write inside
          // moves.
          try {
            const st = fs.statSync(path.join(abs, e.name))
            current.set(childRel, `dir:${st.dev}:${st.ino}:${st.birthtimeMs}`)
          } catch {
            continue // raced with a delete; the next scan settles it
          }
          if (recursive) walk(path.join(abs, e.name), childRel)
          continue
        }
        // A link is an input as its target string (watch-judge.ts), so that
        // string is sampled, never the target's times: a retarget inside
        // one clock tick carries the same times.
        const link = e.isSymbolicLink()
        if (!e.isFile() && !link) continue
        try {
          // The later of the two clocks, as `modifiedBefore` reads them: a
          // replacement that carries the old file's mtime (`cp -p`, `rsync
          // -a`, `mv` of a file stamped the same) moved nothing under mtime
          // alone, and the poller never ran it where the native watcher did.
          // A rename or a write moves ctime, and no process can set it.
          const p = path.join(abs, e.name)
          if (link) current.set(childRel, `link:${fs.readlinkSync(p)}`)
          else {
            const st = fs.statSync(p)
            const at = Math.max(st.mtimeMs, st.ctimeMs)
            // Whole seconds are a coarse disk's: a second write in the same
            // one carries the same time, so it is told once more when past.
            const unsettled = at % 1000 === 0 && now - at < 2_000 ? ':?' : ''
            current.set(childRel, `${at}:${st.size}:${st.ino}${unsettled}`)
          }
        } catch {
          // raced with a delete; the next scan settles it
        }
      }
    }
    walk(dir, '')
    if (!first) {
      for (const [rel, stamp] of current) {
        if (previous.get(rel) !== stamp) onEvent(rel)
      }
      for (const rel of previous.keys()) {
        if (!current.has(rel)) onEvent(rel)
      }
    }
    previous = current
    first = false
  }
  scan()
  return pollRounds.join(scan, intervalMs)
}

/** Scanning's share of a core, at most: a round waits this many times its own length. */
const POLL_REST = 6
/** How long scans run before the event loop gets a turn (a key press, a task's exit). */
const POLL_SLICE_MS = 10

/**
 * Every poller's scans, one round after another. A timer each made 1,500
 * projects 1,500 timers that never caught up: idle, `vx watch` held a core
 * from 25,000 files on. The next round starts `intervalMs` after the last one
 * did, or later where that took long.
 */
class PollRounds {
  private readonly scans = new Map<symbol, { scan: () => void; intervalMs: number }>()
  private running = false
  private timer: ReturnType<typeof setTimeout> | undefined

  join(scan: () => void, intervalMs: number): WatchHandle {
    const id = Symbol()
    this.scans.set(id, { scan, intervalMs })
    if (!this.running && this.timer === undefined) this.wait(intervalMs)
    return {
      close: () => {
        this.scans.delete(id)
        if (this.scans.size > 0 || this.timer === undefined) return
        clearTimeout(this.timer)
        this.timer = undefined
      },
    }
  }

  // Deliberately NOT unref'd: once the native watcher is closed this timer
  // is the only thing keeping `vx watch` alive.
  private wait(ms: number): void {
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.round()
    }, ms)
  }

  private async round(): Promise<void> {
    this.running = true
    const start = performance.now()
    let spent = 0
    let slice = start
    let interval = Infinity
    for (const [id, { scan, intervalMs }] of [...this.scans]) {
      if (!this.scans.has(id)) continue
      interval = Math.min(interval, intervalMs)
      scan()
      const now = performance.now()
      if (now - slice < POLL_SLICE_MS) continue
      spent += now - slice
      await new Promise((resolve) => setImmediate(resolve))
      slice = performance.now()
    }
    spent += performance.now() - slice
    this.running = false
    if (this.scans.size === 0) return
    const wait = Math.max(interval - (performance.now() - start), spent * POLL_REST)
    this.wait(wait)
  }
}

const pollRounds = new PollRounds()

/**
 * The entries of `dir` whose names are not valid UTF-8, by the decoded name
 * (several may decode alike), each stamped by its identity and times.
 */
function byteNamed(dir: string): Map<string, string> {
  const out = new Map<string, string>()
  const base = Buffer.from(dir + '/')
  let names: Buffer[]
  try {
    names = fs.readdirSync(Buffer.from(dir), { encoding: 'buffer' })
  } catch {
    return out
  }
  for (const name of names) {
    if (isUtf8(name)) continue
    try {
      const st = fs.lstatSync(Buffer.concat([base, name]))
      const key = name.toString()
      out.set(key, `${out.get(key) ?? ''}${st.ino}:${Math.max(st.mtimeMs, st.ctimeMs)};`)
    } catch {
      // raced with a delete; the next scan settles it
    }
  }
  return out
}

/**
 * `fs.watch` plus proof of delivery. On macOS a recursive watcher is an
 * FSEvents stream that another thread schedules AFTER the call returns, and a
 * change landing in that gap is never delivered — MEASURED: a write made
 * immediately after `fs.watch` was lost 5 times in 30 under CPU load (0 in 30
 * idle, 0 in 30 after a 50 ms pause). The gap has no fixed width, so no pause
 * is the answer and no timeout on the waiting side ever was (the e2e flake this
 * closes had one of 45 s). A probe file written under the watcher and waited
 * for is: once ITS event arrives, the stream is live for everything after it.
 *
 * `onEvent` never sees the probe (create or unlink), and the probe is
 * removed before `ready` resolves.
 */
export function armWatcher(
  dir: string,
  recursive: boolean,
  onEvent: (filename: string) => void,
  timeoutMs = WATCH_PROBE_TIMEOUT_MS,
  /** The poller's `skipDir`, asked on Linux of a directory under `node_modules` only. */
  skipDir: (rel: string) => boolean = (rel) => isIgnoredDir(rel.split('/')),
  /** Linux recursive only: the OS watch limit refused a directory made after the arm. */
  onLimit?: (code: string) => void,
  /** Linux recursive only: folders git ignores whole that no input reaches. */
  gitSkips?: (rel: string) => boolean,
  /** False writes no probe: a folder outside the workspace is not vx's to write in. */
  prove = true,
): ArmedWatcher {
  let markReady: (ok: boolean) => void = () => {}
  let arrived = false
  const seen = new Promise<boolean>((resolve) => {
    markReady = resolve
  })
  const listener = (filename: string | null): void => {
    if (filename == null || typeof filename !== 'string') return
    // An event naming the watched directory itself (macOS reports the
    // directory a write landed in as its own item) carries nothing a key
    // can see; the write's own event names the file.
    if (filename === '' || filename === '.') return
    if (filename === WATCH_PROBE) {
      arrived = true
      markReady(true)
      return
    }
    // Another arm's probe, seen by this recursive watcher under a nested
    // directory (a nested project's, a member base inside a project): no key
    // sees it, and passing it on ran a cycle, and restarted a dev server, with
    // no edit made. Only the watcher's own probe proves this stream live.
    if (path.basename(filename) === WATCH_PROBE) return
    onEvent(filename)
  }
  const watcher: WatchHandle =
    recursive && process.platform === 'linux'
      ? treeWatcher(dir, listener, skipDir, onLimit, gitSkips)
      : process.platform === 'linux'
        ? watchFolder(dir, listener).handle
        : fs.watch(dir, { recursive, persistent: true }, (_event, filename) => listener(filename))
  if (!prove) return { watcher, ready: Promise.resolve(true) }
  const probe = path.join(dir, WATCH_PROBE)
  const ready = (async (): Promise<boolean> => {
    // The probe is subject to the very race it detects: a write that lands in
    // the gap is lost like any other (1 in 20 under a full gate's load,
    // measured, with every delivered event under 60 ms). So it is re-written on
    // a short backoff until its event arrives — the first write after the
    // stream goes live is the one that proves it.
    const deadline = performance.now() + timeoutMs
    let ok = false
    let step = 50
    while (!ok) {
      try {
        fs.writeFileSync(probe, String(Date.now()))
      } catch {
        break // an unwritable dir gets no proof; the watcher is kept
      }
      const remaining = deadline - performance.now()
      if (remaining <= 0) {
        // The write itself can outlast the budget (a loaded macOS runner: 261
        // ms against 100), and the loop has not yielded yet: let an event
        // already queued in before giving up on it.
        await new Promise((resolve) => setTimeout(resolve, 0))
        ok = arrived
        break
      }
      const pause = new Promise<boolean>((resolve) => {
        setTimeout(() => resolve(false), Math.min(step, remaining)).unref()
      })
      ok = await Promise.race([seen, pause])
      step = Math.min(step * 2, 400)
    }
    try {
      fs.unlinkSync(probe)
    } catch {
      // already gone
    }
    return ok
  })()
  return { watcher, ready }
}

/** How long after a name went it is looked at again (`lookAgain`). */
export const LOOK_AGAIN_MS = 50

/**
 * A recursive watch on Linux, built from one non-recursive watch per
 * directory, that never enters `IGNORED_SEGMENTS`. Bun's recursive form is
 * the same inotify watch per directory and descended into all of them:
 * this repo's root arm held 4,657 watches where 438 directories can
 * matter, 40–55 ms of the arm, and a monorepo's `node_modules` met the OS
 * watch limit (8,192 on many distros) and fell back to polling — for
 * events the loop drops by name. A directory that appears is watched, and
 * what it already holds is reported (it may have landed before its watch);
 * one that goes, or moves, is dropped with everything under it, since an
 * inotify watch follows the inode and would report the old name. The
 * arming walk throws at the watch limit, so the pool's fallback still
 * applies; a subdirectory that vanished mid-walk is simply not watched.
 * A `node_modules` is entered where `skipDir` keeps it: an input names a
 * path there, or git tracks a file there (watch-filter.ts).
 */
interface FolderWatch {
  id: string
  watcher: fs.FSWatcher
  readonly arms: Set<{ onEvent: (name: string | null) => void; onLost: () => void }>
}
const folderWatches = new Map<string, FolderWatch>()
const folderId = (st: fs.Stats): string => `${st.dev}:${st.ino}:${st.birthtimeMs}`

/**
 * One Linux `fs.watch` a path, shared by every arm on it. Bun keys its watches
 * by path: while one is open on a folder since replaced, a second on that path
 * succeeds and never fires (1.4.5). So the arm that finds the folder replaced
 * opens it again for all of them. `id` is the folder the watch holds.
 */
function watchFolder(
  dir: string,
  onEvent: (name: string | null) => void,
  onLost: () => void = () => {},
): { id: string; handle: WatchHandle } {
  // Before the watch: a folder replaced between the two is found replaced later.
  const id = folderId(fs.statSync(dir))
  const old = folderWatches.get(dir)
  let at = old
  if (at === undefined || at.id !== id) {
    old?.watcher.close()
    folderWatches.delete(dir)
    const arms: FolderWatch['arms'] = old?.arms ?? new Set()
    try {
      const watcher = fs.watch(dir, { persistent: true }, (_event, name) => {
        for (const arm of [...arms]) arm.onEvent(name)
      })
      watcher.on('error', () => {
        for (const arm of [...arms]) arm.onLost()
      })
      at = { id, watcher, arms }
    } catch (err) {
      for (const arm of [...arms]) arm.onLost()
      throw err
    }
    folderWatches.set(dir, at)
  }
  const { arms } = at
  const arm = { onEvent, onLost }
  arms.add(arm)
  return {
    id,
    handle: {
      close(): void {
        if (!arms.delete(arm) || arms.size > 0) return
        const now = folderWatches.get(dir)
        if (now?.arms !== arms) return
        now.watcher.close()
        folderWatches.delete(dir)
      },
    },
  }
}

/** Tells every file of `root` in a folder not in `had`, or moved since `t` (epoch ms). */
function tellNew(
  root: string,
  had: ReadonlySet<string>,
  t: number,
  listener: (filename: string) => void,
  skips: (rel: string) => boolean,
): void {
  const walk = (rel: string): void => {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const child = rel === '' ? e.name : `${rel}/${e.name}`
      if (e.isDirectory()) {
        if (!skips(child)) walk(child)
      } else if (!had.has(rel) || !modifiedBefore(path.join(root, child), t)) listener(child)
    }
  }
  walk('')
}

function treeWatcher(
  root: string,
  listener: (filename: string) => void,
  skipDir: (rel: string) => boolean,
  onLimit?: (code: string) => void,
  gitSkips: (rel: string) => boolean = () => false,
): WatchHandle {
  const skips = (rel: string): boolean => {
    const segments = rel.split('/')
    if (isIgnoredDir(segments) && segments.at(-1) !== 'node_modules') return true
    if (gitSkips(rel)) return true
    return segments.includes('node_modules') && skipDir(rel)
  }
  const watchers = new Map<string, WatchHandle>()
  // Which directory each watch holds: inotify follows the inode, so a name
  // removed and made again before its event is handled stats as a
  // directory still, and the watch on the deleted one heard nothing more.
  // The birth time too: a freed inode number goes to the next directory.
  const held = new Map<string, string>()
  const holds = (rel: string, abs: string): boolean => {
    try {
      return held.get(rel) === folderId(fs.statSync(abs))
    } catch {
      return false
    }
  }
  // A write's time runs up to a tick behind the clock.
  const armedAt = Date.now() - FS_CLOCK_TICK_MS
  let closed = false
  let armed = false
  let warned = false
  /** The watched directories directly under each one (`.` is the root). */
  const below = new Map<string, Set<string>>()
  const drop = (rel: string): void => {
    // A directory is watched before anything under it, so a path with no
    // watch of its own has none below: a deleted file costs one lookup,
    // not a walk of every watch (an `rm -rf` of 10,000 files).
    if (!watchers.has(rel)) return
    below.get(path.posix.dirname(rel))?.delete(rel)
    const stack = [rel]
    while (stack.length > 0) {
      const key = stack.pop()!
      watchers.get(key)?.close()
      watchers.delete(key)
      held.delete(key)
      const kids = below.get(key)
      if (kids === undefined) continue
      stack.push(...kids)
      below.delete(key)
    }
  }
  // Bun drops an event that repeats the last one for its name inside the
  // same moment, so a name removed and made again just after its removal
  // was handled sends no second event (20 of 20, Bun 1.4.4): `git stash
  // -u` then `pop`, or a rebase over the commit that adds a directory,
  // left it unwatched until watch was restarted. A gone name is looked at
  // once more, past that moment.
  const again = new Set<string>()
  const lookAgain = (rel: string, name: string): void => {
    const child = rel === '' ? name : `${rel}/${name}`
    if (again.has(child)) return
    again.add(child)
    setTimeout(() => {
      again.delete(child)
      if (closed || watchers.has(child) || !watchers.has(rel)) return
      let st: fs.Stats
      try {
        st = fs.lstatSync(path.join(root, child))
      } catch {
        return
      }
      listener(child)
      if (st.isDirectory()) watchDir(child, true)
    }, LOOK_AGAIN_MS).unref()
  }
  const watchDir = (rel: string, report: boolean): void => {
    if (closed || watchers.has(rel)) return
    const abs = rel === '' ? root : path.join(root, rel)
    try {
      const onEvent = (name: string | null): void => {
        if (name == null || typeof name !== 'string' || name === '' || name === '.') return
        // A watched directory's removal comes from its own watch under its
        // own name: `dist` gone read as `dist/dist`, a path that never was.
        // The parent's watch reports the directory.
        if (rel !== '' && name === path.basename(rel) && !holds(rel, abs)) {
          drop(rel)
          return
        }
        const child = rel === '' ? name : `${rel}/${name}`
        listener(child)
        if (skips(child)) return
        let st: fs.Stats
        try {
          // A link's folder is the link's own arm: a second watch on it here kept Bun
          // on the old folder once it was replaced.
          st = fs.lstatSync(path.join(abs, name))
        } catch {
          drop(child)
          lookAgain(rel, name)
          return
        }
        if (!st.isDirectory()) return drop(child)
        if (watchers.has(child)) {
          if (held.get(child) === folderId(st)) return
          drop(child)
        }
        watchDir(child, true)
      }
      const { id, handle } = watchFolder(abs, onEvent, () => drop(rel))
      watchers.set(rel, handle)
      held.set(rel, id)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      const limit = code === 'ENOSPC' || code === 'EMFILE'
      // The walk that arms is all or nothing at the watch limit, as the
      // recursive form was, so the pool's fallback polls instead of a
      // tree half watched without a word.
      if (rel === '' || (limit && !armed)) throw err
      if (limit && !warned) {
        warned = true
        // The pool swaps the tree for its poller: a directory unwatched
        // missed every edit in it until a restart.
        if (onLimit !== undefined) {
          // The poller's first look is only its baseline. Untold, a file in the
          // folders made since, or one whose event the closed watches still
          // held, read as one that never was when it was deleted later.
          const had = new Set(watchers.keys())
          onLimit(code!)
          tellNew(root, had, armedAt, listener, skips)
          return
        }
        ui.say(
          'warn',
          `vx watch: ${abs}: the OS watch limit is reached (${code}); directories made from here on are not watched — raise it (Linux: ${limitKnob(code!)})\n`,
        )
      }
      return
    }
    if (rel !== '') {
      const up = path.posix.dirname(rel)
      const kids = below.get(up)
      if (kids === undefined) below.set(up, new Set([rel]))
      else kids.add(rel)
    }
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const child = rel === '' ? e.name : `${rel}/${e.name}`
      if (e.isDirectory()) {
        if (!skips(child)) watchDir(child, report)
      } else if (report) listener(child)
    }
  }
  try {
    watchDir('', false)
  } catch (err) {
    for (const w of watchers.values()) w.close()
    throw err
  }
  armed = true
  return {
    close(): void {
      closed = true
      for (const w of watchers.values()) w.close()
      watchers.clear()
      held.clear()
    },
  }
}

/** True when `abs` was last modified before `t` (epoch ms); false when it cannot be read. */
export function modifiedBefore(abs: string, t: number): boolean {
  try {
    // The later of the two clocks: `mv`, `cp -p`, `rsync -a` and `tar x` carry
    // a file's OLD mtime onto the new one, and judged by mtime alone such an
    // edit was "before the arm" and never ran. No process can set a ctime, and
    // a rename or a write moves it. The link's own times, not its target's: a
    // link made after the arm to an old file is a new input, and followed it
    // read as the target's.
    const st = fs.lstatSync(abs)
    return Math.max(st.mtimeMs, st.ctimeMs) < t
  } catch {
    return false
  }
}

/**
 * `dir`'s real path; one not there is placed under its nearest ancestor that
 * is. macOS's one stream hears a missing project there when it comes back:
 * judged by its absence, one made before its own arm got a watch of its own,
 * and each watch opened rebuilds the stream, losing what lands meanwhile.
 */
export function realDir(
  dir: string,
  realpath: (p: string) => string = fs.realpathSync,
): string | undefined {
  const rest: string[] = []
  for (let at = dir; ;) {
    try {
      return path.join(realpath(at), ...rest)
    } catch {
      const up = path.dirname(at)
      if (up === at) return undefined
      rest.unshift(path.basename(at))
      at = up
    }
  }
}

/** A handle that watches nothing: a slot a drop emptied, an arm not made. */
export const CLOSED: WatchHandle = { close() {} }

/**
 * Every watcher `vx watch` arms. Each OS watcher proves delivery or is
 * swapped for the poller in its slot; an OS watch limit (ENOSPC, EMFILE)
 * goes straight to the poller; `watch.poll` (`--poll`, `VX_WATCH_POLL`)
 * polls from the start.
 * `skip` is what the poller leaves unsampled, asked on each walk.
 */
export class WatcherPool {
  private readonly watchers: WatchHandle[] = []
  private readonly proofs: Promise<void>[] = []
  // The stop closes the pool while a cycle may still be re-arming: an arm
  // after it, or a proof that fails because it closed the watcher, would
  // leave a live watcher or poller nothing ever closes.
  private closed = false
  private limitSaid = false

  // `forcePoll` skips the OS watcher entirely. Where it is known not to
  // work — a sandbox with no `machLookup` for `com.apple.FSEvents`, a
  // network mount, a container bind — the attempt costs a denied syscall
  // and a two-second wait before the fallback takes over anyway.
  constructor(
    private readonly skip: (dir: string, rel: string) => boolean,
    private readonly forcePoll = false,
    /** A folder git ignores whole that no input reaches: no arm enters it. */
    private readonly gitSkips: (dir: string, rel: string) => boolean = () => false,
  ) {
    if (forcePoll) ui.say('info', `vx watch: polling every ${pollIntervalMs()} ms (watch.poll)\n`)
  }

  /**
   * Once a watch: every folder armed after the first meets the same limit,
   * and a line each was six for one project, a screenful for a workspace.
   */
  private sayLimit(dir: string, code: string): void {
    if (this.limitSaid) return
    this.limitSaid = true
    ui.say(
      'warn',
      `vx watch: ${dir}: the OS watch limit is reached (${code}); polling every ${pollIntervalMs()} ms instead — raise it (Linux: ${limitKnob(code)}) to watch natively\n`,
    )
  }

  private poll(dir: string, recursive: boolean, onEvent: (filename: string) => void): WatchHandle {
    return pollWatcher(
      dir,
      recursive,
      onEvent,
      pollIntervalMs(),
      (rel) => this.gitSkips(dir, rel) || this.skip(dir, rel),
    )
  }

  // By slot, not by handle: an OS watcher that never proves delivery is
  // swapped for a poller in place, and a drop must close what is there.
  arm(
    dir: string,
    recursive: boolean,
    onEvent: (filename: string) => void,
    prove = true,
  ): WatchHandle {
    if (this.closed) return CLOSED
    const watchers = this.watchers
    const at = watchers.length
    const handle: WatchHandle = {
      close: () => {
        watchers[at]?.close()
        watchers[at] = CLOSED
      },
    }
    // Unproved, a file system that reports nothing would leave the loop deaf.
    if (this.forcePoll || (!prove && networkedDir(dir))) {
      watchers.push(this.poll(dir, recursive, onEvent))
      return handle
    }
    let armed: ArmedWatcher | undefined
    // The watch limit met by a directory made after the arm: the slot polls.
    const atLimit = (code: string): void => {
      if (this.closed || armed === undefined || watchers[at] !== armed.watcher) return
      armed.watcher.close()
      watchers[at] = this.poll(dir, recursive, onEvent)
      this.sayLimit(dir, code)
    }
    try {
      armed = armWatcher(
        dir,
        recursive,
        onEvent,
        WATCH_PROBE_TIMEOUT_MS,
        (rel) => this.skip(dir, rel),
        atLimit,
        (rel) => this.gitSkips(dir, rel),
        prove,
      )
    } catch (err) {
      // The OS's watch limit, not the directory: the loop said "watching"
      // and never fired. The poller needs no watch slot.
      const code = (err as NodeJS.ErrnoException).code
      if (code !== 'ENOSPC' && code !== 'EMFILE') throw err
      watchers.push(this.poll(dir, recursive, onEvent))
      this.sayLimit(dir, code)
      return handle
    }
    watchers.push(armed.watcher)
    this.proofs.push(
      armed.ready.then((ok) => {
        if (ok) return
        armed.watcher.close()
        // Dropped by a rearm or the stop before its proof settled: nothing to swap in.
        if (this.closed || watchers[at] !== armed.watcher) return
        // The watcher never proved delivery, so it is not one: an FSEvents
        // stream the OS refused, a filesystem that reports nothing. Swap in
        // the poller rather than run a loop that silently never fires.
        watchers[at] = this.poll(dir, recursive, onEvent)
        ui.say(
          'warn',
          `vx watch: ${dir}: no OS watch events within ${WATCH_PROBE_TIMEOUT_MS} ms; polling every ${pollIntervalMs()} ms instead\n`,
        )
      }),
    )
    return handle
  }

  /** The watchers open now, each an OS watch or the poller in its slot. */
  get open(): number {
    return this.watchers.filter((w) => w !== CLOSED).length
  }

  /** Settles once every arm so far has proved delivery or fallen back. */
  async proved(): Promise<void> {
    await Promise.all(this.proofs)
  }

  closeAll(): void {
    this.closed = true
    for (const w of this.watchers) {
      try {
        w.close()
      } catch {
        // ignore
      }
    }
  }
}
