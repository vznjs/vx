// The docs show a run's result as a picture (private/vx-docs motion kit:
// `<RunTable rows={[…]} />`, `<Verdict say={…} fix="…" />`,
// `<WhyChain path={[…]} verdict={…} />`), not as pasted terminal output.
// These read a picture's facts back from the page so a test can hold them
// to what vx prints: every pictured task with the word vx ended it with,
// every `why`, a refusal's words, lines and fix, and vx why's verdict,
// path and changed parts.
import { expect } from 'bun:test'

export interface PicturedRow {
  task: string
  status: string
  why?: string
  violations?: string[]
  fix?: string
}
export interface Pictured {
  rows?: PicturedRow[]
  say?: string
  detail?: string[]
  fix?: string
  verdict?: string
  path?: string[]
  changes?: string[]
}

const SGR = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g')
const flat = (s: string): string => s.replace(SGR, '').replace(/\s+/g, ' ').trim()
const unescape = (s: string): string => s.replace(/\\(.)/g, '$1')
/** A JS string literal's body, in either quote. */
const LIT = `(?:'((?:[^'\\\\]|\\\\.)*)'|"((?:[^"\\\\]|\\\\.)*)")`
const lit = (m: RegExpExecArray | RegExpMatchArray): string => unescape((m[1] ?? m[2])!)

/** `key: 'value'` inside an object literal. */
const field = (src: string, key: string): string | undefined => {
  const m = new RegExp(`\\b${key}: ${LIT}`).exec(src)
  return m === null ? undefined : lit(m)
}
/** `name={'value'}` or `name="value"` on a component. */
const prop = (src: string, name: string): string | undefined => {
  const m = new RegExp(`\\b${name}=(?:\\{${LIT}\\}|"([^"]*)")`).exec(src)
  return m === null ? undefined : unescape((m[1] ?? m[2] ?? m[3])!)
}
/** `name={['a', 'b']}` on a component. */
const list = (src: string, name: string): string[] | undefined => {
  const m = new RegExp(`\\b${name}=\\{\\[([\\s\\S]*?)\\]\\}`).exec(src)
  return m === null ? undefined : [...m[1]!.matchAll(new RegExp(LIT, 'g'))].map(lit)
}

/** The first picture after `marker` on `page`. */
export function picture(page: string, marker: string): Pictured {
  const at = page.indexOf(marker)
  expect(at).toBeGreaterThan(-1)
  const open = /<(RunTable|Verdict|WhyChain)\b/.exec(page.slice(at))
  expect(open).not.toBeNull()
  const from = at + open!.index
  const src = page.slice(from, page.indexOf('/>', from))
  if (open![1] === 'Verdict') {
    const detail = list(src, 'detail')
    const fix = prop(src, 'fix')
    return {
      say: prop(src, 'say')!,
      ...(detail === undefined ? {} : { detail }),
      ...(fix === undefined ? {} : { fix }),
    }
  }
  if (open![1] === 'WhyChain') {
    const verdict = prop(src, 'verdict')
    return {
      path: list(src, 'path')!,
      changes: [...src.matchAll(/\{ kind: ([^}]*)\}/g)].map(
        ([c]) => `${field(c, 'kind')} ${field(c, 'name')}`,
      ),
      ...(verdict === undefined ? {} : { verdict }),
    }
  }
  const rows = [...src.matchAll(/\{ task: [^\n]*\}/g)].map(([r]) => {
    const why = field(r, 'why')
    const fix = field(r, 'fix')
    const v = /\bviolations: \[([^\]]*)\]/.exec(r)
    return {
      task: field(r, 'task')!,
      status: field(r, 'status')!,
      ...(why === undefined ? {} : { why }),
      ...(v === null ? {} : { violations: [...v[1]!.matchAll(new RegExp(LIT, 'g'))].map(lit) }),
      ...(fix === undefined ? {} : { fix }),
    }
  })
  expect(rows.length).toBeGreaterThan(0)
  return { rows }
}

const WORD = '(success|failed|aborted|skipped|up-to-date|restored-\\S+|run|cached|running|stopped)'
/** A table row (`status cache time task …`) or a frame's close (`└─ task ── (time) status`). */
const ROW = new RegExp(`^${WORD} .*?(@\\S+#\\S+)(?: .*)?$`)
const CLOSE = new RegExp(`^└─ (?:▸ )?(@\\S+#\\S+) ── \\(\\S+\\) ${WORD}\\b`)
const row = (line: string): string | undefined => {
  const l = flat(line).replace(/ ◆/g, '')
  const r = ROW.exec(l)
  if (r !== null) return `${r[2]} ${r[1]}`
  const c = CLOSE.exec(l)
  return c === null ? undefined : `${c[1]} ${c[2]}`
}

/** What vx printed holds every fact the picture shows. */
export function pictureHolds(pic: Pictured, out: string): void {
  const all = flat(out)
  if (pic.say !== undefined) {
    expect(all).toContain(flat(pic.say))
    for (const d of pic.detail ?? []) expect(all).toContain(flat(d))
    if (pic.fix !== undefined) expect(all).toContain(`fix ${flat(pic.fix)}`)
    return
  }
  if (pic.path !== undefined) {
    if (pic.verdict !== undefined) expect(all).toContain(`verdict ${flat(pic.verdict)}`)
    for (const c of pic.path) expect(all).toContain(c)
    for (const c of pic.changes ?? []) expect(all).toContain(`changed ${c}`)
    return
  }
  // vx's table lists the tasks that ran or would run; one the cache had
  // nothing to do for is counted in the summary only, so the picture may
  // add it.
  const printed = [
    ...new Set(
      out
        .split('\n')
        .map(row)
        .filter((r) => r !== undefined),
    ),
  ]
  const pictured = pic.rows!.map((r) => `${r.task} ${r.status}`)
  for (const p of printed) expect(pictured).toContain(p)
  for (const r of pic.rows!)
    if (r.status !== 'up-to-date' && r.status !== 'restored-local')
      expect(printed).toContain(`${r.task} ${r.status}`)
  for (const r of pic.rows!) {
    if (r.why !== undefined) expect(all).toContain(flat(r.why))
    for (const v of r.violations ?? []) expect(all).toContain(flat(v))
    if (r.fix !== undefined) expect(all).toContain(`fix: ${flat(r.fix)}`)
  }
}
