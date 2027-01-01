// Whether git ignores everything an output glob can write: a key reads only
// what git lists, so such an output never reaches a reader's key. Asked of git,
// never read from a `.gitignore`: git alone knows every rule source (nested
// files, `info/exclude`, `core.excludesFile`) and that a directory holding a
// tracked file is not ignored.

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { gitEnv } from './hide-env.js'
import {
  jsString,
  anyTaskGlob,
  braceAlternatives,
  fixedStart,
  GLOB_WILDCARDS,
  isLiteralPattern,
  literalPath,
  normalizeGlob,
  relPosix,
} from './paths.js'
import { lstatOrAbsent } from './real-path.js'
import { executablePath } from './which.js'

/** A directory name no ignore rule names, standing for one a task may create. */
const FRESH = '__vx_probe__'

/** What git is asked for one brace alternative of an output glob: see `probesOne`. */
interface IgnoreProbe {
  paths: string[]
  deep: boolean
  dir: string
  rules?: string[]
  /** Names one path outright, which a task may make a folder (`probePaths`). */
  literal?: true
}

/**
 * The probes of each brace alternative of a root-relative output glob, as of
 * one glob each: `{dist,types}/**` is ignored whole when `dist/**` and
 * `types/**` are. Null when any alternative has none.
 */
export function ignoreProbes(glob: string): IgnoreProbe[] | null {
  const out: IgnoreProbe[] = []
  for (const alt of braceAlternatives(glob)) {
    const ask = probesOne(alt)
    if (ask === null) return null
    out.push(ask)
  }
  return out
}

/**
 * The paths `vx lock` asks git about for `asks` under `root`. An output named
 * outright (`dist`) and not there is asked as a folder too: git cannot know
 * it is one, so a rule `dist/` ignored it on the machine that had
 * built and not in a fresh clone. A run asks no such thing: the task may write
 * a file there, and a key that waits is right either way.
 */
export function probePaths(asks: readonly IgnoreProbe[], root: string): string[] {
  return asks.flatMap((ask) =>
    ask.literal === true && isAbsent(path.join(root, ask.dir))
      ? [...ask.paths, `${ask.dir}/`]
      : ask.paths,
  )
}

/** Nothing there yet. A folder there git sees for itself, and past a link it refuses every path asked with it. */
function isAbsent(abs: string): boolean {
  try {
    return lstatOrAbsent(abs) === undefined
  } catch {
    return false
  }
}

/**
 * The paths git is asked about for a root-relative output glob: when git
 * ignores each, it ignores every untracked path the glob can match. `deep`:
 * the glob reaches below them (a `dist` at any depth is asked as `dist/` and
 * a fresh `__vx_probe__/dist/`), so a listed file it matches must be looked
 * for too (a tracked one, or one a `!` rule takes back). A glob with no
 * literal directory whose one wildcard part is a name of `*` and `?` (`*.tgz`,
 * at the root or at any depth) is asked as a fresh name it matches, and holds only when
 * the rule git names for each probe is one of `rules`: the name pattern
 * itself matches every name the glob does, where `pkg-*.tgz` or `?.tgz`
 * would ignore the probe and not `a.tgz`. Null when no few paths stand for
 * the glob (`[ab]/dist`): undecided, the output overlaps as before.
 * `dir`: the glob's literal directory, where a listed file it matches lies.
 */
function probesOne(glob: string): IgnoreProbe | null {
  const segs = normalizeGlob(glob).split('/')
  // An escaped part names itself (`\{x\}` is the folder `{x}`, as a project
  // folder is spelled once rebased to the root), asked of git unescaped.
  const lits: string[] = []
  let i = 0
  for (let l; i < segs.length && (l = literalPath(segs[i]!)) !== null; i++) lits.push(l)
  const lit = lits.join('/')
  if (i === segs.length) return { paths: [lit], deep: false, dir: lit, literal: true }
  const at = lit === '' ? '' : `${lit}/`
  const name = segs[i + 1] === undefined ? null : literalPath(segs[i + 1]!)
  if (segs[i] === '**' && name !== null) {
    const leaf = i + 2 < segs.length ? `${name}/` : name
    return { paths: [at + leaf, `${at}${FRESH}/${leaf}`], deep: true, dir: lit }
  }
  if (lit !== '') return { paths: [`${lit}/`], deep: false, dir: lit }
  const base = segs.length === 1 ? segs[0]! : segs.length === 2 && segs[0] === '**' ? segs[1]! : ''
  if (!/^[^[\]{}\\!][^[\]{}\\]*$/.test(base) || base.includes('**')) return null
  const probe = base.replaceAll('*', FRESH).replaceAll('?', '_')
  // `/*.tgz` anchors at the probe's directory: every root name, never a deeper one.
  return segs.length === 1
    ? { paths: [probe], deep: true, dir: '', rules: [base, `/${base}`, `**/${base}`] }
    : { paths: [probe, `${FRESH}/${probe}`], deep: true, dir: '', rules: [base, `**/${base}`] }
}

