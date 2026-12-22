// Path helpers the sandbox modules share: canonical forms (the policy
// matches real paths), the task-relative absolutizer the strace pass uses,
// and the prefix test.

import { readlinkSync, realpathSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { braceAlternatives, executablePath, lstatOrAbsent, taskShell } from '../util/index.js'

/**
 * The wildcard alphabet of a GRANT — what decides whether a declared read or
 * write path is scanned for its matches or mounted as the path it names.
 * Deliberately smaller than `BUN_GLOB_WILDCARDS` (util/paths.ts, `Bun.Glob`'s
 * own set), which also counts `{}`: a grant's braces are expanded before
 * (`grantAlternatives`), so `write: ['g/{a,b}.txt']` arrives as two
 * LITERALS, each gets a placeholder file and is widened to its directory
 * like any other file-shaped grant — measured ok, and pinned in
 * `tests/sandbox-lifecycle.unsafe.test.ts`. A brace that reaches here was
 * escaped and names itself. Counting it would move such a grant into the
 * scan, which finds nothing before the task has written, and turn a
 * working grant into `Read-only file system`. The two
 * predicates answer different questions: whether a declaration must be
 * MATCHED against other declarations (495; `GLOB_WILDCARDS`), and whether a
 * grant can be mounted (here).
 * Item 577 gave each question one spelling.
 */
export const MOUNT_WILDCARDS = /[*?[\]]/

/**
 * The grants one declared grant stands for: its braces expanded as a task
 * glob's are (`braceAlternatives`), and in one that names a path, each
 * escaped brace or comma read as itself. Kept as written, `read:
 * ['c{a,b}']` named a literal `c{a,b}` no project holds and granted
 * nothing, with no word; and the Linux sandbox drops a grant holding a
 * backslash, so `c\{a,b\}` was refused. A pattern keeps its escapes for
 * the scan, which reads a bare brace as alternation.
 */
export function grantAlternatives(grant: string): string[] {
  return braceAlternatives(grant).map((g) =>
    isMountableLiteral(g)
      ? g.replace(/\\(.)/g, (escaped, c: string) => ('{},'.includes(c) ? c : escaped))
      : // `src/*/` is `src/*/**`, as a task glob reads it: resolved, the
        // slash went and the grant gave the file `src/a.txt`, which inputs
        // `src/*/` do not key.
        // `**/` is already everything below: `**`, not `**/**`.
        g.endsWith('/')
        ? g.endsWith('**/')
          ? g.slice(0, -1)
          : `${g}**`
        : g,
  )
}

/**
 * Linux: `dir` is under `/dev`, which the sandbox mounts afresh after
 * every bind (SRT's `--dev /dev`, which also skips any grant there), so a
 * project there is gone from the task's view and bwrap fails to remount
 * it. No grant can bring it back, and no deny is needed to hide it.
 */
export function replacedBySandbox(dir: string): boolean {
  return process.platform === 'linux' && atOrUnder(dir, '/dev')
}

/**
 * Why no sandboxed task can run with its project at `dir` (its real path),
 * or null: `why` names the cause, `rest` what follows and the fix. A run
 * refuses each such task; the doctor says the sandbox is unavailable there.
 */
export function unmountable(dir: string): { why: string; rest: string } | null {
  const rename = ' — rename the directory, or run the task without exec.sandbox'
  // Linux mounts each path by name; macOS reads one as a pattern.
  if (process.platform !== 'linux' && /[[\]*?]/.test(dir))
    return {
      why: 'holds [, ], * or ?, which the macOS sandbox reads as a pattern, not a name',
      rest: rename,
    }
  // The runtime reports a refused touch one line per record: a path holding
  // a line break arrived split, and an undeclared write to the project's own
  // file was judged as outside it, with the wrong hint.
  if (/[\n\r]/.test(dir))
    return {
      why: "holds a line break, which the sandbox runtime's reports cannot carry",
      rest: `, so a refused touch is misreported${rename}`,
    }
  // Bun's realpath throws ENOENT on a path holding a backslash, and SRT
  // mounts no path it cannot resolve: the task saw no project and ran in
  // $HOME.
  if (process.platform === 'linux' && dir.includes('\\'))
    return {
      why: 'holds a backslash, which the Linux sandbox cannot resolve',
      rest: `, so it mounts none of the project${rename}`,
    }
  // Asked here, not left to bwrap: its "Can't remount" reads as a mount
  // race, so the task ran twice and failed with no word of the cause.
  if (replacedBySandbox(dir))
    return {
      why: 'is under /dev, which the Linux sandbox replaces with its own',
      rest: ', so it mounts none of the project — move the workspace out of /dev, or run the task without exec.sandbox',
    }
  return null
}

/**
 * Directories whose names hold a wildcard and are names, not patterns: a
 * sandboxed project under `packages/[legacy]/` (its own and the
 * workspace's, both spellings). A grant spelled under one is read from past
 * it, so `[legacy]` is never a class of six letters. Added once per run by
 * `sandboxRequestFor`; never removed (a set of names, not state).
 */
const nameDirs = new Set<string>()

/** Record `dir` as a name `wildcardAt` reads past (Linux: the sandbox mounts it by name). */
export function nameDir(dir: string): void {
  if (MOUNT_WILDCARDS.test(dir)) nameDirs.add(dir.endsWith(path.sep) ? dir.slice(0, -1) : dir)
}

/** The longest named directory `p` is at or under, or ''. */
export function namedHead(p: string): string {
  let head = ''
  for (const d of nameDirs) if (d.length > head.length && atOrUnder(p, d)) head = d
  return head
}

/** The index of a grant's first wildcard past any named directory (`nameDir`), or -1. */
export function wildcardAt(grant: string): number {
  if (!MOUNT_WILDCARDS.test(grant)) return -1
  const head = namedHead(grant)
  const at = grant.slice(head.length).search(MOUNT_WILDCARDS)
  return at === -1 ? -1 : head.length + at
}

/**
 * An absolute pattern as `Bun.Glob` must read it: a named directory's
 * wildcards escaped, so `packages/[legacy]/*.log` matches in `[legacy]`.
 */
export function globOf(pattern: string): Bun.Glob {
  const head = namedHead(pattern)
  return new Bun.Glob(
    head === '' ? pattern : head.replace(/[*?[\]{}\\]/g, '\\$&') + pattern.slice(head.length),
  )
}

/**
 * True when a literal grant names a directory: `dist/`, and `dist/.` or
 * `dist/..`, whose last segment is one. Joined, `dist/.` lost the `/.` and
 * was bound as an empty file the task's own `mkdir dist` met.
 */
export function namesDirectory(grant: string): boolean {
  return /(?:^|\/)\.{0,2}$/.test(grant)
}

/** True when a grant names one path the sandbox can mount, rather than a pattern to scan. */
export function isMountableLiteral(grant: string): boolean {
  return wildcardAt(grant) === -1
}

/**
 * The one path a grant names, or undefined for a pattern. A grant whose
 * only brackets are escaped (`out/\[id\]`) names `out/[id]` as surely as a
 * literal does, though it is still scanned and matched as a glob.
 */
export function namedPath(grant: string): string | undefined {
  if (isMountableLiteral(grant)) return grant
  const escaped = /\\([[\]])/g
  return isMountableLiteral(grant.replace(escaped, '')) ? grant.replace(escaped, '$1') : undefined
}

/**
 * Canonicalize a path with realpath, tolerating paths that don't exist
 * yet: resolve the longest existing ancestor and re-append the rest.
 *
 * Why: the sandbox policy matches on canonical paths (macOS seatbelt
 * evaluates real vnode paths), and SRT's own normalization refuses to
 * canonicalize bare symlinked roots like `/tmp` → `/private/tmp` (its
 * boundary check only whitelists `/tmp/<child>` forms). Without this,
 * `allowWrite: ['/tmp']` silently never matches on macOS.
 */
export function toRealPath(p: string): string {
  try {
    return realpathSync(p)
  } catch {
    const parent = path.dirname(p)
    if (parent === p) return p
    return path.join(toRealPath(parent), path.basename(p))
  }
}

/**
 * `toRealPath` for one judgement of a finished task's records, each path
 * resolved once: the files are still while they are read. A 40 s test
 * shard's trace held thousands of records under few directories, and one
 * realpath each held vx's loop 2.6 s; on a busy 4-core CI worker that
 * passed the relay's 6 s silence and lost the worker (CI run 46013136782).
 */
export function realPathOnce(throughDangling = true): (p: string) => string {
  const known = new Map<string, string>()
  // Paths that are not there: nothing below one is a link.
  const absent = new Set<string>()
  const real = (p: string, hops = 0): string => {
    let r = known.get(p)
    if (r !== undefined) return r
    const parent = path.dirname(p)
    if (parent === p) r = p
    else {
      // By its folder, which thousands of missing files share: a realpath
      // walks every folder of a path, and a miss walked them all again.
      const above = real(parent, hops)
      const st = absent.has(parent) ? undefined : lstatHere(p)
      if (st === undefined) {
        absent.add(p)
        r = path.join(above, path.basename(p))
      } else if (process.platform === 'linux' && !st.isSymbolicLink())
        r = path.join(above, path.basename(p))
      else {
        try {
          r = realpathSync(p)
        } catch {
          // A dangling link: a write through it creates its target, where it
          // is judged. Kept as the link, `esc -> /tmp/x` was a write in the
          // project, and the fix granted `esc`, which a lock refuses.
          const link = throughDangling && hops < 40 ? readlinkOrNull(p) : null
          r =
            link !== null
              ? real(path.resolve(parent, link), hops + 1)
              : path.join(above, path.basename(p))
        }
      }
    }
    known.set(p, r)
    return r
  }
  return real
}

/** `p` itself; nothing for one that is not there or may not be looked at. */
function lstatHere(p: string): ReturnType<typeof lstatOrAbsent> {
  try {
    return lstatOrAbsent(p)
  } catch {
    return undefined
  }
}

function readlinkOrNull(p: string): string | null {
  try {
    return readlinkSync(p)
  } catch {
    // quiet: not a link (absent, or a plain file under a missing directory).
    return null
  }
}

export function absolutize(p: string, cwd?: string): string {
  if (path.isAbsolute(p)) return p
  return path.resolve(cwd ?? process.cwd(), p)
}

/**
 * `p` is `dir` or below it, by path: a sibling sharing `dir`'s name prefix
 * is not, and `/` already ends in the separator.
 */
export function atOrUnder(p: string, dir: string): boolean {
  return p === dir || p.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep)
}

