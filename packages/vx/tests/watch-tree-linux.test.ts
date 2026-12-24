// On Linux a recursive `fs.watch` is one inotify watch per directory, and
// Bun's descended into `node_modules`, `.git` and `.vx`, whose events the
// loop drops by name (`IGNORED_SEGMENTS`): this repo's root arm held 4,657
// watches where 438 directories can matter, 40–55 ms of the arm, and a
// big monorepo's `node_modules` meets the OS watch limit (8,192 on many
// distros) and falls back to polling. The recursive arm walks the tree
// itself and never enters them; directories that appear are watched, and
// what lands in them before their watch is reported.

import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'bun:test'
import { armWatcher, WatcherPool } from '../src/cli/watch-fs.js'

async function until(ok: () => boolean, what: string): Promise<void> {
  const start = Date.now()
  while (!ok()) {
    if (Date.now() - start > 3_000) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(5)
  }
}

async function armed(prepare: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'vx-tree-'))
  await prepare(dir)
  const seen: string[] = []
  const w = armWatcher(dir, true, (f) => seen.push(f))
  expect(await w.ready).toBe(true)
  return {
    dir,
    seen,
    async end() {
      w.watcher.close()
      await rm(dir, { recursive: true, force: true })
    },
  }
}

describe.skipIf(process.platform !== 'linux')('the recursive arm on Linux', () => {
  it('never reports a write under node_modules, .git or .vx/cache; one beside them is', async () => {
    const t = await armed(async (dir) => {
      for (const d of ['node_modules/pkg/lib', '.git/objects', '.vx/cache', 'src'])
        await mkdir(path.join(dir, d), { recursive: true })
    })
    try {
      await writeFile(path.join(t.dir, 'node_modules/pkg/lib/x.js'), 'x')
      await writeFile(path.join(t.dir, '.git/objects/o'), 'x')
      await writeFile(path.join(t.dir, '.vx/cache/cache.db'), 'x')
      await writeFile(path.join(t.dir, 'src/a.ts'), 'x')
      await until(() => t.seen.includes('src/a.ts'), 'the src edit')
      await Bun.sleep(100)
      expect(t.seen.filter((f) => /node_modules|\.git|\.vx\/cache/.test(f))).toEqual([])
    } finally {
      await t.end()
    }
  })

  // Controls: what the recursive watcher delivered, it still does.
  it('a directory made after the arm is watched, and a file already in it is reported', async () => {
    const t = await armed(async () => {})
    try {
      await mkdir(path.join(t.dir, 'a/b'), { recursive: true })
      await writeFile(path.join(t.dir, 'a/b/early.txt'), 'x')
      await until(() => t.seen.includes('a/b/early.txt'), 'the file written with its directory')
      await Bun.sleep(50)
      await writeFile(path.join(t.dir, 'a/b/late.txt'), 'x')
      await until(() => t.seen.includes('a/b/late.txt'), 'the later write in the new directory')
    } finally {
      await t.end()
    }
  })

  // Each folder gone compared itself with every watch left: a build that
  // clears 20,000 output folders stood still for many seconds under watch.
  it('a tree removed costs each folder its own watch, not a look at all of them', async () => {
    const N = 600
    const t = await armed(async (dir) => {
      for (let i = 0; i < N; i++) await mkdir(path.join(dir, 'out', String(i)), { recursive: true })
    })
    let compared = 0
    const startsWith = String.prototype.startsWith
    const spy = vi.spyOn(String.prototype, 'startsWith').mockImplementation(function (
      this: string,
      ...args: [string, number?]
    ) {
      compared++
      return startsWith.apply(this, args)
    })
    try {
      await rm(path.join(t.dir, 'out'), { recursive: true })
      await until(() => t.seen.includes('out'), 'the folder gone')
      expect(compared).toBeLessThan(N * 50)
    } finally {
      spy.mockRestore()
      await t.end()
    }
  })

  it('a directory moved within the tree reports under its new name only', async () => {
    const t = await armed(async (dir) => {
      await mkdir(path.join(dir, 'old/sub'), { recursive: true })
    })
    try {
      await rename(path.join(t.dir, 'old'), path.join(t.dir, 'new'))
      await until(() => t.seen.includes('new'), 'the move')
      await Bun.sleep(50)
      t.seen.length = 0
      await writeFile(path.join(t.dir, 'new/sub/f.txt'), 'x')
      await until(() => t.seen.includes('new/sub/f.txt'), 'the write under the new name')
      await Bun.sleep(50)
      expect(t.seen.filter((f) => f.startsWith('old'))).toEqual([])
    } finally {
      await t.end()
    }
  })

  // A watch holds the inode: a directory removed and made again before its
  // event was handled (`rm -rf gen && mkdir gen`, a checkout) still stats
  // as a directory, and the dead watch on the old one stood in for it.
  it('a directory removed and made again at once is watched again', async () => {
    const t = await armed(async (dir) => {
      await mkdir(path.join(dir, 'gen'))
    })
    try {
      fs.rmSync(path.join(t.dir, 'gen'), { recursive: true })
      fs.mkdirSync(path.join(t.dir, 'gen'))
      await until(() => t.seen.includes('gen'), 'the directory made again')
      await Bun.sleep(50)
      await writeFile(path.join(t.dir, 'gen/f.txt'), 'x')
      await until(() => t.seen.includes('gen/f.txt'), 'the write in the new directory')
    } finally {
      await t.end()
    }
  })

  // A watched directory's own watch reports its removal under the
  // directory's name: `rm -rf dist` read as `dist/dist` gone, a path that
  // never was, and `vx watch` ran a cycle on its own output clear.
  it('a removed directory is reported by its own name, never under itself', async () => {
    const t = await armed(async (dir) => {
      await mkdir(path.join(dir, 'dist'))
      await writeFile(path.join(dir, 'dist/all'), 'x')
    })
    try {
      fs.rmSync(path.join(t.dir, 'dist'), { recursive: true })
      await until(() => t.seen.includes('dist'), 'the removal')
      await Bun.sleep(100)
      expect(t.seen).not.toContain('dist/dist')
    } finally {
      await t.end()
    }
  })

  it('CONTROL: a file named like its directory is reported when removed', async () => {
    const t = await armed(async (dir) => {
      await mkdir(path.join(dir, 'src'))
      await writeFile(path.join(dir, 'src/src'), 'x')
    })
    try {
      fs.rmSync(path.join(t.dir, 'src/src'))
      await until(() => t.seen.includes('src/src'), 'the removal of src/src')
    } finally {
      await t.end()
    }
  })

  // Bun delivers one event for a name and drops the next for it inside
  // the same moment: a directory removed, that event handled, then made
  // again (`git stash -u` then `pop`, a rebase over a commit that adds
  // it) sent no word of the making, and nothing in it was heard again
  // until watch was restarted. 20 of 20 before the second look.
  it('a directory made again just after its removal was handled is watched again', async () => {
    const t = await armed(async (dir) => {
      for (let i = 0; i < 10; i++) await mkdir(path.join(dir, `gen${i}/sub`), { recursive: true })
    })
    try {
      for (let i = 0; i < 10; i++) {
        const gen = path.join(t.dir, `gen${i}`)
        const before = t.seen.length
        fs.rmSync(gen, { recursive: true })
        // No pause past the event: the drop is a moment wide.
        for (const start = Date.now(); t.seen.length === before; await Bun.sleep(0))
          if (Date.now() - start > 3_000) throw new Error('timed out waiting for the removal')
        fs.mkdirSync(path.join(gen, 'sub'), { recursive: true })
        fs.writeFileSync(path.join(gen, 'early.txt'), 'x')
      }
      await until(
        () => [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].every((i) => t.seen.includes(`gen${i}/early.txt`)),
        'the file each directory was made with',
      )
      await Bun.sleep(50)
      for (let i = 0; i < 10; i++) await writeFile(path.join(t.dir, `gen${i}/sub/late.txt`), 'x')
      await until(
        () => [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].every((i) => t.seen.includes(`gen${i}/sub/late.txt`)),
        'a later write under each directory made again',
      )
    } finally {
      await t.end()
    }
  })

  // At the OS watch limit the recursive form threw, and the pool polled
  // instead (E-49). A walk that swallowed the refusal for a subdirectory
  // would arm half a tree without a word.
  describe('at the watch limit', () => {
    afterEach(() => vi.restoreAllMocks())
    it('a subdirectory refused mid-walk fails the arm, its watches closed', async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), 'vx-tree-limit-'))
      await mkdir(path.join(dir, 'a'))
      const real = fs.watch.bind(fs)
      let closed = 0
      let calls = 0
      vi.spyOn(fs, 'watch').mockImplementation(((...args: Parameters<typeof fs.watch>) => {
        if (++calls === 2)
          throw Object.assign(new Error('ENOSPC: no space left'), { code: 'ENOSPC' })
        const w = real(...args)
        const close = w.close.bind(w)
        w.close = () => {
          closed++
          close()
        }
        return w
      }) as typeof fs.watch)
      try {
        let code: unknown
        try {
          armWatcher(dir, true, () => {})
        } catch (err) {
          code = (err as NodeJS.ErrnoException).code
        }
        expect({ code, closed }).toEqual({ code: 'ENOSPC', closed: 1 })
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    })

    // Past the arm, a directory made at the limit went unwatched with a
    // warning, and every edit in it after was missed until a restart.
    it('a directory made at the limit after the arm swaps the tree for the poller', async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), 'vx-tree-limit-'))
      const real = fs.watch.bind(fs)
      let refuse = false
      vi.spyOn(fs, 'watch').mockImplementation(((...args: Parameters<typeof fs.watch>) => {
        if (refuse) throw Object.assign(new Error('ENOSPC: no space left'), { code: 'ENOSPC' })
        return real(...args)
      }) as typeof fs.watch)
      const seen: string[] = []
      const pool = new WatcherPool(() => false)
      try {
        pool.arm(dir, true, (f) => seen.push(f))
        await pool.proved()
        refuse = true
        await mkdir(path.join(dir, 'late'))
        await until(() => seen.includes('late'), 'the new directory')
        await Bun.sleep(400)
        await writeFile(path.join(dir, 'late', 'f.txt'), 'x')
        await until(() => seen.includes('late/f.txt'), 'a file in the unwatched directory')
      } finally {
        pool.closeAll()
        await rm(dir, { recursive: true, force: true })
      }
    })

    // Never told, a file there read as one that never was when it was deleted
    // later: no build, and `dist` kept its page.
    it('files that came as the limit was met are told, the older ones are not', async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), 'vx-tree-limit-'))
      const aside = await mkdtemp(path.join(os.tmpdir(), 'vx-tree-aside-'))
      // Moved in whole, a folder's files keep the times they had.
      fs.mkdirSync(path.join(aside, 'moved', 'deep'), { recursive: true })
      fs.writeFileSync(path.join(aside, 'moved', 'deep', 'f.txt'), 'x')
      fs.mkdirSync(path.join(dir, 'src'))
      fs.writeFileSync(path.join(dir, 'src', 'old.txt'), 'x')
      await Bun.sleep(100)
      const real = fs.watch.bind(fs)
      let refuse = false
      vi.spyOn(fs, 'watch').mockImplementation(((...args: Parameters<typeof fs.watch>) => {
        if (refuse) throw Object.assign(new Error('ENOSPC: no space left'), { code: 'ENOSPC' })
        return real(...args)
      }) as typeof fs.watch)
      const seen: string[] = []
      const pool = new WatcherPool(() => false)
      try {
        pool.arm(dir, true, (f) => seen.push(f))
        await pool.proved()
        refuse = true
        fs.renameSync(path.join(aside, 'moved'), path.join(dir, 'moved'))
        fs.writeFileSync(path.join(dir, 'src', 'new.txt'), 'x')
        await until(() => seen.includes('moved/deep/f.txt'), 'a file in the unwatched directory')
        await until(() => seen.includes('src/new.txt'), 'a file made as the watches closed')
        await Bun.sleep(400)
        expect(seen).not.toContain('src/old.txt')
      } finally {
        pool.closeAll()
        await rm(dir, { recursive: true, force: true })
        await rm(aside, { recursive: true, force: true })
      }
    })
  })
})
