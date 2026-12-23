// What a worker may not save under a task's key: a result built from bytes the
// key does not name. And what it still saves: anything else it changed.

import { expect, it } from 'bun:test'
import { existsSync } from 'node:fs'
import { readFile, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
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
  uploads,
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

it('saves no result that read an ignored file its inputs name, which an uncached task made', async () => {
  await workspace({
    v: 'one\n',
    '.gitignore': 'dist\ngen\n.vx/cache\n',
    'app/src/a': 'a',
    'app/vx.config.mjs': `export default { name: 'app', tasks: {
      setup: ${task('mkdir -p gen && cat ../v > gen/v', "inputs: { files: ['src/**'] }")},
      build: ${task(
        'mkdir -p dist && cat gen/v > dist/o',
        `dependsOn: ['setup'], ${CACHED.replace("'src/**'] }", "'src/**', 'gen/v'] }")}`,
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

// Each worker makes its own copy; here each one's differs, as a fetched file may.
it('saves a test only where its worker’s copy of an uncached setup is the one the key read', async () => {
  const tests = ['t1', 't2', 't3', 't4']
  await workspace(
    {
      '.gitignore': 'dist\ngen\n.vx/cache\n',
      'app/src/a': 'a',
      'app/vx.config.mjs': `export default { name: 'app', tasks: {
      setup: ${task('mkdir -p gen && pwd > gen/v', "inputs: { files: ['src/**'] }, outputs: { files: ['gen/v'] }")},
      ${tests
        .map(
          (t) =>
            `${t}: ${task(
              `mkdir -p dist && sleep 4 && cat gen/v > dist/${t}`,
              `dependsOn: ['setup'], inputs: { files: ['gen/v'], tasks: [] }, outputs: { files: ['dist/${t}'] }, cache: true`,
            )}`,
        )
        .join(',\n')} } }`,
    },
    false,
    "max: 2, cpu: 2, memory: '1GB'",
  )
  const said = await dte(...tests.map((t) => `app#${t}`))
  const key = await read('app/gen/v')
  const other: string[] = []
  for (const t of tests) if ((await read(`app/dist/${t}`)) !== key) other.push(t)
  expect(other.length).toBeGreaterThan(0)
  for (const t of tests)
    expect(said.includes(`app#${t}: \`app/gen/v\` changed after its key was taken`)).toBe(
      other.includes(t),
    )
}, 90_000)

it('saves a result though a task rewrote a committed file its key does not name', async () => {
  await withStore(async () => {
    await workspace(
      {
        'root.json': '{}',
        'app/src/a': 'a',
        'app/version': 'committed\n',
        'app/vx.config.mjs': `export default { name: 'app', tasks: {
          stamp: ${task('echo stamped > version', "inputs: { files: ['src/**'] }")},
          build: ${task('mkdir -p dist && echo o > dist/o', `dependsOn: ['stamp'], ${CACHED}`)} } }`,
        'web/src/a': 'a',
        'web/vx.config.mjs': `export default { name: 'web', tasks: { build: ${task(
          'mkdir -p dist && echo o > dist/o',
          `dependsOn: ['app#build'], ${CACHED.replace("'src/**'] }", "'src/**'], workspaceFiles: ['root.json'] }")}`,
        )} } }`,
      },
      true,
    )
    const on = { CI: 'true', VX_DTE_RUN: crypto.randomUUID() }
    await sh([CORE_BIN, 'run', 'web#build', '--cache-download=none'], on)
    const dry = await sh([CORE_BIN, 'run', 'web#build', '--dry', '--format=json'], { CI: 'true' })
    expect(dry.match(/"cacheStatus":"hit/g)).toHaveLength(2)
    // The stamp's log, and each build once: under the key a later run asks for.
    expect(await uploads()).toHaveLength(3)
  })
}, 60_000)

it('saves a task that rewrites its input with the same bytes beside another project’s task', async () => {
  await workspace({
    'app/src/a': 'a\n',
    'app/vx.config.mjs': `export default { name: 'app', tasks: { build: ${task(
      'sleep 0.5; echo a > src/a; mkdir -p dist && date +%N > dist/o',
      CACHED.replace("['src/**'] }", "['src/**'], stability: { strategy: 'mutable' } }"),
    )} } }`,
    'other/vx.config.mjs': `export default { name: 'other', tasks: { build: ${task('sleep 2')} } }`,
  })
  await dte('app#build', 'other#build')
  const built = await read('app/dist/o')
  expect(await replayed(['app#build'])).toBe(built)
}, 60_000)

it('brings home a build that turned its committed output folder into a file', async () => {
  await workspace({
    'app/src/a': 'built\n',
    'app/icons/one': 'committed\n',
    'app/vx.config.mjs': `export default { name: 'app', tasks: { build: ${task('rm -rf icons && cp src/a icons', CACHED.replace('dist/**', 'icons'))} } }`,
  })
  await dte('app#build')
  expect(await read('app/icons')).toBe('built\n')
}, 60_000)

// A Python environment links to the interpreter: no cache can carry it, and none has to.
it('passes an uncached task whose output cannot travel, on each worker that needs it', async () => {
  const tests = ['t1', 't2', 't3', 't4']
  await workspace(
    {
      '.gitignore': 'dist\nenv\n.vx/cache\n',
      'app/src/a': 'a',
      'app/vx.config.mjs': `export default { name: 'app', tasks: {
      env: ${task('mkdir -p env && ln -sf /bin/sh env/sh', "inputs: { files: ['src/**'] }, outputs: { files: ['env/**'] }")},
      ${tests.map((t) => `${t}: ${task(`sleep 4 && env/sh -c true`, "dependsOn: ['env']")}`).join(',\n')} } }`,
    },
    false,
    "max: 2, cpu: 2, memory: '1GB'",
  )
  const said = await sh(
    [CORE_BIN, 'run', ...tests.map((t) => `app#${t}`), '--cache-download=none'],
    { VX_DTE_RUN: crypto.randomUUID() },
  )
  expect(said).toContain('5 success')
  expect(said).not.toContain('reached no cache')
  expect(existsSync(path.join(root, 'app/env'))).toBe(false)
}, 90_000)

it('sends no copy of a build the remote cache has from a machine that keeps its cache', async () => {
  await withStore(async () => {
    const lib = (name: string) => ({
      [`${name}/src/a`]: 'a',
      [`${name}/vx.config.mjs`]: `export default { name: '${name}', tasks: { build: ${task('mkdir -p dist && date +%N > dist/o', CACHED)} } }`,
    })
    await workspace(
      {
        ...lib('l1'),
        ...lib('l2'),
        'app/src/a': 'a',
        'app/vx.config.mjs': `export default { name: 'app', tasks: { build: ${task(
          'mkdir -p dist && cat ../l1/dist/o ../l2/dist/o src/a > dist/o',
          `dependsOn: ['l1#build', 'l2#build'], ${CACHED}`,
        )} } }`,
      },
      true,
    )
    await sh([CORE_BIN, 'run', 'app#build'], { CI: 'true', VX_DTE_RUN: crypto.randomUUID() })
    expect(await uploads()).toHaveLength(3)
    await writeFile(path.join(root, 'app/src/a'), 'b')
    await commit()
    await sh(['git', 'clean', '-fdXq', 'app', 'l1', 'l2'])
    await sh([CORE_BIN, 'run', 'app#build'], { CI: 'true', VX_DTE_RUN: crypto.randomUUID() })
    expect(await uploads()).toHaveLength(4)
  })
}, 60_000)

it('uploads a test without output files once when its worker saved it', async () => {
  await withStore(async () => {
    await workspace(
      {
        'app/src/a': 'a',
        'app/vx.config.mjs': `export default { name: 'app', tasks: { test: ${task('cat src/a', CACHED.replace("'dist/**'", ''))} } }`,
      },
      true,
    )
    const argv = [CORE_BIN, 'run', 'app#test', '--cache-download=toplevel']
    const said = await sh(argv, { CI: 'true', VX_DTE_RUN: crypto.randomUUID() })
    expect(await uploads()).toHaveLength(1)
    expect(Bun.stripANSI(said)).toContain('remote 1↑')
  })
}, 60_000)

it('saves a task over an uncached install whose ignored files differ between workers', async () => {
  const tests = ['t1', 't2', 't3', 't4']
  await workspace(
    {
      '.gitignore': 'dist\nnode_modules\n.vx/cache\n',
      'app/src/a': 'a',
      'app/vx.config.mjs': `export default { name: 'app', tasks: {
      install: ${task('mkdir -p node_modules && pwd > node_modules/state', "inputs: { files: ['src/**'] }, outputs: { files: ['node_modules/**'] }")},
      ${tests
        .map(
          (t) =>
            `${t}: ${task('sleep 4', `dependsOn: ['install'], inputs: { files: ['**'] }, outputs: { files: [] }, cache: true`)}`,
        )
        .join(',\n')} } }`,
    },
    false,
    "max: 2, cpu: 2, memory: '1GB'",
  )
  await dte(...tests.map((t) => `app#${t}`))
  const again = Bun.stripANSI(await dte(...tests.map((t) => `app#${t}`)))
  expect(again).toMatch(/cache[^]*?local 4✓/)
}, 90_000)

it('hits past a formatter that changed its input before an unrelated setup ran', async () => {
  const once = path.join(os.tmpdir(), `vx-once-${crypto.randomUUID()}`)
  await workspace({
    'app/src/a': 'a\n',
    'tools/vx.config.mjs': `export default { name: 'tools', tasks: { format: ${task('echo b > ../app/src/a')} } }`,
    // Its second try starts once the formatter is done.
    'app/vx.config.mjs': `export default { name: 'app', tasks: {
      setup: { exec: { command: 'sleep 1; [ -e ${once} ] || { touch ${once}; exit 1; }', retries: 1 }, inputs: { files: ['src/**'] } },
      build: ${task('mkdir -p dist && date +%N > dist/o', `dependsOn: ['setup'], ${CACHED}`)} } }`,
  })
  try {
    await dte('app#build')
    const built = await read('app/dist/o')
    await rm(once)
    await dte('tools#format', 'app#build')
    expect(await read('app/dist/o')).toBe(built)
  } finally {
    await rm(once, { force: true })
  }
}, 60_000)

it('ends beside a committed link to the folder it is in', async () => {
  await workspace({
    'lib/x': 'x\n',
    'app/src/a': 'a',
    'lib/vx.config.mjs': `export default { name: 'lib', tasks: { format: ${task('echo y > x')} } }`,
    'app/vx.config.mjs': `export default { name: 'app', tasks: { build: ${task('sleep 1; mkdir -p dist && echo o > dist/o', CACHED)} } }`,
  })
  await symlink('../lib', path.join(root, 'lib/self'))
  await commit()
  await dte('lib#format', 'app#build')
  expect(await read('app/dist/o')).toBe('o\n')
}, 60_000)
