// A symlinked input adds the real files behind it to the task's list: a file
// itself, a folder every file beneath, tracked or not, and each further link on
// the way. From there on vx knows only real files: the key, the re-check, the
// save sweep and `vx why` treat them as any input. The link stays an input of
// its own, the blob of its target STRING (file-hashes.ts), so a retarget to
// equal bytes moves the key. `--affected` (workspace/affected.ts) and
// `vx watch` (cli/watch.ts) read the same targets.
//
// Never into another project (principle 6), from a link in the task's own
// project. Followed, `b/src/a -> ../../a` keyed a's gitignored dist, so a's
// restore between b's up-front key and its run re-keyed b, which was never
// saved. With a `dependsOn` path to that project the link keys its target
// string alone, and what b reads there reaches its key as that project's
// input keys; with none it is refused (`VX_E_NESTED_INPUT`), as a glob into
// another project is. A link among `inputs.workspaceFiles` has no boundary.

import { existsSync, lstatSync, readdirSync, readlinkSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import {
  anyTaskGlob,
  asTrees,
  braceAlternatives,
  isLiteralPattern,
  normalizeGlob,
  outputExcluded,
  outputMatcher,
  takenElsewhere,
  relPosix,
  splitNegations,
  staticPrefix,
  taskGlobOf,
  UserError,
} from '../util/index.js'
import type { AnyMove } from './inputs.js'
import { FILE_HASH_RACY_MS, racyWindowMs } from '../memo/index.js'
import { realOr } from './output-links.js'

/**
 * Directories a linked directory's walk never enters, as Nx's walker never
 * does (its HARDCODED_IGNORE_PATTERNS): a link to a workspace would
 * otherwise key the cache each run writes.
 */
const SKIPPED = ['.git', 'node_modules', '.vx/cache', '.yarn/cache']
const skipped = (rel: string): boolean => SKIPPED.some((s) => rel === s || rel.endsWith(`/${s}`))

/** A project as a link's boundary names it. */
interface ProjectAt {
  readonly name: string
  readonly dir: string
}

/** What a run tells the boundary: its projects, and its tasks by id. */
interface RunBounds {
  readonly projects: readonly ProjectAt[]
  readonly task: (id: string) =>
    | {
        readonly projectDir: string
        readonly deps: readonly string[]
        /** Every `dependsOn` edge, folded or not: only to name a cut one. */
        readonly order: readonly string[]
        /** The `build` core gave a project that declares none: its user wrote no inputs to edit. */
        readonly defaultBuild: boolean
        readonly config: {
          readonly inputs?: {
            readonly files: readonly string[]
            readonly workspaceFiles?: readonly string[]
          }
          readonly outputs?: {
            readonly files: readonly string[]
            readonly workspaceFiles?: readonly string[]
          }
        }
      }
    | undefined
  /** Made real, deepest first, at the first link: links are rare. */
  real?: ProjectAt[]
  /** Each task's project made real once: every link asks it of every task its own folds. */
  readonly dirs: Map<string, string>
  readonly reach: Map<string, ReadonlyMap<string, readonly Declared[]>>
  readonly outs: Map<string, readonly OutputList[]>
  /** While the up-front keys are taken (`readLinksOnce`): each folder behind a link, by real path. */
  reads?: Map<string, Folder>
}

/** One reached task's declared files, relative to its project, or to the root (`AT_ROOT`). */
interface Declared {
  readonly task: string
  readonly field: 'inputs.files' | 'outputs.files' | 'outputs.workspaceFiles'
  readonly files: readonly string[]
}

/** Where `reachOf` keeps the `outputs.workspaceFiles` lists: no project's folder. */
const AT_ROOT = ''

const boundsByRoot = new Map<string, RunBounds>()

/**
 * Set as a run builds its graph: each project, and each task's `projectDir`
 * and the `deps` its key folds, so a link input knows its task's project and
 * the projects those reach. Nothing is resolved until a link input asks.
 */
export function setLinkBounds(
  workspaceRoot: string,
  projects: readonly ProjectAt[],
  task: RunBounds['task'],
): void {
  boundsByRoot.set(workspaceRoot, {
    projects,
    task,
    dirs: new Map(),
    reach: new Map(),
    outs: new Map(),
  })
}

/**
 * Until the returned function is called, a key reads a folder or file behind
 * links once for the workspace: 400 packages linking one folder of 2,000
 * files read it 400 times. Only
 * for keys taken before anything of the run writes.
 */
export function readLinksOnce(workspaceRoot: string): () => void {
  const run = boundsByRoot.get(workspaceRoot)
  if (run === undefined) return () => {}
  const reads = new Map<string, Folder>()
  run.reads = reads
  return () => {
    if (run.reads === reads) delete run.reads
  }
}

function realDir(run: RunBounds, dir: string): string {
  let real = run.dirs.get(dir)
  if (real === undefined) run.dirs.set(dir, (real = realOr(dir)))
  return real
}

const within = (dir: string, p: string, sep: string = path.sep): boolean =>
  p === dir || p.startsWith(dir + sep)

/** One task's `outputs.files`, compiled once a run. */
interface OutputList {
  readonly matches: (rel: string) => boolean
  readonly trees: (rel: string) => boolean
  readonly positive: readonly string[]
  readonly negative: readonly string[]
}

/** The task a link input belongs to, when the link lies in the task's own project. */
interface LinkBounds {
  readonly root: string
  readonly link: string
  readonly taskId: string
  readonly own: string
  readonly run: RunBounds
  readonly projects: readonly ProjectAt[]
  /** Only `inputs.workspaceFiles` names it: no project boundary, own outputs still apply. */
  readonly anywhere: boolean
}

function boundsOf(
  link: string,
  taskId: string | undefined,
  /** A link outside its task's project gets bounds too, `anywhere`: for its own outputs only. */
  outside = false,
): LinkBounds | undefined {
  if (taskId === undefined || boundsByRoot.size === 0) return undefined
  const at = realOr(path.dirname(link))
  for (const [root, run] of boundsByRoot) {
    if (!within(realOr(root), at)) continue
    const node = run.task(taskId)
    if (node === undefined) return undefined
    const own = realDir(run, node.projectDir)
    // Outside its project: an `inputs.workspaceFiles` link, which has no boundary.
    if (!within(own, at)) {
      if (!outside) return undefined
      return { root, link, taskId, own, run, projects: realProjects(run), anywhere: true }
    }
    // Inside it, one only `inputs.workspaceFiles` names is that too: the root
    // project holds every path, and vercel/ai's root `check` (workspaceFiles
    // `**/*`) was refused for its README.md -> packages/ai/README.md. Its own
    // outputs still key as the link's target (`ownOutput`).
    const inputs = node.config.inputs
    const name = path.join(at, path.basename(link))
    let isDir = false
    try {
      isDir = statSync(name).isDirectory()
    } catch {
      isDir = false
    }
    const anywhere =
      !takesIn(inputs?.files, relPosix(own, name), isDir) &&
      takesIn(inputs?.workspaceFiles, relPosix(realOr(root), name), isDir)
    return { root, link, taskId, own, run, projects: realProjects(run), anywhere }
  }
  return undefined
}

const realProjects = (run: RunBounds): ProjectAt[] =>
  (run.real ??= run.projects
    .map((p) => ({ name: p.name, dir: realOr(p.dir) }))
    .sort((a, b) => b.dir.length - a.dir.length))

/**
 * Whether `globs` take in the link `rel`: name it, or, for a directory link,
 * reach a file under it (`docs/**\/*.md` over `docs -> ...`).
 */
function takesIn(globs: readonly string[] | undefined, rel: string, isDir: boolean): boolean {
  if (globs === undefined || globs.length === 0) return false
  const bare = spelled(globs)
  const pos = bare.filter((g) => !g.startsWith('!'))
  const neg = bare.filter((g) => g.startsWith('!')).map((g) => g.slice(1))
  if (neg.some(names(rel))) return false
  if (pos.some(names(rel))) return true
  // A glob whose fixed part lies above the link (`src/*/x.ts` over `src/gen`)
  // may match under it too.
  if (!isDir) return false
  const depth = rel.split('/').length
  return pos.flatMap(braceAlternatives).some((g) => {
    const fixed = staticPrefix(g)
    if (fixed !== '.' && within(fixed, rel, '/')) return true
    if (fixed !== '.' && !within(rel, fixed, '/')) return false
    // Fixed part above the link: it reaches under it only past its depth.
    return g.includes('**') || g.split('/').length > depth
  })
}

/**
 * The projects `id`'s `dependsOn` reaches, at any depth, its own aside:
 * each with the files its reached tasks declare (`inputs.files` and
 * `outputs.files`, one list a task). Their `outputs.workspaceFiles` lie under
 * `AT_ROOT`, the globs that name a folder: one that only wanders names none.
 */
function reachOf(run: RunBounds, id: string): ReadonlyMap<string, readonly Declared[]> {
  const known = run.reach.get(id)
  if (known !== undefined) return known
  const out = new Map<string, Declared[]>()
  const atRoot: Declared[] = []
  const seen = new Set<string>([id])
  const stack = [...(run.task(id)?.deps ?? [])]
  while (stack.length > 0) {
    const d = stack.pop()!
    if (seen.has(d)) continue
    seen.add(d)
    const node = run.task(d)
    if (node === undefined) continue
    const dir = realDir(run, node.projectDir)
    let list = out.get(dir)
    if (list === undefined) out.set(dir, (list = []))
    list.push(
      { task: d, field: 'inputs.files', files: spelled(node.config.inputs?.files) },
      { task: d, field: 'outputs.files', files: spelled(node.config.outputs?.files) },
    )
    const files = spelled(node.config.outputs?.workspaceFiles).filter(
      (g) => g.startsWith('!') || staticPrefix(g) !== '.',
    )
    if (files.length > 0) atRoot.push({ task: d, field: 'outputs.workspaceFiles', files })
    stack.push(...node.deps)
  }
  if (atRoot.length > 0) out.set(AT_ROOT, atRoot)
  run.reach.set(id, out)
  return out
}

/**
 * A task's globs as its key reads them: `./src/**` declared `src/x` though
 * matched as written it named nothing, and a link to it was refused.
 */
const spelled = (globs: readonly string[] | undefined): string[] => (globs ?? []).map(normalizeGlob)

/**
 * Whether `rel` (project-relative, `/`-separated) lies under `declared`: a
 * file one of its globs matches, or a directory a `dir/**` (or `**`) glob
 * holds whole, with or without a last `/*` segment; either with no
 * negation reaching into it.
 */
function covers(declared: Declared, rel: string, isDir: boolean): boolean {
  const neg = declared.files.filter((f) => f.startsWith('!')).map((f) => f.slice(1))
  const pos = declared.files.filter((f) => !f.startsWith('!'))
  if (isDir) return holdsDir(pos, rel) && takenBackUnder(neg, rel) === undefined
  return pos.some(names(rel)) && !neg.some(names(rel))
}

/**
 * Whether glob `g` names the file `rel`: a match, or a literal folder holding
 * it, each brace alternative read alone as the key reads it. Raw,
 * `!{assets/old,x}` took nothing back and an edit behind the link replayed.
 */
const names =
  (rel: string) =>
  (g: string): boolean =>
    anyTaskGlob(asTrees([g]))(rel)

/** Whether a positive glob holds the directory `rel` whole: `**`, `**\/*`, `dir`, `dir/**`, `dir/**\/*`. */
function holdsDir(pos: readonly string[], rel: string): boolean {
  // `**/*` holds a directory whole as `**` does: every file under it.
  // Each alternative as the key spells it: `{src,./assets}/**` held nothing.
  return pos
    .flatMap((g) => braceAlternatives(g).map(normalizeGlob))
    .some((f) => {
      if (f === '**' || f === '**/*') return true
      // A literal names a folder as its tree: `src` holds `src/gen`.
      if (isLiteralPattern(f)) return within(staticPrefix(f), rel, '/')
      const tail = f.endsWith('/**') ? 3 : f.endsWith('/**/*') ? 5 : 0
      return tail > 0 && within(f.slice(0, -tail), rel, '/')
    })
}

/**
 * The first negation that may take back a path at or under the directory
 * `rel`, by each brace alternative's fixed prefix and depth. Only a prefix at
 * or under `rel` was looked at: `!**\/*.test.ts` took nothing back there, so
 * an edit to a test behind the link moved no key and replayed the old output.
 */
function takenBackUnder(neg: readonly string[], rel: string): string | undefined {
  // The project's own root: every negation names a path under it.
  if (rel === '') return neg[0]
  const depth = rel.split('/').length
  return neg.find(
    (n) =>
      new Bun.Glob(n).match(rel) ||
      braceAlternatives(n).some((alt) => {
        const p = staticPrefix(alt)
        if (within(rel, p, '/')) return true
        if (p !== '.' && !within(p, rel, '/')) return false
        // A literal above `rel` (`!src` over `src/gen`) takes back its tree.
        return isLiteralPattern(alt) || alt.includes('**') || alt.split('/').length > depth
      }),
  )
}

const ownersOf = new WeakMap<readonly ProjectAt[], Map<string, ProjectAt | undefined>>()
const dirsOf = new WeakMap<readonly ProjectAt[], ReadonlyMap<string, ProjectAt>>()

/** The deepest project holding the real path `real`, by its folders, never a scan of the projects. */
function ownerOf(projects: readonly ProjectAt[], real: string): ProjectAt | undefined {
  let byDir = dirsOf.get(projects)
  if (byDir === undefined) dirsOf.set(projects, (byDir = new Map(projects.map((p) => [p.dir, p]))))
  const self = byDir.get(real)
  if (self !== undefined) return self
  let owners = ownersOf.get(projects)
  if (owners === undefined) ownersOf.set(projects, (owners = new Map()))
  // Every file of a folder has its folder's owner: asked once a folder.
  const dir = real.slice(0, real.lastIndexOf('/')) || '/'
  if (owners.has(dir)) return owners.get(dir)
  let found: ProjectAt | undefined
  for (let at = dir; ; at = path.dirname(at)) {
    found = byDir.get(at)
    if (found !== undefined || at === path.dirname(at)) break
  }
  owners.set(dir, found)
  return found
}

/** Whether a task the key folds declares `real`, `rel` of the project at `dir`: that task's key holds it. */
function foldedCovers(
  bounds: LinkBounds,
  dir: string,
  rel: string,
  real: string,
  isDir: boolean,
): boolean {
  const reach = reachOf(bounds.run, bounds.taskId)
  if (reach.get(dir)?.some((d) => covers(d, rel, isDir)) === true) return true
  // Another project's generator may fill a folder of this one.
  return foldedAtRoot(bounds, real, isDir)
}

/** Whether a task the key folds declares `real` in its `outputs.workspaceFiles`. */
function foldedAtRoot(bounds: LinkBounds, real: string, isDir: boolean): boolean {
  const atRoot = reachOf(bounds.run, bounds.taskId).get(AT_ROOT)
  if (atRoot === undefined) return false
  const root = realOr(bounds.root)
  const at = relPosix(root, real)
  return atRoot.some((d) => {
    if (!covers(d, at, isDir)) return false
    // What vx never takes for an output (a library's installed packages) no
    // key holds: a folder that may hold some is not declared whole.
    const never = outputExcluded(d.files, 'workspace', root)
    return !(isDir ? [`${at}/\0`, `${at}/node_modules/\0`] : [at]).some(never)
  })
}

/** Whether a task the key folds declares the file `real` behind a link: that task's key holds it. */
function foldedDeclares(bounds: LinkBounds | undefined, real: string): boolean {
  if (bounds === undefined) return false
  const owner = ownerOf(bounds.projects, real)
  return owner === undefined || owner.dir === bounds.own
    ? foldedAtRoot(bounds, real, false)
    : foldedCovers(bounds, owner.dir, relPosix(owner.dir, real), real, false)
}

/**
 * Whether `real` lies in a project other than the task's own: `false` when
 * not, `true` when a task its `dependsOn` reaches there declares it among
 * its inputs or outputs (keyed through that task), and a refusal otherwise:
 * keyed by its target string alone, an edit to an undeclared file behind it
 * replayed the old output.
 */
function otherProject(
  bounds: LinkBounds | undefined,
  real: string,
  isDir = isDirAt(real),
): boolean {
  if (bounds === undefined) return false
  const owner = ownerOf(bounds.projects, real)
  if (owner === undefined || owner.dir === bounds.own) return false
  const declared = reachOf(bounds.run, bounds.taskId).get(owner.dir)
  const rel = relPosix(owner.dir, real)
  if (foldedCovers(bounds, owner.dir, rel, real, isDir)) return true
  // Only `inputs.workspaceFiles` names it: no boundary to refuse.
  if (bounds.anywhere) return false
  // The default build is core's: no user wrote its `**`, so it keys the
  // file a link shows (a package's README.md -> ../../README.md, with the
  // root a project, refused every `^build` through it). A directory may hold
  // outputs of tasks its key does not fold: still refused, below.
  const defaultBuild = bounds.run.task(bounds.taskId)?.defaultBuild === true
  if (defaultBuild && !isDir) return false
  const cut = cutDeclaring(bounds, owner.dir, rel, isDir)
  const link = relPosix(bounds.root, bounds.link)
  const own = relPosix(
    bounds.own,
    path.join(realOr(path.dirname(bounds.link)), path.basename(bounds.link)),
  )
  const target = relPosix(realOr(bounds.root), real)
  // The root project's name is `//`, which says nothing to a reader.
  const root = owner.name === '//'
  const into = root ? 'the workspace root' : `the project ${owner.name}`
  const of = root ? 'a root task (//#<task>)' : `a task of ${owner.name}`
  // Its `**` is core's: "take the link back" named an inputs list its
  // project never wrote, and "Depend on" an edge it cannot add.
  if (defaultBuild) {
    const project = bounds.taskId.slice(0, bounds.taskId.lastIndexOf('#'))
    throw new UserError(
      `${project} declares no build, so its default build keys every file of the project: ` +
        `${link} is a link into ${into} (${target}), a directory that may hold another ` +
        `project's outputs, so an edit there would replay a stale hit. Declare build ` +
        `in ${project}'s vx.config with dependsOn ['^build'], as the default has, inputs.files ` +
        `that take the link back with ${JSON.stringify(`!${taskGlobOf(own)}`)}, and inputs.workspaceFiles ` +
        `that name ${JSON.stringify(taskGlobOf(target))}.`,
      'VX_E_NESTED_INPUT',
    )
  }
  // Spelled as a glob: `[1]` in a name is a class, and `!a[1].md` would not
  // match the link (`vx lock` refuses it).
  const ownGlob = taskGlobOf(own)
  const named = (bounds.run.task(bounds.taskId)?.config.inputs?.files ?? []).find((g) => {
    const bare = normalizeGlob(g)
    return bare === own || bare === ownGlob
  })
  throw new UserError(
    `${bounds.taskId} reads ${link} in inputs.files, a link into ${into} ` +
      `(${target}): a project's inputs never reach another project's files, so an edit there ` +
      `would replay a stale hit. ` +
      (cut !== undefined
        ? `${cut} declares it, but ${bounds.taskId}'s key does not fold ${cut}'s: ` +
          `an inputs.tasks on the way leaves it out. Count ${JSON.stringify(cut)} in inputs.tasks`
        : declared === undefined
          ? `Depend on ${of}`
          : `${takenBack(declared, rel, isDir)}Depend on ${of} that declares ${rel === '' ? "'**'" : rel} in its inputs.files or outputs`) +
      // A `!` beside the link's own name is refused by `vx lock`.
      (named !== undefined
        ? `, or drop ${JSON.stringify(named)} from inputs.files`
        : `, or take the link back with ${JSON.stringify(`!${ownGlob}`)}`) +
      ` and name the files in inputs.workspaceFiles (${JSON.stringify(taskGlobOf(target))}).`,
    'VX_E_NESTED_INPUT',
  )
}

/**
 * A task of the project at `dir`, reached by `dependsOn` alone, that
 * declares `rel`: the key would cover the link but for an `inputs.tasks`
 * that leaves it out, so "Depend on" would name an edge already there.
 * With `written`, only one that declares it an output.
 */
function cutDeclaring(
  bounds: LinkBounds,
  dir: string,
  rel: string,
  isDir: boolean,
  written = false,
): string | undefined {
  const seen = new Set<string>([bounds.taskId])
  const stack = [...(bounds.run.task(bounds.taskId)?.order ?? [])]
  while (stack.length > 0) {
    const id = stack.pop()!
    if (seen.has(id)) continue
    seen.add(id)
    const node = bounds.run.task(id)
    if (node === undefined) continue
    const files = [spelled(node.config.outputs?.files)]
    if (!written) files.push(spelled(node.config.inputs?.files))
    if (
      realOr(node.projectDir) === dir &&
      files.some((f) => covers({ task: id, field: 'inputs.files', files: f }, rel, isDir))
    )
      return id
    stack.push(...node.order)
  }
  return undefined
}

/** The sentence naming a reached task that holds the directory but takes part of it back, or ''. */
function takenBack(declared: readonly Declared[], rel: string, isDir: boolean): string {
  if (!isDir) return ''
  for (const d of declared) {
    const pos = d.files.filter((f) => !f.startsWith('!'))
    if (!holdsDir(pos, rel)) continue
    const n = takenBackUnder(
      d.files.filter((f) => f.startsWith('!')).map((f) => f.slice(1)),
      rel,
    )
    if (n !== undefined)
      return `${d.task} declares it in its ${d.field} but takes back "!${n}", which may reach under it. `
  }
  return ''
}

/**
 * The output lists that write in the task's own project: its own and those
 * of each task there its key folds, at any depth.
 */
function outputsHere(bounds: LinkBounds): readonly OutputList[] {
  const known = bounds.run.outs.get(bounds.taskId)
  if (known !== undefined) return known
  const out: OutputList[] = []
  const seen = new Set<string>()
  const stack = [bounds.taskId]
  while (stack.length > 0) {
    const id = stack.pop()!
    if (seen.has(id)) continue
    seen.add(id)
    const node = bounds.run.task(id)
    if (node === undefined) continue
    // The root project's `outputs.workspaceFiles` are its own outputs too.
    const dir = realDir(bounds.run, node.projectDir)
    const files = [
      ...(node.config.outputs?.files ?? []),
      ...(dir === realDir(bounds.run, bounds.root)
        ? (node.config.outputs?.workspaceFiles ?? [])
        : []),
    ]
    if (files.length > 0 && dir === bounds.own) {
      const { positive, negative } = splitNegations(files)
      const trees = anyTaskGlob(asTrees(positive))
      out.push({
        matches: ownMatcher(files, dir),
        trees: (rel) => trees(`${rel}/\0`),
        positive,
        negative,
      })
    }
    stack.push(...node.deps)
  }
  bounds.run.outs.set(bounds.taskId, out)
  return out
}

/**
 * Whether `real` is a declared output of the task or of a task in its project
 * its key folds: never its input, as `dist/**` is not, so a link in its
 * project to `dist` (`www -> dist`) keys its target string alone. Followed,
 * each build re-keyed the task, which was never saved, and `vx watch` ran it
 * again on its own write, without end; an upstream write landed after the key
 * was taken, which the folded upstream key already holds.
 */
function ownOutput(bounds: LinkBounds | undefined, real: string, isDir = false): boolean {
  if (bounds === undefined || !within(bounds.own, real)) return false
  const rel = relPosix(bounds.own, real)
  return outputsHere(bounds).some((o) => {
    if (o.matches(rel)) return true
    if (!isDir || rel === '') return false
    // A tree the outputs hold whole (`dist` under `dist/**`) keys as a link to
    // nothing does: built or not yet, a cold checkout's first key held.
    return o.trees(rel) && !o.negative.some(reaches(rel))
  })
}

/** Whether glob `g` may name a path at, inside or above `rel`. */
const reaches =
  (rel: string) =>
  (g: string): boolean => {
    const p = staticPrefix(g)
    return p === '.' || within(rel, p, '/') || within(p, rel, '/')
  }

/** One folder read whole: its files and links, relative and `/`-separated, and each folder's ctime before it was read. */
interface Folder {
  readonly files: readonly string[]
  readonly links: readonly string[]
  readonly dirs: ReadonlyMap<string, number>
}

/** Reads the folder `real`, entering none that `closed` names. A link is listed, never entered, so a loop ends. */
function readFolder(real: string, closed?: (abs: string) => boolean): Folder {
  const files: string[] = []
  const links: string[] = []
  const dirs = new Map<string, number>()
  const walk = (abs: string, rel: string): void => {
    let entries
    try {
      const ms = statSync(abs).ctimeMs
      // Just moved: a name added in the same tick leaves no trace of its own.
      dirs.set(abs, Date.now() - ms <= racyWindowMs(ms, FILE_HASH_RACY_MS) ? NaN : ms)
      entries = readdirSync(abs, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const at = rel === '' ? e.name : `${rel}/${e.name}`
      if (e.isDirectory()) {
        const child = path.join(abs, e.name)
        if (!skipped(at) && closed?.(child) !== true) walk(child, at)
      } else if (e.isSymbolicLink()) links.push(at)
      else if (e.isFile()) files.push(at)
    }
  }
  walk(real, '')
  return { files: files.sort(), links: links.sort(), dirs }
}

/**
 * The files and links under `dir`, any depth, sorted: what watch compares and
 * arms. With `linksOnly` the links alone.
 */
export function filesBehind(dir: string, linksOnly = false): string[] {
  const { files, links } = readFolder(dir)
  return linksOnly ? [...links] : [...files, ...links].sort()
}

/** A folder that moved longer ago than this says nothing of who moved it. */
const JUST_NOW_MS = 10_000

/** What the links among a task's inputs add to its list. */
export interface LinkedInputs {
  /** Each real file, and each further link on the way, as the workspace spells it; sorted. */
  readonly files: readonly string[]
  /** How the key names one outside the workspace, whose own path differs by machine: by the link and the way below it. */
  readonly names: ReadonlyMap<string, string>
  /**
   * A file there now that this list lacks, or a folder a file came to and went
   * from (`addedInput`'s `anyMove`), or undefined.
   */
  readonly added: (since: number, anyMove?: AnyMove) => string | undefined
}

/**
 * What `links`, the symlinks among `taskId`'s inputs, lead to. A dangling link,
 * a loop, or a target in a project `taskId`'s `dependsOn` reaches
 * (`otherProject`) adds nothing, nor does an output of the task or of one its
 * key folds: what a build rewrites re-keyed it, so it was never saved. A
 * special file (a FIFO, a device) adds nothing: a read can block.
 */
export function linkedInputs(
  links: readonly string[],
  workspaceRoot: string,
  taskId: string,
): LinkedInputs {
  const found = new Set<string>()
  const names = new Map<string, string>()
  const dirs = new Map<string, number>()
  /** Where a link led to nothing: a file made there is new. */
  const nowhere: string[] = []
  const root = realOr(workspaceRoot)
  const asRun = (real: string): string =>
    within(root, real) ? path.join(workspaceRoot, path.relative(root, real)) : real
  for (const top of links) {
    const bounds = boundsOf(top, taskId)
    // The task's own outputs are left out wherever the link lies.
    const own = bounds ?? boundsOf(top, taskId, true)
    const reads = own?.run.reads
    let from: string | undefined
    const add = (real: string): void => {
      if (ownOutput(bounds, real) || ownRootOutput(own, real, false)) return
      if (foldedDeclares(own, real)) return
      found.add(asRun(real))
      if (!within(root, real) && !names.has(real))
        names.set(
          real,
          `${relPosix(workspaceRoot, top)} -> ${relPosix(from ?? path.dirname(real), real)}`,
        )
    }
    const seen = new Set<string>()
    const follow = (link: string): void => {
      const hops = linkHops(link)
      const passed: string[] = []
      let hop = hops.next()
      for (; hop.done !== true; hop = hops.next()) passed.push(hop.value.at)
      from ??= path.dirname(hop.value)
      for (const at of passed) add(at)
      let real: string
      let st
      try {
        real = realpathSync(link)
        st = statSync(real)
      } catch {
        refuseToCome(link, bounds)
        nowhere.push(link)
        return
      }
      const isDir = st.isDirectory()
      if (seen.has(real) || otherProject(bounds, real)) return
      if (ownOutput(bounds, real, isDir) || ownRootOutput(own, real, isDir)) return
      // A repository's own store, as a `.git/**` input names nothing.
      if (real.split(path.sep).includes('.git')) return
      if (st.isFile()) add(real)
      if (!isDir) return
      seen.add(real)
      const whole = bounds === undefined || !reachesProject(bounds, real)
      let folder = whole ? reads?.get(real) : undefined
      folder ??= readFolder(real, whole ? undefined : (abs) => otherProject(bounds, abs))
      if (whole) reads?.set(real, folder)
      for (const [dir, ms] of folder.dirs) dirs.set(dir, ms)
      const base = real.endsWith(path.sep) ? real : real + path.sep
      for (const rel of folder.files) add(base + rel)
      for (const rel of folder.links) {
        add(base + rel)
        follow(base + rel)
      }
    }
    follow(top)
  }
  const added = (since: number, anyMove: AnyMove = false): string | undefined => {
    const moved = [...dirs].filter(([dir, ms]) => folderCtime(dir) !== ms)
    if (moved.length === 0 && !nowhere.some((l) => existsSync(l))) return undefined
    for (const f of linkedInputs(links, workspaceRoot, taskId).files) if (!found.has(f)) return f
    if (anyMove === false) return undefined
    return moved
      .map(([dir]) => dir)
      .find((dir) => {
        const ms = folderCtime(dir)
        if (ms === undefined || ms <= since) return false
        // One that holds an output too moves with each build.
        if (
          !readdirSync(dir, { withFileTypes: true }).every(
            (e) => e.isDirectory() || found.has(asRun(path.join(dir, e.name))),
          )
        )
          return false
        return anyMove === true ? Date.now() - ms < JUST_NOW_MS : anyMove(dir, ms)
      })
  }
  return { files: [...found].sort(), names, added }
}

function folderCtime(dir: string): number | undefined {
  try {
    return statSync(dir).ctimeMs
  } catch {
    return undefined
  }
}

/** Whether the real folder `dir` is another project's, or holds one: not read for every task alike. */
function reachesProject(bounds: LinkBounds, dir: string): boolean {
  const owner = ownerOf(bounds.projects, dir)
  if (owner !== undefined && owner.dir !== bounds.own) return true
  return bounds.projects.some((p) => p.dir !== dir && within(dir, p.dir))
}

function isDirAt(p: string): boolean {
  try {
    return statSync(p).isDirectory()
  } catch {
    return false
  }
}

/**
 * What output globs over `base` name, less a file another repository keeps in
 * git, which vx never takes for an output: an input behind a link.
 */
function ownMatcher(files: readonly string[], base: string): (rel: string) => boolean {
  const matches = outputMatcher(files)
  const taken = takenElsewhere(files, base)
  return taken === undefined ? matches : (rel) => matches(rel) && !taken(rel)
}

interface RootOutputs {
  /** The workspace root, resolved. */
  readonly root: string
  readonly matches: (rel: string) => boolean
  readonly trees: (rel: string) => boolean
  readonly positive: readonly string[]
  readonly negative: readonly string[]
}

const rootOutputsOf = new WeakMap<LinkBounds, RootOutputs | null>()

/** The task's own `outputs.workspaceFiles`, read once for a link: asked of each file behind it. */
function rootOutputs(bounds: LinkBounds): RootOutputs | null {
  let own = rootOutputsOf.get(bounds)
  if (own !== undefined) return own
  const files = bounds.run.task(bounds.taskId)?.config.outputs?.workspaceFiles ?? []
  if (files.length === 0) own = null
  else {
    const { positive, negative } = splitNegations(files)
    const tree = anyTaskGlob(asTrees(positive))
    const root = realOr(bounds.root)
    const never = outputExcluded(files, 'workspace')
    const matches = ownMatcher(files, root)
    own = {
      root,
      matches: (rel) => matches(rel) && !never(rel),
      trees: (rel) => tree(`${rel}/\0`),
      positive: positive.map(normalizeGlob),
      negative,
    }
  }
  rootOutputsOf.set(bounds, own)
  return own
}

/**
 * Whether the real path `real` lies in the task's own `outputs.workspaceFiles`,
 * which the project's bounds (`ownOutput`) do not reach: a committed root
 * `docs/latest -> v2` followed into what the task wrote, each edit re-keyed
 * it twice.
 */
function ownRootOutput(bounds: LinkBounds | undefined, real: string, isDir: boolean): boolean {
  const own = bounds === undefined ? null : rootOutputs(bounds)
  if (own === null || real === own.root || !within(own.root, real)) return false
  const rel = relPosix(own.root, real)
  if (own.matches(rel)) return true
  return isDir && own.trees(rel) && !own.negative.some(reaches(rel))
}

/**
 * The links resolving `link`'s target passes through, at any component
 * (`a -> l2 -> v1.txt`, `s -> ../vendor/current/f.txt` with `current -> v1`),
 * `..` taken as the kernel takes it, after each link. The link itself is left out.
 * Returns where it ends, there or not.
 */
export function* linkHops(link: string): Generator<{ at: string; target: string }, string> {
  let rest: string[] = [path.basename(link)]
  let at = realOr(path.dirname(link))
  let first = true
  for (let links = 0; rest.length > 0 && links < 40;) {
    const name = rest.shift()!
    if (name === '' || name === '.') continue
    if (name === '..') {
      at = path.dirname(at)
      continue
    }
    const next = path.join(at, name)
    let target: string
    try {
      if (!lstatSync(next).isSymbolicLink()) {
        at = next
        continue
      }
      target = readlinkSync(next)
    } catch {
      return path.join(next, ...rest)
    }
    // The link itself is the input, checked as its own file.
    if (!first) yield { at: next, target }
    first = false
    links++
    if (path.isAbsolute(target)) at = path.sep
    rest = [...target.split(path.sep), ...rest]
  }
  return at
}

/**
 * Refuses a link to a folder of another project not there yet that a task run
 * before this one writes (`gen` on a clean checkout). Told only once it was
 * there, a build on another machine was saved before its refusal, and the next
 * run replayed it.
 */
function refuseToCome(link: string, bounds: LinkBounds | undefined): void {
  if (bounds === undefined || bounds.anywhere) return
  const hops = linkHops(link)
  let hop = hops.next()
  while (hop.done !== true) hop = hops.next()
  const real = hop.value
  const owner = ownerOf(bounds.projects, real)
  if (owner === undefined || owner.dir === bounds.own) return
  const rel = relPosix(owner.dir, real)
  // Not there, it may come as a file or as a folder.
  const kinds = [false, true]
  if (kinds.some((isDir) => foldedCovers(bounds, owner.dir, rel, real, isDir))) return
  const isDir = kinds.find((d) => cutDeclaring(bounds, owner.dir, rel, d, true) !== undefined)
  if (isDir !== undefined) otherProject(bounds, real, isDir)
}
