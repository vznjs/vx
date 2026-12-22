// package-lock.json (lockfileVersion 2, 3 and npm 12's 4) → one digest per workspace
// package over the packages it can reach. `packages` is keyed by
// node_modules path: `""` is the root manifest, `node_modules/foo` a
// hoisted package, `node_modules/foo/node_modules/bar` one nested under
// it, `packages/a` a workspace package, and `node_modules/a` a link to it
// (`link: true, resolved: "packages/a"`). A dependency `d` of the package
// at path `p` is `p/node_modules/d` when that key exists, else the nearest
// ancestor directory's, else `node_modules/d` — Node's own walk.

import { reachDigests } from '@vzn/vx'
import {
  externalDigests,
  type LockfileImporter,
  type NamedEdges,
  reachedImporters,
  sectionsByName,
  tagName,
  withTransitive,
} from './graph.js'
import { depsOf, peerOnly, record, sectionsOf } from './json.js'

// The graph the digest built from this parse, for `importerLinks`: `vx
// lock` asks for both, and the edges do not depend on `files`.
const built = new WeakMap<Lockfile, ReturnType<typeof buildGraph>>()

export interface Lockfile {
  readonly version: number
  /** path → entry */
  readonly packages: ReadonlyMap<string, Entry>
  /** Material every workspace folds. */
  readonly global: string
  /** Directories `file:` dependencies link to or copy, and the copies: not the root, not a workspace. */
  readonly fileDirs: readonly string[]
}

export interface Entry {
  readonly deps: ReadonlyMap<string, string>
  /** the root's and a workspace's `sectionsOf`; '' for any other entry */
  readonly sections: string
  /** version + integrity, else resolved — whatever pins the bytes; a workspace's version; '' for a link, the root */
  readonly resolution: string
  /** the path a `link: true` entry points at */
  readonly link: string | undefined
  /** the `file:` directory an entry is a copy of (`install-links=true`) */
  readonly copyOf: string | undefined
  /** its installed files are keyed: a `file:` copy or tarball, or a git checkout */
  readonly keyCopy: boolean
  readonly isWorkspace: boolean
  /** the peers it installs no entry for */
  readonly peers: ReadonlySet<string>
}

