// What a later step of a shared `dist` made of pages it took (packed, minified, joined into a
// bundle, hard links) stays, as the tool that made the pages does not write them again.
import { rm } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { build, start } from './helpers/joined-steps.js'
import { app, dist, holds, removeEach, src, TIMEOUT } from './helpers/kept-shared-dist.js'
import { BY, last, lib, rename, step, TYPES } from './helpers/recorded-steps.js'

removeEach()

it.each([
  [
    'a hashed copy, the page removed',
    last('for f in dist/?; do [ ! -e $f ] || { cp $f $f-1a.m; rm $f; }; done', 'js'),
    ['-1a.m'],
  ],
  [
    'a packed copy, a later step renames the page',
    `${step('gz', 'for f in dist/?; do [ ! -e $f ] || cp $f $f.gz; done; true', '', "dependsOn: ['js'], cache: false").replace(', clean: false', '')},
     ${step('last', rename('$f.m'), '', "dependsOn: ['gz'], cache: true")}`,
    ['.gz', '.m'],
  ],
])(
  'what a step makes of a page that is gone stays, and goes with its source (%s)',
  async (_, steps, ends) => {
    await start(`${step('js', BY('.r/'), "'lib/**'", 'cache: false')}, ${steps}`)
    const pages = (names: string[]): string[] => names.flatMap((f) => ends.map((e) => f + e))
    await lib('z', 'z0')
    for (let i = 0; i < 4; i++) {
      if (i === 2) await lib('x', 'x1')
      await build('last')
      expect(dist()).toEqual(pages(['x', 'y', 'z']))
    }
    for (const e of ends) expect(holds(`x${e}`)).toStartWith('x1')
    await rm(path.join(app, 'lib/z'))
    await build('last')
    await build('last')
    // The last step of the packed ones keeps its outputs, an old one's too.
    expect(dist().filter((f) => f !== 'z.m')).toEqual(pages(['x', 'y']))
  },
  TIMEOUT,
)

it(
  'minified pages stay once a last step removes the plain ones, and go with their source',
  async () => {
    const min =
      'for f in dist/?.d; do [ ! -e $f ] || cp $f ${f%.d}.min.d; done; cp src/*.css dist/; true'
    const plain = 'for f in dist/?.d; do [ ! -e $f ] || rm $f; done; true'
    await start(
      `${step('types', `mkdir -p dist; ${TYPES}`, "'lib/**'", 'cache: false')},
       ${step('min', min, "'src/*.css'", "dependsOn: ['types'], cache: false").replace(', clean: false', '')},
       ${last(plain, 'min')}`,
    )
    await src('x.css', 'c')
    await src('y.css', 'c')
    for (let i = 0; i < 4; i++) {
      if (i === 2) await lib('x', 'x1')
      await build('last')
      expect(dist()).toEqual(['x.css', 'x.min.d', 'y.css', 'y.min.d'])
    }
    expect(holds('x.min.d')).toBe('x1')
    // Of a source of its own, whatever name that has.
    await rm(path.join(app, 'src/x.css'))
    await build('last')
    expect(dist()).toEqual(['x.min.d', 'y.css', 'y.min.d'])
    await rm(path.join(app, 'lib/y'))
    await build('last')
    expect(dist()).toEqual(['x.min.d', 'y.css'])
  },
  TIMEOUT,
)

it.each([[false], [true]])(
  'pages stay after an edit where a later step hard links them (cached: %p)',
  async (cached) => {
    const link = 'for f in dist/?; do ln -f $f $f.l; done'
    // `cp` writes in place, as tsc does: the link changes with the page.
    await start(
      `${step('js', BY('.r/'), "'lib/**'", `cache: ${cached}`)},
       ${step('last', link, '', `dependsOn: ['js'], cache: ${cached}`)}`,
    )
    await build('last')
    for (const x of ['x1', 'x2']) {
      await lib('x', x)
      for (let i = 0; i < 2; i++) {
        await build('last')
        expect(dist()).toEqual(['x', 'x.l', 'y', 'y.l'])
        expect(holds('x.l')).toStartWith(x)
      }
    }
  },
  TIMEOUT,
)

