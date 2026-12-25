import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  readdirSync,
  rmdirSync,
  renameSync,
  unlinkSync,
} from 'node:fs'
import path from 'node:path'
import {
  Cache,
  hasIndex,
  historyRetentionMs,
  holdCacheDir,
  holdStore,
  keptOpen,
  vxCacheEntries,
} from '../cache/index.js'
import { flagHint, formatValue, refuse, refusedWord, seeHelp } from './help.js'
import {
  errorCode,
  formatBytes,
  storesHome,
  lstatOrAbsent,
  isUserError,
  UserError,
  nearest,
  parseDuration,
  parseSize,
  refuseForeignCacheDir,
  relPosix,
  treeBytes,
} from '../util/index.js'
import * as ui from '../ui/index.js'
import { acquireRunLock, refuseInsideRun, refuseStoreOfOuterRun } from '../orchestrator/index.js'
import { findWorkspaceRoot, repoIdsOf } from '../workspace/index.js'
import {
  loadCliWorkspace,
  namedCacheDir,
  parseCacheDirFlag,
  warnToStderr,
} from './workspace-config.js'

/** Taking turns is a status line, as a run says it, not a warning. */
const waiting = (line: string): void => ui.say('info', line)

/**
 * `vx cache stats` is a habit from the other runners, and vx's answer is a
 * different VERB rather than a missing one — saying so where the user typed it
 * beats sending them to a help screen that lists only `clean` (walked the
 * first-run path). A typo of `clean` itself gets the same nearest-neighbour
 * hint a task, flag or project name gets.
 */
const INFO_REPORTS = '`vx info` reports the cache directory, its entry count and its size'
const INFO_LISTS =
  '`vx info` reports the cache entry count and size, and `vx last --list` the recent runs'
const INFO_DIR = '`vx info` prints the cache directory this workspace uses'
const CLEAN_CLEARS =
  '`vx cache clean` with no bound clears the whole cache; `--older-than` / `--max-size` trim it'
const CLEAN_EVICTS = '`vx cache clean` is the eviction verb (`--older-than`, `--max-size`)'
const CACHE_ELSEWHERE: Record<string, string> = {
  stats: INFO_REPORTS,
  status: INFO_REPORTS,
  size: INFO_REPORTS,
  entries: INFO_REPORTS,
  list: INFO_LISTS,
  ls: INFO_LISTS,
  dir: INFO_DIR,
  path: INFO_DIR,
  clear: CLEAN_CLEARS,
  rm: CLEAN_CLEARS,
  delete: CLEAN_CLEARS,
  reset: CLEAN_CLEARS,
  wipe: CLEAN_CLEARS,
  purge: CLEAN_CLEARS,
  evict: CLEAN_EVICTS,
  gc: CLEAN_EVICTS,
}

function cacheSubHint(sub: string): string {
  // Own keys only: `vx cache constructor` printed `Object`'s source.
  if (Object.hasOwn(CACHE_ELSEWHERE, sub)) return ` — ${CACHE_ELSEWHERE[sub]}`
  const best = nearest(sub, ['clean'])
  // `clean` is the one subcommand: name it when nothing is near.
  return best === undefined ? '. Its one subcommand is `vx cache clean`' : `. Did you mean ${best}?`
}

export async function cacheCmd(args: readonly string[]): Promise<number> {
  const [sub, ...rest] = args
  switch (sub) {
    case 'clean':
      // What it throws is the clean's: bin.ts labels an unnamed refusal by
      // the first word typed, `vx cache`.
      return await cleanCmd(rest).catch((err: unknown) => {
        if (!isUserError(err) || err.message.startsWith('vx ')) throw err
        const named = new UserError(`vx cache clean: ${err.message}`, errorCode(err))
        if (err.parts !== undefined) named.parts = err.parts
        throw named
      })
    case undefined:
      // A bare `vx cache clean` refuses too: the hint names a whole command.
      return refuse(
        'cache',
        args,
        `missing subcommand. Try \`vx cache clean --older-than 30d\` to trim the cache, or \`vx cache clean\` to clear it${seeHelp('cache')}`,
        'VX_E_USAGE',
      )
    default:
      // `vx cache --older-than 30d` dropped the verb, not misspelled it:
      // name the clean command those flags make, when they parse as one.
      if (sub.startsWith('-') && parsePruneArgs(args).error === undefined) {
        return refuse(
          'cache',
          args,
          `missing subcommand before ${sub}. Did you mean \`vx cache clean ${args.join(' ')}\`?${seeHelp('cache')}`,
          'VX_E_USAGE',
        )
      }
      return refuse(
        'cache',
        args,
        `unknown subcommand: ${sub}${cacheSubHint(sub)}${seeHelp('cache')}`,
        'VX_E_USAGE',
      )
  }
}

