// A cache index SQLite cannot read reached every verb as a raw
// `SQLiteError` and a stack — `vx run`, `vx why`, `vx last` and the doctor
// alike — and the user had to find the file themselves (item 1005). A reading
// verb now names the file, and a run starts a new one. The open reads the header and
// `schema_meta` alone, so a file corrupt deeper answered the first lookup
// that reached the bad page: every task of a run failed as an "internal
// error" and `vx cache clean` printed a stack (A-8). Every entry point that
// reads or writes the index now gives the open's refusal.
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
  realpathSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Database } from 'bun:sqlite'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { Cache } from '../src/cache/index.js'
import { addProject, makeWorkspace } from './helpers/workspace.js'

let dir: string
let db: string
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'vx-unreadable-'))
  db = path.join(dir, 'cache.db')
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const refusal = (reason: string) =>
  `the cache index ${db} is not a database SQLite can read (${reason}) — ` +
  'it holds nothing a run cannot rebuild, and the next `vx run` starts a new one'

const open = (inspect: boolean): string | null => {
  try {
    ;(inspect ? Cache.inspect(dir) : new Cache(dir)).close()
    return null
  } catch (err) {
    expect((err as Error).name).toBe('UserError')
    return (err as Error).message
  }
}

/** SQLite's own answer for the file, which is what reached the user raw. */
const raw = (): string => {
  try {
    const d = new Database(db)
    d.exec('PRAGMA journal_mode = WAL')
    d.query('SELECT name FROM sqlite_master').all()
    d.close()
    return 'readable'
  } catch (err) {
    return (err as { code: string }).code
  }
}

describe('an unreadable cache index is refused by name, not with a stack', () => {
  it('a file that is not a database: by a reading verb, and a run starts a new one', () => {
    writeFileSync(db, 'x'.repeat(8192))
    expect(raw()).toBe('SQLITE_NOTADB')
    expect(open(true)).toBe(refusal('file is not a database'))
    expect(open(false)).toBeNull()
    expect(open(true)).toBeNull()
  })

  it('a database whose schema page is garbage', () => {
    const d = new Database(db)
    d.exec('CREATE TABLE t(x); INSERT INTO t VALUES (1)')
    d.close()
    const bytes = readFileSync(db)
    bytes.fill(0xab, 100)
    writeFileSync(db, bytes)
    expect(raw()).toBe('SQLITE_CORRUPT')
    expect(open(true)).toBe(refusal('database disk image is malformed'))
    expect(open(false)).toBeNull()
    expect(open(true)).toBeNull()
  })

  it('CONTROL: a sound index opens both ways', () => {
    expect(open(false)).toBeNull()
    expect(open(true)).toBeNull()
  })

  // Held past the open's 5 s busy_timeout (a tool with it open, a stuck
  // process): `vx last` printed SQLiteError "database is locked" and a stack.
  it('an index another connection holds locked past the wait, for a run and for a reading verb', () => {
    new Cache(dir).close()
    const holder = new Database(db)
    holder.exec('PRAGMA journal_mode = DELETE')
    holder.exec('BEGIN EXCLUSIVE')
    try {
      const locked =
        `the cache index ${db} is locked: another process held it past 5s ` +
        `(database is locked) — re-run once it lets go`
      expect(open(false)).toBe(locked)
      expect(open(true)).toBe(locked)
    } finally {
      holder.exec('ROLLBACK')
      holder.close()
    }
  }, 30_000)
})

