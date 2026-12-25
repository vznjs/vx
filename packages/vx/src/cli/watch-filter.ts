// `vx watch`'s event filters: which paths never start a cycle (the ignore
// rules, git-ignored paths, the root arm's filter) and which files reshape
// the watched set. Pure decisions over paths; the loop acts on them.

import fs from 'node:fs'
import path from 'node:path'
import { repoFacts } from '../cache/index.js'
import {
  checkIgnoreSync,
  asTrees,
  braceAlternatives,
  dropTracked,
  executablePath,
  gitCaseArgs,
  gitEnv,
  isLiteralPattern,
  lstatOrAbsent,
  nestedRepos,
  normalizeGlob,
  outputMatcher,
  realPath,
  relPosix,
  staticPrefix,
  taskGlob,
  trackedSync,
} from '../util/index.js'
import {
  DEPENDENCIES_LOCK_NAME,
  parseDependenciesLock,
  PROJECT_CONFIG_FILENAMES,
  WORKSPACE_CONFIG_FILENAMES,
} from '../workspace/index.js'
import { isIgnoredDir } from './watch-fs.js'

const IGNORED_SUFFIXES = ['~']

/**
 * True for a path the ignore filter drops. Every project dir is watched
 * RECURSIVELY, so without this a `bun install` would re-run the graph on every
 * file it writes, and vx's own `.vx/cache` writes would trigger a cycle that
 * writes to `.vx/cache` again.
 *
 * Segment-wise, not prefix-wise: `node_modules` is ignored wherever it appears
 * in the path, not only at the root. `makeWatchIgnore` keeps a path there
 * that an input names or git tracks.
 */
export function isIgnoredWatchPath(rel: string): boolean {
  return ignoredBy(rel) !== undefined
}

/** Why `isIgnoredWatchPath` drops `rel`: `'node_modules'` when only that segment does. */
function ignoredBy(rel: string): 'always' | 'node_modules' | undefined {
  const segments = rel.split(path.sep)
  let why: 'node_modules' | undefined
  for (let i = 1; i <= segments.length; i++) {
    if (!isIgnoredDir(segments.slice(0, i))) continue
    if (segments[i - 1] !== 'node_modules') return 'always'
    why = 'node_modules'
  }
  if (IGNORED_SUFFIXES.some((suf) => rel.endsWith(suf))) return 'always'
  const last = segments.length - 1
  // The cache's first save writes `.vx/.gitignore`, which ignores only the
  // `.vx/cache` and `.vx/tmp` already skipped: a watched root project ran
  // one more cycle for it.
  if (segments[last] === '.gitignore' && segments[last - 1] === '.vx') return 'always'
  // `vx lock`'s review copy: no input, so a re-lock is no cycle.
  if (segments[last] === 'vx.lock.json') return 'always'
  return why
}

/**
 * The ignore predicate a watcher applies, closed over the run's ACTUAL cache
 * directory.
 *
 * `isIgnoredDir` covers the `.vx/cache` default, but `cacheDir` is a
 * shipped `defineWorkspace` field: point it anywhere else and vx's own cache
 * writes land in a watched subtree, so every cycle triggers the next one.
 * Measured on a relocated cache under a recursive root watcher: ONE edit kicked
 * it and the loop then ran **22 more times during 6 seconds of total silence**
 * (~3.7 re-runs/second, forever) where the default `.vx` cache settles at 0.
 * A hard-coded literal cannot see a configured path — the resolved one can.
 */
