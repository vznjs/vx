// A story's moving parts: an element names the classes it wears at each
// step (`{ base, 1: 'dim', 3: 'run' }`), and keeps a step's classes until a
// later step names new ones. The page is drawn at the last step, so a reader
// without JavaScript sees how the story ends; Story.astro's script replays
// it from step 1.

export type Steps = { base: string } & Partial<Record<number, string>>

/** The attributes an element spreads: its classes at the last step, plus the
 *  per-step classes the script swaps in (`data-s<n>`). */
export function st(steps: Steps): Record<string, string> {
  const at = Object.keys(steps)
    .filter((k) => k !== 'base')
    .map(Number)
    .sort((a, b) => a - b)
  const last = at.length > 0 ? steps[at[at.length - 1]!] : undefined
  const attrs: Record<string, string> = {
    class: last ? `${steps.base} ${last}` : steps.base,
    'data-base': steps.base,
  }
  for (const k of at) attrs[`data-s${k}`] = steps[k] ?? ''
  return attrs
}

/** A bar on a story's timeline: where it starts and how long it runs, as
 *  shares of the whole run, which the stylesheet turns into a left edge, a
 *  width and a delay. */
export function bar(start: number, length: number, end: number): string {
  return `--x:${(start / end).toFixed(4)};--w:${(length / end).toFixed(4)}`
}
