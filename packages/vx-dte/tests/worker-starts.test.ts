// What a task's command finds on a worker: the bytes one machine would start
// it from, whatever a failed try, an earlier task or the last run left there.

import { expect, it } from 'bun:test'
import { existsSync } from 'node:fs'
import { appendFile, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { CORE_BIN, DTE, LOCAL } from './local-e2e-fixture.js'
import { CACHED, commit, dte, replayed, root, sh, task, workspace } from './worker-fixture.js'

const read = (f: string): Promise<string> => readFile(path.join(root, f), 'utf8')

const SHARED = (types: string, rules = ''): string => `import { dte } from ${JSON.stringify(DTE)}
import { local } from ${JSON.stringify(LOCAL)}
export default { ${rules} plugins: [dte({ workers: { ${types} }, adapter: local() })] }
`
const one = (name: string): string =>
  `${name}: { machines: { small: { max: 1, cpu: 2, memory: '1GB' } } }`

/** A file each command makes on its first try, in no worker's checkout. */
async function withOnce(run: (once: string) => Promise<void>): Promise<void> {
  const once = path.join(os.tmpdir(), `vx-once-${crypto.randomUUID()}`)
  try {
    await run(once)
  } finally {
    await rm(once, { recursive: true, force: true })
  }
}

for (const cache of ['', ', cache: true'])
  it(`starts a retry from the committed output, not from what the failed try wrote${cache === '' ? ', uncached' : ''}`, async () => {
    await withOnce(async (once) => {
      await workspace({
        'app/src/a': 'a',
        'app/gen/list': 'base\n',
        'app/vx.config.mjs': `export default { name: 'app', tasks: {
          gen: { exec: { command: 'echo g >> gen/list; [ -e ${once} ] || { touch ${once}; rm -f gen/kept; exit 1; }', retries: 1 }, inputs: { files: ['src/**'] }, outputs: { files: ['gen/**'] }${cache} },
          build: ${task('mkdir -p dist && cat gen/list > dist/o', `dependsOn: ['gen'], ${CACHED}`)} } }`,
        'app/gen/kept': 'kept\n',
      })
      await dte('app#build')
      expect(await read('app/dist/o')).toBe('base\ng\n')
      expect(await replayed(['app#build'])).toBe('base\ng\n')
      expect(await read('app/gen/kept')).toBe('kept\n')
    })
  }, 60_000)

for (const cache of ['', ', cache: true'])
  it(`starts a retry from its dependency's files in a folder both fill${cache === '' ? ', uncached' : ''}`, async () => {
    await withOnce(async (once) => {
      await workspace({
        '.vx/workspace.mjs': SHARED(one('linux'), 'run: { rules: { exclusiveOutputs: false } },'),
        'app/src/a': 'a',
        'app/fail.sh': `cat dist/a dist/b > seen; find dist | sort >> seen
if [ ! -e ${once} ]; then
  touch ${once}; echo bad >> dist/a; rm dist/b; mkdir -p dist/b dist/n; echo bad > dist/b/x; echo bad > dist/n/x; exit 1
fi
mv seen dist/seen
`,
        'app/vx.config.mjs': `export default { name: 'app', tasks: {
          make: ${task('mkdir -p dist && echo a > dist/a && echo b > dist/b', `inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }${cache}`)},
          add: { dependsOn: ['make'], exec: { command: 'sh fail.sh', retries: 1 }, inputs: { files: ['src/**', 'fail.sh'] }, outputs: { files: ['dist/**'] }${cache} },
          read: ${task('mkdir -p out && cat dist/seen > out/o && find dist | sort >> out/o', `dependsOn: ['add'], inputs: { files: ['src/**'] }, outputs: { files: ['out/**'] }, cache: true`)} } }`,
      })
      await dte('app#read')
      expect(await read('app/out/o')).toBe(
        'a\nb\ndist\ndist/a\ndist/b\ndist\ndist/a\ndist/b\ndist/seen\n',
      )
    })
  }, 60_000)

