// A disk made with libfuse (sshfs, bindfs) keeps a removed file a program holds
// open as `.fuse_hidden…`, there again under the next number once removed. Bun's
// recursive remove lists a folder until it is empty, so it never ended there:
// the run printed its summary and hung on the trash it empties, and with
// TMPDIR on such a disk it hung on the folder of git's list, as `vx cache clean`
// did on the cache. The two calls are
// wrapped to act as that disk does; `mock.module` holds for the whole file.
import * as fs from 'node:fs'
import * as fsPromises from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, mock, spyOn } from 'bun:test'
import { gitInitCommit, makeWorkspace } from './helpers/workspace.js'

const real = { ...fs }
const realPromises = { ...fsPromises }
/** Folders where a removed `held` or `out` stays under another name while it is held. */
const disks = new Set<string>()
const tries = new Map<string, number>()
const endless: string[] = []

const onDisk = (p: string): boolean => [...disks].some((d) => p.startsWith(d + path.sep))
const keptAs = (file: string): string | undefined => {
  if (!onDisk(file) || !/^(?:held|out|\.fuse_hidden.*)$/.test(path.basename(file))) return undefined
  const dir = path.dirname(file)
  const n = (tries.get(dir) ?? 0) + 1
  tries.set(dir, n)
  return path.join(dir, `.fuse_hidden00000001${n.toString(16).padStart(8, '0')}`)
}
await mock.module('node:fs/promises', () => ({
  ...realPromises,
  unlink: async (file: string) => {
    const kept = keptAs(file)
    return kept === undefined ? realPromises.unlink(file) : realPromises.rename(file, kept)
  },
  rm: async (p: string, o?: fs.RmOptions) => {
    if (o?.recursive === true && (disks.has(p) || onDisk(p))) endless.push(p)
    return realPromises.rm(p, o)
  },
}))
await mock.module('node:fs', () => ({
  ...real,
  unlinkSync: (file: string) => {
    const kept = keptAs(file)
    if (kept === undefined) real.unlinkSync(file)
    else real.renameSync(file, kept)
  },
  rmSync: (p: string, o?: fs.RmOptions) => {
    if (o?.recursive === true && [...disks].some((d) => `${d}/`.startsWith(`${p}/`) || onDisk(p)))
      endless.push(p)
    real.rmSync(p, o)
  },
  // The disk's own remove, a moment after the close.
  closeSync: (fd: number) => {
    real.closeSync(fd)
    setTimeout(() => {
      for (const d of disks)
        for (const sub of real.readdirSync(d))
          for (const f of sub.startsWith('vx-git-') ? real.readdirSync(path.join(d, sub)) : [])
            real.unlinkSync(path.join(d, sub, f))
    }, 10)
  },
}))
const { Cache, deferRemovals, startGitEnumeration } = await import('../src/cache/index.js')
const { cacheCmd } = await import('../src/cli/cache.js')

const made: string[] = []
const tmpdir = os.tmpdir()
function disk(): string {
  const d = real.mkdtempSync(path.join(tmpdir, 'vx-kept-open-'))
  made.push(d)
  disks.add(d)
  return d
}
const TMPDIR = process.env['TMPDIR']
afterEach(() => {
  if (TMPDIR === undefined) delete process.env['TMPDIR']
  else process.env['TMPDIR'] = TMPDIR
  disks.clear()
  tries.clear()
  endless.length = 0
  for (const d of made.splice(0)) real.rmSync(d, { recursive: true, force: true })
})

it('the trash is emptied once: a page held open stays, the rest goes', async () => {
  const trash = path.join(disk(), 'trash')
  real.mkdirSync(trash)
  for (const f of ['held', 'a', 'b']) real.writeFileSync(path.join(trash, f), f)
  deferRemovals(trash)
  for (let i = 0; i < 200 && real.readdirSync(trash).length > 1; i++) await Bun.sleep(5)
  await Bun.sleep(20)
  expect(real.readdirSync(trash)).toEqual(['.fuse_hidden0000000100000001'])
  expect(endless).toEqual([])
})

it('a trash that is a link goes itself, never a file behind it', async () => {
  const ws = disk()
  real.mkdirSync(path.join(ws, 'theirs'))
  real.writeFileSync(path.join(ws, 'theirs', 'a'), 'a')
  real.symlinkSync('theirs', path.join(ws, 'trash'))
  deferRemovals(path.join(ws, 'trash'))
  for (let i = 0; i < 200 && real.readdirSync(ws).length > 1; i++) await Bun.sleep(5)
  expect(real.readdirSync(ws, { recursive: true }).toSorted((a, b) => (a < b ? -1 : 1))).toEqual([
    'theirs',
    'theirs/a',
  ])
})

it('vx cache clean ends, and names no kept page as one it cannot remove', async () => {
  const ws = await makeWorkspace({ prefix: 'vx-kept-clean-' })
  made.push(ws)
  const trash = path.join(ws, '.vx', 'cache', 'trash')
  new Cache(path.dirname(trash)).close()
  real.mkdirSync(trash)
  for (const f of ['held', 'a']) real.writeFileSync(path.join(trash, f), f)
  disks.add(trash)
  const cwd = process.cwd()
  const said = spyOn(process.stderr, 'write').mockImplementation(() => true)
  try {
    process.chdir(ws)
    expect(await cacheCmd(['clean'])).toBe(0)
    expect(said.mock.calls.join('')).not.toContain('cannot remove')
  } finally {
    process.chdir(cwd)
    said.mockRestore()
  }
  expect(real.readdirSync(trash)).toEqual(['.fuse_hidden0000000100000001'])
  expect(endless).toEqual([])
})

it("git's list is read, and its folder goes once the list is closed", async () => {
  const ws = real.mkdtempSync(path.join(tmpdir, 'vx-kept-ws-'))
  made.push(ws)
  real.writeFileSync(path.join(ws, 'a.txt'), 'a')
  gitInitCommit(ws)
  const tmp = disk()
  process.env['TMPDIR'] = tmp
  expect(await startGitEnumeration(ws, ['.'])).not.toBeNull()
  expect(tries.size).toBeGreaterThan(0)
  for (let i = 0; i < 200 && real.readdirSync(tmp).length > 0; i++) await Bun.sleep(5)
  expect(real.readdirSync(tmp)).toEqual([])
  expect(endless).toEqual([])
})
