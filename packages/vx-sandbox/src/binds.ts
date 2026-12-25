// Write grants as bwrap can honour them, and the SRT custom config built
// from the resolved policy: a file-shaped grant widened to its directory,
// a read grant punched around the write grants inside it, the network
// lists SRT insists on receiving in full.

import {
  existsSync,
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  rmdirSync,
  utimesSync,
  statSync,
  symlinkSync,
  unlinkSync,
  type Stats,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { rootConfigPaths } from './deny-scan.js'
import { viewStage } from './tmp.js'
import { sandboxHost } from '@vzn/vx'
import type { ResolvedSandboxConfig, SandboxedRunArgs } from '@vzn/vx'

const {
  atOrUnder,
  globOf,
  isUnderAny,
  localBindingOn,
  namedHead,
  namedPath,
  sandboxReads,
  wildcardAt,
  toRealPath,
  unique,
  lstatOrAbsent,
  notify,
  statOrAbsent,
  UserError,
  dropStage,
  holdStage,
  relPosix,
  removeStage,
  renameDirAcross,
  shellQuote,
} = sandboxHost

type SrtModule = typeof import('@anthropic-ai/sandbox-runtime')
type SrtTaskConfig = NonNullable<Parameters<SrtModule['SandboxManager']['wrapWithSandbox']>[2]>

/**
 * SRT's per-task config as vx builds it: every path a plain string. SRT
 * also takes `{ path, literal: true }`; vx spells literals itself.
 */
export type TaskSandboxConfig = Omit<SrtTaskConfig, 'filesystem'> & {
  filesystem?: {
    denyRead: string[]
    allowRead?: string[]
    allowWrite: string[]
    denyWrite: string[]
    allowGitConfig?: boolean
  }
}

/**
 * Write grants as bwrap can actually honour them.
 *
 * A grant naming a FILE becomes a bwrap file bind, and you cannot rename
 * onto an active mount point: any tool that writes its output by staging
 * beside it and renaming — `bun build --compile`, most compilers, every
 * atomic writer — dies with EBUSY. Minimal repro, 2026-09-05: under
 * `bwrap --bind /w/dist/out.bin /w/dist/out.bin`, `mv /w/s /w/dist/out.bin`
 * is "Device or resource busy"; binding `/w/dist` instead succeeds.
 *
 * So on Linux a file-shaped grant is widened to its directory. That IS a
 * widening — the task may write its siblings, and read them unrefused
 * (`widenedEntries` has those reads reported) — and it is the narrowest
 * grant the mechanism can express: the alternative is a declared output
 * the task cannot produce. macOS needs none of this (seatbelt matches
 * paths, it does not mount), so the grant stays exact there.
 */
export function bindableWrites(paths: readonly string[]): string[] {
  if (process.platform !== 'linux') return [...paths]
  return unique(paths.filter((p) => !holdsBackslash(p)).map(bindOf))
}

/**
 * Linux: each write grant spelled through a link in the project, as the
 * bind that puts it where the task names it: `[source, at]`, the grant's
 * own bind and its twin under the link. A file grant binds its directory,
 * so its twin is the link's; a grant naming a link to a file needs none:
 * the link is laid as one (`linkedReads`). SRT skips a write path that is
 * a sibling link (it reads one as leaving its tree), so vx lays these
 * itself (`withLinkedWrites`).
 */
export function linkedWriteBinds(
  linked: ResolvedSandboxConfig['linkedWrites'],
): Array<readonly [string, string]> {
  if (process.platform !== 'linux' || linked === undefined) return []
  const out: Array<readonly [string, string]> = []
  for (const { link, target } of linked) {
    if (holdsBackslash(target) || holdsBackslash(link)) continue
    // The grant names the link itself (`out.txt -> build/out.txt`): its
    // target's folder bound at the link's covered every file beside it, at
    // the project root the whole project, sources gone. The link is laid as
    // a link (`linkedReads`), and the target's folder is bound where it is.
    // Judged as `resolveSandboxConfig` judged it, when it laid the link.
    if (
      lstatOrAbsent(link)?.isSymbolicLink() === true &&
      statOrAbsent(target)?.isDirectory() !== true
    )
      continue
    const source = bindOf(target)
    const at = source === target ? link : path.dirname(link)
    if (at !== source && !out.some(([, a]) => a === at)) out.push([source, at])
  }
  return out
}

/**
 * Linux: SRT's bwrap line with each `linkedWriteBinds` pair bound last,
 * before the `--` that ends bwrap's options: after the masks and the read
 * grants, so none lands over it. The link's directory is then a mount of
 * its target, writable as the grant is.
 */
export function withLinkedWrites(
  wrapped: string,
  binds: ReadonlyArray<readonly [string, string]>,
): string {
  if (binds.length === 0) return wrapped
  for (const m of wrapped.matchAll(SHELL_WORD)) {
    if (m[0] !== '--') continue
    const words = binds.map(([s, a]) => `--bind ${shellQuote(s)} ${shellQuote(a)} `).join('')
    return `${wrapped.slice(0, m.index)}${words}${wrapped.slice(m.index)}`
  }
  return wrapped
}

/**
 * Linux: the links `punchWritePaths` handed over as read grants, taken out
 * of `allowRead` and returned as `[text, at]`, each laid by vx as the link
 * it is (`withPunchedLinks`). SRT binds a read path by what it resolves
 * to, so a link there was a plain directory inside the sandbox. A grant
 * the punch did not make (in `granted`) is left as it is.
 */
export function punchedLinks(
  granted: readonly string[],
  allowRead: string[],
): Array<readonly [string, string]> {
  if (process.platform !== 'linux') return []
  const whole = new Set(granted)
  const out: Array<readonly [string, string]> = []
  for (let i = allowRead.length - 1; i >= 0; i--) {
    const at = allowRead[i]!
    if (whole.has(at)) continue
    let text: string
    try {
      text = readlinkSync(at)
    } catch {
      // Not a link: a bind.
      continue
    }
    out.push([text, at])
    allowRead.splice(i, 1)
  }
  return out
}

/**
 * Linux: SRT's bwrap line with each `punchedLinks` pair laid as a link,
 * before the `--` that ends bwrap's options and before the masks'
 * read-only remount (`readOnlyMasks`), which would refuse it.
 */
export function withPunchedLinks(
  wrapped: string,
  links: ReadonlyArray<readonly [string, string]>,
): string {
  if (links.length === 0) return wrapped
  for (const m of wrapped.matchAll(SHELL_WORD)) {
    if (m[0] !== '--') continue
    const words = links.map(([t, a]) => `--symlink ${shellQuote(t)} ${shellQuote(a)} `).join('')
    return `${wrapped.slice(0, m.index)}${words}${wrapped.slice(m.index)}`
  }
  return wrapped
}

/**
 * Linux, `allow.writeRoot`: SRT's bwrap line with the root's walls laid
 * just after the root's own bind over its mask, and each read grant inside
 * one (a dependency's outputs in another project, a granted `.git`) on top:
 * SRT binds no read under a write. `.vx` is shown read-only; every other wall is a tmpfs, made
 * read-only with the masks (`readOnlyMasks`). And without SRT's masks of
 * config files the root lacks (`.bashrc`, `.vscode`): bwrap made each one
 * on the host to mount over, in the user's own folder, for every task.
 * Those are `unmasked`: one the task makes is refused after it ends
 * (`plantedAtRoot`). Nor SRT's binds inside a hidden wall (`.git/config`):
 * they showed what the wall hides. A line with no root bind to lay them
 * after is refused: the root would be writable with no wall.
 */
export function withRootWalls(
  wrapped: string,
  rootWrite: ResolvedSandboxConfig['rootWrite'],
  reads: readonly string[],
  /** What vx lays after the walls, its links apart: a folder of projects shown as one mount holds the points. */
  after: { tag: string; mounts: readonly string[]; links: readonly string[] } = {
    tag: '',
    mounts: [],
    links: [],
  },
): { wrapped: string; unmasked: string[] } {
  if (rootWrite === undefined) return { wrapped, unmasked: [] }
  const { root, walls } = rootWrite
  const config = rootConfigPaths(root)
  const unmasked = config.missing
  const hidden = walls.filter(
    (d) => d !== path.join(root, '.vx') && lstatOrAbsent(d)?.isDirectory() === true,
  )
  const shown = [...new Set(reads)]
    .filter((r) => walls.some((w) => atOrUnder(r, w)) && lstatOrAbsent(r) !== undefined)
    .sort((a, b) => a.length - b.length)
  const unseen = (t: string): boolean =>
    hidden.some((d) => atOrUnder(t, d)) && !shown.some((r) => atOrUnder(t, r))
  const words = [...wrapped.matchAll(SHELL_WORD)]
  let out = ''
  let at = 0
  let masked = false
  let laid = false
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!
    if (w[0] === '--') break
    const op = w[0]
    const target = words[i + 2] === undefined ? undefined : unquoted(words[i + 2]![0])
    if (op === '--tmpfs' && unquoted(words[i + 1]?.[0] ?? '') === root) masked = true
    if (
      !laid &&
      masked &&
      op === '--bind' &&
      target === root &&
      unquoted(words[i + 1]![0]) === root
    ) {
      const end = words[i + 2]!.index + words[i + 2]![0].length
      out += wrapped.slice(at, end)
      at = end
      const views = after.tag === '' ? new Map() : wallViews(root, hidden, shown, after)
      const inView = hidden.filter((d) => views.has(path.dirname(d)))
      out += wallParents(root, walls)
        .filter(([dir]) => !inView.some((v) => atOrUnder(dir, v)))
        .map(([dir, open]) =>
          [
            ` --ro-bind ${shellQuote(views.get(dir) ?? dir)} ${shellQuote(dir)}`,
            ...open.map((c) => ` --bind ${shellQuote(c)} ${shellQuote(c)}`),
          ].join(''),
        )
        .join('')
      out += walls
        .filter((d) => !inView.some((v) => atOrUnder(d, v)))
        .map((d) =>
          d === path.join(root, '.vx')
            ? ` --ro-bind ${shellQuote(d)} ${shellQuote(d)}`
            : lstatOrAbsent(d)?.isDirectory() === true
              ? ` --tmpfs ${shellQuote(d)}`
              : ` --ro-bind /dev/null ${shellQuote(d)}`,
        )
        .join('')
      out += [...shown, ...config.present]
        .map((r) => ` --ro-bind ${shellQuote(r)} ${shellQuote(r)}`)
        .join('')
      laid = true
      continue
    }
    if (laid && op === '--ro-bind' && target !== undefined) {
      // At any depth: SRT masks `.claude/commands` in a `.claude` the root has.
      const missing = atOrUnder(target, root) && lstatOrAbsent(target) === undefined
      if (!missing && !unseen(target)) continue
      out += wrapped.slice(at, w.index)
      at = words[i + 2]!.index + words[i + 2]![0].length
      i += 2
    }
  }
  if (!laid)
    throw new UserError(
      `exec.sandbox.allow.writeRoot: the sandbox's mounts hold no bind of ${root} to keep ` +
        `.git, .vx and the other projects read-only under, so the task is not run`,
    )
  return { wrapped: out + wrapped.slice(at), unmasked }
}

