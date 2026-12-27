// Pages a compiler leaves alone though they must be made anew: a later step replaced something in
// them, or the compiler's record lies outside its outputs.
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { SetAside } from '../src/orchestrator/set-aside.js'
import { build, change, js, lib, start } from './helpers/joined-steps.js'
import { app, removeEach, root, TIMEOUT } from './helpers/kept-shared-dist.js'
import { vx } from './helpers/vx.js'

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
const bannerOfMin = banner.replace("['js']", "['mid']").replaceAll('dist/?', 'dist/*.min')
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

it(
  'after a crash a page in place of a folder stays',
  async () => {
    const copy =
      '[ ! -e bad ] || { rm bad; kill -SEGV $$; }; mkdir -p dist; [ -e lib/z ] && echo z > dist/y || { mkdir -p dist/y; cp lib/y dist/y/; }; cp lib/x dist/'
    await start(js(copy, true))
    await build('js')
    await rm(path.join(app, 'lib/y'))
    await lib('z')
    await writeFile(path.join(app, 'bad'), '')
    await vx(root, ['run', 'packages/app#js'])
    expect(await build('js')).not.toContain('not saved')
    expect(await pages()).toEqual(['x0', 'z'])
  },
  TIMEOUT,
)

it(
  'an edit leaves the line of a step that goes by a record of its own on the other pages',
  async () => {
    const line =
      'mkdir -p mrec; for f in lib/*; do n=$(basename $f); cmp -s $f mrec/$n || { cat src/last >> dist/$n; cp $f mrec/; }; done'
    const last = step('last', 'js', line, 'cache: true')
      .replace("['src/last']", "['src/last', 'lib/**']")
      .replace("['dist/**'] }", "['dist/**', 'mrec/**'], clean: false }")
    await start(`${compiler(true, true)}, ${last}`)
    await version('v1')
    await build('last')
    await lib('x', 'x1')
    expect(await build('last')).not.toContain('not saved')
    expect(await pages()).toEqual(['x1 v1', 'y0 v1'])
    // Its own change: it starts clean, for its record tells of the pages of before.
    await version('v2')
    await lib('x', 'x2')
    await build('last')
    expect(await pages()).toEqual(['x2 v2', 'y0 v2'])
  },
  TIMEOUT,
)

it(
  'a new version of a step that failed is not on a page once it is taken back',
  async () => {
    const replace =
      'for f in dist/?; do sed "s/@V@/$(cat src/last)/" $f > .t; cmp -s .t $f || cat .t > $f; rm .t; done; grep -q v1 src/last'
    await start(`${compiler(true, true)}, ${step('last', 'js', replace, 'cache: true')}`)
    for (const f of ['x', 'y']) await lib(f, `${f}0 @V@`)
    await version('v1')
    await build('last')
    await version('v2')
    await lib('x', 'x1 @V@')
    expect((await vx(root, ['run', 'packages/app#last'])).code).toBe(1)
    await version('v1')
    await lib('x', 'x2 @V@')
    await build('last')
    expect(await pages()).toEqual(['x2 v1', 'y0 v1'])
  },
  TIMEOUT,
)

it(
  'pages a step renamed do not come back when it starts clean',
  async () => {
    const rename = 'for f in dist/?; do [ ! -e $f ] || mv $f $f.min; done'
    const mid = step('mid', 'js', rename, 'cache: false').replace(
      "['dist/**'] }",
      "['dist/**'], clean: false }",
    )
    await start(`${compiler(false, true)}, ${mid}, ${bannerOfMin}`)
    for (const [f, text] of [
      ['x', 'v1'],
      ['x', 'v2'],
    ] as const) {
      await version(text)
      await lib(f, `${f}${text}`)
      await build('last')
      expect(await pages()).toEqual([])
    }
  },
  TIMEOUT,
)

it(
  'a clean start goes on where no page can be copied aside',
  async () => {
    await start(`${compiler(false, true)}, ${banner}`)
    await version('v1')
    await build('last')
    await version('v2')
    await rm(path.join(root, '.vx/tmp'), { recursive: true, force: true })
    await writeFile(path.join(root, '.vx/tmp'), '')
    const r = await vx(root, ['run', 'packages/app#js', '--force'])
    expect(r.text).not.toContain('internal error')
    expect(await pages()).toEqual(['x0', 'y0'])
  },
  TIMEOUT,
)

