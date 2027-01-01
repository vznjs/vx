// Resolve declared inputs into what the key folds: input files (hashed) and
// `inputs.env` values (undefined when unset). `inputs.env` tracks the key;
// `exec.env` decides what reaches the child.
//
// File enumeration defers to git (git-inputs.ts), so every ignore rule applies;
// `inputs.files` globs filter that set. A git work tree is required.

import path from 'node:path'
import {
  chmodSync,
  type Dirent,
  type Stats,
  lstatSync,
  readFileSync,
  readlinkSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { readdir, rm, rmdir, unlink } from 'node:fs/promises'
import type { InputsConfig, TaskConfig } from '../config.js'
import {
  anyTaskGlob,
  appendTail,
  asTrees,
  beforeExit,
  braceAlternatives,
  createTail,
  ESSENTIAL_ENV,
  expandEnvNames,
  isExecutableMissing,
  isInstalledPath,
  isLiteralPattern,
  literalPath,
  lstatOrAbsent,
  normalizeGlob,
  outputExcluded,
  outputMatcher,
  ownEnv,
  POST_EXIT_DRAIN_MS,
  realpathOf,
  relPosix,
  restorableOutput,
  settleEach,
  shellArgv,
  slashBraceExpansions,
  splitNegations,
  staticPrefix,
  fixedStart,
  statOrAbsent,
  stripTrailingSlash,
  tailText,
  taskEnvSource,
  taskGlob,
  taskGlobOf,
  testTimerMs,
  thrownMessage,
  treeRoot,
  UserError,
  wholeSubtreePrefixes,
  withoutWorkspaceBins,
  writableUnder,
} from '../util/index.js'
import {
  GitFilesCache,
  listingEnv,
  relistedFilesDigest,
  lowerBoundOf,
  newFilesIgnoredIn,
  type GitLsResult,
  inOrder,
  listGitFiles,
  runGitLsFiles,
  listedDirs,
  sameNames,
  takenOf,
  startingWith,
  underHeads,
} from './git-inputs.js'
import { FILE_HASH_RACY_MS, racyWindowMs, removalStarted, stampGrainMs } from '../memo/index.js'

// vx's own files are never task inputs, or a re-lock would move every `**`
// reader's key. Relative to the project, so only where vx writes them: a
// project's own `src/.vx/` stays an input. `node_modules` is not listed: the
// enumeration drops untracked files under one, and a tracked one is a source.
const ALWAYS_IGNORE = [
  // A backstop: git never reports a path under `.git`, so this keeps a
  // repository's object store out of a key only if an enumeration ever stops
  // going through git.
  '.git/**',
  // vx's machine-local state; the workspace config beside it is a source.
  '.vx/cache/**',
  '.vx/projects.lock',
  // `vx lock`'s review copy: the config is keyed already.
  'vx.lock.json',
  // What `vx lock` and `vx init` write beside the lock: a re-lock must not
  // select every `**` reader under --affected.
  '.vx/.gitattributes',
  '.vx/.gitignore',
  // `vx lock`'s record of edges and digests: the key folds the digests through
  // `fingerprint`.
  '.vx/dependencies.lock',
  // Where restores stage (archive.ts): vx's own, never an input.
  '.vx/tmp/**',
  // The temps a lock write renames from: a killed write leaves one.
  '.vx/projects.lock.tmp-*',
  '.vx/dependencies.lock.tmp-*',
  'vx.lock.json.tmp-*',
]

/**
 * `ALWAYS_IGNORE` relative to the workspace root, for `inputs.workspaceFiles`,
 * whose globs cross into other projects.
 */
const WORKSPACE_ALWAYS_IGNORE = [...ALWAYS_IGNORE, '**/vx.lock.json', '**/vx.lock.json.tmp-*']

const DEFAULT_FILE_GLOBS: readonly string[] = ['**/*']

export interface ResolvedInputs {
  files: string[]
  /** What `files` was filtered from, for {@link addedInput}. */
  listings: InputListing[]
  envValues: Array<[name: string, value: string | undefined]>
  runtimeValues: Array<[command: string, output: string]>
  workspaceRuntimeValues: Array<[command: string, output: string]>
}

export interface ResolveInputsArgs {
  projectDir: string
  workspaceRoot: string
  envSource: NodeJS.ProcessEnv
  /**
   * `exec.env.define`: what the task sees over the host. An `inputs.env` name
   * it sets keys nothing of the host, and a PATH it sets is the probes' too.
   */
  define?: Readonly<Record<string, string>> | undefined
  inputs: InputsConfig | undefined
  /** Project-relative output globs to exclude from inputs. */
  ownOutputs: readonly string[]
  /**
   * Root-relative `outputs.workspaceFiles` to exclude from
   * `inputs.workspaceFiles`: a task cannot invalidate itself.
   */
  ownWorkspaceOutputs?: readonly string[]
  /** Absolute dirs of nested projects (cross-boundary isolation). */
  nestedProjectDirs: string[]
  /** Per-run memo of a project's `git ls-files`, asked once per task. */
  gitFilesCache?: GitFilesCache
  /**
   * Run-scoped memo of `inputs.runtime` answers by `projectDir + '\0' +
   * command`. Sound ONLY because every probe runs in one environment, never a
   * task's `exec.env` (`runRuntimeCommand`); threading the task env in would
   * have to widen this key.
   */
  runtimeCache?: Map<string, Promise<string>>
  /** Run-scoped memo of `inputs.workspaceRuntime`, by command alone. */
  workspaceRuntimeCache?: Map<string, Promise<string>>
  /**
   * How long this task waits for each probe's answer, and whose limit it is
   * (said after the failure): the task's timeout. Unset, it waits.
   */
  probeTimeout?: ProbeTimeout | undefined
  /** Told once per probe, when one gave no answer for `PROBE_NOTICE_MS`. */
  onProbeWait?: OnProbeWait | undefined
  /**
   * Answer this task's probes apart in both memos: they may read what its
   * upstream wrote this run. The task id.
   */
  runtimeScope?: string
  /** The task asking, so the run's end asks its probes again (`movedProbes`). */
  runtimeAsker?: string
  /**
   * Run-scoped memo of `inputs.workspaceFiles` by declaration, valid for one
   * enumeration snapshot: a Turbo-mapped workspace gives every task the same
   * `globalDependencies` (930 ms of a 3.0 s no-op, unmemoized).
   */
  workspaceFilesCache?: WorkspaceFilesCache
  /** Per-run memo for `inputs.files`; see `ProjectFilesCache`. */
  projectFilesCache?: ProjectFilesCache
  /** Resolve no files: the caller folds them from a `filesToken` memo. */
  skipFiles?: boolean
}

export type WorkspaceFilesCache = Map<
  string,
  { snapshot: readonly string[]; result: Promise<string[]> }
>

/**
 * Per-run memo of `inputs.files` resolution by project and DECLARATION: tasks
 * of one project declaring the same inputs and outputs resolve alike. Reuse
 * needs the git snapshot to be the SAME ARRAY the entry was built from: a
 * mid-run re-enumeration replaces it, so a task whose inputs an earlier task
 * rewrote walks again.
 */
export type ProjectFilesCache = Map<
  string,
  { snapshot: readonly string[]; result: readonly string[] }
>

/** Per memoized result, the inputs its listing found absent (`InputListing.missing`). */
const absentFrom = new WeakMap<readonly string[], readonly string[]>()

/**
 * What a task's input files fold to is a function of this token when it is
 * git's records alone: the project's partition holds only files with a trusted
 * index OID, and the declaration reaches no gitignored path or workspace file.
 * Undefined when only resolving the files can say.
 */
export function filesToken(
  args: Pick<
    ResolveInputsArgs,
    | 'projectDir'
    | 'workspaceRoot'
    | 'inputs'
    | 'ownOutputs'
    | 'ownWorkspaceOutputs'
    | 'nestedProjectDirs'
    | 'gitFilesCache'
  >,
): string | undefined {
  const cache = args.gitFilesCache
  if (cache === undefined) return undefined
  const declared = workspaceFilesToken(args.workspaceRoot, args.inputs?.workspaceFiles, cache)
  if (declared === undefined) return undefined
  const committed = committedRootOutputs(args)
  const own = cache.trackedRecords(args.workspaceRoot, committed)
  if (own === undefined) return undefined
  const ws = own === '' ? declared : `${declared}\0own\0${own}`
  const plan = filesPlan(args.inputs?.files, args.ownOutputs)
  if (plan === null) {
    // Only workspace files: a project fold of none.
    return ws === ''
      ? undefined
      : `${args.workspaceRoot}\0${filesMemoKey(args.projectDir, { positive: [], negative: [] }, args.ownOutputs, args.ownWorkspaceOutputs ?? [], args.nestedProjectDirs)}\0-${ws}`
  }
  const snapshot =
    cache.snapshotFor(args.projectDir, plan.positiveGlobs, plan.isExcluded) ??
    projectListing(args.projectDir, args.workspaceRoot, cache).files
  const digest = cache.filesDigest(args.projectDir, snapshot)
  if (digest === undefined) return undefined
  // An optional file or folder the project lacks: named by its own state, as
  // `workspaceFilesToken` does.
  const unlisted = ignoredReach(plan, snapshot, { dir: args.projectDir, cache })
  const beside = unlisted.length === 0 ? '' : cache.unlistedRecords(args.projectDir, unlisted)
  if (beside === undefined) return undefined
  return `${args.workspaceRoot}\0${filesMemoKey(args.projectDir, plan, args.ownOutputs, args.ownWorkspaceOutputs ?? [], args.nestedProjectDirs)}\0${digest}${beside === '' ? '' : `${BESIDE}${beside}`}${ws}`
}

/** Opens the paths of a {@link filesToken} that git lists nothing for, each read from disk now. */
const BESIDE = '\0beside\0'

/** Whether `token` names such a path: every other part is the run's memory of git's answer. */
export const readsDisk = (token: string): boolean => token.includes(BESIDE)

/**
 * The `workspaceFiles` half of {@link filesToken}: '' for none, undefined when
 * git cannot vouch for what it lists, else the declaration and a digest of
 * every workspace path its globs may take in. A path git answers nothing for
 * (`ignoredReach`: an optional or ignored `.env`) is named by its own state.
 */
function workspaceFilesToken(
  workspaceRoot: string,
  declared: readonly string[] | undefined,
  cache: GitFilesCache,
): string | undefined {
  const plan = wsPlanOf(declared)
  if (plan === undefined) return ''
  const { key } = plan
  const snapshot = workspaceSnapshot(workspaceRoot, plan.globs, plan.heads, cache).files
  const unlisted = ignoredReach(plan.reach, snapshot, { dir: workspaceRoot, cache })
  const beside = unlisted.length === 0 ? '' : cache.unlistedRecords(workspaceRoot, unlisted)
  if (beside === undefined) return undefined
  const digest = cache.declarationDigest(
    workspaceRoot,
    snapshot,
    key,
    plan.takes,
    plan.scan,
    plan.names,
  )
  return digest === undefined
    ? undefined
    : `\0ws\0${key}\0${digest}${beside === '' ? '' : `${BESIDE}${beside}`}`
}

interface WsPlan {
  key: string
  globs: Bun.Glob[]
  reach: ReturnType<typeof reachOf>
  takes: (rel: string) => boolean
  /** Of those, the ones a glob matches itself: any other is taken only for what may be behind it, were it a link. */
  names: (rel: string) => boolean
  heads: string[] | undefined
  /** Where a path it takes can be (`scanPrefixes`), or null: anywhere. */
  scan: string[] | null
}

const wsPlans = new Map<string, WsPlan>()
/** By the positive entries alone: lists that differ in a `!` take the same paths (`takenOf`). */
const wsMatches = new Map<string, Pick<WsPlan, 'takes' | 'names'>>()
const wsPlanOfList = new WeakMap<readonly string[], WsPlan>()

/** A `workspaceFiles` list, compiled once; undefined for one with no positive entry, which lists nothing. */
function wsPlanOf(declared: readonly string[] | undefined): WsPlan | undefined {
  if (declared === undefined || declared.length === 0) return undefined
  const known = wsPlanOfList.get(declared)
  if (known !== undefined) return known
  const key = JSON.stringify(declared)
  const positive = declared.filter((e) => !e.startsWith('!'))
  let plan = wsPlans.get(key)
  if (plan === undefined && positive.length > 0) {
    const named = JSON.stringify(positive)
    let match = wsMatches.get(named)
    if (match === undefined) {
      const names = throughLinks(positive, anyTaskGlob(asTrees(positive)))
      const mayHold = mayHoldMatch(positive)
      wsMatches.set(named, (match = { names, takes: (rel) => names(rel) || mayHold(rel) }))
    }
    plan = {
      key,
      globs: asTrees(positive).map(globFor),
      reach: reachOf(positive),
      ...match,
      heads: headsOf(positive),
      scan: scanPrefixes(positive, []),
    }
  }
  if (plan !== undefined) {
    wsPlans.set(key, plan)
    wsPlanOfList.set(declared, plan)
  }
  return plan
}

/**
 * Each entry's fixed head: every path it takes in lies at, under or above one.
 * Undefined for a leading `**`.
 */
function headsOf(positive: readonly string[]): string[] | undefined {
  const heads: string[] = []
  for (const glob of asTrees(positive.flatMap(braceAlternatives))) {
    const fixed = isLiteralPattern(glob) ? normalizeGlob(glob) : staticPrefix(glob)
    const head = fixed.replace(/\/+$/, '')
    // An escape names a character the path spells bare: walked whole.
    if (
      head === '' ||
      head === '.' ||
      head === '..' ||
      head.startsWith('../') ||
      head.includes('\\') ||
      path.isAbsolute(head)
    )
      return undefined
    heads.push(head)
  }
  return heads
}

/**
 * Whether one of `declared`, each a task's `workspaceFiles`, may read a file
 * at, under or above a folder (absolute). Asked of every root output: with
 * one build reading `tsconfig.base.json`, each write into `dist/<name>` had
 * vx look at every input of every build again. A link may lead anywhere, so
 * with one among those files the answer is yes.
 */
export function workspaceReadsAt(
  root: string,
  declared: Iterable<readonly string[]>,
  cache: GitFilesCache,
): (dir: string) => boolean {
  let read: readonly string[] | undefined
  let asked = false
  const answers = new Map<string, boolean>()
  return (dir) => {
    if (!asked) {
      asked = true
      read = plainHeads(root, declared, cache)
    }
    if (read === undefined) return true
    let answer = answers.get(dir)
    if (answer === undefined) {
      const at = realOrSame(dir)
      const within = (a: string, b: string): boolean => a === b || a.startsWith(b + path.sep)
      answer = read.some((h) => within(h, at) || within(at, h))
      answers.set(dir, answer)
    }
    return answer
  }
}

/** `p` past the links on its way, whether it is there yet or not. */
function realOrSame(p: string): string {
  if (lstatOrAbsent(p) !== undefined) {
    try {
      return realpathOf(p)
    } catch {
      return p
    }
  }
  const up = path.dirname(p)
  return up === p ? p : path.join(realOrSame(up), path.basename(p))
}

/** Each declaration's fixed heads, absolute; undefined where one has none or a link lies among its files. */
function plainHeads(
  root: string,
  declared: Iterable<readonly string[]>,
  cache: GitFilesCache,
): string[] | undefined {
  const heads = new Set<string>()
  for (const list of declared) {
    const plan = wsPlanOf(list)
    if (plan === undefined) continue
    if (plan.heads === undefined) return undefined
    for (const h of plan.heads) heads.add(h)
  }
  const listed = cache.get(root)
  if (listed === undefined) return undefined
  const files = underHeads(listed, [...heads])
  if (files.length > 2_000) return undefined
  for (const rel of [...files, ...heads])
    if (lstatOrAbsent(path.join(root, rel))?.isSymbolicLink() === true) return undefined
  return [...heads].map((h) => realOrSame(path.join(root, h)))
}

/** The files git tracks that a task's `outputs.workspaceFiles` take, absolute and sorted. */
function committedRootOutputs(
  args: Pick<ResolveInputsArgs, 'workspaceRoot' | 'ownWorkspaceOutputs' | 'gitFilesCache'>,
): readonly string[] {
  const outputs = args.ownWorkspaceOutputs ?? []
  if (outputs.length === 0) return []
  // Compiled for the first tracked file there: most root outputs hold none.
  let takes: ((rel: string) => boolean) | undefined
  let never: ((rel: string) => boolean) | undefined
  return (args.gitFilesCache ?? new GitFilesCache()).trackedUnder(
    args.workspaceRoot,
    headsOf(splitNegations(outputs).positive),
    JSON.stringify(outputs),
    (rel) =>
      (takes ??= outputMatcher(outputs))(rel) &&
      !(never ??= outputExcluded(outputs, 'workspace'))(rel),
  )
}

/** Where each task's `outputs.workspaceFiles` may lie, root-relative; undefined for anywhere. */
export function rootOutputHeads(tasks: Iterable<TaskConfig>): string[] | undefined {
  const heads = new Set<string>()
  for (const { outputs } of tasks) {
    const files = outputs?.workspaceFiles ?? []
    if (files.length === 0) continue
    const own = headsOf(splitNegations(files).positive)
    if (own === undefined) return undefined
    for (const h of own) heads.add(h)
  }
  return [...heads]
}

/**
 * The folders under the root outputs of `tasks` that hold a `package.json` git
 * tracks and that the workspace's package list names (`members`), with or
 * without a `vx.config`: a `node_modules` there is installed. A build's folder
 * may hold a committed `package.json` too, but no install fills it. Left
 * out too: one at or below a folder whose `node_modules` git tracks, a
 * committed build's.
 */
export function committedPackages(
  tasks: Iterable<TaskConfig>,
  workspaceRoot: string,
  git: GitFilesCache,
  members: (root: string) => (dir: string) => boolean,
): string[] {
  const heads = rootOutputHeads(tasks)
  if (heads?.length === 0) return []
  const found = git.trackedUnder(
    workspaceRoot,
    heads,
    `packages\0${heads?.join('\0') ?? ''}`,
    (rel) => rel.endsWith('/package.json') || rel.includes('/node_modules/'),
  )
  const rels = found.map((f) => relPosix(workspaceRoot, f))
  if (rels.length === 0) return []
  const member = members(workspaceRoot)
  const built = new Set<string>()
  for (const rel of rels) {
    const at = rel.indexOf('/node_modules/')
    if (at !== -1) built.add(rel.slice(0, at))
  }
  return rels.flatMap((rel) => {
    if (rel.includes('/node_modules/')) return []
    const dir = rel.slice(0, -'/package.json'.length)
    if (!member(dir)) return []
    for (let at = dir; at !== ''; at = at.slice(0, Math.max(0, at.lastIndexOf('/'))))
      if (built.has(at)) return []
    return [dir]
  })
}

/** Everything below the git snapshot that decides `resolveFiles`' result. */
function filesMemoKey(
  projectDir: string,
  plan: Pick<FilesPlan, 'positive' | 'negative'>,
  ownOutputs: readonly string[],
  ownWorkspaceOutputs: readonly string[],
  nestedProjectDirs: readonly string[],
): string {
  return `${projectDir}\0${plan.positive.join('\u0001')}\0${plan.negative.join('\u0001')}\0${ownOutputs.join('\u0001')}\0${ownWorkspaceOutputs.join('\u0001')}\0${nestedProjectDirs.join('\u0001')}`
}

export async function resolveInputs(args: ResolveInputsArgs): Promise<ResolvedInputs> {
  const projectRel =
    args.skipFiles === true
      ? ''
      : path.relative(args.workspaceRoot, args.projectDir).split(path.sep).join('/')
  const { files: projectFiles, listing } =
    args.skipFiles === true
      ? { files: [], listing: undefined }
      : await resolveFiles({
          projectDir: args.projectDir,
          workspaceRoot: args.workspaceRoot,
          files: args.inputs?.files,
          ownOutputs: args.ownOutputs,
          ownWorkspaceOutputs: args.ownWorkspaceOutputs ?? [],
          projectRel,
          nestedProjectDirs: args.nestedProjectDirs,
          ...(args.gitFilesCache !== undefined ? { gitFilesCache: args.gitFilesCache } : {}),
          ...(args.projectFilesCache !== undefined
            ? { projectFilesCache: args.projectFilesCache }
            : {}),
        })
  let files = projectFiles
  const listings = listing === undefined ? [] : [listing]
  const wsDecl = args.inputs?.workspaceFiles
  if (wsDecl !== undefined && wsDecl.length > 0 && args.skipFiles !== true) {
    const ws = resolveWorkspaceFiles({
      workspaceRoot: args.workspaceRoot,
      workspaceFiles: wsDecl,
      ownWorkspaceOutputs: args.ownWorkspaceOutputs ?? [],
      ownOutputs: args.ownOutputs,
      projectRel,
      ...(args.gitFilesCache !== undefined ? { gitFilesCache: args.gitFilesCache } : {}),
      ...(args.workspaceFilesCache !== undefined ? { memo: args.workspaceFilesCache } : {}),
    })
    if (ws !== undefined) listings.push(ws.listing)
    const wsFiles = ws === undefined ? [] : await ws.files
    // Dedupe: with the project at the workspace root, a path can arrive through
    // both lists and must fold once.
    if (wsFiles.length > 0) files = mergeSorted(projectFiles, wsFiles)
  }
  if ((args.ownWorkspaceOutputs?.length ?? 0) > 0 && args.skipFiles !== true) {
    // Under its root outputs a committed file is an input, as one under
    // `outputs.files` is: left out, a hit wrote the old bytes over a commit.
    const own = committedRootOutputs(args).filter((abs) => inputOnDisk(abs, args.gitFilesCache))
    if (own.length > 0) files = mergeSorted(files, own)
  }
  // A task declaring neither skips the fan-out.
  const runtimeDecl = args.inputs?.runtime ?? []
  const wsRuntimeDecl = args.inputs?.workspaceRuntime ?? []
  // A probe under a defined PATH answers for that PATH alone.
  const definedPath =
    args.define !== undefined && Object.hasOwn(args.define, 'PATH')
      ? args.define['PATH']
      : undefined
  const pathScope = definedPath === undefined ? '' : `\0PATH=${definedPath}\0`
  const [runtimeValues, workspaceRuntimeValues] =
    runtimeDecl.length === 0 && wsRuntimeDecl.length === 0
      ? [[], []]
      : await Promise.all([
          resolveRuntimeValues(
            runtimeDecl,
            args.projectDir,
            projectBinDirs(args.projectDir, args.workspaceRoot),
            args.workspaceRoot,
            args.runtimeCache,
            `${args.runtimeScope === undefined ? `${args.projectDir}\0` : `${args.projectDir}\0${args.runtimeScope}\0`}${pathScope}`,
            'runtime',
            definedPath,
            args.probeTimeout,
            args.runtimeAsker,
            args.onProbeWait,
          ),
          resolveRuntimeValues(
            wsRuntimeDecl,
            args.workspaceRoot,
            [path.join(args.workspaceRoot, 'node_modules', '.bin')],
            args.workspaceRoot,
            args.workspaceRuntimeCache,
            `${args.runtimeScope === undefined ? '' : `\0${args.runtimeScope}\0`}${pathScope}`,
            'workspaceRuntime',
            definedPath,
            args.probeTimeout,
            args.runtimeAsker,
            args.onProbeWait,
          ),
        ])
  return {
    files,
    listings,
    // A name define sets is the define's value, which the config already
    // keys: the host's value, or whether the host has it, the task never sees.
    envValues: resolveEnvValues(
      expandEnvNames(args.inputs?.env ?? []).filter(
        (n) => args.define === undefined || !Object.hasOwn(args.define, n),
      ),
      args.envSource,
    ),
    runtimeValues,
    workspaceRuntimeValues,
  }
}

/**
 * A project's files listed again, once a write dropped its partition or
 * moved a path its globs take: one `git ls-files` in the project, kept for
 * the key that follows. Its digest names each file as the enumeration's
 * does (`relist`), so a task after a write in its own project still
 * remembers its key (`filesToken`); a name that does not decode gives none.
 */
function projectListing(
  projectDir: string,
  workspaceRoot: string,
  cache: GitFilesCache | undefined,
): { files: readonly string[]; undecodable: ReadonlySet<string> } {
  const atMs = Date.now()
  const ls =
    standingListing(projectDir, cache) ??
    runGitLsFiles(projectDir, listingEnv(projectDir, workspaceRoot))
  return keepListing(projectDir, cache, ls, atMs)
}

/** Folders `standingListing` looks at before one `git ls-files` costs less. */
const STANDING_DIRS = 200

/**
 * The listing a command had dropped, when no name under `dir` came or went
 * since: then git would list the same. Undefined: ask git. A name moves its
 * folder's ctime, so an unmoved folder holds what it held; a moved one is read,
 * and stands when it holds its listed names and none but ignored ones beside
 * them. Below one that arrived whole (`mv new src/icons`) every folder is read:
 * a rename leaves their times. An uncached step before each package's build had git asked once per
 * package on every run.
 */
function standingListing(
  dir: string,
  cache: GitFilesCache | undefined,
): Pick<GitLsResult, 'files' | 'undecodable'> | undefined {
  const last = cache?.lastListed(dir)
  if (last === undefined || cache!.undecodableNames.size > 0) return undefined
  const known = listedDirs(last.files)
  if (known.size > STANDING_DIRS || !cache!.judgesAsAt(dir, last.atMs)) return undefined
  const base = `${dir}/`
  let names: Map<string, Set<string>> | undefined
  const ignored = (rel: string): boolean =>
    cache!.underIgnoredOutput(relPosix(cache!.top!, base + rel)) || cache!.knownIgnored(base + rel)
  // Beside listed files alone: what hides a name deeper may be a folder's rule.
  const learns = (rel: string): boolean =>
    known.has(rel.slice(0, Math.max(0, rel.lastIndexOf('/')))) && cache!.learnsIgnored(dir, rel)
  const pathOf = (rel: string): string => (rel === '' ? dir : base + rel)
  const isMoved = (rel: string): boolean => {
    const st = lstatOrAbsent(pathOf(rel))
    return st === undefined || !before(st.ctimeMs, last.atMs)
  }
  const arrivals = new Map<string, boolean>([['', false]])
  const arrived = (rel: string): boolean => {
    let is = arrivals.get(rel)
    if (is === undefined) {
      const slash = rel.lastIndexOf('/')
      const parent = slash < 0 ? '' : rel.slice(0, slash)
      is = arrived(parent) || (isMoved(rel) && isMoved(parent))
      arrivals.set(rel, is)
    }
    return is
  }
  const stack = [...known]
  try {
    for (let seen = 0; stack.length > 0; seen++) {
      if (seen > STANDING_DIRS) return undefined
      const rel = stack.pop()!
      const abs = pathOf(rel)
      const listed = known.has(rel)
      const st = lstatOrAbsent(abs)
      if (st?.isDirectory() !== true) return undefined
      // A repository below: its own index names its files.
      if (rel !== '' && lstatOrAbsent(`${abs}/.git`) !== undefined) return undefined
      const rules = lstatOrAbsent(`${abs}/.gitignore`)
      const came = arrived(rel)
      if (rules !== undefined && (came || !before(rules.ctimeMs, last.atMs))) return undefined
      const moved = came || !before(st.ctimeMs, last.atMs)
      // Its own rules hid it, and are gone.
      if (moved && rules === undefined && cache!.namedIgnored(`${abs}/.gitignore`)) return undefined
      const entries = moved ? readdirSync(abs, { withFileTypes: true }) : subdirsOf(abs, st.ctimeMs)
      const own = moved && listed ? (names ??= namesByDir(last.files)).get(rel) : undefined
      let held = 0
      for (const e of entries) {
        const at = rel === '' ? e.name : `${rel}/${e.name}`
        if (own?.has(e.name) === true) {
          if (e.isDirectory()) return undefined
          held++
        } else if (e.isDirectory()) {
          if (known.has(at) || e.name === 'node_modules' || e.name === '.git') continue
          if (!ignored(at) && !(moved && learns(at))) stack.push(at)
        } else if (!ignored(at) && !learns(at)) return undefined
      }
      if (held !== (own?.size ?? 0)) return undefined
    }
  } catch {
    // A folder this user may not read, or one gone meanwhile: git says.
    return undefined
  }
  // A list of its own: the memos of the one dropped go with it.
  return { files: inOrder([...last.files]), undecodable: [] }
}

/** The listed names in each folder that holds one. */
function namesByDir(files: readonly string[]): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>()
  for (const rel of files) {
    const slash = rel.lastIndexOf('/')
    const dir = slash < 0 ? '' : rel.slice(0, slash)
    let names = out.get(dir)
    if (names === undefined) out.set(dir, (names = new Set()))
    names.add(rel.slice(slash + 1))
  }
  return out
}

