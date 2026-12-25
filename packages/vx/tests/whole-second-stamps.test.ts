// A file system that keeps whole seconds (ext3, HFS+, FAT/exFAT, some NFS
// mounts) stamps a write at 12:00:00.900 as 12:00:00. The racy windows were
// 50 ms, which assumes a finer clock: a file written and hashed 120 ms apart
// had a ctime 120 ms old, so its digest was memoised, and a same-size rewrite
// later in that second kept every stat field the memo keys on. The next run
// was a hit on the first bytes' output (A-2, reproduced on an ext2 loop
// mount). A whole-second stamp now widens each window by that second.
//
// No such file system mounts in the gate, so its stamps are simulated: the
// ctime the stat reports (`spyOn(fs, 'lstatSync')`, which reaches the named
// imports) or a directory mtime set with `utimes`, and the clock
// (`setSystemTime`). Each row has a control on a sub-second stamp at the same
// age, which a 50 ms window still trusts.

import * as fs from 'node:fs'
import * as fsp from 'node:fs/promises'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, setSystemTime, spyOn } from 'bun:test'
import { Cache } from '../src/cache/index.js'
import { lockfileClaim } from '../src/index.js'
import { measureFsClockLag, racyWindowMs, setFsClockLag } from '../src/memo/fs-clock.js'
import type { OutputIndex } from '../src/memo/output-index.js'
import { outputHeld } from '../src/orchestrator/input-recheck.js'
import { movedInput } from '../src/orchestrator/task-hash.js'
import { FingerprintWatch } from '../src/orchestrator/fingerprint-watch.js'
import { readClaimedFiles } from '../src/workspace/index.js'

/** A whole second, well in the past so no real file carries it. */
const SECOND = 1_700_000_000_000

let root: string
let cache: Cache
let stamp: number
const realLstat = fs.lstatSync

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'vx-second-'))
  cache = new Cache(path.join(root, 'cache'))
  // A run of another file in this process measured its clock, and the clock
  // set here read as one set back by years: every window held every stamp.
  measureFsClockLag(root)
  setFsClockLag(0)
  // Every stat of a file under the root reports `stamp` for ctime and mtime.
  spyOn(fs, 'lstatSync').mockImplementation(((p: fs.PathLike, o?: fs.StatOptions) => {
    const st = realLstat(p, o as never)
    if (st === undefined || !String(p).startsWith(root) || !st.isFile()) return st
    return Object.assign(st, { ctimeMs: stamp, mtimeMs: stamp })
  }) as typeof fs.lstatSync)
})

afterEach(() => {
  setSystemTime()
  ;(fs.lstatSync as unknown as { mockRestore(): void }).mockRestore()
  cache.close()
  rmSync(root, { recursive: true, force: true })
})

/** Write `AAAA`, hash it at `stamp + at` ms, rewrite it `BBBB`, hash again. */
async function rewriteInOneSecond(
  hash: (f: string) => Promise<string>,
  at = 120,
  again = 700,
): Promise<boolean> {
  const f = path.join(root, 'x.txt')
  writeFileSync(f, 'AAAA')
  setSystemTime(new Date(stamp + at))
  const first = await hash(f)
  writeFileSync(f, 'BBBB')
  setSystemTime(new Date(stamp + again))
  const second = await hash(f)
  return second !== first
}

