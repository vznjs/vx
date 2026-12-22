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
    .map((line) => line.trim())
    .join('\n')
}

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
    const scopes = record(install['scopes'])
    const kept: Json = { ...install }
    if (install['registry'] !== undefined) kept['registry'] = without(install['registry'], BUN)
    if (scopes !== undefined) kept['scopes'] = withoutEach(scopes, BUN)
    doc = { ...doc, install: kept }
  }
  return Object.keys(doc).length === 0 ? '' : `bunfig\0${stable(doc)}`
}
const BUN = ['token', 'username', 'password']

/** `.yarnrc.yml`'s mapping without `npmAuthToken` and `npmAuthIdent`, a registry's and a scope's too. */
export function yarnrcSignedOut(map: Json): Json {
  const out: Json = {}
  for (const [k, v] of Object.entries(without(map, YARN) as Json)) {
    const nested = k === 'npmRegistries' || k === 'npmScopes' ? record(v) : undefined
    if (nested === undefined) out[k] = v
    else out[k] = withoutEach(nested, YARN)
  }
  return out
}
const YARN = ['npmAuthToken', 'npmAuthIdent']

function without(value: unknown, keys: readonly string[]): unknown {
  const map = record(value)
  if (map === undefined) return value
  return Object.fromEntries(Object.entries(map).filter(([k]) => !keys.includes(k)))
}

const withoutEach = (map: Json, keys: readonly string[]): Json =>
  Object.fromEntries(Object.entries(map).map(([k, v]) => [k, without(v, keys)]))
