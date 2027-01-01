// Shared error types used across modules to distinguish user-input
// failures (clean message only) from internal bugs (full stack trace).
//
// `bin.ts` and the scheduler consult `isUserError` to decide what to print.

import { realpathSync } from 'node:fs'
import os from 'node:os'
import { maskedLine } from './secret-mask.js'

export class UserError extends Error {
  /**
   * What an agent branches on: `VX_E_…`, printed by a verb that answers
   * JSON (`errorDocument`). The message is prose and may change; a code
   * does not. `VX_E_REFUSED` is any refusal without a code of its own.
   */
  readonly code: string
  /** The refusal laid out for a terminal (`refusal`); the message is the same in one line. */
  parts?: RefusalParts
  // Two signatures, not an optional parameter: the package-api record
  // keeps the one-argument form every plugin already calls.
  constructor(message: string)
  constructor(message: string, code: string)
  constructor(message: string, code = 'VX_E_REFUSED') {
    super(message)
    this.name = 'UserError'
    this.code = code
  }
}

/**
 * Several refusals at once (configs that do not load, names that clash, a broken graph): the first is the error and `all` names
 * each, or a rename after an upgrade took one run per config.
 */
export class ConfigsRefused extends UserError {
  constructor(readonly all: readonly UserError[]) {
    super(all[0]!.message, all[0]!.code)
    if (all[0]!.parts !== undefined) this.parts = all[0]!.parts
  }
}

/** A refusal in parts, as `ui.notice` draws it: one fact a line, why, and the fix. */
export interface RefusalParts {
  /** `info`: nothing is wrong, there is just nothing to show yet. Default `error`. */
  readonly tone?: 'info'
  readonly headline: string
  readonly what?: readonly string[]
  readonly why?: string
  readonly fix?: string
}

/**
 * A UserError whose terminal form is `parts`. Its message, what JSON and
 * logs carry, is `message` when given, else the parts in one line.
 */
export function refusal(
  parts: RefusalParts,
  opts: { code?: string; message?: string } = {},
): UserError {
  const message =
    opts.message ??
    [
      [parts.headline, ...(parts.what ?? [])].join(': '),
      ...(parts.why !== undefined ? [parts.why] : []),
      ...(parts.fix !== undefined ? [parts.fix] : []),
    ].join('; ')
  const err = new UserError(message, opts.code ?? 'VX_E_REFUSED')
  err.parts = parts
  return err
}

// A refusal that opens with the config that caused it: the schema's
// `<file>: tasks.<name> …`, the loader's `<file> has unknown field …`, and
// its `Project config <file>: …` and `Workspace config at <file> …` (a load
// that failed: a syntax error, a missing import, no default object), which
// answered VX_E_REFUSED.
const CONFIG_REFUSAL =
  /^(?:(?:Project|Workspace) config (?:at )?)?\/\S*\/(?:vx\.config|\.vx\/workspace)\.[cm]?[jt]s\b/

/**
 * The stable code of anything `bin.ts` catches. A UserError's own, but
 * `VX_E_CONFIG` for a codeless one that names its config file; then the
 * environment's refusals; anything else is a defect, `VX_E_INTERNAL`. A
 * UserError from another copy of core has no `code` when that copy
 * predates it.
 */
export function errorCode(err: unknown): string {
  if (isUserError(err)) {
    const code = (err as { code?: unknown }).code
    if (typeof code === 'string' && code !== 'VX_E_REFUSED') return code
    return CONFIG_REFUSAL.test(err.message) ? 'VX_E_CONFIG' : 'VX_E_REFUSED'
  }
  if (isOutOfFds(err)) return 'VX_E_FDS'
  if (isFsRefusal(err)) return 'VX_E_FS'
  return 'VX_E_INTERNAL'
}

/**
 * Does this argv ask for JSON (`--format json`, `--format=json`)? Then a refusal is a JSON document on stdout too, so a
 * reader of stdout gets an answer, not nothing. Args after `--` are the
 * task's, not vx's. Each flag's LAST value counts, as every verb's parser
 * keeps it: `--format json --format pretty` prints pretty.
 */
