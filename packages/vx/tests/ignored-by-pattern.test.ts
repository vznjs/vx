// A task may leave a dependency out of `inputs.tasks` so that its key reads
// the dependency's output bytes instead. A file git ignores by name
// (`*.css`, `*.map`) is in no listing, so it was in no key: the build after
// an edit replayed the old one.

import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, expect, it } from 'bun:test'
import { addProject, makeWorkspace } from './helpers/workspace.js'
import { type Logger } from '../src/report/index.js'
import { run } from './helpers/orchestrator.js'

let root: string | undefined
afterEach(async () => {
  if (root !== undefined) await rm(root, { recursive: true, force: true })
})

const silent = new Proxy({}, { get: () => () => undefined }) as Logger

for (const [name, outputs, command, inputs] of [
  ['an output pattern git ignores', 'src/*.css', 'cp in.txt src/app.css', 'src/**'],
  [
    'a folder of which git ignores some files',
    'gen/**',
    'mkdir -p gen/deep; cp in.txt gen/deep/a.map; echo same > gen/a.js',
    'gen/**',
  ],
] as const)
  it(`a key that reads a dependency's bytes sees ${name}`, async () => {
    root = await makeWorkspace({ prefix: 'vx-ignored-pattern-' })
    await writeFile(path.join(root, '.gitignore'), '*.css\n*.map\ndist\n')
    const dir = await addProject(
      root,
      'app',
      `export default { tasks: {
        gen: { exec: { command: '${command}' }, inputs: { files: ['in.txt'] },
          outputs: { files: ['${outputs}'] }, cache: true },
        bundle: { dependsOn: ['gen'],
          exec: { command: 'mkdir -p dist; find src gen -name "*.css" -o -name "*.map" | xargs cat > dist/o' },
          inputs: { files: ['${inputs}'], tasks: [] }, outputs: { files: ['dist/**'] }, cache: true },
      } }`,
    )
    await mkdir(path.join(dir, 'src'))
    await mkdir(path.join(dir, 'gen'))
    await writeFile(path.join(dir, 'src/main.js'), 'main\n')
    const once = async (source: string) => {
      await writeFile(path.join(dir, 'in.txt'), source)
      const r = await run({ cwd: root!, tasks: ['app#bundle'], log: silent, handleSignals: false })
      const bundle = r.outcomes.find((o) => o.node.id === 'app#bundle')!
      return [bundle.status, await readFile(path.join(dir, 'dist/o'), 'utf8')]
    }
    expect(await once('red\n')).toEqual(['success', 'red\n'])
    expect(await once('blue\n')).toEqual(['success', 'blue\n'])
    // Nothing changed hits, and so does a build seen before.
    expect((await once('blue\n'))[0]).not.toBe('success')
    expect(await once('red\n')).toEqual([expect.not.stringMatching('^success$'), 'red\n'])
  }, 30_000)