/** The rule `check-ignore -v` named for each path git ignores, per answer it gave. */
const rulesOf = new WeakMap<ReadonlySet<string>, ReadonlyMap<string, string>>()
/** The paths of an answer whose rule is a `.gitignore`'s, not one of the user's own excludes file. */
const byGitignore = new WeakMap<ReadonlySet<string>, ReadonlySet<string>>()

/** The `.gitignore` rule that ignores `at` in `checkIgnoreSync`'s `answer`, if one does. */
export const gitignoreRuleOf = (answer: ReadonlySet<string>, at: string): string | undefined =>
  byGitignore.get(answer)?.has(at) === true ? rulesOf.get(answer)?.get(at) : undefined

/**
 * Whether `answer` has the folder `at` (`gen/`) ignored by a rule on what it holds (`gen/*`),
 * not one that names it: git takes no path back from below that one.
 */
export function ignoredByContents(answer: ReadonlySet<string>, at: string): boolean {
  const rule = at.endsWith('/') ? rulesOf.get(answer)?.get(at) : undefined
  return rule !== undefined && !rule.endsWith('/') && GLOB_WILDCARDS.test(path.posix.basename(rule))
}

// `-v`: the rule beside each path, for a probe that stands for a name pattern.
const CHECK_IGNORE = ['check-ignore', '--stdin', '-z', '-v']

/**
 * Per directory git runs in, whether its `core.ignorecase=true` is false on
 * disk: a `.git` copied from macOS to Linux keeps the setting, and git then
 * takes a new `a.txt` beside the tracked `A.txt` for the tracked file and
 * lists it nowhere. Asked only where git's config was read anyway.
 */
const caseLies = new Map<string, boolean>()

/**
 * Whether `core.ignorecase=true`, which git in `dir` reported, is false on
 * disk: one stat of `probe` (an existing path) with its name's case
 * swapped, once per `dir`. A name with no cased letter cannot tell, so git
 * is trusted.
 */
export function ignoreCaseLies(dir: string, probe: string): boolean {
  const at = path.resolve(dir)
  let lies = caseLies.get(at)
  if (lies === undefined) {
    const name = path.basename(probe)
    const lower = name.toLowerCase()
    const twin = lower === name ? name.toUpperCase() : lower
    lies = twin !== name && !existsSync(path.join(path.dirname(probe), twin))
    caseLies.set(at, lies)
  }
  return lies
}

/**
 * What a git spawn in `cwd` prepends so a wrong `core.ignorecase` hides no
 * file: `-c core.ignorecase=false` at or under a directory `ignoreCaseLies`
 * found lying (the disk there tells case apart, so the override is git's
 * own answer for any repository on it), else nothing.
 */
export function gitCaseArgs(cwd: string): readonly string[] {
  if (caseLies.size === 0) return []
  const at = path.resolve(cwd)
  for (const [dir, lies] of caseLies)
    if (lies && (at === dir || at.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep)))
      return CASE_SENSITIVE
  return []
}

const CASE_SENSITIVE = ['-c', 'core.ignorecase=false']

// git reads each line as a pathspec, so `:top/dist/` was asked as
// `top/dist/`. `./` keeps it the path it is (this command refuses
// `:(literal)`), and git echoes each path back as given.
const stdinOf = (paths: readonly string[]): Buffer =>
  Buffer.from(paths.map((p) => `./${p}\0`).join(''))

