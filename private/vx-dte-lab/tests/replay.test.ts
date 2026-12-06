import { expect, it } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { capture } from '../src/cases.ts'
import { play } from '../src/play.ts'

// Its own task: recording runs vx-dte's sim suite, the slowest part of the lab's tests.
it('replays every sim test case to the end the suite saw', async () => {
  const cases = await capture(mkdtempSync(path.join(tmpdir(), 'vx-dte-lab-')))
  expect(cases.length).toBeGreaterThan(100)
  const off = cases
    .map((c) => ({
      name: c.name,
      endMs: play(JSON.parse(JSON.stringify(c))).endMs,
      want: c.source?.endMs,
    }))
    .filter((r) => r.want === undefined || Math.abs(r.endMs - r.want) > 1e-6)
  expect(off).toEqual([])
}, 300_000)
