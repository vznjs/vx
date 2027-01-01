// What a sandboxed task was denied, as a report: the Linux strace pass
// (paired by pid, because a forking task interleaves its lines), the
// seatbelt record description, and the filters that keep only what the
// task's owner can act on — inside the project, minus the loopback denial
// no grant can avoid, minus what the task chose to ignore.

import { existsSync, lstatSync, readdirSync, readlinkSync, statSync } from 'node:fs'
import path from 'node:path'
import { bindableReads, bindableWrites, cutLinks, globDir, ignoresPath } from './binds.js'
import { keptByName } from './deny-scan.js'
import { sandboxHost } from '@vzn/vx'
import type { ResolvedSandboxConfig, SandboxViolation, SandboxedRunArgs } from '@vzn/vx'

const {
  absolutize,
  atOrUnder,
  heldBy,
  globOf,
  isUnderAny,
  localBindingOn,
  realPathOnce,
  toRealPath,
  wildcardAt,
  lstatOrAbsent,
  statOrAbsent,
  printable,
} = sandboxHost

/**
 * Parse a strace log for denied filesystem syscalls and convert each
 * one inside the workspace deny anchor (and not in allowRead) into a
 * SandboxViolation. Dedups by (syscall, abs-path) so a tool that
 * statx's the same missing path 10 times in a row produces one line.
 *
 * strace line shape (with -f):
 *   <pid> openat(AT_FDCWD, "<path>", <flags>) = -1 ENOENT (...)
 *   <pid> access("<path>", <mode>) = -1 EACCES (...)
 *   <pid> statx(AT_FDCWD, "<path>", <flags>, <mask>, ...) = -1 ENOENT (...)
 *   <pid> execve("<path>", ["<argv0>", ...], <envp>) = -1 ENOENT (...)
 *   <pid> readlinkat(AT_FDCWD, "<path>", 0x..., <size>) = -1 ENOENT (...)
 *
 * …but ONLY when the syscall completes without another traced process
 * interleaving. Under `-f` strace splits an interrupted call across two
 * lines and the result never appears next to the path:
 *   <pid> openat(AT_FDCWD, "<path>", <flags> <unfinished ...>
 *   <pid> <... openat resumed>)             = -1 ENOENT (...)
 * A single-line regex silently drops every one of those, so a task that
 * forks concurrent children reading undeclared files reported an
 * INCOMPLETE violation list — a sandboxed task that tripped would look
 * clean. We pair them by pid instead (a process has at most
 * one syscall in flight, so the pid is a sufficient key).
 *
 * We capture the first quoted-string argument as the path, a C string
 * (`cStringPath` decodes it). Paths that are relative resolve against the
 * task's cwd (set by Bun.spawn).
 */
const SYSCALLS =
  'openat|open|execve|faccessat2|faccessat|access|statx|newfstatat|lstat|stat|readlinkat|readlink'
const QUOTED = '"((?:[^"\\\\]|\\\\.)+)"'
// The directory descriptor a call names, `-y`'s path included: taken up to
// the `, "` that opens the path argument, since a directory's name may hold
// a quote (`4</ws/q"d>`). Captured, and the descriptor too: a relative
// path is in that directory.
const DIRFD = '(AT_FDCWD|\\d+)(?:<(.*?)>)?, '
// The rest of the call: an `execve`'s argv strings may hold a `)`
// (`sh -c "f()"`), so it reads to the result at the line's end.
const ARGS = '.*'
// The result, at the line's end: an argv string may hold `) = -1 ENOENT`
// itself, and a call that succeeded read as denied.
const FAILED = '\\s*=\\s*-1\\s+(ENOENT|EACCES|EPERM)(?: \\([^)]*\\))?\\s*$'
const STRACE_DONE_RE = new RegExp(
  `^(\\d+)\\s+(${SYSCALLS})\\((?:${DIRFD})?${QUOTED}${ARGS}\\)${FAILED}`,
)
const STRACE_UNFINISHED_RE = new RegExp(
  `^(\\d+)\\s+(${SYSCALLS})\\((?:${DIRFD})?${QUOTED}${ARGS}<unfinished`,
)
const STRACE_RESUMED_RE = new RegExp(`^(\\d+)\\s+<\\.\\.\\. (${SYSCALLS}) resumed>.*?${FAILED}`)
/** The stats the observer reports, an lstat too. */
const STATS = new Set(['statx', 'newfstatat', 'stat', 'lstat'])
/**
 * The calls that ask whether a path is there rather than read it. A
 * `chdir` creates nothing: one into a directory the host lacks (`mkdir -p`
 * after its refused mkdir) was judged a write, and the fix named a file.
 */
const PROBES = new Set([
  'execve',
  'faccessat2',
  'faccessat',
  'access',
  'statx',
  'newfstatat',
  'stat',
  'lstat',
  'chdir',
  'readlinkat',
  'readlink',
])
/**
 * The calls that read a link itself, never its target: git hashes a link
 * by its target string, so `readlink cfg` read an input no open showed.
 */
const READLINKS = new Set(['readlinkat', 'readlink'])
const READLINK_RE = new RegExp(
  `^(\\d+)\\s+(readlinkat|readlink)\\((?:${DIRFD})?${QUOTED}, .*\\)\\s*=\\s*\\d+$`,
)
const READLINK_UNFINISHED_RE = /^\d+\s+readlink(?:at)?\(.*<unfinished/
/** A program that started: the kernel read it, with no open of its own. */
const EXEC_RE = new RegExp(`^(\\d+)\\s+execve\\(${QUOTED}, .*\\)\\s*=\\s*0$`)
const EXEC_UNFINISHED_RE = /^\d+\s+execve\(.*<unfinished/
/** A resumed call that SUCCEEDED — clears the pending entry, emits nothing. */
const STRACE_RESUMED_OK_RE = new RegExp(`^(\\d+)\\s+<\\.\\.\\. (${SYSCALLS}) resumed>`)
/**
 * An open that succeeded, and not for writing alone: a read. Placed by
 * the path `-y` prints for the descriptor it returned; without one, only
 * from the cwd (`AT_FDCWD`, or `open`, which names no directory) or by an
 * absolute path.
 */
const READ_FLAGS = '(?![A-Z_|]*O_WRONLY)[A-Z_|]+'
const OPEN_CALL = `(openat|open)\\((?:(AT_FDCWD|\\d+)(?:<.*?>)?, )?${QUOTED}, ${READ_FLAGS}`
const OPEN_READ_RE = new RegExp(`^(\\d+)\\s+${OPEN_CALL}[^)]*\\)\\s*=\\s*\\d+(?:<(.*)>)?$`)
const OPEN_READ_UNFINISHED_RE = new RegExp(`^(\\d+)\\s+${OPEN_CALL}.*<unfinished`)
const RESUMED_FD_RE = /resumed>.*\)\s*=\s*(\d+)(?:<(.*)>)?$/
/** Any open that returned a descriptor: where a later `openat(N, …)` is. */
const OPENED_RE = new RegExp(
  `^(\\d+)\\s+(?:openat|open)\\((?:(AT_FDCWD|\\d+)(?:<.*?>)?, )?${QUOTED}, [^)]*\\)\\s*=\\s*(\\d+)`,
)
/** An open's flags, after its path. */
const OPEN_FLAGS_RE = new RegExp(`^\\d+\\s+(?:openat|open)\\((?:${DIRFD})?${QUOTED}, ([A-Z0-9_|]+)`)
const WRITE_FLAGS_RE = /O_WRONLY|O_RDWR|O_CREAT|O_TRUNC/

/** Whether an open line asks to write or create, as its flags say. */
function writeFlags(line: string): { writes?: true } {
  const flags = OPEN_FLAGS_RE.exec(line)?.[4]
  return flags !== undefined && WRITE_FLAGS_RE.test(flags) ? { writes: true } : {}
}

/** Where a successful read opened: `-y`'s path, else the call's own when placeable. */
function readPath(dirfd: string, rawPath: string, opened: string | undefined): string | undefined {
  if (opened !== undefined) return cStringPath(opened)
  return dirfd === 'AT_FDCWD' || rawPath.startsWith('/') ? rawPath : undefined
}

const C_ESCAPES: Record<string, number> = { n: 10, t: 9, r: 13, v: 11, f: 12, a: 7, b: 8 }

/**
 * The path a strace C string spells. strace escapes a quote, a backslash
 * and a control byte, and writes a non-ASCII byte as octal (`é` is
 * `\303\251`): read raw, `q"t.txt` was cut at `q\` and `é.txt` named
 * `\303\251.txt`, so the report and every `ignore` pattern missed the file.
 */
function cStringPath(raw: string): string {
  if (!raw.includes('\\')) return raw
  const bytes: number[] = []
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]!
    if (c !== '\\') {
      bytes.push(...Buffer.from(c, 'utf8'))
      continue
    }
    const next = raw[++i] ?? ''
    const octal = /^[0-7]{1,3}/.exec(raw.slice(i, i + 3))?.[0]
    const hex = next === 'x' ? /^[0-9a-fA-F]{1,2}/.exec(raw.slice(i + 1, i + 3))?.[0] : undefined
    if (octal !== undefined) {
      bytes.push(parseInt(octal, 8))
      i += octal.length - 1
    } else if (hex !== undefined) {
      bytes.push(parseInt(hex, 16))
      i += hex.length
    } else {
      bytes.push(C_ESCAPES[next] ?? next.charCodeAt(0))
    }
  }
  return Buffer.from(bytes).toString('utf8')
}

/** One denied syscall, however strace chose to lay it out. */
export interface DeniedCall {
  syscall: string
  rawPath: string
  errno: string
  /** A read that SUCCEEDED (`errno` empty): asked for by `deniedCalls`' `reads`. */
  read?: true
  /** An `openat` whose flags ask to write or create. */
  writes?: true
  /**
   * The directory a relative `rawPath` was opened from, when the trace
   * shows the process (or one it was forked from) changed into one; absent
   * where it never did, or where it lost track (`fchdir`).
   */
  dir?: string
}

// The calls that move a process's cwd, and the ones that make a process:
// a child starts in its parent's cwd as it was at the fork.
const CHDIR_DONE_RE = new RegExp(`^(\\d+)\\s+chdir\\(${QUOTED}\\)\\s*=\\s*0`)
const CHDIR_UNFINISHED_RE = new RegExp(`^(\\d+)\\s+chdir\\(${QUOTED} <unfinished`)
const CHDIR_RESUMED_RE =
  /^(\d+)\s+<\.\.\. chdir resumed>.*?=\s*(-?\d+)(?:\s+(ENOENT|EACCES|EPERM))?/
// A denied `chdir` is a denied read of the directory: `cd src` into a
// directory no grant holds failed with no line of the trace's own, and
// `cd src || …` passed and cached.
const CHDIR_DENIED_RE = new RegExp(
  `^(\\d+)\\s+chdir\\(${QUOTED}\\)\\s*=\\s*-1\\s+(ENOENT|EACCES|EPERM)`,
)
const FCHDIR_RE = /^(\d+)\s+(?:fchdir\(\d+\)|<\.\.\. fchdir resumed>.*?)\s*=\s*0/
const FORK = '(?:clone3?|v?fork)'
const FORK_DONE_RE = new RegExp(`^(\\d+)\\s+${FORK}\\(.*\\)\\s*=\\s*(\\d+)$`)
const FORK_UNFINISHED_RE = new RegExp(`^(\\d+)\\s+${FORK}\\(.*<unfinished`)
const FORK_RESUMED_RE = new RegExp(`^(\\d+)\\s+<\\.\\.\\. ${FORK} resumed>.*?=\\s*(\\d+)$`)

/** What a process did, in order, as far as its cwd and its denials go. */
type Op =
  | { chdir: string }
  | { lost: true }
  | { call: number; fd?: string }
  | { opened: string; path: string; fd: string }

/**
 * Walk the trace, pairing `<unfinished ...>` with its `<... resumed>` line.
 * Given the task's starting `cwd`, also follow each process's `chdir` and
 * forks, so a denial of `secret.txt` after `cd src` is `src/secret.txt`:
 * resolved against the starting cwd, it named a file that does not exist
 * and no `ignore` pattern for the real one matched. Resolved after the
 * whole pass: a `vfork` child's lines come before its parent's
 * `resumed` line names it. (`-y` names the directory on every line, but
 * cost 40% on 2,000 opens; this costs a stop per process.) Without `-y`,
 * a call through a directory descriptor (`openat(3, "f")`) is placed by
 * the traced `openat` that last returned that descriptor in its process
 * or the one it was forked from: in the cwd, Python's
 * `os.open('f', dir_fd=d)` inside its grant was a refusal of `./f`.
 *
 * Exported for testing: this is the security-relevant half of the Linux
 * detector, and a synthetic trace pins the split-line shapes deterministically
 * where an end-to-end run only produces them when strace happens to interleave.
 */