function ignoredOf(exitCode: number | null, stdout: Uint8Array): Set<string> | null {
  // 0: some matched a rule; 1: none; anything else (no work tree): undecided.
  if (exitCode === 1) return new Set()
  if (exitCode !== 0) return null
  // -v: source, line, rule, path per record. A path a `!` rule matched last
  // is listed too, and is not ignored.
  const fields = new TextDecoder().decode(stdout).split('\0')
  const rules = new Map<string, string>()
  const own = new Set<string>()
  for (let i = 0; i + 3 < fields.length; i += 4) {
    const rule = fields[i + 2]!
    const at = fields[i + 3]!.slice(2)
    // git applies a directory's own .gitignore to the directory asked with a
    // trailing slash (drizzle-kit/.gitignore's `/*`), though only a rule
    // from above can exclude it: the note told drizzle-orm to stop ignoring
    // drizzle-kit/, where a `!` line works.
    if (at.endsWith('/') && fields[i]!.replace(/^\.\//, '').startsWith(at)) continue
    if (rule.startsWith('!')) continue
    rules.set(at, rule)
    if (path.basename(fields[i]!) === '.gitignore') own.add(at)
  }
  const out = new Set(rules.keys())
  rulesOf.set(out, rules)
  byGitignore.set(out, own)
  return out
}

// `--no-index`, always: with the index git compares every path asked with
// every tracked file (one path per project of elastic/kibana: 4.7 s, 0.04 s
// without). What the index would have taken back, `dropTracked` does.
const checkIgnoreCmd = (cwd: string): string[] => [
  executablePath('git'),
  ...gitCaseArgs(cwd),
  ...CHECK_IGNORE,
  '--no-index',
]

const listTrackedCmd = (cwd: string): string[] => [
  executablePath('git'),
  ...gitCaseArgs(cwd),
  'ls-files',
  '-z',
  '-c',
]

/** What git tracks under `cwd`, relative to it; null when git cannot say. */
export function trackedSync(cwd: string): string[] | null {
  try {
    const r = Bun.spawnSync({
      cmd: listTrackedCmd(cwd),
      env: gitEnv(),
      cwd,
      stdout: 'pipe',
      stderr: 'ignore',
    })
    return r.exitCode === 0 ? new TextDecoder().decode(r.stdout).split('\0') : null
  } catch {
    return null
  }
}

/** Takes out of `hit` each path that is one of `tracked` or a directory holding one. */
export function dropTracked(hit: Set<string>, tracked: Iterable<string>): void {
  if (hit.size === 0) return
  // As git compares names there: macOS's default volume folds case.
  const fold = process.platform === 'darwin'
  const key = (p: string): string => {
    const bare = p.endsWith('/') ? p.slice(0, -1) : p
    return fold ? bare.toLowerCase() : bare
  }
  const asked = new Set([...hit].map(key))
  const parents = new Set([...asked].map((p) => p.slice(0, Math.max(p.lastIndexOf('/'), 0))))
  const held = new Set<string>()
  // Files of one directory come in a row, so its parents are looked up once.
  let dir: string | undefined
  let files = false
  for (const t of tracked) {
    const at = Math.max(t.lastIndexOf('/'), 0)
    if (dir === undefined || at !== dir.length || !t.startsWith(dir)) {
      dir = t.slice(0, at)
      let d = fold ? dir.toLowerCase() : dir
      files = parents.has(d)
      for (; d !== ''; d = d.slice(0, Math.max(d.lastIndexOf('/'), 0)))
        if (asked.has(d)) held.add(d)
    }
    if (files) {
      const f = fold ? t.toLowerCase() : t
      if (asked.has(f)) held.add(f)
    }
  }
  if (held.size > 0) for (const p of hit) if (held.has(key(p))) hit.delete(p)
}

/** Finds the nested repository (a `.git` file or directory) a path below `root` lies in, if any. */
export function nestedRepos(root: string): (abs: string) => string | undefined {
  const known = new Map<string, string | undefined>()
  const at = (dir: string): string | undefined => {
    if (!dir.startsWith(root + path.sep)) return undefined
    if (known.has(dir)) return known.get(dir)
    const repo = existsSync(path.join(dir, '.git')) ? dir : at(path.dirname(dir))
    known.set(dir, repo)
    return repo
  }
  return (abs) => at(path.dirname(abs))
}

/** `paths` (relative to `cwd`) a nested repository holds, relative to it, by its own path from `cwd`. */
function heldByNested(cwd: string, paths: Iterable<string>): Map<string, string[]> {
  const root = path.resolve(cwd)
  const nested = nestedRepos(root)
  const held = new Map<string, string[]>()
  for (const p of paths) {
    const repo = nested(path.join(root, p))
    if (repo === undefined) continue
    const at = relPosix(root, repo)
    const list = held.get(at)
    const own = p.slice(at.length + 1)
    if (list === undefined) held.set(at, [own])
    else list.push(own)
  }
  return held
}

/** Takes out of `hit` each path a nested repository holds: its own rules say, not `cwd`'s. */
function dropNested(hit: Set<string>, held: ReadonlyMap<string, readonly string[]>): void {
  for (const [at, own] of held) for (const p of own) hit.delete(`${at}/${p}`)
}

/** Adds what the nested repository `at` ignores, each path with its rule. */
function takeIn(hit: Set<string>, at: string, inside: ReadonlySet<string>): void {
  const rules = new Map(rulesOf.get(hit))
  for (const p of inside) {
    hit.add(`${at}/${p}`)
    rules.set(`${at}/${p}`, rulesOf.get(inside)?.get(p) ?? '')
  }
  rulesOf.set(hit, rules)
}

/**
 * The `paths` (relative to `cwd`) git ignores; null when git cannot say.
 * `tracked`: what git tracks there (relative to `cwd`), when the caller has it
 * already; null has git list it.
 */
export async function checkIgnore(
  cwd: string,
  paths: readonly string[],
  tracked: () => Promise<Iterable<string> | null> = async () => null,
): Promise<Set<string> | null> {
  if (paths.length === 0) return new Set()
  try {
    const proc = Bun.spawn({
      cmd: checkIgnoreCmd(cwd),
      env: gitEnv(),
      cwd,
      stdin: stdinOf(paths),
      stdout: 'pipe',
      stderr: 'ignore',
    })
    const stdout = await new Response(proc.stdout).bytes()
    const hit = ignoredOf(await proc.exited, stdout)
    if (hit === null || hit.size === 0) return hit
    const held = (await tracked()) ?? trackedSync(cwd)
    if (held === null) return null
    dropTracked(hit, held)
    dropNested(hit, heldByNested(cwd, hit))
    return hit
  } catch {
    return null
  }
}

/**
 * {@link checkIgnore} for `vx lock`, which builds its graph synchronously. It asks
 * each nested repository about its own paths; a run leaves those as not ignored, and
 * their keys wait.
 * `byRules`: what the ignore rules match, tracked or not: a
 * directory holding a file added with `-f` is otherwise not reported.
 */
export function checkIgnoreSync(
  cwd: string,
  paths: readonly string[],
  byRules = false,
): Set<string> | null {
  if (paths.length === 0) return new Set()
  try {
    const r = Bun.spawnSync({
      cmd: checkIgnoreCmd(cwd),
      env: gitEnv(),
      cwd,
      stdin: stdinOf(paths),
      stdout: 'pipe',
      stderr: 'ignore',
    })
    const hit = ignoredOf(r.exitCode, r.stdout)
    if (byRules || hit === null) return hit
    if (hit.size > 0) {
      const tracked = trackedSync(cwd)
      if (tracked === null) return null
      dropTracked(hit, tracked)
    }
    const nested = heldByNested(cwd, paths)
    dropNested(hit, nested)
    for (const [at, own] of nested) {
      const inside = checkIgnoreSync(path.join(cwd, at), own)
      if (inside !== null) takeIn(hit, at, inside)
    }
    return hit
  } catch {
    return null
  }
}

/**
 * Whether git ignores a new file in `dir` (relative to `cwd`): asked of a
 * fresh name inside it, so a directory's own `.gitignore` (`*`, as tool
 * caches write) counts, which `dir/` asked whole skips. Undecided is false.
 */
export function newFilesIgnoredSync(cwd: string, dir: string): boolean {
  const probe = `${dir}/${FRESH}`
  return checkIgnoreSync(cwd, [probe])?.has(probe) === true
}

/**
 * What git ignores in `dir`, absolute: a directory it ignores whole is
 * named as itself, never walked. Asked when a sandboxed task is about to
 * run, after the tasks before it wrote what they write: the run's own
 * enumeration ran before them. Empty when git cannot say.
 */
export async function ignoredUnder(dir: string): Promise<string[]> {
  try {
    const p = Bun.spawn({
      cmd: [
        executablePath('git'),
        ...gitCaseArgs(dir),
        'ls-files',
        '-z',
        '--others',
        '--ignored',
        '--exclude-standard',
        '--directory',
      ],
      env: gitEnv(),
      cwd: dir,
      stdout: 'pipe',
      stderr: 'ignore',
    })
    const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited])
    if (code !== 0) return []
    return out
      .split('\0')
      .filter((e) => e !== '')
      .map((e) => path.join(dir, e.endsWith('/') ? e.slice(0, -1) : e))
  } catch {
    return []
  }
}

