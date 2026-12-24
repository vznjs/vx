// Header and per-task framed output.
//
// Per-task block: ┌─ @vzn/vx#lint > success ├─ command oxlint --type-aware
// --type-check ├─ stdout Found 0 warnings and 0 errors. └─ @vzn/vx#lint ──
// (327ms) success
//
// Content lines are raw, no border or indent: a border collides with terminal
// wrapping and pollutes copy/paste; the dim section headers carry the
// structure.
//
// Each block is emitted whole at completion, so concurrent tasks never
// interleave, at the price of no live progress within a task (Turbo's
// `--ui=stream`).

import { withForwardArgs } from '../exec/index.js'
import {
  isCacheHit,
  isGroupTask,
  isKeyFailed,
  isStarting,
  markKeyFailed,
  type SandboxFix,
  type TaskNode,
  type TaskOutcome,
} from '../graph/index.js'
import { formatElapsed, maskedCommand, printable } from '../util/index.js'
import * as ui from '../ui/index.js'
import {
  fileMemo,
  GUTTER,
  hasEscape,
  idParts,
  lastRedraw,
  leavesStyle,
  linkPaths,
  paint,
  ruleWidth,
  STYLE_END,
  type ColorSupport,
  type Style,
} from '../ui/index.js'
import { neverStarted } from './summary.js'
import { outcomeLabel, outcomeWord, ranNoCache, skippedReason } from './events.js'

const NO_COLOR: ColorSupport = { enabled: false }
/** A piece of a task's output, as written: `err` for stderr. */
export interface OutputChunk {
  text: string
  err: boolean
}

/**
 * A task's output as a frame reads it: the chunks once, in order, and what
 * the frame must know before them (`content`) and after them (`leaves`),
 * so a log read back from its file is never held whole.
 */
export interface OutputSource {
  readonly chunks: Iterable<OutputChunk>
  /** Whether a chunk holds more than whitespace: without one, no `OUTPUT` section. */
  readonly content: boolean
  /** Once the chunks are read: whether the last chunk with an escape leaves a style on. */
  leaves(): boolean
}

/** `chunks` as a frame reads them. */
function arraySource(chunks: readonly OutputChunk[]): OutputSource {
  return {
    chunks,
    content: chunks.some((c) => c.text.trim().length > 0),
    leaves: () => {
      const styled = chunks.findLast((c) => hasEscape(c.text))
      return styled !== undefined && leavesStyle(styled.text)
    },
  }
}

export interface TaskBlockBody {
  /** What the task wrote, in order. Renders under `├─ OUTPUT`, stderr lines marked. */
  output?: readonly OutputChunk[]
  /** The same, read as it renders; wins over `output`. */
  source?: OutputSource
  /**
   * Characters dropped from the head of each stream, for a bounded (persistent)
   * task's output, rendered so a capped log never reads as complete.
   */
  droppedStdout?: number
  droppedStderr?: number
  /**
   * Where the command ran, relative to the workspace root, before its `$`:
   * a task names paths from its own directory, so a reader elsewhere (an
   * agent at the root) opened the wrong file. '' or absent: the root.
   */
  dir?: string
}

export function formatTaskBlock(
  node: TaskNode,
  outcome: TaskOutcome,
  body: TaskBlockBody,
  colors: ColorSupport = NO_COLOR,
  // Force the `$ cmd` line even for hits: a focused requested task's frame is
  // the same whether it ran or was cached.
  forceCommand = false,
  forwardArgs: readonly string[] = [],
  // The terminal opens OSC 8 links: a failed task's paths become links.
  links = false,
): string {
  // Not `+ '\n'`: a rope over a 100 MB frame was flattened into a copy.
  return [...taskBlockPieces(node, outcome, body, colors, forceCommand, forwardArgs, links)].join(
    '',
  )
}

/**
 * `formatTaskBlock` in pieces, rendered as they are taken: a frame read back
 * from its file is written as the reader takes it, never held.
 */
export function* taskBlockPieces(
  node: TaskNode,
  outcome: TaskOutcome,
  body: TaskBlockBody,
  colors: ColorSupport = NO_COLOR,
  forceCommand = false,
  forwardArgs: readonly string[] = [],
  links = false,
): Generator<string> {
  // Groups do no work and have no body: an empty box is noise. The summary and
  // analytics exclude them too. One whose key failed says why.
  if (isGroupTask(node) && !isKeyFailed(outcome)) return

  const out: string[] = []
  const lines = lineWriter((p) => out.push(p))

  const idPainted = paintTaskId(node, colors, { bold: true })
  const corner = (s: string) => paint('muted', s, colors)
  // A ready server's frame reads as the live one does: marked, and running.
  const mark = persistentMark(node, colors)
  const header = serving(node, outcome)
    ? paint('info', 'running', colors)
    : formatBlockHeader(outcome, colors)
  const close = `${whereNote(outcome, colors)} ${corner('──')}${closeTail(node, outcome, colors, false)}`
  const edgeId = cutTaskId(node, colors, [`${mark} ${corner('>')} ${header}`, `${mark}${close}`])
  lines.push(`${corner('┌─')} ${mark}${edgeId} ${corner('>')} ${header}`)
  // The edges cut the id: the body says it whole, once.
  if (edgeId !== idPainted) lines.push('', idPainted)

  // The command section shows what ran. Hits skip it, unless `forceCommand`.
  if (forceCommand || ranCommand(outcome)) {
    // No section label for the command (owner cut it) — the dim `$ `
    // line under the header reads as the command on its own.
    const at = body.dir === undefined || body.dir === '' ? '' : `${body.dir} `
    lines.push('', corner(hang(at, shownCommand(node, forwardArgs))), '')
  }

  const isFile = links && outcome.status === 'failed' ? fileMemo() : undefined
  const link =
    isFile === undefined ? undefined : (t: string) => linkPaths(t, node.projectDir, isFile)
  yield* taken(out)
  yield* pushOutputSection(
    lines,
    out,
    body.source ?? arraySource(body.output ?? []),
    (body.droppedStdout ?? 0) + (body.droppedStderr ?? 0),
    colors,
    link,
  )

  lines.push(...violationSection(outcome, colors))

  lines.push(`${corner('└─')} ${mark}${edgeId}${close}`, '')
  yield* taken(out)
}

/** What `out` holds, emptied. */
function* taken(out: string[]): Generator<string> {
  if (out.length > 0) yield* out.splice(0)
}

/**
 * Lines written as `lines.join('\n')` would join them, each as it comes:
 * `raw` continues the last line, `end` too (its style end).
 */
interface LineWriter {
  push(...lines: string[]): void
  raw(text: string): void
}

