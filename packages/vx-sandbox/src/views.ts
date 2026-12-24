// Linux: many granted files of one folder as ONE mount (`readViews`), and
// that mount's place in bwrap's line (`withReadViews`).

import {
  chmodSync,
  constants,
  copyFileSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
  type Stats,
} from 'node:fs'
import path from 'node:path'
import { sandboxHost } from '@vzn/vx'
import { SHELL_WORD, unquoted } from './binds.js'
import { dropViews, viewStage } from './tmp.js'

const { atOrUnder, lstatOrAbsent, shellQuote, statOrAbsent } = sandboxHost

/** A folder shown as one mount: itself, or a folder of vx's own that holds what of it is granted. */
export type ReadView = {
  readonly at: string
  /** Where the folder of vx's own is; absent where the folder is bound itself. */
  readonly stage?: string
  /** What in it is bound itself, on top: large files, and folders granted to their last entry. */
  readonly mounts: readonly string[]
}

export type ReadViews = {
  views: ReadView[]
  reads: string[]
  /** The host's folders shown as they are: a file made in one later is no granted one, and its read is reported. */
  live: string[]
}

/** With no more granted files than this, each is its own mount. */
const VIEWS_FROM = 100
/** And a folder with no more than this keeps them so. */
const VIEW_OVER = 8
/** A larger file is mounted in its view, not copied to it. */
const COPIED_UP_TO = 1024 * 1024
/** What the views of one task copy at most. */
const COPIED_IN_ALL = 128 * COPIED_UP_TO
/** bwrap's time grows by the square of its mounts: past this one, only to keep to `COPIED_IN_ALL`. */
const MOUNTED = 500
const MOUNTED_AT_MOST = 2000
/** More files than bwrap takes one by one (9,000 words, three each, less its own): copied, however large in all. */
const MOST_FILES = 2500

/**
 * Many granted files of one folder as ONE mount. bwrap's time grows by the
 * square of its mounts (2,000 files took 7 s) and it takes 9,000 words at
 * most. The folder is shown as one of vx's own that holds a copy of each
 * file, with what else is mounted in it on top. One granted to its last
 * entry is bound itself where the files are too much to copy, and only
 * there: it shows what appears in it later, and an editor's swap file
 * failed the check reading it. Not a hard link: one more link is a change
 * of the file to vx's own checks, and a dependency's output "changed while
 * the task ran". A folder a mask lies in, and the task's own directory,
 * keep their mounts; so does what a write grant already shows, which a
 * view would make read-only.
 */
