// The npm registry a package's releases are read from, as the user
// configured it for their package manager: many companies block
// registry.npmjs.org and serve a mirror. npm's order first: a scoped
// `@scope:registry` from any `.npmrc`, then `registry` from the
// environment, the `.npmrc` files from the cwd up, and the user's. Then
// pnpm-workspace.yaml, `.yarnrc.yml` and `.yarnrc` from the cwd up, then
// bunfig's `install.scopes` / `install.registry`. npmjs.org only when
// nothing names one. The credential that manager would send to that host
// goes with each request under it, never to another host, and `.npmrc`'s
// proxy and certificates are the ones every request uses.

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { homeDir, ownEnv, UserError } from '../util/index.js'

const NPMJS = 'https://registry.npmjs.org/'

export interface Registry {
  /** Base URL, ending in `/`. */
  url: string
  /** The `Authorization` value for a URL under the registry, if one is configured. */
  auth(url: string): string | undefined
  /** `.npmrc`'s proxy and certificates for a URL, as `fetch` takes them. */
  net?(url: string): { proxy?: string; tls?: { ca: string } }
}

type Env = Record<string, string | undefined>

/** `npm_config_<key>`, either case, as npm reads it. */
function npmEnv(env: Env, key: string): string | undefined {
  return env[`npm_config_${key}`] ?? env[`NPM_CONFIG_${key.toUpperCase()}`]
}

/** `${VAR}` from `env`, as npm expands it; an unset one is empty. */
const expandNpm = (value: string, env: Env): string =>
  value.replace(/\$\{([^}?]+)\??\}/g, (_, name: string) => ownEnv(env, name) ?? '')

/** `$VAR` and `${VAR}` from `env`, as Bun expands bunfig. */
const expandBun = (value: string, env: Env): string =>
  expandNpm(value, env).replace(
    /\$([A-Za-z_][A-Za-z0-9_]*)/g,
    (_, name: string) => ownEnv(env, name) ?? '',
  )

function readText(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return undefined
  }
}