function lineWriter(write: (piece: string) => void): LineWriter {
  let first = true
  return {
    push(...lines) {
      for (const line of lines) {
        if (first) first = false
        // Apart when long: joined, a 1 Mi slice of a log was copied again.
        else if (line.length > 4096) write('\n')
        else {
          write(`\n${line}`)
          continue
        }
        if (line.length > 0) write(line)
      }
    },
    raw(text) {
      if (text.length > 0) write(text)
    },
  }
}

/** What a bounded capture dropped from its head, so a capped log never reads as whole. */
function droppedNote(lost: number, colors: ColorSupport): string {
  return paint('muted', `… ${lost} earlier character${lost === 1 ? '' : 's'} dropped`, colors)
}

/**
 * One `├─ <LABEL>` section, with the head-dropped notice; shared by the task
 * frame and the persistent tail so they cannot drift.
 */
function pushStreamSection(
  lines: string[],
  text: string,
  title: string,
  color: Style,
  lost: number,
  colors: ColorSupport,
): void {
  if (text.trim().length === 0) return
  lines.push(sectionLine(title, color, colors), '')
  if (lost > 0) {
    lines.push(droppedNote(lost, colors))
  }
  pushBodyLines(lines, text)
  if (leavesStyle(text)) lines.push(`${lines.pop()}${STYLE_END}`)
  lines.push('')
}

/**
 * The `├─ OUTPUT` section: lines in the order written, so an error stays beside
 * its context. A stderr line is red; uncoloured, the bytes are untouched. A
 * line the task coloured keeps its colours (a reset would end ours mid-line). A
 * line takes the stream that began it.
 */
function* pushOutputSection(
  lines: LineWriter,
  out: string[],
  output: OutputSource,
  lost: number,
  colors: ColorSupport,
  link?: (line: string) => string,
): Generator<string> {
  if (!output.content) return
  lines.push(sectionLine('OUTPUT', 'strong', colors), '')
  if (lost > 0) {
    lines.push(droppedNote(lost, colors))
  }
  const emit = (line: string, err: boolean): void => {
    const text = link === undefined ? line : link(line)
    if (!err || !colors.enabled) lines.push(text)
    else lines.push(hasEscape(line) ? text : paint('error', text, colors))
  }
  // A line begun on a stream that leaves its bytes untouched is written as
  // it comes. One that is painted or linked is held until its newline: the
  // paint depends on the whole line.
  const untouched = (err: boolean): boolean => link === undefined && (!err || !colors.enabled)
  // A run of untouched lines is pushed as one slice: an object and string per
  // line peaked a 50 MB log's frame at ~11x its size.
  let open: { parts: string[]; err: boolean } | null = null
  let rawOpen = false
  for (const c of output.chunks) {
    // What the last chunk rendered leaves before the next is read.
    yield* taken(out)
    const text = c.text
    let at = 0
    if (rawOpen || open !== null) {
      const nl = text.indexOf('\n')
      const part = nl < 0 ? text : text.slice(0, nl)
      if (rawOpen) lines.raw(part)
      else open!.parts.push(part)
      if (nl < 0) continue
      if (open !== null) emit(open.parts.join(''), open.err)
      open = null
      rawOpen = false
      at = nl + 1
    }
    if (untouched(c.err)) {
      const last = text.lastIndexOf('\n')
      if (last >= at) {
        lines.push(text.slice(at, last))
        at = last + 1
      }
    } else {
      for (let nl = text.indexOf('\n', at); nl >= 0; nl = text.indexOf('\n', at)) {
        emit(text.slice(at, nl), c.err)
        at = nl + 1
      }
    }
    if (at < text.length) {
      if (untouched(c.err)) {
        lines.push(text.slice(at))
        rawOpen = true
      } else open = { parts: [text.slice(at)], err: c.err }
    }
  }
  if (open !== null) emit(open.parts.join(''), open.err)
  if (output.leaves()) lines.raw(STYLE_END)
  lines.push('')
}

/**
 * Section labels are bold and state-coloured (stdout green, stderr red, sandbox
 * yellow, command plain); only the command content is grey. A dim rule trails
 * each label to the frame width, and sections get vertical margins.
 */
function sectionLine(title: string, color: Style, colors: ColorSupport): string {
  const corner = (s: string) => paint('muted', s, colors)
  const label = paint(color, title, colors, true)
  // As wide as the footer's rule, so the frames and the footer line up.
  const rule = corner('─'.repeat(Math.max(1, ruleWidth(colors) - 4 - title.length)))
  return `${corner('├─')} ${label} ${rule}`
}

/**
 * Append each line raw, so wrapping never meets frame glyphs; the trailing
 * newline is trimmed.
 */
function pushBodyLines(lines: string[], text: string): void {
  for (const line of text.replace(/\n$/, '').split('\n')) lines.push(line)
}

function paintTaskId(node: TaskNode, colors: ColorSupport, opts: { bold?: boolean } = {}): string {
  return idParts(node.projectName, node.projectName, node.taskName, colors, opts)
}

/**
 * The id a frame's edge has room for beside `rest` (each edge's other
 * text, painted): a terminal too narrow for an edge wrapped it. The
 * project's name gives way first, cut in its middle, then the task's end;
 * off a terminal the id stays whole.
 */
function cutTaskId(node: TaskNode, colors: ColorSupport, rest: readonly string[]): string {
  const whole = paintTaskId(node, colors, { bold: true })
  if (colors.columns === undefined) return whole
  // `┌─ ` / `└─ ` lead each edge.
  const room = colors.columns - 3 - Math.max(...rest.map((r) => Bun.stringWidth(Bun.stripANSI(r))))
  const width = Bun.stringWidth(node.id)
  if (width <= room) return whole
  const task = node.taskName
  const projectRoom = room - 1 - Bun.stringWidth(task)
  const [project, taskText] =
    projectRoom >= 5
      ? [cutMiddle(node.projectName, projectRoom), task]
      : [cutMiddle(node.projectName, 5), cutEnd(task, Math.max(2, room - 6))]
  return idParts(node.projectName, project, taskText, colors, { bold: true })
}

/** `text` at most `room` columns, its middle given to `…`. */
function cutMiddle(text: string, room: number): string {
  const chars = Array.from(text)
  if (Bun.stringWidth(text) <= room) return text
  const head = Math.ceil((room - 1) / 2)
  let a = ''
  for (const ch of chars) {
    if (Bun.stringWidth(a + ch) > head) break
    a += ch
  }
  let b = ''
  for (const ch of chars.reverse()) {
    if (Bun.stringWidth(a + ch + b) + 1 > room) break
    b = ch + b
  }
  return `${a}…${b}`
}

/** `text` at most `room` columns, its end given to `…`. */
function cutEnd(text: string, room: number): string {
  if (Bun.stringWidth(text) <= room) return text
  let out = ''
  for (const ch of Array.from(text)) {
    if (Bun.stringWidth(out + ch) + 1 > room) break
    out += ch
  }
  return `${out}…`
}

