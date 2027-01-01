// Cross-package boundary law for the core / sibling-package split
// (docs/architecture.md § Repository shape). Sibling to
// module-boundaries.test.ts (which polices intra-core module edges).
//
// Rule 1: every import of vx inside packages/*/src/** must use the bare
//         specifier '@vzn/vx' (the package's public exports), never a deep
//         '@vzn/vx/src/...' path or a relative reach into core. A relative
//         specifier is resolved against its file, so `../../vx/src/x` is
//         caught from any depth (the pattern that stood here matched only
//         `../src/`, core's path before it moved under packages/, and let
//         any reach from a sibling through).
// Rule 1 holds private/vx-plugin-examples too: no src/, but its files are
//         what a plugin author copies.
// Rule 2: core (src/**) never imports a sibling @vzn/vx-* package or any
//         packages/* path — the dependency direction is sibling → core, never
//         the reverse. The OTel/HTTP SDK closures stay out of core's budget.
// Rule 3: the exact runtime export set of src/index.ts is pinned. A
//         narrowing (a sibling-needed symbol silently un-exported) fails; a
//         widening is a deliberate decision that updates the snapshot.
// Rule 4: core ships no plugin — src/plugins does not exist. The last one
//         (schedule-history) left as a package on 2026-09-10;
//         a new plugin starts life as a package.
// Rule 5: every package's `oxfmt --check .` runs inside the sandbox, and
//         the sandbox runtime masks `<cwd>/.mcp.json`, `.vscode`, `.idea`
//         and `.claude` with a `/dev/null` bind whether or not they exist
//         (its DANGEROUS_FILES), so a walker that meets the mask fails
//         with "Failed to read file". The root config ignored them since
//         aba1c99; the per-package configs written when core moved under
//         packages/ did not, and `@vzn/vx#lint.oxfmt` went red on #431
//         (2026-09-16). Every config ignores every masked name.

import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'bun:test'

const CORE = path.resolve(import.meta.dir, '..')
const CORE_SRC = path.join(CORE, 'src')
// The plugin packages are core's SIBLINGS under the workspace root, which is
// two levels above core now that core is `packages/vx` rather than the root.
const PACKAGES_DIR = path.join(CORE, '..')
const PRIVATE_DIR = path.join(CORE, '..', '..', 'private')