function keepListing(
  projectDir: string,
  cache: GitFilesCache | undefined,
  ls: Pick<GitLsResult, 'files' | 'undecodable'>,
  atMs: number,
): { files: readonly string[]; undecodable: ReadonlySet<string> } {
  const kept = relist(cache, projectDir, ls.files)
  cache?.noteListedAt(projectDir, atMs)
  const undecodable = noteUndecodable(cache, projectDir, ls.undecodable)
  if (cache !== undefined && ls.undecodable.length === 0) {
    const files = ls.files
    cache.noteFilesDigest(projectDir, files, () =>
      relistedFilesDigest(cache, projectDir, files, kept),
    )
  }
  return { files: ls.files, undecodable }
}

/**
 * The listings a task's key is about to ask for, taken off the thread that
 * starts tasks; undefined when the run's own still stand.
 */
export function listInputsAhead(
  args: Pick<ResolveInputsArgs, 'projectDir' | 'workspaceRoot' | 'inputs' | 'ownOutputs'> & {
    gitFilesCache: GitFilesCache | undefined
  },
): Promise<unknown> | undefined {
  const { projectDir, workspaceRoot, gitFilesCache: cache } = args
  if (cache === undefined) return undefined
  const list = (dir: string): Promise<void> => {
    const atMs = Date.now()
    return cache.relisted(
      dir,
      () => listGitFiles(dir, listingEnv(dir, workspaceRoot)),
      (ls) => void keepListing(dir, cache, ls, atMs),
    )
  }
  let ahead: Promise<void> | undefined
  const plan = filesPlan(args.inputs?.files, args.ownOutputs)
  if (
    plan !== null &&
    cache.snapshotFor(projectDir, plan.positiveGlobs, plan.isExcluded) === undefined
  ) {
    const atMs = Date.now()
    const standing = standingListing(projectDir, cache)
    if (standing !== undefined) keepListing(projectDir, cache, standing, atMs)
    else ahead = list(projectDir)
  }
  const ws = wsPlanOf(args.inputs?.workspaceFiles)
  if (
    ws === undefined ||
    (projectDir === workspaceRoot && ahead !== undefined) ||
    cache.snapshotFor(workspaceRoot, ws.globs, undefined, ws.heads) !== undefined
  )
    return ahead
  const written = writtenProjects(workspaceRoot, ws.globs, ws.heads, cache)
  if (written !== undefined) {
    // Then no name moves under the key's own look, which asks git no more.
    const dirs = written.ask.map((rel) => path.join(workspaceRoot, rel))
    const asked = dirs.filter((dir) => dir !== projectDir || ahead === undefined).map(list)
    return asked.length === 0 ? ahead : Promise.all([ahead, ...asked])
  }
  const atMs = Date.now()
  const root = cache.relisted(
    workspaceRoot,
    () => listGitFiles(workspaceRoot),
    (ls) => {
      relist(cache, workspaceRoot, ls.files)
      cache.noteRootListed(atMs)
      noteUndecodable(cache, workspaceRoot, ls.undecodable)
    },
  )
  return ahead === undefined ? root : Promise.all([ahead, root])
}

/**
 * Store a partition listed again mid-run, and keep the index OIDs it still
 * held. A partition that stands was only marked: a cached task is held to
 * its outputs, each marked path lost its OID as it was (`recordChanged`),
 * and every other file is as the enumeration found it, which a task whose
 * globs take no marked path already relies on. A dropped partition (an
 * unsandboxed, uncached command) holds none, and every file is named by its
 * stat. Without them the key after a sibling's save was remembered under a
 * token no enumeration gives: all ten of vueuse's builds derived theirs
 * again on the first run after a build (2026-11-12).
 */
function relist(
  cache: GitFilesCache | undefined,
  dir: string,
  files: readonly string[],
): ReadonlyMap<string, string> | undefined {
  const kept = cache?.oidsFor(dir)
  // set() also clears the partition's pending-changed bookkeeping and its OIDs.
  cache?.set(dir, files)
  if (kept === undefined || kept.size === 0) return undefined
  const oids = new Map(kept)
  cache!.setOids(dir, oids)
  return oids
}

/** Projects git lists one by one before one listing of all costs less. */
const MAX_LISTED_PROJECTS = 4

/**
 * What the projects hold that a command may have written in since the workspace
 * partition was listed, by root-relative path, and those only git can tell;
 * undefined: list it whole. With `**\/.env.local` in every package, git listed
 * the whole repository after each uncached test.
 */
function writtenProjects(
  root: string,
  globs: readonly Bun.Glob[],
  heads: readonly string[] | undefined,
  cache: GitFilesCache,
): { listed: Map<string, readonly string[]>; ask: string[] } | undefined {
  const atMs = Date.now()
  const unsure = cache.rootUnsure(globs, heads)
  if (unsure === undefined) return undefined
  const listed = new Map<string, readonly string[]>()
  const ask: string[] = []
  for (const rel of unsure) {
    const dir = path.join(root, rel)
    const standing = standingListing(dir, cache)
    if (standing !== undefined) listed.set(rel, keepListing(dir, cache, standing, atMs).files)
    // Git cannot run in a folder that is gone.
    else if (!existsOnDisk(dir) || ask.push(rel) > MAX_LISTED_PROJECTS) return undefined
  }
  return { listed, ask }
}

/** The workspace partition once only those projects were looked at again; undefined: list it whole. */
function listWritten(
  root: string,
  globs: readonly Bun.Glob[],
  heads: readonly string[] | undefined,
  cache: GitFilesCache,
): readonly string[] | undefined {
  const written = writtenProjects(root, globs, heads, cache)
  if (written === undefined) return undefined
  const { listed, ask } = written
  for (const rel of ask) listed.set(rel, projectListing(path.join(root, rel), root, cache).files)
  if (cache.undecodableNames.size > 0) return undefined
  cache.spliceRoot(listed, globs)
  return cache.snapshotFor(root, globs, undefined, heads)
}

/**
 * The workspace partition `globs` may read: the run's snapshot, or one
 * `git ls-files` at the root once a write dropped it or moved a path the
 * globs take. The key and its fold memo token read the same listing, so a
 * task after a write still remembers its key (`declarationDigest` vouches
 * for each path by its stat when no index OID does).
 */
function workspaceSnapshot(
  root: string,
  globs: readonly Bun.Glob[],
  heads: readonly string[] | undefined,
  cache: GitFilesCache | undefined,
): { files: readonly string[]; undecodable: ReadonlySet<string> | undefined } {
  const files =
    cache?.snapshotFor(root, globs, undefined, heads) ??
    (cache && listWritten(root, globs, heads, cache))
  if (files !== undefined) return { files, undecodable: cache!.undecodableNames }
  const atMs = Date.now()
  const ls = runGitLsFiles(root)
  relist(cache, root, ls.files)
  cache?.noteRootListed(atMs)
  return { files: ls.files, undecodable: noteUndecodable(cache, root, ls.undecodable) }
}

/**
 * Resolve `inputs.workspaceFiles` against the workspace-wide git file set. No
 * project-boundary rule: this is the documented way to declare shared root
 * inputs. The boundary applies to `files` globs only.
 */
function resolveWorkspaceFiles(args: {
  workspaceRoot: string
  workspaceFiles: readonly string[]
  ownWorkspaceOutputs: readonly string[]
  /** The task's project-relative `outputs.files`, and its project's root-relative directory. */
  ownOutputs: readonly string[]
  projectRel: string
  gitFilesCache?: GitFilesCache
  memo?: WorkspaceFilesCache
}): { files: Promise<string[]>; listing: InputListing } | undefined {
  const positive: string[] = []
  const negative: string[] = []
  for (const entry of args.workspaceFiles) {
    if (entry.startsWith('!')) negative.push(entry.slice(1))
    else positive.push(entry)
  }
  const plan = wsPlanOf(args.workspaceFiles)
  if (plan === undefined) return undefined

  // A path the task's own outputs take back with `!` stays an input.
  const ownOutput = outputMatcher(args.ownWorkspaceOutputs)
  // Its project outputs too, which a root-anchored glob reaches: left in, its
  // own build moved its key and nothing was ever saved.
  let ownProjectOutput: ((rel: string) => boolean) | undefined
  const ownProject = (rel: string): boolean =>
    (ownProjectOutput ??= underProject(args.projectRel, outputMatcher(args.ownOutputs)))(rel)
  const positiveGlobs = asTrees(positive).map(globFor)
  // Workspace-wide partition, keyed by the root; populated up-front when any
  // task declares workspaceFiles, else spawned on demand.
  const { files: gitFiles, undecodable } = workspaceSnapshot(
    args.workspaceRoot,
    positiveGlobs,
    plan.heads,
    args.gitFilesCache,
  )
  // Valid for one snapshot: a task that wrote workspace outputs replaces the
  // partition.
  let isExcluded: ((rel: string) => boolean) | undefined
  let isPositive: ((rel: string) => boolean) | undefined
  let mayHold: ((rel: string) => boolean) | undefined
  const excludedByDeclaration = (rel: string): boolean =>
    (isExcluded ??= anyTaskGlob([...WORKSPACE_ALWAYS_IGNORE, ...asTrees(negative)]))(rel)
  // A committed file stays an input whatever output reaches it (`committedFiles`).
  let committed: ((abs: string) => boolean) | undefined
  const own = (rel: string): boolean =>
    (ownOutput(rel) || ownProject(rel)) &&
    !(committed ??= committedFiles(args.gitFilesCache, args.workspaceRoot))(
      path.join(args.workspaceRoot, rel),
    )
  const listing: InputListing = {
    root: args.workspaceRoot,
    workspaceRoot: args.workspaceRoot,
    listed: gitFiles,
    isInput: (rel) =>
      (isPositive ??= throughLinks(positive, anyTaskGlob(asTrees(positive))))(rel) &&
      !excludedByDeclaration(rel) &&
      !own(rel) &&
      !linkTakenBack(negative, excludedByDeclaration, rel, path.join(args.workspaceRoot, rel)),
    linked: (rel) =>
      (mayHold ??= mayHoldMatch(positive))(rel) &&
      !excludedBeneath(excludedByDeclaration, rel) &&
      !own(rel),
    nested: () => false,
    ...reachOf(positive),
    git: args.gitFilesCache,
  }
  // Two levels: the declaration's files over the snapshot, shared by every task
  // declaring it, then the task's outputs taken out. Keyed by project too,
  // 2,000 tasks sharing one list each scanned the 4,000 files it matched.
  const declared = JSON.stringify([positive, negative])
  if (args.ownWorkspaceOutputs.length === 0) listing.declared = declared
  let base: Promise<string[]> | undefined
  const hit = args.memo?.get(declared)
  if (hit !== undefined && hit.snapshot === gitFiles) base = hit.result
  if (base === undefined) {
    base = resolveWorkspaceFilesOver(
      args,
      gitFiles,
      plan,
      positive,
      negative,
      excludedByDeclaration,
    )
    args.memo?.set(declared, { snapshot: gitFiles, result: base })
  }
  const ownsAny =
    splitNegations(args.ownWorkspaceOutputs).positive.length > 0 ||
    splitNegations(args.ownOutputs).positive.length > 0
  const reach = ignoredReach(reachOf(positive), gitFiles, {
    dir: args.workspaceRoot,
    cache: args.gitFilesCache,
  })
  const heads = headsUnder(passOnlyHeads(positive), args.workspaceRoot)
  const files = base.then((all) => {
    const oids = heads === undefined ? undefined : args.gitFilesCache?.oidsFor(args.workspaceRoot)
    const linked = (abs: string): boolean => heads?.has(abs) !== true || dirLinkInput(abs, oids)
    listing.resolved = all
    listing.missing = (absentFrom.get(all) ?? []).filter(
      (abs) => !own(relPosix(args.workspaceRoot, abs)) && linked(abs),
    )
    const kept =
      ownsAny || heads !== undefined
        ? all.filter((abs) => !own(relPosix(args.workspaceRoot, abs)) && linked(abs))
        : all
    // The absent too: with no index OID to vouch for it, such a name was not
    // found on disk and left the key unsaid.
    refuseUndecodable(
      [...kept, ...listing.missing],
      undecodable,
      args.workspaceRoot,
      'workspaceFiles',
    )
    if (reach.length === 0) return kept
    // Outside the memo: an ignored file written mid-run leaves the snapshot as
    // it was.
    const named = namingIgnored(positive, reach)
    const extra = ignoredInputs(
      args.workspaceRoot,
      reach,
      (rel) =>
        named.takes(rel) &&
        !excludedByDeclaration(rel) &&
        !own(rel) &&
        !linkTakenBack(negative, excludedByDeclaration, rel, path.join(args.workspaceRoot, rel)),
      listing.linked,
      args.gitFilesCache?.vxDirs,
    )
    return extra.length === 0 ? kept : mergeSorted(kept, extra)
  })
  return { files, listing }
}

async function resolveWorkspaceFilesOver(
  args: { workspaceRoot: string; gitFilesCache?: GitFilesCache },
  gitFiles: readonly string[],
  plan: WsPlan,
  positive: readonly string[],
  negative: readonly string[],
  excluded: (rel: string) => boolean,
): Promise<string[]> {
  const candidates: string[] = []
  // A clean tracked file exists on disk.
  const oids = args.gitFilesCache?.oidsFor(args.workspaceRoot)
  const mayHold = mayHoldMatch(positive)
  const root = args.workspaceRoot.endsWith(path.sep)
    ? args.workspaceRoot
    : args.workspaceRoot + path.sep
  const { taken, unnamed } = takenOf(gitFiles, plan.takes, plan.scan, plan.names)
  for (const rel of taken) {
    const held = unnamed.has(rel)
    if (!held && !excluded(rel)) {
      const abs = path.resolve(args.workspaceRoot, rel)
      if (!linkTakenBack(negative, excluded, rel, abs, oids)) candidates.push(abs)
    } else if (held || mayHold(rel)) {
      const abs = root + rel
      // One git vouches for needs no look (`dirLinkInput`).
      if (oids?.has(abs) !== true && args.gitFilesCache?.isPlain(abs) === true) continue
      if (excludedBeneath(excluded, rel)) continue
      if (dirLinkInput(abs, oids)) candidates.push(abs)
    }
  }
  const missing: string[] = []
  const files = candidates
    .filter((abs) => {
      if (oids?.has(abs) === true || inputOnDisk(abs, args.gitFilesCache)) return true
      if (
        args.gitFilesCache?.presentAtSnapshot(abs) === true ||
        args.gitFilesCache?.undecodableNames.has(abs) === true
      )
        missing.push(abs)
      return false
    })
    .sort()
  if (missing.length > 0) absentFrom.set(files, missing)
  return files
}

/**
 * The sorted union of two sorted, distinct lists in one merge (a Set and sort
 * was 3.7 s of an astro plan). A side out of order takes the general path.
 */
function mergeSorted(a: readonly string[], b: readonly string[]): string[] {
  if (a.length === 0 && isStrictlySorted(b)) return b as string[]
  if (!isStrictlySorted(a) || !isStrictlySorted(b)) return [...new Set([...a, ...b])].sort()
  const out: string[] = []
  let i = 0
  let j = 0
  while (i < a.length && j < b.length) {
    const x = a[i]!
    const y = b[j]!
    if (x <= y) {
      out.push(x)
      i++
      if (x === y) j++
    } else {
      out.push(y)
      j++
    }
  }
  while (i < a.length) out.push(a[i++]!)
  while (j < b.length) out.push(b[j++]!)
  return out
}

function isStrictlySorted(list: readonly string[]): boolean {
  for (let i = 1; i < list.length; i++) if (!(list[i - 1]! < list[i]!)) return false
  return true
}

/** A project-relative matcher asked of root-relative paths: false outside the project. */
function underProject(
  projectRel: string,
  matches: (rel: string) => boolean,
): (rel: string) => boolean {
  if (projectRel === '') return matches
  const prefix = `${projectRel}/`
  return (rel) => rel.startsWith(prefix) && matches(rel.slice(prefix.length))
}

/** A root-relative matcher asked of project-relative paths. */
function inProject(
  projectRel: string,
  matches: (rel: string) => boolean,
): (rel: string) => boolean {
  return projectRel === '' ? matches : (rel) => matches(`${projectRel}/${rel}`)
}

/** Anything at the path — file, directory, symlink to anything or to nothing. */
function existsOnDisk(abs: string): boolean {
  try {
    lstatSync(abs)
    return true
  } catch {
    return false
  }
}

/**
 * An input is a regular file or a symlink to anything or nothing (its target
 * STRING folds, as in git). Not a directory: git lists a submodule at its path
 * and `**\/*` matches it. `Bun.file().exists()` was false for links to
 * directories and dangling links, dropping them from the key. lstat
 * synchronously: only paths without a trusted OID get here.
 */
function isInputOnDisk(abs: string): boolean {
  try {
    const st = lstatSync(abs)
    return st.isFile() || st.isSymbolicLink()
  } catch (err) {
    return notThere(err)
  }
}

/**
 * `isInputOnDisk` from the run's stat of the path (`statOf`), not a stat per
 * declaration.
 */
function inputOnDisk(abs: string, run: GitFilesCache | undefined): boolean {
  if (run === undefined) return isInputOnDisk(abs)
  let st
  try {
    st = run.statOf(abs)
  } catch (err) {
    return notThere(err)
  }
  return st !== undefined && (st.isFile() || st.isSymbolicLink())
}

/**
 * vx's values of `ESSENTIAL_ENV`, as a task reads them: the one environment
 * every probe gets. A pipeline's `env` is vx's alone; a probe saw its `CI`
 * that the task it keys never did.
 */
function probeEnv(source: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {}
  for (const name of ESSENTIAL_ENV) {
    const value = source[name]
    if (value !== undefined) env[name] = value
  }
  return env
}

/** The task's `node_modules/.bin` directories, as `taskBinDirs` gives its PATH. */
function projectBinDirs(projectDir: string, workspaceRoot: string): string[] {
  const own = path.join(projectDir, 'node_modules', '.bin')
  const root = path.join(workspaceRoot, 'node_modules', '.bin')
  return own === root ? [own] : [own, root]
}

/**
 * One runtime probe answered here as a key folds it: `inputs.runtime` in
 * `projectDir`, or `workspaceRuntime` in `workspaceRoot`. For an executor that
 * checks probes where a task runs.
 */
export function answerRuntime(
  command: string,
  projectDir: string,
  workspaceRoot: string,
  workspace = false,
  definedPath?: string,
): Promise<string> {
  return workspace
    ? runRuntimeCommand(
        command,
        workspaceRoot,
        [path.join(workspaceRoot, 'node_modules', '.bin')],
        workspaceRoot,
        undefined,
        'workspaceRuntime',
        definedPath,
      )
    : runRuntimeCommand(
        command,
        projectDir,
        projectBinDirs(projectDir, workspaceRoot),
        workspaceRoot,
        undefined,
        'runtime',
        definedPath,
      )
}

function resolveEnvValues(
  names: readonly string[],
  source: NodeJS.ProcessEnv,
): Array<[string, string | undefined]> {
  return [...names].sort().map((name) => {
    const value = ownEnv(source, name)
    // Bun decodes the environment lossily, so Latin-1 é and è both read as
    // U+FFFD and would key alike; a value holding U+FFFD is refused with them.
    // Never shown: it may be a secret.
    if (value?.includes('�') === true) {
      throw new UserError(
        `inputs.env ${name} holds U+FFFD: its value is not UTF-8, or holds that character, ` +
          `and a lossy decode keys every invalid byte alike. Set it as UTF-8.`,
      )
    }
    return [name, value]
  })
}

/**
 * Run one runtime-input command via `sh -c` and return trimmed stdout+stderr; a
 * non-zero exit is a UserError naming it.
 *
 * The probe sees only the essential env every task sees, never `exec.env` and
 * never the rest of vx's: an unsandboxed task could read vx's secrets from the
 * probe's `/proc/<pid>/environ`. One env for every probe lets the memo key on
 * (projectDir, command).
 *
 * Its PATH leads with the task's `node_modules/.bin` directories, as the task's
 * does, then the PATH `exec.env.define` sets or else the host's, so
 * `tsc --version` keys the tsc the task runs.
 */
