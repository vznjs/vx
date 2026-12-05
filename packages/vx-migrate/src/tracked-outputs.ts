// vx cleans a task's declared outputs before it runs (core's rule, kept on
// purpose: a stale file in an output is a stale artifact). Turbo and Nx never
// clean, so an output a repo declares over committed files is safe there and
// destructive here: typescript-eslint's website build caches `data`, which
// holds the committed `sponsors.json`, and the first vx run deleted it. Each
// committed file under a mapped output is taken back with a `!` entry: not
// cleaned, not saved, not restored, still an input. The task keeps
// its cache.

import { realpathSync, statSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { outputCovers } from '@vzn/vx'
import { relPosix } from './paths.js'
import type * as SharedOutputs from './shared-outputs.js'

/** The files git tracks under `root`, root-relative; null outside a repo or without git. */
export async function trackedFiles(root: string): Promise<string[] | null> {
  try {
    // `-s` for the mode in the same spawn: a link is mode 120000.
    const p = Bun.spawn(['git', 'ls-files', '-s', '-z'], {
      cwd: root,
      stdout: 'pipe',
      stderr: 'ignore',
    })
    const out = await new Response(p.stdout).text()
    if ((await p.exited) !== 0) return null
    const files: string[] = []
    const links: string[] = []
    // `<mode> <oid> <stage>\t<path>`; a conflicted path is listed once a stage.
    for (const entry of out.split('\0')) {
      const tab = entry.indexOf('\t')
      if (tab === -1) continue
      const file = entry.slice(tab + 1)
      if (files.at(-1) === file) continue
      files.push(file)
      if (entry.startsWith('120000 ')) links.push(file)
    }
    linksMemo.set(files, links)
    return files
  } catch {
    return null
  }
}

/** The links among a `trackedFiles` list, root-relative. */
const linksMemo = new WeakMap<readonly string[], readonly string[]>()

const sortedMemo = new WeakMap<readonly string[], readonly string[]>()

/**
 * The files under `rel/` (all of them for the root). In a sorted list they
 * are one run, found by a binary search: every project scanned the whole
 * list, twice, and a cold mapping of 1,000 packages spent 177 ms there.
 */
function filesUnder(files: readonly string[], rel: string): readonly string[] {
  if (rel === '' || rel === '.') return files
  let sorted = sortedMemo.get(files)
  if (sorted === undefined) sortedMemo.set(files, (sorted = [...files].sort()))
  const prefix = `${rel}/`
  let lo = 0
  let hi = sorted.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (sorted[mid]! < prefix) lo = mid + 1
    else hi = mid
  }
  const out: string[] = []
  for (let i = lo; i < sorted.length && sorted[i]!.startsWith(prefix); i++) out.push(sorted[i]!)
  return out
}

/**
 * Which of `rels` (root-relative) the committed `.gitignore` files ignore: a
 * path no glob over git's files can key. What it decides lands in the
 * committed lock, so `.git/info/exclude` and `core.excludesFile`, which
 * differ by machine, are left out: git runs over an empty git dir of its
 * own (no info/exclude), with `core.excludesFile` blank, against this work
 * tree. `--no-index`: callers ask only of untracked paths. Empty outside a
 * repo or without git.
 */
export async function gitIgnored(root: string, rels: readonly string[]): Promise<Set<string>> {
  if (rels.length === 0) return new Set()
  const top = await workTree(root)
  if (top === null) return new Set()
  const gitDir = await mkdtemp(path.join(tmpdir(), 'vx-migrate-ignore-'))
  try {
    await Promise.all([
      writeFile(path.join(gitDir, 'HEAD'), 'ref: refs/heads/main\n'),
      mkdir(path.join(gitDir, 'objects')),
      mkdir(path.join(gitDir, 'refs')),
    ])
    const p = Bun.spawn(
      [
        'git',
        `--git-dir=${gitDir}`,
        `--work-tree=${top}`,
        '-c',
        'core.excludesFile=',
        'check-ignore',
        '--no-index',
        '--stdin',
        '-z',
      ],
      {
        cwd: root,
        stdin: new TextEncoder().encode(rels.map((r) => `${r}\0`).join('')),
        stdout: 'pipe',
        stderr: 'ignore',
      },
    )
    const out = await new Response(p.stdout).text()
    // 1: none ignored; anything else past 0 is no answer.
    if ((await p.exited) !== 0) return new Set()
    return new Set(out.split('\0').filter((f) => f !== ''))
  } catch {
    return new Set()
  } finally {
    await rm(gitDir, { recursive: true, force: true })
  }
}

