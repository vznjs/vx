// A folder a link leads to, taken away and put back whole (`git checkout`, a
// generator that clears it, `mv`): the watch held the one that went, and no
// edit in the new one ran anything until `vx watch` was started again. Bun
// keeps one watch a path besides, so a project's own watch on the folder went
// deaf with the link's.

import { watch as watchDir } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'bun:test'
import { SETTLE_MS, initialOnly, startWatch, until, useWatchFixture } from './helpers/watch-loop.js'
import { gitIn } from './helpers/workspace.js'

describe('vx watch and a linked folder that is replaced', () => {
  const f = useWatchFixture()

  /** Builds on `file` as `save` leaves it; `out` is what the last build read. */
  const start = async (read: string, args: readonly string[] = []) => {
    await writeFile(
      path.join(f.dir, 'vx.config.mjs'),
      `export default { tasks: { build: {
        exec: { command: 'mkdir -p dist && { cat ${read} || echo none; } > dist/out.txt; ls -a src/* >> dist/ls.txt; echo run >> ${f.log}' },
        inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true } } }\n`,
    )
    gitIn(f.root)('add', '-A')
    f.watch = startWatch(f.root, ['--all', ...args])
    const w = f.watch
    await until(() => w.out().includes('watching '), 'the watching marker')
    await initialOnly(w, f.log)
  }
  const built = (text: string): Promise<void> =>
    until(
      async () =>
        (await readFile(path.join(f.dir, 'dist', 'out.txt'), 'utf8').catch(() => '')) ===
        `${text}\n`,
      `the build that reads ${text}`,
    )
  const swap = async (dir: string, file: string, text: string): Promise<void> => {
    await cp(dir, `${dir}.new`, { recursive: true })
    await writeFile(path.join(`${dir}.new`, file), `${text}\n`)
    await rename(dir, `${dir}.old`)
    await rename(`${dir}.new`, dir)
    await rm(`${dir}.old`, { recursive: true })
  }

  it('nothing is written in the folders above the linked one', async () => {
    const outside = await mkdtemp(path.join(os.tmpdir(), 'vx-watch-swap-'))
    const seen = new Set<string>()
    const spy = watchDir(outside, (_, name) => void seen.add(String(name)))
    try {
      const at = path.join(outside, 'deep', 'cfg')
      await mkdir(at, { recursive: true })
      await writeFile(path.join(at, 'x.txt'), 'v1\n')
      await symlink(at, path.join(f.dir, 'src', 'l'))
      // macOS starts to listen some time after the call: heard before and after.
      const heard = (name: string): Promise<void> =>
        until(async () => {
          await writeFile(path.join(outside, name), `${Date.now()}`)
          return seen.has(name)
        }, `the event of ${name}`)
      await heard('before')
      await start('src/l/x.txt')
      await heard('after')
      expect([...seen].filter((n) => n !== 'deep')).toEqual(['before', 'after'])
    } finally {
      spy.close()
      await rm(outside, { recursive: true, force: true })
    }
  }, 30_000)

  // The two renames of a swap met the loop between them: it noted the folder
  // that came as known, watched nothing, and the next edit was not heard.
  it('a folder swapped over and over, each edit after a swap runs', async () => {
    const outside = await mkdtemp(path.join(os.tmpdir(), 'vx-watch-swap-'))
    try {
      const at = path.join(outside, 'cfg')
      await mkdir(at)
      await writeFile(path.join(at, 'x.txt'), 'v0\n')
      await symlink(at, path.join(f.dir, 'src', 'l'))
      await start('src/l/x.txt')
      for (let i = 1; i <= 12; i++) {
        await swap(at, 'x.txt', `swap${i}`)
        await built(`swap${i}`)
        await writeFile(path.join(at, 'x.txt'), `edit${i}\n`)
        await built(`edit${i}`)
      }
    } finally {
      await rm(outside, { recursive: true, force: true })
    }
  }, 60_000)

  for (const kind of ['folder', 'file'])
    it(`each edit behind a ${kind} link runs, the folder swapped, cleared and gone for a while`, async () => {
      const outside = await mkdtemp(path.join(os.tmpdir(), 'vx-watch-swap-'))
      try {
        const at = path.join(outside, 'gen', 'cfg')
        const file = path.join(at, 'x.txt')
        await mkdir(at, { recursive: true })
        await writeFile(file, 'v1\n')
        await symlink(kind === 'file' ? file : at, path.join(f.dir, 'src', 'l'))
        await start(kind === 'file' ? 'src/l' : 'src/l/x.txt')
        await swap(at, 'x.txt', 'v2')
        await built('v2')
        await writeFile(file, 'v3\n')
        await built('v3')
        await rm(at, { recursive: true })
        await built('none')
        await mkdir(at)
        await writeFile(file, 'v4\n')
        await built('v4')
        await writeFile(file, 'v5\n')
        await built('v5')
        await swap(path.dirname(at), 'cfg/x.txt', 'v6')
        await built('v6')
        await writeFile(file, 'v7\n')
        await built('v7')
      } finally {
        await rm(outside, { recursive: true, force: true })
      }
    }, 30_000)

  // `current -> v1`, an upgrade that moves one link: no package holds it, and
  // the watch held only the folder it led to.
  for (const [kind, to] of [
    ['that leads to it', 'current'],
    ['that leads through it', 'current/sub'],
  ] as const)
    it(`a shared link moved to another version runs a link ${kind}`, async () => {
      const shared = path.join(f.root, 'shared')
      for (const v of ['v1', 'v2', 'v3']) {
        await mkdir(path.join(shared, v, 'sub'), { recursive: true })
        for (const at of ['', 'sub']) await writeFile(path.join(shared, v, at, 'x.txt'), `${v}\n`)
      }
      const current = path.join(shared, 'current')
      const move = async (v: string): Promise<void> => {
        await symlink(v, `${current}.new`)
        await rename(`${current}.new`, current)
      }
      await symlink('v1', current)
      await symlink(path.join(shared, to), path.join(f.dir, 'src', 'l'))
      await start('src/l/x.txt')
      const sub = to === 'current' ? '' : 'sub'
      await move('v2')
      await built('v2')
      await writeFile(path.join(shared, 'v2', sub, 'x.txt'), 'edit\n')
      await built('edit')
      await move('v3')
      await built('v3')
      await rm(current)
      await built('none')
      await symlink('v1', current)
      await built('v1')
    }, 30_000)

  it('a project folder made again is heard with a link to it beside it', async () => {
    const at = path.join(f.dir, 'src', 'v1')
    await mkdir(at)
    await writeFile(path.join(at, 'x.txt'), 'v1\n')
    await symlink('v1', path.join(f.dir, 'src', 'latest'))
    await start('src/v1/x.txt')
    for (const n of [2, 4]) {
      await rm(at, { recursive: true })
      await mkdir(at)
      await writeFile(path.join(at, 'x.txt'), `v${n}\n`)
      await built(`v${n}`)
      await writeFile(path.join(at, 'x.txt'), `v${n + 1}\n`)
      await built(`v${n + 1}`)
    }
  }, 30_000)

  // A committed `.env -> ../../.env`, the file made after `vx watch` started.
  it('a file or folder a dangling link leads to is heard once it is made', async () => {
    await symlink('../../../cfg/a/x.txt', path.join(f.dir, 'src', 'l'))
    await start('src/l')
    await built('none')
    await mkdir(path.join(f.root, 'cfg', 'a'), { recursive: true })
    await writeFile(path.join(f.root, 'cfg', 'a', 'x.txt'), 'v1\n')
    await built('v1')
    await writeFile(path.join(f.root, 'cfg', 'a', 'x.txt'), 'v2\n')
    await built('v2')
  }, 30_000)

  // The project's own watch followed the new link, and Bun then kept the
  // folder it held when that one was replaced.
  it('a link made under watch: its folder replaced is watched, not polled', async () => {
    const lib = path.join(f.root, 'lib')
    await mkdir(path.join(lib, 'cfg'), { recursive: true })
    await writeFile(path.join(lib, 'cfg', 'x.txt'), 'v1\n')
    await start('src/l/x.txt')
    await symlink('../../../lib/cfg', path.join(f.dir, 'src', 'l'))
    await built('v1')
    await Bun.sleep(SETTLE_MS)
    await swap(lib, 'cfg/x.txt', 'v2')
    await built('v2')
    await Bun.sleep(2_200)
    await writeFile(path.join(lib, 'cfg', 'x.txt'), 'v3\n')
    await built('v3')
    expect(f.watch!.err() + f.watch!.out()).not.toContain('polling')
  }, 30_000)

  for (const args of [[], ['--poll']])
    it(`a folder git ignores inside a linked one is heard${args.length > 0 ? ' under --poll' : ''}`, async () => {
      const gen = path.join(f.root, 'shared', 'gen')
      await mkdir(gen, { recursive: true })
      await writeFile(path.join(gen, 'x.txt'), 'v1\n')
      await writeFile(path.join(f.root, '.gitignore'), 'gen\ndist\n')
      await symlink('../../../shared', path.join(f.dir, 'src', 'l'))
      await start('src/l/gen/x.txt', args)
      await writeFile(path.join(gen, 'x.txt'), 'v2\n')
      await built('v2')
    }, 30_000)
})
