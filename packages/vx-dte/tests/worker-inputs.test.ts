// What a worker may save under a task's key: only what a clean checkout holding
// the key's files builds.

import { expect, it } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { CORE_BIN } from './local-e2e-fixture.js'
import { CACHED, commit, dte, replayed, root, sh, task, workspace } from './worker-fixture.js'
import { warned } from './warned.js'

it(
  'saves no result built from a root file another task on the worker rewrote',
  warned(async () => {
    await workspace({
      'shared.json': 'committed\n',
      'vx.config.mjs': `export default { name: 'ws', tasks: { stamp: ${task('echo rewritten > shared.json')} } }`,
      'app/src/a': 'a',
      'app/vx.config.mjs': `export default { name: 'app', tasks: { build: ${task(
        'sleep 1; mkdir -p dist && cat ../shared.json > dist/o',
        CACHED.replace("'src/**'] }", "'src/**'], workspaceFiles: ['shared.json'] }"),
      )} } }`,
    })
    expect(await replayed(['ws#stamp', 'app#build'])).toBe('committed\n')
  }),
  60_000,
)

it(
  'saves no result built from a dependency’s output another task on the worker rewrote',
  warned(async () => {
    await workspace({
      'lib/src/a': 'a',
      'lib/vx.config.mjs': `export default { name: 'lib', tasks: { gen: ${task('mkdir -p dist && echo built > dist/n', CACHED)}, tweak: ${task('echo tweaked > dist/n', "dependsOn: ['gen']")} } }`,
      'app/src/a': 'a',
      'app/vx.config.mjs': `export default { name: 'app', tasks: { build: ${task(
        'sleep 1; mkdir -p dist && cat ../lib/dist/n > dist/o',
        `dependsOn: ['lib#gen'], ${CACHED}`,
      )} } }`,
    })
    expect(await replayed(['lib#tweak', 'app#build'])).toBe('built\n')
  }),
  60_000,
)

it(
  'saves no result built from a dependency’s source another task on the worker rewrote',
  warned(async () => {
    await workspace({
      'lib/src/a': 'committed\n',
      'lib/vx.config.mjs': `export default { name: 'lib', tasks: { check: ${task('true', CACHED.replace("'dist/**'", ''))}, format: ${task('echo formatted > src/a', "dependsOn: ['check']")} } }`,
      'app/src/a': 'a',
      'app/vx.config.mjs': `export default { name: 'app', tasks: { build: ${task(
        'sleep 1; mkdir -p dist && cat ../lib/src/a > dist/o',
        `dependsOn: ['lib#check'], ${CACHED}`,
      )} } }`,
    })
    expect(await replayed(['lib#format', 'app#build'])).toBe('committed\n')
  }),
  60_000,
)

// As `prepack`/`postpack` tools do: git finds nothing changed at the end.
it(
  'saves no result built while another task there swapped a file and put it back',
  warned(async () => {
    await workspace({
      'app/src/a': 'committed\n',
      'app/vx.config.mjs': `export default { name: 'app', tasks: {
      pack: ${task('mv src/a a.bak && echo swapped > src/a && sleep 2; mv a.bak src/a')},
      build: ${task('sleep 1; mkdir -p dist && cat src/a > dist/o; sleep 2', CACHED)} } }`,
    })
    expect(await replayed(['app#pack', 'app#build'])).toBe('committed\n')
  }),
  60_000,
)

it('saves a task that rewrites its own input with the same bytes, where it says it may', async () => {
  await workspace({
    'app/src/a': 'a\n',
    'app/vx.config.mjs': `export default { name: 'app', tasks: { build: ${task(
      'echo a > src/a; mkdir -p dist && date +%N > dist/o',
      CACHED.replace("['src/**'] }", "['src/**'], stability: { strategy: 'mutable' } }"),
    )} } }`,
  })
  await dte('app#build')
  const built = await readFile(path.join(root, 'app/dist/o'), 'utf8')
  expect(await replayed(['app#build'])).toBe(built)
}, 60_000)

