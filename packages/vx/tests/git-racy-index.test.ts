// A fresh checkout writes the index in the second its files were written,
// so every entry is racily clean: git cannot trust their stat and re-hashes
// each file on every `status` until something rewrites the index. vx's
// `status` never writes it (item 880), so in a clone no one else touched
// every run paid the re-hash: 347 ms against 8 ms on react-email's 1,800
// files. The enumeration refreshes a private copy once instead and points
// `status` at it; the real index stays byte for byte as it was.
import {
  cpSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { checkBlobSizes, startGitEnumeration } from '../src/cache/index.js'
import { gitInitCommit } from './helpers/workspace.js'

const FILES = 20

let root = ''
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), 'vx-racy-')))
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

const gitDir = (): string => path.join(root, '.git')
const indexFile = (): string => path.join(gitDir(), 'index')
const copies = (): string[] => readdirSync(gitDir()).filter((n) => n.startsWith('vx-index-'))

/**
 * Files and index stamped in one second, long enough ago that nothing is in a
 * racy window now. Their ctimes are now: the index is written a second after
 * them, as a checkout older than this second's would be, so no ctime is racy.
 */
function checkout(racy: boolean): void {
  const at = new Date(Math.floor(Date.now() / 1000) * 1000 - 100_000)
  for (let i = 0; i < FILES; i++) {
    const file = path.join(root, `f${i}.txt`)
    writeFileSync(file, `${i}\n`)
    utimesSync(file, at, at)
  }
  Bun.sleepSync(1000 - (Date.now() % 1000) + 5)
  gitInitCommit(root, 'init')
  if (racy) utimesSync(indexFile(), at, at)
}

