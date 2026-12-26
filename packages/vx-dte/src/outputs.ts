// The files a task's declared outputs match in a checkout: what a worker
// clears before it runs the task, so an earlier task's files under them
// are not saved as this one's.

import { realpathSync } from 'node:fs'
import { chmod, lstat, mkdir, readdir, realpath, rm, rmdir, stat } from 'node:fs/promises'
import path from 'node:path'
import { clearsDir, outputDirPrefixes, restorableOutput } from '@vzn/vx'
import { fixedHead } from './declared.js'
import type { FolderChange } from './messages.js'

/**
 * Undefined for a path that is not there; any other error is thrown. Read as
 * nothing there, a folder a disk failed to list once kept an earlier build's
 * files, which were saved as this one's.
 */
function absent(err: NodeJS.ErrnoException): undefined {
  // ELOOP: a link to itself leads nowhere.
  if (err.code === 'ENOENT' || err.code === 'ENOTDIR' || err.code === 'ELOOP') return undefined
  throw err
}

/**
 * The files declared outputs name, workspace-relative: `files` under the
 * project, `workspaceFiles` under the root. A `!` glob drops what it matches.
 * `emptyDirs` gets the empty directories the walk met.
 */
export async function outputFiles(
  root: string,
  project: string,
  outputs: { readonly files: readonly string[]; readonly workspaceFiles: readonly string[] },
  emptyDirs?: string[],
): Promise<string[]> {
  const found = new Set<string>()
  // Core's own matcher, so a glob means here what it means to a restore.
  const scan = async (base: string, globs: readonly string[], scope: 'project' | 'workspace') => {
    if (globs.length === 0) return
    const wanted = restorableOutput(globs, scope)
    const intoModules = globs.some((g) => g.includes('node_modules'))
    const add = (rel: string) => found.add(base === '' ? rel : `${base}/${rel}`)
    /** `below`: under a glob's literal folder, whose own `node_modules` is the build's (`.output/**`). */
    const walk = async (rel: string, below: boolean): Promise<void> => {
      const at = path.join(root, base, rel)
      const entries = await readdir(at, { withFileTypes: true }).catch(
        async (err: NodeJS.ErrnoException) => {
          // A literal output names a file: its prefix is that file. ENOTDIR
          // also means a FILE above it (`dist/x.js` with `dist` a file): no
          // path there, and clearing one threw. quiet: a path that is not there
          // is no output
          if (err.code === 'ENOTDIR' && wanted(rel) && (await lstat(at).catch(() => null))) add(rel)
          return absent(err)
        },
      )
      if (entries === undefined) return
      // Only one the globs could fill: a `!` subtree's or a `*.js` glob's stays.
      if (entries.length === 0 && rel !== '' && wanted(`${rel}/x`))
        emptyDirs?.push(base === '' ? rel : `${base}/${rel}`)
      for (const e of entries) {
        const child = rel === '' ? e.name : `${rel}/${e.name}`
        if (e.isDirectory()) {
          if (e.name === '.git' || (e.name === 'node_modules' && !intoModules && !below)) continue
          await walk(child, below)
        } else if ((e.isFile() || e.isSymbolicLink()) && wanted(child)) {
          add(child)
        }
      }
    }
    /**
     * Whether the tree at `rel` is where it says, under `base`: the walk
     * follows a link only at its start (a nested one is an entry), and a worker
     * deletes what it names. `dist ->../victim` for `dist/**` deleted a file
     * out of the project, and `dist ->.git` the repository, as core measured
     * (`containedIn`, `refuseDirLinkedOut`), which refuses the task's save
     * there too.
     */
    const lies = async (realBase: string | undefined, rel: string): Promise<boolean> => {
      const at = path.join(root, base, rel)
      const st = await stat(at).catch(absent)
      if (st === undefined) return true
      const dir = st.isDirectory() ? rel : path.dirname(rel)
      const real = await realpath(path.join(root, base, dir)).catch(absent)
      if (real === undefined || realBase === undefined) return false
      if (real === path.join(realBase, dir)) return true
      if (real !== realBase && !real.startsWith(realBase + path.sep)) return false
      const parts = real.slice(realBase.length + 1).split(path.sep)
      return !parts.some((p) => p.toLowerCase() === '.git') && parts[0]?.toLowerCase() !== '.vx'
    }
    // Only the trees the globs can reach: walking the whole project for each
    // task cost a worker 450 ms a task in a project of 9000 output dirs.
    // Root-anchored or escaping globs keep the walk.
    const dirs = outputDirPrefixes(globs.filter((g) => !g.startsWith('!'))) ?? ['']
    const realBase = await realpath(path.join(root, base)).catch(absent)
    await Promise.all(dirs.map(async (d) => (await lies(realBase, d)) && walk(d, d !== '')))
  }
  await scan(project, outputs.files, 'project')
  await scan('', outputs.workspaceFiles, 'workspace')
  return [...found].sort()
}

