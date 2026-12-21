// Whether `node_modules` is the install the lockfile names. The key folds
// the lockfile, never the tree, so a run after a `git pull` with no
// install built against the old packages and saved the output under the
// new lockfile's key: every later run, the install done, replayed it.
//
// Each manager leaves a record of what it installed beside the tree (npm
// `node_modules/.package-lock.json`, pnpm `node_modules/.pnpm/lock.yaml`,
// Yarn 1 `node_modules/.yarn-integrity`, Yarn 2+ `node_modules/.yarn-state.yml`,
// or under `nodeLinker: pnpm` its `node_modules/.store`, or under Plug'n'Play
// its `.pnp.cjs`);
// Bun leaves none (1.4.4, either linker), so its workspaces' dependencies
// are read where Node resolves them, and every package where its linker
// put it. The answer is a pure function of the
// files compared, so a match is kept in the cache dir under their stat
// identities (Bun's: each workspace's `node_modules` directory, which a
// relink or a replaced package moves) and a warm run only stats them.
import {
  lstatSync,
  readdirSync,
  realpathSync,
  readFileSync,
  readlinkSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { UserError } from '@vzn/vx'
import { readUtf8 } from './json.js'

const load = createRequire(import.meta.url)
const bunLock = (): typeof import('./bun.js') => load('./bun.js')
const npmLock = (): typeof import('./npm.js') => load('./npm.js')
const pnpmLock = (): typeof import('./pnpm.js') => load('./pnpm.js')
const yarnLock = (): typeof import('./yarn.js') => load('./yarn.js')

/** What the install left that disagrees with the lockfile; `dirs`: what the kept match stats too. */
interface Verdict {
  readonly mismatch?: string | undefined
  readonly dirs?: readonly string[]
  /** What could not be compared and is said, not refused; a run that says one keeps no match. */
  readonly warnings?: readonly string[]
  /** The install that fixes a mismatch, when not the manager's plain one. */
  readonly fix?: string
  /** Workspaces the install left out, each with its mismatch: refused only for their own tasks. */
  readonly leftOut?: ReadonlyMap<string, string>
}

interface InstallCheck {
  /** The record the install leaves, root-relative, any one of them; none: Bun. */
  readonly markers?: readonly string[]
  /** Whether `compare` reads the workspaces' folders: a record that names the ones it laid out (Yarn 1). */
  readonly workspaces?: (marker: string) => boolean
  readonly compare: (
    lock: string,
    parse: (text: string) => unknown,
    marker: { file: string; text: string } | undefined,
    root: string,
    workspaces: readonly string[],
  ) => Verdict
}

type Json = Record<string, unknown>
const obj = (v: unknown): Json =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {}

/**
 * What makes an npm entry and its installed record one version of other
 * bytes, if anything: a tarball's or a git source's integrity or
 * `resolved` (a git dependency records no integrity). A registry entry is
 * left out: a mirror rewrites its `resolved` alone, and a lockfile from
 * npm 6 keeps a sha1 integrity the install records as sha512.
 */
function otherBytes(want: Json, have: Json): string | undefined {
  // npm 12's patchedDependencies: the patch applied is part of the bytes.
  const [pw, ph] = [obj(want['patched'])['integrity'], obj(have['patched'])['integrity']]
  if (pw !== ph) return `${String(have['version'])} under another patch than the lockfile names`
  const [r, s] = [want['resolved'], have['resolved']]
  const source = (v: unknown): v is string =>
    typeof v === 'string' && !/^https?:/.test(v) && v.includes(':')
  if (!source(r) && !source(s)) return undefined
  if (r !== s)
    return `${String(s ?? have['version'])}, the lockfile names ${String(r ?? want['version'])}`
  const [a, b] = [want['integrity'], have['integrity']]
  if (typeof a === 'string' && typeof b === 'string' && a !== b)
    return `${String(s)} of another integrity than the lockfile names`
  return undefined
}

/**
 * npm's hidden lockfile: each installed path's version. A path the lockfile
 * leaves out, or one it names at another version, is another install; one
 * it names that the tree lacks too, when the install should have it: a
 * production dependency of a package or workspace the tree holds, or of
 * the root once every workspace is installed (`-w` installs neither the
 * other workspaces nor the root's own; `--omit=dev`, a platform's optional
 * package).
 */
function npmCompare(
  lockText: string,
  markerText: string,
  root: string,
  leftOut = new Map<string, string>(),
  fix: { cmd?: string } = {},
): string | undefined {
  const lock = obj(obj(JSON.parse(lockText))['packages'])
  // npm 10's install-strategy=linked keeps a dependant's link to the store
  // through every install, even to a version the lockfile moved off: named
  // to remove, since `npm install` alone never relinks it.
  const stale = (p: string): string => {
    if (
      statSync(path.join(root, 'node_modules', '.store'), { throwIfNoEntry: false }) !==
        undefined &&
      lstatSync(path.join(root, p), { throwIfNoEntry: false })?.isSymbolicLink() === true
    )
      fix.cmd = `rm ${p}\` and \`npm install`
    return p
  }
  const tree = obj(obj(JSON.parse(markerText))['packages'])
  // The record is not the tree: `npm install --dry-run` (npm 10.9) rewrites
  // it to the new lockfile and installs nothing.
  const stored = npmStore(root)
  for (const [p, raw] of Object.entries(tree)) {
    const version = obj(raw)['version']
    if (!p.includes('node_modules/') || typeof version !== 'string') continue
    const installed = versionAt(root, p)
    // `--package-lock-only` (npm 9-10) records every platform's optional
    // package; an install skips the ones for another machine.
    if (installed === undefined && elsewhere(obj(raw))) continue
    if (installed !== version && (installed !== undefined || !stored(p, version))) {
      return `${stale(p)} is ${installed === undefined ? 'not installed' : String(installed)}, node_modules/.package-lock.json names ${String(version)}`
    }
  }
  // npm 12's install-strategy=linked records the tree it linked: each
  // package once under node_modules/.store, every dependant's path a link
  // to it, none of them the lockfile's paths, so every run after a good
  // install refused. There the install is its set of name@version.
  const linked = Object.keys(tree).some((p) => p.startsWith('node_modules/.store/'))
  if (!linked) {
    const extra = unlisted(root, tree, lock)
    if (extra !== undefined)
      return `${stale(extra)} is installed, and node_modules/.package-lock.json does not list it`
  }
  const have = new Set<string>()
  if (linked) {
    const listed = new Map<string, Json[]>()
    for (const [p, raw] of Object.entries(lock)) {
      const version = obj(raw)['version']
      if (p.includes('node_modules/') && typeof version === 'string') {
        const id = `${nameAt(p)}@${version}`
        listed.set(id, [...(listed.get(id) ?? []), obj(raw)])
      }
    }
    for (const [p, raw] of Object.entries(tree)) {
      const version = obj(raw)['version']
      if (!p.startsWith('node_modules/.store/') || typeof version !== 'string') continue
      const id = `${nameAt(p)}@${version}`
      const entries = listed.get(id)
      if (entries === undefined) return `${id} is installed, and the lockfile does not list it`
      const other = otherBytes(entries[0]!, obj(raw))
      if (other !== undefined && entries.every((e) => otherBytes(e, obj(raw)) !== undefined))
        return `${id} is ${other}`
      have.add(id)
    }
  }
  for (const [p, raw] of linked ? [] : Object.entries(tree)) {
    const want = lock[p]
    if (want === undefined) return `${p} is installed, and the lockfile does not list it`
    const [w, t] = [obj(want), obj(raw)]
    // A workspace's own folder: its version is its package.json's, which
    // `npm ci` installs as is. A release bump the lockfile missed (changesets
    // leaves package-lock.json behind) refused every run after `npm ci`.
    const folder = !p.includes('node_modules/')
    // The version, or a link's target: a mirror rewrites `resolved` alone.
    if (
      (!folder && w['version'] !== t['version']) ||
      (w['version'] === undefined && w['resolved'] !== t['resolved'])
    ) {
      return `${p} is ${String(t['version'] ?? t['resolved'])}, the lockfile names ${String(w['version'] ?? w['resolved'])}`
    }
    // One version, other bytes: a tarball (`file:x.tgz`) or a git commit
    // the lockfile moved under an unchanged package.json version.
    const other = otherBytes(w, t)
    if (other !== undefined) return `${p} is ${other}`
  }
  const keys = { packages: new Set(Object.keys(lock)) }
  const workspaces = Object.values(lock)
    .map((e) => obj(e))
    .filter((e) => e['link'] === true && typeof e['resolved'] === 'string')
    .map((e) => e['resolved'] as string)
    .filter((t) => t in lock)
  const from = Object.keys(tree).filter((p) => obj(tree[p])['link'] !== true)
  if (workspaces.every((w) => w in tree)) from.push('')
  // A workspace the record lacks: `-w` left it out, or a pull added it after
  // the install. Where Node finds a dependency of it at another version than
  // the lockfile names, its task built against that copy and was saved
  // under the new lockfile's key: refused, for its own tasks only.
  const missing = workspaces.filter((w) => !(w in tree))
  for (const w of missing) {
    const fields = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']
    for (const name of fields.flatMap((f) => Object.keys(obj(obj(lock[w])[f])))) {
      if (leftOut.has(w)) break
      const at = npmLock().resolve(keys, w, name)
      const want = at === undefined ? undefined : obj(lock[at])['version']
      if (typeof want !== 'string') continue
      for (let d = w; ; d = path.posix.dirname(d)) {
        const where = d === '.' ? `node_modules/${name}` : `${d}/node_modules/${name}`
        const found = versionAt(root, where)
        if (found !== undefined) {
          // One version, other bytes: a git commit or tarball the lockfile moved.
          const other =
            found !== want || tree[where] === undefined
              ? undefined
              : otherBytes(obj(lock[at!]), obj(tree[where]))
          if (found !== want)
            leftOut.set(w, `${w}'s ${name} is ${found}, the lockfile names ${want}`)
          else if (other !== undefined) leftOut.set(w, `${w}'s ${name} is ${other}`)
          break
        }
        if (d === '.') break
      }
    }
  }
  for (const p of from) {
    for (const name of Object.keys(obj(obj(lock[p])['dependencies']))) {
      const at = npmLock().resolve(keys, p, name)
      if (at === undefined) continue
      const e = obj(lock[at])
      // A workspace's link is no store package: the workspace is on disk.
      if (
        linked
          ? e['link'] === true || have.has(`${nameAt(at)}@${String(e['version'])}`)
          : at in tree
      )
        continue
      if (e['dev'] === true || e['optional'] === true || e['devOptional'] === true) continue
      return `${at} is not installed`
    }
  }
  return undefined
}

/**
 * A package folder on disk the record leaves out, in a `node_modules` the
 * record or a workspace holds. The record is not the tree: `npm install
 * --package-lock-only` and `--dry-run` rewrite it to the new lockfile and
 * leave a dropped nested copy where Node still resolves it first.
 */
function unlisted(root: string, tree: Json, lock: Json): string | undefined {
  const dirs = new Set(['node_modules'])
  // Only a name the lockfile places: a generator's own folder
  // (`@generated/*`) is no install, and `npm install` cannot remove it.
  const placed = new Set(
    Object.keys(lock)
      .filter((p) => p.includes('node_modules/'))
      .map(nameAt),
  )
  for (const [p, e] of [...Object.entries(tree), ...Object.entries(lock)]) {
    if (p === '' || p.startsWith('..')) continue
    // A package's own folder, which a dedupe can empty of record entries; a
    // workspace's link names its folder, listed by the folder's path.
    const at = p.lastIndexOf('node_modules/')
    // A workspace folder a `git rm` left (its gitignored node_modules
    // stayed): npm 10 records it extraneous and lays its dependencies there
    // on every install without recording them, and no task resolves from it.
    const gone = at < 0 && obj(e)['extraneous'] === true
    if (obj(e)['link'] !== true && !gone) dirs.add(`${p}/node_modules`)
    if (at >= 0) dirs.add(p.slice(0, at + 'node_modules'.length))
  }
  const names = (dir: string): string[] => {
    try {
      return readdirSync(path.join(root, dir)).filter((n) => !n.startsWith('.'))
    } catch {
      return []
    }
  }
  // npm 10's install-strategy=linked records the lockfile's paths and links
  // each dependant's own copy from node_modules/.store: such a link is the
  // install when it is the version the lockfile resolves for its folder.
  const store = statSync(path.join(root, 'node_modules', '.store'), { throwIfNoEntry: false })
  const keys = { packages: new Set(Object.keys(lock)) }
  for (const dir of dirs) {
    for (const name of names(dir)) {
      const ids = name.startsWith('@') ? names(`${dir}/${name}`).map((n) => `${name}/${n}`) : [name]
      for (const id of ids) {
        const at = `${dir}/${id}`
        // Only a package: a tool's folder or an emptied one is none.
        if (at in tree || !placed.has(id)) continue
        const found = versionAt(root, at)
        if (found === undefined) continue
        if (store?.isDirectory() === true) {
          const owner = dir === 'node_modules' ? '' : dir.slice(0, -'/node_modules'.length)
          const want = obj(lock[npmLock().resolve(keys, owner, id) ?? ''])
          if (want['version'] === found) continue
          // A workspace, linked to its folder (its own `a -> ..` too).
          if (
            want['link'] === true &&
            realOf(path.join(root, at)) === realOf(path.join(root, String(want['resolved'])))
          )
            continue
        }
        return at
      }
    }
  }
  return undefined
}

/**
 * Whether a record entry's `os` / `cpu` / `libc` leave this machine out, as
 * npm reads them: any `!name` that is this machine, or a list of names
 * none of which is.
 */
function elsewhere(e: Json): boolean {
  const excludes = (field: string, value: string): boolean => {
    const list = e[field]
    if (!Array.isArray(list)) return false
    const names = list.filter((n): n is string => typeof n === 'string')
    if (names.includes(`!${value}`)) return true
    const only = names.filter((n) => !n.startsWith('!'))
    return only.length > 0 && !only.includes(value)
  }
  const c = process.platform === 'linux' && Array.isArray(e['libc']) ? hostLibc() : null
  return (
    excludes('os', process.platform) ||
    excludes('cpu', process.arch) ||
    (c !== null && excludes('libc', c))
  )
}

let libc: string | null | undefined
/** `glibc` or `musl`, as npm names this Linux's C library; null when unknown. */
function hostLibc(): string | null {
  if (libc !== undefined) return libc
  try {
    const report = process.report?.getReport() as
      | { header?: { glibcVersionRuntime?: string } }
      | undefined
    const header = report?.header
    libc = header === undefined ? null : header.glibcVersionRuntime === undefined ? 'musl' : 'glibc'
  } catch {
    libc = null
  }
  return libc
}

/** The package name a `node_modules/` path ends in. */
const nameAt = (p: string): string =>
  p.slice(p.lastIndexOf('node_modules/') + 'node_modules/'.length)

/**
 * npm's `install-strategy=linked` (npm 10.9): the record keeps the hoisted
 * paths, and each package sits in `node_modules/.store/<name>@<version>-<hash>`,
 * linked only where something depends on it. Whether a recorded path's
 * package is in the store at that version; never without a store.
 */
function npmStore(root: string): (p: string, version: string) => boolean {
  const store = path.join(root, 'node_modules', '.store')
  if (statSync(store, { throwIfNoEntry: false })?.isDirectory() !== true) return () => false
  const listed = new Map<string, readonly string[]>()
  return (p, version) => {
    const name = p.slice(p.lastIndexOf('node_modules/') + 'node_modules/'.length)
    const slash = name.lastIndexOf('/')
    const dir = slash === -1 ? store : path.join(store, name.slice(0, slash))
    let names = listed.get(dir)
    if (names === undefined) {
      try {
        names = readdirSync(dir)
      } catch {
        names = []
      }
      listed.set(dir, names)
    }
    // `<name>@<version>-<22 base64url>`: a prerelease's `1.0.0-beta.1-…` is not 1.0.0's.
    const prefix = `${name.slice(slash + 1)}@${version}-`
    return names.some((n) => n.startsWith(prefix) && /^[\w-]{22}$/.test(n.slice(prefix.length)))
  }
}

/**
 * A package key without its peers: the hoisted linker lays one copy where
 * importers want it with other peers, under the key of one of them, every
 * install alike (walk seed 6519, pnpm 12.18). The copy finds its peers by
 * Node's walk, which its own dependencies' check reads. Its patch stays.
 */
const unpeered = (key: string): string => {
  const at = key.indexOf('(')
  if (at === -1) return key
  // Top-level groups, a peer's own peers nested: `(a@1(b@2))(patch_hash=…)`.
  let out = key.slice(0, at)
  let depth = 0
  let start = at
  for (let i = at; i < key.length; i++) {
    if (key[i] === '(') {
      if (depth++ === 0) start = i
    } else if (key[i] === ')' && --depth === 0) {
      const group = key.slice(start, i + 1)
      // A patch is the copy's own bytes, not a peer.
      if (group.startsWith('(patch_hash=')) out += group
    }
  }
  return out
}

/** A workspace's dependency in a message; the root's dir is `.`. */
const whose = (dir: string): string => (dir === '.' || dir === '' ? "the root's" : `${dir}'s`)

/**
 * pnpm's current lockfile (`node_modules/.pnpm/lock.yaml`): what each
 * importer it installed links, and every package it installed. A filtered
 * or `--prod` install records less, so only a disagreement, an extra
 * package an importer reaches or a missing dependency of an included field
 * counts.
 */
function pnpmCompare(
  want: import('./pnpm.js').Lockfile,
  markerText: string,
  root: string,
  leftOut = new Map<string, string>(),
): string | undefined {
  const tree = pnpmLock().parseLockfile(markerText)
  // The isolated linker links every installed workspace's dependencies in
  // its own node_modules; the hoisted one may leave it none.
  let modules = ''
  try {
    modules = readUtf8(path.join(root, 'node_modules', '.modules.yaml'))
  } catch {
    // None: judged as hoisted, the safe side.
  }
  const isolated = /"nodeLinker":\s*"isolated"/.test(modules)
  // A pulled devDependency nobody installed: Node found another copy up the
  // tree, and the build was saved under the new lockfile's key. A `--prod`
  // install records `devDependencies: false`.
  const devIncluded = /devDependencies"?:\s*true/.test(modules)
  const hoisted = hoistedAt(modules, root)
  // pnpm 12.18's filtered install under the hoisted linker can keep the
  // folders an earlier install recorded beside its own (walk seed 3638):
  // what is there is not known.
  if (hoisted?.twice !== undefined) return hoisted.twice
  const skipped = new Set<string>()
  for (const [importer, deps] of tree.importers) {
    const wanted = want.importers.get(importer)
    // A workspace a checkout removed: a filtered install keeps its record
    // (its node_modules is gitignored, so it stays), and what it alone
    // reaches was refused until an unfiltered install, though pnpm said
    // "Already up to date".
    // The root is always a workspace: a lockfile with no root dependencies
    // may list no `.`, and what the record still links there counts.
    if (wanted === undefined) {
      if (importer !== '.' && importer !== '') skipped.add(importer)
      continue
    }
    // A workspace a `--filter` install left out: pnpm 11.29 records it as
    // `docs: {}`, pnpm 11.28 keeps what an earlier install recorded, so after
    // a checkout every run was refused over a workspace never installed.
    if (
      (deps.size === 0 || isolated) &&
      statSync(path.join(root, importer, 'node_modules'), { throwIfNoEntry: false }) === undefined
    ) {
      skipped.add(importer)
      continue
    }
    for (const [name, version] of deps) {
      const w = wanted.get(name)
      if (w === undefined)
        return `${whose(importer)} ${name} is installed, and the lockfile does not list it`
      if (w !== version) return `${whose(importer)} ${name} is ${version}, the lockfile names ${w}`
    }
    const needed = new Set(
      (want.sections.get(importer) ?? '')
        .split('\n')
        .filter(
          (l) =>
            l.startsWith('dependencies\0') || (devIncluded && l.startsWith('devDependencies\0')),
        )
        .map((l) => l.slice(l.indexOf('\0') + 1)),
    )
    for (const name of needed) {
      if (!deps.has(name)) return `${whose(importer)} ${name} ${wanted.get(name)} is not installed`
    }
    // A filtered install can lay a workspace's dependencies from another
    // lockfile and keep its record: where the hoisted linker put them says
    // what Node finds (walk seed 3628, pnpm 12.18).
    for (const [name, version] of hoisted === undefined ? [] : deps) {
      if (/^(link|file|workspace):/.test(version)) continue
      const found = hoisted!.find(importer === '' ? '.' : importer, name)
      const key = pnpmLock().snapshotKey(want, name, version)
      if (found !== undefined && unpeered(found) !== unpeered(key))
        return `${whose(importer)} ${name} is ${found.slice(name.length + 1)}, the lockfile names ${version}`
    }
  }
  // A workspace the record lacks (a pull added it after the install) or a
  // filtered install left without its own node_modules: Node walks up to a
  // hoisted copy (`shamefullyHoist`, the hoisted linker), its task built
  // against that and was saved under the new lockfile's key. Refused, for
  // its own tasks only.
  for (const [importer, deps] of want.importers) {
    if (
      importer === '.' ||
      importer === '' ||
      (tree.importers.has(importer) && !skipped.has(importer))
    )
      continue
    for (const [name, spec] of deps) {
      const version = registryVersion(spec)
      if (version === undefined) continue
      const found = foundFrom(root, importer, name)
      if (found !== undefined && found !== version) {
        leftOut.set(importer, `${importer}'s ${name} is ${found}, the lockfile names ${version}`)
        break
      }
    }
  }
  // The global virtual store (`enableGlobalVirtualStore`) names its folders
  // by a hash of each package's graph, not by key, so `storeLinks` finds
  // none: after a lockfile-only override, is-odd still linked the record's
  // is-number and the build was saved under the new key (walk seed 2105,
  // pnpm 12.18). Its links decide.
  const virtualStore = /"virtualStoreDir":\s*"([^"]*)"/.exec(modules)?.[1]
  if (hoisted === undefined && virtualStore !== undefined && virtualStore !== '.pnpm') {
    const linked = linkedVersions(
      root,
      want,
      [...tree.importers.keys()].filter((i) => !skipped.has(i)),
    )
    if (linked !== undefined) return linked
  }
  // Only what an importer reaches: `pnpm add`, `update` and `remove` keep
  // the package they replaced in the record until a plain `pnpm install`.
  const linkedAsLockfile = storeLinks(root, want, tree, modules)
  const seen = new Set<string>()
  const queue = [...tree.importers].filter(([i]) => !skipped.has(i)).map(([, deps]) => deps)
  for (let deps = queue.pop(); deps !== undefined; deps = queue.pop()) {
    for (const [name, version] of deps) {
      const key = pnpmLock().snapshotKey(tree, name, version)
      const reached = tree.snapshots.get(key)
      if (reached === undefined || seen.has(key)) continue
      if (!want.snapshots.has(key)) return `${key} is installed, and the lockfile does not list it`
      // One key, other bytes: a local tarball rebuilt, or a pnpm 12
      // registry revision (`pnpm update --patches`), keeps the version.
      const paren = key.indexOf('(')
      const pkg = tree.resolutions.has(key) || paren === -1 ? key : key.slice(0, paren)
      const [had, wanted] = [tree.resolutions.get(pkg), want.resolutions.get(pkg)]
      if (had !== undefined && wanted !== undefined && had !== wanted)
        return `${pkg} is installed from other bytes than the lockfile names`
      seen.add(key)
      const next = linkedAsLockfile(key, reached)
      if (typeof next === 'string') return next
      queue.push(next ?? reached)
    }
  }
  return undefined
}