export function parseLockfile(text: string): Lockfile {
  // The claim names the file: npm-shrinkwrap.json or package-lock.json.
  const doc: unknown = JSON.parse(text)
  const d = record(doc)
  const version = d === undefined ? undefined : d['lockfileVersion']
  if (typeof version !== 'number') {
    throw new Error('not an npm lockfile (no lockfileVersion)')
  }
  if (version < 2) {
    throw new Error(
      `lockfileVersion ${version} has no \`packages\` map — npm 7+ writes version 2 or 3`,
    )
  }
  const raws = record(d!['packages']) ?? {}
  // Read as no packages, a bump there moved no key.
  if (Object.keys(raws).length === 0 && Object.keys(record(d!['dependencies']) ?? {}).length > 0) {
    throw new Error(
      `lockfileVersion ${version} lists its packages only in the legacy \`dependencies\` tree — npm 7+ writes them under \`packages\``,
    )
  }
  const isMember = workspaceMatcher(raws[''])
  const packages = new Map<string, Entry>()
  for (const [p, raw] of Object.entries(raws)) {
    const e = record(raw) ?? {}
    const link = e['link'] === true && typeof e['resolved'] === 'string' ? e['resolved'] : undefined
    // A tarball carries its integrity; a directory npm packed and copied
    // (`install-links=true`) carries none, only its path.
    const resolved = e['resolved']
    const copyOf =
      link === undefined &&
      typeof resolved === 'string' &&
      resolved.startsWith('file:') &&
      typeof e['integrity'] !== 'string'
        ? resolved.slice('file:'.length)
        : undefined
    // npm's record names what the lockfile resolved, not always what it
    // installed: a git dependency's old commit after a swap and an install,
    // a local tarball's old integrity after a checkout and an install.
    const source =
      link === undefined && typeof resolved === 'string' && /^(?:git(?:\+|:)|file:)/.test(resolved)
    const isWorkspace =
      p !== '' && !p.startsWith('node_modules/') && !p.includes('/node_modules/') && isMember(p)
    packages.set(p, {
      deps: depsOf(e),
      sections: p === '' || isWorkspace ? sectionsOf(e) : '',
      // The root's `version` is its own package.json's, not what npm
      // installed: a release bump of it re-keyed every task with
      // node_modules unchanged. A workspace's is what `npm pack` writes in
      // place of a dependent's range to it, so it keys the dependent.
      resolution:
        link !== undefined || p === ''
          ? ''
          : isWorkspace
            ? typeof e['version'] === 'string'
              ? e['version']
              : ''
            : // The integrity pins the bytes: a registry mirror move rewrites
              // every `resolved` over the same tarballs. Without one (git, a
              // tarball URL) the URL is what pins them.
              [
                e['version'],
                typeof e['integrity'] === 'string' ? '' : e['resolved'],
                e['integrity'],
              ]
                .map((v) => (typeof v === 'string' ? v : ''))
                .join('\0') + patchOf(e),
      link,
      copyOf,
      keyCopy: source,
      isWorkspace,
      peers: peerOnly(e),
    })
  }
  // Root `overrides` are not folded: what an override forced is the entry a
  // workspace reaches, and npm 10 does not write them here at all.
  const global = JSON.stringify({ lockfileVersion: version })
  const fileDirs = new Set<string>()
  for (const e of packages.values()) {
    if (e.link !== undefined && e.link !== '' && packages.get(e.link)?.isWorkspace !== true) {
      fileDirs.add(e.link)
    }
    if (e.copyOf !== undefined) fileDirs.add(e.copyOf)
  }
  // The copy itself is what a task reads: a source saved by rename, or not
  // reinstalled, leaves it as it was.
  for (const [p, e] of packages) if (e.keyCopy) fileDirs.add(p)
  return { version, packages, global, fileDirs: [...fileDirs].sort() }
}

/**
 * npm 12's `patchedDependencies`: the patch npm applied to an entry, by
 * the integrity its record carries. None adds nothing, so an unpatched
 * entry keeps its key.
 */
function patchOf(e: Record<string, unknown>): string {
  const p = record(e['patched'])
  if (p === undefined) return ''
  return `\0patch\0${typeof p['integrity'] === 'string' ? p['integrity'] : String(p['path'])}`
}

/**
 * The `workspaces` globs npm reads, in order: a later one a `!` glob
 * matches drops that exclusion (`@npmcli/map-workspaces`), so
 * `["packages/**", "!packages/examples/**", "packages/examples/lib"]`
 * brings examples back.
 */
export function memberGlobs(globs: readonly string[]): string[] {
  const plain = (g: string): string =>
    g
      .replace(/^!/, '')
      .replace(/^\.?\/+/, '')
      .replace(/\/+$/, '')
  return globs.filter((g, i) => {
    if (!g.startsWith('!')) return true
    const excluded = new Bun.Glob(plain(g))
    return !globs.slice(i + 1).some((l) => !l.startsWith('!') && excluded.match(plain(l)))
  })
}

/**
 * Whether a path is a member by the root's `workspaces` globs: what tells
 * a workspace from a `file:` directory, both entries outside node_modules
 * that a link resolves to. Taking every such entry for a workspace made
 * `vendor/dep` a project, so an edit under it selected nothing. A root
 * that names none has no workspace, and every such entry is a `file:`
 * directory (taken for workspaces, their content was never hashed). A
 * `!` glob excludes, as npm reads it: as a glob of its own it matched
 * every other path.
 */
