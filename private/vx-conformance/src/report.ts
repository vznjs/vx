// The results: the data the site's conformance page renders (every case,
// what each tool did, each tool's score per kind and category), and the
// score table the CLI prints.
import { createHash } from 'node:crypto'
import path from 'node:path'
import type { Adapter } from './adapter.ts'
import type { Outcome } from './harness.ts'
import { pkgDir } from './tools.ts'
import { INVENTORY, VERDICTS, type Verdict } from './inventory.ts'
import type { Case, Category, Kind, Severity } from './spec.ts'

export interface Coverage {
  /** Test files a case draws from. */
  ported: number
  /** Files of each other verdict that no case cites. */
  rest: Record<Verdict, string[]>
  /** What each verdict means. */
  verdicts: Record<Verdict, string>
}

/** How much of vx's own suite the cases carry. */
export function coverage(cases: Case[]): Coverage {
  const cited = new Set(cases.flatMap((c) => c.from))
  return {
    ported: cited.size,
    rest: Object.fromEntries(
      Object.entries(INVENTORY).map(([v, files]) => [v, files.filter((f) => !cited.has(f))]),
    ) as Record<Verdict, string[]>,
    verdicts: VERDICTS,
  }
}

/** Cases a tool passed and could express, of all cases in the group. */
export interface Score {
  pass: number
  /** Cases the tool can express at all; the rest are not applicable to it. */
  can: number
  of: number
}

/** What the harness had to fall back on this run (a tool set up without a part), for whoever reads the results. */
export const harnessNotes: string[] = []

export interface Results {
  coverage: Coverage
  /** {@link harnessNotes}, when there are any. */
  notes?: string[]
  /** Tool → version. */
  tools: Record<string, string>
  /** Tool → `all`, each kind and each category → its score. */
  scores: Record<string, Record<string, Score>>
  cases: {
    id: string
    /** The case's short name in links: {@link ref} of its id. */
    ref: string
    category: Category
    kind: Kind
    severity: Severity
    title: string
    why: string
    from: string[]
    outcomes: Record<string, Outcome>
  }[]
}

/**
 * A case's short name, the one its link on the conformance page and an
 * issue filed with another tool carry: six characters derived from its id,
 * so it holds for as long as the id does and says nothing of the case's
 * place in the suite.
 */
export function ref(id: string): string {
  const n = createHash('sha256').update(id).digest().readUIntBE(0, 6) % 36 ** 6
  return n.toString(36).padStart(6, '0')
}

export async function toolVersion(a: Adapter): Promise<string> {
  if (a.pkg === undefined) return a.version!()
  const pkg = await Bun.file(path.join(pkgDir(a.pkg), 'package.json')).json()
  // The workspace's own packages are this checkout.
  return pkg.version === '0.0.0' ? 'this commit' : String(pkg.version)
}

type Row = Results['cases'][number]

// Every case counts: one a tool cannot express is a behaviour its users
// cannot get, so it is not passed. Counting only what a tool can express
// let a tool that expresses one case of eleven read 100%.
function score(rows: Row[], tool: string): Score {
  return {
    pass: rows.filter((r) => r.outcomes[tool]?.status === 'pass').length,
    can: rows.filter((r) => r.outcomes[tool]?.status !== 'n/a').length,
    of: rows.length,
  }
}

/** Each tool's score over all cases, each kind and each category. */
export function scores(tools: string[], rows: Row[]): Results['scores'] {
  const groups: [string, Row[]][] = [
    ['all', rows],
    ...[...new Set(rows.map((r) => r.kind))].map((k): [string, Row[]] => [
      k,
      rows.filter((r) => r.kind === k),
    ]),
    ...[...new Set(rows.map((r) => r.category))].map((c): [string, Row[]] => [
      c,
      rows.filter((r) => r.category === c),
    ]),
  ]
  return Object.fromEntries(
    tools.map((t) => [t, Object.fromEntries(groups.map(([g, rs]) => [g, score(rs, t)]))]),
  )
}

// Rounded down, as the site shows it: only a clean sweep reads 100%.
const pct = (n: number, of: number) => `${Math.floor((n * 100) / of)}%`
const percent = (s: Score | undefined) =>
  s === undefined || s.of === 0
    ? '–'
    : `${pct(s.pass, s.of)} (${s.pass}/${s.of}), supports ${pct(s.can, s.of)}`

/** The score table, as the CLI prints it. */
export function scoreTable(r: Pick<Results, 'tools' | 'scores'>): string {
  const tools = Object.keys(r.tools)
  const groups = Object.keys(r.scores[tools[0]!] ?? {})
  return [
    `| | ${tools.map((t) => `${t} ${r.tools[t]}`).join(' | ')} |`,
    `|---|${tools.map(() => '---').join('|')}|`,
    ...groups.map((g) => `| ${g} | ${tools.map((t) => percent(r.scores[t]![g])).join(' | ')} |`),
  ].join('\n')
}

/** Names each case vx fails, the run's one red result: a vx bug to fix. */
export function vxFailures(rows: Row[]): boolean {
  const fails = rows.filter((r) => r.outcomes['vx']?.status === 'fail')
  if (fails.length > 0) console.error(`conformance: vx fails ${fails.map((r) => r.id).join(', ')}`)
  return fails.length > 0
}

/** Shards' results as one run's: each case's outcomes joined, in the suite's order, scored again. */
export function mergeResults(parts: Results[], order: string[]): Results {
  const rows = new Map<string, Row>()
  for (const p of parts)
    for (const r of p.cases) {
      const had = rows.get(r.id)
      rows.set(r.id, had ? { ...had, outcomes: { ...had.outcomes, ...r.outcomes } } : r)
    }
  const at = new Map(order.map((id, i) => [id, i]))
  const cases = [...rows.values()].sort((a, b) => (at.get(a.id) ?? 0) - (at.get(b.id) ?? 0))
  const tools = Object.assign({}, ...parts.map((p) => p.tools)) as Results['tools']
  const notes = parts.flatMap((p) => p.notes ?? [])
  return {
    coverage: parts[0]!.coverage,
    ...(notes.length > 0 ? { notes } : {}),
    tools,
    scores: scores(Object.keys(tools), cases),
    cases,
  }
}
