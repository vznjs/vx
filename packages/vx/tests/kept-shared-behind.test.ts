// An uncached step of `clean: false` behind a bundler of the default clean, in one `dist`: what each made stays,
// after a stop too.
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { build, change, start } from './helpers/joined-steps.js'
import { app, dist, holds, removeEach, root, src, TIMEOUT } from './helpers/kept-shared-dist.js'
import { vx } from './helpers/vx.js'
import { killedIn, lib, step, touch, TYPES as INCREMENTAL } from './helpers/recorded-steps.js'

removeEach()

// Writes each page anew, as `tsc` without its record.
const TYPES =
  'for f in lib/*; do cp $f dist/$(basename $f).d; done; [ ! -e hold ] || { touch gen; while [ -e hold ]; do sleep 0.02; done; }'

it.each([false, true])(
  'a stop of the types step takes no page of a bundler of the default clean (cached: %p)',
  async (cached) => {
    await start(
      [
        step('js', 'mkdir -p dist; cp lib/* dist/', "'lib/**'", `cache: ${cached}`).replace(
          ', clean: false',
          '',
        ),
        step('types', TYPES, "'lib/**', 'src/**'", "dependsOn: ['js'], cache: false"),
        step('app', 'cat dist/* > out', '', "dependsOn: ['types'], cache: true").replace(
          "'dist/**'], clean: false",
          "'out']",
        ),
      ].join(', '),
    )
    await touch('gen')
    await build('app')
    // An edit after the stop, then none for the bundler: up to date behind the second one.
    for (const n of [1, 2]) {
      await lib('x', `x${n}`)
      await killedIn('types', 'SIGINT')
      if (n === 1) await lib('y', 'b')
      else await src('one', 'b1')
      await build('app')
      expect(dist()).toEqual(['x', 'x.d', 'y', 'y.d'])
      expect(dist().map(holds)).toEqual([`x${n}`, `x${n}`, 'b', 'b'])
      expect(readFileSync(path.join(app, 'out'), 'utf8')).toBe(`x${n}\nx${n}\nb\nb\n`)
    }
  },
  TIMEOUT,
)

it.each([
  ['once it wrote its page', false],
  ['after that, and an edit', true],
])(
  'a stop of an incremental types step loses none of its other pages (%s)',
  async (_, edited) => {
    const stop = '[ ! -e hold ] || { touch gen; while [ -e hold ]; do sleep 0.02; done; }'
    const command = edited
      ? `${INCREMENTAL}; ${stop}`
      : INCREMENTAL.replace('cp $f .rec/;', `${stop}; $&`)
    await start(
      [
        step('js', 'mkdir -p dist; cp lib/* dist/', "'lib/**'", 'cache: false').replace(
          "'dist/**'], clean: false",
          "'dist/?']",
        ),
        step('types', command, "'lib/**'", "dependsOn: ['js'], cache: false"),
      ].join(', '),
    )
    await touch('gen')
    await build('types')
    await lib('x', 'x1')
    await killedIn('types', 'SIGINT')
    if (edited) await lib('x', 'x2')
    const x = edited ? 'x2' : 'x1'
    for (const _ of [1, 2]) {
      await build('types')
      expect(dist()).toEqual(['x', 'x.d', 'y', 'y.d'])
      expect(dist().map(holds)).toEqual([x, x, 'y0', 'y0'])
    }
  },
  TIMEOUT,
)

it(
  'no types go in later builds with a banner behind them, no step cached',
  async () => {
    await start(
      [
        step('js', 'mkdir -p dist; cp lib/* dist/', "'lib/**'", 'cache: false').replace(
          "'dist/**'], clean: false",
          "'dist/?']",
        ),
        step('types', INCREMENTAL, "'lib/**'", "dependsOn: ['js'], cache: false"),
        step(
          'banner',
          'for f in dist/?; do echo banner >> $f; done',
          '',
          "dependsOn: ['types'], cache: false",
        ).replace(', clean: false', ''),
      ].join(', '),
    )
    for (const x of ['x0', 'x0', 'x0', 'x1', 'x1']) {
      await lib('x', x)
      await build('banner')
      expect(dist()).toEqual(['x', 'x.d', 'y', 'y.d'])
      expect(dist().map(holds)).toEqual([`${x}\nbanner`, x, 'y0\nbanner', 'y0'])
    }
  },
  TIMEOUT,
)

