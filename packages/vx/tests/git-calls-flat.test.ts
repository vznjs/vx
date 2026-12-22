// How often a run asks git must not grow with its tasks. Each shape here
// started one `git ls-files`, `check-ignore` or `cat-file` per package, per
// task or per file, each on the thread that starts tasks (2026-12-22).

import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { addProject, git, gitInitCommit, makeWorkspace } from './helpers/workspace.js'
import { vxSync } from './helpers/vx.js'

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
  if (lock.code !== 0) throw new Error(lock.text)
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
