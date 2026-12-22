// Two lines a run printed wrong at its edges: the load it threw away after
// waiting for another run read as a red `vx:load failed`, and the server a
// Ctrl-C stopped closed its last block `running`.

import { existsSync } from 'node:fs'
import { rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { run } from './helpers/orchestrator.js'
import { addProject, makeWorkspace } from './helpers/workspace.js'

const BIN = path.resolve(import.meta.dir, 'helpers', 'vx-locked.ts')
const TIMEOUT = 30_000

let root: string
let dir: string
beforeEach(async () => {
  root = await makeWorkspace({ prefix: 'vx-run-end-lines-' })
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const cli = (...args: string[]) =>
  Bun.spawn([process.execPath, BIN, ...args], { cwd: root, stdout: 'pipe', stderr: 'ignore' })

async function until(done: () => boolean): Promise<void> {
  const deadline = Date.now() + 15_000
  while (!done()) {
    if (Date.now() > deadline) throw new Error('timed out')
    await Bun.sleep(20)
  }
}

it(
  'a run that waited for another reports no failed step',
  async () => {
    dir = await addProject(root, 'a', {
      config: `export default { tasks: {
        slow: { exec: { command: 'touch started; while [ ! -f release ]; do sleep 0.05; done' } },
        quick: { exec: { command: 'true' } },
      } }`,
    })
    const first = cli('run', 'slow', '--all')
    await until(() => existsSync(path.join(dir, 'started')))
    const steps: string[] = []
    const second = run({
      cwd: root,
      tasks: ['quick'],
      handleSignals: false,
      log: {
        status() {},
        taskStdout() {},
        taskStderr() {},
        taskComplete() {},
        stepStart: (id) => {
          if (id === 'vx:run-lock')
            void Bun.sleep(300).then(() => writeFile(path.join(dir, 'release'), ''))
        },
        stepEnd: (id, info) => void steps.push(`${id} ${info.ok ? 'ok' : 'failed'}`),
      },
    })
    expect((await second).ok).toBe(true)
    expect(await first.exited).toBe(0)
    // Loaded twice: the load before the wait is as old as the wait.
    expect(steps.filter((s) => s.startsWith('vx:load'))).toEqual(['vx:load ok', 'vx:load ok'])
  },
  TIMEOUT,
)

it(
  'the last block of a server a Ctrl-C stopped closes `stopped`',
  async () => {
    dir = await addProject(root, 'a', {
      config: `export default { tasks: {
        srv: { exec: { command: 'echo READY; echo after; exec sleep 30', persistent: { readyWhen: 'READY' } } },
        work: { exec: { command: 'touch started; exec sleep 30' }, dependsOn: ['srv'] },
      } }`,
    })
    const vx = cli('run', 'srv', 'work', '--all', '--output-logs', 'full')
    await until(() => existsSync(path.join(dir, 'started')))
    vx.kill('SIGINT')
    const out = Bun.stripANSI(await new Response(vx.stdout).text())
    expect(await vx.exited).toBe(130)
    const closes = out.split('\n').filter((l) => /^└─ ▸ .*a#srv/.test(l))
    expect(closes.at(-1)).toMatch(/stopped$/)
  },
  TIMEOUT,
)
