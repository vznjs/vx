// With the index, `git check-ignore` compares each path asked with every
// tracked file: a run over 1,568 packages of 142,542 files stood 15 s in it,
// and `vx watch` as long after a branch switch.

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { mkdirSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it } from 'bun:test'
import { gitIgnored } from '../src/cli/watch-filter.js'
import { checkIgnore, checkIgnoreSync } from '../src/util/index.js'
import { gitInit } from './helpers/workspace.js'

let dir: string | undefined
afterEach(async () => {
  if (dir !== undefined) await rm(dir, { recursive: true, force: true })
})

/** A repository whose index names `files`; none is on disk. */
async function indexed(files: readonly string[], ignore: string): Promise<string> {
  dir = await mkdtemp(path.join(os.tmpdir(), 'vx-ignore-scale-'))
  gitInit(dir)
  await writeFile(path.join(dir, '.gitignore'), ignore)
  const r = Bun.spawnSync({
    cmd: ['git', 'update-index', '--index-info'],
    cwd: dir,
    stdin: Buffer.from(files.map((f) => `100644 ${'a'.repeat(40)}\t${f}\n`).join('')),
  })
  expect(r.exitCode).toBe(0)
  return dir
}

it('asks about many paths in a repository of many files without comparing each pair', async () => {
  const files = Array.from({ length: 30_000 }, (_, i) => `packages/p${i % 3000}/src/file-${i}.ts`)
  const root = await indexed(files, 'dist/\n')
  const asked = Array.from({ length: 3000 }, (_, i) => `packages/p${i}/dist/`)
  // The best of three: one wall time on a crowded CI worker counted the waits
  // for a core, 853 ms against a bound of 790.
  const timed = async (f: () => unknown, times = 3): Promise<number> => {
    let best = Infinity
    for (let i = 0; i < times; i++) {
      const t = performance.now()
      await f()
      best = Math.min(best, performance.now() - t)
    }
    return best
  }
  const paired = await timed(
    () =>
      Bun.spawnSync({
        cmd: ['git', 'check-ignore', '--stdin', '-z'],
        cwd: root,
        stdin: Buffer.from(asked.map((p) => `${p}\0`).join('')),
      }),
    1,
  )
  expect(await timed(() => expect(checkIgnoreSync(root, asked)?.size).toBe(3000))).toBeLessThan(
    paired / 2,
  )
  expect(
    await timed(async () => expect((await checkIgnore(root, asked))?.size).toBe(3000)),
  ).toBeLessThan(paired / 2)
  const saved = asked.map((p) => path.join(root, p, 'a.js'))
  expect(await timed(() => expect(gitIgnored(root, saved).size).toBe(3000))).toBeLessThan(
    paired / 2,
  )
})

it('what git tracks under a matching rule is not ignored, nor a directory holding it', async () => {
  const root = await indexed(['a/dist/kept.js', 'b/dist', 'c/dist-not/x', 'z.tgz'], 'dist\n*.tgz\n')
  const asked = [
    'a/dist/',
    'a/dist/new.js',
    'a/dist/kept.js',
    'b/dist',
    'c/dist/',
    'z.tgz',
    'y.tgz',
  ]
  const want = ['a/dist/new.js', 'c/dist/', 'y.tgz']
  expect([...checkIgnoreSync(root, asked)!].sort()).toEqual(want)
  expect([...(await checkIgnore(root, asked))!].sort()).toEqual(want)
  const at = (rel: string): string => path.join(root, rel)
  expect([...gitIgnored(root, asked.map(at))].sort()).toEqual(want.map(at))
})

// The outer rules do not reach into a repository of its own.
it("a nested repository's paths are not answered by the outer rules", async () => {
  const root = await indexed(['x'], 'dist/\nvendored/\n')
  for (const d of ['sub', 'vendored']) {
    mkdirSync(path.join(root, d, 'pkg'), { recursive: true })
    gitInit(path.join(root, d))
  }
  expect([...checkIgnoreSync(root, ['sub/pkg/dist/', 'pkg/dist/'])!]).toEqual(['pkg/dist/'])
  // Its own rules do.
  await writeFile(path.join(root, 'sub', '.gitignore'), 'out/\n')
  const out = ['sub/pkg/out/', 'sub/pkg/dist/', 'pkg/out/']
  expect([...checkIgnoreSync(root, out)!]).toEqual(['sub/pkg/out/'])
  const at = (rel: string): string => path.join(root, rel)
  // A repository the outer one ignores whole is ignored with all it holds.
  expect([
    ...gitIgnored(root, [at('sub/pkg/dist/a'), at('vendored/pkg/a'), at('pkg/dist/a')]),
  ]).toEqual([at('vendored/pkg/a'), at('pkg/dist/a')])
})
