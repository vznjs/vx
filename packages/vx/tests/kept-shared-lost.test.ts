// A tool that writes only what its record names as changed, the record beside `dist` and declared
// nowhere (`tsc --incremental`): a `dist` cleared or a page left out does not come back.
import { existsSync } from 'node:fs'
import { rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { build, change, start } from './helpers/joined-steps.js'
import { app, dist, holds, removeEach, root, src, TIMEOUT } from './helpers/kept-shared-dist.js'
import { CORE_INDEX, PLUGIN_IMPORT } from './helpers/core-index.js'
import { pluginSource } from './helpers/plugin.js'
import { BIN, vx } from './helpers/vx.js'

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

async function killedIn(later: string, signal: 'SIGKILL' | 'SIGINT' = 'SIGKILL'): Promise<void> {
  await rm(path.join(app, 'gen'))
  await writeFile(path.join(app, 'hold'), '')
  const run = Bun.spawn([process.execPath, BIN, 'run', `packages/app#${later}`], {
    cwd: root,
    env: { ...process.env, CI: '' },
    stdout: 'ignore',
    stderr: 'ignore',
  })
  while (!existsSync(path.join(app, 'gen'))) await Bun.sleep(5)
  run.kill(signal)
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

// One page cut half way, the record not written yet.
const SLOW = COMPILE.replace(
  'cp $f dist/;',
  '[ ! -e hold ] || { echo HALF > dist/$(basename $f); touch gen; while [ -e hold ]; do sleep 0.02; done; }; $&',
)
const slow = (cached: boolean, record = '.rec-js'): string =>
  step('js', SLOW.replaceAll('.rec-js', record), "'lib/**'", `cache: ${cached}`)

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

// Every page is in the record, and the stop comes after that.
const RECORDED = `${COMPILE}; [ ! -e hold ] || { touch gen; while [ -e hold ]; do sleep 0.02; done; }`

it.each([true, false])(
  'a build stopped once its tool had recorded its pages loses none (cached: %p)',
  async (cached) => {
    await start(step('js', RECORDED, "'lib/**'", `cache: ${cached}`))
    await writeFile(path.join(app, 'gen'), '')
    await build('js')
    await lib('x', 'x1')
    await killedIn('js', 'SIGINT')
    await lib('y', 'y1')
    expect(await build('js')).not.toContain('runs again')
    expect(dist().map(holds)).toEqual(['x1', 'y1'])
    // Two stops, one on top of the other, and the first file edited anew.
    await lib('x', 'x2')
    await killedIn('js', 'SIGINT')
    await lib('y', 'y2')
    await killedIn('js', 'SIGINT')
    await lib('x', 'x3')
    await build('js')
    expect(dist().map(holds)).toEqual(['x3', 'y2'])
    await rm(path.join(app, 'dist'), { recursive: true })
    if (cached) await build('js')
    if (cached) expect(dist().map(holds)).toEqual(['x3', 'y2'])
  },
  TIMEOUT,
)

it(
  'nor does one whose stopped build wrote all pages, and nothing is left to write',
  async () => {
    const all = step('js', RECORDED, "'lib/**', 'note'", 'cache: true')
    await start(all)
    await change(all)
    await writeFile(path.join(app, 'gen'), '')
    await writeFile(path.join(app, 'note'), 'm')
    await killedIn('js', 'SIGINT')
    await writeFile(path.join(app, 'note'), 'n')
    await build('js')
    expect(dist().map(holds)).toEqual(['x0', 'y0'])
  },
  TIMEOUT,
)

it.each([
  ['a second stopped build wrote it', 'x1', 'x2', 'x1'],
  ['its edit is undone', undefined, 'x1', 'x0'],
])(
  'a page set aside does not come back for another version of its source (%s)',
  async (_, first, second, last) => {
    await start(slow(true, 'dist/.rec'))
    await writeFile(path.join(app, 'gen'), '')
    await build('js')
    if (first !== undefined) {
      // This one records its page before the stop.
      await change(
        step('js', RECORDED.replaceAll('.rec-js', 'dist/.rec'), "'lib/**'", 'cache: true'),
      )
      await lib('x', first)
      await killedIn('js', 'SIGINT')
      await change(slow(true, 'dist/.rec'))
    }
    await lib('x', second)
    await killedIn('js', 'SIGINT')
    await lib('x', last)
    await lib('y', 'y1')
    await build('js')
    expect(['x', 'y'].map(holds)).toEqual([last, 'y1'])
  },
  TIMEOUT,
)

const touch = (name: string): Promise<void> => writeFile(path.join(app, name), '')

it(
  'nor for a key that had passed before',
  async () => {
    await start(slow(false, 'dist/.rec'))
    await touch('gen')
    await build('js')
    await lib('x', 'x1')
    await killedIn('js', 'SIGINT')
    await lib('x', 'x0')
    expect(await build('js')).toContain('runs again from clean outputs')
    expect(['x', 'y'].map(holds)).toEqual(['x0', 'y0'])
  },
  TIMEOUT,
)

it(
  'nor where the record came with a cache hit',
  async () => {
    await start(slow(true, 'dist/.rec'))
    await touch('gen')
    await build('js')
    for (const f of ['dist', '../../.vx/cache/kept'])
      await rm(path.join(app, f), { recursive: true })
    await build('js')
    await lib('x', 'x1')
    await killedIn('js', 'SIGINT')
    await lib('x', 'x0')
    await lib('y', 'y1')
    await build('js')
    expect(['x', 'y'].map(holds)).toEqual(['x0', 'y1'])
  },
  TIMEOUT,
)

it(
  'nor to a command that empties its folder and names files by what they hold',
  async () => {
    const command =
      'mkdir -p dist; rm -f dist/*; for f in lib/*; do cp $f dist/$(basename $f)-$(cat $f); done; [ ! -e hold ] || { touch gen; while [ -e hold ]; do sleep 0.02; done; }'
    await start(step('js', command, "'lib/**'", 'cache: true'))
    await touch('gen')
    await build('js')
    await lib('x', 'x1')
    await killedIn('js', 'SIGINT')
    await lib('x', 'x2')
    await build('js')
    expect(dist()).toEqual(['x-x2', 'y-y0'])
  },
  TIMEOUT,
)

it.each(['back', 'far'])(
  'nor after a run another machine was asked for (%s)',
  async (does) => {
    await start(slow(true, does === 'far' ? '.rec-js' : 'dist/.rec'))
    await writeFile(
      path.join(root, '.vx/workspace.mjs'),
      `import { existsSync, readFileSync, writeFileSync } from 'node:fs'
       ${PLUGIN_IMPORT}
       import { executorFallback } from ${JSON.stringify(CORE_INDEX)}
       const on = ${JSON.stringify(path.join(root, 'far'))}
       const away = ${pluginSource(
         'org/away',
         `{ executor() { return existsSync(on) ? { name: 'away', capabilities: { remote: true },
           async execute(req) {
             if (${does === 'back'}) throw executorFallback('no worker')
             writeFileSync(req.cwd + '/dist/x', readFileSync(req.cwd + '/lib/x'))
             return { exitCode: 0, stdout: '', stderr: '', durationMs: 1, violations: [] }
           } } : undefined } }`,
       )}
       export default { plugins: [away], run: { rules: { exclusiveOutputs: false } } }`,
    )
    await touch('gen')
    await build('js')
    const far = async (): Promise<void> => {
      await touch('../../far')
      await build('js')
      await rm(path.join(root, 'far'))
    }
    if (does === 'back') {
      await lib('x', 'x1')
      await far()
      await lib('x', 'x2')
      await killedIn('js', 'SIGINT')
    } else {
      // Its record names the page before the stop, and the page of another run lies there after.
      await change(step('js', RECORDED, "'lib/**'", 'cache: true'))
      await lib('x', 'x1')
      await killedIn('js', 'SIGINT')
      await lib('x', 'x2')
      await far()
    }
    await lib('x', 'x1')
    await lib('y', 'y1')
    await vx(root, ['run', 'packages/app#js'])
    if (existsSync(path.join(app, 'dist/x'))) expect(holds('x')).toBe('x1')
  },
  TIMEOUT,
)
