// A cached step of a shared `dist` copies, joins or renames pages an incremental tool does not write
// again: what follows is saved after an edit, and what holds several pages goes with no single one.
import { readFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { build, start } from './helpers/joined-steps.js'
import { app, dist, removeEach, src, TIMEOUT } from './helpers/kept-shared-dist.js'
import { BY, lib, step, TYPES } from './helpers/recorded-steps.js'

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
