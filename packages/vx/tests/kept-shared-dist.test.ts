// `outputs.clean: false` keeps a tool's last outputs for it to build on. Where
// they are not what its record says (stopped half way, taken by another task's
// restore, a later task's), the next build starts clean, or its save would hold
// a mix for every machine.
import { Database } from 'bun:sqlite'
import { existsSync } from 'node:fs'
import { mkdir, rm, stat, unlink, utimes, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'bun:test'
import {
  app,
  dist,
  fresh,
  holds,
  removeEach,
  root,
  run,
  setUp,
  src,
  task,
  TIMEOUT,
} from './helpers/kept-shared-dist.js'
import { vx } from './helpers/vx.js'

removeEach()

const BUILD = `{ build: ${task('js', "inputs: { files: ['src/**', 'inc.mjs'] },")} }`
for (const how of ['SIGABRT', 'SIGKILL', 'SIGTERM'])
  it(
    `a build its tool left half way on ${how} is no base for another version`,
    async () => {
      await setUp(BUILD)
      await run()
      for (const f of ['one', 'two']) await src(f, 'v2')
      await writeFile(path.join(app, 'die'), how)
      await run(1)
      await src('one', 'v1')
      await src('two', 'v1 edited')
      await run()
      expect([holds('one.js'), holds('two.js')]).toEqual(['v1', 'v1 edited'])
      await fresh()
      expect([holds('one.js'), holds('two.js')]).toEqual(['v1', 'v1 edited'])
    },
    TIMEOUT,
  )

it(
  'a build that fails by itself, or is stopped and goes on, keeps what it has',
  async () => {
    await setUp(BUILD)
    await run()
    await writeFile(path.join(app, 'dist/mark'), '')
    await src('one', 'v2')
    for (const how of ['exit', 'SIGTERM']) {
      await writeFile(path.join(app, 'die'), how)
      await run(1)
      await run()
      expect(existsSync(path.join(app, 'dist/mark')), how).toBe(true)
      await src('one', 'v3')
    }
  },
  TIMEOUT,
)

const TWO = `{ gen: ${task('js', "inputs: { files: ['src/**', 'inc.mjs'] },")},
  build: ${task('d', "dependsOn: ['gen'], inputs: { files: ['src/**', 'types/**', 'inc.mjs'] },")} }`

for (const cache of ['true', 'false'])
  it(
    `a kept folder others add to is kept past a failed build of its own, cache: ${cache}`,
    async () => {
      await setUp(cache === 'true' ? TWO : TWO.replace('cache: true', 'cache: false'))
      await run()
      const inode = async () => (await stat(path.join(app, 'dist/two.js'))).ino
      const two = await inode()
      await src('one', 'v2')
      await writeFile(path.join(app, 'die'), 'exit')
      await run(1)
      for (const v of ['v2', 'v3']) {
        await src('one', v)
        await run()
        expect([holds('one.js'), await inode()], v).toEqual([v, two])
      }
    },
    TIMEOUT,
  )

it(
  'a task that adds to a kept folder writes all its files once a restore took them',
  async () => {
    await setUp(TWO)
    await mkdir(path.join(app, 'types'))
    await writeFile(path.join(app, 'types/x'), '')
    await run()
    await src('one', 'v2')
    await run()
    await src('one', 'v1')
    // Only the second task's: the first one's entry is put back.
    await writeFile(path.join(app, 'types/x'), 't')
    await run()
    const all = ['one.d', 'one.js', 'two.d', 'two.js']
    expect(dist()).toEqual(all)
    await fresh()
    expect(dist()).toEqual(all)
  },
  TIMEOUT,
)

it(
  "a later task's file of a deleted source stays gone from a kept folder",
  async () => {
    await setUp(TWO)
    await run()
    await unlink(path.join(app, 'src/two'))
    for (let i = 0; i < 2; i++) {
      await run()
      expect(dist()).toEqual(['one.d', 'one.js'])
    }
    await fresh()
    expect(dist()).toEqual(['one.d', 'one.js'])
  },
  TIMEOUT,
)

it(
  "an uncached later task's file of a deleted source stays gone from a kept folder",
  async () => {
    await setUp(`{ gen: ${task('js', "inputs: { files: ['src/**', 'inc.mjs'] },")},
      build: { dependsOn: ['gen'],
        exec: { command: 'echo x >> dist/index; while read p; do echo page > dist/$p.html; done < pages' },
        inputs: { files: ['pages'] }, outputs: { files: ['dist/**'] }, cache: false } }`)
    await writeFile(path.join(app, 'pages'), 'b0\n')
    await run()
    const two = (await stat(path.join(app, 'dist/two.js'))).ino
    await src('one', 'v2')
    await run()
    expect(holds('index')).toBe('x')
    // What it kept is kept still.
    expect((await stat(path.join(app, 'dist/two.js'))).ino).toBe(two)
    await writeFile(path.join(app, 'pages'), 'b1\n')
    const all = ['b1.html', 'index', 'one.js', 'two.js']
    await run()
    expect(dist()).toEqual(all)
    await fresh()
    expect([dist(), holds('index')]).toEqual([all, 'x'])
  },
  TIMEOUT,
)

it(
  'an uncached later task that writes over the files takes none from a kept folder',
  async () => {
    // Its record is in no outputs: cleared, the folder kept only what one edit made.
    await setUp(`{ gen: ${task('js', "inputs: { files: ['src/**', 'inc.mjs'] },").replace(", '.rec-js'", '')},
      build: { dependsOn: ['gen'],
        exec: { command: 'for f in dist/*.js; do grep -q top $f || echo top >> $f; done' },
        inputs: { files: [] }, outputs: { files: ['dist/**'] }, cache: false } }`)
    await run()
    const two = (await stat(path.join(app, 'dist/two.js'))).ino
    await src('one', 'v2')
    await run()
    expect([dist(), holds('one.js'), holds('two.js')]).toEqual([
      ['one.js', 'two.js'],
      'v2\ntop',
      'v1\ntop',
    ])
    expect((await stat(path.join(app, 'dist/two.js'))).ino).toBe(two)
  },
  TIMEOUT,
)

it(
  'an uncached later task that keeps its files writes them all once they were taken',
  async () => {
    await setUp(TWO.replace(/cache: true }\s*}$/, 'cache: false } }'))
    await run()
    await src('one', 'v2')
    for (let i = 0; i < 2; i++) {
      await run()
      expect(dist()).toEqual(['one.d', 'one.js', 'two.d', 'two.js'])
    }
    await unlink(path.join(app, 'src/two'))
    await run()
    await fresh()
    expect(dist()).toEqual(['one.d', 'one.js'])
  },
  TIMEOUT,
)

