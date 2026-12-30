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

it.each([
  ['asks !asks +asks', '1123 1133 - rm'],
  ['finds !asks +asks', '1223 1233 b= rm'],
  ['finds !asks +finds', '2 1 2 1 rm'],
  ['asks records +asks', '1213 2132 - 2212+a= 3131+a= rm'],
  ['reads !reads +reads', '1123 1133 rm'],
  ['defines !defines +defines', '1123 1133 rm'],
])('a file beside the config or a variable moves a page: %s, %s', days, TIMEOUT)

it.each([
  ['asks !asks +asks', '1123 a= a= -saved'],
  ['copies copies asks', '1233 v - v -saved'],
  ['copies !asks +copies', '1123 v - v -saved'],
])('a changed file beside the config moves none: %s, %s', days, TIMEOUT)

it.each([
  ['finds copies~ +copies~', '1233 1231 -'],
  ['finds !copies~ +copies~', '1233 1231 -'],
  ['finds copies~ +asks~', '1233 1231 - 1233 1231'],
  ['finds finds~ +lists~', '333 1112 -'],
])('a page moves to a first step that finds it there: %s, %s', days, TIMEOUT)

it.each([['finds !lists~ +records~', '1333 3131 3321 2333 b=']])(
  'a step that starts clean clears its record too: %s, %s',
  days,
  TIMEOUT,
)
