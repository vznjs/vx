// `docs/cli.md`'s Flags table is the reference a user scans to find out what
// `vx run` accepts. Nothing tied it to the parser, and this pair has drifted
// before in both directions: the doc once promised `=` forms the parser
// rejected, and it carried three bullets describing flags that had already
// shipped. Writing this guard found a third — `--continue` was parsed and had
// its own section, but no row in the table.
//
// Same idea as tests/schema-doc-drift.test.ts: compare the two sets in one
// assertion so neither direction can drift quietly. An undocumented flag is
// the more valuable catch, since a flag nobody documents is a flag nobody
// finds.

import path from 'node:path'
import { describe, expect, it } from 'bun:test'
import { PLUGIN_HOOKS } from '../src/config.js'
import { SETTINGS } from '../src/settings.js'
import { CACHE_VERSION } from '../src/cache/index.js'
import { SCHEMA_VERSION } from '../src/index-db/index.js'
import { LOCKFILE_VERSION } from '../src/workspace/lockfile.js'
import { dependenciesLockRefusal } from '../src/workspace/dependencies-lock.js'
import { formatRunSummary } from '../src/report/summary.js'
import { parseInfoArgs } from '../src/cli/info.js'
import {
  formatListHeader,
  formatTaskBlock,
  formatTaskExecutedLine,
} from '../src/report/framed-output.js'
import * as ui from '../src/ui/index.js'
import type { TaskNode } from '../src/graph/task-graph.js'
import type { TaskOutcome } from '../src/graph/outcome.js'

/**
 * Flags the run parser accepts: the ones it matches as string literals
 * (`a === '--x' || a?.startsWith('--x=')`), which makes reading them out of
 * the source reliable rather than clever, and each setting's flag and alias
 * for the verb (`src/settings.ts`). `--poll` is watch's alone.
 */
async function parserFlags(): Promise<Set<string>> {
  const src = await Bun.file(new URL('../src/cli/run.ts', import.meta.url)).text()
  const flags = new Set(
    Array.from(src.matchAll(/'(--[a-zA-Z][a-zA-Z-]*)=?'/g), (m) => m[1] as string),
  )
  flags.delete('--poll')
  for (const s of SETTINGS) {
    if (s.flag?.verb !== 'run') continue
    flags.add(s.flag.name)
  }
  return flags
}

/** Flag names in the `### Flags` table of docs/cli.md, one per row. */
async function documentedFlags(): Promise<Set<string>> {
  const doc = await Bun.file(new URL('../docs/cli.md', import.meta.url)).text()
  const start = doc.indexOf('### Flags')
  expect(start).toBeGreaterThan(-1)
  const names = new Set<string>()
  for (const line of doc.slice(start).split('\n')) {
    const m = /^\| `(--[a-zA-Z][a-zA-Z-]*)[^|]*?(?:\(`(--[a-zA-Z][a-zA-Z-]*)`\))?\s*\|/.exec(line)
    if (m !== null) {
      names.add(m[1] as string)
      // A setting flag's alias, written after it: `--cache-policy <spec>` (`--cache-policy`).
      if (m[2] !== undefined) names.add(m[2])
      continue
    }
    // The first non-row line past the header/separator ends the table.
    if (names.size > 0) break
  }
  return names
}

describe('vx help names every flag the run parser accepts', () => {
  // Four flags (--continue and three since removed) were parsed and
  // documented in cli.md but absent from `vx help` until 2026-09-16 (item
  // 300): the reference was pinned to the parser, the help was not.
  it('every parser flag appears in help.ts', async () => {
    const help = await Bun.file(new URL('../src/cli/help.ts', import.meta.url)).text()
    const missing = [...(await parserFlags())]
      .filter((f) => !new RegExp(`${f}(?![a-zA-Z-])`).test(help))
      .sort()
    expect(missing).toEqual([])
  })
})

describe('docs/comparison.md names only flags vx has', () => {
  // The flag map's vx column and the callout under it are prose nobody
  // parsed; the callout named the retired --excludeDependencies until
  // 2026-09-16 (item 308).
  it('every --flag in the Quick CLI flag map section is a parser flag (or --version / --help)', async () => {
    const doc = await Bun.file(new URL('../docs/comparison.md', import.meta.url)).text()
    const start = doc.indexOf('## Quick CLI flag map')
    const end = doc.indexOf('## Config schema comparison')
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    const section = doc.slice(start, end)
    // --parallel is named as the flag vx deliberately does not have.
    const known = new Set([...(await parserFlags()), '--version', '--help', '--parallel'])
    const named = new Set<string>()
    for (const line of section.split('\n')) {
      // Only vx's cell of a table row (the last), plus the callout paragraphs.
      const cell = line.startsWith('|')
        ? (line.split('|').at(-2) ?? '')
        : line.startsWith('>')
          ? line
          : ''
      for (const m of cell.matchAll(/`(--[a-z][a-zA-Z-]*)/g)) named.add(m[1]!)
    }
    expect(named.size).toBeGreaterThan(10)
    expect([...named].filter((f) => !known.has(f)).sort()).toEqual([])
  })
})

