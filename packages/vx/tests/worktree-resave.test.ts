// Two worktrees of one repository share the store and build the same commit at
// the same moment. Whoever saves a key second replaces its rows, and with them
// the file times the first checkout stamps its own outputs by: every dependant
// there read its dependency as changed and was not saved.

import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, it } from 'bun:test'
import { Cache } from '../src/cache/index.js'

let root = ''
afterEach(() => rmSync(root, { recursive: true, force: true }))

/** Save `files` from checkout `name`, dated `at`, under one shared key. */
async function save(cache: Cache, name: string, files: Record<string, string>, at: Date) {
  const proj = path.join(root, name)
  const outputFiles = Object.entries(files).map(([rel, bytes]) => {
    const abs = path.join(proj, rel)
    mkdirSync(path.dirname(abs), { recursive: true })
    writeFileSync(abs, bytes)
    utimesSync(abs, at, at)
    return abs
  })
  await cache.save({
    hash: 'shared-key',
    entry: { taskId: 'p#build', command: 'noop', durationMs: 1, stdout: '' },
    projectDir: proj,
    outputFiles,
  })
}

async function stampedAfter(ours: Record<string, string>, theirs: Record<string, string>) {
  root = mkdtempSync(path.join(tmpdir(), 'vx-worktree-resave-'))
  const dir = path.join(root, 'cache')
  const one = new Cache(dir, { read: true, write: true })
  const two = new Cache(dir, { read: true, write: true })
  try {
    await save(one, 'one', ours, new Date('2026-01-02T03:04:05.123Z'))
    await save(two, 'two', theirs, new Date('2026-01-02T03:04:06.456Z'))
    void one.memo.recordOutputStamps('shared-key', path.join(root, 'one'), root)
    await one.memo.settleResaved('shared-key', path.join(root, 'one'), root)
    const rows = one.memo.stampedRowsOf('shared-key') ?? []
    return rows.map((r) => [r.path, r.ino !== undefined])
  } finally {
    one.close()
    two.close()
  }
}

// Kept apart in the store by size: inside the index, and as a file or tree.
const big = 'x'.repeat(200_000)

it.each([
  ['small', { 'dist/a.txt': 'one', 'dist/b.txt': 'two' }],
  ['large', { 'dist/a.txt': big, 'dist/b.txt': 'two' }],
])('stamps a %s output another worktree re-saved with the same bytes', async (_, files) => {
  expect(await stampedAfter(files, files)).toEqual([
    ['dist/a.txt', true],
    ['dist/b.txt', true],
  ])
})

it.each([
  ['small', 'one', 'eno'],
  ['large', big, `${big.slice(1)}y`],
])('trusts no %s output another worktree saved as other bytes', async (_, mine, other) => {
  const got = await stampedAfter({ 'dist/a.txt': mine }, { 'dist/a.txt': other })
  expect(got).toEqual([['dist/a.txt', false]])
})