export function deniedCalls(text: string, cwd?: string, reads = false): DeniedCall[] {
  const pending = new Map<
    string,
    {
      syscall: string
      rawPath: string
      read?: true
      writes?: true
      dirfd?: string
      dir?: string
    }
  >()
  const out: DeniedCall[] = []
  const ops = new Map<string, Op[]>()
  // A clone with CLONE_FS (every thread) shares its creator's cwd, so a
  // `chdir` by either moves both: such a pid keeps the creator's list.
  const sharing = new Map<string, string>()
  const owner = (pid: string): string => sharing.get(pid) ?? pid
  const opsOf = (pid: string): Op[] => {
    let list = ops.get(owner(pid))
    if (list === undefined) ops.set(owner(pid), (list = []))
    return list
  }
  const parent = new Map<string, { pid: string; at: number }>()
  const forking = new Map<string, { at: number; shared: boolean }>()
  const forked = (from: string, child: string, at: number, shared: boolean): void => {
    // Shared only while the child has done nothing of its own yet.
    if (shared && !ops.has(child)) sharing.set(child, owner(from))
    else parent.set(child, { pid: owner(from), at })
  }
  const chdirring = new Map<string, string>()
  // No `-y` and an `openat(3, …)`: each open's descriptor is followed.
  const numbered = cwd !== undefined && /openat\(\d+, /.test(text)
  const denied = (pid: string, call: DeniedCall, dirfd?: string): void => {
    const unplaced =
      numbered && dirfd !== undefined && dirfd !== 'AT_FDCWD' && call.dir === undefined
    opsOf(pid).push(
      unplaced && !call.rawPath.startsWith('/')
        ? { call: out.length, fd: dirfd }
        : { call: out.length },
    )
    out.push(call)
  }
  // Per process and descriptor, the op indexes of the opens that returned it.
  const opens = new Map<string, Map<string, number[]>>()
  const opened = (pid: string, dirfd: string, rawPath: string, fd: string): void => {
    const list = opsOf(pid)
    let byFd = opens.get(owner(pid))
    if (byFd === undefined) opens.set(owner(pid), (byFd = new Map()))
    const at = byFd.get(fd)
    if (at === undefined) byFd.set(fd, [list.length])
    else at.push(list.length)
    list.push({ opened: dirfd, path: rawPath, fd })
  }
  for (const line of text.split('\n')) {
    // First: an argument may hold `= -1` or `<unfinished`.
    if (reads && line.includes(' execve(')) {
      const m = EXEC_RE.exec(line)
      if (m !== null) {
        denied(m[1]!, { syscall: 'openat', rawPath: cStringPath(m[2]!), errno: '', read: true })
        continue
      }
    }
    // Most lines are opens that succeeded: two substring tests skip them.
    const opener =
      line.includes('= -1') || line.includes('<unfinished') || line.includes('resumed>')
    if (!opener) {
      if (numbered && line.includes('open')) {
        const m = OPENED_RE.exec(line)
        if (m !== null) opened(m[1]!, m[2] ?? 'AT_FDCWD', cStringPath(m[3]!), m[4]!)
      }
      if (reads && line.includes('readlink')) {
        const m = READLINK_RE.exec(line)
        if (m !== null) {
          const rawPath = cStringPath(m[5]!)
          denied(
            m[1]!,
            { syscall: m[2]!, rawPath, errno: '', read: true, ...within(m[4], rawPath) },
            m[3],
          )
          continue
        }
      }
      if (reads && line.includes('open')) {
        const m = OPEN_READ_RE.exec(line)
        if (m !== null) {
          const at = readPath(m[3] ?? 'AT_FDCWD', cStringPath(m[4]!), m[5])
          if (at !== undefined)
            denied(m[1]!, { syscall: m[2]!, rawPath: at, errno: '', read: true })
          continue
        }
      }
      if (
        cwd !== undefined &&
        (line.includes('chdir(') || line.includes('fork(') || line.includes('clone'))
      )
        follow(line)
      continue
    }
    const done = STRACE_DONE_RE.exec(line)
    if (done?.[2] !== undefined && done[5] !== undefined && done[6] !== undefined) {
      const rawPath = cStringPath(done[5])
      denied(
        done[1]!,
        {
          syscall: done[2],
          rawPath,
          errno: done[6],
          ...within(done[4], rawPath),
          ...writeFlags(line),
        },
        done[3],
      )
      continue
    }
    const unfinished = STRACE_UNFINISHED_RE.exec(line)
    if (
      unfinished?.[1] !== undefined &&
      unfinished[2] !== undefined &&
      unfinished[5] !== undefined
    ) {
      const rawPath = cStringPath(unfinished[5])
      pending.set(unfinished[1], {
        syscall: unfinished[2],
        rawPath,
        ...within(unfinished[4], rawPath),
        ...writeFlags(line),
        ...(reads &&
        (OPEN_READ_UNFINISHED_RE.test(line) ||
          READLINK_UNFINISHED_RE.test(line) ||
          EXEC_UNFINISHED_RE.test(line))
          ? { read: true as const }
          : {}),
        ...(unfinished[3] !== undefined ? { dirfd: unfinished[3] } : {}),
      })
      continue
    }
    const resumedOk = STRACE_RESUMED_OK_RE.exec(line)
    if (resumedOk?.[1] !== undefined) {
      const held = pending.get(resumedOk[1])
      pending.delete(resumedOk[1])
      const resumed = STRACE_RESUMED_RE.exec(line)
      // Only a resume that carries a DENIAL is a violation; a successful
      // resume just retires the pending entry.
      const fd =
        held?.read === true ||
        (numbered && (held?.syscall === 'openat' || held?.syscall === 'open'))
          ? RESUMED_FD_RE.exec(line)
          : null
      if (held !== undefined && resumed?.[3] !== undefined) {
        denied(
          resumedOk[1],
          {
            syscall: held.syscall,
            rawPath: held.rawPath,
            errno: resumed[3],
            ...(held.dir !== undefined ? { dir: held.dir } : {}),
            ...(held.writes === true ? { writes: true as const } : {}),
          },
          held.dirfd,
        )
        continue
      }
      if (numbered && (held?.syscall === 'openat' || held?.syscall === 'open') && fd !== null) {
        opened(resumedOk[1], held.dirfd ?? 'AT_FDCWD', held.rawPath, fd[1]!)
      }
      if (held?.read === true && fd !== null && held.syscall === 'execve') {
        const { rawPath } = held
        denied(resumedOk[1], { syscall: 'openat', rawPath, errno: '', read: true })
      } else if (held?.read === true && fd !== null && READLINKS.has(held.syscall)) {
        const { syscall, rawPath, dir, dirfd } = held
        denied(
          resumedOk[1],
          { syscall, rawPath, errno: '', read: true, ...(dir !== undefined ? { dir } : {}) },
          dirfd,
        )
      } else if (held?.read === true && fd !== null) {
        const at = readPath(held.dirfd ?? 'AT_FDCWD', held.rawPath, fd[2])
        if (at !== undefined) {
          denied(resumedOk[1], { syscall: held.syscall, rawPath: at, errno: '', read: true })
        }
      }
      continue
    }
    // A refused or split `chdir` arrives here: its denial counts with or
    // without the cwd tracking.
    follow(line)
  }
  // `-y` names the directory a relative path was opened in: a denial
  // through a descriptor (`openat(4</ws/p/sub>, "g")`) was placed in the
  // cwd, naming a file the task never asked for.
  function within(dir: string | undefined, rawPath: string): { dir?: string } {
    return dir !== undefined && !rawPath.startsWith('/') ? { dir: cStringPath(dir) } : {}
  }
  function follow(line: string): void {
    let m: RegExpExecArray | null
    if ((m = CHDIR_DENIED_RE.exec(line)) !== null) {
      denied(m[1]!, { syscall: 'chdir', rawPath: cStringPath(m[2]!), errno: m[3]! })
      return
    }
    if ((m = CHDIR_UNFINISHED_RE.exec(line)) !== null) {
      chdirring.set(m[1]!, cStringPath(m[2]!))
      return
    }
    if ((m = CHDIR_RESUMED_RE.exec(line)) !== null) {
      const to = chdirring.get(m[1]!)
      chdirring.delete(m[1]!)
      if (to !== undefined && m[2] === '0') opsOf(m[1]!).push({ chdir: to })
      else if (to !== undefined && m[3] !== undefined) {
        denied(m[1]!, { syscall: 'chdir', rawPath: to, errno: m[3] })
      }
      return
    }
    if (cwd === undefined) return
    if ((m = CHDIR_DONE_RE.exec(line)) !== null) opsOf(m[1]!).push({ chdir: cStringPath(m[2]!) })
    else if ((m = FCHDIR_RE.exec(line)) !== null) opsOf(m[1]!).push({ lost: true })
    else if ((m = FORK_DONE_RE.exec(line)) !== null) {
      forked(m[1]!, m[2]!, opsOf(m[1]!).length, line.includes('CLONE_FS'))
    } else if ((m = FORK_UNFINISHED_RE.exec(line)) !== null) {
      forking.set(m[1]!, { at: opsOf(m[1]!).length, shared: line.includes('CLONE_FS') })
    } else if ((m = FORK_RESUMED_RE.exec(line)) !== null) {
      const start = forking.get(m[1]!)
      forking.delete(m[1]!)
      forked(m[1]!, m[2]!, start?.at ?? opsOf(m[1]!).length, start?.shared === true)
    }
  }
  if (cwd === undefined) return out
  // dirsOf(pid)[i]: the process's cwd before its op i (undefined: lost).
  const dirs = new Map<string, (string | undefined)[]>()
  const dirsOf = (pid: string): (string | undefined)[] => {
    const known = dirs.get(pid)
    if (known !== undefined) return known
    dirs.set(pid, []) // a cycle reads as lost
    const from = parent.get(pid)
    let dir: string | undefined = from === undefined ? cwd : dirsOf(from.pid)[from.at]
    const list: (string | undefined)[] = [dir]
    for (const op of ops.get(pid) ?? []) {
      if ('chdir' in op) {
        dir = path.isAbsolute(op.chdir) ? op.chdir : dir && path.resolve(dir, op.chdir)
      } else if ('lost' in op) dir = undefined
      list.push(dir)
    }
    dirs.set(pid, list)
    return list
  }
  // Where descriptor `fd` pointed before op `i` of `pid`: the last open
  // that returned it, else the one it inherited at the fork. Not traced: a
  // `close`, a `dup`, an exec's O_CLOEXEC; a number reused by one of those
  // is placed by the open before it, or, never opened here, in the cwd.
  const fdAt = (pid: string, i: number, fd: string, depth = 0): string | undefined => {
    if (depth > 64) return undefined
    const at = opens.get(pid)?.get(fd) ?? []
    let k = at.length - 1
    while (k >= 0 && at[k]! >= i) k--
    if (k >= 0) {
      const j = at[k]!
      const op = ops.get(pid)![j] as Extract<Op, { opened: string }>
      if (path.isAbsolute(op.path)) return op.path
      const base = op.opened === 'AT_FDCWD' ? dirsOf(pid)[j] : fdAt(pid, j, op.opened, depth + 1)
      return base && path.resolve(base, op.path)
    }
    const from = parent.get(pid)
    return from === undefined ? undefined : fdAt(from.pid, from.at, fd, depth + 1)
  }
  for (const [pid, list] of ops) {
    list.forEach((op, i) => {
      if (!('call' in op) || out[op.call]!.dir !== undefined) return
      const dir = (op.fd !== undefined ? fdAt(pid, i, op.fd) : undefined) ?? dirsOf(pid)[i]
      if (dir !== undefined && dir !== cwd) out[op.call]!.dir = dir
    })
  }
  return out
}

const calls = new WeakMap<object, { trace: string; calls: DeniedCall[] }>()

/** `deniedCalls` with the reads, once for the notes and judgements of one attempt (`of`). */
export function tracedCalls(trace: string, of: { readonly cwd: string }): DeniedCall[] {
  const known = calls.get(of)
  if (known?.trace === trace) return known.calls
  const made = deniedCalls(trace, of.cwd, true)
  calls.set(of, { trace, calls: made })
  return made
}

/**
 * Where a path the task named led as it named it (the observer's `R`
 * lines), when the links it went through no longer lead there: a test
 * that links the project's files into its temp folder removes the links
 * before it ends, and a refused write through one was dropped as a write
 * to that folder.
 */
export function ledTo(trace: string): (p: string) => string {
  const led = new Map<string, string>()
  for (const m of trace.matchAll(/^R "((?:[^"\\]|\\.)*)" "(.*)"$/gm))
    led.set(path.posix.normalize(cStringPath(m[1]!)), cStringPath(m[2]!))
  if (led.size === 0) return (p) => p
  const at = whereItLed()
  return (p) => {
    const raw = led.get(p)
    return raw === undefined ? p : at(p, raw)
  }
}

