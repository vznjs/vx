// A task's `sandbox` block as the runtime takes it: every path resolved
// and canonical (`resolveSandboxConfig`), globs expanded to what they
// match, and the baselines in the same canonical form.

import path from 'node:path'
import os from 'node:os'
import { existsSync, lstatSync, readdirSync, readlinkSync, realpathSync } from 'node:fs'
import { globDir, scratchWrites } from './binds.js'
import { wallsGlobsReach } from './seatbelt.js'
import { sandboxHost } from '@vzn/vx'
import type { SandboxConfig, ResolvedSandboxConfig, SandboxedRunArgs } from '@vzn/vx'

const {
  braceAlternatives,
  BUN_GLOB_WILDCARDS,
  grantPrefix,
  lstatOrAbsent,
  notify,
  scannable,
  statOrAbsent,
  UserError,
  atOrUnder,
  globOf,
  heldBy,
  grantAlternatives,
  isMountableLiteral,
  wildcardAt,
  namedHead,
  namedPath,
  toRealPath,
  homeSpelling,
  jsString,
} = sandboxHost

/**
 * Canonical form of every path the sandbox policy is expressed in.
 *
 * `resolveSandboxConfig` already canonicalizes the USER's paths; the
 * orchestrator-supplied baselines (the `node_modules` reads and the
 * workspace-root deny anchor) arrived raw, so a workspace reached through a
 * symlink expressed HALF its policy in real paths and half in link paths.
 * bwrap then died mounting the link path inside its new root
 * (`Can't mount tmpfs on /newroot/<link>`) and EVERY sandboxed task failed —
 * whatever the config, with an error naming an internal path the user has no
 * way to act on. Canonicalizing here is what makes the two halves agree.
 */
export interface CanonicalBaselines {
  allowRead: string[]
  denyRead: string[]
  cwd: string
}

/**
 * Linux: each baseline read that is itself a link (a `node_modules` linked
 * out of the workspace), as `[text, at]` for `withPunchedLinks`, when no
 * other read already shows the place it sits. SRT binds the target alone,
 * so with its directory hidden the link was gone and `node_modules/.bin`
 * on the task's PATH led nowhere.
 */
export function baselineLinks(
  baseAllowRead: readonly string[],
  allowRead: readonly string[],
): Array<readonly [string, string]> {
  if (process.platform !== 'linux') return []
  const out: Array<readonly [string, string]> = []
  for (const at of baseAllowRead) {
    let text: string
    try {
      text = readlinkSync(at)
    } catch {
      continue
    }
    const shown = allowRead.some((r) => r !== toRealPath(at) && atOrUnder(at, r))
    if (!shown) out.push([text, at])
  }
  return out
}

/**
 * Linux: each link a read grant is spelled through, as `[text, at]` for
 * `withPunchedLinks`, unless a bound grant above it already shows it.
 * SRT binds a read grant at the path it resolves to, so with
 * `read: ['src/']` over `src -> lib` the task read `lib` and met ENOENT
 * at `src/a.txt`, the spelling it was granted (2026-11-23).
 */
export function readGrantLinks(
  linked: ResolvedSandboxConfig['linkedReads'],
  bound: readonly string[],
): Array<readonly [string, string]> {
  if (process.platform !== 'linux' || linked === undefined) return []
  return linked
    .filter(({ at }) => !bound.some((b) => b !== at && atOrUnder(at, b)))
    .map(({ at, text }) => [text, at] as const)
}

/**
 * The links the dependencies' output reads are spelled through in
 * the workspace (a project that is a link out of it), hop by hop, for
 * `readGrantLinks`. SRT binds a read at the path it resolves to, and the
 * link lay in the walled project, so the dependant met ENOENT at the
 * outputs it depends on. Only the directories are walked: a file that is
 * a link is never bound alone (`outputBinds`).
 */
export function dependencyReadLinks(
  reads: readonly string[],
  workspaceRoot: string,
): Array<{ at: string; text: string }> {
  if (reads.length === 0) return []
  const out: Array<{ at: string; text: string }> = []
  const seen = new Set<string>()
  for (const read of reads) {
    const rel = path.relative(workspaceRoot, path.dirname(read))
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) continue
    let at = workspaceRoot
    for (const part of rel.split(path.sep)) {
      at = path.join(at, part)
      if (seen.has(at)) continue
      seen.add(at)
      if (lstatOrAbsent(at)?.isSymbolicLink() !== true) continue
      for (const l of readLinkSpellings(path.relative(workspaceRoot, at), workspaceRoot, false))
        if (!out.some((o) => o.at === l.at)) out.push(l)
    }
  }
  return out
}

/**
 * The links a read grant passes through, hop by hop (`src -> lib2
 * -> lib` is both), each at its real spelling: those inside the project,
 * those of a relative grant leaving it inside the workspace (`../sh/` over
 * a root `sh -> sh-real`: the workspace is walled too), and under
 * `hermetic` those outside it too, where the host's root is
 * hidden and a grant of `/usr/bin/python3 -> python3.12` bound the target
 * alone, so the program the task ran was not there. macOS asks for the
 * link itself before what it leads to, so there each is a rule.
 */
