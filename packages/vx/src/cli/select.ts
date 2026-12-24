// What a run is asked to run: the projects `--filter` selects, those
// `--affected` touches (with `workspaceFiles` owners), the cwd's project, and
// the picker. Every read goes through the staged load, so the answer is the
// run's.

import path from 'node:path'
import { settingEnv } from '../settings.js'
import { VERSION } from '../version.js'
import fs, { readdirSync } from 'node:fs'
import {
  affectedChanges,
  type AffectedChanges,
  headBase,
  applyFilters,
  buildPackageGraph,
  configuredBaseBranch,
  defaultAffectedBase,
  findWorkspaceRoot,
  type FingerprintClaims,
  lockKey,
  NO_LOCK,
  parseFilter,
  type PackageGraph,
  type ProjectMeta,
  readLockfile,
} from '../workspace/index.js'
import type { ProjectConfig, TaskConfig } from '../config.js'
import type { ProjectEntry } from '../workspace/index.js'
import { isDefaultBuild, parseDependencySpec } from '../graph/index.js'
import {
  declaresInput,
  lazyGitEnumeration,
  underRootGlobs,
  workspaceFilesReachInto,
} from '../cache/index.js'
import {
  braceAlternatives,
  isUserError,
  listed,
  literalPath,
  lstatOrAbsent,
  maskedCommand,
  maskedLine,
  nearest,
  normalizeGlob,
  printable,
  realpathOf,
  relPosix,
  UserError,
} from '../util/index.js'
import * as ui from '../ui/index.js'
import { sayNotice } from '../ui/index.js'
import {
  claimedAffected,
  claimedExtraFiles,
  claimedDigests,
  discoveryOf,
  fingerprintClaims,
  hashExtra,
  withExtraHashes,
  withRecordedExtras,
  shellQuote,
} from '../orchestrator/index.js'
import {
  type CliLoadOptions,
  discoverCliProjects,
  loadCliProjects,
  loadCliWorkspace,
  stageCacheDir,
  type VerbWorkspace,
  workspaceOfDiscovery,
} from './workspace-config.js'
import type { SparseLeft } from '../orchestrator/index.js'
import { workspaceRunner } from './upgrade.js'

/**
 * The links a task's inputs reach: each folder a pattern names on its way to
 * its first wildcard, and all below that in a folder git ignores. Only those git
 * ignores when `ignored` (its listing, a folder with its `/`) is known.
 */
function ignoredLinkInputs(
  root: string,
  projects: Iterable<ProjectEntry>,
  ignored: readonly string[] | undefined,
): string[] {
  const unseen = ignored === undefined ? undefined : new Set(ignored)
  const isIgnored = (rel: string): boolean => {
    if (unseen === undefined || unseen.has(rel) || unseen.has(`${rel}/`)) return true
    for (let i = rel.indexOf('/'); i > 0; i = rel.indexOf('/', i + 1))
      if (unseen.has(rel.slice(0, i + 1))) return true
    return false
  }
  const named = new Set<string>()
  const wild = new Set<string>()
  for (const { dir, config } of projects) {
    const at = relPosix(root, dir)
    for (const { inputs } of Object.values(config.tasks ?? {})) {
      for (const [base, globs] of [
        [at, inputs?.files],
        ['', inputs?.workspaceFiles],
      ] as const)
        for (const glob of globs ?? []) {
          if (glob.startsWith('!')) continue
          for (const alt of braceAlternatives(glob).map(normalizeGlob)) {
            let rel = base
            let whole = true
            for (const part of alt.split('/')) {
              const literal = literalPath(part)
              if (literal === null) {
                whole = false
                break
              }
              if (literal === '') continue
              rel = path.posix.join(rel, literal)
              named.add(rel)
            }
            if (!whole) wild.add(rel)
          }
        }
    }
  }
  const links = new Set(
    [...named].filter(
      (rel) => isIgnored(rel) && lstatOrAbsent(path.join(root, rel))?.isSymbolicLink() === true,
    ),
  )
  // One that holds ignored files alone is ignored too, as a key reads it.
  const onlyIgnored = (rel: string): boolean => {
    try {
      return readdirSync(path.join(root, rel), { withFileTypes: true }).every(
        (e) =>
          isIgnored(`${rel}/${e.name}`) || (e.isDirectory() && onlyIgnored(`${rel}/${e.name}`)),
      )
    } catch {
      return false
    }
  }
  // The folders above each ignored path: no other is looked at.
  const holders = new Set<string>()
  for (const i of ignored ?? [])
    for (let d = path.posix.dirname(i); d !== '.' && !holders.has(d); d = path.posix.dirname(d))
      holders.add(d)
  // Of a folder git lists, its own listing names the links.
  const top = realpathOf(root)
  if (unseen !== undefined)
    for (const rel of wild) {
      if (rel === '' || links.has(rel)) continue
      if (!isIgnored(rel) && !(holders.has(rel) && onlyIgnored(rel))) continue
      for (const link of linksIn(path.join(root, rel))) {
        // One to a path git ignores (`dist/latest -> a.txt`) selects as little as that path.
        let target: string | undefined
        try {
          target = relPosix(top, realpathOf(link))
        } catch {}
        if (target === undefined || !isIgnored(target)) links.add(relPosix(root, link))
      }
    }
  return [...links]
}

/** The links below `dir`, none followed; none where it cannot be listed. */
function* linksIn(dir: string): Generator<string> {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const e of entries) {
    const at = path.join(dir, e.name)
    if (e.isSymbolicLink()) yield at
    else if (e.isDirectory()) yield* linksIn(at)
  }
}

/**
 * The projects whose tasks declare an `inputs.workspaceFiles` glob matching a
 * changed path (even inside another project): the glob is that task's input.
 * Through the staged load, so a `project` plugin's globs count. A failed load
 * drops to the lock's entries one by one: an unheld project fails neither a
 * scoped run nor its selection.
 */
