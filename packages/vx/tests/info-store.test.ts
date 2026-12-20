// `vx info`'s `cache store` names the store the next run opens. It named
// the one the index last recorded: after HOME moved, info pointed at the
// old home's store and counted its entries while a run opened another.

import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { addProject, makeWorkspace } from './helpers/workspace.js'
import { storesUnder } from './helpers/stores.js'

const BIN = path.resolve(import.meta.dir, 'helpers', 'vx-locked.ts')
const TIMEOUT = 30_000

describe('vx info names the store a run opens', () => {
  let root = ''
  let homes: string[] = []
  const vx = async (args: string[], home: string) => {
    const proc = Bun.spawn([process.execPath, BIN, ...args], {
      cwd: root,
      stdout: 'pipe',
      stderr: 'pipe',
      env: { ...process.env, NO_COLOR: '1', HOME: home, VX_CACHE_DIR: '' },
    })
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    return { code, out, err }
  }

  beforeEach(async () => {
    homes = [
      realpathSync(await mkdtemp(path.join(os.tmpdir(), 'vx-info-home-a-'))),
      realpathSync(await mkdtemp(path.join(os.tmpdir(), 'vx-info-home-b-'))),
    ]
    root = realpathSync(await makeWorkspace({ prefix: 'vx-info-store-', git: 'commit' }))
    await addProject(root, 'app', {
      config: `export default { tasks: { build: {
        exec: { command: 'mkdir -p dist && echo built > dist/out.txt' },
        inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
      } } }\n`,
      files: { 'src/i.txt': 'x\n' },
    })
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
    for (const h of homes) await rm(h, { recursive: true, force: true })
  })

  it(
    'after HOME moves, info names the new home store, empty, and makes nothing',
    async () => {
      const [before, after] = homes as [string, string]
      expect((await vx(['run', 'build', '--all'], before)).code).toBe(0)
      const [id] = readdirSync(storesUnder(before))
      const info = await vx(['info', '--format', 'json'], after)
      expect({ code: info.code, err: info.err }).toEqual({ code: 0, err: '' })
      const facts = JSON.parse(info.out) as { cacheStore: string | null; cacheEntries: number }
      expect(facts.cacheStore).toBe(path.join(storesUnder(after), id!))
      expect(existsSync(storesUnder(after))).toBe(false)
      // The control: under the home the index recorded, the same store.
      const same = JSON.parse((await vx(['info', '--format', 'json'], before)).out) as {
        cacheStore: string | null
      }
      expect(same.cacheStore).toBe(path.join(storesUnder(before), id!))
    },
    TIMEOUT,
  )
  // A home vx cannot use keeps the entries in the cache dir (store-index.ts).
  // Info named that dir the store "shared by this workspace's checkouts".
  it(
    'a home that is not a directory is no shared store',
    async () => {
      const home = path.join(homes[0]!, 'file')
      writeFileSync(home, '')
      expect((await vx(['run', 'build', '--all'], home)).code).toBe(0)
      const facts = JSON.parse((await vx(['info', '--format', 'json'], home)).out) as {
        cacheStore: string | null
        cacheEntries: number
      }
      expect(facts).toMatchObject({ cacheStore: null, cacheEntries: 1 })
      const text = (await vx(['info'], home)).out
      expect(text).toContain('cache store       none: the cache dir holds the entries')
      expect(text).not.toContain('shared by')
    },
    TIMEOUT,
  )
  // `~/.cache/vx` linked to another disk: judged by the link (lstat), the
  // store went unused and the entries stayed in the workspace, silently.
  it(
    'a home whose ~/.cache/vx is a link to a private folder uses the store there',
    async () => {
      const [home, disk] = homes as [string, string]
      const target = path.join(disk, 'vx')
      mkdirSync(target, { mode: 0o700 })
      const link = path.dirname(storesUnder(home))
      mkdirSync(path.dirname(link), { recursive: true, mode: 0o700 })
      symlinkSync(target, link)
      expect((await vx(['run', 'build', '--all'], home)).code).toBe(0)
      expect(readdirSync(path.join(target, 'stores')).length).toBe(1)
      const facts = JSON.parse((await vx(['info', '--format', 'json'], home)).out) as {
        cacheStore: string | null
      }
      expect(facts.cacheStore).toStartWith(storesUnder(home))
      // A target others can write is refused as a folder is.
      chmodSync(target, 0o777)
      const open = JSON.parse((await vx(['info', '--format', 'json'], home)).out) as {
        cacheStore: string | null
      }
      expect(open.cacheStore).toBeNull()
    },
    TIMEOUT,
  )
})