/** Fails once where `bad` lies. */
const crashes = '[ ! -e bad ] || { rm bad; kill -SEGV $$; }; '
const crash = async (task: string): Promise<void> => {
  await writeFile(path.join(app, 'bad'), '')
  expect((await vx(root, ['run', `packages/app#${task}`])).code).not.toBe(0)
}

it(
  'pages of a compiler with a record elsewhere outlive a crash',
  async () => {
    await start(`${compiler(false, false, crashes)}, ${banner}`)
    await version('v1')
    await build('last')
    await lib('x', 'x1')
    await crash('last')
    expect(await build('last')).toContain('not saved')
    expect(await pages()).toEqual(['x1 v1', 'y0 v1'])
  },
  TIMEOUT,
)

it(
  'a page that a crash brought back is never saved, till it is deleted',
  async () => {
    await start(js(`${crashes}mkdir -p dist; cp lib/* dist/`, true))
    await build('js')
    await rm(path.join(app, 'lib/y'))
    await lib('x', 'x1')
    await crash('js')
    for (let i = 0; i < 2; i++) {
      expect(await build('js')).toContain('not saved')
      expect(await pages()).toEqual(['x1', 'y0'])
    }
    await rm(path.join(app, 'dist'), { recursive: true })
    expect(await build('js')).not.toContain('not saved')
    expect(await pages()).toEqual(['x1'])
  },
  TIMEOUT,
)

it(
  'after a crash a tool that builds all leaves no page of a deleted source',
  async () => {
    await start(js(`${crashes}mkdir -p dist; cp lib/* dist/`, true))
    await lib('z')
    await lib('w')
    await build('js')
    await rm(path.join(app, 'lib/y'))
    await crash('js')
    expect(await build('js')).not.toContain('not saved')
    expect(await pages()).toEqual(['w0', 'x0', 'z0'])
  },
  TIMEOUT,
)

it(
  'a source deleted that two steps read does not start the compiler clean',
  async () => {
    const types = step(
      'types',
      'js',
      'for f in lib/*; do cp $f dist/$(basename $f).d; done',
      'cache: true',
    )
      .replace("['src/types']", "['lib/**']")
      .replace("['dist/**'] }", "['dist/**'], clean: false }")
    const own = compiler(false, false).replace('|| rm -f $f;', '|| rm -f $f dist/$(basename $f);')
    await start(`${own}, ${types}, ${banner.replace("['js']", "['types']")}`)
    await version('v1')
    await lib('z')
    await build('last')
    await lib('x', 'x1')
    await build('last')
    await rm(path.join(app, 'lib/z'))
    expect(await build('last')).not.toContain('not saved')
    expect(await pages()).toEqual(['x1 v1', 'y0 v1'])
  },
  TIMEOUT,
)

it(
  'pages go back into a dist that is a link to a folder, and into a closed one',
  async () => {
    const closed = compiler(false, false, `chmod 755 dist/ || true; ${crashes}`).replace(
      "; done' }",
      "; done; chmod 555 dist/' }",
    )
    await start(`${closed}, ${banner.replace("command: '", "command: 'chmod 755 dist/; ")}`)
    await version('v1')
    await mkdir(path.join(app, 'out'))
    await symlink('out', path.join(app, 'dist'))
    await build('js')
    await lib('x', 'x1')
    await crash('js')
    await build('js')
    await chmod(path.join(app, 'dist'), 0o755)
    expect(await pages()).toEqual(['x1', 'y0'])
  },
  TIMEOUT,
)

it(
  'a page of another branch that went back is in no entry after the switch back',
  async () => {
    const own = compiler(false, false).replace('|| rm -f $f;', '|| rm -f $f dist/$(basename $f);')
    const touch = step('touch', 'js', 'touch dist/?', 'cache: false')
    await start(`${own}, ${touch}, ${banner.replace("['js']", "['touch']")}`)
    await version('v1')
    await build('last')
    await lib('z')
    await version('v2')
    await build('last')
    await rm(path.join(app, 'lib/z'))
    await version('v1')
    expect(await build('last')).toContain('↓')
    await lib('x', 'x1')
    expect(await build('last')).toContain('not saved')
    await fresh()
    await build('last')
    expect(await pages()).toEqual(['x1 v1', 'y0 v1'])
  },
  TIMEOUT,
)

