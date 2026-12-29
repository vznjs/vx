// A cached step of a shared `dist` copies, joins or renames pages an incremental tool does not write
// again: what follows is saved after an edit, and what holds several pages goes with no single one.
import { readFileSync } from 'node:fs'
import { rename as move, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { build, start } from './helpers/joined-steps.js'
import { app, dist, holds, removeEach, src, TIMEOUT } from './helpers/kept-shared-dist.js'
import { BY, last, lib, rename, step, TYPES } from './helpers/recorded-steps.js'

removeEach()

it(
  'tasks behind a cached copy under a prefix are saved after an edit',
  async () => {
    const cached = (name: string, command: string, after: string): string =>
      step(name, command, '', `dependsOn: ['${after}'], cache: true`).replace(', clean: false', '')
    await start(
      `${step('js', BY('.r/').replace('dist/$b;', 'dist/$b.js;'), "'lib/**'", 'cache: false')},
       ${cached('mv', 'for f in dist/?.js; do [ ! -e $f ] || { cp $f dist/c-$(basename $f .js).cjs; rm $f; }; done', 'js')},
       ${cached('list', 'ls dist > dist/list', 'mv')},
       last: { dependsOn: ['list'], exec: { command: 'mkdir -p out; cat dist/* > out/all' },
         inputs: { files: [] }, outputs: { files: ['out/**'] }, cache: true }`,
    )
    await build('last')
    await lib('x', 'x1')
    await build('last')
    expect(await build('last')).toContain('up-to-date')
    expect(dist()).toEqual(['c-x.cjs', 'c-y.cjs', 'list'])
  },
  TIMEOUT,
)

it.each([
  ['x-all', ''],
  ['all-x', ''],
  ['all-x', 'beside a renamed page'],
])(
  'a bundle named after one of its pages (%s) stays as the source of that one goes %s',
  async (name, beside) => {
    const mv =
      beside === '' ? '' : '[ ! -e dist/z ] || (cat dist/z; echo) > dist/z-1; rm -f dist/z; '
    const bundle = `${mv}f=$(ls -d dist/? 2>/dev/null); [ -z "$f" ] || { cat $f > dist/${name}; rm $f; }`
    await start(
      `${step('js', BY('.r/'), "'lib/**'", 'cache: false')},
       ${step('all', bundle, '', "dependsOn: ['js'], cache: true").replace(', clean: false', '')}`,
    )
    if (beside !== '') await lib('z', 'z0')
    await build('all')
    await rm(path.join(app, 'lib/x'))
    await build('all')
    expect(dist()).toEqual(beside === '' ? [name] : [name, 'z-1'])
  },
  TIMEOUT,
)

it.each([
  ['types before it', 'nothing'],
  ['types before it', 'its script'],
  ['a cached step before it', 'nothing'],
  ['a rename between', 'its script'],
  ['a copy between', 'its script'],
])(
  'behind %s and a cached rename, a task is saved after an edit, but not with old names (%s changed)',
  async (where, what) => {
    const ends = (suffix: string, script: string): string =>
      `for f in dist/?${suffix}; do [ ! -e $f ] || mv $f $f.$(cat src/${script}); done`
    const cached = (name: string, command: string, files: string, after: string): string =>
      step(name, command, files, `dependsOn: [${after}], cache: true`).replace(', clean: false', '')
    const js = (after: string): string =>
      step('js', BY('.r/'), "'lib/**'", `dependsOn: [${after}], cache: false`)
    const steps = (): string => {
      const mv = (suffix: string, after: string): string =>
        cached('mv', ends(suffix, 'end'), "'src/end'", after)
      const before =
        where === 'types before it'
          ? [
              step('types', `mkdir -p dist; ${TYPES}`, "'lib/**'", 'cache: false'),
              js("'types'"),
              mv('', "'js'"),
            ]
          : where.endsWith('between')
            ? [
                js(''),
                step(
                  'm',
                  where === 'a copy between'
                    ? ends('', 'one').replace('mv', 'cp')
                    : ends('', 'one'),
                  "'src/one'",
                  "dependsOn: ['js'], cache: false",
                ),
                mv('.?', "'m'"),
              ]
            : [
                cached('css', 'mkdir -p dist; cp src/one dist/css', "'src/one'", ''),
                js("'css'"),
                mv('', "'js'"),
              ]
      return `${before.join(', ')}, last: { dependsOn: ['mv'], inputs: { files: [] }, cache: true,
        exec: { command: 'mkdir -p out; ls dist > out/list' }, outputs: { files: ['out/**'] } }`
    }
    await start(steps())
    await src('one', 'a')
    await src('end', 'm')
    await build('last')
    await lib('x', 'x1')
    await build('last')
    if (what === 'nothing') {
      expect(await build('last')).toContain('up-to-date')
      return
    }
    await src(where === 'types before it' ? 'end' : 'one', 'b')
    await build('last')
    for (const d of ['dist', '.r', '.rec'])
      await rm(path.join(app, d), { recursive: true, force: true })
    await build('last')
    expect(readFileSync(path.join(app, 'out/list'), 'utf8').trim().split('\n')).toEqual(dist())
  },
  TIMEOUT,
)

it(
  'a shared file named after a renamed page stays as the source of that one goes',
  async () => {
    const split =
      'f=$(ls -d dist/? 2>/dev/null); [ -z "$f" ] || { cat $f > dist/common-x; for g in $f; do mv $g $g.m; done; }'
    await start(
      `${step('js', BY('.r/'), "'lib/**'", 'cache: false')},
       ${step('split', split, '', "dependsOn: ['js'], cache: true").replace(', clean: false', '')}`,
    )
    await build('split')
    await rm(path.join(app, 'lib/x'))
    await build('split')
    expect(dist()).toEqual(['common-x', 'y.m'])
  },
  TIMEOUT,
)

const cached = (name: string, command: string, files: string, after: string): string =>
  step(name, command, files, `dependsOn: [${after}], cache: true`).replace(', clean: false', '')
const keeps = (name: string, command: string, files: string, after: string): string =>
  step(name, command, files, `dependsOn: [${after}], cache: true`)
const plain = (name: string, command: string, files: string, after: string): string =>
  step(name, command, files, `dependsOn: [${after}], cache: false`)

it.each([
  ['a cached step and types', 'nothing'],
  ['two cached steps', 'nothing'],
  ['types and a cached step', 'nothing'],
  ['a minifier', 'nothing'],
  ['a minifier', 'its script'],
  ['a minifier that lists the sources too', 'its script'],
  ['a minifier', 'a tool built before it'],
])(
  'a task behind a cached rename and %s in front of it is saved after an edit, and as built anew (%s changed)',
  async (where, what) => {
    const js = (after: string): string => plain('js', BY('.r/'), "'lib/**'", after)
    const one = cached('one', 'mkdir -p dist; cp src/one dist/one', "'src/one'", '')
    const byTool = what === 'a tool built before it'
    const tool = `tool: { exec: { command: 'mkdir -p bin; cp src/two bin/two' }, inputs: { files: ['src/two'] },
      outputs: { files: ['bin/**'] }, cache: true }`
    const min = `for f in dist/?; do [ ! -e $f ] || grep -q min $f || { cat $f; echo min; cat ${byTool ? 'bin/two' : 'src/one'}; } > .t; [ ! -e .t ] || { mv .t $f; echo map > $f.map; }; done`
    const before = {
      'a cached step and types': [one, plain('types', TYPES, "'lib/**'", "'one'"), js("'types'")],
      'types and a cached step': [
        plain('types', `mkdir -p dist; ${TYPES}`, "'lib/**'", ''),
        cached('one', 'cp src/one dist/one', "'src/one'", "'types'"),
        js("'one'"),
      ],
      'two cached steps': [one, cached('two', 'echo two > dist/two', '', "'one'"), js("'two'")],
      'a minifier': [js(''), tool, plain('min', min, "'src/one'", "'js', 'tool'")],
      'a minifier that lists the sources too': [
        js(''),
        plain('min', min, "'src/**', 'lib/**'", "'js'"),
      ],
    }[where]!
    const mv = cached('mv', rename('$f.m'), '', where.startsWith('a minifier') ? "'min'" : "'js'")
    await start(`${before.join(', ')}, ${mv}, last: { dependsOn: ['mv'], cache: true,
      inputs: { files: [] }, exec: { command: 'mkdir -p out; tail -n +1 dist/* > out/all' },
      outputs: { files: ['out/**'] } }`)
    const read = byTool ? 'two' : 'one'
    await src('two', 'a')
    await src('one', 'a')
    await build('last')
    await lib('x', 'x1')
    await build('last')
    if (what === 'nothing') {
      expect(await build('last')).toContain('up-to-date')
      return
    }
    await src(read, 'b')
    await build('last')
    for (const d of ['dist', '.r']) await rm(path.join(app, d), { recursive: true })
    await build('last')
    expect(holds('y.m')).toContain('b')
    const all = readFileSync(path.join(app, 'out/all'), 'utf8')
    for (const f of dist()) expect(all).toContain(holds(f).trim())
  },
  TIMEOUT,
)

it.each([
  ['x-all', 'mv $g $g.m'],
  ['x-all-9f8e', 'cp $g $g-1a2b; rm $g'],
])(
  'a file made of all pages (%s) stays beside those of one page as the source of its name goes',
  async (shared, each) => {
    const split = `f=$(ls -d dist/? 2>/dev/null); [ -z "$f" ] || { [ -e dist/${shared} ] || cat $f > dist/${shared}; for g in $f; do ${each}; done; }`
    await start(
      `${plain('js', BY('.r/'), "'lib/**'", '')}, ${last(split, 'js').replace('last:', 'split:')}`,
    )
    await build('split')
    await lib('x', 'x1')
    await build('split')
    await rm(path.join(app, 'lib/x'))
    await build('split')
    expect(dist()).toEqual([shared, each.startsWith('mv') ? 'y.m' : 'y-1a2b'])
  },
  TIMEOUT,
)

it(
  'a cached step between types and a compiler is saved after two edits, with a banner behind',
  async () => {
    await start(
      [
        plain('types', `mkdir -p dist; ${TYPES}`, "'lib/**'", ''),
        cached('one', 'cp src/one dist/one', "'src/one'", "'types'"),
        plain('js', BY('.r/'), "'lib/**'", "'one'"),
        plain('ban', 'for f in dist/?; do grep -q ban $f || echo ban >> $f; done', '', "'js'"),
        `last: { dependsOn: ['ban'], cache: true, inputs: { files: [] },
           exec: { command: 'mkdir -p out; cat dist/* > out/all' }, outputs: { files: ['out/**'] } }`,
      ].join(', '),
    )
    await build('last')
    for (const text of ['y1', 'y2']) {
      await build('last')
      await lib('y', text)
      await build('last')
    }
    expect(await build('last')).toContain('up-to-date')
    expect(dist()).toEqual(['one', 'x', 'x.d', 'y', 'y.d'])
  },
  TIMEOUT,
)

it(
  'two cached steps in front of a compiler are saved after an edit that changes both their keys',
  async () => {
    const both = "'src/one', 'src/two'"
    await start(
      [
        keeps('one', 'mkdir -p dist; cp src/one dist/one', both, ''),
        keeps('two', 'cp src/two dist/two', both, "'one'"),
        plain('js', BY('.r/'), "'lib/**'", "'two'"),
        keeps('min', 'for f in dist/?; do grep -q min $f || echo min >> $f; done', '', "'js'"),
        plain('ban', 'for f in dist/?; do grep -q ban $f || echo ban >> $f; done', '', "'min'"),
        `last: { dependsOn: ['ban'], cache: true, inputs: { files: [] },
           exec: { command: 'mkdir -p out; cat dist/* > out/all' }, outputs: { files: ['out/**'] } }`,
      ].join(', '),
    )
    for (let i = 0; i < 2; i++) await build('last')
    await src('one', 'b')
    await build('last')
    expect(await build('last')).toContain('up-to-date')
    expect(dist()).toEqual(['one', 'two', 'x', 'y'])
  },
  TIMEOUT,
)

it(
  "a page that moved from a compiler to a cached step in front of it stays that one's",
  async () => {
    const copy = BY('.q/').replaceAll('lib/', 'src/').replace('dist .r', 'dist .q')
    await start(
      [
        plain('types', `mkdir -p dist; ${TYPES}`, "'lib/**'", ''),
        keeps('one', copy, "'src/**', 'any'", "'types'"),
        plain('js', BY('.r/'), "'lib/**'", "'one'"),
        plain('ban', 'for f in dist/?; do echo ban >> $f; done', '', "'js'"),
        `last: { dependsOn: ['ban'], cache: true, inputs: { files: [] },
           exec: { command: 'mkdir -p out; cat dist/* > out/all' }, outputs: { files: ['out/**'] } }`,
      ].join(', '),
    )
    for (let i = 0; i < 2; i++) await build('last')
    await move(path.join(app, 'lib/y'), path.join(app, 'src/y'))
    await build('last')
    await writeFile(path.join(app, 'any'), 'b')
    await build('last')
    const kept = dist()
    for (const d of ['dist', '.r', '.rec']) await rm(path.join(app, d), { recursive: true })
    await build('last')
    expect(kept).toEqual(expect.arrayContaining(['one', 'two']))
    expect(dist()).toEqual(expect.arrayContaining(['one', 'two']))
  },
  TIMEOUT,
)

const up = `up: { cache: true, exec: { command: 'cat any > up' }, inputs: { files: ['any'] },
  outputs: { files: ['up'] } }`
const all = (after: string): string => `last: { dependsOn: ['${after}'], cache: true,
  inputs: { files: [] }, exec: { command: 'mkdir -p out; cat dist/* > out/all' },
  outputs: { files: ['out/**'] } }`
const end =
  'for f in dist/?; do [ ! -e $f ] || mv $f $f.$(cat dist/one 2>/dev/null || echo m); done'
const over = 'for f in dist/*; do grep -q ban $f || echo ban >> $f; done'
const one = (after: string): string =>
  keeps('one', 'mkdir -p dist; cp src/one dist/one', "'src/one'", after)

it.each([
  ['types and JavaScript', ['x.d', 'x.m', 'y.d', 'y.m']],
  ['a cached step, types and JavaScript', ['one', 'x.d', 'x.m', 'y.d', 'y.m']],
  ['two cached steps, types and JavaScript', ['one', 'two', 'x.d', 'x.m.g', 'y.d', 'y.m.g']],
  ['types, a cached step and JavaScript, a banner behind,', ['one', 'x.d', 'x.m', 'y.d', 'y.m']],
])(
  'with %s and a rename, a task is saved after a task in front changed',
  async (what, files) => {
    const types = (after: string): string =>
      plain('types', `mkdir -p dist; ${TYPES}`, "'lib/**'", after)
    const js = (after: string): string => plain('js', BY('.r/'), "'lib/**'", after)
    const mv = cached('mv', end, '', "'js'")
    const steps = what.startsWith('types and')
      ? [types("'up'"), js("'types'"), mv, all('mv')]
      : what.startsWith('a cached')
        ? [one("'up'"), types("'one'"), js("'types'"), mv, all('mv')]
        : what.startsWith('two')
          ? [
              one("'up'"),
              keeps('two', 'cp src/two dist/two', "'src/two'", "'one'"),
              types("'two'"),
              js("'types'"),
              mv,
              cached('gz', 'for f in dist/?.m; do [ ! -e $f ] || mv $f $f.g; done', '', "'mv'"),
              all('gz'),
            ]
          : [
              types("'up'"),
              one("'types'"),
              js("'one'"),
              mv,
              plain('ban', over, '', "'mv'"),
              all('ban'),
            ]
    await start([up, ...steps].join(', '))
    await src('one', 'm')
    await writeFile(path.join(app, 'any'), 'a')
    await build('last')
    for (const [any, x] of [
      ['a', 'x1'],
      ['b', 'x1'],
      ['c', 'x2'],
    ]) {
      await writeFile(path.join(app, 'any'), any!)
      await lib('x', x!)
      await build('last')
      expect(await build('last')).toContain('up-to-date')
    }
    expect(dist()).toEqual(files)
    if (!what.startsWith('a cached')) return
    // What the step in front wrote names the pages: none of an old name is saved.
    await src('one', 'n')
    await build('last')
    for (const d of ['dist', '.r', '.rec']) await rm(path.join(app, d), { recursive: true })
    await build('last')
    expect(dist()).toEqual(['one', 'x.d', 'x.n', 'y.d', 'y.n'])
    const saved = readFileSync(path.join(app, 'out/all'), 'utf8').trim().split('\n')
    expect(saved).toEqual(dist().map(holds))
  },
  TIMEOUT,
)

it.each([
  ['an uncached rename', plain, 1],
  ['an uncached rename', plain, 2],
  ['a cached rename', cached, 2],
] as const)(
  'types, a cached step, JavaScript, %s and a banner: a task is saved after two edits',
  async (_, how, builds) => {
    const ban = 'for f in dist/*.m; do grep -q ban $f || echo ban >> $f; done'
    await start(
      [
        plain('types', `mkdir -p dist; ${TYPES}`, "'lib/**'", ''),
        one("'types'"),
        plain('js', BY('.r/'), "'lib/**'", "'one'"),
        how('mv', 'for f in dist/?; do [ ! -e $f ] || mv $f $f.m; done', '', "'js'"),
        plain('ban', ban, '', "'mv'"),
        all('ban'),
      ].join(', '),
    )
    for (let i = 0; i < 2; i++) await build('last')
    for (const x of ['x1', 'x2']) {
      await lib('x', x)
      for (let i = 0; i < builds; i++) await build('last')
    }
    expect(await build('last')).toContain('up-to-date')
    expect(dist()).toEqual(['one', 'x.d', 'x.m', 'y.d', 'y.m'])
  },
  TIMEOUT,
)

it(
  'behind cached steps and one that writes a line into every page, a task is saved after an edit',
  async () => {
    const line = 'for f in dist/*; do grep -q line $f || echo line >> $f; done'
    await start(
      [
        plain('types', `mkdir -p dist; ${TYPES}`, "'lib/**'", ''),
        one("'types'"),
        keeps('two', 'cp src/two dist/two', "'src/two'", "'one'"),
        plain('js', BY('.r/'), "'lib/**'", "'two'"),
        keeps('line', line, '', "'js'"),
        plain('ban', 'for f in dist/?; do grep -q ban $f || echo ban >> $f; done', '', "'line'"),
        all('ban'),
      ].join(', '),
    )
    await src('two', 'b')
    for (let i = 0; i < 2; i++) await build('last')
    for (const x of ['x1', 'x2']) {
      await lib('x', x)
      await build('last')
      expect(await build('last')).toContain('up-to-date')
    }
    // An edit undone: the line comes from an older entry.
    await src('two', 'c')
    await build('last')
    await src('two', 'b')
    await build('last')
    await lib('x', 'x3')
    await build('last')
    expect(await build('last')).toContain('up-to-date')
    expect(dist()).toEqual(['one', 'two', 'x', 'x.d', 'y', 'y.d'])
    for (const f of dist()) expect(holds(f)).toContain('line')
  },
  TIMEOUT,
)
