import path from 'node:path'
import type { DependencyRule } from '../dependency-rules.js'
import { type NxGraph, nxTags } from './nx-map.js'

const RULE_NAMES = ['@nx/enforce-module-boundaries', '@nrwl/nx/enforce-module-boundaries']
const FLAT = ['eslint.config.mjs', 'eslint.config.js', 'eslint.config.cjs', 'eslint.config.ts']
const LEGACY = ['.eslintrc.json', '.eslintrc']

/**
 * The root ESLint config's `@nx/enforce-module-boundaries` `depConstraints`,
 * as vx's lock-time dependency rules. A flat config is read, never run:
 * importing it loads ESLint's plugins on every vx run, for a rule only
 * `vx lock` checks. So the constraints must be a literal array there; a
 * spread or a variable maps nothing. Undefined when no rule is found, or it
 * is `off` or `warn`: neither fails Nx's lint, and `vx lock` can only refuse.
 */
export async function nxDependencyRules(root: string): Promise<DependencyRule[] | undefined> {
  for (const name of [...FLAT, ...LEGACY]) {
    const file = Bun.file(path.join(root, name))
    if (!(await file.exists())) continue
    const text = await file.text()
    const constraints = LEGACY.includes(name) ? fromJson(text) : fromSource(text)
    return constraints === undefined ? undefined : mapConstraints(constraints)
  }
  return undefined
}

/** `rules` and each `overrides[].rules` of a JSON config, first rule found. */
function fromJson(text: string): unknown[] | undefined {
  let json: unknown
  try {
    json = Bun.JSONC.parse(text)
  } catch {
    return undefined
  }
  const configs = [json, ...((json as { overrides?: unknown[] })?.overrides ?? [])]
  for (const c of configs) {
    const rules = (c as { rules?: Record<string, unknown> } | null)?.rules
    for (const r of RULE_NAMES) {
      const entry = rules?.[r]
      const options = Array.isArray(entry) && isError(entry[0]) ? entry[1] : undefined
      const dc = (options as { depConstraints?: unknown } | undefined)?.depConstraints
      if (Array.isArray(dc)) return dc
    }
  }
  return undefined
}

/** ESLint's three spellings of "fails the lint". */
const isError = (severity: unknown): boolean => severity === 'error' || severity === 2

/** The literal after the rule's `depConstraints:` in JS source, where the rule is an error. */
function fromSource(text: string): unknown[] | undefined {
  for (const r of RULE_NAMES) {
    for (let at = text.indexOf(r); at !== -1; at = text.indexOf(r, at + 1)) {
      const severity = /^['"]?\s*:\s*\[?\s*(?:['"](\w+)['"]|(\d))/.exec(text.slice(at + r.length))
      if (severity !== null && !isError(severity[1] ?? Number(severity[2]))) continue
      const m = /depConstraints['"]?\s*:\s*\[/.exec(text.slice(at))
      if (m === null) break
      try {
        const v = new Literal(text, at + m.index + m[0].length - 1).value()
        return Array.isArray(v) ? v : undefined
      } catch {
        return undefined
      }
    }
  }
  return undefined
}

/** A project as a rule sees it, and the ones it waits for with no import of theirs. */
export interface RuledProject {
  readonly name: string
  readonly tags: readonly string[]
  /** Names reached only through `implicitDependencies` or a target's `dependsOn`. */
  readonly orderOnly: readonly string[]
}

/** Each graph node vx has a project for, named by `nameOf` (undefined: none). */
export function ruledProjects(
  graph: NxGraph,
  nameOf: (root: string) => string | undefined,
): RuledProject[] {
  const names = new Map<string, string>()
  for (const [node, n] of Object.entries(graph.nodes)) {
    const name = nameOf(n?.data?.root ?? '')
    if (name !== undefined) names.set(node, name)
  }
  const edges = (graph.dependencies ?? {}) as Record<
    string,
    readonly { target?: string; type?: string }[]
  >
  return [...names].map(([node, name]) => {
    const own = Array.isArray(edges[node]) ? edges[node] : []
    const imported = new Set(own.filter((e) => e.type !== 'implicit').map((e) => e.target))
    const ordered = [
      ...own.flatMap((e) => (e.type === 'implicit' ? [e.target] : [])),
      ...Object.values(graph.nodes[node]?.data?.targets ?? {}).flatMap((t) =>
        (Array.isArray(t.dependsOn) ? t.dependsOn : []).flatMap((d: unknown) => {
          // `<project>:<target>`, and either may hold a `:`.
          if (typeof d === 'string') return [...names.keys()].filter((n) => d.startsWith(`${n}:`))
          const { projects } = (d ?? {}) as { projects?: unknown }
          return Array.isArray(projects) ? projects : [projects]
        }),
      ),
    ]
    const orderOnly = new Set(
      ordered.flatMap((t) => (imported.has(t as string) ? [] : (names.get(t as string) ?? []))),
    )
    orderOnly.delete(name)
    return { name, tags: nxTags(graph.nodes[node]), orderOnly: [...orderOnly] }
  })
}

/**
 * `rules` with room for each edge Nx's lint never looks at: it reads imports,
 * and `vx lock` checks every edge, so `implicitDependencies: ["server"]`
 * ("build this first") refused a repo whose own lint is green. A dependency
 * reached that way and refused is let through its rule, for every project the
 * rule selects: vx has no rule for one edge.
 */
