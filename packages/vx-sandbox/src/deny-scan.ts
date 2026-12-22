// The sandbox runtime's mandatory-deny scan, scoped to what a task can
// write (B-40). SRT walks `process.cwd()` (the workspace root) with
// `rg --max-depth 4` on every wrap and keeps a hit only when it lies in
// an allowed write path: anything else is already read-only under
// `--ro-bind / /`. A deny is the hit or one of its ancestors, so every
// hit that counts lies under a write path, and walking the write paths
// finds them all. On 1,090 packages the whole-root walk was half of a
// sandboxed run's wall time (25.5 s → 14.0 s without it). SRT keeps its
// own scan at depth 1 for the root's entries; this supplies the rest,
// per task and never from a memo (a refusal is decided by it).
//
// It is a superset of rg's hits, never a subset: it does not read
// `.gitignore`, walks into `node_modules`, and counts a symlink by its
// name. Each can only add a deny where rg would have skipped the path.

import { lstatSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { sandboxHost } from '@vzn/vx'

const { relPosix, atOrUnder, MOUNT_WILDCARDS } = sandboxHost

/** SRT's `DEFAULT_MANDATORY_DENY_SEARCH_DEPTH`; rg lists files one level deeper. */
const SEARCH_DEPTH = 3
const WALK_DEPTH = SEARCH_DEPTH + 1

/** SRT's `DANGEROUS_FILES`: matched by name, case-insensitively, at any depth. */
const DANGEROUS_FILES = new Set([
  '.gitconfig',
  '.gitmodules',
  '.bashrc',
  '.bash_profile',
  '.zshrc',
  '.zprofile',
  '.profile',
  '.ripgreprc',
  '.mcp.json',
])

/** SRT's `getDangerousDirectories()`: a hit is any file below one. */
const DANGEROUS_DIRS = ['.vscode', '.idea', '.claude/commands', '.claude/agents']

/**
 * `allow.writeRoot`: the config files and folders SRT keeps read-only at
 * the top of its scan, in `root`: those there (`present`, by any case, as
 * SRT matches them) and those not (`missing`). SRT scans from the cwd, so
 * vx lays these itself.
 */
export function rootConfigPaths(root: string): { present: string[]; missing: string[] } {
  let names: string[]
  try {
    names = readdirSync(root)
  } catch {
    names = []
  }
  const present: string[] = []
  const missing: string[] = []
  for (const want of [...DANGEROUS_FILES, '.vscode', '.idea']) {
    const have = names.filter((n) => lower(n) === want)
    if (have.length === 0) missing.push(path.join(root, want))
    for (const n of have) present.push(path.join(root, n))
  }
  // A `.claude` the root lacks is watched whole: made a link, its
  // `commands` would lie outside the root.
  if (!names.includes('.claude')) missing.push(path.join(root, '.claude'))
  else
    for (const rel of ['.claude/commands', '.claude/agents']) {
      const p = path.join(root, rel)
      let there = true
      try {
        lstatSync(p)
      } catch {
        there = false
      }
      ;(there ? present : missing).push(p)
    }
  return { present, missing }
}

/** The write paths SRT adds to every wrap (`getDefaultWritePaths`); `/dev` never holds a hit. */
export function srtDefaultWritePaths(): string[] {
  const home = homedir()
  return [
    '/tmp/claude',
    '/private/tmp/claude',
    path.join(home, '.npm/_logs'),
    path.join(home, '.claude/debug'),
  ]
}

const lower = (s: string): string => s.toLowerCase()

/** Whether `rel` (from the scan root, `/`-separated) is one of rg's hits for SRT's patterns. */
function isHit(rel: string, gitConfig: boolean): boolean {
  const segs = rel.split('/').map(lower)
  if (DANGEROUS_FILES.has(segs[segs.length - 1]!)) return true
  const inside = (dir: string): boolean => {
    const d = dir.split('/')
    for (let i = 0; i + d.length < segs.length; i++) {
      if (d.every((s, j) => segs[i + j] === s)) return true
    }
    return false
  }
  if (DANGEROUS_DIRS.some(inside) || inside('.git/hooks')) return true
  const inGit = segs.length >= 2 && segs[segs.length - 2] === '.git'
  // `**/.git/HEAD` marks a repository whose hooks are denied before there are any.
  if (inGit && segs[segs.length - 1] === 'head') return true
  // `**/.git/config`, unless the task grants `gitConfig` (B-41).
  return !gitConfig && inGit && segs[segs.length - 1] === 'config'
}

/** Whether a write grant leaves an absolute path read-only by its name, itself or as a folder. */
export function keptByName(abs: string, gitConfig = false): boolean {
  const rel = abs.slice(1)
  // `isHit` takes `.git/HEAD` as the mark of a repository, not as a file kept.
  if (lower(rel).endsWith('.git/head')) return false
  return isHit(rel, gitConfig) || isHit(`${rel}/x`, gitConfig)
}

/** The names a hit can lie under, by path component, in SRT's order. */
const DIRECTORY_NAMES = [...DANGEROUS_DIRS, '.git/hooks', '.git/config', '.git/HEAD'].map((n) =>
  lower(n).split('/'),
)

/** The deny path SRT derives from a hit at `rel` under `cwd` (`linuxGetMandatoryDenyPaths`), or none. */
function denyOf(cwd: string, rel: string): string | undefined {
  const segments = rel.split('/')
  const segs = segments.map(lower)
  // The first named directory on the way down, else the file itself; a
  // named directory may lie one level less deep (each costs mounts).
  let at = segments.length - 1
  let length = 1
  let deepest = SEARCH_DEPTH - 1
  search: for (let i = 0; i < segs.length; i++) {
    for (const name of DIRECTORY_NAMES) {
      if (name.every((c, k) => segs[i + k] === c)) {
        at = i
        length = name.length
        deepest = SEARCH_DEPTH - 2
        break search
      }
    }
  }
  if (at > deepest) return undefined
  const found = segments.slice(0, at + length)
  if (segs[at] === '.git' && segs[at + 1] === 'head') found[at + 1] = 'hooks'
  return path.join(cwd, ...found)
}

/**
 * The mandatory write denies for a task whose write grants are
 * `writePaths` (absolute), as SRT's whole-root scan of `cwd` would find
 * them within those grants. Throws when a deny could not reach bwrap: a
 * path with a glob character is dropped from `denyWrite` on Linux, and
 * the write it guards must not be left open.
 */
export function scopedMandatoryDenies(
  cwd: string,
  writePaths: readonly string[],
  gitConfig = false,
): string[] {
  // One holding a glob character reaches SRT marked literal (`literalReadPaths`).
  return [...new Set(mandatoryDenyHits(cwd, writePaths, gitConfig).values())]
}

/**
 * Each file within the write grants one of SRT's names matches, with the
 * deny it makes (`scopedMandatoryDenies`). A deny binds only what is
 * there: one the task makes is judged after it (`madeMandatoryDenies`).
 */
export function mandatoryDenyHits(
  cwd: string,
  writePaths: readonly string[],
  gitConfig = false,
): Map<string, string> {
  const roots = new Set<string>()
  for (const w of writePaths) {
    if (atOrUnder(cwd, w)) roots.add(cwd)
    else if (atOrUnder(w, cwd)) roots.add(w)
  }
  const hits = new Map<string, string>()
  const hit = (rel: string): void => {
    if (!isHit(rel, gitConfig)) return
    const d = denyOf(cwd, rel)
    if (d !== undefined) hits.set(path.join(cwd, rel), d)
  }
  const visit = (abs: string, rel: string, depth: number): void => {
    let entries
    try {
      entries = readdirSync(abs, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const childRel = rel === '' ? e.name : `${rel}/${e.name}`
      if (e.isDirectory()) {
        if (depth + 1 < WALK_DEPTH) visit(path.join(abs, e.name), childRel, depth + 1)
      } else hit(childRel)
    }
  }
  for (const root of roots) {
    const rel = relPosix(cwd, root)
    const depth = rel === '' ? 0 : rel.split('/').length
    if (depth > WALK_DEPTH) continue
    let dir: boolean
    try {
      dir = lstatSync(root).isDirectory()
    } catch {
      continue
    }
    if (dir) {
      if (depth < WALK_DEPTH) visit(root, rel, depth)
    } else hit(rel)
  }
  return hits
}

/**
 * The denies SRT lays itself at the cwd (`linuxGetMandatoryDenyPaths`),
 * making a stub on the host for each one missing until the task ends: a
 * scan before its cleanup counts the stubs as the task's.
 */
const SRT_AT_CWD = new Set(
  [...DANGEROUS_FILES, ...DANGEROUS_DIRS, '.git/hooks', '.git/config'].map(lower),
)

/**
 * The denies a task's new files of SRT's names make within its write
 * grants: on Linux a deny binds only a path that exists, so a missing
 * `.bashrc` or `.mcp.json` there was writable while an existing one was
 * not. A name under `node_modules` is a package's own file (one ships a
 * `.gitmodules`), never a config a shell, editor or agent reads there.
 */
export function madeMandatoryDenies(
  before: ReadonlyMap<string, string>,
  cwd: string,
  writePaths: readonly string[],
  gitConfig = false,
): string[] {
  const made = new Set<string>()
  for (const [file, deny] of mandatoryDenyHits(cwd, writePaths, gitConfig))
    if (
      !before.has(file) &&
      !relPosix(cwd, file).split('/').includes('node_modules') &&
      !SRT_AT_CWD.has(lower(relPosix(cwd, deny)))
    )
      made.add(deny)
  return [...made].sort()
}

/** Whether the scan can be scoped here: a root with a glob character loses every supplied deny. */
export function canScopeDenyScan(cwd: string): boolean {
  return !MOUNT_WILDCARDS.test(cwd)
}
