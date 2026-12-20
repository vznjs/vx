// Docs that point at files are only worth trusting while the files exist.
// Two probes found rot after five file splits (STATUS § Improvement loop,
// items 37 and 42): pointers at renamed tests and deleted design docs, and
// a module index that claimed a page per module while a third of `src/`
// had none. Both are laws now.

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'bun:test'
import { headingSlugs, proseLinks } from './helpers/markdown-anchors.js'
import { relPosix } from '../src/util/index.js'
import { setting } from '../src/settings.js'
import { SANDBOX_SRC } from './helpers/core-index.js'

const pkg = path.resolve(import.meta.dir, '..')
/** Core's source, and the sandbox plugin's, which sandbox.md documents (M, 2026-12-20). */
const SOURCES = [path.join(pkg, 'src'), SANDBOX_SRC]
const sourceFiles = (): string[] => SOURCES.flatMap((d) => walk(d, '.ts'))

function walk(dir: string, ext: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name)
    if (statSync(p).isDirectory()) walk(p, ext, out)
    else if (p.endsWith(ext)) out.push(p)
  }
  return out
}

/**
 * Prose that names files: the docs and the module pages. The site guides
 * and CLAUDE.md live outside this project, which a sandboxed shard cannot
 * read (the cross-project law) — `doc-references.unsafe.test.ts` holds
 * them to the same rule.
 */
function proseFiles(): string[] {
  return walk(path.join(pkg, 'docs'), '.md').filter(
    (p) =>
      !p.includes(`${path.sep}design${path.sep}`) &&
      !p.includes(`${path.sep}history${path.sep}`) &&
      !p.endsWith('STATUS.md'),
  )
}

describe('every file path the docs name exists', () => {
  it('src/, tests/ and docs/ paths in prose resolve under packages/vx', () => {
    const missing: string[] = []
    for (const file of proseFiles()) {
      const text = readFileSync(file, 'utf8')
      for (const m of text.matchAll(/`((?:src|tests|docs)\/[A-Za-z0-9_./-]+\.(?:ts|md|mjs))`/g)) {
        const ref = m[1]!
        if (!existsSync(path.join(pkg, ref))) missing.push(`${path.relative(pkg, file)}: ${ref}`)
      }
    }
    expect(missing).toEqual([])
  })
})

describe('docs/modules/README.md indexes every source module', () => {
  it('names each src/**/*.ts (index files aside), itself or in a brace group', () => {
    const readme = readFileSync(path.join(pkg, 'docs', 'modules', 'README.md'), 'utf8')
    const named = new Set<string>()
    for (const m of readme.matchAll(/src\/([A-Za-z0-9_./{},-]+\.ts)/g)) {
      const ref = m[1]!
      const group = /^(.*)\{([^}]*)\}(.*)$/.exec(ref)
      if (group) {
        for (const part of group[2]!.split(',')) named.add(group[1]! + part.trim() + group[3]!)
      } else named.add(ref)
    }
    const unindexed = walk(path.join(pkg, 'src'), '.ts')
      .map((p) => relPosix(path.join(pkg, 'src'), p))
      .filter((rel) => !rel.endsWith('index.ts') && !named.has(rel))
    expect(unindexed).toEqual([])
  })
})

describe('every relative link in the docs resolves', () => {
  it('`](x.md)` names a file, and `](x.md#anchor)` a heading of it by its rendered id', () => {
    const missing: string[] = []
    const slugs = new Map<string, Set<string>>()
    for (const file of proseFiles()) {
      for (const { target, anchor } of proseLinks(readFileSync(file, 'utf8'))) {
        const page = target === '' ? file : path.resolve(path.dirname(file), target)
        const link = `${path.relative(pkg, file)}: ${target}${anchor === undefined ? '' : `#${anchor}`}`
        if (!existsSync(page)) {
          missing.push(link)
          continue
        }
        if (anchor === undefined || !page.endsWith('.md')) continue
        if (!slugs.has(page)) slugs.set(page, headingSlugs(readFileSync(page, 'utf8')))
        if (!slugs.get(page)!.has(anchor)) missing.push(link)
      }
    }
    expect(missing).toEqual([])
  })
})

