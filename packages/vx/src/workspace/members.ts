import { readFileSync } from 'node:fs'
import path from 'node:path'
import { anyTaskGlob, normalizeGlob, splitNegations } from '../util/index.js'

/**
 * Whether the package list at the root (`pnpm-workspace.yaml`'s `packages`,
 * else the `workspaces` of `package.json`) names a folder: an install fills the
 * `node_modules` of those, and of no other. A file that does not parse names none.
 */
export function workspaceMembers(root: string): (dir: string) => boolean {
  const list =
    packagesOf(root, 'pnpm-workspace.yaml', Bun.YAML.parse) ??
    packagesOf(root, 'package.json', JSON.parse) ??
    []
  const { positive, negative } = splitNegations(
    // Matched as package managers do, by the manifest: `a/**` names `a` too.
    list.map((g) => normalizeGlob(`${g.replace(/\/+$/, '')}/package.json`)),
  )
  const named = anyTaskGlob(positive)
  const taken = anyTaskGlob(negative)
  return (dir) => named(`${dir}/package.json`) && !taken(`${dir}/package.json`)
}

function packagesOf(
  root: string,
  file: string,
  parse: (text: string) => unknown,
): string[] | undefined {
  let read: unknown
  try {
    read = parse(readFileSync(path.join(root, file), 'utf8').replace(/^\uFEFF/, ''))
  } catch {
    // quiet: absent, or its package manager's to refuse
    return undefined
  }
  const at = (of: unknown, key: string): unknown =>
    typeof of === 'object' && of !== null ? (of as Record<string, unknown>)[key] : undefined
  const listed = at(read, 'workspaces') ?? read
  const globs = Array.isArray(listed) ? listed : at(listed, 'packages')
  return Array.isArray(globs) ? globs.filter((g) => typeof g === 'string') : undefined
}