/** `p`, or where an `R` line says it led (`raw`) when it leads there no longer. */
function whereItLed(): (p: string, raw: string) => string {
  const real = realPathOnce()
  // A `..` after a link climbs from where the link led, as the kernel walks it.
  const walked = (p: string): string => {
    let at = '/'
    for (const part of p.split('/'))
      if (part === '..') at = path.dirname(real(at))
      else if (part !== '' && part !== '.') at = path.join(at, part)
    return at
  }
  return (p, raw) => {
    const to = walked(raw)
    return real(p) === real(to) ? p : to
  }
}

/** When a path was made; undefined where it is gone or its filesystem keeps none. */
function bornAt(abs: string): number | undefined {
  return lstatOrAbsent(abs)?.birthtimeMs || undefined
}

/** Distinct calls `parseStraceViolations` judges between yields to the event loop. */
const JUDGED_PER_TURN = 500

/** The paths a write named whose folder the task found missing (the observer's `N` lines). */
export function missingFolderWrites(trace: string): Set<string> {
  const out = new Set<string>()
  for (const m of trace.matchAll(/^N "(.*)"$/gm)) out.add(path.posix.normalize(cStringPath(m[1]!)))
  return out
}

/** The paths a command opened to truncate (the observer's `T` lines). */
export function truncatedWrites(trace: string): Set<string> {
  const out = new Set<string>()
  for (const m of trace.matchAll(/^T "(.*)"$/gm)) out.add(path.posix.normalize(cStringPath(m[1]!)))
  return out
}

/** The folders a command opened to list (the observer's `L` lines), each once. */
export function listedFolders(trace: string): string[] {
  const out = new Set<string>()
  for (const m of trace.matchAll(/^L "(.*)"$/gm)) out.add(path.posix.normalize(cStringPath(m[1]!)))
  return [...out]
}

/**
 * The write-intent calls vx's observer reported (`W <call> "<path>"`, the
 * path a C string as strace spells one), as the records `refusedWrites`
 * judges: `deny <call> <path>`, the path normalized, since the observer
 * joins a relative one to its directory as written (`/ws/./a/../b`).
 *
 * The observer reports every such call, allowed or not, as the runtime's
 * does, and the runtime kept only those outside its own write paths (a
 * task's temp directory among them). So does this, by the same prefix
 * test: a test shard's 85,000 writes to its temp directory, each judged
 * with a `realpath`, held a DTE worker's loop past its heartbeat
 * (2026-11-18). `within` is kept whatever holds it: the task's project,
 * where the runtime's built-in denies lie.
 */
export function observedWrites(
  trace: string,
  permitted?: { writable: readonly string[]; within: string },
): string[] {
  return tracedWrites(trace, permitted).records
}

/** The `R` line of the `W` line before it, which one call wrote together. */
const OWN_LED = /(?:\n[TN] ".*")*\nR "((?:[^"\\]|\\.)*)" "(.*)"/y

/**
 * `observedWrites`, with `plain`: those whose path went through no link at the
 * call, so none it goes through now was there. The others are judged by where
 * they led then.
 */
export function tracedWrites(
  trace: string,
  permitted?: { writable: readonly string[]; within: string },
): { records: string[]; plain: ReadonlySet<number> } {
  const under = (p: string, prefix: string): boolean =>
    p === prefix || p.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`)
  const records: string[] = []
  const plain = new Set<number>()
  const at = whereItLed()
  for (const m of trace.matchAll(/^W (\S+) "(.*)"$/gm)) {
    OWN_LED.lastIndex = m.index + m[0].length
    const led = OWN_LED.exec(trace)
    const own = led?.[1] === m[2] ? led![2] : undefined
    const named = path.posix.normalize(cStringPath(m[2]!))
    const p = own === undefined ? named : at(named, cStringPath(own))
    if (
      permitted !== undefined &&
      !under(p, permitted.within) &&
      permitted.writable.some((w) => under(p, w))
    )
      continue
    if (own === undefined) plain.add(records.length)
    records.push(`deny ${m[1]} ${p}`)
  }
  return { records, plain }
}

/** vx is root, and the file is another user's: what root reads anywhere but in the sandbox. */
function foreignOwner(p: string): number | undefined {
  if (process.geteuid?.() !== 0) return undefined
  const uid = statOrAbsent(p)?.uid
  return uid === 0 ? undefined : uid
}

/**
 * A write grant's path, judged after the run. It was resolved before, and is
 * not again at its last name: a link the task made there is what the grant
 * names, and what the link leads to is not.
 */
function writeAt(grant: string, real: (p: string) => string = toRealPath): string {
  const at = absolutize(grant)
  return path.join(real(path.dirname(at)), path.basename(at))
}

export async function parseStraceViolations(
  /** The trace's file, or its text already read. */
  log: string | { text: string },
  args: SandboxedRunArgs,
  baselines: { allowRead: readonly string[]; denyRead: readonly string[]; cwd: string },
  /** `widenedEntries` taken as the task started: no entry, no read parse. */
  widened: ReadonlyMap<string, ReadonlySet<string>> = new Map(),
  /** The folders a read pattern had bound whole (`ReadViews.live`): what no grant names there came later. */
  live: readonly string[] = [],
  /** When the command started. */
  startedAt = Infinity,
  /** Where write grants spelled through a link were mounted. */
  mounts: readonly string[] = [],
): Promise<SandboxViolation[]> {
  const text = typeof log === 'string' ? await Bun.file(log).text() : log.text
  if (text.length === 0) return []

  // Treat every baseAllow + sandbox.allowRead + allowWrite path as "this
  // was explicitly permitted; any -ENOENT here is the user's own missing
  // file, not a sandbox-induced denial". A write grant counts: GNU cp
  // opens its destination before creating it, and tsc probes its
  // buildinfo. Same for absolute denyRead checks below. Canonical on BOTH
  // sides — the policy is expressed in real paths (see
  // `canonicalBaselines`), so comparing a link-path here would report an
  // explicitly-allowed read as a violation.
  // An entry of a read cut around the walls that is a link is laid as
  // that link: its target is granted only by a grant of its own.
  const cut = cutLinks(args.config.walled)
  const real = realPathOnce(false)
  const allowAbs = new Set<string>([
    ...baselines.allowRead.map((p) => real(absolutize(p))),
    // A grant SRT could not mount (`bindableReads`, `bindableWrites`)
    // permits nothing.
    ...bindableReads(args.config.allowRead)
      .filter((r) => !cut.has(r))
      .map((p) => toRealPath(absolutize(p))),
    ...args.config.allowWrite.filter((w) => bindableWrites([w]).length > 0).map((w) => writeAt(w)),
  ])
  // A write glob no mount holds is a write grant too (`refusedWrites`
  // counts its scratch): cp's probe of its destination there failed a task
  // on its own output. One a read bind holds is readable; one outside the
  // workspace, never reported.
  const pendingWrites = writeGlobsOf(args.config.pendingWrites ?? [])
  // A miss where a write glob reaches is the task's own missing file, as
  // a pending one's is: `cp a logs/new.log` under `logs/*.log` opens
  // without `O_CREAT` first (conformance sandbox/write-glob-grant-new-file-passes).
  const writeGlobs = writeGlobsOf(args.config.writeGlobs ?? [])
  // A miss where a read glob reaches, too: `.env.local` under `.env*` on a
  // machine without one, or `gen` listed for `gen/*.json` before it exists. A file the host has came later, or is a wall's.
  const readGlobs = writeGlobsOf(args.config.readGlobs ?? [])
  const denyAnchors = baselines.denyRead.map((p) => toRealPath(absolutize(p)))
  const mounted = new Set([
    ...allowAbs,
    ...bindableWrites(args.config.allowWrite).map((w) => writeAt(w)),
  ])
  // A read under a widened write grant's directory is never refused, so it
  // is reported when it succeeds: an entry that was there at the start and
  // no grant covers is an input the key never saw, and so is the
  // directory's listing while it holds one. The granted files and what the
  // task made itself stay readable.
  const written = new Set(args.config.allowWrite.map((w) => writeAt(w)))
  // What a write glob covers, or a directory it may match beneath, is the
  // task's own output: `dist/esm/a.js` under `dist/**/*.js` read back.
  const rawGlobs = args.config.writeGlobs ?? []
  // `holdsMatchUnder` asks of a directory only: `**` holds any FILE path too,
  // and `config.json` read under `**/*.d.ts` would pass unreported.
  const ownOutput = (p: string): boolean =>
    underGlob(p, writeGlobs) ||
    (rawGlobs.some((g) => holdsMatchUnder(p, g)) && lstatOrAbsent(p)?.isDirectory() === true)
  // The deepest directory first: `dist` held for `dist/*.js` inside the
  // project held for `*.js` judges what is under `dist`.
  const judgedDirs = [...widened].sort(([a], [b]) => b.length - a.length)
  // Listed to expand `src/*.md` under `read: ['src/*']`: where each name in it
  // is granted, holds a grant or is one the pattern shows, none is new.
  let named: Set<string> | undefined
  const namesOf = (): Set<string> => {
    if (named !== undefined) return named
    named = new Set(args.config.globEntries)
    for (const g of [...allowAbs, ...written, ...named])
      for (let at = path.dirname(g); !named.has(at); at = path.dirname(at)) named.add(at)
    return named
  }
  const listsGranted = (abs: string): boolean => {
    if (!namesOf().has(abs) || statOrAbsent(abs)?.isDirectory() !== true) return false
    try {
      return readdirSync(abs).every((name) => {
        const at = path.join(abs, name)
        return (
          made.has(at) || namesOf().has(at) || isUnderAny(at, allowAbs) || isUnderAny(at, written)
        )
      })
    } catch {
      return false
    }
  }
  const undeclared = (abs: string): boolean => {
    if (ownOutput(abs)) return false
    for (const [dir, entries] of judgedDirs) {
      if (abs === dir)
        return [...entries].some(
          (e) => !isUnderAny(e, written) && !isUnderAny(e, allowAbs) && !ownOutput(e),
        )
      if (!atOrUnder(abs, dir)) continue
      const top = path.join(dir, path.relative(dir, abs).split(path.sep)[0]!)
      return entries.has(top) && !isUnderAny(abs, written) && !listsGranted(abs)
    }
    return false
  }

  const cameLater = (abs: string): boolean =>
    live.some((d) => atOrUnder(abs, d)) &&
    !isUnderAny(abs, written) &&
    !underGlob(abs, writeGlobs) &&
    !made.has(abs) &&
    lstatOrAbsent(abs)?.isFile() === true

  const madeSince = (abs: string): boolean => (bornAt(abs) ?? 0) >= startedAt
  const walledReads = (args.config.walled?.reads ?? []).map((p) => toRealPath(absolutize(p)))
  const walls = args.config.walled?.walls ?? []
  const walledIn = (abs: string): boolean =>
    walledReads.some((r) => atOrUnder(abs, r)) && !walls.some((w) => atOrUnder(abs, w))

  // A tool that took the workspace's absolute path for a relative one
  // (`next build` opens `<app>/tmp/ws/app/node_modules/@swc`, with no
  // sandbox too) asks for paths no host has: reported, the task failed
  // every run, and the fix line named no grant. Its folders above the
  // root (`<app>/tmp/package.json`) count only beside one that repeats
  // the root, so a project's own `tmp/` is still judged. A root project
  // at a one-folder path (`/app`) that holds that folder (`app/`) may read
  // there itself: only a path whose folder it meant is there is skipped.
  const cwd = toRealPath(baselines.cwd)
  const root = denyAnchors[0]
  const holdsItsName =
    root !== undefined &&
    cwd === root &&
    path.dirname(root) === '/' &&
    lstatOrAbsent(path.join(root, path.basename(root)))?.isDirectory() === true
  const doubled = (abs: string): 'root' | 'above' | undefined => {
    if (root === undefined || !atOrUnder(abs, cwd) || abs === cwd) return undefined
    const meant = path.join('/', path.relative(cwd, abs))
    if (atOrUnder(meant, root))
      return !holdsItsName || lstatOrAbsent(path.dirname(meant))?.isDirectory() === true
        ? 'root'
        : undefined
    return path.dirname(meant) !== '/' && atOrUnder(root, path.dirname(meant)) ? 'above' : undefined
  }
  let repeated = false
  const above = new Set<SandboxViolation>()

  const seen = new Set<string>()
  const judged = new Set<string>()
  const out: SandboxViolation[] = []
  // What the task wrote, by the observer's `W` lines: uutils `ln -sf
  // ../.env dist/x` statx-es `dist/x` before it makes the link, and that
  // miss, judged through the link once made, named the hidden `.env`.
  const made = new Set<string>()
  for (const m of text.matchAll(/^W \S+ "(.*)"$/gm))
    made.add(path.posix.normalize(cStringPath(m[1]!)))
  // What each path on a link chain is, read once for the whole trace.
  const links = new Map<string, string | null>()
  const laid = laidLinks(args.config)
  const led = ledTo(text)
  // `cat tool/../lib/f` with `lib/` granted and `tool/` not: the kernel
  // looks for `tool` first. The path reads as `lib/f`, granted, so the miss
  // was dropped, and a task with a fallback saved the wrong output.
  const inBox = [
    ...mounted,
    ...laid,
    ...(args.config.globEntries ?? []).map((p) => toRealPath(p)),
    cwd,
  ]
  const leftBehind = (spelled: string): string | undefined => {
    let at = '/'
    for (const part of spelled.split('/')) {
      if (part === '' || part === '.') continue
      if (part !== '..') {
        at = real(path.join(at, part))
        continue
      }
      if (
        denyAnchors.some((a) => atOrUnder(at, a)) &&
        !isUnderAny(at, mounted) &&
        !inBox.some((p) => atOrUnder(p, at)) &&
        statOrAbsent(at)?.isDirectory() === true
      )
        return at
      at = path.dirname(at)
    }
    return undefined
  }
  const passedThrough = (syscall: string, rawPath: string, folder: string): void => {
    const key = `..|${folder}`
    if (seen.has(key)) return
    seen.add(key)
    out.push({
      line: `${syscall}(${printable(rawPath)}) = -1 ENOENT  [${printable(folder)}]`,
      timestamp: new Date(),
      target: folder,
      path: folder,
      ignorable: ['read'],
      opened: 'read',
    })
  }
  for (const m of text.matchAll(/^N "(.*)"$/gm)) {
    const rawPath = cStringPath(m[1]!)
    if (!rawPath.includes('/../') || !existsSync(path.dirname(path.normalize(rawPath)))) continue
    const folder = leftBehind(rawPath)
    if (folder !== undefined) passedThrough('open', rawPath, folder)
  }
  const all = args.cwd === baselines.cwd ? tracedCalls(text, args) : undefined
  for (const { syscall, rawPath, errno, dir, read, writes } of all ??
    deniedCalls(text, baselines.cwd, true)) {
    if (read === true && widened.size === 0 && live.length === 0) continue
    // A suite's log repeats a call by the thousand, each judged by sync
    // stats: a test shard's 44,788 calls held the event loop 2.9 s, and a
    // DTE worker that quiet for two heartbeats was lost (main, 2026-10-25).
    // Each call is judged once, and the loop yields between batches.
    const call = `${syscall}\0${rawPath}\0${dir}\0${errno}\0${read}\0${writes}`
    if (judged.has(call)) continue
    judged.add(call)
    if (judged.size % JUDGED_PER_TURN === 0) await new Promise((r) => setImmediate(r))
    const lexical = led(absolutize(rawPath, dir ?? baselines.cwd))
    const abs = READLINKS.has(syscall)
      ? path.join(real(path.dirname(lexical)), path.basename(lexical))
      : real(lexical)
    // Only report paths under the workspace-root deny anchor — system
    // libs / /proc / /sys / etc. probes are not interesting violations.
    // A link there to a host file is the exception: the link is hidden
    // (`tools/host.txt -> /etc/hostname`), and the task failed with no line.
    const anchored = denyAnchors.some((root) => atOrUnder(abs, root))
    if (!anchored && lexical === abs) continue
    const hid =
      lexical === abs
        ? undefined
        : hiddenLink(lexical, abs, mounted, denyAnchors, links, laid, mounts)
    if (!anchored && hid === undefined) continue
    // Skip paths the user explicitly allowed (and their descendants).
    const via = hid?.holder
    if (via === undefined && errno === 'EACCES' && syscall === 'openat' && writes !== true) {
      const owner = foreignOwner(abs)
      if (owner !== undefined) {
        const line =
          `openat(${printable(rawPath)}) = -1 EACCES  [${printable(abs)}]: granted, but it is private to user ` +
          `${owner}, and vx runs as root, which in the sandbox may open its own private files only`
        if (!out.some((v) => v.line === line))
          out.push({ line, timestamp: new Date(), ignorable: ['read'] })
        continue
      }
    }
    // A folder the box lacks, passed through and left again.
    if (errno === 'ENOENT' && read !== true && via === undefined && rawPath.includes('..')) {
      const at = path.isAbsolute(rawPath) ? rawPath : `${dir ?? baselines.cwd}/${rawPath}`
      const passed = existsSync(writes === true ? path.dirname(abs) : abs)
        ? leftBehind(at)
        : undefined
      if (passed !== undefined) {
        passedThrough(syscall, rawPath, passed)
        continue
      }
    }
    if (heldBy(abs, allowAbs, denyAnchors) && via === undefined) continue
    // A grant bound as its children around a wall still grants the
    // directory: a file missing there is the task's own missing file. A
    // root project's `read: ['.']` failed every tool that tries an
    // optional file (`cat .env.local`, esbuild's virtual paths).
    // One the host has was made after the grant was listed, and is hidden.
    if (via === undefined && walledIn(abs) && !lstatOrAbsent(abs)) continue
    if (underGlob(abs, pendingWrites)) continue
    // Where the glob's directory is bound the miss was real when it was
    // asked; elsewhere only one the host lacks is (a hidden file answers ENOENT).
    if (
      errno === 'ENOENT' &&
      underGlob(abs, writeGlobs) &&
      (judgedDirs.some(([d]) => atOrUnder(path.dirname(abs), d)) || !lstatOrAbsent(abs))
    )
      continue
    if (
      errno === 'ENOENT' &&
      writes !== true &&
      (underGlob(abs, readGlobs) ||
        (args.config.readGlobHeads ?? []).some((h) => atOrUnder(h, abs))) &&
      !lstatOrAbsent(abs) &&
      !walls.some((w) => atOrUnder(abs, w))
    )
      continue
    const late = read === true && cameLater(abs)
    if (read === true && !late && !undeclared(abs)) continue
    // A hidden path answers ENOENT, as a missing one does: a probe
    // (`./gen.sh || …`, `test -x`, a PATH walk) is a refusal only where
    // the host has the file, and the task did not make it as its own output:
    // uutils `mkdir -p dist/sub` statx-es `dist/sub` under `dist/**/*.js`
    // first (conformance sandbox/deep-glob-output-passes).
    if (errno === 'ENOENT' && PROBES.has(syscall) && (!lstatOrAbsent(abs) || ownOutput(abs)))
      continue
    if (errno === 'ENOENT' && STATS.has(syscall) && made.has(path.posix.normalize(lexical)))
      continue
    const twice =
      errno === 'ENOENT' && writes !== true && !lstatOrAbsent(abs) ? doubled(abs) : undefined
    if (twice === 'root') {
      repeated = true
      continue
    }
    // Two hidden links to one file are two grants to name.
    const key = `${syscall}|${abs}|${writes}|${hid?.link ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    // The line is printed verbatim, and the trace's `\033` is decoded: a
    // denied file named `ESC ]0;…` retitled the terminal.
    const [said, shown] = [printable(rawPath), printable(abs)]
    const v: SandboxViolation =
      read === true
        ? {
            line: `${syscall}(${said}) read ${late ? 'though made since the task started' : "under a write grant's directory"}, granted no read  [${shown}]`,
            timestamp: new Date(),
            target: abs,
            path: abs,
            ignorable: ['read'],
            // Not a file the task made, nor a folder, which it may never have
            // listed (`find src` opens `.`). Its age tells only where no
            // write was seen: what another made meanwhile is no younger.
            ...(made.has(abs) ||
            (made.size === 0 && !late && madeSince(abs)) ||
            statOrAbsent(abs)?.isDirectory() === true
              ? {}
              : { through: true as const }),
          }
        : {
            line: `${syscall}(${said}) = -1 ${errno}  [${shown}]`,
            timestamp: new Date(),
            target: abs,
            path: abs,
            // An open is a read or a write depending on flags the parse
            // does not keep, and `access` may ask either — so either list
            // can silence it. A readlink only reads.
            ignorable: READLINKS.has(syscall) ? ['read'] : ['read', 'write'],
            ...(syscall === 'openat' ? { opened: writes === true ? 'write' : 'read' } : {}),
            ...(hid === undefined ? {} : { via: hid.holder, link: hid.link }),
          }
    out.push(v)
    if (twice === 'above') above.add(v)
  }
  return repeated ? out.filter((v) => !above.has(v)) : out
}

