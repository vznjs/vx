// The sandbox half of an `ExecuteRequest`: what a task may read and write,
// where denials are reported, and the filesystem groundwork a bind needs
// (bwrap cannot bind a path that does not exist). Shared by the cached path
// (through the executor) and the persistent path (spawned in execute-task).

import { existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, statSync } from 'node:fs'
import { lstat, mkdir, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { repoFacts, repoRootOf } from '../cache/index.js'
import type { ExecConfig } from '../config.js'
import type { ExecuteRequest, ResolvedSandboxConfig, SandboxViolation } from '../exec/index.js'
import { bindableWrites, globDir, punchWalls } from './binds.js'
import {
  atOrUnder,
  grantAlternatives,
  isMountableLiteral,
  namesDirectory,
  loopbackPorts,
  replacedBySandbox,
  unmountable,
  toRealPath,
  nameDir,
} from './paths.js'
import { initSandbox, probeSandbox, resetSandbox } from './session.js'
import { taskTmpRoot } from './tmp.js'
import { dependencyReadLinks, resolveSandboxConfig, throughLinks } from './grants.js'
import { thrownReason } from './probe.js'
import type { TaskNode } from '../graph/index.js'
import {
  BUN_GLOB_WILDCARDS,
  grantPrefix,
  forgetPlaceholder,
  lstatOrAbsent,
  notePlaceholder,
  relPosix,
  restorableOutput,
  scannable,
  helperDirs,
  ignoreDir,
  storesHome,
  UserError,
} from '../util/index.js'

/**
 * Arm the sandbox runtime for a run, lazily: only when at least one task
 * opts in through its `sandbox: {...}` block. A task that needs sandboxing
 * on a platform without one is a hard error, so it never silently runs
 * unsandboxed. Returns whether the runtime was armed — the run resets it
 * at the end (`resetSandbox`), or the next run inits on top of stale
 * proxy state.
 */
export interface SandboxArmer {
  /**
   * Probe availability and start the runtime, once; every later call
   * shares the same promise. Throws the `sandbox not available` UserError
   * when the platform cannot host it.
   */
  arm(): Promise<void>
  /** True once `arm()` has completed — the run then owns a runtime to reset. */
  readonly armed: boolean
}

/** What the run's sandbox union reads of a task: a `TaskNode`, or a worker's order. */
export interface SandboxedNode {
  readonly config: { readonly exec?: { readonly sandbox?: ExecConfig['sandbox'] } }
}

/**
 * What SRT's run-wide `initialize()` is armed with, folded from every
 * sandboxed task in the graph — or `null` when the run has none.
 *
 * Split out of `prepareSandbox` (pure motion) because it is the only
 * part of the arming that can be READ without starting a sandbox: the
 * call itself is observable solely through a live runtime, so the values
 * it carries had no witness of any kind and three separate widenings of
 * them survived a whole-suite mutation sweep (item 537).
 */
export interface SandboxRunUnion {
  /** Domains the run's filtering proxy will accept, in declaration order. */
  domains: string[]
  /**
   * Domains the proxy refuses, whichever task asks: every task's
   * `deny.network`. The proxy is the run's, so a deny is too (B-21).
   */
  deniedDomains: string[]
  /** Whether SRT's all-or-nothing `socket(AF_UNIX)` filter is lifted for the run. */
  unixSockets: boolean
  /** Whether any task grants `gitConfig`, which SRT reads run-wide and vx sets per wrap (B-41). */
  gitConfig: boolean
  /** Whether EVERY sandboxed task accepts the weaker nested profile. */
  weakerNested: boolean
  /** Whether any does: SRT reads the profile run-wide, so such a run sets it per wrap. */
  weakerAny: boolean
}

export function sandboxRunUnion(nodes: Iterable<SandboxedNode>): SandboxRunUnion | null {
  const sandboxed = [...nodes].filter((n) => n.config.exec?.sandbox !== undefined)
  if (sandboxed.length === 0) return null
  const weakerNested = sandboxed.every((n) => n.config.exec?.sandbox?.weakerWhenNested === true)
  const domains = new Set<string>()
  const denied = new Set<string>()
  let unixSockets = false
  let gitConfig = false
  for (const n of sandboxed) {
    const allow = n.config.exec?.sandbox?.allow
    const net = allow?.network
    // `network: true` adds nothing to the union: folded in as `*` it would
    // widen the allowlist every OTHER task in the run is filtered against.
    // It does not skip the proxy either, so it reaches only the domains
    // some task of the run lists (schema.md § network is per-RUN).
    if (Array.isArray(net)) for (const d of net) domains.add(d)
    for (const d of n.config.exec?.sandbox?.deny?.network ?? []) denied.add(d)
    const sockets = allow?.unixSockets
    if (sockets === true || (Array.isArray(sockets) && sockets.length > 0)) unixSockets = true
    const lb = allow?.localBinding
    if (Array.isArray(lb) && lb.length > 0 && process.platform === 'linux') unixSockets = true
    // A loopback port the task reaches is relayed through a unix socket too.
    if (process.platform === 'linux' && loopbackPorts(net).length > 0) unixSockets = true
    if (allow?.gitConfig === true) gitConfig = true
  }
  const weakerAny = sandboxed.some((n) => n.config.exec?.sandbox?.weakerWhenNested === true)
  return {
    domains: [...domains],
    deniedDomains: [...denied],
    unixSockets,
    gitConfig,
    weakerNested,
    weakerAny,
  }
}

/**
 * Prepare the sandbox for a run WITHOUT starting it. Starting is
 * `arm()`, and it happens on the first task that actually executes inside
 * a sandbox — not up front. Up front, every run of a sandboxed workspace
 * paid the probe (a sandboxed `true` through the runtime, ~300–400 ms on
 * Linux, the runtime module's own load included) even when every task was
 * a cache hit and nothing executed; measured 2026-09-10 on this repo's
 * own warm gate: `classify + probe` 288 ms of a 798 ms run. A hit needs
 * no sandbox, so a hit pays nothing. `run()` arms early only when a
 * sandboxed task is sure to execute (C-76).
 *
 * The domain union is computed here from every sandboxed node, because
 * SRT runs ONE filtering proxy per run and checks every request against
 * the allowlist given to `initialize()` — never the per-call one
 * (`sandbox-manager.js`, 0.0.75 and 0.0.76). A task that declares no domains still
 * reaches nothing: its profile is not given the proxy's port at all.
 * The unix-socket allowance is per run the same way: SRT's Linux seccomp
 * filter on `socket(AF_UNIX)` is all-or-nothing and read at
 * `initialize()`, so a task declaring `unixSockets`, a `localBinding`
 * port list or a loopback port in `network` (each bridge is a unix socket
 * the task's side creates), lifts
 * it for the run. macOS keeps per-task precision through vx's own rules.
 */
export function prepareSandbox(nodes: Iterable<SandboxedNode>): SandboxArmer | null {
  const union = sandboxRunUnion(nodes)
  if (union === null) return null
  const { domains, deniedDomains, unixSockets, gitConfig, weakerNested, weakerAny } = union
  let pending: Promise<void> | undefined
  let armed = false
  return {
    get armed() {
      return armed
    },
    arm() {
      pending ??= (async () => {
        try {
          const avail = await probeSandbox({ weakerNested })
          if (!avail.available) throw new UserError(`sandbox not available: ${avail.reason}`)
          await initSandbox({
            allowedDomains: domains,
            deniedDomains,
            ...(unixSockets ? { allowAllUnixSockets: true } : {}),
            ...(gitConfig ? { gitConfig: true } : {}),
            ...(weakerAny ? { weakerNested: true } : {}),
          })
        } catch (err) {
          // The Linux probe brings the runtime up, and only an armed run
          // resets it: a refusal past the probe left its proxy holding the
          // process open, and the run hung after its summary (2026-10-02).
          await resetSandbox().catch(() => {})
          // A throw from the runtime itself (its bridge needs socat, which
          // the dependency check does not cover) gets the same one-line
          // verdict as a refused probe, not an internal error with a stack.
          if (err instanceof UserError) throw err
          throw new UserError(`sandbox not available: ${thrownReason(err)}`)
        }
        armed = true
      })()
      return pending
    },
  }
}

/**
 * Moves vx into the workspace root when it was started below it, for a
 * run with a sandboxed task; the returned function moves it back. The
 * runtime denies its dangerous names (`.bashrc`, `.vscode`, …) in the
 * process's cwd, and bwrap makes each one missing there on the host to
 * mount over: run from a project whose root file grant binds it writable
 * (`tsconfig.tsbuildinfo`), the stubs came and went in the user's folder
 * during every task, and one under `inputs` left the task unsaved. vx's
 * own scan (`scopedMandatoryDenies`) takes the cwd for the root too. A
 * cwd it cannot read or leave stays: the move is no reason to fail a run.
 */
export function standAtRoot(workspaceRoot: string): () => void {
  try {
    const here = process.cwd()
    const root = toRealPath(workspaceRoot)
    const real = toRealPath(here)
    if (real === root || !atOrUnder(real, root)) return () => {}
    process.chdir(root)
    return () => {
      try {
        if (process.cwd() === root) process.chdir(here)
      } catch {
        // gone meanwhile: stay at the root
      }
    }
  } catch {
    return () => {}
  }
}

/**
 * The sandbox half of an `ExecuteRequest` for one task, shared by the
 * cached path (through the executor) and the persistent path (spawned here).
 *
 * The user's grants derive NOTHING from `cache` (2026-09-05). Those
 * are two different questions: `inputs` says what INVALIDATES the
 * task, `sandbox.allow` says what it may TOUCH. Deriving one from the other
 * coupled them in both directions — a declaration added for caching
 * silently widened the sandbox, and a path the task needed had to be
 * laundered through the cache key to get it. A sandboxed task declares
 * its own reads and writes.
 *
 * `node_modules` is the one grant core still makes: it is where the task's
 * own PATH gets its `.bin` entries, and denying it made the sandbox
 * unusable for anything that imports a dependency (`bun build --compile`
 * died with only `error: An unknown error occurred (Unexpected)`; owner
 * call 2026-09-04). Declaring `inputs` may NARROW that grant, never widen
 * anyone's (2026-09-24): `keyed` is the set of project directories the
 * task's key answers for (keyed-projects.ts), cached or not (a cached
 * dependant folds an uncached key), and `undefined` for a task with no
 * `inputs`, which has no key to be stale.
 *
 * The other is the outputs of the tasks its key folds
 * (`dependencyOutputs`, 2026-11-06): an edge the user drew, whose files
 * this key already answers for, so the read can replay nothing stale —
 * only the files the outputs take, never what lies beside them.
 */
export async function sandboxRequestFor(
  node: Pick<TaskNode, 'projectDir'>,
  sandbox: NonNullable<ExecConfig['sandbox']>,
  workspaceRoot: string,
  keyed: ReadonlySet<string> | undefined,
  /** The projects nested in this one (their dirs): a wall its grants do not reach. */
  nested: readonly string[] = [],
  /**
   * The run's cache directory. `.vx/cache` is walled wherever it is; a
   * `cacheDir` configured inside a project was not, and a task whose write
   * grant covered it could plant artifacts and index rows (L-24).
   */
  cacheDir?: string,
  /** The dependencies' outputs it may read (`dependencyReads`): absolute paths. */
  dependencyOutputs: readonly string[] = [],
  /** The heads walked for them (`dependencyReads`): a refused read under one is reported. */
  dependencyReported: readonly string[] = [],
  /** The projects nested in a keyed one, by its dir (keyed-projects.ts `nestedDirsOf`). */
  nestedOf: (projectDir: string) => readonly string[] = () => [],
  /** The paths git ignores in a keyed one that no task names (keyed-projects.ts `unkeyedIgnoredOf`). */
  ignoredOf?: (projectDir: string) => Promise<readonly string[]>,
): Promise<SandboxRequest> {
  // The runtime reads a path holding a bracket as a pattern: on Linux it
  // mounted no such write path (B-60); seatbelt's rules compile it as a
  // character class, so vx's own workspace wall matched nothing (B-65).
  // A `*` or `?` is one too, and its grants matched the project's siblings.
  const home = toRealPath(node.projectDir)
  // Linux mounts each path by name (`nameDir` keeps vx's own globs from
  // reading the project's as a pattern, and SRT is handed it literal).
  if (process.platform === 'linux') {
    for (const d of [node.projectDir, home, workspaceRoot, toRealPath(workspaceRoot)]) nameDir(d)
  }
  const bad = unmountable(home)
  if (bad !== null) throw new UserError(`exec.sandbox: ${home} ${bad.why}${bad.rest}`)
  const devTmp = tmpUnderDev()
  if (devTmp !== undefined)
    throw new UserError(
      `exec.sandbox: the temp directory ${devTmp} is under /dev, which the Linux sandbox ` +
        `replaces with its own, so the task cannot reach vx's sockets there — point TMPDIR ` +
        `outside /dev, or run the task without exec.sandbox`,
    )
  // A workspace dependency is a SYMLINK in `node_modules` pointing at a
  // sibling project, so granting `node_modules` grants a link whose
  // target is outside it. That target is a dependency, not a reach-out:
  // no project config should have to name a sibling to import what its
  // own `package.json` depends on (2026-09-05) — when the key
  // moves with it.
  const links = await linkedDeps(node.projectDir, workspaceRoot, keyed)
  // A granted package is bound whole, and its nested projects with it,
  // whose files its key never folds (a glob stops at a nested project):
  // an edit there was a stale hit. Walled unless the key answers for them
  // too; reported, as a withheld package is.
  const linkedWalls =
    keyed === undefined
      ? []
      : links.keyedGranted
          .flatMap(nestedOf)
          .filter((d) => !keyed.has(d))
          .map(toRealPath)
  // Its ignored files no task declares stay readable (a task may keep its
  // own cache undeclared), but no hit lays them: a read is noted
  // (`unkeyedReadsNote`), the dependency's `dist/` under
  // `outputs: { files: [] }` held another branch's build after a switch.
  // So is a keyed project a read grant reaches: `tsc -b` with
  // `read: ['../core']` built against core's undeclared `lib/` from
  // another branch. Not one holding this project (the root's), which every
  // grant is under, nor one nested in it, walled from its grants; and not
  // a nested project of the one reached, whose files no task there writes.
  const unkeyedOf = async (dir: string, nestedIn: readonly string[]) =>
    (await ignoredOf!(dir))
      .map((p) => ({ dir, path: toRealPath(p) }))
      .filter((u) => !nestedIn.some((n) => atOrUnder(u.path, n)))
  const unkeyed: Array<{ dir: string; path: string }> = []
  const reached: Array<{ dir: string; nested: string[] }> = []
  if (keyed !== undefined && ignoredOf !== undefined) {
    const readGrants = (sandbox.allow?.read ?? [])
      .filter((r) => !r.startsWith('!'))
      .map((r) => toRealPath(path.resolve(node.projectDir, expandHome(grantPrefix(r)))))
      // One inside the project reaches no other: no keyed dir is resolved.
      .filter((r) => !atOrUnder(r, home))
    const byGrant = (readGrants.length === 0 ? [] : [...keyed]).filter((d) => {
      if (links.keyedGranted.includes(d)) return false
      const real = toRealPath(d)
      if (atOrUnder(home, real) || atOrUnder(real, home)) return false
      return readGrants.some((r) => atOrUnder(real, r) || atOrUnder(r, real))
    })
    const found = await Promise.all([
      ...links.keyedGranted.map((d) => unkeyedOf(d, nestedOf(d).map(toRealPath))),
      ...byGrant.map((d) => unkeyedOf(d, nestedOf(d).map(toRealPath))),
    ])
    unkeyed.push(...found.flat())
    for (const dir of new Set([...links.keyedGranted, ...byGrant]))
      reached.push({ dir, nested: nestedOf(dir).map(toRealPath) })
  }
  const depDirs = [
    ...links.granted.flatMap((g) => punchWalls(g, linkedWalls)),
    ...dependencyOutputs,
  ]
  // bwrap cannot --bind a path that does not exist: the bind silently
  // becomes a no-op and writes to it appear to succeed but never land.
  // Pre-create what the task said it will write — after the grants are
  // resolved, which refuses one that leaves the project through a link
  // before anything is created along it (item 1003).
  // The repository's and vx's own walls are sealed: no write grant may
  // reach inside them either. A nested project is not: a grant into it is
  // as explicit as one into a sibling.
  const git = outsideGit(workspaceRoot)
  const sealed = [
    path.join(workspaceRoot, '.git'),
    // A worktree's `.git` file above the workspace: rewritten, it points
    // the host's git somewhere else.
    ...(git.top === toRealPath(workspaceRoot) ? [] : [path.join(git.top, '.git')]),
    ...git.dirs,
    path.join(workspaceRoot, '.vx', 'cache'),
    // A store inside the workspace: a `cacheDir` there, or every store's
    // home under `$XDG_CACHE_HOME=$PWD/.cache` (a CI's cacheable folder),
    // which `vxStores` leaves to these walls. Unsealed, a root task's
    // `read: ['.']` read every project's artifacts, and `writeRoot` wrote
    // the stores another run restores unsandboxed.
    ...vxStoreDirs(cacheDir).filter((d) =>
      toRealPath(d).startsWith(toRealPath(workspaceRoot) + path.sep),
    ),
  ].map(toRealPath)
  const walls = [...nested.map(toRealPath), ...sealed]
  // `allow.writeRoot`: a root project's `make` writes its objects beside
  // its sources, and every grant there binds the root, which holds `.git`.
  // The root is bound writable, the walls kept back (`rootWalls`). Only the
  // root's own project: another's would reach its siblings.
  const writeRoot = sandbox.allow?.writeRoot === true
  // Proven on Linux only: seatbelt has no mounts to lay the walls back
  // with, and on a Mac in CI a root config file stayed writable.
  if (writeRoot && process.platform !== 'linux')
    throw new UserError(
      'exec.sandbox.allow.writeRoot: Linux only; on macOS grant the paths the task writes instead',
    )
  if (writeRoot && home !== toRealPath(workspaceRoot))
    throw new UserError(
      `exec.sandbox.allow.writeRoot: only a task of the workspace root's own project may ` +
        `write there; ${node.projectDir} is another project, whose writes stay in its folder`,
    )
  const writes = (sandbox.allow?.write ?? []).flatMap(grantAlternatives)
  let declared = resolveSandboxConfig(sandbox, node.projectDir, walls, workspaceRoot)
  // Made, a link's target resolves as the folder it is, no longer as a file.
  if (await makeLinkTargets(node.projectDir, writes, walls))
    declared = resolveSandboxConfig(sandbox, node.projectDir, walls, workspaceRoot)
  const resolved = writeRoot
    ? { ...declared, allowWrite: [...declared.allowWrite, toRealPath(workspaceRoot)] }
    : declared
  refuseStoreWrites(resolved, workspaceRoot, cacheDir)
  // Made before the walls judge the binds: a directory grant naming nothing
  // yet (`dist/`, `dist/**`) was judged as a file, its bind its parent, and
  // a root project's was refused for `.git`.
  const placeholders = await prepareOutputsForBind(node.projectDir, writes)
  let config: ResolvedSandboxConfig
  try {
    config = wallOff(resolved, workspaceRoot, walls, sealed, writeRoot)
  } catch (err) {
    await sweepPlaceholders(placeholders)
    throw err
  }
  const depLinks = dependencyReadLinks(dependencyOutputs, workspaceRoot).filter(
    (l) => !config.linkedReads?.some((o) => o.at === l.at),
  )
  if (depLinks.length > 0)
    config = { ...config, linkedReads: [...(config.linkedReads ?? []), ...depLinks] }
  // A linked worktree's `.git` is a file naming its git dir outside the
  // workspace. Granted, it grants that repository, as `.git` does in the
  // main checkout; git there answered "not a git repository" (2026-12-10).
  // At the worktree's top, above a workspace below it, too.
  const ownGit = path.join(git.top, '.git')
  const gitRead =
    git.dirs.length > 0 &&
    config.allowRead.some((r) => r === ownGit || toRealPath(r) === toRealPath(ownGit)) &&
    lstatOrAbsent(ownGit)?.isFile() === true
  const gitReads = gitRead
    ? [...git.dirs, ...(atOrUnder(ownGit, toRealPath(workspaceRoot)) ? [] : [ownGit])]
    : []
  if (gitRead) config = { ...config, allowRead: [...config.allowRead, ...gitReads] }
  const request: NonNullable<ExecuteRequest['sandbox']> = {
    // Only what the task declared, plus node_modules and the outputs of
    // the tasks its key folds (`dependencyReads`). Write paths are
    // readable too: a task that writes `dist/x` expects to read it back
    // (`tsc --incremental` re-reads .tsbuildinfo).
    baseAllowRead: depDirs,
    // Enforcement anchors at the WORKSPACE ROOT: a task may not leave
    // its project, so every sibling and every root file is denied.
    // Reporting is a different question — see `reportWithin` below.
    // On macOS the walls are denied too: seatbelt does not mount, so the
    // punch cannot apply, and SRT emits a deny strictly inside a literal
    // read grant AFTER the grant, where it wins (`lateReadDenyFilters`,
    // 0.0.76). A grant naming a wall is not strictly outside it and wins.
    // Without it a root task's `read: ['.']` read its nested projects under
    // seatbelt (B-4).
    // The host's credential stores are denied too: the rest of home stays
    // readable (tools need `~/.cache`), but a dependency the task runs
    // could copy a key into an output the cache shares (L-41).
    baseDenyRead: [
      ...(process.platform === 'darwin'
        ? [
            workspaceRoot,
            // Granted, a git dir must not be denied again: seatbelt takes a
            // deny strictly inside a grant after it, and the worktree's own
            // git dir lies inside the common dir.
            ...walls.filter((w) => !gitRead || !git.dirs.includes(w)),
            ...linkedWalls,
          ]
        : [workspaceRoot, ...(gitRead ? [] : git.dirs)]),
      ...(await gitTrees(workspaceRoot, git.trees, [...config.allowWrite, ...gitReads])),
      ...(await credentialStores(workspaceRoot, config.allowWrite)),
      ...(await vxStores(workspaceRoot, config.allowWrite, cacheDir)),
    ],
    // …but only denials INSIDE the project are worth reporting. A task
    // bumping into the wall is the sandbox working, not a finding: the
    // walk `bun build --compile` makes from `/` down to its cwd lists
    // every directory on the way (traced 2026-09-05) and no config can
    // declare that away. What DOES matter is an undeclared touch of the
    // project's own files — that is the one that breaks the cache key,
    // because the key folds this project's inputs.
    reportWithin: node.projectDir,
    // …and of a dependency withheld above: the task reached for it
    // through its own `node_modules`, and that read is the stale hit the
    // withholding exists to stop, not the wall. So is one of a granted
    // package's nested project walled above.
    // So is a read beside a dependency's outputs, under the head its glob
    // walked: a file no key answers for (`dependencyReads`).
    reportLinked: [
      ...links.withheld.map((w) => w.dir),
      ...linkedWalls,
      ...dependencyReported.map(toRealPath),
    ],
    config,
    ...(keyed === undefined
      ? {}
      : {
          keyed: [...keyed],
          keyRoot: workspaceRoot,
          ...(nested.length > 0 ? { keyNested: [...nested] } : {}),
        }),
    ...(dependencyOutputs.length === 0 ? {} : { dependencyReads: [...dependencyOutputs] }),
    ...(dependencyReported.length === 0 ? {} : { dependencyReported: [...dependencyReported] }),
  }
  return { sandbox: request, placeholders, withheld: links.withheld, unkeyed, reached }
}

/**
 * What a sandboxed task may read of its dependencies' declared outputs
 * (`readableDeps`): the files their globs take now (`restorableOutput`, so
 * a `!` entry takes one back), a directory whole where every file under it
 * is one. Binding each glob's head whole granted every file beside the
 * outputs too (an untracked `gen/notes.txt` under `gen/**\/*.js`), which no
 * key answers for: an edit to it replayed the old result as a hit. Asked
 * when the task runs, after its dependencies ran or were restored.
 *
 * `reported` are the heads walked: a refused read under one is a file
 * beside the outputs, reported as a violation. A glob with no head
 * (`*.tsbuildinfo`) reports nothing, since its head is the dependency's
 * whole project, whose sources its key folds.
 */
export async function dependencyReads(
  deps: readonly ReadableDep[],
  workspaceRoot: string,
): Promise<DependencyReads> {
  const reads = new Set<string>()
  const reported = new Set<string>()
  const bytesBy = new Map<string, number>()
  let total = 0
  for (const dep of deps) {
    const outputs = dep.config.outputs
    if (outputs === undefined) continue
    const add = (p: string): void => {
      if (reads.has(p)) return
      reads.add(p)
      total += bindBytes(p)
      bytesBy.set(dep.id, (bytesBy.get(dep.id) ?? 0) + bindBytes(p))
    }
    const scopes = [
      [dep.projectDir, outputs.files, 'project'],
      [workspaceRoot, outputs.workspaceFiles ?? [], 'workspace'],
    ] as const
    for (const [base, globs, scope] of scopes) {
      const isOutput = restorableOutput(globs, scope)
      let real: string | undefined
      const links: OutputLinks = { isOutput, home: () => (real ??= toRealPath(base)) }
      for (const glob of globs) {
        if (glob.startsWith('!')) continue
        const head = grantPrefix(glob)
        if (head === '' || head === '.') {
          const hits = new Bun.Glob(scannable(glob)).scan({ cwd: base, onlyFiles: true, dot: true })
          for await (const f of hits) if (isOutput(f)) add(path.join(base, f))
          continue
        }
        const abs = path.join(base, head)
        const found = await outputBinds(abs, head, links, base)
        if (found === undefined) continue
        found.binds.forEach(add)
        if (found.dir) reported.add(abs)
      }
    }
  }
  if (total > DEPENDENCY_BIND_BYTES) {
    const most = [...bytesBy].sort((a, b) => b[1] - a[1]).map(([id]) => id)
    throw new UserError(
      `exec.sandbox: the outputs of ${most.slice(0, 3).join(', ')} lie among other files, so ` +
        `the sandbox would bind ${reads.size} of them one by one, more than its command line ` +
        `holds — declare the files beside them outputs too (a whole \`dir/**\`), or move them ` +
        `out of the output directory`,
    )
  }
  return { reads: [...reads], reported: [...reported] }
}

/**
 * How much of the sandbox's command line the dependency binds may take.
 * Each is `--ro-bind <path> <path>` on Linux, and the whole wrap is one
 * argument to `sh -c`, which holds at most 128 KiB: 1,000 output files
 * bound one by one under a 100-character path failed the spawn with E2BIG
 * (206 KiB). What is left is the wrap's own and the command's.
 */
const DEPENDENCY_BIND_BYTES = 64 * 1024

/** The bytes one read bind adds to the wrap: its path twice, quoted, and the flag. */
function bindBytes(p: string): number {
  return 2 * Buffer.byteLength(p) + 16
}

/** A dependency as `dependencyReads` reads it: a `TaskNode`, or what an order carries of one. */
export interface ReadableDep {
  readonly id: string
  readonly projectDir: string
  readonly config: {
    readonly outputs?: {
      readonly files: readonly string[]
      readonly workspaceFiles?: readonly string[]
    }
  }
}

/** `dependencyReads`: the paths to bind, and the heads whose refused reads are reported. */
export interface DependencyReads {
  readonly reads: readonly string[]
  readonly reported: readonly string[]
}

/**
 * The binds that grant exactly the outputs at `abs` (`rel` from the
 * dependency's base): itself when it is a file `isOutput` takes or a
 * directory every file under it is, else its children's binds. `whole`
 * says it was bound itself; `undefined` is a missing path. A link is a
 * leaf: bound alone it would grant its target, which may be no output, so
 * it is granted only inside a directory bound whole, or when each hop of
 * it, spelled as the outputs are, is an output and it ends at a file in
 * the project: cJSON's `libcjson.so.1` -> `libcjson.so.1.7.19`, under
 * `build/**` beside a `!build/Testing/**`, was hidden and its tests'
 * loader met ENOENT. The glob's head is the
 * exception: `out -> real` under `out/**` makes every file in `real` an
 * output, so a head linked to a directory inside `base` is walked as one.
 */
async function outputBinds(
  abs: string,
  rel: string,
  links: OutputLinks,
  base: string,
): Promise<{ binds: string[]; whole: boolean; dir: boolean } | undefined> {
  const { isOutput } = links
  const st = await lstat(abs).catch(() => undefined)
  if (st === undefined) return undefined
  if (st.isDirectory() || (st.isSymbolicLink() && (await linkedDirIn(abs, base))))
    return {
      ...outputDirBinds(
        abs,
        rel,
        st.isSymbolicLink() ? { ...links, head: { real: toRealPath(abs), rel } } : links,
      ),
      dir: true,
    }
  const whole = isOutput(rel)
  return {
    binds: !whole
      ? []
      : !st.isSymbolicLink()
        ? [abs]
        : linksToOutput(abs, rel, links)
          ? [linkAt(abs)]
          : [],
    whole,
    dir: false,
  }
}

/** Whether the link at `abs` leads to a directory strictly inside `base`. */
async function linkedDirIn(abs: string, base: string): Promise<boolean> {
  // quiet: a dangling link or a loop leads nowhere to read
  const real = await realpath(abs).catch(() => undefined)
  if (real === undefined) return false
  const home = toRealPath(base)
  if (real === home || !atOrUnder(real, home)) return false
  return (await stat(real).catch(() => undefined))?.isDirectory() === true
}

/** What tells a dependency's output link from one that would grant more. */
interface OutputLinks {
  isOutput: (rel: string) => boolean
  /** The project's real path, resolved once. */
  home: () => string
  /** A glob's head linked to a folder of the project: its real path, and its spelling. */
  head?: { real: string; rel: string }
}

/**
 * Whether the link at `abs` (`rel` as the outputs spell it) leads, hop by
 * hop through outputs, to a file in the project. Each hop is spelled from
 * the link's own folder, so a link under a linked head (`out -> real`)
 * matches `out/**`; the real path must still be a file in the project.
 */
function linksToOutput(abs: string, rel: string, links: OutputLinks): boolean {
  let at = abs
  let r = rel
  for (let hop = 0; hop < 8; hop++) {
    let to: string
    try {
      to = readlinkSync(at)
    } catch {
      return false
    }
    if (path.isAbsolute(to)) return false
    r = path.posix.normalize(path.posix.join(path.posix.dirname(r), to.split(path.sep).join('/')))
    if (r === '..' || r.startsWith('../') || !links.isOutput(r)) return false
    at = path.join(path.dirname(at), to)
    let link: boolean
    try {
      link = lstatSync(at).isSymbolicLink()
    } catch {
      return false
    }
    if (link) continue
    // The file it ends at must be an output too: a hop through a folder
    // link (`lib/sub -> ../src` under `lib/**`) spells an output and
    // reaches a source.
    const real = toRealPath(abs)
    const home = links.home()
    if (real === home || !atOrUnder(real, home)) return false
    const { head } = links
    const spelled =
      head !== undefined && atOrUnder(real, head.real)
        ? path.posix.join(head.rel, path.relative(head.real, real).split(path.sep).join('/'))
        : path.relative(home, real).split(path.sep).join('/')
    return links.isOutput(spelled) && isFile(real)
  }
  return false
}

/**
 * A link spelled through its real folder: the sandbox binds a link where it
 * is spelled, and through a linked head (`out -> real`) that made `out` a
 * folder, so laying the head's link then failed the task unrun.
 */
function linkAt(abs: string): string {
  return path.join(toRealPath(path.dirname(abs)), path.basename(abs))
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile()
  } catch {
    return false
  }
}

