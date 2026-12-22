// What yarn() takes from the root package.json and `.yarnrc.yml`, apart
// from the lockfile parser, which a warm run need not load for it.
import { record, stable, type Json } from './json.js'

/**
 * The root package.json as every task folds it: its `resolutions`, which
 * yarn.lock does not record. One scoped to a parent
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
export function rootManifest(text: string, berry = false): string | undefined {
  let doc: unknown
  try {
    doc = JSON.parse(text)
  } catch {
    return undefined
  }
  const map = record(doc)
  if (map === undefined) return undefined
  const kept: Json = {}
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
 * The dependencies `.yarnrc.yml` (`text`) declares: the catalogs a
 * workspace's `catalog:` range names and `packageExtensions`, which
 * yarn.lock records on no entry. '' where it declares none.
 */
export function dependencyRules(text: string): string {
  // Most files declare none: no parse on every run.
  if (!/catalog|packageExtensions/.test(text)) return ''
  let map: Json | undefined
  try {
    map = record(Bun.YAML.parse(text))
  } catch {}
  const rules: Json = {}
  for (const k of ['catalog', 'catalogs', 'packageExtensions'])
    if (map?.[k] !== undefined) rules[k] = map[k]
  return Object.keys(rules).length === 0 ? '' : stable(rules)
}