it('saves a task over a dependency whose built output git tracks', async () => {
  await workspace({
    'lib/src/a': 'a',
    'lib/gen/n': 'committed\n',
    'lib/vx.config.mjs': `export default { name: 'lib', tasks: { gen: ${task('echo built > gen/n', CACHED.replace('dist/**', 'gen/**'))} } }`,
    'app/src/a': 'a',
    'app/vx.config.mjs': `export default { name: 'app', tasks: { build: ${task(
      'mkdir -p dist && cat ../lib/gen/n > dist/o; date +%N >> dist/o',
      `dependsOn: ['lib#gen'], ${CACHED}`,
    )} } }`,
  })
  await dte('app#build')
  const built = await readFile(path.join(root, 'app/dist/o'), 'utf8')
  expect(built).toStartWith('built\n')
  expect(await replayed(['app#build'])).toBe(built)
}, 60_000)

it('starts from the committed output as an earlier build left it', async () => {
  await workspace({
    'app/src/a': 'v1\n',
    'app/gen/log': 'base\n',
    'app/vx.config.mjs': `export default { name: 'app', tasks: { build: ${task('cat src/a >> gen/log', CACHED.replace('dist/**', 'gen/**'))} } }`,
  })
  await dte('app#build')
  await writeFile(path.join(root, 'app/src/a'), 'v2\n')
  await sh(['git', 'add', 'app/src'])
  await dte('app#build')
  expect(await readFile(path.join(root, 'app/gen/log'), 'utf8')).toBe('base\nv1\nv2\n')
}, 60_000)

it('leaves a nested project alone that has no task in the run', async () => {
  await workspace({
    'app/src/a': 'a',
    'app/inner/hand.js': 'old\n',
    'app/inner/vx.config.mjs': `export default { name: 'inner', tasks: {} }`,
    'app/vx.config.mjs': `export default { name: 'app', tasks: { build: ${task('echo b > built.js', CACHED.replace('dist/**', '**/*.js'))} } }`,
  })
  await mkdir(path.join(root, 'app/inner/dist'))
  await writeFile(path.join(root, 'app/inner/dist/x.js'), 'x')
  await dte('app#build')
  expect(existsSync(path.join(root, 'app/inner/dist/x.js'))).toBe(true)
  // Its file is in no key of app's: an entry holding it put the old one back.
  await writeFile(path.join(root, 'app/inner/hand.js'), 'new\n')
  await rm(path.join(root, 'app/built.js'))
  await sh([CORE_BIN, 'run', 'app#build'])
  expect(await readFile(path.join(root, 'app/inner/hand.js'), 'utf8')).toBe('new\n')
}, 60_000)

it('hands over no half of a build a one-level wildcard names', async () => {
  await workspace({
    'app/src/a': 'a',
    'app/vx.config.mjs': `export default { name: 'app', tasks: { build: ${task(
      'mkdir -p dist/assets && echo i > dist/i.html && echo j > dist/assets/j.js',
      CACHED.replace('dist/**', 'dist/*'),
    )} } }`,
  })
  const said = await dte('app#build').catch((e: Error) => e.message)
  expect(said).toContain('Write dist/**')
}, 60_000)

it('leaves here what its worker built where the outputs are not cleaned, as a hit does', async () => {
  await workspace({
    'app/src/a': 'one',
    'app/vx.config.mjs': `export default { name: 'app', tasks: { build: ${task(
      'mkdir -p dist && touch dist/$(cat src/a)',
      CACHED.replace("['dist/**'] }", "['dist/**'], clean: false }"),
    )} } }`,
  })
  await dte('app#build')
  await writeFile(path.join(root, 'app/src/a'), 'two')
  await dte('app#build')
  expect((await readdir(path.join(root, 'app/dist'))).toSorted()).toEqual(['two'])
}, 60_000)

