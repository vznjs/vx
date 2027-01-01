// Git-backed input enumeration: one `git ls-files -s` + one `git status
// --porcelain -z` per run (plus `check-attr` where a filter could convert
// bytes), parsed into the per-project `GitFilesCache` that `inputs.ts`'s
// glob resolution trusts for blob OIDs. Split from `inputs.ts` on
// 2026-09-10: this file talks to git; `inputs.ts` decides which files a
// task declared. Nothing here reads a config or applies a boundary.

import os from 'node:os'
import path from 'node:path'
import {
  accessSync,
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  lutimesSync,
  renameSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
  type Stats,
} from 'node:fs'
import {
  CHECK_ATTR,
  checkIgnoreSync,
  executablePath,
  gitCaseArgs,
  gitEnv,
  LOCAL_REPO_ENV,
  outsideRepoEnv,
  gitFailure,
  gitSpawnRefusal,
  ignoreCaseLies,
  beforeExit,
  ignoreProbes,
  gitignoreRuleOf,
  isInstalledPath,
  lstatOrAbsent,
  layWhere,
  replaceSeen,
  type Seen,
  mayWriteIn,
  notAWorkTree,
  parseCheckAttrOutput,
  LAID_DATE_S,
  peekUmask,
  relPosix,
  sameDir,
  staticPrefix,
  unlessBarred,
  UserError,
  xxh3hex,
} from '../util/index.js'
import {
  FILE_HASH_RACY_MS,
  fileIdentity,
  FS_CLOCK_TICK_MS,
  racyWindowMs,
  writtenSince,
} from '../memo/index.js'

/** A name no ignore rule names, standing for a file a task may create. */
const FRESH_NAME = '__vx_probe__'

/**
 * Which of `dirs` (relative to `root`) git ignores a new file directly in,
 * in one `git check-ignore`: `GitFilesCache.newFilesIgnored`'s probe, which
 * watch asks of the entries a task names (`namedIgnoredReach`).
 */
export function newFilesIgnoredIn(root: string, dirs: readonly string[]): Set<string> {
  const probes = dirs.map(freshProbe)
  const hit = checkIgnoreSync(root, probes)
  return new Set(dirs.filter((_, i) => hit?.has(probes[i]!) === true))
}

/**
 * The rule files that can ignore `abs`, nearest first up to its
 * repository's root, each with its state: `''` where there is none.
 */
function ruleFilesOver(abs: string): { file: string; mark: string }[] {
  const out: { file: string; mark: string }[] = []
  for (let dir = path.dirname(abs); ; dir = path.dirname(dir)) {
    const file = path.join(dir, '.gitignore')
    out.push({ file, mark: markOf(file) })
    if (dir === path.dirname(dir) || lstatOrAbsent(path.join(dir, '.git')) !== undefined) {
      const exclude = path.join(dir, '.git/info/exclude')
      return [...out, { file: exclude, mark: markOf(exclude) }]
    }
  }
}

/** The state of each rule file that can ignore `abs`, or, of a folder, what it holds. */
const ruleFilesStamp = (abs: string, isDir = false): string =>
  [...ruleFilesOver(abs).map((r) => r.mark), ...(isDir ? [ownRules(abs).mark] : [])].join('\0')

/** `dir`'s own rule file: none where this user may not enter, as git reads none there. */
function ownRules(dir: string): { file: string; mark: string } {
  const file = path.join(dir, '.gitignore')
  return { file, mark: unlessBarred(() => markOf(file)) ?? '' }
}

/** `abs`'s name, kind and the rule files there over it: equal for `a/coverage` and `b/coverage`. */
const byNameKey = (abs: string, isDir: boolean): string =>
  [
    path.basename(abs),
    isDir,
    ...ruleFilesOver(abs)
      .filter((r) => r.mark !== '')
      .map((r) => `${r.file} ${r.mark}`),
  ].join('\0')

/** Whether no rule file over `abs` takes a path back (`!`): a rule with no `/` then holds at any depth. */
const rulesOnlyIgnore = (abs: string): boolean => noneTakesBack(ruleFilesOver(abs))

/** Whether no rule file over `dir`, nor its own, takes a path back: ignored by its contents, it is so whole. */
export const ignoresAllIn = (dir: string): boolean =>
  noneTakesBack([...ruleFilesOver(dir), ownRules(dir)])

function noneTakesBack(files: readonly { file: string; mark: string }[]): boolean {
  try {
    return files.every((r) => r.mark === '' || !/^!/m.test(readFileSync(r.file, 'utf8')))
  } catch {
    return false
  }
}

/**
 * Whether `rule` ignores `abs` by its own name, wherever it lies: not by a
 * folder above it (`gen` over a new file beside a tracked `gen/keep`).
 */
function rulesName(rule: string, abs: string, isDir: boolean): boolean {
  const name = rule.replace(/\/$/, '')
  if (name.includes('/') || /[{}\\]/.test(name) || (name !== rule && !isDir)) return false
  return new Bun.Glob(name).match(path.basename(abs))
}

/** A path's change time and inode, `''` where nothing is. */
function markOf(p: string): string {
  const st = lstatOrAbsent(p)
  return st === undefined ? '' : `${st.ctimeMs} ${st.ino}`
}

/** A file's size, -1 when there is none. */
function sizeOf(p: string): number {
  return lstatOrAbsent(p)?.size ?? -1
}

/** The user's own git files: their config, and what they have git ignore everywhere. */
function globalGitFiles(): string[] {
  const { HOME: home, XDG_CONFIG_HOME: xdg, GIT_CONFIG_GLOBAL: own } = process.env
  const config = xdg !== undefined && xdg !== '' ? xdg : home && path.join(home, '.config')
  const files = config ? [path.join(config, 'git', 'ignore')] : []
  if (own !== undefined) return own === '' ? files : [...files, own]
  if (config) files.push(path.join(config, 'git', 'config'))
  if (home) files.push(path.join(home, '.gitconfig'))
  return files
}

/** The file `core.excludesFile` names for the repository at `root`, `''` for none. */
function excludesFile(root: string): string {
  const proc = Bun.spawnSync({
    cmd: [executablePath('git'), 'config', '--type=path', '--get', 'core.excludesFile'],
    env: gitEnv(),
    cwd: root,
    stdout: 'pipe',
    stderr: 'ignore',
  })
  const said = proc.stdout.toString().trim()
  return said === '' ? '' : path.resolve(root, said)
}

/** What moves when git switches the tree of `root`, as it stood at the enumeration. */
interface GitMarks {
  root: string
  /** `HEAD`'s log and its size; -1 where no such file is kept. */
  log: string
  size: number
  /** The newest stash then (`stashIn`); undefined where git moved as it was asked. */
  stash?: string
  commonDir: string
  paths: readonly string[]
  were: readonly string[]
  /** `paths` are ref tables: they move at a commit and a fetch too. */
  tables: boolean
  /** `movesLogged` then, where `tables`. */
  logged?: number | undefined
  /** The files outside the tree that name what git ignores, or where that is named, and their state. */
  rules: readonly string[]
  rulesWere: readonly string[]
  /** `excludesFile`, once asked. */
  excludes?: string
}

/** One move of `HEAD`, as its log says it. */
interface HeadMove {
  before: string
  after: string
  said: string
  /** To the second; undefined where the log is in the ref tables. */
  atMs?: number
}

/** Whether a move of `HEAD` wrote files: a commit records what lies there, an amend's and a merge's too. */
function wroteFiles({ before, after, said }: HeadMove): boolean {
  if (/^commit( \((amend|merge|cherry-pick|initial)\))?:/.test(said)) return false
  // `git stash` and `git reset --hard` put files back and leave HEAD.
  return before !== after || said.startsWith('reset:')
}

/** The moves in the lines of `HEAD`'s log past `from`. */
function movesPast(log: string, from: number): HeadMove[] {
  const moves: HeadMove[] = []
  for (const line of readFileSync(log).subarray(from).toString().split('\n')) {
    if (line === '') continue
    const [before, after] = line.split(' ', 2)
    const tab = line.indexOf('\t')
    const at = /> (\d+) [+-]\d{4}$/.exec(tab < 0 ? line : line.slice(0, tab))
    moves.push({
      before: before!,
      after: after!,
      said: line.slice(tab + 1),
      ...(at === null ? {} : { atMs: Number(at[1]) * 1000 }),
    })
  }
  return moves
}

const tablesLog = (root: string): { cmd: string[]; env: Record<string, string>; cwd: string } => ({
  cmd: [
    executablePath('git'),
    'log',
    '-g',
    '--no-show-signature',
    '--format=%H%x09%gs',
    'HEAD',
    '--',
  ],
  env: gitEnv(),
  cwd: root,
})

/** The newest stash's commit, '' where none lies in a file of its own. */
function stashIn(root: string, commonDir: string): string {
  try {
    return readFileSync(path.resolve(root, commonDir, 'refs', 'stash'), 'utf8')
  } catch {
    return ''
  }
}

/** The same, asked of git, where the ref tables hold it. */
const stashAsked = (root: string): { cmd: string[]; env: Record<string, string>; cwd: string } => ({
  cmd: [executablePath('git'), 'rev-parse', '--verify', '--quiet', 'refs/stash'],
  env: gitEnv(),
  cwd: root,
})

/** How many moves `HEAD`'s log in the ref tables holds; undefined where none is kept. */
async function movesLogged(root: string): Promise<number | undefined> {
  const proc = Bun.spawn({ ...tablesLog(root), stdin: 'ignore', stdout: 'pipe', stderr: 'ignore' })
  const said = await new Response(proc.stdout).text()
  return (await proc.exited) === 0 && said !== '' ? said.split('\n').length - 1 : undefined
}

/**
 * The moves past the first `known`, where the log is in the ref tables;
 * undefined where it cannot say. Counted, not dated: `GIT_COMMITTER_DATE`
 * dates a move too.
 */
function movesInTables(root: string, known: number | undefined): HeadMove[] | undefined {
  if (known === undefined) return undefined
  const proc = Bun.spawnSync({ ...tablesLog(root), stdout: 'pipe', stderr: 'ignore' })
  const lines = proc.stdout.toString().split('\n').slice(0, -1)
  if (proc.exitCode !== 0 || lines.length < known) return undefined
  // The newest first: each line's commit is where the one before it left from.
  return lines.slice(0, lines.length - known).map((line, i) => {
    const [after, said] = line.split('\t', 2)
    return { before: (lines[i + 1] ?? line).split('\t', 1)[0]!, after: after!, said: said ?? '' }
  })
}

/** The files (relative to `root`) that differ between the commits `HEAD` moved through. */
function movedBetween(root: string, moves: readonly HeadMove[]): 'all' | readonly string[] {
  const files = new Set<string>()
  for (const move of moves) {
    if (!wroteFiles(move)) continue
    const { before, after } = move
    if (before === after) return 'all'
    const proc = Bun.spawnSync({
      cmd: [
        executablePath('git'),
        'diff',
        '--name-only',
        '--no-renames',
        '--relative',
        '-z',
        before,
        after,
      ],
      env: gitEnv(),
      cwd: root,
      stdout: 'pipe',
      stderr: 'ignore',
    })
    if (proc.exitCode !== 0) return 'all'
    for (const f of proc.stdout.toString().split('\0')) if (f !== '') files.add(f)
  }
  return [...files]
}

/** The path `newFilesIgnored` asks git about for `dir` (root-relative): a new file directly in it. */
export function freshProbe(dir: string): string {
  return `${dir}/${FRESH_NAME}`
}

/** The facts of the repository a directory is in: read off the disk, or one `git rev-parse`. */
export interface RepoFacts {
  /** `--show-prefix`: the directory's path below the worktree root, `''` at the root. */
  prefix: string
  /** `--git-common-dir` as git prints it, relative to the directory asked. */
  commonDir: string
  /** `--show-object-format`: the hash the index's blob OIDs are in. */
  objectFormat: 'sha1' | 'sha256'
  /** `--git-path index` (it honours `GIT_INDEX_FILE`), relative to the directory asked. */
  indexFile: string
  /** `--absolute-git-dir`: the per-worktree git dir, which the sandbox walls off when it lies outside. */
  gitDir: string
}

/**
 * The other worktrees of this repository that lie under `root` and `holds` a
 * workspace of their own, absolute. git ignores them as a rule
 * (`.claude/worktrees/x`), so `vx lock` records none.
 */
export function worktreesUnder(root: string, holds: (dir: string) => boolean): string[] {
  const facts = repoFacts(root)
  if (facts === null) return []
  const at = path.join(path.resolve(root, facts.commonDir), 'worktrees')
  let names: string[]
  try {
    names = readdirSync(at)
  } catch {
    // quiet: none was ever added
    return []
  }
  return names.flatMap((name) => {
    try {
      const link = readFileSync(path.join(at, name, 'gitdir'), 'utf8').trim()
      // Relative with `worktree.useRelativePaths`.
      const real = realpathSync(path.dirname(path.resolve(at, name, link)))
      const rel = path.relative(realpathSync(root), real)
      const outside = rel === '' || rel === '..' || rel.startsWith('../')
      return outside || !holds(path.join(real, facts.prefix)) ? [] : [path.join(root, rel)]
    } catch {
      // quiet: its folder is gone, and git prunes it
      return []
    }
  })
}

const repoFactsMemo = new Map<string, RepoFacts>()

/**
 * The enumeration needs the prefix and the common dir, the file hasher the
 * object format: one spawn answers all three, once per directory for the
 * life of the process — none of them moves while vx runs. A failure (no
 * git, not a repository) is not remembered; the callers degrade on null.
 * Synchronous so a reader that cannot wait (`hashBytes`, in the config
 * load) and the enumeration share one answer whichever asks first.
 */
export function repoFacts(dir: string): RepoFacts | null {
  const hit = repoFactsMemo.get(dir)
  if (hit !== undefined) return hit
  const read = repoFactsFromDisk(dir)
  if (read !== undefined) {
    repoFactsMemo.set(dir, read)
    return read
  }
  let proc
  try {
    proc = Bun.spawnSync({
      cmd: [
        executablePath('git'),
        'rev-parse',
        '--show-prefix',
        '--git-common-dir',
        '--show-object-format',
        '--git-path',
        'index',
        '--absolute-git-dir',
      ],
      env: gitEnv(),
      cwd: dir,
      stdout: 'pipe',
      stderr: 'ignore',
    })
  } catch {
    return null
  }
  if (proc.exitCode !== 0) return null
  // One line per flag, in order. A git that does not know
  // `--show-object-format` echoes it back, as it does any unknown flag,
  // which reads as sha1 — what the flag's own spawn answered there too.
  const [prefix = '', commonDir = '', format = '', indexFile = '', gitDir = ''] = new TextDecoder(
    'utf-8',
    {
      ignoreBOM: true,
    },
  )
    .decode(proc.stdout)
    .split('\n')
    .map((l) => l.trim())
  const facts: RepoFacts = {
    prefix,
    commonDir,
    objectFormat: format === 'sha256' ? 'sha256' : 'sha1',
    indexFile,
    gitDir,
  }
  repoFactsMemo.set(dir, facts)
  return facts
}

/**
 * The refusal a run would meet at its enumeration, asked up front by a
 * verb that waits on the user first (the picker); undefined when git
 * tracks `dir`. Free when it does: `repoFacts` is the answer the run
 * reuses.
 */
export function gitRefusal(dir: string): UserError | undefined {
  if (repoFacts(dir) !== null) return undefined
  let proc
  try {
    proc = Bun.spawnSync({
      cmd: [executablePath('git'), 'rev-parse', '--is-inside-work-tree'],
      env: gitEnv(),
      cwd: dir,
      stdout: 'ignore',
      stderr: 'pipe',
    })
  } catch (err) {
    return gitSpawnRefusal(dir, err)
  }
  if (proc.exitCode === 0) return undefined
  return notAWorkTree(dir, new TextDecoder().decode(proc.stderr).trim())
}

/** Variables that move where git finds the repository or its index: with any set, git is asked. */
const GIT_LOCATION_ENV = [
  'GIT_INDEX_FILE',
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_CEILING_DIRECTORIES',
  'GIT_DISCOVERY_ACROSS_FILESYSTEM',
]

/**
 * `repoFacts` for the plain case, read off the disk: the nearest `.git`
 * DIRECTORY above `dir` (resolved as git resolves its cwd), on the same
 * file system, holding a `HEAD`, and its config's object format. The
 * spawn it saves was ~3 ms of every run, synchronous. Undefined — ask
 * git — for anything else: a `.git` file (a linked worktree, a
 * submodule), a location variable, an include in the config, a format it
 * cannot read, no repository at all.
 */
function repoFactsFromDisk(dir: string): RepoFacts | undefined {
  if (GIT_LOCATION_ENV.some((name) => process.env[name] !== undefined)) return undefined
  try {
    const real = realpathSync(dir)
    const dev = lstatSync(real).dev
    for (let at = real; ;) {
      const dotGit = path.join(at, '.git')
      const st = lstatOrAbsent(dotGit)
      if (st !== undefined) {
        if (!st.isDirectory() || !existsSync(path.join(dotGit, 'HEAD'))) return undefined
        const objectFormat = configObjectFormat(readFileSync(path.join(dotGit, 'config'), 'utf8'))
        if (objectFormat === undefined) return undefined
        const below = relPosix(at, real)
        return {
          prefix: below === '' ? '' : `${below}/`,
          commonDir: relPosix(real, dotGit),
          objectFormat,
          indexFile: path.relative(real, path.join(dotGit, 'index')).split(path.sep).join('/'),
          gitDir: dotGit,
        }
      }
      const parent = path.dirname(at)
      if (parent === at || lstatSync(parent).dev !== dev) return undefined
      at = parent
    }
  } catch {
    return undefined
  }
}

/**
 * `[extensions] objectFormat` of a repository config, sha1 when unset;
 * undefined when unsure, or when `core.worktree` puts the work tree
 * somewhere other than the `.git` directory's parent, which the prefix
 * read off the disk assumes.
 */
function configObjectFormat(config: string): 'sha1' | 'sha256' | undefined {
  let section = ''
  let format: 'sha1' | 'sha256' = 'sha1'
  for (const raw of config.split('\n')) {
    const line = raw.trim()
    if (line === '' || line.startsWith('#') || line.startsWith(';')) continue
    const head = /^\[\s*([A-Za-z0-9.-]+)/.exec(line)
    if (head !== null) {
      section = head[1]!.toLowerCase()
      if (section === 'include' || section === 'includeif') return undefined
      continue
    }
    if (section === 'core' && /^worktree\b/i.test(line)) return undefined
    if (section !== 'extensions') continue
    // `config.worktree` may set `core.worktree` too.
    if (/^worktreeconfig\b/i.test(line)) return undefined
    const kv = /^([A-Za-z0-9-]+)\s*=\s*(.*)$/.exec(line)
    if (kv === null || kv[1]!.toLowerCase() !== 'objectformat') continue
    const value = kv[2]!.toLowerCase()
    if (value === 'sha256' || value === 'sha1') format = value
    else return undefined
  }
  return format
}

interface PartitionDigest {
  snapshot: readonly string[]
  oids: OidSlot | undefined
  /** Built on first read: a partition with untrusted files stats them then. */
  digest: () => string | undefined
}

/**
 * `compute`'s answer, computed on the first ask, after which `compute` is
 * let go: a digest's records are a rope of three strings per file, ~3.7 MB
 * of heap at 1,601 projects, held to the end of the run otherwise. Built
 * here, not in the caller, so the caller's scope (which holds `compute`)
 * is not the getter's.
 */
function once<T>(compute: (() => T) | undefined): () => T | undefined {
  let value: T | undefined
  return () => {
    if (compute !== undefined) {
      value = compute()
      compute = undefined
    }
    return value
  }
}

/**
 * A partition's trusted OIDs, built on first read: a warm run whose keys
 * come back from the fold memo reads none, and building 125,000 abs-path
 * entries up front was ~90 ms of a 5,000-project warm run.
 */
class OidSlot {
  private built: Map<string, string> | undefined
  /** Paths dropped before the map was built: taken out when it is. */
  private dropped: string[] | undefined
  constructor(private build: () => Map<string, string>) {}
  get map(): Map<string, string> {
    if (this.built === undefined) {
      this.built = this.build()
      for (const p of this.dropped ?? []) this.built.delete(p)
      this.dropped = undefined
    }
    return this.built
  }
  /**
   * Forget these paths' OIDs. An unbuilt map stays unbuilt: each restore
   * marks its outputs changed, and building the map to drop them was ~28 ms
   * of a 1,000-project restore whose keys no later read needed.
   */
  drop(paths: Iterable<string>): void {
    if (this.built !== undefined) for (const p of paths) this.built.delete(p)
    else {
      // One push per path: spread into push's arguments, ~700k restored
      // outputs overflowed the stack and failed the task's save.
      const dropped = (this.dropped ??= [])
      for (const p of paths) dropped.push(p)
    }
  }
}

/**
 * `rels` (names under `dir`) plus, for each written through a linked
 * directory, the name it landed under: an output glob's head may be a
 * link into the project (`out -> gen` for `out/**`, X-88), and marked only
 * as `out/x`, the `gen/x` a reader of `gen/**` keys kept its index OID
 * and replayed the bytes from before the write. Undefined when one lands
 * outside `dir`, where no name in it covers the write.
 */
function realNames(dir: string, rels: readonly string[]): readonly string[] | undefined {
  let out: string[] | undefined
  // Each directory asked once per call: a save's outputs share a few.
  const links = new Map<string, string | null>()
  let realDir: string | undefined
  const queue = [...rels]
  for (let n = 0; n < queue.length; n++) {
    const rel = queue[n]!
    for (let i = rel.indexOf('/'); i > 0; i = rel.indexOf('/', i + 1)) {
      const head = rel.slice(0, i)
      let real = links.get(head)
      if (real === undefined) {
        real = null
        const abs = path.join(dir, head)
        let st: Stats | undefined
        try {
          st = lstatOrAbsent(abs)
        } catch {
          st = undefined
        }
        if (st?.isSymbolicLink() === true) {
          let to: string
          try {
            to = realpathSync(abs)
            realDir ??= realpathSync(dir)
          } catch {
            return undefined
          }
          const inside = relPosix(realDir, to)
          if (
            inside === '' ||
            inside === '..' ||
            inside.startsWith('../') ||
            path.isAbsolute(inside)
          )
            return undefined
          real = inside
        }
        links.set(head, real)
      }
      if (real !== null) {
        const landed = real + rel.slice(i)
        ;(out ??= [...rels]).push(landed)
        queue.push(landed)
        break
      }
    }
  }
  return out ?? rels
}

interface IgnoredListing {
  root: string
  /** `root/` when `root` is absolute and normalized: a normalized path under it is relative as its rest. */
  base: string | undefined
  paths: readonly string[]
  asked: Map<string, boolean>
  /** Whether every directory above an ignored path was asked at once (`ancestorDirs`). */
  batched?: boolean
  /**
   * git's answer for a new file directly in each directory the tasks name
   * outright, asked beside the enumeration (`answerNewFilesIgnored`).
   */
  answered?: ReadonlyMap<string, boolean>
}

/**
 * The paths of `snapshot` at, under or above one of `heads` (root-relative,
 * none empty), in code-unit order: every path a glob with that fixed head
 * can take in, through a link above it too. A walk of all of it took each
 * declaration's globs to every workspace path (vueuse: 11 declarations,
 * 1,583 paths). A snapshot not in that order (untracked paths follow the
 * tracked ones) is searched through a sorted copy, made once: walked whole,
 * it cost vueuse's no-op 8 ms with its configs untracked.
 */
export function underHeads(
  snapshot: readonly string[],
  heads: readonly string[],
): readonly string[] {
  const list = sortedOnce(snapshot)
  const at = new Set<number>()
  for (const head of heads) {
    addAbove(list, head, at)
    addExact(list, head, at)
    // `/` sorts after `-` and `.`: `dir-x` lies between `dir` and `dir/a`.
    const end = lowerBoundOf(list, `${head}0`)
    for (let i = lowerBoundOf(list, `${head}/`); i < end; i++) at.add(i)
  }
  return picksOf(list, at)
}

/** The same for `starts` of any length (`scanPrefixes`): the paths that begin with one, and those above it. */
export function startingWith(
  snapshot: readonly string[],
  starts: readonly string[],
): readonly string[] {
  const list = sortedOnce(snapshot)
  const at = new Set<number>()
  for (const start of starts) {
    addAbove(list, start, at)
    for (let i = lowerBoundOf(list, start); list[i]?.startsWith(start) === true; i++) at.add(i)
  }
  return picksOf(list, at)
}

function picksOf(list: readonly string[], at: ReadonlySet<number>): readonly string[] {
  return [...at].sort((x, y) => x - y).map((i) => list[i]!)
}

function addExact(list: readonly string[], rel: string, at: Set<number>): void {
  // A path listed twice (tracked and untracked spellings) is taken once each.
  for (let i = lowerBoundOf(list, rel); list[i] === rel; i++) at.add(i)
}

/** The folders above `rel`: git lists a linked one as a path. */
function addAbove(list: readonly string[], rel: string, at: Set<number>): void {
  for (let i = rel.lastIndexOf('/'); i > 0; i = rel.lastIndexOf('/', i - 1))
    addExact(list, rel.slice(0, i), at)
}

function sortedOnce(snapshot: readonly string[]): readonly string[] {
  let ordered = sortedMemo.get(snapshot)
  if (ordered === undefined) {
    let sorted = true
    for (let i = 1; i < snapshot.length; i++) {
      if (!(snapshot[i - 1]! < snapshot[i]!)) {
        sorted = false
        break
      }
    }
    ordered = sorted ? snapshot : [...snapshot].sort()
    sortedMemo.set(snapshot, ordered)
  }
  return ordered
}

const sortedMemo = new WeakMap<readonly string[], readonly string[]>()

/** Past this many, a directory is asked alone, when it is: one git each, so the bound is only for memory. */
const BATCHED_DIRS = 100_000

/** Folders git lists one by one, once its index moved, before the whole repository is listed. */
const TRACKED_ONE_BY_ONE = 8

interface TrackedNow {
  stamp?: string | undefined
  lookedMs: number
  byDir: Map<string, ReadonlySet<string>>
  /** The files of the last whole listing, as the disk tells names apart. */
  names?: ReadonlySet<string>
}

/**
 * The directories `newFilesIgnored` can be asked of and has not been: each
 * above an ignored path, and an ignored directory itself. Undefined past
 * {@link BATCHED_DIRS}.
 */
function ancestorDirs(
  paths: readonly string[],
  asked: ReadonlyMap<string, boolean>,
): string[] | undefined {
  const dirs = new Set<string>()
  for (const p of paths) {
    const rel = p.endsWith('/') ? p.slice(0, -1) : p.slice(0, Math.max(0, p.lastIndexOf('/')))
    for (let d = rel; d !== ''; d = d.slice(0, Math.max(0, d.lastIndexOf('/')))) {
      if (dirs.has(d)) break
      if (!asked.has(d)) dirs.add(d)
      if (dirs.size > BATCHED_DIRS) return undefined
    }
  }
  return [...dirs]
}

const namesOf = new WeakMap<readonly string[], readonly string[]>()

interface Taken {
  taken: readonly string[]
  /** Those `names` says no of. */
  unnamed: ReadonlySet<string>
}
const takenFrom = new WeakMap<
  readonly string[],
  { by: Map<(rel: string) => boolean, Taken>; held: number }
>()

/** The lists kept for one set of names hold at most this many times its length. */
const TAKEN_HELD = 8

/**
 * The paths of `snapshot` a declaration takes, once per `takes` and names:
 * each uncached command drops the ids and leaves the names, and its next key
 * had run the globs over all of them again. `takes` and `names` read names
 * alone, and are one pair for each list of entries.
 */
export function takenOf(
  snapshot: readonly string[],
  takes: (rel: string) => boolean,
  scan: readonly string[] | null,
  names: ((rel: string) => boolean) | undefined,
): Taken {
  const same = sameNames(snapshot)
  let kept = takenFrom.get(same)
  if (kept === undefined) takenFrom.set(same, (kept = { by: new Map(), held: 0 }))
  let known = kept.by.get(takes)
  if (known === undefined) {
    const taken = (scan === null ? snapshot : startingWith(snapshot, scan)).filter(takes)
    const unnamed = new Set(names === undefined ? [] : taken.filter((rel) => !names(rel)))
    known = { taken, unnamed }
    // `**/x` takes every path: one such list per package would hold the repository for each.
    const size = taken.length + unnamed.size
    if (kept.held + size <= TAKEN_HELD * snapshot.length) {
      kept.held += size
      kept.by.set(takes, known)
    }
  }
  return known
}

/** The first folder above `rel`, from the root, that is in `folders`. */
function folderIn(rel: string, folders: { has(dir: string): boolean }): string | undefined {
  for (let i = rel.indexOf('/'); i !== -1; i = rel.indexOf('/', i + 1)) {
    const dir = rel.slice(0, i)
    if (folders.has(dir)) return dir
  }
  return undefined
}
const inFolders = (rel: string, folders: { has(dir: string): boolean }): boolean =>
  folderIn(rel, folders) !== undefined

/** Folders beside the projects `restStands` looks at before one listing costs less. */
const MAX_BESIDE_DIRS = 1000

/** The first listing of the same names: what follows from names alone is remembered by it. */
export function sameNames(listed: readonly string[]): readonly string[] {
  return namesOf.get(listed) ?? listed
}

/** Every directory holding a listed path, `''` for the root, once per listing. */
const listedDirsMemo = new WeakMap<readonly string[], Set<string>>()
export function listedDirs(of: readonly string[]): Set<string> {
  const listed = sameNames(of)
  let dirs = listedDirsMemo.get(listed)
  if (dirs !== undefined) return dirs
  dirs = new Set([''])
  for (const rel of listed) {
    for (let i = rel.lastIndexOf('/'); i > 0; i = rel.lastIndexOf('/', i - 1)) {
      const dir = rel.slice(0, i)
      if (dirs.has(dir)) break
      dirs.add(dir)
    }
  }
  listedDirsMemo.set(listed, dirs)
  return dirs
}

/** The first index of sorted `paths` not below `key`. */
export function lowerBoundOf(paths: readonly string[], key: string): number {
  let lo = 0
  let hi = paths.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (paths[mid]! < key) lo = mid + 1
    else hi = mid
  }
  return lo
}

