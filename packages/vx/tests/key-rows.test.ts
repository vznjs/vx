// A long list of input files is kept once in the index, whatever number of
// tasks key on it, and goes with the last entry that names it.

import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { Cache } from '../src/cache/cache.js'
import { indexDb } from '../src/cache/index.js'
import { joinKeyRows, splitKeyRows } from '../src/index-db/key-rows.js'

interface Component {
  kind: string
  name: string
  hash: string
}

const files = (n: number, edit = ''): Component[] =>
  Array.from({ length: n }, (_, i) => ({
    kind: 'file',
    name: `packages/a/src/component-${i}.ts`,
    hash: Bun.hash(`${i}${i === 0 ? edit : ''}`).toString(16),
  }))

const key = (task: string, n: number, edit = ''): Component[] => [
  { kind: 'config', name: 'config', hash: `cfg-${task}` },
  ...files(n, edit),
  { kind: 'upstream', name: 'b#build', hash: 'up' },
]

describe('splitKeyRows and joinKeyRows', () => {
  for (const n of [0, 1, 63, 64, 500])
    it(`read ${n} files back in (kind, name) order`, () => {
      const components = [
        ...key('t', n),
        { kind: 'file', name: 'packages/a/src/component-0.ts', hash: 'repeat' },
      ]
      const { components: own, files: hash, list } = splitKeyRows(components)
      expect(hash === null).toBe(n < 64)
      const first = new Map<string, Component>()
      for (const c of components) {
        const id = `${c.kind}\0${c.name}`
        if (!first.has(id)) first.set(id, c)
      }
      const sorted = [...first.keys()].sort().map((id) => {
        const c = first.get(id)!
        return [c.kind, c.name, c.hash]
      })
      expect(joinKeyRows(own, list === null ? null : Bun.zstdCompressSync(list))).toEqual(
        sorted as never,
      )
    })

  it('reads a key of files alone', () => {
    const { components, list } = splitKeyRows(files(100))
    expect(components).toBe('[]')
    expect(joinKeyRows(components, Bun.zstdCompressSync(list!))).toHaveLength(100)
  })
})

describe('the index keeps a long file list once', () => {
  let root: string
  let cache: Cache

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'vx-key-rows-'))
    cache = new Cache(path.join(root, 'cache'))
  })
  afterEach(async () => {
    cache.close()
    await rm(root, { recursive: true, force: true })
  })

  const save = async (hash: string, components: Component[]) => {
    const projectDir = path.join(root, 'a')
    await mkdir(projectDir, { recursive: true })
    await cache.save({
      hash,
      projectDir,
      outputFiles: [],
      inputComponents: components.map((c) => ({ entryHash: hash, ...c })),
      entry: { taskId: `a#${hash}`, command: 'true', durationMs: 1, stdout: '' },
    })
  }
  const lists = () =>
    (indexDb(cache).query('SELECT count(*) AS n FROM file_lists').get() as { n: number }).n

  it('for every task over the same files, and anew after an edit', async () => {
    for (let t = 0; t < 10; t++) await save(`before-${t}`, key(`${t}`, 500))
    expect(lists()).toBe(1)
    for (let t = 0; t < 10; t++) await save(`after-${t}`, key(`${t}`, 500, 'edited'))
    expect(lists()).toBe(2)
    const { bytes } = indexDb(cache)
      .query('SELECT max(length(components)) AS bytes FROM entry_inputs')
      .get() as { bytes: number }
    expect(bytes).toBeLessThan(200)
  })

  it('until the last entry over it is cleaned, and --max-size counts it', async () => {
    const at = indexDb(cache).prepare('UPDATE entries SET accessed_at = ? WHERE hash = ?')
    const old = Date.now() - 86_400_000
    for (const [i, hash] of ['old-0', 'old-1', 'new'].entries()) {
      await save(hash, key(hash, 500, hash === 'new' ? 'edited' : ''))
      at.run(old + i * 1000, hash)
    }
    const { bytes } = indexDb(cache)
      .query('SELECT sum(length(files)) AS bytes FROM file_lists')
      .get() as { bytes: number }
    const { sizes } = indexDb(cache)
      .query('SELECT sum(size_bytes) AS sizes FROM entries')
      .get() as {
      sizes: number
    }
    expect((await cache.prune({ maxBytes: bytes + sizes })).evicted).toBe(0)
    // Dropping old-0 leaves both lists; old-1 takes the first with it.
    expect((await cache.prune({ maxBytes: bytes + sizes - 1 })).evicted).toBe(1)
    expect(lists()).toBe(2)
    expect((await cache.prune({ maxBytes: bytes / 2 + sizes })).evicted).toBeGreaterThan(0)
    expect(lists()).toBe(1)
    expect(indexDb(cache).query('SELECT hash FROM entries').all() as { hash: string }[]).toEqual([
      { hash: 'new' },
    ])
  })
})
