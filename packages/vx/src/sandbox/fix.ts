// The `exec.sandbox.allow` entries that would have granted what a failed
// task was denied, so the report names the line to add (CLI, JSON)
// rather than leaving the user to turn absolute paths into grants. Built on
// the failure path only: a passing run never calls it.

import os from 'node:os'
import path from 'node:path'
import type { InputsConfig, TaskOutputs } from '../config.js'
import type { OutputOwnerOf, SandboxViolation } from '../exec/index.js'
import { atOrUnder, homeSpelling, isCredential, MOUNT_WILDCARDS, toRealPath } from './paths.js'
import type { SandboxFix } from '../graph/index.js'
import {
  anyTaskGlob,
  asTrees,
  braceAlternatives,
  grantPrefix,
  isLiteralPattern,
  lstatOrAbsent,
  statOrAbsent,
  normalizeGlob,
  relPosix,
  staticPrefix,
  taskGlobOf,
} from '../util/index.js'
import { credentialStorePaths } from './request.js'

type Kind = Exclude<keyof SandboxFix, 'withheld' | 'inputs' | 'workspaceFiles'>

/** Where a fix is spelled from: the project's and the workspace root's canonical dirs. */
interface Dirs {
  project: string
  root: string
}

/**
 * The credential stores under home, spelled both ways: a recorded path is
 * real, and with `/home` a link (`/var/home`) a store named through it
 * matched no write that landed there, so the fix granted `~/.npmrc`.
 */
function credentialStoresOf(home: string): string[] {
  const stores = credentialStorePaths(home)
  const real = toRealPath(home)
  if (real === home) return stores
  const relinked = stores.flatMap((s) =>
    s.startsWith(home + path.sep) ? [real + s.slice(home.length)] : [],
  )
  return [...stores, ...relinked]
}

/**
 * A path as a grant names it, unescaped: project-relative inside the
 * workspace (`../a/x.js`: an absolute one holds only on the machine that
 * printed it), `~/…` under home, else absolute.
 */
function grantPath(abs: string, dirs: Dirs): string {
  if (atOrUnder(abs, dirs.root)) return relPosix(dirs.project, abs) || '.'
  // Home itself too: a move in it (`mv ~/.profile ~/.profile.bak`) was
  // granted `/home/alice/`, which holds on her machine alone. Real, as
  // `abs` is: with `/home` a link (`/var/home`), every home path printed
  // absolute.
  return homeSpelling(abs) ?? abs
}

/**
 * The grant that allows `abs`, spelled as the sandbox reads it: a bracket
 * escaped, since `pages/[id].tsx` is a class that grants `pages/i.tsx`,
 * and applying the fix failed the run again on the same read. A path no
 * grant can name alone (a `*`, `?` or backslash; on Linux a write with a
 * bracket too: sandbox/binds.ts; a write with a control character, which
 * the config refuses) is granted as the directory above it.
 */
function grantFor(abs: string, dirs: Dirs, kind: 'read' | 'write'): string {
  return spell(grantPath(abs, dirs), kind)
}

function spell(raw: string, kind: 'read' | 'write'): string {
  const wild = raw.search(
    kind === 'write' && process.platform === 'linux' ? MOUNT_WILDCARDS : /[*?]/,
  )
  // oxlint-disable-next-line no-control-regex
  const ctl = kind === 'write' ? raw.search(/[\x00-\x1f\x7f-\x9f]/) : -1
  const bad = Math.min(...[wild, raw.indexOf('\\'), ctl].filter((i) => i >= 0))
  const at = bad === Infinity ? raw : raw.slice(0, raw.lastIndexOf('/', bad) + 1) || '.'
  return at.replace(/[[\]]/g, '\\$&')
}

/**
 * A write grant covers the narrowest directory the next run's writes land
 * in too: granting `dist/a.js` alone fails the run again on `dist/b.js`.
 * That is the deeper of a declared output's directory (`src/generated/`,
 * not `src/`) and, in `node_modules`, the tool's own directory (`.vite/`,
 * `.cache/storybook/`, `.prisma/`): node_modules whole made every
 * installed package writable. Else it is the top directory, and outside
 * the project, where the top is a `..`, the path alone. Not when the task
 * reads that directory as an input (`readsInput`): the grant would let it
 * write its own inputs, so it names the path alone.
 */
function writeGrant(
  abs: string,
  dirs: Dirs,
  isDir: boolean,
  readsInput: (dir: string) => boolean,
  outDirs: readonly string[],
): string {
  const raw = grantPath(abs, dirs)
  const exact = spell(isDir && !raw.endsWith('/') ? `${raw}/` : raw, 'write')
  if (!atOrUnder(abs, dirs.root)) return exact
  const parts = raw.split('/')
  const nm = parts.lastIndexOf('node_modules')
  const depths = [
    ...outDirs.filter((d) => `${raw}/`.startsWith(`${d}/`)).map((d) => d.split('/').length),
    nm === -1 ? 0 : nm + (/^(?:\.cache|@.*)$/.test(parts[nm + 1] ?? '') ? 3 : 2),
    inProject(raw) ? 1 : 0,
  ]
  const depth = Math.max(...depths)
  if (depth === 0 || depth >= parts.length) return exact
  const dir = parts.slice(0, depth).join('/')
  return inProject(dir) && readsInput(dir) ? exact : spell(`${dir}/`, 'write')
}

/** The directories a task's declared outputs name, spelled as a grant names a path. */
function outputDirs(outputs: Partial<TaskOutputs> | undefined, dirs: Dirs): string[] {
  // Each brace alternative alone: `{src/generated,docs}/**` had no prefix,
  // and the grant was all of `src/`.
  const at = (base: string, g: string) =>
    braceAlternatives(g).map((alt) => grantPath(path.join(base, grantPrefix(alt)), dirs))
  return [
    ...(outputs?.files ?? []).flatMap((g) => at(dirs.project, g)),
    ...(outputs?.workspaceFiles ?? []).flatMap((g) => at(dirs.root, g)),
  ].filter(
    (d) =>
      !path.isAbsolute(d) &&
      !d.startsWith('~/') &&
      d.split('/').some((p) => p !== '..' && p !== '.'),
  )
}