/** What git listed as the run began, root-relative. */
export interface ListedAtStart {
  /** The tracked links. */
  readonly links: readonly string[]
  /** The untracked and edited files; undefined when git did not say. */
  readonly loose: readonly string[] | undefined
  /** The ignored paths, a folder with its `/`. */
  readonly ignored: readonly string[]
}

interface AskedIgnored {
  stamp: string
  ignored: boolean
  isDir: boolean
}

export class GitFilesCache extends Map<string, readonly string[]> {
  /**
   * vx's own directories inside the workspace (the run's cache directory),
   * spelled under the workspace root as the run spells it: no input, even
   * where a glob walks an ignored prefix on disk.
   */
  vxDirs: readonly string[] = []
  private changed = new Map<string, string[]>()
  /**
   * Per-project trusted index OIDs: absolute path → git blob OID, for
   * tracked regular files whose working-tree state matched the index
   * at populate time (per one `git status --porcelain` snapshot).
   * These feed `Cache.key` via `CacheKeyInput.fileHashes` so a clean
   * tree derives input hashes with zero reads / stats / SQLite.
   *
   * Dropped wholesale on `set` / `delete`: a mid-run re-enumeration
   * proves the project's tree changed, and index OIDs can't be
   * re-trusted without a fresh status — the per-file fallback
   * (`Cache.memo.hashFile`) computes the identical blob OID from disk, so
   * dropping is a pure perf concession, never a correctness one.
   */
  private oids = new Map<string, OidSlot>()
  /** Per partition, `filesDigest`'s answer and the snapshot and OIDs it describes. */
  private digests = new Map<string, PartitionDigest>()
  /**
   * Set when `populateGitFilesCache` stored a WORKSPACE-WIDE partition
   * (any loaded task declares `inputs.workspaceFiles`). Null when the
   * feature is unused — every workspace-partition hook below is then a
   * no-op, so unused-feature behavior stays byte-identical.
   */
  private wsRoot: string | null = null
  /** The workspace's root, listed as one or not. */
  top: string | null = null
  /**
   * Whether the worktree had any uncommitted changes at populate time,
   * derived from the SAME `git status --porcelain` spawn that prunes
   * dirty paths from the trusted-OID set. Lets the Tier-3 invocation
   * record report `dirty` without a SECOND status spawn. `null` until
   * populate runs, or when the status spawn failed (non-repo).
   */
  private dirty: boolean | null = null
  /**
   * Absolute paths, as git's lossy decoding spells them, of enumerated
   * files whose names are not UTF-8 (`decodeGitZ`). Such a name cannot
   * be opened from a string, so `resolveFiles` refuses one it would fold.
   */
  private undecodable = new Set<string>()
  /**
   * What git tracks, by absolute path, within `trackedScopes`: a file there
   * no clean deletes (`committedIn`). Filled by the
   * enumeration, and per directory on demand for one it did not cover.
   * Built on the first question: a run that cleans nothing asks none, and
   * 125,000 paths joined and hashed were ~90 ms of a warm 5,000-project run.
   */
  private tracked = new Set<string>()
  private trackedPending: (() => Iterable<string>)[] = []
  private trackedScopes: string[] = []
  /**
   * Under `core.ignorecase` (macOS's default volume) git's `Foo.txt` is the
   * disk's `foo.txt` after a rename git never saw, so paths are compared
   * case-folded. Decided at the first note: the run's `git var -l` (false
   * there when the disk does not fold case, `ignoreCaseLies`), else
   * the platform.
   */
  private foldCase: boolean | undefined

  private trackedKey(abs: string): string {
    this.foldCase ??=
      this.vars === null
        ? process.platform === 'darwin'
        : gitBool(this.vars.get('core.ignorecase')) === true
    return this.foldCase ? abs.toLowerCase() : abs
  }

  noteTracked(scopes: readonly string[], absPaths: readonly string[]): void {
    this.noteTrackedLater(scopes, () => absPaths)
  }

  /** `noteTracked`, the paths asked for only when a clean asks about one. */
  noteTrackedLater(scopes: readonly string[], absPaths: () => Iterable<string>): void {
    this.trackedPending.push(absPaths)
    this.trackedLists.push({ base: '', rels: absPaths })
    this.trackedScopes.push(...scopes)
  }

  /**
   * `noteTrackedLater` for the enumeration's list, `base` + each of `rels`
   * absolute: asked by binary search, with no set built. The set took the
   * first clean of a cold run 19 ms (38k paths), with the first wave of
   * tasks waiting behind it. Under a case-folding compare it becomes the set.
   */
  noteTrackedSorted(scopes: readonly string[], base: string, rels: readonly string[]): void {
    this.trackedSorted.push({ base, rels, checked: false })
    this.trackedLists.push({ base, rels: () => rels })
    this.trackedScopes.push(...scopes)
  }

  private trackedSorted: { base: string; rels: readonly string[]; checked: boolean }[] = []

  private isTracked(abs: string): boolean {
    if (this.trackedSorted.length > 0 && this.trackedKey('A') !== 'A') {
      for (const { base, rels } of this.trackedSorted.splice(0))
        this.trackedPending.push(() => rels.map((r) => base + r))
    }
    if (this.trackedPending.length > 0) {
      for (const paths of this.trackedPending.splice(0))
        for (const p of paths()) this.tracked.add(this.trackedKey(p))
    }
    for (const list of this.trackedSorted) {
      if (!abs.startsWith(list.base)) continue
      if (!list.checked) {
        list.checked = true
        // Git's byte order is not always the code-unit order `<` compares.
        for (let i = 1; i < list.rels.length; i++)
          if (list.rels[i - 1]! > list.rels[i]!) {
            list.rels = [...list.rels].sort()
            break
          }
      }
      const rel = abs.slice(list.base.length)
      if (list.rels[lowerBoundOf(list.rels, rel)] === rel) return true
    }
    return this.tracked.has(this.trackedKey(abs))
  }

  /**
   * The files git tracks at or under `heads` (absolute, sorted) that `takes`
   * by their path from `root`: kept per `key`, as no task tracks a file.
   */
  trackedUnder(
    root: string,
    heads: readonly string[] | undefined,
    key: string,
    takes: (rel: string) => boolean,
  ): readonly string[] {
    let found = this.trackedFound.get(key)
    if (found !== undefined) return found
    const tops = (heads ?? ['']).map((h) => path.join(root, h))
    if (!tops.every((top) => this.covers(top))) this.listRepo(root, [root])
    for (const top of tops) {
      const repo = nestedRepoOf(top, root)
      if (repo !== undefined) this.listNested(repo)
    }
    // One found on the way is visited too: a submodule holds submodules.
    for (const link of this.gitlinks)
      if (tops.some((top) => link.startsWith(top)) && existsSync(path.join(link, '.git')))
        this.listNested(link)
    const rels = this.trackedRels(root)
    const out = new Set<string>()
    for (const h of heads ?? [''])
      for (let i = lowerBoundOf(rels, h); rels[i]?.startsWith(h) === true; i++)
        if (takes(rels[i]!)) {
          const abs = path.join(root, rels[i]!)
          if (!this.gitlinks.has(abs)) out.add(abs)
        }
    found = [...out].sort()
    this.trackedFound.set(key, found)
    return found
  }

  /** Every path noted as tracked, from `root` and in order: `tracked` holds them case-folded. */
  private trackedRels(root: string): readonly string[] {
    const lists = this.trackedLists
    if (this.trackedAll?.of !== lists.length || this.trackedAll.root !== root) {
      const base = root.endsWith(path.sep) ? root : root + path.sep
      let rels: readonly string[]
      const [only] = lists
      // As a rule the enumeration's one list, in order as it is.
      if (lists.length === 1 && only!.base === base) rels = inOrder([...only!.rels()])
      else {
        const all = new Set<string>()
        for (const list of lists)
          for (const rel of list.rels())
            if ((list.base + rel).startsWith(base)) all.add((list.base + rel).slice(base.length))
        rels = [...all].sort()
      }
      this.trackedAll = { root, of: lists.length, rels }
    }
    return this.trackedAll.rels
  }

  private readonly trackedLists: { base: string; rels: () => Iterable<string> }[] = []
  private trackedAll: { root: string; of: number; rels: readonly string[] } | undefined
  private readonly trackedFound = new Map<string, readonly string[]>()

  /**
   * The state of `rels`, paths a declaration names that git lists nothing
   * for: absent, or a file's stat, read now, as a task may write one unsaid.
   * Undefined for a folder, a link, or a file just written.
   */
  unlistedRecords(root: string, rels: readonly string[]): string | undefined {
    const now = Date.now()
    let out = ''
    for (const rel of rels) {
      const st = lstatOrAbsent(path.join(root, rel))
      const record = st === undefined ? `${rel}\0absent` : statRecord(rel, st, now, 0)
      if (record === undefined) return undefined
      out += `\0${record}`
    }
    return out
  }

  /** Each of `files` (absolute, git's own) as `filesDigest` names it; undefined when one's stat proves nothing. */
  trackedRecords(root: string, files: readonly string[]): string | undefined {
    const now = Date.now()
    let out = ''
    for (const abs of files) {
      const st = this.statOf(abs)
      const record = st === undefined ? 'absent' : statRecord(abs, st, now, root.length)
      if (record === undefined) return undefined
      out += `${record}:${this.stagedOid(abs) ?? ''}\n`
    }
    return out
  }

  /** The gitlinks git listed, absolute: each holds a repository of its own. */
  private readonly gitlinks = new Set<string>()
  /** The nested repositories listed, by the state of their index then. */
  private readonly nestedListed = new Map<string, string | undefined>()
  /** The files their index names only since it was first listed. */
  private readonly nestedSince = new Set<string>()

  noteGitlinks(workspaceRoot: string, gitlinks: Iterable<string>): void {
    this.top = workspaceRoot
    for (const link of gitlinks) this.gitlinks.add(link)
  }

  private covers(dir: string): boolean {
    return this.trackedScopes.some((s) => dir === s || dir.startsWith(s + path.sep))
  }

  private listRepo(dir: string, scopes: readonly string[], env = gitEnv()): void {
    const { files, gitlinks } = listTracked(dir, env)
    this.noteTracked(scopes, files)
    for (const link of gitlinks) this.gitlinks.add(link)
  }

  /** What the repository at `repo`, nested in the workspace's, tracks: its own git says, again once its index moved. */
  private listNested(repo: string): void {
    const stamp = indexStampOf(path.join(gitFolderOf(repo), 'index'))
    if (this.nestedListed.has(repo) && this.nestedListed.get(repo) === stamp) return
    if (this.nestedListed.has(repo))
      for (const abs of listTracked(repo, outsideRepoEnv()).files)
        if (!this.isTracked(abs)) this.nestedSince.add(abs)
    this.nestedListed.set(repo, stamp)
    this.listRepo(repo, [], outsideRepoEnv())
  }

  /**
   * Whether git tracks a file under `dir`: committed (or `git add`ed)
   * files are the user's, never cleaned (2026-10-14: "never
   * delete committed file"). A directory no enumeration covered (a
   * nested repository, a cache no enumeration filled) is listed once.
   * git lists a submodule as its gitlink path alone, so a file under a
   * tracked directory holding its own `.git` is committed too; not under
   * a tracked file a directory replaced. Not under a tracked symlink
   * (`dist -> real`): git tracks no file through one, and as an ancestor
   * it kept every file past it, so each miss saved the earlier runs'
   * files. Its target's own name is asked (`committedPastLinks`). The
   * lstat is fresh per clean (a task may replace the link) and only for
   * a tracked ancestor.
   */
  committedIn(dir: string): (abs: string) => boolean {
    let listed = false
    let repo: string | undefined
    let lookedMs = 0
    const gitlinks = new Map<string, boolean>()
    // The folders no tracked path is at or above, below `dir`: the files of
    // one share the walk up, until git lists more.
    const free = new Set<string>()
    let lists = 0
    const since = this.trackedSince(dir)
    // Folders git was asked of already: a file there needs no list of all under `dir`.
    const asked = new Set<string>()
    // Of one burst: a task may clone a repository between two.
    const outside = new Set<string>()
    let outsideMs = 0
    const wasAsked = (at: string): boolean => {
      if (asked.has(at)) return true
      if (this.top === null || !this.covers(at)) return false
      const now = performance.now()
      if (now - outsideMs > 5) {
        outside.clear()
        outsideMs = now
      }
      // Kept for good only where no folder above was taken from the burst.
      const fresh = outside.size === 0
      if (nestedRepoOf(at, this.top, outside) !== undefined) return false
      if (fresh) asked.add(at)
      return true
    }
    return (abs) => {
      if (!listed && !wasAsked(path.dirname(abs))) {
        listed = true
        // A project at or in a checked-out submodule: the outer index holds
        // its gitlink alone, at or above `dir`, so no file under `dir` read
        // as committed and the clean deleted the submodule's committed
        // outputs. Its own git lists them. Looked for up to the workspace
        // root: a run of that one project lists no more than its folder.
        repo = this.top === null ? undefined : nestedRepoOf(dir, this.top)
        if (repo === undefined && !this.covers(dir)) this.listRepo(dir, [dir])
      }
      // A pull may bring files while its task waits; one look answers a burst.
      if (repo !== undefined && performance.now() - lookedMs > 5) {
        this.listNested(repo)
        lookedMs = performance.now()
      }
      if (lists !== this.trackedLists.length) {
        lists = this.trackedLists.length
        free.clear()
      }
      let above = false
      for (let p = abs; p.length > dir.length; p = path.dirname(p)) {
        if (free.has(p)) break
        if (!this.isTracked(p)) continue
        if (p === abs) return true
        above = true
        // Only a gitlink holds committed files: a checked-out submodule or
        // embedded repository, a directory with its own `.git`. A tracked
        // file a directory replaced (`dist` committed, now `dist/`) kept
        // every untracked file under it from the clean and in the key.
        let gitlink = gitlinks.get(p)
        if (gitlink === undefined) {
          gitlink = lstatOrAbsent(p)?.isDirectory() === true && existsSync(path.join(p, '.git'))
          gitlinks.set(p, gitlink)
        }
        if (gitlink) return true
      }
      if (!above) free.add(path.dirname(abs))
      return since(abs)
    }
  }

  /** Whether git tracks `abs` only since the listing: no key of this run names it. */
  broughtSince(abs: string): boolean {
    if (this.nestedSince.has(abs)) return true
    if (!this.indexMoved()) return false
    for (let p = abs; p !== path.dirname(p); p = path.dirname(p))
      if (this.isTracked(p)) return false
    return true
  }

  /** Whether git's index, written since the listing, names `abs` no more. */
  droppedSince(abs: string): boolean {
    const { listedIndex, top } = this
    if (top === null || listedIndex === undefined) return false
    if (indexStampOf(listedIndex.file) === listedIndex.stamp) return false
    // Another repository's: this index names none of its files.
    if (nestedRepoOf(path.dirname(abs), top) !== undefined) return false
    this.trackedNow.lookedMs = -Infinity
    // From the top: its own folder may be gone with it.
    if (this.trackedSince(top)(abs)) return false
    const now = this.trackedNow
    // Git's spelling may be another one, where the disk takes both.
    now.names ??= new Set([...(now.byDir.get(top) ?? [])].map((f) => this.trackedKey(f)))
    return !now.names.has(this.trackedKey(abs))
  }

  /**
   * Whether git's index names a file under `dir` that the listing does not: a
   * `git pull` during a run brings one, and the clean before a task still
   * waiting its turn deleted it. Git is asked once each time its index moved.
   */
  private trackedSince(dir: string): (abs: string) => boolean {
    return (abs) => {
      const { listedIndex, trackedNow: now } = this
      if (listedIndex === undefined) return false
      // Asked of each file of a clean: one stat answers a burst.
      const ms = performance.now()
      if (ms - now.lookedMs > 5) {
        now.lookedMs = ms
        const stamp = indexStampOf(listedIndex.file)
        if (stamp !== now.stamp) this.trackedNow = { stamp, lookedMs: ms, byDir: new Map() }
      }
      const { stamp, byDir } = this.trackedNow
      if (stamp === undefined || stamp === listedIndex.stamp) return false
      const { top } = this
      let files = byDir.get(dir)
      if (files === undefined) {
        // One listing of all once many folders ask: a spawn each held up a big run.
        const whole = byDir.size >= TRACKED_ONE_BY_ONE && top !== null
        const at = whole && nestedRepoOf(dir, top) === undefined ? top : dir
        files = byDir.get(at) ?? new Set(listTracked(at, listingEnv(at, top ?? at)).files)
        byDir.set(at, files).set(dir, files)
      }
      return files.has(abs)
    }
  }

  /** What `trackedSince` last asked, by folder, and the index it asked. */
  private trackedNow: TrackedNow = { lookedMs: -Infinity, byDir: new Map() }

  /**
   * When the enumeration that vouched for `oids` started (ms since the
   * epoch): an index OID says what a file held when `git status` looked,
   * so a file changed since may hold something else. Unset on
   * a cache no enumeration filled; its OIDs are then re-checked by content.
   */
  enumeratedAtMs: number | undefined
  private marks: GitMarks | undefined
  /** What the moves of `HEAD` up to a state of its log touched (root-relative), or `all`. */
  private touched: { at: number | string; files: 'all' | readonly string[] } | undefined

  /** Remember where `HEAD`'s log ends, and without one what `git switch` and `git stash` move. */
  noteGitMarks(root: string): Promise<void> | undefined {
    const facts = repoFacts(root)
    if (facts === null) return undefined
    const log = path.join(facts.gitDir, 'logs', 'HEAD')
    const common = path.resolve(root, facts.commonDir)
    // Reftable writes neither `HEAD` nor `refs/` nor a log file: its table lists alone move.
    const lists = [...new Set([facts.gitDir, common])].map((d) =>
      path.join(d, 'reftable', 'tables.list'),
    )
    const tables = existsSync(lists.at(-1)!)
    const paths = tables ? lists : [path.join(facts.gitDir, 'HEAD'), path.join(common, 'refs')]
    const size = tables ? -1 : sizeOf(log)
    const rules = [
      path.join(common, 'config'),
      path.join(common, 'info', 'exclude'),
      ...globalGitFiles(),
    ]
    const marks: GitMarks = {
      root,
      log,
      size,
      ...(tables ? {} : { stash: stashIn(root, common) }),
      commonDir: common,
      paths,
      were: paths.map(markOf),
      tables,
      rules,
      rulesWere: rules.map(markOf),
    }
    this.marks = marks
    if (!tables) return undefined
    // One made while they are counted may be in the count.
    const proc = Bun.spawn({ ...stashAsked(root), stdin: 'ignore', stderr: 'ignore' })
    return Promise.all([movesLogged(root), new Response(proc.stdout).text()]).then(([n, stash]) => {
      if (!paths.every((p, i) => markOf(p) === marks.were[i])) return
      marks.logged = n
      marks.stash = stash
    })
  }

  /**
   * Whether git may have written files below `dir` since the enumeration: a
   * file of the other branch came and went without a trace but its folder's
   * ctime. `HEAD`'s log has a line for every move; a commit's writes no file.
   */
  switchedSince(sinceMs: number, dir: string): boolean {
    return this.switchedSinceKey(sinceMs, dir, sinceMs)
  }

  /**
   * `switchedSince`, for a key taken at `keyedMs`: nothing where git has not
   * moved `HEAD` since then. A task before may have cloned, merged or reset,
   * and the key was taken of what that left.
   */
  switchedSinceKey(sinceMs: number, dir: string, keyedMs: number): boolean {
    const { marks } = this
    if (marks === undefined) return false
    const nested = nestedRepoOf(dir, marks.root)
    if (nested !== undefined && headMovedIn(nested, keyedMs)) return true
    const size = marks.tables ? -1 : sizeOf(marks.log)
    let at: number | string = size
    if (marks.size < 0 || size < marks.size) {
      const now = marks.paths.map(markOf)
      const moved = now.some(
        (mark, i) =>
          mark !== marks.were[i] && movedLately([marks.paths[i]!], keyedMs, FILE_HASH_RACY_MS),
      )
      if (!moved || !marks.tables) return moved
      at = now.join('\0')
    }
    if (size === marks.size && !marks.tables) return false
    if (keyedMs > sinceMs && !movedLately([marks.log, ...marks.paths], keyedMs)) return false
    if (this.touched?.at !== at) {
      const moves = marks.tables
        ? movesInTables(marks.root, marks.logged)
        : movesPast(marks.log, marks.size)
      this.touched = { at, files: moves === undefined ? 'all' : movedBetween(marks.root, moves) }
    }
    const { files } = this.touched
    if (files === 'all') return true
    const rel = relPosix(marks.root, dir)
    return files.some((f) => rel === '' || f.startsWith(`${rel}/`))
  }

  /** The same of any submodule, wherever it lies. */
  submoduleSwitchedSince(sinceMs: number): boolean {
    for (const link of this.gitlinks) if (headMovedIn(link, sinceMs)) return true
    return false
  }

  /**
   * Whether files `awaySince` tells of may still have been away at `sinceMs`:
   * git moved `HEAD` since, or the newest stash is not the one of the run's
   * start, as `git stash apply` brings its files back and moves nothing.
   */
  awayStill(sinceMs: number): boolean {
    const { marks } = this
    if (marks === undefined) return false
    if (movedLately([marks.log, ...marks.paths], sinceMs)) return true
    const { root, commonDir, stash } = marks
    const now = marks.tables
      ? Bun.spawnSync({ ...stashAsked(root), stderr: 'ignore' }).stdout.toString()
      : stashIn(root, commonDir)
    return now !== stash
  }

  /**
   * When git may have had files there that lie there neither at the run's start
   * nor now: from one move of `HEAD` to a later one, or since a stash, which its
   * `pop` ends with no line. Undefined for one move, such as a pull.
   */
  awaySince(sinceMs: number, dir: string): { from: number; to: number } | undefined {
    if (!this.switchedSince(sinceMs, dir)) return undefined
    const { root, log, size, tables, logged } = this.marks!
    if (size < 0 && !tables) return undefined
    const moves = tables ? movesInTables(root, logged) : movesPast(log, size)
    if (moves === undefined) return { from: -Infinity, to: Infinity }
    const wrote = moves.filter(wroteFiles)
    const stashed = wrote.some((m) => m.before === m.after)
    if (wrote.length < 2 && !stashed) return undefined
    const at = wrote.map((m) => m.atMs)
    // `GIT_COMMITTER_DATE` dates a move too: one outside the run says nothing.
    const now = Date.now()
    if (at.some((ms) => ms === undefined || ms < sinceMs - 1000 || ms > now))
      return { from: -Infinity, to: Infinity }
    // Dated to the second, once its files are written, which takes a large
    // checkout seconds.
    const ms = at as number[]
    return { from: Math.min(...ms) - 5000, to: stashed ? Infinity : Math.max(...ms) + 1000 }
  }

  /**
   * The declared outputs (root-relative globs) git ignores whole, asked
   * once per run beside the enumeration: no key reads them, so a reader
   * beside their producer keys up front (`dependsOnSiblingOutputs`).
   */
  ignoredOutputs: ReadonlySet<string> = new Set()
  /**
   * Where a link may lead a reader into a root output (`rootOutputLinks`):
   * each such link and what it names, workspace-relative.
   */
  outputLinks: readonly string[] = []
  /** The links, loose files and ignored paths git listed as the run began (`lateKeys`). */
  listedAtStart: ListedAtStart | undefined
  /** Each link a reader may meet a dependency's outputs through, and what it names (`readerLinks`). */
  readerLinks: ReadonlyMap<string, string> = new Map()
  private ignoredHeads: { of: ReadonlySet<string>; heads: ReadonlySet<string> } | undefined
  /** A task wrote a `.gitignore`: what git ignored at the start may be listed now. */
  private rulesWritten = false

  /** Per path asked about: a file git named as new there, and the rule files it did so under. */
  private readonly named = new Map<string, { file: string; stamp: string }>()
  noteNew(asked: string, file: string): void {
    this.named.set(asked, { file, stamp: ruleFilesStamp(file) })
  }
  /** The file git named as new at or below `asked`, by rule files that still stand. */
  knownNew(asked: string): string | undefined {
    const known = this.named.get(asked)
    return known?.stamp === undefined || known.stamp !== ruleFilesStamp(known.file)
      ? undefined
      : known.file
  }

  /**
   * Whether `rel` (root-relative) is, or lies under, a path `ignoredOutputs`
   * found ignored: `src/gen.ts`, or the `dist/` of `dist/*.js`. No listing
   * holds one, so a write there moves none.
   */
  underIgnoredOutput(rel: string): boolean {
    if (this.ignoredOutputs.size === 0 || this.rulesWritten) return false
    if (this.ignoredHeads?.of !== this.ignoredOutputs) {
      const heads = new Set<string>()
      for (const g of this.ignoredOutputs)
        for (const ask of ignoreProbes(g) ?? []) if (!ask.deep) heads.add(ask.dir)
      this.ignoredHeads = { of: this.ignoredOutputs, heads }
    }
    const { heads } = this.ignoredHeads!
    for (let at = rel; at !== ''; at = at.slice(0, Math.max(0, at.lastIndexOf('/'))))
      if (heads.has(at)) return this.rulesStand(at)
    return false
  }

  /** How many partitions were dropped: an unsaid write, of a `.gitignore` maybe. */
  private drops = 0
  /** Per ignored head, the `drops` its rule files were last looked at after. */
  private readonly standing = new Map<string, number>()

  /** Whether every `.gitignore` over the ignored `head` is as the enumeration read it. */
  private rulesStand(head: string): boolean {
    if ((this.standing.get(head) ?? 0) === this.drops) return true
    this.standing.set(head, this.drops)
    const { root } = this.ignored!
    const since = this.enumeratedAtMs ?? 0
    for (let dir = path.dirname(path.join(root, head)); ; dir = path.dirname(dir)) {
      const file = path.join(dir, '.gitignore')
      const st = lstatOrAbsent(file)
      if (
        st === undefined
          ? this.isTracked(file) || this.namedIgnored(file)
          : st.ctimeMs >= since - racyWindowMs(st.ctimeMs, FILE_HASH_RACY_MS)
      )
        this.rulesWritten = true
      if (this.rulesWritten || dir === root || dir === path.dirname(dir)) break
    }
    return !this.rulesWritten
  }

  /** Per folder asked about (absolute): the rule files it was asked under, and git's answer. */
  private readonly askedIgnored = new Map<string, AskedIgnored>()

  private ignoredSet: { of: readonly string[]; set: ReadonlySet<string> } | undefined
  /**
   * Whether the run's one `git status` named `abs` itself ignored, by rule
   * files that still stand: a `.env.local` in each package had git asked
   * once per task, before its save.
   */
  private listedIgnored(abs: string): boolean {
    return (
      !this.rulesWritten &&
      (this.namedIgnored(abs) || this.namedIgnored(`${abs}/`)) &&
      this.rulesStand(abs.slice(this.ignored!.base!.length))
    )
  }

  /** Whether the run's `git status` named `abs` itself ignored: it was there then. */
  namedIgnored(abs: string): boolean {
    const ig = this.ignored
    if (ig?.base === undefined || !abs.startsWith(ig.base)) return false
    if (this.ignoredSet?.of !== ig.paths) this.ignoredSet = { of: ig.paths, set: new Set(ig.paths) }
    return this.ignoredSet.set.has(abs.slice(ig.base.length))
  }

