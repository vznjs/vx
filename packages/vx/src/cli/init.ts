// `vx init [--dry [--format json]] [--force] [--mjs] [--native|--keep]` — a
// workspace from nowhere. It installs vx globally and, where a package.json is,
// as its devDependency. A Turbo or Nx repo is `@vzn/vx-migrate`'s, which maps
// it and installs what it writes (`migrate`); any other gets the workspace file
// and an empty root project, then the lock (`starter`). `vx init --plugin
// <hook>` writes a runnable plugin for one hook and its test instead
// (plugin-templates.ts, the examples the gate runs).

import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { mkdir, unlink } from 'node:fs/promises'
import path from 'node:path'
import { gitTop, workspaceFileWritten } from '../handoff.js'
import { flagHint, formatValue, refuse, seeHelp } from './help.js'
import { lockAfterMigration } from './lock.js'
import { migrateHint } from './select.js'
import { loadCliWorkspace } from './workspace-config.js'
import { resolveSetting } from '../settings.js'
import { PLUGIN_TEMPLATES } from './plugin-templates.js'
import {
  globalManager,
  isCompiledBinary,
  projectManager,
  npmOwnedBinary,
  startedVersion,
  targetVersion,
  settleArgv,
  upgradeArgv,
  withoutNodeModules,
  type ManagedInstall,
} from './upgrade.js'
import { VERSION } from '../version.js'
import {
  DOT_VX_GITATTRIBUTES,
  DOT_VX_GITIGNORE,
  jsonErrorAt,
  refuseSymlink,
  UserError,
  writeNoFollow,
} from '../util/index.js'
import * as ui from '../ui/index.js'
import { sayNotice } from '../ui/index.js'
import {
  DEPENDENCIES_LOCK_NAME,
  findWorkspaceRoot,
  ignoredNotes,
  LOCKFILE_NAME,
  PROJECT_CONFIG_FILENAMES,
  readLockfile,
  REVIEW_FILE,
  renderWorkspace,
  starterProject,
  WORKSPACE_CONFIG_FILENAMES,
} from '../workspace/index.js'

interface InitArgs {
  dry: boolean
  force: boolean
  /** `vx.config.mjs` instead of `.ts` — see `ApplyMigrationArgs.format`. */
  mjs: boolean
  /** `--plugin <hook>`: scaffold that hook's plugin instead of the workspace. */
  plugin?: string
  /** `--native` / `--keep` in a Turbo or Nx repo; unset, vx-migrate asks a terminal. */
  mode?: 'native' | 'keep'
  /** `--format json` (with `--dry`): the plan as one JSON document. */
  json?: boolean
  error?: string
}

export function parseInitArgs(args: readonly string[]): InitArgs {
  const out: InitArgs = { dry: false, force: false, mjs: false }
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (a === '--plugin' || a.startsWith('--plugin=')) {
      const seam = a === '--plugin' ? args[++i] : a.slice('--plugin='.length)
      const seams = Object.keys(PLUGIN_TEMPLATES).join(', ')
      if (seam === undefined || !Object.hasOwn(PLUGIN_TEMPLATES, seam)) {
        return {
          ...out,
          error:
            seam === undefined || seam === ''
              ? `--plugin requires a value: one of ${seams}${seeHelp('init')}`
              : `--plugin must be one of ${seams} (got ${seam})${seeHelp('init')}`,
        }
      }
      if (out.plugin !== undefined && out.plugin !== seam) {
        return {
          ...out,
          error: `--plugin takes one hook; run vx init --plugin once per hook${seeHelp('init')}`,
        }
      }
      out.plugin = seam
    } else if (a === '--format' || a.startsWith('--format=')) {
      const fv = formatValue(a === '--format' ? args[++i] : a.slice('--format='.length), 'init')
      if (typeof fv === 'object') return { ...out, error: fv.error }
      out.json = fv === 'json'
    } else if (a === '--dry') out.dry = true
    else if (a === '--force') out.force = true
    else if (a === '--mjs') out.mjs = true
    else if (a === '--native' || a === '--keep') {
      const mode = a === '--native' ? 'native' : 'keep'
      if (out.mode !== undefined && out.mode !== mode) {
        return {
          ...out,
          error: `--native and --keep are two answers to one question; pass one${seeHelp('init')}`,
        }
      }
      out.mode = mode
    } else if (a.startsWith('-'))
      return { ...out, error: `unknown flag: ${a}${flagHint('init', a)}${seeHelp('init')}` }
    else return { ...out, error: `unexpected argument: ${a}${seeHelp('init')}` }
  }
  if (out.plugin !== undefined && out.mode !== undefined) {
    return { ...out, error: `--${out.mode} does not combine with --plugin${seeHelp('init')}` }
  }
  if (out.plugin !== undefined && out.mjs) {
    return {
      ...out,
      error: `--mjs does not combine with --plugin: the plugin templates are TypeScript${seeHelp('init')}`,
    }
  }
  return out
}