/** Whether input glob `g` can match under directory `dir`. */
function readsDir(g: string, dir: string): boolean {
  if (g.startsWith('!')) return false
  // Each alternative as the key spells it: `.//src/**` split into an empty
  // first segment, and the fix granted the input folder for writing.
  return braceAlternatives(g).some((alt) => altReadsDir(normalizeGlob(alt), dir))
}

function altReadsDir(g: string, dir: string): boolean {
  const segs = g.split('/')
  const at = dir.split('/')
  for (let i = 0; i < at.length; i++) {
    const seg = segs[i]
    // The glob ends at or above `dir`: a directory named whole.
    if (seg === undefined) return true
    if (seg === '**') return true
    if (isLiteralPattern(seg) ? seg !== at[i] : !new Bun.Glob(seg).match(at[i]!)) return false
  }
  return true
}

/**
 * Whether input glob `g` reaches `dir` through its fixed prefix, as the key
 * does (`reachOf`, cache/inputs.ts): an entry whose prefix lies at, above or
 * in a git-ignored directory (`dist/**`, `node_modules/**`, `{src,dist}/**`)
 * keys what is in it, where a glob with no fixed prefix (`**`) reaches no
 * ignored file.
 */
function namesDir(g: string, dir: string): boolean {
  if (g.startsWith('!')) return false
  return braceAlternatives(g).some((alt) => {
    const a = normalizeGlob(alt).replace(/\/+$/, '')
    const p = isLiteralPattern(a) ? a : staticPrefix(a).replace(/^\.$/, '')
    return p !== '' && (p === dir || dir.startsWith(`${p}/`) || p.startsWith(`${dir}/`))
  })
}

/** Whether input glob `g` is a `!dir/**` that takes back all of `dir`. */
function dropsDir(g: string, dir: string): boolean {
  if (!g.startsWith('!')) return false
  return asTrees([g.slice(1)]).some((alt) => {
    const head = /^(.+)\/\*\*(?:\/\*)?$/.exec(alt)?.[1]
    return (
      head !== undefined && isLiteralPattern(head) && (dir === head || dir.startsWith(`${head}/`))
    )
  })
}

const inProject = (grant: string): boolean =>
  !grant.startsWith('~/') && !path.isAbsolute(grant) && grant !== '..' && !grant.startsWith('../')

/** Whether a path is one the globs, relative to the same directory, match. */
function keyedBy(globs: readonly string[]): (rel: string) => boolean {
  // As the key reads them: `!src//old/**` took nothing back here, so a read
  // there got a grant and no input line.
  const take = anyTaskGlob(asTrees(globs.filter((g) => !g.startsWith('!'))))
  const drop = anyTaskGlob(asTrees(globs.filter((g) => g.startsWith('!')).map((g) => g.slice(1))))
  return (rel) => take(rel) && !drop(rel)
}

/**
 * Whether directory `rel` is keyed whole by globs such as `public/**`: a
 * probe of the directory itself (Vite's `access(public)`) matches no file
 * glob, and the fix named `public` for an input already listed.
 */
function keysContents(
  keyed: (rel: string) => boolean,
  rel: string,
  v: SandboxViolation,
  entryOf: EntryOf,
): boolean {
  return entryOf(v) === 'dir' && keyed(`${rel}/_`)
}

type EntryOf = (v: SandboxViolation) => 'file' | 'dir' | 'missing'

/**
 * What a violation's path was when the task ended: as its executor reported
 * it (a worker's checkout), else as this machine's disk shows it, read once
 * per path: a fix judged each violation's path up to three times, and a
 * task's violations repeat a path per syscall.
 */
function entriesOnce(): EntryOf {
  const known = new Map<string, 'file' | 'dir' | 'missing'>()
  return (v) => {
    if (v.entry !== undefined) return v.entry
    let e = known.get(v.path!)
    if (e === undefined) {
      const st = lstatOrAbsent(v.path!)
      e = st === undefined ? 'missing' : st.isDirectory() ? 'dir' : 'file'
      known.set(v.path!, e)
    }
    return e
  }
}

/**
 * Whether a literal grant of the project file `abs` has vx make an empty
 * one before the run (`prepareOutputsForBind`): it is not there, or it is
 * a declared output, which the clean before the run takes. A task that
 * lists its project reads that file: `bun pm pack` packed an empty
 * `package/s-alpha-1.1.0.tgz` under a green run. Its grant is then the
 * project, `'.'`, which makes no empty file: on Linux it is the bind the
 * file grant made anyway, and a glob is none (a write glob covers only
 * what exists when the task starts).
 */
function placeheld(
  v: SandboxViolation,
  output: (rel: string) => boolean,
  entryOf: EntryOf,
): boolean {
  return entryOf(v) === 'missing' || output(path.basename(v.path!))
}

/** Whether read grant `g`, as written, covers directory `dir` whole: `.`, `./**`, `..`. */
function readsWhole(g: string, dir: string): boolean {
  const at = g.replace(/(?:^|\/)\*\*(?:\/\*)?$/, '') || '.'
  if (!isLiteralPattern(at) || at.startsWith('~')) return false
  return atOrUnder(dir, toRealPath(path.resolve(dir, at)))
}

/** The task proxy's refusals an `allow.network` entry cannot lift (task-proxy.ts). */
const REFUSED_ANYWAY = /\((?:host is on the deny list|malformed host)\)$/
/** The task proxy's refusal of a loopback host on a port no entry names. */
const LOOPBACK_REFUSED = /\(a loopback host is reached only on a port the list names\)$/

function kindOf(v: SandboxViolation, entryOf: EntryOf): Kind | undefined {
  const can = v.ignorable ?? []
  if (can.length === 1) return can[0]
  // Linux reports a refused `openat` as either: its flags decide. Judged by
  // the host alone, `cat optional.cfg` of a file it lacks was named a
  // write, and the grant made vx create an empty one.
  if (v.opened !== undefined) return v.opened
  // A probe (`access`) names no flags: a file the host has was hidden from
  // a read; one it lacks was being created.
  if (can.includes('read') && can.includes('write') && v.path !== undefined)
    return entryOf(v) !== 'missing' ? 'read' : 'write'
  return undefined
}

