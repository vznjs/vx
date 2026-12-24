// What the adapters share: a relay on loopback, a git env for one
// repository, and the reason a worker or its prepare gave for exiting.

import { readFileSync, realpathSync } from 'node:fs'
import { mkdtemp, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

/**
 * `<what>: <its error line> (log: <path>)`, a worker's whole stderr kept at
 * that path, which outlives the run; without the log when it cannot be
 * written (a full temp dir): a write that threw lost the worker's end, and
 * the run waited for good.
 */
export function reasons(): (what: string, id: string, err: string) => Promise<string> {
  let logs: Promise<string> | undefined
  return async (what, id, err) => {
    const line = errorLine(err)
    if (line === '') return what
    try {
      logs ??= mkdtemp(path.join(os.tmpdir(), 'vx-dte-logs-'))
      const file = path.join(await logs, `${id}.log`)
      await writeFile(file, err)
      return `${what}: ${line} (log: ${file})`
    } catch {
      // quiet: the error line is the reason; the log was its detail
      return `${what}: ${line}`
    }
  }
}

/**
 * The line of a process's stderr that says what went wrong: vx's own `✗` line
 * with the facts core prints below it (up to three lines; a `.vx/workspace.ts`
 * that failed to load is named only there), else the first naming an error or
 * git's `fatal:`, else the last. The last alone was often a hint (`fix vx run
 * …`) that hid the error above it.
 */
export function errorLine(text: string): string {
  const all = Bun.stripANSI(text)
    .split('\n')
    .map((l) => l.trim())
  const x = all.findIndex((l) => l.startsWith('✗'))
  if (x !== -1) {
    let i = x + 1
    while (all[i] === '') i++
    const facts: string[] = []
    for (let l = all[i]; facts.length < 3 && l && !/^(fix|next)\s/.test(l); l = all[++i])
      facts.push(l)
    return [all[x], ...facts].join(' ')
  }
  const lines = all.filter(Boolean)
  return lines.find((l) => /\berror\b|^fatal:/i.test(l)) ?? lines.at(-1) ?? ''
}

/** How long a CI's API that answers 5xx, or nothing, is asked again to start workers. */
const START_AGAIN_MS = 60_000

/**
 * The answer to `send`, asked again while the CI's API faults: one 502 failed
 * the whole run before a worker started. Undefined once `over` settles. One it
 * started all the same comes twice, and the second joins as one more worker.
 */
export async function sendAgain(
  send: () => Promise<Response>,
  over: Promise<void>,
  forMs = START_AGAIN_MS,
): Promise<Response | undefined> {
  const until = Date.now() + forMs
  for (let wait = 500; ; wait = Math.min(2 * wait, 10_000)) {
    const res = await send().catch((err: unknown) =>
      err instanceof Error ? err : new Error(String(err)),
    )
    if (!(res instanceof Error) && res.status < 500) return res
    if (Date.now() + wait >= until) {
      if (res instanceof Error) throw res
      return res
    }
    if (!(res instanceof Error)) await res.body?.cancel()
    const ended = await Promise.race([Bun.sleep(wait), over.then(() => true)])
    if (ended === true) return undefined
  }
}

/** A relay of the run's own on loopback, with no auth: only this machine reaches it. */
export async function loopbackRelay(): Promise<{ url: string; stop(): void }> {
  const { serveRelay } = await import('@vzn/vx-dte-server')
  const server = serveRelay({ hostname: '127.0.0.1', port: 0 })
  return {
    url: server.url,
    stop() {
      void server.stop()
    },
  }
}

/**
 * The env for a git in `cwd`: a hook's `GIT_DIR` dropped when git finds that
 * repository from `cwd` anyway, as core's own git env does. A linked worktree's
 * hook exports its gitdir and no `GIT_WORK_TREE`, and git took `cwd`, a
 * workspace in a subdirectory, for the checkout's top: the snapshot held no
 * workspace config there, and the run was refused. A `GIT_DIR` naming another
 * repository is kept.
 */
export function repoEnv(cwd: string): Record<string, string | undefined> {
  const dir = process.env['GIT_DIR']
  if (dir === undefined || process.env['GIT_WORK_TREE'] !== undefined) return process.env
  const key = `${cwd}\0${dir}`
  let found = rediscovered.get(key)
  if (found === undefined) {
    found = false
    try {
      const abs = path.resolve(dir)
      let dotGit = abs
      try {
        // A linked worktree's admin dir names its checkout's `.git` file.
        dotGit = path.resolve(abs, readFileSync(path.join(abs, 'gitdir'), 'utf8').trim())
      } catch {
        // quiet: the main worktree's `.git` has no `gitdir`
      }
      if (path.basename(dotGit) === '.git') {
        const rel = path.relative(realpathSync(path.dirname(dotGit)), realpathSync(cwd))
        found = !rel.startsWith('..') && !path.isAbsolute(rel)
      }
    } catch {
      // quiet: a GIT_DIR not found is kept
    }
    rediscovered.set(key, found)
  }
  if (!found) return process.env
  const { GIT_DIR: _, ...env } = process.env
  return env
}

const rediscovered = new Map<string, boolean>()
