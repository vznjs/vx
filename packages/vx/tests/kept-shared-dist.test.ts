// `outputs.clean: false` keeps a tool's last outputs for it to build on. Where
// they are not what its record says (stopped half way, taken by another task's
// restore, a later task's), the next build starts clean, or its save would hold
// a mix for every machine.
import { Database } from 'bun:sqlite'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { mkdir, rm, stat, unlink, utimes, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, expect, it } from 'bun:test'
import { vx } from './helpers/vx.js'
import { addProject, gitIn, makeWorkspace } from './helpers/workspace.js'

const TIMEOUT = 60_000
let root = ''
let app = ''
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

// As `tsc --incremental`: a record of what each output was built from, written
// last; an output is written only where its source is not the record's.
const INC = `import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
const [ext, rec, from = 'src'] = process.argv.slice(2)
const had = existsSync(rec) ? JSON.parse(readFileSync(rec, 'utf8')) : {}
const now = {}
const extra = existsSync('types') ? readFileSync('types/x', 'utf8') : ''
mkdirSync('dist', { recursive: true })
for (const f of readdirSync(from)) {
  now[f] = readFileSync(from + '/' + f, 'utf8') + (ext === 'd' && f === 'one' ? extra : '')
  if (had[f] !== now[f]) writeFileSync('dist/' + f + '.' + ext, now[f])
  if (existsSync('die')) {
    const how = readFileSync('die', 'utf8').trim()
    rmSync('die')
    if (how === 'exit') process.exit(1)
    process.kill(process.pid, how)
    await Bun.sleep(1000)
  }
}
for (const f of Object.keys(had)) if (now[f] === undefined) rmSync('dist/' + f + '.' + ext, { force: true })
writeFileSync(rec, JSON.stringify(now))
`
const task = (ext: string, more: string, exec = ''): string =>
  `{ ${more} exec: { command: 'bun inc.mjs ${ext} .rec-${ext}' ${exec} },
     outputs: { files: ['dist/**', '.rec-${ext}'], clean: false }, cache: true }`

async function setUp(tasks: string): Promise<void> {
  root = await makeWorkspace({ prefix: 'vx-kept-shared-', workspaceFile: false })
  await writeFile(
    path.join(root, '.vx/workspace.mjs'),
    `export default { plugins: [], run: { rules: { exclusiveOutputs: false } } }`,
  )
  await writeFile(
    path.join(root, '.gitignore'),
    '.vx/cache/\n.vx/tmp/\ndist\n.rec-*\ndie\n.hung\ngen\n',
  )
  app = await addProject(root, 'app', {
    config: `export default { tasks: ${tasks} }`,
    files: { 'src/one': 'v1\n', 'src/two': 'v1\n', 'inc.mjs': INC },
  })
  gitIn(root)('add', '-A')
  gitIn(root)('commit', '-q', '-m', 'fixture')
}
const src = (f: string, text: string) => writeFile(path.join(app, 'src', f), `${text}\n`)
const run = async (code = 0): Promise<string> => {
  const r = await vx(root, ['run', 'packages/app#build'])
  expect(r.code, r.text).toBe(code)
  return r.text
}
const dist = (): string[] => readdirSync(path.join(app, 'dist')).toSorted()
const holds = (f: string): string => readFileSync(path.join(app, 'dist', f), 'utf8').trim()
/** What a fresh checkout gets from the cache. */
async function fresh(): Promise<void> {
  for (const f of ['dist', '.rec-js', '.rec-d'])
    await rm(path.join(app, f), { recursive: true, force: true })
  await run()
}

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
  'three tasks over one committed folder: an undone edit leaves its page',
  async () => {
    await setUp(`{
      copy: ${PLAIN('', 'mkdir -p dist; echo c > dist/c')},
      js: ${task('js', "dependsOn: ['copy'], inputs: { files: ['src/**'] },").replaceAll('.rec-js', 'dist/.rec')},
      build: ${PLAIN("dependsOn: ['js'],", 'for f in dist/*.js; do cat $f > .t; cat .t > $f; done; rm .t')},
    }`)
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    await run()
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'dist')
    await src('two', 'v2')
    await run()
    await src('two', 'v1')
    await src('one', 'v3')
    await run()
    expect([holds('one.js'), holds('two.js')]).toEqual(['v3', 'v1'])
  },
  TIMEOUT,
)

