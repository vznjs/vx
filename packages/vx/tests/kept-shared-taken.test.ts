// Files that move between steps of one `dist` whose last step renames or marks what the others made.
import { it } from 'bun:test'
import { buildsAfterMoves } from './helpers/filled-dist.js'
import { removeEach, TIMEOUT } from './helpers/kept-shared-dist.js'

removeEach()

it.each([
  [
    'goes to the first step, and back, and there again',
    'copies copies~ lists^~>>',
    '3333 3133 3333 3133 - -',
  ],
  ['goes to the first step, all cached', 'finds+ lists^+ lists^+~>>', '2222 2122 - - rm'],
  [
    'goes to the second step, and one more to the last',
    'lists+~ copies~# lists lists+~>>',
    '2344 2342 4342 - - rm',
  ],
  ['moves, and one more goes back', 'records+# lists^+ finds~>>', '2211 2221 1111 2211 - - rm'],
  ['is edited, behind a step that copies', 'copies+ records+ records~>>', '2221 2221+c - rm -'],
  [
    'goes to the first step, all cached, with a record',
    'copies+ records+ records~>>',
    '2221 2121 - - rm',
  ],
  ['leaves a step that starts clean', 'copies+ records+~ copies~>>', '2221 2121 - -'],
  ['goes to that last step', 'copies+~ records+ copies+~>>', '2232 2332 - -'],
  ['goes to a step with a record', 'finds+ records lists+~>>', '1121 2121 - - rm -'],
  ['goes to the first step, not cached', 'lists records+ records~>>', '2211 1211 - - rm'],
  ['goes from an uncached step to a cached one', 'copies records+~ copies+~>>', '1123 1223 - - rm'],
  [
    'changes places with one more, both by a list or a record',
    'lists records~ lists+~>>',
    '3322 2332 3322+a 3332 - - rm',
  ],
  [
    'goes to the renaming step, from one that leaves its files',
    'lists finds+~ lists+~>>',
    '1332 1333 - - rm',
  ],
  [
    'goes to the first step, before two that start clean',
    'copies records+~ records+~>>',
    '2222 2122 - - rm',
  ],
  [
    'goes to the first step, before two that keep theirs',
    'copies records+ records+>>',
    '2221 2121 - - rm',
  ],
  ['goes to a step that names its files', 'lists~= records~ records+~>>', '2222 2122 - - rm'],
  ['goes to that last step, beside its record', 'copies+ copies records~>>', '2121 2123 - - rm'],
])(
  'renamed files stay as another %s',
  async (_name, kinds, acts) => {
    await buildsAfterMoves(kinds, acts)
  },
  TIMEOUT,
)
