// What a worker still saves of what it ran, and which copy goes home.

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
import { warned } from './warned.js'

const read = (f: string): Promise<string> => readFile(path.join(root, f), 'utf8')
// Each worker makes its own copy; here each one's differs, as a fetched file may.
it('saves a test under the key of its worker’s copy of an uncached setup', async () => {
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
  await dte(...tests.map((t) => `app#${t}`))
  const key = await read('app/gen/v')
  const other: string[] = []
  for (const t of tests) if ((await read(`app/dist/${t}`)) !== key) other.push(t)
  expect(other.length).toBeGreaterThan(0)
  // Each under the key its worker's copy gives: here, only this copy's are found.
  await sh(['rm', '-r', 'app/dist'])
  const said = await sh([CORE_BIN, 'run', ...tests.map((t) => `app#${t}`)])
  for (const t of tests) expect(await read(`app/dist/${t}`)).toBe(await read('app/gen/v'))
  expect(Bun.stripANSI(said)).not.toMatch(new RegExp(`${tests.length}↓`))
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
    // Each build once: under the key a later run asks for.
    expect(await uploads()).toHaveLength(2)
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

it.each([
  ['the files it declares, which each worker writes alike', 'echo 1 > node_modules/state', true],
  [
    'its inputs alone, where its files differ and it declares none',
    'pwd > node_modules/state',
    false,
  ],
])(
  'hits over an uncached install by %s',
  async (_, write, declared) => {
    const tests = ['t1', 't2', 't3', 't4']
    await workspace(
      {
        '.gitignore': 'dist\nnode_modules\n.vx/cache\n',
        'app/src/a': 'a',
        'app/vx.config.mjs': `export default { name: 'app', tasks: {
      install: ${task(`mkdir -p node_modules && ${write}`, `inputs: { files: ['src/**'] }${declared ? ", outputs: { files: ['node_modules/**'] }" : ''}`)},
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
  },
  90_000,
)

it('fails over a formatter that changed its input before it ran, as on one machine, and with a warning builds from it', async () => {
  const once = path.join(os.tmpdir(), `vx-once-${crypto.randomUUID()}`)
  await workspace({
    'app/src/a': 'a\n',
    'tools/vx.config.mjs': `export default { name: 'tools', tasks: { format: ${task('echo b > ../app/src/a')} } }`,
    // Its second try starts once the formatter is done.
    'app/vx.config.mjs': `export default { name: 'app', tasks: {
      setup: { exec: { command: 'sleep 1; [ -e ${once} ] || { touch ${once}; exit 1; }', retries: 1 }, inputs: { files: ['src/**'] } },
      build: ${task('mkdir -p dist && cat src/a > dist/o', `dependsOn: ['setup'], ${CACHED}`)} } }`,
  })
  try {
    await dte('app#build')
    await rm(once)
    await expect(dte('tools#format', 'app#build')).rejects.toThrow(
      'app#setup has another key on linux.small#1, so it did not run there: app/src/a',
    )
    await rm(once)
    await warned(async () => void (await dte('tools#format', 'app#build')))()
    expect(await read('app/dist/o')).toBe('b\n')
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

for (const [how, page, cached] of [
  ['removes', 'old', true],
  ['removes, uncached,', 'old', false],
  ['rewrites, uncached,', 'new', false],
] as const)
  it(`saves what stands on a library whose build ${how} a page git still holds`, async () => {
    await workspace({
      '.gitignore': 'out\n.vx/cache\n',
      'lib/src/new': 'new\n',
      [`lib/dist/${page}`]: 'stale\n',
      'lib/vx.config.mjs': `export default { name: 'lib', tasks: { build: ${task(
        'rm -rf dist && mkdir dist && cp src/* dist/',
        cached ? CACHED : CACHED.replace(', cache: true', ''),
      )} } }`,
      'app/src/a': 'a',
      'app/vx.config.mjs': `export default { name: 'app', tasks: { build: ${task(
        'mkdir -p out && ls ../lib/dist > out/o && cat ../lib/dist/new >> out/o',
        `dependsOn: ['lib#build'], ${CACHED.replace('dist', 'out')}`,
      )} } }`,
    })
    const said = async (): Promise<string> => Bun.stripANSI(await dte('app#build'))
    expect(await said()).not.toContain('[vx] app#build')
    await sh(['git', 'checkout', '-q', '.'])
    await sh(['git', 'clean', '-fdXq', 'app'])
    expect(await said()).toMatch(/└─ app#build ── .*restored/)
    expect(await readFile(path.join(root, 'app/out/o'), 'utf8')).toBe('new\nnew\n')
  }, 60_000)

it('saves what stands on a library put back while another task it depends on ran', async () => {
  const say = (file: string, wait = ''): string => `mkdir -p out && ${wait}cp src/a out/${file}`
  const on = (...ids: string[]): string =>
    `dependsOn: ${JSON.stringify(ids)}, `.replaceAll('"', "'")
  const OUT = CACHED.replace('dist', 'out')
  await workspace({
    '.gitignore': 'out\n.vx/cache\n',
    'lib/src/a': 'new\n',
    'lib/dist/a': 'stale\n',
    'lib/vx.config.mjs': `export default { name: 'lib', tasks: { build: ${task('mkdir -p dist && cp src/a dist/a', CACHED)} } }`,
    ...Object.fromEntries(['pre', 'mid', 'side', 'app'].map((p) => [`${p}/src/a`, '1\n'])),
    'pre/vx.config.mjs': `export default { name: 'pre', tasks: { build: ${task(say('o', 'sleep 0.7; '), OUT)} } }`,
    'side/vx.config.mjs': `export default { name: 'side', tasks: { build: ${task(say('o', 'sleep 2; '), OUT)} } }`,
    'mid/vx.config.mjs': `export default { name: 'mid', tasks: { build: ${task(say('o'), on('lib#build', 'pre#build') + OUT)} } }`,
    'app/vx.config.mjs': `export default { name: 'app', tasks: { build: ${task(say('o'), on('mid#build', 'side#build') + OUT)} } }`,
  })
  await dte('app#build')
  for (const p of ['pre', 'mid', 'side']) await writeFile(path.join(root, p, 'src/a'), '2\n')
  await sh(['git', 'checkout', '-q', 'lib'])
  await commit()
  await sh(['git', 'clean', '-fdXq', 'pre', 'mid', 'side', 'app'])
  expect(await dte('app#build')).not.toContain('is not saved')
}, 60_000)

// Off CI a worker reads the remote cache and writes none of it.
it('brings files home off CI under keys no later run takes', async () => {
  await withStore(async () => {
    const build = (name: string): string =>
      `export default { name: '${name}', tasks: { build: ${task('mkdir -p dist && echo o > dist/o', CACHED)} } }`
    await workspace(
      {
        'app/src/a': 'a',
        'app/vx.config.mjs': build('app'),
        'web/src/a': 'a',
        'web/vx.config.mjs': build('web'),
      },
      true,
    )
    const env = { CI: '', GITHUB_ACTIONS: '' }
    await sh([CORE_BIN, 'run', 'app#build', 'web#build'], {
      ...env,
      VX_DTE_RUN: crypto.randomUUID(),
    })
    expect([await read('app/dist/o'), await read('web/dist/o')]).toEqual(['o\n', 'o\n'])
    await sh(['rm', '-r', 'app/dist', '.vx/cache'])
    expect(Bun.stripANSI(await sh([CORE_BIN, 'run', 'app#build'], env))).toContain('local 1↑')
  })
}, 60_000)
