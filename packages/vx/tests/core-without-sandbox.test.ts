// Core depends on no sandbox and knows no sandbox plugin (M, 2026-12-20):
// exec.sandbox is its config, running it a plugin's. Run from a copy of the
// source with no packages installed, `vx lock` refuses a sandboxed task
// (no plugin runs it) and runs the rest.
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, expect, it } from 'bun:test'

const root = path.resolve(import.meta.dir, '..')
const dirs: string[] = []
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true })
})

it('vx from source runs with no sandbox installed, and refuses a sandboxed task', async () => {
  const out = await mkdtemp(path.join(os.tmpdir(), 'vx-no-srt-'))
  dirs.push(out)
  const copy = path.join(out, 'vx')
  await cp(path.join(root, 'src'), path.join(copy, 'src'), { recursive: true })
  await cp(path.join(root, 'package.json'), path.join(copy, 'package.json'))
  // An empty node_modules: the runtime is absent, and Bun auto-installs
  // nothing where one exists.
  await mkdir(path.join(out, 'node_modules'))
  const ws = path.join(out, 'ws')
  const files: Record<string, string> = {
    'package.json': JSON.stringify({ name: 'ws', private: true, workspaces: ['app'] }),
    '.vx/workspace.mjs': 'export default {}\n',
    'app/package.json': JSON.stringify({ name: 'app' }),
    'app/vx.config.mjs': `export default {
  tasks: {
    plain: { exec: { command: 'echo plain-$((40 + 2))' } },
    boxed: { exec: { command: 'echo boxed-$((40 + 2))', sandbox: {} } },
  },
}
`,
  }
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(ws, rel)), { recursive: true })
    await writeFile(path.join(ws, rel), text)
  }
  Bun.spawnSync({ cmd: ['git', 'init', '-q'], cwd: ws })
  const vx = (...args: string[]) => {
    const r = Bun.spawnSync({
      cmd: [process.execPath, path.join(copy, 'src', 'bin.ts'), ...args],
      cwd: ws,
      env: { ...process.env, NO_COLOR: '1', VX_LOCK_REVIEW_FILES: 'false' },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    return { code: r.exitCode, said: `${r.stdout.toString()}${r.stderr.toString()}` }
  }
  const refused = vx('lock')
  expect(refused.said).toContain('app#boxed set exec.sandbox, but no plugin')
  expect(refused.code).not.toBe(0)
  await writeFile(
    path.join(ws, 'app/vx.config.mjs'),
    `export default { tasks: { plain: { exec: { command: 'echo plain-$((40 + 2))' } } } }\n`,
  )
  expect(vx('lock').code).toBe(0)
  const ran = vx('run', 'app#plain')
  expect(ran.said).toContain('plain-42')
  expect(ran.code).toBe(0)
}, 60_000)

it('no core source imports a sandbox runtime', async () => {
  const pkg = await Bun.file(path.join(root, 'package.json')).json()
  const named = Object.keys({ ...pkg.dependencies, ...pkg.peerDependencies })
  expect(named.filter((n) => n.includes('sandbox'))).toEqual([])
  const glob = new Bun.Glob('src/**/*.ts')
  const importing: string[] = []
  for await (const rel of glob.scan(root))
    if ((await Bun.file(path.join(root, rel)).text()).includes('@anthropic-ai/sandbox-runtime'))
      importing.push(rel)
  expect(importing).toEqual([])
})

it('no core source names a sandbox plugin package', async () => {
  const naming: string[] = []
  for await (const rel of new Bun.Glob('src/**/*.ts').scan(root))
    if ((await Bun.file(path.join(root, rel)).text()).includes('vx-sandbox')) naming.push(rel)
  expect(naming).toEqual([])
})
