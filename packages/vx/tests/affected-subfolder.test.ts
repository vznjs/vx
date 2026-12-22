// --affected in a workspace below its git root: `git hash-object --stdin-paths`
// reads a relative path from the repository root, so an uncommitted edit was
// judged by the root's file of that path, or by none.
import { mkdtemp, mkdir, realpath, rm, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { affectedProjects } from '../src/workspace/affected.js'
import { gitIn, gitInitCommit } from './helpers/workspace.js'

let repo: string
let root: string

beforeEach(async () => {
  repo = await realpath(await mkdtemp(path.join(os.tmpdir(), 'vx-affected-subfolder-')))
  root = path.join(repo, 'web')
  for (const dir of ['web/a', 'web/b', 'a']) {
    await mkdir(path.join(repo, dir), { recursive: true })
    await writeFile(path.join(repo, dir, 'f.txt'), 'one\n')
  }
  gitInitCommit(repo)
})

afterEach(async () => {
  await rm(repo, { recursive: true, force: true })
})

const owners = async () => {
  const projects = ['a', 'b'].map((name) => ({
    name,
    dir: path.join(root, name),
    configPath: null,
  }))
  return [...(await affectedProjects({ workspaceRoot: root, since: 'HEAD', projects }))].sort()
}

it("an edit beside an unedited file of the same path at the repository's root selects its project", async () => {
  await writeFile(path.join(root, 'a/f.txt'), 'two\n')
  expect(await owners()).toEqual(['a'])
})

it('a touched file is no change', async () => {
  await utimes(path.join(root, 'b/f.txt'), 1, 1)
  expect(await owners()).toEqual([])
})

it('an unedited assume-unchanged file is no change', async () => {
  gitIn(root)('update-index', '--assume-unchanged', 'b/f.txt')
  expect(await owners()).toEqual([])
})