/**
 * Remove a file an earlier run left, as core's clean does: in a folder of
 * this user's made read-only (`chmod -R a-w dist`), the folder is opened for
 * the remove and given its mode back. A non-root worker failed the task there,
 * and the run waited for another worker.
 */
export async function removeLeft(abs: string, keepOpen = false): Promise<void> {
  await opened(abs, () => rm(abs, { force: true }), keepOpen)
}

/**
 * `act` on `abs`, once more with its folder opened on EACCES, its mode given
 * back unless `keepOpen`: the task's command runs next, and a `dist` given
 * back read-only refused its own write, as core's clean before a run keeps it.
 */
async function opened(abs: string, act: () => Promise<void>, keepOpen = false): Promise<void> {
  try {
    await act()
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EACCES') throw err
    const dir = path.dirname(abs)
    const { mode } = await stat(dir)
    await chmod(dir, mode | 0o700)
    try {
      await act()
    } finally {
      // quiet: the act's own error is the one worth reporting
      if (!keepOpen) await chmod(dir, mode & 0o7777).catch(() => {})
    }
  }
}

/**
 * Remove the directories a clear emptied (`left`: the files it removed) and
 * the empty ones it met, bottom-up, as core's clean does: an entry keeps an
 * empty directory, so one an earlier run left was saved and replayed by every
 * hit. Only where core's clean takes one (`clearsDir`): `dist` for `dist`, only
 * below it for `dist/**`. `cp -r src dist` into a `dist` left empty wrote
 * `dist/src`, and it was saved. Where the globs could fill it (not a `!`
 * subtree), never in a nested project, never one `keep` names (another entry's).
 */
export async function pruneDirs(
  root: string,
  project: string,
  outputs: { readonly files: readonly string[]; readonly workspaceFiles: readonly string[] },
  nested: readonly string[],
  left: readonly string[],
  emptyDirs: readonly string[],
  keep: (dir: string) => boolean,
  keepOpen = false,
): Promise<void> {
  if (outputs.files.length + outputs.workspaceFiles.length === 0) return
  const takesOwn = clearsDir(path.join(root, project), outputs.files)
  const takesWs = clearsDir(root, outputs.workspaceFiles)
  const takes = (dir: string): boolean => {
    const at = path.join(root, dir)
    return (at.startsWith(path.join(root, project) + path.sep) && takesOwn(at)) || takesWs(at)
  }
  const fills = names(project, outputs)
  const inRoot = names('', { files: [], workspaceFiles: outputs.workspaceFiles })
  const prunable = (dir: string): boolean =>
    dir !== '.' &&
    takes(dir) &&
    fills(`${dir}/x`) &&
    (inRoot(`${dir}/x`) || !nested.some((n) => dir === n || dir.startsWith(`${n}/`))) &&
    !keep(dir)
  let level = new Set([...left.map((f) => path.posix.dirname(f)), ...emptyDirs])
  while (level.size > 0) {
    const parents = new Set<string>()
    await Promise.all(
      [...level].filter(prunable).map(async (dir) => {
        // quiet: a directory still holding something stays
        const at = path.join(root, dir)
        const gone = await opened(at, () => rmdir(at), keepOpen).then(
          () => true,
          (err: NodeJS.ErrnoException) => err.code === 'ENOENT',
        )
        if (gone) parents.add(path.posix.dirname(dir))
      }),
    )
    level = parents
  }
}

/**
 * Removes under `root` the files a task removed where it ran (`removed`, as
 * its worker named them) that its outputs, `ours`, name: a restore lays files
 * and removes none. A folder of its outputs that empties goes too: a file may
 * come where it stood. `kept` gets one a link on its path leads elsewhere: the
 * remove would reach into another project or off the workspace.
 */
