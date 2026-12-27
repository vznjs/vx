import {
  fstatSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
  type Stats,
} from 'node:fs'
import path from 'node:path'
import { procfsIsOwn } from './procfs.js'

/**
 * `lstat`, or undefined for a path that is not there, a parent that is a
 * file included: Bun's `throwIfNoEntry: false` passes over ENOENT alone
 * (Node's over ENOTDIR too), and the ENOTDIR of `conf/b.txt` under a file
 * `conf` failed a key (2026-11-10), `--profile=<file>/p.json` and an output
 * under a file a past run left (2026-11-27).
 */
export function lstatOrAbsent(p: string): Stats | undefined {
  try {
    return lstatSync(p, { throwIfNoEntry: false })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOTDIR') return undefined
    throw err
  }
}

/** What `look` finds, or undefined where a folder on the way is one this user may not enter. */
export function unlessBarred<T>(look: () => T): T | undefined {
  try {
    return look()
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EACCES') return undefined
    throw err
  }
}

/** `stat` as `lstatOrAbsent` is `lstat`: a link to nothing is absent too. */
export function statOrAbsent(p: string): Stats | undefined {
  try {
    return statSync(p, { throwIfNoEntry: false })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOTDIR') return undefined
    throw err
  }
}

/**
 * A path's canonical spelling: the OS's own answer for the final path, so a key
 * or a comparison that folds the path sees one spelling.
 */
export function realPath(p: string): string {
  return realpathSync.native(p)
}

/**
 * Whether `a` and `b` are one directory: two spellings a disk folds
 * together (APFS's NFC and NFD), not two that merely compare equal.
 */
export function sameDir(a: string, b: string): boolean {
  const sa = statOrAbsent(a)
  const sb = sa === undefined ? undefined : statOrAbsent(b)
  return sb !== undefined && sa!.ino === sb.ino && sa!.dev === sb.dev
}

/**
 * `realpathSync`, for a path holding a backslash too: Bun's answers ENOENT
 * for any such path (1.4.2), so an output under `dist/a\b/` was dropped
 * from its artifact. Such a path's links are read one by one. Throws as
 * `realpathSync` does when the path is not there.
 */
export function realpathOf(p: string): string {
  try {
    return realpathSync(p)
  } catch (err) {
    if (!p.includes('\\')) throw err
    return resolveLinks(p)
  }
}

function resolveLinks(p: string): string {
  // Not `path.resolve`: it folds `link/..` lexically, and the kernel
  // takes `..` from where the link leads.
  const abs = path.isAbsolute(p) ? p : `${process.cwd()}${path.sep}${p}`
  let at = path.parse(abs).root
  const pending = abs.slice(at.length).split(path.sep).filter(Boolean).reverse()
  let hops = 0
  while (pending.length > 0) {
    const next = path.join(at, pending.pop()!)
    let link: string
    try {
      link = readlinkSync(next)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EINVAL') throw err
      at = next
      continue
    }
    // Linux's own bound on links followed in one lookup (MAXSYMLINKS).
    if (++hops > 40) {
      throw Object.assign(
        new Error(`ELOOP: too many symbolic links encountered, realpath '${p}'`),
        {
          code: 'ELOOP',
        },
      )
    }
    if (path.isAbsolute(link)) at = path.parse(link).root
    pending.push(...link.split('/').filter(Boolean).reverse())
  }
  return at
}

/**
 * Whether `abs` is the file this process's stdout or stderr writes to
 * (`vx watch build > build.log`), or one a process reading them writes
 * (`vx watch build | tee build.log`). Inside a watched project, each cycle's
 * own output was an edit, and one save ran cycles of hits forever; inside a
 * task's inputs, `vx run` withheld the save and told the task to declare
 * it. Read by device and inode: a path is not knowable from the fd on macOS.
 * A pipe's other end is found on Linux only (`pipeWrittenFiles`), on the
 * first file asked about: a terminal, or a pipe no file is behind (a CI
 * runner), matches nothing.
 */
export function ownOutputFile(): (abs: string) => boolean {
  const own = new Set<string>()
  const pipes = new Set<number>()
  for (const fd of [1, 2]) {
    try {
      const st = fstatSync(fd)
      if (st.isFile()) own.add(`${st.dev}:${st.ino}`)
      else if (st.isFIFO()) pipes.add(st.ino)
    } catch {
      // Closed: nothing written there.
    }
  }
  let piped: ReadonlySet<string> | undefined
  return (abs) => {
    piped ??= pipeWrittenFiles(pipes)
    if (own.size === 0 && piped.size === 0) return false
    try {
      const st = lstatSync(abs)
      const id = `${st.dev}:${st.ino}`
      return st.isFile() && (own.has(id) || piped.has(id))
    } catch {
      return false
    }
  }
}

/**
 * The files, as `dev:ino`, that the other processes of this session holding
 * one of `pipes` have open for writing, followed through their own pipes
 * (`vx run | grep x | tee run.log`). Not by process group: `timeout 60 vx
 * watch | tee` puts vx in a group of its own. A file outside the workspace
 * (a CI runner's own log) is never asked about.
 */
function pipeWrittenFiles(pipes: ReadonlySet<number>): ReadonlySet<string> {
  const files = new Set<string>()
  if (pipes.size === 0 || !procfsIsOwn()) return files
  const session = (pid: string): string | undefined => {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      // pid (comm) state ppid pgrp session: comm may hold spaces and parentheses.
      return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[3]
    } catch {
      return undefined
    }
  }
  const ours = session('self')
  if (ours === undefined) return files
  const held: { reads: Set<number>; writes: Set<number>; files: Set<string> }[] = []
  for (const pid of readdirSync('/proc')) {
    if (!/^\d+$/.test(pid) || pid === String(process.pid) || session(pid) !== ours) continue
    const proc = { reads: new Set<number>(), writes: new Set<number>(), files: new Set<string>() }
    let fds: string[]
    try {
      fds = readdirSync(`/proc/${pid}/fd`)
    } catch {
      continue
    }
    for (const fd of fds) {
      try {
        const link = readlinkSync(`/proc/${pid}/fd/${fd}`)
        const flags = /^flags:\s+([0-7]+)$/m.exec(readFileSync(`/proc/${pid}/fdinfo/${fd}`, 'utf8'))
        if (flags === null) continue
        // O_WRONLY or O_RDWR. A file only read (`grep -f pats.txt`) is not output.
        const writes = (Number.parseInt(flags[1]!, 8) & 3) !== 0
        const pipe = /^pipe:\[(\d+)\]$/.exec(link)
        if (pipe !== null) (writes ? proc.writes : proc.reads).add(Number(pipe[1]))
        else if (writes) {
          const st = statSync(`/proc/${pid}/fd/${fd}`)
          if (st.isFile()) proc.files.add(`${st.dev}:${st.ino}`)
        }
      } catch {
        // Closed meanwhile, or not ours to read.
      }
    }
    held.push(proc)
  }
  // Readers only: a task given vx's own stdout holds the pipe's write end,
  // and the outputs it writes are its own, not vx's log.
  const reached = new Set(pipes)
  const taken = new Set<(typeof held)[number]>()
  for (let grew = true; grew;) {
    grew = false
    for (const proc of held) {
      if (taken.has(proc) || ![...proc.reads].some((p) => reached.has(p))) continue
      taken.add(proc)
      grew = true
      for (const p of proc.writes) reached.add(p)
      for (const f of proc.files) files.add(f)
    }
  }
  return files
}