export async function initCmd(args: readonly string[]): Promise<number> {
  const parsed = parseInitArgs(args)
  if (parsed.error) return refuse('init', args, parsed.error, 'VX_E_USAGE')
  // In the verb, not the parser: completion asks the parser one flag at a time.
  if (parsed.json === true && (!parsed.dry || parsed.plugin !== undefined)) {
    return refuse(
      'init',
      args,
      `--format json prints the workspace plan, so it needs --dry and no --plugin${seeHelp('init')}`,
      'VX_E_USAGE',
    )
  }
  const cwd = process.cwd()
  const marked = await findWorkspaceRoot(cwd).catch((err: unknown) => {
    // A tracked workspace file a sparse checkout left out: a new one would
    // replace the real one.
    if (err instanceof UserError && err.parts?.fix?.startsWith('git sparse-checkout ')) throw err
    return undefined
  })
  if (parsed.plugin !== undefined) return scaffoldPlugin(parsed.plugin, marked ?? cwd, parsed)
  // The directories from here up to the workspace root, else the git
  // top-level, else `/`: where a package manager's root or an installed
  // vx-migrate may be.
  const top = marked ?? (await gitTop(cwd))
  const dirs: string[] = []
  for (let d = cwd; ; d = path.dirname(d)) {
    dirs.push(d)
    if (d === top || path.dirname(d) === d) break
  }
  const pkgRoot = packageRoot(dirs, top !== null)
  // Outside git `dirs` reach `/`: a stray turbo.json or nx.json above the
  // project took init over, as a stray package.json did.
  const own = top !== null ? dirs : dirs.slice(0, dirs.indexOf(pkgRoot ?? cwd) + 1)
  if (own.some(adoptsFrom)) {
    return migrate(dirs, parsed)
  }
  // Asked of git itself: a kept workspace file is `top` too, and the
  // `git init` hint went missing where the next run would refuse.
  const noGit = marked === undefined ? top === null : (await gitTop(cwd)) === null
  return starter(marked ?? pkgRoot ?? cwd, pkgRoot, noGit, parsed)
}

/**
 * Inside git, the topmost directory that declares a workspace, else the topmost
 * package.json: a monorepo's root, wherever below it init ran. The topmost
 * alone took a small package.json of git hooks over the workspace the user
 * stood in, whose packages then had no edges. Outside git `dirs` reach `/`, and
 * the topmost took a stray package.json in the home directory; there it is the
 * nearest one, or the outermost above it that declares a workspace.
 */
function packageRoot(dirs: readonly string[], inGit: boolean): string | null {
  const has = (d: string, f: string): boolean => existsSync(path.join(d, f))
  const declares = (d: string): boolean =>
    has(d, 'package.json') && (has(d, 'pnpm-workspace.yaml') || declaresWorkspaces(d))
  if (inGit) return dirs.findLast(declares) ?? dirs.findLast((d) => has(d, 'package.json')) ?? null
  const at = dirs.findIndex((d) => has(d, 'package.json'))
  if (at === -1) return null
  const outer = dirs.slice(at + 1).findLast(declares)
  return outer ?? dirs[at]!
}

function declaresWorkspaces(dir: string): boolean {
  try {
    const pj = JSON.parse(
      readFileSync(path.join(dir, 'package.json'), 'utf8').replace(/^\uFEFF/, ''),
    ) as {
      workspaces?: unknown
    }
    return pj.workspaces !== undefined
  } catch {
    return false
  }
}

/**
 * What makes a repo vx-migrate's to map, as vx-migrate detects it: a Turbo
 * or Nx config, an exported Nx graph, or Lerna running through Nx.
 */
const TOOL_CONFIGS = [
  'turbo.json',
  'turbo.jsonc',
  'nx.json',
  path.join('.nx', 'workspace-data', 'project-graph.json'),
]

function adoptsFrom(dir: string): boolean {
  return TOOL_CONFIGS.some((f) => existsSync(path.join(dir, f))) || lernaOnNx(dir)
}

const LERNA_RUN = /(?:^|[\s;&|(])lerna\s+run\s/

/**
 * vx-migrate's `lernaOnNx`, read the same way: a root script runs `lerna
 * run`, and Lerna runs it through Nx (`useNx`, else Lerna 6+).
 */
function lernaOnNx(root: string): boolean {
  const json = (file: string): Record<string, unknown> | undefined => {
    try {
      return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) as Record<
        string,
        unknown
      >
    } catch {
      return undefined
    }
  }
  const config = json(path.join(root, 'lerna.json'))
  if (config === undefined) return false
  const installed = json(path.join(root, 'node_modules', 'lerna', 'package.json'))?.['version']
  const manifest = json(path.join(root, 'package.json'))
  const declared = ['devDependencies', 'dependencies']
    .map((k) => (manifest?.[k] as Record<string, unknown> | undefined)?.['lerna'])
    .find((v): v is string => typeof v === 'string')
  const version = typeof installed === 'string' ? installed : declared
  if (version === undefined) return false
  const scripts = manifest?.['scripts']
  const runs =
    scripts !== null &&
    typeof scripts === 'object' &&
    Object.values(scripts).some((v) => typeof v === 'string' && LERNA_RUN.test(v))
  if (!runs) return false
  if (typeof config['useNx'] === 'boolean') return config['useNx']
  const major = /\d+/.exec(version)?.[0]
  return major === undefined || Number(major) >= 6
}