/**
 * Each importer's dependencies and theirs, as Node finds them from the
 * links: a version other than the lockfile's is the stale install.
 */
function linkedVersions(
  root: string,
  want: import('./pnpm.js').Lockfile,
  importers: readonly string[],
): string | undefined {
  const seen = new Set<string>()
  const queue: [from: string, deps: ReadonlyMap<string, string>, who: string][] = []
  for (const importer of importers) {
    const deps = want.importers.get(importer)
    if (deps !== undefined)
      queue.push([path.join(root, importer, 'node_modules'), deps, whose(importer)])
  }
  for (let next = queue.pop(); next !== undefined; next = queue.pop()) {
    const [from, deps, who] = next
    for (const [name, version] of deps) {
      if (/^(link|file|workspace):/.test(version)) continue
      const key = pnpmLock().snapshotKey(want, name, version)
      if (!key.startsWith(`${name}@`)) continue
      let real: string
      try {
        real = realpathSync(path.join(from, name))
      } catch {
        continue
      }
      const found = versionAt(real, '.')
      const named = key.slice(name.length + 1).replace(/\(.*$/, '')
      if (found !== undefined && found !== named)
        return `${who} ${name} is ${found}, the lockfile names ${named}`
      const reached = want.snapshots.get(key)
      if (reached === undefined || seen.has(real)) continue
      seen.add(real)
      queue.push([real.slice(0, -name.length - 1), reached, `${key}'s`])
    }
  }
  return undefined
}

/**
 * pnpm 11's filtered install relinks a package's dependency to the version
 * a checkout's lockfile names but keeps the old one in its record under the
 * same key (`launch-editor@2.14.1`'s shell-quote: 1.12.0 recorded, 1.10.0
 * linked), so every run was refused until an unfiltered install. Where the
 * record and the lockfile disagree on a package's dependencies, its links
 * in `node_modules/.pnpm` decide: the lockfile's, when each one links there,
 * and a mismatch when one still links to the record's.
 */
function storeLinks(
  root: string,
  want: import('./pnpm.js').Lockfile,
  tree: import('./pnpm.js').Lockfile,
  modules: string,
): (
  key: string,
  reached: ReadonlyMap<string, string>,
) => ReadonlyMap<string, string> | string | undefined {
  const store = path.join(root, 'node_modules', '.pnpm')
  const max = Number(/"virtualStoreDirMaxLength":\s*(\d+)/.exec(modules)?.[1] ?? 120)
  // pnpm's `depPathToFilename` (lockfile v9 keys): a long or mixed-case
  // name is cut and its sha256 appended.
  const dirOf = (key: string): string | undefined => {
    if (key.startsWith('/')) return undefined
    const flat = key.replace(/[\\/:*?"<>|#]/g, '+')
    const name = flat.includes('(') ? flat.replace(/\)$/, '').replace(/\)\(|\(|\)/g, '_') : flat
    if (name.length <= max && name === name.toLowerCase()) return name
    if (name.startsWith('file+')) return undefined
    const hash = new Bun.CryptoHasher('sha256').update(name).digest('hex').slice(0, 32)
    return `${name.slice(0, max - 33)}_${hash}`
  }
  const local = (v: string): boolean => /^(link|file|workspace):/.test(v)
  const hoisted = hoistedAt(modules, root)
  return (key, reached) => {
    const wanted = want.snapshots.get(key)
    if (wanted === undefined) return undefined
    const moved = [...new Set([...reached.keys(), ...wanted.keys()])].filter(
      (n) => reached.get(n) !== wanted.get(n),
    )
    if (hoisted !== undefined) {
      // The hoisted linker records where it put each package: Node finds a
      // dependency walking up from there. Each copy finds its own, and one
      // finding another version than the lockfile names is the stale
      // install, whatever the record says: a filtered install hoists over a
      // nested copy it does not lay (walk seed 3810, pnpm 12.18).
      const folders = hoisted.locations.get(key) ?? []
      if (folders.length === 0) return undefined
      for (const [name, v] of wanted) {
        if (local(v)) continue
        const next = pnpmLock().snapshotKey(want, name, v)
        for (const from of folders) {
          const found = hoisted.find(from, name)
          if (found !== undefined && unpeered(found) !== unpeered(next))
            return `${key}'s ${name} is ${found.slice(name.length + 1)}, the lockfile names ${v}`
        }
      }
      if (moved.length === 0) return undefined
      for (const name of moved) {
        const [v, had] = [wanted.get(name), reached.get(name)]
        if (v === undefined || had === undefined || local(v) || local(had)) return undefined
        const next = pnpmLock().snapshotKey(want, name, v)
        if (folders.some((from) => hoisted.find(from, name) !== next) || !tree.snapshots.has(next))
          return undefined
      }
      return wanted
    }
    if (moved.length === 0) return undefined
    const dir = dirOf(key)
    if (dir === undefined) return undefined
    for (const name of moved) {
      const link = path.join(store, dir, 'node_modules', name)
      const v = wanted.get(name)
      const had = reached.get(name)
      if ((v !== undefined && local(v)) || (had !== undefined && local(had))) return undefined
      let target: string | undefined
      try {
        target = path.resolve(path.dirname(link), readlinkSync(link))
      } catch {
        target = undefined
      }
      if (v === undefined) {
        if (target !== undefined) return undefined
        continue
      }
      const next = pnpmLock().snapshotKey(want, name, v)
      // Still linked where the record says: an override (`is-odd>is-number`)
      // moved to a version installed for another package added no package.
      if (had !== undefined) {
        const was = dirOf(pnpmLock().snapshotKey(tree, name, had))
        if (
          was !== undefined &&
          was !== dirOf(next) &&
          target === path.join(store, was, 'node_modules', name)
        )
          return `${key}'s ${name} is ${had}, the lockfile names ${v}`
      }
      // The walk goes on through the record: a dependency it lacks is unchecked.
      if (!tree.snapshots.has(next)) return undefined
      const to = dirOf(next)
      if (to === undefined || target !== path.join(store, to, 'node_modules', name))
        return undefined
    }
    return wanted
  }
}

/**
 * The hoisted linker's `hoistedLocations` (`.modules.yaml`, JSON): each
 * snapshot key's folders, and the key Node finds for a name from a folder.
 */
function hoistedAt(
  modules: string,
  root: string,
):
  | {
      locations: ReadonlyMap<string, readonly string[]>
      find: (from: string, name: string) => string | undefined
      /** Two keys it places in one folder: the record of a filtered install over another. */
      twice?: string
    }
  | undefined {
  let raw: unknown
  try {
    raw = JSON.parse(modules)
  } catch {
    return undefined
  }
  const m = obj(raw)
  if (m['nodeLinker'] !== 'hoisted') return undefined
  const locations = new Map<string, readonly string[]>()
  const at = new Map<string, string>()
  let twice: string | undefined
  for (const [key, dirs] of Object.entries(obj(m['hoistedLocations']))) {
    if (!Array.isArray(dirs)) continue
    const list = dirs.filter((d): d is string => typeof d === 'string')
    locations.set(key, list)
    for (const d of list) {
      const other = at.get(d)
      if (other !== undefined && other !== key)
        twice ??= `${other} and ${key} are both recorded at ${d}`
      at.set(d, key)
    }
  }
  // pnpm 12.18's filtered install can empty a nested folder it keeps
  // recording (walk seeds 3619, 4423): a nested copy is looked for on disk,
  // and Node walks on past one that is gone. A root-level copy is trusted.
  const there = new Map<string, boolean>()
  const present = (dir: string): boolean => {
    let seen = there.get(dir)
    if (seen === undefined) {
      seen = statSync(path.join(root, dir, 'package.json'), { throwIfNoEntry: false }) !== undefined
      there.set(dir, seen)
    }
    return seen
  }
  const find = (from: string, name: string): string | undefined => {
    for (let d = from; ; d = path.posix.dirname(d)) {
      if (path.posix.basename(d) === 'node_modules') continue
      const dir = d === '.' ? `node_modules/${name}` : `${d}/node_modules/${name}`
      const key = at.get(dir)
      if (key !== undefined && (d === '.' || present(dir))) return key
      if (d === '.') return undefined
    }
  }
  return twice === undefined ? { locations, find } : { locations, find, twice }
}

/**
 * Yarn 1's integrity file: each entry it installed and from where. An
 * entry the lockfile lists elsewhere or not at all counts, and so does one
 * it lists that the file lacks, unless the install recorded a flag that
 * leaves entries out (`--production`: every dev entry; `--focus`).
 */
function yarnClassicCompare(
  lock: import('./yarn.js').Lockfile,
  markerText: string,
  root: string,
  workspaces: readonly string[],
  leftOut: Map<string, string>,
  fix: { cmd?: string },
): string | undefined {
  const record = obj(JSON.parse(markerText))
  const tree = obj(record['lockfileEntries'])
  const resolved = (d: string): string =>
    lock.entries.get(lock.descriptors.get(d)!)!.resolution.split('\0')[1]!
  for (const [d, url] of Object.entries(tree)) {
    if (!lock.descriptors.has(d)) return `${d} is installed, and the lockfile does not list it`
    if (resolved(d) !== url)
      return `${d} is installed from ${String(url)}, the lockfile names ${resolved(d)}`
  }
  // yarn.lock moves only for a range it did not hold: a pull that adds a
  // workspace, or moves one's range to a version another workspace already
  // locks, changes nothing above. Node found the copy the last install laid
  // out, the task built against it and was saved under the key the new
  // range names. So each workspace's dependencies are read where Node finds
  // them. One the install laid out refuses the run; one it did not (named
  // in no `topLevelPatterns`) only its own tasks.
  const installed = new Set(
    Array.isArray(record['topLevelPatterns']) ? record['topLevelPatterns'].map(String) : [],
  )
  const production = Array.isArray(record['flags']) && record['flags'].includes('production')
  const fields = production
    ? ['dependencies', 'optionalDependencies']
    : ['dependencies', 'devDependencies', 'optionalDependencies']
  for (const dir of workspaces) {
    let manifest: Json
    try {
      manifest = obj(JSON.parse(readUtf8(path.join(root, dir, 'package.json'))))
    } catch {
      continue
    }
    const laidOut =
      dir === '.' ||
      dir === '' ||
      installed.has(`${String(manifest['name'])}@${String(manifest['version'])}`)
    for (const [name, range] of fields.flatMap((f) => Object.entries(obj(manifest[f])))) {
      const id = lock.descriptors.get(`${name}@${String(range)}`)
      const want = id === undefined ? undefined : clean(lock.entries.get(id)?.version)
      if (want === undefined) continue
      const found = foundFrom(root, dir, name)
      if (found === undefined || found === want) continue
      const mismatch = `${whose(dir)} ${name} is ${found}, the lockfile names ${want}`
      if (laidOut) {
        // Yarn 1 checks its integrity file alone, which names no
        // workspace's request: a plain install says "Already up-to-date"
        // and leaves the copy as it was.
        fix.cmd = 'yarn install --check-files'
        return mismatch
      }
      leftOut.set(dir, mismatch)
      break
    }
  }
  const flags = record['flags']
  if (
    !Array.isArray(flags) ||
    flags.some((f) => f === 'production' || String(f).startsWith('focus'))
  ) {
    return undefined
  }
  for (const d of lock.descriptors.keys()) {
    if (!(d in tree)) return `${d} is not installed`
  }
  return undefined
}

/** Whether `file` was written after Yarn's install state; a failed stat says yes. */
function newerThanState(root: string, file: string): boolean {
  try {
    const state = statSync(path.join(root, 'node_modules', '.yarn-state.yml')).mtimeMs
    return statSync(path.join(root, file)).mtimeMs > state
  } catch {
    return true
  }
}

/**
 * Whether Yarn's install state names yarn.lock as it is now: it keeps its
 * lockFileChecksum, sha512 of a format number and the text (1 in Yarn 2
 * and 3, 3 in Yarn 4.19). Undefined when no state tells. An install
 * writes yarn.lock before .yarn-state.yml; `--mode=update-lockfile` writes
 * yarn.lock and then this record from it, installing nothing.
 */
function installedFrom(root: string): boolean | undefined {
  let stored: string | undefined
  let rewritten = false
  // As Yarn hashes it: the bytes, a byte order mark included.
  let bytes: Uint8Array | undefined
  try {
    const file = path.join(root, '.yarn', 'install-state.gz')
    const installed = statSync(path.join(root, 'node_modules', '.yarn-state.yml')).mtimeMs
    const locked = statSync(path.join(root, 'yarn.lock')).mtimeMs
    rewritten = locked > installed && statSync(file).mtimeMs >= locked
    bytes = readFileSync(path.join(root, 'yarn.lock'))
    const state = Bun.gunzipSync(readFileSync(file))
    stored = /lockFileChecksum[^0-9a-f]{1,8}([0-9a-f]{128})/.exec(
      new TextDecoder('latin1').decode(state),
    )?.[1]
  } catch {
    // None, or another place (installStatePath): it cannot tell.
  }
  if (stored === undefined || bytes === undefined) return undefined
  for (let format = 0; format < 10; format++)
    if (new Bun.CryptoHasher('sha512').update(`${format}`).update(bytes).digest('hex') === stored)
      return rewritten ? undefined : true
  return false
}

/**
 * Yarn 2+'s node_modules state: the packages it installed by locator. A
 * locator the lockfile does not resolve to is another install; a missing
 * one may be a platform's optional package, so only the extra counts.
 * Then each workspace the state lists (a focused install lists only
 * those it installed): its registry dependencies where Node resolves
 * them. A pull that moves a workspace to a version another package
 * already holds leaves no extra locator, only the old copy where the
 * workspace loads it.
 */
function yarnBerryCompare(
  lock: import('./yarn.js').Lockfile,
  markerText: string,
  root: string,
): Verdict {
  const listed = new Set<string>()
  /** Each location the state lists → the locator installed there. */
  const at = new Map<string, string>()
  let current: string | undefined
  for (const line of markerText.split('\n')) {
    const loc = /^ {4}- "?(.*?)"?$/.exec(line)
    if (loc !== null) {
      if (current !== undefined) at.set(loc[1]!, current)
      continue
    }
    const m = /^"?([^\s"].*?)"?:$/.exec(line)
    if (m === null) continue
    current = undefined
    if (m[1] === '__metadata') continue
    // A virtual locator is its package's, per peer set.
    const locator = m[1]!.replace(/@virtual:[^#]+#/, '@')
    if (!lock.entries.has(locator))
      return { mismatch: `${locator} is installed, and the lockfile does not list it` }
    listed.add(locator)
    current = locator
  }
  let rc: string | undefined
  try {
    rc = readUtf8(path.join(root, yarnLock().YARNRC))
  } catch {
    // None: no catalog to read.
  }
  const catalogs = yarnLock().catalogsOf(rc)
  // A focused install (`yarn workspaces focus`) lists the root without its
  // dependencies, and the focused workspaces maybe without their dev ones:
  // what Node finds above them is another package's copy (probed on babel,
  // Yarn 4.19). So those are read only after a full install. A workspace it
  // does not list (a focus left it out, or a pull added it) is read always:
  // where Node finds the root's copy at another version, its task built
  // against it and was saved under the new key. A full install apart from
  // what a pull added lists the rest: yarn.lock changed since it (Yarn's
  // own record says so first; a checkout or cache restore moves every
  // mtime), and each unlisted workspace's package.json is newer.
  const unlisted = new Set(
    [...lock.workspaces].filter(([, id]) => !listed.has(id)).map(([dir]) => dir),
  )
  const from = unlisted.size > 0 ? installedFrom(root) : undefined
  const pulled = from === false || (from === undefined && newerThanState(root, 'yarn.lock'))
  const full =
    unlisted.size === 0 ||
    (pulled && [...unlisted].every((dir) => newerThanState(root, `${dir}/package.json`)))
  // Under `nmHoistingLimits` a full install lists only the workspaces
  // another one links (walk seed 4832, Yarn 4.19), and none takes its
  // dependencies from above it: each listed one is read too.
  const limited = /^nmHoistingLimits:\s*["']?(workspaces|dependencies)/m.test(rc ?? '')
  const skip = (dir: string) => !full && !limited && !unlisted.has(dir)
  const leftOut = new Map<string, string>()
  const direct = yarnLock().directVersions(lock, catalogs)
  // A pull that adds a patch: the unpatched copy, at the version the patch
  // names, sits where Yarn installs the patched one, and the lockfile lists
  // both, so neither the version nor an extra locator tells them apart.
  for (const [dir, patched] of yarnLock().directPatches(lock, catalogs)) {
    if (skip(dir)) continue
    for (const [name, locator] of patched) {
      for (let d = dir; ; d = path.posix.dirname(d)) {
        const installed = at.get(d === '.' ? `node_modules/${name}` : `${d}/node_modules/${name}`)
        if (installed !== undefined) {
          if (installed !== locator) {
            const mismatch = `${whose(dir)} ${name} is ${installed}, the lockfile names ${locator}`
            if (!unlisted.has(dir)) return { mismatch }
            if (!leftOut.has(dir)) leftOut.set(dir, mismatch)
          }
          break
        }
        if (d === '.') break
      }
    }
  }
  for (const [dir] of lock.workspaces) {
    if (skip(dir)) continue
    for (const [name, version] of direct.get(dir)!) {
      for (let d = dir; ; d = path.posix.dirname(d)) {
        const folder = d === '.' ? `node_modules/${name}` : `${d}/node_modules/${name}`
        const installed = versionAt(root, folder)
        if (installed !== undefined) {
          if (installed !== version) {
            const mismatch = `${whose(dir)} ${name} is ${installed}, the lockfile names ${version}`
            // A copy the state does not list, or lists at another version,
            // is another tool's (a teammate's `npm install`): Yarn trusts its
            // state and never relays it, so `yarn install` alone left the
            // refusal (walk seeds 7123 and 7533, Yarn 4.19).
            const recorded = at.get(folder)
            if (!unlisted.has(dir))
              return recorded !== undefined && lock.entries.get(recorded)?.version === installed
                ? { mismatch }
                : { mismatch, fix: `rm -rf ${folder}\` and \`yarn install` }
            if (!leftOut.has(dir)) leftOut.set(dir, mismatch)
          }
          break
        }
        if (d === '.') break
      }
    }
  }
  // Each package's own dependencies where Node finds them in the layout the
  // state records: a `resolutions` override moving one to a version another
  // package holds leaves no extra locator either.
  const wanted = dependencyTargets(lock, root)
  const workspaceIds = new Set(lock.workspaces.values())
  for (const [loc, locator] of at) {
    if (workspaceIds.has(locator)) continue
    for (const name of lock.entries.get(locator)!.installed.keys()) {
      for (let d = loc; ; d = path.posix.dirname(d)) {
        if (path.posix.basename(d) === 'node_modules') continue
        const installed = at.get(d === '.' ? `node_modules/${name}` : `${d}/node_modules/${name}`)
        if (installed !== undefined) {
          const mismatch = wanted(locator, name, installed)
          if (mismatch !== undefined) return { mismatch }
          break
        }
        if (d === '.') break
      }
    }
  }
  // The catalogs and overrides it read: an edit naming another entry, before
  // the install, leaves yarn.lock and the state as they were.
  return { dirs: [yarnLock().YARNRC, 'package.json'], leftOut }
}

/**
 * Judges a locked package's `name` dependency found at another entry: the
 * mismatch when the lockfile, under the root manifest's `resolutions`,
 * names other entries.
 */
function dependencyTargets(
  lock: import('./yarn.js').Lockfile,
  root: string,
): (id: string, name: string, found: string) => string | undefined {
  let manifest: string | undefined
  try {
    manifest = readUtf8(path.join(root, 'package.json'))
  } catch {
    // None: no override to read.
  }
  const resolutions = yarnLock().resolutionsOf(manifest)
  return (id, name, found) => {
    const e = lock.entries.get(id)!
    const want = yarnLock().dependencyTargets(lock, resolutions, id, name, e.installed.get(name)!)
    if (want.length === 0 || want.includes(found)) return undefined
    const names = want.map((w) => lock.entries.get(w)!.version).join(', ')
    return `${e.name} ${e.version}'s ${name} is ${lock.entries.get(found)!.version}, the lockfile names ${names}`
  }
}

/**
 * Yarn 2+'s `nodeLinker: pnpm` store, which writes no .yarn-state.yml: one
 * directory per locator, its name ending in the first 10 hex of the
 * locator's hash (Yarn's `slugifyLocator`). One no lockfile entry hashes
 * to is another install's; a peer set's copy (`-virtual-`) names none.
 */
function yarnStoreCompare(lock: import('./yarn.js').Lockfile, root: string): Verdict {
  const sha = (s: string): string => new Bun.CryptoHasher('sha512').update(s).digest('hex')
  const hashes = new Map<string, string>()
  for (const locator of lock.entries.keys()) {
    const at = locator.indexOf('@', 1)
    const ident = locator.slice(0, at)
    const slash = ident.startsWith('@') ? ident.indexOf('/') : -1
    const identHash =
      slash === -1 ? sha(ident) : sha(ident.slice(1, slash) + ident.slice(slash + 1))
    hashes.set(sha(identHash + locator.slice(at + 1)).slice(0, 10), locator)
  }
  const store = path.join(root, 'node_modules', '.store')
  const held: [string, string][] = []
  for (const dir of readdirSync(store)) {
    const m = /-([0-9a-f]{10})$/.exec(dir)
    if (m === null || dir.endsWith(`-virtual-${m[1]}`)) continue
    const id = hashes.get(m[1]!)
    if (id === undefined)
      return {
        mismatch: `node_modules/.store/${dir} is installed, and the lockfile does not list it`,
      }
    held.push([dir, id])
  }
  // A store folder is named by its own locator alone: a pull that moves what
  // one of its dependencies resolves to (a `resolutions` override, a bump of
  // a shared range) to a version the store holds leaves its old link.
  const wanted = dependencyTargets(lock, root)
  for (const [dir, id] of held) {
    for (const name of lock.entries.get(id)!.installed.keys()) {
      let to: string
      try {
        to = readlinkSync(path.join(store, dir, 'node_modules', name))
      } catch {
        continue
      }
      const found = hashes.get(/-([0-9a-f]{10})\/package$/.exec(to)?.[1] ?? '')
      const mismatch = found === undefined ? undefined : wanted(id, name, found)
      if (mismatch !== undefined) return { mismatch }
    }
  }
  // A pull that bumps a version another workspace still uses adds no
  // package to the store: each workspace's links are what changed, so they
  // are read where Node finds them (Yarn 4.19, walk seed 2001). One with no
  // node_modules of its own (a focus left it out) refuses only its tasks.
  let rc: string | undefined
  try {
    rc = readUtf8(path.join(root, yarnLock().YARNRC))
  } catch {
    // None: no catalog to read.
  }
  const leftOut = new Map<string, string>()
  // A relink rewrites a workspace's node_modules and no marker; an override
  // moved to an entry yarn.lock already keys leaves it byte for byte.
  const dirs = [yarnLock().YARNRC, 'package.json']
  for (const [dir, deps] of yarnLock().directVersions(lock, yarnLock().catalogsOf(rc))) {
    dirs.push(path.posix.join(dir, 'node_modules'))
    const own =
      dir === '.' ||
      statSync(path.join(root, dir, 'node_modules'), { throwIfNoEntry: false }) !== undefined
    for (const [name, version] of deps) {
      const found = foundFrom(root, dir, name)
      if (found === undefined || found === version) continue
      const mismatch = `${whose(dir)} ${name} is ${found}, the lockfile names ${version}`
      if (own) return { mismatch }
      leftOut.set(dir, mismatch)
      break
    }
  }
  return { dirs, leftOut }
}

/**
 * Yarn 2+'s Plug'n'Play map, `.pnp.cjs` (its state a JSON string literal
 * in it) or `.pnp.data.json`: each package it maps, as `<name>@<reference>`.
 * One the lockfile does not list is another install's: after a pull that
 * bumped a version, `yarn run` still ran the old one (Yarn 4.19).
 */
function yarnPnpCompare(
  lock: import('./yarn.js').Lockfile,
  marker: { file: string; text: string },
): string | undefined {
  let json = marker.text
  if (marker.file.endsWith('.cjs')) {
    const m = /\nconst RAW_RUNTIME_STATE =\n'((?:[^'\\]|\\[\s\S])*)'/.exec(marker.text)
    // Its data kept beside it (`pnpEnableInlining: false`) is `.pnp.data.json`'s compare.
    if (m === null) return undefined
    json = m[1]!.replace(/\\(\n|[\s\S])/g, (_, c: string) => (c === '\n' ? '' : c))
  }
  const data = JSON.parse(json) as { packageRegistryData?: unknown }
  if (!Array.isArray(data.packageRegistryData)) throw new Error('no packageRegistryData')
  for (const [name, refs] of data.packageRegistryData as [string | null, [string | null][]][]) {
    if (name === null) continue
    for (const [ref] of refs) {
      if (ref === null) continue
      // A peer set's copy names the package after `#`.
      const locator = `${name}@${ref.startsWith('virtual:') ? ref.slice(ref.indexOf('#') + 1) : ref}`
      if (!lock.entries.has(locator))
        return `${locator} is installed, and the lockfile does not list it`
    }
  }
  return undefined
}

