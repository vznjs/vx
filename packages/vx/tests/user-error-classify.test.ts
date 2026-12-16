// `isUserError` is how bin.ts and the scheduler decide between "print the
// message" and "print a stack / call it an internal error". A compiled vx
// carries core inside it while a workspace plugin imports @vzn/vx from
// node_modules, so a plugin's UserError is a DIFFERENT class object and
// `instanceof` is false across the copy boundary — reproduced through the
// real binary on 2026-09-03 (a plugin verb's refusal printed with a stack).
// The name is the contract that survives.

import { afterAll, describe, expect, it } from 'bun:test'
import {
  fsRefusalHint,
  gitSpawnRefusal,
  isSpawnRefused,
  isDiskFull,
  isExecutableMissing,
  isFsRefusal,
  isOutOfFds,
  isPermissionError,
  isTmpdirRefusal,
  isUserError,
  notAWorkTree,
  UserError,
} from '../src/util/index.js'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** What a UserError from ANOTHER copy of core looks like: same shape, foreign class. */
class ForeignUserError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UserError'
  }
}

describe('isUserError', () => {
  it('accepts this copy and a foreign copy alike, by name', () => {
    expect(isUserError(new UserError('x'))).toBe(true)
    expect(isUserError(new ForeignUserError('x'))).toBe(true)
    expect(new ForeignUserError('x') instanceof UserError).toBe(false) // the reason this helper exists
  })
  it('CONTROL: a plain Error, a renamed one, and a non-error are not user errors', () => {
    expect(isUserError(new Error('x'))).toBe(false)
    expect(isUserError(new TypeError('x'))).toBe(false)
    expect(isUserError(Object.assign(new Error('x'), { name: 'UserErrorish' }))).toBe(false)
    expect(isUserError({ name: 'UserError', message: 'x' })).toBe(false)
    expect(isUserError('UserError')).toBe(false)
  })
})

describe('isPermissionError', () => {
  const errno = (code: string): NodeJS.ErrnoException =>
    Object.assign(new Error(`${code}: nope`), { code })

  it('is the file system refusing a write: EACCES, EPERM, EROFS', () => {
    for (const code of ['EACCES', 'EPERM', 'EROFS'])
      expect(isPermissionError(errno(code))).toBe(true)
  })

  it('CONTROL: a missing path, a plain Error, a UserError and a non-error are not', () => {
    expect(isPermissionError(errno('ENOENT'))).toBe(false)
    expect(isPermissionError(new Error('EACCES: in the text only'))).toBe(false)
    expect(isPermissionError(new UserError('x'))).toBe(false)
    expect(isPermissionError({ code: 'EACCES' })).toBe(false)
  })
})

describe('isDiskFull and the refusal hint', () => {
  const errno = (code: string): NodeJS.ErrnoException =>
    Object.assign(new Error(`${code}: nope`), { code })

  it('is the file system out of room: ENOSPC, EDQUOT — and a refusal either way', () => {
    for (const code of ['ENOSPC', 'EDQUOT']) {
      expect(isDiskFull(errno(code))).toBe(true)
      expect(isFsRefusal(errno(code))).toBe(true)
      expect(fsRefusalHint(errno(code))).toBe('the disk that path is on is full')
    }
    expect(fsRefusalHint(errno('EACCES'))).toBe('a path vx must write is not writable by this user')
  })

  // `vx init` in a read-only checkout said "not writable by this user", which
  // sent the user to chmod a mount no user can write.
  it('a read-only file system is called one, not a permission', () => {
    expect(fsRefusalHint(errno('EROFS'))).toBe(
      'the file system that path is on is read-only; mount a writable one there',
    )
  })

  // `vx info --cache-dir=/proc` read: "EACCES: permission denied, scandir
  // '/proc/1/task/1/fdinfo' — a path vx must write is not writable".
  it('a refused listing or stat is a read, and is called one', () => {
    const at = (syscall: string) => Object.assign(errno('EACCES'), { syscall })
    expect(
      ['scandir', 'stat', 'lstat', 'readlink', 'open'].map((s) => fsRefusalHint(at(s))),
    ).toEqual([
      'a path vx must read is not readable by this user',
      'a path vx must read is not readable by this user',
      'a path vx must read is not readable by this user',
      'a path vx must read is not readable by this user',
      'a path vx must write is not writable by this user',
    ])
  })

  // An output past PATH_MAX failed its save as "internal error in p#build:
  // ENAMETOOLONG …": the path is the user's, not a defect.
  it('a path too long for the file system is a refusal, and is called one', () => {
    const long = Object.assign(errno('ENAMETOOLONG'), { syscall: 'open' })
    expect([isFsRefusal(long), fsRefusalHint(long)]).toEqual([
      true,
      'that path is longer than the file system allows; shorten it',
    ])
  })

  it('a permission code is a refusal too', () => {
    for (const code of ['EACCES', 'EPERM', 'EROFS']) expect(isFsRefusal(errno(code))).toBe(true)
  })

  it('CONTROL: a permission code is not a full disk; EIO is neither', () => {
    expect(isDiskFull(errno('EACCES'))).toBe(false)
    expect(isPermissionError(errno('ENOSPC'))).toBe(false)
    expect(isFsRefusal(errno('EIO'))).toBe(false)
    expect(isDiskFull(new Error('ENOSPC in the text only'))).toBe(false)
  })
})

