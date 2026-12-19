import { describe, expect, it } from 'bun:test'
import { box, edgeState, runEnd, stageHeight } from '../src/components/motion/graph.js'
import { barPct, cacheFlow, cachingRuns } from '../src/components/motion/result.js'
import {
  affected,
  caching,
  criticalPath,
  dependsRun,
  dteSpread,
  inputsKey,
  remoteCacheRun,
  sandboxReads,
  watch,
} from '../src/components/motion/stories.js'
import {
  ends,
  labelFit,
  laneHtml,
  live,
  type Step,
  type Story,
} from '../src/components/motion/story.js'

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

describe('graph stories', () => {
  it('runs each task only after what it waits for', () => {
    const at = (id: string) => dependsRun.nodes.find((n) => n.id === id)!
    for (const [from, to] of dependsRun.edges)
      expect(at(to).start!).toBeGreaterThanOrEqual(at(from).end!)
    expect(runEnd(dependsRun)).toBeLessThanOrEqual(dependsRun.axis.end)
    expect(dependsRun.steps.at(-1)!.metric).toBe(`${runEnd(dependsRun).toFixed(1)} s`)
  })

  it('affected reaches the changed project and what uses it, never more', () => {
    const last = affected.steps.at(-1)!.states!
    const reached = new Set(['ui'])
    for (const [from, to] of affected.edges) if (reached.has(from)) reached.add(to)
    for (const n of affected.nodes) expect(last[n.id] !== 'skipped').toBe(reached.has(n.id))
  })

  it('keeps every node inside the stage in both views', () => {
    for (const s of [dependsRun, affected, inputsKey, sandboxReads])
      for (const n of s.nodes)
        for (const view of ['graph', 'run'] as const) {
          const b = box(s, n, view)
          expect(b.left).toBeGreaterThanOrEqual(0)
          expect(b.left + b.width).toBeLessThanOrEqual(100.001)
          expect(b.top + b.height).toBeLessThanOrEqual(stageHeight(s))
        }
  })
})

describe('inputs and sandbox stories', () => {
  it('the key is the same on the run that restores', () => {
    const [, key, first, again] = inputsKey.steps
    expect(first!.metric).toBe(key!.metric)
    expect(again!.metric).toBe(key!.metric)
    expect(again!.notes?.['dist/index.js']).toBe('from cache')
    expect(again!.states?.['vite build']).toBe('skipped')
  })
  it('the sandbox refuses only what was not granted, then the fix grants it', () => {
    const [grant, run, fix] = sandboxReads.steps
    expect(grant!.states?.['src/']).toBe('changed')
    const refused = Object.entries(run!.states ?? {}).filter(
      ([id, s]) => s === 'blocked' && id !== 'vite build',
    )
    expect(String(refused.length)).toBe(run!.metric)
    for (const [id] of refused) expect(fix!.states?.[id]).toBe('changed')
  })
  it('a blocked edge leaves a refused file; a granted read stays lit', () => {
    const run = sandboxReads.steps[1]!
    expect(edgeState(run, 'package.json', 'vite build')).toBe('blocked')
    expect(edgeState(run, 'src/', 'vite build')).toBe('lit')
  })
})

describe('distributed task execution story', () => {
  const chain = (s: Step) => s.bars.filter((b) => b.kind === 'focus')
  it('workers end the run with the longest chain plus one startup', () => {
    const [one, two] = dteSpread.steps
    const length = chain(one!).reduce((n, b) => n + b.end - b.start, 0)
    const startup = Math.max(...two!.bars.filter((b) => b.kind === 'start').map((b) => b.end))
    expect(Math.max(...two!.bars.filter(live).map((b) => b.end))).toBe(length + startup)
    expect(two!.saved?.to).toBe(Math.max(...one!.bars.filter(live).map((b) => b.end)))
  })
  it('a run with every result cached starts no worker', () => {
    const last = dteSpread.steps.at(-1)!
    expect(last.bars.every((b) => b.row === 0 && b.kind === 'hit')).toBe(true)
  })
})

describe('bar labels', () => {
  it('a step names all its bars or none, where they fit whole', () => {
    expect(labelFit(dteSpread, dteSpread.steps[1]!)).toBe('wide')
    expect(labelFit(criticalPath, criticalPath.steps[1]!)).toBe('wide')
    const tight = {
      ...dteSpread.steps[1]!,
      bars: [{ row: 2, start: 1, end: 2, kind: 'run' as const, label: 'api#build' }],
    }
    expect(labelFit(dteSpread, tight)).toBe('none')
    expect(laneHtml(dteSpread, tight, 2, 20)).not.toContain('api#build')
  })
})

describe('run results', () => {
  it('cachingRuns share one scale, and a bar never passes it', () => {
    const scale = Math.max(...cachingRuns.map((r) => r.ms))
    for (const r of cachingRuns) {
      expect(r.scale).toBe(scale)
      expect(Number.parseFloat(barPct(r))).toBeLessThanOrEqual(100)
    }
  })

  it('a skipped tool never writes, and only a cache step copies back', () => {
    for (const r of cachingRuns) {
      if (r.run.state === 'skipped') expect(r.out.state).not.toBe('written')
      if (r.out.state === 'copied') expect(cacheFlow(r)).toBe('restore')
      expect(r.label).toContain(r.outcome)
      expect(r.label).toContain(`${r.ms} ms`)
    }
  })
})