const realOf = (p: string): string | undefined => {
  try {
    return realpathSync(p)
  } catch {
    return undefined
  }
}

/** The version of `name` Node finds from root-relative `dir`, walking up to the root; none when absent. */
function foundFrom(root: string, dir: string, name: string): string | undefined {
  for (let d = dir; ; d = path.posix.dirname(d)) {
    const found = versionAt(root, d === '.' ? `node_modules/${name}` : `${d}/node_modules/${name}`)
    if (found !== undefined || d === '.') return found
  }
}

/** A pnpm importer's version (`1.2.3(peer@1)`, `alias@1.2.3`) as a manifest says it; none for a link, file or URL. */
function registryVersion(spec: string): string | undefined {
  const bare = spec.split('(')[0]!
  const version = bare.slice(bare.lastIndexOf('@') + 1)
  return /^\d+\.\d+\.\d+/.test(version) ? version : undefined
}

/** The version of the package installed at root-relative `dir`; none when absent or unreadable. */
function versionAt(root: string, dir: string): string | undefined {
  let text: string
  try {
    text = readUtf8(path.join(root, dir, 'package.json'))
  } catch {
    return undefined
  }
  // A registry package has a top-level version, so a sole `"version":` is
  // it: parsing every manifest was half a cold check (10 of 20 ms, 630 packages).
  const keys = text.match(VERSION_KEY)
  if (keys?.length === 1) return clean(/"version"\s*:\s*"([^"\\]*)"/.exec(text)?.[1])
  let version: unknown
  try {
    version = obj(JSON.parse(text))['version']
  } catch {
    return undefined
  }
  return typeof version === 'string' ? clean(version) : undefined
}

