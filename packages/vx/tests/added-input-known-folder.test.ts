// A save's look for an input added since its listing asked `git ls-files`
// of an ignored folder the inputs name outright (`gen/**`, a dependency's
// output read from disk) each time the dependency made it again, though
// every file in it was one the key had read: 177 sync spawns in a run
// rebuilding 50 of 100 such projects. A walk that finds only key files asks
// git nothing.

import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, expect, it, spyOn } from 'bun:test'
import { Cache } from '../src/cache/index.js'
import type { TaskNode } from '../src/graph/index.js'
import { describeTaskInputs } from '../src/orchestrator/task-hash.js'
import { addProject, gitIn, makeWorkspace } from './helpers/workspace.js'

let root: string | undefined
afterEach(async () => {
  if (root !== undefined) await rm(root, { recursive: true, force: true })
})

async function described() {
  const ws = await makeWorkspace({ prefix: 'vx-added-known-' })
  root = ws
  const dir = await addProject(ws, 'app', {
    files: { 'src/a.ts': 'a', 'gen/g.txt': 'g1', '.gitignore': 'gen\n' },
  })
  const git = gitIn(ws)
  git('add', '-A')
  git('commit', '-qm', 'init')
  // Past the racy window: the folder's ctime is one a later change cannot share.
  await Bun.sleep(1_200)
  const cache = new Cache(path.join(ws, '.vx', 'cache'))
  const d = await describeTaskInputs({
    node: {
      id: 'app#build',
      projectName: 'app',
      projectDir: dir,
      taskName: 'build',
      config: {
        exec: { command: 'true' },
        inputs: { files: ['src/**', 'gen/**'] },
        outputs: { files: ['dist/**'] },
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
  await Bun.sleep(100)
  // The dependency's clean and its command: the folder is made again.
  rmSync(path.join(dir, 'gen'), { recursive: true, force: true })
  mkdirSync(path.join(dir, 'gen'))
  writeFileSync(path.join(dir, 'gen/g.txt'), 'g1')
  return { dir, d, cache }
}

const lsFiles = (spy: { mock: { calls: unknown[][] } }) =>
  spy.mock.calls.filter((c) => JSON.stringify(c[0]).includes('ls-files')).length

it('a folder made again holding only key files asks git nothing', async () => {
  const { d, cache } = await described()
  expect(d.inputs.files.some((f) => f.path.endsWith('/gen/g.txt'))).toBe(true)
  const spawns = spyOn(Bun, 'spawnSync')
  try {
    expect(d.added!()).toBeUndefined()
    // Before: one `git ls-files` per look.
    expect(lsFiles(spawns)).toBe(0)
  } finally {
    spawns.mockRestore()
    cache.close()
  }
})

it('a new name in that folder still goes to git', async () => {
  const { dir, d, cache } = await described()
  mkdirSync(path.join(dir, 'gen/sub'))
  writeFileSync(path.join(dir, 'gen/sub/h.txt'), 'h')
  const spawns = spyOn(Bun, 'spawnSync')
  try {
    d.added!()
    expect(lsFiles(spawns)).toBe(1)
  } finally {
    spawns.mockRestore()
    cache.close()
  }
})
