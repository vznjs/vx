// A `dist` that git holds and its task keeps, with a tool's record in it or
// beside it: a page follows its source away, and takes no other page along.
import { readdirSync } from 'node:fs'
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
  TIMEOUT,
} from './helpers/kept-shared-dist.js'
import { vx } from './helpers/vx.js'
import { gitIn } from './helpers/workspace.js'

removeEach()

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
      return readdirSync(path.join(at(tree), 'dist')).toSorted()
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

const RECORDED = `{ build: { exec: { command: ${JSON.stringify(
  'mkdir -p dist; for f in src/*; do grep -qsxF "$f $(cat $f)" dist/.rec || cp $f dist/$(basename $f).js; done; for f in src/*; do echo "$f $(cat $f)"; done > rec.tmp; mv rec.tmp dist/.rec',
)} }, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'], clean: false }, cache: true } }`

it.each([
  ['deleted by hand, its source still there', ['one.js', 'two.js'], ['new.js']],
  ['deleted with its source, the deletion staged', ['two.js'], ['new.js']],
] as const)(
  'a page %s takes no new page beside it along',
  async (how, before, after) => {
    await setUp(RECORDED)
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    await run()
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'dist')
    if (how.includes('staged'))
      gitIn(root)('rm', '-q', 'packages/app/src/one', 'packages/app/dist/one.js')
    await src('new', 'v1')
    await run()
    expect(dist()).toEqual(expect.arrayContaining(['.rec', 'new.js', ...before]))
    if (how.includes('staged')) {
      gitIn(root)('stash', '-q', '-u')
      await run()
      gitIn(root)('stash', 'pop', '-q', '--index')
    } else await unlink(path.join(app, 'dist/one.js'))
    for (const _ of [1, 2]) {
      await run()
      expect(dist()).toEqual(expect.arrayContaining([...after, 'two.js']))
    }
  },
  TIMEOUT,
)

it(
  'a page deleted by hand is built again where git ignores the record beside it',
  async () => {
    await setUp(RECORDED)
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n.rec\n')
    await run()
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'dist')
    await src('one', 'v2')
    await src('new', 'v1')
    await run()
    await unlink(path.join(app, 'dist/two.js'))
    for (const _ of [1, 2]) {
      await run()
      expect(dist()).toEqual(['.rec', 'new.js', 'one.js', 'two.js'])
    }
  },
  TIMEOUT,
)
