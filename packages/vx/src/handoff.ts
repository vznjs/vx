// A global vx hands off to the project's own, found from the workspace root,
// the one lookup every verb shares. Here for the compiled binary installed by
// hand; an npm install's launcher (npm-launcher.sh) walks the same way and
// `exec`s, which Bun cannot. The walk runs before anything else loads, through
// `Bun.Glob` and `Bun.file(…).exists()`: importing `node:fs` alone was ~1.1 ms
// of a 4 ms start.

/** The verbs that run tasks: a run of thousands keeps JSC's top tier busy. */
const RUN_VERBS = new Set(['run', 'pipeline', 'watch', 'dte'])

/**
 * Restart a compiled vx with JSC's top JIT tier (FTL) off, before anything
 * loads: its compiles never paid back within a run. A 9,603-task cold run
 * spent 0.7-3.6 s less of vx's own CPU in 3 of 3 paired rounds, a
 * nothing-changed run 13-17 % less, every wall time the same (2026-11-23).
 * JSC reads the option only at start, so it rides the environment; the
 * launcher (npm-launcher.sh) sets it on its `exec`, and the restart is only
 * for a binary run by hand, and only in a workspace whose lock is at least
 * {@link RETIER_LOCK_BYTES}. `VX_JIT_TIERED` marks it set by vx: both leave
 * the environment here, so no process vx starts inherits them. One the user
 * set is theirs.
 */
export async function retierJit(
  argv: readonly string[],
  compiled: boolean,
  cwd?: string,
): Promise<void> {
  // `1` from the npm launcher; `big` from this function's own restart, which
  // already found the lock big.
  const mark = process.env['VX_JIT_TIERED']
  const tiered = mark === '1' || mark === 'big' ? mark : undefined
  if (tiered !== undefined) {
    delete process.env['VX_JIT_TIERED']
    if (process.env['BUN_JSC_useFTLJIT'] === 'false') delete process.env['BUN_JSC_useFTLJIT']
  }
  if (!compiled || !RUN_VERBS.has(argv[0] ?? '')) return
  if (tiered !== 'big' && !(await lockAtLeast(cwd, RETIER_LOCK_BYTES))) return
  if (tiered === undefined && process.env['BUN_JSC_useFTLJIT'] === undefined) {
    try {
      process.execve?.(process.execPath, [process.execPath, ...argv], {
        ...process.env,
        BUN_JSC_useFTLJIT: 'false',
        VX_JIT_TIERED: 'big',
      })
    } catch {
      // Not restartable (the binary replaced under it): it runs as it is.
    }
  }
  normalJit()
}

/**
 * The binary starts with a lazier JIT (`--compile-jit-policy=16`); a run in a
 * workspace of {@link RETIER_LOCK_BYTES} spends long enough before its first
 * spawn that the compiles pay back: kept lazy, 1,300 projects with nothing
 * changed took ~5 % longer (2026-12-02). Below the floor a Bun may lack it.
 */
function normalJit(): void {
  if (typeof Bun.unsafe.setJITPolicy === 'function') Bun.unsafe.setJITPolicy(1)
}

/**
 * The lock size from which a hand-run binary restarts with the top tier off.
 * A short run never reaches that tier, so its restart is all cost: ~6 ms of a
 * 100-project nothing-changed run's 70 (a 16 KB lock), ~3 ms at 300 (47 KB),
 * and at 1,000 projects (156 KB) the tier off saved 11 ms of 182 and 40 ms of
 * its CPU, more than the restart (2026-11-23, min of 20-40 interleaved).
 */
export const RETIER_LOCK_BYTES = 128 * 1024

/** Whether the workspace `cwd` is in holds a `.vx/projects.lock` of `bytes` or more. */
async function lockAtLeast(cwd: string | undefined, bytes: number): Promise<boolean> {
  let file: string | null
  try {
    file = await workspaceFile(cwd ?? process.cwd())
  } catch {
    return false
  }
  // `size` is 0 for a file that is not there.
  return file !== null && Bun.file(`${workspaceRootOf(file)}/.vx/projects.lock`).size >= bytes
}

/** `vx upgrade -g`: moves only the global vx, so it never hands off. */
export function upgradesOnlyItself(argv: readonly string[]): boolean {
  return argv[0] === 'upgrade' && argv.some((a) => a === '-g' || a === '--global')
}

