// `--affected`: the projects whose files changed since a ref, by `git diff`
// from the merge base of `since` and HEAD to the working tree (commits, index,
// unstaged), so it holds what you touched and nothing the base moved on with.
// Turbo's `[<since>]` semantics.

import { lstat, readFile, readlink, realpath, stat } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import {
  CHECK_ATTR,
  executablePath,
  gitCaseArgs,
  gitEnv,
  gitFailure,
  gitSpawnRefusal,
  ignoreCaseLies,
  isSpawnRefused,
  isInstalledPath,
  isUserError,
  keysSorted,
  lstatOrAbsent,
  originGitEnv,
  outsideRepoEnv,
  parseCheckAttrOutput,
  relPosix,
  sameDir,
  UserError,
} from '../util/index.js'
import { LOCKFILE_NAME, lockEntries, lockKey } from './lockfile.js'
import {
  DEPENDENCIES_LOCK_NAME,
  type DependenciesLock,
  dependantsOf,
  recordedDigests,
  parseDependenciesLock,
} from './dependencies-lock.js'
import { realpathOr, workspaceImport } from './config-imports.js'
import { WORKSPACE_CONFIG_FILENAMES } from './project-loader.js'
import { askOrigin, whileLocked } from './origin-wait.js'
import { bunPatchFiles } from './fingerprint.js'
import { inVxDir, PROJECT_CONFIG_FILENAMES, REVIEW_FILE, type ProjectMeta } from './workspace.js'

/**
 * Every git call goes through these: a git missing from PATH is one refusal
 * naming the install, not an `ENOENT` stack. A git that ran and failed is each
 * caller's to read.
 */
function spawnGitSync(
  args: string[],
  cwd: string,
  stderr: 'pipe' | 'ignore' = 'pipe',
): ReturnType<typeof Bun.spawnSync> {
  try {
    return Bun.spawnSync({
      cmd: [executablePath('git'), ...args],
      // A probe never fetches: in a partial clone, `rev-parse` of a commit
      // it lacks fetched that commit and all its history (50k objects).
      env: { ...gitEnv(), GIT_NO_LAZY_FETCH: '1' },
      cwd,
      stdout: 'pipe',
      stderr,
    })
  } catch (err) {
    if (isSpawnRefused(err)) throw gitSpawnRefusal(cwd, err)
    throw err
  }
}

function spawnGit(
  args: string[],
  cwd: string,
  stdin?: Uint8Array,
  env: Record<string, string> = originGitEnv(),
): Bun.Subprocess<Uint8Array | 'ignore', 'pipe', 'pipe'> {
  try {
    return Bun.spawn({
      cmd: [executablePath('git'), ...args],
      env,
      cwd,
      stdin: stdin ?? 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    })
  } catch (err) {
    if (isSpawnRefused(err)) throw gitSpawnRefusal(cwd, err)
    throw err
  }
}

export interface AffectedArgs {
  workspaceRoot: string
  /** Git ref / commit / branch to compare against. Required. */
  since: string
  /** A promise when the caller is still discovering them: the git calls start first. */
  projects: readonly ProjectMeta[] | Promise<readonly ProjectMeta[]>
  /**
   * Which projects declare an `inputs.workspaceFiles` glob matching one of
   * these paths. Mapping paths to project dirs cannot see such globs, and
   * answering needs resolved configs, so it is a callback asked only when
   * something changed. Every changed path is asked, owned ones included: the
   * glob may name a file inside another project.
   */
  workspaceGlobOwners?: (
    changedPaths: readonly string[],
    nested: readonly string[],
    dirLinks: ReadonlySet<string>,
    /** `AffectedChanges.untracked`. */
    untracked: ReadonlySet<string>,
  ) => Promise<Iterable<string>>
  /**
   * The fingerprint files plugins claim and their answers, resolved lazily: a
   * diff touching no root file never needs the workspace file evaluated.
   */
  fingerprintClaims?: () => Promise<FingerprintClaims>
  /**
   * A run keys from `vx lock`'s record of each claimed file, so a changed
   * one whose record is stale refuses here too; `vx show` keys nothing.
   */
  lockedClaims?: true
  /**
   * Untracked files from a walk shared with the run
   * (`GitEnumeration.untracked`); absent spawns `git ls-files --others` here.
   */
  untracked?: () => Promise<readonly string[] | null>
  /**
   * Tracked symlinks from the run's enumeration; absent spawns `git ls-files
   * -s`. A changed or untracked link is already a changed path.
   */
  links?: () => Promise<readonly string[] | null>
  /**
   * Links git ignores that a task's inputs name outright, asked only when
   * something changed: git lists no such link, but the key reads through it.
   */
  ignoredLinks?: () => Promise<readonly string[]>
  /**
   * Tracked paths git does not look at on disk (assume-unchanged,
   * skip-worktree), from the run's enumeration; absent asks `git ls-files -v`.
   */
  flagged?: () => Promise<readonly string[] | null>
  /**
   * Whether a plugin keys tasks from what it was handed (a `key` hook that
   * claims no file), asked only when the workspace config moved: its edit may
   * have moved every key (`AffectedChanges.workspaceKeyed`).
   */
  keyPlugins?: () => Promise<boolean>
  /**
   * Whether a sandbox plugin runs `exec.sandbox`, asked only when the
   * workspace config moved: declaring one moves every sandboxed task's key
   * (`AffectedChanges.workspaceSandboxed`).
   */
  sandboxPlugin?: () => Promise<boolean>
  /**
   * Which task defaults the workspace config sets that a key folds
   * (`outputs.clean`, `inputs.stability.strategy`), asked only when it
   * moved: its edit may have moved every key that inherits one
   * (`AffectedChanges.workspaceDefaults`).
   */
  workspaceDefaults?: () => Promise<WorkspaceDefaults>
}

/** The task defaults a workspace config sets that a task's key folds when it sets none of its own. */
export interface WorkspaceDefaults {
  clean: boolean
  strategy: boolean
}

export interface FingerprintClaims {
  readonly files: ReadonlySet<string>
  /** Project names a change to a claimed file affects (with the dependency names that moved it, when the claimant says); `undefined` = all. */
  affected(change: {
    file: string
    before: Uint8Array | null
    after: Uint8Array | null
    extras?: ReadonlyMap<string, { before: Uint8Array | null; after: Uint8Array | null }>
    recorded?: {
      extras: Readonly<Record<string, string>>
      of: (project: string) => string | undefined
    }
  }): Promise<
    Iterable<string | { readonly project: string; readonly moved: readonly string[] }> | undefined
  >
  /** The files a claimed file names that its claimant keys too; absent = it reads none. */
  extraFiles?(file: string, bytes: Uint8Array): Promise<readonly string[] | undefined>
  /**
   * An extra file's hash now, as the key takes it (`hashExtra`), from the
   * hashes the run's key reads too; absent = selection checks none.
   */
  hashExtra?(rel: string): Promise<string>
  /**
   * Each project's digest of a claimed file now (`FingerprintClaim.digests`);
   * with `asOf`, under those extra files' hashes (`asRecorded` when the
   * claimant answered so). Absent or undefined = none.
   */
  digests?(
    file: string,
    asOf?: Readonly<Record<string, string>>,
  ): Promise<
    | {
        hash: string
        projects: Readonly<Record<string, string>>
        extras?: Readonly<Record<string, string>>
        asRecorded?: true
      }
    | undefined
  >
}

/** As a run checks it (locked-digests.ts): extras moved = `vx lock` re-records, no drift. */
async function drifted(
  was: NonNullable<ReturnType<typeof recordedDigests>>,
  now: { projects: Readonly<Record<string, string>>; extras?: Readonly<Record<string, string>> },
  names: readonly string[],
  /** The claimant's digests under the recorded extras' hashes, as a run proves the file. */
  asOf: () => Promise<
    { projects: Readonly<Record<string, string>>; asRecorded?: true } | undefined
  >,
): Promise<boolean> {
  const extras = now.extras ?? {}
  let projects = now.projects
  if (!Bun.deepEquals(extras, was.extras)) {
    const as = await asOf()
    if (as?.asRecorded === true) {
      projects = as.projects
      const named = (r: Readonly<Record<string, string>>) => Object.keys(r).sort()
      if (!Bun.deepEquals(named(extras), named(was.extras))) return true
    }
  }
  return names.some((n) => was.has(n) && (projects[n] || undefined) !== was.of(n))
}

/**
 * The base side of a lockfile refusal under `--affected`: no install changes
 * a committed base, so the advice is another base.
 */
export const BASE_SIDE =
  'as of the base ref, which no install changes: name another base, `--affected=<ref>`'

/**
 * `extraFiles` on one side of a claimed file. Which side failed to parse is the
 * fix: a broken lockfile at the base is not the working tree's to regenerate.
 */
async function extraFilesOn(
  claims: FingerprintClaims,
  file: string,
  bytes: Uint8Array,
  side: string,
): Promise<readonly string[] | undefined> {
  try {
    return await claims.extraFiles?.(file, bytes)
  } catch (err) {
    if (!(err instanceof Error)) throw err
    throw new UserError(
      `${err.message} (${side})`,
      err instanceof UserError ? err.code : 'VX_E_REFUSED',
    )
  }
}

/**
 * The projects whose files changed between `<since>` and the working tree.
 * Errors if git is missing or `<since>` is no commit.
 */
export async function affectedProjects(args: AffectedArgs): Promise<Set<string>> {
  return (await affectedChanges(args, false)).projects
}

/**
 * What `--affected` seeds its tasks from: changed projects, each one's changed
 * paths, and the projects a change reaches whole (a lockfile claim, a config
 * import, a nested repository that is the project, a workspace-wide file),
 * where every task is affected.
 */
export interface AffectedChanges {
  projects: Set<string>
  /** Workspace-relative changed paths. */
  changed: readonly string[]
  /** Project → its changed paths, relative to the project's directory. */
  paths: ReadonlyMap<string, readonly string[]>
  whole: ReadonlySet<string>
  /** A whole project → the workspace-wide file that made it so (a workspace config, a claimed root file). */
  wholeBy?: ReadonlyMap<string, string>
  /** `wholeBy`'s file reached every project, not only those a claim named. */
  wide?: boolean
  /**
   * Changed paths that are nested repositories: each stands for every file in
   * it.
   */
  nested?: readonly string[]
  /**
   * The changed paths a glob matches as a directory (a link to one, or a
   * nested repository), workspace-relative: `declaresInput`'s `dirLink`.
   */
  dirLinks?: ReadonlySet<string>
  /** Every link git tracks, and the ignored ones a task's inputs name, workspace-relative. */
  links?: readonly string[]
  /**
   * Project → its changed paths a glob matches as a directory (its `dirLinks`
   * and the nested repositories in it), relative to the project's directory.
   */
  dirLinksIn?: ReadonlyMap<string, ReadonlySet<string>>
  /**
   * Per project, changed paths git tracks neither now nor at the base, and
   * links only their target moved: one under a task's own outputs is no input
   * of it, as the key reads such a link's target string alone.
   */
  untrackedIn?: ReadonlyMap<string, ReadonlySet<string>>
  /** Those changed paths, workspace-relative: `declaresInput`'s `untracked`. */
  untracked?: ReadonlySet<string>
  /**
   * Per project, the tasks whose locked config moved (`.vx/projects.lock` at
   * the base against now) when nothing else in its entry did: a definition
   * change of these tasks alone. A config file is no reason itself (M,
   * 2026-11-25): only the lock it generates is.
   */
  configTasks?: ReadonlyMap<string, ReadonlySet<string>>
  /** Per project in `whole` by its lock entry, the tasks whose locked config moved: its groups seed by it. */
  movedGroups?: ReadonlyMap<string, ReadonlySet<string>>
  /**
   * Per project, the tasks the base's lock held and this one does not: a
   * dependant behind `^name` lost an upstream no node stands for.
   */
  removedTasks?: ReadonlyMap<string, readonly string[]>
  /**
   * Per project in `whole` only through a lockfile claim, the external
   * dependency names that moved it (`''`: what they all share). A task
   * listing `inputs.external` is affected only through a name it selects.
   */
  externalMoved?: ReadonlyMap<string, ReadonlySet<string>>
  /**
   * The workspace config, or a file it imports, that changed while a `key`
   * plugin claims no file: that plugin may key from what the config hands
   * it, so per task the edit reaches every keyed task.
   */
  workspaceKeyed?: string
  /**
   * The workspace config, or a file it imports, that changed while a
   * sandbox plugin is declared: with none a run drops every `exec.sandbox`,
   * so the edit may have moved each sandboxed task's key.
   */
  workspaceSandboxed?: string
  /**
   * The workspace config, or a file it imports, that changed while it sets
   * a default a key folds: every task that inherits one.
   */
  workspaceDefaults?: WorkspaceDefaults & { file: string }
}

/** `<base>...HEAD` / `<base>..HEAD`: the base alone, read as `affectedChanges` reads it. */
const HEAD_RANGE = /^(.+?)(\.{2,3})HEAD$/s