/**
 * A manifest version as npm cleans it on publish and every lockfile records
 * it: typebot's @upstash/redis ships `"version": "v1.35.3"`, which bun.lock
 * names 1.35.3, and the check refused every run as another install.
 */
const clean = (v: string | undefined): string | undefined => v?.trim().replace(/^[=v]+/, '')
const VERSION_KEY = /"version"\s*:/g

/**
 * Each workspace's registry dependencies where Node resolves them: its own
 * `node_modules`, then each one up to the root. One the tree lacks fails
 * the task that loads it; one at another version is the stale install.
 * Then every package the lockfile lists, where the linker put it: a pull
 * that bumps only a transitive version moves no workspace's dependency.
 */
function bunCompare(lock: import('./bun.js').Lockfile, root: string): Verdict {
  const dirs = ['node_modules']
  // Only the isolated linker leaves a store; the hoisted one removes it.
  const store = path.join(root, 'node_modules', '.bun')
  const isolated = statSync(store, { throwIfNoEntry: false }) !== undefined
  let placed: Set<string> | undefined
  const read = new Map<string, string | undefined>()
  const at = (dir: string): string | undefined => {
    if (!read.has(dir)) read.set(dir, versionAt(root, dir))
    return read.get(dir)
  }
  for (const [importer, deps] of bunLock().directVersions(lock)) {
    const chain: string[] = []
    for (let d = importer; ; d = path.posix.dirname(d)) {
      chain.push(d === '.' ? 'node_modules' : `${d}/node_modules`)
      if (d === '.') break
    }
    if (importer !== '.') dirs.push(chain[0]!)
    for (const [name, version] of deps) {
      for (const nm of chain) {
        const installed = at(`${nm}/${name}`)
        if (installed === undefined) continue
        if (installed !== version) {
          const mismatch = `${whose(importer)} ${name} is ${String(installed)}, the lockfile names ${version}`
          // A nested copy the hoisted linker no longer places: Bun 1.4 never
          // prunes it, and `bun install` (even `--force`) says "no changes".
          placed ??= isolated ? undefined : new Set(bunLock().hoistedVersions(lock).keys())
          if (placed !== undefined && nm !== 'node_modules' && !placed.has(`${nm}/${name}`))
            return { mismatch, fix: `rm -rf ${nm}/${name}\` and \`bun install` }
          // The isolated linker links each one from its store: a folder there
          // is another tool's (a teammate's `npm install`), and `bun install`
          // says "no changes" over it (walk seed 132, Bun 1.4.5).
          if (isolated && !lstatSync(path.join(root, nm, name)).isSymbolicLink())
            return { mismatch, fix: `rm -rf ${nm}/${name}\` and \`bun install` }
          return { mismatch }
        }
        break
      }
    }
  }
  if (isolated) {
    const verdict = storeCompare(lock, root, store)
    if (verdict !== undefined) return verdict
  } else {
    const deps = new Map<string, readonly string[]>()
    const hoisted = bunLock().hoistedVersions(lock, undefined, deps)
    for (const [dir, version] of hoisted) {
      const installed = at(dir)
      if (installed !== undefined && installed !== version) {
        return {
          mismatch: `${dir.replaceAll('node_modules/', '')} is ${String(installed)}, the lockfile names ${version}`,
        }
      }
      // Absent: an optional package of another platform, or a `--production`
      // install. But a nested copy missing under an installed package, where
      // Node then finds another version above it, is a filtered install that
      // laid the hoisted one without it (Bun 1.4.5, walk seed 4215).
      if (installed !== undefined) continue
      const cut = dir.lastIndexOf('/node_modules/')
      if (cut === -1 || at(dir.slice(0, cut)) === undefined) continue
      const name = dir.slice(cut + '/node_modules/'.length)
      for (let d = path.posix.dirname(dir.slice(0, cut)); ; d = path.posix.dirname(d)) {
        if (path.posix.basename(d) === 'node_modules') continue
        const above = d === '.' ? `node_modules/${name}` : `${d}/node_modules/${name}`
        const found = at(above)
        if (found !== undefined) {
          if (found !== version)
            return {
              mismatch: `${dir.replaceAll('node_modules/', '')} ${version} is not installed, and Node finds ${found} above it`,
            }
          break
        }
        if (d === '.') break
      }
    }
    // A copy nested in a package the lockfile no longer places there (an
    // override, or a bump, moved it to the hoisted one): Node finds it first,
    // and Bun 1.4.5 never prunes it (walk seed 4006).
    for (const [dir, names] of deps) {
      // Most hoisted packages nest nothing: one stat spares a read per name.
      if (
        names.length === 0 ||
        statSync(path.join(root, dir, 'node_modules'), { throwIfNoEntry: false }) === undefined
      )
        continue
      for (const name of names) {
        const nested = `${dir}/node_modules/${name}`
        if (hoisted.has(nested) || at(nested) === undefined) continue
        return {
          mismatch: `${nested.replaceAll('node_modules/', '')} ${String(at(nested))} is installed, and the lockfile does not list it`,
          fix: `rm -rf ${nested}\` and \`bun install`,
        }
      }
    }
  }
  // A patch edit moves no byte of bun.lock (it names the file by path): the
  // tree compared above was the old patch's, and its output was saved under
  // the new patch's key. The patch files join what a kept match stats.
  const patched = bunPatchCompare(lock, root, isolated ? store : undefined)
  return { ...patched, dirs: [...dirs, ...lock.patches.values()] }
}

