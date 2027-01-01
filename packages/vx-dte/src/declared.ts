// What a task's globs name in this checkout, committed links followed: which
// uncached task's files a dependant may read, and which files it made.

import { readlinkSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { restorableOutput } from '@vzn/vx'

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

/** The links in what `git ls-files -s -z` printed. */
const linksListed = (listed: string): string[] =>
  listed
    .split('\0')
    .filter((line) => line.startsWith('120000 '))
    .map((line) => line.slice(line.indexOf('\t') + 1))

export const filesOf = (d: {
  readonly files?: readonly string[] | undefined
  readonly workspaceFiles?: readonly string[] | undefined
}): { files: string[]; workspaceFiles: string[] } => ({
  files: [...(d.files ?? [])],
  workspaceFiles: [...(d.workspaceFiles ?? [])],
})

/** The folders of `glob` before its first wildcard, or all of it: '' for none, and for a negated one. */
function fixedHead(glob: string): string {
  if (glob.startsWith('!')) return ''
  const at = glob.search(/[*?[\]{}\\]/)
  const head = at === -1 ? glob : glob.slice(0, glob.lastIndexOf('/', at) + 1)
  return path.posix.normalize(head).replace(/^\.$/, '').replace(/\/$/, '')
}

/**
 * `names`, a file below a link the outputs are declared through (`dist/**`,
 * `dist -> build`) told by where it lies too: git and a key list it there.
 */
export function namesPastLinks(
  root: string,
  project: string,
  outputs: { readonly files: readonly string[]; readonly workspaceFiles: readonly string[] },
): (file: string) => boolean {
  const named = names(project, outputs)
  const realRoot = realOf(root)
  /** Where each folder globs start in lies, and as it is declared. */
  const linked = new Map<string, string>()
  for (const [dir, globs] of [
    [project, outputs.files],
    ['', outputs.workspaceFiles],
  ] as const)
    for (const g of globs) {
      const head = fixedHead(g)
      if (head === '' || realRoot === undefined) continue
      const spelled = path.posix.join(dir, head)
      const real = realOf(path.join(root, spelled))
      if (real === undefined || real === path.join(realRoot, spelled)) continue
      const lies = path.relative(realRoot, real)
      if (lies !== '' && !lies.startsWith('..')) linked.set(lies, spelled)
    }
  return (file) =>
    named(file) ||
    [...linked].some(
      ([lies, spelled]) =>
        (file === lies || file.startsWith(`${lies}/`)) && named(spelled + file.slice(lies.length)),
    )
}

export const realOf = (p: string): string | undefined => {
  try {
    return realpathSync(p)
  } catch {
    // quiet: a path that will not resolve names no tracked file
    return undefined
  }
}

/** Whether declared outputs name `file` (workspace-relative), as `outputFiles` would find it. */
export function names(
  project: string,
  outputs: { readonly files: readonly string[]; readonly workspaceFiles: readonly string[] },
): (file: string) => boolean {
  const inProject =
    outputs.files.length === 0 ? () => false : restorableOutput(outputs.files, 'project')
  const inRoot =
    outputs.workspaceFiles.length === 0
      ? () => false
      : restorableOutput(outputs.workspaceFiles, 'workspace')
  const prefix = project === '' ? '' : `${project}/`
  return (file) => inRoot(file) || (file.startsWith(prefix) && inProject(file.slice(prefix.length)))
}
