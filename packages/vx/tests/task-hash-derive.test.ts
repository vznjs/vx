// Direct tests for `computeTaskHash` — the function that derives EVERY cache
// key vx produces. `tests/task-hash.test.ts` covers only `computeGroupHash`;
// the derivation itself was reachable only through end-to-end orchestrator
// runs, which exercise it but pin none of its contracts.
//
// Why that matters here specifically: a wrong key is this project's worst
// failure class. It does not throw, it does not fail a run, it silently
// replays a stale artifact and reports `up-to-date` — the decision log records
// eight separate stale-hit defects, and every one of them routes through this
// function. So the assertions below are deliberately split into two kinds, and
// both directions are load-bearing:
//
//   SENSITIVITY — an input changed, so the key MUST move. Missing sensitivity
//   is a stale hit: vx serves yesterday's bytes for today's source.
//
//   STABILITY — something changed that provably cannot affect a task's output,
//   so the key MUST NOT move. Missing stability is a cache that never hits,
//   which is a performance bug that reads as "caching doesn't work".
//
// Several of these encode decisions the log says would cost a CACHE_VERSION
// bump to reverse. Those are marked; they exist so a future refactor has to
// argue with a failing test rather than silently changing what a key means.

import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test'
import { Cache, GitFilesCache } from '../src/cache/index.js'
import type { CacheLayer } from '../src/cache/index.js'
import { computeGroupKey, computeTaskHash } from '../src/orchestrator/task-hash.js'
import type { TaskInputComponent } from '../src/cache/index.js'
import { createHashCache } from '../src/orchestrator/task-hash.js'
import type { TaskConfig } from '../src/config.js'
import type { TaskNode, TaskOutcome } from '../src/graph/index.js'
import { forgetEnvMatches, relPosix } from '../src/util/index.js'
import { VERSION } from '../src/version.js'

// The fixture creates a real SQLite cache; under full-suite load the default
// 5s hook budget is tight. File-scoped, matching tests/inputs.test.ts.
setDefaultTimeout(30_000)

let root: string
let cache: Cache

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'vx-taskhash-'))
  await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'pkg' }))
  // vx defers to git for the input file set, so any task declaring a non-empty
  // glob needs a real work tree — without one, `resolveFiles` raises a
  // UserError rather than degrading.
  Bun.spawnSync(['git', 'init', '-q'], { cwd: root })
  cache = new Cache(path.join(root, '.vx-cache'))
})

afterAll(async () => {
  cache.close()
  await rm(root, { recursive: true, force: true })
})

/**
 * A task with NO file inputs. `resolveFiles` returns early on an empty
 * positive-glob list, so this path never spawns git — which keeps the
 * derivation contracts below hermetic and fast. The file-input contracts that
 * genuinely need git live in their own block at the bottom.
 */
function node(over: Partial<TaskNode> = {}, cfgOver: Partial<TaskConfig> = {}): TaskNode {
  const config: TaskConfig = {
    exec: { command: 'build' },
    inputs: { files: [] },
    outputs: { files: [] },
    cache: true,
    ...cfgOver,
  }
  return {
    id: 'pkg#build',
    projectName: 'pkg',
    projectDir: root,
    taskName: 'build',
    config,
    deps: [],
    requested: false,
    ...over,
  }
}

function outcome(id: string, hash: string): TaskOutcome {
  const [projectName, taskName] = id.split('#') as [string, string]
  return {
    node: {
      id,
      projectName,
      projectDir: root,
      taskName,
      config: { exec: { command: 'noop' } },
      deps: [],
      requested: false,
    },
    status: 'success',
    exitCode: 0,
    durationMs: 0,
    hash,
  }
}

interface KeyArgs {
  node?: TaskNode
  upstream?: TaskOutcome[]
  forwardArgs?: readonly string[]
  cache?: CacheLayer
  hashCache?: ReturnType<typeof createHashCache>
  captureInto?: TaskInputComponent[]
}

async function key(a: KeyArgs = {}): Promise<string> {
  return await computeTaskHash({
    node: a.node ?? node(),
    upstream: a.upstream ?? [],
    workspaceRoot: root,
    cache: a.cache ?? cache,
    nestedProjectDirs: [],
    ...(a.forwardArgs !== undefined ? { forwardArgs: a.forwardArgs } : {}),
    ...(a.hashCache !== undefined ? { hashCache: a.hashCache } : {}),
    ...(a.captureInto !== undefined ? { captureInto: a.captureInto } : {}),
  })
}

describe('computeTaskHash — determinism', () => {
  it('is a pure function of its inputs: same inputs, same key', async () => {
    // The floor everything else stands on. If this ever flakes, no other
    // assertion in this file means anything.
    expect(await key()).toBe(await key())
  })

  it('a different task id yields a different key', async () => {
    // Two tasks with byte-identical config must not share an artifact — they
    // run different commands' worth of work under the same project.
    const a = await key({ node: node({ id: 'pkg#build' }) })
    const b = await key({ node: node({ id: 'pkg#test' }) })
    expect(a).not.toBe(b)
  })
})

