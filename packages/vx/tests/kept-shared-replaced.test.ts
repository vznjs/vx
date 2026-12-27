// Pages a compiler leaves alone though they must be made anew: a later step replaced something in
// them, or the compiler's record lies outside its outputs.
import { readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { build, change, js, lib, start } from './helpers/joined-steps.js'
import { app, removeEach, root, TIMEOUT } from './helpers/kept-shared-dist.js'

removeEach()

/** Goes by its record alone, as `tsc --build` does: `declared`, or beside its outputs as `tsc`'s own default. */
const compiler = (cached: boolean, declared: boolean, before = ''): string => {
  const task = js(
    `${before}mkdir -p dist rec; for f in rec/*; do [ -e lib/$(basename $f) ] || rm -f $f; done; for f in lib/*; do cmp -s $f rec/$(basename $f) || { cat $f > dist/$(basename $f); cp $f rec/; }; done`,
    cached,
  ).replace(", 'src/**'", '')
  return declared ? task.replace("['dist/**']", "['dist/**', 'rec/**']") : task
}
const step = (name: string, on: string, command: string, more: string): string =>
  `${name}: { dependsOn: ['${on}'], exec: { command: '${command}' },
    inputs: { files: ['src/${name}'] }, outputs: { files: ['dist/**'] }, ${more} }`
/** Puts the line `src/last` holds under each page that lacks it. */
const banner = step(
  'last',
  'js',
  'for f in dist/?; do grep -qxf src/last $f || cat src/last >> $f; done',
  'cache: true',
)
const version = (text: string): Promise<void> => writeFile(path.join(app, 'src/last'), `${text}\n`)
const pages = async (): Promise<string[]> => {
  const names = (await readdir(path.join(app, 'dist'))).filter((f) => f.length === 1).sort()
  const texts = names.map((f) => readFile(path.join(app, 'dist', f), 'utf8'))
  return (await Promise.all(texts)).map((t) => t.trim().replaceAll('\n', ' '))
}
/** An empty dist with the cache of the builds before: another machine's. */
const fresh = async (): Promise<void> => {
  for (const d of ['dist', 'rec']) await rm(path.join(app, d), { recursive: true })
  await rm(path.join(root, '.vx/cache/kept'), { recursive: true, force: true })
}

it.each([true, false])(
  'a version that took the place of a placeholder is a new one after an edit and a new version (compiler cached: %p)',
  async (cached) => {
    const replace =
      'for f in dist/?; do sed "s/@V@/$(cat src/last)/" $f > .t; cmp -s .t $f || cat .t > $f; rm .t; done'
    await start(`${compiler(cached, true)}, ${step('last', 'js', replace, 'cache: true')}`)
    for (const f of ['x', 'y']) await lib(f, `${f}0 @V@`)
    await version('v1')
    await build('last')
    await lib('x', 'x1 @V@')
    await version('v2')
    expect(await build('last')).not.toContain('not saved')
    expect(await pages()).toEqual(['x1 v2', 'y0 v2'])
    await fresh()
    expect(await build('last')).toContain('↓')
    expect(await pages()).toEqual(['x1 v2', 'y0 v2'])
  },
  TIMEOUT,
)

it(
  'a compiler whose record lies outside its outputs keeps its pages after a new version',
  async () => {
    await start(`${compiler(false, false)}, ${banner}`)
    await version('v1')
    await build('last')
    await lib('x', 'x1')
    await version('v2')
    for (let i = 0; i < 3; i++) {
      expect(await build('last')).toContain('with any record')
      expect(await pages()).toEqual(['x1 v2', 'y0 v1 v2'])
    }
    await fresh()
    expect(await build('last')).not.toContain('not saved')
    expect(await pages()).toEqual(['x1 v2', 'y0 v2'])
  },
  TIMEOUT,
)

it(
  'nor does it lose them in a retry',
  async () => {
    const fails = '[ ! -e bad ] || { rm bad; exit 3; }; '
    const task = compiler(true, false, fails).replace("' },", "', retries: 1 },")
    await start(task)
    await build('js')
    await lib('x', 'x1')
    await writeFile(path.join(app, 'bad'), '')
    expect(await build('js')).toContain('not saved')
    expect(await pages()).toEqual(['x1', 'y0'])
  },
  TIMEOUT,
)

it(
  'the page of a source added and deleted goes at the hit, and the others stay',
  async () => {
    await start(`${compiler(false, false)}, ${banner}`)
    await version('v1')
    await build('last')
    await lib('z', 'z0')
    await build('last')
    await rm(path.join(app, 'lib/z'))
    expect(await build('last')).not.toContain('not saved')
    expect(await pages()).toEqual(['x0 v1', 'y0 v1'])
    await lib('x', 'x1')
    expect(await build('last')).not.toContain('not saved')
    expect(await pages()).toEqual(['x1 v1', 'y0 v1'])
  },
  TIMEOUT,
)

it(
  'a new version comes alone in a checkout from the cache though an uncached step follows the banner',
  async () => {
    const index = step(
      'index',
      'last',
      'ls dist | grep -v index > .t; mv .t dist/index',
      'cache: false',
    )
    const kept = index.replace("['dist/**'] }", "['dist/**'], clean: false }")
    await start(`${compiler(true, true)}, ${banner}, ${kept}`)
    await version('v1')
    await build('index')
    await fresh()
    await build('index')
    await lib('x', 'x1')
    await version('v2')
    expect(await build('index')).not.toContain('not saved')
    expect(await pages()).toEqual(['x1 v2', 'y0 v2'])
  },
  TIMEOUT,
)

it.each(['chmod 700 dist/?', ':'])(
  'rights a step gives come from the cache though a formatter behind it wrote the pages again (before: %s)',
  async (before) => {
    const again = 'for f in dist/?; do cp $f .t; cat .t > $f; rm .t; done'
    const fmt = step('fmt', 'mid', again, 'cache: false').replace(
      "['dist/**'] }",
      "['dist/**'], clean: false }",
    )
    const steps = (command: string): string =>
      `${compiler(true, true)}, ${step('mid', 'js', command, 'cache: true')}, ${fmt}`
    const rights = async (): Promise<number> => (await stat(path.join(app, 'dist/x'))).mode & 0o777
    await start(steps(before))
    await build('fmt')
    await change(steps('chmod 755 dist/?'))
    expect(await build('fmt')).not.toContain('not saved')
    expect(await rights()).toBe(0o755)
    await fresh()
    await build('fmt')
    expect(await rights()).toBe(0o755)
  },
  TIMEOUT,
)

it.each([true, false])(
  'an edit is saved at once, without the banner, behind a formatter that writes each page again (compiler cached: %p)',
  async (cached) => {
    const again = 'for f in dist/?; do sed "s/;*$//" $f > .t; cat .t > $f; rm .t; done'
    const fmt = step('fmt', 'js', again, 'cache: true')
    await start(`${compiler(cached, true)}, ${fmt}, ${banner.replace("['js']", "['fmt']")}`)
    await version('v1')
    await build('last')
    for (const text of ['x1', 'x2']) {
      await lib('x', text)
      expect(await build('last')).not.toContain('not saved')
      expect(await pages()).toEqual([`${text} v1`, 'y0 v1'])
    }
    await version('v2')
    await fresh()
    expect(await build('last')).toContain('↓')
    expect(await pages()).toEqual(['x2 v2', 'y0 v2'])
  },
  TIMEOUT,
)

it(
  'a list of the pages that grows does not start the compiler clean',
  async () => {
    const list = step(
      'last',
      'js',
      'ls dist | grep -v list > .t; mv .t dist/list',
      'cache: true',
    ).replace("['dist/**'] }", "['dist/**'], clean: false }")
    await start(`${compiler(false, false)}, ${list}`)
    await version('v1')
    await build('last')
    await lib('x', 'x1')
    await build('last')
    await lib('z', 'z0')
    expect(await build('last')).not.toContain('not saved')
    await lib('x', 'x2')
    expect(await build('last')).toContain('1↑')
    expect(await pages()).toEqual(['x2', 'y0', 'z0'])
  },
  TIMEOUT,
)
