// A step out of the config, as on another branch, beside others that fill its `dist`: what it left
// there, and what the others left, is there when it comes back. And one run beside vx, by hand.
import { readdirSync } from 'node:fs'
import { chmod, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { build, change, start } from './helpers/joined-steps.js'
import { app, dist, holds, removeEach, root, src, TIMEOUT } from './helpers/kept-shared-dist.js'
import { COMPILE, js, lib, step } from './helpers/recorded-steps.js'
import { runsElsewhere } from './helpers/runs-elsewhere.js'
import { vx } from './helpers/vx.js'

removeEach()

const TYPES =
  'mkdir -p .rec; for f in lib/*; do b=$(basename $f); cmp -s $f .rec/$b || { cp $f dist/$b.d; cp $f .rec/; }; done'
const COMMANDS: Record<string, [command: string, files: string]> = {
  js: ['mkdir -p dist; cp lib/* dist/', "'lib/**'"],
  types: [TYPES, "'lib/**'"],
  del: ['rm -f dist/y', "'package.json'"],
  css: ['cp src/style dist/css', "'src/style'"],
  ban: [
    'for f in dist/x dist/y; do grep -q banner $f || echo banner >> $f; done',
    "'package.json'",
  ],
}
/** Steps in this order, each after the one before; `+`: cached. */
const chain = (steps: string): string => {
  let on = ''
  const made = steps.split(' ').map((s) => {
    const name = s.replace('+', '')
    const [command, files] = COMMANDS[name]!
    const task = step(name, command, files, `dependsOn: [${on}], cache: ${name !== s}`)
    on = `'${name}'`
    return task
  })
  return `${made.join(', ')}, all: { dependsOn: [${on}] }`
}

it.each([
  // The step that leaves is another one than the one with the record.
  ['js+ types css', 'js+ types', 'x'],
  ['js+ types css+', 'js+ types', 'x'],
  // The one with the record leaves.
  ['js+ types', 'js+', 'x'],
  ['js+ types', 'js+', ''],
  ['js+ types css+', 'js+ css+', 'style'],
  ['js+ types css+', 'js+ css+', 'style x'],
  ['js+ types ban+', 'js+ ban+', 'x'],
])(
  'pages of all steps are there after a branch without one (%p, then %p, edited there: %p)',
  async (all, fewer, edits) => {
    await start(chain(all))
    await src('style', 's0')
    await lib('z', 'z0')
    await build('all')
    await change(chain(fewer))
    let x = 'x0'
    for (const f of edits.split(' ')) {
      if (f === 'x') await lib('x', (x = 'x1'))
      if (f === 'style') await src('style', 's1')
      await build('all')
    }
    await change(chain(all))
    await build('all')
    await lib('y', 'y1')
    await build('all')
    expect(dist().filter((f) => f !== 'css')).toEqual(['x', 'x.d', 'y', 'y.d', 'z', 'z.d'])
    expect([holds('x.d'), holds('y.d')]).toEqual([x, 'y1'])
  },
  TIMEOUT,
)

it(
  'an entry saved while a step is away holds none of its pages',
  async () => {
    await start(chain('js+ types'))
    await build('all')
    await change(chain('js+'))
    await lib('x', 'x1')
    await build('all')
    expect(dist()).toEqual(['x', 'x.d', 'y', 'y.d'])
    await rm(path.join(app, 'dist'), { recursive: true })
    await build('all')
    expect(dist()).toEqual(['x', 'y'])
  },
  TIMEOUT,
)

it(
  'the store in another home after a fresh checkout takes no pages of an uncached step',
  async () => {
    const js = step('js', COMPILE, "'lib/**'", 'cache: true')
    const recorded = js.replace("files: ['dist/**']", "files: ['dist/**', '.rec-js/**']")
    await start(chain('js+ types ban+').replace(/^js: .*? \}, (?=types)/s, `${recorded}, `))
    const buildAt = async (home: string): Promise<void> => {
      const env = { VX_CACHE_DIR: undefined, XDG_CACHE_HOME: `${root}/.vx/tmp/${home}` }
      const r = await vx(root, ['run', 'packages/app#all'], { env })
      expect(r.code, r.text).toBe(0)
      expect(dist()).toEqual(['x', 'x.d', 'y', 'y.d'])
    }
    await buildAt('a')
    for (const d of ['dist', '.rec', '.rec-js']) await rm(path.join(app, d), { recursive: true })
    await buildAt('a')
    await buildAt('b')
    await lib('y', 'y1')
    await buildAt('b')
    expect(holds('y.d')).toBe('y1')
  },
  TIMEOUT,
)