export async function workspaceGlobOwners(
  root: string,
  projects: readonly ProjectMeta[],
  changed: readonly string[],
  load: CliLoadOptions = {},
  stagedLoad: () => Promise<ReadonlyMap<string, ProjectEntry>> = () =>
    loadCliProjects(root, projects, 'all', load),
  /** The changed nested repositories (`AffectedChanges.nested`). */
  nested: readonly string[] = [],
  /** `AffectedChanges.dirLinks`. */
  dirLinks: ReadonlySet<string> = new Set(),
  /** `AffectedChanges.untracked`. */
  untracked: ReadonlySet<string> = new Set(),
): Promise<string[]> {
  // The changed paths a `workspaceFiles` list matches, once per distinct list
  // (per task was 14.5 s on 8,000 projects with 64k changes). A tracked match
  // selects any task declaring the list; an untracked one only a task whose
  // outputs it is not.
  const byList = new Map<string, { tracked: boolean; loose: string[] }>()
  const matchesOf = (ws: readonly string[], outs: readonly string[] = []) => {
    const key = `${ws.join('\0')}\n${outs.join('\0')}`
    let found = byList.get(key)
    if (found !== undefined) return found
    found = { tracked: false, loose: [] }
    const probe = {
      inputs: { files: [], workspaceFiles: ws },
      outputs: { files: [], workspaceFiles: outs },
    } as unknown as TaskConfig
    for (const rel of underRootGlobs(changed, [...ws, ...outs])) {
      const loose = untracked.has(rel)
      if (!declaresInput(probe, null, rel, dirLinks.has(rel))) continue
      if (!loose) {
        found.tracked = true
        break
      }
      found.loose.push(rel)
    }
    byList.set(key, found)
    return found
  }
  const declaresMatch = (config: ProjectConfig, projectAbs: string): boolean => {
    let projectDir: string | undefined
    for (const task of Object.values(config.tasks ?? {})) {
      if (task.inputs === undefined) continue
      const ws = task.inputs.workspaceFiles ?? []
      // A committed file under its root outputs is in its key too.
      const outs = task.outputs?.workspaceFiles
      if (ws.length === 0 && (outs === undefined || outs.length === 0)) continue
      const input = (rel: string): boolean => {
        const loose = untracked.has(rel)
        if (loose) projectDir ??= relPosix(root, projectAbs)
        return declaresInput(task, null, rel, dirLinks.has(rel), loose, projectDir)
      }
      // A hand-edited lock entry that is no list is asked path by path.
      const found = Array.isArray(ws)
        ? matchesOf(ws, outs)
        : { tracked: changed.some(input), loose: [] }
      if (found.tracked || found.loose.some(input)) return true
      if (nested.some((dir) => workspaceFilesReachInto(task, dir))) return true
    }
    return false
  }
  try {
    const staged = await stagedLoad()
    return [...staged.values()].filter((p) => declaresMatch(p.config, p.dir)).map((p) => p.name)
  } catch {
    // Fall through to the per-file sweep.
  }
  // No lock is refused here, before the tolerant sweep could answer "nothing
  // affected" and exit 0. The sweep reads the lock; it never evaluates.
  const lock = await readLockfile(root)
  if (lock === null) throw new UserError(NO_LOCK, 'VX_E_LOCK')
  const owners: string[] = []
  for (const meta of projects) {
    if (meta.configPath === null || meta.configPath === '') continue
    const dir = lockKey(root, meta.dir)
    if (!Object.hasOwn(lock.projects, dir)) continue
    try {
      if (declaresMatch(lock.projects[dir]!.config!, meta.dir)) owners.push(meta.name)
    } catch {
      // A hand-edited entry that will not read cannot be shown to declare a
      // matching glob; surfacing it here would fail a run the load tolerates.
    }
  }
  return owners
}

/**
 * The fingerprint files the plugins claim, asked through the run's host, so a
 * bad answer is refused by name as at key time.
 */
async function workspaceFingerprintClaims(
  root: string,
  projects: readonly ProjectMeta[],
  load: CliLoadOptions,
): Promise<FingerprintClaims> {
  const ws = workspaceOfDiscovery(projects) ?? (await loadCliWorkspace(root))
  const claims = fingerprintClaims(ws.plugins)
  // The run's own hashes: what selection hashes, its key reads.
  const hashes = discoveryOf(projects).hashes
  const ctx = withExtraHashes(
    {
      workspaceRoot: root,
      cacheDir: stageCacheDir(ws, load),
      warn: (m: string) => ui.say('warn', maskedLine(m)),
      projects: projects.map((p) => ({ name: p.name, dir: p.dir })),
    },
    hashes,
  )
  return {
    files: new Set(claims.keys()),
    affected: (change) => claimedAffected(claims.get(change.file)!, change, ctx),
    extraFiles: (file, bytes) => claimedExtraFiles(claims.get(file)!, file, bytes, ctx),
    digests: (file, asOf) =>
      claimedDigests(
        claims.get(file)!,
        file,
        asOf === undefined ? ctx : withRecordedExtras({ ...ctx }, asOf),
      ),
    hashExtra: (rel) => hashExtra(root, rel, hashes),
  }
}

async function loadWorkspaceProjects(cwd: string, load: CliLoadOptions): Promise<ProjectMeta[]> {
  return await discoverCliProjects(await findWorkspaceRoot(cwd), load)
}

export async function findCwdProject(
  cwd: string,
  /** The verb's workspace, whose discovery this reuses. */
  at?: VerbWorkspace,
): Promise<string | null> {
  return (await findCwdSelection(cwd, {}, await at?.projects()))?.name ?? null
}

/**
 * The cwd's project and the discovery that found it, for the run to reuse
 * (`RunHandoff.discovered`): discovering again ran every `discover` hook twice.
 */