it(
  'a kept build put back after a library was edited reads as older than the edit',
  async () => {
    // A tool that goes by file times, over a source a task below keys.
    await setUp(`{
      lib: { inputs: { files: ['src/**'] } },
      gen: { exec: { command: 'touch .hung; sleep 0.8; mkdir -p gen; echo g > gen/x' },
        inputs: { files: [] }, outputs: { files: ['gen/**'] } },
      build: { dependsOn: ['gen', 'lib'],
        exec: { command: '[ dist/o -nt src/one ] || { mkdir -p dist; cp src/one dist/o; }' },
        inputs: { files: ['gen/**'], tasks: ['lib'] }, outputs: { files: ['dist/**'], clean: false }, cache: true } }`)
    await run()
    await rm(path.join(app, 'dist'), { recursive: true })
    await rm(path.join(app, '.hung'))
    const second = run()
    while (!existsSync(path.join(app, '.hung'))) await Bun.sleep(5)
    await Bun.sleep(50)
    await src('one', 'v3')
    await second
    await run()
    expect(holds('o')).toBe('v3')
  },
  TIMEOUT,
)

// A power cut keeps a new file's size and date and can lose its bytes: a tool
// that goes by dates took the empty files for built, and they were saved.
it.skipIf(process.platform !== 'linux')(
  'the first build after a power cut starts clean, later ones go on',
  async () => {
    await setUp(BUILD)
    await run()
    const one = path.join(app, 'dist/one.js')
    const { mtime } = await stat(one)
    await writeFile(one, '\0\0\0')
    await utimes(one, mtime, mtime)
    const db = new Database(path.join(root, '.vx/cache/cache.db'))
    db.exec("UPDATE schema_meta SET value = 'another' WHERE key = 'boot'")
    db.close()
    await src('two', 'v2')
    await run()
    expect([holds('one.js'), holds('two.js')]).toEqual(['v1', 'v2'])
    await writeFile(path.join(app, 'dist/mark'), '')
    await src('two', 'v3')
    await run()
    expect(existsSync(path.join(app, 'dist/mark'))).toBe(true)
  },
  TIMEOUT,
)

