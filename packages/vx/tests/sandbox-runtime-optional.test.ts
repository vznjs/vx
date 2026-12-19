// The sandbox runtime is an optional peer of @vzn/vx (M, 2026-12-19): the
// binary embeds it, and vx run from source loads it only for a sandboxed
// task. Run from a copy of the source with no runtime installed, a plain
// task runs and a sandboxed one fails with one line naming the package.
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, expect, it } from 'bun:test'

const root = path.resolve(import.meta.dir, '..')
const dirs: string[] = []
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true })
})

it('vx from source runs without the sandbox runtime, and names it for a sandboxed task', async () => {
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
  expect(vx('lock').code).toBe(0)
  const plain = vx('run', 'app#plain')
  expect(plain.said).toContain('plain-42')
  expect(plain.code).toBe(0)
  const boxed = vx('run', 'app#boxed')
  expect(boxed.code).toBe(1)
  expect(boxed.said).toContain(
    'sandbox not available: the sandbox needs @anthropic-ai/sandbox-runtime@0.0.83: install it where vx is installed',
  )
  expect(boxed.said).not.toContain('boxed-42')
}, 60_000)

it('the line names the version package.json pins the peer to', async () => {
  const pkg = await Bun.file(path.join(root, 'package.json')).json()
  const session = await Bun.file(path.join(root, 'src/sandbox/session.ts')).text()
  const range = pkg.peerDependencies['@anthropic-ai/sandbox-runtime'] as string
  expect([range, pkg.devDependencies['@anthropic-ai/sandbox-runtime']]).toEqual([range, range])
  expect(session).toContain(`const SRT_VERSION = '${range.replace(/^\^/, '')}'`)
})
