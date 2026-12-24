// CacheSim's model (src/components/play/model/cache-sim.ts): the story
// workspace's cache behaves as vx's does.

import { describe, expect, it } from 'bun:test'
import { formatSummarySection } from '../node_modules/@vzn/vx/src/report/summary.js'
import {
  deleteWebDist,
  emptyState,
  run,
  summary,
  terminalHtml,
  toggle,
  type RunResult,
  type State,
} from '../src/components/play/model/cache-sim.js'

const by = (r: RunResult) => Object.fromEntries(r.results.map((x) => [x.spec.id, x]))
const outcomes = (r: RunResult) => Object.fromEntries(r.results.map((x) => [x.spec.id, x.outcome]))

function warm(): State {
  const s = emptyState()
  run(s, 'build')
  run(s, 'test')
  run(s, 'build')
  return s
}

describe('first and second run', () => {
  it('misses everything on an empty cache, then is up to date', () => {
    const s = emptyState()
    const first = run(s, 'build')
    expect(Object.values(outcomes(first))).toEqual(['miss', 'miss', 'miss', 'miss'])
    expect(first.results[0]!.verdict).toContain('first recorded run')
    const second = run(s, 'build')
    expect(Object.values(outcomes(second))).toEqual([
      'up-to-date',
      'up-to-date',
      'up-to-date',
      'up-to-date',
    ])
    expect(second.results[0]!.verdict).toBe(
      'cache key unchanged — this run was served from cache, nothing re-ran',
    )
  })
})

describe('what moves a key', () => {
  it('an input of ui misses ui, web and admin, through the upstream key', () => {
    const s = warm()
    toggle(s, 'uiSrc')
    const r = by(run(s, 'build'))
    expect(r['@demo/ui#build']!.outcome).toBe('miss')
    expect(r['@demo/ui#build']!.verdict).toBe('cache key changed: file packages/ui/src/index.ts')
    for (const id of ['@demo/web#build', '@demo/admin#build']) {
      expect(r[id]!.outcome).toBe('miss')
      expect(r[id]!.verdict).toBe('cache key changed: upstream @demo/ui#build')
    }
    expect(r['@demo/api#build']!.outcome).toBe('up-to-date')
  })

  it('an input of web misses web only', () => {
    const s = warm()
    toggle(s, 'webSrc')
    expect(outcomes(run(s, 'build'))).toEqual({
      '@demo/ui#build': 'up-to-date',
      '@demo/web#build': 'miss',
      '@demo/admin#build': 'up-to-date',
      '@demo/api#build': 'up-to-date',
    })
  })

  it('an undeclared file, a gitignored file and an undeclared env var move nothing', () => {
    for (const c of ['readme', 'ignored', 'envUndeclared'] as const) {
      const s = warm()
      toggle(s, c)
      const r = run(s, 'build')
      expect(r.results.every((x) => x.outcome === 'up-to-date' && x.key === x.previousKey)).toBe(
        true,
      )
      expect(r.quiet.map((q) => q.change.id)).toEqual([c])
      expect(summary(r)).toContain(c === 'envUndeclared' ? 'inputs.env' : 'packages/ui/')
    }
  })

  it('the evaluated config is in the key: a new command misses, and web follows', () => {
    const s = warm()
    toggle(s, 'command')
    const r = run(s, 'build')
    expect(by(r)['@demo/ui#build']!.verdict).toBe('cache key changed: config')
    expect(by(r)['@demo/web#build']!.outcome).toBe('miss')
    expect(by(r)['@demo/admin#build']!.outcome).toBe('miss')
    expect(by(r)['@demo/api#build']!.outcome).toBe('up-to-date')
  })

  it('a declared env var misses the task that lists it', () => {
    const s = warm()
    toggle(s, 'envDeclared')
    const r = by(run(s, 'build'))
    expect(r['@demo/web#build']!.verdict).toBe('cache key changed: env MODE')
    expect(r['@demo/ui#build']!.outcome).toBe('up-to-date')
    expect(r['@demo/admin#build']!.outcome).toBe('up-to-date')
  })

  it('names the first three moved parts, then a count', () => {
    const s = warm()
    toggle(s, 'webSrc')
    toggle(s, 'envDeclared')
    toggle(s, 'uiSrc')
    toggle(s, 'command')
    expect(by(run(s, 'build'))['@demo/web#build']!.verdict).toBe(
      'cache key changed: file packages/web/src/index.ts, env MODE, upstream @demo/ui#build',
    )
  })

  it("test's ^build folds ui's build key: a ui edit misses web's and admin's tests too", () => {
    const s = warm()
    toggle(s, 'uiSrc')
    const r = run(s, 'test')
    expect(outcomes(r)).toEqual({
      '@demo/ui#build': 'miss',
      '@demo/ui#test': 'miss',
      '@demo/web#test': 'miss',
      '@demo/admin#test': 'miss',
      '@demo/api#test': 'up-to-date',
    })
    expect(by(r)['@demo/web#test']!.verdict).toBe('cache key changed: upstream @demo/ui#build')
  })

  it('a key never folds a task it does not depend on: lint has no dependsOn', () => {
    const s = warm()
    run(s, 'lint')
    toggle(s, 'uiSrc')
    expect(outcomes(run(s, 'lint'))).toEqual({
      '@demo/ui#lint': 'miss',
      '@demo/web#lint': 'up-to-date',
      '@demo/admin#lint': 'up-to-date',
      '@demo/api#lint': 'up-to-date',
    })
  })
})

