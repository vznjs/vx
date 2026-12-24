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

const text = (file: string, to: string) => writeFile(path.join(app, file), `${to}\n`)

/** Three tools that fill one committed `dist` in turn, each with a record of its own there. */
async function threeSteps(clean = ', clean: false'): Promise<void> {
  const step = (name: string, after: string): string =>
    `{ ${after} exec: { command: 'sh tool.sh ${name}', retries: 1 }, inputs: { files: ['${name}/**'] },
         outputs: { files: ['dist/**']${clean} }, cache: true }`
  await setUp(
    `{ one: ${step('lib', '')}, two: ${step('css', "dependsOn: ['one'],")}, build: ${step('types', "dependsOn: ['two'],")} }`,
  )
  await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
  await writeFile(
    path.join(app, 'tool.sh'),
    `[ ! -e $1/TYPO ] || exit 1
mkdir -p dist; r=dist/.rec-$1; touch $r
for f in a b c; do
  if [ ! -e $1/$f ]; then rm -f dist/$f.$1
  elif ! grep -qxF "$f $(cat $1/$f)" $r; then cp $1/$f dist/$f.$1; fi
done
n=$(for f in a b c; do [ ! -e $1/$f ] || echo "$f $(cat $1/$f)"; done)
[ "$n" = "$(cat $r)" ] || echo "$n" > $r
[ ! -e once-$1 ] || { rm once-$1; exit 1; }
`,
  )
  for (const dir of ['lib', 'css', 'types']) {
    await mkdir(path.join(app, dir))
    for (const f of ['a', 'b']) await text(`${dir}/${f}`, 'v1')
  }
  await run()
  gitIn(root)('add', '-A')
  gitIn(root)('commit', '-q', '-m', 'dist')
}

it(
  'a page of a last step comes back to a committed dist with its source',
  async () => {
    await threeSteps('')
    await run()
    await rm(path.join(app, 'types/b'))
    await run()
    expect(dist()).not.toContain('b.types')
    await text('types/b', 'v1')
    await text('once-types', '')
    await run()
    expect(holds('b.types')).toBe('v1')
  },
  TIMEOUT,
)

it(
  'a build that fails after the shared committed dist was deleted lays no old page beside the new ones',
  async () => {
    await threeSteps()
    await text('lib/a', 'v2')
    await run()
    await rm(path.join(app, 'dist'), { recursive: true })
    await text('types/a', 'v2')
    await text('types/TYPO', '')
    await run(1)
    await rm(path.join(app, 'types/TYPO'))
    for (let i = 0; i < 2; i++) {
      await run()
      expect(['a.lib', 'a.css', 'a.types', 'b.types'].map(holds)).toEqual(['v2', 'v1', 'v2', 'v1'])
    }
  },
  TIMEOUT,
)

// Its pages lie in the committed `dist` as they should, and the first task's
// entry holds them: with no file of its own, it was saved in no run.
it(
  'a task that finds its pages of a committed dist right is a hit from then on',
  async () => {
    const copy = (f: string) =>
      `exec: { command: 'mkdir -p dist; cmp -s src/${f} dist/${f} || cp src/${f} dist/${f}; echo ran-${f}' }, cache: true, outputs: { files: ['dist/**'] }, inputs: { files: ['src/${f}'] }`
    await setUp(`{ one: { ${copy('one')} }, build: { ${copy('two')}, dependsOn: ['one'] } }`)
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    await mkdir(path.join(app, 'dist'))
    for (const f of ['one', 'two']) await writeFile(path.join(app, 'dist', f), 'v1\n')
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'dist')
    expect(await run()).not.toContain('not saved')
    expect(await run()).not.toContain('↑')
    // CONTROL: the entry with no file of its own stands for no other build.
    await rm(path.join(app, 'dist'), { recursive: true })
    await run()
    expect([dist(), holds('two')]).toEqual([['one', 'two'], 'v1'])
    await src('two', 'v2')
    await run()
    expect(holds('two')).toBe('v2')
    await src('two', 'v1')
    await run()
    expect(holds('two')).toBe('v1')
  },
  TIMEOUT,
)