it.each(['dist/.rec-', '.rec-'])(
  'a committed folder two kept tasks share comes back whole each time it is deleted (record: %s)',
  async (rec) => {
    const kept = (ext: string, more: string): string => task(ext, more).replaceAll('.rec-', rec)
    await setUp(`{
      js: ${kept('js', "inputs: { files: ['src/**'] },")},
      build: ${kept('d', "dependsOn: ['js'], inputs: { files: ['src/**', 'types/**'] },")},
    }`)
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    await run()
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'dist')
    await src('one', 'v2')
    await run()
    for (const _ of [1, 2, 3]) {
      await rm(path.join(app, 'dist'), { recursive: true })
      await run()
      expect(dist().filter((f) => !f.startsWith('.'))).toEqual([
        'one.d',
        'one.js',
        'two.d',
        'two.js',
      ])
    }
  },
  TIMEOUT,
)

it(
  'a committed page whose source is deleted and put back is built again',
  async () => {
    await setUp(
      `{ build: ${task('js', "inputs: { files: ['src/**'] },").replaceAll('.rec-js', 'dist/.rec')} }`,
    )
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    await run()
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'dist')
    await src('two', 'v2')
    await run()
    await unlink(path.join(app, 'src/two'))
    await run()
    await src('two', 'v1')
    await run()
    expect(dist()).toEqual(['.rec', 'one.js', 'two.js'])
  },
  TIMEOUT,
)

it(
  'a committed dist with its record is not put back in part when it was deleted',
  async () => {
    await setUp(
      `{ build: ${task('js', "inputs: { files: ['src/**'] },").replaceAll('.rec-js', 'dist/.rec')} }`,
    )
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    const git = gitIn(root)
    await run()
    git('add', '-A')
    git('commit', '-q', '-m', 'dist')
    await src('two', 'v2')
    await run()
    git('checkout', '-q', '.')
    for (let i = 0; i < 2; i++) {
      await rm(path.join(app, 'dist'), { recursive: true })
      await run()
      expect(dist()).toEqual(['.rec', 'one.js', 'two.js'])
    }
  },
  TIMEOUT,
)

it(
  'the record a tool keeps stays its own after a build that is not saved',
  async () => {
    const kept = (ext: string, more: string): string =>
      task(ext, more).replaceAll('.rec-', 'dist/.rec-')
    await setUp(`{
      js: ${kept('js', "inputs: { files: ['src/**'] },")},
      build: ${kept('d', "dependsOn: ['js'], inputs: { files: ['src/**', 'types/**'] },")},
    }`)
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    await run()
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'dist')
    await src('three', 'v1')
    await run()
    await unlink(path.join(app, 'src/one'))
    await run()
    expect((await vx(root, ['run', 'packages/app#build', '--force'])).code).toBe(0)
    expect(dist().filter((f) => f.startsWith('t'))).toEqual([
      'three.d',
      'three.js',
      'two.d',
      'two.js',
    ])
  },
  TIMEOUT,
)

it(
  'a page whose source is put back is made again beside a task that ran too',
  async () => {
    const kept = (ext: string, more: string): string =>
      task(ext, more).replaceAll('.rec-', 'dist/.rec-')
    await setUp(`{
      js: ${kept('js', "inputs: { files: ['src/**'] },")},
      build: ${kept('d', "dependsOn: ['js'], inputs: { files: ['src/**', 'types/**'] },")},
    }`)
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    await run()
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'dist')
    await src('two', 'v2')
    await run()
    await unlink(path.join(app, 'src/two'))
    await src('one', 'v2')
    await run()
    await src('two', 'v1')
    await src('one', 'v3')
    await run()
    expect(dist().filter((f) => f.startsWith('t'))).toEqual(['two.d', 'two.js'])
  },
  TIMEOUT,
)

it(
  'a file two tasks wrote stays when the edit that made the second write it is undone',
  async () => {
    const tasks = (more: string): string => `{
      a: { exec: { command: 'mkdir -p dist; cp src/one dist/app; cp src/one dist/style' }, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true },
      build: { exec: { command: '${more}cp src/one dist/b' }, dependsOn: ['a'], inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'], clean: false }, cache: true },
    }`
    await setUp(tasks(''))
    await run()
    const config = path.join(app, 'vx.config.mjs')
    const before = readFileSync(config, 'utf8')
    await writeFile(config, `export default { tasks: ${tasks('cp src/one dist/app; ')} }`)
    await run()
    await writeFile(config, before)
    await run()
    expect(dist()).toEqual(['app', 'b', 'style'])
  },
  TIMEOUT,
)

