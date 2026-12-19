import { describe, expect, it } from 'bun:test'
import { caching, criticalPath, remoteCacheRun, watch } from '../src/components/motion/stories.js'
import { ends, laneHtml, live, type Step, type Story } from '../src/components/motion/story.js'

const STORIES = [caching, criticalPath, remoteCacheRun, watch]
const ran = (s: Step) => s.bars.filter((b) => b.kind === 'run' || b.kind === 'focus')
const named = (story: Story, s: Step) => ran(s).map((b) => story.rows[b.row])

describe('motion stories', () => {
  it.each(STORIES.map((s) => [s.id, s] as const))('%s fits its axis and rows', (_, story) => {
    for (const step of story.steps) {
      expect(ends(step)).toBeLessThanOrEqual(story.axis.end)
      for (const b of step.bars) {
        expect(b.row).toBeLessThan(story.rows.length)
        expect(b.end).toBeGreaterThan(b.start)
      }
      if (step.saved !== undefined) expect(step.saved.to).toBeGreaterThan(ends(step))
    }
  })

  it.each(STORIES.map((s) => [s.id, s] as const))(
    '%s never runs two bars at once in one lane',
    (_, story) => {
      for (const step of story.steps)
        for (const a of step.bars.filter(live))
          for (const b of step.bars.filter(live))
            if (a !== b && a.row === b.row) expect(a.end <= b.start || b.end <= a.start).toBe(true)
    },
  )

  it('caching: everything runs, then nothing, then only the edited task', () => {
    expect(caching.steps.map((s) => named(caching, s))).toEqual([
      ['ui#build', 'web#build', 'admin#build', 'api#build'],
      [],
      ['api#build'],
    ])
    for (const s of caching.steps)
      for (const r of [1, 2]) {
        const dep = s.bars.find((b) => live(b) && b.row === r)!
        expect(dep.start).toBeGreaterThanOrEqual(s.bars.find((b) => live(b) && b.row === 0)!.end)
      }
  })

  it('critical path: the same tasks, the chain in order, and the run ends sooner', () => {
    const [none, known] = criticalPath.steps
    const labels = (s: Step) => s.bars.map((b) => b.label ?? '').sort((a, b) => a.localeCompare(b))
    expect(labels(known!)).toEqual(labels(none!))
    for (const s of criticalPath.steps) {
      const chain = s.bars.filter((b) => b.kind === 'focus').sort((a, b) => a.start - b.start)
      expect(chain.map((b) => b.label)).toEqual(['ui#build', 'web#build', 'web#e2e'])
      for (let i = 1; i < chain.length; i++)
        expect(chain[i]!.start).toBeGreaterThanOrEqual(chain[i - 1]!.end)
    }
    expect(ends(known!)).toBeLessThan(ends(none!))
  })

  it('watch: a save reruns only what the file reaches', () => {
    const fresh = (s: Step) =>
      s.bars.filter((b) => b.kind === 'focus').map((b) => watch.rows[b.row])
    expect(fresh(watch.steps[1]!)).toEqual(['ui#build', 'web#build'])
    expect(fresh(watch.steps[2]!)).toEqual(['api#build'])
  })

  it('draws a live bar only once the playhead reaches it', () => {
    const step = caching.steps[0]!
    expect(laneHtml(caching, step, 1, 1)).toContain('data-off')
    expect(laneHtml(caching, step, 1, ends(step))).not.toContain('data-off')
  })
})