it('starts an uncached build from the committed output, not from its last one', async () => {
  await workspace({
    'app/in': '1\n',
    'app/gen/list': 'base\n',
    'app/vx.config.mjs': `export default { name: 'app', tasks: { gen: ${task('cat in >> gen/list', "inputs: { files: ['in'] }, outputs: { files: ['gen/**'] }")} } }`,
  })
  for (const n of ['1\n', '2\n', '3\n']) {
    await writeFile(path.join(root, 'app/in'), n)
    await dte('app#gen')
    expect(await read('app/gen/list')).toBe(`base\n${n}`)
  }
}, 60_000)

for (const cache of ['', ', cache: true'])
  it(`starts a build from the output as edited here, on every run${cache === '' ? ', uncached' : ''}`, async () => {
    await workspace({
      'app/in': '1\n',
      'app/gen/list': 'base\n',
      'app/gen/run.sh': 'true\n',
      'app/vx.config.mjs': `export default { name: 'app', tasks: { gen: ${task('cat in >> gen/list; stat -c %a gen/run.sh >> gen/list', `inputs: { files: ['in'] }, outputs: { files: ['gen/**'] }${cache}`)} } }`,
    })
    await appendFile(path.join(root, 'app/gen/list'), 'mine\n')
    await sh(['chmod', '755', 'app/gen/run.sh'])
    for (const n of ['1\n', '2\n', '3\n']) {
      await writeFile(path.join(root, 'app/in'), n)
      await dte('app#gen')
      expect(await read('app/gen/list')).toBe(`base\nmine\n${n}755\n`)
    }
  }, 60_000)

it('builds a committed output whose folder was deleted here before the run', async () => {
  await workspace({
    'app/src/a': 'a\n',
    'app/out/a': 'a\n',
    'app/vx.config.mjs': `export default { name: 'app', tasks: { docs: ${task('mkdir -p out && cat src/a > out/a && ls out > out/list', "inputs: { files: ['src/**'] }, outputs: { files: ['out/**'] }, cache: true")} } }`,
  })
  for (const text of ['a\n', 'b\n']) {
    await writeFile(path.join(root, 'app/src/a'), text)
    await rm(path.join(root, 'app/out'), { recursive: true })
    await dte('app#docs')
    expect(await read('app/out/a')).toBe(text)
  }
}, 60_000)

it('refuses an uncached task whose inputs hold a file git does not track', async () => {
  await workspace({
    'app/src/a': 'a',
    'app/vx.config.mjs': `export default { name: 'app', tasks: {
      gen: ${task('mkdir -p gen && cat src/* > gen/all', "inputs: { files: ['src/**'] }, outputs: { files: ['gen/**'] }")},
      build: ${task('mkdir -p dist && cat gen/all > dist/o', `dependsOn: ['gen'], ${CACHED}`)} } }`,
  })
  await writeFile(path.join(root, 'app/src/new'), 'new')
  await expect(dte('app#build')).rejects.toThrow(
    'app#gen keys app/src/new, which git does not track',
  )
}, 60_000)

it('refuses a worker whose runtime an uncached task’s inputs name answers otherwise', async () => {
  await workspace({
    'app/src/a': 'a',
    // The checkout's own path, so no worker's answer is the run's.
    'app/vx.config.mjs': `export default { name: 'app', tasks: { gen: ${task('mkdir -p gen && echo o > gen/o', `inputs: { files: ['src/**'], runtime: ['git rev-parse --git-dir | wc -c'] }, outputs: { files: ['gen/**'] }`)} } }`,
  })
  await expect(dte('app#gen')).rejects.toThrow('answers')
}, 60_000)