/** `outputBinds` for a directory. */
function outputDirBinds(
  abs: string,
  rel: string,
  links: OutputLinks,
): { binds: string[]; whole: boolean } {
  const { isOutput } = links
  const binds: string[] = []
  let whole = true
  for (const e of readdirSync(abs, { withFileTypes: true })) {
    const childRel = `${rel}/${e.name}`
    const childAbs = `${abs}/${e.name}`
    if (e.isDirectory()) {
      const child = outputDirBinds(childAbs, childRel, links)
      binds.push(...child.binds)
      whole &&= child.whole
    } else if (isOutput(childRel)) {
      if (!e.isSymbolicLink()) binds.push(childAbs)
      else if (linksToOutput(childAbs, childRel, links)) binds.push(linkAt(childAbs))
    } else whole = false
  }
  return { binds: whole ? [abs] : binds, whole }
}

/**
 * The sandbox half of the request, plus the empty files vx created so a
 * literal write grant had something to bind (`placeholders`). They are
 * vx's, not the task's, until the task writes them: `sweepPlaceholders`
 * takes back the ones it never touched. `withheld` names the linked
 * dependencies a cached task was denied, for the hint a denial under one
 * earns (`withheldLinkLine`).
 */
export interface SandboxRequest {
  sandbox: NonNullable<ExecuteRequest['sandbox']>
  placeholders: Placeholder[]
  withheld: WithheldLink[]
  /** Ignored paths no task declares in a keyed project a link or read grant reaches (canonical), by its dir as vx holds it. */
  unkeyed: Array<{ dir: string; path: string }>
  /** The keyed projects a link or read grant reaches, by their dirs as vx holds them, with their nested projects' (canonical) (Linux, as `unkeyed`). */
  reached: Array<{ dir: string; nested: string[] }>
}

