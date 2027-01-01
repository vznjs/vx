// A task that rewrites sources in place (a formatter) declares them as its
// outputs with `clean: false`: they may change while it runs, and the tasks
// that read them key the bytes they find.

import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import type { Logger } from '../src/report/index.js'
import { run } from './helpers/orchestrator.js'
import { addProject, gitIn, makeWorkspace } from './helpers/workspace.js'

let root: string
let status: string[]
const logger: Logger = {
  status: (line) => status.push(line),
  taskStdout: () => {},
  taskStderr: () => {},
  taskComplete: () => {},
}
beforeEach(async () => {
  root = await makeWorkspace({ prefix: 'vx-rewritten-' })
  status = []
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const at = (p: string): string => path.join(root, 'packages/a', p)
/** Upper-cases every file of `dir`, each written anew. */
const upper = (dir: string): string =>
  `sleep 0.05; for f in $(find ${dir} -type f); do tr a-z A-Z < $f > $f.tmp && mv $f.tmp $f; done`
const BUILD = `{ dependsOn: ['format'], exec: { command: 'mkdir -p dist && cat src/a > dist/o' },
  inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true }`
const format = (more: string, command = upper('src')): string =>
  `{ exec: { command: ${JSON.stringify(command)} }, ${more} }`

async function project(tasks: Record<string, string>): Promise<void> {
  const text = Object.entries(tasks).map(([name, task]) => `${name}: ${task}`)
  await addProject(root, 'a', {
    config: `export default { tasks: { ${text.join(',\n')} } }`,
    files: { 'src/a': 'one\n', 'src/gen/g': 'g\n' },
  })
  await writeFile(path.join(root, '.gitignore'), '.vx/cache/\ndist/\n')
  gitIn(root)('add', '-A')
  gitIn(root)('commit', '-q', '-m', 'fixture')
}
const go = async (...tasks: string[]): Promise<Record<string, string>> => {
  const r = await run({ cwd: root, tasks, log: logger })
  return Object.fromEntries(r.outcomes.map((o) => [o.node.taskName, o.status]))
}
const IN_PLACE = `inputs: { files: ['src/**'] }, outputs: { files: ['src/**'], clean: false }`

it('a formatter passes, and a build after it is saved and hit, and builds an edit', async () => {
  await project({ format: format(IN_PLACE), build: BUILD })
  expect(await go('build')).toEqual({ format: 'success', build: 'success' })
  expect(await readFile(at('dist/o'), 'utf8')).toBe('ONE\n')
  // The formatter's key moved once with the text it left.
  await go('build')
  expect(await go('build')).toEqual({ format: 'success', build: 'cache-hit' })
  await writeFile(at('src/a'), 'two\n')
  expect(await go('build')).toEqual({ format: 'success', build: 'success' })
  expect(await readFile(at('dist/o'), 'utf8')).toBe('TWO\n')
}, 30_000)

it('what it wrote keeps its date: a build tool dates its sources against its own outputs', async () => {
  await project({ format: format(IN_PLACE, `touch began; ${upper('src')}`) })
  expect(await go('format')).toEqual({ format: 'success' })
  expect((await stat(at('src/a'))).mtimeMs).toBeGreaterThan((await stat(at('began'))).mtimeMs)
}, 30_000)

it('without the declaration it fails, and the line says which files', async () => {
  await project({ format: format(`inputs: { files: ['src/**'] }`) })
  expect(await go('format')).toEqual({ format: 'failed' })
  expect(status.join('\n')).toContain(
    "`packages/a/src/a`, `packages/a/src/gen/g` changed after its key was taken — inputs.stability.severity is 'error', so the task fails\n",
  )
}, 30_000)

it('a reader that runs beside it fails: nothing orders the two', async () => {
  const lint = `{ exec: { command: 'sleep 0.5' }, inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true }`
  await project({ format: format(IN_PLACE), lint })
  expect(await go('format', 'lint')).toEqual({ format: 'success', lint: 'failed' })
}, 30_000)

it('outputs that are part of its inputs: a change to the rest fails it', async () => {
  const part = `inputs: { files: ['src/**'] }, outputs: { files: ['src/gen/**'], clean: false }`
  await project({ format: format(part, upper('src/gen')), build: BUILD })
  expect(await go('build')).toEqual({ format: 'success', build: 'success' })
  await project({ format: format(part), build: BUILD })
  expect(await go('build')).toEqual({ format: 'failed', build: 'skipped' })
}, 30_000)

it('outputs beyond its inputs: a reader of the rest is refused, as of any other output', async () => {
  const more = `inputs: { files: ['src/**'] }, outputs: { files: ['src/**', 'made/**'], clean: false }`
  await project({ format: format(more), build: BUILD })
  expect(await go('build')).toEqual({ format: 'success', build: 'success' })
  await project({ format: format(more), build: BUILD.replace("'src/**'", "'src/**', 'made/**'") })
  await expect(go('build')).rejects.toThrow(
    'a#build reads "made/**" in inputs.files, which matches a#format\'s output "made/**"',
  )
}, 30_000)

it.each([
  ['a retry', `test -f tries || { touch tries; exit 1; }; true`, 'retries: 1, '],
  ['a killed run', `test -f tries || { touch tries; kill -9 $PPID; sleep 5; }; true`, ''],
])(
  '%s leaves a source git does not know yet, and its date',
  async (_, command, more) => {
    const config = `{ exec: { ${more}command: ${JSON.stringify(command)} }, ${IN_PLACE.replace("['src/**'], clean", "['src/**', 'made/**'], clean")} }`
    await project({ format: config })
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\nmade/\ntries\n')
    await writeFile(at('src/new'), 'mine\n')
    await mkdir(at('made'), { recursive: true })
    await writeFile(at('made/old'), 'old\n')
    const cli = (...args: string[]): { exitCode: number } =>
      Bun.spawnSync({
        cmd: [process.execPath, path.join(import.meta.dir, '../src/bin.ts'), ...args],
        cwd: root,
        stdout: 'ignore',
        stderr: 'ignore',
      })
    expect(cli('lock').exitCode).toBe(0)
    if (more === '') expect(cli('run', 'a#format').exitCode).not.toBe(0)
    await writeFile(at('src/late'), 'late\n')
    const dated = (await stat(at('src/late'))).mtimeMs
    expect(cli('run', 'a#format').exitCode).toBe(0)
    expect(await readFile(at('src/new'), 'utf8')).toBe('mine\n')
    expect((await stat(at('src/late'))).mtimeMs).toBe(dated)
  },
  60_000,
)

it('two formatters, one after the other, share their sources; with no order they are refused', async () => {
  const lint = (deps: string): string =>
    `{ ${deps}exec: { command: 'sleep 0.05; for f in $(find src -type f); do echo fixed >> $f; done' }, ${IN_PLACE} }`
  const build = BUILD.replace("['format']", "['lint']")
  await project({ format: format(IN_PLACE), lint: lint(`dependsOn: ['format'], `), build })
  expect(await go('build')).toEqual({ format: 'success', lint: 'success', build: 'success' })
  expect(await readFile(at('dist/o'), 'utf8')).toBe('ONE\nfixed\n')
  await project({ format: format(IN_PLACE), lint: lint('') })
  await expect(go('format', 'lint')).rejects.toThrow('make one depend on the other')
}, 30_000)

it('an output git ignores is no source: a reader that leaves the writer out of its key is refused', async () => {
  const gen = `{ exec: { command: 'mkdir -p dist && date +%N > dist/g' }, inputs: { files: ['**/*'] }, outputs: { files: ['dist/**'], clean: false } }`
  const use = `{ dependsOn: ['gen'], exec: { command: 'cat dist/g' }, inputs: { files: ['**/*'], tasks: [] }, outputs: { files: [] }, cache: true }`
  await project({ gen, use })
  await expect(go('use')).rejects.toThrow('git ignores that output and a glob keys no ignored file')
}, 30_000)

it('two that rewrite an output git ignores are refused: a retry of the second clears it', async () => {
  const both = async (dir: string): Promise<void> => {
    const own = `inputs: { files: ['${dir}/**'] }, outputs: { files: ['${dir}/**'], clean: false }`
    await project({ gen: format(own, 'true'), patch: format(`dependsOn: ['gen'], ${own}`, 'true') })
  }
  await both('src/gen')
  expect(await go('patch')).toEqual({ gen: 'success', patch: 'success' })
  await both('dist')
  await expect(go('patch')).rejects.toThrow('a#gen and a#patch both write dist/**')
}, 30_000)

it('a task that waits for a reader of what it rewrites is refused: it would change the input of a build it ran over', async () => {
  const build = BUILD.replace("dependsOn: ['format'], ", '')
  await project({ format: format(`dependsOn: ['build'], ${IN_PLACE}`), build })
  await expect(go('format')).rejects.toThrow('a#build reads "src/**" in inputs.files')
  // Its key folds no build: it ran over nothing.
  const apart = IN_PLACE.replace("files: ['src/**'] }", "files: ['src/**'], tasks: [] }")
  await project({ format: format(`dependsOn: ['build'], ${apart}`), build })
  expect(await go('format')).toMatchObject({ format: 'success' })
}, 30_000)

it('sources below any folder: a reader that leaves the formatter out of its key passes', async () => {
  const own = `inputs: { files: ['*/gen/**'] }, outputs: { files: ['*/gen/**'], clean: false }`
  const check = `{ dependsOn: ['format'], exec: { command: 'cat src/gen/g' }, inputs: { files: ['*/gen/**'], tasks: [] }, outputs: { files: [] }, cache: true }`
  await project({ format: format(own, upper('src/gen')), check })
  expect(await go('check')).toEqual({ format: 'success', check: 'success' })
}, 30_000)

// A hit would put back the folder without a file added since.
it.each([
  ['cached', `${IN_PLACE}, cache: true`],
  ['cleared first', IN_PLACE.replace(', clean: false', '')],
])(
  'one that is %s is refused',
  async (_, more) => {
    await project({ format: format(more) })
    await expect(go('format')).rejects.toThrow('sets outputs.clean: false and is not cached')
  },
  30_000,
)
