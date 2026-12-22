// pnpm's v13 lockfile (`lockfile.format: v13`, pnpm 12.20+) read into the
// v9 shape `parseLockfile` keys. v13 is one JSON-like document: `projects`
// for `importers`, one `packages` entry per `name@version` for v9's
// `packages` + `snapshots`, and no peer suffix anywhere: a package lists
// its peers, and pnpm resolves each from the dependant's scope as it
// installs. So the v9 instances (`foo@1(react@18)`) are rebuilt here the
// same way, and `foo@1` reached under react 18 and under react 19 stays
// two nodes: read as one, b's react bump moved a's key too, and a's key
// never told the two installs apart.

import path from 'node:path'
import { type Json, record } from './json.js'

const DEP_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies'] as const

/** What v9 keeps at the top level and v13 moves into `settings`; `parseLockfile` reads them per importer. */
const MOVED = ['overrides', 'catalogs', 'patchedDependencies'] as const

/** The peers `with` binds for one dependency, each maybe binding its own. */
interface With {
  readonly deps: ReadonlyMap<string, string>
  readonly bound: ReadonlyMap<string, With>
}

/** One installed variant (`snapshots`): its bound peers, those bound from below, those left unbound. */
interface Variant {
  readonly peers: ReadonlyMap<string, string>
  readonly below: ReadonlySet<string>
  readonly unbound: ReadonlySet<string>
  /** the peers its own peers were bound with */
  readonly bindings: ReadonlyMap<string, With>
  /** what it links where another variant links otherwise: in no entry's own list */
  readonly links: Links
}

/** Dependency name → what it resolves to, and the peers pnpm bound for it alone. */
interface Links {
  readonly deps: ReadonlyMap<string, string>
  readonly bound: ReadonlyMap<string, With>
}

interface Pkg {
  /** dependency name → version, alias (`x@1`), `file:` or `link:` */
  readonly deps: ReadonlyMap<string, string>
  /** peer name → the version every variant shares, or '' where it varies */
  readonly peers: ReadonlyMap<string, string>
  /** peer name → the range it asks for */
  readonly ranges: ReadonlyMap<string, string>
  /** peers it runs without: pnpm installs none for them */
  readonly optional: ReadonlySet<string>
  /** peers a dependency asks for (`below`): in the suffix, not installed beside it */
  readonly below: ReadonlySet<string>
  /** dependency name → the peers pnpm bound for it alone (`{ version, with }`) */
  readonly bound: ReadonlyMap<string, With>
  /** each installed variant's peer versions (`snapshots`) */
  readonly variants: readonly Variant[]
}

/** A dependant's dependencies, each resolved once; peers look up the chain. */
interface Scope {
  readonly parent: Scope | undefined
  readonly deps: ReadonlyMap<string, string>
  readonly full: Map<string, string>
  /** dependency name → the peers pnpm bound for it alone */
  readonly bound?: ReadonlyMap<string, With>
  /** dependency name → the earliest frame its suffix ran into (`fullOf`) */
  readonly cycle?: Map<string, Frame>
}

/** A dependency whose suffix is being named, `depth` deep. */
interface Frame {
  readonly depth: number
  open: boolean
}

