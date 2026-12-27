// A tool that writes only what its record names as changed, the record beside `dist` and declared
// nowhere (`tsc --incremental`): a `dist` cleared or a page left out does not come back.
import { existsSync } from 'node:fs'
import { rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { build, start } from './helpers/joined-steps.js'
import { app, dist, holds, removeEach, root, src, TIMEOUT } from './helpers/kept-shared-dist.js'
import { BIN } from './helpers/vx.js'

removeEach()

const COMPILE =
  'mkdir -p dist .rec-js; for f in lib/*; do cmp -s $f .rec-js/$(basename $f) || { cp $f dist/; cp $f .rec-js/; }; done'
const BANNER = 'for f in dist/*; do grep -qF "$(cat src/version)" $f || cat src/version >> $f; done'
const step = (name: string, command: string, files: string, more: string): string =>
  `${name}: { exec: { command: '${command}' }, inputs: { files: [${files}] },
     outputs: { files: ['dist/**'], clean: false }, ${more} }`
const js = (cached = false): string => step('js', COMPILE, "'lib/**'", `cache: ${cached}`)
const banner = (after: string): string =>
  step('banner', BANNER, "'src/version'", `dependsOn: ['${after}'], cache: true`)

const lib = (name: string, text: string): Promise<void> =>
  writeFile(path.join(app, 'lib', name), `${text}\n`)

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

async function killedIn(later: string): Promise<void> {
  await rm(path.join(app, 'gen'))
  await writeFile(path.join(app, 'hold'), '')
  const run = Bun.spawn([process.execPath, BIN, 'run', `packages/app#${later}`], {
    cwd: root,
    env: { ...process.env, CI: '' },
    stdout: 'ignore',
    stderr: 'ignore',
  })
  while (!existsSync(path.join(app, 'gen'))) await Bun.sleep(5)
  run.kill('SIGKILL')
  await run.exited
  await rm(path.join(app, 'hold'))
}
const later = (first = ''): string => `later: { dependsOn: ['js'], cache: false,
  inputs: { files: [] }, exec: { command: '${first}touch gen; while [ -e hold ]; do sleep 0.02; done' } }`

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