async function importsOf(dir: string): Promise<{ file: string; specifier: string }[]> {
  const out: { file: string; specifier: string }[] = []
  const glob = new Bun.Glob('**/*.ts')
  for await (const rel of glob.scan({ cwd: dir })) {
    const text = await Bun.file(path.join(dir, rel)).text()
    for (const m of text.matchAll(/^(?:import|export)[^'"]*from\s+['"]([^'"]+)['"]/gm)) {
      out.push({ file: rel.split(path.sep).join('/'), specifier: m[1]! })
    }
  }
  return out
}

/** Every `packages/<name>/src` directory that exists. */
async function packageSrcDirs(): Promise<{ name: string; src: string }[]> {
  const out: { name: string; src: string }[] = []
  const glob = new Bun.Glob('*/src')
  for (const dir of [PACKAGES_DIR, PRIVATE_DIR])
    for await (const rel of glob.scan({ cwd: dir, onlyFiles: false })) {
      const name = rel.split(path.sep)[0]!
      // Core lives under packages/ too, but it is the thing the others import —
      // scanning it here would ask core to import itself by bare specifier.
      if (name === 'vx') continue
      out.push({ name, src: path.join(dir, rel) })
    }
  return out
}

describe('package boundaries', () => {
  // `bun install --frozen-lockfile` passes on a missing one, so CI stayed
  // green while every fresh clone's `bun install` changed bun.lock.
  it('bun.lock records the bin of every package', () => {
    const lock = Bun.JSONC.parse(readFileSync(path.join(CORE, '..', '..', 'bun.lock'), 'utf8')) as {
      workspaces: Record<string, { bin?: unknown }>
    }
    for (const [dir, { bin }] of Object.entries(lock.workspaces)) {
      const file = path.join(CORE, '..', '..', dir, 'package.json')
      const pkg = JSON.parse(readFileSync(file, 'utf8')) as { bin?: unknown }
      expect({ dir, bin }).toEqual({ dir, bin: pkg.bin })
    }
  })

  it('every packages/*/src and private/*/src imports vx only via the bare @vzn/vx specifier', async () => {
    const dirs = await packageSrcDirs()
    expect(dirs.length).toBeGreaterThan(0)
    const allViolations: string[] = []
    const intoCore = (src: string, i: { file: string; specifier: string }): boolean =>
      i.specifier.startsWith('.') &&
      path.resolve(src, path.dirname(i.file), i.specifier).startsWith(CORE_SRC + path.sep)
    // Positive first: a relative reach from a sibling's nested file resolves
    // into core, so the empty list below is not a blind check.
    expect(
      intoCore(path.join(PACKAGES_DIR, 'vx-otel', 'src'), {
        file: 'a/b.ts',
        specifier: '../../../vx/src/index.ts',
      }),
    ).toBe(true)
    for (const { name, src } of dirs) {
      const imports = await importsOf(src)
      const violations = imports.filter(
        (i) =>
          i.specifier === '@vzn/vx/src' ||
          i.specifier.startsWith('@vzn/vx/src/') ||
          intoCore(src, i),
      )
      allViolations.push(...violations.map((v) => `${name}/src/${v.file} → ${v.specifier}`))
    }
    expect(allViolations).toEqual([])
  })

  it('the plugin examples import vx only via the bare @vzn/vx specifier', async () => {
    // They are what a plugin author copies, so they hold to the public API.
    const examples = path.join(PRIVATE_DIR, 'vx-plugin-examples')
    const dirs = (
      await Array.fromAsync(new Bun.Glob('*').scan({ cwd: examples, onlyFiles: false }))
    )
      .filter((d) => d !== 'node_modules' && !d.includes('.'))
      .sort()
    expect(dirs).toContain('fingerprint')
    const violations: string[] = []
    for (const dir of dirs)
      for (const i of await importsOf(path.join(examples, dir))) {
        const outside =
          i.specifier.startsWith('.') &&
          !path
            .resolve(examples, dir, path.dirname(i.file), i.specifier)
            .startsWith(examples + path.sep)
        if ((i.specifier.startsWith('@vzn/') && i.specifier !== '@vzn/vx') || outside)
          violations.push(`${dir}/${i.file} → ${i.specifier}`)
      }
    expect(violations).toEqual([])
  })

  it('core (src/**) never imports a sibling @vzn/vx-* package or packages/*', async () => {
    const imports = await importsOf(CORE_SRC)
    const violations = imports.filter(
      (i) =>
        (i.specifier.startsWith('@vzn/vx-') && i.specifier !== '@vzn/vx') ||
        i.specifier.includes('packages/'),
    )
    expect(violations.map((v) => `${v.file} → ${v.specifier}`)).toEqual([])
  })

  it('core ships no plugin: src/plugins does not exist', () => {
    expect(existsSync(path.join(CORE_SRC, 'plugins'))).toBe(false)
  })

  it('keeps the packages dir present (guards the scan)', () => {
    expect(existsSync(PACKAGES_DIR)).toBe(true)
  })

  it('pins the public runtime export set of src/index.ts', async () => {
    const mod = (await import('../src/index.js')) as Record<string, unknown>
    const actual = Object.keys(mod).sort()
    const expected = [
      'Cache',
      // Widened 2026-11-06: a remote layer that checks its bytes (vx-reapi's
      // digest) refuses them with it, so the re-run's save repairs the key.
      'CorruptArtifactError',
      'LOG_WIRE_VERSION',
      // LayeredCache left (0.0.637): core builds every layer; a plugin returns the remote.
      'PERSISTENT_TODO',
      // Widened 2026-10-23: `@vzn/vx-dte` checks a worker size's platform
      // and defaults it to the host (exec.platforms).
      'PLATFORMS',
      'PLUGIN_HOOKS',
      // Widened 2026-10-14: package discovery left core for `@vzn/vx-migrate`,
      // which names each member's existing config by the loader's names.
      'PROJECT_CONFIG_FILENAMES',
      'TELEMETRY_SCHEMA_VERSION',
      'TaskLogBuffer',
      'UserError',
      'VERSION',
      'applyMigration',
      'branchCacheScope',
      'clearsDir',
      'criticalPath',
      'currentBranch',
      'definePlugin',
      'defineProject',
      'defineWorkspace',
      'executorFallback',
      'exitSignal',
      'findWorkspaceRoot',
      // Widened 2026-12-26: a worker asks its checkout's disk for the time, whose
      // clock dates the files `writtenMs` tells of.
      'fsClockNow',
      // Widened 2026-12-24: `@vzn/vx-migrate` says a full disk in core's one line.
      'fsRefusal',
      // Widened 2026-12-05: vx-migrate writes no `!` beside a glob it cancels,
      // asking vx lock's own rule.
      'globTakenBack',
      'hostPlatform',
      'isCacheHit',
      // Widened 2026-09-23 (item 667): `@vzn/vx-reapi` maps declared output
      // globs to literal REAPI paths, and its own wildcard class read the
      // route directory `app/[id]` as a class — requesting all of `app`.
      'isLiteralPattern',
      'isPassStatus',
      // Widened 2026-10-17: a plugin tells a missing `ctx.secret` from a fault.
      'isSecretUnavailable',
      // Widened 2026-10-26: `@vzn/vx-migrate` maps over `vx init`'s untouched starter.
      'isStarterConfig',
      'isUserError',
      // Widened 2026-11-23: @vzn/vx-lockfile names where a package.json stops parsing.
      'jsonErrorAt',
      'loadProjectConfig',
      'loadResolvedProjects',
      // 2026-10-29: run history reaches a plugin as rows, never as a handle on cache.db.
      'localHistory',
      'lockfileClaim',
      'machineMemoryBytes',
      'machineParallelism',
      // Widened 2026-10-24: `@vzn/vx-history` finds its merge-base
      // in a one-commit checkout the way `--affected` does.
      'mergeBaseWith',
      // Widened 2026-11-23: `@vzn/vx-dte`'s worker checks the outputs where
      // they were written, by core's rule.
      'missingOutputs',
      'normalizeGlob',
      // Widened 2026-09-20 (item 445): `@vzn/vx-migrate` asks the same
      // "do these two output globs provably overlap?" question at
      // migration time, and asked it with a COPY of core's function. The
      // copy missed items 441 and 442, so the migration reported clean on
      // configs core then refused to load. One rule, one place.
      // Widened 2026-11-28: a tracked file is no folder, which
      // `outputsOverlap` now reads a literal as.
      'outputCovers',
      // Widened 2026-10-25: a DTE worker walks only the trees a task's
      // outputs reach, as core's save does.
      'outputDirPrefixes',
      // Widened 2026-12-05: vx-migrate's sibling outputs, before globTakenBack.
      'outputTakenBack',
      // Widened 2026-11-24: the worker says why outputs matched nothing,
      // from its disk, which the orchestrator's lacks.
      'outputsMissingFacts',
      'outputsOverlap',
      'planRun',
      'prepareRun',
      // Widened 2026-12-24: a worker loads no projects, so its run tells it which
      // folders hold one.
      'projectFoldersOf',
      'pruneOrphanPersistentNotes',
      'quoteTsLiteral',
      'reachDigests',
      // Widened 2026-12-22: a worker says which folder a wildcard output
      // left out, in core's words.
      'reachedFolders',
      // Stream F: a plugin factory refuses a misspelt option, as core
      // refuses an unknown config field.
      'refuseUnknownOptions',
      // Widened 2026-10-16: `@vzn/vx-reapi` writes a remote action's outputs
      // through core's restore gate, so both refuse the same names.
      'restorableOutput',
      'run',
      // Widened 2026-12-20: the sandbox left core for @vzn/vx-sandbox (M),
      // which runs on core's internals it reaches through this one object.
      'sandboxHost',
      // Widened 2026-10-28: `@vzn/vx-dte`'s github() refuses to hand a
      // worker, as a shown dispatch input, a value core would mask.
      'secretNamed',
      'splitTaskId',
      // Widened 2026-10-23: a plugin reading history reads only the rows
      // of each task as it is now (M: a changed command is a new task).
      'taskDefinitions',
      // Widened 2026-10-14: the scripts mapper left core and leaves out a
      // script whose name no task may carry, by the schema's own rule.
      'taskNameProblem',
      // Widened 2026-10-15: plugins draw output with core's components, so
      // every surface shares one look (M: logs are designed like UI).
      'ui',
      'wholeTreeOf',
      // Widened (X-112): `@vzn/vx-reapi` and the executor example joined the
      // args after `--` on their own, and lost them where the local
      // executor kept them (a trailing comment).
      'withForwardArgs',
      // A distributed executor's worker runs a task as the local floor
      // would: sandbox, capture, probes and package manager of its machine.
      'workerRuntime',
      // Widened 2026-12-22: a worker starts from the committed outputs the
      // key folds (`ExecuteRequest.committedOutputs`).
      'writeIndexBlobs',
      // Widened 2026-12-23: a worker asks what a retry may keep by core's own
      // answer to when a file's content was written, as `clearsDir` above.
      'writtenMs',
    ]
    expect(actual).toEqual(expected)
  })

  // The schema entry a generated `vx.config.ts` type-imports: through the
  // exports map (a user's `tsc`) it is `src/config.ts` and no more. The
  // compiled binary serves the same module itself (scripts/check-binary.ts).
  it('@vzn/vx/config is the schema module through the map', async () => {
    const schema = await import('../src/config.js')
    const viaMap = await import('@vzn/vx/config')
    expect(Object.keys(viaMap).sort()).toEqual(Object.keys(schema).sort())
    expect(viaMap.defineProject).toBe(schema.defineProject)
  })

  // A `tsc` on `moduleResolution: node` (node10: a NestJS app, any CommonJS
  // project) reads no exports map, so the generated `import type … from
  // '@vzn/vx/config'` failed its build with TS2307. `typesVersions` is the
  // map that resolution reads.
  it('@vzn/vx/config resolves for a tsc that reads no exports map', async () => {
    const pkg = (await Bun.file(path.join(PACKAGES_DIR, 'vx', 'package.json')).json()) as {
      exports: Record<string, { types: string }>
      typesVersions?: Record<string, Record<string, string[]>>
    }
    expect(pkg.typesVersions?.['*']?.['config']).toEqual([pkg.exports['./config']!.types])
  })

  it('every package oxfmt config ignores the names the sandbox masks', async () => {
    const masked = ['.mcp.json', '.vscode', '.idea', '.claude']
    const configs = [path.join(PACKAGES_DIR, '..', '.oxfmtrc.json')]
    const glob = new Bun.Glob('*/.oxfmtrc.json')
    for await (const rel of glob.scan({ cwd: PACKAGES_DIR, dot: true })) {
      configs.push(path.join(PACKAGES_DIR, rel))
    }
    expect(configs.length).toBeGreaterThan(5)
    const lacking: string[] = []
    for (const file of configs) {
      const cfg = JSON.parse(await Bun.file(file).text()) as { ignorePatterns?: string[] }
      const ignored = cfg.ignorePatterns ?? []
      for (const name of masked) {
        if (!ignored.includes(name))
          lacking.push(`${path.relative(PACKAGES_DIR, file)} lacks ${name}`)
      }
    }
    expect(lacking).toEqual([])
  })

  // Rule 6: the runtime floor. Every package declares `engines.bun`, and a
  // package that ALSO enforces a floor in code (core's
  // `util/bun-version.ts`, `@vzn/vx-reapi`'s `wire.ts`) may require a newer
  // Bun than it declares but never an older one — a constant below its own
  // manifest is a promise the package does not keep. They are equal today,
  // and equal for different reasons: core's floor is the answers an older
  // Bun gets WRONG — item 366 measured three, and `bun-version.ts` names
  // them — while the plugin's is an http2 client that hangs on its chunked
  // uploads. Nothing requires them to move together, so this holds the
  // relation, not the value (item 368).
  it('every package declares engines.bun, and no code floor sits below it', async () => {
    // Lexicographic, not component-wise: a floor of 2.0.0 against an engines
    // of 1.9.0 is NEWER, and a `some(n < e)` over the parts calls it older on
    // the minor. Proven below before it is used.
    const lessThan = (a: readonly number[], b: readonly number[]): boolean => {
      for (let i = 0; i < 3; i += 1) {
        if (a[i] !== b[i]) return (a[i] as number) < (b[i] as number)
      }
      return false
    }
    expect([
      lessThan([1, 3, 11], [1, 4, 0]),
      lessThan([2, 0, 0], [1, 9, 0]),
      lessThan([1, 4, 0], [1, 4, 0]),
      lessThan([1, 4, 1], [1, 4, 0]),
    ]).toEqual([true, false, false, false])
    const parse = (range: string): number[] => {
      const m = /^>=\s*(\d+)\.(\d+)(?:\.(\d+))?$/.exec(range)
      expect({ range, understood: m !== null }).toEqual({ range, understood: true })
      return [Number(m![1]), Number(m![2]), Number(m![3] ?? 0)]
    }
    const declared = new Map<string, number[]>()
    const glob = new Bun.Glob('*/package.json')
    for await (const rel of glob.scan({ cwd: PACKAGES_DIR })) {
      const pkg = JSON.parse(await Bun.file(path.join(PACKAGES_DIR, rel)).text()) as {
        name: string
        engines?: { bun?: string }
      }
      const range = pkg.engines?.bun
      expect({ pkg: pkg.name, declaresBun: range !== undefined }).toEqual({
        pkg: pkg.name,
        declaresBun: true,
      })
      declared.set(rel.split('/')[0] as string, parse(range as string))
    }
    expect(declared.size).toBeGreaterThan(8)

    const below: string[] = []
    const src = new Bun.Glob('*/src/**/*.ts')
    for await (const rel of src.scan({ cwd: PACKAGES_DIR })) {
      const text = await Bun.file(path.join(PACKAGES_DIR, rel)).text()
      const m = /MIN_BUN = \[(\d+), (\d+), (\d+)\]/.exec(text)
      if (m === null) continue
      const dir = rel.split('/')[0] as string
      const floor = [Number(m[1]), Number(m[2]), Number(m[3])]
      const engines = declared.get(dir) as number[]
      if (lessThan(floor, engines)) {
        below.push(`${rel}: MIN_BUN ${floor.join('.')} < engines ${engines.join('.')}`)
      }
    }
    expect(below).toEqual([])
  })
})

// Rule 3 pins the RUNTIME export set, which types are not — so the façade
// could name a function and withhold the type it returns, and did: `run` and
// `prepareRun` both had theirs, `planRun` did not, while docs/cli.md
// § Programmatic API listed all three as the surface an embedder builds on
// (item 387, 2026-09-19). Discovered from the façade rather than listed: the
// next engine function re-exported here is held to the same rule without an
// edit.
describe('the programmatic surface names every type it returns', () => {
  it('each engine function re-exported from src/index.ts exports its result type', async () => {
    const facade = await Bun.file(path.join(CORE_SRC, 'index.ts')).text()
    const fns = [...facade.matchAll(/^export \{([^}]+)\} from '\.\/orchestrator\/index\.js'$/gm)]
      .flatMap((m) => m[1]!.split(',').map((s) => s.trim()))
      .filter((s) => s !== '' && !s.startsWith('type '))
    expect(fns).toContain('planRun')

    let orchestrator = ''
    const files = new Bun.Glob('*.ts')
    for await (const rel of files.scan({ cwd: path.join(CORE_SRC, 'orchestrator') })) {
      orchestrator += await Bun.file(path.join(CORE_SRC, 'orchestrator', rel)).text()
    }
    // Both spellings the façade uses: a whole `export type { … }` clause and
    // a `type X` member inside a value `export { … }`. Reading only the first
    // reported `collectInfo → InfoFacts` missing when the line right above
    // exports it — a naive selector passes by claiming a gap as readily as by
    // missing one.
    const exportedTypes = new Set(
      [...facade.matchAll(/^export (type )?\{([^}]+)\} from/gms)].flatMap((m) =>
        m[2]!
          .split(',')
          .map((s) => s.trim())
          .filter((s) => m[1] !== undefined || s.startsWith('type '))
          .map((s) => s.replace(/^type\s+/, '').split(/\s+as\s+/)[0]!),
      ),
    )
    // A built-in needs no export; only a type core declares can be withheld.
    const BUILTIN = new Set([
      'Map',
      'Set',
      'Array',
      'Promise',
      'void',
      'string',
      'number',
      'boolean',
    ])
    const missing: string[] = []
    const checked: string[] = []
    for (const fn of fns) {
      const decl = new RegExp(
        String.raw`export async function ${fn}\b[\s\S]*?\): Promise<([A-Za-z]+)`,
      ).exec(orchestrator)
      if (decl === null) continue
      checked.push(fn)
      const type = decl[1]!
      if (!BUILTIN.has(type) && !exportedTypes.has(type)) missing.push(`${fn} → ${type}`)
    }
    // The rule reaches every async engine function on the façade, not a list
    // of three: these are the ones docs/cli.md names, and the check must have
    // found them for `missing` to mean anything.
    for (const fn of ['run', 'planRun', 'prepareRun']) expect(checked).toContain(fn)
    expect(missing).toEqual([])
  })
})