// ── Reported-line grid: status · cache · usual · time · … · name ──────── No
// glyph: the status word (at the Summary's value column) and cache word are the
// two axes, each coloured. Time is right-aligned in a fixed cell so a ticking
// elapsed never shifts the row. Detail lives in the frame.
const TIME_COL = 7 // "0ms" … "999.99s", then "16m 40s" … "99m 59s"
const STATUS_COL = 7 // "success" / "running" / "skipped" / "aborted" / "not run"
const CACHE_COL = 8 // "no-cache" / "remote" / "local" / "fresh" / "miss"
const BLOCKED_COL = 7 // `blocks`: how many tasks are downstream of the row's
const USUAL_COL = 7 // "~18s" live, "+6.0s" / "−1m 05s" after
const CPU_COL = 5 // "180%", "1200%"
const MEM_COL = 6 // "412MB", "1.1GB", "1023MB"
const OUT_COL = 7 // `outputs`: "12MB", "900B"
const WORKER_COL = 12 // `local`, or a plugin's name for the machine, cut at 12

// A row's padding, built once: `' '.repeat` per cell was ~7 ms of an
// 8,002-hit warm run's rows, the largest single cost of writing them.
const SPACES = Array.from({ length: 33 }, (_, n) => ' '.repeat(n))

/** `n` spaces (none below 1). */
function pad(n: number): string {
  return n <= 0 ? '' : (SPACES[n] ?? ' '.repeat(n))
}

/** Right-align the duration in a TIME_COL cell (pad on the left). */
function timeCell(ms: number | null, colors: ColorSupport): string {
  if (ms === null) return pad(TIME_COL - 1) + paint('muted', UNKNOWN, colors)
  let raw = formatElapsed(ms)
  // `1000.00s` is wider than the cell; minutes fit it up to `99m 59s`.
  if (raw.length > TIME_COL) raw = formatElapsed(ms, true)
  // The time is the row's fact (value level); the cells around it are meta.
  return pad(TIME_COL - raw.length) + paint('value', raw, colors)
}

/**
 * Paint `text`, padded to `width` by visible length. An empty colour renders
 * dim (`miss`); empty text is a blank cell.
 */
function cell(text: string, color: Style | '', width: number, colors: ColorSupport): string {
  const painted = text === '' ? '' : paint(color === '' ? 'muted' : color, text, colors)
  return painted + pad(width - text.length)
}

/** Task-axis word + color (a cache hit is a success). */
function statusOf(o: TaskOutcome): { word: string; color: Style } {
  switch (o.status) {
    case 'failed':
      return o.allowed === true ? ALLOWED : FAILED
    case 'skipped':
      return SKIPPED
    default:
      return SUCCEEDED
  }
}
// One each, never one per row: callers only read them.
const FAILED: { word: string; color: Style } = { word: 'failed', color: 'error' }
const SKIPPED: { word: string; color: Style } = { word: 'skipped', color: 'warn' }
/** A failure its `exec.allowFailures` allows: failed, amber, failing no run. */
const ALLOWED: { word: string; color: Style } = { word: 'failed', color: 'warn' }
const SUCCEEDED: { word: string; color: Style } = { word: 'success', color: 'ok' }

/** Whether the task ran its command: a hit whose restore failed did not, nor a task with no key. */
function ranCommand(o: TaskOutcome): boolean {
  if (o.cache?.kept === true) return false
  return (
    o.status === 'success' || (o.status === 'failed' && o.restoreFailed !== true && !isKeyFailed(o))
  )
}

/**
 * Cache-axis word + color. Empty for states that never reached the cache,
 * a hit whose restore failed (neither a miss nor a hit) and a task with no key.
 */
function cacheOf(o: TaskOutcome): { word: string; color: Style } {
  if (o.restoreFailed === true || isKeyFailed(o)) return NO_CACHE_WORD
  if (o.cache?.kept === true) return KEPT
  switch (o.status) {
    case 'success':
    case 'failed':
      // A task no cache answered for never consulted one: not a miss.
      return ranNoCache(o) ? NO_CACHE : MISS // dim
    case 'cache-hit':
      return o.cache?.restored === false ? FRESH : LOCAL
    case 'cache-hit-remote':
      return o.cache?.restored === false ? FRESH : REMOTE
    default:
      return NO_CACHE_WORD
  }
}
const NO_CACHE_WORD: { word: string; color: Style } = { word: '', color: 'muted' }
const NO_CACHE: { word: string; color: Style } = { word: 'no-cache', color: 'muted' }
const MISS: { word: string; color: Style } = { word: 'miss', color: 'muted' }
/** `vx watch` kept the last cycle's result: nothing ran (orchestrator/watch-kept.ts). */
const KEPT: { word: string; color: Style } = { word: 'kept', color: 'muted' }
const FRESH: { word: string; color: Style } = { word: 'fresh', color: 'ok' }
const LOCAL: { word: string; color: Style } = { word: 'local', color: 'local' }
const REMOTE: { word: string; color: Style } = { word: 'remote', color: 'remote' }

/**
 * One task row on the list grid: `<status> <cache> <usual> <time> <cpu> <mem>
 * <outputs> <blocks> <worker> <mark> <name>`. `ms = null` blanks the time (a
 * skip); `cache = ''` and absent cells are blank.
 */
