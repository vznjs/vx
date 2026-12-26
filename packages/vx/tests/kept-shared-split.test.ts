// Steps that fill one `dist`, where one was split in two or vx forgot: what is built on it.
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { app, dist, removeEach, root, setUp, src, TIMEOUT } from './helpers/kept-shared-dist.js'
import { gitIn } from './helpers/workspace.js'
import { vx } from './helpers/vx.js'

removeEach()

const COMPILE =
  'mkdir -p dist; for f in lib/*; do cmp -s $f dist/$(basename $f) || cp $f dist/; done; for f in dist/?; do [ -e lib/$(basename $f) ] || rm -f $f; done'
const GZIP = 'for f in dist/?; do [ $f.gz -nt $f ] || cat $f src/one > $f.gz; done'
const js = (command: string): string => `js: { exec: { command: '${command}' },
  inputs: { files: ['lib/**', 'src/**'] }, outputs: { files: ['dist/**'], clean: false } }`
const gz = `gz: { dependsOn: ['js'], exec: { command: '${GZIP}' },
  inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true }`

async function start(tasks: string): Promise<void> {
  await setUp(tasks)
  await mkdir(path.join(app, 'lib'))
  for (const f of ['x', 'y']) await writeFile(path.join(app, 'lib', f), `${f}0\n`)
  await src('one', 'b0')
}
async function build(task: string): Promise<string> {
  const r = await vx(root, ['run', `packages/app#${task}`])
  expect(r.code, r.text).toBe(0)
  return r.text
}

it(
  'what is built on pages nothing tells the maker of is not saved',
  async () => {
    await start(`{ ${js(COMPILE)}, ${gz}, use: { dependsOn: ['gz'], exec: { command: 'mkdir -p out; ls dist > out/all' },
      inputs: { files: ['src/**'] }, outputs: { files: ['out/**'] }, cache: true } }`)
    await build('use')
    await rm(path.join(root, '.vx/cache'), { recursive: true })
    await rm(path.join(app, 'lib/y'))
    expect(await build('use')).toContain('2 not saved')
    await rm(path.join(app, 'dist'), { recursive: true })
    await build('use')
    expect(dist()).toEqual(['x', 'x.gz'])
    expect(await readFile(path.join(app, 'out/all'), 'utf8')).toBe('x\nx.gz\n')
  },
  TIMEOUT,
)

it(
  'an uncached step made two before a third: an old page is not saved as the third’s or the second’s',
  async () => {
    const last = (
      on: string,
    ): string => `last: { dependsOn: ['${on}'], exec: { command: 'cat src/two > dist/index' },
      inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true }`
    const one = `{ ${js(`${COMPILE}; ${GZIP}`)}, ${last('js')} }`
    await start(one)
    await build('last')
    await build('last')
    const config = path.join(app, 'vx.config.mjs')
    const was = await readFile(config, 'utf8')
    await writeFile(
      config,
      was.replace(one, () => `{ ${js(COMPILE)}, ${gz}, ${last('gz')} }`),
    )
    expect((await vx(root, ['lock'])).code).toBe(0)
    await rm(path.join(app, 'lib/y'))
    expect(await build('last')).toContain('2 not saved')
    await rm(path.join(app, 'dist'), { recursive: true })
    for (let i = 0; i < 2; i++) {
      expect(await build('last')).not.toContain('not saved')
      expect(dist()).toEqual(['index', 'x', 'x.gz'])
    }
  },
  TIMEOUT,
)

const use = `use: { dependsOn: ['gz'], exec: { command: 'mkdir -p out; ls dist > out/all' },
  inputs: { files: ['src/**'] }, outputs: { files: ['out/**'] }, cache: true }`

it(
  'nor what is built on them behind an uncached task, and what is built on known ones is',
  async () => {
    const inner = `mkdir -p dist/js; for f in lib/*; do cmp -s $f dist/js/$(basename $f) || cp $f dist/js/; done; for f in dist/js/*; do [ -e lib/$(basename $f) ] || rm -f $f; done`
    const zip = 'for f in dist/js/*; do cat $f src/one > dist/$(basename $f).gz; done'
    await start(`{ ${js(inner).replace('dist/**', 'dist/js/**')},
      ${gz.replace(GZIP, () => zip).replace(', cache: true', '')}, ${use} }`)
    for (const text of ['b1', 'b2', 'b3']) {
      await src('one', text)
      expect(await build('use')).not.toContain('not saved')
    }
    await rm(path.join(root, '.vx/cache'), { recursive: true })
    await rm(path.join(app, 'lib/y'))
    expect(await build('use')).toContain('nothing built on it is saved')
    await rm(path.join(app, 'dist'), { recursive: true })
    await build('use')
    expect(await readFile(path.join(app, 'out/all'), 'utf8')).toBe('js\nx.gz\n')
  },
  TIMEOUT,
)