/**
 * What git lists under `dirs` (relative to `cwd`): tracked files and the
 * untracked ones it does not ignore, the set a key filters. Null when git
 * cannot say. A run has it from its enumeration; this is `vx lock`'s. One in a
 * nested repository is that repository's to list: `cwd`'s git names none of it.
 */
export function listedSync(cwd: string, dirs: readonly string[]): string[] | null {
  const nested = heldByNested(
    cwd,
    dirs.filter((d) => d !== '').map((d) => `${d}/${FRESH}`),
  )
  if (nested.size > 0) {
    const inside = new Set<string>()
    const out: string[] = []
    for (const [at, own] of nested) {
      const below = own.map((p) => p.slice(0, -FRESH.length - 1))
      for (const d of below) inside.add(d === '' ? at : `${at}/${d}`)
      // One git cannot answer for (a `.git` that leads nowhere) is no word on the rest.
      for (const f of listedSync(path.join(cwd, at), below) ?? []) out.push(`${at}/${f}`)
    }
    const rest = dirs.filter((d) => !inside.has(d))
    const files = rest.length === 0 ? [] : listedSync(cwd, rest)
    return files === null ? null : [...files, ...out]
  }
  try {
    const r = Bun.spawnSync({
      cmd: [
        executablePath('git'),
        ...gitCaseArgs(cwd),
        'ls-files',
        '-z',
        '--cached',
        '--others',
        '--exclude-standard',
        '--',
        ...dirs.map((d) => (d === '' ? '.' : `:(literal)${d}`)),
      ],
      env: gitEnv(),
      cwd,
      stdout: 'pipe',
      stderr: 'ignore',
    })
    if (r.exitCode !== 0) return null
    return new TextDecoder()
      .decode(r.stdout)
      .split('\0')
      .filter((p) => p !== '')
  } catch {
    return null
  }
}

