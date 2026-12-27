// A banner that names the version, on the pages of a compiler that writes only what changed.
import { readdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { build, js, lib, start } from './helpers/joined-steps.js'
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
const put = (name: string, text: string): Promise<void> =>
  writeFile(path.join(app, 'src', name), `${text}\n`)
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
    }
    expect(await pages()).toEqual(['x3 v3', 'y0 v3'])
  },
  TIMEOUT,
)

it(
  'a banner put under the one of the version before is not saved',
  async () => {
    await start(`${compiler(false)}, ${banner('js')}`)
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
  'pages a formatter wrote again with the banner in them are in the banner step’s entry',
  async () => {
    const format =
      'for f in dist/?; do sed "1s/;*$/$(cat src/fmt)/" $f > .t; cat .t > $f; rm .t; done'
    await start(`${compiler(false)}, ${step('mid', 'js', format, 'fmt', false)}, ${banner('mid')}`)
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
