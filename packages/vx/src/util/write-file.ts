import { constants } from 'node:os'
import {
  lstatSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  type Stats,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { lstat, mkdir, open, readFile, rename, rm, unlink } from 'node:fs/promises'
import path from 'node:path'
import { UserError } from './errors.js'
import { lstatOrAbsent } from './real-path.js'
import { STOP_CODES, startedIgnoring } from './hangup.js'
import { claimExitForSignal, dieOf } from './settle.js'

/** Temps a write has made and not yet renamed or removed. */
const inFlight = new Set<string>()
let exitHooked = false

function track(tmp: string): void {
  if (!exitHooked) {
    exitHooked = true
    process.on('exit', () => {
      for (const t of inFlight) {
        try {
          unlinkSync(t)
        } catch {
          // renamed already, or never made
        }
      }
    })
  }
  inFlight.add(tmp)
}

/**
 * `work`, with a stop signal ending vx through its exit hooks: the default
 * action skipped them, so a Ctrl-C in `vx lock` left a temp beside every
 * review copy it was writing, and `git status` offered them for commit.
 * vx still dies of the signal, as a script running it expects. One vx was
 * started deaf to stays ignored (`nohup vx lock`, a script's `vx lock &`), as
 * a run leaves it: the handler took it, and the lock died of a hangup.
 */
export async function exitOnStop<T>(work: () => Promise<T>): Promise<T> {
  const stop = (signal: keyof typeof STOP_CODES) => (): void => {
    claimExitForSignal()
    process.once('exit', () => dieOf(signal))
    process.exit(STOP_CODES[signal])
  }
  const handlers = (Object.keys(STOP_CODES) as (keyof typeof STOP_CODES)[])
    .filter((s) => s === 'SIGTERM' || !startedIgnoring(s))
    .map((s) => [s, stop(s)] as const)
  for (const [s, h] of handlers) process.on(s, h)
  try {
    return await work()
  } finally {
    for (const [s, h] of handlers) process.off(s, h)
  }
}

/**
 * Refuses a `file` whose directory resolves outside `root`: a repo can carry
 * `.vx ->../anywhere` (or `plugins ->...`), and checking only the file's own
 * name wrote through it. The nearest directory that exists is asked; one not
 * made yet is made under it.
 */
function refuseOutside(file: string, root: string): void {
  const top = realpathSync(root)
  for (let at = path.dirname(file); ; at = path.dirname(at)) {
    let real: string
    try {
      real = realpathSync(at)
    } catch {
      // quiet: not made yet (or a dangling link mkdir cannot make through)
      if (at === path.dirname(at)) return
      continue
    }
    const rel = path.relative(top, real)
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      throw new UserError(
        `refusing to write ${file}: ${at} resolves to ${real}, outside the workspace; remove the link and run again`,
      )
    }
    return
  }
}

/**
 * Refuses a `file` that is a symlink, or whose directory resolves outside
 * `root`: a repo can carry `vx.config.ts -> /anywhere`, and a write
 * through it lands outside the workspace. Called before the first of a
 * set of writes, so a refusal leaves none half-made.
 */
export function refuseSymlink(file: string, root: string): void {
  refuseOutside(file, root)
  let link: string
  try {
    if (!lstatSync(file).isSymbolicLink()) return
    link = readlinkSync(file)
  } catch {
    // quiet: nothing there to write through
    return
  }
  throw new UserError(
    `refusing to write ${file}: it is a symlink to ${link}; remove the link and run again`,
  )
}

/**
 * A rename over a directory (EISDIR) as a refusal naming `shown`, not a
 * stack trace; any other error as it was.
 */
function directoryInTheWay(err: unknown, shown: string): unknown {
  return (err as NodeJS.ErrnoException | null)?.code === 'EISDIR'
    ? new UserError(`cannot write ${shown}: a directory stands there; remove it and run again`)
    : err
}

/**
 * Whether `file` is a plain file holding `text` already: a write of the
 * same bytes moved its mtime, and every `vx watch` and editor on the
 * workspace took a `vx lock` that changed nothing for an edit.
 */
async function holdsText(file: string, text: string): Promise<boolean> {
  try {
    if (!(await lstat(file)).isFile()) return false
    return (await readFile(file, 'utf8')) === text
  } catch {
    // quiet: no file there, it is written
    return false
  }
}

/**
 * Makes `file` with these bytes, on the disk when it returns: a network disk
 * that is full says so only when asked to sync, and the half file was then
 * renamed over the good one.
 */
async function writeWhole(file: string, bytes: string | Uint8Array): Promise<void> {
  const fh = await open(file, 'wx').catch(async (err: NodeJS.ErrnoException) => {
    if (err.code !== 'ENOENT') throw err
    await mkdir(path.dirname(file), { recursive: true })
    return await open(file, 'wx')
  })
  try {
    await fh.writeFile(bytes)
    await fh.sync()
  } finally {
    await fh.close()
  }
}

/** A file to write: its path, its bytes, and the name a refusal shows. */
export interface PendingWrite {
  file: string
  text: string | Uint8Array
  shown: string
}

