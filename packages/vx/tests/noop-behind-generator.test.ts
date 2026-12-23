// A no-op's key names files a task it depends on writes: taken at its turn,
// after they are written, and judged from then. It was judged from the run's
// first keys, so every edit of a generator's source built its dependants twice.

import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { writeLocalWorkspace } from './helpers/local-workspace.js'
import { git, gitInit } from './helpers/workspace.js'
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
        expect(run()).toMatch(HIT)
        expect(await readFile(at('dist/o'), 'utf8')).toBe(schema)
      }
    },
    TIMEOUT,
  )
