// A page's making moves from a cached step to an uncached one that writes what its record lacks.
import { rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { change, start } from './helpers/joined-steps.js'
import { app, holds, removeEach, root, TIMEOUT } from './helpers/kept-shared-dist.js'
import { lib, step } from './helpers/recorded-steps.js'
import { vx } from './helpers/vx.js'

removeEach()

// Each word but an edit (`c=`), a plain build (`-`), `rm` or an order of the steps (`>132`) tells
// which step makes a, b, c and d from there on; `+` does two at once. `!records`: the second is
// uncached too. A word with `!` fails in `one` first, one with `.` runs `one` alone first.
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
])(
  'no page given to an uncached step is lost or old after a hit: %s, %s',
  async (kinds, acts) => {
    const pages = ['a', 'b', 'c', 'd'].slice(0, acts.indexOf(' '))
    const names = ['one', 'two', 'three']
    const tools = [...kinds.replace('!', '').split(' '), 'records']
    const scripts = async (who: string): Promise<void> => {
      for (const [i, name] of names.entries()) {
        const its = pages.filter((_p, n) => who[n] === String(i + 1))
        const rec = `dist/.${name}`
        const make = (n: string): string =>
          tools[i] === 'copies'
            ? `cp lib/${n} dist/${n}`
            : `grep -qx "${n} $(cat lib/${n})" ${rec} 2>/dev/null || { cp lib/${n} dist/${n}
grep -v '^${n} ' ${rec} > .t 2>/dev/null; echo "${n} $(cat lib/${n})" >> .t; cat .t > ${rec}; rm .t; }`
        // What it no longer makes leaves the record.
        const own =
          tools[i] === 'copies'
            ? ''
            : `[ ! -e ${rec} ] || { grep '^[${its.join('') || '-'}] ' ${rec} > .t; cmp -s .t ${rec} || cat .t > ${rec}; rm .t; }`
        await writeFile(
          path.join(app, `${name}.sh`),
          `mkdir -p dist\necho ${name} > dist/z${name}\n${own}\n${its.map(make).join('\n')}\n[ ! -e stop${name} ]\n`,
        )
      }
    }
    await start('one: { exec: { command: "true" } }')
    for (const f of ['x', 'y']) await rm(path.join(app, 'lib', f), { force: true })
    const text: Record<string, string> = {}
    for (const f of pages) await lib(f, (text[f] = `${f}0`))
    const order = (steps: readonly string[]): Promise<void> =>
      change(
        [
          ...steps.map((name, i) =>
            step(
              name,
              `sh ${name}.sh`,
              `'lib/**', '${name}.sh'`,
              `${i === 0 ? '' : `dependsOn: ['${steps[i - 1]}'], `}cache: ${name === 'one' || (name === 'two' && !kinds.includes('!'))}`,
            ),
          ),
          `use: { exec: { command: 'mkdir -p out; cat ${pages.map((p) => `dist/${p}`).join(' ')} > out/all' }, inputs: { files: [] },
             outputs: { files: ['out/**'] }, cache: true, dependsOn: ['${steps.at(-1)}'] }`,
        ].join(', '),
      )
    await order(names)
    for (const [n, words] of acts.split(' ').entries()) {
      for (const act of words.replace(/[!.]$/, '').split('+')) {
        if (act === 'rm') await rm(path.join(app, 'dist'), { recursive: true })
        else if (act.endsWith('=')) await lib(act[0]!, (text[act[0]!] = `${act[0]}${n}`))
        else if (act.startsWith('>'))
          await order(['1', '2', '3'].map((_n, i) => names[Number(act[i + 1]) - 1]!))
        else if (act !== '-') await scripts(act)
      }
      // Its first run after the change fails once it has written, or it runs by itself.
      if (words.endsWith('!')) {
        await writeFile(path.join(app, 'stopone'), '')
        expect((await vx(root, ['run', 'use', '--all'])).code).toBe(1)
        await rm(path.join(app, 'stopone'))
      }
      if (words.endsWith('.')) await vx(root, ['run', 'packages/app#one'])
      const r = await vx(root, ['run', 'use', '--all'])
      expect(r.code, r.text).toBe(0)
      expect(
        pages.map((p) => holds(p)),
        `${n} ${words}`,
      ).toEqual(pages.map((p) => text[p]!))
    }
  },
  TIMEOUT,
)
