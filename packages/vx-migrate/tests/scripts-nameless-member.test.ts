// A member whose package.json has no "name" is a project vx names by its
// path, and a root without one `//`: their scripts map like any other's
// (MUI: 8 packages and the root's 35 scripts were left out, and told that vx
// names a project by its package). Turborepo runs none of a nameless member's
// scripts, so a Turborepo repo leaves it out, whichever way in, and says so.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'bun:test'

const BIN = path.resolve(import.meta.dir, '..', 'src', 'bin.ts')

async function dry(files: Record<string, object | string>, ...args: string[]) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vx-init-nameless-'))
  try {
    for (const [file, text] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(root, file)), { recursive: true })
      await writeFile(path.join(root, file), typeof text === 'string' ? text : JSON.stringify(text))
    }
    const proc = Bun.spawn(
      [process.execPath, '--no-install', BIN, '--dry', '--format', 'json', ...args],
      {
        cwd: root,
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )
    const out = await new Response(proc.stdout).text()
    expect(await proc.exited).toBe(0)
    const plan = JSON.parse(out) as { files: { path: string }[]; notes: string[] }
    return {
      configs: plan.files.map((f) => f.path).filter((f) => f.endsWith('vx.config.ts')),
      notes: plan.notes.filter((n) => n.includes('"name"')),
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

const build = { scripts: { build: 'tsc' } }

it('maps the scripts of a member and a root without a name', async () => {
  expect(
    await dry({
      'package.json': { private: true, workspaces: ['packages/*'], scripts: { lint: 'eslint .' } },
      'packages/a/package.json': build,
      'packages/b/package.json': { name: 'b', ...build },
      // CONTROLS: nameless with no script, and with only an empty one.
      'packages/c/package.json': {},
      'packages/d/package.json': { scripts: { build: '' } },
      // A byte-order mark (a Windows editor's) is no parse error.
      'packages/e/package.json': `\uFEFF${JSON.stringify(build)}`,
    }),
  ).toEqual({
    configs: [
      'packages/b/vx.config.ts',
      'packages/a/vx.config.ts',
      'packages/e/vx.config.ts',
      'vx.config.ts',
    ],
    notes: [],
  })
}, 30_000)

it.each(['--keep', '--native'])(
  'leaves one out of a Turborepo repo, %s',
  async (mode) => {
    const nameless = Object.fromEntries(
      ['w', 'x', 'y', 'z'].map((d) => [`packages/${d}/package.json`, build]),
    )
    const files = {
      'package.json': { name: 'r', workspaces: ['packages/*'], packageManager: 'npm@10.9.0' },
      'turbo.json': { tasks: { build: {} } },
      'packages/b/package.json': { name: 'b', ...build },
    }
    expect(await dry({ ...files, ...nameless }, '--no-install', mode)).toEqual({
      configs: mode === '--keep' ? [] : ['packages/b/vx.config.ts'],
      notes: [
        'not mapped: packages/w, packages/x, packages/y, and 1 more — no "name" in package.json, and Turborepo runs no package without one',
      ],
    })
  },
  30_000,
)
