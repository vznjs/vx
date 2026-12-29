// Steps side by side in one `dist`, each with a folder of its own, and a last one over all of it.
import { readdirSync } from 'node:fs'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { build, start } from './helpers/joined-steps.js'
import { app, holds, removeEach, TIMEOUT } from './helpers/kept-shared-dist.js'
import { lib } from './helpers/recorded-steps.js'

removeEach()

it.each([
  ['an uncached one', 'cache: false'],
  ['a cached one', 'cache: true'],
])(
  'a step after one of two compilers side by side takes no page of the other, %s',
  async (_, esm) => {
    const by = (to: string): string =>
      `mkdir -p dist/${to} .${to}; for f in lib/*; do b=$(basename $f); cmp -s $f .${to}/$b || { cp $f dist/${to}/$b; cp $f .${to}/; }; done`
    const task = (name: string, command: string, files: string, out: string, more: string) =>
      `${name}: { exec: { command: '${command}' }, inputs: { files: [${files}] },
         outputs: { files: [${out}], clean: false }, ${more} }`
    await start(
      [
        task('cjs', by('cjs'), "'lib/**'", "'dist/cjs/**', '.cjs/**'", 'cache: true'),
        task(
          'esm',
          by('esm'),
          "'lib/**'",
          `'dist/esm/**'${esm.includes('true') ? ", '.esm/**'" : ''}`,
          esm,
        ),
        task(
          'ren',
          'for f in dist/cjs/?; do [ ! -e $f ] || mv $f $f.c; done',
          '',
          "'dist/cjs/**'",
          "dependsOn: ['cjs'], cache: false",
        ),
        `ban: { cache: true, dependsOn: ['esm', 'ren'], inputs: { files: [] },
           exec: { command: 'for f in dist/*/*; do grep -q ban $f || echo ban >> $f; done' },
           outputs: { files: ['dist/**'] } }`,
      ].join(', '),
    )
    const pages = (...names: string[]): string[] => [
      ...names.map((n) => `cjs/${n}.c`),
      ...names.map((n) => `esm/${n}`),
    ]
    const here = (): string[] =>
      ['cjs', 'esm'].flatMap((d) =>
        readdirSync(path.join(app, 'dist', d))
          .sort()
          .map((f) => `${d}/${f}`),
      )
    for (const alone of ['ren', 'cjs', 'esm']) {
      await build('ban')
      expect(here()).toEqual(pages('x', 'y'))
      await build(alone)
      await build('ban')
      expect(here()).toEqual(pages('x', 'y'))
    }
    await lib('x', 'x1')
    await build('ban')
    expect(here()).toEqual(pages('x', 'y'))
    for (const f of here()) expect(holds(f)).toContain('ban')
    expect(holds('esm/x')).toContain('x1')
  },
  TIMEOUT,
)