it.each([
  ['is put right', false, 'x2'],
  ['is put right, the bundler cached', true, 'x2'],
  ['is deleted, the bundler cached', true, undefined],
])(
  'a bundler that failed once its pages were written costs no types when the new source %s',
  async (_, cached, fixed) => {
    await start(
      [
        step(
          'js',
          'mkdir -p dist; cp lib/* dist/; ! grep -q bad dist/?',
          "'lib/**'",
          `cache: ${cached}`,
        ).replace("'dist/**'], clean: false", "'dist/?']"),
        step('types', INCREMENTAL, "'lib/**'", "dependsOn: ['js'], cache: false"),
      ].join(', '),
    )
    await build('types')
    await lib('z', 'bad')
    // Red twice: what the first left is the bundler's in the second one too.
    for (const _ of [1, 2]) expect((await vx(root, ['run', 'packages/app#types'])).code).toBe(1)
    expect(dist()).toContain('z')
    if (fixed === undefined) await rm(path.join(app, 'lib/z'))
    else await lib('z', fixed)
    const pages = ['x', 'x.d', 'y', 'y.d', ...(fixed === undefined ? [] : ['z', 'z.d'])]
    for (const _ of [1, 2]) {
      await build('types')
      expect(dist()).toEqual(pages)
    }
  },
  TIMEOUT,
)

it(
  'the page of a deleted source goes with a run of the bundler alone',
  async () => {
    await start(
      [
        step('js', 'mkdir -p dist; cp lib/* dist/', "'lib/**'", 'cache: true').replace(
          "'dist/**'], clean: false",
          "'dist/?']",
        ),
        step(
          'list',
          'ls dist > .l; mv .l dist/list',
          "'lib/**'",
          "dependsOn: ['js'], cache: false",
        ),
        step(
          'banner',
          'for f in dist/?; do grep -q banner $f || echo banner >> $f; done',
          '',
          "dependsOn: ['list'], cache: true",
        ),
      ].join(', '),
    )
    await build('banner')
    await lib('z', 'z0')
    await build('banner')
    await rm(path.join(app, 'lib/z'))
    await build('js')
    expect(dist()).not.toContain('z')
    for (const _ of [1, 2]) {
      await build('banner')
      expect(dist()).toEqual(['list', 'x', 'y'])
      expect(holds('list')).not.toContain('z')
      expect(['x', 'y'].map(holds)).toEqual(['x0\nbanner', 'y0\nbanner'])
    }
  },
  TIMEOUT,
)

it.each([
  ['nothing', 'dist', 'dist/?', undefined],
  ['a source edited', 'dist', 'dist/?', 'x1'],
  ['a source deleted', 'dist', 'dist/?', null],
  ['pages in a folder of their own', 'dist/esm', 'dist/esm/**', 'x1'],
] as const)(
  'the first build with no notes, as after an upgrade, keeps the types (%s)',
  async (_, dir, globs, edit) => {
    for (const cached of [true, false]) {
      await start(
        [
          step('js', `mkdir -p ${dir}; cp lib/* ${dir}/`, "'lib/**'", `cache: ${cached}`).replace(
            "'dist/**'], clean: false",
            `'${globs}']`,
          ),
          step('types', INCREMENTAL, "'lib/**'", "dependsOn: ['js'], cache: false"),
        ].join(', '),
      )
      await build('types')
      await rm(path.join(root, '.vx/cache'), { recursive: true })
      if (edit === null) await rm(path.join(app, 'lib/x'))
      else if (edit !== undefined) await lib('x', edit)
      for (const _ of [1, 2]) {
        await build('types')
        expect(dist()).toEqual(expect.arrayContaining(['x.d', 'y.d']))
      }
      if (typeof edit === 'string') expect(holds('x.d')).toBe(edit)
    }
  },
  TIMEOUT,
)