  /** Whether git said, in this run, that it ignores `abs`, by rule files that still stand. */
  knownIgnored(abs: string): boolean {
    if (this.listedIgnored(abs)) return true
    const known = this.askedIgnored.get(abs)
    if (known !== undefined)
      return known.ignored && known.stamp === ruleFilesStamp(abs, known.isDir)
    if (this.ignoredNames.size === 0) return false
    const isDir = lstatOrAbsent(abs)?.isDirectory() === true
    return (
      this.ignoredNames.has(byNameKey(abs, isDir)) &&
      // `git add -f`, and not there when it was listed.
      !this.isTracked(abs) &&
      (!isDir || lstatOrAbsent(path.join(abs, '.git')) === undefined)
    )
  }

  /**
   * The `byNameKey` of each path a rule on names alone (`coverage/`,
   * `*.tsbuildinfo`) ignored: asked per package, 1,000 `coverage` folders
   * took 27 s instead of 10 s.
   */
  private readonly ignoredNames = new Set<string>()

  /** Names `learnsIgnored` had git asked about, and how many more it may. */
  private readonly askedNames = new Set<string>()
  private asksLeft = 8

  /**
   * Whether git, asked now, ignores the new `rel` of `root`. Once per name: an
   * uncached step that leaves a `.lintcache` in each package had git list
   * each package again. A few names a run, or files of a name each cost more.
   */
  learnsIgnored(root: string, rel: string): boolean {
    const abs = path.join(root, rel)
    const isDir = lstatOrAbsent(abs)?.isDirectory() === true
    const key = byNameKey(abs, isDir)
    if (this.asksLeft === 0 || this.askedNames.has(key)) return false
    this.askedNames.add(key)
    this.asksLeft--
    this.askIgnored(root, [rel], false)
    return this.knownIgnored(abs)
  }

  /**
   * Remember that git ignores `rels`, paths of `root` it was just asked for
   * and did not name. It is asked once more, for the rule and because a
   * folder may only be empty: a build's undeclared `.cache/` had each
   * task after it list the project.
   */
  noteIgnored(root: string, rels: readonly string[]): void {
    this.askIgnored(root, rels, true)
  }

  private askIgnored(root: string, rels: readonly string[], unlisted: boolean): void {
    const asks: { at: string; abs: string; stamp: string; isDir: boolean }[] = []
    for (const rel of rels) {
      const abs = path.join(root, rel)
      const st = lstatOrAbsent(abs)
      if (st === undefined) continue
      const isDir = st.isDirectory()
      const stamp = ruleFilesStamp(abs, isDir)
      if (this.askedIgnored.get(abs)?.stamp === stamp) continue
      asks.push({ at: rel, abs, stamp, isDir })
    }
    if (asks.length === 0) return
    // With a `/` git also says yes for a rule on what the folder holds (`gen/*`), which a `!`
    // may take back in part (`!gen/index.ts`).
    const hit = checkIgnoreSync(
      root,
      asks.flatMap((a) => (a.isDir ? [a.at, `${a.at}/`] : [a.at])),
    )
    for (const { at, abs, stamp, isDir } of asks) {
      const byRule = hit?.has(at) === true
      const holds = isDir && !byRule && hit?.has(`${at}/`) === true && ignoresAllIn(abs)
      this.askedIgnored.set(abs, { stamp, ignored: byRule || holds || (unlisted && !isDir), isDir })
      const rule = byRule ? gitignoreRuleOf(hit!, at) : undefined
      if (rule !== undefined && rulesName(rule, abs, isDir) && rulesOnlyIgnore(abs))
        this.ignoredNames.add(byNameKey(abs, isDir))
    }
  }

  /** What `git status --ignored=matching` named, root-relative and sorted, and the root. */
  private ignored: IgnoredListing | null = null
  setIgnored(root: string, paths: readonly string[]): void {
    const base =
      path.sep === '/' && path.isAbsolute(root) && path.normalize(root) === root
        ? root.endsWith('/')
          ? root
          : `${root}/`
        : undefined
    this.ignored = { root, base, paths, asked: new Map() }
  }

  /**
   * Whether git ignores a new file directly in `dir` (absolute) while it
   * reports an ignored path under it: `gen/*` beside a kept `gen/.gitkeep`,
   * or `gen/` with a force-added file. Such a directory is ignored in all
   * but the files git lists, so naming it is asking for its ignored files
   * too. A pattern that ignores only some names (`*.generated.js` in a
   * listed `src`) answers false. Asked once per directory per enumeration,
   * and only where status named an ignored path under it, or once a command may
   * have written undeclared files.
   */
  newFilesIgnored(dir: string): boolean {
    const ig = this.ignored
    if (ig === null) return false
    // Asked once per project a run keys: `path.relative` was ~2 ms of
    // 1,601 (2026-11-07). Below a normalized root, a path with no `.`
    // segment and no doubled or trailing slash is its rest.
    const rel =
      ig.base !== undefined &&
      dir.startsWith(ig.base) &&
      !dir.includes('/.') &&
      !dir.includes('//') &&
      !dir.endsWith('/')
        ? dir.slice(ig.base.length)
        : relPosix(ig.root, dir)
    if (rel === '' || rel.startsWith('../')) return false
    let known = ig.asked.get(rel)
    if (known !== undefined) return known
    const under = `${rel}/`
    const lo = lowerBoundOf(ig.paths, under)
    known = false
    const answered = ig.answered?.get(rel)
    if (answered !== undefined) known = answered
    else if (ig.paths[lo]?.startsWith(under) === true) {
      // Every directory this question can be asked of, in one spawn: a
      // workspaceFiles glob per package (vueuse's `packages/core/**`) asked
      // for each, and each spawn was ~2 ms (11 of a no-op, 2026-11-10).
      if (!ig.batched) {
        ig.batched = true
        const dirs = ancestorDirs(ig.paths, ig.asked)
        if (dirs !== undefined && dirs.length > 1) {
          const hit = newFilesIgnoredIn(ig.root, dirs)
          for (const d of dirs) ig.asked.set(d, hit.has(d))
          const batched = ig.asked.get(rel)
          if (batched !== undefined) return batched
        }
      }
      known = newFilesIgnoredIn(ig.root, [rel]).size > 0
    } else if (!this.undeclaredWrites) return false
    else {
      // On a fresh checkout nothing lies there as the run begins: the file a
      // generator then made was in no key, and the first build came back for good.
      const dirs = [...new Set([rel, ...(this.namedDirs?.() ?? [])])].filter(
        (d) => !ig.asked.has(d) && !d.startsWith('../'),
      )
      this.namedDirs = undefined
      const hit = checkIgnoreSync(ig.root, dirs.map(freshProbe))
      if (hit !== null) for (const d of dirs) ig.asked.set(d, hit.has(freshProbe(d)))
      // One it refuses, past a link, fails them all.
      known = hit?.has(freshProbe(rel)) ?? newFilesIgnoredIn(ig.root, [rel]).size > 0
    }
    ig.asked.set(rel, known)
    return known
  }

  /** Every folder the run's tasks name outright, root-relative: asked of git in one go. */
  namedDirs: (() => readonly string[]) | undefined

  /** Whether a command that may write undeclared files ran: an answer from before it may not hold. */
  get undeclaredWrites(): boolean {
    return this.drops > 0
  }

  /**
   * git's answer for a new file directly in each of `dirs` (root-relative),
   * asked with the run's other `check-ignore` while git enumerated:
   * `newFilesIgnored` reads it instead of a spawn of its own on the key
   * path (vueuse: one `check-ignore` of ~2-4 ms, 2026-11-10). Held until
   * the next enumeration.
   */
  answerNewFilesIgnored(dirs: readonly string[], ignored: (dir: string) => boolean): void {
    if (this.ignored !== null) this.ignored.answered = new Map(dirs.map((d) => [d, ignored(d)]))
  }

  get undecodableNames(): ReadonlySet<string> {
    return this.undecodable
  }

  markUndecodable(absPaths: readonly string[]): void {
    for (const p of absPaths) this.undecodable.add(p)
  }

  /** Per workspace root, files its snapshot's `git status` saw on disk with no OID to trust, absolute. */
  private readonly presentPaths = new Map<string, ReadonlySet<string>>()

  setPresent(root: string, absPaths: readonly string[]): void {
    this.presentPaths.set(root, new Set(absPaths))
  }

  /**
   * Whether git's status saw `abs` on disk as the snapshot was taken: an
   * untracked or edited file. A clean one has a trusted OID; any other (a
   * deletion, a sparse or flagged path, a nested repository's file, a
   * failed status) is not known to have been there.
   */
  presentAtSnapshot(abs: string): boolean {
    for (const present of this.presentPaths.values()) if (present.has(abs)) return true
    return false
  }

  /** Tracked files git's status named and did not see on disk, absolute; one met there since leaves (`statOf`). */
  private gonePaths = new Set<string>()

  setGone(absPaths: readonly string[]): void {
    this.gonePaths = new Set(absPaths)
  }

  /** Whether git's status listed `abs` as deleted as the snapshot was taken, and no look since met it. */
  goneAtSnapshot(abs: string): boolean {
    return this.gonePaths.has(abs)
  }

  setWorkspaceRoot(root: string): void {
    this.wsRoot = root
  }

  /** Aggregate worktree dirtiness from the populate-time status spawn. */
  get worktreeDirty(): boolean | null {
    return this.dirty
  }

  setWorktreeDirty(dirty: boolean | null): void {
    this.dirty = dirty
  }

  /** The populate's `git var -l`, for `configValue`. */
  private vars: Map<string, string> | null = null

  setGitVars(listing: string | null): void {
    this.vars = listing === null ? null : gitVarList(listing)
  }

  /**
   * A config key's value as `git config --get` answers it (the last one),
   * from the populate's `git var -l`: null when the config has none,
   * undefined when no listing was read.
   */
  configValue(key: string): string | null | undefined {
    return this.vars === null ? undefined : (this.vars.get(key) ?? null)
  }

  markOutputsChanged(projectDir: string, relPaths: readonly string[]): void {
    this.recordChanged(projectDir, relPaths)
    // The workspace-wide partition sees the same files under
    // root-relative names; forward so a downstream workspaceFiles
    // task can't reuse a snapshot its globs could now contradict.
    if (this.wsRoot !== null && this.wsRoot !== projectDir) {
      this.recordChanged(
        this.wsRoot,
        relPaths.map((rel) =>
          path.relative(this.wsRoot!, path.resolve(projectDir, rel)).split(path.sep).join('/'),
        ),
      )
    }
  }

  /**
   * Record root-anchored changed paths (cleaned/restored workspace
   * outputs) against EVERY partition that can see them: the workspace
   * partition under their root-relative names, and any project
   * partition whose dir contains them (workspace outputs may land
   * inside other projects' dirs — the no-boundary escape hatch).
   */
  markWorkspaceOutputsChanged(workspaceRoot: string, relPaths: readonly string[]): void {
    if (relPaths.length === 0) return
    // An uncached task's end dropped every partition: no `recordChanged` below
    // notes these writes, and a key taken since reads them all the same.
    this.forgetFacts({ dir: workspaceRoot, rels: relPaths })
    if (this.has(workspaceRoot)) this.recordChanged(workspaceRoot, relPaths)
    // Up from each path, never over every partition: a root output per
    // package made that packages squared.
    const under = new Map<string, string[]>()
    for (const rel of relPaths) {
      const abs = path.resolve(workspaceRoot, rel)
      for (let dir = path.dirname(abs); ; dir = path.dirname(dir)) {
        if (dir !== workspaceRoot && this.has(dir)) {
          const rels = under.get(dir)
          if (rels === undefined) under.set(dir, [relPosix(dir, abs)])
          else rels.push(relPosix(dir, abs))
        }
        if (dir === path.dirname(dir)) break
      }
    }
    for (const [dir, rels] of under) this.recordChanged(dir, rels)
  }

  /**
   * Drop what the workspace-wide partition (if one exists) says of `dir`, a
   * project whose command may have written undeclared files there: only a
   * fresh enumeration can see them. The names it lists elsewhere still stand
   * for a declaration that reaches no such folder (`rootStands`); dropped
   * whole, builds sharing one root file had git list the repository 400 times
   * in a run of 800 packages. Every file's index OID goes: each is named by its
   * own stat. No-op when the feature is unused.
   */
  invalidateWorkspacePartition(dir?: string): void {
    const root = this.wsRoot
    if (root === null) return
    const listed = this.get(root)
    const rel = dir === undefined ? '' : relPosix(root, dir)
    if (listed === undefined || rel === '' || rel.startsWith('..')) {
      this.delete(root)
      return
    }
    const pending = this.changed.get(root)
    const atMs = this.rootListedAtMs
    const written = [...this.rootWritten, rel]
    const relisted = [...this.rootRelisted]
    this.drop(root, dir)
    // A list of its own: what is remembered by the old one names old bytes.
    // In order where that is known: an untracked file comes last in git's.
    const ordered = sortedMemo.get(listed)
    const names = [...(ordered ?? listed)]
    if (ordered !== undefined) sortedMemo.set(names, names)
    namesOf.set(names, sameNames(ordered ?? listed))
    this.set(root, names)
    if (pending !== undefined) this.changed.set(root, pending)
    this.rootListedAtMs = atMs
    for (const w of written) this.rootWritten.add(w)
    for (const w of relisted) this.rootRelisted.add(w)
  }

  /** Projects (root-relative) a command may have added files to since the workspace partition named theirs. */
  private readonly rootWritten = new Set<string>()
  /** Those whose names it took again since it was listed (`spliceRoot`). */
  private readonly rootRelisted = new Set<string>()
  /** When that listing began (ms epoch); undefined: not known, so it never outlives such a command. */
  private rootListedAtMs: number | undefined
  /** `rootStands`' answer for each head, until the next such command. */
  private readonly standingHeads = new Map<string, boolean>()

  /**
   * Drop every listing over `file`, last changed at `changedMs`. The workspace
   * partition stays where its git began later: each build behind one new shared
   * file listed the whole repository again.
   */
  forgetListingsOf(file: string, changedMs: number): void {
    for (const dir of [...this.keys()]) {
      if (file !== dir && !file.startsWith(dir + path.sep)) continue
      if (
        dir === this.wsRoot &&
        this.rootListedAtMs !== undefined &&
        this.rootListedAtMs > changedMs
      )
        continue
      this.delete(dir)
    }
  }

  /** The workspace partition was listed by a git that began at `atMs`. */
  noteRootListed(atMs: number | undefined): void {
    this.forgetPlain()
    this.rootListedAtMs = atMs
  }

  /**
   * The projects (root-relative) to list again before the workspace partition
   * answers for `globs`, which reach `heads`; undefined: it must be listed whole.
   */
  rootUnsure(
    globs: readonly Bun.Glob[],
    heads: readonly string[] | undefined,
  ): readonly string[] | undefined {
    const root = this.wsRoot
    if (root === null || this.rootWritten.size === 0 || this.rootListedAtMs === undefined) return
    const pending = this.changed.get(root)
    const elsewhere = (rel: string): boolean =>
      !inFolders(rel, this.rootWritten) && globs.some((g) => g.match(rel))
    if (!this.has(root)) return undefined
    if (pending !== undefined && this.pendingMatch(root, pending, globs, takesNothingBack))
      if (pending.some(elsewhere)) return undefined
    const written = [...this.rootWritten]
    // Git may spell a name past ASCII another way than the disk does.
    if (written.some((dir) => !/^[ -~]*$/.test(dir))) return undefined
    const atMs = this.rootListedAtMs
    const stands = (head: string): boolean =>
      this.judgesAsAt(path.join(root, head === '' ? '' : path.dirname(head)), atMs) &&
      this.headStands(root, head, true)
    return (heads ?? ['']).every(stands) ? written : undefined
  }

  /** The workspace partition takes the names of the projects in `listed`, by root-relative path, for `globs`. */
  spliceRoot(listed: ReadonlyMap<string, readonly string[]>, globs: readonly Bun.Glob[]): void {
    const root = this.wsRoot!
    const old = this.get(root)!
    let names = inOrder(old as string[])
    for (const [dir, files] of listed) {
      const from = lowerBoundOf(names, `${dir}/`)
      // `0` follows `/`: the first name past the folder's.
      const to = lowerBoundOf(names, `${dir}0`)
      const now = inOrder([...files]).map((rel) => `${dir}/${rel}`)
      if (now.length === to - from && now.every((rel, i) => rel === names[from + i])) continue
      names = [...names.slice(0, from), ...now, ...names.slice(to)]
    }
    let pending = this.changed.get(root)
    // Filtered only for a declaration that takes one: every output saved is in it.
    if (pending !== undefined && this.pendingMatch(root, pending, globs, takesNothingBack))
      pending = pending.filter((rel) => !inFolders(rel, listed))
    if (names !== old) {
      const listedAtMs = this.rootListedAtMs
      const relisted = [...this.rootRelisted]
      const written = [...this.rootWritten]
      const oids = this.oidsFor(root)
      this.set(root, names)
      if (oids !== undefined) this.setOids(root, new Map(oids))
      this.rootListedAtMs = listedAtMs
      for (const dir of relisted) this.rootRelisted.add(dir)
      for (const dir of written) this.rootWritten.add(dir)
    }
    if (pending === undefined || pending.length === 0) this.changed.delete(root)
    else this.changed.set(root, pending)
    for (const dir of listed.keys()) {
      this.rootWritten.delete(dir)
      this.rootRelisted.add(dir)
    }
    this.standingHeads.clear()
  }

  /** The projects' root-relative folders: what a command writes in one is its own to say. */
  private projects: ReadonlySet<string> = new Set()
  setProjects(root: string, dirs: readonly string[]): void {
    this.projects = new Set(dirs.map((dir) => relPosix(root, dir)))
  }

  /** The folders in `abs` as of its ctime, for `restStands`. */
  private readonly foldersIn = new Map<string, { ctimeMs: number; names: readonly string[] }>()

  /** Whether no folder beside the projects, at or under `head`, took or lost a name since `atMs`. */
  private restStands(root: string, head: string, atMs: number): boolean {
    const moved = (st: Stats): boolean =>
      st.ctimeMs >= atMs - racyWindowMs(st.ctimeMs, FILE_HASH_RACY_MS)
    const listed = listedDirs(this.get(root)!)
    const queue = [head]
    for (let n = 0; n < queue.length; n++) {
      if (n === MAX_BESIDE_DIRS) return false
      const rel = queue[n]!
      const abs = path.join(root, rel)
      const st = lstatOrAbsent(abs)
      if (st === undefined || moved(st)) return false
      // Edited in place, it moves no folder.
      const rules = unlessBarred(() => lstatOrAbsent(path.join(abs, '.gitignore')) ?? null)
      // A folder this user may not enter (a database's, made by Docker): git names nothing in it.
      if (rules === undefined) continue
      if (rules !== null && moved(rules)) return false
      let known = this.foldersIn.get(abs)
      if (known?.ctimeMs !== st.ctimeMs) {
        let entries
        try {
          entries = readdirSync(abs, { withFileTypes: true })
        } catch {
          // Gone meanwhile, or not this user's to read: git says.
          return false
        }
        const names = entries
          .filter((e) => e.isDirectory() && e.name !== '.git' && e.name !== 'node_modules')
          .map((e) => e.name)
        this.foldersIn.set(abs, (known = { ctimeMs: st.ctimeMs, names }))
      }
      for (const name of known.names) {
        const at = rel === '' ? name : `${rel}/${name}`
        if (this.projects.has(at)) continue
        const own = path.join(root, at)
        if (
          !listed.has(at) &&
          (this.underIgnoredOutput(relPosix(this.top ?? root, own)) ||
            this.knownIgnored(own) ||
            this.learnsIgnored(root, at))
        )
          continue
        queue.push(at)
      }
    }
    return true
  }

  /** Whether the workspace partition still names every file at or under `heads` (`WsPlan.heads`). */
  private rootStands(root: string, heads: readonly string[] | undefined): boolean {
    if (this.rootWritten.size === 0 && this.rootRelisted.size === 0) return true
    return (heads ?? ['']).every((head) => {
      let stands = this.standingHeads.get(head)
      if (stands === undefined) this.standingHeads.set(head, (stands = this.headStands(root, head)))
      return stands
    })
  }

  /** `relisting`: the projects written in are about to be listed again. */
  private headStands(root: string, head: string, relisting = false): boolean {
    const within = (a: string, b: string): boolean => b === '' || a === b || a.startsWith(`${b}/`)
    let holds = head === ''
    for (const w of this.rootWritten) {
      if (relisting && within(head, w)) return true
      if (within(head, w) || within(w, head)) {
        if (!relisting) return false
        holds = true
      }
    }
    if (this.rootListedAtMs === undefined) return false
    // A file system's clock may lag this one by a tick.
    const before = this.rootListedAtMs - 50
    const probe = [path.posix.join(head, 'x')]
    if (realNames(root, probe) !== probe) return false
    for (const dir of this.rootRelisted) {
      if (within(head, dir)) return true
      if (within(dir, head)) holds = true
    }
    if (holds) return this.restStands(root, head, this.rootListedAtMs)
    const queue = [path.join(root, head)]
    // A listing costs about as much as this many folders.
    for (let n = 0; n < queue.length; n++) {
      if (n === 256) return false
      const st = lstatOrAbsent(queue[n]!)
      if (st === undefined) continue
      if (!st.isDirectory())
        return st.ctimeMs < before || underHeads(this.get(root)!, [head]).includes(head)
      // A name added or taken away since moves its folder's ctime.
      if (st.ctimeMs >= before) return false
      const entries = unlessBarred(() => readdirSync(queue[n]!, { withFileTypes: true }))
      // The listing refuses it by name, with what to do.
      if (entries === undefined) return false
      for (const e of entries) if (e.isDirectory()) queue.push(path.join(queue[n]!, e.name))
    }
    return true
  }

  /**
   * Drop the partition of each project that root outputs of `globs` may lie
   * in, listed or on its way.
   */
  deleteReached(globs: readonly string[]): void {
    const root = this.top
    const outs = globs.filter((g) => !g.startsWith('!'))
    const at = outs.map((g) => path.posix.join(staticPrefix(g), 'x'))
    // Behind a link the paths do not name the project they write in.
    if (root === null || realNames(root, at) !== at) {
      this.clear()
      return
    }
    const heads = at.map((p) => path.join(root, p).slice(0, -1))
    for (const dir of new Set([...this.keys(), ...this.relisting.keys()])) {
      // The folders alone tell most apart: every task asks of every project.
      const near = heads.some(
        (h) => h.startsWith(`${dir}/`) || dir.startsWith(h) || `${dir}/` === h,
      )
      if (near && outs.some((g) => mayWriteIn(g, relPosix(root, dir)))) this.delete(dir)
    }
  }

  private recordChanged(partitionDir: string, written: readonly string[]): void {
    this.rulesWritten ||= written.some((rel) => rel.endsWith('.gitignore'))
    const relPaths = realNames(partitionDir, written)
    if (relPaths === undefined) {
      this.delete(partitionDir)
      return
    }
    this.noteMove(partitionDir)
    this.forgetFacts({ dir: partitionDir, rels: relPaths })
    // A partition with no snapshot has nothing for a mark to invalidate
    // (`snapshotFor` answers undefined either way), so this guard bounds
    // memory for a project the enumeration left without a partition; it
    // is not a rule, and deleting it survives the whole core suite (item
    // 648).
    if (!this.has(partitionDir)) return
    const cur = this.changed.get(partitionDir)
    // One push per path: spread, ~700k outputs overflowed the stack.
    if (cur) for (const rel of relPaths) cur.push(rel)
    else this.changed.set(partitionDir, [...relPaths])
    // These paths just changed on disk; their index OIDs (if any) no
    // longer describe the working-tree content.
    this.oids.get(partitionDir)?.drop(relPaths.map((rel) => path.resolve(partitionDir, rel)))
  }

  /**
   * A digest of `snapshot`'s paths and index OIDs, when the enumeration
   * trusted an OID for every one, none is a symlink and every name decodes:
   * then the files a task resolves there, and what it folds for them, are
   * a function of this digest and its declaration (`filesToken`). Undefined
   * once the partition moved under it: a re-enumeration, a changed path in
   * the snapshot. A changed path outside it (a save's ignored `dist/`)
   * leaves it standing: the snapshot's files are as listed, and a task
   * whose globs take a changed path is refused by `snapshotFor` first. Six
   * in seven of a cold 8,002-task run's keys had no fold row (2026-11-11).
   */
  filesDigest(projectDir: string, snapshot: readonly string[]): string | undefined {
    const d = this.digests.get(projectDir)
    if (d === undefined || d.snapshot !== snapshot || this.get(projectDir) !== snapshot) return
    if (this.oids.get(projectDir) !== d.oids) return
    const pending = this.changed.get(projectDir)
    if (pending !== undefined && this.movesSnapshot(pending, snapshot)) return
    return d.digest()
  }

  /**
   * Whether a path of `pending` is one of `snapshot`'s. Each path read once
   * (the list only grows until a reset replaces it, as `pendingMatch`).
   */
  private movesSnapshot(pending: readonly string[], snapshot: readonly string[]): boolean {
    let seen = this.seen.get(pending)
    if (seen === undefined) this.seen.set(pending, (seen = { upTo: 0, moved: false }))
    if (seen.moved) return true
    if (seen.upTo === pending.length) return false
    let names = this.names.get(snapshot)
    if (names === undefined) this.names.set(snapshot, (names = new Set(snapshot)))
    for (; seen.upTo < pending.length; seen.upTo++)
      if (names.has(pending[seen.upTo]!)) return (seen.moved = true)
    return false
  }

  private readonly seen = new WeakMap<readonly string[], { upTo: number; moved: boolean }>()
  private readonly names = new WeakMap<readonly string[], ReadonlySet<string>>()

  /**
   * `filesDigest` for a `workspaceFiles` declaration: a digest of the paths
   * of the workspace partition `snapshot` that `takes`, each with its index
   * OID, or its stat and whether git tracks it where git vouches for none
   * (an untracked or edited file). Undefined where `filesDigest` would be:
   * the partition moved, a path is a link, undecodable, or written within
   * the racy window. Once per `key` and partition: tasks share declarations.
   */
  declarationDigest(
    root: string,
    snapshot: readonly string[],
    key: string,
    takes: (rel: string) => boolean,
    /** `WsPlan.scan`. */
    scan: readonly string[] | null = null,
    /** `WsPlan.names`. */
    names?: (rel: string) => boolean,
  ): string | undefined {
    if (this.get(root) !== snapshot) return
    // A marked path the declaration takes moved it, and its task lists the
    // partition again (`workspaceSnapshot`). One it does not take leaves its
    // files as listed: a sibling's `dist/` is no part of `meta/**`.
    const pending = this.changed.get(root)
    if (pending !== undefined && takesPending(pending, key, takes)) return
    // A listing taken after a write has no OID slot (`set`): each path is
    // vouched for by its stat, as an edited file is under one.
    const slot = this.oids.get(root)
    const memo: WeakMap<OidSlot | readonly string[], DeclHeld> =
      slot === undefined ? slotlessDigests : this.declDigests
    let held = memo.get(slot ?? snapshot)
    if (held === undefined)
      memo.set(slot ?? snapshot, (held = { digests: new Map(), records: new Map() }))
    if (held.digests.has(key)) return held.digests.get(key)
    const oids = slot?.map
    const base = root.endsWith(path.sep) ? root : root + path.sep
    // Declarations overlap (each package's reads the shared `meta/**`):
    // each path's record is made once for them all.
    const records = held.records
    let committed: ((abs: string) => boolean) | undefined
    const now = Date.now()
    let joined = ''
    let refused = false
    const { taken, unnamed } = takenOf(snapshot, takes, scan, names)
    for (const rel of taken) {
      if (unnamed.has(rel)) {
        // A plain file holds nothing: with `**/x`, any file edited anywhere moved the digest.
        const oid = oids?.get(base + rel)
        if (oid !== undefined ? !oid.startsWith('120000:') : this.isPlain(base + rel)) continue
      }
      let record = records.get(rel)
      if (record === undefined) {
        const abs = base + rel
        const oid = oids?.get(abs)
        if (this.undecodable.has(abs) || oid?.startsWith('120000:') === true) record = null
        else if (oid !== undefined) record = `${rel}\0${oid}\n`
        else {
          const stat = statRecord(rel, this.statOf(abs), now, 0)
          committed ??= this.committedIn(root)
          record =
            stat === undefined ? null : `${stat}:${committed(abs) ? 'tracked' : 'untracked'}\n`
        }
        records.set(rel, record)
      }
      if (record === null) {
        refused = true
        break
      }
      joined += record
    }
    const digest = refused ? undefined : xxh3hex(joined)
    held.digests.set(key, digest)
    return digest
  }

  private readonly declDigests = new WeakMap<
    OidSlot,
    { digests: Map<string, string | undefined>; records: Map<string, string | null> }
  >()

