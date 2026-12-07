// The docs guide's checkable rules (org/docs-site/docs-research.md, owner
// 2026-10-26): no prose paragraph longer than five lines on a phone (200
// characters, as it renders), no plain white output block ("I don't wanna
// see ever a plain white output"), and none of the internal words. Read from
// the sources, where the author writes them.

import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'bun:test'

const CONTENT = path.resolve(import.meta.dir, '../src/content/docs')
// The site's own pages: the home page said "Distributed runs".
const SITE = ['pages', 'components'].map((d) => path.resolve(import.meta.dir, '../src', d))
const MAX_PARAGRAPH = 200
// Wrong even in code font.
const BANNED =
  /not on npm|coming soon|bun link|from a checkout|\bcurrently\b|\bnot yet\b|\bat present\b|\beventually\b|distributed runs?\b|\bsimply\b|\bjust\b|\beasily\b|\bpowerful\b|\bseamless\b|\bnpx\b|npm run|pnpm run|\blet's\b/i
// Code internals (the guide's section 3), in prose: a name in code font or a
// quoted message passes.
const INTERNAL =
  /\bseams?\b|\bfloor\b|\bchain(s|ed)?\b|\bclaim(s|ed|ing)?\b|\badmits|\badmitt(ed|ing)\b|\badmission\b|\btaint(s|ed)?\b|\bplacement\b|\bfold(s|ed|ing)?\b|\bstaged\b|\bmemo(s|ized)?\b|\blayered cache\b|\bremote layer\b/i
