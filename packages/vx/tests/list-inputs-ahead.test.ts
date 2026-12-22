// A task keyed after an uncached one lists its project again. Each such
// listing ran on the thread that starts tasks, one after the other: 400
// packages with an uncached codegen waited for 400 in a row.

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, spyOn } from 'bun:test'
import { GitFilesCache } from '../src/cache/git-inputs.js'
import { listInputsAhead } from '../src/cache/index.js'
import { gitInitCommit } from './helpers/workspace.js'

let root = ''
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), 'vx-ahead-')))
  for (const p of ['a', 'b']) {
    mkdirSync(path.join(root, p, 'src'), { recursive: true })
    writeFileSync(path.join(root, p, 'src/x.txt'), p)
  }
  gitInitCommit(root)
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const ahead = (cache: GitFilesCache, project: string) =>
  listInputsAhead({
    projectDir: path.join(root, project),
    workspaceRoot: root,
    inputs: { files: ['src/**'] },
    ownOutputs: [],
    gitFilesCache: cache,
  })

it('lists each project once for all who ask, together and off this thread', async () => {
  const cache = new GitFilesCache()
  const sync = spyOn(Bun, 'spawnSync')
  const spawned = spyOn(Bun, 'spawn')
  try {
    const waits = [ahead(cache, 'a'), ahead(cache, 'a'), ahead(cache, 'b')]
    expect(waits.every((w) => w instanceof Promise)).toBe(true)
    // Both started before either answered.
    expect(spawned.mock.calls.length).toBe(2)
    await Promise.all(waits)
    expect(sync.mock.calls.filter(([o]) => JSON.stringify(o).includes('ls-files'))).toEqual([])
  } finally {
    sync.mockRestore()
    spawned.mockRestore()
  }
  expect(cache.get(path.join(root, 'a'))).toEqual(['src/x.txt'])
  expect(cache.get(path.join(root, 'b'))).toEqual(['src/x.txt'])
  expect(ahead(cache, 'a')).toBeUndefined()
})

it('keeps no listing of a project a task wrote into meanwhile', async () => {
  const cache = new GitFilesCache()
  const a = path.join(root, 'a')
  const wait = ahead(cache, 'a')
  cache.delete(a)
  writeFileSync(path.join(a, 'src/new.txt'), 'n')
  // One that asks after the write waits for a listing of its own.
  const after = ahead(cache, 'a')
  await wait
  await after
  expect(cache.get(a)).toEqual(['src/new.txt', 'src/x.txt'])
})