export function formatTaskRow(
  ms: number | null,
  status: string,
  statusColor: Style | '',
  cache: string,
  cacheColor: Style | '',
  paintedId: string,
  colors: ColorSupport = NO_COLOR,
  cells: RowCells = {},
): string {
  // Every cell says something: one with nothing in it reads `—`.
  const st = cell(status || UNKNOWN, statusColor, STATUS_COL, colors)
  // `aborting` runs one into the cache cell.
  const ca = cell(
    cache || UNKNOWN,
    cache === '' ? '' : cacheColor,
    CACHE_COL - Math.max(0, status.length - STATUS_COL),
    colors,
  )
  const shown = gridOf(colors)
  let row = `${ROW_LEAD}${st} ${ca} `
  if (shown.usual) {
    const usual =
      cells.usual === undefined || cells.usual.text === '' ? unknownUsual(colors) : cells.usual
    row += `${pad(USUAL_COL - usual.text.length)}${usual.painted} `
  }
  row += `${timeCell(ms, colors)} `
  if (shown.cpu)
    row += `${right(cells.cpu == null ? UNKNOWN : `${Math.round(cells.cpu * 100)}%`, CPU_COL, colors)} `
  if (shown.mem)
    row += `${right(cells.memBytes == null ? UNKNOWN : formatSize(cells.memBytes), MEM_COL, colors)} `
  if (shown.outputs)
    row += `${right(cells.outputBytes == null ? UNKNOWN : formatSize(cells.outputBytes), OUT_COL, colors)} `
  if (shown.blocks) {
    const blocks = cells.blocks || UNKNOWN
    row += `${pad(BLOCKED_COL - blocks.length)}${paint(blocks === '0' || blocks === UNKNOWN ? 'muted' : 'value', blocks, colors)} `
  }
  if (shown.worker) {
    const worker = workerName(cells.worker || UNKNOWN)
    row += `${placeCell(worker, colors)}${pad(WORKER_COL - worker.length)} `
  }
  const lead = `${row}${cells.critical === true ? paint('warn', CRITICAL_MARK, colors) : ' '} `
  // With every optional column gone a 50-column terminal still left a name
  // 11 columns, and the row wrapped: there the name gives way in its middle.
  // Under 8 columns a cut name says nothing (`…`): it goes under the row.
  if (colors.columns !== undefined && colors.columns < FULL_ROW + NAME_ROOM) {
    const room = colors.columns - Bun.stringWidth(lead)
    if (Bun.stringWidth(paintedId) <= room) return `${lead}${paintedId}`
    if (room >= NAME_MIN) return `${lead}${cutPaintedMiddle(paintedId, room)}`
    const under = colors.columns - GUTTER
    const name = Bun.stringWidth(paintedId) > under ? cutPaintedMiddle(paintedId, under) : paintedId
    return `${lead.trimEnd()}\n${ROW_LEAD}${name}`
  }
  return `${lead}${paintedId}`
}

// oxlint-disable-next-line no-control-regex
const ESCAPE = /\x1b\[[0-9;]*m|\x1b\]8;[^\x07\x1b]*(?:\x07|\x1b\\)/y

/**
 * Painted `text` at most `room` columns, its middle given to `…`; every
 * escape is kept, so each half keeps its colour and every style ends.
 */
function cutPaintedMiddle(text: string, room: number): string {
  const head = Math.ceil((room - 1) / 2)
  const tail = room - 1 - head
  const total = Bun.stringWidth(text)
  let at = 0
  let out = ''
  let marked = false
  for (let i = 0; i < text.length;) {
    ESCAPE.lastIndex = i
    const esc = ESCAPE.exec(text)
    if (esc !== null) {
      out += esc[0]
      i += esc[0].length
      continue
    }
    const ch = String.fromCodePoint(text.codePointAt(i)!)
    const w = Bun.stringWidth(ch)
    if (at + w <= head || at >= total - tail) out += ch
    else if (!marked) {
      out += '…'
      marked = true
    }
    at += w
    i += ch.length
  }
  return out
}

/** The grid's optional columns, each shown or left out. */
interface Grid {
  readonly usual: boolean
  readonly cpu: boolean
  readonly mem: boolean
  readonly outputs: boolean
  readonly blocks: boolean
  readonly worker: boolean
}

const FULL_GRID: Grid = {
  usual: true,
  cpu: true,
  mem: true,
  outputs: true,
  blocks: true,
  worker: true,
}

// What a narrowing terminal gives up first: an 80-column one wrapped every
// row and the header, the task's name on a line of its own. Status, cache
// and time always stay.
const DROP_ORDER: readonly (keyof Grid)[] = ['blocks', 'outputs', 'worker', 'cpu', 'mem', 'usual']
const COL_WIDTH: Record<keyof Grid, number> = {
  usual: USUAL_COL + 1,
  cpu: CPU_COL + 1,
  mem: MEM_COL + 1,
  outputs: OUT_COL + 1,
  blocks: BLOCKED_COL + 1,
  worker: WORKER_COL + 1,
}
/** What a name gets before its row wraps: most ids fit. */
const NAME_ROOM = 24
/** The least a cut task name keeps beside its row (`pac…ld`). */
const NAME_MIN = 8
const FULL_ROW =
  GUTTER +
  STATUS_COL +
  1 +
  CACHE_COL +
  1 +
  TIME_COL +
  1 +
  2 +
  Object.values(COL_WIDTH).reduce((a, b) => a + b, 0)

// One grid per width: thousands of rows ask it.
const grids = new Map<number, Grid>()

/** The columns a terminal `colors.columns` wide shows; every one off a terminal. */
function gridOf(colors: ColorSupport): Grid {
  const columns = colors.columns
  if (columns === undefined || columns >= FULL_ROW + NAME_ROOM) return FULL_GRID
  let grid = grids.get(columns)
  if (grid === undefined) {
    const shown = { ...FULL_GRID }
    let width = FULL_ROW
    for (const col of DROP_ORDER) {
      if (width + NAME_ROOM <= columns) break
      shown[col] = false
      width -= COL_WIDTH[col]
    }
    grids.set(columns, (grid = shown))
  }
  return grid
}

/** A cell with nothing in it: unknown, or not applying to the row (a hit ran nothing). */
const UNKNOWN = '\u2014'

/**
 * The critical path's mark, before the task's name: the row's task held the
 * run's end while others ran beside it. One glyph, yellow.
 */
const CRITICAL_MARK = '\u25c6'

/** A grid row's lead: the gutter, so a row starts where a field's value does. */
const ROW_LEAD = ' '.repeat(GUTTER)

/** A row's cells past time, status and cache; each blank when absent, `—` when null. */
export interface RowCells {
  /** After the time, pre-painted: `~18s` live, `+6.0s` / `−1.4s` after. */
  usual?: { text: string; painted: string }
  /** Cores in use (live) or on average (after): 1.8 prints `180%`. */
  cpu?: number | null
  /** Resident memory now (live) or at its peak (after). */
  memBytes?: number | null
  /** The bytes of the task's outputs: what its save stored, or its hit restored. */
  outputBytes?: number | null
  /** How many tasks are downstream. */
  blocks?: string
  /** The machine it runs or ran on: `local`, or the executor's name for it. */
  worker?: string
  /** On the critical path: `◆` before the task's name. */
  critical?: boolean
}

function right(text: string, width: number, colors: ColorSupport): string {
  return pad(width - text.length) + paint('muted', text, colors)
}