// A banner, a minifier: the last task writes the kept task's files again.
const BANNER = `for f in dist/*.js; do grep -q banner $f || echo banner >> $f; done; echo z > dist/z`
const PLAIN = (more: string, command: string, cache = true): string =>
  `{ ${more} exec: { command: ${JSON.stringify(command)} }, inputs: { files: ['inc.mjs'] },
     outputs: { files: ['dist/**'] }, cache: ${cache} }`

it(
  'a file the kept task had no need to write again is not a later task’s leftover',
  async () => {
    await setUp(`{
      js: ${task('js', "inputs: { files: ['src/**'] },")},
      copy: ${PLAIN("dependsOn: ['js'],", 'mkdir -p dist; echo c > dist/c')},
      build: ${PLAIN("dependsOn: ['copy'],", BANNER)},
    }`)
    await run()
    await src('one', 'v2')
    await run()
    expect(dist()).toEqual(['c', 'one.js', 'two.js', 'z'])
  },
  TIMEOUT,
)

it(
  'a file an uncached later task wrote again is still in the kept task’s entry',
  async () => {
    await setUp(`{
      copy: ${PLAIN('', 'mkdir -p dist; echo c > dist/c')},
      js: ${task('js', "dependsOn: ['copy'], inputs: { files: ['src/**'] },")},
      build: ${PLAIN("dependsOn: ['js'],", BANNER, false)},
    }`)
    await run()
    await src('one', 'v2')
    await run()
    expect(dist()).toEqual(['c', 'one.js', 'two.js', 'z'])
    await fresh()
    expect(dist()).toEqual(['c', 'one.js', 'two.js', 'z'])
  },
  TIMEOUT,
)

for (const [how, first] of [
  ['with the hit', '1'],
  ['with the build', '2'],
] as const)
  it(
    `a page whose source is gone leaves ${how}, though a kept later task wrote it again`,
    async () => {
      await setUp(`{
      copy: { cache: true, inputs: { files: ['first'] }, exec: { command: 'mkdir -p dist; echo c > dist/c' },
        outputs: { files: ['dist/**'], clean: false } },
      pages: { dependsOn: ['copy'], cache: true, inputs: { files: ['src/**'] },
        exec: { command: 'for f in src/*; do cp $f dist/$(basename $f).js; done' }, outputs: { files: ['dist/**'] } },
      build: { dependsOn: ['pages'], cache: true, inputs: { files: ['last'] },
        exec: { command: ${JSON.stringify(BANNER)} }, outputs: { files: ['dist/**'], clean: false } },
    }`)
      const last = (text: string) => writeFile(path.join(app, 'last'), text)
      await writeFile(path.join(app, 'first'), '1')
      await last('1')
      await run()
      await src('new', 'v1')
      await run()
      await unlink(path.join(app, 'src/new'))
      await writeFile(path.join(app, 'first'), first)
      await last('2')
      await run()
      expect(dist()).toEqual(['c', 'one.js', 'two.js', 'z'])
      await fresh()
      expect(dist()).toEqual(['c', 'one.js', 'two.js', 'z'])
    },
    TIMEOUT,
  )