/**
 * The directory holding a link on the path the task opened, when that
 * directory is not in the sandbox, so the link is not there either: what
 * a fix must grant beside the target. A granted file the task could not
 * open this way was dropped as granted. A grant is mounted at its real path and
 * bwrap mounts no link, so `read: ['config.json']` over `config.json ->
 * conf/real.json` bound the target and left the name the task opens out;
 * judged by its real path, the ENOENT was granted and dropped, and a tool
 * that fell back on the missing file was cached green. The link is there
 * when the directory holding it is mounted; a target missing on the host
 * is missing outside the sandbox too, and outside the deny anchor the
 * host is mounted, links and all.
 */
function hiddenLink(
  lexical: string,
  real: string,
  mounted: Set<string>,
  anchors: readonly string[],
  links: Map<string, string | null>,
  /** The links a grant names, laid as they are (`linkedReads`, `linkedWrites`). */
  laid: ReadonlySet<string>,
  /** Where write grants spelled through a link were mounted: a folder there, no link. */
  mounts: readonly string[],
  /** A write: the file may be new, its folder is there. */
  write = false,
): { holder: string; link: string } | undefined {
  if (!existsSync(write ? path.dirname(real) : real)) return undefined
  const hidden = (holder: string): boolean =>
    anchors.some((a) => atOrUnder(holder, a)) && !isUnderAny(holder, mounted)
  let at = lexical
  for (let up = path.dirname(at); up !== at; at = up, up = path.dirname(at)) {
    try {
      if (!lstatSync(at).isSymbolicLink()) continue
    } catch {
      // Not on the host by this spelling: no link to judge here.
      continue
    }
    const holder = toRealPath(up)
    const link = path.join(holder, path.basename(at))
    // What a grant lays at or below the link, the path passing it, is there:
    // `gen/sub/` over `gen -> real` lays `gen/sub`, not `gen/other`.
    const below = path.join(link, path.relative(at, lexical))
    if (hidden(holder) && ![...laid].some((l) => atOrUnder(l, link) && atOrUnder(below, l)))
      return { holder, link: path.join(holder, path.basename(at), path.relative(at, lexical)) }
  }
  // With `via/` granted over `via -> dist -> real` the task met no `dist`:
  // named hidden, it failed the write that had landed.
  if (mounts.some((m) => staysIn(lexical, m, links))) return undefined
  // A link the first one leads to (`lk/a.json -> ../lk2/b.json -> …`) lies
  // on no spelling the task used: with `lk` granted, the open failed on
  // `lk2`, and the granted target dropped it, a failure no line named.
  for (const { holder, link, at: hop } of linkHops(lexical, links)) {
    if (hidden(holder) && ![...laid].some((l) => atOrUnder(l, hop) && atOrUnder(link, l)))
      return { holder, link }
  }
  return undefined
}

/**
 * Whether `p` lies in the folder `mount` and no link or `..` on the way leads
 * out of it: a path that does leaves for what the sandbox has beside the
 * mount, which the host's own tree does not tell.
 */
function staysIn(p: string, mount: string, links: Map<string, string | null>): boolean {
  if (!atOrUnder(p, mount)) return false
  let rest = p.slice(mount.length).split('/')
  let at = mount
  for (let hops = 0; rest.length > 0;) {
    const [name, ...more] = rest
    rest = more
    if (name === '' || name === '.') continue
    at = path.join(at, name!)
    if (!atOrUnder(at, mount)) return false
    if (name === '..') continue
    const to = linkText(at, links)
    // Missing on the host, it is missing in the mount too.
    if (to === undefined) return !more.includes('..')
    if (to === null) continue
    if (to.startsWith('/') || ++hops > 40) return false
    rest = [...to.split('/'), ...more]
    at = path.dirname(at)
  }
  return true
}