/**
 * The installs `vx init` runs: vx at `version` globally, with the manager that
 * started init, so a bare `vx` is on PATH, unless the global vx already answers
 * `version`; and, where `pkgRoot` has a package.json, as its devDependency with
 * the repo's own manager.
 */
export function initInstalls(
  version: string,
  userAgent: string | undefined,
  pkgRoot: string | null,
  globalAt: string | undefined,
  execPath = process.execPath,
  plugins: readonly string[] = [],
  onPath?: (bin: string) => boolean,
): { argv: string[]; cwd: string | null }[] {
  const out: { argv: string[]; cwd: string | null }[] = []
  if (globalAt !== version) {
    // Yarn 2+ has no `yarn global`: the workspace's own manager, as with no runner.
    const ua = /^(npm|pnpm|yarn|bun)\/(\d+)/.exec(userAgent ?? '')
    const asked =
      ua === null || (ua[1] === 'yarn' && Number(ua[2]) >= 2)
        ? undefined
        : (ua[1] as ManagedInstall['manager'])
    const manager = globalManager(pkgRoot ?? process.cwd(), execPath, asked, onPath)
    out.push({ argv: upgradeArgv({ manager, scope: 'global', cwd: '' }, version), cwd: null })
  }
  if (pkgRoot !== null) {
    const install: ManagedInstall = {
      manager: projectManager(pkgRoot, execPath),
      scope: 'project',
      cwd: pkgRoot,
      field: 'devDependencies',
      plugins: [...plugins],
    }
    out.push({ argv: upgradeArgv(install, version), cwd: pkgRoot })
    const settle = settleArgv(install, version)
    if (settle !== undefined) out.push({ argv: settle, cwd: pkgRoot })
  }
  return out
}

/** The global `vx` on PATH: not a runner's cache, not a project's bin. */
function globalVx(): string | undefined {
  for (const dir of (process.env['PATH'] ?? '').split(path.delimiter)) {
    const p = dir.split(path.sep).join('/')
    if (p.includes('/_npx/') || /\/(bunx|dlx)-/.test(p) || p.includes('/node_modules/.bin'))
      continue
    const bin = path.join(dir, 'vx')
    if (existsSync(bin)) return bin
  }
  return undefined
}

/** Whether `bin` is this vx, downloaded as a program: `vx upgrade` moves it, and no manager owns it. */
export function standAlone(
  bin: string | undefined,
  execPath = process.execPath,
  compiled = isCompiledBinary(),
): boolean {
  if (bin === undefined || !compiled || npmOwnedBinary(execPath) !== null) return false
  try {
    return realpathSync(bin) === realpathSync(execPath)
  } catch {
    // quiet: a link to nothing is no global vx
    return false
  }
}

/**
 * The package a manager's output says the registry answered 404 for, as
 * `name@version`: a release's platform tarball stays unserved for minutes after
 * publish (v0.0.646). bun: `GET <url> - 404`; npm: `404 Not Found - GET <url>`;
 * pnpm: `GET <url>: Not Found - 404`.
 */
export function notServed(output: string): string | undefined {
  for (const line of output.split('\n')) {
    if (!line.includes('404')) continue
    const m = /https?:\/\/\S+?\/((?:@[^/\s]+\/)?[^/\s]+)\/-\/[^/\s]+?-(\d[^/\s]*?)\.tgz/.exec(line)
    if (m !== null) return `${decodeURIComponent(m[1]!)}@${m[2]}`
  }
  return undefined
}

/**
 * The release init installs: the registry's latest, never one older than the
 * running vx. A vx ahead of `latest` (a tarball, a dist-tag not yet moved)
 * pinned the older one, whose run could not read the lock init had just
 * written ("no lock: run `vx lock`").
 */
export function initVersion(latest: string, running = VERSION): string {
  return Bun.semver.order(latest, running) < 0 ? running : latest
}

/**
 * Run `initInstalls`, in order. A source checkout (0.0.0, which npm never
 * had) installs nothing: the release would replace the code under test.
 */
