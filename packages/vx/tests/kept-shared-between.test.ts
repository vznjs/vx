// Pages that move between cached and uncached steps of one `dist`, some with a record, and the builds after.
import { rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { build, change, start } from './helpers/joined-steps.js'
import { app, dist, holds, removeEach, root, TIMEOUT } from './helpers/kept-shared-dist.js'
import { lib, step } from './helpers/recorded-steps.js'
import { runsOnWorker } from './helpers/runs-elsewhere.js'

removeEach()

/** Steps that fill `dist`, and which makes a, b, c and d: `+` cached, `~` starts clean, `=` names each file, `#` has its command in a script, `dates` goes by the date. */
function filled(kinds: string, who: string, scripts = new Map<string, string>()): string {
  const pages = ['a', 'b', 'c', 'd']
  return kinds
    .split(' ')
    .map((kind, i) => {
      const [is, z, rec] = [(k: string) => kind.startsWith(k), `dist/z${i}`, `dist/.r${i}`]
      const make = (f: string): string => {
        const copy = `cp lib/${f} dist/${f}`
        if (is('copies')) return copy
        if (is('dates')) return `[ -e dist/${f} ] && [ ! lib/${f} -nt dist/${f} ] || ${copy}`
        if (is('finds')) return `cmp -s lib/${f} dist/${f} || ${copy}`
        return `cmp -s lib/${f} ${rec}/${f} || { ${copy}; cp lib/${f} ${rec}/${f}; }`
      }
      const its = pages.filter((_p, n) => who[n] === String(i + 1))
      const command = [
        // One that copies makes the folder of the second one's record too.
        `mkdir -p dist ${is('records') ? rec : is('copies') ? 'dist/.r1' : ''}`,
        is('copies') ? `echo > ${z}` : `[ -e ${z} ] || echo > ${z}`,
        // What it no longer makes leaves the record.
        ...(is('records')
          ? pages.filter((f) => !its.includes(f)).map((f) => `rm -f ${rec}/${f}`)
          : []),
        ...its.map(make),
      ].join('; ')
      const after = i === 0 ? '' : `dependsOn: ['s${i}'], `
      const script = `s${i + 1}.sh`
      if (kind.includes('#')) scripts.set(script, command)
      const [runs, reads] = scripts.has(script)
        ? [`sh ${script}`, `'lib/**', '${script}'`]
        : [command, "'lib/**'"]
      const task = step(`s${i + 1}`, runs, reads, `${after}cache: ${kind.includes('+')}`)
      const names = [z, `${rec}/**`, ...its.map((f) => `dist/${f}`)].map((f) => `'${f}'`)
      const named = kind.includes('=') ? task.replace("'dist/**'", names.join(', ')) : task
      return kind.includes('~') ? named.replace(', clean: false', '') : named
    })
    .join(', ')
}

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
  ['finds= copies copies+~=', '3112 1112 - - rm'],
  ['copies+~= finds+~ dates+~= copies+~=', '1113 4113 2113 - rm'],
  ['finds+= records~ dates~ finds+~=', '3342 3122 2122+a - - rm'],
  ['finds= copies copies+~= copies+~', '3332 3312 - rm'],
  ['copies+= finds+~ finds copies+~=', '4313 2313 - rm'],
  ['finds= finds+= finds+~#', '3313 1311 3311 1311+b - rm'],
  ['finds= copies+~= copies+~#', '3313 1313 3313 1313+b - rm'],
  // On workers, but for the last ones.
  ['finds records~ copies~', '1313+far 1311 here - -'],
  ['finds copies finds~', '3311+far 3331 3311+here'],
])(
  'no page is lost or old in the builds after a move: %s, %s',
  async (kinds, acts) => {
    const pages = ['a', 'b', 'c', 'd']
    const text = Object.fromEntries(pages.map((p) => [p, p]))
    const scripts = new Map<string, string>()
    for (const [n, words] of acts.split(' ').entries()) {
      for (const act of words.split('+')) {
        if (act === 'far') await runsOnWorker()
        else if (act === 'one') await build('s1')
        else if (act === 'here') await writeFile(path.join(root, '.vx/here'), '')
        else if (act === 'rm') await rm(path.join(app, 'dist'), { recursive: true })
        else if (act.length === 1 && act !== '-') await lib(act, (text[act] = `${act}${n}`))
        else if (n === 0) {
          await start(filled(kinds, act, scripts))
          for (const f of pages) await lib(f, f)
        } else if (act !== '-' && act !== 'saved') await change(filled(kinds, act, scripts))
      }
      for (const [name, its] of scripts) await writeFile(path.join(app, name), its)
      const said = await build(`s${kinds.split(' ').length}`)
      if (words.endsWith('saved')) expect(said).not.toContain('not saved')
      expect(
        pages.map((f) => holds(f)),
        `${n} ${words}`,
      ).toEqual(pages.map((f) => text[f]!))
    }
  },
  TIMEOUT,
)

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
