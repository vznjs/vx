import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { compileFlags } from './node_modules/@vzn/vx/scripts/compile-flags.ts'

/**
 * What `bun build --compile` takes for a vx binary: `bin.ts`, and the
 * history thread's entry where a base still has one (it went with the
 * per-hit rows, 2026-11-18).
 */
export function vxCompileEntries(bin: string): string[] {
  const writer = path.join(path.dirname(bin), 'history', 'history-writer.ts')
  return existsSync(writer) ? [bin, writer] : [bin]
}

/**
 * The flags a vx release compiles with on this machine (core's
 * scripts/compile-flags.ts), less the version define and the paths: a timed
 * vx is the binary users install. The bench had its own copy, and timed a
 * binary that loaded `.env` at start, as no release does (2026-11-23).
 */
export function vxCompileFlags(): string[] {
  return compileFlags()
}

/**
 * The flags the vx package at `pkg`, a base commit's, was released with: a
 * base is timed as it shipped. One from before `compile-flags.ts` wrote them
 * in its vx.config.ts, and its types do not pass an ahead-of-time compile.
 */
export function baseCompileFlags(pkg: string): string[] {
  const own = path.join(pkg, 'scripts', 'compile-flags.ts')
  if (existsSync(own)) return (require(own) as { compileFlags: () => string[] }).compileFlags()
  const config = readFileSync(path.join(pkg, 'vx.config.ts'), 'utf8')
  const command = /`bun build --compile ([^`]*?) --target=/.exec(config)?.[1]
  if (command === undefined) throw new Error(`no compile.bun.* command in ${pkg}/vx.config.ts`)
  return command.split(/\s+/)
}
