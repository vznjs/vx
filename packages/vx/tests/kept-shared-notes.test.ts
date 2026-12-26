// Two steps fill one `dist` and the first keeps its files. What the second left
// there and no entry holds (a run that saved nothing, an emptied cache) is
// known from vx's notes alone.
import { cp, mkdir, readdir, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'bun:test'
import {
  app,
  dist,
  holds,
  removeEach,
  root,
  run,
  setUp,
  src,
  task,
  TIMEOUT,
} from './helpers/kept-shared-dist.js'
import { BIN, vx } from './helpers/vx.js'
import { addedAs, sameAdded } from '../src/orchestrator/added-notes.js'
import { acquireRunLock } from '../src/orchestrator/index.js'

removeEach()

// The build that leaves the page saves nothing: it fails, or is told to.
for (const [how, args, code] of [
  ['fails', [], 1],
  ['runs with --no-cache', ['--no-cache'], 0],
] as const)
  it(
    `a page of an undone edit goes with the hit after a build that ${how}`,
    async () => {
      await setUp(`{
        pages: { exec: { command: 'mkdir -p dist; [ -e dist/a ] || echo a > dist/a' },
          inputs: { files: ['inc.mjs'] }, outputs: { files: ['dist/**'], clean: false } },
        build: ${task('js', "dependsOn: ['pages'], inputs: { files: ['src/**', 'inc.mjs'] },").replace(".rec-js'", ".rec-js && [ ! -e fail ]'")} }`)
      await run()
      expect(dist()).toEqual(['a', 'one.js', 'two.js'])
      await src('new', 'v1')
      if (code === 1) await mkdir(path.join(app, 'fail'))
      const r = await vx(root, ['run', 'packages/app#build', ...args])
      expect(r.code, r.text).toBe(code)
      expect(dist()).toContain('new.js')
      await unlink(path.join(app, 'src/new'))
      await rm(path.join(app, 'fail'), { recursive: true, force: true })
      expect(await run()).toMatch(/ 1[↓✓]/)
      expect(dist()).toEqual(['a', 'one.js', 'two.js'])
    },
    TIMEOUT,
  )

// A banner: the second step writes the first one's files again.
const BANNER = `for f in dist/*.js; do grep -q banner $f || echo banner >> $f; done; echo z > dist/z`

/** Two tools, each with its record in the one `dist`: the first keeps its files, the second is cleaned. */
const RECORDS = (cached: boolean, second = 'bun inc.mjs d dist/.rec-d more'): string => `{
  gen: { exec: { command: 'bun inc.mjs js dist/.rec-js' }, inputs: { files: ['src/**', 'inc.mjs'] },
    outputs: { files: ['dist/**'], clean: false }, cache: ${cached} },
  build: { dependsOn: ['gen'], exec: { command: ${JSON.stringify(second)} },
    inputs: { files: ['more/**', 'inc.mjs'] }, outputs: { files: ['dist/**'] }, cache: true } }`
/** The second tool's sources, whole: `a1 b1` is `a` holding 1 and `b` holding 1. */
const more = async (files: string): Promise<void> => {
  await rm(path.join(app, 'more'), { recursive: true, force: true })
  await mkdir(path.join(app, 'more'))
  for (const f of files.split(' ')) await writeFile(path.join(app, 'more', f[0]!), f[1]!)
}
const pages = (): string[] => dist().filter((f) => !f.startsWith('.'))

// Cleared in part, a tool's record tells of pages that went, and it writes none of them.
it(
  'after `vx cache clean` no page goes without the record that names it',
  async () => {
    await setUp(RECORDS(false))
    await more('a1 b1')
    await run()
    expect((await vx(root, ['cache', 'clean'])).code).toBe(0)
    await run()
    for (const next of ['a1 c1', 'c1 d1']) {
      await more(next)
      await run()
    }
    expect(pages()).toEqual(['c.d', 'd.d', 'one.js', 'two.js'])
  },
  TIMEOUT,
)

it(
  'a page a forced run finds beside files nobody knew goes with the record too',
  async () => {
    await setUp(RECORDS(true))
    for (const next of ['a1 b1', 'c1']) {
      await more(next)
      await run()
    }
    expect((await vx(root, ['cache', 'clean'])).code).toBe(0)
    await run()
    await more('c1 d1')
    for (const flag of ['--no-cache', '--force']) {
      const r = await vx(root, ['run', 'packages/app#build', flag])
      expect(r.code, r.text).toBe(0)
      expect(pages(), flag).toEqual(['c.d', 'd.d', 'one.js', 'two.js'])
    }
  },
  TIMEOUT,
)

it(
  'with the files nobody knew gone, every build is saved again',
  async () => {
    await setUp(RECORDS(true))
    await more('a1 b1')
    await run()
    expect((await vx(root, ['cache', 'clean'])).code).toBe(0)
    expect(await run()).toContain('.rec-d was there before vx first built here')
    await rm(path.join(app, 'dist'), { recursive: true })
    expect(await run()).not.toContain('not saved')
    for (const v of ['v2', 'v3']) {
      await src('one', v)
      expect(await run(), v).not.toContain('not saved')
    }
  },
  TIMEOUT,
)

it(
  'an entry made of files nobody knew is no word on whose they are once they went',
  async () => {
    await setUp(RECORDS(true))
    await more('a1 b1')
    await run()
    expect((await vx(root, ['cache', 'clean'])).code).toBe(0)
    await run()
    await src('one', 'v2')
    await run()
    await rm(path.join(app, 'dist'), { recursive: true })
    await src('one', 'v3')
    await more('a1')
    await run()
    await more('c1 d1')
    await run()
    const r = await vx(root, ['run', 'packages/app#build', '--no-cache'])
    expect(r.code, r.text).toBe(0)
    expect(pages()).toEqual(['c.d', 'd.d', 'one.js', 'two.js'])
  },
  TIMEOUT,
)

it(
  'old pages still go where the task also writes the first one’s files again',
  async () => {
    await setUp(RECORDS(false, `${BANNER}; for f in more/*; do cp $f dist/$(basename $f).d; done`))
    for (const next of ['a1 b1', 'a1 c1', 'c1 d1']) {
      await more(next)
      const r = await vx(root, ['run', 'packages/app#build', '--no-cache'])
      expect(r.code, r.text).toBe(0)
    }
    expect(pages()).toEqual(['c.d', 'd.d', 'one.js', 'two.js', 'z'])
  },
  TIMEOUT,
)

it(
  'a file no other step may write is the step’s own after a cache clean',
  async () => {
    const own = 'mkdir -p dist gen; [ -e gen/x ] || echo x > gen/x; cat src/* > dist/all.js'
    await setUp(
      RECORDS(true)
        .replace('bun inc.mjs js dist/.rec-js', own)
        .replace("['dist/**']", "['dist/**', 'gen/**']"),
    )
    await more('a1')
    await run()
    expect((await vx(root, ['cache', 'clean'])).code).toBe(0)
    for (const f of ['a.d', '.rec-d']) await rm(path.join(app, 'dist', f))
    await run()
    await src('one', 'v2')
    expect(await run()).not.toContain('not saved')
  },
  TIMEOUT,
)

for (const [how, left] of [
  ['a run killed under its command', '{"files":[],"rewrote":false,"running":true}'],
  ['an older vx', undefined],
] as const)
  it(
    `old pages go again in the second run after ${how}`,
    async () => {
      // Its record is new each time, and it takes no old page away.
      const second = 'for f in more/*; do cp $f dist/$(basename $f).d; done; ls more > dist/.rec-d'
      await setUp(RECORDS(false, second))
      const forced = async (next: string): Promise<void> => {
        await more(next)
        const r = await vx(root, ['run', 'packages/app#build', '--no-cache'])
        expect(r.code, r.text).toBe(0)
      }
      await forced('a1 b1')
      const kept = path.join(root, '.vx/cache/kept')
      const [name] = (await readdir(kept)).filter((f) => f.endsWith('.unknown'))
      const note = path.join(kept, name!)
      await (left === undefined ? rm(note) : writeFile(note, left))
      // As its command had left it: written since the note on it.
      await writeFile(path.join(app, 'dist/.rec-d'), 'b')
      for (const next of ['c1', 'd1']) await forced(next)
      expect(pages()).toEqual(['d.d', 'one.js', 'two.js'])
    },
    TIMEOUT,
  )

it(
  'a step told to clean from now on leaves no record of pages that went',
  async () => {
    await setUp(RECORDS(false).replace("['dist/**'] }", "['dist/**'], clean: false }"))
    await more('a1 b1')
    await run()
    expect((await vx(root, ['cache', 'clean'])).code).toBe(0)
    await more('a1 b1 c1')
    await run()
    const config = path.join(app, 'vx.config.mjs')
    const text = await Bun.file(config).text()
    await writeFile(
      config,
      text.replace('clean: false }, cache: true', 'clean: true }, cache: true'),
    )
    await more('a1 b1 c1 d1')
    await run()
    expect(pages()).toEqual(['a.d', 'b.d', 'c.d', 'd.d', 'one.js', 'two.js'])
  },
  TIMEOUT,
)

it(
  'files nobody knew are known once `dist` was deleted and built again',
  async () => {
    await setUp(RECORDS(false))
    await more('a1')
    await run()
    expect((await vx(root, ['cache', 'clean'])).code).toBe(0)
    await run()
    await more('b1')
    await run()
    await rm(path.join(app, 'dist'), { recursive: true })
    await run()
    await src('one', 'v2')
    await more('c1')
    await run()
    await more('d1')
    await run()
    expect(pages()).toEqual(['d.d', 'one.js', 'two.js'])
  },
  TIMEOUT,
)

it(
  'a file the first step writes again since is no record of the second one’s',
  async () => {
    const second =
      'for f in dist/*.js; do echo z >> $f; done; for f in more/*; do cp $f dist/$(basename $f).d; done'
    await setUp(RECORDS(false, second))
    const forced = () => vx(root, ['run', 'packages/app#build', '--no-cache'])
    await more('a1')
    await forced()
    expect((await vx(root, ['cache', 'clean'])).code).toBe(0)
    await forced()
    await rm(path.join(app, 'dist/a.d'))
    for (const f of ['one', 'two']) await src(f, 'v2')
    for (const next of ['b1', 'c1']) {
      await more(next)
      await forced()
    }
    expect(pages()).toEqual(['c.d', 'one.js', 'two.js'])
  },
  TIMEOUT,
)

// Each tool's record beside the one `dist`, as `tsconfig.types.tsbuildinfo` is.
const beside = (deps: string, ext: string, from: string, cached: boolean, clean: boolean): string =>
  `{ dependsOn: [${deps}], exec: { command: 'bun inc.mjs ${ext} .rec-${ext} ${from}; [ ! -e fail-${ext} ]' },
    inputs: { files: ['${from}/**', 'inc.mjs'] },
    outputs: { files: ['dist/**', '.rec-${ext}'], clean: ${clean} }, cache: ${cached} }`
const go = async (...args: string[]): Promise<{ code: number; text: string }> =>
  vx(root, ['run', ...args])

it(
  'the first step run alone takes the pages of a second with its record',
  async () => {
    await setUp(`{ gen: ${beside('', 'js', 'src', true, false)},
      build: ${beside("'gen'", 'd', 'more', false, false)} }`)
    await more('a1')
    await run()
    await src('one', 'v2')
    await run()
    await src('one', 'v1')
    expect((await go('packages/app#gen')).code).toBe(0)
    await run()
    expect(pages()).toEqual(['a.d', 'one.js', 'two.js'])
  },
  TIMEOUT,
)

it(
  'after `vx cache clean` a record beside the folder stays with the pages it names',
  async () => {
    await setUp(`{ gen: ${beside('', 'js', 'src', false, false)},
      build: ${beside("'gen'", 'd', 'more', true, true)} }`)
    await more('a1 b1')
    await run()
    expect((await vx(root, ['cache', 'clean'])).code).toBe(0)
    await more('a1')
    await run()
    expect(pages()).toEqual(['a.d', 'one.js', 'two.js'])
  },
  TIMEOUT,
)

it(
  'a first step that failed once it took a second’s pages leaves it no record of them',
  async () => {
    await setUp(`{ gen: ${beside('', 'js', 'src', true, false)},
      build: ${beside("'gen'", 'd', 'more', true, true)} }`)
    await more('a1')
    await run()
    expect((await vx(root, ['cache', 'clean'])).code).toBe(0)
    await run()
    await writeFile(path.join(app, 'fail-js'), '')
    for (const flag of ['--no-cache', '--no-cache'])
      expect((await go('packages/app#build', flag)).code).toBe(1)
    await rm(path.join(app, 'fail-js'))
    await go('packages/app#build', '--no-cache')
    expect(pages()).toEqual(['a.d', 'one.js', 'two.js'])
  },
  TIMEOUT,
)

it(
  'a step that failed and was fixed is saved with the pages it did not write again',
  async () => {
    await setUp(`{ gen: ${beside('', 'js', 'src', false, false)},
      mid: ${beside("'gen'", 'd', 'more', true, false)},
      build: ${beside("'mid'", 'z', 'src', false, false)} }`)
    await more('a1')
    await run()
    await more('b1')
    await writeFile(path.join(app, 'fail-d'), '')
    expect((await go('packages/app#build')).code).toBe(1)
    await rm(path.join(app, 'fail-d'))
    await run()
    await run()
    for (const f of ['dist', '.rec-js', '.rec-d', '.rec-z'])
      await rm(path.join(app, f), { recursive: true })
    await run()
    expect(pages()).toEqual(['b.d', 'one.js', 'one.z', 'two.js', 'two.z'])
  },
  TIMEOUT,
)

it(
  'a middle step run alone takes the last one’s pages with its record',
  async () => {
    await setUp(`{ gen: ${beside('', 'js', 'src', true, true)},
      mid: ${beside("'gen'", 'd', 'more', false, true)},
      build: ${beside("'mid'", 'z', 'src', false, false)} }`)
    await more('a1')
    await run()
    expect((await go('packages/app#mid')).code).toBe(0)
    await run()
    expect(pages()).toEqual(['a.d', 'one.js', 'one.z', 'two.js', 'two.z'])
  },
  TIMEOUT,
)

it(
  'an old file beside the folder is in no entry while nothing says whose the folder’s files are',
  async () => {
    await setUp(`{
      gen: { exec: { command: 'mkdir -p dist; for f in src/*; do cp $f dist/$(basename $f).js; done' },
        inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'], clean: false } },
      build: { dependsOn: ['gen'], exec: { command: 'mkdir -p gen; cat more/* > dist/all.d; cp more/* gen/' },
        inputs: { files: ['more/**'] }, outputs: { files: ['dist/**', 'gen/**'] }, cache: true } }`)
    await more('a1 b1')
    await run()
    expect((await vx(root, ['cache', 'clean'])).code).toBe(0)
    await more('a1')
    await run()
    for (const f of ['dist', 'gen']) await rm(path.join(app, f), { recursive: true })
    await run()
    expect((await readdir(path.join(app, 'gen'))).toSorted()).toEqual(['a'])
  },
  TIMEOUT,
)

it(
  'the first step taking a page of its own alone leaves the second its record',
  async () => {
    const seen = beside("'gen'", 'd', 'more', true, false).replace(
      'bun inc.mjs',
      '[ ! -e .rec-d ] || touch seen; bun inc.mjs',
    )
    await setUp(`{ gen: ${beside('', 'js', 'src', true, false)}, build: ${seen} }`)
    await more('a1')
    await run()
    await src('new', 'v1')
    await run()
    await unlink(path.join(app, 'src/new'))
    expect((await go('packages/app#gen')).code).toBe(0)
    expect(pages()).toEqual(['a.d', 'one.js', 'two.js'])
    await rm(path.join(app, 'seen'), { force: true })
    await more('a2')
    await run()
    expect(await Bun.file(path.join(app, 'seen')).exists()).toBe(true)
  },
  TIMEOUT,
)

it(
  "a page of an undone edit goes with the hit, though a later step's globs name it",
  async () => {
    const step = (ext: string, from: string, more: string): string =>
      `{ ${more} exec: { command: 'bun inc.mjs ${ext} dist/.rec-${ext} ${from}' },
        inputs: { files: ['${from}/**', 'inc.mjs'] }, outputs: { files: ['dist/**'], clean: false } }`
    await setUp(`{ first: ${step('js', 'src', '')},
      middle: ${step('d', 'more', "cache: true, dependsOn: ['first'],")},
      build: ${step('css', 'last', "dependsOn: ['middle'],")} }`)
    await mkdir(path.join(app, 'last'))
    await writeFile(path.join(app, 'last/x'), '1')
    for (const next of ['a1', 'b1', 'a1']) {
      await more(next)
      await writeFile(path.join(app, 'last/x'), next)
      await run()
    }
    expect(pages()).toEqual(['a.d', 'one.js', 'two.js', 'x.css'])
  },
  TIMEOUT,
)

it(
  "a page a later step's banner changed comes back once deleted, and is saved after --no-cache",
  async () => {
    await setUp(`{ first: { exec: { command: 'mkdir -p dist; echo > dist/z' }, inputs: { files: ['inc.mjs'] },
        outputs: { files: ['dist/**'], clean: false } },
      middle: { cache: true, dependsOn: ['first'], exec: { command: 'bun inc.mjs d dist/.rec-d more' },
        inputs: { files: ['more/**', 'inc.mjs'] }, outputs: { files: ['dist/**'], clean: false } },
      build: { dependsOn: ['middle'], inputs: { files: ['more/**'] }, outputs: { files: ['dist/**'], clean: false },
        exec: { command: 'for f in dist/*.d; do grep -q banner $f || echo banner >> $f; done' } } }`)
    await more('a1 b1')
    await run()
    await rm(path.join(app, 'dist/b.d'))
    await more('a1 b1 c1')
    await run()
    expect(pages()).toEqual(['a.d', 'b.d', 'c.d', 'z'])
    await rm(path.join(app, 'dist'), { recursive: true })
    expect((await vx(root, ['run', 'packages/app#build', '--no-cache'])).code).toBe(0)
    await more('a1 b1 c1 d1')
    expect(await run()).not.toContain('left it alone')
    expect(await run()).toMatch(/ 1[↓✓]/)
  },
  TIMEOUT,
)

it(
  "the last step's old page goes with its record once a hit before it took files",
  async () => {
    const step = (ext: string, from: string, more: string): string =>
      `{ ${more} exec: { command: 'bun inc.mjs ${ext} .rec-${ext} ${from}' }, inputs: { files: ['${from}/**', 'inc.mjs'] },
        outputs: { files: ['dist/**', '.rec-${ext}'], clean: false } }`
    await setUp(`{ first: ${step('js', 'src', '')},
      middle: ${step('d', 'more', "cache: true, dependsOn: ['first'],")},
      build: ${step('css', 'last', "dependsOn: ['middle'],")} }`)
    const last = path.join(app, 'last')
    let fresh = true
    for (const [next, page] of [
      ['b1', 'x'],
      ['a1', 'x'],
      ['b1', 'x'],
      ['a1', 'y'],
    ] as const) {
      await more(next)
      await rm(last, { recursive: true, force: true })
      await mkdir(last)
      await writeFile(path.join(last, page), '1')
      await run()
      // As a new checkout beside the same store: nothing built, no note, the entry there.
      if (fresh)
        for (const f of ['dist', '.rec-js', '.rec-d', '.rec-css', '../../.vx/cache/kept'])
          await rm(path.join(app, f), { recursive: true, force: true })
      fresh = false
    }
    expect(pages()).toEqual(['a.d', 'one.js', 'two.js', 'y.css'])
  },
  TIMEOUT,
)

// An older vx left no word on files nobody named.
it.each([false, true])(
  'without its notes a last step whose record lies in dist loses no page to a hit before it (older vx: %p)',
  async (older) => {
    const step = (ext: string, from: string, more: string): string =>
      `{ ${more} exec: { command: 'bun inc.mjs ${ext} dist/.rec-${ext} ${from}' }, inputs: { files: ['${from}/**', 'inc.mjs'] },
        outputs: { files: ['dist/**'], clean: false } }`
    await setUp(`{ first: ${step('js', 'src', '')},
      middle: ${step('d', 'more', "cache: true, dependsOn: ['first'],")},
      build: ${step('css', 'last', "dependsOn: ['middle'],")} }`)
    const last = path.join(app, 'last')
    const kept = path.join(root, '.vx/cache/kept')
    await mkdir(last)
    const build = async (next: string, page: string): Promise<void> => {
      await more(next)
      await writeFile(path.join(last, page), '1')
      await run()
    }
    await build('b1', 'x')
    await rm(path.join(app, 'dist'), { recursive: true })
    await rm(kept, { recursive: true })
    await build('a1', 'x')
    await rm(kept, { recursive: true })
    await build('a1', 'y')
    if (older)
      for (const f of (await readdir(kept)).filter((n) => n.endsWith('.named')))
        await rm(path.join(kept, f))
    await build('b1', 'y')
    await build('a1', 'y')
    expect(pages()).toEqual(['a.d', 'one.js', 'two.js', 'x.css', 'y.css'])
  },
  TIMEOUT,
)

// The second run waits for the first, and dates what that one laid as its own.
it(
  'a page of a build started twice at once goes with the next edit',
  async () => {
    await setUp(RECORDS(false))
    await more('a1')
    await run()
    await more('b1')
    await Promise.all([run(), run()])
    await more('c1')
    await run()
    expect(pages()).toEqual(['c.d', 'one.js', 'two.js'])
  },
  TIMEOUT,
)

it(
  'a last step whose tool ran by hand loses no page to a hit before it',
  async () => {
    // Writes its record only where something changed.
    const last = 'cmp -s last/x dist/.rec-css || { cp last/x dist/x.css; cp last/x dist/.rec-css; }'
    await setUp(`{ first: { exec: { command: 'mkdir -p dist; [ -e dist/z ] || echo > dist/z' }, inputs: { files: ['inc.mjs'] },
        outputs: { files: ['dist/**'], clean: false } },
      middle: { cache: true, dependsOn: ['first'], exec: { command: 'bun inc.mjs d dist/.rec-d more' },
        inputs: { files: ['more/**', 'inc.mjs'] }, outputs: { files: ['dist/**'], clean: false } },
      build: { dependsOn: ['middle'], exec: { command: '${last}' }, inputs: { files: ['last/**'] },
        outputs: { files: ['dist/**'], clean: false } } }`)
    await mkdir(path.join(app, 'last'))
    await writeFile(path.join(app, 'last/x'), '1')
    await more('b1')
    await run()
    await rm(path.join(app, 'dist'), { recursive: true })
    await rm(path.join(root, '.vx/cache/kept'), { recursive: true })
    await more('a1')
    await run()
    await writeFile(path.join(app, 'dist/.rec-css'), '1')
    await run()
    await more('b1')
    await run()
    await more('a1')
    await run()
    expect(pages()).toEqual(['a.d', 'x.css', 'z'])
  },
  TIMEOUT,
)

const QUIET = `import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
const from = process.argv[2], rec = 'dist/.rec-' + from
const had = existsSync(rec) ? readFileSync(rec, 'utf8') : '{}'
const now = Object.fromEntries(readdirSync(from).map((f) => [f, readFileSync(from + '/' + f, 'utf8')]))
mkdirSync('dist', { recursive: true })
for (const f of Object.keys(JSON.parse(had))) if (!(f in now)) rmSync('dist/' + f, { force: true })
for (const f in now) if (JSON.parse(had)[f] !== now[f]) writeFileSync('dist/' + f, now[f])
if (JSON.stringify(now) !== had) writeFileSync(rec, JSON.stringify(now))
`

// Its pages are dated after the other's start.
it(
  'a run that waits while one that asked later goes first saves each step with its pages',
  async () => {
    // Each writes its record only where something changed.
    const step = (n: string, rest: string): string =>
      `{ exec: { command: 'bun quiet.mjs ${n}' }, inputs: { files: ['${n}/**', 'quiet.mjs'] }, ${rest} }`
    await setUp(`{
      first: ${step('src', "outputs: { files: ['dist/**'], clean: false }")},
      middle: ${step('more', "outputs: { files: ['dist/**'] }, cache: true, dependsOn: ['first']")},
      build: ${step('last', "outputs: { files: ['dist/**'] }, dependsOn: ['middle']")} }`)
    await writeFile(path.join(app, 'quiet.mjs'), QUIET)
    await mkdir(path.join(app, 'last'))
    await writeFile(path.join(app, 'last/x'), '1')
    await more('a1 k1')
    await run()
    await more('b1 k1')
    const release = await acquireRunLock(root, { log: () => {} })
    const forced = Bun.spawn([process.execPath, BIN, 'run', 'packages/app#build', '--force'], {
      cwd: root,
      env: { ...process.env, NO_COLOR: '1', CI: '', GITHUB_ACTIONS: '' },
      stdout: 'pipe',
      stderr: 'inherit',
    })
    let said = ''
    const text = new TextDecoder()
    for await (const chunk of forced.stdout)
      if ((said += text.decode(chunk)).includes('waiting for')) break
    forced.kill('SIGSTOP')
    await release()
    await run()
    forced.kill('SIGCONT')
    expect(await forced.exited).toBe(0)
    await run()
    expect(pages()).toEqual(['b', 'k', 'one', 'two', 'x'])
  },
  TIMEOUT,
)

// A page written in the run itself, from a source saved again before it was written.
it(
  'a page a step before it wrote from a source edited since is built anew by the next run',
  async () => {
    await setUp(`{
      pre: { exec: { command: '[ ! -e edit ] || { cp src/one held; cp edit src/one; rm edit; sleep 0.05; mkdir -p dist; cp held dist/one; }' } },
      first: { dependsOn: ['pre'], exec: { command: 'mkdir -p dist; [ dist/one -nt src/one ] || cp src/one dist/one' },
        inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'], clean: false } },
      build: { dependsOn: ['first'], exec: { command: 'echo > dist/z' }, inputs: { files: ['inc.mjs'] }, outputs: { files: ['dist/**'] } } }`)
    await writeFile(path.join(app, 'edit'), 'v3\n')
    await run()
    await run()
    expect(holds('one')).toBe('v3')
  },
  TIMEOUT,
)

// Each writes its page while the other's command runs.
const waits = (n: number, line: string, more: string): string =>
  `{ dependsOn: ['js'], exec: { command: 'sleep 0.${n}; ${line}; sleep 0.3' }, inputs: { files: ['src/**'] }, ${more} }`
const all = (ext: string): string => `outputs: { files: ['dist/*.${ext}'] }`
const pair = (steps: string, js = 'cp src/* dist'): Promise<void> =>
  setUp(`{ ${steps},
    js: { exec: { command: 'mkdir -p dist; ${js}' }, inputs: { files: ['src/**'] },
      outputs: { files: ['dist/**'], clean: false } },
    build: { dependsOn: ['css', 'min'] } }`)

for (const [how, cached, first] of [
  ['both cached', true, []],
  ['one uncached', false, []],
  ['first run with --no-cache', true, ['--no-cache']],
] as const)
  it(
    `two steps side by side after an uncached one that keeps dist are saved, ${how}`,
    async () => {
      await pair(`css: ${waits(1, 'cat src/* > dist/all.css', `${all('css')}, cache: ${cached}`)},
        min: ${waits(2, 'cat src/* > dist/all.min', `${all('min')}, cache: true`)}`)
      const r = await vx(root, ['run', 'packages/app#build', ...first])
      expect(r.code, r.text).toBe(0)
      await src('one', 'v2')
      expect(await run()).not.toContain('changed while it ran')
      expect(await run()).toMatch(cached ? / 2[↓✓]/ : / 1[↓✓]/)
      expect(dist()).toEqual(['all.css', 'all.min', 'one', 'two'])
      expect(holds('all.min')).toBe('v2\nv1')
    },
    TIMEOUT,
  )

// The quick one's entry was saved, and dropped as the run ended.
it(
  'a step stays saved when a slower one beside it writes after its end',
  async () => {
    await pair(`css: ${waits(6, 'cat src/* > dist/all.css', `${all('css')}, cache: true`)},
      min: ${waits(1, 'cat src/* > dist/all.min', `${all('min')}, cache: true`)}`)
    await run()
    await src('one', 'v2')
    expect(await run()).not.toContain('are dropped')
    expect(await run()).toMatch(/ 2[↓✓]/)
    expect(holds('all.min')).toBe('v2\nv1')
  },
  TIMEOUT,
)

it(
  'a quick task that reads the dist is not saved while a slower step writes there',
  async () => {
    await pair(`css: ${waits(6, 'cat src/* > dist/all.css', `${all('css')}, cache: true`)},
      min: { dependsOn: ['js'], exec: { command: 'cat dist/* > pack' }, inputs: { files: ['src/**'] }, outputs: { files: ['pack'] }, cache: true }`)
    await run()
    await src('one', 'v2')
    expect(await run()).toMatch(/app#min: an output of|entries of packages\/app#min are dropped/)
  },
  TIMEOUT,
)

// What it read may be the page of the run before, or half of the new one.
it(
  'a task that reads the dist two steps fill is not saved while the second writes there',
  async () => {
    await pair(`css: ${waits(2, 'cat src/* > dist/all.css', `${all('css')}, cache: true`)},
      min: ${waits(1, 'cat dist/* > pack', "outputs: { files: ['pack'] }, cache: true")}`)
    await run()
    await src('one', 'v2')
    expect(await run()).toMatch(/app#min: an output of packages\/app#js changed while it ran/)
  },
  TIMEOUT,
)

it(
  'a step is not saved while the one beside it writes a file of the first step again',
  async () => {
    await pair(
      `css: ${waits(2, 'echo banner >> dist/one', "outputs: { files: ['dist/one'], clean: false }, cache: true")},
      min: ${waits(1, 'cat dist/one > dist/all.min', `${all('min')}, cache: true`)}`,
      '[ src/one -ot dist/one ] || cp src/one dist/one',
    )
    await run()
    await src('two', 'v2')
    expect(await run()).toMatch(/app#min: an output of packages\/app#js changed while it ran/)
  },
  TIMEOUT,
)

it(
  'a file no step makes goes with the next run when a step in the middle is not cached',
  async () => {
    const step = (n: string, more: string): string =>
      `{ exec: { command: 'mkdir -p dist; cat src/one > dist/${n}' }, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, ${more} }`
    await setUp(`{ first: ${step('a', 'cache: true')}, middle: ${step('b', "dependsOn: ['first']")},
      build: ${step('c', "dependsOn: ['middle'], cache: true")} }`)
    await run()
    await run()
    await writeFile(path.join(app, 'dist/stray'), 'x')
    await run()
    expect(dist()).toEqual(['a', 'b', 'c'])
    expect(await run()).toContain(' 1∅')
  },
  TIMEOUT,
)

// `build` runs on another machine from here on.
async function buildElsewhere(): Promise<void> {
  await writeFile(
    path.join(root, '.vx/elsewhere.mjs'),
    `import { definePlugin } from '${path.resolve(import.meta.dir, '../src/index.ts')}'
export default definePlugin({ dir: '${root}', dirname: '${root}' }, { executor: () => ({
  name: 'elsewhere',
  accepts: (task) => task.taskId.endsWith('#build'),
  async execute(req) {
    const p = Bun.spawn(['sh', '-c', req.command], { cwd: req.cwd, env: req.env, stdout: 'ignore' })
    return { exitCode: await p.exited, durationMs: 1, stdout: '', stderr: '', violations: [] }
  },
}) })`,
  )
  await writeFile(
    path.join(root, '.vx/workspace.mjs'),
    `import elsewhere from './elsewhere.mjs'
export default { plugins: [elsewhere], run: { rules: { exclusiveOutputs: false } } }`,
  )
}

it(
  'what a step not cached made on another machine stays when the step before it runs alone',
  async () => {
    const step = (line: string, more: string): string =>
      `{ exec: { command: 'mkdir -p dist; ${line}' }, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, ${more} }`
    await setUp(`{ first: ${step('echo > dist/a', 'cache: true')},
      build: ${step('if [ -e far ]; then echo > dist/new; else echo > dist/old; fi', "dependsOn: ['first']")} }`)
    await run()
    await writeFile(path.join(app, 'far'), '')
    await buildElsewhere()
    await run()
    expect(dist()).toContain('new')
    const alone = await vx(root, ['run', 'packages/app#first'])
    expect(alone.code, alone.text).toBe(0)
    expect(dist()).toContain('new')
  },
  TIMEOUT,
)

// The first step writes only what changed, so it leaves its page as it found it.
const LAST = (line = 'cat src/* > dist/last'): string => `{
  js: { exec: { command: 'mkdir -p dist; [ -e dist/js ] || echo js > dist/js' }, inputs: { files: ['inc.mjs'] },
    outputs: { files: ['dist/**'], clean: false } },
  build: { dependsOn: ['js'], exec: { command: '${line}' }, inputs: { files: ['src/**'] },
    outputs: { files: ['dist/**'] }, cache: true } }`

it(
  'the last step is saved after an edit of its own source behind an uncached one that keeps dist',
  async () => {
    await setUp(LAST())
    await run()
    await run()
    await src('one', 'v2')
    expect(await run()).not.toContain('not saved')
    expect(await run()).toMatch(/ 1[↓✓]/)
    expect(dist()).toEqual(['js', 'last'])
  },
  TIMEOUT,
)

for (const act of [
  'an edit and a run of the first step alone',
  'an edit and a failed run of the first step',
  'one of its pages deleted',
])
  it(
    `the last step is saved again after ${act}`,
    async () => {
      const js =
        'mkdir -p dist; for f in lib/*; do p=dist/$(basename $f).js; [ $p -nt $f ] || cp $f $p; done; [ ! -e .fail ]'
      await setUp(
        LAST()
          .replace(/mkdir -p dist; [^']*/, () => js)
          .replace("'inc.mjs'", "'lib/**'"),
      )
      await mkdir(path.join(app, 'lib'), { recursive: true })
      const lib = path.join(app, 'lib/x')
      await writeFile(lib, '1')
      await run()
      await run()
      if (act.startsWith('one')) {
        await unlink(path.join(app, 'dist/x.js'))
        await run()
      } else {
        await writeFile(lib, '2')
        const fails = act.includes('failed')
        if (fails) await writeFile(path.join(app, '.fail'), '')
        const alone = await vx(root, ['run', 'packages/app#js'])
        expect(alone.code, alone.text).toBe(fails ? 1 : 0)
        await rm(path.join(app, '.fail'), { force: true })
      }
      await src('one', 'v2')
      expect(await run()).not.toContain('not saved')
      expect(await run()).toMatch(/ 1[↓✓]/)
      expect(dist()).toEqual(['last', 'x.js'])
    },
    TIMEOUT,
  )

it(
  'a page of the last step that the first one, run alone, wrote again stays in its entry',
  async () => {
    const copy = 'for f in src/*; do p=dist/$(basename $f).css; [ $p -nt $f ] || cp $f $p; done'
    const banner =
      'mkdir -p dist; [ -e dist/rec ] || echo > dist/rec; for f in dist/*.css; do [ ! -e $f ] || grep -q banner $f || echo banner >> $f; done'
    await setUp(`{
      js: { exec: { command: '${banner}' }, inputs: { files: ['inc.mjs'] }, outputs: { files: ['dist/**'], clean: false } },
      build: { dependsOn: ['js'], exec: { command: '${copy}' }, inputs: { files: ['src/**'] },
        outputs: { files: ['dist/**'], clean: false }, cache: true } }`)
    await run()
    const all = dist()
    const alone = await vx(root, ['run', 'packages/app#js'])
    expect(alone.code, alone.text).toBe(0)
    await src('two', 'v2')
    await run()
    await rm(path.join(app, 'dist'), { recursive: true })
    await run()
    expect(dist()).toEqual(all)
  },
  TIMEOUT,
)

it(
  'a page of the first step that the last one wrote again at the same size is not lost',
  async () => {
    await setUp(`{
      js: { exec: { command: 'mkdir -p dist; [ -e dist/js ] || echo dev > dist/js' }, inputs: { files: ['inc.mjs'] },
        outputs: { files: ['dist/**'], clean: false } },
      build: { dependsOn: ['js'], exec: { command: 'grep -q prd dist/js || echo prd > dist/js; cat src/* > dist/last' },
        inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'], clean: false }, cache: true } }`)
    const first = await vx(root, ['run', 'packages/app#build', '--no-cache'])
    expect(first.code, first.text).toBe(0)
    await src('one', 'v2')
    await run()
    await rm(path.join(app, 'dist'), { recursive: true })
    await run()
    expect(await readFile(path.join(app, 'dist/js'), 'utf8')).toBe('prd\n')
  },
  TIMEOUT,
)

it(
  'the last step is not saved without a page of the first one it once wrote again',
  async () => {
    await setUp(LAST('grep -q banner dist/js || echo banner >> dist/js; cat src/* > dist/last'))
    const first = await vx(root, ['run', 'packages/app#build', '--no-cache'])
    expect(first.code, first.text).toBe(0)
    await src('one', 'v2')
    expect(await run()).toContain('not saved')
  },
  TIMEOUT,
)

it(
  'the page of a removed source goes in a copied checkout',
  async () => {
    const newer = (ext: string): string =>
      `mkdir -p dist; for f in src/*; do p=dist/$(basename $f).${ext}; [ $p -nt $f ] || cp $f $p; done`
    await setUp(`{
      js: { exec: { command: '${newer('js')}' }, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'], clean: false } },
      build: { dependsOn: ['js'], exec: { command: '${newer('css')}' }, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] } } }`)
    await run()
    await run()
    await rename(path.join(app, 'dist'), path.join(app, 'was'))
    await cp(path.join(app, 'was'), path.join(app, 'dist'), {
      recursive: true,
      preserveTimestamps: true,
    })
    await rm(path.join(app, 'was'), { recursive: true })
    await run()
    await unlink(path.join(app, 'src/two'))
    await run()
    expect(dist()).not.toContain('two.css')
    expect(dist()).toContain('one.css')
  },
  TIMEOUT,
)

// Saved so, its entry held no file, and a run after `rm -rf dist` made none.
for (const where of ['here', 'on another machine'])
  it(
    `a middle step is not saved without its pages after the cache is cleaned beside a kept dist, the last run ${where}`,
    async () => {
      await setUp(`{
      js: { exec: { command: 'bun inc.mjs js dist/.rec-js' }, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'], clean: false } },
      mid: { dependsOn: ['js'], exec: { command: 'bun inc.mjs d dist/.rec-d' }, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'], clean: false }, cache: true },
      build: { dependsOn: ['mid'], exec: { command: 'bun inc.mjs css dist/.rec-css' }, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'], clean: false } } }`)
      await run()
      const all = dist()
      const clean = await vx(root, ['cache', 'clean'])
      expect(clean.code, clean.text).toBe(0)
      if (where !== 'here') await buildElsewhere()
      await run()
      await run()
      await rm(path.join(app, 'dist'), { recursive: true })
      await run()
      expect(dist()).toEqual(all)
    },
    TIMEOUT,
  )

it(
  "the last step is saved after an edit when its first build came from a colleague's cache",
  async () => {
    await setUp(LAST())
    await run()
    // A fresh clone keeps none of vx's notes.
    await rm(path.join(root, '.vx/cache/kept'), { recursive: true })
    await rm(path.join(app, 'dist'), { recursive: true })
    expect(await run()).toContain('1↓')
    await src('one', 'v2')
    expect(await run()).not.toContain('not saved')
  },
  TIMEOUT,
)

// A tool may give each output one fixed date: size and date do not tell a new version.
it('a page written again under the same fixed date is not the noted one', async () => {
  await setUp(LAST())
  const f = path.join(root, 'page')
  await writeFile(f, 'a')
  const st = { ino: 1, ctimeMs: 1.7e12 + 0.5, size: 1, mtimeMs: 1e12 }
  const was = addedAs(f, st)
  const copied = { ...st, ino: 2, ctimeMs: st.ctimeMs + 5 }
  expect(sameAdded(was, f, copied)).toBe(true)
  await writeFile(f, 'b')
  expect(sameAdded(was, f, copied)).toBe(false)
})