export function fromV13(doc: Json): Json {
  const settings = { ...record(doc['settings']) }
  const moved: Json = {}
  for (const k of MOVED) {
    if (settings[k] !== undefined) moved[k] = settings[k]
    delete settings[k]
  }
  const catalogs = record(moved['catalogs']) ?? {}
  const projects = record(doc['projects']) ?? {}
  const named = new Map<string, string>()
  for (const [dir, p] of Object.entries(projects)) {
    const name = record(p)?.['name']
    if (typeof name === 'string') named.set(name, dir)
  }
  // An injected project with peers is a `name@file:<dir>` package, and
  // `projects` names it only where some project links it.
  const injected = new Map<string, string>()
  for (const key of Object.keys(record(doc['packages']) ?? {})) {
    const at = key.indexOf('@file:', 1)
    const dir = at === -1 ? undefined : key.slice(at + '@file:'.length)
    if (dir !== undefined && projects[dir] !== undefined) injected.set(key.slice(0, at), dir)
  }
  const injectAll = settings['injectWorkspacePackages'] === true

  /** What a package entry or one of its variants lists. */
  const linksIn = (entry: Json): Links => {
    const deps = new Map<string, string>()
    const bound = new Map<string, With>()
    for (const field of DEP_FIELDS) {
      for (const [n, v] of Object.entries(record(entry[field]) ?? {})) {
        const object = record(v)
        const version = object === undefined ? String(v) : object['version']
        // `{ specifier }` alone: implied, as a project's is (root-relative).
        deps.set(
          n,
          typeof version === 'string'
            ? bare(version)
            : implied('.', n, object?.['specifier'], catalogs, named, injected),
        )
        const w = withOf(v)
        if (w !== undefined) bound.set(n, w)
      }
    }
    return { deps, bound }
  }

  const packages = new Map<string, Pkg>()
  const v9Packages: Json = {}
  for (const [key, raw] of Object.entries(record(doc['packages']) ?? {})) {
    const e = record(raw) ?? {}
    const { deps, bound } = linksIn(e)
    const variants: Variant[] = []
    for (const snap of Array.isArray(e['snapshots']) ? e['snapshots'] : []) {
      const peerDeps = record(record(snap)?.['peerDependencies']) ?? {}
      const peers = new Map<string, string>()
      const under = new Set<string>()
      const bindings = new Map<string, With>()
      for (const [n, v] of Object.entries(peerDeps)) {
        const version = record(v)?.['version']
        if (typeof version === 'string') peers.set(n, bare(version))
        if (record(v)?.['below'] === true) under.add(n)
        const w = withOf(v)
        if (w !== undefined) bindings.set(n, w)
      }
      const unbound = record(snap)?.['unboundPeerDependencies']
      variants.push({
        peers,
        below: under,
        unbound: new Set(Array.isArray(unbound) ? unbound.map(String) : []),
        bindings,
        links: linksIn(record(snap) ?? {}),
      })
    }
    const peers = new Map<string, string>()
    const below = new Set<string>()
    const ranges = new Map<string, string>()
    const optional = new Set<string>()
    for (const [n, v] of Object.entries(record(e['peerDependencies']) ?? {})) {
      const fixed = record(v)?.['version']
      peers.set(n, typeof fixed === 'string' ? fixed : '')
      const range = record(v)?.['specifier'] ?? v
      if (typeof range === 'string') ranges.set(n, range)
      if (record(v)?.['below'] === true) below.add(n)
      if (record(v)?.['optional'] === true) optional.add(n)
    }
    packages.set(key, { deps, peers, ranges, optional, below, bound, variants })
    const resolution = resolutionOf(key, e)
    v9Packages[key] = resolution === undefined ? {} : { resolution }
  }

  const needs = peerNeeds(packages)
  // How pnpm names a peer variant, which node_modules/.pnpm/lock.yaml keeps
  // in v9 form: `dedupePeers` names each peer by its version alone, and a
  // suffix past `peersSuffixMaxLength` is a hash.
  const dedupePeers = settings['dedupePeers'] === true
  const max = settings['peersSuffixMaxLength']
  const maxSuffix = typeof max === 'number' ? max : 1000
  const patches = record(moved['patchedDependencies']) ?? {}
  const snapshots: Json = {}
  const built = new Set<string>()
  // Each named instance's dependencies, linked once every suffix above them
  // is whole: two packages that are each other's peers (every NestJS app)
  // name each other by the version alone, but link each other's instance.
  const toLink: (() => void)[] = []

  let depth = 0
  /** The earliest open frame reached since it was last reset: the head of a peer cycle. */
  let met: Frame | undefined
  const meet = (frame: Frame | undefined): void => {
    if (frame?.open === true && (met === undefined || frame.depth < met.depth)) met = frame
  }
  const newScope = (
    parent: Scope | undefined,
    { deps, bound }: { deps: ReadonlyMap<string, string>; bound?: ReadonlyMap<string, With> },
  ): Scope => ({
    parent,
    deps,
    full: new Map(),
    cycle: new Map(),
    ...(bound === undefined ? {} : { bound }),
  })
  const fullOf = (scope: Scope, name: string): string => {
    const known = scope.full.get(name)
    if (known !== undefined) {
      meet(scope.cycle?.get(name))
      return known
    }
    const v = scope.deps.get(name)!
    const key = pkgKey(name, v)
    if (key === undefined || !packages.has(key)) {
      scope.full.set(name, v)
      return v
    }
    const frame: Frame = { depth: depth++, open: true }
    // Met again below: a peer cycle, where pnpm names the version alone.
    scope.full.set(name, v)
    scope.cycle?.set(name, frame)
    const w = scope.bound?.get(name)
    const before = met
    met = undefined
    const full = `${v}${instance(key, w === undefined ? scope : newScope(scope, w), frame)}`
    scope.full.set(name, full)
    frame.open = false
    depth--
    // Part of a cycle still being named above: so is whoever asks for it.
    const head = met as Frame | undefined
    if (head?.open === true) scope.cycle?.set(name, head)
    else met = undefined
    meet(before)
    return full
  }
  /** The peer suffix `key` takes under `scope`, its snapshot written once per suffix. */
  const instance = (key: string, scope: Scope, frame: Frame): string => {
    const pkg = packages.get(key)!
    /** Each peer's scope and its name in the suffix. */
    const resolved = new Map<string, { at: Scope; id: string }>()
    const resolve = (n: string, at: Scope): void => {
      const before = met
      met = undefined
      const r = fullOf(at, n)
      // The peer's own peers lead back here: each names the other by version.
      const cyclic = met !== undefined && (met as Frame).depth <= frame.depth
      resolved.set(n, { at, id: cyclic ? base(r) : r })
      meet(before)
    }
    for (const n of needs.get(key)!) {
      const fixed = pkg.peers.get(n)
      const seen = holder(scope, n)
      // A version every variant shares binds the peer whatever the scope
      // holds; where the scope has none, pnpm installed it beside the package.
      if (fixed && (seen === undefined || base(seen.deps.get(n)!) !== fixed))
        resolve(n, newScope(scope, { deps: new Map([[n, fixed]]) }))
      else if (seen !== undefined) resolve(n, seen)
    }
    const versions = new Map([...resolved].map(([n, r]) => [n, r.id]))
    /** The other versions an optional peer may be: which one, the file does not say. */
    const others: [string, Scope][] = []
    for (const [n, [version, ...rest]] of openPeers(pkg, versions)) {
      resolve(n, newScope(scope, { deps: new Map([[n, version]]) }))
      if (!pkg.optional.has(n)) continue
      for (const [i, other] of rest.entries()) {
        const as = `${n}#${i}`
        others.push([as, newScope(scope, { deps: new Map([[as, pkgKey(n, other) ?? other]]) })])
      }
    }
    // The patch first, then the peers sorted as pnpm sorts them, by the whole `name@version`.
    const patch = patchOf(patches, key)
    const peerIds = [...resolved].map(([n, { id }]) => `${n}@${dedupePeers ? base(id) : id}`).sort()
    const suffix = `${patch === undefined ? '' : `(patch_hash=${patch})`}${peersSuffix(peerIds, maxSuffix)}`
    const id = `${key}${suffix}`
    if (built.has(id)) return suffix
    built.add(id)
    toLink.push(() => {
      const peers = new Map([...resolved].map(([n, { at }]) => [n, fullOf(at, n)]))
      // The package itself is in its own scope: a dependency that peers on
      // its dependant (eslint → eslint-utils → peer eslint) resolves to it.
      const self = new Map(peers)
      const name = nameOf(key)
      if (!self.has(name)) self.set(name, `${key.slice(name.length + 1)}${suffix}`)
      const links = linksOf(pkg, peers)
      const own = newScope({ parent: undefined, deps: self, full: new Map(self) }, links)
      const deps: Json = {}
      for (const n of links.deps.keys()) deps[n] = fullOf(own, n)
      for (const n of pkg.peers.keys()) {
        const r = peers.get(n)
        if (r !== undefined && deps[n] === undefined && !pkg.below.has(n)) deps[n] = r
      }
      for (const [n, at] of others) deps[n] = fullOf(at, n)
      snapshots[id] = { dependencies: deps }
    })
    return suffix
  }

  const importers: Json = {}
  for (const [dir, raw] of Object.entries(projects)) {
    const p = record(raw) ?? {}
    const entry: Json = {}
    for (const [k, v] of Object.entries(p)) if (k !== 'name') entry[k] = v
    const meta = record(p['dependenciesMeta']) ?? {}
    const deps = new Map<string, string>()
    // `{ specifier, with }`: the peers pnpm bound for that dependency alone.
    const bound = new Map<string, With>()
    for (const field of DEP_FIELDS) {
      for (const [n, spec] of Object.entries(record(p[field]) ?? {})) {
        // pnpm 12.20 says `injected` in dependenciesMeta, 12.27 on the spec.
        const object = record(spec)
        const inject =
          injectAll || object?.['injected'] === true || record(meta[n])?.['injected'] === true
        const specifier = object === undefined ? String(spec) : object['specifier']
        // `workspace:@r/hooks@*` under another name is @r/hooks.
        const alias = /^workspace:(@?[^@]+)@/.exec(String(specifier))?.[1] ?? n
        // A `version` says where pnpm put it: `link:` where it deduped the copy.
        const target = inject && object?.['version'] === undefined ? injected.get(alias) : undefined
        deps.set(
          n,
          target !== undefined && String(specifier).startsWith('workspace:')
            ? `${alias === n ? '' : `${alias}@`}file:${target}`
            : implied(dir, n, spec, catalogs, named, injected),
        )
        const w = withOf(spec)
        if (w !== undefined) bound.set(n, w)
      }
    }
    // autoInstallPeers: a direct dependency's peer the project lacks is
    // installed beside it, at the version that dependency pins.
    // A peer `with` binds for one dependency is not the project's. One a
    // dependency of it pins (`below`) is: pnpm hoists it there.
    const auto = new Map<string, string>()
    if (settings['autoInstallPeers'] !== false) {
      for (const [n, v] of deps) {
        const pkg = packages.get(pkgKey(n, v) ?? '')
        const own = bound.get(n)?.deps
        for (const [peer, fixed] of pkg?.peers ?? []) {
          if (fixed === '' || own?.has(peer)) continue
          if (!deps.has(peer) && !auto.has(peer)) auto.set(peer, fixed)
        }
      }
    }
    // ...and a peer it leaves open, at the version its variants agree on.
    for (const [n, v] of deps) {
      const pkg = packages.get(pkgKey(n, v) ?? '')
      if (pkg === undefined) continue
      const own = bound.get(n)?.deps
      const have = new Map<string, string>()
      for (const peer of pkg.peers.keys()) {
        const at = own?.get(peer) ?? deps.get(peer) ?? auto.get(peer)
        if (at !== undefined) have.set(peer, at)
      }
      for (const [peer, [version, ...rest]] of openPeers(pkg, have)) {
        if (own?.has(peer) || (rest.length > 0 && pkg.optional.has(peer))) continue
        if (settings['autoInstallPeers'] !== false && !auto.has(peer)) auto.set(peer, version)
      }
    }
    // Without autoInstallPeers a peer one direct dependency pins is still
    // what pnpm binds for a sibling that has a variant at that version.
    if (settings['autoInstallPeers'] === false) {
      const pinned = new Map<string, string>()
      for (const [n, v] of deps) {
        for (const [peer, fixed] of packages.get(pkgKey(n, v) ?? '')?.peers ?? []) {
          if (fixed !== '' && !deps.has(peer) && !pinned.has(peer)) pinned.set(peer, fixed)
        }
      }
      for (const [n, v] of deps) {
        const pkg = packages.get(pkgKey(n, v) ?? '')
        if (pkg === undefined || bound.has(n)) continue
        const binds = new Map<string, string>()
        for (const [peer, fixed] of pkg.peers) {
          const at = pinned.get(peer)
          if (fixed !== '' || deps.has(peer) || at === undefined) continue
          if (pkg.variants.some((x) => x.peers.get(peer) === at)) binds.set(peer, at)
        }
        if (binds.size > 0) bound.set(n, { deps: binds, bound: new Map() })
      }
    }
    for (const [peer, fixed] of auto) deps.set(peer, fixed)
    const scope = newScope(undefined, { deps, bound })
    for (const field of DEP_FIELDS) {
      const section = record(p[field])
      if (section === undefined) continue
      const out: Json = {}
      for (const n of Object.keys(section)) out[n] = { version: fullOf(scope, n) }
      entry[field] = out
    }
    importers[dir] = entry
  }
  for (let link = toLink.pop(); link !== undefined; link = toLink.pop()) link()

  const rest: Json = {}
  for (const [k, v] of Object.entries(doc)) if (k !== 'projects' && k !== 'packages') rest[k] = v
  return { ...rest, settings, ...moved, importers, packages: v9Packages, snapshots }
}

