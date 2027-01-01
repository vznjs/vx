// Signal a task and everything it forked. Each task child is spawned `detached`
// (its own session and group), so the group is the task's tree: the shell, what
// it backgrounded, a runner's workers. Signalling the child alone orphaned `x`
// in `sh -c "x & y"`. A group signal also reaches members whose parent died
// first. A daemon that calls setsid itself leaves the group, so each spawn also
// carries a token in its environment (`VX_RUN_TREE`), which every descendant
// inherits: a stop finds the ones outside the group by it (`escapees`). A
// sandbox's pid namespace takes them too.

import { closeSync, readdirSync, readFileSync, writeSync } from 'node:fs'
import { helperEnv, procfsIsOwn, taskShell } from '../util/index.js'

export type Child = ReturnType<typeof Bun.spawn>

/**
 * The variable naming a spawn's tree. Set by vx on every task's process; what
 * the task starts inherits it, and a stop signals each process carrying it
 * that left the task's group.
 */
export const VX_RUN_TREE_ENV = 'VX_RUN_TREE'

// Random per process: a pid is unique only in its namespace, and a nested vx
// in a sandbox can hold the outer one's pid and count from 1 too.
const treeNonce = Math.random().toString(36).slice(2, 10)
let treeSeq = 0
const trees = new WeakMap<Child, string>()

/**
 * Whether the vx that started the task this process runs under is gone: a
 * terminal or an editor a task opened outlives the run, and every `vx run` in
 * it was refused. False inside a sandbox's own process space, which ends with
 * its task.
 */
export function outerRunEnded(): boolean {
  const pid = Number(process.env[VX_RUN_TREE_ENV]?.split('.')[0])
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return false
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

/** A fresh tree token, shared by no two spawns of any vx. */
export function treeToken(): string {
  return `${process.pid}.${treeNonce}.${++treeSeq}`
}

/**
 * `child` was spawned with `token` in its environment. Not for a Linux
 * sandboxed child: its pid namespace takes what it starts, and its runtime's
 * own shells sit outside the command's group.
 */
export function markTree(child: Child, token: string): void {
  trees.set(child, token)
}

/** What a stop has signalled outside each child's group, polled until gone. */
const escaped = new WeakMap<Child, Set<number>>()

interface Tracked {
  pid: number
  pgid: number
}

/**
 * Each token's processes, from one scan for every stop in a turn: a Ctrl-C
 * stops each child in one loop, and a scan apiece was a `ps` apiece on macOS.
 */
let scanned: Map<string, Tracked[]> | undefined

function scan(): Map<string, Tracked[]> {
  if (scanned !== undefined) return scanned
  const found = new Map<string, Tracked[]>()
  const add = (token: string, t: Tracked): void => {
    const list = found.get(token)
    if (list === undefined) found.set(token, [t])
    else list.push(t)
  }
  if (procfsIsOwn()) procScan(add)
  else if (process.platform === 'darwin') psScan(add)
  scanned = found
  setImmediate(() => {
    scanned = undefined
  })
  return found
}

const TREE_NEEDLE = Buffer.from(`${VX_RUN_TREE_ENV}=`)

function procScan(add: (token: string, t: Tracked) => void): void {
  let entries: string[]
  try {
    entries = readdirSync('/proc')
  } catch {
    return
  }
  for (const entry of entries) {
    const first = entry.charCodeAt(0)
    if (first < 48 || first > 57) continue
    const pid = Number(entry)
    if (pid === process.pid) continue
    let environ: Buffer
    let stat: string
    try {
      // Another user's is EACCES: not this task's.
      environ = readFileSync(`/proc/${entry}/environ`)
      let at = environ.indexOf(TREE_NEEDLE)
      while (at > 0 && environ[at - 1] !== 0) at = environ.indexOf(TREE_NEEDLE, at + 1)
      if (at < 0) continue
      const start = at + TREE_NEEDLE.length
      const end = environ.indexOf(0, start)
      const token = environ.toString('utf8', start, end < 0 ? environ.length : end)
      stat = readFileSync(`/proc/${entry}/stat`, 'utf8')
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ', 3)
      if (fields[0] === 'Z' || fields[0] === 'X') continue
      add(token, { pid, pgid: Number(fields[2]) })
    } catch {
      continue
    }
  }
}

function psScan(add: (token: string, t: Tracked) => void): void {
  let text: string
  try {
    const out = Bun.spawnSync(['ps', '-E', '-ww', '-x', '-o', 'pid=,pgid=,stat=,command='], {
      env: helperEnv(),
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    if (out.exitCode !== 0) return
    text = out.stdout.toString()
  } catch {
    return
  }
  // The environment follows the command, space-separated.
  const mark = new RegExp(` ${VX_RUN_TREE_ENV}=(\\S+)`)
  for (const line of text.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s(.*)$/.exec(line)
    if (m === null) continue
    const pid = Number(m[1])
    if (pid === process.pid || m[3]!.startsWith('Z')) continue
    const token = mark.exec(m[4]!)
    if (token !== null) add(token[1]!, { pid, pgid: Number(m[2]) })
  }
}

/**
 * Signal the processes carrying `child`'s token outside its group (a daemon
 * that called setsid, or double-forked into a group of its own), and remember
 * them for `untilGroupsGone`. Elsewhere than Linux's own /proc and macOS, none
 * are found.
 */
function signalEscapees(child: Child, signal: 'SIGINT' | 'SIGTERM' | 'SIGKILL'): void {
  const token = trees.get(child)
  if (token === undefined) return
  const tracked = scan().get(token)
  if (tracked === undefined) return
  let seen = escaped.get(child)
  for (const { pid, pgid } of tracked) {
    // The group signal reaches these.
    if (pgid === child.pid) continue
    if (seen === undefined) escaped.set(child, (seen = new Set()))
    seen.add(pid)
    try {
      process.kill(pid, signal)
    } catch {
      // gone already
    }
  }
}

/** Is a process a stop signalled outside `child`'s group still running? */
function escapeesAlive(child: Child): boolean {
  const seen = escaped.get(child)
  if (seen === undefined) return false
  for (const pid of seen) if (!pidAlive(pid)) seen.delete(pid)
  return seen.size > 0
}

/** An escapee is this user's: a pid another user's process took since is not it. */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
  } catch {
    return false
  }
  if (!procfsIsOwn()) return true
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const state = stat[stat.lastIndexOf(')') + 2]
    return state !== 'Z' && state !== 'X'
  } catch {
    return false
  }
}

