// Two targets of one project on one output path. vx cleans a task's declared
// outputs before it runs and before a cache-hit restore, so the loader refuses
// two cached tasks whose outputs provably overlap, an edge between them or not
// under core's default `rules.exclusiveOutputs`. A workspace may turn the rule
// off, but the mapping never sees the workspace's rules, so it maps for the default and loads under either. strapi
// declares `build`, `build:code` and `build:types` all on `dist/**`, and
// twenty's `build:individual` writes into `build`'s `dist`; the refusal came at
// load time, after the migration had reported clean. The mapping resolves it:
// the task with a `^` edge keeps its cache (it is the one a dependant waits
// for), or the first declared when none has one; every other task whose outputs
// overlap a kept task's runs uncached, with a todo that names the keeper and
// the fix (its own output path). A written config keeps that; turbo() and nx()
// refuse the pair at `vx lock` instead (`refused-outputs.ts`, M 2027-01-01),
// from the clashes recorded here.
//
// The overlap question is core's own `outputsOverlap`, asked through the
// façade: a copy drifted from the loader and reported clean on a config core
// would not load.

import { statSync } from 'node:fs'
import { join } from 'node:path'
import {
  isLiteralPattern,
  outputCovers,
  outputTakenBack,
  outputsOverlap as coreOverlap,
  globTakenBack,
  type GeneratedTask,
} from '@vzn/vx'
import { relPosix } from './paths.js'
import type { TrackedKinds } from './tracked-outputs.js'

// vx cleans outputs before a run and restores them on a hit, so an output glob
// that covers the project's own package.json or vx.config would delete it. Core
// refuses the config file (config-schema's `ownFilesCovered`); the manifest it
// no longer guards (core keys no package file), but a mapped task still must
// not delete it. Turbo caches it: trpc's client build lists `package.json` (it
// rewrites `exports`), and the one task made core refuse the whole run. The
// façade does not export the check; tests/own-file-outputs.test.ts holds the
// config half of this copy to the loader in both directions.
const OWN_FILES = ['package.json', 'vx.config.ts', 'vx.config.mts', 'vx.config.js', 'vx.config.mjs']

/**
 * The `!` entries that take the project's own files back from `files`: each
 * own file a positive glob covers and no `!` already takes back. Taken back,
 * it is never cleaned, saved or restored, and core loads it.
 * `config` is the config file the mapped task will live beside, as core
 * checks it (null: none); absent, every spelling a user may add later.
 * sanity's builds output `*.js` (top-level shims) beside no vx.config.js.
 */
export function ownFileTakeBacks(files: readonly string[], config?: string | null): string[] {
  const own =
    config === undefined ? OWN_FILES : config === null ? ['package.json'] : ['package.json', config]
  const glob = (g: string) => new Bun.Glob(g.replace(/^(\.\/)+/, ''))
  const positive = files.filter((g) => !g.startsWith('!')).map(glob)
  const taken = files.filter((g) => g.startsWith('!')).map((g) => glob(g.slice(1)))
  return own
    .filter((f) => positive.some((g) => g.match(f)) && !taken.some((g) => g.match(f)))
    .map((f) => `!${f}`)
}

// Turbo and Nx never clean an output; vx cleans it before a run and a restore,
// so `**/*.d.ts` deleted a hand-written `src/env.d.ts` and an uncommitted edit
// to it was lost for good. A wildcard first segment can reach the sources, and
// a `!` beside it (medusa: `*/**` minus `!src/**`) takes back only what it
// names. typescript-eslint's Nx tests output `{projectRoot}/**/*.shot`, 3,656
// committed snapshots in one package, and nx() lacked the rule.

/**
 * The first positive output glob whose first segment is a wildcard. Two
 * shapes reach no source when `tracked` is known and says the project has
 * none of their kind, and are let through: one segment ending in a literal
 * extension no tracked file carries (n8n's `*.xml` junit reports, 143 test
 * tasks), and `**` followed by `/<dir>/**` where no tracked file sits
 * under a directory of that name (vercel/ai's builds, `dist` at any depth,
 * 69 of them). A third: a first segment with no `**` that names no tracked
 * top-level entry, and so reaches nothing tracked (tldraw's `dist-*`
 * directories, 35 builds). `*.ts` beside tracked TypeScript, that form over
 * `src`, or a bare `*` directory beside any tracked file is not.
 */
export function wildcardOutput(
  files: readonly string[],
  tracked?: TrackedKinds,
  /** Let a literal-tail glob through: it reaches only the committed files it names, which core keeps (`literalTailMatches`). */
  literalTail = false,
): string | undefined {
  return files.find(
    (o) =>
      !o.startsWith('!') &&
      !isLiteralPattern(o.split('/')[0] ?? '') &&
      !untrackedKind(o, tracked) &&
      !(literalTail && literalTailMatches(o, tracked) !== null),
  )
}

/**
 * The tracked files a wildcard-first glob with a literal rest can reach
 * (clerk's builds output `*\/package.json`, the subpath stubs it commits):
 * it reaches no other file, and core never cleans a committed one. Null for any other shape, or with `tracked` unknown.
 */
function literalTailMatches(glob: string, tracked?: TrackedKinds): string[] | null {
  if (tracked === undefined || glob.startsWith('!')) return null
  const segs = glob.replace(/^(\.\/)+/, '').split('/')
  const [first, ...rest] = segs
  if (first === undefined || rest.length === 0 || first.includes('**')) return null
  if (/[^A-Za-z0-9*?._@+-]/.test(first) || !rest.every((s) => isLiteralPattern(s) && s !== ''))
    return null
  const tail = `/${rest.join('/')}`
  const head = new Bun.Glob(first)
  return tracked.files.filter(
    (f) => f.endsWith(tail) && f.split('/').length === segs.length && head.match(f.split('/')[0]!),
  )
}

