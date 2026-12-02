// TMPDIR inside a task's inputs (`export TMPDIR=$PWD/src/tmp`): the run lock
// vx makes there read as a file that appeared mid-run, so no task was ever
// saved, each blamed for a file vx wrote.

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
const saved = process.env.TMPDIR
beforeEach(async () => {
  fx = await makeWorkspace('vx-tmpdir-in-inputs-')
})
afterEach(async () => {
  if (saved === undefined) delete process.env.TMPDIR
  else process.env.TMPDIR = saved
  await rm(fx.root, { recursive: true, force: true })
})

it(
  'the run lock in TMPDIR is no input: the first run saves, the second hits',
  async () => {
    await addProject(fx.root, 'a', {
      config: `export default { tasks: { build: { exec: { command: 'mkdir -p dist && cat src/x > dist/out' }, cache: true, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] } } } }`,
      files: { 'src/x': 'v1\n' },
    })
    const git = gitIn(fx.root)
    git('add', '-A')
    git('commit', '-q', '-m', 'init')
    const tmp = path.join(fx.root, 'packages', 'a', 'src', 'tmp')
    await mkdir(tmp)
    process.env.TMPDIR = tmp
    const opts = { cwd: fx.root, tasks: ['build'], log: silentLogger(fx) }
    const first = await run(opts)
    expect(first.outcomes.map((o) => [o.status, o.cache?.saved])).toEqual([['success', true]])
    expect((await run(opts)).outcomes.map((o) => o.status)).toEqual(['cache-hit'])
  },
  TIMEOUT,
)
