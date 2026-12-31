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
    'goes to the third step, and one more to the last',
    'lists+ records+~ copies~ finds+~>>',
    '2321 2323 2343 - - - rm',
  ],
])(
  'renamed files stay behind three steps as another %s',
  async (_name, kinds, acts) => {
    await buildsAfterMoves(kinds, acts)
  },
  TIMEOUT,
)