export function spareOrderOnly(
  rules: readonly DependencyRule[],
  projects: readonly RuledProject[],
): DependencyRule[] {
  const byName = new Map(projects.map((p) => [p.name, p]))
  const matches = (glob: string, s: string): boolean =>
    new RegExp(
      `^${glob
        .split('*')
        .map((x) => RegExp.escape(x))
        .join('.*')}$`,
    ).test(s)
  const picks = (sel: string, p: RuledProject): boolean =>
    sel.startsWith('tag:') ? p.tags.some((t) => matches(sel.slice(4), t)) : matches(sel, p.name)
  return rules.flatMap((rule) => {
    const spared = new Set(
      projects.flatMap((p) =>
        picks(rule.from, p) ? p.orderOnly.filter((d) => byName.has(d)) : [],
      ),
    )
    if (spared.size === 0) return rule
    const refused = (list: readonly string[], d: string) =>
      list.some((s) => picks(s, byName.get(d)!))
    const allow = rule.allow && [
      ...rule.allow,
      ...[...spared].filter((d) => !refused(rule.allow!, d)),
    ]
    // A deny cannot except one project: the tag gives way to the others it names.
    const deny = rule.deny?.flatMap((s) =>
      [...spared].some((d) => picks(s, byName.get(d)!))
        ? projects.filter((p) => picks(s, p) && !spared.has(p.name)).map((p) => p.name)
        : [s],
    )
    // Neither left is a rule that says nothing, which `vx lock` refuses.
    if (allow === undefined && deny!.length === 0) return []
    return {
      from: rule.from,
      ...(allow !== undefined ? { allow } : {}),
      ...(deny !== undefined && deny.length > 0 ? { deny } : {}),
    }
  })
}

/**
 * Nx's constraint as a vx rule: `sourceTag` is `from`,
 * `onlyDependOnLibsWithTags` is `allow`, `notDependOnLibsWithTags` is
 * `deny`; `*` means any project. A constraint vx cannot say is left out:
 * `allSourceTags` (every tag at once), a `/regex/` tag, or one that bans
 * only external imports.
 */
function mapConstraints(constraints: unknown[]): DependencyRule[] {
  const out: DependencyRule[] = []
  const sel = (t: unknown) => (t === '*' ? '*' : `tag:${String(t)}`)
  const tags = (v: unknown): string[] | undefined =>
    Array.isArray(v) && v.every((t) => typeof t === 'string' && t !== '' && !t.startsWith('/'))
      ? v.map(sel)
      : undefined
  for (const c of constraints) {
    const { sourceTag, onlyDependOnLibsWithTags, notDependOnLibsWithTags } = (c ?? {}) as Record<
      string,
      unknown
    >
    if (typeof sourceTag !== 'string' || sourceTag === '' || sourceTag.startsWith('/')) continue
    const allow = tags(onlyDependOnLibsWithTags)
    // An empty deny says nothing, and alone it is a rule vx lock refuses.
    const denied = tags(notDependOnLibsWithTags)
    const deny = denied?.length === 0 ? undefined : denied
    if (allow === undefined && deny === undefined) continue
    out.push({
      from: sel(sourceTag),
      ...(allow !== undefined ? { allow } : {}),
      ...(deny !== undefined ? { deny } : {}),
    })
  }
  return out
}

/** A JS literal: arrays, objects, strings, numbers, booleans, null. Anything else throws. */
class Literal {
  constructor(
    private readonly s: string,
    private i: number,
  ) {}

  value(): unknown {
    this.skip()
    const c = this.s[this.i]
    if (c === '[') {
      this.i++
      const out: unknown[] = []
      while (!this.eat(']')) {
        out.push(this.value())
        if (!this.eat(',')) {
          this.expect(']')
          break
        }
      }
      return out
    }
    if (c === '{') {
      this.i++
      const out: Record<string, unknown> = {}
      while (!this.eat('}')) {
        const key = this.key()
        this.expect(':')
        out[key] = this.value()
        if (!this.eat(',')) {
          this.expect('}')
          break
        }
      }
      return out
    }
    if (c === "'" || c === '"' || c === '`') return this.string(c)
    const m = this.match(/true|false|null|-?\d+(?:\.\d+)?/y)
    if (m === null) throw new Error('not a literal')
    return JSON.parse(m)
  }

  private key(): string {
    this.skip()
    const c = this.s[this.i]
    if (c === "'" || c === '"') return this.string(c)
    const m = this.match(/[A-Za-z_$][\w$]*/y)
    if (m === null) throw new Error('not a key')
    return m
  }

  private string(q: string): string {
    let out = ''
    for (this.i++; this.i < this.s.length; this.i++) {
      const c = this.s[this.i]!
      if (c === q) {
        this.i++
        return out
      }
      if (c === '\\') out += this.s[++this.i]
      else if (q === '`' && c === '$' && this.s[this.i + 1] === '{') throw new Error('template')
      else out += c
    }
    throw new Error('unterminated')
  }

  private skip(): void {
    while (this.match(/\s+|\/\/[^\n]*|\/\*[\s\S]*?\*\//y) !== null);
  }

  /** The sticky `re`'s match at the cursor, consumed; null when none. */
  private match(re: RegExp): string | null {
    re.lastIndex = this.i
    const m = re.exec(this.s)
    if (m === null || m[0] === '') return null
    this.i += m[0].length
    return m[0]
  }

  private eat(c: string): boolean {
    this.skip()
    if (this.s[this.i] !== c) return false
    this.i++
    return true
  }

  private expect(c: string): void {
    if (!this.eat(c)) throw new Error(`expected ${c}`)
  }
}