/** The projects of one folder beyond which it is shown as one mount. */
const MANY_WALLS = 100

/**
 * `allow.writeRoot`: a folder of many projects as ONE mount, a folder of vx's
 * own that holds an empty one per project. A wall a project took bwrap 2.4 s
 * at 1,000, by the square, and past some 2,000 its cap on arguments.
 */
function wallViews(
  root: string,
  hidden: readonly string[],
  shown: readonly string[],
  after: { tag: string; mounts: readonly string[]; links: readonly string[] },
): Map<string, string> {
  const count = new Map<string, number>()
  for (const d of hidden) count.set(path.dirname(d), (count.get(path.dirname(d)) ?? 0) + 1)
  const views = new Map<string, string>()
  for (const [dir, n] of count) {
    if (n <= MANY_WALLS || dir === root || hidden.includes(dir)) continue
    if (after.links.some((l) => atOrUnder(l, dir))) continue
    const view = path.join(viewStage(after.tag), `w${views.size}`)
    const point = (at: string, folder: boolean): void => {
      const to = path.join(view, path.relative(dir, at))
      mkdirSync(folder ? to : path.dirname(to), { recursive: true })
      if (!folder && lstatOrAbsent(to) === undefined) writeFileSync(to, '')
    }
    mkdirSync(view, { recursive: true })
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const at = path.join(dir, e.name)
      if (e.isSymbolicLink()) symlinkSync(readlinkSync(at), path.join(view, e.name))
      else point(at, e.isDirectory())
    }
    for (const m of [...shown, ...after.mounts])
      if (m !== dir && atOrUnder(m, dir)) point(m, statOrAbsent(m)?.isDirectory() === true)
    views.set(dir, view)
  }
  return views
}

/**
 * `allow.writeRoot`: each folder between the root and a wall below its top
 * (`packages` above `packages/a`), with its entries a write may still reach.
 * A mount cannot be moved, but its folder could: `mv packages pk2` and a
 * fresh `packages/a` wrote into the project's place on the host. So each
 * such folder is bound read-only, and its other folders and files
 * writable again, shallowest first. A link is left as it is: its target is
 * judged where it lies.
 */
function wallParents(root: string, walls: readonly string[]): Array<[string, string[]]> {
  const above = new Set<string>()
  for (const w of walls)
    for (let d = path.dirname(w); d !== root && atOrUnder(d, root); d = path.dirname(d))
      above.add(d)
  return [...above]
    .sort((a, b) => a.length - b.length)
    .map((dir) => {
      let names: string[] = []
      try {
        names = readdirSync(dir)
      } catch {
        // Gone or unreadable: bound read-only all the same, nothing opened under it.
      }
      const open = names
        .map((n) => path.join(dir, n))
        .filter(
          (c) =>
            !above.has(c) && !walls.includes(c) && lstatOrAbsent(c)?.isSymbolicLink() === false,
        )
      return [dir, open]
    })
}

/**
 * Linux: the denied cwd made inside the tmpfs that hides it. bwrap enters
 * the old cwd only if it exists in the new root, else `$HOME`, with no
 * word; SRT (0.0.81) lays no mount at a deny an ancestor's tmpfs already
 * hides, so the cwd vx denies under the workspace root's mask was gone and
 * `pwd` read `$HOME`. `--dir` comes after the masks and before their
 * read-only remount, so the task enters an empty, read-only directory.
 */
export function withCwd(wrapped: string, cwd: string | undefined): string {
  return cwd === undefined ? wrapped : withDirs(wrapped, [cwd])
}

/**
 * Linux: each directory a glob grant matched, as an entry only (M,
 * 2026-12-11: a glob matches exactly what it says). Where a grant or a
 * bind already shows it, `--dir` finds it there and changes nothing;
 * under a mask it is made empty and, with the mask, read-only (a scratch
 * mask stays writable, and what is written there goes with the sandbox).
 */
export function withEntries(wrapped: string, entries: readonly string[] | undefined): string {
  // Seen when the grants resolved: one gone since (an upstream clean)
  // would have bwrap make it under a read-only bind and fail the spawn.
  const here = (entries ?? []).filter((d) => statOrAbsent(d)?.isDirectory() === true)
  return here.length === 0 ? wrapped : withDirs(wrapped, here)
}

/**
 * The grants under `/dev`, bound after the small `/dev` of the sandbox's
 * own, which covered them: a task granted `/dev/kvm` or a file a service
 * keeps in `/dev/shm` met "no such file" and nothing said why.
 */
export function withDevices(
  wrapped: string,
  c: Pick<ResolvedSandboxConfig, 'allowRead' | 'allowWrite' | 'writeGlobs'>,
): string {
  // `Bun.Glob` lists no device: the last name of each is matched here.
  const matched = (c.writeGlobs ?? [])
    .filter((g) => atOrUnder(g, '/dev') && existsSync(path.dirname(g)))
    .flatMap((g) => {
      const glob = new Bun.Glob(g)
      const dir = path.dirname(g)
      return readdirSync(dir)
        .map((n) => path.join(dir, n))
        .filter((p) => glob.match(p))
    })
  const granted = (paths: readonly string[]): string[] =>
    [...new Set(paths)].filter((p) => atOrUnder(p, '/dev') && existsSync(p)).toSorted()
  const bind = (how: string, p: string): string => `${how} ${shellQuote(p)} ${shellQuote(p)} `
  const binds = [
    // A mount that is read-only for bwrap opens no device at all, so a device
    // granted for reading is bound as it is. The sandbox's own `/dev` is what
    // a task that reads all of `/dev` sees.
    ...granted(c.allowRead)
      .filter((p) => p !== '/dev')
      .map((p) => bind(atOrUnder(p, '/dev/shm') ? '--ro-bind' : '--dev-bind', p)),
    ...granted([...c.allowWrite, ...matched]).map((p) => bind('--dev-bind', p)),
  ].join('')
  return binds === '' ? wrapped : wrapped.replace(' --dev /dev ', () => ` --dev /dev ${binds}`)
}

/**
 * Linux: each folder above a mount under a mask, laid with its own mode.
 * bwrap makes a missing parent itself, as 0700: `cp -r public dist/site`
 * under `read: ['public/*']` left a folder nobody else could open, saved so.
 */
export function withFolderModes(wrapped: string): string {
  const words = [...wrapped.matchAll(SHELL_WORD)]
  const end = words.findIndex((w) => w[0] === '--')
  const masks: { root: string; at: number; dirs: Set<string> }[] = []
  for (let i = 0; i < end; i++) {
    const op = words[i]![0]
    const two = op === '--ro-bind' || op === '--bind' || op === '--dev-bind' || op === '--symlink'
    if (!two && op !== '--tmpfs' && op !== '--dir') continue
    const w = words[i + (two ? 2 : 1)]
    if (w === undefined) break
    const target = unquoted(w[0])
    for (const m of masks)
      if (target !== m.root && atOrUnder(target, m.root))
        for (
          let d = op === '--dir' ? target : path.dirname(target);
          d !== m.root && !m.dirs.has(d);
          d = path.dirname(d)
        )
          m.dirs.add(d)
    if (op === '--tmpfs') masks.push({ root: target, at: w.index + w[0].length, dirs: new Set() })
    i += two ? 2 : 1
  }
  let out = wrapped
  for (const m of masks.sort((a, b) => b.at - a.at)) {
    const laid = [...m.dirs]
      .sort((a, b) => a.length - b.length)
      .flatMap((d) => {
        const st = lstatOrAbsent(d)
        return st?.isDirectory() === true
          ? [` --perms ${(st.mode & 0o777).toString(8).padStart(4, '0')} --dir ${shellQuote(d)}`]
          : []
      })
    out = out.slice(0, m.at) + laid.join('') + out.slice(m.at)
  }
  return out
}

