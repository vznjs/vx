// `vx run sum > run.log` with the log inside a task's inputs: vx's own
// output moved the input mid-run, so the task was never saved, and the
// warning told the user to declare the log in the task's outputs, which
// the task never wrote.

import { closeSync, openSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { warnOnMove } from './helpers/warn-on-move.js'

warnOnMove()

const BIN = path.resolve(import.meta.dir, 'helpers', 'vx-locked.ts')
let root: string

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'vx-own-output-'))
  await Bun.write(path.join(root, '.vx/workspace.mjs'), 'export default {}\n')
  // `half` reaches the log well after the key: the line that starts the task
  // may land before it on a busy machine.
  await writeFile(
    path.join(root, 'vx.config.mjs'),
    `export default { tasks: {
      sum: { exec: { command: 'sleep 0.3; echo half; sleep 0.3; echo done > out.txt' }, inputs: { files: ['**'] }, outputs: { files: ['out.txt'] }, cache: true },
      list: { exec: { command: 'true' }, inputs: { files: ['**'] }, outputs: { files: [] }, cache: true },
    } }\n`,
  )
  // Reads what //#list keyed: the log moving after that key withholds it.
  await Bun.write(
    path.join(root, 'app/vx.config.mjs'),
    `export default { name: 'app', tasks: { build: { exec: { command: 'sleep 0.3; echo built' }, inputs: { files: ['vx.config.mjs'] }, outputs: { files: [] }, cache: true, dependsOn: ['//#list'] } } }\n`,
  )
  await writeFile(path.join(root, '.gitignore'), 'out.txt\n')
  Bun.spawnSync({ cmd: ['git', 'init', '-q'], cwd: root })
})
afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

/** `vx <args> > run.log 2>&1` at the root: the log's text. */
async function runLogged(...args: string[]): Promise<string> {
  const log = path.join(root, 'run.log')
  await rm(log, { force: true })
  // One descriptor for both, as a shell's `> run.log 2>&1` gives.
  const fd = openSync(log, 'a')
  const proc = Bun.spawn([process.execPath, BIN, 'run', ...args], {
    cwd: root,
    stdout: fd,
    stderr: fd,
    env: { ...process.env, NO_COLOR: '1' },
  })
  expect(await proc.exited).toBe(0)
  closeSync(fd)
  return readFile(log, 'utf8')
}

describe("vx run's own output file inside a task's inputs", () => {
  it('the warning names it as vx output, not one the task should declare', async () => {
    const out = await runLogged('sum')
    expect(out).toContain('`run.log` changed after its key was taken')
    expect(out).toContain("where vx's own output goes")
    expect(out).not.toContain('declare it in outputs')
  }, 30_000)

  // `| tee run.log`: tee writes it, through vx's stdout pipe (Linux: found by /proc).
  it.skipIf(process.platform !== 'linux')(
    'a log tee writes from its output is named too',
    async () => {
      const log = path.join(root, 'run.log')
      await rm(log, { force: true })
      const proc = Bun.spawn(
        ['sh', '-c', `"${process.execPath}" "${BIN}" run sum 2>&1 | tee run.log >/dev/null`],
        { cwd: root, env: { ...process.env, NO_COLOR: '1' } },
      )
      expect(await proc.exited).toBe(0)
      const out = await readFile(log, 'utf8')
      expect(out).toContain('`run.log` changed after its key was taken')
      expect(out).toContain("where vx's own output goes")
      expect(out).not.toContain('declare it in outputs')
    },
    30_000,
  )

  it("a dependant's warning names it too", async () => {
    const out = await runLogged('app#build')
    expect(out).toContain('`run.log`, an input of //#list, changed after that task')
    expect(out).toContain("where vx's own output goes")
  }, 30_000)
})
