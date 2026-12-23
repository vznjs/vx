// A sandboxed task's own temp files: its TMPDIR under a root only this
// user owns, and the logs and sockets the process's `exit` removes if the
// task's own end never came.

import path from 'node:path'
import {
  accessSync,
  chmodSync,
  constants,
  lstatSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
} from 'node:fs'
import { sandboxHost } from '@vzn/vx'

const { UserError, lstatOrAbsent, storesHome } = sandboxHost

/**
 * The temp directory SRT hands every sandboxed task. It overrides `TMPDIR`
 * so temp-file writers land somewhere its filesystem policy already allows,
 * and it deliberately does NOT create the directory — its own comment says
 * "/tmp/claude may not exist". Nobody else does either, so on any machine
 * that is not Claude Code's own, every sandboxed task that writes a temp
 * file died with ENOENT. Resolution mirrors SRT's exactly.
 */
export function sandboxTmpdir(): string {
  // `process.env`, not `Bun.env`: a caller that REPLACES the env object
  // (two tests here do, and an embedder may) leaves `Bun.env` pointing at
  // the original, so a late assignment would be invisible.
  const named = process.env['CLAUDE_CODE_TMPDIR'] ?? process.env['CLAUDE_TMPDIR']
  return named !== undefined && named !== '' ? named : '/tmp/claude'
}

/**
 * The temp files of tasks still running: strace logs, port-bridge
 * sockets and long sandbox profiles. A signal exit is `process.exit` (orchestrator/signals.ts),
 * which never reaches a task's own unlink, so a Ctrl-C left one log per
 * sandboxed task in the temp dir (item 848); the process's `exit` event
 * removes what is still listed.
 */
export const liveTempFiles = new Set<string>()

export const liveTaskTmpdirs = new Set<string>()

let exitHooked = false

function hookExit(): void {
  if (exitHooked) return
  exitHooked = true
  process.on('exit', () => {
    for (const f of liveTempFiles) {
      try {
        unlinkSync(f)
      } catch {
        // never written, or gone
      }
    }
    for (const d of liveTaskTmpdirs) removeTaskTmpdir(d)
  })
}

export function unlinkOnExit(file: string): void {
  liveTempFiles.add(file)
  hookExit()
}

/**
 * A task's own temp directory, `TMPDIR` inside its sandbox. SRT points
 * every sandboxed task at ONE host directory (`sandboxTmpdir`), bound
 * read-write and kept across runs, so a file one task wrote there was
 * another's undeclared input: a cached reader replayed the first value it
 * saw after the writer changed it (item 965). Created for the task, removed
 * with its bridges at its end (and at exit, as the logs are); a `kill -9`
 * leaves it. No sweep by the owner's pid: a nested vx sees another pid
 * namespace, where the outer vx's pid reads as dead, and a sweep there
 * removed the outer task's own TMPDIR mid-run (the gate, item 965). The shared
 * directory itself stays writable, since SRT's policy grants it: a command
 * that names it outright still reaches it.
 */
export function taskTmpdir(tag: string): string {
  // Short: Linux gives a socket's whole path 107 characters, and Go, pytest
  // and Python put a test's name in the folders below.
  return path.join(taskTmpRoot(), tag.slice(0, 8))
}

/**
 * Where a task's long sandbox profile is written for the shell that starts
 * bwrap (`collapseArgsProfile`): beside the strace logs, in the root no
 * sandboxed task can read or write, removed with the task's bridges.
 */
export function argsProfileFile(tag: string): string {
  return path.join(taskTmpRoot(), `vx-args-${tag}`)
}

/**
 * The parent of every task's own temp directory, walled off from every
 * sandboxed task, each granted its own directory inside: SRT binds its
 * whole temp dir writable into every task, so a task listed and read what
 * a concurrent one kept in its TMPDIR, or replaced its port bridge's
 * socket (L-10). With no variable naming a temp dir it is this user's own
 * `/tmp/vx-<uid>`: `/tmp/claude` is one directory for every user,
 * made 0755 by the first, and a second user's every sandboxed task was
 * refused on the first one's `vx-tasks`, which it could not remove.
 */
export function taskTmpRoot(): string {
  const named = process.env['CLAUDE_CODE_TMPDIR'] ?? process.env['CLAUDE_TMPDIR']
  if (named !== undefined && named !== '') return path.join(named, 'vx-tasks')
  const uid = process.getuid?.()
  return uid === undefined ? '/tmp/vx-tasks' : `/tmp/vx-${uid}`
}

