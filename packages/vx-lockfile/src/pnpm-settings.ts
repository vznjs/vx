// What pnpm's settings say of how its lockfile reads, apart from the
// lockfile parser: every run asks, and loading pnpm.ts for it cost ~1.5 ms.
// No setting is keyed or watched.
import path from 'node:path'
import { type Json, readUtf8, record } from './json.js'

/**
 * The local files pnpm-workspace.yaml's `include` delegates settings to
 * (pnpm 12.15+), as written: `./` or `../` paths, root-relative. A config
 * dependency source is not one: the env lockfile records it.
 */
function includedFiles(text: string): string[] {
  // Most files name none: no second YAML parse on every run's settings read.
  if (!text.includes('include')) return []
  let doc: unknown
  try {
    doc = Bun.YAML.parse(text)
  } catch {
    return []
  }
  return Object.keys(record(record(doc)?.['include']) ?? {}).filter((k) => /^\.\.?\//.test(k))
}

/**
 * pnpm-workspace.yaml as pnpm reads it: each local file its `include` names
 * merged in, as JSON (which YAML reads), or `text` itself when it names
 * none. Read alone, a setting moved there (`nodeLinker`, `packages`) was
 * no setting: a linker switch kept every key and restored outputs built
 * against the old layout. A file that does not read or parse rides as its
 * text, so an edit still moves the settings.
 */
export function withIncludes(text: string, root: string): string {
  const files = includedFiles(text)
  if (files.length === 0) return text
  const merged: Json = { ...record(Bun.YAML.parse(text)) }
  for (const file of files) {
    let raw: string
    try {
      raw = readUtf8(path.join(root, file))
    } catch (err) {
      merged[`\0include:${file}`] = (err as NodeJS.ErrnoException).code ?? 'unreadable'
      continue
    }
    let doc: Json | undefined
    try {
      doc = record(Bun.YAML.parse(raw))
    } catch {}
    if (doc === undefined) merged[`\0include:${file}`] = raw
    else Object.assign(merged, doc)
  }
  return JSON.stringify(merged)
}

/**
 * pnpm's `shared-workspace-lockfile`, true unless set: pnpm-workspace.yaml's
 * `sharedWorkspaceLockfile` when a boolean (pnpm 10.8+ reads it first; a
 * quoted "false" installs shared), else `.npmrc`'s.
 */
export function sharedWorkspaceLockfile(
  workspaceYaml: string | null,
  npmrc: string | null,
): boolean {
  if (workspaceYaml !== null) {
    try {
      const set = record(Bun.YAML.parse(workspaceYaml))?.['sharedWorkspaceLockfile']
      if (typeof set === 'boolean') return set
    } catch {}
  }
  return npmrc?.match(/^[ \t]*shared-workspace-lockfile[ \t]*=[ \t]*(\S*)/m)?.[1] !== 'false'
}

/**
 * Whether pnpm lays node_modules out hoisted: `nodeLinker` (pnpm 12 also
 * takes `{ type }`) in pnpm-workspace.yaml or `node-linker` in `.npmrc` says `hoisted`. That
 * install keeps one copy per `name@version` and ignores the lockfile's
 * peer variants; `isolated` (the default) and `pnp` keep each variant.
 */
export function hoistedLinker(
  workspaceYaml: string | undefined,
  npmrc: string | undefined,
): boolean {
  if (workspaceYaml !== undefined) {
    try {
      const linker = record(Bun.YAML.parse(workspaceYaml))?.['nodeLinker']
      if ((record(linker)?.['type'] ?? linker) === 'hoisted') return true
    } catch {}
  }
  return npmrc !== undefined && /^[ \t]*node-linker[ \t]*=[ \t]*["']?hoisted\b/m.test(npmrc)
}

/**
 * pnpm's `git-branch-lockfile`: pnpm-workspace.yaml's `gitBranchLockfile`,
 * else `.npmrc`'s. pnpm then writes `pnpm-lock.<branch>.yaml`.
 */
export function gitBranchLockfile(root: string): boolean {
  const read = (f: string): string | undefined => {
    try {
      return readUtf8(path.join(root, f))
    } catch {
      return undefined
    }
  }
  const yaml = read('pnpm-workspace.yaml')
  if (yaml !== undefined) {
    try {
      const set = record(Bun.YAML.parse(yaml))?.['gitBranchLockfile']
      if (typeof set === 'boolean') return set
    } catch {}
  }
  return /^[ \t]*git-branch-lockfile[ \t]*=[ \t]*true\b/m.test(read('.npmrc') ?? '')
}