async function install(
  pkgRoot: string | null,
  dry: boolean,
  plugins: readonly string[] = [],
  hasProject = pkgRoot !== null,
): Promise<{ ran: string[]; noGlobal?: string }> {
  if (VERSION === '0.0.0') return { ran: [] }
  const globalBin = globalVx()
  const kept = standAlone(globalBin)
  if (kept && pkgRoot === null) return { ran: [] }
  const version = initVersion(await targetVersion(undefined, 'vx init'))
  const steps = initInstalls(
    version,
    process.env['npm_config_user_agent'],
    pkgRoot,
    kept ? version : globalBin && startedVersion(globalBin)?.split(' ')[1],
    process.execPath,
    plugins,
  )
  if (dry) return { ran: steps.map((s) => s.argv.join(' ')) }
  const ran: string[] = []
  let noGlobal: string | undefined
  for (const s of steps) {
    const bin = Bun.which(s.argv[0]!, { PATH: process.env['PATH'] ?? '' })
    if (bin === null) {
      if (s.cwd === null && hasProject) {
        noGlobal = `no global vx: ${s.argv[0]} is not on PATH`
        continue
      }
      throw new UserError(
        `vx init: ${s.argv[0]} is not on PATH; run it yourself: ${s.argv.join(' ')}`,
      )
    }
    ui.print(
      'out',
      ui.text([ui.cmd(s.argv.join(' ')), ui.dim(s.cwd === null ? '' : ` in ${s.cwd}`)]),
    )
    const proc = Bun.spawn({
      cmd: [bin, ...s.argv.slice(1)],
      cwd: s.cwd ?? process.cwd(),
      stdio: ['inherit', 'inherit', 'pipe'],
    })
    // Shown as it comes, and kept: a registry 404 is the cause to name.
    let said = ''
    const decoder = new TextDecoder()
    for await (const chunk of proc.stderr) {
      const text = decoder.decode(chunk, { stream: true })
      ui.data('err', text)
      said += text
    }
    const code = await proc.exited
    // A global folder that is not this user's (a system Node, no `pnpm setup`)
    // stops nothing where the project gets a vx of its own.
    if (code !== 0 && s.cwd === null && hasProject) {
      noGlobal = `no global vx: ${s.argv.join(' ')} failed (exit ${code})`
      continue
    }
    if (code !== 0) {
      const missing = notServed(said)
      throw new UserError(
        missing === undefined
          ? `vx init: ${s.argv.join(' ')} failed (exit ${code}); its output is above — fix what it names, then run vx init again`
          : `vx init: the npm registry does not serve ${missing} yet (404), as a release can take minutes to reach it; run the same vx init command again`,
      )
    }
    ran.push(s.argv.join(' '))
  }
  return { ran, ...(noGlobal === undefined ? {} : { noGlobal }) }
}

/** What starts a project's own bin, with its own manager. */
function binRunner(pkgRoot: string): string {
  const manager = projectManager(pkgRoot, process.execPath)
  return { npm: 'npx @vzn/vx', pnpm: 'pnpm exec vx', yarn: 'yarn vx', bun: 'bunx @vzn/vx' }[manager]
}

/** Before anything is installed or written: what init writes imports a plugin. */
function refusePlugAndPlay(root: string): void {
  if (projectManager(root, process.execPath) !== 'yarn' || !withoutNodeModules(root)) return
  throw new UserError(
    "vx init: vx plugins load from node_modules, and Yarn's Plug'n'Play makes none — set nodeLinker: node-modules in .yarnrc.yml, run yarn install, then vx init again",
  )
}

const PLUGINS_MANIFEST = `${JSON.stringify({ name: 'workspace-plugins', private: true }, null, 2)}\n`

/** Whether the nearest package.json above `dir` has a name, as `definePlugin` needs. */
function ownerNamed(dir: string): boolean {
  for (let d = dir; ; d = path.dirname(d)) {
    let text: string
    try {
      text = readFileSync(path.join(d, 'package.json'), 'utf8').replace(/^﻿/, '')
    } catch {
      if (path.dirname(d) === d) return false
      continue
    }
    try {
      const name = (JSON.parse(text) as { name?: unknown } | null)?.name
      return typeof name === 'string' && name !== ''
    } catch {
      return false
    }
  }
}

/**
 * What stands where a directory was wanted. A dangling or looping `.vx` link
 * was called "a file", and `ls` showed none.
 */
function notDirectory(root: string, rel: string): string {
  // The first folder on the way that is not one: `.vx/plugins/x.ts` under a
  // `.vx` file is blocked at `.vx`, not at `.vx/plugins`.
  const parts = path.dirname(rel).split(path.sep)
  for (let i = 1; i <= parts.length; i++) {
    const at = parts.slice(0, i).join(path.sep)
    const dir = path.join(root, at)
    let link: boolean
    try {
      link = lstatSync(dir).isSymbolicLink()
    } catch {
      break
    }
    if (!link) {
      if (statSync(dir).isDirectory()) continue
      return `${at} is a file`
    }
    try {
      if (statSync(dir).isDirectory()) continue
      return `${at} is a link to a file`
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'ELOOP'
        ? `${at} is a link that loops back through links`
        : `${at} is a link to nothing`
    }
  }
  return `${path.dirname(rel)} is a file`
}