interface PruneArgs {
  olderThanMs?: number
  maxBytes?: number
  dry?: boolean
  format?: 'pretty' | 'json'
  /** `--cache-dir`: prune the cache a run with the same flag uses. */
  cacheDir?: string
  /** `--global`: clear every workspace's store under `~/.cache/vx/stores`. */
  global?: boolean
  error?: string
}

export function parsePruneArgs(args: readonly string[]): PruneArgs {
  const out: PruneArgs = {}
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (a === '--older-than' || a.startsWith('--older-than=')) {
      const v = a === '--older-than' ? args[++i] : a.slice('--older-than='.length)
      if (v === undefined || v === '') {
        return {
          error: `--older-than requires a value: a duration like 30d, 24h or 60m${seeHelp('cache')}`,
        }
      }
      const ms = parseDuration(v)
      if (ms === null)
        return {
          error: `--older-than must be a duration like 30d, 24h or 60m (got ${v})${seeHelp('cache')}`,
        }
      // `0d` evicts everything ever cached. That is far more often a
      // computed-to-zero retention than an intent, and no other flag
      // combination expresses "wipe the cache" — so refuse it and name
      // the deliberate way to do it.
      if (ms === 0) {
        return {
          error: `--older-than 0 would evict every entry — \`vx cache clean\` with no bound clears the whole cache`,
        }
      }
      out.olderThanMs = Date.now() - ms
    } else if (a === '--max-size' || a.startsWith('--max-size=')) {
      const v = a === '--max-size' ? args[++i] : a.slice('--max-size='.length)
      if (v === undefined || v === '') {
        return { error: `--max-size requires a value: a size like 500M or 1G${seeHelp('cache')}` }
      }
      const bytes = parseSize(v)
      if (bytes === null)
        return { error: `--max-size must be a size like 500M or 1G (got ${v})${seeHelp('cache')}` }
      if (bytes === 0) {
        return {
          error: `--max-size 0 would evict every entry — \`vx cache clean\` with no bound clears the whole cache`,
        }
      }
      // A bare number is bytes to `parseSize` (a computed size needs that),
      // but nobody caps a cache at 10 bytes: `--max-size 10`
      // meant 10G or 10M and would evict everything, the same class of
      // destructive typo the zero bound above refuses. An explicit `10B`
      // still passes.
      if (/^\d+$/.test(v)) {
        return {
          error: `--max-size ${v} would read as ${v} bytes and evict nearly everything — give a unit (e.g. ${v}M, ${v}G)`,
        }
      }
      out.maxBytes = bytes
    } else if (a === '--dry') {
      out.dry = true
    } else if (a === '--global') {
      out.global = true
    } else if (a === '--format' || a.startsWith('--format=')) {
      const v = formatValue(a === '--format' ? args[++i] : a.slice('--format='.length), 'cache')
      if (typeof v === 'object') return v
      out.format = v
    } else {
      const cd = parseCacheDirFlag(args, i)
      if (cd === null)
        return {
          error: `${refusedWord(a)}: ${a}${flagHint('cache clean', a)}${seeHelp('cache')}`,
        }
      if ('error' in cd) return { error: `${cd.error}${seeHelp('cache')}` }
      out.cacheDir = cd.cacheDir
      i = cd.next
    }
  }
  if (out.global === true && (out.olderThanMs !== undefined || out.maxBytes !== undefined)) {
    return {
      error: `--global clears every workspace's store and takes no --older-than or --max-size${seeHelp('cache')}`,
    }
  }
  if (out.global === true && out.cacheDir !== undefined) {
    return {
      error: `--global clears the stores under ~/.cache/vx/stores and takes no --cache-dir${seeHelp('cache')}`,
    }
  }
  return out
}

