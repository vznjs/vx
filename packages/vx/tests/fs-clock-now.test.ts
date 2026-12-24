// `fsClockNow` is the moment a window asks "written after this?" of, so a
// file written before the call must read as before it. Its first stamp in a
// directory came off a file just made, whose times nothing had read: Linux
// (6.13+) stamped it from its coarse clock, the same tick as a file renamed
// into place a moment earlier. `vx watch` started right after `vx lock`
// took the lock for an edit made during its first run, and ran a cycle
// nobody asked for ("changed root .vx/projects.lock").

import { mkdirSync, mkdtempSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'bun:test'
import { bothClocksNow, fsClockNow } from '../src/memo/index.js'

const base = mkdtempSync(path.join(os.tmpdir(), 'vx-fs-clock-now-'))
afterAll(() => rmSync(base, { recursive: true, force: true }))

describe('fsClockNow', () => {
  it('dates a write made before its first call in a directory before it', () => {
    const late: string[] = []
    let ties = 0
    // Each directory is a first call. Unfixed, 49 of 50 tight pairs tied on 6.18.
    for (let i = 0; i < 200; i++) {
      const dir = path.join(base, `d${i}`)
      mkdirSync(dir)
      const lock = path.join(dir, 'lock.json')
      writeFileSync(`${lock}.tmp`, '{}')
      renameSync(`${lock}.tmp`, lock)
      const from = fsClockNow(dir)
      const st = statSync(lock)
      const written = Math.max(st.mtimeMs, st.ctimeMs)
      if (written > from) late.push(`${written} > ${from}`)
      else if (written === from) ties++
    }
    expect(late).toEqual([])
    // A tie reads as after (an extra cycle, never a missed edit). A loaded
    // CI worker tied 1 of 200 where this host ties none; unfixed, 49 of 50.
    expect(ties).toBeLessThan(10)
  })
})

describe('bothClocksNow', () => {
  // Held up between the two, a generator's file read as changed after the key that read it.
  it('reads both clocks again when the machine held it up between them', () => {
    const times = [0, 50, 60, 61, 70]
    expect(bothClocksNow(base, () => times.shift()!).atMs).toBe(61)
    let n = 0
    expect(bothClocksNow(base, () => (n += 100)).atMs).toBe(600)
  })
})
