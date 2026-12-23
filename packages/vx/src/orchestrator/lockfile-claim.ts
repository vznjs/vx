// The claimant's shell: what every lockfile plugin needs around its
// parser, for any ecosystem's lockfile (`bun.lock`, `Cargo.lock`,
// `uv.lock`, `go.sum`). A plugin that keys each project on its own
// dependency closure claims the file (`VxPlugin.fingerprint`), folds one
// digest per project through `key`, and answers `--affected` by digesting
// both sides of a change. Only the parser differs per lockfile; the memo,
// the per-run gate, the fallback for a project the file does not list and
// the `--affected` diff are one implementation here.
//
// A run's key reads each project's digest from `.vx/dependencies.lock`
// (`KeyHookContext.locked`), after core holds the record to `digests`
// here (locked-digests.ts); a run whose extra file (a local path
// dependency, edited with no install) moved since the lock digests anew,
// as the record is stale for it then. The digests and what the
// `discover` and `project` stages read (the links, the recorded names)
// are memoised in cache.db (`lockfile_memos`, one row per lockfile and
// claimant) by the file's xxh3, so a warm run pays one read + hash + one
// row read, never a parse; within one process (a run, a watch cycle) the
// file's size, mtime, ctime and inode gate even the read. `vx lock`
// writes the digests' row, so the run after it parses nothing.

import path from 'node:path'
import { readdir, realpath, stat } from 'node:fs/promises'
import {
  FILE_HASH_RACY_MS,
  racyWindowMs,
  type LockfileMemo,
  readLockfileMemo,
  writeLockfileMemo,
} from '../memo/index.js'
import { outputMatcher, relPosix, UserError, xxh3, xxh3hex } from '../util/index.js'
import { BASE_SIDE, externalSelects, REVIEW_FILE } from '../workspace/index.js'
import type { ProjectConfig } from '../config.js'
import type { TaskNode } from '../graph/index.js'
import type {
  ExternalMoved,
  FingerprintChange,
  FingerprintClaim,
  FingerprintContext,
  FingerprintDigests,
  KeyHookContext,
} from './plugin.js'

export interface LockfileClaimOptions<L = unknown> {
  /** The lockfile's name at the workspace root. */
  readonly file: string
  /**
   * Every workspace member's digest from the file's text: member directory
   * (root-relative POSIX, `.` for the root) → digest. Called once per
   * distinct content; must be deterministic and throw on a file it
   * cannot read (the plugin's name heads the error).
   */
  readonly digest: (text: string, files: ReadonlyMap<string, string>) => ReadonlyMap<string, string>
  /**
   * Root-relative files the lockfile names whose BYTES the install uses but
   * the lockfile does not pin (a patch file it names and records no hash
   * of). Their content hashes ('' when absent; unreadable refuses) reach
   * `digest` as `files` and join the memo's identity, so an edited patch
   * moves the key. A directory (a local path dependency) hashes every file
   * under it but `node_modules`, `.git` and what a task declares as its
   * outputs (`dependsOn` keys those). Called only when the memo misses.
   */
  readonly extraFiles?: (text: string) => readonly string[]
  /** Folded into the memo's identity: bump when `digest` folds differently. */
  readonly version: number
  /**
   * Stands for the functions in the memo's identity in place of their
   * text, which is not stable: the same plugin loaded from source and
   * from the workspace config's bytecode bundle prints differently (the
   * compiled binary's loader writes `throw Error(`, the bundle `throw new
   * Error(`), so each switch would miss the memo and parse again. Give a value that changes
   * whenever the functions do, such as a hash of their source files; two
   * claimants of one file must not share it.
   */
  readonly identity?: string
  /**
   * `'project'` (default): each task folds its own project's digest.
   * `'workspace'`: the whole file's hash into every task — the coarse key.
   */
  readonly scope?: 'project' | 'workspace'
  /**
   * The key part's name, as `vx why` shows it under the plugin's name.
   * Default `'deps'`.
   */
  readonly part?: string
  /**
   * Each member's links to other members, from the same text, kept in the
   * memo beside the digests so a `discover` hook reads them without a
   * parse. Core stores each value as JSON and never reads it: its shape is
   * the plugin's. Called once per distinct content, under either scope.
   */
  readonly links?: (text: string) => ReadonlyMap<string, L>
  /**
   * Each member's recorded dependency names, from the same text, kept in
   * the memo so a staleness check reads them without a parse. Called once
   * per distinct content.
   */
  readonly recorded?: (text: string) => ReadonlyMap<string, readonly string[]>
  /**
   * Each member's external dependencies by declared name, for a task's
   * `inputs.external`: member directory → `install`, what every name
   * shares (the install-wide settings, and what the member's node holds
   * beyond its names), and `names`, each declared name → a digest of what
   * it reaches. Undefined for a file that records no dependencies per
   * member (yarn 1): a task listing `external` is then refused at `vx lock`.
   * Called once per distinct content, as `digest` is.
   */
  readonly external?: (
    text: string,
    files: ReadonlyMap<string, string>,
  ) => ExternalDigests | undefined
}

/** `LockfileClaimOptions.external`'s answer: member directory → its external dependencies. */
export type ExternalDigests = ReadonlyMap<
  string,
  { readonly install: string; readonly names: ReadonlyMap<string, string> }
>

/** Whether a project (by member path), with a task's `inputs.external`, folds one extra file. */
type Reach = (member: string, external: readonly string[] | undefined) => Promise<boolean>

/** What a lockfile plugin spreads into `definePlugin` (`fingerprint`, `key`), and `links` for its own stages. */
export interface LockfileClaimHooks<L = unknown> {
  readonly fingerprint: FingerprintClaim
  key(task: TaskNode, ctx: KeyHookContext): Promise<Readonly<Record<string, string>> | undefined>
  /**
   * `links`' answer for the file as it is now, through the same memo
   * and gates as `key`; undefined when the file is absent. Not a hook: a
   * plugin calls it from its own `discover` or `project`.
   */
  links(ctx: {
    readonly workspaceRoot: string
    readonly cacheDir: string
  }): Promise<ReadonlyMap<string, L> | undefined>
  /** `recorded`'s answer for the file as it is now, as `links` reads it; undefined when the file is absent or `recorded` is unset. */
  recorded(ctx: {
    readonly workspaceRoot: string
    readonly cacheDir: string
  }): Promise<ReadonlyMap<string, ReadonlySet<string>> | undefined>
}

interface Digests<L> {
  /** xxh3 of the lockfile bytes and the extra files' hashes; '' when the file is absent. */
  readonly lock: string
  /** xxh3 of the lockfile bytes alone. */
  readonly bytes: string
  /** The extra files the digests read. */
  readonly extras: readonly string[]
  /** Each member's digest; undefined when the read that made this left them out. */
  readonly members: ReadonlyMap<string, string> | undefined
  readonly links: ReadonlyMap<string, L>
  readonly recorded: ReadonlyMap<string, ReadonlySet<string>> | undefined
}

