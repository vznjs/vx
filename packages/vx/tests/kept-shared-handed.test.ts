// Pages whose making moves twice, among steps that find, copy or record them.
import { rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { build, change, start } from './helpers/joined-steps.js'
import { app, holds, removeEach, root, TIMEOUT } from './helpers/kept-shared-dist.js'
import { days } from './helpers/moving-pages.js'
import { lib, step } from './helpers/recorded-steps.js'
import { runsOnWorker } from './helpers/runs-elsewhere.js'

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

/** Steps that fill `dist`, and which makes a, b, c and d: `+` cached, `~` starts clean, `dates` goes by the date. */
function filled(kinds: string, who: string): string {
  const names = kinds.split(' ')
  return names
    .map((kind, i) => {
      const z = `dist/z${i}`
      const mark = kind.startsWith('copies') ? `echo > ${z}` : `[ -e ${z} ] || echo > ${z}`
      const its = ['a', 'b', 'c', 'd'].filter((_p, n) => who[n] === String(i + 1)).join(' ')
      const there = kind.startsWith('dates')
        ? '[ -e dist/$f ] && [ ! lib/$f -nt dist/$f ]'
        : kind.startsWith('records')
          ? `cmp -s lib/$f dist/.r/${i}/$f`
          : kind.startsWith('finds')
            ? 'cmp -s lib/$f dist/$f'
            : 'false'
      const noted = kind.startsWith('records') ? `; cp lib/$f dist/.r/${i}/$f` : ''
      const command = `mkdir -p dist/.r/${kind.startsWith('records') ? i : ''}; ${mark}; for f in ${its}; do ${there} || { cp lib/$f dist/$f${noted}; }; done`
      const after = i === 0 ? '' : `dependsOn: ['s${i}'], `
      const task = step(`s${i + 1}`, command, "'lib/**'", `${after}cache: ${kind.includes('+')}`)
      return kind.includes('~') ? task.replace(', clean: false', '') : task
    })
    .join(', ')
}

it.each([
  ['finds+ dates+~', '1122 1222+b - - rm'],
  ['finds+ finds+ dates+~', '1231 1331+b - - rm'],
  ['copies+ finds+~ copies+', '3311 3321 - 3323 - rm'],
  ['copies copies+~ records+', '3322 3332 3232 - rm'],
  ['finds copies+', '2212 2222+rm 2212 - - rm'],
  // On workers, but for the last ones.
  ['finds records~ copies~', '1313+far 1311 here - -'],
])(
  'no page is lost or old in the builds after a move: %s, %s',
  async (kinds, acts) => {
    const pages = ['a', 'b', 'c', 'd']
    const text = Object.fromEntries(pages.map((p) => [p, p]))
    for (const [n, words] of acts.split(' ').entries()) {
      for (const act of words.split('+')) {
        if (act === 'far') await runsOnWorker()
        else if (act === 'here') await writeFile(path.join(root, '.vx/here'), '')
        else if (act === 'rm') await rm(path.join(app, 'dist'), { recursive: true })
        else if (act.length === 1 && act !== '-') await lib(act, (text[act] = `${act}${n}`))
        else if (n === 0) {
          await start(filled(kinds, act))
          for (const f of pages) await lib(f, f)
        } else if (act !== '-') await change(filled(kinds, act))
      }
      await build(`s${kinds.split(' ').length}`)
      expect(
        pages.map((f) => holds(f)),
        `${n} ${words}`,
      ).toEqual(pages.map((f) => text[f]!))
    }
  },
  TIMEOUT,
)
