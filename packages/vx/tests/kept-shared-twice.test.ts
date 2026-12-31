// Two steps of one `dist` give files another name, one after the other, and a file moves.
import { it } from 'bun:test'
import { buildsAfterMoves } from './helpers/filled-dist.js'
import { removeEach, TIMEOUT } from './helpers/kept-shared-dist.js'

removeEach()

it.each([
  [
    'one goes up beside a page the middle step took',
    'copies records+~> copies+~>>',
    '2122 2112 - - rm -',
  ],
  [
    'one goes to the middle step, every page renamed twice',
    'records records+~< copies+~>>',
    '1111 1211 - - rm -',
  ],
  [
    'one goes to the last step, none after the first cached',
    'lists copies+~< copies~>>',
    '1111 1311 - - rm -',
  ],
  [
    'one goes to the middle step after a build of nothing new',
    'records+ records+ records~< lists+>>',
    '2222 - 2322 - - rm -',
  ],
  [
    'one goes from the middle step, which names all it made itself, to the first',
    'copies+= lists~< copies+>>',
    '2222 2122 - - rm -',
  ],
  [
    'one goes to the first step and both steps after it start clean',
    'lists+= records+~< records~>>',
    '2222 2122 - - rm -',
  ],
  [
    'one goes from the third step, which renames one it made, to the first',
    'copies copies records~<< copies+~>>',
    '3333 3133 - - rm -',
  ],
])(
  'no file is gone as %s',
  async (_name, kinds, acts) => {
    await buildsAfterMoves(kinds, acts)
  },
  TIMEOUT,
)