async function cleanCmd(args: readonly string[]): Promise<number> {
  const parsed = parsePruneArgs(args)
  if (parsed.error) return refuse('cache clean', args, parsed.error, 'VX_E_USAGE')
  const cwd = process.cwd()
  let root: string
  try {
    root = await findWorkspaceRoot(cwd)
  } catch (err) {
    // `--global` frees what every workspace left in the stores: run from
    // outside one, it was refused with `vx init` as the fix.
    if (
      isUserError(err) &&
      errorCode(err) === 'VX_E_NO_WORKSPACE' &&
      parsed.global === true &&
      parsed.olderThanMs === undefined &&
      parsed.maxBytes === undefined
    )
      return clearHeld(args, cwd, null, null, parsed)
    return refuse(
      'cache clean',
      args,
      (err as Error).message,
      errorCode(err),
      isUserError(err) ? err.parts : undefined,
    )
  }
  // Honor `--cache-dir`, `defineWorkspace({ cacheDir: '...' })` and a `config`
  // plugin's edit of it — `vx run` and `vx cache clean` must operate on the
  // same directory or prune silently no-ops against the wrong path. A dry run
  // only reads: it never resets the index. The store `vx run` keeps entries in
  // (`~/.cache/vx/stores/<id>`): with the index deleted, a prune followed nothing and
  // said 0 while every entry stayed restorable.
  let dir: string
  let storeRoot: string | null = null
  if (parsed.cacheDir !== undefined) dir = namedCacheDir(parsed.cacheDir)
  else {
    const ws = await loadCliWorkspace(root)
    dir = ws.cacheDir
    storeRoot = await ws.storeRoot()
  }
  if (parsed.olderThanMs === undefined && parsed.maxBytes === undefined) {
    return clear(args, root, dir, storeRoot, parsed)
  }
  // A workspace that never ran has nothing to prune, and opening the cache to
  // find that out made it: `.vx/cache` with a database and a `.gitignore`
  // (and a read-only checkout was refused as unwritable). So has a directory holding
  // nothing vx wrote (`--cache-dir build`): opened, it got an index and a
  // `*`.gitignore that hid the user's files from git.
  const dry = parsed.dry === true
  const json = parsed.format === 'json'
  // An old `vx lock`'s config stamps alone are no cache to prune.
  const prunable = vxCacheEntries(dir).filter((name) => !name.startsWith('config-stamps.json'))
  if (prunable.length === 0 && (storeRoot === null || !existsSync(storeRoot))) {
    printPruned({ evicted: 0, bytesFreed: 0, orphans: 0, orphanBytes: 0 }, dry, json)
    return 0
  }
  // A prune beside a run on this workspace evicts what the run has just
  // probed as hits, whose `accessed_at` bumps it has not flushed yet; the
  // run then re-runs those tasks (upstream survey, nx#36688). So a prune
  // takes the run's lock and waits its turn. A dry run deletes nothing.
  const releaseRunLock = parsed.dry
    ? async (): Promise<void> => {}
    : await lockForClean(root, storeRoot)
  try {
    // A run in another checkout of the repository holds no lock of this
    // one's, and shares the store: the prune waits for every process that
    // has the store open, then opens its own handle on it. A cache
    // directory with no store may be another workspace's: the prune holds
    // it until done, as its runs do.
    if (!parsed.dry && storeRoot !== null) (await holdStore(storeRoot, waiting))()
    const releaseDir =
      !parsed.dry && storeRoot === null ? await holdCacheDir(dir, 'exclusive', waiting) : () => {}
    const cache =
      parsed.dry === true
        ? new Cache(dir, undefined, undefined, undefined, 'preview', storeRoot)
        : new Cache(dir, undefined, root, undefined, 'open', storeRoot)
    try {
      // A prune deletes rows and artifacts; a cache this user cannot write is
      // refused up front with the directory named, as a run refuses it, rather
      // than dying in the first DELETE with SQLite's "readonly database" and a
      // stack (an unprivileged user on a root-owned `.vx`). A dry run only
      // reads, and reads a read-only cache fine.
      if (!parsed.dry) cache.assertWritable()
      const opts: { olderThanMs?: number; maxBytes?: number; dry?: boolean } = {}
      if (parsed.olderThanMs !== undefined) opts.olderThanMs = parsed.olderThanMs
      if (parsed.maxBytes !== undefined) opts.maxBytes = parsed.maxBytes
      if (parsed.dry) opts.dry = true
      printPruned(await cache.prune(opts), dry, json)
    } finally {
      cache.close()
      releaseDir()
    }
  } finally {
    await releaseRunLock()
  }
  return 0
}