async function runRuntimeCommand(
  command: string,
  cwd: string,
  binDirs: readonly string[],
  workspaceRoot: string,
  owner: RuntimeMemo | undefined,
  field: RuntimeField,
  definedPath: string | undefined,
  spawned?: (pid: number) => void,
): Promise<string> {
  const probe = `inputs.${field} probe`
  const source = taskEnvSource()
  // As a task's (exec/env.ts): a defined PATH replaces the host's, kept as
  // written; the host's drops any member's bin inherited from `npm run`.
  const ambient = definedPath ?? withoutWorkspaceBins(source['PATH'] ?? '', workspaceRoot)
  // As the task's PATH: a dir holding the delimiter splits into a relative
  // entry.
  const PATH = [...binDirs.filter((dir) => !dir.includes(path.delimiter)), ambient]
    .filter((entry) => entry)
    .join(path.delimiter)
  let proc
  try {
    // vx's own `sh`, resolved before the probe's PATH, which leads with the
    // project's `.bin`: a dependency's `sh` bin would run every probe.
    proc = Bun.spawn(shellArgv(command), {
      cwd,
      env: { ...probeEnv(source), PATH },
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      // Its own group, so the probe's tree goes down with vx
      // (`killProbesOnExit`).
      detached: true,
    })
  } catch (err) {
    // A box without sh names the shell, not the command.
    if (isExecutableMissing(err)) {
      throw new UserError(
        `${probe} could not run: vx runs it with sh -c and 'sh' is not on PATH (command: ${command}, cwd: ${cwd}). Install a POSIX sh and re-run.`,
      )
    }
    throw new UserError(
      `${probe} failed to spawn: ${command} (cwd: ${cwd}): ${thrownMessage(err)}. Check the directory exists and is readable.`,
    )
  }
  liveProbes.add(proc)
  spawned?.(proc.pid)
  let mine: Set<ReturnType<typeof Bun.spawn>> | undefined
  if (owner !== undefined) {
    mine = probesOf.get(owner) ?? new Set()
    probesOf.set(owner, mine)
    mine.add(proc)
  }
  killProbesOnExit()
  let stdout, stderr, exitCode
  const ac = new AbortController()
  try {
    const streams = Promise.all([
      probeBytes(proc.stdout, ac.signal),
      probeBytes(proc.stderr, ac.signal),
    ])
    exitCode = await proc.exited
    // A child holding the pipes (`sleep 6 & echo x`) would keep the run
    // waiting. As a task's: a short drain, then the reads stop and the group
    // goes. What the shell printed is the answer.
    let timer: ReturnType<typeof setTimeout> | undefined
    const cut = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, POST_EXIT_DRAIN_MS)
    })
    await Promise.race([streams, cut])
    clearTimeout(timer)
    ac.abort()
    killGroup(proc.pid)
    ;[stdout, stderr] = await streams
  } finally {
    liveProbes.delete(proc)
    mine?.delete(proc)
  }
  if (exitCode !== 0) {
    const lossy = new TextDecoder()
    // Capped like a persistent task's log, tail kept: the failure is usually
    // last.
    const tail = createTail()
    appendTail(tail, `${lossy.decode(stdout)}${lossy.decode(stderr)}`.trim())
    const shown = tailText(tail)
    const lost = tail.dropped === 0 ? '' : `… ${tail.dropped} earlier characters dropped\n`
    // The task's own 127 names the `.bin` PATH could not hold; the probe's
    // said only "exited 127", sending the reader to install the program.
    const unplaced =
      exitCode === 127 ? binDirs.find((dir) => dir.includes(path.delimiter)) : undefined
    const why =
      unplaced === undefined
        ? ''
        : ` — ${unplaced} holds "${path.delimiter}", which PATH reads as a separator, so vx cannot put it there; move the workspace to a path without "${path.delimiter}"`
    throw new UserError(
      `${probe} exited ${exitCode}: ${command} (cwd: ${cwd})${why}` +
        (shown ? `\n${lost}${shown}` : ''),
    )
  }
  let out: string
  let err: string
  try {
    out = FATAL_UTF8.decode(stdout)
    err = FATAL_UTF8.decode(stderr)
  } catch {
    // A lossy decode would key Latin-1 é and è alike.
    throw new UserError(
      `${probe} printed bytes that are not UTF-8: ${command} (cwd: ${cwd}). ` +
        `Pipe it through a hash or od.`,
    )
  }
  return probeOutput(out, err)
}

/**
 * The probe's output as folded. Plain concatenation keyed stdout `ab` and
 * stdout `a` + stderr `b` alike: an output with stderr or a NUL is framed with
 * a leading NUL and stdout's length.
 */
function probeOutput(stdout: string, stderr: string): string {
  const out = stdout.trim()
  const err = stderr.trim()
  if (err === '' && !out.includes('\0')) return out
  return `\0${out.length}\0${out}${err}`
}

/**
 * Runtime probes still running. Each is its own group, and those still listed
 * at exit are SIGKILLed with their trees, so a stopped run leaves none under
 * init. A `kill -9` of vx runs no hook.
 */
const liveProbes = new Set<ReturnType<typeof Bun.spawn>>()
let probeExitHooked = false

type RuntimeMemo = Map<string, Promise<string>>
/** The field a probe is declared under, as its errors name it. */
type RuntimeField = 'runtime' | 'workspaceRuntime'
/** Says which probe a task has waited on for `PROBE_NOTICE_MS`. */
export type OnProbeWait = (field: RuntimeField, command: string) => void
/** The probes each run started, by the run's memo: one run's stop is not another's. */
const probesOf = new WeakMap<RuntimeMemo, Set<ReturnType<typeof Bun.spawn>>>()

/**
 * Kill every probe these memos started, with its tree, on a run's stop: a
 * Ctrl-C would otherwise wait for it. Its caller reads it aborted. Another run
 * in the process keeps its own.
 */
export function stopRuntimeProbes(...memos: readonly RuntimeMemo[]): void {
  for (const memo of memos) {
    for (const p of probesOf.get(memo) ?? []) {
      killGroup(p.pid)
    }
  }
}
/** SIGKILL a probe's group, its own since the spawn (`detached`). */
function killGroup(pid: number): void {
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    // the group is gone
  }
}

/**
 * A probe's stream, read to its end or until `signal`, which cancels the read
 * and returns what came: `Response.bytes()` cannot be left while a leftover
 * child holds the pipe.
 */
async function probeBytes(
  stream: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const reader = stream.getReader()
  const onAbort = (): void => void reader.cancel().catch(() => {})
  signal.addEventListener('abort', onAbort, { once: true })
  const parts: Uint8Array[] = []
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      parts.push(value)
    }
  } finally {
    signal.removeEventListener('abort', onAbort)
    reader.releaseLock()
  }
  return Buffer.concat(parts)
}

function killProbesOnExit(): void {
  if (probeExitHooked) return
  probeExitHooked = true
  process.on('exit', () => {
    for (const p of liveProbes) {
      killGroup(p.pid)
    }
  })
}

/**
 * Resolve runtime-input commands to sorted [command, output] pairs, deduped
 * through `memo` (one promise per key). `memoKeyPrefix` separates project and
 * workspace scopes. Distinct commands run concurrently.
 */
async function resolveRuntimeValues(
  commands: readonly string[],
  cwd: string,
  binDirs: readonly string[],
  workspaceRoot: string,
  memo: Map<string, Promise<string>> | undefined,
  memoKeyPrefix: string,
  field: RuntimeField,
  definedPath: string | undefined,
  timeout?: ProbeTimeout,
  asker?: string,
  onWait?: OnProbeWait,
): Promise<Array<[string, string]>> {
  if (commands.length === 0) return []
  const unique = [...new Set(commands)].sort()
  return Promise.all(
    unique.map(async (cmd) => {
      const key = `${memoKeyPrefix}${cmd}`
      let p = memo?.get(key)
      if (p === undefined) {
        p = runRuntimeCommand(cmd, cwd, binDirs, workspaceRoot, memo, field, definedPath)
        const started = performance.now()
        probeStarts.set(p, started)
        const answered = p
        void p.then(
          () => probeTook.set(answered, performance.now() - started),
          () => {},
        )
        if (memo !== undefined) {
          memo.set(key, p)
          let asked = askedOf.get(memo)
          if (asked === undefined) askedOf.set(memo, (asked = new Map()))
          asked.set(key, {
            command: cmd,
            first: p,
            again: (spawned) =>
              runRuntimeCommand(
                cmd,
                cwd,
                binDirs,
                workspaceRoot,
                memo,
                field,
                definedPath,
                spawned,
              ),
            askers: new Set(),
          })
        }
      }
      if (asker !== undefined && memo !== undefined) askedOf.get(memo)?.get(key)?.askers.add(asker)
      const quiet = onWait === undefined ? undefined : sayWait(p, () => onWait(field, cmd))
      try {
        return [
          cmd,
          timeout === undefined ? await p : await within(p, timeout, field, cmd, cwd),
        ] as [string, string]
      } finally {
        quiet?.()
      }
    }),
  )
}

/** A probe a run asked, to ask again at its end (`movedProbes`). */
interface Asked {
  readonly command: string
  readonly first: Promise<string>
  /**
   * Asks it once more, listed under the run's memo as the first ask was, so
   * the run's stop kills it (`stopRuntimeProbes`); `spawned` gets its group.
   */
  readonly again: (spawned: (pid: number) => void) => Promise<string>
  /** The tasks whose keys took its answer. */
  readonly askers: Set<string>
}
const askedOf = new WeakMap<RuntimeMemo, Map<string, Asked>>()

/**
 * How long the run's end waits for a probe's second answer: four times its
 * first, and never under ten seconds. A fixed bound under a probe that is slow
 * every time (`docker version` on a busy daemon) dropped every entry of every
 * run. None in time counts as moved.
 */
function againWithinMs(first: Promise<string>): number {
  return Math.max(testTimerMs('PROBE_AGAIN', 10_000), 4 * (probeTook.get(first) ?? 0))
}
/** How long each probe's first answer took. */
const probeTook = new WeakMap<Promise<string>, number>()

/**
 * The probes the tasks `askers` took an answer from, asked once more at the
 * run's end: an answer is learned once a run, so a tool another terminal
 * upgraded mid-run (`rustup update`, `nvm install`) built under the old
 * answer's key. Returns each asker of a moved probe with its command. A probe
 * that failed the first time is skipped (its tasks failed); one that fails or
 * hangs now counts as moved.
 */
export async function movedProbes(
  memos: readonly RuntimeMemo[],
  askers: ReadonlySet<string>,
): Promise<Map<string, string>> {
  const asked: Asked[] = []
  for (const memo of memos)
    for (const a of askedOf.get(memo)?.values() ?? [])
      if ([...a.askers].some((id) => askers.has(id))) asked.push(a)
  const moved = new Map<string, string>()
  if (asked.length === 0) return moved
  await settleEach(
    asked,
    async (a) => {
      const first = await a.first.catch(() => undefined)
      if (first === undefined) return
      let group: number | undefined
      const again = a.again((pid) => (group = pid)).catch(() => undefined)
      let timer: ReturnType<typeof setTimeout> | undefined
      let lateFired = false
      const late = new Promise<undefined>((resolve) => {
        timer = setTimeout(() => {
          lateFired = true
          resolve(undefined)
        }, againWithinMs(a.first))
      })
      const now = await Promise.race([again, late])
      clearTimeout(timer)
      // A watch runs on for hours: a probe given up on goes, not one per cycle.
      if (lateFired && group !== undefined) killGroup(group)
      if (now === first) return
      for (const id of a.askers) if (askers.has(id)) moved.set(id, a.command)
    },
    32,
  )
  return moved
}

/** A task's limit on its probes' answers: `whose` follows the failure. */
export interface ProbeTimeout {
  readonly ms: number
  readonly whose: string
}

/** How long a probe may take before the run says it waits for it. */
const PROBE_NOTICE_MS = 10_000
/** The probes said to be slow: one line each, however many tasks wait. */
const saidSlow = new WeakSet<Promise<string>>()

/**
 * Calls `say` once the probe has run `PROBE_NOTICE_MS`: with no timeout a hung
 * one held the run in silence. Each waiting task has its own timer, as the
 * first may give up while another waits on. Returns the clear.
 */
function sayWait(answer: Promise<string>, say: () => void): (() => void) | undefined {
  if (probeTook.has(answer) || saidSlow.has(answer)) return undefined
  const ran = performance.now() - (probeStarts.get(answer) ?? performance.now())
  const timer = setTimeout(
    () => {
      if (saidSlow.has(answer)) return
      saidSlow.add(answer)
      say()
    },
    Math.max(0, testTimerMs('PROBE_NOTICE', PROBE_NOTICE_MS) - ran),
  )
  timer.unref()
  return () => clearTimeout(timer)
}

/** When each probe started: a task's limit counts from there, however often its key is asked. */
const probeStarts = new WeakMap<Promise<string>, number>()

/**
 * The probe's answer, or a UserError once `timeout` has passed since it
 * started: a hung probe (`git` on a dead remote) held the run past every
 * timeout. The probe runs on, shared by the run's other tasks, until the
 * run's end.
 */
async function within(
  answer: Promise<string>,
  timeout: ProbeTimeout,
  field: RuntimeField,
  command: string,
  cwd: string,
): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new UserError(
            `inputs.${field} probe gave no answer in ${timeout.ms}ms: ${command} (cwd: ${cwd})${timeout.whose}`,
          ),
        ),
      Math.max(0, (probeStarts.get(answer) ?? performance.now()) + timeout.ms - performance.now()),
    )
  })
  try {
    return await Promise.race([answer, late])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * What a walk of output globs leaves out: `outputExcluded` (a `**\/*.js` output
 * must not clean installed `.js` under `node_modules`) and the `!` entries.
 */
function outputExcludes(
  positive: readonly string[],
  negative: readonly string[],
  scope: 'project' | 'workspace',
  base: string,
): (rel: string) => boolean {
  const excluded = outputExcluded(positive, scope, base)
  const back = anyTaskGlob(asTrees(negative))
  return (rel) => excluded(rel) || back(rel)
}

/** A task's `inputs` and the directories they anchor at, for `refuseLinkedIntoInputs`. */
export interface OwnInputs {
  projectDir: string
  workspaceRoot: string
  declared: InputsConfig | undefined
}

/**
 * Resolve project-relative output globs to produced files. An output directory
 * linked out of the project is refused by name, never silently saved empty.
 */
export async function resolveOutputs(args: {
  projectDir: string
  outputs: readonly string[]
  nestedProjectDirs: string[]
  inputs?: OwnInputs | undefined
  /** Given, it takes each file's stat as the scan took it. */
  stats?: Map<string, Stats> | undefined
}): Promise<string[]> {
  return (await scanOutputs(args)).files
}

/** The files, and into `emptyDirs` the empty folders (absolute), when it is given. */
async function filesAnd(
  root: string,
  emptyDirs: Set<string> | undefined,
  walk: (emptyDirs?: Set<string>) => Promise<string[]>,
): Promise<string[]> {
  if (emptyDirs === undefined) return walk()
  const found = new Set<string>()
  const files = await walk(found)
  for (const d of containedIn(root, [...found])) emptyDirs.add(d)
  return files
}

/** Whether `resolveOutputs` takes `rel`, decided without the walk. */
export function outputWalkTakes(
  projectDir: string,
  outputs: readonly string[],
  nestedProjectDirs: string[],
): (rel: string) => boolean {
  const restorable = restorableOutput(outputs, 'project', projectDir)
  const nested = inNestedProject(projectDir, nestedProjectDirs)
  return (rel) => restorable(rel) && !nested(rel)
}

/**
 * `resolveOutputs` plus the empty directories the globs match, which a save
 * keeps (as Turbo and Nx do).
 */
export async function resolveOutputTree(args: {
  projectDir: string
  outputs: readonly string[]
  nestedProjectDirs: string[]
  /** The task's own inputs: an output directory linked into them is refused. */
  inputs?: OwnInputs | undefined
  /**
   * Also list FIFOs, sockets and devices: a save refuses them, a clean removes
   * them. `'later'` hands `findSpecial` for a walk that needs them only if it
   * restores.
   */
  special?: boolean | 'later'
  /** The walk feeds a clean or a restore (`refuseUndecodableOutput`). */
  clearing?: boolean
}): Promise<OutputTree> {
  const emptyDirs = new Set<string>()
  const probe: SpecialProbe | undefined =
    args.special === undefined || args.special === false ? undefined : {}
  const { files, absent } = await scanOutputs(args, emptyDirs, probe)
  const tree = treeOf(args.projectDir, files, emptyDirs, args.special, probe)
  if (absent.size > 0) tree.absent = absent
  return tree
}

/** What `resolveOutputTree` and its workspace twin return. */
type OutputTree = {
  files: string[]
  emptyDirs: string[]
  special: string[]
  findSpecial?: () => string[]
  /** The glob heads the walk found absent, by absolute path (`DeclaredOutputs.absent`). */
  absent?: ReadonlySet<string>
}

function treeOf(
  root: string,
  files: string[],
  emptyDirs: Set<string>,
  asked: boolean | 'later' | undefined,
  probe: SpecialProbe | undefined,
): OutputTree {
  const findSpecial = (): string[] =>
    probe?.find === undefined ? [] : containedIn(root, probe.find()).sort()
  const tree: OutputTree = {
    files,
    emptyDirs: containedIn(root, [...emptyDirs]).sort(),
    special: asked === true ? findSpecial() : [],
  }
  if (asked === 'later') tree.findSpecial = findSpecial
  return tree
}

/**
 * NFS keeps a removed file that a program still has open as `.nfs…` until it
 * is closed: nobody's output, and nobody can remove it (EBUSY). A libfuse
 * disk (sshfs, bindfs) keeps it as `.fuse_hidden…`, there again once removed.
 */
export function keptOpen(file: string): boolean {
  return /(?:^|\/)\.(?:nfs|fuse_hidden)[0-9a-f]{16,}$/.test(file)
}

async function scanOutputs(
  args: {
    projectDir: string
    outputs: readonly string[]
    nestedProjectDirs: string[]
    inputs?: OwnInputs | undefined
    clearing?: boolean
    stats?: Map<string, Stats> | undefined
  },
  emptyDirs?: Set<string>,
  special?: SpecialProbe,
): Promise<{ files: string[]; absent: ReadonlySet<string> }> {
  const { positive, negative } = splitNegations(args.outputs)
  if (positive.length === 0) return { files: [], absent: new Set() }
  const excluded = outputExcludes(positive, negative, 'project', args.projectDir)
  const trees = asTrees(positive)
  const absent = refuseDirLinkedOut(
    args.projectDir,
    trees,
    'project',
    args.inputs,
    args.nestedProjectDirs,
  )
  const scanned = [
    ...(await scanUnion(
      trees,
      excluded,
      args.projectDir,
      inNestedProject(args.projectDir, args.nestedProjectDirs),
      emptyDirs,
      special,
      absent,
      args.clearing,
      args.stats,
    )),
  ]
  // Containment enforced HERE, not only at the loader: `cleanOutputs` deletes
  // what this returns, and `Bun.Glob.scan` walks `..` out of its cwd. Any
  // caller reaching the resolver by another route is contained.
  const contained = containedIn(args.projectDir, scanned)
  return { files: outsideNested(args.nestedProjectDirs, contained).sort(), absent }
}

/**
 * Whether git tracks a file under `dir`. No clean deletes a committed or staged
 * file; the task may rewrite it, and it stays in the key.
 */
export function committedFiles(
  cache: GitFilesCache | undefined,
  dir: string,
): (abs: string) => boolean {
  return (cache ?? new GitFilesCache()).committedIn(dir)
}

/** One task of a project and its `outputs.files`, as the run's config declares them. */
interface OutputOwner {
  readonly id: string
  readonly files: readonly string[]
}

interface LinkedOutputs {
  readonly tasks: (projectDir: string) => readonly OutputOwner[]
  /** Every task's outputs as root-relative globs: `files` rebased, then `workspaceFiles`. */
  readonly everyTask: () => readonly OutputOwner[]
  readonly overlap: (a: string, b: string) => boolean
}

const linkedOutputsByRoot = new Map<string, LinkedOutputs>()

/**
 * Set as a run builds its graph: every task of each project and the lock's own
 * overlap test, so a scan that finds an output under a link in its project
 * names the task whose outputs the link reaches. The lock compares declared
 * paths only.
 */
export function setLinkedOutputClash(workspaceRoot: string, outputs: LinkedOutputs): void {
  linkedOutputsByRoot.set(workspaceRoot, outputs)
}

/**
 * `<task>'s "<glob>"` of another task whose outputs `through` reaches, or
 * undefined: in `root`'s project, or across the workspace rooted at `root`.
 */
function linkedOutputClash(
  root: string,
  scope: 'project' | 'workspace',
  tree: string,
  through: string,
): string | undefined {
  let best: string | undefined
  for (const r of linkedOutputsByRoot.keys())
    if (isInside(r, root) && (best === undefined || r.length > best.length)) best = r
  if (best === undefined) return undefined
  const { tasks, everyTask, overlap } = linkedOutputsByRoot.get(best)!
  for (const t of scope === 'project' ? tasks(root) : everyTask()) {
    const positive = splitNegations(t.files).positive
    if (asTrees(positive).includes(tree)) continue
    const hit = positive.find((f) => overlap(f, through))
    if (hit !== undefined) return `${t.id}'s ${JSON.stringify(hit)}`
  }
  return undefined
}

/**
 * The literal head of each output glob, walked: the scan follows a link there
 * (`dist -> ../elsewhere`) and only there; a link below is an output, kept as a
 * link. Refused in either scope: a head linked into `.git` or `.vx` (a clean
 * through `dist -> .git` deleted the repository), out of the root, or onto an
 * entry of the task's own `inputs` (`dist -> src` would clean every untracked
 * source), or onto a directory holding the link (`dist -> .`). In project
 * scope, also a head linked into a nested project, whose files the scan never
 * walks.
 */
function refuseDirLinkedOut(
  root: string,
  trees: readonly string[],
  scope: 'project' | 'workspace',
  inputs?: OwnInputs,
  nestedDirs: readonly string[] = [],
): Set<string> {
  // The heads found absent: the scan skips them without asking again.
  const absent = new Set<string>()
  let realRoot: string | undefined
  for (const tree of trees) {
    let at = root
    const parts = staticPrefix(tree).split('/')
    for (const [i, part] of parts.entries()) {
      if (part === '' || part === '.') continue
      at = path.join(at, part)
      if (!isInside(root, at)) break
      let st
      try {
        st = lstatOrAbsent(at)
      } catch {
        break
      }
      if (st === undefined) {
        absent.add(at)
        break
      }
      if (!st.isSymbolicLink()) continue
      let real: string
      try {
        real = realpathSync(at)
        if (!statSync(real).isDirectory()) break
      } catch {
        break
      }
      realRoot ??= realOr(root)
      if (!isInside(realRoot, real)) {
        throw new UserError(
          `${at} is a symbolic link to ${real}, outside ${root} — vx never cleans, saves ` +
            `or restores declared outputs through a link that leaves the ${scope}. Remove the ` +
            'link and re-run, or stop declaring outputs under it.',
        )
      }
      if (inMetadata(real, realRoot)) {
        throw new UserError(
          `${at} is a symbolic link to ${real}, Git's or vx's metadata — vx never cleans, ` +
            'saves or restores declared outputs through a link into .git or .vx. Remove the ' +
            'link and re-run, or stop declaring outputs under it.',
        )
      }
      // `dist -> .`: the target holds the link, so dist/** is every file beside
      // it, and a clean before a task with no inputs deleted them all.
      if (isInside(real, realOr(path.dirname(at)))) {
        throw new UserError(
          `${at} is a symbolic link to ${real}, which holds the link itself — vx never cleans, ` +
            'saves or restores declared outputs through a link that loops back, as every file ' +
            'beside it would be an output. Remove the link and re-run, or stop declaring outputs under it.',
        )
      }
      // The scan never walks a nested project's files: the outputs would be
      // saved empty and a hit would call the task done with them missing.
      const nested = nestedDirs.find((d) => isInside(realOr(d), real))
      if (nested !== undefined) {
        throw new UserError(
          `${at} is a symbolic link to ${real}, in the nested project ${nested} — vx never ` +
            'cleans, saves or restores declared outputs through a link into another project. ' +
            'Remove the link and re-run, or stop declaring outputs under it.',
        )
      }
      if (inputs !== undefined) refuseLinkedIntoInputs(at, real, inputs)
      // `www -> dist` with `www/b` one task's and `dist` another's: the lock
      // saw two paths, and each clean or restore of dist deleted www/b under
      // a green run.
      {
        const rest = tree.split('/').slice(i + 1)
        const through = [taskGlobOf(relPosix(realRoot, real)), ...rest].join('/')
        const other = linkedOutputClash(root, scope, tree, through)
        if (other !== undefined) {
          throw new UserError(
            `${at} is a symbolic link to ${real}, so the output "${tree}" lands at ` +
              `"${through}", inside ${other} — vx cleans a task's declared outputs before it ` +
              `runs and before a cache-hit restore, so whichever of these runs second DELETES ` +
              `the other's output. Give each task its own output path.`,
            'VX_E_OUTPUT_OVERLAP',
          )
        }
      }
    }
  }
  return absent
}

/**
 * Throws when an entry of `inputs` can match a path under the real directory
 * `real`. A link to an ancestor of the anchor holds every entry. A negation
 * taking back the whole tree (`!src/generated/**`) subtracts it, as the
 * lexical twin `outputs: ['src/generated/**']` is allowed beside it.
 */
function refuseLinkedIntoInputs(at: string, real: string, inputs: OwnInputs): void {
  if (!inputsReadBelow(real, inputs)) return
  // A git-ignored build folder an input `**` reaches is no source, and the
  // negation is the fix: the refusal named only the link and the outputs.
  const rel = relPosix(realOr(inputs.projectDir), real)
  const negate =
    rel === '' ||
    rel === '..' ||
    rel.startsWith('../') ||
    !globsReadBelow(real, inputs.projectDir, inputs.declared?.files)
      ? ''
      : `, or, if no source lives there, take it out of the inputs: '!${taskGlobOf(rel)}/**'`
  throw new UserError(
    `${at} is a symbolic link into ${real}, which the task's own inputs read — vx removes a ` +
      `task's outputs before it runs, so the task would delete its own sources. Remove the ` +
      `link and re-run, stop declaring outputs under it${negate}.`,
    'VX_E_INPUT_IS_OUTPUT',
  )
}

/** Whether an entry of `inputs` can match a path under the directory `dir`. */
export function inputsReadBelow(dir: string, inputs: OwnInputs): boolean {
  const real = realOr(dir)
  return (
    globsReadBelow(real, inputs.projectDir, inputs.declared?.files) ||
    globsReadBelow(real, inputs.workspaceRoot, inputs.declared?.workspaceFiles)
  )
}

function globsReadBelow(
  real: string,
  anchor: string,
  globs: readonly string[] | undefined,
): boolean {
  const { positive, negative } = splitNegations(globs ?? [])
  if (positive.length === 0) return false
  const realAnchor = realOr(anchor)
  const rel = relPosix(realAnchor, real)
  if (rel === '..' || rel.startsWith('../')) return isInside(real, realAnchor)
  const takenBack = negative
    .flatMap((g) => wholeSubtreePrefixes([g]) ?? [])
    .some((d) => rel === d || rel.startsWith(`${d}/`))
  if (takenBack) return false
  const dir = rel === '' ? [] : rel.split('/')
  return asTrees(positive).some((g) => reachesBelow(g.split('/'), dir))
}

/**
 * Whether the glob in `segments` can match below `dir`: each of `dir`'s names
 * matches its segment and the glob goes on, or a `**` comes first.
 */
function reachesBelow(segments: readonly string[], dir: readonly string[]): boolean {
  for (let i = 0; i < dir.length; i++) {
    const seg = segments[i]
    if (seg === undefined) return false
    if (seg === '**') return true
    if (!globFor(seg).match(dir[i]!)) return false
  }
  return segments.length > dir.length
}

/**
 * Whether `real` is in a `.git` or `.vx` under `realRoot`. Asked only where a
 * link landed: a build's own `dist/.git/**` is an output.
 */
function inMetadata(real: string, realRoot: string): boolean {
  if (!writableUnder(real, realRoot)) return true
  return (
    real
      .slice(realRoot.length + 1)
      .split(path.sep, 1)[0]!
      .toLowerCase() === '.vx'
  )
}

function realOr(p: string): string {
  try {
    return realpathSync(p)
  } catch {
    return p
  }
}

/**
 * Keep only paths REALLY inside `root`, lexically and after resolving symlinks:
 * since Bun 1.4.0 the scan descends into linked directories, so `dist ->
 * ../victim` yields `dist/precious.txt`, lexically inside, and the caller
 * deletes what this returns.
 *
 * Directories are what matter: `rm` on a linked FILE unlinks the link. One
 * syscall per distinct directory. A directory that will not resolve is refused:
 * unresolvable means leave it alone.
 */
function containedIn(root: string, paths: readonly string[]): string[] {
  // One `path.dirname` per path, kept: recomputing it was the dominant cost on
  // a wide tree.
  const lexical: string[] = []
  const lexDirs: string[] = []
  for (const p of paths) {
    if (!isInside(root, p)) continue
    lexical.push(p)
    lexDirs.push(path.dirname(p))
  }
  if (lexical.length === 0) return []
  // Sync: a realpath is microseconds, the promise round trip was most of the
  // cost.
  const realRoot = realOrNull(root) ?? root
  const uniqueDirs = [...new Set(lexDirs)]
  const resolved = uniqueDirs.map(realOrNull)
  const contained = new Set<string>()
  for (const [i, dir] of uniqueDirs.entries()) {
    const real = resolved[i]
    if (real !== null && real !== undefined && isInside(realRoot, real)) contained.add(dir)
  }
  return lexical.filter((_p, i) => contained.has(lexDirs[i]!))
}

/**
 * `committed` is also asked by each path's real directory: through a followed
 * `public -> static` link, `static/logo.txt` is the only name git lists, and a
 * committed file must not be cleaned.
 */
function committedPastLinks(
  root: string,
  committed: (abs: string) => boolean,
): (abs: string) => boolean {
  let realRoot: string | undefined
  const canonical = new Map<string, string | null>()
  return (abs) => {
    if (committed(abs)) return true
    const dir = path.dirname(abs)
    let canon = canonical.get(dir)
    if (canon === undefined) {
      const real = realOrNull(dir)
      realRoot ??= realOrNull(root) ?? root
      canon =
        real === null || !isInside(realRoot, real)
          ? null
          : path.join(root, path.relative(realRoot, real))
      canonical.set(dir, canon)
    }
    return canon !== null && canon !== dir && committed(path.join(canon, path.basename(abs)))
  }
}

/**
 * The output files git tracks only by their real path, through a linked
 * output head (`public -> static`, `static/logo.txt` committed). A key folds a
 * committed output by the name git lists, so it finds none of these, and a
 * hit would write the saved bytes over a newer commit. None, with no
 * realpath, when no output head is a link.
 */
export function committedPastOutputLinks(
  root: string,
  outputs: readonly string[],
  files: readonly string[],
  committed: (abs: string) => boolean,
): string[] {
  if (files.length === 0 || !outputHeadLinked(root, outputs)) return []
  const past = committedPastLinks(root, committed)
  return files.filter((f) => !committed(f) && past(f))
}

/** Whether a literal directory heading one of `outputs` is a symlink. */
function outputHeadLinked(root: string, outputs: readonly string[]): boolean {
  for (const tree of asTrees(splitNegations(outputs).positive)) {
    let at = root
    for (const part of staticPrefix(tree).split('/')) {
      if (part === '' || part === '.') continue
      at = path.join(at, part)
      const st = lstatOrAbsent(at)
      if (st?.isSymbolicLink() === true) return true
      if (st?.isDirectory() !== true) break
    }
  }
  return false
}

/**
 * Drop files whose real directory is in a nested project: a followed link may
 * land there.
 */
function outsideNested(nestedDirs: readonly string[], files: string[]): string[] {
  if (nestedDirs.length === 0 || files.length === 0) return files
  const realNested = nestedDirs.map((d) => realOrNull(d) ?? d)
  const verdict = new Map<string, boolean>()
  return files.filter((f) => {
    const dir = path.dirname(f)
    let ok = verdict.get(dir)
    if (ok === undefined) {
      const real = realOrNull(dir) ?? dir
      ok = !realNested.some((n) => isInside(n, real))
      verdict.set(dir, ok)
    }
    return ok
  })
}

/** Is `abs` the directory `dir` itself or something beneath it? */
function isInside(dir: string, abs: string): boolean {
  if (abs === dir) return true
  return abs.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep)
}