/**
 * The project-local vx to run instead of this one, or null: the workspace
 * root's ({@link workspaceFile}) `node_modules/@vzn/vx`, run through its
 * `.bin/vx`. Null once handed
 * off (one hop), for a vx that is not a standalone compiled binary (source;
 * an npm install, whose launcher already walked), outside a workspace,
 * when the local one is this binary, and when another user owns it.
 */
export async function localVx(
  cwd: string,
  execPath: string,
  compiled: boolean,
  uid = process.getuid?.(),
): Promise<string | null> {
  // Empty is unset, as the launcher's `[ -z "${VX_HANDED_OFF-}" ]` reads it.
  if (process.env['VX_HANDED_OFF'] || !compiled) return null
  if (execPath.includes('/node_modules/')) return null
  const file = await workspaceFile(cwd)
  if (file === null) return null
  const root = workspaceRootOf(file)
  if (!(await Bun.file(`${root}/node_modules/@vzn/vx/package.json`).exists())) return null
  const bin = `${root}/node_modules/.bin/vx`
  const { realpathSync, statSync } = await import('node:fs')
  try {
    const real = realpathSync(bin)
    // One another user planted would run as you.
    if (statSync(real).uid !== uid) return null
    return real === realpathSync(execPath) ? null : bin
  } catch {
    return null
  }
}

/**
 * The workspace config's paths under the root, in lookup order: one marks the
 * workspace root, the directory holding its `.vx`.
 */
export const WORKSPACE_CONFIG_FILENAMES = [
  '.vx/workspace.ts',
  '.vx/workspace.mts',
  '.vx/workspace.js',
  '.vx/workspace.mjs',
  // A CommonJS config (`module.exports = …`), as Vite and TS name theirs: it
  // was ignored without a word.
  '.vx/workspace.cts',
  '.vx/workspace.cjs',
]

/** The workspace root a workspace config marks: the directory above its `.vx`. */
export function workspaceRootOf(file: string): string {
  return file.slice(0, file.lastIndexOf('/.vx/')) || '/'
}

const files = new Map<string, Promise<string | null>>()

/**
 * The workspace config that marks the root for `dir`: the first
 * `.vx/workspace.*` from `dir` up to the git top-level ({@link gitTop}),
 * inclusive, or to `/` outside git. Null when there is none. Learned once per
 * directory per run: the hand-off and the workspace root share it (principle
 * 9).
 */
export function workspaceFile(dir: string): Promise<string | null> {
  let file = files.get(dir)
  if (file === undefined) {
    file = findWorkspaceFile(dir)
    files.set(dir, file)
  }
  return file
}

/** vx wrote a workspace config (`vx init`): what was learned before it is stale. */
export function workspaceFileWritten(): void {
  files.clear()
  broken.clear()
}

const workspaceNames = new Bun.Glob('workspace.*')
const broken = new Set<string>()

/**
 * The workspace config in `d`'s `.vx`: the first of the names that is a file,
 * else the first entry by one of them (a broken link, a directory), which marks
 * the root all the same, as `vx lock`'s discovery counts it, and is refused
 * there ({@link workspaceFileBroken}). A level without one costs a stat and a
 * failed open, where a stat per name was six: 9 us against 15 us from three
 * levels down, 1 us at a root holding `.vx/workspace.ts` either way (min of
 * 2000).
 */
async function workspaceEntryIn(d: string): Promise<string | null> {
  // The name `vx init` writes, first: at the root, the stat it always was.
  const first = `${d}/${WORKSPACE_CONFIG_FILENAMES[0]}`
  if (await Bun.file(first).exists()) return first
  let names: string[]
  try {
    names = [...workspaceNames.scanSync({ cwd: `${d}/.vx`, onlyFiles: false })]
  } catch {
    return null
  }
  const ranked = WORKSPACE_CONFIG_FILENAMES.filter((n) => names.includes(n.slice(4)))
  if (ranked.length === 0) return null
  // `exists()` is false for a directory and a broken link.
  for (const name of ranked)
    if (name !== WORKSPACE_CONFIG_FILENAMES[0] && (await Bun.file(`${d}/${name}`).exists()))
      return `${d}/${name}`
  const file = `${d}/${ranked[0]}`
  broken.add(file)
  return file
}