// As `tsc`: its record comes last.
const AT_END =
  'mkdir -p .rec; for f in lib/*; do b=$(basename $f); cmp -s $f .rec/$b || cp $f dist/$b.d; done; [ ! -e hold ] || { touch gen; while [ -e hold ]; do sleep 0.02; done; }; cp lib/* .rec/'

it.each([
  ['nothing written', false, true],
  ['nothing written', false, false],
  ['a page written', true, true],
  ['a page written', true, false],
])(
  'nor does a first build with no notes that is stopped lose any (%s, %p, the bundler cached: %p)',
  async (_, edited, cached) => {
    await start(
      [
        step('js', 'mkdir -p dist; cp lib/* dist/', "'lib/**'", `cache: ${cached}`).replace(
          "'dist/**'], clean: false",
          "'dist/?']",
        ),
        step('types', AT_END, "'lib/**'", "dependsOn: ['js'], cache: false"),
      ].join(', '),
    )
    await touch('gen')
    await lib('z', 'z0')
    await build('types')
    await rm(path.join(root, '.vx/cache'), { recursive: true })
    if (edited) await lib('y', 'y1')
    await killedIn('types', 'SIGINT')
    await lib('x', 'x1')
    for (const _ of [1, 2]) {
      await build('types')
      expect(dist()).toEqual(['x', 'x.d', 'y', 'y.d', 'z', 'z.d'])
      expect(['x.d', 'y.d', 'z.d'].map(holds)).toEqual(['x1', edited ? 'y1' : 'y0', 'z0'])
    }
  },
  TIMEOUT,
)

it(
  'nor a step whose names tell only of the end, its pages in another folder',
  async () => {
    await start(
      [
        step('js', 'mkdir -p dist/esm; cp lib/* dist/esm/', "'lib/**'", 'cache: true').replace(
          "'dist/**'], clean: false",
          "'dist/esm/**']",
        ),
        step('types', INCREMENTAL, "'lib/**'", "dependsOn: ['js'], cache: false").replace(
          'dist/**',
          'dist/**/*{y,.d}',
        ),
      ].join(', '),
    )
    await build('types')
    await rm(path.join(root, '.vx/cache'), { recursive: true })
    await build('types')
    expect(dist()).toEqual(['esm', 'x.d', 'y.d'])
  },
  TIMEOUT,
)

it(
  'a stylesheet beside is no page of the step whose own ones the bundler took',
  async () => {
    const once = 'mkdir -p .rec; cmp -s lib/x .rec/x || { cp lib/x dist/m; cp lib/x .rec/x; }'
    await start(
      [
        step(
          'js',
          'mkdir -p dist; cp lib/* dist/',
          "'lib/**'",
          "dependsOn: ['css'], cache: true",
        ).replace("'dist/**'], clean: false", "'dist/?']"),
        step('css', 'mkdir -p dist; echo c > dist/a.css', '', 'cache: true').replace(
          "'dist/**'], clean: false",
          "'dist/*.css']",
        ),
        step('min', once, "'lib/**'", "dependsOn: ['js', 'css'], cache: false").replace(
          "'dist/**'",
          "'dist/**', '.rec/**'",
        ),
      ].join(', '),
    )
    await build('min')
    await rm(path.join(root, '.vx/cache'), { recursive: true })
    await build('min')
    expect(dist()).toEqual(['a.css', 'm', 'x', 'y'])
  },
  TIMEOUT,
)

it.each([true, false])(
  'the first build of a clone, stopped once the types were recorded, costs none (the bundler cached: %p)',
  async (cached) => {
    const held = '[ ! -e hold ] || { touch gen; while [ -e hold ]; do sleep 0.02; done; }'
    await start(
      [
        step('js', 'mkdir -p dist; cp lib/* dist/', "'lib/**'", `cache: ${cached}`).replace(
          "'dist/**'], clean: false",
          "'dist/?']",
        ),
        step('types', `${INCREMENTAL}; ${held}`, "'lib/**'", "dependsOn: ['js'], cache: false"),
      ].join(', '),
    )
    expect((await vx(root, ['lock'])).code).toBe(0)
    await touch('gen')
    await killedIn('types', 'SIGINT')
    await lib('x', 'x1')
    for (const _ of [1, 2]) {
      await build('types')
      expect(dist()).toEqual(['x', 'x.d', 'y', 'y.d'])
      expect(['x.d', 'y.d'].map(holds)).toEqual(['x1', 'y0'])
    }
  },
  TIMEOUT,
)