/**
 * Remove every file the output globs match now, before a hit's restore (so the
 * tree ends as cached) and before a miss's run (no stragglers). A file in a
 * declared output path is the task's, by declaration. Nested projects are
 * excluded, as in `resolveOutputs`.
 */
export async function cleanOutputs(args: {
  projectDir: string
  outputs: readonly string[]
  nestedProjectDirs: string[]
  inputs?: OwnInputs | undefined
  committed?: (abs: string) => boolean
  /**
   * What `resolveOutputs` returned for the same arguments with no await since:
   * a stale hit already walked the tree.
   */
  resolved?: readonly string[] | undefined
  /**
   * The command runs next: a directory of this user's the clean opened stays
   * open, or a kept `chmod 555 dist` refuses the command's own write.
   */
  beforeRun?: boolean
  /** Filled with the committed files it found and left (absolute). */
  kept?: string[]
  /**
   * Wall-clock windows (ms) of tasks that ran earlier in this run: each file
   * the clean deletes whose mtime falls in one is reported, with the window's
   * index, to `onWritten` before it goes. One lstat per file, only when given.
   */
  written?:
    | {
        windows: readonly (readonly [number, number])[]
        onWritten: (abs: string, window: number) => void
      }
    | undefined
}): Promise<string[]> {
  const committed = committedPastLinks(
    args.projectDir,
    args.committed ?? committedFiles(undefined, args.projectDir),
  )
  sweepRestoreTemps(args.projectDir, args.outputs, committed)
  // An empty directory under the outputs goes too (a save keeps it), and a
  // FIFO, socket or device: writing a FIFO's path blocks forever.
  const tree =
    args.resolved === undefined
      ? await resolveOutputTree({ ...args, special: true, clearing: true })
      : { files: args.resolved, emptyDirs: [], special: [] }
  const matched = tree.files
  const doomed = [...matched, ...tree.special].filter(
    (f) => !keptCommitted(f, committed, args.kept),
  )
  if (args.written !== undefined) reportWritten(doomed, args.written)
  // `force: true` tolerates ENOENT from overlapping globs. A symlink is
  // unlinked, never followed.
  const removed = await removeAll(doomed, args.projectDir, args.beforeRun)
  await pruneEmptiedDirs(
    args.projectDir,
    removed,
    pruneScope(args.projectDir, args.outputs),
    undefined,
    tree.emptyDirs,
    args.beforeRun,
  )
  // Project-relative paths the outputs reach, for
  // `GitFilesCache.markOutputsChanged`: a committed one kept here is the task's
  // to rewrite, so its index OID no longer vouches for it.
  return matched.map((f) => relPosix(args.projectDir, f))
}

function reportWritten(
  files: readonly string[],
  w: NonNullable<Parameters<typeof cleanOutputs>[0]['written']>,
): void {
  if (files.length === 0) return
  const { windows } = w
  if (windows.length === 0) return
  for (const f of files) {
    const at = lstatOrAbsent(f)?.mtimeMs
    if (at === undefined) continue
    const i = windows.findIndex(([from, to]) => at >= from && at <= to)
    if (i >= 0) w.onWritten(f, i)
  }
}

/** When each folder was last swept: a killed run leaves its temps once. */
const sweptAt = new Map<string, number>()
const SWEPT_FOR_MS = 30_000

/**
 * Remove restore temps (`.vx-tmp-<pid>-<n>`) a killed run left beside an
 * exact-file output. A restore writes one there only across filesystems
 * (EXDEV), and `out/a.txt` reaches no sibling, so it would stay forever. A temp
 * whose writer is alive is left.
 */
export function sweepRestoreTemps(
  base: string,
  outputs: readonly string[],
  committed: (abs: string) => boolean = () => false,
): void {
  const dirs = new Set<string>()
  // A brace of exact files is each of them: `{out/a.txt,out/b.txt}` was no
  // literal, and its temps stayed forever.
  for (const g of outputs.filter((o) => !o.startsWith('!')).flatMap(braceAlternatives)) {
    if (!isLiteralPattern(g)) continue
    dirs.add(path.dirname(path.resolve(base, stripTrailingSlash(normalizeGlob(g)))))
  }
  // A directory resolving out of `base` is not the outputs': a delete never
  // follows a link out.
  let realBase: string | undefined
  for (const dir of dirs) {
    const real = realOrNull(dir)
    if (real === null || !isInside((realBase ??= realOrNull(base) ?? base), real)) continue
    const now = Date.now()
    if (now - (sweptAt.get(dir) ?? 0) < SWEPT_FOR_MS) continue
    sweptAt.set(dir, now)
    let names: string[]
    try {
      names = readdirSync(dir)
    } catch {
      continue
    }
    for (const name of names) {
      const m = /^\.vx-tmp-([0-9a-z]+)-[0-9a-z]+$/.exec(name)
      if (m === null) continue
      const pid = Number.parseInt(m[1]!, 36)
      if (pid === process.pid || writerAlive(pid)) continue
      // vx never deletes a committed file, whatever its name.
      if (committed(path.join(dir, name))) continue
      rmSync(path.join(dir, name), { force: true })
    }
  }
}

/**
 * The `.vx/tmp/` names this process made and uses: a sweep leaves them. Its
 * pid alone does not say so: in a container vx is pid 1 on every run, so a
 * killed run's stage read as live, was never swept, and its leftovers met
 * every restore after ("EEXIST … mkdir '.vx/tmp/1-0/0'").
 */
const heldStages = new Set<string>()

/** Marks a `.vx/tmp/` entry as this process's, in use: `sweepStaging` leaves it. */
export function holdStage(stage: string): void {
  heldStages.add(path.basename(stage))
}

/** The stage is gone: a sweep may take its name. */
export function dropStage(stage: string): void {
  heldStages.delete(path.basename(stage))
}

/**
 * Empty `.vx/tmp/` of the staging directories a killed run left, once per run;
 * a live writer's is left. Nothing of the host's own is in one.
 */
export function sweepStaging(workspaceRoot: string): void {
  const top = path.join(workspaceRoot, '.vx', 'tmp')
  let names: string[]
  try {
    names = readdirSync(top)
  } catch {
    return
  }
  for (const name of names) {
    const m = /^([0-9a-z]+)-[0-9a-z]+$/.exec(name)
    if (m === null) continue
    const pid = Number.parseInt(m[1]!, 36)
    // Under this pid but not this process's: a killed run's (vx is pid 1
    // in every container), as run-lock.ts judges a lock naming our pid.
    if (pid === process.pid ? heldStages.has(name) : writerAlive(pid)) continue
    // Best effort: another user's leftover (a killed `sudo vx run`) refused
    // removal, and every run here failed before it began.
    try {
      removeStage(path.join(top, name))
    } catch (err) {
      // Left for a run that can remove it (a read-only checkout's next run
      // on a writable one); any other failure stops the run.
      if (!denied(err) && (err as NodeJS.ErrnoException).code !== 'EROFS') throw err
    }
  }
}

/**
 * Move a directory to another parent. Linux asks for write on the directory
 * itself there (its `..` moves), which a read-only one refuses even to its
 * owner (EACCES): this user's is opened for the move and closed after.
 */
export function renameDirAcross(from: string, to: string): void {
  try {
    renameSync(from, to)
  } catch (err) {
    const st = denied(err) ? lstatOrAbsent(from) : undefined
    if (st?.isDirectory() !== true || st.uid !== process.getuid?.() || (st.mode & 0o300) === 0o300)
      throw err
    const mode = st.mode & 0o7777
    chmodSync(from, mode | 0o300)
    try {
      renameSync(from, to)
    } catch (again) {
      chmodSync(from, mode)
      throw again
    }
    try {
      chmodSync(to, mode)
    } catch {
      // Moved: a mode left open is no reason to report the move failed.
    }
  }
}

function denied(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code
  return code === 'EACCES' || code === 'EPERM'
}

/**
 * Remove a sandbox's stage, read-only directories of this user's in it
 * included: a task's `chmod 555` output refuses a recursive remove.
 */
export function removeStage(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch (err) {
    if (!denied(err)) throw err
    openForRemove(dir)
    rmSync(dir, { recursive: true, force: true })
  }
}

function openForRemove(dir: string): void {
  const st = lstatOrAbsent(dir)
  if (st?.isDirectory() !== true || st.uid !== process.getuid?.()) return
  if ((st.mode & 0o700) !== 0o700) chmodSync(dir, (st.mode & 0o7777) | 0o700)
  for (const name of readdirSync(dir)) openForRemove(path.join(dir, name))
}

function writerAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * Remove exactly these paths, an ADDITIVE task's recorded rows, never a glob,
 * which would take the upstream files it adds beside. Emptied directories are
 * pruned only inside the declared outputs, stopping at one the upstream still
 * fills.
 */
export async function cleanOutputPaths(args: {
  projectDir: string
  rels: readonly string[]
  outputs: readonly string[]
  committed?: (abs: string) => boolean
  /** Directories the prune leaves standing even when emptied (absolute). */
  keep?: ReadonlySet<string>
  /** Empty directories to remove too (project-relative). */
  emptyDirs?: readonly string[]
}): Promise<void> {
  // Past links as `cleanOutputs` asks: a hit's stale file under `public ->
  // static` is git's as `static/…`, and was deleted when asked as `public/…`.
  const committed = committedPastLinks(
    args.projectDir,
    args.committed ?? committedFiles(undefined, args.projectDir),
  )
  const files = args.rels.map((r) => path.resolve(args.projectDir, r)).filter((f) => !committed(f))
  await pruneEmptiedDirs(
    args.projectDir,
    await removeAll(files, args.projectDir),
    pruneScope(args.projectDir, args.outputs),
    args.keep,
    args.emptyDirs?.map((r) => path.resolve(args.projectDir, r)),
  )
}

/**
 * A file's identity for the additive diff, as `isOutputsCurrent` trusts it:
 * inode and ctime, which no task sets back, beside size and mtime.
 */
export interface OutputStamp {
  size: number
  mtimeMs: number
  ino: number
  ctimeMs: number
  /** What it was, where its second was not over: a write or chmod after bears the same stamp. */
  young?: string
}

/** Whether a file that stands as `was` stamped it was written since, within the second its disk keeps. */
export function rewrittenYoung(file: string, was: OutputStamp): boolean {
  return was.young !== undefined && stateOf(file) !== was.young
}

/** Its mode and bytes: a chmod in that second leaves the stamp as it is too. */
function stateOf(file: string): string | undefined {
  try {
    const st = lstatSync(file)
    // A link is what it says, not what lies behind it.
    return `${st.mode}:${Bun.hash.xxHash3(st.isSymbolicLink() ? readlinkSync(file) : readFileSync(file))}`
  } catch {
    return undefined
  }
}

/**
 * The stamps of every file the outputs select, taken BEFORE an additive task
 * runs, so its additions and changes can be told from what it found. The empty
 * folders go into `emptyDirs`.
 */
export async function stampOutputs(
  args: {
    projectDir: string
    outputs: readonly string[]
    nestedProjectDirs: string[]
    inputs?: OwnInputs | undefined
  },
  emptyDirs?: Set<string>,
): Promise<Map<string, OutputStamp>> {
  const stats = new Map<string, Stats>()
  const files = await filesAnd(
    args.projectDir,
    emptyDirs,
    async (dirs) => (await scanOutputs({ ...args, stats }, dirs)).files,
  )
  return stampFiles(files, stats)
}

/** `stampOutputs` for root-anchored `outputs.workspaceFiles`. */
export async function stampWorkspaceOutputs(
  args: { workspaceRoot: string; outputs: readonly string[]; inputs?: OwnInputs | undefined },
  emptyDirs?: Set<string>,
): Promise<Map<string, OutputStamp>> {
  return stampFiles(
    await filesAnd(args.workspaceRoot, emptyDirs, (dirs) => resolveWorkspaceOutputs(args, dirs)),
  )
}

/**
 * The stamps of the committed files among `files`. No clean deletes one, so a
 * failed attempt's change is what a retry must undo.
 */
export function stampCommitted(
  files: readonly string[],
  committed: (abs: string) => boolean,
): Map<string, OutputStamp> {
  return stampFiles(files.filter(committed))
}

function stampFiles(
  files: readonly string[],
  stats?: ReadonlyMap<string, Stats>,
): Map<string, OutputStamp> {
  const out = new Map<string, OutputStamp>()
  for (const f of files) {
    // Gone between the walk and the stat: not a file the task found.
    const st = stats?.get(f)
    // On a disk that keeps whole seconds the bytes are read too: beside a stat of just now.
    const stamp = st !== undefined && stampGrainMs(st.ctimeMs) === 0 ? asStamp(st) : stampFound(f)
    if (stamp !== undefined) out.set(f, stamp)
  }
  return out
}

/** `stampOf` for a later look to compare with: `young` where a write still to come would keep the rest. */
export function stampFound(file: string): OutputStamp | undefined {
  const stamp = stampOf(file)
  if (
    stamp === undefined ||
    stampGrainMs(stamp.ctimeMs) === 0 ||
    stamp.ctimeMs < Date.now() - racyWindowMs(stamp.ctimeMs, 0)
  )
    return stamp
  const young = stateOf(file)
  return young === undefined ? stamp : { ...stamp, young }
}

/** `file`'s stamp, or undefined when it is not there. */
export function stampOf(file: string): OutputStamp | undefined {
  try {
    return asStamp(lstatSync(file))
  } catch {
    return undefined
  }
}

const asStamp = ({ size, mtimeMs, ino, ctimeMs }: Stats): OutputStamp => ({
  size,
  mtimeMs,
  ino,
  ctimeMs,
})

/**
 * The files an additive task ADDED or CHANGED under its outputs: not in
 * `before`, or with a moved stamp, the proof the hit path already trusts. A
 * rewrite with identical bytes counts (its ctime moved). A file left as found
 * is its own too when `mine` says a save or restore of this task left it so (an
 * incremental emitter keeps unchanged files).
 *
 * Undefined when the run REMOVED a file it found: an artifact holds what a run
 * wrote, never what it took away, so no entry reproduces that run. Unless
 * `wasMine` says another entry of this task left it so: a hit takes such a
 * file away too.
 */
export async function ownOutputsSince(
  args: {
    projectDir: string
    outputs: readonly string[]
    nestedProjectDirs: string[]
    inputs?: OwnInputs | undefined
  },
  before: ReadonlyMap<string, OutputStamp>,
  mine?: (abs: string) => boolean,
  wasMine?: (abs: string, was: OutputStamp) => boolean,
  emptyDirs?: Set<string>,
): Promise<string[] | undefined> {
  const files = await filesAnd(
    args.projectDir,
    emptyDirs,
    async (dirs) => (await scanOutputs(args, dirs)).files,
  )
  return changedSince(files, before, mine, wasMine)
}

/** `ownOutputsSince` for root-anchored `outputs.workspaceFiles`. */
export async function ownWorkspaceOutputsSince(
  args: { workspaceRoot: string; outputs: readonly string[]; inputs?: OwnInputs | undefined },
  before: ReadonlyMap<string, OutputStamp>,
  mine?: (abs: string) => boolean,
  wasMine?: (abs: string, was: OutputStamp) => boolean,
  emptyDirs?: Set<string>,
): Promise<string[] | undefined> {
  const files = await filesAnd(args.workspaceRoot, emptyDirs, (dirs) =>
    resolveWorkspaceOutputs(args, dirs),
  )
  return changedSince(files, before, mine, wasMine)
}

function changedSince(
  after: readonly string[],
  before: ReadonlyMap<string, OutputStamp>,
  mine?: (abs: string) => boolean,
  wasMine?: (abs: string, was: OutputStamp) => boolean,
): string[] | undefined {
  const own: string[] = []
  const found = new Set<string>()
  for (const f of after) {
    const was = before.get(f)
    if (was === undefined) {
      own.push(f)
      continue
    }
    try {
      const st = lstatSync(f)
      found.add(f)
      if (
        st.size !== was.size ||
        st.mtimeMs !== was.mtimeMs ||
        st.ino !== was.ino ||
        st.ctimeMs !== was.ctimeMs ||
        rewrittenYoung(f, was) ||
        mine?.(f) === true
      )
        own.push(f)
    } catch {
      // Vanished since the walk: removed, as one the walk missed is.
    }
  }
  if (found.size === before.size) return own
  if (wasMine === undefined) return undefined
  for (const [f, was] of before) if (!found.has(f) && !wasMine(f, was)) return undefined
  return own
}

/**
 * Up to this many paths a clean removes synchronously: the pool round trip per
 * `rm` cost more than the unlink. Past a few hundred the parallel removal wins.
 */
const SYNC_CLEAN_MAX = 128

/**
 * Where a run moves the outputs it clears before a command (`deferRemovals`),
 * and the unlinks still going. A rename is a name's change; an unlink frees
 * the file's blocks, and under a cold run's load that held the task's slot
 * 0.6 ms for one 220 KB output (the bench's build), against 0.02 ms.
 */
let trash:
  | { dir: string; made: boolean; sweeping: boolean; n: number; going: Set<Promise<void>> }
  | undefined

/**
 * From now on, a clear before a command renames each file into `dir` and
 * unlinks it off the slot. What an earlier process left
 * in `dir` (killed before its unlinks ended) goes too.
 */
export function deferRemovals(dir: string): void {
  if (trash?.dir === dir) return
  if (trash === undefined && !settling) {
    settling = true
    beforeExit(removalsSettled)
  }
  trash = { dir, made: false, sweeping: true, n: 0, going: new Set() }
  const t = trash
  const left = emptyOnce(dir)
    .catch(() => {})
    .finally(() => {
      t.sweeping = false
      t.going.delete(left)
    })
  t.going.add(left)
}

/**
 * Each file of `dir` removed once, then `dir`. Bun's recursive `rm` lists it
 * again until it is empty, which a libfuse disk's never is while a program
 * holds one of the files open (`keptOpen`): the run never ended.
 */
async function emptyOnce(dir: string): Promise<void> {
  // A link's own name goes, never what lies behind it.
  if (lstatOrAbsent(dir)?.isSymbolicLink() === true) return unlink(dir)
  const names = await readdir(dir)
  await Promise.allSettled(names.map((name) => unlink(path.join(dir, name))))
  await rmdir(dir)
}

let settling = false

/** Once every deferred unlink has ended. Never throws. */
async function removalsSettled(): Promise<void> {
  while (trash !== undefined && trash.going.size > 0) await Promise.all(trash.going)
}

/** `f` moved into the trash, its unlink started; false leaves it to the remove (another file system, a refusal). */
function trashed(f: string): boolean {
  const t = trash
  if (t === undefined) return false
  try {
    if (!t.made) {
      // Until the sweep of what an earlier process left ends, a rename
      // could land where it deletes.
      if (t.sweeping) return false
      mkdirSync(t.dir, { recursive: true })
      // Under the workspace: git lists none of it.
      writeFileSync(path.join(t.dir, '.gitignore'), '*\n')
      t.made = true
    }
    const to = path.join(t.dir, `${process.pid}-${t.n++}`)
    renameSync(f, to)
    const gone = unlink(to).catch(() => {})
    t.going.add(gone)
    void gone.finally(() => t.going.delete(gone))
    return true
  } catch (err) {
    // Another file system: every rename would fail the same way.
    if ((err as NodeJS.ErrnoException).code === 'EXDEV') trash = undefined
    return false
  }
}