/**
 * `rel` (relative to `cwd`) as the repository names it when the index
 * flags it skip-worktree (a sparse checkout left it out), else null.
 */
export function skipWorktreeSync(cwd: string, rel: string): string | null {
  try {
    const r = Bun.spawnSync({
      cmd: [
        executablePath('git'),
        ...gitCaseArgs(cwd),
        'ls-files',
        '-t',
        '-z',
        '--full-name',
        '--',
        `:(literal)${rel}`,
      ],
      env: gitEnv(),
      cwd,
      stdout: 'pipe',
      stderr: 'ignore',
    })
    if (r.exitCode !== 0) return null
    const record = new TextDecoder().decode(r.stdout).split('\0')[0] ?? ''
    return record.startsWith('S ') ? record.slice(2) : null
  } catch {
    return null
  }
}

/**
 * Whether the repository holding `cwd` has had a sparse checkout set: the
 * file git writes for it is in the per-worktree git dir. One stat or two, no
 * spawn; true after `git sparse-checkout disable` too, which costs only
 * {@link sparseLeftDirsSync}'s one spawn.
 */
export function sparseCheckoutSet(cwd: string): boolean {
  for (let dir = path.resolve(cwd); ;) {
    const dotGit = path.join(dir, '.git')
    let gitDir: string | undefined
    try {
      const st = statSync(dotGit)
      if (st.isDirectory()) gitDir = dotGit
      else if (st.isFile()) {
        const pointer = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, 'utf8'))
        if (pointer === null) return false
        gitDir = path.resolve(dir, pointer[1]!.trim())
      }
    } catch {
      // quiet: no `.git` here; the walk goes up
    }
    if (gitDir !== undefined) return existsSync(path.join(gitDir, 'info', 'sparse-checkout'))
    const up = path.dirname(dir)
    if (up === dir) return false
    dir = up
  }
}

/**
 * Which of `dirs` (relative to `cwd`) a sparse checkout left out: git lists
 * files there and flags every one skip-worktree. One spawn; null when git
 * failed.
 */
