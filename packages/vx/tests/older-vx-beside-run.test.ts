// An older vx in another worktree drops the shared store's tables and makes
// its own while a run goes on. The run may lose saves; it failed its tasks
// and crashed at its end on the column the older one does not have.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { Cache, indexDb } from '../src/cache/index.js'
import { TAR_STORE } from './helpers/tar-store.js'

const ctx = { taskId: 'p#build', command: 'tsc' }
const HASH = 'aaaaaaaaaaaaaaaa'
let root: string
let cache: Cache

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'vx-older-beside-'))
  cache = new Cache(
    path.join(root, 'cache'),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    TAR_STORE,
  )
  cache.runId = 'run'
  cache.sweepsFor(root, Date.now())
  const out = path.join(root, 'p/dist/o')
  await mkdir(path.dirname(out), { recursive: true })
  // Past what the index holds itself: the artifact is a file.
  await writeFile(out, crypto.getRandomValues(new Uint8Array(48 * 1024)))
  await cache.save({
    hash: HASH,
    projectDir: path.join(root, 'p'),
    outputFiles: [out],
    entry: { ...ctx, durationMs: 1, stdout: '' },
  })
  expect(cache.isUnswept(HASH)).toBe(true)
  const db = indexDb(cache)
  const { sql } = db.query("SELECT sql FROM sqlite_master WHERE name = 'entries'").get() as {
    sql: string
  }
  const older = sql.replace(/,(\s*--[^\n]*)*\s*unswept\s+TEXT/, '')
  expect(older).not.toBe(sql)
  db.exec('DROP TABLE entries')
  db.exec(older)
})
afterEach(async () => {
  cache.close()
  await rm(root, { recursive: true, force: true })
})

it('a run ends beside it', () => {
  cache.swept()
  expect(cache.unsweptOf(root, [HASH]).size).toBe(0)
})

it('an artifact the older vx left without a row is a miss', async () => {
  expect(await cache.get(HASH, ctx)).toBeNull()
})

it('many keys asked at once are misses', async () => {
  expect((await cache.getMany([HASH, 'bbbbbbbbbbbbbbbb'], () => ctx)).size).toBe(0)
})

it('a key it only asks about is not there', async () => {
  expect(await cache.has(HASH)).toBeNull()
})