function withDirs(wrapped: string, dirs: readonly string[]): string {
  for (const m of wrapped.matchAll(SHELL_WORD)) {
    if (m[0] !== '--') continue
    const words = dirs.map((d) => `--dir ${shellQuote(d)} `).join('')
    return `${wrapped.slice(0, m.index)}${words}${wrapped.slice(m.index)}`
  }
  return wrapped
}

function bindOf(p: string): string {
  try {
    if (statSync(p).isDirectory()) return p
  } catch {
    // Does not exist yet: `prepareOutputsForBind` creates a file for a
    // file-shaped grant, so treat it as one.
  }
  return path.dirname(p)
}

/**
 * What each directory `bindableWrites` widened a file grant to held when
 * the task started, by real path. A read there is never refused, so the
 * strace pass reports one of these no grant covers: a task granted
 * `write: ['out.txt']` read the whole project unreported, and a cached run
 * replayed an undeclared file's old bytes. What the task creates there is
 * its own, not an input, so only these entries count. Empty off Linux.
 */
export function widenedEntries(paths: readonly string[]): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>()
  if (process.platform !== 'linux') return out
  for (const p of paths) {
    if (holdsBackslash(p) || bindOf(p) === p) continue
    const dir = toRealPath(path.dirname(p))
    if (out.has(dir)) continue
    try {
      out.set(dir, new Set(readdirSync(dir).map((e) => path.join(dir, e))))
    } catch {
      // Gone or unreadable: nothing there to read.
    }
  }
  return out
}

/**
 * The write globs that matched nothing when the task started, split by
 * where the task's writes under them go. A glob no mount holds is not
 * lost: a path in the workspace that no read or write bind covers is the
 * deny anchor's scratch, and a task may create, write and remove there —
 * nothing it leaves outlives the sandbox. That is a tool's temp directory:
 * `bun build --compile` extracts a cross-compile runtime into
 * `<cwd>/.<hash>-00000000.tmp/` and renames it into its cache, and no
 * bind could name that directory before it existed (2026-09-29). Where a
 * read grant mounts the glob's directory read-only, or it lies outside the
 * workspace, a write under it fails (`mountless`, warned before the task).
 */
export function scratchWrites(
  pending: readonly string[],
  fs: {
    readonly allowRead?: readonly string[] | undefined
    readonly allowWrite?: readonly string[] | undefined
  },
  anchors: readonly string[],
): { scratch: string[]; mountless: string[] } {
  const binds = [...(fs.allowRead ?? []), ...(fs.allowWrite ?? [])]
  const scratch: string[] = []
  const mountless: string[] = []
  for (const glob of pending) {
    const dir = globDir(glob)
    // A write bind holds it: what the task writes there lands.
    if ((fs.allowWrite ?? []).some((w) => atOrUnder(dir, w))) continue
    const free = anchors.some((a) => atOrUnder(dir, a)) && !binds.some((b) => atOrUnder(dir, b))
    ;(free ? scratch : mountless).push(glob)
  }
  return { scratch, mountless }
}

/** The directory a write glob's matches land in: its head's. */
export const globDir = (glob: string): string => path.dirname(glob.slice(0, wildcardAt(glob) + 1))

/**
 * Linux: the directories of the write globs (`dir` → its globs) that a
 * declared read grant shows and no write bind holds. A bind covers what
 * exists when the task starts, so `dist/*.js` bound only the matches
 * already there, and a build writing a new one met `Read-only file system`;
 * and `read: ['.']` beside `write: ['dist/', '*.log']` binds the project's
 * children, not the project, so `out.log`, a declared output, fell into the
 * deny anchor's scratch and vanished under a green run. Each is bound
 * writable, as a file grant there is widened to its directory, and a write
 * there the glob does not cover is judged as one under a widened grant
 * (`refusedWrites`). A directory holding a wall never reaches here
 * (`wallOff` drops its glob).
 *
 * In the task's own directory the glob's directory is bound whether or not
 * a read grant shows it, where a tracer runs (it is made before, as an
 * output's static head is, `prepareOutputsForBind`): an output `*.js` at
 * the project root, `dist/*.js` before `dist` exists, or a recursive one,
 * fell into the scratch and failed the task as a write gone with the
 * sandbox (conformance sandbox/root-glob-output-passes). What was there
 * at the start is judged as a widened grant's is: a read of it no grant
 * covers is a violation (`parseStraceViolations`).
 */
function punchedWriteGlobs(
  globs: readonly string[],
  shown: readonly string[],
  writeBinds: readonly string[],
  own?: string,
): Map<string, string[]> {
  const out = new Map<string, string[]>()
  if (process.platform !== 'linux') return out
  for (const glob of globs) {
    const dir = globDir(glob)
    const mine = own !== undefined && atOrUnder(dir, own)
    if (
      (!mine && !shown.some((r) => atOrUnder(dir, r))) ||
      writeBinds.some((b) => atOrUnder(dir, b))
    )
      continue
    try {
      if (!statSync(dir).isDirectory()) continue
    } catch {
      continue
    }
    out.set(dir, [...(out.get(dir) ?? []), glob])
  }
  return out
}

/**
 * A read grant with the WALLS inside it cut out: the directories of the
 * projects nested in this one, the repository and vx's own directory. A
 * root project's `read: ['.']` bound every nested project, `.git` and the
 * cache readable, and the key, which excludes nested projects, replayed a
 * nested file's old bytes (item 1010). The cut is the punch above, a wall
 * dropped where a write path is bound: its siblings are granted, the wall
 * is not. A grant that IS a wall, or lies inside one, names it on purpose
 * and stays. Linux only, as the punch is; a grant with no wall under it
 * costs nothing.
 */
export function punchWalls(readPath: string, walls: readonly string[]): string[] {
  if (process.platform !== 'linux') return [readPath]
  const under = walls.filter((w) => w !== readPath && atOrUnder(w, readPath))
  if (under.length === 0) return [readPath]
  let entries: string[]
  try {
    entries = readdirSync(readPath)
  } catch {
    return [readPath]
  }
  const out: string[] = []
  for (const entry of entries) {
    const child = path.join(readPath, entry)
    if (under.includes(child)) continue
    out.push(...punchWalls(child, under))
  }
  return out
}

/**
 * The entries a read cut around the walls (`punchWalls`) left, as the
 * grant names them. One that is a link is laid as that link
 * (`punchedLinks`), so its target is granted only by a grant of its own:
 * read as granted, a root `wslink -> other` hid the nested project's
 * refused read from the report.
 */
export function cutReads(
  walled: { readonly reads: readonly string[]; readonly walls: readonly string[] } | undefined,
): Set<string> {
  return new Set(
    walled === undefined ? [] : walled.reads.flatMap((r) => punchWalls(r, walled.walls)),
  )
}

/** The entries of `cutReads` that are links, each laid as that link. */
export function cutLinks(
  walled: { readonly reads: readonly string[]; readonly walls: readonly string[] } | undefined,
): Set<string> {
  return new Set([...cutReads(walled)].filter((r) => lstatOrAbsent(r)?.isSymbolicLink() === true))
}

/**
 * Expand a read grant so it is never an ANCESTOR of a write grant.
 *
 * bwrap builds the sandbox out of mounts, and SRT emits them write-first:
 * `--bind <out>` then `--ro-bind <readPath>`. When the read path is an
 * ancestor of the write path the read-only mount lands ON TOP of the
 * writable one and every write fails with `Read-only file system`
 * (`pushReadDenyDirMounts`, SRT 0.0.75 and 0.0.76 — its skip only covers the reverse
 * nesting). Verified in a Linux container 2026-09-05:
 *
 *   read=[proj]     write=[proj/dist]  → mkdir: Read-only file system
 *   read=[proj/src] write=[proj/dist]  → ok
 *   read=[proj]     no writes          → ok
 *
 * So punch the write paths out: grant the ancestor's children instead,
 * recursing only along the branches that actually contain one. Same probe,
 * same command: `read=[src, lib, package.json] write=[dist]` → ok. macOS
 * never needed this (seatbelt is precedence-based, not mounts), and it is
 * harmless there, so both platforms take the same path.
 *
 * A grant with no write path under it is returned untouched — the common
 * case costs nothing, not even a readdir.
 */