it(
  'an uncached step cut short in one build and joined by the second half in the next',
  async () => {
    const one = js(`${COMPILE}; ${GZIP}`)
    const all = (first: string, more: string): string =>
      `{ ${first}, ${more}last: { dependsOn: ['${more === '' ? 'js' : 'gz'}'], exec: { command: 'cat src/two > dist/index' },
      inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true } }`
    await start(all(one, ''))
    await build('last')
    const config = path.join(app, 'vx.config.mjs')
    const was = await readFile(config, 'utf8')
    const change = async (to: string): Promise<void> => {
      await writeFile(
        config,
        was.replace(all(one, ''), () => to),
      )
      expect((await vx(root, ['lock'])).code).toBe(0)
    }
    await change(all(js(COMPILE), ''))
    await build('last')
    await build('last')
    await change(all(js(COMPILE), `${gz}, `))
    await rm(path.join(app, 'lib/y'))
    expect(await build('last')).toContain('2 not saved')
    await rm(path.join(app, 'dist'), { recursive: true })
    for (let i = 0; i < 2; i++) {
      expect(await build('last')).not.toContain('not saved')
      expect(dist()).toEqual(['index', 'x', 'x.gz'])
    }
  },
  TIMEOUT,
)

it(
  'an uncached step made two uncached ones: what is built on an old page is not saved',
  async () => {
    const one = `{ ${js(`${COMPILE}; ${GZIP}`)}, ${use.replace("'gz'", "'js'")} }`
    await start(one)
    // One git holds is no task's to tell, and stays when the pages are deleted.
    await mkdir(path.join(app, 'dist'))
    await writeFile(path.join(app, 'dist/.gitkeep'), '')
    gitIn(root)('add', '-f', 'packages/app/dist/.gitkeep')
    gitIn(root)('commit', '-q', '-m', 'keep')
    await build('use')
    const config = path.join(app, 'vx.config.mjs')
    const was = await readFile(config, 'utf8')
    await writeFile(
      config,
      was.replace(one, () => `{ ${js(COMPILE)}, ${gz.replace(', cache: true', '')}, ${use} }`),
    )
    expect((await vx(root, ['lock'])).code).toBe(0)
    await rm(path.join(app, 'lib/y'))
    for (const text of ['b0', 'b1']) {
      await src('one', text)
      expect(await build('use')).toContain('nothing built on it is saved')
    }
    for (const f of dist()) if (f !== '.gitkeep') await rm(path.join(app, 'dist', f))
    for (const text of ['b0', 'b1', 'b2']) {
      await src('one', text)
      expect(await build('use')).not.toContain('saved')
      expect(await readFile(path.join(app, 'out/all'), 'utf8')).toBe('x\nx.gz\n')
    }
  },
  TIMEOUT,
)

it.each([undefined, 'a page that came at once', 'behind a cached step'])(
  'a step made two inside the script it runs, its command line unchanged: %s',
  async (how) => {
    const cached = how === 'behind a cached step'
    const first = js('sh src/build.sh').replace(/ }$/, cached ? ', cache: true }' : ' }')
    await start(`{ ${first} }`)
    const script = path.join(app, 'src/build.sh')
    await writeFile(script, `${COMPILE}; ${GZIP}`)
    await build('js')
    await build('js')
    const config = path.join(app, 'vx.config.mjs')
    const was = await readFile(config, 'utf8')
    await writeFile(
      config,
      was.replace(`{ ${first} }`, () => `{ ${first}, ${gz} }`),
    )
    expect((await vx(root, ['lock'])).code).toBe(0)
    await writeFile(script, COMPILE)
    // A page that came in the same run: those of the others lie there still, unsaved.
    if (how !== undefined) await writeFile(path.join(app, 'lib/z'), 'z0\n')
    else await src('one', 'b1')
    expect(await build('gz')).toContain(cached ? '2 not saved' : '1 not saved')
    await rm(path.join(app, 'lib/y'))
    expect(await build('gz')).toContain(cached ? '2 not saved' : '1 not saved')
    await rm(path.join(app, 'dist'), { recursive: true })
    for (let i = 0; i < 2; i++) {
      expect(await build('gz')).not.toContain('not saved')
      expect(dist()).toEqual(how === undefined ? ['x', 'x.gz'] : ['x', 'x.gz', 'z', 'z.gz'])
    }
  },
  TIMEOUT,
)

