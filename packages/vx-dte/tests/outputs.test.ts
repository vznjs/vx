import * as fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, expect, it, mock } from 'bun:test'
import { lastOf } from '../src/worker.js'

const read: string[] = []
const realReaddir = fs.readdir
/** A folder the disk fails to list, once asked for. */
let failing: string | undefined
await mock.module('node:fs/promises', () => ({
  ...fs,
  readdir: (dir: string, opts: never) => {
    read.push(dir)
    if (dir === failing)
      return Promise.reject(Object.assign(new Error('EIO: i/o error, scandir'), { code: 'EIO' }))
    return realReaddir(dir, opts)
  },
}))
const {
  firstBehind,
  foldersChanged,
  foldersOf,
  putFoldersBack,
  leftUnder,
  outputFiles,
  pruneDirs,
  removeLeft,
  trackedPastLinks,
} = await import('../src/outputs.js')

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vx-dte-outputs-'))
afterAll(() => fs.rm(root, { recursive: true, force: true }))

it('finds a task’s outputs reading only the trees its globs reach', async () => {
  for (let i = 0; i < 50; i++) {
    await fs.mkdir(path.join(root, `p/out/d${i}`), { recursive: true })
    await fs.writeFile(path.join(root, `p/out/d${i}/v`), '')
  }
  await fs.mkdir(path.join(root, 'p/src'), { recursive: true })
  await fs.writeFile(path.join(root, 'p/src/n'), '')
  await fs.writeFile(path.join(root, 'p/src/a.js'), '')
  read.length = 0
  expect(
    await outputFiles(root, 'p', {
      files: ['out/d7/**', 'src/n', '!src/*.map'],
      workspaceFiles: [],
    }),
  ).toEqual(['p/out/d7/v', 'p/src/n'])
  // Walking the project read every one of 50 dirs, per task: 450 ms a task
  // on a worker in a project of 9000 (2026-10-25).
  expect(read.map((d) => path.relative(root, d)).toSorted()).toEqual(['p/out/d7', 'p/src/n'])
  // A root-anchored glob still reaches the whole project.
  expect(await outputFiles(root, 'p', { files: ['**/*.js'], workspaceFiles: [] })).toEqual([
    'p/src/a.js',
  ])
})

it('names no file under a path that is a file', async () => {
  await fs.mkdir(path.join(root, 'q'), { recursive: true })
  await fs.writeFile(path.join(root, 'q/dist'), '')
  await fs.writeFile(path.join(root, 'q/bin'), '')
  expect(
    await outputFiles(root, 'q', { files: ['dist/index.js', 'bin'], workspaceFiles: [] }),
  ).toEqual(['q/bin'])
})

it('sorts the files under outputs into stale and an upstream’s in time linear in them', () => {
  const under = Array.from({ length: 40_000 }, (_, i) => `web/.next/chunks/${i}.js`)
  under.push('web/.next/BUILD_ID', 'web/.next/kept.txt', 'web/.next/sub/x.js', 'web/.next/lib/a.js')
  const start = process.cpuUsage()
  const { cleared, held, committed } = leftUnder(
    under,
    new Set(['web/.next/kept.txt', 'web/.next/sub/x.js']),
    ['web/.next/sub'],
    [(f) => f.startsWith('web/.next/lib/')],
    [],
  )
  const { user, system } = process.cpuUsage(start)
  expect([held, committed]).toEqual([['web/.next/lib/a.js'], ['web/.next/kept.txt']])
  expect(cleared).toHaveLength(40_001)
  expect(cleared.at(-1)).toBe('web/.next/BUILD_ID')
  expect((user + system) / 1000).toBeLessThan(500)
})

