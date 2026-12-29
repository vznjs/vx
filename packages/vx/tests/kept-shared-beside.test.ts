// Steps side by side in one `dist`, each with a folder of its own, and a last one over all of it.
import { Database } from 'bun:sqlite'
import { chmodSync, readdirSync, readFileSync } from 'node:fs'
import { rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { build, change, start } from './helpers/joined-steps.js'
import { app, dist, holds, removeEach, root, src, TIMEOUT } from './helpers/kept-shared-dist.js'
import { killedIn, lib, step } from './helpers/recorded-steps.js'
import { vx } from './helpers/vx.js'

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

// Its tool finds the page up to date there, so nothing it writes tells.
it.each([
  ['its command', 'cache: false', 'cache: true'],
  ['a script it names', 'cache: false', 'cache: true'],
  ['its command', 'cache: true', 'cache: false'],
  ['a script it names', 'cache: true', 'cache: true'],
])(
  'a step is not saved without a page whose making moved to it (%s; %s, then %s)',
  async (how, first, second) => {
    const up = (...names: string[]): string =>
      `mkdir -p dist; ${names.map((n) => `cmp -s lib/${n} dist/${n} || cp lib/${n} dist/${n}`).join('; ')}`
    const steps = async (one: string, two: string): Promise<string> => {
      const script = how !== 'its command'
      if (script) await writeFile(path.join(app, 'one.sh'), one)
      if (script) await writeFile(path.join(app, 'two.sh'), two)
      const files = "'lib/**', '*.sh'"
      return [
        step('one', script ? 'sh one.sh' : one, files, first),
        step('two', script ? 'sh two.sh' : two, files, `dependsOn: ['one'], ${second}`),
      ].join(', ')
    }
    const to = first === 'cache: false' ? 'two' : 'one'
    await start('one: { exec: { command: "true" } }')
    for (const f of ['a', 'b']) await lib(f, f)
    await change(
      await steps(up('a', ...(to === 'two' ? ['x'] : [])), up('b', ...(to === 'one' ? ['x'] : []))),
    )
    await build('two')
    // An edit of a source is no other work: saved as ever.
    await lib('a', 'a1')
    expect(await build('two')).not.toContain('not saved')
    await change(
      await steps(up('a', ...(to === 'one' ? ['x'] : [])), up('b', ...(to === 'two' ? ['x'] : []))),
    )
    expect(await build('two')).toContain(`#${to}: it found`)
    expect(await build('two')).toContain(`#${to}: it found`)
    // Once it wrote the page itself it is its own, whatever is edited next.
    await rm(path.join(app, 'dist'), { recursive: true })
    for (const edit of ['', 'x', 'a', 'b']) {
      if (edit !== '') await lib(edit, `${edit}2`)
      expect(await build('two')).not.toContain('not saved')
      expect(readdirSync(path.join(app, 'dist')).toSorted()).toEqual(['a', 'b', 'x'])
    }
    await rm(path.join(app, 'dist'), { recursive: true })
    await build('two')
    expect(readdirSync(path.join(app, 'dist')).toSorted()).toEqual(['a', 'b', 'x'])
  },
  TIMEOUT,
)

// Each word but an edit (`c=`) or `rm` tells which step makes a, b, c and d from there on.
it.each([
  ['cached', 'finds', '2221 1221 c= c='],
  ['cached', 'finds', '1133 1333 rm 1333'],
  ['cached', 'finds', '2311 3311 rm 1311 b= 1321'],
  ['uncached', 'writes', '2331 2321 2121'],
])(
  'a page whose making moves about is never lost (last step %s, each tool %s its pages; %s)',
  async (last, tool, acts) => {
    const pages = ['a', 'b', 'c', 'd']
    const scripts = async (who: string): Promise<void> => {
      for (const [i, name] of ['one', 'two', 'three'].entries()) {
        const its = pages.filter((_, n) => who[n] === String(i + 1))
        const make = (n: string): string =>
          `${tool === 'finds' ? `cmp -s lib/${n} dist/${n} || ` : ''}cp lib/${n} dist/${n}\n`
        await writeFile(path.join(app, `${name}.sh`), `mkdir -p dist\n${its.map(make).join('')}`)
      }
    }
    const all = (name: string, more: string): string =>
      step(name, `sh ${name}.sh`, `'lib/**', '${name}.sh'`, more)
    await start('one: { exec: { command: "true" } }')
    for (const f of pages) await lib(f, f)
    await change(
      [
        all('one', 'cache: true'),
        all('two', "dependsOn: ['one'], cache: true"),
        all('three', `dependsOn: ['two'], cache: ${last === 'cached'}`),
      ].join(', '),
    )
    for (const [n, act] of acts.split(' ').entries()) {
      if (act === 'rm') await rm(path.join(app, 'dist'), { recursive: true })
      else if (act.endsWith('=')) await lib(act[0]!, `${act[0]}${n}`)
      else await scripts(act)
      await build('three')
      expect(readdirSync(path.join(app, 'dist')).toSorted()).toEqual(pages)
    }
  },
  TIMEOUT,
)

it.each(['is renamed', 'changes places with the next'])(
  'a step whose tool finds its pages is saved with them once it %s',
  async (what) => {
    const types = (name: string, after: string): string =>
      step(
        name,
        'mkdir -p dist; for f in a b; do cmp -s lib/$f dist/$f.d || cp lib/$f dist/$f.d; done',
        "'lib/**'",
        `dependsOn: [${after}], cache: true`,
      ).replace('dist/**', what === 'is renamed' ? 'dist/**' : 'dist/*.d')
    const js = (after: string): string =>
      step(
        'js',
        'mkdir -p dist; for f in a b; do cp lib/$f dist/$f.js; done',
        "'lib/**'",
        `dependsOn: [${after}]`,
      )
    const css = step('css', 'echo > dist/s.css', '', "dependsOn: ['js']")
    const all = ['a.d', 'a.js', 'b.d', 'b.js', 's.css']
    const again = async (task: string): Promise<void> => {
      await rm(path.join(app, 'dist'), { recursive: true })
      await build(task)
    }
    await start('one: { exec: { command: "true" } }')
    for (const f of ['a', 'b']) await lib(f, f)
    await change([types('types', ''), js("'types'"), css].join(', '))
    await build('css')
    const renamed = what === 'is renamed'
    if (renamed) await again('css')
    else await lib('a', 'a1')
    if (!renamed) await build('css')
    await change(
      (renamed
        ? [types('dts', ''), js("'dts'"), css]
        : [types('types', "'css'"), js(''), css]
      ).join(', '),
    )
    await build(renamed ? 'css' : 'types')
    await again(renamed ? 'css' : 'types')
    expect(readdirSync(path.join(app, 'dist')).toSorted()).toEqual(all)
  },
  TIMEOUT,
)

it(
  'a step whose script a task writes in the build is not saved without a page that moved to it',
  async () => {
    const up = (n: string): string => `cmp -s lib/${n} dist/${n} || cp lib/${n} dist/${n}`
    const scripts = async (one: string[], two: string[]): Promise<void> => {
      await writeFile(path.join(app, 'one.sh'), `mkdir -p dist\n${one.map(up).join('\n')}\n`)
      await writeFile(path.join(app, 'two.in'), `${two.map(up).join('\n')}\n`)
    }
    await start('one: { exec: { command: "true" } }')
    for (const f of ['a', 'b']) await lib(f, f)
    await scripts(['a', 'b'], [])
    await change(
      [
        step('one', 'sh one.sh', "'lib/**', 'one.sh'", 'cache: true'),
        `gen: { dependsOn: ['one'], exec: { command: 'cp two.in two.sh' }, inputs: { files: ['two.in'] },
          outputs: { files: ['two.sh'] } }`,
        step('two', 'sh two.sh', "'lib/**', 'two.in'", "dependsOn: ['gen'], cache: true"),
      ].join(', '),
    )
    await build('two')
    for (const f of ['a', 'b']) await lib(f, `${f}1`)
    await build('two')
    await scripts(['a'], ['b'])
    expect(await build('two')).toContain('#two: it found')
  },
  TIMEOUT,
)

it(
  'users are saved once dist is deleted after two steps changed places and back',
  async () => {
    const js = (after: string): string =>
      step('js', 'mkdir -p dist; cp lib/a dist/a', "'lib/a'", `dependsOn: [${after}], cache: false`)
    const types = (after: string, cache: boolean): string =>
      step(
        'types',
        'mkdir -p dist; cp lib/b dist/b',
        "'lib/b'",
        `dependsOn: [${after}], cache: ${cache}`,
      )
    const user = (after: string): string => `user: { dependsOn: ['${after}'], cache: true,
      inputs: { files: [] }, exec: { command: 'mkdir -p out; cat dist/* > out/all' }, outputs: { files: ['out/**'] } }`
    await start('one: { exec: { command: "true" } }')
    for (const f of ['a', 'b']) await lib(f, f)
    for (const steps of [
      [js(''), types("'js'", true), user('types')],
      [types('', true), js("'types'"), user('js')],
      [js(''), types("'js'", true), user('types')],
      [js(''), types("'js'", false), user('types')],
    ]) {
      await change(steps.join(', '))
      await build('user')
    }
    await rm(path.join(app, 'dist'), { recursive: true })
    expect(await build('user')).not.toContain('not saved')
  },
  TIMEOUT,
)

it.each([false, true])(
  'a renamed step moved to the end is saved with its pages (the first step renamed too: %p)',
  async (both) => {
    const js = (name: string): string =>
      step(
        name,
        'mkdir -p dist; for f in a b; do cp lib/$f dist/$f.js; done',
        "'lib/**'",
        'cache: false',
      )
    const types = (name: string, after: string): string =>
      step(
        name,
        'mkdir -p dist; for f in a b; do cmp -s lib/$f dist/$f.d || cp lib/$f dist/$f.d; done',
        "'lib/**'",
        `dependsOn: ['${after}'], cache: true`,
      ).replace('dist/**', 'dist/*.d')
    const last = (after: string): string =>
      step('last', 'echo hi > dist/license', '', `dependsOn: ['${after}'], cache: false`)
    await start('one: { exec: { command: "true" } }')
    for (const f of ['a', 'b']) await lib(f, f)
    const first = both ? 'bundle' : 'js'
    for (const steps of [
      [js('js'), types('types', 'js'), last('types')],
      [js(first), types('dts', first), last('dts')],
      [js(first), last(first), types('dts', 'last')],
    ]) {
      await change(steps.join(', '))
      await build(steps[2]!.split(':')[0]!)
    }
    await rm(path.join(app, 'dist'), { recursive: true })
    await build('dts')
    expect(readdirSync(path.join(app, 'dist')).toSorted()).toEqual([
      'a.d',
      'a.js',
      'b.d',
      'b.js',
      'license',
    ])
  },
  TIMEOUT,
)

it(
  'a new step is saved though the first build with it was killed',
  async () => {
    const js = (wait: string): string =>
      step(
        'js',
        `${wait}mkdir -p dist; for f in a b; do cmp -s lib/$f dist/$f || cp lib/$f dist/$f; done`,
        "'lib/**'",
        'cache: false',
      )
    const slow = '[ ! -e hold ] || touch gen; while [ -e hold ]; do sleep 0.02; done; '
    const own = step('own', 'cat src/one > dist/own', "'src/**'", "dependsOn: ['js'], cache: true")
    await start(js(slow))
    for (const f of ['a', 'b']) await lib(f, f)
    await build('js')
    await change([js(slow), own].join(', '))
    await writeFile(path.join(app, 'gen'), '')
    await killedIn('own')
    expect(await build('own')).not.toContain('not saved')
  },
  TIMEOUT,
)

/** As the index of schema `version` leaves it, of a vx that kept no notes. */
async function withoutNotes(version: string): Promise<void> {
  await rm(path.join(root, '.vx', 'cache', 'kept'), { recursive: true })
  const db = new Database(path.join(root, '.vx', 'cache', 'cache.db'))
  db.query("UPDATE schema_meta SET value = ? WHERE key = 'version'").run(version)
  db.close()
}

it.each([
  ['v0.0.670', 'v61', false],
  // CONTROL: with the notes alone lost nothing tells an upgrade from a script split in two.
  ['no older vx', 'v64', true],
])(
  'pages from before the notes go by the config, last built by %s',
  async (_, version, doubted) => {
    const by = (name: string, ext: string, more: string): string =>
      step(
        name,
        `mkdir -p dist; for f in lib/*; do cp $f dist/$(basename $f)${ext}; done`,
        "'lib/**'",
        more,
      )
    await start(
      [
        by('types', '.d', 'cache: false'),
        by('js', '.js', "dependsOn: ['types'], cache: false"),
        `app: { exec: { command: 'cat dist/* > out' }, dependsOn: ['js'], inputs: { files: ['src/**'] },
           outputs: { files: ['out'] }, cache: true }`,
      ].join(', '),
    )
    await build('app')
    await withoutNotes(version)
    for (const text of ['one', 'two', 'three']) {
      await lib('x', text)
      expect((await build('app')).includes('not saved')).toBe(doubted)
    }
  },
  TIMEOUT,
)

it(
  'a step split off after the upgrade is in doubt over pages from before the notes',
  async () => {
    const lazy = (ext: string): string =>
      `for f in lib/*; do t=dist/$(basename $f)${ext}; cmp -s $f $t || cp $f $t; done`
    const both = `mkdir -p dist; ${lazy('.d')}; ${lazy('.js')}`
    const js = (command: string): string => step('js', command, "'lib/**'", 'cache: false')
    const last = step('last', 'echo hi > dist/license', '', "dependsOn: ['js'], cache: false")
    await start([js(both), last].join(', '))
    await build('last')
    await withoutNotes('v61')
    await build('last')
    const types = step('types', lazy('.d'), "'lib/**'", "dependsOn: ['last'], cache: true")
    await change([js(`mkdir -p dist; ${lazy('.js')}`), types, last].join(', '))
    await lib('x', 'x1')
    expect(await build('types')).toContain('not saved')
  },
  TIMEOUT,
)

it.each([
  ['', () => {}],
  // Their change time is new then, as in a `dist` a CI job unpacks.
  [', their modes changed since', (f: string) => chmodSync(f, 0o600)],
])(
  'a step that leaves pages from before the notes alone is not saved without them%s',
  async (_, change) => {
    const types = step(
      'types',
      'mkdir -p dist; [ -e dist/info ] || echo i > dist/info; cmp -s lib/x dist/x.d || cp lib/x dist/x.d',
      "'lib/**'",
      'cache: true',
    )
    const js = step('js', 'cp lib/x dist/x', "'lib/**'", "dependsOn: ['types'], cache: false")
    await start([types, js].join(', '))
    await build('js')
    await withoutNotes('v61')
    // No hit: another vx has other keys.
    await build('js', '--force')
    for (const f of dist()) change(path.join(app, 'dist', f))
    await lib('x', 'x1')
    expect(await build('js')).toContain('not saved')
    await rm(path.join(app, 'dist'), { recursive: true })
    await build('js')
    expect(readdirSync(path.join(app, 'dist')).toSorted()).toEqual(['info', 'x', 'x.d'])
  },
  TIMEOUT,
)

it(
  'two cached steps that change places leave the pages from before the notes there',
  async () => {
    const js = 'mkdir -p dist; for f in lib/*; do cp $f dist/${f#lib/}; done'
    // Writes only what changed, and its record with it.
    const types =
      'mkdir -p dist; for f in lib/*; do n=${f#lib/}; grep -qx "$(cat $f)" dist/info 2>/dev/null || { cp $f dist/$n.d; cat $f >> dist/info; }; done'
    const steps = (first: string, last: string): string => {
      const by: Record<string, string> = { js, types }
      return [
        step(first, by[first]!, "'lib/**'", 'cache: true'),
        step(last, by[last]!, "'lib/**'", `dependsOn: ['${first}'], cache: true`),
      ].join(', ')
    }
    await start(steps('js', 'types'))
    await lib('y', 'y0')
    await build('types')
    await withoutNotes('v61')
    await lib('y', 'y1')
    await build('types')
    await change(steps('types', 'js'))
    await build('js')
    expect(dist()).toEqual(['info', 'x', 'x.d', 'y', 'y.d'])
    await lib('y', 'y2')
    await build('js')
    await rm(path.join(app, 'dist'), { recursive: true })
    await build('js')
    expect(dist()).toEqual(['info', 'x', 'x.d', 'y', 'y.d'])
  },
  TIMEOUT,
)

it.each([
  ['the first step', false],
  // `dist` came from the cache before.
  ['a step in the middle', true],
])(
  'a page whose making moves to an uncached compiler stays, copied till then by %s',
  async (_, middle) => {
    const names = middle ? ['js', 'copy', 'types'] : ['copy', 'js', 'types']
    const task = (name: string, cached: boolean): string => {
      const above = names[names.indexOf(name) - 1]
      return `${name}: { exec: { command: 'sh ${name}.sh' }, inputs: { files: ['lib/**', '${name}.sh'] },
         outputs: { files: ['dist/**'], clean: false }, cache: ${cached},
         ${above === undefined ? '' : `dependsOn: ['${above}']`} }`
    }
    const scripts = async (copied: string, compiled: string): Promise<void> => {
      const by = {
        copy: `mkdir -p dist; for f in ${copied}; do cp lib/$f.d dist/; done`,
        js: 'mkdir -p dist; cp lib/z dist/z.js',
        // Its record says what it wrote: a page that goes later is not written again.
        types: `for f in ${compiled}; do grep -qx "$f $(cat lib/$f)" dist/info 2>/dev/null || { cp lib/$f dist/$f.d; echo "$f $(cat lib/$f)" >> dist/info; }; done`,
      }
      for (const [name, text] of Object.entries(by))
        await writeFile(path.join(app, `${name}.sh`), text)
    }
    const use = `use: { exec: { command: 'mkdir -p out; ls dist > out/list' }, inputs: { files: [] },
         outputs: { files: ['out/**'] }, cache: true, dependsOn: ['types'] }`
    await start([...names.map((n) => task(n, n !== 'types')), use].join(', '))
    const all = async (): Promise<void> => {
      const r = await vx(root, ['run', 'use', '--all'])
      expect(r.code, r.text).toBe(0)
      expect(dist()).toEqual(['info', 'x.d', 'y.d', 'z.d', 'z.js'])
    }
    await scripts('x y', 'z')
    for (const f of ['x', 'y']) await rm(path.join(app, 'lib', f), { force: true })
    for (const f of ['x.d', 'y.d', 'z']) await lib(f, 'same')
    await all()
    if (middle) {
      await rm(path.join(app, 'dist'), { recursive: true })
      await all()
    }
    await scripts('y', 'x z')
    await rm(path.join(app, 'lib', 'x.d'))
    await lib('x', 'same')
    await all()
    await all()
    await lib('z', 'z1')
    await all()
  },
  TIMEOUT,
)

it(
  'a page whose making moves up from one uncached compiler to another stays',
  async () => {
    const task = (name: string, more: string): string =>
      `${name}: { exec: { command: 'sh ${name}.sh' }, inputs: { files: ['lib/**', '*.sh'] },
         outputs: { files: ['dist/**'], clean: false }, ${more} }`
    // Each writes only what its record does not tell of.
    const compiles = (name: string, files: string): Promise<void> =>
      writeFile(
        path.join(app, `${name}.sh`),
        `for f in ${files}; do grep -qx "$f $(cat lib/$f)" dist/${name} 2>/dev/null || { cp lib/$f dist/$f.d; echo "$f $(cat lib/$f)" >> dist/${name}; }; done`,
      )
    await start(
      [
        task('js', 'cache: true'),
        task('one', "dependsOn: ['js'], cache: false"),
        task('two', "dependsOn: ['one'], cache: false"),
      ].join(', '),
    )
    await writeFile(path.join(app, 'js.sh'), 'mkdir -p dist; cp lib/z dist/')
    await lib('z', 'z0')
    await compiles('one', 'z')
    await compiles('two', 'x y')
    await build('two')
    const all = ['one', 'two', 'x.d', 'y.d', 'z', 'z.d']
    expect(dist()).toEqual(all)
    await compiles('one', 'z x')
    await compiles('two', 'y')
    await build('two')
    for (let i = 0; i < 2; i++) {
      await build('two')
      expect(dist()).toEqual(all)
    }
  },
  TIMEOUT,
)