/**
 * Whether anything stands at `file`, a dangling symlink included: writing
 * through one created its target outside the workspace.
 */
function occupied(file: string): boolean {
  try {
    lstatSync(file)
    return true
  } catch {
    // quiet: nothing there (a parent that is a file is refused at the write)
    return false
  }
}

/** Write `plugins/<seam>.ts` and its test under `root`: the workspace root, else the cwd. */
async function scaffoldPlugin(seam: string, root: string, args: InitArgs): Promise<number> {
  const template = PLUGIN_TEMPLATES[seam]!
  // `definePlugin` names the plugin by the nearest package.json, and a
  // monorepo root often has no name: the plugin refused to load.
  const manifest: [string, string][] = ownerNamed(path.join(root, 'plugins'))
    ? []
    : [[path.join('plugins', 'package.json'), PLUGINS_MANIFEST]]
  const files = [
    ...manifest,
    [path.join('plugins', `${seam}.ts`), template.plugin],
    [path.join('plugins', `${seam}.test.ts`), template.test],
  ] as const
  // Named from the cwd: run below the root, a root-relative path pointed nowhere.
  const shown = (rel: string): string => path.relative(process.cwd(), path.join(root, rel))
  if (!args.force) {
    for (const [rel] of files) {
      if (occupied(path.join(root, rel))) {
        sayNotice('error', 'vx init', `${shown(rel)} exists. --force overwrites it`)
        return 1
      }
    }
  }
  if (!args.dry) {
    for (const [rel] of files) refuseSymlink(path.join(root, rel), root)
    await mkdir(path.join(root, 'plugins'), { recursive: true }).catch(
      (err: NodeJS.ErrnoException) => {
        if (err.code !== 'EEXIST' && err.code !== 'ENOTDIR') throw err
        throw new UserError(
          `vx init: cannot write ${files[0][0]}: ${notDirectory(root, files[0][0])}, not a directory; move it and re-run`,
        )
      },
    )
    for (const [rel, text] of files) await writeNoFollow(path.join(root, rel), text, root)
  }
  const factory = /^export function (\w+)/m.exec(template.plugin)![1]!
  const workspaceFile =
    WORKSPACE_CONFIG_FILENAMES.find((n) => existsSync(path.join(root, n))) ?? '.vx/workspace.ts'
  const names = files.flatMap(([rel], i) => [...(i > 0 ? [' and '] : []), ui.strong(shown(rel))])
  ui.print('out', ui.line(ui.tone('ok', args.dry ? 'would write' : 'wrote', true), ' ', ...names))
  ui.print(
    'out',
    ui.line(
      'Declare it in ',
      ui.path(shown(workspaceFile)),
      ': ',
      ui.cmd(`import { ${factory} } from '../plugins/${seam}.ts'`),
      ', then ',
      ui.cmd(`plugins: [${factory}(…)]`),
      // `project` runs under `vx lock` only: until it does, a run sees none of its tasks.
      ...(seam === 'project'
        ? [', then run ', ui.cmd('vx lock'), ': a run reads the tasks it adds from the lock']
        : []),
    ),
  )
  ui.print(
    'out',
    ui.line(
      'Test it: ',
      ui.cmd(`bun test ${shown(path.join('plugins', `${seam}.test.ts`))}`),
      ' (needs @vzn/vx installed)',
    ),
  )
  return 0
}

/**
 * The `@vzn/vx-lockfile` plugin the lockfile at `pkgRoot` calls for: without
 * it a JS workspace has no project edges, and the first `^build` a user
 * writes is refused at `vx lock`.
 */
function lockfilePlugin(pkgRoot: string | null): 'pnpm' | 'bun' | 'yarn' | 'npm' | null {
  if (pkgRoot === null) return null
  const has = (f: string): boolean => existsSync(path.join(pkgRoot, f))
  if (has('pnpm-lock.yaml')) return 'pnpm'
  if (has('bun.lock') || has('bun.lockb')) return 'bun'
  if (has('yarn.lock')) return 'yarn'
  if (has('package-lock.json') || has('npm-shrinkwrap.json')) return 'npm'
  // Not installed yet: the install init runs writes the lockfile of the
  // manager it picks, workspace or single package, so the plugin is that
  // manager's.
  return projectManager(pkgRoot, process.execPath)
}

/**
 * Refuse a package.json that does not parse, by file and position: read as
 * none, init wrote the starter and locked over the file every manager
 * refuses. JSONC, as bun takes comments and a trailing comma.
 */
function refuseUnparsed(file: string): void {
  let text: string
  try {
    text = readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
  } catch {
    // quiet: none here, or unreadable, which the install names
    return
  }
  try {
    Bun.JSONC.parse(text)
  } catch (err) {
    const at = jsonErrorAt(text, true)
    throw new UserError(
      `vx init: ${path.relative(process.cwd(), file)}${at === undefined ? '' : `:${at}`}: not JSON (${(err as Error).message}); fix it, then run vx init again`,
    )
  }
}

