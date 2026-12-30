// Pages that move between cached and uncached steps of one `dist`, some with a record, and the builds after.
import { it } from 'bun:test'
import { buildsAfterMoves } from './helpers/filled-dist.js'
import { removeEach, TIMEOUT } from './helpers/kept-shared-dist.js'

removeEach()

it.each([
  ['finds+ dates+~', '1122 1222+b - - rm'],
  ['finds+ finds+ dates+~', '1231 1331+b - - rm'],
  ['copies+ finds+~ copies+', '3311 3321 - 3323 - rm'],
  ['copies copies+~ records+', '3322 3332 3232 - rm'],
  ['finds copies+', '2212 2222+rm 2212 - - rm'],
  ['finds+ records+~ records~', '3322 3122+one+3132 - - - -'],
  ['finds+ finds+~ records+', '1323 1223 a -+saved'],
  ['copies+~ copies+~ records~', '2213 1213 3213 3313 3213 - -'],
  ['finds+ finds~ records+', '3122 2122 - c'],
  ['records+~ records~ finds+~', '3332 3132 2332 -'],
  ['copies+ dates+~', '2111 2221 - b - rm'],
  // On workers, but for the last ones.
  ['finds records~ copies~', '1313+far 1311 here - -'],
  ['finds copies finds~', '3311+far 3331 3311+here'],
])('no page is lost or old in the builds after a move: %s, %s', buildsAfterMoves, TIMEOUT)