it(
  'a new page of a folder two kept tasks share stays for the build after that one too',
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
    await writeFile(path.join(app, 'lib/b'), 'v1')
    await run()
    gitIn(root)('stash', '-q', '-u')
    await run()
    gitIn(root)('stash', 'pop', '-q')
    await run()
    await writeFile(path.join(app, 'lib/a'), 'v2')
    await run()
    expect([holds('a.js'), holds('b.js')]).toEqual(['v2', 'v1'])
  },
  TIMEOUT,
)

it(
  'a first task that cleans the folder leaves the pages a popped record names',
  async () => {
    const plain = (name: string, more: string): string =>
      `{ ${more} inputs: { files: ['${name}/**'] }, exec: { command: 'mkdir -p dist && cp ${name}/x dist/${name}' }, outputs: { files: ['dist/**'] }, cache: true }`
    await setUp(`{
      first: ${plain('lib', '')},
      kept: ${task('d', "dependsOn: ['first'], inputs: { files: ['src/**'] },").replaceAll('.rec-d', 'dist/.rec-d')},
      build: ${plain('end', "dependsOn: ['kept'],")},
    }`)
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    for (const f of ['lib/x', 'end/x']) {
      await mkdir(path.dirname(path.join(app, f)))
      await writeFile(path.join(app, f), 'v1')
    }
    await run()
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'dist')
    await src('three', 'v1')
    await run()
    gitIn(root)('stash', '-q', '-u')
    await run()
    gitIn(root)('stash', 'pop', '-q')
    await writeFile(path.join(app, 'lib/x'), 'v2')
    await run()
    expect(dist()).toEqual(['.rec-d', 'end', 'lib', 'one.d', 'three.d', 'two.d'])
  },
  TIMEOUT,
)

it(
  'a source that went with the committed folder brings its page back',
  async () => {
    await setUp(
      `{ build: ${task('js', "inputs: { files: ['src/**'] },").replaceAll('.rec-', 'dist/.rec-')} }`,
    )
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    await run()
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'dist')
    await unlink(path.join(app, 'src/two'))
    await rm(path.join(app, 'dist'), { recursive: true })
    await run()
    expect(dist()).toEqual(['.rec-js', 'one.js'])
    await src('two', 'v1')
    await run()
    expect(dist()).toEqual(['.rec-js', 'one.js', 'two.js'])
  },
  TIMEOUT,
)

it(
  'a task that lists a folder is saved where a build before it removed a page git has',
  async () => {
    await setUp(`{
      gen: { exec: { command: 'cp src/* dist/; rm -f dist/old' }, inputs: { files: ['src/**'] },
        outputs: { files: ['dist/**'], clean: false }, cache: true },
      build: { dependsOn: ['gen'], exec: { command: 'mkdir -p gen; ls dist > gen/list' }, cache: true,
        inputs: { files: [], workspaceFiles: ['packages/app/dist/**'], tasks: [] }, outputs: { files: ['gen/**'] } },
    }`)
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\ngen\n')
    await mkdir(path.join(app, 'dist'))
    for (const f of ['one', 'two', 'old']) await writeFile(path.join(app, 'dist', f), 'v1\n')
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'dist')
    const said = await run()
    expect(said).toContain('it removed')
    expect(said).not.toContain('changed after its key was taken')
  },
  TIMEOUT,
)

for (const clean of ['', ', clean: false'])
  it(
    `a new page of a second step tried again is in a committed dist that was deleted${clean}`,
    async () => {
      await threeSteps(clean)
      await rm(path.join(app, 'dist'), { recursive: true })
      await text('css/c', 'v1')
      await text('once-css', '')
      await run()
      expect(dist().filter((f) => f.endsWith('.css'))).toEqual(['a.css', 'b.css', 'c.css'])
    },
    TIMEOUT,
  )