it(
  'a step behind one that keeps its outputs is saved at once in a fresh checkout',
  async () => {
    const own = (name: string, on: string, more: string): string =>
      `${name}: { dependsOn: ['${on}'], exec: { command: 'cat src/one > dist/${name}' },
        inputs: { files: ['src/**'] }, outputs: { files: ['dist/**']${more} }`
    const mid = own('mid', 'js', ', clean: false }')
    await start(`{ ${js(COMPILE)}, ${mid}, ${own('last', 'mid', ' }, cache: true')} }`)
    expect(await build('last')).not.toContain('not saved')
    await rm(path.join(app, 'dist'), { recursive: true })
    await build('last')
    expect(dist()).toEqual(['last', 'mid', 'x', 'y'])
  },
  TIMEOUT,
)

it(
  'a page of the last step, written while both were one step, is not left out of its entry',
  async () => {
    const page = 'cmp -s src/two dist/index || cp src/two dist/index'
    const first = js(COMPILE)
    const two = `{ ${first}, index: { dependsOn: ['js'], exec: { command: '${page}' },
      inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'], clean: false }, cache: true } }`
    await start(two)
    await build('index')
    const config = path.join(app, 'vx.config.mjs')
    const was = await readFile(config, 'utf8')
    const change = async (text: string): Promise<void> => {
      await writeFile(config, text)
      expect((await vx(root, ['lock'])).code).toBe(0)
    }
    await change(was.replace(two, () => `{ ${js(`${COMPILE}; ${page}`)} }`))
    await rm(path.join(app, 'dist'), { recursive: true })
    await build('js')
    await change(was)
    await src('one', 'b1')
    expect(await build('index')).toContain('1 not saved')
    for (let i = 0; i < 3; i++) {
      await rm(path.join(app, 'dist'), { recursive: true })
      expect(await build('index')).not.toContain('not saved')
      expect(dist()).toEqual(['index', 'x', 'y'])
    }
    // Written again by the last step itself, the page is known for its own.
    await change(was.replace(two, () => `{ ${js(`${COMPILE}; ${page}`)} }`))
    await rm(path.join(app, 'dist'), { recursive: true })
    await build('js')
    await change(was)
    await src('two', 'c1')
    expect(await build('index')).not.toContain('not saved')
    await src('one', 'b2')
    expect(await build('index')).not.toContain('not saved')
  },
  TIMEOUT,
)

it(
  'a cached step is saved while the new one behind it is not asked for',
  async () => {
    const first = js(COMPILE).replace(/ }$/, ', cache: true }')
    await start(`{ ${first} }`)
    await build('js')
    const config = path.join(app, 'vx.config.mjs')
    const was = await readFile(config, 'utf8')
    await writeFile(
      config,
      was.replace(`{ ${first} }`, () => `{ ${first}, ${gz} }`),
    )
    expect((await vx(root, ['lock'])).code).toBe(0)
    for (const text of ['b1', 'b2']) {
      await src('one', text)
      expect(await build('js')).not.toContain('not saved')
    }
  },
  TIMEOUT,
)

it(
  'a new step is saved at once beside an edit of a page that was there',
  async () => {
    const first = js(COMPILE)
    await start(`{ ${first} }`)
    await build('js')
    const config = path.join(app, 'vx.config.mjs')
    const was = await readFile(config, 'utf8')
    const own = `own: { dependsOn: ['js'], exec: { command: 'cat src/one > dist/own' },
      inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true }`
    await writeFile(
      config,
      was.replace(`{ ${first} }`, () => `{ ${first}, ${own} }`),
    )
    expect((await vx(root, ['lock'])).code).toBe(0)
    await writeFile(path.join(app, 'lib/x'), 'x1\n')
    expect(await build('own')).not.toContain('not saved')
  },
  TIMEOUT,
)

