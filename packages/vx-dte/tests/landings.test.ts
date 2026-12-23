// What a distributed run leaves on this machine, and what the next run here,
// or a person typing meanwhile, finds of it.

import { expect, it } from 'bun:test'
import { chmod, link, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { CORE_BIN } from './local-e2e-fixture.js'
import { CACHED, commit, dte, root, sh, task, workspace } from './worker-fixture.js'

const read = (f: string): Promise<string> => readFile(path.join(root, f), 'utf8')
const write = (f: string, text: string): Promise<void> => writeFile(path.join(root, f), text)
const here = (...tasks: string[]): Promise<string> => sh([CORE_BIN, 'run', ...tasks])
const failed = (run: Promise<string>): Promise<string> =>
  run.then(
    () => 'passed',
    (err: Error) => err.message,
  )
/** Until `f` is there: outside the workspace, whose own paths a worker reads as its checkout's. */
async function made(f: string): Promise<void> {
  for (let i = 0; i < 1_000; i++) {
    if (await Bun.file(f).exists()) return rm(f)
    await Bun.sleep(20)
  }
  throw new Error(`${f} never came`)
}

it('lays on a hit what the worker made, not what a kept folder held beside it', async () => {
  const lib = `mkdir -p dist; for s in src/*; do cp $s dist/; done; for o in dist/*; do [ -e src/$(basename $o) ] || rm $o; done`
  await workspace({
    'lib/src/a': 'a',
    'lib/src/b': 'b',
    'lib/vx.config.mjs': `export default { name: 'lib', tasks: { build: { exec: { command: '${lib}' }, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'], clean: false }, cache: true } } }`,
    'app/src/a': '1',
    'app/vx.config.mjs': `export default { name: 'app', tasks: { build: ${task('mkdir -p dist && ls ../lib/dist > dist/o', `dependsOn: ['lib#build'], ${CACHED}`)} } }`,
  })
  await here('app#build')
  await rm(path.join(root, 'lib/src/b'))
  await commit()
  await dte('app#build')
  expect(await read('app/dist/o')).toBe('a\n')
  await rm(path.join(root, 'lib/dist'), { recursive: true })
  await write('app/src/a', '2')
  await here('app#build')
  expect(await read('app/dist/o')).toBe('a\n')
}, 60_000)

for (const clean of [true, false])
  it(`keeps what a person wrote in an output folder while a worker filled it, clean: ${clean}`, async () => {
    await workspace({
      'app/in': '1',
      'app/sdk/client': 'old',
      'app/sdk/readme': 'by hand\n',
      'app/vx.config.mjs': `export default { name: 'app', tasks: { gen: { exec: { command: 'touch "$BEGAN"; sleep 2; cp in sdk/client', env: { passThrough: ['BEGAN'] } }, inputs: { files: ['in'] }, outputs: { files: ['sdk/**'], clean: ${clean} }, cache: true } } }`,
    })
    const began = path.join(os.tmpdir(), `vx-began-${crypto.randomUUID()}`)
    const run = sh([CORE_BIN, 'run', 'app#gen'], { VX_DTE_RUN: crypto.randomUUID(), BEGAN: began })
    await made(began)
    await write('app/sdk/readme', 'by hand\nand more\n')
    await write('app/sdk/note', 'new\n')
    const said = await run
    expect(await read('app/sdk/client')).toBe('1')
    expect(await read('app/sdk/readme')).toBe('by hand\nand more\n')
    expect(await read('app/sdk/note')).toBe('new\n')
    // Nor is it anyone's hit.
    expect(said).toContain('that change is kept')
    // Theirs still in the next run, here or on a worker.
    for (const next of [dte, here]) {
      await write('app/in', next === dte ? '2' : '3')
      await next('app#gen')
      expect(await read('app/sdk/readme')).toBe('by hand\nand more\n')
    }
  }, 60_000)

it('saves no check keyed on an older file of a kept folder that no worker has', async () => {
  await workspace({
    '.gitignore': 'dist\ngen\n.vx/cache\n',
    'app/name': 'one',
    'app/vx.config.mjs': `export default { name: 'app', tasks: {
      gen: { exec: { command: 'mkdir -p gen; echo x > gen/$(cat name)' }, inputs: { files: ['name'] }, outputs: { files: ['gen/**'], clean: false } },
      build: ${task('mkdir -p dist && ls gen > dist/o', "dependsOn: ['gen'], inputs: { files: ['gen/**'], tasks: [], stability: { strategy: 'immutable', severity: 'error' } }, outputs: { files: ['dist/**'] }, cache: true")} } }`,
  })
  await dte('app#build')
  await write('app/name', 'two')
  await commit()
  expect(await dte('app#build')).toContain('app#build: app/gen/one was left here by an earlier run')
  await here('app#build')
  expect((await readdir(path.join(root, 'app/gen'))).sort()).toEqual(['one', 'two'])
  expect(await read('app/dist/o')).toBe('one\ntwo\n')
}, 60_000)

for (const [name, end, cache] of [
  ['a failed', 'grep -q new src/s', ', cache: true'],
  ['an uncached', 'true', ''],
] as const)
  it(`dates the files of ${name} build before an edit made while it ran`, async () => {
    const make = `if [ dist/o -nt src/s ]; then echo up to date; else mkdir -p dist; cat src/s > dist/o; fi; [ -z "$BEGAN" ] || { touch "$BEGAN"; sleep 2; }; ${end}`
    await workspace({
      'app/src/s': 'old',
      'app/vx.config.mjs': `export default { name: 'app', tasks: { build: { exec: { command: '${make}', env: { passThrough: ['BEGAN'] } }, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'], clean: false }${cache} } } }`,
    })
    const began = path.join(os.tmpdir(), `vx-began-${crypto.randomUUID()}`)
    const run = sh([CORE_BIN, 'run', 'app#build'], {
      VX_DTE_RUN: crypto.randomUUID(),
      BEGAN: began,
    })
    const ended = failed(run)
    await made(began)
    await write('app/src/s', 'new')
    await ended
    expect(await read('app/dist/o')).toBe('old')
    await here('app#build')
    expect(await read('app/dist/o')).toBe('new')
  }, 60_000)

it('starts clean after a worker’s build was killed half way', async () => {
  const make = `mkdir -p dist; if [ ! -e dist/o ]; then cat src/s > dist/o; [ -z "$CUT" ] || kill -9 $$; echo end >> dist/o; fi`
  await workspace({
    'app/src/s': 'old\n',
    'app/vx.config.mjs': `export default { name: 'app', tasks: { build: { exec: { command: '${make}', env: { passThrough: ['CUT'] } }, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'], clean: false }, cache: true } } }`,
  })
  const env = { VX_DTE_RUN: crypto.randomUUID(), CUT: '1' }
  expect(await failed(sh([CORE_BIN, 'run', 'app#build'], env))).toContain('exit 1')
  expect(await read('app/dist/o')).toBe('old\n')
  await write('app/src/s', 'new\n')
  await here('app#build')
  expect(await read('app/dist/o')).toBe('new\nend\n')
}, 60_000)

it('goes on from its last build here after a distributed run that was stopped', async () => {
  const began = path.join(os.tmpdir(), `vx-began-${crypto.randomUUID()}`)
  await workspace({
    'app/src/s': '1',
    'app/vx.config.mjs': `export default { name: 'app', tasks: { build: { exec: { command: 'mkdir -p dist; cat src/s >> dist/o; [ -z "$BEGAN" ] || { touch "$BEGAN"; sleep 20; }', env: { passThrough: ['BEGAN'] } }, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'], clean: false }, cache: true } } }`,
  })
  await here('app#build')
  await write('app/src/s', '2')
  await commit()
  const run = Bun.spawn([CORE_BIN, 'run', 'app#build'], {
    cwd: root,
    env: {
      ...process.env,
      VX_CACHE_DIR: path.join(root, '.vx/cache'),
      VX_DTE_RUN: crypto.randomUUID(),
      BEGAN: began,
    },
    stdout: 'ignore',
    stderr: 'ignore',
  })
  await made(began)
  run.kill('SIGTERM')
  await run.exited
  await write('app/src/s', '3')
  await here('app#build')
  expect(await read('app/dist/o')).toBe('13')
}, 60_000)

it('lays a build over last time’s, hard-linked elsewhere while a worker made it', async () => {
  await workspace({
    'app/src/s': 'old',
    'app/vx.config.mjs': `export default { name: 'app', tasks: { build: { exec: { command: 'mkdir -p dist; cat src/s > dist/o; [ -z "$BEGAN" ] || { touch "$BEGAN"; sleep 2; }', env: { passThrough: ['BEGAN'] } }, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'], clean: false }, cache: true } } }`,
  })
  await here('app#build')
  await write('app/src/s', 'new')
  await commit()
  const began = path.join(os.tmpdir(), `vx-began-${crypto.randomUUID()}`)
  const run = sh([CORE_BIN, 'run', 'app#build'], { VX_DTE_RUN: crypto.randomUUID(), BEGAN: began })
  await made(began)
  await link(path.join(root, 'app/dist/o'), path.join(root, 'linked'))
  await run
  expect(await read('app/dist/o')).toBe('new')
}, 60_000)

for (const [which, out, clean] of [
  ['committed', 'sdk', true],
  ['kept', 'dist', false],
] as const)
  it(`lays a build over a ${which} one that was only touched while a worker made it`, async () => {
    await workspace({
      'app/in': '1',
      [`app/${out}/linked`]: '1',
      [`app/${out}/moded`]: '1',
      [`app/${out}/saved`]: '1',
      [`app/${out}/typed`]: '1',
      'app/vx.config.mjs': `export default { name: 'app', tasks: { build: { exec: { command: 'touch "$BEGAN"; sleep 2; mkdir -p ${out}; for f in linked moded saved; do cp in ${out}/$f; done', env: { passThrough: ['BEGAN'] } }, inputs: { files: ['in'] }, outputs: { files: ['${out}/**'], clean: ${clean} }, cache: true } } }`,
    })
    await write('app/in', '2')
    await commit()
    const began = path.join(os.tmpdir(), `vx-began-${crypto.randomUUID()}`)
    const run = sh([CORE_BIN, 'run', 'app#build'], {
      VX_DTE_RUN: crypto.randomUUID(),
      BEGAN: began,
    })
    await made(began)
    // Cleared here before the worker had it, a committed one is put back as git holds it.
    if (clean) await sh(['git', 'checkout', '--', `app/${out}`])
    await link(path.join(root, `app/${out}/linked`), path.join(root, 'hard'))
    await chmod(path.join(root, `app/${out}/moded`), 0o600)
    await write(`app/${out}/saved`, '1')
    await write(`app/${out}/typed`, '3')
    const said = await run
    for (const f of ['linked', 'moded', 'saved']) expect(await read(`app/${out}/${f}`)).toBe('2')
    expect(await read(`app/${out}/typed`)).toBe('3')
    // A kept folder's own file is in no entry, so the build is saved.
    if (clean) expect(said).toContain(`app/${out}/typed was changed`)
  }, 60_000)

it('says why a build that left a process running is not saved, its files not fetched', async () => {
  await workspace({
    'app/src/a': 'a',
    'app/vx.config.mjs': `export default { name: 'app', tasks: { build: ${task('mkdir -p dist; echo o > dist/o; sleep 20 &', CACHED)} } }`,
  })
  const said = await dte('app#build', '--cache-download=none')
  expect(said).toContain('app#build: a process it left running may still write its outputs')
}, 60_000)

it('refuses a task whose dependency --exclude-dependencies left out, by name', async () => {
  await workspace({
    'app/src/a': 'a',
    'app/vx.config.mjs': `export default { name: 'app', tasks: {
      build: ${task('mkdir -p dist && echo o > dist/o', CACHED)},
      lint: ${task('true', "inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true")},
      checks: { dependsOn: ['lint'] },
      free: ${task('true', "dependsOn: ['checks']")},
      built: { dependsOn: ['build'] },
      grouped: ${task('cat dist/o', "dependsOn: ['built']")},
      test: ${task('cat dist/o', "dependsOn: ['build']")} } }`,
  })
  await dte('app#free', '--exclude-dependencies')
  for (const id of ['app#test', 'app#grouped'])
    expect(await failed(dte(id, '--exclude-dependencies'))).toContain(
      `${id} depends on app#build, which --exclude-dependencies left out, so no worker has its files`,
    )
}, 60_000)

it('names in `vx why` the file that moved a test’s key through an uncached setup', async () => {
  await workspace({
    'app/schema': '1',
    'app/src/a': 'a',
    'app/vx.config.mjs': `export default { name: 'app', tasks: {
      gen: ${task('mkdir -p dist/gen && cp schema dist/gen/v', "inputs: { files: ['schema'] }, outputs: { files: ['dist/gen/**'] }")},
      build: ${task('cat dist/gen/v', "dependsOn: ['gen'], inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true")} } }`,
  })
  await dte('app#build')
  await write('app/schema', '2')
  await commit()
  await dte('app#build')
  expect(await sh([CORE_BIN, 'why', 'app#build'])).toContain('app/schema')
}, 60_000)

it('leaves the passing try’s committed file here, not the half one of the try before it', async () => {
  const once = path.join(os.tmpdir(), `vx-once-${crypto.randomUUID()}`)
  try {
    await workspace({
      'app/in': 'a\n',
      'app/gen/f': 'a\nend\n',
      'app/vx.config.mjs': `export default { name: 'app', tasks: { gen: { exec: { command: 'cat in > gen/f; [ -e ${once} ] || { touch ${once}; exit 1; }; echo end >> gen/f', retries: 1 }, inputs: { files: ['in'] }, outputs: { files: ['gen/**'] }, cache: true } } }`,
    })
    for (let i = 0; i < 3; i++) {
      await rm(once, { force: true })
      await dte('app#gen', '--force')
      expect(await read('app/gen/f')).toBe('a\nend\n')
    }
  } finally {
    await rm(once, { force: true })
  }
}, 60_000)