/**
 * Whether `pkgRoot` has package.json scripts to map: its own, or a workspace's
 * members (`workspaces`, `pnpm-workspace.yaml`). Core maps none, so `next`
 * names the tool that does.
 */
function hasScripts(pkgRoot: string | null): boolean {
  if (pkgRoot === null) return false
  if (existsSync(path.join(pkgRoot, 'pnpm-workspace.yaml'))) return true
  try {
    // A byte-order mark is stripped, as npm strips it.
    const pj = JSON.parse(
      readFileSync(path.join(pkgRoot, 'package.json'), 'utf8').replace(/^﻿/, ''),
    ) as {
      scripts?: unknown
      workspaces?: unknown
    }
    return (
      pj.workspaces !== undefined ||
      (typeof pj.scripts === 'object' && pj.scripts !== null && Object.keys(pj.scripts).length > 0)
    )
  } catch {
    return false
  }
}

/** Whether the lock after init writes review copies: a kept workspace file's setting, else the variable's or the default. */
async function reviewFiles(root: string, kept: readonly string[]): Promise<boolean> {
  let workspaceConfig: unknown
  if (kept.some((f) => (WORKSPACE_CONFIG_FILENAMES as readonly string[]).includes(f))) {
    try {
      ;({ workspaceConfig } = await loadCliWorkspace(root, () => {}))
    } catch {
      // A file that does not load is the lock's refusal, not the plan's.
    }
  }
  return resolveSetting('lock.reviewFiles', workspaceConfig).value !== false
}

/**
 * No Turbo or Nx config: the installs, then `.vx/workspace.ts` declaring
 * no plugin and a root `vx.config.ts` with no task, then the lock.
 * `@vzn/vx` resolves to the running vx (core-alias.ts), so the two load
 * whatever got installed. A file already here is kept; `--force` replaces it.
 */