describe('computeTaskHash — what the config contributes', () => {
  it('the command folds in', async () => {
    const a = await key({ node: node({}, { exec: { command: 'build' } }) })
    const b = await key({ node: node({}, { exec: { command: 'build --prod' } }) })
    expect(a).not.toBe(b)
  })

  it('a define named __proto__ folds in, in a map whose keys need sorting', async () => {
    // The sorted copy assigned `out['__proto__'] = 'a'`, which sets no
    // property: the value left the key and a change to it hit stale.
    const at = (v: string) =>
      key({
        node: node(
          {},
          { exec: { command: 'build', env: { define: { ['__proto__']: v, A: '1' } } } },
        ),
      })
    expect(await at('a')).not.toBe(await at('b'))
  })

  // The task sees define's value over the host's, so a host value under the
  // same name keyed nothing it reads: every change to it was a miss.
  it("an inputs.env name define sets keys define's value, not the host's", async () => {
    const at = async (host: string | undefined, fixed = 'fixed') => {
      const before = process.env['VX_T_DEF']
      if (host === undefined) delete process.env['VX_T_DEF']
      else process.env['VX_T_DEF'] = host
      // Each run matches a pattern afresh.
      forgetEnvMatches()
      try {
        return await key({
          node: node(
            {},
            {
              exec: { command: 'build', env: { define: { VX_T_DEF: fixed } } },
              inputs: { files: [], env: ['VX_T_*'] },
            },
          ),
        })
      } finally {
        if (before === undefined) delete process.env['VX_T_DEF']
        else process.env['VX_T_DEF'] = before
      }
    }
    expect(await at('1')).toBe(await at('2'))
    // The wildcard finds the name only when the host has it: still one key.
    expect(await at('1')).toBe(await at(undefined))
    expect(await at('1')).not.toBe(await at('1', 'other'))
  })

  it('STABILITY: exec.remote does NOT move the key', async () => {
    // Placement, not content. `exec.remote: false` says "run this task on
    // this machine" — it never reaches the task's output, and the whole
    // contract of a remote executor is that the same command over the same
    // inputs produces the same bytes wherever it runs. A key that moved when
    // placement changed would split a laptop from a worker pool over nothing
    // and gut the remote hit rate.
    const plain = await key({ node: node({}, { exec: { command: 'build' } }) })
    const pinned = await key({ node: node({}, { exec: { command: 'build', remote: false } }) })
    const shipped = await key({ node: node({}, { exec: { command: 'build', remote: true } }) })
    const only = await key({ node: node({}, { exec: { command: 'build', remote: 'only' } }) })
    expect(pinned).toBe(plain)
    expect(shipped).toBe(plain)
    // 'only' too: whether install ran on a worker or nooped locally is
    // placement, and a key that moved with it would fork the cache between
    // a laptop and its own CI.
    expect(only).toBe(plain)
  })

  it('STABILITY: exec.worker does NOT move the key', async () => {
    // Which worker type runs a task is placement, as exec.remote is.
    const plain = await key({ node: node({}, { exec: { command: 'build' } }) })
    const typed = await key({ node: node({}, { exec: { command: 'build', worker: 'ubuntu' } }) })
    const both = await key({
      node: node({}, { exec: { command: 'build', worker: 'ubuntu', remote: true } }),
    })
    expect([typed, both]).toEqual([plain, plain])
    const other = await key({ node: node({}, { exec: { command: 'test', worker: 'ubuntu' } }) })
    expect(other).not.toBe(plain)
  })

  it('STABILITY: stripping remote leaves the REST of exec folded', async () => {
    // The control for the strip: `hashableConfig` rebuilds `exec` without
    // `remote`, so a bug that dropped a sibling field with it would make two
    // genuinely different tasks share a key. This fails if the strip is too
    // wide.
    const a = await key({
      node: node({}, { exec: { command: 'build', remote: false, timeout: '5s' } }),
    })
    const b = await key({
      node: node({}, { exec: { command: 'build', remote: false, timeout: '9s' } }),
    })
    expect(b).not.toBe(a)
  })

  // The law behind the two rows above, over the whole field list instead of
  // the one sibling someone thought to name. `timeout` was that sibling, so a
  // projection rewritten as a whitelist could have dropped `sandbox`,
  // `persistent` or `env` with `remote` and nothing would have moved — two
  // genuinely different tasks sharing a key, which is the stale hit this file
  // exists to stop. Both lists are READ: the fields from `config-schema.ts`,
  // the strip from `hashableConfig`'s own destructuring, so a second stripped
  // field arrives here as a failure rather than as silence.
  it('every exec and task field but the stripped ones moves the key', async () => {
    const src = path.resolve(import.meta.dir, '..', 'src')
    const schema = readFileSync(path.join(src, 'workspace', 'config-schema.ts'), 'utf8')
    const taskHash = readFileSync(path.join(src, 'orchestrator', 'task-hash.ts'), 'utf8')
    const fieldsOf = (name: string): string[] =>
      [
        ...(
          new RegExp(`const ${name} = new Set\\(\\[([^\\]]*)\\]`).exec(schema)?.[1] ?? ''
        ).matchAll(/'([^']+)'/g),
      ]
        .map((m) => m[1]!)
        .sort()
    const stripped = [
      ...(/const \{([^}]*?)\.\.\.\w+\s*\} = cfg\.exec/.exec(taskHash)?.[1] ?? '').matchAll(
        /(\w+): _\w+/g,
      ),
    ].map((m) => m[1]!)
    // A projection that stops destructuring (a whitelist rebuild, say) reads
    // as "nothing is stripped" here, and the `remote` row then fails — the
    // safe direction for a selector that misses.
    expect(stripped.length).toBeGreaterThan(0)

    const execValues: Record<string, unknown> = {
      command: 'other',
      env: { passThrough: ['FOO'] },
      timeout: '5s',
      retries: 2,
      persistent: { readyWhen: 'ready' },
      interactive: true,
      remote: true,
      sandbox: {},
      platforms: ['linux-x64'],
      worker: 'ubuntu',
      allowFailures: ['*'],
    }
    const taskValues: Record<string, unknown> = {
      description: 'what it does',
      exec: { command: 'other' },
      dependsOn: ['^build'],
      inputs: { files: ['nope/**'] },
      outputs: { files: ['dist/**'] },
      cache: false,
    }
    // A field added to either set without a value here fails on this line,
    // which is what makes the two loops below a claim about the whole list.
    expect(Object.keys(execValues).sort()).toEqual(fieldsOf('EXEC_FIELDS'))
    expect(Object.keys(taskValues).sort()).toEqual(fieldsOf('TASK_FIELDS'))

    // Both arms of `hashableConfig` are driven, because the projection only
    // RUNS when `remote` is declared — the fast path returns the config
    // untouched. A first draft compared plain configs only, and a mutation
    // that deleted `sandbox` inside the projection passed: every variant it
    // built took the fast path. So each field is varied twice, once beside a
    // declared `remote` and once without.
    const moved: Record<string, boolean> = {}
    const want: Record<string, boolean> = {}
    for (const remote of [undefined, false] as const) {
      const arm = remote === undefined ? 'plain' : 'remote-declared'
      const baseExec = { command: 'build', ...(remote === undefined ? {} : { remote }) }
      const armBase = await key({ node: node({}, { exec: baseExec } as Partial<TaskConfig>) })
      for (const [field, value] of Object.entries(execValues)) {
        if (field in baseExec && stripped.includes(field)) continue
        const cfg = { exec: { ...baseExec, [field]: value } } as unknown as Partial<TaskConfig>
        moved[`${arm}:exec.${field}`] = (await key({ node: node({}, cfg) })) !== armBase
        want[`${arm}:exec.${field}`] = !stripped.includes(field)
      }
      for (const [field, value] of Object.entries(taskValues)) {
        if (field === 'exec') continue
        const cfg = { exec: baseExec, [field]: value } as unknown as Partial<TaskConfig>
        moved[`${arm}:${field}`] = (await key({ node: node({}, cfg) })) !== armBase
        want[`${arm}:${field}`] = true
      }
      const other = { exec: { ...baseExec, command: 'other' } } as unknown as Partial<TaskConfig>
      moved[`${arm}:exec.command`] = (await key({ node: node({}, other) })) !== armBase
      want[`${arm}:exec.command`] = true
    }
    expect(moved).toEqual(want)
  })

  // The top-level row above holds a whole `sandbox: {}` or `inputs` to one
  // value: a projection that dropped a grant or `inputs.runtime` passed it.
  it('every nested field of exec, inputs, outputs and the sandbox moves the key', async () => {
    const schema = readFileSync(
      path.resolve(import.meta.dir, '..', 'src', 'workspace', 'config-schema.ts'),
      'utf8',
    )
    const fieldsOf = (name: string): string[] => {
      const body = new RegExp(`const ${name} = new Set(?:<string>)?\\(\\[([^\\]]*)\\]`).exec(
        schema,
      )?.[1]
      const spread = [...(body ?? '').matchAll(/\.\.\.(\w+)/g)].flatMap((m) =>
        [
          ...(new RegExp(`const ${m[1]} = \\[([^\\]]*)\\]`).exec(schema)?.[1] ?? '').matchAll(
            /'([^']+)'/g,
          ),
        ].map((q) => q[1]!),
      )
      return [...[...(body ?? '').matchAll(/'([^']+)'/g)].map((m) => m[1]!), ...spread].sort()
    }
    const nested: Record<string, [section: string, values: Record<string, unknown>]> = {
      ENV_FIELDS: ['exec.env', { passThrough: ['FOO'], define: { FOO: '1' }, secret: ['FOO'] }],
      PERSISTENT_FIELDS: ['exec.persistent', { readyWhen: 'up' }],
      INPUT_FIELDS: [
        'inputs',
        {
          files: ['nope/**'],
          workspaceFiles: ['nope/**'],
          env: ['FOO'],
          tasks: ['^build'],
          runtime: ['echo a'],
          workspaceRuntime: ['echo a'],
          external: ['x'],
          stability: { severity: 'error' },
        },
      ],
      INPUT_STABILITY_FIELDS: ['inputs.stability', { strategy: 'mutable', severity: 'error' }],
      OUTPUT_FIELDS: ['outputs', { files: ['dist/**'], workspaceFiles: ['out/**'], clean: false }],
      SANDBOX_FIELDS: [
        'exec.sandbox',
        {
          allow: { pty: true },
          deny: { network: ['example.com'] },
          ignore: { read: ['/x'] },
          weakerWhenNested: true,
          weakerNetworkIsolation: true,
          hermetic: true,
        },
      ],
      GRANT_FIELDS: [
        'exec.sandbox.allow',
        {
          read: ['/x'],
          write: ['/x'],
          systemInfo: ['hw.ncpu'],
          machLookup: ['com.x'],
          machRegister: ['org.x.*'],
          pty: true,
          gitConfig: true,
          localBinding: true,
          network: true,
          unixSockets: true,
          writeRoot: true,
        },
      ],
      DENY_FIELDS: ['exec.sandbox.deny', { network: ['example.com'] }],
      IGNORE_FIELDS: [
        'exec.sandbox.ignore',
        {
          read: ['/x'],
          write: ['/x'],
          systemInfo: ['hw.ncpu'],
          network: ['example.com'],
          machLookup: ['com.x'],
          operations: ['iokit-open*'],
        },
      ],
    }
    for (const [set, [, values]] of Object.entries(nested)) {
      expect([set, Object.keys(values).sort()]).toEqual([set, fieldsOf(set)])
    }

    const set = (obj: Record<string, unknown>, at: string, value: unknown): void => {
      const parts = at.split('.')
      let o = obj
      for (const p of parts.slice(0, -1)) o = (o[p] ??= {}) as Record<string, unknown>
      o[parts.at(-1)!] = value
    }
    const moved: Record<string, boolean> = {}
    for (const remote of [undefined, false] as const) {
      const base = (): Record<string, unknown> => ({
        exec: { command: 'build', ...(remote === undefined ? {} : { remote }) },
        inputs: { files: [] },
        outputs: { files: [] },
      })
      for (const [section, values] of Object.values(nested)) {
        // The section is there, empty, on both sides: only the field differs.
        const bare = base()
        const held = section
          .split('.')
          .reduce<unknown>((o, p) => (o as Record<string, unknown> | undefined)?.[p], bare)
        set(bare, section, held ?? {})
        const armBase = await key({ node: node({}, bare as Partial<TaskConfig>) })
        for (const [field, value] of Object.entries(values)) {
          const cfg = structuredClone(bare)
          set(cfg, `${section}.${field}`, value)
          const k = await key({ node: node({}, cfg as Partial<TaskConfig>) })
          moved[`${remote === undefined ? 'plain' : 'remote'}:${section}.${field}`] = k !== armBase
        }
      }
    }
    expect(Object.entries(moved).filter(([, m]) => !m)).toEqual([])
  })

  it('SENSITIVITY: exec.timeout DOES move the key — distinct by design', async () => {
    // The anti-drift pin for the neighbouring decision. `timeout` and
    // `retries` sit right beside `remote` in the same object and are NOT
    // stripped: the log states that retro-stripping them would change every
    // affected key and therefore require a CACHE_VERSION bump, so it was
    // deliberately left out of scope. Someone who reads the `remote` strip
    // and reasonably concludes "these are all scheduling hints, strip them
    // too" has to fail this test first.
    const a = await key({ node: node({}, { exec: { command: 'build' } }) })
    const b = await key({ node: node({}, { exec: { command: 'build', timeout: '5s' } }) })
    expect(b).not.toBe(a)
  })

  it('SENSITIVITY: exec.retries DOES move the key — distinct by design', async () => {
    const a = await key({ node: node({}, { exec: { command: 'build' } }) })
    const b = await key({ node: node({}, { exec: { command: 'build', retries: 2 } }) })
    expect(b).not.toBe(a)
  })

  it('a declared input glob folds in even when it resolves to nothing', async () => {
    // Resolved-config hashing: the DECLARATION participates, not only what it
    // matched. So narrowing `files` from `['src/**']` to `[]` is a key change
    // even in a project with no `src/` — which is what stops a user's
    // narrowing edit from silently reusing the broader run's artifact.
    const wide = await key({
      node: node({}, { inputs: { files: ['nope/**'] }, outputs: { files: [] }, cache: true }),
    })
    const narrow = await key({
      node: node({}, { inputs: { files: [] }, outputs: { files: [] }, cache: true }),
    })
    expect(wide).not.toBe(narrow)
  })
})