/**
 * A root-relative extra file's content hash, '' when absent. A path above
 * the root is read too: a path dependency beside the checkout is what a
 * task reads, and left unread an edit in it would move no key. One
 * there but unreadable (EACCES, a symlink loop) refuses, as a settings file
 * does: folded as '', it keyed as no file at all.
 */
export function hashExtra(
  workspaceRoot: string,
  rel: string,
  hashes?: ExtraHashes,
): Promise<string> {
  const abs = path.resolve(workspaceRoot, rel)
  if (hashes === undefined) return hashOf(abs, rel)
  let held = hashes.held.get(abs)
  if (held === undefined) {
    held = hashOf(abs, rel, hashes)
    hashes.held.set(abs, held)
    // A refusal is the read's, never the memo's: the next ask reads again.
    held.catch(() => hashes.held.delete(abs))
  }
  return held
}

/**
 * One run's hash of each extra file, by absolute path: `--affected`, the
 * `discover` read and the key all ask for a path dependency's directory,
 * and each would walk and read all of it.
 * A run hashes before any task starts, so no task's write falls between.
 */
export interface ExtraHashes {
  readonly held: Map<string, Promise<string>>
  /** The workspace's declared outputs, asked only for a directory. */
  readonly declared?: () => Promise<OutputWriters>
  /** What each directory's hash left out, by its absolute path; filled with `held`. */
  readonly built?: Map<string, BuiltFiles>
  /** Whether `task`'s key folds `dep`'s, however deep. Set once the run has its graph. */
  folds?: (task: string, dep: string) => boolean
  /** Each claimant's answer for a task, asked again at the run's end. */
  readonly parts?: BuiltPart[]
}

/** The tasks that declare a file, by its real absolute path, as an output; none for any other. */
export type OutputWriters = (abs: string) => readonly string[]

/** The files of one directory tasks declare as outputs: who declares them, and their hash. */
export type BuiltFiles = readonly { readonly by: readonly string[]; hash: string }[]

/** What a task's key takes of the files `hashes` left out: undefined when nothing. */
type BuiltPart = (
  task: Pick<TaskNode, 'id' | 'projectDir' | 'config'>,
  hashes: ExtraHashes,
) => Promise<string | undefined>

/** The tasks whose key took files a task builds that are others now, of `tasks`. */
export async function builtMoved(
  tasks: Iterable<TaskNode>,
  then: ExtraHashes,
  now: ExtraHashes,
): Promise<string[]> {
  const out: string[] = []
  for (const task of tasks)
    for (const part of then.parts ?? [])
      if ((await part(task, then)) !== (await part(task, now))) {
        out.push(task.id)
        break
      }
  return out
}

/**
 * What the tasks of `projects` (every one of the workspace, by absolute
 * directory, never a run's alone: a key must not depend on what runs beside
 * it) declare as outputs.
 */
export async function declaredOutputs(
  workspaceRoot: string,
  projects: Iterable<readonly [dir: string, name: string, config: ProjectConfig | undefined]>,
): Promise<OutputWriters> {
  type Matcher = { readonly by: string; readonly matches: (rel: string) => boolean }
  const root = await realpath(workspaceRoot)
  const own = new Map<string, Matcher[] | (() => Matcher[])>()
  const anywhere = new Map<string, { by: string[]; matches: (rel: string) => boolean }>()
  for (const [dir, name, config] of projects) {
    const tasks = Object.entries(config?.tasks ?? {})
    // Matchers are made for the few projects a directory stands in.
    own.set(path.join(root, path.relative(workspaceRoot, dir)), () =>
      tasks.flatMap(([task, { outputs }]) =>
        (outputs?.files?.length ?? 0) > 0
          ? [{ by: `${name}#${task}`, matches: outputMatcher(outputs!.files!) }]
          : [],
      ),
    )
    for (const [task, { outputs }] of tasks) {
      const globs = outputs?.workspaceFiles ?? []
      if (globs.length === 0) continue
      const same = anywhere.get(globs.join('\0'))
      if (same !== undefined) same.by.push(`${name}#${task}`)
      else
        anywhere.set(globs.join('\0'), { by: [`${name}#${task}`], matches: outputMatcher(globs) })
    }
  }
  const matchersAt = (dir: string): Matcher[] => {
    const at = own.get(dir)!
    if (Array.isArray(at)) return at
    const made = at()
    own.set(dir, made)
    return made
  }
  return (abs) => {
    const by: string[] = []
    if (abs.startsWith(root + path.sep)) {
      const rel = relPosix(root, abs)
      for (const m of anywhere.values()) if (m.matches(rel)) by.push(...m.by)
    }
    // The nearest project above holds the file: another's `files` stop there.
    for (let dir = path.dirname(abs); ; dir = path.dirname(dir)) {
      if (own.has(dir)) {
        const rel = relPosix(dir, abs)
        for (const m of matchersAt(dir)) if (m.matches(rel)) by.push(m.by)
        return by
      }
      if (dir === path.dirname(dir)) return by
    }
  }
}

const RUN_HASHES = Symbol('vx.extraHashes')

/** `ctx` carrying the run's `ExtraHashes`; a spread of it keeps them, so a claim reads them from the context a hook hands it. */
export function withExtraHashes<T extends object>(ctx: T, hashes: ExtraHashes | undefined): T {
  return hashes === undefined ? ctx : Object.assign(ctx, { [RUN_HASHES]: hashes })
}

/** The `ExtraHashes` `withExtraHashes` gave `ctx`; undefined for a context core did not make. */
export function extraHashesOf(ctx: object): ExtraHashes | undefined {
  return (ctx as { [RUN_HASHES]?: ExtraHashes })[RUN_HASHES]
}

const AS_RECORDED = Symbol('vx.asRecorded')

/**
 * `ctx` asking `digests` for the file's digests as if each extra file still
 * held the hash `vx lock` recorded: with an extra moved since, a digest that
 * moved under these is the claimed file's own change (an install, a merge),
 * which the record must refuse, not an edit in a linked directory.
 */
export function withRecordedExtras<T extends object>(
  ctx: T,
  extras: Readonly<Record<string, string>>,
): T {
  return Object.assign(ctx, { [AS_RECORDED]: extras })
}

/** Whether `digests` answered as `withRecordedExtras` asked; a plugin that ignores it answers as now. */
export function answeredAsRecorded(answer: unknown): boolean {
  return (answer as { [AS_RECORDED]?: true } | undefined)?.[AS_RECORDED] === true
}

