// The helper programs vx copies out of itself and runs from there.

import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { embeddedBinaryPath } from '../src/util/index.js'

let dir: string
const home = process.env['XDG_CACHE_HOME']
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'vx-embedded-'))
  await mkdir(path.join(dir, 'cache'))
  process.env['XDG_CACHE_HOME'] = path.join(dir, 'cache')
})
afterEach(async () => {
  if (home === undefined) delete process.env['XDG_CACHE_HOME']
  else process.env['XDG_CACHE_HOME'] = home
  await rm(dir, { recursive: true, force: true })
})

// Only Linux has helpers to copy out.
it.skipIf(process.platform !== 'linux')(
  'a copy a power cut left as zeros is written again',
  async () => {
    const embedded = path.join(dir, 'helper')
    await writeFile(embedded, '#!/bin/sh\necho hi\n')
    await chmod(embedded, 0o644)
    const copy = (await embeddedBinaryPath({ x64: embedded, arm64: embedded }))!
    expect(copy).toStartWith(path.join(dir, 'cache'))
    // ext4 keeps the size and dates of what it had not written yet.
    await writeFile(copy, new Uint8Array((await stat(copy)).size))
    expect(await embeddedBinaryPath({ x64: embedded, arm64: embedded })).toBe(copy)
    expect(await readFile(copy, 'utf8')).toBe('#!/bin/sh\necho hi\n')
    expect((await stat(copy)).mode & 0o777).toBe(0o755)
  },
)
