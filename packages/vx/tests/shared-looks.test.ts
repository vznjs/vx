// With `packages/*/conf.json` in every package's inputs, each start and save
// looked in every package's folder for a file its key did not fold: 900
// packages took 27 s on a first run. One task's look answers for the next
// until a command may have written there; what any other writer adds is
// found at the run's end.

import * as fs from 'node:fs'
import { existsSync } from 'node:fs'
import { rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, spyOn } from 'bun:test'
import {
  addedInput,
  GitFilesCache,
  resolveInputs,
  SharedLooks,
  throughLooks,
  type WorkspaceFilesCache,
} from '../src/cache/index.js'
import { commandWindows } from '../src/orchestrator/index.js'
import { addProject, gitInitCommit, makeWorkspace } from './helpers/workspace.js'
import { vxSync } from './helpers/vx.js'
import { warnOnMove } from './helpers/warn-on-move.js'

warnOnMove()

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
  const workspaceFilesCache: WorkspaceFilesCache = new Map()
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
      workspaceFilesCache,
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
  looks.commandOpened(at('c'))
  expect(b().found).toBe(at('c/new.json'))
  await rm(at('c/new.json'))
  written = false
  // Its own folder is its own to look at, whoever looked before.
  await writeFile(at('b/new.json'), 'x')
  expect(b().found).toBe(at('b/new.json'))
})