describe("computeTaskHash — the workspace's outputs.clean", () => {
  // A task without its own `outputs.clean` takes the workspace's, and
  // `false` saves whatever the outputs held, a leftover included: a key
  // that did not see it hit that entry after the workspace turned the
  // clean back on.
  const ws = (clean: boolean | undefined) => createHashCache(undefined, clean)

  it('false folds in, as the task declaring it would', async () => {
    const off = await key({ hashCache: ws(false) })
    expect(off).not.toBe(await key({ hashCache: ws(undefined) }))
    const own = node({}, { outputs: { files: [], clean: false } })
    expect(off).toBe(await key({ node: own, hashCache: ws(undefined) }))
  })

  it('true or unset keeps the key a workspace without it derives', async () => {
    expect(await key({ hashCache: ws(true) })).toBe(await key())
    expect(await key({ hashCache: ws(undefined) })).toBe(await key())
  })

  it("a task's own value wins, and a task with no outputs has nothing to clean", async () => {
    const own = node({}, { outputs: { files: [], clean: true } })
    expect(await key({ node: own, hashCache: ws(false) })).toBe(await key({ node: own }))
    const bare = node()
    delete bare.config.outputs
    expect(await key({ node: bare, hashCache: ws(false) })).toBe(await key({ node: bare }))
  })
})