function untrackedKind(glob: string, tracked: TrackedKinds | undefined): boolean {
  if (tracked === undefined) return false
  const g = glob.replace(/^(\.\/)+/, '')
  const ext = /^[^/]*\.([A-Za-z0-9]+)$/.exec(g)?.[1]
  if (ext !== undefined) return !tracked.exts.has(ext.toLowerCase())
  const dir = /^\*\*\/([^*?[\]{}()!/]+)\/\*\*$/.exec(g)?.[1]
  if (dir !== undefined) return !tracked.dirs.has(dir)
  // Brackets, parens and `!` are left out: vx and Bun.Glob read them apart.
  const first = /^([^/[\]()!\\]+)\//.exec(g)?.[1]
  if (first === undefined || first.includes('**')) return false
  const matcher = new Bun.Glob(first)
  return ![...tracked.tops].some((top) => matcher.match(top))
}

export function wildcardTodo(glob: string): string {
  return (
    `output ${JSON.stringify(glob)}: a wildcard first segment reaches the sources, which ` +
    'vx cleans before every run — task runs uncached; declare the exact outputs in a ' +
    'vx.config to cache it'
  )
}

export function wildcardCleanTodo(glob: string): string {
  return (
    `output ${JSON.stringify(glob)}: vx cleans outputs before a run and a restore, so every ` +
    'untracked file this glob reaches is deleted; committed files are kept'
  )
}

const heads = new Map<string, readonly string[]>()

/** The names a glob's path opens with, up to its first wildcard; none where one is spelled unusually. */
function headOf(glob: string): readonly string[] {
  let head = heads.get(glob)
  if (head === undefined) {
    const all = glob.split('/')
    const end = all.findIndex((s) => !/^\w[\w.-]*$/.test(s))
    head = end === -1 ? all : all.slice(0, end)
    heads.set(glob, head)
  }
  return head
}

/**
 * Core's `outputsOverlap`, asked only of a pair whose leading names agree:
 * `reports/1.xml` beside `reports/2.xml` never meets. A task is asked about
 * every other of its package, so 200 with an output each took 40,000 matches
 * a package, and `vx lock` over five such 10 s.
 */
function outputsOverlap(a: string, b: string): boolean {
  const ha = headOf(a)
  const hb = headOf(b)
  const n = Math.min(ha.length, hb.length)
  for (let i = 0; i < n; i++) if (ha[i] !== hb[i]) return false
  return coreOverlap(a, b)
}

const TSBUILDINFO = /(?:^|\/)[^/]*tsbuildinfo[^/]*$/i
const isBuildInfo = (g: string): boolean => isLiteralPattern(g) && TSBUILDINFO.test(g)

interface Cached {
  index: number
  name: string
  files: string[]
  hasUpstreamEdge: boolean
  /** Globs of a sibling's this task's `!` entries take back (`separable`). */
  back: Set<string>
  /** Its own `!` entries, without the `!`. */
  neg: string[]
}

function cachedOutputs(t: GeneratedTask, index: number): Cached | null {
  const task = t.task
  if (task === null) return null
  const outputs = task['outputs'] as { files?: unknown } | undefined
  const files = outputs?.files
  if (!Array.isArray(files)) return null
  // Where a task's outputs might land is its positive globs, as core reads
  // them: a `!` compiled as a glob is true of every other path.
  const strings = files.filter((f): f is string => typeof f === 'string' && !f.startsWith('!'))
  if (strings.length === 0) return null
  const deps = task['dependsOn']
  const hasUpstreamEdge =
    Array.isArray(deps) && deps.some((d) => typeof d === 'string' && d.startsWith('^'))
  const neg = files
    .filter((f): f is string => typeof f === 'string' && f.startsWith('!'))
    .map((f) => f.slice(1))
  return { index, name: t.name, files: strings, hasUpstreamEdge, back: new Set(), neg }
}

/**
 * Can the keeper's `ga` give `gb`'s tree back? Only when one of the two is
 * a directory at any depth (`**\/dist`, `**\/dist/**`) and the other's
 * literal head names no such directory: they meet only where one tree
 * nests in the other, which neither task writes. solid's build outputs
 * `dist/**` and `**\/dist` beside types' `types/**` and `**\/types`; Turbo
 * caches both, and uncaching types made vx the slower of the two.
 */
const DIR_ANYWHERE = /^\*\*\/([^*?[\]{}()!/\\]+)(?:\/\*\*)?$/

const separable = (ga: string, gb: string): boolean => apart(ga, gb) || apart(gb, ga)

function apart(dir: string, other: string): boolean {
  const name = DIR_ANYWHERE.exec(dir)?.[1]
  if (name === undefined) return false
  const otherName = DIR_ANYWHERE.exec(other)?.[1]
  if (otherName !== undefined) return otherName !== name
  const head: string[] = []
  for (const seg of other.replace(/^(\.\/)+/, '').split('/')) {
    if (!isLiteralPattern(seg) || seg === '') break
    head.push(seg)
  }
  return head.length > 0 && !head.includes(name)
}

/**
 * Do `ga` and `gb` meet only at the root of a tree one of them declares?
 * Turbo's `dist-*\/**` also matches a file named `dist-*` (`zeroSegments`),
 * which met build-types' `*.tsbuildinfo` at a name like
 * `dist-x.tsbuildinfo` no tool writes: tldraw's 35 build-types ran
 * uncached. Both are one segment, and the tree's owner declares `X/**` too.
 */
function besideTree(
  a: Pick<Side, 'files'>,
  ga: string,
  b: Pick<Side, 'files'>,
  gb: string,
): boolean {
  const root = (c: Pick<Side, 'files'>, g: string) => c.files.includes(`${g}/**`)
  const named = (g: string) => !g.includes('/') && /[^*?]/.test(g)
  return ga !== gb && named(ga) && named(gb) && (root(a, ga) || root(b, gb))
}

/** Does `c`'s own `!` entry already take back the literal file `g`? */
function takenBack(c: Pick<Side, 'neg'>, g: string): boolean {
  return isLiteralPattern(g) && c.neg.some((n) => outputCovers(n, g))
}

/** Does keeper `k`'s `ga` still reach `gb` once its `!` entries are read? */
const hits = (k: Cached, ga: string, gb: string): boolean =>
  !k.back.has(gb) && outputsOverlap(ga, gb)

/** What a task that runs uncached writes, as its source config says: its vx task declares no outputs. */
export const uncachedOutputs = new WeakMap<object, Writes>()