export function punchWritePaths(
  readPath: string,
  writePaths: readonly string[],
  /** Filled with the folders left whole (`MANY_ENTRIES`), but for `cwd` and above, where outputs are staged. */
  whole?: { readonly cwd: string; readonly dirs: Set<string> },
): string[] {
  // Linux only. The shadowing is a property of bwrap MOUNTS; macOS seatbelt
  // evaluates rules by precedence, so a read grant on a directory and a
  // write grant inside it coexist. Punching there costs the directory
  // ENTRY: granting every child is not granting the dir, so a command that
  // stats its own cwd — `bun build` — is denied it and dies with
  // `error: An unknown error occurred (Unexpected)` (2026-09-05).
  if (process.platform !== 'linux') return [readPath]
  const under = writePaths.filter((w) => w !== readPath && w.startsWith(readPath + path.sep))
  if (under.length === 0) return [readPath]
  let entries: string[]
  try {
    entries = readdirSync(readPath)
  } catch {
    // Unreadable or not a directory: nothing to expand, hand it over as is.
    return [readPath]
  }
  if (whole !== undefined && entries.length > MANY_ENTRIES && !atOrUnder(whole.cwd, readPath)) {
    whole.dirs.add(readPath)
    return [readPath]
  }
  const out: string[] = []
  for (const entry of entries) {
    const child = path.join(readPath, entry)
    // A write path is already bound read-write, which is readable.
    if (under.includes(child)) continue
    // bwrap resolves a bind SOURCE, so a linked child bound as a read
    // grant is mounted as the directory it points at, and a package in a
    // pnpm or Bun isolated `node_modules` loses the store siblings its own
    // dependencies resolve through (vite: `Cannot find package
    // 'picomatch'`). vx lays it as the link it is instead
    // (`punchedLinks`), so its target must be in the sandbox already.
    try {
      if (lstatSync(child).isSymbolicLink()) {
        // A link out to a denied place (`node_modules -> ..`, `shared ->
        // ../b`) bound by its target granted what the whole grant never
        // did: bound unpunched, the link stays a link into the deny (item
        // 1006's glob hit, through the punch).
        out.push(child)
        continue
      }
    } catch {
      // vanished between readdir and lstat: nothing to bind either way
    }
    out.push(...punchWritePaths(child, under, whole))
  }
  return out
}

/**
 * The entries of a folder beyond which it is mounted whole, under the
 * writes in it (`wholeFirst`). One mount per entry took bwrap 6.5 s for the
 * 1,800 packages of a flat `node_modules` beside a granted `.vite-temp`,
 * and past 4,000 it refused them.
 */
const MANY_ENTRIES = 64

/** The folders `buildCustomConfig` left whole over a write path. */
const leftWhole = new WeakMap<object, ReadonlySet<string>>()

/**
 * Linux: the line with the read-only mount of each folder left whole moved
 * in front of the first writable one in it, which it covered.
 */
export function wholeFirst(wrapped: string, config: TaskSandboxConfig): string {
  for (const dir of leftWhole.get(config) ?? []) {
    const words = [...wrapped.matchAll(SHELL_WORD)]
    const at = (i: number): string => unquoted(words[i]?.[0] ?? '')
    let first = -1
    let own = -1
    for (let i = 0; i < words.length && words[i]![0] !== '--'; i++) {
      const op = words[i]![0]
      // A mask over the folder starts it anew.
      if (op === '--tmpfs' && atOrUnder(dir, at(i + 1))) first = own = -1
      else if (op === '--bind' && first === -1 && at(i + 2) !== dir && atOrUnder(at(i + 2), dir))
        first = i
      else if (op === '--ro-bind' && at(i + 1) === dir && at(i + 2) === dir) own = i
    }
    if (first === -1 || own < first) continue
    const last = words[own + 2]!
    const mount = wrapped.slice(words[own]!.index, last.index + last[0].length)
    wrapped =
      wrapped.slice(0, words[first]!.index) +
      `${mount} ` +
      wrapped.slice(words[first]!.index, words[own]!.index) +
      wrapped.slice(last.index + last[0].length + 1)
  }
  return wrapped
}

/** Grants already reported — once per process, not per spawn. */
const warnedGlob = new Set<string>()

/**
 * SRT drops a Linux write path holding a backslash (Bun's realpath refused
 * it; `bindableReads`), and no spelling keeps it: a `[`, `]`, `*` or `?`
 * goes to it marked literal (`literalReadPaths`). Left in, the read grants
 * were punched around a bind that never came, the directory vanished from
 * the task's view, its write read "Directory nonexistent" with no word of
 * the grant, and the refused write went unreported, judged against it.
 * Dropped from the binds instead, and said once: the remedy is the deepest
 * directory above it whose name holds none.
 */
function holdsBackslash(grant: string): boolean {
  const at = grant.indexOf('\\')
  if (at === -1) return false
  if (!warnedGlob.has(grant)) {
    warnedGlob.add(grant)
    notify({
      kind: 'line',
      tone: 'warn',
      text:
        `[vx] sandbox: the write grant ${grant} holds a backslash, and the Linux sandbox ` +
        `mounts no write path that does, so a write under it is refused. Grant the directory ` +
        `above it instead: ${grant.slice(0, grant.lastIndexOf(path.sep, at) + 1)}\n`,
    })
  }
  return true
}

/** A trailing `/**` SRT strips before it asks whether a path is a glob. */
const srtStripped = (grant: string): string => grant.replace(/\/\*\*$/, '')

const globChar = (c: string): string => (c === '\\' ? 'a backslash' : `a ${c}`)

/**
 * The files of `rels` (workspace-relative, as the task's inputs resolve)
 * that no read, write or baseline grant reaches. A task's inputs must lie
 * in its grants (M 2026-12-13): access is not inputs, but an input the
 * task may not read is a declaration that cannot hold. Judged from the
 * request before the run: oxlint `statx`es its `.oxlintrc.json` before it
 * opens it, the trace records no stat, and the task passed on the
 * defaults. A grant holding a wildcard reaches as far as its literal
 * head, and a file `ignore.read` names is left out: a doubt lets a file
 * through, never refuses it. A write grant reaches what it names, not its
 * Linux bind: a read beside a granted file there is still refused. One
 * Set lookup per ancestor of each file; a realpath only for a file no
 * grant reached by name, and a link on its way judged where it lies.
 */
export function keyedOutsideGrants(
  sandbox: {
    readonly baseAllowRead: readonly string[]
    readonly baseDenyRead: readonly string[]
    readonly config: ResolvedSandboxConfig
  },
  workspaceRoot: string,
  rels: readonly string[],
): string[] {
  const head = (g: string): string => {
    const at = wildcardAt(g)
    // `app/[id]/x.ts`, a grant's match, is a name and no pattern.
    if (at === -1 || statOrAbsent(g) !== undefined) return g
    return g.slice(0, g.lastIndexOf(path.sep, at)) || path.sep
  }
  const { config } = sandbox
  const reach = new Set([...sandbox.baseAllowRead, ...config.allowRead].map(head))
  for (const g of [...config.allowWrite, ...(config.pendingWrites ?? [])]) reach.add(head(g))
  const reached = (abs: string): boolean => {
    for (let p = abs; ; p = path.dirname(p)) {
      if (reach.has(p)) return true
      if (path.dirname(p) === p) return false
    }
  }
  const ignored = ignoresPath(config.ignore?.read ?? [])
  // A grant from the request's own baselines may be spelled from the root
  // as given, one from the config canonical: the file is asked both ways.
  const real = toRealPath(workspaceRoot)
  const out: string[] = []
  for (const rel of rels) {
    const abs = path.join(real, rel)
    if (reached(abs) || (real !== workspaceRoot && reached(path.join(workspaceRoot, rel)))) continue
    if (ignored(abs)) continue
    // A grant is held canonical (`toRealPath`), so a linked input
    // (`babel.config.json -> ../../shared/…`) granted by its own name was
    // refused, and the fix line named the grant it had. Asked as the task
    // sees it: every link on its way readable where it lies, the target
    // too. Only for a file no grant reached by name.
    if (toRealPath(abs) !== abs && sandboxReads(sandbox, abs)) continue
    // Deleted or renamed since the inputs were listed: a pattern's grant names what is there.
    if (lstatOrAbsent(abs) === undefined) continue
    out.push(abs)
  }
  return out
}

/**
 * Whether an `ignore` list of paths covers a path: a pattern is matched
 * as written and as a glob, and one that names a folder covers what is in
 * it, as the same word does in a grant (`ignore: { read: ['secret/'] }`
 * silenced nothing, nor did `app/\[id\]/`, nor a pattern of a project that
 * lies under `[client]/`).
 */