/** `900B`, `412MB`, `1.1GB`: one width for a size, whatever it is. */
export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`
  // Each tier is the printed value's: 1 MiB less 100 bytes printed `1024KB`,
  // 999.6 MB `1000MB` and 9.97 GB `10.0GB`, each a column wider than a size.
  const kb = Math.round(bytes / 1024)
  if (kb < 1024) return `${kb}KB`
  const mb = bytes / 1024 / 1024
  if (Number(mb.toFixed(1)) < 10) return `${mb.toFixed(1)}MB`
  if (Math.round(mb) < 1000) return `${Math.round(mb)}MB`
  const gb = mb / 1024
  return Number(gb.toFixed(1)) < 10 ? `${gb.toFixed(1)}GB` : `${Math.round(gb)}GB`
}

// A run names a handful of workers over thousands of rows: each painted
// once (escaping and painting per row was ~12 ms of a 9,603-task warm run).
const placeCells = new WeakMap<ColorSupport, Map<string, string>>()

function placeCell(worker: string, colors: ColorSupport): string {
  if (worker === UNKNOWN) return paint('muted', UNKNOWN, colors)
  let byName = placeCells.get(colors)
  if (byName === undefined) placeCells.set(colors, (byName = new Map()))
  let painted = byName.get(worker)
  if (painted === undefined) byName.set(worker, (painted = ui.inline(ui.place(worker), colors)))
  return painted
}

/** A worker's name in its 12 columns: a longer one ends in `…`. */
function workerName(name: string): string {
  return name.length > WORKER_COL ? `${name.slice(0, WORKER_COL - 1)}\u2026` : name
}

/** A task's average cores over its run: CPU time over wall time. */
function coresOf(o: TaskOutcome): number | undefined {
  return o.usage?.cpuMs === undefined || o.durationMs <= 0
    ? undefined
    : o.usage?.cpuMs / o.durationMs
}

/**
 * The `±usual` cell: how far a run was from its usual time, red or green beyond
 * a fifth either way, dim within; `—` with no history for the task, blank with
 * no history to ask.
 */
export function usualCell(
  ms: number,
  usualMs: number | null | undefined,
  colors: ColorSupport = NO_COLOR,
): { text: string; painted: string } {
  if (usualMs === undefined) return { text: '', painted: '' }
  if (usualMs === null || usualMs <= 0) return unknownUsual(colors)
  const d = ms - usualMs
  const text = `${d >= 0 ? '+' : '\u2212'}${formatElapsed(Math.abs(d), true)}`
  if (Math.abs(d) <= usualMs * 0.2) return { text, painted: paint('muted', text, colors) }
  return { text, painted: paint(d > 0 ? 'error' : 'ok', text, colors) }
}

/** The `usual` cell of a task history has never timed. */
export function unknownUsual(colors: ColorSupport = NO_COLOR): { text: string; painted: string } {
  return { text: UNKNOWN, painted: paint('muted', UNKNOWN, colors) }
}

/**
 * The header over a task list: dim and underlined across the line, straight
 * over its rows (bold in a hue, it blended in).
 */
export function formatListHeader(colors: ColorSupport = NO_COLOR): string {
  return header('\u00b1usual', colors)
}

/**
 * The live list's header: the usual duration where the results list has
 * how far a task ran from it; the other columns are the results'.
 */
export function formatRunningHeader(colors: ColorSupport = NO_COLOR): string {
  return header('usual', colors)
}

function header(usual: string, colors: ColorSupport): string {
  const shown = gridOf(colors)
  let head = `${'status'.padEnd(STATUS_COL)} ${'cache'.padEnd(CACHE_COL)} `
  if (shown.usual) head += `${usual.padStart(USUAL_COL)} `
  head += `${'time'.padStart(TIME_COL)} `
  if (shown.cpu) head += `${'cpu'.padStart(CPU_COL)} `
  if (shown.mem) head += `${'mem'.padStart(MEM_COL)} `
  if (shown.outputs) head += `${'outputs'.padStart(OUT_COL)} `
  if (shown.blocks) head += `${'blocks'.padStart(BLOCKED_COL)} `
  if (shown.worker) head += `${'worker'.padEnd(WORKER_COL)} `
  return paint('muted', `${head}  task`, colors)
}

/**
 * The task list on its grid, under its header: the run's results panel's
 * body, and `vx last`'s, so a replay reads as the run did.
 */
export function taskList(rows: readonly ((colors: ColorSupport) => string)[]): ui.Block {
  return { head: formatListHeader, lines: (c) => rows.map((row) => row(c)) }
}

/** What history keeps of a task's row: `vx last` draws it again from this. */
export interface RecordedRow {
  project: string
  task: string
  status: string
  /** A failure its `exec.allowFailures` allowed: amber. */
  allowed?: boolean
  durationMs: number
  /** Null on a cached task's failure: its hit's restore failed. */
  cacheHit: boolean | null
  restored: boolean | null
  cached: boolean | null
  cpuMs: number | null
  peakRssBytes: number | null
  placement: string | null
  outputBytes: number | null
  blocks: number | null
  /** Its key was not derived: no command ran and no cache was asked. */
  keyNotDerived?: boolean
  /** Its run's policy read and wrote no cache (`--no-cache`). */
  cacheOff?: boolean
}

/**
 * A recorded task's row, as the run printed it; `note` (dim) after its id.
 * `usualMs` is the task's usual time now, from history (`null`: never timed).
 */
export function formatRecordedRow(
  r: RecordedRow,
  colors: ColorSupport = NO_COLOR,
  note = '',
  usualMs?: number | null,
): string {
  // The row functions read a node's names and whether it declared a cache.
  const node = {
    id: `${r.project}#${r.task}`,
    projectName: r.project,
    taskName: r.task,
    config: r.cached === false ? {} : { cache: true },
  } as unknown as TaskNode
  const o = {
    node,
    status: r.status,
    durationMs: r.durationMs,
    ...(r.status === 'failed' && r.cached === true && r.cacheHit === null
      ? { restoreFailed: true }
      : {}),
    ...(r.status === 'failed' && r.allowed === true ? { allowed: true } : {}),
    cache: {
      ...(r.cacheOff === true ? { off: true } : {}),
      ...(r.restored !== null ? { restored: r.restored } : {}),
      ...(r.outputBytes !== null ? { outputBytes: r.outputBytes } : {}),
    },
    usage: {
      ...(r.cpuMs !== null ? { cpuMs: r.cpuMs } : {}),
      ...(r.peakRssBytes !== null ? { peakRssBytes: r.peakRssBytes } : {}),
    },
    ...(r.placement !== null ? { placement: { where: r.placement } } : {}),
    // History keeps a row only for an aborted task that started.
    ...(r.status === 'aborted' ? { timing: { startNs: 0n } } : {}),
  } as TaskOutcome
  if (r.keyNotDerived === true) markKeyFailed(o)
  const blocks = r.blocks ?? undefined
  const row =
    o.status === 'skipped'
      ? formatTaskSkippedLine(node, colors, undefined, blocks)
      : o.status === 'aborted'
        ? formatTaskAbortedLine(node, o, colors, blocks)
        : isCacheHit(o.status)
          ? formatTaskHitLine(node, o, colors, false, blocks)
          : formatTaskExecutedLine(node, o, colors, false, blocks, usualMs)
  return withNote(row, node.id, note, colors).join('\n')
}