it.each([
  ['one file', '', ['all']],
  ['two files', 'cp dist/all dist/all.map;', ['all', 'all.map']],
  ['one file, and copies its own inputs', 'cp src/*.txt dist/;', ['a.txt', 'all', 'b.txt']],
  [
    'one file, and pages of its own inputs',
    'for f in src/*.txt; do cp $f dist/$(basename $f .txt).html; done;',
    ['a.html', 'all', 'b.html'],
  ],
  ['a file named like an input', '[ ! -e dist/all ] || mv dist/all dist/a.js;', ['a.js']],
])(
  'what a last step makes of all pages it removes stays (%s)',
  async (_, more, files) => {
    const roll = `for f in dist/x dist/y; do [ ! -e $f ] || { cat $f >> dist/all; rm $f; }; done; ${more} true`
    await start(
      `${step('js', BY('.r/'), "'lib/**'", 'cache: false')}, ${last(roll, 'js').replace('files: []', "files: ['src/*.txt']")}`,
    )
    for (const f of ['a.txt', 'b.txt']) await src(f, f)
    for (let i = 0; i < 3; i++) {
      await build('last')
      expect(dist()).toEqual(files)
    }
    await rm(path.join(app, 'src/b.txt'))
    await build('last')
    expect(dist()).toEqual(files.filter((f) => !f.startsWith('b.')))
  },
  TIMEOUT,
)

it.each([
  ['moves', 'cache: false', 'for f in dist/in/*; do [ ! -e $f ] || mv $f dist/; done'],
  ['moves', 'cache: true', 'for f in dist/in/*; do [ ! -e $f ] || mv $f dist/; done'],
  [
    'joins',
    'cache: false',
    'for f in dist/in/*; do [ ! -e $f ] || { cat $f >> dist/a; cat $f >> dist/b; rm $f; }; done',
  ],
])(
  'what a last step renames of pages a step before it %s stays (%s)',
  async (does, cache, middle) => {
    const compile = BY('.r/').replaceAll('dist', 'dist/in')
    await start(
      `${step('js', compile, "'lib/**'", 'cache: false')},
       ${step('mid', middle, '', `dependsOn: ['js'], ${cache}`).replace(', clean: false', '')},
       ${last(rename('$f.m'), 'mid')}`,
    )
    const pages = does === 'moves' ? ['x.m', 'y.m'] : ['a.m', 'b.m']
    for (let i = 0; i < 4; i++) {
      if (i === 2 && does === 'moves') await lib('x', 'x1')
      await build('last')
      expect(dist().filter((f) => f !== 'in')).toEqual(pages)
    }
  },
  TIMEOUT,
)

it.each([
  ['a hash', 'cache: false', 'mv $f $f-1a', ['x.min.d-1a', 'y.min.d-1a']],
  ['a hash', 'cache: true', 'mv $f $f-1a', ['x.min.d-1a', 'y.min.d-1a']],
  ['one bundle', 'cache: false', 'cat $f >> dist/all; rm $f', ['all']],
])(
  'minified pages a last step gives %s stay, the plain ones removed before (%s)',
  async (to, cache, does, pages) => {
    const each = (glob: string, command: string): string =>
      `for f in dist/${glob}; do [ ! -e $f ] || { ${command}; }; done`
    const min = step(
      'min',
      each('?.d', 'cp $f ${f%.d}.min.d'),
      '',
      `dependsOn: ['types'], ${cache}`,
    )
    const plain = step('plain', each('?.d', 'rm $f'), '', "dependsOn: ['min'], cache: false")
    await start(
      `${step('types', `mkdir -p dist; ${TYPES}`, "'lib/**'", 'cache: false')},
       ${cache === 'cache: true' ? min : min.replace(', clean: false', '')},
       ${plain}, ${last(each('*.min.d', does), 'plain')}`,
    )
    for (let i = 0; i < 4; i++) {
      if (i === 2) await lib('x', 'x1')
      await build('last')
      expect(dist()).toEqual(pages)
    }
    if (to === 'a hash') expect(holds('x.min.d-1a')).toBe('x1')
  },
  TIMEOUT,
)