/** What the link at `p` points to, null for no link, undefined where nothing is; asked once a trace. */
function linkText(p: string, links: Map<string, string | null>): string | null | undefined {
  let to = links.get(p)
  if (to !== undefined) return to
  try {
    to = lstatSync(p).isSymbolicLink() ? readlinkSync(p, 'utf8') : null
  } catch {
    return undefined
  }
  links.set(p, to)
  return to
}

/** The links a task's grants lay where they lie, so a path through one is no hidden link. */
export function laidLinks(config: {
  readonly linkedReads?: readonly { readonly at: string }[]
  readonly linkedWrites?: readonly { readonly link: string }[]
  readonly walled?: { readonly reads: readonly string[]; readonly walls: readonly string[] }
}): Set<string> {
  return new Set([
    ...(config.linkedReads ?? []).map((l) => l.at),
    ...(config.linkedWrites ?? []).map((l) => l.link),
    // A read cut around the walls lays its links too (`punchedLinks`): a
    // root `node_modules -> /store/…` was a hidden link, and vite's granted
    // write through it a refusal whose fix line named the same grant.
    ...cutLinks(config.walled),
  ])
}

/**
 * Each link met resolving `p` as the kernel does, component by component
 * (a `..` after a link climbs from where the link led), with the real
 * directory holding it and the path as opened through it. Bounded as the
 * kernel's 40 hops; one that cannot be read ends the walk. `links` holds
 * each path's answer for one trace: what a link points to, or null.
 */
function linkHops(
  p: string,
  links: Map<string, string | null>,
): { holder: string; link: string; at: string }[] {
  const hops: { holder: string; link: string; at: string }[] = []
  let rest = p.split('/').filter((c) => c !== '' && c !== '.')
  let at = '/'
  for (let steps = 0; rest.length > 0 && hops.length < 40 && steps < 4096; steps++) {
    const [name, ...more] = rest
    rest = more
    if (name === '..') {
      at = path.dirname(at)
      continue
    }
    const next = path.join(at, name!)
    const to = linkText(next, links)
    if (to === undefined) break
    if (to === null) {
      at = next
      continue
    }
    hops.push({ holder: at, link: path.join(next, ...more), at: next })
    if (to.startsWith('/')) at = '/'
    rest = [...to.split('/').filter((c) => c !== '' && c !== '.'), ...more]
  }
  return hops
}

/**
 * Does a violation line match something the task said to ignore?
 *
 * The line names an operation and a target — `deny(1) file-write-create
 * /path/x`, `deny(1) system-info vfs.disk-space` — so the operation picks
 * the list and the target is matched against its patterns. Anything
 * unparseable is NOT ignored: a record we cannot classify is exactly the
 * one worth seeing. A file list matches the record's `path`, where it
 * lands, as `read` and `write` patterns are anchored and as the report's
 * own boundary judges it: a seatbelt record named through a link was
 * reported and its pattern never matched.
 */
function matchesIgnore(
  v: SandboxViolation,
  ignore: NonNullable<ResolvedSandboxConfig['ignore']>,
): boolean {
  if (v.ignorable === undefined) {
    // Named as the report prints it, with or without what it was on.
    const m = MAC_DENY_RE.exec(v.line)
    if (m === null) return false
    const said = m[2] === undefined ? [m[1]!] : [m[1]!, `${m[1]} ${m[2]}`]
    return (ignore.operations ?? []).some((pat) =>
      said.some((s) => pat === s || new Bun.Glob(pat).match(s)),
    )
  }
  if (v.target === undefined || v.through === true) return false
  const proxy = PROXY_DENY_RE.test(v.line)
  for (const which of v.ignorable) {
    const listed = ignore[which]
    if (listed === undefined) continue
    if (which === 'read' || which === 'write') {
      if (ignoresPath(listed)(v.path ?? v.target)) return true
      continue
    }
    const patterns = proxy ? listed.map(hostKey) : listed
    const subject = v.target
    // An entry with no port is every port, as in `allow.network`.
    const host = proxy ? subject.replace(/:\d+$/, '') : subject
    if (
      patterns.some((pat) => [subject, host].some((s) => pat === s || new Bun.Glob(pat).match(s)))
    )
      return true
  }
  return false
}

function linkAt(at: string): { via: string; link: string } {
  const via = toRealPath(path.dirname(at))
  return { via, link: path.join(via, path.basename(at)) }
}

/** A seatbelt record: the operation, and what it was on where it names one. */
const MAC_DENY_RE = /deny\(\d+\)\s+(\S+)(?:\s+(.+?))?\s*$/

/**
 * Split a seatbelt record into the pieces the filters need. A record with
 * no path (a `system-info` probe) keeps its target — it is not a boundary
 * crossing, and the task can grant it.
 */
function describeMacViolation(line: string): Partial<SandboxViolation> {
  const proxy = PROXY_DENY_RE.exec(line)
  if (proxy !== null) return { target: hostKey(proxy[1]!), ignorable: ['network'] }
  const m = MAC_DENY_RE.exec(line)
  if (m?.[2] === undefined) return {}
  const [op, target] = [m[1]!, m[2]]
  const which = op.startsWith('file-read')
    ? 'read'
    : op.startsWith('file-write')
      ? 'write'
      : op === 'system-info' || op === 'sysctl-read'
        ? 'systemInfo'
        : op === 'mach-lookup' || op === 'mach-register'
          ? 'machLookup'
          : op.startsWith('network')
            ? 'network'
            : undefined
  return {
    target,
    ...(target.startsWith('/') ? { path: toRealPath(target) } : {}),
    // The record names the link refused, whatever it leads to.
    ...(which === 'read' && target.startsWith('/') && lstatOrAbsent(target)?.isSymbolicLink()
      ? linkAt(target)
      : {}),
    ...(which !== undefined ? { ignorable: [which] } : {}),
  }
}

/**
 * The violations a task's report should carry: inside the project or
 * under a withheld dependency (`linked`), or a write that landed through
 * a widened file grant (`landed`) wherever it is, minus the loopback
 * denial no config can avoid, minus what the task chose to ignore.
 * Exported so a test can drive it with either platform's line shape
 * without needing that platform.
 *
 * `write: ['~/.toolstate']` binds the home folder writable on Linux, so
 * `~/.profile` written beside it landed on the host; dropped at the
 * project's wall it went unreported under a green run (2026-12-12).
 * `own` (the task's temp root, SRT's default write paths) is the task's
 * to write.
 */
export function reportableViolations(
  violations: readonly SandboxViolation[],
  opts: {
    within: string
    linked?: readonly string[]
    own?: readonly string[]
    config: ResolvedSandboxConfig
    /**
     * The repository's git data (`gitDataDirs`): a write refused there is
     * no violation, as one past the wall is not. `go build` at a Go repo's
     * root ran `git status`, whose index refresh tried `.git/index.lock`:
     * the task failed on it, and the fix line's grant was refused.
     */
    sealed?: () => readonly string[]
  },
): SandboxViolation[] {
  // A record the producer did not describe is a seatbelt one, straight
  // from SRT's store — parse it here so the filters below never see a
  // platform's line format.
  const reported = reportedWithin(opts.within, opts.linked ?? [])
  let own: string[] | undefined
  const landedOutside = (v: SandboxViolation): boolean => {
    if (v.landed !== true || v.path === undefined) return false
    own ??= (opts.own ?? []).map(toRealPath)
    return !own.some((d) => atOrUnder(v.path!, d))
  }
  // A write the task's own glob grants and no mount holds (the folder is
  // outside the project): the file is gone, whatever folder it was for.
  const lost = (opts.config.writeGlobs ?? []).map((g) => new Bun.Glob(g))
  const lostGranted = (v: SandboxViolation): boolean =>
    v.path !== undefined && v.line.includes(SCRATCH_LOST) && lost.some((g) => g.match(v.path!))
  const sealed = sealedWrite(opts.sealed)
  return filterIgnored(
    loopbackNoise(
      describe(violations).filter(
        (v) => (reported(v) && !sealed(v)) || landedOutside(v) || lostGranted(v),
      ),
      opts.config,
    ),
    opts.config.ignore,
  )
}

/**
 * The writes refused OUTSIDE the project, as distinct paths: the denials
 * `reportableViolations` drops at the wall. A read there is the walk every
 * process makes from `/`, but a refused write is the task failing to put
 * something it needed: `bun build --compile` extracting a cross-compile
 * runtime into `~/.bun/install/cache` said only "Failed to extract
 * executable" and the report named nothing (2026-09-29). Never a
 * violation — a failed task's hint (`runSandboxed`). The kernel's
 * pseudo-files, a descriptor's non-path, and what `skip` names (the task's
 * own temp root, SRT's default write paths) are left out: Linux's observer
 * records every write ATTEMPT, and a write to `/dev/null` or the task's
 * `TMPDIR` landed.
 */
export function refusedWritesOutside(
  violations: readonly SandboxViolation[],
  opts: {
    within: string
    linked?: readonly string[]
    config: ResolvedSandboxConfig
    skip: readonly string[]
    /** As `reportableViolations` takes it: a write refused there is listed here. */
    sealed?: () => readonly string[]
  },
): string[] {
  const within = reportedWithin(opts.within, opts.linked ?? [])
  const sealed = sealedWrite(opts.sealed)
  const reported = (v: SandboxViolation): boolean => within(v) && !sealed(v)
  const skip = ['/dev', '/proc', '/sys', ...opts.skip.map(toRealPath)]
  const paths = new Set<string>()
  for (const v of filterIgnored(describe(violations), opts.config.ignore)) {
    // Write-only: a strace record is ignorable as a read OR a write, and
    // names a READ (a sibling's file at the wall is the sandbox working).
    const write = v.ignorable?.length === 1 && v.ignorable[0] === 'write'
    // Absolute only: a descriptor the runtime writes through (`/proc/self/fd/N`)
    // canonicalizes to `anon_inode:[eventfd]`, which names no place.
    // One that landed is a violation already (`reportableViolations`).
    if (v.path === undefined || !path.isAbsolute(v.path) || !write || reported(v)) continue
    // Nor one a wall kept: no grant opens that (`keptReadOnly`).
    if (v.landed === true || v.kept === true) continue
    if (!skip.some((s) => atOrUnder(v.path!, s))) paths.add(v.path)
  }
  // `mkdir -p ~/.cache/tool` is refused at each directory on its way;
  // the one it wanted is the deepest.
  const above = new Set<string>()
  for (const p of paths)
    for (let d = path.dirname(p); !above.has(d); d = path.dirname(d)) above.add(d)
  return [...paths].filter((p) => !above.has(p))
}

/**
 * The paths outside the project a read was denied that exist on this
 * machine, files first: the reads `reportableViolations` drops at the
 * wall. A task that failed on one said only what its tool says for a
 * missing file — `tsc` extending a root `tsconfig.base.json` read "File
 * not found" — and nothing named the sandbox (2026-10-02). Never a
 * violation — a failed task's hint (`runSandboxed`). What a process walks
 * through to reach its cwd (the project's ancestors) and what `skip` names
 * are left out, as is a path that does not exist on the host: that miss
 * is the tool's own.
 */
export function hiddenReadsOutside(
  violations: readonly SandboxViolation[],
  opts: {
    within: string
    linked?: readonly string[]
    config: ResolvedSandboxConfig
    skip: readonly string[]
  },
): string[] {
  const reported = reportedWithin(opts.within, opts.linked ?? [])
  const home = toRealPath(opts.within)
  const skip = opts.skip.map(toRealPath)
  const found = new Map<string, boolean>()
  for (const v of filterIgnored(describe(violations), opts.config.ignore)) {
    // Through a hidden link the link is what to grant: a grant of its
    // target alone left it hidden, and the same note came back.
    const p = v.link ?? v.path
    if (p === undefined || v.hint === true || !v.ignorable?.includes('read') || reported(v))
      continue
    if (found.has(p) || atOrUnder(home, p) || skip.some((s) => atOrUnder(p, s))) continue
    try {
      found.set(p, statSync(p).isDirectory())
    } catch {
      // Not on the host either: the tool's own miss.
    }
  }
  return [...found].sort((a, b) => Number(a[1]) - Number(b[1])).map(([p]) => p)
}

/**
 * A write refused under one of `dirs`, never one that landed (that is a
 * violation). Asked only once a write is: a passing task names none.
 */
function sealedWrite(dirs?: () => readonly string[]): (v: SandboxViolation) => boolean {
  if (dirs === undefined) return () => false
  let known: readonly string[] | undefined
  return (v) =>
    v.path !== undefined &&
    v.landed !== true &&
    (v.opened === 'write' || (v.ignorable?.length === 1 && v.ignorable[0] === 'write')) &&
    (known ??= dirs()).some((d) => atOrUnder(v.path!, d))
}