export async function affectedChanges(
  args: AffectedArgs,
  perTask = true,
): Promise<AffectedChanges> {
  const { base, partial, autocrlf, caseArgs } = await diffBase(args)
  const diff = await changedPaths(args, base, partial, autocrlf, caseArgs)
  const { changed } = diff
  const everything = (file: string): AffectedChanges => {
    const all = new Set(diff.projects.map((p) => p.name))
    const wholeBy = new Map([...all].map((n) => [n, file]))
    return { projects: all, changed, paths: new Map(), whole: all, wholeBy, wide: true }
  }
  // The workspace config's plugins shape every project's config. Per task its
  // edit is nothing itself: the locks say what it moved (M, 2026-11-25). Per
  // project it still selects everything.
  const workspace = WORKSPACE_CONFIG_FILENAMES.find((n) => changed.includes(n))
  if (workspace !== undefined && !perTask) return everything(workspace)
  let workspaceConfig = workspace
  // A line-ending rule changes the bytes a checkout writes for every file
  // under it while git's blobs stay the same, so no input path moves
  // (vercel/turborepo#15004).
  const rules: string[] = []
  for (const rel of changed) {
    if (path.posix.basename(rel) !== ATTRIBUTES || VX_OWN.has(rel)) continue
    const [before, after] = await Promise.all([
      gitBytesAt(args.workspaceRoot, base, rel),
      bytesOrNull(path.join(args.workspaceRoot, rel)),
    ])
    if (checkoutRules(before) !== checkoutRules(after)) rules.push(rel)
  }
  if (rules.includes(ATTRIBUTES)) return everything(ATTRIBUTES)
  const extrasBy = await claimedExtras(args, diff)
  if (typeof extrasBy === 'string') return everything(extrasBy)
  const externalMoved = new Map<string, Set<string> | null>()
  const claimedOwned = await claimedOwners(args, diff, extrasBy, externalMoved)
  if (typeof claimedOwned === 'string') return everything(claimedOwned)
  for (const rule of rules) {
    const dir = path.posix.dirname(rule)
    for (const p of diff.projects) {
      const key = lockKey(diff.rootDir, p.dir)
      if (key === dir || key.startsWith(`${dir}/`)) {
        if (!claimedOwned.has(p.name)) claimedOwned.set(p.name, rule)
        externalMoved.set(p.name, null)
      }
    }
  }
  const owners = await pathOwners(args, diff, claimedOwned, perTask)
  if (typeof owners === 'string') return everything(owners)
  const {
    owned,
    whole,
    otherWhole,
    paths,
    dirLinksIn,
    untrackedIn,
    untrackedSet,
    configTasks,
    movedGroups,
    removedTasks,
  } = owners
  // The projects only a claim moved, by the names it said moved them.
  const externalOnly = new Map<string, ReadonlySet<string>>()
  for (const [name, moved] of externalMoved)
    if (moved !== null && !otherWhole.has(name)) externalOnly.set(name, moved)

  // Per task, the workspace config reaches a task only through a `key` plugin
  // claiming no file; asked once, and only when it matters.
  let keyed: Promise<boolean> | undefined
  const keyPlugins = (): Promise<boolean> =>
    (keyed ??= args.keyPlugins?.() ?? Promise.resolve(false))
  let defaults: Promise<WorkspaceDefaults> | undefined
  const workspaceDefaults = (): Promise<WorkspaceDefaults> =>
    (defaults ??= args.workspaceDefaults?.() ?? Promise.resolve({ clean: false, strategy: false }))
  const setsDefaults = async (): Promise<boolean> => {
    const d = await workspaceDefaults()
    return d.clean || d.strategy
  }
  let boxed: Promise<boolean> | undefined
  const sandboxPlugin = (): Promise<boolean> =>
    (boxed ??= args.sandboxPlugin?.() ?? Promise.resolve(false))
  // A file the workspace config imports moves as the config does: it loads
  // live every run. A project config reaches a run only through the lock (M,
  // 2026-11-25), whose diff already names its project.
  if (
    workspaceConfig === undefined &&
    (!perTask || (await keyPlugins()) || (await sandboxPlugin()) || (await setsDefaults()))
  ) {
    const imports = await workspaceImport({
      workspaceRoot: args.workspaceRoot,
      changed,
      workspaceConfigs: WORKSPACE_CONFIG_FILENAMES.map((n) => path.join(diff.rootDir, n)),
    })
    workspaceConfig =
      imports.workspace ??
      (imports.outside === undefined
        ? undefined
        : await outsideChanged(args.workspaceRoot, base, imports.outside))
    if (workspaceConfig !== undefined && !perTask) return everything(workspaceConfig)
  }
  const workspaceKeyed =
    workspaceConfig !== undefined && (await keyPlugins()) ? workspaceConfig : undefined
  const workspaceSandboxed =
    workspaceConfig !== undefined && (await sandboxPlugin()) ? workspaceConfig : undefined
  const inherited =
    workspaceConfig !== undefined && (await setsDefaults())
      ? { ...(await workspaceDefaults()), file: workspaceConfig }
      : undefined

  const nestedDirs = [...diff.nested].map((rel) => rel.replace(/\/$/, ''))
  // A nested repository is one changed path standing for its files: a glob
  // asks it as a directory, so a `!` that takes all of it back selects no task.
  const dirLinks =
    diff.nested.size === 0
      ? diff.dirLinks
      : new Set([...diff.dirLinks, ...diff.nested, ...nestedDirs])
  const done = (): AffectedChanges => ({
    projects: owned,
    changed,
    paths,
    whole,
    ...(claimedOwned.size > 0 ? { wholeBy: claimedOwned } : {}),
    ...(nestedDirs.length > 0 ? { nested: nestedDirs } : {}),
    ...(dirLinks.size > 0 ? { dirLinks } : {}),
    ...(diff.links.length > 0 ? { links: diff.links } : {}),
    ...(dirLinksIn.size > 0 ? { dirLinksIn } : {}),
    ...(untrackedIn.size > 0 ? { untrackedIn } : {}),
    ...(untrackedSet.size > 0 ? { untracked: untrackedSet } : {}),
    ...(configTasks.size > 0 ? { configTasks } : {}),
    ...(movedGroups.size > 0 ? { movedGroups } : {}),
    ...(removedTasks.size > 0 ? { removedTasks } : {}),
    ...(externalOnly.size > 0 ? { externalMoved: externalOnly } : {}),
    ...(workspaceKeyed !== undefined ? { workspaceKeyed } : {}),
    ...(workspaceSandboxed !== undefined ? { workspaceSandboxed } : {}),
    ...(inherited !== undefined ? { workspaceDefaults: inherited } : {}),
  })
  if (changed.length === 0 || args.workspaceGlobOwners === undefined) return done()
  const globOwners = await args.workspaceGlobOwners(changed, nestedDirs, dirLinks, untrackedSet)
  for (const name of globOwners) owned.add(name)
  return done()
}

/** The commit `args.since` names to diff from, and the git config facts the diff's shape needs. */
async function diffBase(args: AffectedArgs) {
  // Turbo's `[origin/main...HEAD]` is the base alone: vx already diffs from the
  // merge base to a working tree holding HEAD. Two-dot `[A..HEAD]` diffs from
  // A. Other ranges are refused.
  const headRange = HEAD_RANGE.exec(args.since)
  const since = headRange?.[1] ?? args.since
  const fromMergeBase = headRange?.[2] !== '..'
  // The base reaches git as an argument, never a shell, but an option-like
  // value is still dangerous: `--output=<path>` writes a file. A security
  // boundary, checked before any spawn; every git call also passes
  // `--end-of-options`.
  if (since.length === 0 || since.startsWith('-')) {
    throw new UserError(
      `git ref "${since}" is not a ref: a base cannot be empty or start with "-".`,
      'VX_E_AFFECTED_BASE',
    )
  }
  // `A..B` reached `rev-parse --verify`, which refuses ranges, and read as "did
  // not resolve". `..` is illegal in ref names, so this refuses no ref.
  const range = since.indexOf('..')
  if (range >= 0) {
    // Git reads `main..` as `main..HEAD`, which vx takes; the base alone is
    // the merge base, another diff.
    const left = since.slice(0, range)
    const hint =
      left !== '' && range === since.length - 2
        ? `pass "${left}..HEAD", as git reads it`
        : `pass the base alone ("${left || 'HEAD'}")`
    throw new UserError(
      `git ref "${since}" is a range: ranges are not supported — ${hint}; ` +
        `vx diffs it against the working tree.`,
      'VX_E_AFFECTED_BASE',
    )
  }
  // `^main` is rev-list's exclusion, not a ref: `git diff ^main` diffed from
  // main itself (`^` is illegal in ref names).
  if (since.startsWith('^')) {
    throw new UserError(
      `git ref "${since}" is an exclusion, not a ref: pass the base alone ("${since.replace(/^\^+/, '') || 'HEAD'}").`,
      'VX_E_AFFECTED_BASE',
    )
  }
  // Diff from the merge base, not `since`: on a branch whose base moved on,
  // `git diff <base>` lists everyone else's changes and hides your edit once
  // the base lands the same bytes. Turbo and Nx do the same; with no merge base
  // the ref itself is the base. Two-dot `A..HEAD` diffs from A. Asked beside
  // the base: the diff's shape waits on it.
  const config = gitConfigFacts(args.workspaceRoot).catch(() => ({
    partial: false,
    ignoreCase: false,
    autocrlf: false,
  }))
  const partial = config.then((c) => c.partial)
  const autocrlf = config.then((c) => c.autocrlf)
  // `core.ignorecase=true` on a disk that tells case apart hid a new
  // `a.txt` beside the tracked `A.txt` from the untracked listings.
  const caseArgs = config.then((c) => {
    if (c.ignoreCase) ignoreCaseLies(args.workspaceRoot, args.workspaceRoot)
    return gitCaseArgs(args.workspaceRoot)
  })
  const base = fromMergeBase
    ? await mergeBase(args.workspaceRoot, since)
    : await rangeBase(args.workspaceRoot, since)
  return { base, partial, autocrlf, caseArgs }
}

/**
 * Every path that differs from `base` as a key sees it: the diff, untracked
 * files, links whose target moved, paths git was told to ignore; plus projects,
 * the base's lock record and fingerprint claims, each read once when asked.
 */
async function changedPaths(
  args: AffectedArgs,
  base: string,
  partial: Promise<boolean>,
  autocrlf: Promise<boolean>,
  caseArgs: Promise<readonly string[]>,
) {
  const [diffed, untracked] = await Promise.all([
    // `--no-renames`: rename detection collapses a cross-project `git mv` to
    // the destination, missing the source project.
    //
    // `--relative`: paths relative to the workspace root, not the repo root, or
    // a workspace in a subdirectory matched no project; it also drops changes
    // above the workspace.
    //
    // `-z`: otherwise git quotes non-ASCII and special characters and the path
    // matches nothing, while the input enumeration (with `-z`) sees the real
    // name. They must agree.
    //
    // `--ignore-submodules=none`: a repo hiding its submodules made an edit
    // inside one no change here while the key moved.
    //
    // `--raw` for modes: a gitlink (160000) is a nested repository.
    gitDiffPaths(args.workspaceRoot, base, partial, autocrlf),
    // `git diff` omits untracked files but input enumeration includes them, so
    // a new source file re-keys a task: union them in.
    (async () =>
      (await args.untracked?.().catch(() => null)) ??
      gitPaths(args.workspaceRoot, [
        ...(await caseArgs),
        'ls-files',
        '--others',
        '--exclude-standard',
        '-z',
      ]))(),
  ])

  const projects = await args.projects

  // What vx writes under `.vx` is excluded like an ignored file: re-running `vx
  // lock` must not mark every project affected. Untracked files under
  // `node_modules` are an install, dropped as the enumeration drops them. So is
  // each project's `vx.lock.json`, a review copy nothing reads, and the temp a
  // killed write left beside any of these.
  const reviewCopies = new Set(projects.map((p) => path.join(p.dir, REVIEW_FILE)))
  const rootDir = path.resolve(args.workspaceRoot)
  const isReviewCopy = (s: string): boolean => {
    const own = s.replace(WRITE_TEMP, '')
    return path.posix.basename(own) === REVIEW_FILE && reviewCopies.has(path.join(rootDir, own))
  }
  const lockedOnly = await submodulesWhere(args.workspaceRoot, diffed.gitlinks, isReviewCopy)
  const changed = [...diffed.paths, ...untracked.filter((s) => !isInstalledPath(s))].filter(
    (s) =>
      !VX_OWN.has(s.replace(WRITE_TEMP, '')) &&
      !s.startsWith('.vx/cache/') &&
      !s.startsWith('.vx/tmp/') &&
      !lockedOnly.has(s) &&
      !isReviewCopy(s),
  )
  const { dirLinks, behind, links } = await unseenChanges(
    args,
    base,
    changed,
    diffed.links,
    untracked,
    caseArgs,
    autocrlf,
  )
  // The nested repositories git reports as one path: a gitlink, or an
  // untracked embedded repository (`dir/`, the only path git prints so).
  const nested = new Set([...diffed.gitlinks.keys()].filter((rel) => !lockedOnly.has(rel)))
  for (const rel of untracked) if (rel.endsWith('/')) nested.add(rel)

  // The base commit's `vx lock` record, read once and only when asked.
  let baseDeps: Promise<DependenciesLock | null> | undefined
  const baseDependencies = (): Promise<DependenciesLock | null> =>
    (baseDeps ??= gitBytesAt(args.workspaceRoot, base, DEPENDENCIES_LOCK_NAME).then((bytes) => {
      // A base a newer vx locked reads as no record: only the working tree's
      // lock is this vx's to refuse.
      try {
        return parseDependenciesLock(bytes)
      } catch (err) {
        if (isUserError(err)) return null
        throw err
      }
    }))
  // The workspace file is loaded once, for the extra files below and the
  // changed root names after them.
  let claims: FingerprintClaims | undefined
  const loadClaims = async (): Promise<FingerprintClaims | undefined> =>
    (claims ??= await args.fingerprintClaims?.())
  return {
    base,
    diffed,
    untracked,
    projects,
    rootDir,
    changed,
    dirLinks,
    behind,
    links,
    nested,
    baseDependencies,
    loadClaims,
  }
}
type Diff = Awaited<ReturnType<typeof changedPaths>>

/**
 * The submodules still at the base's commit whose every change is `expected`:
 * git names a submodule as one path, whatever changed in it.
 */
async function submodulesWhere(
  workspaceRoot: string,
  /** Submodule → the commit the base holds. */
  gitlinks: ReadonlyMap<string, string>,
  expected: (rel: string) => boolean,
): Promise<Set<string>> {
  const out = new Set<string>()
  await Promise.all(
    [...gitlinks].map(async ([rel, commit]) => {
      const dir = path.join(workspaceRoot, rel)
      // Never initialised: git run there answers for the workspace.
      if (absent(path.join(dir, '.git'))) return
      const proc = spawnGit(
        [
          '--no-optional-locks',
          'status',
          '--porcelain=v2',
          '--branch',
          '-z',
          '--no-renames',
          '--untracked-files=all',
          '--ignore-submodules=none',
        ],
        dir,
        undefined,
        outsideRepoEnv(),
      )
      const [text, exit] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
      if (exit !== 0) return
      const lines = text.split('\0').filter((l) => l !== '')
      const changes = lines.filter((l) => !l.startsWith('# '))
      if (!lines.includes(`# branch.oid ${commit}`) || changes.length === 0) return
      // `? <path>`, or `1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>`; a
      // conflict (`u`) is none of vx's files.
      const paths = changes.map((l) => /^(?:\? |1 (?:\S+ ){7})(.*)$/s.exec(l)?.[1])
      if (paths.every((p) => p !== undefined && expected(`${rel}/${p}`))) out.add(rel)
    }),
  )
  return out
}