export function ignoresPath(patterns: readonly string[]): (p: string) => boolean {
  if (patterns.length === 0) return () => false
  const written = patterns.map((p) => (p.length > 1 ? p.replace(/\/+$/, '') : p))
  const names = new Set(written.flatMap((p) => [p, namedPath(p) ?? p]))
  const globs = written.filter((p) => /[*?[{\\!]/.test(p)).map(globOf)
  return (p) => isUnderAny(p, names) || globs.some((g) => g.match(p))
}

/**
 * Linux: the read grants SRT can mount as the paths they are. It reads
 * one holding `*` or `?` as a glob and mounts every match, and no spelling
 * makes either literal (its rewrite of each runs inside a class too), so a
 * grant of `a*b.txt` granted `aXb.txt`. One holding a backslash it skips:
 * Bun's `realpathSync` throws ENOENT on such a path (Node's does not), and
 * SRT mounts no path it cannot resolve. Left out, so a read of it is
 * refused and reported, and said once; a bracket has a spelling
 * (`literalReadPaths`).
 */
export function bindableReads(paths: readonly string[]): string[] {
  if (process.platform !== 'linux') return [...paths]
  return paths.filter((grant) => {
    const head = namedHead(grant).length
    const past = srtStripped(grant)
      .slice(head)
      .search(/[*?\\]/)
    if (past === -1) return true
    const at = head + past
    if (!warnedGlob.has(grant)) {
      warnedGlob.add(grant)
      notify({
        kind: 'line',
        tone: 'warn',
        text:
          `[vx] sandbox: the read grant ${grant} holds ${globChar(grant[at]!)}, which the Linux ` +
          `sandbox ${grant[at] === '\\' ? 'cannot resolve' : 'reads as a pattern that also matches its siblings'}, so it is not granted. ` +
          `Rename it, or grant the directory above it: ` +
          `${grant.slice(0, grant.lastIndexOf(path.sep, at) + 1)}\n`,
      })
    }
    return false
  })
}

/**
 * Merge the orchestrator-provided baseline (declared inputs / outputs /
 * workspace-root anchor) with the user's resolved sandbox block to
 * produce the SRT customConfig. Path arrays are unioned and deduped; every
 * read grant is punched around the write grants (`punchWritePaths`).
 *
 * Network: the lists are passed as the task declared them, but SRT's
 * proxy filters by the RUN's lists from `initialize()`, never these: a
 * task reaches the run's allowlist union less its deny union
 * (`sandboxRunUnion`, B-21), whatever it declared here.
 */
export function buildCustomConfig(
  args: Pick<SandboxedRunArgs, 'config'>,
  baselines: {
    allowRead: readonly string[]
    denyRead: readonly string[]
    /** The task's directory: a write glob's directory in it is bound even unshown. */
    cwd?: string | undefined
    /** The task's directory, always: `cwd` is left out where no tracer runs. */
    dir?: string
  },
): TaskSandboxConfig {
  const c = args.config
  const denyRead = unique([...baselines.denyRead])
  const allowWrite = bindableWrites(unique([...c.allowWrite]))
  // A link a write grant is spelled through is bound by vx, not SRT: a
  // read grant above it is punched around it all the same.
  const punched = [...allowWrite, ...linkedWriteBinds(c.linkedWrites).map(([, at]) => at)]
  const reads = [...baselines.allowRead, ...c.allowRead]
  const dir = baselines.dir ?? baselines.cwd
  const whole = dir === undefined ? undefined : { cwd: dir, dirs: new Set<string>() }
  let allowRead = unique(reads.flatMap((r) => punchWritePaths(r, punched, whole)))
  const split = [
    ...punchedWriteGlobs(c.writeGlobs ?? [], c.allowRead, allowWrite, baselines.cwd).keys(),
  ]
  if (split.length > 0) {
    allowWrite.push(...split)
    punched.push(...split)
    allowRead = unique(reads.flatMap((r) => punchWritePaths(r, punched, whole)))
  }

  const custom: TaskSandboxConfig = {
    filesystem: {
      denyRead,
      allowRead,
      allowWrite,
      denyWrite: [],
      ...(c.gitConfig !== undefined ? { allowGitConfig: c.gitConfig } : {}),
    },
  }

  if (whole !== undefined) leftWhole.set(custom, whole.dirs)

  // SRT requires both lists on any network config, so both are supplied;
  // its proxy filters by the run's lists, not these (see above).
  custom.network = {
    allowedDomains: c.network === true ? ['*'] : [...(c.network ?? [])],
    deniedDomains: [...(c.denyNetwork ?? [])],
    ...(c.unixSockets === true
      ? { allowAllUnixSockets: true }
      : c.unixSockets !== undefined
        ? { allowUnixSockets: [...c.unixSockets] }
        : {}),
    ...(c.localBinding !== undefined ? { allowLocalBinding: localBindingOn(c) } : {}),
    ...(c.machLookup !== undefined ? { allowMachLookup: [...c.machLookup] } : {}),
  }

  if (c.pty !== undefined) custom.allowPty = c.pty
  if (c.weakerWhenNested !== undefined) {
    custom.enableWeakerNestedSandbox = c.weakerWhenNested
  }
  if (c.weakerNetworkIsolation !== undefined) {
    custom.enableWeakerNetworkIsolation = c.weakerNetworkIsolation
  }
  return custom
}

/**
 * Linux: SRT's bwrap line with each `--tmpfs` it lays over a read-denied
 * directory (the workspace root, a sibling's tree, the cwd with no read
 * grant) remounted read-only once the mounts beneath it are made. bwrap's
 * tmpfs is writable, so a write there succeeded and vanished with the
 * sandbox: a task that wrote `../../dist` went green with its output gone,
 * where seatbelt refuses the same write. Now it is `EROFS` on both, and a
 * failed task's hint names the path. The mask a `scratch` glob's writes
 * land in stays writable: that is the grant (`scratchWrites`). Placed
 * before the `--` that ends bwrap's options; the words are SRT's quoting
 * or vx's `shellQuote`, copied as they are.
 */
export function readOnlyMasks(
  wrapped: string,
  scratch: readonly string[] = [],
  /** `allow.writeRoot`'s root: its mask lies under the root's own bind, which the remount would reach. */
  writable?: string,
): string {
  const masks: string[] = []
  let prev = ''
  for (const m of wrapped.matchAll(SHELL_WORD)) {
    if (m[0] === '--') {
      const held = scratch.map((g) => {
        const dir = toRealPath(globDir(g))
        const holding = masks.filter((w) => atOrUnder(dir, unquoted(w)))
        return holding.sort((a, b) => unquoted(b).length - unquoted(a).length)[0]
      })
      const ro = masks.filter((w) => !held.includes(w) && unquoted(w) !== writable)
      if (ro.length === 0) return wrapped
      const words = ro.map((w) => `--remount-ro ${w} `).join('')
      return `${wrapped.slice(0, m.index)}${words}${wrapped.slice(m.index)}`
    }
    if (prev === '--tmpfs') masks.push(m[0])
    prev = m[0]
  }
  return wrapped
}

/**
 * A word of a bwrap line: SRT's `quote` spells a `'` as `'"'"'`, vx's
 * `shellQuote` as `'\''`. Without the backslash, a workspace path holding
 * a `'` split the line's words wrong, and `allow.writeRoot` laid its walls
 * mid-word: the task died on the shell's own syntax error.
 */
export const SHELL_WORD = /(?:'[^']*'|"[^"]*"|\\.|[^\s'"\\])+/g

/** A word as SRT's `quote` or `shellQuote` spells it, read back. */
export const unquoted = (word: string): string =>
  word.replace(
    /'([^']*)'|"([^"]*)"|\\(.)/g,
    (_, a: string | undefined, b: string | undefined, c: string | undefined) => a ?? b ?? c!,
  )

interface Staged {
  /** The line, with the stage bound in it. */
  wrapped: string
  restore: () => string[]
  dirs: readonly string[]
}

type StageOpts = {
  cwd: string
  allowRead: readonly string[]
  allowWrite: readonly string[]
  /** The write grants as the task declared them, canonical. */
  granted: readonly string[]
  /** Grants spelled through a link: bound at the link too, so left in place. */
  linked?: readonly { link: string; target: string }[] | undefined
  /** Directories the task's outputs claim whole: nothing else is staged. */
  owned: readonly string[]
  /** Another task writes in them too: what is there is copied, not linked (`linkTree`). */
  shared?: boolean
  /** `ExecuteSandbox.committedOutputs`: one replaced on the host meanwhile stays (`settleInto`). */
  committed?: ReadonlyMap<string, string | undefined> | undefined
  /** Folders the command starts without, while empty (`startsWithout`). */
  without?: readonly string[] | undefined
  /** The task's directory, where `cwd` is another: the stage lies in its `.vx`, never one beside an output. */
  home?: string
  tag: string
}