/** Every record described: a seatbelt one parsed, a Linux one as produced. */
function describe(violations: readonly SandboxViolation[]): SandboxViolation[] {
  return violations.map((v) =>
    v.target === undefined ? { ...v, ...describeMacViolation(v.line) } : v,
  )
}

/**
 * Drop the loopback denial no grant can avoid.
 *
 * A runtime that opens a dual-stack socket reaches 127.0.0.1 as
 * ::ffff:127.0.0.1, and seatbelt's only host tokens are `localhost` and
 * `*` — no rule vx or SRT can write names that form. The first connect is
 * denied, the runtime retries on AF_INET and succeeds (measured
 * 2026-09-05: `fetch` to its own `Bun.serve` port returns 200 with one
 * `deny(1) network-outbound` logged). It happens for a task's own server
 * under `localBinding`, and again for SRT's filtering proxy whenever the
 * task declared any network at all. The record has no address and no
 * config can silence it, so under either grant it is noise.
 *
 * It is not a hole for the traffic that matters: a connection that tried
 * to leave the machine goes through that proxy, which reports it WITH its
 * host and port — a line this keeps.
 */
function loopbackNoise(
  violations: SandboxViolation[],
  config: ResolvedSandboxConfig,
): SandboxViolation[] {
  const loopbackGranted = localBindingOn(config) || config.network !== undefined
  if (!loopbackGranted) return violations
  return violations.filter((v) => !/deny\(\d+\)\s+network-outbound\s*$/.test(v.line))
}

/**
 * Keep only denials on a path inside `within`, or inside one of `linked`.
 *
 * A task may not leave its project — that is enforced by the deny anchor at
 * the workspace root — but being STOPPED at the wall is the sandbox
 * working, not a finding. Every process walks from `/` down to its own cwd
 * (`bun build --compile` lists each directory on the way; traced
 * 2026-09-05), and no configuration can declare that away.
 *
 * What is worth reporting is an undeclared touch of the project's OWN
 * files: the cache key folds this project's inputs, so that is the read
 * that makes a cached artifact wrong. A record with no path at all — a
 * `system-info` probe — is kept, since it is not a boundary crossing and
 * the task can grant it.
 *
 * `linked` are the workspace packages core withheld from a cached task's
 * `node_modules` grant because its key does not answer for them. A denial
 * there is the task reaching for a dependency through its own link — the
 * read that would have been a stale hit, a finding and not the wall.
 * Canonical already: sandbox/request.ts takes them from link targets.
 */
function reportedWithin(
  within: string,
  linked: readonly string[],
): (v: SandboxViolation) => boolean {
  const roots = [toRealPath(within), ...linked]
  // `root === '/'` would otherwise compare against `'//'` and drop
  // everything — the one prefix that needs no separator appended.
  const prefixes = roots.map((root) => (root.endsWith(path.sep) ? root : root + path.sep))
  const under = (p: string): boolean =>
    roots.some((root, i) => p === root || p.startsWith(prefixes[i]!))
  // A read behind a link the project holds (`shared -> ../lib/shared`) is
  // the project's: its grant is the directory holding the link. Judged by
  // the target alone, the hint named the file behind it again and again.
  return (v) => v.path === undefined || under(v.path) || (v.via !== undefined && under(v.via))
}

/**
 * Apply the task's own `sandbox.ignore` lists on top of whatever the
 * macOS log monitor and the Linux strace pass produced: a record is
 * dropped when a list its operation names (`matchesIgnore`) holds a
 * pattern equal to its target or matching it as a glob. Not SRT's
 * per-command substring match, which is what the defaults installed in
 * `initSandbox` use on the macOS side.
 */
function filterIgnored(
  violations: SandboxViolation[],
  ignore: ResolvedSandboxConfig['ignore'],
): SandboxViolation[] {
  if (ignore === undefined) return violations
  return violations.filter((v) => !matchesIgnore(v, ignore))
}

/**
 * SRT's filtering proxy records a connection it refused as `deny
 * network-outbound <host>:<port> (<reason>)`, on both platforms: the one
 * component that knows the host. Read as its own shape, so `ignore.network`
 * silences it by host; the seatbelt pattern above wants `deny(<n>)`.
 */
const PROXY_DENY_RE = /^deny network-outbound (\S+) \([^)]*\)$/

/**
 * `<host>[:<port>]` as the proxy matches it: case-blind, no trailing dot.
 * The record keeps the client's spelling (curl sends `EXAMPLE.Com`, curl
 * and Bun keep `example.com.`), so an exact match against the ignore list
 * left a refusal the task named in its report.
 */
function hostKey(target: string): string {
  // A record holds an IPv6 address bare; a list names it in brackets.
  return target
    .toLowerCase()
    .replace(/^\[([^\]]*)\]/, '$1')
    .replace(/\.(?=:\d+$|$)/, '')
}

/**
 * Linux: the write grants the task tried to remove or replace. A grant
 * bound in place is a mount point, which no call removes or renames over:
 * under `write: ['out/']` and `outputs: { files: ['out/*.js'] }`,
 * `rm -rf out && …` failed with `Read-only file system` and no word from
 * vx (2026-12-10). The grants staged for the task (`stagedOutputs`) it may
 * remove. One note, a hint: the call wrote nothing a grant does not cover.
 */
export function removedMounts(
  records: readonly string[],
  /** What the sandbox binds writable: the write grants and the write globs' folders. */
  mounts: readonly string[],
  staged: readonly string[],
  cwd: string,
  /** The grants claiming whole in outputs would stage (`stageableGrants`). */
  stageable: () => readonly string[],
  /** The workspace's root: no folder above a grant is named outside it. */
  root = cwd,
): SandboxViolation[] {
  const real = realPathOnce()
  const free = new Set(staged.map((d) => real(d)))
  const bound = new Set(mounts.map((m) => real(absolutize(m))).filter((m) => !free.has(m)))
  if (bound.size === 0) return []
  const hit = new Set<string>()
  for (const record of records) {
    const m = /^deny (\S+) (\/.*)$/s.exec(record)
    if (m === null || !/^(?:unlink|rmdir|rename)/.test(m[1]!)) continue
    const abs = path.join(real(path.dirname(m[2]!)), path.basename(m[2]!))
    if (bound.has(abs)) hit.add(abs)
  }
  if (hit.size === 0) return []
  const home = real(cwd)
  const top = real(root)
  const shown = (abs: string): string => {
    const rel = path.relative(home, abs)
    return printable(rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) ? abs : rel)
  }
  // Each folder its own advice: its contents, or, where claiming it whole
  // would stage it, `<it>/**` in outputs.
  const could = new Set(stageable().map((d) => real(d)))
  const parents = new Set<string>()
  const advice = [...hit].map((abs) => {
    // The delete may lie in a tool or a test's helper, where no command can change.
    const parent = path.dirname(abs)
    if (!atOrUnder(home, parent) && atOrUnder(parent, top))
      parents.add(`'${path.relative(home, parent)}/'`)
    if (lstatOrAbsent(abs)?.isDirectory() !== true) return `write over \`${shown(abs)}\``
    // Pasted as is: `rm -rf my out/*` removes `my` and all of `out`.
    const at = /^[\w./@+-]+$/.test(shown(abs))
      ? shown(abs)
      : `'${shown(abs).replaceAll("'", `'\\''`)}'`
    return (
      `remove what is inside (\`rm -rf ${at}/*\`)` +
      (could.has(abs)
        ? ` or claim \`${shown(abs)}/**\` in outputs, which lets the task remove it`
        : '')
    )
  })
  const line =
    `vx: the task removed or replaced ${[...hit].map((a) => `\`${shown(a)}\``).join(', ')}, ` +
    'which the sandbox mounts in place for a write grant; a mount cannot be removed, so the ' +
    `call failed. Instead, ${advice.join('; ')}` +
    (parents.size === 0
      ? '.'
      : `, or grant the folder above: \`allow: { write: [${[...parents].join(', ')}] }\`.`)
  return [{ line, timestamp: new Date(), hint: true }]
}

/**
 * Linux: the writes the sandbox's mandatory denies refused inside a write
 * grant: a shell, git, editor or agent config file (`scopedMandatoryDenies`)
 * stays read-only whatever the grant says. A task whose grant held a
 * `.bashrc` failed writing it with `Read-only file system` and no word
 * from vx (2026-12-10). A hint: no grant can cover it, but for a
 * repository's own `.git/config`, which `allow.gitConfig` lifts when the
 * task has not granted it already. An `openat2` may be a read
 * (`OPEN_EITHER`), and a mkdir of a folder there wrote nothing.
 */
export function keptReadOnly(
  records: readonly string[],
  kept: readonly string[],
  cwd: string,
  /** What another line already names (`refusedWrites`' targets): one line a refusal. */
  named: readonly string[] = [],
  /** `allow.writeRoot`'s walls (`.git`, `.vx`, the other projects), absolute and real. */
  walls: readonly string[] = [],
  /** The task's `allow.gitConfig`: granted, a kept `.git/config` has no grant left to name. */
  gitConfigGranted = false,
): SandboxViolation[] {
  if (kept.length + walls.length === 0) return []
  const real = realPathOnce()
  // A kept `.bashrc` may be a link: the write names the link, its deny the target.
  const byName = (p: string): string => path.join(real(path.dirname(p)), path.basename(p))
  // Its target only as itself: a linked `.idea -> ../shared` keeps the
  // link, not every file of the folder it names.
  const denies = kept.map(byName)
  const targets = new Set(kept.map((k) => real(k)))
  const said = new Set(named)
  const hit = new Set<string>()
  // A link or a move is recorded source first: a source is read, not written.
  let from = false
  for (const record of records) {
    const m = /^deny (\S+) (\/.*)$/s.exec(record)
    if (m === null) continue
    const source: boolean = MOVES.test(m[1]!) && !from
    from = source
    if (OPEN_EITHER.test(m[1]!) || (source && m[1]!.startsWith('link'))) continue
    const abs = byName(m[2]!)
    if (said.has(abs) || said.has(real(m[2]!))) continue
    if (m[1]!.startsWith('mkdir') && exists(abs)) continue
    if (
      denies.some((d) => atOrUnder(abs, d)) ||
      targets.has(real(m[2]!)) ||
      walls.some((w) => atOrUnder(abs, w))
    )
      hit.add(abs)
  }
  return keptLines(hit, walls, cwd, gitConfigGranted)
}

/** macOS: as `keptReadOnly`, from the refused writes themselves. */
export function keptOnMac(
  violations: readonly SandboxViolation[],
  config: Pick<ResolvedSandboxConfig, 'allowWrite' | 'gitConfig'>,
  cwd: string,
): SandboxViolation[] {
  const granted = (p: string): boolean =>
    config.allowWrite.some((g) => atOrUnder(p, toRealPath(g)) || new Bun.Glob(g).match(p))
  const hit = new Set<string>()
  for (const v of violations)
    if (
      v.path !== undefined &&
      v.ignorable?.[0] === 'write' &&
      MAC_DENY_RE.test(v.line) &&
      keptByName(v.path, config.gitConfig === true) &&
      granted(v.path)
    ) {
      v.kept = true
      hit.add(v.path)
    }
  return keptLines(hit, [], cwd, config.gitConfig === true)
}

function keptLines(
  hit: ReadonlySet<string>,
  walls: readonly string[],
  cwd: string,
  gitConfigGranted: boolean,
): SandboxViolation[] {
  if (hit.size === 0) return []
  const walled = [...hit].filter((abs) => walls.some((w) => atOrUnder(abs, w)))
  // A repository's own `.git/config` is the one kept file a grant lifts:
  // told "no grant makes one writable", a task in a project that is its
  // own repository never learned of `allow.gitConfig`.
  // Matched without case, as the deny scan's `isHit` matches it.
  const isGitConfig = (abs: string): boolean =>
    !gitConfigGranted &&
    path.basename(abs).toLowerCase() === 'config' &&
    path.basename(path.dirname(abs)).toLowerCase() === '.git'
  const gitConfig = [...hit].filter((abs) => !walled.includes(abs) && isGitConfig(abs))
  const rest = [...hit].filter((abs) => !walled.includes(abs) && !isGitConfig(abs))
  return [
    ...(walled.length === 0
      ? []
      : [
          keptLine(
            walled,
            cwd,
            'under `allow.writeRoot`, as it keeps `.git`, `.vx`, the other projects and anything new beside them',
          ),
        ]),
    ...(rest.length === 0
      ? []
      : [
          keptLine(
            rest,
            cwd,
            'inside the write grant, as it keeps every shell, git, editor and agent config file ' +
              'there (`.bashrc`, `.gitconfig`, `.vscode/`, `.mcp.json`, …)',
          ),
        ]),
    ...(gitConfig.length === 0
      ? []
      : [
          keptLine(
            gitConfig,
            cwd,
            'inside the write grant',
            '`allow: { gitConfig: true }` makes it writable for this task.',
          ),
        ]),
  ]
}