export function makeWatchIgnore(
  cacheDir: string,
  outputs: ReadonlyMap<string, ReadonlyArray<readonly string[]>> = new Map(),
  inputs: ReadonlyMap<string, ReadonlyArray<readonly string[]>> = new Map(),
  /** What git tracked at the arm (`gitFiles`): never an output, so an edit there is one. */
  tracked?: ReadonlySet<string>,
): (base: string, filename: string, dir?: boolean) => boolean {
  // Watchers report under the real root; a cache dir named through a link
  // (`VX_CACHE_DIR`, macOS `/var` -> `/private/var`) is matched as its target.
  const cacheAbs = realThrough(path.resolve(cacheDir))
  // A task's own outputs are not edits: without this every cycle that writes
  // `dist/` (or `out.txt`) re-runs once more, reporting "up-to-date" for the
  // trouble. Matched under the directory the globs are relative to, whichever
  // watcher delivered the event. The directory that HOLDS an output tree is the
  // task's too: `dist/**` does not match `dist`, and since the clean before a
  // miss prunes an emptied `dist` the task re-creates it, which the watcher
  // reports as a change to `dist` itself — a second cycle per edit, reporting
  // "up-to-date". The literal prefix of each glob (`dist` for `dist/**`,
  // `build/out` for `build/out/*.js`; nothing for `*.js`) and every ancestor of
  // it under the dir are output containers. A literal entry means the file or
  // its whole tree — the resolver's own rule (`asTrees`), so the tree's files
  // never count as edits. A `!` entry takes its paths back, so an edit there is
  // an edit; compiled as a glob it would be `Bun.Glob`'s own negation and hide
  // every other path.
  const declared = [...outputs].flatMap(([dir, tasks]) => {
    const abs = path.resolve(dir)
    return tasks.map((globs) => {
      const containers = globs.flatMap(outputContainers)
      return [abs, outputMatcher(globs), containers, linkedContainers(abs, containers)] as const
    })
  })
  // By the folder each output's literal part names, not the one its globs are
  // relative to: with `out/<package>/**` of every package at the root, each
  // event asked every task.
  let row = 0
  const declaredAt = byDir(
    [...outputs].flatMap(([dir, tasks]) => {
      const abs = path.resolve(dir)
      return tasks.flatMap((globs) => {
        const of = declared[row++]!
        return [...new Set(globs.filter((g) => !g.startsWith('!')).map(staticPrefix))].map(
          (p) => [path.resolve(abs, p), of] as const,
        )
      })
    }),
  )
  // Each output container and the folders above it, below its task's own.
  const containerDirs = new Set<string>()
  for (const [abs, , containers] of declared)
    for (const c of containers)
      for (let p = path.join(abs, c); p.length > abs.length; p = path.dirname(p))
        containerDirs.add(p)
  const linkedOnes = declared.filter(([, , , linked]) => linked.length > 0)
  // A path some task takes as an INPUT is never an output to ignore, even when
  // another task declares it one: an in-place formatter declaring `src/**` hid
  // every `src` edit from a `build` watched beside it, and no cycle ran.
  const read = byDir(taskReads(inputs))
  // A directory the poller skips is one whose files it never samples: an
  // output container that also holds inputs (tsc's `.js` beside `.ts`,
  // `src/**/*.js` out of `src/**/*.ts`) is walked, or `--poll` never saw
  // the edit the native watcher ran.
  const mayHoldInput = (abs: string): boolean =>
    read(abs).some(([dir, , , , reaches, trees]) => {
      if (abs !== dir && !abs.startsWith(dir + path.sep)) return false
      const rel = abs
        .slice(dir.length + 1)
        .split(path.sep)
        .join('/')
      if (trees.some((t) => rel === t || rel.startsWith(`${t}/`))) return false
      const depth = rel === '' ? 0 : rel.split('/').length
      return reaches.some(
        ([p, max]) =>
          depth < max &&
          (p === '' ||
            rel === '' ||
            p === rel ||
            p.startsWith(`${rel}/`) ||
            rel.startsWith(`${p}/`)),
      )
    })
  let trackedDirs: Set<string> | undefined
  const holdsTracked = (abs: string): boolean => {
    if (tracked === undefined) return false
    if (trackedDirs === undefined) {
      trackedDirs = new Set()
      for (const f of tracked)
        for (
          let p = path.dirname(f);
          !trackedDirs.has(p) && p !== path.dirname(p);
          p = path.dirname(p)
        )
          trackedDirs.add(p)
    }
    return trackedDirs.has(abs)
  }
  // Under `node_modules`, only what an input names through that segment
  // (`node_modules/.prisma/client/**`): a broad glob (`**`, `src/**` over
  // `src/node_modules`) never reached it, and walking every package to drop
  // its events is the cost the skip spares.
  const namesModules = (abs: string, dir: boolean): boolean =>
    read(abs).some(([base, globs, not, containers, reaches, trees]) => {
      if (!abs.startsWith(base + path.sep)) return false
      const rel = abs
        .slice(base.length + 1)
        .split(path.sep)
        .join('/')
      const segments = rel.split('/')
      const through = segments.slice(0, segments.lastIndexOf('node_modules') + 1).join('/')
      if (dir && trees.some((t) => rel === t || rel.startsWith(`${t}/`))) return false
      return reaches.some(([p, max], i) => {
        if (p !== through && !p.startsWith(`${through}/`)) return false
        if (!dir)
          return (
            globs[i]!.match(rel) &&
            !not.some((g) => g.match(rel)) &&
            !containers.some((c) => c === rel || c.startsWith(`${rel}/`))
          )
        return (
          segments.length < max && (p === rel || p.startsWith(`${rel}/`) || rel.startsWith(`${p}/`))
        )
      })
    })
  // Core never cleans or saves a file git tracks and keys it under the task's
  // own output glob; a submodule is listed as its gitlink alone, so a path
  // under a tracked one counts.
  const isTracked = (abs: string): boolean => {
    if (tracked === undefined) return false
    for (let p = abs; p.length > 1; p = path.dirname(p)) {
      if (tracked.has(p)) return true
      if (p === path.dirname(p)) break
    }
    return false
  }
  const isInput = inputMatcher(read)
  return (base, filename, dir = false) => {
    const why = ignoredBy(filename)
    if (why === 'always') return true
    const abs = path.resolve(base, filename)
    if (abs === cacheAbs || abs.startsWith(cacheAbs + path.sep)) return true
    if (why === 'node_modules')
      return !(namesModules(abs, dir) || (dir ? holdsTracked(abs) : isTracked(abs)))
    if (isInput(abs)) return false
    if (dir && (mayHoldInput(abs) || holdsTracked(abs))) return false
    if (isTracked(abs)) return false
    if (containerDirs.has(abs)) return true
    for (const [, [dir, isOutput]] of declaredAt(abs)) {
      if (!abs.startsWith(dir + path.sep)) continue
      const rel = abs
        .slice(dir.length + 1)
        .split(path.sep)
        .join('/')
      if (isOutput(rel)) return true
    }
    // `dist -> out` under `dist/**`: the clean, save and restore follow the
    // link, so a write in `out/` is the task's own. Heard there, or by the
    // link's arm at its target, it started one more cycle per build.
    for (const [, isOutput, containers, linked] of linkedOnes)
      for (const [target, link] of linked) {
        if (abs !== target && !abs.startsWith(target + path.sep)) continue
        const rest = abs
          .slice(target.length + 1)
          .split(path.sep)
          .join('/')
        const rel = rest === '' ? link : `${link}/${rest}`
        if (isOutput(rel) || containers.some((c) => c === rel || c.startsWith(`${rel}/`)))
          return true
      }
    return false
  }
}

