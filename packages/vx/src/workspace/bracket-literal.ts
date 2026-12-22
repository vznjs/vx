import { existsSync } from 'node:fs'
import path from 'node:path'
import { jsString, UserError } from '../util/index.js'
import type { ProjectEntry } from './workspace.js'

/**
 * Whether a segment holds an unescaped `[`…`]` class, and no other wildcard
 * (`*`, `?`, `{`), which a literal reading cannot settle.
 */
function hasClass(segment: string): boolean {
  let found = false
  for (let i = 0; i < segment.length; i++) {
    const c = segment[i]!
    if (c === '\\') i++
    else if (c === '*' || c === '?' || c === '{') return false
    else if (c === '[') {
      let end = i + 2
      while (end < segment.length && segment[end] !== ']') end += segment[end] === '\\' ? 2 : 1
      if (end >= segment.length) return false
      found = true
      i = end
    }
  }
  return found
}

const unescape = (s: string): string => s.replace(/\\(.)/g, '$1')
const literalSegment = (s: string): boolean => !/(?<!\\)[*?{[]/.test(s)

/**
 * The glob with its first class segment escaped, when that segment taken
 * literally names a path under `base`; else null. Only a literal prefix is
 * followed: `**\/[id]` would need a walk, and this runs at `vx lock`.
 */
function literalBracketFix(glob: string, base: string): string | null {
  const neg = glob.startsWith('!') ? '!' : ''
  const segments = glob.slice(neg.length).split('/')
  const prefix: string[] = []
  for (const [i, s] of segments.entries()) {
    if (literalSegment(s)) {
      prefix.push(unescape(s))
      continue
    }
    if (!hasClass(s)) return null
    if (!existsSync(path.join(base, ...prefix, unescape(s)))) return null
    // Built from the name: `[[...slug]]` has more brackets than its class.
    const fixed = unescape(s).replace(/[[\]*?{}\\]/g, '\\$&')
    return neg + [...segments.slice(0, i), fixed, ...segments.slice(i + 1)].join('/')
  }
  return null
}

/**
 * A bare `app/[id]/**` is the class matching `app/i` and `app/d`, never the
 * route directory `app/[id]` (schema.md). Beside another glob it matched
 * nothing with no warning, so an edit under the route replayed a stale hit
 * (vercel/turborepo#14850 reads an existing bracketed path literally). vx
 * keeps one reading and refuses the glob when that path exists. Checked by
 * `vx lock` only: a run trusts the lock.
 */
export function checkBracketLiterals(root: string, projects: Iterable<ProjectEntry>): void {
  for (const p of projects) {
    for (const [task, t] of Object.entries(p.config.tasks ?? {})) {
      const lists: [string, readonly string[] | undefined, string][] = [
        ['inputs.files', t.inputs?.files, p.dir],
        ['inputs.workspaceFiles', t.inputs?.workspaceFiles, root],
        ['outputs.files', t.outputs?.files, p.dir],
        ['outputs.workspaceFiles', t.outputs?.workspaceFiles, root],
      ]
      for (const [field, globs, base] of lists) {
        for (const glob of globs ?? []) {
          if (!glob.includes('[')) continue
          const fixed = literalBracketFix(glob, base)
          if (fixed === null) continue
          throw new UserError(
            `${p.name}#${task} ${field}: "${glob}" reads its brackets as a character class, ` +
              `so it never matches the path of that name, which exists: write ${jsString(fixed)}`,
          )
        }
      }
    }
  }
}
