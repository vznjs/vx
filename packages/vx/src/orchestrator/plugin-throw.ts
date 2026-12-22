// What a plugin threw, as every seam that reports one says it.

import path from 'node:path'
import { thrownMessage } from '../util/index.js'
import { bundledSource } from '../workspace/index.js'

/**
 * The throw's own words, and for a plugin's bug (a TypeError) the file and
 * line it came from, or its author was told only that something was
 * undefined. An error thrown on purpose says what it means.
 */
export function pluginThrew(err: unknown): string {
  const at = isBug(err) ? pluginThrowSite(err) : undefined
  return `${thrownMessage(err)}${at === undefined ? '' : ` (at ${at})`}`
}

export const isBug = (err: unknown): err is Error =>
  err instanceof TypeError ||
  err instanceof ReferenceError ||
  err instanceof RangeError ||
  err instanceof SyntaxError

const VX_SRC = `${path.resolve(import.meta.dir, '..')}${path.sep}`

/**
 * The first stack frame outside vx's own source, relative to the cwd when
 * under it; in the config's bundle, the place it came from.
 */
function pluginThrowSite(err: Error): string | undefined {
  const site = [...String(err.stack ?? '').matchAll(/^\s+at (?:.*\()?(\/[^()\n]+:\d+:\d+)\)?$/gm)]
    .map((m) => m[1]!)
    .find((s) => !s.startsWith(VX_SRC) && !s.startsWith('/$bunfs/'))
  if (site === undefined) return undefined
  const file = bundledSource(site) ?? site
  const rel = path.relative(process.cwd(), file)
  return rel.startsWith('..') ? file : rel
}