/**
 * Adds what the diff cannot list: links whose target moved, and paths git was
 * told not to look at. Returns the changed paths that are or were links to a
 * directory, and the links only their target moved (`behind`).
 */
async function unseenChanges(
  args: AffectedArgs,
  base: string,
  changed: string[],
  diffedLinks: readonly string[],
  untracked: readonly string[],
  caseArgs: Promise<readonly string[]>,
  autocrlf: Promise<boolean>,
) {
  // A symlinked input keys the content behind it, and the diff names that
  // content's path, never the link's: a link whose target changed is itself
  // changed.
  let index: Promise<IndexEntry[]> | undefined
  const listIndex = () => (index ??= indexEntries(args.workspaceRoot))
  const [tracked, ignored, flagged] = await Promise.all([
    (async () =>
      (await args.links?.().catch(() => null)) ??
      (await listIndex()).filter((e) => e.mode === '120000').map((e) => e.path))(),
    changed.length === 0 ? [] : (args.ignoredLinks?.().catch(() => []) ?? []),
    (async () =>
      (await args.flagged?.().catch(() => null)) ??
      (await listIndex()).filter((e) => e.flagged).map((e) => e.path))(),
  ])
  const links = ignored.length === 0 ? tracked : [...new Set([...tracked, ...ignored])]
  const dirLinkSet = new Set<string>()
  const led = new Set<string>()
  // A link only its target moved: git's bytes for it did not change.
  const listed = new Set(changed)
  const behind = (
    await linkedChanges(args.workspaceRoot, links, changed, dirLinkSet, led, await caseArgs)
  ).filter((l) => !listed.has(l))
  changed.push(...behind)
  // A path git was told not to look at (`--assume-unchanged`,
  // `--skip-worktree`): `git diff` reports no edit, but the key hashes it from
  // disk.
  if (flagged.length > 0) {
    changed.push(
      ...(await flaggedChanges(
        args.workspaceRoot,
        flagged,
        await listIndex(),
        changed,
        await autocrlf,
      )),
    )
  }
  // A changed path that is, or was, a link to a directory: a glob below it keys
  // what is behind it (`mayHoldMatch`), so it matches as a directory.
  const dirLinks = await changedDirLinks(
    args.workspaceRoot,
    changed,
    dirLinkSet,
    new Set([...diffedLinks, ...untracked]),
  )
  // Now a file, or a folder of its own: what was behind it is no input any more.
  const asked = [...diffedLinks.filter((l) => changed.includes(l)), ...led]
  for (const l of await ledToFolder(
    args.workspaceRoot,
    base,
    asked.filter((l) => !dirLinks.has(l)),
    led,
  ))
    dirLinks.add(l)
  return { dirLinks, behind, links }
}

/** Before and after of each extra file a claimed lockfile names, by that lockfile. */
type ExtrasBy = Map<string, Map<string, { before: Uint8Array | null; after: Uint8Array | null }>>

/**
 * The changed extra files of each claimed root file, or the file that widens.
 *
 * A claimed root file (a lockfile, an install setting) re-keys tasks through
 * its claimant, but no project owns it, so path mapping selected nothing for a
 * lockfile bump that re-keyed everything (`vx run test --affected` after `pnpm
 * update` ran nothing, exit 0). So selection asks the claimant the question its
 * key answers, with the bytes at the base and now; only "cannot tell" widens.
 * Core keys no root file itself.
 *
 * Selection is not hashed: widening changes no key.
 */
async function claimedExtras(args: AffectedArgs, diff: Diff): Promise<ExtrasBy | string> {
  const { base, changed } = diff
  // A file the claimant keys but the lockfile does not pin
  // (`FingerprintClaim.extraFiles`: bun.lock patches, a `file:`, `link:` or
  // `portal:` dir) is part of the lockfile: a change to it is answered with the
  // lockfile. It may sit in another project, so every changed path is asked.
  const extrasBy: ExtrasBy = new Map()
  const extraClaims = changed.length > 0 ? await diff.loadClaims() : undefined
  for (const file of extraClaims?.files ?? []) {
    const after = await bytesOrNull(path.join(args.workspaceRoot, file))
    // An unchanged claimed file is the same bytes at the base: one read,
    // one parse, no git.
    const same = !changed.includes(file)
    const before = same ? after : await gitBytesAt(args.workspaceRoot, base, file)
    const namedAfter =
      after === null ? [] : await extraFilesOn(extraClaims!, file, after, 'in the working tree')
    const named = new Set([
      ...(before === null || same
        ? []
        : ((await extraFilesOn(extraClaims!, file, before, BASE_SIDE)) ?? [])),
      ...(namedAfter ?? []),
    ])
    const extras = new Map<string, { before: Uint8Array | null; after: Uint8Array | null }>()
    for (const rel of named) {
      const at = path.posix.normalize(rel).replace(/\/+$/, '')
      if (changed.includes(at)) {
        extras.set(rel, {
          before: await gitBytesAt(args.workspaceRoot, base, at),
          after: await bytesOrNull(path.join(args.workspaceRoot, at)),
        })
        continue
      }
      // A directory's sides are not its bytes: a file under it changed,
      // so they differ, and only the projects reaching it move.
      const under = changed.filter((p) => p.startsWith(`${at}/`))
      if (under.length > 0) {
        extras.set(rel, { before: null, after: new TextEncoder().encode(under.join('\0')) })
      }
    }
    if (extras.size > 0) extrasBy.set(file, extras)
    else if (file === 'bun.lock' && after !== null && namedAfter === undefined) {
      // A bun.lock claimant naming no file still folds the patches bun.lock
      // names, and cannot say which projects one reaches: its edit widens.
      const patches = new Set(bunPatchFiles(after))
      const patch = changed.find((p) => patches.has(p))
      if (patch !== undefined) return patch
    }
  }
  await recordedExtras(diff, extrasBy)
  return extrasBy
}

/**
 * An extra file can move with no change git lists (an ignored built `dist/` in
 * a `file:` dir, a dir outside the repo). The key digests anew from what `vx
 * lock` recorded, so selection compares the same hashes against the base's
 * record, and the run reuses them (`hashExtra`).
 */
async function recordedExtras(diff: Diff, extrasBy: ExtrasBy): Promise<void> {
  const hashing = await diff.loadClaims()
  if (hashing?.hashExtra === undefined || hashing.files.size === 0) return
  // Not in the diff, the working tree's lock is the base's: no git show.
  const relocked =
    diff.diffed.paths.includes(DEPENDENCIES_LOCK_NAME) ||
    diff.untracked.includes(DEPENDENCIES_LOCK_NAME)
  const record = relocked
    ? await diff.baseDependencies()
    : parseDependenciesLock(await bytesOrNull(path.join(diff.rootDir, DEPENDENCIES_LOCK_NAME)))
  for (const file of hashing.files) {
    const was = record === null ? undefined : recordedDigests(record, file)
    const rels = was === undefined ? [] : Object.keys(was.extras)
    if (rels.length === 0) continue
    const now = await Promise.all(rels.map((rel) => hashing.hashExtra!(rel)))
    const listed = extrasBy.get(file) ?? new Map()
    const side = (hash: string): Uint8Array | null =>
      hash === '' ? null : new TextEncoder().encode(hash)
    rels.forEach((rel, i) => {
      const then = was!.extras[rel]!
      if (now[i] === then || listed.has(rel)) return
      // Sides that differ as the hashes do: the claimant folds each.
      listed.set(rel, { before: side(then), after: side(now[i]!) })
    })
    if (listed.size > 0) extrasBy.set(file, listed)
  }
}

/**
 * The projects each changed claimed root file reaches, by the file that
 * reached them; or the file whose claimant cannot tell, which widens.
 */
async function claimedOwners(
  args: AffectedArgs,
  diff: Diff,
  extrasBy: ExtrasBy,
  /** Project → the dependency names that moved it, while every claim that named it said which. */
  externalMoved: Map<string, Set<string> | null>,
): Promise<Map<string, string> | string> {
  const { base, changed } = diff
  const claimedOwned = new Map<string, string>()
  const rootNamesChanged = changed.filter((p) => !p.includes('/'))
  for (const file of extrasBy.keys()) {
    if (!rootNamesChanged.includes(file)) rootNamesChanged.push(file)
  }
  const claimed = rootNamesChanged.length > 0 ? await diff.loadClaims() : undefined
  let record: Promise<DependenciesLock | null> | undefined
  for (const file of rootNamesChanged) {
    if (claimed === undefined || !claimed.files.has(file)) continue
    const extras = extrasBy.get(file)
    const before = await gitBytesAt(args.workspaceRoot, base, file)
    const after = await bytesOrNull(path.join(args.workspaceRoot, file))
    // As a run refuses it (locked-digests.ts): "nothing affected" must not
    // exit 0 on a lock the next keyed run refuses.
    if (args.lockedClaims) {
      record ??= bytesOrNull(path.join(args.workspaceRoot, DEPENDENCIES_LOCK_NAME)).then(
        parseDependenciesLock,
      )
      const rec = (await record.catch(() => null)) ?? null
      const was = rec === null ? undefined : recordedDigests(rec, file)
      const now = was === undefined ? undefined : await claimed.digests?.(file)
      if (
        was !== undefined &&
        (after === null ||
          now === undefined ||
          (await drifted(
            was,
            now,
            diff.projects.map((p) => p.name),
            async () => claimed.digests?.(file, was.extras),
          )))
      ) {
        throw new UserError(`${file} changed since \`vx lock\`: run \`vx lock\``, 'VX_E_LOCK')
      }
    }
    const atBase = before === null ? null : await diff.baseDependencies()
    const recorded = atBase === null ? undefined : recordedDigests(atBase, file)
    const answer = await claimed.affected({
      file,
      before,
      after,
      ...(extras !== undefined ? { extras } : {}),
      ...(recorded !== undefined ? { recorded } : {}),
    })
    const why =
      extras === undefined || changed.includes(file)
        ? file
        : path.posix.normalize([...extras.keys()][0]!).replace(/\/+$/, '')
    if (answer === undefined) return why
    for (const entry of answer) {
      const name = typeof entry === 'string' ? entry : entry.project
      if (!claimedOwned.has(name)) claimedOwned.set(name, why)
      const held = externalMoved.get(name)
      if (typeof entry === 'string' || held === null) externalMoved.set(name, null)
      else if (held === undefined) externalMoved.set(name, new Set(entry.moved))
      else for (const n of entry.moved) held.add(n)
    }
  }
  return claimedOwned
}

/**
 * The projects the changed paths fall in, those a lock entry or a project
 * marker moved, and per project its changed paths; or the removed config
 * that widens when the base recorded no dependencies.
 */