/** Another task on a path of this one's, recorded as this one loses its cache over it. */
export interface Clash {
  readonly with: GeneratedTask
  readonly mine: string
  readonly theirs: string
  /** What the two globs are relative to. */
  readonly place: 'project' | 'workspace'
  /** What the task says instead, where the two are not refused. */
  readonly todo: string
}

/** Each task the passes below gave up an output of, with every task it met there. */
export const clashes = new WeakMap<GeneratedTask, Clash[]>()

/** Outputs the mapper added to a task's own: the adopted config never names them, so they refuse nothing. */
export const addedOutputs = new WeakMap<object, ReadonlySet<string>>()

function clashed(t: GeneratedTask, clash: Clash): void {
  const all = clashes.get(t)
  if (all === undefined) clashes.set(t, [clash])
  else all.push(clash)
}

interface Writes {
  readonly files: readonly string[]
  readonly workspaceFiles: readonly string[]
}

/**
 * Gives each uncached task its outputs that are committed files it also reads:
 * a formatter's sources, which vx lets it rewrite once declared and, with
 * `clean: false`, never clears. Its other outputs stay unsaid, as no cache holds
 * them, and one a cached task writes too is that task's. Last of the passes:
 * those before it take a task's `outputs` out of what others read.
 */
export function declareRewritten(
  root: string,
  projects: readonly { readonly dir: string; readonly tasks: readonly GeneratedTask[] }[],
  tracked: ((rel: string) => { readonly files: readonly string[] }) | undefined,
): void {
  if (tracked === undefined) return
  for (const { dir, tasks } of projects) {
    const rel = relPosix(root, dir)
    const kept = tasks.flatMap(({ task }) =>
      task?.['outputs'] === undefined ? [] : writesOf(task).files,
    )
    for (const { task } of tasks) {
      const exec = task?.['exec'] as { persistent?: unknown } | undefined
      const inputs = task?.['inputs'] as Record<string, unknown> | undefined
      const writes = task === null ? undefined : uncachedOutputs.get(task)
      if (exec === undefined || exec.persistent !== undefined || inputs === undefined) continue
      if (writes === undefined || task!['outputs'] !== undefined) continue
      const files = rewritten(writes.files, inputs['files'], () => tracked(rel).files).filter(
        (o) => o.startsWith('!') || !kept.some((k) => !k.startsWith('!') && coreOverlap(k, o)),
      )
      if (files.some((o) => !o.startsWith('!'))) task!['outputs'] = { files, clean: false }
    }
  }
}

/** The entries of `outputs` that name a file of `tracked()` the `inputs` name too, and each `!`. */
function rewritten(
  outputs: readonly string[],
  inputs: unknown,
  tracked: () => readonly string[],
): string[] {
  const named = Array.isArray(inputs) ? inputs.filter((g) => typeof g === 'string') : []
  const back = named.filter((g) => g.startsWith('!')).map((g) => g.slice(1))
  const reads = named.filter((g) => !g.startsWith('!'))
  const covered = (globs: readonly string[], f: string) => globs.some((g) => outputCovers(g, f))
  // Of an output its inputs name in part (`src/**` of `src/**/*.ts`) only that
  // part is a source: another task may read no more of it than these inputs hold.
  return outputs
    .flatMap((o) =>
      o.startsWith('!') || outputTakenBack(o, reads)
        ? [o]
        : reads.flatMap((g) =>
            outputTakenBack(g, [o])
              ? [g]
              : // Of `src/**` and `**/*.ts`: `src/**/*.ts`.
                o.endsWith('/**') && g.startsWith('**/')
                ? [`${o.slice(0, -3)}/${g}`]
                : [],
          ),
    )
    .filter(
      (o) =>
        o.startsWith('!') ||
        tracked().some((f) => outputCovers(o, f) && covered(reads, f) && !covered(back, f)),
    )
}

/** What `task` writes, cached (its `outputs`) or not (`uncachedOutputs`). */
function writesOf(task: Record<string, unknown>): Writes {
  const o = task['outputs'] as { files?: unknown; workspaceFiles?: unknown } | undefined
  const strings = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((g): g is string => typeof g === 'string') : []
  return o === undefined
    ? (uncachedOutputs.get(task) ?? { files: [], workspaceFiles: [] })
    : { files: strings(o.files), workspaceFiles: strings(o.workspaceFiles) }
}

/**
 * A cached task that finishes a tree a task before it wrote (ngrx's `build`
 * after `build-package`, both `dist`): vx clears its outputs before it runs,
 * so it built without that work, green, and saved the rest. It runs uncached
 * with no outputs, and clears nothing.
 */
function keepEarlierWork(tasks: GeneratedTask[]): void {
  const cached = tasks.map((t) => t.task?.['cache'] !== undefined)
  tasks.forEach((t, i) => {
    if (t.task === null || t.task['cache'] === undefined) return
    const mine = writesOf(t.task)
    let todo: string | undefined
    const before = below(tasks, i)
    for (const j of before) {
      const earlier = tasks[j]!
      if (j === i || earlier.task === null) continue
      const theirs = writesOf(earlier.task)
      const own = clash(theirs.files, mine.files)
      const pair = own ?? clash(theirs.workspaceFiles, mine.workspaceFiles)
      if (pair === undefined) continue
      todo ??=
        `declares the output ${sharing(pair[1], pair[0], JSON.stringify(earlier.name))} and runs after it — ` +
        "vx clears a task's outputs before it runs, which would delete that task's work, so this " +
        'one runs uncached and declares none. Give it its own output path to cache it.'
      break
    }
    if (todo === undefined) return
    for (const [j, other] of tasks.entries()) {
      if (j === i || other.task === null || (!cached[j] && !before.has(j))) continue
      const theirs = writesOf(other.task)
      const inProject = met(side(mine.files, added(t)), side(theirs.files, added(other)))
      const pair =
        inProject ??
        met(side(mine.workspaceFiles, added(t)), side(theirs.workspaceFiles, added(other)))
      if (pair === undefined) continue
      const place = inProject === undefined ? 'workspace' : 'project'
      clashed(t, { with: other, mine: pair[0], theirs: pair[1], place, todo })
    }
    uncache(t.task)
    t.todos.push(todo)
  })
}

