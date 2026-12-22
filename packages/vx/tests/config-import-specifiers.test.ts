// `--filter '[ref]'` (`workspaceImport`, the workspace config's imports) and
// `vx watch` (`configImports`) walk a config's imports by one rule: every specifier Bun loads from a local file.
// The watch walk kept `./` and `../` alone, deaf to a tsconfig alias the
// other followed; both dropped `'..'` and package.json `#imports`.
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, test } from 'bun:test'
import { configImports, workspaceImport } from '../src/workspace/config-imports.js'

const roots: string[] = []
afterEach(async () => {
  for (const r of roots.splice(0)) await rm(r, { recursive: true, force: true })
})

async function workspace(files: Record<string, string>): Promise<string> {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'vx-cis-')))
  roots.push(root)
  for (const [rel, body] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, rel)), { recursive: true })
    await writeFile(path.join(root, rel), body)
  }
  return root
}

async function owners(root: string, configRel: string, changed: string): Promise<string[]> {
  const configPath = path.join(root, configRel)
  const found = await workspaceImport({
    workspaceRoot: root,
    changed: [changed],
    workspaceConfigs: [configPath],
  })
  return found.workspace === undefined ? [] : ['app']
}

const config = (spec: string) => `import { cmd } from '${spec}'
export default { tasks: { build: { exec: { command: cmd } } } }
`

test('configImports follows a tsconfig paths alias, as workspaceImport does', async () => {
  const root = await workspace({
    'tsconfig.json': JSON.stringify({
      compilerOptions: { baseUrl: '.', paths: { '@shared/*': ['./shared/*'] } },
    }),
    'shared/preset.mjs': `export const cmd = 'echo hi'\n`,
    'app/vx.config.mjs': config('@shared/preset.mjs'),
  })
  expect(await owners(root, 'app/vx.config.mjs', 'shared/preset.mjs')).toEqual(['app'])
  expect(await configImports(path.join(root, 'app/vx.config.mjs'))).toEqual([
    path.join(root, 'shared/preset.mjs'),
  ])
})

test("a config's '..' import is an edge for --affected and vx watch", async () => {
  const root = await workspace({
    'packages/index.mjs': `export const cmd = 'echo hi'\n`,
    'packages/app/vx.config.mjs': config('..'),
  })
  expect(await owners(root, 'packages/app/vx.config.mjs', 'packages/index.mjs')).toEqual(['app'])
  expect(await configImports(path.join(root, 'packages/app/vx.config.mjs'))).toEqual([
    path.join(root, 'packages/index.mjs'),
  ])
})

test('a `#imports` specifier is an edge for --affected and vx watch', async () => {
  const root = await workspace({
    'package.json': JSON.stringify({ name: 'root', imports: { '#shared/*': './shared/*' } }),
    'shared/preset.mjs': `export const cmd = 'echo hi'\n`,
    'apps/web/vx.config.mjs': config('#shared/preset.mjs'),
  })
  expect(await owners(root, 'apps/web/vx.config.mjs', 'shared/preset.mjs')).toEqual(['app'])
  expect(await configImports(path.join(root, 'apps/web/vx.config.mjs'))).toEqual([
    path.join(root, 'shared/preset.mjs'),
  ])
  // CONTROL: an unrelated change selects nothing.
  expect(await owners(root, 'apps/web/vx.config.mjs', 'package.json')).toEqual([])
})

test('a `#imports` target the change deleted still reaches its importer', async () => {
  const root = await workspace({
    'package.json': JSON.stringify({ name: 'root', imports: { '#shared/*': './shared/*' } }),
    'apps/web/vx.config.mjs': config('#shared/preset.mjs'),
  })
  expect(await owners(root, 'apps/web/vx.config.mjs', 'shared/preset.mjs')).toEqual(['app'])
  expect(await configImports(path.join(root, 'apps/web/vx.config.mjs'))).toContain(
    path.join(root, 'shared/preset.mjs'),
  )
})

test('a `#imports` entry naming a package is no local edge', async () => {
  const root = await workspace({
    'package.json': JSON.stringify({ name: 'root', imports: { '#dep': 'some-pkg' } }),
    'apps/web/vx.config.mjs': config('#dep'),
  })
  expect(await configImports(path.join(root, 'apps/web/vx.config.mjs'))).toEqual([])
})

// A preset in a workspace package was no import of the config's at all:
// `vx watch` was deaf to it, and the lock took its committed literals for leaks.
test('a workspace package a config imports by name is an edge, an installed one is not', async () => {
  const root = await workspace({
    'packages/preset/package.json': JSON.stringify({ name: '@acme/preset', main: 'index.mjs' }),
    'packages/preset/index.mjs': `export { cmd } from './cmd.mjs'\n`,
    'packages/preset/cmd.mjs': `export const cmd = 'echo hi'\n`,
    'node_modules/dep/package.json': JSON.stringify({ name: 'dep', main: 'index.mjs' }),
    'node_modules/dep/index.mjs': `export const cmd = 'echo hi'\n`,
    'packages/app/vx.config.mjs': config('@acme/preset'),
    'packages/web/vx.config.mjs': config('dep'),
  })
  await mkdir(path.join(root, 'node_modules/@acme'))
  await symlink('../../packages/preset', path.join(root, 'node_modules/@acme/preset'))
  expect(await configImports(path.join(root, 'packages/app/vx.config.mjs'))).toEqual([
    path.join(root, 'packages/preset/index.mjs'),
    path.join(root, 'packages/preset/cmd.mjs'),
  ])
  expect(await configImports(path.join(root, 'packages/web/vx.config.mjs'))).toEqual([])
})
