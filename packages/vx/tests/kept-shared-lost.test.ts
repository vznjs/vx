// A tool that writes only what its record names as changed, the record beside `dist` and declared
// nowhere (`tsc --incremental`): a `dist` cleared or a page left out does not come back.
import { rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { build, change, start } from './helpers/joined-steps.js'
import { app, dist, holds, removeEach, root, src, TIMEOUT } from './helpers/kept-shared-dist.js'
import { vx } from './helpers/vx.js'
import {
  COMPILE,
  SLOW,
  banner,
  js,
  killedIn,
  later,
  lib,
  slow,
  step,
} from './helpers/recorded-steps.js'

removeEach()

it(
  'only the page of a deleted source goes behind a cached banner',
  async () => {
    await start(`${js()}, ${banner('js')}`)
    await src('version', '1.0')
    await build('banner')
    await lib('z', 'z0')
    await build('banner')
    await rm(path.join(app, 'lib/z'))
    await build('banner')
    expect(dist()).toEqual(['x', 'y'])
    await lib('x', 'x1')
    await build('banner')
    expect(dist().map(holds)).toEqual(['x1\n1.0', 'y0\n1.0'])
    await build('banner')
    expect(dist()).toEqual(['x', 'y'])
  },
  TIMEOUT,
)

it.each([
  ['nine builds there', 9, false],
  ['the first state known by its entries alone', 2, true],
])(
  'only the page of another branch goes, back from it (%s)',
  async (_, builds, pulled) => {
    await start(`${js()}, ${banner('js')}`)
    await src('version', '1.0')
    await build('banner')
    if (pulled)
      for (const f of ['dist', '.rec-js', '../../.vx/cache/kept'])
        await rm(path.join(app, f), { recursive: true })
    for (let i = 0; i < builds; i++) {
      await lib('z', `z${i}`)
      await build('banner')
    }
    await rm(path.join(app, 'lib/z'))
    await rm(path.join(app, '.rec-js/z'))
    for (let i = 0; i < 2; i++) {
      await build('banner')
      expect(dist()).toEqual(['x', 'y'])
    }
    await lib('x', 'x1')
    await build('banner')
    expect(dist().map(holds)).toEqual(['x1\n1.0', 'y0\n1.0'])
  },
  TIMEOUT,
)

it(
  'a banner a formatter kept is in the entry after its settings change',
  async () => {
    // As a formatter: every page anew, the banner still in it.
    const format = 'for f in dist/*; do sed -i "1s/;*$/$(cat src/semi)/" $f; done'
    await start(
      `${js()}, ${step('fmt', format, "'src/semi'", "dependsOn: ['js'], cache: false")}, ${banner('fmt')}`,
    )
    await src('version', '1.0')
    await src('semi', ';')
    await build('banner')
    await src('semi', '')
    await build('banner')
    const pages = ['x0\n1.0', 'y0\n1.0']
    expect(dist().map(holds)).toEqual(pages)
    for (const f of ['dist', '.rec-js']) await rm(path.join(app, f), { recursive: true })
    await rm(path.join(root, '.vx/cache/kept'), { recursive: true })
    expect(await build('banner')).toContain('restored-local')
    expect(dist().map(holds)).toEqual(pages)
  },
  TIMEOUT,
)

it.each([true, false])(
  'a vx killed in a later task leaves the pages of a build that had ended (cached: %p)',
  async (cached) => {
    await start(`${js(cached)}, ${later()}`)
    await build('later')
    await lib('x', 'x1')
    await killedIn('later')
    await lib('y', 'y1')
    await build('js')
    expect(dist().map(holds)).toEqual(['x1', 'y1'])
  },
  TIMEOUT,
)

it.each([
  ['written', 'echo HALF > dist/x'],
  ['removed', 'rm dist/x'],
])(
  'not where that task had %s one of them, declared nowhere',
  async (_, does) => {
    const declared = js().replaceAll('.rec-js', 'dist/.rec')
    await start(`${declared}, ${later(`[ ! -e hold ] || ${does}; `)}`)
    await build('later')
    await lib('x', 'x1')
    await killedIn('later')
    await lib('y', 'y1')
    await build('js')
    expect(holds('x')).toBe('x1')
  },
  TIMEOUT,
)

it.each([
  ['SIGINT', false],
  ['SIGINT', true],
  ['SIGKILL', false],
  ['SIGKILL', true],
] as const)(
  'a build stopped half way loses no other page (%s, cached: %p)',
  async (signal, cached) => {
    await start(slow(cached))
    await writeFile(path.join(app, 'gen'), '')
    await build('js')
    await lib('x', 'x1')
    await killedIn('js', signal)
    await lib('x', 'x2')
    expect(await build('js')).not.toContain('runs again')
    expect(dist().map(holds)).toEqual(['x2', 'y0'])
  },
  TIMEOUT,
)

it.each([true, false])(
  'a page a stopped build had cut is made again though its edit is undone (cached: %p)',
  async (cached) => {
    await start(slow(cached, 'dist/.rec'))
    await writeFile(path.join(app, 'gen'), '')
    await build('js')
    await lib('x', 'x1')
    await killedIn('js', 'SIGINT')
    await lib('x', 'x0')
    await lib('y', 'y1')
    expect(await build('js')).toContain('runs again from clean outputs')
    expect(['x', 'y'].map(holds)).toEqual(['x0', 'y1'])
    await build('js')
    expect(['x', 'y'].map(holds)).toEqual(['x0', 'y1'])
  },
  TIMEOUT,
)

it(
  'a page a stopped build had removed is made again once its source is back',
  async () => {
    const drop = 'for r in dist/.rec/*; do b=$(basename $r); [ -e lib/$b ] || rm -f dist/$b; done; '
    const hold = '[ ! -e hold ] || { touch gen; while [ -e hold ]; do sleep 0.02; done; }; '
    const forget = 'for r in dist/.rec/*; do [ -e lib/$(basename $r) ] || rm -f $r; done; '
    const command = `mkdir -p dist/.rec; ${drop}${hold}${forget}${COMPILE.replaceAll('.rec-js', 'dist/.rec')}`
    await start(step('js', command, "'lib/**'", 'cache: false'))
    await writeFile(path.join(app, 'gen'), '')
    await build('js')
    await rm(path.join(app, 'lib/x'))
    await killedIn('js', 'SIGINT')
    await lib('x', 'x0')
    await lib('y', 'y1')
    await build('js')
    expect(['x', 'y'].map(holds)).toEqual(['x0', 'y1'])
  },
  TIMEOUT,
)

it(
  'what the first of two stopped builds cut goes too',
  async () => {
    // The second one is stopped before it writes a page.
    const early = '[ ! -e early ] || { touch gen; while [ -e hold ]; do sleep 0.02; done; }; '
    const command = (early + SLOW).replaceAll('.rec-js', 'dist/.rec')
    await start(step('js', command, "'lib/**'", 'cache: false'))
    await writeFile(path.join(app, 'gen'), '')
    await build('js')
    await lib('x', 'x1')
    await killedIn('js', 'SIGINT')
    await writeFile(path.join(app, 'early'), '')
    await killedIn('js', 'SIGINT')
    await rm(path.join(app, 'early'))
    await lib('x', 'x0')
    await lib('y', 'y1')
    await build('js')
    expect(['x', 'y'].map(holds)).toEqual(['x0', 'y1'])
  },
  TIMEOUT,
)

it(
  'a command that fails without a file a stopped build had cut gets it back in its next run',
  async () => {
    const command = `${SLOW.replaceAll('.rec-js', 'dist/.rec')}; cat dist/x`
    await start(step('js', command, "'lib/**'", 'cache: false'))
    await writeFile(path.join(app, 'gen'), '')
    await build('js')
    await lib('x', 'x1')
    await killedIn('js', 'SIGINT')
    await lib('x', 'x0')
    expect((await vx(root, ['run', 'packages/app#js'])).code).toBe(1)
    await build('js')
    expect(['x', 'y'].map(holds)).toEqual(['x0', 'y0'])
  },
  TIMEOUT,
)

it.each([true, false])(
  'a step once cached is not judged by its entry of then, with a source gone since (dist cleaned by hand: %p)',
  async (byHand) => {
    // Else the tool takes the page of a deleted source away itself.
    const gone =
      'for f in .rec-js/*; do [ -e lib/$(basename $f) ] || rm -f $f dist/$(basename $f); done; '
    const as = (cached: boolean): string =>
      step('js', (byHand ? '' : gone) + COMPILE, "'lib/**'", `cache: ${cached}`)
    await start(as(true))
    await lib('z', 'z0')
    await build('js')
    await change(as(false))
    await rm(path.join(app, 'lib/z'))
    if (byHand)
      for (const d of ['dist', '.rec-js']) await rm(path.join(app, d), { recursive: true })
    await build('js')
    expect(dist()).toEqual(['x', 'y'])
    await lib('x', 'x1')
    await build('js')
    expect(dist().map(holds)).toEqual(['x1', 'y0'])
  },
  TIMEOUT,
)

// `bun build` cached and `tsc` for types not, in one `dist`: the types' record says they are made.
const bundle = step('js', 'mkdir -p dist; cp lib/* dist/', "'lib/**'", 'cache: true')
const TYPES =
  'mkdir -p dist .rec; for f in lib/*; do b=$(basename $f); cmp -s $f .rec/$b || { cp $f dist/$b.d; cp $f .rec/; }; done'
const types = step('types', TYPES, "'lib/**'", "dependsOn: ['js'], cache: false")

it(
  'an edit leaves the types of all other sources beside a cached bundler',
  async () => {
    await start(`${bundle}, ${types}`)
    await build('types')
    await lib('x', 'x1')
    await build('types')
    expect(dist()).toEqual(['x', 'x.d', 'y', 'y.d'])
    // A run that has nothing to do writes none either.
    await build('types')
    await lib('y', 'y1')
    await build('types')
    expect(dist().map(holds)).toEqual(['x1', 'x1', 'y1', 'y1'])
    // The bundler's entry is its own pages alone.
    for (const d of ['dist', '.rec']) await rm(path.join(app, d), { recursive: true })
    await build('js')
    expect(dist()).toEqual(['x', 'y'])
  },
  TIMEOUT,
)

it.each([1, 2])(
  'nor does a change of the banner behind them take the types (builds before it: %p)',
  async (builds) => {
    await start(`${bundle}, ${types}, ${banner('types')}`)
    await src('version', '-v1')
    for (let i = 0; i < builds; i++) await build('banner')
    await src('version', '-v2')
    await build('banner')
    expect(dist()).toEqual(['x', 'x.d', 'y', 'y.d'])
    await lib('x', 'x1')
    await build('banner')
    expect(dist()).toEqual(['x', 'x.d', 'y', 'y.d'])
    expect(holds('x.d')).toBe('x1\n-v2')
  },
  TIMEOUT,
)

it(
  'a page of the cached step no entry names goes with its source, though an uncached one wrote it again',
  async () => {
    const stamp = step(
      'stamp',
      'for f in dist/*; do grep -q s $f || echo s >> $f; done',
      '',
      "dependsOn: ['js'], cache: false",
    )
    await start(`${bundle}, ${stamp}, ${banner('stamp')}`)
    await src('version', '-v1')
    await build('banner')
    await lib('z', 'z0')
    await build('banner', '--no-cache')
    await rm(path.join(app, 'lib/z'))
    await build('js')
    expect(dist()).toEqual(['x', 'y'])
  },
  TIMEOUT,
)

it.each([
  ['a cleaned cache, then two edits', false],
  ['a hit after it', true],
])(
  "a banner step's entry takes no compiled page along (%s)",
  async (_, hit) => {
    const css = step('css', 'mkdir -p dist; cp src/page dist/a', "'src/page'", 'cache: true')
    const compile = step('js', COMPILE, "'lib/**'", "dependsOn: ['css'], cache: false")
    const stamp = banner('js').replace('dist/*;', 'dist/[xyz];')
    await start(`${css}, ${compile}, ${stamp}`)
    await src('version', '-v1')
    await src('page', 'p0')
    await build('banner')
    await rm(path.join(root, '.vx/cache/kept'), { recursive: true })
    if (hit) {
      await rm(path.join(app, 'dist/a'))
      await build('banner')
    }
    await src('page', 'p1')
    await build('banner')
    expect(dist()).toEqual(['a', 'x', 'y'])
    for (const name of ['z', 'x']) {
      await lib(name, `${name}1`)
      await build('banner')
      expect(dist()).toEqual(['a', 'x', 'y', 'z'])
      expect(holds('y')).toContain('-v1')
    }
  },
  TIMEOUT,
)

it.each([false, true])(
  'a compile step that gets `cache: true` keeps its pages as another step goes, less one whose source went (%p)',
  async (gone) => {
    const types = step('types', 'mkdir -p dist; cp lib/x dist/x.d', "'lib/**'", 'cache: false')
    const compile = (cached: boolean): string =>
      step('js', COMPILE, "'lib/**'", `dependsOn: ['types'], cache: ${cached}`).replace(
        "files: ['dist/**']",
        cached ? "files: ['dist/**', '.rec-js/**']" : '$&',
      )
    const stamp = banner('js').replace('dist/*;', 'dist/[x-z];')
    const copy = step(
      'last',
      'cp src/version dist/v',
      "'src/version'",
      "dependsOn: ['banner'], cache: true",
    )
    const [last, more] = gone ? ['banner', ''] : ['last', `, ${copy}`]
    await start(`${types}, ${compile(false)}, ${stamp}${more}`)
    await src('version', '-v1')
    if (gone) await lib('z', 'z0')
    await build(last)
    if (gone) await rm(path.join(app, 'lib/z'))
    await change(`${types}, ${compile(true)}, ${stamp}${more}`)
    await build(last)
    await change(`${types}, ${compile(true)}, ${stamp}`)
    for (const text of ['x1', 'x2']) {
      await lib('x', text)
      await build('banner')
      expect(dist()).toEqual([...(gone ? [] : ['v']), 'x', 'x.d', 'y'])
      expect(holds('x')).toBe(`${text}\n-v1`)
    }
  },
  TIMEOUT,
)

it(
  'a compile step that gets `cache: true` after a build from nothing leaves the types',
  async () => {
    const compile = (cached: boolean): string =>
      cached ? js(true).replace("files: ['dist/**']", "files: ['dist/**', '.rec-js/**']") : js()
    const types = step(
      'types',
      COMPILE.replaceAll('.rec-js', '.rec').replace('cp $f dist/', 'cp $f dist/$(basename $f).d'),
      "'lib/**'",
      "dependsOn: ['js'], cache: false",
    )
    const last = step(
      'last',
      'cp src/version dist/v',
      "'src/version'",
      "dependsOn: ['types'], cache: true",
    )
    await start(`${compile(false)}, ${types}, ${last}`)
    await src('version', 'v1')
    await build('last')
    for (const d of ['dist', '.rec', '.rec-js']) await rm(path.join(app, d), { recursive: true })
    await build('last')
    await change(`${compile(true)}, ${types}, ${last}`)
    for (const text of ['y0', 'y1']) {
      await lib('y', text)
      await build('last')
      expect(dist()).toEqual(['v', 'x', 'x.d', 'y', 'y.d'])
      expect(holds('y.d')).toBe(text)
    }
  },
  TIMEOUT,
)

it.each([['--force'], ['--no-cache']])(
  'nor does a %s run after vx lost its notes, with a step between that clears its outputs',
  async (flag) => {
    const ban = banner('js').replace(', clean: false', '').replace('cache: true', 'cache: false')
    const min = step(
      'min',
      'for f in dist/*; do grep -q min $f || echo min >> $f; done',
      "'src/version'",
      "dependsOn: ['banner'], cache: true",
    )
    await start(`${js()}, ${ban}, ${min}`)
    await src('version', '-v1')
    await build('min')
    // The entries stay, as in the store the checkouts of a machine share.
    await rm(path.join(root, '.vx/cache/kept'), { recursive: true })
    await build('min')
    await build('min', flag)
    await build('min')
    await lib('y', 'y1')
    await build('min')
    expect(dist()).toEqual(['x', 'y'])
    expect(holds('y')).toStartWith('y1')
  },
  TIMEOUT,
)