export function sparseLeftDirsSync(cwd: string, dirs: readonly string[]): Set<string> | null {
  try {
    const r = Bun.spawnSync({
      cmd: [
        executablePath('git'),
        ...gitCaseArgs(cwd),
        'ls-files',
        '-t',
        '-z',
        '--',
        ...dirs.map((d) => `:(literal)${d}`),
      ],
      env: gitEnv(),
      cwd,
      stdout: 'pipe',
      stderr: 'ignore',
    })
    if (r.exitCode !== 0) return null
    const asked = new Set(dirs)
    const listed = new Set<string>()
    const shown = new Set<string>()
    for (const rec of new TextDecoder().decode(r.stdout).split('\0')) {
      if (rec === '') continue
      // Its deepest asked directory: a nested project's files are its own.
      let d = rec.slice(2)
      do d = d.slice(0, Math.max(d.lastIndexOf('/'), 0))
      while (d !== '' && !asked.has(d))
      if (d === '') continue
      listed.add(d)
      if (!rec.startsWith('S ')) shown.add(d)
    }
    return new Set([...listed].filter((d) => !shown.has(d)))
  } catch {
    return null
  }
}

/**
 * The outermost submodule at or above directory `rel` (relative to `cwd`)
 * that is not checked out — no `.git`, nothing in it — as git names it from
 * `cwd`, else null. A clone skips submodules by default; a vendored copy
 * with files and no `.git` is not one. Failure paths only.
 */
export function uncheckedSubmoduleSync(cwd: string, rel: string): string | null {
  const ancestors: string[] = []
  for (let d = rel; d !== '' && d !== '.'; d = d.slice(0, Math.max(d.lastIndexOf('/'), 0)))
    ancestors.push(d)
  if (ancestors.length === 0) return null
  try {
    const r = Bun.spawnSync({
      cmd: [
        executablePath('git'),
        ...gitCaseArgs(cwd),
        'ls-files',
        '-z',
        '--stage',
        '--',
        ...ancestors.map((d) => `:(literal)${d}`),
      ],
      env: gitEnv(),
      cwd,
      stdout: 'pipe',
      stderr: 'ignore',
    })
    if (r.exitCode !== 0) return null
    const asked = new Set(ancestors)
    const links = new TextDecoder()
      .decode(r.stdout)
      .split('\0')
      .filter((e) => e.startsWith('160000 '))
      .map((e) => e.slice(e.indexOf('\t') + 1))
      .filter((p) => asked.has(p))
      .sort((a, b) => a.length - b.length)
    for (const link of links) {
      const dir = path.join(cwd, link)
      if (existsSync(path.join(dir, '.git'))) return null
      let entries: string[]
      try {
        entries = readdirSync(dir)
      } catch {
        entries = []
      }
      return entries.length === 0 ? link : null
    }
    return null
  } catch {
    return null
  }
}

/**
 * Of `globs` (root-relative), those git ignores whole: each probe ignored
 * and, for a deep glob, no listed file it matches (`listedMatch`). With `root`,
 * a literal one as the folder it may become (`probePaths`).
 */
export function wholeIgnored(
  globs: Iterable<string>,
  ignored: ReadonlySet<string> | null,
  listedMatch: (glob: string) => boolean,
  root?: string,
): Set<string> {
  const out = new Set<string>()
  if (ignored === null) return out
  for (const g of globs) {
    const asks = ignoreProbes(g)
    if (asks === null || !asks.every((ask) => askIgnored(ask, ignored, root))) continue
    if (asks.some((ask) => ask.deep) && listedMatch(g)) continue
    out.add(g)
  }
  return out
}

/** Whether git ignores every path `ask` names, by a rule that stands for the glob. */
function askIgnored(
  ask: IgnoreProbe,
  ignored: ReadonlySet<string>,
  root: string | undefined,
): boolean {
  // Only by a rule for the folder itself: below it no `!` counts, where
  // `dist/*` leaves room for `!dist/keep`. A reader's own path is asked with a
  // slash too, so whether this one is there is asked again.
  if (
    root !== undefined &&
    ask.literal === true &&
    rulesOf.get(ignored)?.get(`${ask.dir}/`)?.endsWith('/') === true &&
    ignored.has(`${ask.dir}/`) &&
    isAbsent(path.join(root, ask.dir))
  )
    return true
  if (!ask.paths.every((p) => ignored.has(p))) return false
  const rules = ask.rules
  return (
    rules === undefined ||
    ask.paths.every((p) => rules.includes(rulesOf.get(ignored)?.get(p) ?? ''))
  )
}