it(
  'a page its build removes from a folder laid back whole is no hit for who has it',
  async () => {
    await setUp(`{ build: ${task('js', "inputs: { files: ['src/**'] },")} }`)
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    await run()
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'dist')
    await unlink(path.join(app, 'src/two'))
    await rm(path.join(app, 'dist'), { recursive: true })
    await run()
    gitIn(root)('checkout', '-q', '--', 'packages/app/dist')
    await run()
    expect(dist()).toEqual(['one.js'])
  },
  TIMEOUT,
)

it(
  'a build that fails after its committed dist was deleted leaves no page out of the next',
  async () => {
    await setUp(
      `{ build: ${task('js', "inputs: { files: ['src/**'] },").replaceAll('.rec-js', 'dist/.rec').replace("'bun", "'mkdir -p dist; [ -e dist/.rec ] || echo {} > dist/.rec; bun")} }`,
    )
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\ndie\n')
    await run()
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'dist')
    await src('one', 'v2')
    await rm(path.join(app, 'dist'), { recursive: true })
    await writeFile(path.join(app, 'die'), 'exit')
    await run(1)
    await run()
    expect(dist()).toEqual(['.rec', 'one.js', 'two.js'])
    expect(holds('one.js')).toBe('v2')
  },
  TIMEOUT,
)

it(
  'a page of a deleted source stays away once the committed dist tasks share is deleted',
  async () => {
    const cleared = (ext: string, more: string): string =>
      task(ext, more).replaceAll('.rec-', 'dist/.rec-').replace(', clean: false', '')
    await setUp(`{
      js: ${cleared('js', "inputs: { files: ['src/**'] },")},
      build: ${cleared('d', "dependsOn: ['js'], inputs: { files: ['src/**', 'types/**'] },")},
    }`)
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    await run()
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'dist')
    await unlink(path.join(app, 'src/two'))
    await run()
    await rm(path.join(app, 'dist'), { recursive: true })
    await run()
    expect(dist()).toEqual(['.rec-d', '.rec-js', 'one.d', 'one.js'])
  },
  TIMEOUT,
)

it.each([
  ['a new page', ['new', 'build', 'clean', 'build']],
  ['a new page beside a deleted source', ['new', 'build', 'gone', 'clean', 'build', 'build']],
])(
  'a committed folder two kept tasks share holds every page: %s',
  async (_, steps) => {
    const kept = (ext: string, more: string): string =>
      task(ext, more).replaceAll('.rec-', 'dist/.rec-')
    await setUp(`{
      js: ${kept('js', "inputs: { files: ['types/**'] },")},
      build: ${kept('d', "dependsOn: ['js'], inputs: { files: ['src/**'] },")},
    }`)
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    await run()
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'dist')
    const names = new Set(['one', 'two'])
    for (const step of steps) {
      if (step === 'new' || step === 'back') {
        const f = step === 'new' ? 'three' : 'two'
        await src(f, 'v1')
        names.add(f)
      } else if (step === 'gone') {
        await unlink(path.join(app, 'src/two'))
        names.delete('two')
      } else if (step === 'wipe') await rm(path.join(app, 'dist'), { recursive: true })
      else if (step === 'clean') await vx(root, ['cache', 'clean'])
      else await run()
    }
    expect(dist().filter((f) => f.endsWith('.d'))).toEqual(
      [...names].map((f) => `${f}.d`).toSorted(),
    )
  },
  TIMEOUT,
)

it(
  'a page of a committed folder stays new when the commit that held it is undone',
  async () => {
    await setUp(
      `{ build: ${task('js', "inputs: { files: ['src/**'] },").replaceAll('.rec-', 'dist/.rec-')} }`,
    )
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    for (const v of ['v1', 'v2', 'v3']) {
      await src('one', v)
      await run()
      gitIn(root)('add', '-A')
      gitIn(root)('commit', '-q', '-m', v)
    }
    await src('three', 'v1')
    await run()
    gitIn(root)('reset', '-q', 'HEAD~1')
    await run()
    expect([holds('one.js'), holds('three.js')]).toEqual(['v3', 'v1'])
  },
  TIMEOUT,
)

it(
  'a page of a committed folder comes back with its source after a stash and pop',
  async () => {
    await setUp(
      `{ build: ${task('js', "inputs: { files: ['src/**'] },").replaceAll('.rec-', 'dist/.rec-')} }`,
    )
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    await run()
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'dist')
    await src('one', 'v2')
    await run()
    gitIn(root)('stash', '-q')
    await run()
    gitIn(root)('stash', 'pop', '-q')
    await unlink(path.join(app, 'src/one'))
    await run()
    await src('one', 'v2')
    await run()
    expect(holds('one.js')).toBe('v2')
  },
  TIMEOUT,
)

