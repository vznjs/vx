// Which files of the checkout an order's key may fold (`RunOrder.keyedBy`),
// by core's own rule for a task's inputs.

import { readlinkSync, realpathSync } from 'node:fs'
import path from 'node:path'
import type { TaskNode, WorkerRuntime } from '@vzn/vx'
import type { KeyedFiles, RunOrder } from './messages.js'

type Order = Pick<RunOrder, 'keyedBy' | 'project' | 'nested'>
type Config = Pick<KeyedFiles, 'inputs' | 'outputs'>
/** `files`: what it names of the commit, by project. */
type Declaration = { readonly config: Config; readonly files: Map<string, Promise<string[]>> }

/** What git says of a file. */
export type Git = 'tracked' | 'untracked' | 'ignored'

export interface DeclaredFiles {
  /** Whether a task of `k` names `file` as an input. */
  by(k: KeyedFiles, file: string, git: Git): boolean
  /** Whether any task under `m`'s key does. */
  input(m: Order, file: string, git: Git): boolean
  /** `file` as `m`'s key may name it: itself, or behind a committed link the path through it. */
  named(m: Order, file: string): Promise<string | undefined>
  /** The commit's files outside `m`'s own project that its key may fold. */
  committed(m: Order): Promise<string[]>
  /** The projects of the tasks under `m`'s key, its own aside. */
  projects(m: Order): string[]
}

/** Links followed for one declaration: a link to a folder above itself has no end. */
const LINKED_MAX = 1000

/** Whether `k` names files outside its projects. */
const isWide = (k: KeyedFiles): boolean =>
  k.inputs.workspaceFiles.length + (k.outputs?.workspaceFiles.length ?? 0) > 0

const under = (file: string, dir: string): boolean => dir === '' || file.startsWith(`${dir}/`)

export function declaredFiles(
  root: string,
  tracked: ReadonlySet<string>,
  rt: Pick<WorkerRuntime, 'declares'>,
): DeclaredFiles {
  // One object for each declaration: every order brings its own copy.
  const configs = new Map<string, Declaration>()
  const known = new WeakMap<KeyedFiles, Declaration>()
  const of = (k: KeyedFiles): Declaration => {
    let c = known.get(k)
    if (c !== undefined) return c
    const config: Config = {
      inputs: k.inputs,
      ...(k.outputs === undefined ? {} : { outputs: k.outputs }),
    }
    const as = JSON.stringify(config)
    c = configs.get(as)
    if (c === undefined) configs.set(as, (c = { config, files: new Map() }))
    known.set(k, c)
    return c
  }

  let sorted: string[] | undefined
  /** The commit's files under folder `dir`. */
  const committedAt = (dir: string): readonly string[] => {
    const all = (sorted ??= [...tracked].sort())
    if (dir === '') return all
    const from = first(all, `${dir}/`)
    // `0` comes right after `/`.
    return all.slice(from, first(all, `${dir}0`))
  }

  let read: Promise<ReadonlyMap<string, string>> | undefined
  const links = (): Promise<ReadonlyMap<string, string>> => (read ??= linksOf(root))

  const by = (k: KeyedFiles, file: string, git: Git): boolean => {
    // A glob names no ignored file, and one of the declarations it stands for may (`gen/v`).
    if (k.any === true && git === 'ignored') return k.projects.some((p) => under(file, p))
    const { config } = of(k)
    const wide = isWide(k)
    return k.projects.some(
      (p) =>
        (wide || under(file, p)) &&
        rt.declares(p, config, file, git === 'ignored' ? git : git === 'untracked'),
    )
  }

  /** The commit's files under `dir` that `config` names in `project`, links followed. */
  const named = async (config: Config, project: string, dir: string): Promise<string[]> => {
    const out = new Set<string>()
    const led = await links()
    const seen = new Set<string>()
    const add = (at: string, as: string): void => {
      if (seen.has(as)) return
      seen.add(as)
      for (const f of committedAt(at)) {
        const alias = at === as ? f : `${as}${f.slice(at.length)}`
        const to = led.get(f)
        if (to !== undefined && !tracked.has(to)) {
          if (seen.size < LINKED_MAX) add(to, alias)
        } else if (rt.declares(project, config, alias, false)) out.add(to ?? f)
      }
    }
    add(dir, dir)
    return [...out]
  }

  const input = (m: Order, file: string, git: Git): boolean =>
    m.keyedBy === undefined || m.keyedBy.some((k) => by(k, file, git))

  return {
    by,
    input,
    async named(m, file) {
      if (input(m, file, 'tracked')) return file
      const led = await links()
      if (led.size === 0) return undefined
      const seen = new Set([file])
      for (const f of seen)
        for (const [at, to] of led)
          if (f === to || under(f, to)) {
            const alias = `${at}${f.slice(to.length)}`
            if (input(m, alias, 'tracked')) return alias
            // Not known to be in no key.
            if (seen.size >= LINKED_MAX) return file
            seen.add(alias)
          }
      return undefined
    },
    async committed(m) {
      const out = new Set<string>()
      for (const k of m.keyedBy ?? []) {
        const { config, files } = of(k)
        const listed = async (at: string, list: () => Promise<string[]>): Promise<void> => {
          let l = files.get(at)
          if (l === undefined) files.set(at, (l = list()))
          for (const f of await l)
            if (!under(f, m.project) || m.nested.some((n) => under(f, n))) out.add(f)
        }
        for (const p of k.projects) await listed(p, () => named(config, p, p))
        // The whole checkout once for a declaration, not once for each project.
        if (isWide(k)) await listed('*', () => named(config, k.projects[0]!, ''))
      }
      return [...out]
    },
    projects: (m) => [
      ...new Set((m.keyedBy ?? []).flatMap((k) => k.projects).filter((p) => p !== m.project)),
    ],
  }
}