function keptLine(
  hit: readonly string[],
  cwd: string,
  why: string,
  remedy = 'no grant makes one writable. If the task needs that write, have it write elsewhere.',
): SandboxViolation {
  const home = toRealPath(cwd)
  const shown = hit.slice(0, 5).map((abs) => {
    const rel = path.relative(home, abs)
    const outside = rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`)
    return `\`${printable(outside ? abs : rel)}\``
  })
  const more = hit.length > 5 ? ` and ${hit.length - 5} more` : ''
  const line =
    `vx: the task tried to write ${shown.join(', ')}${more}, which the sandbox keeps read-only ` +
    `${why}: ${remedy}`
  return { line, timestamp: new Date(), hint: true }
}

/**
 * Linux: the connections the proxy refused, from the store records. Only
 * the write observer's records were read there, so a task denied a host
 * failed with its own `403` and no report, and one that survived the
 * refusal passed, where macOS reports the same record (2026-10-02).
 */
export function refusedConnections(records: readonly string[]): SandboxViolation[] {
  return [...new Set(records.filter((r) => PROXY_DENY_RE.test(r)))].map((line) => ({
    line,
    timestamp: new Date(),
    ...describeMacViolation(line),
  }))
}

/** Write syscalls that act on a path's last component, not what a link there names. */
const NAME_SYSCALL = /^(?:symlink|unlink|rename|rmdir|mknod|link)/

/** The paths that are a link now which a record made there, or moved something to. */
function linksMade(records: readonly string[], real: (p: string) => string): ReadonlySet<string> {
  const made = new Set<string>()
  let source = false
  for (const record of records) {
    const m = /^deny (?:symlink|(rename))\S* (\/.*)$/s.exec(record)
    if (m === null) continue
    // A move is recorded source first, then destination.
    source = m[1] !== undefined && !source
    if (source) continue
    const at = path.join(real(path.dirname(m[2]!)), path.basename(m[2]!))
    if (lstatOrAbsent(at)?.isSymbolicLink() === true) made.add(at)
  }
  return made
}

/**
 * Where `raw`, which went through no link when it was written, lay: a link the
 * task has put there since was a file or folder of its own. Judged by the link,
 * `echo a > dist/x; ln -sf ../src/a dist/x` failed a clean task for a write to
 * `src/a`.
 */
function beforeLinks(raw: string, made: ReadonlySet<string>, real: (p: string) => string): string {
  let at = '/'
  const names = raw.split('/')
  for (const [n, name] of names.entries()) {
    const next = path.join(at, name)
    if (made.has(next)) return path.join(next, ...names.slice(n + 1))
    at = real(next)
  }
  return at
}

/** The calls the observer records twice, source and destination, in that order. */
const MOVES = /^(?:rename|link)/
/**
 * SRT's observer's opens that may be reads (the strace fallback): an
 * `openat2`'s flags lie in a struct its seccomp filter cannot read, so it
 * takes every one, and its record names no flags. vx's own observer reads
 * them and reports a read as an `openat`. strace never sees one (USER_NOTIF wins over
 * TRACE), so this record is the only trace of an `openat2` read.
 */
const OPEN_EITHER = /^openat2$/
/** The calls that change only a path's timestamps. */
const TIMES = /^(?:utimensat|utimes|futimesat|utime)$/
/** What `refusedWrites` says of a write no mount held. */
const SCRATCH_LOST = "a write into the sandbox's scratch, gone when the task ended"

/** The plain opens a write-intent record names (no `openat2`: `OPEN_EITHER`). */
const OPENS = /^(?:open|openat)$/

/**
 * The writes SRT's Linux observer saw that this task's binds do not cover.
 * The observer reports every write-intent syscall as `deny <syscall>
 * <path>` (it cannot see the mount table), so a record under a path bwrap
 * binds writable — `bindableWrites` of the task's grants — was a write
 * that landed, and anything else was refused or fell into the deny
 * anchor's scratch and vanished with the sandbox. Deduplicated by syscall
 * and canonical path; only a `write` ignore list can silence one.
 *
 * Under a directory a file grant was widened to (`widened`), the bind
 * lets every write land, so there each is judged against the grants
 * themselves: `echo x > other.txt` beside `write: ['o.txt']` wrote the
 * host unreported, and `ln -f README.md o.txt` (the observer records a
 * link's or a move's source too) cached README's bytes with no read the
 * trace could see, replayed after README changed. An entry that was there
 * when the task started is reported; one the task made is its own unless
 * it outlives the task, since an atomic writer stages beside its target
 * (the reason for the widening) and renames. A made directory holds
 * nothing of its own: only a new one left behind is reported. An
 * `openat2` may be a read (`OPEN_EITHER`): where the task may read its
 * path it is nothing, elsewhere an open named for a read.
 */