describe('a whole-second stamp', () => {
  it('keeps a file written 120 ms before its hash out of the memo', async () => {
    stamp = SECOND
    expect(await rewriteInOneSecond((f) => cache.memo.hashFile(f))).toBe(true)
    // Control: the same age on a sub-second stamp is memoised, and the memo
    // is what answers the rewrite (its stat did not move).
    stamp = SECOND + 7
    expect(await rewriteInOneSecond((f) => cache.memo.hashFile(f))).toBe(false)
  })

  it('does the same in the batched hash', async () => {
    const batch = async (f: string) => (await cache.memo.hashFiles([f])).get(f)!
    stamp = SECOND
    expect(await rewriteInOneSecond(batch)).toBe(true)
    stamp = SECOND + 7
    expect(await rewriteInOneSecond(batch)).toBe(false)
  })

  // FAT32 keeps even seconds (2 s): a write at 12:00:01.990 is stamped
  // 12:00:00, so a hash 1.99 s after the stamp passed a one-second widening
  // and a same-size rewrite later in those two seconds kept every field. The
  // stamp is an even second that is not a multiple of four, and the hash sits
  // near the pair's end, so a narrower rule or widening is caught too.
  it('keeps a file written 1.99 s before its hash out of the memo on an even second', async () => {
    const one = (f: string) => cache.memo.hashFile(f)
    const batch = async (f: string) => (await cache.memo.hashFiles([f])).get(f)!
    stamp = SECOND + 2000
    expect([stamp % 2000, stamp % 4000]).toEqual([0, 2000])
    expect(await rewriteInOneSecond(one, 1990, 1995)).toBe(true)
    expect(await rewriteInOneSecond(batch, 1990, 1995)).toBe(true)
    // Control: an odd second at the same age is past its window; FAT never
    // writes one, and ext3's second ended 990 ms before the hash.
    stamp = SECOND + 1000
    expect(await rewriteInOneSecond(one, 1990, 1995)).toBe(false)
  })

  it('makes a file stamped in the second of its fact a suspect of the re-check', async () => {
    const f = path.join(root, 'in.txt')
    writeFileSync(f, 'AAAA')
    stamp = SECOND
    setSystemTime(new Date(SECOND + 500))
    const fact = { path: f, digest: await cache.memo.hashFile(f), since: SECOND + 500 }
    // Rewritten later in the same second: the stamp stays SECOND, 500 ms
    // before the fact, outside a 50 ms window.
    writeFileSync(f, 'BBBB')
    setSystemTime(new Date(SECOND + 900))
    expect(await movedInput([fact], cache)).toBe(f)
    // Control: a sub-second stamp 500 ms before the fact is trusted unread.
    stamp = SECOND + 7
    expect(await movedInput([{ ...fact, since: SECOND + 507 }], cache)).toBeUndefined()
  })

  it('makes a file stamped in the second the command started a moved input', async () => {
    const f = path.join(root, 'in.txt')
    writeFileSync(f, 'AAAA')
    stamp = SECOND
    setSystemTime(new Date(SECOND + 300))
    const digest = await cache.memo.hashFile(f)
    // Edited and edited back while the command ran (item 1015): the content
    // matches, only the stamp says it was written, and it reads 300 ms
    // before the command began.
    setSystemTime(new Date(SECOND + 900))
    const fact = { path: f, digest, since: SECOND - 5_000 }
    expect(await movedInput([fact], cache, SECOND + 300)).toBe(f)
    stamp = SECOND + 7
    expect(await movedInput([fact], cache, SECOND + 307)).toBeUndefined()
  })

  // That file system stamps the command's start in whole seconds too: a
  // stamp a whole second before it is an edit that ended before the command,
  // which withheld the save of every run started a second after an edit.
  it('trusts a file stamped a whole second before the command began', async () => {
    const f = path.join(root, 'in.txt')
    writeFileSync(f, 'AAAA')
    stamp = SECOND - 1000
    setSystemTime(new Date(SECOND + 200))
    const fact = { path: f, digest: await cache.memo.hashFile(f), since: SECOND + 200 }
    setSystemTime(new Date(SECOND + 900))
    expect(await movedInput([fact], cache, SECOND)).toBeUndefined()
    // A command started on a finer clock: the second ended at its start.
    expect(await movedInput([fact], cache, SECOND + 1)).toBeUndefined()
    // Control: stamped in the command's own second, it may have been written
    // while the command ran.
    stamp = SECOND
    expect(await movedInput([fact], cache, SECOND)).toBe(f)
    expect(await movedInput([fact], cache, SECOND + 999)).toBe(f)
  })

  it('refuses a directory snapshot whose mtime is in the current second', async () => {
    const proj = path.join(root, 'proj')
    mkdirSync(path.join(proj, 'dist'), { recursive: true })
    writeFileSync(path.join(proj, 'dist', 'a.js'), 'x')
    await cache.save({
      hash: 'h1',
      projectDir: proj,
      outputFiles: [path.join(proj, 'dist', 'a.js')],
      entry: { taskId: 'p#build', command: 'x', durationMs: 1, stdout: '' },
    })
    const snapshotAt = async (mtime: number): Promise<number> => {
      utimesSync(path.join(proj, 'dist'), mtime / 1000, mtime / 1000)
      setSystemTime(new Date(mtime + 120))
      await cache.memo.recordOutputDirs('h1', proj, ['dist'])
      return (cache.memo.loadOutputDirsBatch(['h1']).get('h1') ?? []).length
    }
    expect(await snapshotAt(SECOND)).toBe(0)
    expect(await snapshotAt(SECOND + 7)).toBe(1)
  })

  it('leaves an output written in the second of its stamp unstamped', async () => {
    // A restore (or a save) wrote dist/a.js and stamped it in the same
    // second; a same-size hand rewrite later in that second kept size,
    // inode, ctime and mtime, and every later run said up-to-date over the
    // wrong bytes. The stamp is now refused, so the next hit re-checks.
    const proj = path.join(root, 'proj')
    const out = path.join(proj, 'dist', 'a.js')
    mkdirSync(path.dirname(out), { recursive: true })
    const realStat = fs.statSync
    spyOn(fs, 'statSync').mockImplementation(((p: fs.PathLike, o?: fs.StatOptions) => {
      const st = realStat(p, o as never)
      if (st === undefined || String(p) !== out) return st
      return Object.assign(st, { ctimeMs: stamp, mtimeMs: stamp })
    }) as typeof fs.statSync)
    const currentAfterRewrite = async (hash: string): Promise<boolean> => {
      writeFileSync(out, 'AAAA')
      await cache.save({
        hash,
        projectDir: proj,
        outputFiles: [out],
        entry: { taskId: 'p#build', command: 'x', durationMs: 1, stdout: '' },
      })
      setSystemTime(new Date(stamp + 120))
      void cache.memo.recordOutputStamps(hash, proj, root)
      writeFileSync(out, 'BBBB')
      return cache.memo.isOutputsCurrent(proj, cache.memo.loadOutputFilesBatch([hash]).get(hash)!)
    }
    try {
      stamp = SECOND
      expect(await currentAfterRewrite('w1')).toBe(false)
      // Control: a sub-second stamp 120 ms old is trusted, and the stamp is
      // what answers (the rewrite moved no stat field the mocks report).
      stamp = SECOND + 7
      expect(await currentAfterRewrite('w2')).toBe(true)
    } finally {
      ;(fs.statSync as unknown as { mockRestore(): void }).mockRestore()
    }
  })

  it("stamps a cached task's output in the second it was written, for its own run", async () => {
    // An app starts right after its library ends: found unstamped, the
    // library's files read as moved and the app was never saved in that run.
    const proj = path.join(root, 'proj')
    const out = path.join(proj, 'dist', 'a.js')
    mkdirSync(path.dirname(out), { recursive: true })
    writeFileSync(out, 'AAAA')
    stamp = SECOND
    await cache.save({
      hash: 'c1',
      projectDir: proj,
      outputFiles: [out],
      entry: { taskId: 'p#build', command: 'x', durationMs: 1, stdout: '' },
    })
    setSystemTime(new Date(stamp + 120))
    const { memo } = cache
    const held = (): boolean => {
      const rows = memo.stampedRowsOf('c1')!
      return outputHeld(rows[0]!, out, fs.lstatSync(out), rows)
    }
    const settle = async (): Promise<void> => {
      void memo.recordOutputStamps('c1', proj, root)
      await memo.settleYoung('c1', proj, root)
    }
    await settle()
    expect(held()).toBe(true)
    // A same-size rewrite later in the second keeps every stat field.
    writeFileSync(out, 'BBBB')
    expect(held()).toBe(false)
    // The store vouches for nothing: the next run asks the bytes.
    expect(memo.loadOutputFilesBatch(['c1']).get('c1')![0]!.ino).toBeUndefined()
    // The same where another checkout saved the key meanwhile.
    const { outputs } = memo as unknown as { outputs: OutputIndex }
    outputs.stampOwnRows('c1', memo.loadOutputFilesBatch(['c1']).get('c1')!, proj, root)()
    expect(held()).toBe(true)
    writeFileSync(out, 'CCCC')
    expect(held()).toBe(false)
    // Written over after the save packed it, before the stamp: not the entry's.
    await settle()
    expect(held()).toBe(false)
  })

  it('holds the young outputs that are as saved, beside one written over', async () => {
    // A dependant may declare one of them as its own and rewrite it.
    const proj = path.join(root, 'proj')
    const at = (n: string): string => path.join(proj, 'dist', n)
    mkdirSync(at(''), { recursive: true })
    const names = ['a', 'b', 'c', 'd']
    // Past one read of the entry, so a difference is found mid-file.
    const big = 'x'.repeat(300_000)
    for (const n of names) writeFileSync(at(n), n + big)
    stamp = SECOND
    await cache.save({
      hash: 'c2',
      projectDir: proj,
      outputFiles: names.map(at),
      entry: { taskId: 'p#build', command: 'x', durationMs: 1, stdout: '' },
    })
    const { memo } = cache
    const heldAt = async (ms: number): Promise<string[]> => {
      setSystemTime(new Date(stamp + 120))
      void memo.recordOutputStamps('c2', proj, root)
      setSystemTime(new Date(stamp + ms))
      await memo.settleYoung('c2', proj, root)
      const rows = memo.stampedRowsOf('c2')!
      return rows
        .filter((r) => outputHeld(r, at(r.path.slice(5)), fs.lstatSync(at(r.path.slice(5))), rows))
        .map((r) => r.path)
    }
    expect(await heldAt(200)).toEqual(['dist/a', 'dist/b', 'dist/c', 'dist/d'])
    writeFileSync(at('b'), `B${big}`)
    expect(await heldAt(200)).toEqual(['dist/a', 'dist/c', 'dist/d'])
    // The same once their second is over, where no hash is taken.
    expect(await heldAt(5_000)).toEqual(['dist/a', 'dist/c', 'dist/d'])
  })

  it("stamps an uncached task's output in the second it was written", () => {
    // An uncached task writes every run, so a dependant saved within the
    // second always found its rows unstamped, read them as moved, and was
    // never saved (reproduced on an ext2 loop mount).
    const proj = path.join(root, 'proj')
    const out = path.join(proj, 'gen', 'a.ts')
    mkdirSync(path.dirname(out), { recursive: true })
    writeFileSync(out, 'AAAA')
    stamp = SECOND
    setSystemTime(new Date(stamp + 120))
    const taken = new Map([[out, fs.lstatSync(out)]])
    const stamped = (hash: string, racyKept: boolean) => {
      void cache.memo.stampUnstored?.(hash, proj, root, taken, new Map(), racyKept)
      return cache.memo.stampedRowsOf?.(hash)?.[0] as { ino?: number; racyDigest?: unknown }
    }
    // With its bytes' hash: a same-size rewrite later in the second keeps
    // every stat field, and the dependant's check re-hashes it.
    const row = stamped('u1', true)
    expect(row.ino).toBeDefined()
    expect(row.racyDigest).toBe(Bun.hash('AAAA'))
    // Control: a save with local writes off still leaves it unstamped.
    expect(stamped('u2', false).ino).toBeUndefined()
  })
})

