// macOS: what vx adds to SRT's seatbelt profile for a task: grants spelled
// as seatbelt reads them, the profile rules a task's config asks for, and
// the walls a glob grant stops at.

import path from 'node:path'
import { lstatSync } from 'node:fs'
import type { TaskSandboxConfig } from './binds.js'
import { sandboxHost } from '@vzn/vx'
import type { ResolvedSandboxConfig } from '@vzn/vx'

const {
  notify,
  UserError,
  atOrUnder,
  localBindingOn,
  loopbackPorts,
  wildcardAt,
  namedPath,
  toRealPath,
  unique,
} = sandboxHost

/**
 * macOS: a grant's escaped bracket as seatbelt's SRT can read it. vx hands
 * it the pattern, and SRT compiles any spelling holding `[` as a regex in
 * which a backslash is a literal one, so `pages/\[id\].tsx` matched no
 * file and the route could not be granted. `[[]` is a class of one `[`; a
 * lone `]` is plain text (B-65). A deny path is a real directory, never a
 * pattern: a nested project's wall under `[legacy]/` compiled as a class,
 * matched nothing, and the root task read it. So is each of `names`, the
 * baseline reads: a linked dependency under `packages/[legacy]/` was a
 * class too, and as an exact regex even `[[]` grants the directory's entry
 * and none of its files, so its subtree is granted beside it (a trailing
 * `/**` is stripped before the compile). A task's read grant whose only
 * brackets are escaped names one path too, and Linux binds it whole, so
 * it gets the same subtree: `out/\[id\]` read `out/[id]` and none of it.
 *
 * A `*` or `?` meant as itself (escaped in a grant, or in a baseline's
 * name) has no spelling: SRT's rewrite of each runs inside a class too,
 * and a backslash compiles as a literal one, so `a\*.txt` granted
 * `a\bc.txt` and never `a*.txt`. Left out and said once, as on Linux
 * (`bindableReads`).
 */
export function seatbeltBrackets(
  config: TaskSandboxConfig | undefined,
  names: readonly string[] = [],
): TaskSandboxConfig | undefined {
  const fs = config?.filesystem
  if (fs === undefined) return config
  const literal = (p: string): string => p.replaceAll('\\[', '[[]').replaceAll('\\]', ']')
  const bracketed = new Set(names.filter((n) => /[[\]]/.test(n)))
  const baseline = new Set(names)
  const read = (p: string): string[] => {
    if (!seatbeltSpells(p, 'read', baseline.has(p))) return []
    const name = bracketed.has(p) ? p : /\\[[\]]/.test(p) ? namedPath(p) : undefined
    if (name === undefined) return [patternOnly(literal(p))]
    const at = name.replaceAll('[', '[[]')
    return [at, `${at}/**/*`]
  }
  const writes = fs.allowWrite
    .filter((p) => seatbeltSpells(p, 'write', false))
    .map((p) => patternOnly(literal(p)))
  return {
    ...config,
    filesystem: {
      ...fs,
      denyRead: fs.denyRead.map((p) => p.replaceAll('[', '[[]')),
      allowWrite: fs.allowWrite
        .filter((p) => seatbeltSpells(p, 'write', false))
        .map((p) => patternOnly(literal(p))),
      ...(fs.allowRead !== undefined
        ? { allowRead: [...new Set([...fs.allowRead.flatMap(read), ...writes])] }
        : {}),
    },
  }
}

/**
 * A grant's pattern and nothing else. SRT (0.0.81) also reads an allow
 * entry holding a bracket as the name it spells wherever that is on disk,
 * so the class `pages/[id].tsx` (`i` or `d`) granted a file named
 * `[id].tsx` too. Each class takes its last member again, the same class,
 * until the name the spelling makes is not on disk.
 */
function patternOnly(grant: string): string {
  if (!grant.includes('[')) return grant
  let out = grant
  for (let n = 1; n <= 8 && namedOnDisk(out); n++) {
    out = grant.replace(/\[([^\]]+)\]/g, (_, c: string) => `[${c}${c.at(-1)!.repeat(n)}]`)
  }
  return out
}

