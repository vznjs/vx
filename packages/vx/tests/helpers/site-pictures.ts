// The docs show a run's result as a picture (private/vx-docs motion kit:
// `<RunTable rows={[…]} />`, `<Verdict say={…} fix="…" />`), not as pasted
// terminal output. These read a picture's facts back from the page so a
// test can hold them to what vx prints: every pictured task with the word vx
// ended it with, every `why`, and a refusal's words and fix.
import { expect } from 'bun:test'

export interface PicturedRow {
  task: string
  status: string
  why?: string
}
export interface Pictured {
  rows?: PicturedRow[]
  say?: string
  fix?: string
}

const SGR = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g')
const flat = (s: string): string => s.replace(SGR, '').replace(/\s+/g, ' ').trim()
const str = (src: string, key: string): string | undefined => {
  const m = new RegExp(`\\b${key}: '((?:[^'\\\\]|\\\\.)*)'`).exec(src)
  return m?.[1]?.replace(/\\(.)/g, '$1')
}

/** The first picture after `marker` on `page`. */
export function picture(page: string, marker: string): Pictured {
  const at = page.indexOf(marker)
  expect(at).toBeGreaterThan(-1)
  const open = /<(RunTable|Verdict)\b/.exec(page.slice(at))
  expect(open).not.toBeNull()
  const from = at + open!.index
  const src = page.slice(from, page.indexOf('/>', from))
  if (open![1] === 'Verdict') {
    const say = /say=\{'((?:[^'\\]|\\.)*)'\}|say="([^"]*)"/.exec(src)!
    const fix = /fix="([^"]*)"/.exec(src)?.[1]
    return {
      say: (say[1] ?? say[2])!.replace(/\\(.)/g, '$1'),
      ...(fix === undefined ? {} : { fix }),
    }
  }
  const rows = [...src.matchAll(/\{ task: [^\n]*\}/g)].map(([r]) => {
    const why = str(r, 'why')
    return {
      task: str(r, 'task')!,
      status: str(r, 'status')!,
      ...(why === undefined ? {} : { why }),
    }
  })
  expect(rows.length).toBeGreaterThan(0)
  return { rows }
}

const WORD = '(success|failed|aborted|skipped|up-to-date|restored-\\S+|run|cached)'
/** A table row (`status cache time task`) or a frame's close (`└─ task ── (time) status`). */
const ROW = new RegExp(`^${WORD} .*?(@\\S+#\\S+)$`)
const CLOSE = new RegExp(`^└─ (@\\S+#\\S+) ── \\(\\S+\\) ${WORD}\\b`)
const row = (line: string): string | undefined => {
  const l = flat(line).replace(/ ◆/g, '')
  const r = ROW.exec(l)
  if (r !== null) return `${r[2]} ${r[1]}`
  const c = CLOSE.exec(l)
  return c === null ? undefined : `${c[1]} ${c[2]}`
}

/** vx printed every pictured task with its word, and no task the picture leaves out. */
export function pictureHolds(pic: Pictured, out: string): void {
  const all = flat(out)
  if (pic.say !== undefined) {
    expect(all).toContain(flat(pic.say))
    if (pic.fix !== undefined) expect(all).toContain(`fix ${flat(pic.fix)}`)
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
  for (const r of pic.rows!) if (r.why !== undefined) expect(all).toContain(flat(r.why))
}
