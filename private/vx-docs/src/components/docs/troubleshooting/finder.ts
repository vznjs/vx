// What the error finder shows for a typed or pasted text. A refusal is mostly
// words vx filled in (paths, names, the config's own source), so a pasted one
// is found by the fixed part of its message, never by counting words.

export interface Card {
  code: string
  /** Fixed messages of this code; `…` stands for what vx fills in. */
  prints: readonly string[]
  /** Every word of the card, for a typed search. */
  text: string
}

/** Spaces go: a search field drops the line breaks of a pasted text. */
const squeeze = (s: string): string => s.toLowerCase().replace(/’/g, "'").replace(/\s+/g, '')

const words = (s: string): string[] =>
  s
    .toLowerCase()
    .split(/[^a-z0-9_@#./-]+/)
    .filter((w) => w.length > 1)

/** How many fixed characters of `print` the text holds, in order; 0 unless it holds all. */
function printed(text: string, print: string): number {
  let at = 0
  let held = 0
  for (const piece of print.split('…').map(squeeze)) {
    const found = text.indexOf(piece, at)
    if (found < 0) return 0
    at = found + piece.length
    held += piece.length
  }
  return held
}

/** The codes to show for `query`, best first by nothing but the match: ties all show. */
export function find(query: string, cards: readonly Card[]): string[] {
  const all = cards.map((c) => c.code)
  if (query.trim() === '') return all
  const text = squeeze(query)
  const top = (score: (card: Card) => number, least: number): string[] => {
    const scores = cards.map(score)
    const best = Math.max(least, ...scores)
    return all.filter((_, i) => scores[i]! >= best)
  }
  const named = top((c) => (text.includes(c.code.toLowerCase()) ? c.code.length : 0), 1)
  if (named.length > 0) return named
  const said = top((c) => Math.max(0, ...c.prints.map((p) => printed(text, p))), 1)
  if (said.length > 0) return said
  const typed = words(query)
  return top(
    (c) => typed.filter((w) => c.text.includes(w)).length,
    Math.max(1, Math.ceil(typed.length * 0.6)),
  )
}