export async function removeGone(
  root: string,
  removed: readonly unknown[],
  ours: (file: string) => boolean,
  kept: (file: string) => void = () => {},
): Promise<void> {
  const base = await realpath(root)
  const real = new Map<string, string | undefined>()
  for (const f of removed) {
    if (typeof f !== 'string' || f.split('/').includes('..') || !ours(f)) continue
    const dir = path.dirname(f)
    if (!real.has(dir)) real.set(dir, await realpath(path.join(root, dir)).catch(absent))
    const where = real.get(dir)
    if (where === undefined) continue
    if (where !== path.join(base, dir)) {
      kept(f)
      continue
    }
    await removeLeft(path.join(root, f))
    for (let d = dir; ours(d); d = path.dirname(d))
      if (
        !(await rmdir(path.join(root, d)).then(
          () => true,
          // quiet: one still holding something stays
          () => false,
        ))
      )
        break
  }
}

/**
 * The rights an entry can say of a folder: wider ones are each machine's umask's.
 */
const RIGHTS = 0o755

/** The folders on the way to `files`, and `empty` ones, that `ours` names, each with its rights. */
export async function foldersOf(
  root: string,
  files: Iterable<string>,
  empty: Iterable<string>,
  ours: (file: string) => boolean,
): Promise<Map<string, number>> {
  const seen = new Set<string>()
  const note = (dir: string): void => {
    for (let d = dir; d !== '.' && !seen.has(d); d = path.posix.dirname(d)) seen.add(d)
  }
  for (const f of files) note(path.posix.dirname(f))
  for (const d of empty) note(d)
  const out = new Map<string, number>()
  for (const d of seen) {
    if (!ours(`${d}/x`)) continue
    const st = await lstat(path.join(root, d)).catch(absent)
    if (st?.isDirectory() === true) out.set(d, st.mode & RIGHTS)
  }
  return out
}

/** How folder `d`, whose rights were `mode`, changed: undefined for none, or one below a folder closed to this user. */
async function folderChange(
  root: string,
  d: string,
  mode: number,
): Promise<FolderChange | undefined> {
  const st = await lstat(path.join(root, d)).catch((err: NodeJS.ErrnoException) =>
    err.code === 'EACCES' ? null : absent(err),
  )
  if (st === null) return undefined
  if (st === undefined) return [d, 'gone']
  return st.isDirectory() && (st.mode & RIGHTS) !== mode ? [d, st.mode & RIGHTS] : undefined
}

/** Of the folders in `was`, those now gone or with other rights. */
export async function foldersChanged(
  root: string,
  was: ReadonlyMap<string, number>,
): Promise<FolderChange[]> {
  const out: FolderChange[] = []
  for (const [d, mode] of was) {
    const change = await folderChange(root, d, mode)
    if (change !== undefined) out.push(change)
  }
  return out
}

/**
 * Gives the folders in `was` back as they were: a failed run's work, which its
 * next try is not to find. `open`: only what lets their files be put back
 * first, for a closed folder takes none.
 */
export async function putFoldersBack(
  root: string,
  was: ReadonlyMap<string, number>,
  open = false,
): Promise<void> {
  if (was.size === 0) return
  const base = await realpath(root)
  const depth = (d: string): number => d.split('/').length
  const moved: string[] = []
  // The outermost first: one below is reached only through it.
  for (const [d, mode] of [...was].toSorted(([a], [b]) => depth(a) - depth(b))) {
    if ((await folderChange(root, d, mode)) === undefined) continue
    const up = path.dirname(d)
    // Never past a link the run made there: it leads to other folders.
    if ((await realpath(path.join(root, up)).catch(absent)) !== path.join(base, up)) continue
    const at = path.join(root, d)
    await opened(at, async () => {
      await mkdir(at).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== 'EEXIST') throw err
      })
    })
    const st = await lstat(at)
    if (!st.isDirectory()) continue
    await chmod(at, (st.mode & 0o7777) | 0o700)
    moved.push(d)
  }
  if (open) return
  for (const d of moved.toReversed()) {
    const at = path.join(root, d)
    await chmod(at, ((await lstat(at)).mode & 0o7777 & ~RIGHTS) | was.get(d)!)
  }
}