const listings = new Map<string, { ctimeMs: number; names: readonly string[] }>()

/**
 * The plain files directly in `dir`, listed again only once the folder moved:
 * one shared folder was listed for each task that globs in it. Read for a
 * line about ignored files alone, never for a key.
 */
function filesIn(dir: string): readonly string[] | undefined {
  try {
    const { ctimeMs } = statSync(dir)
    const held = listings.get(dir)
    if (held?.ctimeMs === ctimeMs) return held.names
    const names = readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isFile() ? [e.name] : [],
    )
    if (listings.size >= 256) listings.clear()
    // Written just now, it may move again under the same stamp.
    if (Date.now() - ctimeMs > 2_000) listings.set(dir, { ctimeMs, names })
    return names
  } catch {
    return undefined
  }
}

/**
 * The files on disk a wildcard glob's last segment matches directly
 * (`.env*`, `config/*.json`) that the key left out, as `[abs, rel, glob]`:
 * a glob is a filter over what git lists, so these are git-ignored, and
 * `.env*` replayed a stale hit after an edit to `.env.local`. A run reads
 * it on the miss path only, one directory listing per such glob, no git;
 * `vx lock` passes no `files` and asks git which candidates it ignores. A
 * `**` glob is asked nothing: no file name is special (M 2026-12-08), and
 * `vx lock`'s review copy, which no key folds, says nothing either.
 */
export function ignoredByGlobs(
  raw: readonly string[] | undefined,
  base: string,
  root: string,
  files: readonly { readonly path: string }[],
): [abs: string, rel: string, glob: string][] {
  if (raw === undefined) return []
  // As the key reads them: `./.env*` and `{src/**,.env*}` were passed over,
  // so an ignored `.env.local` they leave out went unsaid.
  const declared = raw.flatMap((g) =>
    g.startsWith('!')
      ? braceAlternatives(g.slice(1)).map((a) => `!${normalizeGlob(a)}`)
      : braceAlternatives(g).map(normalizeGlob),
  )
  const shallow = declared.filter((g) => {
    // An escaped name (`cfg\[1\].local`) is a literal too: it keys the file.
    if (g.startsWith('!') || literalPath(g) !== null || g.includes('**')) return false
    const segments = g.split('/')
    return segments.slice(0, -1).every((s) => isLiteralPattern(s) && s !== '..' && s !== '.')
  })
  if (shallow.length === 0) return []
  const excluded = anyTaskGlob(declared.filter((g) => g.startsWith('!')).map((g) => g.slice(1)))
  let keyed: Set<string> | undefined
  const found: [string, string, string][] = []
  for (const glob of shallow) {
    const dir = glob.split('/').slice(0, -1).join('/')
    const names = filesIn(path.join(base, dir))
    if (names === undefined) continue
    const match = anyTaskGlob([glob])
    const start = fixedStart(glob).slice(dir === '' ? 0 : dir.length + 1)
    for (const name of names) {
      if (!name.startsWith(start)) continue
      const rel = dir === '' ? name : `${dir}/${name}`
      if (!match(rel) || excluded(rel)) continue
      // vx's own review copy is in no key, whatever git says of it.
      if (name === 'vx.lock.json' || name.startsWith('vx.lock.json.tmp-')) continue
      const abs = path.join(base, rel)
      keyed ??= new Set(files.map((f) => f.path))
      // A link on the way is keyed as itself, with what lies behind it.
      let at = relPosix(root, abs)
      while (at !== '.' && !keyed.has(at)) at = path.posix.dirname(at)
      if (at !== '.' || found.some(([a]) => a === abs)) continue
      found.push([abs, rel, glob])
    }
  }
  return found
}

// `cfg[1].local` as an input is a character class that never names the file; `vx lock` refuses it.
const escapeGlob = (rel: string): string =>
  rel.replace(new RegExp(GLOB_WILDCARDS.source, 'g'), (c) => `\\${c}`)

/** What a run's miss and `vx lock` say of a file {@link ignoredByGlobs} found. */
export function ignoredInputLine(task: string, rel: string, glob: string): string {
  return (
    `${task}: inputs leave out git-ignored ${rel} (matched by ${glob}) — ` +
    `a glob reads only what git lists; name it as a literal input (${jsString(escapeGlob(rel))}) to key on it`
  )
}
