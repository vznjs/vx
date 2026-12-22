// The release tree `npm publish` uploads is assembled by
// scripts/build-npm.ts, which nothing but the release workflow ran — so when
// `packages/vx/plugins/` left with the last plugin subpath, the script kept
// copying it and v0.0.19 died at the first assemble step (2026-09-12). These
// pins assemble the real @vzn/vx package on every gate: the copy list is
// derived from the exports map, and every path it names has to exist.
//
// `.unsafe`: the emitted package carries the repo-root README and LICENSE,
// which a sandboxed project task may not read.
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'bun:test'
import {
  TARGETS,
  emitMainPackage,
  emitPlatformPackages,
  emitPluginPackages,
} from '../scripts/build-npm.ts'
import { publishOrder } from '../scripts/release.ts'
import config from '../vx.config.ts'

const CORE = path.resolve(import.meta.dir, '..')
const out = mkdtempSync(path.join(tmpdir(), 'vx-build-npm-'))
afterAll(() => rmSync(out, { recursive: true, force: true }))

interface Manifest {
  name: string
  version: string
  files: string[]
  exports: Record<string, unknown>
  typesVersions?: Record<string, unknown>
  bin: Record<string, string>
}

const mainDir = await emitMainPackage({ version: '9.9.9', outDir: out })
const manifest = (await Bun.file(path.join(mainDir, 'package.json')).json()) as Manifest

describe('the published @vzn/vx tree', () => {
  it('is assembled from paths that exist', () => {
    expect(manifest.name).toBe('@vzn/vx')
    expect(manifest.version).toBe('9.9.9')
    const missing = manifest.files.filter((f) => !existsSync(path.join(mainDir, f)))
    expect(missing).toEqual([])
  })

  it('ships the entry the exports map and the launcher name', async () => {
    expect(await Bun.file(path.join(mainDir, 'src', 'index.ts')).exists()).toBe(true)
    expect(manifest.bin).toEqual({ vx: 'launcher.cjs' })
    expect(await Bun.file(path.join(mainDir, manifest.bin.vx!)).exists()).toBe(true)
  })

  it('copies exactly what the workspace manifest declares', async () => {
    const core = (await Bun.file(path.join(CORE, 'package.json')).json()) as Manifest
    // Less `./testing`: the workspace's own tests import it, and tests/ never ships.
    const { './testing': testing, ...shipped } = core.exports
    expect(testing).toBeDefined()
    // Types from the emitted files, code from the source.
    expect(Object.keys(shipped)).toEqual(['.', './config', './schemas/*', './package.json'])
    expect(manifest.exports).toEqual({
      '.': { types: './types/index.d.ts', import: './src/index.ts' },
      './config': { types: './types/config.d.ts', import: './src/config.ts' },
      './schemas/*': './schemas/*',
      './package.json': './package.json',
    })
    // node10 resolution reads no `exports`: `@vzn/vx/config` resolved only
    // in the workspace, and cal.com's published-package builds hit TS2307.
    expect(manifest.typesVersions).toEqual({ '*': { config: ['./types/config.d.ts'] } })
    expect(core.typesVersions).toEqual({ '*': { config: ['./src/config.ts'] } })
    expect(manifest.files).toEqual([
      'src',
      'types',
      'schemas',
      'skills',
      'launcher.cjs',
      'README.md',
      'LICENSE',
    ])
  })
})

// Yarn 2+ runs every package bin through `node`, whatever the file holds:
// the published bin was `launcher.sh`, and `yarn vx` (or a package.json
// script calling vx) died in Node with ERR_UNKNOWN_FILE_EXTENSION before vx
// started. The bin is now one file that sh and Node both run.
const KEY = `${process.platform}-${process.arch}`
const GLIBC = { x64: '/lib64/ld-linux-x86-64.so.2', arm64: '/lib/ld-linux-aarch64.so.1' }
const NODE = Bun.which('node')
const nativeBinary =
  TARGETS.some((t) => t.target === KEY) &&
  (process.platform !== 'linux' || existsSync(GLIBC[process.arch as keyof typeof GLIBC] ?? '/'))

