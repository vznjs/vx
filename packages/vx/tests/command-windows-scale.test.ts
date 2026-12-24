// A save asks `reachedSince` of each task under it, and a project's every
// command opens a window there: one that scanned the project's every window
// made a 10,000-task chain in one project cubic (1,002 s cold, 2,000 tasks
// 10.6 s, 8 of them in this check).

import { mkdir, rm, symlink } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { workspaceReadsAt } from '../src/cache/index.js'
import { GitFilesCache, populateGitFilesCache } from '../src/cache/git-inputs.js'
import { makeWatchIgnore } from '../src/cli/watch-filter.js'
import { commandWindows } from '../src/orchestrator/command-windows.js'
import { gitIn, gitInitCommit, makeWorkspace } from './helpers/workspace.js'
import { cpuClock } from './helpers/cpu-clock.js'

it('answers in constant time however many windows a directory held', () => {
  const w = commandWindows()
  const n = 40_000
  for (let i = 0; i < n; i++) w.open(`t${i}`, '/ws/p', 'project')()
  const after = Date.now() + 10
  const cpu = cpuClock()
  let reached = 0
  for (let i = 0; i < n; i++) if (w.reachedSince('/ws/p', after, after + 1)) reached++
  const ms = cpu()
  expect(reached).toBe(0)
  // Scanning each window: 1.6e9 steps, seconds. Constant: a few ms.
  expect(ms).toBeLessThan(500)
})

it('a window open, or closed after `from`, in the directory or above it, reached it', () => {
  const w = commandWindows()
  const close = w.open('a', '/ws/p', 'project')
  const from = Date.now() - 1
  expect(w.reachedSince('/ws/p/sub', from, Date.now())).toBe(true)
  expect(w.reachedSince('/ws/q', from, Date.now())).toBe(false)
  close()
  expect(w.reachedSince('/ws/p', from, Date.now())).toBe(true)
  const later = Date.now() + 10
  expect(w.reachedSince('/ws/p', later, later + 1)).toBe(false)
  w.open('b', '/ws/q', 'workspace')
  expect(w.reachedSince('/ws/p', later, later + 1)).toBe(true)
})

// One build reading `tsconfig.base.json` made every write into `dist/<name>`
// at the root reach every package: 600 of them took 11.3 s, not 3.6 s.
it('a root output reaches the readers of root files only where they may read it', async () => {
  const root = await makeWorkspace({ prefix: 'vx-root-reads-' })
  try {
    await Bun.write(path.join(root, 'base.json'), '{}')
    await Bun.write(path.join(root, 'shared', 'x'), 'x')
    await mkdir(path.join(root, 'dist'))
    await symlink('dist', path.join(root, 'out'))
    gitInitCommit(root)
    const cache = new GitFilesCache()
    await populateGitFilesCache(root, [], cache, true)
    const at = (dir: string): string => path.join(root, dir)
    const reads = (...declared: string[]) => workspaceReadsAt(root, [declared], cache)

    const w = commandWindows()
    w.readRoots(reads('base.json', 'shared/**'))
    const from = Date.now() - 1
    const reached = (): boolean => w.reachedSince(at('packages/a'), from, Date.now(), true)
    w.open('a', at('packages/b'), 'none', [at('dist/b')])
    expect(reached()).toBe(false)
    w.open('a', at('packages/b'), 'none', [at('shared/gen')])
    expect(reached()).toBe(true)

    expect(reads('dist/b/**')(at('dist'))).toBe(true)
    expect(reads('dist/b/**')(at('dist/a'))).toBe(false)
    // Through a link, by either name, and wherever a pattern names no folder.
    expect(reads('out/b/**')(at('dist/b'))).toBe(true)
    expect(reads('dist/b/**')(at('out/b'))).toBe(true)
    expect(reads('**/x')(at('dist/b'))).toBe(true)
    expect(reads('base.json', '!dist/**')(at('dist/b'))).toBe(false)
    // A link among the files read leads anywhere.
    await symlink('../dist/b/x', at('shared/link'))
    gitIn(root)('add', '-A')
    const linked = new GitFilesCache()
    await populateGitFilesCache(root, [], linked, true)
    expect(workspaceReadsAt(root, [['shared/**']], linked)(at('dist/b'))).toBe(true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// "Not saved" blamed a check that merely ran in the folder.
it('names the task that declares the file before one that runs beside it', () => {
  const w = commandWindows()
  w.open('lib#check', '/ws/lib', 'project')
  w.open('g#gen', '/ws/g', 'none', ['/ws/lib/src/g.txt'])
  const now = Date.now()
  expect(w.writerDuring('app#build', '/ws/lib/src/g.txt', now, now)).toBe('g#gen')
  expect(w.writerDuring('app#build', '/ws/lib/src/other.txt', now, now)).toBe('lib#check')
})

// A branch switched back under `vx watch` with every package's output in
// `out/<package>` at the root: each restored file asked every command and
// every task's globs, 46 s for 2,000 packages.
it('a file asks only the commands and outputs of its own folders', () => {
  const n = 4_000
  const names = Array.from({ length: n }, (_, i) => `p${i}`)
  const w = commandWindows()
  for (const p of names) w.open(`${p}#build`, `/ws/packages/${p}`, 'project', [`/ws/out/${p}`])()
  const ignore = makeWatchIgnore(
    '/ws/.vx/cache',
    new Map([['/ws', names.map((p) => [`out/${p}/**`])]]),
  )
  const now = Date.now()
  const cpu = cpuClock()
  for (const p of names) {
    expect(w.writersDuring(`/ws/out/${p}/a`, 0, now + 10)).toEqual([`${p}#build`])
    expect(w.writerDuring('', `/ws/packages/${p}/a`, 0, now + 10)).toBe(`${p}#build`)
    expect(ignore('/ws', `out/${p}/a`)).toBe(true)
    expect(ignore('/ws', `out/${p}`, true)).toBe(true)
    expect(ignore('/ws', `other/${p}`)).toBe(false)
  }
  // Each of them asked: 16 million a question, seconds.
  expect(cpu()).toBeLessThan(2_000)
})