function readLinkSpellings(
  grant: string,
  projectDir: string,
  hermetic: boolean,
  root = projectDir,
): Array<{ at: string; text: string }> {
  const outside = grant.startsWith('~') || path.isAbsolute(grant)
  if (outside && !hermetic) return []
  const full = grant.startsWith('~')
    ? path.join(os.homedir(), grant.slice(1))
    : path.resolve(projectDir, grant)
  // A pattern's links are those of its literal head (`src/*.ts`: `src`).
  const at = wildcardAt(full)
  const lexical = at === -1 ? full : path.dirname(`${full.slice(0, at)}x`)
  const anchor = outside ? undefined : [projectDir, root].find((d) => atOrUnder(lexical, d))
  const inside = anchor !== undefined
  if (!outside && !inside) return []
  const home = toRealPath(anchor ?? projectDir)
  const wsRoot = toRealPath(root)
  const out: Array<{ at: string; text: string }> = []
  let cur = inside ? home : path.sep
  let parts = (inside ? path.relative(anchor, lexical) : lexical).split(path.sep).filter(Boolean)
  for (let hops = 0; parts.length > 0;) {
    const next = path.join(cur, parts.shift()!)
    let link = false
    try {
      link = lstatSync(next).isSymbolicLink()
    } catch {
      return out
    }
    if (!link) {
      cur = next
      continue
    }
    if (++hops > 40) return out
    const text = readlinkSync(next)
    // A link at the root (`/lib -> usr/lib`) is left as it is by the
    // hermetic deny, so it is there already.
    // Under `hermetic` a grant inside the project may pass through a link
    // outside the workspace (`.venv/bin/python3 -> /usr/local/bin/python3
    // -> python3.13`): the target was bound, the hop between was not there.
    const away = !atOrUnder(next, wsRoot) && path.dirname(next) !== path.sep
    if (
      (inside
        ? atOrUnder(next, wsRoot) || (hermetic && away)
        : !atOrUnder(next, home) && path.dirname(next) !== path.sep) &&
      !out.some((o) => o.at === next)
    )
      out.push({ at: next, text })
    parts = [...path.resolve(cur, text).split(path.sep).filter(Boolean), ...parts]
    cur = path.sep
  }
  return out
}

export function canonicalBaselines(
  args: Pick<SandboxedRunArgs, 'baseAllowRead' | 'baseDenyRead' | 'cwd'>,
): CanonicalBaselines {
  return {
    allowRead: args.baseAllowRead.map(toRealPath),
    denyRead: args.baseDenyRead.map(toRealPath),
    cwd: toRealPath(args.cwd),
  }
}

/**
 * Linux: does some mount hold the task's cwd? bwrap enters the old cwd
 * only if it exists in the new root, and otherwise `$HOME`, with no word:
 * a project granted no read ran in the home directory, where `cat x.txt`
 * read `~/x.txt`. A grant at or above the cwd holds it, unless a denied
 * directory between them wipes it: `write: ['~/']` over a workspace in
 * home is under the workspace's deny, and the task ran in `$HOME`. An
 * existing grant below holds it too (bwrap builds the path to a bind). When none does,
 * the cwd is denied instead: an empty directory the task enters, whose
 * reads are refused and reported as the anchor's are. A single-package
 * workspace's cwd is its anchor, denied already; the runtime takes the
 * second entry as the same mount.
 */
export function cwdMounted(
  cwd: string,
  fs: {
    allowRead?: readonly string[] | undefined
    allowWrite?: readonly string[] | undefined
    denyRead?: readonly string[] | undefined
  },
): boolean {
  const grants = [...(fs.allowRead ?? []), ...(fs.allowWrite ?? [])]
  return (
    heldBy(cwd, grants, fs.denyRead ?? []) || grants.some((p) => atOrUnder(p, cwd) && existsSync(p))
  )
}

/**
 * A write grant that names a path in the project must BIND one there. The
 * grant was realpath'd, so `out.txt -> ../b/src/x` (committed, or planted
 * by the task's own previous run) bound project b's directory writable,
 * and the task wrote into a sibling with exit 0 (item 1003). A read grant
 * may resolve out through a link (`node_modules` into the store) and is
 * not judged here; a grant spelled outside the project is the user's own.
 */
function assertWriteStaysHome(
  grant: string,
  real: string,
  projectDir: string,
  walls: readonly string[],
): void {
  if (grant.startsWith('~') || path.isAbsolute(grant)) return
  const lexical = path.resolve(projectDir, grant)
  if (!atOrUnder(lexical, projectDir)) return
  const home = toRealPath(projectDir)
  // `toRealPath` stops at a DANGLING link and keeps its own path, which is
  // inside; the link's target is where a write through it would land.
  const target = throughLinks(real)
  // A nested project is no part of this one: `dist -> inner/build` bound
  // the nested project's directory writable, as a link out of it did. A
  // grant spelled into it (`inner/build/`) is the user's own, as `../b/` is.
  const nested = (p: string): boolean => walls.some((w) => atOrUnder(p, w))
  const spelled = path.join(home, path.relative(projectDir, lexical))
  const intoNested = !nested(spelled) && (nested(real) || nested(target))
  if (atOrUnder(real, home) && atOrUnder(target, home) && !intoNested) return
  throw new UserError(
    `exec.sandbox.allow.write: "${grant}" resolves through a symlink to ${atOrUnder(real, home) ? target : real}, ` +
      `${intoNested ? "behind a wall (a nested project, .git or vx's own)" : 'outside the project'} — a write grant binds the path it names in the project, and vx does not follow a ` +
      `link out of it. Remove the link, or grant the target by its own path.`,
  )
}

