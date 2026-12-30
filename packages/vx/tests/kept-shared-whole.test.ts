// Before a step runs, its own files in a `dist` others fill too go all or none, its record with them.
import { it } from 'bun:test'
import { buildsAfterMoves } from './helpers/filled-dist.js'
import { removeEach, TIMEOUT } from './helpers/kept-shared-dist.js'

removeEach()

it.each([
  ['one goes to a step that names its files, and back', 'copies~= lists~', '2222 2221 2222'],
  [
    'one goes to a step between two that name theirs',
    'copies+~= lists~ copies+~= copies+~!',
    '1222 2222 -',
  ],
  ['two go one by one to a step that marks every file', 'copies lists~!', '2111 2211 2221'],
  [
    'two go one by one from a step that marks every file',
    'finds+~ lists~ copies!',
    '3322 2322 2222',
  ],
  ['two leave a step in one commit', 'copies+~= records~ finds+~!', '1201 2203 - -'],
  ['two leave a step one by one', 'copies+~= records~ finds+~!', '1231 2231 2233 - -'],
  ['one comes and another leaves', 'copies+~= lists~ copies~!', '2223 2222 1222 - -'],
  ['two go to the last step and to the first', 'finds copies~ lists~!', '3321 3323 1323 -'],
  ['one moves before a step that renames another', 'copies lists~ copies copies>', '0303 0302 - -'],
])(
  'no file is gone where %s',
  async (_name, kinds, acts) => {
    await buildsAfterMoves(kinds, acts)
  },
  TIMEOUT,
)