export async function findCwdSelection(
  cwd: string,
  load: CliLoadOptions = {},
  /** A discovery of this workspace the caller made. */
  discovered?: ProjectMeta[],
): Promise<{ name: string; discovered: { root: string; projects: ProjectMeta[] } } | null> {
  const root = await findWorkspaceRoot(cwd)
  const projects = discovered ?? (await discoverCliProjects(root, load))
  const abs = path.resolve(cwd)
  const within = (dirOf: (p: ProjectMeta) => string): { name: string; dir: string } | null => {
    let best: { name: string; dir: string } | null = null
    for (const p of projects) {
      const dir = dirOf(p)
      if ((abs === dir || abs.startsWith(dir + path.sep)) && dir.length > (best?.dir.length ?? -1))
        best = { name: p.name, dir }
    }
    return best
  }
  // The cwd is a real path, while a member reached through a link keeps the
  // link's, so inside one nothing matched. Only then are members realpathed: a
  // syscall each, paid only when no plain match places the run.
  const found =
    within((p) => p.dir) ??
    within((p) => {
      try {
        return fs.realpathSync(p.dir)
      } catch {
        return p.dir
      }
    })
  return found === null ? null : { name: found.name, discovered: { root, projects } }
}

/** The discovery an `--all` run takes every project from: the lock's, nothing else. */
export async function findAllSelection(
  cwd: string,
  load: CliLoadOptions = {},
): Promise<{ root: string; projects: ProjectMeta[] }> {
  const root = await findWorkspaceRoot(cwd)
  return { root, projects: await discoverCliProjects(root, load) }
}

export type FilterResolution =
  | {
      names: string[]
      /** An include filter was a git diff (`[ref]`, `--affected`): `RunHandoff.selectedByDiff`. */
      byDiff: boolean
      /** The staged load the graph walk needed, for the run to reuse (`RunHandoff.staged`). */
      staged?: ReadonlyMap<string, ProjectEntry>
      /** The discovery this pass made, for the run to reuse (`RunHandoff.discovered`). */
      discovered: { root: string; projects: ProjectMeta[] }
      /** The `affected` filter's diff, for the run to seed its tasks from (`RunOptions.affected`). */
      affected?: AffectedChanges
      /** What the other includes selected (`RunHandoff.selectedOutright`). */
      outright?: string[]
    }
  | Refusal
  | {
      empty: string
      /** The discovery this pass made, for the undeclared-task check to reuse. */
      discovered: { root: string; projects: ProjectMeta[] }
    }

/**
 * Cross-project `dependsOn` edges the configs declare, project → projects it
 * names, from the staged load, only when a filter walks the graph (`...`,
 * `^...`). A spec the loader will reject is skipped; the run reports it.
 */
export async function taskEdges(
  root: string,
  projects: readonly ProjectMeta[],
  load: CliLoadOptions,
): Promise<{ edges: Map<string, string[]>; staged: Map<string, ProjectEntry> }> {
  const staged = await loadCliProjects(root, projects, 'all', load)
  return { edges: taskEdgesFrom(staged), staged }
}

/** The same edges, read from a load the caller already has. */
export function taskEdgesFrom(staged: ReadonlyMap<string, ProjectEntry>): Map<string, string[]> {
  const out = new Map<string, string[]>()
  for (const p of staged.values()) {
    const targets = new Set<string>()
    for (const task of Object.values(p.config.tasks ?? {})) {
      for (const raw of task.dependsOn ?? []) {
        let spec
        try {
          spec = parseDependencySpec(raw, 'dependsOn')
        } catch {
          continue
        }
        if (spec.kind === 'cross' && !spec.negated && spec.project !== p.name) {
          targets.add(spec.project)
        }
      }
    }
    if (targets.size > 0) out.set(p.name, [...targets].sort())
  }
  return out
}

/** A refusal a resolver returns; `code` is the thrown one's own, when it has one. */
type Refusal = { error: string; code?: string }

function refusalOf(err: unknown): Refusal {
  if (!(err instanceof Error)) return { error: String(err) }
  return isUserError(err) && err.code !== 'VX_E_REFUSED'
    ? { error: err.message, code: err.code }
    : { error: err.message }
}

/**
 * The filter `--affected` became; `env` is the `VX_AFFECTED_BASE` value that
 * gave its base, `plugin` the plugin whose `setBranch` did.
 */
export interface AffectedFilter {
  readonly filter: string
  readonly env?: string
  readonly plugin?: string
}

/**
 * The filter `--affected[=<base>]` stands for: `...[<base>]`. An empty base is
 * `VX_AFFECTED_BASE`'s, else a plugin's (`setBranch`: a PR's base), else the
 * merge base with `baseBranch`.
 */
export async function affectedFilterFor(
  cwd: string,
  affected: string,
  /** What the verb does instead on the base branch (`defaultAffectedBase`). */
  instead?: string,
  /** The verb's own discovery, whose `config` stage answered the branch. */
  discovered?: readonly ProjectMeta[],
): Promise<AffectedFilter | Refusal> {
  const root = await findWorkspaceRoot(cwd)
  const env = affected === '' ? (settingEnv('affectedBase') as string | undefined) : undefined
  let base = affected || (env ?? '')
  let plugin: string | undefined
  if (base === '') {
    const ws =
      (discovered === undefined ? undefined : workspaceOfDiscovery(discovered)) ??
      (await loadCliWorkspace(root))
    if (ws.branch.base !== undefined) plugin = ws.basePlugin
    try {
      base =
        ws.branch.base ??
        (await defaultAffectedBase(root, configuredBaseBranch(ws.workspaceConfig), instead))
    } catch (err) {
      if (!isUserError(err)) throw err
      return refusalOf(err)
    }
  }
  const filter = `...[${base}]`
  if (env !== undefined) return { filter, env }
  return plugin === undefined ? { filter } : { filter, plugin }
}

/**
 * What a selection of no project means. "Nothing changed" is legitimate: a
 * docs-only commit must not fail `--affected`. It is an error only when
 * something named concretely failed to resolve.
 */
