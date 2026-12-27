// A build stopped or killed just as its tool had recorded its pages, the record beside `dist`:
// what the stop left is set aside, and comes back where the next build takes it for made.
import { existsSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { build, change, start } from './helpers/joined-steps.js'
import { app, dist, holds, removeEach, root, src, TIMEOUT } from './helpers/kept-shared-dist.js'
import { CORE_INDEX, PLUGIN_IMPORT } from './helpers/core-index.js'
import { pluginSource } from './helpers/plugin.js'
import { BIN, vx } from './helpers/vx.js'
import {
  COMPILE,
  BANNER,
  RECORDED,
  SLOW,
  banner,
  js,
  killedIn,
  lib,
  slow,
  step,
  touch,
} from './helpers/recorded-steps.js'

removeEach()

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
    // With its record outside the outputs, the clean second run may write nothing.
    await vx(root, ['run', 'packages/app#js'])
    if (dist().includes('x')) expect(holds('x')).toBe('x1')
  },
  TIMEOUT,
)

const HOLD = 'touch gen; while [ -e hold ]; do sleep 0.02; done'
const app3 = `app: { dependsOn: ['banner'], cache: false, inputs: { files: [] }, exec: { command: '[ ! -e hold3 ] || { ${HOLD}; }' } }`

it.each([
  ['the compiler', 'hold1', true],
  ['the compiler', 'hold1', false],
  ['a task behind both', 'hold3', true],
  ['a task behind both', 'hold3', false],
] as const)(
  'a vx killed in %s loses no page with a banner step behind (%s, cached: %p)',
  async (_, where, cached) => {
    const compile = SLOW.replaceAll('[ ! -e hold ]', '[ ! -e hold1 ]')
    await start(`${step('js', compile, "'lib/**'", `cache: ${cached}`)}, ${banner('js')}, ${app3}`)
    await src('version', '1.0')
    await touch('gen')
    await build('app')
    await lib('x', 'x1')
    await touch(where)
    await killedIn('app')
    await rm(path.join(app, where))
    await lib('y', 'y1')
    await build('app')
    expect(dist().map(holds)).toEqual(['x1\n1.0', 'y1\n1.0'])
  },
  TIMEOUT,
)

it(
  'a vx killed in the banner step leaves no half banner',
  async () => {
    const slow = BANNER.replace(
      '|| cat',
      `|| { [ ! -e hold ] || { echo HALF >> $f; ${HOLD}; }; cat`,
    ).replace('>> $f; done', '>> $f; }; done')
    await start(
      `${js(true).replaceAll('.rec-js', 'dist/.rec')}, ${step('banner', slow, "'src/version'", "dependsOn: ['js'], cache: true")}`,
    )
    await src('version', '1.0')
    await touch('gen')
    await build('banner')
    await lib('x', 'x1')
    await killedIn('banner')
    await lib('y', 'y1')
    await build('banner')
    expect(['x', 'y'].map(holds)).toEqual(['x1\n1.0', 'y1\n1.0'])
  },
  TIMEOUT,
)

it(
  'nor does the page of a deleted source come back to a command that empties its folder',
  async () => {
    const command =
      'mkdir -p dist; rm -f dist/*; cp lib/* dist/; [ ! -e hold ] || { touch gen; while [ -e hold ]; do sleep 0.02; done; }'
    await start(step('js', command, "'lib/**'", 'cache: true'))
    await touch('gen')
    await lib('z', 'z0')
    await build('js')
    await lib('x', 'x1')
    await killedIn('js', 'SIGINT')
    await rm(path.join(app, 'lib/z'))
    expect(await build('js')).not.toContain('not saved')
    expect(dist()).toEqual(['x', 'y'])
  },
  TIMEOUT,
)

it.each([
  ['.rec-js', false],
  ['dist/.rec', false],
  ['.rec-js', true],
])(
  'a source saved as an uncached step starts gets no old page from a cache hit behind it (%s, of a step above: %p)',
  async (record, above) => {
    const early = '[ ! -e hold ] || { touch gen; while [ -e hold ]; do sleep 0.02; done; }; '
    const compile = COMPILE.replaceAll('.rec-js', record)
    // The generator writes `lib`, which the compiler does not name as its own input.
    const tasks = above
      ? `make: { exec: { command: '${early}mkdir -p lib; cp in/* lib/' }, inputs: { files: ['in/**'] }, cache: false },
         ${step('js', compile, "'src/none'", "dependsOn: ['make'], cache: false")}`
      : step('js', early + compile, "'lib/**'", 'cache: false')
    await start(`${tasks}, ${banner('js')}`)
    const from = above ? 'in' : 'lib'
    await mkdir(path.join(app, 'in'))
    for (const f of ['x', 'y']) await writeFile(path.join(app, 'in', f), `${f}0\n`)
    await src('version', '1.0')
    await build('banner')
    await writeFile(path.join(app, 'hold'), '')
    const run = vx(root, ['run', 'packages/app#banner'])
    while (!existsSync(path.join(app, 'gen'))) await Bun.sleep(5)
    await writeFile(path.join(app, from, 'x'), 'x1\n')
    await rm(path.join(app, 'hold'))
    expect((await run).code).toBe(0)
    for (let i = 0; i < 2; i++) {
      expect(holds('x')).toBe('x1\n1.0')
      await build('banner')
    }
  },
  TIMEOUT,
)

it(
  'a banner step that timed out half way leaves no half banner to a vx killed after it',
  async () => {
    const half = BANNER.replace('do ', 'do [ ! -e half ] || { echo HALF >> $f; sleep 9; }; ')
    const end = `end: { dependsOn: ['js'], cache: false, inputs: { files: [] }, exec: { command: '[ ! -e hold ] || { while [ -e half ]; do sleep 0.02; done; ${HOLD}; }' } }`
    await start(
      `${js(true).replaceAll('.rec-js', 'dist/.rec')}, ${step('banner', half, "'src/version'", "dependsOn: ['js'], cache: true").replace("' }, inputs", "', timeout: '700ms' }, inputs")}, ${end}`,
    )
    await src('version', '1.0')
    await touch('gen')
    await build('banner')
    await lib('x', 'x1')
    await touch('half')
    await touch('hold')
    await rm(path.join(app, 'gen'))
    const run = Bun.spawn(
      [process.execPath, BIN, 'run', 'packages/app#banner', 'packages/app#end'],
      { cwd: root, env: { ...process.env, CI: '' }, stdout: 'ignore', stderr: 'ignore' },
    )
    await Bun.sleep(1800)
    await rm(path.join(app, 'half'))
    while (!existsSync(path.join(app, 'gen'))) await Bun.sleep(5)
    run.kill('SIGKILL')
    await run.exited
    await rm(path.join(app, 'hold'))
    await lib('y', 'y1')
    await build('banner')
    expect(['x', 'y'].map(holds)).toEqual(['x1\n1.0', 'y1\n1.0'])
  },
  TIMEOUT,
)
