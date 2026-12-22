#!/usr/bin/env bun
// Assemble the publishable npm tree from the compiled standalone binaries
// (`dist/vx-<target>`, produced by `vx run build`).
//
// Emits, under <out> (default dist/npm):
//   @vzn/vx-<target>/  — one per platform: the raw `vx` binary + os/cpu manifest,
//                        kept unzipped under Yarn Plug'n'Play
//   vx/                — the primary @vzn/vx package: library source
//                        (exports ./src/index.ts) PLUS launcher.cjs (sh, or Node
//                        when `node` runs it) + the 4 platform packages as
//                        optionalDependencies.
//   plugins/<dir>/     — every other public workspace package (the plugins),
//                        at the same version, peer-pinned to this @vzn/vx
//                        (`--only=plugins` emits these alone).
//
// npm installs only the platform package matching the user's os/cpu, and the
// launcher execs its binary — so `npm i -g @vzn/vx` gives the command with NO
// Bun and no install-time download.
//
// A release assembles its tree with these emitters and publishes it from
// scripts/release.ts (`release.npm.<os>.assemble`, `release.npm.<os>.publish`);
// this script only builds the tree.
//
//   bun packages/vx/scripts/build-npm.ts <version> [--out=dist/npm] [--only=linux-x64|plugins]

import { existsSync } from 'node:fs'
import { chmod, cp, mkdir, readdir, rm } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { TYPES, declarationOf, emitDeclarations, typedExports } from './declarations.ts'
import { SITE } from './release-notes.ts'

interface Target {
  target: string
  os: string
  cpu: string
}

export const TARGETS: readonly Target[] = [
  { target: 'linux-x64', os: 'linux', cpu: 'x64' },
  { target: 'linux-arm64', os: 'linux', cpu: 'arm64' },
  { target: 'darwin-x64', os: 'darwin', cpu: 'x64' },
  { target: 'darwin-arm64', os: 'darwin', cpu: 'arm64' },
]

const ROOT = resolve(import.meta.dir, '..', '..', '..') // packages/vx/scripts -> repo root
// Core is a workspace member now, so its sources, manifest and compiled
// binaries live under packages/vx — only README/LICENSE stay repo-wide.
const CORE = join(ROOT, 'packages', 'vx')
const NOTICES_FILE = 'THIRD_PARTY_NOTICES.txt'
/** Object form: npm rewrites a string on publish and warns about it each time. */
const REPO_URL = 'https://github.com/vznjs/vx'
// npm rewrites a bare string into this object, so it is written out already
// in the shape npm stores — see the workflow's note on `repository`.
const REPOSITORY = { type: 'git', url: `git+${REPO_URL}.git` } as const

function parseArgs(argv: readonly string[]): { version: string; out: string; only?: string } {
  let version: string | undefined
  let out = 'dist/npm'
  let only: string | undefined
  for (const a of argv) {
    if (a.startsWith('--out=')) out = a.slice('--out='.length)
    else if (a.startsWith('--only=')) only = a.slice('--only='.length)
    else if (!a.startsWith('--')) version = a
  }
  if (version === undefined) {
    throw new Error(
      'usage: bun packages/vx/scripts/build-npm.ts <version> [--out=dir] [--only=target]',
    )
  }
  // Accept a leading `v` (a git tag like v1.2.3) and strip it.
  version = version.replace(/^v/, '')
  return { version, out, ...(only !== undefined ? { only } : {}) }
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await Bun.write(path, JSON.stringify(value, null, 2) + '\n')
}

/** All four `@vzn/vx-<target>` optionalDependencies at `version`. The
 *  published manifest always lists all four (the registry resolves the matching
 *  one); a `--only` local build emits just one but still declares all four. */
function allOptional(version: string): Record<string, string> {
  return Object.fromEntries(TARGETS.map((t) => [`@vzn/vx-${t.target}`, version]))
}

/**
 * Emit the per-platform binary packages. Each is `@vzn/vx-<target>`
 * carrying the raw `vx` binary + an os/cpu manifest, copied from
 * `dist/vx-<target>`.
 */
