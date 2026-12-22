/**
 * Levenshtein distance, capped: anything at or past `cap` edits reads as
 * `cap` (3 by default: past two edits a hint would guess rather than
 * help). A caller that allows three edits needs a cap of four — under a
 * cap of 3, a candidate nine edits away read as 3 and was offered.
 */
export function editDistance(a: string, b: string, cap = 3): number {
  if (Math.abs(a.length - b.length) >= cap) return cap
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const cur = [i]
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(
        prev[j]! + 1,
        cur[j - 1]! + 1,
        prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1),
      )
    }
    prev = cur
  }
  return Math.min(prev[b.length]!, cap)
}

/**
 * The ONE near-miss rule every "did you mean" hint applies: the closest
 * candidate within two edits of `name` (where either is of four letters or
 * fewer, one or a swap of two), or undefined — an exact match is
 * not a hint, and anything further would guess rather than help. Task
 * names, `pkg#task` halves, project names, flags and verbs all go through
 * here so a typo is hinted the same way wherever it is typed.
 */
export function nearest(
  name: string,
  candidates: Iterable<string>,
  maxEdits = 2,
): string | undefined {
  // Two edits rewrite half of a word of four letters or fewer (`--poll`
  // read as `--all`, `vx test` as `last`), whichever side is the short one
  // (`vx prune` as `run`), unless they swap two letters or `name` ends with
  // all of it (`./lib`, `lib`).
  const short = (w: string): boolean => maxEdits === 2 && w.replace(/^-+/, '').length <= 4
  // The same word in another case is the nearest whatever its length:
  // `--ALL` is three edits from `--all`, `BUILD` five from `build`.
  const lower = name.toLowerCase()
  const list = [...candidates]
  for (const c of list) if (c !== name && c.toLowerCase() === lower) return c
  let best: string | undefined
  let bestD = maxEdits + 1
  for (const c of list) {
    // Capped one past the budget, so "past it" never reads as within it:
    // `--continue-on-error` was nine edits from `--concurrency`, capped to
    // the three `vx run`'s same-prefix hint allows, and offered.
    const d = editDistance(name, c, maxEdits + 1)
    // Edits that rewrite the whole of both leave nothing in common:
    // `--filter=x9` offered the root, `//`.
    if (d >= Math.max(name.length, c.length)) continue
    if ((short(name) || (short(c) && !name.endsWith(c))) && d === 2 && !sameLetters(name, c))
      continue
    if (d < bestD) {
      bestD = d
      best = c
    }
  }
  return best === name ? undefined : best
}

function sameLetters(a: string, b: string): boolean {
  return a.length === b.length && a.split('').sort().join('') === b.split('').sort().join('')
}

/**
 * Up to `limit` candidates worth offering for `name`: the nearest by edit
 * distance first, then any that contain it (or that it contains), case-
 * insensitively — the inspection verbs (`why`, `prune`) list a few rather
 * than pick one, since a partial name is as common a query there as a
 * typo. Never includes `name` itself.
 */
export function nearMatches(name: string, candidates: Iterable<string>, limit = 3): string[] {
  const all = [...new Set(candidates)].filter((c) => c !== name)
  const q = name.toLowerCase()
  const byDistance = all
    .map((c) => [c, editDistance(name, c)] as const)
    // As in `nearest`: edits that rewrite the whole of both leave nothing in
    // common (`vx why //` offered every task named `a`).
    .filter(([c, d]) => d < 3 && d < Math.max(name.length, c.length))
    .sort((a, b) => a[1] - b[1])
    .map(([c]) => c)
  const out = [...byDistance]
  for (const c of all) {
    if (out.length >= limit) break
    if (out.includes(c)) continue
    const n = c.toLowerCase()
    if (n.includes(q) || wordIn(q, n)) out.push(c)
  }
  return out.slice(0, limit)
}

/**
 * `name` stands in `query` as a whole word (`build` in `build-and-test`):
 * a bare substring offered `ui` for `guide` and `a` for anything.
 */
function wordIn(query: string, name: string): boolean {
  for (let i = query.indexOf(name); i !== -1; i = query.indexOf(name, i + 1)) {
    const end = i + name.length
    if (
      (i === 0 || !/[a-z0-9]/.test(query[i - 1]!)) &&
      (end === query.length || !/[a-z0-9]/.test(query[end]!))
    )
      return true
  }
  return false
}

/**
 * The names to offer when no one name is near: sorted, the first `limit`, then
 * a count. A typo past two edits named nothing to pick from.
 */
export function listed(names: Iterable<string>, limit = 8): string {
  const all = [...new Set(names)].sort()
  const more = all.length - limit
  return all.slice(0, limit).join(', ') + (more > 0 ? `, and ${more} more` : '')
}