/** An empty file vx created for a bind, and its mtime at creation. */
export interface Placeholder {
  path: string
  mtimeMs: number
}

/** A workspace link whose target the task's key does not answer for. */
export interface WithheldLink {
  /** The canonical target, inside the workspace root. */
  dir: string
  /** The name it is installed under (`@x/ui`). */
  name: string
  /** The target and the link, workspace-relative POSIX, for the hint. */
  target: string
  link: string
}

/**
 * The project's and the workspace root's `node_modules`, and where the
 * workspace links in them actually point, split into what the task is
 * granted and what it is not. A `node_modules` that is itself a link is
 * judged by its target, as a link inside one is.
 *
 * One level deep, plus one level inside a `@scope/` directory — the shape
 * a package manager writes — and then the same in the `node_modules` of
 * each granted target, so a dependency's own workspace dependencies are
 * reached as the runtime reaches them. A target inside the granted
 * `node_modules` or inside the package holding the link is dropped; what
 * is left is a sibling project's real path.
 *
 * A link to the task's OWN project, or to a directory holding it, is
 * dropped too: npm and Yarn classic link every workspace package at the
 * root, the task's own included, and granting that target handed the
 * project back whole whatever its `allow.read` said — an undeclared read
 * of its own file ran unreported, and an edit to it was a stale hit.
 *
 * With `keyed` given (a task with inputs, cached or not), a target inside the workspace root
 * is granted only when it IS a keyed project's directory; every other one
 * is withheld, since an edit there would not move the key. A target
 * outside the root lies outside the deny anchor, so granting it is a no-op
 * either way. Every side of every comparison is canonical: a target always
 * is, and a directory under a root reached through a link (macOS's `/var`)
 * is not. `keyedGranted` names each granted keyed project as `keyed` does.
 */
