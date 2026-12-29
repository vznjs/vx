// An uncached step of `clean: false` behind a bundler of the default clean, in one `dist`: what each made stays,
// after a stop too.
import { readFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { build, start } from './helpers/joined-steps.js'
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