// turbo() writes a task's `!CI` only where vx would pass CI anyway.
it("vx-migrate knows which of Turbo's builtins vx gives every task", async () => {
  const { ESSENTIAL_ENV } = await import('../src/util/index.js')
  const reads = (await import(
    path.join(PACKAGES_DIR, 'vx-migrate', 'src', 'turbo', 'turbo-reads.ts')
  )) as { VX_ALWAYS_PASSED: string[]; TURBO_BUILTIN_PASS_THROUGH: string[] }
  const turbos = (n: string) =>
    reads.TURBO_BUILTIN_PASS_THROUGH.some((p) => new Bun.Glob(p).match(n))
  const both = ESSENTIAL_ENV.filter((n) => n !== 'PATH' && turbos(n))
  expect([...reads.VX_ALWAYS_PASSED].sort()).toEqual(both.sort())
})

// Core passes every task the machine's own homes; vx-dte must leave each to
// the worker, or a tool looks there for a folder of the job's machine.
it("vx-dte leaves a worker each of core's machine paths", async () => {
  const { ESSENTIAL_ENV } = await import('../src/util/index.js')
  const { HOST_ENV } = (await import(path.join(PACKAGES_DIR, 'vx-dte', 'src', 'messages.ts'))) as {
    HOST_ENV: string[]
  }
  const settings = ['PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'COLORTERM', 'FORCE_COLOR']
  const said = [...settings, 'NO_COLOR', 'CI', 'NODE_OPTIONS']
  expect(ESSENTIAL_ENV.filter((n) => !said.includes(n)).sort()).toEqual([...HOST_ENV].sort())
})
