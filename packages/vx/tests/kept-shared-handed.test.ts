// Pages whose making moves twice, among steps that find, copy or record them.
import { it } from 'bun:test'
import { removeEach, TIMEOUT } from './helpers/kept-shared-dist.js'
import { days } from './helpers/moving-pages.js'

removeEach()

it.each([
  ['copies copies', '3123 3133 --force mid'],
  ['records !records +records', '2312 2313 --force 2333'],
  ['finds records', '1333 1233 1213'],
  ['records copies', '1223 >132 1213 >312 -'],
  ['records !records +records', '1113 1133 - 3133 b= 3123'],
  ['copies records', '1133 3133 forget -'],
  ['records copies', '1223 1233 forget'],
  ['copies copies', '1212 3212 - rm forget c='],
])('no page is lost as its making moves twice: %s, %s', days, TIMEOUT)

it.each([
  ['copies copies lists', '1123 3123 - b= - -saved'],
  ['copies copies lists', '1123 3123 - b= - 3323 - b= -saved'],
])('all is saved again after a page moved: %s, %s', days, TIMEOUT)