async function pathOwners(
  args: AffectedArgs,
  diff: Diff,
  claimedOwned: Map<string, string>,
  perTask: boolean,
) {
  const { base, changed, projects, rootDir, dirLinks, untracked, diffed, behind } = diff
  const realDirs = new Map(
    await Promise.all(
      projects.map(async (p) => [p.dir, await realpath(p.dir).catch(() => p.dir)] as const),
    ),
  )
  const paths = new Map<string, string[]>()
  const dirLinksIn = new Map<string, Set<string>>()
  // A path git tracked at the base and no longer does is in both lists: the
  // base key folded it, so it moved a key and stays an input.
  const tracked = new Set(diffed.paths)
  const untrackedSet = new Set(untracked.filter((rel) => !tracked.has(rel)))
  // A link only its target moved counts with them in its project, never as a
  // `workspaceFiles` path: `dist -> build` under the task's own `dist/**`
  // keys its target string alone, so the build behind it re-selected the
  // task on every run.
  const behindSet = new Set(behind)
  const untrackedIn = new Map<string, Set<string>>()
  const whole = new Set<string>(claimedOwned.keys())
  // What moved a project whole for a reason other than a claim's answer.
  const otherWhole = new Set<string>()
  const addWhole = (name: string): void => {
    whole.add(name)
    otherWhole.add(name)
  }
  const lockChanged = diffed.paths.includes(LOCKFILE_NAME) || untracked.includes(LOCKFILE_NAME)
  const before = lockChanged
    ? lockEntries(await gitBytesAt(args.workspaceRoot, base, LOCKFILE_NAME))
    : null
  const after = lockChanged
    ? lockEntries(await bytesOrNull(path.join(args.workspaceRoot, LOCKFILE_NAME)))
    : null
  /** The directories only the base's lock holds: no project's now. */
  const left =
    before === null || after === null
      ? []
      : Object.keys(before).filter((dir) => !Object.hasOwn(after, dir))
  const owned = projectsContaining(
    args.workspaceRoot,
    changed,
    diff.nested,
    new Set(left.map((dir) => path.resolve(args.workspaceRoot, dir))),
    projects,
    realDirs,
    perTask
      ? {
          path: (name, rel, wsRel) => {
            const list = paths.get(name)
            if (list) list.push(rel)
            else paths.set(name, [rel])
            if (untrackedSet.has(wsRel) || behindSet.has(wsRel)) {
              const loose = untrackedIn.get(name)
              if (loose) loose.add(rel)
              else untrackedIn.set(name, new Set([rel]))
            }
            if (!dirLinks.has(wsRel) && !diff.nested.has(wsRel)) return
            const links = dirLinksIn.get(name)
            if (links) links.add(rel)
            else dirLinksIn.set(name, new Set([rel]))
          },
          repo: (name) => addWhole(name),
        }
      : undefined,
  )
  for (const name of claimedOwned.keys()) owned.add(name)
  // A run reads configs, names and edges from the lock, so a moved entry moved
  // its project's keys though no config did (another env, a preset by package
  // name, a `discover` edge). The lock is the reason only when no closer file
  // is.
  const lockMoved: string[] = []
  // Per project, the tasks whose locked config moved when nothing else in its
  // entry did: those tasks moved, not the whole project (one task's command
  // edited re-ran every sibling).
  const configTasks = new Map<string, Set<string>>()
  // Of a project moved whole, the tasks that differ: a group has no key of its
  // own to move with the project, only its definition.
  const movedGroups = new Map<string, Set<string>>()
  const removedTasks = new Map<string, string[]>()
  // A directory one lock holds and the other does not became a project, or
  // stopped being one, though no file in it moved (a wider `workspaces` glob).
  const rezoned = new Map<string, Uint8Array | null>()
  /** Those the base's lock does not hold: new, whatever files the base had there. */
  const joined = new Set<string>()
  // The lock is what a run reads: an edit it did not move re-keys nothing.
  if (lockChanged) {
    // A base with no lock (or one that will not parse) ran no task from it:
    // every task in the lock now is new to it (the commit that adopts vx).
    // With no lock now, the run is refused before selection.
    const same = (dir: string): boolean =>
      after === null ||
      (before === null && !Object.hasOwn(after, dir)) ||
      (before !== null &&
        Object.hasOwn(before, dir) === Object.hasOwn(after, dir) &&
        JSON.stringify(keysSorted(before[dir])) === JSON.stringify(keysSorted(after[dir])))
    if (before !== null && after !== null) {
      for (const dir of Object.keys(after))
        if (!Object.hasOwn(before, dir)) {
          rezoned.set(`${dir}/package.json`, null)
          joined.add(dir)
        }
      for (const dir of left) rezoned.set(`${dir}/package.json`, new Uint8Array())
    }
    for (const p of projects) {
      const key = lockKey(rootDir, p.dir)
      if (same(key)) continue
      const moved = perTask && before !== null ? movedTasks(before[key], after![key]) : undefined
      owned.add(p.name)
      if (perTask && moved === undefined) {
        const [was, now] = [before?.[key], after![key]]
        movedGroups.set(p.name, movedOf(was, now))
        const gone = Object.keys(tasksOf(was)).filter((n) => !Object.hasOwn(tasksOf(now), n))
        if (gone.length > 0) removedTasks.set(p.name, gone)
      }
      if (moved !== undefined) {
        configTasks.set(p.name, moved)
        continue
      }
      addWhole(p.name)
      lockMoved.push(p.name)
    }
  }
  // Edges and each project's closure digests live in the dependencies lock:
  // a project whose edges moved (a `discover` edge added, or its upstream
  // gone) or whose recorded closure moved moved its keys, and no other.
  // With no record on either side, nothing is marked from it.
  const edgesMoved: string[] = []
  if (diffed.paths.includes(DEPENDENCIES_LOCK_NAME) || untracked.includes(DEPENDENCIES_LOCK_NAME)) {
    const edgesBy = (
      lock: DependenciesLock | null,
    ): Map<string, { edges: string; digests: Map<string, string | undefined> }> | null => {
      if (lock === null) return null
      return new Map(
        lock.names.map((n) => [
          n,
          {
            edges: JSON.stringify(lock.edges(n)),
            digests: new Map(lock.files.map((f, i) => [f, lock.digest(n, i)])),
          },
        ]),
      )
    }
    const before = edgesBy(await diff.baseDependencies())
    const after = edgesBy(
      await bytesOrNull(path.join(args.workspaceRoot, DEPENDENCIES_LOCK_NAME)).then((b) => {
        try {
          return parseDependenciesLock(b)
        } catch (err) {
          if (isUserError(err)) return null
          throw err
        }
      }),
    )
    if (before !== null && after !== null)
      for (const p of projects) {
        const was = before.get(p.name)
        const now = after.get(p.name)
        if (was === undefined) continue
        const files = new Set([...was.digests.keys(), ...(now?.digests.keys() ?? [])])
        const movedFiles = [...files].filter((f) => was.digests.get(f) !== now?.digests.get(f))
        if (now !== undefined && was.edges === now.edges && movedFiles.length === 0) continue
        owned.add(p.name)
        edgesMoved.push(p.name)
        // A digest that moved with its claimed file is that claim's to
        // answer, by name too (`inputs.external`): only another reason
        // moves the project whole past it.
        if (
          now !== undefined &&
          was.edges === now.edges &&
          movedFiles.every((f) => changed.includes(f))
        )
          whole.add(p.name)
        else addWhole(p.name)
      }
  }

  // A config or manifest that makes an existing directory a project took
  // files from the project above it.
  const markers = changed.filter((rel) => PROJECT_MARKERS.has(path.posix.basename(rel)))
  if (markers.length > 0 || rezoned.size > 0) {
    const atBase = await gitBlobsAt(args.workspaceRoot, base, markers)
    for (const [rel, bytes] of rezoned)
      if (bytes !== null || !atBase.has(rel)) atBase.set(rel, bytes)
    // A config the base had in a directory that is no project now: its
    // dependants lost an upstream, which only the base's dependencies lock can
    // name. Without one, every project. A moved config (same bytes, new
    // project) is no loss.
    const names = new Set(projects.map((p) => p.name))
    let baseLock: Promise<Record<string, unknown> | null> | undefined
    for (const gone of await removedProjectConfigs(args.workspaceRoot, atBase, projects)) {
      const recorded = await diff.baseDependencies()
      if (recorded === null) return gone
      // The base config lock names the project that directory was.
      baseLock ??= gitBytesAt(args.workspaceRoot, base, LOCKFILE_NAME).then(lockEntries)
      const entry = (await baseLock)?.[path.posix.dirname(gone)] as { name?: unknown } | undefined
      if (typeof entry?.name !== 'string') return gone
      const held = dependantsOf(recorded, entry.name).filter((n) => names.has(n))
      for (const name of held) {
        owned.add(name)
        addWhole(name)
        if (!claimedOwned.has(name)) claimedOwned.set(name, gone)
      }
    }
    for (const name of await parentsOfNewNested(
      args.workspaceRoot,
      base,
      atBase,
      joined,
      projects,
    )) {
      owned.add(name)
      addWhole(name)
    }
    const lockAtBase = () =>
      (baseLock ??= gitBytesAt(args.workspaceRoot, base, LOCKFILE_NAME).then(lockEntries))
    for (const name of await parentsOfRemovedNested(
      args.workspaceRoot,
      atBase,
      projects,
      lockAtBase,
    )) {
      owned.add(name)
      addWhole(name)
    }
  }
  for (const name of lockMoved) if (!claimedOwned.has(name)) claimedOwned.set(name, LOCKFILE_NAME)
  for (const name of edgesMoved)
    if (!claimedOwned.has(name)) claimedOwned.set(name, DEPENDENCIES_LOCK_NAME)
  return {
    owned,
    whole,
    otherWhole,
    paths,
    dirLinksIn,
    untrackedIn,
    untrackedSet,
    configTasks,
    movedGroups,
    removedTasks,
  }
}

/**
 * The task names whose entry differs between two lock entries of one project,
 * a task added among them, or undefined when anything else in it did (a
 * project-level field, a task removed, the entry new or gone): that reaches
 * the whole project.
 */
function movedTasks(before: unknown, after: unknown): Set<string> | undefined {
  const split = (e: unknown) => {
    if (typeof e !== 'object' || e === null) return undefined
    const { config, ...rest } = e as { config?: { tasks?: Record<string, unknown> } }
    const { tasks = {}, ...fields } = config ?? {}
    return { rest: JSON.stringify([rest, fields]), tasks }
  }
  const b = split(before)
  const a = split(after)
  if (b === undefined || a === undefined || b.rest !== a.rest) return undefined
  // A removed task may have been one a pattern in `inputs.tasks` folded.
  if (!Object.keys(b.tasks).every((n) => Object.hasOwn(a.tasks, n))) return undefined
  return new Set(
    Object.keys(a.tasks).filter((n) => JSON.stringify(a.tasks[n]) !== JSON.stringify(b.tasks[n])),
  )
}

/** The tasks of `after` that `before` lacks or holds otherwise. */
function movedOf(before: unknown, after: unknown): Set<string> {
  const b = tasksOf(before)
  const a = tasksOf(after)
  return new Set(Object.keys(a).filter((n) => JSON.stringify(a[n]) !== JSON.stringify(b[n])))
}

/** A lock entry's tasks; none for an entry that is not there. */
function tasksOf(entry: unknown): Record<string, unknown> {
  return (
    (entry as { config?: { tasks?: Record<string, unknown> } } | null | undefined)?.config?.tasks ??
    {}
  )
}

/** Git's attributes file: its eol and filter rules shape the bytes a checkout writes. */
const ATTRIBUTES = '.gitattributes'

/**
 * Attributes that never change the bytes a checkout writes: how git diffs,
 * merges and archives a file, and how a forge shows it. Any other one (an
 * eol or filter rule, `binary`, a user's macro) may, so it counts.
 */
const VIEW_ONLY_ATTRIBUTE =
  /^(?:diff|merge|delta|whitespace|export-ignore|export-subst|conflict-marker-size|lockable|linguist-[\w-]+|gitlab-[\w-]+)$/

/**
 * An attributes file's rules as a checkout reads them, in order: each line
 * with its view-only attributes dropped, and a line left with none dropped
 * too (comments and blanks with them). A macro definition is kept whole.
 * Two files with the same rules write the same bytes: committing
 * `*.txt linguist-generated -diff` selected every project, though no
 * checked-out byte moved.
 */
function checkoutRules(bytes: Uint8Array | null): string {
  if (bytes === null) return ''
  const out: string[] = []
  for (const raw of new TextDecoder().decode(bytes).split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '' || line.startsWith('#')) continue
    const [pattern, ...attrs] = line.split(/[ \t]+/)
    if (pattern!.startsWith('[attr]')) {
      out.push(line)
      continue
    }
    const kept = attrs.filter(
      (a) => !VIEW_ONLY_ATTRIBUTE.test(a.replace(/^[-!]/, '').split('=')[0]!),
    )
    if (kept.length > 0) out.push(`${pattern} ${kept.join(' ')}`)
  }
  return out.join('\n')
}

/** What vx writes under `.vx`, which no key reads (cache/inputs.ts `ALWAYS_IGNORE`). */
const VX_OWN: ReadonlySet<string> = new Set([
  LOCKFILE_NAME,
  DEPENDENCIES_LOCK_NAME,
  '.vx/.gitattributes',
  '.vx/.gitignore',
])

/** The suffix of the temp a write renames into place (util/write-file.ts). */
const WRITE_TEMP = /\.tmp-\d+-[0-9a-z]*$/

const CONFIG_NAMES: ReadonlySet<string> = new Set(PROJECT_CONFIG_FILENAMES)
/**
 * The files that make a directory a project (core's configs, and the
 * `package.json` a `discover` plugin reads): they stand for the base's project
 * set.
 */
const PROJECT_MARKERS: ReadonlySet<string> = new Set([...PROJECT_CONFIG_FILENAMES, 'package.json'])

/**
 * Each project's dir to its name, by a path's own spelling first. macOS git
 * reports NFC while readdir keeps the created spelling, so a non-NFC dir is
 * also found by its NFC name, when that is the same directory (Linux keeps NFC
 * and NFD apart).
 */
interface DirIndex {
  /** The name `dir` maps to, and the spelling of `dir` that matched. */
  get(dir: string): { name: string; dir: string } | undefined
  /** Adds `dir` unless a project already holds it. */
  add(dir: string, name: string): void
  entries(): Iterable<[string, string]>
}

function dirIndex(projects: readonly ProjectMeta[]): DirIndex {
  const exact = new Map<string, string>()
  const alias = new Map<string, string>()
  const aliasOf = (dir: string, name: string): void => {
    const nfc = dir.normalize('NFC')
    if (nfc !== dir && !exact.has(nfc) && sameDir(dir, nfc)) alias.set(nfc, name)
  }
  for (const p of projects) exact.set(p.dir, p.name)
  for (const p of projects) aliasOf(p.dir, p.name)
  return {
    get(dir) {
      const name = exact.get(dir)
      if (name !== undefined) return { name, dir }
      if (alias.size === 0) return undefined
      const nfc = dir.normalize('NFC')
      const viaNfc = alias.get(nfc)
      return viaNfc === undefined ? undefined : { name: viaNfc, dir: nfc }
    },
    add(dir, name) {
      if (exact.has(dir)) return
      exact.set(dir, name)
      aliasOf(dir, name)
    },
    entries: () => [...exact, ...alias],
  }
}

/**
 * The projects a new nested project took files from: inputs stop at nested
 * projects, so a new marker re-keys the parent, while containment maps the
 * change to the new project alone. New is judged at the base (`atBase` holds
 * the markers there), and a folder with no file there took none.
 */
async function parentsOfNewNested(
  workspaceRoot: string,
  base: string,
  atBase: ReadonlyMap<string, Uint8Array | null>,
  joined: ReadonlySet<string>,
  projects: readonly ProjectMeta[],
): Promise<Set<string>> {
  /** Each new project's folder, and the project above it. */
  const found = new Map<string, string>()
  const dirToName = dirIndex(projects)
  const existed = new Set<string>()
  for (const [rel, bytes] of atBase) if (bytes !== null) existed.add(path.posix.dirname(rel))
  for (const rel of atBase.keys()) {
    const key = path.posix.dirname(rel)
    if (existed.has(key) && !joined.has(key)) continue
    const dir = path.resolve(workspaceRoot, key)
    if (dirToName.get(dir) === undefined) continue
    let parent: string | undefined
    for (let d = path.dirname(dir); parent === undefined; d = path.dirname(d)) {
      parent = dirToName.get(d)?.name
      if (path.dirname(d) === d) break
    }
    if (parent !== undefined) found.set(key, parent)
  }
  const out = new Set<string>()
  const keys = [...found.keys()]
  // Below the length git takes on one command line.
  for (let i = 0; i < keys.length; i += 500) {
    const had = await gitPaths(workspaceRoot, [
      'ls-tree',
      '-z',
      '--name-only',
      base,
      '--',
      ...keys.slice(i, i + 500).map((key) => `:(literal)${key}/`),
    ])
    for (const file of had) {
      const parent = found.get(path.posix.dirname(file))
      if (parent !== undefined) out.add(parent)
    }
  }
  return out
}

/**
 * The projects a removed nested project gave its files back to: its
 * files are still there, now inside the project above it, whose globs
 * reach them again. A project at the base is one the base's config lock names.
 */