async function linkedDeps(
  projectDir: string,
  workspaceRoot: string,
  keyed: ReadonlySet<string> | undefined,
): Promise<{ granted: string[]; withheld: WithheldLink[]; keyedGranted: string[] }> {
  const [self, root] = await Promise.all([realpath(projectDir), realpath(workspaceRoot)])
  const git = path.join(root, '.git')
  // A target holding the project hands it back whole; one holding or
  // inside `.git` hands over the repository, which no key folds.
  const walled = (target: string): boolean =>
    atOrUnder(self, target) || atOrUnder(git, target) || atOrUnder(target, git)
  // Canonical keyed dir -> the dir as vx holds it.
  const keyedDirs =
    keyed === undefined
      ? undefined
      : new Map(await Promise.all([...keyed].map(async (d) => [await realpath(d), d] as const)))
  const grants = (target: string): boolean =>
    keyedDirs === undefined || !atOrUnder(target, root) || keyedDirs.has(target)
  // The two implicit `node_modules`, each granted as itself only where it
  // really is. One that is itself a link (`ln -s .. node_modules`) bound
  // its target whole: the workspace root, a sibling or `.git`, and an edit
  // there was a stale hit. Its target is judged as a workspace link's is.
  const granted: string[] = []
  const realDirs: string[] = []
  const outward: Array<[target: string, link: string]> = []
  for (const [dir, own] of [
    [path.join(projectDir, 'node_modules'), path.join(self, 'node_modules')],
    [path.join(workspaceRoot, 'node_modules'), path.join(root, 'node_modules')],
  ] as const) {
    const target = await realpath(dir).catch(() => own)
    if (target === own) {
      granted.push(dir)
      realDirs.push(own)
    } else outward.push([target, dir])
  }
  const scan = async (dir: string, scope: string): Promise<Array<[string, string, string]>> => {
    const found: Array<[target: string, link: string, name: string]> = []
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const e of entries) {
      const full = path.join(dir, e.name)
      if (e.isSymbolicLink()) {
        const target = await realpath(full).catch(() => undefined)
        if (
          target !== undefined &&
          !realDirs.some((d) => atOrUnder(target, d)) &&
          !walled(target)
        ) {
          found.push([target, full, scope + e.name])
        }
      } else if (scope === '' && e.isDirectory() && e.name.startsWith('@')) {
        found.push(...(await scan(full, `${e.name}/`)))
      }
    }
    return found
  }
  // Merged in order, the project's `node_modules` first, so the link a hint
  // names is the project's own when both have one. A granted package is
  // scanned in turn: pnpm and Bun link a dependency's own workspace
  // dependencies only under ITS `node_modules`, so `app -> ui -> core` left
  // core hidden and the import of ui failed with ENOENT, unreported.
  const targets = new Map<string, { link: string; name: string }>()
  let frontier: Array<[nodeModules: string, owner: string | undefined]> = granted.map((d) => [
    d,
    undefined,
  ])
  for (const [target, link] of outward) {
    if (realDirs.some((d) => atOrUnder(target, d))) granted.push(link)
    else if (!atOrUnder(target, root)) {
      // Out of the workspace, so no key could answer for it either way:
      // bound at the link's own path, where PATH and imports look for it.
      // Granted at its target alone, `node_modules/.bin` led nowhere.
      granted.push(link)
      realDirs.push(target)
      frontier.push([target, undefined])
    } else if (!walled(target) && !targets.has(target)) {
      targets.set(target, { link, name: relPosix(root, target) })
      if (grants(target)) {
        realDirs.push(target)
        frontier.push([target, undefined])
      }
    }
  }
  while (frontier.length > 0) {
    const next: typeof frontier = []
    const scans = await Promise.all(frontier.map(([d]) => scan(d, '')))
    for (const [i, found] of scans.entries()) {
      const owner = frontier[i]![1]
      for (const [target, link, name] of found) {
        if (targets.has(target) || (owner !== undefined && atOrUnder(target, owner))) continue
        targets.set(target, { link, name })
        if (grants(target)) {
          next.push([path.join(target, 'node_modules'), target])
        }
      }
    }
    frontier = next
  }
  const withheld: WithheldLink[] = []
  const keyedGranted: string[] = []
  for (const [target, { link, name }] of targets) {
    if (grants(target)) {
      granted.push(target)
      const dir = keyedDirs?.get(target)
      if (dir !== undefined) keyedGranted.push(dir)
    } else
      withheld.push({
        dir: target,
        name,
        target: relPosix(root, target),
        link: relPosix(workspaceRoot, link),
      })
  }
  return { granted, withheld, keyedGranted }
}

