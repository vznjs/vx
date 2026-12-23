// A task's inputs are found among the project's listed paths its globs can
// reach, not every path the project holds. A per-file task (`test/a.test.js`)
// asked each of its project's thousands of paths and kept a verdict for each:
// 3,000 such tasks in one project ran cold at 1.4 GB, 276 MB once each asks
// only under its globs' static prefixes.

import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, spyOn } from 'bun:test'
import { resolveInputs } from '../src/cache/index.js'
import { relPosix } from '../src/util/index.js'

let root: string | undefined
afterEach(async () => {
  if (root !== undefined) await rm(root, { recursive: true, force: true })
})

const git = (cwd: string, ...args: string[]) =>
  Bun.spawnSync({ cmd: ['git', ...args], cwd, stdout: 'ignore', stderr: 'ignore' })

async function project(files: number): Promise<string> {
  root = await mkdtemp(path.join(os.tmpdir(), 'vx-scan-reach-'))
  const dir = path.join(root, 'p')
  mkdirSync(path.join(dir, 'test'), { recursive: true })
  mkdirSync(path.join(dir, 'src'), { recursive: true })
  mkdirSync(path.join(root, 'shared'), { recursive: true })
  writeFileSync(path.join(root, 'shared/s.js'), 's\n')
  writeFileSync(path.join(dir, 'src/a.js'), 'a\n')
  for (let i = 0; i < files; i++) writeFileSync(path.join(dir, `test/t${i}.test.js`), `${i}\n`)
  // A linked directory git lists as one path: the way to an input.
  symlinkSync('../shared', path.join(dir, 'lib'))
  git(root, 'init', '-q')
  git(root, 'add', '-A')
  return dir
}

const resolve = (dir: string, files: string[]) =>
  resolveInputs({
    projectDir: dir,
    workspaceRoot: root!,
    envSource: {},
    inputs: { files },
    ownOutputs: [],
    nestedProjectDirs: [],
  }).then((r) => r.files.map((f) => relPosix(dir, f)))

it("a per-file task asks only the paths its globs reach, not the project's", async () => {
  const dir = await project(2_000)
  const tests = spyOn(RegExp.prototype, 'test')
  try {
    expect(await resolve(dir, ['src/**', 'test/t7.test.js'])).toEqual([
      'src/a.js',
      'test/t7.test.js',
    ])
    // Before the fix: one ask per listed path, over 2,000.
    expect(tests.mock.calls.length).toBeLessThan(200)
  } finally {
    tests.mockRestore()
  }
})

it("a list of another package's files asks only the paths under it, and takes its links", async () => {
  const dir = await project(2_000)
  const tests = spyOn(RegExp.prototype, 'test')
  const ws = (workspaceFiles: string[]): Promise<string[]> =>
    resolveInputs({
      projectDir: dir,
      workspaceRoot: root!,
      envSource: {},
      inputs: { files: [], workspaceFiles },
      ownOutputs: [],
      nestedProjectDirs: [],
    }).then((r) => r.files.map((f) => relPosix(root!, f)))
  try {
    expect(await ws(['shared/**', 'p/src/*.js'])).toEqual(['p/src/a.js', 'shared/s.js'])
    // One ask per path of the repository, per task with a list of its own.
    expect(tests.mock.calls.length).toBeLessThan(200)
    expect(await ws(['p/lib/**'])).toEqual(['p/lib'])
  } finally {
    tests.mockRestore()
  }
})

it('a glob through a linked directory and one with no static prefix still take their paths', async () => {
  const dir = await project(20)
  expect(await resolve(dir, ['lib/**'])).toEqual(['lib'])
  // The link may hold a match: it is an input too.
  expect(await resolve(dir, ['**/t1*.js'])).toEqual([
    'lib',
    'test/t1.test.js',
    'test/t10.test.js',
    'test/t11.test.js',
    'test/t12.test.js',
    'test/t13.test.js',
    'test/t14.test.js',
    'test/t15.test.js',
    'test/t16.test.js',
    'test/t17.test.js',
    'test/t18.test.js',
    'test/t19.test.js',
  ])
})