describe.skipIf(NODE === null || !nativeBinary)('the published bin, installed', async () => {
  const root = path.join(out, 'installed')
  const dist = path.join(out, 'dist')
  mkdirSync(dist, { recursive: true })
  for (const t of TARGETS) {
    writeFileSync(path.join(dist, `vx-${t.target}`), '#!/bin/sh\necho "vx $*"\n')
    chmodSync(path.join(dist, `vx-${t.target}`), 0o755)
  }
  const nodeModules = path.join(root, 'node_modules')
  await emitPlatformPackages({
    targets: TARGETS,
    version: '9.9.9',
    outDir: nodeModules,
    distDir: dist,
  })
  cpSync(mainDir, path.join(nodeModules, '@vzn', 'vx'), { recursive: true })
  const bin = path.join(nodeModules, '@vzn', 'vx', manifest.bin.vx!)
  // Started by the kernel, the bin must reach the binary with no Node at all.
  const noNode = path.join(out, 'tools')
  mkdirSync(noNode)
  for (const t of ['sh', 'readlink', 'uname']) symlinkSync(Bun.which(t)!, path.join(noNode, t))
  const run = (cmd: string[], PATH = process.env['PATH']) => {
    const r = Bun.spawnSync({ cmd, cwd: root, env: { ...process.env, PATH, VX_HANDED_OFF: '/x' } })
    return [r.exitCode, `${r.stdout.toString()}${r.stderr.toString()}`]
  }

  it('runs the binary when Node starts it, as Yarn 2+ does', () => {
    expect(run([NODE!, bin, '--version'])).toEqual([0, 'vx --version\n'])
  })

  it('runs the binary when the kernel starts it, as npm, pnpm and Bun do', () => {
    expect(run([bin, '--version'], noNode)).toEqual([0, 'vx --version\n'])
    expect(readFileSync(bin, 'utf8')).toStartWith("#!/bin/sh\n':' /*\n")
  })

  it('asks Yarn to unzip the platform package, where its binary can run', () => {
    const platform = JSON.parse(
      readFileSync(path.join(nodeModules, '@vzn', `vx-${KEY}`, 'package.json'), 'utf8'),
    ) as { preferUnplugged?: boolean }
    expect(platform.preferUnplugged).toBe(true)
  })
})

