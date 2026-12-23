// With `packages/*/conf.json` in every package's inputs, each start and save
// looked in every package's folder for a file its key did not fold: 900
// packages took 27 s on a first run. One task's look answers for the next
// until a command may have written there; what any other writer adds is
// found at the run's end.

import { existsSync } from 'node:fs'
import { rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import {
  addedInput,
  GitFilesCache,
  resolveInputs,
  SharedLooks,
  throughLooks,
} from '../src/cache/index.js'
import { addProject, gitInitCommit, makeWorkspace } from './helpers/workspace.js'
import { vxSync } from './helpers/vx.js'

let root = ''
beforeEach(async () => {
  root = await makeWorkspace({ prefix: 'vx-shared-looks-' })
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})
const at = (rel: string): string => path.join(root, 'packages', rel)

it("a folder outside its project that one task's look found nothing new in answers for the next", async () => {
  for (const p of ['a', 'b', 'c'])
    await addProject(root, p, { files: { 'conf.json': p, 'src/s': p } })
  gitInitCommit(root)
  const gitFilesCache = new GitFilesCache()
  const listedAt = Date.now()
  let written = false
  const looks = new SharedLooks(() => written)
  const task = async (project: string) => {
    const { files, listings } = await resolveInputs({
      projectDir: at(project),
      workspaceRoot: root,
      envSource: {},
      inputs: { files: ['src/**'], workspaceFiles: ['packages/*/*.json'] },
      ownOutputs: [],
      nestedProjectDirs: [],
      gitFilesCache,
    })
    const keyFiles = new Set(files)
    return () => throughLooks(looks, at(project), () => addedInput(listings, keyFiles, listedAt))
  }
  const a = await task('a')
  const b = await task('b')
  expect(a()).toEqual({ found: undefined, skipped: false })
  expect(b()).toEqual({ found: undefined, skipped: true })
  await writeFile(at('c/new.json'), 'x')
  // No command could write there: the run's end looks.
  expect(b()).toEqual({ found: undefined, skipped: true })
  written = true
  expect(b().found).toBe(at('c/new.json'))
  await rm(at('c/new.json'))
  written = false
  // Its own folder is its own to look at, whoever looked before.
  await writeFile(at('b/new.json'), 'x')
  expect(b().found).toBe(at('b/new.json'))
})

it("a file written outside its package is in no entry it saved, though another's look had passed", async () => {
  const task = (deps: string[], command: string): string =>
    `export default { tasks: { t: { dependsOn: ${JSON.stringify(deps)}, exec: { command: ${JSON.stringify(command)} },
      cache: true, inputs: { files: ['src/**'], workspaceFiles: ['packages/*/*.conf'] },
      outputs: { files: ['dist/**'] } } } }`
  const read = 'mkdir -p dist && cat ../*/*.conf > dist/x'
  await addProject(root, 'a', { config: task([], read), files: { 'src/s': 'a', 'a.conf': 'a' } })
  // It reads what it wrote into a package no task of the run belongs to.
  await addProject(root, 'b', {
    config: task(['a#t'], `echo new > ../c/c.conf && ${read}`),
    files: { 'src/s': 'b' },
  })
  await addProject(root, 'c', { files: { 'src/s': 'c' } })
  await writeFile(path.join(root, '.gitignore'), 'dist\n.vx/cache\n')
  gitInitCommit(root)
  expect(vxSync(root, ['lock']).code).toBe(0)
  const first = vxSync(root, ['run', 't', '--all'])
  expect(first.text).toContain('packages/c/c.conf')
  expect(first.text).toContain('1 not saved')
  expect(existsSync(at('c/c.conf'))).toBe(true)
  await rm(at('c/c.conf'))
  // Back to the first keys: only `a`'s entry was built from what its key names.
  expect(vxSync(root, ['run', 't', '--all', '--dry']).text).toContain(
    '1 cache hit (1 local) · 1 would run',
  )
})