/** The nearest directory at or above `dir` holding `.git`; null outside a repo. */
async function workTree(dir: string): Promise<string | null> {
  for (let at = path.resolve(dir); ;) {
    if ((await lstat(path.join(at, '.git')).catch(() => null)) !== null) return at
    const up = path.dirname(at)
    if (up === at) return null
    at = up
  }
}

/**
 * What a project's tracked files are: their extensions (lower case, no
 * dot), directory names at any depth, and top-level entry names.
 */
export interface TrackedKinds {
  readonly exts: ReadonlySet<string>
  readonly dirs: ReadonlySet<string>
  readonly tops: ReadonlySet<string>
  /** The files themselves, project-relative. */
  readonly files: readonly string[]
}

/**
 * Per project directory (root-relative, `.` or empty for the root), the
 * kinds of the files git tracks under it at any depth: what a
 * wildcard-first output glob may not claim (`wildcardOutput`).
 */
export function trackedKinds(tracked: readonly string[]): (rel: string) => TrackedKinds {
  const memo = new Map<string, TrackedKinds>()
  return (rel) => {
    let kinds = memo.get(rel)
    if (kinds === undefined) {
      const exts = new Set<string>()
      const dirs = new Set<string>()
      const tops = new Set<string>()
      const files: string[] = []
      const all = rel === '' || rel === '.'
      for (const f of filesUnder(tracked, rel)) {
        const own = all ? f : f.slice(rel.length + 1)
        files.push(own)
        const ext = path.posix.extname(own)
        if (ext !== '') exts.add(ext.slice(1).toLowerCase())
        const segs = own.split('/')
        tops.add(segs[0]!)
        for (let i = 0; i < segs.length - 1; i++) dirs.add(segs[i]!)
      }
      memo.set(rel, (kinds = { exts, dirs, tops, files }))
    }
    return kinds
  }
}

/**
 * What moves when the tracked set can: the HEAD reflog's size (a commit, a
 * checkout, a pull appends to it), HEAD itself, and the index's size and
 * mtime (`git add`, `git rm`). Stats and a small read, so a kept mapping
 * stays a hit between them; a run does not write the index. Without the
 * index, a file `git add`ed under an output and not yet committed left a
 * reader that its `!` hides cached by the kept mapping. Under
 * reftable storage HEAD reads `ref: refs/heads/.invalid` and no reflog file
 * exists, so the ref stack's table list stands for both: every ref update
 * names a new table in it.
 */
export async function headStamp(root: string): Promise<string> {
  for (let dir = root; ;) {
    const dotGit = path.join(dir, '.git')
    const st = await lstat(dotGit).catch(() => null)
    if (st !== null) {
      let gitDir = dotGit
      if (st.isFile()) {
        const m = /^gitdir: (.*)$/m.exec(await readFile(dotGit, 'utf8').catch(() => ''))
        if (m !== null) gitDir = path.resolve(dir, m[1]!.trim())
      }
      const [head, log, index, common] = await Promise.all([
        readFile(path.join(gitDir, 'HEAD'), 'utf8').catch(() => ''),
        lstat(path.join(gitDir, 'logs', 'HEAD')).catch(() => null),
        lstat(path.join(gitDir, 'index')).catch(() => null),
        // A worktree's own stack holds its HEAD; the common one, its branches.
        readFile(path.join(gitDir, 'commondir'), 'utf8').catch(() => null),
      ])
      const tables = await Promise.all(
        [gitDir, ...(common === null ? [] : [path.resolve(gitDir, common.trim())])].map((d) =>
          readFile(path.join(d, 'reftable', 'tables.list'), 'utf8').catch(() => ''),
        ),
      )
      return `${head.trim()}\0${log?.size ?? ''}\0${index?.size ?? ''}\0${index?.mtimeMs ?? ''}\0${tables.join('\0')}`
    }
    const up = path.dirname(dir)
    if (up === dir) return 'no-git'
    dir = up
  }
}