/**
 * Writes each file to a temp beside it, then renames them all over their
 * names: a reader never sees half a file, and a refusal (one outside
 * `root`, as `refuseSymlink`'s) leaves every file
 * as it was, not one new beside one old (`vx lock` said it wrote nothing
 * while the config lock held the edit). A refusal names the file the user
 * knows, never its temp.
 */
export async function writeAllOrNone(
  all: readonly PendingWrite[],
  root: string,
  /** `kept`: a file that holds its bytes already is not written (`holdsText`). */
  opts: { unchanged?: 'kept' } = {},
): Promise<void> {
  for (const f of all) refuseOutside(f.file, root)
  const files: PendingWrite[] = []
  for (const f of all)
    if (
      opts.unchanged !== 'kept' ||
      typeof f.text !== 'string' ||
      !(await holdsText(f.file, f.text))
    )
      files.push(f)
  const tag = `.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`
  let at = 0
  try {
    for (; at < files.length; at++) {
      track(files[at]!.file + tag)
      await writeWhole(files[at]!.file + tag, files[at]!.text)
    }
    // A rename over a directory fails only after the ones before it landed.
    for (at = 0; at < files.length; at++)
      if ((await lstat(files[at]!.file).catch(() => null))?.isDirectory())
        throw Object.assign(new Error('directory'), { code: 'EISDIR' })
    for (at = 0; at < files.length; at++) {
      await rename(files[at]!.file + tag, files[at]!.file)
      inFlight.delete(files[at]!.file + tag)
    }
  } catch (err) {
    // Best effort: where the write was refused the temp cannot be named
    // either (ENOTDIR), and that must not replace the refusal itself.
    await Promise.all(
      files.map((f) =>
        rm(f.file + tag, { force: true })
          .catch(() => {})
          .finally(() => inFlight.delete(f.file + tag)),
      ),
    )
    const f = files[Math.min(at, files.length - 1)]!
    const e = err as NodeJS.ErrnoException
    if (typeof e.message === 'string') e.message = e.message.split(f.file + tag).join(f.file)
    if (e.path === f.file + tag) e.path = f.file
    throw directoryInTheWay(err, f.shown)
  }
}

/**
 * Writes `text` to `file`, never through a link: a temp beside it, made
 * with O_EXCL, renamed over it. A rename replaces a link put there after
 * the check, never its target. Refused outside `root` (`refuseSymlink`).
 */