it('refuses an untracked file its key found behind a link, which no worker has', async () => {
  await workspace({
    'common/a': 'a\n',
    'app/src/a': 'a',
    'app/vx.config.mjs': `export default { name: 'app', tasks: { build: ${task('mkdir -p dist && ls src/l > dist/o', CACHED)} } }`,
  })
  await symlink('../../common', path.join(root, 'app/src/l'))
  await commit()
  await writeFile(path.join(root, 'common/b'), 'b\n')
  const said = await dte('app#build').catch((e: Error) => e.message)
  expect(said).toContain('git does not track common/b, so no worker has it')
  await commit()
  await dte('app#build')
  expect(await readFile(path.join(root, 'app/dist/o'), 'utf8')).toBe('a\nb\n')
}, 60_000)

it('runs a task whose own output sits in the folder it reads through a link', async () => {
  await workspace({
    '.gitignore': 'gen.txt\n.vx/cache\n',
    'store/a': '1\n',
    'app/src/a': 'a',
    'app/vx.config.mjs': `export default { name: 'app', tasks: { build: ${task(
      'cat src/l/a > ../store/gen.txt',
      CACHED.replace("['dist/**']", "[], workspaceFiles: ['store/gen.txt']"),
    )} } }`,
  })
  await symlink('../../store', path.join(root, 'app/src/l'))
  await commit()
  await dte('app#build')
  await writeFile(path.join(root, 'store/a'), '2\n')
  await dte('app#build')
  expect(await readFile(path.join(root, 'store/gen.txt'), 'utf8')).toBe('2\n')
}, 60_000)

// Its snapshot nobody committed: a run here fails, and on a worker the new
// file was only an undeclared one.
it('fails a task that added a file its own inputs name', async () => {
  await workspace({
    'app/src/a': 'a',
    'app/vx.config.mjs': `export default { name: 'app', tasks: { build: ${task('echo s > src/new.snap; mkdir -p dist; touch dist/o', CACHED)} } }`,
  })
  const said = await sh([CORE_BIN, 'run', 'app#build'], {
    VX_DTE_RUN: crypto.randomUUID(),
  }).catch((e: Error) => e.message)
  expect(said).toContain('app/src/new.snap')
  expect(said).toContain('so the task fails')
}, 60_000)

// `--cache-download=none`: the worker's own save under the key is the only one.
it('saves a task’s entry though another project’s committed file changed on its worker', async () => {
  const store = await mkdtemp(path.join(os.tmpdir(), 'vx-dte-store-'))
  process.env['STORE'] = store
  try {
    await writeFile(path.join(store, 'package.json'), '{"name":"e2e-remote"}')
    const lib = CACHED.replace('dist/**', 'gen/**')
    await workspace(
      {
        'lib/src/a': 'a',
        'lib/gen/n': 'committed\n',
        'lib/vx.config.mjs': `export default { name: 'lib', tasks: { build: ${task('echo built > gen/n', lib)} } }`,
        'app/src/a': 'a',
        'app/vx.config.mjs': `export default { name: 'app', tasks: { build: ${task('sleep 1; mkdir -p dist && echo o > dist/o', CACHED)} } }`,
      },
      true,
    )
    const env = { CI: 'true', VX_DTE_RUN: crypto.randomUUID() }
    await sh([CORE_BIN, 'run', 'lib#build', 'app#build', '--cache-download=none'], env)
    const dry = await sh([CORE_BIN, 'run', 'app#build', '--dry', '--format=json'], { CI: 'true' })
    expect(dry).toMatch(/"cacheStatus":"hit/)
  } finally {
    delete process.env['STORE']
    await rm(store, { recursive: true, force: true })
  }
}, 60_000)

// The commit's folder is a file once it ran: a stat below it says ENOTDIR.
it('takes a task that puts a file where a committed folder was', async () => {
  await workspace({
    'app/gen/a': 'a\n',
    'app/vx.config.mjs': `export default { name: 'app', tasks: { swap: ${task('rm -r gen && echo x > gen')} } }`,
  })
  expect(await dte('app#swap')).not.toContain('fault')
}, 60_000)