async function hashOf(abs: string, rel: string, hashes?: ExtraHashes): Promise<string> {
  try {
    return xxh3hex(await Bun.file(abs).bytes())
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'EISDIR') {
      const { hash, built } = await hashDir(abs, await hashes?.declared?.())
      hashes?.built?.set(abs, built)
      return hash
    }
    if (code === 'ENOENT' || code === 'ENOTDIR') return ''
    throw unreadable(rel, err)
  }
}

function unreadable(rel: string, err: unknown): UserError {
  return new UserError(
    `${rel}: cannot be read (${err instanceof Error ? err.message : String(err)}) — vx keys tasks on it; give this user read access to it, then re-run`,
  )
}

/** Names `hashDir` never reads: an install, git's own files, `vx watch`'s probe, the copy `vx lock` writes. */
export const UNHASHED: ReadonlySet<string> = new Set([
  'node_modules',
  '.git',
  '.vx-watch-probe',
  REVIEW_FILE,
])

/**
 * Every file under `dir` but its `node_modules` and `.git`, as `rel\0hash`
 * lines in sorted order. Links are followed: a linked file is what a task
 * reads, and the scan skipped it, so an edit to its target moved no key.
 * The walk never enters `node_modules` or `.git`: a glob of `**` that
 * dropped them after would list every file under them. A linked directory
 * that is one of its own ancestors is not entered again.
 * Nor is a file a task declares as its output read, by its real place (Yarn 1
 * names `node_modules/lib`, a link to the package): the run writes it, so read
 * here it moved every key the run had taken. Nothing else there is `''`, the
 * folder before its build. `built` is what was left out, for a task that
 * does not key on the one that writes it.
 */
async function hashDir(
  dir: string,
  declared?: OutputWriters,
): Promise<{ hash: string; built: BuiltFiles }> {
  const rels: string[] = []
  const left = new Map<string, { by: readonly string[]; rels: string[] }>()
  const add = (rel: string, real: string): void => {
    const by = declared?.(real) ?? []
    if (by.length === 0) return void rels.push(rel)
    const key = by.join('\0')
    const group = left.get(key)
    if (group === undefined) left.set(key, { by, rels: [rel] })
    else group.rels.push(rel)
  }
  const walk = async (rel: string, real: string, ancestors: readonly string[]): Promise<void> => {
    const entries = await readdir(path.join(dir, rel), { withFileTypes: true })
    await Promise.all(
      entries.map(async (e) => {
        // `vx watch` writes and removes its delivery probe (watch-fs.ts
        // WATCH_PROBE) in each folder it arms, recorded ones included: read
        // mid-walk it keyed a passing file or failed `vx lock` with ENOENT.
        if (UNHASHED.has(e.name)) return
        const child = rel === '' ? e.name : `${rel}/${e.name}`
        if (e.isFile()) return add(child, path.join(real, e.name))
        if (e.isDirectory()) return walk(child, path.join(real, e.name), [...ancestors, real])
        // A link, or an entry the filesystem gave no type: what it names decides.
        const abs = path.join(dir, child)
        const st = await stat(abs).catch(() => undefined)
        if (st === undefined) return
        const target = await realpath(abs)
        if (st.isFile()) {
          add(child, target)
        } else if (st.isDirectory()) {
          if (target !== real && !ancestors.includes(target))
            await walk(child, target, [...ancestors, real])
        }
      }),
    )
  }
  await walk('', await realpath(dir), [])
  const hashed = async (some: string[]): Promise<string> => {
    some.sort()
    const lines = await Promise.all(
      some.map(async (rel) => `${rel}\0${xxh3hex(await Bun.file(path.join(dir, rel)).bytes())}`),
    )
    return `dir\0${xxh3hex(lines.join('\n'))}`
  }
  const built = await Promise.all(
    [...left.values()].map(async (g) => ({ by: g.by, hash: await hashed(g.rels) })),
  )
  return { hash: declared !== undefined && rels.length === 0 ? '' : await hashed(rels), built }
}

/**
 * A file's identity for the in-process gate, as `LocalMemo.hashFile`'s memo
 * keys one: size and mtime alone kept the digests of a lockfile or patch
 * replaced by another of the same size with its mtime kept (`cp -p`,
 * `tar -x`), and no task sets a ctime. Given `readAt` (taken before the
 * read), a file changed within the racy window of it is recorded as `RACY`,
 * which no stat matches: on a file system that keeps whole seconds a
 * same-size rewrite later in the read's second kept every field, and the
 * next cycle of `vx watch` served the first bytes' digests.
 */
function identityOf(
  st: { size: number; mtimeMs: number; ctimeMs: number; ino: number },
  readAt?: number,
): string {
  if (readAt !== undefined && st.ctimeMs >= readAt - racyWindowMs(st.ctimeMs, FILE_HASH_RACY_MS))
    return RACY
  return `${st.size}:${st.mtimeMs}:${st.ctimeMs}:${st.ino}`
}

const RACY = 'racy'

// A directory's own stat moves only when an entry is added or removed, not
// when a file in it is edited: its identity is its content hash.
async function statsOf(
  workspaceRoot: string,
  rels: readonly string[],
  hashes: ExtraHashes | undefined,
  readAt?: number,
): Promise<string[]> {
  return Promise.all(
    rels.map((rel) =>
      stat(path.resolve(workspaceRoot, rel)).then(
        (st) => (st.isDirectory() ? hashExtra(workspaceRoot, rel, hashes) : identityOf(st, readAt)),
        () => 'gone',
      ),
    ),
  )
}

/** Each file's identity, taken BEFORE its hash, so a write between the two re-reads it. */
async function hashExtras(
  workspaceRoot: string,
  rels: readonly string[],
  run: ExtraHashes | undefined,
): Promise<{ hashes: Record<string, string>; stats: Record<string, string> }> {
  const ids = await statsOf(workspaceRoot, rels, run, Date.now())
  const stats = Object.fromEntries(rels.map((rel, i) => [rel, ids[i]!] as const))
  const hashes = Object.fromEntries(
    await Promise.all(
      rels.map(async (rel) => [rel, await hashExtra(workspaceRoot, rel, run)] as const),
    ),
  )
  return { hashes, stats }
}