/**
 * Does to the folders under `root` what a task did where it ran (`folders`, as
 * its worker named them). Those `gone` go before its files are laid, one of
 * which may stand there; the rights come after, for a closed folder takes no
 * file. Never past a link, nor one its outputs, `ours`, don't name.
 */
export async function layFolders(
  root: string,
  folders: readonly unknown[],
  ours: (file: string) => boolean,
  when: 'before' | 'after',
): Promise<void> {
  const mine = folders.filter(
    (f): f is FolderChange =>
      Array.isArray(f) &&
      typeof f[0] === 'string' &&
      !f[0].split('/').includes('..') &&
      ours(`${f[0]}/x`) &&
      (when === 'before' ? f[1] === 'gone' : Number.isInteger(f[1])),
  )
  if (mine.length === 0) return
  const base = await realpath(root)
  // The deepest first: one holding another goes once it is empty, and closes last.
  for (const [d, mode] of mine.toSorted(([a], [b]) => b.split('/').length - a.split('/').length)) {
    const at = path.join(root, d)
    if ((await realpath(at).catch(absent)) !== path.join(base, d)) continue
    const st = await lstat(at)
    if (!st.isDirectory()) continue
    if (mode === 'gone')
      // quiet: one still holding something stays
      await opened(at, () => rmdir(at)).catch(() => {})
    else await chmod(at, (st.mode & 0o7777 & ~RIGHTS) | (mode & RIGHTS))
  }
}

/**
 * Of the files under a task's outputs, those an earlier task left (`cleared`:
 * neither tracked, a nested project's, nor an upstream's), those an upstream's
 * outputs name (`held`) and the task's own tracked ones (`committed`). The held
 * ones were read against every cleared one: 20,000 stale files cost a worker a
 * second a task.
 */
export function leftUnder(
  under: readonly string[],
  tracked: { has(file: string): boolean },
  nested: readonly string[],
  upstream: readonly ((file: string) => boolean)[],
  /** The task's `outputs.workspaceFiles`: they cross projects, as core's clean does. */
  workspaceFiles: readonly string[],
): { cleared: string[]; held: string[]; committed: string[] } {
  const inRoot = names('', { files: [], workspaceFiles })
  const cleared: string[] = []
  const held: string[] = []
  const committed: string[] = []
  for (const f of under) {
    if (upstream.some((up) => up(f))) held.push(f)
    else if (nested.some((n) => f.startsWith(`${n}/`)) && !inRoot(f)) continue
    else if (tracked.has(f)) committed.push(f)
    else cleared.push(f)
  }
  return { cleared, held, committed }
}

/**
 * `tracked`, asked past links too: through `dist -> build`, the walk names
 * `dist/logo.txt` and git lists `build/logo.txt`, so a committed file was
 * cleared as an earlier task's, on the worker and on this machine (core's
 * `committedPastLinks`). A link out of `root` names no tracked file.
 */
export function trackedPastLinks(
  root: string,
  tracked: { has(file: string): boolean },
): { has(file: string): boolean } {
  const past = pastLinks(root)
  return {
    has(file) {
      if (tracked.has(file)) return true
      const real = past(file)
      return real !== undefined && tracked.has(real)
    },
  }
}

/** Where a file named through a linked folder lies in `root`; undefined for one that lies where it says, or outside. */
export function pastLinks(root: string): (file: string) => string | undefined {
  const realRoot = realOf(root)
  const dirs = new Map<string, string | undefined>()
  const realDir = (dir: string): string | undefined => {
    if (dirs.has(dir)) return dirs.get(dir)
    const real = realOf(path.join(root, dir))
    const rel =
      real === undefined || realRoot === undefined || real === path.join(realRoot, dir)
        ? undefined
        : path.relative(realRoot, real)
    const inside = rel !== undefined && rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
    const named = inside ? rel.split(path.sep).join('/') : undefined
    dirs.set(dir, named)
    return named
  }
  return (file) => {
    const dir = path.posix.dirname(file)
    const real = dir === '.' ? undefined : realDir(dir)
    return real === undefined ? undefined : `${real}/${path.posix.basename(file)}`
  }
}

