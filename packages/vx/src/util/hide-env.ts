import { readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { ESSENTIAL_ENV } from './essential-env.js'

const PR_SET_DUMPABLE = 4

/**
 * Hide vx's environment from a same-user task. A task gets only declared
 * variables, but vx itself holds the rest. Not a boundary (`exec.sandbox` is):
 * it hides the environment, not files. On every verb.
 *
 * Linux: make vx non-dumpable, so its `/proc/<pid>/environ` (and ptrace)
 * close to the task. A child is dumpable again after `exec`, so tasks are
 * unaffected. Loading `bun:ffi` costs ~0.8 ms. `VX_DEBUG_DUMPABLE` keeps vx
 * observable: strace cannot read a non-dumpable tracee's memory, nor a
 * debugger `/proc/<pid>/fd`.
 *
 * macOS: `ps eww` reads the env strings the kernel copied above the stack, and
 * no flag closes that to the same user, so vx zeroes the values there. Bun
 * copied the env at startup, so `process.env`, and every task built from it,
 * keeps them.
 */
export async function hideEnvFromTasks(): Promise<boolean> {
  if (process.platform === 'darwin') return wipeStartupEnv()
  // `debug.dumpable` is a bool (util sits below src/settings.ts, so it reads
  // it itself, as util/timing.ts does): `0` and `false` hide too.
  const dumpable = process.env['VX_DEBUG_DUMPABLE']
  if (process.platform !== 'linux' || dumpable === 'true' || dumpable === '1') return false
  try {
    const { dlopen, FFIType } = await import('bun:ffi')
    const libc = dlopen('libc.so.6', {
      prctl: {
        args: [FFIType.i32, FFIType.u64, FFIType.u64, FFIType.u64, FFIType.u64],
        returns: FFIType.i32,
      },
    })
    const ok = libc.symbols.prctl(PR_SET_DUMPABLE, 0n, 0n, 0n, 0n) === 0
    libc.close()
    return ok
  } catch {
    // No glibc (musl names it otherwise): the env stays as readable as
    // any process's, as it was.
    return false
  }
}

/**
 * Zero the value of every startup variable a task does not see by
 * default (`ESSENTIAL_ENV` stays: every task gets it anyway). The
 * original `envp` array follows `argv`'s NULL on the stack and is never
 * moved, unlike `environ`, which `setenv` may reallocate. libc's
 * `getenv` reads that block, so it answers `''` for a wiped name; vx
 * reads `process.env`.
 */
async function wipeStartupEnv(): Promise<boolean> {
  try {
    const { dlopen, FFIType, read, toArrayBuffer, CString } = await import('bun:ffi')
    const sys = dlopen('/usr/lib/libSystem.B.dylib', {
      _NSGetArgv: { args: [], returns: FFIType.ptr },
      _NSGetArgc: { args: [], returns: FFIType.ptr },
    })
    const argv = read.ptr(sys.symbols._NSGetArgv()!, 0)
    const argc = read.i32(sys.symbols._NSGetArgc()!, 0)
    sys.close()
    const keep = new Set(ESSENTIAL_ENV)
    for (let i = argc + 1; ; i++) {
      const p = read.ptr(argv, i * 8)
      if (!p) break
      const entry = new CString(p as never).toString()
      const eq = entry.indexOf('=')
      if (eq < 0 || keep.has(entry.slice(0, eq))) continue
      new Uint8Array(toArrayBuffer(p as never, 0, Buffer.byteLength(entry))).fill(0, eq + 1)
    }
    return true
  } catch {
    return false
  }
}

/**
 * The env for a helper vx keeps running beside its tasks (the group
 * guard, a port bridge): PATH alone. Without an `env`, a spawn hands the
 * child vx's startup env, and that child, dumpable after its `exec`,
 * would show a task what `hideEnvFromTasks` hid.
 */
export function helperEnv(): Record<string, string> {
  return { PATH: process.env['PATH'] ?? '' }
}

/**
 * The env for a `git` vx runs: what git reads (`GIT_*`,
 * `XDG_CONFIG_HOME`, the essentials: `HOME`, `PATH`, and `SUDO_UID`, whose
 * repository `sudo git` accepts) and nothing else. Not `GIT_*_PATHSPECS`: vx
 * writes magic pathspecs, and a hook Emacs starts sets the literal one.
 * A git child is readable after its `exec` like any helper, and `vx
 * watch` runs git while its tasks run. Its locale is `C`: vx reads git's
 * messages (`does not exist in`, `could not open directory`), and a
 * translated git (a German `LANG`) failed every `--affected` run whose
 * branch added a `.gitattributes`. vx reads paths with `-z`, as bytes.
 */
export function gitEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [name, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    if (
      (name.startsWith('GIT_') || name === 'SUDO_UID' || ESSENTIAL_ENV.includes(name)) &&
      !name.startsWith('LC_') &&
      name !== 'LANGUAGE' &&
      !name.endsWith('_PATHSPECS')
    )
      env[name] = value
  }
  env['LC_ALL'] = 'C'
  if (env['GIT_DIR'] !== undefined && env['GIT_WORK_TREE'] === undefined) {
    if (rediscovers(env['GIT_DIR'])) delete env['GIT_DIR']
  }
  return env
}