/**
 * A child whose polite signals go down a pipe, not to its group: a Linux
 * sandboxed task. Its group is bwrap's, whose monitor dies of SIGTERM and
 * SIGKILLs the namespace, so the command's cleanup never ran; a shell inside
 * reads the signal's name and signals the command's group. SIGKILL still goes
 * to the group.
 */
const channels = new Map<Child, number>()

/** Route `child`'s SIGINT and SIGTERM through `fd`, an end vx owns. */
export function signalThrough(child: Child, fd: number): void {
  channels.set(child, fd)
}

/**
 * Close `child`'s channel once it exited; entry before descriptor, so no later
 * kill writes to a reused number.
 */
export function closeSignalChannel(child: Child): void {
  const fd = channels.get(child)
  if (fd === undefined) return
  channels.delete(child)
  try {
    closeSync(fd)
  } catch {
    // already closed
  }
}

/**
 * The groups vx must take down if it dies without running a line (`kill -9`,
 * the OOM killer): one `sh` per vx process, its own group, reading a pipe only
 * vx can write. `+<pgid>` and `-<pgid>` keep its list; when vx dies the pipe
 * hits EOF and every listed group is SIGKILLed, as bwrap's `--die-with-parent`
 * does for a sandboxed task. A group signal reaches what the task forked, which
 * `PR_SET_PDEATHSIG` never did (kill-tree.md). Started just before the first
 * spawn, so a warm run never starts it. `undefined` until then, `null` once it
 * failed: best-effort, never a failed task.
 */
let guardFd: number | null | undefined

// Three lists: groups (`+`/`-`), single pids (`=`/`_`), paths to remove
// (`@`/`!`), killed and removed in that order at EOF. A group is listed once
// however often its line arrives: bash as macOS's sh resends a buffered failed
// printf.
const GUARD_SCRIPT = [
  "g=' ' k=' ' f=' '",
  'while IFS= read -r l; do',
  '  p=${l#?}',
  '  case $l in',
  '    +*) case $g in *" $p "*) ;; *) g="$g$p " ;; esac ;;',
  '    -*) case $g in *" $p "*) g="${g%% $p *} ${g#* $p }" ;; esac ;;',
  '    =*) k="$k$p " ;;',
  '    _*) case $k in *" $p "*) k="${k%% $p *} ${k#* $p }" ;; esac ;;',
  '    @*) f="$f$p " ;;',
  '    !*) case $f in *" $p "*) f="${f%%" $p "*} ${f#*" $p "}" ;; esac ;;',
  '  esac',
  'done <&3',
  'for p in $g; do kill -s KILL -- "-$p"; done 2>/dev/null',
  'for p in $k; do kill -s KILL "$p"; done 2>/dev/null',
  'set -f; for p in $f; do rm -rf -- "$p"; done 2>/dev/null',
].join('\n')

