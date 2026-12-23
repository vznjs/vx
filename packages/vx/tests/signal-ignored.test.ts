// `startedIgnoring` reads the disposition this process inherited: Linux from
// /proc/self/status, macOS through sigaction. Both answers are driven, each in
// a fresh process, so the read is the one at startup. A SIGINT vx was started
// deaf to (a script's `vx run build &`, whose Ctrl-C is the foreground job's)
// stays ignored, as SIGHUP under nohup does: vx's handler undid it, and the
// Ctrl-C stopped the background run with 130.
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { rm } from 'node:fs/promises'
import { addProject, makeWorkspace } from './helpers/workspace.js'

const MODULE = path.resolve(import.meta.dir, '..', 'src', 'util', 'hangup.ts')
const BIN = path.resolve(import.meta.dir, '..', 'src', 'bin.ts')
const probe = (signal: string, trap: string): string => {
  const code = `import { startedIgnoring } from ${JSON.stringify(MODULE)}; console.log(startedIgnoring(${JSON.stringify(signal)}))`
  const r = Bun.spawnSync(['sh', '-c', `${trap}exec "$0" -e "$1"`, process.execPath, code], {
    env: { ...process.env },
  })
  return r.stdout.toString().trim()
}

it('startedIgnoring answers for the disposition vx was started with', () => {
  expect([probe('SIGHUP', ''), probe('SIGHUP', `trap '' HUP; `)]).toEqual(['false', 'true'])
  expect([probe('SIGINT', ''), probe('SIGINT', `trap '' INT; `)]).toEqual(['false', 'true'])
  // Each signal its own bit.
  expect([probe('SIGINT', `trap '' HUP; `), probe('SIGHUP', `trap '' INT; `)]).toEqual([
    'false',
    'false',
  ])
})

let root = ''
beforeEach(async () => {
  root = await makeWorkspace({ prefix: 'vx-sigint-ignored-' })
  await addProject(root, 'app', {
    config: `export default { tasks: { t: { exec: { command: 'echo started > started; sleep 1; echo done' } } } }\n`,
  })
  Bun.spawnSync([process.execPath, BIN, 'lock'], { cwd: root })
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const runUnder = async (trap: string): Promise<number> => {
  const proc = Bun.spawn(['sh', '-c', `${trap}exec "$0" "$1" run t --all`, process.execPath, BIN], {
    cwd: root,
    stdout: 'ignore',
    stderr: 'ignore',
    env: { ...process.env, CI: '' },
  })
  const started = Bun.file(path.join(root, 'packages', 'app', 'started'))
  for (let i = 0; i < 500 && !(await started.exists()); i++) await Bun.sleep(20)
  proc.kill('SIGINT')
  return proc.exited
}

it('a SIGINT vx was started deaf to leaves the run going', async () => {
  expect(await runUnder(`trap '' INT; `)).toBe(0)
}, 30_000)

it('CONTROL: a SIGINT stops a run started with it on', async () => {
  expect(await runUnder('')).toBe(130)
}, 30_000)

// `vx lock` ends through its exit hooks on a stop (`exitOnStop`), and its
// handlers took a signal vx was started deaf to: `nohup vx lock` died of
// the terminal's hangup, a script's `vx lock &` of its Ctrl-C.
const lockUnder = async (trap: string): Promise<number> => {
  const marker = path.join(root, 'evaluating')
  await Bun.write(
    path.join(root, 'packages', 'app', 'vx.config.mjs'),
    `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(marker)}, '')\nawait new Promise((r) => setTimeout(r, 1500))\nexport default { tasks: { t: { exec: { command: 'true' } } } }\n`,
  )
  const proc = Bun.spawn(['sh', '-c', `${trap}exec "$0" "$1" lock`, process.execPath, BIN], {
    cwd: root,
    stdout: 'ignore',
    stderr: 'ignore',
    env: { ...process.env, CI: '', VX_LOCK_REVIEW_FILES: 'false' },
  })
  for (let i = 0; i < 500 && !(await Bun.file(marker).exists()); i++) await Bun.sleep(20)
  proc.kill('SIGINT')
  return proc.exited
}

it('a SIGINT vx lock was started deaf to leaves the lock going', async () => {
  expect(await lockUnder(`trap '' INT; `)).toBe(0)
}, 30_000)

it('CONTROL: a SIGINT stops a vx lock started with it on', async () => {
  expect(await lockUnder('')).toBe(130)
}, 30_000)

// Linux keeps no exit code of a child while SIGCHLD is ignored, and a program
// hands that on to what it starts: `vx lock` died of ECHILD in its first spawn.
it('a launcher that ignores its children ends stops no vx it starts', () => {
  const p = Bun.spawnSync(
    ['bash', '-c', `trap '' CHLD; "$0" "$1" lock && "$0" "$1" run t --all`, process.execPath, BIN],
    { cwd: root, stdout: 'pipe', stderr: 'pipe' },
  )
  expect(p.stderr.toString()).not.toContain('ECHILD')
  expect(p.exitCode).toBe(0)
}, 30_000)