/** A glob's leading literal segments: every path it can match starts there. */
function literalPrefix(glob: string): string {
  const out: string[] = []
  for (const seg of glob.replace(/^(\.\/)+/, '').split('/')) {
    if (/[*?[\]{}()!]/.test(seg)) break
    out.push(seg)
  }
  return out.join('/')
}

/**
 * The tracked `files` (relative to the same base as `globs`) the positive
 * globs cover, even one the globs' own `!` takes back: a reader's take-back
 * is of the positives alone (`excludeSiblingOutputs`), so its `!*\/**`
 * beside a `*\/**` minus `!src/**` output still hid src.
 */
function coveredTracked(globs: readonly string[], files: readonly string[]): string[] {
  const hit = new Set<string>()
  for (const g of globs) {
    if (g.startsWith('!')) continue
    const prefix = literalPrefix(g)
    for (const f of files) {
      if (prefix !== '' && f !== prefix && !f.startsWith(`${prefix}/`)) continue
      if (outputCovers(g, f)) hit.add(f)
    }
  }
  return [...hit].sort()
}

/** The first of `files` a `!` entry of `globs` takes back though a positive one reads it. */
function hidden(globs: unknown, files: readonly string[]): string | undefined {
  if (!Array.isArray(globs) || files.length === 0) return undefined
  const strings = globs.filter((g): g is string => typeof g === 'string')
  const negative = strings.filter((g) => g.startsWith('!')).map((g) => g.slice(1))
  if (negative.length === 0) return undefined
  const positive = strings.filter((g) => !g.startsWith('!'))
  return files.find(
    (f) => negative.some((n) => outputCovers(n, f)) && positive.some((g) => outputCovers(g, f)),
  )
}

/** `globs` without the `!` entries in `backs` that take back one of `files`. */
function unhidden(
  globs: readonly unknown[],
  backs: ReadonlySet<string>,
  files: readonly string[],
): unknown[] {
  return globs.filter(
    (g) =>
      !(
        typeof g === 'string' &&
        g.startsWith('!') &&
        backs.has(g.slice(1)) &&
        files.some((f) => outputCovers(g.slice(1), f))
      ),
  )
}

const positives = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((g): g is string => typeof g === 'string' && !g.startsWith('!')) : []

interface Outputs {
  files?: unknown
  workspaceFiles?: unknown
}

/** The tasks of `project` whose `dependsOn` reaches `writer` within it. */
function runsAfter<
  T extends { readonly name: string; readonly task: Record<string, unknown> | null },
>(project: { readonly name: string; readonly tasks: readonly T[] }, writer: T): Set<T> {
  const byName = new Map(project.tasks.map((t) => [t.name, t]))
  const deps = (t: T): T[] => {
    const raw = t.task?.['dependsOn']
    if (!Array.isArray(raw)) return []
    const out: T[] = []
    for (const d of raw) {
      if (typeof d !== 'string' || d.startsWith('^')) continue
      const name = d.startsWith(`${project.name}#`) ? d.slice(project.name.length + 1) : d
      const hit = name.includes('#') ? undefined : byName.get(name)
      if (hit !== undefined) out.push(hit)
    }
    return out
  }
  const after = new Set<T>()
  for (const t of project.tasks) {
    const seen = new Set<T>()
    const stack = deps(t)
    while (stack.length > 0) {
      const d = stack.pop()!
      if (d === writer) {
        after.add(t)
        break
      }
      if (seen.has(d)) continue
      seen.add(d)
      stack.push(...deps(d))
    }
  }
  return after
}

/**
 * Fit a mapped task's outputs to the committed files they cover, in place, and
 * return one `[pkg#task, todo]` per task this leaves uncached. Core never
 * cleans a committed file, so the outputs keep them; what is left is the
 * readers' `!` that hides one. `tracked` is root-relative.
 */