async function starter(
  root: string,
  pkgRoot: string | null,
  noGit: boolean,
  args: InitArgs,
): Promise<number> {
  if (args.mode !== undefined) {
    throw new UserError(
      `vx init: --${args.mode} is passed to @vzn/vx-migrate, and this repo has nothing for it to migrate`,
      'VX_E_USAGE',
    )
  }
  if (pkgRoot !== null) refuseUnparsed(path.join(pkgRoot, 'package.json'))
  // A source checkout installs nothing, so it declares the plugin only where one is.
  const found = lockfilePlugin(pkgRoot)
  const plugin =
    found !== null &&
    (VERSION !== '0.0.0' ||
      existsSync(path.join(pkgRoot!, 'node_modules', '@vzn', 'vx-lockfile', 'package.json')))
      ? found
      : null
  if (plugin === 'yarn') refusePlugAndPlay(pkgRoot!)
  const plugins = plugin === null ? [] : ['@vzn/vx-lockfile']
  const installs = args.json === true || args.dry ? (await install(pkgRoot, true, plugins)).ran : []
  const ext = args.mjs ? 'mjs' : 'ts'
  const config = `vx.config.${ext}`
  const files: { path: string; contents: string }[] = []
  const kept: string[] = []
  const replaced: string[] = []
  // Shown under `replaced` beside the deleted ones: under `files` alone an
  // overwrite read as a first write. The JSON's `replaced` stays the deleted.
  const overwritten: string[] = []
  for (const [names, name, contents] of [
    [
      WORKSPACE_CONFIG_FILENAMES,
      `.vx/workspace.${ext}`,
      renderWorkspace(ext, plugin === null ? [] : [{ pkg: '@vzn/vx-lockfile', factory: plugin }]),
    ],
    [PROJECT_CONFIG_FILENAMES, config, starterProject(ext)],
  ] as const) {
    const existing = names.filter((n) => existsSync(path.join(root, n)))
    // Kept, a directory read as the workspace's marker, and every verb after
    // then found none and sent the user back here.
    const dir = existing.find((n) => statSync(path.join(root, n)).isDirectory())
    if (dir !== undefined) {
      throw new UserError(
        `vx init: ${dir} is a directory, where the ${name === config ? 'project config' : 'workspace file'} goes; move it and re-run`,
      )
    }
    if (existing.length > 0 && !args.force) kept.push(existing[0]!)
    else {
      files.push({ path: name, contents })
      // Every other name goes too: a second config beside the one written.
      replaced.push(...existing.filter((n) => n !== name))
      if (existing.includes(name)) overwritten.push(name)
    }
  }
  // vx's own housekeeping, as a run's first cache open and `vx lock` write them.
  for (const [name, contents] of [
    ['.vx/.gitignore', DOT_VX_GITIGNORE],
    ['.vx/.gitattributes', DOT_VX_GITATTRIBUTES],
  ] as const) {
    if (!existsSync(path.join(root, name))) files.push({ path: name, contents })
  }
  const declare = `declare a task in ${kept.find((f) => f.startsWith('vx.config.')) ?? config}, then vx lock && vx run <task>`
  // Run in the cwd, a git init below the root it chose hides the workspace from every verb.
  const gitInit =
    root === process.cwd() ? 'git init' : `git init ${path.relative(process.cwd(), root)}`
  const next = `${noGit ? `${gitInit}, ` : ''}${hasScripts(pkgRoot) ? `${migrateHint(args.mjs === true, pkgRoot ?? root)} to make package.json scripts tasks, or ${declare}` : declare}`
  const notes = [
    ...unreadRunnerNotes(root),
    ...keptWithoutPluginNotes(root, kept, plugin, pkgRoot),
    ...ignoredNotes(
      root,
      files.map((f) => f.path),
      args.dry || args.json === true,
    ),
  ]
  if (args.json === true) {
    ui.data(
      'out',
      `${JSON.stringify({ dry: true, source: 'starter', files, kept, replaced, todos: [], notes, next, installs })}\n`,
    )
    return 0
  }
  const rows: ui.FieldRow[] = []
  // The files are root-relative: a root above the cwd is named, or they read as written here.
  if (root !== process.cwd()) rows.push(['root', root])
  if (args.dry) rows.push(['dry run', 'nothing written'])
  if (installs.length > 0) rows.push(['install', ...installs])
  if (files.length > 0) rows.push(['files', ...files.map((f) => f.path)])
  if (kept.length > 0) rows.push(['kept', ...kept])
  if (overwritten.length + replaced.length > 0) rows.push(['replaced', ...overwritten, ...replaced])
  if (args.dry) {
    if (notes.length > 0) rows.push(['note', ...notes])
    rows.push([
      'lock',
      LOCKFILE_NAME,
      DEPENDENCIES_LOCK_NAME,
      ...((await reviewFiles(root, kept)) ? [`${REVIEW_FILE} beside each vx.config`] : []),
    ])
    for (const f of files) ui.print('out', ui.excerpt(f.path, f.contents))
    ui.print('out', ui.report(`vx init ${VERSION}`, [...rows, null, ['next', next]]))
    return 0
  }
  for (const f of files) refuseSymlink(path.join(root, f.path), root)
  const { ran, noGlobal } = await install(pkgRoot, false, plugins)
  if (noGlobal !== undefined) notes.push(`${noGlobal}; the project's own runs`)
  if (ran.length > 0) rows.push(['installed', ...ran])
  for (const f of files) {
    await writeNoFollow(path.join(root, f.path), f.contents, root).catch(
      (err: NodeJS.ErrnoException) => {
        // writeNoFollow's mkdir of a parent that is a file says EEXIST.
        if (err.code !== 'ENOTDIR' && err.code !== 'EEXIST') throw err
        throw new UserError(
          `vx init: cannot write ${f.path}: ${notDirectory(root, f.path)}, not a directory; move it and re-run`,
        )
      },
    )
  }
  for (const f of replaced) await unlink(path.join(root, f))
  if (notes.length > 0) rows.push(['note', ...notes])
  // The lock that follows loads the workspace file just written.
  workspaceFileWritten()
  const lock = await lockAfterMigration(root)
  // With no global vx, the lines to type start the project's own.
  const own = (line: string): string =>
    noGlobal === undefined ? line : line.replace(/\bvx (?=lock|run)/g, `${binRunner(pkgRoot!)} `)
  rows.push(['lock', lock.code === 0 ? lock.said.replace(/^locked /, '') : 'not written'], null, [
    'next',
    lock.code === 0
      ? own(await runNext(root, kept, noGit, gitInit, next))
      : own(`fix the above, then vx lock and ${next}`),
  ])
  ui.print('out', ui.report(`vx init ${VERSION}`, rows))
  // A run reads only the lock: init without one is not done, as vx-migrate exits.
  return lock.code === 0 ? 0 : 1
}

/**
 * A kept config that already declares tasks (a re-run): the next step is to
 * run one, not to declare one.
 */
async function runNext(
  root: string,
  kept: readonly string[],
  noGit: boolean,
  gitInit: string,
  next: string,
): Promise<string> {
  if (!kept.some((f) => f.startsWith('vx.config.'))) return next
  const tasks = Object.keys((await readLockfile(root))?.projects['.']?.config?.tasks ?? {})
  if (tasks.length === 0) return next
  const run = `vx run ${root === process.cwd() ? tasks[0] : `//#${tasks[0]}`}`
  return noGit ? `${gitInit}, then ${run}` : run
}

/**
 * A workspace file kept from before the install (no lockfile then) declares
 * no lockfile plugin, which a fresh one would: `^build` has no edges.
 */