  /**
   * A path's lstat, once until a partition moves: a path a project's digest
   * and a workspace declaration both name was stat'ed for each.
   */
  statOf(abs: string): Stats | undefined {
    if (this.stats.has(abs)) return this.stats.get(abs)
    const st = lstatOrAbsent(abs)
    this.stats.set(abs, st)
    // Put back since: a key may fold it, and its next deletion is one of this run.
    if (st !== undefined) this.gonePaths.delete(abs)
    return st
  }

  private readonly stats = new Map<string, Stats | undefined>()

  /**
   * Whether `abs` is a file and no link, asked again only once a command of
   * its project ended, as the listing takes that project's names again: a
   * declaration that reaches each folder asks it of every file, and each
   * uncached test and each save had all asked again.
   */
  isPlain(abs: string): boolean {
    if (this.plain.get(abs)?.stands === true) return true
    try {
      if (this.statOf(abs)?.isFile() !== true) return false
    } catch {
      // Not this user's to look at: no input either (`dirLinkInput`).
      return false
    }
    const root = this.wsRoot
    const project = root === null ? '' : (folderIn(relPosix(root, abs), this.projects) ?? '')
    let part = this.plainParts.get(project)
    if (part === undefined) this.plainParts.set(project, (part = { stands: true }))
    this.plain.set(abs, part)
    return true
  }

  /** Each path `isPlain` said yes of, and the project it lies in, `''` for none. */
  private readonly plain = new Map<string, { readonly stands: boolean }>()
  private readonly plainParts = new Map<string, { stands: boolean }>()

  /** A command may have written in the project at `dir`, or anywhere: what lies in no project goes with each. */
  private forgetPlain(dir?: string): void {
    const project = dir === undefined ? undefined : this.projectAt(dir)
    if (project !== undefined) for (const at of [project, '']) this.forgetPlainPart(at)
    else for (const at of [...this.plainParts.keys()]) this.forgetPlainPart(at)
  }

  private forgetPlainPart(project: string): void {
    const part = this.plainParts.get(project)
    if (part !== undefined) part.stands = false
    this.plainParts.delete(project)
  }

  /** The root-relative folder of the project that holds `dir`. */
  private projectAt(dir: string): string | undefined {
    return this.wsRoot === null
      ? undefined
      : folderIn(`${relPosix(this.wsRoot, dir)}/`, this.projects)
  }

  /**
   * A file's key identity (`hashFile`'s answer), once until a write the
   * run marks moves it (`forgetFacts`). Tasks share
   * inputs: with no index OID to trust (a `.gitattributes` setting `text`
   * drops them all), each of vueuse's 1,300 files was stat'ed and looked
   * up once per task that reads it, 7,000 times a run (2026-11-11).
   */
  identityOf(abs: string): string | undefined {
    return this.identities.get(abs)
  }

  /** Which facts `learnIdentities` may keep: a write since moves it. */
  get factsEpoch(): number {
    return this.epoch
  }

  /**
   * Keep identities hashed while the facts stood at `epoch`. Hashed before
   * a write and kept after it, one would outlive the bytes it names.
   */
  learnIdentities(ids: ReadonlyMap<string, string>, epoch: number): void {
    if (epoch !== this.epoch) return
    for (const [abs, id] of ids) this.identities.set(abs, id)
  }

  private readonly identities = new Map<string, string>()

  /**
   * When the run last marked `abs` written (ms epoch: a restore's or a save's
   * outputs, a clean), dropping its identity: a key taken since read its bytes.
   */
  writtenAtMs(abs: string): number | undefined {
    return this.writtenAt.get(abs)
  }

  private readonly writtenAt = new Map<string, number>()
  private epoch = 0

  /**
   * Every file fact the run holds, when a write may have moved one.
   * `written`: what moved, when the run knows each path (a save's or a
   * restore's marked outputs): only those identities go, so a restore's few
   * files do not send every later key back to hash the whole workspace.
   * `'listed'`: a partition listed again, which writes nothing. Absent:
   * anything may have moved (an undeclared write), and every identity goes.
   */
  private forgetFacts(written?: { dir: string; rels: readonly string[] } | 'listed'): void {
    this.stats?.clear()
    if (written === undefined) this.identities?.clear()
    else if (written !== 'listed') {
      const at = Date.now()
      for (const rel of written.rels) {
        const abs = path.resolve(written.dir, rel)
        this.identities.delete(abs)
        this.plain.delete(abs)
        this.writtenAt.set(abs, at)
      }
      // A cached command ended there: it may have written what it does not declare.
      const project = this.projectAt(written.dir)
      if (project !== undefined) this.forgetPlainPart(project)
    }
    // Undefined only under `super()`: there is no fact yet to outlive.
    if (this.epoch !== undefined) this.epoch++
  }

  noteFilesDigest(
    projectDir: string,
    snapshot: readonly string[],
    digest: () => string | undefined,
  ): void {
    this.digests.set(projectDir, {
      snapshot,
      oids: this.oids.get(projectDir),
      digest: once(digest),
    })
  }

  /**
   * The index OID of a tracked file `git status` named changed, by absolute
   * path: what git holds for it, not its bytes on disk. Undefined for any
   * other file.
   */
  stagedOid(abs: string): string | undefined {
    return this.stagedOids.get(abs)
  }

  /**
   * Every `stagedOid` answer, by absolute path. A task's write the run did
   * not mark (`clear`, `delete`) may have been a `git add`: the index's stamp
   * is then asked once, and an index that moved is asked for each path again.
   * An editor's `git status` rewrites it too, with every blob as it was.
   */
  get stagedOids(): ReadonlyMap<string, string> {
    if (!this.stagedChecked && this.staged.size > 0) {
      this.stagedChecked = true
      const index = this.stagedIndex
      const stamp = indexStampOf(index?.file)
      if (stamp !== index?.stamp) {
        this.staged = stillStaged(this.staged)
        if (index !== undefined && stamp !== undefined) this.stagedIndex = { ...index, stamp }
      }
    }
    return this.staged
  }

  setStaged(
    staged: Map<string, string>,
    index: { file: string; stamp: string } | undefined,
    filtered: ReadonlySet<string> = new Set(),
    indexMoved = false,
  ): void {
    this.staged = staged
    this.stagedIndex = index
    this.listedIndex = index
    // One `git add` beside the listing: what it moved is asked, or every
    // committed output already built was keyed by its bytes and built again.
    this.stagedChecked = !indexMoved
    this.filtered = filtered
  }

  /**
   * Whether a checkout writes other bytes for a changed file than its blob
   * holds (Git LFS, `core.autocrlf true`): no key folds its index OID.
   */
  isFiltered(abs: string): boolean {
    return this.filtered.has(abs)
  }

  private filtered: ReadonlySet<string> = new Set()
  private staged = new Map<string, string>()
  private stagedIndex: { file: string; stamp: string } | undefined
  private stagedChecked = true
  private listedIndex: { file: string; stamp: string } | undefined

  /** Whether git wrote its index since the listing, with nothing learned from it (`stagedOids` learns). */
  indexMoved(): boolean {
    const { listedIndex } = this
    if (listedIndex !== undefined && indexStampOf(listedIndex.file) !== listedIndex.stamp)
      return true
    for (const [file, stamp] of this.nestedIndexes) if (indexStampOf(file) !== stamp) return true
    return false
  }

  /** The index of each repository below the workspace's (a submodule) that holds a task's outputs, as its first command began. */
  private readonly nestedIndexes = new Map<string, string | undefined>()

  /** The repository `dir` lies in, where it is one below the workspace's. */
  nestedRepo(dir: string): string | undefined {
    return this.top === null ? undefined : nestedRepoOf(dir, this.top)
  }

  /** The repository `dir` lies in and its index, where it is one below the workspace's. */
  nestedIndex(dir: string, workspaceRoot: string): { repo: string; file: string } | undefined {
    const repo = nestedRepoOf(dir, workspaceRoot)
    return repo === undefined ? undefined : { repo, file: path.join(gitFolderOf(repo), 'index') }
  }

  /** `indexMoved` looks at the index of `dir`'s own repository too, where it has one. */
  watchNested(dir: string, workspaceRoot: string): void {
    const file = this.nestedIndex(dir, workspaceRoot)?.file
    if (file !== undefined && !this.nestedIndexes.has(file))
      this.nestedIndexes.set(file, indexStampOf(file))
  }

  /**
   * Whether git began to write its index after `st`'s file was last written:
   * a `git add` does, a checkout writes the file under the index's lock.
   */
  indexBegunAfter(st: Stats): boolean {
    const index = this.listedIndex === undefined ? undefined : lstatOrAbsent(this.listedIndex.file)
    // Zero where the disk keeps no such time.
    return index !== undefined && index.birthtimeMs > st.ctimeMs
  }

  /**
   * When the git command that holds the index's lock now took it (ms), or
   * undefined. `until`: it has written its index there, so no file after that
   * is its own (`git commit -a` holds the lock while its editor is open).
   */
  indexLocked(): { at: number; until: number } | undefined {
    if (this.listedIndex === undefined) return undefined
    const lock = lstatOrAbsent(`${this.listedIndex.file}.lock`)
    if (lock === undefined) return undefined
    return {
      // Zero where the disk keeps no such time.
      at: lock.birthtimeMs || lock.mtimeMs,
      until: lock.size === 0 ? Number.POSITIVE_INFINITY : lock.mtimeMs,
    }
  }

  /** Where git keeps the index this run was listed from. */
  indexFile(): string | undefined {
    return this.listedIndex?.file
  }

  /**
   * The index as it lies: which one it is, and when (ms) git began it (0
   * where the disk keeps no such time) and put it there.
   */
  indexNow(): { id: string; from: number; to: number } | undefined {
    return this.listedIndex === undefined ? undefined : this.indexAt(this.listedIndex.file)
  }

  /** The same of the index `file`, a nested repository's. */
  indexAt(file: string): { id: string; from: number; to: number } | undefined {
    const st = lstatOrAbsent(file)
    if (st === undefined) return undefined
    const { ino, birthtimeMs: from, ctimeMs: to } = st
    return { id: `${ino}:${from}:${to}`, from, to }
  }

  /**
   * What git's index holds for `abs`, where the file held those very bytes at
   * the listing: no status named it changed and no filter or line-end rule
   * reaches it.
   */
  cleanAtListing(abs: string): string | undefined {
    return this.clean(abs)
  }

  noteClean(clean: (abs: string) => string | undefined): void {
    this.clean = clean
  }

  private clean: (abs: string) => string | undefined = () => undefined

  /** Trusted index OIDs for a project (abs path → oid), if any survive. */
  oidsFor(projectDir: string): ReadonlyMap<string, string> | undefined {
    return this.oids.get(projectDir)?.map
  }

  setOids(projectDir: string, oids: Map<string, string>): void {
    this.oids.set(projectDir, new OidSlot(() => oids))
  }

  /** What builds the project's OIDs when a read first asks. */
  setLazyOids(projectDir: string, build: () => Map<string, string>): void {
    this.oids.set(projectDir, new OidSlot(build))
  }

  /**
   * Each file of `snapshot` by its absolute path, filled as callers spell
   * them: one string per file for the run, however many memo keys resolve
   * it and whether the OID map names it too. Each spelled its own: a cold
   * 9,603-task run held ~96,000 path strings for ~32,000 files.
   */
  absPaths(snapshot: readonly string[]): Array<string | undefined> {
    let paths = this.abs.get(snapshot)
    if (paths === undefined) this.abs.set(snapshot, (paths = []))
    return paths
  }

  private readonly abs = new WeakMap<readonly string[], Array<string | undefined>>()

  /**
   * `list(dir)` for `take`, one at a time per partition: uncached tasks each
   * drop theirs, and the listings after them ran one after the other on the
   * thread that starts tasks. Thrown away when `dir` moved meanwhile, or when
   * git failed: the reader then lists it itself, and says why it cannot.
   */
  relisted(
    dir: string,
    list: () => Promise<GitLsResult>,
    take: (ls: GitLsResult) => void,
  ): Promise<void> {
    const at = this.moves(dir)
    const running = this.relisting.get(dir)
    if (running?.at === at) return running.done
    const done = list().then(
      (ls) => {
        if (this.moves(dir) === at) take(ls)
      },
      () => {},
    )
    const mine = { at, done }
    this.relisting.set(dir, mine)
    return done.finally(() => {
      if (this.relisting.get(dir) === mine) this.relisting.delete(dir)
    })
  }

  private readonly relisting = new Map<string, { at: number; done: Promise<void> }>()
  /** How often each partition was marked or dropped, `''` for all of them. */
  private readonly movesOf = new Map<string, number>()
  private readonly moves = (dir: string): number =>
    (this.movesOf.get(dir) ?? 0) + (this.movesOf.get('') ?? 0)
  private noteMove(dir: string): void {
    this.movesOf?.set(dir, (this.movesOf.get(dir) ?? 0) + 1)
  }

  /** Snapshot if still valid for these input globs; undefined → re-spawn. */
  snapshotFor(
    projectDir: string,
    inputGlobs: readonly Bun.Glob[],
    /** What the declaration takes back (`!dist/**`), one function per declaration. */
    excluded: (rel: string) => boolean = takesNothingBack,
    /** Of a `workspaceFiles` declaration, `WsPlan.heads`. */
    heads?: readonly string[],
  ): readonly string[] | undefined {
    const snap = this.get(projectDir)
    if (snap === undefined) return undefined
    if (projectDir === this.wsRoot && !this.rootStands(projectDir, heads)) return undefined
    const pending = this.changed.get(projectDir)
    if (pending !== undefined && this.pendingMatch(projectDir, pending, inputGlobs, excluded))
      return undefined
    return snap
  }

  /**
   * How far each glob has read a `changed` list, -1 once it matched: the
   * list only grows until a reset replaces it, so each glob reads each path
   * once. Every task asked again from the start: 9000 tasks writing into
   * one project cost 10 s of reads (2026-10-25).
   */
  private readonly read = new WeakMap<
    readonly string[],
    Map<(rel: string) => boolean, Map<Bun.Glob, number>>
  >()

  private pendingMatch(
    dir: string,
    pending: readonly string[],
    globs: readonly Bun.Glob[],
    excluded: (rel: string) => boolean,
  ): boolean {
    const root = this.ignored?.root
    // A listing never holds a path in a folder git ignores whole.
    const unlisted = (rel: string): boolean =>
      excluded(rel) ||
      (root !== undefined && this.underIgnoredOutput(relPosix(root, path.join(dir, rel))))
    let read = this.read.get(pending)
    if (read === undefined) this.read.set(pending, (read = new Map()))
    let upTo = read.get(excluded)
    if (upTo === undefined) read.set(excluded, (upTo = new Map()))
    for (const g of globs) {
      let i = upTo.get(g) ?? 0
      if (i < 0) return true
      for (; i < pending.length; i++)
        if (g.match(pending[i]!) && !unlisted(pending[i]!)) {
          upTo.set(g, -1)
          return true
        }
      upTo.set(g, i)
    }
    return false
  }

  /** Per partition listed again: when that listing began (ms epoch). */
  private readonly listedAt = new Map<string, number>()
  /** Per dropped partition: its last listing. */
  private readonly dropped = new Map<string, { files: readonly string[]; atMs: number }>()

  /** The partition of `dir`, just set, is from a listing begun at `atMs`. */
  noteListedAt(dir: string, atMs: number): void {
    this.listedAt.set(dir, atMs)
  }

  /** What `dir` held when it was last listed, and when: names a write may have moved since. */
  lastListed(dir: string): { files: readonly string[]; atMs: number } | undefined {
    // One that stands but was marked: a build that writes files git holds had
    // git asked once per package on every fresh clone.
    const files = this.get(dir)
    const atMs = this.listedAt.get(dir) ?? this.enumeratedAtMs
    if (files !== undefined && atMs !== undefined) return { files, atMs }
    return this.dropped.get(dir)
  }

  private keepLast(dir: string, files: readonly string[]): void {
    // Unset only under `super()`, which deletes nothing.
    const atMs = this.listedAt.get(dir) ?? this.enumeratedAtMs
    if (atMs !== undefined) this.dropped.set(dir, { files, atMs })
  }

  /**
   * Whether git still judges the names under `dir` as it did at `atMs`: no
   * rule file at or above it moved, up to the repository's top, nor the
   * index. False in a repository below the workspace's: its index is another.
   */
  judgesAsAt(dir: string, atMs: number): boolean {
    const root = this.top
    const facts = root === null ? null : repoFacts(root)
    if (facts === null || facts.indexFile === '') return false
    const moved = (st: Stats | undefined): boolean =>
      st !== undefined && st.ctimeMs >= atMs - racyWindowMs(st.ctimeMs, FILE_HASH_RACY_MS)
    if (moved(lstatOrAbsent(path.resolve(root!, facts.indexFile)))) return false
    const { marks } = this
    if (marks === undefined || marks.rules.some((p, i) => markOf(p) !== marks.rulesWere[i]))
      return false
    const excludes = (marks.excludes ??= excludesFile(root!))
    if (excludes !== '') {
      const st = lstatOrAbsent(excludes)
      if (st === undefined || moved(st)) return false
    }
    for (let at = dir; ; at = path.dirname(at)) {
      const file = path.join(at, '.gitignore')
      const st = lstatOrAbsent(file)
      if (moved(st)) return false
      if (st === undefined) {
        if (this.isTracked(file) || this.namedIgnored(file)) return false
        // One git did not track may be gone: that moved its folder.
        if (at !== dir && moved(lstatOrAbsent(at))) return false
      }
      if (lstatOrAbsent(path.join(at, '.git')) !== undefined)
        return at === root || root!.startsWith(at === path.sep ? at : at + path.sep)
      if (at === path.dirname(at)) return false
    }
  }

  override set(key: string, value: readonly string[]): this {
    this.forgetFacts('listed')
    if (key === this.wsRoot) this.forgetRoot()
    this.listedAt?.delete(key)
    this.dropped?.delete(key)
    this.changed.delete(key)
    this.oids.delete(key)
    this.digests.delete(key)
    return super.set(key, value)
  }

  private forgetRoot(): void {
    this.rootWritten.clear()
    this.rootRelisted.clear()
    this.standingHeads.clear()
    this.rootListedAtMs = undefined
  }

  private readonly droppedAt = new Map<string, number>()
  private allDroppedAt = 0

  /**
   * When the listing of the project `dir` was last dropped (`delete`), or 0: a
   * key taken since listed its files anew and hashed them by content.
   */
  droppedAtMs(dir: string): number {
    return Math.max(this.droppedAt.get(dir) ?? 0, this.allDroppedAt)
  }

  override delete(key: string): boolean {
    return this.drop(key, key === this.wsRoot ? undefined : key)
  }

  /** `writtenIn`: the project a command may have written in; undefined: anywhere. */
  private drop(key: string, writtenIn: string | undefined): boolean {
    const files = this.get(key)
    if (files !== undefined) this.keepLast(key, files)
    this.droppedAt.set(key, Date.now())
    this.noteMove(key)
    this.drops++
    this.forgetFacts()
    this.forgetPlain(writtenIn)
    this.stagedChecked = false
    this.changed.delete(key)
    this.oids.delete(key)
    this.digests.delete(key)
    return super.delete(key)
  }

  override clear(): void {
    for (const [dir, files] of this) this.keepLast(dir, files)
    this.allDroppedAt = Date.now()
    this.noteMove('')
    this.drops++
    this.forgetFacts()
    this.forgetPlain()
    this.stagedChecked = false
    this.changed.clear()
    this.oids.clear()
    this.digests.clear()
    super.clear()
  }
}

const takesNothingBack = (): boolean => false

type DeclHeld = { digests: Map<string, string | undefined>; records: Map<string, string | null> }

/** `declarationDigest`'s memo for a listing with no OID slot, by the listing itself. */
const slotlessDigests = new WeakMap<readonly string[], DeclHeld>()

/**
 * How far each declaration (`key`) has read a `changed` list, -1 once it
 * took a path: each reads each path once, as `pendingMatch` does per glob.
 */
const declRead = new WeakMap<readonly string[], Map<string, number>>()

function takesPending(
  pending: readonly string[],
  key: string,
  takes: (rel: string) => boolean,
): boolean {
  let upTo = declRead.get(pending)
  if (upTo === undefined) declRead.set(pending, (upTo = new Map()))
  let i = upTo.get(key) ?? 0
  if (i < 0) return true
  for (; i < pending.length; i++)
    if (takes(pending[i]!)) {
      upTo.set(key, -1)
      return true
    }
  upTo.set(key, i)
  return false
}

/** No glob metacharacter — the entry names one exact path. */

export interface GitLsResult {
  /** cwd-relative paths — same visibility set as `--cached --others`. */
  files: string[]
  /**
   * cwd-relative path → index blob OID, for tracked regular files
   * (mode 100644 / 100755) and symlinks (120000) at stage 0 only. A
   * symlink's OID is the blob of its target string, which is exactly
   * what `Cache.memo.hashFile` computes for one, so the two paths agree.
   * Merge-conflict stages and gitlinks are excluded. NOT yet filtered
   * by working-tree dirtiness — callers intersect with `git status`
   * before trusting.
   */
  oids: Map<string, string>
  /** The stage-0 symlinks among `files`, trusted or not. */
  links: string[]
  /** Paths flagged skip-worktree / assume-unchanged (only when `-v` was passed). */
  flagged: Set<string>
  /** Gitlinks (mode 160000): a submodule or an embedded repository, one entry for its whole tree. */
  gitlinks: Set<string>
  /** cwd-relative paths whose names are not UTF-8, spelled lossily (`decodeGitZ`). */
  undecodable: string[]
}

/**
 * git's `-z` output as text, plus the NUL-separated records that were not
 * UTF-8. git prints a path's bytes as they are, and a lossy decode turns
 * `x\xffy` into `x\ufffdy`, which names no file: the name reached the
 * input set, failed the disk probe, and dropped out of the key silently,
 * so every edit to it was a hit (turborepo#9345). Nothing in vx can open a
 * path a string cannot spell, so such a record is kept (lossily, so a
 * glob still matches it) and named, for `resolveFiles` to refuse.
 *
 * The common output holds no U+FFFD at all. Measured on a 1.3 MB,
 * 15,000-record listing (min of 2,000, interleaved): the lossy decode plus
 * the U+FFFD check cost 0.17 ms against 0.10 for the `Response.text()` it
 * replaced, and the check alone 0.003; a fatal decode of the whole output
 * ran 0.73 ms at the median against 0.26. Only output holding a U+FFFD,
 * from an invalid byte or from a name that really holds one, is split at
 * its NULs and each record decoded fatally, which tells the two apart.
 */
function decodeGitZ(bytes: Uint8Array): { text: string; undecodable: Set<string> } {
  const undecodable = new Set<string>()
  const text = LOSSY_UTF8.decode(bytes)
  if (!text.includes('\ufffd')) return { text, undecodable }
  let start = 0
  for (let i = 0; i <= bytes.length; i++) {
    if (i < bytes.length && bytes[i] !== 0) continue
    const record = bytes.subarray(start, i)
    try {
      FATAL_UTF8.decode(record)
    } catch {
      undecodable.add(LOSSY_UTF8.decode(record))
    }
    start = i + 1
  }
  return { text, undecodable }
}

// A default decoder strips a leading U+FEFF: the first path git lists
// would lose it and name no file.
const LOSSY_UTF8 = new TextDecoder('utf-8', { ignoreBOM: true })
const FATAL_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

const UNOPENED = "warning: could not open directory '"
/** The reasons (ENOENT, ENOTDIR) git gives for a directory that was not there when it looked. */
const GONE = new Set(['No such file or directory', 'Not a directory'])

/**
 * Refuses a walk git did not finish. `could not open directory` is a
 * warning and the exit is 0, so the files under it were in no key: past
 * PATH_MAX (4096 bytes on Linux) an edit there was a stale hit. A directory
 * this user may not enter is left out as before: no task of theirs reads
 * under it either, and a root-owned volume beside the projects must not
 * stop every run. One it may enter but not list (`chmod 111`) is refused:
 * a task reads a file there by name, and an edit to it was a stale hit.
 * git cuts its message at 4096 bytes, so a long path comes with no
 * reason. `cwd`: where git ran; it names the directory from its work tree's top.
 */
function refuseUnopenedDirs(cwd: string, stderr: string): void {
  if (!stderr.includes(UNOPENED)) return
  const prefix = repoFacts(cwd)?.prefix ?? ''
  const top = path.resolve(
    cwd,
    ...prefix
      .split('/')
      .filter((s) => s !== '')
      .map(() => '..'),
  )
  for (const line of stderr.split('\n')) {
    if (!line.startsWith(UNOPENED)) continue
    const rest = line.slice(UNOPENED.length)
    const end = rest.indexOf("': ")
    const dir = end === -1 ? rest : rest.slice(0, end)
    const at = path.resolve(top, dir)
    // Gone since git read its parent (a run lock's staging directory in a
    // TMPDIR inside the workspace): no file is under it to miss. Only a
    // line git did not cut: a cut one may name a prefix of a real path.
    // Gone when git opened it and made again since (a task re-creating its
    // own output directory under another task's walk) is the same race:
    // git's reason says so, and it was refused as a path too long
    // (2026-11-10).
    if (end !== -1 && (GONE.has(rest.slice(end + 3).trim()) || vanished(at))) continue
    if (!canAccess(at, fsConstants.X_OK)) continue
    const shown = dir.length > 100 ? `${dir.slice(0, 40)}…${dir.slice(-40)}` : dir
    if (end !== -1 && !canAccess(at, fsConstants.R_OK))
      throw new UserError(
        `git could not list the directory ${shown}: it can be entered but not read, so no key would see the files under it. Give this user read permission on it, or ignore it in .gitignore.`,
        'VX_E_GIT',
      )
    throw new UserError(
      `git could not open the directory ${shown}, so no key would see the files under it. Shorten the path, or ignore it in .gitignore.`,
      'VX_E_GIT',
    )
  }
}

/** The workspace-relative paths `git status` named on stderr as `<path>: <reason>`. */
function unstatted(stderr: string, prefix: string): string[] {
  const out: string[] = []
  for (const line of stderr.split('\n')) {
    const at = line.lastIndexOf(': ')
    if (at <= 0 || line.startsWith('warning: ') || line.startsWith('error: ')) continue
    const rel = line.slice(0, at)
    if (rel.startsWith(prefix)) out.push(rel.slice(prefix.length))
  }
  return out
}

/** False only when `p` refuses this user `mode` (EACCES); any other error is no answer. */
function canAccess(p: string, mode: number): boolean {
  try {
    accessSync(p, mode)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'EACCES'
  }
}

function vanished(p: string): boolean {
  try {
    lstatSync(p)
    return false
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    return code === 'ENOENT' || code === 'ENOTDIR'
  }
}

/**
 * Run `git ls-files -s --others --exclude-standard -z .` in `cwd`.
 * One spawn yields BOTH the file list (identical visibility to the
 * pre-v20 `--cached --others` form, verified empirically: same set
 * including staged-but-deleted files; an unmerged path, listed there
 * once per stage, is listed once) AND each tracked file's index OID — the heart of the
 * Turbo-parity "hashes come from git's index" fast path. Throws a
 * `UserError` when git is unavailable or `cwd` isn't a git work
 * tree; vx requires git. `-z` survives filenames with newlines /
 * spaces. `paths`: only what lies at or under them, each a path as it is
 * spelled; none inside a nested repository, which git then names nowhere.
 */
export function runGitLsFiles(
  cwd: string,
  env = gitEnv(),
  paths: readonly string[] = ['.'],
): GitLsResult {
  let proc
  try {
    proc = Bun.spawnSync({
      cmd: lsFilesCmd(cwd, paths),
      env,
      cwd,
      stdout: 'pipe',
      stderr: 'pipe',
    })
  } catch (err) {
    throw gitSpawnRefusal(cwd, err)
  }
  return lsFilesResult(cwd, proc.exitCode, proc.stdout, proc.stderr)
}

/** `runGitLsFiles` over all of `cwd`, off the thread that starts tasks. */
export async function listGitFiles(cwd: string, env = gitEnv()): Promise<GitLsResult> {
  let proc
  try {
    proc = Bun.spawn({
      cmd: lsFilesCmd(cwd, ['.']),
      env,
      cwd,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    })
  } catch (err) {
    throw gitSpawnRefusal(cwd, err)
  }
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).bytes(),
    new Response(proc.stderr).bytes(),
    proc.exited,
  ])
  return lsFilesResult(cwd, exitCode, stdout, stderr)
}

const lsFilesCmd = (cwd: string, paths: readonly string[]): string[] => [
  executablePath('git'),
  ...gitCaseArgs(cwd),
  '--literal-pathspecs',
  'ls-files',
  '-s',
  '--others',
  '--exclude-standard',
  '-z',
  '--',
  ...paths,
]

/**
 * Whether `cwd` lies below a folder whose `.git` git passes by, no repository
 * (a fixture's lone `HEAD`). The one above answers there: `./` in that folder
 * itself, untracked, and nothing further down.
 */
