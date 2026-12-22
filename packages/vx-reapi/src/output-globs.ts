// vx's output globs as REAPI's literal output paths, and core's own rule for
// which path is an output.

import path from 'node:path'
import { isLiteralPattern, normalizeGlob, restorableOutput } from '@vzn/vx'
import type { ExecuteRequest } from '@vzn/vx'

export const toPosix = (p: string): string => p.split(path.sep).join('/')

/** A path under a workspace-relative folder; the root is `''`. */
export const joinRel = (dir: string, rel: string): string =>
  dir === '' ? rel : rel === '' ? dir : `${dir}/${rel}`

/**
 * A `!` take-back names what is NOT an output (core's restore gate reads
 * it): requested, `!dist/cache/**` was the path `!dist/cache`, and as a
 * matcher `Bun.Glob('!x')` matches every path but `x`.
 */
export const isOutputGlob = (glob: string): boolean => !glob.startsWith('!')

/**
 * `dist/` names the folder `dist`. Core's `normalizeGlob` keeps the slash,
 * which REAPI forbids in an output path, and no path under it matched.
 */
export const outputGlob = (glob: string): string => normalizeGlob(glob).replace(/\/$/, '')

/**
 * vx declares output GLOBS; REAPI `output_paths` are LITERAL paths. The
 * mapping the design doc prescribes: each glob contributes the deepest
 * literal prefix above its first wildcard (`dist/**` → `dist`,
 * `build/out-*.js` → `build`), a wildcard-free glob is itself the path, and
 * a glob whose FIRST segment already has the wildcard collapses to `''` —
 * which REAPI defines as "the entire working directory". Passing the raw
 * glob instead would name a file literally called `dist/**`, and the action
 * would return no outputs with no error anywhere. An escaped segment
 * (`\[id\]`, a route directory) is literal: the path names it unescaped.
 */
export function globToOutputPath(glob: string): string {
  return literalHead(glob).path
}

/** `glob`'s literal head, unescaped, and the segments past it: none when the glob is a literal path. */
export function literalHead(glob: string): { path: string; rest: string[] } {
  const segments = glob.split('/')
  let i = 0
  while (i < segments.length && isLiteralPattern(segments[i]!.replace(/\\./g, '_'))) i++
  const path = segments
    .slice(0, i)
    .map((seg) => seg.replace(/\\(.)/g, '$1'))
    .join('/')
  return { path, rest: segments.slice(i) }
}

/** What a path must be judged by: the declared globs, and where their project is. */
export interface DeclaredOutputs {
  readonly outputs: ExecuteRequest['outputs']
  /** The project, workspace-relative; `''` at the root. */
  readonly projectRel: string
}

/** The declared globs, `!` ones left out, relative to the workspace. */
export function workspaceGlobs({ outputs, projectRel }: DeclaredOutputs): string[] {
  return [
    ...(outputs?.files ?? []).filter(isOutputGlob).map((g) => joinRel(projectRel, g)),
    ...(outputs?.workspaceFiles ?? []).filter(isOutputGlob),
  ].map(outputGlob)
}

/**
 * `rel` (workspace-relative) as a path of the project, or undefined outside
 * it: a project inside this one is its own, whose files no glob here reaches.
 */
export function ownPath({ outputs, projectRel }: DeclaredOutputs, rel: string): string | undefined {
  const own = underProject(projectRel, rel)
  if (own === undefined) return undefined
  return outputs?.nestedDirs?.some((d) => own === d || own.startsWith(`${d}/`)) === true
    ? undefined
    : own
}

/** `rel` (workspace-relative) as a path of the project, or undefined outside it. */
function underProject(projectRel: string, rel: string): string | undefined {
  if (projectRel === '') return rel
  return rel.startsWith(`${projectRel}/`) ? rel.slice(projectRel.length + 1) : undefined
}

/**
 * Whether a workspace-relative path is a declared output: core's restore
 * gate, so a `!` take-back, vx's own files and a `node_modules` no glob
 * names are none.
 */
export function declaredOutput(declared: DeclaredOutputs): (rel: string) => boolean {
  const { outputs } = declared
  const isOwn = restorableOutput(outputs?.files ?? [])
  const isWs = restorableOutput(outputs?.workspaceFiles ?? [], 'workspace')
  return (rel) => {
    const own = ownPath(declared, rel)
    return (own !== undefined && isOwn(own)) || isWs(rel)
  }
}

/** Core's rules for a declared output, asked of workspace-relative paths. */
export interface OutputJudge {
  /**
   * A declared output, or a file in a folder a glob matches (`dist/*` and
   * `dist/assets/app.js`): core stores no such file, so it must see it, to
   * refuse the save that would leave it out. Never one a `!` takes back.
   */
  file(rel: string): boolean
  /** Whether an empty folder is one: matched, or the root of a `<dir>/**` or literal glob. */
  emptyDir(rel: string): boolean
  /** Whether a glob claims all of the folder `rel`, an installed `node_modules` in it included. */
  namesAll(rel: string): boolean
}

export function outputJudge(declared: DeclaredOutputs): OutputJudge {
  const own = inScope(declared.outputs?.files ?? [], 'project')
  const ws = inScope(declared.outputs?.workspaceFiles ?? [], 'workspace')
  const file = (rel: string): boolean => {
    const at = ownPath(declared, rel)
    return (at !== undefined && own(at)) || ws(rel)
  }
  const roots = new Set<string>()
  const literals: string[] = []
  for (const { path: head, rest } of workspaceGlobs(declared).map(literalHead)) {
    if (rest.length === 0) literals.push(head)
    if (rest.length === 0 || (rest.length === 1 && rest[0] === '**')) roots.add(head)
  }
  return {
    file,
    emptyDir: (rel) => roots.has(rel) || file(rel),
    namesAll: (rel) =>
      literals.some((l) => rel === l || rel.startsWith(`${l}/`)) ||
      (roots.has(rel) && rel.split('/').includes('node_modules')),
  }
}

/** `OutputJudge.file` for one list of globs, asked of paths from its base. */
function inScope(
  globs: readonly string[],
  scope: 'project' | 'workspace',
): (rel: string) => boolean {
  const isDeclared = restorableOutput(globs, scope)
  const keeps = restorableOutput(
    ['**', ...globs.filter((g) => !isOutputGlob(g) || g.split('/').includes('node_modules'))],
    scope,
  )
  const reached = new Map<string, boolean>([['.', false]])
  const isReached = (dir: string): boolean => {
    let is = reached.get(dir)
    if (is === undefined) {
      is = isDeclared(dir) || isReached(path.posix.dirname(dir))
      reached.set(dir, is)
    }
    return is
  }
  return (rel) => isDeclared(rel) || (isReached(path.posix.dirname(rel)) && keeps(rel))
}