describe('an index corrupt past the pages the open reads', () => {
  /** Index entries, then garble the `entries` table's root page behind the handle's back. */
  async function corruptEntries(): Promise<void> {
    const proj = path.join(dir, 'proj')
    mkdirSync(path.join(proj, 'dist'), { recursive: true })
    writeFileSync(path.join(proj, 'dist', 'x'), 'x')
    const cache = new Cache(dir)
    for (let i = 0; i < 50; i++) {
      await cache.save({
        hash: `h${i}`,
        projectDir: proj,
        outputFiles: [path.join(proj, 'dist', 'x')],
        entry: {
          taskId: 'p#build',
          command: 'c'.repeat(500),
          durationMs: 1,
          stdout: 's'.repeat(2000),
        },
      })
    }
    cache.close()
    const d = new Database(db)
    // Into the main file, so no WAL copy of the page shadows the garbling.
    d.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    const { page_size } = d.query('PRAGMA page_size').get() as { page_size: number }
    const { rootpage } = d
      .query("SELECT rootpage FROM sqlite_master WHERE name = 'entries'")
      .get() as {
      rootpage: number
    }
    d.close()
    const fd = openSync(db, 'r+')
    writeSync(fd, Buffer.alloc(page_size, 0xab), 0, page_size, (rootpage - 1) * page_size)
    closeSync(fd)
  }

  /** What an operation answers: null, or the name and message of what it threw. */
  async function answer(op: () => unknown): Promise<[string, string] | null> {
    try {
      await op()
      return null
    } catch (err) {
      return [(err as Error).name, (err as Error).message]
    }
  }

  it('refuses every lookup, save and prune by name, after an open that passed', async () => {
    await corruptEntries()
    const cache = new Cache(dir)
    const proj = path.join(dir, 'proj')
    const expected: [string, string] = ['UserError', refusal('database disk image is malformed')]
    try {
      const ops: Array<[string, () => unknown]> = [
        ['get', () => cache.get('h7')],
        ['getIngested', () => cache.getIngested('h7')],
        ['getMany', () => cache.getMany(['h7', 'h8'])],
        ['has', () => cache.has('h7')],
        ['stats', () => cache.stats()],
        ['prune', () => cache.prune({ maxBytes: 1 })],
        [
          'save',
          () =>
            cache.save({
              hash: 'h7',
              projectDir: proj,
              outputFiles: [path.join(proj, 'dist', 'x')],
              entry: { taskId: 'p#build', command: 'c', durationMs: 1, stdout: '' },
            }),
        ],
      ]
      for (const [name, op] of ops) expect([name, await answer(op)]).toEqual([name, expected])
    } finally {
      cache.close()
    }
  })

  it('CONTROL: the same index, whole, answers each of them', async () => {
    const proj = path.join(dir, 'proj')
    mkdirSync(path.join(proj, 'dist'), { recursive: true })
    writeFileSync(path.join(proj, 'dist', 'x'), 'x')
    const cache = new Cache(dir)
    try {
      await cache.save({
        hash: 'h7',
        projectDir: proj,
        outputFiles: [path.join(proj, 'dist', 'x')],
        entry: { taskId: 'p#build', command: 'c', durationMs: 1, stdout: '' },
      })
      expect((await cache.get('h7'))?.hash).toBe('h7')
      expect(await answer(() => cache.stats())).toBeNull()
      expect(await answer(() => cache.prune({ maxBytes: 1 }))).toBeNull()
    } finally {
      cache.close()
    }
  })
})

describe('a shared store corrupt past the pages the open reads', () => {
  it('is refused by the store file, not the sound index beside it', async () => {
    // The refusal named `cache.db` for every corrupt page, so a user told to
    // remove it removed a sound index and the run failed the same way again.
    const store = path.join(dir, 'home', '.vx', 'id', 'cache')
    mkdirSync(path.join(dir, 'home'), { mode: 0o700 })
    const proj = path.join(dir, 'proj')
    mkdirSync(path.join(proj, 'dist'), { recursive: true })
    writeFileSync(path.join(proj, 'dist', 'x'), 'x')
    const open = (): Cache => new Cache(dir, undefined, undefined, undefined, 'open', store)
    const cache = open()
    for (let i = 0; i < 50; i++) {
      await cache.save({
        hash: `h${i}`,
        projectDir: proj,
        outputFiles: [path.join(proj, 'dist', 'x')],
        entry: { taskId: 'p#build', command: 'c'.repeat(500), durationMs: 1, stdout: 's' },
      })
    }
    expect(cache.storeDir).toBe(store)
    cache.close()
    const storeFile = path.join(store, 'store.db')
    const d = new Database(storeFile)
    d.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    const { page_size } = d.query('PRAGMA page_size').get() as { page_size: number }
    const { rootpage } = d
      .query("SELECT rootpage FROM sqlite_master WHERE name = 'entries'")
      .get() as { rootpage: number }
    d.close()
    const fd = openSync(storeFile, 'r+')
    writeSync(fd, Buffer.alloc(page_size, 0xab), 0, page_size, (rootpage - 1) * page_size)
    closeSync(fd)
    const again = open()
    try {
      const err = await Promise.resolve()
        .then(() => again.get('h7'))
        .then(
          () => null,
          (e: unknown) => e as Error,
        )
      expect(err?.message).toBe(
        `the cache index ${storeFile} is not a database SQLite can read (database disk image is malformed) — ` +
          'it holds nothing a run cannot rebuild, and the next `vx run` starts a new one',
      )
    } finally {
      again.close()
    }
  })
})

