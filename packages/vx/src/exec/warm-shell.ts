// A task's shell, started before the task is asked for. A slot that frees on a
// cold run starts its next task at once, and sh's own exec was part of that
// turn: 200 `sleep 0.02` took 4.4 ms each past their sleep spawned fresh, 2.7
// ms in a shell already waiting. The spare holds no task's directory or env: it
// waits on a pipe, and the task's script, written when it is taken, moves it to
// the task's directory and exports the task's env before the command runs, so
// each task still has a shell of its own (its CPU and memory are the shell's)
// and vx keeps no process beyond a run. Linux only, where a task's pipes are
// vx's own descriptors.

import { closeSync, writeSync } from 'node:fs'
import { taskShell } from '../util/index.js'
import { groupListed, listGroup } from './kill-tree.js'
import { heldPipe, TaskPipes } from './pipes.js'
import { measureHelper, measureHelperNow } from './measure-helper.js'
import { type OffChild, spawnOff } from './spawn-off.js'

/** A shell waiting for its task's script on descriptor 3. */
export interface Spare {
  readonly child: Promise<OffChild>
  readonly pipes: TaskPipes
  /** The write end of the script's pipe; closed once the script is in. */
  readonly script: number
}

/**
 * Spares kept waiting. Four: a cold run's slots free one at a time, but a
 * spawn under load takes 2-5 ms, and with two, 1 task in 12 waited for its
 * spare or spawned fresh (500 site-shape tasks on 4 cores: 37 waited 2.2 ms
 * each; with four, 13). A run keeps one per slot (`primeSpares`).
 */
const SPARES = 4
let pool = SPARES

const spares: Spare[] = []
/** A spare that could not start (no libc pipes, a refused spawn): no more are tried. */
let off = false

// dash reads the script through its own descriptor, opened on /dev/fd/3 and
// closed on exec; the script's `exec 3<&-` closes 3, so the task inherits none.
// bash names the file it sources in every error (`/dev/fd/3: line 18: …`), so
// it evaluates what it read instead. The command is run from here, by an `eval`
// of its own: bash numbers its lines on from those of every `eval` around it.
export const WAIT =
  'if [ -n "$BASH_VERSION" ]; then eval "$(</dev/fd/3)"; else . /dev/fd/3; fi; eval "$__vx"'

function start(): Spare | undefined {
  const fds = heldPipe()
  if (fds === undefined) return undefined
  let sh: string
  try {
    sh = taskShell()
  } catch {
    // No shell on vx's PATH: the task's own spawn says so.
    closeSync(fds[0]!)
    closeSync(fds[1]!)
    return undefined
  }
  const pipes = new TaskPipes()
  // vx lists the spare's group itself, with the turn's other lines: the
  // spare runs nothing before `runOnSpare` flushes them.
  const child = spawnOff({
    cmd: [sh, '-c', WAIT],
    argv0: 'sh',
    cwd: '/',
    env: {},
    detached: true,
    held: false,
    stdio: ['ignore', ...(pipes.stdio as [number, number]), fds[0]!],
    // Its fork is made here, before the task is asked for.
    measure: measureHelperNow(),
  }).then((c) => {
    listGroup(c.pid)
    return c
  })
  const settled = child.finally(() => {
    pipes.spawned()
    closeSync(fds[0]!)
  })
  settled.catch(() => {
    off = true
    pipes.close()
    closeSync(fds[1]!)
  })
  return { child: settled, pipes, script: fds[1]! }
}

let refilling: ReturnType<typeof setImmediate> | undefined

/**
 * A large pool is filled again three at a time: their spawns, and their lines
 * to the guard, each wake a thread or a process once instead of three times.
 */
const REFILL = 3

function refill(): void {
  refilling = undefined
  if (spares.length <= pool - (pool >= 2 * SPARES ? REFILL : 1)) topUp()
}

/**
 * Keep `n` spares (at least `SPARES`), for a run whose first `n` tasks start
 * together, before any slot has freed; with four, the rest spawned fresh in
 * their slots, as did each wave of tasks ending together (500 site-shape
 * tasks at 10 slots: 1 in 20 spawned fresh; pre-spawn 0.4 -> 0.26 ms a
 * task). They start when the first task asks for one, so a
 * run that spawns nothing (a warm one) starts no shell.
 */