let taskStarted = false

/** The exec layer's word that a task runs from now on (`originGitEnv`). */
export function noteTaskStart(): void {
  taskStarted = true
}

/**
 * The env for a `git` that may ask origin or run a filter: what this shell's
 * own git gets, so a proxy, an ssh agent or a token variable reaches it. Only
 * before this vx started a task: beside one, `gitEnv` alone (a task could read
 * the rest). It never prompts.
 */
export function originGitEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  if (!taskStarted) {
    for (const [name, value] of Object.entries(process.env))
      if (value !== undefined && !/^(?:GIT_|LC_|LANGUAGE$)/.test(name)) env[name] = value
  }
  return { ...env, ...gitEnv(), GIT_TERMINAL_PROMPT: '0' }
}

const rediscovered = new Map<string, boolean>()

/**
 * Whether a plain `git` where vx started finds the repository `gitDir`
 * names anyway. A linked worktree's hook exports its gitdir as GIT_DIR and
 * no GIT_WORK_TREE, and git then takes ITS cwd as the work tree's top: vx
 * runs git in the workspace root, a subfolder there, and git read every
 * file as untracked. Without the variable git finds the top itself. A
 * GIT_DIR naming any other repository (a bare one, dotfiles) is kept.
 */
function rediscovers(gitDir: string): boolean {
  const cwd = process.cwd()
  const key = `${cwd}\0${gitDir}`
  let hit = rediscovered.get(key)
  if (hit === undefined) {
    hit = false
    try {
      const abs = path.resolve(cwd, gitDir)
      let dotGit = abs
      // A linked worktree's admin dir names its checkout's `.git` file.
      try {
        dotGit = path.resolve(abs, readFileSync(path.join(abs, 'gitdir'), 'utf8').trim())
      } catch {}
      if (path.basename(dotGit) === '.git') {
        const rel = path.relative(realpathSync(path.dirname(dotGit)), realpathSync(cwd))
        hit = !rel.startsWith('..') && !path.isAbsolute(rel)
      }
    } catch {}
    rediscovered.set(key, hit)
  }
  return hit
}

/**
 * Variables that name the repository git works on (git's `local_repo_env`),
 * which a nested repository's git must not inherit. A pre-commit hook runs
 * vx with `GIT_INDEX_FILE` or `GIT_DIR` naming the OUTER repository, and
 * the nested listing read the outer index: a file the nested repository
 * tracks under an ignore rule fell out of the inputs, a stale hit. git
 * clears the same list for a submodule's commands; config variables stay.
 */
export const LOCAL_REPO_ENV = new Set([
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_DIR',
  'GIT_GRAFT_FILE',
  'GIT_IMPLICIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_INTERNAL_SUPER_PREFIX',
  'GIT_NO_REPLACE_OBJECTS',
  'GIT_OBJECT_DIRECTORY',
  'GIT_PREFIX',
  'GIT_REPLACE_REF_BASE',
  'GIT_SHALLOW_FILE',
  'GIT_WORK_TREE',
])

/** `gitEnv` for a git that works in another repository than vx's own. */
export function outsideRepoEnv(): Record<string, string> {
  const env = gitEnv()
  for (const name of LOCAL_REPO_ENV) delete env[name]
  return env
}