export function wantsJson(argv: readonly string[]): boolean {
  let format: string | undefined
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (a === '--') break
    if (a === '--format') format = argv[++i]
    else if (a.startsWith('--format=')) format = a.slice('--format='.length)
  }
  return format === 'json'
}

/**
 * Where a redirected `process.stdout.write` keeps the write it replaced:
 * under `--format json` every other route to stdout goes to stderr, and
 * the document still goes out through this.
 */
export const REAL_STDOUT_WRITE: unique symbol = Symbol.for('vx.stdout.realWrite')

/**
 * The JSON a verb that answers JSON prints for a refusal: one line. A
 * core code (`VX_E_…`) links its section of cli.md, which says the fix;
 * `vx docs <code>` prints the same section. A plugin's code has none.
 */
export function errorDocument(code: string, message: string): string {
  const docs = code.startsWith('VX_E_')
    ? { docs: `https://vznjs.github.io/vx/cli/#${code.toLowerCase()}` }
    : {}
  return `${JSON.stringify({ ok: false, error: { code, message, ...docs } })}\n`
}

/**
 * What a thrown value says, for a line that names its thrower. A plugin
 * may throw anything: `String(err)` read `[object Object]` for an
 * error-like `{ message }`, `undefined` for a bare `throw`, and itself threw
 * on an object with no prototype. Never throws.
 */
export function thrownMessage(err: unknown): string {
  try {
    if (typeof err === 'string') return err === '' ? 'threw an empty string' : err
    if (typeof err === 'object' && err !== null) {
      const message = (err as { message?: unknown }).message
      if (typeof message === 'string' && message !== '') return message
      if (err instanceof Error) return `threw ${err.name} with no message`
      // Masked before the cut: a secret the cut splits no longer matches
      // whole, and its head showed in the plugin's failure line.
      const raw = JSON.stringify(err)
      const json = raw === undefined ? undefined : maskedLine(raw)
      if (json !== undefined) return `threw ${json.length > 200 ? `${json.slice(0, 200)}…` : json}`
      return 'threw an object'
    }
    if (typeof err === 'bigint') return `threw ${err}n`
    return `threw ${String(err)}`
  } catch {
    return 'threw an object'
  }
}

/**
 * `instanceof UserError`, plus the same class arriving from ANOTHER COPY of
 * core. A compiled `vx` binary carries core inside it while a plugin in the
 * workspace imports `@vzn/vx` from node_modules, so a plugin's `UserError` is a
 * different class object and `instanceof` is false — a plugin verb's "bad flag
 * --x" printed as `UserError: bad flag --x` with a stack, and a REAPI refusal
 * would have read as an "internal error" (reproduced through the real binary).
 * The name is the contract that survives the copy boundary.
 */
export function isUserError(err: unknown): err is UserError {
  return err instanceof UserError || (err instanceof Error && err.name === 'UserError')
}

/**
 * An `EACCES`, `EPERM` or `EROFS` from the file system: a path vx must
 * write is not this user's to write (a root-owned `.vx`, a read-only
 * checkout). The environment's failure, reported like a UserError — one
 * line naming the path — never as an internal error with a stack.
 */
export function isPermissionError(err: unknown): err is NodeJS.ErrnoException {
  if (!(err instanceof Error)) return false
  const code = (err as NodeJS.ErrnoException).code
  return code === 'EACCES' || code === 'EPERM' || code === 'EROFS'
}

/** What follows the path in a permission error's one line. */
export const PERMISSION_HINT = 'a path vx must write is not writable by this user'

/** `ENOSPC` or `EDQUOT`: the disk a path is on is full. */
export function isDiskFull(err: unknown): err is NodeJS.ErrnoException {
  if (!(err instanceof Error)) return false
  const code = (err as NodeJS.ErrnoException).code
  return code === 'ENOSPC' || code === 'EDQUOT'
}

