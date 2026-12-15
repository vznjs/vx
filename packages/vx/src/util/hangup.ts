// Did this process start with SIGHUP ignored? `nohup` and a supervisor
// that wants a job to outlive its terminal say so through the inherited
// disposition, and a `process.on('SIGHUP')` replaces it: vx under nohup
// stopped its run and exited 129 when the terminal closed. The POSIX idiom
// is to ask before installing; Node has no API for it, so Linux reads
// `/proc/self/status` (self is this process in any pid namespace's procfs)
// and macOS asks `sigaction` itself. Read once, before the first handler.
// SIGINT the same: a non-interactive shell starts `vx run build &` with it
// ignored, so a Ctrl-C meant for the foreground job reaches the background
// one deaf; vx's handler undid that and the Ctrl-C stopped its run, 130.

import { readFileSync } from 'node:fs'
import { dlopen, FFIType, ptr } from 'bun:ffi'

const NUMBER = { SIGHUP: 1, SIGINT: 2 } as const
const ignored = new Map<keyof typeof NUMBER, boolean>()
/**
 * Set by a global vx handing off (handoff.ts): the signals it was started
 * deaf to. The exec keeps them ignored too; the name is the answer where a
 * disposition cannot be read.
 */
export const IGNORED_SIGNALS_ENV = 'VX_IGNORED_SIGNALS'
let handed: string[] | undefined

/** Whether this process started with `signal` ignored (inherited `SIG_IGN`). */
export function startedIgnoring(signal: keyof typeof NUMBER): boolean {
  let known = ignored.get(signal)
  if (known === undefined) {
    if (handed === undefined) {
      handed = (process.env[IGNORED_SIGNALS_ENV] ?? '').split(',').filter(Boolean)
      delete process.env[IGNORED_SIGNALS_ENV]
    }
    known = handed.includes(signal)
    // Handed on at its default: a listener that does nothing is the ignore.
    if (known) process.on(signal, () => {})
    else known = read(NUMBER[signal])
    ignored.set(signal, known)
  }
  return known
}

function read(n: number): boolean {
  try {
    if (process.platform === 'linux') {
      const mask = /^SigIgn:\s*([0-9a-f]+)$/m.exec(readFileSync('/proc/self/status', 'utf8'))
      return mask !== null && ((BigInt(`0x${mask[1]}`) >> BigInt(n - 1)) & 1n) === 1n
    }
    if (process.platform === 'darwin') return darwinIgnored(n)
  } catch {}
  return false
}

function darwinIgnored(n: number): boolean {
  // Opened only here: bun:ffi compiles a trampoline per call site, ~1 ms.
  const lib = dlopen('/usr/lib/libSystem.B.dylib', {
    sigaction: { args: [FFIType.i32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  })
  try {
    // `struct sigaction` opens with the handler; SIG_IGN is 1.
    const old = new BigUint64Array(4)
    return lib.symbols.sigaction(n, null, ptr(old)) === 0 && old[0] === 1n
  } finally {
    lib.close()
  }
}

/** The code a shell gives a process each stop signal ended. */
export const STOP_CODES = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 } as const

/**
 * The kernel gives pid 1 no default signal action: what it does not handle,
 * it never gets. vx is pid 1 when it is a container's command (`docker run
 * img vx lock`, a Dockerfile `RUN`), and every verb leaning on the default
 * (`vx lock`, `vx cache clean`, `vx init`) took no Ctrl-C and no `docker
 * stop` until done or killed. Each stop signal ends vx with its code here,
 * unless a verb's own listener (a run's) is there to do it.
 */
export function stopAsInit(pid = process.pid): void {
  if (pid !== 1) return
  // Taken now: a config evaluating in this thread swaps it for a throw.
  const exit = process.exit.bind(process)
  for (const signal of Object.keys(STOP_CODES) as (keyof typeof STOP_CODES)[]) {
    if (signal !== 'SIGTERM' && startedIgnoring(signal)) continue
    const own = (): void => {
      if (process.listeners(signal).some((l) => l !== own)) return
      exit(STOP_CODES[signal])
    }
    process.on(signal, own)
  }
}