async function parentsOfRemovedNested(
  workspaceRoot: string,
  atBase: ReadonlyMap<string, Uint8Array | null>,
  projects: readonly ProjectMeta[],
  /** Read only when a marker's directory stopped being a project. */
  baseLock: () => Promise<Record<string, unknown> | null>,
): Promise<Set<string>> {
  const out = new Set<string>()
  const dirToName = dirIndex(projects)
  for (const [rel, bytes] of atBase) {
    if (bytes === null) continue
    const key = path.posix.dirname(rel)
    const dir = path.resolve(workspaceRoot, key)
    if (dirToName.get(dir) !== undefined) continue
    const lock = await baseLock()
    if (lock === null || !Object.hasOwn(lock, key)) continue
    let parent: string | undefined
    for (let d = path.dirname(dir); parent === undefined; d = path.dirname(d)) {
      parent = dirToName.get(d)?.name
      if (path.dirname(d) === d) break
    }
    // No project above it took its files, or one already found did: git is not asked.
    if (parent === undefined || out.has(parent)) continue
    // Git, not the disk, says whether its files stayed: ignored leftovers
    // (node_modules/, dist/) keep a removed or moved directory on a dev
    // machine and not on a clean checkout.
    const kept = await gitPaths(workspaceRoot, [
      'ls-files',
      '--cached',
      '--others',
      '--exclude-standard',
      '-z',
      '--',
      `:(literal)${key}/`,
    ])
    // A file deleted but not staged is still in the index.
    if (kept.some((rel) => !absent(path.join(workspaceRoot, rel)))) out.add(parent)
  }
  return out
}

/** Each config in `atBase` the base had whose file and project are both gone now. */
async function removedProjectConfigs(
  workspaceRoot: string,
  atBase: ReadonlyMap<string, Uint8Array | null>,
  projects: readonly ProjectMeta[],
): Promise<string[]> {
  const dirs = dirIndex(projects)
  const gone: string[] = []
  let added: Uint8Array[] | undefined
  for (const [rel, bytes] of atBase) {
    // A manifest's directory may never have been a project; a config's was.
    if (bytes === null || !CONFIG_NAMES.has(path.posix.basename(rel))) continue
    // Under `.vx` no config made a project, at the base either.
    if (inVxDir(rel)) continue
    if (dirs.get(path.resolve(workspaceRoot, path.posix.dirname(rel))) !== undefined) continue
    if (await Bun.file(path.join(workspaceRoot, rel)).exists()) continue
    // Each config the base lacked, read once, only when one went.
    added ??= await Promise.all(
      [...atBase]
        .filter(([r, b]) => b === null && CONFIG_NAMES.has(path.posix.basename(r)))
        .map(([r]) => bytesOrNull(path.join(workspaceRoot, r))),
    ).then((all) => all.filter((b): b is Uint8Array => b !== null))
    if (added!.some((b) => Buffer.from(b).equals(bytes))) continue
    gone.push(rel)
  }
  return gone
}

/**
 * Each of `files` as `ref` has it, in one `git cat-file --batch`; null when
 * absent. `./` anchors paths to the workspace root.
 */