function keptWithoutPluginNotes(
  root: string,
  kept: readonly string[],
  plugin: string | null,
  pkgRoot: string | null,
): string[] {
  const file = kept.find((f) => f.startsWith('.vx/workspace.'))
  if (file === undefined || plugin === null || pkgRoot === null) return []
  if (readFileSync(path.join(root, file), 'utf8').includes('@vzn/vx-lockfile')) return []
  const lockfile = LOCKFILES.find((f) => existsSync(path.join(pkgRoot, f)))
  const where =
    lockfile === undefined
      ? `in ${plugin === 'npm' ? 'an' : 'a'} ${plugin} workspace`
      : `beside ${lockfile}`
  // A single package has no project edges; its keys still follow its dependencies.
  return [
    `${file} declares no @vzn/vx-lockfile plugin: ${where}, add ${plugin}() from '@vzn/vx-lockfile' so a dependency change re-runs its tasks and ^build has project edges, or run vx init --force`,
  ]
}

const LOCKFILES = [
  'pnpm-lock.yaml',
  'bun.lock',
  'bun.lockb',
  'yarn.lock',
  'package-lock.json',
  'npm-shrinkwrap.json',
]

/**
 * A task runner whose config no migration reads: its tasks would vanish
 * with no word, the starter's empty project read as all there is.
 */
function unreadRunnerNotes(root: string): string[] {
  return ['.moon/workspace.yml', '.moon/workspace.yaml'].some((f) => existsSync(path.join(root, f)))
    ? [
        "moon's tasks (.moon/ and each moon.yml) are not migrated: vx reads no moon config, so declare each task in a vx.config",
      ]
    : []
}

/**
 * A Turbo or Nx repo is `@vzn/vx-migrate`'s, after the global install, at the
 * latest release: it installs @vzn/vx and every @vzn/vx-* plugin the root lists
 * at its own version, so init always lands on latest with all of them together,
 * as `vx upgrade` moves them (an installed 0.0.637 pinned core back from
 * 0.0.639). It finds the root itself, asks a terminal native or keep in a Turbo
 * or Nx repo, and installs what it writes.
 */
async function migrate(dirs: readonly string[], args: InitArgs): Promise<number> {
  const flags = [
    args.dry && '--dry',
    args.force && '--force',
    args.mjs && '--mjs',
    args.mode !== undefined && `--${args.mode}`,
    args.json === true && '--format=json',
  ].filter((f): f is string => typeof f === 'string')
  const root = dirs.find(adoptsFrom)
  if (root !== undefined) refusePlugAndPlay(root)
  // An exact version: a runner may answer `@latest` from its cache.
  const latest =
    VERSION === '0.0.0' ? 'latest' : initVersion(await targetVersion(undefined, 'vx init'))
  // Before the install: with nothing to run it, init changes nothing.
  const command = migrateCommand(dirs, flags, latest)
  // vx-migrate installs the project's own vx.
  if (!args.dry) {
    const { noGlobal } = await install(null, false, [], true)
    if (noGlobal !== undefined) ui.say('warn', `vx init: ${noGlobal}; the project's own runs`)
  }
  return Bun.spawn(command, { stdio: ['inherit', 'inherit', 'inherit'] }).exited
}

/** The runners that start a package from the registry, asked in this order: a machine with Node has npx. */
const RUNNERS = [
  // --force: a repo whose `devEngines.packageManager` is pnpm or yarn refused npx (EBADDEVENGINES).
  ['npx', '--yes', '--force', '--loglevel=error'],
  // Bun's own install output ("Slow filesystem detected…") reads as a stranger speaking.
  ['bun', 'x', '--silent'],
  ['pnpm', '--silent', 'dlx'],
] as const

export function migrateCommand(
  dirs: readonly string[],
  flags: readonly string[],
  latest: string,
  running = VERSION,
  which = (bin: string): string | null => Bun.which(bin, { PATH: process.env['PATH'] ?? '' }),
): string[] {
  // A source checkout (0.0.0, which npm never had) runs the vx-migrate
  // beside it; a release never runs an installed one.
  if (running === '0.0.0') {
    for (const d of dirs) {
      const installed = path.join(d, 'node_modules', '@vzn', 'vx-migrate', 'src', 'bin.ts')
      if (existsSync(installed)) {
        // A compiled vx runs the script itself, and takes no Bun flag before it.
        const bunFlags = Bun.isStandaloneExecutable ? [] : ['--no-install']
        return [process.execPath, ...bunFlags, installed, ...flags]
      }
    }
  }
  // The machine's own: a compiled vx carries Bun's runtime, not its command line.
  const pkg = `@vzn/vx-migrate@${latest}`
  for (const [name, ...args] of RUNNERS) {
    const bin = which(name)
    if (bin !== null) return [bin, ...args, pkg, ...flags]
  }
  throw new UserError(
    `vx init: none of ${RUNNERS.map(([name]) => name).join(', ')} is on PATH to run ${pkg}; install one of them, then run vx init again`,
  )
}
