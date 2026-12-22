// Core's output rules, asked of a result: what the command did not write, and
// what it removed.

import { lstat, rm, rmdir } from 'node:fs/promises'
import path from 'node:path'
import { missingOutputs, restorableOutput } from '@vzn/vx'
import type { ExecuteRequest, ExecuteResult } from '@vzn/vx'
import {
  type DeclaredOutputs,
  declaredOutput,
  globToOutputPath,
  isOutputGlob,
  literalHead,
  outputGlob,
  ownPath,
  toPosix,
  workspaceGlobs,
} from './output-globs.js'
import { type ReadTree, readTree } from './tree.js'
import type { ActionResult, Directory, ReapiClient } from './wire.js'

/** Where a result's paths are anchored, and what its task declared. */
export interface ReturnedFor extends DeclaredOutputs {
  readonly workspaceRoot: string
  /** The action's working directory, absolute. */
  readonly cwd: string
}

/**
 * Core's output rule on this disk, once the outputs landed: a literal the
 * execution never wrote, or no output at all. Core leaves the check to a
 * remote executor, and a run that skipped one went green and was cached.
 */
export function unwritten(req: ExecuteRequest): Pick<ExecuteResult, 'outputsMissing'> {
  const missing = missingOutputs([
    {
      base: req.cwd,
      globs: req.outputs.files,
      nestedDirs: (req.outputs.nestedDirs ?? []).map((d) => path.join(req.cwd, d)),
    },
    {
      base: req.workspaceRoot,
      globs: req.outputs.workspaceFiles,
      nestedDirs: [],
      scope: 'workspace',
    },
  ])
  return missing.length === 0 ? {} : { outputsMissing: missing }
}

/**
 * The same rule over what the server returned, for outputs that stay remote.
 * Each glob stops at its first match; a Tree is read only when a glob is
 * still open after the files, links and folders the result names itself.
 */
export async function unwrittenRemote(
  client: ReapiClient,
  req: ReturnedFor & { readonly outputs: ExecuteRequest['outputs'] },
  result: ActionResult,
): Promise<Pick<ExecuteResult, 'outputsMissing'>> {
  const open = new Map<string, (rel: string) => boolean>()
  const literal = new Set<string>()
  const side = (globs: readonly string[], scope: 'project' | 'workspace'): void => {
    const back = globs.filter((g) => !isOutputGlob(g))
    for (const g of globs.filter(isOutputGlob)) {
      const takes = restorableOutput([g, ...back], scope)
      open.set(g, (rel) => {
        const own = scope === 'workspace' ? rel : ownPath(req, rel)
        return own !== undefined && takes(own)
      })
      if (literalHead(outputGlob(g)).rest.length === 0) literal.add(g)
    }
  }
  side(req.outputs.files, 'project')
  side(req.outputs.workspaceFiles, 'workspace')
  const declared = open.size
  const at = (p: string): string =>
    toPosix(path.relative(req.workspaceRoot, path.resolve(req.cwd, p)))
  // A wildcard takes a folder only when it is empty, as the save does.
  const see = (rel: string, folder?: Directory | 'unread'): void => {
    const full =
      folder === 'unread' ||
      (folder !== undefined &&
        folder.files.length + folder.directories.length + folder.symlinks.length > 0)
    for (const [g, takes] of open) {
      if (full && !literal.has(g)) continue
      // `dist/` written as a file is not the folder declared.
      if (folder === undefined && g.endsWith('/') && rel.endsWith(outputGlob(g))) continue
      if (takes(rel)) open.delete(g)
    }
  }
  for (const f of result.output_files ?? []) see(at(f.path))
  for (const l of result.output_symlinks ?? []) see(at(l.path))
  for (const d of result.output_directories ?? []) see(at(d.path), 'unread')
  for (const d of result.output_directories ?? []) {
    if (open.size === 0) break
    // quiet: unread, it proves nothing either way: the fetch that needs it says so
    const tree = await readTree(client, d.tree_digest).catch(() => null)
    if (tree === null) return {}
    if (tree === 'rootless') continue
    const { byDigest } = tree
    const stack: Array<[Directory, string]> = [[tree.root, at(d.path)]]
    for (let top = stack.pop(); top !== undefined && open.size > 0; top = stack.pop()) {
      const [dir, rel] = top
      const under = rel === '' ? '' : `${rel}/`
      for (const f of [...dir.files, ...dir.symlinks]) see(under + f.name)
      for (const c of dir.directories) {
        const node = byDigest.get(c.digest.hash)
        see(under + c.name, node ?? 'unread')
        if (node !== undefined) stack.push([node, under + c.name])
      }
    }
  }
  const missing =
    open.size === declared ? [...open.keys()] : [...open.keys()].filter((g) => literal.has(g))
  return missing.length === 0 ? {} : { outputsMissing: missing }
}

/** Files `sent` to the action, among its declared outputs, that its command took away. */
export interface RemovedOutputs {
  /** Nothing came back at these paths. */
  readonly gone: readonly string[]
  /** A folder came back where this disk has a file or a link: in its way until removed. */
  readonly turned: readonly string[]
}

