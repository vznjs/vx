// nx() translates into vx too (M 11-29): a file a target names
// beside its own `!` that takes it back stays in the mapped config, so vx
// lock refuses it naming the file (turbo-named-beside-negation.test.ts runs
// that refusal), rather than being dropped silently.
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import type { PackageMeta } from '../src/packages.js'
import { mapNxWorkspace, parseNxGraph } from '../src/nx/nx-map.js'

let root: string
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'vx-named-neg-'))
  await writeFile(path.join(root, 'package.json'), '{"name":"r","private":true}')
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

it('nx(): keeps a named input and output a ! of the target takes back', async () => {
  await writeFile(path.join(root, 'nx.json'), '{}')
  const graph = {
    nodes: {
      a: {
        name: 'a',
        data: {
          root: 'libs/a',
          targets: {
            build: {
              command: 'tsc',
              cache: true,
              inputs: [
                '{projectRoot}/src/**',
                '!{projectRoot}/src/gen/**',
                '{projectRoot}/src/gen/k.ts',
              ],
              outputs: [
                '{projectRoot}/dist',
                '{projectRoot}/dist/cache/c.js',
                '!{projectRoot}/dist/cache/**',
              ],
            },
          },
        },
      },
    },
    dependencies: { a: [] },
  }
  const metas: PackageMeta[] = [
    { name: 'a', dir: path.join(root, 'libs', 'a'), packageJson: { name: 'a' }, configPath: null },
  ]
  const mapped = await mapNxWorkspace(root, metas, parseNxGraph(JSON.stringify(graph), 'g'), {
    cacheable: new Set(),
    migration: true,
  })
  const t = mapped.projects[0]!.tasks.find((x) => x.name === 'build')!.task!
  expect((t['inputs'] as { files: string[] }).files).toContain('src/gen/k.ts')
  expect((t['inputs'] as { files: string[] }).files).toContain('!src/gen/**')
  expect((t['outputs'] as { files: string[] }).files).toContain('dist/cache/c.js')
  expect((t['outputs'] as { files: string[] }).files).toContain('!dist/cache/**')
})