/**
 * Each link to a directory on the way to an output container (`dist` for
 * `dist/**` or `dist/assets/**`), by its target: as named and real.
 */
function linkedContainers(dir: string, containers: readonly string[]): [string, string][] {
  const out: [string, string][] = []
  const seen = new Set<string>()
  for (const c of containers) {
    const segs = c.split('/')
    for (let i = 1; i <= segs.length; i++) {
      const link = segs.slice(0, i).join('/')
      if (seen.has(link)) continue
      seen.add(link)
      const at = path.join(dir, link)
      try {
        if (!fs.lstatSync(at).isSymbolicLink()) continue
        if (!fs.statSync(at).isDirectory()) break
        const named = path.resolve(path.dirname(at), fs.readlinkSync(at))
        const real = realPath(at)
        out.push([named, link])
        if (real !== named) out.push([real, link])
      } catch {
        // Missing or dangling: nothing is written through it.
        break
      }
    }
  }
  return out
}

// Each task's inputs, judged on their own, less their `!` entries (its own
// outputs among them): a turbo() task reading `**/*` took its own `dist/`
// write for an edit, and every save ran one more "up-to-date" cycle.
function taskReads(inputs: ReadonlyMap<string, ReadonlyArray<readonly string[]>>) {
  return [...inputs].flatMap(([dir, tasks]) =>
    tasks.map(
      (globs) =>
        [
          path.resolve(dir),
          asTrees(globs.filter((g) => !g.startsWith('!'))).map((g) => taskGlob(g)),
          asTrees(globs.filter((g) => g.startsWith('!')).map((g) => g.slice(1))).map((g) =>
            taskGlob(g),
          ),
          // The directory an own output lives in is the task's too (`makeWatchIgnore`).
          globs.filter((g) => g.startsWith('!')).flatMap((g) => outputContainers(g.slice(1))),
          asTrees(globs.filter((g) => !g.startsWith('!'))).map(reach),
          ownTrees(globs.filter((g) => g.startsWith('!')).map((g) => g.slice(1))),
        ] as const,
    ),
  )
}

/**
 * The rows whose directory (their first field) holds `abs`, found by its own
 * folders: asked of every row, a poll over 1,500 projects spent nine tenths of
 * its time on other projects' tasks.
 */
function byDir<T extends readonly [dir: string, ...rest: unknown[]]>(
  rows: readonly T[],
): (abs: string) => readonly T[] {
  const at = new Map<string, T[]>()
  for (const row of rows) {
    const same = at.get(row[0])
    if (same === undefined) at.set(row[0], [row])
    else same.push(row)
  }
  return (abs) => {
    let found: T[] = []
    for (let p = abs; ; p = path.dirname(p)) {
      const here = at.get(p)
      if (here !== undefined) found = found.length === 0 ? here : [...found, ...here]
      if (p === path.dirname(p)) return found
    }
  }
}

type TaskRead = ReturnType<typeof taskReads>[number]

