// A hit copies its stored files out. One output at the workspace root, or one
// link where the last build's stood, sent the whole entry through a tar packed
// and unpacked again, 3 to 5 times slower; and a new folder under one built
// read-only failed the hit, which a changed file in it did not; nor could a
// link go there, or several files at once out of an archive.

import { spyOn, afterEach, beforeEach, describe, expect, it } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as archive from '../src/cache/archive.js'
import { Cache } from '../src/cache/index.js'
import { TAR_STORE } from './helpers/tar-store.js'

let root: string
let project: string
let cache: Cache
let unpacked: ReturnType<typeof spyOn>

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'vx-copy-out-'))
  project = path.join(root, 'a')
  mkdirSync(project)
  cache = new Cache(path.join(root, '.vx', 'cache'))
  unpacked = spyOn(archive, 'extractArtifactStream')
})
afterEach(() => {
  unpacked.mockRestore()
  cache.close()
  Bun.spawnSync(['chmod', '-R', 'u+w', root])
  rmSync(root, { recursive: true, force: true })
})

const put = (rel: string, text: string | Uint8Array): void => {
  mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
  writeFileSync(path.join(root, rel), text)
}
const text = (rel: string): string => readFileSync(path.join(root, rel), 'utf8')

const save = (hash: string, files: string[], workspaceFiles: string[] = []): Promise<void> =>
  cache.save({
    hash,
    projectDir: project,
    workspaceRoot: root,
    outputFiles: files.map((f) => path.join(root, f)),
    workspaceOutputFiles: workspaceFiles.map((f) => path.join(root, f)),
    entry: { taskId: 'a#build', command: 'build', durationMs: 1, stdout: '' },
  })
const restore = (hash: string): Promise<unknown> => cache.restoreOutputs(hash, project, root)

/** Past what the index holds inline, so the entry is files beside it. */
const big = (seed: number): Uint8Array =>
  new Uint8Array(3 << 20).map((_, i) => (i * seed * 2654435761) >>> 24)

for (const [form, size] of [
  ['inline', 0],
  ['stored as files', 1],
] as const) {
  describe(`an entry ${form}`, () => {
    it('with an output at the workspace root is copied out, over nothing and over old files', async () => {
      const files = ['a/dist/x', 'a/dist/deep/y', ...(size === 0 ? [] : ['a/dist/big'])]
      for (const f of files) put(f, f.endsWith('big') ? big(3) : f)
      put('docs/api.md', 'api')
      put('docs/new/deep.md', 'deep')
      await save('k', files, ['docs/api.md', 'docs/new/deep.md'])
      rmSync(path.join(project, 'dist'), { recursive: true })
      rmSync(path.join(root, 'docs'), { recursive: true })
      const right = (): void => {
        expect([text('a/dist/x'), text('a/dist/deep/y')]).toEqual(files.slice(0, 2))
        expect([text('docs/api.md'), text('docs/new/deep.md')]).toEqual(['api', 'deep'])
      }
      await restore('k')
      right()
      put('a/dist/x', 'old')
      put('docs/api.md', 'old')
      rmSync(path.join(root, 'docs', 'new'), { recursive: true })
      await restore('k')
      right()
      expect(unpacked).not.toHaveBeenCalled()
      expect(existsSync(path.join(project, 'workspace-outputs'))).toBe(false)
    })

    it('with a link is copied out where the last build left one', async () => {
      const files = ['a/dist/x', ...(size === 0 ? [] : ['a/dist/big'])]
      for (const f of files) put(f, f.endsWith('big') ? big(5) : f)
      symlinkSync('x', path.join(project, 'dist', 'same'))
      symlinkSync('x', path.join(project, 'dist', 'moved'))
      await save('k', [...files, 'a/dist/same', 'a/dist/moved'])
      put('a/dist/x', 'old')
      rmSync(path.join(project, 'dist', 'moved'))
      symlinkSync('other', path.join(project, 'dist', 'moved'))
      await restore('k')
      expect(text('a/dist/x')).toBe('a/dist/x')
      expect(['same', 'moved'].map((l) => readlinkSync(path.join(project, 'dist', l)))).toEqual([
        'x',
        'x',
      ])
      expect(unpacked).not.toHaveBeenCalled()
    })
  })
}

it('a big file on disk is compared to its last byte', async () => {
  const bytes = big(7)
  put('a/dist/big', bytes)
  await save('k', ['a/dist/big'])
  const at = path.join(project, 'dist', 'big')
  const ino = (): number => statSync(at).ino
  const first = ino()
  await restore('k')
  expect(ino()).toBe(first)
  const changed = bytes.slice()
  changed[changed.length - 1]! ^= 1
  writeFileSync(at, changed)
  await restore('k')
  expect(Bun.hash(readFileSync(at))).toBe(Bun.hash(bytes))
})

// Root writes into any folder.
describe.skipIf(process.getuid?.() === 0)('under a folder built read-only', () => {
  for (const [form, store] of [
    ['files', undefined],
    ['an archive', TAR_STORE],
  ] as const) {
    it(`a new folder is restored from ${form}, and the folder is read-only after`, async () => {
      cache.close()
      cache = new Cache(
        path.join(root, '.vx', 'cache'),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        store,
      )
      put('a/dist/sub/x', big(9))
      const dist = path.join(project, 'dist')
      chmodSync(dist, 0o555)
      await cache.save({
        hash: 'k',
        projectDir: project,
        workspaceRoot: root,
        outputFiles: [path.join(dist, 'sub', 'x')],
        entry: { taskId: 'a#build', command: 'build', durationMs: 1, stdout: '' },
      })
      chmodSync(dist, 0o755)
      rmSync(path.join(dist, 'sub'), { recursive: true })
      chmodSync(dist, 0o555)
      await restore('k')
      expect(Bun.hash(readFileSync(path.join(dist, 'sub', 'x')))).toBe(Bun.hash(big(9)))
      expect(statSync(dist).mode & 0o777).toBe(0o555)
    })

    it(`a link and several files are restored from ${form}`, async () => {
      cache.close()
      cache = new Cache(
        path.join(root, '.vx', 'cache'),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        store,
      )
      const dist = path.join(project, 'dist')
      const files = ['a/dist/f1', 'a/dist/f2', 'a/dist/f3', 'a/dist/f4']
      for (const f of files) put(f, f)
      symlinkSync('f1', path.join(dist, 'gone'))
      symlinkSync('f1', path.join(dist, 'page'))
      chmodSync(dist, 0o555)
      await save('k', [...files, 'a/dist/gone', 'a/dist/page'])
      for (const page of [false, true]) {
        chmodSync(dist, 0o755)
        for (const f of files) put(f, 'next')
        rmSync(path.join(dist, 'gone'))
        if (page) {
          rmSync(path.join(dist, 'page'))
          put('a/dist/page', 'a file now')
        }
        chmodSync(dist, 0o555)
        await restore('k')
        expect(files.map(text)).toEqual(files)
        expect(['gone', 'page'].map((l) => readlinkSync(path.join(dist, l)))).toEqual(['f1', 'f1'])
        expect(statSync(dist).mode & 0o777).toBe(0o555)
      }
    })
  }
})