/** The first of `theirs` that `mine` also writes, with the glob of `mine` that does; a `!` of either gives a path to the other. */
function clash(theirs: readonly string[], mine: readonly string[]): [string, string] | undefined {
  const takenBack = (globs: readonly string[], g: string) =>
    globs.some((n) => n.startsWith('!') && outputCovers(n.slice(1), g)) ||
    outputTakenBack(g, negative(globs))
  const own = { files: positive(mine) }
  const other = { files: positive(theirs) }
  for (const ga of other.files) {
    if (takenBack(mine, ga) || isBuildInfo(ga)) continue
    for (const gb of own.files)
      if (
        !isBuildInfo(gb) &&
        outputsOverlap(ga, gb) &&
        !takenBack(theirs, gb) &&
        !separable(ga, gb) &&
        !besideTree(other, ga, own, gb)
      )
        return [ga, gb]
  }
  return undefined
}

/** One task's outputs as a pair is judged, all relative to one directory. */
interface Side {
  readonly files: readonly string[]
  /** Its own `!` entries, without the `!`. */
  readonly neg: readonly string[]
  /** The outputs the mapper added (`addedOutputs`). */
  readonly added: ReadonlySet<string>
}

const NONE: ReadonlySet<string> = new Set()
const added = (t: GeneratedTask): ReadonlySet<string> =>
  (t.task === null ? undefined : addedOutputs.get(t.task)) ?? NONE
const side = (globs: readonly string[], own: ReadonlySet<string>): Side => ({
  files: positive(globs),
  neg: negative(globs),
  added: own,
})

/**
 * The output `c` and `o` both write, as `[c's, o's]`; one glob they share
 * first. None where core finds none: medusa's `build` takes `codegen`'s
 * `src/gen/**` back with its own `!src/**`.
 */
function met(c: Side, o: Side): [string, string] | undefined {
  const pairs = c.files.flatMap((gc) =>
    o.files
      .filter(
        (go) =>
          outputsOverlap(go, gc) &&
          !c.added.has(gc) &&
          !o.added.has(go) &&
          !separable(go, gc) &&
          !besideTree(o, go, c, gc) &&
          !takenBack(c, go) &&
          !takenBack(o, gc) &&
          !outputTakenBack(go, c.neg) &&
          !outputTakenBack(gc, o.neg),
      )
      .map((go): [string, string] => [gc, go]),
  )
  return pairs.find(([gc, go]) => gc === go) ?? pairs[0]
}

/**
 * Uncache every task whose declared outputs overlap a keeper's, in place,
 * and return the tasks. Deterministic: keepers are chosen in declaration
 * order, so the same graph maps the same way every run.
 */
export function resolveSharedOutputs(tasks: GeneratedTask[]): GeneratedTask[] {
  keepEarlierWork(tasks)
  const cached: Cached[] = []
  tasks.forEach((t, i) => {
    const c = cachedOutputs(t, i)
    if (c !== null) cached.push(c)
  })
  const dropped = new Set<number>()
  for (const a of cached) {
    if (dropped.has(a.index)) continue
    const group = cached.filter(
      (b) =>
        b !== a &&
        !dropped.has(b.index) &&
        a.files.some((ga) => b.files.some((gb) => outputsOverlap(ga, gb))),
    )
    if (group.length === 0) continue
    const all = [a, ...group]
    // `build` is the product Turbo and Nx repos run: typescript-eslint's
    // typecheck (with `^typecheck`) writes declarations into build's dist, and
    // keeping typecheck left every build uncached (Growth parity).
    const keeper =
      all.find((c) => c.name === 'build') ?? all.find((c) => c.hasUpstreamEdge) ?? all[0]!
    const kept: Cached[] = [keeper]
    const say = (c: Cached, todo: string): void => {
      const t = tasks[c.index]!
      t.todos.push(todo)
      // Every other task, kept or not: the one this gave way to may be declared in a vx.config.
      for (const o of cached) {
        if (o === c) continue
        const other = tasks[o.index]!
        const pair = met({ ...c, added: added(t) }, { ...o, added: added(other) })
        if (pair === undefined) continue
        clashed(t, { with: other, mine: pair[0], theirs: pair[1], place: 'project', todo })
      }
    }
    for (const c of all) {
      if (c === keeper) continue
      const clash = kept.find((k) => c.files.some((gb) => k.files.some((ga) => hits(k, ga, gb))))
      if (clash === undefined) {
        kept.push(c)
        continue
      }
      const t = tasks[c.index]!
      const pairs = kept.flatMap((k) =>
        c.files.flatMap((gb) =>
          k.files.filter((ga) => hits(k, ga, gb)).map((ga) => ({ k, ga, gb })),
        ),
      )
      const apartOrOwn = (p: { k: Cached; ga: string; gb: string }) =>
        separable(p.ga, p.gb) ||
        besideTree(p.k, p.ga, c, p.gb) ||
        takenBack(c, p.ga) ||
        takenBack(p.k, p.gb)
      if (pairs.every(apartOrOwn)) {
        for (const { k, ga, gb } of pairs) {
          // The sibling's own `!` already gives the file back (with-tailwind's
          // components `!dist/**/*.css` beside styles' `dist/index.css`):
          // core reads only the literal take-back, so it is spelled out.
          const [owner, glob] = takenBack(c, ga) ? [c, ga] : [k, gb]
          if (owner.back.has(glob)) continue
          owner.back.add(glob)
          ;(tasks[owner.index]!.task!['outputs'] as { files: string[] }).files.push(`!${glob}`)
        }
        kept.push(c)
        continue
      }
      // tsc's incremental state is no product: create-t3-turbo's build and
      // typecheck both output `.cache/tsbuildinfo.json`, and typecheck ran
      // uncached on every first run (Growth funnel F8). Left to the keeper,
      // it costs a task that emits nothing else nothing to cache. A task
      // that emits more stays uncached: `tsc --incremental` skips a file
      // the keeper's tsbuildinfo calls built, missing or not, so its save
      // could be a partial dist.
      const sharedFiles = c.files.filter((gb) =>
        kept.some((k) => k.files.some((ga) => hits(k, ga, gb))),
      )
      if (sharedFiles.length === c.files.length && sharedFiles.every(isBuildInfo)) {
        // Dropped from the outputs, so said: a hit restores no tsc state.
        say(
          c,
          `declares the output ${sharing(sharedFiles[0]!, sharedFiles[0]!, JSON.stringify(clash.name))} — ` +
            "one path belongs to one cached task in vx, so it is dropped from this task's outputs " +
            'and a hit restores no tsc state here; point its tsBuildInfoFile elsewhere to keep it',
        )
        c.files = c.files.filter((g) => !sharedFiles.includes(g))
        const outputs = t.task!['outputs'] as { files: string[] }
        outputs.files = outputs.files.filter((g) => !sharedFiles.includes(g))
        kept.push(c)
        continue
      }
      dropped.add(c.index)
      const shared = c.files.find((gb) => clash.files.some((ga) => hits(clash, ga, gb)))!
      const theirs = clash.files.find((ga) => hits(clash, ga, shared))!
      say(
        c,
        `declares the output ${sharing(shared, theirs, JSON.stringify(clash.name))} — ` +
          "vx cleans a task's outputs before it runs and before a restore, so two " +
          "cached tasks on one path would delete each other's work; this one runs uncached. " +
          'Give it its own output path to cache it.',
      )
      uncache(t.task!)
    }
  }
  return tasks
}