async function gitBlobsAt(
  workspaceRoot: string,
  ref: string,
  files: readonly string[],
): Promise<Map<string, Uint8Array | null>> {
  const blobs = new Map<string, Uint8Array | null>()
  // The batch reads one path per line; a name holding a newline asks alone.
  const batched: string[] = []
  for (const file of files) {
    if (file.includes('\n')) blobs.set(file, await gitBytesAt(workspaceRoot, ref, file))
    else batched.push(file)
  }
  if (batched.length === 0) return blobs
  const proc = spawnGit(
    ['cat-file', '--batch'],
    workspaceRoot,
    new TextEncoder().encode(batched.map((f) => `${ref}:./${f}\n`).join('')),
  )
  const [out, stderr, exit] = await Promise.all([
    new Response(proc.stdout).bytes(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  if (exit !== 0) {
    throw new UserError(
      `git cat-file --batch failed (exit ${exit}) in ${workspaceRoot}: ${stderr.trim() || 'no output'}. Run \`git fsck\` there to see why.`,
      'VX_E_GIT',
    )
  }
  let at = 0
  for (const file of batched) {
    const eol = out.indexOf(0x0a, at)
    if (eol === -1)
      throw new UserError(`git cat-file --batch ended before ${ref}:./${file}`, 'VX_E_GIT')
    const header = new TextDecoder().decode(out.subarray(at, eol))
    at = eol + 1
    // `<oid> <type> <size>`, or `<spec> missing` / `<spec> ambiguous`.
    const m = /^[0-9a-f]{40,64} (\w+) (\d+)$/.exec(header)
    if (m === null) {
      blobs.set(file, null)
      continue
    }
    const size = Number(m[2])
    blobs.set(file, m[1] === 'blob' ? out.slice(at, at + size) : null)
    at += size + 1
  }
  return blobs
}

/**
 * A root file's bytes at `ref`, or null. `./` anchors to the workspace root,
 * not the repository root.
 */
async function gitBytesAt(
  workspaceRoot: string,
  ref: string,
  file: string,
): Promise<Uint8Array | null> {
  const proc = spawnGit(['show', '--end-of-options', `${ref}:./${file}`], workspaceRoot)
  const [bytes, stderr, exit] = await Promise.all([
    new Response(proc.stdout).bytes(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  if (exit === 0) return bytes
  // "exists on disk but not in <ref>" and "path does not exist in <ref>"
  // are the file being absent at the ref; anything else is git failing.
  if (/does not exist in|exists on disk, but not in/.test(stderr)) return null
  throw new UserError(
    `git show ${ref}:./${file} failed (exit ${exit}): ${stderr.trim() || 'no output'}. Run it in the workspace root to see why.`,
    'VX_E_GIT',
  )
}

async function bytesOrNull(file: string): Promise<Uint8Array | null> {
  const f = Bun.file(file)
  return (await f.exists()) ? await f.bytes() : null
}

interface IndexEntry {
  path: string
  mode: string
  oid: string
  /** Assume-unchanged or skip-worktree: git does not look at it on disk. */
  flagged: boolean
  skipWorktree: boolean
}

/**
 * The index's stage-0 entries, workspace-relative. `ls-files -v` prefixes
 * a tag: `S` skip-worktree, a lowercase letter assume-unchanged (`s` both).
 */
async function indexEntries(workspaceRoot: string): Promise<IndexEntry[]> {
  const out: IndexEntry[] = []
  for (const record of await gitPaths(workspaceRoot, ['ls-files', '-s', '-v', '-z'])) {
    const m = /^(\S) (\d+) ([0-9a-f]+) 0\t(.*)$/s.exec(record)
    if (m === null) continue
    const tag = m[1]!
    out.push({
      path: m[4]!,
      mode: m[2]!,
      oid: m[3]!,
      flagged: tag === 'S' || (tag >= 'a' && tag <= 'z'),
      skipWorktree: tag === 'S' || tag === 's',
    })
  }
  return out
}

/** No entry at `p`, under a parent that is now a file too (ENOTDIR). */
function absent(p: string): boolean {
  return lstatOrAbsent(p) === undefined
}

/**
 * Flagged paths whose disk side moved from the index: another blob, a link, or
 * a deleted assume-unchanged file. An absent skip-worktree file is a sparse
 * checkout's, which the key leaves out too.
 */
async function flaggedChanges(
  workspaceRoot: string,
  flagged: readonly string[],
  index: readonly IndexEntry[],
  changed: readonly string[],
  /** `core.autocrlf` converts (`gitConfigFacts`). */
  autocrlf: boolean,
): Promise<string[]> {
  const byPath = new Map(index.map((e) => [e.path, e]))
  const seen = new Set(changed)
  const out: string[] = []
  let hash: IndexEntry[] = []
  // A sparse checkout leaves out whole folders: one look a folder, not a file.
  const goneDirs = new Map<string, boolean>()
  const goneDir = (dir: string): boolean => {
    if (dir === '.') return false
    let gone = goneDirs.get(dir)
    if (gone === undefined) {
      gone = goneDir(path.dirname(dir)) || absent(path.join(workspaceRoot, dir))
      goneDirs.set(dir, gone)
    }
    return gone
  }
  for (const rel of flagged) {
    const entry = byPath.get(rel)
    if (entry === undefined || seen.has(rel)) continue
    // Synchronous: a sparse checkout flags its every absent file, and one
    // awaited stat each was 7 s per 100,000 (a loop of these, 0.15 s).
    if (goneDir(path.dirname(rel)) || absent(path.join(workspaceRoot, rel))) {
      if (!entry.skipWorktree) out.push(rel)
    } else if (entry.mode === '120000' || rel.includes('\n')) out.push(rel)
    else hash.push(entry)
  }
  const raw = await filtered(
    workspaceRoot,
    hash.map((e) => e.path),
    autocrlf,
  )
  for (const e of hash) if (raw.has(e.path)) out.push(e.path)
  if (raw.size > 0) hash = hash.filter((e) => !raw.has(e.path))
  if (hash.length === 0) return out
  // `--stdin-paths` hashes each file as `git add` would (its clean
  // filters), so an unchanged one names the index's blob.
  const proc = spawnGit(
    ['hash-object', '--stdin-paths'],
    workspaceRoot,
    hashPaths(
      workspaceRoot,
      hash.map((e) => e.path),
    ),
  )
  const [stdout, stderr, exit] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  if (exit !== 0) {
    throw new UserError(
      `git hash-object failed (exit ${exit}): ${stderr.trim() || 'no output'}. Check that this user can read the changed files.`,
      'VX_E_GIT',
    )
  }
  const oids = stdout.split('\n')
  hash.forEach((e, i) => {
    if (oids[i] !== e.oid) out.push(e.path)
  })
  return out
}

/** The workspace's links `link` passes through, itself left out, and where it ends, there or not: paths under `root`. */
async function linksOnTheWay(
  root: string,
  link: string,
  targets: Map<string, Promise<string | null>>,
): Promise<{ links: string[]; end: string | undefined }> {
  const out: string[] = []
  const under = (abs: string): string[] | null => {
    const rel = path.relative(root, abs).split(path.sep)
    return rel[0] === '..' || path.isAbsolute(rel[0]!) ? null : rel.filter((s) => s !== '')
  }
  let left = link.split('/')
  let at = root
  // Linux gives a path up after 40 links; so does this walk.
  for (let hops = 0; left.length > 0 && hops < 40;) {
    const next = path.join(at, left[0]!)
    left = left.slice(1)
    let asked = targets.get(next)
    if (asked === undefined) targets.set(next, (asked = readlink(next).catch(() => null)))
    const to = await asked
    if (to === null) {
      at = next
      continue
    }
    hops++
    const own = path.relative(root, next).split(path.sep).join('/')
    if (own !== link) out.push(own)
    const segs = under(path.resolve(path.dirname(next), to))
    if (segs === null) return { links: out, end: undefined }
    at = root
    left = [...segs, ...left]
  }
  return { links: out, end: path.relative(root, at).split(path.sep).join('/') }
}

/** Every folder above `p`, the root as `''`. */
function* foldersAbove(p: string): Generator<string> {
  for (let i = p.lastIndexOf('/'); i > 0; i = p.lastIndexOf('/', i - 1)) yield p.slice(0, i)
  yield ''
}

/**
 * The links whose target changed: a changed file or a directory holding one. A
 * target git cannot diff (outside the workspace, or ignored) changes every run,
 * since the key reads it anyway.
 */
async function linkedChanges(
  workspaceRoot: string,
  links: readonly string[],
  changed: readonly string[],
  /** Given each link to a directory. */
  dirs: Set<string>,
  /** Given each link to a file whose way there moved: it may have led to a folder. */
  led: Set<string>,
  /** `gitCaseArgs`, for the ignored listing. */
  caseArgs: readonly string[],
): Promise<string[]> {
  if (links.length === 0) return []
  const realRoot = await realpath(workspaceRoot).catch(() => workspaceRoot)
  const out: string[] = []
  const inside: Array<{ link: string; target: string; dir: boolean }> = []
  const moved = new Set(changed)
  const targets = new Map<string, Promise<string | null>>()
  for (const link of links) {
    let real: string
    let dir: boolean
    try {
      real = await realpath(path.join(workspaceRoot, link))
      dir = (await stat(real)).isDirectory()
    } catch (err) {
      // Leads nowhere: a change if what it led to went, a folder or link above
      // that with it, or a link on the way moved. It may have led to a folder.
      // A look the disk failed says nothing, so the link counts as changed,
      // never as untouched.
      const code = (err as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'ELOOP') out.push(link)
      else {
        const { links: way, end } = await linksOnTheWay(realRoot, link, targets)
        const gone =
          end !== undefined &&
          (moved.has(end) ||
            [...foldersAbove(end)].some((f) => moved.has(f)) ||
            changed.some((c) => c.startsWith(`${end}/`)))
        if (gone || way.some((l) => moved.has(l))) {
          dirs.add(link)
          out.push(link)
        }
      }
      continue
    }
    if (dir) dirs.add(link)
    // A link on the way there moved: the same path is another file now.
    if ((await linksOnTheWay(realRoot, link, targets)).links.some((l) => moved.has(l))) {
      out.push(link)
      if (!dir) led.add(link)
      continue
    }
    const rel = path.relative(realRoot, real)
    if (rel.startsWith('..') || path.isAbsolute(rel)) out.push(link)
    else inside.push({ link, target: rel.split(path.sep).join('/'), dir })
  }
  if (inside.length === 0) return out
  const named = inside.map((l) => l.target).filter((t) => t !== '')
  const ignored = await gitPaths(workspaceRoot, [
    ...caseArgs,
    'ls-files',
    '--others',
    '--ignored',
    '--exclude-standard',
    '--directory',
    '-z',
    '--',
    // A name is a path, never pathspec magic (`:x`, `*`).
    ...(named.length === inside.length ? named.map((n) => `:(literal)${n}`) : ['.']),
  ])
  // Ignored entries, a directory without its `/`, and the folders that hold one.
  const unseen = new Set(ignored.map((i) => i.replace(/\/$/, '')))
  const unseenIn = new Set([...unseen].flatMap((i) => [...foldersAbove(i)]))
  const changedAt = new Set<string>()
  const changedIn = new Set<string>()
  const mark = (p: string): void => {
    changedAt.add(p)
    for (const f of foldersAbove(p)) changedIn.add(f)
  }
  for (const p of [...changed, ...out]) mark(p)
  const hit = ({ target, dir }: { target: string; dir: boolean }): boolean =>
    changedAt.has(target) ||
    unseen.has(target) ||
    [...foldersAbove(target)].some((f) => unseen.has(f)) ||
    (dir && (changedIn.has(target) || unseenIn.has(target)))
  // A link found changed is a changed path itself: one to its folder is asked again.
  let left = inside
  for (let before = -1; before !== left.length;) {
    before = left.length
    left = left.filter((l) => {
      if (!hit(l)) return true
      // A file where a folder was: the diff names what the folder held.
      if (changedIn.has(l.target)) dirs.add(l.link)
      out.push(l.link)
      mark(l.link)
      return false
    })
  }
  return out
}

/**
 * Changed paths a glob must match as a directory: a tracked link to one, and
 * each of `maybe` that is now a link to no file.
 */
async function changedDirLinks(
  workspaceRoot: string,
  changed: readonly string[],
  dirs: ReadonlySet<string>,
  maybe: ReadonlySet<string>,
): Promise<Set<string>> {
  const out = new Set<string>()
  await Promise.all(
    changed.map(async (rel) => {
      if (dirs.has(rel)) out.add(rel)
      else if (
        maybe.has(rel) &&
        !rel.endsWith('/') &&
        (await noFileLink(path.join(workspaceRoot, rel)))
      ) {
        out.add(rel)
      }
    }),
  )
  return out
}

/**
 * Those of `links` that led to a folder at `base`, as its tree says. One it
 * can't follow (out of the repository, an ignored target) counts; so does one of
 * `led` it does not hold, a link git ignores.
 */
async function ledToFolder(
  workspaceRoot: string,
  base: string,
  links: readonly string[],
  led: ReadonlySet<string>,
): Promise<readonly string[]> {
  // The names go in a line each.
  const asked = links.filter((l) => !l.includes('\n'))
  if (asked.length === 0) return links
  const proc = spawnGit(
    ['cat-file', '--batch-check=%(objecttype)', '--follow-symlinks'],
    workspaceRoot,
    Buffer.from(asked.map((l) => `${base}:./${l}\n`).join('')),
  )
  const [text, exit] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
  // `symlink 6` and the like: where the link led is on a line of its own.
  const said = text
    .replace(/^((?:symlink|dangling|loop|notdir) \d+)\n.*$/gm, '$1')
    .split('\n')
    .slice(0, -1)
  if (exit !== 0 || said.length !== asked.length) return links
  const no = new Set(
    asked.filter((l, i) => said[i] === 'blob' || (said[i]!.endsWith(' missing') && !led.has(l))),
  )
  return links.filter((l) => !no.has(l))
}

/** A link now to anything but a file, or a path that is gone (a deleted link). */
async function noFileLink(abs: string): Promise<boolean> {
  try {
    if (!(await lstat(abs)).isSymbolicLink()) return false
  } catch {
    return true
  }
  return !(await stat(abs)
    .then((s) => s.isFile())
    .catch(() => false))
}

/** Run a NUL-separated path-listing git command from the workspace root. */
async function gitPaths(workspaceRoot: string, cmd: string[]): Promise<string[]> {
  // Reaches the `git status` a diff runs in each submodule, which wrote its index.
  const env = { ...originGitEnv(), GIT_OPTIONAL_LOCKS: '0' }
  const proc = spawnGit([...cmd], workspaceRoot, undefined, env)
  // `Response.text()` strips a leading U+FEFF, the first path's own.
  const stdout = new TextDecoder('utf-8', { ignoreBOM: true }).decode(
    await new Response(proc.stdout).bytes(),
  )
  const stderr = await new Response(proc.stderr).text()
  const exit = await proc.exited
  if (exit !== 0) {
    throw new UserError(
      `git ${cmd.find((a, i) => a !== '-c' && cmd[i - 1] !== '-c')} failed (exit ${exit}) in ${workspaceRoot}: ${stderr.trim() || 'no output'}. Run it there to see why.`,
      'VX_E_GIT',
    )
  }
  return stdout.split('\0').filter((s) => s.length > 0)
}

/**
 * `git diff --raw -z <base>`'s paths, plus those that are a symlink or gitlink
 * on either side. Records are `:<mode> <mode> <oid> <oid> <status>` then one
 * path.
 *
 * `diff.autoRefreshIndex=false`: a refreshing diff rewrites the index under
 * `index.lock`, ignoring `--no-optional-locks`, and a user's concurrent `git
 * commit` failed. Without it a stat-only change lists as modified (`statOnly`
 * drops it).
 */
async function gitDiffPaths(
  workspaceRoot: string,
  base: string,
  partial: Promise<boolean>,
  /** `core.autocrlf` converts (`gitConfigFacts`). */
  autocrlf: Promise<boolean>,
): Promise<{ paths: string[]; gitlinks: Map<string, string>; links: string[] }> {
  const diff = (...revs: string[]) =>
    gitPaths(workspaceRoot, [
      '-c',
      'diff.autoRefreshIndex=false',
      // The key reads the worktree mode under `core.fileMode=false` and trusts
      // no OID under a weakened stat (git-inputs.ts), so a file only git's full
      // stat calls dirty is hashed below.
      '-c',
      'core.fileMode=true',
      '-c',
      'core.trustctime=true',
      '-c',
      'core.checkStat=default',
      // A new file in a submodule: git asks the submodule's own status for it.
      '-c',
      'status.showUntrackedFiles=normal',
      'diff',
      '--no-renames',
      '--ignore-submodules=none',
      '--relative',
      '--raw',
      '--no-abbrev',
      '-z',
      '--end-of-options',
      ...revs,
    ])
  // A partial clone lacks the base's blobs, and `git diff <base>` fetched one
  // per stat-dirty file (git 2.43 crashed on the batch). Base tree against HEAD
  // reads no blob, HEAD against the working tree reads only local blobs; the
  // union over-selects only a file reverted to the base.
  const lists =
    (await partial) || fetchedInto.has(workspaceRoot)
      ? await Promise.all([diff(base, 'HEAD'), diff('HEAD')])
      : [await diff(base)]
  const paths: string[] = []
  /** Each to the commit the base holds. */
  const gitlinks = new Map<string, string>()
  const links: string[] = []
  const seen = new Set<string>()
  const unread: { rel: string; oid: string; link: boolean }[] = []
  for (const fields of lists) {
    for (let i = 0; i + 1 < fields.length; i += 2) {
      const rel = fields[i + 1]!
      if (seen.has(rel)) continue
      seen.add(rel)
      paths.push(rel)
      const head = fields[i]!
      if (head.startsWith('120000 ', 1) || head.startsWith('120000 ', 8)) links.push(rel)
      const [src, dst, oid, worktree, status] = head.slice(1).split(' ')
      if (src === '160000' || dst === '160000') gitlinks.set(rel, oid!)
      if (status === 'M' && src === dst && /^0+$/.test(worktree!) && src !== '160000')
        unread.push({ rel, oid: oid!, link: src === '120000' })
    }
  }
  if (unread.length === 0) return { paths, gitlinks, links }
  const same = await statOnly(workspaceRoot, unread, await autocrlf)
  return { paths: paths.filter((p) => !same.has(p)), gitlinks, links }
}

/**
 * `hash-object --stdin-paths` input. Absolute: it reads a relative path from the
 * repository root, not the cwd, so a workspace in a subfolder named no file, or
 * the root's file of that name.
 */
function hashPaths(workspaceRoot: string, rels: readonly string[]): Uint8Array {
  return new TextEncoder().encode(rels.map((r) => `${path.join(workspaceRoot, r)}\n`).join(''))
}

/**
 * Of the paths listed modified in the working tree, those still holding the
 * base's blob (hashed as `git add` would): only a stat changed.
 */
async function statOnly(
  workspaceRoot: string,
  unread: readonly { rel: string; oid: string; link: boolean }[],
  /** `core.autocrlf` converts (`gitConfigFacts`). */
  autocrlf: boolean,
): Promise<Set<string>> {
  const same = new Set<string>()
  let files: { rel: string; oid: string }[] = []
  for (const u of unread) {
    if (!u.link) {
      // `--stdin-paths` reads a line and unquotes a leading `"`; the
      // decoder replaced a byte that was not UTF-8. Such a path stays listed.
      if (!/[\n\uFFFD]/.test(u.rel) && !u.rel.startsWith('"')) files.push(u)
      continue
    }
    try {
      const target = await readlink(path.join(workspaceRoot, u.rel), 'buffer')
      const hasher = new Bun.CryptoHasher(u.oid.length === 64 ? 'sha256' : 'sha1')
      hasher.update(`blob ${target.length}\0`)
      hasher.update(target)
      if (hasher.digest('hex') === u.oid) same.add(u.rel)
    } catch {
      // not a link any more: a change
    }
  }
  const raw = await filtered(
    workspaceRoot,
    files.map((f) => f.rel),
    autocrlf,
  )
  if (raw.size > 0) files = files.filter((f) => !raw.has(f.rel))
  if (files.length === 0) return same
  const proc = spawnGit(
    ['hash-object', '--stdin-paths'],
    workspaceRoot,
    hashPaths(
      workspaceRoot,
      files.map((f) => f.rel),
    ),
  )
  const [out, exit] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
  if (exit !== 0) return same
  const oids = out.split('\n')
  files.forEach((f, i) => {
    if (oids[i] === f.oid) same.add(f.rel)
  })
  return same
}

/**
 * The first of `files` (above the workspace root) changed since `base` or
 * untracked: `--relative` diffs never list one.
 */
async function outsideChanged(
  workspaceRoot: string,
  base: string,
  files: readonly string[],
): Promise<string | undefined> {
  const realRoot = realpathOr(workspaceRoot)
  const top = spawnGitSync(['rev-parse', '--show-toplevel'], workspaceRoot)
  if (top.exitCode !== 0) return undefined
  const repo = realpathOr(new TextDecoder().decode(top.stdout).replace(/\n$/, ''))
  const rels = files.filter((f) => f.startsWith(repo + path.sep)).map((f) => relPosix(realRoot, f))
  if (rels.length === 0) return undefined
  const specs = rels.map((r) => `:(literal)${r}`)
  const [diffed, untracked] = await Promise.all([
    gitPaths(workspaceRoot, [
      '-c',
      'diff.autoRefreshIndex=false',
      'diff',
      '--no-renames',
      // Under the user's `diff.relative` git leaves out what is above this folder.
      '--no-relative',
      '--name-only',
      '-z',
      '--end-of-options',
      base,
      '--',
      ...specs,
    ]),
    gitPaths(workspaceRoot, ['ls-files', '--others', '--exclude-standard', '-z', '--', ...specs]),
  ])
  if (diffed.length > 0) return relPosix(realRoot, path.join(repo, diffed[0]!))
  return untracked[0]
}

/**
 * Of `rels`, the paths a clean filter can rewrite (`core.autocrlf` or a
 * converting attribute), as the key asks it (`dropFilteredOids`). `hash-object`
 * names the filtered blob while the key hashes raw bytes, and raw bytes equal
 * to the blob prove nothing under `eol=crlf`. So each is a change; a failed
 * `check-attr` names every path.
 */
async function filtered(
  workspaceRoot: string,
  rels: readonly string[],
  autocrlf: boolean,
): Promise<Set<string>> {
  if (rels.length === 0 || autocrlf) return new Set(rels)
  const proc = spawnGit(
    CHECK_ATTR,
    workspaceRoot,
    new TextEncoder().encode(rels.map((r) => `${r}\0`).join('')),
  )
  const [out, exit] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
  return exit === 0 ? parseCheckAttrOutput(out) : new Set(rels)
}

/**
 * Three config facts in one `git config`: `partial` (a promisor remote),
 * `ignoreCase`, and `autocrlf` (`true` or `input`).
 */
async function gitConfigFacts(
  workspaceRoot: string,
): Promise<{ partial: boolean; ignoreCase: boolean; autocrlf: boolean }> {
  const proc = spawnGit(
    [
      'config',
      '--get-regexp',
      String.raw`^(remote\..*\.promisor|extensions\.partialclone|core\.ignorecase|core\.autocrlf)$`,
    ],
    workspaceRoot,
  )
  const [out] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
  let partial = false
  let ignoreCase = false
  let autocrlf = false
  for (const l of out.split('\n')) {
    // A bare key (`[core] ignorecase`) is true, as git reads it.
    if (l.startsWith('core.ignorecase'))
      ignoreCase = /^core\.ignorecase( (true|yes|on|[-+]?0*[1-9]\d*[kmg]?))?$/i.test(l)
    else if (l.startsWith('core.autocrlf'))
      autocrlf = /^core\.autocrlf( (input|true|yes|on|[-+]?0*[1-9]\d*[kmg]?))?$/i.test(l)
    else if (l.startsWith('extensions.') || l.endsWith(' true')) partial = true
  }
  return { partial, ignoreCase, autocrlf }
}

/**
 * A bare `--affected`'s base: the merge base of HEAD and the base branch
 * (`origin/<baseBranch>`, else the local branch; its tip with no shared
 * history). On the base branch itself there is none: what a push to main
 * changed needs `--affected=<sha>`, and `HEAD~1` guessed wrong after
 * multi-commit pushes.
 */
export async function defaultAffectedBase(
  workspaceRoot: string,
  baseBranch: string | undefined,
  /** The verb's way to take every project instead: `vx show` has no `--all`. */
  instead = 'run --all (the cache skips what did not change)',
): Promise<string> {
  const found =
    (await baseBranchRef(workspaceRoot, baseBranch)) ??
    (await fetchBaseBranch(workspaceRoot, baseBranch))
  if (found === undefined) {
    const noHistory = noHistoryRefusal(workspaceRoot)
    if (noHistory !== undefined) throw noHistory
    const failed = fetchFailures.get(workspaceRoot)
    if (failed !== undefined) {
      throw new UserError(
        `--affected has no base here: fetching it from origin failed (${failed}): ` +
          `make origin reachable, or name the base: --affected=${baseHere(workspaceRoot, baseBranch)}`,
        'VX_E_AFFECTED_BASE',
      )
    }
    throw new UserError(
      `--affected has no base here: ${baseBranch === undefined ? 'no origin/HEAD, main or master' : `no ${baseBranch} or origin/${baseBranch}`} ` +
        `to compare with: set \`baseBranch\`, or name the base: --affected=${baseHere(workspaceRoot, baseBranch)}`,
      'VX_E_AFFECTED_BASE',
    )
  }
  // A detached HEAD (CI's checkout of a pushed commit) is on the base branch
  // when the branch holds it.
  if (!found.onIt && found.detached && (await isAncestor(workspaceRoot, 'HEAD', found.ref))) {
    found.onIt = true
  }
  if (found.onIt) {
    throw new UserError(
      `--affected has no default on the base branch (${found.branch}): ${instead}, or name the last good commit, --affected=<sha>`,
      'VX_E_AFFECTED_BASE',
    )
  }
  return found.ref
}

/**
 * Why a base cannot resolve before any ref is to blame: no work tree, or no
 * commit. Asked only after a failure.
 */
function noHistoryRefusal(workspaceRoot: string): UserError | undefined {
  const args = ['rev-parse', '--is-inside-work-tree']
  const tree = spawnGitSync(args, workspaceRoot, 'pipe')
  if (tree.exitCode !== 0) {
    const stderr = new TextDecoder().decode(tree.stderr).trim()
    return gitFailure(workspaceRoot, args.join(' '), tree.exitCode, stderr)
  }
  if (revParse(workspaceRoot, 'HEAD') === undefined) {
    return new UserError(
      '--affected has no base here: this repository has no commit yet. Commit first, or run without --affected.',
      'VX_E_AFFECTED_BASE',
    )
  }
  return undefined
}

/**
 * The base branch as a ref (`origin/<name>`, else local) and whether HEAD is on
 * it. The name: configured, else `origin/HEAD`'s, else `main`, else `master`.
 * Its spawns run concurrently.
 */
async function baseBranchRef(
  workspaceRoot: string,
  configured: string | undefined,
): Promise<{ ref: string; branch: string; onIt: boolean; detached: boolean } | undefined> {
  const text = async (args: string[]): Promise<string> => {
    const proc = spawnGit(args, workspaceRoot)
    const [out, exit] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
    return exit === 0 ? out.trim() : ''
  }
  const names = configured === undefined ? ['main', 'master'] : [configured]
  const [remoteHead, refs, head] = await Promise.all([
    configured === undefined
      ? text(['symbolic-ref', '--short', '-q', 'refs/remotes/origin/HEAD'])
      : Promise.resolve(''),
    text([
      'for-each-ref',
      '--format=%(refname:short)%0a%(symref:short)',
      '--end-of-options',
      // By name: git checks every branch of `refs/remotes/origin` for a clash.
      // `HEAD` is listed only where the branch it names is there.
      ...(configured === undefined ? ['refs/remotes/origin/HEAD'] : []),
      ...names.flatMap((n) => [`refs/remotes/origin/${n}`, `refs/heads/${n}`]),
    ]),
    text(['symbolic-ref', '--short', '-q', 'HEAD']).then(
      async (h) => h || (await rebasing(workspaceRoot, text)),
    ),
  ])
  const have = new Set(refs.split('\n'))
  const at = (branch: string, ref: string) => ({
    ref,
    branch,
    onIt: head === branch,
    detached: head === '',
  })
  if (remoteHead.startsWith('origin/') && have.has(remoteHead)) {
    return at(remoteHead.slice('origin/'.length), remoteHead)
  }
  for (const n of names) if (have.has(`origin/${n}`)) return at(n, `origin/${n}`)
  for (const n of names) if (have.has(n)) return at(n, n)
  return undefined
}

/**
 * The branch a rebase in progress replays, or `''`: a stopped rebase leaves
 * HEAD detached, and that HEAD is the rebased branch's. Asked only when
 * detached; `--git-path` finds a linked worktree's git dir.
 */
async function rebasing(
  workspaceRoot: string,
  text: (args: string[]) => Promise<string>,
): Promise<string> {
  const paths = await text([
    'rev-parse',
    '--git-path',
    'rebase-merge/head-name',
    '--git-path',
    'rebase-apply/head-name',
  ])
  for (const p of paths.split('\n')) {
    if (p === '') continue
    const name = await readFile(path.resolve(workspaceRoot, p), 'utf8').catch(() => '')
    if (name.startsWith('refs/heads/')) return name.trim().slice('refs/heads/'.length)
  }
  return ''
}

/**
 * The base `ref` names when it is HEAD's commit and HEAD is that branch (or
 * detached): a base that is HEAD marks nothing (a single-branch clone whose
 * `origin/HEAD` is the branch under test). Another branch on the same commit
 * has only not moved.
 */
export function headBase(workspaceRoot: string, ref: string): string | undefined {
  const head = revParse(workspaceRoot, 'HEAD')
  const base = HEAD_RANGE.exec(ref)?.[1] ?? ref
  if (head === undefined || head !== revParse(workspaceRoot, base)) return undefined
  if (base === 'HEAD') return base
  const proc = spawnGitSync(['symbolic-ref', '--short', '-q', 'HEAD'], workspaceRoot, 'ignore')
  const branch = new TextDecoder().decode(proc.stdout).trim()
  return branch === '' || base === branch || base.endsWith(`/${branch}`) ? base : undefined
}

/** The commit `ref` names, or undefined when it does not resolve here. */
function revParse(workspaceRoot: string, ref: string): string | undefined {
  const proc = spawnGitSync(
    ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`],
    workspaceRoot,
    'ignore',
  )
  const sha = new TextDecoder().decode(proc.stdout).trim()
  if (proc.exitCode !== 0 || sha.length === 0) return undefined
  resolvedRefs.set(`${workspaceRoot}\0${ref}`, sha)
  return sha
}

/**
 * Refs `revParse` resolved, by workspace: `verifyRef` asked again with a
 * synchronous ~3.5 ms spawn. A ref is fixed for a run.
 */
const resolvedRefs = new Map<string, string>()

/** A ref that names an ancestor of HEAD by its own spelling (`HEAD~1`, `HEAD^`). */
const HEAD_ANCESTOR = /^HEAD(?:~\d*|\^\d*)+$/

/**
 * `git merge-base <ref> HEAD`, or `ref` when they share no ancestor. A merge
 * base proves the ref resolves, so `verifyRef`'s spawn runs only when there is
 * none.
 */
async function mergeBase(workspaceRoot: string, ref: string): Promise<string> {
  // HEAD's own ancestor is its merge base with HEAD: the commit it names,
  // which the default base's search already resolved (`HEAD~1`).
  const known = HEAD_ANCESTOR.test(ref) ? resolvedRefs.get(`${workspaceRoot}\0${ref}`) : undefined
  if (known !== undefined) return known
  const sha = await mergeBaseWith(workspaceRoot, ref)
  if (sha !== undefined) return sha
  await verifyTreeRef(workspaceRoot, ref)
  // The ref is the base only for unrelated histories: a shallow clone may just
  // lack the commits between (fetch failed, past MAX_DEEPEN), and its tip
  // selected the base branch's changes.
  if (
    revParse(workspaceRoot, ref) !== undefined &&
    revParse(workspaceRoot, 'HEAD') !== undefined &&
    isShallow(workspaceRoot)
  ) {
    throw new UserError(
      `git ref "${ref}" has no merge base with HEAD in this shallow clone, ` +
        (hasOrigin(workspaceRoot)
          ? 'and origin did not give the history between them: fetch it (`git fetch --unshallow origin`).'
          : 'which has no origin remote: fetch the history between them (`git fetch --unshallow <url>`).'),
      'VX_E_AFFECTED_BASE',
    )
  }
  return ref
}

/**
 * `verifyRef`, then refuse `<rev>:<path>`: it names a subtree, whose paths miss
 * the prefix, so `develop:pkgs` selected nothing, green. A root tree
 * (`develop^{tree}`) diffs right.
 */
async function verifyTreeRef(workspaceRoot: string, ref: string): Promise<void> {
  await verifyRef(workspaceRoot, ref)
  const sub = /^([^:]*):(?!\/)(.+)$/s.exec(ref)
  if (sub !== null) {
    throw new UserError(
      `git ref "${ref}" names what is at ${sub[2]}, not a commit: vx diffs the whole ` +
        `workspace, so pass the commit alone ("${sub[1] || 'HEAD'}").`,
      'VX_E_AFFECTED_BASE',
    )
  }
}

/**
 * The merge base of `ref` and HEAD, or undefined. A shallow clone fetches what
 * it needs (`reachMergeBase`), so plugins reading base history ask this, not
 * `git merge-base`.
 */
export async function mergeBaseWith(
  workspaceRoot: string,
  ref: string,
): Promise<string | undefined> {
  const sha = await gitMergeBase(workspaceRoot, ref)
  if (sha !== undefined && !(await newerMayHide(workspaceRoot, ref, sha))) return sha
  return (await reachMergeBase(workspaceRoot, ref)) ?? sha
}

/**
 * Whether a merge base newer than `base` may lie behind a shallow clone's cut:
 * a commit of either side, past `base`, whose parents were not fetched. Git
 * then names the newest common ancestor it can see, and a branch cut from one
 * since merged was compared with a commit before both.
 */
async function newerMayHide(workspaceRoot: string, ref: string, base: string): Promise<boolean> {
  if (!mayBeShallow(workspaceRoot)) return false
  const cut = shallowCommits(workspaceRoot)
  if (cut.size === 0) return false
  // CI's merge of the branch into the base: the base is its own parent.
  const head = revParse(workspaceRoot, 'HEAD')
  if (head !== undefined && parentsOf(workspaceRoot, head).includes(base)) return false
  const proc = spawnGit(['rev-list', '--end-of-options', 'HEAD', ref, `^${base}`], workspaceRoot)
  const [out, exit] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
  return exit === 0 && out.split('\n').some((c) => cut.has(c))
}

/** False for a plain clone with no `shallow` file, read with no git. */
function mayBeShallow(workspaceRoot: string): boolean {
  const git = path.join(workspaceRoot, '.git')
  return !existsSync(path.join(git, 'HEAD')) || existsSync(path.join(git, 'shallow'))
}

/** The commits a shallow clone has without their parents. */
function shallowCommits(workspaceRoot: string): ReadonlySet<string> {
  const proc = spawnGitSync(['rev-parse', '--git-path', 'shallow'], workspaceRoot, 'ignore')
  const file = new TextDecoder().decode(proc.stdout).trim()
  if (proc.exitCode !== 0 || file === '') return new Set()
  try {
    const text = readFileSync(path.resolve(workspaceRoot, file), 'utf8')
    return new Set(text.split('\n').filter(Boolean))
  } catch {
    return new Set()
  }
}

/** Whether `commit` is `ref` or one of its ancestors. */
async function isAncestor(workspaceRoot: string, commit: string, ref: string): Promise<boolean> {
  const proc = spawnGit(
    ['merge-base', '--is-ancestor', '--end-of-options', commit, ref],
    workspaceRoot,
  )
  return (await proc.exited) === 0
}

async function gitMergeBase(workspaceRoot: string, ref: string): Promise<string | undefined> {
  const proc = spawnGit(['merge-base', '--end-of-options', ref, 'HEAD'], workspaceRoot)
  const [out, exit] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
  const sha = out.trim()
  return exit === 0 && sha.length > 0 ? sha : undefined
}

/**
 * A shallow clone (CI fetches one commit) lacks the base or the history to it:
 * fetch only what the merge base needs. The base's tip at depth 1, then both
 * tips deepened 1, 2, 4… until git finds it; commits and trees only. A PR merge
 * checkout has its base as HEAD's parent: one fetch. A whole clone of one
 * branch (GitLab) fetches the tip's history, so the merge base is there at
 * once. Undefined when present, with no origin, or on failure.
 */
async function reachMergeBase(workspaceRoot: string, ref: string): Promise<string | undefined> {
  if (!isShallow(workspaceRoot)) {
    if (HEAD_ANCESTOR.test(ref) || revParse(workspaceRoot, ref) !== undefined) return undefined
    const tip = await fetchTip(workspaceRoot, ref, false)
    return tip === undefined ? undefined : gitMergeBase(workspaceRoot, tip)
  }
  const head = revParse(workspaceRoot, 'HEAD')
  if (head === undefined) return undefined
  const ancestor = HEAD_ANCESTOR.test(ref)
  let tip = ancestor ? undefined : revParse(workspaceRoot, ref)
  if (tip === undefined && !ancestor) {
    tip = await fetchTip(workspaceRoot, ref, true)
    if (tip === undefined) return undefined
  }
  if (tip !== undefined && parentsOf(workspaceRoot, head).includes(tip)) return tip
  // The best yet: taken when origin gives no more.
  let older: string | undefined
  for (let depth = 1; depth <= MAX_DEEPEN; depth *= 2) {
    const tips = tip === undefined ? [head] : [head, tip]
    if (!(await fetchOrigin(workspaceRoot, [`--deepen=${depth}`, ...tips]))) return older
    // `HEAD~2` is its own merge base with HEAD, once the history has it.
    if (ancestor) {
      const at = revParse(workspaceRoot, ref)
      if (at !== undefined) return at
    } else {
      const found = await gitMergeBase(workspaceRoot, tip!)
      if (found !== undefined && !(await newerMayHide(workspaceRoot, tip!, found))) return found
      older = found ?? older
    }
    if (!isShallow(workspaceRoot)) return older
  }
  return older
}

/**
 * `ref`'s commit fetched from origin, or undefined: depth 1 into a shallow
 * clone, with history into a whole one (`--depth` would make it shallow).
 */
async function fetchTip(
  workspaceRoot: string,
  ref: string,
  shallow: boolean,
): Promise<string | undefined> {
  const spec = originSpec(ref)
  if (
    spec === undefined ||
    !(await fetchOrigin(workspaceRoot, shallow ? ['--depth=1', spec] : [spec]))
  ) {
    return undefined
  }
  return revParse(workspaceRoot, ref)
}

/**
 * The base of `<ref>..HEAD`: `ref` itself, fetched as the three-dot form
 * fetches its tip (CI's depth-1 checkout refused `origin/main..HEAD`).
 */
async function rangeBase(workspaceRoot: string, ref: string): Promise<string> {
  if (HEAD_ANCESTOR.test(ref)) return mergeBase(workspaceRoot, ref)
  if (revParse(workspaceRoot, ref) === undefined) {
    await fetchTip(workspaceRoot, ref, isShallow(workspaceRoot))
  }
  await verifyTreeRef(workspaceRoot, ref)
  return ref
}

/** The clones `fetchOrigin` fetched into, so made partial: `gitConfigFacts` may have answered first. */
const fetchedInto = new Set<string>()

/** Why a fetch from origin (or asking origin its default branch) failed, by workspace: git's first line. */
const fetchFailures = new Map<string, string>()

/** Deepening stops here (2,047 commits on each side): past it, the base is the user's to fetch. */
const MAX_DEEPEN = 1024

/** This clone's local branches, up to six, for a refusal to name: '' for none. */
function localBranches(workspaceRoot: string): string {
  const proc = spawnGitSync(
    ['for-each-ref', '--format=%(refname:short)', 'refs/heads'],
    workspaceRoot,
    'ignore',
  )
  if (proc.exitCode !== 0) return ''
  const names = new TextDecoder().decode(proc.stdout).split('\n').filter(Boolean).sort()
  return names.length > 6
    ? `${names.slice(0, 6).join(', ')} and ${names.length - 6} more`
    : names.join(', ')
}

/** `origin/<name>` (else another remote's) when a remote-tracking ref of that branch is here. */
function trackingRef(workspaceRoot: string, name: string): string | undefined {
  if (!/^[^\s~^:?*[\\@{]+$/.test(name) || name.startsWith('refs/')) return undefined
  const proc = spawnGitSync(
    ['for-each-ref', '--format=%(refname:short)', '--end-of-options', `refs/remotes/*/${name}`],
    workspaceRoot,
    'ignore',
  )
  if (proc.exitCode !== 0) return undefined
  const refs = new TextDecoder().decode(proc.stdout).split('\n').filter(Boolean)
  return refs.find((r) => r === `origin/${name}`) ?? refs[0]
}

/** A base this clone has, for a refusal to name: its remote may not be called origin. */
function baseHere(workspaceRoot: string, configured: string | undefined): string {
  for (const name of configured === undefined ? ['main', 'master'] : [configured]) {
    const ref = trackingRef(workspaceRoot, name)
    if (ref !== undefined) return ref
  }
  return 'origin/main'
}

function isShallow(workspaceRoot: string): boolean {
  const proc = spawnGitSync(['rev-parse', '--is-shallow-repository'], workspaceRoot, 'ignore')
  return new TextDecoder().decode(proc.stdout).trim() === 'true'
}

/**
 * Whether origin has a URL. Not `git remote get-url`, which names a URL for a
 * `[remote "origin"]` of promisor keys alone.
 */
function hasOrigin(workspaceRoot: string): boolean {
  return (
    spawnGitSync(['config', '--get', 'remote.origin.url'], workspaceRoot, 'ignore').exitCode === 0
  )
}

/** The parents a commit names, even where a shallow clone cut them off. */
function parentsOf(workspaceRoot: string, sha: string): string[] {
  const proc = spawnGitSync(
    ['cat-file', '--end-of-options', 'commit', sha],
    workspaceRoot,
    'ignore',
  )
  const out: string[] = []
  for (const line of new TextDecoder().decode(proc.stdout).split('\n')) {
    if (line === '') break
    if (line.startsWith('parent ')) out.push(line.slice('parent '.length))
  }
  return out
}

/**
 * What to ask origin for: a commit id as is, `origin/<branch>` into its
 * tracking ref, another plain name as a tag (`--no-tags` fetched none). An
 * expression (`v1~2`) only this clone knows.
 */
function originSpec(ref: string): string | undefined {
  if (/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(ref)) return ref
  const branch = /^(?:refs\/remotes\/)?origin\/(.+)$/s.exec(ref)?.[1]
  if (branch !== undefined) {
    return branch === 'HEAD' ? undefined : `+refs/heads/${branch}:refs/remotes/origin/${branch}`
  }
  const tag = /^(?:refs\/tags\/)?([^\s~^:?*[\\@{]+)$/.exec(ref)?.[1]
  if (tag === undefined || tag === 'HEAD' || tag.startsWith('refs/')) return undefined
  return `+refs/tags/${tag}:refs/tags/${tag}`
}

/**
 * A clone with no base branch at all: fetch it from origin, depth 1 into a
 * shallow clone, with the history the merge base needs into a whole one.
 */
async function fetchBaseBranch(
  workspaceRoot: string,
  configured: string | undefined,
): Promise<{ ref: string; branch: string; onIt: boolean; detached: boolean } | undefined> {
  if (!hasOrigin(workspaceRoot)) return undefined
  const branch = configured ?? (await originDefaultBranch(workspaceRoot))
  if (branch === undefined) return undefined
  const spec = `+refs/heads/${branch}:refs/remotes/origin/${branch}`
  const depth = isShallow(workspaceRoot) ? ['--depth=1'] : []
  if (!(await fetchOrigin(workspaceRoot, [...depth, spec]))) return undefined
  const proc = spawnGitSync(['symbolic-ref', '--short', '-q', 'HEAD'], workspaceRoot, 'ignore')
  const head = new TextDecoder().decode(proc.stdout).trim()
  return { ref: `origin/${branch}`, branch, onIt: head === branch, detached: head === '' }
}

/** The branch origin's HEAD names, asked of origin (a one-commit checkout has no `origin/HEAD`). */
async function originDefaultBranch(workspaceRoot: string): Promise<string | undefined> {
  const proc = spawnGit(['ls-remote', '--symref', 'origin', 'HEAD'], workspaceRoot)
  const out = new Response(proc.stdout).text()
  const { err, exit } = await askOrigin(proc, 'asking origin for its default branch')
  if (exit !== 0) {
    noteFetchFailure(workspaceRoot, err)
    return undefined
  }
  return /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(await out)?.[1]
}

/**
 * `git fetch` from origin without blobs: the diff names paths, and a claimed
 * lockfile at the base is fetched on demand. Never prompts; false on failure.
 */
async function fetchOrigin(workspaceRoot: string, args: string[]): Promise<boolean> {
  // Another vx (or the user's git) fetching into this clone at once: git
  // refuses the second at its lock, and the first may bring what is needed.
  return whileLocked(
    () => fetchOnce(workspaceRoot, args),
    () => fetchFailures.get(workspaceRoot) ?? '',
  )
}

async function fetchOnce(workspaceRoot: string, args: string[]): Promise<boolean> {
  // With no origin the fetch fails, yet first writes a promisor
  // `[remote "origin"]` into the user's config.
  if (!hasOrigin(workspaceRoot)) return false
  let proc
  try {
    proc = Bun.spawn({
      cmd: [
        executablePath('git'),
        'fetch',
        // Its lines show that origin still answers (`askOrigin`).
        '--progress',
        '--no-tags',
        '--no-recurse-submodules',
        // Git saves a filter in the clone's config, so a whole clone was left
        // a partial one, every later `git pull` without its files' contents.
        ...(isShallow(workspaceRoot) ? ['--filter=blob:none'] : []),
        'origin',
        ...args,
      ],
      env: originGitEnv(),
      cwd: workspaceRoot,
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'pipe',
    })
  } catch (err) {
    if (isSpawnRefused(err)) throw gitSpawnRefusal(workspaceRoot, err)
    throw err
  }
  fetchedInto.add(workspaceRoot)
  const { err, exit } = await askOrigin(
    proc,
    `fetching ${args.at(-1)!.replace(/^\+?(?:refs\/heads\/)?|:.*$/g, '')} from origin`,
  )
  if (exit === 0) fetchFailures.delete(workspaceRoot)
  else noteFetchFailure(workspaceRoot, err)
  return exit === 0
}

function noteFetchFailure(workspaceRoot: string, stderr: string): void {
  const lines = stderr
    .split(/[\r\n]/)
    .map((l) => l.trim())
    // What the server says of its progress is no reason.
    .filter((l) => l.length > 0 && !/^remote: .*(?:\d%|done\.$)/.test(l))
  // git's refusal, not a warning before it: an origin that takes no filter
  // warns `filtering not recognized by server, ignoring`, then refuses.
  const line = (
    lines.find((l) => /^(fatal|error): /.test(l)) ??
    lines.find((l) => !l.startsWith('warning: ')) ??
    lines[0]
  )?.replace(/^(fatal|error): /, '')
  fetchFailures.set(workspaceRoot, line ?? 'git gave no reason')
}

async function verifyRef(workspaceRoot: string, ref: string): Promise<void> {
  if (resolvedRefs.has(`${workspaceRoot}\0${ref}`)) return
  // A full commit id resolves whether or not its object is here, and the diff
  // then failed with git's dump. `^{object}` asks for the object.
  const proc = spawnGitSync(
    [
      'rev-parse',
      '--verify',
      '--quiet',
      '--end-of-options',
      ref.includes(':') ? ref : `${ref}^{object}`,
    ],
    workspaceRoot,
    'pipe',
  )
  if (proc.exitCode === 0) return
  // `--verify --quiet` exits 1 for no such ref and 128 when git cannot run here
  // (no repo, corruption, permissions): only exit 1 gets the ref message, or
  // you hunt a branch name when the repo is the fault.
  const stderr = new TextDecoder().decode(proc.stderr).trim()
  if (proc.exitCode !== 1) {
    const noHistory = noHistoryRefusal(workspaceRoot)
    if (noHistory !== undefined) throw noHistory
    // `--quiet` also silences a ref git refused in its own words (a reflog
    // entry the log lacks, `main@{9}`: exit 128): ask again to say why.
    if (stderr.length === 0) {
      const loud = spawnGitSync(
        ['rev-parse', '--verify', '--end-of-options', ref],
        workspaceRoot,
        'pipe',
      )
      const why = new TextDecoder()
        .decode(loud.stderr)
        .trim()
        .replace(/^fatal: /, '')
      if (loud.exitCode !== 0 && why.length > 0) {
        throw new UserError(
          `git ref "${ref}" did not resolve: ${why.replace(/\.?$/, '.')}`,
          'VX_E_AFFECTED_BASE',
        )
      }
    }
    throw new UserError(
      `git rev-parse failed (exit ${proc.exitCode}) in ${workspaceRoot}: ${stderr || 'no output'}. ` +
        `Run \`git rev-parse ${ref}\` there to see why.`,
      'VX_E_GIT',
    )
  }
  // `main` where CI's checkout made only `origin/main`: "pass a branch you
  // have locally" left it out, and the fetch asked origin for a tag.
  const tracking = trackingRef(workspaceRoot, ref)
  if (tracking !== undefined)
    throw new UserError(
      `git ref "${ref}" did not resolve: did you mean ${tracking}?`,
      'VX_E_AFFECTED_BASE',
    )
  // A base origin could not give (`reachMergeBase`): no origin, no
  // network, a name only another clone has.
  const failed = fetchFailures.get(workspaceRoot)
  const shallow = isShallow(workspaceRoot)
  const have = shallow ? '' : localBranches(workspaceRoot)
  throw new UserError(
    `git ref "${ref}" did not resolve. Pass a branch or commit you have locally${have === '' ? '' : `: ${have}`}.` +
      (!shallow
        ? failed === undefined
          ? ''
          : ` Fetching it from origin failed: ${failed.replace(/\.?$/, '.')}`
        : hasOrigin(workspaceRoot)
          ? ` This clone is shallow and ${failed === undefined ? 'origin did not give it' : `fetching it from origin failed (${failed})`}: ` +
            'fetch the base (`git fetch --depth=1 origin <base>`).'
          : ' This clone is shallow and has no origin remote: fetch the base from where it lives ' +
            '(`git fetch --depth=1 <url> <base>`), or add one (`git remote add origin <url>`).'),
    'VX_E_AFFECTED_BASE',
  )
}

function projectsContaining(
  workspaceRoot: string,
  changedRelPaths: readonly string[],
  /** The changed paths that are nested repositories (`nested` in `affectedChanges`). */
  nested: ReadonlySet<string>,
  /**
   * Directories that were projects at the base and are none now: a file that
   * went with one was never an input of the project above it.
   */
  left: ReadonlySet<string>,
  projects: readonly ProjectMeta[],
  realDirs: ReadonlyMap<string, string>,
  /** Told each owned path relative to its project, and the projects a nested repository holds whole. */
  on?: { path(name: string, rel: string, wsRel: string): void; repo(name: string): void },
): Set<string> {
  // Index projects by canonical dir, then walk each changed path's ancestors
  // bottom-up: the first hit is the deepest project. O(files · depth),
  // independent of project count.
  const dirToName = dirIndex(projects)
  // A member linked from elsewhere (`pkgs/b -> ../ext/b`) is indexed by its
  // link, but git reports files at their real place: index that too (one
  // realpath per member, `--affected` only).
  const realRoot = realpathOr(workspaceRoot)
  for (const p of projects) {
    const real = realDirs.get(p.dir) ?? p.dir
    const rel = path.relative(realRoot, real)
    if (rel.startsWith('..') || path.isAbsolute(rel)) continue
    dirToName.add(path.resolve(workspaceRoot, rel), p.name)
  }
  const owned = new Set<string>()
  for (const rel of changedRelPaths) {
    const repo = nested.has(rel)
    const at = path.resolve(workspaceRoot, rel)
    let dir = at
    for (;;) {
      const hit = dirToName.get(dir)
      if (hit !== undefined) {
        const { name } = hit
        owned.add(name)
        on?.path(name, relPosix(hit.dir, hit.dir === dir ? at : at.normalize('NFC')), rel)
        // The repository is the project itself: every file of it moved. One
        // inside it is a directory standing for its files (`path` marks it
        // so), asked of each task's globs as a link to one is.
        if (repo && dir === at) on?.repo(name)
        break
      }
      if (left.has(dir) && absent(at)) break
      const parent = path.dirname(dir)
      if (parent === dir) break // reached the filesystem root
      dir = parent
    }
    if (!repo) continue
    // A submodule that moved or is dirty, or an untracked embedded repository:
    // the outer repo sees one path, so every project under it is affected. Its
    // enumeration already keys those projects on their files (git-inputs.ts).
    const prefix = at + path.sep
    for (const [dir, name] of dirToName.entries()) {
      if (!dir.startsWith(prefix)) continue
      owned.add(name)
      on?.repo(name)
    }
  }
  return owned
}
