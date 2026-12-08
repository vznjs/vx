// The `exec.sandbox.allow` entries that would have granted what a failed
// task was denied, so the report names the line to add (CLI, JSON)
// rather than leaving the user to turn absolute paths into grants. Built on
// the failure path only: a passing run never calls it.

import os from 'node:os'
import path from 'node:path'
import type { InputsConfig, TaskOutputs } from '../config.js'
import type { SandboxViolation } from '../exec/index.js'
import { atOrUnder, MOUNT_WILDCARDS, toRealPath } from './paths.js'
import type { SandboxFix } from '../graph/index.js'
import {
  braceAlternatives,
  grantPrefix,
  isLiteralPattern,
  lstatOrAbsent,
  relPosix,
  staticPrefix,
  taskGlobOf,
} from '../util/index.js'
import { credentialStorePaths } from './request.js'

type Kind = Exclude<keyof SandboxFix, 'withheld' | 'inputs' | 'workspaceFiles'>

// A denial in a credential store is never turned into a grant: an agent
// applies the fix as given, so a dependency probing ~/.ssh would get
// its grant suggested and applied (Security, 2026-10-12). The stores are
// the ones the sandbox denies: a hand copy here missed half of them.
// `stores` is listed once a fix: listed per violation, 40,000 refused
// writes held vx's loop 1.4 s, past half a DTE worker's 6 s silence.
function isCredential(abs: string, stores: readonly string[]): boolean {
  const base = path.basename(abs)
  if (base === '.env' || base.startsWith('.env.')) return true
  return stores.some((d) => abs === d || abs.startsWith(d + path.sep))
}

/** Where a fix is spelled from: the project's and the workspace root's canonical dirs. */
interface Dirs {
  project: string
  root: string
}

/**
 * A path as a grant names it, unescaped: project-relative inside the
 * workspace (`../a/x.js`: an absolute one holds only on the machine that
 * printed it), `~/…` under home, else absolute.
 */