/**
 * Each package's peer names, its own and those a dependency leaves
 * unresolved: a dependency's peer its dependant does not install itself
 * resolves from the dependant's own scope, so it is the dependant's too.
 */
function peerNeeds(packages: ReadonlyMap<string, Pkg>): Map<string, ReadonlySet<string>> {
  const needs = new Map<string, Set<string>>()
  const parents = new Map<string, string[]>()
  for (const [key, pkg] of packages) {
    needs.set(key, new Set(pkg.peers.keys()))
    for (const [n, v] of [pkg, ...pkg.variants.map((x) => x.links)].flatMap((l) => [...l.deps])) {
      const child = pkgKey(n, v)
      if (child === undefined || !packages.has(child)) continue
      const list = parents.get(child)
      if (list === undefined) parents.set(child, [key])
      else list.push(key)
    }
  }
  const work = [...packages.keys()].filter((k) => needs.get(k)!.size > 0)
  while (work.length > 0) {
    const child = work.pop()!
    for (const parent of parents.get(child) ?? []) {
      const own = packages.get(parent)!
      const installs = (n: string): boolean =>
        n === nameOf(parent) || own.deps.has(n) || own.variants.some((v) => v.links.deps.has(n))
      const set = needs.get(parent)!
      const before = set.size
      for (const n of needs.get(child)!) if (!installs(n)) set.add(n)
      if (set.size !== before) work.push(parent)
    }
  }
  return needs
}