/** Whether a component holding a bracket names something on disk, as SRT probes it. */
function namedOnDisk(spelling: string): boolean {
  const parts = spelling.split('/')
  for (let i = 1; i <= parts.length; i++) {
    if (!/[[\]]/.test(parts[i - 1]!)) continue
    try {
      lstatSync(parts.slice(0, i).join('/') || '/')
      return true
    } catch {
      // not there: this component is only a pattern
    }
  }
  return false
}

/** A `*` or `?` behind an odd run of backslashes: the grant means the character. */
const ESCAPED_WILDCARD = /(?:^|[^\\])(?:\\\\)*\\[*?]/

const warnedUnspellable = new Set<string>()

/**
 * A class opened by `[!` or `[^`. A task's glob and its inputs read it as
 * "any character but these"; SRT has no negation and reads the `!` or `^`
 * as a member, so `src/[!_]*` granted `src/!x` and `src/_private.ts`, which
 * inputs `src/[!_]*` do not key, and never `src/index.ts`.
 */
const NEGATED_CLASS = /(?:^|[^\\])(?:\\\\)*\[[!^][^\]]*\]/

/** Whether seatbelt's SRT can take `grant` as written; said once when not. */
function seatbeltSpells(grant: string, kind: 'read' | 'write', name: boolean): boolean {
  const negated = name ? null : NEGATED_CLASS.exec(grant)
  if (negated !== null) {
    if (!warnedUnspellable.has(`${kind} ${grant}`)) {
      warnedUnspellable.add(`${kind} ${grant}`)
      const at = grant.indexOf('[', negated.index)
      notify({
        kind: 'line',
        tone: 'warn',
        text:
          `[vx] sandbox: the ${kind} grant ${grant} holds the negated class ` +
          `${grant.slice(at, grant.indexOf(']', at) + 1)}, which the macOS sandbox cannot ` +
          `spell, so it is not granted. List what it should match, or grant the directory ` +
          `above it: ${grant.slice(0, grant.lastIndexOf(path.sep, at) + 1)}\n`,
      })
    }
    return false
  }
  const m = name ? /[*?]/.exec(grant) : ESCAPED_WILDCARD.exec(grant)
  if (m === null) return true
  const at = name ? m.index : m.index + m[0].length - 2
  if (!warnedUnspellable.has(`${kind} ${grant}`)) {
    warnedUnspellable.add(`${kind} ${grant}`)
    notify({
      kind: 'line',
      tone: 'warn',
      text:
        `[vx] sandbox: the ${kind} grant ${grant} names a literal ${grant[at + (name ? 0 : 1)]}, ` +
        `which the macOS sandbox reads as a pattern and cannot spell as a name, so it is not ` +
        `granted. Rename it, or grant the directory above it: ` +
        `${grant.slice(0, grant.lastIndexOf(path.sep, at) + 1)}\n`,
    })
  }
  return false
}

/**
 * A token safe to interpolate into a seatbelt profile. The profile travels
 * inside a shell-quoted `sandbox-exec -p '…'` argument, so a value carrying
 * a quote, paren or backslash could rewrite the policy or escape the
 * argument. Refuse rather than escape — every real info type is a plain
 * dotted name.
 */
function sbplToken(value: string, field: string): string {
  if (!/^[A-Za-z0-9._-]+$/.test(value)) {
    throw new UserError(
      `${field}: '${value}' is not a valid name — use only letters, digits, '.', '_' and '-'`,
    )
  }
  return value
}

/**
 * The capabilities that reach the macOS profile as rules rather than
 * through SRT's config.
 *
 * `systemInfo` has no SRT field at any level. The rest DO have fields,
 * but SRT reads `network.allowLocalBinding` / `allowUnixSockets` /
 * `allowMachLookup` / `enableWeakerNetworkIsolation` off the config given to `initialize()` and never off
 * the per-call one (`sandbox-manager.js` getters, 0.0.75 and 0.0.76) — so a per-task
 * grant passed there is silently dropped. vx is per-task by definition,
 * so it emits them itself. The rule text mirrors SRT's own.
 */