describe('docs/cli.md Flags table matches the run parser', () => {
  it('documents every flag the parser accepts, and no others', async () => {
    const parsed = await parserFlags()
    const documented = await documentedFlags()
    expect(parsed.size).toBeGreaterThan(10)
    // Named separately so a failure says WHICH direction drifted rather than
    // dumping two sets and leaving the reader to diff them.
    const undocumented = [...parsed].filter((f) => !documented.has(f)).sort()
    const unparsed = [...documented].filter((f) => !parsed.has(f)).sort()
    expect({ undocumented, unparsed }).toEqual({ undocumented: [], unparsed: [] })
  })
})

// It said version 4 after the lock moved to 5.
describe('docs/cli.md — `vx lock` names the lock version it writes', () => {
  it('matches LOCKFILE_VERSION', async () => {
    const doc = await Bun.file(new URL('../docs/cli.md', import.meta.url)).text()
    const named = [
      ...doc.matchAll(
        /post-evaluation objects, each project keyed by its\s+name \(version (\d+);/g,
      ),
    ]
    expect(named.map((m) => Number(m[1]))).toEqual([LOCKFILE_VERSION])
  })
  // schema.md's error rows said 5 after the lock moved to 6.
  it('schema.md quotes it in the lock-version errors', async () => {
    const doc = await Bun.file(new URL('../docs/schema.md', import.meta.url)).text()
    // The version a run's refusal of an older dependencies lock names.
    const dependenciesLockVersion = Number(
      /expects (\d+)/.exec(dependenciesLockRefusal('{"version":0}'))![1],
    )
    const named = [...doc.matchAll(/` ?\.vx\/(\w+)\.lock [^`]*this vx (?:expects|reads) (\d+)\)/g)]
    expect(named.map((m) => [m[1], Number(m[2])])).toEqual([
      ['projects', LOCKFILE_VERSION],
      ['dependencies', dependenciesLockVersion],
      ['projects', LOCKFILE_VERSION],
    ])
  })
})

describe('docs/cli.md — the `vx info` sample quotes the current versions', () => {
  it('cache versions row', async () => {
    const doc = Bun.stripANSI(await Bun.file(new URL('../docs/cli.md', import.meta.url)).text())
    // The renderer pads every label to the widest; the sample is its output.
    expect(doc).toMatch(
      new RegExp(
        `^  cache versions\\s+keys ${CACHE_VERSION} · index schema ${SCHEMA_VERSION}$`,
        'm',
      ),
    )
  })
})

