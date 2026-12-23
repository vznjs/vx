// GitHub stops a cancelled or timed-out step by signalling its shell alone,
// and bash passes neither signal on: vx worked on until the kill, no finished
// task uploaded and no failure's output said. Under `CI` it stops when the
// shell is gone, unless the step meant it to stay (`npm run dev &`).

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { lock } from './helpers/orchestrator.js'
import { addProject, makeWorkspace } from './helpers/workspace.js'
import { BIN } from './helpers/vx.js'

const TIMEOUT = 60_000
const NODE = Bun.which('node')
const VX = `${process.execPath} ${BIN}`
let root = ''
const at = (rel: string): string => path.join(root, 'packages/app', rel)

beforeEach(async () => {
  root = await makeWorkspace({ prefix: 'vx-stop-shell-' })
  await addProject(
    root,
    'app',
    `export default { tasks: {
      bad: { exec: { command: 'echo the reason; exit 3' } },
      slow: { exec: { command: "trap 'touch heard; exit 1' TERM; touch started; while :; do sleep 0.05; done" } },
      late: { exec: { command: 'touch started; sleep 2; touch done' } },
      dev: { dependsOn: ['late'], exec: { command: 'echo up; while :; do date +%N > beat; sleep 0.1; done',
        persistent: { readyWhen: 'up' } } },
    } }`,
  )
  await lock(root)
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

async function until(held: () => boolean, ms = 20_000): Promise<void> {
  const deadline = Date.now() + ms
  while (!held()) {
    if (Date.now() > deadline)
      throw new Error(`never came:\n${readFileSync(`${root}/log`, 'utf8')}`)
    await Bun.sleep(20)
  }
}

/** A CI step: bash over a script, its stdin an empty pipe. */
function step(script: string): Bun.Subprocess<'pipe'> {
  writeFileSync(path.join(root, 'step.sh'), script)
  const p = Bun.spawn({
    cmd: ['bash', '-e', 'step.sh'],
    cwd: root,
    // A test file before this one in the shard may have cut the grace short.
    env: { ...process.env, CI: 'true', VX_RUN_KILL_GRACE: '5000ms' },
    stdin: 'pipe',
    stdout: Bun.file(path.join(root, 'log')),
    stderr: Bun.file(path.join(root, 'err')),
    detached: true,
  })
  void p.stdin.end()
  return p
}
const stop = (p: Bun.Subprocess): void => {
  try {
    process.kill(-p.pid, 'SIGKILL')
  } catch {
    // gone
  }
}
const log = (): string => readFileSync(path.join(root, 'log'), 'utf8')

it.each([
  ['the step itself', VX],
  ['a package script', `${process.execPath} script.mjs`],
])(
  "a CI step's shell stopped alone stops the run it waits for, started by %s",
  async (_, start) => {
    await Bun.write(
      path.join(root, 'script.mjs'),
      `const c = Bun.spawn([process.execPath, ${JSON.stringify(BIN)}, ...process.argv.slice(2)], { stdio: ['inherit', 'inherit', 'inherit'] })
process.exit(await c.exited)
`,
    )
    const p = step(`${start} run app#bad app#slow\necho next\n`)
    try {
      await until(() => existsSync(at('started')) && log().includes('bad'))
      p.kill('SIGTERM')
      await until(() => log().includes('Summary'), 10_000)
      expect(existsSync(at('heard'))).toBe(true)
      expect(log()).toContain('the reason')
      expect(log()).toContain('1 aborted')
    } finally {
      stop(p)
    }
  },
  TIMEOUT,
)

// The shell's end counted as a second stop, and that one waits for nothing.
it(
  'a stop sent to the whole step leaves each task its cleanup',
  async () => {
    await addProject(
      root,
      'app',
      `export default { tasks: { slow: { exec: { command: "trap 'sleep 1; touch cleaned; exit 1' TERM; touch started; while :; do sleep 0.05; done" } } } }`,
    )
    await lock(root)
    const p = step(`${VX} run app#slow\necho next\n`)
    try {
      await until(() => existsSync(at('started')))
      process.kill(-p.pid, 'SIGTERM')
      await until(() => log().includes('Summary'), 10_000)
      expect(existsSync(at('cleaned'))).toBe(true)
    } finally {
      stop(p)
    }
  },
  TIMEOUT,
)

// Node gives its child each signal back, so below a package manager only the
// stdin a shell hands a job in the background tells it.
it.skipIf(NODE === null).each(['late', 'dev'])(
  '`npm run %s &` in a step runs on after it',
  async (task) => {
    writeFileSync(
      path.join(root, 'npm.cjs'),
      `require('node:child_process').spawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(BIN)}, 'run', ${JSON.stringify(`app#${task}`)}], { stdio: 'inherit' })\n`,
    )
    const p = step(`${NODE} npm.cjs &\nwhile [ ! -e packages/app/started ]; do sleep 0.05; done\n`)
    try {
      await until(() => p.exitCode !== null)
      await until(() => existsSync(at('done')))
      if (task === 'dev') await until(() => existsSync(at('beat')))
    } finally {
      stop(p)
    }
  },
  TIMEOUT,
)

it(
  'a run in a process group of its own runs on after the step',
  async () => {
    const p = step(
      `set -m\n${VX} run app#late &\nwhile [ ! -e packages/app/started ]; do sleep 0.05; done\n`,
    )
    try {
      await until(() => p.exitCode !== null)
      await until(() => existsSync(at('done')))
    } finally {
      stop(p)
    }
  },
  TIMEOUT,
)