it(
  'a later task that starts clean leaves the files a kept task found right',
  async () => {
    const last = `n=$(cat last); r=$(cat dist/.z 2>/dev/null); ${BANNER}; [ "$r" = "$n" ] || echo $n > dist/.z`
    await setUp(`{
      copy: ${PLAIN('', 'mkdir -p dist; echo c > dist/c')},
      js: ${task('js', "dependsOn: ['copy'], inputs: { files: ['src/**'] },")},
      build: { dependsOn: ['js'], cache: true, inputs: { files: ['last'] },
        exec: { command: ${JSON.stringify(last)} }, outputs: { files: ['dist/**'], clean: false } },
    }`)
    for (const text of ['1', '2']) {
      await writeFile(path.join(app, 'last'), text)
      await run()
    }
    await unlink(path.join(app, 'src/two'))
    await writeFile(path.join(app, 'last'), '3')
    expect(await run()).not.toContain('not saved')
    expect(dist()).toEqual(['.z', 'c', 'one.js', 'z'])
  },
  TIMEOUT,
)

// Such a run writes the page again and saves nothing, or not for the tasks left
// out: no entry held it as it lay, and the folder went, though the compiler's
// undeclared record still called its files built.
for (const flag of ['--no-cache', '--exclude-dependencies'])
  it(
    `a page a later task wrote in a ${flag} run takes no file of the kept task along`,
    async () => {
      await setUp(`{
        js: { cache: true, inputs: { files: ['src/**'] }, exec: { command: 'bun inc.mjs js .rec-js' },
          outputs: { files: ['dist/**'], clean: false } },
        build: { dependsOn: ['js'], cache: true, exec: { command: 'mkdir -p dist; echo p > dist/p.html' },
          inputs: { files: [] }, outputs: { files: ['dist/*.html'] } },
      }`)
      await run()
      await src('one', 'v2')
      const r = await vx(root, ['run', 'packages/app#build', flag])
      expect(r.code, r.text).toBe(0)
      await src('one', 'v3')
      await run()
      expect(dist()).toEqual(['one.js', 'p.html', 'two.js'])
      expect(holds('one.js')).toBe('v3')
      await rm(path.join(app, 'dist'), { recursive: true })
      await run()
      expect(dist()).toEqual(['one.js', 'p.html', 'two.js'])
    },
    TIMEOUT,
  )

it(
  'an old page of an uncached later task is in no entry made after vx cache clean',
  async () => {
    await setUp(`{ gen: ${task('js', "inputs: { files: ['src/**', 'inc.mjs'] },")},
      build: { dependsOn: ['gen'], exec: { command: 'echo page > dist/$(cat page).html' },
        inputs: { files: ['page'] }, outputs: { files: ['dist/*.html'] }, cache: false } }`)
    await writeFile(path.join(app, 'page'), 'old')
    await run()
    await vx(root, ['cache', 'clean'])
    await writeFile(path.join(app, 'page'), 'new')
    await src('one', 'v2')
    await run()
    await fresh()
    expect(dist()).toEqual(['new.html', 'one.js', 'two.js'])
  },
  TIMEOUT,
)

it.each([
  ['vx cache clean', ''],
  ['a first run with --no-cache', '--no-cache'],
  ['a build outside vx', 'by hand'],
])(
  'an edit after %s leaves the other pages of a kept dist two tasks fill, and in the cache',
  async (_, how) => {
    await setUp(`{ gen: ${task('js', "inputs: { files: ['src/**', 'inc.mjs'] },").replace(", '.rec-js'", '')},
      build: { dependsOn: ['gen'], exec: { command: 'cp page dist/index.html' },
        inputs: { files: ['page'] }, outputs: { files: ['dist/*.html'] }, cache: true } }`)
    await writeFile(path.join(app, 'page'), 'page')
    if (how === 'by hand') {
      const r = Bun.spawnSync([process.execPath, 'inc.mjs', 'js', '.rec-js'], { cwd: app })
      expect(r.exitCode).toBe(0)
    } else {
      const r = await vx(root, ['run', 'packages/app#build', ...(how === '' ? [] : [how])])
      expect(r.code, r.text).toBe(0)
      if (how === '') await vx(root, ['cache', 'clean'])
    }
    for (const v of ['v2', 'v3']) {
      await src('one', v)
      await run()
      expect(dist()).toEqual(['index.html', 'one.js', 'two.js'])
      expect(holds('one.js')).toBe(v)
    }
    await fresh()
    expect(dist()).toEqual(['index.html', 'one.js', 'two.js'])
  },
  TIMEOUT,
)

