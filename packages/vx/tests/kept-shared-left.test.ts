// What a last step made of files it renamed goes only with the files of the step that made those.
import { it } from 'bun:test'
import { buildsAfterMoves } from './helpers/filled-dist.js'
import { removeEach, TIMEOUT } from './helpers/kept-shared-dist.js'

removeEach()

it.each([
  [
    'one goes above a step never cached after a build of nothing new',
    'copies+ lists+~ copies lists+~>>',
    '3333 - 2333 - - rm -',
  ],
  [
    'one goes to a step never cached behind two cached ones',
    'copies+ copies+ lists~ copies+~>>',
    '2233 2333 - - rm -',
  ],
  [
    'one goes down and then another, every step cached',
    'copies+ copies+ records+~ records+~>>',
    '2232 2322 2332 - - rm -',
  ],
  [
    'one goes above a step never cached before one that lists its files',
    'lists+~ lists+~ copies records+~>>',
    '3333 - 3233 - - - - rm -',
  ],
  [
    'one goes up a step and then another, no step cached',
    'records copies~ records~ lists~>>',
    '4444 4344 4342 - - rm -',
  ],
  [
    'one goes down a step and then another up',
    'copies+ records+ records~ records+~>>',
    '2233 2333 2323 - - rm -',
  ],
  [
    'one goes to a step that is saved again two builds later',
    'copies+ lists+~ copies lists~>>',
    '3333 - 2333 - -+saved rm -',
  ],
  [
    'one goes to a step with exact names and then another up',
    'lists records+~ lists+=~ finds~>>',
    '1413 3413 3213 - - rm -',
  ],
])(
  'no file is gone as %s',
  async (_name, kinds, acts) => {
    await buildsAfterMoves(kinds, acts)
  },
  TIMEOUT,
)