/**
 * This workspace's run lock, taken once no other checkout's run has the store
 * open: held while it waited for them, a clean stopped every run here too.
 * Runs that follow each other both here and there never leave the store free,
 * so it holds the lock for as long as it waited without, longer each turn.
 */
async function lockForClean(root: string, storeRoot: string | null): Promise<() => Promise<void>> {
  // Before the store: that run holds it too.
  refuseInsideRun(root)
  if (storeRoot !== null) await refuseStoreOfOuterRun([storeRoot])
  let said = false
  const once = (line: string): void => {
    if (!said) waiting(line)
    said = true
  }
  // The longest a run here waits behind a clean that waits for a long run there.
  const longest = 15_000
  for (let turn = 1_200; ; turn = Math.min(turn * 2, longest)) {
    if (storeRoot !== null) (await holdStore(storeRoot, once, turn))?.()
    const release = await acquireRunLock(root, {
      log: warnToStderr,
      wait: waiting,
      holder: 'cache clean',
    })
    const held = storeRoot === null ? () => {} : await holdStore(storeRoot, once, turn)
    if (held !== undefined) {
      held()
      return release
    }
    await release()
  }
}

function printPruned(
  result: Awaited<ReturnType<Cache['prune']>>,
  dry: boolean,
  json: boolean,
): void {
  const { historyRows = 0, historyBytes = 0, unremovable = [] } = result
  if (unremovable.length > 0) {
    const n = unremovable.length
    warnToStderr(
      `kept ${n} ${n === 1 ? 'entry' : 'entries'} this user cannot remove (another user's files): ${unremovable.join(', ')} — remove ${n === 1 ? 'it' : 'them'} as ${n === 1 ? 'its' : 'their'} owner`,
    )
  }
  if (json) {
    const { evicted, bytesFreed, orphans, orphanBytes } = result
    const history = dry || historyRows === 0 ? {} : { historyRows, historyBytes }
    ui.data(
      'out',
      `${JSON.stringify({ dry: dry, evicted, bytesFreed, orphans, orphanBytes, ...history })}\n`,
    )
    return
  }
  const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`
  const facts = [
    ...(result.evicted > 0 ? [plural(result.evicted, 'entry', 'entries')] : []),
    ...(result.orphans > 0
      ? [plural(result.orphans, 'orphaned artifact', 'orphaned artifacts')]
      : []),
    ...(historyRows > 0
      ? [
          `${plural(historyRows, 'history row', 'history rows')} past ${retention(historyRetentionMs())}`,
        ]
      : []),
  ]
  ui.print(
    'out',
    freedStatus(dry, result.bytesFreed + result.orphanBytes + historyBytes, facts.length > 0),
    ...(facts.length > 0 ? [ui.text(facts.join(' · '))] : []),
  )
}

/** `history.retention` as its setting reads: `30 days`, `12 hours`, `45 seconds`. */
function retention(ms: number): string {
  for (const [unit, size] of [
    ['day', 86_400_000],
    ['hour', 3_600_000],
    ['minute', 60_000],
    ['second', 1000],
  ] as const) {
    if (ms >= size && ms % size === 0) return `${ms / size} ${unit}${ms === size ? '' : 's'}`
  }
  return `${ms} ms`
}

/** `✓ vx cache clean freed 1.3 GB`, `› … would free 1.3 GB (dry run)`, or nothing to free. */
function freedStatus(dry: boolean, bytes: number, any: boolean): ui.Block {
  if (!any) return ui.status('info', 'vx cache clean', `nothing to free${dry ? ' (dry run)' : ''}`)
  return dry
    ? ui.status('info', 'vx cache clean', `would free ${formatBytes(bytes)} (dry run)`)
    : ui.status('ok', 'vx cache clean', `freed ${formatBytes(bytes)}`)
}

/** `vx cache clean --format json` with no bound (schemas/cache.json `clear`). */
export interface ClearResult {
  dry: boolean
  /** Workspace-relative inside the workspace, else absolute. */
  cleared: string[]
  bytesFreed: number
}

/**
 * `vx cache clean` with no bound: delete the cache directory (its index, run
 * history and any artifacts kept beside it) and the store its index names
 * (`~/.cache/vx/stores/<id>`, shared by the repository's checkouts), as `nx
 * reset` does. `--global` takes every store there too. The workspace config,
 * the lock and `.vx/.gitignore` sit outside them all. A directory the user
 * named (`cache.dir`) may be shared (`build/`, `~/.cache`): there only what vx
 * wrote goes.
 */
async function clear(
  args: readonly string[],
  root: string,
  dir: string,
  storeRoot: string | null,
  parsed: PruneArgs,
): Promise<number> {
  // A clear beside a run deletes what the run is restoring or saving; it
  // waits for the run's lock, as a trim does, and only then reads what to
  // delete: read first, what the run saved meanwhile went uncounted.
  const release = parsed.dry === true ? async () => {} : await lockForClean(root, storeRoot)
  try {
    return await clearHeld(args, root, dir, storeRoot, parsed)
  } finally {
    await release()
  }
}

async function clearHeld(
  args: readonly string[],
  root: string,
  /** Null outside a workspace: `--global`'s stores alone. */
  dir: string | null,
  storeRoot: string | null,
  parsed: PruneArgs,
): Promise<number> {
  // The store the index recorded and today's (a changed HOME, an origin
  // added) both go; a directory with no index is not a vx cache to delete.
  const targets: string[] = []
  try {
    if (dir !== null) refuseForeignCacheDir(dir, root)
  } catch (err) {
    if (!isUserError(err)) throw err
    return refuse('cache clean', args, err.message, errorCode(err))
  }
  const self = dir === null ? undefined : path.resolve(dir)
  if (dir !== null && hasIndex(dir, 'cache')) {
    // An index that does not open (damaged, or the disk is full, which this
    // frees) names no store: today's stands in for the one it recorded.
    let store: string | undefined = storeRoot ?? undefined
    try {
      // No store root: given today's, the index answers with it, never
      // the store it recorded.
      const cache = new Cache(dir, undefined, undefined, undefined, 'preview')
      store = cache.storeDir
      cache.close()
    } catch {
      // quiet: whatever is wrong with it goes with the clear
    }
    targets.push(dir)
    // The index is a file in the checkout (committed, or restored from a CI
    // cache): the store it names is deleted only when it is one, and this
    // workspace's: an index copied from another named that one's store.
    if (store !== undefined && store !== storeRoot && isStore(store)) {
      const id = path.basename(path.resolve(store))
      if ((await repoIdsOf(root)).includes(id)) targets.push(store)
    }
    // Today's store too: the next run reads it, whichever store the index
    // last recorded (a moved HOME, an origin added).
    if (storeRoot !== null) targets.push(storeRoot)
  } else if (storeRoot !== null) targets.push(storeRoot)
  if (parsed.global === true) {
    const stores = storesHome()
    const ids = stores !== undefined && existsSync(stores) ? readdirSync(stores) : []
    // A folder there with no store.db is not a store and stays.
    for (const id of ids) {
      const store = path.join(stores!, id)
      if (isStore(store) || LEFTOVER.test(id)) targets.push(store)
    }
  }
  // What a clean killed while it deleted left of these stores.
  targets.push(...targets.filter((t) => t !== dir).map((t) => t + REMOVING))
  // `cache.dir: '.vx'` (or the root) would take the workspace config and
  // the lock with it.
  const dotVx = path.join(root, '.vx')
  const found = [...new Set(targets.map((t) => path.resolve(t)))].filter((t) => existsSync(t))
  const unsafe = found.find((t) => t === dotVx || !path.relative(t, dotVx).startsWith('..'))
  if (unsafe !== undefined) {
    return refuse(
      'cache clean',
      args,
      `cache directory ${unsafe} holds the workspace config and lock; set cache.dir to a directory of its own`,
      'VX_E_CONFIG',
    )
  }
  const dry = parsed.dry === true
  // `.vx/cache` and the stores are vx's own; any other directory is the
  // user's, cleared entry by entry and removed only if that empties it.
  // A `.vx/cache` linked to a volume (a CI cache mount) is cleared through
  // the link: removing the link alone left the cache where it points. Only
  // vx's entries there: emptying it took whatever else the target held.
  const own = path.join(dotVx, 'cache')
  const named = self === own ? undefined : self
  const linked =
    self !== undefined && named === undefined && existsSync(own) && lstatSync(own).isSymbolicLink()
  // Every target is asked before the first delete: a store another user
  // owns (one `sudo vx run`) failed the clear after `.vx/cache` was gone.
  // Such a store is left, as runs leave it for `.vx/cache`; a cache
  // directory this user cannot remove refuses the clear whole.
  const doomed: string[] = []
  for (const t of found) {
    const why = removeBlocked(t, t !== named && !(linked && t === own))
    if (why === null) doomed.push(t)
    else if (t !== self)
      warnToStderr(`cache store ${t} left as is: this user cannot remove it (${why})`)
    else
      return refuse(
        'cache clean',
        args,
        `cache directory ${t} cannot be removed by this user (${why}); nothing was deleted`,
        'VX_E_FS',
      )
  }
  const entries = (t: string): string[] =>
    t === named
      ? vxCacheEntries(t).map((e) => path.join(t, e))
      : linked && t === own
        ? [...vxCacheEntries(t), 'compiled', 'first-commit', 'kept']
            .map((e) => path.join(t, e))
            .filter((e) => existsSync(e))
        : t === own && existsSync(path.join(t, 'committed'))
          ? // Whose bytes the checkout's committed outputs hold, and copies of
            // edits: facts of the working tree, no cache of it.
            readdirSync(t)
              .filter((e) => e !== 'committed')
              .map((e) => path.join(t, e))
          : [t]
  const measure = (): number =>
    doomed.reduce((n, t) => n + entries(t).reduce((m, e) => m + treeBytes(e), 0), 0)
  // A clear measures once it holds every target: what a run in another
  // checkout saved while it waited goes too, and is counted.
  let bytes = dry ? measure() : 0
  const kept: string[] = []
  if (!dry) {
    await refuseStoreOfOuterRun(doomed.filter((t) => t !== self))
    // A run in another checkout of the repository holds no lock of this
    // one's: each store is deleted once no process has it open, and held
    // until then; so is a cache directory with no store, which another
    // workspace's runs may share. One at a time: held together, a clear that
    // waited on one busy repository stopped every other one's runs.
    const shared = storeRoot === null ? self : undefined
    let holds: (() => void)[] = []
    const letGo = (): void => {
      for (const release of holds) release()
      holds = []
    }
    const asides: string[] = []
    try {
      // A leftover is nobody's: no run opens it, so nothing is held or renamed.
      const leftover = (t: string): boolean => LEFTOVER.test(path.basename(t))
      for (const t of doomed) {
        if (!leftover(t)) {
          holds.push(await holdStore(t, waiting))
          if (t === shared) holds.push(await holdCacheDir(t, 'exclusive', waiting))
        }
        for (const e of entries(t)) {
          bytes += treeBytes(e)
          // A store leaves its name at once, under the hold, and is deleted
          // after it. Deleted where it stood, a run in another checkout
          // opening it mid-delete made a store.db there that the delete then
          // took, with the entry the run saved.
          const aside = e === t && t !== self && !leftover(t) ? moveAside(t) : undefined
          if (aside !== undefined) asides.push(aside)
          else kept.push(...removeWhatCan(e))
        }
        // Never recursive: a run that waited on this clear makes its lock
        // here the moment the old one is gone, and holds it.
        if (t === named) {
          try {
            rmdirSync(t)
          } catch {
            // Not empty: the user's files, or that run's.
          }
        }
        letGo()
      }
    } finally {
      letGo()
    }
    for (const aside of asides) kept.push(...removeWhatCan(aside))
    if (kept.length > 0)
      warnToStderr(
        `left ${kept.length === 1 ? 'a path' : `${kept.length} paths`} this user cannot remove (another user's files, as a \`sudo vx run\` leaves): ${kept.join(', ')} — remove ${kept.length === 1 ? 'it' : 'them'} as ${kept.length === 1 ? 'its' : 'their'} owner`,
      )
  }
  const shown = doomed.map((t) => (path.relative(root, t).startsWith('..') ? t : relPosix(root, t)))
  if (parsed.format === 'json') {
    const result: ClearResult = { dry: dry, cleared: shown, bytesFreed: bytes }
    ui.data('out', `${JSON.stringify(result)}\n`)
  } else
    ui.print(
      'out',
      freedStatus(dry, bytes, shown.length > 0),
      ...(shown.length > 0 ? [ui.text(...shown)] : []),
      // The index holds the run history: said where the user decides.
      ...(self !== undefined && doomed.includes(self)
        ? [ui.text(`run history ${dry ? 'goes' : 'cleared'} too: vx last and vx why start over`)]
        : []),
    )
  return 0
}