/**
 * The tag Bun leaves in a copy it patched, `.bun-tag-<hash>`: the patch
 * file's SHA-1, its first 8 bytes as a little-endian u64, in hex (bun 1.4.4,
 * either linker; earlier Buns hashed it otherwise, oven-sh/bun#32749).
 */
export const bunPatchTag = (patch: Uint8Array): bigint =>
  Buffer.from(new Bun.CryptoHasher('sha1').update(patch).digest()).readBigUInt64LE(0)

const TAG = /^\.bun-tag-([0-9a-f]{1,16})$/

/**
 * Each installed copy of a package bun.lock lists against the patch it
 * names for it: a copy with no tag, or one tagged for another patch, is the
 * stale install (a pull that adds or edits a patch); a copy tagged where
 * bun.lock names no patch is one `bun install` left patched after the patch
 * was removed (bun 1.4.4 checks it unchanged), which only a reinstall
 * replaces. A copy whose directory cannot be listed is said, not refused.
 */
function bunPatchCompare(
  lock: import('./bun.js').Lockfile,
  root: string,
  store: string | undefined,
): Verdict {
  const listed = new Set<string>()
  // A `file:` tarball or other non-registry copy counts once bun.lock
  // patches it: its edited patch built against the old copy too. Its store
  // entry spells the id's slashes `+` (`x@..+..+vendor+x.tgz`).
  const byEntry = new Map<string, string>()
  for (const e of lock.packages.values()) {
    if (REGISTRY_ID.test(e.id)) listed.add(e.id)
    else if (lock.patches.has(e.id)) {
      listed.add(e.id)
      byEntry.set(e.id.replaceAll('/', '+'), e.id)
    }
  }
  // Each copy's root-relative dir by its package id (`name@version`).
  const copies: [id: string, dir: string][] = []
  if (store !== undefined) {
    let entries: string[] = []
    try {
      entries = readdirSync(store)
    } catch {
      // No store to read: nothing installed to compare.
    }
    for (const entry of entries) {
      const id = byEntry.get(entry.replace(/\+[0-9a-f]{16}$/, '')) ?? storeId(entry)
      copies.push([
        id,
        `node_modules/.bun/${entry}/node_modules/${id.slice(0, id.indexOf('@', 1))}`,
      ])
    }
  } else {
    for (const [dir, version] of bunLock().hoistedVersions(lock, (id) => lock.patches.has(id))) {
      const at = dir.lastIndexOf('node_modules/')
      copies.push([`${dir.slice(at + 'node_modules/'.length)}@${version}`, dir])
    }
  }
  /** The patch file bun.lock names for `id` (by `name@version`, else `name`), read once. */
  const wanted = new Map<string, { file: string; tag: bigint | undefined }>()
  const patchOf = (id: string): { file: string; tag: bigint | undefined } | undefined => {
    const key = lock.patches.has(id) ? id : id.slice(0, id.lastIndexOf('@'))
    const file = lock.patches.get(key)
    if (file === undefined) return undefined
    let got = wanted.get(file)
    if (got === undefined) {
      let tag: bigint | undefined
      try {
        tag = bunPatchTag(readFileSync(path.join(root, file)))
      } catch {
        // No patch file: `bun install` refuses it; nothing to compare with.
      }
      wanted.set(file, (got = { file, tag }))
    }
    return got
  }
  const warnings: string[] = []
  for (const [id, dir] of copies) {
    if (!listed.has(id)) continue
    let names: string[]
    try {
      names = readdirSync(path.join(root, dir))
    } catch (err) {
      // Not installed here (another platform, `--production`).
      if ((err as { code?: string }).code === 'ENOENT') continue
      warnings.push(
        `[vx] bun(): ${id} at ${dir} cannot be listed, so its patch is not checked: ${err instanceof Error ? err.message : String(err)}`,
      )
      continue
    }
    const tags = names.flatMap((n) => {
      const m = TAG.exec(n)
      return m === null ? [] : [BigInt(`0x${m[1]!}`)]
    })
    const patch = patchOf(id)
    if (patch === undefined) {
      if (tags.length > 0)
        return {
          mismatch: `${id} at ${dir} carries a patch bun.lock does not name`,
          fix: 'bun install --force',
        }
      continue
    }
    if (patch.tag === undefined) continue
    if (tags.length === 0)
      return { mismatch: `${id} carries no patch, bun.lock names ${patch.file}` }
    if (!tags.includes(patch.tag))
      return { mismatch: `${id} carries another patch than ${patch.file}` }
  }
  return { warnings }
}