/** Where `at` is or would be in sorted `all`. */
function first(all: readonly string[], at: string): number {
  let lo = 0
  let hi = all.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (all[mid]! < at) lo = mid + 1
    else hi = mid
  }
  return lo
}

/** The committed links under `root`, relative to it. */
export async function committedLinks(root: string): Promise<string[]> {
  const p = Bun.spawn(['git', 'ls-files', '-s', '-z'], {
    cwd: root,
    stdin: 'ignore',
    stderr: 'ignore',
  })
  const [listed, exit] = await Promise.all([new Response(p.stdout).text(), p.exited])
  if (exit !== 0) throw new Error(`git ls-files exited ${exit}: the links it tracks are not known`)
  return linksListed(listed)
}

/** The links in what `git ls-files -s -z` printed. */
const linksListed = (listed: string): string[] =>
  listed
    .split('\0')
    .filter((line) => line.startsWith('120000 '))
    .map((line) => line.slice(line.indexOf('\t') + 1))

/** The committed links under `root` and what each leads to, both relative to it; none that leaves it. */
async function linksOf(root: string): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  const real = realpathSync(root)
  for (const at of await committedLinks(root))
    try {
      const to = path.relative(real, realpathSync(path.join(root, at)))
      if (to !== '' && !to.startsWith('..')) out.set(at, to)
    } catch {
      // quiet: a link to nothing leads to no file
    }
  return out
}

/** A task's declared files, `as` naming the same declaration alike in every project. */
export interface TaskFiles {
  readonly project: string
  readonly as: string
  readonly files: Omit<KeyedFiles, 'projects'>
}

/** Past this many characters of declarations an order names their projects whole: it has to fit a frame. */
const DECLARED_MAX = 64 * 1024

/** Every file there is: what an order that names none means. */
export const ANY: KeyedFiles[] = [
  { projects: [''], inputs: { files: ['**/*'], workspaceFiles: [] } },
]

/** Each declaration of `all` once, with its projects; undefined for any file at all. */
export function grouped(all: readonly TaskFiles[]): KeyedFiles[] | undefined {
  const by = new Map<string, { files: TaskFiles['files']; projects: Set<string> }>()
  let long = 0
  for (const d of all) {
    const same = by.get(d.as)
    if (same !== undefined) same.projects.add(d.project)
    else {
      by.set(d.as, { files: d.files, projects: new Set([d.project]) })
      long += d.as.length
    }
  }
  if (long <= DECLARED_MAX)
    return [...by.values()].map(({ files, projects }) => ({ ...files, projects: [...projects] }))
  const wide = (f: KeyedFiles['outputs']): boolean => (f?.workspaceFiles.length ?? 0) > 0
  if (all.some((d) => wide(d.files.inputs) || wide(d.files.outputs))) return undefined
  return [
    {
      projects: [...new Set(all.map((d) => d.project))],
      inputs: { files: ['**/*'], workspaceFiles: [] },
      any: true,
    },
  ]
}