// Module pages named `refuseUnlessIgnored` and `getFailures` long after
// each was renamed (`refuseOverlaps`, `runFailures`): a path law sees the
// file, not the name in it.
describe('every camelCase name a module page quotes is in the source', () => {
  // Names that are no symbol here: placeholders, other packages', SRT's,
  // config fields of other tools, and names a page says are gone.
  const NOT_SYMBOLS = new Set([
    'absoluteDirs',
    'absolutePath',
    'assertBunSupportsChunking',
    'eventSink',
    'fileHash',
    'generateFilesystemArgs',
    'globalInputs',
    'globalPassThrough',
    'hostValue',
    'installConfig',
    'installDeps',
    'nA',
    'outputsHash',
    'queueTimeoutMs',
    'readableStream',
    'typeRoots',
    'vxCache',
  ])
  it('each one is a word of src/, tests/ or scripts/', () => {
    const words = new Set<string>()
    for (const dir of [...SOURCES, path.join(pkg, 'tests'), path.join(pkg, 'scripts')]) {
      for (const ext of ['.ts', '.json']) {
        for (const f of walk(dir, ext)) {
          if (f === import.meta.path) continue
          for (const w of readFileSync(f, 'utf8').match(/[A-Za-z_$][\w$]*/g) ?? []) words.add(w)
        }
      }
    }
    const missing: string[] = []
    const pages = [
      ...walk(path.join(pkg, 'docs', 'modules'), '.md'),
      path.join(pkg, 'docs', 'caching.md'),
    ]
    for (const page of pages) {
      for (const m of readFileSync(page, 'utf8').matchAll(/`([^`\n]+)`/g)) {
        for (const id of m[1]!.match(/\b[a-z]+[A-Z][\w$]*/g) ?? []) {
          if (!words.has(id) && !NOT_SYMBOLS.has(id))
            missing.push(`${path.relative(pkg, page)}: ${id}`)
        }
      }
    }
    expect(missing).toEqual([])
  })
})

// migration.md's contract block declared `vxInvocation` for months after
// the function was deleted: a page's `ts` block is read as the API.
describe("every declaration a module page's ts block shows is in src/", () => {
  it('each function, class, interface, type and const it declares exists', () => {
    const declared = new Set<string>()
    for (const f of sourceFiles()) {
      for (const m of readFileSync(f, 'utf8').matchAll(
        /\b(?:function|class|interface|type|const|let)\s+([A-Za-z_]\w*)/g,
      )) {
        declared.add(m[1]!)
      }
    }
    const missing: string[] = []
    let shown = 0
    for (const page of walk(path.join(pkg, 'docs', 'modules'), '.md')) {
      for (const block of readFileSync(page, 'utf8').matchAll(/```ts\n([\s\S]*?)```/g)) {
        for (const m of block[1]!.matchAll(
          /\b(?:function|class|interface|type|const)\s+([A-Za-z_]\w*)/g,
        )) {
          shown++
          if (!declared.has(m[1]!)) missing.push(`${path.relative(pkg, page)}: ${m[1]}`)
        }
      }
    }
    expect(shown).toBeGreaterThan(100)
    expect(missing).toEqual([])
  })
})

// placement.md showed planExecutorOf without its `ci` parameter and
// summary.md formatOutcomeTable without `colors`, each added after the page
// was written: the name law sees a function, not how it is called.
describe("a module page's ts block gives each function the parameters src does", () => {
  const uncomment = (t: string): string =>
    t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
  /** The top-level parameter count of the list opening at `open` (a `(`). */
  const arity = (t: string, open: number): number | null => {
    let depth = 0
    let count = 0
    let any = false
    for (let i = open; i < t.length; i++) {
      const c = t[i]!
      if ('({[<'.includes(c)) depth++
      else if (')}]'.includes(c) || (c === '>' && t[i - 1] !== '=')) {
        depth--
        if (depth === 0) return any ? count + 1 - (/,\s*$/.test(t.slice(open + 1, i)) ? 1 : 0) : 0
      } else if (depth === 1 && c === ',') count++
      else if (depth === 1 && !/\s/.test(c)) any = true
    }
    return null
  }
  const decl = /\bfunction\s+(\w+)\s*(?:<[^(]*?>)?\(/g
  it('each documented function has as many parameters as its one declaration', () => {
    const counts = new Map<string, number[]>()
    for (const f of sourceFiles()) {
      const t = uncomment(readFileSync(f, 'utf8'))
      for (const m of t.matchAll(/export (?:async )?function\s+(\w+)\s*(?:<[^(]*?>)?\(/g)) {
        const n = arity(t, m.index! + m[0].length - 1)
        if (n !== null) counts.set(m[1]!, [...(counts.get(m[1]!) ?? []), n])
      }
    }
    const wrong: string[] = []
    let compared = 0
    for (const page of walk(path.join(pkg, 'docs', 'modules'), '.md')) {
      for (const block of readFileSync(page, 'utf8').matchAll(/```ts\n([\s\S]*?)```/g)) {
        const b = uncomment(block[1]!)
        for (const m of b.matchAll(decl)) {
          const src = counts.get(m[1]!)
          const n = arity(b, m.index! + m[0].length - 1)
          if (src === undefined || src.length !== 1 || n === null) continue
          compared++
          if (src[0] !== n)
            wrong.push(`${path.relative(pkg, page)}: ${m[1]} shows ${n}, has ${src[0]}`)
        }
      }
    }
    expect(compared).toBeGreaterThan(100)
    expect(wrong).toEqual([])
  })
})

describe('docs/README.md § Repository layout follows src/', () => {
  it('tabulates exactly the module directories, and states their count', () => {
    const readme = readFileSync(path.join(pkg, 'docs', 'README.md'), 'utf8')
    const rows = [...readme.matchAll(/^\| `([a-z-]+)\/`\s+\|/gm)].map((m) => m[1]!).sort()
    const dirs = readdirSync(path.join(pkg, 'src'))
      .filter((name) => statSync(path.join(pkg, 'src', name)).isDirectory())
      .sort()
    expect(rows).toEqual(dirs)
    const WORDS = [
      'zero',
      'one',
      'two',
      'three',
      'four',
      'five',
      'six',
      'seven',
      'eight',
      'nine',
      'ten',
      'eleven',
      'twelve',
      'thirteen',
    ]
    expect(readme).toContain(`Core \`src/\` is **${WORDS[dirs.length]} modules**`)
  })
})

describe('docs/optimizations.md cites files that exist and symbols they hold', () => {
  // The catalog's Where column cited execute-task.ts for hashing that moved
  // to task-hash.ts, a cache/remote-cache.ts that does not exist, and
  // layered-cache.ts for globbing it no longer does (2026-09-16, item 310).
  it('every `module/file.ts[:symbol]` resolves under src/', () => {
    const doc = readFileSync(path.join(pkg, 'docs', 'optimizations.md'), 'utf8')
    const missing: string[] = []
    let cited = 0
    for (const m of doc.matchAll(/`([a-z-]+\/[a-z-]+\.ts)(?::([A-Za-z]+))?`/g)) {
      cited++
      const file = path.join(pkg, 'src', m[1]!)
      if (!existsSync(file)) {
        missing.push(m[1]!)
        continue
      }
      if (m[2] !== undefined && !new RegExp(`\\b${m[2]}\\b`).test(readFileSync(file, 'utf8'))) {
        missing.push(`${m[1]}:${m[2]}`)
      }
    }
    expect(cited).toBeGreaterThan(30)
    expect(missing).toEqual([])
    // A bare `file.ts` is ambiguous across modules; the catalog qualifies every citation.
    expect([...doc.matchAll(/(?<![/`\w])`[a-z-]+\.ts(?::[A-Za-z]+)?`/g)].map((m) => m[0])).toEqual(
      [],
    )
  })
})

// README.md's headline warm figure was `79 ms` — the WAVE 2 column of
// benchmarks.md's 100-project row, two waves behind the 74 ms floor that
// why-vx-is-fast.md quotes (item 383, 2026-09-19). A pin asking "is this
// number on benchmarks.md?" would have passed it, because it is: in the
// wrong column. The floor is the LAST column of the row, so that is what
// this reads.
describe('README.md quotes the current warm floor, not a wave on the way', () => {
  it('its 100-project figure is the last column of the warm-run row', () => {
    const bench = readFileSync(path.join(pkg, 'docs', 'benchmarks.md'), 'utf8')
    const row = /^\| 100 +\|(.+)\|[^|]*\|$/m.exec(bench)
    expect(row).not.toBeNull()
    const cells = row![1]!.split('|').map((c) => c.trim())
    expect(cells.length).toBeGreaterThan(4)
    const floor = cells[cells.length - 1]!
    expect(floor).toMatch(/^\d+ ms$/)
    const readme = readFileSync(path.join(pkg, 'docs', 'README.md'), 'utf8')
    const quoted = /100-project workspace completes in \*\*(\d+ ms)\*\*/.exec(readme)
    expect(quoted).not.toBeNull()
    expect({ quoted: quoted![1]!, floor }).toEqual({ quoted: floor, floor })
  })
})

// comparison.md contradicted itself: its "Likely-worth-adding" item 7 records
// `--output-logs hash-only` as SHIPPED (2026-08-25) and its flag map lists
// all four modes, while the "Shipped since this list was first drawn" bullet
// listed three — written before hash-only landed and never revisited
// (item 383, 2026-09-19). The modes are a list settings.ts owns.
describe("comparison.md's shipped list names every --output-logs mode", () => {
  it('its bullet is the set run.outputLogs takes', () => {
    const { kind } = setting('run.outputLogs')
    const modes = kind.type === 'enum' ? [...kind.values] : []
    expect(modes.sort()).toEqual(['errors-only', 'full', 'hash-only', 'none'])
    const doc = readFileSync(path.join(pkg, 'docs', 'comparison.md'), 'utf8')
    const bullet = /^- `--output-logs ([a-z|-]+)`\.$/m.exec(doc)
    expect(bullet).not.toBeNull()
    expect(bullet![1]!.split('|').sort()).toEqual(modes)
  })
})

// #2227 dropped every native Windows branch (vx runs under WSL), and two
// pages still described one: sandbox-runtime.md's Windows row a probe that
// reported the sandbox unavailable, execution.md an allowlist for Windows.
describe('no page describes a Windows branch the source dropped', () => {
  it('src holds no win32 branch, and the pages say WSL', () => {
    const src = walk(path.join(pkg, 'src'), '.ts').map((f) => readFileSync(f, 'utf8'))
    expect(src.filter((s) => s.includes("=== 'win32'") || s.includes("!== 'win32'"))).toEqual([])
    const row = readFileSync(path.join(pkg, 'docs', 'modules', 'sandbox.md'), 'utf8')
      .split('\n')
      .find((l) => l.startsWith('| Windows '))
    expect(row).toContain('WSL')
    expect(row).not.toContain('probeSandbox')
    const exec = readFileSync(path.join(pkg, 'docs', 'execution.md'), 'utf8')
      .split(/\s+/)
      .join(' ')
    expect(exec).not.toContain('/ Windows')
    // J2-50: util-paths.md framed toPosix as keeping keys stable for a
    // workspace cloned on native Windows, which vx does not run on.
    const paths = readFileSync(path.join(pkg, 'docs', 'modules', 'util.md'), 'utf8')
      .split(/\s+/)
      .join(' ')
    expect(paths).not.toContain('across Windows')
    expect(paths).not.toContain('cloned on Windows')
    expect(paths).toContain('Windows through WSL')
  })
})

// J2-56: execution.md's timeline listed the workspace file's fields
// without a field WorkspaceConfig then declared.
describe("execution.md's workspace-config step names every field", () => {
  it('the parenthesised list is WorkspaceConfig, field for field', () => {
    const config = readFileSync(path.join(pkg, 'src', 'config.ts'), 'utf8')
    const body = config.slice(config.indexOf('export interface WorkspaceConfig {'))
    const fields = [...body.slice(0, body.indexOf('\n}')).matchAll(/^ {2}([a-zA-Z]+)\??:/gm)].map(
      (m) => m[1]!,
    )
    expect(fields.length).toBeGreaterThanOrEqual(4)
    const doc = readFileSync(path.join(pkg, 'docs', 'execution.md'), 'utf8')
    const step = doc.slice(doc.indexOf('loadWorkspaceConfig reads'))
    const list = step
      .slice(step.indexOf('(') + 1, step.indexOf(')'))
      .replace(/[│\s]+/g, ' ')
      .split('/')
      .map((f) => f.trim())
    expect(list.sort()).toEqual([...fields].sort())
  })
})

// task-graph.md said a `inputs.tasks` name that resolves to no
// upstream is "silently filtered out"; the schema refuses an exact one
// (item 994), and only a pattern stays silent (J2-67).
describe("task-graph.md's account of inputs.tasks misses is the schema's", () => {
  it('names the refusal of an exact name, and only patterns as silent', () => {
    const schema = readFileSync(path.join(pkg, 'src', 'workspace', 'config-schema.ts'), 'utf8')
    expect(schema).toContain('names no task in ${task}.dependsOn')
    expect(schema).toContain("f.task.includes('*')")
    const text = readFileSync(path.join(pkg, 'docs', 'modules', 'graph.md'), 'utf8')
      .split(/\s+/)
      .join(' ')
    expect(text).toContain('The schema refuses an exact name no `dependsOn` entry names')
    expect(text).toContain('only a pattern that matches nothing stays silent')
  })
})