function belowPassedBy(cwd: string): boolean {
  const from = realpathSync(cwd)
  const facts = repoFacts(from)
  if (facts === null) return false
  const top = path.resolve(from, facts.prefix.replace(/[^/]+/g, '..'))
  return nestedRepoOf(from, top) !== undefined
}

function lsFilesResult(
  cwd: string,
  exitCode: number,
  stdout: Uint8Array,
  stderr: Uint8Array,
): GitLsResult {
  if (exitCode !== 0) {
    // Not a work tree, or git failing in one: either way the inputs
    // cannot be enumerated, and the two have different fixes.
    throw gitFailure(cwd, 'ls-files', exitCode, new TextDecoder().decode(stderr).trim())
  }
  refuseUnopenedDirs(cwd, new TextDecoder().decode(stderr))
  const { text, undecodable } = decodeGitZ(stdout)
  const parsed = parseLsFilesOutput(text, undecodable)
  if (
    parsed.files.length === 0
      ? belowPassedBy(cwd)
      : parsed.files.includes('./') && !parsed.oids.has('./')
  ) {
    const found = walkFiles(cwd)
    const ignored = checkIgnoreSync(cwd, found, true)
    parsed.files = ignored === null ? found : found.filter((f) => !ignored.has(f))
  }
  const nested = expandNestedRepos(cwd, parsed.files, parsed.gitlinks)
  parsed.files = nested.files
  parsed.undecodable.push(...nested.undecodable)
  // Git prints untracked files before the tracked ones. Out of order, a task
  // whose globs name one folder still went through every path (`scanIndexes`).
  parsed.files = inOrder(parsed.files)
  return parsed
}

export function inOrder(files: string[]): string[] {
  for (let i = 1; i < files.length; i++) if (files[i - 1]! > files[i]!) return files.toSorted()
  return files
}

/**
 * The files git tracks under `dir`, absolute, and those that are gitlinks:
 * one `ls-files` of the index, no worktree walk. Outside a work tree (an embedder's temp dir) nothing
 * is tracked. A git that fails otherwise refuses: read as "nothing
 * tracked", every committed file under `dir` was the output clean's to
 * delete (2026-10-28).
 */
function listTracked(
  dir: string,
  env: Record<string, string>,
): { files: string[]; gitlinks: string[] } {
  let proc
  try {
    proc = Bun.spawnSync({
      cmd: [executablePath('git'), 'ls-files', '-s', '-z', '--', '.'],
      env,
      cwd: dir,
      stdout: 'pipe',
      stderr: 'pipe',
    })
  } catch (err) {
    throw gitSpawnRefusal(dir, err)
  }
  if (proc.exitCode !== 0) {
    const stderr = new TextDecoder().decode(proc.stderr).trim()
    if (/not a git repository/i.test(stderr)) return { files: [], gitlinks: [] }
    throw new UserError(
      `git ls-files failed (exit ${proc.exitCode}) in ${dir}: ${stderr || 'no output'}. Run it there to see why.`,
      'VX_E_GIT',
    )
  }
  const files: string[] = []
  const gitlinks: string[] = []
  // `<mode> <oid> <stage>\t<path>`; a conflicted file has a line per stage.
  for (const line of decodeGitZ(proc.stdout).text.split('\0')) {
    if (line.length === 0) continue
    const abs = path.join(dir, line.slice(line.indexOf('\t') + 1))
    if (files.at(-1) !== abs) files.push(abs)
    if (line.startsWith('160000 ')) gitlinks.push(abs)
  }
  return { files, gitlinks }
}

/**
 * Replace each nested repository in a listing — a gitlink (a submodule) or
 * an untracked `dir/` (an embedded repository) — with the files its OWN git
 * lists, prefixed by its path. The outer repository holds one entry for the
 * whole tree and none of its files, and a directory is no input, so a task
 * reading `vendor/lib/x.txt` under `**` folded nothing of it: an edit there
 * was a green hit on the old output while `git status` named the path. The
 * files carry no index OID from here, so they hash by content. A nested
 * repository with no `.git` (a submodule never initialised) has no files to
 * read and stays out. A listing with none is returned as it came.
 */
function expandNestedRepos(
  cwd: string,
  files: string[],
  gitlinks: ReadonlySet<string>,
): { files: string[]; undecodable: string[] } {
  let out: string[] | undefined
  const undecodable: string[] = []
  for (let i = 0; i < files.length; i++) {
    const rel = files[i]!
    const nested = rel.endsWith('/') ? rel.slice(0, -1) : gitlinks.has(rel) ? rel : undefined
    if (nested === undefined) {
      out?.push(rel)
      continue
    }
    out ??= files.slice(0, i)
    // An index entry with an empty path (a damaged index git still reads)
    // lists as `./`: the work tree itself, no nested repository. Listed
    // again, it recursed without end, deaf to SIGTERM.
    if (nested === '.') continue
    const abs = path.join(cwd, nested)
    if (!existsSync(path.join(abs, '.git'))) {
      // No repository answers for it: a submodule never initialised (empty)
      // or one whose `.git` was removed to vendor its files, the gitlink
      // left in the index and `git status` silent. Its files are what the
      // task reads, so a walk lists them; they hash by content (A-61).
      for (const f of walkFiles(abs)) out.push(`${nested}/${f}`)
      continue
    }
    let inner
    try {
      inner = runGitLsFiles(abs, outsideRepoEnv())
    } catch {
      // A `.git` git cannot open (a submodule's file naming a lost
      // `.git/modules` entry) answers as no `.git` does: by a walk. It
      // refused the whole run as "not inside a git work tree".
      for (const f of walkFiles(abs)) out.push(`${nested}/${f}`)
      continue
    }
    for (const f of inner.files) out.push(`${nested}/${f}`)
    for (const f of inner.undecodable) undecodable.push(`${nested}/${f}`)
  }
  return { files: out ?? files, undecodable }
}

/** Where the repository at `repo` keeps its index: its `.git`, or where that file points. */
function gitFolderOf(repo: string): string {
  const at = path.join(repo, '.git')
  try {
    const to = /^gitdir:\s*(.+)$/m.exec(readFileSync(at, 'utf8'))
    if (to !== null) return path.resolve(repo, to[1]!.trim())
  } catch {
    // A folder.
  }
  return at
}

/** The repository nested below `workspaceRoot` that `dir` (absent or not) is or lies in: the nearest `.git`. */
function nestedRepoOf(
  dir: string,
  workspaceRoot: string,
  /** Folders just found in none, which this look adds to: the folders of one output share the walk up. */
  outside?: Set<string>,
): string | undefined {
  const under = workspaceRoot + path.sep
  const looked: string[] = []
  for (let at = dir; at.startsWith(under) && outside?.has(at) !== true; at = path.dirname(at)) {
    if (existsSync(`${at}/.git`)) return at
    looked.push(at)
  }
  if (outside !== undefined) for (const at of looked) outside.add(at)
  return undefined
}

/**
 * Whether git may have written files since in the repository at `repo`, one
 * nested in the workspace's. Without a log of `HEAD`, a switch still writes
 * `HEAD`, a stash its ref and a reset `ORIG_HEAD`. A commit counts too. One
 * just before counts only where the clock cannot tell: the files listed are its own.
 */
function headMovedIn(repo: string, sinceMs: number): boolean {
  const at = gitFolderOf(repo)
  const files = ['logs/HEAD', 'reftable/tables.list', 'HEAD', 'refs/stash', 'ORIG_HEAD']
  return movedLately(
    files.map((file) => path.join(at, file)),
    sinceMs,
  )
}

/** Whether one of git's files was written since `sinceMs`. */
function movedLately(
  files: readonly string[],
  sinceMs: number,
  windowMs = FS_CLOCK_TICK_MS,
): boolean {
  return files.some((file) => {
    const st = lstatOrAbsent(file)
    return st !== undefined && writtenSince(st, sinceMs, windowMs)
  })
}

/**
 * The environment a listing of `dir` runs in: `outsideRepoEnv` when a
 * location variable is set and `dir` sits in a repository nested below
 * `workspaceRoot` (a `.git` at it or between), whose git must not read the
 * workspace repository's index; git's own environment otherwise.
 */
export function listingEnv(dir: string, workspaceRoot: string): Record<string, string> {
  if (![...LOCAL_REPO_ENV].some((name) => process.env[name] !== undefined)) return gitEnv()
  return nestedRepoOf(dir, workspaceRoot) === undefined ? gitEnv() : outsideRepoEnv()
}

/** Every file and symlink under `dir`, relative and `/`-separated; a `.git` is skipped, a link not followed. */
function walkFiles(dir: string, rel = '', out: string[] = []): string[] {
  let entries
  try {
    entries = readdirSync(path.join(dir, rel), { withFileTypes: true })
  } catch {
    return out
  }
  for (const e of entries) {
    // Nothing tracks a vendored tree's files; an install there is not one.
    if (e.name === '.git' || e.name === 'node_modules') continue
    const r = rel === '' ? e.name : `${rel}/${e.name}`
    // Into one list: a subtree's spread into push overflowed the stack past ~700k files.
    if (e.isDirectory()) walkFiles(dir, r, out)
    else out.push(r)
  }
  return out
}

// Each `ls-files -s -v` record is `[<flag> ]<mode> <oid> <stage>\t<path>` —
// the staged-entry form, with an optional cache-state letter (`H`, `S`,
// `h`, …) in front. `--others` paths print bare; with `-z`, core.quotePath
// quoting is off, so a bare path containing a literal tab still cannot
// match the fixed-form prefix. Both answers come from ONE spawn.
//
// `debug`, for a `--debug` listing: each record's recorded size (aligned
// with `records`) in, and each regular stage-0 entry's raw OID and size out.
function parseLsFilesOutput(
  records: string | readonly string[],
  undecodableRecords: ReadonlySet<string>,
  debug?: {
    sizes: readonly number[]
    ctimes: readonly number[]
    mtimes: readonly number[]
    indexed: Map<string, { oid: string; size: number; ctime: number; mtime: number }>
  },
  /** Whether a folder is on disk: a sparse checkout's absent ones hold no input. */
  onDisk?: (dir: string) => boolean,
): GitLsResult {
  let lastDir = ''
  let lastGone = false
  const files: string[] = []
  const oids = new Map<string, string>()
  const flagged = new Set<string>()
  const gitlinks = new Set<string>()
  const links: string[] = []
  const undecodable: string[] = []
  // One listing is read in place: a record per path split out of it, then
  // a regex match per record, was ~40 MB of garbage and 70 ms at 130,000
  // files, against ~40 ms for this scan (2026-11-23). A record array (the
  // `--debug` listing's) is scanned one record at a time.
  const text = typeof records === 'string' ? records : undefined
  const list = typeof records === 'string' ? undefined : records
  let next = 0
  for (let i = 0; ; i++) {
    let record: string
    let at: number
    let end: number
    if (text !== undefined) {
      if (next >= text.length) break
      at = next
      end = text.indexOf('\0', at)
      if (end < 0) end = text.length
      next = end + 1
      record = text
    } else {
      if (i >= list!.length) break
      record = list![i]!
      at = 0
      end = record.length
    }
    if (end === at) continue
    const head = stageHead(record, at, end)
    // `S`: skip-worktree. Its files come in a row per folder.
    if (onDisk !== undefined && head !== undefined && (head.flag === 83 || head.flag === 115)) {
      const slash = record.lastIndexOf('/', end - 1)
      if (slash > head.path) {
        const same = slash - head.path === lastDir.length && record.startsWith(lastDir, head.path)
        if (!same) {
          lastDir = record.slice(head.path, slash)
          lastGone = !onDisk(lastDir)
        }
        if (lastGone) continue
      }
    }
    const filePath = head === undefined ? record.slice(at, end) : record.slice(head.path, end)
    if (head === undefined && isInstalledPath(filePath)) continue
    // An unmerged path prints once per stage (1, 2, 3), in a row. Listed
    // each time, the key folded the file once per stage, so a conflict
    // resolved on disk keyed apart from the same bytes once added. It
    // carries no OID either way: its worktree bytes are what folds.
    const stage = head === undefined ? 0 : record.charCodeAt(head.path - 2)
    const mode = head === undefined ? '' : record.slice(head.mode, head.mode + 6)
    if (
      head !== undefined &&
      stage !== 48 &&
      files.length > 0 &&
      files[files.length - 1] === filePath
    ) {
      if (mode === '160000') gitlinks.add(filePath)
      continue
    }
    files.push(filePath)
    if (
      undecodableRecords.size > 0 &&
      undecodableRecords.has(text === undefined ? record : record.slice(at, end))
    )
      undecodable.push(filePath)
    if (head === undefined) continue
    if ((mode === '100644' || mode === '100755' || mode === '120000') && stage === 48) {
      const oid = record.slice(head.mode + 7, head.path - 3)
      oids.set(filePath, fileIdentity(mode, oid))
      if (mode === '120000') links.push(filePath)
      if (debug !== undefined && mode !== '120000') {
        debug.indexed.set(filePath, {
          oid,
          size: debug.sizes[i]!,
          ctime: debug.ctimes[i]!,
          mtime: debug.mtimes[i]!,
        })
      }
    } else if (mode === '160000') {
      gitlinks.add(filePath)
    }
    // A LOWERCASE letter means skip-worktree or assume-unchanged (`S` is the
    // older spelling of skip-worktree): git has been told to stop looking at
    // the worktree file, so its index OID says nothing about the disk.
    const flag = head.flag
    if (flag === 83 || (flag >= 97 && flag <= 122)) flagged.add(filePath)
  }
  return { files, oids, links, flagged, gitlinks, undecodable }
}

const isOctal = (c: number): boolean => c >= 48 && c <= 55
const isHex = (c: number): boolean => (c >= 48 && c <= 57) || (c >= 97 && c <= 102)
const isLetter = (c: number): boolean => (c >= 65 && c <= 90) || (c >= 97 && c <= 122)

/**
 * Where a staged record's fields start, as `[<flag> ]<mode> <oid> <stage>\t`
 * reads at `at` (the char code of a flag letter, -1 for none); undefined
 * for a bare `--others` path. The checks a regex made, without its match.
 */
function stageHead(
  s: string,
  at: number,
  end: number,
): { flag: number; mode: number; path: number } | undefined {
  let flag = -1
  let i = at
  if (end - at > 1 && isLetter(s.charCodeAt(at)) && s.charCodeAt(at + 1) === 32) {
    flag = s.charCodeAt(at)
    i += 2
  }
  const mode = i
  for (let k = 0; k < 6; k++) if (i + k >= end || !isOctal(s.charCodeAt(i + k))) return undefined
  i += 6
  if (s.charCodeAt(i) !== 32) return undefined
  i++
  const oid = i
  while (i < end && isHex(s.charCodeAt(i))) i++
  if (i - oid < 40 || i - oid > 64 || s.charCodeAt(i) !== 32) return undefined
  i++
  const stage = s.charCodeAt(i)
  if (stage < 48 || stage > 51 || s.charCodeAt(i + 1) !== 9 || i + 1 >= end) return undefined
  return { flag, mode, path: i + 2 }
}

/**
 * `ls-files -s -v -z --debug` as the plain `-s -v -z` records, plus the size
 * the index records for each, aligned. With `-z`, each record's NUL is
 * followed by its five newline-ended debug lines (ctime, mtime, dev/ino,
 * uid/gid, size/flags), then the next record. The records go to
 * `parseLsFilesOutput` as they are: joining them for it to split again,
 * a regex per size line and a second regex per record were ~14 ms of a
 * 12,905-file listing.
 */
function splitLsDebug(run: GitRun): {
  records: string[]
  sizes: number[]
  ctimes: number[]
  mtimes: number[]
  undecodable: Set<string>
} {
  const segs = run.stdout.split('\0')
  const records: string[] = []
  const sizes: number[] = []
  const ctimes: number[] = []
  const mtimes: number[] = []
  const undecodable = new Set<string>()
  let record = segs[0]!
  let recordRaw = record
  for (let i = 1; i <= segs.length; i++) {
    const seg = segs[i]
    let rest = ''
    let size = -1
    let ctime = -1
    let mtime = -1
    if (seg !== undefined) {
      let at = 0
      for (let k = 0; k < 5 && at >= 0; k++) {
        const nl = seg.indexOf('\n', at)
        if (nl < 0) at = -1
        else {
          // `  ctime: <sec>:<nsec>`, then `  mtime: <sec>:<nsec>`.
          if (k < 2) {
            const n = parseInt(seg.slice(seg.indexOf(':', at) + 1, nl), 10)
            if (!Number.isNaN(n)) {
              if (k === 0) ctime = n
              else mtime = n
            }
          }
          if (k === 4) {
            const field = seg.indexOf('size: ', at)
            if (field >= 0 && field < nl) {
              const n = parseInt(seg.slice(field + 6, nl), 10)
              if (!Number.isNaN(n)) size = n
            }
          }
          at = nl + 1
        }
      }
      rest = at < 0 ? '' : seg.slice(at)
    }
    if (record.length > 0) {
      records.push(record)
      sizes.push(size)
      ctimes.push(ctime)
      mtimes.push(mtime)
      if (run.undecodable.has(recordRaw)) undecodable.add(record)
    }
    record = rest
    recordRaw = seg ?? ''
  }
  return { records, sizes, ctimes, mtimes, undecodable }
}

/**
 * What the blob-size check keeps between runs (`Cache` is one): each blob's
 * size, fixed for its OID, and each verdict, the paths an index distrusts,
 * fixed for the index file's bytes (`IndexBlobCheck.key`).
 */
export interface BlobSizeMemo {
  knownBlobSizes(oids: readonly string[]): Map<string, number>
  rememberBlobSizes(sizes: ReadonlyMap<string, number>): void
  blobVerdict(key: string): string[] | undefined
  rememberBlobVerdict(key: string, paths: readonly string[]): void
}

/** Each regular stage-0 index entry's path, raw OID and recorded worktree size, in index order. */
export interface IndexBlobs {
  paths: string[]
  oids: string[]
  sizes: number[]
  /** Entries git cannot see a same-second rewrite of (`sameSecond`). */
  sameSecond: string[]
}

/** What the blob-size check reads, lazily: the verdict's key, and the listing a miss needs. */
export interface IndexBlobCheck {
  /** xxh3 of the index file and the pathspecs; undefined when the file could not be read. */
  key: string | undefined
  /** The entries `ls-files --debug` lists, or null when it fails. */
  blobs(): Promise<IndexBlobs | null>
  /** The key as the index stands now: a verdict is stored only for the index it came from. */
  rekey(): Promise<string | undefined>
}

/** At most `n` contiguous parts of `items`, none under `CAT_FILE_MIN`: a spawn costs more than a few lookups. */
function chunks<T>(items: readonly T[], n: number): T[][] {
  const parts = Math.min(n, Math.ceil(items.length / CAT_FILE_MIN))
  const size = Math.ceil(items.length / Math.max(1, parts))
  const out: T[][] = []
  for (let at = 0; at < items.length; at += size) out.push(items.slice(at, at + size))
  return out
}
const CAT_FILE_MIN = 256

const sizeChecks = new WeakMap<GitEnumeration, Promise<void>>()
/**
 * `dropResizedOids` once per enumeration: a run starts it as soon as its
 * cache opens, so the check runs beside the config load and graph build
 * instead of after them, and `applyGitEnumeration` waits on the same one.
 */
export function checkBlobSizes(enumeration: GitEnumeration, memo?: BlobSizeMemo): Promise<void> {
  let check = sizeChecks.get(enumeration)
  if (check === undefined) {
    check = dropResizedOids(enumeration, memo)
    sizeChecks.set(enumeration, check)
  }
  return check
}

/**
 * Drop each trusted OID whose blob is not the size the index recorded for
 * the worktree file (A-60). A clean filter's blob differs from the file it
 * was added from, and git holds a stat-clean entry clean without re-reading
 * it once the filter is gone (`core.autocrlf` turned off, a `.gitattributes`
 * rule removed): `status` and the filter gate, which reads today's config,
 * both let the blob stand for bytes it does not hold. Which paths an index
 * distrusts is a function of the index alone, so `memo` keeps the verdict
 * by a hash of the index file and a warm run reads one row: the `--debug`
 * listing and a lookup per entry cost 550 ms at 100,000 files (2026-10-02).
 * An index with no verdict spawns that listing (the recorded sizes), asks
 * the per-OID sizes, and `cat-file` for the ones `memo` lacks; the verdict
 * is stored only if the index is still the one it was read from. A smudged
 * (racy) entry records 0 and is hashed from disk. An answer that cannot be
 * read trusts nothing. A filter that keeps the size (`tr a-z A-Z`) is not
 * caught: only a read of every trusted file would be (caching.md, step 12).
 * The verdict also holds each entry git cannot see a same-second rewrite
 * of (`sameSecond`), read from the same listing.
 */
async function dropResizedOids(enumeration: GitEnumeration, memo?: BlobSizeMemo): Promise<void> {
  const { trusted, blobCheck } = enumeration
  if (trusted.size === 0) return
  const key = blobCheck.key
  let resized = key === undefined ? undefined : memo?.blobVerdict(key)
  if (resized === undefined) {
    // The sizes are asked beside the listing: both read the index the
    // enumeration listed (the listing refuses one written since), so the
    // OIDs are the listing's. One after the other, a cold 9,603-task run
    // waited on the listing's 70-95 ms before the first spawn (2026-11-01).
    const listing = blobCheck.blobs()
    // Only what is still trusted: a path dropped already needs no size.
    // Built here, not with the listing: a run whose verdict is memoized
    // never needs it, and on 9,603 tasks it cost 17-35 ms (2026-11-01).
    // A non-regular mode rides its value (`100755:<oid>`); cat-file takes the OID.
    const oids = [...new Set(Array.from(trusted.values(), (v) => v.slice(v.lastIndexOf(':') + 1)))]
    const sizes = memo?.knownBlobSizes(oids) ?? new Map<string, number>()
    const unknown = oids.filter((oid) => !sizes.has(oid))
    // One cat-file per core: a fresh clone's objects are loose, and one
    // process opened and inflated 2,505 of them in 30 ms before the first
    // task of a cold 100-package run; four took 14 (2026-11-03).
    const asked = Promise.all(
      chunks(unknown, Math.max(1, navigator.hardwareConcurrency)).map((part) =>
        enumeration.catFile(part.join('\n') + '\n'),
      ),
    )
    const [blobs, runs] = await Promise.all([listing, asked])
    if (blobs === null) {
      trusted.clear()
      return
    }
    if (runs.some((run) => run === null || run.exitCode !== 0)) {
      trusted.clear()
      return
    }
    const learned = new Map<string, number>()
    for (const run of runs) {
      for (const line of run!.stdout.split('\n')) {
        const sp = line.indexOf(' ')
        const n = Number(line.slice(sp + 1))
        if (sp > 0 && line.slice(sp + 1) !== '' && Number.isInteger(n))
          learned.set(line.slice(0, sp), n)
      }
    }
    for (const [oid, n] of learned) sizes.set(oid, n)
    if (learned.size > 0) memo?.rememberBlobSizes(learned)
    resized = [...blobs.sameSecond]
    for (let i = 0; i < blobs.oids.length; i++) {
      const size = sizes.get(blobs.oids[i]!)
      // The index keeps the low 32 bits of a size.
      if (size === undefined || size % 2 ** 32 !== blobs.sizes[i]) resized.push(blobs.paths[i]!)
    }
    if (key !== undefined && (await blobCheck.rekey()) === key) {
      memo?.rememberBlobVerdict(key, resized)
    }
  }
  for (const rel of resized) trusted.delete(rel)
}

/** One completed `git` invocation. */
interface GitRun {
  exitCode: number
  stdout: string
  stderr: string
  /** `stdout`'s records that were not UTF-8 (`decodeGitZ`). */
  undecodable: ReadonlySet<string>
}

/**
 * Remove from `trusted` every path whose index blob may differ from its
 * worktree bytes because a clean filter applies.
 *
 * Gated in two steps so the common case pays NOTHING. The precise answer —
 * `git ls-files --eol`, comparing `i/` to `w/` — was measured at 240 ms on a
 * 15k-file tree because it must READ every worktree file: 13x the entire
 * enumeration, on a run whose warm total is ~130 ms, and in the common Linux
 * case it finds nothing. So instead:
 *
 *  1. If `core.autocrlf` is true/input, conversion applies to every
 *     auto-detected text file with no attribute needed — trust nothing.
 *  2. Else, if no attributes source exists anywhere (no in-tree
 *     `.gitattributes`, no `$GIT_DIR/info/attributes`, none of the files
 *     outside the tree git reads — `attributeFilesOutsideTree`), no rule
 *     can name a filter — return untouched, zero extra work. This is the
 *     default `git init` repo.
 *  3. Otherwise ask `git check-attr` (measured 21 ms; it resolves attributes
 *     from the index WITHOUT reading worktree content) and drop only the
 *     paths that actually carry `ident`/`filter`/`working-tree-encoding`.
 *     A `text`/`eol` path keeps its OID while its blob is the file's size
 *     (`dropResizedOids`), and a file naming only those asks nothing.
 *
 * Never throws: a probe that fails leaves the map as-is, which is exactly the
 * behaviour before this gate existed.
 */
async function dropFilteredOids(
  trusted: Map<string, string>,
  args: {
    /** Every path the enumeration listed: tracked (dirty ones too) and untracked. */
    listed: readonly string[]
    /** Whether `git status` named an ignored `.gitattributes`, which git applies too. */
    ignoredAttributes: boolean
    workspaceRoot: string
    gitDir: string
    gitPrefix: string
    pathspecs: readonly string[]
    gitVars: string
    spawnGit: (a: string[], stdin?: string) => Promise<GitRun | null>
    /**
     * The same `check-attr`, already started over every listed index entry
     * (a superset of `trusted`) because `attributesInIndex` fired before
     * `status` was back.
     */
    early?: Promise<GitRun | null> | undefined
  },
  /** The changed files' index OIDs; `filtered` takes the ones a checkout writes other bytes for. */
  staged: ReadonlyMap<string, string> = new Map(),
  filtered: Set<string> = new Set(),
): Promise<void> {
  if (trusted.size === 0 && staged.size === 0) return
  if (autocrlfConverts(args.gitVars)) {
    trusted.clear()
    // `input` converts nothing on the way out: what git holds is what a clean
    // checkout has on disk, and so what it is keyed by.
    if (gitVarList(args.gitVars).get('core.autocrlf')?.trim().toLowerCase() !== 'input') {
      for (const rel of staged.keys()) filtered.add(rel)
      return
    }
    if (staged.size === 0) return
  }
  // Cheap checks first, and nothing is materialized until one of them fires —
  // on a 15k-file repo with no attributes this whole function is a size check,
  // a line scan of `git var -l`, three stats, and a key walk that exits on the
  // first `.gitattributes` it does not find.
  // git reads a relative `core.attributesFile` from the repo's top level,
  // not from where the workspace sits in it.
  const top = repoRootOf(args.workspaceRoot, args.gitPrefix)
  let attributesPossible =
    args.ignoredAttributes ||
    attributeFilesOutsideTree(args.gitVars, process.env).some((f) =>
      existsSync(path.resolve(top, f)),
    ) ||
    (args.gitDir !== '' &&
      existsSync(path.resolve(args.workspaceRoot, args.gitDir, 'info', 'attributes')))
  // Every listed path, not only the trusted ones: git applies a
  // `.gitattributes` that is untracked or modified as well, and scanned in
  // the trusted set alone such a file was never seen, so a CRLF file's LF
  // index blob keyed it through an edit.
  if (!attributesPossible) {
    for (const rel of args.listed) {
      if (
        (rel === '.gitattributes' || rel.endsWith('/.gitattributes')) &&
        attributesCanConvert(path.join(args.workspaceRoot, rel))
      ) {
        attributesPossible = true
        break
      }
    }
  }
  // The scan above can only see what the enumeration LISTED, and a scoped
  // run lists the project dirs alone (`gitPathspecs`). A `.gitattributes`
  // ABOVE them — the workspace root's own, which is where a monorepo puts
  // it — is therefore invisible, and the gate read "no attributes
  // anywhere" and kept every filtered OID. Measured on the real CLI: the
  // same workspace and the same CRLF→LF edit is a miss under `--all`
  // (pathspec `.`, so the root file is listed) and a STALE HIT under
  // `--filter app`. Git resolves attributes from every directory between
  // the repo root and the file, so walk those directories — bounded by
  // depth and project count, never by file count, which is what the
  // gate's cost rule cares about.
  if (!attributesPossible) attributesPossible = attributesAbove(args)
  if (!attributesPossible) return

  // `filter` and `working-tree-encoding` rewrite bytes too: a clean driver
  // (nbstripout, a `sed`) can map two worktree files to one blob, so the
  // blob's OID keyed an edit git calls clean, and the run replayed the old
  // output. Git LFS is a `filter` as well: its files are hashed
  // from disk now, the one honest identity of what a task reads.
  //
  // `text` / `eol` / `crlf` alone drop nothing here: their conversion only
  // removes the CR of a CRLF on the way in and adds it on the way out, so a
  // blob the size of its file is that file's bytes, and `dropResizedOids`
  // holds every trusted OID to that. Status calls a file clean only at the
  // size the index recorded (a moved size is `M` before git reads a byte).
  // Dropped here, vueuse's `* text=auto eol=lf` had vx stat all 1,124 of
  // its inputs itself: ~8 ms of every run (2026-11-12).
  const asked = [...trusted.keys(), ...staged.keys()]
  const res = await (args.early ?? args.spawnGit(CHECK_ATTR, asked.join('\0')))
  if (res === null || res.exitCode !== 0) return
  for (const rel of parseCheckAttrOutput(res.stdout, false)) {
    trusted.delete(rel)
    if (staged.has(rel)) filtered.add(rel)
  }
}

