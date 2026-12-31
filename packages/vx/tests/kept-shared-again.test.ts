// A file that moves between steps of one `dist` and back takes no other file along.
import { existsSync } from 'node:fs'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { buildsAfterMoves } from './helpers/filled-dist.js'
import { build, change, start } from './helpers/joined-steps.js'
import { app, removeEach, TIMEOUT } from './helpers/kept-shared-dist.js'
import { lib, step } from './helpers/recorded-steps.js'

removeEach()

it.each([
  ['goes back beside an edit', 'copies+ lists copies', '2123 2122 2222 2122+c - -'],
  ['goes there, back and there again', 'copies lists+ copies+~!', '2222 2122 2222 2122 - rm'],
  ['goes to the last step and back', 'copies copies~ lists~!', '1131 1331 1131 -'],
  ['goes to a step by dates, all cached', 'copies+ dates+~= dates+= copies+~!', '1222 2222 - -'],
  [
    'moves twice between steps that name theirs',
    'finds~= dates+= dates+= dates+!',
    '1443 1143 1243 - -',
  ],
  [
    'moves in a script saved before the lock, and stays',
    'records+=# copies~#!',
    '2122 unlocked1122 1122 - -',
  ],
  [
    'and one more go to the third step',
    'copies+~= records~= lists+ records~!',
    '1134 1133 3133 - -',
  ],
  [
    'and two more move one after the other',
    'dates= finds~= dates+~= copies+~!',
    '3131 3121 3122 3112 - -',
  ],
  [
    'moves before a step that takes two away',
    'finds+ records+~ records lists+>>',
    '1331 1332 1232 -',
  ],
  ['goes one step up from the last and back', 'lists^ copies copies!', '3131 2131 3131 - -'],
  ['goes there and back, and one more goes', 'lists^ copies~!', '2211 2111 2211 2221 - -'],
  [
    'goes there and back twice, edited in between (its text)',
    'lists^+# lists^# copies+#',
    '1322 1312 1322+c 1312 1322 - - rm',
  ],
  [
    'goes there and back twice before an uncached step (its text)',
    'copies+# lists^ copies',
    '1322 1312 1322+c 1312 1322 - - rm',
  ],
  [
    'goes there and back twice, edited in between, and one more',
    'lists^+# lists^# finds+#',
    '1322 1312 1322+c 1321 1322 - - rm',
  ],
])(
  'no file is gone as another %s',
  async (_name, kinds, acts) => {
    await buildsAfterMoves(kinds, acts)
  },
  TIMEOUT,
)

it(
  'two files of one source move one after the other, before a step that renames them',
  async () => {
    const pages = ['x.js', 'x.d.ts', 'y/z.js', 'y/z.d.ts']
    const from = (f: string): string => `lib/${path.basename(f).split('.')[0]}.ts`
    /** The first step leaves what is up to date, the next two keep a record, the last renames. */
    const steps = (who: string): string => {
      const own = (i: number): string => `mkdir -p dist/y; [ -e dist/z${i} ] || echo > dist/z${i}`
      const its = (i: number): string[] => pages.filter((_f, n) => who[n] === String(i))
      const kept = (i: number): string => {
        const noted = (f: string): string => `dist/.r${i}/${pages.indexOf(f)}`
        const others = pages.filter((f) => !its(i).includes(f)).map(noted)
        return [
          own(i),
          `mkdir -p dist/.r${i}`,
          `rm -f ${others.join(' ')}`,
          ...its(i).map(
            (f) =>
              `cmp -s ${from(f)} ${noted(f)} || { cp ${from(f)} dist/${f}; cp ${from(f)} ${noted(f)}; }`,
          ),
        ].join('; ')
      }
      const first = its(1).map((f) => `cmp -s ${from(f)} dist/${f} || cp ${from(f)} dist/${f}`)
      const rename = ['x.js', 'x.d.ts'].map(
        (f, i) => `[ ! -e dist/${f} ] || { cat dist/${f} > dist/all${i}; rm dist/${f}; }`,
      )
      return [
        step('s1', [own(1), ...first].join('; '), "'lib/**'", 'cache: true'),
        step('s2', kept(2), "'lib/**'", "dependsOn: ['s1'], cache: true").replace(
          ', clean: false',
          '',
        ),
        step('s3', kept(3), "'lib/**'", "dependsOn: ['s2'], cache: false"),
        step('s4', [own(4), ...rename].join('; '), "'lib/**'", "dependsOn: ['s3'], cache: true"),
      ].join(', ')
    }
    await start(steps('1331'))
    await lib('x.ts', 'x')
    await lib('z.ts', 'z')
    const gone: string[] = []
    for (const who of ['1331', '1332', '1332', '1232']) {
      await change(steps(who))
      await build('s4')
      gone.push(
        ...['all0', 'all1', 'y/z.js', 'y/z.d.ts'].filter(
          (f) => !existsSync(path.join(app, 'dist', f)),
        ),
      )
    }
    expect(gone).toEqual([])
  },
  TIMEOUT,
)
