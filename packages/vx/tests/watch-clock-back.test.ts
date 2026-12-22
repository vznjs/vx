// The machine's clock is set back while `vx watch` waits (time sync after a
// laptop or VM wakes). The next save is dated before the last run, and was
// read as something that run had seen: no line and no build until the file was
// saved again.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'bun:test'
import { ChangeJudge } from '../src/cli/watch-judge.js'
import { clockOffset, sourceClockDir } from '../src/memo/index.js'

const HOUR_MS = 3_600_000
let dir = ''
afterEach(() => {
  vi.restoreAllMocks()
  if (dir !== '') rmSync(dir, { recursive: true, force: true })
  dir = ''
})

/** A watch armed and run while the clock is `aheadMs` ahead, then set back to the files' own. */
function editedAfterStepBack(aheadMs: number, ranToo: boolean): string | undefined {
  dir = mkdtempSync(path.join(tmpdir(), 'vx-watch-clock-'))
  const real = Date.now.bind(Date)
  let ahead = aheadMs
  vi.spyOn(Date, 'now').mockImplementation(() => real() + ahead)
  const judge = new ChangeJudge({
    workspaceRoot: dir,
    armedAt: Date.now(),
    held: () => false,
    uncached: () => new Set(),
  })
  if (ranToo) judge.lastCycle = { start: Date.now(), end: Date.now(), offset: clockOffset() }
  ahead = 0
  Bun.sleepSync(30)
  const file = path.join(dir, 'a.txt')
  writeFileSync(file, 'edited\n')
  judge.pending.set(file, 'app a.txt')
  return judge.judge()
}

it.each([false, true])(
  'the first save after the clock was set back is an edit (after a run: %p)',
  (ranToo) => {
    expect(editedAfterStepBack(HOUR_MS, ranToo)).toBe('app a.txt')
  },
)

it('a cache dir on another file system lends no clock to the sources', () => {
  dir = mkdtempSync(path.join(tmpdir(), 'vx-watch-clock-'))
  const own = path.join(dir, '.vx')
  const cache = path.join(own, 'cache')
  mkdirSync(cache, { recursive: true })
  expect(sourceClockDir(cache, dir)).toBe(cache)
  expect(sourceClockDir('/proc', dir)).toBe(own)
})
