// What a watcher says late or not at all: a poll hears a save up to one
// interval after it, and macOS reports a folder moved in whole as one event on
// the folder, none on its files.

import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { ChangeJudge } from '../src/cli/watch-judge.js'
import { fsClockNow } from '../src/memo/index.js'

let root = ''
beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'vx-judge-unheard-')))
  expect(Bun.spawnSync(['git', 'init', '-q'], { cwd: root }).exitCode).toBe(0)
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const judgeOf = (listed: readonly string[]): ChangeJudge =>
  new ChangeJudge({
    workspaceRoot: root,
    armedAt: fsClockNow(root),
    held: () => false,
    uncached: () => new Set(),
    existedAtArm: new Set(listed),
  })

it('an edit written before the cycle, heard in it and put back is a change', async () => {
  const [a, b] = [path.join(root, 'a.txt'), path.join(root, 'b.txt')]
  await writeFile(a, 'v0')
  await writeFile(b, '1')
  const judge = judgeOf([a, b])
  judge.seed(a)
  judge.seed(b)
  await writeFile(b, '2')
  await writeFile(a, 'v1')
  await Bun.sleep(50)
  judge.pending.set(b, 'b.txt')
  expect(judge.judge()).toBe('b.txt')
  // The run reads `v1`; its event comes now.
  judge.pending.set(a, 'a.txt')
  judge.sawEvent(a)
  await writeFile(a, 'v0')
  expect(judge.judge()).toBe('a.txt')
})

it('a new file deleted while its cycle runs and put back is a change; a write probe is none', async () => {
  const [n, probe] = [path.join(root, 'n.txt'), path.join(root, '4913')]
  const judge = judgeOf([])
  await writeFile(n, 'new')
  judge.pending.set(n, 'n.txt')
  expect(judge.judge()).toBe('n.txt')
  // The run reads the tree without it, as `git stash -u` leaves it.
  await rm(n)
  for (const abs of [n, probe]) {
    judge.pending.set(abs, path.basename(abs))
    judge.sawEvent(abs)
  }
  await writeFile(n, 'new')
  expect(judge.judge()).toBe('n.txt')
  expect(judge.changed).toEqual([n])
})

it('a file deleted from a folder that came in whole is a change; a write probe is none', async () => {
  const src = path.join(root, 'src')
  await mkdir(src)
  await writeFile(path.join(src, 'old.txt'), 'x')
  const judge = judgeOf([src, path.join(src, 'old.txt')])
  const moved = path.join(src, 'moved')
  await mkdir(moved)
  await writeFile(path.join(moved, 'x.txt'), 'x')
  judge.pending.set(moved, 'src/moved')
  expect(judge.judge()).toBe('src/moved')
  await rm(path.join(moved, 'x.txt'))
  judge.pending.set(path.join(moved, 'x.txt'), 'src/moved/x.txt')
  expect(judge.judge()).toBe('src/moved/x.txt')
  // CONTROL: vim's, in a folder there from the start.
  judge.pending.set(path.join(src, '4913'), 'src/4913')
  expect(judge.judge()).toBeUndefined()
})