export async function emitPlatformPackages(args: {
  targets: readonly Target[]
  version: string
  outDir: string
  /** Where the compiled binaries are; a test hands in its own. */
  distDir?: string
}): Promise<void> {
  const { targets, version, outDir } = args
  const distDir = args.distDir ?? join(CORE, 'dist')
  for (const t of targets) {
    const pkgName = `@vzn/vx-${t.target}`
    const binSrc = join(distDir, `vx-${t.target}`)
    if (!(await Bun.file(binSrc).exists())) {
      throw new Error(`missing binary ${binSrc} — run \`vx run build\` first`)
    }
    const pkgDir = join(outDir, pkgName)
    await mkdir(pkgDir, { recursive: true })
    const binDst = join(pkgDir, 'vx')
    await cp(binSrc, binDst)
    await chmod(binDst, 0o755)
    // The binary embeds Bun and npm code whose licenses require their
    // notices in every copy (scripts/third-party-notices.ts).
    await cp(join(ROOT, 'LICENSE'), join(pkgDir, 'LICENSE'))
    await cp(join(CORE, NOTICES_FILE), join(pkgDir, NOTICES_FILE))

    await writeJson(join(pkgDir, 'package.json'), {
      name: pkgName,
      version,
      description: `Prebuilt vx binary for ${t.os}-${t.cpu}.`,
      license: 'MIT',
      repository: REPOSITORY,
      os: [t.os],
      cpu: [t.cpu],
      // Yarn Plug'n'Play keeps a package zipped, where no binary can run.
      preferUnplugged: true,
      files: ['vx', 'LICENSE', NOTICES_FILE],
    })
    await Bun.write(
      join(pkgDir, 'README.md'),
      `# ${pkgName}\n\nThe ${t.os}-${t.cpu} prebuilt binary for [\`@vzn/vx\`](${REPO_URL}).\n\nYou don't install this directly — it's an optionalDependency of \`@vzn/vx\`, which npm installs automatically on a matching platform.\n`,
    )
  }
}

/**
 * The published `bin`: npm-launcher.sh and npm-launcher.cjs in one file.
 * The kernel starts it as sh, which reads `':' /*` as the no-op `:` and
 * stops at the script's last `exec`; `node` (how Yarn 2+ runs every bin)
 * skips the hashbang and the script in a block comment, and runs the cjs.
 */
async function launcher(): Promise<string> {
  const sh = await Bun.file(join(CORE, 'npm-launcher.sh')).text()
  const cjs = await Bun.file(join(CORE, 'npm-launcher.cjs')).text()
  if (sh.includes('*/'))
    throw new Error('npm-launcher.sh holds */, which ends the comment it ships in')
  const body = (text: string): string => text.slice(text.indexOf('\n') + 1)
  return `#!/bin/sh\n':' /*\n${body(sh)}*/\n${body(cjs)}`
}

// The compiled binary serves `@vzn/vx` and `@vzn/vx/config` from its own
// copy (registerCoreAlias), so the package needs no root or subpath shims.
const CORE_ENTRIES = ['src'] as const

const PACKAGE_DATA = ['schemas'] as const

/**
 * Emit the primary `@vzn/vx` package — library source, the
 * Node launcher and the manifest — into `<outDir>/vx`. Exported so the tree
 * can be assembled (and pinned) without the four cross-compiled binaries the
 * platform packages need.
 */
export async function emitMainPackage(args: { version: string; outDir: string }): Promise<string> {
  const { version, outDir } = args
  const corePkg = (await Bun.file(join(CORE, 'package.json')).json()) as {
    description: string
    homepage: string
    keywords: string[]
    dependencies?: Record<string, string>
    peerDependencies?: Record<string, string>
    peerDependenciesMeta?: Record<string, unknown>
    exports: Record<string, unknown>
    typesVersions?: Record<string, Record<string, string[]>>
  }
  const exports = shippedExports(corePkg.exports, [...CORE_ENTRIES, ...PACKAGE_DATA])

  const mainDir = join(outDir, 'vx')
  await mkdir(mainDir, { recursive: true })
  for (const entry of CORE_ENTRIES) {
    const src = join(CORE, entry)
    if (!existsSync(src)) {
      throw new Error(`@vzn/vx would ship ${entry}, but ${src} does not exist`)
    }
    await cp(src, join(mainDir, entry), { recursive: true })
  }
  // Data the docs point installs at: the `--format json` schemas and the
  // agent skill (`node_modules/@vzn/vx/schemas/`, `…/skills/vx/SKILL.md`).
  for (const dir of PACKAGE_DATA) await cp(join(CORE, dir), join(mainDir, dir), { recursive: true })
  // At the repo root, where `npx skills add vznjs/vx` finds it.
  await cp(join(ROOT, 'skills'), join(mainDir, 'skills'), { recursive: true })
  await Bun.write(join(mainDir, 'launcher.cjs'), await launcher())
  await chmod(join(mainDir, 'launcher.cjs'), 0o755)
  await cp(join(ROOT, 'README.md'), join(mainDir, 'README.md'))
  await cp(join(ROOT, 'LICENSE'), join(mainDir, 'LICENSE'))

  emitDeclarations({ pkg: 'vx', exports, into: mainDir })

  await writeJson(join(mainDir, 'package.json'), {
    name: '@vzn/vx',
    version,
    description: corePkg.description,
    type: 'module',
    // The library surface — plugin authors `import { defineProject } from '@vzn/vx'`.
    // The workspace package's exports map, less what it does not ship.
    exports: typedExports(exports),
    types: declarationOf('./src/index.ts'),
    // `@vzn/vx/config` under `moduleResolution: node` (node10), which reads no
    // `exports`: unpublished, cal.com's builds failed on it (TS2307).
    typesVersions: Object.fromEntries(
      Object.entries(corePkg.typesVersions ?? {}).map(([range, paths]) => [
        range,
        Object.fromEntries(
          Object.entries(paths).map(([name, at]) => [name, at.map(declarationOf)]),
        ),
      ]),
    ),
    // The CLI: a sh launcher that execs the matching platform binary (no
    // Node start on the common path), Node's when run by `node` (Yarn 2+).
    // No `./`: npm rewrites one on publish, warning each time.
    bin: { vx: 'launcher.cjs' },
    engines: { node: '>=18' },
    optionalDependencies: allOptional(version),
    // Runtime deps the library source needs when imported (the binary embeds
    // its own copy). Mirrors the workspace root so versions never drift.
    dependencies: corePkg.dependencies ?? {},
    files: [
      ...CORE_ENTRIES,
      TYPES,
      ...PACKAGE_DATA,
      'skills',
      'launcher.cjs',
      'README.md',
      'LICENSE',
    ],
    repository: REPOSITORY,
    homepage: corePkg.homepage,
    bugs: `${REPO_URL}/issues`,
    license: 'MIT',
    keywords: corePkg.keywords,
  })

  return mainDir
}

