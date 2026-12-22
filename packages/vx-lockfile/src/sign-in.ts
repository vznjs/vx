// Install settings without what only signs in: a token decides who may
// download, not what is installed. A CI job that writes its own token into
// `.npmrc` missed on every task. Text left empty is a file that says
// nothing of the install, keyed as none.
import { record, stable, type Json } from './json.js'

const NPMRC =
  /^\s*(?:$|[#;]|["']?(?:[^=]*:)?(?:_authToken|_auth|_password|username|email|tokenHelper|certfile|keyfile|always-auth)["']?\s*(?:=|$))/

/** `.npmrc` without its sign-in lines, comments and blank lines. */
export function npmrcSettings(text: string): string {
  return text
    .split(/\r?\n/)
    .filter((line) => !NPMRC.test(line))
    .map((line) => signedOut(line.trim()))
    .join('\n')
}

/** Without the user and password an address carries (`https://user:token@host/`). */
const signedOut = (text: string): string => text.replace(/:\/\/[^/@\s"']*@/g, '://')

/**
 * `bunfig.toml` without the `token`, `username` and `password` of a
 * registry. Undefined for a file that does not parse, folded whole.
 */
export function bunfigSettings(text: string): string | undefined {
  let doc: Json | undefined
  try {
    doc = record(Bun.TOML.parse(text))
  } catch {
    return undefined
  }
  if (doc === undefined) return undefined
  const install = record(doc['install'])
  if (install !== undefined) {
    const { registry, scopes, ...rest } = install
    const { install: _, ...others } = doc
    const kept = filled({
      ...rest,
      registry: without(registry, BUN),
      scopes: withoutEach(scopes, BUN),
    })
    doc = filled({ ...others, install: kept })
  }
  return Object.keys(doc).length === 0 ? '' : `bunfig\0${signedOut(stable(doc))}`
}
const BUN = ['token', 'username', 'password']

/** `.yarnrc.yml`'s mapping without `npmAuthToken` and `npmAuthIdent`, a registry's and a scope's too. */
export function yarnrcSignedOut(map: Json): Json {
  const out = without(map, YARN) as Json
  for (const k of ['npmRegistries', 'npmScopes'])
    if (out[k] !== undefined) out[k] = withoutEach(out[k], YARN)
  return filled(out)
}
const YARN = ['npmAuthToken', 'npmAuthIdent']

/** `map` without the entries that only signed in: absent, or emptied. */
const filled = (map: Json): Json =>
  Object.fromEntries(
    Object.entries(map).filter(
      ([, v]) => v !== undefined && !(record(v) && Object.keys(record(v)!).length === 0),
    ),
  )

function without(value: unknown, keys: readonly string[]): unknown {
  const map = record(value)
  if (map === undefined) return value
  return Object.fromEntries(Object.entries(map).filter(([k]) => !keys.includes(k)))
}

function withoutEach(value: unknown, keys: readonly string[]): unknown {
  const map = record(value)
  if (map === undefined) return value
  return filled(Object.fromEntries(Object.entries(map).map(([k, v]) => [k, without(v, keys)])))
}
