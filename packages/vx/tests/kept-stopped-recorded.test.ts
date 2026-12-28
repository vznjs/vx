// A build stopped or killed just as its tool had recorded its pages, the record beside `dist`:
// what the stop left is set aside, and comes back where the next build takes it for made.
import { existsSync, statSync } from 'node:fs'
import { chmod, mkdir, rm, stat, truncate, utimes, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { Database } from 'bun:sqlite'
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

const HOLDS = '[ ! -e hold ] || { touch gen; while [ -e hold ]; do sleep 0.02; done; }'
const after = (write: string): string =>
  step(
    'banner',
    `for f in dist/?; do grep -qF v1 $f || { ${write}; ${HOLDS}; }; done`,
    "'src/version'",
    "dependsOn: ['js'], cache: true",
  )

it.each([
  ['at its end', 'echo v1 >> $f', false],
  ['at its end', 'echo v1 >> $f', true],
  ['at its top, by a new file', '(echo v1; cat $f) > $f.new; mv $f.new $f', false],
])(
  'a vx killed while a banner goes into a page %s loses no page (%s, cached: %p)',
  async (_, write, cached) => {
    await start(`${js(cached)}, ${after(write)}`)
    await touch('gen')
    await build('banner')
    await chmod(path.join(app, 'dist/x'), 0o666)
    const page = (text: string): string => (write.startsWith('(') ? `v1\n${text}` : `${text}\nv1`)
    await lib('x', 'x1')
    await killedIn('banner')
    // Nothing to write for the compiler, then one page of two.
    await build('banner')
    expect(['x', 'y'].map(holds)).toEqual([page('x1'), page('y0')])
    if (!write.startsWith('(') && !cached)
      expect(statSync(path.join(app, 'dist/x')).mode & 0o777).toBe(0o666)
    await lib('x', 'x2')
    await killedIn('banner')
    await lib('y', 'y1')
    await build('banner')
    expect(['x', 'y'].map(holds)).toEqual([page('x2'), page('y1')])
    expect(await build('banner')).not.toContain('not saved')
  },
  TIMEOUT,
)

it.each([false, true])(
  'a half written page is never cut back to an older one (cached: %p)',
  async (cached) => {
    const half = 'if [ -e hold ]; then echo x1 > $f; else echo v1 >> $f; fi'
    const own = js(cached).replaceAll('.rec-js', 'dist/.rec')
    await start(`${own}, ${after(half)}`)
    await touch('gen')
    await lib('x', 'x1')
    await build('banner')
    // The page it had before is how the new one begins.
    await lib('x', 'x1\nx2')
    await killedIn('banner')
    await lib('y', 'y1')
    await build('banner')
    expect(['x', 'y'].map(holds)).toEqual(['x1\nx2\nv1', 'y1\nv1'])
  },
  TIMEOUT,
)

it(
  'nor to the one from before a cache hit',
  async () => {
    const own = js(true).replaceAll('.rec-js', 'dist/.rec')
    await start(
      `${own}, ${after('cat src/version >> $f').replace('-qF v1', '-qF "$(cat src/version)"')}`,
    )
    await touch('gen')
    await src('version', 'v1')
    await lib('x', 'x1\nx2')
    await build('banner')
    await lib('x', 'x1')
    await build('banner')
    await lib('x', 'x1\nx2')
    expect(await build('banner')).toContain('restored-local')
    await src('version', 'v2')
    await lib('y', 'y1')
    await killedIn('banner')
    await lib('y', 'y2')
    await build('banner')
    expect(holds('x')).toStartWith('x1\nx2')
    expect(['x', 'y'].map((f) => holds(f).endsWith('v2'))).toEqual([true, true])
  },
  TIMEOUT,
)

const more = (name: string, after: string, command: string): string =>
  step(name, command, "'src/version'", `dependsOn: ['${after}'], cache: false`)
// Its record of the pages it stamped lies beside them.
const STAMP = `mkdir -p dist/.st; for f in dist/?; do cmp -s lib/$(basename $f) dist/.st/$(basename $f) || { echo v1 >> $f; ${HOLDS}; cp lib/$(basename $f) dist/.st/; }; done`

it(
  'a page that a killed step renamed is made again',
  async () => {
    const move = `[ ! -e hold ] || { cat dist/x > dist/x.min; rm dist/x; ${HOLDS}; }`
    await start(`${js(false).replaceAll('.rec-js', 'dist/.rec')}, ${more('min', 'js', move)}`)
    await touch('gen')
    await build('min')
    await killedIn('min')
    await build('js')
    expect(['x', 'y'].map(holds)).toEqual(['x0', 'y0'])
  },
  TIMEOUT,
)

it.each(['stamp', 'end'])(
  'a step that records its stamps leaves one on each page after a vx killed in %s',
  async (task) => {
    const own = js(false).replaceAll('.rec-js', 'dist/.rec')
    const end = `[ ! -e hold ] || { echo z >> dist/y; ${HOLDS}; }`
    await start(`${own}, ${more('stamp', 'js', STAMP)}, ${more('end', 'stamp', end)}`)
    await touch('gen')
    await build('end')
    await lib('y', 'y1')
    if (task === 'end') await build('stamp')
    await killedIn(task)
    await build('end')
    expect(['x', 'y'].map(holds)).toEqual(['x0\nv1', 'y1\nv1'])
  },
  TIMEOUT,
)

it(
  'a step that adds files of its own and is killed there loses none of the pages before it',
  async () => {
    const add = `for f in dist/?; do cmp -s $f $f.d || { cp $f $f.d; ${HOLDS}; }; done`
    await start(`${js(false)}, ${more('types', 'js', add)}`)
    await touch('gen')
    await build('types')
    await lib('x', 'x1')
    await build('types')
    await lib('x', 'x2')
    await killedIn('types')
    await lib('y', 'y1')
    await build('types')
    expect(['x', 'x.d', 'y', 'y.d'].map(holds)).toEqual(['x2', 'x2', 'y1', 'y1'])
  },
  TIMEOUT,
)

// Each step has a pattern of its own: nothing is shared but the folder.
const types = (after: string): string =>
  `types: { dependsOn: ['js'], exec: { command: '${COMPILE.replaceAll('lib/*', 'lib/*.d')}${after}' },
     inputs: { files: ['lib/*.d'] }, outputs: { files: ['dist/*.d'], clean: false } }`
const bundler = `js: { cache: true, exec: { command: 'mkdir -p dist; cat lib/* > dist/all.js' },
  inputs: { files: ['lib/**'] }, outputs: { files: ['dist/*.js'] } }`
const WAIT = '; [ ! -e hold ] || { touch gen; while [ -e hold ]; do sleep 0.02; done; }'
const pages = async (): Promise<void> => {
  await lib('x.d', 'x0')
  await lib('y.d', 'y0')
  await writeFile(path.join(app, 'gen'), '')
}
const typesOf = (): string[] =>
  dist()
    .filter((f) => f.endsWith('.d'))
    .map((f) => `${f} ${holds(f)}`)

it.each([
  ['stopped in it', 'types', 'SIGINT', 'later'],
  ['stopped in it, then run alone', 'types', 'SIGINT', 'types'],
  ['killed in a later one', 'later', 'SIGKILL', 'later'],
] as const)(
  'a step loses no page where another writes beside them (%s)',
  async (_, during, signal, next) => {
    const last = `later: { dependsOn: ['js', 'types'], cache: false,
      exec: { command: 'true${during === 'later' ? WAIT : ''}' }, inputs: { files: [] } }`
    await start([bundler, types(during === 'types' ? WAIT : ''), last].join(', '))
    await pages()
    await build('later')
    await lib('x.d', 'x1')
    await killedIn('later', signal)
    await lib('x.d', 'x2')
    if (next === 'later') await build(next)
    else await vx(root, ['run', 'packages/app#types', '--exclude-dependencies'])
    expect(typesOf()).toEqual(['x.d x2', 'y.d y0'])
  },
  TIMEOUT,
)

it(
  'nor where the other one has none left there',
  async () => {
    const js = bundler.replace("'mkdir", "'[ ! -e bad ] || exit 1; mkdir")
    const last = `later: { dependsOn: ['js', 'types'], cache: false,
      exec: { command: 'true${WAIT}' }, inputs: { files: [] } }`
    await start([js, types('').replace("dependsOn: ['js'], ", ''), last].join(', '))
    await pages()
    await build('later')
    await killedIn('later', 'SIGKILL')
    await touch('bad')
    await lib('x.d', 'x1')
    await vx(root, ['run', 'packages/app#js'])
    expect(dist()).toEqual(['x.d', 'y.d'])
    await vx(root, ['run', 'packages/app#js', 'packages/app#types'])
    expect(typesOf()).toEqual(['x.d x1', 'y.d y0'])
  },
  TIMEOUT,
)

it(
  'but one alone in its folder notices a page its stopped command took away',
  async () => {
    const REMOVES = COMPILE.replace('cp $f dist/;', `rm -f dist/$(basename $f)${WAIT}; $&`)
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
    const restart = (): void => {
      const db = new Database(path.join(root, '.vx/cache/cache.db'))
      db.exec("UPDATE schema_meta SET value = 'another' WHERE key = 'boot'")
      db.close()
    }
    await start(js())
    await build('js')
    restart()
    await lib('x', 'x1')
    await build('js')
    expect(dist().map(holds)).toEqual(['x1', 'y0'])
    // A hole where its second block was to land.
    const y = path.join(app, 'dist', 'y')
    const { mtime } = await stat(y)
    await writeFile(y, 'y'.repeat(4096))
    await truncate(y, 4098)
    await utimes(y, mtime, mtime)
    restart()
    await rm(path.join(app, '.rec-js'), { recursive: true })
    await writeFile(path.join(app, 'dist', 'mark'), 'm')
    await build('js')
    expect(dist()).toEqual(['x', 'y'])
    expect(dist().map(holds)).toEqual(['x1', 'y0'])
  },
  TIMEOUT,
)

it.skipIf(process.platform !== 'linux').each([
  ['an empty file', 'touch dist/.nojekyll', false],
  ['a sparse file', 'truncate -s 9000 dist/.nojekyll', false],
  ['blocks of zeros', 'head -c 9000 /dev/zero > dist/.nojekyll', false],
  ['an empty file of a cached step behind it', '', false],
  ['an empty file of its own entry', 'touch dist/.nojekyll', true],
])(
  'nor does a restart take any where %s was made so',
  async (how, makes, cached) => {
    const behind = how.includes('behind')
    const one = step('js', `${RECORDED}; ${makes || 'true'}`, "'lib/**'", `cache: ${cached}`)
    const mark = step('mark', 'touch dist/.nojekyll', '', "cache: true, dependsOn: ['js']")
    await start(behind ? `${one}, ${mark}` : one)
    const pages = ['.nojekyll', 'x', 'y']
    for (const x of ['x1', 'x2', 'x3']) {
      await build(behind ? 'mark' : 'js')
      expect(dist()).toEqual(pages)
      // The notes a hit alone takes.
      if (cached && x === 'x1') {
        await rm(path.join(root, '.vx/cache/kept'), { recursive: true })
        await rm(path.join(app, 'dist'), { recursive: true })
        await build('js')
      }
      const db = new Database(path.join(root, '.vx/cache/cache.db'))
      db.exec("UPDATE schema_meta SET value = 'another' WHERE key = 'boot'")
      db.close()
      await lib('x', x)
    }
  },
  TIMEOUT,
)

it.each([
  ['its pages in the record', 'SIGINT', RECORDED],
  ['the notes lost before', 'SIGINT', RECORDED],
  ['a page half written', 'SIGINT', SLOW],
  ['a page half written', 'SIGKILL', SLOW],
  ['cached till then', 'SIGINT', RECORDED],
] as const)(
  'nor does an uncached step behind a cached one lose any (%s, %p)',
  async (how, signal, command) => {
    const pub = step('pub', 'mkdir -p dist; cp src/page dist/a', "'src/page'", 'cache: true')
    const steps = (cached: boolean): string =>
      `${pub}, ${step('js', `cat dist/a || exit 1; ${command}`, "'lib/**'", `dependsOn: ['pub'], cache: ${cached}`)}`
    await start(steps(how === 'cached till then'))
    await touch('gen')
    await src('page', 'p0')
    await build('js')
    if (how === 'cached till then') await change(steps(false))
    if (how === 'the notes lost before')
      await rm(path.join(root, '.vx/cache/kept'), { recursive: true })
    // Both steps run in the stopped build, and the first has nothing to do in the next.
    await src('page', 'p1')
    await lib('x', 'x1')
    await killedIn('js', signal)
    await lib('y', 'y1')
    expect(await build('js')).not.toContain('runs again')
    expect(dist()).toEqual(['a', 'x', 'y'])
    expect(dist().map(holds)).toEqual(['p1', 'x1', 'y1'])
  },
  TIMEOUT,
)
