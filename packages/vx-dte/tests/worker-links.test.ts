// What a worker may save under a key whose files, or whose outputs, lie behind a link.

import { expect, it } from 'bun:test'
import { lstat, mkdir, readFile, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { CORE_BIN, DTE, LOCAL } from './local-e2e-fixture.js'
import { namesPastLinks } from '../src/outputs.js'
import { CACHED, commit, dte, root, sh, task, withStore, workspace } from './worker-fixture.js'
import { warned } from './warned.js'

const read = (f: string): Promise<string> => readFile(path.join(root, f), 'utf8')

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

// The remote's build of the first task was not the run's, so a worker asked for
// it twice: laid the second time over the page the second task had written since,
// it gave the app the committed page, green and saved (2026-12-24).
it('builds an app from the last of two tasks that fill one committed folder', async () => {
  const page = (n: number, deps: string): string =>
    task(
      `mkdir -p dist; cp src/${n} dist/${n}`,
      `dependsOn: [${deps}], inputs: { files: ['src/${n}'] }, outputs: { files: ['dist/**'], clean: false }, cache: true`,
    )
  await withStore(async () => {
    await workspace({}, true)
    const run = () =>
      sh([CORE_BIN, 'run', 'app#build'], {
        VX_DTE_RUN: crypto.randomUUID(),
        VX_CACHE_POLICY: 'local:rw,remote:rw',
      })
    const at = (f: string): string => path.join(root, f)
    const config = await readFile(at('.vx/workspace.mjs'), 'utf8')
    const files = {
      '.vx/workspace.mjs': config.replace(
        'default {',
        'default { run: { rules: { exclusiveOutputs: false } },',
      ),
      '.gitignore': '.vx/cache\nout\n',
      'lib/vx.config.mjs': `export default { name: 'lib', tasks: { one: ${page(1, '')}, two: ${page(2, "'one'")} } }`,
      'lib/src/1': '1',
      'lib/src/2': 'old',
      'app/src/a': 'a',
      'app/vx.config.mjs': `export default { name: 'app', tasks: { build: ${task(
        'mkdir -p out; cp ../lib/dist/* out/',
        `dependsOn: ['lib#two'], inputs: { files: ['src/**'] }, outputs: { files: ['out/**'] }, cache: true`,
      )} } }`,
    }
    for (const [f, text] of Object.entries(files)) {
      await mkdir(path.dirname(at(f)), { recursive: true })
      await writeFile(at(f), text)
    }
    await commit()
    await run()
    await commit()
    await writeFile(at('lib/src/2'), 'new')
    await run()
    expect(await readFile(at('app/out/2'), 'utf8')).toBe('new')
    await sh([CORE_BIN, 'run', 'lib#one', '--force', '--cache-policy', 'local:rw,remote:'])
    await writeFile(at('app/src/a'), 'b')
    await run()
    expect(await readFile(at('app/out/2'), 'utf8')).toBe('new')
    // The second one run by the same worker, not laid.
    await sh([CORE_BIN, 'run', 'lib#one', '--force', '--cache-policy', 'local:rw,remote:'])
    await writeFile(at('lib/src/2'), 'newer')
    await run()
    expect(await readFile(at('app/out/2'), 'utf8')).toBe('newer')
  })
}, 60_000)

// Its files went into the link's entry, which put them back over every later build of them.
it('refuses an output that is a link into another task’s, as one machine does', async () => {
  const gen = task('mkdir -p gen && cat src/x > gen/x', CACHED.replace('dist', 'gen'))
  const link = task(
    'rm -f current && ln -s gen current',
    "dependsOn: ['gen'], inputs: { files: ['vx.config.mjs'], tasks: [] }, outputs: { files: ['current'] }, cache: true",
  )
  await workspace({
    '.gitignore': 'gen\ncurrent\n.vx/cache\n',
    'lib/src/x': 'one\n',
    'lib/vx.config.mjs': `export default { name: 'lib', tasks: { gen: ${gen}, link: ${link} } }`,
  })
  await expect(dte('lib#link')).rejects.toThrow(
    'so the output "current" lands at "gen", inside lib#gen\'s "gen/**"',
  )
}, 60_000)

// A run learns the projects as it loads them, and a worker loads none: it
// took the packages installed there for old outputs, and removed them.
it('keeps what is installed in a package another task generates', async () => {
  const has = 'cat ../sdk/node_modules/dep/v'
  const gen = task(
    `${has} > /dev/null && mkdir -p ../sdk/src && cat src/x > ../sdk/src/x`,
    "inputs: { files: ['src/**'] }, outputs: { files: [], workspaceFiles: ['sdk/**', '!sdk/dist/**', '!sdk/{package.json,vx.config.mjs,own}'] }, cache: true",
  )
  const build = task(
    `mkdir -p dist && ${has} > dist/dep && cat src/x own > dist/x`,
    "dependsOn: ['lib#gen'], inputs: { files: ['own'] }, outputs: { files: ['dist/**'] }, cache: true",
  )
  const install = 'mkdir -p sdk/node_modules/dep && echo in > sdk/node_modules/dep/v'
  await workspace({
    '.gitignore': 'dist\nsdk/src\nnode_modules\n.vx/cache\n',
    '.vx/workspace.mjs': `import { dte } from ${JSON.stringify(DTE)}
import { local } from ${JSON.stringify(LOCAL)}
export default { plugins: [dte({ workers: { linux: { machines: { small: { max: 1, cpu: 2, memory: '1GB' } } } }, adapter: local({ prepare: '${install}' }) })] }
`,
    'package.json': JSON.stringify({ name: 'ws', private: true, workspaces: ['lib', 'sdk'] }),
    'lib/package.json': JSON.stringify({ name: 'lib' }),
    'lib/src/x': 'one\n',
    'lib/vx.config.mjs': `export default { name: 'lib', tasks: { gen: ${gen} } }`,
    'sdk/own': 'a\n',
    'sdk/package.json': JSON.stringify({ name: 'sdk' }),
    'sdk/vx.config.mjs': `export default { name: 'sdk', tasks: { build: ${build} } }`,
  })
  await dte('sdk#build')
  expect([await read('sdk/dist/dep'), await read('sdk/dist/x')]).toEqual(['in\n', 'one\na\n'])
  // Its generated files laid there from the cache, not made.
  await writeFile(path.join(root, 'sdk/own'), 'b\n')
  await commit()
  await dte('sdk#build')
  expect([await read('sdk/dist/dep'), await read('sdk/dist/x')]).toEqual(['in\n', 'one\nb\n'])
}, 60_000)

// Told by the link's own name, which the glob does not match, the first text was every later run's hit.
it('saves no build that linked a shared folder into its sources', async () => {
  await workspace({
    'shared/deep/x.txt': 'one\n',
    'app/src/in.txt': 'a\n',
    'app/vx.config.mjs': `export default { name: 'app', tasks: { build: ${task(
      'ln -sfn ../../shared src/v && mkdir -p dist && cat src/v/deep/x.txt > dist/o',
      CACHED.replace('src/**', 'src/**/*.txt'),
    )} } }`,
  })
  expect(await dte('app#build')).toContain('app/src/v/deep/x.txt')
  expect(await read('app/dist/o')).toBe('one\n')
  await sh(['git', 'clean', '-fdq', 'app'])
  await writeFile(path.join(root, 'shared/deep/x.txt'), 'two\n')
  await commit()
  await dte('app#build')
  expect(await read('app/dist/o')).toBe('two\n')
}, 60_000)

// The output was told as an undeclared change of the task, so no key that reads it was saved.
it.each([
  ['an uncached output declared through a link', 'lib#gen', ''],
  [
    'an uncached task after one whose output is declared through a link',
    'lib#more',
    ", cache: true, inputs: { files: ['schema'] }",
  ],
])(
  'takes an app from the cache above %s',
  async (_, dep, cache) => {
    await workspace({
      '.gitignore': 'app/dist\n.vx/cache\n',
      'lib/schema': 'one\n',
      'lib/vx.config.mjs': `export default { name: 'lib', tasks: { gen: ${task('mkdir -p build && cat schema > build/v', `outputs: { files: ['dist/**'] }${cache}`)}, more: ${task('mkdir -p other && cat schema > other/o', "dependsOn: ['gen'], outputs: { files: ['other/**'] }")} } }`,
      'app/vx.config.mjs': `export default { name: 'app', tasks: { build: ${task(
        'mkdir -p dist && cat ../lib/dist/v > dist/o',
        `dependsOn: ['${dep}'], inputs: { files: [], workspaceFiles: ['lib/dist/**'], tasks: [] }, outputs: { files: ['dist/**'] }, cache: true`,
      )} } }`,
    })
    await symlink('build', path.join(root, 'lib/dist'))
    await commit()
    await dte('app#build')
    expect(await read('app/dist/o')).toBe('one\n')
    await sh(['git', 'clean', '-fdxq', '-e', '.vx/cache'])
    expect(await dte('app#build')).toContain('restored-local')
    await writeFile(path.join(root, 'lib/schema'), 'two\n')
    await commit()
    await dte('app#build')
    expect(await read('app/dist/o')).toBe('two\n')
  },
  60_000,
)

it(
  'saves no build that read what an earlier task left behind an output link to a file',
  warned(async () => {
    await workspace({
      '.gitignore': '.vx/cache\nlib/o\n',
      'lib/schema': 'one\n',
      'lib/real/keep': '',
      'lib/dist/keep': '',
      'lib/vx.config.mjs': `export default { name: 'lib', tasks: { prep: ${task('cat schema > real/out')}, build: ${task(
        'sleep 0.5; cat real/out > o || echo none > o',
        `inputs: { files: ['real/**'] }, outputs: { files: ['o', 'dist/out'] }, cache: true`,
      )} } }`,
    })
    await symlink('../real/out', path.join(root, 'lib/dist/out'))
    await commit()
    expect(await dte('lib#prep', 'lib#build')).toContain('`lib/real/out`')
  }),
  60_000,
)

it(
  'saves no build that adds a file its inputs name behind the output link it makes',
  warned(async () => {
    await workspace({
      '.gitignore': '.vx/cache\n',
      'app/src/a': 'one\n',
      'app/vx.config.mjs': `export default { name: 'app', tasks: { build: ${task(
        'cat src/a > src/gen && ln -sfn src dist',
        `inputs: { files: ['src/**'] }, outputs: { files: ['dist/gen'] }, cache: true`,
      )} } }`,
    })
    expect(await dte('app#build')).toContain('`app/src/gen`')
  }),
  60_000,
)

// Read through the new link, the committed files seemed to be there still: the
// run was not told they went, and laid the link on the folder it held.
it('builds a link where git holds a folder with the same file', async () => {
  await workspace({
    'app/src/a': 'one\n',
    'app/docs/latest/page': 'one\n',
    'app/vx.config.mjs': `export default { name: 'app', tasks: { build: ${task(
      'mkdir -p docs/v2 && cat src/a > docs/v2/page && rm -rf docs/latest && ln -s v2 docs/latest',
      CACHED.replace('dist/**', 'docs/**'),
    )}, read: ${task('cat docs/latest/page', `dependsOn: ['build'], inputs: { files: ['docs/**'], tasks: [] }, outputs: { files: [] }, cache: true`)} } }`,
  })
  const out = await dte('app#read')
  expect(out).not.toMatch(/come back|blocked|failed/)
  expect(out).not.toContain('app#read: ')
  expect((await lstat(path.join(root, 'app/docs/latest'))).isSymbolicLink()).toBe(true)
  expect(await read('app/docs/v2/page')).toBe('one\n')
}, 60_000)