/**
 * Linux: a literal write grant spelled through a link in the project
 * (`gen/` over `gen -> real`), as the task names it: the project's real
 * directory with the grant's own components, links unresolved. The grant
 * binds at its real path and bwrap mounts no link, so without a second
 * bind there the task met "Directory nonexistent", or, under a read
 * grant of the project, the link bound read-only over the same directory
 * ("Read-only file system"). Seatbelt judges the resolved path, so macOS
 * needs none.
 */
function linkSpelling(
  grant: string,
  real: string,
  projectDir: string,
  root = projectDir,
): { link: string; target: string } | undefined {
  if (process.platform !== 'linux' || grant.startsWith('~') || path.isAbsolute(grant)) return
  // `gen/**` is the directory whole (`expandGrants`).
  const whole = /\/\*\*(?:\/\*)?$/
  const lexical = path.resolve(projectDir, grant.replace(whole, ''))
  const target = real.replace(whole, '')
  // A relative grant leaving the project is spelled from the workspace,
  // walled the same way (`../gen/` over a root `gen -> gen-real`).
  const base = [projectDir, root].find((d) => atOrUnder(lexical, d))
  if (base === undefined || !isMountableLiteral(target)) return
  const link = path.join(toRealPath(base), path.relative(base, lexical))
  return link === target ? undefined : { link, target }
}

/** Where `p` lands through every link on it, a dangling last one included. */
export function throughLinks(p: string, hops = 0): string {
  if (hops > 40) return p
  try {
    return realpathSync(p)
  } catch {
    try {
      return throughLinks(path.resolve(path.dirname(p), readlinkSync(p)), hops + 1)
    } catch {
      const parent = path.dirname(p)
      return parent === p ? p : path.join(throughLinks(parent, hops + 1), path.basename(p))
    }
  }
}

/**
 * Convert a user-facing `SandboxConfig` (paths may be relative / tilde)
 * into a `ResolvedSandboxConfig` (all paths absolute + canonical) for a
 * given project. Relative paths resolve against `projectDir`; tilde
 * paths expand against the user's home; symlinks resolve to real paths.
 */
