// A file git ignores in a task's project that is neither its input nor
// its output survives the clean before a miss and is never restored by a
// hit.
// An incremental tool keeps its state there (`tsc -b`'s
// `tsconfig.tsbuildinfo`, where git ignores it): after vx deleted `dist/`,
// the state still said the outputs were built, so `tsc` emitted only the
// changed file, exited 0,
// and the partial `dist/` was saved and spread through a shared cache. The
// run cannot see a read, but it can see such a file change while the task
// ran, or outputs come out empty beside one; either result is not saved.
// What is guarded is a partial output, so a task that declares none is
// exempt (`eslint --cache`, `tsc --noEmit --incremental`), and a file any
// task of the project declares as its output is that task's.

import { realpathSync, type Stats } from 'node:fs'
import path from 'node:path'
import type { TaskConfig } from '../config.js'
import { declaresInput, type GitFilesCache } from '../cache/index.js'
import {
  asTrees,
  lstatOrAbsent,
  outputMatcher,
  printable,
  relPosix,
  splitNegations,
  staticPrefix,
  taskGlobOf,
} from '../util/index.js'

/** The files a miss stamped before its command, absolute: each one's stamp. */
export type StateStamps = ReadonlyMap<string, { at: string | undefined }>

function lstatOf(abs: string): Stats | undefined {
  try {
    return lstatOrAbsent(abs)
  } catch {
    return undefined
  }
}

const stampFrom = (st: Stats | undefined): string | undefined =>
  st === undefined ? undefined : `${st.mtimeMs}:${st.ctimeMs}:${st.size}:${st.ino}`

const declaresOutputs = (config: TaskConfig): boolean =>
  (config.outputs?.files?.length ?? 0) + (config.outputs?.workspaceFiles?.length ?? 0) > 0

/**
 * The files git ignores in the task's project that `git status` listed at
 * run start and the task declares neither as an input nor as an output,
 * and no task of its project (`projectTasks`) as an output, stamped. None
 * for a task that declares no outputs. Read from the run's one
 * enumeration: no spawn, a stat each.
 */
export function stampUndeclaredState(args: {
  config: TaskConfig
  projectDir: string
  workspaceRoot: string
  nestedProjectDirs: readonly string[]
  gitFilesCache: GitFilesCache | undefined
  projectTasks: readonly TaskConfig[]
}): StateStamps {
  const { config, projectDir, workspaceRoot } = args
  if (!declaresOutputs(config)) return new Map()
  // No untracked file: a generator rewrites its own each build (Astro's
  // `.astro/`, a route tree before its first commit), and stamped, no such
  // build was ever saved. vx names no tool's file (M, 2026-12-10).
  const ignored = args.gitFilesCache?.ignoredFilesIn(projectDir) ?? []
  if (ignored.length === 0) return new Map()
  // Each task's own matcher: one's negation does not take back another's glob.
  // A file an output's `!` entry takes back is declared all the same: kept
  // across builds on purpose (`'.next/**', '!.next/cache/**'`, where Next's
  // type check keeps its `.tsbuildinfo`), it withheld every save but the first.
  const outs = [...new Set([config, ...args.projectTasks])].filter(declaresOutputs).map((c) => ({
    own: outputMatcher(splitNegations(c.outputs?.files ?? []).positive),
    ws: outputMatcher(splitNegations(c.outputs?.workspaceFiles ?? []).positive),
  }))
  const dir = relPosix(workspaceRoot, projectDir)
  // Through a linked output head (`dist -> build` under `dist/**`), git
  // lists the task's own output by its real name (`build/a.js`): stamped
  // as state, every save but the first was withheld.
  const heads = linkedHeads(
    projectDir,
    [config, ...args.projectTasks].flatMap((c) => c.outputs?.files ?? []),
  )
  const asOutput = (rel: string): string | undefined => {
    for (const [real, link] of heads)
      if (rel.startsWith(`${real}/`)) return `${link}${rel.slice(real.length)}`
    return undefined
  }
  const nested = new Set(args.nestedProjectDirs)
  const inNested = (abs: string): boolean => {
    for (let d = path.dirname(abs); d.length > projectDir.length; d = path.dirname(d))
      if (nested.has(d)) return true
    return false
  }
  // vx writes its cache directory (SQLite's WAL) while the task runs.
  const vxDirs = args.gitFilesCache?.vxDirs ?? []
  const out = new Map<string, { at: string | undefined }>()
  for (const abs of ignored) {
    if (nested.size > 0 && inNested(abs)) continue
    if (vxDirs.some((d) => abs.startsWith(d + path.sep))) continue
    const rel = relPosix(projectDir, abs)
    // vx's own files at the workspace root.
    if (rel.startsWith('.vx/') || rel.startsWith('.git/')) continue
    // A dotenv file is the user's settings, not a tool's state: named, the
    // way out said to declare a Next app's `.env.local` an output, which
    // the clean deletes before a miss and the cache stores, secrets and all.
    if (isDotenv(path.basename(abs))) continue
    const wsRel = relPosix(workspaceRoot, abs)
    if (outs.some((o) => o.own(rel) || o.ws(wsRel))) continue
    const named = heads.length === 0 ? undefined : asOutput(rel)
    if (named !== undefined && outs.some((o) => o.own(named))) continue
    if (declaresInput(config, rel, wsRel, false, true, dir)) continue
    out.set(abs, { at: stampFrom(lstatOf(abs)) })
  }
  return out
}