export function lockfileClaim<L = unknown>(
  options: LockfileClaimOptions<L>,
): LockfileClaimHooks<L> {
  const { file, digest, version } = options
  const scope = options.scope ?? 'project'
  const part = options.part ?? 'deps'
  // `version` is one claimant's counter, and another claimant of the file
  // at the same number read this one's memo: one that named no extra file
  // left the other's patch edits out of its key. The functions'
  // source stands for the claimant, or the `identity` the plugin gives for
  // it; a rebuild that changes it is a miss.
  // The scope too: a workspace-scope memo holds no digests. The `links`
  // token keeps its old spelling, so the memo outlives the option's rename.
  const claimant = xxh3hex(
    [
      part,
      scope,
      ...(options.identity !== undefined
        ? [
            `identity:${options.identity}`,
            options.extraFiles === undefined ? '' : 'extraFiles',
            options.links === undefined ? '' : 'importers',
            options.recorded === undefined ? '' : 'recorded',
          ]
        : [
            String(digest),
            String(options.extraFiles ?? ''),
            String(options.links ?? ''),
            String(options.recorded ?? ''),
          ]),
    ].join('\0'),
  )
  if (scope !== 'project' && scope !== 'workspace') {
    throw new Error(`scope must be 'project' or 'workspace', not ${JSON.stringify(scope)}`)
  }
  // Per workspace root: what the last read saw. Each file's identity gates
  // a re-read; the content hash decides whether the digests are current.
  const seen = new Map<
    string,
    {
      identity: string
      extras: readonly string[]
      extraStats: Readonly<Record<string, string>>
      digests: Digests<L>
      /** The memo a run found no index to keep in (a discover before the first run's open). */
      unsaved?: LockfileMemo
    }
  >()
  // Workspace scope with nothing else to keep has nothing a memo saves.
  const memoises =
    scope === 'project' || options.links !== undefined || options.recorded !== undefined
  const readMemo = (cacheDir: string, lock: string) => {
    const memo = readLockfileMemo(cacheDir, file, claimant)
    if (memo === undefined || memo.version !== version || memo.lock !== lock) return undefined
    return memo
  }
  // Per run: every `key` call of one run gets the same context object.
  const perRun = new WeakMap<object, Promise<Digests<L>>>()
  const externalPerRun = new WeakMap<object, Promise<ExternalDigests | undefined>>()
  // Per workspace root: the last external digests, by the `lock` they are of.
  const externalSeen = new Map<string, { lock: string; external: ExternalDigests | undefined }>()
  // Its own memo row: the digests by name live beside, not in, the
  // claimant's row, which a run reads without them.
  const externalClaimant = xxh3hex(`${claimant}\0external`)
  const extrasPerRun = new WeakMap<object, Promise<readonly string[]>>()
  const builtPerRun = new WeakMap<object, BuiltPart>()
  const lockedPerRun = new WeakMap<
    object,
    Promise<((dir: string) => string | undefined) | undefined>
  >()

  /** `withDigests`: each member's digest too, which only `vx lock` and `--affected` read. */
  const load = async (
    workspaceRoot: string,
    cacheDir: string,
    withDigests: boolean,
    run: ExtraHashes | undefined,
  ): Promise<Digests<L>> => {
    const full = path.join(workspaceRoot, file)
    let identity: string
    let stamped: string
    try {
      const readAt = Date.now()
      const st = await stat(full)
      identity = identityOf(st)
      stamped = identityOf(st, readAt)
    } catch {
      const digests: Digests<L> = {
        lock: '',
        bytes: '',
        extras: [],
        members: new Map(),
        links: new Map(),
        recorded: undefined,
      }
      seen.set(workspaceRoot, { identity: 'gone', extras: [], extraStats: {}, digests })
      return digests
    }
    const last = seen.get(workspaceRoot)
    if (
      last !== undefined &&
      last.identity === identity &&
      (!withDigests || last.digests.members !== undefined)
    ) {
      const now = await statsOf(workspaceRoot, last.extras, run)
      if (now.every((s, i) => s === last.extraStats[last.extras[i]!])) {
        if (last.unsaved !== undefined && writeLockfileMemo(cacheDir, file, claimant, last.unsaved))
          delete last.unsaved
        return last.digests
      }
    }
    const bytes = await Bun.file(full).bytes()
    const lockHash = xxh3hex(bytes)
    // The extra files the last digest read, and their hashes now: a warm run
    // re-hashes the files the memo names and never parses to learn them.
    // A memo no index could keep yet is this process's own, read again when
    // a racy identity sent the gate here over unchanged bytes.
    const kept = last?.unsaved?.lock === lockHash ? last.unsaved : undefined
    const memo = memoises ? (readMemo(cacheDir, lockHash) ?? kept) : undefined
    let extras: Record<string, string> = {}
    let extraStats: Record<string, string> = {}
    let members: ReadonlyMap<string, string> | undefined
    let links: ReadonlyMap<string, L> = new Map()
    let recorded: ReadonlyMap<string, readonly string[]> | undefined
    let unsaved: LockfileMemo | undefined
    let served = false
    if (memo !== undefined && (!withDigests || memo.importers !== null)) {
      const now = await hashExtras(workspaceRoot, Object.keys(memo.extras), run)
      if (Object.entries(memo.extras).every(([rel, h]) => now.hashes[rel] === h)) {
        served = true
        extras = memo.extras
        extraStats = now.stats
        members = memo.importers === null ? undefined : new Map(Object.entries(memo.importers))
        links = new Map(Object.entries(memo.edges as Record<string, L>))
        recorded = memo.recorded === undefined ? undefined : new Map(Object.entries(memo.recorded))
        if (memo === kept && !writeLockfileMemo(cacheDir, file, claimant, memo)) unsaved = memo
      }
    }
    if (!served) {
      const text = decode(bytes)
      const rels = [...new Set(options.extraFiles?.(text) ?? [])].sort()
      const now = await hashExtras(workspaceRoot, rels, run)
      extras = now.hashes
      extraStats = now.stats
      members =
        scope === 'workspace'
          ? new Map<string, string>()
          : withDigests
            ? digest(text, new Map(Object.entries(extras)))
            : undefined
      links = options.links?.(text) ?? new Map()
      recorded = options.recorded?.(text)
      if (memoises) {
        const kept: LockfileMemo = {
          version,
          lock: lockHash,
          extras,
          importers: members === undefined ? null : Object.fromEntries(members),
          edges: Object.fromEntries(links),
          ...(recorded !== undefined ? { recorded: Object.fromEntries(recorded) } : {}),
        }
        if (!writeLockfileMemo(cacheDir, file, claimant, kept)) unsaved = kept
      }
    }
    const rels = Object.keys(extras)
    const lock =
      rels.length === 0
        ? lockHash
        : xxh3hex([lockHash, ...rels.map((r) => `${r}\0${extras[r]}`)].join('\0'))
    const digests: Digests<L> = {
      lock,
      bytes: lockHash,
      extras: rels,
      members,
      links,
      recorded:
        recorded === undefined
          ? undefined
          : new Map([...recorded].map(([i, names]) => [i, new Set(names)])),
    }
    seen.set(workspaceRoot, {
      identity: stamped,
      extras: rels,
      extraStats,
      digests,
      ...(unsaved !== undefined ? { unsaved } : {}),
    })
    return digests
  }
  /**
   * Each project's digest for this run: the lock's, unless an extra file
   * it records moved since (then a digest of the file as it is now, as
   * `vx lock` would record it); undefined when the file is absent.
   */
  const lockedOnce = (
    ctx: KeyHookContext,
  ): Promise<((dir: string) => string | undefined) | undefined> => {
    let p = lockedPerRun.get(ctx)
    if (p === undefined) {
      p = (async () => {
        const rec = await ctx.locked(file)
        if (rec === undefined) return undefined
        const rels = Object.keys(rec.extras)
        const run = extraHashesOf(ctx)
        const now = await Promise.all(rels.map((rel) => hashExtra(ctx.workspaceRoot, rel, run)))
        if (now.every((h, i) => h === rec.extras[rels[i]!])) {
          return (dir: string) => rec.digest(dir)
        }
        const digests = await load(ctx.workspaceRoot, ctx.cacheDir, true, run)
        const members = digests.members!
        return (dir: string) => digestFor(members, memberOf(ctx.workspaceRoot, dir))
      })()
      lockedPerRun.set(ctx, p)
    }
    return p
  }
  // Its own memo row: a parse under the recorded hashes is not what the
  // file and its extras resolve to now, which the claimant's row and the
  // in-process gate keep.
  const asOfClaimant = xxh3hex(`${claimant}\0recorded`)
  // Per workspace root, the last such parse: kept where no index is open yet.
  const asOfSeen = new Map<string, { identity: string; memo: LockfileMemo }>()
  const digestsAsOf = async (
    ctx: FingerprintContext,
    asOf: Readonly<Record<string, string>>,
  ): Promise<(FingerprintDigests & { [AS_RECORDED]: true }) | undefined> => {
    const answer = (m: LockfileMemo): FingerprintDigests & { [AS_RECORDED]: true } => {
      const members = new Map(Object.entries(m.importers!))
      return {
        hash: m.lock,
        projects: Object.fromEntries(
          ctx.projects.map((p) => [p.name, digestFor(members, memberOf(ctx.workspaceRoot, p.dir))]),
        ),
        [AS_RECORDED]: true,
      }
    }
    const full = path.join(ctx.workspaceRoot, file)
    let identity: string
    try {
      const readAt = Date.now()
      identity = identityOf(await stat(full), readAt)
    } catch {
      return undefined
    }
    // As `load`'s gate: the file unmoved, under the same hashes, reads nothing.
    const last = asOfSeen.get(ctx.workspaceRoot)
    if (last?.identity === identity && identity !== RACY && Bun.deepEquals(last.memo.extras, asOf))
      return answer(last.memo)
    let bytes: Uint8Array
    try {
      bytes = await Bun.file(full).bytes()
    } catch {
      return undefined
    }
    const lockHash = xxh3hex(bytes)
    const fits = (m: LockfileMemo | undefined): m is LockfileMemo =>
      m !== undefined &&
      m.version === version &&
      m.lock === lockHash &&
      m.importers !== null &&
      Bun.deepEquals(m.extras, asOf)
    let memo = last?.memo
    if (!fits(memo)) memo = readLockfileMemo(ctx.cacheDir, file, asOfClaimant)
    if (!fits(memo)) {
      memo = {
        version,
        lock: lockHash,
        extras: { ...asOf },
        importers: Object.fromEntries(digest(decode(bytes), new Map(Object.entries(asOf)))),
        edges: {},
      }
      writeLockfileMemo(ctx.cacheDir, file, asOfClaimant, memo)
    }
    asOfSeen.set(ctx.workspaceRoot, { identity, memo })
    return answer(memo)
  }
  /**
   * `external`'s answer for the file and its extra files as `d` read them;
   * undefined when the plugin keys no name. The memo keeps it by `d.lock`,
   * so a warm run parses nothing.
   */
  const externalOf = async (
    workspaceRoot: string,
    cacheDir: string,
    d: Digests<L>,
    run: ExtraHashes | undefined,
  ): Promise<ExternalDigests | undefined> => {
    const ext = options.external
    if (ext === undefined || d.lock === '') return undefined
    const last = externalSeen.get(workspaceRoot)
    if (last?.lock === d.lock) return last.external
    let external: ExternalDigests | undefined
    const memo = readLockfileMemo(cacheDir, file, externalClaimant)
    if (memo !== undefined && memo.version === version && memo.lock === d.lock) {
      const held = memo.edges as Record<string, [string, Record<string, string>]> | null
      external =
        held === null || Object.hasOwn(held, '\0none')
          ? undefined
          : new Map(
              Object.entries(held).map(([m, [install, names]]) => [
                m,
                { install, names: new Map(Object.entries(names)) },
              ]),
            )
    } else {
      const bytes = await Bun.file(path.join(workspaceRoot, file)).bytes()
      const files = new Map(
        await Promise.all(
          d.extras.map(async (rel) => [rel, await hashExtra(workspaceRoot, rel, run)] as const),
        ),
      )
      external = ext(decode(bytes), files)
      writeLockfileMemo(cacheDir, file, externalClaimant, {
        version,
        lock: d.lock,
        extras: {},
        importers: null,
        edges:
          external === undefined
            ? { '\0none': true }
            : Object.fromEntries(
                [...external].map(([m, e]) => [m, [e.install, Object.fromEntries(e.names)]]),
              ),
      })
    }
    externalSeen.set(workspaceRoot, { lock: d.lock, external })
    return external
  }
  const externalOnce = (ctx: KeyHookContext): Promise<ExternalDigests | undefined> => {
    let p = externalPerRun.get(ctx)
    if (p === undefined) {
      p = loadOnce(ctx).then((d) =>
        externalOf(ctx.workspaceRoot, ctx.cacheDir, d, extraHashesOf(ctx)),
      )
      externalPerRun.set(ctx, p)
    }
    return p
  }
  /** The extra files of this run's lockfile, each hashed. */
  const extrasOnce = (ctx: KeyHookContext): Promise<readonly string[]> => {
    let p = extrasPerRun.get(ctx)
    if (p === undefined) {
      p = (async () => {
        // The lock records no digest of a whole file.
        const rec = scope === 'project' ? await ctx.locked(file) : undefined
        const rels = rec === undefined ? (await loadOnce(ctx)).extras : Object.keys(rec.extras)
        const run = extraHashesOf(ctx)
        await Promise.all(rels.map((rel) => hashExtra(ctx.workspaceRoot, rel, run)))
        return rels
      })()
      extrasPerRun.set(ctx, p)
    }
    return p
  }
  /**
   * Whether the extra file `rel` is in what a project folds: its digests with
   * that file changed beside those without, the claimant's own answer. The memo
   * keeps which members moved.
   */
  const reachOf = async (ctx: KeyHookContext, rel: string): Promise<Reach> => {
    const at = await loadOnce(ctx)
    const run = extraHashesOf(ctx)
    const files = new Map(
      await Promise.all(
        at.extras.map(async (r) => [r, await hashExtra(ctx.workspaceRoot, r, run)] as const),
      ),
    )
    const other = new Map(files).set(rel, xxh3hex(`${files.get(rel) ?? ''}\0changed`))
    const text = async (): Promise<string> =>
      decode(await Bun.file(path.join(ctx.workspaceRoot, file)).bytes())
    const row = xxh3hex(`${claimant}\0reach\0${rel}`)
    let memo = readLockfileMemo(ctx.cacheDir, file, row)
    if (memo?.version !== version || memo.lock !== at.lock) {
      const lockfile = await text()
      const [then, now] = [digest(lockfile, files), digest(lockfile, other)]
      memo = {
        version,
        lock: at.lock,
        extras: {},
        importers: Object.fromEntries(
          [...then].map(([m, d]) => [m, d === now.get(m) ? 'same' : 'moved']),
        ),
        edges: {},
      }
      writeLockfileMemo(ctx.cacheDir, file, row, memo)
    }
    const members = new Map(Object.entries(memo.importers!))
    let named: Promise<[ExternalDigests | undefined, ExternalDigests | undefined]> | undefined
    return async (member, patterns) => {
      const ext = options.external
      if (patterns !== undefined && ext !== undefined) {
        named ??= text().then((t) => [ext(t, files), ext(t, other)])
        const [then, now] = await named
        if (then !== undefined && now !== undefined)
          return !Bun.deepEquals(
            externalParts(then, member, patterns),
            externalParts(now, member, patterns),
          )
      }
      return members.get(nearestMember(members, member)) === 'moved' || members.get('.') === 'moved'
    }
  }
  /**
   * What a key takes of the files a folder's hash leaves out, for a task that
   * folds none of the tasks declaring them: a build it does not name, or a
   * formatter whose outputs are the folder's sources.
   */
  const builtPartOf = (ctx: KeyHookContext): BuiltPart => {
    const reaches = new Map<string, Promise<Reach>>()
    const dirsOf = new WeakMap<ExtraHashes, (readonly [string, BuiltFiles])[]>()
    return async (task, hashes) => {
      const rels = await extrasOnce(ctx)
      let dirs = dirsOf.get(hashes)
      if (dirs === undefined) {
        dirs = rels.flatMap((rel) => {
          const files = hashes.built?.get(path.resolve(ctx.workspaceRoot, rel)) ?? []
          return files.length === 0 ? [] : [[rel, files] as const]
        })
        dirsOf.set(hashes, dirs)
      }
      const folds = extraHashesOf(ctx)?.folds
      const lines: string[] = []
      for (const [rel, files] of dirs) {
        const left = files.filter(
          ({ by }) => !by.some((id) => id === task.id || folds?.(task.id, id) === true),
        )
        if (left.length === 0) continue
        if (scope === 'project') {
          let reach = reaches.get(rel)
          if (reach === undefined) reaches.set(rel, (reach = reachOf(ctx, rel)))
          const member = memberOf(ctx.workspaceRoot, task.projectDir)
          if (!(await (await reach)(member, task.config.inputs?.external))) continue
        }
        for (const { by, hash } of left) lines.push([rel, ...by, hash].join('\0'))
      }
      return lines.length === 0 ? undefined : xxh3hex(lines.sort().join('\n'))
    }
  }
  const loadOnce = (ctx: KeyHookContext): Promise<Digests<L>> => {
    let p = perRun.get(ctx)
    if (p === undefined) {
      p = load(ctx.workspaceRoot, ctx.cacheDir, false, extraHashesOf(ctx))
      perRun.set(ctx, p)
    }
    return p
  }

  /** A task's digest, or by name what its `inputs.external` lists. */
  const ownParts = async (
    task: TaskNode,
    ctx: KeyHookContext,
  ): Promise<Readonly<Record<string, string>> | undefined> => {
    if (scope === 'project') {
      // A key asked of a bare node (a test, a plugin probing) has no config.
      const patterns = (task.config as TaskNode['config'] | undefined)?.inputs?.external
      if (patterns !== undefined && options.external !== undefined) {
        const ext = await externalOnce(ctx)
        if (ext !== undefined) {
          const parts = externalParts(ext, memberOf(ctx.workspaceRoot, task.projectDir), patterns)
          return Object.fromEntries(
            Object.entries(parts).map(([n, v]) => [n === '' ? part : `${part}:${n}`, v]),
          )
        }
      }
      const digestOf = await lockedOnce(ctx)
      const own = digestOf?.(task.projectDir)
      return own === undefined ? undefined : { [part]: own }
    }
    const digests = await loadOnce(ctx)
    return digests.lock === '' ? undefined : { [part]: digests.lock }
  }

  return {
    fingerprint: {
      files: [file],
      affected(change: FingerprintChange, ctx: FingerprintContext) {
        // One side absent: the file appeared or went — every project's
        // installed dependencies are in question.
        if (change.before === null || change.after === null) return undefined
        if (scope === 'workspace') return undefined
        // WHICH side failed is the whole difference between "your
        // lockfile is broken" and "the base commit's is" — a migration
        // commit hits the second, and the bare parser message names neither.
        // A changed extra file is folded by its content on each side; one
        // left out is the same on both, so it moves no digest either way.
        const extrasOf = (pick: 'before' | 'after'): Map<string, string> => {
          const out = new Map<string, string>()
          for (const [rel, sides] of change.extras ?? []) {
            const bytes = sides[pick]
            out.set(rel, bytes === null ? '' : xxh3hex(bytes))
          }
          return out
        }
        const sideOf = (
          bytes: Uint8Array,
          pick: 'before' | 'after',
          side: string,
        ): ReadonlyMap<string, string> => {
          try {
            return digest(decode(bytes), extrasOf(pick))
          } catch (err) {
            throw new Error(`${err instanceof Error ? err.message : String(err)} (${side})`)
          }
        }
        const before = sideOf(change.before, 'before', BASE_SIDE)
        const after = sideOf(change.after, 'after', `in the working tree`)
        // By name too, for a task that keys on some of them
        // (`inputs.external`): the parts its key folds, on each side.
        const ext = options.external
        const externalOn = (bytes: Uint8Array, pick: 'before' | 'after') =>
          ext === undefined ? undefined : ext(decode(bytes), extrasOf(pick))
        const extBefore = externalOn(change.before, 'before')
        const extAfter = extBefore === undefined ? undefined : externalOn(change.after, 'after')
        // `before` is read under the working tree's settings (a catalog the
        // lockfile names): where that is not what the base recorded, the
        // names cannot say what moved, and only the record can say whether.
        const { recorded } = change
        const asLocked =
          recorded === undefined || extAfter === undefined
            ? undefined
            : Object.keys(recorded.extras).length === 0
              ? before
              : digest(decode(change.before), new Map(Object.entries(recorded.extras)))
        let asNow: ReadonlyMap<string, string> | undefined
        const names: Array<string | ExternalMoved> = []
        for (const p of ctx.projects) {
          const member = memberOf(ctx.workspaceRoot, p.dir)
          const was = asLocked === undefined ? undefined : recorded!.of(p.name)
          if (was !== undefined && was !== digestFor(asLocked!, member)) {
            asNow ??= digest(
              decode(change.after),
              new Map([...Object.entries(recorded!.extras), ...extrasOf('after')]),
            )
            if (was !== digestFor(asNow, member)) names.push(p.name)
            continue
          }
          const whole = digestFor(before, member) !== digestFor(after, member)
          if (extBefore === undefined || extAfter === undefined) {
            if (whole) names.push(p.name)
            continue
          }
          const then = externalParts(extBefore, member, undefined)
          const now = externalParts(extAfter, member, undefined)
          const moved = [...new Set([...Object.keys(then), ...Object.keys(now)])]
            .filter((n) => then[n] !== now[n])
            .sort()
          if (whole || moved.length > 0) names.push({ project: p.name, moved })
        }
        return names
      },
      ...(options.external !== undefined && scope === 'project'
        ? {
            async external(_file: string, ctx: FingerprintContext) {
              const d = await load(ctx.workspaceRoot, ctx.cacheDir, false, extraHashesOf(ctx))
              const ext = await externalOf(ctx.workspaceRoot, ctx.cacheDir, d, extraHashesOf(ctx))
              if (ext === undefined) return undefined
              return Object.fromEntries(
                ctx.projects.map((p) => [
                  p.name,
                  declaredNames(ext, memberOf(ctx.workspaceRoot, p.dir)),
                ]),
              )
            },
          }
        : {}),
      // What `vx lock` commits and a run checks against: memoized by the
      // file's hash, so a warm run parses nothing.
      async digests(_file: string, ctx: FingerprintContext) {
        if (scope === 'workspace') return undefined
        const asOf = (ctx as { [AS_RECORDED]?: Readonly<Record<string, string>> })[AS_RECORDED]
        if (asOf !== undefined) return digestsAsOf(ctx, asOf)
        const digests = await load(ctx.workspaceRoot, ctx.cacheDir, true, extraHashesOf(ctx))
        if (digests.lock === '') return undefined
        const members = digests.members!
        return {
          hash: digests.bytes,
          projects: Object.fromEntries(
            ctx.projects.map((p) => [
              p.name,
              digestFor(members, memberOf(ctx.workspaceRoot, p.dir)),
            ]),
          ),
          ...(digests.extras.length > 0 ? { extras: digests.extras } : {}),
        }
      },
      ...(options.extraFiles !== undefined
        ? {
            // The memo records which files these exact bytes name, for this
            // parser: `--affected` asks on every diff, and a cold parse of
            // a large lockfile was most of its selection's cost.
            async extraFiles(_file: string, bytes: Uint8Array, ctx: FingerprintContext) {
              const memo = memoises ? readMemo(ctx.cacheDir, xxh3hex(bytes)) : undefined
              return memo !== undefined
                ? Object.keys(memo.extras)
                : options.extraFiles!(decode(bytes))
            },
          }
        : {}),
    },
    async key(task, ctx) {
      const parts = await ownParts(task, ctx)
      const hashes = extraHashesOf(ctx)
      if (hashes?.built === undefined) return parts
      let of = builtPerRun.get(ctx)
      if (of === undefined) {
        builtPerRun.set(ctx, (of = builtPartOf(ctx)))
        hashes.parts?.push(of)
      }
      const built = await of(task, hashes)
      return built === undefined ? parts : { ...parts, [`${part}:built`]: built }
    },
    async links(ctx) {
      const digests = await load(ctx.workspaceRoot, ctx.cacheDir, false, extraHashesOf(ctx))
      return digests.lock === '' ? undefined : digests.links
    },
    async recorded(ctx) {
      const digests = await load(ctx.workspaceRoot, ctx.cacheDir, false, extraHashesOf(ctx))
      return digests.lock === '' ? undefined : digests.recorded
    },
  }
}

