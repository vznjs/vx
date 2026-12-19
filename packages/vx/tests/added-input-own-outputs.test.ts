// A save's look for an input added since its listing asked `git ls-files`
// of every unlisted folder its globs reach. Under `inputs.files: ['**']` that
// is the task's own `dist/`, made again by each run's clean: one sync spawn
// per look, 109 in a run rebuilding 45 of 100 projects (~15 ms each on a
// 100,000-file repo). No untracked file under its own outputs is an input.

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

async function described(outputs: string[], gitignore = 'dist\n', files = ['**']) {
  const ws = await makeWorkspace({ prefix: 'vx-added-own-' })
  root = ws
  const dir = await addProject(ws, 'app', { files: { 'src/a.ts': 'a', '.gitignore': gitignore } })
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
        inputs: { files },
        outputs: { files: outputs },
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
  return { dir, d, cache }
}

const lsFiles = (spy: { mock: { calls: unknown[][] } }) =>
  spy.mock.calls.filter((c) => JSON.stringify(c[0]).includes('ls-files')).length

it("a run's own output folder, made again, asks git nothing", async () => {
  const { dir, d, cache } = await described(['dist/**'])
  rmSync(path.join(dir, 'dist'), { recursive: true, force: true })
  mkdirSync(path.join(dir, 'dist'))
  writeFileSync(path.join(dir, 'dist/out.js'), 'x')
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

it('a folder the inputs take back with `!` asks git nothing', async () => {
  const { dir, d, cache } = await described(['dist/**'], 'dist\ntmp\n', ['**', '!tmp/**'])
  mkdirSync(path.join(dir, 'tmp'))
  writeFileSync(path.join(dir, 'tmp/scratch'), 's')
  const spawns = spyOn(Bun, 'spawnSync')
  try {
    expect(d.added!()).toBeUndefined()
    expect(lsFiles(spawns)).toBe(0)
  } finally {
    spawns.mockRestore()
    cache.close()
  }
})

it('a file added in a new folder that is no output is still found', async () => {
  const { dir, d, cache } = await described(['dist/**'])
  mkdirSync(path.join(dir, 'gen'))
  writeFileSync(path.join(dir, 'gen/b.ts'), 'b')
  try {
    expect(d.added!()).toBe(path.join(dir, 'gen/b.ts'))
  } finally {
    cache.close()
  }
})

it('an output folder a `!` hands back to the inputs is still asked', async () => {
  // Not ignored: the `!` makes its files inputs a broad glob takes.
  const { dir, d, cache } = await described(['dist/**', '!dist/keep/**'], 'node_modules\n')
  mkdirSync(path.join(dir, 'dist/keep'), { recursive: true })
  writeFileSync(path.join(dir, 'dist/keep/k.ts'), 'k')
  try {
    expect(d.added!()).toBe(path.join(dir, 'dist/keep/k.ts'))
  } finally {
    cache.close()
  }
})
