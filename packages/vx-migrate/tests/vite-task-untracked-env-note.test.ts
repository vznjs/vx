// Vite Task passes its default untracked env (CI, GITHUB_*, *_TOKEN, ...)
// to every task; vx passes what a task lists. A task reading one ran under
// `vp run` and lost it under vx with no word from the migration.

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, expect, it } from 'bun:test'
import { mapViteTaskWorkspace } from '../src/vite-task/vite-task-map.js'

let root: string
afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

it('the mapping notes the env Vite Task passes that vx does not', async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'vx-migrate-vtu-'))
  const dir = path.join(root, 'packages', 'a')
  await mkdir(dir, { recursive: true })
  const json = { name: 'a', scripts: { build: 'tsc' } }
  await writeFile(path.join(dir, 'package.json'), JSON.stringify(json))
  const m = await mapViteTaskWorkspace(root, [
    { name: 'a', dir, packageJson: json as never, configPath: null },
  ])
  expect(m.notes).toEqual([
    'Vite Task passes its default untracked env (CI, GITHUB_*, VERCEL_*, *_TOKEN and the rest) to each task; ' +
      'vx passes the names a task lists — add the ones a task reads to exec.env.passThrough',
  ])
  expect((await mapViteTaskWorkspace(root, [])).notes).toEqual([])
})
