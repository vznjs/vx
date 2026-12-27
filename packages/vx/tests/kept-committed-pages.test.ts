// A `dist` that tasks share or keep and git holds too: single pages, new, deleted
// or put back, stay right beside uncached tasks, a last task and a git stash.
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
import { gitIn } from './helpers/workspace.js'

removeEach()

const PLAIN = (more: string, command: string, cache = true): string =>
  `{ ${more} exec: { command: ${JSON.stringify(command)} }, inputs: { files: ['inc.mjs'] },
     outputs: { files: ['dist/**'] }, cache: ${cache} }`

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

/** Fills a committed `dist`: `js`, the steps in `banners` (not cached), `build`. */
async function committed(banners: readonly string[], last: string): Promise<void> {
  const names = ['js', ...banners, 'build']
  const steps = names.map((name, i) => {
    const command =
      i === 0
        ? 'mkdir -p dist; cp src/* dist/'
        : name === 'build'
          ? last
          : 'for f in dist/*; do echo made >> $f; done'
    return `${name}: { dependsOn: [${i === 0 ? '' : `'${names[i - 1]}'`}],
      exec: { command: '${command}' }, inputs: { files: [${i === 0 ? "'src/**'" : ''}] },
      outputs: { files: ['dist/**'] }, cache: ${!banners.includes(name)} }`
  })
  await setUp(`{ ${steps.join(', ')} }`)
  await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
  await run()
  gitIn(root)('add', '-A')
  gitIn(root)('commit', '-q', '-m', 'dist')
}

it(
  'a formatter behind a banner step not cached is saved after each edit',
  async () => {
    await committed(['banner'], 'for f in dist/*; do cp $f .t; mv .t $f; done')
    for (const text of ['v2', 'v3']) {
      await src('one', text)
      expect(await run()).not.toContain('not saved')
      expect(holds('one')).toBe(`${text}\nmade`)
    }
  },
  TIMEOUT,
)

it.each([[['banner']], [['banner', 'second']]])(
  'a page of the last step that each of %p wrote into is not saved',
  async (banners) => {
    await committed(banners, '[ -e dist/extra ] || echo extra > dist/extra')
    await src('one', 'v2')
    const text = await run()
    expect(text).toContain('not saved')
    for (const name of banners)
      expect(text).toContain(`#${name}: it wrote into packages/app/dist/extra`)
  },
  TIMEOUT,
)