/** `"<mine>" that <owner> also declares`, or both globs when they only overlap. */
function sharing(mine: string, theirs: string, owner: string): string {
  return mine === theirs
    ? `${JSON.stringify(mine)} that ${owner} also declares`
    : `${JSON.stringify(mine)}, which overlaps the output ${JSON.stringify(theirs)} that ${owner} declares`
}

/**
 * Two globs can match one path only when one's literal prefix is a
 * directory of the other's (`packages/*\/dist/**` and `packages/a/dist/**`),
 * so an indexed glob is a candidate only along its prefix's chain. Every
 * pair was compared: 1,000 packages' builds and tests took 9 s to map.
 * `candidates` is a superset of the indexed entries a glob can overlap.
 */
function prefixIndex(): {
  index: (i: number, globs: readonly string[]) => void
  candidates: (globs: readonly string[]) => number[]
} {
  const at = new Map<string, number[]>()
  const under = new Map<string, number[]>()
  const chain = (g: string): string[] => {
    const segs: string[] = []
    for (const seg of g.split('/')) {
      if (/[*?{}[\]()!]/.test(seg)) break
      segs.push(seg)
    }
    return segs.map((_, i) => segs.slice(0, i + 1).join('/'))
  }
  return {
    index(i, globs) {
      for (const g of globs) {
        const c = chain(g)
        const push = (m: Map<string, number[]>, k: string) => {
          const list = m.get(k)
          if (list === undefined) m.set(k, [i])
          else if (list.at(-1) !== i) list.push(i)
        }
        push(at, c.at(-1) ?? '')
        for (const k of ['', ...c]) push(under, k)
      }
    },
    candidates(globs) {
      const found = new Set<number>()
      for (const g of globs) {
        const c = chain(g)
        for (const k of ['', ...c]) for (const i of at.get(k) ?? []) found.add(i)
        for (const i of under.get(c.at(-1) ?? '') ?? []) found.add(i)
      }
      return [...found].sort((a, b) => a - b)
    },
  }
}

/**
 * A no-op task (`cache`, no `exec`: the `inputs:<name>` twins, Turbo's
 * transit nodes) runs nothing, so core lets its key read what a task
 * writes (`detectInputOverlaps` exempts it). Uncaching one left `{}`, a
 * task core refuses, and every verb failed.
 */
export const isKeyedGroup = (t: { readonly task: Record<string, unknown> | null }): boolean =>
  t.task !== null && t.task['exec'] === undefined && t.task['inputs'] !== undefined

/**
 * A task whose key cannot be complete: no cache and no key, so it runs
 * every time and every dependant misses (core's keyless task). Uncached
 * alone, its incomplete key still let a dependant hit stale.
 */
export function unkey(task: Record<string, unknown>): void {
  uncache(task)
  delete task['inputs']
  // A no-op left with neither inputs nor edges is no task: a group of none.
  if (task['exec'] === undefined && task['dependsOn'] === undefined) task['dependsOn'] = []
}

/** No cache: `outputs` and `inputs.stability` go with it, as they mean nothing without. */
export function uncache(task: Record<string, unknown>): void {
  if (task['outputs'] !== undefined) uncachedOutputs.set(task, writesOf(task))
  delete task['cache']
  delete task['outputs']
  const inputs = task['inputs'] as Record<string, unknown> | undefined
  if (inputs !== undefined) delete inputs['stability']
}

/** A task's `inputs` block, when it has one with a `files` list. */
function inputsOf(t: GeneratedTask): { files: string[]; workspaceFiles?: unknown } | undefined {
  const inputs = t.task?.['inputs'] as { files?: unknown } | undefined
  return Array.isArray(inputs?.files)
    ? (inputs as { files: string[]; workspaceFiles?: unknown })
    : undefined
}

/**
 * Core refuses a task whose inputs can match another task's declared
 * outputs (`vx lock`, always): such a key
 * reads what a producer writes this run and cannot be known before it ran.
 * Turbo and Nx default a task's inputs to every file of its package
 * (`**\/*`), which matches a sibling build's `dist`. Each overlapping
 * output is taken back with a `!` entry, in place: Turbo and Nx hash the
 * files git tracks, and a build's outputs are not, so the adopted tool
 * never keyed them either. A literal input another task writes cannot be
 * taken back (core refuses a `!` over a literal input), so that task runs
 * uncached with a todo. Under `walksGlobs` (Turbo) so does a glob that
 * names the output's place (`gen/**` beside a `gen` writing `gen/**`)
 * when no `dependsOn` path reaches the writer: Turbo walks an explicit
 * glob on disk, and with no edge the writer's key does not reach the
 * reader's either, so taken back it replayed the old output. A glob led
 * by `**` walks the whole package, as the default does, and keeps the
 * `!`. Nx hashes no gitignored file, and its mapper drops an input under
 * an untracked output before this pass. A reader whose `!` hides a
 * committed file is the tracked pass's (`spareTrackedOutputs`).
 *
 * `outputsOverlap` reads a literal as a folder an output may write in, so
 * `tsconfig.json` met a `**\/dist` output (langchainjs' google package,
 * 12-05). A literal that is a file in `dir` is read only when the output
 * covers the file itself.
 */
