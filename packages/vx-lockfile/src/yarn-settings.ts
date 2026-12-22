// What every task folds from the root package.json under yarn(), apart
// from the lockfile parser, which a warm run need not load for it.
import { record, stable, type Json } from './json.js'
import { yarnrcSignedOut } from './sign-in.js'

/**
 * The root package.json as every task folds it: `workspaces.nohoist`
 * (Yarn 1 lays node_modules out by it), `installConfig` and
 * `resolutions`. yarn.lock records none of them: one scoped to a parent
 * (`"is-odd/is-number"`) leaves the parent's entry on the range it
 * declares, so adding one whose range another package already keys
 * changes the install with yarn.lock byte for byte (turborepo#14499).
 * Its `dependencies`, `devDependencies` and `optionalDependencies` too:
 * Yarn 1 records no importer, only the ranges asked, so moving a range
 * between the root and a workspace (root is-number ^6 → ^7, a's ^7 → ^6)
 * leaves yarn.lock byte for byte and moves the root node_modules copy
 * every project without its own resolves (probed, yarn 1.22). Berry
 * (`berry`) records them on the root workspace's entry, ranges and what
 * they resolve to, but merges the fields there: only which field holds
 * each name is folded. Its ranges whole re-keyed every task, an
 * `inputs.external` that names none of them too, on a root bump. Undefined
 * for a file that does not parse to a mapping, folded whole.
 */
export function packageSettings(text: string, berry = false): string | undefined {
  let doc: unknown
  try {
    doc = JSON.parse(text)
  } catch {
    return undefined
  }
  const map = record(doc)
  if (map === undefined) return undefined
  const kept: Json = {}
  const nohoist = record(map['workspaces'])?.['nohoist']
  if (nohoist !== undefined) kept['nohoist'] = nohoist
  if (map['installConfig'] !== undefined) kept['installConfig'] = map['installConfig']
  if (map['resolutions'] !== undefined) kept['resolutions'] = map['resolutions']
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
    const deps = map[field]
    if (deps === undefined) continue
    const names = record(deps)
    kept[field] = berry && names !== undefined ? Object.keys(names).sort() : deps
  }
  return `yarn-package\0${stable(kept)}`
}

/**
 * `.yarnrc.yml` as every task folds it: without `catalog` and `catalogs`,
 * which the digest reads to resolve each workspace's `catalog:` range to
 * the yarn.lock entry it names, so a catalog bump re-keys only the
 * projects reaching that package, and without its sign-in. Undefined for
 * a file that does not parse to a mapping, folded whole; '' for one that
 * says nothing else.
 */
export function yarnrcSettings(text: string, catalogs = false): string | undefined {
  let doc: unknown
  try {
    doc = Bun.YAML.parse(text)
  } catch {
    return undefined
  }
  const map = record(doc)
  if (map === undefined) return undefined
  const rest: Json = {}
  for (const [k, v] of Object.entries(yarnrcSignedOut(map))) {
    if (catalogs || (k !== 'catalog' && k !== 'catalogs')) rest[k] = v
  }
  return Object.keys(rest).length === 0 ? '' : `yarnrc\0${stable(rest)}`
}
