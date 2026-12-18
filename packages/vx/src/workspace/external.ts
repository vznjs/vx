// `inputs.external`: which of a project's own external dependencies a
// task's key folds, by name; the root's are keyed whatever it lists. Core knows only names: what a name is (an npm
// package, a crate) and what it reaches is the lockfile claimant's
// (`FingerprintClaim.external`). Read as `inputs.tasks` is: in order, last
// match wins, `!` excludes, `*` the only wildcard and it matches any
// characters (a scope's `/` too: `@types/*`).

import { UserError } from '../util/index.js'

/** Whether `name` is in the selection `patterns` make; omitted patterns select every name. */
export function externalSelects(patterns: readonly string[] | undefined, name: string): boolean {
  if (patterns === undefined) return true
  let hit = false
  for (const p of patterns) {
    const negated = p.startsWith('!')
    if (matcherOf(negated ? p.slice(1) : p)(name)) hit = !negated
  }
  return hit
}

const matchers = new Map<string, (name: string) => boolean>()

function matcherOf(pattern: string): (name: string) => boolean {
  let m = matchers.get(pattern)
  if (m === undefined) {
    if (!pattern.includes('*')) m = (name) => name === pattern
    else {
      const re = new RegExp(
        `^${pattern
          .split('*')
          .map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
          .join('.*')}$`,
        's',
      )
      m = (name) => re.test(name)
    }
    matchers.set(pattern, m)
  }
  return m
}

/** Refuses a malformed `inputs.external` at load, naming the task. */
export function validateExternal(list: unknown, where: string): void {
  const field = `${where}.inputs.external`
  if (!Array.isArray(list) || list.some((s) => typeof s !== 'string')) {
    throw new UserError(
      `${field} must be an array of dependency names — \`external: ['react', '@types/*', '!@types/node']\``,
    )
  }
  const seen = new Set<string>()
  for (const raw of list as string[]) {
    const name = raw.startsWith('!') ? raw.slice(1) : raw
    // No dependency name starts at a path or is one: `./x` and `/x` read as
    // files, which `inputs.files` names.
    if (name === '' || /[\s\0=]/.test(name) || /^[!./]/.test(name) || name.includes('..')) {
      throw new UserError(`${field}: ${JSON.stringify(raw)} is no dependency name`)
    }
    if (/[?[\]{}]/.test(name)) {
      throw new UserError(`${field}: ${JSON.stringify(raw)} — \`*\` is the only wildcard`)
    }
    if (seen.has(raw)) throw new UserError(`${field}: ${JSON.stringify(raw)} is listed twice`)
    seen.add(raw)
  }
  // Applied in order from an empty selection: a leading `!` takes back
  // nothing, so it is a dead entry, and a list of only negations selects
  // no dependency while it reads as "all but".
  const first = (list as string[])[0]
  if (first !== undefined && first.startsWith('!')) {
    throw new UserError(
      `${field}: ${JSON.stringify(first)} comes first, so it takes back nothing — entries apply in order; ` +
        `put what it excludes from first, e.g. ['*', ${JSON.stringify(first)}]`,
    )
  }
}

/**
 * The entries of `patterns` that do nothing over `names` (the project's
 * and the root's declared dependencies): a literal naming no dependency
 * (a typo, a transitive package, which is never declared) and a `!` entry
 * that takes back nothing selected before it. A `*` pattern may match
 * none: `@types/*` in a project with no types is no mistake.
 */
export function deadExternal(patterns: readonly string[], names: readonly string[]): string[] {
  const dead: string[] = []
  for (let i = 0; i < patterns.length; i++) {
    const p = patterns[i]!
    const negated = p.startsWith('!')
    const pattern = negated ? p.slice(1) : p
    if (pattern.includes('*')) continue
    const matched = names.filter(matcherOf(pattern))
    if (matched.length === 0) {
      dead.push(p)
      continue
    }
    if (negated && !matched.some((n) => externalSelects(patterns.slice(0, i), n))) dead.push(p)
  }
  return dead
}