it(
  'an edit after a hit in a new checkout is saved, though an uncached later task added a page',
  async () => {
    await setUp(`{ gen: ${task('js', "inputs: { files: ['src/**', 'inc.mjs'] },")},
      build: { dependsOn: ['gen'], exec: { command: 'echo page > dist/index.html' },
        inputs: { files: ['page'] }, outputs: { files: ['dist/*.html'] }, cache: false } }`)
    await run()
    await rm(path.join(root, '.vx/cache/kept'), { recursive: true, force: true })
    await rm(path.join(app, 'dist'), { recursive: true })
    await rm(path.join(app, '.rec-js'))
    await run()
    await src('one', 'v2')
    expect(await run()).not.toContain('not saved')
    expect(dist()).toEqual(['index.html', 'one.js', 'two.js'])
  },
  TIMEOUT,
)

it(
  'files a later task wrote again are in the next build once their own entry is gone',
  async () => {
    await setUp(`{ gen: ${task('js', "inputs: { files: ['src/**', 'inc.mjs'] },")},
      build: { dependsOn: ['gen'], exec: { command: 'for f in dist/*.js; do echo signed >> $f; done' },
        inputs: { files: [] }, outputs: { files: ['dist/**'] }, cache: true } }`)
    await run()
    const db = new Database(path.join(root, '.vx/cache/cache.db'))
    expect(db.run("DELETE FROM entries WHERE task LIKE '%gen'").changes).toBe(1)
    db.close()
    await src('one', 'v2')
    await run()
    await rm(path.join(app, 'dist'), { recursive: true })
    await rm(path.join(app, '.rec-js'))
    const r = await vx(root, ['run', 'packages/app#gen'])
    expect(r.code, r.text).toBe(0)
    expect(dist()).toEqual(['one.js', 'two.js'])
  },
  TIMEOUT,
)

it(
  'an edit after one --no-cache run leaves the pages a last task wrote again beside an uncached one',
  async () => {
    await setUp(`{ gen: ${task('js', "inputs: { files: ['src/**', 'inc.mjs'] },").replace(", '.rec-js'", '')},
      page: { dependsOn: ['gen'], exec: { command: 'echo page > dist/index.html' },
        inputs: { files: [] }, outputs: { files: ['dist/*.html'] } },
      build: { dependsOn: ['page'], exec: { command: 'for f in dist/*.js; do grep -q signed $f || echo signed >> $f; done' },
        inputs: { files: [] }, outputs: { files: ['dist/**'] }, cache: true } }`)
    await run()
    await src('new', 'v1')
    const r = await vx(root, ['run', 'packages/app#build', '--no-cache'])
    expect(r.code, r.text).toBe(0)
    await src('one', 'v2')
    await run()
    const all = ['index.html', 'new.js', 'one.js', 'two.js']
    expect(dist()).toEqual(all)
    await fresh()
    expect(dist()).toEqual(all)
    for (const f of all.slice(1)) expect(holds(f).match(/signed/g)).toEqual(['signed'])
  },
  TIMEOUT,
)

it.each([true, false])(
  'pages built outside vx stay once a later task wrote them again (cached: %p)',
  async (cache) => {
    await setUp(`{ gen: ${task('js', "inputs: { files: ['src/**', 'inc.mjs'] },")},
      build: { dependsOn: ['gen'], exec: { command: 'for f in dist/*.js; do grep -q signed $f || echo signed >> $f; done' },
        inputs: { files: [] }, outputs: { files: ['dist/**'] }, cache: ${cache} } }`)
    const r = Bun.spawnSync([process.execPath, 'inc.mjs', 'js', '.rec-js'], { cwd: app })
    expect(r.exitCode).toBe(0)
    for (const v of ['v2', 'v3', 'v4']) {
      await src('one', v)
      await run()
      expect(dist()).toEqual(['one.js', 'two.js'])
    }
    await fresh()
    expect(dist()).toEqual(['one.js', 'two.js'])
  },
  TIMEOUT,
)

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
