// A recorded dependency link judged by the files behind it alone: an install
// that points it at another copy with equal bytes re-keys the task (the key
// folds the target string), yet the watch settled it to "the same".

import { mkdir, mkdtemp, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { fsClockNow } from '../src/memo/index.js'
import { ChangeJudge } from '../src/cli/watch-judge.js'

it('a recorded link pointed at an equal copy is a change', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'vx-judge-extras-link-')))
  try {
    expect(Bun.spawnSync(['git', 'init', '-q'], { cwd: root }).exitCode).toBe(0)
    await writeFile(path.join(root, '.gitignore'), 'node_modules\n')
    for (const copy of ['a', 'b']) {
      await mkdir(path.join(root, 'store', copy), { recursive: true })
      await writeFile(path.join(root, 'store', copy, 'index.js'), 'same\n')
    }
    await mkdir(path.join(root, 'node_modules'))
    const link = path.join(root, 'node_modules', 'foo')
    await symlink('../store/a', link)
    const src = path.join(root, 'src.txt')
    await writeFile(src, '1')
    const judge = new ChangeJudge({
      workspaceRoot: root,
      armedAt: fsClockNow(root),
      held: () => false,
      uncached: () => new Set(),
      extras: () => [link],
      namedIgnored: () => [link],
    })
    judge.seed(src)
    await writeFile(src, '2')
    judge.pending.set(src, 'src.txt')
    // The cycle this starts records the link as its run reads it.
    expect(judge.judge()).toBe('src.txt')
    await unlink(link)
    await symlink('../store/b', link)
    judge.pending.set(link, 'node_modules/foo')
    expect(judge.judge()).toBe('node_modules/foo')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('a recorded copy installed again with the same bytes is no change, its folders heard one by one', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'vx-judge-extras-same-')))
  try {
    expect(Bun.spawnSync(['git', 'init', '-q'], { cwd: root }).exitCode).toBe(0)
    const dep = path.join(root, 'node_modules', 'dep')
    const lib = path.join(dep, 'lib')
    const install = async (): Promise<void> => {
      await rm(dep, { recursive: true, force: true })
      await mkdir(lib, { recursive: true })
      await writeFile(path.join(lib, 'index.js'), 'same\n')
    }
    await install()
    const src = path.join(root, 'src.txt')
    await writeFile(src, '1')
    const judge = new ChangeJudge({
      workspaceRoot: root,
      armedAt: fsClockNow(root),
      held: () => false,
      uncached: () => new Set(),
      extras: () => [dep],
      namedIgnored: () => [dep, lib],
    })
    judge.seed(src)
    judge.seed(lib)
    await writeFile(src, '2')
    judge.pending.set(src, 'src.txt')
    expect(judge.judge()).toBe('src.txt')
    await install()
    for (const p of [dep, lib]) judge.pending.set(p, path.relative(root, p))
    expect(judge.judge()).toBeUndefined()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
