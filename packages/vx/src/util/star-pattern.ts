/**
 * A pattern whose one wildcard is `*`, any run of characters (empty, `/` and
 * `.` too), as a matcher. Never a RegExp of `.*`s: those backtrack, and seven
 * stars over a 120-character env name took 83 s. The leftmost place for each
 * middle piece is always a right one, so one pass decides.
 */
export function starPattern(pattern: string): { test(s: string): boolean } {
  const parts = pattern.split('*')
  if (parts.length === 1) return { test: (s) => s === pattern }
  const first = parts[0]!
  const last = parts.at(-1)!
  const middle = parts.slice(1, -1).filter((p) => p.length > 0)
  return {
    test(s) {
      if (s.length < first.length + last.length || !s.startsWith(first) || !s.endsWith(last))
        return false
      const end = s.length - last.length
      let at = first.length
      for (const p of middle) {
        const i = s.indexOf(p, at)
        if (i < 0 || i + p.length > end) return false
        at = i + p.length
      }
      return true
    },
  }
}