export async function removedOutputs(
  client: ReapiClient,
  req: ReturnedFor,
  result: ActionResult,
  sent: readonly string[],
): Promise<RemovedOutputs> {
  const isDeclared = declaredOutput(req)
  const own = sent.filter((rel) => isDeclared(rel))
  if (own.length === 0) return { gone: [], turned: [] }
  const base = toPosix(path.relative(req.workspaceRoot, req.cwd))
  const at = (rel: string): string => path.posix.join(base, rel)
  const flat = new Set(
    [...(result.output_files ?? []), ...(result.output_symlinks ?? [])].map((f) => at(f.path)),
  )
  const dirs: { under: string; tree: ReadTree }[] = []
  const whole = new Set<string>()
  for (const d of result.output_directories ?? []) {
    const dir = at(d.path)
    whole.add(dir)
    const under = dir === '.' ? '' : `${dir}/`
    if (!own.some((rel) => rel.startsWith(under))) continue
    // A Tree the store lacks fails the download, which says so.
    const tree = await readTree(client, d.tree_digest)
    if (tree === null || tree === 'rootless') return { gone: [], turned: [] }
    dirs.push({ under, tree })
  }
  const inTree = (rel: string, { root, byDigest }: ReadTree): boolean | 'folder' => {
    let dir: Directory | undefined = root
    const parts = rel.split('/')
    for (const [i, name] of parts.entries()) {
      if (dir === undefined) return true
      if (dir.symlinks.some((l) => l.name === name)) return true
      if (i === parts.length - 1) {
        if (dir.directories.some((d) => d.name === name)) return 'folder'
        return dir.files.some((f) => f.name === name)
      }
      const next: Directory['directories'][number] | undefined = dir.directories.find(
        (d) => d.name === name,
      )
      if (next === undefined) return false
      dir = byDigest.get(next.digest.hash)
    }
    return true
  }
  const gone: string[] = []
  const turned: string[] = []
  for (const rel of own) {
    if (flat.has(rel)) continue
    const back = whole.has(rel)
      ? 'folder'
      : dirs
          .filter((d) => rel.startsWith(d.under))
          .map((d) => inTree(rel.slice(d.under.length), d.tree))
          .find((found) => found !== false)
    if (back === undefined) gone.push(rel)
    if (back !== 'folder') continue
    // quiet: gone from this disk, so in nothing's way
    const here = await lstat(path.join(req.workspaceRoot, rel)).catch(() => undefined)
    if (here === undefined || here.isDirectory()) continue
    // An output folder that is a link is written through, as it is here.
    if (!(whole.has(rel) && here.isSymbolicLink())) turned.push(rel)
  }
  return { gone, turned }
}

/** Takes the removed outputs off this disk too; a folder only once it is empty. */
export async function removeOutputs(workspaceRoot: string, rels: readonly string[]): Promise<void> {
  // Deepest first: a folder comes after what was in it.
  for (const rel of [...rels].sort().reverse()) {
    const abs = path.join(workspaceRoot, rel)
    await rm(abs, { force: true }).catch(async (err: unknown) => {
      if (!(await lstat(abs)).isDirectory()) throw err
      // quiet: it holds files no output names, so it stays
      await rmdir(abs).catch(() => undefined)
    })
  }
}

/**
 * An output that came back as a link into the workspace whose target did not:
 * no declared output names it and the action was not `sent` it.
 */
export function linkedAway(
  req: ReturnedFor,
  result: ActionResult,
  sent: readonly string[],
  /** Whole folders sent by reference: what they hold is not listed. */
  sentDirs: readonly string[] = [],
): { path: string; to: string } | undefined {
  const at = (p: string): string =>
    toPosix(path.relative(req.workspaceRoot, path.resolve(req.cwd, p)))
  const links = result.output_symlinks ?? []
  if (links.length === 0) return undefined
  const asked = new Set(workspaceGlobs(req).map(globToOutputPath))
  const has = [...(result.output_files ?? []), ...links].map((o) => at(o.path))
  const dirs = (result.output_directories ?? []).map((d) => at(d.path))
  const under = (rel: string, dir: string): boolean =>
    dir === '' || rel === dir || rel.startsWith(`${dir}/`)
  for (const l of links) {
    const rel = at(l.path)
    const to = toPosix(path.posix.join(path.posix.dirname(rel), l.target))
    // One that leaves the workspace is refused where it would be placed.
    if (!asked.has(rel) || l.target.startsWith('/') || to === '.' || to.startsWith('..')) continue
    const there =
      dirs.some((d) => under(to, d) || under(d, to)) ||
      has.some((p) => under(p, to) || (p !== rel && under(to, p))) ||
      sent.some((p) => under(p, to)) ||
      sentDirs.some((d) => under(to, d) || under(d, to))
    if (!there) return { path: rel, to }
  }
  return undefined
}