/** The guard's process, so a guard vx stops writing to is stopped too. */
let guardProc: Child | undefined

/**
 * How long a write waits on a lagging guard: Bun opens the pipe nonblocking and
 * the kernel queues ~280 writes, so a burst makes a write EAGAIN while the
 * guard lives.
 */
const GUARD_STALL_MS = 1_000

/** Bytes per write to the guard: under a socket's buffer on every platform. */
const GUARD_PIECE = 1024

function startGuard(): void {
  if (guardFd !== undefined) return
  guardFd = null
  try {
    // Named by `$0`: busybox picks its tool by argv[0], and as `vx-group-guard`
    // it found none, so on Alpine nothing took the tasks of a killed vx down.
    const guard = Bun.spawn([taskShell(), '-c', GUARD_SCRIPT, 'vx-group-guard'], {
      argv0: 'sh',
      env: helperEnv(),
      stdio: ['ignore', 'ignore', 'ignore', 'pipe'],
      // Out of vx's group, so a Ctrl-C at the terminal leaves it to the
      // pipe; vx's own teardown owns that path.
      detached: true,
    })
    guard.unref()
    const fd = guard.stdio[3] as number
    guardFd = fd
    guardProc = guard
    // A clean exit strikes what it released: the EOF kills what is listed.
    process.once('exit', flushGuard)
    // A dead guard is handed to no later spawn: its pipe is broken, and bash's
    // buffered printf flushed the failed `+<pgid>` into the task's stdout and
    // its replay.
    void guard.exited.then(() => {
      if (guardFd === fd) stopGuard()
    })
  } catch {
    // The limit as it was: nothing takes the groups down.
  }
}

/**
 * Stop guarding for the rest of the process, and stop the guard: one left alive
 * would SIGKILL every group whose release it missed at vx's clean exit.
 */
function stopGuard(): void {
  const fd = guardFd
  guardFd = null
  pending = ''
  guardProc?.kill('SIGKILL')
  if (typeof fd !== 'number') return
  try {
    closeSync(fd)
  } catch {
    // already closed
  }
}

function guardWrite(line: string): void {
  if (typeof guardFd !== 'number') return
  let deadline = performance.now() + GUARD_STALL_MS
  // A turn's batch can exceed the queue: it goes in pieces as the guard drains,
  // and only a guard taking nothing for a whole stall is gone. One deadline per
  // batch was outlasted by 2,000 strikes on macOS.
  let bytes = Buffer.from(line)
  for (;;) {
    try {
      const n = writeSync(guardFd, bytes, 0, Math.min(bytes.length, GUARD_PIECE))
      if (n === bytes.length) return
      bytes = bytes.subarray(n)
      deadline = performance.now() + GUARD_STALL_MS
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EAGAIN' || performance.now() >= deadline) break
      Bun.sleepSync(1)
    }
  }
  stopGuard()
}

/**
 * Lines waiting for this turn's single write: one write each woke the guard's
 * shell per line (500 cold tasks: 38 ms of vx's thread, 140 ms of guard CPU).
 * If vx dies in the turn a task ended, what it left dies too.
 */
let pending = ''
let pendingTimer: ReturnType<typeof setImmediate> | undefined
/** The groups `pending` lists. */
const unlisted = new Set<number>()

/**
 * How long an empty group's strike waits for a listing to go with: its number
 * comes back only once pids went round, and each write wakes the guard (8,800 on 8,000
 * tasks, 3 % of the run's main thread).
 */
const STRIKE_WAIT_MS = 50
let strikeTimer: ReturnType<typeof setTimeout> | undefined

/** Write the lines queued so far now. */
function flushGuard(): void {
  if (pendingTimer !== undefined) clearImmediate(pendingTimer)
  if (strikeTimer !== undefined) clearTimeout(strikeTimer)
  pendingTimer = strikeTimer = undefined
  unlisted.clear()
  const lines = pending
  pending = ''
  if (lines !== '') guardWrite(lines)
}

/**
 * The groups `vx-measure` forked and kills itself once vx's socket to it ends: how to
 * tell it vx is done with one, and whether the guard lists it too.
 */
const helped = new Map<number, { free: () => void; listed: boolean }>()