it(
  'a step between the compiler and a banner does not read the banner of the build before',
  async () => {
    const min = step(
      'min',
      'js',
      'for f in dist/?; do tr -d a-u < $f | tr -s "\\n" - > $f.min; done',
      'cache: true',
    )
    await start(`${compiler(true, true)}, ${min}, ${banner.replace("['js']", "['min']")}`)
    await version('v1')
    await build('last')
    await lib('x', 'x1')
    expect(await build('last')).not.toContain('not saved')
    expect(await pages()).toEqual(['x1 v1', 'y0 v1'])
    expect(await readFile(path.join(app, 'dist/y.min'), 'utf8')).toBe('y0-')
  },
  TIMEOUT,
)

it(
  'a page of another branch that went back is in no entry behind a step that writes into every page',
  async () => {
    const own = compiler(false, false).replace('|| rm -f $f;', '|| rm -f $f dist/$(basename $f);')
    const replace = step(
      'last',
      'js',
      'for f in dist/?; do grep -qxf src/last $f || { grep -v ^v $f > .t; cat .t src/last > $f; rm .t; }; done',
      'cache: false',
    )
    const list = step('list', 'last', 'ls dist > dist/list', 'cache: true')
    await start(`${own}, ${replace}, ${list}`)
    await version('v1')
    await build('list')
    await version('v2')
    expect(await build('list')).not.toContain('not saved')
    await lib('z')
    await build('list')
    await rm(path.join(app, 'lib/z'))
    await version('v1')
    expect(await build('list')).toContain('↓')
    await lib('x', 'x1')
    expect(await build('list')).toContain('not saved')
  },
  TIMEOUT,
)

it('one page made again as it was does not stand for all, though a source is gone', async () => {
  const at = await mkdtemp(path.join(tmpdir(), 'vx-aside-'))
  const files = ['x', 'y', 'z'].map((f) => path.join(at, f))
  for (const f of files) await writeFile(f, 'same')
  const aside = new SetAside(at, files, true)
  for (const f of files.slice(1)) await rm(f)
  expect([...aside.bringBack().keys()]).toEqual(files.slice(1))
  await rm(at, { recursive: true })
})

it(
  'a build stopped by its timeout goes on, with no page of the build before in its way',
  async () => {
    const slow = js(
      `${crashes}mkdir -p dist; for f in lib/*; do o=dist/$(basename $f); [ -e $o ] || { cp $f $o; echo $o >> made; [ ! -e slow ] || { rm slow; sleep 60; }; }; done`,
      false,
    ).replace('exec: {', "exec: { timeout: '3s',")
    await start(`${slow}, ${banner}`)
    await version('v1')
    await build('js')
    await crash('js')
    await lib('y', 'y1')
    await writeFile(path.join(app, 'slow'), '')
    expect((await vx(root, ['run', 'packages/app#js'])).code).not.toBe(0)
    await rm(path.join(app, 'made'))
    await build('js')
    expect(await pages()).toEqual(['x0', 'y1'])
    expect(await readFile(path.join(app, 'made'), 'utf8')).toBe('dist/y\n')
  },
  TIMEOUT,
)

it('a page goes back below a closed folder, and never through a link to a file', async () => {
  const at = await mkdtemp(path.join(tmpdir(), 'vx-aside-'))
  const dist = path.join(at, 'dist')
  await mkdir(path.join(dist, 'sub/deep'), { recursive: true })
  await mkdir(path.join(dist, 'y'))
  const [sub, y] = [path.join(dist, 'sub/deep/a'), path.join(dist, 'y/a')]
  for (const f of [sub, y]) await writeFile(f, 'a')
  const aside = new SetAside(at, [sub, y], false)
  await rm(path.join(dist, 'sub'), { recursive: true })
  await rm(path.join(dist, 'y'), { recursive: true })
  await writeFile(path.join(dist, 'z'), 'z')
  await symlink('z', path.join(dist, 'y'))
  await chmod(dist, 0o555)
  const back = aside.bringBack()
  expect([...back.keys()]).toEqual([sub])
  expect((await stat(dist)).mode & 0o777).toBe(0o555)
  await chmod(dist, 0o755)
  await rm(at, { recursive: true })
})

/** Puts the version `gen/version` holds in the place of each placeholder. */
const fill = step(
  'last',
  'js',
  'for f in dist/?; do sed "s/@V@/$(cat gen/version)/" $f > .t; cmp -s .t $f || cat .t > $f; rm .t; done',
  'cache: true',
).replace("['js']", "['js', 'ver']")

