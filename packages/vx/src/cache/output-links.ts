// vx writes only where a path says: never through a link (M 2027-01-01). A clear, a save and a
// restore reached other places through `dist -> ../src`, `dist -> .git` or a link made between a
// look and a write, and each needed its own rule. Here a link is an output or a refusal.

import { readlinkSync, realpathSync } from 'node:fs'
import path from 'node:path'
import {
  anyTaskGlob,
  asTrees,
  braceAlternatives,
  literalPath,
  lstatOrAbsent,
  normalizeGlob,
  realpathOf,
  relPosix,
  staticPrefix,
  statOrAbsent,
  stripTrailingSlash,
  taskGlobOf,
  UserError,
  writableUnder,
} from '../util/index.js'

/**
 * vx never writes through a link, so no output lies behind one: each glob's literal head is
 * walked, and a link on the way is refused, naming the folder to declare. A link that an entry
 * names itself (`current`, `current/**`) is an output, kept as a link, where the folder it leads
 * to is an output by its own name (`rel/**`) or there is none.
 *
 * Returns what the scan need not ask again: the heads found absent, and those that are links.
 */
export function refuseLinkedHeads(
  root: string,
  positive: readonly string[],
  excluded: (rel: string) => boolean = () => false,
  nestedDirs: readonly string[] = [],
): Heads {
  const absent = new Set<string>()
  const links = new Set<string>()
  let trees: ((rel: string) => boolean) | undefined
  for (const g of positive.flatMap(braceAlternatives).map(normalizeGlob)) {
    const lit = literalPath(g)
    const head = lit === null ? staticPrefix(g) : stripTrailingSlash(lit)
    const names = lit !== null || g.slice(staticPrefix(g).length) === '/**'
    const parts = head.split('/').filter((p) => p !== '' && p !== '.')
    let at = root
    for (const [i, part] of parts.entries()) {
      at = path.join(at, part)
      if (!isInside(root, at)) break
      let st
      try {
        st = lstatOrAbsent(at)
      } catch {
        break
      }
      if (st === undefined) {
        absent.add(at)
        break
      }
      if (!st.isSymbolicLink()) continue
      if (i === parts.length - 1 && names) {
        links.add(at)
        // A literal may name a file or a link to nothing; `dist/**` names a folder.
        const there = linkTarget(at)
        if (lit !== null && (there === undefined || statOrAbsent(at)?.isDirectory() !== true)) break
        const to = there ?? path.resolve(path.dirname(at), readlinkSync(at))
        const held = `${relPosix(root, to)}/\0`
        trees ??= anyTaskGlob(asTrees(positive))
        if (
          isInside(root, to) &&
          to !== root &&
          !isInside(at, to) &&
          trees(held) &&
          !excluded(held)
        )
          break
      }
      const rest = lit === null ? g.split('/').slice(i + 1) : parts.slice(i + 1)
      throw linkedOutput(root, at, rest.join('/'), nestedDirs)
    }
  }
  return { absent, links }
}

/** What `refuseLinkedHeads` found at the globs' literal heads. */
export interface Heads {
  readonly absent: ReadonlySet<string>
  readonly links: ReadonlySet<string>
}

/** The refusal of outputs behind the link `at`, `rest` the glob below it where one names it. */
export function linkedOutput(
  root: string,
  at: string,
  rest?: string,
  nestedDirs: readonly string[] = [],
): UserError {
  const to = leadsTo(at)
  const real = to ?? readlinkSync(at)
  const realRoot = realOr(root)
  const fits =
    rest !== undefined &&
    to !== undefined &&
    real !== realRoot &&
    isInside(realRoot, real) &&
    !inMetadata(real, realRoot) &&
    !isInside(real, realOr(path.dirname(at))) &&
    !nestedDirs.some((d) => isInside(realOr(d), real))
  const way = fits
    ? `Declare ${JSON.stringify(taskGlobOf(relPosix(realRoot, real)) + (rest === '' ? '' : `/${rest}`))} instead, or remove the link.`
    : 'Remove the link, or declare outputs that do not lie behind it.'
  return new UserError(
    `${at} is a symbolic link to ${real}: vx never clears, saves or restores ` +
      `a task's outputs through a link. ${way}`,
  )
}

/** Where the link `at` leads, a folder no build has made yet too; undefined for a loop. */
function leadsTo(at: string): string | undefined {
  const real = realOrNull(at)
  if (real !== null) return real
  let to = at
  // As many as Linux follows.
  for (let hop = 0; hop < 40; hop++) {
    to = path.resolve(realOr(path.dirname(to)), readlinkSync(to))
    if (lstatOrAbsent(to)?.isSymbolicLink() !== true) return to
  }
  return undefined
}

/** The first link on the way from `root` to `dir`, itself included; undefined where none is. */
export function linkOnWay(root: string, dir: string, realRoot = realOr(root)): string | undefined {
  const rel = path.relative(root, dir)
  // One syscall where there is none; a disk may spell the same folder in another case.
  if (rel === '' || realOrNull(dir) === path.join(realRoot, rel)) return undefined
  let at = root
  for (const part of rel.split(path.sep)) {
    at = path.join(at, part)
    if (lstatOrAbsent(at)?.isSymbolicLink() === true) return at
  }
  return undefined
}

/**
 * Whether `real` is in a `.git` or `.vx` under `realRoot`.
 */
function inMetadata(real: string, realRoot: string): boolean {
  if (!writableUnder(real, realRoot)) return true
  return (
    real
      .slice(realRoot.length + 1)
      .split(path.sep, 1)[0]!
      .toLowerCase() === '.vx'
  )
}

/** Where the link `abs` leads, spelled from its folder as `abs` spells it; undefined where nothing is. */
function linkTarget(abs: string): string | undefined {
  const real = realOrNull(abs)
  const dir = realOrNull(path.dirname(abs))
  if (real === null || dir === null) return undefined
  return path.resolve(path.dirname(abs), path.relative(dir, real))
}

/**
 * The real path of `p`, null when it leads nowhere. Any other failure throws:
 * read as "leads outside", one ESTALE on a network share dropped a folder's
 * files from the saved entry.
 */
export function realOrNull(p: string): string | null {
  try {
    return realpathOf(p)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? ''
    // macOS refuses a folder this user may not read, which Linux names: its
    // parent and its own name say the same, for a folder that is no link.
    if (code === 'EACCES' && isDirectory(p)) {
      const parent = realOrNull(path.dirname(p))
      return parent === null ? null : path.join(parent, path.basename(p))
    }
    if (LEADS_NOWHERE.has(code)) return null
    throw err
  }
}

export function realOr(p: string): string {
  try {
    return realpathSync(p)
  } catch {
    return p
  }
}

/** Is `abs` the directory `dir` itself or something beneath it? */
export function isInside(dir: string, abs: string): boolean {
  if (abs === dir) return true
  return abs.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep)
}

/** What a look answers for a path that is not there, or that no one may follow. */
export const LEADS_NOWHERE = new Set(['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'ENAMETOOLONG'])

function isDirectory(p: string): boolean {
  try {
    return lstatOrAbsent(p)?.isDirectory() === true
  } catch {
    return false
  }
}