it('a look asks only the folders a command may have written in since, not each package again', async () => {
  const all = Array.from({ length: 12 }, (_, i) => `p${String(i).padStart(2, '0')}`)
  for (const p of all) await addProject(root, p, { files: { 'conf.json': p, 'src/s': p } })
  // Sorts between `p01` and what is in it.
  await addProject(root, 'p01-x', { files: { 'conf.json': 'x', 'src/s': 'x' } })
  gitInitCommit(root)
  const gitFilesCache = new GitFilesCache()
  const workspaceFilesCache: WorkspaceFilesCache = new Map()
  const listedAt = Date.now()
  // As a run wires them (`KeyedTasks`).
  const windows = commandWindows()
  const looks = new SharedLooks((abs, since) => windows.reachedSince(abs, since, Date.now(), true))
  windows.onOpen((dir, reach) => looks.commandOpened(reach === 'workspace' ? undefined : dir))
  const task = async (project: string) => {
    const { files, listings } = await resolveInputs({
      projectDir: at(project),
      workspaceRoot: root,
      envSource: {},
      inputs: { files: ['src/**'], workspaceFiles: ['packages/*/*.json'] },
      ownOutputs: [],
      nestedProjectDirs: [],
      gitFilesCache,
      workspaceFilesCache,
    })
    const keyFiles = new Set(files)
    return () => {
      const stats = spyOn(fs, 'lstatSync')
      try {
        const { found } = throughLooks(looks, at(project), () =>
          addedInput(listings, keyFiles, listedAt),
        )
        const asked = stats.mock.calls.map(([p]) => path.relative(at(''), String(p)))
        return { found, asked: [...new Set(asked.filter((p) => /^p[^/]*$/.test(p)))].sort() }
      } finally {
        stats.mockRestore()
      }
    }
  }
  const a = await task('p00')
  const b = await task('p05')
  expect(a().asked.length).toBe(13)
  // Its own project is its own to look at; `p00` was no other's to answer for.
  expect(b()).toEqual({ found: undefined, asked: ['p00', 'p05'] })
  expect(b()).toEqual({ found: undefined, asked: ['p05'] })
  const end = windows.open('p01#t', at('p01'), 'project')
  expect(b()).toEqual({ found: undefined, asked: ['p01', 'p05'] })
  // Still running: asked by each look until it ended.
  await writeFile(at('p01/new.json'), 'x')
  expect(b()).toEqual({ found: at('p01/new.json'), asked: ['p01', 'p05'] })
  await rm(at('p01/new.json'))
  end()
  await Bun.sleep(3)
  expect(b()).toEqual({ found: undefined, asked: ['p01', 'p05'] })
  expect(b()).toEqual({ found: undefined, asked: ['p05'] })
  // One that may write anywhere.
  windows.open('p02#t', at('p02'), 'workspace')
  await writeFile(at('p09/new.json'), 'x')
  expect(b().found).toBe(at('p09/new.json'))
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

it('a file `git stash` takes away again is in no entry, though vx looked before git was done', async () => {
  const read = 'mkdir -p dist && cat ../*/*.conf > dist/x'
  const task = (deps: string[], command: string, more: string): string =>
    `export default { tasks: { t: { dependsOn: ${JSON.stringify(deps)}, exec: { command: ${JSON.stringify(command)} }, ${more} } } }`
  const cached = `cache: true, inputs: { files: ['src/**'], workspaceFiles: ['packages/*/*.conf'], tasks: [] }, outputs: { files: ['dist/**'] }`
  await addProject(root, 'a', {
    config: task([], read, cached),
    files: { 'src/s': 'a', 'a.conf': 'a' },
  })
  await addProject(root, 'b', {
    config: task(['a#t'], `echo new > ../c/c.conf && ${read}`, cached),
    files: { 'src/s': 'b' },
  })
  await addProject(root, 'c', { files: { 'src/s': 'c' } })
  // As `git stash -u`: the new file goes first, `HEAD`'s log is written last.
  // vx looks at what is saved a second after the save, here between the two.
  await addProject(root, 'd', {
    config: task(
      ['a#t', 'b#t'],
      'rm ../c/c.conf && sleep 2 && echo x >> src/s && git stash -q',
      '',
    ),
    files: { 'src/s': 'd' },
  })
  await writeFile(path.join(root, '.gitignore'), 'dist\n.vx/cache\n')
  gitInitCommit(root)
  expect(vxSync(root, ['lock']).code).toBe(0)
  expect(vxSync(root, ['run', 't', '--all']).code).toBe(0)
  expect(vxSync(root, ['run', 't', '--all', '--dry']).text).toContain(
    '1 cache hit (1 local) · 1 would run · 1 no-cache',
  )
}, 30_000)

it('names the folder of a file that went before git was asked of it, where asked to', async () => {
  for (const p of ['a', 'c']) await addProject(root, p, { files: { 'conf.json': p, 'src/s': p } })
  gitInitCommit(root)
  const gitFilesCache = new GitFilesCache()
  await Bun.sleep(50)
  const listedAt = Date.now()
  const { files, listings } = await resolveInputs({
    projectDir: at('a'),
    workspaceRoot: root,
    envSource: {},
    inputs: { files: ['src/**'], workspaceFiles: ['packages/*/*.json'] },
    ownOutputs: [],
    nestedProjectDirs: [],
    gitFilesCache,
    workspaceFilesCache: new Map(),
  })
  const look = async (anyMove: boolean): Promise<string | undefined> => {
    const file = at('c/new.json')
    await writeFile(file, 'x')
    // It goes between vx's look at the folder and git's.
    const known = spyOn(gitFilesCache, 'knownNew').mockImplementation(() => {
      fs.rmSync(file, { force: true })
      return undefined
    })
    const found = addedInput(listings, new Set(files), listedAt, false, undefined, anyMove)
    expect(known).toHaveBeenCalled()
    return found
  }
  expect(await look(false)).toBeUndefined()
  expect(await look(true)).toBe(at('c'))
  const named = (): string | undefined =>
    addedInput(listings, new Set(files), listedAt, false, undefined, true)
  // Moved long since, it is git's to tell.
  const now = spyOn(Date, 'now').mockReturnValue(Date.now() + 11_000)
  try {
    expect(named()).toBeUndefined()
  } finally {
    now.mockRestore()
  }
  expect(named()).toBe(at('c'))
  // A first build makes a `dist` in every folder: nothing went there last.
  fs.mkdirSync(at('c/dist'))
  expect(named()).toBeUndefined()
  // One made after a listed file went hides nothing.
  fs.rmSync(at('c/conf.json'))
  fs.mkdirSync(at('c/build'))
  expect(named()).toBe(at('c'))
})