/** Whether one folder is the other or holds it; '' is the root. */
const meet = (a: string, b: string): boolean =>
  a === b || a === '' || b === '' || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)

type Declares = { readonly project: string } & Parameters<typeof filesOf>[0]

/** Whether files the globs of `a` name may be ones `b` names, committed links in `root` followed. */
export function mayMeet(root: string, a: Declares, b: Declares): boolean {
  const links = linksIn(root)
  const heads = (d: Declares): string[] => {
    const { files, workspaceFiles } = filesOf(d)
    const own = files.filter((g) => !g.startsWith('!'))
    const wide = workspaceFiles.filter((g) => !g.startsWith('!'))
    return [
      ...own.map((g) => path.posix.join(d.project, fixedHead(g)).replace(/^\.$/, '')),
      ...wide.map(fixedHead),
    ].flatMap((h) => {
      const at = liesAt(root, h)
      // A glob walks into the links below its folder too.
      return [at, ...links.filter((l) => meet(at, l)).map((l) => liesAt(root, l))]
    })
  }
  const theirs = heads(b)
  return heads(a).some((x) => theirs.some((y) => meet(x, y)))
}

/** The committed links under `root`, asked once a process for each. */
const linksIn = (root: string): readonly string[] => {
  let had = linksOfRoot.get(root)
  if (had === undefined) {
    const r = Bun.spawnSync(['git', 'ls-files', '-s', '-z'], { cwd: root, stderr: 'ignore' })
    linksOfRoot.set(root, (had = linksListed(r.stdout.toString())))
  }
  return had
}
const linksOfRoot = new Map<string, readonly string[]>()

/** Where `at` lies past the links on its way, there yet or not (`realpath` needs it there); '' where unknown. */
function liesAt(root: string, at: string): string {
  let done = ''
  const rest = at.split('/').reverse()
  for (let hops = 0; rest.length > 0;) {
    const next = path.posix.join(done, rest.pop()!)
    let link: string
    try {
      link = readlinkSync(path.join(root, next))
    } catch {
      // quiet: no link, or nothing there yet: it lies where it says
      done = next
      continue
    }
    const to = path.relative(root, path.resolve(root, path.dirname(next), link))
    // Out of the root it may come back in, and a loop has no end: any file.
    if (to.startsWith('..') || ++hops > 40) return ''
    rest.push(...to.split('/').reverse())
    done = ''
  }
  return done === '.' ? '' : done
}

/** Whether a file of `outputs`, declared in `project`, may be one that `d` names. */
export function mayRead(
  d: TaskFiles,
  project: string,
  outputs: { readonly files: readonly string[]; readonly workspaceFiles: readonly string[] },
): boolean {
  if (d.files.inputs.workspaceFiles.length > 0) return true
  // The folder a glob starts from: before its first wildcard.
  const head = (g: string): string => {
    const cut = g.search(/[*?[{\\]/)
    return cut === -1 ? g : g.slice(0, Math.max(0, g.lastIndexOf('/', cut)))
  }
  return (
    (outputs.files.length > 0 && meet(project, d.project)) ||
    outputs.workspaceFiles.some((g) => !g.startsWith('!') && meet(head(g), d.project))
  )
}

export const filesOf = (d: {
  readonly files?: readonly string[] | undefined
  readonly workspaceFiles?: readonly string[] | undefined
}): { files: string[]; workspaceFiles: string[] } => ({
  files: [...(d.files ?? [])],
  workspaceFiles: [...(d.workspaceFiles ?? [])],
})

/**
 * What a cached task's key may hold though git ignores it: its inputs, when
 * one names a file or a folder outright (`gen/v`, `gen/**`).
 */
export function outright(node: TaskNode | undefined): { named?: ReturnType<typeof filesOf> } {
  if (node?.config.cache !== true) return {}
  const named = filesOf(node.config.inputs ?? {})
  return [...named.files, ...named.workspaceFiles].some((g) => fixedHead(g) !== '') ? { named } : {}
}

/** The folders of `glob` before its first wildcard, or all of it: '' for none, and for a negated one. */
export function fixedHead(glob: string): string {
  if (glob.startsWith('!')) return ''
  const at = glob.search(/[*?[\]{}\\]/)
  const head = at === -1 ? glob : glob.slice(0, glob.lastIndexOf('/', at) + 1)
  return path.posix.normalize(head).replace(/^\.$/, '').replace(/\/$/, '')
}
