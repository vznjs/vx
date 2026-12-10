// `inputs.external` patterns read as `inputs.tasks` does: in order, last
// match wins, `!` excludes, and `*` matches any characters, a scope's `/`
// too. Omitted selects every name; `[]` none.
import { expect, it } from 'bun:test'
import { deadExternal, externalSelects } from '../src/workspace/index.js'
import { validateExternal } from '../src/workspace/external.js'

const NAMES = ['react', 'react-dom', '@types/node', '@types/react', 'lodash']
const pick = (p: readonly string[] | undefined) => NAMES.filter((n) => externalSelects(p, n))

it('selects in order, last match wins', () => {
  expect(pick(undefined)).toEqual(NAMES)
  expect(pick([])).toEqual([])
  expect(pick(['*'])).toEqual(NAMES)
  expect(pick(['*', '!lodash'])).toEqual(['react', 'react-dom', '@types/node', '@types/react'])
  expect(pick(['@types/*', '!@types/node'])).toEqual(['@types/react'])
  expect(pick(['react*'])).toEqual(['react', 'react-dom'])
  expect(pick(['*', '!@types/*', '@types/react'])).toEqual([
    'react',
    'react-dom',
    '@types/react',
    'lodash',
  ])
  // A regex character in a name is a literal.
  expect(externalSelects(['a.b'], 'axb')).toBe(false)
})

it('names the entries that do nothing over the declared names', () => {
  expect(deadExternal(['react', 'nope'], NAMES)).toEqual(['nope'])
  expect(deadExternal(['react', '!lodash'], NAMES)).toEqual(['!lodash'])
  expect(deadExternal(['*', '!lodash', '@types/*', '@vue/*'], NAMES)).toEqual([])
})

it('refuses a malformed list at load', () => {
  const bad = (v: unknown) => () => validateExternal(v, 'tasks.t')
  expect(bad('react')).toThrow('must be an array of dependency names')
  expect(bad(['!react'])).toThrow('comes first, so it takes back nothing')
  expect(bad(['react', 'react'])).toThrow('listed twice')
  for (const v of ['', ' a', './x', '/x', '../x', 'a=b', '!!a'])
    expect(bad(['*', v])).toThrow('is no dependency name')
  expect(bad(['re?ct'])).toThrow('`*` is the only wildcard')
  expect(bad(['*', '!lodash', '@types/*'])).not.toThrow()
})
