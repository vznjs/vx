// A config can leave a timer that holds the event loop. vx set its exit
// code and waited for the loop to drain, so it printed its verdict and
// hung for good; it now exits once main has settled and both streams have
// ended. `vx lock` is the one verb that evaluates a config.

import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { BIN } from './helpers/vx.js'

/** Far past a `vx lock` (~0.1 s); reached only by the hang. */
const HANG_MS = 8_000

let root: string
beforeEach(async () => {
  // Canonical: macOS's tmpdir is a symlink to /private, and vx names the
  // config by its real path.
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'vx-exit-held-')))
  await writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({ name: 'root', private: true, workspaces: ['packages/*'] }),
  )
  await Bun.write(path.join(root, '.vx/workspace.mjs'), 'export default {}\n')
  await mkdir(path.join(root, 'packages', 'a'), { recursive: true })
  await writeFile(path.join(root, 'packages', 'a', 'package.json'), '{"name":"a"}')
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

async function lock(config: string, env: Record<string, string> = {}) {
  const file = path.join(root, 'packages', 'a', 'vx.config.mjs')
  await writeFile(file, config)
  const proc = Bun.spawn([process.execPath, BIN, 'lock'], {
    cwd: root,
    env: { ...process.env, VX_LOCK_REVIEW_FILES: 'false', ...env },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const killer = setTimeout(() => proc.kill('SIGKILL'), HANG_MS)
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  clearTimeout(killer)
  return { code, out, err, file }
}

it(
  'a config holding a timer: `vx lock` prints in full and exits 0',
  async () => {
    const r = await lock(
      "setInterval(() => {}, 1000)\nexport default { tasks: { build: { exec: { command: 'true' } } } }\n",
    )
    expect({ code: r.code, out: r.out, err: r.err }).toEqual({
      code: 0,
      out: '✓ vx lock  1 project config → .vx/projects.lock, .vx/dependencies.lock\n',
      err: '',
    })
  },
  HANG_MS + 5_000,
)

it(
  'an await that never settles under a timer fails at the budget and exits (D-66)',
  async () => {
    const r = await lock(
      'await new Promise(() => { setInterval(() => {}, 1000) })\nexport default {}\n',
      { VX_CONFIG_WORKER_TIMEOUT: '300ms' },
    )
    expect({ code: r.code, out: r.out, err: r.err }).toEqual({
      code: 1,
      out: '',
      err: `✗ vx lock  lock not written\n\n  Project config ${r.file} did not finish evaluating within 300ms\n  Settle what its top level awaits, or raise VX_CONFIG_WORKER_TIMEOUT\n`,
    })
  },
  HANG_MS + 5_000,
)

it(
  'a config still evaluating is named once at the notice mark, then fails at the budget',
  async () => {
    const r = await lock(
      'await new Promise(() => { setInterval(() => {}, 1000) })\nexport default {}\n',
      { VX_CONFIG_WORKER_TIMEOUT: '1500ms', VX_TEST_CONFIG_EVAL_NOTICE: '300ms' },
    )
    expect({ code: r.code, out: r.out, err: r.err }).toEqual({
      code: 1,
      out: '',
      err:
        `! vx  Project config ${r.file} still evaluating after 300 ms; vx gives up at 1.5 s (VX_CONFIG_WORKER_TIMEOUT)\n` +
        `✗ vx lock  lock not written\n\n  Project config ${r.file} did not finish evaluating within 1500ms\n  Settle what its top level awaits, or raise VX_CONFIG_WORKER_TIMEOUT\n`,
    })
  },
  HANG_MS + 5_000,
)

it(
  'a config spinning in a loop is named at the notice mark and stops vx lock at the budget',
  async () => {
    // A loop never yields, so the timers above never fired: vx lock sat at
    // full CPU, silent, until killed.
    const r = await lock('while (true) {}\nexport default {}\n', {
      VX_CONFIG_WORKER_TIMEOUT: '1500ms',
      VX_TEST_CONFIG_EVAL_NOTICE: '300ms',
    })
    expect({ code: r.code, out: r.out, err: r.err }).toEqual({
      code: 143,
      out: '',
      err:
        `! vx  Project config ${r.file} still evaluating after 300 ms without yielding; vx gives up at 1.5 s (VX_CONFIG_WORKER_TIMEOUT)\n` +
        `✗ vx lock  lock not written\n\n  Project config ${r.file} did not finish evaluating within 1500ms\n  It never yielded, as a loop that never ends does: end the loop, or raise VX_CONFIG_WORKER_TIMEOUT\n`,
    })
  },
  HANG_MS + 5_000,
)

it(
  'a config that spins after another config ends is still stopped at the budget',
  async () => {
    // Configs evaluate together: the first to end unwatched the one still
    // evaluating, which then spun silently until killed.
    await mkdir(path.join(root, 'packages', 'b'), { recursive: true })
    await writeFile(path.join(root, 'packages', 'b', 'package.json'), '{"name":"b"}')
    const spinning = path.join(root, 'packages', 'b', 'vx.config.mjs')
    await writeFile(
      spinning,
      'await new Promise((r) => setTimeout(r, 300))\nwhile (true) {}\nexport default {}\n',
    )
    const r = await lock('export default {}\n', { VX_CONFIG_WORKER_TIMEOUT: '1500ms' })
    expect({ code: r.code, out: r.out, err: r.err }).toEqual({
      code: 143,
      out: '',
      err: `✗ vx lock  lock not written\n\n  Project config ${spinning} did not finish evaluating within 1500ms\n  It never yielded, as a loop that never ends does: end the loop, or raise VX_CONFIG_WORKER_TIMEOUT\n`,
    })
  },
  HANG_MS + 5_000,
)

it(
  'a workspace config spinning in a loop stops any verb at the budget',
  async () => {
    // `.vx/workspace.ts` is evaluated by every verb: `vx show` sat silent at
    // full CPU until killed.
    const workspace = path.join(root, '.vx', 'workspace.mjs')
    await writeFile(workspace, 'while (true) {}\nexport default {}\n')
    const proc = Bun.spawn([process.execPath, BIN, 'show'], {
      cwd: root,
      env: { ...process.env, VX_CONFIG_WORKER_TIMEOUT: '1500ms' },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const killer = setTimeout(() => proc.kill('SIGKILL'), HANG_MS)
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    clearTimeout(killer)
    expect({ code, out, err }).toEqual({
      code: 143,
      out: '',
      err: `✗ vx show  Workspace config ${workspace} did not finish evaluating within 1500ms\n\n  It never yielded, as a loop that never ends does: end the loop, or raise VX_CONFIG_WORKER_TIMEOUT\n`,
    })
  },
  HANG_MS + 5_000,
)

it(
  'a default export that never settles fails at the budget, in a project or the workspace config',
  async () => {
    // The deadline covered only the import: the awaited default hung
    // `vx lock` for good.
    const never = 'export default new Promise(() => { setInterval(() => {}, 1000) })\n'
    const env = { VX_CONFIG_WORKER_TIMEOUT: '300ms' }
    const r = await lock(never, env)
    expect({ code: r.code, out: r.out, err: r.err }).toEqual({
      code: 1,
      out: '',
      err: `✗ vx lock  lock not written\n\n  Project config ${r.file} did not finish evaluating within 300ms\n  Settle what its top level awaits, or raise VX_CONFIG_WORKER_TIMEOUT\n`,
    })
    const workspace = path.join(root, '.vx', 'workspace.mjs')
    await writeFile(workspace, never)
    const w = await lock('export default {}\n', env)
    expect({ code: w.code, out: w.out }).toEqual({ code: 1, out: '' })
    expect(w.err).toContain(
      `Workspace config ${workspace} did not finish evaluating within 300ms\n  Settle what its top level awaits, or raise VX_CONFIG_WORKER_TIMEOUT`,
    )
  },
  2 * HANG_MS + 5_000,
)

it(
  'a config’s floating rejection fails `vx lock`, as one after the verb does',
  async () => {
    // bin.ts counts a rejection nothing awaited as a failure, but the verb's
    // own code then overwrote the exit code: one during the lock exited 0.
    const r = await lock(
      "Promise.reject(new Error('lost'))\nexport default { tasks: { build: { exec: { command: 'true' } } } }\n",
    )
    expect({ code: r.code, err: r.err }).toEqual({
      code: 1,
      err: 'vx: unhandled rejection: lost\n',
    })
  },
  HANG_MS + 5_000,
)

it(
  'a config’s late throw fails `vx lock` with one line, as a floating rejection does',
  async () => {
    // Uncaught, Bun printed its crash and the process died mid-verb: a
    // plugin's timer that threw ended a run with no summary and no history.
    const r = await lock(
      "setTimeout(() => { throw new Error('late') }, 0)\nexport default { tasks: { build: { exec: { command: 'true' } } } }\n",
    )
    expect({ code: r.code, err: r.err }).toEqual({
      code: 1,
      err: 'vx: uncaught exception: late\n',
    })
  },
  HANG_MS + 5_000,
)

it(
  'a default Promise that spins after the import ends stops vx lock at the budget',
  async () => {
    // The watch ended with the import, so the default's own loop, past an
    // await, sat at full CPU, silent, until killed.
    const r = await lock(
      'export default (async () => { await new Promise((r) => setTimeout(r, 10)); while (true) {} })()\n',
      { VX_CONFIG_WORKER_TIMEOUT: '1500ms' },
    )
    expect({ code: r.code, out: r.out, err: r.err }).toEqual({
      code: 143,
      out: '',
      err: `✗ vx lock  lock not written\n\n  Project config ${r.file} did not finish evaluating within 1500ms\n  It never yielded, as a loop that never ends does: end the loop, or raise VX_CONFIG_WORKER_TIMEOUT\n`,
    })
  },
  HANG_MS + 5_000,
)