describe('computeTaskHash — the inputs.stability.strategy a task runs under', () => {
  // The strategy decides which saves are kept: `'unchecked'` keeps one
  // whose input moved under the command. A task's own field was folded
  // (it is config), the workspace's and the variable's were not, so an
  // entry kept unchecked was hit after the check was back on.
  type Strategy = 'immutable' | 'mutable' | 'unchecked'
  const ws = (run?: Strategy, workspace?: Strategy) =>
    createHashCache(undefined, undefined, { run, workspace })
  const own = (strategy: Strategy) => node({}, { inputs: { files: [], stability: { strategy } } })

  it("the workspace's or the variable's folds in, as the task declaring it would", async () => {
    for (const s of ['unchecked', 'mutable'] as const) {
      const declared = await key({ node: own(s), hashCache: ws() })
      expect(await key({ hashCache: ws(undefined, s) })).toBe(declared)
      expect(await key({ hashCache: ws(s) })).toBe(declared)
      expect(declared).not.toBe(await key())
    }
  })

  it("'immutable' or unset keeps the key a workspace without it derives", async () => {
    expect(await key({ hashCache: ws(undefined, 'immutable') })).toBe(await key())
    expect(await key({ hashCache: ws('immutable') })).toBe(await key())
    expect(await key({ hashCache: ws() })).toBe(await key())
  })

  it("a task's own beats the workspace's; the variable beats both", async () => {
    const checked = own('immutable')
    expect(await key({ node: checked, hashCache: ws(undefined, 'unchecked') })).toBe(
      await key({ node: checked }),
    )
    expect(await key({ node: checked, hashCache: ws('unchecked') })).toBe(
      await key({ node: own('unchecked') }),
    )
    const unchecked = own('unchecked')
    expect(await key({ node: unchecked, hashCache: ws('unchecked') })).toBe(
      await key({ node: unchecked }),
    )
  })
})

