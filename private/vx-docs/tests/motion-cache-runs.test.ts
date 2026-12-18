import { describe, expect, it } from 'bun:test'
import { AXIS_END, STEPS, TASKS, TICKS, wall } from '../src/components/motion/model.js'

const bar = (i: number, task: string) => STEPS[i]!.bars.find((b) => b.task === task)!

describe('caching picture', () => {
  it('draws every task once in every run', () => {
    for (const s of STEPS) expect(s.bars.map((b) => b.task).sort()).toEqual([...TASKS].sort())
  })

  it('starts web and admin only after ui ends', () => {
    for (const i of STEPS.keys())
      for (const t of ['web#build', 'admin#build'])
        expect(bar(i, t).start).toBeGreaterThanOrEqual(bar(i, 'ui#build').end)
  })

  it('runs everything first, nothing second, only the edited task third', () => {
    expect(STEPS.map((s) => s.bars.filter((b) => b.kind === 'run').map((b) => b.task))).toEqual([
      [...TASKS],
      [],
      ['api#build'],
    ])
    expect(STEPS[2]!.did).toContain('api/')
  })

  it('ends each run sooner than the first, on one axis that holds them all', () => {
    const [first, ...rest] = STEPS.map(wall)
    for (const w of rest) expect(w).toBeLessThan(first!)
    expect(first).toBeLessThanOrEqual(AXIS_END)
    expect(TICKS.at(-1)).toBeLessThanOrEqual(AXIS_END)
  })
})