/** The `packages` key a dependency resolves to; undefined for `link:`. */
function pkgKey(name: string, version: string): string | undefined {
  if (version.startsWith('link:')) return undefined
  return /^(@[^/@]+\/)?[^@/:]+@/.test(version) ? version : `${name}@${version}`
}

/** The patch hash pnpm applies to `name@version`: exact, then a range (`name@<=7`), then `name`. */
function patchOf(patches: Json, key: string): string | undefined {
  const name = nameOf(key)
  const version = key.slice(name.length + 1)
  let hit = patches[key]
  if (hit === undefined) {
    for (const [k, v] of Object.entries(patches)) {
      if (k.startsWith(`${name}@`) && Bun.semver.satisfies(version, k.slice(name.length + 1))) {
        hit = v
        break
      }
    }
  }
  hit ??= patches[name]
  return typeof hit === 'string' ? hit : undefined
}

/** The nearest scope that holds `name`. */
function holder(scope: Scope | undefined, name: string): Scope | undefined {
  for (let s = scope; s !== undefined; s = s.parent) if (s.deps.has(name)) return s
  return undefined
}

/**
 * What `pkg` links under these peers: its own list and that of its variant
 * that binds them. Where the peers tell no variant apart, those of each: a
 * package too many re-keys once too often, one too few replays. A second
 * version of one name then goes under a name of its own.
 */