/** A registry package's id, `name@1.2.3…`: the copies Bun patches. */
const REGISTRY_ID = /^.+@\d+\.\d+\.\d+/

/** A store entry's package id: `@s+x@1.0.0+<peer hash>` → `@s/x@1.0.0`. */
const storeId = (entry: string): string =>
  (entry.startsWith('@') ? entry.replace('+', '/') : entry).replace(/\+[0-9a-f]{16}$/, '')

/**
 * The isolated linker's store (`node_modules/.bun/<id>/node_modules`), as
 * Node walks it from the workspaces' links: each copy's dependency links to
 * the copy the lockfile resolves. Bun never prunes the store, so a copy no
 * link reaches (an old version, a peer variant gone) is left unread.
 */
function storeCompare(
  lock: import('./bun.js').Lockfile,
  root: string,
  store: string,
): Verdict | undefined {
  const wanted = bunLock().storeLinks(lock)
  const prefix = `${store}/`
  const seen = new Set<string>()
  const queue: string[] = []
  /** Each link in `dir` into the store: its name and the entry it reaches. */
  const links = (dir: string): [string, string][] => {
    const out: [string, string][] = []
    let entries: import('node:fs').Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return out
    }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue
      if (e.name.startsWith('@') && e.isDirectory()) {
        for (const [n, to] of links(path.join(dir, e.name))) out.push([`${e.name}/${n}`, to])
        continue
      }
      if (!e.isSymbolicLink()) continue
      const to = path.resolve(dir, readlinkSync(path.join(dir, e.name)))
      if (to.startsWith(prefix))
        out.push([e.name, to.slice(prefix.length, to.indexOf('/', prefix.length))])
    }
    return out
  }
  const visit = (entry: string): void => {
    if (seen.has(entry)) return
    seen.add(entry)
    queue.push(entry)
  }
  for (const [dir, deps] of lock.workspaces) {
    for (const [name, to] of links(path.join(root, dir, 'node_modules'))) {
      // A link bun.lock gives the workspace no dependency for: a checkout of
      // an older bun.lock, no install, left a package the key never folds,
      // and a build that read it replayed after the package moved.
      // The root is left out: a bunfig `publicHoistPattern` links packages
      // there that it does not depend on. Bun 1.4 keeps such a link through
      // every install (`--force` too), so `bun install` alone left the run
      // refused: the folder goes first.
      if (dir !== '.' && !deps.has(name))
        return {
          mismatch: `${dir}'s ${name} is installed, and the lockfile does not list it`,
          fix: `rm -rf ${path.posix.join(dir, 'node_modules')} && bun install`,
        }
      visit(to)
    }
  }
  for (let entry = queue.pop(); entry !== undefined; entry = queue.pop()) {
    const deps = wanted.get(storeId(entry))
    for (const [name, to] of links(path.join(store, entry, 'node_modules'))) {
      const ids = deps?.get(name)
      if (ids !== undefined && !ids.has(storeId(to))) {
        const version = (id: string): string => id.slice(id.indexOf('@', 1) + 1)
        return {
          mismatch: `${storeId(entry)}'s ${name} is ${version(storeId(to))}, the lockfile names ${[...ids].map(version).join(' or ')}`,
        }
      }
      visit(to)
    }
  }
  return undefined
}

