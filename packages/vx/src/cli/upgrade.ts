// `vx upgrade [TAG]`: bring this vx to a newer release the way it was
// installed. A hand-installed binary replaces itself: it fetches its platform
// package (`@vzn/vx-<os>-<arch>`) from the configured registry
// (`resolveRegistry`), checks npm's signature over `name@version:integrity`
// against the pinned key, checks the tarball's SHA-512 against that integrity,
// and only then extracts, stages beside the old binary and renames over it. The
// signature proves the bytes are npm's: the serving host cannot mint it
// (pnpm/get checks the same). In a project it writes the version into every
// package.json that lists vx or a plugin, and nothing else: the install, the
// lockfile and catalogs are the package manager's (M 2026-12-22). A global a
// package manager installed goes through that manager, never by renaming over
// its file. vx never installs Node or a package manager. Handed a call by a global vx, the project's vx moves that global too
// (`upgradeGlobal`). `upgrade`, not `update`, as bun and deno name it.

import {
  constants,
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import { access, chmod, chown, link, mkdtemp, rename, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import { flagHint, refuse, seeHelp } from './help.js'
import { resolveRegistry, type Registry } from './registry.js'
import { homeDir, UserError } from '../util/index.js'
import * as ui from '../ui/index.js'
import { sayNotice } from '../ui/index.js'
import { findWorkspaceRoot, readLockfile } from '../workspace/index.js'
import { VERSION } from '../version.js'

const PACKAGE = '@vzn/vx'

/**
 * npm's registry signing key (https://registry.npmjs.org/-/npm/v1/keys),
 * pinned: a key fetched from the registry proves nothing about its answers.
 * When npm rotates it, a vx release carries the new one and older ones refuse
 * with that hint.
 */
export const NPM_SIGNING_KEY = {
  id: 'SHA256:DhQ8wR5APBvFHLF/+Tc+AYvPOdTpcIDqOhxsBHRwC7U',
  spki: 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEY6Ya7W++7aUPzvMTrezH6Ycx3c+HOKYCcNGybJZSCJq/fd7Qa8uuAKtdIkUQtQiEKERhAmE5lMMJhP8OkDOa2g==',
}

/** A registry key: its id as npm names it, and its SPKI DER, base64. */
export interface SigningKey {
  id: string
  spki: string
}

/**
 * A Bun standalone-binary path lives under the bunfs virtual root.
 * Marker: `/$bunfs/...`.
 */
export function isBunfsPath(p: string): boolean {
  return p.startsWith('/$bunfs')
}

/**
 * True when running as a compiled binary. Keys off `Bun.main` (and argv[1]),
 * `import.meta.path` last: under `--minify --bytecode`, vx's release flags,
 * `import.meta.path` reports the source path, and every installed binary
 * refused as "running from source".
 */
export function isCompiledBinary(): boolean {
  return (
    isBunfsPath(Bun.main) || isBunfsPath(process.argv[1] ?? '') || isBunfsPath(import.meta.path)
  )
}

/**
 * The package directory owning `execPath` under a `node_modules` (an
 * npm-installed platform binary). Renaming over it lasts until the next `npm
 * install` puts npm's version back, and `npm ls` disagrees meanwhile, so such
 * an install updates through its manager (`managedInstall`). Null for a
 * hand-installed binary.
 */
export function npmOwnedBinary(execPath: string): string | null {
  const parts = execPath.split(/[\\/]/)
  const at = parts.lastIndexOf('node_modules')
  if (at === -1) return null
  const scoped = parts[at + 1]?.startsWith('@') === true
  const pkg = parts.slice(at + 1, at + (scoped ? 3 : 2)).join('/')
  return pkg.length > 0 ? pkg : 'node_modules'
}

function platformPackage(): string {
  const os = process.platform
  const arch = process.arch === 'x64' || process.arch === 'arm64' ? process.arch : null
  if ((os !== 'darwin' && os !== 'linux') || arch === null) {
    throw new UserError(
      `vx upgrade: unsupported platform ${process.platform}/${process.arch} — vx ships binaries for linux and darwin on x64 and arm64; elsewhere the @vzn/vx package runs from source, which needs Bun`,
    )
  }
  return `${PACKAGE}-${os}-${arch}`
}

/** The registry spec for `TAG`: `v0.4.0` and `0.4.0` name a version; none is `latest`. */
export function versionSpec(tag: string | undefined): string {
  if (tag === undefined) return 'latest'
  const v = tag.startsWith('v') ? tag.slice(1) : tag
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(v)) {
    throw new UserError(
      `vx upgrade: ${JSON.stringify(tag)} is not a version (expected v<major>.<minor>.<patch>)`,
      'VX_E_USAGE',
    )
  }
  return v
}

/**
 * How long a registry may stay silent before headers or between body chunks:
 * one that took the connection and never answered hung `vx upgrade` and `vx
 * init`. A slow, moving download is never cut.
 */
const SILENCE_MS = 30_000

const silence = (ms: number): Error => new Error(`no answer in ${ms / 1000} s`)

/**
 * Calls `onSilent` once `ms` passes with no `heard()`, counting only time
 * vx was awake: one timer across a frozen event loop (a laptop asleep, a
 * Ctrl-Z, a held main thread) fired on waking, before the bytes already
 * waiting were read, and refused a registry that had answered. Each tick
 * counts at most two ticks of wall time.
 */
function silenceWatch(ms: number, onSilent: () => void): { heard(): void; stop(): void } {
  const tick = ms / 10
  let silent = 0
  let last = performance.now()
  const timer = setInterval(() => {
    const now = performance.now()
    silent += Math.min(now - last, 2 * tick)
    last = now
    if (silent < ms) return
    clearInterval(timer)
    onSilent()
  }, tick)
  return {
    heard() {
      silent = 0
      last = performance.now()
    },
    stop: () => clearInterval(timer),
  }
}

/**
 * `fetch` to an unreachable host rejects with Bun's own `TypeError`, printed as
 * an internal error with a stack: one line instead, host and reason. `quiet`
 * aborts after `silenceMs` without headers.
 */
async function fetchOrRefuse(
  url: string,
  init: RequestInit,
  what: string,
  verb: string,
  quiet: AbortController,
  silenceMs: number,
  registry: Registry,
): Promise<Response> {
  const watch = silenceWatch(silenceMs, () => quiet.abort(silence(silenceMs)))
  try {
    return await fetch(url, { ...init, ...registry.net?.(url), signal: quiet.signal })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    throw new UserError(
      `${verb}: could not reach ${new URL(url).host} to ${what} (${message}) — ${
        /certificate|CERT/.test(`${message} ${String((err as { code?: unknown }).code)}`)
          ? 'name the file of the certificate authority that signed it in NODE_EXTRA_CA_CERTS'
          : 'check the network or the proxy'
      } and re-run`,
    )
  } finally {
    watch.stop()
  }
}

/**
 * A response body read to the end. The connection can drop after the headers:
 * Bun rejects the read with a `TypeError` `fetchOrRefuse` never sees. A body
 * silent for `silenceMs` is the same refusal.
 */
async function bodyOrRefuse<T>(
  res: Response,
  parse: (bytes: Uint8Array) => T,
  url: string,
  what: string,
  verb: string,
  quiet: AbortController,
  silenceMs: number,
): Promise<T> {
  let watch: ReturnType<typeof silenceWatch> | undefined
  try {
    const parts: Uint8Array[] = []
    const reader = res.body?.getReader()
    let refuse: ((err: Error) => void) | undefined
    watch = silenceWatch(silenceMs, () => refuse?.(silence(silenceMs)))
    for (;;) {
      if (reader === undefined) break
      const next = await new Promise<Awaited<ReturnType<typeof reader.read>>>((resolve, reject) => {
        refuse = reject
        reader.read().then(resolve, reject)
      })
      if (next.done) break
      watch.heard()
      parts.push(next.value)
    }
    return parse(new Uint8Array(Bun.concatArrayBuffers(parts)))
  } catch (err) {
    quiet.abort()
    const message = err instanceof Error ? err.message : String(err)
    throw new UserError(
      `${verb}: could not ${what} from ${new URL(url).host} (${message}) — nothing replaced; check the network or the proxy and re-run`,
    )
  } finally {
    watch?.stop()
  }
}

/** The registry's document for `pkg@spec` (`latest` or a version). */
export async function fetchManifest(
  pkg: string,
  spec: string,
  verb = 'vx upgrade',
  registry: Registry = resolveRegistry(pkg.split('/')[0]!),
  silenceMs = SILENCE_MS,
): Promise<unknown> {
  const url = `${registry.url}${pkg}/${spec}`
  const quiet = new AbortController()
  const res = await fetchOrRefuse(
    url,
    {
      redirect: 'follow',
      headers: {
        Accept: 'application/json',
        'User-Agent': `vx/${VERSION}`,
        ...authHeader(registry, url),
      },
    },
    'read the release',
    verb,
    quiet,
    silenceMs,
    registry,
  )
  if (!res.ok) {
    quiet.abort()
    throw new UserError(
      `${verb}: could not read ${pkg}@${spec} from ${new URL(url).host} (${res.status})${res.status === 404 && spec !== 'latest' ? ` — is ${spec} a published version?` : ''}${res.status === 401 || res.status === 403 ? ' — check the registry credentials in .npmrc, .yarnrc.yml or bunfig.toml' : ''}`,
    )
  }
  // A body that is not JSON (a captive portal's page, a proxy's error
  // page served with a 200) is the same refusal as a cut one.
  const json = (bytes: Uint8Array): unknown => JSON.parse(new TextDecoder().decode(bytes))
  return await bodyOrRefuse(res, json, url, 'read the release', verb, quiet, silenceMs)
}

function authHeader(registry: Registry, url: string): Record<string, string> {
  const auth = registry.auth(url)
  return auth === undefined ? {} : { Authorization: auth }
}

/** What a verified registry document names: the version, its tarball and the signed integrity. */
export interface SignedRelease {
  version: string
  tarball: string
  integrity: string
}

/**
 * The tarball and integrity of `pkg` in `manifest`, once npm's signature over
 * `pkg@version:integrity` verifies against `key`; every refusal precedes the
 * download. The message is built from the package asked for, so another
 * package's signature does not verify.
 */
export function verifiedRelease(
  manifest: unknown,
  pkg: string,
  key: SigningKey = NPM_SIGNING_KEY,
): SignedRelease {
  const m = (typeof manifest === 'object' && manifest !== null ? manifest : {}) as {
    version?: unknown
    dist?: { tarball?: unknown; integrity?: unknown; signatures?: unknown }
  }
  const version = typeof m.version === 'string' ? m.version : ''
  const tarball = m.dist?.tarball
  const integrity = m.dist?.integrity
  if (version === '' || typeof tarball !== 'string') {
    throw new UserError(
      `vx upgrade: the npm registry published no tarball for ${pkg}${version === '' ? '' : `@${version}`} — nothing replaced`,
    )
  }
  if (!tarball.startsWith('https://')) {
    throw new UserError(
      `vx upgrade: the npm registry's tarball for ${pkg}@${version} is not https (${tarball}) — nothing replaced; serve the mirror's tarballs over https`,
    )
  }
  if (typeof integrity !== 'string' || !/^sha512-[A-Za-z0-9+/]+=*$/.test(integrity)) {
    throw new UserError(
      `vx upgrade: the npm registry published no SHA-512 integrity for ${pkg}@${version} — nothing to verify the download against, so it is not attempted`,
    )
  }
  const signatures = Array.isArray(m.dist?.signatures)
    ? (m.dist.signatures as unknown[]).filter(
        (s): s is { keyid: string; sig: string } =>
          typeof s === 'object' &&
          s !== null &&
          typeof (s as { keyid?: unknown }).keyid === 'string' &&
          typeof (s as { sig?: unknown }).sig === 'string',
      )
    : []
  if (signatures.length === 0) {
    throw new UserError(
      `vx upgrade: ${pkg}@${version} carries no npm registry signature, so it cannot be verified — nothing replaced`,
    )
  }
  const ours = signatures.filter((s) => s.keyid === key.id)
  if (ours.length === 0) {
    throw new UserError(
      `vx upgrade: ${pkg}@${version} is signed with an npm key this vx does not know (${[...new Set(signatures.map((s) => s.keyid))].join(', ')}) — if npm rotated its signing key, this vx's installer needs updating: install the new release from https://github.com/vznjs/vx/releases, or with your package manager. Nothing replaced`,
    )
  }
  // At the top it cost every vx run 7 ms: Bun loads all of it at once.
  const { createPublicKey, verify } = process.getBuiltinModule('node:crypto')
  const publicKey = createPublicKey({
    key: Buffer.from(key.spki, 'base64'),
    format: 'der',
    type: 'spki',
  })
  const message = Buffer.from(`${pkg}@${version}:${integrity}`)
  const valid = ours.some((s) => {
    try {
      return verify('sha256', message, publicKey, Buffer.from(s.sig, 'base64'))
    } catch {
      return false
    }
  })
  if (!valid) {
    throw new UserError(
      `vx upgrade: the npm registry signature for ${pkg}@${version} is not valid — refusing to install; nothing replaced`,
    )
  }
  return { version, tarball, integrity }
}

/** Download `release.tarball` and check its bytes against the signed SHA-512. */
async function downloadVerified(
  release: SignedRelease,
  registry: Registry,
  silenceMs: number,
): Promise<Uint8Array> {
  const url = release.tarball
  const quiet = new AbortController()
  const res = await fetchOrRefuse(
    url,
    { redirect: 'follow', headers: authHeader(registry, url) },
    'download the release',
    'vx upgrade',
    quiet,
    silenceMs,
    registry,
  )
  if (!res.ok) {
    quiet.abort()
    throw new UserError(
      `vx upgrade: download failed (${res.status}) — ${url} — nothing replaced; re-run`,
    )
  }
  const bytes = await bodyOrRefuse(
    res,
    (b) => b,
    url,
    'download the release',
    'vx upgrade',
    quiet,
    silenceMs,
  )
  const got = `sha512-${new Bun.CryptoHasher('sha512').update(bytes).digest('base64')}`
  if (got !== release.integrity) {
    throw new UserError(
      `vx upgrade: the download did not match the integrity npm signed (expected ${release.integrity}, got ${got}) — nothing replaced; try again, and if it repeats the tarball is not the one npm published`,
    )
  }
  return bytes
}

/**
 * The `package/vx` file of the platform tarball (gzipped ustar). Already
 * verified, so this reads; it does not defend.
 */
export function binaryFromTarball(tgz: Uint8Array): Uint8Array {
  let tar: Uint8Array
  try {
    tar = Bun.gunzipSync(tgz as Uint8Array<ArrayBuffer>)
  } catch {
    throw new UserError(
      'vx upgrade: the release tarball is not gzip — nothing replaced; check that the registry or mirror serves npm tarballs as published',
    )
  }
  const text = (b: Uint8Array): string => new TextDecoder().decode(b).replace(/\0[\s\S]*$/, '')
  for (let at = 0; at + 512 <= tar.length;) {
    const head = tar.subarray(at, at + 512)
    const name = text(head.subarray(0, 100))
    if (name === '') break
    const prefix = text(head.subarray(257, 263)) === 'ustar' ? text(head.subarray(345, 500)) : ''
    const size = Number.parseInt(text(head.subarray(124, 136)).trim() || '0', 8)
    const type = head[156]
    const body = at + 512
    if (
      (prefix === '' ? name : `${prefix}/${name}`) === 'package/vx' &&
      (type === 0x30 || type === 0)
    ) {
      return tar.slice(body, body + size)
    }
    at = body + Math.ceil(size / 512) * 512
  }
  throw new UserError(
    'vx upgrade: the release tarball holds no package/vx — nothing replaced; check that the registry or mirror serves npm tarballs as published',
  )
}

/**
 * The release of `pkg@spec`, its document verified, nothing downloaded:
 * `download` fetches, checks integrity and extracts. A signed version other
 * than the one asked, or a `latest` below `current`, is refused. Null when the
 * release is `current`.
 */
async function signedRelease(
  pkg: string,
  spec: string,
  key: SigningKey,
  current: string,
  silenceMs = SILENCE_MS,
): Promise<{ version: string; download: () => Promise<Uint8Array> } | null> {
  const registry = resolveRegistry(pkg.split('/')[0]!)
  const release = verifiedRelease(
    await fetchManifest(pkg, spec, undefined, registry, silenceMs),
    pkg,
    key,
  )
  // The signature proves the bytes, not that they are the version asked: a
  // mirror could hand back an older one.
  if (spec !== 'latest' && release.version !== spec) {
    throw new UserError(
      `vx upgrade: the npm registry answered ${pkg}@${spec} with version ${release.version} — refusing to install; nothing replaced`,
    )
  }
  if (release.version === current) return null
  if (spec === 'latest') refuseOlderLatest(release.version, current, pkg)
  return {
    version: release.version,
    download: async () => binaryFromTarball(await downloadVerified(release, registry, silenceMs)),
  }
}

/**
 * The verified binary of `pkg@spec`: document signature, tarball integrity,
 * extraction, each refusing before the next. Refusals as `resolveRelease`.
 * `announce` hears the version before the download; `silenceMs` bounds each
 * registry wait.
 */
export async function releaseBinary(
  pkg: string,
  spec: string,
  announce: (version: string) => void,
  key: SigningKey = NPM_SIGNING_KEY,
  current = VERSION,
  silenceMs = SILENCE_MS,
): Promise<Uint8Array | null> {
  const release = await signedRelease(pkg, spec, key, current, silenceMs)
  if (release === null) return null
  announce(release.version)
  return await release.download()
}

/**
 * Refuses a `latest` below `current`: a lagging mirror or a pulled release is
 * no upgrade, for every install kind (a manager's install went down with exit
 * 0). A version named explicitly may go back.
 */
function refuseOlderLatest(latest: string, current: string, pkg = PACKAGE): void {
  if (Bun.semver.order(latest, current) >= 0) return
  throw new UserError(
    `vx upgrade: the registry's latest ${pkg} is ${latest}, below this vx's ${current} — nothing replaced; to go back, ask for it: vx upgrade v${latest}`,
  )
}

/**
 * Replace `dest` with the bytes `fetchBinary` returns (null: nothing to do,
 * returns false), keeping its mode and, as root, owner (a 0750 install came
 * back 0755). Writability beside `dest` is checked before downloading.
 * `starts`, when given, asks the new binary to run; false restores the old one:
 * verified bytes do not prove this machine can run them (an older CPU, a
 * `noexec` mount).
 */
export async function replaceBinary(
  dest: string,
  fetchBinary: () => Promise<Uint8Array | null>,
  starts?: (dest: string) => boolean,
): Promise<boolean> {
  // The swap writes beside the binary: an unwritable directory (root-owned
  // /usr/local/bin) failed at the rename after the whole download, with a hint
  // naming npm.
  const dir = path.dirname(dest)
  await access(dir, constants.W_OK).catch((err: NodeJS.ErrnoException) => {
    throw new UserError(
      `vx upgrade: cannot write to ${dir} (${err.code ?? err.message}), where this vx lives — nothing downloaded; re-run as a user who can (sudo vx upgrade), or install vx somewhere you can write`,
    )
  })
  const bytes = await fetchBinary()
  if (bytes === null) return false
  if (bytes.byteLength === 0) {
    throw new UserError(`vx upgrade: the release's binary is empty — nothing replaced`)
  }
  // A fresh directory, not a pid-built name: anyone who can write the install
  // dir could plant a link there, and `sudo vx upgrade` wrote through it as
  // root.
  let stage: string
  try {
    stage = await mkdtemp(path.join(dir, '.vx-upgrade-'))
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    throw new UserError(
      `vx upgrade: could not stage the new binary in ${dir} (${msg}) — nothing replaced; check the permissions of ${dir}`,
    )
  }
  const tmp = path.join(stage, 'new')
  const old = path.join(stage, 'previous')
  let kept = false
  try {
    const was = await stat(dest).catch(() => null)
    await Bun.write(tmp, bytes)
    // Its mode, executable wherever it is readable: a 0750 install stays
    // group-only, and a binary is never left without its execute bits.
    await chmod(tmp, was === null ? 0o755 : (was.mode & 0o7777) | ((was.mode & 0o444) >> 2))
    if (was !== null && process.getuid?.() === 0) await chown(tmp, was.uid, was.gid)
    // A second name for the binary being replaced, so a new one that does
    // not start can be put back; the rename below stays the one atomic swap.
    if (starts !== undefined && was !== null) {
      await link(dest, old)
      kept = true
    }
    await rename(tmp, dest)
  } catch (err) {
    await rm(stage, { recursive: true, force: true })
    const msg = err instanceof Error ? err.message : String(err)
    throw new UserError(
      `vx upgrade: could not replace ${dest} (${msg}) — nothing replaced; check the permissions of ${dest} and its directory`,
    )
  }
  if (starts === undefined || starts(dest)) {
    await rm(stage, { recursive: true, force: true })
    return true
  }
  if (kept) await rename(old, dest)
  await rm(stage, { recursive: true, force: true })
  throw new UserError(
    `vx upgrade: the new binary did not start on this machine (\`${dest} --version\` failed)${kept ? ' — the previous vx is back in place' : ''}. Nothing else changed; report it with this os/arch`,
  )
}

/** A vx in its package manager's own global tree. */
export interface GlobalInstall {
  manager: 'npm' | 'pnpm' | 'bun' | 'yarn'
  scope: 'global'
  /** Where to run the update; `''` for one not installed yet (`vx init`). */
  cwd: string
}

/** A vx that is a dependency of `cwd`'s package.json. */
export interface ProjectInstall {
  scope: 'project'
  cwd: string
}

/** An install the package manager runs: a global, or what `vx init` adds to a project. */
export type ManagedInstall =
  | GlobalInstall
  | (ProjectInstall & {
      manager: GlobalInstall['manager']
      /** The project field that lists `@vzn/vx`. */
      field?: 'dependencies' | 'devDependencies' | 'optionalDependencies'
      /** The `@vzn/vx-*` plugins installed with core. */
      plugins?: string[]
    })

const FIELDS = ['devDependencies', 'dependencies', 'optionalDependencies'] as const

/** `file` as a JSON object, or null where there is none; one that is not JSON is refused. */
function readJson(file: string): Record<string, unknown> | null {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR') return null
    throw new UserError(
      `vx upgrade: could not read ${file} (${(err as Error).message}) — give this user read access to it, then run vx upgrade again`,
    )
  }
  let v: unknown
  try {
    // A byte-order mark is stripped, as npm strips it.
    v = JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch (err) {
    // Read as absent, it sent the user to "no package.json lists vx".
    throw new UserError(
      `vx upgrade: ${file} is not JSON (${(err as Error).message}) — fix it, then run vx upgrade again`,
    )
  }
  return typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : null
}

function lockText(file: string): string {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}

/** Whether `dir`'s package.json lists `@vzn/vx`. */
function listsVx(dir: string): boolean {
  const pkg = readJson(path.join(dir, 'package.json'))
  return FIELDS.some((f) => {
    const deps = pkg?.[f]
    return typeof deps === 'object' && deps !== null && PACKAGE in deps
  })
}

/** The folder from `cwd` up to its workspace's root whose package.json lists vx, installed yet or not. */
export async function projectListing(cwd: string): Promise<ProjectInstall | undefined> {
  const root = await findWorkspaceRoot(cwd).catch(() => undefined)
  if (root === undefined) return undefined
  for (let d = path.resolve(cwd); ; d = path.dirname(d)) {
    if (listsVx(d)) return { scope: 'project', cwd: d }
    if (d === root || path.dirname(d) === d) return undefined
  }
}

/** A release's platform binary, which the launcher pulls in itself: no plugin. */
const PLATFORM = /^@vzn\/vx-(?:darwin|linux)-(?:x64|arm64)$/

/** The project's package manager: its lockfile, then what package.json names, then the tree's shape. */
export function projectManager(dir: string, execPath: string): GlobalInstall['manager'] {
  for (let d = dir; ; d = path.dirname(d)) {
    if (existsSync(path.join(d, 'pnpm-lock.yaml'))) return 'pnpm'
    if (existsSync(path.join(d, 'bun.lock')) || existsSync(path.join(d, 'bun.lockb'))) return 'bun'
    if (existsSync(path.join(d, 'yarn.lock'))) return 'yarn'
    if (
      existsSync(path.join(d, 'package-lock.json')) ||
      existsSync(path.join(d, 'npm-shrinkwrap.json'))
    )
      return 'npm'
    const declared = declaredManager(path.join(d, 'package.json'))
    if (typeof declared === 'string') {
      const name = declared.split('@')[0]
      if (name === 'pnpm' || name === 'bun' || name === 'yarn' || name === 'npm') return name
    }
    // Only pnpm reads it: a workspace not installed yet got npm, its
    // package-lock.json, and no pnpm-lock.yaml.
    if (existsSync(path.join(d, 'pnpm-workspace.yaml'))) return 'pnpm'
    if (path.dirname(d) === d) break
  }
  if (execPath.includes(`${path.sep}node_modules${path.sep}.pnpm${path.sep}`)) return 'pnpm'
  // The repo names none: one that is on this machine.
  const PATH = process.env['PATH'] ?? ''
  return MANAGERS.find((m) => Bun.which(m, { PATH }) !== null) ?? 'npm'
}

const MANAGERS = ['npm', 'pnpm', 'bun', 'yarn'] as const

/** How to ask for the latest vx with the runner whose cache `p` (a POSIX path) is in. */
function cacheRunner(p: string): string {
  if (p.includes('/_npx/')) return 'npx @vzn/vx@latest'
  if (p.includes('/pnpm/dlx/')) return 'pnpm dlx @vzn/vx@latest'
  if (/\/\.?bunx-[^/]*\//.test(p)) return 'bunx @vzn/vx@latest'
  if (/\/xfs-[^/]*\/dlx-[^/]*\//.test(p)) return 'yarn dlx @vzn/vx@latest'
  // pnpm 8's `<tmp>/dlx-<pid>/` too: no runner to name for sure.
  return '@vzn/vx@latest, with the runner that started this one'
}

/**
 * The one-off runner of `dir`'s package manager, for a hint that names a
 * package to run: the workspace's own, never one it does not use. Yarn 1 has
 * no `dlx`, and Yarn 2+'s keeps packages zipped, where no Bun reads them: its
 * users get npm's, which comes with Node.
 */
export function workspaceRunner(dir: string, execPath = process.execPath): string {
  const manager = projectManager(dir, execPath)
  return { npm: 'npx', pnpm: 'pnpm dlx', bun: 'bunx', yarn: 'npx' }[manager]
}

/**
 * The manager a global vx goes in with: `asked` (the one that started vx),
 * else `dir`'s own, else any on PATH. Never one the machine lacks while
 * another is there (an npm workspace got `bun add -g` with no Bun), and never
 * Yarn 2+, which has no global add.
 */
export function globalManager(
  dir: string | null,
  execPath: string,
  asked?: GlobalInstall['manager'],
  onPath: (bin: string) => boolean = (bin) => Bun.which(bin) !== null,
): GlobalInstall['manager'] {
  // The manager that started vx, or installed it, is there.
  if (asked !== undefined && !(asked === 'yarn' && dir !== null && isYarnBerry(dir))) return asked
  const own = dir === null ? undefined : projectManager(dir, execPath)
  const fit = [own, ...MANAGERS].filter(
    (m): m is GlobalInstall['manager'] =>
      m !== undefined && !(m === 'yarn' && dir !== null && isYarnBerry(dir)),
  )
  return fit.find(onPath) ?? fit[0]!
}

/**
 * Yarn 2+ installing without a node_modules (Plug'n'Play, its default): vx's
 * plugins are imported from one, and init wrote a workspace file that could
 * not load.
 */
export function withoutNodeModules(dir: string): boolean {
  const linker = (d: string): unknown => {
    const v: unknown = Bun.YAML.parse(lockText(path.join(d, '.yarnrc.yml')))
    return typeof v === 'object' && v !== null
      ? (v as Record<string, unknown>)['nodeLinker']
      : undefined
  }
  let named: unknown = process.env['YARN_NODE_LINKER']
  try {
    for (let d = dir; named === undefined; d = path.dirname(d)) {
      named = linker(d)
      if (path.dirname(d) === d) break
    }
    named ??= linker(homeDir() ?? dir)
  } catch {
    // quiet: a file that is not YAML is Yarn's to refuse
    return false
  }
  return (
    (named === undefined || named === 'pnp') &&
    (isYarnBerry(dir) || existsSync(path.join(dir, '.pnp.cjs')))
  )
}

/**
 * Yarn 2+: a `.yarnrc.yml`, a `packageManager` of yarn@2 or later (Corepack),
 * or a lockfile in its format (`__metadata:`). Read up to the lockfile or
 * the git top-level: a home directory's files are not the workspace's.
 */
function isYarnBerry(dir: string): boolean {
  for (let d = dir; ; d = path.dirname(d)) {
    if (existsSync(path.join(d, '.yarnrc.yml'))) return true
    const declared = declaredManager(path.join(d, 'package.json'))
    if (typeof declared === 'string' && declared.startsWith('yarn@'))
      return Number(/^yarn@(\d+)/.exec(declared)?.[1] ?? 1) >= 2
    const lock = path.join(d, 'yarn.lock')
    if (existsSync(lock)) return readFileSync(lock, 'utf8').includes('\n__metadata:')
    if (existsSync(path.join(d, '.git')) || path.dirname(d) === d) return false
  }
}

/**
 * A package.json's `packageManager`, else `devEngines.packageManager`, read as Bun reads the file (comments, a
 * trailing comma): `vx init` asks it of a manifest only Bun may parse, and a
 * file that parses as nothing names no manager.
 */
function declaredManager(file: string): unknown {
  try {
    const v: unknown = Bun.JSONC.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
    if (typeof v !== 'object' || v === null) return undefined
    const { packageManager, devEngines } = v as Record<string, unknown>
    if (packageManager !== undefined) return packageManager
    // One, or a list to pick from: `name@<first version in the range>`, as
    // `packageManager` writes it.
    const wanted = (devEngines as { packageManager?: unknown } | undefined)?.packageManager
    for (const w of Array.isArray(wanted) ? wanted : [wanted]) {
      const { name, version } = (w ?? {}) as { name?: unknown; version?: unknown }
      if (typeof name !== 'string' || !/^(?:npm|pnpm|yarn|bun)$/.test(name)) continue
      return `${name}@${typeof version === 'string' ? version.replace(/^\D+/, '') : ''}`
    }
    return undefined
  } catch {
    return undefined
  }
}

/** `$name` as a POSIX path with `tail` after it; undefined when unset or relative. */
function underEnv(name: string, tail: string): string | undefined {
  const dir = process.env[name]
  if (dir === undefined || !path.isAbsolute(dir)) return undefined
  return `${dir.split(path.sep).join('/').replace(/\/+$/, '')}${tail}`
}

/**
 * How a package manager installed the binary at `execPath`, or null
 * (hand-installed). The path names the tree: a manager's global dir, or a
 * project whose package.json lists `@vzn/vx` (the root, else the nearest above
 * `cwd`, for hoisted workspaces). A manager's cache (npx, bunx) is refused:
 * nothing to upgrade.
 */
export function managedInstall(
  execPath: string,
  cwd: string,
): GlobalInstall | ProjectInstall | null {
  const owner = npmOwnedBinary(execPath)
  if (owner === null) return null
  const p = execPath.split(path.sep).join('/')
  // Yarn PnP unplugs a package with a binary into the project's own
  // `.yarn/unplugged/<pkg>/node_modules/…`: the project is above that, and
  // the folder the binary sits in was read as one that lists no vx.
  const unplugged = p.indexOf('/.yarn/unplugged/')
  const root =
    unplugged >= 0 ? p.slice(0, unplugged) : p.slice(0, `${p}/`.indexOf('/node_modules/'))
  // bunx: `<tmp>/bunx-<uid>-…` (older Bun), `<cache>/.bunx-<uid>/…` (1.4);
  // pnpm dlx: `<cache>/pnpm/dlx/…`; yarn dlx: `<tmp>/dlx-<pid>/…`. Read as a
  // project, the cache's own package.json had the manager add there.
  if (p.includes('/_npx/') || /\/\.?bunx-[^/]*\/|\/pnpm\/dlx\/|\/dlx-[^/]*\//.test(p)) {
    throw new UserError(
      `vx upgrade: this vx runs from a package-manager cache (${execPath}) — nothing is installed to upgrade; ask for the version you want instead: ${cacheRunner(p)}`,
    )
  }
  if (/\/v\d+\/links\//.test(p)) {
    const linked = virtualStoreOwner(execPath, p, cwd)
    if (linked !== undefined) return linked
  }
  // A global dir moved by BUN_INSTALL or PNPM_HOME read as a project, which
  // `vx upgrade -g` refused as "the project's own".
  if (p.includes('/.bun/install/global/') || root === underEnv('BUN_INSTALL', '/install/global'))
    return { manager: 'bun', scope: 'global', cwd: root }
  const pnpmHome = underEnv('PNPM_HOME', '/global/')
  if (/\/pnpm\/global\/|\/pnpm-global\//.test(p))
    return { manager: 'pnpm', scope: 'global', cwd: root }
  // pnpm's global dir is `<PNPM_HOME>/global/<layout>`, its store `.pnpm` in it.
  const layout =
    pnpmHome !== undefined && p.startsWith(pnpmHome)
      ? /^\d+\//.exec(p.slice(pnpmHome.length))
      : null
  if (layout !== null)
    return { manager: 'pnpm', scope: 'global', cwd: `${pnpmHome}${layout[0].slice(0, -1)}` }
  if (/\/yarn\/global\//.test(p)) return { manager: 'yarn', scope: 'global', cwd: root }
  if (listsVx(root)) return { scope: 'project', cwd: root }
  for (
    let d = path.resolve(cwd);
    d === root || d.startsWith(`${root}${path.sep}`);
    d = path.dirname(d)
  ) {
    if (listsVx(d)) return { scope: 'project', cwd: d }
    if (path.dirname(d) === d) break
  }
  // npm's global tree: `<prefix>/lib/node_modules` (nvm, volta, Homebrew alike).
  if (path.basename(root) === 'lib' && !existsSync(path.join(root, 'package.json'))) {
    return { manager: 'npm', scope: 'global', cwd: root }
  }
  throw new UserError(
    `vx upgrade: this vx was installed by a package manager (${execPath} belongs to ${owner}), but no package.json from ${cwd} up lists ${PACKAGE} — run the upgrade with the manager that installed it, e.g. npm install -g ${PACKAGE}@latest`,
  )
}

/**
 * Who installed a vx pnpm 11+ links from its global virtual store
 * (`<pnpm home>/store/v11/links/…`): every global install, and a project's
 * under `enableGlobalVirtualStore`. The path names neither, and
 * `vx upgrade -g` refused a pnpm 12 global as unknown: the owner is the
 * project from `cwd` up, else the global dir, whose `@vzn/vx` links to
 * this very binary.
 */
function virtualStoreOwner(
  execPath: string,
  p: string,
  cwd: string,
): GlobalInstall | ProjectInstall | undefined {
  const real = (f: string): string | undefined => {
    try {
      return realpathSync(f)
    } catch {
      return undefined
    }
  }
  const self = real(execPath)
  const parts = p.split('/')
  const at = parts.lastIndexOf('node_modules')
  // `@vzn/vx-<platform>/vx`: its path beside `@vzn/vx`'s real dir.
  const tail = parts.slice(at + 2)
  const reaches = (dir: string): boolean => {
    const pkg = real(path.join(dir, 'node_modules', ...PACKAGE.split('/')))
    return pkg !== undefined && self !== undefined && real(path.join(pkg, '..', ...tail)) === self
  }
  for (let d = path.resolve(cwd); ; d = path.dirname(d)) {
    if (listsVx(d) && reaches(d)) return { scope: 'project', cwd: d }
    if (path.dirname(d) === d) break
  }
  const store = p.lastIndexOf('/store/')
  const homes = [underEnv('PNPM_HOME', ''), store === -1 ? undefined : p.slice(0, store)]
  for (const home of homes) {
    if (home === undefined || home === '') continue
    const global = path.join(home, 'global')
    let layouts: string[]
    try {
      layouts = readdirSync(global)
    } catch {
      continue
    }
    for (const layout of layouts) {
      let dirs: string[]
      try {
        dirs = readdirSync(path.join(global, layout))
      } catch {
        continue
      }
      // The layout dir, not the install's: pnpm replaces that one, and the
      // upgrade's cwd went with it.
      if (dirs.some((d) => reaches(path.join(global, layout, d))))
        return { manager: 'pnpm', scope: 'global', cwd: path.join(global, layout) }
    }
  }
  return undefined
}

/** The argv that brings `install` to `version`. */
export function upgradeArgv(install: ManagedInstall, version: string): string[] {
  const spec = `${PACKAGE}@${version}`
  const { manager } = install
  if (install.scope === 'global') {
    if (manager === 'yarn') return ['yarn', 'global', 'add', spec]
    // npm's -g writes to its configured prefix, not where this vx lives: a
    // global under another prefix (`npm i -g --prefix`, an old
    // NPM_CONFIG_PREFIX) was left as it was while a second one went in.
    if (manager === 'npm')
      // No tree yet (`vx init`): npm's own prefix; `--prefix .` installed into the cwd.
      return install.cwd === ''
        ? ['npm', 'install', '-g', spec]
        : ['npm', 'install', '-g', '--prefix', path.dirname(install.cwd), spec]
    return [manager, 'add', '-g', spec]
  }
  const field = install.field ?? 'devDependencies'
  const flag = {
    npm: {
      devDependencies: '--save-dev',
      dependencies: '--save',
      optionalDependencies: '--save-optional',
    },
    pnpm: {
      devDependencies: '--save-dev',
      dependencies: '--save-prod',
      optionalDependencies: '--save-optional',
    },
    bun: { devDependencies: '--dev', dependencies: '', optionalDependencies: '--optional' },
    yarn: { devDependencies: '--dev', dependencies: '', optionalDependencies: '--optional' },
  }[manager][field]
  const catalogued = cataloguedNames(install)
  const specs = [PACKAGE, ...(install.plugins ?? [])]
    .filter((p) => !catalogued.has(p))
    .map((p) => `${p}@${version}`)
  // Every one comes from a catalog: the install links it.
  if (specs.length === 0) return [manager, 'install']
  const argv = manager === 'npm' ? ['npm', 'install', ...specs] : [manager, 'add', ...specs]
  if (flag !== '') argv.push(flag)
  // Listed is not installed: NODE_ENV=production and npm's `omit` left vx out.
  if (manager === 'npm' && field !== 'dependencies')
    argv.push(`--include=${field === 'devDependencies' ? 'dev' : 'optional'}`)
  // npm writes `^<version>` over an exact pin; pnpm, bun and yarn 1 keep it.
  // Mixed forms: all exact here, `settleArgv` gives the ranges back.
  if (manager === 'npm' && npmForms(install).exact.length > 0) argv.push('--save-exact')
  // pnpm refuses an `add` at a workspace's root without saying it means the root.
  if (manager === 'pnpm' && existsSync(path.join(install.cwd, 'pnpm-workspace.yaml')))
    argv.push('--workspace-root')
  // Yarn 1 refuses one there without -W; Berry, whose lockfile carries
  // `__metadata`, has no such flag.
  if (
    manager === 'yarn' &&
    readJson(path.join(install.cwd, 'package.json'))?.['workspaces'] !== undefined &&
    !lockText(path.join(install.cwd, 'yarn.lock')).includes('__metadata:')
  )
    argv.push('-W')
  return argv
}

const EXACT = /^=?v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/

/** The specs `install`'s package.json lists for what it moves; none for a global. */
function listedSpecs(install: ManagedInstall): Map<string, string> {
  const out = new Map<string, string>()
  if (install.scope !== 'project') return out
  const deps = readJson(path.join(install.cwd, 'package.json'))?.[
    install.field ?? 'devDependencies'
  ]
  if (typeof deps !== 'object' || deps === null) return out
  for (const name of [PACKAGE, ...(install.plugins ?? [])]) {
    const spec = (deps as Record<string, unknown>)[name]
    if (typeof spec === 'string') out.set(name, spec.trim())
  }
  return out
}

/** What `install` moves, by the form its pin has; one not listed yet follows core's. */
function npmForms(install: ManagedInstall): { exact: string[]; ranged: string[] } {
  const specs = listedSpecs(install)
  const names = [PACKAGE, ...(install.scope === 'project' ? (install.plugins ?? []) : [])]
  const isExact = (n: string): boolean => EXACT.test(specs.get(n) ?? specs.get(PACKAGE) ?? '')
  return { exact: names.filter(isExact), ranged: names.filter((n) => !isExact(n)) }
}

/**
 * The packages `install` holds that its package.json lists from a catalog: an
 * `add` of one would write a plain version over `catalog:`.
 */
function cataloguedNames(install: ManagedInstall): Set<string> {
  return new Set(
    [...listedSpecs(install)].filter(([, s]) => s.startsWith('catalog:')).map(([n]) => n),
  )
}

/** A release's own specs, which name no registry version: `workspace:`, `file:` and the like. */
const LOCAL = /^(?:workspace|file|link|portal):/

/** A package.json that names another version of vx or a plugin. */
interface StaleManifest {
  file: string
  /** From the workspace root. */
  rel: string
  /** Its text with the version written in, or undefined where every spec has none to change. */
  next?: string
  /** What it lists by no version (`catalog:`, `latest`), each with its spec. */
  unversioned: [string, string][]
}

/**
 * Every package.json that names vx or a plugin at another version: the one that
 * lists this vx, the root's and every project's. Every @vzn package releases
 * together, so all move, each pin keeping its `^` or `~`.
 */
async function staleManifests(cwd: string, version: string): Promise<StaleManifest[]> {
  const root = await findWorkspaceRoot(cwd).catch(() => null)
  const lock = root === null ? null : await readLockfile(root).catch(() => null)
  const base = root ?? cwd
  const dirs = new Set([path.resolve(cwd), path.resolve(base)])
  for (const dir of Object.keys(lock?.projects ?? {})) dirs.add(path.resolve(base, dir))
  const stale: StaleManifest[] = []
  for (const dir of dirs) {
    const file = path.join(dir, 'package.json')
    const pkg = readJson(file)
    if (pkg === null) continue
    const text = readFileSync(file, 'utf8')
    let next = text
    let moved = false
    const unversioned: [string, string][] = []
    for (const field of FIELDS) {
      const deps = pkg[field]
      if (typeof deps !== 'object' || deps === null) continue
      for (const [name, listed] of Object.entries(deps as Record<string, unknown>)) {
        if (name !== PACKAGE && (!name.startsWith(`${PACKAGE}-`) || PLATFORM.test(name))) continue
        if (typeof listed !== 'string' || LOCAL.test(listed)) continue
        const spec = listed.trim()
        const range = /^([\^~]?)=?v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.exec(spec)?.[1]
        if (range === undefined) {
          // `satisfies` takes a spec that is no range (`catalog:`) as one that holds.
          const allows = /^[*<>=^~v\d]/.test(spec) && Bun.semver.satisfies(version, spec)
          if (!allows) unversioned.push([name, spec])
        } else if (spec !== `${range}${version}`) {
          ;(deps as Record<string, unknown>)[name] = `${range}${version}`
          // Beside its own name only: the file keeps its layout.
          next = next.replaceAll(
            new RegExp(`("${name}"\\s*:\\s*)${RegExp.escape(JSON.stringify(listed))}`, 'g'),
            (_, key: string) => `${key}"${range}${version}"`,
          )
          moved = true
        }
      }
    }
    if (!moved && unversioned.length === 0) continue
    // The same name and pin elsewhere (`overrides`), or an escape in the text.
    if (moved && !Bun.deepEquals(JSON.parse(next.replace(/^\uFEFF/, '')), pkg)) {
      const tab = /^[ \t]+(?=")/m.exec(text)?.[0] ?? '  '
      next = JSON.stringify(pkg, null, tab) + (text.endsWith('\n') ? '\n' : '')
    }
    stale.push({
      file,
      rel: path.relative(base, file),
      ...(moved ? { next } : {}),
      unversioned,
    })
  }
  return stale
}

/**
 * The install that follows `upgradeArgv`'s, if any. pnpm's `add` can write a
 * lockfile its own install does not match: on create-t3-turbo (pnpm 10.19)
 * it re-resolved a peer set (`metro-config@0.83.3(bufferutil)(utf-8-validate)`)
 * and kept the old one linked, so the lockfile plugin refused the next run.
 * A plain install links what the lockfile names, and is a no-op otherwise.
 * npm writes one form over every pin of an install: with exact ones and ranges
 * beside each other, the ranges are written by a second.
 */
export function settleArgv(install: ManagedInstall, version: string): string[] | undefined {
  if (install.manager === 'npm' && install.scope === 'project') {
    const { exact, ranged } = npmForms(install)
    if (exact.length === 0 || ranged.length === 0) return undefined
    return upgradeArgv(install, version).filter(
      (a) => a !== '--save-exact' && !exact.some((n) => a === `${n}@${version}`),
    )
  }
  return install.manager === 'pnpm' && install.scope === 'project' ? ['pnpm', 'install'] : undefined
}

/**
 * The version `tag` names, or the registry's latest: read for the "already
 * at" check, and by `vx init`, which always installs the latest release.
 */
export async function targetVersion(tag: string | undefined, verb = 'vx upgrade'): Promise<string> {
  const spec = versionSpec(tag)
  if (spec !== 'latest') return spec
  const v = ((await fetchManifest(PACKAGE, 'latest', verb)) as { version?: unknown } | null)
    ?.version
  if (typeof v !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(v)) {
    throw new UserError(
      `${verb}: the npm registry named no latest version of ${PACKAGE} — check the registry this machine uses, or name a version: vx upgrade v<major>.<minor>.<patch>`,
    )
  }
  return v
}

/**
 * Write `version` into the package.json files of the project a vx at `current`
 * belongs to, and nothing else: the install is the package manager's, and so is
 * a catalog. `step` names the install when two move; `latest`: `version` is the
 * registry's latest (`refuseOlderLatest`).
 */
export async function upgradeProject(
  install: ProjectInstall,
  version: string,
  current = VERSION,
  step = '',
  latest = false,
): Promise<void> {
  if (latest) refuseOlderLatest(version, current)
  const stale = await staleManifests(install.cwd, version)
  const written = stale.filter((m) => m.next !== undefined)
  if (written.length === 0 && version === current) {
    ui.print('out', ui.status('info', 'vx upgrade', `${step}already at ${current}`))
    return
  }
  // The registry has its latest; one typed may be no version there, and the install then fails.
  if (!latest && written.length > 0) await fetchManifest(PACKAGE, version)
  for (const { file, next } of written) writeFileSync(file, next!)
  const left = stale.flatMap((m) =>
    m.unversioned.map(([name, spec]) => [
      `${m.rel} lists ${name} as "${spec}": no version there to change`,
    ]),
  )
  const nothing = written.length === 0 && left.length > 0
  ui.print(
    'out',
    ui.status(
      'info',
      'vx upgrade',
      written.length > 0
        ? `${step}${version === current ? 'package.json' : current} → ${version}`
        : nothing
          ? `${step}wrote nothing for ${version}`
          : `${step}package.json is at ${version} already`,
    ),
    ui.text(
      ...(written.length === 0
        ? []
        : [[ui.dim('written to '), written.map((m) => m.rel).join(', ')]]),
      ...left,
      ...(nothing ? [] : [[ui.dim('now install, then run '), ui.cmd('vx lock')]]),
    ),
  )
}

/**
 * Run the package manager owning a global vx at `current` to bring it to
 * `version`; vx never installs one. `step` and `latest` as in `upgradeProject`.
 */
export function upgradeManaged(
  install: GlobalInstall,
  version: string,
  current = VERSION,
  step = '',
  latest = false,
): boolean {
  if (latest) refuseOlderLatest(version, current)
  if (version === current) {
    ui.print('out', ui.status('info', 'vx upgrade', `${step}already at ${current}`))
    return false
  }
  const argv = upgradeArgv(install, version)
  // PATH as it is now: `Bun.which` alone reads the one the process started with.
  const bin = Bun.which(argv[0]!, { PATH: process.env['PATH'] ?? '' })
  if (bin === null) {
    throw new UserError(
      `vx upgrade: this vx was installed by ${argv[0]}, which is not on PATH — vx does not install package managers; run it yourself: ${argv.join(' ')} (in ${install.cwd})`,
    )
  }
  ui.print(
    'out',
    ui.status('info', 'vx upgrade', `${step}${current} → ${version}`),
    ui.text([ui.cmd(argv.join(' ')), ui.dim(` in ${install.cwd}`)]),
  )
  const proc = Bun.spawnSync({
    cmd: [bin, ...argv.slice(1)],
    cwd: install.cwd,
    stdio: ['inherit', 'inherit', 'inherit'],
  })
  if (proc.exitCode !== 0) {
    throw new UserError(
      `vx upgrade: ${argv.join(' ')} failed (exit ${proc.exitCode}) — vx changed nothing itself`,
    )
  }
  return true
}

/**
 * Replace the binary at `dest` with the verified release `spec` names. `step`
 * and `latest` as in `upgradeProject`.
 */
export async function upgradeBinary(
  dest: string,
  spec: string,
  current = VERSION,
  step = '',
  key: SigningKey = NPM_SIGNING_KEY,
  latest = false,
): Promise<boolean> {
  // The version it already is needs no registry: it fetched and verified
  // the release before saying so.
  if (spec === current) {
    ui.print('out', ui.status('info', 'vx upgrade', `${step}already at ${current}`))
    return false
  }
  if (latest) refuseOlderLatest(spec, current)
  // The registry document first, read-only: a binary already at `latest`
  // in a directory this user cannot write was told to sudo, exit 1.
  const release = await signedRelease(platformPackage(), spec, key, current)
  if (release === null) {
    ui.print('out', ui.status('info', 'vx upgrade', `${step}already at ${current}`))
    return false
  }
  let installed: string | undefined
  await replaceBinary(
    dest,
    () => {
      ui.print(
        'out',
        ui.status('info', 'vx upgrade', `${step}${current} → ${release.version}`),
        ui.text(ui.dim(dest)),
      )
      return release.download()
    },
    // The replaced binary's own version: the new build speaks for itself
    // rather than this process guessing, and one that cannot is rolled back.
    (bin) => {
      installed = answeredVersion(bin)
      return installed !== undefined
    },
  )
  ui.print('out', ui.status('ok', 'vx upgrade', `${step}installed ${installed}`))
  return true
}

/** The version `bin --version` answers, without the hand-off note a handed-off run adds. */
function answeredVersion(bin: string): string | undefined {
  return startedVersion(bin)?.split(' ')[1]
}

/**
 * Bring `from`, the global vx that handed this run over (`VX_HANDED_OFF`), to
 * `version` the way it was installed. A refusal names it.
 */
export async function upgradeGlobal(
  from: string,
  version: string,
  key: SigningKey = NPM_SIGNING_KEY,
  latest = false,
): Promise<void> {
  await named(`global vx ${from}`, async () => {
    const current = answeredVersion(from)
    if (current === undefined) {
      throw new UserError(
        'vx upgrade: it did not answer `--version`, so it is left as it is; run it with --version to see why, or reinstall it',
      )
    }
    if (current === version) {
      ui.print('out', ui.status('info', 'vx upgrade', `global already at ${current}`))
      return
    }
    const install = managedInstall(from, path.dirname(from))
    if (install === null) await upgradeBinary(from, version, current, 'global ', key, latest)
    else if (install.scope === 'project')
      await upgradeProject(install, version, current, 'global ', latest)
    else upgradeManaged(install, version, current, 'global ', latest)
  })
}

/**
 * `vx upgrade -g`: this global vx alone, no project or plugin. The project's
 * own vx refuses: no global ran.
 */
export async function upgradeOnlyGlobal(
  self: string,
  version: string,
  current = VERSION,
  latest = false,
): Promise<void> {
  // Read from the binary's own directory, not cwd: a project there is not this install's.
  const install = managedInstall(self, path.dirname(self))
  // Before the version check: at the version, the project's own vx was called the global.
  if (install?.scope === 'project') {
    throw new UserError(
      `vx upgrade -g: no global vx ran — ${self} is the project's own. Install one (${upgradeArgv({ manager: globalManager(install.cwd, self), scope: 'global', cwd: '' }, 'latest').join(' ')}), or run \`vx upgrade\` to move the project's`,
    )
  }
  if (current === version) {
    ui.print('out', ui.status('info', 'vx upgrade', `global already at ${current}`))
    return
  }
  if (install === null) await upgradeBinary(self, version, current, 'global ', undefined, latest)
  else upgradeManaged(install, version, current, 'global ', latest)
}

/** `run`, its refusal naming `what` after the verb: a run that moves two installs says which failed. */
async function named<T>(what: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (err) {
    if (!(err instanceof UserError)) throw err
    throw new UserError(err.message.replace(/^vx upgrade: /, `vx upgrade: ${what}: `), err.code)
  }
}

interface UpgradeArgs {
  global: boolean
  tag?: string
  error?: string
  /** The error names an unknown flag: `--format json` reads it as JSON. */
  flag?: true
}

export function parseUpgradeArgs(argv: readonly string[]): UpgradeArgs {
  const global = argv.some((a) => a === '-g' || a === '--global')
  const args = argv.filter((a) => a !== '-g' && a !== '--global')
  const unknown = args.find((a) => a.startsWith('-'))
  if (unknown !== undefined) {
    return {
      global,
      flag: true,
      error: `unknown flag: ${unknown}${flagHint('upgrade', unknown)}${seeHelp('upgrade')}`,
    }
  }
  // One release is installed; a second tag was dropped without a word and
  // the first one went in (`vx upgrade v0.0.22 v0.0.23`).
  const [tag, extra] = args
  if (extra !== undefined) {
    return { global, error: `unexpected argument: ${extra}${seeHelp('upgrade')}` }
  }
  // `latest` is the default the help names: typed, it is that default.
  return tag === undefined || tag === 'latest' ? { global } : { global, tag }
}

export async function upgradeCmd(argv: readonly string[]): Promise<number> {
  const { global, tag, error, flag } = parseUpgradeArgs(argv)
  if (error !== undefined && flag === true) return refuse('upgrade', argv, error, 'VX_E_USAGE')
  if (error !== undefined) {
    sayNotice('error', 'vx upgrade', error)
    return 1
  }
  // A mistyped tag is the mistake to name, before any guard about this install.
  versionSpec(tag)
  const handedOffFrom = process.env['VX_HANDED_OFF'] || undefined
  if (!isCompiledBinary()) {
    // A global vx in a source checkout handed over: it is the one the user
    // ran, and the refusal alone left it unmoved with no word on how.
    const global =
      handedOffFrom === undefined
        ? ''
        : `; \`vx upgrade -g\` moves the global vx that handed over (${handedOffFrom})`
    throw new UserError(
      `vx upgrade: only the compiled binary upgrades itself; this vx runs from source — use git pull${global}`,
    )
  }
  const dest = process.execPath
  const latest = tag === undefined
  if (global) {
    // A launcher from before -g handed the call over: the global is the one that did.
    const version = await targetVersion(tag)
    if (handedOffFrom !== undefined)
      await upgradeGlobal(handedOffFrom, version, NPM_SIGNING_KEY, latest)
    else await upgradeOnlyGlobal(dest, version, VERSION, latest)
    return 0
  }
  const install = managedInstall(dest, process.cwd())
  // A global vx handed this run to the project's own: both move, to one
  // version, the project first.
  if (handedOffFrom !== undefined) {
    await upgradeBoth(handedOffFrom, dest, install, await targetVersion(tag), latest)
    return 0
  }
  if (install?.scope === 'project') {
    await upgradeProject(install, await targetVersion(tag), VERSION, '', latest)
    return 0
  }
  // A fresh clone has no vx of its own to hand over to yet.
  const project = await projectListing(process.cwd())
  if (project !== undefined) {
    await upgradeBoth(dest, dest, project, await targetVersion(tag), latest)
    return 0
  }
  const moved =
    install !== null
      ? upgradeManaged(install, await targetVersion(tag), VERSION, '', latest)
      : await upgradeBinary(dest, versionSpec(tag))
  if (moved) await relock(newVx(install, dest))
  return 0
}

/**
 * Move the project's vx (`install`, null for a binary), then the handing-off
 * global, to `version`. The project's move is locked even if the global's
 * fails.
 */
export async function upgradeBoth(
  from: string,
  dest: string,
  install: GlobalInstall | ProjectInstall | null,
  version: string,
  latest: boolean,
  key: SigningKey = NPM_SIGNING_KEY,
  current = VERSION,
): Promise<void> {
  const moved = await named('project vx', async () => {
    if (install === null)
      return await upgradeBinary(dest, version, current, 'project ', key, latest)
    if (install.scope === 'global')
      return upgradeManaged(install, version, current, 'project ', latest)
    // Not installed yet, so there is no new vx to lock with.
    await upgradeProject(install, version, current, 'project ', latest)
    return false
  })
  try {
    await upgradeGlobal(from, version, key, latest)
  } finally {
    if (moved) await relock(newVx(install, dest))
  }
}

/**
 * The vx an upgrade just installed: the replaced binary, or the tree's
 * `node_modules/.bin/vx` (a store path names the old version). npm's global
 * tree has no `.bin`; its binary keeps its path.
 */
function newVx(install: GlobalInstall | ProjectInstall | null, dest: string): string {
  if (install === null) return dest
  const bin = path.join(install.cwd, 'node_modules', '.bin', 'vx')
  return existsSync(bin) ? bin : dest
}

/**
 * Lock the workspace with the new vx: a release may record the lock
 * differently. `-g` never re-locks. A failed lock leaves the upgrade done and
 * says what to run.
 */
export async function relock(bin: string, cwd = process.cwd()): Promise<void> {
  const root = await findWorkspaceRoot(cwd).catch(() => null)
  if (root === null) return
  let code: number | null
  try {
    code = Bun.spawnSync({
      cmd: [bin, 'lock'],
      cwd: root,
      stdio: ['inherit', 'inherit', 'inherit'],
    }).exitCode
  } catch {
    code = null
  }
  if (code !== 0) sayNotice('warn', 'vx upgrade', 'vx lock failed: run vx lock')
}

/**
 * `bin --version` when it answers as vx within `timeoutMs`, else null. Bounded,
 * since it decides the rollback: a binary hanging on start held `vx upgrade`
 * forever.
 */
export function startedVersion(bin: string, timeoutMs = 10_000): string | null {
  let proc: ReturnType<typeof Bun.spawnSync>
  try {
    proc = Bun.spawnSync({
      cmd: [bin, '--version'],
      // Not in a workspace: there a global vx hands `--version` to the
      // project's and answers its version, not its own.
      cwd: '/',
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: timeoutMs,
    })
  } catch {
    // The OS refused the spawn (EACCES on a noexec mount, ENOENT): it did not start.
    return null
  }
  const out = new TextDecoder().decode(proc.stdout).trim()
  return proc.exitCode === 0 && out.startsWith('vx ') ? out : null
}