export function resolveSandboxConfig(
  cfg: SandboxConfig,
  projectDir: string,
  /** Canonical directories a glob's hits stop at (sandbox/request.ts `wallOff`). */
  walls: readonly string[] = [],
  /** The workspace root: a relative grant leaving the project is spelled from it. */
  root = projectDir,
): ResolvedSandboxConfig {
  const resolve = (p: string): string => {
    // `app/\[id\]/` names a folder a clean checkout may lack: scanned for as
    // a pattern, it matched nothing and was never made. Linked away, it is
    // judged where it leads, as any name is.
    const all = /\/\*\*(?:\/\*)?$/.exec(p)?.[0] ?? ''
    const folder = p.slice(0, p.length - all.length)
    const named =
      process.platform === 'linux' && wildcardAt(folder) !== -1 ? namedPath(folder) : undefined
    if (named !== undefined) {
      const real = resolve(named)
      const head = namedHead(real)
      return head + real.slice(head.length).replace(/[[\]]/g, '\\$&') + all
    }
    if (p.startsWith('~')) return toRealPath(path.join(os.homedir(), p.slice(1)))
    if (path.isAbsolute(p)) return toRealPath(p)
    return toRealPath(path.resolve(projectDir, p))
  }
  const a = cfg.allow ?? {}
  const pending: string[] = []
  const globs: string[] = []
  const linked: Array<{ link: string; target: string }> = []
  const linkedReads: Array<{ at: string; text: string }> = []
  const entries: string[] = []
  const heads = new Set<string>()
  const readGlobs: string[] = []
  const foldersOnly: string[] = []
  const r: ResolvedSandboxConfig = {
    allowRead: expandGrants(
      (a.read ?? []).flatMap(grantAlternatives).map((p) => {
        for (const l of readLinkSpellings(p, projectDir, cfg.hermetic === true, root))
          if (!linkedReads.some((o) => o.at === l.at)) linkedReads.push(l)
        const at = resolve(p)
        if (process.platform === 'linux' && namedPath(at) === undefined) heads.add(globDir(at))
        return at
      }),
      walls,
      undefined,
      readGlobs,
      entries,
    ),
    allowWrite: expandGrants(
      (a.write ?? []).flatMap(grantAlternatives).map((p) => {
        // A link to a file a clean build has yet to make resolves no further
        // than itself: its folder, the project, was bound writable.
        const named = resolve(p)
        const real = lstatOrAbsent(named)?.isSymbolicLink() === true ? throughLinks(named) : named
        if (process.platform === 'linux')
          assertWriteStaysHome(namedPath(p) ?? p, namedPath(real) ?? real, projectDir, walls)
        else assertWriteStaysHome(p, real, projectDir, walls)
        const link = linkSpelling(p, real, projectDir, root)
        // A grant naming a link to a file lays the link, as a read grant does.
        const file =
          link !== undefined &&
          lstatOrAbsent(link.link)?.isSymbolicLink() === true &&
          statOrAbsent(link.target)?.isDirectory() !== true
        if (link !== undefined) linked.push(link)
        // macOS judges the link beside what it names, a write through it too.
        if (file || process.platform === 'darwin')
          for (const l of readLinkSpellings(p, projectDir, false, root))
            if (!linkedReads.some((o) => o.at === l.at)) linkedReads.push(l)
        // A path named with escaped brackets is one path, which SRT would
        // compile as an exact regex: its subtree is added, as a literal's
        // subpath is (`seatbeltBrackets` does so for reads).
        return process.platform !== 'linux' && namedPath(real) !== undefined ? `${real}/**` : real
      }),
      walls,
      pending,
      globs,
      entries,
      foldersOnly,
    ),
  }
  // A link a pattern matched is laid as the link beside its target, as one
  // granted by name is: bound alone, it was a second file with that text.
  if (process.platform === 'linux')
    r.allowRead = [
      ...new Set(
        r.allowRead.map((p) => {
          if (!atOrUnder(p, projectDir) || lstatOrAbsent(p)?.isSymbolicLink() !== true) return p
          for (const l of readLinkSpellings(path.relative(projectDir, p), projectDir, false, root))
            if (!linkedReads.some((o) => o.at === l.at)) linkedReads.push(l)
          return toRealPath(p)
        }),
      ),
    ]
  for (const g of foldersOnly) writeGlobGivesFolders(g, projectDir)
  if (pending.length > 0) r.pendingWrites = pending
  if (globs.length > 0) r.writeGlobs = globs
  // A read pattern's folder that is there while nothing in it matches: seen,
  // empty, as it is once something does.
  for (const h of heads)
    if (
      h !== projectDir &&
      atOrUnder(h, projectDir) &&
      !walls.some((w) => atOrUnder(h, w)) &&
      ![...r.allowRead, ...entries].some((p) => atOrUnder(p, h)) &&
      lstatOrAbsent(h)?.isDirectory() === true
    )
      entries.push(h)
  if (entries.length > 0) r.globEntries = [...new Set(entries)]
  if (heads.size > 0) r.readGlobHeads = [...heads]
  if (readGlobs.length > 0) r.readGlobs = readGlobs
  if (linked.length > 0) r.linkedWrites = linked
  if (linkedReads.length > 0) r.linkedReads = linkedReads
  if (process.platform === 'darwin') {
    const read = wallsGlobsReach(r.allowRead, walls)
    const write = wallsGlobsReach(r.allowWrite, walls)
    if (read.length + write.length > 0) r.wallsReached = { read, write }
  }
  if (a.network !== undefined) r.network = a.network
  if (cfg.deny?.network !== undefined) r.denyNetwork = cfg.deny.network
  if (a.systemInfo !== undefined) r.systemInfo = a.systemInfo
  // Spelled as read and write are: seatbelt matches the absolute path, so
  // `~/.docker/run/docker.sock` (Docker Desktop's) was refused at the run
  // and a project-relative socket matched nothing.
  if (a.unixSockets !== undefined) {
    r.unixSockets =
      a.unixSockets === true
        ? true
        : a.unixSockets.map((p) =>
            p.startsWith('~') ? path.join(os.homedir(), p.slice(1)) : path.resolve(projectDir, p),
          )
  }
  if (a.localBinding !== undefined) r.localBinding = a.localBinding
  if (a.machLookup !== undefined) r.machLookup = a.machLookup
  if (a.machRegister !== undefined) r.machRegister = a.machRegister
  if (a.pty !== undefined) r.pty = a.pty
  if (a.gitConfig !== undefined) r.gitConfig = a.gitConfig
  if (cfg.weakerWhenNested !== undefined) r.weakerWhenNested = cfg.weakerWhenNested
  if (cfg.weakerNetworkIsolation !== undefined) {
    r.weakerNetworkIsolation = cfg.weakerNetworkIsolation
  }
  if (cfg.hermetic === true) r.hermetic = true
  if (cfg.ignore !== undefined) {
    // Relative patterns anchor at the project dir, `~` ones at the home
    // directory, as a grant's are (a `~` pattern kept as written matched no
    // recorded path). A pattern is not a path, but its literal head is: both
    // producers record where a denial LANDS, so the head is canonicalized
    // like every other side of the policy. Anchored at a project reached
    // through a link (macOS's `/var`), no pattern matched and the denial it
    // named failed the task (B-2).
    const anchor = (pat: string): string => {
      const abs = pat.startsWith('~')
        ? path.join(os.homedir(), pat.slice(1))
        : path.isAbsolute(pat)
          ? pat
          : path.join(projectDir, pat)
      const wild = abs.search(BUN_GLOB_WILDCARDS)
      const head = wild === -1 ? abs : abs.slice(0, abs.lastIndexOf(path.sep, wild)) || path.sep
      return toRealPath(head) + abs.slice(head.length)
    }
    r.ignore = {
      ...(cfg.ignore.read ? { read: cfg.ignore.read.map(anchor) } : {}),
      ...(cfg.ignore.write ? { write: cfg.ignore.write.map(anchor) } : {}),
      ...(cfg.ignore.systemInfo ? { systemInfo: [...cfg.ignore.systemInfo] } : {}),
      ...(cfg.ignore.network ? { network: [...(cfg.ignore.network as string[])] } : {}),
      ...(cfg.ignore.machLookup ? { machLookup: [...cfg.ignore.machLookup] } : {}),
      ...(cfg.ignore.operations ? { operations: [...cfg.ignore.operations] } : {}),
    }
  }
  return r
}