function emptySelection(
  root: string,
  parsed: readonly ReturnType<typeof parseFilter>[],
  projects: ProjectMeta[],
  /** The `[<since>]` includes whose diff matched nothing. */
  emptyDiffs: ReadonlySet<ReturnType<typeof parseFilter>>,
  /** The diffs that named a change, though maybe in no project. */
  changedAny: ReadonlySet<ReturnType<typeof parseFilter>>,
  /** What each include that matched found on the walk it asked for: nothing. */
  emptyWalks: readonly string[],
  /** Each `[<since>]` filter's changed projects. */
  affectedByFilter: ReadonlyMap<ReturnType<typeof parseFilter>, ReadonlySet<string>>,
  /** The filter `--affected` became, if any. */
  byAffected: ReturnType<typeof parseFilter> | undefined,
): FilterResolution {
  const includes = parsed.filter((f) => !f.negate)
  // Every pattern matched and an exclusion took them all back: "no
  // projects matched filter(s): one, !one" read as a typo of `one`.
  const negations = parsed.filter((f) => f.negate).map((f) => f.raw)
  // With no include the base is every project: there is no "other filter".
  const excluded = `${negations.join(', ')} excluded every project${includes.length > 0 ? ' the other filters matched' : ''}`
  if (includes.length > 0 && includes.every((f) => f.gitSince !== undefined)) {
    if (includes.every((f) => emptyDiffs.has(f))) {
      const refs = [...new Set(includes.map((f) => f.gitSince))].join(', ')
      // The diff reached projects the selectors left out: "nothing affected"
      // denied a change the run can see.
      const elsewhere = includes.flatMap((f) => [...(affectedByFilter.get(f) ?? [])])
      if (elsewhere.length > 0) {
        const sels = includes.map((f) => f.raw).join(', ')
        return {
          empty: `nothing ${sels} ${includes.length > 1 ? 'select' : 'selects'} changed since ${refs}; the change reached ${listed(elsewhere)}`,
          discovered: { root, projects },
        }
      }
      // A base that is HEAD (a single-branch clone whose `origin/HEAD` is the
      // branch under test) can mark nothing; say so.
      const self = includes.map((f) => headBase(root, f.gitSince!)).find((b) => b !== undefined)
      // `HEAD` asked by name checks uncommitted work: "HEAD is HEAD itself"
      // read as nonsense for a valid question.
      // Spelled as it was asked: `--filter '[HEAD]'` was told to pass --affected.
      const as = (ref: string): string =>
        byAffected !== undefined && includes.includes(byAffected)
          ? `--affected=${ref}`
          : `--filter '[${ref}]'`
      const hint =
        self === undefined || (self === 'HEAD' && includes.some((f) => changedAny.has(f)))
          ? ''
          : self === 'HEAD'
            ? ` — the workspace has no change against HEAD; to compare commits, use the branch you merge into (${as('origin/main')}) or the previous commit (${as('HEAD~1')})`
            : ` — ${self} is HEAD itself: compare with ${self === 'origin/main' ? '' : `the branch you merge into (${as('origin/main')}) or `}the previous commit (${as('HEAD~1')})`
      return { empty: `nothing affected since ${refs}${hint}`, discovered: { root, projects } }
    }
    // The diff matched and a walk or exclusion left nothing: still exit 0,
    // said as what happened.
    return {
      empty: `no projects selected: ${emptyWalks.length > 0 ? emptyWalks.join('; ') : excluded}`,
      discovered: { root, projects },
    }
  }
  if (emptyWalks.length > 0) {
    return { error: `no projects selected: ${emptyWalks.join('; ')}` }
  }
  if (negations.length > 0) {
    return { error: `no projects selected: ${excluded}` }
  }
  return { error: 'no projects selected' }
}