/**
 * `taskTmpRoot()`, made or checked as this user's own before a task's
 * directory goes in it. It sits in a shared temp dir: a user who made it
 * first owned the parent of every task's TMPDIR and bridge socket, and
 * renamed a running task's directory to plant their own under its name
 * (probed, L-13) — the path the host bridge dials and the write grant is
 * resolved from. A symlink, another owner, or a parent another user may
 * rewrite is refused; one of ours left open to others is closed.
 */
export function ownTaskTmpRoot(): string {
  const root = taskTmpRoot()
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const uid = process.getuid?.()
  if (uid === undefined) return root
  const st = lstatSync(root)
  const parent = statSync(path.dirname(root))
  // Group write is a umask-002 box's default; others' write is the hole,
  // unless the sticky bit keeps them to their own entries (`/tmp`).
  const parentShared = (parent.mode & 0o002) !== 0 && (parent.mode & 0o1000) === 0
  if (
    !st.isDirectory() ||
    st.uid !== uid ||
    (parent.uid !== uid && parent.uid !== 0) ||
    parentShared
  ) {
    throw new UserError(
      `sandbox: ${root} is not this user's own directory (a link, another owner, or a parent others may write); remove it, or point CLAUDE_CODE_TMPDIR at a private directory`,
    )
  }
  if ((st.mode & 0o077) !== 0) chmodSync(root, 0o700)
  return root
}

export function trackTaskTmpdir(dir: string): void {
  liveTaskTmpdirs.add(dir)
  hookExit()
}

/** Views a killed run left are removed once this old. Not by pid: a nested vx sees another namespace. */
const STALE_VIEWS_MS = 24 * 60 * 60 * 1000
const stages = new Map<string, string>()

/**
 * Where the folders a task is shown in place of its own are built
 * (`readViews`, `wallViews`): outside the workspace, where a root's own
 * vitest, jest or eslint found the copies and ran them as tests. Beside
 * the stores, which no sandboxed task can read, on a disk that runs
 * programs (`/tmp` may be mounted noexec); where that can't be written or
 * lies in a workspace, beside the task's TMPDIR. Removed with the task's
 * bridges.
 */
export function viewStage(tag: string): string {
  const known = stages.get(tag)
  if (known !== undefined) return known
  const stage = path.join(viewsHome() ?? ownTaskTmpRoot(), `vx-view-${tag}`)
  mkdirSync(stage, { mode: 0o700 })
  trackTaskTmpdir(stage)
  stages.set(tag, stage)
  return stage
}

let swept: string | undefined

function viewsHome(): string | undefined {
  const stores = storesHome()
  if (stores === undefined || vxRootAbove(stores)) return undefined
  const home = path.join(stores, '.views')
  try {
    mkdirSync(home, { recursive: true, mode: 0o700 })
    accessSync(home, constants.W_OK)
    if (swept !== home) {
      swept = home
      for (const name of readdirSync(home)) {
        const at = path.join(home, name)
        const st = lstatOrAbsent(at)
        if (st !== undefined && Date.now() - st.mtimeMs > STALE_VIEWS_MS) removeTaskTmpdir(at)
      }
    }
    return home
  } catch {
    return undefined
  }
}

/** A cache home inside a workspace (`XDG_CACHE_HOME=$PWD/.cache`). */
function vxRootAbove(dir: string): boolean {
  for (let d = dir; d !== path.dirname(d); d = path.dirname(d))
    if (lstatOrAbsent(path.join(d, '.vx', 'workspace.ts')) !== undefined) return true
  return false
}

export function dropViews(tag: string): void {
  const stage = stages.get(tag)
  if (stage === undefined) return
  stages.delete(tag)
  // One that will not go stays tracked, for the exit hook.
  if (removeTaskTmpdir(stage)) liveTaskTmpdirs.delete(stage)
}

/**
 * Remove a task's temp directory; never throws. The task may leave it
 * unremovable: a read-only directory in it (EACCES), or a straggler still
 * writing (ENOTEMPTY). Thrown, either failed a task that had passed, as a
 * worker fault under dte. A read-only one is made writable and the remove
 * retried; what still stands is left to the exit hook's last try.
 */
export function removeTaskTmpdir(dir: string): boolean {
  for (let attempt = 0; ; attempt++) {
    try {
      rmSync(dir, { recursive: true, force: true })
      return true
    } catch {
      if (attempt === 2) return false
      ownerWritable(dir)
    }
  }
}

/** Give the owner write and search on every directory under `dir`, which a recursive remove needs. */
function ownerWritable(dir: string): void {
  try {
    const st = lstatSync(dir)
    if (!st.isDirectory()) return
    if ((st.mode & 0o700) !== 0o700) chmodSync(dir, (st.mode & 0o7777) | 0o700)
    for (const name of readdirSync(dir)) ownerWritable(path.join(dir, name))
  } catch {
    // gone, or not this user's: the retry says
  }
}
