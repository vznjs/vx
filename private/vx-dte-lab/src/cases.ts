// Every play of vx-dte's sim tests as a scenario: the suite runs with
// VX_DTE_SIM_RECORD, each `simulate` call appends its graph and options,
// and the test line that played it names it.

import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import {
  DEFAULT_STARTUP_MS,
  FORMAT,
  revive,
  type PlainOptions,
  type Scenario,
  type SimTask,
  type Size,
} from './scenario.ts'

/** vx-dte as this package sees it: through node_modules, never a path out of the project. */
export const DTE = path.resolve(import.meta.dir, '../node_modules/@vzn/vx-dte')

export interface Recorded {
  readonly at?: { file: string; line: number }
  readonly graph: SimTask[]
  readonly options: PlainOptions & { sizes: Size[] }
  readonly warmUps: { n: number; size: string; k: number; ms: number }[]
  readonly lost: Record<string, number>
  readonly endMs: number
}

/** The title of the test around `line` (1-based) of `source`; a computed one as its expression. */
export function titleAt(source: string, line: number): string {
  const lines = source.split('\n')
  for (let i = Math.min(line, lines.length) - 1; i >= 0; i--) {
    if (!/^\s*(?:it|test|describe)\b[.\w]*\(/.test(lines[i]!)) continue
    const text = lines.slice(i, i + 3).join(' ')
    const call = /\b(?:it|test|describe)\b[.\w]*\((?:\[[^\]]*\]\)\()?\s*/.exec(text)!
    const rest = text.slice(call.index + call[0].length)
    const m = /^(['"`])((?:\\.|(?!\1).)*)\1/.exec(rest)
    if (m !== null) return m[2]!
    return rest.slice(0, Math.max(0, rest.search(/[,)]/))).trim() || `line ${line}`
  }
  return `line ${line}`
}

/** The scenarios of `records`, one per distinct play, named by their tests. */
export function scenarios(
  records: readonly Recorded[],
  read: (file: string) => string,
): Scenario[] {
  const sources = new Map<string, string>()
  const seen = new Set<string>()
  const titles = new Map<string, number>()
  const out: Scenario[] = []
  for (const r of records) {
    const key = JSON.stringify([r.graph, r.options, r.warmUps, r.lost])
    if (seen.has(key)) continue
    seen.add(key)
    let title = 'a play outside a test'
    if (r.at !== undefined) {
      if (!sources.has(r.at.file)) sources.set(r.at.file, read(r.at.file))
      title = titleAt(sources.get(r.at.file)!, r.at.line)
    }
    const base = `${title} · ${r.graph.length} tasks`
    const k = `${r.at?.file}:${base}`
    const n = (titles.get(k) ?? 0) + 1
    titles.set(k, n)
    const { sizes, ...options } = r.options
    out.push(
      revive({
        format: FORMAT,
        name: n === 1 ? base : `${base} (${n})`,
        ...(r.at === undefined ? {} : { source: { ...r.at, title, endMs: r.endMs } }),
        sizes: sizes.map((z) => ({
          ...z,
          startupMs:
            r.warmUps.find((w) => w.size === z.name && w.k === 1)?.ms ?? DEFAULT_STARTUP_MS,
        })),
        tasks: r.graph,
        options,
        ...(r.warmUps.length === 0 ? {} : { warmUps: r.warmUps }),
        ...(Object.keys(r.lost).length === 0 ? {} : { lost: r.lost }),
      }),
    )
  }
  return out
}

/** What the recorded cases were played from: vx-dte's planner, sim and tests. */
export async function sourcesKey(): Promise<string> {
  const files: string[] = []
  for (const dir of ['src', 'tests', 'scripts'])
    for await (const f of new Bun.Glob(`${dir}/**`).scan({ cwd: DTE })) files.push(f)
  files.sort()
  let h = 0n
  for (const f of files)
    h = Bun.hash.xxHash64(`${f}\0${readFileSync(path.join(DTE, f), 'utf8')}`, h)
  return h.toString(16)
}

/** Runs vx-dte's sim tests, recording every play, into `dir`/cases.json, keyed by `sourcesKey`. */
/**
 * `pick` chooses which sim test files to record (all by default): the replay
 * test runs as one task per heavy file, so no one task nears the run's timeout.
 */
export async function capture(
  dir: string,
  pick: (file: string) => boolean = () => true,
): Promise<Scenario[]> {
  const key = await sourcesKey()
  mkdirSync(dir, { recursive: true })
  // One process per sim test file, side by side: the suite's wall time is its slowest file.
  const files: string[] = []
  for await (const f of new Bun.Glob('tests/sim*.test.ts').scan({ cwd: DTE }))
    if (pick(path.basename(f))) files.push(f)
  files.sort()
  const texts = await Promise.all(
    files.map(async (f, i) => {
      const file = path.join(dir, `records-${i}.jsonl`)
      rmSync(file, { force: true })
      const proc = Bun.spawn(['bun', 'test', f], {
        cwd: DTE,
        env: { ...process.env, VX_DTE_SIM_RECORD: file },
        stdout: 'ignore',
        stderr: 'pipe',
      })
      const err = await new Response(proc.stderr).text()
      if ((await proc.exited) !== 0) throw new Error(`${f} failed:\n${err.slice(-2000)}`)
      try {
        return readFileSync(file, 'utf8')
      } catch {
        throw new Error(`${f} recorded nothing:\n${err.slice(-2000)}`)
      }
    }),
  )
  const text = texts.join('\n')
  const records = text
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l) as Recorded)
  const out = scenarios(records, (f) => readFileSync(path.join(DTE, 'tests', f), 'utf8'))
  await Bun.write(path.join(dir, 'cases.json'), JSON.stringify({ key, cases: out }))
  return out
}
