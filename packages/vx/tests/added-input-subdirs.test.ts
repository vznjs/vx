// A save's look for an input added since its listing reads a folder whose
// ctime has not moved only for its folders, and the same ones while that
// ctime holds. Each per-file task's save read its project's whole `test/`
// again: 3,000 such tasks in one project ran cold in 9.4 s, 4.6 s after.

import * as fs from 'node:fs'
import { mkdirSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, spyOn } from 'bun:test'
import { addedInput, type InputListing } from '../src/cache/index.js'

let root: string | undefined
afterEach(async () => {
  if (root !== undefined) await rm(root, { recursive: true, force: true })
})

async function project(): Promise<{
  dir: string
  listing: () => InputListing
  keyFiles: Set<string>
}> {
  root = await mkdtemp(path.join(os.tmpdir(), 'vx-added-subdirs-'))
  const dir = path.join(root, 'p')
  mkdirSync(path.join(dir, 'test/empty'), { recursive: true })
  const listed: string[] = []
  for (let i = 0; i < 300; i++) {
    writeFileSync(path.join(dir, `test/t${i}.test.js`), `${i}\n`)
    listed.push(`test/t${i}.test.js`)
  }
  Bun.spawnSync({ cmd: ['git', 'init', '-q'], cwd: root })
  // Past the racy window: the folder's ctime is one a later change cannot share.
  await Bun.sleep(1_200)
  return {
    dir,
    // A listing per task, as each task resolves its own.
    listing: () => ({
      root: dir,
      workspaceRoot: root!,
      listed,
      isInput: (rel) => rel.startsWith('test/'),
      linked: () => false,
      nested: () => false,
      prefixes: ['test'],
      literals: [],
    }),
    keyFiles: new Set(listed.map((f) => path.join(dir, f))),
  }
}

it("an unmoved folder's names are read once, however many tasks look", async () => {
  const { dir, listing, keyFiles } = await project()
  const listedAt = Date.now()
  const reads = spyOn(fs, 'readdirSync')
  try {
    for (let t = 0; t < 50; t++) expect(addedInput([listing()], keyFiles, listedAt)).toBeUndefined()
    // Before the fix: once per look, 50.
    expect(reads.mock.calls.filter(([p]) => p === path.join(dir, 'test')).length).toBe(1)
  } finally {
    reads.mockRestore()
  }
})

it('a file added in an unlisted folder is found after its parent was read', async () => {
  const { dir, listing, keyFiles } = await project()
  const listedAt = Date.now()
  expect(addedInput([listing()], keyFiles, listedAt)).toBeUndefined()
  await Bun.sleep(100)
  // Moves only `test/empty`'s ctime, not `test/`'s.
  writeFileSync(path.join(dir, 'test/empty/new.test.js'), 'n\n')
  expect(addedInput([listing()], keyFiles, listedAt)).toBe(path.join(dir, 'test/empty/new.test.js'))
})
