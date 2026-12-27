// Several steps fill one `dist`: whose each file is, once a step left it alone, was copied,
// ran alone or on another machine.
import { readdirSync } from 'node:fs'
import { cp, mkdir, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'bun:test'
import {
  app,
  dist,
  removeEach,
  root,
  run,
  setUp,
  src,
  TIMEOUT,
} from './helpers/kept-shared-dist.js'
import { vx } from './helpers/vx.js'
import { gitIn } from './helpers/workspace.js'
import { addedAs, sameAdded } from '../src/orchestrator/added-notes.js'

removeEach()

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
    expect(await run()).not.toContain('not saved')
    await rm(path.join(app, 'dist'), { recursive: true })
    expect(await run()).toContain('1↓')
    expect(await readFile(path.join(app, 'dist/js'), 'utf8')).toContain('banner')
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

// The first step goes by its own record, so a page cleared is a page lost.
const BANNER = `{
  js: { exec: { command: 'mkdir -p dist; for f in lib/*; do n=$(basename $f); [ .rec-$n -nt $f ] || { cat $f > dist/$n; touch .rec-$n; }; done' },
    inputs: { files: ['lib/**'] }, outputs: { files: ['dist/**'], clean: false } },
  build: { dependsOn: ['js'], exec: { command: 'for f in dist/*; do t=$(head -n 1 $f); { echo $t; cat src/one; } > $f; done' },
    inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true } }`
const page = async (name: string): Promise<string> =>
  (await readFile(path.join(app, 'dist', name), 'utf8')).trim().split('\n').join(' ')

for (const edit of ['the last step', 'the first step'])
  it(
    `the pages the first step made stay after an edit of ${edit}, which writes them again`,
    async () => {
      await setUp(BANNER)
      await mkdir(path.join(app, 'lib'))
      for (const f of ['x', 'y']) await writeFile(path.join(app, 'lib', f), `${f}0\n`)
      await src('one', 'b0')
      await run()
      await run()
      const first = edit.includes('first')
      if (first) await writeFile(path.join(app, 'lib/x'), 'x1\n')
      else await src('one', 'b1')
      for (let i = 0; i < 3; i++) {
        expect(await run()).not.toContain('not saved')
        expect(dist()).toEqual(['x', 'y'])
        expect(await page('x')).toBe(first ? 'x1 b0' : 'x0 b1')
        expect(await page('y')).toBe(first ? 'y0 b0' : 'y0 b1')
      }
    },
    TIMEOUT,
  )

it(
  'a page no note tells the maker of stays, and the step that writes it again is not saved',
  async () => {
    await setUp(BANNER)
    await mkdir(path.join(app, 'lib'))
    for (const f of ['x', 'y']) await writeFile(path.join(app, 'lib', f), `${f}0\n`)
    await src('one', 'b0')
    await run()
    await rm(path.join(root, '.vx/cache/kept'), { recursive: true })
    await src('one', 'b1')
    for (let i = 0; i < 2; i++) {
      expect(await run()).toContain('nothing tells whether a task before it made that file')
      expect(await page('x')).toBe('x0 b1')
      expect(await page('y')).toBe('y0 b1')
    }
    // Written again by the first step, they are known for its own.
    for (const f of ['x', 'y']) await writeFile(path.join(app, 'lib', f), `${f}1\n`)
    await run()
    await src('one', 'b2')
    expect(await run()).not.toContain('not saved')
    expect(await page('x')).toBe('x1 b2')
    expect(await page('y')).toBe('y1 b2')
  },
  TIMEOUT,
)

it(
  'a step that keeps a shared dist is saved once its cache is turned on',
  async () => {
    const tasks = (more: string): string => `{
      build: { exec: { command: 'mkdir -p dist; cat src/* > dist/one' }, inputs: { files: ['src/**'] },
        outputs: { files: ['dist/**'], clean: false }${more} },
      last: { dependsOn: ['build'], exec: { command: 'echo > dist/last' }, inputs: { files: ['inc.mjs'] },
        outputs: { files: ['dist/**'], clean: false } } }`
    await setUp(tasks(''))
    const last = async (): Promise<string> => {
      const r = await vx(root, ['run', 'packages/app#last'])
      expect(r.code, r.text).toBe(0)
      return r.text
    }
    await last()
    const config = path.join(app, 'vx.config.mjs')
    const was = await readFile(config, 'utf8')
    await writeFile(
      config,
      was.replace(tasks(''), () => tasks(', cache: true')),
    )
    expect((await vx(root, ['lock'])).code).toBe(0)
    expect(await last()).toContain('1↑')
    await src('one', 'v2')
    expect(await last()).toContain('1↑')
    await rm(path.join(app, 'dist'), { recursive: true })
    const only = await vx(root, ['run', 'packages/app#build'])
    expect(only.text).toContain('1↓')
    expect(dist()).toEqual(['one'])
  },
  TIMEOUT,
)

for (const how of ['ran cached for a while', 'took it over from the last one'])
  it(
    `a page of the first step stays once that step ${how}`,
    async () => {
      const own = how.startsWith('took') ? '[ -e lib/z ] || echo z > dist/z; ' : ''
      const tasks = (more: string): string =>
        BANNER.replace(
          "['dist/**'], clean: false } },",
          `['dist/**', '.rec-*'], clean: false }${more} },`,
        ).replace('for f in dist/*', () => `${own}for f in dist/*`)
      await setUp(tasks(''))
      await mkdir(path.join(app, 'lib'))
      await writeFile(path.join(app, 'lib/x'), 'x0\n')
      await run()
      await run()
      const config = path.join(app, 'vx.config.mjs')
      const was = await readFile(config, 'utf8')
      const turn = async (more: string): Promise<void> => {
        await writeFile(
          config,
          was.replace(tasks(''), () => tasks(more)),
        )
        expect((await vx(root, ['lock'])).code).toBe(0)
      }
      if (own === '') await turn(', cache: true')
      await writeFile(path.join(app, 'lib/z'), 'z1\n')
      await src('two', '1')
      const r = await vx(root, ['run', 'packages/app#build', '--no-cache'])
      expect(r.code, r.text).toBe(0)
      if (own === '') await turn('')
      await run()
      await src('one', 'b1')
      expect(await run()).not.toContain('not saved')
      expect(dist()).toEqual(['x', 'z'])
      expect(await page('z')).toBe('z1 b1')
    },
    TIMEOUT,
  )

it(
  'a step is saved again after builds on a branch whose config has no such step',
  async () => {
    const js = `js: { exec: { command: 'mkdir -p dist; for f in lib/*; do cmp -s $f dist/$(basename $f) || cp $f dist/; done; cat lib/* > dist/.rec' },
      inputs: { files: ['lib/**'] }, outputs: { files: ['dist/**'], clean: false } }`
    const both = `{ ${js}, build: { dependsOn: ['js'], exec: { command: 'cat src/one > dist/own' },
      inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true } }`
    await setUp(both)
    await mkdir(path.join(app, 'lib'))
    await writeFile(path.join(app, 'lib/x'), 'x0\n')
    await run()
    await run()
    const config = path.join(app, 'vx.config.mjs')
    const was = await readFile(config, 'utf8')
    await writeFile(
      config,
      was.replace(both, () => `{ ${js} }`),
    )
    expect((await vx(root, ['lock'])).code).toBe(0)
    for (const text of ['x1\n', 'x2\n']) {
      await writeFile(path.join(app, 'lib/x'), text)
      const r = await vx(root, ['run', 'packages/app#js'])
      expect(r.code, r.text).toBe(0)
    }
    await writeFile(config, was)
    expect((await vx(root, ['lock'])).code).toBe(0)
    expect(await run()).not.toContain('not saved')
    expect(dist()).toEqual(['.rec', 'own', 'x'])
    expect(await page('x')).toBe('x2')
  },
  TIMEOUT,
)

for (const cached of [true, false])
  it(
    `a compiler built on a branch without the ${cached ? 'cached' : 'uncached'} step behind it does not save that step's pages`,
    async () => {
      const js = `js: { exec: { command: 'mkdir -p dist; for f in lib/*; do cmp -s $f dist/$(basename $f) || cp $f dist/; done' },
        inputs: { files: ['lib/**'] }, outputs: { files: ['dist/**'], clean: false }, cache: true }`
      const both = `{ ${js}, build: { dependsOn: ['js'], exec: { command: 'for f in dist/?; do [ $f.gz -nt $f -a $f.gz -nt src/one ] || cat $f src/one > $f.gz; done' },
        inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }${cached ? ', cache: true' : ''} } }`
      await setUp(both)
      await mkdir(path.join(app, 'lib'))
      const lib = (text: string) => writeFile(path.join(app, 'lib/x'), text)
      await lib('x0\n')
      await src('one', 'b0')
      await run()
      const config = path.join(app, 'vx.config.mjs')
      const was = await readFile(config, 'utf8')
      await writeFile(
        config,
        was.replace(both, () => `{ ${js} }`),
      )
      expect((await vx(root, ['lock'])).code).toBe(0)
      await lib('x1\n')
      expect((await vx(root, ['run', 'packages/app#js'])).code).toBe(0)
      // What the entry of that build holds is what a clean checkout gets.
      await rm(path.join(app, 'dist'), { recursive: true })
      expect((await vx(root, ['run', 'packages/app#js'])).code).toBe(0)
      expect(dist()).toEqual(['x'])
      await writeFile(config, was)
      expect((await vx(root, ['lock'])).code).toBe(0)
      await src('one', 'b1')
      for (let i = 0; i < 2; i++) {
        await run()
        expect(dist()).toEqual(['x', 'x.gz'])
        expect(await page('x.gz')).toBe('x1 b1')
      }
    },
    TIMEOUT,
  )

const COMPILE =
  'mkdir -p dist; for f in lib/*; do cmp -s $f dist/$(basename $f) || cp $f dist/; done'
const GZIP = 'for f in dist/?; do [ $f.gz -nt $f ] || cat $f src/one > $f.gz; done'
const compiler = (command: string): string => `js: { exec: { command: '${command}' },
  inputs: { files: ['lib/**', 'src/**'] }, outputs: { files: ['dist/**'], clean: false }, cache: true }`

/** Builds with a second step, then has a config without it. */
async function stepAway(step: string, js: string, hit = false): Promise<() => Promise<void>> {
  const both = `{ ${compiler(COMPILE)}, build: { dependsOn: ['js'], ${step} } }`
  await setUp(both)
  await mkdir(path.join(app, 'lib'))
  await writeFile(path.join(app, 'lib/x'), 'x0\n')
  await src('one', 'b0')
  await run()
  // Laid by a hit, its pages are known by its entry alone.
  if (hit) await rm(path.join(app, 'dist'), { recursive: true })
  await run()
  const config = path.join(app, 'vx.config.mjs')
  const was = await readFile(config, 'utf8')
  const lock = async (text: string): Promise<void> => {
    await writeFile(config, text)
    expect((await vx(root, ['lock'])).code).toBe(0)
  }
  await lock(was.replace(both, () => `{ ${js} }`))
  return () => lock(was)
}
const alone = async (): Promise<string> => {
  const r = await vx(root, ['run', 'packages/app#js'])
  expect(r.code, r.text).toBe(0)
  return r.text
}

it(
  'a compiler that took the step behind it over makes its pages and is saved with them',
  async () => {
    await stepAway(
      `exec: { command: '${GZIP}' }, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true`,
      compiler(`${COMPILE}; ${GZIP}`),
    )
    expect(await alone()).not.toContain('not saved')
    expect(dist()).toEqual(['x', 'x.gz'])
    await rm(path.join(app, 'dist'), { recursive: true })
    await alone()
    expect(dist()).toEqual(['x', 'x.gz'])
  },
  TIMEOUT,
)

it(
  'a step whose pages a branch without it took away makes them again',
  async () => {
    const back = await stepAway(
      `exec: { command: '[ -e .rec-d ] || for f in dist/?; do cp $f $f.d; done; touch .rec-d' },
       inputs: { files: ['src/**'] }, outputs: { files: ['dist/**', '.rec-d'], clean: false }`,
      compiler(COMPILE),
    )
    await writeFile(path.join(app, 'lib/x'), 'x1\n')
    await alone()
    await rm(path.join(app, 'dist/x'))
    await alone()
    await back()
    await run()
    expect(dist()).toEqual(['x', 'x.d'])
  },
  TIMEOUT,
)

it(
  'in a moved checkout too, a page of a step that is away is not the compiler’s',
  async () => {
    await stepAway(
      `exec: { command: '${GZIP}' }, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true`,
      compiler(COMPILE),
      true,
    )
    const moved = `${root}-moved`
    await rename(root, moved)
    try {
      const there = path.join(moved, 'packages/app')
      await writeFile(path.join(there, 'lib/x'), 'x1\n')
      for (let i = 0; i < 2; i++) {
        const r = await vx(moved, ['run', 'packages/app#js'])
        expect(r.code, r.text).toBe(0)
        if (i === 0) await rm(path.join(there, 'dist'), { recursive: true })
      }
    } finally {
      await rename(moved, root)
    }
    expect(dist()).toEqual(['x'])
  },
  TIMEOUT,
)

it(
  'a step between keeps the page of the compiler that a step now away wrote into, and no empty folder',
  async () => {
    const js = `js: { exec: { command: 'mkdir -p dist; for f in lib/*; do [ dist/$(basename $f) -nt $f ] || cp $f dist/; done' },
      inputs: { files: ['lib/**'] }, outputs: { files: ['dist/**'], clean: false }, cache: true }`
    const types = `build: { dependsOn: ['js'], exec: { command: 'cat src/one > dist/own' },
      inputs: { files: ['src/one'] }, outputs: { files: ['dist/**'], clean: false }, cache: true }`
    const banner = `banner: { dependsOn: ['build'], exec: { command: 'cat src/two >> dist/x; mkdir -p dist/gz; cat dist/x > dist/gz/x' },
      inputs: { files: ['src/two'] }, outputs: { files: ['dist/**'] }, cache: true }`
    const all = `{ ${js}, ${types}, ${banner} }`
    await setUp(all)
    await mkdir(path.join(app, 'lib'))
    await writeFile(path.join(app, 'lib/x'), 'x0\n')
    await src('one', 'b0')
    await src('two', 'c0')
    const r = await vx(root, ['run', 'packages/app#banner'])
    expect(r.code, r.text).toBe(0)
    const config = path.join(app, 'vx.config.mjs')
    const was = await readFile(config, 'utf8')
    await writeFile(
      config,
      was.replace(all, () => `{ ${js}, ${types} }`),
    )
    expect((await vx(root, ['lock'])).code).toBe(0)
    await src('one', 'b1')
    const again = await vx(root, ['run', 'packages/app#build', '--force'])
    expect(again.code, again.text).toBe(0)
    expect(dist()).toEqual(['own', 'x'])
  },
  TIMEOUT,
)

it(
  'one step made two: a page either may make is in no entry, and is the second’s after a clean build',
  async () => {
    const step = (name: string, more: string, command: string): string =>
      `${name}: { ${more} exec: { command: '${command}' }, inputs: { files: ['lib/**', 'src/**'] },`
    const one = `{ ${step('build', '', `${COMPILE}; ${GZIP}`)} outputs: { files: ['dist/**'], clean: false }, cache: true } }`
    const two = `{ ${step('js', '', COMPILE)} outputs: { files: ['dist/**'], clean: false }, cache: true },
      ${step('build', "dependsOn: ['js'],", GZIP)} outputs: { files: ['dist/**'] } } }`
    await setUp(one.replace('build:', 'js:'))
    await mkdir(path.join(app, 'lib'))
    const lib = (text: string) => writeFile(path.join(app, 'lib/x'), text)
    await lib('x0\n')
    await src('one', 'b0')
    await alone()
    // One git holds is no task's to tell, and stays when the pages are deleted.
    await writeFile(path.join(app, 'dist/.gitkeep'), '')
    gitIn(root)('add', '-f', 'packages/app/dist/.gitkeep')
    gitIn(root)('commit', '-q', '-m', 'keep')
    const config = path.join(app, 'vx.config.mjs')
    const was = await readFile(config, 'utf8')
    await writeFile(
      config,
      was.replace(one.replace('build:', 'js:'), () => two),
    )
    expect((await vx(root, ['lock'])).code).toBe(0)
    for (const text of ['x0', 'x1', 'x2']) {
      await lib(`${text}\n`)
      for (let i = 0; i < 2; i++) {
        expect(await run()).toContain('no note tells which task makes it now')
        expect(await page('x.gz')).toBe(`${text} b0`)
      }
    }
    for (const f of ['x', 'x.gz']) await rm(path.join(app, 'dist', f))
    for (const text of ['x2', 'x3', 'x4']) {
      await lib(`${text}\n`)
      for (let i = 0; i < 2; i++) {
        expect(await run()).not.toContain('not saved')
        expect(await page('x.gz')).toBe(`${text} b0`)
      }
    }
  },
  TIMEOUT,
)

for (const how of [
  'an uncached compiler',
  'a cached one whose command holds a secret',
  'one that ran another command between',
])
  it(
    `a step added behind ${how}`,
    async () => {
      const cached = how.includes('secret')
      const js = `js: { exec: { command: '${COMPILE}; : t0ken-value', env: { define: { T: 't0ken-value' }, secret: ['T'] } },
        inputs: { files: ['lib/**'] }, outputs: { files: ['dist/**'], clean: false }${cached ? ', cache: true' : ''} }`
      await setUp(`{ ${js} }`)
      await mkdir(path.join(app, 'lib'))
      await writeFile(path.join(app, 'lib/x'), 'x0\n')
      await writeFile(path.join(app, 'lib/y'), 'y0\n')
      await src('one', 'b0')
      const config = path.join(app, 'vx.config.mjs')
      const was = await readFile(config, 'utf8')
      const lock = async (text: string): Promise<void> => {
        await writeFile(config, text)
        expect((await vx(root, ['lock'])).code).toBe(0)
      }
      await alone()
      if (how.includes('between')) {
        await lock(was.replace(COMPILE, () => `${COMPILE}; ${GZIP}`))
        await alone()
        await lock(was)
      }
      await alone()
      await lock(
        was.replace(
          `{ ${js} }`,
          () => `{ ${js}, build: { dependsOn: ['js'], exec: { command: 'cat src/one > dist/own' },
        inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true } }`,
        ),
      )
      const said = await run()
      if (how.includes('between')) {
        expect(said).toContain('nothing tells which task made')
        return
      }
      expect(said).not.toContain('not saved')
      await writeFile(path.join(app, 'lib/x'), 'x1\n')
      await src('one', 'b1')
      expect(await run()).not.toContain('not saved')
      expect(dist()).toEqual(['own', 'x', 'y'])
      // No note holds the secret.
      const kept = path.join(root, '.vx/cache/kept')
      for (const f of readdirSync(kept))
        expect(await readFile(path.join(kept, f), 'utf8')).not.toContain('t0ken-value')
    },
    TIMEOUT,
  )