it('gives a test on another worker its dependency’s folder without the committed file it deleted', async () => {
  await workspace({
    '.vx/workspace.mjs': SHARED(`${one('a')}, ${one('b')}`),
    'app/src/a': 'a',
    'app/gen/old/x': 'old\n',
    'app/gen/keep': 'keep\n',
    'app/vx.config.mjs': `export default { name: 'app', tasks: {
      gen: { exec: { command: 'rm -r gen/old && echo n > gen/new', worker: 'a' }, inputs: { files: ['src/**'] }, outputs: { files: ['gen/**'] }, cache: true },
      build: { exec: { command: 'mkdir -p dist && find gen | sort > dist/o', worker: 'b' }, dependsOn: ['gen'], ${CACHED} } } }`,
  })
  await dte('app#build')
  expect(await read('app/dist/o')).toBe('gen\ngen/keep\ngen/new\n')
}, 60_000)

it('fails a test whose worker’s copy of a setup wrote no output', async () => {
  await withOnce(async (once) => {
    await workspace({
      '.vx/workspace.mjs': SHARED(`${one('a')}, ${one('b')}`),
      'app/src/a': 'a',
      'app/vx.config.mjs': `export default { name: 'app', tasks: {
        setup: { exec: { command: '[ -e ${once} ] && exit 0; touch ${once}; mkdir -p gen; echo v > gen/v' }, inputs: { files: ['src/**'] }, outputs: { files: ['gen/v'] } },
        first: { exec: { command: 'cat gen/v', worker: 'a' }, dependsOn: ['setup'], inputs: { files: ['src/**'] } },
        // Holds b until the setup ran on a: its copy there is the second.
        hold: { exec: { command: 'until [ -e ${once} ]; do sleep 0.05; done', worker: 'b' }, inputs: { files: ['src/**'] }, outputs: { files: [] } },
        test: { exec: { command: 'cat gen/v || echo none', worker: 'b' }, dependsOn: ['setup', 'hold'], inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true } } }`,
    })
    await expect(dte('app#first', 'app#test')).rejects.toThrow(
      'app#setup ran again for it and failed (no file matched gen/v)',
    )
  })
}, 60_000)

it('tries a worker’s copy of a setup as often as the setup itself', async () => {
  await withOnce(async (once) => {
    const setup = (retries: number): string => `export default { name: 'app', tasks: {
      setup: { exec: { command: 'mkdir -p ${once}; echo x >> ${once}/$PPID; echo x >> tries; [ $(wc -l < tries) -ge 2 ] && mkdir -p gen && echo v > gen/v', retries: ${retries} }, inputs: { files: ['src/**'] }, outputs: { files: ['gen/v'] } },
      first: { exec: { command: 'cat gen/v', worker: 'a' }, dependsOn: ['setup'], inputs: { files: ['src/**'] } },
      test: { exec: { command: 'cat gen/v', worker: 'b' }, dependsOn: ['setup'], inputs: { files: ['src/**'] } } } }`
    await workspace({
      '.vx/workspace.mjs': SHARED(`${one('a')}, ${one('b')}`),
      '.gitignore': 'dist\ngen\ntries\n.vx/cache\n',
      'app/src/a': 'a',
      'app/vx.config.mjs': setup(1),
    })
    await dte('app#first', 'app#test')
    await writeFile(path.join(root, 'app/vx.config.mjs'), setup(0))
    await commit()
    await expect(dte('app#first', 'app#test')).rejects.toThrow('exit 1')
  })
}, 90_000)

it('starts a retry with the output folder itself gone, as the first try found it', async () => {
  await withOnce(async (once) => {
    await workspace({
      'app/src/a': 'a',
      'app/vx.config.mjs': `export default { name: 'app', tasks: { build: { exec: { command: 'cp -r src dist; [ -e ${once} ] || { touch ${once}; exit 1; }', retries: 1 }, inputs: { files: ['src/**'] }, outputs: { files: ['dist'] }, cache: true } } }`,
    })
    await dte('app#build')
    expect(await sh(['find', 'app/dist', '-type', 'f'])).toBe('app/dist/a\n')
  })
}, 60_000)

