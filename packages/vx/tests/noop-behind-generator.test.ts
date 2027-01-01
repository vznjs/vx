// A no-op's key names files a task it depends on writes: taken at its turn,
// after they are written, and judged from then. It was judged from the run's
// first keys, so every edit of a generator's source built its dependants twice.

import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { writeLocalWorkspace } from './helpers/local-workspace.js'
import { addProject, git, gitInit, makeWorkspace } from './helpers/workspace.js'
import { vxSync } from './helpers/vx.js'

const TIMEOUT = 60_000
const HIT = /app[^\n]*(up-to-date|restored)/

let root: string
const at = (rel: string) => path.join(root, rel)
const run = () => vxSync(root, ['run', 'app']).text

async function workspace(cached: boolean, declared: boolean): Promise<void> {
  await Bun.write(
    at('vx.config.mjs'),
    `export default { tasks: {
       generate: { exec: { command: 'cat schema > src/gen.ts' }, inputs: { files: ['schema'] },
         ${declared ? "outputs: { files: ['src/gen.ts'] }," : ''} cache: ${cached} },
       sources: { dependsOn: ['generate'], inputs: { files: ['src/**'] } },
       app: { dependsOn: ['sources'], exec: { command: 'mkdir -p dist && cat src/gen.ts > dist/o' },
         inputs: { files: ['own'], tasks: ['sources'] }, outputs: { files: ['dist/**'] }, cache: true } } }`,
  )
  await Bun.write(at('schema'), '1')
  await Bun.write(at('own'), 'o')
  await Bun.write(at('src/gen.ts'), '1')
  await Bun.write(at('.gitignore'), '.vx/cache/\ndist\n')
  gitInit(root)
  await writeLocalWorkspace(root)
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'initial')
  run()
}

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'vx-noop-gen-'))
  await Bun.write(at('package.json'), '{"name":"r","private":true}')
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

for (const [name, cached, declared] of [
  ['a cached', true, true],
  ['an uncached', false, true],
  ['an uncached and undeclared', false, false],
] as const)
  it(
    `a dependant behind a no-op over ${name} generator's file is saved once and right`,
    async () => {
      await workspace(cached, declared)
      for (const schema of ['2', '3', '1']) {
        await Bun.write(at('schema'), schema)
        expect(run()).not.toContain('not saved')
        expect(await readFile(at('dist/o'), 'utf8')).toBe(schema)
        // No entry says an uncached task left its file in git: keyed by its bytes, one more build.
        if (!cached && declared) run()
        expect(run()).toMatch(HIT)
        expect(await readFile(at('dist/o'), 'utf8')).toBe(schema)
      }
    },
    TIMEOUT,
  )

for (const [name, args] of [
  ['', []],
  // Its key is taken while it waits, and handed over at its turn.
  [' that waited for a free place', ['a', 'b', 'c', '--concurrency', '1']],
] as const)
  it(
    `an edited dependant behind a hit${name} whose generator declares no outputs is saved`,
    async () => {
      const run = () => vxSync(root, ['run', 'app', ...args]).text
      await workspace(false, false)
      await Bun.write(
        at('vx.config.mjs'),
        `export default { tasks: {
         generate: { exec: { command: 'cat schema > src/gen.ts' }, inputs: { files: ['schema'] }, cache: false },
         build: { dependsOn: ['generate'], exec: { command: 'mkdir -p lib && cat src/gen.ts > lib/o' },
           inputs: { files: ['src/**'] }, outputs: { files: ['lib/**'] }, cache: true },
         ...Object.fromEntries(['a', 'b', 'c'].map((n, i, all) => [n,
           { dependsOn: [all[i - 1] ?? 'generate'], exec: { command: 'sleep 0.1' }, inputs: { files: ['schema'] }, cache: false }])),
         app: { dependsOn: ['build'], exec: { command: 'mkdir -p dist && cat lib/o own > dist/o' },
           inputs: { files: ['own'] }, outputs: { files: ['dist/**'] }, cache: true } } }`,
      )
      await Bun.write(at('.gitignore'), '.vx/cache/\ndist\nlib\n')
      vxSync(root, ['lock'])
      run()
      expect(run()).toMatch(HIT)
      await Bun.write(at('own'), 'edited')
      expect(run()).not.toContain('not saved')
      expect(await readFile(at('dist/o'), 'utf8')).toBe('1edited')
      expect(run()).toMatch(HIT)
    },
    TIMEOUT,
  )

it.each([
  ['two packages, one with a build of its own', { a: 'b', b: 'a' }, 'a'],
  ['three, one with a build of its own', { a: 'b', b: 'c', c: 'a' }, 'b'],
  ['four without one', { a: 'b', b: 'c', c: 'd', d: 'a' }, ''],
  ['two, and one that uses them', { a: 'b', b: 'a', c: 'b' }, 'a'],
])(
  'generated code in git is saved in a circle of %s',
  async (_, needs, own) => {
    const names = Object.keys(needs)
    await rm(root, { recursive: true })
    root = await makeWorkspace({
      prefix: 'vx-noop-circle-',
      edges: Object.fromEntries(Object.entries(needs).map(([n, dep]) => [n, [dep]])),
    })
    for (const n of names) {
      const build = `build: { dependsOn: ['gen'], exec: { command: 'mkdir -p dist && cat gen/a > dist/o' },
        inputs: { files: ['schema'] }, outputs: { files: ['dist/**'] }, cache: true },`
      await addProject(root, n, {
        files: { schema: '1', 'gen/a': '1' },
        config: `export default { tasks: { ${n === own ? build : ''}
          gen: { dependsOn: ['^build'], inputs: { files: ['schema'] }, outputs: { files: ['gen/**'] }, cache: true,
            exec: { command: 'sleep 0.1; mkdir -p gen && cat schema > gen/a' } } } }`,
      })
    }
    await Bun.write(at('.gitignore'), '.vx/cache/\ndist\n')
    vxSync(root, ['lock'])
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'initial')
    const run = () => vxSync(root, ['run', 'gen', '--all']).text
    const count = names.length + (own === '' ? 0 : 1)
    expect(run()).toContain(`local ${count}↑`)
    expect(run()).toContain(`local ${count}✓`)
    // Other bytes are not what those before it read: built again once.
    await Bun.write(at('packages/b/schema'), '2')
    run()
    run()
    expect(run()).toContain(`local ${count}✓`)
    expect(await readFile(at('packages/b/gen/a'), 'utf8')).toBe('2')
  },
  TIMEOUT,
)