describe('out of file descriptors', () => {
  const errno = (code: string): NodeJS.ErrnoException =>
    Object.assign(new Error(`${code}: nope`), { code })

  it('is EMFILE or ENFILE, and nothing else', () => {
    expect(['EMFILE', 'ENFILE', 'ENOSPC', 'EACCES'].map((c) => isOutOfFds(errno(c)))).toEqual([
      true,
      true,
      false,
      false,
    ])
    expect(isOutOfFds(new Error('EMFILE in the text only'))).toBe(false)
  })

  it('reaches the user as one line with the limit to raise, not a stack', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'vx-emfile-'))
    try {
      // The first thing a verb asks for, refused as a full fd table refuses it.
      const shim = path.join(dir, 'emfile.ts')
      await Bun.write(
        shim,
        "process.cwd = () => { throw Object.assign(new Error('EMFILE: too many open files, uv_cwd'), { code: 'EMFILE' }) }\n",
      )
      const proc = Bun.spawn(
        [process.execPath, path.resolve(import.meta.dir, '..', 'src', 'bin.ts'), 'last'],
        {
          cwd: dir,
          stdout: 'pipe',
          stderr: 'pipe',
          env: { ...process.env, BUN_OPTIONS: `--preload ${shim}` },
        },
      )
      const [err, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited])
      expect({ code, err }).toEqual({
        code: 1,
        err: 'vx: EMFILE: too many open files, uv_cwd — the process is out of file descriptors; raise the limit (ulimit -n 4096) and re-run\n',
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

// A shell whose directory was removed under it (a branch checkout, an
// `rm -rf` elsewhere): every verb, `--version` too, died with a stack.
it('a removed current directory is one line saying so, not a stack', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'vx-cwd-gone-'))
  try {
    const gone = path.join(dir, 'gone')
    mkdirSync(gone)
    const proc = Bun.spawn(
      [
        'sh',
        '-c',
        `cd "$1" && rmdir "$1" && exec "$2" "$3" --version`,
        'sh',
        gone,
        process.execPath,
        path.resolve(import.meta.dir, '..', 'src', 'bin.ts'),
      ],
      { stdout: 'pipe', stderr: 'pipe' },
    )
    const [err, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited])
    expect({ code, err }).toEqual({
      code: 1,
      err: 'vx: the current directory no longer exists — cd into the workspace again and re-run\n',
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 30_000)

describe('a git that could not be spawned', () => {
  // Every git call site tells "git is not installed" from "git ran and
  // failed" by this predicate; read as always-true, a git that exits
  // non-zero would say "install git".
  it('is ENOENT from the spawn, and nothing else', () => {
    expect(isExecutableMissing(Object.assign(new Error('not found'), { code: 'ENOENT' }))).toBe(
      true,
    )
    expect(isExecutableMissing(Object.assign(new Error('nope'), { code: 'EACCES' }))).toBe(false)
    expect(isExecutableMissing(new Error('ENOENT in the text only'))).toBe(false)
    expect(isExecutableMissing(undefined)).toBe(false)
    expect(isExecutableMissing(null)).toBe(false)
  })

  it('is one UserError naming the directory it ran in', () => {
    const err = gitSpawnRefusal('/work/repo')
    expect(err).toBeInstanceOf(UserError)
    expect(err.message).toBe(
      "vx requires git — failed to spawn 'git' (working dir: /work/repo). Install git and re-run.",
    )
  })

  it('names a process limit, not an install, when git could not start', () => {
    const err = gitSpawnRefusal(
      '/work/repo',
      Object.assign(new Error("EAGAIN: resource temporarily unavailable, posix_spawn 'git'"), {
        code: 'EAGAIN',
      }),
    )
    expect(err.code).toBe('VX_E_GIT')
    expect(err.message).toContain('vx could not start git (EAGAIN, working dir: /work/repo)')
    expect(err.message).toContain('process limit (ulimit -u')
    expect(err.message).not.toContain('Install git')
  })

  it('tells an errno from a Node argument code', () => {
    expect(isSpawnRefused(Object.assign(new Error('x'), { code: 'EAGAIN' }))).toBe(true)
    expect(
      isSpawnRefused(Object.assign(new TypeError('x'), { code: 'ERR_INVALID_ARG_TYPE' })),
    ).toBe(false)
    expect(isSpawnRefused(new Error('x'))).toBe(false)
  })
})

// A worktree bound into a container without its main checkout: its `.git`
// file names a gitdir that is not there, and "run git init" was the advice.
describe('a checkout git cannot open', () => {
  it('names the repository its .git points at, not git init', () => {
    const err = notAWorkTree('/w', 'fatal: not a git repository: /src/.git/worktrees/w')
    expect(err.message).toContain('names its repository /src/.git/worktrees/w')
    expect(err.message).not.toContain('git init')
  })

  it('says git init where there is no repository at all', () => {
    const err = notAWorkTree(
      '/w',
      'fatal: not a git repository (or any of the parent directories): .git',
    )
    expect(err.message).toContain("Run 'git init'")
  })
})

describe('isTmpdirRefusal', () => {
  // `os.tmpdir()` reads TMPDIR on every call, so each row points it at a
  // directory of its own and puts it back. The root is canonical: the
  // symlinked one is built on purpose where it is the subject.
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'vx-tmpdir-classify-')))
  const real = path.join(root, 'real')
  const link = path.join(root, 'link')
  mkdirSync(real)
  symlinkSync(real, link)
  afterAll(() => rmSync(root, { recursive: true, force: true }))
  const errno = (code: string, at: string | undefined, message = `${code}: nope`) =>
    Object.assign(new Error(message), at === undefined ? { code } : { code, path: at })
  const withTmpdir = <T>(dir: string, body: () => T): T => {
    const saved = process.env.TMPDIR
    process.env.TMPDIR = dir
    try {
      return body()
    } finally {
      if (saved === undefined) delete process.env.TMPDIR
      else process.env.TMPDIR = saved
    }
  }

  it('is a missing, not-a-directory or unwritable path under the temp directory', () => {
    withTmpdir(real, () => {
      for (const code of ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'EROFS'])
        expect(isTmpdirRefusal(errno(code, path.join(real, 'srt-obs-1')))).toBe(true)
    })
  })

  it('CONTROL: another code, a path elsewhere, and a non-error are not', () => {
    withTmpdir(real, () => {
      expect(isTmpdirRefusal(errno('EIO', path.join(real, 'x')))).toBe(false)
      expect(isTmpdirRefusal(errno('ENOSPC', path.join(real, 'x')))).toBe(false)
      expect(isTmpdirRefusal(errno('ENOENT', path.join(root, 'elsewhere')))).toBe(false)
      expect(isTmpdirRefusal({ code: 'ENOENT', path: path.join(real, 'x') })).toBe(false)
    })
  })

  it('reads the path when the error carries one, the message only when it does not', () => {
    withTmpdir(real, () => {
      const inTmp = path.join(real, 'x')
      expect(isTmpdirRefusal(errno('ENOENT', undefined, `ENOENT: mkdtemp '${inTmp}'`))).toBe(true)
      expect(
        isTmpdirRefusal(errno('ENOENT', path.join(root, 'elsewhere'), `ENOENT: see '${inTmp}'`)),
      ).toBe(false)
    })
  })

  it('a TMPDIR reached through a symlink matches the name as given AND the resolved one', () => {
    // macOS: /tmp is /private/tmp, and an error may name either side.
    withTmpdir(link, () => {
      expect(isTmpdirRefusal(errno('ENOENT', path.join(link, 'x')))).toBe(true)
      expect(isTmpdirRefusal(errno('ENOENT', path.join(real, 'x')))).toBe(true)
      expect(isTmpdirRefusal(errno('ENOENT', path.join(root, 'elsewhere')))).toBe(false)
    })
  })

  it('a TMPDIR that does not exist still matches the name as given', () => {
    const gone = path.join(root, 'gone')
    withTmpdir(gone, () => {
      expect(isTmpdirRefusal(errno('ENOENT', path.join(gone, 'x')))).toBe(true)
    })
  })
})
