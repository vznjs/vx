// A network client sends a file's bytes after `write` returned, so a full
// server or a quota is said by `close`, whose error Bun drops: a restore onto
// NFS was green over empty and cut-off files. There each written file is
// flushed, and its error is the restore's or the save's. The mount is played:
// `statfs` names NFS and the flush refuses, as a real one did (Linux 6.8).

import fsp from 'node:fs/promises'
import fs, { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { Cache } from '../src/cache/cache.js'
import { TAR_STORE } from './helpers/tar-store.js'

const NFS = 0x6969

/** 64 KiB zstd cannot shrink: past what the index holds inline. */
const noise = (seed: string): Buffer =>
  Buffer.concat(
    Array.from({ length: 1024 }, (_, i) =>
      new Bun.CryptoHasher('sha512').update(`${seed}${i}`).digest(),
    ),
  )

describe.skipIf(process.platform !== 'linux')('a full disk behind a network mount', () => {
  let root: string
  let project: string
  /** Files flushed under this folder are refused, as past a quota. */
  let full: string | undefined
  const flushed: string[] = []
  const spies: { mockRestore(): void }[] = []

  beforeEach(async () => {
    root = await fsp.mkdtemp(path.join(os.tmpdir(), 'vx-nfs-full-'))
    project = path.join(root, 'a')
    await fsp.mkdir(path.join(project, 'dist'), { recursive: true })
    for (const n of ['one', 'two']) await fsp.writeFile(path.join(project, 'dist', n), noise(n))
    full = undefined
    flushed.length = 0
    const statfs = fs.statfsSync
    const open = fsp.open
    spies.push(
      spyOn(fs, 'statfsSync').mockImplementation(((p: string) =>
        Object.assign(statfs(p), { type: String(p).startsWith(root) ? NFS : 0 })) as never),
      spyOn(fsp, 'open').mockImplementation((async (p: string, ...rest: []) => {
        const h = await open(p, ...rest)
        const sync = h.sync.bind(h)
        h.sync = async () => {
          flushed.push(p)
          if (full !== undefined && p.startsWith(full))
            throw Object.assign(new Error('no space left on device, fsync'), { code: 'ENOSPC' })
          await sync()
        }
        return h
      }) as never),
    )
  })
  afterEach(async () => {
    for (const s of spies.splice(0)) s.mockRestore()
    await fsp.rm(root, { recursive: true, force: true })
  })

  const save = (cache: Cache) =>
    cache.save({
      hash: 'k',
      projectDir: project,
      outputFiles: ['one', 'two'].map((n) => path.join(project, 'dist', n)),
      entry: { taskId: 'a#build', command: 'build', durationMs: 1, stdout: '' },
    })

  for (const [name, open] of [
    ['a stored file', (dir: string) => new Cache(dir)],
    [
      'an archive',
      (dir: string) =>
        new Cache(dir, undefined, undefined, undefined, undefined, undefined, TAR_STORE),
    ],
  ] as const)
    it(`fails the restore from ${name}, and a restore with room is whole`, async () => {
      const cache = open(path.join(root, 'cache'))
      try {
        await save(cache)
        await fsp.rm(path.join(project, 'dist'), { recursive: true })
        full = project
        await expect(cache.restoreOutputs('k', project)).rejects.toThrow(
          /could not write its outputs/,
        )
        full = undefined
        await cache.restoreOutputs('k', project)
        expect(noise('two').equals(await fsp.readFile(path.join(project, 'dist', 'two')))).toBe(
          true,
        )
      } finally {
        cache.close()
      }
    })

  it('fails the save, keeping no entry', async () => {
    const cache = new Cache(
      path.join(root, 'cache'),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      TAR_STORE,
    )
    try {
      full = path.join(root, 'cache')
      await expect(save(cache)).rejects.toThrow('no space left')
      expect(flushed.every((f) => !existsSync(f))).toBe(true)
      full = undefined
      expect(await cache.get('k')).toBeNull()
    } finally {
      cache.close()
    }
  })
})