/**
 * The filter gate's half that needs only the index listing: an attributes
 * file tracked in it, in `$GIT_DIR/info/attributes`, or above the scanned
 * dirs. When it fires, `dropFilteredOids` is sure to ask `check-attr`, so the
 * enumeration starts it beside `status` (~8 ms on this repo, U-3)
 * instead of after it. When it does not, the whole gate decides later.
 */
function attributesInIndex(args: {
  tracked: readonly string[]
  workspaceRoot: string
  gitDir: string
  gitPrefix: string
  pathspecs: readonly string[]
}): boolean {
  if (
    args.gitDir !== '' &&
    existsSync(path.resolve(args.workspaceRoot, args.gitDir, 'info', 'attributes'))
  ) {
    return true
  }
  for (const rel of args.tracked) {
    if (
      (rel === '.gitattributes' || rel.endsWith('/.gitattributes')) &&
      attributesCanConvert(path.join(args.workspaceRoot, rel))
    )
      return true
  }
  return attributesAbove(args)
}

/**
 * Whether a `.gitattributes` can set an attribute the blob-size check does
 * not answer for (`dropFilteredOids`): `ident`, `filter`,
 * `working-tree-encoding`, or a macro definition that could hold one. One
 * that names none cannot: `.vx/.gitattributes`' `linguist-generated` line
 * asked `check-attr` on every run (21 ms) and changed nothing, and so did a
 * `* text=auto`. A macro defined outside the tree already counts as an
 * attributes source. A file that does not read counts as one that converts.
 * Read once per enumeration.
 */
function attributesCanConvert(file: string): boolean {
  let can = attributeReads.get(file)
  if (can === undefined) {
    try {
      can = CONVERTING_ATTRIBUTE.test(readFileSync(file, 'utf8'))
    } catch {
      can = true
    }
    attributeReads.set(file, can)
  }
  return can
}

const CONVERTING_ATTRIBUTE = /\[attr\]|\b(?:ident|filter|working-tree-encoding)\b/
const attributeReads = new Map<string, boolean>()

/**
 * The repository root, derived from the workspace root and git's own
 * `--show-prefix` (the repo→workspace path). Exact and free: the prefix
 * came from the same spawn. Deriving it from the git DIRECTORY instead
 * is wrong in a linked worktree, where `--git-dir` names
 * `<main>/.git/worktrees/<name>` — not an ancestor of the worktree's
 * files at all, so a walk stopping there never stops and runs to `/`.
 */
export function repoRootOf(workspaceRoot: string, gitPrefix: string): string {
  const depth = gitPrefix.split('/').filter((p) => p !== '' && p !== '.').length
  return depth === 0 ? workspaceRoot : path.resolve(workspaceRoot, ...Array(depth).fill('..'))
}

/**
 * Is there a `.gitattributes` at or above the scanned dirs, up to the repo
 * root? Only the directories are stat'd — one per level per pathspec — so
 * this stays a handful of syscalls on any repo size.
 */
function attributesAbove(args: {
  workspaceRoot: string
  gitPrefix: string
  pathspecs: readonly string[]
}): boolean {
  const top = repoRootOf(args.workspaceRoot, args.gitPrefix)
  const seen = new Set<string>()
  for (const spec of args.pathspecs) {
    let dir = path.resolve(args.workspaceRoot, spec)
    for (;;) {
      if (!seen.has(dir)) {
        seen.add(dir)
        const file = path.join(dir, '.gitattributes')
        if (existsSync(file) && attributesCanConvert(file)) return true
      }
      const parent = path.dirname(dir)
      // Stop at the repo root, and never walk past the filesystem root on a
      // workspace whose git dir could not be read.
      if (dir === top || parent === dir) break
      dir = parent
    }
  }
  return false
}

/**
 * `git var -l` as `name → value`, the last line for a name winning, as the
 * last value of a config key does in git. Config keys come first and
 * lower-cased; git's own variables (`GIT_ATTR_GLOBAL`, …) follow.
 */
function gitVarList(listing: string): Map<string, string> {
  const vars = new Map<string, string>()
  for (const line of listing.split('\n')) {
    const eq = line.indexOf('=')
    if (eq > 0) vars.set(line.slice(0, eq), line.slice(eq + 1))
    // A bare key (`[core] fileMode` with no `=`) is listed without one, and
    // git reads it as true.
    else if (eq === -1 && /^[a-z]+\./i.test(line)) vars.set(line, 'true')
  }
  return vars
}

/**
 * A boolean config value as git reads it: `true`/`yes`/`on`, `false`/
 * `no`/`off` and the empty value, or an integer (`k`/`m`/`g` suffix
 * allowed) that is true when nonzero. Only `false`/`no`/`off`/`0` were
 * taken, so `trustctime =` or `fileMode = 00` kept index OIDs trusted
 * while git judged by the weaker stat. Undefined when unset or not a
 * boolean git takes.
 */
function gitBool(v: string | undefined): boolean | undefined {
  if (v === undefined) return undefined
  const t = v.trim().toLowerCase()
  if (t === 'true' || t === 'yes' || t === 'on') return true
  if (t === 'false' || t === 'no' || t === 'off' || t === '') return false
  const n = /^([-+]?\d+)[kmg]?$/.exec(t)
  return n === null ? undefined : Number(n[1]) !== 0
}

/**
 * `true` when git ignores the executable bit (`core.fileMode=false`, the
 * default on WSL's DrvFs and what `git init` writes on a filesystem without
 * one). Then `git status` reports no `chmod`, and a trusted file's index mode
 * says nothing about the worktree.
 */
function fileModeIgnored(gitVars: string): boolean {
  return gitBool(gitVarList(gitVars).get('core.filemode')) === false
}

/**
 * `true` under `core.symlinks=false`: git checks a link out as a plain file
 * holding its target and keeps the index mode 120000. Keyed by that mode, the
 * file folded as a link (its target too) once its entry was trusted and as a
 * plain file while racy, so a commit or a second's wait moved the key.
 */
function symlinksIgnored(gitVars: string): boolean {
  return gitBool(gitVarList(gitVars).get('core.symlinks')) === false
}

/**
 * Under `core.fileMode=false` or `core.symlinks=false`, each trusted
 * identity's mode from an lstat of the worktree file, as `hashFile` takes it; the OID stays the index's. The
 * index mode alone kept the key through a `chmod +x`, and the task replayed
 * the output a 644 input built. A path that does not stat goes
 * back to the probe.
 */
function restampModes(trusted: Map<string, string>, workspaceRoot: string): void {
  for (const [rel, id] of trusted) {
    const colon = id.indexOf(':')
    const oid = colon === -1 ? id : id.slice(colon + 1)
    let st
    try {
      st = lstatSync(path.join(workspaceRoot, rel))
    } catch {
      trusted.delete(rel)
      continue
    }
    const mode = st.isSymbolicLink() ? '120000' : (st.mode & 0o100) !== 0 ? '100755' : '100644'
    trusted.set(rel, fileIdentity(mode, oid))
  }
}

/**
 * `true` when the repository's config weakens the stat `git status` judges
 * a file clean by: `core.trustctime` off, or `core.checkStat=minimal`
 * (whole-second mtime and size only). Then a same-size rewrite that restores
 * its mtime — `cp -p`, `tar -x`, a formatter that keeps times — reads clean
 * and would keep its index OID, while the file hasher's own memo still keys
 * on ctime and inode (A-6). Read from the `git var -l` the run already
 * spawns; git's false spellings, the last value winning.
 */
export function gitStatWeakened(gitVars: string): boolean {
  const vars = gitVarList(gitVars)
  const checkStat = vars.get('core.checkstat')?.trim().toLowerCase()
  return gitBool(vars.get('core.trustctime')) === false || checkStat === 'minimal'
}

/** `true` when git may rewrite bytes for EVERY auto-detected text file. */
export function autocrlfConverts(gitVars: string): boolean {
  const v = gitVarList(gitVars).get('core.autocrlf')
  return v?.trim().toLowerCase() === 'input' || gitBool(v) === true
}

/**
 * The attributes files outside the work tree git reads, from the same
 * `git var -l` the gate already spawns. Git 2.42 and later name both:
 * `GIT_ATTR_GLOBAL` is `core.attributesFile` or, unset, the default
 * `$XDG_CONFIG_HOME/git/attributes` (`~/.config/git/attributes` without
 * it), and `GIT_ATTR_SYSTEM` is the build's `$(sysconfdir)/gitattributes`,
 * absent under `GIT_ATTR_NOSYSTEM`. The gate read only the config key, so
 * `* text` in the default file left a CRLF file's LF blob trusted, a
 * stale hit (the upstream survey's row X).
 *
 * An older git names neither; its global lookup is the documented one,
 * mirrored here, and its system file sits where its build put it, which
 * only git knows: `/etc/gitattributes` for a `/usr` build, else
 * `<prefix>/etc/gitattributes` beside the binary's `bin/`. A path may be
 * relative (a relative `core.attributesFile`), to the workspace root.
 */
export function attributeFilesOutsideTree(
  gitVars: string,
  env: Readonly<Record<string, string | undefined>>,
): string[] {
  const vars = gitVarList(gitVars)
  const global = vars.get('GIT_ATTR_GLOBAL')
  const system = vars.get('GIT_ATTR_SYSTEM')
  if (global !== undefined || system !== undefined || vars.has('GIT_CONFIG_GLOBAL')) {
    return [global, system].filter((f): f is string => f !== undefined && f !== '')
  }
  const out: string[] = []
  const configured = vars.get('core.attributesfile')
  const home = env['HOME'] ?? ''
  if (configured !== undefined && configured !== '') {
    out.push(configured.startsWith('~/') ? path.join(home, configured.slice(2)) : configured)
  } else if ((env['XDG_CONFIG_HOME'] ?? '') !== '') {
    out.push(path.join(env['XDG_CONFIG_HOME']!, 'git', 'attributes'))
  } else if (home !== '') {
    out.push(path.join(home, '.config', 'git', 'attributes'))
  }
  const noSystem = (env['GIT_ATTR_NOSYSTEM'] ?? '').toLowerCase()
  if (!['1', 'true', 'yes', 'on'].includes(noSystem)) {
    out.push('/etc/gitattributes')
    try {
      const prefix = path.dirname(path.dirname(realpathSync(executablePath('git'))))
      out.push(path.join(prefix, 'etc', 'gitattributes'))
    } catch {
      // No git to resolve: the enumeration has already refused the run.
    }
  }
  return out
}

function parseStatusOutput(
  out: string,
  undecodableRecords: ReadonlySet<string>,
): {
  dirty: Set<string>
  edited: string[]
  untracked: string[]
  undecodable: Set<string>
  ignoredAttributes: boolean
  ignored: string[]
} {
  const tokens = out.split('\0')
  const dirty = new Set<string>()
  const edited: string[] = []
  const untracked: string[] = []
  const undecodable = new Set<string>()
  const ignored: string[] = []
  let ignoredAttributes = false
  for (const token of tokens) {
    if (token.length < 4) continue
    if (token[0] === '!') {
      if (token === '!! .gitattributes' || token.endsWith('/.gitattributes'))
        ignoredAttributes = true
      ignored.push(token.slice(3))
      continue
    }
    if (undecodableRecords.size > 0 && undecodableRecords.has(token))
      undecodable.add(token.slice(3))
    if (token[0] === '?') {
      untracked.push(token.slice(3))
      continue
    }
    // No rename record follows: the spawn passes `--no-renames`, so a
    // rename's source is a record of its own (items 976, A-59).
    dirty.add(token.slice(3))
    if (token[0] !== 'D' && token[1] !== 'D') edited.push(token.slice(3))
  }
  return { dirty, edited, untracked, undecodable, ignoredAttributes, ignored }
}

/**
 * Strip a repo→workspace `--show-prefix` (e.g. `code/`) from each path, keeping
 * only paths inside the workspace — so a repo-root-relative set (from `git
 * status`/`diff`) is re-keyed workspace-relative to match `git ls-files`. Empty
 * prefix → returns the set unchanged (workspace root IS the git root).
 */
function stripPrefixFromSet(paths: Set<string>, prefix: string): Set<string> {
  if (prefix === '') return paths
  const out = new Set<string>()
  for (const p of paths) if (p.startsWith(prefix)) out.add(p.slice(prefix.length))
  return out
}

/**
 * Run `git ls-files` ONCE at the workspace root, then partition the
 * result by project. Populates `cache` for every project in
 * `projectDirs` with project-relative path lists matching what a
 * per-project spawn would have produced. Throws `UserError` if the
 * workspace isn't a git work tree (vx requires git).
 *
 * Why bulk: each spawn costs ~5-10ms (fork+exec). On a 200-project
 * workspace that's 1-2s of pure overhead reclaimed.
 *
 * Files in nested-project subtrees stay in their parent's list — the
 * boundary-ignore globs in `resolveFiles` filter them out the same way
 * they did before. Cheaper to filter once-per-task than to subtract
 * here.
 *
 * v20: the same `ls-files -s` spawn also yields each tracked file's
 * index OID. A second spawn (`git status --porcelain`) prunes paths
 * whose working tree diverges from the index; what survives is
 * stored per project via `cache.setOids` and feeds `Cache.key`
 * directly — clean-tree input hashing costs zero reads/stats/SQLite.
 *
 * `workspaceWide`: set when any loaded task declares
 * `inputs.workspaceFiles`. Disables pathspec scoping (those
 * globs must see every file from the root) and additionally stores a
 * workspace-wide partition keyed by `workspaceRoot` (files + trusted
 * OIDs), which `resolveWorkspaceFiles` consumes. When false, the
 * enumeration behavior — pathspecs, spawn count, stored partitions —
 * is byte-identical to the pre-workspaceFiles code.
 */
export async function populateGitFilesCache(
  workspaceRoot: string,
  projectDirs: readonly string[],
  cache: GitFilesCache,
  workspaceWide = false,
): Promise<void> {
  const enumeration = await startGitEnumeration(
    workspaceRoot,
    gitPathspecs(workspaceRoot, projectDirs, workspaceWide),
  )
  await applyGitEnumeration(enumeration, workspaceRoot, projectDirs, cache, workspaceWide)
}

/** What one workspace-wide enumeration learned, before it is partitioned per project. */
export interface GitEnumeration {
  /** Every enumerated path, workspace-relative, tracked and untracked. */
  all: string[]
  /** The paths the index lists (a submodule as its gitlink), workspace-relative: what git tracks. */
  tracked: readonly string[]
  /** Those of `tracked` that are gitlinks. */
  gitlinks: ReadonlySet<string>
  /** The directories `tracked` covers, workspace-relative (`.` for the whole tree). */
  scopes: readonly string[]
  /** Workspace-relative path → index OID, for files whose worktree state matched the index. */
  trusted: Map<string, string>
  /**
   * The tracked symlinks, workspace-relative, whether or not their OID is
   * trusted: a fresh checkout's files share the index's second, and
   * `core.checkStat=minimal` trusts none.
   */
  links: readonly string[]
  /**
   * Workspace-relative path → index OID of each tracked file `git status`
   * named changed: what git holds, not the bytes on disk. Keys a
   * committed output no input glob names (`GitFilesCache.stagedOid`).
   */
  staged: Map<string, string>
  /** Those of `staged` a checkout writes other bytes for than the blob's (`GitFilesCache.isFiltered`). */
  filtered: ReadonlySet<string>
  /** The index `staged` was read from and its stamp then; absent when none was. */
  stagedIndex?: { file: string; stamp: string }
  /** Whether git wrote its index while it was listed. */
  indexMoved: boolean
  /** Tracked paths git does not look at on disk (assume-unchanged, skip-worktree), workspace-relative. */
  flagged: readonly string[]
  /** Whether the worktree had uncommitted changes; null when `git status` failed. */
  dirty: boolean | null
  /** `git var -l`'s listing (merged config, then git's variables); null when it failed. */
  vars: string | null
  /**
   * What `git status` listed, workspace-relative: modified, staged or deleted
   * paths (both sides of a rename) and untracked files. Null when it failed.
   */
  changed: readonly string[] | null
  /**
   * What `git status` listed as untracked, workspace-relative and before
   * nested repositories are expanded — `git ls-files --others
   * --exclude-standard`'s set. Null when it failed.
   */
  untracked: readonly string[] | null
  /** Tracked paths `git status` listed changed but not deleted, workspace-relative: on disk. */
  edited: readonly string[]
  /** Workspace-relative paths whose names are not UTF-8 (`decodeGitZ`). */
  undecodable: readonly string[]
  /** What `git status` named ignored, workspace-relative and sorted (a directory with its `/`). */
  ignored: readonly string[]
  /** `Date.now()` before the spawns: what `trusted` says is true as of no earlier. */
  startedAtMs: number
  /** The blob-size check's input (`dropResizedOids`). */
  blobCheck: IndexBlobCheck
  /** `git cat-file --batch-check` over `stdin`'s OIDs; null when it could not spawn. */
  catFile(stdin: string): Promise<{ exitCode: number; stdout: string } | null>
}

/** Above this many project dirs the enumeration walks the whole tree. */
export const MAX_SCOPED_PATHSPECS = 64

/**
 * Pathspec scoping: when the run only needs a handful of projects
 * (scoped config loading), let git scan just those dirs — 75 ms →
 * 11 ms on an 11k-file repo. Above 64 dirs (or when a project IS
 * the root) the whole-tree scan wins on arg/exec overhead anyway.
 */
export function gitPathspecs(
  workspaceRoot: string,
  projectDirs: readonly string[],
  workspaceWide: boolean,
  /** Root-relative paths outside them the run asks git about too. */
  beside: readonly string[] = [],
): string[] {
  const rels = [...new Set([...projectDirs.map((d) => relPosix(workspaceRoot, d)), ...beside])]
  const scoped =
    !workspaceWide &&
    rels.length > 0 &&
    rels.length <= MAX_SCOPED_PATHSPECS &&
    rels.every((r) => r !== '' && r !== '.')
  return scoped ? rels : ['.']
}

/**
 * Whether the index holds a racily clean entry: a file stamped no earlier
 * than the second the index was written. git cannot trust its stat and
 * re-hashes the file on every `status` until something rewrites the index,
 * and a fresh checkout is all such entries. A layout this does not read
 * answers false.
 */
function hasRacyEntry(index: Uint8Array, mtimeSec: number, oidBytes: number): boolean {
  const view = new DataView(index.buffer, index.byteOffset, index.byteLength)
  if (index.length < 12 || view.getUint32(0) !== 0x44495243) return false
  const version = view.getUint32(4)
  if (version < 2 || version > 4) return false
  const count = view.getUint32(8)
  let at = 12
  for (let i = 0; i < count; i++) {
    const flagsAt = at + 40 + oidBytes
    if (flagsAt + 2 > index.length) return false
    if (view.getUint32(at + 8) >= mtimeSec) return true
    let pathAt = flagsAt + 2
    if (version >= 3 && (view.getUint16(flagsAt) & 0x4000) !== 0) pathAt += 2
    // v4 opens the path with a varint (bytes of the previous path to drop).
    if (version === 4) while ((index[pathAt++] ?? 0) & 0x80);
    const end = index.indexOf(0, pathAt)
    if (end < 0) return false
    at = version === 4 ? end + 1 : at + ((end - at + 8) & ~7)
  }
  return false
}

/**
 * `ls-files -s --debug`'s answers for the blob-size check, read from the
 * index bytes themselves: the listing and its text parse sat on a cold
 * 9,603-task run's main thread for ~45 ms before the first task. Only the
 * layout git writes by default (v2 or v3, every entry a file, link or
 * gitlink, every path UTF-8, no split or sparse index); anything else is
 * undefined and the listing asks git. Paths as `ls-files` prints them from
 * the workspace: below the repo→workspace `prefix`, within `pathspecs`.
 */
export function indexBlobsOf(
  index: Uint8Array,
  oidBytes: number,
  prefix: string,
  pathspecs: readonly string[],
  writtenSec: number,
): IndexBlobs | undefined {
  const view = new DataView(index.buffer, index.byteOffset, index.byteLength)
  if (index.length < 12 || view.getUint32(0) !== 0x44495243) return undefined
  const version = view.getUint32(4)
  if (version !== 2 && version !== 3) return undefined
  const count = view.getUint32(8)
  const whole = pathspecs.includes('.')
  const blobs: IndexBlobs = { paths: [], oids: [], sizes: [], sameSecond: [] }
  let at = 12
  for (let i = 0; i < count; i++) {
    const entry = at
    const flagsAt = entry + 40 + oidBytes
    if (flagsAt + 2 > index.length) return undefined
    const mode = view.getUint32(entry + 24)
    const regular = mode === 0o100644 || mode === 0o100755
    if (!regular && mode !== 0o120000 && mode !== 0o160000) return undefined
    const flags = view.getUint16(flagsAt)
    let pathAt = flagsAt + 2
    if (version === 3 && (flags & 0x4000) !== 0) pathAt += 2
    const end = index.indexOf(0, pathAt)
    if (end < 0) return undefined
    let rel: string
    try {
      rel = FATAL_UTF8.decode(index.subarray(pathAt, end))
    } catch {
      return undefined
    }
    at = entry + ((end - entry + 8) & ~7)
    // A stage above 0 is an unmerged path, which carries no OID.
    if (!regular || (flags & 0x3000) !== 0) continue
    if (prefix !== '') {
      if (!rel.startsWith(prefix)) continue
      rel = rel.slice(prefix.length)
    }
    if (!whole && !pathspecs.some((p) => rel === p || (rel.startsWith(p) && rel[p.length] === '/')))
      continue
    blobs.paths.push(rel)
    blobs.oids.push(index.subarray(entry + 40, flagsAt).toHex())
    blobs.sizes.push(view.getUint32(entry + 36))
    if (sameSecond(view.getUint32(entry), view.getUint32(entry + 8), writtenSec))
      blobs.sameSecond.push(rel)
  }
  // The extensions: a split index keeps its entries in another file, and a
  // sparse one may fold a directory into one entry.
  const trailer = index.length - oidBytes
  while (at + 8 <= trailer) {
    const sig = String.fromCharCode(index[at]!, index[at + 1]!, index[at + 2]!, index[at + 3]!)
    if (sig === 'link' || sig === 'sdir') return undefined
    at += 8 + view.getUint32(at + 4)
  }
  return blobs
}

/**
 * git compares a file's ctime to the second only, and its racy rule reads
 * mtime alone: a same-size rewrite that keeps (or restores) an older mtime,
 * made in the second the index recorded the file, keeps every stat git
 * compares, and `status` calls it clean. An entry whose recorded ctime, not
 * its mtime, reaches the second its index was written can hide one; git
 * re-hashes an entry racy by mtime. Its OID is not trusted. The stamps are
 * git's own (`ls-files --debug`), judged once per index (the verdict).
 */
function sameSecond(ctimeSec: number, mtimeSec: number, writtenSec: number): boolean {
  return ctimeSec < 0 || (ctimeSec >= writtenSec && mtimeSec < writtenSec)
}

/** A private copy a run older than this may still have handed to `status`. */
const STALE_INDEX_MS = 60_000

/**
 * Whether the index describes another checkout's files: its first entry, a
 * file that stands here at the recorded size, has another inode or mtime. A
 * copied checkout (`cp -r`, docker `COPY`) is so for every file, and `status`
 * that may not write the index re-hashed them all on every run.
 */
function movedIndex(
  bytes: Uint8Array,
  indexFile: string,
  workspaceRoot: string,
  objectFormat: 'sha1' | 'sha256',
): boolean {
  if (GIT_LOCATION_ENV.some((name) => process.env[name] !== undefined)) return false
  if (path.dirname(indexFile) !== path.join(workspaceRoot, '.git') || bytes.length < 96)
    return false
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (view.getUint32(4) > 3 || view.getUint32(8) === 0) return false
  const name = objectFormat === 'sha256' ? 86 : 74
  const end = bytes.indexOf(0, name)
  try {
    const st = lstatSync(
      path.join(workspaceRoot, Buffer.from(bytes.subarray(name, end)).toString()),
    )
    return (
      st.size === view.getUint32(48) &&
      (st.ino % 2 ** 32 !== view.getUint32(32) ||
        Math.floor(st.mtimeMs / 1000) !== view.getUint32(20))
    )
  } catch {
    return false
  }
}

/** Whether `status` should read a refreshed copy of the index (`refreshedIndex`). */
function racyIndex(
  read: { bytes: Uint8Array; st: Stats },
  objectFormat: 'sha1' | 'sha256',
): boolean {
  if (GIT_LOCATION_ENV.some((name) => process.env[name] !== undefined)) return false
  return hasRacyEntry(
    read.bytes,
    Math.floor(read.st.mtimeMs / 1000),
    objectFormat === 'sha256' ? 32 : 20,
  )
}

/** The first 8 KiB of an index: its header and first entry. */
function headOf(file: string): Uint8Array {
  const fd = openSync(file, 'r')
  try {
    const buf = new Uint8Array(8192)
    return buf.subarray(0, readSync(fd, buf, 0, buf.length, 0))
  } finally {
    closeSync(fd)
  }
}

/**
 * The index `status` reads when the real one holds a racily clean entry: a
 * copy refreshed once and kept beside it, named by the real index's bytes.
 * `status` reads the real index without writing it, so in a
 * checkout nothing else had refreshed, every run re-hashed every racy file:
 * 347 against 8 ms on 1,800 files. The copy keeps the real mtime until git
 * refreshes it, so git's own racy rule holds for it; only stats move, the
 * entries are the real index's. Undefined: read the real index.
 */
async function refreshedIndex(
  indexFile: string,
  read: { bytes: Uint8Array; hash: string; st: Stats },
  workspaceRoot: string,
  objectFormat: 'sha1' | 'sha256',
  spawnGit: (
    args: string[],
    stdin?: string,
    env?: Record<string, string>,
  ) => Promise<GitRun | null>,
): Promise<string | undefined> {
  const { bytes, hash, st } = read
  const dir = path.dirname(indexFile)
  const name = `vx-index-${hash}`
  const copy = path.join(dir, name)
  // One that came with a copied checkout describes the files it was made beside.
  if (existsSync(copy) && !movedIndex(headOf(copy), indexFile, workspaceRoot, objectFormat))
    return copy
  // Its own for each call: two runs of one process shared it, the first's
  // rename took it from the second, and git wrote an index of no file there,
  // under which `status` names every tracked file untracked: each was listed
  // twice, and the task had another key.
  const tmp = `${copy}.${crypto.randomUUID()}`
  try {
    writeFileSync(tmp, bytes)
    utimesSync(tmp, st.atime, st.mtime)
    // `--force-write-index`: git 2.34 writes nothing when the refresh changes
    // no entry, and the copy then kept the time that makes it racy.
    const args = ['update-index', '-q', '--refresh', '--force-write-index']
    const run = await spawnGit(args, undefined, {
      GIT_INDEX_FILE: tmp,
    })
    if (run === null || run.exitCode !== 0) throw new Error('refresh failed')
    renameSync(tmp, copy)
  } catch {
    // A read-only checkout made no copy, and its `rm` throws too: `force`
    // drops only ENOENT, and the EROFS failed the run.
    try {
      rmSync(tmp, { force: true })
    } catch {
      // nothing written there
    }
    return undefined
  }
  // By the change time: a copy being made carries the index's own mtime.
  const stale = Date.now() - STALE_INDEX_MS
  for (const other of readdirSync(dir)) {
    if (!other.startsWith('vx-index-') || other === name) continue
    try {
      if (lstatSync(path.join(dir, other)).ctimeMs < stale) rmSync(path.join(dir, other))
    } catch {
      // another run swept it
    }
  }
  return copy
}

/** The disk drops an open file's name a moment after its close: git's answer does not wait. */
async function removeOnceClosed(dir: string): Promise<void> {
  for (let ms = 5; ms < 2_000 && !removedDir(dir); ms *= 2) await Bun.sleep(ms)
}

function removedDir(dir: string): boolean {
  try {
    rmdirSync(dir)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT'
  }
}

/**
 * The spawn half of `populateGitFilesCache`, separated so an UNSCOPED run
 * can start it before the configs are evaluated — the enumeration needs
 * only the pathspecs, and `['.']` is right for every unscoped run — and
 * overlap ~60 ms of git with ~80 ms of config evaluation on a
 * 1000-project tree instead of paying them back to back.
 */