// A decision or item number a reader cannot look up (M 2026-11-23, on the
// config reference: "What human can or will read that").
const ID = /\b(?:W?D|X|H|M|A|L|C|B)-\d{1,3}\b|\bitem \d{3,4}\b|\(#\d{3,5}\)/
// Stage names belong on the plugin reference only.
const STAGE = /\bfingerprints?\b|\badmit\b/i
const PLUGIN_REFERENCE = 'docs/writing-plugins.mdx'
// No package manager is the way (the guide's M5, M 2026-12-06): a shell
// sample names one only inside its own tab; npx, `run` scripts and bun
// link never. The servers are Bun programs, so their Bun host runs them.
const SHELL = /^(sh|bash|shell|zsh|console)$/
const SHELL_BANNED = /\bnpx\b|\b(npm|pnpm|yarn|bun) run\b|\bbun link\b/
const PM_COMMAND =
  /\bbunx\b|\b(npm|pnpm|yarn|bun) (add|install|i|ci|exec|dlx|create|pm|pkg)\b|\bbun -e\b|\byarn global\b/
const BUN_SERVER = /bunx @vzn\/vx-(cache|dte|history)-server\b/
const PM_TAB = /^\s*<TabItem label="(npm|pnpm|Yarn|Bun)">/
const ESC = String.fromCharCode(27)

// Pages these rules reach.
const ROOTS = ['docs', 'concepts', 'compare', 'quickstart.mdx', 'glossary.mdx']
// The control page: a long paragraph and an internal word, outside the site.
const CONTROL = '../../../tests/fixtures/unreadable.md'

const pages = (rel: string): string[] => {
  const abs = path.join(CONTENT, rel)
  if (!statSync(abs).isDirectory()) return /\.mdx?$/.test(rel) ? [rel] : []
  return readdirSync(abs).flatMap((f) => pages(path.join(rel, f)))
}

const prose = (line: string): string =>
  line.replace(/``.*?``|`[^`]*`/g, ' ').replace(/\]\([^)]*\)/g, ']')

function problems(rel: string): string[] {
  const out: string[] = []
  const lines = readFileSync(path.join(CONTENT, rel), 'utf8').split('\n')
  let front = lines[0] === '---'
  let fence: { marker: string; lang: string; start: number; esc: boolean } | undefined
  let inPmTab = false
  let para: string[] = []
  let start = 0
  const flush = () => {
    const text = para
      .join(' ')
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/<[^>]+>/g, '')
      .replace(/\*\*|`/g, '')
      .trim()
    if (text.length > MAX_PARAGRAPH) out.push(`${rel}:${start} paragraph of ${text.length}`)
    para = []
  }
  const words = (line: string, i: number) => {
    const banned = BANNED.exec(line)
    if (banned) out.push(`${rel}:${i + 1} "${banned[0]}"`)
    const p = prose(line)
    const internal = INTERNAL.exec(p) ?? (rel === PLUGIN_REFERENCE ? null : STAGE.exec(p))
    if (internal) out.push(`${rel}:${i + 1} internal "${internal[0]}"`)
    const id = ID.exec(p)
    if (id) out.push(`${rel}:${i + 1} internal id "${id[0]}"`)
  }
  lines.forEach((line, i) => {
    if (!fence && PM_TAB.test(line)) inPmTab = true
    else if (!fence && /^\s*<\/TabItem>/.test(line)) inPmTab = false
    if (front) {
      if (i > 0 && line === '---') front = false
      else if (/^(title|description):/.test(line)) words(line, i)
      return
    }
    const open = /^\s*(`{3,}|~{3,})\s*([^\s`]*)/.exec(line)
    if (fence) {
      if (open && open[1] === fence.marker && !open[2]) {
        if (fence.lang === 'ansi' && !fence.esc)
          out.push(`${rel}:${fence.start} ansi with no colour`)
        fence = undefined
        return
      }
      if (line.includes(ESC)) fence.esc = true
      const shell = SHELL.test(fence.lang) ? SHELL_BANNED.exec(line) : null
      if (shell) out.push(`${rel}:${i + 1} "${shell[0]}" in a shell sample`)
      const pm =
        SHELL.test(fence.lang) && !inPmTab && !BUN_SERVER.test(line) ? PM_COMMAND.exec(line) : null
      if (pm) out.push(`${rel}:${i + 1} "${pm[0]}" outside a package-manager tab`)
      return
    }
    if (open) {
      const lang = open[2]!.toLowerCase()
      if (!lang || /^(text|txt|plain|plaintext)$/.test(lang))
        out.push(`${rel}:${i + 1} plain fence`)
      fence = { marker: open[1]!, lang, start: i + 1, esc: false }
      flush()
      return
    }
    words(line, i)
    // A list item is a unit of its own: five phone lines, as a paragraph.
    const item = /^\s*([-*+]|\d+\.)\s+\S/.test(line)
    const isProse =
      item || (line.trim() && !/^\s*([#|<>\-*+:]|\d+\.|import |export |\{)/.test(line))
    if (!isProse) return flush()
    if (item) flush()
    if (!para.length) start = i + 1
    // A message quoted word for word heads its item: vx's words, not the
    // page's, so only the explanation after it counts.
    para.push(item ? line.trim().replace(/^([-*+]|\d+\.)\s+(``.*?``|`[^`]*`)/, '$1') : line.trim())
  })
  flush()
  return out
}

describe('every page reads on a phone', () => {
  const all = ROOTS.flatMap(pages)

  it('walks the pages', () => {
    expect(all.length).toBeGreaterThan(20)
  })

  it('keeps paragraphs short, output coloured, and internal words out', () => {
    expect(all.flatMap(problems)).toEqual([])
  })

  // CONTROL: the check sees a long paragraph and an internal word.
  it('catches what it is for', () => {
    const found = problems(CONTROL)
    expect(found.some((p) => p.includes('paragraph of'))).toBe(true)
    expect(found.some((p) => p.includes('internal'))).toBe(true)
  })
})

describe('the site pages say none of the banned words', () => {
  const files = (abs: string): string[] =>
    statSync(abs).isDirectory()
      ? readdirSync(abs).flatMap((f) => files(path.join(abs, f)))
      : /\.(astro|tsx?|mdx?)$/.test(abs)
        ? [abs]
        : []
  // Other people's words, quoted word for word, are theirs to choose.
  const QUOTED = path.join(SITE[1]!, 'landing', 'voices.ts')
  const all = SITE.flatMap(files).filter((f) => f !== QUOTED)

  it('walks the pages', () => {
    expect(all.some((f) => f.endsWith('index.astro'))).toBe(true)
  })

  it('finds none', () => {
    const hits = all.flatMap((f) =>
      readFileSync(f, 'utf8')
        .split('\n')
        .flatMap((line, i) => {
          const m = BANNED.exec(line)
          return m ? [`${path.relative(SITE[0]!, f)}:${i + 1} "${m[0]}"`] : []
        }),
    )
    expect(hits).toEqual([])
  })
})