/**
 * A declared output the process cannot remove (another user's `dist/`, a
 * read-only checkout) is the environment's failure, not an internal error.
 *
 * A directory of this user's that withholds its own write (`chmod 555 dist/ro`,
 * which a hit restores too) gets owner write and search for the remove and its
 * mode back after, as a restore's write does, or the task could never run or
 * restore again. `keepOpen`: the command runs next and gets no mode back, and
 * a file moves into the trash where it can (`deferRemovals`).
 */
async function removeAll(
  all: readonly string[],
  root: string,
  keepOpen = false,
): Promise<string[]> {
  const files = insideRoot(all, root)
  if (files.length === 0) return files
  const removed = removalStarted()
  const reopened: Reopened = new Map()
  const reopen = (dir: string): boolean => reopenDir(dir, reopened)
  const refused = (f: string, err: NodeJS.ErrnoException): UserError => {
    const rel = relPosix(root, f)
    return new UserError(
      `cannot remove declared output ${rel}: ${err.code ?? err.message} — vx clears a task's ` +
        `declared outputs before it runs and before a restore; make the path removable ` +
        `by this user, or stop declaring it as an output`,
    )
  }
  const denied = (err: unknown, f: string): boolean =>
    (err as NodeJS.ErrnoException).code === 'EACCES' && reopen(path.dirname(f))
  try {
    if (files.length <= SYNC_CLEAN_MAX) {
      for (const f of files) {
        removed.going(f)
        if (keepOpen && trashed(f)) continue
        try {
          rmSync(f, { force: true })
        } catch (err) {
          if (!denied(err, f)) throw refused(f, err as NodeJS.ErrnoException)
          try {
            rmSync(f, { force: true })
          } catch (again) {
            throw refused(f, again as NodeJS.ErrnoException)
          }
        }
      }
      return files
    }
    await Promise.all(
      files.map((f) => {
        removed.going(f)
        return rm(f, { force: true })
          .catch((err: NodeJS.ErrnoException) => {
            if (!denied(err, f)) throw err
            return rm(f, { force: true })
          })
          .catch((err: NodeJS.ErrnoException) => {
            throw refused(f, err)
          })
      }),
    )
    return files
  } finally {
    if (!keepOpen) giveBack(reopened)
    if (keepOpen && trash !== undefined && trash.going.size > 0)
      void Promise.all(trash.going).then(removed.ended)
    else removed.ended()
  }
}

/** Directories given missing owner bits for a remove or a walk, with the mode each had. */
type Reopened = Map<string, number>

/** Whether `dir` is now open: this user's, given the owner `bits` it lacked. */
function reopenDir(dir: string, reopened: Reopened, bits = 0o300): boolean {
  if (reopened.has(dir)) return true
  const st = lstatOrAbsent(dir)
  if (st?.isDirectory() !== true || st.uid !== process.getuid?.()) return false
  if ((st.mode & bits) === bits) return false
  reopened.set(dir, st.mode & 0o7777)
  chmodSync(dir, (st.mode & 0o7777) | bits)
  return true
}

function giveBack(reopened: Reopened): void {
  for (const [dir, mode] of reopened) {
    try {
      chmodSync(dir, mode)
    } catch {
      // gone since (the prune removed it): nothing to give back
    }
  }
}

/**
 * The paths whose directory resolves inside `root`. A link inside the project
 * is followed, as the save follows it (turborepo#13042); one leaving the
 * project, or into `.git` or `.vx`, is never deleted through.
 */
function insideRoot(files: readonly string[], root: string): string[] {
  // Resolved only once a directory exists to compare: after a clean (the common
  // restore) none does.
  let realRoot: string | undefined
  const own = new Map<string, boolean>()
  return files.filter((f) => {
    const dir = path.dirname(f)
    let ok = own.get(dir)
    if (ok === undefined) {
      // A directory already gone has nothing to delete through; its path stays
      // so the prune reaches its parents.
      const r = realOrNull(dir)
      if (r === null) ok = true
      else {
        realRoot ??= realOrNull(root) ?? root
        // Where no link moved it, a `.git` is the build's own (inMetadata).
        ok =
          isInside(realRoot, r) &&
          (path.relative(realRoot, r) === path.relative(root, dir) || !inMetadata(r, realRoot))
      }
      own.set(dir, ok)
    }
    return ok
  })
}

/**
 * Remove the directories a clean emptied, and the `emptyDirs` it found,
 * bottom-up, never `root`: a directory where the entry holds a FILE of that
 * name blocks the restore's rename. One holding a stray stays; the restore
 * names it if in the way. With a `scope`, only directories inside it.
 */
async function pruneEmptiedDirs(
  root: string,
  removed: readonly string[],
  scope?: PruneScope,
  keep?: ReadonlySet<string>,
  emptyDirs: readonly string[] = [],
  keepOpen = false,
): Promise<void> {
  const rootResolved = path.resolve(root)
  // LEVEL ORDER: a parent is tried only after all its children, so the last
  // child empties it, at ONE rmdir per directory rather than one per directory
  // per child.
  let level = new Set([...removed.map((f) => path.dirname(f)), ...emptyDirs])
  // A subdirectory of a read-only directory of this user's is removed as
  // `removeAll` removes a file there.
  const reopened: Reopened = new Map()
  const gone = (err: NodeJS.ErrnoException): boolean => err.code === 'ENOENT'
  const denied = (err: NodeJS.ErrnoException, dir: string): boolean =>
    err.code === 'EACCES' && reopenDir(path.dirname(dir), reopened)
  try {
    while (level.size > 0) {
      const parents = new Set<string>()
      const dirs = [...level].filter(
        (dir) =>
          dir !== rootResolved &&
          dir.startsWith(rootResolved + path.sep) &&
          (scope === undefined || inScope(dir, scope)) &&
          keep?.has(dir) !== true,
      )
      if (dirs.length <= SYNC_CLEAN_MAX) {
        for (const dir of dirs) {
          try {
            try {
              rmdirSync(dir)
            } catch (err) {
              if (!denied(err as NodeJS.ErrnoException, dir)) throw err
              rmdirSync(dir)
            }
            parents.add(path.dirname(dir))
          } catch (err) {
            if (gone(err as NodeJS.ErrnoException)) parents.add(path.dirname(dir))
          }
        }
      } else {
        await Promise.all(
          dirs.map(async (dir) => {
            const ok = await rmdir(dir)
              .catch((err: NodeJS.ErrnoException) => {
                if (!denied(err, dir)) throw err
                return rmdir(dir)
              })
              .then(() => true, gone)
            if (ok) parents.add(path.dirname(dir))
          }),
        )
      }
      level = parents
    }
  } finally {
    if (!keepOpen) giveBack(reopened)
  }
}

interface PruneScope {
  base: string
  /** Wildcard globs' roots (`dist` for `dist/**`): prune strictly below. */
  below: string[]
  /** Literal outputs (`out` as a tree): prune the path itself and below. */
  atOrBelow: string[]
  /** Globs with no static directory (`**\/dist/**`): prune what they match. */
  matched: string[]
}

/**
 * Where a clean may prune: only the trees the task declared. A directory above
 * a glob's root or holding a literal output stays: a sibling task may have just
 * made it. A glob's root stays: the task writes under it. A literal's own path
 * goes, each brace alternative alone. A glob rooted at the project (`**\/dist/**`) prunes
 * the directories it matches, as the walk lists them: pruning none left an
 * emptied `dist/old` to be saved, and a stray one made every hit restore.
 */
function pruneScope(base: string, outputs: readonly string[]): PruneScope {
  const scope: PruneScope = { base, below: [], atOrBelow: [], matched: [] }
  // Each brace alternative alone, normalized: as one raw glob, `{./dist,x}/**`
  // matched no walked path and `{dist,x}` only the two roots, so neither pruned.
  for (const g of outputs.filter((o) => !o.startsWith('!')).flatMap(braceAlternatives)) {
    // `literalPath`, as `asTrees` reads it: an escaped `out/\[x\]` is one path.
    const lit = literalPath(normalizeGlob(g))
    if (lit !== null) {
      scope.atOrBelow.push(path.resolve(base, stripTrailingSlash(lit)))
      continue
    }
    const n = normalizeGlob(g)
    const prefix = staticPrefix(n)
    if (prefix !== '.') scope.below.push(path.resolve(base, prefix))
    else scope.matched.push(n)
  }
  return scope
}

/**
 * Whether a clean of `outputs` under `base` (both absolute) takes a directory
 * it emptied: `dist` itself, only what is below it for `dist/**`.
 */
export function clearsDir(base: string, outputs: readonly string[]): (dir: string) => boolean {
  const scope = pruneScope(base, outputs)
  return (dir) => dir !== path.resolve(base) && inScope(dir, scope)
}

function inScope(dir: string, scope: PruneScope): boolean {
  return (
    scope.below.some((r) => dir.startsWith(r + path.sep)) ||
    scope.atOrBelow.some((r) => dir === r || dir.startsWith(r + path.sep)) ||
    (scope.matched.length > 0 && anyTaskGlob(scope.matched)(relPosix(scope.base, dir)))
  )
}

/**
 * Resolve `outputs.workspaceFiles` globs to produced files, anchored at the
 * workspace root with NO project exclusion: workspace outputs are the
 * documented escape hatch.
 */
export async function resolveWorkspaceOutputs(
  args: {
    workspaceRoot: string
    outputs: readonly string[]
    inputs?: OwnInputs | undefined
    clearing?: boolean
  },
  emptyDirs?: Set<string>,
  special?: SpecialProbe,
): Promise<string[]> {
  const { positive, negative } = splitNegations(args.outputs)
  if (positive.length === 0) return []
  const excluded = outputExcludes(positive, negative, 'workspace', args.workspaceRoot)
  const trees = asTrees(positive)
  const absent = refuseDirLinkedOut(args.workspaceRoot, trees, 'workspace', args.inputs)
  const scanned = [
    ...(await scanUnion(
      trees,
      excluded,
      args.workspaceRoot,
      undefined,
      emptyDirs,
      special,
      absent,
      args.clearing,
    )),
  ]
  // Same containment as the project twin, one level out: these globs may cross
  // projects, never the workspace, and `cleanWorkspaceOutputs` deletes what
  // this returns.
  return containedIn(args.workspaceRoot, scanned).sort()
}

/** `resolveOutputTree` for `outputs.workspaceFiles`: the files and the empty directories. */
export async function resolveWorkspaceOutputTree(args: {
  workspaceRoot: string
  outputs: readonly string[]
  /** As `resolveOutputTree`'s. */
  inputs?: OwnInputs | undefined
  /** As `resolveOutputTree`'s. */
  special?: boolean | 'later'
  clearing?: boolean
}): Promise<OutputTree> {
  const emptyDirs = new Set<string>()
  const probe: SpecialProbe | undefined =
    args.special === undefined || args.special === false ? undefined : {}
  const files = await resolveWorkspaceOutputs(args, emptyDirs, probe)
  return treeOf(args.workspaceRoot, files, emptyDirs, args.special, probe)
}

/**
 * `cleanOutputs` for workspace outputs. Returns the removed root-relative paths
 * for `GitFilesCache.markWorkspaceOutputsChanged`.
 */
export async function cleanWorkspaceOutputs(args: {
  workspaceRoot: string
  outputs: readonly string[]
  inputs?: OwnInputs | undefined
  committed?: (abs: string) => boolean
  /** `cleanOutputs`'s `resolved`, from `resolveWorkspaceOutputs`. */
  resolved?: readonly string[] | undefined
  /** As `cleanOutputs`'s. */
  beforeRun?: boolean
  /** As `cleanOutputs`'s. */
  kept?: string[]
  /** As `cleanOutputs`'s. */
  written?: Parameters<typeof cleanOutputs>[0]['written']
}): Promise<string[]> {
  const committed = committedPastLinks(
    args.workspaceRoot,
    args.committed ?? committedFiles(undefined, args.workspaceRoot),
  )
  sweepRestoreTemps(args.workspaceRoot, args.outputs, committed)
  const tree =
    args.resolved === undefined
      ? await resolveWorkspaceOutputTree({ ...args, special: true, clearing: true })
      : { files: args.resolved, emptyDirs: [], special: [] }
  const matched = tree.files
  const doomed = [...matched, ...tree.special].filter(
    (f) => !keptCommitted(f, committed, args.kept),
  )
  if (args.written !== undefined) reportWritten(doomed, args.written)
  await pruneEmptiedDirs(
    args.workspaceRoot,
    await removeAll(doomed, args.workspaceRoot, args.beforeRun),
    pruneScope(args.workspaceRoot, args.outputs),
    undefined,
    tree.emptyDirs,
    args.beforeRun,
  )
  return matched.map((f) => relPosix(args.workspaceRoot, f))
}

function keptCommitted(
  abs: string,
  committed: (abs: string) => boolean,
  kept: string[] | undefined,
): boolean {
  if (!committed(abs)) return false
  kept?.push(abs)
  return true
}

/** False for a path that is not there; a failed look (EIO, ESTALE) left the file out of the key. */
function notThere(err: unknown): false {
  if (LEADS_NOWHERE.has((err as NodeJS.ErrnoException).code ?? '')) return false
  throw err
}