const INSTALL_CHECKS: Readonly<Record<string, InstallCheck>> = {
  npm: {
    markers: ['node_modules/.package-lock.json'],
    // Its record compares raw entries: the lockfile's own JSON, not the parse.
    compare: (lock, _parse, marker, root) => {
      const leftOut = new Map<string, string>()
      const fix: { cmd?: string } = {}
      const mismatch = npmCompare(lock, marker!.text, root, leftOut, fix)
      // npm 12 reads no npm-shrinkwrap.json: it installs from
      // package-lock.json, so `npm install` never moved the file read here.
      const other = path.join(root, 'package-lock.json')
      if (
        mismatch !== undefined &&
        statSync(path.join(root, 'npm-shrinkwrap.json'), { throwIfNoEntry: false }) !== undefined &&
        statSync(other, { throwIfNoEntry: false }) !== undefined &&
        npmCompare(readUtf8(other), marker!.text, root) === undefined
      )
        return {
          mismatch: `${mismatch}; it matches package-lock.json, which npm 12 installs from in place of npm-shrinkwrap.json`,
          fix: 'git rm npm-shrinkwrap.json` and `vx lock',
        }
      return { mismatch, leftOut, ...(fix.cmd !== undefined && { fix: fix.cmd }) }
    },
  },
  pnpm: {
    markers: ['node_modules/.pnpm/lock.yaml'],
    compare: (lock, parse, marker, root) => {
      const leftOut = new Map<string, string>()
      const mismatch = pnpmCompare(
        parse(lock) as import('./pnpm.js').Lockfile,
        marker!.text,
        root,
        leftOut,
      )
      return { mismatch, leftOut }
    },
  },
  yarn: {
    workspaces: (marker) => marker.endsWith('.yarn-integrity'),
    markers: [
      'node_modules/.yarn-integrity',
      'node_modules/.yarn-state.yml',
      'node_modules/.store',
      '.pnp.cjs',
      '.pnp.data.json',
    ],
    compare: (lock, parse, marker, root, workspaces) => {
      const parsed = parse(lock) as import('./yarn.js').Lockfile
      if (marker!.file.endsWith('.yarn-state.yml'))
        return yarnBerryCompare(parsed, marker!.text, root)
      if (marker!.file.startsWith('.pnp.')) return { mismatch: yarnPnpCompare(parsed, marker!) }
      if (!marker!.file.endsWith('.yarn-integrity')) return yarnStoreCompare(parsed, root)
      const leftOut = new Map<string, string>()
      const fix: { cmd?: string } = {}
      const mismatch = yarnClassicCompare(parsed, marker!.text, root, workspaces, leftOut, fix)
      // A pull that moves only a manifest, or adds a workspace, moves no
      // file read here when yarn.lock held its ranges: the manifests and the
      // folders above them do.
      const dirs = new Set<string>(workspaces.map((w) => path.posix.join(w, 'package.json')))
      for (const dir of workspaces) {
        let d = path.posix.dirname(dir)
        while (d !== '.' && d !== '' && !dirs.has(d)) {
          dirs.add(d)
          d = path.posix.dirname(d)
        }
      }
      return {
        mismatch,
        leftOut,
        dirs: [...dirs],
        ...(fix.cmd !== undefined && { fix: fix.cmd }),
      }
    },
  },
  bun: {
    compare: (lock, parse, _marker, root) =>
      bunCompare(parse(lock) as import('./bun.js').Lockfile, root),
  },
}