export function isUnderAny(abs: string, allow: Set<string>): boolean {
  // By the path's own folders: a big workspace has thousands of grants and outputs.
  for (let at = abs; ; at = path.dirname(at)) {
    if (allow.has(at)) return true
    if (at === path.dirname(at)) return false
  }
}

/**
 * Linux: does a mount of one of `grants` hold `abs`? A grant above a
 * denied directory that holds `abs` is wiped by that deny's tmpfs, which
 * SRT lays after it and re-binds only what lies at or under it:
 * `write: ['~/']` over a workspace in home binds nothing inside the
 * workspace.
 */
export function heldBy(abs: string, grants: Iterable<string>, denies: readonly string[]): boolean {
  for (const g of grants) {
    if (!atOrUnder(abs, g)) continue
    if (!denies.some((d) => d !== g && atOrUnder(d, g) && atOrUnder(abs, d))) return true
  }
  return false
}

export function unique(arr: readonly string[]): string[] {
  return [...new Set(arr)]
}

/** `allow.localBinding` grants loopback: `true`, or a non-empty port list. */
export function localBindingOn(c: { localBinding?: boolean | readonly number[] }): boolean {
  return c.localBinding === true || (Array.isArray(c.localBinding) && c.localBinding.length > 0)
}

/**
 * The host loopback ports a `network` list names (`localhost:4173`,
 * `127.0.0.1:4173`, `[::1]:4173`): a client reaches them directly, never
 * through the proxy (`NO_PROXY`, and every browser skips a proxy for
 * loopback), so on Linux each is relayed into the task's namespace.
 */