it.each([['x'], ['']])(
  'pages of a step that clears its own go with it (%p edited)',
  async (edit) => {
    const js = step('js', COMMANDS['js']![0], "'lib/**'", 'cache: true')
    const copies = step(
      'copies',
      'for f in lib/*; do cp $f dist/$(basename $f).d; done',
      "'lib/**'",
      "dependsOn: ['js'], cache: false",
    ).replace(', clean: false', '')
    await start(`${js}, ${copies}`)
    await build('copies')
    await change(js)
    if (edit !== '') await lib(edit, 'x1')
    await build('js')
    expect(dist()).toEqual(['x', 'y'])
  },
  TIMEOUT,
)

it(
  'back at the one command for both, a hit leaves no page of a source that is gone',
  async () => {
    const [js, files] = COMMANDS['js']!
    const both = step('js', `${js}; ${TYPES.replaceAll('.rec', '.both')}`, files, 'cache: true')
    await start(both)
    await build('js')
    await change(chain('js+ types'))
    await rm(path.join(app, 'dist'), { recursive: true })
    await build('all')
    await lib('z', 'z0')
    await build('all')
    await rm(path.join(app, 'lib/z'))
    await change(both)
    await build('js')
    expect(dist()).toEqual(['x', 'x.d', 'y', 'y.d'])
  },
  TIMEOUT,
)

it(
  'types compiled by hand beside vx are saved behind, as those vx compiled itself',
  async () => {
    await start(chain('js+ types ban+'))
    await build('all')
    for (const x of ['x1', 'x2']) {
      await lib('x', x)
      expect(Bun.spawnSync(['sh', '-c', TYPES], { cwd: app }).exitCode).toBe(0)
      expect(await build('all')).not.toContain('not saved')
      expect(holds('x.d')).toBe(x)
    }
    const again = await build('all')
    expect(again).not.toContain('not saved')
    expect(again).toContain('2↓')
  },
  TIMEOUT,
)

it(
  'nor do types compiled by hand once stop the saves of later edits, two cached steps before them',
  async () => {
    await start(chain('js+ css+ types'))
    await src('style', 's0')
    await build('all')
    await rm(path.join(app, '.rec'), { recursive: true })
    expect(Bun.spawnSync(['sh', '-c', TYPES], { cwd: app }).exitCode).toBe(0)
    for (const [file, text] of [
      ['y', 'y1'],
      ['x', 'x1'],
      ['y', 'y2'],
      ['x', 'x2'],
    ] as const) {
      await lib(file, text)
      expect(await build('all')).not.toContain('not saved')
      expect(holds(`${file}.d`)).toBe(text)
    }
  },
  TIMEOUT,
)

it.each(['a new command', 'an edited input'])(
  'a banner put into the types by hand is not left out of its entry (%s)',
  async (how) => {
    const by = 'for f in $(cat src/list); do grep -q banner $f || echo banner >> $f; done'
    const steps = (command: string): string =>
      `${chain('js+ types')}, ${step('ban', command, "'src/list'", "dependsOn: ['types'], cache: true")}`
    await start(steps(by))
    await src('list', 'dist/x')
    await build('ban')
    let now = by
    if (how === 'a new command') {
      now = by.replace('$(cat src/list)', 'dist/x dist/x.d')
      await change(steps(now))
      await lib('y', 'y1')
    } else await src('list', 'dist/x dist/x.d')
    expect(Bun.spawnSync(['sh', '-c', now], { cwd: app }).exitCode).toBe(0)
    await build('ban')
    for (const d of ['dist', '.rec']) await rm(path.join(app, d), { recursive: true })
    await build('ban')
    expect(holds('x.d')).toContain('banner')
  },
  TIMEOUT,
)