/** `vx-measure` forked `pid`, whose group it ends should vx die; `free`: vx is done with it. */
export function guardedByHelper(pid: number, free: () => void): void {
  // One the guard may have been told of by its own first line, until `listGroup` says not.
  helped.set(pid, { free, listed: true })
}

/**
 * List `pid`'s group from vx's side, for a child running nothing until vx hands
 * it work (a spare shell): the line goes with the turn's others, flushed before
 * the hand-over. A spare whose vx died reads its script pipe's end and exits.
 * Starts the guard, unless `vx-measure` holds the group: a write to the guard per
 * task was 7 % of vx's thread over 600 uncached commands.
 */
export function listGroup(pid: number): void {
  const help = helped.get(pid)
  if (help !== undefined) {
    help.listed = false
    return
  }
  startGuard()
  if (typeof guardFd !== 'number' || !(pid > 0)) return
  pending += `+${pid}\n`
  unlisted.add(pid)
  pendingTimer ??= setImmediate(flushGuard)
}

/** `pid`'s group is on the guard's list from here: before the child is handed its work. */
export function groupListed(pid: number): void {
  if (unlisted.has(pid)) flushGuard()
}

/**
 * Spawn a task child whose group the guard kills if vx dies. The child lists
 * its own group before running anything: listed by vx after the spawn, a `kill
 * -9` in between left it alive (4 of 40 runs under load). `spawn` gets the
 * guard's pipe to hand the child at descriptor `n`, and runs `guardLine(n)`
 * first; the child holds the pipe until written, so the guard cannot hit EOF
 * before the line. `undefined` when the guard could not start.
 */
export function spawnGuarded<C = Child>(spawn: (guard: number | undefined) => C): C {
  startGuard()
  // The turn's lines go first, as they did one write each: a child's own
  // listing behind them, not raced by a batch vx writes once it runs.
  flushGuard()
  if (typeof guardFd !== 'number') return spawn(undefined)
  handingTo = guardProc?.pid
  try {
    return spawn(guardFd)
  } finally {
    handingTo = undefined
  }
}

/**
 * The guard whose pipe `spawnGuarded` is handing over now. Only that
 * hand-over's line retries: its pipe breaks only once that guard exits, so
 * `kill -0` ends the wait.
 */
let handingTo: number | undefined

/**
 * The shell line listing `$$`'s group on the guard's pipe at `fd`, then closing
 * it so the task never holds the guard open. `$$` leads its group (every
 * guarded spawn is `detached`); a non-shell program is `exec`'d after. A dead
 * guard's write is ignored, not a task-killing SIGPIPE. A full queue fails with
 * EAGAIN, so the write retries while the guard lives; the shell cannot tell
 * EAGAIN from EPIPE, so the guard's pid ends the wait and vx SIGKILLs a guard
 * it gives up on.
 */
export function guardLine(fd: number): string {
  const add = `printf '+%s\\n' $$ >&${fd} 2>/dev/null`
  // `kill -0` counts a zombie, and an unreaped guard kept the shell spinning.
  // Where /proc is ours its state says dead; `##*) ` cuts at the last ')', as
  // comm may hold one.
  const alive = procfsIsOwn()
    ? `{ read -r vx_g </proc/${handingTo}/stat; } 2>/dev/null && case "\${vx_g##*) }" in [ZX]*) false ;; esac`
    : `kill -0 ${handingTo} 2>/dev/null`
  const retry = handingTo === undefined ? '' : ` || until ${add}; do ${alive} || break; done`
  return `trap '' PIPE; ${add}${retry}; trap - PIPE; exec ${fd}>&-; `
}

/**
 * Strike `child`'s group: vx is done with it, so a reused pid is never killed
 * for the old task. A group a teardown holds is struck when the teardown
 * releases it.
 */
export function releaseGroup(child: Child): void {
  // What it left running is no task's of a vx killed from here on.
  if (strike(child)) pendingTimer ??= setImmediate(flushGuard)
}

/** `releaseGroup` of a group nothing runs in: its strike waits for others. */
export function releaseEmptyGroup(child: Child): void {
  if (!strike(child)) return
  strikeTimer ??= setTimeout(flushGuard, STRIKE_WAIT_MS)
  strikeTimer.unref()
}

/** Whether a line of it now waits in `pending`. */
function strike(child: Child): boolean {
  if (!(child.pid > 0)) return false
  const hold = holds.get(child.pid)
  if (hold !== undefined) {
    hold.released = true
    return false
  }
  return letGo(child.pid)
}

