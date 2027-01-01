// How often a run asks git must not grow with its tasks. Each shape here
// started one `git ls-files`, `check-ignore` or `cat-file` per package, per
// task or per file, each on the thread that starts tasks (2026-12-22).

import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { addProject, git, gitInitCommit, makeWorkspace } from './helpers/workspace.js'
import { vxSync } from './helpers/vx.js'
import { warnOnMove } from './helpers/warn-on-move.js'

warnOnMove()

const TIMEOUT = 90_000
let root = ''
let log = ''

beforeEach(async () => {
  root = await makeWorkspace({ prefix: 'vx-git-flat-' })
  log = path.join(root, '.git', 'calls.log')
  const shim = path.join(root, '.git', 'shim')
  await mkdir(shim)
  await writeFile(
    path.join(shim, 'git'),
    `#!/bin/sh\necho "$@" >> ${log}\nexec ${Bun.which('git')} "$@"\n`,
  )
  await chmod(path.join(shim, 'git'), 0o755)
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const put = (rel: string, body: string) => Bun.write(path.join(root, rel), body)
const PACKAGES = ['a', 'b', 'c', 'd', 'e']

/** Every package, each keyed on the ones before it. */
async function packages(tasks: (name: string, before: string[]) => string): Promise<void> {
  for (const [i, name] of PACKAGES.entries())
    await addProject(root, name, {
      config: `export default { tasks: { ${tasks(name, PACKAGES.slice(0, i))} } }\n`,
      files: { 'src/a.txt': name },
    })
}

/** Runs everything; the git calls of the run itself (`command`), and its cache line. */
async function run(command: string, ...args: string[]): Promise<{ calls: string[]; text: string }> {
  const env = { PATH: `${path.join(root, '.git', 'shim')}:${process.env['PATH']}` }
  const lock = vxSync(root, ['lock'], { env })
  if (lock.code !== 0) {
    console.error(lock.text)
    throw new Error(lock.text)
  }
  await writeFile(log, '')
  const r = vxSync(root, ['run', ...args, '--all'], { env, bin: BIN })
  if (r.code !== 0) throw new Error(r.text)
  const calls = (await readFile(log, 'utf8')).split('\n').filter((l) => l.includes(command))
  return { calls, text: r.text }
}
const BIN = path.resolve(import.meta.dir, '../src/bin.ts')
const relists = (calls: string[]): string[] => calls.filter((l) => l.includes('--others'))

const COPY = (to: string): string => `exec: { command: 'mkdir -p ${to} && cp src/a.txt ${to}/' }`

it.each([
  ['dist/**', '**'],
  ['dist', '**'],
  ['dist/lib/**', '**'],
  ['dist/*.txt', '**'],
  ['src/gen', 'src/**'],
])(
  'an ignored output %s under inputs %s lists nothing again',
  async (out, input) => {
    const dir = out.replace(/\/\*.*/, '')
    await packages(
      (_, before) => `build: { ${COPY(dir)}, cache: true,
        dependsOn: ${JSON.stringify(before.map((b) => `${b}#build`))},
        inputs: { files: ['${input}'] }, outputs: { files: ['${out}'] } },
        test: { exec: { command: 'cat ${dir}/a.txt' }, cache: true, dependsOn: ['build'],
        inputs: { files: ['${input}'] }, outputs: { files: [] } }`,
    )
    await put('.gitignore', '.vx/cache\ndist\ngen\n')
    gitInitCommit(root)
    expect(relists((await run('ls-files', 'test')).calls)).toEqual([])
    await put('packages/a/src/a.txt', 'edited')
    expect(relists((await run('ls-files', 'test')).calls)).toEqual([])
  },
  TIMEOUT,
)

it.each([
  ['gen/**', 'src/**'],
  ['src/gen.ts', 'src/a.txt'],
])(
  'an uncached step that makes the ignored %s lists no package again',
  async (out, input) => {
    const make = out === 'gen/**' ? 'mkdir gen && cp src/a.txt gen/' : `cp src/a.txt ${out}`
    await packages(
      () => `gen: { exec: { command: '${make}' }, cache: false,
        inputs: { files: ['src/a.txt'] }, outputs: { files: ['${out}'] } },
        build: { ${COPY('dist')}, cache: true, dependsOn: ['gen'],
        inputs: { files: ['${input}'] }, outputs: { files: ['dist/**'] } }`,
    )
    await put('.gitignore', '.vx/cache\ndist\ngen\ngen.ts\n')
    gitInitCommit(root)
    // Nothing made yet, as in each CI job.
    expect(relists((await run('ls-files', 'build')).calls)).toEqual([])
  },
  TIMEOUT,
)

it.each([
  ['a file', 'echo x > .lintcache'],
  ['a file by a pattern', 'echo x > a.tsbuildinfo'],
  ['a folder', 'mkdir -p .tool/x && echo x > .tool/x/y'],
])(
  'an uncached step that leaves %s git ignores has one package listed at most',
  async (_, leave) => {
    await packages(
      () => `lint: { exec: { command: '${leave}' }, cache: false,
        inputs: { files: ['src/a.txt'] }, outputs: { files: [] } },
        build: { ${COPY('dist')}, cache: true, dependsOn: ['lint'],
        inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] } }`,
    )
    await put('.gitignore', '.vx/cache\ndist\n.lintcache\n*.tsbuildinfo\n.tool\n')
    gitInitCommit(root)
    const { calls } = await run('', 'build')
    expect(relists(calls).length).toBeLessThanOrEqual(1)
    expect(calls.filter((l) => l.includes('check-ignore')).length).toBeLessThanOrEqual(3)
  },
  TIMEOUT,
)

it.each(['src/**', '**'])(
  'a new file is an input though one of its name lies in an ignored folder: %s',
  async (input) => {
    const step = (cmd: string, deps: string) => `lint: { exec: { command: '${cmd}' }, cache: false,
      dependsOn: [${deps}], inputs: { files: ['in.txt'] }, outputs: { files: [] } },
      build: { exec: { command: 'mkdir -p dist && cat src/* > dist/o' }, cache: true,
      dependsOn: ['lint'], inputs: { files: ['${input}'] }, outputs: { files: ['dist/**'] } }`
    const add = async (name: string, cmd: string, deps: string, files: Record<string, string>) =>
      await addProject(root, name, {
        config: `export default { tasks: { ${step(cmd, deps)} } }\n`,
        files: { 'src/a.txt': name, ...files },
      })
    await add('a', 'cp in.txt gen/new.txt', '', { 'in.txt': '1', 'gen/keep': '' })
    await add('b', 'cp ../in.txt src/new.txt', `'a#build'`, { 'in.txt': '1' })
    await put('packages/in.txt', 'one')
    await put('.gitignore', '.vx/cache\ndist\ngen\n')
    git(root, 'add', '-f', 'packages/a/gen/keep')
    gitInitCommit(root)
    await run('ls-files', 'build')
    await rm(path.join(root, 'packages/a/gen/new.txt'))
    await rm(path.join(root, 'packages/b/src/new.txt'))
    await put('packages/in.txt', 'two')
    await run('ls-files', 'build')
    expect(await readFile(path.join(root, 'packages/b/dist/o'), 'utf8')).toBe('btwo')
  },
  TIMEOUT,
)

it(
  'a package used from its source, with an ignored folder written beside it, is not listed per dependant',
  async () => {
    await packages(
      (_, before) => `src: { inputs: { files: ['**'] } },
        test: { ${COPY('coverage')}, cache: true,
        dependsOn: ${JSON.stringify(before.map((b) => `${b}#src`))},
        inputs: { files: ['src/**'] }, outputs: { files: ['coverage/**'] } }`,
    )
    await put('.gitignore', '.vx/cache\ncoverage\n')
    gitInitCommit(root)
    expect(relists((await run('ls-files', 'test')).calls)).toEqual([])
    await put('packages/a/src/a.txt', 'edited')
    expect(relists((await run('ls-files', 'test')).calls)).toEqual([])
  },
  TIMEOUT,
)

it(
  'an ignored folder no task declares is asked about once, not by each task above it',
  async () => {
    await packages(
      (_, before) => `build: { exec: { command: 'mkdir -p .tool && date +%N > .tool/x && echo hi' },
        cache: true, dependsOn: ${JSON.stringify(before.map((b) => `${b}#build`))},
        inputs: { files: ['**'] }, outputs: { files: [] } }`,
    )
    await put('.gitignore', '.vx/cache\n.tool\n')
    gitInitCommit(root)
    // One for each package's folder; every task above a package asked again.
    expect(relists((await run('ls-files', 'build')).calls).length).toBeLessThanOrEqual(
      PACKAGES.length,
    )
  },
  TIMEOUT,
)

it.each([
  ['a file each package holds', '.env.local', ''],
  ['a file each command writes', '', 'echo x > .eslintcache;'],
  ['a file under a pattern each command writes', '', 'date +%N > tsconfig.tsbuildinfo;'],
  ['a folder each command writes', '', 'mkdir -p coverage; date +%N > coverage/x;'],
])(
  'an ignored path under the inputs, %s, is not asked about per package',
  async (_, held, write) => {
    await packages(
      (
        name,
        before,
      ) => `build: { exec: { command: '${write}rm -rf dist; mkdir dist; cp src/a.txt dist/' },
        cache: true, dependsOn: ${JSON.stringify(before.map((b) => `${b}#build`))},
        inputs: { files: ['**'] }, outputs: { files: ['dist/**'] } }`,
    )
    await put('.gitignore', '.vx/cache\ndist\n.env.local\n.eslintcache\n*.tsbuildinfo\ncoverage/\n')
    gitInitCommit(root)
    if (held !== '') for (const p of PACKAGES) await put(`packages/${p}/${held}`, 'x')
    // Packages run in a row, so the first one's answer is there for the rest.
    const { calls, text } = await run('', 'build', '--concurrency', '1')
    // The one file, and the root's listing after it.
    expect(relists(calls).length).toBeLessThanOrEqual(2)
    expect(calls.filter((l) => l.includes('check-ignore')).length).toBeLessThanOrEqual(2)
    expect(text).not.toContain('not saved')
  },
  TIMEOUT,
)

it(
  'a name one package ignores is still an input where another takes it back',
  async () => {
    await packages(
      (_, before) => `build: { exec: { command: 'mkdir -p gen && date +%N > gen/x' }, cache: true,
        dependsOn: ${JSON.stringify(before.map((b) => `${b}#build`))},
        inputs: { files: ['**'] }, outputs: { files: [] } }`,
    )
    await put('.gitignore', '.vx/cache\ngen\n')
    await put('packages/c/.gitignore', '!gen\n')
    gitInitCommit(root)
    // `a` and `b` ran before `c`, whose `gen/x` is an input its command made.
    const { text } = await run('ls-files', 'build', '--concurrency', '1')
    expect(text).toContain('`packages/c/gen/x` changed after its key was taken')
    expect(text).not.toContain('packages/b/gen')
  },
  TIMEOUT,
)

it(
  'a pattern over the whole workspace does not ask git about its own folder',
  async () => {
    await packages(
      (
        _,
        before,
      ) => `build: { exec: { command: 'mkdir -p dist; cp src/a.txt dist/; echo > ../../.git/moved' },
        cache: true, dependsOn: ${JSON.stringify(before.map((b) => `${b}#build`))},
        inputs: { files: ['src/**'], workspaceFiles: ['**/.env.*local'] }, outputs: { files: ['dist/**'] } }`,
    )
    await put('.gitignore', '.vx/cache\ndist\n')
    gitInitCommit(root)
    // More names than one look walks.
    for (let i = 0; i < 2_100; i++) await put(`.git/objects/zz/${i}`, '')
    expect(relists((await run('ls-files', 'build')).calls)).toEqual([])
  },
  TIMEOUT,
)

it(
  'a new file under a glob is found once, not listed by each task above it',
  async () => {
    await packages(
      (_, before) => `build: { exec: { command: 'echo made > src/made.txt' }, cache: true,
        dependsOn: ${JSON.stringify(before.map((b) => `${b}#build`))},
        inputs: { files: ['src/**'] }, outputs: { files: [] } }`,
    )
    await put('.gitignore', '.vx/cache\n')
    gitInitCommit(root)
    const { calls, text } = await run('ls-files', 'build')
    expect(relists(calls).length).toBeLessThanOrEqual(2 * PACKAGES.length)
    // Still said, and still not saved.
    expect(text).toContain(`${PACKAGES.length} not saved`)
  },
  TIMEOUT,
)

it(
  'another package named whole by every task is not listed for its ignored dist',
  async () => {
    await packages((name) =>
      name === 'a'
        ? `build: { ${COPY('dist')}, cache: true, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] } }`
        : `build: { ${COPY('dist')}, cache: true, dependsOn: ['a#build'],
             inputs: { files: ['src/**'], workspaceFiles: ['packages/a/**'] },
             outputs: { files: ['dist/**'] } }`,
    )
    await put('.gitignore', '.vx/cache\ndist\n')
    gitInitCommit(root)
    expect(relists((await run('ls-files', 'build', '--force')).calls)).toEqual([])
  },
  TIMEOUT,
)

it(
  'committed outputs that changed are read back in one git call',
  async () => {
    await addProject(root, 'a', {
      config: `export default { tasks: { build: { cache: true,
        exec: { command: 'mkdir -p out && for i in 1 2 3 4 5 6; do cp src/a.txt out/$i; done' },
        inputs: { files: ['src/**'] }, outputs: { files: ['out/**'] } } } }\n`,
      files: { 'src/a.txt': 'one' },
    })
    await put('.gitignore', '.vx/cache\n')
    await run('cat-file', 'build')
    git(root, 'add', '-A')
    git(root, 'commit', '-qm', 'built')
    await put('packages/a/src/a.txt', 'two')
    await run('cat-file', 'build')
    // The outputs now differ from the index: each was one `cat-file`.
    await put('packages/a/src/a.txt', 'three')
    expect((await run('cat-file', 'build')).calls.length).toBeLessThanOrEqual(1)
    expect(await readFile(path.join(root, 'packages/a/out/6'), 'utf8')).toBe('three')
  },
  TIMEOUT,
)

// Past 85 packages with an ignored file in `src`, each asked git alone.
it(
  'ignored files in the folders of 100 packages are one question to git',
  async () => {
    for (let i = 0; i < 100; i++)
      await addProject(root, `p${i}`, {
        config: `export default { tasks: { build: { ${COPY('dist')}, cache: true,
          inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] } } } }\n`,
        files: { 'src/a.txt': `${i}` },
      })
    await put('.gitignore', '.vx/cache\ndist/\n*.log\n')
    gitInitCommit(root)
    for (let i = 0; i < 100; i++) await put(`packages/p${i}/src/x.log`, '')
    await run('', 'build')
    expect((await run('check-ignore', 'build')).calls.length).toBeLessThanOrEqual(2)
  },
  TIMEOUT,
)

const OUT = (name: string): string => `outputs: { files: [], workspaceFiles: ['out/${name}/**'] }`
const TO_ROOT = (name: string): string =>
  `mkdir -p ../../out/${name} && cp src/a.txt ../../out/${name}/`

it(
  'an edit during the run lists no package again whose build writes under the root',
  async () => {
    // The edit a's own save finds: it dropped every package's list.
    await packages(
      (name, before) => `build: {
        exec: { command: '${name === 'a' ? 'echo edited > src/a.txt; ' : ''}${TO_ROOT(name)}' },
        cache: true, dependsOn: ${JSON.stringify(before.map((b) => `${b}#build`))},
        inputs: { files: ['src/**'] }, ${OUT(name)} },
      own: { exec: { command: 'mkdir -p dist && cp src/a.txt dist/' }, cache: true,
        dependsOn: [${name === 'a' ? '' : `'build'`}], inputs: { files: ['src/**'], tasks: [] },
        outputs: { files: ['dist/**'] } }`,
    )
    await put('.gitignore', '.vx/cache\nout\ndist\n')
    gitInitCommit(root)
    const { calls, text } = await run('ls-files', 'build', 'own')
    expect(text).toContain('6 not saved')
    expect(relists(calls).length).toBeLessThanOrEqual(2)
  },
  TIMEOUT,
)

it(
  'an uncached task that writes under the root lists its own package again, no other',
  async () => {
    await packages(
      (name, before) => `gen: { exec: { command: '${TO_ROOT(name)}' }, ${OUT(name)} },
        build: { ${COPY('dist')}, cache: true,
          dependsOn: ${JSON.stringify(['gen', ...before.map((b) => `${b}#build`)])},
          inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] } }`,
    )
    await put('.gitignore', '.vx/cache\nout\ndist\n')
    gitInitCommit(root)
    const { calls } = await run('ls-files', 'build')
    expect(relists(calls).length).toBeLessThanOrEqual(PACKAGES.length)
  },
  TIMEOUT,
)

it(
  "a root output that lands in another package's folder has that one read again",
  async () => {
    await addProject(root, 'gen', {
      config: `export default { tasks: { gen: { exec: { command: 'echo two > ../use/src/gen.txt' },
        outputs: { files: [], workspaceFiles: ['packages/{use,app}/src/gen.txt'] } } } }\n`,
    })
    await addProject(root, 'use', {
      config: `export default { tasks: { build: { exec: { command: 'mkdir -p dist && cp src/gen.txt dist/' },
        cache: true, dependsOn: ['gen#gen'], inputs: { files: ['src/**'], tasks: [] },
        outputs: { files: ['dist/**'] } } } }\n`,
      files: { 'src/gen.txt': 'one\n' },
    })
    await put('.gitignore', '.vx/cache\ndist\n')
    gitInitCommit(root)
    await run('ls-files', 'build')
    const at = async () => await readFile(path.join(root, 'packages/use/dist/gen.txt'), 'utf8')
    expect(await at()).toBe('two\n')
    // The key named what the generator left, not what git had at the start.
    await put(
      'packages/gen/vx.config.mjs',
      (await readFile(path.join(root, 'packages/gen/vx.config.mjs'), 'utf8')).replace(
        'echo two',
        'echo one',
      ),
    )
    const { text } = await run('ls-files', 'build')
    expect(text).toMatch(/cache\s+local 1∅ 1↑/)
    expect(await at()).toBe('one\n')
  },
  TIMEOUT,
)

it.each(['src/new.txt', 'src/sub/new.txt'])(
  'a new file %s behind a no-op is asked about once a run',
  async (file) => {
    await packages(
      (name, before) => `src: { inputs: { files: ['src/**'] },
          dependsOn: ${JSON.stringify(before.map((b) => `${b}#src`))} },
        build: { cache: true, dependsOn: ['src'],
          exec: { command: '${name === 'e' ? `sleep 0.3; mkdir -p ../a/src/sub; echo 1 > ../a/${file}` : `while [ ! -e ../a/${file} ]; do sleep 0.02; done`}; mkdir -p dist && cp src/a.txt dist/' },
          inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] } }`,
    )
    await put('.gitignore', '.vx/cache\ndist\n')
    gitInitCommit(root)
    const { calls, text } = await run('ls-files', 'build', '--concurrency=5')
    expect(text).toContain('5 not saved')
    expect(calls.filter((l) => / -- .*src/.test(l)).length).toBeLessThanOrEqual(1)
  },
  TIMEOUT,
)

// Each build behind the new file dropped the root's listing, and each one
// saved before it came asked git of it alone.
it(
  'a file that appears in a shared folder during a run is asked about once',
  async () => {
    await packages(
      (name, before) => `build: { exec: { command: '${
        name === 'c' ? 'sleep 0.3; echo new > ../../shared/new.txt; ' : ''
      }mkdir -p dist && cat ../../shared/* > dist/a.txt' },
        dependsOn: ${JSON.stringify(name > 'c' ? before.slice(2).map((b) => `${b}#build`) : [])},
        inputs: { files: ['src/**'], workspaceFiles: ['shared/*'] },
        outputs: { files: ['dist/**'] }, cache: true }`,
    )
    await put('shared/old.txt', 'old')
    await put('.gitignore', '.vx/cache\ndist\n')
    gitInitCommit(root)
    const { calls, text } = await run('ls-files', 'build')
    expect(text).toContain('not saved')
    // The one file, and the root's listing after it.
    expect(relists(calls).length).toBeLessThanOrEqual(2)
  },
  TIMEOUT,
)

it(
  'generated files git holds are not listed again after their cached writer, new ones are',
  async () => {
    await packages(
      () => `gen: { exec: { command: 'mkdir -p gen && cp src/* gen/' }, cache: true,
        inputs: { files: ['src/**'] }, outputs: { files: ['gen/**'] } },
        build: { exec: { command: 'mkdir -p dist && cat gen/* > dist/a.txt' }, cache: true,
        dependsOn: ['gen'], inputs: { files: ['gen/**'], tasks: [] },
        outputs: { files: ['dist/**'] } }`,
    )
    for (const name of PACKAGES) await put(`packages/${name}/gen/a.txt`, name)
    await put('.gitignore', '.vx/cache\ndist\n')
    gitInitCommit(root)
    expect(relists((await run('ls-files', 'build')).calls)).toEqual([])
    for (const name of PACKAGES) await put(`packages/${name}/src/a.txt`, `${name} edited`)
    expect(relists((await run('ls-files', 'build')).calls)).toEqual([])
    expect(await readFile(path.join(root, 'packages/b/dist/a.txt'), 'utf8')).toBe('b edited')
    await put('packages/b/src/b.txt', ' more')
    expect(relists((await run('ls-files', 'build')).calls)).toHaveLength(1)
    expect(await readFile(path.join(root, 'packages/b/dist/a.txt'), 'utf8')).toBe('b edited more')
  },
  TIMEOUT,
)

it(
  'a test of what the build wrote into an ignored root folder lists nothing again',
  async () => {
    await packages(
      (
        name,
        before,
      ) => `build: { exec: { command: 'mkdir -p ../../out/${name} && cp src/a.txt ../../out/${name}/' },
        cache: true, dependsOn: ${JSON.stringify(before.map((b) => `${b}#build`))},
        inputs: { files: ['src/**'] }, outputs: { files: [], workspaceFiles: ['out/${name}/**'] } },
        test: { exec: { command: 'cat ../../out/${name}/a.txt' }, cache: true, dependsOn: ['build'],
        inputs: { files: ['src/**'], workspaceFiles: ['out/${name}/**'], tasks: [] },
        outputs: { files: [] } }`,
    )
    await put('.gitignore', '.vx/cache\nout\n')
    gitInitCommit(root)
    expect(relists((await run('ls-files', 'test')).calls)).toEqual([])
    for (const name of PACKAGES) await put(`packages/${name}/src/a.txt`, `${name} edited`)
    expect(relists((await run('ls-files', 'test')).calls)).toEqual([])
  },
  TIMEOUT,
)
