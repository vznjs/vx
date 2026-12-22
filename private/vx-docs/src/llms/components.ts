// An MDX page's components as markdown. A page's body is its source, so
// `<InstallVx />` reached an agent as that tag: no page said how to
// install vx (2026-12-22).
import { addPackages, execPackage, INSTALL, type Said } from '../components/docs/pm.ts'
import { showMs, statusWord, tally, type Row } from '../components/motion/result.ts'

type Attrs = Record<string, unknown>

const commands = (said: readonly Said[]): string =>
  said.map(([label, lines]) => `${label}:\n\n\`\`\`sh\n${lines}\n\`\`\`\n`).join('\n')

const list = (items: readonly string[]): string => items.map((i) => `- ${i}`).join('\n')

const text = (v: unknown): string => (typeof v === 'string' ? v : '')

/** What an opening or self-closing tag says; one not here says its `label` or `title`. */
const SAYS: Record<string, (a: Attrs) => string> = {
  InstallVx: () => commands(INSTALL),
  PmAdd: (a) => commands(addPackages(text(a['pkgs']), a['dev'] === true)),
  PmExec: (a) => commands(execPackage(text(a['pkg']), a['args'] as string | string[] | undefined)),
  LinkCard: (a) =>
    `- [${text(a['title'])}](${text(a['href'])})${a['description'] ? `: ${text(a['description'])}` : ''}`,
  NextStep: (a) => `Next: [${text(a['title'])}](${text(a['href'])})\n`,
  Aside: (a) => `**${text(a['title']) || 'Note'}**`,
  Concept: (a) => `**${text(a['term'])}**:`,
  Takeaway: () => 'You can now ',
  Quiz: (a) => `**${text(a['q'])}**\n`,
  Compare: (a) => `**${text(a['leftTitle'])}**, then **${text(a['rightTitle'])}**\n`,
  WhyChain: (a) =>
    Array.isArray(a['path'])
      ? [a['path'].map((p) => `\`${p}\``).join(' → '), text(a['verdict']), text(a['todo'])]
          .filter((l) => l !== '')
          .join('\n\n')
      : '',
  Verdict: (a) =>
    text(a['say']) === ''
      ? ''
      : `\`\`\`text\n${{ ok: '✓', note: '›' }[text(a['tone'])] ?? '✗'} ${text(a['by'])}  ${text(a['say'])}\n${[
          ...((a['detail'] as string[] | undefined) ?? []),
          ...(a['fix'] ? [`fix  ${text(a['fix'])}`] : []),
        ]
          .map((l) => `  ${l}\n`)
          .join('')}\`\`\``,
  RunTable: (a) => {
    const rows = a['rows'] as Row[] | undefined
    if (!rows) return ''
    const head = `${a['title'] ? `${text(a['title'])}: ` : ''}${a['plan'] ? 'plan, ' : ''}${tally(rows)}`
    const row = (r: Row): string =>
      `\`${r.task}\` ${statusWord(r.status)}${r.ms === undefined ? '' : ` ${showMs(r.ms)}`}${r.why ? `, ${r.why}` : ''}`
    return `${head}\n\n${list(rows.map(row))}`
  },
  Report: (a) => {
    const sections = a['sections'] as { label: string; items: string[] }[] | undefined
    if (!sections) return ''
    const head = a['title'] ? `\`${text(a['title'])}\`\n\n` : ''
    return `${head}${list(sections.map((s) => `${s.label}: ${s.items.join(', ')}`))}`
  },
}

const named = (a: Attrs): string => {
  const say = text(a['label']) || text(a['title'])
  return say === '' ? '' : `**${say}**`
}

/** The end of the string, template or `{…}` that opens at `at`. */
function closes(md: string, at: number): number {
  const open = md[at]!
  for (let i = at + 1; i < md.length; i++) {
    const c = md[i]!
    if (open === '{') {
      if (c === '}') return i
      if (c === '{' || c === '"' || c === "'" || c === '`') i = closes(md, i)
    } else if (c === '\\') i++
    else if (c === open) return i
  }
  return md.length
}

/** A value written in the page; one it takes from an import is absent. */
function literal(code: string): unknown {
  try {
    // The text is this repo's own page, read at build.
    // oxlint-disable-next-line typescript/no-implied-eval
    return new Function(`return (${code})`)()
  } catch {
    return undefined
  }
}

/** The tag that opens at `at`: its attributes, and where it ends. */
function readTag(md: string, at: number): { attrs: Attrs; end: number } {
  const attrs: Attrs = {}
  let i = at
  while (i < md.length && md[i] !== '>') {
    const name = /^[\w-]+/.exec(md.slice(i, i + 40))?.[0]
    if (name === undefined) {
      i = md[i] === '{' ? closes(md, i) + 1 : i + 1
      continue
    }
    i += name.length
    if (md[i] !== '=') {
      attrs[name] = true
      continue
    }
    const end = closes(md, i + 1)
    const value = md.slice(i + 2, end)
    attrs[name] = md[i + 1] === '{' ? literal(value) : value
    i = end + 1
  }
  return { attrs, end: i + 1 }
}

/** The components a page imports: the only capital-letter tags that are not its own text. */
export function imported(body: string): Set<string> {
  const names = new Set(['Fragment'])
  for (const [, what] of body.matchAll(/^import (.+) from '[^']+'$/gm))
    for (const n of what!.match(/\w+/g) ?? []) if (/^[A-Z]/.test(n)) names.add(n)
  return names
}

/** `md` (outside code fences) with each component in `names` as what it says. */
export function sayComponents(md: string, names: ReadonlySet<string>): string {
  let out = ''
  let from = 0
  const tag = /<(\/?)([A-Z]\w*)/g
  for (let m = tag.exec(md); m !== null; m = tag.exec(md)) {
    const [, close, name] = m
    if (!names.has(name!)) continue
    const { attrs, end } = readTag(md, tag.lastIndex)
    out += md.slice(from, m.index)
    if (!close) out += (SAYS[name!] ?? named)(attrs)
    from = tag.lastIndex = end
  }
  return (out + md.slice(from)).replace(/\{\/\*[\s\S]*?\*\/\}/g, '').replace(/\n{3,}/g, '\n\n')
}