// C-59 (A-2's lead): the run's watch over the claimed root files skipped a
// file whose ctime was older than the run's read by more than 50 ms, so a
// lockfile a task rewrote 400 ms after the read, stamped back to the whole
// second, read as untouched and every key kept the old lockfile's bytes.
describe("the fingerprint watch's whole-second stamp", () => {
  const realStat = fs.statSync
  afterEach(() => {
    ;(fs.statSync as unknown as { mockRestore?(): void }).mockRestore?.()
  })
  async function movedAt(ctime: number): Promise<readonly string[] | undefined> {
    const lock = path.join(root, 'pnpm-lock.yaml')
    writeFileSync(lock, 'AAAA')
    const claimed = ['pnpm-lock.yaml']
    const read = await readClaimedFiles(root, claimed)
    const watch = new FingerprintWatch(root, claimed, read, SECOND + 500)
    writeFileSync(lock, 'BBBB')
    spyOn(fs, 'statSync').mockImplementation(((p: fs.PathLike, o?: fs.StatOptions) => {
      const st = realStat(p, o as never)
      if (st === undefined || String(p) !== lock) return st
      return Object.assign(st, { ctimeMs: ctime })
    }) as typeof fs.statSync)
    watch.wrote()
    const moved = watch.moved()
    ;(fs.statSync as unknown as { mockRestore(): void }).mockRestore()
    return moved
  }

  it('reads a lockfile stamped to the second before the read', async () => {
    expect(await movedAt(SECOND)).toEqual(['pnpm-lock.yaml'])
    // Control: a sub-second stamp 499 ms before the read is trusted.
    expect(await movedAt(SECOND + 1)).toBeUndefined()
  })
})