export function excludeSiblingOutputs(
  tasks: GeneratedTask[],
  walksGlobs = false,
  dir?: string,
): GeneratedTask[] {
  const writers = tasks.flatMap((t, index) => {
    const c = cachedOutputs(t, index)
    return c === null ? [] : [c]
  })
  if (writers.length === 0) return tasks
  tasks.forEach((t, index) => {
    const inputs = inputsOf(t)
    if (inputs === undefined) return
    // Kept beside the list, which grows by one `!` per writer.
    let selects = positive(inputs.files)
    const listed = new Set(inputs.files)
    for (const w of writers) {
      if (w.index === index) continue
      for (const out of w.files) {
        if (listed.has(`!${out}`)) continue
        const read = selects.filter(
          (g) =>
            outputsOverlap(g, out) &&
            (!isLiteralPattern(g) || !isFile(dir, g) || outputCovers(out, g)),
        )
        if (read.length === 0) continue
        const literal = read.find((g) => isLiteralPattern(g))
        if (literal !== undefined && isKeyedGroup(t)) continue
        if (literal !== undefined) {
          unkey(t.task!)
          t.todos.push(
            `reads ${JSON.stringify(literal)}, which ${JSON.stringify(w.name)} writes — vx keys a ` +
              'task only on files no other task writes, so it runs uncached; read the source ' +
              'instead in a vx.config to cache it',
          )
          return
        }
        const named = walksGlobs
          ? read.find((g) => !g.replace(/^(\.\/)+/, '').startsWith('**'))
          : undefined
        if (named !== undefined && !isKeyedGroup(t) && !reaches(tasks, index, w.index)) {
          unkey(t.task!)
          t.todos.push(noEdgeTodo(named, w.name))
          return
        }
        // A glob wholly inside the output of a task `dependsOn` reaches
        // (Turbo's jit `out/**`, supabase's kb) goes rather than meet a `!`
        // that cancels it, which `vx lock` refuses: the writer's key already
        // folds into this one.
        // a no-op runs nothing, so core lets it read the output, as it does
        // a literal above. With no edge a `!` would cancel the glob, a `!`
        // the user never wrote that `vx lock` refuses (Nx, an output git
        // does not ignore): the reader runs uncached.
        const inside = selects.filter((g) => globTakenBack(g, [out]) !== null)
        // `{src,dist}/**` beside `dist/**`: dropped whole, src left the key.
        const part = inside.find((g) => globTakenBack(g, [out]) === 'part')
        const reached = reaches(tasks, index, w.index)
        if (inside.length > 0 && isKeyedGroup(t) && (part !== undefined || !reached)) continue
        if (part !== undefined) {
          unkey(t.task!)
          t.todos.push(
            `reads ${JSON.stringify(part)}, part of which ${JSON.stringify(w.name)} writes — vx keys ` +
              'a task only on files no other task writes, so it runs uncached; split the glob ' +
              'in a vx.config to cache it',
          )
          return
        }
        if (inside.length > 0 && !reached) {
          unkey(t.task!)
          t.todos.push(noEdgeTodo(inside[0]!, w.name))
          return
        }
        if (inside.length > 0) {
          inputs.files = inputs.files.filter((g) => !inside.includes(g))
          selects = positive(inputs.files)
          // Its `!` entries alone select nothing, which `vx lock` refuses.
          if (selects.length === 0) inputs.files = []
          // A no-op with nothing left to key is a group: its dependsOn.
          const rest = inputs as Record<string, unknown>
          const material = ['workspaceFiles', 'env', 'runtime', 'workspaceRuntime']
          if (
            isKeyedGroup(t) &&
            inputs.files.length === 0 &&
            material.every((f) => !Array.isArray(rest[f]) || (rest[f] as unknown[]).length === 0)
          )
            unkey(t.task!)
        }
        if (selects.length > 0) {
          inputs.files.push(`!${out}`)
          listed.add(`!${out}`)
        }
      }
    }
  })
  return tasks
}

function noEdgeTodo(glob: string, writer: string): string {
  return (
    `reads ${JSON.stringify(glob)}, which ${JSON.stringify(writer)} writes and no ` +
    'dependsOn reaches — vx keys a task only on files no other task writes, so it runs ' +
    'uncached; add the edge or read the source instead in a vx.config to cache it'
  )
}

/** Is project-relative `path` a file in `dir`? */
function isFile(dir: string | undefined, path: string): boolean {
  if (dir === undefined) return false
  try {
    return statSync(join(dir, path)).isFile()
  } catch {
    return false
  }
}

/** Does a same-project `dependsOn` path lead from task `from` to task `to`? */
const reaches = (tasks: readonly GeneratedTask[], from: number, to: number): boolean =>
  below(tasks, from).has(to)

/** Each list's tasks by name: asked per pair of tasks, so built once per list. */
const indexOf = new WeakMap<readonly GeneratedTask[], ReadonlyMap<string, number>>()

/** Every task a same-project `dependsOn` path leads to from task `from`. */
function below(tasks: readonly GeneratedTask[], from: number): Set<number> {
  let byName = indexOf.get(tasks)
  if (byName === undefined) {
    byName = new Map(tasks.map((t, i) => [t.name, i]))
    indexOf.set(tasks, byName)
  }
  const seen = new Set<number>()
  const queue = [from]
  for (let i = queue.pop(); i !== undefined; i = queue.pop()) {
    const deps = tasks[i]!.task?.['dependsOn']
    if (!Array.isArray(deps)) continue
    for (const d of deps) {
      const next = typeof d === 'string' ? byName.get(d) : undefined
      if (next !== undefined && !seen.has(next)) {
        seen.add(next)
        queue.push(next)
      }
    }
  }
  return seen
}

const positive = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((f): f is string => typeof f === 'string' && !f.startsWith('!')) : []

const negative = (v: unknown): string[] =>
  Array.isArray(v)
    ? v
        .filter((f): f is string => typeof f === 'string' && f.startsWith('!'))
        .map((f) => f.slice(1))
    : []

