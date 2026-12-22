// The design tokens: every colour, glyph and spacing vx prints. Nothing
// outside src/ui names a hue or writes an escape byte
// (tests/ui-only-output.unsafe.test.ts); a component asks for a style.

import { ciProvider, type Style, type Tone } from '../util/index.js'

export type { Style, Tone } from '../util/index.js'

/** Whether a stream paints, and how wide it is. */
export interface ColorSupport {
  enabled: boolean
  /** The terminal's width, read live; none off a terminal. Bars and rules fit it. */
  readonly columns?: number | undefined
}

const HUE: Record<Style, string> = {
  ok: '#22c55e', // green-500
  warn: '#eab308', // yellow-500
  error: '#ef4444', // red-500
  info: '#06b6d4', // cyan-500
  aborted: '#f97316', // orange-500: red's neighbour, not a failure
  notRun: '#a855f7', // purple-500: stopped before it began
  local: '#38bdf8', // sky-400
  remote: '#2563eb', // blue-600
  heading: '#a78bfa', // violet-400: the brand's first stop
  term: '#22d3ee', // cyan-400: a flag, a selector, an example to type
  value: '', // the terminal's own text colour, light or dark: `paint`
  muted: '',
  strong: '',
  label: '',
  border: '#6e7681', // a panel's rule: quiet, never a tone
  plain: '',
}

/** A tone's mark: the one glyph a status, a notice or a card opens with. */
export const SYMBOL: Record<Tone, string> = { ok: '✓', warn: '!', error: '✗', info: '›' }

/** Content sits this far in under its section or card head. */
export const INDENT = '  '
/** A field label's column: 8 wide, wider only if a label is. */
export const LABEL_MIN = 8
/** A meter's widest, and the label column beside it (2 indent + 8 label + 2 gap). */
const BAR_MAX = 50
/** The gutter a section's title sits in: a field's label column, a grid row's lead. */
export const GUTTER = 12
/** A title line's width when the terminal's is unknown (a pipe, a CI log): past a task's name. */
export const TABLE_WIDTH = 120
const BAR_LABEL = GUTTER

/**
 * Identity hues for the two halves of a `project#task` id, never a status
 * colour: one name, one hue, in every run, list and row.
 */
const IDENTITY = [
  '#a78bfa', // violet-400
  '#60a5fa', // blue-400
  '#e879f9', // fuchsia-400
  '#818cf8', // indigo-400
  '#c084fc', // purple-400
  '#93c5fd', // blue-300
  '#f472b6', // pink-400
] as const

/** A name's identity hue: a fold of the name into the palette. */
export function identityHue(name: string): string {
  // A run names each project and task in many rows: each folded once.
  let hue = hues.get(name)
  if (hue !== undefined) return hue
  let h = 0
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0
  hue = IDENTITY[h % IDENTITY.length]!
  if (hues.size < 65_536) hues.set(name, hue)
  return hue
}
const hues = new Map<string, string>()

/**
 * Standard env precedence:
 *   NO_COLOR non-empty → off (overrides FORCE_COLOR)
 *   FORCE_COLOR=0 or =false → off, even on a TTY
 *   FORCE_COLOR any other value → on (the empty string too)
 *   CLICOLOR_FORCE set and not `0` → on (bixense.com/clicolors)
 *   any CI (`onCi`) → on: a CI log looks like the terminal
 *   else: on iff the stream is a TTY that is not `TERM=dumb`.
 * `0` and `false` are the convention's "off" (supports-color, chalk,
 * Node); reading every non-empty value as on painted a piped CI log that
 * set `FORCE_COLOR=0` (nx#35292's bug).
 */
export function detectColors(stream: NodeJS.WriteStream = process.stdout): ColorSupport {
  const force = process.env['FORCE_COLOR']
  const enabled = process.env['NO_COLOR']
    ? false
    : force !== undefined
      ? force !== '0' && force !== 'false'
      : clicolorForce() || onCi() || (stream.isTTY === true && !dumbTerminal())
  return {
    enabled,
    get columns() {
      // A pty of no size (0x0) reads 0: unknown, not one column to wrap at.
      return stream.isTTY === true && stream.columns > 0 ? stream.columns : undefined
    },
  }
}

function clicolorForce(): boolean {
  const v = process.env['CLICOLOR_FORCE']
  return v !== undefined && v !== '' && v !== '0'
}

