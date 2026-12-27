// Steps that take pages of the ones before them away, or write into pages of the ones after.
import { rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { build, gz, js, lib, start } from './helpers/joined-steps.js'
import { app, dist, holds, removeEach, root, TIMEOUT } from './helpers/kept-shared-dist.js'

removeEach()

/** Goes by its record beside `dist` alone, as `tsc --build` does. */
const RECORD =
  'mkdir -p dist rec; for f in lib/*; do cmp -s $f rec/$(basename $f) || { cp $f dist/; cp $f rec/; }; done'
const compiler = (cached = false): string =>
  js(RECORD, cached).replace("['dist/**']", "['dist/**', 'rec/**']").replace(", 'src/**'", '')
const kept = (task: string): string =>
  task.replace("outputs: { files: ['dist/**'] }", "outputs: { files: ['dist/**'], clean: false }")
const step = (name: string, on: string, command: string): string =>
  gz(command).replace('gz:', `${name}:`).replace("['js']", `['${on}']`)
const uncached = (task: string): string => task.replace('cache: true', 'cache: false')
const list = (name: string, names: string): Promise<void> =>
  writeFile(path.join(app, 'src', name), names)
const anew = async (...more: string[]): Promise<void> => {
  for (const d of ['dist', 'rec']) await rm(path.join(app, d), { recursive: true })
  for (const d of more) await rm(path.join(root, d), { recursive: true })
}
/** Stamps the pages `src/<names>` lists, and takes the stamp off the others. */
const stamp = (text: string, names: string): string =>
  `for f in dist/*; do n=$(basename $f .b); if grep -q $n src/${names}; then grep -q ${text} $f || echo ${text} >> $f; elif grep -q ${text} $f; then grep -v ${text} $f > .t; cp .t $f; rm .t; fi; done`

it.each([true, false])(
  'pages a step renames are there after each run (step cached: %p)',
  async (cached) => {
    const rename = gz('for f in dist/?; do [ ! -e $f ] || mv $f $f.mjs; done')
    await start(`${compiler()}, ${cached ? rename : uncached(rename)}`)
    for (let i = 0; i < 3; i++) {
      await build('gz')
      expect(await dist()).toEqual(['x.mjs', 'y.mjs'])
    }
    await lib('x', 'x1')
    await build('gz')
    expect([holds('x.mjs'), holds('y.mjs')]).toEqual(['x1', 'y0'])
  },
  TIMEOUT,
)

it(
  'a step that removed pages is not saved by a run that finds none',
  async () => {
    await start(`${compiler()}, ${kept(gz('rm -f dist/y; echo own > dist/own'))}`)
    for (let i = 0; i < 3; i++) expect(await build('gz')).toContain('not saved')
    await anew()
    await build('gz')
    expect(await dist()).toEqual(['own', 'x'])
  },
  TIMEOUT,
)

it(
  'an old page of an uncached middle step goes though the last step stamped it',
  async () => {
    const mid = uncached(gz('for f in $(cat src/own); do echo ${f}b > dist/$f.b; done'))
    const last = kept(step('last', 'gz', stamp('made', 'list')))
    await start(`${compiler()}, ${mid}, ${last}`)
    const put = async (own: string, names: string): Promise<void> => {
      await list('own', own)
      await list('list', names)
    }
    await put('x y', 'x')
    for (let i = 0; i < 2; i++) await build('last')
    await put('', 'y')
    await build('last')
    expect(await dist()).toEqual(['x', 'y'])
  },
  TIMEOUT,
)

it(
  "a banner on every file takes no page of a later step's over",
  async () => {
    const inputs = (task: string, file: string): string =>
      task.replace("inputs: { files: ['src/**'] }", `inputs: { files: ['src/${file}'] }`)
    const banner =
      'mkdir -p dist; for f in x y; do [ -e dist/$f ] || echo $f > dist/$f; done; for f in dist/*; do grep -q made $f || echo made >> $f; done'
    const first = kept(gz(banner)).replace("dependsOn: ['js'], ", '')
    const min = step(
      'last',
      'gz',
      'for f in $(cat src/list); do grep -v made dist/$f > dist/$f.min; done',
    )
    await start(`${inputs(first, 'one')}, ${inputs(min, 'list')}`)
    await list('list', 'x y')
    await build('last')
    await list('one', 'b1')
    await build('last')
    await list('one', 'b2')
    await list('list', 'x')
    await build('last')
    expect(await dist()).toEqual(['x', 'x.min', 'y'])
    await rm(path.join(app, 'dist'), { recursive: true })
    await build('last')
    expect(await dist()).toEqual(['x', 'x.min', 'y'])
  },
  TIMEOUT,
)

it(
  'a stamp of a run that saved nothing goes at a hit',
  async () => {
    await start(`${compiler()}, ${gz(stamp('made', 'list'))}`)
    await list('list', 'y')
    await build('gz')
    await anew('.vx/cache/kept')
    await list('list', '-')
    await build('gz')
    await list('list', 'x')
    await build('gz', '--no-cache')
    await list('list', 'y')
    for (let i = 0; i < 2; i++) {
      await build('gz')
      expect([holds('x'), holds('y')]).toEqual(['x0', 'y0\nmade'])
    }
  },
  TIMEOUT,
)

it(
  'an old page the last step stamped goes at a hit',
  async () => {
    const inputs = (task: string, file: string): string =>
      task.replace("inputs: { files: ['src/**'] }", `inputs: { files: ['src/${file}'] }`)
    const own =
      'for f in x y; do if grep -q $f src/own; then echo ${f}b > dist/$f.b; else rm -f dist/$f.b; fi; done'
    await start(
      `${compiler()}, ${inputs(kept(gz(own)), 'own')}, ${inputs(kept(step('last', 'gz', stamp('made', 'list'))), 'list')}`,
    )
    const put = async (names: string, stamped: string): Promise<void> => {
      await list('own', names)
      await list('list', stamped)
      await build('last')
    }
    await put('x', '-')
    await anew('.vx/cache/kept')
    await put('x y', 'y')
    await anew('.vx/cache/kept')
    await put('x', '-')
    for (let i = 0; i < 2; i++) await put('x y', 'y')
    await put('x', '-')
    expect(await dist()).toEqual(['x', 'x.b', 'y'])
  },
  TIMEOUT,
)
