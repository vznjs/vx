// A `dist` that tasks share or keep and git holds too: its pages follow their
// sources through a clean, a stash, an undone edit and a failed build.
import { readdirSync, readFileSync } from 'node:fs'
import { mkdir, rm, unlink, writeFile } from 'node:fs/promises'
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
import { vx } from './helpers/vx.js'
import { gitIn } from './helpers/workspace.js'

removeEach()

const PLAIN = (more: string, command: string, cache = true): string =>
  `{ ${more} exec: { command: ${JSON.stringify(command)} }, inputs: { files: ['inc.mjs'] },
     outputs: { files: ['dist/**'] }, cache: ${cache} }`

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

it(
  'a committed dist deleted whole comes back with each page its record names',
  async () => {
    const js = task('js', "inputs: { files: ['src/**'] },")
      .replaceAll('.rec-js', 'dist/.rec')
      .replace(', clean: false', '')
    await setUp(`{ build: ${js} }`)
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    await run()
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'dist')
    // The last pass writes the record and one page.
    await src('two', 'v2')
    await run()
    await rm(path.join(app, 'dist'), { recursive: true })
    await src('two', 'v3')
    await run()
    expect(dist()).toEqual(['.rec', 'one.js', 'two.js'])
    expect([holds('one.js'), holds('two.js')]).toEqual(['v1', 'v3'])
    // Now it writes them all: none was one the tool had no need to write.
    for (const f of ['one', 'two']) await src(f, 'v4')
    await run()
    gitIn(root)('commit', '-q', '-a', '-m', 'v4')
    await rm(path.join(app, 'dist'), { recursive: true })
    await run()
    expect(dist()).toEqual(['.rec', 'one.js', 'two.js'])
    await run()
    expect(await run()).toMatch(/build[^\n]*(up-to-date|restored)/)
  },
  TIMEOUT,
)