it.each([
  ['compiler cached', true, "inputs: { files: ['src/last'] }, outputs: { files: ['gen/**'] }", []],
  [
    'compiler not cached',
    false,
    "inputs: { files: ['src/last'] }, outputs: { files: ['gen/**'] }",
    [],
  ],
  [
    'nothing cached',
    true,
    "inputs: { files: ['src/last'] }, outputs: { files: ['gen/**'] }",
    ['--no-cache'],
  ],
  ['no inputs named', false, "outputs: { files: ['gen/**'] }", []],
] as const)(
  'a version another task writes is the new one in every page (%s)',
  async (_, cached, rest, flags) => {
    const ver = `ver: { exec: { command: 'mkdir -p gen; cp src/last gen/version' }, ${rest} }`
    await start(`${compiler(cached, true)}, ${ver}, ${fill.replace("['src/last']", '[]')}`)
    for (const f of ['x', 'y']) await lib(f, `${f}0 @V@`)
    await version('v1')
    const all = async (): Promise<void> => {
      expect((await vx(root, ['run', 'packages/app#last', ...flags])).code).toBe(0)
    }
    await all()
    await version('v2')
    await all()
    expect(await pages()).toEqual(['x0 v2', 'y0 v2'])
    await lib('x', 'x1 @V@')
    await version('v3')
    await all()
    expect(await pages()).toEqual(['x1 v3', 'y0 v3'])
  },
  TIMEOUT,
)

it(
  'a new version is on every page after its step ran without the compiler',
  async () => {
    const own = fill.replace("['js', 'ver']", "['js']").replace('gen/version', 'src/last')
    await start(`${compiler(false, true)}, ${own}`)
    for (const f of ['x', 'y']) await lib(f, `${f}0 @V@`)
    await version('v1')
    await build('last')
    await version('v2')
    await vx(root, ['run', 'packages/app#last', '--exclude-dependencies'])
    await build('last')
    expect(await pages()).toEqual(['x0 v2', 'y0 v2'])
  },
  TIMEOUT,
)

it('pages made with no source edited show that all were made, whatever they hold now', async () => {
  const at = await mkdtemp(path.join(tmpdir(), 'vx-aside-'))
  const files = ['x', 'y', 'z'].map((f) => path.join(at, f))
  for (const f of files) await writeFile(f, 'v1')
  const aside = new SetAside(at, files, true, true)
  for (const f of files.slice(0, 2)) await writeFile(f, '@V@')
  await rm(files[2]!)
  expect([...aside.bringBack().keys()]).toEqual([])
  await rm(at, { recursive: true })
})

it(
  'a compiler with a record elsewhere that a timeout stops after a crash loses no page',
  async () => {
    const slow = compiler(false, false, crashes)
      .replace("; done' }", "; done; [ ! -e slow ] || { rm slow; sleep 60; }' }")
      .replace('exec: {', "exec: { timeout: '3s',")
    await start(`${slow}, ${banner}`)
    await version('v1')
    await build('js')
    await crash('js')
    await writeFile(path.join(app, 'slow'), '')
    expect((await vx(root, ['run', 'packages/app#js'])).code).not.toBe(0)
    await build('js')
    expect(await pages()).toEqual(['x0', 'y0'])
  },
  TIMEOUT,
)

it(
  'an edit builds one page anew though the banner step waits for a task that reads the sources',
  async () => {
    const lint =
      "lint: { exec: { command: 'true' }, inputs: { files: ['lib/**', 'src/test'] }, outputs: { files: [] }, cache: true }"
    const own = compiler(false, true).replace('cat $f >', 'echo $f >> wrote; cat $f >')
    await start(`${own}, ${lint}, ${banner.replace("['js']", "['js', 'lint']")}`)
    await version('v1')
    await build('last')
    for (const flags of [[], ['--no-cache'], [], ['--force'], []]) {
      await rm(path.join(app, 'wrote'))
      await lib('x', `x${Math.random()}`)
      await writeFile(path.join(app, 'src/test'), String(Math.random()))
      await build('last', ...flags)
      expect(await readFile(path.join(app, 'wrote'), 'utf8')).toBe('lib/x\n')
    }
  },
  TIMEOUT,
)