/**
 * `EMFILE` or `ENFILE`: the process or the system is out of file
 * descriptors. macOS starts a shell at 256, which a large workspace's
 * config load and input walk can reach; the stack it printed named a file
 * that was fine.
 */
export function isOutOfFds(err: unknown): err is NodeJS.ErrnoException {
  if (!(err instanceof Error)) return false
  const code = (err as NodeJS.ErrnoException).code
  return code === 'EMFILE' || code === 'ENFILE'
}

export const OUT_OF_FDS_HINT =
  'the process is out of file descriptors; raise the limit (ulimit -n 4096) and re-run'

/**
 * `ENAMETOOLONG`: a path past what the file system takes (PATH_MAX, 4096
 * bytes on Linux; NAME_MAX for one name). The path is the user's: an
 * output that deep failed its save as an internal error.
 */
function isNameTooLong(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && (err as NodeJS.ErrnoException).code === 'ENAMETOOLONG'
}

/** A file system refusing a path for a reason no code path caused: permission, space or length. */
export function isFsRefusal(err: unknown): err is NodeJS.ErrnoException {
  return isPermissionError(err) || isDiskFull(err) || isNameTooLong(err)
}

export const DISK_FULL_HINT = 'the disk that path is on is full'

/** What follows the path when the refused call only reads. */
const READ_PERMISSION_HINT = 'a path vx must read is not readable by this user'

/**
 * Calls that only read. `open` is either, so it keeps the write hint: the
 * reads vx opens name their own refusal (`hashFileFromDisk`).
 */
const READ_SYSCALLS = new Set(['scandir', 'stat', 'lstat', 'readlink', 'read', 'realpath'])

/** The one-line hint after a refusal's path. */
export function fsRefusalHint(err: NodeJS.ErrnoException): string {
  const { syscall, code } = err
  if (isDiskFull(err)) return DISK_FULL_HINT
  if (isNameTooLong(err)) return 'that path is longer than the file system allows; shorten it'
  // No user can write a read-only mount: "by this user" sent them to chmod.
  if (code === 'EROFS')
    return 'the file system that path is on is read-only; mount a writable one there'
  // A listing told to be a write sent the user to chmod the wrong thing.
  return READ_SYSCALLS.has(syscall ?? '') ? READ_PERMISSION_HINT : PERMISSION_HINT
}

/**
 * A file system refusal as the one line a verb ends with, for a tool with an
 * entry of its own (`vx-migrate`); undefined for any other error.
 */
export function fsRefusal(err: unknown): UserError | undefined {
  return isFsRefusal(err)
    ? new UserError(`${err.message} — ${fsRefusalHint(err)}`, errorCode(err))
    : undefined
}

/**
 * A spawn that could not run at all — Bun throws `ENOENT` ("Executable not
 * found in $PATH") synchronously from `Bun.spawn` and `Bun.spawnSync` alike.
 * Every git call site tells it from a git that ran and failed, because the
 * remedy differs: install git, not "git init".
 */
export function isExecutableMissing(err: unknown): boolean {
  return (err as NodeJS.ErrnoException)?.code === 'ENOENT'
}

/**
 * The one refusal for a git that is not on PATH, wherever vx needed it — a
 * `--affected` base, the input enumeration. A minimal image without git met a
 * stack from `defaultAffectedBase` before; the enumeration had this line and
 * the others did not.
 */
export function gitSpawnRefusal(cwd: string, err?: unknown): UserError {
  const code = (err as NodeJS.ErrnoException | undefined)?.code
  if (code === undefined || code === 'ENOENT')
    return new UserError(
      `vx requires git — failed to spawn 'git' (working dir: ${cwd}). Install git and re-run.`,
      'VX_E_NO_GIT',
    )
  // An installed git the system would not start (a process limit) was told
  // to install git, which it already was.
  const why =
    code === 'EAGAIN' || code === 'ENOMEM'
      ? "the system refused a new process, usually a process limit (ulimit -u, a container's pids limit); raise it and re-run"
      : code === 'ENOEXEC' || code === 'EACCES'
        ? `the 'git' on PATH is not a program this system can run (${Bun.which('git') ?? 'git'}); replace it and re-run`
        : isOutOfFds(err)
          ? OUT_OF_FDS_HINT
          : (err as Error).message
  return new UserError(
    `vx could not start git (${code}, working dir: ${cwd}): ${why}.`,
    // A binary that cannot run is no git at all: no edit fixes it, so watch stops.
    isOutOfFds(err)
      ? 'VX_E_FDS'
      : code === 'ENOEXEC' || code === 'EACCES'
        ? 'VX_E_NO_GIT'
        : 'VX_E_GIT',
  )
}

