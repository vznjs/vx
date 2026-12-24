// A symlinked input keys the content behind it, as Nx reads a linked file where
// it points. Its own fold stays the blob of its target STRING (file-hashes.ts),
// so a retarget to equal bytes moves the key; this is what follows it. The
// target string alone let an edit behind the link replay the old output
// wherever the target lies: in the project, elsewhere in the
// workspace, outside it. A directory link keys every file beneath it, tracked
// or not, where Nx does not enter one: an edit there is an edit to what the
// task reads. `--affected` (workspace/affected.ts) and `vx watch`
// (cli/watch.ts) read the same targets.
//
// Never into another project (principle 6), from a link in the task's own
// project. Followed, `b/src/a -> ../../a` keyed a's gitignored dist, so a's
// restore between b's up-front key and its run re-keyed b, which was never
// saved. With a `dependsOn` path to that project the link keys its target
// string alone, and what b reads there reaches its key as that project's
// input keys; with none it is refused (`VX_E_NESTED_INPUT`), as a glob into
// another project is. A link among `inputs.workspaceFiles` has no boundary.

import { lstatSync, readdirSync, readlinkSync, realpathSync, type Stats, statSync } from 'node:fs'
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
  xxh3hex,
} from '../util/index.js'
import { absentOr } from './key-fold.js'

/** What a dangling link, or a loop of links, holds behind it: nothing to read. */
const NOTHING_BEHIND = ''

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
  /** While the up-front keys are taken (`readLinksOnce`). */
  reads?: LinkReads
}