/**
 * A task and its declared outputs, as globs from the workspace root. In
 * the reader's `dependsOn` closure (`dependency`), a read there is ordered;
 * `vx lock` lets its key name it only where no key on the way folds that
 * task (not `folded`).
 */
export type OutputOwner = OutputOwnerOf

interface Owners {
  /** The task whose declared outputs hold an absolute path, or a directory of one. */
  of: (abs: string) => string | undefined
  /** As `of`, for a read: a dependency's output is no other task's. */
  ofRead: (abs: string) => string | undefined
  /** Whether a dependency whose key the reader's folds already declares it. */
  folded: (abs: string) => boolean
  /** Whether a write grant, as the fix spells it from the project, reaches into an owned output. */
  reached: (grant: string) => boolean
}

function ownersIn(others: readonly OutputOwner[], dirs: Dirs): Owners {
  const matchers = others.map((o) => ({
    id: o.id,
    holds: keyedBy(o.files),
    dep: o.dependency,
    folded: o.folded === true,
  }))
  const heads = others.flatMap((o) =>
    o.files
      .filter((g) => !g.startsWith('!'))
      .map((g) => {
        const h = staticPrefix(g)
        return h === '.' ? '' : h
      }),
  )
  const match = (abs: string, take: (m: (typeof matchers)[number]) => boolean) => {
    if (matchers.length === 0 || !atOrUnder(abs, dirs.root) || abs === dirs.root) return undefined
    const rel = relPosix(dirs.root, abs)
    return matchers.find((m) => take(m) && (m.holds(rel) || m.holds(`${rel}/_`)))
  }
  return {
    of: (abs) => match(abs, () => true)?.id,
    ofRead: (abs) => match(abs, (m) => m.dep !== true)?.id,
    folded: (abs) => match(abs, (m) => m.folded) !== undefined,
    reached: (grant) => {
      if (heads.length === 0 || !inProject(grant) || !(grant === '.' || grant.endsWith('/')))
        return false
      const dir = relPosix(dirs.root, path.join(dirs.project, grant))
      return heads.some((h) => dir === '' || h === dir || h.startsWith(`${dir}/`))
    },
  }
}

/** Other tasks' declared outputs, as a note of writes refused outside the project asks. */
export interface OthersOutputs {
  /** The task whose declared outputs hold an absolute path, and whether the writer depends on it. */
  of: (abs: string) => { id: string; dependency: boolean } | undefined
  /** Whether a folder grant there (absolute) would reach into one. */
  reached: (dir: string) => boolean
}

export function othersOutputsAt(
  others: readonly OutputOwner[],
  projectDir: string,
  workspaceRoot: string,
): OthersOutputs {
  const dirs = { project: toRealPath(projectDir), root: toRealPath(workspaceRoot) }
  const owners = ownersIn(others, dirs)
  // A head of `.` (`**/*.tsbuildinfo`) names no folder: `of` judges it.
  const heads = others.flatMap((o) =>
    o.files
      .filter((g) => !g.startsWith('!'))
      .map((g) => staticPrefix(g))
      .filter((h) => h !== '.' && h !== ''),
  )
  return {
    of: (abs) => {
      const id = owners.of(abs)
      if (id === undefined) return undefined
      return { id, dependency: others.find((o) => o.id === id)?.dependency === true }
    },
    reached: (dir) => {
      if (!atOrUnder(dir, dirs.root)) return false
      const rel = relPosix(dirs.root, dir)
      return (
        owners.of(dir) !== undefined ||
        heads.some((h) => rel === '' || h === rel || h.startsWith(`${rel}/`))
      )
    },
  }
}

/**
 * The note for a refused write into another task's declared output: that
 * output is its owner's, and a grant would let this task rewrite it behind
 * the task that saved it. What vx recorded, and the lock's outputs alone. A
 * readable dependency's output has its own note (`upstreamWritesHint`); one
 * outside `upstream` (behind a task between, or left out of `inputs.tasks`)
 * is named here with no edge to add. With `kind`
 * 'read', a refused read of one outside the `dependsOn` closure: only that
 * edge keys it, as `vx lock` refuses it in `inputs`. With 'missed', a
 * look for one before its owner wrote it.
 */
export function othersOutputsHint(
  violations: readonly SandboxViolation[],
  projectDir: string,
  workspaceRoot: string,
  others: readonly OutputOwner[],
  upstream: readonly string[] = [],
  kind: 'read' | 'write' | 'missed' = 'write',
): SandboxViolation | undefined {
  const dirs = { project: toRealPath(projectDir), root: toRealPath(workspaceRoot) }
  const owners = ownersIn(others, dirs)
  const ups = upstream.map(toRealPath)
  const entryOf = entriesOnce()
  const hit = new Map<string, string>()
  for (const v of violations) {
    const want = kind === 'write' ? 'write' : 'read'
    if (v.hint === true || v.path === undefined || kindOf(v, entryOf) !== want) continue
    if (ups.some((u) => atOrUnder(v.path!, u))) continue
    const id = kind === 'write' ? owners.of(v.path) : owners.ofRead(v.path)
    if (id !== undefined && !hit.has(v.path)) hit.set(v.path, id)
  }
  if (hit.size === 0) return undefined
  const named = [...hit].slice(0, 3).map(([p, id]) => `${grantPath(p, dirs)} (${id}'s)`)
  const more = hit.size > 3 ? ` and ${hit.size - 3} more` : ''
  const ids = [...new Set(hit.values())]
  // One it depends on already runs first: no edge to add (a task between,
  // or an `inputs.tasks` that leaves it out, keeps it from `upstream`).
  const unordered = ids.filter((id) => others.find((o) => o.id === id)?.dependency !== true)
  const ordered = ids.filter((id) => !unordered.includes(id))
  const many = ids.length > 1
  return {
    timestamp: new Date(),
    hint: true,
    line:
      kind === 'write'
        ? unordered.length === 0
          ? `vx: the task wrote the declared output of ${many ? 'tasks' : 'a task'} it depends ` +
            `on: ${named.join(', ')}${more}. ${ids.join(', ')} ${many ? 'write' : 'writes'} ` +
            'them: give this task its own path for what it ' +
            'writes and declare that in its outputs, or keep it from redoing that work. A write ' +
            'grant there is not the fix.'
          : `vx: the task wrote another task's declared output: ${named.join(', ')}${more}. A ` +
            'task writes only its own outputs: give it its own path for what it writes and ' +
            `declare that in its outputs, or, if it redoes that work, depend on ` +
            `${unordered.join(', ')} (\`dependsOn\`) so it runs first` +
            `${ordered.length > 0 ? ` (it depends on ${ordered.join(', ')} already)` : ''}. ` +
            'A write grant there is not the fix.'
        : kind === 'missed'
          ? `vx: the task looked for another task's declared output before it was there: ` +
            `${named.join(', ')}${more}. If it needs them, depend on ${ids.join(', ')} ` +
            '(`dependsOn`) so it runs first: that edge keys them too.'
          : `vx: the task read another task's declared output: ${named.join(', ')}${more}. If ` +
            `its output depends on them, depend on ${ids.join(', ')} (\`dependsOn\`): that edge ` +
            'keys them, and `vx lock` refuses them in inputs without it.',
  }
}

