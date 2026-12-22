// The index is an inventory the artifacts rebuild: whatever is wrong with the
// file or its disk, a run goes on or refuses in a line that names the way out,
// never with SQLite's words over a stack. And one file is never opened with WAL
// by two machines, which destroyed it within a few runs.

import { Database } from 'bun:sqlite'
import fs, { existsSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { Cache, holdStore } from '../src/cache/index.js'
import { vxCacheEntries } from '../src/cache/cache-dir.js'

const VIRTIOFS = 0x6a656a63
const linux = process.platform === 'linux'

let root: string
let dir: string
let store: string
const spies: { mockRestore(): void }[] = []

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'vx-index-open-'))
  dir = path.join(root, 'cache')
  store = path.join(root, 'home', 'vx', 'stores', 'id')
})
afterEach(async () => {
  for (const s of spies.splice(0)) s.mockRestore()
  await rm(root, { recursive: true, force: true })
})

const open = (mode: 'open' | 'inspect' = 'open'): Cache =>
  new Cache(dir, undefined, undefined, undefined, mode, store)

async function saveOne(cache: Cache): Promise<void> {
  const project = path.join(root, 'a')
  await mkdir(path.join(project, 'dist'), { recursive: true })
  // Past what the index holds inline: the artifact is a file beside it.
  await writeFile(path.join(project, 'dist', 'out'), crypto.getRandomValues(new Uint8Array(60_000)))
  await cache.save({
    hash: 'a'.repeat(16),
    projectDir: project,
    outputFiles: [path.join(project, 'dist', 'out')],
    entry: { taskId: 'a#build', command: 'build', durationMs: 1, stdout: '' },
  })
}

const damage = (file: string): void => {
  for (const side of ['-wal', '-shm']) fs.rmSync(file + side, { force: true })
  writeFileSync(file, crypto.getRandomValues(new Uint8Array(8000)))
}