function inputMatcher(read: (abs: string) => readonly TaskRead[]): (abs: string) => boolean {
  return (abs) =>
    read(abs).some(([dir, globs, not, containers]) => {
      if (!abs.startsWith(dir + path.sep)) return false
      const rel = abs
        .slice(dir.length + 1)
        .split(path.sep)
        .join('/')
      if (!globs.some((g) => g.match(rel))) return false
      if (not.some((g) => g.match(rel))) return false
      return !containers.some((c) => c === rel || c.startsWith(`${rel}/`))
    })
}

/** Whether some task's inputs match a path: the key reads it, so its write is an edit. */
export function makeInputMatcher(
  inputs: ReadonlyMap<string, ReadonlyArray<readonly string[]>>,
): (abs: string) => boolean {
  return inputMatcher(byDir(taskReads(inputs)))
}

/**
 * Where a glob's matches can lie: under its static prefix (`''` for the
 * project's top), no deeper than its segment count when it has no `**`.
 */
function reach(glob: string): readonly [prefix: string, maxDepth: number] {
  const p = staticPrefix(glob)
  return [p === '.' || p === '/' ? '' : p, glob.includes('**') ? Infinity : glob.split('/').length]
}

/** The directories a task's own outputs cover whole (`dist/**`, `dist`): none of its inputs lie there. */
function ownTrees(globs: readonly string[]): string[] {
  return asTrees(globs).flatMap((g) => {
    const p = staticPrefix(g)
    return p !== '.' && p !== '/' && g === `${p}/**` ? [p] : []
  })
}

/** `p` with its longest existing prefix realpath'd: the cache dir may not exist yet. */
function realThrough(p: string): string {
  try {
    return realPath(p)
  } catch {
    const up = path.dirname(p)
    return up === p ? p : path.join(realThrough(up), path.basename(p))
  }
}

/**
 * The literal directory a glob's matches live under (`''` when the glob
 * starts with a pattern, or negates). A literal entry is a file or its
 * whole tree (schema: literal → tree), so the entry itself is the
 * container; a pattern's is `staticPrefix` — the same rule the sandbox
 * baseline and the deferral gate read.
 */
function outputContainers(raw: string): string[] {
  if (raw.startsWith('!')) return []
  // Each brace alternative on its own: `{dist,lib}/**` had no fixed prefix,
  // and the re-created `dist` ran a second cycle per edit.
  return braceAlternatives(raw).flatMap((alt) => {
    const glob = normalizeGlob(alt)
    if (isLiteralPattern(glob)) return [glob.replace(/\/+$/, '')].filter((c) => c !== '')
    const prefix = staticPrefix(glob)
    return prefix === '.' || prefix === '/' ? [] : [prefix]
  })
}

/**
 * The subset of `paths` git ignores, asked once per judgement (one `git
 * check-ignore` per debounce window that has candidates, never per event). A
 * git-ignored path is invisible to every cache key — inputs are tracked +
 * untracked-not-ignored — so a cycle it starts can change nothing, and a task
 * that writes one on every run (a pid file, a timestamped log, `.next/trace`)
 * made the loop re-run itself forever (29 cycles in 8 s from one edit). A
 * TRACKED file that matches a pattern is not reported, by git's own rule, so it
 * stays an edit. Outside a repository (exit 128) nothing is ignored, as before.
 */
export function gitIgnored(workspaceRoot: string, paths: readonly string[]): Set<string> {
  // Git refuses a path beyond a symbolic link: its ignored pid file read
  // as an edit and an uncached task re-ran forever. Asked at its real
  // place, answered as given.
  const spell = gitSpeller(workspaceRoot)
  const spelled = new Map(paths.map((p) => [p, spell(p)]))
  // A path in a nested repository is asked of that repository's own git: its
  // `.gitignore` is the one a key reads (git-inputs lists it by its own rules),
  // unless the outer one ignores the repository whole.
  const repoOf = nestedRepos(workspaceRoot)
  const nested = new Map<string, string[]>()
  const own = new Set<string>()
  for (const real of spelled.values()) {
    const repo = repoOf(real)
    if (repo === undefined) {
      own.add(real)
      continue
    }
    own.add(repo)
    const list = nested.get(repo) ?? []
    list.push(real)
    nested.set(repo, list)
  }
  const ignored = matchedByRules(workspaceRoot, [...own])
  if (ignored.size > 0) {
    // The rules match a tracked file too, and git lists it all the same.
    const rels = new Map([...ignored].map((p) => [relPosix(workspaceRoot, p), p]))
    const left = new Set(rels.keys())
    dropTracked(left, trackedSync(workspaceRoot) ?? [])
    for (const [rel, p] of rels) if (!left.has(rel)) ignored.delete(p)
  }
  for (const [repo, list] of nested) {
    const inside = ignored.has(repo) ? list : gitIgnored(repo, list)
    for (const p of inside) ignored.add(p)
  }
  return new Set(paths.filter((p) => ignored.has(spelled.get(p)!)))
}

