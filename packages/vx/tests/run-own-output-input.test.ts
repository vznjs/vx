// `vx run sum > run.log` with the log inside a task's inputs: vx's own
// output moved the input mid-run, so the task was never saved, and the
// warning told the user to declare the log in the task's outputs, which
// the task never wrote.

import { closeSync, openSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'

const BIN = path.resolve(import.meta.dir, 'helpers', 'vx-locked.ts')
let root: string

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'vx-own-output-'))
  await Bun.write(path.join(root, '.vx/workspace.mjs'), 'export default {}\n')
  await writeFile(
    path.join(root, 'vx.config.mjs'),
    `export default { tasks: { sum: { exec: { command: 'sleep 0.3; echo done > out.txt' }, inputs: { files: ['**'] }, outputs: { files: ['out.txt'] }, cache: true } } }\n`,
  )
  await writeFile(path.join(root, '.gitignore'), 'out.txt\n')
  Bun.spawnSync({ cmd: ['git', 'init', '-q'], cwd: root })
})
afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

describe("vx run's own output file inside a task's inputs", () => {
  it('the warning names it as vx output, not one the task should declare', async () => {
    const log = path.join(root, 'run.log')
    // One descriptor for both, as a shell's `> run.log 2>&1` gives.
    const fd = openSync(log, 'a')
    const proc = Bun.spawn([process.execPath, BIN, 'run', 'sum'], {
      cwd: root,
      stdout: fd,
      stderr: fd,
      env: { ...process.env, NO_COLOR: '1' },
    })
    expect(await proc.exited).toBe(0)
    closeSync(fd)
    const out = await readFile(log, 'utf8')
    expect(out).toContain('`run.log` changed after its key was taken')
    expect(out).toContain("where vx's own output goes")
    expect(out).not.toContain('declare it in outputs')
  }, 30_000)
})
