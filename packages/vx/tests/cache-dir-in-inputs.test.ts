// A cache directory under a task's inputs (`--cache-dir a/src/cc`): the run
// made it and its `cache.lock` before the `*` .gitignore, so the first run's
// key read `cache.lock` as an untracked input and the second run missed.

import { mkdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { run } from './helpers/orchestrator.js'
import {
  applyGitEnumeration,
  GitFilesCache,
  resolveInputs,
  startGitEnumeration,
} from '../src/cache/index.js'
import {
  addProject,
  type Fixture,
  makeWorkspace,
  silentLogger,
  TIMEOUT,
} from './helpers/orchestrator-fixture.js'
import { gitIn } from './helpers/workspace.js'
import { relPosix } from '../src/util/index.js'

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

// The run's git listing starts before the cache folder is held, so it can
// meet `cache.lock` before the folder's `*` .gitignore: the first run keyed
// the lock and the next run missed (1 in 6 on CI). Whatever git listed, a
// file under the run's cache folder is no input.
it(
  'a file git listed under the cache folder is no input',
  async () => {
    await addProject(fx.root, 'a', {
      config: `export default { tasks: { build: { exec: { command: 'true' } } } }`,
      files: { 'src/x': 'v1\n' },
    })
    const git = gitIn(fx.root)
    git('add', '-A')
    git('commit', '-q', '-m', 'init')
    const dir = path.join(fx.root, 'packages', 'a')
    const cacheDir = path.join(dir, 'src', 'cc')
    await mkdir(cacheDir)
    await writeFile(path.join(cacheDir, 'cache.lock'), '')
    const cache = new GitFilesCache()
    cache.vxDirs = [cacheDir]
    await applyGitEnumeration(await startGitEnumeration(fx.root, ['.']), fx.root, [dir], cache)
    const got = await resolveInputs({
      projectDir: dir,
      workspaceRoot: fx.root,
      envSource: {},
      inputs: { files: ['src/**'] },
      ownOutputs: [],
      nestedProjectDirs: [],
      gitFilesCache: cache,
    })
    expect(got.files.map((f) => relPosix(dir, f))).toEqual(['src/x'])
  },
  TIMEOUT,
)
