// A power cut keeps a file's size and dates and can lose its bytes (ext4), so
// the first open after another boot trusts neither the stamps of the last
// minute nor a stored file with a range never written.

import { Database } from 'bun:sqlite'
import { existsSync, readFileSync, truncateSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { Cache } from '../src/cache/index.js'

let root: string
let dir: string
let store: string

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'vx-last-boot-'))
  dir = path.join(root, 'cache')
  store = path.join(root, 'home', 'vx', 'stores', 'id')
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const open = (): Cache => new Cache(dir, undefined, undefined, undefined, 'open', store)

async function save(cache: Cache, hash: string): Promise<string> {
  const project = path.join(root, hash)
  const out = path.join(project, 'dist', 'out')
  await mkdir(path.dirname(out), { recursive: true })
  await writeFile(out, crypto.getRandomValues(new Uint8Array(60_000)))
  await cache.save({
    hash,
    projectDir: project,
    outputFiles: [out],
    entry: { taskId: 'a#build', command: 'build', durationMs: 1, stdout: '' },
  })
  await Bun.sleep(20)
  void cache.memo.recordOutputStamps(hash, project, root)
  return path.join(store, `${hash}.tree`, 'dist', 'out')
}

/** Records that the last open was on another boot. */
function otherBoot(): void {
  for (const [file, table] of [
    [path.join(dir, 'cache.db'), 'schema_meta'],
    [path.join(store, 'store.db'), 'store_meta'],
  ] as const) {
    const db = new Database(file)
    db.exec(`UPDATE ${table} SET value = 'another' WHERE key = 'boot'`)
    db.close()
  }
}

const stamps = (): string[] => {
  const db = new Database(path.join(dir, 'cache.db'))
  const rows = db.query('SELECT DISTINCT entry_hash AS h FROM output_stamps').all()
  db.close()
  return (rows as Array<{ h: string }>).map((r) => r.h).toSorted()
}

const [A, B] = ['a'.repeat(16), 'b'.repeat(16)]

describe.skipIf(process.platform !== 'linux')('the first open after another boot', () => {
  it('drops the stamps of the last minute and keeps the older ones', async () => {
    const first = open()
    await save(first, A)
    await save(first, B)
    first.close()
    const db = new Database(path.join(dir, 'cache.db'))
    db.exec(`UPDATE output_stamps SET ctime_ms = ctime_ms - 120000 WHERE entry_hash = '${A}'`)
    db.close()

    open().close()
    expect(stamps()).toEqual([A, B])
    otherBoot()
    open().close()
    expect(stamps()).toEqual([A])
  })

  it('drops an entry whose stored file was never written, and keeps a whole one', async () => {
    const first = open()
    const whole = await save(first, A)
    const cut = await save(first, B)
    first.close()
    const bytes = readFileSync(whole)
    // Its full length, and a hole where its bytes were to land.
    writeFileSync(cut, '')
    truncateSync(cut, 60_000)

    otherBoot()
    const cache = open()
    expect(await cache.get(B)).toBeNull()
    expect(existsSync(cut)).toBe(false)
    expect(await cache.get(A)).not.toBeNull()
    expect(readFileSync(whole)).toEqual(bytes)
    cache.close()
  })
})
