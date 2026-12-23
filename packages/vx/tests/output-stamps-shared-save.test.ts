// A save stamps its outputs from the rows it just committed, not a read back
// of them. Another workspace sharing the store can re-save the same key in
// between (non-deterministic bytes): the stamps then judge the files
// against the rows the store holds now, never the ones it replaced.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, it } from 'bun:test'
import { Cache } from '../src/cache/index.js'

let root = ''
afterEach(() => rmSync(root, { recursive: true, force: true }))

async function save(cache: Cache, proj: string, bytes: string): Promise<void> {
  mkdirSync(path.join(proj, 'dist'), { recursive: true })
  writeFileSync(path.join(proj, 'dist', 'a.txt'), bytes)
  await cache.save({
    hash: 'shared-key',
    entry: { taskId: 'p#build', command: 'noop', durationMs: 1, stdout: '' },
    projectDir: proj,
    outputFiles: [path.join(proj, 'dist', 'a.txt')],
  })
}

it("stamps a save's outputs against the rows another process committed since", async () => {
  root = mkdtempSync(path.join(tmpdir(), 'vx-stamp-shared-'))
  const dir = path.join(root, 'cache')
  const one = new Cache(dir, { read: true, write: true })
  const two = new Cache(dir, { read: true, write: true })
  try {
    await save(one, path.join(root, 'one'), 'one\n')
    await save(two, path.join(root, 'two'), 'second\n')
    void one.memo.recordOutputStamps('shared-key', path.join(root, 'one'), root)
    expect(one.memo.stampedRowsOf('shared-key')?.map((r) => [r.path, r.size])).toEqual([
      ['dist/a.txt', 'second\n'.length],
    ])
  } finally {
    one.close()
    two.close()
  }
})

it('stamps a save its own rows when no other process committed', async () => {
  root = mkdtempSync(path.join(tmpdir(), 'vx-stamp-shared-'))
  const one = new Cache(path.join(root, 'cache'), { read: true, write: true })
  try {
    await save(one, path.join(root, 'one'), 'one\n')
    void one.memo.recordOutputStamps('shared-key', path.join(root, 'one'), root)
    const rows = one.memo.stampedRowsOf('shared-key') ?? []
    expect(rows.map((r) => [r.path, r.size, r.ino !== undefined])).toEqual([
      ['dist/a.txt', 'one\n'.length, true],
    ])
  } finally {
    one.close()
  }
})
