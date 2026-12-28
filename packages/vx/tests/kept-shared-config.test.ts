// A config changed, or a source saved in mid-build, beside a tool whose record is declared nowhere
// (`tsc --incremental`): what it made stays in the `dist` it shares, as no later run writes it again.
import { existsSync } from 'node:fs'
import { rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { build, change, start } from './helpers/joined-steps.js'
import { app, dist, holds, removeEach, root, src, TIMEOUT } from './helpers/kept-shared-dist.js'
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
import { vx } from './helpers/vx.js'
import { gitIn } from './helpers/workspace.js'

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

// Its record is an output here: a clean start makes every page anew.
const known = types().replace("files: ['dist/**']", "files: ['dist/**', '.rec/**']")

it.each([
  ['made by hand', 'z'],
  ['deleted by hand', 'y'],
])(
  'a page of the types %s comes back, its record declared',
  async (how) => {
    await start(`${bundle}, ${known}`)
    await build('types')
    if (how === 'made by hand') {
      await lib('z', 'z0')
      expect(Bun.spawnSync(['sh', '-c', TYPES], { cwd: app }).exitCode).toBe(0)
    } else await rm(path.join(app, 'dist/y.d'))
    await rm(path.join(app, 'dist/x'))
    await lib('x', 'x1')
    await build('types')
    await build('types')
    expect(dist()).toEqual(how === 'made by hand' ? [...all, 'z', 'z.d'] : all)
  },
  TIMEOUT,
)

it(
  'nor is one that lay there before vx ran missing, with a step behind',
  async () => {
    const behind = banner('types').replace('cache: true', 'cache: false')
    await start(`${bundle}, ${known}, ${behind}`)
    await src('version', '-v1')
    expect(Bun.spawnSync(['sh', '-c', TYPES], { cwd: app }).exitCode).toBe(0)
    await lib('w', 'w0')
    await build('banner')
    await rm(path.join(app, 'dist/x'), { force: true })
    await lib('w', 'w1')
    await build('banner')
    await build('banner')
    expect(dist()).toEqual(['w', 'w.d', ...all])
  },
  TIMEOUT,
)

it(
  'a page a failed attempt wrote into is made anew',
  async () => {
    const command =
      'mkdir -p dist; cp lib/* dist/; [ ! -e fail ] || { rm fail; for f in dist/*; do echo BAD > $f; done; exit 1; }'
    const retried = step('js', command, "'lib/**'", 'cache: true')
    await start(`${retried.replace("' }, inputs", "', retries: 1 }, inputs")}, ${known}`)
    await build('types')
    await lib('x', 'x1')
    await touch('fail')
    await build('types')
    expect(dist().map(holds)).toEqual(['x1', 'x1', 'y0', 'y0'])
  },
  TIMEOUT,
)

it(
  'one with the same command that writes other pages is another step',
  async () => {
    const as = (name: string, ext: string): string =>
      step(
        name,
        'for f in lib/*; do cp $f dist/$(basename $f).$EXT; done',
        "'lib/**'",
        "dependsOn: ['js'], cache: false",
      ).replace("' }, inputs", `', env: { define: { EXT: '${ext}' } } }, inputs`)
    await start(`${bundle}, ${as('esm', 'mjs')}`)
    await build('esm')
    await change(`${bundle}, ${as('cjs', 'cjs')}`)
    await build('cjs')
    await lib('x', 'x1')
    await build('cjs')
    expect(dist()).toEqual(['x', 'x.cjs', 'y', 'y.cjs'])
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

it.each([
  ['an edit', false, false],
  ['an edit, a step behind', false, true],
  ['the first one taken out of the config', true, false],
])(
  'nor do two cached steps before it (%s)',
  async (_, out, behind) => {
    const css = step('css', 'mkdir -p dist; cp src/style dist/css', "'src/style'", 'cache: true')
    const after = bundle.replace('cache: true', "dependsOn: ['css'], cache: true")
    const last = behind ? 'banner' : 'types'
    const rest = `${types()}${behind ? `, ${banner('types').replace('cache: true', 'cache: false')}` : ''}`
    await start(`${css}, ${after}, ${rest}`)
    await src('style', 'a')
    await src('version', '-v1')
    await build(last)
    await lib('x', 'x1')
    await build(last)
    if (out) {
      await change(`${bundle}, ${rest}`)
      await build(last)
      await lib('x', 'x2')
      await build(last)
    }
    expect(dist().filter((f) => f !== 'css')).toEqual(all)
    expect(holds('x.d')).toStartWith(out ? 'x2' : 'x1')
  },
  TIMEOUT,
)

it(
  'nor does a compile step taken out of the config, a cached one between them',
  async () => {
    const css = step('css', 'mkdir -p dist; cp src/style dist/css', "'src/style'", 'cache: true')
    const between = css.replace('cache: true', "dependsOn: ['js'], cache: true")
    const last = types().replace("['js']", "['css']")
    await start(`${bundle}, ${between}, ${last}`)
    await src('style', 'a')
    await build('types')
    await change(`${css}, ${last}`)
    await build('types')
    await lib('x', 'x1')
    await build('types')
    expect(dist()).toEqual(['css', 'x.d', 'y.d'])
  },
  TIMEOUT,
)

it(
  'nor does an edit after a types step lost its cache, two steps behind',
  async () => {
    const css = step('css', 'mkdir -p dist; cp src/style dist/css', "'src/style'", 'cache: true')
    const cached = types()
      .replace("['js']", "['css']")
      .replace('cache: false', 'cache: true')
      .replace("files: ['dist/**']", "files: ['dist/**', '.rec/**']")
    const pub = step(
      'pub',
      'cp src/one dist/pub',
      "'src/one'",
      "dependsOn: ['types'], cache: false",
    )
    const after = `${pub}, ${bundle.replace('cache: true', "dependsOn: ['pub'], cache: true")}`
    await start(`${css}, ${cached}, ${after}`)
    await src('style', 'a')
    await build('js')
    await change(`${css}, ${types().replace("['js']", "['css']")}, ${after}`)
    await build('js')
    await lib('x', 'x1')
    await build('js')
    expect(dist()).toEqual(['css', 'pub', ...all])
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

const byHand = (): void => {
  expect(Bun.spawnSync(['sh', '-c', TYPES], { cwd: app }).exitCode).toBe(0)
}

it.each([
  ['x', '.vx/cache'],
  // The entries stay, as those in the store the checkouts of a machine share.
  ['gone', '.vx/cache/kept'],
])(
  'nor does an edit after vx lost its notes (%s, %s)',
  async (how, lost) => {
    await start(`${recorded}, ${types()}`)
    await build('types')
    if (how === 'gone') {
      await lib('z', 'z0')
      await build('types')
    }
    await rm(path.join(root, lost), { recursive: true })
    if (how === 'gone') await rm(path.join(app, 'lib/z'))
    else await lib('x', 'x1')
    await build('types')
    // The page of the deleted source is the compile step's, as an entry says. Its types may stay.
    expect(dist()).toEqual(how === 'gone' ? [...all, 'z.d'] : all)
    await build('types')
    await lib('y', 'y1')
    await build('types')
    expect(dist().filter((f) => f !== 'z.d')).toEqual(all)
    expect(holds('y.d')).toBe('y1')
  },
  TIMEOUT,
)

it(
  'nor do types made by hand for a source that is new',
  async () => {
    await start(`${recorded}, ${types()}`)
    await build('types')
    await lib('z', 'z0')
    byHand()
    await build('types')
    expect(dist()).toEqual([...all, 'z', 'z.d'])
    await lib('x', 'x1')
    await build('types')
    expect(dist()).toEqual([...all, 'z', 'z.d'])
  },
  TIMEOUT,
)

it(
  'and a page no entry names is not left out of the next one',
  async () => {
    await start(`${recorded}, ${types()}`)
    await build('types')
    await lib('z', 'z0')
    await vx(root, ['run', 'packages/app#types', '--no-cache'])
    await rm(path.join(root, '.vx/cache'), { recursive: true })
    await lib('x', 'x1')
    await build('types')
    for (const d of ['dist', '.rec', '.rec-js']) await rm(path.join(app, d), { recursive: true })
    await build('types')
    await rm(path.join(app, 'dist'), { recursive: true })
    await build('js')
    expect(dist()).toEqual(['x', 'y', 'z'])
  },
  TIMEOUT,
)

it(
  'nor does a new source after a stop in the types step, two cached steps before it',
  async () => {
    const css = step(
      'css',
      'mkdir -p dist; cp src/style dist/css',
      "'src/style'",
      "dependsOn: ['js'], cache: true",
    )
    const held = types(
      'types',
      `[ ! -e hold ] || { touch gen; while [ -e hold ]; do sleep 0.02; done; }; ${TYPES}`,
    )
    await start(`${bundle}, ${css}, ${held.replace("['js']", "['css']")}`)
    await src('style', 'a')
    await touch('gen')
    await build('types')
    await lib('x', 'x1')
    await killedIn('types', 'SIGINT')
    await lib('y', 'y1')
    await build('types')
    await lib('z', 'z0')
    await build('types')
    expect(dist()).toEqual(['css', ...all, 'z', 'z.d'])
  },
  TIMEOUT,
)

it(
  'nor does an edit after a build that found the types with its notes lost',
  async () => {
    await start(`${recorded}, ${types()}`)
    await build('types')
    await rm(path.join(root, '.vx/cache'), { recursive: true })
    await build('types')
    await lib('x', 'x1')
    await build('types')
    expect(dist()).toEqual(all)
  },
  TIMEOUT,
)

it.each([
  ['two steps', false],
  ['a cached copy behind', true],
])(
  "nor does a hit from a colleague's build, where dist is older than vx's notes (%s)",
  async (_, behind) => {
    const pub = step(
      'pub',
      'mkdir -p dist; cp src/page dist/a',
      "'src/page'",
      "dependsOn: ['types'], cache: true",
    )
    const last = behind ? 'pub' : 'types'
    await start(`${recorded}, ${types()}${behind ? `, ${pub}` : ''}`)
    await src('page', 'p')
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\ndist\n.rec*\n')
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'lib')
    await build(last)
    await rm(path.join(root, '.vx/cache'), { recursive: true })
    // Both checkouts read one store.
    const env = { VX_CACHE_DIR: undefined, XDG_CACHE_HOME: `${root}-home` }
    const run = async (at: string): Promise<string> => {
      const r = await vx(at, ['run', `packages/app#${last}`], { env })
      expect(r.code, r.text).toBe(0)
      return r.text
    }
    const clone = `${root}-clone`
    try {
      await run(root)
      gitIn(root)('clone', '-q', root, clone)
      await writeFile(path.join(clone, 'packages/app/lib/x'), 'x1\n')
      await run(clone)
      await lib('x', 'x1')
      expect(await run(root)).toContain('↓')
      const pages = behind ? ['a', ...all] : all
      expect(dist()).toEqual(pages)
      await run(root)
      expect(dist()).toEqual(pages)
      expect(holds('x.d')).toBe('x1')
    } finally {
      for (const d of [clone, `${root}-home`]) await rm(d, { recursive: true, force: true })
    }
  },
  TIMEOUT,
)
