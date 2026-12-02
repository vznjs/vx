// A cache directory under a task's inputs (`--cache-dir a/src/cc`): the run
// made it and its `cache.lock` before the `*` .gitignore, so the first run's
// key read `cache.lock` as an untracked input and the second run missed.

import { mkdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { run } from './helpers/orchestrator.js'
import {
  addProject,
  type Fixture,
  makeWorkspace,
  silentLogger,
  TIMEOUT,
} from './helpers/orchestrator-fixture.js'
import { gitIn } from './helpers/workspace.js'

let fx: Fixture
beforeEach(async () => {
  fx = await makeWorkspace('vx-cache-in-inputs-')
})
afterEach(async () => {
  await rm(fx.root, { recursive: true, force: true })
})

for (const existing of [false, true]) {
  it(
    `the second run hits (cache directory ${existing ? 'already there, empty' : 'made by the run'})`,
    async () => {
      await addProject(fx.root, 'a', {
        config: `export default { tasks: { build: { exec: { command: 'mkdir -p dist && cat src/x > dist/out' }, cache: true, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] } } } }`,
        files: { 'src/x': 'v1\n' },
      })
      const git = gitIn(fx.root)
      git('add', '-A')
      git('commit', '-q', '-m', 'init')
      const cacheDir = path.join(fx.root, 'packages', 'a', 'src', 'cc')
      if (existing) await mkdir(cacheDir)
      const opts = { cwd: fx.root, tasks: ['build'], cacheDir, log: silentLogger(fx) }
      expect((await run(opts)).outcomes.map((o) => o.status)).toEqual(['success'])
      expect((await run(opts)).outcomes.map((o) => o.status)).toEqual(['cache-hit'])
    },
    TIMEOUT,
  )
}