/** Strike `pid`'s group wherever it is listed; whether a line of it now waits in `pending`. */
function letGo(pid: number): boolean {
  const help = helped.get(pid)
  if (help !== undefined) {
    helped.delete(pid)
    help.free()
    if (!help.listed) return false
  }
  pending += `-${pid}\n`
  return true
}

/**
 * List what else the guard takes down if vx dies: the sandbox runtime's
 * session. Its bridge socat lives in vx's own group, which the guard must never
 * kill, and a `kill -9` leaves its sockets in the temp dir, so each pid is
 * killed alone and each path removed. The returned function strikes them once
 * the session is down. Starts the guard. A path with whitespace is not listed
 * (lists split on it).
 */
export function guardSession(pids: readonly number[], paths: readonly string[]): () => void {
  startGuard()
  const listed = paths.filter((p) => !/\s/.test(p))
  guardWrite(pids.map((p) => `=${p}\n`).join('') + listed.map((p) => `@${p}\n`).join(''))
  return () => {
    guardWrite(pids.map((p) => `_${p}\n`).join('') + listed.map((p) => `!${p}\n`).join(''))
  }
}

/** Groups a teardown is still taking down: how many hold each, and whether its runner let it go. */
const holds = new Map<number, { count: number; released: boolean }>()

/**
 * Keep `children`'s groups listed until the returned function runs. The runner
 * releases a group when its leader exits, and a shell dying on the teardown's
 * signal while a child ignoring it ran on released it mid-grace, leaving that
 * child to nobody after a `kill -9` of vx. Released once the SIGKILL sweep
 * settled.
 */
export function holdGroups(children: readonly Child[]): () => void {
  const pids = children.map((c) => c.pid).filter((pid) => pid > 0)
  for (const pid of pids) {
    const hold = holds.get(pid)
    if (hold === undefined) holds.set(pid, { count: 1, released: false })
    else hold.count++
  }
  return () => {
    for (const pid of pids) {
      const hold = holds.get(pid)
      if (hold === undefined) continue
      if (--hold.count > 0) continue
      holds.delete(pid)
      if ((owed.delete(pid) || hold.released) && letGo(pid)) flushGuard()
    }
  }
}

/**
 * Children whose group was empty when their leader exited: the number is free
 * and the kernel reuses it, so a teardown signalling `-pid` (a persistent
 * server stays in the registry after exit) could hit another group. A group
 * with a member left keeps its number and is signalled as before.
 */
const goneGroups = new WeakSet<Child>()

/** `child`'s group was empty once its leader was reaped, as the process that reaped it saw. */
export const groupEnded = (child: Child): void => void goneGroups.add(child)

/** Server groups that outlived their leader: struck when a teardown next lets them go. */
const owed = new Set<number>()

/**
 * A persistent child's leader exited. An empty group is struck and never
 * signalled again; one with a member stays listed until a teardown releases it,
 * or the `server` of `server & echo up` was left to nobody by a `kill -9` of
 * vx.
 */
export function releaseServerGroup(child: Child): void {
  if (groupAlive(child)) {
    owed.add(child.pid)
    return
  }
  goneGroups.add(child)
  releaseGroup(child)
}

/**
 * Signal `child`'s tree: its group, and with `escapees` what left the group
 * carrying its token. A timeout passes false: the run goes on, and a shared
 * daemon the task started (sccache) may serve a task still running.
 */
export function killTree(
  child: Child,
  signal: 'SIGINT' | 'SIGTERM' | 'SIGKILL',
  escapees = true,
): void {
  // A pid of 0 would name OUR group (kill(0)): a child that never
  // spawned has nothing to kill.
  if (!(child.pid > 0)) return
  stoppedByVx.add(child)
  // A server whose shell is gone may have left only these.
  if (escapees) signalEscapees(child, signal)
  if (goneGroups.has(child)) return
  const fd = signal === 'SIGKILL' ? undefined : channels.get(child)
  if (fd !== undefined) {
    try {
      writeSync(fd, `${signal.slice(3)}\n`)
      return
    } catch {
      // The reader is gone (EPIPE): so is the command. The group signal
      // below finds what is left, or nothing.
    }
  }
  try {
    process.kill(-child.pid, signal)
  } catch (err) {
    // ESRCH: the whole group is gone. Anything else (a group that is not
    // ours to signal): the child itself, as before.
    if ((err as NodeJS.ErrnoException).code === 'ESRCH') return
    child.kill(signal)
  }
}