/** A project-relative glob at its workspace path. */
function atWorkspace(rel: string, g: string): string {
  const bare = g.replace(/^(\.\/)+/, '')
  return rel === '' ? bare : `${rel}/${bare}`
}

/**
 * The same across projects, for workspace outputs: cal.com's shared
 * `post-install` writes `../../node_modules/@prisma/client/**` from every
 * package that has the script, one workspace path, and core refused the
 * whole run over the first pair (two projects' outputs on one path with
 * no edge between them). A project's own outputs take part at their
 * workspace path: typescript-eslint's root project caches `dist` and every
 * package's typecheck `dist/packages/<name>`, and core refused the run
 * over the nesting. Keepers are the first in project and task order;
 * every later task on a kept path runs uncached, with a todo, edge or not,
 * as core refuses the pair either way.
 */
export function resolveSharedWorkspaceOutputs(
  root: string,
  projects: readonly {
    readonly name: string
    readonly dir: string
    readonly tasks: GeneratedTask[]
  }[],
): void {
  interface Entry {
    readonly id: string
    readonly project: string
    readonly task: GeneratedTask
    readonly ws: Side
    readonly own: Side
  }
  const kept: Entry[] = []
  const all: Entry[] = []
  const lost: { readonly entry: Entry; readonly todo: string }[] = []
  const keepers = prefixIndex()
  const every = prefixIndex()
  const globs = (e: Entry) => [...e.ws.files, ...e.own.files]
  for (const p of projects) {
    const rel = relPosix(root, p.dir)
    for (const t of p.tasks) {
      if (t.task === null) continue
      // A task the passes above left uncached still writes what it did.
      const gone = clashes.get(t)?.[0]?.todo
      if (gone === undefined && t.task['outputs'] === undefined) continue
      const writes = writesOf(t.task)
      const at = (g: string) =>
        g.startsWith('!') ? `!${atWorkspace(rel, g.slice(1))}` : atWorkspace(rel, g)
      const mine = writes.files.map(at)
      const extra = new Set([...added(t)].map(at))
      // A `!` of either list takes back from both.
      const neg = negative([...writes.workspaceFiles, ...mine])
      const entry: Entry = {
        id: `${p.name}#${t.name}`,
        project: p.name,
        task: t,
        ws: { files: positive(writes.workspaceFiles), neg, added: extra },
        own: { files: positive(mine), neg, added: extra },
      }
      if (globs(entry).length === 0) continue
      every.index(all.length, globs(entry))
      all.push(entry)
      if (t.task['outputs'] === undefined) {
        lost.push({ entry, todo: gone! })
        continue
      }
      let todo: string | undefined
      for (const i of keepers.candidates(globs(entry))) {
        const k = kept[i]!
        for (const [a, b] of pools(entry, k)) {
          const shared = a.files.find((g) => b.files.some((h) => outputsOverlap(h, g)))
          if (shared === undefined) continue
          const theirs = b.files.find((h) => outputsOverlap(h, shared))!
          todo ??=
            `declares the workspace output ${sharing(shared, theirs, k.id)} — ` +
            "vx cleans a task's outputs before it runs and before a restore, so two cached tasks " +
            "on one path would delete each other's work; this one runs uncached. Give it its own " +
            'output path to cache it.'
        }
      }
      if (todo === undefined) {
        keepers.index(kept.length, globs(entry))
        kept.push(entry)
        continue
      }
      uncache(t.task)
      t.todos.push(todo)
      lost.push({ entry, todo })
    }
  }
  for (const { entry, todo } of lost)
    for (const i of every.candidates(globs(entry))) {
      const other = all[i]!
      if (other === entry) continue
      for (const [a, b] of pools(entry, other)) {
        const pair = met(a, b)
        if (pair === undefined) continue
        const [mine, theirs] = pair
        clashed(entry.task, { with: other.task, mine, theirs, place: 'workspace', todo })
        break
      }
    }
}

/** The lists of two tasks that can meet here: two own outputs of one project are `resolveSharedOutputs`'. */
function pools<T extends { readonly project: string; readonly ws: Side; readonly own: Side }>(
  a: T,
  b: T,
): [Side, Side][] {
  const same = a.project === b.project
  return [
    [a.ws, b.ws],
    [a.ws, b.own],
    [a.own, b.ws],
    ...(same ? [] : [[a.own, b.own] as [Side, Side]]),
  ]
}

/**
 * `excludeSiblingOutputs` for root-anchored `inputs.workspaceFiles`: every
 * other task's `outputs.workspaceFiles`, and its `outputs.files` at their
 * workspace path, is taken back from a reader's workspace inputs (Turbo's
 * `globalDependencies` and `$TURBO_ROOT$` entries, Nx's `{workspaceRoot}`
 * filesets). Run after `resolveSharedWorkspaceOutputs`, over what stays cached.
 * A project's own `inputs.files` meets every other task's
 * `outputs.workspaceFiles` the same way, at its workspace path: such an output
 * lands in any project, and core refuses the reader.
 */
