// A step has an entry per edit. Whether one of them names a page is asked for each page of each
// step that shares its folder, several times a build: reading every row of every entry made each
// build slower than the one before (after 100 edits twice v0.0.670's time).
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { Cache } from '../src/cache/index.js'
import type { TaskNode } from '../src/graph/index.js'
import type { ExecuteArgs } from '../src/orchestrator/execute-task.js'
import { entriesHold, foldersNamed } from '../src/orchestrator/hit-restore.js'

const ENTRIES = 50
let root = ''
let cache: Cache
let read: number

function entry(db: Database, hash: string, at: number, names: readonly string[]): void {
  db.query("INSERT INTO entries VALUES (?, 'app', 'js', '', 0, 0, 0, ?, 0, 0, 0, '', NULL)").run(
    hash,
    at,
  )
  for (const name of names) {
    db.query('INSERT INTO output_files VALUES (?, ?, 0, 0, 0)').run(hash, name)
    // As it lay in this checkout.
    db.query('INSERT INTO output_stamps VALUES (?, 0, ?, 1, 1, 1)').run(hash, name)
  }
}

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'vx-entries-asked-'))
  const dir = path.join(root, '.vx', 'cache')
  cache = new Cache(dir)
  const db = new Database(path.join(dir, 'cache.db'))
  for (let i = 0; i < ENTRIES; i++)
    entry(db, `h${i}`, i, ['dist/a.js', `dist/${i}.js`, 'dist/empty/'])
  db.close()
  read = 0
  const { memo } = cache
  const load = memo.loadOutputFilesBatch.bind(memo)
  memo.loadOutputFilesBatch = (hashes) => {
    read += hashes.length
    return load(hashes)
  }
})
afterEach(() => {
  cache.close()
  rmSync(root, { recursive: true })
})

const node = { id: 'app#js', projectDir: '' } as TaskNode
const args = (): ExecuteArgs =>
  ({
    node: { ...node, projectDir: path.join(root, 'app') },
    run: { cache, workspaceRoot: root },
  }) as unknown as ExecuteArgs
const at = (name: string): string => path.join(root, 'app', 'dist', name)

// A Mac asks every spelling of a name, so it reads them all.
it.skipIf(process.platform === 'darwin')(
  'a page no entry names, or the newest do, is told without reading them all',
  () => {
    const holds = entriesHold(args(), args().node, false)
    expect(holds(at('other.d.ts'))).toBe(false)
    expect([...foldersNamed(args())]).toEqual([at('empty')])
    expect(read).toBe(0)
    expect(holds(at('a.js'))).toBe(true)
    expect(read).toBeLessThan(ENTRIES / 5)
  },
)

it('a page only the oldest entry names is found, and one of an entry saved since', () => {
  expect(entriesHold(args(), args().node, false)(at('0.js'))).toBe(true)
  expect(entriesHold(args(), args().node, false)(at('new.js'))).toBe(false)
  const db = new Database(path.join(root, '.vx', 'cache', 'cache.db'))
  entry(db, 'n', ENTRIES, ['dist/new.js'])
  db.close()
  expect(entriesHold(args(), args().node, false)(at('new.js'))).toBe(true)
  expect(entriesHold(args(), args().node, false)(at('empty/x'))).toBe(true)
  // Under the same key too, by another vx.
  const other = new Database(path.join(root, '.vx', 'cache', 'cache.db'))
  for (const t of ['output_files', 'output_stamps'])
    other.query(`UPDATE ${t} SET path = 'dist/again.js' WHERE entry_hash = 'n'`).run()
  other.close()
  expect(entriesHold(args(), args().node, false)(at('again.js'))).toBe(true)
})