// Item 656: until 0.1.0 only @vzn/vx reached npm, while the docs told users
// to `bunx @vzn/vx-migrate`. Every public workspace package is now emitted
// and published with the release; these rows hold the set and the shape.
describe('the published plugin packages', async () => {
  const REPO = path.resolve(CORE, '..', '..')
  const pluginOut = path.join(out, 'plugins-tree')
  const emitted = await emitPluginPackages({ version: '9.9.9', outDir: pluginOut })

  it('are every public workspace package but @vzn/vx, and no other', async () => {
    const publicNames: string[] = []
    for (const dir of readdirSync(path.join(REPO, 'packages'))) {
      const file = path.join(REPO, 'packages', dir, 'package.json')
      if (!existsSync(file)) continue
      const pkg = (await Bun.file(file).json()) as { name: string; private?: boolean }
      if (pkg.private !== true && pkg.name !== '@vzn/vx') publicNames.push(pkg.name)
    }
    expect(emitted.map((e) => e.name).sort()).toEqual(publicNames.sort())
    // A floor, so a walk that finds nothing cannot agree with an emitter
    // that emits nothing.
    expect(publicNames).toEqual(
      expect.arrayContaining([
        '@vzn/vx-ci',
        '@vzn/vx-lockfile',
        '@vzn/vx-migrate',
        '@vzn/vx-otel',
        '@vzn/vx-reapi',
        '@vzn/vx-history',
      ]),
    )
  })

  // A server declares no @vzn/vx peer: its users install it alone (#4441).
  const vzn = (m: Record<string, unknown>): Record<string, string> => {
    const out: Record<string, string> = {}
    for (const [kind, field] of [
      ['dep', 'dependencies'],
      ['peer', 'peerDependencies'],
    ] as const) {
      for (const [dep, r] of Object.entries((m[field] ?? {}) as Record<string, string>))
        if (dep.startsWith('@vzn/')) out[`${kind} ${dep}`] = `${kind} ${r}`
    }
    return out
  }
  const source = (dir: string): Record<string, unknown> =>
    JSON.parse(
      readFileSync(path.join(REPO, 'packages', path.basename(dir), 'package.json'), 'utf8'),
    )

  it('carry the release version, every @vzn/* pinned to it and a provenance-ready repository', async () => {
    const shapes: unknown[] = []
    for (const { name, dir } of emitted) {
      const m = (await Bun.file(path.join(dir, 'package.json')).json()) as Record<string, unknown>
      shapes.push({
        name,
        version: m.version,
        vzn: vzn(m),
        repository: m.repository,
        dev: m.devDependencies,
      })
    }
    expect(shapes).toEqual(
      emitted.map(({ name, dir }) => ({
        name,
        version: '9.9.9',
        vzn: Object.fromEntries(
          Object.entries(vzn(source(dir))).map(([dep, r]) => [
            dep,
            r.startsWith('peer ') ? 'peer ^9.9.9' : 'dep 9.9.9',
          ]),
        ),
        repository: {
          type: 'git',
          url: 'git+https://github.com/vznjs/vx.git',
          directory: `packages/${path.basename(dir)}`,
        },
        dev: undefined,
      })),
    )
    // A floor, so a source that declares nothing cannot agree with it.
    const shapeOf = (n: string) =>
      (shapes as Array<{ name: string; vzn: unknown }>).find((s) => s.name === n)?.vzn
    expect([shapeOf('@vzn/vx-history'), shapeOf('@vzn/vx-cache-server')]).toEqual([
      { 'peer @vzn/vx': 'peer ^9.9.9' },
      { 'dep @vzn/vx-devtools': 'dep 9.9.9' },
    ])
  })

  // npm search ranks on description and keywords; the release shipped
  // @vzn/vx as "An open, extensible monorepo task runner." with its homepage
  // on the GitHub README, and every plugin with no keywords at all. vx is a
  // task orchestrator, not a JS monorepo tool (M 2026-11-24).
  it('are found on npm by vx and task-orchestrator, @vzn/vx pointing at the docs site', async () => {
    const found: unknown[] = []
    for (const dir of [mainDir, ...emitted.map((e) => e.dir)]) {
      const m = (await Bun.file(path.join(dir, 'package.json')).json()) as {
        name: string
        description?: string
        keywords?: string[]
      }
      found.push({
        name: m.name,
        described: (m.description ?? '').length > 0,
        vx: m.keywords?.includes('vx') ?? false,
        orchestrator: m.keywords?.includes('task-orchestrator') ?? false,
      })
    }
    expect(found).toEqual(
      ['@vzn/vx', ...emitted.map((e) => e.name)].map((name) => ({
        name,
        described: true,
        vx: true,
        orchestrator: true,
      })),
    )
    const main = (await Bun.file(path.join(mainDir, 'package.json')).json()) as Record<
      string,
      unknown
    >
    expect([main.description, main.homepage]).toEqual([
      'Task orchestration you own: correct, sandboxed, extensible, with a content-addressed build cache.',
      'https://vznjs.github.io/vx/',
    ])
  })

  // The sandbox is a plugin (M, 2026-12-20): @vzn/vx names no sandbox
  // runtime at all, and @vzn/vx-sandbox depends on it.
  it('@vzn/vx names no sandbox runtime; @vzn/vx-sandbox depends on it', async () => {
    const m = (await Bun.file(path.join(mainDir, 'package.json')).json()) as Record<string, any>
    const srt = '@anthropic-ai/sandbox-runtime'
    const named = (p: Record<string, any>) =>
      ['dependencies', 'optionalDependencies', 'peerDependencies'].map((k) => p[k]?.[srt])
    expect(named(m)).toEqual([undefined, undefined, undefined])
    const sb = emitted.find((e) => e.name === '@vzn/vx-sandbox')!
    const s = (await Bun.file(path.join(sb.dir, 'package.json')).json()) as Record<string, any>
    expect(s.dependencies?.[srt]).toMatch(/^\^0\./)
  })

  it('ship every file they declare, with every bin still executable', async () => {
    const missing: string[] = []
    const notExecutable: string[] = []
    for (const { name, dir } of emitted) {
      const m = (await Bun.file(path.join(dir, 'package.json')).json()) as {
        files: string[]
        bin?: Record<string, string>
      }
      for (const f of m.files) if (!existsSync(path.join(dir, f))) missing.push(`${name}: ${f}`)
      for (const bin of Object.values(m.bin ?? {})) {
        if ((statSync(path.join(dir, bin)).mode & 0o111) === 0)
          notExecutable.push(`${name}: ${bin}`)
      }
    }
    expect(missing).toEqual([])
    expect(notExecutable).toEqual([])
    // CONTROL: the one package with bins has both of them in the tree.
    const migrate = emitted.find((e) => e.name === '@vzn/vx-migrate')!
    expect(existsSync(path.join(migrate.dir, 'src', 'nx-exec.cjs'))).toBe(true)
  })

  // Roadmap 1.2 (item 668): a page that tells a user to install, run or
  // import a package names one this release publishes. The set is the
  // emitter's own output plus @vzn/vx, not a list kept beside it. Design
  // notes and the shipped history quote packages that never shipped
  // (`@vzn/cache`) and are not instructions. A package under packages/
  // still marked private ships too: the docs describe the released product
  // (2026-10-26: "docs describe perfect experience").
  it('are the only @vzn packages the docs tell a user to install, run or import', () => {
    const shipping = readdirSync(path.join(REPO, 'packages'))
      .map((d) => path.join(REPO, 'packages', d, 'package.json'))
      .filter((f) => existsSync(f))
      .map((f) => (JSON.parse(readFileSync(f, 'utf8')) as { name: string }).name)
    const published = new Set([...emitted.map((e) => e.name), ...shipping, '@vzn/vx'])
    const walkMd = (dir: string, out: string[] = []): string[] => {
      for (const name of readdirSync(dir)) {
        const p = path.join(dir, name)
        if (name === 'node_modules' || name === 'history' || name === 'design') continue
        if (statSync(p).isDirectory()) walkMd(p, out)
        else if (/\.mdx?$/.test(name)) out.push(p)
      }
      return out
    }
    const pages = [
      path.join(REPO, 'README.md'),
      ...readdirSync(path.join(REPO, 'packages'))
        .map((d) => path.join(REPO, 'packages', d, 'README.md'))
        .filter((f) => existsSync(f)),
      ...walkMd(path.join(CORE, 'docs')),
      ...walkMd(path.join(REPO, 'private', 'vx-docs', 'src', 'content', 'docs')),
    ]
    const COMMAND =
      /\b(?:bunx|npx|bun x|bun add|bun install|npm i|npm install|pnpm add|pnpm dlx|yarn add|yarn dlx)\b[^\n`]*/g
    const IMPORT = /\bfrom\s+['"](@vzn\/[a-z0-9-]+)/g
    const named = new Map<string, string>()
    for (const file of pages) {
      // The site tree is also @vzn/vx-docs#build's output: a page the import
      // script is rewriting may vanish between the walk and the read.
      let text: string
      try {
        text = readFileSync(file, 'utf8')
      } catch {
        continue
      }
      const rel = path.relative(REPO, file)
      for (const m of text.matchAll(COMMAND))
        for (const n of m[0].matchAll(/@vzn\/[a-z0-9-]+/g)) named.set(n[0], rel)
      // A page that links a package from a checkout (`bun link --save`)
      // says it is not on npm: its import is no install.
      const linked = new Set(
        [...text.matchAll(/\bbun link --save\b[^\n`]*/g)].flatMap((m) =>
          [...m[0].matchAll(/@vzn\/[a-z0-9-]+/g)].map((n) => n[0]),
        ),
      )
      for (const m of text.matchAll(IMPORT)) if (!linked.has(m[1]!)) named.set(m[1]!, rel)
    }
    const unpublished = [...named].filter(([name]) => !published.has(name))
    expect(unpublished).toEqual([])
    // Floor: the adoption entry point the README leads with is seen, so a
    // walk or a pattern that finds nothing cannot pass.
    expect(named.has('@vzn/vx-migrate')).toBe(true)
    expect(named.has('@vzn/vx-lockfile')).toBe(true)
  })

  it('are published by the release, after @vzn/vx', () => {
    expect(config.tasks?.['release.npm.linux.publish']?.dependsOn).toContain(
      'release.npm.linux.assemble',
    )
    const names = emitted.map((e) => path.basename(e.dir)).sort()
    expect(publishOrder('linux', names)).toEqual([
      '@vzn/vx-linux-x64',
      '@vzn/vx-linux-arm64',
      'vx',
      ...names.map((n) => `plugins/${n}`),
    ])
  })
})