describe('hits and outputs', () => {
  it('missing outputs under the same key are restored, not rerun', () => {
    const s = warm()
    deleteWebDist(s)
    const r = by(run(s, 'build'))
    expect(r['@demo/web#build']!.outcome).toBe('restored')
    expect(r['@demo/web#build']!.verdict).toContain('cache key unchanged')
    expect(by(run(s, 'build'))['@demo/web#build']!.outcome).toBe('up-to-date')
  })

  it('undoing an edit brings back a stored key: a hit that restores', () => {
    const s = warm()
    const before = by(run(s, 'build'))['@demo/ui#build']!.key
    toggle(s, 'uiSrc')
    run(s, 'build')
    toggle(s, 'uiSrc')
    const r = by(run(s, 'build'))
    expect(r['@demo/ui#build']!.key).toBe(before)
    expect(r['@demo/ui#build']!.outcome).toBe('restored')
    expect(r['@demo/web#build']!.outcome).toBe('restored')
    expect(r['@demo/admin#build']!.outcome).toBe('restored')
    expect(r['@demo/ui#build']!.verdict).toBe('cache key changed: file packages/ui/src/index.ts')
  })

  it('a task with no outputs is up to date on any stored key', () => {
    const s = warm()
    toggle(s, 'uiSrc')
    run(s, 'test')
    toggle(s, 'uiSrc')
    expect(by(run(s, 'test'))['@demo/ui#test']!.outcome).toBe('up-to-date')
  })

  it('prints a row for each task that ran and the summary vx prints', () => {
    const s = emptyState()
    const steps = [
      () => {},
      () => toggle(s, 'webSrc'),
      () => deleteWebDist(s),
      () => {},
      () => {
        deleteWebDist(s)
        toggle(s, 'command')
      },
    ]
    for (const step of steps) {
      step()
      const r = run(s, 'build')
      const text = terminalHtml(r).replace(/<[^>]*>/g, '')
      const of = (o: string) => r.results.filter((x) => x.outcome === o)
      expect(text.split('\n').filter((l) => l.includes(' success  miss '))).toHaveLength(
        of('miss').length,
      )
      const [hits, restored, ran] = [of('up-to-date'), of('restored'), of('miss')].map(
        (l) => l.length,
      ) as [number, number, number]
      const real = formatSummarySection(
        {
          successful: 4,
          failed: 0,
          skipped: 0,
          total: 4,
          upToDate: hits,
          restoredLocal: restored,
          restoredRemote: 0,
          miss: ran,
          saved: ran,
          spread: null,
        } as never,
        1000,
        { enabled: false },
        {
          packageCount: 4,
          workspaceProjectCount: 4,
          remoteCacheEnabled: false,
          cache: {
            local: true,
            localWrite: true,
            remote: false,
            traffic: { inFlight: 0, keys: new Map(), saves: new Map() },
            notDownloaded: () => 0,
          },
        } as never,
      )
      // vx draws a bar beside the label and the counts under it.
      const counts = ['projects', 'tasks', 'cache'].map((label) => {
        const at = real.findIndex((l) => l.startsWith(`  ${label} `))
        return `  ${label.padEnd(8)}  ${real[at + 1]!.trim()}`
      })
      expect(text.split('\n').slice(-3)).toEqual(counts)
    }
  })
})