/**
 * A project's digest: its own member's AND the root member's. The root's
 * dependencies reach every project (a workspace-wide tool, a shared
 * toolchain), so a root bump that moved only the root's digest would
 * replay the old tool's output. A project the lockfile has no member for
 * folds its nearest listed ancestor's, whose dependencies it resolves;
 * the root's alone would key it on no bump only that ancestor reached.
 * Outside every member it folds the root's alone; a file with neither
 * folds a constant, whose spelling is key material.
 */
function digestFor(members: ReadonlyMap<string, string>, member: string): string {
  const dir = nearestMember(members, member)
  const own = members.get(dir)
  const root = members.get('.')
  if (own === undefined) return root ?? 'no-importer'
  if (root === undefined || dir === '.') return own
  return xxh3hex(`${own}\0${root}`)
}

/** The nearest listed member at or above `member`; the root when none is. */
function nearestMember(members: ReadonlyMap<string, unknown>, member: string): string {
  let dir = member
  while (dir !== '.' && !members.has(dir)) {
    const slash = dir.lastIndexOf('/')
    dir = slash === -1 ? '.' : dir.slice(0, slash)
  }
  return dir
}

/**
 * A project's external parts, as `digestFor` folds its digest: its nearest
 * listed member's and the root's. `''` is what every task keys whatever it
 * lists: what every name shares and, in a project below the root, all of
 * the root's names, which the project does not control. Each other key is
 * a name the project itself declares that `patterns` selects (all when
 * undefined).
 */