export async function startGitEnumeration(
  workspaceRoot: string,
  pathspecs: readonly string[],
): Promise<GitEnumeration> {
  attributeReads.clear()
  // A dir is a path, never pathspec magic: `:top` listed `top`, `*g` matched
  // `:top/src/log`, and a project's edit left its key (a stale hit).
  const literal = pathspecs.map((p) => (p === '.' ? p : `:(literal)${p}`))
  // The spawns are independent — run them concurrently so the
  // bulk-populate costs max(ls-files, status) wall time, not the sum
  // (status alone is ~74 ms on a 1000-project tree; serial spawning
  // was a measurable warm-path regression vs the pre-OID code).
  let spawnError: unknown
  const spawnGit = async (
    args: string[],
    stdin?: string,
    env?: Record<string, string>,
  ): Promise<GitRun | null> => {
    const spawn = <Out extends 'pipe' | number>(stdout: Out) => {
      try {
        return Bun.spawn({
          // `status` refreshes the index when it can take `index.lock`, so
          // the user's own `git add` or `commit` failed on the lock while a
          // vx run held it (12 in 1,165 across 80 runs). Read-only, as
          // editors and prompts run it; a clean tree costs the same.
          cmd: [executablePath('git'), '--no-optional-locks', ...args],
          cwd: workspaceRoot,
          stdin: stdin === undefined ? 'ignore' : new TextEncoder().encode(stdin),
          stdout,
          stderr: 'pipe',
          env: env !== undefined ? { ...gitEnv(), ...env } : gitEnv(),
        })
      } catch (err) {
        // Only git not starting names the refusal; a failed read after it ran does not.
        spawnError ??= err
        throw err
      }
    }
    // To a file, not a pipe: the run's thread is busy discovering and
    // loading configs while git lists, and a pipe held a 10 MB listing
    // until the thread came back to drain it 64 KiB at a time (~90 ms of
    // a warm 5,000-project run). In a directory of its own, so no link
    // another user planted in a shared temp directory takes the bytes, and
    // the directory goes the moment the file is open: a run stopped
    // mid-listing (a Ctrl-C before the run's signal handlers, or a kill)
    // runs no `finally`, and each left a `vx-git-*` behind. A temp
    // directory that takes none falls back to the pipe.
    let fd: number | undefined
    let held: string | undefined
    try {
      const dir = mkdtempSync(path.join(os.tmpdir(), 'vx-git-'))
      try {
        fd = openSync(path.join(dir, 'out'), 'w+', 0o600)
        unlinkSync(path.join(dir, 'out'))
      } finally {
        // Never a recursive remove: a libfuse disk (sshfs) keeps the open file
        // under another name, and Bun's never ends there.
        if (!removedDir(dir)) held = dir
      }
    } catch {
      fd = undefined
    }
    try {
      let stdout: Uint8Array = new Uint8Array(0)
      let stderr = ''
      let exitCode = -1
      let filed = false
      if (fd !== undefined) {
        const proc = spawn(fd)
        ;[stderr, exitCode] = await Promise.all([new Response(proc.stderr).text(), proc.exited])
        stdout = readWhole(fd)
        // A full temp directory takes the open and fails git's write
        // ("write failure on standard output: No space left on device"),
        // which stopped the run where the workspace was fine: ask again
        // through the pipe (or a quota, EDQUOT). Git's `die()` is exit 128;
        // a git that answers "no" (`check-ignore` matching nothing, exit 1)
        // is not asked twice.
        filed = exitCode !== 128
      }
      if (!filed) {
        const piped = spawn('pipe')
        ;[stdout, stderr, exitCode] = await Promise.all([
          new Response(piped.stdout).bytes(),
          new Response(piped.stderr).text(),
          piped.exited,
        ])
      }
      const { text, undecodable } = decodeGitZ(stdout)
      return { exitCode, stdout: text, stderr, undecodable }
    } catch {
      return null
    } finally {
      if (fd !== undefined) closeSync(fd)
      if (held !== undefined) {
        const gone = removeOnceClosed(held)
        beforeExit(() => gone)
      }
    }
  }
  const startedAtMs = Date.now()
  // The gate for whether a clean filter can rewrite bytes between the
  // index and the worktree: git's merged config (`core.autocrlf`) and,
  // from git 2.42, the attributes files it reads outside the tree
  // (`attributeFilesOutsideTree`). No tree scan. It replaced a
  // `config --get-regexp` of three keys at the same cost (1.29 against
  // 1.32 ms, min of 30), which could not name the default global file.
  // Not foldable into the rev-parse below: rev-parse prints no config.
  const varsRun = spawnGit(['var', '-l'])
  // Asked while `var` runs, from the memo the file hasher reads
  // too (`repoFacts`). `prefix` is the repo→workspace path (empty when the
  // workspace root IS the git root): `ls-files` prints cwd(workspace)-
  // relative paths but `status` prints repo-root-relative ones, so when the
  // workspace root is a SUBDIR of the git repo the two disagree; this lets
  // us key both the same way below. `commonDir` locates `info/attributes`
  // for the filter gate: it is not always `.git/` (a linked worktree's
  // `.git` is a FILE pointing elsewhere), and it is the COMMON dir rather
  // than the per-worktree one because that is where git reads the file
  // from — probed, 2026-09-20: from inside a worktree `git check-attr text`
  // goes `unspecified` → `auto` when the rule is written to the common
  // dir's `info/attributes`, while the per-worktree gitdir has no such file
  // at all. `--git-dir` named the per-worktree directory, so the gate
  // looked where the rule can never be.
  const facts = repoFacts(workspaceRoot)
  // The blob-size check's verdict is a function of the index's entries, so
  // the index file's bytes key it: one read, where `ls-files --debug` and a
  // lookup per entry cost 550 ms at 100,000 files (A-60). The verdict's
  // paths are workspace-relative, so the repo→workspace prefix keys it too:
  // a nested workspace sharing the cache read the outer one's verdict and
  // trusted a resized blob.
  const pathspecKey = xxh3hex([facts?.prefix ?? '', ...pathspecs].join('\0'))
  const indexFile =
    facts === null || facts.indexFile === ''
      ? undefined
      : path.resolve(workspaceRoot, facts.indexFile)
  // `ls-files` and `status` each read the index on their own. A write
  // between them (an unstage, a checkout) paired one index's OIDs with the
  // other's verdict: a `git reset` of a staged edit made the file clean to
  // `status` while `ls-files` had listed the staged blob, and that blob
  // keyed the committed bytes on disk. The index is stamped before the
  // listing and after the status; an index that moved trusts no OID.
  const indexStamp = (): string | undefined => indexStampOf(indexFile)
  const stampBefore = indexStamp()
  // Four spawns at most (the rev-parse is memoized per process), one
  // worktree walk. `ls-files -s -v` reads the INDEX only
  // (~9 ms on a 1000-project tree) and answers two questions at once: every
  // tracked path's OID and its cache-state flag. `status -uall` is the one
  // command that walks the worktree, and it answers two as well: which
  // tracked paths are dirty AND which files are untracked. Asking
  // `ls-files --others` for the untracked set walked the same tree a second
  // time (~50 ms of CPU, concurrent with status but contending with it).
  const listing = spawnGit(['ls-files', '-s', '-v', '-z', '--', ...literal])
  // Read synchronously: `status` spawns once the read is in, and an async
  // read's answer waited for the main thread to yield, behind the workspace
  // config and discovery (~5 ms of a 1,200-task warm run's wait for git).
  const readIndex = ():
    | { bytes: Uint8Array; hash: string; st: Stats; key: string; stamp: string }
    | undefined => {
    if (indexFile === undefined) return undefined
    try {
      // Stat before the read: a write between them leaves an mtime older
      // than the bytes, which only makes more entries racy.
      const st = lstatSync(indexFile)
      const bytes = readFileSync(indexFile)
      const hash = xxh3hex(bytes)
      return {
        bytes,
        hash,
        st,
        // The mtime too: which entries git can see a same-second rewrite
        // of (`sameSecond`) turns on the second the index was written.
        key: `${hash}:${pathspecKey}:${Math.floor(st.mtimeMs / 1000)}`,
        stamp: `${st.ino}:${st.ctimeMs}:${st.size}`,
      }
    } catch {
      return undefined
    }
  }
  const read = readIndex()
  // `--ignored=matching` names an ignored path without descending into an
  // ignored directory: git applies an ignored `.gitattributes` as it does
  // any other, and the filter gate below must see it (A-19).
  // `--no-renames`: a deletion paired as an unmerged path's rename source
  // prints only as `UU <path>`, and the deleted file stayed trusted (A-59).
  const spawnStatus = (index: string | undefined, args: readonly string[] = []) =>
    spawnGit(
      [
        ...args,
        'status',
        '--porcelain',
        '-z',
        '-uall',
        '--ignored=matching',
        '--no-renames',
        '--',
        ...literal,
      ],
      undefined,
      index === undefined ? undefined : { GIT_INDEX_FILE: index },
    )
  // An index with no racy entry is read as it is: `status` spawns now.
  // The copy `status` read, when it read one: its stats are the ones the
  // dirty set came from, so the blob check lists it too.
  let statusCopy: string | undefined
  const statusRun =
    read === undefined ||
    indexFile === undefined ||
    (!racyIndex(read, facts!.objectFormat) &&
      !movedIndex(read.bytes, indexFile, workspaceRoot, facts!.objectFormat))
      ? spawnStatus(undefined)
      : refreshedIndex(indexFile, read, workspaceRoot, facts!.objectFormat, spawnGit).then(
          (copy) => {
            statusCopy = copy
            return spawnStatus(copy)
          },
        )
  const running = Promise.all([listing, statusRun, varsRun])
  const gitPrefix = facts?.prefix ?? ''
  const gitDir = facts?.commonDir ?? ''
  const ls = await listing
  const parsedLs =
    ls !== null && ls.exitCode === 0
      ? parseLsFilesOutput(ls.stdout, ls.undecodable, undefined, (d) =>
          existsSync(path.join(workspaceRoot, d)),
        )
      : undefined
  const early =
    parsedLs !== undefined &&
    parsedLs.oids.size > 0 &&
    attributesInIndex({ tracked: parsedLs.files, workspaceRoot, gitDir, gitPrefix, pathspecs })
      ? spawnGit(CHECK_ATTR, [...parsedLs.oids.keys()].join('\0'))
      : undefined
  const [, firstStatus, gitVars] = await running
  // `core.ignorecase` is known only once `var` answers, so a status run
  // under a setting the disk does not hold is run again without it: a
  // cost only that misconfigured repository pays.
  const caseBlind =
    facts !== null &&
    gitVars !== null &&
    gitVars.exitCode === 0 &&
    gitVars.stdout.includes('core.ignorecase') &&
    gitBool(gitVarList(gitVars.stdout).get('core.ignorecase')) === true &&
    ignoreCaseLies(workspaceRoot, path.resolve(workspaceRoot, gitDir, 'HEAD'))
  const status = caseBlind ? await spawnStatus(statusCopy, gitCaseArgs(workspaceRoot)) : firstStatus
  // The listing as git reads it with the override, which `trackedKey` reads too.
  const vars =
    caseBlind && gitVars !== null
      ? { ...gitVars, stdout: `${gitVars.stdout}core.ignorecase=false\n` }
      : gitVars
  const indexMoved = indexStamp() !== stampBefore
  // The key stands for the index `ls-files` listed only when that index
  // was written before the enumeration began (git writes it by rename, so
  // the stamp moves with any write) and is still in place after it: a
  // `git add` between the listing and the read paired one index's verdict
  // with the other's entries. Otherwise this run asks for no verdict.
  // A verdict read from the copy holds for that copy file only: a copy
  // written again (a new inode) asks again.
  const copyKey = (key: string): string | undefined => {
    if (statusCopy === undefined) return key
    try {
      const st = lstatSync(statusCopy)
      return `${key}:${st.ino}:${st.mtimeMs}`
    } catch {
      return undefined
    }
  }
  let indexKey: string | undefined
  if (
    read !== undefined &&
    read.st.ctimeMs < startedAtMs - racyWindowMs(read.st.ctimeMs, FILE_HASH_RACY_MS)
  ) {
    try {
      const st = lstatSync(indexFile!)
      if (`${st.ino}:${st.ctimeMs}:${st.size}` === read.stamp) indexKey = copyKey(read.key)
    } catch {
      // gone: no key
    }
  }
  if (ls === null) {
    throw gitSpawnRefusal(workspaceRoot, spawnError)
  }
  if (parsedLs === undefined)
    throw gitFailure(workspaceRoot, 'ls-files', ls.exitCode, ls.stderr.trim())
  if (status !== null && status.exitCode === 0) refuseUnopenedDirs(workspaceRoot, status.stderr)
  const { files: tracked, oids, links, flagged, gitlinks, undecodable } = parsedLs
  // Normalize `status`'s repo-root-relative paths to workspace-relative (strip
  // the `--show-prefix`) so the dirty set is keyed identically to the trusted
  // OID map. Without this, when the workspace root is a git subdir, a modified
  // tracked file is never pruned from `trusted` and keeps its committed OID —
  // a STALE cache hit serving old outputs. Empty prefix (workspace == git root,
  // the common case) is a zero-cost no-op. Paths above the workspace can't be
  // inputs, so they drop out of the set.
  const parsedStatus =
    status !== null && status.exitCode === 0
      ? parseStatusOutput(status.stdout, status.undecodable)
      : null
  const dirty = parsedStatus === null ? null : stripPrefixFromSet(parsedStatus.dirty, gitPrefix)
  // `status` also reads HEAD's tree and every submodule; a listing reads neither.
  const othersWithoutStatus = async (...more: string[]): Promise<string[]> => {
    const run = await spawnGit([
      ...(caseBlind ? gitCaseArgs(workspaceRoot) : []),
      'ls-files',
      '--others',
      '--exclude-standard',
      ...more,
      '-z',
      '--',
      ...literal,
    ])
    if (run === null) throw gitSpawnRefusal(workspaceRoot, spawnError)
    if (run.exitCode !== 0)
      throw gitFailure(workspaceRoot, 'ls-files', run.exitCode, run.stderr.trim())
    refuseUnopenedDirs(workspaceRoot, run.stderr)
    undecodable.push(...run.undecodable)
    return run.stdout.split('\0').filter((rel) => rel !== '')
  }
  // Untracked files are inputs too (a new file is the commonest edit there
  // is). They come from the status walk, repo-root-relative like the dirty
  // set. Without a status answer the enumeration is the index alone.
  const untracked =
    parsedStatus === null
      ? (await othersWithoutStatus()).filter((rel) => !isInstalledPath(rel))
      : [...stripPrefixFromSet(new Set(parsedStatus.untracked), gitPrefix)].filter(
          (rel) => !isInstalledPath(rel),
        )
  const listed = untracked.length === 0 ? tracked : tracked.concat(untracked)
  const nested = expandNestedRepos(workspaceRoot, listed, gitlinks)
  const all = nested.files
  undecodable.push(...nested.undecodable)
  // Aggregate dirtiness for the Tier-3 invocation record — derived from
  // this same status spawn so `run()` needs no second `git status`.
  // null when the status spawn failed (non-repo / git error).
  const worktreeDirty = dirty === null ? null : dirty.size > 0
  const trusted = dirty === null || indexMoved ? new Map<string, string>() : oids
  const staged = new Map<string, string>()
  const filtered = new Set<string>()
  if (dirty !== null) {
    for (const rel of dirty) {
      // The listing's, an index that moved since too: `stagedOids` asks it again.
      const oid = oids.get(rel)
      if (oid === undefined) continue
      staged.set(rel, oid)
      trusted.delete(rel)
    }
  }
  // A skip-worktree / assume-unchanged path sits at stage 0 and `git status`
  // reports nothing for it, so it would otherwise keep a trusted OID — and
  // resolveFiles SKIPS its existence probe for OID-carrying paths. A sparse
  // checkout would then count a file that is not on disk as an input, so
  // materializing it later changes no key and the old artifact is replayed.
  // Dropping the OID sends these back through the probe, where they correctly
  // fall out of the input set while unmaterialized.
  for (const rel of flagged) trusted.delete(rel)
  // A tracked file git could not stat (`<path>: Permission denied`, under a
  // directory this user may not enter) is reported unchanged: its index OID
  // says nothing of today's bytes. Hashing it from disk refuses it by name.
  if (status !== null && status.exitCode === 0 && trusted.size > 0)
    for (const rel of unstatted(status.stderr, gitPrefix)) trusted.delete(rel)
  // Under a weakened stat, `git status` vouches for nothing a same-size,
  // time-keeping rewrite made: every file is hashed from disk instead.
  if (vars !== null && vars.exitCode === 0 && gitStatWeakened(vars.stdout)) trusted.clear()
  // An index OID is only the file's content hash when git stores the worktree
  // bytes VERBATIM. Under a clean filter (`ident`/`filter`/`working-tree-encoding`) the blob is a
  // DIFFERENT sequence of bytes while the task reads the worktree file.
  // `git status` compares AFTER filtering, so such a file reports clean and
  // keeps its OID: two states then fold the SAME key and a real content
  // change is invisible. A line-ending conversion (`text`/`eol`) changes the
  // size, which the blob-size check after this sees.
  //
  // Dropping an OID is not over-invalidation. It routes the path to
  // `hashFile`, which hashes the worktree bytes — the source that was correct
  // all along. The only cost is the read, so the gate below is about paying it
  // ONLY where a filter can actually apply.
  await dropFilteredOids(
    trusted,
    {
      listed: all,
      ignoredAttributes: parsedStatus?.ignoredAttributes ?? false,
      workspaceRoot,
      gitDir,
      gitPrefix,
      pathspecs,
      gitVars: vars !== null && vars.exitCode === 0 ? vars.stdout : '',
      spawnGit,
      early,
    },
    staged,
    filtered,
  )
  if (
    vars !== null &&
    vars.exitCode === 0 &&
    (fileModeIgnored(vars.stdout) || symlinksIgnored(vars.stdout))
  ) {
    restampModes(trusted, workspaceRoot)
    // As a clean file is keyed, or a rewrite's mode moved the key.
    restampModes(staged, workspaceRoot)
  }
  if (parsedStatus !== null && parsedStatus.undecodable.size > 0) {
    undecodable.push(...stripPrefixFromSet(parsedStatus.undecodable, gitPrefix))
  }
  return {
    all,
    tracked: gitlinks.size === 0 ? tracked : tracked.concat([...gitlinks]),
    gitlinks,
    scopes: pathspecs,
    trusted,
    links,
    staged,
    filtered,
    ...(indexFile !== undefined && stampBefore !== undefined
      ? { stagedIndex: { file: indexFile, stamp: stampBefore } }
      : {}),
    indexMoved,
    flagged: [...flagged],
    dirty: worktreeDirty,
    vars: vars !== null && vars.exitCode === 0 ? vars.stdout : null,
    changed: dirty === null ? null : [...dirty, ...untracked],
    untracked: dirty === null ? null : untracked,
    edited:
      parsedStatus === null ? [] : [...stripPrefixFromSet(new Set(parsedStatus.edited), gitPrefix)],
    undecodable,
    ignored:
      parsedStatus === null
        ? (await othersWithoutStatus('--ignored', '--directory')).sort()
        : [...stripPrefixFromSet(new Set(parsedStatus.ignored), gitPrefix)].sort(),
    startedAtMs,
    blobCheck: {
      key: indexKey,
      async blobs() {
        const listed = statusCopy ?? indexFile
        let writtenSec = 0
        try {
          if (listed !== undefined) writtenSec = Math.floor(lstatSync(listed).mtimeMs / 1000)
        } catch {
          return null
        }
        if (
          listed !== undefined &&
          !GIT_LOCATION_ENV.some((name) => process.env[name] !== undefined)
        ) {
          let bytes: Uint8Array | undefined
          try {
            bytes = readFileSync(listed)
          } catch {
            return null
          }
          const fromBytes = indexBlobsOf(
            bytes,
            facts!.objectFormat === 'sha256' ? 32 : 20,
            gitPrefix,
            pathspecs,
            writtenSec,
          )
          if (fromBytes !== undefined) return indexStamp() === stampBefore ? fromBytes : null
        }
        const run = await spawnGit(
          ['ls-files', '-s', '-v', '-z', '--debug', '--', ...literal],
          undefined,
          statusCopy === undefined ? undefined : { GIT_INDEX_FILE: statusCopy },
        )
        if (run === null || run.exitCode !== 0) return null
        // Sizes from an index written since the listing judge entries the
        // trusted OIDs did not come from: an add there rewrote a resized
        // entry to one that fits, and the listed OID stood (A-60).
        if (indexStamp() !== stampBefore) return null
        const debug = splitLsDebug(run)
        const indexed = new Map<
          string,
          { oid: string; size: number; ctime: number; mtime: number }
        >()
        parseLsFilesOutput(debug.records, debug.undecodable, {
          sizes: debug.sizes,
          ctimes: debug.ctimes,
          mtimes: debug.mtimes,
          indexed,
        })
        const blobs: IndexBlobs = { paths: [], oids: [], sizes: [], sameSecond: [] }
        for (const [rel, { oid, size, ctime, mtime }] of indexed) {
          blobs.paths.push(rel)
          blobs.oids.push(oid)
          blobs.sizes.push(size)
          if (sameSecond(ctime, mtime, writtenSec)) blobs.sameSecond.push(rel)
        }
        return blobs
      },
      rekey: async () => {
        const key = (await readIndex())?.key
        return key === undefined ? undefined : copyKey(key)
      },
    },
    // A missing blob is an answer ("missing"), never a fetch from a partial
    // clone's promisor remote.
    catFile: (stdin) =>
      spawnGit(['cat-file', '--batch-check=%(objectname) %(objectsize)'], stdin, {
        GIT_NO_LAZY_FETCH: '1',
      }),
  }
}

/** A run's whole-tree enumeration, started on its first ask and shared after. */
export interface LazyGitEnumeration {
  start(): Promise<GitEnumeration>
  /** The enumeration, once something started it. */
  readonly started: Promise<GitEnumeration> | undefined
}

export function lazyGitEnumeration(workspaceRoot: string): LazyGitEnumeration {
  let started: Promise<GitEnumeration> | undefined
  return {
    start() {
      if (started === undefined) {
        started = startGitEnumeration(workspaceRoot, ['.'])
        // Its first reader may never await it (a config throws first); the
        // one that does still sees the error.
        started.catch(() => {})
      }
      return started
    },
    get started() {
      return started
    },
  }
}

/**
 * Each loose file's stat identity, `hashFile`'s memo key: mode, size,
 * mtime, ctime and inode. Undefined for a symlink (what it points to
 * folds too, and its stat does not move with that), a file gone, or one
 * changed within the racy window, where the memo trusts no stat either.
 */
function statRecords(
  rels: readonly string[],
  abs: (rel: string) => string,
  prefixLength: number,
  stat: (abs: string) => Stats | undefined,
): string | undefined {
  if (rels.length === 0) return ''
  const now = Date.now()
  let out = ''
  for (const rel of rels) {
    const record = statRecord(rel, stat(abs(rel)), now, prefixLength)
    if (record === undefined) return undefined
    out += `${record}\n`
  }
  return out
}

/**
 * `noteFilesDigest`'s digest for a project listed again after a write: each
 * file by the index OID the run still holds for it (`oids`, by absolute
 * path), or by its stat, in the order and form `applyGitEnumeration` gives,
 * so the next run's enumeration names the same token.
 */
export function relistedFilesDigest(
  cache: GitFilesCache,
  dir: string,
  files: readonly string[],
  oids: ReadonlyMap<string, string> | undefined,
): string | undefined {
  const base = dir.endsWith(path.sep) ? dir : dir + path.sep
  let known = ''
  const loose: string[] = []
  for (const rel of [...files].sort()) {
    const oid = oids?.get(base + rel)
    if (oid === undefined) {
      loose.push(rel)
      const held = cache.stagedOid(base + rel)
      if (held !== undefined) known += `${rel}\0index:${held}\n`
    } else if (oid.startsWith('120000:')) return undefined
    else known += `${rel}\0${oid}\n`
  }
  const statted = statRecords(
    loose,
    (rel) => base + rel,
    0,
    (p) => cache.statOf(p),
  )
  return statted === undefined ? undefined : xxh3hex(`${known}\0${statted}`)
}

/** One loose file's record for {@link statRecords}, less its line end. */
function statRecord(
  rel: string,
  st: Stats | undefined,
  now: number,
  prefixLength: number,
): string | undefined {
  if (st === undefined || !st.isFile()) return undefined
  if (now - Math.floor(st.ctimeMs) < racyWindowMs(st.ctimeMs, FILE_HASH_RACY_MS)) return
  const mode = (st.mode & 0o100) !== 0 ? '100755' : '100644'
  return `${rel.slice(prefixLength)}\0stat:${mode}:${st.size}:${Math.floor(st.mtimeMs)}:${Math.floor(st.ctimeMs)}:${Number(st.ino)}`
}

/** Those of `staged` git's index still names with the same blob; none when git cannot say. */
function stillStaged(staged: ReadonlyMap<string, string>): Map<string, string> {
  const kept = new Map<string, string>()
  const repos = new Map<string, { dir: string; asked: [abs: string, at: string][] }>()
  for (const abs of staged.keys()) {
    const dir = path.dirname(abs)
    const facts = /[\n\r]/.test(abs) || !existsSync(dir) ? null : repoFacts(dir)
    if (facts === null) continue
    let repo = repos.get(facts.gitDir)
    if (repo === undefined) repos.set(facts.gitDir, (repo = { dir, asked: [] }))
    repo.asked.push([abs, `${facts.prefix}${path.basename(abs)}`])
  }
  for (const { dir, asked } of repos.values()) {
    const proc = Bun.spawnSync({
      cmd: [executablePath('git'), 'cat-file', '--batch-check=%(objectname)'],
      env: gitEnv(),
      cwd: dir,
      stdin: Buffer.from(asked.map(([, at]) => `:${at}\n`).join('')),
      stdout: 'pipe',
      stderr: 'pipe',
    })
    if (proc.exitCode !== 0) continue
    const oids = proc.stdout.toString().split('\n')
    for (const [i, [abs]] of asked.entries()) {
      const held = staged.get(abs)!
      if (held.slice(held.indexOf(':') + 1) === oids[i]) kept.set(abs, held)
    }
  }
  return kept
}

/** The blob OID `git add` would give each of `files` (absolute, no links), through its filters; one git cannot say is left out. */
export function storedOids(files: readonly string[]): Map<string, string> {
  const out = new Map<string, string>()
  const repos = new Map<string, { top: string; asked: [abs: string, at: string][] }>()
  for (const abs of files) {
    const dir = path.dirname(abs)
    const facts = /[\n\r]/.test(abs) ? null : repoFacts(dir)
    if (facts === null) continue
    let repo = repos.get(facts.gitDir)
    if (repo === undefined) {
      const top = path.resolve(dir, facts.prefix.replace(/[^/]+/g, '..'))
      repos.set(facts.gitDir, (repo = { top, asked: [] }))
    }
    repo.asked.push([abs, `${facts.prefix}${path.basename(abs)}`])
  }
  for (const { top, asked } of repos.values()) {
    const proc = Bun.spawnSync({
      cmd: [executablePath('git'), 'hash-object', '--stdin-paths'],
      env: gitEnv(),
      cwd: top,
      stdin: Buffer.from(asked.map(([, at]) => `${at}\n`).join('')),
      stdout: 'pipe',
      stderr: 'ignore',
    })
    if (proc.exitCode !== 0) continue
    const oids = proc.stdout.toString().split('\n')
    for (const [i, [abs]] of asked.entries()) out.set(abs, oids[i]!)
  }
  return out
}

/** `ino:ctime:size` of a git index, which git replaces by rename on each write; undefined when absent. */
function indexStampOf(file: string | undefined): string | undefined {
  if (file === undefined) return undefined
  const st = lstatOrAbsent(file)
  return st === undefined ? undefined : `${st.ino}:${st.ctimeMs}:${st.size}`
}

/**
 * Write back what git holds for each file (absolute path → its index OID, as
 * `stagedOid` answers), through the checkout's filters, in place: the bytes a
 * key that folded that OID promises. Throws when git cannot give them.
 */
export function writeIndexBlobs(
  files: ReadonlyMap<string, string>,
  /** Asked right before each write, once git has given its bytes: false leaves the file. */
  mayWrite: (abs: string) => boolean = () => true,
): void {
  eachBlob(files, (b, bytes) => layWhere(b.abs, mayWrite, (was) => writeIndexBlob(b, bytes, was)))
}

/**
 * As `writeIndexBlobs`, of any version git has, each into the file `to` names
 * for it. Throws, and may have written some, when git cannot give one.
 */