it.each(['cache cleaned', 'first use'])(
  'the types stay once every file got a new change time, after a build with no notes (%s)',
  async (how) => {
    // Its record is an output of the first step: started clean, that makes each page anew.
    const first = js(true).replace("files: ['dist/**']", "files: ['dist/**', '.rec-js/**']")
    await start(`${first}, ${step('all', TYPES, "'lib/**'", "dependsOn: ['js'], cache: false")}`)
    await build('all')
    if (how === 'first use') await rm(path.join(root, '.vx/cache'), { recursive: true })
    else await vx(root, ['cache', 'clean'])
    await build('all')
    // As `chown -R` or a copy does.
    for (const d of ['dist', '.rec-js'])
      for (const f of readdirSync(path.join(app, d))) await chmod(path.join(app, d, f), 0o600)
    await build('all')
    expect(dist()).toEqual(['x', 'x.d', 'y', 'y.d'])
  },
  TIMEOUT,
)

it(
  'an old page deleted by hand with its source takes no other along at the next edit',
  async () => {
    await start(chain('js+ types'))
    await lib('z', 'z0')
    await build('all')
    for (const f of ['lib/z', 'dist/z', 'dist/z.d']) await rm(path.join(app, f))
    await lib('x', 'x1')
    await build('all')
    expect(dist()).toEqual(['x', 'x.d', 'y', 'y.d'])
    expect(holds('x.d')).toBe('x1')
  },
  TIMEOUT,
)

/** Writes what differs from its record. */
const BY = (record: string): string =>
  `mkdir -p dist .r; for f in lib/*; do b=$(basename $f); cmp -s $f ${record}$b || { cp $f dist/$b; cp $f ${record}$b; }; done`
it.each([
  ['a bundler', 'cp lib/* dist/', 'renames', ['x.d', 'x.m', 'y.d', 'y.m']],
  ['a bundler', 'cp lib/* dist/', 'deletes', ['x', 'x.d', 'y.d']],
  ['tsc', BY('.r/'), 'deletes', ['x', 'x.d', 'y.d']],
  ['tsc', BY('.r/'), 'renames', ['x.d', 'x.m', 'y.d', 'y.m']],
  ['tsc, its record in dist', BY('dist/.r-'), 'renames', ['x.d', 'x.m', 'y.d', 'y.m']],
])(
  'the types stay in the next builds behind %s as a last step takes its pages (%#)',
  async (_, command, does, pages) => {
    const last =
      does === 'deletes' ? 'rm -f dist/y' : 'for f in x y; do mv dist/$f dist/$f.m; done; true'
    await start(
      [
        step('js', `mkdir -p dist; ${command}`, "'lib/**'", 'cache: false'),
        step('types', TYPES, "'lib/**'", "dependsOn: ['js'], cache: false"),
        step('last', last, '', "dependsOn: ['types'], cache: false").replace(', clean: false', ''),
      ].join(', '),
    )
    for (let i = 0; i < 3; i++) {
      if (i === 2) await lib('x', 'x1')
      await build('last')
      expect(dist().filter((f) => !f.startsWith('.'))).toEqual(pages)
    }
  },
  TIMEOUT,
)

it(
  'the types stay in a build here after one of their step on another machine',
  async () => {
    await start(chain('js+ types del+'))
    const here = await readFile(path.join(root, '.vx/workspace.mjs'), 'utf8')
    await build('all')
    await runsElsewhere('types')
    await build('all')
    await writeFile(path.join(root, '.vx/workspace.mjs'), here)
    await lib('x', 'x1')
    await build('all')
    expect(dist()).toEqual(['x', 'x.d', 'y.d'])
    expect(holds('x.d')).toBe('x1')
  },
  TIMEOUT,
)

it.each([['with no edit'], ['after an edit'], ['its record declared, a page deleted by hand']])(
  'the types stay once their step is no longer cached, behind one that deletes a page (%s)',
  async (when) => {
    const task = (command: string, files: string, more: string): string =>
      `{ exec: { command: '${command}' }, inputs: { files: ['lib/**'] }, outputs: { files: [${files}]${more} }`
    const steps = (types: string): string =>
      `js: ${task(COMMANDS['js']![0], "'dist/?'", ' }, cache: true')}, types: ${types},
       all: ${task('rm -f dist/y dist/y.d', "'dist/**'", ", clean: false }, dependsOn: ['js', 'types'], cache: true")}`
    const types = `mkdir -p dist; ${TYPES}`
    await start(steps(task(types, "'dist/*.d', '.rec/**'", ', clean: false }, cache: true')))
    await lib('z', 'z0')
    await build('all')
    const byHand = when.endsWith('by hand')
    if (byHand) await rm(path.join(app, 'dist/z.d'))
    await change(
      steps(
        task(
          types,
          byHand ? "'dist/*.d', '.rec/**'" : "'dist/*.d'",
          ', clean: false }, cache: false',
        ),
      ),
    )
    if (when === 'after an edit') await lib('x', 'x1')
    await build('all')
    await build('all')
    expect(dist()).toEqual(['x', 'x.d', 'z', 'z.d'])
    expect(holds('x.d')).toStartWith(when === 'after an edit' ? 'x1' : 'x')
  },
  TIMEOUT,
)