it(
  'an empty file git keeps an ignored dist with comes back once the dist is deleted',
  async () => {
    await setUp(`{ build: ${PLAIN('', 'mkdir -p dist; echo z > dist/z')} }`)
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\ndist/*\n!dist/.gitkeep\n')
    await mkdir(path.join(app, 'dist'))
    await writeFile(path.join(app, 'dist/.gitkeep'), '')
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'keep')
    await run()
    await rm(path.join(app, 'dist'), { recursive: true })
    expect(await run()).toMatch(/build[^\n]*(up-to-date|restored)/)
    expect(dist()).toEqual(['.gitkeep', 'z'])
  },
  TIMEOUT,
)

it(
  'an empty page a build made for a deleted source goes with the dist',
  async () => {
    await setUp(
      `{ build: ${PLAIN('', 'mkdir -p dist; for f in src/*; do grep -v ^type $f > dist/${f##*/}; done; true').replace('inc.mjs', 'src/**')} }`,
    )
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    await src('types', 'type T = 1')
    await run()
    expect(holds('types')).toBe('')
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'dist')
    await run()
    await rm(path.join(app, 'src/types'))
    await run()
    await rm(path.join(app, 'dist'), { recursive: true })
    await run()
    expect(dist()).not.toContain('types')
    expect(dist()).not.toEqual([])
  },
  TIMEOUT,
)

it(
  'a page deleted with the record that names it is made again',
  async () => {
    await setUp(
      `{ build: ${task('js', "inputs: { files: ['src/**'] },").replaceAll('.rec-', 'dist/.rec-').replace(', clean: false', '')} }`,
    )
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    await run()
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'dist')
    await src('one', 'v2')
    await run()
    await unlink(path.join(app, 'dist/two.js'))
    await unlink(path.join(app, 'dist/.rec-js'))
    for (let i = 0; i < 2; i++) {
      await run()
      expect([dist(), holds('one.js')]).toEqual([['.rec-js', 'one.js', 'two.js'], 'v2'])
    }
  },
  TIMEOUT,
)

it(
  'a page of a renamed source stays after stash -u, a build and a pop',
  async () => {
    await setUp(
      `{ build: ${task('js', "inputs: { files: ['src/**'] },").replaceAll('.rec-', 'dist/.rec-')} }`,
    )
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    await run()
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'dist')
    await unlink(path.join(app, 'src/two'))
    await src('three', 'v1')
    await run()
    gitIn(root)('stash', '-q', '-u')
    await run()
    gitIn(root)('stash', 'pop', '-q')
    await run()
    expect(dist()).toEqual(['.rec-js', 'one.js', 'three.js'])
  },
  TIMEOUT,
)

it(
  'an uncached task makes the committed page of a source put back again',
  async () => {
    await setUp(
      `{ build: ${task('js', "inputs: { files: ['src/**'] },").replaceAll('.rec-', 'dist/.rec-').replace('cache: true', 'cache: false')} }`,
    )
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    await run()
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'dist')
    await unlink(path.join(app, 'src/two'))
    await run()
    await src('two', 'v1')
    await run()
    expect(dist()).toEqual(['.rec-js', 'one.js', 'two.js'])
  },
  TIMEOUT,
)

it(
  'a new page a last task writes over stays when a build between a stash and its pop is undone',
  async () => {
    const kept = (ext: string, more: string): string =>
      task(ext, more)
        .replaceAll('.rec-', 'dist/.rec-')
        .replace(`dist/.rec-${ext}'`, `dist/.rec-${ext} ${ext}'`)
    await setUp(`{
      a: ${kept('a', "inputs: { files: ['a/**'] },")},
      d: ${kept('d', "dependsOn: ['a'], inputs: { files: ['d/**'] },")},
      build: ${PLAIN("dependsOn: ['d'],", 'for f in dist/*.d; do cat $f > .t; cat .t > $f; done; rm .t')},
    }`)
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    for (const f of ['a/x', 'd/x', 'd/y']) {
      await mkdir(path.dirname(path.join(app, f)), { recursive: true })
      await writeFile(path.join(app, f), 'v1')
    }
    const git = gitIn(root)
    await run()
    git('add', '-A')
    git('commit', '-q', '-m', 'dist')
    await writeFile(path.join(app, 'd/z'), 'v1')
    await writeFile(path.join(app, 'a/x'), 'v2')
    await run()
    git('stash', '-q')
    await run()
    git('checkout', '-q', '-f', '.')
    git('stash', 'pop', '-q')
    await run()
    expect(holds('x.a')).toBe('v2')
    expect(dist().filter((f) => f.endsWith('.d'))).toEqual(['x.d', 'y.d', 'z.d'])
  },
  TIMEOUT,
)

it(
  'a new page stays in the second build after a stash and pop, where the first task is a hit',
  async () => {
    const kept = (ext: string, more: string, last = ''): string =>
      task(ext, more)
        .replaceAll('.rec-', 'dist/.rec-')
        .replace(`dist/.rec-${ext}'`, `dist/.rec-${ext} ${ext}${last}'`)
    await setUp(`{
      a: ${kept('a', "inputs: { files: ['a/**'] },")},
      build: ${kept('d', "dependsOn: ['a'], inputs: { files: ['d/**'] },", ' && for f in dist/*.a; do cp $f t && mv t $f; done')},
    }`)
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    for (const f of ['a/x', 'd/x', 'd/y']) {
      await mkdir(path.dirname(path.join(app, f)), { recursive: true })
      await writeFile(path.join(app, f), 'v1')
    }
    const git = gitIn(root)
    await run()
    git('add', '-A')
    git('commit', '-q', '-m', 'dist')
    await writeFile(path.join(app, 'd/x'), 'v2')
    await writeFile(path.join(app, 'd/z'), 'v1')
    await run()
    git('stash', '-q')
    await run()
    git('checkout', '-q', '-f', '.')
    git('stash', 'pop', '-q')
    await writeFile(path.join(app, 'a/x'), 'v2')
    await run()
    await run()
    expect(dist().filter((f) => f.endsWith('.d'))).toEqual(['x.d', 'y.d', 'z.d'])
    expect([holds('x.a'), holds('x.d')]).toEqual(['v2', 'v2'])
  },
  TIMEOUT,
)

it(
  'a build that fails after its shared dist was deleted leaves no page out of the next',
  async () => {
    await setUp(`{
      a: ${PLAIN('', 'mkdir -p dist; echo a > dist/a')},
      build: ${task('d', "dependsOn: ['a'], inputs: { files: ['src/**'] },").replaceAll('.rec-d', 'dist/.rec').replace("'bun", "'[ -e dist/.rec ] || echo {} > dist/.rec; bun")},
    }`)
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\ndie\n')
    await run()
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'dist')
    await src('three', 'v1')
    await rm(path.join(app, 'dist'), { recursive: true })
    await writeFile(path.join(app, 'die'), 'exit')
    await run(1)
    await run()
    expect(dist()).toEqual(['.rec', 'a', 'one.d', 'three.d', 'two.d'])
  },
  TIMEOUT,
)

it(
  'an uncached task makes the page of a source put back again beside other tasks',
  async () => {
    const kept = task('d', "dependsOn: ['a'], inputs: { files: ['src/**'] },")
      .replaceAll('.rec-', 'dist/.rec-')
      .replace('cache: true', 'cache: false')
    await setUp(`{
      a: ${PLAIN('', 'mkdir -p dist; echo a > dist/a').replace("['inc.mjs']", "['a/**']")},
      build: ${kept},
    }`)
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    await run()
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'dist')
    await unlink(path.join(app, 'src/two'))
    await run()
    await src('two', 'v1')
    await run()
    expect(dist()).toEqual(['.rec-d', 'a', 'one.d', 'two.d'])
  },
  TIMEOUT,
)

it(
  "a page comes back with its source after a page the task had written over lost another's",
  async () => {
    const kept = (ext: string, more: string, last = ''): string =>
      task(ext, more)
        .replaceAll('.rec-', 'dist/.rec-')
        .replace(`dist/.rec-${ext}'`, `dist/.rec-${ext} ${ext}${last}'`)
    await setUp(`{
      a: ${kept('a', "inputs: { files: ['a/**'] },")},
      build: ${kept('d', "dependsOn: ['a'], inputs: { files: ['d/**'] },", ' && for f in dist/*.a; do cp $f t && mv t $f; done')},
    }`)
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    for (const f of ['a/x', 'a/y', 'd/x', 'd/y']) {
      await mkdir(path.dirname(path.join(app, f)), { recursive: true })
      await writeFile(path.join(app, f), 'v1')
    }
    await run()
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'dist')
    await unlink(path.join(app, 'd/y'))
    await run()
    await run()
    await unlink(path.join(app, 'a/y'))
    await run()
    await writeFile(path.join(app, 'd/y'), 'v1')
    await run()
    expect(dist().filter((f) => !f.startsWith('.'))).toEqual(['x.a', 'x.d', 'y.d'])
  },
  TIMEOUT,
)

it(
  'a new page of a last task stays in the second build, with a cleaned task in the middle',
  async () => {
    const kept = (ext: string, more: string, last = ''): string =>
      task(ext, more)
        .replaceAll('.rec-', 'dist/.rec-')
        .replace(`dist/.rec-${ext}'`, `dist/.rec-${ext} ${ext}${last}'`)
    await setUp(`{
      a: ${kept('a', "inputs: { files: ['a/**'] },")},
      m: ${PLAIN("dependsOn: ['a'],", 'echo m > dist/m')},
      build: ${kept('d', "dependsOn: ['m'], inputs: { files: ['d/**'] },", ' && cp dist/m t && mv t dist/m')},
    }`)
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    for (const f of ['a/x', 'd/x']) {
      await mkdir(path.dirname(path.join(app, f)), { recursive: true })
      await writeFile(path.join(app, f), 'v1')
    }
    await run()
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'dist')
    await writeFile(path.join(app, 'a/x'), 'v2')
    await writeFile(path.join(app, 'd/y'), 'v1')
    await run()
    await run()
    expect(dist().filter((f) => !f.startsWith('.'))).toEqual(['m', 'x.a', 'x.d', 'y.d'])
  },
  TIMEOUT,
)

it(
  'an edited page does not stop a deleted new page from being built again',
  async () => {
    await setUp(
      `{ build: ${task('js', "inputs: { files: ['src/**'] },").replaceAll('.rec-js', 'dist/.rec-js')} }`,
    )
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n.rec-*\n')
    await run()
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'dist')
    await src('three', 'v1')
    await run()
    await writeFile(path.join(app, 'dist/two.js'), 'v1\nby hand\n')
    await unlink(path.join(app, 'dist/three.js'))
    await src('one', 'v2')
    await run()
    expect(dist()).toEqual(['.rec-js', 'one.js', 'three.js', 'two.js'])
  },
  TIMEOUT,
)

it(
  'a page comes back with its source beside a file git ignores',
  async () => {
    await setUp(
      `{ build: ${task('js', "inputs: { files: ['src/**'] },").replaceAll('.rec-js', 'dist/.rec-js')} }`,
    )
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n*.map\n')
    await run()
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'dist')
    await writeFile(path.join(app, 'dist/x.map'), '')
    await unlink(path.join(app, 'src/two'))
    await run()
    await src('two', 'v1')
    await run()
    expect(dist()).toContain('two.js')
  },
  TIMEOUT,
)

it(
  'a page deleted by hand is built again beside one typed in',
  async () => {
    await setUp(
      `{ build: ${task('js', "inputs: { files: ['src/**'] },").replaceAll('.rec-', 'dist/.rec-')} }`,
    )
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    await run()
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'dist')
    await src('one', 'v2')
    await src('two', 'v2')
    await run()
    await writeFile(path.join(app, 'dist/one.js'), 'v2\nby hand\n')
    await unlink(path.join(app, 'dist/two.js'))
    await src('one', 'v3')
    await run()
    expect(dist()).toEqual(['.rec-js', 'one.js', 'two.js'])
    expect(holds('two.js')).toBe('v2')
  },
  TIMEOUT,
)

it(
  "a file a last task writes again starts from git's version once a page of that one is gone",
  async () => {
    await setUp(`{
      m: { exec: { command: 'mkdir -p dist; cat src/one >> dist/list' }, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true },
      build: ${task('d', "dependsOn: ['m'], inputs: { files: ['d/**'] },")
        .replaceAll('.rec-', 'dist/.rec-')
        .replace("dist/.rec-d'", "dist/.rec-d d && cp dist/list t && mv t dist/list'")},
    }`)
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    await mkdir(path.join(app, 'd'))
    for (const f of ['x', 'y']) await writeFile(path.join(app, 'd', f), 'v1')
    await src('one', 'v1\n')
    await run()
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'dist')
    await src('one', 'v2\n')
    await run()
    await unlink(path.join(app, 'd/y'))
    await unlink(path.join(app, 'dist/y.d'))
    await src('one', 'v3\n')
    await run()
    expect(holds('list').split(/\n+/)).toEqual(['v1', 'v3'])
  },
  TIMEOUT,
)

it(
  'the page of a deleted source stays gone for an uncached task whose record git ignores',
  async () => {
    await setUp(
      `{ build: ${task('js', "inputs: { files: ['src/**'] },").replaceAll('.rec-', 'dist/.rec-').replace('cache: true', 'cache: false')} }`,
    )
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n.rec-*\n')
    await run()
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'dist')
    await unlink(path.join(app, 'src/two'))
    for (const _ of [1, 2, 3]) {
      await run()
      expect(dist()).toEqual(['.rec-js', 'one.js'])
    }
  },
  TIMEOUT,
)

it(
  'a new page stays once another source is deleted with its page',
  async () => {
    await setUp(
      `{ build: ${task('js', "inputs: { files: ['src/**'] },").replaceAll('.rec-', 'dist/.rec-')} }`,
    )
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    await run()
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'dist')
    await src('three', 'v1')
    await run()
    await unlink(path.join(app, 'src/two'))
    await unlink(path.join(app, 'dist/two.js'))
    await run()
    expect(dist()).toEqual(['.rec-js', 'one.js', 'three.js'])
  },
  TIMEOUT,
)

it(
  'a new page of a last task stays once git let the shared dist go and an earlier task lost a source',
  async () => {
    const kept = (ext: string, more: string): string =>
      task(ext, `${more} inputs: { files: ['${ext}/**'] },`)
        .replaceAll('.rec-', 'dist/.rec-')
        .replace(`dist/.rec-${ext}'`, `dist/.rec-${ext} ${ext}'`)
    await setUp(
      `{ a: ${kept('a', '')}, m: ${kept('m', "dependsOn: ['a'],")}, build: ${kept('d', "dependsOn: ['m'],")} }`,
    )
    const git = gitIn(root)
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    for (const f of ['a/x', 'a/y', 'm/x', 'd/x']) {
      await mkdir(path.dirname(path.join(app, f)), { recursive: true })
      await writeFile(path.join(app, f), 'v1')
    }
    await run()
    git('add', '-A')
    git('commit', '-q', '-m', 'dist')
    // As in a colleague's clone: dist is there, and no entry of it.
    await rm(path.join(root, '.vx/cache'), { recursive: true, force: true })
    await run()
    git('rm', '-rq', '--cached', '.')
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\ndist\n')
    git('add', '-A')
    git('commit', '-q', '-m', 'dist goes')
    await writeFile(path.join(app, 'd/new'), 'v1')
    await run()
    await unlink(path.join(app, 'a/x'))
    await run()
    expect(dist().filter((f) => !f.startsWith('.'))).toEqual(['new.d', 'x.d', 'x.m', 'y.a'])
  },
  TIMEOUT,
)

it.each([
  ['', false],
  [', and a file no input names', true],
] as const)(
  'a page deleted by hand beside one typed in is built again, the record not in git%s',
  async (_, readme) => {
    await setUp(`{ build: ${task('js', "inputs: { files: ['src/**'] },")} }`)
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n.rec-*\n')
    await writeFile(path.join(app, 'README.md'), 'app\n')
    await run()
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'dist')
    await src('two', 'v2')
    await run()
    await writeFile(path.join(app, 'dist/one.js'), 'v1\nby hand\n')
    await unlink(path.join(app, 'dist/two.js'))
    if (readme) await unlink(path.join(app, 'README.md'))
    else await src('one', 'v3')
    await run()
    expect(dist()).toEqual(['one.js', 'two.js'])
    expect(holds('two.js')).toBe('v2')
  },
  TIMEOUT,
)

it(
  "a page a checkout put back stays deleted with its source, whatever the undone build's note says",
  async () => {
    await setUp(`{ build: { exec: { command: 'mkdir -p dist; cp src/* dist/' }, inputs: { files: ['src/**'] },
      outputs: { files: ['dist/**'], clean: false }, cache: true } }`)
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    await run()
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'dist')
    await run()
    await src('two', 'v2')
    await run()
    gitIn(root)('checkout', '-q', '.')
    await run()
    await unlink(path.join(app, 'src/two'))
    await unlink(path.join(app, 'dist/two'))
    await run()
    expect(dist()).toEqual(['one'])
  },
  TIMEOUT,
)

it(
  'a deleted page a hit laid again is no edit of a user',
  async () => {
    await setUp(`{ build: { exec: { command: 'mkdir -p dist; cat src/two >> dist/two' }, inputs: { files: ['src/**'] },
      outputs: { files: ['dist/**'] }, cache: true } }`)
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    await run()
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'dist')
    for (const v of ['v2\n', 'v3\n']) {
      await src('two', v)
      await run()
    }
    await unlink(path.join(app, 'dist/two'))
    for (const v of ['v2\n', 'v4\n']) {
      await src('two', v)
      await run()
    }
    expect(holds('two').split(/\n+/)).toEqual(['v1', 'v4'])
  },
  TIMEOUT,
)

it(
  'a new page stays in the second build where a task between two others writes nothing',
  async () => {
    const kept = (ext: string, more: string): string =>
      task(ext, `${more} inputs: { files: ['${ext}/**'] },`)
        .replaceAll('.rec-', 'dist/.rec-')
        .replace(`dist/.rec-${ext}'`, `dist/.rec-${ext} ${ext}'`)
    await setUp(`{
      a: ${kept('a', '')},
      m: { dependsOn: ['a'], exec: { command: 'true' }, inputs: { files: ['m/**'] }, outputs: { files: ['dist/**'], clean: false }, cache: true },
      build: ${kept('d', "dependsOn: ['m'],")},
    }`)
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    for (const f of ['a/x', 'm/x', 'd/x']) {
      await mkdir(path.dirname(path.join(app, f)), { recursive: true })
      await writeFile(path.join(app, f), 'v1')
    }
    await run()
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'dist')
    await run()
    await writeFile(path.join(app, 'd/new'), 'v1')
    await rm(path.join(app, 'dist'), { recursive: true })
    for (const _ of [1, 2, 3]) {
      await run()
      expect(dist().filter((f) => !f.startsWith('.'))).toEqual(['new.d', 'x.a', 'x.d'])
    }
  },
  TIMEOUT,
)

// One task alone. The tool never removes a page; `.rec`, which git ignores, names those it made.
it.each([
  ['no record', 'cp $f dist/$(basename $f).js'],
  [
    'its record first',
    'grep -qsx $f dist/.rec && [ $f != src/one ] || cp $f dist/$(basename $f).js',
  ],
])(
  'a source and its committed kept dist deleted, then a failed build: its page stays gone (%s)',
  async (_, copy) => {
    const command = `mkdir -p dist; if [ -e die ]; then rm die; ls -d src/* > dist/.rec; cp src/one dist/one.js; exit 1; fi; for f in src/*; do ${copy}; done; ls -d src/* > dist/.rec`
    await setUp(`{ build: { exec: { command: ${JSON.stringify(command)} }, inputs: { files: ['src/**'] },
      outputs: { files: ['dist/**'], clean: false }, cache: true } }`)
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n.rec\ndie\n')
    await src('three', 'v1')
    await run()
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'dist')
    await unlink(path.join(app, 'src/two'))
    await rm(path.join(app, 'dist'), { recursive: true })
    await src('one', 'v2')
    await writeFile(path.join(app, 'die'), '')
    await run(1)
    for (const v of ['v3', 'v4']) {
      await src('one', v)
      await run()
      expect(dist().filter((f) => !f.startsWith('.'))).toEqual(['one.js', 'three.js'])
      expect(holds('one.js')).toBe(v)
    }
  },
  TIMEOUT,
)

it.each(['', 'its deletion committed first'])(
  'a source and its committed kept dist deleted, after a build on that commit: its page stays gone (%s)',
  async (committed) => {
    const command = 'mkdir -p dist; for f in src/*; do cp $f dist/$(basename $f).js; done'
    await setUp(`{ build: { exec: { command: ${JSON.stringify(command)} }, inputs: { files: ['src/**'] },
      outputs: { files: ['dist/**'], clean: false }, cache: true } }`)
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    await run()
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'dist')
    await run()
    await unlink(path.join(app, 'src/two'))
    if (committed) gitIn(root)('commit', '-q', '-am', 'two goes')
    await rm(path.join(app, 'dist'), { recursive: true })
    for (const v of ['v1', 'v2']) {
      await src('one', v)
      await run()
      expect(dist()).toEqual(['one.js'])
    }
  },
  TIMEOUT,
)

it.each([
  ['its dist', false],
  ['its dist, with another edit between', true],
  ['its page', false],
] as const)(
  'a source and %s deleted in one clone: its page, saved in another where it lay, stays gone',
  async (what, between) => {
    const command = 'mkdir -p dist; for f in src/*; do cp $f dist/$(basename $f).js; done'
    await setUp(`{ build: { exec: { command: ${JSON.stringify(command)} }, inputs: { files: ['src/**'] },
      outputs: { files: ['dist/**'] }, cache: true } }`)
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    // Clones share the home's store.
    const env = { VX_CACHE_DIR: undefined, XDG_CACHE_HOME: `${root}-home` }
    const here = async (): Promise<void> => {
      const r = await vx(root, ['run', 'packages/app#build'], { env })
      expect(r.code, r.text).toBe(0)
    }
    await here()
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'dist')
    const clone = `${root}-clone`
    try {
      gitIn(root)('clone', '-q', root, clone)
      await unlink(path.join(app, 'src/two'))
      await src('one', 'v2')
      await here()
      expect(dist()).toEqual(['one.js', 'two.js'])

      const at = path.join(clone, path.relative(root, app))
      const build = async (text?: string): Promise<string[]> => {
        if (text !== undefined) await writeFile(path.join(at, 'src/one'), `${text}\n`)
        const r = await vx(clone, ['run', 'packages/app#build'], { env })
        expect(r.code, r.text).toBe(0)
        return readdirSync(path.join(at, 'dist'))
      }
      await build()
      await unlink(path.join(at, 'src/two'))
      await rm(path.join(at, what === 'its page' ? 'dist/two.js' : 'dist'), { recursive: true })
      if (between) expect(await build('v3')).toEqual(['one.js'])
      expect(await build('v2')).toEqual(['one.js'])
      expect(await build()).toEqual(['one.js'])
    } finally {
      for (const d of [clone, `${root}-home`]) await rm(d, { recursive: true, force: true })
    }
  },
  TIMEOUT,
)

it.each(['', 'its deletion committed first'])(
  'a source and dist deleted, that build saved by a second checkout and the page by a third: it stays gone (%s)',
  async (committed) => {
    const command = 'mkdir -p dist; for f in src/*; do cp $f dist/$(basename $f).js; done'
    await setUp(`{ build: { exec: { command: ${JSON.stringify(command)} }, inputs: { files: ['src/**'] },
      outputs: { files: ['dist/**'] }, cache: true } }`)
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    const env = { VX_CACHE_DIR: undefined, XDG_CACHE_HOME: `${root}-home` }
    const trees = [root, `${root}-two`, `${root}-three`] as const
    const at = (tree: string): string => path.join(tree, path.relative(root, app))
    const build = async (tree: string): Promise<string[]> => {
      const r = await vx(tree, ['run', 'packages/app#build'], { env })
      expect(r.code, r.text).toBe(0)
      return readdirSync(path.join(at(tree), 'dist'))
    }
    const drop = async (tree: string, dist: boolean): Promise<string[]> => {
      gitIn(tree)('rm', '-q', path.join(at(tree), 'src/two'))
      if (committed) gitIn(tree)('commit', '-q', '-m', 'two goes')
      if (dist) await rm(path.join(at(tree), 'dist'), { recursive: true })
      return build(tree)
    }
    try {
      await build(root)
      gitIn(root)('add', '-A')
      gitIn(root)('commit', '-q', '-m', 'dist')
      for (const t of trees.slice(1)) gitIn(root)('clone', '-q', root, t)
      for (const t of trees) await build(t)
      expect(await drop(trees[1], false)).toEqual(['one.js', 'two.js'])
      expect(await drop(trees[2], true)).toEqual(['one.js'])
      expect(await drop(root, true)).toEqual(['one.js'])
      expect(await build(root)).toEqual(['one.js'])
    } finally {
      for (const d of [...trees.slice(1), `${root}-home`])
        await rm(d, { recursive: true, force: true })
    }
  },
  TIMEOUT,
)

it.each([
  [true, false],
  [true, true],
  [false, false],
  [false, true],
])(
  'a deleted source: once its page is gone from a dist with a .gitkeep, it stays gone (clean: %p, deleted alone: %p)',
  async (clean, alone) => {
    const command = 'mkdir -p dist; for f in src/*; do cp $f dist/$(basename $f).js; done'
    await setUp(`{ build: { exec: { command: ${JSON.stringify(command)} }, inputs: { files: ['src/**'] },
      outputs: { files: ['dist/**'], clean: ${clean} }, cache: true } }`)
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    await mkdir(path.join(app, 'dist'))
    await writeFile(path.join(app, 'dist/.gitkeep'), '')
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'keep')
    await run()
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'dist')
    await src('two', 'v2')
    await run()
    await unlink(path.join(app, 'src/two'))
    if (!alone) await run()
    await rm(path.join(app, alone ? 'dist/two.js' : 'dist'), { recursive: true })
    for (const _ of [1, 2, 3]) {
      await run()
      expect(dist()).toEqual(['.gitkeep', 'one.js'])
    }
  },
  TIMEOUT,
)

// The record lies beside `dist`, where `tsc` keeps it: the tool writes what changed since, and removes no page.
it.each([true, false])(
  'a page deleted with its source stays gone after dist goes, its record beside it (clean: %p)',
  async (clean) => {
    const command =
      'mkdir -p dist; for f in src/*; do grep -qsxF "$f $(cat $f)" rec || cp $f dist/$(basename $f).js; done; for f in src/*; do echo "$f $(cat $f)"; done > rec'
    await setUp(`{ build: { exec: { command: ${JSON.stringify(command)} }, inputs: { files: ['src/**'] },
      outputs: { files: ['dist/**', 'rec'], clean: ${clean} }, cache: true } }`)
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    await src('three', 'v1')
    await run()
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'dist')
    await unlink(path.join(app, 'src/two'))
    await unlink(path.join(app, 'dist/two.js'))
    await run()
    expect(dist()).toEqual(['one.js', 'three.js'])
    await rm(path.join(app, 'dist'), { recursive: true })
    for (const v of ['v2', 'v3']) {
      await src('one', v)
      await run()
      expect(dist()).toEqual(['one.js', 'three.js'])
      expect(holds('one.js')).toBe(v)
    }
  },
  TIMEOUT,
)

it.each([true, false])(
  'a source gone with `git rm` and its page by hand: the page stays gone, and is back with its source (clean: %p)',
  async (clean) => {
    const command =
      'mkdir -p dist; for f in src/*; do grep -qsxF "$f $(cat $f)" dist/.rec || cp $f dist/$(basename $f).js; done; for f in src/*; do echo "$f $(cat $f)"; done > rec.tmp; mv rec.tmp dist/.rec'
    await setUp(`{ build: { exec: { command: ${JSON.stringify(command)} }, inputs: { files: ['src/**'] },
      outputs: { files: ['dist/**'], clean: ${clean} }, cache: true } }`)
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    await run()
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'dist')
    await run()
    gitIn(root)('rm', '-q', path.join(app, 'src/two'))
    await unlink(path.join(app, 'dist/two.js'))
    for (const v of ['v1', 'v2']) {
      await src('one', v)
      await run()
      expect(dist()).toEqual(['.rec', 'one.js'])
    }
    gitIn(root)('checkout', '-q', 'HEAD', '--', path.join(app, 'src/two'))
    await run()
    expect(dist()).toEqual(['.rec', 'one.js', 'two.js'])
  },
  TIMEOUT,
)

it('a page deleted by hand is laid back though the source of another one is gone too', async () => {
  const command =
    'mkdir -p dist; for f in src/*; do grep -qsxF "$f $(cat $f)" dist/.rec || cp $f dist/$(basename $f).js; done; for f in src/*; do echo "$f $(cat $f)"; done > rec.tmp; mv rec.tmp dist/.rec'
  await setUp(`{ build: { exec: { command: ${JSON.stringify(command)} }, inputs: { files: ['src/**'] },
      outputs: { files: ['dist/**'], clean: false }, cache: true } }`)
  await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
  await src('three', 'v1')
  await run()
  gitIn(root)('add', '-A')
  gitIn(root)('commit', '-q', '-m', 'dist')
  await src('one', 'v2')
  await run()
  await unlink(path.join(app, 'src/two'))
  await unlink(path.join(app, 'dist/one.js'))
  for (const _ of [1, 2]) {
    await run()
    expect(dist()).toEqual(['.rec', 'one.js', 'three.js', 'two.js'])
    expect(holds('one.js')).toBe('v2')
  }
})