function externalParts(
  ext: ExternalDigests,
  member: string,
  patterns: readonly string[] | undefined,
): Record<string, string> {
  const dir = nearestMember(ext, member)
  const own = ext.get(dir)
  const out: Record<string, string> = {}
  if (own === undefined) {
    out[''] = 'no-importer'
    return out
  }
  if (member === '.') {
    out[''] = own.install
    for (const name of [...own.names.keys()].sort())
      if (externalSelects(patterns, name)) out[name] = own.names.get(name)!
    return out
  }
  // A project outside every member resolves the root's dependencies only:
  // it declares none of its own, and the root's are not its to filter.
  const root = ext.get('.')
  const mine = dir === '.' ? undefined : own
  const rootNames = [...(root?.names ?? [])].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  out[''] = xxh3hex(
    [mine?.install ?? '', root?.install ?? '', ...rootNames.map(([n, d]) => `${n}=${d}`)].join(
      '\0',
    ),
  )
  for (const name of [...(mine?.names.keys() ?? [])].sort())
    if (externalSelects(patterns, name)) out[name] = mine!.names.get(name)!
  return out
}

/**
 * The names a task of the project at `member` may list: its own and, below
 * the root, the root's. Listing a root name is allowed though it is keyed
 * whatever the list says.
 */