/**
 * The note for a granted read of a dependency's declared output that no key
 * on the way folds (`inputs.tasks: []` keeps the order and cuts the key
 * link): a test read `dist/` its `build` made, and once both had run, a
 * hit replayed what it made from older bytes. Linux only, as
 * `othersOutputReadsNote`.
 */
export function unkeyedOutputsHint(
  violations: readonly SandboxViolation[],
  projectDir: string,
  workspaceRoot: string,
  others: readonly OutputOwner[],
): SandboxViolation | undefined {
  const unkeyed = others.filter((o) => o.unkeyed !== undefined)
  if (unkeyed.length === 0) return undefined
  const dirs = { project: toRealPath(projectDir), root: toRealPath(workspaceRoot) }
  const owners = ownersIn(
    unkeyed.map((o) => ({ id: o.id, files: o.files })),
    dirs,
  )
  const hit = new Map<string, string>()
  for (const v of violations) {
    if (v.path === undefined || hit.has(v.path)) continue
    const id = owners.ofRead(v.path)
    if (id !== undefined) hit.set(v.path, id)
  }
  if (hit.size === 0) return undefined
  const named = [...hit].slice(0, 3).map(([p, id]) => `${grantPath(p, dirs)} (${id}'s)`)
  const more = hit.size > 3 ? ` and ${hit.size - 3} more` : ''
  const ids = [...new Set(hit.values())]
  const ownerOf = (id: string) => unkeyed.find((o) => o.id === id)
  const herein = ids.filter((id) => ownerOf(id)?.unkeyed === 'here')
  const here = [...new Set(herein.map((id) => ownerOf(id)?.via ?? id))]
  const upstream = ids.filter((id) => !herein.includes(id))
  const fixes = [
    ...(here.length > 0 ? [`count ${here.join(', ')} in \`inputs.tasks\``] : []),
    // An exact entry must be one `dependsOn` names: a task between left
    // it out, so the edge comes first.
    ...(upstream.length > 0
      ? [
          `depend on ${upstream.join(', ')} (\`dependsOn\`), as a task between leaves it out of its key`,
        ]
      : []),
  ]
  return {
    timestamp: new Date(),
    hint: true,
    line:
      `vx: the task read the declared output of a task it depends on, which its key folds ` +
      `none of: ${named.join(', ')}${more}. If its output depends on them, ${fixes.join('; ')}: ` +
      'its key then moves with theirs.',
  }
}