it('saves a dependant though another task hard-linked the output it read', async () => {
  await workspace({
    'lib/src/a': 'a',
    'lib/vx.config.mjs': `export default { name: 'lib', tasks: {
      build: ${task('mkdir -p dist && echo a > dist/a', CACHED)},
      pack: ${task('sleep 1; mkdir -p out && ln dist/a out/a', "dependsOn: ['build'], inputs: { files: ['src/**'] }, outputs: { files: ['out/**'] }, cache: true")} } }`,
    'app/src/a': 'a',
    'app/vx.config.mjs': `export default { name: 'app', tasks: { build: ${task('mkdir -p dist && cat ../lib/dist/a > dist/o; sleep 2', `dependsOn: ['lib#build'], ${CACHED}`)} } }`,
  })
  expect(await dte('lib#pack', 'app#build')).not.toContain('not saved')
  expect(Bun.stripANSI(await sh([CORE_BIN, 'run', 'lib#pack', 'app#build']))).toMatch(/3✓/)
}, 60_000)

it('runs a task keyed on a file named through a committed linked folder', async () => {
  await workspace({
    'app/data/v': 'v\n',
    'app/src/a': 'a',
    'app/vx.config.mjs': `export default { name: 'app', tasks: { build: ${task('mkdir -p dist && cat link/v > dist/o', `inputs: { files: ['link/v'] }, outputs: { files: ['dist/**'] }, cache: true`)} } }`,
  })
  await sh(['ln', '-s', 'data', 'app/link'])
  await commit()
  expect(await dte('app#build')).not.toContain('not saved')
  expect(await read('app/dist/o')).toBe('v\n')
}, 60_000)

it('saves no test whose copy of an ignored file differs, behind more declarations than an order names', async () => {
  const tests = ['t1', 't2']
  const many = Array.from({ length: 60 }, (_, i) => i)
  await workspace({
    '.vx/workspace.mjs': SHARED(`${one('a')}, ${one('b')}`),
    '.gitignore': 'dist\ngen\n.vx/cache\n',
    'app/src/a': 'a',
    ...Object.fromEntries(
      many.map((i) => [
        `libs/l${i}/vx.config.mjs`,
        `export default { name: 'l${i}', tasks: { b: { inputs: { files: ['src/${'x'.repeat(1_200)}${i}/**'] } } } }`,
      ]),
    ),
    'app/vx.config.mjs': `export default { name: 'app', tasks: {
      setup: ${task('mkdir -p gen && pwd > gen/v', "inputs: { files: ['src/**'] }, outputs: { files: ['gen/v'] }")},
      ${tests
        .map(
          (t, i) =>
            `${t}: { exec: { command: 'mkdir -p dist && cat gen/v > dist/${t}', worker: '${'ab'[i]}' }, dependsOn: ['setup', ${many.map((n) => `'l${n}#b'`).join(',')}], inputs: { files: ['gen/v'], tasks: [${many.map((n) => `'l${n}#b'`).join(',')}] }, outputs: { files: ['dist/${t}'] }, cache: true }`,
        )
        .join(',\n')} } }`,
  })
  const said = await dte(...tests.map((t) => `app#${t}`))
  const key = await read('app/gen/v')
  for (const t of tests)
    expect(said.includes(`app#${t}: \`app/gen/v\` changed after its key was taken`)).toBe(
      (await read(`app/dist/${t}`)) !== key,
    )
  expect(await read('app/dist/t1')).not.toBe(await read('app/dist/t2'))
}, 60_000)

