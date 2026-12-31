// A setting of one step of a `dist` changes, one leaves the config and comes back, or two change places.
import { it } from 'bun:test'
import { buildsAfterMoves } from './helpers/filled-dist.js'
import { removeEach, TIMEOUT } from './helpers/kept-shared-dist.js'

removeEach()

it.each([
  [
    'the first step is cached from now on',
    'records copies+~>> / records+ copies+~>>',
    '1111 - set - - rm - -',
  ],
  [
    'the first step is cached from now on, the last one never',
    'lists copies~>> / lists+ copies~>>',
    '1111 - set - a - rm - -',
  ],
  [
    'the middle step is cached from now on',
    'records records copies+~>> / records records+ copies+~>>',
    '1221 - set - - rm - -',
  ],
  [
    'the first step keeps its files from now on',
    'records~ copies+~>> / records copies+~>>',
    '1111 set - - rm - -',
  ],
  [
    'the first step leaves the config and comes back two builds later',
    'finds+ copies+ copies+~! / - copies+ copies+~!',
    '3321 3323+set - set - - rm - -',
  ],
  [
    'the middle step gives its file to the last, leaves and comes back',
    'copies+ copies+~ lists! / copies+ - lists!',
    '3312 3313+set set - - rm - -',
  ],
  [
    'the middle step is cached from now on, a file went there and back before',
    'lists~ finds lists+~! / lists finds lists+~! / lists finds+ lists+~!',
    '1132 set 1232 1132 set - - rm - -',
  ],
  [
    'two steps leave, a file goes to the last, and one comes back',
    'copies+ copies+ lists / - - lists / - copies+ lists',
    '1333 3333+set set - rm - -',
  ],
  [
    'two steps leave, a file goes to the last, and the first comes back',
    'copies+ copies+ lists / - - lists / copies+ - lists',
    '3332 3333+set set - rm - -',
  ],
  [
    'two steps leave, two files go to the last, which starts clean, and one comes back',
    'lists~ finds+ records / - - records / - finds+ records',
    '2211 3333+set set - rm - -',
  ],
  [
    'a file goes to the first step, which starts clean, then the second comes before it',
    'lists+~ copies copies / 213:lists+~ copies copies',
    '3333 3133 set - rm - -',
  ],
  [
    'the first two change places before one that gives pages another name',
    'records~ copies+ copies+~>> / 213:records~ copies+ copies+~>>',
    '1111 set - rm - -',
  ],
  [
    'they do so with an edit, the first cached',
    'finds+ lists copies+~>> / 213:finds+ lists copies+~>>',
    '2222 b+set - - rm - -',
  ],
])(
  'no file is gone as %s',
  async (_name, kinds, acts) => {
    await buildsAfterMoves(kinds, acts)
  },
  TIMEOUT,
)