/** An `.npmrc`'s `key=value` lines. */
function parseNpmrc(text: string, env: Env): Map<string, string> {
  const out = new Map<string, string>()
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '' || line.startsWith('#') || line.startsWith(';')) continue
    const eq = line.indexOf('=')
    if (eq < 0) continue
    let value = line.slice(eq + 1).trim()
    // Quoted, `\n` is a newline: a certificate is pasted on one line.
    if (/^(["']).*\1$/.test(value)) value = value.slice(1, -1).replaceAll('\\n', '\n')
    const key = expandNpm(line.slice(0, eq).trim(), env)
    value = expandNpm(value, env)
    // `ca[]=` twice is a list.
    const list = key.endsWith('[]') ? out.get(key.slice(0, -2)) : undefined
    out.set(key.replace(/\[\]$/, ''), list === undefined ? value : `${list}\n${value}`)
  }
  return out
}

const withSlash = (url: string): string => (url.endsWith('/') ? url : `${url}/`)

/**
 * `value` when it is an http(s) URL. A hand-written one is a boundary: a
 * scheme left out (`registry=npm.corp.example`) crashed the request with
 * a TypeError stack.
 */
function httpUrl(value: string, where: string): string {
  let u: URL | undefined
  try {
    u = new URL(value)
  } catch {}
  if (u?.protocol !== 'https:' && u?.protocol !== 'http:') {
    throw new UserError(
      `registry "${value}" in ${where} is not an http(s) URL — set it to one, as in https://registry.npmjs.org/`,
    )
  }
  return value
}

/** npm's "nerf dart": `//host[:port]/path/`, the key its credentials sit under. */
const nerfDart = (url: string): string => {
  const u = new URL(url)
  return `//${u.host}${withSlash(u.pathname)}`
}

interface Bunfig {
  registry?: unknown
  scopes?: Record<string, unknown>
}

/** A bunfig registry: a URL (credentials allowed in it), or `{ url, token }` / `{ url, username, password }`. */
function bunRegistry(
  value: unknown,
  env: Env,
  file: string,
): { url: string; auth?: string } | undefined {
  const entry =
    typeof value === 'string'
      ? { url: value }
      : typeof value === 'object' && value !== null
        ? (value as { url?: unknown; token?: unknown; username?: unknown; password?: unknown })
        : undefined
  if (entry === undefined || typeof entry.url !== 'string') return undefined
  const u = new URL(httpUrl(expandBun(entry.url, env), file))
  let user = decodeURIComponent(u.username)
  let pass = decodeURIComponent(u.password)
  u.username = ''
  u.password = ''
  if (typeof entry.username === 'string') user = expandBun(entry.username, env)
  if (typeof entry.password === 'string') pass = expandBun(entry.password, env)
  const auth =
    typeof entry.token === 'string'
      ? `Bearer ${expandBun(entry.token, env)}`
      : user !== ''
        ? `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`
        : undefined
  return { url: withSlash(u.href), ...(auth === undefined ? {} : { auth }) }
}

/**
 * The registry `scope` (`@vzn`) resolves to from `cwd`, `env` and `home`,
 * with the credentials configured for it.
 */
export function resolveRegistry(
  scope: string,
  cwd: string = process.cwd(),
  env: Env = process.env,
  home: string | undefined = homeDir(),
): Registry {
  // No home: no user file but the one npm_config_userconfig names.
  const userrc =
    npmEnv(env, 'userconfig') ?? (home === undefined ? undefined : path.join(home, '.npmrc'))
  const rcs: { file: string; keys: Map<string, string> }[] = []
  // A cwd under home reaches the user's file as an ancestor; it is read once, last.
  const files = ancestors(cwd)
    .map((d) => path.join(d, '.npmrc'))
    .filter((f) => f !== userrc)
  for (const file of userrc === undefined ? files : [...files, userrc]) {
    const text = readText(file)
    if (text !== undefined) rcs.push({ file, keys: parseNpmrc(text, env) })
  }
  const rcOf = (key: string) => rcs.find((rc) => rc.keys.has(key))
  const fromRc = (key: string): string | undefined => rcOf(key)?.keys.get(key)

  const auth = npmAuth(fromRc)
  const net = npmNet((key) => npmEnv(env, key.replaceAll('-', '_')) ?? fromRc(key), env, home)

  const scoped = rcOf(`${scope}:registry`)
  const envUrl = npmEnv(env, 'registry')
  const npmUrl = scoped?.keys.get(`${scope}:registry`) ?? envUrl ?? fromRc('registry')
  if (npmUrl !== undefined) {
    const where =
      scoped !== undefined
        ? scoped.file
        : envUrl !== undefined
          ? env['npm_config_registry'] !== undefined
            ? 'npm_config_registry'
            : 'NPM_CONFIG_REGISTRY'
          : rcOf('registry')!.file
    return { url: withSlash(httpUrl(npmUrl, where)), auth, net }
  }

  // The nearest folder's file wins, whichever manager wrote it; the user's come last.
  const dirs = home === undefined ? ancestors(cwd) : [...ancestors(cwd), home]
  const userBunfig = env['XDG_CONFIG_HOME'] ?? home
  for (const [i, dir] of dirs.entries()) {
    const found = pnpmRegistry(scope, dir, env) ?? yarnRegistry(scope, dir, dirs.slice(i), env)
    // pnpm and Yarn 1 keep their logins in `.npmrc`; Yarn 2+ in its own files.
    if (found !== undefined) return { auth, ...found, net }
    const bun = bunfigRegistry(scope, path.join(dir, 'bunfig.toml'), env)
    if (bun !== undefined) return { ...bun, net }
  }
  const bun =
    userBunfig === undefined
      ? undefined
      : bunfigRegistry(scope, path.join(userBunfig, '.bunfig.toml'), env)
  if (bun !== undefined) return { ...bun, net }
  return { url: NPMJS, auth: () => undefined, net }
}

/** What `file` (a bunfig.toml) names for `scope`, with its login. */
function bunfigRegistry(
  scope: string,
  file: string,
  env: Env,
): { url: string; auth: Registry['auth'] } | undefined {
  const text = readText(file)
  if (text === undefined) return undefined
  let install: Bunfig | undefined
  try {
    install = (Bun.TOML.parse(text) as { install?: Bunfig }).install
  } catch (err) {
    throw new UserError(
      `${file}: not valid TOML (${err instanceof Error ? err.message : String(err)})`,
    )
  }
  const found =
    bunRegistry(install?.scopes?.[scope] ?? install?.scopes?.[scope.slice(1)], env, file) ??
    bunRegistry(install?.registry, env, file)
  if (found === undefined) return undefined
  return {
    url: found.url,
    auth: (target) => (withSlash(target).startsWith(found.url) ? found.auth : undefined),
  }
}

/** npm's credential lookup: the target's own path, then each parent, under its host. */
function npmAuth(fromRc: (key: string) => string | undefined): Registry['auth'] {
  return (target) => {
    const dart = nerfDart(target)
    for (let at = dart; at.length > 2; at = at.slice(0, at.lastIndexOf('/', at.length - 2) + 1)) {
      const token = fromRc(`${at}:_authToken`)
      if (token !== undefined) return `Bearer ${token}`
      const basic = fromRc(`${at}:_auth`)
      if (basic !== undefined) return `Basic ${basic}`
      // The pair Azure Artifacts hands out: the password alone is base64.
      const user = fromRc(`${at}:username`)
      const pass = fromRc(`${at}:_password`)
      if (user !== undefined && pass !== undefined)
        return `Basic ${Buffer.from(`${user}:${Buffer.from(pass, 'base64').toString()}`).toString('base64')}`
    }
    return undefined
  }
}

/**
 * npm's network settings: `https-proxy`, else `proxy`, for a host `noproxy`
 * does not name, and `ca` or `cafile`. What the environment sets
 * (`HTTPS_PROXY`, `NODE_EXTRA_CA_CERTS`) `fetch` reads itself.
 */
function npmNet(
  setting: (key: string) => string | undefined,
  env: Env,
  home: string | undefined,
): NonNullable<Registry['net']> {
  const set = (key: string): string | undefined => {
    const v = setting(key)
    return v === '' || v === 'null' || v === 'false' ? undefined : v
  }
  return (url) => {
    const { hostname } = new URL(url)
    const direct = (set('noproxy') ?? env['NO_PROXY'] ?? env['no_proxy'] ?? '')
      .split(/[\s,]+/)
      .map((h) => h.replace(/^\*?\./, ''))
      .some((h) => h !== '' && (h === '*' || hostname === h || hostname.endsWith(`.${h}`)))
    const proxy = direct ? undefined : (set('https-proxy') ?? set('proxy'))
    const file = set('cafile')
    const ca =
      set('ca') ??
      (file === undefined
        ? undefined
        : readText(home === undefined ? file : file.replace(/^~(?=\/)/, home)))
    return {
      ...(proxy === undefined ? {} : { proxy }),
      ...(ca === undefined ? {} : { tls: { ca } }),
    }
  }
}

type Table = Record<string, unknown>
const table = (v: unknown): Table =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Table) : {}