export function loopbackPorts(network: true | readonly string[] | undefined): number[] {
  if (!Array.isArray(network)) return []
  const ports = new Set<number>()
  for (const d of network) {
    const m = /^(?:localhost|127\.0\.0\.1|\[::1\]):(\d{1,5})$/i.exec(d)
    if (m !== null) ports.add(Number(m[1]))
  }
  return [...ports]
}

/**
 * Whether a sandboxed task may read `file`: it lies under no denial (the
 * rest of the host is mounted read-only), or under a read grant, a write
 * grant or a baseline read, and so does every link on its way, judged
 * where the link lies. A path no grant holds under a denial is not there
 * inside the sandbox, which the shell reports as "not found": a PATH
 * search is a stat, which the trace does not stop on.
 */
export function sandboxReads(sandbox: SandboxView, file: string): boolean {
  const reads = readsOf(sandbox)
  // `../.venv/bin/python` links to the host's python, which any task
  // reads, but the root's `.venv` holding the link was hidden, and the
  // verdict blamed the binary's missing `#!` line. A folder link on the
  // way (`tools -> /opt/tools`) is judged the same.
  const at = throughLinks(file, reads)
  return at !== undefined && reads(at)
}

/** `file` with its links followed, each asked for by where it lies; undefined at one `passes` stops, or one unread. */
function throughLinks(file: string, passes: (link: string) => boolean): string | undefined {
  let rest = path.resolve(file).split(path.sep).filter(Boolean)
  let at: string = path.sep
  for (let hops = 0; rest.length > 0;) {
    const next = path.join(at, rest.shift()!)
    if (lstatOrAbsent(next)?.isSymbolicLink() !== true) {
      at = next
      continue
    }
    if (!passes(next) || ++hops > 40) return undefined
    let target: string
    try {
      target = readlinkSync(next)
    } catch {
      return undefined
    }
    rest = [...path.resolve(at, target).split(path.sep).filter(Boolean), ...rest]
    at = path.sep
  }
  return at
}