function linksOf(pkg: Pkg, peers: ReadonlyMap<string, string>): Links {
  if (pkg.variants.every((v) => v.links.deps.size === 0)) return pkg
  const score = (v: Variant): number => {
    let agreed = 0
    for (const [n, version] of v.peers) {
      const at = peers.get(n)
      if (at === undefined) continue
      if (base(at) !== version) return -Infinity
      agreed++
      // The peer's own peers, as its suffix spells them.
      for (const [k, x] of v.bindings.get(n)?.deps ?? [])
        agreed += at.includes(`(${k}@${x}(`) || at.includes(`(${k}@${x})`) ? 1 : -1
    }
    return [...v.unbound].some((n) => peers.has(n)) ? -Infinity : agreed
  }
  const scores = pkg.variants.map(score)
  const best = Math.max(...scores)
  const deps = new Map(pkg.deps)
  const bound = new Map(pkg.bound)
  for (const [i, { links }] of pkg.variants.entries()) {
    if (scores[i] !== best) continue
    for (const [n, version] of links.deps) {
      const w = links.bound.get(n)
      const taken = deps.has(n) && (deps.get(n) !== version || bound.get(n) !== w)
      const as = taken ? `${n}#${i}` : n
      deps.set(as, taken ? (pkgKey(n, version) ?? version) : version)
      if (w !== undefined) bound.set(as, w)
    }
  }
  return { deps, bound }
}