export async function resolveFilters(
  cwd: string,
  raw: string[],
  load: CliLoadOptions = {},
  /** The filter `--affected` became, first in `raw`: its diff is kept per path for the run. */
  affected?: AffectedFilter,
  /** The verb a warning names: `vx show` and `vx watch` select as a run does. */
  verb: 'run' | 'show' | 'watch' = 'run',
  /** The verb's own discovery of this workspace, reused with its `config` stage. */
  discovered?: ProjectMeta[],
): Promise<FilterResolution> {
  const root = await findWorkspaceRoot(cwd)
  let parsed: ReturnType<typeof parseFilter>[]
  try {
    parsed = raw.map((r) => parseFilter(r, root))
  } catch (err) {
    const projects = await loadWorkspaceProjects(cwd, load)
    const refusal = refusalOf(err)
    const hint = climbHint(root, cwd, raw, projects)
    return hint === undefined ? refusal : { ...refusal, error: refusal.error + hint }
  }
  // By place, not text: a typed `--filter '...[main]'` beside `--affected=main`
  // was taken for it, and its whole projects never ran.
  const byAffected = affected === undefined ? undefined : parsed[0]
  // A git-diffing filter reads untracked files from the run's whole-tree walk,
  // which the run reuses. The walk needs only the root, so it starts before the
  // workspace config and discovery.
  const git = parsed.some((f) => f.gitSince !== undefined) ? lazyGitEnumeration(root) : undefined
  void git?.start()
  const discovering =
    discovered === undefined ? discoverCliProjects(root, load, git) : Promise.resolve(discovered)
  discovering.catch(() => {})
  // `sinceViaDeps` (`e2e...[main]`) walks the changed projects' dependents.
  const walksGraph = parsed.some(
    (f) => f.withDeps || f.withDependents || f.onlyDeps || f.sinceViaDeps === true,
  )
  // Every reader of staged configs here shares one load, which the run reuses
  // (`RunHandoff.staged`): the `project` stage runs once per project per run.
  // A project a sparse checkout left out loads from the lock: every
  // `--affected` and graph-walking selection refused it, though only a run
  // that selects it or depends on it needs it. Such a load is never handed
  // to the run, whose own load refuses what it needs.
  const sparseLeft = new Map<string, SparseLeft>()
  let stagedPromise: Promise<Map<string, ProjectEntry>> | undefined
  const stagedOnce = (): Promise<Map<string, ProjectEntry>> =>
    (stagedPromise ??= discovering.then((projects) =>
      loadCliProjects(root, projects, 'all', { ...load, sparseLeft }),
    ))
  // A scoped enumeration lists only its projects: null asks git.
  const enumeration = async () => (git === undefined ? undefined : await git.start())
  // Each `[<since>]` diff starts now: merge-base and diff need only root and
  // ref, so they overlap config and discovery. Sequential, as a shallow clone's
  // fetches must be; awaited in filter order, so refusals keep their place.
  const diffs = new Map<(typeof parsed)[number], Promise<AffectedChanges>>()
  let previous: Promise<unknown> | undefined
  for (const f of parsed) {
    if (f.gitSince === undefined) continue
    const args: Parameters<typeof affectedChanges>[0] = {
      workspaceRoot: root,
      since: f.gitSince,
      projects: discovering,
      workspaceGlobOwners: async (
        changed: readonly string[],
        nested: readonly string[],
        dirLinks: ReadonlySet<string>,
        untracked: ReadonlySet<string>,
      ) =>
        workspaceGlobOwners(
          root,
          await discovering,
          changed,
          load,
          stagedOnce,
          nested,
          dirLinks,
          untracked,
        ),
      fingerprintClaims: async () => workspaceFingerprintClaims(root, await discovering, load),
      keyPlugins: async () => {
        const projects = await discovering
        const ws = workspaceOfDiscovery(projects) ?? (await loadCliWorkspace(root))
        return ws.plugins.some((p) => p.key !== undefined && p.fingerprint === undefined)
      },
      sandboxPlugin: async () => {
        const projects = await discovering
        const ws = workspaceOfDiscovery(projects) ?? (await loadCliWorkspace(root))
        return ws.plugins.some((p) => p.sandbox !== undefined)
      },
      workspaceDefaults: async () => {
        const projects = await discovering
        const ws = workspaceOfDiscovery(projects) ?? (await loadCliWorkspace(root))
        return {
          clean: ws.workspaceConfig?.outputs?.clean !== undefined,
          strategy: ws.workspaceConfig?.inputs?.stability?.strategy !== undefined,
        }
      },
      ...(verb === 'show' ? {} : { lockedClaims: true as const }),
      untracked: async () => (await enumeration())?.untracked ?? null,
      links: async () => {
        const g = await enumeration()
        return g !== undefined && g.scopes.includes('.') ? g.links : null
      },
      ignoredLinks: async () => {
        const g = await enumeration()
        const ignored = g !== undefined && g.scopes.includes('.') ? g.ignored : undefined
        if (ignored?.length === 0) return []
        return ignoredLinkInputs(root, (await stagedOnce()).values(), ignored)
      },
      flagged: async () => {
        const g = await enumeration()
        return g !== undefined && g.scopes.includes('.') ? g.flagged : null
      },
    }
    // A typed `[<since>]` needs only the projects, not the per-task paths,
    // but its changed paths too: they say whether the tree is clean.
    const diff = (): Promise<AffectedChanges> => affectedChanges(args, f === byAffected)
    const started = previous === undefined ? diff() : previous.then(diff)
    started.catch(() => {})
    diffs.set(f, started)
    previous = started
  }
  const projects = await discovering
  let edges: Map<string, string[]> | undefined
  if (walksGraph) {
    try {
      edges = taskEdgesFrom(await stagedOnce())
    } catch (err) {
      return refusalOf(err)
    }
  }
  // A tag lives in the config, so a `tag:` selector needs the staged load
  // (a `project` plugin may have given or edited the tags).
  let tags: Map<string, readonly string[]> | undefined
  if (parsed.some((f) => f.tag === true)) {
    try {
      tags = new Map([...(await stagedOnce()).values()].map((p) => [p.name, p.config.tags ?? []]))
    } catch (err) {
      return refusalOf(err)
    }
  }
  const graph = buildPackageGraph(projects, edges)
  // The graph a run reusing this discovery builds is this one when the task
  // edges added none: each is a discovered edge already, or names no project.
  const known = new Set(projects.map((p) => p.name))
  if (
    edges === undefined ||
    projects.every((p) =>
      (edges.get(p.name) ?? []).every((t) => !known.has(t) || p.deps?.includes(t) === true),
    )
  )
    discoveryOf(projects).graph = graph

  // Every `[<since>]` filter's diff, started above, is in before the pure
  // applyFilters pass runs.
  const affectedByFilter = new Map<(typeof parsed)[number], Set<string>>()
  // The diffs that named a change, though maybe in no project: a root file
  // no task declares. Then the tree is not clean against HEAD.
  const changedAny = new Set<(typeof parsed)[number]>()
  let changes: AffectedChanges | undefined
  for (const [f, diff] of diffs) {
    try {
      const answer = await diff
      let names = answer.projects
      if (answer.changed.length > 0 || answer.nested !== undefined) changedAny.add(f)
      if (f === byAffected) {
        changes = answer
        // Once anything changed, a task with `exec` and no `inputs` is
        // affected wherever it is (M, 2026-11-25), and a `graph` plugin may
        // tie any task to a changed path: every project is a candidate, and
        // the run keeps what its final graph reaches. No change at all is
        // "nothing affected", with the base named.
        if (answer.changed.length > 0 || answer.nested !== undefined)
          names = new Set(projects.map((p) => p.name))
      }
      affectedByFilter.set(f, names)
    } catch (err) {
      const refusal = refusalOf(err)
      // A base the variable or a plugin gave was reported as if typed.
      if (f === byAffected && refusal.code === 'VX_E_AFFECTED_BASE') {
        if (affected?.env !== undefined)
          return { ...refusal, error: `VX_AFFECTED_BASE=${affected.env}: ${refusal.error}` }
        if (affected?.plugin !== undefined)
          return { ...refusal, error: `the base ${affected.plugin} named: ${refusal.error}` }
      }
      return refusal
    }
  }

  const unmatched: string[] = []
  const emptyWalks: string[] = []
  // The `[<since>]` includes whose diff matched nothing: only then is "nothing
  // affected" the fact. One that matched and lost every project to an exclusion
  // or walk says which.
  const emptyDiffs = new Set<(typeof parsed)[number]>()
  const selected = applyFilters({
    filters: parsed,
    projects,
    graph,
    affectedByFilter,
    ...(tags !== undefined ? { tags } : {}),
    // A `[<since>]` matching nothing is "nothing changed"; only a name or path
    // pattern matching no project is a likely typo.
    onNoMatch: (f, emptyDiff) => {
      if (emptyDiff) emptyDiffs.add(f)
      else unmatched.push(f.raw)
    },
    // A pattern that matched, with nothing on the walk it asked for: the fact
    // to say, where "no projects matched" read as a typo.
    onEmptyWalk: (f, matched) => {
      if (f.negate) return
      const which = matched.join(', ')
      const several = matched.length > 1
      emptyWalks.push(
        f.onlyDeps
          ? `filter "${f.raw}" matched ${which}, which ${several ? 'depend' : 'depends'} on no project`
          : `filter "${f.raw}" matched ${which}, and no project depends on ${several ? 'them' : 'it'}`,
      )
    },
  })
  // A filter that matched nothing fails the run even when another matched
  // (M, 2026-11-22): `--filter ui --filter nope` running only ui hid the typo.
  if (unmatched.length > 0) {
    // One line, not a warning per pattern then the same error: the patterns are
    // in it, with the nearest project name as hint. Only patterns that matched
    // nothing.
    const hint =
      bracedHint(root, parsed, unmatched, projects, graph) ??
      rootRelativeHint(root, cwd, parsed, unmatched, projects, graph) ??
      unicodeFormHint(root, unmatched, projects) ??
      didYouMean(unmatched, projects, tags)
    // Quoted: bare, `apq...` and the hint's
    // full stop read `apq....` in the flat message `--format json` carries.
    return {
      error: `no projects matched filter(s): ${unmatched.map((f) => `"${f}"`).join(', ')}${hint}`,
    }
  }
  if (selected.size === 0)
    return emptySelection(
      root,
      parsed,
      projects,
      emptyDiffs,
      changedAny,
      emptyWalks,
      affectedByFilter,
      byAffected,
    )
  // Each include is a union: `--filter other` runs its tasks whether or not the
  // `--affected` diff reaches them; an exclude still removes.
  const others = parsed.filter((f) => f !== byAffected)
  const outright =
    changes !== undefined && others.some((f) => !f.negate)
      ? [
          ...applyFilters({
            filters: others,
            projects,
            graph,
            affectedByFilter,
            ...(tags !== undefined ? { tags } : {}),
          }),
        ].filter((n) => selected.has(n))
      : []
  let staged: Map<string, ProjectEntry> | undefined
  if (stagedPromise !== undefined) {
    try {
      staged = await stagedPromise
    } catch {
      // The owners walk fell through to its per-file sweep; the run loads for itself.
      staged = undefined
    }
    if (sparseLeft.size > 0) staged = undefined
  }
  return {
    names: [...selected].sort(),
    byDiff: parsed.some((f) => !f.negate && f.gitSince !== undefined),
    ...(staged !== undefined ? { staged } : {}),
    discovered: { root, projects },
    ...(changes !== undefined ? { affected: changes } : {}),
    ...(outright.length > 0 ? { outright: outright.sort() } : {}),
  }
}