/** What `sandboxReads` reads of a sandbox. */
interface SandboxView {
  readonly baseAllowRead: readonly string[]
  readonly baseDenyRead: readonly string[]
  readonly config: {
    readonly allowRead: readonly string[]
    readonly allowWrite: readonly string[]
    /** Denies the whole host, not only `baseDenyRead`: only a grant reads. */
    readonly hermetic?: boolean
    /** The links a grant spelled through, laid where they lie (`readLinkSpellings`). */
    readonly linkedReads?: readonly { readonly at: string }[]
  }
}

/** The programs a script may name that a hermetic task has without a grant. */
function hermeticPrograms(): string[] {
  const out = ['/bin/sh']
  for (const find of [taskShell, () => executablePath('env'), () => executablePath('bash')]) {
    try {
      out.push(find())
    } catch {
      // This machine has none, so no task does.
    }
  }
  return out
}

/** A sandbox's read test on canonical paths, its grants resolved once (the verdict asks often). */
const readers = new WeakMap<SandboxView, (at: string) => boolean>()
function readsOf(sandbox: SandboxView): (at: string) => boolean {
  let reads = readers.get(sandbox)
  if (reads === undefined) {
    const grants = [
      ...sandbox.baseAllowRead,
      ...sandbox.config.allowRead,
      ...sandbox.config.allowWrite,
    ].map(toRealPath)
    const denied = sandbox.baseDenyRead.map(toRealPath)
    const hermetic = sandbox.config.hermetic === true
    const laid = new Set(
      (sandbox.config.linkedReads ?? []).map((l) =>
        path.join(toRealPath(path.dirname(l.at)), path.basename(l.at)),
      ),
    )
    for (const program of hermetic ? hermeticPrograms() : []) {
      const real = throughLinks(program, (link) => laid.add(link) !== undefined)
      if (real !== undefined) laid.add(real)
    }
    reads = (at) =>
      (!hermetic && !denied.some((d) => atOrUnder(at, d))) ||
      laid.has(at) ||
      grants.some((g) => atOrUnder(at, g))
    readers.set(sandbox, reads)
  }
  return reads
}

// A denial in a credential store the sandbox walls (not a file by its
// name: a `.env` is a normal file, M 2026-12-11) is never turned into a grant: an agent
// applies the fix as given, so a dependency probing ~/.ssh would get
// its grant suggested and applied (Security, 2026-10-12). The stores are
// the ones the sandbox denies: a hand copy here missed half of them.
// `stores` is listed once a fix: listed per violation, 40,000 refused
// writes held vx's loop 1.4 s, past half a DTE worker's 6 s silence.
export function isCredential(abs: string, stores: readonly string[]): boolean {
  return stores.some((d) => abs === d || abs.startsWith(d + path.sep))
}

/**
 * A path as a JS string literal a config can take: a quote or a backslash
 * in it is escaped, so the escape in a key entry `\!cfg` survives being pasted.
 */
export const jsString = (p: string): string =>
  p.includes("'") ? JSON.stringify(p) : `'${p.replaceAll('\\', '\\\\')}'`

let homeSeen: string | undefined
let homeReal = ''

/**
 * Home as a real path, resolved once while it stays the same: a fix line
 * spelled each of a task's 20,000 hidden reads under home with a realpath
 * of home, 45% of its 210 ms.
 */
function realHome(): string {
  const home = os.homedir()
  if (home !== homeSeen) {
    homeSeen = home
    homeReal = toRealPath(home)
  }
  return homeReal
}

/**
 * A real path under home as a committed config spells it, `~` or `~/…`;
 * undefined outside home. Never for a home at the filesystem root: Docker
 * sets `HOME=/` for a user with no passwd entry, and every path was then
 * "in home", `/opt/x` spelled `~opt/`.
 */
export function homeSpelling(abs: string): string | undefined {
  const home = realHome()
  if (home === path.parse(home).root) return undefined
  if (abs === home) return '~'
  return abs.startsWith(home + path.sep) ? `~/${abs.slice(home.length + 1)}` : undefined
}
