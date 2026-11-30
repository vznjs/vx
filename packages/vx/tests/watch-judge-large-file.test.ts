// The judge read a file whole to know whether it changed: over 4 GiB the read
// threw (ENOMEM) and the file read as gone, so after the first edit every
// save settled to "the same" and no cycle ran.

import { mkdtemp, open, realpath, rm, truncate, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { fsClockNow } from '../src/memo/index.js'
import { ChangeJudge } from '../src/cli/watch-judge.js'

it('an edit to a file over 4 GiB is a change', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'vx-judge-large-')))
  try {
    expect(Bun.spawnSync(['git', 'init', '-q'], { cwd: root }).exitCode).toBe(0)
    const file = path.join(root, 'data.bin')
    // Sparse: no disk, but every byte is read back.
    await writeFile(file, '')
    await truncate(file, 4 * 2 ** 30 + 1)
    const judge = new ChangeJudge({
      workspaceRoot: root,
      armedAt: fsClockNow(root),
      held: () => false,
      uncached: () => new Set(),
    })
    judge.seed(file)
    const fh = await open(file, 'r+')
    await fh.write('edit', 0)
    await fh.close()
    judge.pending.set(file, 'data.bin')
    expect(judge.judge()).toBe('data.bin')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}, 60_000)