describe('computeTaskHash — forwardArgs are scoped to REQUESTED tasks', () => {
  // `vx run test -- --watch` must apply the trailing args to `test` and to
  // nothing else. Before the 2026-05 fix they leaked into every task
  // `dependsOn` pulled in, which polluted those tasks' cache keys: the same
  // `build` derived a different key depending on what the user typed after
  // `--` for a DOWNSTREAM task. That is a cache that misses for no reason, on
  // an invocation the user believes is identical.

  it('a requested task folds forwardArgs into its key', async () => {
    const bare = await key({ node: node({ requested: true }) })
    const withArgs = await key({ node: node({ requested: true }), forwardArgs: ['--watch'] })
    expect(withArgs).not.toBe(bare)
  })

  it('a NON-requested task ignores forwardArgs entirely', async () => {
    // The load-bearing half. A dependency pulled in by `dependsOn` derives the
    // same key whether or not the user typed trailing args for the task they
    // actually asked for.
    const bare = await key({ node: node({ requested: false }) })
    const withArgs = await key({ node: node({ requested: false }), forwardArgs: ['--watch'] })
    expect(withArgs).toBe(bare)
  })

  it('distinct forwardArgs give distinct keys on a requested task', async () => {
    const a = await key({ node: node({ requested: true }), forwardArgs: ['--watch'] })
    const b = await key({ node: node({ requested: true }), forwardArgs: ['--coverage'] })
    expect(a).not.toBe(b)
  })

  it('a requested default build ignores them: it runs no command', async () => {
    // `vx run lib#build app#e2e -- --x`: the args reach no command of
    // lib's default build, yet its key folded them, and so did every task
    // keyed on it that never saw them (app#build, not requested).
    const defaultBuild: TaskNode = {
      ...node({ requested: true }),
      config: { dependsOn: ['^build'], inputs: { files: [] }, outputs: { files: [] }, cache: true },
    }
    const groupKey = (forwardArgs: readonly string[]) =>
      computeGroupKey({
        node: defaultBuild,
        upstream: [],
        workspaceRoot: root,
        cache,
        nestedProjectDirs: [],
        forwardArgs,
      })
    expect(await groupKey(['--x'])).toBe(await groupKey([]))
  })

  it('an EMPTY forwardArgs array matches passing none', async () => {
    // `vx run build --` (a bare separator) must not be a different cache
    // namespace from `vx run build`. The log calls this out explicitly.
    const none = await key({ node: node({ requested: true }) })
    const empty = await key({ node: node({ requested: true }), forwardArgs: [] })
    expect(empty).toBe(none)
  })
})

describe('computeTaskHash — the host values a key sees', () => {
  it('the platform a task declaring exec.platforms runs on folds in', async () => {
    const cfg = { exec: { command: 'build', platforms: ['linux-x64', 'darwin-arm64'] } }
    const on = (platform?: string) =>
      key({ node: node(platform === undefined ? {} : { platform }, cfg as Partial<TaskConfig>) })
    const keys = new Set([await on(), await on('linux-x64'), await on('darwin-arm64')])
    expect(keys.size).toBe(3)
  })

  it('an inputs.env value moves the key; a passThrough value alone does not', async () => {
    const name = 'VX_DERIVE_PROBE_' + process.pid
    const at = async (value: string, cfg: Partial<TaskConfig>) => {
      process.env[name] = value
      try {
        return await key({ node: node({}, cfg) })
      } finally {
        delete process.env[name]
      }
    }
    const pass = { exec: { command: 'build', env: { passThrough: [name] } } }
    expect(await at('a', pass)).toBe(await at('b', pass))
    const keyed = { ...pass, inputs: { files: [], env: [name] } }
    expect(await at('a', keyed)).not.toBe(await at('b', keyed))
  })

  // A `*` pattern keys every variable it matches, by name and value; each
  // key below is a run of its own, which matches the patterns afresh.
  it('an inputs.env pattern keys each matching variable, and no other', async () => {
    const prefix = `VX_PAT_${process.pid}_`
    const names = [`${prefix}A`, `${prefix}B`, `VX_PATX_${process.pid}`]
    const cfg = {
      exec: { command: 'build', env: { passThrough: [`${prefix}*`] } },
      inputs: { files: [], env: [`${prefix}*`] },
    }
    const at = async (env: Record<string, string>) => {
      for (const n of names) delete process.env[n]
      Object.assign(process.env, env)
      forgetEnvMatches()
      try {
        return await key({ node: node({}, cfg) })
      } finally {
        for (const n of names) delete process.env[n]
        forgetEnvMatches()
      }
    }
    const base = await at({ [names[0]!]: '1' })
    expect(await at({ [names[0]!]: '1', [names[2]!]: 'x' })).toBe(base)
    expect(
      new Set([
        base,
        await at({ [names[0]!]: '2' }),
        await at({}),
        await at({ [names[0]!]: '1', [names[1]!]: '1' }),
        await at({ [names[0]!]: '', [names[1]!]: '1' }),
      ]).size,
    ).toBe(5)
  })

  // Patterns changed no key that names none: this one was taken before them.
  it('STABILITY: a config with no pattern keeps the key it had', async () => {
    const name = 'VX_DERIVE_PIN'
    delete process.env[name]
    const k = await key({
      node: node(
        {},
        {
          exec: { command: 'build', env: { passThrough: [name] } },
          inputs: { files: [], env: [name] },
        },
      ),
    })
    expect(k).toBe('70347338844a1421')
  })
})