/** What lies behind links, by real path, read once for every key that folds it. */
interface LinkReads {
  readonly digests: Map<string, Promise<string>>
  /** A folder read whole; undefined where it holds a link, which each task follows by its own bounds. */
  readonly folders: Map<string, Promise<string | undefined>>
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
 * files looked at each file 400 times, 3 s of a run with nothing to do. Only
 * for keys taken before anything of the run writes.
 */
export function readLinksOnce(workspaceRoot: string): () => void {
  const run = boundsByRoot.get(workspaceRoot)
  if (run === undefined) return () => {}
  const reads: LinkReads = { digests: new Map(), folders: new Map() }
  run.reads = reads
  return () => {
    if (run.reads === reads) delete run.reads
  }
}

function realOr(p: string): string {
  try {
    return realpathSync(p)
  } catch {
    return p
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
    const own = realOr(node.projectDir)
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
    const dir = realOr(node.projectDir)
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
  const atRoot = reach.get(AT_ROOT)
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

/**
 * A file behind a walked link in another project that a task the key folds
 * declares: that task's key holds it. Walked, the default build keyed
 * `lib`'s own output, and `lib`'s restore re-keyed every dependant.
 */
function foldedDeclares(bounds: LinkBounds | undefined, real: string): boolean {
  if (bounds === undefined) return false
  const owner = ownerOf(bounds.projects, real)
  if (owner === undefined || owner.dir === bounds.own) return false
  return foldedCovers(bounds, owner.dir, relPosix(owner.dir, real), real, false)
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

const foldersAbove = new WeakMap<readonly ProjectAt[], ReadonlySet<string>>()

/** Whether a project lies strictly under the real path `dir`. */
function holdsProject(projects: readonly ProjectAt[], dir: string): boolean {
  let above = foldersAbove.get(projects)
  if (above === undefined) {
    const all = new Set<string>()
    for (const p of projects)
      for (let at = path.dirname(p.dir); !all.has(at); at = path.dirname(at)) all.add(at)
    foldersAbove.set(projects, (above = all))
  }
  return above.has(dir)
}

/**
 * Whether the task leaves nothing out of the folder `real`, linked as
 * `spelled`: no other project holds it or lies in it, and no output of its
 * project may name a path there. Its content is then the same for each such
 * task.
 */
function keyedWhole(bounds: LinkBounds, real: string, spelled: string): boolean {
  const owner = ownerOf(bounds.projects, real)
  if (owner !== undefined && owner.dir !== bounds.own) return false
  if (holdsProject(bounds.projects, real)) return false
  if (mayHoldRootOutput(bounds, real)) return false
  const rels = [real, spelled]
    .filter((p) => within(bounds.own, p))
    .map((p) => relPosix(bounds.own, p))
  return !outputsHere(bounds).some((o) =>
    o.positive.some((g) => rels.some((rel) => rel === '' || reaches(rel)(normalizeGlob(g)))),
  )
}

/**
 * The files under `dir` a linked directory keys, relative and `/`-separated,
 * sorted: every regular file and link at any depth. A link is listed, never
 * entered (`behindLink` follows it), so a loop of directories ends. Under
 * a link's bounds a directory of another project is not entered. With
 * `linksOnly` the links alone, which watch arms the targets of.
 */
export function filesBehind(dir: string, linksOnly = false): string[] {
  return walkBehind(dir, undefined, undefined, linksOnly)
}

/** The files under `dir` a link keys: not an output of the task (`ownOutput`). */
function walkBehind(
  dir: string,
  bounds: LinkBounds | undefined,
  spelled?: string,
  linksOnly = false,
): string[] {
  const files: string[] = []
  const walk = (abs: string, rel: string): void => {
    let entries
    try {
      entries = readdirSync(abs, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const childRel = rel === '' ? e.name : `${rel}/${e.name}`
      if (e.isDirectory()) {
        const child = path.join(abs, e.name)
        if (!skipped(childRel) && !otherProject(bounds, child)) walk(child, childRel)
      } else if ((e.isFile() && !linksOnly) || e.isSymbolicLink()) {
        if (bounds === undefined) {
          files.push(childRel)
          continue
        }
        const child = path.join(abs, e.name)
        // `dist/a.js` under `dist/*.js`, reached through `dist -> build`.
        const own =
          ownOutput(bounds, child) ||
          ownRootOutput(bounds, child, false) ||
          (spelled !== undefined && ownOutput(bounds, path.join(spelled, childRel)))
        if (!own && !foldedDeclares(bounds, child)) files.push(childRel)
      }
    }
  }
  walk(dir, '')
  return files.sort()
}

/**
 * `abs` (a real path) as the workspace whose run bounds `link` spells it,
 * or undefined outside it: what a check for another writer, which knows
 * project folders by that spelling, can place.
 */
export function workspaceSpelling(link: string, abs: string): string | undefined {
  const at = realOr(path.dirname(link))
  for (const root of boundsByRoot.keys()) {
    const real = realOr(root)
    if (within(real, at))
      return within(real, abs) ? path.join(root, path.relative(real, abs)) : undefined
  }
  return undefined
}

/**
 * The content behind the symlink at `link`, as one string: a file's identity
 * (`hashFile` of its real path), a directory's files and theirs, or
 * `NOTHING_BEHIND` for a dangling link, a loop or a target in a project
 * `taskId`'s `dependsOn` reaches (`otherProject`). A special file (a FIFO, a
 * device) is named, never read: a read can block. Never memoized: an upstream
 * task may write behind the link between two keys; only the up-front keys share
 * a read (`readLinksOnce`). `reached` collects each
 * path read, with its stamp taken before its bytes are: what a caller asks
 * of when it was last written.
 */
export function behindLink(
  link: string,
  hashFile: LinkedHasher,
  taskId?: string,
  reached?: Reached,
): Promise<string> {
  const bounds = boundsOf(link, taskId)
  // The task's own outputs are left out wherever the link lies.
  const hops = bounds ?? boundsOf(link, taskId, true)
  // A caller asking for stamps reads for itself.
  const reads = reached === undefined ? hops?.run.reads : undefined
  return follow(link, readOnce(hashFile, reads), new Set(), bounds, reached, hops, reads)
}

function readOnce(hashFile: LinkedHasher, reads: LinkReads | undefined): LinkedHasher {
  if (reads === undefined) return hashFile
  return (file) => {
    let digest = reads.digests.get(file)
    if (digest === undefined) reads.digests.set(file, (digest = hashFile(file)))
    return digest
  }
}

/** The content of the folder `real` with nothing left out, or undefined where it holds a link. */
async function wholeFolder(real: string, hashFile: LinkedHasher): Promise<string | undefined> {
  const files = walkBehind(real, undefined)
  if (files.length === 0) return NOTHING_BEHIND
  const ids = await Promise.all(files.map((rel) => hashFile(path.join(real, rel)).catch(absentOr)))
  if (ids.some((id) => id.startsWith('120000:'))) return undefined
  return folderContent(files.map((rel, i) => `${rel}\0${ids[i]!}`))
}

const folderContent = (parts: readonly string[]): string => `dir\0${xxh3hex(parts.join('\n'))}`

/** A file's digest; `seen` is told the stamp of the stat behind it, taken before its bytes. */
export type LinkedHasher = (
  file: string,
  seen?: (ctimeMs: number, dev: number) => void,
) => Promise<string>

/** Each path a link's content was read from, with its stamp before the read. */
export type Reached = Map<string, { readonly ctimeMs: number; readonly dev: number }>

const noteIn =
  (reached: Reached, p: string) =>
  (ctimeMs: number, dev: number): void => {
    reached.set(p, { ctimeMs, dev })
  }

/** Whether no output of the task lies in the folder `real`, under any spelling (`owned`). */
function outputsMiss(bounds: LinkBounds, link: string, real: string): boolean {
  const spelled = path.join(realOr(path.dirname(link)), path.basename(link))
  return (
    keyedWhole(bounds, real, spelled) &&
    !outputSpellings(bounds).some(([at]) => within(at, real) || within(real, at))
  )
}

function isDirAt(p: string): boolean {
  try {
    return statSync(p).isDirectory()
  } catch {
    return false
  }
}

/**
 * Each own output folder the task spells through a link (`dist/**` with
 * `dist -> build`): its real path, and the spelling the outputs use.
 */
const spellingsByRun = new WeakMap<RunBounds, Map<string, readonly (readonly [string, string])[]>>()

function outputSpellings(bounds: LinkBounds): readonly (readonly [string, string])[] {
  let byTask = spellingsByRun.get(bounds.run)
  if (byTask === undefined) spellingsByRun.set(bounds.run, (byTask = new Map()))
  const known = byTask.get(bounds.taskId)
  if (known !== undefined) return known
  // The lists `outputsHere` reads: the task's, and those of the tasks it
  // folds in its own project, the root's `outputs.workspaceFiles` too.
  const files: string[] = []
  const seen = new Set<string>()
  const stack = [bounds.taskId]
  while (stack.length > 0) {
    const id = stack.pop()!
    if (seen.has(id)) continue
    seen.add(id)
    const node = bounds.run.task(id)
    if (node === undefined) continue
    const dir = realOr(node.projectDir)
    if (dir === bounds.own) {
      files.push(...(node.config.outputs?.files ?? []))
      if (dir === realOr(bounds.root)) files.push(...(node.config.outputs?.workspaceFiles ?? []))
    }
    stack.push(...node.deps)
  }
  const out: (readonly [string, string])[] = []
  for (const g of splitNegations(files).positive.flatMap(braceAlternatives)) {
    const prefix = staticPrefix(normalizeGlob(g))
    if (prefix === '.' || prefix === '') continue
    const spelled = path.join(bounds.own, prefix)
    const real = realOr(spelled)
    if (real !== spelled) out.push([real, spelled])
  }
  byTask.set(bounds.taskId, out)
  return out
}

/** Whether the real path `p` is the task's own output, as spelled or through an output folder's link. */
function owned(bounds: LinkBounds | undefined, p: string): boolean {
  if (bounds === undefined) return false
  const isDir = isDirAt(p)
  if (ownOutput(bounds, p, isDir) || ownRootOutput(bounds, p, isDir)) return true
  return outputSpellings(bounds).some(
    ([real, spelled]) =>
      within(real, p) && ownOutput(bounds, path.join(spelled, path.relative(real, p)), isDir),
  )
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

/** Whether one of the task's own `outputs.workspaceFiles` may name a path at or under `real`. */
function mayHoldRootOutput(bounds: LinkBounds, real: string): boolean {
  const own = rootOutputs(bounds)
  if (own === null || !within(own.root, real)) return false
  const rel = relPosix(own.root, real)
  return rel === '' || own.positive.some(reaches(rel))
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
export function* linkHops(
  link: string,
): Generator<{ at: string; target: string; st: Stats }, string> {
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
    let st
    try {
      st = lstatSync(next)
      if (!st.isSymbolicLink()) {
        at = next
        continue
      }
      target = readlinkSync(next)
    } catch {
      return path.join(next, ...rest)
    }
    // The link itself is the input, checked as its own file.
    if (!first) yield { at: next, target, st }
    first = false
    links++
    if (path.isAbsolute(target)) at = path.sep
    rest = [...target.split(path.sep), ...rest]
  }
  return at
}

/** Notes each hop: one repointed and put back moves nothing realpath shows. */
function hopsOf(link: string, bounds: LinkBounds | undefined, into: Reached): void {
  // A hop the task's outputs hold is rewritten by every build: a tree's root
  // too (`dist` under `dist/**`).
  for (const { at, st } of linkHops(link))
    if (!owned(bounds, at)) into.set(at, { ctimeMs: st.ctimeMs, dev: st.dev })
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

async function follow(
  link: string,
  hashFile: LinkedHasher,
  seen: ReadonlySet<string>,
  bounds: LinkBounds | undefined,
  reached: Reached | undefined,
  hops?: LinkBounds,
  reads?: LinkReads,
): Promise<string> {
  // Whatever lies behind it now (nothing, an output, another project), a
  // hop may have pointed elsewhere while the command read through it.
  if (reached !== undefined) hopsOf(link, hops, reached)
  let real: string
  let st
  try {
    real = realpathSync(link)
    st = statSync(real)
  } catch {
    refuseToCome(link, bounds)
    return NOTHING_BEHIND
  }
  if (seen.has(real) || otherProject(bounds, real) || ownOutput(bounds, real, st.isDirectory()))
    return NOTHING_BEHIND
  if (ownRootOutput(hops, real, st.isDirectory())) return NOTHING_BEHIND
  // The link is itself where the outputs are spelled (`dist -> build` under
  // `dist/**`): followed, each build re-keyed the task, so it was saved only
  // once its output already stood, and a fresh clone never hit.
  const spelled =
    bounds === undefined ? undefined : path.join(realOr(path.dirname(link)), path.basename(link))
  if (spelled !== undefined && ownOutput(bounds, spelled, st.isDirectory())) return NOTHING_BEHIND
  // A repository's own store, as a `.git/**` input names nothing: walked,
  // every commit and index write re-keyed the task. Its target string keys.
  if (real.split(path.sep).includes('.git')) return NOTHING_BEHIND
  if (st.isFile()) {
    // The task's own output, through a link no bounds hold (a root
    // `docs/api -> ../packages/a/out.txt`): every build rewrites it.
    const seen = reached === undefined || owned(hops, real) ? undefined : noteIn(reached, real)
    return `file\0${await hashFile(real, seen).catch(absentOr)}`
  }
  if (!st.isDirectory()) return 'special'
  const whole = bounds === undefined || keyedWhole(bounds, real, spelled!)
  if (reads !== undefined && whole) {
    let whole = reads.folders.get(real)
    if (whole === undefined) reads.folders.set(real, (whole = wholeFolder(real, hashFile)))
    const content = await whole
    if (content !== undefined) return content
  }
  const inner = new Set(seen).add(real)
  const behind = whole ? walkBehind(real, undefined) : walkBehind(real, bounds, spelled)
  // `dist` under `dist/*.js` holds nothing but outputs once built: it keys as
  // the link to nothing it was before the first build, or that build is
  // never saved. An empty folder is one too: git keeps none, and one the
  // clean emptied keyed apart from its built self.
  if (behind.length === 0) return NOTHING_BEHIND
  // Nothing of it is an output, so no file of it is asked.
  const noneOwned = hops === undefined || (whole && outputsMiss(hops, link, real))
  const dir = real.endsWith(path.sep) ? real : real + path.sep
  const parts = await Promise.all(
    behind.map(async (rel) => {
      const abs = dir + rel
      const seen =
        reached === undefined || (!noneOwned && owned(hops, abs)) ? undefined : noteIn(reached, abs)
      const id = await hashFile(abs, seen).catch(absentOr)
      return id.startsWith('120000:')
        ? `${rel}\0${id}\0${await follow(abs, hashFile, inner, bounds, reached, hops, reads)}`
        : `${rel}\0${id}`
    }),
  )
  return folderContent(parts)
}
