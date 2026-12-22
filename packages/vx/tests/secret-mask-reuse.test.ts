// Every task of a run asks for the mask of the same values: built once,
// not a sort and a RegExp per task (2026-11-03). Values are read each call.

import { expect, it } from 'bun:test'
import { holdSecret, ProcessSecrets, secretMask } from '../src/util/index.js'

it('the same values reuse one mask; a changed value builds its own', () => {
  const env: Record<string, string> = { API_TOKEN: 'tok-111111', DB_URL: 'pg://u:pw-222222@db/x' }
  const first = secretMask([env])
  expect(secretMask([{ ...env }])).toBe(first)
  env['API_TOKEN'] = 'tok-333333'
  const changed = secretMask([env])
  expect(changed).not.toBe(first)
  expect(changed?.mask('tok-111111 tok-333333 pw-222222')).toBe('tok-111111 *** ***')
})

it('ProcessSecrets finds the secret variables once and reads their values for each mask', () => {
  process.env['ONCE_TOKEN'] = 'tok-444444'
  process.env['ONCE_URL'] = 'pg://u:pw-555555@db/x'
  process.env['ONCE_PLAIN'] = 'word-666666'
  try {
    const own = new ProcessSecrets()
    expect(secretMask([own])).toBe(secretMask([process.env]))
    // Added since: another run's to find.
    process.env['ONCE_LATER_TOKEN'] = 'tok-777777'
    holdSecret('held-888888')
    const mask = secretMask([own, { D_TOKEN: 'tok-999999' }], ['ONCE_PLAIN'])
    expect(
      mask?.mask('tok-444444 pw-555555 word-666666 tok-777777 held-888888 tok-999999').split(' '),
    ).toEqual(['***', '***', '***', 'tok-777777', '***', '***'])
    // Renewed mid-run by a plugin: the new value is masked.
    process.env['ONCE_TOKEN'] = 'tok-000000'
    expect(secretMask([own])?.mask('tok-000000')).toBe('***')
  } finally {
    for (const n of ['ONCE_TOKEN', 'ONCE_URL', 'ONCE_PLAIN', 'ONCE_LATER_TOKEN'])
      delete process.env[n]
  }
})