/**
 * A running task's usual duration, fixed while its elapsed counts up: `~5.2s`,
 * `~42s`, `~2m 05s`.
 */
export function formatExpected(ms: number): string {
  // The tier by the rounded value: 999.6 ms printed `~1000ms`.
  if (Math.round(ms) < 1000) return `~${Math.round(ms)}ms`
  if (ms < 9950) return `~${(ms / 1000).toFixed(1)}s`
  const s = Math.round(ms / 1000)
  if (s < 60) return `~${s}s`
  return `~${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`
}

/** A task `--dry` lists: what the run would do with it, on the running list's grid. */
export interface PlannedRow {
  node: TaskNode
  status: string
  /** The status word's hue. */
  tone: Style
  cache: string
  cacheTone: Style | ''
  /** Its usual time, from history; null for a task that runs and history never timed. */
  usualMs?: number | null
  /** What a remote hit would download. */
  outputBytes?: number
  /** How many tasks are downstream of it. */
  blocks?: number
  worker: string
  /** Dim, after the id: its description, why it is affected. */
  note: string
}

/** `--dry`'s list: the running list's header and grid, so a plan reads as the run would. */
export function planList(rows: readonly PlannedRow[]): ui.Block {
  return {
    head: formatRunningHeader,
    lines: (c) =>
      rows.flatMap((r) => {
        const usual =
          r.usualMs === undefined
            ? undefined
            : r.usualMs === null
              ? UNKNOWN
              : formatExpected(r.usualMs)
        const row = formatTaskRow(
          null,
          r.status,
          r.tone,
          r.cache,
          r.cacheTone,
          paintTaskId(r.node, c),
          c,
          {
            ...(usual !== undefined
              ? { usual: { text: usual, painted: paint('muted', usual, c) } }
              : {}),
            ...(r.outputBytes !== undefined ? { outputBytes: r.outputBytes } : {}),
            ...(r.blocks !== undefined ? { blocks: String(r.blocks) } : {}),
            worker: r.worker,
          },
        )
        return withNote(row, r.node.id, r.note, c)
      }),
  }
}

/**
 * A row's dim note (a `--dry` reason, `vx last`'s `exit 3`) beside it. A
 * terminal too narrow for it there (an `--affected` chain runs past 130
 * columns) wraps it into the next row: it goes on its own line, under the
 * task's name where it fits there, else at the gutter, where a field's value
 * starts. Off a terminal it stays beside.
 */
function withNote(row: string, id: string, raw: string, c: ColorSupport): string[] {
  if (raw === '') return [row]
  // A config's description is the user's text: its line break split the row.
  const note = printable(raw)
  const width = Bun.stringWidth(Bun.stripANSI(row))
  if (c.columns === undefined || width + 2 + Bun.stringWidth(note) <= c.columns)
    return [`${row}  ${paint('muted', note, c)}`]
  const name = width - Bun.stringWidth(id)
  const under = name + Bun.stringWidth(note) <= c.columns ? name : GUTTER
  return [row, `${' '.repeat(under)}${paint('muted', note, c)}`]
}

/** Compact one-liner for a cache hit with nothing to replay. */
export function formatTaskHitLine(
  node: TaskNode,
  o: TaskOutcome,
  colors: ColorSupport = NO_COLOR,
  onPath = false,
  blocks?: number,
): string {
  return formatOutcomeRow(
    o,
    paintTaskId(node, colors),
    o.durationMs,
    colors,
    onPath,
    ranCells(o, blocks),
  )
}

/**
 * The `--output-logs hash-only` line: outcome word, id, and key (absent when
 * never computed).
 */
export function formatTaskHashLine(
  node: TaskNode,
  o: TaskOutcome,
  colors: ColorSupport = NO_COLOR,
): string {
  const color = o.status === 'aborted' ? 'aborted' : statusOf(o).color
  const key = o.hash === undefined ? '' : ` ${paint('muted', o.hash, colors)}`
  return `${paint(color, outcomeWord(o), colors)} ${paintTaskId(node, colors)}${key}`
}

/** Compact one-liner for an executed task in broad mode. */
export function formatTaskExecutedLine(
  node: TaskNode,
  o: TaskOutcome,
  colors: ColorSupport = NO_COLOR,
  onPath = false,
  blocks?: number,
  usualMs?: number | null,
): string {
  const cells = executedCells(o, blocks)
  // A hit's time is a restore's, not the task's: nothing to compare.
  if (ranCommand(o)) cells.usual = usualCell(o.durationMs, usualMs, colors)
  return formatOutcomeRow(o, paintTaskId(node, colors), o.durationMs, colors, onPath, cells)
}

/**
 * An executed task's cells: where it ran, its average cores and peak
 * memory; a task that ran with either unread shows `—`, a hit nothing.
 */
export function executedCells(o: TaskOutcome, blocks: number | undefined): RowCells {
  const cores = coresOf(o)
  const ran = ranCommand(o)
  const cells = ranCells(o, blocks)
  if (cores !== undefined) cells.cpu = cores
  else if (ran) cells.cpu = null
  if (o.usage?.peakRssBytes !== undefined) cells.memBytes = o.usage.peakRssBytes
  else if (ran) cells.memBytes = null
  return cells
}

/**
 * The cells every row of a task that reached a machine carries. Assigned, not
 * spread: spreads were ~4 ms of 8,002 hits' rows.
 */
function ranCells(o: TaskOutcome, blocks: number | undefined): RowCells {
  const cells: RowCells = {}
  // A skip reached no machine.
  if (o.status !== 'skipped') cells.worker = o.placement?.where ?? 'local'
  if (blocks !== undefined) cells.blocks = String(blocks)
  // A row with no outputs size says so (`—`); blank read as a column left out.
  if (o.status !== 'skipped') cells.outputBytes = o.cache?.outputBytes ?? null
  return cells
}

/** Shared: render any outcome on the grid. */
function formatOutcomeRow(
  o: TaskOutcome,
  paintedId: string,
  ms: number | null,
  colors: ColorSupport,
  onPath: boolean,
  cells: RowCells,
): string {
  const st = statusOf(o)
  const ca = cacheOf(o)
  return (
    formatTaskRow(
      ms,
      st.word,
      st.color,
      ca.word,
      ca.color,
      paintedId,
      colors,
      onPath ? { ...cells, critical: true } : cells,
    ) + flakyNote(o, colors)
  )
}

/**
 * ` · <where>` after the id when an executor ran the task elsewhere: the dot
 * dim, the place in its own hue.
 */
function whereNote(o: TaskOutcome, colors: ColorSupport): string {
  const where = o.placement?.where
  return where === undefined
    ? ''
    : `${paint('muted', ' \u00b7', colors)} ${ui.inline(ui.place(where), colors)}`
}