it.each([true, false])(
  'an old page of a cached step that did the later one’s work for a while (that one cached: %p)',
  async (both) => {
    const unsaved = both ? '2 not saved' : '1 not saved'
    const clean = `${GZIP}; for f in dist/*.gz; do [ -e \${f%.gz} ] || rm -f $f; done`
    const cached = (command: string): string => js(command).replace(/ }$/, ', cache: true }')
    const two = `{ ${cached(COMPILE)}, ${gz.replace(GZIP, () => clean).replace(', cache: true', both ? ', cache: true' : '')} }`
    await start(two)
    await build('gz')
    const config = path.join(app, 'vx.config.mjs')
    const was = await readFile(config, 'utf8')
    const change = async (text: string): Promise<void> => {
      await writeFile(config, text)
      expect((await vx(root, ['lock'])).code).toBe(0)
    }
    await change(was.replace(two, () => `{ ${cached(`${COMPILE}; ${clean}`)} }`))
    await rm(path.join(app, 'dist'), { recursive: true })
    await build('js')
    await change(was)
    await rm(path.join(app, 'lib/y'))
    expect(await build('gz')).toContain(unsaved)
    await rm(path.join(app, 'dist'), { recursive: true })
    for (let i = 0; i < 3; i++) {
      expect(await build('gz')).not.toContain('not saved')
      expect(dist()).toEqual(['x', 'x.gz'])
    }
  },
  TIMEOUT,
)

it(
  'a new step whose first run fails leaves no doubt on the cached one before it',
  async () => {
    const first = js(COMPILE).replace(/ }$/, ', cache: true }')
    await start(`{ ${first} }`)
    await build('js')
    const config = path.join(app, 'vx.config.mjs')
    const was = await readFile(config, 'utf8')
    const change = async (command: string): Promise<void> => {
      const own = `own: { dependsOn: ['js'], exec: { command: '${command}' },
        inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true }`
      await writeFile(
        config,
        was.replace(`{ ${first} }`, () => `{ ${first}, ${own} }`),
      )
      expect((await vx(root, ['lock'])).code).toBe(0)
    }
    await change('exit 3')
    await writeFile(path.join(app, 'lib/x'), 'x1\n')
    expect((await vx(root, ['run', 'packages/app#own'])).code).toBe(1)
    await change('cat src/one > dist/own')
    await build('own')
    await writeFile(path.join(app, 'lib/x'), 'x2\n')
    expect(await build('own')).not.toContain('not saved')
  },
  TIMEOUT,
)

it(
  'a page added while an uncached step did the later one’s work is not left out of that one’s entry',
  async () => {
    const zip =
      'for f in dist/?; do (echo gz; cat $f) > .t; cmp -s .t $f.gz || cp .t $f.gz; done; rm -f .t'
    const cached = gz.replace(GZIP, () => zip)
    const two = `{ ${js(COMPILE)}, ${cached} }`
    await start(two)
    await build('gz')
    const config = path.join(app, 'vx.config.mjs')
    const was = await readFile(config, 'utf8')
    const change = async (tasks: string): Promise<void> => {
      await writeFile(
        config,
        was.replace(two, () => tasks),
      )
      expect((await vx(root, ['lock'])).code).toBe(0)
    }
    await change(`{ ${js(`${COMPILE}; ${zip}`)} }`)
    await writeFile(path.join(app, 'lib/z'), 'z0\n')
    await build('js')
    await change(two)
    expect(await build('gz')).toContain('1 not saved')
    for (let i = 0; i < 2; i++) {
      await rm(path.join(app, 'dist'), { recursive: true })
      expect(await build('gz')).not.toContain('not saved')
      expect(dist()).toEqual(['x', 'x.gz', 'y', 'y.gz', 'z', 'z.gz'])
    }
    // Another command alone, the later step having seen every page: no doubt.
    await change(`{ ${js(`${COMPILE}; true`)}, ${cached} }`)
    await writeFile(path.join(app, 'lib/x'), 'x1\n')
    expect(await build('gz')).not.toContain('not saved')
  },
  TIMEOUT,
)
