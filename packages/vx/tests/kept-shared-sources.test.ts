// Steps of one `dist` whose page or note a later build takes for another's: with no change at all,
// after a file went there and back, or after a step was run alone.
import { it } from 'bun:test'
import { buildsAfterMoves } from './helpers/filled-dist.js'
import { removeEach, TIMEOUT } from './helpers/kept-shared-dist.js'

removeEach()

it.each([
  ['two steps give pages another name', 'copies records~@ copies>>', '3223 - - a - rm -'],
  [
    'two steps give pages another name, the first after a move',
    'copies records~@ copies>>',
    '3323 3223 - c - rm -',
  ],
  [
    'two of four steps give pages another name, after a move to the first',
    'copies copies+ records~@ copies+~>>',
    '3333 3133 - - rm -',
  ],
  [
    'two steps give pages another name, the first cached in some builds',
    'copies records+~@ copies>> / copies records~@ copies>>',
    '3223 set - set - rm set -',
  ],
  [
    'a file is edited that went there and back under a banner',
    'copies+ lists!',
    '2112 2111 2112+b - d - - rm - -',
  ],
  [
    'the middle step is cached no more after a file moved to it',
    'finds+~ records+ copies+~>> / finds+~ records copies+~>>',
    '3333 3233 set - - rm - -',
  ],
  [
    'the last step starts clean from now on after two files moved',
    'copies+ lists lists>> / copies+ lists lists~>>',
    '3333 3332 3132 set - - rm - -',
  ],
  [
    'the first step is run alone after a file moved to it',
    'copies+ records copies+>>',
    '2222 2122 one - rm -',
  ],
  [
    'a file moves and only its new step is run',
    'copies+ records+ copies+~>>',
    '2222 2122+one - rm -',
  ],
  [
    'a file moves to the second step and the first is run alone after an edit',
    'records+ lists records+~>>',
    '3311 3211 d+one - rm -',
  ],
])(
  'no file is gone or old as %s',
  async (_name, kinds, acts) => {
    await buildsAfterMoves(kinds, acts)
  },
  TIMEOUT,
)
