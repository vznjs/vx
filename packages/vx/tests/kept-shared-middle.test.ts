// A last step that renames files of one `dist`, and moves over several builds before it.
import { it } from 'bun:test'
import { buildsAfterMoves } from './helpers/filled-dist.js'
import { removeEach, TIMEOUT } from './helpers/kept-shared-dist.js'

removeEach()

it.each([
  [
    'one goes to the first step after a build of nothing new',
    'copies+ records+ records copies~>>',
    '2223 - 1223 - - rm',
  ],
  [
    'one goes from the second step to the first after such a build',
    'copies+ lists+ lists copies+~>>',
    '2222 - 2122 - - rm',
  ],
  [
    'one goes there, back and there again',
    'records+ copies records~>>',
    '2222 2122 2222 2122 - rm -',
  ],
  [
    'one goes there and back, then another goes',
    'records copies records+>>',
    '3322 1322 3322 3312 - - rm -',
  ],
  [
    'one goes there and back, then another to a step that names its files',
    'records+= lists+# lists+>>',
    '2232 2233 2232 1232 - rm -',
  ],
  [
    'two go one after the other to a step behind one never cached',
    'copies+ copies records+ copies+>>',
    '1111 1131 1331 - - rm -',
  ],
  [
    'two go one after the other to a step that starts clean behind such a one',
    'copies+ copies records+~ copies+>>',
    '1111 1131 3131 - - rm -',
  ],
  [
    'one is edited there and back, then two go and one of them comes back',
    'copies+ copies records+',
    '3333 3133+b 3333 1313 1333 - - rm -',
  ],
  [
    'two go there and back around a step never cached, none renamed',
    'copies+ copies records+ copies+',
    '3313 3133 3333+a 3313 - rm -',
  ],
])(
  'no file is gone as %s',
  async (_name, kinds, acts) => {
    await buildsAfterMoves(kinds, acts)
  },
  TIMEOUT,
)