const LEADS_NOWHERE = new Set(['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'ENAMETOOLONG'])

/**
 * The real path of `p`, null when it leads nowhere. Any other failure throws:
 * read as "leads outside", one ESTALE on a network share dropped a folder's
 * files from the saved entry.
 */
function realOrNull(p: string): string | null {
  try {
    return realpathOf(p)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? ''
    // macOS refuses a folder this user may not read, which Linux names: its
    // parent and its own name say the same, for a folder that is no link.
    if (code === 'EACCES' && isDirectory(p)) {
      const parent = realOrNull(path.dirname(p))
      return parent === null ? null : path.join(parent, path.basename(p))
    }
    if (LEADS_NOWHERE.has(code)) return null
    throw err
  }
}

function isDirectory(p: string): boolean {
  try {
    return lstatOrAbsent(p)?.isDirectory() === true
  } catch {
    return false
  }
}

const sortedLists = new WeakMap<readonly string[], boolean>()

/** Whether a listing is in code-unit order, looked at once: a binary search then answers for good. */
function isSorted(of: readonly string[]): boolean {
  const files = sameNames(of)
  let yes = sortedLists.get(files)
  if (yes === undefined)
    sortedLists.set(files, (yes = files.every((f, i) => i === 0 || files[i - 1]! <= f)))
  return yes
}

/**
 * The literals no path in `files` answers (by itself or anything under it). Git
 * lists in order, so a binary search answers; a listing out of code-unit order
 * (git sorts bytes) can hide one, so only a walk says a literal is unanswered.
 */
function unanswered(
  literals: readonly string[],
  files: readonly string[],
  newIgnored?: (lit: string) => boolean,
): string[] {
  return reachingIgnored(
    literals,
    (lit) => {
      const under = `${lit}/`
      return (
        files[lowerBoundOf(files, lit)] === lit ||
        files[lowerBoundOf(files, under)]?.startsWith(under) === true ||
        (!isSorted(files) && files.some((rel) => rel === lit || rel.startsWith(under)))
      )
    },
    newIgnored,
  )
}

/**
 * How a named entry reaches git-ignored files: git lists nothing at or under
 * it, or ignores a new file directly in it (a kept `gen/.gitkeep`).
 */
function reachingIgnored(
  named: readonly string[],
  listed: (entry: string) => boolean,
  newIgnored?: (entry: string) => boolean,
): string[] {
  return named.filter((n) => !listed(n) || newIgnored?.(n) === true)
}

/**
 * The entries of `named` a git-ignored input can be at or under, by the key's
 * rule. Watch asks it, so an ignored file no key reads starts no cycle.
 */
export function namedIgnoredReach(
  root: string,
  named: readonly string[],
  listed: ReadonlySet<string>,
): string[] {
  const held = named.filter((n) => listed.has(n))
  const fresh =
    held.length === 0
      ? new Set<string>()
      : newFilesIgnoredIn(
          root,
          held.map((n) => relPosix(root, n)),
        )
  return reachingIgnored(
    named,
    (n) => listed.has(n),
    (n) => fresh.has(relPosix(root, n)),
  )
}

/**
 * The entries a declaration names outright that git answers nothing for: a
 * literal or a glob's fixed prefix with no listed path under it. Naming it is
 * asking for it, so {@link ignoredInputs} reads it from disk. A broad glob
 * reaches no ignored file: `node_modules` is never walked.
 */
function ignoredReach(
  reach: { prefixes: readonly string[]; literals: readonly string[] },
  listed: readonly string[],
  ignoredIn?: { dir: string; cache: GitFilesCache | undefined },
): readonly string[] {
  let named = outrightMemo.get(reach)
  if (named === undefined) outrightMemo.set(reach, (named = outright(reach)))
  if (named.length === 0) return []
  // Per listing and entries: thousands of tasks share a few declarations.
  let memo = reachMemo.get(listed)
  if (memo === undefined) reachMemo.set(listed, (memo = new Map()))
  const key = named.join('\0')
  const writes = ignoredIn?.cache?.undeclaredWrites ?? false
  const known = memo.get(key)
  let left = known?.writes === writes ? known.left : undefined
  if (left === undefined) {
    // A listed path under an otherwise ignored named directory (`gen/.gitkeep`)
    // must not answer for the whole of it.
    const cache = ignoredIn?.cache
    const newIgnored =
      cache === undefined
        ? undefined
        : (lit: string) => cache.newFilesIgnored(path.resolve(ignoredIn!.dir, lit))
    left = unanswered(named, listed, newIgnored)
    memo.set(key, { writes, left })
  }
  return left
}

/**
 * Whether a key whose input starts at `entry`, a folder of `dir`, reads that
 * folder from disk ({@link ignoredReach}): the files git ignores there are
 * then in it, whatever rule ignores them. So it is where nothing was listed.
 */
export function readsFromDisk(dir: string, entry: string, cache: GitFilesCache): boolean {
  const listed = cache.get(dir)
  if (listed === undefined) return true
  return ignoredReach({ prefixes: [entry], literals: [] }, listed, { dir, cache }).length > 0
}

const reachMemo = new WeakMap<
  readonly string[],
  Map<string, { writes: boolean; left: readonly string[] }>
>()
// A declaration's plan is memoized, so its entries are reckoned once.
const outrightMemo = new WeakMap<object, string[]>()

/**
 * A declaration's literals and fixed prefixes, each once: none for a glob
 * starting with a wildcard or leaving its directory.
 */
function outright(reach: { prefixes: readonly string[]; literals: readonly string[] }): string[] {
  return [
    ...new Set(
      [...reach.literals, ...reach.prefixes].filter(
        (p) => p !== '' && p !== '.' && p !== '..' && !p.startsWith('../') && !path.isAbsolute(p),
      ),
    ),
  ]
}

/**
 * The files on disk under the {@link ignoredReach} entries that `accept` keeps,
 * sorted and absolute, hashed like any untracked file. `node_modules` is no
 * special case: an ignored path named outright
 * (`node_modules/.prisma/client/**`) is an input. lstat, not `exists()`, which
 * is false for a directory. Never memoized: a dependency writes these mid-run.
 * Nothing under `vxDirs` is read, or a task over its own cache dir never hits.
 * Links are not followed, so a link to a directory a glob may reach below is an
 * input itself.
 */
function ignoredInputs(
  root: string,
  reach: readonly string[],
  accept: (rel: string) => boolean,
  linked: (rel: string) => boolean,
  vxDirs: readonly string[] = [],
): string[] {
  const found = new Set<string>()
  const vxOwn = (abs: string) => vxDirs.some((d) => abs === d || abs.startsWith(d + path.sep))
  for (const entry of reach) {
    const abs = path.resolve(root, entry)
    if (vxOwn(abs)) continue
    const st = lstatOrAbsent(abs)
    if (st === undefined) continue
    if (!st.isDirectory()) {
      if ((st.isFile() || st.isSymbolicLink()) && accept(entry)) found.add(abs)
      continue
    }
    try {
      for (const rel of WHOLE_TREE.scanSync({
        cwd: abs,
        onlyFiles: false,
        followSymlinks: false,
        dot: true,
      })) {
        const full = `${entry}/${rel.split(path.sep).join('/')}`
        const file = path.join(abs, rel)
        if (vxOwn(file)) continue
        if (accept(full)) {
          if (isInputOnDisk(file)) found.add(file)
        } else if (linked(full) && dirLinkInput(file, undefined)) found.add(file)
      }
    } catch (err) {
      const e = err as NodeJS.ErrnoException
      if (e.code !== 'EACCES' || e.path === undefined) throw err
      // The walk stops at a directory it cannot list: its files would be in no
      // key. Named as what it is.
      throw new UserError(
        `cannot list input directory ${relPosix(root, path.resolve(abs, e.path))}: EACCES — ` +
          `no key would see the files under it; give this user read and search permission ` +
          `on it (chmod u+rx), or stop declaring it as an input`,
      )
    }
  }
  return [...found].sort()
}

interface ResolveFilesArgs {
  projectDir: string
  workspaceRoot: string
  files: readonly string[] | undefined
  ownOutputs: readonly string[]
  /** Root-relative `outputs.workspaceFiles`, and the project's root-relative directory. */
  ownWorkspaceOutputs: readonly string[]
  projectRel: string
  nestedProjectDirs: string[]
  gitFilesCache?: GitFilesCache
  projectFilesCache?: ProjectFilesCache
}

/**
 * Record the names a fresh `git ls-files` could not decode, and return the set
 * to check against.
 */
function noteUndecodable(
  cache: GitFilesCache | undefined,
  dir: string,
  rels: readonly string[],
): ReadonlySet<string> {
  const abs = rels.map((rel) => path.join(dir, rel))
  if (cache === undefined) return new Set(abs)
  cache.markUndecodable(abs)
  return cache.undecodableNames
}

/**
 * An input whose name is not UTF-8 is one vx cannot open, so it would silently
 * drop out of the key. Named instead, with the way out.
 */
function refuseUndecodable(
  candidates: readonly string[],
  undecodable: ReadonlySet<string> | undefined,
  root: string,
  field: 'files' | 'workspaceFiles',
): void {
  if (undecodable === undefined || undecodable.size === 0) return
  const bad = candidates.filter((abs) => undecodable.has(abs) && undecodableOnDisk(abs))
  if (bad.length === 0) return
  const names = bad.map((abs) => JSON.stringify(relPosix(root, abs)))
  throw new UserError(
    `inputs.${field} matched ${names.join(', ')} in ${root}: the name is not valid UTF-8 ` +
      `(shown with \ufffd), and vx cannot read a file by it. Rename it, or exclude it with a ` +
      `negated glob.`,
  )
}

/** What a `files` declaration and its task's outputs compile to, whatever the project. */
interface FilesPlan {
  positive: string[]
  negative: string[]
  isExcluded: (rel: string) => boolean
  ownOutput: (rel: string) => boolean
  positiveGlobs: Bun.Glob[]
  isPositive: (rel: string) => boolean
  /** The static heads `isPositive` lets in that no entry matches (`passOnlyHeads`). */
  passOnly: string[]
  /** Whether a positive glob may match a path under `rel` (`mayHoldMatch`). */
  mayHold: (rel: string) => boolean
  /** The literal entries, each naming one path (see `unanswered`). */
  literals: string[]
  /** The directories a positive entry reaches; see `InputListing`. */
  prefixes: string[]
  below: (rel: string) => boolean
  /**
   * Whether a project-relative path is an input by the declaration alone. Each
   * path is matched once per plan.
   */
  verdicts: Map<string, boolean>
  /** `excludedBeneath`, memoised: asked only of a path that may be a link. */
  beneath: Map<string, boolean>
  /**
   * Whether a path is under the task's own outputs and not vx's: one git tracks
   * is an input whether or not a glob reaches it, since a hit writes over it. A
   * `!` entry does not take it back: `!dist/**` would drop the committed
   * `dist/LICENSE`, and a hit would write old bytes over an edit.
   */
  ownOnly: Map<string, boolean>
  isIgnored: (rel: string) => boolean
  /** Where a path it takes can be (`scanPrefixes`), or null: anywhere. */
  scan: readonly string[] | null
  /** Whether no untracked path under a directory can be an input (`InputListing.holdsNone`). */
  holdsNone: (rel: string) => boolean
}

/**
 * Whether every untracked path under a directory is taken back by a `!` entry
 * or is the task's own output, memoised per plan. A `!` in the outputs may hand
 * a path under it back to the inputs: not answered from the outputs then.
 */
function holdsNoneOf(
  isExcluded: (rel: string) => boolean,
  ownOutputs: readonly string[],
): (rel: string) => boolean {
  const own = ownOutputs.some((g) => g.startsWith('!')) ? undefined : outputMatcher(ownOutputs)
  const memo = new Map<string, boolean>()
  return (rel) => {
    let none = memo.get(rel)
    if (none === undefined) {
      none = excludedBeneath(isExcluded, rel) || (own !== undefined && excludedBeneath(own, rel))
      memo.set(rel, none)
    }
    return none
  }
}

/**
 * Compiled once per declaration for the process: a handful of `files` lists
 * over thousands of tasks. A refused declaration is never stored, so it throws
 * for every task.
 */
const filesPlans = new Map<string, FilesPlan | null>()

function filesPlan(
  files: readonly string[] | undefined,
  ownOutputs: readonly string[],
): FilesPlan | null {
  const key = JSON.stringify([files ?? null, ownOutputs])
  const memo = filesPlans.get(key)
  if (memo !== undefined) return memo
  const positive: string[] = []
  const negative: string[] = []
  if (files === undefined) {
    positive.push(...DEFAULT_FILE_GLOBS)
  } else {
    for (const entry of files) {
      if (entry.startsWith('!')) negative.push(entry.slice(1))
      else positive.push(entry)
    }
  }
  const isExcluded = anyTaskGlob([...ALWAYS_IGNORE, ...asTrees(negative)])
  // Outputs alone still make a plan: a committed file under them is keyed.
  const plan =
    positive.length === 0 && splitNegations(ownOutputs).positive.length === 0
      ? null
      : {
          positive,
          negative,
          isExcluded,
          // A path the task's own outputs take back with `!` stays an input.
          ownOutput: outputMatcher(ownOutputs),
          positiveGlobs: asTrees(positive).map(globFor),
          isPositive: throughLinks(positive, anyTaskGlob(asTrees(positive))),
          passOnly: passOnlyHeads(positive),
          mayHold: mayHoldMatch(positive),
          ...reachOf(positive),
          verdicts: new Map<string, boolean>(),
          beneath: new Map<string, boolean>(),
          ownOnly: new Map<string, boolean>(),
          isIgnored: anyTaskGlob(ALWAYS_IGNORE),
          scan: scanPrefixes(positive, ownOutputs),
          holdsNone: holdsNoneOf(isExcluded, ownOutputs),
        }
  filesPlans.set(key, plan)
  return plan
}

/**
 * The static prefixes of a plan's inputs and own outputs, or null when one
 * has none (`**\/*.ts`): only a path under one, or a directory on the way
 * to one (a link git lists as one path), can be taken. A per-file task
 * (`test/a.test.ts`) asked every path of its project and kept a verdict for
 * each: 3,000 such tasks in one project held 1 GB.
 */
function scanPrefixes(positive: readonly string[], ownOutputs: readonly string[]): string[] | null {
  const globs = [...positive, ...splitNegations(ownOutputs).positive].flatMap(braceAlternatives)
  const prefixes: string[] = []
  for (const g of asTrees(globs)) {
    const p = staticPrefix(g)
    if (p === '/' || path.isAbsolute(p) || p === '..' || p.startsWith('../')) return null
    // `config/app*.json` starts further on than its folder, which may hold a
    // file of every package's. A pattern that goes deeper takes any linked
    // folder beside its own (`mayHoldMatch`).
    const last = g.slice(p === '.' ? 0 : p.length + 1)
    const start = last.includes('/') || last.includes('**') ? p : fixedStart(g)
    if (start === '.' || start === '') return null
    prefixes.push(start)
  }
  // A range is every path starting with its prefix: sorted, one a kept prefix
  // starts is in its range already (a literal's `x/**` beside `x`, or a
  // Turbo list's `src/**/*.ts` and `src/**/*.tsx`). Each range is then walked once.
  prefixes.sort()
  const kept: string[] = []
  for (const p of prefixes)
    if (kept.length === 0 || !p.startsWith(kept[kept.length - 1]!)) kept.push(p)
  return kept
}

const sortedListings = new WeakMap<readonly string[], boolean>()

/**
 * The indexes of `gitFiles` that `scan` reaches, ascending, or undefined to
 * ask every path: a listing out of JS order (a name past U+FFFF sorts apart
 * in git's bytes) has no ranges to trust.
 */
function scanIndexes(
  scan: readonly string[] | null,
  gitFiles: readonly string[],
): number[] | undefined {
  if (scan === null) return undefined
  let sorted = sortedListings.get(gitFiles)
  if (sorted === undefined) {
    sorted = true
    for (let i = 1; i < gitFiles.length && sorted; i++) sorted = gitFiles[i - 1]! < gitFiles[i]!
    sortedListings.set(gitFiles, sorted)
  }
  if (!sorted) return undefined
  const picks: number[] = []
  for (const p of scan) {
    for (let i = lowerBoundOf(gitFiles, p); i < gitFiles.length && gitFiles[i]!.startsWith(p); i++)
      picks.push(i)
    for (let s = p.indexOf('/'); s !== -1; s = p.indexOf('/', s + 1)) {
      const i = lowerBoundOf(gitFiles, p.slice(0, s))
      if (gitFiles[i] === p.slice(0, s)) picks.push(i)
    }
    // Most of the listing: one pass over it costs less than ordering the picks.
    if (picks.length * 2 > gitFiles.length) return undefined
  }
  // The directories on the way sort before their ranges.
  picks.sort((a, b) => a - b)
  let n = 0
  for (let i = 0; i < picks.length; i++)
    if (i === 0 || picks[i] !== picks[n - 1]) picks[n++] = picks[i]!
  picks.length = n
  return picks
}

/**
 * `isPositive`, and each path a glob's static directory passes through: git
 * lists a linked directory as one path, so `lib/**` over `lib -> ../shared`
 * would match nothing. The link is then an input, keying every file behind it.
 */
function throughLinks(
  positive: readonly string[],
  isPositive: (rel: string) => boolean,
): (rel: string) => boolean {
  const through = throughHeads(positive)
  return through.size === 0 ? isPositive : (rel) => isPositive(rel) || through.has(rel)
}

function throughHeads(positive: readonly string[]): Set<string> {
  const through = new Set<string>()
  // Each brace alternative by its own prefix: whole, `{lib,src}/**` has none.
  for (const g of positive.flatMap(braceAlternatives)) {
    const prefix = staticPrefix(g)
    if (prefix === '.' || prefix === '' || path.isAbsolute(prefix)) continue
    const parts = prefix.split('/')
    for (let i = 1; i <= parts.length; i++) through.add(parts.slice(0, i).join('/'))
  }
  return through
}

/**
 * The heads `throughLinks` lets in that no entry matches: each is an input
 * only as a link to a directory. A file there (`i/b` beside `i/b/*.js`)
 * keyed the task and re-ran it on every edit.
 */
function passOnlyHeads(positive: readonly string[]): string[] {
  const through = throughHeads(positive)
  if (through.size === 0) return []
  const matches = anyTaskGlob(asTrees(positive))
  return [...through].filter((t) => !matches(t))
}

/** `heads` under `dir`, absolute; undefined for none. */
function headsUnder(heads: readonly string[], dir: string): Set<string> | undefined {
  return heads.length === 0 ? undefined : new Set(heads.map((h) => path.join(dir, h)))
}

/**
 * Whether a positive glob may match under `rel`, by each alternative's prefix
 * and depth. A link below a prefix is listed as one path, so a link to a
 * directory there is an input (`dirLinkInput`). Generous on purpose: a wrong
 * yes costs one lookup.
 *
 * Asked of every path no glob takes, so the prefixes are a map walked by the
 * path's own `/`s, not a scan of every prefix per path.
 */
export function mayHoldMatch(positive: readonly string[]): (rel: string) => boolean {
  // A prefix ends in `/` or is empty, so the ones a path starts with end at its
  // own `/`s.
  const byPrefix = new Map<string, { deep: boolean; depth: number }>()
  for (const r of holdReach(positive)) {
    const seen = byPrefix.get(r.prefix)
    if (seen === undefined) byPrefix.set(r.prefix, { deep: r.deep, depth: r.depth })
    else {
      seen.deep ||= r.deep
      seen.depth = Math.max(seen.depth, r.depth)
    }
  }
  if (byPrefix.size === 0) return () => false
  return (rel) => {
    let slashes = 0
    for (let i = 0; i < rel.length; i++) if (rel.charCodeAt(i) === 47) slashes++
    const depth = slashes + 1
    let r = rel.length > 0 ? byPrefix.get('') : undefined
    if (r !== undefined && (r.deep || depth < r.depth)) return true
    for (let i = rel.indexOf('/'); i !== -1 && i < rel.length - 1; i = rel.indexOf('/', i + 1)) {
      r = byPrefix.get(rel.slice(0, i + 1))
      if (r !== undefined && (r.deep || depth < r.depth)) return true
    }
    return false
  }
}

/** Each positive alternative's fixed prefix (`''` or ending in `/`), whether it has a `**`, and its depth. */
export function holdReach(
  positive: readonly string[],
): { prefix: string; deep: boolean; depth: number }[] {
  return asTrees(positive.flatMap(braceAlternatives)).map((g) => {
    const prefix = staticPrefix(g)
    return {
      prefix: prefix === '.' ? '' : `${prefix}/`,
      deep: g.includes('**'),
      depth: g.split('/').length,
    }
  })
}

/** A name no file holds: only a `!` entry that takes back a whole tree matches it. */
const BENEATH = '\0'

/**
 * Whether the `!` entries take back every path under `rel`, a link to a
 * directory: a negation applies to the files behind it, never the link's own
 * name. Two depths, so `!l/*` alone keeps the link.
 */
function excludedBeneath(isExcluded: (rel: string) => boolean, rel: string): boolean {
  return isExcluded(`${rel}/${BENEATH}`) && isExcluded(`${rel}/${BENEATH}/${BENEATH}`)
}

/**
 * Whether `abs` is a link to a directory. A trusted OID answers for a tracked
 * file with no syscall.
 */
function dirLinkInput(abs: string, oids: ReadonlyMap<string, string> | undefined): boolean {
  const oid = oids?.get(abs)
  if (oid !== undefined && !oid.startsWith('120000:')) return false
  try {
    if (!lstatSync(abs).isSymbolicLink()) return false
  } catch {
    return false
  }
  try {
    // One git holds that leads nowhere yet may lead to a folder once a task made
    // it: dropped, a clean checkout's key named no file and replayed its first
    // build. An untracked one is an editor's lock.
    return statOrAbsent(abs)?.isDirectory() ?? oid !== undefined
  } catch {
    // A loop.
    return false
  }
}

/**
 * The ones of `rels` (from the root) that `declaresInput` can take through these
 * root-anchored globs. With a list of its own per package (`dist/<name>/**`),
 * asking each of every changed path took 4,000 packages 32 s.
 */
export function underRootGlobs(
  rels: readonly string[],
  globs: readonly string[],
): readonly string[] {
  const scan = scanPrefixes(
    globs.filter((g) => !g.startsWith('!')),
    [],
  )
  return scan === null ? rels : startingWith(rels, scan)
}

/**
 * Whether a changed path is one of a task's declared file inputs, by
 * `projectRel` against `files` and `workspaceRel` against `workspaceFiles`
 * (null skips that half). A committed path under the task's own outputs counts.
 * `--affected` seeds a task with it.
 */
export function declaresInput(
  task: TaskConfig,
  projectRel: string | null,
  workspaceRel: string | null,
  /**
   * A link to a directory, now or before: a glob that may reach below keys what
   * is behind it.
   */
  dirLink = false,
  /** Git does not track the path, so under the task's own outputs it is no input. */
  untracked = false,
  /**
   * The task's project directory: a `workspaceFiles` glob reaches its
   * `outputs.files` too, which the key leaves out.
   */
  projectDir?: string,
): boolean {
  const inputs = task.inputs
  if (inputs === undefined) return false
  if (projectRel !== null) {
    // Under the task's own outputs the key folds only what git tracks.
    const plan = filesPlan(inputs.files, task.outputs?.files ?? [])
    // A glob head no entry matches is an input only as a link to a directory.
    const head = plan !== null && !dirLink && plan.passOnly.includes(projectRel)
    // An untracked directory whose every path is the task's own output (a
    // `dist/` that is its own clone) holds no file the key folds. A `!` in the
    // outputs may hand a path under it back to the inputs: not asked then.
    const ownTree =
      plan !== null &&
      dirLink &&
      untracked &&
      !(task.outputs?.files ?? []).some((g) => g.startsWith('!')) &&
      excludedBeneath(plan.ownOutput, projectRel)
    if (
      plan !== null &&
      !ownTree &&
      ((!head && inPlan(plan, projectRel, '', dirLink)) ||
        (!untracked && ownOnly(plan, projectRel)))
    ) {
      return true
    }
    if (
      plan !== null &&
      dirLink &&
      plan.mayHold(projectRel) &&
      !ownTree &&
      !excludedBeneath(plan.isExcluded, projectRel)
    ) {
      return true
    }
  }
  if (
    !untracked &&
    workspaceRel !== null &&
    (task.outputs?.workspaceFiles?.length ?? 0) > 0 &&
    rootOutputMatcher(task.outputs!.workspaceFiles!)(workspaceRel)
  )
    return true
  const ws = inputs.workspaceFiles
  if (workspaceRel === null || ws === undefined || ws.length === 0) return false
  if (!workspaceMatcher(ws)(workspaceRel, dirLink)) return false
  // As for `files`: under its own outputs the key folds only a tracked path.
  return !untracked || !ownWorkspaceOutput(task, workspaceRel, projectDir)
}

const rootOutputMatchers = new WeakMap<readonly string[], (rel: string) => boolean>()

/** `outputMatcher`, once per task: `--affected` asks it of every changed path. */
function rootOutputMatcher(globs: readonly string[]): (rel: string) => boolean {
  let m = rootOutputMatchers.get(globs)
  if (m === undefined) rootOutputMatchers.set(globs, (m = outputMatcher(globs)))
  return m
}

/** Asked only of an untracked path a `workspaceFiles` glob matched: rare, so not memoised. */
function ownWorkspaceOutput(task: TaskConfig, rel: string, projectDir?: string): boolean {
  const outputs = task.outputs
  if (outputMatcher(outputs?.workspaceFiles ?? [])(rel)) return true
  if (projectDir === undefined) return false
  return underProject(projectDir, outputMatcher(outputs?.files ?? []))(rel)
}

/**
 * Whether a task's `workspaceFiles` may name a file under `dir`: a nested
 * repository is reported as that one path. By static prefixes, so a descending
 * glob counts.
 */
export function workspaceFilesReachInto(task: TaskConfig, dir: string): boolean {
  const ws = task.inputs?.workspaceFiles
  if (ws === undefined || ws.length === 0) return false
  const { positive, negative } = splitNegations(ws)
  if (!reaches(reachOf(positive).prefixes, dir)) return false
  // A `!` that takes back every path under it keys none of its files.
  return (
    negative.length === 0 ||
    !excludedBeneath(anyTaskGlob([...WORKSPACE_ALWAYS_IGNORE, ...asTrees(negative)]), dir)
  )
}

/** The paths a task names outright: where a gitignored input can be. */
export function namedOutright(task: TaskConfig): { files: string[]; workspaceFiles: string[] } {
  const inputs = task.inputs
  const plan = inputs === undefined ? null : filesPlan(inputs.files, task.outputs?.files ?? [])
  const ws = inputs?.workspaceFiles ?? []
  return {
    files: plan === null ? [] : outright(plan),
    workspaceFiles: ws.length === 0 ? [] : outright(reachOf(splitNegations(ws).positive)),
  }
}

function inPlan(plan: FilesPlan, rel: string, abs: string, dirLink?: boolean): boolean {
  let input = plan.verdicts.get(rel)
  if (input === undefined) {
    input = plan.isPositive(rel) && !plan.isExcluded(rel) && !plan.ownOutput(rel)
    plan.verdicts.set(rel, input)
  }
  return input && !(takenBeneath(plan, rel) && (dirLink ?? dirLinkInput(abs, undefined)))
}

/** Whether the `!` entries take back every path under `rel`, memoised per plan. */
function takenBeneath(plan: FilesPlan, rel: string): boolean {
  if (plan.negative.length === 0) return false
  let taken = plan.beneath.get(rel)
  if (taken === undefined) plan.beneath.set(rel, (taken = excludedBeneath(plan.isExcluded, rel)))
  return taken
}

/**
 * A link to a directory that a positive glob matches by its name (`src/**`
 * over `src/l`) while the `!` entries take back every path beneath it
 * (`!src/l/**`): out. A negation is asked of what is under a directory link,
 * never its name, as of a real directory's files there.
 */
function linkTakenBack(
  negative: readonly string[],
  isExcluded: (rel: string) => boolean,
  rel: string,
  abs: string,
  oids?: ReadonlyMap<string, string>,
): boolean {
  if (negative.length === 0) return false
  // A trusted OID that is no link's answers with no match and no syscall.
  const oid = oids?.get(abs)
  if (oid !== undefined && !oid.startsWith('120000:')) return false
  return excludedBeneath(isExcluded, rel) && dirLinkInput(abs, oids)
}

/**
 * The committed files under the task's own outputs that no input glob names,
 * each by the index OID git holds for it, where its bytes on disk differ: a
 * build that rewrites `dist/index.js.map` with new bytes each run moved its
 * own next key by its bytes, and never hit. What git holds still moves the
 * key on a staged or committed edit (turborepo#14831). The caller keys by
 * these only where the bytes on disk are the ones stamped under that key, so
 * a hand edit still moves it. A file an input glob names keeps its bytes:
 * `src/**` over `src/gen.ts` is the user's to edit. Undefined when none.
 */
export function committedOutputOids(
  task: TaskConfig,
  projectDir: string,
  workspaceRoot: string,
  /** In order: what the task's inputs resolved to, or, with `gone`, files no longer there. */
  files: readonly string[],
  staged: ReadonlyMap<string, string>,
  gone = false,
): Map<string, string> | undefined {
  const outputs = task.outputs?.files ?? []
  const rootOutputs = task.outputs?.workspaceFiles ?? []
  if (outputs.length === 0 && rootOutputs.length === 0) return undefined
  const plan = filesPlan(task.inputs?.files, outputs)
  const base = projectDir.endsWith(path.sep) ? projectDir : projectDir + path.sep
  let out: Map<string, string> | undefined
  const ws = task.inputs?.workspaceFiles
  const named = ws === undefined || ws.length === 0 ? undefined : workspaceMatcher(ws)
  const offer = (abs: string): void => {
    const rel = abs.startsWith(base) ? abs.slice(base.length) : undefined
    if (rel !== undefined && plan?.isPositive(rel) === true && !plan.isExcluded(rel)) return
    if (named?.(relPosix(workspaceRoot, abs), false) === true) return
    if (files[lowerBoundOf(files, abs)] !== abs && !files.includes(abs)) return
    // With `gone`, git may hold it no more: a `git add -A` beside the run
    // staged its deletion, and the task's start was then `undefined`.
    const oid = staged.get(abs)
    if (oid !== undefined) (out ??= new Map()).set(abs, oid)
  }
  // The changed set is a handful of files beside a task's thousands: each is
  // asked whether it is an own output first, then found among the inputs.
  const names = gone ? files : []
  if (plan !== null && outputs.length > 0)
    for (const abs of gone ? files.filter((f) => f.startsWith(base)) : changedNames(staged, base))
      if (ownOnly(plan, abs.slice(base.length))) offer(abs)
  if (rootOutputs.length > 0) {
    const takes = outputMatcher(rootOutputs)
    const near = gone ? names : changedUnder(staged, workspaceRoot, rootOutputs)
    for (const abs of near) if (takes(relPosix(workspaceRoot, abs))) offer(abs)
  }
  return out
}

const keysOf = new WeakMap<ReadonlyMap<string, string>, string[]>()

/**
 * The keys of `map` in order, taken once: 9,000 tasks each looked through
 * 15,000 changed files. A map that grew or shrank since is taken again. With
 * `base` (ends in a separator), those under it only.
 */
export function changedNames(map: ReadonlyMap<string, string>, base = ''): readonly string[] {
  let keys = keysOf.get(map)
  if (keys === undefined || keys.length !== map.size)
    keysOf.set(map, (keys = [...map.keys()].sort()))
  if (base === '') return keys
  const from = lowerBoundOf(keys, base)
  let to = from
  while (keys[to]?.startsWith(base) === true) to++
  return keys.slice(from, to)
}

/**
 * The changed files the fixed starts of `patterns` can reach: every task with
 * an output at the root looked through every edited file of the repository.
 */
export function changedUnder(
  map: ReadonlyMap<string, string>,
  root: string,
  patterns: readonly string[],
): readonly string[] {
  const out = new Set<string>()
  for (const p of patterns.filter((g) => !g.startsWith('!')).flatMap(braceAlternatives)) {
    const head = isLiteralPattern(p) ? stripTrailingSlash(normalizeGlob(p)) : staticPrefix(p)
    if (head === '.' || head === '') return changedNames(map)
    const abs = path.resolve(root, head)
    if (map.has(abs)) out.add(abs)
    for (const f of changedNames(map, abs + path.sep)) out.add(f)
  }
  return [...out]
}

/** `FilesPlan.ownOnly`, memoised: asked only of a path `inPlan` refused. */
function ownOnly(plan: FilesPlan, rel: string): boolean {
  let own = plan.ownOnly.get(rel)
  if (own === undefined) {
    own = plan.ownOutput(rel) && !plan.isIgnored(rel)
    plan.ownOnly.set(rel, own)
  }
  return own
}

const workspaceMatchers = new Map<string, (rel: string, dirLink: boolean) => boolean>()

function workspaceMatcher(decl: readonly string[]): (rel: string, dirLink: boolean) => boolean {
  const key = JSON.stringify(decl)
  let m = workspaceMatchers.get(key)
  if (m !== undefined) return m
  const { positive, negative } = splitNegations(decl)
  const isPositive = throughLinks(positive, anyTaskGlob(asTrees(positive)))
  const head = new Set(passOnlyHeads(positive))
  const mayHold = mayHoldMatch(positive)
  const isExcluded = anyTaskGlob([...WORKSPACE_ALWAYS_IGNORE, ...asTrees(negative)])
  const takesBack = (rel: string): boolean =>
    negative.length > 0 && excludedBeneath(isExcluded, rel)
  m = (rel, dirLink) =>
    (isPositive(rel) &&
      (dirLink || !head.has(rel)) &&
      !isExcluded(rel) &&
      !(dirLink && takesBack(rel))) ||
    (dirLink && mayHold(rel) && !excludedBeneath(isExcluded, rel))
  workspaceMatchers.set(key, m)
  return m
}

async function resolveFiles(
  args: ResolveFilesArgs,
): Promise<{ files: string[]; listing?: InputListing }> {
  const plan = filesPlan(args.files, args.ownOutputs)
  if (plan === null) return { files: [] }
  const { isExcluded, ownOutput, positiveGlobs, isPositive } = plan

  const nested = inNestedProject(args.projectDir, args.nestedProjectDirs)
  // Its root-anchored outputs that land in the project, as `files` sees them.
  const ownWsOutput = inProject(args.projectRel, outputMatcher(args.ownWorkspaceOutputs))

  // Everything below the snapshot that decides the result: the project, its
  // declaration, its own outputs and the boundaries.
  const memoKey = filesMemoKey(
    args.projectDir,
    plan,
    args.ownOutputs,
    args.ownWorkspaceOutputs,
    args.nestedProjectDirs,
  )
  let gitFiles = args.gitFilesCache?.snapshotFor(args.projectDir, positiveGlobs, isExcluded)
  let undecodable = args.gitFilesCache?.undecodableNames
  if (gitFiles !== undefined) {
    const memo = args.projectFilesCache?.get(memoKey)
    // Identity, not equality: a re-enumeration hands back a new array, and that
    // is when inputs must be walked again.
    if (memo !== undefined && memo.snapshot === gitFiles) {
      return {
        files: withIgnored(
          args.projectDir,
          memo.result,
          ignoredReach(plan, gitFiles, { dir: args.projectDir, cache: args.gitFilesCache }),
          plan,
          nested,
          ownWsOutput,
          args.gitFilesCache,
        ),
        listing: listingFor(
          args,
          gitFiles,
          plan,
          nested,
          ownWsOutput,
          absentFrom.get(memo.result) ?? [],
        ),
      }
    }
  }
  if (gitFiles === undefined) {
    // Mid-run re-enumeration, or a project git's workspace-wide pass did not
    // see (a submodule): spawned in the project dir. Its OIDs are NOT trusted
    // (no fresh `git status` vouches); these files fall back to `hashFile`,
    // which computes the same blob OID.
    const listed = projectListing(args.projectDir, args.workspaceRoot, args.gitFilesCache)
    gitFiles = listed.files
    undecodable = listed.undecodable
  }
  // A LITERAL entry names one file, so matching nothing is unambiguous (a glob
  // may legitimately match nothing). Tracked because the globs FILTER git's
  // set: naming a gitignored file folds nothing, silently, and the task replays
  // a stale artifact. Git prints normalized relative paths, so a join is
  // concatenation (`path.resolve` per file was ~27 ms of a warm run).
  const base =
    path.sep === '/' &&
    path.isAbsolute(args.projectDir) &&
    path.normalize(args.projectDir) === args.projectDir
      ? args.projectDir.endsWith('/')
        ? args.projectDir
        : `${args.projectDir}/`
      : undefined
  const candidates: string[] = []
  const verdicts = plan.verdicts
  const committed = committedFiles(args.gitFilesCache, args.projectDir)
  const oids = args.gitFilesCache?.oidsFor(args.projectDir)
  const paths = base === undefined ? undefined : args.gitFilesCache?.absPaths(gitFiles)
  const picks = scanIndexes(plan.scan, gitFiles)
  const count = picks === undefined ? gitFiles.length : picks.length
  for (let j = 0; j < count; j++) {
    const i = picks === undefined ? j : picks[j]!
    const rel = gitFiles[i]!
    let input = verdicts.get(rel)
    if (input === undefined) {
      input = isPositive(rel) && !isExcluded(rel) && !ownOutput(rel)
      verdicts.set(rel, input)
    }
    if (nested(rel) || ownWsOutput(rel)) continue
    const abs = base === undefined ? path.resolve(args.projectDir, rel) : (paths?.[i] ?? base + rel)
    if (!input && !ownOnly(plan, rel)) {
      if (
        plan.mayHold(rel) &&
        !excludedBeneath(isExcluded, rel) &&
        !ownOutput(rel) &&
        dirLinkInput(abs, oids)
      ) {
        candidates.push(paths === undefined ? abs : (paths[i] = abs))
      }
      continue
    }
    if (!input && !committed(abs)) continue
    candidates.push(paths === undefined ? abs : (paths[i] = abs))
  }
  const reach = ignoredReach(plan, gitFiles, { dir: args.projectDir, cache: args.gitFilesCache })
  refuseUndecodable(candidates, undecodable, args.projectDir, 'files')
  // Existence check only for paths without a trusted OID: a clean tracked file
  // exists. `git ls-files -s` can list a staged entry whose file is gone.
  // A trusted OID that is no link's needs no other look (`linkTakenBack`).
  const heads = headsUnder(plan.passOnly, args.projectDir)
  const missing: string[] = []
  const resolved = candidates.filter((abs) => {
    const oid = oids?.get(abs)
    if (heads?.has(abs) === true && !dirLinkInput(abs, oids)) return false
    if (oid !== undefined && !oid.startsWith('120000:')) return true
    if (oid === undefined && !inputOnDisk(abs, args.gitFilesCache)) {
      // Git's status saw it there as the snapshot was taken: gone since.
      if (args.gitFilesCache?.presentAtSnapshot(abs) === true) missing.push(abs)
      return false
    }
    const rel = relPosix(args.projectDir, abs)
    return !(takenBeneath(plan, rel) && dirLinkInput(abs, oids))
  })
  // Git's slice comes sorted and a common prefix keeps it so: one pass proves
  // it.
  for (let i = 1; i < resolved.length; i++) {
    if (resolved[i - 1]! > resolved[i]!) {
      resolved.sort()
      break
    }
  }
  if (missing.length > 0) absentFrom.set(resolved, missing)
  args.projectFilesCache?.set(memoKey, { snapshot: gitFiles, result: resolved })
  return {
    files: withIgnored(
      args.projectDir,
      resolved,
      reach,
      plan,
      nested,
      ownWsOutput,
      args.gitFilesCache,
    ),
    listing: listingFor(args, gitFiles, plan, nested, ownWsOutput, missing),
  }
}

/**
 * What of `positive` reaches the ignored files under `reach`: each entry on
 * its own, as `braceAlternatives` splits them. By the whole declaration,
 * `['**', 'gen/*.ts']` took every ignored file in `gen`.
 */
function namingIgnored(
  positive: readonly string[],
  reach: readonly string[],
): { takes: (rel: string) => boolean; mayHold: (rel: string) => boolean } {
  const heads = new Set(reach)
  const named = positive.flatMap(braceAlternatives).filter((g) => {
    const own = reachOf([g])
    return [...own.literals, ...own.prefixes].some((h) => heads.has(h))
  })
  return { takes: throughLinks(named, anyTaskGlob(asTrees(named))), mayHold: mayHoldMatch(named) }
}

/** The resolved files, plus the gitignored ones the declaration names outright. */
function withIgnored(
  projectDir: string,
  resolved: readonly string[],
  reach: readonly string[],
  plan: FilesPlan,
  nested: (rel: string) => boolean,
  ownWsOutput: (rel: string) => boolean,
  cache: GitFilesCache | undefined,
): string[] {
  if (reach.length === 0) return [...resolved]
  const named = namingIgnored(plan.positive, reach)
  const extra = ignoredInputs(
    projectDir,
    reach,
    (rel) =>
      named.takes(rel) &&
      inPlan(plan, rel, path.join(projectDir, rel)) &&
      !nested(rel) &&
      !ownWsOutput(rel),
    (rel) =>
      named.mayHold(rel) &&
      plan.mayHold(rel) &&
      !excludedBeneath(plan.isExcluded, rel) &&
      !plan.ownOutput(rel) &&
      !nested(rel) &&
      !ownWsOutput(rel),
    cache?.vxDirs,
  )
  return extra.length === 0 ? [...resolved] : mergeSorted(resolved, extra)
}

function listingFor(
  args: { projectDir: string; workspaceRoot: string; gitFilesCache?: GitFilesCache | undefined },
  listed: readonly string[],
  plan: FilesPlan,
  nested: (rel: string) => boolean,
  ownWsOutput: (rel: string) => boolean,
  missing: readonly string[],
): InputListing {
  const root = args.projectDir
  let committed: ((abs: string) => boolean) | undefined
  return {
    root,
    workspaceRoot: args.workspaceRoot,
    listed,
    missing,
    isInput: (rel) =>
      (inPlan(plan, rel, path.join(root, rel)) ||
        (ownOnly(plan, rel) &&
          (committed ??= committedFiles(args.gitFilesCache, root))(path.join(root, rel)))) &&
      !ownWsOutput(rel),
    linked: (rel) =>
      plan.mayHold(rel) &&
      !excludedBeneath(plan.isExcluded, rel) &&
      !plan.ownOutput(rel) &&
      !ownWsOutput(rel),
    nested,
    prefixes: plan.prefixes,
    below: plan.below,
    literals: plan.literals,
    holdsNone: plan.holdsNone,
    git: args.gitFilesCache,
  }
}

/**
 * `Bun.Glob` decodes a non-UTF-8 name lossily, so the path names no file and
 * the output would silently drop out of the artifact (turborepo#9345's output
 * half). `undecodableOnDisk` tells it from a file that left mid-scan.
 * `clearing`: the walk feeds a clean or restore.
 */
function refuseUndecodableOutput(abs: string, clearing: boolean): void {
  if (!undecodableOnDisk(abs)) return
  const why = clearing
    ? 'vx cannot clear a file by it before the task runs or a hit restores'
    : 'vx cannot save a file by it'
  throw new UserError(
    `outputs matched ${JSON.stringify(abs)}: the name is not valid UTF-8 (shown with ` +
      `\ufffd), and ${why}. Rename it, or keep it out of the outputs.`,
  )
}

/**
 * Is `abs`, a lossy spelling, something on disk whose name or an ancestor's is
 * not UTF-8? Read raw names from the deepest reachable ancestor. Only a failed
 * stat gets here, off every warm path.
 */
function undecodableOnDisk(abs: string): boolean {
  let dir = path.dirname(abs)
  let next = path.basename(abs)
  while (!existsOnDisk(dir)) {
    const parent = path.dirname(dir)
    if (parent === dir) return false
    next = path.basename(dir)
    dir = parent
  }
  let raw: Buffer[]
  try {
    raw = readdirSync(dir, { encoding: 'buffer' })
  } catch {
    return false
  }
  const lossy = new TextDecoder('utf-8', { ignoreBOM: true })
  for (const name of raw) {
    if (lossy.decode(name) !== next) continue
    try {
      FATAL_UTF8.decode(name)
    } catch {
      return true
    }
  }
  return false
}

/** The listing a task's inputs were filtered from, and how to read it again. */
export interface InputListing {
  root: string
  /** Where git's location variables point; `root` in a repository below it is listed without them. */
  workspaceRoot: string
  /** Root-relative paths, as git listed them. */
  listed: readonly string[]
  /**
   * Inputs `listed` names that git's status saw on disk and the resolution
   * found absent, absolute: gone since the snapshot. Set once the files
   * resolve.
   */
  missing?: readonly string[]
  isInput: (rel: string) => boolean
  /**
   * Whether a link to a directory at `rel` is an input: a glob may match below
   * it though its name fits none.
   */
  linked: (rel: string) => boolean
  nested: (rel: string) => boolean
  /** Root-relative directories a positive entry reaches, `''` for the root. */
  prefixes: readonly string[]
  /** Whether an entry can match below the directory `rel`: `packages/*\/package.json` cannot in `packages/a/src`. */
  below: (rel: string) => boolean
  /** The literal entries, each naming one path. */
  literals: readonly string[]
  /**
   * Whether no path a listing does not hold can be an input under directory
   * `rel` (its own output folder): a name added there needs no `git ls-files`.
   */
  holdsNone?: (rel: string) => boolean
  /**
   * What every task with the same answers outside its own project shares: the
   * declaration, for a `workspaceFiles` list no output of the task's reaches.
   */
  declared?: string
  /**
   * The files that declaration resolved to, one array for the tasks that share
   * it. Outside its own project, each such task's key folds exactly these.
   */
  resolved?: readonly string[]
  /** What the run knows of git: what it ignores, and whether it switched branches. */
  git?:
    | Pick<
        GitFilesCache,
        | 'underIgnoredOutput'
        | 'knownIgnored'
        | 'noteIgnored'
        | 'knownNew'
        | 'noteNew'
        | 'switchedSince'
        | 'switchedSinceKey'
        | 'submoduleSwitchedSince'
      >
    | undefined
}

function reachOf(entries: readonly string[]): {
  prefixes: string[]
  literals: string[]
  below: (rel: string) => boolean
} {
  // Each alternative names what it would alone: whole, `{gen/a.txt,gen/b.txt}`
  // had no fixed prefix.
  const positive = entries.flatMap(braceAlternatives)
  const prefixes = new Set<string>()
  for (const p of asTrees(positive)) {
    if (isLiteralPattern(p)) continue
    const prefix = staticPrefix(p)
    prefixes.add(prefix === '.' ? '' : prefix)
  }
  return {
    prefixes: [...prefixes],
    below: belowOf(positive),
    literals: positive.map(normalizeGlob).filter(isLiteralPattern).map(stripTrailingSlash),
  }
}

/** What each directory of a listing held of it: its files and folders, once per listing. */
const listedNamesMemo = new WeakMap<readonly string[], Map<string, Set<string>>>()
function listedNames(of: readonly string[], dir: string): ReadonlySet<string> {
  const listed = sameNames(of)
  let names = listedNamesMemo.get(listed)
  if (names === undefined) {
    names = new Map()
    for (const rel of listed) {
      let end = rel.length
      while (end > 0) {
        const slash = rel.lastIndexOf('/', end - 1)
        const at = slash < 0 ? '' : rel.slice(0, slash)
        let held = names.get(at)
        if (held === undefined) names.set(at, (held = new Set()))
        const name = rel.slice(slash + 1, end)
        if (held.has(name)) break
        held.add(name)
        end = slash
      }
    }
    listedNamesMemo.set(listed, names)
  }
  return names.get(dir) ?? new Set()
}

/** `InputListing.below` for `positive`, one memo for every task declaring the same entries. */
function belowOf(positive: readonly string[]): (rel: string) => boolean {
  const key = JSON.stringify(positive)
  const memo = belowMemo.get(key)
  if (memo !== undefined) return memo
  let globs: string[][] | undefined
  const known = new Map<string, boolean>()
  const below = (rel: string): boolean => {
    let hit = known.get(rel)
    if (hit === undefined) {
      globs ??= asTrees(positive.map(normalizeGlob)).map((g) => g.split('/'))
      const dir = rel.split('/')
      hit = globs.some((g) => reachesBelow(g, dir))
      known.set(rel, hit)
    }
    return hit
  }
  belowMemo.set(key, below)
  return below
}

const belowMemo = new Map<string, (rel: string) => boolean>()

/**
 * The listed folders `l`'s entries reach, and the root: one walk for every
 * task with the same entries, and only of what lies under or on the way to
 * their fixed prefixes. Asking each folder of the workspace was tasks x folders.
 */
function reachedDirs(l: InputListing): readonly string[] {
  const listed = sameNames(l.listed)
  let memo = reachedMemo.get(listed)
  if (memo === undefined) {
    const known = listedDirs(listed)
    reachedMemo.set(listed, (memo = { sorted: [...known].sort(), byEntries: new Map() }))
  }
  const { sorted, byEntries } = memo
  let dirs = byEntries.get(l.below)
  if (dirs !== undefined) return dirs
  const known = listedDirs(l.listed)
  const found = new Set([''])
  for (const prefix of l.prefixes) {
    if (prefix === '') {
      for (const dir of sorted) found.add(dir)
      break
    }
    if (known.has(prefix)) found.add(prefix)
    for (let i = prefix.lastIndexOf('/'); i > 0; i = prefix.lastIndexOf('/', i - 1))
      if (known.has(prefix.slice(0, i))) found.add(prefix.slice(0, i))
    const under = `${prefix}/`
    for (let i = lowerBoundOf(sorted, under); sorted[i]?.startsWith(under) === true; i++)
      found.add(sorted[i]!)
  }
  dirs = [...found].filter((dir) => dir === '' || l.below(dir))
  byEntries.set(l.below, dirs)
  return dirs
}

const reachedMemo = new WeakMap<
  readonly string[],
  { sorted: readonly string[]; byEntries: Map<InputListing['below'], readonly string[]> }
>()

const listingReaches = (l: InputListing, rel: string): boolean =>
  reaches(l.prefixes, rel) && (rel === '' || l.below(rel))

function reaches(prefixes: readonly string[], rel: string): boolean {
  return prefixes.some(
    (p) => p === '' || rel === p || rel.startsWith(`${p}/`) || p.startsWith(`${rel}/`),
  )
}

/**
 * An input file that exists now and that the key did not fold, or undefined: a
 * file ADDED under an input glob while the command ran would be saved under a
 * key without it.
 *
 * Adding a name changes its directory's ctime, so the listing's directories a
 * positive entry reaches are stat'ed and only one changed since `listedAt` is
 * read; its unknown names go to git, which alone knows what is ignored. A
 * directory that held no listed file (empty, or only ignored files) is no
 * listing's: adding a name there moves only its own ctime, so each one under a
 * reached directory is walked for a moved ctime too (`unlistedMoved`).
 */
export function addedInput(
  listings: readonly InputListing[],
  keyFiles: ReadonlySet<string>,
  listedAt: number,
  /** Read only the listed directories that changed: no walk for an emptied one. */
  quick = false,
  /** A file that counts as no input. */
  skip: (abs: string) => boolean = () => false,
  /** A folder that moved just now is named, though nothing in it is new. */
  anyMove = false,
  /** When the key was taken, where the listing is older. */
  keyedAt = listedAt,
): string | undefined {
  for (const l of listings) {
    const found = addedTo(l, keyFiles, listedAt, quick, skip, anyMove, keyedAt)
    if (found !== undefined) return found
  }
  return undefined
}

/** A listed folder `addedTo` asks: its path, and whether a positive entry reaches it. */
interface AskedDir {
  dir: string
  abs: string
  reached: boolean
  /** Its folders as last read, when none of them was an unlisted one to walk. */
  clear?: readonly Dirent[]
}

/** The folders a listing asks, once per listing: a miss's start, its save and the end sweep each ask all. */
const askedDirsMemo = new WeakMap<InputListing, readonly AskedDir[]>()
function askedDirs(l: InputListing): readonly AskedDir[] {
  let asked = askedDirsMemo.get(l)
  if (asked === undefined) {
    const found: AskedDir[] = []
    for (const dir of reachedDirs(l)) {
      if (dir !== '' && l.nested(`${dir}/`)) continue
      // The root holds every prefix: `gen/**` over a `gen/` that held no listed
      // file is reached through it.
      const reached = dir !== '' || listingReaches(l, dir)
      found.push({ dir, abs: dir === '' ? l.root : path.resolve(l.root, dir), reached })
    }
    askedDirsMemo.set(l, (asked = found))
  }
  return asked
}

function addedTo(
  l: InputListing,
  keyFiles: ReadonlySet<string>,
  listedAt: number,
  quick: boolean,
  skip: (abs: string) => boolean,
  anyMove: boolean,
  keyedAt: number,
): string | undefined {
  const candidates: string[] = []
  for (const lit of l.literals) {
    if (l.nested(lit) || keyFiles.has(path.resolve(l.root, lit))) continue
    if (existsOnDisk(path.resolve(l.root, lit))) candidates.push(lit)
  }
  const known = listedDirs(l.listed)
  const movedDirs: string[] = []
  /** With `anyMove`: a folder a file may just have gone from. */
  let goneFrom: string | undefined
  // Git is no command: once it switched, no earlier look answers for another task.
  const looks =
    sharesLooks(l) &&
    (l.missing?.length ?? 0) === 0 &&
    l.git?.switchedSince(listedAt, l.workspaceRoot) !== true
      ? sharedLooks
      : undefined
  const all = looks?.of(l, listedAt)
  const folders = all && l.git?.submoduleSwitchedSince(listedAt) === true ? undefined : all
  const lookedAt = sweepReads?.at ?? Date.now()
  for (const asked of folders === undefined ? askedDirs(l) : looks!.toAsk(folders)) {
    const { dir, abs, reached } = asked
    const shared = folders !== undefined && !looks!.isOwn(abs)
    if (shared && looks!.answers(folders, asked)) continue
    const candidatesBefore = candidates.length
    let entries: readonly Dirent[]
    let moved
    try {
      const st = dirStat(abs)
      if (st === undefined) continue
      moved = !before(st.ctimeMs, listedAt)
      if (moved && reached) movedDirs.push(abs)
      if (quick && !moved) continue
      // Unmoved, only its folders are asked: the same ones while its ctime holds.
      entries = moved ? dirEntries(abs) : subdirsOf(abs, st.ctimeMs)
      if (anyMove && moved && reached && Date.now() - st.ctimeMs < GIT_DONE_MS)
        if (!madeLast(l, dir, abs, st, entries)) goneFrom ??= abs
    } catch {
      // Unreadable here: git answers for the whole directory instead.
      candidates.push(dir)
      continue
    }
    // Of a shared list, its own folders are clear by its own outputs: no other task's answer.
    const clearable = folders === undefined || shared
    if (!moved && clearable && asked.clear === entries) {
      if (shared && !quick) looks!.saw(folders, asked, lookedAt)
      continue
    }
    let walked = false
    for (const e of entries) {
      const rel = dir === '' ? e.name : `${dir}/${e.name}`
      if (e.isDirectory()) {
        if (known.has(rel) || e.name === 'node_modules' || e.name === '.git') continue
        if (l.nested(`${rel}/`)) continue
        if (!listingReaches(l, rel) || l.holdsNone?.(rel) === true) continue
        // An unlisted directory this one did not gain: a name added in it, or
        // below, moved only its own ctime (an empty `src/gen/` the command
        // or an editor wrote into).
        walked = true
        if (ignoredPath(l, rel)) continue
        if (moved || unlistedMoved(l, path.resolve(abs, e.name), rel, listedAt))
          candidates.push(rel)
      } else if (!moved || !reached) {
        // A root no prefix reaches is read only for its folders.
        continue
      } else if (
        (l.isInput(rel) ||
          (e.isSymbolicLink() &&
            l.linked(rel) &&
            dirLinkInput(path.resolve(abs, e.name), undefined))) &&
        !l.nested(rel) &&
        !isInstalledPath(rel)
      ) {
        const file = path.resolve(abs, e.name)
        if (!keyFiles.has(file) && !ignoredPath(l, rel)) candidates.push(rel)
      }
    }
    if (!moved && !walked && clearable) asked.clear = entries
    // `quick` passed over the folders in an unmoved one.
    if (
      shared &&
      (moved || !quick) &&
      goneFrom === undefined &&
      candidates.length === candidatesBefore
    )
      looks!.saw(folders, asked, lookedAt)
  }
  // A name that came and went: a tool's own temp file as a rule, but a file
  // of the other branch when git switched there and back.
  const cameAndWent = (): string | undefined =>
    goneFrom ?? movedDirs.find((dir) => l.git?.switchedSinceKey(listedAt, dir, keyedAt) === true)
  if (!candidates.some((c) => mayHoldNew(l, c, keyFiles, skip))) return cameAndWent()
  const added = (rel: string): string | undefined => {
    if (isInstalledPath(rel) || l.nested(rel)) return undefined
    const abs = path.resolve(l.root, rel)
    if (!l.isInput(rel) && !(l.linked(rel) && dirLinkInput(abs, undefined))) return undefined
    return !keyFiles.has(abs) && isInputOnDisk(abs) && !skip(abs) ? abs : undefined
  }
  // Named for another task of this run: with a no-op below each package, one
  // new file was asked about once per package.
  const ask: string[] = []
  for (const c of candidates) {
    const at = path.resolve(l.root, c)
    const known = l.git?.knownNew(at)
    const abs = known === undefined ? undefined : added(relPosix(l.root, known))
    if (abs !== undefined) return abs
    // Named itself, and not new to this task (saved before it came).
    if (known !== at) ask.push(c)
  }
  if (ask.length === 0) return cameAndWent()
  const env = listingEnv(l.root, l.workspaceRoot)
  const byName = ask.length <= MAX_ASKED_PATHS && ask.every((c) => ownedByRoot(l.root, c))
  const { files } = runGitLsFiles(l.root, env, byName ? ask : undefined)
  for (const rel of files) {
    if (!ask.some((c) => c === '' || rel === c || rel.startsWith(`${c}/`))) continue
    const abs = added(rel)
    if (abs === undefined) {
      const file = path.resolve(l.root, rel)
      if (ask.includes(rel)) l.git?.noteNew(file, file)
      continue
    }
    const asked = ask.find((c) => c === '' || rel === c || rel.startsWith(`${c}/`))
    if (asked !== undefined) l.git?.noteNew(path.resolve(l.root, asked), abs)
    return abs
  }
  // Folders git named nothing in: ignored, as a rule. The next task asks not.
  l.git?.noteIgnored(
    l.root,
    ask.filter((c) => c !== '' && !files.some((f) => f === c || f.startsWith(`${c}/`))),
  )
  // Or gone before git looked.
  return cameAndWent()
}

/** What a git command that took a file away needs at most to say so in its index. */
const GIT_DONE_MS = 10_000

/**
 * Whether the last change of the folder `st` was a name that is no input made
 * in it, with all the listing held still there: a first build makes a `dist` in every package, and
 * no save over a list of them all was settled before the last of them.
 */
function madeLast(
  l: InputListing,
  dir: string,
  abs: string,
  st: { mtimeMs: number; ctimeMs: number },
  entries: readonly Dirent[],
): boolean {
  const there = new Set(entries.map((e) => e.name))
  for (const name of listedNames(l.listed, dir)) if (!there.has(name)) return false
  return entries.some((e) => {
    if (l.isInput(dir === '' ? e.name : `${dir}/${e.name}`)) return false
    const made = lstatOrAbsent(path.join(abs, e.name))?.birthtimeMs ?? 0
    // Linux stamps the new name by its last clock tick, and a folder looked at
    // since its last change by the exact time: up to a tick (10 ms) later.
    const byIt = (ms: number): boolean => ms - made > -1 && ms - made < 11
    return byIt(st.mtimeMs) && byIt(st.ctimeMs)
  })
}

/** Paths one `git ls-files` is asked for by name; past it, the whole folder is listed. */
const MAX_ASKED_PATHS = 500

/** Whether other tasks may list what `l` lists. */
const sharesLooks = (
  l: InputListing,
): l is InputListing & Required<Pick<InputListing, 'declared' | 'resolved'>> =>
  l.declared !== undefined && l.resolved !== undefined

/** The folders one `workspaceFiles` list asks, and what the looks at them found. */
interface LookedFolders {
  readonly asked: readonly AskedDir[]
  readonly indexOf: ReadonlyMap<AskedDir, number>
  /** `asked` by path, for the folders under a project. */
  readonly sorted: readonly { abs: string; index: number }[]
  /** `Date.now()` before the last look that found nothing new there. */
  readonly seen: Map<AskedDir, number>
  /** The folders no look answers for: never seen, or a command may have written there since. */
  readonly open: Set<number>
  /** How many of `SharedLooks.opened` are in `open`. */
  heard: number
}

/**
 * The looks of a run's tasks at folders outside their own project, for those
 * with one `workspaceFiles` list: a folder one task found nothing new in
 * answers for the next until a command may have written there. With
 * `packages/*\/package.json` in every package, each start and save asked
 * every package's folder: 900 took 16 s, 7 of them here. The answered ones
 * are not even walked: only the folders a command opened since.
 */
export class SharedLooks {
  private readonly seen = new WeakMap<readonly string[], Map<number, LookedFolders>>()
  /** The project of the task asking now, and whether it left a folder to an earlier look. */
  own = ''
  skipped = false
  /** Where each command so far may write: a project's folder, or undefined for anywhere. */
  private readonly opened: (string | undefined)[] = []

  /** `reachedSince`: whether a command may have written in the folder since then. */
  constructor(private readonly reachedSince: (abs: string, since: number) => boolean) {}

  /** A command starts that may write under `dir`, or anywhere. */
  commandOpened(dir: string | undefined): void {
    this.opened.push(dir)
  }

  /** What was seen by the tasks that list what `l` lists; undefined when only its own task does. */
  of(l: InputListing, listedAt: number): LookedFolders | undefined {
    // One array of files: the same declaration, over the same listing.
    if (!sharesLooks(l)) return undefined
    const list = this.sameList(l.declared, l.resolved, sameNames(l.listed))
    let byList = this.seen.get(list)
    if (byList === undefined) this.seen.set(list, (byList = new Map()))
    let folders = byList.get(listedAt)
    if (folders === undefined) {
      const asked = askedDirs(l)
      const sorted = asked.map(({ abs }, index) => ({ abs, index }))
      sorted.sort((a, b) => (a.abs < b.abs ? -1 : a.abs > b.abs ? 1 : 0))
      folders = {
        asked,
        indexOf: new Map(asked.map((a, i) => [a, i])),
        sorted,
        seen: new Map(),
        open: new Set(asked.keys()),
        heard: this.opened.length,
      }
      byList.set(listedAt, folders)
    }
    return folders
  }

  /**
   * The first list `declared` gave over a listing of these names with the same
   * files: after each uncached command it is resolved again, mostly to the same.
   */
  private sameList(
    declared: string,
    files: readonly string[],
    names: readonly string[],
  ): readonly string[] {
    const known = this.firstOf.get(files)
    if (known !== undefined) return known
    let lists = this.lists.get(names)
    if (lists === undefined) this.lists.set(names, (lists = new Map()))
    const was = lists.get(declared)
    const same = was?.length === files.length && was.every((f, i) => f === files[i])
    const first = same ? was : files
    lists.set(declared, first)
    this.firstOf.set(files, first)
    return first
  }
  private readonly firstOf = new WeakMap<readonly string[], readonly string[]>()
  private readonly lists = new WeakMap<readonly string[], Map<string, readonly string[]>>()

  /** The folders the asking task must look at, in the list's order; the others are answered. */
  toAsk(folders: LookedFolders): readonly AskedDir[] {
    const { asked, open } = folders
    for (; folders.heard < this.opened.length; folders.heard++) {
      const dir = this.opened[folders.heard]
      if (dir === undefined) for (const i of asked.keys()) open.add(i)
      else for (const i of foldersUnder(folders, dir)) open.add(i)
    }
    const ask = new Set(open)
    for (const i of foldersUnder(folders, this.own)) ask.add(i)
    if (ask.size === asked.length) return asked
    this.skipped = true
    return [...ask].sort((a, b) => a - b).map((i) => asked[i]!)
  }

  /** Whether `abs` is in the asking task's own project: its outputs there are no other's to judge. */
  isOwn(abs: string): boolean {
    return abs.startsWith(this.own) && (abs === this.own || abs[this.own.length] === path.sep)
  }

  /** Whether the last look at `dir` answers for this task too. */
  answers(folders: LookedFolders, dir: AskedDir): boolean {
    const at = folders.seen.get(dir)
    if (at === undefined || this.reachedSince(dir.abs, at)) return false
    folders.open.delete(folders.indexOf.get(dir)!)
    this.skipped = true
    return true
  }

  /** A look at `dir`, begun at `at`, found no input that is not in the key. */
  saw(folders: LookedFolders, dir: AskedDir, at: number): void {
    folders.seen.set(dir, at)
    // One a command still runs in is asked by each look until it ended.
    if (!this.reachedSince(dir.abs, at)) folders.open.delete(folders.indexOf.get(dir)!)
  }
}

/** The indexes of the folders at or under `dir`. */
function* foldersUnder({ sorted }: LookedFolders, dir: string): Generator<number> {
  let lo = 0
  let hi = sorted.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (sorted[mid]!.abs < dir) lo = mid + 1
    else hi = mid
  }
  if (sorted[lo]?.abs === dir) yield sorted[lo]!.index
  const inside = dir + path.sep
  // `dir-x` sorts between `dir` and what is in it.
  for (; lo < sorted.length && sorted[lo]!.abs < inside; lo++);
  for (; sorted[lo]?.abs.startsWith(inside) === true; lo++) yield sorted[lo]!.index
}

let sharedLooks: SharedLooks | undefined

/**
 * `look` (synchronous), for a task of the project in `ownDir`, and whether it
 * left a folder to an earlier look: what nobody's declaration admits to
 * writing there since is for the look at the run's end.
 */
export function throughLooks<T>(
  looks: SharedLooks,
  ownDir: string,
  look: () => T,
): { found: T; skipped: boolean } {
  const outer = sharedLooks
  sharedLooks = looks
  looks.own = ownDir
  looks.skipped = false
  try {
    return { found: look(), skipped: looks.skipped }
  } finally {
    sharedLooks = outer
  }
}

/** Whether git ignores the root-relative `rel` whole, as far as the run knows. */
const ignoredPath = (l: InputListing, rel: string): boolean =>
  l.git !== undefined &&
  (l.git.underIgnoredOutput(relPosix(l.workspaceRoot, path.join(l.root, rel))) ||
    l.git.knownIgnored(path.join(l.root, rel)))

/** Whether `root`'s git answers for `rel`: no repository of its own at it or on the way. */
function ownedByRoot(root: string, rel: string): boolean {
  for (let at = rel; at !== ''; at = at.slice(0, Math.max(0, at.lastIndexOf('/'))))
    if (existsOnDisk(path.join(root, at, '.git'))) return false
  return rel !== ''
}

/**
 * One sweep's reads of input folders (`withDirReads`): each folder stat'd
 * and listed once, however many tasks' listings reach it. A one-project
 * chain of 3,000 tasks re-read its shared `src/` once per task per save,
 * 49 s of a 53 s cold run.
 */
export interface DirReads {
  /** `Date.now()` before the first of them. */
  readonly at: number
  readonly stats: Map<string, Stats | undefined>
  readonly entries: Map<string, Dirent[]>
  /** What a link leads to → the newest write behind it (`behindSince`). */
  readonly behind: Map<string, Promise<number>>
  /** The looks these leave to earlier ones; left out: none. */
  readonly looks: SharedLooks | undefined
}

export const dirReads = (looks?: SharedLooks): DirReads => ({
  looks,
  at: Date.now(),
  stats: new Map(),
  entries: new Map(),
  behind: new Map(),
})

let sweepReads: DirReads | undefined

/** Run `fn` (synchronous) with `addedInput`'s folder reads shared through `reads`. */
export function withDirReads<T>(reads: DirReads | undefined, fn: () => T): T {
  if (reads === undefined) return fn()
  const outer = sweepReads
  sweepReads = reads
  try {
    return fn()
  } finally {
    sweepReads = outer
  }
}

function dirStat(abs: string): Stats | undefined {
  const reads = sweepReads
  if (reads === undefined) return lstatOrAbsent(abs)
  if (reads.stats.has(abs)) return reads.stats.get(abs)
  const st = lstatOrAbsent(abs)
  reads.stats.set(abs, st)
  return st
}

function dirEntries(abs: string): Dirent[] {
  const reads = sweepReads
  if (reads === undefined) return readdirSync(abs, { withFileTypes: true })
  let entries = reads.entries.get(abs)
  if (entries === undefined) {
    entries = readdirSync(abs, { withFileTypes: true })
    reads.entries.set(abs, entries)
  }
  return entries
}

/**
 * A folder's folders, by its path, as of its ctime: a name added, removed
 * or renamed there moves the ctime. Each per-file task's save read its
 * whole `test/` again to find none, tasks x files a project.
 */
const subdirs = new Map<string, { ctimeMs: number; dirs: Dirent[] }>()

function subdirsOf(abs: string, ctimeMs: number): Dirent[] {
  const known = subdirs.get(abs)
  if (known !== undefined && known.ctimeMs === ctimeMs) return known.dirs
  const dirs = dirEntries(abs).filter((e) => e.isDirectory())
  // A ctime in the racy window may yet be shared by a change after this read.
  if (before(ctimeMs, Date.now())) subdirs.set(abs, { ctimeMs, dirs })
  return dirs
}

/** Lists the folders `reads` stat'd, as of those ctimes: the next look at one unmoved lists none. */
export function listAhead(reads: DirReads): void {
  for (const [abs, st] of reads.stats) {
    try {
      if (st?.isDirectory() === true) subdirsOf(abs, st.ctimeMs)
    } catch {
      // Gone or unreadable: the look that needs it says so.
    }
  }
}

/** Whether a ctime is from before the listing, past the racy window. */
const before = (ctimeMs: number, listedAt: number): boolean =>
  ctimeMs < listedAt - racyWindowMs(ctimeMs, FILE_HASH_RACY_MS)

/** Names one `mayHoldNew` walk reads at most: past it, git answers. */
const KNOWN_WALK_NAMES = 2_000

/**
 * Whether git could name an input under the candidate `rel` that the key did
 * not fold. A folder is walked first: when every name in it is a key file
 * (a dependency's output the key read after it ran) or no input,
 * git can name none of them, and no spawn is needed. The walk sees a
 * superset of what git lists, so it never hides a name git would give.
 */
function mayHoldNew(
  l: InputListing,
  rel: string,
  keyFiles: ReadonlySet<string>,
  skip: (abs: string) => boolean,
): boolean {
  if (rel === '') return true
  const stack: Array<[string, string]> = [[path.resolve(l.root, rel), rel]]
  let seen = 0
  while (stack.length > 0) {
    const [at, atRel] = stack.pop()!
    let entries
    try {
      const st = dirStat(at)
      if (st === undefined) continue
      if (!st.isDirectory()) return true
      entries = dirEntries(at)
    } catch {
      return true
    }
    for (const e of entries) {
      const r = `${atRel}/${e.name}`
      // A folder no input reaches holds none: 400 tasks each reading its own
      // folder of one `gen/` walked them all, and past the cap each ran git.
      if (e.isDirectory() && !listingReaches(l, r)) continue
      if (++seen > KNOWN_WALK_NAMES) return true
      const abs = path.join(at, e.name)
      if (e.isDirectory()) {
        if (e.name !== 'node_modules' && !l.nested(`${r}/`) && !ignoredPath(l, r))
          stack.push([abs, r])
        continue
      }
      if (keyFiles.has(abs) || skip(abs) || isInstalledPath(r) || l.nested(r)) continue
      if ((l.isInput(r) || (e.isSymbolicLink() && l.linked(r))) && !ignoredPath(l, r)) return true
    }
  }
  return false
}

/** Directories one `unlistedMoved` walk reads at most: it runs on a saving miss only. */
const UNLISTED_WALK_DIRS = 1_000

/**
 * Whether the unlisted directory `abs`, or one below it, changed since the
 * listing: a name added there. Past `UNLISTED_WALK_DIRS`, true: git answers.
 */
function unlistedMoved(l: InputListing, abs: string, rel: string, listedAt: number): boolean {
  const stack: Array<[string, string]> = [[abs, rel]]
  for (let seen = 0; stack.length > 0; seen++) {
    if (seen >= UNLISTED_WALK_DIRS) return true
    const [at, atRel] = stack.pop()!
    let entries
    try {
      const st = dirStat(at)
      if (st === undefined || !st.isDirectory()) continue
      if (!before(st.ctimeMs, listedAt)) return true
      entries = dirEntries(at)
    } catch {
      return true
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.name === 'node_modules' || e.name === '.git') continue
      const r = `${atRel}/${e.name}`
      if (!l.nested(`${r}/`) && listingReaches(l, r)) stack.push([path.join(at, e.name), r])
    }
  }
  return false
}