const last = (command: string, after: string): string =>
  step('last', command, '', `dependsOn: ['${after}'], cache: false`).replace(', clean: false', '')
const rename = (to: string): string => `for f in dist/?; do [ ! -e $f ] || mv $f ${to}; done`
it.each([
  ['renames', '.r/', '.m', last(rename('$f.m'), 'js')],
  ['gives a hash', 'dist/.r-', '-1a', last(rename('$f-1a'), 'js')],
  [
    'renames before one that deletes a page',
    '.r/',
    '.m',
    `${step('ren', rename('$f.m'), '', "dependsOn: ['js'], cache: true")}, ${last('rm -f dist/y.m', 'ren')}`,
  ],
])(
  'pages a step %s stay behind the tsc that made them (%#)',
  async (does, record, to, steps) => {
    await start(`${step('js', BY(record), "'lib/**'", 'cache: false')}, ${steps}`)
    await lib('z', 'z0')
    const pages = (does.includes('deletes') ? ['x', 'z'] : ['x', 'y', 'z']).map((f) => f + to)
    const held = (): string[] => dist().filter((f) => !f.startsWith('.'))
    for (let i = 0; i < 4; i++) {
      if (i === 2) await lib('x', 'x1')
      await build('last')
      expect(held()).toEqual(pages)
    }
    expect(holds(`x${to}`)).toStartWith('x1')
    if (to !== '.m' || does !== 'renames') return
    await rm(path.join(app, 'lib/z'))
    await build('last')
    expect(held()).toEqual(['x.m', 'y.m'])
  },
  TIMEOUT,
)

it(
  'a page a cached step deletes stays deleted once the step that made it is no longer cached',
  async () => {
    const js = step('js', BY('.r/'), "'lib/**'", 'cache: true')
    const del = step('last', 'rm -f dist/y', '', "dependsOn: ['js'], cache: true")
    await start(`${js.replace("'dist/**'", "'dist/**', '.r/**'")}, ${del}`)
    await build('last')
    await change(`${js.replace('cache: true', 'cache: false')}, ${del}`)
    await build('last')
    expect(dist()).toEqual(['x'])
    // As in a fresh clone.
    for (const d of ['dist', '.r']) await rm(path.join(app, d), { recursive: true })
    await build('last')
    expect(dist()).toEqual(['x'])
  },
  TIMEOUT,
)

it(
  'a page named otherwise than its source stays once a last step renamed it',
  async () => {
    const bundle =
      'mkdir -p dist .r; cat lib/* > .r/now; cmp -s .r/now dist/.r || { cp .r/now dist/k; cp .r/now dist/.r; }'
    await start(`${step('js', bundle, "'lib/**'", 'cache: false')}, ${last(rename('$f.m'), 'js')}`)
    for (let i = 0; i < 4; i++) {
      if (i === 2) await lib('x', 'x1')
      await build('last')
      expect(dist()).toEqual(['.r', 'k.m'])
    }
    expect(holds('k.m')).toStartWith('x1')
  },
  TIMEOUT,
)

it(
  'a renamed page of a step cached no longer goes with its source',
  async () => {
    const js = step('js', BY('.r/'), "'lib/**'", 'cache: true')
    const ren = last(rename('$f.m'), 'js')
    await start(`${js.replace("'dist/**'", "'dist/**', '.r/**'")}, ${ren}`)
    await build('last')
    await change(`${js.replace('cache: true', 'cache: false')}, ${ren}`)
    await build('last')
    expect(dist()).toEqual(['x.m', 'y.m'])
    await rm(path.join(app, 'lib/y'))
    await build('last')
    expect(dist()).toEqual(['x.m'])
  },
  TIMEOUT,
)
