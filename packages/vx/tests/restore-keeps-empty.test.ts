// A restore keeps a file that already holds the entry's bytes, so it keeps
// its inode and ctime, but an empty one was rewritten every time. On a file
// system that keeps whole seconds the fresh write was too young to stamp, so
// the next hit was not current, restored again, and so on every run (ext2).

import { lstatSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { afterEach, expect, it } from 'bun:test'
import { Cache } from '../src/cache/index.js'
import { forgetPlaceholder, notePlaceholder } from '../src/util/index.js'

const made: string[] = []
afterEach(async () => {
  for (const d of made.splice(0)) await rm(d, { recursive: true, force: true })
})

for (const [kind, big] of [
  ['an inline entry', 0],
  ['a stored archive', 256 * 1024],
] as const) {
  it(`a restore of ${kind} keeps an empty output that stands, never a placeholder`, async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'vx-keep-empty-'))
    made.push(root)
    const cache = new Cache(path.join(root, 'cache'))
    try {
      const proj = path.join(root, 'p')
      mkdirSync(path.join(proj, 'src'), { recursive: true })
      const empty = path.join(proj, 'src', 'gen.txt')
      const other = path.join(proj, 'src', 'b.bin')
      writeFileSync(empty, '')
      writeFileSync(other, big > 0 ? randomBytes(big) : 'b')
      await cache.save({
        hash: 'h',
        projectDir: proj,
        outputFiles: [empty, other],
        entry: { taskId: 'p#gen', command: 'x', durationMs: 1, stdout: '' },
      })
      // Not current (the other output went), so the hit restores.
      await rm(other)
      const before = lstatSync(empty).ino
      await cache.restoreOutputs('h', proj)
      expect(lstatSync(other).isFile()).toBe(true)
      expect(lstatSync(empty).ino).toBe(before)
      // A write grant's placeholder kept in place would read as vx's own
      // empty file and be swept after a remote task: it is written anew.
      await rm(other)
      notePlaceholder(empty, lstatSync(empty).mtimeMs)
      try {
        await cache.restoreOutputs('h', proj)
        expect(lstatSync(empty).ino).not.toBe(before)
      } finally {
        forgetPlaceholder(empty)
      }
    } finally {
      cache.close()
    }
  })
}