function declaredNames(ext: ExternalDigests, member: string): string[] {
  const own = Object.keys(externalParts(ext, member, undefined)).filter((n) => n !== '')
  const root = member === '.' ? [] : [...(ext.get('.')?.names.keys() ?? [])]
  return [...new Set([...own, ...root])].sort()
}

/** The lockfile's member path for a project directory: `.` for the root, POSIX otherwise. */
function memberOf(workspaceRoot: string, projectDir: string): string {
  return relPosix(workspaceRoot, projectDir) || '.'
}

function decode(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes)
}

// --- Reach digests -----------------------------------------------------------

/**
 * Each member of a cycle as what it is and where its edges land, by
 * colour refinement: a member starts as its material and the child
 * digests its edges leave the cycle for, then folds its in-cycle
 * targets' labels until no two labels part further. A lockfile may key
 * two copies of one version alike (installed at two places, each
 * resolving another version of a dependency), so by material alone two
 * members swapping copies, in the cycle or out of it, would move nothing. Two members left with
 * one label have the same material, reach the same children, and their
 * in-cycle edges land on labels alike to every depth. Telling such a pair
 * apart takes an isomorphism test; it needs a cycle where copies of one
 * version reach alike at every step, which no swap of what one reaches
 * produces.
 */
function cycleLabels(
  g: ReachGraph,
  members: readonly number[],
  childOf: (w: number) => string | undefined,
): string[] {
  let label = new Map<number, string>()
  for (const m of members) {
    const out = new Set<string>()
    for (const w of g.edges[m]!) {
      const child = w === m ? undefined : childOf(w)
      if (child !== undefined) out.add(child)
    }
    label.set(m, xxh3hex(`${g.material[m]!}\0${[...out].sort().join('\0')}`))
  }
  let parts = new Set(label.values()).size
  for (;;) {
    const next = new Map<number, string>()
    for (const m of members) {
      const inner = new Set<string>()
      for (const w of g.edges[m]!) if (w !== m && label.has(w)) inner.add(label.get(w)!)
      next.set(m, xxh3hex(`${label.get(m)!}\0${[...inner].sort().join('\0')}`))
    }
    label = next
    const now = new Set(label.values()).size
    if (now === parts) return members.map((m) => label.get(m)!)
    parts = now
  }
}

