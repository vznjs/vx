// A cycle a plugin refused ("run `npm install`") read nothing the watch
// judges: the install that fixes it writes `node_modules` and the
// lockfile's same bytes, each judged "the same", and the loop stayed idle on
// the old build until the next save.

import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { fsClockNow } from '../src/memo/index.js'
import { commandWindows } from '../src/orchestrator/index.js'
import { ChangeJudge } from '../src/cli/watch-judge.js'

it('after a failed cycle, an event that changes nothing retries', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'vx-judge-retry-')))
  try {
    expect(Bun.spawnSync(['git', 'init', '-q'], { cwd: root }).exitCode).toBe(0)
    await writeFile(path.join(root, '.gitignore'), 'node_modules\n')
    const lock = path.join(root, 'package-lock.json')
    await writeFile(lock, '{}')
    await mkdir(path.join(root, 'node_modules'))
    const marker = path.join(root, 'node_modules', '.package-lock.json')
    const judge = new ChangeJudge({
      workspaceRoot: root,
      armedAt: fsClockNow(root),
      held: () => false,
      uncached: () => new Set(),
    })
    judge.seed(lock)
    const install = async (): Promise<void> => {
      await writeFile(lock, '{}')
      await writeFile(marker, '{}')
      judge.pending.set(marker, 'node_modules/.package-lock.json')
      judge.pending.set(lock, 'package-lock.json')
    }
    await install()
    expect(judge.judge()).toBeUndefined()
    // A write of the failed run's own command retries nothing: it would fail
    // the same way, unheard.
    const windows = commandWindows()
    const start = fsClockNow(root)
    const close = windows.open('root#gen', root, 'workspace')
    await install()
    close()
    judge.failed = { start, end: fsClockNow(root), windows }
    expect(judge.judge()).toBeUndefined()
    // An install still writing while the refused cycle ran is the fix.
    const during = fsClockNow(root)
    await install()
    judge.failed = { start: during, end: fsClockNow(root), windows: commandWindows() }
    expect(judge.judge()).toBe('node_modules/.package-lock.json')
    expect(judge.retry).toBe(true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