/** A CI log gets the same colours as a terminal; one whose viewer shows raw escapes is turned off with `NO_COLOR`. */
function onCi(): boolean {
  const provider = ciProvider()
  // Jenkins shows a colour code as text unless its AnsiColor plugin is on, and that one sets TERM.
  if (provider === 'jenkins') return !!process.env['TERM'] && !dumbTerminal()
  return provider !== null
}

/** `TERM=dumb` can neither paint nor move the cursor: vx prints to it as off a terminal. */
export function dumbTerminal(): boolean {
  return process.env['TERM'] === 'dumb'
}

export const RESET = '\x1b[0m'
const BOLD = '\x1b[1m'
const DIM = '\x1b[2m'
const UNDERLINE = '\x1b[4m'

// Bun.color('red', 'ansi') emits the colour number as a raw byte, so vx
// paints 24-bit. Bun.color is FFI work per call; a run paints the same
// handful of hues thousands of times, so each is converted once.
let known: boolean | undefined
/**
 * Whether the reader knows 24-bit colour. One that does not (GitLab's job log,
 * Terminal.app, GNU screen) takes `38;2;234;179;8` as five codes, 8 being
 * "hidden": every warning's mark went missing. 256 colours all of them know.
 */
function trueColor(): boolean {
  return (known ??=
    /^(truecolor|24bit)$/.test(process.env['COLORTERM'] ?? '') ||
    process.env['GITHUB_ACTIONS'] === 'true' ||
    process.env['FORCE_COLOR'] === '3')
}
const ansiCache = new Map<string, string>()
function ansiFor(hex: string): string {
  let v = ansiCache.get(hex)
  if (v === undefined)
    ansiCache.set(hex, (v = Bun.color(hex, trueColor() ? 'ansi-16m' : 'ansi-256') ?? ''))
  return v
}

export interface PaintOptions {
  bold?: boolean
  dim?: boolean
  underline?: boolean
  /** The terminal's own text colour (SGR 39): a light grey was unreadable on a light one. */
  own?: boolean
}

/** `text` in a raw hue (an identity, a gradient stop) and modifiers. Inside src/ui only. */
export function paintHex(
  hex: string,
  text: string,
  c: ColorSupport,
  opts: PaintOptions = {},
): string {
  // Empty text paints nothing: an escape pair around no text is bytes and no mark.
  if (!c.enabled || text === '') return text
  let prefix = ''
  if (opts.bold) prefix += BOLD
  if (opts.dim) prefix += DIM
  if (opts.underline) prefix += UNDERLINE
  if (opts.own) prefix += '\x1b[39m'
  if (hex) prefix += ansiFor(hex)
  return prefix === '' ? text : `${prefix}${text}${RESET}`
}

// The underline in the rule's grey (SGR 58): a terminal without it underlines in the text's colour.
const underRule = (): string => (trueColor() ? `${UNDERLINE}\x1b[58;2;110;118;129m` : UNDERLINE)

/** A title line underlined end to end, gaps included, each hue kept. */
export function underlined(line: string, c: ColorSupport): string {
  if (!c.enabled) return line.trimEnd()
  // A trailing reset is the line's own end: re-opening the underline there left an empty pair.
  const body = line.endsWith(RESET) ? line.slice(0, -RESET.length) : line
  const rule = underRule()
  return `${rule}${body.replaceAll(RESET, RESET + rule)}${RESET}`
}

/** `text` in a style; `bold` adds weight to a hue. */
export function paint(style: Style, text: string, c: ColorSupport, bold = false): string {
  switch (style) {
    case 'plain':
      return text
    case 'value':
      return paintHex('', text, c, { own: true, bold })
    case 'muted':
      return paintHex('', text, c, { dim: true })
    case 'strong':
      return paintHex('', text, c, { bold: true })
    case 'heading':
      return paintHex(HUE.heading, text, c, { bold: true })
    case 'label':
      return paintHex('', text, c, { dim: true, underline: true })
    default:
      return paintHex(HUE[style], text, c, bold ? { bold: true } : {})
  }
}

/** A meter's cells: 50, or fewer so the bar fits a narrower terminal. */
export function barWidth(c: ColorSupport): number {
  const columns = c.columns
  return columns === undefined ? BAR_MAX : Math.max(1, Math.min(BAR_MAX, columns - BAR_LABEL))
}

/** A rule's width: flush with the bars beside their labels. */
export function ruleWidth(c: ColorSupport): number {
  return BAR_LABEL + barWidth(c)
}