/**
 * The line a task denied a withheld dependency gets beside the denial:
 * what it reached, where it is linked, and the ways to make the key
 * answer for it. `project` is the id of the project at the target, which
 * a `dependsOn` edge names (the install name is not one); with none, only
 * a grant reaches it: access is never an input (M 2026-12-13). The
 * link is named as where the package is linked, not the route the read
 * took: a violation holds the resolved path, and the opened spelling is
 * relative to a cwd vx does not see. `cut` is the dependency to count: the
 * task's `inputs.tasks` left it out, and a task there is behind it (a
 * group over `^build`). `keying` names the project's tasks that declare
 * inputs, the ones an edge can reach: the edge named is one of them, the
 * reader's own name first (a `compile` reading a sibling with no `build`
 * was told to add `^build`). `dependsOn` is the reader's own. Added only when a
 * violation already sits under the target, so it never reddens a pass.
 */
export function withheldLinkLine(
  taskId: string,
  w: WithheldLink,
  project: string | undefined,
  keying: readonly string[] = [],
  cut?: string,
  dependsOn: readonly string[] = [],
): string {
  const read = `vx: ${taskId} read \`${w.target}\` (linked at \`${w.link}\`), and `
  const yourself = 'grant it yourself (`allow.read`).'
  if (project === undefined)
    return `${read}it is no project, so no \`dependsOn\` edge reaches it. To read it, ${yourself}`
  // The edge is there and `inputs.tasks` cut it: asked for an edge, a
  // follower added the `^build` it already had.
  if (cut !== undefined)
    return (
      `${read}its key includes no task of ${project}: it depends on ${cut}, which its ` +
      `\`inputs.tasks\` leaves out, so an edit there would not re-run it. Count ${cut} in ` +
      `\`inputs.tasks\`, or ${yourself}`
    )
  const own = taskId.slice(taskId.lastIndexOf('#') + 1)
  const pick = keying.includes(own) ? own : keying.includes('build') ? 'build' : keying[0]
  if (pick === undefined)
    return (
      `${read}no task of ${project} declares inputs, so no \`dependsOn\` edge keys its ` +
      `files. To read it, ${yourself}`
    )
  // `^own` already declared and the read still unkeyed: the project is no
  // package dependency of the reader (a path alias, a hoisted link), so
  // only the named edge reaches it; offered again, a follower looped.
  const edge =
    pick === own && !dependsOn.includes(`^${own}`)
      ? `\`^${own}\`, or \`${project}#${own}\``
      : `such as \`${project}#${pick}\``
  return (
    `${read}its key includes no task of ${project}, so an edit there would not re-run ` +
    `it. Add a \`dependsOn\` edge that reaches one (${edge}), or ${yourself}`
  )
}

/**
 * The withheld dependencies a reported read denial lies under: each earns
 * its hint. A write there is no read the key misses: `tsc -b` building a
 * referenced package it was granted and keyed to read was told to grant
 * and key it, beside the write's own note.
 */
export function reachedWithheld(
  withheld: readonly WithheldLink[],
  violations: readonly SandboxViolation[],
): WithheldLink[] {
  const read = (v: SandboxViolation): boolean =>
    v.ignorable === undefined || v.ignorable.includes('read')
  return withheld.filter((w) =>
    violations.some((v) => v.path !== undefined && read(v) && atOrUnder(v.path, w.dir)),
  )
}

/**
 * Ensure each declared write path exists on the host as either an empty
 * file (a literal path) or a directory (a glob's static prefix, or a
 * literal ending in `/`) so bwrap's --bind can find a real fs entry to
 * mount. Without this, writes inside the sandbox to a non-existent
 * allowWrite path silently disappear (bwrap creates a tmpfs that
 * evaporates on exit).
 *
 * A literal that names nothing yet is a FILE — `dist/vx` for `bun build
 * --outfile dist/vx` — and the task that meant a directory (`write:
 * ['dist']`, then `mkdir -p dist`) met "File exists" from its own tool,
 * with the empty file left behind for every later run to meet again
 * (its `dist/**` clean matches nothing under a file; 2026-09-16). So a
 * directory is spelled `dist/`, and the files created here are returned
 * so the caller can take back the ones the task never wrote.
 *
 * `cleanOutputs` ran just before this in the cache-enabled path, so
 * we know any stale content was wiped; what's left is to materialize
 * the empty skeleton.
 */
async function prepareOutputsForBind(
  projectDir: string,
  outputs: readonly string[],
): Promise<Placeholder[]> {
  const placeholders: Placeholder[] = []
  for (const g of outputs) {
    const hasWildcard = !isMountableLiteral(g)
    // A grant OUTSIDE the project is the user's own path — never joined
    // onto the project dir, which would create a literal `~` there. Its
    // directory is still created when the grant names one — a glob's
    // static prefix, or a literal spelled `dir/` — because bwrap cannot
    // bind a directory that does not exist: `~/.bun/install/cache/**` on a
    // runner that has never populated it silently granted nothing, and the
    // task failed with the tool's own confusing message (`bun build
    // --compile` reported a network error for an unwritable cache;
    // 2026-09-05). The `dir/` spelling was skipped until 2026-09-29.
    if (path.isAbsolute(g) || g.startsWith('~')) {
      if (!hasWildcard && !namesDirectory(g)) continue
      const abs = expandHome(hasWildcard ? grantPrefix(g) : g)
      await mkdir(abs, { recursive: true }).catch(() => undefined)
      continue
    }
    const dir = hasWildcard || namesDirectory(g)
    const abs = path.join(projectDir, hasWildcard ? grantPrefix(g) : g)
    try {
      if (dir) {
        await mkdir(abs, { recursive: true })
        continue
      }
      // Whatever is already there is what the task meant — a grant on the
      // project dir itself is a directory, and touching it as a file is
      // an EISDIR, not a missing bind. `lstat`, and an exclusive create: a
      // dangling link at the grant made vx, unsandboxed, create the empty
      // file at the link's target in another project (item 1003).
      if (await lstat(abs).catch(() => undefined)) continue
      await mkdir(path.dirname(abs), { recursive: true })
      await writeFile(abs, '', { flag: 'wx' })
      const made = { path: abs, mtimeMs: (await lstat(abs)).mtimeMs }
      placeholders.push(made)
      notePlaceholder(abs, made.mtimeMs)
    } catch (err) {
      await sweepPlaceholders(placeholders)
      const code = (err as NodeJS.ErrnoException).code
      if (code !== 'EEXIST' && code !== 'ENOTDIR') throw err
      // A file stands where the grant needs a directory: `out.txt/` over a
      // file, or `a.txt/x/*.js`. It reached the user as an internal error.
      const blocker = await fileOnPath(projectDir, dir ? abs : path.dirname(abs))
      throw new UserError(
        `exec.sandbox.allow.write: "${g}" needs a directory at ${blocker}, and a file is ` +
          `there — remove the file, or grant a path beside it`,
      )
    }
  }
  return placeholders
}

/**
 * A committed `dist -> build`, `build` git-ignored, dangles in a fresh
 * clone: a `dist/` grant met EEXIST making it ("a file is there"), so every
 * CI run failed. The target of a folder grant's dangling link, or of one
 * above it, is made when it stays in the project and out of its walls (a
 * grant leaving the project keeps the old refusal). Whether any was.
 */
async function makeLinkTargets(
  projectDir: string,
  writes: readonly string[],
  walls: readonly string[],
): Promise<boolean> {
  const home = toRealPath(projectDir)
  let made = false
  for (const g of writes) {
    if (path.isAbsolute(g) || g.startsWith('~')) continue
    if (isMountableLiteral(g) && !namesDirectory(g)) continue
    const at = path.resolve(projectDir, isMountableLiteral(g) ? g : grantPrefix(g))
    if ((await stat(at).catch(() => undefined)) !== undefined) continue
    // The link may sit above the grant (`dist/types/` over `dist -> build`).
    if (!(await linkOnPath(projectDir, at))) continue
    const target = throughLinks(at)
    if (target === home || !atOrUnder(target, home) || walls.some((w) => atOrUnder(target, w)))
      continue
    // A file or a loop in the way: `prepareOutputsForBind` names it.
    if (
      (await mkdir(target, { recursive: true }).then(
        () => true,
        () => false,
      )) === true
    )
      made = true
  }
  return made
}