export function writeBlobsTo(
  files: ReadonlyMap<string, string>,
  to: (abs: string) => string,
): void {
  eachBlob(files, (b, bytes) => writeIndexBlob({ ...b, abs: to(b.abs) }, bytes, 'any'))
}

function eachBlob(
  files: ReadonlyMap<string, string>,
  take: (b: IndexBlob, bytes: Uint8Array) => void,
): void {
  // One git per repository: one per file cost 1.7 ms each on the main thread,
  // 2 s before a task with 1,000 committed outputs.
  const repos = new Map<string, { dir: string; blobs: IndexBlob[] }>()
  for (const [abs, held] of files) {
    const colon = held.indexOf(':')
    const oid = colon === -1 ? held : held.slice(colon + 1)
    const dir = path.dirname(abs)
    // A failed attempt may have removed its directory: a checkout makes it.
    mkdirSync(dir, { recursive: true })
    const facts = repoFacts(dir)
    if (facts === null) throw new Error(`git could not give ${abs} as committed: no repository`)
    let repo = repos.get(facts.gitDir)
    // Asked from the top: an output folder may go meanwhile (`rm -rf dist`).
    const top = facts.prefix === '' ? dir : path.resolve(dir, facts.prefix.replace(/[^/]+/g, '..'))
    if (repo === undefined) repos.set(facts.gitDir, (repo = { dir: top, blobs: [] }))
    // `--path` is the top's, whatever the cwd: an attribute file below it
    // names the filters.
    repo.blobs.push({ abs, held, oid, at: `${facts.prefix}${path.basename(abs)}` })
  }
  for (const { dir, blobs } of repos.values()) {
    // The batch reads a line per file, so a name holding a line end is asked alone.
    const lines = blobs.filter((b) => !/[\n\r]/.test(b.at))
    const batched = lines.length > 1 ? lines : []
    if (batched.length > 0) {
      const bytes = filteredBlobs(dir, batched)
      for (const [i, b] of batched.entries()) take(b, bytes[i]!)
    }
    for (const b of blobs) {
      if (batched.includes(b)) continue
      take(b, filteredBlob(dir, b))
    }
  }
}

export interface Recorded {
  oid: string
  written: string
  ctimeMs: number
  mtimeMs: number
  /** Its low 32 bits. */
  ino: number
}

/**
 * What git's index says of `files` (absolute): the version, and the ctime and
 * inode of the file on disk as git last wrote it, or found it to hold that
 * version (`git status`, `git add`). `index`: another index file than git's own.
 */
export async function recordedByGit(
  workspaceRoot: string,
  files: Iterable<string>,
  /** An open one to ask in place of the repository's. */
  index?: number,
): Promise<Map<string, Recorded>> {
  const held = new Map<string, Recorded>()
  for (const [dir, group] of byRepo(workspaceRoot, files)) {
    let out: string
    try {
      const proc = Bun.spawn({
        cmd: gitOf(dir, group, 'ls-files', '-s', '-z', '--debug'),
        env: {
          ...listingEnv(dir, workspaceRoot),
          ...(index === undefined ? {} : { GIT_INDEX_FILE: '/proc/self/fd/3' }),
        },
        cwd: dir,
        stdio: ['ignore', 'pipe', 'ignore', ...(index === undefined ? [] : [index])],
      })
      out = decodeGitZ(await new Response(proc.stdout).bytes()).text
      if ((await proc.exited) !== 0) continue
    } catch {
      // The folder went, or git did: nothing says git wrote them.
      continue
    }
    const asked = new Map(group.map((f) => [relPosix(dir, f), f]))
    // `<mode> <oid> 0\t<path>\0  ctime: <s>:<ns>\n  mtime: …\n  dev: <n>\tino: <n>\n …`
    const entry =
      /(\d{6}) ([0-9a-f]+) 0\t([^\0]+)\0 +ctime: (\d+):(\d+)\n +mtime: (\d+):(\d+)\n +dev: \d+\tino: (\d+)\n/g
    for (const [, mode, oid, rel, s, ns, ms, mns, ino] of out.matchAll(entry)) {
      const abs = asked.get(rel!)
      if (abs === undefined) continue
      held.set(abs, {
        oid: fileIdentity(mode!, oid!),
        written: `${s}:${ns}:${ino}`,
        ctimeMs: Number(s) * 1000 + Number(ns) / 1e6,
        mtimeMs: Number(ms) * 1000 + Number(mns) / 1e6,
        ino: Number(ino),
      })
    }
  }
  return held
}

/** Whether `abs` lies as git's index records it (`recordedByGit`'s `written`). */
export function liesAsRecorded(abs: string, written: string): boolean {
  try {
    const st = lstatSync(abs, { bigint: true })
    // The index keeps 32 bits of an inode.
    return (
      written ===
      `${st.ctimeNs / 1_000_000_000n}:${st.ctimeNs % 1_000_000_000n}:${st.ino & 0xffffffffn}`
    )
  } catch {
    // Gone, or its folder is a file now: git's write is not what lies there.
    return false
  }
}

/**
 * The first of `files` (absolute path → the index OIDs it had, undefined for any) git itself put
 * on disk: its index records the inode and ctime of each file it writes, and
 * a file another program wrote since has others. One it only looked at
 * (`git status`, `git add`) is recorded the same, so an OID that moved is an
 * `add` of new bytes, not a checkout.
 */
export async function writtenByGit(
  workspaceRoot: string,
  files: ReadonlyMap<string, readonly string[] | undefined>,
): Promise<string | undefined> {
  const held = await recordedByGit(workspaceRoot, files.keys())
  for (const [abs, was] of files) {
    const at = held.get(abs)
    if (at === undefined || was?.includes(at.oid) === false) continue
    if (liesAsRecorded(abs, at.written)) return abs
  }
  return undefined
}

/**
 * The ones of `was` and `found` a commit that came in (a pull, a checkout of a
 * branch) changed, added or removed since the listing, or left in conflict.
 * `was`: absolute path → the OID it had; `found`: the ones on disk now. What
 * is staged and in no commit is an `add`, maybe the command's own. A file of
 * a submodule is not judged. `moved`: whether the commit brought the file,
 * which git now holds as `oid`: one of what the command wrote there did not.
 */
export function broughtByGit(
  workspaceRoot: string,
  was: ReadonlyMap<string, string>,
  found: readonly string[],
  moved: (abs: string, oid: string | undefined) => boolean,
  sinceMs: number,
): string[] {
  const ask = (...args: string[]): string | undefined => {
    const proc = Bun.spawnSync({
      cmd: [executablePath('git'), ...args, '--', '.'],
      env: listingEnv(workspaceRoot, workspaceRoot),
      cwd: workspaceRoot,
      stdout: 'pipe',
      stderr: 'ignore',
    })
    return proc.exitCode === 0 ? decodeGitZ(proc.stdout).text : undefined
  }
  const listed = ask('ls-files', '-s', '-z')
  const changes = ask('diff-index', '--cached', '--name-status', '--relative', '-z', 'HEAD')
  if (listed === undefined || changes === undefined) return []
  const { oids, gitlinks } = parseLsFilesOutput(listed, new Set())
  // `<status>\0<path>\0`
  const staged = new Map<string, string>()
  const fields = changes.split('\0')
  for (let i = 0; i + 1 < fields.length; i += 2) staged.set(fields[i + 1]!, fields[i]!)
  const files = [...was.keys(), ...found]
  const anew = new Map<string, string>()
  for (const abs of files) {
    const rel = relPosix(workspaceRoot, abs)
    const oid = oids.get(rel)
    if (staged.has(rel) && staged.get(rel) !== 'U' && oid !== undefined && oid !== was.get(abs))
      anew.set(abs, oid)
  }
  // A merge stopped elsewhere, or a page of another branch.
  const theirs = ofACommit(workspaceRoot, anew, sinceMs)
  return files.filter((abs) => {
    const rel = relPosix(workspaceRoot, abs)
    const oid = oids.get(rel)
    if (staged.has(rel)) return staged.get(rel) === 'U' || theirs.has(abs)
    if (oid === was.get(abs) || !moved(abs, oid)) return false
    return ![...gitlinks].some((g) => rel.startsWith(`${g}/`))
  })
}

/**
 * The ones of `staged` (absolute path → the version staged) that a commit holds
 * or a merge brought, not a `git add`: one of any branch has it, or a merge,
 * rebase or cherry-pick stopped since `sinceMs`. Asked of git once a repository.
 */
export function ofACommit(
  workspaceRoot: string,
  staged: ReadonlyMap<string, string>,
  sinceMs: number,
): Set<string> {
  const out = new Set<string>()
  for (const [dir, group] of byRepo(workspaceRoot, staged.keys())) {
    const ask = (cmd: string[]): string => {
      const proc = Bun.spawnSync({
        cmd,
        env: listingEnv(dir, workspaceRoot),
        cwd: dir,
        stdout: 'pipe',
        stderr: 'ignore',
      })
      return proc.exitCode === 0 ? decodeGitZ(proc.stdout).text : ''
    }
    const [gitDir = '', common = ''] = ask([
      executablePath('git'),
      ...['rev-parse', '--absolute-git-dir', '--git-common-dir'],
    ]).split('\n')
    const since = Math.floor(sinceMs)
    const stopped = ['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD'].some(
      (f) => (lstatOrAbsent(path.join(gitDir, f))?.mtimeMs ?? 0) >= since,
    )
    if (gitDir !== '' && stopped) {
      for (const abs of group) out.add(abs)
      continue
    }
    // An object git wrote since then is in no commit, unless a fetch brought both:
    // the log below reads every commit of the repository.
    const fetched = (lstatOrAbsent(path.join(gitDir, 'FETCH_HEAD'))?.mtimeMs ?? 0) >= since
    const objects = path.resolve(dir, common, 'objects')
    const born = (oid: string): number =>
      lstatOrAbsent(path.join(objects, oid.slice(0, 2), oid.slice(2)))?.birthtimeMs ?? 0
    const oidOf = new Map(
      group
        .map((abs) => [abs, staged.get(abs)!.replace(/^.*:/, '')] as const)
        .filter(([, oid]) => fetched || born(oid) < since),
    )
    if (oidOf.size === 0) continue
    // One git never stored is in no commit: no walk of the history for a build's own files.
    const known = Bun.spawnSync({
      cmd: [executablePath('git'), 'cat-file', '--batch-check=%(objecttype)'],
      env: { ...listingEnv(dir, workspaceRoot), GIT_NO_LAZY_FETCH: '1' },
      cwd: dir,
      stdin: Buffer.from([...oidOf.values()].map((oid) => `${oid}\n`).join('')),
      stdout: 'pipe',
      stderr: 'ignore',
    })
    if (known.exitCode === 0) {
      const types = known.stdout.toString().split('\n')
      for (const [i, abs] of [...oidOf.keys()].entries()) if (types[i] !== 'blob') oidOf.delete(abs)
      if (oidOf.size === 0) continue
    }
    // `-m`: what a merge alone holds. `:<mode> <mode> <oid> <oid> <status>\0<path>\0`
    const fields = ask(
      gitOf(
        dir,
        [...oidOf.keys()],
        ...['log', '--all', '--format=', '--raw', '--no-abbrev', '--no-renames', '--relative'],
        ...['-m', '-z', ...[...new Set(oidOf.values())].map((oid) => `--find-object=${oid}`)],
      ),
    ).split('\0')
    const held = new Set<string>()
    for (let i = 0; i + 1 < fields.length; i++) {
      const at = /:\d+ \d+ ([0-9a-f]+) ([0-9a-f]+) [A-Z]\d*$/.exec(fields[i]!)
      if (at === null) continue
      held.add(`${at[1]!} ${fields[i + 1]!}`).add(`${at[2]!} ${fields[i + 1]!}`)
    }
    for (const [abs, oid] of oidOf) if (held.has(`${oid} ${relPosix(dir, abs)}`)) out.add(abs)
  }
  return out
}

/** The ones of `files` (absolute) whose version in git's index is in no commit checked out: a `git add` put it there. */
export function stagedOnly(workspaceRoot: string, files: Iterable<string>): Set<string> {
  const out = new Set<string>()
  for (const [dir, group] of byRepo(workspaceRoot, files)) {
    const proc = Bun.spawnSync({
      cmd: gitOf(dir, group, 'diff-index', '--cached', '--name-only', '--relative', '-z', 'HEAD'),
      env: listingEnv(dir, workspaceRoot),
      cwd: dir,
      stdout: 'pipe',
      stderr: 'ignore',
    })
    if (proc.exitCode !== 0) continue
    const names = new Set(decodeGitZ(proc.stdout).text.split('\0'))
    for (const f of group) if (names.has(relPosix(dir, f))) out.add(f)
  }
  return out
}

/** Past this many files git is asked for their whole folder: it compares each path with each name. */
const NAMED_FILES = 100

/** `git <args>` in `dir` for `files` (absolute) by name: a task that writes at both ends of a big repository had all of it listed. */
function gitOf(dir: string, files: readonly string[], ...args: string[]): string[] {
  const git = executablePath('git')
  if (files.length > NAMED_FILES) return [git, ...args, '--', '.']
  return [git, '--literal-pathspecs', ...args, '--', ...files.map((f) => relPosix(dir, f))]
}

/**
 * `files` (absolute) by the repository that holds them, each with the nearest
 * folder that holds them all: one git answers for a repository, where one per
 * folder held a task with 1,000 committed folders for seconds.
 */
function byRepo(workspaceRoot: string, files: Iterable<string>): Map<string, string[]> {
  const repos = new Map<string, string[]>()
  const repoOf = new Map<string, string>()
  for (const f of files) {
    const dir = path.dirname(f)
    let repo = repoOf.get(dir)
    if (repo === undefined)
      repoOf.set(dir, (repo = nestedRepoOf(dir, workspaceRoot) ?? workspaceRoot))
    const group = repos.get(repo)
    if (group === undefined) repos.set(repo, [f])
    else group.push(f)
  }
  const out = new Map<string, string[]>()
  for (const group of repos.values()) {
    let dir = path.dirname(group[0]!)
    for (const f of group)
      while (dir !== path.dirname(dir) && !f.startsWith(`${dir}/`)) dir = path.dirname(dir)
    // Its folders may be gone; git needs one to start in.
    while (lstatOrAbsent(dir)?.isDirectory() !== true && dir !== path.dirname(dir))
      dir = path.dirname(dir)
    out.set(dir, [...(out.get(dir) ?? []), ...group])
  }
  return out
}

/** What git's index holds for each of `files` (absolute), in the form of `stagedOid`; one it cannot say is left out. */
export function indexOids(workspaceRoot: string, files: readonly string[]): Map<string, string> {
  const out = new Map<string, string>()
  for (const [dir, group] of byRepo(workspaceRoot, files)) {
    const proc = Bun.spawnSync({
      cmd: gitOf(dir, group, 'ls-files', '-s', '-z'),
      env: listingEnv(dir, workspaceRoot),
      cwd: dir,
      stdout: 'pipe',
      stderr: 'ignore',
    })
    if (proc.exitCode !== 0) continue
    const oids = parseLsFilesOutput(decodeGitZ(proc.stdout).text, new Set()).oids
    for (const f of group) {
      const oid = oids.get(relPosix(dir, f))
      if (oid !== undefined) out.set(f, oid)
    }
  }
  return out
}

/** The files (absolute) `HEAD` holds under `workspaceRoot` and git's index does not (`git rm`); none where git can't say. */
export function stagedDeletions(workspaceRoot: string): string[] {
  const proc = Bun.spawnSync({
    cmd: [
      executablePath('git'),
      ...['diff-index', '--cached', '--diff-filter=D', '--no-renames', '--ignore-submodules'],
      ...['--name-only', '--relative', '-z', 'HEAD', '--', '.'],
    ],
    env: listingEnv(workspaceRoot, workspaceRoot),
    cwd: workspaceRoot,
    stdout: 'pipe',
    stderr: 'ignore',
  })
  if (proc.exitCode !== 0) return []
  const rels = decodeGitZ(proc.stdout)
    .text.split('\0')
    .filter((rel) => rel !== '')
  return rels.map((rel) => path.join(workspaceRoot, rel))
}

interface IndexBlob {
  abs: string
  held: string
  oid: string
  at: string
}

function filteredBlob(cwd: string, b: IndexBlob): Uint8Array {
  const proc = Bun.spawnSync({
    cmd: [executablePath('git'), 'cat-file', '--filters', `--path=${b.at}`, b.oid],
    env: gitEnv(),
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  if (proc.exitCode !== 0)
    throw new Error(`git could not give ${b.abs} as committed: ${proc.stderr.toString().trim()}`)
  return proc.stdout
}

/** Each blob through the checkout's filters, in `blobs`' order, by one `git cat-file --batch`. */
function filteredBlobs(cwd: string, blobs: readonly IndexBlob[]): Uint8Array[] {
  // Git's header states the size before the filters, so a CRLF checkout's
  // bytes are cut at a header no content can hold.
  const mark = `vx-${crypto.randomUUID()}`
  const proc = Bun.spawnSync({
    cmd: [executablePath('git'), 'cat-file', '--filters', `--batch=${mark}`],
    env: gitEnv(),
    cwd,
    stdin: Buffer.from(blobs.map((b) => `${b.oid} ${b.at}\n`).join('')),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const out = proc.stdout
  const header = Buffer.from(`${mark}\n`)
  const found: Uint8Array[] = []
  let at = proc.exitCode === 0 && out.subarray(0, header.length).equals(header) ? 0 : -1
  while (at !== -1) {
    const from = at + header.length
    const next = out.indexOf(`\n${mark}\n`, from - 1)
    found.push(out.subarray(from, next === -1 ? out.length - 1 : next))
    at = next === -1 ? -1 : next + 1
  }
  // One missing answers `<oid> missing`, with no header: the count tells.
  if (found.length !== blobs.length)
    throw new Error(
      `git could not give ${blobs[0]!.abs} and ${blobs.length - 1} more as committed: ` +
        (proc.stderr.toString().trim() || `it answered ${found.length} of ${blobs.length}`),
    )
  return found
}

/**
 * Beside it and renamed over: a read-only output is replaced, not opened, and
 * a hard link's other name keeps its bytes.
 */
function writeIndexBlob(b: IndexBlob, bytes: Uint8Array, was: Seen): boolean {
  // The mode a checkout gives it: the index's, under the umask.
  const want = (b.held.startsWith('100755:') ? 0o777 : 0o666) & ~peekUmask()
  const temp = `${b.abs}.vx-${process.pid}-${Date.now().toString(36)}`
  mkdirSync(path.dirname(b.abs), { recursive: true })
  try {
    // A link's blob is its target.
    if (b.held.startsWith('120000:')) symlinkSync(new TextDecoder().decode(bytes), temp)
    else {
      writeFileSync(temp, bytes)
      chmodSync(temp, want)
    }
    // Older than any source: dated now, make or `[ out -nt in ]` took git's
    // bytes for the build of an input edited before the run, and they were saved.
    lutimesSync(temp, LAID_DATE_S, LAID_DATE_S)
    return replaceSeen(temp, b.abs, was)
  } catch (err) {
    rmSync(temp, { force: true })
    throw err
  }
}

/** The partition half of `populateGitFilesCache`: store per-project slices of one enumeration. */
export async function applyGitEnumeration(
  enumeration: GitEnumeration,
  workspaceRoot: string,
  projectDirs: readonly string[],
  cache: GitFilesCache,
  workspaceWide = false,
  memo?: BlobSizeMemo,
): Promise<void> {
  cache.top = workspaceRoot
  // The partition runs while the blob-size check's cat-file does (~140 ms
  // over a fresh clone's loose objects): after it, a cold 8,002-task run's
  // first task waited the partition's ~22 ms more. The check only drops
  // OIDs, at once; one that dropped any partitions again.
  const check = checkBlobSizes(enumeration, memo)
  const { trusted } = enumeration
  let { all } = enumeration
  const untracked = enumeration.untracked ?? []
  // The listing starts before the run holds its cache folder, so git could
  // meet `cache.lock` there before the folder's `*` .gitignore: the first
  // run keyed it and the next one missed.
  const vxOwn = cache.vxDirs
    .map((d) => relPosix(workspaceRoot, d))
    .filter((rel) => rel !== '' && !rel.startsWith('..'))
  if (vxOwn.length > 0 && untracked.length > 0) {
    const inVx = (rel: string): boolean => vxOwn.some((d) => rel === d || rel.startsWith(`${d}/`))
    const dropped = new Set(untracked.filter(inVx))
    if (dropped.size > 0) all = all.filter((rel) => !dropped.has(rel))
  }
  cache.setWorktreeDirty(enumeration.dirty)
  cache.setGitVars(enumeration.vars)
  cache.setIgnored(workspaceRoot, enumeration.ignored)
  cache.enumeratedAtMs = enumeration.startedAtMs
  const marked = cache.noteGitMarks(workspaceRoot)
  cache.markUndecodable(enumeration.undecodable.map((rel) => path.join(workspaceRoot, rel)))
  cache.setPresent(
    workspaceRoot,
    [...enumeration.edited, ...untracked].map((rel) => path.join(workspaceRoot, rel)),
  )
  const onDisk = new Set([...enumeration.edited, ...untracked])
  cache.setGone(
    (enumeration.changed ?? [])
      .filter((rel) => !onDisk.has(rel))
      .map((rel) => path.join(workspaceRoot, rel)),
  )
  // Sort once, then each project's files are a contiguous range found
  // by binary search on its `dir/` prefix — O((F+P) log F) instead of
  // the O(P·F) per-project startsWith scan (54 ms at 1090 projects ×
  // ~9k files; ~5 ms this way). Every path under `dir/` sorts in
  // [`dir/`, `dir0`): '0' is the code unit after '/'. An upper bound of
  // `dir/` + U+FFFF left out a file whose name starts with U+FFFF, and
  // it never entered the key.
  // Git lists in order; a list that already is skips the sort.
  let inOrder = true
  for (let i = 1; i < all.length; i++) {
    if (all[i - 1]! > all[i]!) {
      inOrder = false
      break
    }
  }
  const sorted = inOrder ? all : [...all].sort()
  const undecodable =
    enumeration.undecodable.length === 0 ? undefined : new Set(enumeration.undecodable)
  // Git prints normalized relative paths, so under an absolute, normalized
  // root a join is a concatenation: `path.join` per tracked file and
  // `path.relative` per project were most of this pass (I-30's rule).
  const base =
    path.sep === '/' &&
    path.isAbsolute(workspaceRoot) &&
    path.normalize(workspaceRoot) === workspaceRoot
      ? workspaceRoot.endsWith('/')
        ? workspaceRoot
        : `${workspaceRoot}/`
      : undefined
  const abs = (rel: string): string =>
    base === undefined ? path.join(workspaceRoot, rel) : base + rel
  // Built when a no-OID file's record asks (`committedIn`): with
  // `path.join`, 1.2 ms of vueuse's no-op for 1,583 tracked files, 0.7
  // joined as above (2026-11-11).
  const scopes = enumeration.scopes.map((rel) => path.join(workspaceRoot, rel))
  if (base === undefined) cache.noteTrackedLater(scopes, () => enumeration.tracked.map(abs))
  else cache.noteTrackedSorted(scopes, base, enumeration.tracked)
  cache.noteGitlinks(workspaceRoot, [...enumeration.gitlinks].map(abs))
  const lowerBound = (key: string): number => lowerBoundOf(sorted, key)
  const staged = new Map<string, string>()
  for (const [rel, oid] of enumeration.staged) staged.set(abs(rel), oid)
  cache.setStaged(
    staged,
    enumeration.stagedIndex,
    new Set([...enumeration.filtered].map(abs)),
    enumeration.indexMoved,
  )
  cache.noteClean((file) => trusted.get(relPosix(workspaceRoot, file)))
  const rootOids = (): Map<string, string> => {
    const oids = new Map<string, string>()
    for (const [rel, oid] of trusted) oids.set(abs(rel), oid)
    return oids
  }
  const partition = (): void => {
    for (const projectDir of projectDirs) {
      const spelled =
        base !== undefined &&
        projectDir.startsWith(base) &&
        path.normalize(projectDir) === projectDir
          ? projectDir.slice(base.length).replace(/\/$/, '')
          : relPosix(workspaceRoot, projectDir)
      if (spelled === '' || spelled === '.') {
        cache.set(projectDir, all)
        cache.setLazyOids(projectDir, rootOids)
        continue
      }
      let relPrefix = spelled
      let start = lowerBound(`${spelled}/`)
      let end = lowerBound(`${spelled}0`)
      // macOS git reports paths NFC (core.precomposeunicode) while a dir
      // discovered by readdir keeps the spelling it was created with: match
      // NFC, and key the OIDs by the project's spelling, which is how
      // `resolveFiles` looks them up. Only when the NFC name is this very
      // directory: Linux git lists bytes as they are, `café` NFC and NFD are
      // two directories there, and the NFD project took its sibling's files
      // and OIDs, a stale hit.
      if (start === end) {
        const nfc = spelled.normalize('NFC')
        if (nfc !== spelled && sameDir(projectDir, path.join(workspaceRoot, nfc))) {
          relPrefix = nfc
          start = lowerBound(`${nfc}/`)
          end = lowerBound(`${nfc}0`)
        }
      }
      const prefix = `${relPrefix}/`
      const matches: string[] = []
      const projAbs =
        relPrefix === spelled
          ? abs
          : (rel: string) => path.join(projectDir, rel.slice(prefix.length))
      const projOids = (): Map<string, string> => {
        const oids = new Map<string, string>()
        // `resolveFiles` spells `matches[j]` the same, so both take one string.
        const paths = base !== undefined && projAbs === abs ? cache.absPaths(matches) : undefined
        for (let i = start; i < end; i++) {
          const rel = sorted[i]!
          const oid = trusted.get(rel)
          if (oid === undefined) continue
          oids.set(paths === undefined ? projAbs(rel) : (paths[i - start] ??= abs(rel)), oid)
        }
        return oids
      }
      // One hash of the records joined: one per record was ~25 ms of 125,000.
      let records: string | undefined = ''
      // A file git vouches for no OID (untracked, or changed since the
      // index) is named by its stat instead, the identity `hashFile`'s memo
      // trusts: a just-added config or an edited file turned the fold memo
      // off for its whole project (+3-5 ms of solid's warm run, 2026-10-22).
      const loose: string[] = []
      for (let i = start; i < end; i++) {
        const rel = sorted[i]!
        const own = rel.slice(prefix.length)
        matches.push(own)
        if (records === undefined) continue
        const oid = trusted.get(rel)
        if (undecodable?.has(rel) === true || oid?.startsWith('120000:') === true)
          records = undefined
        else if (oid === undefined) {
          loose.push(rel)
          // A committed output no input glob names is keyed by this OID.
          const held = enumeration.staged.get(rel)
          if (held !== undefined) records += `${own}\0index:${held}\n`
        } else records += `${own}\0${oid}\n`
      }
      // An empty slice is a directory git did not see, not an empty project:
      // a project has at least its package.json, tracked or untracked. A
      // nested repository — a submodule, an embedded repository, which the
      // workspace's git holds as ONE entry (a gitlink, `dir/` when untracked)
      // — is listed through its own git above (`expandNestedRepos`), but under
      // a pathspec naming a project inside it the workspace's git lists
      // nothing at all; so is a directory ignored outright. Storing the empty slice made the key never move: `inputs
      // matched no files`, then a stale hit under a green run once the source
      // changed (2026-09-16). No partition instead: `resolveFiles` spawns
      // `git ls-files` in the project's own directory, which a nested
      // repository answers, and the files hash by content (no index OID
      // trusted from here) — one spawn per such project per run, nothing for
      // a workspace without one.
      if (matches.length === 0) continue
      // setLazyOids AFTER set — set() drops the project's OID slot.
      cache.set(projectDir, matches)
      cache.setLazyOids(projectDir, projOids)
      if (records !== undefined) {
        const known = records
        cache.noteFilesDigest(projectDir, matches, () => {
          const statted = statRecords(loose, projAbs, prefix.length, (p) => cache.statOf(p))
          return statted === undefined ? undefined : xxh3hex(`${known}\0${statted}`)
        })
      }
    }
    if (workspaceWide) {
      cache.set(workspaceRoot, all)
      cache.setLazyOids(workspaceRoot, rootOids)
      cache.setWorkspaceRoot(workspaceRoot)
      cache.setProjects(workspaceRoot, projectDirs)
      cache.noteRootListed(enumeration.startedAtMs)
    }
  }
  const before = trusted.size
  partition()
  await check
  if (trusted.size !== before) partition()
  if (marked !== undefined) await marked
}

/** The whole of a file held only by `fd`, from its start. */
function readWhole(fd: number): Uint8Array {
  const bytes = new Uint8Array(fstatSync(fd).size)
  let at = 0
  while (at < bytes.length) {
    const n = readSync(fd, bytes, at, bytes.length - at, at)
    if (n === 0) break
    at += n
  }
  return at === bytes.length ? bytes : bytes.subarray(0, at)
}