// The `--format json` bullet is the one list of what a script can read from
// `vx info`, and it had lost two fields by 2026-09-27: `bunSupported` and
// `sandbox` were printed and named nowhere. Both sides are read from their
// source: the `InfoFacts` interface in doctor.ts (what the object carries),
// and the bullet's backticked names.
// The sandbox bullet called its field "the `--json` fact"; `vx info --json`
// is refused (J2-62). Each flag the section names is one the verb takes.
describe('docs/cli.md — every flag the `vx info` section names, the verb takes', () => {
  it('parses each with a value and no error', async () => {
    const doc = await Bun.file(new URL('../docs/cli.md', import.meta.url)).text()
    const section = doc.slice(doc.indexOf('\n## `vx info`\n'), doc.indexOf('\n## `vx why`\n'))
    // `--version` there is strace's, the probe the sandbox bullet describes.
    const flags = new Set(
      Array.from(section.matchAll(/`(--[a-z-]+)/g), (m) => m[1] as string).filter(
        (f) => f !== '--version',
      ),
    )
    expect([...flags].toSorted()).toEqual(['--cache-dir', '--format'])
    for (const f of flags) expect(parseInfoArgs([f, 'json']).error).toBeUndefined()
  })
})

describe('docs/cli.md — the `vx info --format json` list is the InfoFacts object', () => {
  it('names every top-level field, and nothing the object does not carry', async () => {
    // An interface's body, doc comments dropped: `FlakyTask` is the
    // element type `flakyTasks` names, declared in failure-mode.ts.
    const body = async (file: string, name: string): Promise<string> => {
      const src = await Bun.file(new URL(`../src/${file}`, import.meta.url)).text()
      const open = src.indexOf(`export interface ${name} {`)
      expect(open).toBeGreaterThan(-1)
      return src.slice(open, src.indexOf('\n}\n', open)).replace(/\/\*\*[\s\S]*?\*\//g, '')
    }
    const code = await body('orchestrator/doctor.ts', 'InfoFacts')
    const nested = code + (await body('history/failure-mode.ts', 'FlakyTask'))
    const topLevel = new Set(Array.from(code.matchAll(/^ {2}(\w+)\??:/gm), (m) => m[1] as string))
    // Nested keys and literal members are what the bullet's parentheses
    // describe (`workers.source` one of `workspace` / `cgroup` / `cores`).
    const anyKey = new Set(Array.from(nested.matchAll(/(\w+)\??:/g), (m) => m[1] as string))
    const literals = new Set(Array.from(code.matchAll(/'(\w+)'/g), (m) => m[1] as string))
    expect(topLevel.has('vx') && topLevel.has('sandbox')).toBe(true)

    const doc = await Bun.file(new URL('../docs/cli.md', import.meta.url)).text()
    // The paragraph under the section's `### JSON` and its Details list.
    const start = doc.indexOf('`--format json` prints the same facts')
    expect(start).toBeGreaterThan(-1)
    const bullet = doc.slice(start, doc.indexOf('\n</details>', start))
    const named = new Set(Array.from(bullet.matchAll(/`(\w+)`/g), (m) => m[1] as string))
    for (const shape of bullet.matchAll(/`[[{][^`]*`/g)) {
      for (const k of shape[0].matchAll(/\w+/g)) named.add(k[0])
    }

    const undocumented = [...topLevel].filter((k) => !named.has(k)).sort()
    const unknown = [...named].filter((k) => !anyKey.has(k) && !literals.has(k)).sort()
    expect({ undocumented, unknown }).toEqual({ undocumented: [], unknown: [] })
  })

  // J2-41: the bullet gave `sandbox` as `{ available, reason, declared }`
  // after `untraced` joined the object; a shape lists all its keys.
  it('gives each object field the keys the object carries', async () => {
    const strip = (s: string): string => s.replace(/\/\*\*[\s\S]*?\*\//g, '')
    const read = (file: string): Promise<string> =>
      Bun.file(new URL(`../src/${file}`, import.meta.url)).text()
    const doctor = strip(await read('orchestrator/doctor.ts'))
    const flaky = strip(await read('history/failure-mode.ts'))
    const info = doctor.slice(doctor.indexOf('export interface InfoFacts {'))
    const keysOf = (body: string): string =>
      Array.from(body.matchAll(/(\w+)\??:/g), (m) => m[1]!)
        .sort()
        .join(',')
    /** The keys of `name`'s object type in InfoFacts, an element type's for an array. */
    const sourceKeys = (name: string): string => {
      const at = info.search(new RegExp(`^ {2}${name}\\??:`, 'm'))
      const line = info.slice(at, info.indexOf('\n', at))
      if (line.includes('FlakyTask[]')) {
        const open = flaky.indexOf('export interface FlakyTask {')
        return keysOf(flaky.slice(open + 27, flaky.indexOf('\n}', open)))
      }
      let depth = 0
      let body = ''
      for (const c of info.slice(info.indexOf('{', at))) {
        if (c === '{') depth++
        else if (c === '}' && --depth === 0) break
        else if (depth > 0) body += c
      }
      return keysOf(body)
    }
    const doc = await Bun.file(new URL('../docs/cli.md', import.meta.url)).text()
    const start = doc.indexOf('`--format json` prints the same facts')
    const bullet = doc.slice(start, doc.indexOf('\n</details>', start)).replace(/\s+/g, ' ')
    const shapes = Array.from(bullet.matchAll(/`(\w+)` \(`\[?\{([^`}]*)\}/g), (m) => [
      m[1]!,
      m[2]!
        .split(',')
        .map((k) => k.trim())
        .sort()
        .join(','),
    ])
    expect(new Set(shapes.map(([name]) => name))).toEqual(
      new Set([
        'flakyTasks',
        'gitStatusCache',
        'memory',
        'orphans',
        'plugins',
        'sandbox',
        'workers',
        'workspaceError',
      ]),
    )
    const off = shapes.filter(([name, keys]) => sourceKeys(name!) !== keys)
    expect(off.map(([name, keys]) => `${name}: {${keys}} vs {${sourceKeys(name!)}}`)).toEqual([])
  })
})

// The broad-run sample is the one picture of a run the reference gives, and
// it had drifted three ways from the renderer by 2026-09-16: the rule's
// label sat at the right end (the renderer leads with it), the time line
// read `5.34s (max … · avg … · min …)` (the renderer joins with `·`), and
// the spread averaged the hit's 4 ms restore in — the very pollution the
// spread excludes by design. Render the same run and compare byte for byte.
describe('docs/cli.md — the broad-run sample is what the renderer prints', () => {
  const node = (id: string): TaskNode =>
    ({
      id,
      projectName: id.split('#')[0],
      taskName: id.split('#')[1],
      config: {
        exec: { command: 'x' },
        inputs: { files: [] },
        outputs: { files: [] },
        cache: true,
      },
    }) as unknown as TaskNode

  it('the list header, the miss row and the footer, in colour, byte for byte', async () => {
    // The default view lists what ran; the hit is counted in the footer only.
    const on = { enabled: true }
    const hit: TaskOutcome = {
      node: node('@vzn/vx#format-check'),
      status: 'cache-hit',
      exitCode: 0,
      durationMs: 4,
      cache: { restored: true, stored: { durationMs: 900 } },
    }
    const ran: TaskOutcome = {
      node: node('@vzn/vx#test'),
      status: 'success',
      exitCode: 0,
      durationMs: 5200,
      cache: { saved: true },
    }
    const rendered = [
      '',
      ui.panelTop('Tasks', on, undefined, undefined, formatListHeader(on)),
      formatTaskExecutedLine(ran.node, ran, on),
      ...formatRunSummary([hit, ran], 5340, on, {
        version: '0.0.0',
        packageCount: 1,
        remoteCacheEnabled: false,
        runId: '01a14941-c8cf-7a3e-9b51-2f06d4e8c713',
        concurrency: 8,
        workspaceProjectCount: 3,
        cache: {
          local: true,
          localWrite: true,
          remote: false,
          traffic: { inFlight: 0, keys: new Map() },
          notDownloaded: () => 0,
        },
      }),
    ].join('\n')
    const doc = await Bun.file(new URL('../docs/cli.md', import.meta.url)).text()
    const marker = 'only its count in the\nfooter:\n\n```ansi\n'
    const start = doc.indexOf(marker)
    expect(start).toBeGreaterThan(-1)
    const body = doc.slice(start + marker.length)
    expect(body.slice(0, body.indexOf('\n```\n'))).toBe(rendered)
  })
})

// The frame anatomy was a hand-drawn sketch of a frame the renderer stopped
// printing: a `├─ command` label (the command is a bare dim `$ cmd` line),
// lowercase `├─ stdout` (the sections are `├─ STDOUT ──…`), no blank lines.
// The page now shows one real failed block with every section; render it,
// in colour (2026-10-26: no plain white output on the site).
describe('docs/cli.md — the frame sample is what the renderer prints', () => {
  it('a failed block with command, interleaved output and a violation, byte for byte', async () => {
    const node = {
      id: '@demo/web#test',
      projectName: '@demo/web',
      taskName: 'test',
      config: {
        exec: { command: 'vitest run', sandbox: { allow: { read: ['.'] } } },
        inputs: { files: ['src/**'] },
        outputs: { files: [] },
        cache: true,
      },
    } as unknown as TaskNode
    const outcome: TaskOutcome = {
      node,
      status: 'failed',
      exitCode: 1,
      durationMs: 2100,
      hash: 'abc1234567',
      sandbox: {
        violations: 1,
        lines: ['openat(/work/demo/packages/web/notes.txt) = a write no grant covers'],
      },
    }
    const rendered = formatTaskBlock(
      node,
      outcome,
      {
        output: [
          { text: ' × renders 3ms\n', err: false },
          { text: "Error: EROFS: read-only file system, open 'notes.txt'\n", err: true },
          { text: ' Tests  1 failed (1)\n', err: false },
        ],
        dir: 'packages/web',
      },
      { enabled: true },
    ).replace(/\n$/, '')
    const doc = await Bun.file(new URL('../docs/cli.md', import.meta.url)).text()
    const marker = 'copy/paste yields the verbatim output.'
    // The block sits just above that sentence: take the fenced block that precedes it.
    const end = doc.lastIndexOf('\n```\n', doc.indexOf(marker))
    const start = doc.lastIndexOf('```ansi\n', end - 1) + 8
    expect(start).toBeGreaterThan(8)
    expect(doc.slice(start, end)).toBe(rendered)
  })
})

describe('docs/cli.md documents every verb the dispatcher answers', () => {
  // The Flags table has been pinned since item 308; the VERB list never was,
  // and it is the same shape — a list in prose beside a list in code. Read
  // whole at item 356 (2026-09-19): the `Top-level shape` synopsis, the one
  // place the reference enumerates the verbs, had lost `vx why` and `vx last`
  // — both with full sections further down, neither reachable by scanning the
  // index. Hold the synopsis to the dispatcher so the next verb lands in both.
  const read = (rel: string): Promise<string> => Bun.file(new URL(rel, import.meta.url)).text()

  /** The fenced block under `## Top-level shape`, Core and Meta together. */
  async function synopsis(): Promise<string> {
    const cli = await read('../docs/cli.md')
    const marker = '## Top-level shape\n\n```sh\n'
    const start = cli.indexOf(marker)
    expect(start).toBeGreaterThan(-1)
    const body = cli.slice(start + marker.length)
    return body.slice(0, body.indexOf('\n```\n'))
  }

  it('every `case` in the dispatcher has a synopsis line', async () => {
    const dispatcher = await read('../src/cli/index.ts')
    // Four-space indent in the dispatcher's switch. `--help`/`-h`/`--version`
    // are flag spellings, not verbs, so the class is [a-z]+; the synopsis
    // names them in its Meta block anyway.
    const verbs = [...dispatcher.matchAll(/^    case '([a-z]+)':/gm)].map((m) => m[1]!)
    expect(verbs.length).toBeGreaterThan(10)
    const lines = new Set((await synopsis()).split('\n').map((l) => l.trim()))
    const missing = verbs.filter(
      (v) => ![...lines].some((l) => l === `vx ${v}` || l.startsWith(`vx ${v} `)),
    )
    expect(missing.sort()).toEqual([])
  })

  it('the synopsis invents no verb the dispatcher does not answer', async () => {
    const dispatcher = await read('../src/cli/index.ts')
    const verbs = new Set(
      [...dispatcher.matchAll(/^    case '(--)?([a-z-]+)':/gm)].map((m) => m[2]!),
    )
    const named = new Set<string>()
    for (const line of (await synopsis()).split('\n')) {
      const m = /^vx (--)?([a-z-]+)/.exec(line.trim())
      if (m !== null) named.add(m[2]!)
    }
    expect(named.size).toBeGreaterThan(10)
    expect([...named].filter((v) => !verbs.has(v)).sort()).toEqual([])
  })
})

describe("`vx help`'s usage lines are cli.md's", () => {
  it('each verb line in the Usage block is the line in cli.md § Top-level shape, and back', async () => {
    // Nothing held the two: help showed `vx why [TASK | PKG#TASK]` for a
    // required target and `vx run [TASK | PKG#TASK]` for several, where
    // cli.md had it right (J-54, E-91). The meta spellings (`vx --help`,
    // `vx --version`) are cli.md's alone; a `# comment` is prose.
    const { helpText } = await import('../src/cli/help.js')
    const help = helpText().split('\n')
    const from = help.indexOf('Usage:')
    expect(from).toBeGreaterThan(-1)
    const shown: string[] = []
    for (const line of help.slice(from + 1)) {
      if (line === '') break
      shown.push(line.trim())
    }
    const doc = await Bun.file(new URL('../docs/cli.md', import.meta.url)).text()
    const at = doc.indexOf('## Top-level shape')
    expect(at).toBeGreaterThan(-1)
    const open = doc.indexOf('```sh\n', at) + 6
    const block = doc.slice(open, doc.indexOf('\n```', open))
    const documented = block
      .split('\n')
      .map((l) => l.replace(/\s+#.*$/, '').trim())
      .filter((l) => l.startsWith('vx ') && !l.startsWith('vx -'))
    expect(shown.length).toBeGreaterThan(10)
    expect([...shown].sort()).toEqual([...documented].sort())
  })
})

describe("vx info's plugins row lists the seams the doctor shows", () => {
  // The doc's list left out `discover`, which `vx info` prints for turbo()
  // and nx() (J-105). The doctor shows every hook but `teardown`.
  it('the parenthesised list is PLUGIN_HOOKS without teardown, in order', async () => {
    const doc = await Bun.file(new URL('../docs/cli.md', import.meta.url)).text()
    const list = /each fills, in pipeline order \(([^)]*)\)/.exec(doc.replace(/\s+/g, ' '))![1]!
    const named = [...list.matchAll(/`(\w+)`/g)].map((m) => m[1]!)
    const doctor = await Bun.file(new URL('../src/orchestrator/doctor.ts', import.meta.url)).text()
    expect(doctor).toContain("const SEAMS = PLUGIN_HOOKS.filter((h) => h !== 'teardown')")
    expect(named).toEqual(PLUGIN_HOOKS.filter((h) => h !== 'teardown'))
  })
})

describe('docs/cli.md — the status and cache legends are the renderer', () => {
  // The glyph table gave `⏺` the status words "success/failed", but a failed
  // task always drew `◼` (J2-58). Rows lead with their status word now
  // (2026-11-06): every word a rendered row prints is in a legend.
  it('each rendered status and cache word is in its legend', async () => {
    const node = {
      id: 'a#b',
      projectName: 'a',
      taskName: 'b',
      config: {
        exec: { command: 'x' },
        inputs: { files: [] },
        outputs: { files: [] },
        cache: true,
      },
    } as unknown as TaskNode
    const outcomes: TaskOutcome[] = [
      { node, status: 'success', exitCode: 0, durationMs: 1 },
      { node, status: 'failed', exitCode: 1, durationMs: 1 },
      { node, status: 'skipped', durationMs: 0 },
      ...(['cache-hit', 'cache-hit-remote'] as const).flatMap((status) =>
        [true, false].map((restored) => ({
          node,
          status,
          exitCode: 0,
          durationMs: 1,
          cache: { restored },
        })),
      ),
    ]
    const doc = await Bun.file(new URL('../docs/cli.md', import.meta.url)).text()
    const legend = (head: string): Set<string> => {
      const table = doc.slice(doc.indexOf(`\n| ${head} `) + 1)
      const words = new Set<string>()
      for (const row of table.split('\n').slice(2)) {
        if (!row.startsWith('|')) break
        words.add(row.split('|')[1]!.trim().replaceAll('`', ''))
      }
      return words
    }
    const statuses = legend('Status')
    const caches = legend('Cache')
    for (const o of outcomes) {
      const [status, cache] = formatTaskExecutedLine(node, o).trim().split(/\s+/)
      expect([o.status, statuses.has(status!), caches.has(cache!)]).toEqual([o.status, true, true])
    }
  })
})

// zsh, a Mac's shell, reads an unquoted `*` or `[` as a file pattern and
// stops when none matches: `--filter @scope/*` never started vx.
it('no vx command of the docs holds an unquoted * or [', async () => {
  const dir = path.resolve(import.meta.dir, '../docs')
  const bad: string[] = []
  for await (const file of new Bun.Glob('*.md').scan(dir)) {
    const text = await Bun.file(path.join(dir, file)).text()
    for (const [, block] of text.matchAll(/^```sh\n([\s\S]*?)^```/gm))
      for (const line of block!.split('\n')) {
        const command = line.replace(/'[^']*'|"[^"]*"/g, '').replace(/(^|\s)#.*$/, '')
        if (/^(\$ )?vx .*[*[]/.test(command)) bad.push(`${file}: ${line}`)
      }
  }
  expect(bad).toEqual([])
})
