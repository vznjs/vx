// A banner that names the version, on the pages of a compiler that writes only what changed.
import { readdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { build, change, js, lib, start } from './helpers/joined-steps.js'
import { app, removeEach, root, TIMEOUT } from './helpers/kept-shared-dist.js'
import { vx } from './helpers/vx.js'

removeEach()

/** Goes by its record alone, as `tsc --build` does. */
const compiler = (cached: boolean): string =>
  js(
    'mkdir -p dist rec; for f in lib/*; do cmp -s $f rec/$(basename $f) || { cat $f > dist/$(basename $f); cp $f rec/; }; done',
    cached,
  )
    .replace("['dist/**']", "['dist/**', 'rec/**']")
    .replace(", 'src/**'", '')
const step = (name: string, on: string, command: string, input: string, cached = true): string =>
  `${name}: { dependsOn: ['${on}'], exec: { command: '${command}' },
    inputs: { files: ['src/${input}'] }, outputs: { files: ['dist/**'] }, cache: ${cached} }`
/** Puts the line `src/version` holds under each page that lacks it. */
const banner = (on: string): string =>
  step(
    'last',
    on,
    'for f in dist/?; do grep -qxf src/version $f || cat src/version >> $f; done',
    'version',
  )
const licence = step(
  'mid',
  'js',
  'for f in dist/?; do grep -q licence $f || { (echo licence; cat $f) > .t; cat .t > $f; rm .t; }; done',
  'none',
)
/** Ends each page's first line as `src/fmt` says. */
const FORMAT = 'for f in dist/?; do sed "1s/;*$/$(cat src/fmt)/" $f > .t; cat .t > $f; rm .t; done'
const put = (name: string, text: string): Promise<void> =>
  writeFile(path.join(app, 'src', name), `${text}\n`)
/** A step that depends on `js` and takes `src/<name>` out of another task: only that one's key tells of a change. */
const ofAnother = (made: string, name: string): string =>
  `${made
    .replaceAll(`src/${name}`, `out/${name}`)
    .replace("['js']", "['js', 'copy']")
    .replace(`files: ['out/${name}']`, 'files: []')}, copy: {
    exec: { command: 'mkdir -p out; cp src/${name} out/' },
    inputs: { files: ['src/${name}'] }, outputs: { files: ['out/**'] }, cache: true }`
const pages = async (): Promise<string[]> => {
  const texts = ['x', 'y'].map((f) => readFile(path.join(app, 'dist', f), 'utf8'))
  return (await Promise.all(texts)).map((t) => t.trim().replaceAll('\n', ' '))
}
/** An empty dist with the cache of the builds before: another machine's. */
const elsewhere = async (): Promise<string[]> => {
  for (const d of ['dist', 'rec']) await rm(path.join(app, d), { recursive: true })
  await rm(path.join(root, '.vx/cache/kept'), { recursive: true, force: true })
  await build('last')
  return pages()
}

it.each([
  ['alone', false],
  ['behind a licence step', true],
])(
  'the entry of a cached compiler holds its pages without the version a banner step put there (%s)',
  async (_, more) => {
    await start(`${compiler(true)}, ${more ? `${licence}, ${banner('mid')}` : banner('js')}`)
    const top = more ? 'licence ' : ''
    await put('version', 'v1')
    await build('last')
    await lib('x', 'x1')
    expect(await build('last')).not.toContain('not saved')
    expect(await pages()).toEqual([`${top}x1 v1`, `${top}y0 v1`])
    await put('version', 'v2')
    expect(await elsewhere()).toEqual([`${top}x1 v2`, `${top}y0 v2`])
  },
  TIMEOUT,
)

it(
  'so it does in a checkout that had every step from the cache',
  async () => {
    await start(`${compiler(true)}, ${banner('js')}`)
    await put('version', 'v1')
    await build('last')
    expect(await elsewhere()).toEqual(['x0 v1', 'y0 v1'])
    await lib('x', 'x1')
    expect(await build('last')).not.toContain('not saved')
    await put('version', 'v2')
    expect(await elsewhere()).toEqual(['x1 v2', 'y0 v2'])
  },
  TIMEOUT,
)

it(
  'a licence step that was a hit and then runs alone keeps its line on the page',
  async () => {
    await start(`${compiler(true)}, ${licence}, ${banner('mid')}`)
    await put('version', 'v1')
    for (let i = 0; i < 2; i++) await build('last')
    await lib('x', 'x1')
    await build('mid')
    await build('last')
    expect(await pages()).toEqual(['licence x1 v1', 'licence y0 v1'])
    await put('version', 'v2')
    expect(await elsewhere()).toEqual(['licence x1 v2', 'licence y0 v2'])
  },
  TIMEOUT,
)

it(
  'and after a compile that failed',
  async () => {
    const fails = compiler(true).replace(
      'mkdir',
      'grep -L broken lib/x | grep -q x || exit 1; mkdir',
    )
    await start(`${fails}, ${banner('js')}`)
    await put('version', 'v1')
    await build('last')
    await lib('x', 'broken')
    expect((await vx(root, ['run', 'packages/app#last'])).code).toBe(1)
    await lib('x', 'x1')
    expect(await build('last')).not.toContain('not saved')
    await put('version', 'v2')
    expect(await elsewhere()).toEqual(['x1 v2', 'y0 v2'])
  },
  TIMEOUT,
)

it(
  'a page the compiler only dated anew is not saved with the banner in it',
  async () => {
    await start(`${compiler(true).replace('; done', '; touch dist/*; done')}, ${banner('js')}`)
    await put('version', 'v1')
    await build('last')
    await lib('x', 'x1')
    expect(await build('last')).toContain('1 not saved')
    expect(await build('last')).not.toContain('not saved')
    await put('version', 'v2')
    expect(await elsewhere()).toEqual(['x1 v2', 'y0 v2'])
  },
  TIMEOUT,
)

it(
  'so does one whose outputs are named from the root, beside a link that leads outside',
  async () => {
    const named = compiler(true)
      .replace(
        "files: ['dist/**', 'rec/**']",
        "files: [], workspaceFiles: ['packages/app/dist/**', 'packages/app/rec/**']",
      )
      .replace('mkdir -p dist rec;', 'mkdir -p dist rec; ln -sfn ../../lib2/f dist/out;')
    await start(`${named}, ${banner('js')}`)
    await put('version', 'v1')
    for (const text of ['x1', 'x2', 'x3']) {
      await lib('x', text)
      expect(await build('last')).not.toContain('not saved')
    }
    await put('version', 'v2')
    expect(await elsewhere()).toEqual(['x3 v2', 'y0 v2'])
  },
  TIMEOUT,
)

it(
  'an entry of a vx that saved the banner with the page is not asked for it',
  async () => {
    await start(`${compiler(true)}, ${banner('js')}`)
    await put('version', 'v1')
    await build('last')
    const kept = path.join(root, '.vx/cache/kept')
    for (const f of await readdir(kept))
      if (f.endsWith('.beside')) {
        const rows = JSON.parse(await readFile(path.join(kept, f), 'utf8')) as unknown[][]
        await writeFile(path.join(kept, f), JSON.stringify(rows.map((r) => r.slice(0, 2))))
      }
    await lib('x', 'x1')
    expect(await build('last')).toContain('holds what a later task wrote into it')
    expect(await build('last')).not.toContain('not saved')
  },
  TIMEOUT,
)

it(
  'a build is no failure where vx cannot lay a page aside',
  async () => {
    await start(`${compiler(true)}, ${banner('js')}`)
    await put('version', 'v1')
    await build('last')
    await rm(path.join(root, '.vx/tmp'), { recursive: true, force: true })
    await writeFile(path.join(root, '.vx/tmp'), '')
    await lib('x', 'x1')
    expect(await build('last')).toContain('holds what a later task wrote into it')
    expect(await pages()).toEqual(['x1 v1', 'y0 v1'])
  },
  TIMEOUT,
)

it(
  'a page of a run that saved no entry is not saved with the banner in it',
  async () => {
    await start(`${compiler(true)}, ${banner('js')}`)
    await put('version', 'v1')
    await build('last', '--no-cache')
    await lib('x', 'x1')
    expect(await build('last')).toContain('holds what a later task wrote into it')
    expect(await build('last')).not.toContain('not saved')
    await put('version', 'v2')
    expect(await elsewhere()).toEqual(['x1 v2', 'y0 v2'])
  },
  TIMEOUT,
)

it.each([
  [true, true],
  [true, false],
  [false, true],
  [false, false],
])(
  'an app is not saved with two versions in a page (compiler cached: %p, banner cached: %p)',
  async (compiles, bans) => {
    const last = banner('js').replace('cache: true', `cache: ${bans}`)
    const pack = `app: { dependsOn: ['last'], exec: { command: 'mkdir -p out; cat dist/? > out/all' },
      inputs: { files: [] }, outputs: { files: ['out/**'] }, cache: true }`
    await start(`${compiler(compiles)}, ${last}, ${pack}`)
    const out = async (): Promise<string> =>
      (await readFile(path.join(app, 'out/all'), 'utf8')).trim().replaceAll('\n', ' ')
    await put('version', 'v1')
    await build('app')
    await lib('x', 'x1')
    await put('version', 'v2')
    await build('app')
    await build('app')
    expect(await out()).toBe('x1 v2 y0 v2')
    await elsewhere()
    await build('app')
    expect(await out()).toBe('x1 v2 y0 v2')
  },
  TIMEOUT,
)

it.each([
  ['', true],
  ['a licence step stays, ', true],
  ['', false],
])(
  'the banner of a step no longer in the config is in no entry (%scompiler cached: %p)',
  async (more, cached) => {
    const first = more === '' ? compiler(cached) : `${compiler(cached)}, ${licence}`
    const on = more === '' ? 'js' : 'mid'
    const pack = (after: string): string =>
      `app: { dependsOn: ['${after}'], exec: { command: 'mkdir -p out; cat dist/? > out/all' },
      inputs: { files: [] }, outputs: { files: ['out/**'] }, cache: true }`
    await start(`${first}, ${banner(on)}, ${pack('last')}`)
    await put('version', 'v1')
    await build('app')
    // Not in the run alone is not gone.
    await lib('x', 'x1')
    expect(await build(on)).not.toContain('not saved')
    await build('app')
    await change(`${first}, ${pack(on)}`)
    await lib('x', 'x2')
    expect(await build('app')).toContain('holds what a later task wrote into it')
    expect(await build('app')).not.toContain('not saved')
    const top = more === '' ? '' : 'licence '
    expect(await pages()).toEqual([`${top}x2`, `${top}y0`])
    for (const d of ['dist', 'rec', 'out']) await rm(path.join(app, d), { recursive: true })
    await build('app')
    expect(await readFile(path.join(app, 'out/all'), 'utf8')).not.toContain('v1')
    expect(await pages()).toEqual([`${top}x2`, `${top}y0`])
  },
  TIMEOUT,
)

it(
  'a step behind an uncached compiler is saved again after a run that saved nothing',
  async () => {
    await start(`${compiler(false)}, ${licence}, ${banner('mid')}`)
    await put('version', 'v1')
    await build('last', '--no-cache')
    await lib('x', 'x1')
    expect(await build('last')).toContain('not saved')
    expect(await build('last')).not.toContain('not saved')
    await put('version', 'v2')
    expect(await elsewhere()).toEqual(['licence x1 v2', 'licence y0 v2'])
  },
  TIMEOUT,
)

it(
  'nor once a run that saves nothing, or failed, put it there',
  async () => {
    const dies = banner('js').replace('; done', '; done; [ ! -e die ]')
    await start(`${compiler(false)}, ${dies}`)
    await put('version', 'v1')
    await build('last')
    await put('version', 'v2')
    await build('last', '--no-cache')
    await build('last')
    expect(await pages()).toEqual(['x0 v2', 'y0 v2'])
    await put('version', 'v3')
    await writeFile(path.join(app, 'die'), '')
    expect((await vx(root, ['run', 'packages/app#last'])).code).toBe(1)
    await rm(path.join(app, 'die'))
    await build('last')
    expect(await pages()).toEqual(['x0 v3', 'y0 v3'])
    expect(await elsewhere()).toEqual(['x0 v3', 'y0 v3'])
  },
  TIMEOUT,
)

it(
  'a cached compiler starts clean once the banner step put one line under the other',
  async () => {
    await start(`${compiler(true)}, ${banner('js')}`)
    for (const i of [1, 2, 3]) {
      await lib('x', `x${i}`)
      await put('version', `v${i}`)
      await build('last')
      if (i === 1) await elsewhere()
    }
    expect(await pages()).toEqual(['x3 v3', 'y0 v3'])
    expect(await elsewhere()).toEqual(['x3 v3', 'y0 v3'])
  },
  TIMEOUT,
)

it.each([
  ['', 'js'],
  [' (a formatter writes the page again)', 'fmt'],
])(
  'a banner put under the one of the version before is not saved%s',
  async (_, on) => {
    const fmt = on === 'js' ? '' : `${step('fmt', 'js', FORMAT, 'fmt', false)}, `
    await start(
      `${compiler(false)}, ${fmt}${ofAnother(banner('js'), 'version').replace("['js',", `['${on}',`)}`,
    )
    await put('fmt', '')
    await put('version', 'v1')
    await build('last')
    await put('version', 'v2')
    expect(await build('last')).toContain('on top of its own work of the build before')
    expect(await build('last')).not.toContain('not saved')
    expect(await pages()).toEqual(['x0 v2', 'y0 v2'])
    expect(await elsewhere()).toEqual(['x0 v2', 'y0 v2'])
  },
  TIMEOUT,
)

it(
  'a page made anew that begins as the one before is saved',
  async () => {
    const clean = compiler(true).replace(', clean: false', '')
    await start(`${clean}, ${licence.replace('mid:', 'last:')}`)
    await build('last')
    await lib('x', 'x0\nx1')
    expect(await build('last')).not.toContain('not saved')
    expect(await pages()).toEqual(['licence x0 x1', 'licence y0'])
  },
  TIMEOUT,
)

it(
  'a step between a formatter and a banner is not saved with the banner the formatter kept',
  async () => {
    const steps = [
      compiler(false),
      ofAnother(step('fmt', 'js', FORMAT, 'fmt', false), 'fmt'),
      licence.replace("['js']", "['fmt']"),
      banner('mid'),
    ]
    await start(steps.join(', '))
    await put('version', 'v1')
    await put('fmt', '')
    await build('last')
    await put('fmt', ';')
    expect(await build('last')).toContain('not saved')
    expect(await build('last')).not.toContain('not saved')
    await put('version', 'v2')
    expect(await elsewhere()).toEqual(['licence x0; v2', 'licence y0; v2'])
  },
  TIMEOUT,
)

it(
  'pages a formatter wrote again with the banner in them are in the banner step’s entry',
  async () => {
    await start(`${compiler(false)}, ${step('mid', 'js', FORMAT, 'fmt', false)}, ${banner('mid')}`)
    await put('version', 'v1')
    await put('fmt', '')
    await build('last')
    await put('fmt', ';')
    await build('last')
    expect(await pages()).toEqual(['x0; v1', 'y0; v1'])
    expect(await elsewhere()).toEqual(['x0; v1', 'y0; v1'])
  },
  TIMEOUT,
)