/** Where `stagedOutputs` would stage, and the line's words to rewrite; undefined where nowhere. */
function stagePlan(
  wrapped: string,
  opts: Omit<StageOpts, 'tag'>,
):
  | {
      dirs: string[]
      words: RegExpMatchArray[]
      end: number
      mask: { at: number; path: string }
      /** The word indexes of `--remount-ro <cwd>` where the mask is the task's directory: dropped, or they take the stage. */
      remounts: number[]
      stageRoot: string
    }
  | undefined {
  const { cwd } = opts
  if (process.platform !== 'linux') return undefined
  // The task's directory is bound itself, or under a bind: nothing to stage there.
  if ([...opts.allowRead, ...opts.allowWrite].some((g) => atOrUnder(cwd, g))) return undefined
  const owned = opts.owned.map((o) => {
    try {
      return realpathSync(o)
    } catch {
      return o
    }
  })
  const stageRoot = nearestVx(opts.home ?? cwd)
  if (stageRoot === undefined) return undefined
  // A grant named twice (`out/` and `out`) is staged once: a second link
  // tree over the first threw, and nothing was staged.
  let mounts: ReadonlySet<string> | undefined
  const dirs = [...new Set(opts.granted)].filter((g) => {
    if (path.dirname(g) !== cwd || /[*?]/.test(g.slice(namedHead(g).length)) || !owned.includes(g))
      return false
    if (opts.linked?.some((l) => l.target === g || atOrUnder(l.target, g))) return false
    try {
      const st = lstatSync(g)
      // A mount point (a volume over `dist`) cannot be renamed aside: staged,
      // the restore failed every run where the task alone wrote into it. One
      // from the same filesystem (a bind, a Docker volume on the host's disk
      // over a bound checkout) has the same device: only the mount table names
      // it. One under it (`dist/assets`) would move aside with it too.
      if (!st.isDirectory() || st.dev !== lstatSync(cwd).dev) return false
      // Nor may one hold it and not the stage (a volume over `build/`), or the
      // stage and not it (one over `.vx`): no file is renamed from one mount to another.
      return ![...(mounts ??= mountPoints())].some(
        (m) => atOrUnder(m, g) || atOrUnder(g, m) !== atOrUnder(path.join(stageRoot, 'tmp'), m),
      )
    } catch {
      return false
    }
  })
  if (dirs.length === 0) return undefined
  const words = [...wrapped.matchAll(SHELL_WORD)]
  const end = words.findIndex((w) => w[0] === '--')
  if (end === -1) return undefined
  // Only a directory the line names nowhere but in its own write bind is
  // staged: a deny or mask in it (`.mcp.json`, `.git/hooks`) is a mount
  // that moves with a renamed directory, so a staged one would let the task
  // rebuild it unprotected and the restore land that on the host.
  const own = (i: number, d: string): boolean =>
    (words[i - 1]?.[0] === '--bind' &&
      unquoted(words[i]![0]) === d &&
      unquoted(words[i + 1]![0]) === d) ||
    (words[i - 2]?.[0] === '--bind' &&
      unquoted(words[i - 1]![0]) === d &&
      unquoted(words[i]![0]) === d)
  for (let k = dirs.length - 1; k >= 0; k--) {
    const d = dirs[k]!
    for (let i = 0; i < end; i++) {
      const w = unquoted(words[i]![0])
      if (!atOrUnder(w, d)) continue
      if (w === d && own(i, d)) continue
      // Named as an entry of a pattern (`*`, `globEntries`), not laid in it.
      if (words[i - 1]?.[0] === '--dir') continue
      dirs.splice(k, 1)
      break
    }
  }
  if (dirs.length === 0) return undefined
  // The deepest mask holding the task's directory is where the stage is bound.
  const masks: { at: number; path: string }[] = []
  for (let i = 0; i < end - 1; i++) {
    if (words[i]![0] !== '--tmpfs') continue
    const m = unquoted(words[i + 1]![0])
    if (atOrUnder(cwd, m)) masks.push({ at: i + 1, path: m })
  }
  if (masks.length === 0) return undefined
  masks.sort((a, b) => b.path.length - a.path.length || b.at - a.at)
  const mask = masks[0]!
  // A mask AT the task's directory (the workspace's root project) is
  // remounted read-only after the stage is bound there, and the stage with
  // it: `rm -rf dist` met "Read-only file system" in every root project.
  // That remount goes; the stage is writable as it is under a deeper mask,
  // and a write beside the outputs is reported and goes with the stage.
  const remounts: number[] = []
  if (mask.path === cwd) {
    for (let i = mask.at; i < end - 1; i++)
      if (words[i]![0] === '--remount-ro' && unquoted(words[i + 1]![0]) === cwd) remounts.push(i)
    // None where a file pattern left the mask writable, to tell of a write that
    // lands there; the root itself bound (`writeRoot`) has nothing to stage.
    const bound = words.some(
      (w, i) => i < end && w[0] === '--bind' && unquoted(words[i + 2]![0]) === cwd,
    )
    if (remounts.length === 0 && bound) return undefined
  }
  return { dirs, words, end, mask, remounts, stageRoot }
}

/**
 * The write grants `stagedOutputs` would stage if the outputs claimed
 * them whole: where claiming one lets the task remove it.
 */
export function stageableGrants(
  wrapped: string,
  opts: Omit<StageOpts, 'tag' | 'owned' | 'without'>,
): string[] {
  return stagePlan(wrapped, { ...opts, owned: opts.granted })?.dirs ?? []
}

/** Linux: every mount point this process sees, from `/proc/self/mountinfo`; empty where unread. */
function mountPoints(): ReadonlySet<string> {
  let text: string
  try {
    text = readFileSync('/proc/self/mountinfo', 'utf8')
  } catch {
    return new Set()
  }
  // The fifth field, with space, tab, newline and backslash octal-escaped.
  return new Set(
    text
      .split('\n')
      .map((line) => line.split(' ')[4])
      .filter((at): at is string => at !== undefined)
      .map((at) =>
        at.replace(/\\([0-7]{3})/g, (_, o: string) => String.fromCharCode(Number.parseInt(o, 8))),
      ),
  )
}

/** Sets a folder's mode, where it differs: a folder another user owns keeps its own. */
function settleMode(dir: string, mode: number): void {
  if ((lstatSync(dir).mode & 0o7777) === mode) return
  try {
    chmodSync(dir, mode)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EPERM') throw err
  }
}

/** A file or link `linkTree` laid, and the host's it was laid from. */
interface LaidFile {
  readonly ino: number
  readonly mtimeMs: number
  /** A copy's: with its mode changed, or its date put back, it is the task's. */
  ctimeMs?: number
  /** A copy's mode and bytes, where its disk keeps whole seconds: a write in the second it was laid keeps the dates. */
  young?: { readonly mode: number; readonly bytes: number | bigint }
  /** A copy's with more than one name: how many, and the host's. */
  names?: { count: number; readonly src: string[] }
  /** A symlink's is another inode, and any file's is on overlayfs. */
  readonly host: { readonly ino: number; readonly birthtimeMs: number }
}

/** What `linkTree` laid in the stage, by its path there; undefined for a folder. */
type Laid = Map<string, LaidFile | undefined>

/** The copies made of files with more than one name, by the host's inode. */
type Copies = Map<number, { at: string; file: LaidFile }>

/** Whether `at` was laid as a folder. */
const laidFolder = (at: string, laid: Laid): boolean => laid.has(at) && laid.get(at) === undefined

/**
 * Whether the task left `at`, a file or a link of the stage, as it was laid. A
 * file written in place is the host's too, and no date says by whom: the
 * task's, as its output lost is worse than a save undone.
 */
function asLaid(at: string, laid: Laid): boolean {
  const was = laid.get(at)
  if (was === undefined) return false
  const is = lstatSync(at)
  if (is.ino !== was.ino || is.mtimeMs !== was.mtimeMs) return false
  if (was.ctimeMs === undefined || is.ctimeMs === was.ctimeMs) {
    const { young } = was
    return (
      young === undefined ||
      (is.mode === young.mode && Bun.hash.xxHash3(readFileSync(at)) === young.bytes)
    )
  }
  // Another of its names removed moves its change time too: its bytes tell.
  const { names } = was
  return (
    names !== undefined && is.nlink < names.count && names.src.some((src) => sameFile(at, is, src))
  )
}

/** Whether `src` has the mode and the bytes of `at`, whose stats are `is`. */
function sameFile(at: string, is: Stats, src: string): boolean {
  const of = lstatOrAbsent(src)
  return (
    of?.isFile() === true &&
    of.size === is.size &&
    of.mode === is.mode &&
    readFileSync(src).equals(readFileSync(at))
  )
}

/** Whether the task made or changed anything in `dir`, a folder of the stage. */
function wroteIn(dir: string, laid: Laid): boolean {
  if (!laidFolder(dir, laid)) return true
  return readdirSync(dir, { withFileTypes: true }).some((e) => {
    const at = path.join(dir, e.name)
    return e.isDirectory() ? wroteIn(at, laid) : !asLaid(at, laid)
  })
}

/** Whether the host's `at` is another file than the one laid in the stage as `from`, with another text than git's `oid`. */
function anotherNow(from: string, at: string, laid: Laid, oid: string | undefined): boolean {
  const host = laid.get(from)?.host
  const st = lstatOrAbsent(at)
  if (host === undefined || st === undefined) return false
  if (st.ino === host.ino && st.birthtimeMs === host.birthtimeMs) return false
  if (oid === undefined || !st.isFile()) return true
  // Written anew as it was (`git switch other && git switch -`): no one's text is lost.
  const bytes = readFileSync(at)
  const now = new Bun.CryptoHasher(oid.length === 64 ? 'sha256' : 'sha1')
  return now.update(`blob ${bytes.length}\0`).update(bytes).digest('hex') !== oid
}

/** Removes from the host's `at` what the task removed from the stage's `from`: what lay there as it started, and nothing put there since, which `theirs` takes. A save in place goes with it: a task's own write before the removal looks the same. */
function takeAway(from: string, at: string, laid: Laid, theirs: string[]): void {
  const st = lstatOrAbsent(at)
  if (st === undefined) return
  if (!laid.has(from)) {
    theirs.push(at)
    return
  }
  const was = laid.get(from)
  if (!st.isDirectory()) {
    // Another file may have its inode, given out again: at another birth time.
    const { ino, birthtimeMs } = was?.host ?? {}
    if (st.ino === ino && st.birthtimeMs === birthtimeMs) rmSync(at, { force: true })
    else theirs.push(at)
    return
  }
  if (was !== undefined) {
    theirs.push(at)
    return
  }
  // A directory's entries go only with write on itself.
  settleMode(at, (st.mode & 0o7777) | 0o700)
  for (const name of readdirSync(at))
    takeAway(path.join(from, name), path.join(at, name), laid, theirs)
  if (readdirSync(at).length === 0) rmdirSync(at)
  else settleMode(at, st.mode & 0o7777)
}

/**
 * Brings to `to` what the task changed in `from`, entry by entry, `to` itself
 * and each folder both have kept. What the task left alone is left alone: git
 * or a person may have replaced, added or removed files in `to` while it ran,
 * and a `git pull` during a docs build was undone.
 */
