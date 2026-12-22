// Write grants as bwrap can honour them, and the SRT custom config built
// from the resolved policy: a file-shaped grant widened to its directory,
// a read grant punched around the write grants inside it, the network
// lists SRT insists on receiving in full.

import {
  existsSync,
  chmodSync,
  constants,
  linkSync,
  lstatSync,
  mkdirSync,
  renameSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { chmod, copyFile, utimes } from 'node:fs/promises'
import path from 'node:path'
import { rootConfigPaths } from './deny-scan.js'
import { sandboxHost } from '@vzn/vx'
import type { ResolvedSandboxConfig, SandboxedRunArgs } from '@vzn/vx'

const {
  atOrUnder,
  isMountableLiteral,
  localBindingOn,
  namedHead,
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
  return unique(paths.filter((p) => !holdsGlobChar(p)).map(bindOf))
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
    if (holdsGlobChar(target) || holdsGlobChar(link)) continue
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
  const vx = nearestVx(root)
  if (vx === undefined) return views
  for (const [dir, n] of count) {
    if (n <= VIEW_FROM || dir === root || hidden.includes(dir)) continue
    if (after.links.some((l) => atOrUnder(l, dir))) continue
    const stage = viewStages.get(after.tag) ?? viewStage(vx, after.tag)
    viewStages.set(after.tag, stage)
    holdStage(stage)
    const view = path.join(stage, `w${views.size}`)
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
    const two = op === '--ro-bind' || op === '--bind' || op === '--dev-bind'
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
  if (!isMountableLiteral(p)) return p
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
    if (holdsGlobChar(p) || bindOf(p) === p) continue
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
  /** Whether a link child's real path may be bound; one it may not is dropped. */
  reachable: (real: string) => boolean = () => true,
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
        if (!reachable(toRealPath(child))) continue
        out.push(child)
        continue
      }
    } catch {
      // vanished between readdir and lstat: nothing to bind either way
    }
    out.push(...punchWritePaths(child, under, reachable, whole))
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
 * SRT drops every Linux write path holding `[`, `]`, `*` or `?` (it reads
 * one as a glob, and a write path must be a path) or a backslash (Bun's
 * realpath refuses it; `bindableReads`), and no spelling keeps
 * it. Left in, the read grants were punched around a bind that never came,
 * the directory vanished from the task's view, its write read "Directory
 * nonexistent" with no word of the grant, and the refused write went
 * unreported, judged against it. Dropped from the binds instead, and said
 * once: the remedy is the deepest directory above it whose name holds none.
 */
function holdsGlobChar(grant: string): boolean {
  const stripped = srtStripped(grant)
  const glob = wildcardAt(stripped)
  const slash = stripped.indexOf('\\')
  const at = glob === -1 ? slash : slash === -1 ? glob : Math.min(glob, slash)
  if (at === -1) return false
  if (!warnedGlob.has(grant)) {
    warnedGlob.add(grant)
    notify({
      kind: 'line',
      tone: 'warn',
      text:
        `[vx] sandbox: the write grant ${grant} holds ${globChar(grant[at]!)}, and the Linux ` +
        `sandbox mounts no write path that does, so a write under it is refused. Grant the ` +
        `directory above it instead: ${grant.slice(0, grant.lastIndexOf(path.sep, at) + 1)}\n`,
    })
  }
  return true
}

/** A trailing `/**` SRT strips before it asks whether a path is a glob. */
const srtStripped = (grant: string): string => grant.replace(/\/\*\*$/, '')

const globChar = (c: string): string =>
  c === '[' || c === ']' ? 'a bracket' : c === '\\' ? 'a backslash' : `a ${c}`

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
    return at === -1 ? g : g.slice(0, g.lastIndexOf(path.sep, at)) || path.sep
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
  const ignore = config.ignore?.read ?? []
  const globs = ignore.map((pat) => new Bun.Glob(pat))
  // A grant from the request's own baselines may be spelled from the root
  // as given, one from the config canonical: the file is asked both ways.
  const real = toRealPath(workspaceRoot)
  const out: string[] = []
  for (const rel of rels) {
    const abs = path.join(real, rel)
    if (reached(abs) || (real !== workspaceRoot && reached(path.join(workspaceRoot, rel)))) continue
    if (ignore.includes(abs) || globs.some((g) => g.match(abs))) continue
    // A grant is held canonical (`toRealPath`), so a linked input
    // (`babel.config.json -> ../../shared/…`) granted by its own name was
    // refused, and the fix line named the grant it had. Asked as the task
    // sees it: every link on its way readable where it lies, the target
    // too. Only for a file no grant reached by name.
    if (toRealPath(abs) !== abs && sandboxReads(sandbox, abs)) continue
    out.push(abs)
  }
  return out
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
  // Asked only of a link a punch meets: a target under the deny anchor is
  // bound only where some read grant already reaches it.
  let fence: { denied: string[]; granted: string[] } | undefined
  const reachable = (real: string): boolean => {
    fence ??= { denied: denyRead.map(toRealPath), granted: reads.map(toRealPath) }
    // A target above a grant is laid as the link it is (`punchedLinks`),
    // which mounts nothing: behind it stands only what the grants bound.
    // Dropped, `shared -> ../lib/shared` hid a granted `../lib/shared/s.json`.
    return (
      !fence.denied.some((d) => atOrUnder(real, d)) ||
      fence.granted.some((g) => atOrUnder(real, g) || atOrUnder(g, real))
    )
  }
  const dir = baselines.dir ?? baselines.cwd
  const whole = dir === undefined ? undefined : { cwd: dir, dirs: new Set<string>() }
  let allowRead = unique(reads.flatMap((r) => punchWritePaths(r, punched, reachable, whole)))
  const split = [
    ...punchedWriteGlobs(c.writeGlobs ?? [], c.allowRead, allowWrite, baselines.cwd).keys(),
  ]
  if (split.length > 0) {
    allowWrite.push(...split)
    punched.push(...split)
    allowRead = unique(reads.flatMap((r) => punchWritePaths(r, punched, reachable, whole)))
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
  // A grant named twice (`out/` and `out`) is staged once: a second link
  // tree over the first threw, and nothing was staged.
  let mounts: ReadonlySet<string> | undefined
  const dirs = [...new Set(opts.granted)].filter((g) => {
    if (path.dirname(g) !== cwd || !isMountableLiteral(g) || !owned.includes(g)) return false
    if (opts.linked?.some((l) => l.target === g || atOrUnder(l.target, g))) return false
    try {
      const st = lstatSync(g)
      // A mount point (a volume over `dist`) cannot be renamed aside: staged,
      // the restore failed every run where the task alone wrote into it. One
      // from the same filesystem (a bind, a Docker volume on the host's disk
      // over a bound checkout) has the same device: only the mount table names
      // it. One under it (`dist/assets`) would move aside with it too.
      if (!st.isDirectory() || st.dev !== lstatSync(cwd).dev) return false
      return ![...(mounts ??= mountPoints())].some((m) => atOrUnder(m, g))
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
    if (remounts.length === 0) return undefined
  }
  const stageRoot = nearestVx(cwd)
  if (stageRoot === undefined) return undefined
  return { dirs, words, end, mask, remounts, stageRoot }
}

/**
 * The write grants `stagedOutputs` would stage if the outputs claimed
 * them whole: where claiming one lets the task remove it.
 */
export function stageableGrants(wrapped: string, opts: Omit<StageOpts, 'tag' | 'owned'>): string[] {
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

/** Makes `to` hold what `from` holds, entry by entry, `to` itself and each folder both have kept. */
function settleInto(from: string, to: string): void {
  // The task may have left either read-only (`chmod 555`), and its mode is an output's.
  const mode = lstatSync(from).mode & 0o7777
  chmodSync(from, mode | 0o700)
  settleMode(to, mode | 0o700)
  const kept = new Map(readdirSync(from, { withFileTypes: true }).map((e) => [e.name, e]))
  for (const e of readdirSync(to, { withFileTypes: true })) {
    const new_ = kept.get(e.name)
    if (new_ === undefined || new_.isDirectory() !== e.isDirectory())
      removeStage(path.join(to, e.name))
    else if (e.isDirectory()) {
      settleInto(path.join(from, e.name), path.join(to, e.name))
      kept.delete(e.name)
    }
  }
  // Over a file: atomic, and nothing at all where both are one file (the stage is hard links).
  for (const [name, e] of kept) {
    const at = path.join(from, name)
    const held = e.isDirectory() ? lstatSync(at).mode & 0o7777 : undefined
    // A directory changes parent only with write on itself.
    if (held !== undefined) chmodSync(at, held | 0o700)
    renameSync(at, path.join(to, name))
    if (held !== undefined) chmodSync(path.join(to, name), held)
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
 * task the host's directory is made to hold what the staged one does (it goes
 * when the task removed it and made none); the rest (mount points bwrap made,
 * a stray write vx reports) goes with the stage. Returns the line and the
 * restore, which throws when a replace fails, or undefined where nothing
 * is staged.
 */
export function stagedOutputs(
  wrapped: string,
  opts: StageOpts,
): { wrapped: string; restore: () => void; dirs: readonly string[] } | undefined {
  const plan = stagePlan(wrapped, opts)
  if (plan === undefined) return undefined
  const { dirs, words, end, mask, remounts, stageRoot } = plan
  const { cwd } = opts
  // Named as a restore's staging is, so a killed run's is swept (`sweepStaging`).
  const stage = path.join(stageRoot, 'tmp', `${process.pid.toString(36)}-${opts.tag}`)
  const restore = (): void => {
    if (lstatOrAbsent(stage) === undefined) {
      dropStage(stage)
      throw new UserError(
        `the task's outputs were in ${relPosix(path.dirname(stageRoot), stage)}, which was removed while it ran (a \`git clean\`?): run it again`,
      )
    }
    const failed: string[] = []
    const replaced: string[] = []
    for (const d of dirs) {
      const fresh = path.join(stage, path.basename(d))
      const made = lstatOrAbsent(fresh)
      try {
        if (made === undefined) removeStage(d)
        // A link or file in its place would land on the host where the grant
        // let the task write only inside a directory.
        else if (!made.isDirectory()) replaced.push(path.basename(d))
        // The host's folder stays the folder it was: a server standing in it,
        // or a watcher of it, held the old, deleted one after a rename.
        else if (lstatOrAbsent(d)?.isDirectory() === true) settleInto(fresh, d)
        else renameDirAcross(fresh, d)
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
    if (replaced.length > 0) {
      const names = replaced.map((n) => `\`${n}\``).join(', ')
      throw new UserError(
        `the task left a file or a link at ${names}, which its write grant and outputs name as a folder: write inside the folder, or grant and declare the file`,
      )
    }
  }
  try {
    mkdirSync(stage, { recursive: true })
    holdStage(stage)
    for (const d of dirs) linkTree(d, path.join(stage, path.basename(d)))
  } catch {
    rmSync(stage, { recursive: true, force: true })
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

/** The `.vx` nearest above `dir`: the workspace's, which `sweepStaging` sweeps. */
function nearestVx(dir: string): string | undefined {
  for (let d = dir; ; d = path.dirname(d)) {
    const vx = path.join(d, '.vx')
    if (statOrAbsent(vx)?.isDirectory() === true) return vx
    if (path.dirname(d) === d) return undefined
  }
}

/**
 * A copy of `from` at `to` whose files are hard links: no byte is copied.
 * Each directory keeps its mode, set once filled (a read-only one could
 * take nothing): the restore puts the copy on the host, and a 0700 one
 * came back at the umask's mode.
 */
function linkTree(from: string, to: string): void {
  mkdirSync(to)
  for (const e of readdirSync(from, { withFileTypes: true })) {
    const src = path.join(from, e.name)
    const dst = path.join(to, e.name)
    if (e.isDirectory()) linkTree(src, dst)
    else if (e.isSymbolicLink()) symlinkSync(readlinkSync(src), dst)
    else linkSync(src, dst)
  }
  chmodSync(to, statSync(from).mode & 0o7777)
}

/** Folders shown as a view: `[view, folder]`, and the grants left for the wrap. */
export type ReadViews = { views: Array<[string, string]>; reads: string[]; stage?: string }

const VIEW_FROM = 100

/** A larger file is mounted in its view, not copied to it. */
const COPIED_UP_TO = 1024 * 1024

const viewStages = new Map<string, string>()

function viewStage(vx: string, tag: string): string {
  return path.join(vx, 'tmp', `${process.pid.toString(36)}-${tag}v`)
}

export function dropReadViews(tag: string): void {
  const stage = viewStages.get(tag)
  if (stage === undefined) return
  viewStages.delete(tag)
  rmSync(stage, { recursive: true, force: true })
  dropStage(stage)
}

/**
 * Many granted files of one folder as ONE mount. bwrap's time grows by the
 * square of its mounts (2,000 files took 7 s) and it takes 9,000 words at
 * most, so a folder with more than `VIEW_FROM` granted files, and nothing
 * else granted or denied in it, is shown as a folder of vx's own that holds
 * a copy of each. Not a hard link: one more link is a change of the file to
 * vx's own checks, and a dependency's output "changed while the task ran".
 */
export async function readViews(
  reads: readonly string[],
  others: readonly string[],
  cwd: string,
  tag: string,
  /** The links the wrap lays, `[target, at]`: one in a view is laid there. */
  links: ReadonlyArray<readonly [string, string]>,
): Promise<ReadViews> {
  const none = { views: [], reads: [...reads] }
  if (reads.length <= VIEW_FROM) return none
  const files: string[] = []
  const rest: string[] = []
  const laid = new Set(links.map(([, at]) => at))
  for (const r of reads) (lstatOrAbsent(r)?.isFile() === true ? files : rest).push(r)
  const count = new Map<string, number>()
  for (const f of files)
    for (let d = path.dirname(f); d !== path.dirname(d); d = path.dirname(d))
      count.set(d, (count.get(d) ?? 0) + 1)
  // A folder with a mount in or around it keeps its own.
  const busy = new Set<string>([cwd])
  for (const o of [...rest.filter((r) => !laid.has(r)), ...others, cwd])
    for (let d = o; d !== path.dirname(d); d = path.dirname(d)) busy.add(d)
  const tops = [...count]
    .filter(([d, n]) => n > VIEW_FROM && !busy.has(d) && !rest.some((r) => atOrUnder(d, r)))
    .map(([d]) => d)
    .sort((a, b) => a.length - b.length)
  const dirs: string[] = []
  for (const d of tops) if (!dirs.some((t) => atOrUnder(d, t))) dirs.push(d)
  const root = nearestVx(cwd)
  if (dirs.length === 0 || root === undefined) return none
  const stage = viewStage(root, tag)
  const made = new Set<string>()
  viewStages.set(tag, stage)
  holdStage(stage)
  try {
    dirs.forEach((_, i) => mkdirSync(path.join(stage, String(i)), { recursive: true }))
    const kept: string[] = []
    const big: string[] = []
    const copies: Array<() => Promise<void>> = []
    for (const f of files) {
      const i = dirs.findIndex((d) => atOrUnder(f, d))
      if (i === -1) {
        kept.push(f)
        continue
      }
      const at = path.join(stage, String(i), path.relative(dirs[i]!, f))
      const dir = path.dirname(at)
      if (!made.has(dir)) mkdirSync(dir, { recursive: true })
      made.add(dir)
      const st = statSync(f)
      if (st.size > COPIED_UP_TO) {
        writeFileSync(at, '')
        big.push(f)
        continue
      }
      copies.push(async () => {
        await copyFile(f, at, constants.COPYFILE_FICLONE)
        await chmod(at, st.mode)
        await utimes(at, st.atime, st.mtime)
      })
    }
    const inView = new Set<string>()
    for (const [target, link] of links) {
      const i = dirs.findIndex((d) => atOrUnder(link, d))
      if (i === -1 || inView.has(link)) continue
      inView.add(link)
      const at = path.join(stage, String(i), path.relative(dirs[i]!, link))
      mkdirSync(path.dirname(at), { recursive: true })
      symlinkSync(target, at)
    }
    for (let i = 0; i < copies.length; i += 64)
      await Promise.all(copies.slice(i, i + 64).map((copy) => copy()))
    return {
      views: [
        ...dirs.map((d, i): [string, string] => [path.join(stage, String(i)), d]),
        ...big.map((f): [string, string] => [f, f]),
      ],
      reads: [...rest.filter((r) => !inView.has(r)), ...kept],
      stage,
    }
  } catch {
    rmSync(stage, { recursive: true, force: true })
    return none
  }
}

/** The views' mounts, last of bwrap's: each folder's parent is there by then. */
export function withReadViews(wrapped: string, views: ReadViews['views']): string {
  if (views.length === 0) return wrapped
  // Before the masks close: a folder is made for each mount.
  for (const w of wrapped.matchAll(SHELL_WORD))
    if (w[0] === '--remount-ro' || w[0] === '--')
      return (
        wrapped.slice(0, w.index) +
        views.map(([from, at]) => `--ro-bind ${shellQuote(from)} ${shellQuote(at)} `).join('') +
        wrapped.slice(w.index)
      )
  throw new Error("vx: the sandbox's line ends in a way vx does not know, so the task is not run")
}
