// A setting of one step of a `dist` changes, and the last step gives files another name.
import { it } from 'bun:test'
import { buildsAfterMoves } from './helpers/filled-dist.js'
import { removeEach, TIMEOUT } from './helpers/kept-shared-dist.js'

removeEach()

it.each([
  [
    'the first step is cached from now on',
    'records copies+~>> / records+ copies+~>>',
    '1111 - set - - rm - -',
  ],
  [
    'the first step is cached from now on, the last one never',
    'lists copies~>> / lists+ copies~>>',
    '1111 - set - a - rm - -',
  ],
  [
    'the middle step is cached from now on',
    'records records copies+~>> / records records+ copies+~>>',
    '1221 - set - - rm - -',
  ],
  [
    'the first step keeps its files from now on',
    'records~ copies+~>> / records copies+~>>',
    '1111 set - - rm - -',
  ],
])(
  'no file is gone as %s',
  async (_name, kinds, acts) => {
    await buildsAfterMoves(kinds, acts)
  },
  TIMEOUT,
)