const FATAL_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

/**
 * The output files matching any positive pattern in `cwd`, minus excludes.
 * Yields SYMLINKS, never followed: the save keeps them and the clean must
 * remove them. Bun's `onlyFiles` walk drops symlinks, so this lists everything
 * and sorts by `lstat`. Synchronous: on the miss path the walk is CPU-bound.
 */
async function scanUnion(
  positive: readonly string[],
  excluded: (rel: string) => boolean,
  cwd: string,
  nested: (rel: string) => boolean = () => false,
  emptyDirs?: Set<string>,
  special?: SpecialProbe,
  absent?: ReadonlySet<string>,
  clearing = false,
  stats?: Map<string, Stats>,
): Promise<Set<string>> {
  const matches = new Set<string>()
  const links: string[] = []
  // The paths literals named, and the directories a pattern's static head
  // walked (`scanRoot` stat'd each).
  const literals = new Set<string>()
  const walkedHeads = new Set<string>()
  // Bun's scan skips FIFOs, sockets and devices, so `special` lists the
  // directories the walk entered. Derived only when asked.
  const roots = special === undefined ? undefined : new Set<string>()
  const dirs = special === undefined ? undefined : new Set<string>()
  const take = (rel: string): void => {
    if (nested(rel) || excluded(rel) || keptOpen(rel)) return
    const abs = path.resolve(cwd, rel)
    const st = lstatOrAbsent(abs)
    if (st !== undefined && (st.isFile() || st.isSymbolicLink())) {
      matches.add(abs)
      stats?.set(abs, st)
      if (st.isSymbolicLink()) links.push(abs)
    } else if (st?.isDirectory() === true) {
      dirs?.add(abs)
      // A directory whose content a `!` leaves to another task is that task's.
      if (emptyDirs !== undefined && !excluded(`${rel}/x`) && readdirSync(abs).length === 0)
        emptyDirs.add(abs)
    } else if (st === undefined && rel.includes('\ufffd')) refuseUndecodableOutput(abs, clearing)
  }
  // A `<dir>/**` walk never yields its root, so an empty one would not be
  // saved. Not a link: its tree is the link's.
  const takeRoot = (rel: string): void => {
    if (emptyDirs === undefined || nested(rel) || excluded(rel)) return
    const abs = path.resolve(cwd, rel)
    if (lstatOrAbsent(abs)?.isDirectory() !== true) return
    if (readdirSync(abs).length === 0) emptyDirs.add(abs)
  }
  const opts = { onlyFiles: false, followSymlinks: false, dot: true }
  // A directory the task left unlistable (`chmod 000 dist/s`) would fail every
  // later clean. A clean or restore walk opens this user's own and gives the
  // mode back; a save refuses it by path.
  const reopened: Reopened = new Map()
  const tried = new Set<string>()
  const walk = (glob: Bun.Glob, at: string, each: (rel: string) => void): void => {
    for (;;) {
      try {
        for (const rel of glob.scanSync({ ...opts, cwd: at })) each(rel)
        return
      } catch (err) {
        const e = err as NodeJS.ErrnoException
        if (e.code !== 'EACCES' || e.path === undefined) throw err
        const dir = path.resolve(at, e.path)
        // Under a directory with no search bit the refusal names its child: the
        // parent is the one to open.
        const open = (d: string): boolean => {
          if (tried.has(d)) return false
          tried.add(d)
          return reopenDir(d, reopened, 0o500)
        }
        if (!clearing || !(open(dir) || open(path.dirname(dir))))
          throw unlistedOutput(cwd, dir, clearing)
      }
    }
  }
  // `Bun.Glob` finds nothing for a brace whose alternatives hold a `/`
  // (`{dist,lib/esm}/**`): expanded here.
  const patterns = positive.flatMap(slashBraceExpansions)
  if (special !== undefined) {
    special.find = () => {
      const named = literalSpecials(patterns, cwd, excluded, nested)
      if (named !== undefined) return named
      const walked = new Set(roots)
      for (const f of [...matches, ...links]) walked.add(path.dirname(f))
      for (const d of dirs!) walked.add(d).add(path.dirname(d))
      const into = new Set<string>()
      findSpecial(walked, cwd, anyTaskGlob(patterns), excluded, nested, into)
      return [...into]
    }
  }
  // A leading `**` walks the whole project anyway, so the list is one walk. Not
  // through a static head that is a link: the one walk does not follow links.
  if (
    patterns.length > 1 &&
    patterns.some((p) => p.startsWith('**')) &&
    !patterns.some((p) => headLinked(cwd, p))
  ) {
    const any = anyTaskGlob(patterns)
    // A root with a child yielded is not empty: no second listing of it.
    const treeRoots = emptyDirs === undefined ? [] : patterns.flatMap((p) => treeRoot(p) ?? [])
    const bare = new Set<string>()
    const filled = new Set<string>()
    try {
      walk(WHOLE_TREE, cwd, (rel) => {
        if (any(rel)) take(rel)
        if (treeRoots.length === 0) return
        if (treeRoots.includes(rel)) bare.add(rel)
        filled.add(path.posix.dirname(rel))
      })
      for (const rel of bare) if (!filled.has(rel)) takeRoot(rel)
    } finally {
      giveBack(reopened)
    }
    return matches
  }
  try {
    for (const pattern of patterns) {
      if (absentPrefix(cwd, pattern, absent)) continue
      // `Bun.Glob` finds no literal whose link leaves `cwd` or dangles, which
      // a glob over its directory yields: one lstat names it either way.
      if (isLiteralPattern(pattern) && !pattern.split('/').includes('..')) {
        const lit = normalizeGlob(pattern)
        roots?.add(path.dirname(path.resolve(cwd, lit)))
        take(lit)
        literals.add(path.resolve(cwd, lit))
        continue
      }
      const from = scanRoot(cwd, pattern)
      if (from === null) continue
      roots?.add(from === undefined ? cwd : from.dir)
      if (from === undefined) walk(globFor(pattern), cwd, take)
      else {
        walkedHeads.add(from.dir)
        let found = false
        walk(globFor(from.rest), from.dir, (rel) => {
          found = true
          take(`${from.prefix}/${rel}`)
        })
        if (!found && from.rest === '**') takeRoot(from.prefix)
        // `current/**` names all the link reaches, as `current` does.
        if (from.rest === '**' && lstatOrAbsent(from.dir)?.isSymbolicLink() === true) {
          take(from.prefix)
          literals.add(from.dir)
        }
      }
    }
  } finally {
    giveBack(reopened)
  }
  // A literal names the path and its tree, walked through a directory link at
  // its head; otherwise one artifact would hold `dist` as a file and a
  // directory. A literal's own link, walked, is its tree even with nothing
  // under it: taken as a file, the clean unlinked `dist -> out` while `out`
  // was empty.
  if (links.length > 0) {
    const sorted = [...matches].sort()
    const holdsUnder = (dir: string): boolean =>
      sorted[lowerBoundOf(sorted, `${dir}/`)]?.startsWith(`${dir}/`) === true
    for (const link of links) {
      if (!(literals.has(link) && walkedHeads.has(link)) && !holdsUnder(link)) continue
      const target = linkTarget(link)
      if (target === undefined || !(holdsUnder(target) || emptyDirs?.has(target) === true)) {
        matches.delete(link)
        continue
      }
      const through = `${link}/`
      // `rel/*.txt` names only some of what the link reaches: followed, then.
      let whole = true
      for (const m of matches)
        if (m.startsWith(through) && !matches.has(`${target}/${m.slice(through.length)}`)) {
          whole = false
          break
        }
      if (!whole) {
        matches.delete(link)
        continue
      }
      // `current -> rel/2` beside `rel/**`: the files are outputs by their own
      // names, so the link is one too. Followed, a hit wrote through it into
      // another version's folder.
      for (const set of [matches, dirs, emptyDirs])
        for (const m of set ?? []) if (m.startsWith(through)) set!.delete(m)
    }
  }
  return matches
}