interface PickedTask {
  project: string
  task: string
  description?: string
}

/**
 * The line that sends a scripts workspace to vx-migrate, with `root`'s own
 * package manager, at this vx's version: a runner may answer a bare name from
 * its cache.
 */
export function migrateHint(mjs: boolean, root: string, running = VERSION): string {
  return `${workspaceRunner(root)} @vzn/vx-migrate${running === '0.0.0' ? '' : `@${running}`}${mjs ? ' --mjs' : ''}`
}

/**
 * What a workspace with no task yet says, picker or not: `vx init` writes no
 * task.
 */
export function noTasksDeclared(): string {
  return 'no tasks declared in any project. Declare one under `tasks` in a vx.config, then run `vx lock`'
}

/**
 * The task the user picks from a numbered menu; null when nothing was
 * picked (said on stderr), `'interrupted'` for a Ctrl-C at the prompt.
 */
export async function pickTask(
  cwd: string,
  io: { input?: NodeJS.ReadableStream; output?: NodeJS.WritableStream } = {},
  load: CliLoadOptions = {},
  /** The projects `--filter` / `--affected` selected; every project when absent. */
  only?: ReadonlySet<string>,
): Promise<PickedTask | null | 'interrupted'> {
  const projects = await loadWorkspaceProjects(cwd, load)
  // The staged load: a task a `project` plugin gave a config-less package
  // is on the menu, as it is in a run.
  const root = await findWorkspaceRoot(cwd)
  // A task of a project a sparse checkout left out is listed: picked, the
  // run names the checkout.
  const staged = await loadCliProjects(root, projects, 'all', { ...load, sparseLeft: new Map() })
  const entries: PickedTask[] = []
  for (const meta of projects) {
    if (only !== undefined && !only.has(meta.name)) continue
    const config = staged.get(meta.name)?.config
    if (config === undefined) continue
    const taskNames = Object.keys(config.tasks ?? {})
      .filter((t) => !isDefaultBuild(config.tasks?.[t]))
      .sort()
    for (const t of taskNames) {
      const task = config.tasks?.[t]
      const desc =
        task?.description === undefined
          ? undefined
          : maskedCommand(task.description, task.exec?.env)
      entries.push({ project: meta.name, task: t, ...(desc ? { description: desc } : {}) })
    }
  }
  if (entries.length === 0 && only !== undefined) {
    sayNotice(
      'error',
      'vx run',
      `no tasks declared in the selected projects (${[...only].sort().join(', ')})`,
    )
    return null
  }
  if (entries.length === 0) {
    sayNotice('error', 'vx run', noTasksDeclared())
    return null
  }
  // The menu is a conversation with the terminal, not the run's output: on
  // stdout, `vx run > out.txt` put it in the file and asked a blank screen.
  const out = io.output ?? process.stderr
  const numW = String(entries.length).length
  // Columns on screen: a CJK name is two columns a character.
  const idW = Math.max(...entries.map((e) => Bun.stringWidth(`${e.project}#${e.task}`)))
  out.write('Tasks:\n')
  entries.forEach((e, i) => {
    const n = String(i + 1).padStart(numW, ' ')
    const name = `${e.project}#${e.task}`
    // Padded only to line up a description: trailing spaces past the
    // terminal's width wrapped every bare row into a blank line.
    const desc = e.description ? `  ${printable(e.description)}` : ''
    const id = desc === '' ? name : name + ' '.repeat(idW - Bun.stringWidth(name))
    out.write(`  ${n}. ${id}${desc}\n`)
  })
  // Imported here, the picker's one use: a run that never asks paid ~0.7 ms
  // for it at every start, past the stdout stream it shares code with.
  const readline = await import('node:readline/promises')
  const rl = readline.createInterface({
    input: io.input ?? process.stdin,
    output: out,
  })
  // On a terminal readline takes Ctrl-C and Ctrl-D raw and rejects with an
  // AbortError, shown as a stack. A SIGINT listener tells them apart: Ctrl-C is
  // an interrupt (exit 130), Ctrl-D an answer that never came.
  const abort = new AbortController()
  let interrupted = false
  rl.on('SIGINT', () => {
    interrupted = true
    abort.abort()
  })
  try {
    let answer: string
    try {
      answer = (
        await rl.question(`Pick a task [1-${entries.length}]: `, { signal: abort.signal })
      ).trim()
    } catch (err) {
      if (!(err instanceof Error) || err.name !== 'AbortError') throw err
      if (interrupted) return 'interrupted'
      out.write('\n')
      sayNotice('info', 'vx run', 'no task picked')
      return null
    }
    // Digits only: `Number` took `1.0`, `0x2` and `1e0` as a pick, and the
    // answer is echoed escaped, as a pasted escape would repaint the screen.
    const n = /^\d+$/.test(answer) ? Number(answer) : NaN
    if (!Number.isInteger(n) || n < 1 || n > entries.length) {
      sayNotice(
        'error',
        'vx run',
        `invalid selection: ${printable(answer)} (type a number from 1 to ${entries.length})`,
      )
      return null
    }
    return entries[n - 1] ?? null
  } finally {
    rl.close()
  }
}