/**
 * The dim flaky note on a task's row and frame: nothing prints below the
 * footer. Not proved flaky: its attempts if more than one, else ''.
 */
export function flakyNote(o: TaskOutcome, colors: ColorSupport = NO_COLOR): string {
  // A retry with no key to prove a flake (no `cache: true`) still ran:
  // the row is the only place a live run says so (`vx last` did).
  const count = o.attempts?.count ?? 1
  const flaky = o.attempts?.flaky
  if (flaky === undefined) return count > 1 ? ` ${paint('muted', `${count} attempts`, colors)}` : ''
  const said: string[] = []
  if (o.status === 'failed' && flaky.passes > 0) said.push(`passed ${flaky.passes}\u00d7 before`)
  if (o.status !== 'failed' && flaky.failures > 0) {
    said.push(`failed ${flaky.failures}\u00d7 before`)
  }
  if (count > 1) said.push(`${count} attempts`)
  const text = said.length === 0 ? 'flaky' : `flaky - ${said.join(' \u00b7 ')}`
  return ` ${paint('muted', text, colors)}`
}

/**
 * One line for a skipped task (it never ran); the blocker rides the row, since
 * nothing prints below the footer.
 */
export function formatTaskSkippedLine(
  node: TaskNode,
  colors: ColorSupport = NO_COLOR,
  skip?: Parameters<typeof skippedReason>[0],
  blocks?: number,
): string {
  const why = skippedReason(skip)
  const row = formatTaskRow(
    null,
    'skipped',
    'warn',
    '',
    '',
    paintTaskId(node, colors),
    colors,
    blocks === undefined ? {} : { blocks: String(blocks) },
  )
  if (why === '') return row
  // Beside a row a narrow terminal already fit, `• blocked by …` ran past its
  // edge and wrapped: there it goes under the row, as a dim note does.
  const last = row.slice(row.lastIndexOf('\n') + 1)
  const width = Bun.stringWidth(Bun.stripANSI(last))
  const note = `• ${why}`
  if (colors.columns === undefined || width + 1 + Bun.stringWidth(note) <= colors.columns)
    return `${row} ${paint('muted', note, colors)}`
  return `${row}\n${ROW_LEAD}${paint('muted', cutMiddle(note, colors.columns - GUTTER), colors)}`
}

/**
 * One row for a task a shutdown killed (`aborted`, time so far) or the stop
 * reached first (`not run`). Neither reached the cache.
 */
export function formatTaskAbortedLine(
  node: TaskNode,
  o: TaskOutcome,
  colors: ColorSupport = NO_COLOR,
  blocks?: number,
): string {
  const id = paintTaskId(node, colors)
  const bl: RowCells = blocks === undefined ? {} : { blocks: String(blocks) }
  if (neverStarted(o)) {
    return formatTaskRow(null, 'not run', '', '', '', id, colors, bl)
  }
  const cells = ranCells(o, blocks)
  if (isStarting(o))
    return formatTaskRow(o.durationMs, 'starting', 'info', '', '', id, colors, cells)
  return formatTaskRow(o.durationMs, 'aborted', 'aborted', '', '', id, colors, cells)
}

/**
 * Focused mode's live frame: output streams raw between an opening line (id,
 * command) and a closing one (id, duration, outcome).
 */
export function formatFrameOpen(
  node: TaskNode,
  colors: ColorSupport = NO_COLOR,
  forwardArgs: readonly string[] = [],
): string {
  const corner = (t: string) => paint('muted', t, colors)
  const cmd = shownCommand(node, forwardArgs)
  const mark = persistentMark(node, colors)
  const head = `${corner('┌─')} ${mark}${paintTaskId(node, colors, { bold: true })} ${corner('>')} `
  return hang(head, cmd)
}

/**
 * `prefix` then a command, its later lines under its first: flush left, a
 * multi-line command's `echo b` read as a line the task printed. A control
 * character in the config's text prints escaped, a tab aside: a raw
 * `\x1b[2J` cleared the screen.
 */
function hang(prefix: string, cmd: string): string {
  const pad = ' '.repeat(Bun.stringWidth(prefix) + 2)
  const lines = cmd.split('\n').map((l) => l.split('\t').map(printable).join('\t'))
  return `${prefix}$ ${lines.map((l, i) => (i === 0 || l === '' ? l : pad + l)).join('\n')}`
}

/**
 * Sandbox violations get their own section in the frame, in context with the
 * failing task. Shared by both renderers: the live frame once omitted it, so
 * debugging one task showed a failure with no violations.
 */
function violationSection(outcome: TaskOutcome, colors: ColorSupport): string[] {
  const vlines = outcome.sandbox?.lines
  if (!vlines || vlines.length === 0) return []
  // A pass's notes are the run's warnings (miss-outcome.ts), said once.
  if (outcome.status === 'success' && outcome.sandbox?.violations === 0) return []
  // Unique lines only (children trip the same denial repeatedly), printed
  // verbatim: a violation is evidence. Control bytes excepted, as `\xNN`: a
  // path named `ESC ]0;…` retitled the terminal. The outcome keeps every
  // record.
  const body = [...new Set(vlines)].map(printable)
  // Red: a violation fails the task. vx's note follows the evidence: the grants
  // that would allow it.
  const fix = outcome.sandbox?.fix
  const line = fix === undefined ? undefined : sandboxFixLine(fix)
  const dim = (text: string): string => paint('muted', text, colors)
  const note =
    fix === undefined
      ? []
      : [
          ...(line !== undefined ? [dim(`fix: ${line}`)] : []),
          ...(fix.withheld !== undefined
            ? [
                dim(
                  `credential path, grant it only on purpose: ${fix.withheld.map(printable).join(', ')}`,
                ),
              ]
            : []),
          '',
        ]
  // vx's own notes (`vx: …`) explain a failure; they are not denials.
  const denials = body.filter((l) => !l.startsWith('vx: ')).length
  return [
    sectionLine(denials > 0 ? `SANDBOX VIOLATIONS (${denials})` : 'SANDBOX', 'error', colors),
    '',
    ...body,
    '',
    ...note,
  ]
}

export function formatFrameClose(
  node: TaskNode,
  outcome: TaskOutcome,
  colors: ColorSupport = NO_COLOR,
  kept = false,
  stopped = false,
): string {
  const corner = (t: string) => paint('muted', t, colors)
  const mark = persistentMark(node, colors)
  // The opening edge, above the output, named the id whole.
  const tail = `${whereNote(outcome, colors)} ${corner('──')}${closeTail(node, outcome, colors, kept, stopped)}`
  const close = `${corner('└─')} ${mark}${cutTaskId(node, colors, [`${mark}${tail}`])}${tail}`
  const violations = violationSection(outcome, colors)
  return violations.length === 0 ? close : `${violations.join('\n')}\n${close}`
}

