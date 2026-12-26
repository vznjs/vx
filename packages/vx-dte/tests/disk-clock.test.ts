import { expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { diskNow } from '../src/disk-clock.js'

it('asks the sources’ disk where the cache folder lies on another', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'vx-clock-'))
  try {
    const own = path.join(root, '.vx')
    mkdirSync(own)
    symlinkSync('/dev', path.join(own, 'cache'))
    // The folder asked takes a file for a moment, which dates it anew.
    utimesSync(own, 1, 1)
    diskNow(root)
    expect(statSync(own).mtimeMs).toBeGreaterThan(1000)
  } finally {
    rmSync(root, { recursive: true })
  }
})

it('takes a kernel’s tick off this machine’s clock where no folder can be asked', () => {
  const from = Date.now()
  const at = diskNow(path.join(tmpdir(), 'vx-clock-none'), 1000)
  expect(at).toBeGreaterThanOrEqual(from - 1000)
  expect(at).toBeLessThanOrEqual(Date.now() - 1000)
})