describe('computeTaskHash — upstream folding', () => {
  it('SENSITIVITY: an upstream key change cascades into the dependent', async () => {
    // The whole point of a task graph's cache: a dependency rebuilding must
    // invalidate everything downstream of it.
    const before = await key({ upstream: [outcome('pkg#codegen', 'u1')] })
    const after = await key({ upstream: [outcome('pkg#codegen', 'u2')] })
    expect(after).not.toBe(before)
  })

  it('SENSITIVITY: each of two sibling upstreams moves the key on its own', async () => {
    // Two dependencies of one task: a change to either must reach it, not
    // only the first or the last one folded.
    const both = await key({ upstream: [outcome('l1#build', 'a1'), outcome('l2#build', 'b1')] })
    const l1 = await key({ upstream: [outcome('l1#build', 'a2'), outcome('l2#build', 'b1')] })
    const l2 = await key({ upstream: [outcome('l1#build', 'a1'), outcome('l2#build', 'b2')] })
    expect(new Set([both, l1, l2]).size).toBe(3)
  })

  it('STABILITY: upstream ORDER does not matter', async () => {
    // Scheduling is concurrent, so upstream outcomes arrive in whatever order
    // the workers finished. If order reached the key, the same graph would
    // derive different keys run to run — a cache that hits only by luck.
    const a = outcome('pkg#a', 'ha')
    const b = outcome('pkg#b', 'hb')
    expect(await key({ upstream: [a, b] })).toBe(await key({ upstream: [b, a] }))
  })

  it('STABILITY: renaming an upstream task does not move the key', async () => {
    // `upstreamIds` is passed to `key()` for capture-row NAMING only — so the
    // persisted `entry_inputs` diff can say "pkg#codegen changed" instead of
    // printing a bare digest. It is documented as never folded, and this pins
    // that: identical upstream hashes under different task ids agree.
    const asCodegen = await key({ upstream: [outcome('pkg#codegen', 'same')] })
    const asGenerate = await key({ upstream: [outcome('pkg#generate', 'same')] })
    expect(asGenerate).toBe(asCodegen)
  })

  it('a task with no upstream differs from one with an upstream', async () => {
    expect(await key({ upstream: [outcome('pkg#a', 'ha')] })).not.toBe(await key({ upstream: [] }))
  })

  it('inputs.tasks narrows WHICH upstreams fold', async () => {
    // The documented decoupling vector: a consumer declares it only cares
    // about some upstreams, so the others' churn does not invalidate it. Here
    // the filter selects `pkg#a` only, so changing `pkg#b` must not move the
    // key while changing `pkg#a` must.
    const cfg: Partial<TaskConfig> = {
      inputs: { files: [], tasks: ['a'] },
      outputs: { files: [] },
      cache: true,
    }
    const n = node({}, cfg)
    const base = await key({
      node: n,
      upstream: [outcome('pkg#a', 'ha'), outcome('pkg#b', 'hb')],
    })
    const bMoved = await key({
      node: n,
      upstream: [outcome('pkg#a', 'ha'), outcome('pkg#b', 'CHANGED')],
    })
    const aMoved = await key({
      node: n,
      upstream: [outcome('pkg#a', 'CHANGED'), outcome('pkg#b', 'hb')],
    })
    expect(bMoved).toBe(base)
    expect(aMoved).not.toBe(base)
  })

  it('an upstream filter selecting NOTHING makes the task blind to all of them', async () => {
    // `tasks: []` is the strongest form of the decoupling above. It is a
    // genuinely dangerous declaration — the user is asserting that no
    // upstream's output can affect this task — so it must be exact rather
    // than approximately-honoured.
    const n = node({}, { inputs: { files: [], tasks: [] }, outputs: { files: [] }, cache: true })
    const none = await key({ node: n, upstream: [] })
    const some = await key({ node: n, upstream: [outcome('pkg#a', 'ha')] })
    expect(some).toBe(none)
  })
})