/** Whether a link stands on the path from `from` down to `to`. */
async function linkOnPath(from: string, to: string): Promise<boolean> {
  let at = from
  for (const part of path.relative(from, to).split(path.sep)) {
    at = path.join(at, part)
    const st = await lstat(at).catch(() => undefined)
    if (st === undefined) return false
    if (st.isSymbolicLink()) return true
  }
  return false
}

/** The first path from `from` down to `to` that exists and is not a directory. */
async function fileOnPath(from: string, to: string): Promise<string> {
  let at = from
  for (const part of path.relative(from, to).split(path.sep)) {
    at = path.join(at, part)
    const st = await lstat(at).catch(() => undefined)
    if (st !== undefined && !st.isDirectory()) return at
  }
  return to
}

/**
 * The walls a project's grants stop at: its nested projects, the
 * repository and vx's directory (item 1010). A read grant around one is
 * punched (`punchWalls`); a write grant whose bind would hold one — a file
 * grant binds its directory on Linux, so `write: ['out.txt']` in a root
 * project bound the whole workspace writable, `.git` included — is
 * refused, as there is no writable bind that leaves a wall out. One
 * inside a sealed wall (`.git/hooks/`, vx's store) is refused too: a
 * hook planted there runs unsandboxed at the next commit. A glob's
 * hits already stop at the walls (`resolveSandboxConfig` takes them).
 */
function wallOff(
  config: ResolvedSandboxConfig,
  workspaceRoot: string,
  walls: readonly string[],
  sealed: readonly string[],
  writeRoot = false,
): ResolvedSandboxConfig {
  const home = toRealPath(workspaceRoot)
  // A bind outside the workspace is the user's own path (`/tmp/x`,
  // `~/.cache/y`), spelled there on purpose; only one inside is judged,
  // and one reaching the repository's git dir outside it (`outsideGit`).
  const wallOf = (bind: string): string | undefined =>
    atOrUnder(bind, home)
      ? (walls.find((w) => atOrUnder(w, bind)) ?? sealed.find((w) => atOrUnder(bind, w)))
      : sealed.find((w) => !atOrUnder(w, home) && (atOrUnder(w, bind) || atOrUnder(bind, w)))
  for (const bind of bindableWrites(config.allowWrite)) {
    if (writeRoot && bind === home) continue
    const wall = wallOf(bind)
    if (wall === undefined) continue
    throw new UserError(
      `exec.sandbox.allow.write: the grant binding ${bind} would make ${wall} writable — another ` +
        `project's directory, .git or vx's own. A file grant binds its directory; ` +
        `grant a directory of the task's own instead, such as "dist/".`,
    )
  }
  const reads: string[] = []
  const allowRead = config.allowRead.flatMap((r) => {
    const cut = punchWalls(r, walls)
    if (cut.length !== 1 || cut[0] !== r) reads.push(r)
    return cut
  })
  // A write glob's directory is bound only where that holds no wall: `*.log`
  // in a root project would bind `.git` writable. Its matches then bind as
  // they did, each at the start.
  const writeGlobs = config.writeGlobs?.filter((g) => wallOf(globDir(g)) === undefined)
  if (writeRoot) {
    const under = [...new Set([...walls, path.join(home, '.vx')])]
      .filter((w) => w !== home && atOrUnder(w, home))
      .sort((a, b) => a.length - b.length)
    const kept = under.filter((w) => lstatOrAbsent(w) !== undefined)
    const absent = under.filter((w) => !kept.includes(w))
    // Linux: the root's bind shows what a read grant under it would, and
    // a read bind there is read-only, laid over the write.
    const shown =
      process.platform === 'linux'
        ? allowRead.filter((r) => !atOrUnder(r, home) || kept.some((w) => atOrUnder(r, w)))
        : allowRead
    return {
      ...config,
      allowRead: shown,
      rootWrite: { root: home, walls: kept, absent },
      ...(writeGlobs === undefined ? {} : { writeGlobs }),
      ...(reads.length === 0 ? {} : { walled: { reads, walls } }),
    }
  }
  return {
    ...config,
    allowRead,
    ...(writeGlobs === undefined ? {} : { writeGlobs }),
    ...(reads.length === 0 ? {} : { walled: { reads, walls } }),
  }
}

/**
 * Remove the placeholder files the task never wrote — still empty, mtime
 * untouched — and return their paths. What the task wrote is its output
 * and stays; what it did not is vx's own litter, and litter under a
 * declared output would be archived as the task's (an empty `dist/vx`
 * saved as a build) or, as a file where the task wanted a directory,
 * would fail every later run the same way.
 */
export async function sweepPlaceholders(placeholders: readonly Placeholder[]): Promise<string[]> {
  const untouched: string[] = []
  for (const p of placeholders) {
    // `lstat`: a link the task put in the placeholder's place is its
    // output, never vx's litter to remove (item 1003).
    const st = await lstat(p.path).catch(() => undefined)
    if (st === undefined || !st.isFile() || st.size !== 0 || st.mtimeMs !== p.mtimeMs) {
      forgetPlaceholder(p.path)
      continue
    }
    await rm(p.path, { force: true })
    untouched.push(p.path)
  }
  return untouched
}

/**
 * One sweep, however many askers, each getting the SAME list.
 *
 * A failed persistent task has two askers — the child's exit handler and
 * the readiness failure that reports the hint — and a second
 * `sweepPlaceholders` cannot serve the later one: the first one's `rm`
 * already happened, so it finds nothing and names nothing. Collecting
 * both lists and unioning them does not close it either, because a sweep
 * still between its `rm` and its return has published nothing yet, and
 * the union is then empty on both sides. Sharing the one promise is what
 * makes the answer independent of who asked first.
 */
export function placeholderSweeper(placeholders: readonly Placeholder[]): () => Promise<string[]> {
  let once: Promise<string[]> | undefined
  return () => (once ??= sweepPlaceholders(placeholders))
}

/**
 * The line a failed task gets for a placeholder it never wrote. Not a
 * diagnosis — the task may have died before its first write — but the
 * one clue to the trap: a grant that meant a directory is bound as a
 * file, and the task's own `mkdir` says only "File exists" (or "Not a
 * directory" for a path inside it, B-96). Added when
 * the task already failed and the sandbox reported nothing else, so it
 * never reddens a pass and never buries a real denial.
 */
export function untouchedPlaceholderLine(projectDir: string, placeholder: string): string {
  const rel = relPosix(projectDir, placeholder)
  return (
    `vx: the sandbox write grant \`${rel}\` named nothing on disk, so vx bound it as an empty ` +
    `file, which the task never wrote (removed again). If the task creates a directory there ` +
    `("File exists" or "Not a directory" from its own mkdir), spell the grant \`${rel}/\` — a literal without the ` +
    `slash is a file.`
  )
}

/**
 * Where tools keep credentials under the user's home. A sandboxed task
 * reads none of them unless its `allow.read` names one (a publish task's
 * `~/.npmrc`), and `sandboxFix` never suggests one as a grant.
 */
export const CREDENTIAL_STORES = [
  '.ssh',
  '.gnupg',
  '.aws',
  '.azure',
  '.kube',
  '.config/gcloud',
  '.config/gh',
  '.docker/config.json',
  '.netrc',
  // git's credential store, at its home and at its XDG default.
  '.git-credentials',
  '.config/git/credentials',
  '.npmrc',
  // Yarn's: Berry's, and classic's `_authToken`.
  '.yarnrc.yml',
  '.yarnrc',
  // pnpm's global rc, which `pnpm config set` writes a token to.
  '.config/pnpm/rc',
  'Library/Preferences/pnpm/rc',
  '.pypirc',
  '.config/composer/auth.json',
  '.composer/auth.json',
  '.config/glab-cli',
  '.config/github-copilot',
  '.s3cfg',
  '.oci',
  '.cache/huggingface/token',
  '.huggingface/token',
  '.kaggle/kaggle.json',
  // Registry and service tokens of the same kind: Bun's global bunfig
  // (`[install.scopes]` tokens) at either of its homes, Cargo's, RubyGems'.
  '.bunfig.toml',
  '.config/.bunfig.toml',
  '.cargo/credentials',
  '.cargo/credentials.toml',
  '.gem/credentials',
  '.config/hub',
  '.config/containers/auth.json',
  '.terraform.d/credentials.tfrc.json',
  '.vault-token',
  '.pgpass',
  // Deploy and service CLIs a JS build runs beside, each at its home on
  // Linux and macOS, and the agent CLIs that may run vx itself.
  '.config/configstore/firebase-tools.json',
  '.local/share/com.vercel.cli/auth.json',
  'Library/Application Support/com.vercel.cli/auth.json',
  '.netlify/config.json',
  '.config/netlify/config.json',
  'Library/Preferences/netlify/config.json',
  '.wrangler/config',
  '.config/.wrangler/config',
  'Library/Preferences/.wrangler/config',
  '.fly/config.yml',
  '.supabase/access-token',
  '.config/doctl',
  'Library/Application Support/doctl',
  '.config/stripe/config.toml',
  '.config/op',
  '.expo/state.json',
  '.claude/.credentials.json',
  '.codex/auth.json',
  // Browser profiles: their cookies are signed-in sessions, Firefox's in
  // plain SQLite and Chrome's on Linux under a fixed key when no keyring holds one.
  '.mozilla/firefox',
  'Library/Application Support/Firefox',
  '.config/google-chrome',
  '.config/chromium',
  '.config/BraveSoftware',
  '.config/microsoft-edge',
  'Library/Application Support/Google/Chrome',
  'Library/Application Support/Chromium',
  'Library/Application Support/BraveSoftware',
  'Library/Application Support/Microsoft Edge',
  'Library/Cookies',
  // SOPS' age keys, which decrypt a workspace's committed secrets.
  '.config/sops/age',
  'Library/Application Support/sops/age',
  '.config/rclone',
  '.my.cnf',
  '.password-store',
  '.sentryclirc',
]

