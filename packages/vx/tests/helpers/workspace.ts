// The workspace fixture, defined ONCE. Forty test files carried a private
// copy of the same scaffold — mkdtemp, `pnpm-workspace.yaml`, a root
// package.json, the local workspace file, a quiet git repo — and the
// copies had started to disagree in load-bearing ways (one swallowed a
// git failure, two shared a mkdtemp prefix, one skipped the workspace
// file). A test whose deviation IS the test (a git shim on PATH, a
// workspace root inside a git subdirectory, a 6,000-package generator)
// keeps its own; the rest use this.

import { appendFileSync } from 'node:fs'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { localWorkspaceSource } from './local-workspace.js'
import { edgesSource, packagesSource, type EdgeMap } from './plugin.js'
import { SANDBOX_WORKSPACE } from './core-index.js'

export interface WorkspaceOptions {
  /** mkdtemp prefix; name the suite so a leaked directory says who left it. */
  prefix?: string
  /** Where mkdtemp creates it (default `os.tmpdir()`): a test that needs the fixture on a particular file system names it. */
  dir?: string
  /** The root package.json `name`. */
  rootName?: string
  /**
   * `.vx/workspace.mjs` declaring the `packages()` test plugin, which names
   * each `packages/*` member by its package.json as a lockfile plugin
   * would (core names a project by its path). Default true; false declares
   * only the sandbox plugin: the file marks the root either way.
   */
  workspaceFile?: boolean
  /**
   * Project edges, by name, from the same plugin: core reads none from a
   * manifest, and a `^task` with no edge source is refused. `{}` is an
   * edge source where every project is a leaf.
   */
  edges?: EdgeMap
  /**
   * Git: `'init'` (default) inits a quiet repo with a test identity — vx
   * asks git for the input file set, nothing more; `'commit'` also stages
   * and commits everything written so far (a test that needs tracked-clean
   * files, i.e. blob-OID keys); `false` writes no repo.
   */
  git?: 'init' | 'commit' | false
}

/**
 * Runs git in `cwd` and returns its stdout; a failure throws with both
 * streams (`git commit` with nothing staged says why on stdout only).
 * Signing is off and a test identity rides on every call, so a repo
 * inited by hand commits on a runner with no global identity.
 */
export function git(cwd: string, ...args: string[]): string {
  const p = Bun.spawnSync({
    cmd: [
      'git',
      '-c',
      'commit.gpgsign=false',
      '-c',
      'tag.gpgSign=false',
      '-c',
      'user.email=test@vx.local',
      '-c',
      'user.name=vx test',
      ...args,
    ],
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const out = p.stdout.toString()
  if (p.exitCode !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${p.stderr.toString()}${out}`)
  }
  return out
}

/** `git` bound to `cwd`. */
export function gitIn(cwd: string): (...args: string[]) => string {
  return (...args) => git(cwd, ...args)
}

/**
 * `git init -q <args>` with the test identity in the repo's config, so a
 * commit by any process (a hook, a raw spawn, a task) needs no flags.
 */
export function gitInit(cwd: string, ...args: string[]): void {
  git(cwd, 'init', '-q', ...args)
  appendFileSync(path.join(cwd, '.git', 'config'), USER_SECTION)
}

const USER_SECTION = '[user]\n\temail = test@vx.local\n\tname = vx test\n'

/** Init, stage everything, commit: every file written so far is tracked-clean. */
export function gitInitCommit(cwd: string, message = 'init'): void {
  gitInit(cwd)
  git(cwd, 'add', '-A')
  git(cwd, 'commit', '-q', '-m', message)
}

/** A pnpm-style workspace root with `packages/*`; returns the root. */
export async function makeWorkspace(opts: WorkspaceOptions = {}): Promise<string> {
  const root = await mkdtemp(path.join(opts.dir ?? os.tmpdir(), opts.prefix ?? 'vx-ws-'))
  await writeFile(path.join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n')
  await writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({ name: opts.rootName ?? 'fixture-root', private: true }, null, 2),
  )
  if (opts.edges !== undefined) {
    await Bun.write(
      path.join(root, '.vx/workspace.mjs'),
      localWorkspaceSource([edgesSource(opts.edges)]),
    )
  } else if (opts.workspaceFile !== false)
    await Bun.write(path.join(root, '.vx/workspace.mjs'), localWorkspaceSource([packagesSource()]))
  else await Bun.write(path.join(root, '.vx/workspace.mjs'), SANDBOX_WORKSPACE)
  await mkdir(path.join(root, 'packages'), { recursive: true })
  const git = opts.git ?? 'init'
  if (git === 'init') gitInit(root)
  else if (git === 'commit') gitInitCommit(root)
  return root
}

export interface ProjectSpec {
  /** `vx.config.mjs` source; omitted → a package with no config file. */
  config?: string
  /** package.json dependency fields; core reads no edge from them (`edges` does). */
  deps?: Record<string, string>
  devDeps?: Record<string, string>
  /** Files relative to the project directory, written after the config. */
  files?: Record<string, string>
}

/**
 * `packages/<name>` with a package.json and, given one, a config; returns
 * the directory. A scoped name (`@scope/pkg`) lands in `packages/scope-pkg`.
 */
export async function addProject(
  root: string,
  name: string,
  spec: string | ProjectSpec = {},
): Promise<string> {
  const s: ProjectSpec = typeof spec === 'string' ? { config: spec } : spec
  const dir = path.join(root, 'packages', name.replace('@', '').replace('/', '-'))
  await mkdir(dir, { recursive: true })
  const pkg: Record<string, unknown> = { name, version: '0.0.0' }
  if (s.deps && Object.keys(s.deps).length > 0) pkg['dependencies'] = s.deps
  if (s.devDeps && Object.keys(s.devDeps).length > 0) pkg['devDependencies'] = s.devDeps
  await writeFile(path.join(dir, 'package.json'), JSON.stringify(pkg, null, 2))
  if (s.config !== undefined) await writeFile(path.join(dir, 'vx.config.mjs'), s.config)
  for (const [rel, content] of Object.entries(s.files ?? {})) {
    const full = path.join(dir, rel)
    await mkdir(path.dirname(full), { recursive: true })
    await writeFile(full, content)
  }
  return dir
}
