// What `npm publish` uploads is a 1.0 contract surface: a file missing from
// a tarball is a package that installs and then cannot load. Each package
// scripts/build-npm.ts emits (@vzn/vx and every plugin) is packed with
// `npm pack --dry-run --json`, and its file list is compared with
// `tests/contract/pack/<package>.txt`. A stray test or fixture, a file over
// SIZE_CAP, or an `exports` / `bin` target the tarball lacks fails, naming
// the file. Then the packed @vzn/vx and @vzn/vx-migrate are installed with
// npm into a Turbo repo and `turbo()` runs it: a build, then a hit.
//
// `.unsafe`: the emitted packages carry the repo-root README and LICENSE,
// which a sandboxed task may not read, and the install reaches the registry
// for @vzn/vx's own dependencies.
//
// Regenerate after a deliberate change, then review the diff:
//   VX_UPDATE_CONTRACT=1 bun test tests/npm-pack.unsafe.test.ts

import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'bun:test'
import { emitMainPackage, emitPluginPackages } from '../scripts/build-npm.ts'
import { removeNpm, withNpm } from './helpers/npm.js'
import { gitIn, gitInit } from './helpers/workspace.js'

const RECORDS = path.join(import.meta.dir, 'contract', 'pack')
/** No single file a package ships is this large; the largest today is under 100 KiB. */
const SIZE_CAP = 512 * 1024
/** What never belongs in a tarball. */
const STRAY = /(^|\/)(tests?|__tests__|fixtures?)\/|\.test\.[cm]?[jt]s$/

const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'vx-pack-')))
afterAll(() => {
  rmSync(root, { recursive: true, force: true })
  removeNpm()
})

const out = path.join(root, 'npm')
const packages = [
  { name: '@vzn/vx', dir: await emitMainPackage({ version: '9.9.9', outDir: out }) },
  ...(await emitPluginPackages({ version: '9.9.9', outDir: out })),
]

interface Packed {
  files: Array<{ path: string; size: number }>
}

function npm(
  cwd: string,
  args: string[],
  env: NodeJS.ProcessEnv = withNpm(),
): { code: number | null; stdout: string; out: string } {
  const r = Bun.spawnSync({ cmd: ['npm', ...args], cwd, env, stdout: 'pipe', stderr: 'pipe' })
  const stdout = r.stdout.toString()
  return { code: r.exitCode, stdout, out: stdout + r.stderr.toString() }
}

/**
 * The JSON is stdout's alone: npm prints its update notice to stderr when
 * its registry check beats the command, and parsed after the JSON it
 * failed one gate's row (`JSON Parse error`, M-27).
 */
function packed(dir: string, env?: NodeJS.ProcessEnv): Packed['files'] {
  const r = npm(dir, ['pack', '--dry-run', '--json'], env)
  expect(r.code).toBe(0)
  return (JSON.parse(r.stdout) as Packed[])[0]!.files
}

/**
 * One dry-run per package, shared by its two rows: the emitted directory
 * does not change between them, and each `npm pack` is a Node start (~0.4 s
 * of CPU on Linux). A failed pack throws before it is stored, so the second
 * row packs again.
 */
const packs = new Map<string, Packed['files']>()
function packedOnce(dir: string): Packed['files'] {
  let files = packs.get(dir)
  if (files === undefined) {
    files = packed(dir)
    packs.set(dir, files)
  }
  return files
}

// `npm pack` is a Node start plus a tree walk: a cold npm on a loaded
// gate took past bun's 5 s default and the row died mid-spawn (B-39).
const PACK_TIMEOUT_MS = 30_000

const update = process.env['VX_UPDATE_CONTRACT'] === '1' && process.env['CI'] !== 'true'

it('an npm notice on stderr does not reach the parse', () => {
  const bin = path.join(root, 'notice-bin')
  mkdirSync(bin, { recursive: true })
  writeFileSync(
    path.join(bin, 'npm'),
    `#!/bin/sh\necho '[{"files":[{"path":"a.js","size":1}]}]'\necho 'npm notice New major version of npm available!' >&2\n`,
    { mode: 0o755 },
  )
  const files = packed(root, { ...process.env, PATH: `${bin}:${process.env['PATH'] ?? ''}` })
  expect(files).toEqual([{ path: 'a.js', size: 1 }])
})