/**
 * Each store's path: under `home`, and again where `$XDG_CONFIG_HOME`,
 * `$XDG_DATA_HOME` or `$XDG_CACHE_HOME` moves a `.config`, `.local/share`
 * or `.cache` one. A task sees all three, so a CLI reads its login there.
 * A relative value is no XDG path.
 */
export function credentialStorePaths(home: string): string[] {
  const moved = [
    ['.config/', process.env['XDG_CONFIG_HOME']],
    ['.local/share/', process.env['XDG_DATA_HOME']],
    ['.cache/', process.env['XDG_CACHE_HOME']],
  ] as const
  const out = new Set(CREDENTIAL_STORES.map((rel) => path.join(home, rel)))
  for (const rel of CREDENTIAL_STORES)
    for (const [prefix, dir] of moved)
      if (dir !== undefined && path.isAbsolute(dir) && rel.startsWith(prefix))
        out.add(path.join(dir, rel.slice(prefix.length)))
  return [...out]
}

/**
 * The credential stores to deny, less any that holds the workspace, and
 * punched around the task's write grants: a grant names a store as a read
 * does. Denied whole, the store's mask landed on the grant's bind (a file
 * grant binds its directory on Linux), so `write: ['~/.npmrc']` wrote to
 * /dev/null with exit 0, and `~/.aws/config` left `~/.aws/credentials`
 * readable. A grant above a store does not name it, so it stays denied.
 */
async function credentialStores(
  workspaceRoot: string,
  writes: readonly string[],
): Promise<string[]> {
  // Asked per task, never memoized: an unsandboxed task earlier in the run
  // (`npm config set` writing a token) makes a store the first sandboxed
  // task did not see, and a refusal is never decided from a memo.
  const stores = credentialStorePaths(homedir()).filter(
    (p) => existsSync(p) && workspaceRoot !== p && !workspaceRoot.startsWith(p + path.sep),
  )
  return (await Promise.all(stores.map((p) => denyAround(toRealPath(p), writes)))).flat()
}

/** The stores' home (`resolveStoreRoot` reads the same) and a named cache dir. */
function vxStoreDirs(cacheDir: string | undefined): string[] {
  const stores = storesHome()
  return [...(stores === undefined ? [] : [stores]), ...(cacheDir === undefined ? [] : [cacheDir])]
}

/**
 * vx's own stores outside the workspace: `~/.cache/vx/stores`, holding every
 * repository's shared store (`resolveStoreRoot`), and a cache directory
 * configured outside it. The rest of home stays readable, so without this
 * a task with no grant read every project's cached outputs, around the
 * cross-project wall and its own key. One inside the workspace is denied
 * with it already.
 */
async function vxStores(
  workspaceRoot: string,
  writes: readonly string[],
  cacheDir: string | undefined,
): Promise<string[]> {
  const root = toRealPath(workspaceRoot)
  // Made if missing, so it is denied: a task granted `~/.cache/` could
  // otherwise make another repository's store, restored unsandboxed by
  // that repository's first run.
  const home = storesHome()
  if (home !== undefined && !atOrUnder(home, root))
    await mkdir(home, { recursive: true, mode: 0o700 }).catch(() => {})
  const stores = [...vxStoreDirs(cacheDir)]
    .filter((p) => existsSync(p))
    .map(toRealPath)
    .filter((p) => !atOrUnder(root, p) && !atOrUnder(p, root))
  return (await Promise.all(stores.map((p) => denyAround(p, writes)))).flat()
}

/**
 * vx's helper folders (`helperDirs`) a write grant lies above (`~/.cache/`,
 * `~/`), to lay back read-only: vx runs those programs outside the
 * sandbox, and a task under such a grant replaced one and ran as the user.
 * A task still reads and runs them (the seccomp helper, the observer).
 */
export function helpersUnderWrites(writes: readonly string[]): string[] {
  // Only Linux copies helpers out (`embeddedBinaryPath`).
  if (process.platform !== 'linux') return []
  // Asked per task, never memoized, as `credentialStores`: an unsandboxed
  // task earlier in the run may have removed the folder.
  const real = writes.map(toRealPath)
  const under = (d: string) => real.some((w) => w !== d && atOrUnder(d, w))
  const out: string[] = []
  for (const dir of helperDirs()) {
    const d = toRealPath(dir)
    if (!under(d)) continue
    // Made if missing, so it is laid back too: else the task could make
    // it, plant a helper, and a later vx would take that one as its own.
    try {
      mkdirSync(d, { recursive: true, mode: 0o700 })
      ignoreDir(d)
      out.push(d)
    } catch {
      // Not makeable (a file in the way): lay back the nearest thing there,
      // so the task cannot clear the way and make it either.
      let at = d
      while (lstatOrAbsent(at) === undefined && path.dirname(at) !== at) at = path.dirname(at)
      if (under(at)) out.push(at)
    }
  }
  return out
}

/**
 * Refuse a write grant at or inside vx's own stores outside the workspace
 * (`~/.cache/vx/stores`, which holds every repository's local cache, and a
 * cache directory configured outside it), as `.vx/cache` inside it is
 * refused: a task granted the stores planted artifacts and index rows another run
 * restores unsandboxed. A grant above one (`~/`) stays: the store is denied
 * around it (`vxStores`). So for vx's helper folders, which vx runs from
 * outside the sandbox: a grant above one stays, the folder laid back
 * read-only (`helpersUnderWrites`). Judged before anything is made for a grant.
 */
function refuseStoreWrites(
  config: ResolvedSandboxConfig,
  workspaceRoot: string,
  cacheDir: string | undefined,
): void {
  const root = toRealPath(workspaceRoot)
  const stores = vxStoreDirs(cacheDir)
    .map(toRealPath)
    .filter((p) => !atOrUnder(p, root))
  // Inside the workspace too (`$XDG_CACHE_HOME=$PWD/.cache`): no wall
  // holds them there, and a grant naming the folder itself is not laid
  // back (`helpersUnderWrites` takes only grants above it).
  const helpers = helperDirs().map(toRealPath)
  // The grant as named, and the bind it makes: a file grant binds its
  // directory, and a missing one its parent.
  for (const bind of [...config.allowWrite, ...bindableWrites(config.allowWrite)]) {
    const store = stores.find((s) => atOrUnder(bind, s))
    if (store !== undefined)
      throw new UserError(
        `exec.sandbox.allow.write: the grant of ${bind} would make ${store}, vx's own ` +
          `cache store, writable — a task could plant outputs another run restores. Grant a ` +
          `directory of the task's own instead, such as "dist/".`,
      )
    const helper = helpers.find((h) => atOrUnder(bind, h))
    if (helper !== undefined)
      throw new UserError(
        `exec.sandbox.allow.write: the grant of ${bind} would make ${helper}, vx's own ` +
          `helper programs, writable — a task could replace one vx runs outside the sandbox. ` +
          `Grant a directory of the task's own instead, such as "dist/".`,
      )
  }
  // A grant through a link (`../cache/` -> `~/.cache`) is bound at the link,
  // after every wall: a store, a helper or a credential store under what it
  // binds was readable and writable there, though `~/.cache/` walls it; so
  // was the workspace itself, its other projects and `.git`, under a link to
  // a folder above it. Judged on the bind (a file's folder), every credential
  // store counted, made or not, under either home.
  // No linked grant, no wall to find: the list is a realpath per credential
  // store, made or not, and built for every task it was 2.5 ms of each.
  const linked = config.linkedWrites ?? []
  if (linked.length === 0) return
  const homes = [...new Set([homedir(), process.env['HOME'] || homedir()])]
  const walled = [
    root,
    ...gitDataDirs(workspaceRoot),
    ...stores,
    ...helpers,
    // A store holding the workspace is not denied (`credentialStores`).
    ...homes
      .flatMap(credentialStorePaths)
      .map(toRealPath)
      .filter((p) => !atOrUnder(root, p)),
  ]
  for (const { link, target } of linked) {
    const real = toRealPath(target)
    const bind = bindableWrites([real])[0]
    if (bind === undefined) continue
    // A store the grant names itself is the user's on purpose, as `~/.npmrc` is.
    const wall = walled.find((w) => w !== real && atOrUnder(w, bind))
    if (wall === undefined) continue
    throw new UserError(
      `exec.sandbox.allow.write: the grant of ${link} binds ${bind} through a link, and ` +
        `${wall}, which the sandbox walls, lies there; a grant through a link is bound ` +
        `past the walls. Grant ${real} by its own path instead.`,
    )
  }
}

/** The repository's git dirs and other work trees outside the workspace (`outsideGit`). */
interface OutsideGit {
  /** The git dir and the common dir: denied and sealed, as `<workspaceRoot>/.git` is. */
  dirs: string[]
  /** The top-level above the workspace, a linked worktree's main checkout: denied around it. */
  trees: string[]
  /** The work tree's top-level: the workspace, or a folder above it. */
  top: string
}

/**
 * What of the repository lies outside the workspace. A workspace below
 * the git top-level, or in a linked worktree (a git worktree),
 * keeps its git dirs there, and only `<workspaceRoot>/.git` was walled: a
 * task read any project's committed bytes with `git --git-dir`, and a
 * worktree's main checkout directly, into an output no key answered for.
 * A tree holding home stays readable: a dotfiles repository at `~` would
 * deny `~/.cache` with it, and its git dir alone is walled.
 * Read from `repoFacts`, the memo the run's git enumeration filled.
 */