function workspaceMatcher(root: unknown): (p: string) => boolean {
  const ws = record(root)?.['workspaces']
  const list = Array.isArray(ws) ? ws : record(ws)?.['packages']
  if (!Array.isArray(list)) return () => false
  // Matched against the manifest's path, as npm globs `<pattern>/package.json`.
  const glob = (g: string): Bun.Glob =>
    new Bun.Glob(`${g.replace(/^\.\//, '').replace(/\/+$/, '')}/package.json`)
  const strings = memberGlobs(list.filter((g): g is string => typeof g === 'string'))
  const include = strings.filter((g) => !g.startsWith('!')).map(glob)
  const exclude = strings.filter((g) => g.startsWith('!')).map((g) => glob(g.slice(1)))
  return (p) =>
    include.some((g) => g.match(`${p}/package.json`)) &&
    !exclude.some((g) => g.match(`${p}/package.json`))
}

/**
 * Node's walk: `p/node_modules/name`, then the same under each ancestor
 * directory that is not itself a `node_modules`, then `node_modules/name`. A
 * workspace nested in another's directory (`packages/a/packages/n`) resolves
 * through `packages/a/node_modules`, where npm nests what only it needs;
 * stepping from one `/node_modules/` boundary to the next skipped that
 * directory, and `n` was keyed on its spec alone.
 */
export function resolve(
  lock: { readonly packages: { has(p: string): boolean } },
  from: string,
  name: string,
): string | undefined {
  let base = from
  for (;;) {
    if (base !== 'node_modules' && !base.endsWith('/node_modules')) {
      const key = base === '' ? `node_modules/${name}` : `${base}/node_modules/${name}`
      if (lock.packages.has(key)) return key
    }
    if (base === '') return undefined
    const i = base.lastIndexOf('/')
    base = i === -1 ? '' : base.slice(0, i)
  }
}

/**
 * Every workspace package's digest (by dir, `.` for the root): the
 * lockfile as one graph — a node per path, its material the resolution,
 * an edge per resolved dependency, a link's edge to its target — folded
 * by core's `reachDigests`.
 */
export function importerDigests(
  lock: Lockfile,
  files: ReadonlyMap<string, string> = new Map(),
): ReadonlyMap<string, string> {
  const g = buildGraph(lock, files)
  built.set(lock, g)
  const { index, material, edges } = g
  const digests = reachDigests({ material, edges })
  const out = new Map<string, string>()
  // The global digest rides as DATA: Bun's xxHash3 reads only the low 32 bits
  // of a seed, so two lockfiles' globals could share one.
  const global = Bun.hash.xxHash3(lock.global).toString(16).padStart(16, '0')
  for (const [p, e] of lock.packages) {
    if (p !== '' && !e.isWorkspace) continue
    out.set(
      p === '' ? '.' : p,
      Bun.hash
        .xxHash3(`${global}\0${digests[index.get(p)!]!}`)
        .toString(16)
        .padStart(16, '0'),
    )
  }
  return out
}

/** The lockfile as one graph: a node per path, by path. */
function buildGraph(
  lock: Lockfile,
  files: ReadonlyMap<string, string>,
): {
  index: Map<string, number>
  material: string[]
  edges: number[][]
  tags: NamedEdges
  own: Map<number, string>
} {
  const index = new Map<string, number>()
  const material: string[] = []
  const edges: number[][] = []
  for (const [p, e] of lock.packages) {
    index.set(p, material.length)
    // An installed package is its install name and what it is, not where it
    // sits: a re-hoist of one version re-keyed every project reaching it. Where
    // it sits decides what it resolves; that is the edges. The root and a
    // workspace keep their path, which is who they are.
    material.push(
      p === '' || e.isWorkspace
        ? `${p}\0${e.resolution}\nsections\0${e.sections}`
        : `${installName(p)}\0${e.resolution}`,
    )
    edges.push([])
  }
  // npm links a `file:` directory, or with `install-links=true` copies it,
  // so what a task reads is its content now, which the lockfile does not
  // record: an edit to it replayed a stale hit.
  for (const [p, e] of lock.packages) {
    if (e.keyCopy) material[index.get(p)!] += `\ncopy\0${files.get(p) ?? ''}`
  }
  for (const dir of lock.fileDirs) {
    if (lock.packages.get(dir)?.keyCopy === true) continue
    const own = `\nfile\0${files.get(dir) ?? ''}`
    const i = index.get(dir)
    for (const [p, e] of lock.packages) {
      if (e.copyOf === dir || (i === undefined && e.link === dir)) material[index.get(p)!] += own
    }
    if (i !== undefined) material[i] += own
  }
  // What an importer holds beyond its names, and what each of those brings.
  const tags: NamedEdges = new Map()
  const own = new Map<number, string>()
  for (const [p, e] of lock.packages) {
    if (p !== '' && !e.isWorkspace) continue
    const i = index.get(p)!
    own.set(i, material[i]!.replace(`\nsections\0${e.sections}`, ''))
    for (const [name, line] of sectionsByName(e.sections)) tagName(tags, i, name, undefined, line)
  }
  for (const [p, e] of lock.packages) {
    const from = index.get(p)!
    const importer = own.has(from)
    if (e.link !== undefined) {
      const target = index.get(e.link)
      if (target !== undefined) edges[from]!.push(target)
      else material[from] += `\nlink\0${e.link}`
      continue
    }
    for (const [name, spec] of e.deps) {
      const target = resolve(lock, p, name)
      if (target !== undefined) {
        edges[from]!.push(index.get(target)!)
        if (importer) tagName(tags, from, name, index.get(target)!)
      } else {
        material[from] += `\nunresolved\0${name}\0${spec}`
        if (importer) tagName(tags, from, name, undefined, `unresolved\0${spec}`)
      }
    }
  }
  return { index, material, edges, tags, own }
}