export function sandboxFix(
  violations: readonly SandboxViolation[],
  projectDir: string,
  workspaceRoot: string,
  mask: (text: string) => string = (t) => t,
  /**
   * The task's `inputs`, undefined when it does not cache: a write under
   * `files` is granted exactly, and a read no glob matches is named for
   * the key too, in `files` inside the project and `workspaceFiles`
   * elsewhere in the workspace. A grant alone there let an edit replay
   * the old bytes.
   */
  inputs?: Pick<InputsConfig, 'files' | 'workspaceFiles'>,
  /**
   * The dependencies' declared outputs: a write there is their task's
   * work, never a grant here (`upstreamWritesHint` says what is).
   */
  upstream: readonly string[] = [],
  /** The task's own outputs: a write under one is granted its directory. */
  outputs?: Partial<TaskOutputs>,
  /**
   * The projects nested in this one (absolute): `inputs.files` stops at
   * them, and `vx lock` refuses a glob into one, so a read there is named
   * for `inputs.workspaceFiles`.
   */
  nested: readonly string[] = [],
  /** The task's `allow.read` grants, as written: whether it may list its project (`placeheld`). */
  reads: readonly string[] = [],
  /**
   * Whether git ignores a project-relative directory. A glob reaches no
   * ignored file, so `**` keys nothing in an ignored `dist` or
   * `node_modules`, and a write there is granted its directory. Undefined:
   * git lists everything, as for a committed output.
   */
  ignored?: (dir: string) => boolean,
  /** The project's other tasks' declared outputs: a write there is never a grant here. */
  others: readonly OutputOwner[] = [],
): SandboxFix | undefined {
  const fix: Record<Kind | 'withheld' | 'inputs' | 'workspaceFiles', Set<string>> = {
    read: new Set(),
    write: new Set(),
    network: new Set(),
    systemInfo: new Set(),
    withheld: new Set(),
    inputs: new Set(),
    workspaceFiles: new Set(),
  }
  // Canonical, as a violation's path is: macOS holds `/var` for `/private/var`.
  const dirs = { project: toRealPath(projectDir), root: toRealPath(workspaceRoot) }
  const outDirs = outputDirs(outputs, dirs)
  const files = inputs?.files ?? []
  const readsInput = (dir: string): boolean =>
    files.some((g) => readsDir(g, dir) && (namesDir(g, dir) || ignored?.(dir) !== true)) &&
    !files.some((g) => dropsDir(g, dir))
  const listsProject = reads.some((g) => readsWhole(g, dirs.project))
  const output = keyedBy(outputs?.files ?? [])
  let markers: string[] | undefined
  let stores: string[] | undefined
  const entryOf = entriesOnce()
  const owners = ownersIn(others, dirs)
  const ups = upstream.map(toRealPath)
  // What each widened write grant was made for: one reaching into another
  // task's output is narrowed back to the files themselves.
  const madeFor = new Map<string, string[]>()
  const grantWrite = (grant: string, file: string | undefined): void => {
    fix.write.add(grant)
    const list = madeFor.get(grant)
    if (list === undefined) madeFor.set(grant, file === undefined ? [] : [file])
    else if (file !== undefined) list.push(file)
  }
  const keyed =
    inputs === undefined
      ? undefined
      : { files: keyedBy(inputs.files), workspaceFiles: keyedBy(inputs.workspaceFiles ?? []) }
  // A tool that took an absolute path for a relative one (Next, its
  // package.json hidden) looks up `<project>/tmp/ws/node_modules/…/package.json`
  // and every folder above it: no such file, and the fix line granted each,
  // dozens of reads. Its folders above the root count only beside one that
  // repeats the root, so a project's own `tmp/` keeps its grant.
  const doubledAs = (v: SandboxViolation): string | undefined =>
    v.path !== undefined && atOrUnder(v.path, dirs.project) && entryOf(v) === 'missing'
      ? path.join('/', path.relative(dirs.project, path.dirname(v.path)))
      : undefined
  const repeatsRoot = violations.some((v) => {
    const as = doubledAs(v)
    return as !== undefined && atOrUnder(as, dirs.root)
  })
  const doubled = (v: SandboxViolation): boolean => {
    const as = repeatsRoot ? doubledAs(v) : undefined
    return as !== undefined && as !== '/' && (atOrUnder(as, dirs.root) || atOrUnder(dirs.root, as))
  }
  // A file the task found missing and then wrote, or found missing under a
  // folder it moved into place, in a folder git ignores, is its own work,
  // never its input: `cargo build` reads the fingerprints it then writes,
  // links the binary it wrote, and probes the ignored `target` it renamed
  // into place for libraries; the fix keyed them, and the task, writing its
  // own inputs, was never saved again. Where git lists new files it is still
  // named: a default `tsconfig.json` a tool writes once is then the user's to
  // edit. Missing is the trace's ENOENT (Linux binds a file grant's folder,
  // so a refused write is on disk after the run) or the host's word (macOS).
  // A folder moved into place is Linux's: seatbelt names no move.
  const absent = new Set<string>()
  const wrote = new Set<string>()
  const movedIn: string[] = []
  for (const v of violations) {
    if (v.hint === true || v.target === undefined || v.path === undefined) continue
    const kind = kindOf(v, entryOf)
    if (kind === 'read') {
      if (/ = -1 ENOENT(?:\s|$)/.test(v.line) || entryOf(v) === 'missing') absent.add(v.path)
      continue
    }
    // Made: written, created or where a move or link lands, not its source.
    // Not a delete, a mode or a time: a file looked for and then removed is
    // no work of its own.
    if (kind !== 'write' || v.ignorable?.length !== 1 || !MAKES.test(v.line)) continue
    wrote.add(v.path)
    if (v.line.startsWith('rename')) movedIn.push(v.path)
  }
  // Written through a link to a folder the sandbox lacks (`dist -> build`
  // at the project root): a grant of the target alone leaves the link out,
  // and the write failed again with no line. A folder link granted for
  // writing binds at both spellings, so the grant is spelled through it. A
  // link to a file is granted as itself: vx lays it, and binds its target's
  // folder where it is. Not one into or in a nested project (a grant there
  // is refused).
  const inNested = (p: string): boolean => nested.some((d) => atOrUnder(p, toRealPath(d)))
  const linkOf = (v: SandboxViolation): string | undefined => {
    if (v.via === undefined || v.link === undefined) return undefined
    const link = path.join(v.via, path.relative(v.via, v.link).split(path.sep)[0]!)
    return atOrUnder(link, dirs.project) &&
      atOrUnder(v.path!, dirs.project) &&
      !inNested(link) &&
      !inNested(v.path!)
      ? link
      : undefined
  }
  const writtenAs = (v: SandboxViolation): string => {
    const link = linkOf(v)
    return link !== undefined && statOrAbsent(link)?.isDirectory() === true ? v.link! : v.path!
  }
  const fileLink = (v: SandboxViolation): string | undefined => {
    const link = linkOf(v)
    return link !== undefined && link === v.link && statOrAbsent(link)?.isDirectory() !== true
      ? link
      : undefined
  }
  const ownWork = (abs: string, rel: string): boolean =>
    absent.has(abs) &&
    (wrote.has(abs) || movedIn.some((m) => abs !== m && atOrUnder(abs, m))) &&
    ignored?.(path.posix.dirname(rel)) === true
  for (const v of violations) {
    if (v.hint === true || v.target === undefined) continue
    const kind = kindOf(v, entryOf)
    if (kind === undefined) continue
    // A host the deny list holds, or a malformed one, no allow grant admits.
    if (kind === 'network' && REFUSED_ANYWAY.test(v.line)) continue
    // A loopback host passes only an entry naming its port (task-proxy.ts),
    // reached as `localhost`; `0.0.0.0` or `::ffff:7f00:1` alone, a lock refused.
    if (kind === 'network' && LOOPBACK_REFUSED.test(v.line))
      fix.network.add(`localhost:${/:(\d+)$/.exec(v.target)?.[1]}`)
    else if (kind === 'network') fix.network.add(v.target.replace(/:\d+$/, ''))
    else if (kind === 'systemInfo') fix.systemInfo.add(v.target)
    else if (v.path === undefined) continue
    else if (isCredential(v.path, (stores ??= credentialStoresOf(os.homedir())))) {
      const rel = grantPath(v.path, dirs)
      fix.withheld.add(rel)
      // A `.env.local` a cached build reads, granted by hand after this
      // line, is still no input: a glob keys no ignored file, and an edit
      // replayed the old build. Only one on disk (a probe for a missing one
      // is no input), never an output or another task's file.
      const keyIt =
        kind === 'read' &&
        keyed !== undefined &&
        entryOf(v) === 'file' &&
        !inNested(v.path) &&
        owners.ofRead(v.path) === undefined &&
        !ups.some((u) => atOrUnder(v.path!, u))
      if (keyIt && inProject(rel)) {
        if (!output(rel) && !keyed.files(rel)) fix.inputs.add(taskGlobOf(rel))
      } else if (keyIt && atOrUnder(v.path, dirs.root)) {
        const wsRel = relPosix(dirs.root, v.path)
        if (!keyed.workspaceFiles(wsRel)) fix.workspaceFiles.add(taskGlobOf(wsRel))
      }
    } else if (kind === 'read') {
      if (doubled(v)) continue
      const rel = grantPath(v.path, dirs)
      // The link the task opened lies in a directory the sandbox lacks: the
      // target alone stays unreachable, and the fix named it again forever.
      // A grant naming a link to a file lays it as the link it is; its
      // directory granted every file beside it unkeyed, at the project root
      // `.`. A link to a directory is bound as its target, all of it, so
      // that one keeps its directory's grant.
      const link =
        v.via === undefined || v.link === undefined
          ? undefined
          : path.join(v.via, path.relative(v.via, v.link).split(path.sep)[0]!)
      const own = grantFor(v.path, dirs, 'read')
      // The target the task already grants is no line of its own, nor a
      // host file outside the workspace and home, there inside already
      // (`/usr/bin/python3` of a venv's link): a grant that holds on one
      // machine alone.
      const hostOnly = !atOrUnder(v.path, dirs.root) && !atOrUnder(v.path, toRealPath(os.homedir()))
      if (v.via === undefined || !(reads.includes(own) || hostOnly)) fix.read.add(own)
      if (v.via !== undefined)
        fix.read.add(
          grantFor(
            link !== undefined && lstatOrAbsent(toRealPath(link))?.isFile() === true ? link : v.via,
            dirs,
            'read',
          ),
        )
      if (keyed === undefined) continue
      // The link is an input as its target is: keyed by the target alone, a
      // link moved to another file replayed the old bytes. Not where an input
      // is refused (an output, a `.git`), or the fix line named it forever.
      if (link !== undefined) {
        const linkRel = grantPath(link, dirs)
        const target = toRealPath(link)
        const refused =
          [link, target].some(
            (p) =>
              relPosix(dirs.root, p).split('/').includes('.git') ||
              owners.ofRead(p) !== undefined ||
              owners.folded(p) ||
              ups.some((u) => atOrUnder(p, u)),
          ) ||
          (inProject(linkRel) && (output(linkRel) || outDirs.includes(linkRel)))
        if (refused) {
          // Keyed by its target alone.
        } else if (
          inProject(linkRel) &&
          atOrUnder(target, dirs.project) &&
          !inNested(target) &&
          !inNested(link)
        ) {
          if (!keyed.files(linkRel)) fix.inputs.add(taskGlobOf(linkRel))
        } else if (atOrUnder(link, dirs.root) && lstatOrAbsent(target)?.isFile() === true) {
          // A link to a file elsewhere keys that file's bytes in
          // `workspaceFiles`. One to a folder there would key all of it,
          // ignored files and another project's build too: the target alone.
          const wsRel = relPosix(dirs.root, link)
          if (!keyed.workspaceFiles(wsRel)) fix.workspaceFiles.add(taskGlobOf(wsRel))
        }
      }
      // Another task's output, not a dependency's: if the output depends on
      // it, the edge keys it (`othersOutputsHint`). Named in workspaceFiles,
      // `vx lock` refused it and the fix named it again forever.
      if (owners.ofRead(v.path) !== undefined && !ups.some((u) => atOrUnder(v.path!, u))) continue
      // A dependency's output its key already folds (a task between holds
      // its edge): the read grant is the fix, and `vx lock` refuses it in
      // inputs, so a follower of the line looped.
      if (owners.folded(v.path)) continue
      // A repository is no input: git lists nothing in one, so no glob keys
      // it, and `vx lock` refuses a `.git` segment at any depth (Next probes
      // the project's own `.git`).
      if (relPosix(dirs.root, v.path).split('/').includes('.git')) continue
      // The task's own output, gone with the clean before the run, is never
      // its input: tsc reads its old build info before writing it. A file
      // there at the end (committed, spared by the clean) is still named.
      if (inProject(rel) && output(rel) && entryOf(v) === 'missing') continue
      // So is the folder an output glob names (`dist` of `dist/**`), there or
      // not (the clean empties it): Vite checks it to empty it, the fix keyed
      // it, and `vx lock` refused the input as the task's own output, so a
      // follower looped.
      if (outDirs.includes(rel)) continue
      if (inProject(rel) && !nested.some((d) => atOrUnder(v.path!, toRealPath(d)))) {
        if (ownWork(v.path, rel)) continue
        // The project itself as an entry is refused by `vx lock`: its
        // listing is keyed by everything under it.
        if (!keyed.files(rel) && !keysContents(keyed.files, rel, v, entryOf))
          fix.inputs.add(rel === '.' ? '**' : taskGlobOf(rel))
      } else if (atOrUnder(v.path, dirs.root) && v.path !== dirs.root) {
        const wsRel = relPosix(dirs.root, v.path)
        if (!keyed.workspaceFiles(wsRel)) fix.workspaceFiles.add(taskGlobOf(wsRel))
      }
    } else if (upstream.some((u) => atOrUnder(v.path!, toRealPath(u)))) continue
    else if (owners.of(v.path) !== undefined) continue
    else if (misrooted(v.path, dirs) !== undefined) {
      // No write grant: the files belong where the tool missed its root.
      // What it looked for is the grant (`misrootedWriteHint`).
      markers ??= rootMarkers(dirs)
      for (const m of markers) {
        fix.read.add(grantFor(m, dirs, 'read'))
        const wsRel = relPosix(dirs.root, m)
        if (keyed !== undefined && !keyed.workspaceFiles(wsRel))
          fix.workspaceFiles.add(taskGlobOf(wsRel))
      }
    } else if (rootFile(v, dirs)) continue
    else if (
      (/^(?:symlink|link|mknod)/.test(v.line) && entryOf(v) === 'missing') ||
      v.line.includes(' = a link or move ') ||
      v.line.startsWith('rename')
    ) {
      // A link or node the task makes: a literal grant has vx make an empty
      // file there first, and `ln -s src lnk` then failed "File exists". Its
      // directory is the grant, the project as `.`. So is where a move or
      // link lands: a file bound in place is no name a rename can replace.
      const at = writtenAs(v)
      const dir = path.dirname(at)
      grantWrite(dir === dirs.project ? '.' : writeGrant(dir, dirs, true, readsInput, outDirs), at)
    } else if (fileLink(v) !== undefined) {
      grantWrite(grantPath(fileLink(v)!, dirs), v.path)
    } else {
      const isDir = v.line.startsWith('mkdir') || entryOf(v) === 'dir'
      const at = writtenAs(v)
      const grant = writeGrant(at, dirs, isDir, readsInput, outDirs)
      grantWrite(
        !isDir && listsProject && path.dirname(at) === dirs.project && placeheld(v, output, entryOf)
          ? '.'
          : grant,
        isDir ? undefined : at,
      )
    }
  }
  for (const [grant, made] of madeFor) {
    if (!owners.reached(grant)) continue
    fix.write.delete(grant)
    for (const f of made) fix.write.add(grantPath(f, dirs))
  }
  // A refused `mkdir` and the file the task then failed to open under it
  // (a test's new snapshot): the directory's grant covers the file.
  // Each by its ancestors in a set, not every pair: a task reading 20,000
  // hidden files spent 13 s here after it ended.
  for (const k of ['read', 'write'] as const) {
    const dirsNamed = new Set([...fix[k]].filter((g) => g.endsWith('/')))
    // `dist` beside `dist/` (`rm -rf dist; mkdir dist`): a literal is a file
    // vx makes before the run, where `dist/` then finds no directory.
    for (const g of fix[k])
      if (dirsNamed.has(`${g}/`) || ancestors(g, true).some((d) => d !== g && dirsNamed.has(d)))
        fix[k].delete(g)
  }
  // A missing package's folder and the file probed in it (a resolver's
  // stat of `../b`, then `../b/package.json`): a read grant, or an input
  // entry, naming a path covers what lies under it.
  for (const k of ['read', 'workspaceFiles'] as const) {
    const named = new Set([...fix[k]].filter(isLiteralPattern))
    for (const g of fix[k]) if (ancestors(g, false).some((d) => named.has(d))) fix[k].delete(g)
  }
  // A tool that makes a directory atomically makes `<name><random>` first and
  // renames it (`cargo build`'s `targetoAvQw2`). With `<name>/` granted, vx
  // makes it before the run and the tool makes no temp; granted, the temp's
  // name was an empty directory vx made in the project every run.
  const writeDirs = new Set([...fix.write].filter((g) => g.endsWith('/')))
  for (const g of writeDirs) {
    const temp = g.slice(0, -1)
    for (let n = 6; n <= 8; n++) {
      const d = `${temp.slice(0, -n)}/`
      if (d !== g && writeDirs.has(d) && isTempOf(temp, d.slice(0, -1))) {
        fix.write.delete(g)
        break
      }
    }
  }
  // A write grant reads too: a read it covers is no grant of its own.
  const bare = (g: string): string => g.replace(/\\(.)/g, '$1')
  const writes = [...fix.write].map(bare)
  for (const g of fix.read) {
    const r = bare(g)
    if (writes.some((w) => w === r || w === `${r}/` || (w.endsWith('/') && r.startsWith(w))))
      fix.read.delete(g)
  }
  // The project named whole (`placeheld`, a listing of its directory) covers
  // every grant of that kind in it.
  for (const k of ['read', 'write'] as const)
    if (fix[k].has('.')) for (const g of fix[k]) if (g !== '.' && inProject(g)) fix[k].delete(g)
  const out: SandboxFix = {}
  for (const k of Object.keys(fix) as (keyof SandboxFix)[])
    if (fix[k].size > 0) out[k] = [...new Set([...fix[k]].map(mask))].sort()
  return Object.keys(out).length > 0 ? out : undefined
}