/** What ran: a requested task gets the args after `--`, as execute-task.ts appends them. */
export function shownCommand(
  node: TaskNode,
  forwardArgs: readonly string[],
  /** For a task that declares no `env`: what a caller of many worked out once. */
  own?: (command: string) => string,
): string {
  const exec = node.config.exec
  const command = withForwardArgs(exec?.command ?? '', node.requested ? forwardArgs : [])
  if (own !== undefined && exec?.env === undefined) return own(command)
  return maskedCommand(command, exec?.env)
}

function persistentMark(node: TaskNode, colors: ColorSupport): string {
  return node.config.exec?.persistent !== undefined ? `${paint('info', '▸', colors)} ` : ''
}

/** A ready server whose child still runs: its frame reads `running`, ▸ marking both ends. */
function serving(node: TaskNode, o: TaskOutcome): boolean {
  return (
    node.config.exec?.persistent !== undefined &&
    o.status === 'success' &&
    o.serverExit === undefined
  )
}

/**
 * The frame's close after its id: ` (<dur>) <status>`, `running` for a ready
 * server, `still running` for a kept one, `stopped` for one vx stopped.
 */
function closeTail(
  node: TaskNode,
  o: TaskOutcome,
  colors: ColorSupport,
  kept: boolean,
  stopped = false,
): string {
  if (!serving(node, o)) return formatBlockFooter(o, colors)
  if (kept) return ` ${paint('info', 'still running', colors)}`
  const dur = paint('muted', `(${formatElapsed(o.durationMs)})`, colors)
  return ` ${dur} ${stopped ? paint('muted', 'stopped', colors) : paint('info', 'running', colors)}`
}

/**
 * What a persistent task wrote after ready, as one trailing block in the live
 * frame's `▸ … running` vocabulary: a tail, not a completed log. Titles say
 * `(since ready)`; a head-dropped tail says what it lost. Empty body: ''.
 */
export function formatPersistentTailBlock(
  node: TaskNode,
  outcome: TaskOutcome,
  // Two bounded tails, one per stream: their order is lost, so the
  // streams print apart.
  body: { stdout?: string; stderr?: string },
  dropped: { stdout?: number; stderr?: number } = {},
  colors: ColorSupport = NO_COLOR,
  forwardArgs: readonly string[] = [],
  /** vx stopped it before this block printed: it closes `stopped`, not `running`. */
  stopped = false,
): string {
  const stdout = body.stdout ?? ''
  const stderr = body.stderr ?? ''
  if (stdout.trim().length === 0 && stderr.trim().length === 0) return ''
  const lines: string[] = [formatFrameOpen(node, colors, forwardArgs)]
  pushStreamSection(lines, stdout, 'STDOUT (since ready)', 'ok', dropped.stdout ?? 0, colors)
  pushStreamSection(lines, stderr, 'STDERR (since ready)', 'error', dropped.stderr ?? 0, colors)
  lines.push(formatFrameClose(node, outcome, colors, false, stopped))
  return lines.join('\n') + '\n'
}

/**
 * A kept server's output after the summary, a line at a time under its id, so
 * several servers read apart. `text` holds whole lines.
 */
export function formatKeptLines(node: TaskNode, text: string, colors: ColorSupport): string {
  const prefix = `${paintTaskId(node, colors)} ${paint('muted', '│', colors)} `
  return text
    .split('\n')
    .map((line) => {
      const shown = lastRedraw(line)
      return `${prefix}${shown}${leavesStyle(shown) ? STYLE_END : ''}\n`
    })
    .join('')
}

/**
 * Between the frame and the footer, one `▸ <id> running` row per persistent
 * task kept in the foreground.
 */
export function formatPersistentList(
  nodes: readonly TaskNode[],
  colors: ColorSupport = NO_COLOR,
  /** The ones not ready yet. */
  starting: ReadonlySet<TaskNode> = new Set(),
): string[] {
  return nodes.map(
    (n) =>
      `  ${paint('info', '▸', colors)} ${paintTaskId(n, colors)} ${paint('muted', starting.has(n) ? 'starting' : 'running', colors)}`,
  )
}

function formatBlockHeader(o: TaskOutcome, colors: ColorSupport): string {
  if (!isCacheHit(o.status)) return formatStatusTag(o, colors)
  // A remote restore is the one hit painted accent: bytes came off the wire.
  const hue = o.status === 'cache-hit-remote' && o.cache?.restored !== false ? 'info' : 'ok'
  const shortHash = o.hash ? o.hash.slice(0, 8) : ''
  return `${paint(hue, outcomeLabel(o), colors)} ${paint('muted', `• ${shortHash}`, colors)}`
}

function formatBlockFooter(o: TaskOutcome, colors: ColorSupport): string {
  // Footer: ` (<dur>) <status>`. The duration is what this run spent; for a
  // hit, probe and restore, not the stored exec time
  // (`TaskOutcome.cache.stored.durationMs`).
  if (neverStarted(o)) return ` ${paint('notRun', 'not run', colors)}`
  // Nothing ran: `success` beside an edited prompt said its command had.
  if (o.cache?.kept === true && o.status === 'success')
    return ` ${paint(KEPT.color, KEPT.word, colors)}`
  const dur = paint('muted', `(${formatElapsed(o.durationMs)})`, colors)
  const tag = formatStatusTag(o, colors)
  return ` ${dur} ${tag}${flakyNote(o, colors)}`
}

function formatStatusTag(o: TaskOutcome, colors: ColorSupport): string {
  const word = outcomeLabel(o)
  switch (o.status) {
    case 'failed':
      return o.allowed === true ? paint('warn', word, colors) : paint('error', word, colors, true)
    case 'skipped':
      return paint('warn', word, colors)
    case 'aborted':
      return paint(isStarting(o) ? 'muted' : 'aborted', word, colors)
    default:
      return paint('muted', word, colors)
  }
}

/** A fix path as the single-quoted JS literal the config line pastes. */
const jsString = (p: string): string => `'${printable(p.replace(/[\\']/g, '\\$&'))}'`

/**
 * The fix as the config line it is: `exec.sandbox.allow: { read: ['a'] }`,
 * or undefined when every denial was a withheld credential path.
 */
function sandboxFixLine(f: SandboxFix): string | undefined {
  const fix = Object.entries(f as Record<string, string[] | true>).filter(
    ([k]) => k !== 'withheld' && k !== 'inputs' && k !== 'workspaceFiles',
  )
  if (fix.length === 0) return undefined
  const parts = fix.map(([k, list]) =>
    list === true ? `${k}: true` : `${k}: [${list.map(jsString).join(', ')}]`,
  )
  return `exec.sandbox.allow: { ${parts.join(', ')} }`
}
