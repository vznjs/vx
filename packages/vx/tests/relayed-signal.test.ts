// A stop sent to a whole process group (`kill -TERM -<pgid>`, a closed
// terminal's SIGHUP to a background job) reaches vx from the kernel and
// again through the parent that relays stops to it: npm-launcher.cjs where
// Node cannot execve, or a global vx handing the call to the workspace's
// own. Outside a terminal's foreground the parent cannot tell a group stop
// from one sent to it alone, so it passes it on, and vx read the copy as a
// second stop, "now": every task was SIGKILLed mid-cleanup
// (vercel/turborepo#14972, reproduced on vx 2026-11-11).

import { existsSync } from 'node:fs'
import { mkdir, rm, symlink } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'bun:test'
import { lock } from './helpers/orchestrator.js'
import { addProject, makeWorkspace } from './helpers/workspace.js'
import { BIN } from './helpers/vx.js'

const LAUNCHER = path.resolve(import.meta.dir, '..', 'npm-launcher.cjs')
const HANDOFF = path.resolve(import.meta.dir, '..', 'src', 'handoff.ts')
const NODE = Bun.which('node')
const TIMEOUT = 30_000

let root: string | undefined
afterEach(async () => {
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
})

/** A task whose cleanup takes 0.5 s of the grace, and says when it ran. */
async function workspace(): Promise<string> {
  root = await makeWorkspace({ prefix: 'vx-relayed-signal-' })
  await addProject(
    root,
    'app',
    `export default { tasks: { t: { exec: { command: "trap 'sleep 0.5; echo cleaned > cleaned.txt; exit 0' INT TERM; touch started; while :; do sleep 0.05; done" } } } }`,
  )
  await lock(root)
  return path.join(root, 'packages', 'app')
}

async function until(held: () => boolean): Promise<void> {
  const deadline = Date.now() + 15_000
  while (!held()) {
    if (Date.now() > deadline) throw new Error('it never came')
    await Bun.sleep(20)
  }
}

/** Starts `cmd` as its own process group, outside any terminal, and stops the group once the task is up. */
async function stopGroup(
  cmd: string[],
  dir: string,
  signal: 'SIGINT' | 'SIGTERM' | 'SIGHUP',
): Promise<number | null> {
  const p = Bun.spawn({
    cmd,
    cwd: path.dirname(path.dirname(dir)),
    env: { ...process.env, VX_RUN_KILL_GRACE: '5000ms' },
    stdin: 'ignore',
    stdout: 'ignore',
    stderr: 'ignore',
    detached: true,
  })
  try {
    const deadline = Date.now() + 15_000
    while (!existsSync(path.join(dir, 'started'))) {
      if (Date.now() > deadline) throw new Error('the task never started')
      await Bun.sleep(20)
    }
    process.kill(-p.pid, signal)
    return await p.exited
  } finally {
    try {
      process.kill(-p.pid, 'SIGKILL')
    } catch {
      // gone
    }
  }
}

/**
 * A launcher as Bun's package-bin runner is one: it runs vx for its own
 * arguments, stays its parent, relays each SIGINT and sets no mark.
 */
async function launcher(relay = "c.kill('SIGINT')"): Promise<string[]> {
  const file = path.join(root!, 'launch.mjs')
  await Bun.write(
    file,
    `const c = Bun.spawn([process.execPath, ${JSON.stringify(BIN)}, ...process.argv.slice(2)], { stdio: ['ignore', 'ignore', 'ignore'] })
process.on('SIGINT', () => ${relay})
process.exit(await c.exited)
`,
  )
  return [process.execPath, file, 'run', 'app#t']
}

/**
 * Whether the task cleaned up after a group SIGINT through a launcher that
 * relays it. vx takes a copy within 40 ms for the same stop and a later one for
 * a second Ctrl-C, by rule; a busy machine holds either process back longer
 * than that (a CI shard, 2026-12-24). So one try of six has to come in time:
 * a copy vx never knew would fail them all. It comes 10 ms late, or the kernel
 * makes one signal of the two.
 */
async function graceThrough(
  command: () => Promise<string[]>,
): Promise<{ code: number | null; cleaned: boolean }> {
  for (let left = 5; ; left--) {
    const dir = await workspace()
    const code = await stopGroup(await command(), dir, 'SIGINT')
    const cleaned = existsSync(path.join(dir, 'cleaned.txt'))
    if (cleaned || left === 0) return { code, cleaned }
    await rm(root!, { recursive: true, force: true })
  }
}