it('shows what a task had printed when its run was stopped', async () => {
  await workspace({
    'app/src/a': 'a',
    'app/vx.config.mjs': `export default { name: 'app', tasks: { hang: ${task('echo line; touch ../started; sleep 60')} } }`,
  })
  const run = Bun.spawn([CORE_BIN, 'run', 'app#hang'], {
    cwd: root,
    env: {
      ...process.env,
      VX_CACHE_DIR: path.join(root, '.vx/cache'),
      VX_DTE_RUN: crypto.randomUUID(),
    },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const out = new Response(run.stdout).text()
  await Bun.sleep(4_000)
  run.kill('SIGTERM')
  await run.exited
  expect(await out).toMatch(/^line$/m)
}, 60_000)

it('lays a file where a task before it made a folder, on a worker that ran neither', async () => {
  await workspace({
    '.vx/workspace.mjs': SHARED(
      `${one('a')}, ${one('b')}`,
      'run: { rules: { exclusiveOutputs: false } },',
    ),
    'app/src/a': 'a',
    'app/vx.config.mjs': `export default { name: 'app', tasks: {
      build: { exec: { command: 'mkdir -p dist/x && echo f > dist/x/f', worker: 'a' }, ${CACHED} },
      post: { dependsOn: ['build'], exec: { command: 'rm -r dist/x && echo x > dist/x', worker: 'a' }, ${CACHED} },
      read: { dependsOn: ['build', 'post'], exec: { command: 'mkdir -p out && cat dist/x > out/o', worker: 'b' }, inputs: { files: ['src/**'] }, outputs: { files: ['out/**'] }, cache: true } } }`,
  })
  await dte('app#read')
  expect(await read('app/out/o')).toBe('x\n')
}, 60_000)

it('keeps the page of a deleted source out of a committed output, on every run', async () => {
  // A record of the pages: only one that it names is removed.
  const tool =
    'for f in $(cat out/.rec); do [ -e src/$f ] || rm -f out/$f; done; for f in $(ls src); do grep -qx $f out/.rec || cp src/$f out/$f; done; ls src > out/.rec'
  await workspace({
    'app/src/a': 'a\n',
    'app/src/b': 'b\n',
    'app/out/a': 'a\n',
    'app/out/b': 'b\n',
    'app/out/.rec': 'a\nb\n',
    'app/vx.config.mjs': `export default { name: 'app', tasks: { docs: ${task(tool, "inputs: { files: ['src/**'] }, outputs: { files: ['out/**'], clean: false }, cache: true")} } }`,
  })
  await rm(path.join(root, 'app/src/a'))
  for (let i = 0; i < 3; i++) {
    await dte('app#docs')
    expect(existsSync(path.join(root, 'app/out/a'))).toBe(false)
    expect(await read('app/out/b')).toBe('b\n')
  }
}, 60_000)

/** A page for each source, and one record of what it built, as an incremental compiler keeps. */
const RECORDED = `mkdir -p dist; touch dist/.rec; : > .new
for f in src/*; do n=\${f##*/}; l="$n $(cat $f)"; echo "$l" >> .new; grep -qxF "$l" dist/.rec || cp $f dist/$n; done
while read n v; do [ -e src/$n ] || rm -f dist/$n; done < dist/.rec
cat .new > dist/.rec; rm .new
`

/** A library whose committed `dist` is kept from build to build, and an app of its pages. */
async function recorded(): Promise<void> {
  await workspace({
    '.gitignore': 'out\n.new\n.vx/cache\n',
    'lib/src/x': 'x\n',
    'lib/src/y': 'y\n',
    'lib/tool.sh': RECORDED,
    'lib/vx.config.mjs': `export default { name: 'lib', tasks: { build: ${task('sh tool.sh', "inputs: { files: ['src/**', 'tool.sh'] }, outputs: { files: ['dist/**'], clean: false }, cache: true")} } }`,
    'app/src/a': 'a\n',
    'app/vx.config.mjs': `export default { name: 'app', tasks: { build: ${task(
      'mkdir -p out && cp ../lib/dist/* out/',
      `dependsOn: ['lib#build'], inputs: { files: ['src/**'] }, outputs: { files: ['out/**'] }, cache: true`,
    )} } }`,
  })
  await dte('app#build')
  await commit()
}
/** `git stash`, a build of what git holds, `git stash pop`. */
async function stashed(): Promise<void> {
  await sh(['git', '-c', 'user.email=t@vx.local', '-c', 'user.name=t', 'stash', '-qu'])
  await dte('app#build')
  await sh(['git', 'checkout', '-q', '.'])
  await sh(['git', 'clean', '-fdq', 'lib', 'app'])
  await sh(['git', 'stash', 'pop', '-q'])
}
const pages = async (): Promise<string[]> => {
  const at = async (dir: string) =>
    Promise.all(
      (await sh(['ls', dir]))
        .split('\n')
        .filter(Boolean)
        .map(async (f) => `${f}=${await read(`${dir}/${f}`)}`),
    )
  const lib = await at('lib/dist')
  expect(await at('app/out')).toEqual(lib)
  return lib
}

// The record popped from the stash named the new page as built, and no worker
// had it: the page was missing from the app, then deleted here (2026-12-24).
it('gives a worker the pages a record popped from a stash names', async () => {
  await recorded()
  await writeFile(path.join(root, 'lib/src/z'), 'z\n')
  await sh(['git', 'add', 'lib/src/z'])
  await dte('app#build')
  await stashed()
  await dte('app#build')
  await writeFile(path.join(root, 'lib/src/x'), 'x2\n')
  await dte('app#build')
  expect(await pages()).toEqual(['x=x2\n', 'y=y\n', 'z=z\n'])
  await dte('app#build')
  expect(await pages()).toEqual(['x=x2\n', 'y=y\n', 'z=z\n'])
  // Its source deleted, its page goes: the worker had it to remove.
  await sh(['git', 'rm', '-qf', 'lib/src/z'])
  await dte('app#build')
  expect(await pages()).toEqual(['x=x2\n', 'y=y\n'])
}, 60_000)

// Each worker asked git for a blob of a text only this machine holds, and the
// run failed until the page's deletion was committed (2026-12-24).
it('builds on a worker from committed outputs a person’s stash changed', async () => {
  await recorded()
  await writeFile(path.join(root, 'lib/src/y'), 'y2\n')
  await dte('app#build')
  await stashed()
  await rm(path.join(root, 'lib/src/y'))
  await dte('app#build')
  expect(await pages()).toEqual(['x=x\n'])
  await stashed()
  await dte('app#build')
  expect(await pages()).toEqual(['x=x\n'])
}, 60_000)

// Sent as `dist/z`, the page took the link's place on the worker, and git's
// ignored files were sent with it.
it('gives a worker the pages behind an output link where they lie, and no ignored file', async () => {
  await recorded()
  await rename(path.join(root, 'lib/dist'), path.join(root, 'lib/build'))
  await symlink('build', path.join(root, 'lib/dist'))
  await writeFile(path.join(root, '.gitignore'), 'out\n.new\n.vx/cache\n*.log\n')
  const config = path.join(root, 'app/vx.config.mjs')
  await writeFile(
    config,
    (await readFile(config, 'utf8')).replace('../lib/dist/*', '../lib/build/*'),
  )
  await commit()
  await writeFile(path.join(root, 'lib/src/z'), 'z\n')
  await sh(['git', 'add', 'lib/src/z'])
  await dte('app#build')
  await stashed()
  await writeFile(path.join(root, 'lib/dist/big.log'), 'big\n')
  await writeFile(path.join(root, 'lib/src/x'), 'x2\n')
  await dte('app#build')
  expect((await sh(['ls', 'app/out'])).trim().split('\n')).toEqual(['x', 'y', 'z'])
  expect(await read('app/out/x')).toBe('x2\n')
}, 60_000)

/** The folders of `dist`, each with its rights. */
const LIST = 'for d in $(find dist -type d | sort); do echo $d $(ls -ld $d | cut -c1-10); done'

// An entry holds files: a found folder the second step removed or closed came
// back from it, on every machine of the run and from every hit (2026-12-26).
it('leaves the folders a second step removed or closed so on every machine, and saves no entry', async () => {
  await workspace({
    '.vx/workspace.mjs': SHARED(
      `${one('a')}, ${one('b')}`,
      'run: { rules: { exclusiveOutputs: false } },',
    ),
    'app/src/a': 'a',
    'app/vx.config.mjs': `export default { name: 'app', tasks: {
      make: { exec: { command: 'umask 022; mkdir -p dist/keys dist/tmp/in dist/shut && echo k > dist/keys/k && echo s > dist/shut/s', worker: 'a' }, ${CACHED} },
      tidy: { dependsOn: ['make'], exec: { command: 'find dist -type d -empty -delete; rmdir dist/tmp; chmod 700 dist/keys; chmod 555 dist/shut', worker: 'a' }, ${CACHED} },
      build: { dependsOn: ['make', 'tidy'], exec: { command: 'mkdir -p out && ${LIST} > out/o', worker: 'b' }, inputs: { files: ['src/**'] }, outputs: { files: ['out/**'] }, cache: true } } }`,
    '.gitignore': 'dist\nout\n.vx/cache\n',
  })
  const right = 'dist drwxr-xr-x\ndist/keys drwx------\ndist/shut dr-xr-xr-x\n'
  const here = async (): Promise<string> => sh(['sh', '-c', `cd app && ${LIST}`])
  await dte('app#build')
  expect(await read('app/out/o')).toBe(right)
  expect(await here()).toBe(right)
  await sh(['sh', '-c', 'chmod 755 app/dist/shut; rm -r app/dist app/out'])
  await sh([CORE_BIN, 'run', 'app#build'])
  expect(await here()).toBe(right)
  await sh(['chmod', '755', 'app/dist/shut'])
}, 60_000)

it('starts a retry with the folders the failed try removed or closed', async () => {
  await withOnce(async (once) => {
    await workspace({
      '.vx/workspace.mjs': SHARED(one('linux'), 'run: { rules: { exclusiveOutputs: false } },'),
      'app/src/a': 'a',
      'app/add.sh': `${LIST} > seen
[ -e ${once} ] || { touch ${once}; rm -r dist/e; ln -s ../src dist/e; chmod 700 dist/d; exit 1; }
mv seen dist/seen
`,
      'app/vx.config.mjs': `export default { name: 'app', tasks: {
        make: ${task('umask 022; mkdir -p dist/d dist/e/f && echo x > dist/d/x', CACHED)},
        add: { dependsOn: ['make'], exec: { command: 'sh add.sh', retries: 1 }, inputs: { files: ['src/**', 'add.sh'] }, outputs: { files: ['dist/**'] }, cache: true } } }`,
    })
    await dte('app#add')
    const right = 'dist drwxr-xr-x\ndist/d drwxr-xr-x\ndist/e drwxr-xr-x\ndist/e/f drwxr-xr-x\n'
    expect(await read('app/dist/seen')).toBe(right)
    expect(await sh(['sh', '-c', `cd app && ${LIST}`])).toBe(right)
  })
}, 60_000)

it('saves a second step that closed a folder and wrote into it', async () => {
  await withOnce(async (ran) => {
    await workspace({
      '.vx/workspace.mjs': SHARED(one('linux'), 'run: { rules: { exclusiveOutputs: false } },'),
      'app/src/a': 'a',
      'app/vx.config.mjs': `export default { name: 'app', tasks: {
        make: ${task('umask 022; mkdir -p dist/keys && echo k > dist/keys/k', CACHED)},
        add: ${task(`echo r >> ${ran}; chmod 700 dist/keys; echo n > dist/keys/n`, `dependsOn: ['make'], ${CACHED}`)} } }`,
    })
    for (let i = 0; i < 2; i++) {
      await rm(path.join(root, 'app/dist'), { recursive: true, force: true })
      await dte('app#add')
      expect(await sh(['sh', '-c', `cd app && ${LIST}`])).toBe(
        'dist drwxr-xr-x\ndist/keys drwx------\n',
      )
    }
    expect(await readFile(ran, 'utf8')).toBe('r\n')
  })
}, 60_000)