/** A spawn the system answered with an errno: git never ran. */
export function isSpawnRefused(err: unknown): boolean {
  // An errno (EAGAIN), never a Node argument code (ERR_INVALID_ARG_TYPE): that is vx's bug.
  const code = (err as NodeJS.ErrnoException | undefined)?.code
  return typeof code === 'string' && /^E[A-Z0-9]+$/.test(code)
}

/**
 * The one refusal for a directory git does not track, wherever vx needed it:
 * `--affected` named a missing base there, as a shallow clone, while a plain
 * run already said this.
 */
export function notAWorkTree(cwd: string, stderr = ''): UserError {
  // A `.git` file naming a repository that is not there (a worktree or a
  // submodule mounted without it, as a container's bind): `git init` is no fix.
  const gone = /not a git repository: (.+)$/m.exec(stderr)?.[1]
  if (gone !== undefined)
    return new UserError(
      `vx requires git — the checkout at ${cwd} names its repository ${gone}, which git cannot open: ` +
        `a worktree or submodule whose repository is not here. Make that repository reachable ` +
        `at that path, or run from a full clone.`,
      'VX_E_NO_GIT',
    )
  return new UserError(
    `vx requires git — ${cwd} is not inside a git work tree. ` +
      `Run 'git init' in your workspace root.${stderr ? ` (git: ${stderr})` : ''}`,
    'VX_E_NO_GIT',
  )
}

/**
 * A git that ran in `cwd` and failed: no repository there is `notAWorkTree`,
 * anything else (a corrupt index, a missing object) is git's own failure,
 * `VX_E_GIT`. Every failed `ls-files` read as "not a work tree", telling a user
 * with a broken index to `git init`.
 */
export function gitFailure(
  cwd: string,
  args: string,
  exitCode: number | null,
  stderr: string,
): UserError {
  if (/not a git repository/i.test(stderr)) return notAWorkTree(cwd, stderr)
  return new UserError(
    `git ${args} failed (${exitCode === null ? 'killed by a signal' : `exit ${exitCode}`}) in ${cwd}: ${stderr || 'no output'}. Run it there to see why.`,
    'VX_E_GIT',
  )
}

export const TMPDIR_HINT = 'point TMPDIR at a writable directory'

/**
 * A temp-directory refusal: the path is under `os.tmpdir()` and the error says
 * it is missing, a file, or not writable. The knob is TMPDIR, and a line that
 * names the path should name the knob — a minimal image's sandboxed task said
 * "EACCES … mkdtemp '/tmp/…/srt-obs-…'" and nothing else. Only for a site whose
 * path IS the temp directory by construction: a workspace under /tmp would pass
 * the path test too.
 */
export function isTmpdirRefusal(err: unknown): err is NodeJS.ErrnoException {
  if (!(err instanceof Error)) return false
  const code = (err as NodeJS.ErrnoException).code
  if (code !== 'ENOENT' && code !== 'ENOTDIR' && !isPermissionError(err)) return false
  const p = (err as NodeJS.ErrnoException).path
  const named = typeof p === 'string' ? p : err.message
  const tmp = os.tmpdir()
  // The error may name the resolved directory (macOS: /tmp is /private/tmp);
  // a temp directory that does not exist has no real path, so the name as
  // given is the only one it can carry.
  let real = tmp
  try {
    real = realpathSync(tmp)
  } catch {}
  return named.includes(tmp) || named.includes(real)
}