/** What `darwinAncestorRules` cannot spell: an escape, a quote, a control character. */
// eslint-disable-next-line no-control-regex -- the control range is the point
const UNSPELLED = /["'\\\x00-\x1f\x7f]/

/**
 * Grant paths, with globs handled per platform.
 *
 * macOS: SRT's own `pathFilter` turns a glob into `(regex …)` and a literal
 * into `(subpath …)`, so a pattern is passed through and seatbelt matches
 * it — including files created DURING the run.
 *
 * Linux: a grant is a bwrap bind mount, and you cannot mount a pattern.
 * The glob is expanded against the filesystem here, which means it covers
 * what exists when the task STARTS. A write glob's directory is bound too
 * where a read grant shows it, or in the task's own directory where a
 * tracer runs (`punchedWriteGlobs`), so a match the task creates lands;
 * elsewhere a pattern matching a file the task creates later grants
 * nothing there. Measured before that bind, one task per spelling, each
 * writing files it declares:
 *
 *   write: ['g/**']         ok — collapsed to the directory
 *   write: ['g/a.txt']      ok — a literal is widened to its directory
 *   write: ['g/*']          FAILED: `bash: g/a.txt: Read-only file system`
 *   write: ['g/*.txt']      FAILED, same
 *   write: ['g/?.txt']      FAILED, same
 *   write: ['g/[ab].txt']   FAILED, same
 *
 * The failure names neither vx nor the grant, so `writeGrantMatchedNothing`
 * below says what happened and what to write instead. A READ grant that
 * matches nothing is ordinary (an optional file, a cache not yet
 * populated), so only writes are reported.
 *
 * Both: a glob matches exactly what it says (M, 2026-12-11). A folder it
 * matches is its entry, never what is inside: on Linux it goes to
 * `entries`, not the binds, and a write glob whose every hit is one is
 * said once (`writeGlobGivesFolders`). `<d>/**` names the contents.
 *
 * The classifier is `isMountableLiteral` (sandbox/paths.ts), deliberately
 * NOT `isLiteralPattern`: its docblock says why the brace is not a wildcard
 * to a grant.
 */
function expandGrants(
  paths: readonly string[],
  walls: readonly string[],
  /** Write globs only: where a pattern that matched nothing is put. */
  unmatched?: string[],
  /** Write globs only: where every pattern is put, matched or not. */
  patterns?: string[],
  /** Linux: directories a glob matched, shown as entries only (`globEntries`). */
  entries?: string[],
  /** Write globs only: where a pattern whose every hit is a folder is put. */
  foldersOnly?: string[],
): string[] {
  // A pattern covering a directory WHOLE is that directory. `<d>/**/*` and
  // `<d>/**` match everything UNDER `<d>` and never `<d>` itself, so a task
  // granted `read: ['**/*']` still could not list its own cwd — the exact
  // shape `bun test` and `oxlint` need. Collapsing is not a widening: the
  // pattern already covered every file there; it adds the directory entry.
  //
  // On macOS a `<d>` that is itself a glob keeps its subtree as `<d>/**/*`:
  // SRT matches a glob as an exact regex and a literal as a subpath, so the
  // collapsed `.*.tmp` alone covered the directory and nothing in it, and
  // `bun build --compile` could create its extraction directory but not
  // the runtime inside it (2026-09-29). Not `<d>/**`: SRT strips a trailing
  // `/**` before it compiles the regex (`removeTrailingGlobSuffix`), which
  // CI's `cp: .a1.tmp/f: Operation not permitted` showed.
  //
  // On Linux a collapsed glob's folder hits are bound whole: the pattern
  // said so. For a read its file hits are not: `src/*/**` names what is
  // inside each folder of `src`, never the file `src/top.txt`, which
  // inputs `src/*/**` do not key either, so a read of it replayed a stale
  // entry. On macOS a read keeps `<d>/**/*` alone for the same reason:
  // `<d>` as a regex matches a file of that name, and the folders' listing
  // is granted by `darwinAncestorRules`, except where those rules cannot
  // spell the grant (an escape, a quote), which keep `<d>`, as a named
  // folder does. A write keeps `<d>` on both, which a task must create
  // (the extraction directory above), and the judge reads it so too.
  const read = unmatched === undefined
  const collapsed = paths.flatMap((p): Array<{ p: string; whole: boolean }> => {
    const m = /^(.*?)\/\*\*(?:\/\*)?$/.exec(p)
    if (m === null) return [{ p, whole: false }]
    const dir = m[1]!
    // A file `<d>/**` holds nothing to read: `config/**` over the file
    // `config` gave it, which inputs `config/**` do not key.
    const file = read ? namedPath(dir) : undefined
    if (file !== undefined && statOrAbsent(file)?.isDirectory() === false) return []
    if (process.platform === 'linux' || isMountableLiteral(dir)) return [{ p: dir, whole: true }]
    const named = namedPath(dir)
    const keep =
      !read ||
      UNSPELLED.test(dir) ||
      (named !== undefined && statOrAbsent(named)?.isDirectory() === true)
    const subtree = { p: `${dir}/**/*`, whole: false }
    return keep ? [{ p: dir, whole: true }, subtree] : [subtree]
  })
  const isDir = (abs: string): boolean => statOrAbsent(abs)?.isDirectory() === true
  if (process.platform !== 'linux') {
    // Write globs alone are scanned here, for the warning: SRT takes the
    // pattern itself, so read globs pay nothing on macOS.
    if (foldersOnly !== undefined)
      for (const { p, whole } of collapsed) {
        if (isMountableLiteral(p) || whole || namedPath(p) !== undefined) continue
        const base = path.dirname(p.slice(0, wildcardAt(p)))
        const hits = [...scanOrNothing(path.relative(base, p), base)]
        if (hits.length > 0 && hits.every((h) => isDir(path.join(base, h)))) foldersOnly.push(p)
      }
    return collapsed.map((c) => c.p)
  }
  const out: string[] = []
  for (const { p, whole } of collapsed) {
    const named = namedPath(p)
    if (named !== undefined) {
      out.push(named)
      continue
    }
    // A collapsed `<d>/**` keeps its `/**` for the judges downstream
    // (`underGlob`): `<d>` alone would match the folder's entry only.
    const spelled = whole ? `${p}/**` : p
    patterns?.push(spelled)
    // Anchor the scan at the longest literal prefix so a pattern does not
    // walk the whole filesystem to find its matches.
    const base = path.dirname(p.slice(0, wildcardAt(p)))
    const pattern = path.relative(base, p)
    // A hit that leaves the scan's base through a link is not what the
    // pattern named: bwrap binds by the link's target, so `read: ['*']`
    // over `shared -> ../b/src` bound project b readable, a read `'.'`
    // never gives, and a cached task replayed b's old bytes (item 1006).
    // The boundary is the directory holding the first wildcard component,
    // not the scan's anchor: that sits one component higher.
    const head = p.slice(0, wildcardAt(p))
    const home = toRealPath(head.endsWith('/') ? head.slice(0, -1) : path.dirname(head))
    let hits = 0
    let folders = 0
    for (const hit of scanOrNothing(pattern, base)) {
      const abs = path.join(base, hit)
      const real = toRealPath(abs)
      if (!atOrUnder(real, home)) continue
      // A hit that IS a wall, or lies inside one, was matched, not named:
      // `read: ['*']` in a root project bound `.git` and `.vx`, and
      // `packages/*` a nested project its key excludes (B-1). A grant that
      // names a wall never reaches this loop and stays.
      if (walls.some((w) => atOrUnder(real, w))) continue
      // A write hit that HOLDS a wall would bind it writable: `.*` in a root
      // project matched `.vx`, which holds the cache. A read hit is punched
      // around it instead (`punchWalls`).
      if (unmatched !== undefined && walls.some((w) => atOrUnder(w, real))) continue
      // A file `<glob>/**` holds nothing to read (`collapsed` above).
      if (whole && read && !isDir(abs)) continue
      hits++
      // A glob matches exactly what it says on both platforms (M,
      // 2026-12-11): `src/*` over `src/sub` gives the folder's entry, never
      // what is inside, as seatbelt's exact regex does. Bound, the hit was
      // the whole folder, and `inputs: ['src/*']` beside it keyed none of
      // what the task read there. `src/**` names the contents.
      if (!whole && isDir(abs)) {
        entries?.push(abs)
        folders++
        continue
      }
      out.push(abs)
    }
    if (hits === 0) unmatched?.push(spelled)
    else if (folders === hits) foldersOnly?.push(p)
  }
  return out
}

/**
 * A glob's hits under `base`, or none when `base` does not exist yet:
 * `Bun.Glob` throws ENOENT there, and a cache not yet populated on a fresh
 * runner (`~/.cache/x/y/*`) failed its task with the raw errno and no word
 * of the grant (B-6). A missing base matches nothing, as an empty one does.
 */
function scanOrNothing(pattern: string, base: string): Iterable<string> {
  const glob = new Bun.Glob(scannable(pattern))
  try {
    // Materialised here: the throw comes from the first step, not the call.
    const hits = [...glob.scanSync({ cwd: base, onlyFiles: false, dot: true })]
    // It lists no device: those of the folder itself are matched here.
    if (atOrUnder(base, '/dev'))
      for (const name of readdirSync(base))
        if (!hits.includes(name) && glob.match(name)) hits.push(name)
    return hits
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return []
    throw err
  }
}

/**
 * The write globs that matched nothing at the start (Linux): the ones a
 * write may still land under, in the sandbox's scratch, returned; the ones
 * a read-only mount or the host's root holds, reported once each
 * (`writeGrantMatchedNothing`). `anchors` are the deny anchors the scratch
 * is made of; `within`, the task's directory, which the report spells from.
 */
export function pendingWriteGrants(
  config: Pick<ResolvedSandboxConfig, 'pendingWrites'>,
  fs: {
    readonly allowRead?: readonly string[] | undefined
    readonly allowWrite?: readonly string[] | undefined
  },
  anchors: readonly string[],
  within: string,
): string[] {
  const { scratch, mountless } = scratchWrites(config.pendingWrites ?? [], fs, anchors)
  for (const grant of mountless) writeGrantMatchedNothing(grant, within)
  return scratch
}

/** Grants already reported — once per process, not per spawn. */
const warnedEmptyWriteGrant = new Set<string>()

/**
 * A write grant that mounted nothing, said once, before the task dies on
 * it. The remedy is the directory, which is what the grant would have been
 * widened to anyway had it named a file — and it is named with
 * `grantPrefix`, the shared wildcard-free head, NOT the scan's anchor
 * above: that anchor is one component higher (`dirname` of the head, so
 * the relative pattern keeps its wildcard component), and printing it
 * would tell the user to grant the PARENT of the directory they meant.
 */
function writeGrantMatchedNothing(grant: string, within: string): void {
  if (warnedEmptyWriteGrant.has(grant)) return
  warnedEmptyWriteGrant.add(grant)
  // As a committed config spells them (B-97): the absolute path held only
  // on the machine that printed it, as in `outsideWritesHint`.
  const dir = grantSpelled(grantPrefix(grant), within)
  notify({
    kind: 'line',
    tone: 'warn',
    text:
      `[vx] sandbox: the write grant ${jsString(grantSpelled(grant, within))} matches nothing ` +
      `yet, and a read grant mounts its directory read-only, so a file the task creates under ` +
      `it will fail with "Read-only file system". A bind mount covers what exists when the ` +
      `task starts — grant the directory instead: ` +
      `\`allow: { write: [${jsString(dir === '.' ? '.' : `${dir}/`)}] }\`\n`,
  })
}

/**
 * A write glob that matched only folders, said once: a glob gives a folder
 * as its entry, so the task's first write inside fails with a bare
 * `Read-only file system` or `Operation not permitted`. pnpm 12's old
 * lock directory grant, a glob ending in a slash, is this shape.
 */
function writeGlobGivesFolders(grant: string, within: string): void {
  if (warnedFolderWriteGlob.has(grant)) return
  warnedFolderWriteGlob.add(grant)
  const spelled = grantSpelled(grant, within)
  notify({
    kind: 'line',
    tone: 'warn',
    text:
      `[vx] sandbox: the write grant ${jsString(spelled)} matches only folders as the task ` +
      `starts, and a glob gives a folder, not what is inside it, so a write inside one is refused. ` +
      `For their contents: \`allow: { write: [${jsString(`${spelled.replace(/\/+$/, '')}/**`)}] }\`\n`,
  })
}

const warnedFolderWriteGlob = new Set<string>()

/** An absolute grant path as a config spells it: from `within`, from `~`, or whole. */
function grantSpelled(p: string, within: string): string {
  const real = toRealPath(within)
  if (atOrUnder(p, real)) return path.relative(real, p) || '.'
  return homeSpelling(p) ?? p
}

/**
 * The declared outputs no `allow.write` grant covers, as declared: a task
 * whose outputs lie outside its write grants is refused before it runs
 * (M 2026-12-13), as one whose inputs lie outside its read grants is. An
 * output is judged by its literal head (`dist` for `dist/**\/*.js`): a
 * grant at or above it covers it, as does a glob grant spelled as the
 * output is, or one matching a literal output. From the config as
 * written, so it says the same on every machine.
 */
export function outputsOutsideWrites(
  write: readonly string[],
  outputs: readonly { readonly base: string; readonly globs: readonly string[] }[],
  projectDir: string,
): { shown: string; grant: string }[] {
  const resolve = (base: string, p: string): string =>
    p.startsWith('~')
      ? path.join(os.homedir(), p.slice(1))
      : path.resolve(base, p.endsWith('/') ? p.slice(0, -1) : p)
  const grants = write.flatMap(grantAlternatives).map((g) => resolve(projectDir, g))
  const headOf = (abs: string): string => {
    const at = wildcardAt(abs)
    return at === -1 ? abs : abs.slice(0, abs.lastIndexOf(path.sep, at)) || path.sep
  }
  // Judged as spelled and through links: `write: ['build/']` covers
  // `dist/**` over `dist -> build`, and `out.txt` covers `build/out.txt`.
  const spellings = (abs: string): string[] => {
    const real = throughLinks(abs)
    return real === abs ? [abs] : [abs, real]
  }
  const literals = grants.filter((g) => wildcardAt(g) === -1).flatMap(spellings)
  const covered = (abs: string): boolean => {
    const literal = wildcardAt(abs) === -1
    const head = headOf(abs)
    if (spellings(head).some((at) => literals.some((g) => atOrUnder(at, g)))) return true
    return grants.some((g) => {
      if (wildcardAt(g) === -1) return false
      if (literal) return globOf(g).match(abs)
      // Glob against glob: a doubt lets it through, never refuses it, so a
      // grant reaches as far as its literal head (`dist/**/*.js` covers
      // `dist/a/*.js`).
      return atOrUnder(head, headOf(g))
    })
  }
  // The grant to suggest: the output's folder (`dist/`), or the output
  // itself where it has none below the project.
  const grantFor = (o: string): string => {
    const at = wildcardAt(o)
    if (at === -1) return o
    const slash = o.lastIndexOf('/', at)
    return slash <= 0 ? o : `${o.slice(0, slash)}/`
  }
  const out: { shown: string; grant: string }[] = []
  for (const { base, globs } of outputs)
    for (const o of globs) {
      if (o.startsWith('!')) continue
      const missed = braceAlternatives(o).filter((alt) => !covered(resolve(base, alt)))
      if (missed.length === 0) continue
      const spell = (g: string): string =>
        base === projectDir
          ? g
          : (path.relative(projectDir, resolve(base, g)) || '.') + (g.endsWith('/') ? '/' : '')
      // Cut inside its braces, `{dist/**,types/**}` gave the grant `{dist/`:
      // there each alternative is named on its own.
      const grant = grantFor(spell(o))
      const cut = grant.split('{').length !== grant.split('}').length
      for (const g of cut ? missed : [o]) out.push({ shown: spell(g), grant: grantFor(spell(g)) })
    }
  return out
}

/**
 * The folders whose files a task's inputs glob whole (`src/**`, no
 * negation inside), holding refused inputs: the grant to suggest in their
 * place. Granting each file listed 31 of them, and the next new source file
 * failed the run again. Keyed by the folder, each with the refused files
 * under it; a file no such glob names stays out. A file in a nested
 * project is keyed by that project's folder.
 */
export function inputFolders(
  unseen: readonly string[],
  inputs: readonly { readonly base: string; readonly globs: readonly string[] }[],
  /**
   * The task's project: its own `**` names the project whole (`.`); a
   * workspace glob over the root still names no folder.
   */
  projectDir?: string,
  /**
   * The projects nested in it, walled from a grant above them: a negation taking
   * one back whole (`!src/fixtures/app/**`, as `vx lock` asks) hides
   * nothing a folder grant would show.
   */
  nested: readonly string[] = [],
): Map<string, string[]> {
  // Each head names the folder over a file, if one: a literal one itself,
  // one with a segment wildcard (`packages/*/src`) the ancestor it matches.
  const heads: ((f: string) => string | undefined)[] = []
  for (const { base, globs } of inputs) {
    const negated = globs
      .filter((g) => g.startsWith('!'))
      .map((g) => path.resolve(base, g.slice(1)))
      .filter((n) => !nested.some((d) => n === d || n === `${d}${path.sep}**`))
    for (const g of globs) {
      // `**` alone is `./**`.
      const m = /^(.+?)\/\*\*(?:\/\*)?$/.exec(/^\*\*(?:\/\*)?$/.test(g) ? `./${g}` : g)
      if (m === null || m[1]!.startsWith('!')) continue
      const head = path.resolve(base, m[1]!)
      // The base itself (`./**`) is a folder to name only as the project:
      // a grant per file failed the next run on the next new file. The
      // workspace root is no grant a project's task may take.
      if (head === base) {
        if (base !== projectDir || negated.length > 0) continue
        heads.push((f) => (atOrUnder(f, head) && f !== head ? head : undefined))
        continue
      }
      if (wildcardAt(head) === -1) {
        if (negated.some((n) => atOrUnder(n, head) || atOrUnder(head, n))) {
          // `!packages/*/dist/**` takes a part of each project: its folder is
          // still the grant, where one per file was a line of 69,000 characters
          // that failed again on the next new file.
          const whole = negated.map((n) => globOf(n.replace(/\/\*\*$/, '')))
          const back = globs.map((n) => path.resolve(base, n.slice(1)).replace(/\/\*\*$/, ''))
          const parts = nested.filter(
            (d) => atOrUnder(d, head) && !back.includes(d) && !whole.some((n) => n.match(d)),
          )
          heads.push((f) => parts.find((d) => atOrUnder(f, d) && f !== d))
          continue
        }
        heads.push((f) => (atOrUnder(f, head) && f !== head ? head : undefined))
        continue
      }
      // Segment wildcards only, and no negation to weigh against them.
      if (
        negated.length > 0 ||
        /\*\*|[[{\\]/.test(m[1]!) ||
        !atOrUnder(head.slice(0, wildcardAt(head)), base)
      )
        continue
      const glob = globOf(head)
      const depth = head.split(path.sep).length
      heads.push((f) => {
        const parts = f.split(path.sep)
        if (parts.length <= depth) return undefined
        const at = parts.slice(0, depth).join(path.sep)
        return glob.match(at) ? at : undefined
      })
    }
  }
  const out = new Map<string, string[]>()
  const walls = nested.map(toRealPath)
  const realHeads = new Map<string, string>()
  for (const f of unseen) {
    // The shallowest: one grant for the folder a glob names.
    const head = heads
      .map((h) => h(f))
      .filter((h): h is string => h !== undefined)
      .sort((a, b) => a.length - b.length)[0]
    if (head === undefined) continue
    // A grant stops at a nested project's wall: name the project's own
    // folder, or `packages` is suggested again on every run.
    // Asked as real paths: the refused files are (keyedOutsideGrants).
    const real = realHeads.get(head) ?? toRealPath(head)
    realHeads.set(head, real)
    const wall = walls
      .filter((d) => d !== real && atOrUnder(d, real) && atOrUnder(f, d))
      .sort((a, b) => b.length - a.length)[0]
    const at = wall ?? head
    out.set(at, [...(out.get(at) ?? []), f])
  }
  return out
}