/** What `moveAside` names a store it is deleting: the store's id, then this. */
const REMOVING = '.removing'
const LEFTOVER = /^[0-9a-f]{16}\.removing$/

/** `dir` renamed beside itself, over a crashed clean's leftover, or undefined where it cannot be. */
function moveAside(dir: string): string | undefined {
  const aside = dir + REMOVING
  try {
    removeWhatCan(aside)
    renameSync(dir, aside)
    return aside
  } catch {
    return undefined
  }
}

/**
 * Removes `p` and what is under it, leaving only what this user may not
 * remove: another user's tree inside (a root run's `trash/`) failed the whole
 * delete midway, the rest of the clean untouched. Returns the paths left.
 *
 * Each name once, not a recursive `rmSync`: that never ends on a disk that
 * keeps an open file under a new name (`keptOpen`). The disk drops such a one
 * itself, so it is not among the paths left.
 */
function removeWhatCan(p: string): string[] {
  if (lstatOrAbsent(p)?.isDirectory() !== true)
    return refusal(() => unlinkSync(p)) === undefined || keptOpen(p) ? [] : [p]
  let left: string[] = []
  try {
    // Not this user's to empty: named whole, not file by file.
    accessSync(p, constants.W_OK | constants.X_OK)
    for (const n of readdirSync(p)) left = left.concat(removeWhatCan(path.join(p, n)))
  } catch (err) {
    if (!/^(?:EACCES|EPERM|ENOENT)$/.test((err as NodeJS.ErrnoException).code ?? '')) throw err
    return refusal(() => rmdirSync(p)) === undefined ? [] : [p]
  }
  if (left.length > 0) return left
  const code = refusal(() => rmdirSync(p))
  // A mount point (a container's cache volume) stays, and is empty: clean. So
  // is one that holds only what the disk keeps, or what a run made since.
  return code === 'EACCES' || code === 'EPERM' ? [p] : []
}

/** Why `remove` was refused, undefined where the path is gone. */
function refusal(remove: () => void): string | undefined {
  try {
    remove()
    return undefined
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return undefined
    if (code !== 'EACCES' && code !== 'EPERM' && code !== 'ENOTEMPTY' && code !== 'EBUSY') throw err
    return code
  }
}

/** Why this user cannot remove `t` (`whole`) or empty it, or null. */
function removeBlocked(t: string, whole: boolean): string | null {
  try {
    accessSync(t, constants.R_OK | constants.W_OK | constants.X_OK)
    if (whole) accessSync(path.dirname(t), constants.W_OK | constants.X_OK)
    return null
  } catch (err) {
    return (err as NodeJS.ErrnoException).code ?? String(err)
  }
}

/** A store's shape: `<cache home>/vx/stores/<id>` holding its `store.db`. */
function isStore(stored: string): boolean {
  const dir = path.resolve(stored)
  return (
    path.basename(path.dirname(dir)) === 'stores' &&
    path.basename(path.dirname(path.dirname(dir))) === 'vx' &&
    hasIndex(dir, 'store')
  )
}