// Core measured `dist -> ../victim` under `dist/**` deleting a file outside
// the project, and `dist -> .git` the repository (inputs.ts `containedIn`):
// a worker clears what this names before the task runs.
it('names no file through a link out of the project, or into .git', async () => {
  await fs.mkdir(path.join(root, 'victim'), { recursive: true })
  await fs.writeFile(path.join(root, 'victim/precious.txt'), '')
  await fs.mkdir(path.join(root, 'l/.git'), { recursive: true })
  await fs.writeFile(path.join(root, 'l/.git/HEAD'), '')
  await fs.mkdir(path.join(root, 'l/real'), { recursive: true })
  await fs.writeFile(path.join(root, 'l/real/a.js'), '')
  await fs.symlink('../victim', path.join(root, 'l/dist'))
  await fs.symlink('.git', path.join(root, 'l/meta'))
  await fs.symlink('real', path.join(root, 'l/build'))
  // Out of the workspace, for its own outputs.
  const away = await fs.mkdtemp(path.join(os.tmpdir(), 'vx-dte-away-'))
  await fs.writeFile(path.join(away, 'precious.txt'), '')
  await fs.symlink(away, path.join(root, 'away'))
  try {
    expect(
      await outputFiles(root, 'l', {
        files: ['dist/**', 'meta/**', 'build/**'],
        workspaceFiles: ['away/**'],
      }),
    ).toEqual(['l/build/a.js'])
  } finally {
    await fs.rm(away, { recursive: true, force: true })
  }
})

// Through `dist -> build`, the walk names `dist/logo.txt` and git lists
// `build/logo.txt`: the committed file was cleared as an earlier task's,
// on the worker and here, and the run deleted it from the checkout.
it('keeps a committed file reached through a linked output directory', async () => {
  await fs.mkdir(path.join(root, 'k/build'), { recursive: true })
  await fs.writeFile(path.join(root, 'k/build/logo.txt'), 'v1\n')
  await fs.writeFile(path.join(root, 'k/build/a.js'), '')
  await fs.symlink('build', path.join(root, 'k/dist'))
  await fs.mkdir(path.join(root, 'out'), { recursive: true })
  await fs.writeFile(path.join(root, 'out/x'), '')
  await fs.symlink('../out', path.join(root, 'k/build/away'))
  const under = await outputFiles(root, 'k', { files: ['dist/**'], workspaceFiles: [] })
  expect(under).toEqual(['k/dist/a.js', 'k/dist/away', 'k/dist/logo.txt'])
  const tracked = trackedPastLinks(root, new Set(['k/build/logo.txt', 'out/x', 'k/build/away']))
  const { cleared, committed } = leftUnder(under, tracked, [], [], [])
  expect(committed).toEqual(['k/dist/away', 'k/dist/logo.txt'])
  expect(cleared).toEqual(['k/dist/a.js'])
})

// A leftover in a folder made read-only (`chmod -R a-w dist`) failed a
// non-root worker's clear, where core's clean opens the folder for it
// (2026-12-19). Root skips the mode check, so it holds only off root.
it('removes a leftover from a read-only folder of this user’s and gives the mode back', async () => {
  const dir = path.join(root, 'ro/dist/v0')
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, 'old.txt'), 'old')
  await fs.chmod(dir, 0o555)
  await fs.chmod(path.dirname(dir), 0o555)
  try {
    await removeLeft(path.join(dir, 'old.txt'))
    expect([await fs.readdir(dir), (await fs.stat(dir)).mode & 0o777]).toEqual([[], 0o555])
    const outputs = { files: ['dist/**'], workspaceFiles: [] }
    await pruneDirs(root, 'ro', outputs, [], ['ro/dist/v0/old.txt'], [], () => false)
    const dist = path.dirname(dir)
    expect([await fs.readdir(dist), (await fs.stat(dist)).mode & 0o777]).toEqual([[], 0o555])
  } finally {
    await fs.chmod(path.dirname(dir), 0o755)
    await fs.chmod(dir, 0o755).catch(() => {})
  }
})

// Given back read-only before the task's command, `mkdir dist/v1` failed
// there, where core's clean before a run leaves the folder open.
it('leaves a read-only folder open after the clear before a run', async () => {
  const dir = path.join(root, 'ro2/dist')
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, 'old.txt'), 'old')
  await fs.chmod(dir, 0o555)
  try {
    await removeLeft(path.join(dir, 'old.txt'), true)
    expect([await fs.readdir(dir), (await fs.stat(dir)).mode & 0o777]).toEqual([[], 0o755])
  } finally {
    await fs.chmod(dir, 0o755)
  }
})

