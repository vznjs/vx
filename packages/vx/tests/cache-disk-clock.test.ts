// The cache folder on another disk (a network share) whose clock is not this
// machine's. A run took its moments ("the command started") from a file there
// and held the dates of project files to them: ahead, an edit put back during
// a build went unseen and the build was saved; behind, an app after its rebuilt
// library was not saved, on any run. Disk and clock are simulated.

import * as fs from 'node:fs'
import { rmSync } from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, spyOn } from 'bun:test'
import type { Logger } from '../src/report/index.js'
import { run } from './helpers/orchestrator.js'
import { addProject, gitInitCommit, makeWorkspace } from './helpers/workspace.js'

const silent = new Proxy({}, { get: () => () => undefined }) as Logger
const real = { stat: fs.statSync, fstat: fs.fstatSync, open: fs.openSync }

let root: string
let cacheDir: string
let skewMs: number
let spies: { mockRestore(): void }[]

beforeEach(async () => {
  root = await makeWorkspace({ prefix: 'vx-cache-clock-' })
  cacheDir = path.join(root, 'share')
  const there = new Set<number>()
  spies = [
    spyOn(fs, 'statSync').mockImplementation(((p: fs.PathLike, o?: fs.StatOptions) => {
      const st = real.stat(p, o as never) as fs.Stats | undefined
      return st !== undefined && String(p) === cacheDir ? Object.assign(st, { dev: -1 }) : st
    }) as typeof fs.statSync),
    spyOn(fs, 'openSync').mockImplementation(((
      p: fs.PathLike,
      flags: fs.OpenMode,
      mode?: fs.Mode,
    ) => {
      const fd = real.open(p, flags, mode)
      if (String(p).startsWith(path.join(cacheDir, '.vx-clock-'))) there.add(fd)
      else there.delete(fd)
      return fd
    }) as typeof fs.openSync),
    spyOn(fs, 'fstatSync').mockImplementation(((fd: number, o?: fs.StatOptions) => {
      const st = real.fstat(fd, o as never) as fs.Stats
      return there.has(fd) ? Object.assign(st, { mtimeMs: st.mtimeMs + skewMs }) : st
    }) as typeof fs.fstatSync),
  ]
})
afterEach(() => {
  for (const s of spies) s.mockRestore()
  rmSync(root, { recursive: true, force: true })
})

const build = async (): Promise<(string | undefined)[]> => {
  const r = await run({ cwd: root, tasks: ['build'], cacheDir, log: silent, handleSignals: false })
  expect(r.ok).toBe(true)
  return r.outcomes.map((o) => o.status)
}

it('an edit put back while a task runs is seen with the cache disk ahead', async () => {
  skewMs = 3000
  const dir = await addProject(root, 'app', {
    config: `export default { tasks: { build: { cache: true,
      exec: { command: 'mkdir -p dist; if [ -e edit ]; then echo edited > src; cp src dist/a; echo as was > src; else cp src dist/a; fi' },
      inputs: { files: ['src'] }, outputs: { files: ['dist/**'] } } } }`,
    files: { src: 'as was\n', edit: '', '.gitignore': 'dist\n' },
  })
  await gitInitCommit(root)
  await build()
  rmSync(path.join(dir, 'edit'))
  await build()
  expect(fs.readFileSync(path.join(dir, 'dist/a'), 'utf8')).toBe('as was\n')
})

it('an app behind a library is saved in the run that builds it with the cache disk behind', async () => {
  skewMs = -3000
  const task = (command: string, more = ''): string =>
    `export default { tasks: { build: { cache: true, ${more} exec: { command: '${command}' },
      inputs: { files: ['src'] }, outputs: { files: ['dist/**'] } } } }`
  await addProject(root, 'lib', {
    config: task('mkdir -p dist; cp src dist/a'),
    files: { src: '1\n', '.gitignore': 'dist\n' },
  })
  await addProject(root, 'app', {
    config: task('mkdir -p dist; cat ../lib/dist/a > dist/a', "dependsOn: ['lib#build'],"),
    files: { src: '1\n', '.gitignore': 'dist\n' },
  })
  await gitInitCommit(root)
  expect(await build()).toEqual(['success', 'success'])
  expect(await build()).toEqual(['cache-hit', 'cache-hit'])
})