it.each(['cache: false', 'cache: true'])(
  'pages moved behind a step that writes each page it finds anew stay (%s)',
  async (cache) => {
    const each = (glob: string, command: string): string =>
      `for f in ${glob}; do [ ! -f $f ] || { ${command}; }; done`
    const min = step(
      'min',
      each('dist/* dist/in/*', 'cp $f .m; cat .m > $f'),
      '',
      `dependsOn: ['js'], ${cache}`,
    )
    await start(
      `${step('js', BY('.r/').replaceAll('dist', 'dist/in'), "'lib/**'", 'cache: false')},
       ${cache === 'cache: true' ? min : min.replace(', clean: false', '')},
       ${last(each('dist/in/*', 'mv $f dist/'), 'min')}`,
    )
    for (let i = 0; i < 6; i++) {
      if (i === 3) await lib('x', 'x1')
      await build('last')
      expect(dist().filter((f) => f !== 'in')).toEqual(['x', 'y'])
    }
    expect(holds('x')).toBe('x1')
  },
  TIMEOUT,
)

it.each(['', ', clean: false'])(
  'moved pages stay after an edit where a cached step behind writes into them (%p)',
  async (clean) => {
    const move = 'for f in dist/in/*; do [ ! -e $f ] || mv $f dist/; done'
    const banner = 'for f in dist/*; do [ ! -f $f ] || grep -q banner $f || echo banner >> $f; done'
    await start(
      `${step('js', BY('.r/').replaceAll('dist', 'dist/in'), "'lib/**'", 'cache: false')},
       ${last(move, 'js')},
       ${step('ban', banner, "'package.json'", "dependsOn: ['last'], cache: true").replace(', clean: false', clean)}`,
    )
    for (const x of ['x1', 'x2', 'x3']) {
      for (let i = 0; i < 2; i++) {
        await build('ban')
        expect(dist().filter((f) => f !== 'in')).toEqual(['x', 'y'])
      }
      await lib('x', x)
    }
    await rm(path.join(app, 'lib/y'))
    await build('ban')
    await build('ban')
    // A step that keeps its outputs keeps an old one's page too, as before.
    if (clean === '') expect(dist()).not.toContain('y')
    expect(holds('x')).toStartWith('x3')
  },
  TIMEOUT,
)

it(
  'renamed pages stay after an edit where one step behind changes their rights and the next writes into them',
  async () => {
    await start(
      `${step('js', BY('.r/'), "'lib/**'", 'cache: false')},
       ${last(rename('$f.m'), 'js')},
       ${step('one', 'for f in dist/x*; do [ ! -f $f ] || chmod +x $f; done', '', "dependsOn: ['last'], cache: false").replace(', clean: false', '')},
       ${step('two', 'for f in dist/*; do [ ! -f $f ] || { sed s/@/a/ $f > t; cat t > $f; }; done', "'package.json'", "dependsOn: ['one'], cache: true").replace(', clean: false', '')}`,
    )
    for (const x of ['x1', 'x2', 'x3']) {
      for (let i = 0; i < 2; i++) {
        await build('two')
        expect(dist()).toEqual(['x.m', 'y.m'])
      }
      await lib('x', x)
    }
    await rm(path.join(app, 'lib/y'))
    await build('two')
    await build('two')
    expect(dist()).toEqual(['x.m'])
    expect(holds('x.m')).toStartWith('x3')
  },
  TIMEOUT,
)
