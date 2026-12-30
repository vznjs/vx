// A page's making moves from a cached step to an uncached one that writes what its record lacks.
import { it } from 'bun:test'
import { removeEach, TIMEOUT } from './helpers/kept-shared-dist.js'
import { days } from './helpers/moving-pages.js'

removeEach()

it.each([
  ['copies !records', '1123 1121+b= a= 1221+b= -'],
  ['copies !records', '1123 1121+b= a= 1221+b=! -'],
  ['copies !records', '1123 1121+b= a= 1221+b=. -'],
  ['copies !records', '1123 >213 >231 1133+c= >213 rm -'],
  ['records copies', '1223 1213+b= 1233 c= -'],
  ['records copies', '122 121+b= 123 c= -'],
  ['records copies', '1223 1233+d= 1333+a= 1323+a= - c= rm -'],
  ['copies copies', '1123 3123+b= 3133 rm 3123 - b='],
  ['copies copies', '1123 1323+c= rm 3323+d= 3322+d='],
  ['copies copies', '1123 1323+d= 2323 >132 1323+d= >312'],
  ['copies copies', '1123 1323 rm >132 >312 - -'],
  ['records copies', '1112 - - c= - 1111+c= 1111 1113+d= d= rm rm -'],
  ['records records', '3212 3232 3332 3132 rm - 3232 3332 b= rm -'],
])('no page given to an uncached step is lost or old after a hit: %s, %s', days, TIMEOUT)
