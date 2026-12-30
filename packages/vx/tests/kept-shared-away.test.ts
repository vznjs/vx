// A step out of the config, as on another branch, beside others that fill its `dist`: what it left
// there, and what the others left, is there when it comes back. And one run beside vx, by hand.
import { readdirSync } from 'node:fs'
import { chmod, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { build, change, start } from './helpers/joined-steps.js'
import { app, dist, holds, removeEach, root, src, TIMEOUT } from './helpers/kept-shared-dist.js'
import { COMPILE, js, lib, step, TYPES } from './helpers/recorded-steps.js'
import { runsElsewhere, runsOnWorker } from './helpers/runs-elsewhere.js'
import { vx } from './helpers/vx.js'

removeEach()

const COMMANDS: Record<string, [command: string, files: string]> = {
  js: ['mkdir -p dist; cp lib/* dist/', "'lib/**'"],
  types: [TYPES, "'lib/**'"],
  del: ['rm -f dist/y', "'package.json'"],
  css: ['cp src/style dist/css', "'src/style'"],
  ban: [
    'for f in dist/x dist/y; do grep -q banner $f || echo banner >> $f; done',
    "'package.json'",
  ],
  head: ['for f in dist/*.d; do grep -q head $f || echo head >> $f; done', "'package.json'"],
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
  'compiled pages stay as a step that wrote into them leaves, then an edit',
  async () => {
    await start(chain('js+ types head+'))
    await build('all')
    await change(chain('js+ types'))
    for (const x of ['x1', 'x2']) {
      await lib('x', x)
      for (let i = 0; i < 2; i++) {
        await build('all')
        expect(dist()).toEqual(['x', 'x.d', 'y', 'y.d'])
        expect(holds('x.d')).toBe(x)
      }
    }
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

it(
  'builds on a worker are saved after a page moved, though dist here came from the cache',
  async () => {
    const steps = (one: string, two: string): string =>
      [one, two]
        .map((its, i) =>
          step(
            ['one', 'two'][i]!,
            `mkdir -p dist; for f in ${its}; do cp lib/$f dist/$f; done`,
            "'lib/**'",
            `${i === 0 ? '' : "dependsOn: ['one'], "}cache: true`,
          ).replace(', clean: false', ''),
        )
        .join(', ')
    await start(steps('p q', 'r'))
    for (const f of ['p', 'q', 'r']) await lib(f, f)
    const run = async (): Promise<string> => {
      const r = await vx(root, ['run', 'two', '--all'])
      expect(r.code, r.text).toBe(0)
      expect(['p', 'q', 'r'].map((f) => holds(f))).toEqual(['p', 'q', 'r'])
      return r.text
    }
    await runsOnWorker()
    await run()
    await rm(path.join(app, 'dist'), { recursive: true })
    await run()
    await change(steps('p', 'q r'))
    expect(await run()).not.toContain('not saved')
    await lib('x', 'x1')
    expect(await run()).not.toContain('not saved')
  },
  TIMEOUT,
)

it.each([[true], [false]])(
  'a page moves to a first step that finds it there, after a build on a worker: %p',
  async (worker) => {
    // `icon` has no source of its name, and only one of the two commands tells of the move.
    const steps = (one: string): string =>
      [
        step('one', `mkdir -p dist; cp -u lib/p dist/; ${one}`, "'lib/**'", 'cache: true'),
        step('two', 'sh ./tw*.sh', "'lib/**', 'two.sh'", "dependsOn: ['one'], cache: true").replace(
          ', clean: false',
          '',
        ),
        step(
          'use',
          'mkdir -p out; cat dist/* > out/all',
          '',
          "dependsOn: ['two'], cache: true",
        ).replace("['dist/**']", "['out/**']"),
      ].join(', ')
    const two = (text: string): Promise<void> => writeFile(path.join(app, 'two.sh'), text)
    await start(steps('true'))
    for (const f of ['p', 'q']) await lib(f, f)
    await two('mkdir -p dist; cp lib/q dist/; cp lib/q dist/icon')
    if (worker) await runsOnWorker()
    const run = async (): Promise<void> => {
      const r = await vx(root, ['run', 'use', '--all'])
      expect(r.code, r.text).toBe(0)
      expect(['p', 'q', 'icon'].map((f) => holds(f))).toEqual(['p', 'q', 'q'])
      expect(await readFile(path.join(app, 'out/all'), 'utf8')).toBe('q\np\nq\n')
    }
    await run()
    await writeFile(path.join(root, '.vx/here'), '')
    await two('mkdir -p dist; cp lib/q dist/')
    await change(steps('cp -u lib/q dist/icon'))
    await run()
    await run()
  },
  TIMEOUT,
)

it(
  'a page moves to a first step in two builds, once both made another one',
  async () => {
    const steps = (one: string, two: string): string =>
      [
        step(
          'one',
          `mkdir -p dist; for f in $(cat lib/its); do cmp -s lib/$f dist/$f || cp lib/$f dist/; done; ${one}`,
          "'lib/**'",
          'cache: false',
        ),
        step('two', `cp ${two} dist/`, "'lib/?'", "dependsOn: ['one'], cache: true").replace(
          ', clean: false',
          '',
        ),
      ].join(', ')
    await start(steps('true', 'lib/p lib/q lib/s'))
    for (const f of ['p', 'q', 'r', 's']) await lib(f, f)
    const builds: [its: string, one: string, two: string][] = [
      ['r', 'true', 'lib/p lib/q lib/s'],
      ['r s', 'echo', 'lib/p lib/q lib/s'],
      ['r s', 'echo', 'lib/p lib/q'],
      ['r s q', 'echo', 'lib/p lib/q'],
      ['r s q', 'echo', 'lib/p'],
    ]
    for (const [its, one, two] of builds) {
      await lib('its', its)
      await change(steps(one, two))
      await build('two')
      expect(['p', 'q', 'r', 's'].map((f) => holds(f))).toEqual(['p', 'q', 'r', 's'])
    }
  },
  TIMEOUT,
)

it(
  'a page that moved one step earlier stays in each later build that changes nothing',
  async () => {
    const steps = (makes: readonly string[]): string =>
      makes
        .map((its, i) => {
          const command = `mkdir -p dist; for f in ${its}; do cmp -s lib/$f dist/$f || cp lib/$f dist/; done`
          const after = i === 0 ? '' : `dependsOn: ['s${i}'], `
          const task = step(`s${i + 1}`, command, "'lib/**'", `${after}cache: ${i % 2 === 0}`)
          return i === 3 ? task : task.replace(', clean: false', '')
        })
        .join(', ')
    const pages = ['p', 'q', 'r', 's', 't']
    await start(steps(['p', 'q', 'r s', 't']))
    for (const f of pages) await lib(f, f)
    await build('s4')
    await change(steps(['p', 'q r', 's', 't']))
    for (let i = 0; i < 5; i++) {
      await build('s4')
      expect(
        pages.map((f) => holds(f)),
        `build ${i}`,
      ).toEqual(pages)
    }
  },
  TIMEOUT,
)