function settleInto(
  from: string,
  to: string,
  laid: Laid,
  theirs: string[],
  committed?: ReadonlyMap<string, string | undefined>,
): void {
  // The task may have left either read-only (`chmod 555`), and its mode is an output's.
  const mode = lstatSync(from).mode & 0o7777
  chmodSync(from, mode | 0o700)
  settleMode(to, mode | 0o700)
  const kept = new Map(readdirSync(from, { withFileTypes: true }).map((e) => [e.name, e]))
  for (const e of readdirSync(to, { withFileTypes: true })) {
    const at = path.join(from, e.name)
    const new_ = kept.get(e.name)
    if (new_ === undefined) takeAway(at, path.join(to, e.name), laid, theirs)
    else if (new_.isDirectory() && e.isDirectory()) {
      settleInto(at, path.join(to, e.name), laid, theirs, committed)
      kept.delete(e.name)
    } else if (new_.isDirectory() !== e.isDirectory()) {
      const there = path.join(to, e.name)
      if (new_.isDirectory() ? wroteIn(at, laid) : !asLaid(at, laid)) removeStage(there)
      else kept.delete(e.name)
    }
  }
  // Over a file: atomic, and nothing at all where both are one file (the stage is hard links).
  for (const [name, e] of kept) {
    const at = path.join(from, name)
    if (!e.isDirectory()) {
      if (asLaid(at, laid)) continue
      const there = path.join(to, name)
      // A committed page is another file since (a `git pull`): the task wrote from
      // the one before, and its result would undo that. A file git does not hold
      // is the last writer's, as with no sandbox.
      if (committed?.has(there) === true && anotherNow(at, there, laid, committed.get(there)))
        theirs.push(there)
      else renameSync(at, there)
      continue
    }
    if (!wroteIn(at, laid)) continue
    if (laidFolder(at, laid)) {
      // The host's was removed meanwhile: only what the task wrote comes back.
      mkdirSync(path.join(to, name))
      settleInto(at, path.join(to, name), laid, theirs, committed)
      continue
    }
    const held = lstatSync(at).mode & 0o7777
    // A directory changes parent only with write on itself.
    chmodSync(at, held | 0o700)
    renameSync(at, path.join(to, name))
    chmodSync(path.join(to, name), held)
  }
  settleMode(to, mode)
}

/**
 * Linux: the task's output directories, staged so the task may remove
 * them. A write grant is a bind, and a mount point cannot be removed:
 * `rm -rf dist && tsc` under `dist/` met "Read-only file system"
 * (conformance sandbox/clean-and-rebuild-output-dir-passes). Where the
 * task's directory is held by a read-only mask (no grant binds it, or
 * anything above it), each granted directory there that the task's
 * outputs claim whole (`dist/**`) is linked, file by file, into a stage
 * of vx's own (`.vx/tmp/<pid>-<tag>`, on the workspace's filesystem), and
 * the stage is bound AS the task's directory, under the binds of its
 * other grants; the output directory is then a plain directory inside it.
 * The host's directory stays as it was meanwhile: a concurrent task still
 * reads it, and a run killed while the task runs loses nothing (its stage is
 * swept). After the
 * task the host's directory takes what the task changed in the staged one (it
 * goes when the task removed it and made none); the rest (mount points bwrap made,
 * a stray write vx reports) goes with the stage. Returns the line and the
 * restore, which throws when a replace fails and returns what others put in
 * the directories meanwhile, or undefined where nothing is staged.
 */
export function stagedOutputs(wrapped: string, opts: StageOpts): Staged | undefined {
  const plan = stagePlan(wrapped, opts)
  if (plan === undefined) return undefined
  const { dirs, words, end, mask, remounts, stageRoot } = plan
  const { cwd } = opts
  // Named as a restore's staging is, so a killed run's is swept (`sweepStaging`).
  const stage = path.join(stageRoot, 'tmp', `${process.pid.toString(36)}-${opts.tag}`)
  const laid: Laid = new Map()
  const restore = (): string[] => {
    if (lstatOrAbsent(stage) === undefined) {
      dropStage(stage)
      throw new UserError(
        `the task's outputs were in ${relPosix(path.dirname(stageRoot), stage)}, which was removed while it ran (a \`git clean\`?): run it again`,
      )
    }
    const failed: string[] = []
    const replaced: string[] = []
    const theirs: string[] = []
    for (const d of dirs) {
      const fresh = path.join(stage, path.basename(d))
      const made = lstatOrAbsent(fresh)
      try {
        if (made === undefined) {
          if (laid.has(fresh)) takeAway(fresh, d, laid, theirs)
          else if (lstatOrAbsent(d) !== undefined && readdirSync(d).length === 0) rmdirSync(d)
          else if (lstatOrAbsent(d) !== undefined) theirs.push(d)
        }
        // A link or file in its place would land on the host where the grant
        // let the task write only inside a directory.
        else if (!made.isDirectory()) replaced.push(path.basename(d))
        // The host's folder stays the folder it was: a server standing in it,
        // or a watcher of it, held the old, deleted one after a rename.
        else if (lstatOrAbsent(d)?.isDirectory() === true) {
          settleInto(fresh, d, laid, theirs, opts.committed)
          // Made by the task, and vx's only while untouched (`sweepMadeFolders`).
          if (opts.without?.includes(d) === true) utimesSync(d, made.atime, new Date())
        } else if (!laid.has(fresh)) renameDirAcross(fresh, d)
        else if (wroteIn(fresh, laid)) {
          // Refused where a link or a file took its place: the task may write neither.
          mkdirSync(d)
          settleInto(fresh, d, laid, theirs, opts.committed)
        }
      } catch {
        failed.push(d)
      }
    }
    // Nothing of the host's own is in it.
    try {
      removeStage(stage)
    } finally {
      dropStage(stage)
    }
    if (failed.length > 0)
      throw new Error(`vx: could not put the task's output back in place: ${failed.join(', ')}`)
    if (replaced.length > 0) throw notAFolder(replaced)
    return theirs
  }
  try {
    mkdirSync(stage, { recursive: true })
    holdStage(stage)
    const copies = opts.shared === true ? new Map() : undefined
    for (const d of dirs)
      if (opts.without?.includes(d) !== true || readdirSync(d).length > 0)
        linkTree(d, path.join(stage, path.basename(d)), laid, copies)
  } catch {
    // A read-only folder may be laid already.
    removeStage(stage)
    dropStage(stage)
    return undefined
  }
  // Drop each staged directory's binds; bind the stage as the task's directory after the mask.
  const drop = new Set<number>()
  for (const r of remounts) drop.add(r).add(r + 1)
  for (let i = 0; i < end - 2; i++) {
    if (words[i]![0] !== '--bind') continue
    const dest = unquoted(words[i + 2]![0])
    if (dirs.includes(dest) && unquoted(words[i + 1]![0]) === dest)
      drop
        .add(i)
        .add(i + 1)
        .add(i + 2)
  }
  // The stage holds those there are: laid in it, one the task cleared came back.
  for (let i = 1; i < end; i++) {
    if (words[i - 1]![0] !== '--dir') continue
    const at = unquoted(words[i]![0])
    if (!dirs.some((d) => atOrUnder(at, d))) continue
    if (words[i - 3]?.[0] === '--perms') drop.add(i - 3).add(i - 2)
    drop.add(i - 1).add(i)
  }
  let out = ''
  let last = 0
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!
    if (drop.has(i)) {
      out += wrapped.slice(last, w.index)
      last = w.index! + w[0].length
      continue
    }
    if (i === mask.at) {
      out += wrapped.slice(last, w.index! + w[0].length)
      out += ` --bind ${shellQuote(stage)} ${shellQuote(cwd)}`
      last = w.index! + w[0].length
    }
  }
  out += wrapped.slice(last)
  return { wrapped: out, restore, dirs }
}

/**
 * `stagedOutputs` for the task's directory, then for each other folder that
 * holds one the outputs claim whole or the command starts without
 * (`../out/p`, `build/site`). The deeper first: each stage is bound
 * right after its mask, so a later one lies below those before it.
 */
export function stagedEverywhere(
  wrapped: string,
  opts: StageOpts,
): Omit<Staged, 'restore'> & Partial<Staged> {
  const claimed = opts.owned.map(toRealPath)
  const beside = new Set(
    [...(opts.without ?? []), ...claimed.filter((d) => opts.granted.includes(d))].map((d) =>
      path.dirname(d),
    ),
  )
  beside.delete(opts.cwd)
  const parents = [...beside].sort((a, b) => b.length - a.length)
  const own = parents.filter((p) => atOrUnder(p, opts.cwd))
  const outside = parents.filter((p) => !atOrUnder(p, opts.cwd))
  const restores: (() => string[])[] = []
  const dirs: string[] = []
  for (const cwd of [...own, opts.cwd, ...outside]) {
    const at =
      cwd === opts.cwd
        ? opts
        : {
            ...opts,
            cwd,
            home: opts.cwd,
            owned: claimed,
            tag: new Bun.CryptoHasher('sha256')
              .update(opts.tag + cwd)
              .digest('hex')
              .slice(0, 16),
          }
    const staged = stagedOutputs(wrapped, at)
    if (staged === undefined) continue
    wrapped = staged.wrapped
    restores.push(staged.restore)
    dirs.push(...staged.dirs)
  }
  if (restores.length === 0) return { wrapped, dirs }
  const restore = (): string[] => {
    const theirs: string[] = []
    const failed: unknown[] = []
    for (const one of restores) {
      try {
        theirs.push(...one())
      } catch (err) {
        failed.push(err)
      }
    }
    if (failed.length > 0) throw failed[0]
    return theirs
  }
  return { wrapped, restore, dirs }
}