/**
 * The subset of `paths` git's ignore rules match, tracked or not. Never asked
 * with the index: git then compares every path with every tracked file, and a
 * branch switch over 25,000 files stood still for 9.6 s (0.08 s without).
 */
function matchedByRules(workspaceRoot: string, paths: readonly string[]): Set<string> {
  const matched = new Set<string>()
  let from = 0
  let inWorkTree: boolean | undefined
  while (from < paths.length) {
    const rest = paths.slice(from)
    let proc: ReturnType<typeof Bun.spawnSync>
    try {
      proc = Bun.spawnSync({
        cmd: [executablePath('git'), 'check-ignore', '--no-index', '-v', '-n', '-z', '--stdin'],
        env: gitEnv(),
        cwd: workspaceRoot,
        stdin: Buffer.from(rest.map((p) => `${p}\0`).join('')),
        stdout: 'pipe',
        stderr: 'ignore',
      })
    } catch {
      // No git on PATH: nothing is ignored, and the loop keeps judging —
      // the initial run already said what vx requires.
      return matched
    }
    // Each record: source, line, pattern, path. No source: no pattern
    // matched; a `!` pattern: re-included. Either way not ignored.
    const fields = new TextDecoder('utf-8', { ignoreBOM: true }).decode(proc.stdout).split('\0')
    const records = Math.floor(fields.length / 4)
    for (let i = 0; i < records; i++) {
      const [source, , pattern] = fields.slice(i * 4, i * 4 + 4)
      if (source !== '' && !pattern!.startsWith('!')) matched.add(rest[i]!)
    }
    // 0: some matched; 1: none. Anything else is git refusing one path: `-v -n`
    // answers every path with a record, so their count says which. It is
    // skipped and the rest asked again; a refusal before any record outside
    // a work tree is git refusing them all.
    if (proc.exitCode === 0 || proc.exitCode === 1) return matched
    if (records === 0) {
      inWorkTree ??=
        Bun.spawnSync({
          cmd: [executablePath('git'), 'rev-parse', '--is-inside-work-tree'],
          env: gitEnv(),
          cwd: workspaceRoot,
          stdout: 'ignore',
          stderr: 'ignore',
        }).exitCode === 0
      if (!inWorkTree) return matched
    }
    from += records + 1
  }
  return matched
}

/**
 * Under the recursive root watcher, the events that can move a key. The
 * watcher hears every write in the workspace; a key can see three kinds
 * of path and no other: a file inside a project's directory (its own
 * `inputs.files`, or its outputs, which the ignore filter drops next), a
 * root file a plugin claims, and a match of a declared
 * `inputs.workspaceFiles` glob. Everything else — a log written at the
 * root, a `coverage/` or `.turbo/` tree, an editor's scratch file — is
 * dropped before the trigger, so it costs no cycle. Before this rule the
 * one Turbo idiom that puts every repo on this watcher
 * (`globalDependencies` → `workspaceFiles`) made `vx watch … > build.log`
 * inside the repo a loop that never settled: each cycle's output grew the
 * log, the log was an event, the event was a cycle. Negated globs are not
 * consulted: a `!` only narrows, and an event it would have excluded costs
 * one cache-hit cycle, which is the wrong direction to be clever in.
 */
export function makeRootEventFilter(
  workspaceRoot: string,
  projectDirs: readonly string[],
  workspaceInputs: readonly string[],
  claimedRootFiles: ReadonlySet<string> = new Set(),
  fenced: (ownDir: string, abs: string) => boolean = () => false,
): (filename: string) => boolean {
  const dirs = projectDirs.map((d) => path.resolve(d))
  // A literal is its tree, as the key resolves it: `shared` matched only the
  // directory's own event and no edit under it ran a cycle.
  const globs = asTrees(workspaceInputs.filter((g) => !normalizeGlob(g).startsWith('!'))).map((g) =>
    taskGlob(g),
  )
  return (filename: string): boolean => {
    const rel = filename.split(path.sep).join('/')
    // Exact membership, not a basename match: `nested/pnpm-lock.yaml` and
    // `nested/.vx/workspace.ts` are no root file. The workspace config and
    // a claimed file carry their `.vx/` prefix.
    if (isWorkspaceConfigFile(rel) || claimedRootFiles.has(rel) || rel === '.gitignore') {
      return true
    }
    const abs = path.resolve(workspaceRoot, filename)
    for (const d of dirs)
      if (abs === d || (abs.startsWith(d + path.sep) && !fenced(d, abs))) return true
    for (const g of globs) if (g.match(rel)) return true
    return false
  }
}