// `tsc` and one more command after it: the stop comes once the record is written.
const THEN_HELD = `${INCREMENTAL}; [ ! -e hold ] || { touch gen; while [ -e hold ]; do sleep 0.02; done; }`
const pair = (types: string): string =>
  [
    step('js', 'mkdir -p dist; cp lib/* dist/', "'lib/**'", 'cache: true').replace(
      "'dist/**'], clean: false",
      "'dist/?']",
    ),
    step('types', types, "'lib/**'", "dependsOn: ['js'], cache: false"),
  ].join(', ')

it.each([
  ['a source is deleted', false],
  ['a second one is stopped after an edit, and a source is deleted', true],
])(
  'the first build of a clone is stopped and %s: only its page goes',
  async (_, twice) => {
    await start(pair(THEN_HELD))
    await lib('z', 'z0')
    expect((await vx(root, ['lock'])).code).toBe(0)
    await touch('gen')
    await killedIn('types', 'SIGINT')
    if (twice) {
      await lib('x', 'x1')
      await killedIn('types', 'SIGINT')
    }
    await rm(path.join(app, 'lib/z'))
    for (const _ of [1, 2]) {
      await build('types')
      expect(dist()).toEqual(['x', 'x.d', 'y', 'y.d'])
      expect(['x.d', 'y.d'].map(holds)).toEqual([twice ? 'x1' : 'x0', 'y0'])
    }
  },
  TIMEOUT,
)

it(
  'with no notes, an edit, a stop and another edit lose no page of the first edit',
  async () => {
    await start(pair(THEN_HELD))
    await touch('gen')
    await build('types')
    await rm(path.join(root, '.vx/cache'), { recursive: true })
    await lib('x', 'x1')
    await killedIn('types', 'SIGINT')
    await lib('y', 'y1')
    for (const _ of [1, 2]) {
      await build('types')
      expect(['x.d', 'y.d'].map(holds)).toEqual(['x1', 'y1'])
    }
  },
  TIMEOUT,
)

it(
  'a bundle of an edit that was undone is not laid again',
  async () => {
    // Its record lies in `dist`, and is not written yet as the stop comes.
    await start(
      pair(
        'cat lib/* > .now; cmp -s .now dist/record || { cp .now dist/all.d; [ ! -e hold ] || { touch gen; while [ -e hold ]; do sleep 0.02; done; }; cp .now dist/record; }',
      ),
    )
    await touch('gen')
    await build('types')
    await lib('x', 'x1')
    await killedIn('types', 'SIGINT')
    await lib('x', 'x0')
    await build('types')
    // Left out as before, which a person sees; the old bytes nobody would.
    expect(
      dist()
        .filter((f) => f === 'all.d')
        .map(holds),
    ).not.toContain('x1\ny0')
  },
  TIMEOUT,
)

it(
  'the page of a deleted source stays away, another of its name in the next folder',
  async () => {
    const each =
      'mkdir -p .rec; for f in lib/a/i lib/b/i; do [ -e $f ] || continue; b=$(basename $(dirname $f)); cmp -s $f .rec/$b || { mkdir -p dist/$b; cp $f dist/$b/i.d; cp $f .rec/$b; }; done; [ ! -e hold ] || { touch gen; while [ -e hold ]; do sleep 0.02; done; }'
    await start(pair(each))
    for (const f of ['a', 'b']) {
      await mkdir(path.join(app, 'lib', f))
      await lib(`${f}/i`, f)
    }
    for (const f of ['x', 'y']) await rm(path.join(app, 'lib', f))
    await change(pair(each).replace('cp lib/* dist/', 'cat lib/*/i > dist/i'))
    await touch('gen')
    await killedIn('types', 'SIGINT')
    await rm(path.join(app, 'lib/a/i'))
    await lib('a/k', 'k')
    await build('types')
    expect(existsSync(path.join(app, 'dist/a/i.d'))).toBe(false)
    expect(holds('b/i.d')).toBe('b')
  },
  TIMEOUT,
)
