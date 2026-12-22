// Whether `node_modules` is the install the lockfile names. The key folds
// the lockfile, never the tree, so a run after a `git pull` with no install
// built against the old packages and saved the output under the new
// lockfile's key: every later run, the install done, replayed it.
//
// Cheap, as pnpm checks before `pnpm run` (M 2026-12-21): each manager's
// own record of its install against the lockfile, nothing else. A lockfile
// no newer than the record is up to date (two stats); the contents are
// compared only when it is, and a match is kept under the files' stat
// identities. The records: npm `node_modules/.package-lock.json`, pnpm
// `node_modules/.pnpm/lock.yaml`, Yarn 1 `node_modules/.yarn-integrity`,
// Yarn 2+ `.yarn/install-state.gz` (every linker). Bun leaves none: the
// installed copies' own versions, read only when bun.lock or a patch moved,
// stand in for it. A package the install lacks is not compared: the task
// that loads it fails, and a failure saves nothing.
import { readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { UserError } from '@vzn/vx'
import { readUtf8 } from './json.js'

const load = createRequire(import.meta.url)
const bunLock = (): typeof import('./bun.js') => load('./bun.js')
const pnpmLock = (): typeof import('./pnpm.js') => load('./pnpm.js')

type Json = Record<string, unknown>
const obj = (v: unknown): Json =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {}

/** What a compare returns: the mismatch, and the files a kept match stats too. */
interface Verdict {
  readonly mismatch?: string | undefined
  readonly files?: readonly string[]
}

interface InstallCheck {
  /** The record the install leaves, root-relative, the first one present; none: Bun. */
  readonly records: readonly string[]
  readonly compare: (
    lock: string,
    parse: (text: string) => unknown,
    record: string | undefined,
    root: string,
  ) => Verdict
}

/** The package name a `node_modules/` path ends in. */
const nameAt = (p: string): string =>
  p.slice(p.lastIndexOf('node_modules/') + 'node_modules/'.length)

/** A registry `resolved` (or none): a mirror rewrites it, so only another source's counts. */
const registry = (r: unknown): boolean => typeof r !== 'string' || /^https?:/.test(r)

/**
 * npm's hidden lockfile: each installed path as the lockfile names it. A
 * workspace's own folder is left out: its version is its package.json's.
 * Under `install-strategy=linked` (npm 12) the record names store paths
 * the lockfile does not: there each `name@version` counts.
 */
function npmCompare(lockText: string, recordText: string): string | undefined {
  const lock = obj(obj(JSON.parse(lockText))['packages'])
  const tree = obj(obj(JSON.parse(recordText))['packages'])
  const linked = Object.keys(tree).some((p) => p.startsWith('node_modules/.store/'))
  const ids = linked
    ? new Set(Object.entries(lock).map(([p, e]) => `${nameAt(p)}@${String(obj(e)['version'])}`))
    : undefined
  for (const [p, raw] of Object.entries(tree)) {
    if (!p.includes('node_modules/')) continue
    const have = obj(raw)
    if (ids !== undefined) {
      if (!p.startsWith('node_modules/.store/')) continue
      const id = `${nameAt(p)}@${String(have['version'])}`
      if (!ids.has(id)) return `${id} is installed, and the lockfile does not list it`
      continue
    }
    if (!(p in lock)) return `${p} is installed, and the lockfile does not list it`
    const want = obj(lock[p])
    const differs =
      want['version'] !== have['version'] ||
      obj(want['patched'])['integrity'] !== obj(have['patched'])['integrity'] ||
      ((!registry(want['resolved']) || !registry(have['resolved'])) &&
        (want['resolved'] !== have['resolved'] || want['integrity'] !== have['integrity']))
    if (differs)
      return `${p} is ${String(have['version'] ?? have['resolved'])}, the lockfile names ${String(want['version'] ?? want['resolved'])}`
  }
  return undefined
}

/** A workspace's dependency in a message; the root's dir is `.`. */
const whose = (dir: string): string => (dir === '.' || dir === '' ? "the root's" : `${dir}'s`)

const sameMap = (a: ReadonlyMap<string, string>, b: ReadonlyMap<string, string>): boolean =>
  a.size === b.size && [...a].every(([k, v]) => b.get(k) === v)

/**
 * pnpm's current lockfile: each importer it installed, and every package
 * they reach, as the lockfile names them. Only what an importer reaches:
 * `pnpm add` keeps the package it replaced in the record until a plain
 * install. A workspace the lockfile no longer lists is left out.
 */
function pnpmCompare(want: import('./pnpm.js').Lockfile, recordText: string): string | undefined {
  const have = pnpmLock().parseLockfile(recordText)
  const queue: ReadonlyMap<string, string>[] = []
  for (const [importer, deps] of have.importers) {
    const wanted = want.importers.get(importer)
    if (wanted === undefined) continue
    for (const [name, version] of deps) {
      const w = wanted.get(name)
      if (w === undefined)
        return `${whose(importer)} ${name} is installed, and the lockfile does not list it`
      if (w !== version) return `${whose(importer)} ${name} is ${version}, the lockfile names ${w}`
    }
    queue.push(deps)
  }
  const seen = new Set<string>()
  for (let deps = queue.pop(); deps !== undefined; deps = queue.pop()) {
    for (const [name, version] of deps) {
      const key = pnpmLock().snapshotKey(have, name, version)
      const reached = have.snapshots.get(key)
      if (reached === undefined || seen.has(key)) continue
      seen.add(key)
      const wanted = want.snapshots.get(key)
      if (wanted === undefined) return `${key} is installed, and the lockfile does not list it`
      if (!sameMap(reached, wanted))
        return `${key}'s dependencies are not the ones the lockfile names`
      // One key, other bytes: a local tarball rebuilt keeps its version.
      const paren = key.indexOf('(')
      const pkg = have.resolutions.has(key) || paren === -1 ? key : key.slice(0, paren)
      const [had, wants] = [have.resolutions.get(pkg), want.resolutions.get(pkg)]
      if (had !== undefined && wants !== undefined && had !== wants)
        return `${pkg} is installed from other bytes than the lockfile names`
      queue.push(reached)
    }
  }
  return undefined
}

/**
 * Yarn 1's integrity file: each descriptor it installed and from where, as
 * `yarn install` itself compares it. One the file lacks counts too, unless
 * the install left some out (`--production`, `--focus`).
 */
function yarnClassicCompare(
  lock: import('./yarn.js').Lockfile,
  recordText: string,
): string | undefined {
  const record = obj(JSON.parse(recordText))
  const tree = obj(record['lockfileEntries'])
  for (const [d, url] of Object.entries(tree)) {
    const id = lock.descriptors.get(d)
    if (id === undefined) return `${d} is installed, and the lockfile does not list it`
    const resolved = lock.entries.get(id)!.resolution.split('\0')[1]
    if (resolved !== url)
      return `${d} is installed from ${String(url)}, the lockfile names ${resolved}`
  }
  const flags = record['flags']
  if (
    !Array.isArray(flags) ||
    flags.some((f) => f === 'production' || String(f).startsWith('focus'))
  )
    return undefined
  for (const d of lock.descriptors.keys()) if (!(d in tree)) return `${d} is not installed`
  return undefined
}

/**
 * Yarn 2+'s install state keeps `lockFileChecksum`: sha512 of a format
 * number and yarn.lock's bytes (1 in Yarn 2 and 3, 3 in Yarn 4). None
 * found: it cannot tell, and nothing is refused.
 */
function yarnBerryCompare(
  lockBytes: Uint8Array<ArrayBuffer>,
  state: Uint8Array<ArrayBuffer>,
): string | undefined {
  const stored = /lockFileChecksum[^0-9a-f]{1,8}([0-9a-f]{128})/.exec(
    new TextDecoder('latin1').decode(Bun.gunzipSync(state)),
  )?.[1]
  if (stored === undefined) return undefined
  for (let format = 0; format < 10; format++)
    if (
      new Bun.CryptoHasher('sha512').update(`${format}`).update(lockBytes).digest('hex') === stored
    )
      return undefined
  return 'its install state names another yarn.lock'
}

/** The version of the package installed at root-relative `dir`; none when absent or unreadable. */
function versionAt(root: string, dir: string): string | undefined {
  try {
    const version = obj(JSON.parse(readUtf8(path.join(root, dir, 'package.json'))))['version']
    // As every lockfile records it: `v1.35.3` is 1.35.3.
    return typeof version === 'string' ? version.trim().replace(/^[=v]+/, '') : undefined
  } catch {
    return undefined
  }
}

/**
 * The tag Bun leaves in a copy it patched, `.bun-tag-<hash>`: the patch
 * file's SHA-1, its first 8 bytes as a little-endian u64, in hex (bun 1.4.4,
 * either linker).
 */
export const bunPatchTag = (patch: Uint8Array): bigint =>
  Buffer.from(new Bun.CryptoHasher('sha1').update(patch).digest()).readBigUInt64LE(0)

const SEMVER = /^\d+\.\d+\.\d+/

/** A store entry's package id: `@s+x@1.0.0+<hash>` → `@s/x@1.0.0`. */
const storeId = (entry: string): string =>
  (entry.startsWith('@') ? entry.replace('+', '/') : entry).replace(/\+[0-9a-f]{16}$/, '')

/**
 * Bun records nothing, so each copy bun.lock names is read where its linker
 * put it. Hoisted: each `node_modules` path's version. Isolated: the store
 * (`node_modules/.bun/<name>@<version>`): each workspace's and each
 * installed copy's dependencies must be there. Bun never prunes it, so a
 * version missing beside another of its name is the stale install; a name
 * missing altogether is another platform's. A patched copy carries its
 * patch's tag: a patch edit moves no byte of bun.lock, so the patch files
 * join what a kept match stats.
 */
function bunCompare(lock: import('./bun.js').Lockfile, root: string): Verdict {
  const files = [...new Set(lock.patches.values())]
  let store: string[] | undefined
  try {
    store = readdirSync(path.join(root, 'node_modules', '.bun'))
  } catch {
    // The hoisted linker: no store.
  }
  /** Each patched copy: its id and root-relative dir. */
  const patched: [string, string][] = []
  const patchedId = (id: string): boolean =>
    lock.patches.has(id) || lock.patches.has(id.slice(0, id.lastIndexOf('@')))
  if (store === undefined) {
    for (const [dir, version] of bunLock().hoistedVersions(lock, patchedId)) {
      // A patched `file:` tarball's version is its spec: only its tag counts.
      const installed = SEMVER.test(version) ? versionAt(root, dir) : undefined
      if (installed !== undefined && installed !== version)
        return {
          mismatch: `${dir.replaceAll('node_modules/', '')} is ${installed}, the lockfile names ${version}`,
        }
      const id = `${nameAt(dir)}@${version}`
      if (patchedId(id)) patched.push([id, dir])
    }
  } else {
    // A patched `file:` tarball's entry spells its id's slashes `+`.
    const byEntry = new Map(
      [...lock.packages.values()]
        .filter((e) => !SEMVER.test(e.id.slice(e.id.indexOf('@', 1) + 1)) && patchedId(e.id))
        .map((e) => [e.id.replaceAll('/', '+'), e.id]),
    )
    const held = new Set<string>()
    const names = new Set<string>()
    for (const entry of store) {
      if (entry.indexOf('@', 1) === -1) continue
      const id = byEntry.get(entry.replace(/\+[0-9a-f]{16}$/, '')) ?? storeId(entry)
      held.add(id)
      names.add(id.slice(0, id.indexOf('@', 1)))
      if (patchedId(id))
        patched.push([
          id,
          `node_modules/.bun/${entry}/node_modules/${id.slice(0, id.indexOf('@', 1))}`,
        ])
    }
    // What the workspaces and each installed copy depend on must be in the
    // store too. A name missing altogether is another platform's, and so is
    // what only such a package depends on.
    const missing = (name: string, ids: Iterable<string>): string | undefined => {
      if (!names.has(name)) return undefined
      for (const id of ids) if (held.has(id)) return undefined
      return [...ids][0]
    }
    // A tarball's bundled packages ship inside it, and a platform's package
    // installs only there: neither has to be in the store.
    const skipped = new Set(
      [...lock.packages.values()].filter((e) => e.bundled || e.platform).map((e) => e.id),
    )
    for (const deps of bunLock().directVersions(lock).values())
      for (const [name, version] of deps) {
        if (skipped.has(`${name}@${version}`)) continue
        const id = missing(name, [`${name}@${version}`])
        if (id !== undefined) return { mismatch: `${id} is not installed` }
      }
    for (const [from, deps] of bunLock().storeLinks(lock)) {
      if (!held.has(from)) continue
      for (const [name, ids] of deps) {
        if ([...ids].some((i) => skipped.has(i))) continue
        const id = missing(name, ids)
        if (id !== undefined) return { mismatch: `${from}'s ${id} is not installed` }
      }
    }
  }
  const tags = new Map<string, bigint | undefined>()
  for (const [id, dir] of patched) {
    const file = lock.patches.get(id) ?? lock.patches.get(id.slice(0, id.lastIndexOf('@')))!
    if (!tags.has(file)) {
      try {
        tags.set(file, bunPatchTag(readFileSync(path.join(root, file))))
      } catch {
        // No patch file: `bun install` refuses it.
        tags.set(file, undefined)
      }
    }
    const want = tags.get(file)
    let names: string[]
    try {
      names = readdirSync(path.join(root, dir))
    } catch {
      continue
    }
    if (want !== undefined && !names.includes(`.bun-tag-${want.toString(16)}`))
      return { mismatch: `${id} does not carry the patch ${file}` }
  }
  return { files }
}

const INSTALL_CHECKS: Readonly<Record<string, InstallCheck>> = {
  npm: {
    records: ['node_modules/.package-lock.json'],
    compare: (lock, _parse, record, root) => ({
      mismatch: npmCompare(lock, readUtf8(path.join(root, record!))),
    }),
  },
  pnpm: {
    records: ['node_modules/.pnpm/lock.yaml'],
    compare: (lock, parse, record, root) => ({
      mismatch: pnpmCompare(
        parse(lock) as import('./pnpm.js').Lockfile,
        readUtf8(path.join(root, record!)),
      ),
    }),
  },
  yarn: {
    // Yarn 2+ writes its state under every linker; Yarn 1 its integrity file.
    records: ['.yarn/install-state.gz', 'node_modules/.yarn-integrity'],
    compare: (lock, parse, record, root) => ({
      mismatch: record!.endsWith('.gz')
        ? yarnBerryCompare(
            // As Yarn hashes it: the bytes, a byte order mark included.
            readFileSync(path.join(root, 'yarn.lock')),
            readFileSync(path.join(root, record!)),
          )
        : yarnClassicCompare(
            parse(lock) as import('./yarn.js').Lockfile,
            readUtf8(path.join(root, record!)),
          ),
    }),
  },
  bun: {
    records: [],
    compare: (lock, parse, _record, root) =>
      bunCompare(parse(lock) as import('./bun.js').Lockfile, root),
  },
}

/**
 * Whether the manager's install started this vx through a package's install
 * script. npm names the command (`run-script` by hand); Bun sets none in an
 * install; Yarn 1 passes its own arguments.
 */
function inInstallScript(env: NodeJS.ProcessEnv = process.env): boolean {
  if (!/^(pre|post)?install$|^prepare$/.test(env['npm_lifecycle_event'] ?? '')) return false
  const command = env['npm_command']
  if (command) return command !== 'run-script' && command !== 'run'
  try {
    return obj(JSON.parse(env['npm_config_argv'] ?? '{}'))['cooked'] === undefined
      ? /^bun\//.test(env['npm_config_user_agent'] ?? '')
      : (obj(JSON.parse(env['npm_config_argv']!))['cooked'] as string[])[0] !== 'run'
  } catch {
    return false
  }
}

/**
 * The copies on disk at another version than the lockfile names, as
 * `dir@version`. Asked only while an install may be under way: npm and Bun
 * write their lockfile and record last, after the packages and the install
 * scripts, so until then both still name the old ones.
 */
function movedOnDisk(manager: string, parsed: unknown, lockText: string, root: string): string[] {
  const want = new Map<string, string>()
  if (manager === 'npm') {
    for (const [p, e] of Object.entries(obj(obj(JSON.parse(lockText))['packages']))) {
      const version = obj(e)['version']
      if (p.includes('node_modules/') && typeof version === 'string') want.set(p, version)
    }
  } else if (manager === 'bun') {
    const lock = parsed as import('./bun.js').Lockfile
    for (const [dir, version] of bunLock().hoistedVersions(lock)) want.set(dir, version)
    for (const [dir, deps] of bunLock().directVersions(lock))
      for (const [name, version] of deps)
        if (SEMVER.test(version))
          want.set(`${dir === '' || dir === '.' ? '' : `${dir}/`}node_modules/${name}`, version)
  }
  const out: string[] = []
  for (const [dir, version] of want) {
    const has = versionAt(root, dir)
    if (has !== undefined && has !== version) out.push(`${dir}@${has}`)
  }
  return out.sort()
}

/** A file's stat identity; `-` when absent. */
function identity(file: string): string {
  const st = statSync(file, { bigint: true, throwIfNoEntry: false })
  return st === undefined ? '-' : `${st.ino}:${st.size}:${st.mtimeNs}`
}

/**
 * Refuses the run when `node_modules` is not the install `lockFile` names.
 * Not checked: no record (nothing installed, or another tool's install),
 * or for Bun no `node_modules`. `version`: the check's own, so a changed
 * check compares again. `parse`: the lockfile's parser, memoised with the
 * claim's.
 */
export function checkInstalled(
  manager: string,
  root: string,
  cacheDir: string,
  lockFile: string,
  version: number,
  parse: (text: string) => unknown,
): string | undefined {
  const check = INSTALL_CHECKS[manager]!
  const lockStat = statSync(path.join(root, lockFile), { throwIfNoEntry: false })
  if (lockStat === undefined) return
  // npm and Bun write their lockfile and record last. In their install script
  // the packages are judged themselves: a build against others than the
  // lockfile names is keyed on them, not refused (that failed the install).
  if ((manager === 'npm' || manager === 'bun') && inInstallScript()) {
    const text = readUtf8(path.join(root, lockFile))
    const moved = movedOnDisk(manager, manager === 'bun' ? parse(text) : undefined, text, root)
    return moved.length === 0 ? undefined : moved.join('\0')
  }
  let record: string | undefined
  for (const r of check.records) {
    const st = statSync(path.join(root, r), { throwIfNoEntry: false })
    if (st === undefined) continue
    // Written after the lockfile: the install that wrote it read this one.
    // npm's record says what an install laid even where that is not the
    // lockfile's (`npm install --no-save`): compared once per record.
    if (lockStat.mtimeMs <= st.mtimeMs && manager !== 'npm') return
    record = r
    break
  }
  if (record === undefined) {
    if (check.records.length > 0) return
    if (statSync(path.join(root, 'node_modules'), { throwIfNoEntry: false }) === undefined) return
  }
  // Beside cache.db: machine-local, and per root, since a cache dir may be shared.
  const stampFile = path.join(
    cacheDir,
    `vx-lockfile-installed-${manager}-${Bun.hash.xxHash3(root).toString(16)}.json`,
  )
  const read = (files: readonly string[]): string[] => [
    lockFile,
    // An install moves these before its lockfile and record.
    ...(manager === 'npm' || manager === 'bun' ? ['node_modules', 'node_modules/.bun'] : []),
    ...(record === undefined ? [] : [record]),
    ...files,
  ]
  const sigOf = (files: readonly string[]): string =>
    [version, ...read(files).map((f) => identity(path.join(root, f)))].join('\0')
  let stamp: { sig?: unknown; files?: unknown } | undefined
  try {
    stamp = JSON.parse(readFileSync(stampFile, 'utf8'))
  } catch {
    // None kept yet, or unreadable: compare.
  }
  if (Array.isArray(stamp?.files) && sigOf(stamp.files as string[]) === stamp.sig) return
  const started = Date.now()
  let verdict: Verdict
  try {
    verdict = check.compare(readUtf8(path.join(root, lockFile)), parse, record, root)
  } catch (err) {
    // The lockfile's own refusal comes from its parse; this is the record's.
    throw new UserError(
      `${record ?? lockFile}: cannot be read (${err instanceof Error ? err.message : String(err)}) — run \`${manager} install\``,
    )
  }
  if (verdict.mismatch === undefined && (manager === 'npm' || manager === 'bun')) {
    const text = readUtf8(path.join(root, lockFile))
    const moved = movedOnDisk(manager, manager === 'bun' ? parse(text) : undefined, text, root)
    if (moved.length > 0)
      verdict = { mismatch: `${moved[0]} is on disk, and the lockfile names another` }
  }
  if (verdict.mismatch !== undefined)
    throw new UserError(
      `node_modules was installed from a different ${lockFile} (${verdict.mismatch}) — run \`${manager} install\``,
    )
  const files = [...(verdict.files ?? [])]
  // A file written within the timestamp's granularity of the compare may
  // have changed after it under the same identity (racy git): not kept.
  const newest = Math.max(
    ...read(files).map(
      (f) => statSync(path.join(root, f), { throwIfNoEntry: false })?.mtimeMs ?? 0,
    ),
  )
  if (newest > started - 1000) return
  try {
    const tmp = `${stampFile}.${process.pid}`
    writeFileSync(tmp, JSON.stringify({ sig: sigOf(files), files }))
    renameSync(tmp, stampFile)
  } catch {
    // Not kept: the next run compares again.
  }
}