// `.output/server/node_modules` (Nuxt, Nitro) is the build's: left by a failed
// attempt or an older build, its files were saved as this one's.
it('names the files of a node_modules under an output’s own folder, never the project’s', async () => {
  for (const f of ['n/.output/server/node_modules/x/old.js', 'n/node_modules/dep/i.js', 'n/a.js']) {
    await fs.mkdir(path.dirname(path.join(root, f)), { recursive: true })
    await fs.writeFile(path.join(root, f), '')
  }
  const of = (glob: string) => outputFiles(root, 'n', { files: [glob], workspaceFiles: [] })
  expect(await of('.output/**')).toEqual(['n/.output/server/node_modules/x/old.js'])
  expect(await of('**/*.js')).toEqual(['n/a.js'])
})

// An entry keeps empty folders: an old build's came back with every hit. The
// folder itself goes only for an output that names it, as core's clean does.
it('prunes what a clear emptied, as core prunes it', async () => {
  const at = path.join(root, 'w')
  for (const d of ['build-web/old', 'src/empty'])
    await fs.mkdir(path.join(at, d), { recursive: true })
  const outputs = { files: ['build-*/**'], workspaceFiles: [] }
  const empty: string[] = []
  await outputFiles(root, 'w', outputs, empty)
  await pruneDirs(root, 'w', outputs, [], [], empty, () => false)
  expect((await fs.readdir(at, { recursive: true })).sort()).toEqual([
    'build-web',
    'src',
    'src/empty',
  ])
  const whole = { files: ['src'], workspaceFiles: [] }
  await pruneDirs(root, 'w', whole, [], [], ['w/src/empty'], () => false)
  expect(await fs.readdir(at)).toEqual(['build-web'])
})

// A root codegen's `packages/app/gen/**`: every package is nested in the root project, so none was cleared, and a
// failed attempt's files, or an earlier commit's in a kept checkout, were saved with the build.
it('clears what workspaceFiles names in a package under the root', async () => {
  for (const f of ['r/gen/old/one.ts', 'r/src/a.ts']) {
    await fs.mkdir(path.dirname(path.join(root, f)), { recursive: true })
    await fs.writeFile(path.join(root, f), '')
  }
  const outputs = { files: ['r/src/**'], workspaceFiles: ['r/gen/**'] }
  const under = await outputFiles(root, '', outputs)
  const { cleared } = leftUnder(under, new Set<string>(), ['r'], [], outputs.workspaceFiles)
  // `files` never crosses into another project.
  expect(cleared).toEqual(['r/gen/old/one.ts'])
  for (const f of cleared) await removeLeft(path.join(root, f))
  await pruneDirs(root, '', outputs, ['r'], cleared, [], () => false)
  expect(await fs.readdir(path.join(root, 'r/gen'))).toEqual([])
})

// Read as nothing there, an earlier build's files stayed and were saved with the new ones.
it('fails on a folder the disk fails to list', async () => {
  await fs.mkdir(path.join(root, 'io/dist/sub'), { recursive: true })
  failing = path.join(root, 'io/dist/sub')
  await expect(outputFiles(root, 'io', { files: ['dist/**'], workspaceFiles: [] })).rejects.toThrow(
    'EIO',
  )
  failing = undefined
})

it('sends the last lines of a stopped task that fit, from a line’s start', () => {
  const line = (text: string) => ({ text, err: false })
  const log = [line('one\n'), line('two\n'), line('three\n')]
  expect(lastOf(log, 1_000)).toEqual(log)
  const last = lastOf(log, 80)
  expect(last[0]!.text).toContain('left out')
  expect(last.at(-1)).toEqual(line('three\n'))
  // One chunk longer than all that fits.
  const [, tail] = lastOf([line(`${'x'.repeat(1_000)}\nend\n`)], 80)
  expect(tail).toEqual(line('end\n'))
})

