// What a command finds under its outputs is what a clean checkout has: no file
// an earlier run, a later task or a failed attempt left there may end up in
// what is saved under the key.
import { readdirSync } from 'node:fs'
import { readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'bun:test'
import { workspaceWith } from './helpers/local-workspace.js'
import { vx } from './helpers/vx.js'
import { addProject, gitIn, makeWorkspace } from './helpers/workspace.js'

let root = ''
let app = ''
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

async function workspace(
  tasks: string,
  files: Record<string, string>,
  ignored = 'dist/\n',
): Promise<void> {
  root = await makeWorkspace({ prefix: 'vx-start-' })
  await writeFile(
    path.join(root, '.vx/workspace.mjs'),
    workspaceWith('run: { rules: { exclusiveOutputs: false } }'),
  )
  app = await addProject(root, 'app', { config: `export default { tasks: { ${tasks} } }`, files })
  await writeFile(path.join(root, '.gitignore'), `.vx/cache/\n.vx/tmp/\n${ignored}`)
  gitIn(root)('add', '-A')
  gitIn(root)('commit', '-q', '-m', 'fixture')
}
const go = async (task: string, ...flags: string[]): Promise<string> => {
  const r = await vx(root, ['run', task, '--all', ...flags])
  expect(r.code, r.text).toBe(0)
  return r.text
}
const dist = (): string[] => readdirSync(path.join(app, 'dist')).sort()
const read = (f: string): Promise<string> => readFile(path.join(app, f), 'utf8')

const BUILD = `build: { exec: { command: 'mkdir -p dist && echo a > dist/a.js' },
  inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true }`

describe('two tasks that write into one folder', () => {
  it('the second saves none of the files its earlier runs left', async () => {
    await workspace(
      `${BUILD}, docs: { dependsOn: ['build'],
        exec: { command: 'for f in pages/*; do cp $f dist/$(basename $f).html; done' },
        inputs: { files: ['pages/**'] }, outputs: { files: ['dist/**'] }, cache: true }`,
      { 'src/a': 'a\n', 'pages/keep': 'k\n', 'pages/old': 'o\n' },
    )
    await go('docs')
    expect(dist()).toEqual(['a.js', 'keep.html', 'old.html'])
    await rm(path.join(app, 'pages/old'))
    await writeFile(path.join(app, 'pages/new'), 'n\n')
    await go('docs')
    expect(dist()).toEqual(['a.js', 'keep.html', 'new.html'])
    await rm(path.join(app, 'dist'), { recursive: true })
    await go('docs')
    expect(dist()).toEqual(['a.js', 'keep.html', 'new.html'])
  }, 30_000)

  it('a task between them sees what the first left, not the second of last time', async () => {
    await workspace(
      `${BUILD}, test: { dependsOn: ['build'], exec: { command: 'mkdir -p seen && ls dist > seen/o' },
        inputs: { files: ['test/**'] }, outputs: { files: ['seen/**'] }, cache: true },
      types: { dependsOn: ['build', 'test'], exec: { command: 'echo t > dist/a.d.ts' },
        inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true }`,
      { 'src/a': 'a\n', 'test/t': '1\n' },
      'dist/\nseen/\n',
    )
    await go('types')
    expect(await read('seen/o')).toBe('a.js\n')
    await writeFile(path.join(app, 'test/t'), '2\n')
    await go('types')
    expect(await read('seen/o')).toBe('a.js\n')
    expect(dist()).toEqual(['a.d.ts', 'a.js'])
  }, 30_000)

  it('a retry finds what the failed attempt rewrote and removed as it was', async () => {
    await workspace(
      `build: { exec: { command: 'mkdir -p dist && echo a > dist/a.js && echo b > dist/b.js' },
        inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true },
      min: { dependsOn: ['build'], exec: { retries: 1, command: 'sh min.sh' },
        inputs: { files: ['min.sh'] }, outputs: { files: ['dist/**'] }, cache: true }`,
      {
        'src/a': 'a\n',
        'min.sh': `echo min >> dist/a.js
if [ ! -e tried ]; then touch tried; rm dist/b.js; exit 1; fi
cat dist/b.js > dist/c.js
`,
      },
      'dist/\ntried\n',
    )
    await go('min')
    expect(await read('dist/a.js')).toBe('a\nmin\n')
    expect(await read('dist/c.js')).toBe('b\n')
    await rm(path.join(app, 'dist'), { recursive: true })
    // Saved, and whole.
    expect(await go('min')).toMatch(/local 2↓/)
    expect(await read('dist/a.js')).toBe('a\nmin\n')
    expect(dist()).toEqual(['a.js', 'b.js', 'c.js'])
  }, 30_000)
})

describe('a committed output', () => {
  for (const [name, cache, flags] of [
    ['under --no-cache', 'cache: true', ['--no-cache']],
    ['of an uncached task', 'cache: false', []],
  ] as const)
    it(`is what git holds before each run, ${name}`, async () => {
      await workspace(
        `build: { exec: { command: 'cat src/a >> out/log' },
          inputs: { files: ['src/**'] }, outputs: { files: ['out/**'] }, ${cache} }`,
        { 'src/a': '2\n', 'out/log': 'base\n' },
      )
      for (let i = 0; i < 3; i++) await go('build', ...flags)
      expect(await read('out/log')).toBe('base\n2\n')
    }, 30_000)
})

it('kept outputs with a part of them gone are cleared, not half rebuilt', async () => {
  await workspace(
    `build: { exec: { command: 'sh inc.sh' }, inputs: { files: ['src/**', 'inc.sh'] },
      outputs: { files: ['dist/**', 'state/**'], clean: false }, cache: true }`,
    {
      'src/one': '1\n',
      'src/two': '2\n',
      // As a tool with a state file does: only what changed since is written.
      'inc.sh': `mkdir -p dist state
for f in one two; do cmp -s src/$f state/$f || { cp src/$f state/$f; cp src/$f dist/$f; }; done
`,
    },
    'dist/\nstate/\n',
  )
  await go('build')
  await rm(path.join(app, 'dist'), { recursive: true })
  await writeFile(path.join(app, 'src/one'), '1b\n')
  await go('build')
  expect(dist()).toEqual(['one', 'two'])
}, 30_000)

it('a kept output an uncached task never writes clears nothing', async () => {
  await workspace(
    `build: { exec: { command: 'mkdir -p dist && echo x >> dist/log' }, inputs: { files: ['src/**'] },
      outputs: { files: ['dist/**', 'maps/**'], clean: false }, cache: false }`,
    { 'src/a': 'a\n' },
  )
  for (let i = 0; i < 3; i++) await go('build')
  expect(await read('dist/log')).toBe('x\nx\nx\n')
}, 30_000)

it('a kept build that leaves an output folder empty goes on from its files', async () => {
  await workspace(
    `build: { exec: { command: 'mkdir -p dist maps && cat src/a >> dist/log' },
      inputs: { files: ['src/**'] }, outputs: { files: ['dist/**', 'maps/**'], clean: false }, cache: true }`,
    { 'src/a': 'a\n' },
    'dist/\nmaps/\n',
  )
  await go('build')
  await writeFile(path.join(app, 'src/a'), 'b\n')
  await go('build')
  expect(await read('dist/log')).toBe('a\nb\n')
}, 30_000)
