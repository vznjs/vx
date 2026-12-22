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
import * as cacheModule from '../src/cache/index.js'
import {
  addedInput,
  Cache,
  dirReads,
  type InputListing,
  listAhead,
  withDirReads,
} from '../src/cache/index.js'
import type { TaskNode } from '../src/graph/index.js'
import { describeTaskInputs } from '../src/orchestrator/task-hash.js'
import { addProject, gitIn, makeWorkspace } from './helpers/workspace.js'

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
      below: () => true,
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

it('one listing asked again finds a folder and a file added since it found nothing', async () => {
  const { dir, listing, keyFiles } = await project()
  const one = [listing()]
  fs.rmdirSync(path.join(dir, 'test/empty'))
  await Bun.sleep(1_200)
  const listedAt = Date.now()
  // Twice: the second look skips the folder it knows holds no unlisted one.
  for (let t = 0; t < 2; t++) expect(addedInput(one, keyFiles, listedAt)).toBeUndefined()
  await Bun.sleep(100)
  mkdirSync(path.join(dir, 'test/late'))
  writeFileSync(path.join(dir, 'test/late/a.test.js'), 'a\n')
  expect(addedInput(one, keyFiles, listedAt)).toBe(path.join(dir, 'test/late/a.test.js'))
})

it('folders listed ahead of a look are not listed by it, unless one moved', async () => {
  const { dir, listing, keyFiles } = await project()
  const listedAt = Date.now()
  const at = dirReads()
  expect(
    withDirReads(at, () => addedInput([listing()], keyFiles, listedAt, undefined, true)),
  ).toBeUndefined()
  listAhead(at)
  const reads = spyOn(fs, 'readdirSync')
  try {
    expect(addedInput([listing()], keyFiles, listedAt)).toBeUndefined()
    expect(reads.mock.calls.filter(([p]) => p === path.join(dir, 'test'))).toEqual([])
  } finally {
    reads.mockRestore()
  }
  await Bun.sleep(100)
  writeFileSync(path.join(dir, 'test/late.test.js'), 'l\n')
  expect(addedInput([listing()], keyFiles, listedAt)).toBe(path.join(dir, 'test/late.test.js'))
})

// One project's generators each fill a folder of `gen/`, and a task reads each
// one. Every save walked all of `gen/`, and past 2,000 names asked git to list
// the project: 80 such pairs beside 20,000 files ran cold in 6.9 s, 2.3 s after.
it("a new folder is walked only where the task's inputs reach", async () => {
  const { dir, listing } = await project()
  const listedAt = Date.now()
  const keyFiles = new Set<string>()
  for (let i = 0; i < 20; i++) {
    mkdirSync(path.join(dir, `gen/${i}`), { recursive: true })
    for (let f = 0; f < 5; f++) writeFileSync(path.join(dir, `gen/${i}/${f}`), 'x\n')
  }
  for (let f = 0; f < 5; f++) keyFiles.add(path.join(dir, `gen/7/${f}`))
  const own = {
    ...listing(),
    isInput: (rel: string) => rel.startsWith('gen/7/'),
    prefixes: ['gen/7'],
    below: () => true,
  }
  const reads = spyOn(fs, 'readdirSync')
  try {
    expect(addedInput([own], keyFiles, listedAt)).toBeUndefined()
    const walked = reads.mock.calls.map(([p]) => path.relative(dir, String(p)))
    // Before the fix: all 20.
    expect(walked.filter((p) => p.startsWith('gen/'))).toEqual(['gen/7'])
  } finally {
    reads.mockRestore()
  }
  writeFileSync(path.join(dir, 'gen/7/new'), 'n\n')
  expect(addedInput([own], keyFiles, listedAt)).toBe(path.join(dir, 'gen/7/new'))
})

// Every save sweep under a task asks its `added` again: a one-project chain's
// N tasks are each asked by the N after it. The key's file set was built per
// ask, 3 s of a 1,500-task chain's 17 s cold run.
it("a task's key files are gathered once, however many sweeps ask", async () => {
  const ws = await makeWorkspace({ prefix: 'vx-added-keyfiles-' })
  root = ws
  const dir = await addProject(ws, 'app', { files: { 'src/a.ts': 'a' } })
  const git = gitIn(ws)
  git('add', '-A')
  git('commit', '-qm', 'init')
  const cache = new Cache(path.join(ws, '.vx', 'cache'))
  const asked = spyOn(cacheModule, 'addedInput')
  try {
    const described = await describeTaskInputs({
      node: {
        id: 'app#t',
        projectName: 'app',
        projectDir: dir,
        taskName: 't',
        config: {
          exec: { command: 'true' },
          inputs: { files: ['src/**'] },
          outputs: { files: [] },
          cache: true,
        },
        deps: [],
        requested: true,
      } as TaskNode,
      upstream: [],
      workspaceRoot: ws,
      cache,
      nestedProjectDirs: [],
    })
    expect(described.added!()).toBeUndefined()
    expect(described.added!()).toBeUndefined()
    expect(asked).toHaveBeenCalledTimes(2)
    // Before: a new set per ask.
    expect(asked.mock.calls[1]![1]).toBe(asked.mock.calls[0]![1])
  } finally {
    asked.mockRestore()
    cache.close()
  }
})