/**
 * The peers of `pkg` no scope holds (unbound or auto-installed), each at the
 * version its installed variants (`snapshots`) agree on. A variant disagrees
 * where it binds a peer the scope resolved otherwise or leaves unbound one
 * the scope has; of the rest, those that agree on the most peers count, and
 * of their versions only those the peer's range admits, the highest first:
 * the one pnpm installs for a peer that is not optional.
 */
function openPeers(
  pkg: Pkg,
  resolved: ReadonlyMap<string, string>,
): Map<string, [string, ...string[]]> {
  const out = new Map<string, [string, ...string[]]>()
  const open = [...pkg.peers.keys()].filter((n) => !resolved.has(n))
  if (open.length === 0 || pkg.variants.length === 0) return out
  let best: Variant[] = []
  let bestScore = -1
  for (const v of pkg.variants) {
    let score = 0
    let fits = true
    for (const [n, r] of resolved) {
      if (v.unbound.has(n)) fits = false
      else if (v.peers.has(n) && !v.below.has(n)) {
        if (v.peers.get(n) !== base(r)) fits = false
        else score++
      }
    }
    for (const n of v.unbound) if (!resolved.has(n)) score++
    if (!fits || score < bestScore) continue
    if (score > bestScore) [best, bestScore] = [[], score]
    best.push(v)
  }
  for (const n of open) {
    const range = pkg.ranges.get(n)
    // '' where a variant leaves the peer out: none installed there.
    const versions = new Set<string>()
    for (const v of best) {
      const version = v.peers.get(n) ?? ''
      if (best.length > 1 && version !== '' && range !== undefined && !admits(version, range))
        continue
      versions.add(version)
    }
    if (versions.has('')) continue
    const [highest, ...rest] = [...versions].sort((a, b) => order(base(b), base(a)))
    if (highest !== undefined) out.set(n, [highest, ...rest])
  }
  return out
}

/** By version; one semver cannot read (an alias, a tarball) by its text. */
function order(a: string, b: string): number {
  try {
    return Bun.semver.order(a, b)
  } catch {
    return a < b ? -1 : a > b ? 1 : 0
  }
}

/** Whether `range` admits `version`; a range semver cannot read admits it. */
function admits(version: string, range: string): boolean {
  try {
    // A prerelease counts as its release: `^19` admits 19.0.0-rc.1 here.
    return Bun.semver.satisfies(base(version).replace(/-.*$/, ''), range)
  } catch {
    return true
  }
}

