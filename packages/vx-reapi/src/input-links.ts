// What lies behind the linked inputs: the key follows a link to its bytes, so
// the worker needs them where the link points.

import { lstat, readdir, readlink } from 'node:fs/promises'
import path from 'node:path'
import { joinRel, toPosix } from './output-globs.js'

/** What core's link walk leaves out too: git's own files and installed packages. */
const NOT_BEHIND = new Set(['.git', '.vx', 'node_modules'])

/** Links followed on one path before it is a loop, as Linux counts them (`ELOOP`). */
const MAX_HOPS = 40

/**
 * The files behind `links`, workspace-relative, and each further link on the
 * way. A target outside the workspace has no place in the input tree and is
 * left out.
 */
export async function behindLinks(
  root: string,
  links: readonly { readonly rel: string; readonly target: string }[],
): Promise<string[]> {
  const found = new Set<string>()
  const queue: { rel: string; hops: number }[] = []
  const follow = (link: string, target: string, below: readonly string[], hops: number): void => {
    if (hops > MAX_HOPS) return
    const to = path.resolve(root, path.dirname(link), target, ...below)
    const rel = toPosix(path.relative(root, to))
    if (rel !== '' && rel !== '..' && !rel.startsWith('../')) queue.push({ rel, hops })
  }
  for (const l of links) follow(l.rel, l.target, [], 1)
  const seen = new Set<string>()
  // Folders known to be no link: each path is asked for its last part alone.
  const real = new Set<string>()
  const linkOnTheWay = async (rel: string, hops: number): Promise<boolean> => {
    const parts = rel.split('/')
    for (let i = 1; i <= parts.length; i++) {
      const at = parts.slice(0, i).join('/')
      if (real.has(at)) continue
      // quiet: not a link, or gone
      const target = await readlink(path.join(root, at)).catch(() => null)
      if (target !== null) {
        found.add(at)
        follow(at, target, parts.slice(i), hops + 1)
        return true
      }
      real.add(at)
    }
    return false
  }
  for (let next = queue.pop(); next !== undefined; next = queue.pop()) {
    const { rel, hops } = next
    if (seen.has(rel)) continue
    seen.add(rel)
    if (await linkOnTheWay(rel, hops)) continue
    // quiet: a dangling link has nothing behind it
    const st = await lstat(path.join(root, rel)).catch(() => null)
    if (st?.isFile() === true) found.add(rel)
    if (st?.isDirectory() !== true) continue
    for (const e of await readdir(path.join(root, rel), { withFileTypes: true })) {
      if (NOT_BEHIND.has(e.name)) continue
      const at = joinRel(rel, e.name)
      if (e.isFile()) found.add(at)
      else queue.push({ rel: at, hops })
    }
  }
  return [...found]
}
