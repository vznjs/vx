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