/** The workspace config {@link workspaceFile} found is no file: a broken link, a directory. */
export function workspaceFileBroken(file: string): boolean {
  return broken.has(file)
}

async function findWorkspaceFile(start: string): Promise<string | null> {
  let top = await gitTop(start)
  const passed: string[] = []
  let found: string | null = null
  for (let d = start; ; d = d.slice(0, d.lastIndexOf('/'))) {
    passed.push(d || '/')
    found = await workspaceEntryIn(d)
    if (found !== null) break
    if (d === '') break
    if (d === top) {
      // A submodule whose `.git` is a directory (added from a clone, not
      // absorbed) is a top-level by its files: git alone knows the
      // superproject tracks it. Asked only once the walk found nothing.
      const above = await superproject(d)
      if (above === null) break
      top = await gitTop(above)
    }
  }
  if (found === null && top !== null && top !== '/') found = await outerWorkspaceFile(top)
  // Every directory walked has the same answer: the loader asks for the root's.
  for (const d of passed) if (!files.has(d)) files.set(d, Promise.resolve(found))
  return found
}

/**
 * The workspace config of the repository `top` is embedded in (an untracked
 * clone with its own `.git` directory), when that repository's git does not
 * ignore it: `vx lock` lists such a repository's configs as the outer
 * workspace's, and a run from inside one stopped at its `.git`,
 * "no.vx/workspace.ts". A submodule's walk goes on already ({@link gitTop}).
 * Asked only when the walk found nothing, so a run pays nothing for it.
 */
async function outerWorkspaceFile(top: string): Promise<string | null> {
  // A worktree's `.git` is a file: another checkout, its own top-level.
  if (!(await Bun.file(`${top}/.git/HEAD`).exists())) return null
  const parent = top.slice(0, top.lastIndexOf('/')) || '/'
  const outer = await gitTop(parent)
  if (outer === null) return null
  const file = await workspaceFile(parent)
  if (file === null) return null
  try {
    // Plain `git`, as handoff imports nothing (the hand-off runs first).
    // Exit 1: not ignored, so the outer listing holds it; 0 ignored; 128 an error.
    // `./`: check-ignore reads `:x` as pathspec magic and refuses `:(literal)`.
    const rel = top.slice(outer.length + (outer === '/' ? 0 : 1))
    const p = Bun.spawnSync({
      cmd: ['git', 'check-ignore', '-q', '--', `./${rel}`],
      cwd: outer,
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'ignore',
    })
    return p.exitCode === 1 ? file : null
  } catch {
    return null
  }
}

const tops = new Map<string, Promise<string | null>>()

/** The working tree of the repository that tracks `top` as a submodule, or null. */
async function superproject(top: string): Promise<string | null> {
  const { executablePath, gitEnv } = await import('./util/index.js')
  try {
    const proc = Bun.spawn({
      cmd: [executablePath('git'), 'rev-parse', '--show-superproject-working-tree'],
      cwd: top,
      env: gitEnv(),
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'ignore',
    })
    const [out, exit] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
    const dir = out.trim()
    return exit === 0 && dir.length > 0 ? dir : null
  } catch {
    // No git: the files are all there is to go by.
    return null
  }
}

/**
 * The git top-level holding `dir`, or null outside git: the nearest `.git`
 * up from it, a directory in a clone, a file in a worktree. A submodule's
 * `.git` file points into its superproject's `.git/modules`, so the walk
 * goes on to the superproject's. Learned once per directory per run: the
 * hand-off and the workspace root walk share it (principle 9).
 */
export function gitTop(dir: string): Promise<string | null> {
  let top = tops.get(dir)
  if (top === undefined) {
    top = findGitTop(dir)
    tops.set(dir, top)
  }
  return top
}