export function refusedWrites(
  records: readonly string[],
  writable: readonly string[],
  /** Write globs whose writes land in the sandbox's scratch (`scratchWrites`): granted. */
  scratch: readonly string[] = [],
  /** What the sandbox mounts readable, canonical: a mkdir of what is there is no write. */
  readable: readonly string[] = [],
  /** `widenedEntries` at the task's start, and the write grants as declared. */
  widened?: {
    entries: ReadonlyMap<string, ReadonlySet<string>>
    granted: readonly string[]
    /** When the command started: an older file was there. */
    startedAt?: number
  },
  /** The task's cwd: bwrap makes it and the path to it, so a mkdir there is no write. */
  cwd?: string,
  /**
   * The records are this machine's, with the paths whose folder the task
   * found missing as it wrote (the observer's `N` lines). A call whose
   * folder is missing here too met ENOENT, as it would with no sandbox:
   * zap's `TestOpenFails` opens `./non-existent-dir/file` to see it fail;
   * judged a refused write, the green task failed, and the grant its fix
   * named made the folder, so the test failed instead. Not under a folder
   * the task asked to make. With the paths it opened to truncate (`T`
   * lines): a touch never truncates, so such an open is no touch's.
   */
  host?: { missing: ReadonlySet<string>; truncated?: ReadonlySet<string> },
  /** The sandbox's read denies, canonical: a write grant above one binds nothing in it (`heldBy`). */
  denies: readonly string[] = [],
  /** The command failed: a refused touch in its own project gets a hint then. */
  failed = false,
  /** The links a grant names, laid as they are (`laidLinks`). */
  laid: ReadonlySet<string> = new Set(),
  /** `allow.writeRoot`'s root and walls: a write under a wall is refused, whatever binds the root. */
  rootWrite?: { readonly root: string; readonly walls: readonly string[] },
  /** The globs of `scratch` no bind holds: the mask over their folder takes any write (`readOnlyMasks`). */
  unheld: readonly string[] = [],
  /** The folders a stage is bound over (`stagedEverywhere`): each takes any write, gone with it. */
  stages: readonly string[] = [],
  /** The records whose path went through no link as it was written (`tracedWrites`). */
  plain?: ReadonlySet<number>,
  /** Where write grants spelled through a link were mounted. */
  mounts: readonly string[] = [],
): SandboxViolation[] {
  const real = realPathOnce()
  // Above a wall the root is shown read-only, but for what was there.
  const aboveWalls = new Set<string>()
  for (const w of rootWrite?.walls ?? [])
    for (let d = path.dirname(w); d !== rootWrite!.root && !aboveWalls.has(d); d = path.dirname(d))
      aboveWalls.add(d)
  const newAboveWalls = (abs: string): boolean => {
    if (aboveWalls.size === 0) return false
    let at = abs
    for (let up = path.dirname(at); up !== at; at = up, up = path.dirname(at))
      if (aboveWalls.has(up)) return !aboveWalls.has(at) && !exists(at)
    return false
  }
  // A file outside the project beside what `../out/*.js` names fell in
  // that folder's scratch, and was gone under a green run.
  const maskOf = (p: string): string | undefined =>
    denies.filter((d) => atOrUnder(p, d)).sort((a, b) => b.length - a.length)[0]
  const unheldDirs = unheld.map((g) => real(globDir(g)))
  const open = new Set(unheldDirs.flatMap((d) => maskOf(d) ?? []))
  const takesAny = (abs: string): boolean => {
    const mask = maskOf(abs) ?? ''
    return open.has(mask) || stages.some((d) => atOrUnder(abs, d) && atOrUnder(d, mask || '/'))
  }
  const binds = new Set(writable.map((w) => real(absolutize(w))))
  const granted = new Set((widened?.granted ?? []).map((w) => writeAt(w, real)))
  const globs = writeGlobsOf(scratch)
  const cwdReal = cwd === undefined ? undefined : real(cwd)
  // Whether a write `binds` covers lands under a widened directory where
  // no grant covers it, and so is reported (see above).
  const undeclared = (syscall: string, abs: string, raw: string): boolean => {
    for (const [dir, entries] of widened?.entries ?? []) {
      if (abs === dir || !atOrUnder(abs, dir)) continue
      if (isUnderAny(abs, granted)) return false
      const top = path.join(dir, path.relative(dir, abs).split(path.sep)[0]!)
      if (!entries.has(top)) return exists(abs) && !(syscall.startsWith('mkdir') && abs !== top)
      if (syscall.startsWith('mkdir')) return false
      // A granted read as a link's source, or as an `openat2` (read or
      // write, `OPEN_EITHER`): the read the grant allows. Not one the
      // observer saw truncate: that wrote.
      const reads =
        syscall.startsWith('link') ||
        (OPEN_EITHER.test(syscall) && host?.truncated?.has(raw) !== true)
      return !(reads && readable.some((r) => atOrUnder(abs, r)))
    }
    return false
  }
  // Below a folder that was there no listing was taken: the file's own age tells.
  const wasThere = (abs: string): boolean =>
    [...(widened?.entries.values() ?? [])].some((entries) => entries.has(abs)) ||
    (bornAt(abs) ?? Infinity) < (widened?.startedAt ?? 0)
  const seen = new Set<string>()
  const out: SandboxViolation[] = []
  // What the task left in the scratch, by path, in the order it wrote:
  // a temp directory goes when the task removes it, an output never
  // does, and `out.log` under a `*.log` no bind held vanished with the
  // sandbox under a green run.
  const left = new Map<string, { syscall: string; raw: string; uncovered: boolean }>()
  const drop = (
    syscall: string,
    abs: string,
    raw: string,
    moveSource: boolean,
    uncovered: boolean,
  ): void => {
    if (/^(?:unlink|rmdir)/.test(syscall)) left.delete(abs)
    else if (moveSource && syscall.startsWith('rename')) {
      for (const p of left.keys()) if (atOrUnder(p, abs)) left.delete(p)
    } else if (!moveSource) left.set(abs, { syscall, raw, uncovered })
  }
  // The paths a record changes the timestamps of. `touch` opens its file
  // for writing first and, refused, sets the times by path: GNU without
  // `-c` (`O_CREAT`), uutils even with it (Ubuntu 26.04's touch, CI's
  // runners, 2026-11-12).
  const timed = new Set<string>()
  for (const record of records) {
    const m = /^deny (\S+) (\/.*)$/s.exec(record)
    if (m !== null && TIMES.test(m[1]!)) timed.add(real(m[2]!))
  }
  // The folders the task asked for: `mkdir -p gen/a` stops at the refused
  // `gen`, and its write of `gen/a/x` is still the one it wanted.
  // So are a link's and a move's destination (a move is recorded source first).
  const made = new Set<string>()
  let from = false
  for (const record of records) {
    const m = /^deny (\S+) (\/.*)$/s.exec(record)
    if (m === null) continue
    const isSource: boolean = MOVES.test(m[1]!) && !from
    from = isSource
    if (/^(?:mkdir|symlink)/.test(m[1]!) || (MOVES.test(m[1]!) && !isSource))
      made.add(path.join(real(path.dirname(m[2]!)), path.basename(m[2]!)))
  }
  const missing = new Map<string, boolean>()
  const touched = new Set<string>()
  let source = false
  // What the sandbox lays: a link in a folder outside it is not there.
  // Resolved only for a record that asks: a task behind groups may read
  // thousands of folders, and most of its writes are bound.
  let realReads: string[] | undefined
  const readsReal = (): string[] => (realReads ??= readable.map((r) => real(absolutize(r))))
  let laidThere: Set<string> | undefined
  const mounted = (): Set<string> => (laidThere ??= new Set([...binds, ...readsReal()]))
  const links = new Map<string, string | null>()
  let readsShown: Set<string> | undefined
  const shown = (): Set<string> => (readsShown ??= new Set(readsReal()))
  // An uncovered write outside the project that landed in an open mask, but
  // for a folder on the way to what a glob names.
  const gone = (syscall: string, abs: string): boolean =>
    (open.size > 0 || stages.length > 0) &&
    (cwdReal === undefined || !atOrUnder(abs, cwdReal)) &&
    takesAny(abs) &&
    !isUnderAny(abs, shown()) &&
    !(
      syscall.startsWith('mkdir') &&
      (unheldDirs.some((d) => atOrUnder(d, abs)) ||
        unheld.some((g) => holdsMatchUnder(abs, g)) ||
        inSandbox(abs, binds, readable) ||
        (cwdReal !== undefined && atOrUnder(cwdReal, abs)))
    )
  const linked = plain === undefined || plain.size === 0 ? undefined : linksMade(records, real)
  // Only the observer knows what a path was when the task wrote it: the link
  // there now, or its target's date, is the task's to set.
  const landing = (p: string, i: number): string =>
    linked === undefined || linked.size === 0 || !plain!.has(i)
      ? real(p)
      : beforeLinks(p, linked, real)
  for (const [i, record] of records.entries()) {
    const m = /^deny (\S+) (\/.*)$/s.exec(record)
    if (m === null) continue
    const [, syscall, raw] = m as unknown as [string, string, string]
    // A move is recorded source first, then destination.
    const moveSource: boolean = MOVES.test(syscall) && !source
    source = moveSource
    // A descriptor or pseudo-file is the task's, and resolving it here
    // reads vx's own: strace's log is `/dev/fd/5`, and a vx started with
    // `5>out.log` in the project reported a write to `out.log` and failed
    // a clean task (2026-10-02).
    if (/^\/(?:dev|proc)\//.test(raw)) continue
    // These act on the name itself, never through it: resolving the link
    // `ln -s ../src/a.ts dist/a` just made judged the write by `src/a.ts`,
    // and a clean task failed with a fix that granted `write: ['src/']`.
    const abs = NAME_SYSCALL.test(syscall)
      ? path.join(landing(path.dirname(raw), i), path.basename(raw))
      : landing(raw, i)
    const walledOff =
      rootWrite !== undefined &&
      (rootWrite.walls.some((w) => atOrUnder(abs, w)) || newAboveWalls(abs))
    const bound = !walledOff && heldBy(abs, binds, denies)
    // Written through a link the sandbox lacks: `dist -> build` at the
    // project root, `build/` granted. The write met ENOENT, and judged by
    // where it lands, granted, it failed the task with no line.
    const through = NAME_SYSCALL.test(syscall) ? path.dirname(raw) : raw
    const hid =
      landing(through, i) === through
        ? undefined
        : hiddenLink(through, real(through), mounted(), denies, links, laid, mounts, true)
    const viaLink =
      hid === undefined
        ? {}
        : {
            via: hid.holder,
            link: NAME_SYSCALL.test(syscall) ? path.join(hid.link, path.basename(raw)) : hid.link,
          }
    if (underGlob(abs, globs) && hid === undefined) {
      if (bound || OPEN_EITHER.test(syscall)) continue
      drop(syscall, abs, raw, moveSource, false)
      continue
    }
    if (!bound && hid === undefined && gone(syscall, abs)) {
      const reads = OPEN_EITHER.test(syscall) && host?.truncated?.has(raw) !== true
      // It met no folder, as it would with no sandbox (see `host`).
      const nowhere = host?.missing.has(raw) === true && unmadeParent(abs, made, missing)
      if (!TIMES.test(syscall) && !reads && !nowhere) drop(syscall, abs, raw, moveSource, true)
      continue
    }
    // A directory a write glob may still match beneath is the way to its
    // match: `mkdir -p dist/sub` for `dist/**/*.js` (conformance
    // sandbox/deep-glob-output-passes).
    if (bound && syscall.startsWith('mkdir') && scratch.some((g) => holdsMatchUnder(abs, g)))
      continue
    if (bound && hid === undefined && !undeclared(syscall, abs, raw)) continue
    const moved = bound && MOVES.test(syscall)
    // A directory a write bind lies in exists, since bwrap made it to mount
    // the bind: `mkdir -p node_modules/.cache/tool` under a grant of
    // `node_modules/.cache/` met EEXIST on `node_modules`, wrote nothing,
    // and the attempt failed a clean task (2026-10-03).
    // So does a wall, and what lies above one.
    if (syscall.startsWith('mkdir') && (aboveWalls.has(abs) || rootWrite?.walls.includes(abs)))
      continue
    // So does one a read grant shows, or holds: `mkdir -p src` under
    // `read: ['src']` failed a clean task the same way (X-82).
    if (!bound && syscall.startsWith('mkdir') && inSandbox(abs, binds, readable)) continue
    // pytest's `mkdir(parents=True, exist_ok=True)` of its cache's parent,
    // the cwd, met EEXIST under `sandbox: {}`, and the fix granted
    // `write: ['./']`: the whole project.
    if (!bound && syscall.startsWith('mkdir') && cwdReal !== undefined && atOrUnder(cwdReal, abs))
      continue
    // A write where the sandbox can read met the read-only bind and
    // landed nothing; a read there was granted. Either way, nothing to say:
    // judged a write, a granted `openat2(O_RDONLY)` failed a clean task.
    // One the observer saw truncate is a write, wherever it was refused.
    // Through a hidden link it met no bind: what it asked is a write's grant.
    const either =
      OPEN_EITHER.test(syscall) && host?.truncated?.has(raw) !== true && hid === undefined
    if (!bound && either && inSandbox(abs, binds, readable)) continue
    // A copy step that tries a hard link first: refused across the mounts,
    // it linked nothing, and its source is a file the task may read.
    if (!bound && moveSource && syscall.startsWith('link') && isUnderAny(abs, shown())) continue
    // A timestamp change there met the read-only bind too: no byte and no
    // time moved. `tsc -b` touches an up-to-date dependency's buildinfo when
    // its sources are newer (a branch switched and back, the dependency a
    // hit), and swallows the refusal; judged a write, the dependant failed
    // every run until `--force`.
    // A task that failed on one in its own project (`touch src/stamp`
    // under `read: ['.']`) had only `Read-only file system` to go on: a
    // hint names it then. Not a violation: its fix line would send a
    // tsc -b that failed on a type error, and swallowed the touch, to grant
    // a buildinfo (or a nested project, which vx refuses).
    if (!bound && TIMES.test(syscall) && inSandbox(abs, binds, readable)) {
      if (failed && cwdReal !== undefined && atOrUnder(abs, cwdReal)) touched.add(abs)
      continue
    }
    // So did the open of an existing file such a change follows: the
    // touch's own first try. Not a truncating one: tsc 7 rebuilding an
    // out-of-date dependency opens its buildinfo O_TRUNC, is refused, and
    // sets its time; read as a touch, the failed task named nothing.
    if (
      !bound &&
      OPENS.test(syscall) &&
      timed.has(abs) &&
      host?.truncated?.has(raw) !== true &&
      exists(abs) &&
      inSandbox(abs, binds, readable)
    )
      continue
    if (host?.missing.has(raw) === true && unmadeParent(abs, made, missing)) continue
    // Two hidden links to one folder are two grants to name.
    const key = `${syscall}|${abs}|${hid?.link ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({
      line: `${syscall}(${raw}) = a write no grant covers  [${abs}]`,
      timestamp: new Date(),
      target: abs,
      path: abs,
      ignorable: ['write'],
      ...(bound && hid === undefined ? { landed: true as const } : {}),
      ...(bound && hid === undefined && !TIMES.test(syscall) && wasThere(abs)
        ? { through: true as const }
        : {}),
      ...(walledOff ? { kept: true as const } : {}),
      ...viaLink,
      // A link's source is read, and named for a read while it is there
      // (`sandboxFix`): its bytes reach the output with no open.
      ...(moved
        ? {
            line: `${syscall}(${raw}) = a link or move no grant covers  [${abs}]`,
            // Where a move or link lands is written, never read: judged by
            // the host, `mv a.tmp a.txt` over a file there was named a read.
            ignorable: moveSource ? (['read', 'write'] as const) : (['write'] as const),
          }
        : {}),
      // Named for a read, the cheaper grant: a write grant reads too.
      ...(either
        ? {
            line: `${syscall}(${raw}) = an open no grant covers  [${abs}]`,
            ignorable: ['read', 'write'] as const,
            opened: 'read' as const,
          }
        : {}),
    })
  }
  for (const [abs, { syscall, raw, uncovered }] of left) {
    if (seen.has(`${syscall}|${abs}|`)) continue
    out.push({
      ...(uncovered ? { landed: true as const } : {}),
      line: `${syscall}(${raw}) = ${uncovered ? 'a write no grant covers' : SCRATCH_LOST}  [${abs}]`,
      timestamp: new Date(),
      target: abs,
      path: abs,
      ignorable: ['write'],
    })
  }
  if (touched.size > 0) {
    const named = [...touched].map((p) => path.relative(cwdReal!, p) || '.').join(', ')
    out.push({
      line:
        `vx: the sandbox refused to change the time of ${named}, which it shows read-only; ` +
        `a write grant lets the task touch it, if the task needs that.`,
      timestamp: new Date(),
      hint: true,
    })
  }
  return out
}

/**
 * `abs` exists inside the sandbox: a write bind lies at or under it (vx
 * made each before the spawn), a read grant that exists does, or a read
 * grant holds it and it exists. A read grant naming nothing is not
 * mounted, so neither it nor its ancestors are there.
 */
function inSandbox(abs: string, binds: Set<string>, readable: readonly string[]): boolean {
  return (
    [...binds].some((b) => atOrUnder(b, abs)) ||
    readable.some((r) => atOrUnder(r, abs) && exists(r)) ||
    (readable.some((r) => atOrUnder(abs, r)) && exists(abs))
  )
}

/** Whether the folder above `abs` is missing here, and none the task asked to make. */
function unmadeParent(
  abs: string,
  made: ReadonlySet<string>,
  /** Each folder's answer, asked once. */
  missing: Map<string, boolean>,
): boolean {
  const gone = (dir: string): boolean => {
    let m = missing.get(dir)
    if (m === undefined) missing.set(dir, (m = !exists(dir)))
    return m
  }
  for (let dir = path.dirname(abs); gone(dir); dir = path.dirname(dir)) {
    if (made.has(dir)) return false
    if (dir === path.dirname(dir)) break
  }
  return gone(path.dirname(abs))
}

function exists(p: string): boolean {
  try {
    lstatSync(p)
    return true
  } catch {
    return false
  }
}

/** Whether absolute write glob `glob` can match a path strictly under `dir`, a DIRECTORY. */
function holdsMatchUnder(dir: string, glob: string): boolean {
  const at = wildcardAt(glob)
  if (at === -1) return false
  const base = path.dirname(glob.slice(0, at + 1))
  if (!atOrUnder(dir, base) || dir === base) return false
  const rest = glob.slice(base.length + 1).split('/')
  const segs = path.relative(base, dir).split(path.sep)
  for (let i = 0; i < segs.length; i++) {
    const seg = rest[i]
    if (seg === undefined) return false
    if (seg === '**') return true
    if (!new Bun.Glob(seg).match(segs[i]!)) return false
  }
  return rest.length > segs.length
}

/** `p`, or a directory holding it, matches one of `globs`. */
function underGlob(p: string, globs: readonly WriteGlob[]): boolean {
  if (globs.length === 0) return false
  if (globs.some((g) => !g.whole && g.glob.match(p))) return true
  const whole = globs.filter((g) => g.whole)
  if (whole.length === 0) return false
  for (let at = p; ; at = path.dirname(at)) {
    if (whole.some((g) => g.glob.match(at))) return true
    if (path.dirname(at) === at) return false
  }
}

/**
 * A write glob as the judges read it: exactly what it matches (M,
 * 2026-12-11), so `gen/*` covers the folder `gen/sub` and nothing in it;
 * `<d>/**` covers `<d>` and all beneath.
 */
type WriteGlob = { glob: InstanceType<typeof Bun.Glob>; whole: boolean }

function writeGlobsOf(patterns: readonly string[]): WriteGlob[] {
  return patterns.map((p) =>
    p.endsWith('/**')
      ? { glob: globOf(p.slice(0, -3)), whole: true }
      : { glob: globOf(p), whole: false },
  )
}