it(
  'a page a later kept task writes over stays new after a stash and pop',
  async () => {
    const kept = (ext: string, more: string): string =>
      task(ext, more).replaceAll('.rec-', 'dist/.rec-')
    await setUp(`{
      js: ${kept('js', "inputs: { files: ['lib/**'] },").replace('dist/.rec-js', 'dist/.rec-js lib')},
      build: ${kept('d', "dependsOn: ['js'], inputs: { files: ['src/**'] },").replace("' ", " && cp dist/a.js t && mv t dist/a.js' ")},
    }`)
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    await mkdir(path.join(app, 'lib'))
    await writeFile(path.join(app, 'lib/a'), 'v1')
    await run()
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'dist')
    await unlink(path.join(app, 'src/two'))
    await run()
    await writeFile(path.join(app, 'lib/a'), 'v2')
    await run()
    gitIn(root)('stash', '-q')
    await run()
    gitIn(root)('stash', 'pop', '-q')
    await run()
    expect(holds('a.js')).toBe('v2')
  },
  TIMEOUT,
)

it(
  'a new page of a folder two kept tasks share stays after stash -u, a build and a pop',
  async () => {
    const kept = (ext: string, more: string): string =>
      task(ext, more).replaceAll('.rec-', 'dist/.rec-')
    await setUp(`{
      js: ${kept('js', "inputs: { files: ['lib/**'] },").replace('dist/.rec-js', 'dist/.rec-js lib')},
      build: ${kept('d', "dependsOn: ['js'], inputs: { files: ['src/**'] },")},
    }`)
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    await mkdir(path.join(app, 'lib'))
    await writeFile(path.join(app, 'lib/a'), 'v1')
    await run()
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'dist')
    await src('three', 'v1')
    await run()
    gitIn(root)('stash', '-q', '-u')
    await run()
    gitIn(root)('stash', 'pop', '-q')
    await run()
    expect(holds('three.d')).toBe('v1')
  },
  TIMEOUT,
)

it(
  'a page kept over a stash and pop is not laid again by a later task that writes over it',
  async () => {
    const later = (name: string, dep: string, page: string): string =>
      `{ dependsOn: ['${dep}'], inputs: { files: ['${name}/**'] }, exec: { command: 'cp dist/${page} t && mv t dist/${page} && cp ${name}/x dist/${name}' }, outputs: { files: ['dist/**'] }, cache: true }`
    await setUp(`{
      js: ${task('js', "inputs: { files: ['lib/**'] },").replaceAll('.rec-js', 'dist/.rec-js').replace("dist/.rec-js'", "dist/.rec-js lib'")},
      mid: ${later('mid', 'js', 'a.js')},
      build: ${later('end', 'mid', 'mid')},
    }`)
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    for (const f of ['lib/a', 'mid/x', 'end/x']) {
      await mkdir(path.dirname(path.join(app, f)))
      await writeFile(path.join(app, f), 'v1')
    }
    await run()
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'dist')
    for (const f of ['lib/a', 'end/x']) await writeFile(path.join(app, f), 'v2')
    await run()
    await run()
    gitIn(root)('stash', '-q')
    gitIn(root)('stash', 'pop', '-q')
    await run()
    expect(holds('a.js')).toBe('v2')
  },
  TIMEOUT,
)

it(
  'keeps a page away that is deleted after a failed build over an emptied dist was undone',
  async () => {
    await setUp(`{ build: { exec: { command: '! grep -q BAD src/one && mkdir -p dist && cp src/* dist/' },
      inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'], clean: false }, cache: true } }`)
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    await mkdir(path.join(app, 'dist'))
    for (const f of ['one', 'two', 'old']) await writeFile(path.join(app, 'dist', f), 'v1\n')
    const git = gitIn(root)
    git('add', '-A')
    git('commit', '-qm', 'pages')
    const run = async () => (await vx(root, ['run', 'packages/app#build'])).code
    expect(await run()).toBe(0)
    await rm(path.join(app, 'dist'), { recursive: true })
    await writeFile(path.join(app, 'src/one'), 'BAD\n')
    expect(await run()).toBe(1)
    git('checkout', '-q', '--', 'packages/app')
    expect(await run()).toBe(0)
    await rm(path.join(app, 'dist/old'))
    await writeFile(path.join(app, 'src/one'), 'v2\n')
    expect(await run()).toBe(0)
    expect(readdirSync(path.join(app, 'dist')).toSorted()).toEqual(['one', 'two'])
  },
  TIMEOUT,
)