function outsideGit(workspaceRoot: string): OutsideGit {
  const facts = repoFacts(workspaceRoot)
  if (facts === null) return { dirs: [], trees: [], top: workspaceRoot }
  const root = toRealPath(workspaceRoot)
  const common = toRealPath(path.resolve(root, facts.commonDir))
  const dirs = [...new Set([toRealPath(facts.gitDir), common])].filter(
    (d) => !atOrUnder(d, root) && !atOrUnder(root, d),
  )
  const home = toRealPath(process.env['HOME'] || homedir())
  // A common dir named `.git` sits in the main checkout; a bare one has none.
  const main = path.basename(common) === '.git' ? [path.dirname(common)] : []
  const top = repoRootOf(root, facts.prefix)
  const trees = [...new Set([top, ...main])].filter(
    (t) => !atOrUnder(t, root) && !atOrUnder(home, t),
  )
  return { dirs, trees, top }
}

/** The repository's git data the sandbox seals: the workspace's `.git` and the git dirs outside it. */
export function gitDataDirs(workspaceRoot: string): string[] {
  return [toRealPath(path.join(workspaceRoot, '.git')), ...outsideGit(workspaceRoot).dirs]
}

/** `gitDataDirs` of a workspace root that may be unknown: none then. */
export function gitDataDirsOf(workspaceRoot: string | undefined): string[] {
  return workspaceRoot === undefined ? [] : gitDataDirs(workspaceRoot)
}

/**
 * Each tree denied around the workspace and the task's write grants: the
 * top-level's other contents are another workspace's, not this one's.
 */
async function gitTrees(
  workspaceRoot: string,
  trees: readonly string[],
  /** The write grants, and a git dir a granted `.git` file names. */
  grants: readonly string[],
): Promise<string[]> {
  // Linux: a tree is one tmpfs, which SRT lays the workspace and every
  // grant back over, as it does the workspace root: its files then read as
  // absent. Denied entry by entry, each was a /dev/null that a tool walking
  // up for a `package.json` opened, got EACCES and failed on, in a worktree
  // inside its main checkout (`.claude/worktrees/<name>`) only.
  // Its entries stay listed too, as walls the notes name no grant into:
  // SRT lays no mount under the tree's own.
  const keep = [toRealPath(workspaceRoot), ...grants]
  const around = (await Promise.all(trees.map((t) => denyAround(t, keep)))).flat()
  return process.platform === 'linux' ? [...trees, ...around] : around
}

/** `dir` denied, or its entries no kept path (a grant) lies under or at when one is inside it. */
async function denyAround(dir: string, keep: readonly string[]): Promise<string[]> {
  const inside = keep.filter((w) => atOrUnder(w, dir))
  if (inside.length === 0) return [dir]
  if (inside.includes(dir)) return []
  const entries = await readdir(dir).catch(() => [])
  return (await Promise.all(entries.map((e) => denyAround(path.join(dir, e), inside)))).flat()
}

/** `~/x` against the user's home; anything else unchanged. */
function expandHome(p: string): string {
  return p.startsWith('~') ? path.join(homedir(), p.slice(1)) : p
}

/** Where a command may have written: nothing a key reads, its own project, or any project. */
export type WriteReach = 'none' | 'project' | 'workspace'

/**
 * Where a task that ran a command may have written files no declaration
 * names — the files whose run-start facts (the git snapshot, its index
 * OIDs) a later key must not reuse (item 743).
 *
 * A cached task declares its outputs and is held to them: its save checks
 * them. A task with no `cache: true` is held to nothing, even when it
 * declares outputs, so it may have written anywhere `commandWriteReach` says. An unsandboxed write into another project is
 * out of contract, as it is for a cached task.
 */
export function undeclaredWriteReach(node: TaskNode, workspaceRoot: string): WriteReach {
  if (node.config.cache === true) return 'none'
  // Its declared workspace outputs are in contract, and no save marks them:
  // a dependant in the project they land in was keyed on the run-start bytes.
  if ((node.config.outputs?.workspaceFiles?.length ?? 0) > 0) return 'workspace'
  return commandWriteReach(node, workspaceRoot)
}

/**
 * Where a task's command may write at all: anywhere in its own project
 * (`'project'`), unless a sandbox bounds it — no write grant writes nothing
 * a key reads (`'none'`), and a grant that leaves the project for elsewhere
 * in the workspace reaches every project (`'workspace'`). A grant outside
 * the workspace reaches no input. A cached task's reach is where it may
 * rewrite its own inputs in place (a formatter), which the stability gate
 * reads (stable-keys.ts).
 */
export function commandWriteReach(node: TaskNode, workspaceRoot: string): WriteReach {
  const exec = node.config.exec
  if (exec === undefined) return 'none'
  if (exec.sandbox === undefined) return 'project'
  let reach: 'none' | 'project' = 'none'
  for (const grant of exec.sandbox.allow?.write ?? []) {
    const abs = path.resolve(node.projectDir, expandHome(grantPrefix(grant)))
    if (atOrUnder(abs, node.projectDir)) reach = 'project'
    else if (atOrUnder(abs, workspaceRoot) || atOrUnder(workspaceRoot, abs)) return 'workspace'
  }
  return reach
}

/**
 * Where a sandboxed command's write grants let it write in its own
 * project, as project-relative globs, so a same-project reader is checked
 * against them as against declared outputs (A-20): the server granted
 * `node_modules/.vite/` reaches an e2e reading `e2e/**` nowhere. A literal
 * without a trailing `/` counts as its directory (Linux binds a file
 * grant's whole directory). Undefined when a grant is the project itself:
 * then anywhere. A grant outside the project is not here
 * (`commandWriteReach`).
 */
export function grantedWriteGlobs(node: TaskNode): string[] | undefined {
  const globs: string[] = []
  for (const grant of node.config.exec?.sandbox?.allow?.write ?? []) {
    const prefix = grantPrefix(grant)
    const literal = !BUN_GLOB_WILDCARDS.test(grant) && !namesDirectory(grant)
    const dir = literal ? path.dirname(prefix) : prefix
    const abs = path.resolve(node.projectDir, expandHome(dir))
    if (!atOrUnder(abs, node.projectDir)) continue
    const rel = relPosix(node.projectDir, abs)
    if (rel === '') return undefined
    globs.push(`${rel}/**`)
  }
  return globs
}

/**
 * The folders of its own project a sandboxed command may write, by their
 * project-relative names, when that is all a key can see it write: each
 * named without a link (the sandbox binds a grant's real path), and no
 * grant elsewhere reaching git's own ignore rules (`excludesFile`, the
 * user's git config folder, a `.git`). Undefined when the command may
 * write more: no sandbox, `writeRoot`, the project itself.
 */
export function ownWriteDirs(node: TaskNode, excludesFile?: string): string[] | undefined {
  const sandbox = node.config.exec?.sandbox
  if (sandbox === undefined || sandbox.allow?.writeRoot === true) return undefined
  const realProject = toRealPath(node.projectDir)
  const gitRules = [
    path.join(process.env['XDG_CONFIG_HOME'] || path.join(homedir(), '.config'), 'git'),
    ...(excludesFile !== undefined ? [path.resolve(expandHome(excludesFile))] : []),
  ]
  const dirs: string[] = []
  for (const grant of sandbox.allow?.write ?? []) {
    const prefix = grantPrefix(grant)
    const literal = !BUN_GLOB_WILDCARDS.test(grant) && !namesDirectory(grant)
    const spelled = path.resolve(
      node.projectDir,
      expandHome(literal ? path.dirname(prefix) : prefix),
    )
    const real = toRealPath(spelled)
    if (atOrUnder(spelled, node.projectDir)) {
      const rel = relPosix(node.projectDir, spelled)
      if (rel === '' || real !== path.join(realProject, rel)) return undefined
      dirs.push(rel)
    } else if (
      real.split(path.sep).includes('.git') ||
      gitRules.some((r) => atOrUnder(r, real) || atOrUnder(real, r))
    )
      return undefined
  }
  return dirs.length === 0 ? undefined : dirs
}

/**
 * May this task's command rewrite a root file a plugin claims (`claimed`:
 * a lockfile, `pnpm-workspace.yaml`)? Those sit at the workspace root, so
 * an unsandboxed task may only when the root is its own project (`pnpm
 * install` without `--frozen-lockfile` in a root task); a sandboxed one
 * when a write grant covers one. Anyone else writing there crosses a
 * project boundary, out of contract. With nothing claimed, no key folds a
 * root file this way.
 */
export function mayWriteFingerprint(
  node: TaskNode,
  workspaceRoot: string,
  claimed: readonly string[],
): boolean {
  const exec = node.config.exec
  if (exec === undefined || claimed.length === 0) return false
  if (exec.sandbox === undefined) return node.projectDir === workspaceRoot
  for (const grant of exec.sandbox.allow?.write ?? []) {
    const abs = path.resolve(node.projectDir, expandHome(grantPrefix(grant)))
    for (const f of claimed) {
      if (atOrUnder(path.join(workspaceRoot, f), abs)) return true
    }
  }
  return false
}

let devTmpAnswer: { from: string; dir: string | undefined } | undefined

/**
 * The temp directory under /dev, if one is (the run's, from TMPDIR, TMP or
 * TEMP, or every task's own root): the proxy bridges' sockets and each
 * task's TMPDIR sit there, which the fresh /dev hides, so a task waited
 * 10 s for them and ran with its network refused. Resolved once while the
 * variables naming them stay as they are.
 */
export function tmpUnderDev(): string | undefined {
  const dirs = [tmpdir(), taskTmpRoot()]
  const from = dirs.join('\0')
  if (devTmpAnswer?.from !== from)
    devTmpAnswer = { from, dir: dirs.map(toRealPath).find((d) => replacedBySandbox(d)) }
  return devTmpAnswer.dir
}
