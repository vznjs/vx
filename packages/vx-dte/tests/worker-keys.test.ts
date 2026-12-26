// What a worker may not save under a task's key: a result built from bytes the
// key does not name. And what it still saves: anything else it changed.

import { expect, it } from 'bun:test'
import { readFile, rm, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { CORE_BIN } from './local-e2e-fixture.js'
import {
  CACHED,
  commit,
  dte,
  replayed,
  root,
  sh,
  task,
  withStore,
  workspace,
} from './worker-fixture.js'

const read = (f: string): Promise<string> => readFile(path.join(root, f), 'utf8')

it('saves no result built from a file behind a committed link another task changed', async () => {
  await workspace({
    'shared/colors': 'committed\n',
    'tools/vx.config.mjs': `export default { name: 'tools', tasks: { format: ${task('echo changed > ../shared/colors')} } }`,
    'app/src/a': 'a',
    'app/vx.config.mjs': `export default { name: 'app', tasks: { build: ${task(
      'sleep 1; mkdir -p dist && cat src/shared/colors > dist/o',
      CACHED,
    )} } }`,
  })
  await symlink('../../shared', path.join(root, 'app/src/shared'))
  await commit()
  expect(await replayed(['tools#format', 'app#build'])).toBe('committed\n')
}, 60_000)

it('saves no result of a test whose dev server’s source another task changed', async () => {
  await workspace({
    'web/src/page': 'committed\n',
    'web/vx.config.mjs': `export default { name: 'web', tasks: {
      dev: { exec: { command: 'echo ready; sleep 60', persistent: { readyWhen: 'ready' } }, inputs: { files: ['src/**'] } },
      format: ${task('sleep 0.5; echo changed > src/page')} } }`,
    'app/src/a': 'a',
    'app/vx.config.mjs': `export default { name: 'app', tasks: { build: ${task(
      'sleep 2; mkdir -p dist && cat ../web/src/page > dist/o',
      `dependsOn: ['web#dev'], ${CACHED}`,
    )} } }`,
  })
  expect(await replayed(['web#format', 'app#build'])).toBe('committed\n')
}, 60_000)

it('saves no result that read a dependency’s file changed for a moment, or one added', async () => {
  await workspace({
    'lib/src/version': 'committed\n',
    'lib/vx.config.mjs': `export default { name: 'lib', tasks: {
      build: ${task('true', "inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true")},
      pack: ${task('sleep 0.5; echo released > src/version; sleep 2; echo committed > src/version')},
      add: ${task('sleep 0.5; echo new > src/new')} } }`,
    'app/src/a': 'a',
    'app/vx.config.mjs': `export default { name: 'app', tasks: { build: ${task(
      'sleep 1.5; mkdir -p dist && cat ../lib/src/* > dist/o; sleep 2',
      `dependsOn: ['lib#build'], ${CACHED}`,
    )} } }`,
  })
  expect(await replayed(['lib#pack', 'app#build'])).toBe('committed\n')
  await writeFile(path.join(root, 'app/src/a'), 'b')
  await commit()
  await dte('lib#add', 'app#build')
  await sh(['git', 'clean', '-fdXq', 'app', 'lib'])
  await sh([CORE_BIN, 'run', 'app#build'])
  expect(await read('app/dist/o')).toBe('committed\n')
}, 90_000)

it('saves no result built from an output two dependencies down another task changed', async () => {
  await workspace({
    'lib/src/a': 'a',
    'lib/vx.config.mjs': `export default { name: 'lib', tasks: { build: ${task('mkdir -p dist && echo built > dist/n', CACHED)}, tweak: ${task('sleep 0.5; echo changed > dist/n', "dependsOn: ['build']")} } }`,
    'mid/src/a': 'a',
    'mid/vx.config.mjs': `export default { name: 'mid', tasks: { build: ${task('mkdir -p dist && echo mid > dist/n', `dependsOn: ['lib#build'], ${CACHED}`)} } }`,
    'app/src/a': 'a',
    'app/vx.config.mjs': `export default { name: 'app', tasks: { build: ${task(
      'sleep 2; mkdir -p dist && cat ../lib/dist/n > dist/o',
      `dependsOn: ['mid#build'], ${CACHED}`,
    )} } }`,
  })
  expect(await replayed(['lib#tweak', 'app#build'])).toBe('built\n')
}, 60_000)

for (const [as, inputs, kept] of [
  ['by name', "'src/**', 'gen/v']"],
  ['by its folder', "'src/**', 'gen/**']"],
  ['by its folder, kept by a .gitkeep', "'src/**', 'gen/**']", 'gen'],
  ['by a folder above one kept by a .gitkeep', "'src/**', 'gen/**']", 'gen/sub'],
  ['from the root', "'src/**'], workspaceFiles: ['app/gen/**']"],
] as const)
  it(`saves no result that read an ignored file its inputs name ${as}, which an uncached task made`, async () => {
    const at = kept ?? 'gen'
    await workspace({
      v: 'one\n',
      '.gitignore': kept
        ? 'dist\n**/gen/**\n!**/gen/**/\n!.gitkeep\n.vx/cache\n'
        : 'dist\ngen\n.vx/cache\n',
      ...(kept ? { [`app/${kept}/.gitkeep`]: '' } : {}),
      'app/src/a': 'a',
      'app/vx.config.mjs': `export default { name: 'app', tasks: {
      setup: ${task(`mkdir -p ${at} && cat ../v > ${at}/v`, "inputs: { files: ['src/**'] }")},
      build: ${task(
        `mkdir -p dist && cat ${at}/v > dist/o`,
        `dependsOn: ['setup'], ${CACHED.replace("'src/**'] }", `${inputs} }`)}`,
      )} } }`,
    })
    await dte('app#build')
    expect(await read('app/dist/o')).toBe('one\n')
    await writeFile(path.join(root, 'v'), 'two\n')
    await commit()
    await dte('app#build')
    expect(await read('app/dist/o')).toBe('two\n')
  }, 60_000)

it('builds again behind a generator that rewrote a committed file on its worker', async () => {
  await workspace({
    'app/schema': 'one\n',
    'app/src/gen': 'one\n',
    'app/vx.config.mjs': `export default { name: 'app', tasks: {
      gen: ${task('cat schema > src/gen')},
      build: ${task(
        'mkdir -p dist && cat src/gen > dist/o',
        `dependsOn: ['gen'], ${CACHED.replace("'src/**'] }", "'src/**'], tasks: [] }")}`,
      )},
      pack: ${task(
        'mkdir -p out && cat dist/o > out/o',
        `dependsOn: ['build'], inputs: { files: ['pack.json'] }, outputs: { files: ['out/**'] }, cache: true`,
      )} } }`,
  })
  await dte('app#pack')
  expect(await read('app/dist/o')).toBe('one\n')
  await writeFile(path.join(root, 'app/schema'), 'two\n')
  await commit()
  const said = await dte('app#pack')
  expect(await read('app/dist/o')).toBe('two\n')
  // Its key folds the build's, which names the old file.
  expect(await read('app/out/o')).toBe('two\n')
  expect(said).toContain('`app/src/gen` changed after its key was taken')
}, 60_000)

it('takes from the cache behind two generators that ran side by side on one worker', async () => {
  await workspace({
    'lib/schema': 'new\n',
    'lib/types/t': 'old\n',
    'lib/vx.config.mjs': `export default { name: 'lib', tasks: { gen: ${task('sleep 0.3; cat schema > types/t', "outputs: { files: ['types/**'] }")} } }`,
    'other/vx.config.mjs': `export default { name: 'other', tasks: { gen: ${task('sleep 0.8')} } }`,
    'app/src/a': 'a',
    'app/vx.config.mjs': `export default { name: 'app', tasks: { build: ${task(
      'mkdir -p dist && cat ../lib/types/t > dist/o && date +%s%N > dist/at',
      `dependsOn: ['lib#gen', 'other#gen'], ${CACHED.replace("'src/**'] }", "'src/**'], workspaceFiles: ['lib/types/t'], tasks: [] }")}`,
    )} } }`,
  })
  await dte('app#build')
  const built = await read('app/dist/at')
  await sh(['git', 'checkout', '-q', '.'])
  await dte('app#build')
  expect(await read('app/dist/o')).toBe('new\n')
  // Said of the other generator too, the change kept the build from being looked up.
  expect(await read('app/dist/at')).toBe(built)
}, 60_000)

const BIG = `export default { name: 'app', tasks: { build: ${task(
  'mkdir -p dist && cat src/a $(find big -type f) > dist/o && date +%s%N > dist/at',
  CACHED.replace("'src/**'] }", "'src/**', 'big/**'] }"),
)} } }`

it('saves a build whose workers leave out the committed file this checkout does', async () => {
  await workspace({ 'app/src/a': 'a\n', 'app/big/s': 's\n', 'app/vx.config.mjs': BIG })
  // Each worker's worktree takes the setting over.
  await sh(['git', 'sparse-checkout', 'set', '--no-cone', '/*', '!/app/big/'])
  await dte('app#build')
  const built = await read('app/dist/at')
  await dte('app#build')
  expect(await read('app/dist/o')).toBe('a\n')
  expect(await read('app/dist/at')).toBe(built)
}, 60_000)

it('saves no build of a committed file that is on its worker and left out here', async () => {
  await workspace({ 'app/src/a': 'a\n', 'app/big/s': 's\n', 'app/vx.config.mjs': BIG })
  // As a sparse checkout does, for this one alone.
  await sh(['git', 'update-index', '--skip-worktree', 'app/big/s'])
  await rm(path.join(root, 'app/big'), { recursive: true })
  expect(await dte('app#build')).toContain(
    '`app/big/s` is in the checkout where it ran, but not in this one',
  )
  expect(await read('app/dist/o')).toBe('a\ns\n')
  const built = await read('app/dist/at')
  await dte('app#build')
  expect(await read('app/dist/at')).not.toBe(built)
}, 60_000)

it('saves no build over an uncached one that read a file added while it ran', async () => {
  await workspace(
    {
      'lib/src/a': 'a\n',
      'lib/vx.config.mjs': `export default { name: 'lib', tasks: { build: ${task('mkdir -p dist; sleep 1; cat src/* > dist/o', "inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }")} } }`,
      'other/vx.config.mjs': `export default { name: 'other', tasks: { build: ${task('sleep 0.4; echo n > ../lib/src/n')} } }`,
      'app/src/a': 'a',
      'app/vx.config.mjs': `export default { name: 'app', tasks: { build: ${task('mkdir -p dist && cat ../lib/dist/o > dist/o', `dependsOn: ['lib#build'], ${CACHED}`)} } }`,
    },
    false,
    "max: 1, cpu: 4, memory: '4GB'",
  )
  expect(await replayed(['app#build', 'other#build'])).toBe('a\n')
}, 60_000)

// The first task to end was told as the one that changed the other's new file, so no key that reads it was saved.
it.each(['build', 'dist'])(
  'takes an app from the cache above two uncached tasks that fill one %s folder side by side',
  async (as) => {
    const gen = (n: number): string =>
      task(
        `sleep 0.${n * 3} && mkdir -p build/p${n} && cat schema > build/p${n}/v`,
        `outputs: { files: ['${as}/p${n}/**'] }`,
      )
    await workspace({
      '.gitignore': 'app/dist\n.vx/cache\n',
      'lib/schema': 'one\n',
      'lib/vx.config.mjs': `export default { name: 'lib', tasks: { one: ${gen(1)}, two: ${gen(2)} } }`,
      'app/vx.config.mjs': `export default { name: 'app', tasks: { build: ${task(
        'mkdir -p dist && cat ../lib/build/p1/v > dist/o',
        `dependsOn: ['lib#one', 'lib#two'], inputs: { files: [], workspaceFiles: ['lib/build/p1/**'], tasks: [] }, outputs: { files: ['dist/**'] }, cache: true`,
      )} } }`,
    })
    // Outputs declared through a link lie where it leads.
    await symlink('build', path.join(root, 'lib/dist'))
    await commit()
    await dte('app#build')
    await sh(['git', 'clean', '-fdxq', '-e', '.vx/cache'])
    expect(await dte('app#build')).toContain('restored-local')
  },
  60_000,
)

// Each reads the repository's whole index: a third, for the projects its key
// names, asked what the listing of its own had just walked past.
it('lists the untracked files of a checkout twice for a task, once before it and once after', async () => {
  const config = (name: string, extra: string): string =>
    `export default { name: '${name}', tasks: { build: ${task('sleep 0.5; mkdir -p dist && cat src/a > dist/o', `${extra} ${CACHED}`)} } }`
  const names = ['p1', 'p2', 'p3']
  await workspace({
    '.gitignore': 'dist\n.vx/cache\n',
    'lib/src/a': 'one\n',
    'lib/vx.config.mjs': config('lib', ''),
    ...Object.fromEntries(
      names.flatMap((n) => [
        [`${n}/src/a`, `${n}\n`],
        [`${n}/vx.config.mjs`, config(n, `dependsOn: ['lib#build'],`)],
      ]),
    ),
  })
  const trace = path.join(root, '.vx/cache/git.log')
  await sh([CORE_BIN, 'run', ...names.map((n) => `${n}#build`)], {
    VX_DTE_RUN: crypto.randomUUID(),
    GIT_TRACE: trace,
  })
  const asked = (await read('.vx/cache/git.log'))
    .split('\n')
    .filter((l) => l.includes('built-in: git ls-files --others --exclude-standard -z --'))
  expect(asked.length).toBe(8)
}, 60_000)

// A checkout on a network share: its disk dates files by its own clock.
for (const [ahead, disk] of [
  [-3000, 'ahead of'],
  [3000, 'behind'],
] as const)
  it(`saves what one machine would on a disk whose clock is ${disk} the worker's`, async () => {
    await withStore(async () => {
      await workspace(
        {
          'app/src/a': 'a',
          'app/vx.config.mjs': `export default { name: 'app', tasks: {
            build: ${task('mkdir -p dist && cat src/a > dist/o', CACHED)},
            next: ${task('mkdir -p out && cat dist/o > out/o', "dependsOn: ['build'], inputs: { files: ['src/**'] }, outputs: { files: ['out/**'] }, cache: true")} } }`,
          'back/src/a': 'a',
          'back/vx.config.mjs': `export default { name: 'back', tasks: {
            build: ${task('mkdir -p dist && cp src/a dist/o && echo tmp > src/a && sleep 0.05 && cp dist/o src/a', CACHED)} } }`,
        },
        true,
      )
      // The machine's clock moved, not the disk's: the same distance.
      const preload = path.join(process.env['STORE']!, 'clock.js')
      await writeFile(preload, `const now = Date.now; Date.now = () => now() + ${ahead}\n`)
      const tasks = ['app#next', 'back#build']
      await sh([CORE_BIN, 'run', ...tasks], {
        CI: 'true',
        VX_DTE_RUN: crypto.randomUUID(),
        BUN_OPTIONS: `--preload ${preload}`,
      })
      const dry = await sh([CORE_BIN, 'run', ...tasks, '--dry', '--format=json'], { CI: 'true' })
      const plan = JSON.parse(dry) as { tasks: { id: string; cacheStatus: string }[] }
      expect(
        plan.tasks
          .filter((t) => t.cacheStatus.startsWith('hit'))
          .map((t) => t.id)
          .toSorted(),
      ).toEqual(['app#build', 'app#next'])
    })
  }, 60_000)
