// The cache folder on another disk (a network share) whose clock is not this
// machine's. A run took its moments ("the command started") from a file there
// and held the dates of project files to them: ahead, an edit put back during
// a build went unseen and the build was saved; behind, an app after its rebuilt
// library was not saved, on any run. Disk and clock are simulated.

import * as fs from 'node:fs'
import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeEach, expect, it, spyOn } from 'bun:test'
import { GitFilesCache } from '../src/cache/git-inputs.js'
import {
  measureFsClockLag,
  momentNow,
  runClockDir,
  setFsClockLag,
  writtenSince,
} from '../src/memo/fs-clock.js'
import type { Logger } from '../src/report/index.js'
import { run } from './helpers/orchestrator.js'
import { addProject, gitIn, gitInitCommit, makeWorkspace } from './helpers/workspace.js'
import { warnOnMove } from './helpers/warn-on-move.js'

warnOnMove()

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
// The offset is the process's: the next file of the shard dated its files 3 s early.
afterAll(() => measureFsClockLag(tmpdir()))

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

// The whole workspace on such a disk: what git wrote before a key read as written
// after it, so a build behind a step that runs git was never saved.
it.each([3000, -3000])(
  'git before a key is told from git after it on a disk %d ms off',
  async (skew) => {
    for (const s of spies.splice(0)) s.mockRestore()
    await addProject(root, 'app', { files: { src: '1\n' } })
    await gitInitCommit(root)
    const git = new GitFilesCache()
    await git.noteGitMarks(root)
    const lstat = fs.lstatSync
    spies.push(
      spyOn(fs, 'lstatSync').mockImplementation(((p: fs.PathLike, o?: fs.StatOptions) => {
        const st = lstat(p, o as never) as fs.Stats | undefined
        return st && Object.assign(st, { ctimeMs: st.ctimeMs + skew })
      }) as typeof fs.lstatSync),
      spyOn(fs, 'fstatSync').mockImplementation(((fd: number) => {
        const st = real.fstat(fd)
        return Object.assign(st, { mtimeMs: st.mtimeMs + skew })
      }) as typeof fs.fstatSync),
    )
    const own = path.join(root, '.vx')
    measureFsClockLag(own)
    runClockDir(own, root)
    const from = Date.now()
    await Bun.sleep(50)
    gitIn(root)('reset', '-q', '--hard')
    await Bun.sleep(10)
    const keyed = momentNow()
    expect(git.switchedSince(from, root)).toBe(true)
    expect(git.switchedSinceKey(from, root, keyed)).toBe(false)
    expect(git.awayStill(keyed)).toBe(false)
    gitIn(root)('reset', '-q', '--hard')
    expect(git.switchedSinceKey(from, root, keyed)).toBe(true)
    expect(git.awayStill(keyed)).toBe(true)
    setFsClockLag(0)
  },
)

// The stamps answer for the one disk they are of, and for a clock never set back.
it('a write is held to a moment by its own disk, else within a window', () => {
  runClockDir(cacheDir, root)
  const { dev } = fs.lstatSync(root)
  const at = momentNow()
  const own = (ctimeMs: number): boolean => writtenSince({ dev, ctimeMs }, at, 20)
  expect([own(at - 5), own(at + 1)]).toEqual([false, true])
  const other = (ctimeMs: number): boolean => writtenSince({ dev: -1, ctimeMs }, at, 20)
  expect([other(at - 5.5), other(at - 30.5)]).toEqual([true, false])
  const now = Date.now
  spies.push(spyOn(Date, 'now').mockImplementation(() => now() - 15))
  expect([own(at - 10), own(at - 40)]).toEqual([true, false])
})

it('a moment no stamp could be taken beside keeps the window', () => {
  runClockDir(cacheDir, root)
  spies.push(
    spyOn(fs, 'writeSync').mockImplementation(() => {
      throw new Error('ENOSPC')
    }),
  )
  const at = momentNow()
  expect(writtenSince({ dev: fs.lstatSync(root).dev, ctimeMs: at - 5.5 }, at, 20)).toBe(true)
})

// overlayfs, a container's disk, numbers a folder's device apart from its files':
// git's `refs` was held to the window, so a build behind a stash was not saved.
it("a folder counts as on the stamp's disk where its device is another", () => {
  const dir = path.join(root, '.vx')
  const { dev } = fs.lstatSync(dir)
  spies.push(
    spyOn(fs, 'fstatSync').mockImplementation(((fd: number) =>
      Object.assign(real.fstat(fd), { dev: -3 })) as typeof fs.fstatSync),
  )
  runClockDir(dir, root)
  const at = momentNow()
  const since = (of: number): boolean => writtenSince({ dev: of, ctimeMs: at - 5 }, at, 20)
  expect([since(-3), since(dev), since(-4)]).toEqual([false, false, true])
})