export function primeSpares(n: number): void {
  pool = Math.max(pool, n)
}

let warming = false

/**
 * Start the spares now, before any task asks: called at a run's first cache
 * miss, a task that will spawn. The first wave of a cold run waited ~15 ms
 * each for the helper to start and fork its spare (500 site-shape tasks);
 * the miss comes before the task's input description and output clean.
 */
export function warmSpares(): void {
  if (warming) return
  warming = true
  // The spares fork in the helper once its path is known (`measureHelperNow`).
  void measureHelper().then(() => {
    if (spares.length === 0) topUp()
  })
}

function topUp(): void {
  while (!off && spares.length < pool) {
    const s = start()
    if (s === undefined) {
      off = true
      break
    }
    spares.push(s)
  }
}

/**
 * A spare for the next task, or undefined; another starts in its place once
 * the turn is done, so the taken one gets its script, or a task with none its
 * own spawn, first: the spare's pipes and spawn message were 0.1 ms of every
 * hand-over, and its spawn queued a fresh one behind it. An empty pool
 * starts its spares now, this task's first.
 */
export function takeSpare(): Spare | undefined {
  if (spares.length === 0) topUp()
  const taken = spares.shift()
  refilling ??= setImmediate(refill)
  return taken
}

/** The pool full, each spare spawned or failed to: the descriptors it holds are then its settled set. */
export async function sparesSettled(): Promise<void> {
  topUp()
  await Promise.allSettled(spares.map((s) => s.child))
}

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
const quote = (v: string): string => `'${v.replaceAll("'", "'\\''")}'`

/**
 * Names sh sets itself at start, whatever its env holds: dash resets IFS
 * and OPTIND, sets PPID and keeps PWD only when it names the directory;
 * bash, a distro's sh, also counts SHLVL up and refuses to assign its
 * read-only names. Exported into a shell already started, they kept the
 * value given (`IFS=:` split the command's words) or ended the shell.
 */
const SHELL_SET = new Set([
  'IFS',
  'OPTIND',
  'PPID',
  'PWD',
  'SHLVL',
  'SHELLOPTS',
  'BASHOPTS',
  'UID',
  'EUID',
])

/**
 * The script a spare runs as the task: its directory by its physical path,
 * as a fresh shell's PWD names it (127 when it is gone, as a spawn into it
 * fails; the OLDPWD `cd` sets is not the task's), its env, then `command`
 * in a variable, which `WAIT` runs with its lines numbered from 1 as `sh -c`
 * does. Undefined when an env name is one sh cannot export or sets itself:
 * that task spawns fresh.
 */
export function spareScript(
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
  command: string,
): string | undefined {
  // A script past what one pipe write lands whole would hold vx's thread.
  if (command.length > SCRIPT_BYTES) return undefined
  let out = `exec 3<&-; cd -P -- ${quote(cwd)} 2>/dev/null || exit 127; unset OLDPWD; `
  for (const k in env) {
    const v = env[k]
    // Undefined unsets the name: a spawn drops it.
    if (v === undefined) continue
    if (!NAME.test(k) || SHELL_SET.has(k)) return undefined
    out += `export ${k}=${quote(v)}; `
  }
  out += `__vx=${quote(command)}\n`
  return Buffer.byteLength(out) > SCRIPT_BYTES ? undefined : out
}

/** A pipe holds 64 KiB: a script under it is written without waiting on the shell's read. */
const SCRIPT_BYTES = 60 * 1024

/**
 * Hand `spare` its script. False when the spare is gone (killed, or its
 * spawn refused): the task then spawns fresh.
 */
export async function runOnSpare(spare: Spare, script: string): Promise<OffChild | undefined> {
  let child: OffChild
  try {
    child = await spare.child
  } catch {
    return undefined
  }
  try {
    // Its group listed before it runs a line of the task.
    groupListed(child.pid)
    writeSync(spare.script, script)
  } catch {
    child.kill('SIGKILL')
    return undefined
  } finally {
    closeSync(spare.script)
  }
  child.hold()
  return child
}
