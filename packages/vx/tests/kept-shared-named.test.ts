// Pages that move between steps of one `dist` of which some name each file: their outputs overlap nowhere.
import { existsSync } from 'node:fs'
import { rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { buildsAfterMoves } from './helpers/filled-dist.js'
import { build, change, start } from './helpers/joined-steps.js'
import { app, dist, removeEach, TIMEOUT } from './helpers/kept-shared-dist.js'
import { lib } from './helpers/recorded-steps.js'
import { runsOnWorker } from './helpers/runs-elsewhere.js'

removeEach()

it.each([
  ['finds= copies copies+~=', '3112 1112 - - rm'],
  ['copies+~= finds+~ dates+~= copies+~=', '1113 4113 2113 - rm'],
  ['finds+= records~ dates~ finds+~=', '3342 3122 2122+a - - rm'],
  ['finds= copies copies+~= copies+~', '3332 3312 - rm'],
  ['copies+= finds+~ finds copies+~=', '4313 2313 - rm'],
  ['finds= dates+ records+~= copies+~=', '2231 2234 2244 2241 - rm'],
  ['finds= finds+= finds+~#', '3313 1311 3311 1311+b - rm'],
  ['finds= copies+~= copies+~#', '3313 1313 3313 1313+b - rm'],
  ['copies+~ records copies+ copies+~=', '4442 4142 4134 4124 - - rm'],
  ['records+= records copies+= finds', '3431 3434 - - 3234 - 3224 - rm'],
])('no page is lost or old in the builds after a move: %s, %s', buildsAfterMoves, TIMEOUT)

it.each([
  ['dist/**', '1 3 2 3 2 0'],
  ['each page', '3 1 1 0'],
])(
  'a page that moves between steps which name their pages stays, and goes once no step makes it, on workers: first %s, %s',
  async (first, makes) => {
    /** The later two steps name each page, the first one too or all of `dist`; one of them makes `y`, or none. */
    const steps = (who: number): string =>
      ['x', 's', 'i']
        .map((page, i) => {
          const its = who === i + 1 ? [page, 'y'] : [page]
          const command = ['mkdir -p dist', ...its.map((f) => `cp lib/${f} dist/${f}`)].join('; ')
          const names = i === 0 && first === 'dist/**' ? [first] : its.map((f) => `dist/${f}`)
          const outputs = `${names.map((f) => `'${f}'`).join(', ')}]${i === 0 ? ', clean: false' : ''}`
          return `s${i + 1}: { exec: { command: '${command}' }, inputs: { files: ['lib/**'] },
            outputs: { files: [${outputs} }, ${i === 0 ? '' : `dependsOn: ['s${i}'],`} cache: ${i > 0} }`
        })
        .join(', ')
    await start(steps(0))
    await lib('s', 's')
    await lib('i', 'i')
    await runsOnWorker()
    const there: string[][] = []
    for (const who of makes.split(' ')) {
      await change(steps(Number(who)))
      await build('s3')
      there.push(dist())
    }
    const all = ['i', 's', 'x', 'y']
    expect(there).toEqual([...there.slice(1).map(() => all), ['i', 's', 'x']])
  },
  TIMEOUT,
)

it(
  'a page made by the last step for a while stays once a step before the middle one makes it again',
  async () => {
    const steps = (first: string[], last: string[]): string =>
      [first, ['i'], last]
        .map((its, i) => {
          const names = i === 1 ? ['dist/**'] : its.map((f) => `dist/${f}`)
          const command = ['mkdir -p dist', ...its.map((f) => `cp lib/${f} dist/${f}`)].join('; ')
          return `s${i + 1}: { exec: { command: '${command}' }, inputs: { files: ['lib/**'] },
            outputs: { files: ${JSON.stringify(names)} }, ${i === 0 ? '' : `dependsOn: ['s${i}'],`} cache: ${i !== 1} }`
        })
        .join(', ')
    const main = steps(['x', 'y'], ['s'])
    await start(main)
    await lib('s', 's')
    await lib('i', 'i')
    const there: string[][] = []
    for (const conf of [main, steps(['x'], ['s', 'y']), main]) {
      await change(conf)
      await build('s3')
      there.push(dist())
    }
    expect(there).toEqual(there.map(() => ['i', 's', 'x', 'y']))
  },
  TIMEOUT,
)

it.each([
  ['each page', 1],
  ['dist/**', 2],
])(
  'a page that moves up two steps stays, and goes once no step makes it: first names %s, %d builds after each',
  async (first, builds) => {
    /** So many steps keep `dist` and leave a page that is up to date; the second names each of its pages. */
    const steps = (...makes: string[][]): string =>
      makes
        .map((its, i) => {
          const copy = (f: string): string =>
            `${i < builds ? `cmp -s lib/${f} dist/${f} || ` : ''}cp lib/${f} dist/${f}`
          const names = i === 2 || (i === 0 && first === 'dist/**') ? ['**'] : its
          return `s${i + 1}: { exec: { command: '${['mkdir -p dist', ...its.map(copy)].join('; ')}' },
            inputs: { files: ['lib/**'] },
            outputs: { files: ${JSON.stringify(names.map((f) => `dist/${f}`))}, clean: ${i > builds - 1} },
            ${i === 0 ? '' : `dependsOn: ['s${i}'],`} cache: ${i > 0} }`
        })
        .join(', ')
    const there: string[][] = []
    const moves = [
      [['s'], ['i'], ['x', 'y']],
      [['s'], ['i', 'y'], ['x']],
      [['s', 'y'], ['i'], ['x']],
      [['s'], ['i'], ['x']],
    ]
    await start(steps(...moves[0]!))
    await lib('s', 's')
    await lib('i', 'i')
    for (const makes of moves) {
      await change(steps(...makes))
      for (let n = 0; n < builds; n++) await build('s3')
      there.push(dist())
    }
    const all = ['i', 's', 'x', 'y']
    expect(there.slice(0, 3)).toEqual([all, all, all])
    // By its command alone nobody can tell; its source gone does.
    await rm(path.join(app, 'lib/y'))
    await build('s3')
    expect(dist()).toEqual(['i', 's', 'x'])
  },
  TIMEOUT,
)

it(
  'a page that comes back to the last step after builds without a change stays',
  async () => {
    const pages = ['x.js', 'x.d.ts', 'y/z.js', 'y/z.d.ts']
    const scripts = ['s1.sh', 's2.sh']
    /** Who makes each page: one that copies, one that leaves what is up to date and names each, one with a record. */
    const steps = async (who: string): Promise<string> => {
      const of = [1, 2, 3].map((n) => pages.filter((_p, i) => who[i] === String(n)))
      const copy = (f: string): string => `cp lib/${path.basename(f)} dist/${f}`
      const commands = [
        ['echo 1 > dist/z1', ...of[0]!.map(copy)],
        [
          'test -f dist/z2 || echo 2 > dist/z2',
          ...of[1]!.map((f) => `cmp -s lib/${path.basename(f)} dist/${f} || ${copy(f)}`),
        ],
        [
          'mkdir -p dist/.r',
          ...pages
            .filter((f) => !of[2]!.includes(f))
            .map((f) => `rm -f dist/.r/${path.basename(f)}`),
          ...of[2]!.map((f) => {
            const [from, noted] = [`lib/${path.basename(f)}`, `dist/.r/${path.basename(f)}`]
            return `cmp -s ${from} ${noted} || { ${copy(f)}; cp ${from} ${noted}; }`
          }),
        ],
      ].map((its) => ['mkdir -p dist/y', ...its].join('; '))
      for (const [i, name] of scripts.entries()) await writeFile(path.join(app, name), commands[i]!)
      return commands
        .map((command, i) => {
          const files = i === 1 ? ['z2', ...of[1]!].map((f) => `dist/${f}`) : ['dist/**']
          return `s${i + 1}: { exec: { command: '${scripts[i] ? `sh ${scripts[i]}` : command}' },
            inputs: { files: ['lib/**'${scripts[i] ? `, '${scripts[i]}'` : ''}] },
            outputs: { files: ${JSON.stringify(files)}, clean: ${i === 2} },
            ${i === 0 ? '' : `dependsOn: ['s${i}'],`} cache: true }`
        })
        .join(', ')
    }
    await start('')
    for (const f of pages) await lib(path.basename(f), f)
    const there: boolean[] = []
    for (const who of ['2133', '1133', '', '', '1233', '', '', '', '', '3233', '', '']) {
      if (who !== '') await change(await steps(who))
      await build('s3')
      there.push(pages.every((f) => existsSync(path.join(app, 'dist', f))))
    }
    expect(there).toEqual(there.map(() => true))
  },
  TIMEOUT,
)