/** Each importer's external digests (`LockfileClaimOptions.external`), over the graph `importerDigests` folds. */
export function importerExternal(
  lock: Lockfile,
  files: ReadonlyMap<string, string> = new Map(),
): ReturnType<typeof externalDigests> {
  const { index, material, edges, tags, own } = buildGraph(lock, files)
  const importers = new Map<string, number>()
  for (const [p, e] of lock.packages)
    if (p === '' || e.isWorkspace) importers.set(p === '' ? '.' : p, index.get(p)!)
  const global = Bun.hash.xxHash3(lock.global).toString(16).padStart(16, '0')
  return externalDigests(edges, reachDigests({ material, edges }), importers, own, tags, global)
}

/**
 * The root's and each workspace's dependencies that resolve, by Node's
 * walk, to a `link: true` entry pointing at the root or a workspace: an
 * installed entry is a dep, a peer with none of the same name a peer;
 * and the ones a package it installs resolves to (`transitive`).
 */
export function importerLinks(lock: Lockfile): ReadonlyMap<string, LockfileImporter> {
  const out = new Map<string, LockfileImporter>()
  const g = built.get(lock) ?? buildGraph(lock, new Map())
  const nodes = new Map<number, string>()
  for (const [p, e] of lock.packages) {
    const at = p === '' || e.isWorkspace ? p : e.link
    if (at === undefined || (at !== '' && lock.packages.get(at)?.isWorkspace !== true)) continue
    nodes.set(g.index.get(p)!, at === '' ? '.' : at)
  }
  const reached = reachedImporters(g.edges, nodes)
  for (const [p, e] of lock.packages) {
    if (p !== '' && !e.isWorkspace) continue
    const dir = p === '' ? '.' : p
    const links = { deps: {} as Record<string, string>, peers: {} as Record<string, string> }
    for (const name of e.deps.keys()) {
      const key = resolve(lock, p, name)
      const link = key === undefined ? undefined : lock.packages.get(key)!.link
      if (link === undefined) continue
      const target = lock.packages.get(link)
      if (target === undefined || (link !== '' && !target.isWorkspace)) continue
      const targetDir = link === '' ? '.' : link
      if (targetDir !== dir) links[e.peers.has(name) ? 'peers' : 'deps'][name] = targetDir
    }
    out.set(dir, withTransitive(links, reached.get(dir)))
  }
  return out
}

/** `node_modules/a/node_modules/@s/b` → `@s/b`. */
function installName(p: string): string {
  const i = p.lastIndexOf('node_modules/')
  return i === -1 ? p : p.slice(i + 'node_modules/'.length)
}
