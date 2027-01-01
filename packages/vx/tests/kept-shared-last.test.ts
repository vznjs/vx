// The second half of `kept-shared-taken.test.ts`: one file ran twice a shard's time.
import { it } from 'bun:test'
import { buildsAfterMoves } from './helpers/filled-dist.js'
import { removeEach, TIMEOUT } from './helpers/kept-shared-dist.js'

removeEach()

it.each([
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