it('finds a file behind a link by each name links lead to it, and in no loop or whole disk', async () => {
  const ws = path.join(root, 'links')
  await fs.mkdir(path.join(ws, 'shared/node_modules'), { recursive: true })
  await fs.mkdir(path.join(ws, 'more'))
  await fs.writeFile(path.join(ws, 'more/x.txt'), '')
  await fs.writeFile(path.join(ws, 'shared/node_modules/y.txt'), '')
  await fs.symlink('../more', path.join(ws, 'shared/a'))
  await fs.symlink('../more', path.join(ws, 'shared/b'))
  await fs.symlink('../shared', path.join(ws, 'shared/loop'))
  await fs.symlink('shared', path.join(ws, 'l'))
  const outside = path.join(root, 'outside')
  await fs.mkdir(outside)
  await fs.writeFile(path.join(outside, 'x.txt'), '')
  await fs.symlink(outside, path.join(ws, 'out'))
  await fs.symlink('/', path.join(ws, 'away'))
  const behind = (f: string, file: RegExp) =>
    firstBehind(ws, path.join(ws, f), (rel) => file.test(rel))
  expect(await behind('l', /^b\/x\.txt$/)).toBe('b/x.txt')
  expect(await behind('l', /y\.txt$/)).toBeUndefined()
  expect(await behind('shared', /x\.txt$/)).toBeUndefined()
  expect(await behind('out', /x\.txt$/)).toBe('x.txt')
  read.length = 0
  expect(await behind('away', /^no such file$/)).toBeUndefined()
  expect(read.length).toBeLessThanOrEqual(100)
})

// Root reads a closed folder: there this holds without the fix.
it('gives a failed try’s folders back, below one it closed and never through its link', async () => {
  const ws = path.join(root, 'folders')
  for (const d of ['p/dist/shut/in', 'p/dist/gone/f', 'p/src/f', 'p/dist/ro/sub'])
    await fs.mkdir(path.join(ws, d), { recursive: true })
  for (const d of ['p/dist', 'p/dist/shut', 'p/dist/shut/in', 'p/dist/gone', 'p/dist/gone/f'])
    await fs.chmod(path.join(ws, d), 0o755)
  await fs.chmod(path.join(ws, 'p/dist/ro/sub'), 0o755)
  await fs.chmod(path.join(ws, 'p/dist/ro'), 0o555)
  await fs.chmod(path.join(ws, 'p/src/f'), 0o700)
  const was = await foldersOf(ws, [], ['p/dist/shut/in', 'p/dist/gone/f', 'p/dist/ro/sub'], (f) =>
    f.startsWith('p/dist/'),
  )
  expect([...was.keys()].toSorted()).toEqual([
    'p/dist',
    'p/dist/gone',
    'p/dist/gone/f',
    'p/dist/ro',
    'p/dist/ro/sub',
    'p/dist/shut',
    'p/dist/shut/in',
  ])
  await fs.chmod(path.join(ws, 'p/dist/shut'), 0)
  await fs.chmod(path.join(ws, 'p/dist/ro'), 0o755)
  await fs.rm(path.join(ws, 'p/dist/ro'), { recursive: true })
  await fs.rm(path.join(ws, 'p/dist/gone'), { recursive: true })
  await fs.symlink('../src', path.join(ws, 'p/dist/gone'))
  expect(await foldersChanged(ws, was)).toContainEqual(['p/dist/shut', 0])
  await putFoldersBack(ws, was)
  const mode = async (f: string) => (await fs.lstat(path.join(ws, f))).mode & 0o777
  expect([await mode('p/dist/shut'), await mode('p/src/f')]).toEqual([0o755, 0o700])
  await fs.rm(path.join(ws, 'p/dist/gone'))
  await putFoldersBack(ws, was)
  expect(await foldersChanged(ws, was)).toEqual([])
  await fs.chmod(path.join(ws, 'p/dist/ro'), 0o755)
})
