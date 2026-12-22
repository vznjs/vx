// What the adapters write for a rival: each feature a case needs is
// declared the way that tool's own docs do, or its score is our mistake.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, expect, it } from 'bun:test'
import { nx } from '../src/adapters/nx.ts'
import { turbo } from '../src/adapters/turbo.ts'
import { viteTask } from '../src/adapters/vite-task.ts'
import type { WorkspaceSpec } from '../src/spec.ts'

const ws: WorkspaceSpec = {
  projects: {
    lib: {
      tags: ['core'],
      tasks: { build: { env: ['MODE'], outputs: ['dist/**'] } },
    },
    app: {
      deps: ['lib'],
      tasks: { build: { inputs: ['src/**'], dependsOn: ['^build'], outputs: ['dist/**'] } },
    },
  },
}

let dir: string
beforeAll(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'conf-configure-'))
  for (const name of ['lib', 'app']) {
    await mkdir(path.join(dir, 'packages', name), { recursive: true })
    await writeFile(path.join(dir, 'packages', name, 'package.json'), JSON.stringify({ name }))
  }
})
afterAll(() => rm(dir, { recursive: true, force: true }))

const json = (rel: string): Promise<any> => Bun.file(path.join(dir, rel)).json()

it('Turborepo gets each project’s tags, and a file’s permissions in its key', async () => {
  await turbo.configure(dir, ws, () => 'true')
  expect((await json('packages/lib/turbo.json')).tags).toEqual(['core'])
  expect((await json('turbo.json')).futureFlags.hashFilePermissions).toBe(true)
  expect(Object.keys(turbo.lacks)).not.toContain('select-tag')
})

it('Nx keys a dependant on its dependency’s variables and built files', async () => {
  await nx.configure(dir, ws, () => 'true')
  expect((await json('packages/lib/project.json')).namedInputs['build-env']).toContainEqual({
    env: 'MODE',
  })
  expect((await json('packages/lib/project.json')).targets.build.inputs).toContainEqual({
    env: 'MODE',
  })
  expect((await json('packages/app/project.json')).targets.build.inputs).toEqual([
    'build-inputs',
    '^build-inputs',
    '^build-env',
    { dependentTasksOutputFiles: '**/*', transitive: true },
  ])
})

it('a dry run is each tool’s own', () => {
  expect(nx.run('build', undefined, { dry: true })).toContain('--graph=stdout')
  expect(viteTask.run('build', undefined, { dry: true })).toContain('--dry-run')
  for (const tool of [nx, viteTask]) expect(Object.keys(tool.lacks)).not.toContain('dry-run')
})
