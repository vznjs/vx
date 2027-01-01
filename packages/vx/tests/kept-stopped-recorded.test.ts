// A build stopped or killed just as its tool had recorded its pages, the record beside `dist`:
// what the stop left is set aside, and comes back where the next build takes it for made.
import { rm, stat, truncate, utimes, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { anotherBoot } from './helpers/another-boot.js'
import { expect, it } from 'bun:test'
import { build, change, start } from './helpers/joined-steps.js'
import { app, dist, holds, removeEach, root, TIMEOUT } from './helpers/kept-shared-dist.js'
import { CORE_INDEX, PLUGIN_IMPORT } from './helpers/core-index.js'
import { pluginSource } from './helpers/plugin.js'
import { vx } from './helpers/vx.js'
import {
  COMPILE,
  RECORDED,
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

it(
  'a step alone in its folder notices a page its stopped command took away',
  async () => {
    const wait = '[ ! -e hold ] || { touch gen; while [ -e hold ]; do sleep 0.02; done; }'
    const REMOVES = COMPILE.replace('cp $f dist/;', `rm -f dist/$(basename $f); ${wait}; $&`)
    const log =
      "log: { exec: { command: 'echo > a.log' }, inputs: { files: [] }, outputs: { files: ['*.log'] } }"
    const more = "cache: false, dependsOn: ['log']"
    await start(
      [log, step('js', REMOVES.replaceAll('.rec-js', 'dist/.rec'), "'lib/**'", more)].join(', '),
    )
    await writeFile(path.join(app, 'gen'), '')
    await build('js')
    await lib('x', 'x1')
    await killedIn('js', 'SIGINT')
    await lib('x', 'x0')
    await build('js')
    expect(['x', 'y'].map(holds)).toEqual(['x0', 'y0'])
  },
  TIMEOUT,
)

// The pages of the last minute may have lost their bytes: only then is a clean start worth it.
it.skipIf(process.platform !== 'linux')(
  'a restart of the machine takes no whole page, and one it emptied is made again',
  async () => {
    await start(js())
    await build('js')
    anotherBoot(root)
    await lib('x', 'x1')
    await build('js')
    expect(dist().map(holds)).toEqual(['x1', 'y0'])
    // A hole where its second block was to land.
    const y = path.join(app, 'dist', 'y')
    const { mtime } = await stat(y)
    await writeFile(y, 'y'.repeat(4096))
    await truncate(y, 4098)
    await utimes(y, mtime, mtime)
    anotherBoot(root, true)
    await rm(path.join(app, '.rec-js'), { recursive: true })
    await writeFile(path.join(app, 'dist', 'mark'), 'm')
    await build('js')
    expect(dist()).toEqual(['x', 'y'])
    expect(dist().map(holds)).toEqual(['x1', 'y0'])
  },
  TIMEOUT,
)
