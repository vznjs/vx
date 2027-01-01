// `vx-measure` ends the groups it forked when vx dies, and leaves what vx let
// go: the group guard's two halves (kill-tree.ts), held by the process that
// forked the shells. Linux only, as the helper is.

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { waitForDead } from './helpers/alive.js'

const RUNNER = path.resolve(import.meta.dir, '..', 'src', 'exec', 'runner.ts')

describe.skipIf(process.platform !== 'linux')('what vx-measure holds', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'vx-held-'))
  })
  afterEach(() => {
    writeFileSync(path.join(dir, 'stop'), '')
    rmSync(dir, { recursive: true, force: true })
  })

  // Runs until told to `stop`, or its directory goes; writes `late` once it sees `go`.
  const SERVER = `(trap "" INT TERM; while [ ! -f go ]; do [ -f stop ] && exit; [ -d . ] || exit; sleep 0.02; done; echo late > late) >/dev/null 2>&1 &`

  /** vx's runner in a process of its own: `script` after `runCommand` is imported. */
  function vx(script: string): ReturnType<typeof Bun.spawn> {
    return Bun.spawn(
      [
        process.execPath,
        '-e',
        `const { runCommand } = await import(${JSON.stringify(RUNNER)})
const run = (command) => runCommand({ command, cwd: ${JSON.stringify(dir)}, env: { PATH: process.env.PATH } })
${script}`,
      ],
      { stdout: 'ignore', stderr: 'inherit' },
    )
  }

  async function seen(name: string, ms: number): Promise<boolean> {
    for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(20))
      if (existsSync(path.join(dir, name))) return true
    return existsSync(path.join(dir, name))
  }

  it('a server a task left runs on when vx exits at once after the task', async () => {
    const p = vx(`await run(${JSON.stringify(SERVER)}); process.exit(0)`)
    expect(await p.exited).toBe(0)
    await Bun.sleep(300)
    writeFileSync(path.join(dir, 'go'), '')
    expect(await seen('late', 10_000)).toBe(true)
  }, 30_000)

  it('a server a finished task left runs on through a kill -9 of vx', async () => {
    const p = vx(
      `await run(${JSON.stringify(SERVER)}); require('node:fs').writeFileSync(${JSON.stringify(path.join(dir, 'done'))}, ''); await Bun.sleep(60_000)`,
    )
    expect(await seen('done', 15_000)).toBe(true)
    p.kill('SIGKILL')
    await p.exited
    await Bun.sleep(300)
    writeFileSync(path.join(dir, 'go'), '')
    expect(await seen('late', 10_000)).toBe(true)
  }, 30_000)

  it('a kill -9 of vx ends a running task and all in its group, its helper under no name of vx', async () => {
    const p = vx(
      `await run(${JSON.stringify(`${SERVER} echo $! $PPID > pids.tmp; mv pids.tmp pids; wait`)})`,
    )
    expect(await seen('pids', 15_000)).toBe(true)
    const [server, helper] = readFileSync(path.join(dir, 'pids'), 'utf8').split(' ').map(Number)
    // `pkill -9 vx` ending the helper too would leave the task running.
    expect(readFileSync(`/proc/${helper}/comm`, 'utf8')).not.toContain('vx')
    p.kill('SIGKILL')
    await p.exited
    await waitForDead(server!, 5_000)
    writeFileSync(path.join(dir, 'go'), '')
    expect(await seen('late', 1_000)).toBe(false)
  }, 30_000)
})