export function macProfileRules(c: ResolvedSandboxConfig): string[] {
  const rules: string[] = []
  // A name is an info type to one caller and a sysctl to another (Bun
  // reads `hw.optional.neon` with sysctl-read), so it grants both.
  for (const t of c.systemInfo ?? []) {
    const name = sbplToken(t, 'allow.systemInfo')
    rules.push(`(allow system-info (info-type "${name}"))`)
    rules.push(`(allow sysctl-read (sysctl-name "${name}"))`)
  }
  if (localBindingOn(c)) {
    // `*:*`, not `localhost:*`: a dual-stack socket bound to 127.0.0.1 is
    // ::ffff:127.0.0.1 in the kernel, which seatbelt's `localhost` does
    // not match. bind and inbound carry no remote endpoint, so this is
    // not egress. Egress stays pinned to loopback.
    rules.push('(allow network-bind (local ip "*:*"))')
    rules.push('(allow network-inbound (local ip "*:*"))')
    rules.push('(allow network-outbound (remote ip "localhost:*"))')
  }
  // A loopback port the network list names is dialled directly (the
  // proxy is skipped for loopback), so the profile allows that port alone.
  const ports = loopbackPorts(c.network)
  for (const p of ports) {
    rules.push(`(allow network-outbound (remote ip "localhost:${p}"))`)
  }
  // curl asks configd for the proxy settings before it dials anything, a
  // host the list names or not; refused, the record failed a client that
  // had its answer (exit 0, CI 2026-11-12). A read of settings, no egress.
  const reaches = c.network === true || (c.network !== undefined && c.network.length > 0)
  if (reaches)
    rules.push('(allow mach-lookup (global-name "com.apple.SystemConfiguration.configd"))')
  // Go, pip and Apple's git ask it whether a certificate is good: refused, a
  // granted host was reached and turned down, which passes on Linux.
  if (reaches || c.weakerNetworkIsolation === true) {
    rules.push('(allow mach-lookup (global-name "com.apple.trustd.agent"))')
  }
  if (c.unixSockets === true) {
    rules.push('(allow system-socket (socket-domain AF_UNIX))')
    rules.push('(allow network-bind (local unix-socket (path-regex #"^/")))')
    rules.push('(allow network-outbound (remote unix-socket (path-regex #"^/")))')
  } else if (c.unixSockets !== undefined && c.unixSockets.length > 0) {
    rules.push('(allow system-socket (socket-domain AF_UNIX))')
    for (const sock of c.unixSockets) {
      // Both the declared path and what it resolves to: seatbelt matches the
      // path the kernel sees, and on macOS `/tmp` is a symlink to
      // `/private/tmp` — a grant on the former alone never matches.
      for (const p of unique([
        sbplPath(sock, 'allow.unixSockets'),
        sbplResolvedPath(toRealPath(sock), 'allow.unixSockets'),
      ])) {
        rules.push(`(allow network-bind (local unix-socket (subpath "${p}")))`)
        rules.push(`(allow network-outbound (remote unix-socket (subpath "${p}")))`)
      }
    }
  }
  for (const name of c.machLookup ?? []) {
    rules.push(`(allow mach-lookup ${machService(name, 'allow.machLookup')})`)
  }
  // A service a task offers is for its own processes, which look it up.
  for (const name of c.machRegister ?? []) {
    rules.push(`(allow mach-register mach-lookup ${machService(name, 'allow.machRegister')})`)
  }
  return rules
}

/** A mach service by name, or by how its name starts (`org.example.*`). */
function machService(name: string, field: string): string {
  if (!name.endsWith('*')) return `(global-name "${sbplToken(name, field)}")`
  return `(global-name-regex #"^${sbplToken(name.slice(0, -1), field).replaceAll('.', '\\.')}")`
}

/**
 * A declared path safe to interpolate into a seatbelt profile: what can
 * leave the quoted string or the shell argument (as {@link sbplResolvedPath})
 * and a `..` segment. A space or a non-ASCII letter stays: a `~/` grant
 * expands to a real home, `/Users/Jane Smith` included.
 */
