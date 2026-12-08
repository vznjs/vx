import { expect, it } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { capture } from '../src/cases.ts'
import { play } from '../src/play.ts'

// Its own tasks: recording runs vx-dte's sim suite, the slowest part of the lab's tests.
// VX_DTE_LAB_REPLAY names the sim files one task replays ('!' first: all but those),
// so the suite is a task per heavy file and none nears the run's 2 min timeout.
const named = (process.env.VX_DTE_LAB_REPLAY ?? '').replace(/^!/, '').split(',').filter(Boolean)
const except = process.env.VX_DTE_LAB_REPLAY?.startsWith('!') === true
const pick = (f: string): boolean => named.length === 0 || named.includes(f) !== except

it('replays every sim test case to the end the suite saw', async () => {
  const cases = await capture(mkdtempSync(path.join(tmpdir(), 'vx-dte-lab-')), pick)
  expect(cases.length).toBeGreaterThan(0)
  const off = cases
    .map((c) => ({
      name: c.name,
      endMs: play(JSON.parse(JSON.stringify(c))).endMs,
      want: c.source?.endMs,
    }))
    .filter((r) => r.want === undefined || Math.abs(r.endMs - r.want) > 1e-6)
  expect(off).toEqual([])
}, 300_000)