export async function readViews(
  reads: readonly string[],
  others: {
    readonly writes: readonly string[]
    /** The folders and files hidden from the task. */
    readonly masks: readonly string[]
    /** Paths laid as something else than the host has there. */
    readonly laidOver: readonly string[]
    /** Folders shown as an entry only. */
    readonly entries: readonly string[]
    readonly cwd: string
  },
  tag: string,
  /** The links the wrap lays, `[target, at]`: one in a view is laid there. */
  links: ReadonlyArray<readonly [string, string]>,
): Promise<ReadViews> {
  const none = { views: [], reads: [...reads], live: [] }
  if (reads.length <= VIEWS_FROM) return none
  const writes = new Set(others.writes)
  const masks = new Set(others.masks)
  const files = new Map<string, Stats>()
  const rest = new Set<string>()
  for (const r of reads) {
    const st = lstatOrAbsent(r)
    if (st?.isFile() === true) files.set(r, st)
    else rest.add(r)
  }

  // Whether a folder is hidden but for what is granted in it.
  const hiddenAt = new Map<string, boolean>()
  const hidden = (dir: string): boolean => {
    let is = hiddenAt.get(dir)
    if (is !== undefined) return is
    if (writes.has(dir) || rest.has(dir)) is = false
    else is = masks.has(dir) || (dir !== path.dirname(dir) && hidden(path.dirname(dir)))
    hiddenAt.set(dir, is)
    return is
  }
  const count = new Map<string, number>()
  let viewable = 0
  for (const f of files.keys()) {
    if (writes.has(f) || !hidden(path.dirname(f))) continue
    viewable++
    for (let d = path.dirname(f); d !== path.dirname(d); d = path.dirname(d))
      count.set(d, (count.get(d) ?? 0) + 1)
  }
  if (viewable <= VIEWS_FROM) return none

  const above = (paths: Iterable<string>): Set<string> => {
    const out = new Set<string>()
    for (const p of paths)
      for (let d = p; d !== path.dirname(d) && !out.has(d); d = path.dirname(d)) out.add(d)
    return out
  }
  const busy = above([others.cwd, ...masks])
  const tops = new Set<string>()
  const topOf = (at: string): string | undefined => {
    for (let d = at; d !== path.dirname(d); d = path.dirname(d)) if (tops.has(d)) return d
    return undefined
  }
  for (const [d, n] of [...count].sort((a, b) => a[0].length - b[0].length))
    if (n > VIEW_OVER && !busy.has(d) && hidden(d) && topOf(d) === undefined) tops.add(d)
  if (tops.size === 0) return none

  const linkAt = new Map(links.map(([target, at]) => [at, target]))
  const entries = new Set(others.entries)
  // A mount needs its place on the host, which a folder bound itself can't be given.
  const unlike = above([
    ...others.laidOver,
    ...others.writes.filter((w) => {
      const st = lstatOrAbsent(w)
      return st === undefined || st.isSymbolicLink()
    }),
  ])
  let sum = 0
  for (const [f, st] of files) if (hidden(path.dirname(f)) && topOf(f) !== undefined) sum += st.size
  const tooMuch = sum > COPIED_IN_ALL
  const wholeAt = new Map<string, boolean>()
  /** Whether to bind a folder itself: each entry of it, to its last, is granted as it is. */
  const whole = (dir: string): boolean => {
    if (!tooMuch) return false
    let is = wholeAt.get(dir)
    if (is !== undefined) return is
    try {
      is =
        !unlike.has(dir) &&
        readdirSync(dir, { withFileTypes: true }).every((e) => {
          const at = path.join(dir, e.name)
          if (e.isSymbolicLink()) return linkAt.has(at) && linkAt.get(at) === readlinkSync(at)
          if (files.has(at) || rest.has(at) || writes.has(at)) return true
          if (!e.isDirectory()) return false
          return count.has(at) ? whole(at) : entries.has(at) && readdirSync(at).length === 0
        })
    } catch {
      is = false
    }
    wholeAt.set(dir, is)
    return is
  }

  try {
    const views = new Map<string, { at: string; stage?: string; mounts: string[] }>()
    for (const at of tops)
      views.set(at, {
        at,
        mounts: [],
        ...(whole(at) ? {} : { stage: path.join(viewStage(tag), String(views.size)) }),
      })
    const kept: string[] = []
    const copied: { from: string; to: string; st: Stats; view: { mounts: string[] } }[] = []
    const bound = new Set<string>()
    for (const [f, st] of files) {
      const top = hidden(path.dirname(f)) ? topOf(f) : undefined
      if (top === undefined || writes.has(f)) {
        kept.push(f)
        continue
      }
      const view = views.get(top)!
      if (view.stage === undefined) continue
      let own: string | undefined
      for (let d = path.dirname(f); d !== top; d = path.dirname(d))
        if (count.get(d)! > VIEWS_FROM && whole(d)) own = d
      if (own === undefined)
        copied.push({
          from: f,
          to: path.join(view.stage, path.relative(top, f)),
          st,
          view,
        })
      else if (!bound.has(own)) {
        bound.add(own)
        view.mounts.push(own)
      }
    }
    copied.sort((a, b) => b.st.size - a.st.size)
    let bytes = copied.reduce((sum, c) => sum + c.st.size, 0)
    let mounted = 0
    while (
      mounted < copied.length &&
      (bytes > COPIED_IN_ALL
        ? mounted < MOUNTED_AT_MOST
        : mounted < MOUNTED && copied[mounted]!.st.size > COPIED_UP_TO)
    ) {
      const { from, st, view } = copied[mounted++]!
      view.mounts.push(from)
      bytes -= st.size
    }
    // Too much either way: one mount each while bwrap takes them, else copied all the same.
    if (bytes > COPIED_IN_ALL && files.size <= MOST_FILES) {
      dropViews(tag)
      return none
    }
    const small = copied.slice(mounted)
    for (const { stage } of views.values())
      if (stage !== undefined) mkdirSync(stage, { recursive: true })
    for (const dir of new Set(small.map((c) => path.dirname(c.to))))
      mkdirSync(dir, { recursive: true })
    // Not in parallel: a third of the CPU for the same time, which the tasks beside it want.
    for (const [i, { from, to, st }] of small.entries()) {
      copyFileSync(from, to, constants.COPYFILE_FICLONE)
      chmodSync(to, st.mode)
      utimesSync(to, st.atime, st.mtime)
      if (i % 256 === 255) await Bun.sleep(0)
    }
    const inView = (r: string): boolean => linkAt.has(r) && topOf(r) !== undefined
    return {
      views: [...views.values()],
      reads: [...[...rest].filter((r) => !inView(r)), ...kept],
      live: [
        ...[...views.values()].filter((v) => v.stage === undefined).map((v) => v.at),
        ...bound,
      ],
    }
  } catch {
    dropViews(tag)
    return none
  }
}

/** bwrap's options that take two words, and those that take one, of the ones a line holds. */
const TWO = new Set(['--bind', '--ro-bind', '--dev-bind', '--symlink'])
const ONE = new Set(['--tmpfs', '--dir', '--remount-ro', '--proc', '--dev', '--perms'])