/**
 * `. A directory takes a git ref braced: did you mean {libs}[HEAD]?` for an
 * unmatched `./libs[HEAD]`: unbraced, the brackets are a glob class (as pnpm
 * and Turbo read it). Only when the braced directory matches.
 */
function bracedHint(
  root: string,
  parsed: readonly ReturnType<typeof parseFilter>[],
  unmatched: readonly string[],
  projects: ProjectMeta[],
  graph: PackageGraph,
): string | undefined {
  for (const f of parsed) {
    if (!f.isPath || f.exactDir === true || !unmatched.includes(f.raw)) continue
    const at = (f.negate ? 1 : 0) + (f.withDependents ? 3 : 0) + (f.onlyDependents ? 1 : 0)
    const m = /^(\.\/[^{}[\]]+|\.)\[([^\]]+)\](\^?\.\.\.)?$/.exec(f.raw.slice(at))
    if (m === null) continue
    const dir = m[1] === '.' ? '.' : m[1]!.slice(2)
    const braced = parseFilter(`{${dir}}`, root)
    if (
      applyFilters({ filters: [braced], projects, graph, affectedByFilter: new Map() }).size === 0
    )
      continue
    const meant = `${f.raw.slice(0, at)}{${dir}}[${m[2]}]${m[3] ?? ''}`
    return `. A directory takes a git ref braced: did you mean ${meant}?`
  }
  return undefined
}

/**
 * `. A path filter is relative to the workspace root: did you mean
 * ./packages/lib?` for an unmatched `./lib` typed in `packages/`, as pnpm
 * reads a path. Only when the root-relative path selects a project.
 */
function rootRelativeHint(
  root: string,
  cwd: string,
  parsed: readonly ReturnType<typeof parseFilter>[],
  unmatched: readonly string[],
  projects: ProjectMeta[],
  graph: PackageGraph,
): string | undefined {
  const sub = relPosix(root, path.resolve(cwd))
  if (sub === '' || sub === '..' || sub.startsWith('../')) return undefined
  for (const f of parsed) {
    if (!f.isPath || f.exactDir === true || !unmatched.includes(f.raw)) continue
    const at = (f.negate ? 1 : 0) + (f.withDependents ? 3 : 0) + (f.onlyDependents ? 1 : 0)
    const rest = f.raw.slice(at)
    const braced = /^\{([^{}]*)\}(.*)$/.exec(rest)
    const bare = braced === null ? /^(\.\/.*?|\.)((?:\^?\.\.\.)?)$/.exec(rest) : null
    const m = braced ?? bare
    if (m === null) continue
    const dir = path.posix.join(sub, m[1]!)
    const meant = `${f.raw.slice(0, at)}${braced !== null ? `{${dir}}` : `./${dir}`}${m[2]}`
    // Whether the path names a project, its ref and `!` aside.
    const { gitSince: _since, sinceViaDeps: _via, ...reread } = parseFilter(meant, root)
    const hit = applyFilters({
      filters: [{ ...reread, negate: false }],
      projects,
      graph,
      affectedByFilter: new Map(),
    })
    if (hit.size === 0) continue
    return `. A path filter is relative to the workspace root: did you mean ${meant}?`
  }
  return undefined
}

/**
 * `--filter ../b` typed in `a/` (pnpm's cwd-relative sibling) climbs out of
 * the root, as vx reads a path; a project that path names from the cwd gets
 * its root-relative spelling.
 */
function climbHint(
  root: string,
  cwd: string,
  raw: readonly string[],
  projects: readonly ProjectMeta[],
): string | undefined {
  for (const r of raw) {
    const m = /^(!?)(\{)?((?:\.\/)?\.\.(?:\/[^{}]*?)?)\/?\}?(\^?\.\.\.)?$/.exec(r)
    if (m === null) continue
    const at = path.resolve(cwd, m[3]!)
    const rel = relPosix(root, at)
    if (rel === '' || rel === '..' || rel.startsWith('../')) continue
    if (!projects.some((p) => path.resolve(p.dir) === at)) continue
    const dir = m[2] !== undefined ? `{${rel}}` : `./${rel}`
    return `; did you mean ${m[1]}${dir}${m[4] ?? ''}?`
  }
  return undefined
}