async function findGitTop(start: string): Promise<string | null> {
  for (let d = start; ; d = d.slice(0, d.lastIndexOf('/'))) {
    // A file each: `exists()` is false for a directory.
    if (await Bun.file(`${d}/.git/HEAD`).exists()) return d || '/'
    const file = Bun.file(`${d}/.git`)
    if (await file.exists()) {
      const gitdir = await file.text().catch(() => '')
      if (!/(^|[\s/])\.git\/modules\//.test(gitdir)) return d || '/'
      // A submodule's own worktree points there too, and is a top-level:
      // git writes `commondir` in a worktree's gitdir alone.
      const to = gitdir.replace(/^gitdir:\s*/, '').trim()
      if (await Bun.file(`${to.startsWith('/') ? '' : `${d}/`}${to}/commondir`).exists())
        return d || '/'
    }
    if (d === '') return null
  }
}

/** This vx's own file: the compiled binary, else the source entry Bun runs. */
export function vxPath(): string {
  return Bun.main.startsWith('/$bunfs') ? process.execPath : Bun.main
}

/**
 * Run `bin` with this process's arguments and stdio, and exit as it does.
 * A signal sent to this vx alone (`kill`, a process manager) is passed on;
 * one the terminal sent reached the whole foreground group already, and a
 * second would read as "stop now" (npm-launcher.cjs, the same rule).
 */
export async function handOff(bin: string, args: readonly string[]): Promise<never> {
  // This vx waits out the whole run beside the tasks, and `run()`, which
  // hides the env on every verb, is never reached here. Imported here:
  // a start that hands off nothing pays nothing.
  const util = await import('./util/index.js')
  await util.hideEnvFromTasks()
  // The handlers come first: a signal landing between the spawn and them killed
  // this vx and left the local one running, orphaned. A handler runs on the
  // event loop, after the spawn returned.
  let child: Bun.Subprocess | undefined
  // One this vx was started deaf to (`&` in a script, nohup) stays so, here
  // and in the local vx, which Bun spawns with every signal at its default.
  const ignored = (['SIGINT', 'SIGHUP'] as const).filter((sig) => util.startedIgnoring(sig))
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    if (sig !== 'SIGTERM' && ignored.includes(sig)) continue
    process.on(sig, () => {
      if (!inForeground()) child?.kill(sig)
    })
  }
  try {
    child = Bun.spawn([bin, ...args], {
      stdio: ['inherit', 'inherit', 'inherit'],
      // A group stop reaches the local vx from here too (util/signal-relay.ts).
      env: {
        ...process.env,
        VX_HANDED_OFF: process.execPath,
        VX_SIGNAL_RELAY: '1',
        ...(ignored.length > 0 ? { [util.IGNORED_SIGNALS_ENV]: ignored.join(',') } : {}),
      },
    })
  } catch (err) {
    // A `.bin/vx` that lost its mode bits, or names a missing interpreter: the
    // spawn's raw error read as vx's own crash, a stack and a hint about
    // writing. Shell's codes, as the npm launcher's `exec` gives.
    const code = (err as NodeJS.ErrnoException).code
    const why =
      code === 'EACCES'
        ? 'it is not an executable file'
        : code === 'ENOENT'
          ? 'it, or the interpreter its #! line names, is missing'
          : (err as Error).message
    const { say } = await import('./ui/index.js')
    say(
      'error',
      `vx: cannot start the project's vx, ${bin}: ${why}. Reinstall the workspace's dependencies.`,
    )
    process.exit(code === 'ENOENT' ? 127 : 126)
  }
  const code = await child.exited
  const signal = child.signalCode
  if (signal === null) process.exit(code)
  // Die of a stop signal the local vx died of, as vx itself does: a shell
  // running vx in a script stops on Ctrl-C only when its child died of
  // SIGINT, and an exit 130 ran the script's next line. The code below is
  // the rest, and the fallback should the signal not land.
  if (signal === 'SIGINT' || signal === 'SIGTERM' || signal === 'SIGHUP') {
    util.dieOf(signal)
  }
  if (typeof signal === 'number') process.exit(128 + signal)
  const { constants } = await import('node:os')
  process.exit(128 + (constants.signals[signal] ?? 1))
}

function inForeground(): boolean {
  try {
    // The handed-off vx's tasks run meanwhile and could read its env: PATH alone (`helperEnv`).
    const stat = Bun.spawnSync(['ps', '-o', 'pgid=,tpgid=', '-p', String(process.pid)], {
      env: { PATH: process.env['PATH'] ?? '' },
    })
    const [pgid, tpgid] = stat.stdout.toString().trim().split(/\s+/)
    return pgid !== undefined && pgid === tpgid
  } catch {
    return false
  }
}
