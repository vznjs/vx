// A config changed, or a source saved in mid-build, beside a tool whose record is declared nowhere
// (`tsc --incremental`): what it made stays in the `dist` it shares, as no later run writes it again.
import { existsSync } from 'node:fs'
import { rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { build, change, start } from './helpers/joined-steps.js'
import { app, dist, holds, removeEach, src, TIMEOUT } from './helpers/kept-shared-dist.js'
import {
  COMPILE,
  killedIn,
  banner,
  js,
  RECORDED,
  lib,
  step,
  touch,
} from './helpers/recorded-steps.js'

removeEach()

const TYPES =
  'mkdir -p dist .rec; for f in lib/*; do b=$(basename $f); cmp -s $f .rec/$b || { cp $f dist/$b.d; cp $f .rec/; }; done'
const types = (name = 'types', command = TYPES): string =>
  step(name, command, "'lib/**'", "dependsOn: ['js'], cache: false")
// Cached, with its record an output: what the docs ask for.
const recorded = js(true).replace("files: ['dist/**']", "files: ['dist/**', '.rec-js/**']")
const bundle = step('js', 'mkdir -p dist; cp lib/* dist/', "'lib/**'", 'cache: true')
const all = ['x', 'x.d', 'y', 'y.d']

it.each([
  ['alone', ''],
  ['a cached banner behind', `, ${banner('types')}`],
])(
  'a compile step that gets `cache: true` leaves the types (%s)',
  async (_, behind) => {
    const last = behind === '' ? 'types' : 'banner'
    await start(`${js()}, ${types()}${behind}`)
    await src('version', '-v1')
    await build(last)
    await change(`${recorded}, ${types()}${behind}`)
    await build(last)
    expect(dist()).toEqual(all)
    await lib('y', 'y1')
    await build(last)
    expect(dist()).toEqual(all)
    expect(holds('y.d')).toStartWith('y1')
    // Its entry is its own pages alone.
    for (const d of ['dist', '.rec', '.rec-js']) await rm(path.join(app, d), { recursive: true })
    await build('js')
    expect(dist()).toEqual(['x', 'y'])
  },
  TIMEOUT,
)

it(
  'a source saved while the compile step runs costs no types at the next build',
  async () => {
    const command = RECORDED
    await start(`${recorded.replace(COMPILE, command)}, ${types()}`)
    await build('types')
    await lib('x', 'x1')
    await touch('hold')
    const run = build('types')
    while (!existsSync(path.join(app, 'gen'))) await Bun.sleep(5)
    await lib('y', 'y1')
    await rm(path.join(app, 'hold'))
    await run
    await build('types')
    expect(dist().map(holds)).toEqual(['x1', 'x1', 'y1', 'y1'])
  },
  TIMEOUT,
)

it(
  'nor does a stop in it, at the next build or at the hit after that',
  async () => {
    await start(`${recorded.replace(COMPILE, RECORDED)}, ${types()}`)
    await build('types')
    await lib('x', 'x1')
    await touch('gen')
    await killedIn('js', 'SIGINT')
    await lib('x', 'x2')
    for (let i = 0; i < 2; i++) {
      await build('types')
      expect(dist().map(holds)).toEqual(['x2', 'x2', 'y0', 'y0'])
    }
  },
  TIMEOUT,
)

it.each(['types', 'banner'])(
  'nor does a page of the compile step deleted by hand, nor are they in its entry then (last: %s)',
  async (last) => {
    await start(`${recorded}, ${types()}${last === 'banner' ? `, ${banner('types')}` : ''}`)
    await src('version', '-v1')
    // The banner's entry knows no page of these.
    await build('types')
    await lib('x', 'x1')
    await rm(path.join(app, 'dist/x'))
    for (let i = 0; i < 2; i++) {
      await build(last)
      expect(dist()).toEqual(all)
      expect(holds('x')).toStartWith('x1')
    }
    for (const d of ['dist', '.rec', '.rec-js']) await rm(path.join(app, d), { recursive: true })
    await build('js')
    expect(dist()).toEqual(['x', 'y'])
  },
  TIMEOUT,
)

it(
  'a compile step with the default clean starts from an empty folder still',
  async () => {
    const list = 'mkdir -p dist; cp lib/* dist/; ls dist > dist/list'
    const cleans = step('js', list, "'lib/**'", 'cache: true').replace(', clean: false', '')
    await start(`${cleans}, ${types()}`)
    await build('types')
    await lib('y', 'y1')
    await build('types')
    expect(holds('list')).toBe('list\nx\ny')
  },
  TIMEOUT,
)

it(
  'a command that empties the folder itself has the types made anew, their record declared',
  async () => {
    const wipes = step('js', 'rm -rf dist; mkdir dist; cp lib/* dist/', "'lib/**'", 'cache: true')
    const known = types().replace("files: ['dist/**']", "files: ['dist/**', '.rec/**']")
    await start(`${wipes}, ${known}`)
    await build('types')
    await rm(path.join(app, 'dist/x'))
    await lib('y', 'y1')
    await build('types')
    expect(dist()).toEqual(all)
  },
  TIMEOUT,
)

it(
  'an output of the compile step written by hand is no page of its build',
  async () => {
    await start(`${recorded}, ${types()}`)
    await build('types', '--no-cache')
    await writeFile(path.join(app, '.rec-js/x'), 'HAND')
    await lib('y', 'y1')
    await build('types')
    expect(await Bun.file(path.join(app, '.rec-js/x')).text()).toBe('x0\n')
    expect(dist()).toEqual(all)
  },
  TIMEOUT,
)

it(
  'nor does an edit where a cached step between them lays its page again',
  async () => {
    const css = step(
      'css',
      'cp src/style dist/css',
      "'src/style'",
      "dependsOn: ['js'], cache: true",
    )
    await start(`${bundle}, ${css}, ${types().replace("['js']", "['css']")}`)
    await src('style', 'a')
    await build('types')
    for (const text of ['x1', 'x2']) {
      await lib('x', text)
      await build('types')
      expect(dist()).toEqual(['css', ...all])
      expect(holds('x.d')).toBe(text)
    }
  },
  TIMEOUT,
)

it(
  'nor does a source added and deleted again',
  async () => {
    await start(`${bundle}, ${types()}`)
    await build('types')
    await lib('z', 'z0')
    await build('types')
    await rm(path.join(app, 'lib/z'))
    await build('types')
    expect(dist()).toEqual([...all, 'z.d'])
    await lib('x', 'x1')
    await build('types')
    expect(dist()).toEqual([...all, 'z.d'])
  },
  TIMEOUT,
)

it(
  'a renamed types step keeps the types it made under its old name',
  async () => {
    await start(`${bundle}, ${types()}`)
    await build('types')
    await change(`${bundle}, ${types('dts')}`)
    await build('dts')
    expect(dist()).toEqual(all)
    await lib('y', 'y1')
    await build('dts')
    expect(dist()).toEqual(all)
    // And back, as a branch switched to and fro.
    await change(`${bundle}, ${types()}`)
    await lib('x', 'x1')
    await build('types')
    expect(dist().map(holds)).toEqual(['x1', 'x1', 'y1', 'y1'])
  },
  TIMEOUT,
)

it.each([
  ['its command changed once before', false],
  ['a step behind it adds to the dist too', true],
])(
  'also where %s',
  async (_, behind) => {
    const chain = (name: string, command: string): string =>
      `${bundle}, ${types(name, command)}, ${banner(name).replace('cache: true', 'cache: false')}`
    const last = (name: string): string => (behind ? 'banner' : name)
    await start(chain('types', behind ? `${TYPES}; true` : TYPES))
    await src('version', '-v1')
    await build(last('types'))
    await change(chain('types', `${TYPES}; true`))
    await build(last('types'))
    await change(chain('dts', `${TYPES}; true`))
    await build(last('dts'))
    await lib('y', 'y1')
    await build(last('dts'))
    expect(dist()).toEqual(all)
  },
  TIMEOUT,
)

it(
  'a step with another command is another step: the pages of the old one go',
  async () => {
    const maps = COMPILE.replaceAll('.rec-js', '.rec').replace('dist/;', 'dist/$(basename $f).map;')
    await start(`${bundle}, ${types()}`)
    await build('types')
    await change(`${bundle}, ${types('maps', maps)}`)
    await rm(path.join(app, '.rec'), { recursive: true })
    await lib('y', 'y1')
    await build('maps')
    expect(dist()).toEqual(['x', 'x.map', 'y', 'y.map'])
  },
  TIMEOUT,
)
