// A task asks which changed files git holds under its own project. Each task
// filtered every changed file of the workspace: 1,200 tasks over 12,000
// changed files took 0.3 s of vx's own time.
import { describe, expect, it } from 'bun:test'
import { changedNames } from '../src/cache/index.js'

describe('changedNames', () => {
  const staged = new Map(['/w/b/x', '/w/a/y', '/w/a-b/z', '/w/a/d/x', '/w/a0'].map((p) => [p, 'o']))

  it('gives every path in order', () => {
    expect(changedNames(staged)).toEqual(['/w/a-b/z', '/w/a/d/x', '/w/a/y', '/w/a0', '/w/b/x'])
  })

  it('gives a folder only its own paths, not a name that begins like it', () => {
    expect(changedNames(staged, '/w/a/')).toEqual(['/w/a/d/x', '/w/a/y'])
    expect(changedNames(staged, '/w/c/')).toEqual([])
  })

  it('walks the map once, however many projects ask', () => {
    let walks = 0
    const counted = new (class extends Map<string, string> {
      override keys() {
        walks++
        return super.keys()
      }
    })(staged)
    for (let i = 0; i < 100; i++) changedNames(counted, `/w/p${i}/`)
    expect(walks).toBe(1)
  })
})