/** pnpm's `createPeerDepGraphHash`: `(a@1)(b@2)`, or a hash once it is too long. */
function peersSuffix(peerIds: readonly string[], max: number): string {
  if (peerIds.length === 0) return ''
  const joined = peerIds.join(')(')
  if (joined.length <= max) return `(${joined})`
  return `(${new Bun.CryptoHasher('sha256').update(joined).digest('hex').slice(0, 32)})`
}

/** `{ version, with: { peer: version | { version, with } } }` → the peers bound */
function withOf(spec: unknown): With | undefined {
  const w = record(record(spec)?.['with'])
  if (w === undefined) return undefined
  const deps = new Map<string, string>()
  const bound = new Map<string, With>()
  for (const [k, v] of Object.entries(w)) {
    const version = record(v)?.['version'] ?? record(v)?.['specifier'] ?? v
    if (typeof version !== 'string') continue
    deps.set(k, bare(version))
    const inner = withOf(v)
    if (inner !== undefined) bound.set(k, inner)
  }
  return { deps, bound }
}

/** `@s/foo@1.0.0` → `@s/foo` */
function nameOf(key: string): string {
  return key.slice(0, key.indexOf('@', 1))
}

/** `npm:x@1` (an alias) → `x@1`, as v9 writes it. */
function bare(version: string): string {
  return version.startsWith('npm:') ? version.slice('npm:'.length) : version
}

/** `18.3.1(react@18.3.1)` → `18.3.1` */
function base(version: string): string {
  const paren = version.indexOf('(')
  return paren === -1 ? version : version.slice(0, paren)
}

/**
 * A project's dependency as v9 records it. A bare string is the specifier,
 * its version implied: an exact version, `npm:` alias, `catalog:` entry,
 * `workspace:` project (by name) or `link:` path; an object says both.
 */
function implied(
  dir: string,
  name: string,
  spec: unknown,
  catalogs: Json,
  named: ReadonlyMap<string, string>,
  injected: ReadonlyMap<string, string>,
): string {
  const object = record(spec)
  if (object !== undefined) {
    const version = object['version'] ?? object['specifier']
    return typeof version !== 'string'
      ? ''
      : object['version'] === undefined
        ? implied(dir, name, version, catalogs, named, injected)
        : bare(version)
  }
  const s = String(spec)
  if (s.startsWith('catalog:')) {
    const catalog = record(catalogs[s.slice('catalog:'.length) || 'default'])
    // `{ specifier, version }`, or the version alone where they are one.
    const entry = catalog?.[name]
    const version = typeof entry === 'string' ? entry : record(entry)?.['version']
    if (typeof version !== 'string') return s
    // `{ specifier: 'npm:is-odd@^3.0.1', version: '3.0.1' }`: v9 names the package, `is-odd@3.0.1`.
    const specifier = record(entry)?.['specifier']
    if (
      typeof specifier === 'string' &&
      specifier.startsWith('npm:') &&
      !version.startsWith('npm:')
    ) {
      const target = bare(specifier)
      const at = target.lastIndexOf('@')
      return `${at > 0 ? target.slice(0, at) : target}@${version}`
    }
    return bare(version)
  }
  if (s.startsWith('workspace:')) {
    const alias = /^(@?[^@]+)@/.exec(s.slice('workspace:'.length))
    const target = named.get(alias?.[1] ?? name) ?? injected.get(alias?.[1] ?? name)
    return target === undefined ? s : `link:${path.posix.relative(dir, target) || '.'}`
  }
  return bare(s)
}

/** v9's `resolution`: the integrity beside any tarball / git / directory fields. */
function resolutionOf(key: string, e: Json): Json | undefined {
  const r = record(e['resolution'])
  const integrity = e['integrity']
  if (typeof integrity === 'string') return { integrity, ...r }
  if (r !== undefined) return r
  // A `file:` directory: v13 records no resolution, v9 recorded the directory.
  const at = key.indexOf('@file:', 1)
  return at === -1 ? undefined : { directory: key.slice(at + '@file:'.length), type: 'directory' }
}