/** Children vx signalled: their shell's death is vx's stop, which keeps its grace. */
const stoppedByVx = new WeakSet<Child>()

/**
 * `child`'s shell died on its own (SIGKILL, a crash): SIGKILL what it left in
 * its group at once. A `kill -9`ed dev server's children held its port under
 * init while `vx watch` idled. Called before the group is released. A shell
 * that died on vx's own stop is left to that stop's grace.
 */
export function sweepDeadShell(child: Child, escapees: boolean): void {
  if (!stoppedByVx.has(child)) killTree(child, 'SIGKILL', escapees)
}

/**
 * Stop or continue `child`'s group with vx (Ctrl-Z, `fg`), always straight to
 * the group: a sandbox's watcher passes one signal and is gone. Under a Linux
 * sandbox that stops bwrap, and the command blocks once its pipe fills.
 */
export function pauseTree(child: Child, signal: 'SIGSTOP' | 'SIGCONT'): void {
  if (!(child.pid > 0) || goneGroups.has(child)) return
  try {
    process.kill(-child.pid, signal)
  } catch {
    // The group is gone, or not ours: nothing of it to stop.
  }
}

/**
 * How often a group whose leader has exited is asked again whether any
 * member is left. Only a group that outlived its leader is polled.
 */
const GROUP_POLL_MS = 20

/**
 * Wait until every child's group is gone or `graceMs` passes; resolves with
 * those still alive, to SIGKILL. A leader's exit is not the tree's end (a
 * `server & wait` shell dies on SIGTERM while the server keeps the group and
 * pipe), so groups are polled after leaders, only while one is left.
 */
export async function untilGroupsGone(
  children: readonly Child[],
  graceMs: number,
): Promise<Child[]> {
  const deadline = performance.now() + graceMs
  let timer: ReturnType<typeof setTimeout> | undefined
  // Not unref'd: it is what guarantees progress when every other handle
  // has drained, and the grace is bounded either way.
  await Promise.race([
    Promise.allSettled(children.map((c) => c.exited)),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, graceMs)
    }),
  ])
  if (timer !== undefined) clearTimeout(timer)
  // What the stop signalled outside a group counts as its tree: a setsid
  // daemon trapping SIGTERM is SIGKILLed past the grace too.
  const alive = (c: Child): boolean => groupAlive(c) || escapeesAlive(c)
  let left = children.filter(alive)
  while (left.length > 0 && performance.now() < deadline) {
    await Bun.sleep(Math.min(GROUP_POLL_MS, deadline - performance.now()))
    left = left.filter(alive)
  }
  return left
}

/**
 * Does the group still run `ms` after the shell's exit? A pool's workers die
 * just after the process that ran them: Turbopack's, in documenso's cold
 * `next build`, were gone ~90 ms later, and every such build read as a
 * leftover that may write outputs, so none was saved. What dies within the
 * bound has written all it will.
 */
export async function groupOutlives(child: Child, ms: number): Promise<boolean> {
  const deadline = performance.now() + ms
  while (groupAlive(child)) {
    const rest = deadline - performance.now()
    if (rest <= 0) return true
    await Bun.sleep(Math.min(GROUP_POLL_MS, rest))
  }
  return false
}

/**
 * Does any process of the group still run? `kill(-pgid, 0)` counts a zombie,
 * and an orphan dead of SIGTERM waits 1-2 s for a container's init to reap it,
 * so on Linux /proc decides, when it is this namespace's. Another namespace's
 * /proc reads as no members, so there the group signal answers and the grace
 * ends the wait.
 */
export function groupAlive(child: Child): boolean {
  if (!(child.pid > 0) || goneGroups.has(child)) return false
  try {
    process.kill(-child.pid, 0)
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
  return !procfsIsOwn() || groupHasLiveMember(child.pid)
}

function groupHasLiveMember(pgid: number): boolean {
  let entries: string[]
  try {
    entries = readdirSync('/proc')
  } catch {
    return true
  }
  for (const entry of entries) {
    const first = entry.charCodeAt(0)
    if (first < 48 || first > 57) continue
    let stat: string
    try {
      stat = readFileSync(`/proc/${entry}/stat`, 'utf8')
    } catch {
      continue
    }
    // `<pid> (<comm>) <state> <ppid> <pgrp> …` — comm may hold spaces and
    // parens, so the fields start after the LAST ')'.
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ', 3)
    if (Number(fields[2]) === pgid && fields[0] !== 'Z' && fields[0] !== 'X') return true
  }
  return false
}
