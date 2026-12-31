// Files of one `dist` that its last step renames, as one moves between the steps before it.
import { it } from 'bun:test'
import { buildsAfterMoves } from './helpers/filled-dist.js'
import { removeEach, TIMEOUT } from './helpers/kept-shared-dist.js'

removeEach()

it.each([
  ['goes to the second step', 'records+ copies+ records+~ copies+~>>', '3333 3233 - - - rm'],
  [
    'goes to the second step, from one that keeps its files',
    'records+ copies+ records+ copies+~>>',
    '3333 3233 - - - rm',
  ],
  [
    'goes to the second step, before one never cached',
    'records+ copies+ records+ copies~>>',
    '3333 wait+3233 - - - rm',
  ],
  [
    'goes to the second step, which gives one back',
    'lists+ records+ records+ lists+~>>',
    '3334 2334+d 3234 - - rm',
  ],
  [
    'goes to the third step, which keeps its files',
    'lists+ lists+ records+ records+>>',
    '3331 wait+3333 - - rm',
  ],
  [
    'goes to the second of five steps',
    'lists+ copies+ records~ records~ records+~>>',
    '4444 wait+4244 - - - rm',
  ],
  [
    'goes to the third step, and one more to the last',
    'lists+ records+~ copies~ finds+~>>',
    '2321 2323 2343 - - - rm',
  ],
])(
  'renamed files stay behind several steps as another %s',
  async (_name, kinds, acts) => {
    await buildsAfterMoves(kinds, acts)
  },
  TIMEOUT,
)

it.each([
  ['cached steps', 'copies+~ records+~ records+#!'],
  ['the last never cached', 'copies+~ records+~ records#!'],
])(
  'a file goes to a banner step whose script is built before the lock, %s',
  async (_name, kinds) => {
    await buildsAfterMoves(kinds, '2133 unlocked3133 3133 - - rm')
  },
  TIMEOUT,
)