export function spareTrackedOutputs(
  root: string,
  projects: readonly {
    readonly name: string
    readonly dir: string
    readonly tasks: readonly {
      readonly name: string
      readonly task: Record<string, unknown> | null
    }[]
  }[],
  tracked: readonly string[],
): [string, string][] {
  // Loaded here, on a remap only: a kept mapping's run never reads it.
  const { isKeyedGroup, unkey } = require('./shared-outputs.js') as typeof SharedOutputs
  takeBackLinksOut(root, projects, tracked)
  const todos: [string, string][] = []
  for (const p of projects) {
    const rel = relPosix(root, p.dir)
    const own = rel === '' ? tracked : filesUnder(tracked, rel).map((f) => f.slice(rel.length + 1))
    for (const t of p.tasks) {
      const outputs = t.task?.['outputs'] as Outputs | undefined
      if (outputs === undefined) continue
      const hits: [key: 'files' | 'workspaceFiles', hit: string[]][] = []
      for (const [key, base] of [
        ['files', own],
        ['workspaceFiles', tracked],
      ] as const) {
        const globs = outputs[key]
        if (!Array.isArray(globs) || globs.length === 0) continue
        const strings = globs.filter((g): g is string => typeof g === 'string')
        const hit = coveredTracked(strings, base)
        if (hit.length > 0) hits.push([key, hit])
      }
      if (hits.length === 0) continue
      // A committed file under these outputs is still a source, and the `!`
      // entry `excludeSiblingOutputs` gave a reader over the whole output hides
      // it from that reader's key: such a reader runs uncached.
      const local = hits.flatMap(([key, hit]) => (key === 'files' ? hit : []))
      const rooted = hits.flatMap(([key, hit]) =>
        key === 'files' ? hit.map((f) => (rel === '' ? f : `${rel}/${f}`)) : hit,
      )
      // The `!` entries the sibling passes gave readers for these outputs.
      const ownOut = positives(outputs.files)
      const fileBacks = new Set(ownOut)
      const wsBacks = new Set([
        ...positives(outputs.workspaceFiles),
        ...ownOut.map((g) => {
          const bare = g.replace(/^(\.\/)+/, '')
          return rel === '' ? bare : `${rel}/${bare}`
        }),
      ])
      // A reader that runs after the writer keeps its `!` and its cache: its
      // key folds the writer's, and core refuses a key that reads the
      // outputs of a task it folds (tldraw's build after build-api's
      // committed api-report.api.md: `vx lock` refused 17 packages).
      const after = runsAfter(p, t)
      for (const q of projects) {
        for (const r of q.tasks) {
          if (r === t || (q === p && after.has(r))) continue
          const inputs = r.task?.['inputs'] as Outputs | undefined
          if (inputs === undefined) continue
          const f =
            (q === p ? hidden(inputs.files, local) : undefined) ??
            hidden(inputs.workspaceFiles, rooted)
          if (f === undefined) continue
          if (isKeyedGroup(r)) {
            // Its key reads the committed files, as Nx hashes them. Only the
            // take-backs of this output go, never a `!` the input declares.
            if (q === p && Array.isArray(inputs.files))
              inputs.files = unhidden(inputs.files, fileBacks, local)
            if (Array.isArray(inputs.workspaceFiles))
              inputs.workspaceFiles = unhidden(inputs.workspaceFiles, wsBacks, rooted)
            continue
          }
          unkey(r.task!)
          todos.push([
            `${q.name}#${r.name}`,
            // Its own package's writer by task name alone: one reason per
            // workspace, not per package (honojs/middleware: 45 lines that
            // differed only by the package's name).
            `reads the committed ${f}, which its inputs take back with ` +
              `${q === p ? `its own ${t.name}` : `${p.name}#${t.name}`}'s ` +
              'outputs — task runs uncached; declare its inputs in a vx.config to cache it',
          ])
        }
      }
    }
  }
  return todos
}

/**
 * A committed link in a project to a committed file outside it (TanStack
 * Query's `root.oxlint.config.ts -> ../../oxlint.config.ts`): Turbo and Nx
 * key the link, and a `**` input took it in, which core refuses for a
 * target in another project (an edit there would replay a stale hit). Each
 * input glob over it takes the link back and keys the target as a
 * workspace file, what the refusal asks a user to write. A project with
 * no build gets the default build's no-op written out the same way. A
 * directory target is left to that refusal: it may hold another project's
 * outputs.
 */