/**
 * `names`, a file below a link the outputs are declared through (`dist/**`,
 * `dist -> build`) told by where it lies too: git and a key list it there.
 */
export function namesPastLinks(
  root: string,
  project: string,
  outputs: { readonly files: readonly string[]; readonly workspaceFiles: readonly string[] },
): (file: string) => boolean {
  const named = names(project, outputs)
  const realRoot = realOf(root)
  /** Where each folder globs start in lies, and as it is declared. */
  const linked = new Map<string, string>()
  for (const [dir, globs] of [
    [project, outputs.files],
    ['', outputs.workspaceFiles],
  ] as const)
    for (const g of globs) {
      const head = fixedHead(g)
      if (head === '' || realRoot === undefined) continue
      const spelled = path.posix.join(dir, head)
      const real = realOf(path.join(root, spelled))
      if (real === undefined || real === path.join(realRoot, spelled)) continue
      const lies = path.relative(realRoot, real)
      if (lies !== '' && !lies.startsWith('..')) linked.set(lies, spelled)
    }
  return (file) =>
    named(file) ||
    [...linked].some(
      ([lies, spelled]) =>
        (file === lies || file.startsWith(`${lies}/`)) && named(spelled + file.slice(lies.length)),
    )
}

export const realOf = (p: string): string | undefined => {
  try {
    return realpathSync(p)
  } catch {
    // quiet: a path that will not resolve names no tracked file
    return undefined
  }
}

/** Folders core follows no link into. */
const NOT_BEHIND = new Set(['.git', 'node_modules'])

/** Folders listed outside the workspace: `away -> /` leads to the whole disk. */
const OUTSIDE_MAX = 100
/** Folders listed again under another name: links across many folders have no end. */
const AGAIN_MAX = 1000

/**
 * The first file `wanted` takes behind `link`, relative to it, the links met
 * there followed too; undefined where it is no link to a folder.
 */
export async function firstBehind(
  root: string,
  link: string,
  wanted: (rel: string) => boolean,
): Promise<string | undefined> {
  const to = (await lstat(link).catch(absent))?.isSymbolicLink() === true ? realOf(link) : undefined
  if (to === undefined) return undefined
  const top = realOf(root)
  const listed = new Set<string>()
  let outside = 0
  let again = 0
  // `links`: the folders its links led to, one of which again is a loop. A
  // folder two links lead to is asked of by each name.
  const dirs = [{ real: to, rel: '', links: new Set([to]) }]
  // Awaited folder by folder: a big one must not hold the worker's heartbeat.
  for (const { real, rel, links } of dirs) {
    if (real !== top && !real.startsWith(`${top}/`) && ++outside > OUTSIDE_MAX) continue
    if (listed.has(real) && ++again > AGAIN_MAX) continue
    listed.add(real)
    const entries = await readdir(real, { withFileTypes: true }).catch(
      // quiet: what this worker may not list, its command did not read
      (err: NodeJS.ErrnoException) => (err.code === 'EACCES' ? undefined : absent(err)),
    )
    for (const e of entries ?? []) {
      const at = rel === '' ? e.name : `${rel}/${e.name}`
      const abs = path.join(real, e.name)
      if (e.isDirectory()) {
        if (!NOT_BEHIND.has(e.name)) dirs.push({ real: abs, rel: at, links })
        continue
      }
      if (wanted(at)) return at
      const on = e.isSymbolicLink() ? realOf(abs) : undefined
      if (on !== undefined && !links.has(on))
        dirs.push({ real: on, rel: at, links: new Set(links).add(on) })
    }
  }
  return undefined
}

/** Whether declared outputs name `file` (workspace-relative), as `outputFiles` would find it. */
export function names(
  project: string,
  outputs: { readonly files: readonly string[]; readonly workspaceFiles: readonly string[] },
): (file: string) => boolean {
  const inProject =
    outputs.files.length === 0 ? () => false : restorableOutput(outputs.files, 'project')
  const inRoot =
    outputs.workspaceFiles.length === 0
      ? () => false
      : restorableOutput(outputs.workspaceFiles, 'workspace')
  const prefix = project === '' ? '' : `${project}/`
  return (file) => inRoot(file) || (file.startsWith(prefix) && inProject(file.slice(prefix.length)))
}
