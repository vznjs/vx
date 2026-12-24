// What a worker may not save under a task's key: a result built from bytes the
// key does not name. And what it still saves: anything else it changed.

import { expect, it } from 'bun:test'
import { readFile, rm, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { namesPastLinks } from '../src/outputs.js'
import { CORE_BIN } from './local-e2e-fixture.js'
import { CACHED, commit, dte, replayed, root, sh, task, workspace } from './worker-fixture.js'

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

for (const [as, inputs] of [
  ['by name', "'src/**', 'gen/v']"],
  ['by its folder', "'src/**', 'gen/**']"],
  ['from the root', "'src/**'], workspaceFiles: ['app/gen/**']"],
] as const)
  it(`saves no result that read an ignored file its inputs name ${as}, which an uncached task made`, async () => {
    await workspace({
      v: 'one\n',
      '.gitignore': 'dist\ngen\n.vx/cache\n',
      'app/src/a': 'a',
      'app/vx.config.mjs': `export default { name: 'app', tasks: {
      setup: ${task('mkdir -p gen && cat ../v > gen/v', "inputs: { files: ['src/**'] }")},
      build: ${task(
        'mkdir -p dist && cat gen/v > dist/o',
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

it('saves a build that names an uncached task’s output below a link', async () => {
  await workspace({
    '.gitignore': 'dist\ngen\n.vx/cache\n',
    'lib/schema': 'one\n',
    'lib/vx.config.mjs': `export default { name: 'lib', tasks: { gen: ${task('mkdir -p gen && cat schema > gen/v', "outputs: { files: ['gen/**'] }")} } }`,
    'app/src/a': 'a',
    'app/vx.config.mjs': `export default { name: 'app', tasks: { build: ${task(
      'mkdir -p dist && cat lnk/gen/v > dist/o',
      `dependsOn: ['lib#gen'], ${CACHED.replace("'src/**'] }", "'src/**'], workspaceFiles: ['app/lnk/gen/**'], tasks: [] }")}`,
    )} } }`,
  })
  await symlink('../lib', path.join(root, 'app/lnk'))
  await commit()
  const out = await dte('app#build')
  expect(out).not.toContain('is not saved')
  expect(await read('app/dist/o')).toBe('one\n')
}, 60_000)

for (const [as, reads] of [
  ['that link', 'lib/dist/**'],
  ['its real folder', 'lib/gen/**'],
] as const)
  it(`saves a build of an output declared through a link, read by ${as}`, async () => {
    await workspace({
      '.gitignore': 'app/dist\ngen\n.vx/cache\n',
      'lib/schema': 'one\n',
      'lib/vx.config.mjs': `export default { name: 'lib', tasks: { gen: ${task('mkdir -p gen && cat schema > gen/v', "outputs: { files: ['dist/**'] }")} } }`,
      'app/src/a': 'a',
      'app/vx.config.mjs': `export default { name: 'app', tasks: { build: ${task(
        'mkdir -p dist && cat ../lib/dist/v > dist/o',
        `dependsOn: ['lib#gen'], ${CACHED.replace("'src/**'] }", `'src/**'], workspaceFiles: ['${reads}'], tasks: [] }`)}`,
      )} } }`,
    })
    await symlink('gen', path.join(root, 'lib/dist'))
    await commit()
    expect(await dte('app#build')).not.toContain('is not saved')
    expect(await read('app/dist/o')).toBe('one\n')
    await writeFile(path.join(root, 'lib/schema'), 'two\n')
    await commit()
    await dte('app#build')
    expect(await read('app/dist/o')).toBe('two\n')
    expect(await dte('app#build')).toContain('up-to-date')
  }, 60_000)

it('saves no result that read ignored files through a link, which an uncached task made', async () => {
  await workspace({
    '.gitignore': 'dist\ntypes\n.vx/cache\n',
    'lib/schema': 'one\n',
    'lib/vx.config.mjs': `export default { name: 'lib', tasks: { gen: ${task('mkdir -p types && cat schema > types/t')} } }`,
    'app/src/a': 'a',
    'app/vx.config.mjs': `export default { name: 'app', tasks: { build: ${task(
      'mkdir -p dist && cat ../lib/types/t > dist/o',
      `dependsOn: ['lib#gen'], ${CACHED.replace("'src/**'] }", "'src/**'], workspaceFiles: ['shared/**'], tasks: [] }")}`,
    )} } }`,
  })
  await symlink('lib/types', path.join(root, 'shared'))
  await commit()
  await dte('app#build')
  expect(await read('app/dist/o')).toBe('one\n')
  await writeFile(path.join(root, 'lib/schema'), 'two\n')
  await commit()
  await dte('app#build')
  expect(await read('app/dist/o')).toBe('two\n')
}, 60_000)

it('builds again behind a generator that rewrote a committed file read through a link', async () => {
  await workspace({
    'lib/schema': 'one\n',
    'lib/types/t': 'one\n',
    'lib/vx.config.mjs': `export default { name: 'lib', tasks: { gen: ${task('cat schema > types/t')} } }`,
    'app/src/a': 'a',
    'app/vx.config.mjs': `export default { name: 'app', tasks: { build: ${task(
      'mkdir -p dist && cat ../types/t > dist/o',
      `dependsOn: ['lib#gen'], ${CACHED.replace("'src/**'] }", "'src/**'], workspaceFiles: ['types/**'], tasks: [] }")}`,
    )} } }`,
  })
  await symlink('lib/types', path.join(root, 'types'))
  await commit()
  await dte('app#build')
  expect(await read('app/dist/o')).toBe('one\n')
  await writeFile(path.join(root, 'lib/schema'), 'two\n')
  await commit()
  await dte('app#build')
  expect(await read('app/dist/o')).toBe('two\n')
}, 60_000)

it('takes from the cache behind a formatter of generated files read through a link', async () => {
  await workspace({
    'lib/schema': 'one\n',
    'lib/types/t': 'fmt one\n',
    'lib/rules': 'r',
    'lib/vx.config.mjs': `export default { name: 'lib', tasks: {
      gen: ${task('cat schema > types/t')},
      fmt: ${task('sed -i "s/^/fmt /" types/t', "dependsOn: ['gen'], inputs: { files: ['rules'] }, outputs: { files: ['types/t'] }, cache: true")},
    } }`,
    'app/src/a': 'a',
    'app/vx.config.mjs': `export default { name: 'app', tasks: { build: ${task(
      'mkdir -p dist && cat ../types/t > dist/o && date +%s%N > dist/at',
      `dependsOn: ['lib#fmt'], ${CACHED.replace("'src/**'] }", "'src/**'], workspaceFiles: ['types/**'], tasks: [] }")}`,
    )} } }`,
  })
  await symlink('lib/types', path.join(root, 'types'))
  await commit()
  await dte('app#build')
  expect(await read('app/dist/o')).toBe('fmt one\n')
  const built = await read('app/dist/at')
  await sh(['git', 'checkout', '-q', '.'])
  await dte('app#build')
  expect(await read('app/dist/at')).toBe(built)
}, 60_000)

it('builds and saves nothing of a task refused for a link into a project whose files are still to come', async () => {
  await workspace({
    '.gitignore': 'dist\ngen\n.vx/cache\n',
    'lib/src/a': 'a',
    'lib/vx.config.mjs': `export default { name: 'lib', tasks: { gen: ${task('mkdir -p gen && echo one > gen/v', CACHED.replace('dist', 'gen'))} } }`,
    'app/vx.config.mjs': `export default { name: 'app', tasks: { build: ${task(
      'mkdir -p dist && cat ../lib/gen/v > dist/o',
      `dependsOn: ['lib#gen'], ${CACHED.replace("'src/**'] }", "'lnk/**'], tasks: [] }")}`,
    )} } }`,
  })
  await symlink('../lib/gen', path.join(root, 'app/lnk'))
  await commit()
  const refused = 'app#build reads app/lnk in inputs.files, a link into the project lib'
  await expect(dte('app#build')).rejects.toThrow(refused)
  await sh(['git', 'clean', '-fdXq', 'app', 'lib'])
  await expect(dte('app#build')).rejects.toThrow(refused)
}, 60_000)

it('tells an output declared through a link by where it lies, but none it excludes', async () => {
  await workspace({ 'lib/gen/v': '', 'lib/gen/v.map': '' })
  await symlink('gen', path.join(root, 'lib/dist'))
  const has = namesPastLinks(root, 'lib', { files: ['dist/**', '!**/*.map'], workspaceFiles: [] })
  expect(['dist/v', 'gen/v', 'gen/v.map', 'src/v'].map((f) => has(`lib/${f}`))).toEqual([
    true,
    true,
    false,
    false,
  ])
}, 60_000)