/** Where the link `abs` leads, spelled from its folder as `abs` spells it; undefined where nothing is. */
export function linkTarget(abs: string): string | undefined {
  const real = realOrNull(abs)
  const dir = realOrNull(path.dirname(abs))
  if (real === null || dir === null) return undefined
  return path.resolve(path.dirname(abs), path.relative(dir, real))
}

/** The refusal of an output directory this user cannot list, by its path from `cwd`. */
function unlistedOutput(cwd: string, dir: string, clearing: boolean): UserError {
  const why = clearing
    ? "vx lists a task's declared outputs to clear them before it runs and before a restore"
    : "vx lists a task's declared outputs to save them, and cannot store what it cannot read"
  return new UserError(
    `cannot list declared output directory ${relPosix(cwd, dir)}: EACCES — ${why}; ` +
      `leave it readable and searchable by this user (chmod u+rx), or stop declaring it as an output`,
  )
}

/** Filled by a walk asked for it: what lists the FIFOs, sockets and devices its globs name. */
interface SpecialProbe {
  find?: () => string[]
}

/**
 * The same for outputs that each name one file: asked of that file alone, or a
 * folder all tasks write one report into was listed by each of them. Undefined
 * where a pattern is a glob or names a folder.
 */
function literalSpecials(
  patterns: readonly string[],
  cwd: string,
  excluded: (rel: string) => boolean,
  nested: (rel: string) => boolean,
): string[] | undefined {
  // The walk asks for `a.xml` and `a.xml/**`: the second only holds for a folder.
  const named = patterns.filter((p) => isLiteralPattern(p))
  const both = new Set(named.map((p) => `${stripTrailingSlash(p)}/**`))
  if (!patterns.every((p) => both.has(p) || isLiteralPattern(p))) return undefined
  const out: string[] = []
  for (const p of named) {
    const abs = path.resolve(cwd, stripTrailingSlash(normalizeGlob(p)))
    const st = lstatOrAbsent(abs)
    if (st === undefined || st.isFile() || st.isSymbolicLink()) continue
    if (st.isDirectory()) return undefined
    const rel = path.relative(cwd, abs).split(path.sep).join('/')
    if (!nested(rel) && !excluded(rel) && !out.includes(abs)) out.push(abs)
  }
  return out
}

/** The FIFOs, sockets and devices in `dirs` that the output globs name. */
function findSpecial(
  dirs: ReadonlySet<string>,
  cwd: string,
  any: (rel: string) => boolean,
  excluded: (rel: string) => boolean,
  nested: (rel: string) => boolean,
  into: Set<string>,
): void {
  for (const dir of dirs) {
    let entries: Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of entries) {
      if (e.isFile() || e.isDirectory() || e.isSymbolicLink()) continue
      const abs = path.join(dir, e.name)
      const rel = path.relative(cwd, abs).split(path.sep).join('/')
      if (any(rel) && !nested(rel) && !excluded(rel)) into.add(abs)
    }
  }
}

/** `pattern`'s static directory passes through a symlink under `cwd`. */
function headLinked(cwd: string, pattern: string): boolean {
  const prefix = staticPrefix(pattern)
  if (prefix === '.' || path.isAbsolute(prefix)) return false
  let at = cwd
  for (const part of prefix.split('/')) {
    at = path.join(at, part)
    const st = lstatOrAbsent(at)
    if (st === undefined || !st.isDirectory()) return st?.isSymbolicLink() === true
  }
  return false
}

/**
 * Where `pattern`'s scan starts: its static directory, with the rest to match
 * there (`Bun.Glob` walks all of `cwd` whatever the prefix). Null when the
 * prefix is a file. Undefined (scan from `cwd`) for no prefix, an escape, or
 * one that does not stat, whose refusals that walk names.
 */
function scanRoot(
  cwd: string,
  pattern: string,
): { prefix: string; rest: string; dir: string } | null | undefined {
  const prefix = staticPrefix(pattern)
  if (prefix === '.' || prefix.includes('\\') || path.isAbsolute(prefix)) return undefined
  if (!pattern.startsWith(`${prefix}/`) || prefix.split('/').includes('..')) return undefined
  const dir = path.join(cwd, prefix)
  let st
  try {
    st = statOrAbsent(dir)
  } catch {
    return undefined
  }
  if (st === undefined) return undefined
  if (!st.isDirectory()) return null
  return { prefix, rest: pattern.slice(prefix.length + 1), dir }
}

/**
 * True when `pattern`'s static directory is absent, so nothing matches: an
 * lstat, not a scan. Anything unclear scans.
 */
function absentPrefix(cwd: string, pattern: string, known?: ReadonlySet<string>): boolean {
  const prefix = staticPrefix(pattern)
  if (prefix === '.' || prefix.includes('\\') || path.isAbsolute(prefix)) return false
  const at = path.join(cwd, prefix)
  if (known?.has(at) === true) return true
  try {
    return lstatOrAbsent(at) === undefined
  } catch {
    return false
  }
}

const WHOLE_TREE = new Bun.Glob('**')

// Compiled once per pattern for the process: a `Bun.Glob` is immutable.
const globMemo = new Map<string, Bun.Glob>()
function globFor(pattern: string): Bun.Glob {
  let g = globMemo.get(pattern)
  if (g === undefined) globMemo.set(pattern, (g = taskGlob(pattern)))
  return g
}

/**
 * Whether a path lies inside a nested project: its ancestors looked up in a
 * set, O(depth), not a glob per nested project (320 ms of astro's warm no-op).
 * A name is a name: `pkg*` is no glob.
 */
function inNestedProject(projectDir: string, nestedDirs: string[]): (rel: string) => boolean {
  if (nestedDirs.length === 0) return () => false
  const dirs = new Set(nestedDirs.map((d) => relPosix(projectDir, d)))
  return (rel) => {
    for (let i = rel.indexOf('/'); i !== -1; i = rel.indexOf('/', i + 1)) {
      if (dirs.has(rel.slice(0, i))) return true
    }
    return false
  }
}