interface WorkspaceManifest {
  name: string
  private?: boolean
  files?: string[]
  dependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  scripts?: Record<string, string>
  [field: string]: unknown
}

/**
 * The entries of an exports map whose every target lies under a shipped
 * file or directory: `@vzn/vx/testing` serves the workspace's own tests
 * through node_modules (a project never reads another by path) and its
 * `tests/` never ships.
 */
function shippedExports(
  exports: Record<string, unknown>,
  files: readonly string[],
): Record<string, unknown> {
  const targets = (v: unknown): string[] =>
    typeof v === 'string'
      ? [v]
      : v !== null && typeof v === 'object'
        ? Object.values(v).flatMap(targets)
        : []
  const shipped = (t: string): boolean => {
    const rel = t.replace(/^\.\//, '')
    // npm ships it whatever `files` says.
    if (rel === 'package.json') return true
    return files.some((f) => rel === f || rel.startsWith(`${f.replace(/\/$/, '')}/`))
  }
  return Object.fromEntries(Object.entries(exports).filter(([, v]) => targets(v).every(shipped)))
}

/** Each bin path without a leading `./`; any other value as it is. */
function binPaths(bin: unknown): unknown {
  const clean = (p: string): string => p.replace(/^\.\//, '')
  if (typeof bin === 'string') return clean(bin)
  if (bin === null || typeof bin !== 'object') return bin
  return Object.fromEntries(
    Object.entries(bin as Record<string, string>).map(([name, p]) => [name, clean(p)]),
  )
}

/** The registry keeps this many characters of a README and drops the rest. */
const NPM_README_MAX = 65_536

/**
 * A README as npm can show it: whole when it fits, else its first sections
 * and a link to each other one on the package's page of the site (npm cut
 * vx-migrate's in the middle of a sentence, 2026-12-22).
 */
function npmReadme(text: string, page: string): string {
  if (text.length <= NPM_README_MAX) return text
  const [head = '', ...sections] = text.split(/^(?=## )/m)
  const link = (section: string): string => {
    const title = section.slice(3, section.indexOf('\n'))
    const slug = title
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]/gu, '')
      .replaceAll(' ', '-')
    return `- [${title}](${page}#${slug})\n`
  }
  const upTo = (n: number): string =>
    [head, ...sections.slice(0, n)].join('').replaceAll('](#', `](${page}#`) +
    `## The rest of this page\n\nnpm shows no longer README. On the site:\n\n${sections.slice(n).map(link).join('')}`
  let n = sections.length - 1
  while (n > 0 && upTo(n).length > NPM_README_MAX) n--
  return upTo(n)
}

/** `deps` with every `@vzn/*` range set to `range`; absent stays absent. */
function atRelease(
  deps: Record<string, string> | undefined,
  range: string,
): Record<string, string> | undefined {
  if (!deps) return undefined
  return Object.fromEntries(
    Object.entries(deps).map(([name, r]) => [name, name.startsWith('@vzn/') ? range : r]),
  )
}

/**
 * Every public workspace package other than `@vzn/vx` — the plugins — as a
 * publishable directory under `<outDir>/plugins/<dir>`. They ship as the
 * TypeScript source Bun runs, beside its type files, at the release's version, with
 * every `@vzn/*` it declares pinned to that release: one release train, so
 * a package never meets a core or sibling it was not tested against. A
 * server or library that never imports core declares no `@vzn/vx` peer and
 * gets none. Discovered, not listed, so a new package cannot be left off
 * the publish.
 */
export async function emitPluginPackages(args: {
  version: string
  outDir: string
}): Promise<Array<{ name: string; dir: string }>> {
  const { version, outDir } = args
  const emitted: Array<{ name: string; dir: string }> = []
  const packagesDir = join(ROOT, 'packages')
  for (const entry of (await readdir(packagesDir, { withFileTypes: true })).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    if (!entry.isDirectory()) continue
    const manifestPath = join(packagesDir, entry.name, 'package.json')
    if (!existsSync(manifestPath)) continue
    const pkg = (await Bun.file(manifestPath).json()) as WorkspaceManifest
    if (pkg.private === true || pkg.name === '@vzn/vx') continue
    const src = join(packagesDir, entry.name)
    const dir = join(outDir, 'plugins', entry.name)
    await mkdir(dir, { recursive: true })
    const files = pkg.files ?? []
    for (const f of files) {
      if (!existsSync(join(src, f))) {
        throw new Error(`${pkg.name} would ship ${f}, but ${join(src, f)} does not exist`)
      }
      // `cp` keeps the mode, so a bin marked executable in the tree stays so.
      await cp(join(src, f), join(dir, f), { recursive: true })
    }
    const readme = join(dir, 'README.md')
    if (existsSync(readme)) {
      const text = await Bun.file(readme).text()
      await Bun.write(readme, npmReadme(text, `${SITE}plugins/${entry.name}/`))
    }
    await cp(join(ROOT, 'LICENSE'), join(dir, 'LICENSE'))
    const exports = shippedExports((pkg.exports ?? {}) as Record<string, unknown>, files)
    emitDeclarations({ pkg: entry.name, exports, into: dir })
    const { devDependencies: _dev, scripts: _scripts, private: _private, ...published } = pkg
    await writeJson(join(dir, 'package.json'), {
      ...published,
      version,
      // No `./`: npm rewrites one on publish, warning each time.
      bin: binPaths(pkg.bin),
      ...(pkg.exports === undefined ? {} : { exports: typedExports(exports) }),
      ...(typeof pkg['types'] === 'string' ? { types: declarationOf(pkg['types']) } : {}),
      dependencies: atRelease(pkg.dependencies, version),
      peerDependencies: atRelease(pkg.peerDependencies, `^${version}`),
      files: [...files, ...(existsSync(join(dir, TYPES)) ? [TYPES] : []), 'LICENSE'],
      repository: { ...REPOSITORY, directory: `packages/${entry.name}` },
      homepage: `${REPO_URL}/tree/main/packages/${entry.name}#readme`,
      bugs: `${REPO_URL}/issues`,
    })
    emitted.push({ name: pkg.name, dir })
  }
  return emitted
}

async function main(): Promise<void> {
  const { version, out, only } = parseArgs(Bun.argv.slice(2))
  const outDir = isAbsolute(out) ? out : join(ROOT, out)
  if (only === 'plugins') {
    await rm(outDir, { recursive: true, force: true })
    const plugins = await emitPluginPackages({ version, outDir })
    process.stdout.write(
      `built plugin packages at ${out} (version ${version}):\n` +
        plugins.map((p) => `  ${p.name}`).join('\n') +
        '\n',
    )
    return
  }
  const targets = only ? TARGETS.filter((t) => t.target === only) : TARGETS
  if (targets.length === 0) throw new Error(`--only=${only}: unknown target`)

  await rm(outDir, { recursive: true, force: true })

  // --- @vzn/vx: platform binaries + the library/launcher package -----------
  await emitPlatformPackages({ targets, version, outDir })

  await emitMainPackage({ version, outDir })

  const names = [...targets.map((t) => `@vzn/vx-${t.target}`), '@vzn/vx']
  process.stdout.write(
    `built npm tree at ${out} (version ${version}):\n` +
      names.map((n) => `  ${n}`).join('\n') +
      `\n\nto publish (needs NPM auth):\n` +
      names.map((n) => `  npm publish ${join(out, dirFor(n))} --access public`).join('\n') +
      '\n',
  )
}

/** The emitted directory basename for a package name (the main pkg drops the scope). */
function dirFor(name: string): string {
  return name === '@vzn/vx' ? 'vx' : name
}

if (import.meta.main) await main()
