// A restore whose outputs sit on another filesystem than `.vx/tmp/` copies
// each file to a temp beside its target first, and renames none until
// every copy landed: a copy that failed (ENOSPC) left the files renamed
// before it new and the rest old (Growth's restore-exdev-partial.sh,
// 2026-10-16). `copyFile` is wrapped to fail on one entry; `mock.module`
// holds for the whole file, so the row has a file of its own.
// Beside a target in a read-only folder no copy could be made, nor a new
// folder in one: the hit failed on every run.
import * as fsPromises from 'node:fs/promises'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { tarPack } from '../src/cache/tar-stream.js'
import { withSum } from './helpers/artifact-sum.js'
import { streamOf } from './helpers/stream.js'

const real = { ...fsPromises }
let failOn = ''
await mock.module('node:fs/promises', () => ({
  ...real,
  copyFile: async (src: string, dest: string, ...rest: unknown[]) => {
    if (failOn !== '' && readFileSync(src, 'utf8') === failOn) {
      throw Object.assign(new Error('ENOSPC: no space left on device, copyfile'), {
        code: 'ENOSPC',
      })
    }
    return (real.copyFile as (...a: unknown[]) => Promise<void>)(src, dest, ...rest)
  },
}))
const { extractArtifactStream } = await import('../src/cache/archive.js')

const made: string[] = []
afterEach(() => {
  failOn = ''
  for (const d of made) Bun.spawnSync(['chmod', '-R', 'u+w', d])
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true })
})

function dir(prefix: string, under = os.tmpdir()): string {
  const d = mkdtempSync(path.join(under, prefix))
  made.push(d)
  return d
}

async function artifact(
  files: Record<string, string>,
  links: Record<string, string> = {},
): Promise<Uint8Array> {
  const parts: Uint8Array[] = []
  const entries = Object.entries(files).map(([name, body]) => ({
    name: `outputs/${name}`,
    size: Buffer.byteLength(body),
    body,
  }))
  const meta = JSON.stringify({ files: {}, links })
  entries.push({ name: '.vx-meta.json', size: Buffer.byteLength(meta), body: meta })
  for await (const c of tarPack(entries)) parts.push(c)
  return withSum(new Uint8Array(await new Blob(parts).arrayBuffer()))
}

// A tmpfs beside the disk: the only second filesystem a test reaches
// without a mount.
const otherFs =
  process.platform === 'linux' &&
  existsSync('/dev/shm') &&
  statSync('/dev/shm').dev !== statSync(os.tmpdir()).dev

it.skipIf(!otherFs)(
  'a copy that fails across filesystems leaves every output as it was',
  async () => {
    const ws = dir('vx-exdev-', '/dev/shm')
    const dest = dir('vx-exdev-dest-')
    const out = path.join(dest, 'dist')
    mkdirSync(out)
    for (const f of ['a.txt', 'm.txt', 'z.txt']) writeFileSync(path.join(out, f), `OLD-${f}\n`)
    failOn = 'NEW-m.txt\n'
    const err = await extractArtifactStream(
      streamOf(
        await artifact({
          'dist/a.txt': 'NEW-a.txt\n',
          'dist/m.txt': 'NEW-m.txt\n',
          'dist/z.txt': 'NEW-z.txt\n',
        }),
      ),
      dest,
      undefined,
      undefined,
      undefined,
      ws,
    ).then(
      () => null,
      (e: unknown) => e,
    )
    expect(String(err)).toContain('ENOSPC')
    const now = ['a.txt', 'm.txt', 'z.txt'].map((f) => readFileSync(path.join(out, f), 'utf8'))
    expect(now).toEqual(['OLD-a.txt\n', 'OLD-m.txt\n', 'OLD-z.txt\n'])
    // No temp is left beside the outputs, where the next save would take it.
    expect(readdirSync(out).sort()).toEqual(['a.txt', 'm.txt', 'z.txt'])
  },
)

// Root writes into any folder.
describe.skipIf(!otherFs || process.getuid?.() === 0)('a read-only folder on another disk', () => {
  let ws: string
  let dest: string
  let out: string
  beforeEach(() => {
    // The link's target must lie in the workspace, so only its staging is elsewhere.
    ws = dir('vx-exdev-')
    symlinkSync(dir('vx-exdev-stage-', '/dev/shm'), path.join(ws, '.vx'))
    dest = path.join(ws, 'app')
    mkdirSync(dest)
    out = path.join(dest, 'dist')
    mkdirSync(out)
    for (const f of ['a.txt', 'm.txt', 'l']) writeFileSync(path.join(out, f), `OLD-${f}\n`)
    chmodSync(out, 0o555)
  })
  const restore = async (): Promise<unknown> =>
    extractArtifactStream(
      streamOf(
        await artifact(
          { 'dist/a.txt': 'NEW-a.txt\n', 'dist/m.txt': 'NEW-m.txt\n', 'dist/new/deep/x': 'x' },
          { 'outputs/dist/l': 'a.txt' },
        ),
      ),
      dest,
      undefined,
      undefined,
      undefined,
      ws,
    )

  it('takes files, a link and a new folder, and is read-only after', async () => {
    await restore()
    const now = ['a.txt', 'm.txt', 'new/deep/x'].map((f) => readFileSync(path.join(out, f), 'utf8'))
    expect(now).toEqual(['NEW-a.txt\n', 'NEW-m.txt\n', 'x'])
    expect(readlinkSync(path.join(out, 'l'))).toBe('a.txt')
    expect(lstatSync(out).mode & 0o777).toBe(0o555)
  })

  it('is as it was after a copy that fails', async () => {
    failOn = 'NEW-m.txt\n'
    expect(
      String(
        await restore().then(
          () => null,
          (e: unknown) => e,
        ),
      ),
    ).toContain('ENOSPC')
    expect(readdirSync(out).sort()).toEqual(['a.txt', 'l', 'm.txt'])
    expect(readFileSync(path.join(out, 'a.txt'), 'utf8')).toBe('OLD-a.txt\n')
    expect(lstatSync(out).mode & 0o777).toBe(0o555)
  })
  it('stays shut above the folder an artifact is unpacked into', async () => {
    const at = path.join(out, 'tree')
    const err = await extractArtifactStream(
      streamOf(await artifact({ x: 'x' })),
      at,
      undefined,
    ).then(
      () => null,
      (e: unknown) => e,
    )
    expect(String(err)).toContain('EACCES')
    expect(existsSync(at)).toBe(false)
  })
})
