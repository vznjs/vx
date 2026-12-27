// A banner that names the version, on the pages of a compiler that writes only what changed.
import { readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { build, js, lib, start } from './helpers/joined-steps.js'
import { app, removeEach, TIMEOUT } from './helpers/kept-shared-dist.js'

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
  await rm(path.join(app, '../../.vx/cache/kept'), { recursive: true, force: true })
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
