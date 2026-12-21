// A `*`-only pattern compiled to `.*` per star backtracked exponentially on a
// long name: an env pattern with seven stars over a 120-character variable
// took 83 s (turborepo#15436 fixed the same in Turbo's env wildcards).
import { afterEach, describe, expect, it } from 'bun:test'
import { compileTaskPattern, expandEnvNames, forgetEnvMatches } from '../src/util/index.js'
import { compileNameGlob } from '../src/workspace/filter.js'
import { externalSelects } from '../src/workspace/external.js'
import { cpuClock } from './helpers/cpu-clock.js'

const stars = `${'A*'.repeat(9)}B`
const long = 'A'.repeat(120)

describe('a *-only pattern stays linear on a long name', () => {
  const saved = process.env[long]
  afterEach(() => {
    if (saved === undefined) delete process.env[long]
    forgetEnvMatches()
  })

  it('env names', () => {
    process.env[long] = '1'
    process.env[`${long}B`] = '1'
    forgetEnvMatches()
    const cpu = cpuClock()
    expect(expandEnvNames([stars])).toEqual([`${long}B`])
    expect(cpu()).toBeLessThan(200)
    delete process.env[`${long}B`]
  })

  it('task, project and package names', () => {
    const cpu = cpuClock()
    expect(compileTaskPattern(stars).test(long)).toBe(false)
    expect(compileTaskPattern(stars).test(`${long}B`)).toBe(true)
    expect(compileNameGlob(stars).test(long)).toBe(false)
    expect(compileNameGlob(stars).test(`${long}B`)).toBe(true)
    expect(externalSelects([stars], long)).toBe(false)
    expect(externalSelects([stars], `${long}B`)).toBe(true)
    expect(cpu()).toBeLessThan(200)
  })

  it('matches as the RegExp did', () => {
    const cases: Array<[string, string, boolean]> = [
      ['build.*', 'build.bun', true],
      ['build.*', 'build', false],
      ['*', '', true],
      ['a*b*c', 'abc', true],
      ['a*b*c', 'aXbYc', true],
      ['a*b*c', 'acb', false],
      ['*ab', 'aab', true],
      ['ab*ab', 'ab', false],
      ['ab*ab', 'abab', true],
      ['@types/*', '@types/node', true],
      ['x.y', 'xzy', false],
      ['a**b', 'ab', true],
    ]
    for (const [p, s, want] of cases) {
      expect([p, s, compileTaskPattern(p).test(s)]).toEqual([p, s, want])
      expect([p, s, compileNameGlob(p).test(s)]).toEqual([p, s, want])
      expect([p, s, externalSelects([p], s)]).toEqual([p, s, want])
    }
  })
})