function takeBackLinksOut(
  root: string,
  projects: Parameters<typeof spareTrackedOutputs>[1],
  tracked: readonly string[],
): void {
  const links = linksMemo.get(tracked)
  if (links === undefined || links.length === 0) return
  const files = new Set(tracked)
  const rootReal = realOr(root)
  for (const p of projects) {
    const rel = relPosix(root, p.dir)
    // The root project's links stay its own: every path is under it.
    if (rel === '') continue
    const ownReal = realOr(p.dir)
    const out: [local: string, target: string][] = []
    for (const link of filesUnder(links, rel)) {
      const real = realOr(path.join(root, link))
      if (!within(rootReal, real) || within(ownReal, real)) continue
      const target = relPosix(rootReal, real)
      if (!files.has(target)) continue
      try {
        if (!statSync(real).isFile()) continue
      } catch {
        continue
      }
      const local = link.slice(rel.length + 1)
      out.push([local, target])
      for (const t of p.tasks) {
        const inputs = t.task?.['inputs'] as Outputs | undefined
        if (inputs === undefined || !Array.isArray(inputs.files)) continue
        const globs = inputs.files.filter((g): g is string => typeof g === 'string')
        const pos = globs.filter((g) => !g.startsWith('!'))
        const neg = globs.filter((g) => g.startsWith('!')).map((g) => g.slice(1))
        if (!pos.some(names(local)) || neg.some(names(local))) continue
        // The link named by itself goes, not taken back: `vx lock` refuses a
        // `!` that cancels a named file.
        const bare = (g: unknown) => typeof g === 'string' && g.replace(/^(\.\/)+/, '') === local
        const kept = inputs.files.filter((g) => !bare(g))
        inputs.files = pos.some((g) => !bare(g) && names(local)(g)) ? [...kept, `!${local}`] : kept
        const ws = Array.isArray(inputs.workspaceFiles) ? inputs.workspaceFiles : []
        if (!ws.includes(target)) inputs.workspaceFiles = [...ws, target]
      }
    }
    // With no build, core's default one keys `**` and would refuse the link:
    // the same no-op, written with the link taken back.
    // A `task: null` build keeps its todo, and core's refusal names the fix.
    if (out.length === 0 || p.tasks.some((t) => t.name === 'build')) continue
    ;(p.tasks as { name: string; task: Record<string, unknown> | null; todos: string[] }[]).push({
      name: 'build',
      task: {
        dependsOn: ['^build'],
        inputs: {
          files: ['**', ...out.map(([local]) => `!${local}`)],
          workspaceFiles: [...new Set(out.map(([, target]) => target))],
        },
      },
      todos: [],
    })
  }
}

function realOr(p: string): string {
  try {
    return realpathSync(p)
  } catch {
    return p
  }
}

const within = (dir: string, p: string): boolean => p === dir || p.startsWith(dir + path.sep)

/** Whether glob `g` (project-relative) names `rel`: a match, or a literal folder over it. */
const names =
  (rel: string) =>
  (g: string): boolean => {
    const bare = g.replace(/^(\.\/)+/, '')
    return (
      new Bun.Glob(bare).match(rel) ||
      (!/[*?[{]/.test(bare) && (rel === bare || rel.startsWith(`${bare.replace(/\/$/, '')}/`)))
    )
  }

/** `spareTrackedOutputs` over a migration plan's projects, each TODO on its task. */
export function spareTrackedTodos(
  root: string,
  projects: readonly {
    readonly name: string
    readonly dir: string
    readonly tasks: readonly {
      readonly name: string
      readonly task: Record<string, unknown> | null
      readonly todos: string[]
    }[]
  }[],
  tracked: readonly string[] | null,
): void {
  if (tracked === null) return
  for (const [id, todo] of spareTrackedOutputs(root, projects, tracked)) {
    const at = id.lastIndexOf('#')
    const p = projects.find((x) => x.name === id.slice(0, at))
    p?.tasks.find((t) => t.name === id.slice(at + 1))?.todos.push(todo)
  }
}