describe('a shared store corrupt in a page its open reads', () => {
  it('is refused by the store file, by a reading verb, and a run starts a new one', async () => {
    // The open's own read of the store's stamp was outside every guard: a raw
    // `SQLiteError` and a stack from each verb, in every workspace sharing
    // the store, naming no file to remove.
    const store = path.join(dir, 'home', '.vx', 'id', 'cache')
    mkdirSync(path.join(dir, 'home'), { mode: 0o700 })
    new Cache(dir, undefined, undefined, undefined, 'open', store).close()
    const storeFile = path.join(store, 'store.db')
    const d = new Database(storeFile)
    d.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    const { page_size } = d.query('PRAGMA page_size').get() as { page_size: number }
    const { rootpage } = d
      .query("SELECT rootpage FROM sqlite_master WHERE name = 'store_meta'")
      .get() as { rootpage: number }
    d.close()
    const fd = openSync(storeFile, 'r+')
    writeSync(fd, Buffer.alloc(page_size, 0xab), 0, page_size, (rootpage - 1) * page_size)
    closeSync(fd)
    for (const [mode, refused] of [
      ['inspect', true],
      ['open', false],
      ['inspect', false],
    ] as const) {
      let err: Error | null = null
      try {
        new Cache(dir, undefined, undefined, undefined, mode, store).close()
      } catch (e) {
        err = e as Error
      }
      expect([mode, err?.message]).toEqual([
        mode,
        !refused
          ? undefined
          : `the cache index ${storeFile} is not a database SQLite can read (database disk image is malformed) — ` +
            'it holds nothing a run cannot rebuild, and the next `vx run` starts a new one',
      ])
    }
  })
})

describe('a history page SQLite cannot read, read by a verb', () => {
  // `vx last` and `vx why` read the history through `indexDb` and printed a
  // raw `SQLiteError` and a stack for a garbled page past the open's.
  let root: string
  let pristine: Buffer
  const BIN = path.resolve(import.meta.dir, 'helpers', 'vx-locked.ts')
  const index = (): string => path.join(root, '.vx', 'cache', 'cache.db')
  const vx = (...args: string[]) => {
    const p = Bun.spawnSync({
      cmd: [process.execPath, BIN, ...args],
      cwd: root,
      env: { ...process.env, NO_COLOR: '1' },
    })
    return { code: p.exitCode, err: p.stderr.toString() }
  }
  beforeAll(async () => {
    // realpath: macOS's tmpdir is a /private link and vx prints the real path.
    root = realpathSync(await makeWorkspace({ prefix: 'vx-unreadable-history-' }))
    await addProject(
      root,
      'a',
      `export default { tasks: { build: { exec: { command: 'true' } } } }\n`,
    )
    expect(vx('run', 'a#build').code).toBe(0)
    const d = new Database(index())
    d.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    d.close()
    pristine = readFileSync(index())
  }, 30_000)
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  /** The index as the run left it, with `table`'s root page garbled. */
  const garble = (table: string): void => {
    writeFileSync(index(), pristine)
    const d = new Database(index())
    const { page_size } = d.query('PRAGMA page_size').get() as { page_size: number }
    const { rootpage } = d
      .query('SELECT rootpage FROM sqlite_master WHERE name = ?')
      .get(table) as { rootpage: number }
    d.close()
    const fd = openSync(index(), 'r+')
    writeSync(fd, Buffer.alloc(page_size, 0xab), 0, page_size, (rootpage - 1) * page_size)
    closeSync(fd)
  }

  const cases: Array<[table: string, verb: string[]]> = [
    ['runs', ['last']],
    ['runs', ['why', 'a#build']],
    ['runs_run', ['last']],
    ['runs_run', ['why', 'a#build']],
    ['run_ids', ['why', 'a#build']],
    ['invocations', ['last']],
  ]
  for (const [table, verb] of cases) {
    it(`vx ${verb.join(' ')} over a garbled ${table} refuses the file by name, in one line`, () => {
      garble(table)
      const r = vx(...verb)
      expect([r.code, r.err.trim().split('\n')]).toEqual([
        1,
        [
          `✗ vx ${verb[0]}  the cache index ${index()} is not a database SQLite can read (database disk image is malformed) — ` +
            'it holds nothing a run cannot rebuild, and the next `vx run` starts a new one',
        ],
      ])
      // The run that meets the page drops the file as it ends; the next records.
      expect(vx('run', 'a#build').code).toBe(0)
      expect(vx('run', 'a#build')).toEqual({ code: 0, err: '' })
      expect(vx('last').code).toBe(0)
    })
  }

  it('CONTROL: the index as the run left it answers both', () => {
    writeFileSync(index(), pristine)
    expect(vx('last').code).toBe(0)
    expect(vx('why', 'a#build').code).toBe(0)
  })
})
