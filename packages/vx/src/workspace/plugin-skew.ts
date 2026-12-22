import { VERSION } from '../version.js'

/** Each plugin package's version and the `@vzn/vx` range it asks for, by name (`skewNote`). */
export const askedCore = new Map<string, { version: string; range: string }>()

/**
 * Why a plugin's bug may be no bug of its own: a plugin release asks for
 * the core it was built with, and Bun and pnpm install past a peer range
 * npm refuses. `@vzn/vx-lockfile` 0.0.650 under core 0.0.665 failed
 * "claim.importers is not a function" (2026-12-14). Empty when it fits, from
 * source (0.0.0) and with no range.
 */
export function skewNote(name: string, core = VERSION): string {
  const asked = askedCore.get(name)
  if (asked === undefined || core === '0.0.0') return ''
  // vx's own plugins ask for any core and are released with it.
  if (name.startsWith('@vzn/') && asked.version !== '0.0.0' && asked.version !== core)
    return ` — ${name} ${asked.version} runs under vx ${core}: \`vx upgrade\` moves them together`
  try {
    if (Bun.semver.satisfies(core, asked.range)) return ''
  } catch {
    return ''
  }
  return (
    ` — ${name} ${asked.version} asks for @vzn/vx ${asked.range}, and this vx is ${core}: ` +
    'install versions that match (`vx upgrade` moves them together)'
  )
}
