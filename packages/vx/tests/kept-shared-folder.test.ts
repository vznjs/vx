// Pages that move between cached steps of one `dist`, some of them in a folder in it.
import { existsSync } from 'node:fs'
import { rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { build, change, start } from './helpers/joined-steps.js'
import { buildsAfterMoves } from './helpers/filled-dist.js'
import { app, dist, removeEach, TIMEOUT } from './helpers/kept-shared-dist.js'
import { lib } from './helpers/recorded-steps.js'

removeEach()

it.each([
  ['copies# finds=# records~', '2133 1133 - - 1233 - - - - 3233 - -'],
  ['copies finds copies~', '2133 1133 - - 1223 - - - - 3223 - rm'],
  ['records# finds=# records~', '1133 1233 1223 - - 1323 1223 3223 - rm'],
])(
  'a page beside a folder of others stays in the builds after a move: %s, %s',
  async (kinds, acts) => {
    const pages = ['x.js', 'x.d.ts', 'y/z.js', 'y/z.d.ts']
    /** Steps as in `filled-dist.ts`, all cached; `who` makes each page. */
    const steps = async (who: string): Promise<string> => {
      const tasks = kinds.split(' ').map(async (kind, i) => {
        const its = pages.filter((_p, n) => who[n] === String(i + 1))
        const [z, rec, script] = [`dist/z${i}`, `dist/.r${i}`, `s${i + 1}.sh`]
        const make = (f: string): string => {
          const [from, noted] = [`lib/${path.basename(f)}`, `${rec}/${path.basename(f)}`]
          const copy = `cp ${from} dist/${f}`
          if (kind.startsWith('copies')) return copy
          if (kind.startsWith('finds')) return `cmp -s ${from} dist/${f} || ${copy}`
          return `cmp -s ${from} ${noted} || { ${copy}; cp ${from} ${noted}; }`
        }
        const left = pages.filter((f) => !its.includes(f)).map((f) => `${rec}/${path.basename(f)}`)
        const command = [
          'mkdir -p dist/y',
          kind.startsWith('copies') ? `echo > ${z}` : `[ -e ${z} ] || echo > ${z}`,
          ...(kind.startsWith('records') ? [`mkdir -p ${rec}`, `rm -f ${left.join(' ')}`] : []),
          ...its.map(make),
        ].join('; ')
        const inScript = kind.includes('#')
        if (inScript) await writeFile(path.join(app, script), command)
        const files = kind.includes('=') ? [z, ...its.map((f) => `dist/${f}`)] : ['dist/**']
        return `s${i + 1}: { exec: { command: '${inScript ? `sh ${script}` : command}' },
          inputs: { files: ['lib/**'${inScript ? `, '${script}'` : ''}] },
          outputs: { files: ${JSON.stringify(files)}, clean: ${kind.includes('~')} },
          ${i === 0 ? '' : `dependsOn: ['s${i}'],`} cache: true }`
      })
      return (await Promise.all(tasks)).join(', ')
    }
    await start('')
    for (const f of pages) await lib(path.basename(f), f)
    const there: string[] = []
    for (const act of acts.split(' ')) {
      if (act === 'rm') await rm(path.join(app, 'dist'), { recursive: true })
      else if (act !== '-') await change(await steps(act))
      await build('s3')
      there.push(pages.filter((f) => !existsSync(path.join(app, 'dist', f))).join(' '))
    }
    expect(there).toEqual(there.map(() => ''))
  },
  TIMEOUT,
)

it(
  'a page of a step beside a banner step stays where a source is gone after a step run alone',
  async () => {
    /** The second step leaves what is up to date, the third copies, the last marks every page. */
    const steps = (second: string[], third: string[]): string => {
      const leaves = second.map((f) => `cmp -s lib/${f} dist/${f} || cp lib/${f} dist/${f}`)
      const mark = 'for f in dist/*; do grep -q made $f || echo made >> $f; done'
      const commands = [
        'mkdir -p dist; echo 1 > dist/zero',
        ['mkdir -p dist', ...leaves].join('; '),
        ['mkdir -p dist', ...third.map((f) => `cp lib/${f} dist/${f}`)].join('; '),
        mark,
      ]
      return commands
        .map(
          (command, i) => `s${i + 1}: { exec: { command: '${command}' },
            inputs: { files: ['lib/**'] }, outputs: { files: ['dist/**'], clean: ${i % 3 > 0} },
            ${i === 0 ? '' : `dependsOn: ['s${i}'],`} cache: ${i % 2 > 0} }`,
        )
        .join(', ')
    }
    await start(steps(['a', 'h', 'o'], ['m']))
    for (const f of ['a', 'h', 'o', 'm']) await lib(f, f)
    await build('s4')
    await change(steps(['h', 'o'], ['a', 'm']))
    await build('s3')
    await rm(path.join(app, 'lib/o'))
    await change(steps(['h'], ['a', 'm']))
    await build('s4')
    expect(dist()).toEqual(['a', 'h', 'm', 'zero'])
  },
  TIMEOUT,
)

it(
  'a page that moved from a banner step to one with a record stays in the builds after it',
  async () => {
    const steps = (second: string[], last: string[]): string => {
      const noted = (f: string): string =>
        `cmp -s lib/${f} dist/.r/${f} || { cp lib/${f} dist/${f}; cp lib/${f} dist/.r/${f}; }`
      const left = ['a', 'd'].filter((f) => !second.includes(f)).map((f) => `rm -f dist/.r/${f}`)
      const mark = 'for f in dist/?; do grep -q made $f || echo made >> $f; done'
      const commands = [
        'mkdir -p dist; echo 1 > dist/zero',
        ['mkdir -p dist/.r', ...left, ...second.map(noted)].join('; '),
        'mkdir -p dist; cp lib/c dist/c',
        ['mkdir -p dist', ...last.map((f) => `cp lib/${f} dist/${f}`), mark].join('; '),
      ]
      return commands
        .map(
          (command, i) => `s${i + 1}: { exec: { command: '${command}' },
            inputs: { files: ['lib/**'] }, outputs: { files: ['dist/**'], clean: ${i === 3} },
            ${i === 0 ? '' : `dependsOn: ['s${i}'],`} cache: ${i !== 2} }`,
        )
        .join(', ')
    }
    await start(steps(['a'], ['d']))
    for (const f of ['a', 'c', 'd']) await lib(f, f)
    await build('s4')
    await change(steps(['a', 'd'], []))
    const there: string[][] = []
    for (let i = 0; i < 3; i++) {
      await build('s4')
      there.push(dist())
    }
    expect(there).toEqual(there.map(() => ['.r', 'a', 'c', 'd', 'zero']))
  },
  TIMEOUT,
)

it.each([
  ['of a step that names its files', 'records+ finds=+# records~', '1133 1223 - - - - 3223 - rm'],
  // The last step wrote d too, but before the first one did.
  [
    'made in a run alone',
    'records+ records+ records+ records+~',
    '1424 1414 - 1411+one+1441 - - rm',
  ],
])(
  'a page stays when the first step makes less: %s',
  (_, kinds, acts) => buildsAfterMoves(kinds, acts),
  TIMEOUT,
)

it(
  'a page that moved from a step that joins two others stays in the build after it',
  async () => {
    const steps = (first: string[], last: string[]): string => {
      const found = (f: string): string => `cmp -s lib/${f} dist/${f} || cp lib/${f} dist/${f}`
      const commands = [
        ['mkdir -p dist', ...first.map(found)].join('; '),
        ['mkdir -p dist', found('d')].join('; '),
        [...last.map((f) => `cp lib/${f} dist/${f}`), 'cd dist', 'cat a b > ab', 'rm a b'].join(
          '; ',
        ),
      ]
      return commands
        .map(
          (command, i) => `s${i + 1}: { exec: { command: '${command}' },
            inputs: { files: ['lib/**'] }, outputs: { files: ['dist/**'], clean: ${i === 2} },
            ${i === 0 ? '' : `dependsOn: ['s${i}'],`} cache: ${i === 2} }`,
        )
        .join(', ')
    }
    await start(steps(['a', 'b'], ['c']))
    for (const f of ['a', 'b', 'c', 'd']) await lib(f, f)
    await build('s3')
    await change(steps(['a', 'b', 'c'], []))
    await build('s3')
    expect(dist()).toEqual(['ab', 'c', 'd'])
  },
  TIMEOUT,
)

it.each([true, false])(
  'an edit takes no page of a step whose record stays, where the last one joins (cached: %p)',
  async (cached) => {
    // One record of all its sources: it writes only what changed since.
    const record =
      'mkdir -p dist; touch dist/.r; for f in in util; do ' +
      'grep -qx "$f $(cat lib/$f)" dist/.r || cp lib/$f dist/$f.js; done; ' +
      'for f in in util; do echo "$f $(cat lib/$f)"; done > dist/.r'
    const step = (name: string, command: string, more: string): string =>
      `${name}: { exec: { command: '${command}' }, inputs: { files: ['lib/**'] }, ${more} }`
    const cache = `cache: ${cached}, outputs: { files: ['dist/**'] }`
    await start(
      [
        step(
          'types',
          'mkdir -p dist; cmp -s lib/util dist/util.ts || cp lib/util dist/util.ts',
          "outputs: { files: ['dist/**'], clean: false }",
        ),
        step('compile', record, `dependsOn: ['types'], ${cache}`),
        step(
          'bundle',
          'cat dist/in.js > dist/app; rm dist/in.js',
          `dependsOn: ['compile'], ${cache}`,
        ),
      ].join(', '),
    )
    await lib('util', 'util')
    for (const text of ['one', 'two', 'three']) {
      await lib('in', text)
      await build('bundle')
      expect(dist()).toEqual(['.r', 'app', 'util.js', 'util.ts'])
    }
    await rm(path.join(app, 'dist'), { recursive: true })
    await build('bundle')
    expect(dist()).toEqual(['.r', 'app', 'util.js', 'util.ts'])
  },
  TIMEOUT,
)

it(
  'a page that a step made in a run alone stays when a deleted source is back',
  async () => {
    const steps = (first: string[], last: string[]): string => {
      const left = ['a', 'b', 'c'].filter((f) => !first.includes(f))
      const noted = (f: string): string =>
        `cmp -s lib/${f} dist/.r/${f} || { cp lib/${f} dist/${f}; cp lib/${f} dist/.r/${f}; }`
      const commands = [
        ['mkdir -p dist/.r', ...left.map((f) => `rm -f dist/.r/${f}`), ...first.map(noted)],
        ['mkdir -p dist', ...last.map((f) => `cp lib/${f} dist/${f}`)],
      ]
      return commands
        .map(
          (command, i) => `s${i + 1}: { exec: { command: '${command.join('; ')}' },
            inputs: { files: ['lib/**'] }, outputs: { files: ['dist/**'], clean: ${i === 1} },
            ${i === 0 ? '' : "dependsOn: ['s1'],"} cache: true }`,
        )
        .join(', ')
    }
    await start(steps(['a', 'b'], ['c', 'd']))
    for (const f of ['a', 'b', 'c', 'd']) await lib(f, f)
    await build('s2')
    await rm(path.join(app, 'lib/a'))
    await change(steps(['b'], ['c', 'd']))
    for (let i = 0; i < 2; i++) await build('s2')
    await change(steps(['b', 'c'], ['d']))
    await build('s1')
    await lib('a', 'a')
    await change(steps(['a', 'b', 'c'], ['d']))
    for (let i = 0; i < 3; i++) {
      if (i === 2) await rm(path.join(app, 'dist'), { recursive: true })
      await build('s2')
      expect(dist()).toEqual(['.r', 'a', 'b', 'c', 'd'])
    }
  },
  TIMEOUT,
)

it(
  'files beside one that goes to the next step, back and there again stay with the record of all',
  async () => {
    const steps = (last: string[]): string => {
      const first = ['c', 'd'].filter((f) => !last.includes(f))
      const same = last.map(
        (f) => `grep -qx "${f} $(cat lib/${f})" dist/.r || cp lib/${f} dist/${f}`,
      )
      const record = last.map((f) => `echo "${f} $(cat lib/${f})"`).join('; ')
      const commands = [
        ['mkdir -p dist', ...first.map((f) => `cp lib/${f} dist/${f}`)],
        ['mkdir -p dist; touch dist/.r', ...same, `(${record}) > dist/.r`],
      ]
      return commands
        .map(
          (command, i) => `s${i + 1}: { exec: { command: '${command.join('; ')}' },
            inputs: { files: ['lib/**'] }, outputs: { files: ['dist/**'], clean: ${i === 0} },
            ${i === 0 ? 'cache: true' : "dependsOn: ['s1']"} }`,
        )
        .join(', ')
    }
    await start(steps(['a', 'b']))
    for (const f of ['a', 'b', 'c', 'd']) await lib(f, f)
    await build('s2')
    for (const last of [
      ['a', 'b', 'c'],
      ['a', 'b'],
      ['a', 'b', 'c'],
    ]) {
      await change(steps(last))
      await build('s2')
      expect(dist()).toEqual(['.r', 'a', 'b', 'c', 'd'])
    }
  },
  TIMEOUT,
)

it.each([
  ['two change steps and one goes back', 'finds lists# records#', '2213 1212 2212 -'],
  [
    'a build runs between the script and the lock',
    'copies+~ copies~ lists#',
    '1212 unlocked1213+b 1213 -',
  ],
  [
    'the script is saved twice before the lock',
    'copies+~ copies~ lists#',
    '1212 unlocked1213+b unlocked3213+b 1213 -',
  ],
  [
    'a file moves and the build runs before the lock and again after it',
    'lists# finds#~ lists~',
    '3232 unlocked3222 3222 -',
  ],
  [
    'a file leaves a step that names its files, and a build runs before the lock',
    'lists*+=~ records#~ lists+!~',
    '1132 unlocked2132 2132 -',
  ],
])('no file is gone where %s', (_name, kinds, acts) => buildsAfterMoves(kinds, acts), TIMEOUT)

it.each(['s2', 's3'])(
  'a page that moved from a banner step stays as the next one moves (a build of %s between)',
  async (task) => {
    const steps = (second: string[], last: string[]): string => {
      const records = (its: string[], record: string): string[] => [
        `mkdir -p dist; touch ${record}`,
        ...its.map((f) => `grep -qx "${f} $(cat lib/${f})" ${record} || cp lib/${f} dist/${f}`),
        `(true; ${its.map((f) => `echo "${f} $(cat lib/${f})"; `).join('')}) > ${record}`,
      ]
      const mark = 'for f in dist/?; do grep -q made $f || echo made >> $f; done'
      const commands = [
        ['mkdir -p dist; [ -e dist/zero ] || echo > dist/zero'],
        records(second, 'dist/.r2'),
        [...records(last, 'dist/.r3'), mark],
      ]
      return commands
        .map(
          (command, i) => `s${i + 1}: { exec: { command: '${command.join('; ')}' },
            inputs: { files: ['lib/**'] }, outputs: { files: ['dist/**'], clean: ${i === 1} },
            ${i === 0 ? '' : `dependsOn: ['s${i}'],`} cache: ${i === 0} }`,
        )
        .join(', ')
    }
    await start(steps(['c', 'd'], ['a', 'b']))
    for (const f of ['a', 'b', 'c', 'd']) await lib(f, f)
    for (let i = 0; i < 2; i++) await build('s3')
    await change(steps(['a', 'c', 'd'], ['b']))
    await build(task)
    await change(steps(['a', 'b', 'c', 'd'], []))
    await build('s3')
    expect(dist()).toEqual(['.r2', '.r3', 'a', 'b', 'c', 'd', 'zero'])
  },
  TIMEOUT,
)