export function excludeWorkspaceOutputs(
  root: string,
  projects: readonly {
    readonly name: string
    readonly dir: string
    readonly tasks: GeneratedTask[]
  }[],
  /** The globs an opaque entry stands for (`vx-migrate`'s `...globalInputs` spread). */
  expand: (entry: unknown) => readonly string[] = () => [],
): void {
  const writers: { task: GeneratedTask; id: string; globs: string[]; ws: string[] }[] = []
  const { index, candidates } = prefixIndex()
  for (const p of projects) {
    const rel = relPosix(root, p.dir)
    for (const t of p.tasks) {
      const outputs = t.task?.['outputs'] as
        | { files?: unknown; workspaceFiles?: unknown }
        | undefined
      const ws = positive(outputs?.workspaceFiles)
      const globs = [...ws, ...positive(outputs?.files).map((g) => atWorkspace(rel, g))]
      if (globs.length === 0) continue
      index(writers.length, globs)
      writers.push({ task: t, id: `${p.name}#${t.name}`, globs, ws })
    }
  }
  if (writers.length === 0) return
  // Asked once per list: every task shares Turbo's `globalDependencies`, and
  // `.env*` may name any output's folder, so per task it was the square.
  const met = new Map<string, readonly { w: (typeof writers)[number]; outs: string[] }[]>()
  const meeting = (reads: readonly string[]) => {
    const key = reads.join('\0')
    let found = met.get(key)
    if (found === undefined) {
      found = candidates(reads).flatMap((i) => {
        const w = writers[i]!
        const outs = w.globs.filter((out) => reads.some((g) => outputsOverlap(g, out)))
        return outs.length === 0 ? [] : [{ w, outs }]
      })
      met.set(key, found)
    }
    return found
  }
  for (const p of projects) {
    for (const t of p.tasks) {
      const inputs = t.task?.['inputs'] as { workspaceFiles?: unknown } | undefined
      if (inputs === undefined || !Array.isArray(inputs.workspaceFiles)) continue
      const files = inputs.workspaceFiles as string[]
      const reads = positive(files.flatMap((f) => (typeof f === 'string' ? [f] : expand(f))))
      if (reads.length === 0) continue
      const listed = new Set(files)
      for (const { w, outs } of meeting(reads)) {
        if (w.task === t) continue
        for (const out of outs) {
          if (listed.has(`!${out}`)) continue
          const read = reads.filter((g) => outputsOverlap(g, out))
          // A glob wholly inside the output is a literal here: its `!` would
          // cancel it, which `vx lock` refuses.
          const literal =
            read.find((g) => isLiteralPattern(g)) ??
            read.find((g) => globTakenBack(g, [out]) !== null)
          if (literal !== undefined && isKeyedGroup(t)) continue
          if (literal !== undefined) {
            unkey(t.task!)
            t.todos.push(
              `reads ${JSON.stringify(literal)}, which ${w.id} writes — vx keys a task only on ` +
                'files no other task writes, so it runs uncached; read the source instead in a ' +
                'vx.config to cache it',
            )
            break
          }
          files.push(`!${out}`)
          listed.add(`!${out}`)
        }
        if (t.task?.['inputs'] === undefined) break
      }
    }
  }
  for (const p of projects) {
    const rel = relPosix(root, p.dir)
    const at = rel === '' ? '' : `${rel}/`
    for (const t of p.tasks) {
      const files = inputsOf(t)?.files
      if (files === undefined) continue
      const reads = positive(files).map((g) => atWorkspace(rel, g))
      if (reads.length === 0) continue
      for (const i of candidates(reads)) {
        const w = writers[i]!
        if (w.task === t) continue
        for (const out of w.ws) {
          const back = `!${out.slice(at.length)}`
          if (out.startsWith(at) && files.includes(back)) continue
          const read = reads.filter((g) => outputsOverlap(g, out))
          if (read.length === 0) continue
          // An output that reaches in from above (`**/gen/**`) has no
          // project-relative `!` that takes it back.
          const literal = out.startsWith(at)
            ? (read.find((g) => isLiteralPattern(g)) ??
              read.find((g) => globTakenBack(g, [out]) !== null))
            : read[0]
          if (literal !== undefined && isKeyedGroup(t)) continue
          if (literal !== undefined) {
            unkey(t.task!)
            t.todos.push(
              `reads ${JSON.stringify(literal.slice(at.length))}, which ${w.id} writes — vx keys ` +
                'a task only on files no other task writes, so it runs uncached; read the ' +
                'source instead in a vx.config to cache it',
            )
            break
          }
          files.push(back)
        }
        if (t.task?.['inputs'] === undefined) break
      }
    }
  }
}

/**
 * Drops each input every file of which lies in one of the task's own literal
 * outputs (`lib`, `dist/**`), under either base: vx cleans the outputs before
 * the task runs, so core refuses such an input, and that refused the whole
 * `vx lock`. With any `!` output, nothing is dropped. Returns the
 * TODOs; `pkgDir` is `''` for the root.
 */
export function dropOwnOutputInputs(
  task: Record<string, unknown>,
  pkgDir: string,
  tool: string,
): string[] {
  const inputs = task['inputs'] as Record<string, unknown> | undefined
  const outputs = task['outputs'] as Record<string, unknown> | undefined
  if (inputs === undefined || outputs === undefined) return []
  const at = (rel: string): string => (pkgDir === '' ? rel : `${pkgDir}/${rel}`)
  const strings = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((g): g is string => typeof g === 'string') : []
  const outs = [
    ...strings(outputs['files']).map((g) => (g.startsWith('!') ? `!${at(g.slice(1))}` : at(g))),
    ...strings(outputs['workspaceFiles']),
  ]
  if (outs.some((g) => g.startsWith('!'))) return []
  const roots = outs.map((g) => g.replace(/\/\*\*(\/\*)?$/, '')).filter((r) => !/[*?[\]{}]/.test(r))
  if (roots.length === 0) return []
  const todos: string[] = []
  for (const [field, toRoot] of [
    ['files', at],
    ['workspaceFiles', (g: string) => g],
  ] as const) {
    const list = inputs[field]
    if (!Array.isArray(list)) continue
    const kept = list.filter((g) => {
      if (typeof g !== 'string' || g.startsWith('!')) return true
      const r = roots.find((o) => inside(staticPrefix(toRoot(g)), o))
      if (r === undefined) return true
      const own = pkgDir !== '' && r.startsWith(`${pkgDir}/`) ? r.slice(pkgDir.length + 1) : r
      todos.push(
        `input ${JSON.stringify(g)} lies inside this task’s own output ${own} — dropped: ` +
          `vx cleans the outputs before the task runs, where ${tool} hashes the last run’s files`,
      )
      return false
    })
    inputs[field] = kept.some((g) => typeof g !== 'string' || !g.startsWith('!')) ? kept : []
  }
  if (Array.isArray(inputs['workspaceFiles']) && inputs['workspaceFiles'].length === 0)
    delete inputs['workspaceFiles']
  return todos
}

/** The literal directories a glob starts with: `lib/*.d.ts` is `lib`, `**` is ''. */
function staticPrefix(glob: string): string {
  const segs = glob.split('/')
  const at = segs.findIndex((s) => /[*?[\]{}]/.test(s))
  return (at === -1 ? segs : segs.slice(0, at)).join('/')
}

const inside = (p: string, dir: string): boolean => p === dir || p.startsWith(`${dir}/`)