/** A refused call that makes a file: Linux's syscall, or seatbelt's create. */
const MAKES = /^(?:openat2?|open|creat|rename\w*|link\w*|symlink\w*|mknod\w*)\(|file-write-create/

/**
 * The prefixes of `g` that end where a `/` is: with it (`a/`, `a/b/`) or
 * without (`a`, `a/b`).
 */
function ancestors(g: string, withSlash: boolean): string[] {
  const out: string[] = []
  for (let i = g.indexOf('/'); i !== -1; i = g.indexOf('/', i + 1))
    out.push(g.slice(0, withSlash ? i + 1 : i))
  return out
}

/**
 * Whether `temp` is `name` and a temp suffix in the same directory: 6 to 8
 * of `[A-Za-z0-9_]`, as Rust's tempfile, Node's `mkdtemp` and Python's
 * `mkdtemp` add, with an uppercase letter, digit or `_` among them so a
 * word (`dist` beside `distribution`) is no temp.
 */
function isTempOf(temp: string, name: string): boolean {
  if (!temp.startsWith(name)) return false
  const suffix = temp.slice(name.length)
  return /^[A-Za-z0-9_]{6,8}$/.test(suffix) && /[A-Z0-9_]/.test(suffix)
}

/**
 * The files a tool looks up the tree for to find the workspace root: the
 * package managers' lockfiles (Next's tracing root, `findRootDir`). Not
 * `package.json`: every project has its own, so a find-up for it stops in
 * the project.
 */
const ROOT_MARKERS = [
  'bun.lock',
  'bun.lockb',
  'package-lock.json',
  'npm-shrinkwrap.json',
  'pnpm-lock.yaml',
  'yarn.lock',
]

/**
 * Where a write in the project lands in an installed package's files, or
 * the store holding them, that a directory above the project holds too:
 * the project-relative path of that package (or store) in the directory
 * above. A tool that finds its root by a file it looks up the tree for, and
 * the sandbox hides, takes the project for the root and writes
 * there what belongs above: `next build`'s standalone copy wrote
 * `node_modules/.bun/next@…/…` under the app, and the write grant the fix
 * named gave a green, cached build whose server could not start
 * (2026-11-12). Undefined for any other write.
 */
function misrooted(abs: string, dirs: Dirs): string | undefined {
  if (dirs.project === dirs.root || !atOrUnder(abs, dirs.project)) return undefined
  const parts = relPosix(dirs.project, abs).split('/')
  let end = -1
  for (let i = 0; i < parts.length - 1; i++) {
    if (parts[i] !== 'node_modules') continue
    const name = parts[i + 1]!
    if (STORES.has(name)) end = i + 2
    else if (/^[^._]/.test(name)) end = Math.min(parts.length, i + (name.startsWith('@') ? 3 : 2))
    if (end !== -1) break
  }
  if (end === -1) return undefined
  const held = parts.slice(0, end).join('/')
  for (let dir = path.dirname(dirs.project); atOrUnder(dir, dirs.root); dir = path.dirname(dir)) {
    if (lstatOrAbsent(path.join(dir, held)) !== undefined)
      return relPosix(dirs.project, path.join(dir, held))
    if (dir === dirs.root) break
  }
  return undefined
}

/** The package stores under `node_modules`: bun's isolated linker's, pnpm's. */
const STORES = new Set(['.bun', '.pnpm'])

/** The root markers on this machine above the project, up to the workspace root. */
function rootMarkers(dirs: Dirs): string[] {
  const out: string[] = []
  for (let dir = path.dirname(dirs.project); atOrUnder(dir, dirs.root); dir = path.dirname(dir)) {
    for (const m of ROOT_MARKERS) {
      const p = path.join(dir, m)
      if (lstatOrAbsent(p)?.isFile() === true) out.push(p)
    }
    if (dir === dirs.root) break
  }
  return out
}

/**
 * Linux: a refused write of a file in the workspace root (`.eslintcache`,
 * `tsconfig.tsbuildinfo` of a single-package workspace). Its grant, and
 * `'.'`, bind the root, which vx refuses for `.git`: the fix named a grant
 * the next run turned down. Seatbelt grants the file alone.
 */
function rootFile(v: SandboxViolation, dirs: Dirs): boolean {
  return (
    process.platform === 'linux' &&
    v.path !== undefined &&
    path.dirname(v.path) === dirs.root &&
    !v.line.startsWith('mkdir') &&
    lstatOrAbsent(v.path)?.isDirectory() !== true
  )
}

/** The note for writes `rootFile` names, which `sandboxFix` grants no write for. */
export function rootFileWriteHint(
  violations: readonly SandboxViolation[],
  projectDir: string,
  workspaceRoot: string,
): SandboxViolation | undefined {
  const dirs = { project: toRealPath(projectDir), root: toRealPath(workspaceRoot) }
  const entryOf = entriesOnce()
  const files = [
    ...new Set(
      violations
        .filter((v) => v.hint !== true && kindOf(v, entryOf) === 'write' && rootFile(v, dirs))
        .map((v) => path.basename(v.path!)),
    ),
  ]
  if (files.length === 0) return undefined
  const shown = files.slice(0, 3).join(', ')
  const more = files.length > 3 ? ` and ${files.length - 3} more` : ''
  return {
    timestamp: new Date(),
    hint: true,
    line:
      `vx: no write grant covers a file in the workspace root (${shown}${more}): a file's grant ` +
      `binds its directory, and the root holds .git. Have the tool write it in a directory ` +
      `(its cache or output option), and grant that directory` +
      (dirs.project === dirs.root
        ? ', or let the task write the root: `sandbox: { allow: { writeRoot: true } }`.'
        : '.'),
  }
}

/**
 * The note for writes `misrooted` names, which `sandboxFix` grants no
 * write for: the tool missed its root, and what it looks for is the
 * grant. Undefined when there is none.
 */
export function misrootedWriteHint(
  violations: readonly SandboxViolation[],
  projectDir: string,
  workspaceRoot: string,
): SandboxViolation | undefined {
  const dirs = { project: toRealPath(projectDir), root: toRealPath(workspaceRoot) }
  const written: string[] = []
  const held = new Set<string>()
  const entryOf = entriesOnce()
  for (const v of violations) {
    if (v.hint === true || v.path === undefined || kindOf(v, entryOf) !== 'write') continue
    const at = misrooted(v.path, dirs)
    if (at === undefined) continue
    written.push(relPosix(dirs.project, v.path))
    held.add(at)
  }
  if (written.length === 0) return undefined
  const shown = written.slice(0, 3).join(', ')
  const more = written.length > 3 ? ` and ${written.length - 3} more` : ''
  const markers = rootMarkers(dirs).map(
    (m) => `'${grantFor(m, dirs, 'read').replace(/[\\']/g, '\\$&')}'`,
  )
  const said =
    `vx: the task wrote installed packages' files under the project (${shown}${more}), which ` +
    `${[...held].slice(0, 2).join(', ')} holds: it took the project for its root, as a tool ` +
    `does that finds its root by a file the sandbox hides. A write grant there is not the fix`
  return {
    timestamp: new Date(),
    hint: true,
    line:
      markers.length === 0
        ? `${said}; grant a read of the file it looks for above the project.`
        : `${said}; grant what it looks for: \`allow: { read: [${markers.join(', ')}] }\`.`,
  }
}