describe('the npm tarballs', () => {
  for (const { name, dir } of packages) {
    const file = path.join(RECORDS, `${name.replace('@vzn/', '')}.txt`)

    it(
      `${name}: its file list agrees with tests/contract/pack/, no strays, none too large`,
      () => {
        const files = packedOnce(dir)
        const live =
          files
            .map((f) => f.path)
            .sort()
            .join('\n') + '\n'
        if (update) writeFileSync(file, live)
        expect({
          stray: files.filter((f) => STRAY.test(f.path)).map((f) => f.path),
          oversize: files.filter((f) => f.size > SIZE_CAP).map((f) => `${f.path} (${f.size} B)`),
        }).toEqual({ stray: [], oversize: [] })
        expect(live).toBe(readFileSync(file, 'utf8'))
      },
      PACK_TIMEOUT_MS,
    )

    it(
      `${name}: every exports and bin target is in the tarball`,
      () => {
        const list = new Set(packedOnce(dir).map((f) => f.path))
        const manifest = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')) as {
          exports?: unknown
          bin?: Record<string, string>
        }
        const targets: string[] = []
        const walk = (v: unknown): void => {
          if (typeof v === 'string') targets.push(v)
          else if (v !== null && typeof v === 'object') for (const x of Object.values(v)) walk(x)
        }
        walk(manifest.exports)
        walk(manifest.bin)
        expect(targets.length).toBeGreaterThan(0)
        const shipped = (t: string): boolean =>
          t.endsWith('/*') ? [...list].some((f) => f.startsWith(t.slice(0, -1))) : list.has(t)
        expect(targets.map((t) => t.replace(/^\.\//, '')).filter((t) => !shipped(t))).toEqual([])
      },
      PACK_TIMEOUT_MS,
    )

    // npm rewrites a `./` bin on publish and warns "script name was cleaned"
    // for each (seen publishing 0.0.660 to a local registry).
    it(`${name}: no bin path npm would rewrite`, () => {
      const manifest = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')) as {
        bin?: Record<string, string>
      }
      expect(Object.values(manifest.bin ?? {}).filter((b) => b.startsWith('./'))).toEqual([])
    })
  }

  // npm keeps 65,536 characters of a README, so vx-migrate's stopped in the
  // middle of a sentence, before the command most readers come for.
  it('every README fits what npm shows, a long one ending in links to the rest', () => {
    const long = packages.filter(({ dir }) => {
      const text = readFileSync(path.join(dir, 'README.md'), 'utf8')
      expect(text.length).toBeLessThanOrEqual(65_536)
      return text.includes('## The rest of this page')
    })
    expect(long.map((p) => p.name)).toEqual(['@vzn/vx-dte', '@vzn/vx-migrate'])
    const migrate = readFileSync(path.join(long[1]!.dir, 'README.md'), 'utf8')
    expect(migrate).toContain(
      '](https://vznjs.github.io/vx/plugins/vx-migrate/#bunx-vznvx-migrate--write-the-configs)',
    )
  })

  it('a script can import a shipped JSON Schema, and find the package', () => {
    const { dir } = packages.find((p) => p.name === '@vzn/vx')!
    const at = path.join(root, 'schemas', 'node_modules', '@vzn')
    mkdirSync(at, { recursive: true })
    cpSync(dir, path.join(at, 'vx'), { recursive: true })
    const script = path.join(root, 'schemas', 'a.mjs')
    writeFileSync(
      script,
      "import s from '@vzn/vx/schemas/last.json' with { type: 'json' }\nimport p from '@vzn/vx/package.json' with { type: 'json' }\nconsole.log(typeof s, p.name)\n",
    )
    for (const cmd of ['node', process.execPath]) {
      const r = Bun.spawnSync([cmd, script], { cwd: path.dirname(script) })
      expect(r.stdout.toString() + r.stderr.toString()).toBe('object @vzn/vx\n')
    }
  })

  it('a record exists for each package, and none for another', () => {
    const recorded = readdirSync(RECORDS)
      .map((f) => f.replace(/\.txt$/, ''))
      .sort()
    expect(recorded).toEqual(packages.map((p) => p.name.replace('@vzn/', '')).sort())
  })

  it('installed from the tarballs with npm, turbo() builds a Turbo repo, then hits', () => {
    const tgz = path.join(root, 'tgz')
    mkdirSync(tgz)
    // npm() gives the package edges `^build` follows, from the lockfile the install writes.
    for (const name of ['@vzn/vx', '@vzn/vx-migrate', '@vzn/vx-lockfile']) {
      const { dir } = packages.find((p) => p.name === name)!
      expect(npm(dir, ['pack', '--pack-destination', tgz]).code).toBe(0)
    }
    const repo = path.join(root, 'repo')
    const write = (rel: string, text: string): void => {
      mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true })
      writeFileSync(path.join(repo, rel), text)
    }
    write(
      'package.json',
      JSON.stringify({ name: 'turbo-repo', private: true, workspaces: ['packages/*'] }),
    )
    write(
      'turbo.json',
      JSON.stringify({
        tasks: { build: { dependsOn: ['^build'], inputs: ['src/**'], outputs: ['dist/**'] } },
      }),
    )
    for (const [name, deps] of [
      ['lib', {}],
      ['app', { lib: '*' }],
    ] as const) {
      write(
        `packages/${name}/package.json`,
        JSON.stringify({
          name,
          version: '0.0.0',
          dependencies: deps,
          scripts: { build: 'mkdir -p dist && cp src/index.js dist/' },
        }),
      )
      write(`packages/${name}/src/index.js`, `export const ${name} = 1\n`)
    }
    write('.gitignore', 'node_modules\ndist\n.vx/cache/\n')
    write(
      '.vx/workspace.ts',
      "import { defineWorkspace } from '@vzn/vx'\nimport { npm } from '@vzn/vx-lockfile'\nimport { turbo } from '@vzn/vx-migrate'\n\nexport default defineWorkspace({ plugins: [turbo(), npm()] })\n",
    )
    gitInit(repo)
    gitIn(repo)('add', '-A')
    gitIn(repo)('commit', '-q', '-m', 'init')
    const tarballs = [
      'vzn-vx-9.9.9.tgz',
      'vzn-vx-migrate-9.9.9.tgz',
      'vzn-vx-lockfile-9.9.9.tgz',
    ].map((f) => path.join(tgz, f))
    const install = npm(repo, ['install', '-D', '--no-audit', '--no-fund', ...tarballs])
    expect([install.code, install.code === 0 ? '' : install.out]).toEqual([0, ''])
    const statuses = (): Record<string, string> => {
      const r = Bun.spawnSync({
        cmd: ['npx', 'vx', 'last', '--format', 'json'],
        cwd: repo,
        env: withNpm(),
        stdout: 'pipe',
      })
      const last = JSON.parse(r.stdout.toString()) as {
        tasks: Array<{ project: string; task: string; status: string }>
      }
      return Object.fromEntries(last.tasks.map((t) => [`${t.project}#${t.task}`, t.status]))
    }
    const vx = (...args: string[]): number | null =>
      Bun.spawnSync({
        cmd: ['npx', 'vx', ...args],
        cwd: repo,
        env: withNpm(),
        stdout: 'pipe',
        stderr: 'pipe',
      }).exitCode
    const run = (): number | null => vx('run', 'build', '--all')
    // A user's first step: a run refuses with no lock.
    expect(vx('lock')).toBe(0)
    expect(run()).toBe(0)
    expect(statuses()).toEqual({ 'app#build': 'success', 'lib#build': 'success' })
    expect(run()).toBe(0)
    expect(statuses()).toEqual({ 'app#build': 'cache-hit', 'lib#build': 'cache-hit' })
  }, 180_000)
})