/**
 * What each manager's install leaves in `node_modules`, whatever its
 * settings: pnpm's `.modules.yaml` also under `virtualStoreDir`, Bun's
 * store only under its isolated linker (its hoisted one leaves nothing).
 */
const RECORDS: Readonly<Record<string, readonly string[]>> = {
  npm: ['node_modules/.package-lock.json'],
  pnpm: ['node_modules/.modules.yaml', 'node_modules/.pnpm'],
  yarn: ['node_modules/.yarn-integrity', 'node_modules/.yarn-state.yml'],
  bun: ['node_modules/.bun'],
}

/** A file's stat identity; `-` when absent. */
function identity(file: string): { id: string; mtime: number } {
  const st = statSync(file, { bigint: true, throwIfNoEntry: false })
  return st === undefined
    ? { id: '-', mtime: 0 }
    : { id: `${st.ino}:${st.size}:${st.mtimeNs}`, mtime: Number(st.mtimeMs) }
}

/** What a run is told: warnings, and the workspaces whose own tasks are refused, by folder. */
export interface Installed {
  readonly warnings: readonly string[]
  readonly leftOut: ReadonlyMap<string, string>
}
const NONE: Installed = { warnings: [], leftOut: new Map() }

/**
 * Refuses the run when `node_modules` is not the install `lockFile` names.
 * Not checked: no `node_modules` (nothing installed is wrong; a task that
 * needs a package fails, and a failure saves nothing), or a manager's
 * record absent (an install by another tool), unless another manager's
 * record says which. `version`: the
 * check's own, so a changed check asks again. `parse`: the lockfile's
 * parser, memoised with the claim's, so a run whose claim parsed this text
 * (a changed lockfile) does not parse it again. `workspaces`: their
 * folders, asked only when the kept verdict is out of date.
 */
export async function checkInstalled(
  manager: string,
  root: string,
  cacheDir: string,
  lockFile: string,
  version: number,
  parse: (text: string) => unknown,
  workspaces: () => Promise<readonly string[]>,
): Promise<Installed> {
  const check = INSTALL_CHECKS[manager]!
  const marker = check.markers?.find((m) => statSync(path.join(root, m), { throwIfNoEntry: false }))
  if (check.markers !== undefined && marker === undefined) {
    // Another manager's install (a switch to this one, or a teammate's
    // `npm install` in a pnpm workspace): the run built against it and
    // saved under this lockfile's key, which replayed after the install.
    const left = (files: readonly string[]): boolean =>
      files.some((f) => statSync(path.join(root, f), { throwIfNoEntry: false }) !== undefined)
    const other = left(RECORDS[manager] ?? [])
      ? undefined
      : (Object.entries(RECORDS).find(([m, files]) => m !== manager && left(files))?.[0] ??
        // Bun's hoisted linker records nothing in node_modules and removes
        // this manager's record: its lockfile beside the tree names it.
        (manager !== 'bun' && left(['node_modules']) && left(['bun.lock', 'bun.lockb'])
          ? 'bun'
          : undefined))
    if (other === undefined) return NONE
    throw new UserError(
      `node_modules was installed by ${other}, not ${manager} — run \`${manager} install\``,
    )
  }
  // Another manager's install over this one's (a teammate's `npm install`
  // in a pnpm workspace) leaves this one's record as it was, and pnpm then
  // says "Already up to date": the run built npm's tree under the key.
  // Bun has no marker (its hoisted linker leaves nothing); its isolated
  // store dates its install.
  const dated =
    marker ?? RECORDS[manager]?.find((f) => statSync(path.join(root, f), { throwIfNoEntry: false }))
  if (dated !== undefined) {
    const since = statSync(path.join(root, dated), { throwIfNoEntry: false })?.mtimeMs ?? 0
    const later = Object.entries(RECORDS).find(
      ([m, files]) =>
        m !== manager &&
        files.some(
          (f) => (statSync(path.join(root, f), { throwIfNoEntry: false })?.mtimeMs ?? 0) > since,
        ),
    )?.[0]
    if (later !== undefined)
      throw new UserError(
        `node_modules was installed by ${later} after ${manager} — run \`rm -rf node_modules\` and \`${manager} install\``,
      )
  }
  // Plug'n'Play installs no node_modules: its record is the marker.
  if (
    check.markers === undefined &&
    statSync(path.join(root, 'node_modules'), { throwIfNoEntry: false }) === undefined
  )
    return NONE
  // Beside cache.db, as vx-migrate keeps its Nx graph: machine-local, and
  // per root, since a cache dir may be shared.
  const stampFile = path.join(
    cacheDir,
    `vx-lockfile-installed-${manager}-${Bun.hash.xxHash3(root).toString(16)}.json`,
  )
  const sigOf = (dirs: readonly string[]): { sig: string; newest: number } => {
    // `node_modules` itself: another tool's install (a hoisted `bun install`
    // over npm's tree) replaces packages and leaves this manager's record.
    const ids = [lockFile, ...(marker === undefined ? [] : [marker]), 'node_modules', ...dirs].map(
      (f) => identity(path.join(root, f)),
    )
    return {
      sig: [version, ...ids.map((i) => i.id)].join('\0'),
      newest: Math.max(...ids.map((i) => i.mtime)),
    }
  }
  let stamp: { sig: string; dirs: string[]; leftOut?: [string, string][] } | undefined
  try {
    stamp = JSON.parse(readFileSync(stampFile, 'utf8'))
  } catch {
    // None kept yet, or unreadable: compare.
  }
  if (Array.isArray(stamp?.dirs) && sigOf(stamp.dirs).sig === stamp.sig)
    return Array.isArray(stamp.leftOut) ? { warnings: [], leftOut: new Map(stamp.leftOut) } : NONE
  const started = Date.now()
  const folders =
    marker !== undefined && check.workspaces?.(marker) === true ? await workspaces() : []
  let verdict: Verdict
  try {
    verdict = check.compare(
      readUtf8(path.join(root, lockFile)),
      parse,
      marker === undefined
        ? undefined
        : // The store is a directory: its compare lists it.
          {
            file: marker,
            text: marker.endsWith('.store') ? '' : readUtf8(path.join(root, marker)),
          },
      root,
      folders,
    )
  } catch (err) {
    // The lockfile's own refusal comes from its parse; this is the record's.
    throw new UserError(
      `${marker ?? lockFile}: cannot be read (${err instanceof Error ? err.message : String(err)}) — run \`${manager} install\``,
    )
  }
  if (verdict.mismatch !== undefined) {
    throw new UserError(
      `${marker?.startsWith('.pnp.') === true ? "The Plug'n'Play map was" : 'node_modules was'} installed from a different ${lockFile} (${verdict.mismatch}) — run \`${verdict.fix ?? `${manager} install`}\``,
    )
  }
  const warnings = verdict.warnings ?? []
  const leftOut = new Map(
    [...(verdict.leftOut ?? [])].map(([dir, mismatch]) => [
      dir,
      `node_modules was installed from a different ${lockFile} (${mismatch}) — run \`${manager} install\``,
    ]),
  )
  const verdictOut: Installed = leftOut.size > 0 ? { warnings, leftOut } : NONE
  // Kept, a warning would be said once and never again.
  if (warnings.length > 0) return { warnings, leftOut }
  const dirs = [...(verdict.dirs ?? [])]
  const { sig, newest } = sigOf(dirs)
  // A file written within the timestamp's granularity of the compare may
  // have changed after it under the same identity (racy git): not kept.
  if (newest > started - 1000) return verdictOut
  try {
    const tmp = `${stampFile}.${process.pid}`
    writeFileSync(
      tmp,
      JSON.stringify(leftOut.size > 0 ? { sig, dirs, leftOut: [...leftOut] } : { sig, dirs }),
    )
    renameSync(tmp, stampFile)
  } catch {
    // Not kept: the next run compares again.
  }
  return verdictOut
}