/** A YAML settings file's keys; one that does not parse is its manager's to refuse. */
function readYaml(file: string): Table {
  const text = readText(file)
  if (text === undefined) return {}
  try {
    return table(Bun.YAML.parse(text))
  } catch {
    return {}
  }
}

/** pnpm's `registries: { default, '@scope' }`, or `registry`, in pnpm-workspace.yaml. */
function pnpmRegistry(scope: string, dir: string, env: Env): { url: string } | undefined {
  const file = path.join(dir, 'pnpm-workspace.yaml')
  const ws = readYaml(file)
  const named = table(ws['registries'])
  const url = named[scope] ?? named['default'] ?? ws['registry']
  if (typeof url !== 'string') return undefined
  return { url: withSlash(httpUrl(expandNpm(url, env), file)) }
}

/**
 * Yarn 2+'s `.yarnrc.yml`, a scope's own server first; Yarn 1's `.yarnrc`. The
 * login is looked for from there up to the user's own file (`logins`), where
 * `yarn npm login` writes it.
 */
function yarnRegistry(
  scope: string,
  dir: string,
  logins: readonly string[],
  env: Env,
): { url: string; auth?: Registry['auth'] } | undefined {
  const file = path.join(dir, '.yarnrc.yml')
  const rc = readYaml(file)
  const own = table(table(rc['npmScopes'])[scope.slice(1)])
  const from = [own, rc].find((t) => typeof t['npmRegistryServer'] === 'string')
  if (from !== undefined) {
    const url = withSlash(httpUrl(expandYarn(from['npmRegistryServer'] as string, env), file))
    // A login sits beside the server, or under the server's own entry, with
    // or without its scheme.
    const tables = logins.flatMap((d) => {
      const file = d === dir ? rc : readYaml(path.join(d, '.yarnrc.yml'))
      const servers = Object.entries(table(file['npmRegistries']))
      const entry = servers.find(([k]) => withSlash(k.replace(/^https?:/, '')) === nerfDart(url))
      // A bare login in another file is for the server that file names.
      const beside = [table(table(file['npmScopes'])[scope.slice(1)]), file].filter(
        (t) =>
          d === dir ||
          (typeof t['npmRegistryServer'] === 'string' &&
            withSlash(expandYarn(t['npmRegistryServer'], env)) === url),
      )
      return [...beside.slice(0, -1), table(entry?.[1]), ...beside.slice(-1)]
    })
    const text = (key: string): string | undefined => {
      const v = tables.map((t) => t[key]).find((x) => typeof x === 'string')
      return v === undefined ? undefined : expandYarn(v as string, env)
    }
    const token = text('npmAuthToken')
    const ident = text('npmAuthIdent')
    const auth = token
      ? `Bearer ${token}`
      : ident
        ? `Basic ${ident.includes(':') ? Buffer.from(ident).toString('base64') : ident}`
        : undefined
    return { url, auth: (target) => (withSlash(target).startsWith(url) ? auth : undefined) }
  }
  const old = path.join(dir, '.yarnrc')
  const line = /^\s*registry\s+"?([^"\s]+)"?\s*$/m.exec(readText(old) ?? '')?.[1]
  return line === undefined ? undefined : { url: withSlash(httpUrl(expandNpm(line, env), old)) }
}

/** `${VAR}`, `${VAR-default}` and `${VAR:-default}` from `env`, as Yarn 2+ expands them. */
const expandYarn = (value: string, env: Env): string =>
  value.replace(/\$\{([\w]+)(?:(:?)-([^}]*))?\}/g, (_, name: string, colon, fallback) => {
    const v = ownEnv(env, name)
    return (colon === ':' ? v || undefined : v) ?? fallback ?? ''
  })

function ancestors(cwd: string): string[] {
  const out: string[] = []
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    out.push(dir)
    if (path.dirname(dir) === dir) return out
  }
}
