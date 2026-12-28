// A later step of a shared `dist` renames or deletes pages that a step before it made, whose tool
// (`tsc --incremental`) does not write them again: they, and what was made of them, stay as built.
import { rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { build, change, start } from './helpers/joined-steps.js'
import { app, dist, holds, removeEach, root, src, TIMEOUT } from './helpers/kept-shared-dist.js'
import { lib, step, TYPES } from './helpers/recorded-steps.js'
import { vx } from './helpers/vx.js'
import { gitIn } from './helpers/workspace.js'

removeEach()

/** Writes what differs from its record. */
const BY = (record: string): string =>
  `mkdir -p dist .r; for f in lib/*; do b=$(basename $f); cmp -s $f ${record}$b || { cp $f dist/$b; cp $f ${record}$b; }; done`
it.each([
  ['a bundler', 'cp lib/* dist/', 'renames', ['x.d', 'x.m', 'y.d', 'y.m']],
  ['a bundler', 'cp lib/* dist/', 'deletes', ['x', 'x.d', 'y.d']],
  ['tsc', BY('.r/'), 'deletes', ['x', 'x.d', 'y.d']],
  ['tsc', BY('.r/'), 'renames', ['x.d', 'x.m', 'y.d', 'y.m']],
  ['tsc, its record in dist', BY('dist/.r-'), 'renames', ['x.d', 'x.m', 'y.d', 'y.m']],
])(
  'the types stay in the next builds behind %s as a last step takes its pages (%#)',
  async (_, command, does, pages) => {
    const last =
      does === 'deletes' ? 'rm -f dist/y' : 'for f in x y; do mv dist/$f dist/$f.m; done; true'
    await start(
      [
        step('js', `mkdir -p dist; ${command}`, "'lib/**'", 'cache: false'),
        step('types', TYPES, "'lib/**'", "dependsOn: ['js'], cache: false"),
        step('last', last, '', "dependsOn: ['types'], cache: false").replace(', clean: false', ''),
      ].join(', '),
    )
    for (let i = 0; i < 3; i++) {
      if (i === 2) await lib('x', 'x1')
      await build('last')
      expect(dist().filter((f) => !f.startsWith('.'))).toEqual(pages)
    }
  },
  TIMEOUT,
)

it.each([['with no edit'], ['after an edit'], ['its record declared, a page deleted by hand']])(
  'the types stay once their step is no longer cached, behind one that deletes a page (%s)',
  async (when) => {
    const task = (command: string, files: string, more: string): string =>
      `{ exec: { command: '${command}' }, inputs: { files: ['lib/**'] }, outputs: { files: [${files}]${more} }`
    const steps = (types: string): string =>
      `js: ${task('mkdir -p dist; cp lib/* dist/', "'dist/?'", ' }, cache: true')}, types: ${types},
       all: ${task('rm -f dist/y dist/y.d', "'dist/**'", ", clean: false }, dependsOn: ['js', 'types'], cache: true")}`
    const types = `mkdir -p dist; ${TYPES}`
    await start(steps(task(types, "'dist/*.d', '.rec/**'", ', clean: false }, cache: true')))
    await lib('z', 'z0')
    await build('all')
    const byHand = when.endsWith('by hand')
    if (byHand) await rm(path.join(app, 'dist/z.d'))
    await change(
      steps(
        task(
          types,
          byHand ? "'dist/*.d', '.rec/**'" : "'dist/*.d'",
          ', clean: false }, cache: false',
        ),
      ),
    )
    if (when === 'after an edit') await lib('x', 'x1')
    await build('all')
    await build('all')
    expect(dist()).toEqual(['x', 'x.d', 'z', 'z.d'])
    expect(holds('x.d')).toStartWith(when === 'after an edit' ? 'x1' : 'x')
  },
  TIMEOUT,
)

const last = (command: string, after: string): string =>
  step('last', command, '', `dependsOn: ['${after}'], cache: false`).replace(', clean: false', '')
const rename = (to: string): string => `for f in dist/?; do [ ! -e $f ] || mv $f ${to}; done`
it.each([
  ['renames', '.r/', '.m', last(rename('$f.m'), 'js')],
  ['gives a hash', 'dist/.r-', '-1a', last(rename('$f-1a'), 'js')],
  [
    'renames before one that deletes a page',
    '.r/',
    '.m',
    `${step('ren', rename('$f.m'), '', "dependsOn: ['js'], cache: true")}, ${last('rm -f dist/y.m', 'ren')}`,
  ],
])(
  'pages a step %s stay behind the tsc that made them (%#)',
  async (does, record, to, steps) => {
    await start(`${step('js', BY(record), "'lib/**'", 'cache: false')}, ${steps}`)
    await lib('z', 'z0')
    const pages = (does.includes('deletes') ? ['x', 'z'] : ['x', 'y', 'z']).map((f) => f + to)
    const held = (): string[] => dist().filter((f) => !f.startsWith('.'))
    for (let i = 0; i < 4; i++) {
      if (i === 2) await lib('x', 'x1')
      await build('last')
      expect(held()).toEqual(pages)
    }
    expect(holds(`x${to}`)).toStartWith('x1')
    if (to !== '.m' || does !== 'renames') return
    await rm(path.join(app, 'lib/z'))
    await build('last')
    expect(held()).toEqual(['x.m', 'y.m'])
  },
  TIMEOUT,
)

it(
  'a page a cached step deletes stays deleted once the step that made it is no longer cached',
  async () => {
    const js = step('js', BY('.r/'), "'lib/**'", 'cache: true')
    const del = step('last', 'rm -f dist/y', '', "dependsOn: ['js'], cache: true")
    await start(`${js.replace("'dist/**'", "'dist/**', '.r/**'")}, ${del}`)
    await build('last')
    await change(`${js.replace('cache: true', 'cache: false')}, ${del}`)
    await build('last')
    expect(dist()).toEqual(['x'])
    // As in a fresh clone.
    for (const d of ['dist', '.r']) await rm(path.join(app, d), { recursive: true })
    await build('last')
    expect(dist()).toEqual(['x'])
  },
  TIMEOUT,
)

it(
  'a page named otherwise than its source stays once a last step renamed it',
  async () => {
    const bundle =
      'mkdir -p dist .r; cat lib/* > .r/now; cmp -s .r/now dist/.r || { cp .r/now dist/k; cp .r/now dist/.r; }'
    await start(`${step('js', bundle, "'lib/**'", 'cache: false')}, ${last(rename('$f.m'), 'js')}`)
    for (let i = 0; i < 4; i++) {
      if (i === 2) await lib('x', 'x1')
      await build('last')
      expect(dist()).toEqual(['.r', 'k.m'])
    }
    expect(holds('k.m')).toStartWith('x1')
  },
  TIMEOUT,
)

it(
  'a renamed page of a step cached no longer goes with its source',
  async () => {
    const js = step('js', BY('.r/'), "'lib/**'", 'cache: true')
    const ren = last(rename('$f.m'), 'js')
    await start(`${js.replace("'dist/**'", "'dist/**', '.r/**'")}, ${ren}`)
    await build('last')
    await change(`${js.replace('cache: true', 'cache: false')}, ${ren}`)
    await build('last')
    expect(dist()).toEqual(['x.m', 'y.m'])
    await rm(path.join(app, 'lib/y'))
    await build('last')
    expect(dist()).toEqual(['x.m'])
  },
  TIMEOUT,
)

it(
  'the pages a cached step renamed stay as another step of the folder has an edit',
  async () => {
    const css = step('css', 'mkdir -p dist; cp src/style dist/css', "'src/style'", 'cache: true')
    const js = step('js', BY('.r/'), "'lib/**'", "dependsOn: ['css'], cache: false")
    const ren = step(
      'last',
      'for f in x y; do [ ! -e dist/$f ] || mv dist/$f dist/$f.m; done',
      '',
      "dependsOn: ['js'], cache: true",
    )
    await start(`${css}, ${js}, ${ren}`)
    for (const style of ['a', 'a', 'b', 'b', 'c', 'a']) {
      await src('style', style)
      await build('last')
      expect(dist()).toEqual(['css', 'x.m', 'y.m'])
      expect(holds('css')).toStartWith(style)
    }
    await lib('x', 'x1')
    await build('last')
    await build('last')
    expect(dist()).toEqual(['css', 'x.m', 'y.m'])
    expect(holds('x.m')).toBe('x1')
    // The entry of the first step holds its own page alone.
    await rm(path.join(app, 'dist'), { recursive: true })
    expect(await build('css')).toContain('restored')
    expect(dist()).toEqual(['css'])
  },
  TIMEOUT,
)

it(
  'a page of another step that has the name of a renamed one goes with its source',
  async () => {
    const css = step(
      'css',
      'mkdir -p dist; rm -f dist/*.css; cp src/*.css dist/',
      "'src/*.css'",
      'cache: true',
    )
    const js = step('js', BY('.r/'), "'lib/**'", "dependsOn: ['css'], cache: false")
    await start(`${css}, ${js}, ${last(rename('$f.m'), 'js')}`)
    await src('y.css', 'y')
    await build('last')
    await src('x.css', 'x')
    await build('last')
    expect(dist()).toEqual(['x.css', 'x.m', 'y.css', 'y.m'])
    await rm(path.join(app, 'src/x.css'))
    await build('last')
    expect(dist()).toEqual(['x.m', 'y.css', 'y.m'])
  },
  TIMEOUT,
)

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

it(
  'compiled pages stay as the notes of two steps that write into them are lost',
  async () => {
    const into = (text: string): string =>
      `for f in dist/?; do grep -q ${text} $f || echo ${text} >> $f; done`
    await start(
      [
        step('css', 'mkdir -p dist; cp src/style dist/css', "'src/style'", 'cache: true'),
        step('js', BY('.r/'), "'lib/**'", "dependsOn: ['css'], cache: false"),
        last(into('banner'), 'js').replace('last:', 'ban:').replace('cache: false', 'cache: true'),
        step('last', into('alias'), '', "dependsOn: ['ban'], cache: true"),
      ].join(', '),
    )
    await src('style', 'a')
    await build('last')
    await rm(path.join(root, '.vx/cache/kept'), { recursive: true })
    await build('last')
    await src('style', 'b')
    await build('last')
    expect(dist()).toEqual(['css', 'x', 'y'])
  },
  TIMEOUT,
)

it(
  'an old copy under a hashed name goes as its page is written again',
  async () => {
    const both =
      'mkdir -p dist .r; for f in lib/*; do b=$(basename $f); cmp -s $f .r/$b || { cp $f dist/$b.js; cp $f .r/$b; [ -e .r/$b.d ] || { echo d > dist/$b.d.ts; echo > .r/$b.d; }; }; done'
    const hash =
      'for b in x y; do for e in js d.ts; do f=dist/$b.$e; [ ! -e $f ] || { h=$(cksum < $f | cut -c1-4); cp $f dist/$b-$h.m$e; rm $f; }; done; done'
    await start(`${step('js', both, "'lib/**'", 'cache: false')}, ${last(hash, 'js')}`)
    for (let i = 0; i < 4; i++) {
      await lib('x', `x${i}`)
      await build('last')
      await build('last')
      expect(
        dist()
          .map((f) => f.replace(/-\d+/, ''))
          .toSorted(),
      ).toEqual(['x.md.ts', 'x.mjs', 'y.md.ts', 'y.mjs'])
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

it(
  'pages of one name in two folders each stay under their hashed name',
  async () => {
    const js =
      'for f in lib/*; do b=$(basename $f); mkdir -p dist/$b .r; cmp -s $f .r/$b || { cp $f dist/$b/index.js; cp $f .r/$b; }; done'
    const hash =
      'for d in dist/*; do [ ! -e $d/index.js ] || { mv $d/index.js $d/index-1a.js; echo map >> $d/index-1a.js; }; done'
    await start(`${step('js', js, "'lib/**'", 'cache: false')}, ${last(hash, 'js')}`)
    for (let i = 0; i < 4; i++) {
      if (i === 2) await lib('x', 'x1')
      await build('last')
      expect(holds('x/index-1a.js')).toStartWith(i < 2 ? 'x' : 'x1')
      expect(holds('y/index-1a.js')).toStartWith('y')
    }
  },
  TIMEOUT,
)

it(
  'renamed pages stay as a cached step before their tsc starts clean',
  async () => {
    const js = step('js', BY('.r/'), "'lib/**'", "dependsOn: ['types'], cache: false")
    const types = step('types', `mkdir -p dist; ${TYPES}`, "'lib/**'", 'cache: true').replace(
      "'dist/**'",
      "'dist/**', '.rec/**'",
    )
    const ren = step('ren', rename('$f.m'), '', "dependsOn: ['js'], cache: true")
    const del = last('rm -f dist/z.*', 'ren').replace('cache: false', 'cache: true')
    await start(`${types}, ${js}, ${ren}, ${del}`)
    await lib('z', 'z0')
    for (const edit of ['', 'x1', '', '', 'x2', '']) {
      if (edit !== '') await lib('x', edit)
      await build('last')
      expect(dist().filter((f) => f.endsWith('.m'))).toEqual(['x.m', 'y.m'])
    }
    expect(holds('x.m')).toBe('x2')
  },
  TIMEOUT,
)

it(
  "a colleague's hit after a step left the config empties no dist in the build behind it",
  async () => {
    const steps = (gz: boolean): string =>
      [
        step('types', `mkdir -p dist; ${TYPES}`, "'lib/**'", 'cache: false'),
        step('js', BY('.r/'), "'lib/**'", "dependsOn: ['types'], cache: true").replace(
          "'dist/**'",
          "'dist/**', '.r/**'",
        ),
        ...(gz
          ? [
              step(
                'gz',
                'for f in dist/?; do cp $f $f.gz; done',
                '',
                "dependsOn: ['js'], cache: false",
              ),
            ]
          : []),
        step(
          'last',
          'for f in dist/?; do grep -q banner $f || echo banner >> $f; done',
          '',
          `dependsOn: ['${gz ? 'gz' : 'js'}'], cache: true`,
        ),
      ].join(', ')
    await start(steps(true))
    // Both checkouts read one store.
    const env = { VX_CACHE_DIR: undefined, XDG_CACHE_HOME: `${root}-home` }
    const run = async (at = root): Promise<void> => {
      const r = await vx(at, ['run', 'packages/app#last'], { env })
      expect(r.code, r.text).toBe(0)
    }
    const clone = `${root}-clone`
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\ndist\n.r*\n')
    try {
      await run()
      await change(steps(false))
      await lib('x', 'x1')
      await run()
      await run()
      gitIn(root)('add', '-A')
      gitIn(root)('commit', '-q', '-m', 'edit')
      gitIn(root)('clone', '-q', root, clone)
      await writeFile(path.join(clone, 'packages/app/lib/x'), 'x2\n')
      await run(clone)
      await lib('x', 'x2')
      for (let i = 0; i < 3; i++) {
        await run()
        expect(dist().filter((f) => !f.endsWith('.gz'))).toEqual(['x', 'x.d', 'y', 'y.d'])
      }
    } finally {
      for (const d of [clone, `${root}-home`]) await rm(d, { recursive: true, force: true })
    }
  },
  TIMEOUT,
)