type Op = { name: string; at: string; from: string; start: number; end: number }

function opsOf(wrapped: string): { ops: Op[]; end: number } {
  const words = [...wrapped.matchAll(SHELL_WORD)]
  const ops: Op[] = []
  for (let i = 0; i < words.length; i++) {
    const name = words[i]![0]
    if (name === '--') return { ops, end: words[i]!.index }
    const n = TWO.has(name) ? 2 : ONE.has(name) ? 1 : 0
    const last = words[i + n]
    if (n === 0 || last === undefined) continue
    ops.push({
      name,
      at: unquoted(last[0]),
      from: unquoted(words[i + 1]![0]),
      start: words[i]!.index,
      end: last.index + last[0].length,
    })
    i += n
  }
  throw new Error("vx: the sandbox's line ends in a way vx does not know, so the task is not run")
}

/**
 * Lays each view's mount: after the last one at or above its folder, before
 * the first in it, which it would cover, and before the masks close. A
 * folder of vx's own is given a place for each mount in it, since bwrap can
 * make none in a read-only one, and each link; what covers a path the host
 * lacks has nothing to cover.
 */
export function withReadViews(wrapped: string, views: readonly ReadView[]): string {
  if (views.length === 0) return wrapped
  const { ops, end } = opsOf(wrapped)
  const cuts: { start: number; end: number; text: string }[] = []
  for (const view of views) {
    const { at: top, stage } = view
    const strictly = (p: string): boolean => p !== top && atOrUnder(p, top)
    let after = -1
    ops.forEach((o, i) => {
      if (o.name !== '--remount-ro' && o.name !== '--perms' && atOrUnder(top, o.at)) after = i
    })
    let first = ops.findIndex(
      (o, i) =>
        i > after && (o.name === '--remount-ro' || (o.name !== '--perms' && strictly(o.at))),
    )
    if (first > 0 && ops[first - 1]!.name === '--perms') first--
    const mount = (from: string, at: string): string =>
      `--ro-bind ${shellQuote(from)} ${shellQuote(at)} `
    const start = first === -1 ? end : ops[first]!.start
    cuts.push({
      start,
      end: start,
      text: mount(stage ?? top, top) + view.mounts.map((m) => mount(m, m)).join(''),
    })
    for (const m of view.mounts) place(view, m, statSync(m).isDirectory())
    const inner: string[] = [...view.mounts]
    for (const o of ops.slice(after + 1)) {
      if (!strictly(o.at) || o.name === '--perms' || o.name === '--remount-ro') continue
      // In a mount on top of the view: that one's own business.
      if (inner.some((m) => atOrUnder(o.at, m) && o.at !== m)) continue
      const cut = (): void => void cuts.push({ start: o.start, end: o.end, text: '' })
      if (o.name === '--symlink') {
        cut()
        place(view, o.at, o.from)
      } else if (o.name === '--dir') {
        place(view, o.at, true)
      } else if (o.name === '--ro-bind' && lstatOrAbsent(o.at) === undefined) {
        cut()
      } else {
        place(view, o.at, o.name === '--tmpfs' || statOrAbsent(o.from)?.isDirectory() === true)
        inner.push(o.at)
      }
    }
    if (stage !== undefined) likeHost(stage, top)
  }
  let out = ''
  let last = 0
  for (const c of cuts.sort((a, b) => a.start - b.start || a.end - b.end)) {
    out += wrapped.slice(last, c.start) + c.text
    last = c.end
  }
  return out + wrapped.slice(last)
}

/** Makes a folder, an empty file, or a link in a view's own folder, where nothing is. */
function place(view: ReadView, at: string, as: boolean | string): void {
  if (view.stage === undefined) return
  const names = path.relative(view.at, at).split(path.sep)
  let to = view.stage
  for (const [i, name] of names.entries()) {
    to = path.join(to, name)
    const st = lstatOrAbsent(to)
    // Never through a link: it leads to the host's own.
    if (st !== undefined && !st.isDirectory()) return
    if (st !== undefined) continue
    if (i < names.length - 1 || as === true) mkdirSync(to)
    else if (as === false) writeFileSync(to, '')
    else symlinkSync(as, to)
  }
}

/** Gives each folder of a view the mode of the host's, the deepest first: a copy of it carries that. */
function likeHost(stage: string, top: string): void {
  for (const e of readdirSync(stage, { withFileTypes: true }))
    if (e.isDirectory()) likeHost(path.join(stage, e.name), path.join(top, e.name))
  const st = statOrAbsent(top)
  if (st?.isDirectory() === true && (lstatSync(stage).mode & 0o7777) !== (st.mode & 0o7777))
    chmodSync(stage, st.mode & 0o7777)
}