/**
 * Whether `abs`, under the project at `ownDir`, lies inside another project
 * nested there: the key's boundary (`computeNestedProjectDirs`) leaves such a
 * file out, so it is no edit of `ownDir`'s. A root project watched its whole
 * tree and ran a cycle for every edit in a nested one. The fences are every
 * project, config or not, as the key's are. The fence's own config is let
 * through: it may give the project tasks, and the cycle it starts re-reads the
 * set.
 */
export function makeFence(fenceDirs: readonly string[]): (ownDir: string, abs: string) => boolean {
  const fences = fenceDirs.map((d) => path.resolve(d))
  return (ownDir, abs) => {
    const config = PROJECT_CONFIGS.has(path.basename(abs)) ? path.dirname(abs) : undefined
    return fences.some(
      (f) => f !== config && f.startsWith(ownDir + path.sep) && abs.startsWith(f + path.sep),
    )
  }
}

const PROJECT_CONFIGS: ReadonlySet<string> = new Set(PROJECT_CONFIG_FILENAMES)

/** A project's own config file, by name: a run reads it only through the lock. */
export function isProjectConfigFile(filename: string): boolean {
  return PROJECT_CONFIGS.has(path.basename(filename))
}

/**
 * A file whose edit can change what the loop watches: a project config (a
 * task that starts declaring `workspaceFiles` needs the root watcher, a
 * new output must stop being an event) or the workspace config (a
 * plugin's `project` stage). The lock and a file a plugin
 * claims re-read the set as well (the caller asks: the projects come from
 * the lock, a lockfile plugin's `discover` names and edges from its file).
 */
export function shapesWatchedSet(filename: string): boolean {
  return isProjectConfigFile(filename) || isWorkspaceConfigFile(filename.split(path.sep).join('/'))
}

/**
 * The workspace config is the one root file that shapes a run without
 * being any task's input — its plugins, `config` stage, concurrency, cache
 * dir — and a cycle re-evaluates it (its import is keyed on its bytes).
 */
const WORKSPACE_CONFIGS: ReadonlySet<string> = new Set(WORKSPACE_CONFIG_FILENAMES)

export function isWorkspaceConfigFile(name: string): boolean {
  return WORKSPACE_CONFIGS.has(name)
}

/**
 * The files the claimed files' recorded digests read besides them
 * (`FingerprintDigests.extras`: a `file:` dependency's directory, a patch),
 * absolute, from `.vx/dependencies.lock` as `vx lock` wrote it: a run
 * keys them from there. Empty when there is no readable lock.
 */
export function lockedExtras(workspaceRoot: string): Set<string> {
  let bytes: Uint8Array | null = null
  try {
    bytes = fs.readFileSync(path.join(workspaceRoot, DEPENDENCIES_LOCK_NAME))
  } catch {
    // No lock: no record, and a run refuses a claimant that asks for one.
  }
  const lock = parseDependenciesLock(bytes)
  const out = new Set<string>()
  for (const rec of Object.values(lock?.extras ?? {}))
    for (const rel of Object.keys(rec)) out.add(path.resolve(workspaceRoot, rel))
  return out
}

/**
 * Paths as git spells them under `root`: a project reached through a symlink
 * below the root (`packages/x ->../shared/x`) is watched at the link, and git
 * names and answers for its files only at the real place. The root keeps its
 * own spelling (macOS's `/var` is `/private/var`), the name its own (the file
 * may be gone); a directory outside the root is kept as given. Directories are
 * resolved once per speller.
 */
export function gitSpeller(root: string): (p: string) => string {
  const dirs = new Map<string, string>()
  let realRoot: string | undefined
  return (p) => {
    const dir = path.dirname(p)
    let at = dirs.get(dir)
    if (at === undefined) {
      at = dir
      try {
        realRoot ??= realPath(root)
        const rel = path.relative(realRoot, realPath(dir))
        if (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) {
          at = path.join(root, rel)
        }
      } catch {}
      dirs.set(dir, at)
    }
    return path.join(at, path.basename(p))
  }
}

/**
 * The files under the workspace git lists, tracked and untracked, ignored
 * ones aside, and every directory above one (git lists no directory, and
 * a project moved away whole is one event on its directory): what existed
 * when watch armed, so a path born and gone since is told from a deletion
 * (watch-judge.ts). `tracked` is the files git tracks: a user edits those,
 * so a server cannot be blamed for one. `links` is the symlinks among the
 * files: a key reads what each points to (cache/linked-inputs.ts), so watch
 * arms that too. With `dirty`, `dirty` is the untracked files and the
 * tracked ones git finds modified (`-m` stats each tracked file): the only
 * files an edit made before the arm can lie in. `repos` is the repositories
 * inside this one, submodules and clones: git names what changed there only
 * when asked in each. Undefined when git cannot
 * answer: no inventory, every gone path is a deletion as before.
 */