/**
 * Each link on a positive output glob's static prefix that lands on a
 * directory in the project, as `[real, link]` project-relative paths.
 */
function linkedHeads(projectDir: string, outputs: readonly string[]): Array<[string, string]> {
  const heads: Array<[string, string]> = []
  let realProject: string
  try {
    realProject = realpathSync(projectDir)
  } catch {
    return heads
  }
  for (const tree of asTrees(splitNegations(outputs).positive)) {
    let rel = ''
    for (const part of staticPrefix(tree).split('/')) {
      if (part === '' || part === '.') continue
      rel = rel === '' ? part : `${rel}/${part}`
      const st = lstatOf(path.join(projectDir, rel))
      if (st?.isSymbolicLink() === true) {
        let real: string
        try {
          real = realpathSync(path.join(projectDir, rel))
        } catch {
          break
        }
        const to = relPosix(realProject, real)
        if (to !== '' && !to.startsWith('../') && !path.isAbsolute(to)) heads.push([to, rel])
        break
      }
      if (st?.isDirectory() !== true) break
    }
  }
  return heads
}

/** `.env`, `.env.local`, `.env.production.local` and the like; not code (`.env.d.ts`). */
const isDotenv = (name: string): boolean =>
  name === '.env' || (name.startsWith('.env.') && !/\.[cm]?[jt]sx?$|\.json$/.test(name))

/** The stamped files the command changed and left in place, holding state, project-relative. */
export function stateChanged(stamps: StateStamps, projectDir: string): string[] {
  const changed: string[] = []
  for (const [abs, before] of stamps) {
    const after = stampFrom(lstatOf(abs))
    // One the task removed cannot be read back.
    if (after === undefined || after === before.at) continue
    changed.push(relPosix(projectDir, abs))
  }
  return changed
}

/** The stamped files still there, project-relative. */
export function stateLeft(stamps: StateStamps, projectDir: string): string[] {
  const left: string[] = []
  for (const abs of stamps.keys())
    if (lstatOf(abs) !== undefined) left.push(relPosix(projectDir, abs))
  return left
}

/**
 * The way out both warnings give: the files as `outputs.files` entries, of
 * the task that writes them when another task of the project (`alongside`)
 * ran with it and may have.
 */
export function declareStateHint(rels: readonly string[], alongside?: string): string {
  const globs = rels
    .map((r) => `'${printable(taskGlobOf(r)).replace(/[\\']/g, '\\$&')}'`)
    .join(', ')
  const it = rels.length === 1 ? 'it' : 'them'
  return (
    (alongside === undefined ? '' : `; ${alongside} ran alongside and may have written ${it}`) +
    `; declare ${it} in outputs.files (${globs})` +
    (alongside === undefined ? '' : ' of the task that writes ' + it) +
    `, so a miss starts without ${it} and a hit restores ${it}`
  )
}