describe('computeTaskHash — core keys no package file', () => {
  // A key holds what the config declares and nothing core knows about a
  // language: no `package.json` part, no root lockfile or install settings.
  // A lockfile plugin (`@vzn/vx-lockfile`) adds `package.json` to each
  // task's inputs and folds the lockfile and settings itself.

  /** A fresh cache per read: `hashFile` memoizes on the file's stat. */
  async function freshKey(a: KeyArgs, tag: string): Promise<string> {
    const c = new Cache(path.join(root, `.vx-cache-${tag}`))
    try {
      return await key({ ...a, cache: c })
    } finally {
      c.close()
    }
  }

  it('STABILITY: a package.json edit moves no key when no glob names it', async () => {
    const pkgPath = path.join(root, 'package.json')
    const original = await Bun.file(pkgPath).text()
    try {
      const before = await freshKey({}, 'nopkg1')
      await writeFile(pkgPath, JSON.stringify({ name: 'pkg', dependencies: { left: '1.0.0' } }))
      expect(await freshKey({}, 'nopkg2')).toBe(before)
    } finally {
      await writeFile(pkgPath, original)
    }
  })

  it('SENSITIVITY: a package.json an input glob names moves the key', async () => {
    // CONTROL for the row above: the file is an input like any other.
    const n = node({}, { inputs: { files: ['package.json'] }, outputs: { files: [] }, cache: true })
    const pkgPath = path.join(root, 'package.json')
    const original = await Bun.file(pkgPath).text()
    try {
      const before = await freshKey({ node: n }, 'pkgin1')
      await writeFile(pkgPath, JSON.stringify({ name: 'pkg', dependencies: { left: '1.0.0' } }))
      expect(await freshKey({ node: n }, 'pkgin2')).not.toBe(before)
    } finally {
      await writeFile(pkgPath, original)
    }
  })

  it('STABILITY: a root lockfile or .npmrc edit moves no key', async () => {
    const before = await freshKey({}, 'root1')
    await writeFile(path.join(root, '.npmrc'), 'node-linker=hoisted\n')
    await writeFile(path.join(root, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n")
    try {
      expect(await freshKey({}, 'root2')).toBe(before)
    } finally {
      await rm(path.join(root, '.npmrc'))
      await rm(path.join(root, 'pnpm-lock.yaml'))
    }
  })

  it('the key folds no package or workspace part: the capture is format and config alone', async () => {
    const captured: TaskInputComponent[] = []
    await key({ captureInto: captured })
    expect(captured.map((c) => c.kind)).toEqual(['format', 'format', 'config'])
  })

  // What one vx saved another never reads: a release may run the same
  // command differently under an unchanged key (#5112).
  it("a run keys every task with this build's own version", async () => {
    const captured: TaskInputComponent[] = []
    await key({ captureInto: captured })
    expect(captured.find((c) => c.name === 'vx-version')?.hash).toBe(VERSION)
  })

  it('a project with NO package.json keys as one with one', async () => {
    const bare = await mkdtemp(path.join(os.tmpdir(), 'vx-nopkg-'))
    try {
      expect(await key({ node: node({ projectDir: bare }) })).toBe(await key())
    } finally {
      await rm(bare, { recursive: true, force: true })
    }
  })
})

describe('computeTaskHash — the per-run memo caches', () => {
  it('a hashCache produces the same key as no hashCache', async () => {
    // The memos exist purely to avoid re-reading the same package.json and
    // re-stringifying the same config object once per task. They are an
    // optimisation, so a memoised run and a cold one must agree exactly — if
    // they ever diverge, warm and cold runs address different artifacts.
    const cold = await key()
    const warm = await key({ hashCache: createHashCache() })
    expect(warm).toBe(cold)
  })

  it('the config memo is keyed by object REFERENCE, so a mutated config goes stale', async () => {
    // FINDING-adjacent, and deliberately pinned rather than "fixed": the
    // taskConfig memo is a WeakMap on the config OBJECT. Mutating a config
    // in place after its first hash returns the STALE digest.
    //
    // This is safe by construction today — `prepareRun` builds each config
    // once per run and nothing mutates it afterwards — but it is an invariant
    // the memo silently depends on, not one the type system enforces. A future
    // change that starts editing configs mid-run (a plugin hook, a per-task
    // override) would produce wrong cache keys with no error. This test is
    // here so that change fails loudly instead.
    const hc = createHashCache()
    const n = node({}, { exec: { command: 'build' } })
    const first = await key({ node: n, hashCache: hc })

    // Mutate in place — same object identity, different content.
    ;(n.config.exec as { command: string }).command = 'build --prod'
    const afterMutation = await key({ node: n, hashCache: hc })
    expect(afterMutation).toBe(first) // stale, by design of the memo

    // A FRESH memo sees the real, changed config.
    const honest = await key({ node: n, hashCache: createHashCache() })
    expect(honest).not.toBe(first)
  })

  it('two structurally identical but distinct config objects agree', async () => {
    // The flip side of reference-keying: distinct objects are separate memo
    // entries, and both must arrive at the same digest. If they did not, two
    // projects spreading the same shared preset would never share a key shape.
    const hc = createHashCache()
    const a = await key({ node: node({}, { exec: { command: 'same' } }), hashCache: hc })
    const b = await key({ node: node({}, { exec: { command: 'same' } }), hashCache: hc })
    expect(b).toBe(a)
  })
})

describe('computeTaskHash — the trusted-OID fast path for an input file', () => {
  /** A run's git memo holding `rel` (under `dir`) at `oid`, and the workspace partition at `wsOid`. */
  function trusted(dir: string, rel: string, oid: string, wsOid = oid): GitFilesCache {
    const gfc = new GitFilesCache()
    const abs = path.join(dir, rel)
    gfc.set(dir, [rel])
    gfc.setOids(dir, new Map([[abs, oid]]))
    if (dir !== root) {
      gfc.set(root, [relPosix(root, abs)])
      gfc.setOids(root, new Map([[abs, wsOid]]))
    }
    return gfc
  }
  const reads = (files: string[], workspaceFiles?: string[]): Partial<TaskConfig> => ({
    inputs: { files, ...(workspaceFiles !== undefined ? { workspaceFiles } : {}) },
    outputs: { files: [] },
    cache: true,
  })

  it('a trusted index OID short-circuits before any file read', async () => {
    // When the run's bulk `git ls-files -s` pass has already handed us the
    // file's index OID, hashing it must cost nothing: no stat, no SQLite
    // lookup, no read. This is the clean-tree path that makes key
    // derivation on a large monorepo essentially free, so a regression
    // that quietly reintroduces a per-file read would not fail any
    // correctness test — only this one.
    // Built explicitly rather than by spreading `cache`: spreading a class
    // instance drops its prototype, so the methods would silently vanish.
    let hashFileCalls = 0
    const counting = {
      key: cache.key.bind(cache),
      get memo() {
        return this
      },
      hashFile: async (p: string) => {
        hashFileCalls++
        return await cache.memo.hashFile(p)
      },
    } as unknown as CacheLayer
    await writeFile(path.join(root, 'src.txt'), 'x')
    const k = await computeTaskHash({
      node: node({}, reads(['src.txt'])),
      upstream: [],
      workspaceRoot: root,
      cache: counting,
      nestedProjectDirs: [],
      gitFilesCache: trusted(root, 'src.txt', 'deadbeefdeadbeef'),
    })
    expect(hashFileCalls).toBe(0)
    expect(typeof k).toBe('string')
  })

  it('the trusted OID is what folds in — a different OID gives a different key', async () => {
    // Proves the short-circuit above is not just skipping work but supplying
    // the value. If the OID were ignored, these two would collide and the
    // clean-tree path would be hashing nothing at all.
    await writeFile(path.join(root, 'src.txt'), 'x')
    const withOid = async (oid: string): Promise<string> =>
      await computeTaskHash({
        node: node({}, reads(['src.txt'])),
        upstream: [],
        workspaceRoot: root,
        cache,
        nestedProjectDirs: [],
        gitFilesCache: trusted(root, 'src.txt', oid),
      })
    expect(await withOid('aaaaaaaaaaaaaaaa')).not.toBe(await withOid('bbbbbbbbbbbbbbbb'))
  })

  it('project OIDs win over workspace OIDs where the two maps overlap', async () => {
    // A task declaring `inputs.workspaceFiles` reads files anywhere under the
    // root, so its OID lookup merges the workspace-wide partition with its own
    // project's: `new Map([...wsOids, ...projectOids])`. Later entries win, so
    // on a path present in BOTH the project's value is the one that counts.
    //
    // In practice both partitions are populated from the same git index and
    // agree wherever they overlap, which is exactly why a reversal would slip
    // through unnoticed — and it would change the key of every task that reads
    // workspace files. So this makes the two maps DISAGREE and asserts which
    // one the key reflects. The project must be a SUBDIRECTORY of the
    // workspace for the two lookups to be distinguishable at all.
    const projectDir = path.join(root, 'pkg')
    await mkdir(projectDir, { recursive: true })
    await writeFile(path.join(projectDir, 'src.txt'), 'x')
    const merged = async (projectOid: string): Promise<string> =>
      await computeTaskHash({
        node: node({ projectDir }, reads(['src.txt'], ['nothing-matches/**'])),
        upstream: [],
        workspaceRoot: root,
        cache,
        nestedProjectDirs: [],
        gitFilesCache: trusted(projectDir, 'src.txt', projectOid, 'wwwwwwwwwwwwwwww'),
      })
    // Under reversed precedence the workspace value would win both times and
    // these two would collide.
    expect(await merged('aaaaaaaaaaaaaaaa')).not.toBe(await merged('bbbbbbbbbbbbbbbb'))
  })
})

describe('the key FRAMES its list sections — moving a pair across a boundary moves the key', () => {
  // Item 505. `Cache.key` folds each list section behind a labelled count
  // (`env-values:N`, `runtime-values:N`, `upstream:N`, `forward-args:N`)
  // and then folds the elements. Each prefix on its own is redundant for
  // DISCRIMINATION — removing any single one and re-keying 4,000 random
  // inputs gives the same 1,210 distinct keys and zero collisions, because
  // the neighbouring labels still frame the sections and the fold is
  // seed-chained, so order already matters.
  //
  // Together they are not redundant at all. Remove TWO adjacent prefixes
  // and the same 4,000 inputs collide 31 times, with witnesses exactly
  // this shape: one pair moved from `envValues` to `runtimeValues`, or an
  // extra pair shifted across the boundary. Two different input sets, one
  // key — the stale hit this whole file exists to prevent.
  //
  // So the assertion is the GUARANTEE, not a member: no two distinct
  // key-inputs may fold the same key. A single removed prefix leaves this
  // green, which is correct — that removal really is harmless.
  const base = {
    taskId: 'p#t',
    taskConfigHash: 'cfg',
    inputFiles: [] as string[],
    workspaceRoot: '/w',
    upstreamHashes: [] as string[],
    forwardArgs: [] as string[],
    envValues: [] as Array<[string, string]>,
    runtimeValues: [] as Array<[string, string]>,
    workspaceRuntimeValues: [] as Array<[string, string]>,
  }
  const crossings: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
    ['env → runtime', { envValues: [['ab', 'a']] }, { runtimeValues: [['ab', 'a']] }],
    [
      'runtime → workspaceRuntime',
      { runtimeValues: [['c', 'o']] },
      { workspaceRuntimeValues: [['c', 'o']] },
    ],
    [
      'a second pair shifted across env|runtime',
      { envValues: [['a\u0000b', 'ab']], runtimeValues: [['a', 'a']] },
      {
        envValues: [
          ['a\u0000b', 'ab'],
          ['a', 'a'],
        ],
      },
    ],
  ]
  it('every assignment of two env names keys apart: a name folds with its value, never merged', async () => {
    // A key built from a map of rendered parts kept one part where two
    // inputs rendered alike, and a hit replayed another environment's bytes.
    const shapes: Array<Array<[string, string]>> = [
      [],
      [['A', '1']],
      [['A', '2']],
      [['B', '1']],
      [['B', '2']],
      [
        ['A', '1'],
        ['B', '2'],
      ],
      [
        ['A', '2'],
        ['B', '1'],
      ],
      [['A,B', '1']],
    ]
    const keys = await Promise.all(
      shapes.map((envValues) => cache.key({ ...base, envValues } as never)),
    )
    expect(new Set(keys).size).toBe(shapes.length)
  })

  for (const [what, left, right] of crossings) {
    it(`distinguishes ${what}`, async () => {
      const a = await cache.key({ ...base, ...left } as never)
      const b = await cache.key({ ...base, ...right } as never)
      expect(a).not.toBe(b)
      // CONTROL: the same input twice is the same key, so the row cannot
      // pass on a derivation that simply never repeats itself.
      expect(await cache.key({ ...base, ...left } as never)).toBe(a)
    })
  }
})

// A sweep of key-fold.ts found these two folds held only by the golden digest
// in key-fold.test.ts, which is re-recorded with every CACHE_VERSION bump: a
// removal landing beside a bump would pass green (A-11). Each is pinned by
// behaviour here.
describe('computeTaskHash — the folds only a digest held', () => {
  it('SENSITIVITY: a workspaceRuntime command OUTPUT moves the key, its command fixed', async () => {
    const rt = node(
      {},
      {
        inputs: { files: [], workspaceRuntime: ['cat ws-rt.txt'] },
        outputs: { files: [] },
        cache: true,
      },
    )
    await writeFile(path.join(root, 'ws-rt.txt'), 'one')
    const one = await key({ node: rt })
    expect(await key({ node: rt })).toBe(one)
    await writeFile(path.join(root, 'ws-rt.txt'), 'two')
    expect(await key({ node: rt })).not.toBe(one)
  })

  it('SENSITIVITY: a plugin key part VALUE moves the key, its name fixed', async () => {
    const a = await key({ node: node({ keyParts: [['lock', 'a']] }) })
    expect(await key({ node: node({ keyParts: [['lock', 'a']] }) })).toBe(a)
    expect(await key({ node: node({ keyParts: [['lock', 'b']] }) })).not.toBe(a)
  })
})