export async function writeNoFollow(file: string, text: string, root: string): Promise<void> {
  refuseSymlink(file, root)
  await mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`
  track(tmp)
  try {
    await writeWhole(tmp, text)
    await rename(tmp, file)
    inFlight.delete(tmp)
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {})
    inFlight.delete(tmp)
    // The refusal names the file the user knows, as `writeLockfile`'s does.
    const e = err as NodeJS.ErrnoException
    if (typeof e.message === 'string') e.message = e.message.split(tmp).join(file)
    if (e.path === tmp) e.path = file
    throw err
  }
}

/** A `.gitignore` that hides its whole directory from git, itself included. */
export const IGNORE_ALL = '*\n'

/**
 * Hides `dir`, a directory vx made, from git: an `IGNORE_ALL` `.gitignore`
 * in it (the Cargo / Nx convention), written only when absent, so a
 * user's own file wins. Never trusts a `.vx/.gitignore` to name it: an
 * older init's, a user's own, or a cache moved elsewhere names none.
 */
export function ignoreDir(dir: string): void {
  try {
    writeFileSync(path.join(dir, '.gitignore'), IGNORE_ALL, { flag: 'wx' })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
  }
}

/** `renameat2`'s flags: refuse a `to` that stands, or swap the two. */
const NOREPLACE = 1
const EXCHANGE = 2

interface FlaggedRename {
  /** 0, or -1 with `errno()` set. */
  call: (from: Buffer, to: Buffer, flag: number) => number
  errno: () => number
}
let flagged: FlaggedRename | null | undefined

function boundRename(): FlaggedRename | null {
  if (flagged !== undefined) return flagged
  flagged = null
  try {
    const { dlopen, FFIType, read } = require('bun:ffi') as typeof import('bun:ffi')
    const errnoAt = { args: [], returns: FFIType.ptr } as const
    if (process.platform === 'linux') {
      const { i64, ptr } = FFIType
      // glibc's soname; musl's loader answers any `libc.` name with itself, and
      // has no `renameat2` before 1.2.6: the kernel's call, by its number.
      const { syscall, __errno_location } = dlopen('libc.so.6', {
        syscall: { args: [i64, i64, ptr, i64, ptr, i64], returns: i64 },
        __errno_location: errnoAt,
      }).symbols
      const RENAMEAT2 = process.arch === 'arm64' ? 276 : 316
      const AT_FDCWD = -100
      flagged = {
        call: (from, to, flag) => Number(syscall(RENAMEAT2, AT_FDCWD, from, AT_FDCWD, to, flag)),
        errno: () => read.i32(__errno_location()!, 0),
      }
    } else if (process.platform === 'darwin') {
      const { renamex_np, __error } = dlopen('/usr/lib/libSystem.B.dylib', {
        renamex_np: { args: [FFIType.ptr, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
        __error: errnoAt,
      }).symbols
      flagged = {
        // RENAME_EXCL, RENAME_SWAP
        call: (from, to, flag) => renamex_np(from, to, flag === NOREPLACE ? 4 : 2),
        errno: () => read.i32(__error()!, 0),
      }
    }
  } catch {}
  return flagged
}

const cPath = (p: string): Buffer => Buffer.from(`${p}\0`)

const EEXIST = constants.errno.EEXIST
const ENOTEMPTY = constants.errno.ENOTEMPTY
// The call itself refused, by the filesystem (ZFS < 2.2, NFS, FUSE), the
// kernel or a seccomp profile: not an answer about `to`.
const UNSUPPORTED = new Set(
  ['EINVAL', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EPERM'].map(
    (c) => (constants.errno as Record<string, number | undefined>)[c],
  ),
)

const exists = (from: string, to: string): Error =>
  Object.assign(new Error(`EEXIST: file already exists, rename '${from}' -> '${to}'`), {
    code: 'EEXIST',
  })

/**
 * Rename the directory `from` to `to` only where nothing stands at `to`;
 * EEXIST otherwise.
 * rename(2) replaces an EMPTY directory: a sibling task's fresh `mkdir -p
 * dist` was swapped for a restored tree, and its write into the directory it
 * had just resolved failed ENOENT. Where no-replace cannot be asked, `to` is
 * made as a directory and EEXIST thrown, so the caller fills it in place:
 * slower, never a clobber.
 */
export async function renameNew(from: string, to: string): Promise<void> {
  const nr = boundRename()
  if (nr !== null) {
    if (nr.call(cPath(from), cPath(to), NOREPLACE) === 0) return
    const errno = nr.errno()
    if (errno === EEXIST || errno === ENOTEMPTY) throw exists(from, to)
    // ENOENT, EXDEV, EACCES and the rest: rename names them as node does.
    if (!UNSUPPORTED.has(errno)) {
      await rename(from, to)
      return
    }
  }
  await mkdir(to)
  throw exists(from, to)
}

/** Swap two names on Linux; false where they were not. */
function exchanged(from: string, to: string): boolean {
  return process.platform === 'linux' && boundRename()?.call(cPath(from), cPath(to), EXCHANGE) === 0
}

/**
 * Rename a file over the one standing at `to`. ext4 writes the incoming
 * file's data out when a rename replaces a file (`auto_da_alloc`), ~0.2 ms
 * each: 8,000 restored files took 1.5 s of a 1.9 s hit. The two are swapped
 * instead, as atomically, and the old one removed. `to` is named first: a
 * watcher hears both names of a swap in turn, and the other way round its last
 * word on `to` was "moved away", so it dropped the file and read it no more.
 */
export async function renameOver(from: string, to: string): Promise<void> {
  if (exchanged(to, from)) {
    try {
      await unlink(from)
      return
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return
      // A directory stood at `to`: put back, and the rename below refuses it.
      exchanged(from, to)
    }
  }
  await rename(from, to)
}

/** A file as it was last looked at: nothing there, or `'any'` for whatever stands there now. */
export type Seen = Stats | undefined | 'any'

/**
 * Puts `temp` in the place of `at`, unless `at` is no longer the file `was`
 * says: false then, and `at` stays as it is. The two are swapped and the one
 * that came out is looked at: a save between a look and a rename was gone.
 */
export function replaceSeen(temp: string, at: string, was: Seen): boolean {
  const same = (a: Stats | undefined, b: Stats | undefined): boolean =>
    a?.ino === b?.ino && a?.size === b?.size && a?.mtimeMs === b?.mtimeMs
  if (was !== 'any') {
    const laid = lstatOrAbsent(temp)
    if (was?.isDirectory() === false && exchanged(at, temp)) {
      if (same(lstatOrAbsent(temp), was)) {
        rmSync(temp, { force: true })
        return true
      }
      // Back, but for one saved over the laid file since: that is the newest.
      if (exchanged(at, temp) && same(lstatOrAbsent(temp), laid)) rmSync(temp, { force: true })
      else renameSync(temp, at)
      return false
    }
    if (!same(lstatOrAbsent(at), was)) {
      rmSync(temp, { force: true })
      return false
    }
  }
  renameSync(temp, at)
  return true
}

/**
 * Lays a file over `at` where `may` allows it. `lay` answers `replaceSeen`: for
 * one saved in between `may` is asked again, and says whose it is. One that
 * moves on and on and is no user's is written over.
 */
export function layWhere(
  at: string,
  may: (at: string) => boolean,
  lay: (was: Seen) => boolean,
): void {
  for (let tries = 3; ; tries--) {
    const was = tries === 0 ? 'any' : lstatOrAbsent(at)
    if (!may(at) || lay(was)) return
  }
}