/** A dependency graph: one material string per node and its out-edges by index. */
export interface ReachGraph {
  readonly material: readonly string[]
  readonly edges: ReadonlyArray<readonly number[]>
}

/**
 * One digest per node over everything the node reaches, Merkle-style: a
 * change anywhere in a node's reach moves its digest, a change elsewhere
 * does not. Lockfiles carry dependency cycles, so the unit is the
 * strongly connected component: Tarjan's walk (iterative — a dependency
 * chain can be thousands deep) emits components children-first, and each
 * folds its members (sorted), each as its material and the materials its
 * edges land on, and the digests of the nodes its edges leave for (sorted).
 * A cycle member's digest is its component's and its label: an edge into
 * the cycle names which member it lands on.
 * O(nodes + edges), where one traversal per member is O(members × nodes).
 */
export function reachDigests(g: ReachGraph): string[] {
  const n = g.material.length
  const idx = new Int32Array(n).fill(-1)
  const low = new Int32Array(n)
  const onStack = new Uint8Array(n)
  const stack: number[] = []
  const comp = new Int32Array(n).fill(-1)
  let comps = 0
  const nodeHash: string[] = Array.from({ length: n }, () => '')
  let counter = 0
  for (let root = 0; root < n; root++) {
    if (idx[root] !== -1) continue
    const frames: Array<[number, number]> = [[root, 0]]
    idx[root] = low[root] = counter++
    stack.push(root)
    onStack[root] = 1
    while (frames.length > 0) {
      const frame = frames[frames.length - 1]!
      const v = frame[0]
      const out = g.edges[v]!
      if (frame[1] < out.length) {
        const w = out[frame[1]++]!
        if (idx[w] === -1) {
          idx[w] = low[w] = counter++
          stack.push(w)
          onStack[w] = 1
          frames.push([w, 0])
        } else if (onStack[w] === 1) {
          low[v] = Math.min(low[v]!, idx[w]!)
        }
        continue
      }
      frames.pop()
      if (frames.length > 0) {
        const u = frames[frames.length - 1]![0]
        low[u] = Math.min(low[u]!, low[v]!)
      }
      if (low[v] !== idx[v]) continue
      const members: number[] = []
      for (;;) {
        const w = stack.pop()!
        onStack[w] = 0
        comp[w] = comps
        members.push(w)
        if (w === v) break
      }
      const id = comps++
      // A child is the node an edge lands on, not its component: two copies
      // of one version in one child cycle that reach apart share the
      // cycle's digest, and an edge moved between them moved nothing.
      const children = new Set<string>()
      for (const m of members) {
        for (const w of g.edges[m]!) if (comp[w] !== id) children.add(nodeHash[w]!)
      }
      // A member is its material AND where its edges land: all members
      // share one digest, so retargeting an edge between two of them (a
      // dependent's `y@1.0.0` → `y@1.1.0` inside one cycle) would move
      // nothing and replay a stale output. A self-loop reaches
      // nothing new and is left out. A singleton's children already say
      // where its edges land, and its line stays as it was, so an acyclic
      // digest keeps its value.
      const lines =
        members.length === 1
          ? members.map((m) => {
              const targets = [
                ...new Set(g.edges[m]!.filter((w) => w !== m).map((w) => g.material[w]!)),
              ]
              return `${g.material[m]!}\0${targets.sort().join('\0')}`
            })
          : cycleLabels(g, members, (w) => (comp[w] === id ? undefined : nodeHash[w]!))
      let h = xxh3(`members:${members.length}`)
      for (const line of [...lines].sort()) h = xxh3(`${line}\n`, h)
      h = xxh3(`children:${children.size}`, h)
      for (const c of [...children].sort()) h = xxh3(`${c}\n`, h)
      const compHash = h.toString(16).padStart(16, '0')
      // A singleton keeps the component's digest, so an acyclic one keeps its value.
      if (members.length === 1) nodeHash[members[0]!] = compHash
      else members.forEach((m, i) => (nodeHash[m] = xxh3hex(`${compHash}\0${lines[i]!}`)))
    }
  }
  return nodeHash
}