function sbplPath(value: string, field: string): string {
  // eslint-disable-next-line no-control-regex -- the control range is the point
  if (/["'\\\x00-\x1f\x7f]/.test(value) || value.split('/').includes('..')) {
    throw new UserError(
      `${field}: '${value}' is not a valid path — it may hold no quote, backslash, control character or '..'`,
    )
  }
  return value
}

/**
 * The check for a path the FILESYSTEM handed back (`toRealPath` of a
 * declared socket), which the declared check above is wrong for:
 * a real macOS home is `/Users/Jane Smith`, and refusing the space would
 * regress every such layout to close a hole. What can leave the quoted
 * SBPL string, or the single-quoted `sandbox-exec -p '…'` argument it
 * travels in, is exactly a double quote, a backslash, a single quote, or a
 * control character — so only those are refused. Item 478 recorded the
 * hole (a symlink whose TARGET carries a quote went into the profile
 * unchecked, because the check was on the string the user wrote and the
 * interpolation was of the string the kernel resolves); item 582 closed
 * it. Refuse, never escape, as the sibling checkers do.
 */
export function sbplResolvedPath(value: string, field: string): string {
  // eslint-disable-next-line no-control-regex -- the control range is the point
  if (/["'\\\x00-\x1f\x7f]/.test(value)) {
    throw new UserError(
      `${field}: '${value}' (resolved from a symlink) carries a quote, a backslash or a control ` +
        `character, which cannot go into a seatbelt profile; point the link at a plain path`,
    )
  }
  return value
}

/**
 * Add rules to the END of the seatbelt profile SRT generated.
 *
 * SBPL is last-match-wins, so the tail is the only place a rule of ours
 * outranks one of SRT's. Measured 2026-09-05: the same rules injected
 * after the `(deny default …)` header were inert in both directions —
 * SRT's own later clauses won. Filesystem capabilities still go through
 * SRT's config, where they also work on Linux; what arrives here is what
 * SRT's per-call config CANNOT carry.
 *
 * A profile that does not have the expected shape THROWS. Silently
 * running a task without a capability it asked for is worse than not
 * offering the capability.
 */
export function injectProfileRules(wrapped: string, rules: readonly string[]): string {
  const anchor = /sandbox-exec -p '\(version 1\)\n\(deny default[^\n]*\n/.exec(wrapped)
  if (anchor === null) {
    throw new UserError(
      'sandbox: the OS sandbox policy did not have the expected shape, so the ' +
        'capabilities this task declared could not be applied',
    )
  }
  // The profile is a single-quoted shell argument; SRT escapes a literal
  // quote inside it as `'"'"'` (5 chars). The first bare `'` after the
  // header therefore closes the profile.
  let i = anchor.index + anchor[0].length
  for (;;) {
    const q = wrapped.indexOf("'", i)
    if (q === -1) {
      throw new UserError(
        'sandbox: the OS sandbox policy was not quoted as expected, so the ' +
          'capabilities this task declared could not be applied',
      )
    }
    if (wrapped.startsWith(`'"'"'`, q)) {
      i = q + 5
      continue
    }
    const start = anchor.index + anchor[0].length
    const profile = groupProfilePaths(wrapped.slice(start, q))
    return `${wrapped.slice(0, start)}${profile}\n${rules.join('\n')}\n${wrapped.slice(q)}`
  }
}

/**
 * The walls a glob grant can reach: each one under (or at) a glob's
 * literal head. On Linux `expandGrants` drops such a hit before the bind
 * (B-1); seatbelt matches a glob as a path regex, with no hit to drop.
 */
export function wallsGlobsReach(grants: readonly string[], walls: readonly string[]): string[] {
  const heads = grants
    .filter((g) => namedPath(g) === undefined)
    .map((g) => path.dirname(g.slice(0, wildcardAt(g))))
  return walls.filter((w) => heads.some((h) => atOrUnder(w, h)))
}

/**
 * macOS: the grant rules vx appends. The listings come first so a wall's
 * deny, later, wins: SBPL is last-match-wins.
 */
export function darwinGrantRules(
  c: Pick<ResolvedSandboxConfig, 'wallsReached' | 'allowRead' | 'allowWrite'>,
  baseAllowRead: readonly string[],
  anchors: readonly string[],
): string[] {
  return [...darwinAncestorRules(c, anchors), ...darwinWallRules(c, baseAllowRead)]
}

/**
 * macOS: each directory above a grant may be listed, as on Linux. bwrap
 * makes every directory above a mount, so a task granted
 * `../vx-*\/package.json` could glob it from `..`; seatbelt matches paths
 * and refused the listing (EPERM), so `@vzn/vx-docs#import` failed on
 * every Mac (2026-10-17). Above the glob that is each literal directory
 * strictly inside a deny anchor (outside one, all is readable already);
 * a directory the glob itself names (`vx-a/`) is matched as a regex, and
 * under a `**` any directory is. The rules grant directories only, never
 * a file, and come before the wall denies, which still win.
 *
 * A listing shows every name in the directory, where Linux's scaffold
 * shows only what it mounted: names, never a file's data. The anchor
 * itself only for a grant of every file in it (`../../*`): Bun, shown the workspace root's `package.json` it
 * may not read, failed with "Cannot read file" (EPERM).
 */
export function darwinAncestorRules(
  c: Pick<ResolvedSandboxConfig, 'allowRead' | 'allowWrite'>,
  anchors: readonly string[],
): string[] {
  const literals = new Set<string>()
  const patterns = new Set<string>()
  // Grants are canonical already (`resolveSandboxConfig`), and so is each
  // directory above one: no realpath here, at every spawn.
  const inside = (d: string): boolean => anchors.some((a) => d !== a && atOrUnder(d, a))
  for (const g of [...c.allowRead, ...c.allowWrite]) {
    const named = namedPath(g)
    const head = g.slice(0, wildcardAt(g))
    const cut = head.lastIndexOf('/')
    const top = named !== undefined ? path.dirname(named) : head.slice(0, cut) || '/'
    for (let d = top; inside(d); d = path.dirname(d)) literals.add(d)
    if (anchors.includes(top) && g === path.join(top, '*')) literals.add(top)
    // A negated class is no grant on macOS (`seatbeltSpells`): no listing below it.
    if (named !== undefined || g.includes('\\') || NEGATED_CLASS.test(g)) continue
    let re = top === '/' ? '' : regexLiteral(top)
    for (const part of g
      .slice(cut + 1)
      .split('/')
      .slice(0, -1)) {
      if (part === '**') {
        patterns.add(`^${re}(/.*)?$`)
        break
      }
      re += `/${part
        .replace(/[.^$+{}()|]/g, '[$&]')
        .replaceAll('*', '[^/]*')
        .replaceAll('?', '[^/]')}`
      patterns.add(`^${re}$`)
    }
  }
  // A name seatbelt's quoted string cannot hold keeps today's refusal
  // rather than failing the task (`sbplResolvedPath` would throw).
  const spellable = (p: string): boolean => !UNSPELLABLE.test(p)
  return [
    ...[...literals].filter(spellable).map((d) => `(allow file-read-data (literal "${d}"))`),
    ...[...patterns]
      .filter(spellable)
      .map((r) => `(allow file-read-data (require-all (vnode-type DIRECTORY) (regex #"${r}")))`),
  ]
}

// eslint-disable-next-line no-control-regex -- the control range is the point
const UNSPELLABLE = /["'\\\x00-\x1f\x7f]/

/** A real path as a regex matching only itself: each special in a class of one. */
function regexLiteral(p: string): string {
  return p.replace(/[.^$+{}()|*?[\]]/g, (ch) => `[${ch}]`)
}

/** macOS refuses the whole profile for a pattern over 1,025 bytes ("Error reading string"). */
const PATTERN_CHARS = 900
/** A path that reads the same in a pattern, one byte a character, and leaves room for others. */
const PLAIN_PATH = /^[A-Za-z0-9._@/ -]{1,500}$/

/** Paths of one directory as patterns, each ending in `tail`. */
function patternsOf(dir: string, paths: readonly string[], tail: string): string[] {
  const head = `^${dir === '/' ? '' : regexLiteral(dir)}/(`
  const out: string[] = []
  let names: string[] = []
  let length = head.length
  const close = (): void => {
    if (names.length > 0) out.push(`${head}${names.join('|')})${tail}`)
    names = []
    length = head.length
  }
  for (const p of paths) {
    const name = regexLiteral(path.basename(p))
    if (length + name.length > PATTERN_CHARS) close()
    names.push(name)
    length += name.length + 1
  }
  close()
  return out
}

/**
 * A profile with the paths a rule lists beside each other as patterns.
 * macOS reads the profile again at every start, in time that grows with
 * the square of its paths: a root task beside 2,500 packages started 5 s
 * later, each package named in five rules. The runtime writes a rule's
 * paths one a line, any one of which matches.
 */
export function groupProfilePaths(profile: string): string {
  const out: string[] = []
  let run = new Map<string, string[]>()
  const flush = (): void => {
    for (const [key, all] of run) {
      const [kind, dir] = [key.slice(0, 7), key.slice(7)]
      if (all.length < 4) out.push(...all.map((p) => `  (${kind} "${p}")`))
      else
        for (const re of patternsOf(dir, all, kind === 'subpath' ? '(/|$)' : '$'))
          out.push(`  (regex #"${re}")`)
    }
    run = new Map()
  }
  for (const line of profile.split('\n')) {
    const m = /^ {2}\((subpath|literal) "(\/.+)"\)$/.exec(line)
    if (m === null || !PLAIN_PATH.test(m[2]!)) {
      flush()
      out.push(line)
      continue
    }
    const key = `${m[1]}${path.dirname(m[2]!)}`
    const all = run.get(key)
    if (all === undefined) run.set(key, [m[2]!])
    else all.push(m[2]!)
  }
  flush()
  return out.join('\n')
}

/**
 * macOS: the walls a glob grant reaches, denied at the profile's tail
 * (SBPL is last-match-wins). SRT re-emits a wall's deny after the allows
 * only under a LITERAL allow, so a root project's `read: ['**\/*.ts']`
 * read nested projects' sources its key excludes — item 1010's stale hit,
 * by glob, on darwin (B-12). A literal grant at or inside the wall, the
 * task's or a baseline's (a linked dependency), is carved out: on Linux
 * too it binds. Reads deny the data, not the metadata, as SRT's own wall
 * denies do: a walk may still stat the directory.
 *
 * Walls beside each other share a pattern (`groupProfilePaths`): Intel,
 * 1,000 walls, 963 ms with a rule each and 96 ms so.
 */
export function darwinWallRules(
  c: Pick<ResolvedSandboxConfig, 'wallsReached' | 'allowRead' | 'allowWrite'>,
  baseAllowRead: readonly string[],
): string[] {
  const rules: string[] = []
  const deny = (op: string, walls: readonly string[], literals: readonly string[]): void => {
    const beside = new Map<string, string[]>()
    for (const w of walls) {
      const at = `(subpath "${sbplResolvedPath(w, 'wall')}")`
      if (PLAIN_PATH.test(w) && !literals.some((l) => atOrUnder(l, w))) {
        const dir = path.dirname(w)
        const list = beside.get(dir)
        if (list === undefined) beside.set(dir, [w])
        else list.push(w)
        continue
      }
      const kept = literals
        .filter((l) => atOrUnder(l, w))
        .map((l) => `(require-not (subpath "${sbplResolvedPath(l, 'grant')}"))`)
      rules.push(
        kept.length === 0
          ? `(deny ${op} ${at})`
          : `(deny ${op} (require-all ${at} ${kept.join(' ')}))`,
      )
    }
    for (const [dir, all] of beside)
      if (all.length === 1) rules.push(`(deny ${op} (subpath "${all[0]}"))`)
      else
        for (const re of patternsOf(dir, all, '(/|$)')) rules.push(`(deny ${op} (regex #"${re}"))`)
  }
  // A baseline is a name the filesystem handed back, never a pattern: a
  // bracket in it does not make it a glob.
  const named = (grants: readonly string[]): string[] => grants.flatMap((g) => namedPath(g) ?? [])
  deny(
    'file-read-data',
    [...new Set([...(c.wallsReached?.read ?? []), ...(c.wallsReached?.write ?? [])])],
    [...new Set([...named(c.allowRead), ...named(c.allowWrite), ...baseAllowRead])],
  )
  deny('file-write*', c.wallsReached?.write ?? [], named(c.allowWrite))
  return rules
}