export function gitFiles(
  workspaceRoot: string,
  dirty = false,
):
  | {
      listed: Set<string>
      tracked: Set<string>
      links: Set<string>
      dirty: Set<string>
      repos: string[]
    }
  | undefined {
  let proc: ReturnType<typeof Bun.spawnSync>
  try {
    proc = Bun.spawnSync({
      cmd: [
        executablePath('git'),
        ...gitCaseArgs(workspaceRoot),
        'ls-files',
        '-z',
        '-t',
        '-s',
        '--cached',
        '--others',
        '--exclude-standard',
        ...(dirty ? ['-m'] : []),
      ],
      env: gitEnv(),
      cwd: workspaceRoot,
      stdout: 'pipe',
      stderr: 'ignore',
    })
  } catch {
    return undefined
  }
  if (proc.exitCode !== 0) return undefined
  const files = new Set<string>()
  const tracked = new Set<string>()
  const links = new Set<string>()
  const modified = new Set<string>()
  const repos: string[] = []
  for (const entry of new TextDecoder('utf-8', { ignoreBOM: true })
    .decode(proc.stdout)
    .split('\0')) {
    if (entry.length === 0) continue
    // `-t` prefixes a tag and a space; `?` is untracked, a bare path. A
    // tracked entry is `-s`'s `<mode> <oid> <stage>\t<path>` after the tag.
    const untracked = entry[0] === '?'
    const p = untracked ? entry.slice(2) : entry.slice(entry.indexOf('\t') + 1)
    // An untracked nested repository is listed as `dir/`.
    let abs = path.join(workspaceRoot, p.endsWith('/') ? p.slice(0, -1) : p)
    // `-m` lists a modified file a second time, tagged `C`.
    if (entry[0] === 'C' || (dirty && untracked && !p.endsWith('/'))) modified.add(abs)
    if (entry[0] === 'C') continue
    files.add(abs)
    // A checked-out submodule is listed by its own git: as one tracked
    // gitlink, every file under it read as tracked, so a declared output
    // there started a cycle on each write. So is a clone, which is one name.
    const inner =
      (untracked ? p.endsWith('/') : entry.startsWith('160000 ', 2)) &&
      fs.existsSync(path.join(abs, '.git'))
        ? gitFiles(abs, dirty)
        : undefined
    if (inner !== undefined) {
      repos.push(abs, ...inner.repos)
      for (const f of inner.listed) files.add(f)
      for (const f of inner.tracked) tracked.add(f)
      for (const f of inner.links) links.add(f)
      for (const f of inner.dirty) modified.add(f)
    } else if (!untracked) tracked.add(abs)
    if (untracked ? isLink(abs) : entry.startsWith('120000 ', 2)) links.add(abs)
    for (abs = path.dirname(abs); abs !== workspaceRoot && !files.has(abs); abs = path.dirname(abs))
      files.add(abs)
  }
  return { listed: files, tracked, links, dirty: modified, repos }
}

/** A folder whose own `.gitignore` is `*`, as a tool marks its cache or virtual environment. */
function ignoresItself(dir: string): boolean {
  try {
    const lines = fs.readFileSync(path.join(dir, '.gitignore'), 'utf8').split('\n')
    return (
      lines
        .filter((l) => l.trim() !== '' && !l.startsWith('#'))
        .join()
        .trim() === '*'
    )
  } catch {
    return false
  }
}

/**
 * The folders git ignores whole (`.venv`, `target`), absolute: no key sees
 * inside one no input names. Each of `repos`, the repositories inside the
 * workspace, is asked too: git names nothing inside another one.
 */
export function gitIgnoredDirs(workspaceRoot: string, repos: readonly string[] = []): Set<string> {
  return new Set([workspaceRoot, ...repos].flatMap((repo) => [...ignoredDirsOf(repo)]))
}

function ignoredDirsOf(workspaceRoot: string): Set<string> {
  try {
    const proc = Bun.spawnSync(ignoredCommand(workspaceRoot))
    if (proc.exitCode !== 0) return new Set()
    const names = proc.stdout.toString().split('\0')
    // Git lists a folder whose every file is ignored too, and a new file there may not be.
    const listed = names.filter((p) => p.endsWith('/')).map((p) => p.slice(0, -1))
    const itself = checkIgnoreSync(workspaceRoot, listed, true)
    if (itself === null) return new Set()
    return new Set(
      listed
        .map((p) => ({ p, abs: path.join(workspaceRoot, p) }))
        .filter(({ p, abs }) => itself.has(p) || ignoresItself(abs))
        .map(({ abs }) => abs),
    )
  } catch {
    return new Set()
  }
}

/**
 * The files git ignores outside those folders (`.env.local`), listed beside
 * the first run, which waits for none of it: one made since `start`, that
 * run's start, is left out, as a fast task's log may be listed already.
 */
