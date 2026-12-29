// Steps side by side in one `dist`, each with a folder of its own, and a last one over all of it.
import { readdirSync, readFileSync } from 'node:fs'
import { rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { build, start } from './helpers/joined-steps.js'
import { app, holds, removeEach, src, TIMEOUT } from './helpers/kept-shared-dist.js'
import { killedIn, lib, step } from './helpers/recorded-steps.js'

removeEach()

it.each([
  ['an uncached one', 'cache: false'],
  ['a cached one', 'cache: true'],
])(
  'a step after one of two compilers side by side takes no page of the other, %s',
  async (_, esm) => {
    const by = (to: string): string =>
      `mkdir -p dist/${to} .${to}; for f in lib/*; do b=$(basename $f); cmp -s $f .${to}/$b || { cp $f dist/${to}/$b; cp $f .${to}/; }; done`
    const task = (name: string, command: string, files: string, out: string, more: string) =>
      `${name}: { exec: { command: '${command}' }, inputs: { files: [${files}] },
         outputs: { files: [${out}], clean: false }, ${more} }`
    await start(
      [
        task('cjs', by('cjs'), "'lib/**'", "'dist/cjs/**', '.cjs/**'", 'cache: true'),
        task(
          'esm',
          by('esm'),
          "'lib/**'",
          `'dist/esm/**'${esm.includes('true') ? ", '.esm/**'" : ''}`,
          esm,
        ),
        task(
          'ren',
          'for f in dist/cjs/?; do [ ! -e $f ] || mv $f $f.c; done',
          '',
          "'dist/cjs/**'",
          "dependsOn: ['cjs'], cache: false",
        ),
        `ban: { cache: true, dependsOn: ['esm', 'ren'], inputs: { files: [] },
           exec: { command: 'for f in dist/*/*; do grep -q ban $f || echo ban >> $f; done' },
           outputs: { files: ['dist/**'] } }`,
      ].join(', '),
    )
    const pages = (...names: string[]): string[] => [
      ...names.map((n) => `cjs/${n}.c`),
      ...names.map((n) => `esm/${n}`),
    ]
    const here = (): string[] =>
      ['cjs', 'esm'].flatMap((d) =>
        readdirSync(path.join(app, 'dist', d))
          .sort()
          .map((f) => `${d}/${f}`),
      )
    for (const alone of ['ren', 'cjs', 'esm']) {
      await build('ban')
      expect(here()).toEqual(pages('x', 'y'))
      await build(alone)
      await build('ban')
      expect(here()).toEqual(pages('x', 'y'))
    }
    await lib('x', 'x1')
    await build('ban')
    expect(here()).toEqual(pages('x', 'y'))
    for (const f of here()) expect(holds(f)).toContain('ban')
    expect(holds('esm/x')).toContain('x1')
  },
  TIMEOUT,
)

// It clears its own, and may be writing them as the other step starts: with each page and the
// folder removed under it, the build failed now and then.
it(
  'a step after one of two compilers side by side leaves alone what the other clears itself',
  async () => {
    await start(`
      cjs: { cache: true, inputs: { files: ['lib/**'] }, outputs: { files: ['dist/cjs/**'] },
        exec: { command: 'mkdir -p dist/cjs; cp lib/* dist/cjs/' } },
      esm: { inputs: { files: ['lib/**'] }, outputs: { files: ['dist/esm/**'] },
        exec: { command: 'mkdir -p dist/esm; cp lib/* dist/esm/' } },
      pkg: { dependsOn: ['cjs'], inputs: { files: [] }, outputs: { files: ['dist/cjs/**'], clean: false },
        exec: { command: 'echo {} > dist/cjs/package.json' } },
      ban: { cache: true, dependsOn: ['esm', 'pkg'], inputs: { files: [] }, outputs: { files: ['dist/**'] },
        exec: { command: 'for f in dist/esm/?; do echo ban >> $f; cp $f $f.gz; done' } }`)
    const esm = (): string[] => readdirSync(path.join(app, 'dist/esm')).sort()
    await build('ban')
    expect(esm()).toEqual(['x', 'x.gz', 'y', 'y.gz'])
    await build('pkg')
    expect(esm()).toEqual(['x', 'x.gz', 'y', 'y.gz'])
    await rm(path.join(app, 'lib/y'))
    await build('ban')
    expect(esm()).toEqual(['x', 'x.gz'])
  },
  TIMEOUT,
)

it(
  'a step of the line still finds nothing there that a step after it left',
  async () => {
    await start(`
      cjs: { inputs: { files: ['lib/**'] }, outputs: { files: ['dist/**'], clean: false },
        exec: { command: 'mkdir -p dist; for f in x y; do [ -e dist/$f ] || cp lib/$f dist/; done' } },
      list: { cache: true, dependsOn: ['cjs'], inputs: { files: ['src/**'] }, outputs: { files: ['dist/list'] },
        exec: { command: 'ls dist > .l; mv .l dist/list' } },
      gz: { cache: true, dependsOn: ['list'], inputs: { files: [] }, outputs: { files: ['dist/*.gz'] },
        exec: { command: 'for f in x y; do cp dist/$f dist/$f.gz; done' } },
      ban: { cache: true, dependsOn: ['gz'], inputs: { files: [] }, outputs: { files: ['dist/**'] },
        exec: { command: 'for f in dist/*; do echo ban >> $f; done; cp dist/x dist/all.gz' } }`)
    await build('ban')
    expect(holds('list')).toBe('x\ny\nban')
    await src('one', 'b1')
    await build('ban')
    expect(holds('list')).toBe('x\ny\nban')
  },
  TIMEOUT,
)

it.each([
  ['right behind', 'js'],
  ['two steps behind', 'mid'],
])(
  'a task that needs the bundler alone is saved, though uncached types behind it end while it runs (%s)',
  async (_, after) => {
    const wait = 'n=0; while [ ! -e typed ] && [ $n -lt 500 ]; do sleep 0.02; n=$((n+1)); done'
    await start(
      [
        step(
          'js',
          'mkdir -p dist; for f in lib/*; do cp $f dist/; done',
          "'lib/**'",
          'cache: true',
        ).replace("'dist/**'], clean: false", "'dist/?']"),
        ...(after === 'mid'
          ? [step('mid', 'echo m > dist/mid', "'lib/**'", "dependsOn: ['js'], cache: true")]
          : []),
        step(
          'types',
          'for f in lib/*; do cp $f dist/$(basename $f).d; done; touch typed',
          "'lib/**'",
          `dependsOn: ['${after}'], cache: false`,
        ),
        step(
          'user',
          `${wait}; sleep 0.4; cat dist/x > out`,
          '',
          "dependsOn: ['js'], cache: true",
        ).replace("'dist/**'], clean: false", "'out']"),
        "all: { dependsOn: ['types', 'user'] }",
      ].join(', '),
    )
    for (const n of [1, 2]) {
      await lib('x', `x${n}`)
      await rm(path.join(app, 'typed'), { force: true })
      expect(await build('all')).not.toContain('not saved')
    }
  },
  TIMEOUT,
)

it.each(['cache: false', 'cache: true'])(
  'a task that needs the bundler alone is saved after Ctrl-C in the types behind it (types %s)',
  async (cache) => {
    await start(
      [
        step(
          'js',
          'mkdir -p dist; for f in lib/*; do cp $f dist/; done',
          "'lib/**'",
          'cache: true',
        ).replace("'dist/**'], clean: false", "'dist/?']"),
        step(
          'types',
          '[ ! -e hold ] || { touch gen; while [ -e hold ]; do sleep 0.02; done; }; for f in lib/*; do cp $f dist/$(basename $f).d; done; touch typed',
          "'lib/**'",
          `dependsOn: ['js'], ${cache}`,
        ),
        step(
          'user',
          'n=0; while [ ! -e typed ] && [ $n -lt 500 ]; do sleep 0.02; n=$((n+1)); done; sleep 0.4; cat dist/x > out',
          '',
          "dependsOn: ['js'], cache: true",
        ).replace("'dist/**'], clean: false", "'out']"),
        "all: { dependsOn: ['types', 'user'] }",
      ].join(', '),
    )
    await build('all')
    await lib('x', 'x1')
    await writeFile(path.join(app, 'gen'), '')
    await killedIn('all', 'SIGINT')
    await rm(path.join(app, 'typed'), { force: true })
    expect(await build('all')).not.toContain('not saved')
    expect(readFileSync(path.join(app, 'out'), 'utf8')).toContain('x1')
  },
  TIMEOUT,
)

it.each([
  ['a cached step in between', "dependsOn: ['min'], cache: true"],
  ['an uncached task on a step in between', "dependsOn: ['show'], cache: true"],
])(
  'a task that needs %s is saved, though uncached types behind it end while it runs',
  async (_, needs) => {
    await start(
      [
        step(
          'js',
          'mkdir -p dist; for f in lib/*; do cp $f dist/; done',
          "'lib/**'",
          'cache: true',
        ).replace("'dist/**'], clean: false", "'dist/?']"),
        step(
          'min',
          'for f in lib/*; do cp $f dist/$(basename $f).min; done',
          "'lib/**'",
          "dependsOn: ['js'], cache: true",
        ),
        "show: { dependsOn: ['min'], cache: false, inputs: { files: ['lib/**'] }, exec: { command: 'cat dist/x.min' } }",
        step(
          'types',
          'for f in lib/*; do cp $f dist/$(basename $f).d; done; touch typed',
          "'lib/**'",
          "dependsOn: ['min'], cache: false",
        ),
        step(
          'user',
          'n=0; while [ ! -e typed ] && [ $n -lt 500 ]; do sleep 0.02; n=$((n+1)); done; sleep 0.4; cat dist/x.min > out',
          '',
          needs,
        ).replace("'dist/**'], clean: false", "'out']"),
        "all: { dependsOn: ['types', 'user'] }",
      ].join(', '),
    )
    for (const n of [1, 2]) {
      await lib('x', `x${n}`)
      await rm(path.join(app, 'typed'), { force: true })
      expect(await build('all')).not.toContain('not saved')
    }
  },
  TIMEOUT,
)
