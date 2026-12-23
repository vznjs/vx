// A git command that asks origin, waited for: origin may be behind a VPN that
// is off, and its packets dropped. git then waits two minutes, or for ever.

import { helperEnv, notify } from '../util/index.js'

/** How long a wait goes unsaid, and how long origin may say nothing. */
const LIMITS = { sayAfterMs: 1_000, silentMs: 30_000 }

/**
 * `proc`'s stderr and exit code. Says what vx waits for once it takes a while,
 * and stops a command that has printed nothing for `silentMs` (`git fetch
 * --progress` prints as it goes).
 */
export async function askOrigin(
  proc: {
    pid: number
    stderr: ReadableStream<Uint8Array>
    exited: Promise<number>
    kill: () => void
  },
  what: string,
  limits: { sayAfterMs: number; silentMs: number } = LIMITS,
): Promise<{ err: string; exit: number }> {
  let silent = false
  const stop = (): void => {
    silent = true
    // Read before git dies: what it leaves is init's child from then on.
    const helpers = startedBy(proc.pid)
    proc.kill()
    for (const pid of helpers) {
      try {
        process.kill(pid)
      } catch {
        // It ended with git.
      }
    }
  }
  const say = setTimeout(
    () => notify({ kind: 'notice', tone: 'info', text: `${what}…` }),
    limits.sayAfterMs,
  )
  let watch = setTimeout(stop, limits.silentMs)
  const decoder = new TextDecoder()
  let err = ''
  const read = async (): Promise<void> => {
    for await (const chunk of proc.stderr) {
      err += decoder.decode(chunk, { stream: true })
      clearTimeout(watch)
      if (!silent) watch = setTimeout(stop, limits.silentMs)
    }
  }
  try {
    // A helper git started (ssh, git-remote-https) may hold stderr past its death.
    const reading = read()
    const exit = await proc.exited
    if (!silent) await reading
    return silent
      ? { err: `fatal: origin said nothing for ${limits.silentMs / 1000} s`, exit: exit || 1 }
      : { err, exit }
  } finally {
    clearTimeout(say)
    clearTimeout(watch)
  }
}

/**
 * What `pid` started, and what those did: git's transport helper outlives a
 * killed git while origin says nothing. Not a process group of git's own, which
 * a Ctrl-C would not reach.
 */
function startedBy(pid: number): number[] {
  let table: string
  try {
    table = Bun.spawnSync(['ps', '-A', '-o', 'pid=,ppid='], {
      env: helperEnv(),
      stdio: ['ignore', 'pipe', 'ignore'],
    }).stdout.toString()
  } catch {
    return []
  }
  const rows = table.split('\n').map((l) => l.trim().split(/\s+/).map(Number))
  const found = [pid]
  for (let i = 0; i < found.length; i++)
    for (const [child, parent] of rows) if (parent === found[i]) found.push(child!)
  return found.slice(1)
}

/**
 * Git's words for a lock another git holds for a moment. Not every `cannot
 * lock ref`: one refused for permission, or for a name a folder holds, stays.
 */
const LOCKED = /\.lock'?: File exists|cannot lock ref .*: is at |shallow file has changed/

/** `fetch` again while another git in this clone holds its lock (`why` is git's last words): less and less often, and said. */
export async function whileLocked(
  fetch: () => Promise<boolean>,
  why: () => string,
  limits: { sayAfterMs: number; stopAfterMs: number } = { sayAfterMs: 1_000, stopAfterMs: 30_000 },
): Promise<boolean> {
  const start = performance.now()
  let said = false
  for (let pause = 50; ; pause = Math.min(pause * 2, 3_000)) {
    if (await fetch()) return true
    const waited = performance.now() - start
    if (!LOCKED.test(why()) || waited > limits.stopAfterMs) return false
    if (!said && waited > limits.sayAfterMs) {
      said = true
      notify({
        kind: 'notice',
        tone: 'info',
        text: 'waiting for another git that fetches into this clone…',
      })
    }
    await Bun.sleep(pause * (1 + Math.random()))
  }
}