/**
 * A name or folder typed in one Unicode form (NFC) that is the other (NFD) on
 * disk: two edits apart, so no near-name hint, and the list named the
 * project exactly as typed.
 */
function unicodeFormHint(
  root: string,
  unmatched: readonly string[],
  projects: readonly ProjectMeta[],
): string | undefined {
  for (const pattern of unmatched) {
    const typed = typedName(pattern)
      .replace(/^\{(.*)\}$/, '$1')
      .replace(/^\.\//, '')
      .replace(/\/+$/, '')
    const want = typed.normalize('NFC')
    for (const p of projects)
      for (const form of [p.name, relPosix(root, p.dir)])
        if (form !== typed && form.normalize('NFC') === want)
          return `. "${typed}" is not ${form}, though they look the same: the two are written in different Unicode forms (NFC and NFD)`
  }
  return undefined
}

/** A pattern as a name: its `[<since>]` and graph operators aside. */
// `^\.\.\.` anchored in one alternation with `!` kept `!...apq`'s dots.
const typedName = (pattern: string): string =>
  pattern
    .replace(/\[[^\]]*\]$/, '')
    .replace(/^!/, '')
    .replace(/^\.\.\.|\.\.\.$|\^/g, '')

/** The hint for the first unmatched pattern: a near tag for a `tag:` one, else a near project name. */
function didYouMean(
  unmatched: readonly string[],
  projects: Iterable<{ name: string }>,
  tags: ReadonlyMap<string, readonly string[]> | undefined,
): string {
  const first = unmatched[0] === undefined ? undefined : typedName(unmatched[0])
  if (first?.startsWith('tag:') !== true) return didYouMeanProject(unmatched, projects)
  const known = [...new Set([...(tags?.values() ?? [])].flat())].sort()
  if (known.length === 0) return '. No project declares tags'
  const best = nearest(first.slice(4), known)
  return best !== undefined ? `. Did you mean tag:${best}?` : `. Tags: ${listed(known)}`
}

/**
 * The patterns a comma list names. A comma in a glob's braces is no list, and a
 * braced dir list (Turbo's `{cli,docs}`) is one braced dir each.
 */
function commaList(pattern: string): string[] {
  const braced = pattern.length > 2 && pattern.startsWith('{') && pattern.endsWith('}')
  const body = braced ? pattern.slice(1, -1) : pattern
  const parts: string[] = []
  let depth = 0
  let start = 0
  for (let i = 0; i <= body.length; i++) {
    const c = body[i]
    if (c === '{') depth++
    else if (c === '}') depth--
    else if (i === body.length || (c === ',' && depth === 0)) {
      const part = body.slice(start, i)
      if (part !== '') parts.push(braced ? `{${part}}` : part)
      start = i + 1
    }
  }
  return parts
}

/** `. Did you mean @acme/app?` for the first unmatched pattern within two edits of a project name. */
function didYouMeanProject(
  unmatched: readonly string[],
  projects: Iterable<{ name: string }>,
): string {
  const names = [...projects].map((p) => p.name)
  // A scoped name typed without its scope (`vx-otel` for `@vzn/vx-otel`) is
  // many edits from the whole name and none from the part after the `/`.
  const byBare = new Map<string, string[]>()
  for (const n of names) {
    const bare = n.slice(n.indexOf('/') + 1)
    if (bare !== n) byBare.set(bare, [...(byBare.get(bare) ?? []), n])
  }
  for (const pattern of unmatched) {
    const typed = typedName(pattern)
    // Two edits from any two-letter name: `--filter //` hinted `ui`.
    if (typed === '//') {
      return '. `//` is the workspace root, which is no project here: add a vx.config there and run `vx lock`'
    }
    // Nx's `--projects=a,b`: the edit distance hinted the first name alone.
    // The operators wrap the list: `{app,lib}...` is `--filter app... --filter lib...`.
    const [, pre, list, post] = /^(!?(?:\.\.\.\^?)?)(.*?)((?:\^?\.\.\.)?)$/.exec(pattern)!
    const parts = commaList(list!)
    if (parts.length > 1) {
      // `{app,lib}` of project names: `--filter {app}` is the directory app,
      // which named nothing again.
      const each = parts.map(
        (p) =>
          `${pre}${p.startsWith('{') && names.includes(p.slice(1, -1)) ? p.slice(1, -1) : p}${post}`,
      )
      return `. A filter is one pattern: ${each.map((p) => `--filter ${shellQuote(p)}`).join(' ')}`
    }
    // The pattern as typed with the name put right: `apq...` hinted `app`,
    // and the run it was copied into dropped the dependencies.
    const meant = (name: string): string => `. Did you mean ${pattern.replace(typed, name)}?`
    // A task id where a project goes (`--filter app#build`): the filter
    // takes the project, and the projects listed beside it hid why.
    const hash = typed.indexOf('#')
    const project = typed.slice(0, Math.max(hash, 0))
    const owner =
      hash <= 0 ? undefined : names.includes(project) ? project : nearest(project, names)
    if (owner !== undefined)
      return `. A filter names projects; did you mean ${pattern.replace(typed, owner)}?`
    const best = nearest(typed, names)
    if (best !== undefined) return meant(best)
    const bare = byBare.has(typed) ? typed : nearest(typed, byBare.keys())
    const scoped = bare === undefined ? undefined : byBare.get(bare)
    if (scoped?.length === 1) return meant(scoped[0]!)
    // A name cut short (`@m/slow` for `@m/slow-tests`) is past the edit budget.
    const opened = names.filter((n) => n.startsWith(typed))
    if (typed !== '' && opened.length === 1) return meant(opened[0]!)
  }
  return names.length === 0 ? '' : `. Projects: ${listed(names)}`
}
