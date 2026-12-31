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
  ['two change steps and one of them goes back', 'copies~= lists~ lists~!', '1131 3121 2121 - -'],
  [
    'two move one after the other between four steps',
    'copies+~= copies+~= lists~ copies+~!',
    '2412 3412 3422 - -',
  ],
  [
    'one leaves a step that no step names files of',
    'copies~= copies~= lists~ copies+~!',
    '3333 3331 - -',
  ],
  ['two leave the third of four steps', 'copies~= lists+~= lists~ finds+~!', '3223 3221 2221 - -'],
  ['one is edited and moves in one commit', 'copies dates+ dates+~!', '2311 a+3311 - -'],
  ['one goes to a step that goes by dates', 'dates= copies~= dates= copies~!', '4422 4122 - -'],
  [
    'one leaves a step that goes by dates and another comes',
    'dates= dates+~= records+~!',
    '2132 2131 3131 - -',
  ],
  ['three move one after the other', 'dates= copies+~= copies+~!', '1233 3233 3232 3212 - -'],
  [
    'one leaves the last step and another comes back to it',
    'dates= copies copies= dates~!',
    '4441 1441 1421 - -',
  ],
  [
    'one is edited and a later build moves another',
    'dates+= dates+~= dates finds+~!',
    '4433 b 1433 - -',
  ],
])(
  'no file is gone where %s',
  async (_name, kinds, acts) => {
    await buildsAfterMoves(kinds, acts)
  },
  TIMEOUT,
)