describe('a damaged index', () => {
  it('is replaced by a writing open, with a line, and the run goes on', async () => {
    const first = open()
    await saveOne(first)
    first.close()
    for (const file of [path.join(dir, 'cache.db'), path.join(store, 'store.db')]) {
      damage(file)
      const cache = open()
      expect(cache.replaced).toHaveLength(1)
      expect(cache.replaced[0]).toStartWith(`the cache index ${file} was damaged (`)
      if (file.endsWith('store.db')) await saveOne(cache)
      cache.close()
      const next = open()
      expect(next.replaced).toEqual([])
      expect(await next.get('a'.repeat(16))).not.toBeNull()
      next.close()
    }
  })

  it('is refused by a reading verb, which leaves it as it was', () => {
    open().close()
    const file = path.join(dir, 'cache.db')
    damage(file)
    const before = Bun.hash(fs.readFileSync(file))
    expect(() => open('inspect')).toThrow(
      /cache\.db is not a database SQLite can read \(.*the next `vx run` starts a new one/,
    )
    expect(Bun.hash(fs.readFileSync(file))).toBe(before)
  })

  /** A page of the store's entries, past what an open reads, made unreadable. */
  function damageEntries(file: string): void {
    const db = new Database(file)
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    const { page_size } = db.query('PRAGMA page_size').get() as { page_size: number }
    const { rootpage } = db
      .query("SELECT rootpage FROM sqlite_master WHERE name = 'entries'")
      .get() as { rootpage: number }
    db.close()
    const fd = fs.openSync(file, 'r+')
    fs.writeSync(fd, Buffer.alloc(page_size, 0xab), 0, page_size, (rootpage - 1) * page_size)
    fs.closeSync(fd)
  }

  it('found by a later read goes with that run, so the next run starts a new one', () => {
    open().close()
    const file = path.join(store, 'store.db')
    damageEntries(file)
    const hurt = open()
    expect(() => hurt.stats()).toThrow('is not a database SQLite can read')
    hurt.close()
    expect(existsSync(file)).toBe(false)
    const next = open()
    expect(next.stats().entryCount).toBe(0)
    next.close()
  })

  it('stays where another run put a sound one at its name meanwhile', () => {
    open().close()
    const file = path.join(store, 'store.db')
    damageEntries(file)
    const hurt = open()
    expect(() => hurt.stats()).toThrow('is not a database SQLite can read')
    for (const side of ['', '-wal', '-shm']) fs.rmSync(file + side, { force: true })
    open().close()
    const { ino } = statSync(file)
    hurt.close()
    expect(statSync(file).ino).toBe(ino)
  })

  // The look a new boot asks for read the page outside the open's own refusal,
  // so every run after a power cut ended in SQLite's words.
  it.skipIf(!linux)('is replaced where the first open after another boot meets it', () => {
    open().close()
    const file = path.join(store, 'store.db')
    const db = new Database(file)
    db.exec("UPDATE store_meta SET value = 'another' WHERE key = 'boot'")
    db.close()
    damageEntries(file)
    const cache = open()
    expect(cache.replaced).toHaveLength(1)
    expect(cache.replaced[0]).toStartWith(`the cache index ${file} was damaged (`)
    expect(cache.stats().entryCount).toBe(0)
    cache.close()
  })
})

describe.skipIf(!linux)('an index another machine may have open', () => {
  beforeEach(() => {
    const statfs = fs.statfsSync
    spies.push(
      spyOn(fs, 'statfsSync').mockImplementation(((p: string) =>
        Object.assign(statfs(p), { type: VIRTIOFS })) as never),
    )
  })

  it('is a file of its own, without WAL', async () => {
    const cache = open()
    await saveOne(cache)
    expect([...readdirSync(dir), ...readdirSync(store)].filter((n) => n.includes('db'))).toEqual(
      expect.arrayContaining(['cache.shared.db', 'store.shared.db']),
    )
    expect([...readdirSync(dir), ...readdirSync(store)].join(' ')).not.toMatch(/-wal|-shm/)
    cache.close()
    // Bytes 18 and 19 of the header: 1 is a rollback journal, 2 is WAL.
    expect([
      ...fs.readFileSync(path.join(dir, 'cache.shared.db')).subarray(18, 20),
      ...fs.readFileSync(path.join(store, 'store.shared.db')).subarray(18, 20),
    ]).toEqual([1, 1, 1, 1])
    const next = open()
    expect(await next.get('a'.repeat(16))).not.toBeNull()
    next.close()
    expect(vxCacheEntries(dir)).toContain('cache.shared.db')
  })

  it('keeps a clean waiting while a run has the store open', async () => {
    const cache = open()
    let held = false
    const taking = holdStore(store, () => {}).then((release) => {
      held = true
      return release
    })
    await Bun.sleep(300)
    expect(held).toBe(false)
    cache.close()
    const release = await taking
    expect(() => open()).toThrow('database is locked')
    release()
    open().close()
  })

  // Its open took the lock file with the store a clean then deleted: a second
  // clean saw nobody, and deleted the store the run had made since.
  it('holds the store it made again, not the one a clean took from under its open', async () => {
    const fileControl = Database.prototype.fileControl
    let taken = false
    spies.push(
      spyOn(Database.prototype, 'fileControl').mockImplementation(function (
        this: Database,
        ...args: Parameters<Database['fileControl']>
      ) {
        if (!taken && args[0] === 'store') {
          taken = true
          fs.rmSync(store, { recursive: true })
        }
        return fileControl.apply(this, args)
      } as Database['fileControl']),
    )
    const cache = open()
    expect(taken).toBe(true)
    await expectWaits(cache)
  })
})

/** A clean of the store waits for `cache` to close. */
async function expectWaits(cache: Cache): Promise<void> {
  let held = false
  const taking = holdStore(store, () => {}).then((release) => {
    held = true
    return release
  })
  await Bun.sleep(300)
  expect(held).toBe(false)
  cache.close()
  ;(await taking)()
}

it.skipIf(!linux)(
  'a clean in a container waits for a run of the host in the same store',
  async () => {
    const cache = open()
    const statfs = fs.statfsSync
    spies.push(
      spyOn(fs, 'statfsSync').mockImplementation(((p: string) =>
        Object.assign(statfs(p), { type: VIRTIOFS })) as never),
    )
    await expectWaits(cache)
  },
)

// Closing any descriptor of a file drops every lock the process holds on it:
// the second open's look at the index took the first one's away.
it('a second open of an index keeps the first one locked against other processes', () => {
  const cache = open()
  open().close()
  const p = Bun.spawnSync([
    process.execPath,
    '-e',
    `const { Database } = require('bun:sqlite')
const db = new Database(process.argv[1])
db.exec('PRAGMA locking_mode = EXCLUSIVE')
try { db.exec('BEGIN EXCLUSIVE'); console.log('alone') } catch (e) { console.log(e.code) }`,
    path.join(dir, 'cache.db'),
  ])
  cache.close()
  expect(p.stdout.toString()).toBe('SQLITE_BUSY\n')
})

/** Runs `script` with an 8 MB disk of its own at `$DISK`; undefined where this user may not mount one. */
function onSmallDisk(script: string): string | undefined {
  const disk = path.join(root, 'disk')
  fs.mkdirSync(disk)
  const cache = path.join(import.meta.dir, '..', 'src', 'cache', 'index.ts')
  const p = Bun.spawnSync({
    cmd: [
      'unshare',
      '-rm',
      'sh',
      '-c',
      `mount -t tmpfs -o size=8m none "$DISK" || exit 77; exec "$BUN" -e "$SCRIPT"`,
    ],
    env: {
      ...process.env,
      DISK: disk,
      BUN: process.execPath,
      SCRIPT: `const { Cache } = await import(${JSON.stringify(cache)})
const fs = require('node:fs')
const dir = process.env.DISK + '/cache'
const fill = () => {
  const fd = fs.openSync(process.env.DISK + '/fill', 'a')
  for (const n of [1 << 20, 4096]) try { for (;;) fs.writeSync(fd, Buffer.alloc(n)) } catch {}
  fs.closeSync(fd)
}
const say = (f) => { try { f(); console.log('ok') } catch (e) { console.log(e.name + ': ' + e.message) } }
${script}`,
    },
  })
  if (p.exitCode === 77 || p.exitCode === 1) return undefined
  return p.stdout.toString()
}

describe.skipIf(!linux || Bun.which('unshare') === null)('an index on a full disk', () => {
  for (const [what, script] of [
    [
      'made there',
      "fs.mkdirSync(dir); fs.writeFileSync(dir + '/.gitignore', '*'); fill(); say(() => new Cache(dir))",
    ],
    [
      'opened there',
      `new Cache(dir).close(); for (const s of ['-shm', '-wal']) fs.rmSync(dir + '/cache.db' + s, { force: true })
fill(); say(() => new Cache(dir))`,
    ],
  ] as const) {
    it(`${what} is refused in a line that says so`, () => {
      const out = onSmallDisk(script)
      if (out === undefined) return
      expect(out).toMatch(/^UserError: .*the disk that path is on is full\n$/)
    })
  }
})

// Root writes into any folder.
it.skipIf(process.getuid?.() === 0)(
  'a store that cannot be made is not a file to move away',
  () => {
    open().close()
    fs.rmSync(store, { recursive: true })
    fs.chmodSync(dir, 0o555)
    fs.chmodSync(path.dirname(store), 0o500)
    try {
      expect(() => open()).toThrow(/is not writable .*pass --cache-dir/)
    } finally {
      fs.chmodSync(path.dirname(store), 0o700)
      fs.chmodSync(dir, 0o755)
    }
  },
)

it('a reading verb whose index a clean takes mid-open reads what is there after it', () => {
  open().close()
  const exec = Database.prototype.exec
  let taken = false
  spies.push(
    spyOn(Database.prototype, 'exec').mockImplementation(function (this: Database, sql: string) {
      if (!taken && sql.includes('main.journal_mode')) {
        taken = true
        fs.rmSync(dir, { recursive: true })
        throw Object.assign(new Error('disk I/O error'), { code: 'SQLITE_IOERR_FSTAT' })
      }
      return exec.call(this, sql)
    } as never),
  )
  const cache = open('inspect')
  expect(cache.stats().entryCount).toBe(0)
  cache.close()
  expect(taken).toBe(true)
  expect(existsSync(dir)).toBe(false)
})

it('a disk that refuses the index is named, with the way to another one', () => {
  open().close()
  const exec = Database.prototype.exec
  spies.push(
    spyOn(Database.prototype, 'exec').mockImplementation(function (this: Database, sql: string) {
      if (sql.includes('journal_mode'))
        throw Object.assign(new Error('disk I/O error'), { code: 'SQLITE_IOERR_SHMMAP' })
      return exec.call(this, sql)
    } as never),
  )
  expect(() => open()).toThrow(
    `the cache index ${path.join(dir, 'cache.db')} could not be opened (disk I/O error) — the disk ${dir} is on refused`,
  )
  expect(statSync(dir).isDirectory()).toBe(true)
})

it("takes the umask's mode, so a group that shares a checkout writes one index", () => {
  const before = process.umask(0o002)
  try {
    open().close()
  } finally {
    process.umask(before)
  }
  for (const file of [path.join(dir, 'cache.db'), path.join(dir, 'cache.db-wal')])
    expect((statSync(file).mode & 0o777).toString(8)).toBe('664')
})

it("a lock another process never lets go of costs one save's wait, not every one's", async () => {
  const cache = open()
  const stuck = new Database(path.join(store, 'store.db'))
  stuck.exec('BEGIN IMMEDIATE')
  try {
    const waits: number[] = []
    for (let i = 0; i < 5; i++) {
      const at = performance.now()
      await saveOne(cache).catch(() => {})
      waits.push(performance.now() - at)
    }
    // The first waits out `busy_timeout`, 5 s.
    expect(waits.slice(1).reduce((a, b) => a + b, 0)).toBeLessThan(waits[0]!)
    stuck.exec('ROLLBACK')
    await saveOne(cache)
    expect(await cache.get('a'.repeat(16))).not.toBeNull()
  } finally {
    stuck.close()
    cache.close()
  }
}, 30_000)

// Linux's SMB client makes SQLite's byte-range locks the server's, which stop
// SQLite's own second lock on the file: every run there was "database is
// locked", with nothing else running (a real Samba share, Linux 6.8).
it.skipIf(!linux)('takes one lock for the whole connection on an SMB share', async () => {
  const statfs = fs.statfsSync
  spies.push(
    spyOn(fs, 'statfsSync').mockImplementation(((p: string) =>
      Object.assign(statfs(p), { type: 0xfe534d42 })) as never),
  )
  dir = path.join(root, 'a share?#%20é')
  store = path.join(dir, 'stores', 'id')
  // Another process: a lock never stops a connection of its own.
  const takes = (file: string): string =>
    Bun.spawnSync([
      process.execPath,
      '-e',
      `const { Database } = require('bun:sqlite'); const db = new Database(${JSON.stringify(file)}); try { db.exec('BEGIN EXCLUSIVE'); console.log('taken') } catch (e) { console.log(e.code) }`,
    ])
      .stdout.toString()
      .trim()
  const cache = open()
  await saveOne(cache)
  const files = [path.join(dir, 'cache.shared.db'), path.join(store, 'store.shared.db')]
  expect(files.map(takes)).toEqual(['SQLITE_BUSY', 'SQLITE_BUSY'])
  cache.close()
  expect(files.map(takes)).toEqual(['taken', 'taken'])
  const next = open()
  expect(await next.get('a'.repeat(16))).not.toBeNull()
  next.close()
})