describe('a stop sent to the whole group through a relaying parent', () => {
  it.skipIf(NODE === null)(
    'the Node launcher: the task gets its grace for a group SIGTERM',
    async () => {
      const dir = await workspace()
      await stopGroup([NODE!, LAUNCHER, 'run', 'app#t'], dir, 'SIGTERM')
      expect(existsSync(path.join(dir, 'cleaned.txt'))).toBe(true)
    },
    TIMEOUT,
  )

  it.skipIf(NODE === null)(
    'the Node launcher: the task gets its grace for a group SIGHUP',
    async () => {
      const dir = await workspace()
      await stopGroup([NODE!, LAUNCHER, 'run', 'app#t'], dir, 'SIGHUP')
      expect(existsSync(path.join(dir, 'cleaned.txt'))).toBe(true)
    },
    TIMEOUT,
  )

  it(
    'a global vx handing off: the task gets its grace for a group SIGTERM',
    async () => {
      const dir = await workspace()
      await stopGroup(
        [
          process.execPath,
          '-e',
          `const { handOff } = await import(${JSON.stringify(HANDOFF)}); await handOff(${JSON.stringify(BIN)}, ['run', 'app#t'])`,
        ],
        dir,
        'SIGTERM',
      )
      expect(existsSync(path.join(dir, 'cleaned.txt'))).toBe(true)
    },
    TIMEOUT,
  )

  // Bun's package-bin runner (`bun vx run …`, the form every doc uses)
  // relays every SIGINT to the vx it spawned, in a terminal's foreground
  // too, and sets no mark: a Ctrl-C reached vx from the terminal and again
  // from bun 0.2 ms later, and vx SIGKILLed every task and exited with no
  // summary (2026-11-12).
  it(
    'a launcher that relays SIGINT and sets no mark: the task gets its grace',
    async () => {
      expect(await graceThrough(() => launcher("setTimeout(() => c.kill('SIGINT'), 10)"))).toEqual({
        code: 130,
        cleaned: true,
      })
    },
    TIMEOUT,
  )

  // `bun run ci`, whose script is `vx run …`: Bun runs a one-command script
  // itself, so the relaying parent's arguments are the script's name.
  it(
    'a script runner that relays SIGINT: the task gets its grace',
    async () => {
      const script = async (): Promise<string[]> => {
        const file = path.join(root!, 'script.mjs')
        await Bun.write(
          file,
          `const c = Bun.spawn([process.execPath, ${JSON.stringify(BIN)}, 'run', 'app#t'], { stdio: ['ignore', 'ignore', 'ignore'] })
process.on('SIGINT', () => setTimeout(() => c.kill('SIGINT'), 10))
process.exit(await c.exited)
`,
        )
        return [process.execPath, file, 'ci']
      }
      expect(await graceThrough(script)).toEqual({ code: 130, cleaned: true })
    },
    TIMEOUT,
  )

  // One that loads a `.env` file and starts its command passes the stop on and
  // leaves at once: gone when the copy arrived, it was in no group.
  // On a busy machine the copy took 69 ms, and vx read it as a second Ctrl-C.
  it.each([
    ['at once', "c.kill('SIGINT')"],
    [
      'its copy 0.3 s late',
      "Bun.spawn(['sh', '-c', `sleep 0.3; kill -INT ${c.pid}`], { detached: true })",
    ],
  ])(
    'a launcher that relays SIGINT and exits, %s: the task gets its grace',
    async (_, relay) => {
      const dir = await workspace()
      const cmd = await launcher()
      await Bun.write(
        cmd[1]!,
        (await Bun.file(cmd[1]!).text()).replace(
          "c.kill('SIGINT')",
          `{ ${relay}; process.exit(1) }`,
        ),
      )
      const p = Bun.spawn({
        cmd,
        cwd: root!,
        stdio: ['ignore', 'ignore', 'ignore'],
        detached: true,
      })
      try {
        await until(() => existsSync(path.join(dir, 'started')))
        process.kill(-p.pid, 'SIGINT')
        await p.exited
        // The launcher is gone at once, and a busy machine takes seconds for the rest.
        await until(() => existsSync(path.join(dir, 'cleaned.txt')))
      } finally {
        try {
          process.kill(-p.pid, 'SIGKILL')
        } catch {
          // gone
        }
      }
    },
    TIMEOUT,
  )

  it(
    'a launcher that relays SIGINT: a second Ctrl-C later still ends the grace at once',
    async () => {
      root = await makeWorkspace({ prefix: 'vx-relayed-signal-' })
      await addProject(
        root,
        'app',
        `export default { tasks: { t: { exec: { command: "trap 'echo heard > heard.txt' INT; touch started; while :; do sleep 0.05; done" } } } }`,
      )
      await lock(root)
      const dir = path.join(root, 'packages', 'app')
      const p = Bun.spawn({
        cmd: await launcher(),
        cwd: root,
        // A grace no test outlasts: only the second press can end the run.
        env: { ...process.env, VX_RUN_KILL_GRACE: '600000ms' },
        stdio: ['ignore', 'ignore', 'ignore'],
        detached: true,
      })
      try {
        const deadline = Date.now() + 15_000
        while (!existsSync(path.join(dir, 'started'))) {
          if (Date.now() > deadline) throw new Error('the task never started')
          await Bun.sleep(20)
        }
        process.kill(-p.pid, 'SIGINT')
        while (!existsSync(path.join(dir, 'heard.txt'))) {
          if (Date.now() > deadline) throw new Error('the task never heard the first')
          await Bun.sleep(20)
        }
        // A person's second press: well past the relayed copy's window.
        await Bun.sleep(200)
        process.kill(-p.pid, 'SIGINT')
        expect(await p.exited).toBe(130)
      } finally {
        try {
          process.kill(-p.pid, 'SIGKILL')
        } catch {
          // gone
        }
      }
    },
    TIMEOUT,
  )

  it(
    '`bun vx`: the task gets its grace for a group SIGINT',
    async () => {
      const dir = await workspace()
      const ws = path.dirname(path.dirname(dir))
      await mkdir(path.join(ws, 'node_modules', '.bin'), { recursive: true })
      await symlink(BIN, path.join(ws, 'node_modules', '.bin', 'vx'))
      const code = await stopGroup([process.execPath, 'vx', 'run', 'app#t'], dir, 'SIGINT')
      expect({ code, cleaned: existsSync(path.join(dir, 'cleaned.txt')) }).toEqual({
        code: 130,
        cleaned: true,
      })
    },
    TIMEOUT,
  )
})
