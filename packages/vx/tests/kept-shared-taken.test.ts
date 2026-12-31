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
  ['goes to that last step, and one more', 'lists+ copies lists+~>>', '1313 3313 3333 - - - rm'],
  [
    'goes to that last step, from one with a record',
    'records+ records lists+~>>',
    '2313 2333 - - rm',
  ],
  [
    'goes to that last step, and one more, from one that starts clean',
    'lists+~ copies lists+~#>>',
    '1313 3313 3333 - - - rm',
  ],
  [
    'goes to the second step, which starts clean',
    'copies+ lists~ copies+~>>',
    '2213 2223 - - - rm',
  ],
  ['goes to that last step, two not cached', 'copies records+ copies~>>', '2222 2322 - - rm'],
  ['goes to that last step, all cached', 'records+ records+ records+~>>', '2222 2322 - -'],
  ['and one more change places', 'copies+ records+ records~>>', '2323 3223 - - rm'],
  [
    'goes to the first step after an edit',
    'copies+= records+~ finds+>>',
    '2223 2223+b - 1223 - - rm',
  ],
])(
  'renamed files stay as another %s',
  async (_name, kinds, acts) => {
    await buildsAfterMoves(kinds, acts)
  },
  TIMEOUT,
)

it.each([
  [
    'goes to the third step and back to the second, all by a list',
    'lists^+ lists^ lists^!',
    '1133 1123 1323 1123 - - rm',
  ],
  [
    'goes to the first step by the date, and two builds later',
    'dates+ copies~= copies!',
    '1122 1112 - - rm -',
  ],
  ['goes to that last step, all by the date', 'dates+ dates+~= copies!', '1112 1312 - - rm'],
  [
    'goes to that last step, back, and there again',
    'dates+ dates+~= copies!',
    '1112 3112 1112 3112 - - rm',
  ],
  [
    'goes to that last step, and one more later',
    'dates+ dates+~= copies!',
    '1112 3112+b 3132 - - rm',
  ],
  [
    'goes to the second step, and one more later',
    'records~= dates+= records!',
    '1112 2112 2122 - rm -',
  ],
  [
    'goes to the first step, and two are edited',
    'finds~= copies+~ lists^~!',
    '3332 1332 3332+b 3332+c - - rm',
  ],
  [
    'moves twice, each step naming its files',
    'lists^= lists^+ lists^+!',
    '3123 2123 2223 3123+d 3133 - - rm',
  ],
  [
    'goes to the first step under steps that go by the date',
    'dates= dates=# dates= copies+~!',
    '4312 4112 4111 - - rm',
  ],
  [
    'goes back and forth, and one has the name of its script',
    'copies+%# lists^ copies',
    '1322 1312 1322+c 1312 1322 - - rm',
  ],
  [
    'goes to that last step, not cached, with two edits',
    'records+ copies+ records~!',
    '2221 2231+a 2231+d - - rm',
  ],
  [
    'moves twice, and every step is saved again',
    'copies+~= dates+~ copies+!',
    '2122 2222 2221+d - -+saved',
  ],
])(
  'files stay under a last step as another %s',
  async (_name, kinds, acts) => {
    await buildsAfterMoves(kinds, acts)
  },
  TIMEOUT,
)