function grantPath(abs: string, dirs: Dirs): string {
  if (atOrUnder(abs, dirs.root)) return relPosix(dirs.project, abs) || '.'
  const home = os.homedir()
  return abs.startsWith(home + path.sep) ? `~/${abs.slice(home.length + 1)}` : abs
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
  const at = (base: string, g: string) => grantPath(path.join(base, grantPrefix(g)), dirs)
  return [
    ...(outputs?.files ?? []).map((g) => at(dirs.project, g)),
    ...(outputs?.workspaceFiles ?? []).map((g) => at(dirs.root, g)),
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
  const segs = g.replace(/^\.\//, '').split('/')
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
    const a = alt.replace(/^\.\//, '').replace(/\/+$/, '')
    const p = isLiteralPattern(a) ? a : staticPrefix(a).replace(/^\.$/, '')
    return p !== '' && (p === dir || dir.startsWith(`${p}/`) || p.startsWith(`${dir}/`))
  })
}

/** Whether input glob `g` is a `!dir/**` that takes back all of `dir`. */
function dropsDir(g: string, dir: string): boolean {
  const head = /^!(?:\.\/)?(.+)\/\*\*(?:\/\*)?$/.exec(g)?.[1]
  return (
    head !== undefined && isLiteralPattern(head) && (dir === head || dir.startsWith(`${head}/`))
  )
}

const inProject = (grant: string): boolean =>
  !grant.startsWith('~/') && !path.isAbsolute(grant) && grant !== '..' && !grant.startsWith('../')

/** Whether a path is one the globs, relative to the same directory, match. */
function keyedBy(globs: readonly string[]): (rel: string) => boolean {
  const strip = (g: string) => g.replace(/^\.\//, '')
  const take = globs.filter((g) => !g.startsWith('!')).map((g) => new Bun.Glob(strip(g)))
  const drop = globs.filter((g) => g.startsWith('!')).map((g) => new Bun.Glob(strip(g.slice(1))))
  return (rel) => take.some((g) => g.match(rel)) && !drop.some((g) => g.match(rel))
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
    else if (isCredential(v.path, (stores ??= credentialStorePaths(os.homedir()))))
      fix.withheld.add(grantPath(v.path, dirs))
    else if (kind === 'read') {
      if (doubled(v)) continue
      const rel = grantPath(v.path, dirs)
      fix.read.add(grantFor(v.path, dirs, 'read'))
      // The link the task opened lies in a directory the sandbox lacks: the
      // target alone stays unreachable, and the fix named it again forever.
      if (v.via !== undefined) fix.read.add(grantFor(v.via, dirs, 'read'))
      if (keyed === undefined) continue
      // A repository is no input: git lists nothing in one, so no glob keys
      // it, and `vx lock` refuses a `.git` segment at any depth (Next probes
      // the project's own `.git`).
      if (relPosix(dirs.root, v.path).split('/').includes('.git')) continue
      if (inProject(rel) && !nested.some((d) => atOrUnder(v.path!, toRealPath(d)))) {
        // The project itself as an entry is refused by `vx lock`: its
        // listing is keyed by everything under it.
        if (!keyed.files(rel) && !keysContents(keyed.files, rel, v, entryOf))
          fix.inputs.add(rel === '.' ? '**' : taskGlobOf(rel))
      } else if (atOrUnder(v.path, dirs.root) && v.path !== dirs.root) {
        const wsRel = relPosix(dirs.root, v.path)
        if (!keyed.workspaceFiles(wsRel)) fix.workspaceFiles.add(taskGlobOf(wsRel))
      }
    } else if (isPerRunTemp(v)) continue
    else if (upstream.some((u) => atOrUnder(v.path!, toRealPath(u)))) continue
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
    else if (isTimeNamed(v.path) || bundledName(path.basename(v.path)) !== undefined) {
      const grant = writeGrant(path.dirname(v.path), dirs, true, readsInput, outDirs)
      fix.write.add(grant === './' ? (timeGlob(path.basename(v.path)) ?? grant) : grant)
    } else if (
      (/^(?:symlink|link|mknod)/.test(v.line) && entryOf(v) === 'missing') ||
      v.line.includes(' = a link or move ') ||
      v.line.startsWith('rename')
    ) {
      // A link or node the task makes: a literal grant has vx make an empty
      // file there first, and `ln -s src lnk` then failed "File exists". Its
      // directory is the grant, the project as `.`. So is where a move or
      // link lands: a file bound in place is no name a rename can replace.
      const dir = path.dirname(v.path)
      fix.write.add(dir === dirs.project ? '.' : writeGrant(dir, dirs, true, readsInput, outDirs))
    } else {
      const isDir = v.line.startsWith('mkdir') || entryOf(v) === 'dir'
      const grant = writeGrant(v.path, dirs, isDir, readsInput, outDirs)
      fix.write.add(
        !isDir &&
          listsProject &&
          path.dirname(v.path) === dirs.project &&
          placeheld(v, output, entryOf)
          ? '.'
          : grant,
      )
    }
  }
  // A refused `mkdir` and the file the task then failed to open under it
  // (a test's new snapshot): the directory's grant covers the file.
  for (const k of ['read', 'write'] as const) {
    const dirsNamed = [...fix[k]].filter((g) => g.endsWith('/'))
    // `dist` beside `dist/` (`rm -rf dist; mkdir dist`): a literal is a file
    // vx makes before the run, where `dist/` then finds no directory.
    for (const g of fix[k])
      if (dirsNamed.some((d) => d !== g && (g.startsWith(d) || `${g}/` === d))) fix[k].delete(g)
  }
  // A tool that makes a directory atomically makes `<name><random>` first and
  // renames it (`cargo build`'s `targetoAvQw2`). With `<name>/` granted, vx
  // makes it before the run and the tool makes no temp; granted, the temp's
  // name was an empty directory vx made in the project every run.
  const writeDirs = [...fix.write].filter((g) => g.endsWith('/'))
  for (const g of writeDirs)
    if (writeDirs.some((d) => d !== g && isTempOf(g.slice(0, -1), d.slice(0, -1))))
      fix.write.delete(g)
  // The project named whole (`placeheld`, a listing of its directory) covers
  // every grant of that kind in it.
  for (const k of ['read', 'write'] as const)
    if (fix[k].has('.')) for (const g of fix[k]) if (g !== '.' && inProject(g)) fix[k].delete(g)
  const out: SandboxFix = {}
  for (const k of Object.keys(fix) as (keyof SandboxFix)[])
    if (fix[k].size > 0) out[k] = [...new Set([...fix[k]].map(mask))].sort()
  return Object.keys(out).length > 0 ? out : undefined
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

// Bun names a temp `.<prefix><hash in hex>-<8 hex>.<ext>`, a new name each run:
// `bun build --compile`'s `.<hex>-<n>.bun-build`, `bun pm pack`'s
// `.bun-pack.<hex>-<n>.tmp`. A grant naming one failed the next run on
// another, and a Linux grant is a mount, so a glob grant covers no file
// made later. Not a directory: `bun build --compile` extracts a runtime
// into `.<hex>-<n>.tmp/`, which the task must write (schema.md grants
// `.*.tmp/**`). Group 1 is the name before the hash (`bun-pack.`), 2 the extension.
const BUN_TEMP = /^\.((?:[\w-]+\.)?)[0-9a-f]{12,16}-[0-9a-fA-F]{8}(\.[\w-]+)$/
// Python's `tempfile.mkdtemp` names a directory `<prefix><8 of [a-z0-9_]>`,
// a new name each run: pytest stages its cache as `pytest-cache-files-<8>`
// and renames it `.pytest_cache`. Refused, no rename named what it becomes,
// and each grant failed the next run on another name, leaving an empty
// directory in the project. A digit or `_` among the 8 tells it from a word.
const PY_TEMP_DIR = /^(.*[-_.])([a-z0-9_]{8})$/
const isPyTempDir = (base: string): boolean => {
  const m = PY_TEMP_DIR.exec(base)
  return m !== null && /[0-9_]/.test(m[2]!)
}
const isPerRunTemp = (v: SandboxViolation): boolean => {
  if (v.path === undefined) return false
  const base = path.basename(v.path)
  return v.line.startsWith('mkdir') ? isPyTempDir(base) : BUN_TEMP.test(base)
}

/** The `ignore` glob for a per-run temp's name: `*.bun-build`, `.bun-pack.*.tmp`, `pytest-cache-files-*`. */
function perRunGlob(base: string): string {
  const bun = BUN_TEMP.exec(base)
  if (bun === null) return `${PY_TEMP_DIR.exec(base)![1]}*`
  const [, prefix, ext] = bun
  return `${prefix === '' ? '' : `.${prefix}`}*${ext}`
}

// A name holding a millisecond clock (13 digits, until 2286) is new each
// run, as vite's `vite.config.ts.timestamp-<ms>-<hex>.mjs`: granted by
// name, the next run failed on the next. Its directory is the grant.
const isTimeNamed = (abs: string): boolean => /(?:^|\D)\d{13}(?:\D|$)/.test(path.basename(abs))

// A config bundled beside it under a new name each run: bundle-require's
// (tsup) `tsup.config.bundled_<up to 13 of base 36>.mjs`, rollup's
// `rollup.config-<uuid>.mjs`. Granted by name, the next run failed on the
// next; granted its directory, the project was writable whole. Group 1 is
// the fixed name before the random part, 2 the extension.
const BUNDLED = [
  /^(.+\.bundled_)[a-z0-9]{1,13}(\.[cm]?js)$/,
  /^(.+-)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(\.[cm]?js)$/,
]
const bundledName = (base: string): RegExpExecArray | undefined =>
  BUNDLED.map((re) => re.exec(base)).find((m) => m !== null) ?? undefined

/**
 * A time-named file in the project itself as a glob from its clock on,
 * keeping its extension (`vite.config.ts.timestamp-*.mjs`): its directory,
 * vite 5's config beside `vite.config.ts`, was the whole project. Undefined
 * when the fixed part holds a character a grant cannot name literally.
 */
function timeGlob(base: string): string | undefined {
  const bundled = bundledName(base)
  if (bundled !== undefined)
    return isLiteralPattern(bundled[1]! + bundled[2]!) ? `${bundled[1]}*${bundled[2]}` : undefined
  const at = /(?:^|\D)(\d{13})(?:\D|$)/.exec(base)
  if (at === null) return undefined
  const start = at.index + at[0].indexOf(at[1]!)
  const ext = path.extname(base)
  const tail = base.length - ext.length >= start + 13 ? ext : ''
  const glob = `${base.slice(0, start)}*${tail}`
  return isLiteralPattern(glob.replace('*', '')) ? glob : undefined
}

/**
 * The note for a write refused at a per-run temp name, which `sandboxFix`
 * grants no path for: the `ignore` glob the docs give (config.ts
 * `SandboxConfig.ignore`), from the project. Undefined when there is none.
 */
export function perRunWriteHint(
  violations: readonly SandboxViolation[],
  projectDir: string,
  workspaceRoot: string,
): SandboxViolation | undefined {
  const dirs = { project: toRealPath(projectDir), root: toRealPath(workspaceRoot) }
  const globs = new Set<string>()
  const entryOf = entriesOnce()
  for (const v of violations)
    if (
      v.hint !== true &&
      v.path !== undefined &&
      isPerRunTemp(v) &&
      kindOf(v, entryOf) === 'write'
    ) {
      const rel = grantPath(v.path, dirs)
      const dir = path.posix.dirname(rel)
      const glob = perRunGlob(path.posix.basename(rel))
      globs.add(dir === '.' ? glob : `${dir}/${glob}`)
    }
  if (globs.size === 0) return undefined
  const list = [...globs].sort().map((g) => `'${g.replace(/[\\']/g, '\\$&')}'`)
  return {
    timestamp: new Date(),
    hint: true,
    line:
      `vx: a temp name a tool makes anew each run (bun build --compile's, bun pm pack's, ` +
      `pytest's cache) cannot be granted; ` +
      `ignore it instead: \`sandbox: { ignore: { write: [${list.join(', ')}] } }\`.`,
  }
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
      `(its cache or output option), and grant that directory.`,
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