// The same gap in the claimant's in-process gate (`vx watch`): the lockfile
// read at 12:00:00.120 and rewritten same-size at .700 kept every field its
// identity holds, and the next cycle served the first bytes' digests.
describe("the lockfile claim's whole-second stamp", () => {
  const realStat = fsp.stat
  afterEach(() => {
    ;(fsp.stat as unknown as { mockRestore?(): void }).mockRestore?.()
  })

  it('re-reads a lockfile stamped in the second of its read', async () => {
    const lock = path.join(root, 'bun.lock')
    mkdirSync(path.join(root, '.vx', 'cache'), { recursive: true })
    spyOn(fsp, 'stat').mockImplementation((async (p: fs.PathLike, o?: fs.StatOptions) => {
      const st = await realStat(p, o as never)
      if (String(p) !== lock) return st
      return Object.assign(st, { ctimeMs: stamp, mtimeMs: stamp })
    }) as typeof fsp.stat)
    const digestAfterRewrite = async (): Promise<string> => {
      const hooks = lockfileClaim({
        file: 'bun.lock',
        version: 1,
        digest: (text) => new Map([['.', text.trim()]]),
      })
      const ask = async () =>
        (await hooks.fingerprint.digests!('bun.lock', {
          workspaceRoot: root,
          cacheDir: path.join(root, '.vx', 'cache'),
          warn() {},
          projects: [{ name: 'p', dir: root }],
        }))!.projects['p']!
      writeFileSync(lock, 'AAAA')
      setSystemTime(new Date(stamp + 120))
      await ask()
      writeFileSync(lock, 'BBBB')
      setSystemTime(new Date(stamp + 700))
      return ask()
    }
    stamp = SECOND
    expect(await digestAfterRewrite()).toBe('BBBB')
    // Control: a sub-second stamp 120 ms old is trusted, and the gate is
    // what answers (the mocks hide the rewrite).
    stamp = SECOND + 7
    expect(await digestAfterRewrite()).toBe('AAAA')
  })
})

// The stamp's whole grain was taken off the measured lag, so a disk 3 s
// behind counted as 1 s behind: a page changed in the second its build wrote
// it was taken for the task's own.
it.each([
  ['3 s behind, an odd second', SECOND + 1000, 3000, 3000],
  ['3 s behind, an even second', SECOND, 3000, 3000],
  ['on time, late in the second', SECOND + 1000, 990, 0],
])('a disk of whole seconds %s lags by what its stamp may hide', (_, at, ago, lag) => {
  const real = fs.fstatSync
  const stat = spyOn(fs, 'fstatSync').mockImplementation(((fd: number, o?: fs.StatOptions) =>
    Object.assign(real(fd, o as never), { mtimeMs: at })) as typeof fs.fstatSync)
  try {
    setSystemTime(new Date(at + ago))
    measureFsClockLag(root)
    expect(racyWindowMs(at + 0.5, 50)).toBe(50 + lag)
  } finally {
    stat.mockRestore()
    setFsClockLag(0)
  }
})
