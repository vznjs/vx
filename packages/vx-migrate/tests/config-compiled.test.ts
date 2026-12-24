// A tsconfig with no `include` compiles each file of its folder. A migrated
// `vx.config.ts` moved `dist/index.js` to `dist/src/index.js` under a green
// run, or failed the build with TS6059 where `rootDir` is `src`.

import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'

const BIN = path.resolve(import.meta.dir, '../src/bin.ts')
let root: string
beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'vx-compiled-')))
  await write('package.json', { name: 'root', private: true, workspaces: ['packages/*'] })
})
afterEach(() => rm(root, { recursive: true, force: true }))

async function write(rel: string, body: unknown): Promise<void> {
  const at = path.join(root, rel)
  await mkdir(path.dirname(at), { recursive: true })
  await writeFile(at, typeof body === 'string' ? body : JSON.stringify(body))
}

const pkg = async (name: string, build: string, files: Record<string, unknown>): Promise<void> => {
  await write(`packages/${name}/package.json`, { name, scripts: { build } })
  await write(`packages/${name}/src/index.ts`, 'export const x: number = 1\n')
  for (const [f, body] of Object.entries(files)) await write(`packages/${name}/${f}`, body)
}

const migrate = async (): Promise<string> => {
  const p = Bun.spawn([process.execPath, BIN, '--no-install'], {
    cwd: root,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [out, err, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ])
  expect([code, code === 0 ? '' : out + err]).toEqual([0, ''])
  return out
}

const configs = async (): Promise<Record<string, string[]>> => {
  const out: Record<string, string[]> = {}
  for (const d of (await readdir(path.join(root, 'packages'))).sort())
    out[d] = (await readdir(path.join(root, 'packages', d))).filter((f) => f.startsWith('vx.'))
  return out
}

it('writes a config tsc leaves out where the build compiles the whole folder', async () => {
  await write('tsconfig.base.json', { compilerOptions: { outDir: '${configDir}/dist' } })
  await write('tsconfig.all.json', { include: ['${configDir}/**/*'] })
  const opts = { outDir: 'dist', types: [] }
  // Compiled with it.
  await pkg('a', 'tsc', { 'tsconfig.json': { compilerOptions: opts } })
  await pkg('b', 'tsc --build', { 'tsconfig.json': { extends: '../../tsconfig.base.json' } })
  await pkg('c', 'nest build', {
    'tsconfig.json': { compilerOptions: opts },
    'tsconfig.build.json': { extends: './tsconfig.json', exclude: ['node_modules', 'test'] },
  })
  await pkg('d', 'tsc', { 'tsconfig.json': { extends: '../../tsconfig.all.json' } })
  await pkg('e', 'tsc', { 'tsconfig.json': { include: ['.'] } })
  await pkg('f', 'tsc', { 'tsconfig.json': { exclude: ['*.config.ts'] } })
  await write('packages/g/package.json', {
    name: 'g',
    scripts: { build: 'tsc', typecheck: 'tsc --noEmit' },
  })
  await write('packages/g/tsconfig.json', {})
  // Not.
  await pkg('p', 'tsc', { 'tsconfig.json': { include: ['src'] } })
  await pkg('q', 'tsc --noEmit', { 'tsconfig.json': {} })
  await pkg('r', 'vite build', { 'tsconfig.json': {} })
  await pkg('s', 'tsc', { 'tsconfig.json': { files: ['src/index.ts'] } })
  await pkg('t', 'tsc', { 'tsconfig.json': { exclude: ['*.config.*'] } })
  await write('packages/r/tsconfig.eslint.json', {})
  await pkg('u', 'tsc', { 'tsconfig.json': { include: ['src/**/*', 'types/*.ts'] } })
  const out = await migrate()
  const mjs = ['vx.config.mjs']
  const mts = ['vx.config.mts']
  expect(await configs()).toEqual({
    ...{ a: mjs, b: mjs, c: mjs, d: mjs, e: mjs, f: mjs, g: mjs },
    ...{ p: mts, q: mts, r: mts, s: mts, t: mts, u: mts },
  })
  expect(out).not.toContain('compiles each file')
}, 60_000)

it('names the tsconfig that takes JavaScript too', async () => {
  await pkg('a', 'tsc', { 'tsconfig.json': { compilerOptions: { allowJs: true } } })
  await pkg('b', 'tsc', {
    'tsconfig.json': { compilerOptions: { allowJs: true }, exclude: ['test'] },
  })
  const out = await migrate()
  expect(out).toContain(
    'packages/a/tsconfig.json compiles each file of its folder, vx.config.mjs too: add "exclude": ["node_modules", "dist", "vx.config.mjs"] to it',
  )
  expect(out).toContain(
    'packages/b/tsconfig.json compiles each file of its folder, vx.config.mjs too: add "vx.config.mjs" to its "exclude"',
  )
}, 60_000)

it("builds what it built before, by the repo's own compiler", async () => {
  const opts = { outDir: 'dist', types: [], module: 'nodenext', skipLibCheck: true }
  await pkg('a', 'tsc', { 'tsconfig.json': { compilerOptions: { ...opts, rootDir: 'src' } } })
  await migrate()
  const tsc = path.join(
    path.dirname(Bun.resolveSync('typescript/package.json', path.resolve(BIN, '../../../..'))),
    'bin/tsc',
  )
  const p = Bun.spawnSync(['node', tsc], { cwd: path.join(root, 'packages/a') })
  expect(p.stdout.toString()).toBe('')
  expect(existsSync(path.join(root, 'packages/a/dist/index.js'))).toBe(true)
}, 60_000)

it('takes the config back from an output that covers its new name', async () => {
  await write('turbo.json', { tasks: { build: { outputs: ['*.mjs', 'dist/**'] } } })
  await write('package.json', {
    name: 'root',
    private: true,
    workspaces: ['packages/*'],
    devDependencies: { turbo: '*' },
  })
  await pkg('a', 'tsc', { 'tsconfig.json': {} })
  // Without git's list no wildcard output is kept.
  for (const args of [
    ['init', '-q'],
    ['add', '-A'],
  ])
    Bun.spawnSync(['git', ...args], { cwd: root })
  await migrate()
  expect(await readFile(path.join(root, 'packages/a/vx.config.mjs'), 'utf8')).toContain(
    "'!vx.config.mjs'",
  )
}, 60_000)