describe('a racily clean index', () => {
  it('is refreshed once, in a private copy, and the real index is left alone', async () => {
    checkout(true)
    const before = readFileSync(indexFile())
    const { mtimeMs } = statSync(indexFile())
    const first = await startGitEnumeration(root, ['.'])
    expect(first.dirty).toBe(false)
    expect(first.trusted.size).toBe(FILES)
    expect(readFileSync(indexFile()).equals(before)).toBe(true)
    expect(statSync(indexFile()).mtimeMs).toBe(mtimeMs)
    const made = copies()
    expect(made).toHaveLength(1)
    const copy = path.join(gitDir(), made[0]!)
    // Refreshed: written after its files, so no entry is racy any more.
    expect(statSync(copy).mtimeMs).toBeGreaterThan(mtimeMs + 1000)
    const { ino } = statSync(copy)
    await startGitEnumeration(root, ['.'])
    expect(copies()).toEqual(made)
    expect(statSync(copy).ino).toBe(ino)
  })

  // The edit keeps the size and the mtime, and its ctime lands in the
  // second the index recorded: only git's racy rule, which the copy keeps by
  // keeping the real index's mtime until git refreshes it, sees it.
  it('still sees a same-size edit made before the refresh', async () => {
    checkout(true)
    const file = path.join(root, 'f3.txt')
    const { mtime } = statSync(file)
    writeFileSync(file, 'x\n')
    utimesSync(file, mtime, mtime)
    const first = await startGitEnumeration(root, ['.'])
    expect(copies()).toHaveLength(1)
    expect(first.changed).toEqual(['f3.txt'])
    expect(first.trusted.has('f3.txt')).toBe(false)
    const next = await startGitEnumeration(root, ['.'])
    expect(next.changed).toEqual(['f3.txt'])
  })

  // turborepo test_stale_index_package_hashes_match_fresh: `read-tree`
  // leaves every entry without its stat, so nothing in it is trusted as is.
  it('an index read-tree left without stats trusts what a fresh one does, and still sees an edit', async () => {
    checkout(false)
    const fresh = await startGitEnumeration(root, ['.'])
    execFileSync('git', ['read-tree', 'HEAD'], { cwd: root })
    const stale = await startGitEnumeration(root, ['.'])
    expect(stale.trusted).toEqual(fresh.trusted)
    writeFileSync(path.join(root, 'f3.txt'), 'x\n')
    execFileSync('git', ['read-tree', 'HEAD'], { cwd: root })
    const edited = await startGitEnumeration(root, ['.'])
    expect(edited.changed).toEqual(['f3.txt'])
    expect(edited.trusted.has('f3.txt')).toBe(false)
  })

  // git compares ctime to the second only, and its racy rule reads mtime
  // alone: a same-size rewrite that restores an old mtime, in the second
  // the index (here the copy) recorded the file, keeps every stat git
  // compares. Plain `git status` calls it clean; the key must not.
  it('sees a same-size, mtime-keeping rewrite in the second the index recorded it', async () => {
    checkout(true)
    const file = path.join(root, 'f3.txt')
    const { mtime } = statSync(file)
    let seen = false
    for (let attempt = 0; attempt < 5 && !seen; attempt++) {
      while (Date.now() % 1000 > 300) await Bun.sleep(10)
      const second = Math.floor(Date.now() / 1000)
      utimesSync(file, mtime, new Date(mtime.getTime() + 1000 * (attempt + 1)))
      await startGitEnumeration(root, ['.'])
      writeFileSync(file, attempt % 2 === 0 ? 'y\n' : 'z\n')
      utimesSync(file, mtime, new Date(mtime.getTime() + 1000 * (attempt + 1)))
      const next = await startGitEnumeration(root, ['.'])
      await checkBlobSizes(next)
      if (Math.floor(Date.now() / 1000) !== second) continue
      seen = true
      expect(next.trusted.has('f3.txt')).toBe(false)
    }
    expect(seen).toBe(true)
  })

  // The copy is named by the real index's bytes, so a later run reads the
  // same copy: an edit after it was refreshed, at the size and mtime kept,
  // is still seen, by the ctime the copy recorded.
  it('a reused copy still sees a same-size, mtime-keeping edit made after it', async () => {
    checkout(true)
    await startGitEnumeration(root, ['.'])
    const made = copies()
    expect(made).toHaveLength(1)
    Bun.sleepSync(1000 - (Date.now() % 1000) + 5)
    const file = path.join(root, 'f3.txt')
    const { mtime } = statSync(file)
    writeFileSync(file, 'x\n')
    utimesSync(file, mtime, mtime)
    const next = await startGitEnumeration(root, ['.'])
    await checkBlobSizes(next)
    expect(copies()).toEqual(made)
    expect(next.changed).toEqual(['f3.txt'])
    expect(next.trusted.has('f3.txt')).toBe(false)
  })

  it('a clean index gets no copy', async () => {
    checkout(false)
    await startGitEnumeration(root, ['.'])
    expect(copies()).toEqual([])
  })

  // Every inode and time in it is the original's, so `status` hashed every
  // file again, on every run, until some other command wrote the index.
  it('a copied checkout is refreshed once, in a private copy', async () => {
    checkout(false)
    const copy = `${root}-copy`
    try {
      cpSync(root, copy, { recursive: true })
      const index = readFileSync(path.join(copy, '.git', 'index'))
      const next = await startGitEnumeration(copy, ['.'])
      expect(next.trusted.size).toBe(FILES)
      const names = readdirSync(path.join(copy, '.git')).filter((n) => n.startsWith('vx-index-'))
      expect(names).toHaveLength(1)
      expect(readFileSync(path.join(copy, '.git', 'index')).equals(index)).toBe(true)
      await startGitEnumeration(copy, ['.'])
      expect(readdirSync(path.join(copy, '.git'))).toContain(names[0]!)
      writeFileSync(path.join(copy, 'f3.txt'), 'x\n')
      expect((await startGitEnumeration(copy, ['.'])).changed).toEqual(['f3.txt'])
    } finally {
      rmSync(copy, { recursive: true, force: true })
    }
  })

  // They shared the copy's temporary name: git then wrote an index of no file
  // over it, and `status` named every tracked file untracked too.
  it('enumerations at once each list a file once', async () => {
    checkout(true)
    for (let i = 0; i < 5; i++) {
      for (const name of copies()) rmSync(path.join(gitDir(), name))
      const all = await Promise.all(
        Array.from({ length: 6 }, () => startGitEnumeration(root, ['.'])),
      )
      expect(all.map((e) => [e.all.length, e.untracked])).toEqual(all.map(() => [FILES, []]))
      expect(copies()).toHaveLength(1)
    }
  })
})