export async function gitIgnoredFilesMeanwhile(
  workspaceRoot: string,
  start: number,
): Promise<Set<string>> {
  try {
    const proc = Bun.spawn(ignoredCommand(workspaceRoot))
    const listed = await new Response(proc.stdout).arrayBuffer()
    if ((await proc.exited) !== 0) return new Set()
    const files = filePaths(workspaceRoot, listed)
    for (const abs of files) if ((lstatOrAbsent(abs)?.birthtimeMs ?? 0) >= start) files.delete(abs)
    return files
  } catch {
    return new Set()
  }
}

const ignoredCommand = (workspaceRoot: string) => ({
  cmd: [
    executablePath('git'),
    ...gitCaseArgs(workspaceRoot),
    'ls-files',
    '-z',
    '--others',
    '--ignored',
    '--exclude-standard',
    '--directory',
  ],
  env: gitEnv(),
  cwd: workspaceRoot,
  stdout: 'pipe' as const,
  stderr: 'ignore' as const,
})

/**
 * The untracked files and the tracked ones git finds modified, asked again
 * once the watchers are armed: an edit after `gitFiles` answered and before
 * an arm heard nothing reached neither. No `--cached`: only the dirty.
 */
export function gitDirty(workspaceRoot: string): Set<string> | undefined {
  try {
    const proc = Bun.spawnSync(dirtyCommand(workspaceRoot))
    return proc.exitCode === 0 ? filePaths(workspaceRoot, proc.stdout) : undefined
  } catch {
    return undefined
  }
}

/** `gitDirty` beside the first run, which waits for none of it. */
export async function gitDirtyMeanwhile(workspaceRoot: string): Promise<Set<string> | undefined> {
  try {
    const proc = Bun.spawn(dirtyCommand(workspaceRoot))
    const listed = await new Response(proc.stdout).arrayBuffer()
    return (await proc.exited) === 0 ? filePaths(workspaceRoot, listed) : undefined
  } catch {
    return undefined
  }
}

const dirtyCommand = (workspaceRoot: string) => ({
  cmd: [
    executablePath('git'),
    ...gitCaseArgs(workspaceRoot),
    'ls-files',
    '-z',
    '--modified',
    '--others',
    '--exclude-standard',
  ],
  env: gitEnv(),
  cwd: workspaceRoot,
  stdout: 'pipe' as const,
  stderr: 'ignore' as const,
})

function filePaths(workspaceRoot: string, listed: ArrayBuffer | Uint8Array): Set<string> {
  const out = new Set<string>()
  for (const p of new TextDecoder('utf-8', { ignoreBOM: true }).decode(listed).split('\0'))
    if (p.length > 0 && !p.endsWith('/')) out.add(path.join(workspaceRoot, p))
  return out
}

/**
 * Whether git tracks `abs` now, `abs` spelled as `gitSpeller` spells it: a
 * file committed or checked out since the arm is tracked though
 * `gitFiles` did not say so then. One spawn, so asked only where the
 * answer is rare to need.
 */
export function gitTracks(workspaceRoot: string, abs: string): boolean {
  try {
    const proc = Bun.spawnSync({
      cmd: [
        executablePath('git'),
        ...gitCaseArgs(workspaceRoot),
        'ls-files',
        '-z',
        '--cached',
        '--',
        `:(literal)${abs}`,
      ],
      env: gitEnv(),
      cwd: workspaceRoot,
      stdout: 'pipe',
      stderr: 'ignore',
    })
    return proc.exitCode === 0 && proc.stdout.length > 0
  } catch {
    return false
  }
}

export function isLink(abs: string): boolean {
  try {
    return fs.lstatSync(abs).isSymbolicLink()
  } catch {
    return false
  }
}

/** Git's index file's identity, `''` when there is none: a commit, checkout, stash or reset rewrites it. */
export function indexStamp(workspaceRoot: string): string {
  const index = repoFacts(workspaceRoot)?.indexFile
  if (index === undefined) return ''
  try {
    const st = fs.statSync(path.resolve(workspaceRoot, index))
    return `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`
  } catch {
    return ''
  }
}

/** Whether git wrote the index of `repo` since `start`: `indexStamp`, for a repository not known as the run began. */
export function indexWrittenSince(repo: string, start: number): boolean {
  const index = repoFacts(repo)?.indexFile
  if (index === undefined) return false
  const st = lstatOrAbsent(path.resolve(repo, index))
  return st !== undefined && st.ctimeMs >= start
}

/** Whether a git command holds the index: one is at work, or was killed at it. */
export function indexLocked(workspaceRoot: string): boolean {
  const index = repoFacts(workspaceRoot)?.indexFile
  return index !== undefined && fs.existsSync(`${path.resolve(workspaceRoot, index)}.lock`)
}