/**
 * Linux: the folders a command starts without that `stagedOutputs` did not
 * stage, because a grant beside them (`write: ['dist/', 'log.txt']`) binds
 * the task's whole directory: that bind lets the task make and remove them,
 * so their own is dropped and the empty folder goes. A folder the outputs
 * claim whole (`claimed`) stays, and loses its mount too: `rm -rf dist` met
 * "Device or resource busy" there, and `cp -r public dist` landed in it.
 */
export function withoutFolders(
  wrapped: string,
  without: readonly string[],
  claimed: readonly string[] = [],
): { wrapped: string; freed: string[] } {
  const words = [...wrapped.matchAll(SHELL_WORD)]
  const end = words.findIndex((w) => w[0] === '--')
  if (end === -1) return { wrapped, freed: [] }
  const at = words.slice(0, end).map((w) => unquoted(w[0]))
  const drop = new Set<number>()
  const freed: string[] = []
  for (const d of [...without, ...claimed]) {
    const over = at.findLastIndex(
      (w, i) =>
        w === '--bind' && at[i + 1] === at[i + 2] && at[i + 1] !== d && atOrUnder(d, at[i + 1]!),
    )
    if (over === -1) continue
    const own: number[] = []
    const named: number[] = []
    const held = at.some((w, i) => {
      if (!path.isAbsolute(w)) return false
      if (w === d && at[i - 1] === '--bind' && at[i + 1] === d) return own.push(i - 1) === 0
      if (w === d && at[i - 2] === '--bind' && at[i - 1] === d) return false
      // Named as an entry of a pattern (`*`, `globEntries`), not laid in it.
      if (w === d && at[i - 1] === '--dir') {
        if (i > over) named.push(...(at[i - 3] === '--perms' ? [i - 3, i - 2] : []), i - 1, i)
        return false
      }
      // Something else is laid in it, or over it after the bind.
      if (atOrUnder(w, d)) return true
      if (i <= over + 2 || !atOrUnder(d, w)) return false
      // Read-only above that bind leaves the bind as it is.
      if (at[i - 1] === '--remount-ro') return atOrUnder(w, at[over + 1]!)
      return at[i - 1] === '--tmpfs' || /^--(?:ro-)?bind(?:-try)?$/.test(at[i - 2]!)
    })
    if (held) continue
    if (claimed.includes(d)) {
      // Not mounted itself, or a file: nothing to free.
      if (own.length === 0 || lstatOrAbsent(d)?.isDirectory() !== true) continue
    } else
      try {
        rmdirSync(d)
      } catch {
        continue
      }
    freed.push(d)
    for (const i of own)
      drop
        .add(i)
        .add(i + 1)
        .add(i + 2)
    for (const i of named) drop.add(i)
  }
  let out = ''
  let last = 0
  for (const i of [...drop].sort((a, b) => a - b)) {
    out += wrapped.slice(last, words[i]!.index)
    last = words[i]!.index + words[i]![0].length
  }
  return { wrapped: out + wrapped.slice(last), freed }
}

/**
 * Refuses a link the task left at a folder `withoutFolders` freed, or above it,
 * and takes it away: the next run's grant of that folder would lead where it
 * does. `freed` are real paths, so a link on one is new; what lies behind it
 * is not the task's, and is not looked at.
 */
export function noLinksAt(freed: readonly string[], cwd: string): void {
  const replaced = new Set<string>()
  for (const d of freed) {
    let at = '/'
    for (const name of d.split('/')) {
      at = path.join(at, name)
      if (lstatOrAbsent(at)?.isSymbolicLink() !== true) continue
      replaced.add(at)
      if (at === d || atOrUnder(at, cwd)) unlinkSync(at)
      break
    }
  }
  if (replaced.size > 0) throw notAFolder([...replaced])
}

const notAFolder = (at: readonly string[]): Error =>
  new UserError(
    `the task left a file or a link at ${at.map((d) => `\`${path.basename(d)}\``).join(', ')}, which its write grant and outputs name as a folder: write inside the folder, or grant and declare the file`,
  )

/**
 * Linux: the line with each read grant's mount of a path in no writable one
 * made to pass over a path gone by then. A folder with a write grant in it is
 * mounted entry by entry (`punchWritePaths`), and bwrap refused to start when
 * a temp file beside the task was removed at that moment, the retry too. Under
 * a writable mount it may be a wall, so there it stays as strict as it was.
 */
export function readsThatMayGo(wrapped: string, reads: readonly string[]): string {
  const granted = new Set(reads)
  const words = [...wrapped.matchAll(SHELL_WORD)]
  const at = (i: number): string => unquoted(words[i]?.[0] ?? '')
  const writable = new Set<string>()
  const binds: number[] = []
  for (let i = 0; i < words.length && words[i]![0] !== '--'; i++) {
    const op = words[i]![0]
    if (op !== '--bind' && op !== '--ro-bind') continue
    if (at(i + 1) !== at(i + 2)) continue
    if (op === '--bind') writable.add(at(i + 1))
    else if (granted.has(at(i + 1))) binds.push(i)
  }
  let out = ''
  let last = 0
  for (const i of binds) {
    if (isUnderAny(at(i + 1), writable)) continue
    const end = words[i]!.index + words[i]![0].length
    out += `${wrapped.slice(last, end)}-try`
    last = end
  }
  return out + wrapped.slice(last)
}

/** The `.vx` nearest above `dir`: the workspace's, which `sweepStaging` sweeps. */
function nearestVx(dir: string): string | undefined {
  for (let d = dir; ; d = path.dirname(d)) {
    const vx = path.join(d, '.vx')
    if (statOrAbsent(vx)?.isDirectory() === true) return vx
    if (path.dirname(d) === d) return undefined
  }
}

/**
 * Copies the file at `src` to `dst` with its mode and dates; false where a link
 * must do: not a plain file, another user's, or one vx may not read. Opened
 * once and never through a link, which a task beside this one may put there.
 */
function copyOf(src: string, dst: string, laid: Laid, copies: Copies): boolean {
  let fd: number
  try {
    fd = openSync(src, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch {
    // quiet: the link says it, or needs no read
    return false
  }
  try {
    const st = fstatSync(fd)
    if (!st.isFile() || st.uid !== process.geteuid!()) return false
    const twin = st.nlink > 1 ? copies.get(st.ino) : undefined
    if (twin !== undefined) {
      linkSync(twin.at, dst)
      // Its making moved the change time of the other names too.
      twin.file.ctimeMs = lstatSync(dst).ctimeMs
      twin.file.names!.count++
      twin.file.names!.src.push(src)
      laid.set(dst, twin.file)
      return true
    }
    copyFileSync(`/proc/self/fd/${String(fd)}`, dst, constants.COPYFILE_FICLONE)
    chmodSync(dst, st.mode & 0o7777)
    // Up to a microsecond late: `cp -u` and `make` take an earlier one for old.
    utimesSync(dst, st.atimeMs / 1000, st.mtimeMs / 1000 + 5e-7)
    const { ino, mtimeMs, ctimeMs, mode } = lstatSync(dst)
    const young =
      ctimeMs % 1000 === 0
        ? { young: { mode, bytes: Bun.hash.xxHash3(readFileSync(dst)) } }
        : undefined
    const host = { ino: st.ino, birthtimeMs: st.birthtimeMs }
    const names = st.nlink > 1 ? { names: { count: 1, src: [src] } } : {}
    const file: LaidFile = { ino, mtimeMs, ctimeMs, host, ...names, ...young }
    laid.set(dst, file)
    if (st.nlink > 1) copies.set(st.ino, { at: dst, file })
    return true
  } finally {
    closeSync(fd)
  }
}

/**
 * A copy of `from` at `to` whose files are hard links: no byte is copied.
 * Each directory keeps its mode, set once filled (a read-only one could
 * take nothing): the restore puts the copy on the host, and a 0700 one
 * came back at the umask's mode. `laid` notes what it laid, for the restore.
 * `copies`, those made by the host's inode, has files copied: a link made and dropped moves a file's change time, by which vx
 * tells whose it is in a folder tasks share: a page removed by one stayed, and
 * another's entry held it. Elsewhere a big folder is not worth its copy.
 */
function linkTree(from: string, to: string, laid: Laid, copies?: Copies): void {
  mkdirSync(to)
  laid.set(to, undefined)
  for (const e of readdirSync(from, { withFileTypes: true })) {
    const src = path.join(from, e.name)
    const dst = path.join(to, e.name)
    if (e.isDirectory()) {
      linkTree(src, dst, laid, copies)
      continue
    }
    if (e.isSymbolicLink()) symlinkSync(readlinkSync(src), dst)
    else if (copies !== undefined && copyOf(src, dst, laid, copies)) continue
    else linkSync(src, dst)
    const { ino, mtimeMs } = lstatSync(dst)
    // Asked for by its own name, and after the link: overlayfs numbers one file's two names apart.
    const host = lstatSync(src)
    laid.set(dst, { ino, mtimeMs, host: { ino: host.ino, birthtimeMs: host.birthtimeMs } })
  }
  chmodSync(to, statSync(from).mode & 0o7777)
}
