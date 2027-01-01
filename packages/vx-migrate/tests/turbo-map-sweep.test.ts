// Item 810's sweep of turbo/turbo-map.ts: each row fails with one line of
// the mapper undone. Driven through mapTurboWorkspace on a small tree.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { UserError } from '@vzn/vx'
import type { PackageMeta } from '../src/packages.js'
import { DOTENV_PROBE, DOTENV_PROBE_TOP, dotenvGlobsProbe } from '../src/dotenv-probe.js'
import { notTurbos, ownSplice } from './helpers/turbo-own.js'
import { mapTurboWorkspace, type TurboMappedTask } from '../src/turbo/turbo-map.js'

let root: string
const opts = {
  splice: ownSplice,
  persistentTodo: 'PERSIST',
}

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'vx-turbo-map-'))
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

async function map(
  turbo: unknown,
  pkgs: Record<
    string,
    {
      scripts: Record<string, unknown>
      turbo?: unknown
      dependencies?: Record<string, string>
      /** The workspace root's own package. */
      root?: true
    }
  >,
  /** Map as turbo() does, where the tasks run. */
  live?: true,
) {
  await writeFile(path.join(root, 'turbo.json'), JSON.stringify(turbo))
  const metas: PackageMeta[] = []
  for (const [name, p] of Object.entries(pkgs)) {
    const dir = p.root === true ? root : path.join(root, 'packages', name)
    await mkdir(dir, { recursive: true })
    if (p.turbo !== undefined)
      await writeFile(path.join(dir, 'turbo.json'), JSON.stringify(p.turbo))
    const packageJson = { name, scripts: p.scripts, dependencies: p.dependencies }
    metas.push({ name, dir, packageJson: packageJson as never, configPath: null })
  }
  return mapTurboWorkspace(root, metas, live === undefined ? opts : { ...opts, live })
}

const taskOf = async (...args: Parameters<typeof map>): Promise<TurboMappedTask> =>
  (await map(...args)).projects[0]!.tasks[0]!

describe('turbo-map: what the sweep found unheld', () => {
  // A bare ENOENT with a stack, until item 1043.
  it('a workspace with no Turbo config is refused as a user error that names the remedy', async () => {
    const err = await mapTurboWorkspace(root, [], opts).then(
      () => null,
      (e: unknown) => e,
    )
    expect(err).toBeInstanceOf(UserError)
    expect((err as Error).message).toBe(
      `no turbo.json or turbo.jsonc at the workspace root (${root}): turbo() maps a Turbo repo's config — add one, or remove turbo() from .vx/workspace.ts`,
    )
  })

  // Turbo 2.11.5's schema has it, and Turbo refuses a key it does not
  // know: it is a real key, and a todo for it was noise.
  it('a task’s `description` is the vx task’s description, with no todo', async () => {
    const t = await taskOf(
      { tasks: { build: { description: 'Compile the package', outputs: [] } } },
      { a: { scripts: { build: 'b' } } },
    )
    expect([t.task?.['description'], t.todos]).toEqual(['Compile the package', []])
  })

  it('turbo 1’s `pipeline` is read like `tasks`', async () => {
    const t = await taskOf(
      { pipeline: { build: { outputs: ['dist/**'] } } },
      { a: { scripts: { build: 'b' } } },
    )
    expect(t.name).toBe('build')
  })

  it.each([
    ['', 'an empty string'],
    [null, 'null'],
    [['b'], 'an array'],
    [42, 'a number'],
  ])('a script of %j is reported as %s', async (value, words) => {
    const t = await taskOf({ tasks: { build: {} } }, { a: { scripts: { build: value } } })
    expect(t.todos).toEqual([
      `package.json script "build" is ${words}, not a non-empty command string — task skipped; write the command by hand`,
    ])
  })

  it('a root `pkg#task` key gives that package the task; a package overlay’s `#` key does not', async () => {
    const m = await map(
      { tasks: { 'a#gen': {} } },
      { a: { scripts: { gen: 'g', 'other#lint': 'l' }, turbo: { tasks: { 'other#lint': {} } } } },
    )
    expect(m.projects[0]!.tasks.map((t) => t.name)).toEqual(['gen'])
  })

  // Item 935: Turbo looks a package's task up as `pkg#task`, else `task`;
  // it never merges the two. The merge gave `a#build` the generic task's
  // `inputs`, so an edit outside them replayed a stale build.
  it('a root `pkg#task` replaces the generic task for its package; the others keep it', async () => {
    const m = await map(
      { tasks: { build: { inputs: ['src/**'], env: ['X'] }, 'a#build': { outputs: ['dist/**'] } } },
      { a: { scripts: { build: 'b' } }, b: { scripts: { build: 'b' } } },
    )
    const inputs = m.projects.map((p) => p.tasks[0]!.task!['inputs'] as unknown)
    expect(inputs).toEqual([{ files: ['**/*'] }, { files: ['src/**', 'package.json'], env: ['X'] }])
  })

  // Item 936: `inputs: []` is Turbo's default (every package file); keyed
  // on nothing, an edit replayed a stale build. An exclusion-only list is
  // NOT the default: turbo 2.11.13 keys package.json alone, and vx keyed
  // every package file, a miss on each edit Turbo ignores. CONTROL: a list
  // with a positive entry is left as it is.
  it.each([
    [[], ['**/*']],
    [['!**/*.md'], ['!**/*.md', 'package.json']],
    [['!**'], ['package.json']],
    [
      ['src/**', '!**/*.md'],
      ['src/**', '!**/*.md', 'package.json'],
    ],
  ])('inputs %j key on %j', async (inputs, files) => {
    const t = await taskOf({ tasks: { build: { inputs } } }, { a: { scripts: { build: 'b' } } })
    expect(t.task!['inputs'] as unknown).toEqual({ files })
  })

  // Item 937 refused a global env wildcard core could not take. Core takes
  // `*` now, so it is kept as written, as a task's own is: core matches it
  // each run, as Turbo does, and the lock is the same on every machine.
  it('a `*` env name is kept as written; `env` keys and passes, `passThroughEnv` passes', async () => {
    const m = await map(
      {
        globalEnv: ['APP_*', 'API'],
        globalPassThroughEnv: ['!SECRET', 'HOME_DIR', 'SECRET'],
        tasks: {
          build: {
            env: ['VITE_*', 'B-*', 'FOO_?', 'BAR_\\*'],
            passThroughEnv: ['TOKEN_*'],
          },
        },
      },
      { a: { scripts: { build: 'b' } } },
      true,
    )
    const t = m.projects[0]!.tasks[0]!
    expect({
      env: (t.task!['inputs'] as { env?: unknown }).env,
      pass: notTurbos((t.task!['exec'] as { env: { passThrough: unknown[] } }).env.passThrough),
      todos: t.todos,
      notes: m.notes,
    }).toEqual({
      env: ['APP_*', 'API', 'VITE_*'],
      pass: ['HOME_DIR', 'TOKEN_*'],
      todos: ['env "B-*": a vx env pattern is letters, digits, _ and * — list the names instead'],
      notes: [
        'env "FOO_?": Turbo reads this as the one variable "FOO_?" (only `*` is a wildcard), a name vx cannot key — dropped (1 task)',
        'env "BAR_\\\\*": Turbo reads this as the one variable "BAR_*" (only `*` is a wildcard), a name vx cannot key — dropped (1 task)',
      ],
    })
  })

  // Turbo's `wildcard_to_regex_pattern`: `*` is the one wildcard, `\*` a
  // literal `*`, a leading `\!` a literal `!`. unkey's `NEXT_PUBLIC_\*`
  // names one variable, which no environment sets.
  it('an escaped `*` or `!` is a literal, as Turbo reads it', async () => {
    const m = await map(
      { tasks: { build: { env: ['NEXT_PUBLIC_\\*', '\\!NEXT_PUBLIC_VERCEL_\\*', 'API', 'B_*'] } } },
      { a: { scripts: { build: 'b' } } },
    )
    const t = m.projects[0]!.tasks[0]!
    const literal = (entry: string, name: string): string =>
      `env ${JSON.stringify(entry)}: Turbo reads this as the one variable ${JSON.stringify(name)} (only \`*\` is a wildcard), a name vx cannot key — dropped (1 task)`
    expect({
      env: (t.task!['inputs'] as { env?: unknown }).env,
      todos: [...t.todos, ...m.notes],
    }).toEqual({
      env: ['API', 'B_*'],
      todos: [
        literal('NEXT_PUBLIC_\\*', 'NEXT_PUBLIC_*'),
        literal('\\!NEXT_PUBLIC_VERCEL_\\*', '!NEXT_PUBLIC_VERCEL_*'),
      ],
    })
  })

  // openstatus: `env: ["RESEND_API_KEY", "!NEXT_PUBLIC_VERCEL_URL",
  // "!NEXT_PUBLIC_VERCEL_GIT_*", …]`. An exclusion removes the list's own
  // names; one a kept pattern matches is core's `!`.
  it('a `!` env entry removes the names it matches, and stays beside a pattern', async () => {
    const m = await map(
      {
        tasks: {
          build: {
            env: ['API', '!GIT_*', 'GIT_SHA', '!URL', 'URL', 'URLS', 'NEXT_*', '!NEXT_SECRET'],
            passThroughEnv: ['TOKEN', '!TOKEN', 'HOME_DIR'],
          },
        },
      },
      { a: { scripts: { build: 'b' } } },
    )
    const t = m.projects[0]!.tasks[0]!
    expect({
      env: (t.task!['inputs'] as { env?: unknown }).env,
      pass: (t.task!['exec'] as { env?: { passThrough?: unknown } }).env?.passThrough,
      todos: t.todos,
    }).toEqual({
      env: ['API', 'URLS', 'NEXT_*', '!NEXT_SECRET'],
      pass: ['HOME_DIR'],
      todos: [],
    })
  })

  // Each row run on Turbo 2.11.19 in strict mode: a list's `!` takes back from
  // that list alone, but a task's passThroughEnv one from the global list and
  // Turbo's builtins too. In vx's one list a `!` that would reach another
  // list's name must go, or the name leaves the key: a stale hit.
  it.each([
    ['globalEnv keeps what the task drops', { g: ['MY_*'], e: ['!MY_S'] }, { env: ['MY_*'] }],
    ['the task adds back', { g: ['MY_*', '!MY_S'], e: ['MY_S'] }, { env: ['MY_*', 'MY_S'] }],
    ['both drop it', { g: ['MY_*', '!MY_S'], e: ['MY_*', '!MY_S'] }, { env: ['MY_*', '!MY_S'] }],
    [
      'two lists of their own',
      { g: ['A_*', '!A_S'], e: ['B_*', '!B_S'] },
      { env: ['A_*', 'B_*', '!A_S', '!B_S'] },
    ],
    [
      'env drops, passThroughEnv passes',
      { e: ['MY_*', '!MY_S'], p: ['MY_S'] },
      { env: ['MY_*', '!MY_S'], pass: ['MY_S'] },
    ],
    [
      'a task passThroughEnv ! on a global',
      { gp: ['MY_*'], p: ['!MY_S'] },
      { pass: ['MY_*', '!MY_S'] },
    ],
    ['the same on a global name', { gp: ['MY_A', 'MY_S'], p: ['!MY_S'] }, { pass: ['MY_A'] }],
    [
      'a task passThroughEnv adds back',
      { gp: ['MY_*', '!MY_S'], p: ['MY_S'] },
      { pass: ['MY_*', 'MY_S'] },
    ],
    ['a dead one', { e: ['!OTHER', 'API'] }, { env: ['API'] }],
    ['a pattern taken back whole', { e: ['MY_*', '!MY*', 'API'] }, { env: ['API'] }],
    [
      'a partial overlap keeps more, and says so',
      { g: ['MY_*', '!MY_S_*'], e: ['MY_S_A'] },
      {
        env: ['MY_*', 'MY_S_A'],
        todos: [
          'globalEnv "!MY_S_*": another Turbo list gives this task "MY_S_A", which the exclusion would take back too — dropped, so the task gets every name "MY_S_*" matches',
        ],
      },
    ],
  ] as [string, Record<'g' | 'e' | 'gp' | 'p', string[]>, object][])(
    'a `!` across env lists: %s',
    async (_, { g, e, gp, p }, want) => {
      const m = await map(
        {
          ...(g && { globalEnv: g }),
          ...(gp && { globalPassThroughEnv: gp }),
          tasks: { build: { ...(e && { env: e }), ...(p && { passThroughEnv: p }) } },
        },
        { a: { scripts: { build: 'b' } } },
        true,
      )
      const t = m.projects[0]!.tasks[0]!
      const env = (t.task!['inputs'] as { env?: string[] }).env
      const exec = t.task!['exec'] as { env?: { passThrough: string[] } }
      const pass = notTurbos(exec.env?.passThrough ?? [])
      expect({
        ...(env && { env }),
        ...(pass.length > 0 && { pass }),
        ...(t.todos.length > 0 && { todos: t.todos }),
        notes: m.notes,
      }).toEqual({ ...want, notes: [] } as never)
    },
  )

  it("a task's `!` takes one of Turbo's builtins back, a global one does not", async () => {
    const passOf = async (cfg: object) => {
      await map(cfg, { a: { scripts: { build: 'b' } } })
      const packageJson = { name: 'a', scripts: { build: 'b' } }
      const m = await mapTurboWorkspace(
        root,
        [
          {
            name: 'a',
            dir: path.join(root, 'packages', 'a'),
            packageJson: packageJson as never,
            configPath: null,
          },
        ],
        { ...opts, splice: (_kind, values) => values },
      )
      const exec = m.projects[0]!.tasks[0]!.task!['exec'] as { env: { passThrough: string[] } }
      return exec.env.passThrough.filter((n) => /^!|^(CI|TZ|GITHUB_\*)$/.test(n))
    }
    expect(
      await passOf({ tasks: { build: { passThroughEnv: ['!CI', '!TZ', '!GITHUB_TOKEN'] } } }),
    ).toEqual(['GITHUB_*', '!CI', '!GITHUB_TOKEN'])
    expect(
      await passOf({ globalPassThroughEnv: ['!CI', '!GITHUB_TOKEN'], tasks: { build: {} } }),
    ).toEqual(['TZ', 'CI', 'GITHUB_*'])
  })

  // Item 937: Turbo 1 hashes `globalDotEnv` into every task and a task's
  // `dotEnv` into that task; both were read as nothing, the task's with a
  // todo and the global's in silence.
  // Item 1032: both are `.env` files, gitignored as a rule, so they are
  // probed (per package, and at the root); named as files too, a committed
  // one's edit reaches `--affected`.
  it('turbo 1’s `globalDotEnv` and a task `dotEnv` key the task', async () => {
    const t = await taskOf(
      {
        globalDotEnv: ['.env'],
        pipeline: { build: { inputs: ['src/**'], dotEnv: ['.env.local'] } },
      },
      { a: { scripts: { build: 'b' } } },
    )
    const inputs = t.task!['inputs'] as Record<string, unknown>
    const probe = (v: unknown) =>
      Array.isArray(v) && v.length === 1
        ? v[0] === DOTENV_PROBE
          ? 'walk'
          : v[0] === DOTENV_PROBE_TOP
            ? 'top'
            : v
        : v
    expect({
      files: inputs['files'],
      ws: inputs['workspaceFiles'],
      runtime: probe(inputs['runtime']),
      wsRuntime: probe(inputs['workspaceRuntime']),
      todos: t.todos,
    }).toEqual({
      files: ['src/**', 'package.json', '.env.local'],
      ws: ['.env'],
      runtime: 'top',
      wsRuntime: [dotenvGlobsProbe(['.env'])],
      todos: [],
    })
  })

  // Item 938: Turbo 2.5+ reads `turbo.jsonc`. Only `turbo.json` was
  // looked for: a `.jsonc` root failed the run (ENOENT), and a package's
  // `.jsonc` overlay was skipped in silence, so its `inputs` keyed nothing.
  it('reads `turbo.jsonc` at the root and in a package', async () => {
    await writeFile(
      path.join(root, 'turbo.jsonc'),
      '{ // Turbo 2.5+\n "tasks": { "build": { "inputs": ["src/**"] } } }',
    )
    const dir = path.join(root, 'packages', 'a')
    await mkdir(dir, { recursive: true })
    await writeFile(
      path.join(dir, 'turbo.jsonc'),
      '{ "extends": ["//"], "tasks": { "build": { "inputs": ["$TURBO_EXTENDS$", "config.json"] } } }',
    )
    const m = await mapTurboWorkspace(
      root,
      [
        {
          name: 'a',
          dir,
          packageJson: { name: 'a', scripts: { build: 'b' } } as never,
          configPath: null,
        },
      ],
      opts,
    )
    const t = m.projects[0]!.tasks[0]!
    expect(t.task!['inputs'] as unknown).toEqual({
      files: ['src/**', 'config.json', 'package.json'],
    })
  })

  // vercel/turborepo#1970: Turbo refuses `$NAME` in an env list. Mapped,
  // core keyed a variable named `$FOO` that is never set, so an edit to
  // FOO replayed the old build. CONTROL: `!FOO`, a `$` mid-name and
  // Turbo's own `$TURBO_EXTENDS$` map.
  it('a `$` before an env list entry is refused, as Turbo refuses it', async () => {
    const dir = path.join(root, 'packages', 'a')
    await mkdir(dir, { recursive: true })
    const packageJson = { name: 'a', scripts: { build: 'b' } }
    const said = async (cfg: object) => {
      await writeFile(path.join(root, 'turbo.json'), JSON.stringify(cfg))
      return mapTurboWorkspace(
        root,
        [{ name: 'a', dir, packageJson: packageJson as never, configPath: null }],
        opts,
      ).then(
        () => 'mapped',
        (e: unknown) => (e instanceof UserError ? e.message : String(e)),
      )
    }
    expect([
      await said({ tasks: { build: { env: ['$FOO'] } } }),
      await said({ tasks: { build: { passThroughEnv: ['$P'] } } }),
      await said({ globalEnv: ['$G'], tasks: { build: {} } }),
      await said({ globalPassThroughEnv: ['$H'], tasks: { build: {} } }),
      await said({ global: { env: ['$I'] }, tasks: { build: {} } }),
      await said({ tasks: { build: { env: ['!FOO', 'A$B', '$TURBO_EXTENDS$'] } } }),
    ]).toEqual([
      'turbo.json: tasks."build".env holds "$FOO": Turbo refuses a "$" before an env name — write "FOO"',
      'turbo.json: tasks."build".passThroughEnv holds "$P": Turbo refuses a "$" before an env name — write "P"',
      'turbo.json: globalEnv holds "$G": Turbo refuses a "$" before an env name — write "G"',
      'turbo.json: globalPassThroughEnv holds "$H": Turbo refuses a "$" before an env name — write "H"',
      'turbo.json: global.env holds "$I": Turbo refuses a "$" before an env name — write "I"',
      'mapped',
    ])
  })

  // Mapped, core refused each naming the package, as if its own config held it.
  it('an absolute path in a glob list is refused naming turbo.json, as Turbo refuses it', async () => {
    const dir = path.join(root, 'packages', 'a')
    await mkdir(dir, { recursive: true })
    const packageJson = { name: 'a', scripts: { build: 'b' } }
    const said = async (cfg: object) => {
      await writeFile(path.join(root, 'turbo.json'), JSON.stringify(cfg))
      return mapTurboWorkspace(
        root,
        [{ name: 'a', dir, packageJson: packageJson as never, configPath: null }],
        opts,
      ).then(
        () => 'mapped',
        (e: unknown) => (e instanceof UserError ? e.message : String(e)),
      )
    }
    const tail =
      'Turbo refuses an absolute path — name it relative to the package, or to the root with $TURBO_ROOT$/'
    expect([
      await said({ tasks: { build: { outputs: ['/abs/**'] } } }),
      await said({ tasks: { build: { inputs: ['!/abs'] } } }),
      await said({ tasks: { build: { inputs: ['$TURBO_ROOT$//abs'] } } }),
      await said({ tasks: { build: { inputs: [{ globs: ['/x'] }] } } }),
      await said({ globalDependencies: ['/etc/hosts'], tasks: { build: {} } }),
      await said({ global: { inputs: ['/g'] }, tasks: { build: {} } }),
      await said({
        tasks: { build: { inputs: ['src/**', '$TURBO_ROOT$/x'], outputs: ['!dist/x'] } },
      }),
    ]).toEqual([
      `turbo.json: tasks."build".outputs holds "/abs/**": ${tail}`,
      `turbo.json: tasks."build".inputs holds "!/abs": ${tail}`,
      `turbo.json: tasks."build".inputs holds "$TURBO_ROOT$//abs": ${tail}`,
      `turbo.json: tasks."build".inputs holds "/x": ${tail}`,
      `turbo.json: globalDependencies holds "/etc/hosts": ${tail}`,
      `turbo.json: global.inputs holds "/g": ${tail}`,
      'mapped',
    ])
  })

  // vercel/turborepo#2712: no `outputs` means none, as `[]` does; Turbo 1
  // once read it as `dist/**` and `build/**`.
  it('a task with no outputs caches none, as one with `[]`', async () => {
    const t = await map(
      { tasks: { build: {}, lint: { outputs: [] } } },
      { a: { scripts: { build: 'b', lint: 'l' } } },
    )
    expect(t.projects[0]!.tasks.map((x) => [x.name, x.task!['outputs'], x.task!['cache']])).toEqual(
      [
        ['build', { files: [] }, true],
        ['lint', { files: [] }, true],
      ],
    )
  })

  // vercel/turborepo#2064: Turbo sorts `outputs` and `dependsOn` before
  // hashing, so a reorder keeps the hit. Mapped as written, the config
  // vx keys moved and the task re-ran.
  it('maps a reordered `outputs` and `dependsOn` to the same task', async () => {
    const pkgs = { a: { scripts: { build: 'b', lint: 'l', test: 't' } } }
    // Every task: a sibling's inputs take the outputs back with `!`.
    const tasks = async (build: Record<string, unknown>) =>
      (await map({ tasks: { lint: {}, test: {}, build } }, pkgs)).projects[0]!.tasks.map(
        (x) => x.task!,
      )
    const all = await tasks({
      dependsOn: ['lint', 'test'],
      outputs: ['a/**', '!a/tmp/**', 'b/**', '!b/tmp/**'],
    })
    const reordered = await tasks({
      dependsOn: ['test', 'lint'],
      outputs: ['!b/tmp/**', 'b/**', '!a/tmp/**', 'a/**'],
    })
    expect(reordered).toEqual(all)
    const one = all.find((t) => t['dependsOn'] !== undefined)!
    // A `!` entry takes back from the positives in any order (core's
    // outputMatcher), so the negations sorting last changes nothing.
    expect(one['outputs']).toEqual({ files: ['a/**', 'b/**', '!a/tmp/**', '!b/tmp/**'] })
    expect(one['dependsOn']).toEqual(['lint', 'test'])
  })

  // vercel/turborepo#1472: a plain `turbo.json` takes comments too, line
  // and block, between entries and before a string in an array.
  it('reads comments in a plain `turbo.json`', async () => {
    await writeFile(
      path.join(root, 'turbo.json'),
      `// top
      { "tasks": { /* block */ "build": {
        "dependsOn": [ /* before */ "^build" ], // after
        /*
          multi-line
        */
        "inputs": ["src/**"],
      } } }`,
    )
    const dir = path.join(root, 'packages', 'a')
    await mkdir(dir, { recursive: true })
    const packageJson = { name: 'a', scripts: { build: 'b' } }
    const m = await mapTurboWorkspace(
      root,
      [{ name: 'a', dir, packageJson: packageJson as never, configPath: null }],
      opts,
    )
    const t = m.projects[0]!.tasks[0]!.task!
    expect([t['dependsOn'], t['inputs']]).toEqual([
      ['^build'],
      { files: ['src/**', 'package.json'] },
    ])
  })

  // vercel/turborepo#1681: Turbo 1 dropped `baseBranch`, which old repos
  // still spell; it neither fails the mapping nor reaches a task.
  it('a top-level `baseBranch` maps nothing and fails nothing', async () => {
    const dir = path.join(root, 'packages', 'a')
    await mkdir(dir, { recursive: true })
    const packageJson = { name: 'a', scripts: { build: 'b' } }
    const map = async (cfg: object) => {
      await writeFile(path.join(root, 'turbo.json'), JSON.stringify(cfg))
      const m = await mapTurboWorkspace(
        root,
        [{ name: 'a', dir, packageJson: packageJson as never, configPath: null }],
        opts,
      )
      return [m.projects[0]!.tasks, m.notes]
    }
    const tasks = { build: { inputs: ['src/**'] } }
    expect(await map({ baseBranch: 'origin/main', tasks })).toEqual(await map({ tasks }))
  })

  // vercel/turborepo#10083: Turbo refuses a directory holding both files.
  // Read first, `turbo.json` shadowed the `.jsonc` beside it in silence,
  // so an edit there keyed and ran nothing.
  it('refuses `turbo.json` beside `turbo.jsonc`, at the root or in a package', async () => {
    const dir = path.join(root, 'packages', 'a')
    await mkdir(dir, { recursive: true })
    const metas: PackageMeta[] = [
      {
        name: 'a',
        dir,
        packageJson: { name: 'a', scripts: { build: 'b' } } as never,
        configPath: null,
      },
    ]
    const said = (): Promise<string> =>
      mapTurboWorkspace(root, metas, opts).then(
        () => 'mapped',
        (e: Error) => `${e instanceof UserError} ${e.message}`,
      )
    const both = (where: string): string =>
      `true ${where} holds both turbo.json and turbo.jsonc: Turbo refuses this — remove one`
    await writeFile(path.join(root, 'turbo.json'), '{ "tasks": { "build": {} } }')
    await writeFile(path.join(root, 'turbo.jsonc'), '{ "tasks": { "build": {} } }')
    expect(await said()).toBe(both('the workspace root'))
    await rm(path.join(root, 'turbo.jsonc'))
    await writeFile(path.join(dir, 'turbo.json'), '{ "extends": ["//"] }')
    await writeFile(path.join(dir, 'turbo.jsonc'), '{ "extends": ["//"] }')
    expect(await said()).toBe(both('packages/a'))
    // CONTROL: either one alone maps.
    await rm(path.join(dir, 'turbo.json'))
    expect(await said()).toBe('mapped')
  })

  // Turbo #5623: Turbo reads `turbo.json` itself as JSONC too.
  it('reads comments and trailing commas in `turbo.json`', async () => {
    await writeFile(
      path.join(root, 'turbo.json'),
      '{\n  // line\n  /* block */\n  "tasks": { "build": { "inputs": ["src/**",], }, },\n}\n',
    )
    const dir = path.join(root, 'packages', 'a')
    await mkdir(dir, { recursive: true })
    const m = await mapTurboWorkspace(
      root,
      [
        {
          name: 'a',
          dir,
          packageJson: { name: 'a', scripts: { build: 'b' } } as never,
          configPath: null,
        },
      ],
      opts,
    )
    expect(m.projects[0]!.tasks[0]!.task!['inputs'] as unknown).toEqual({
      files: ['src/**', 'package.json'],
    })
  })

  // Item 939: a task Turbo defines but the package has no script for is a
  // no-op node that keeps its edges. Dropped whole, `test → codegen →
  // ^build` lost `^build`: `test` ran before its dependency's build and its
  // key never folded it. CONTROL: a dependency Turbo does not define at all
  // is still no edge, and a cycle through two script-less tasks ends.
  it('a script-less task in a chain passes its edges through', async () => {
    const m = await map(
      {
        tasks: {
          build: {},
          codegen: { dependsOn: ['^build', 'gen2'] },
          gen2: { dependsOn: ['codegen', 'lint'] },
          lint: {},
          test: { dependsOn: ['codegen', 'nowhere', '^build'] },
        },
      },
      {
        a: { scripts: { test: 't', lint: 'l' } },
        b: { scripts: { build: 'b' } },
      },
    )
    const test = m.projects[0]!.tasks.find((t) => t.name === 'test')!
    expect(test.task!['dependsOn']).toEqual(['^build', 'lint', 'nowhere'])
  })

  // Item 940: Turbo 2 hashes and passes a framework's env prefix with
  // nothing in turbo.json; vx stripped the variables in silence. The prefix
  // is keyed as written, with no note. CONTROL: a package that runs no task
  // gets nothing.
  it('a framework Turbo infers is keyed with its env prefix, with no note', async () => {
    await writeFile(path.join(root, 'turbo.json'), JSON.stringify({ tasks: { build: {} } }))
    const metas: PackageMeta[] = []
    for (const [name, deps, scripts] of [
      ['web', { dependencies: { next: '15' } }, { build: 'next build' }],
      ['site', { devDependencies: { vite: '6' } }, { build: 'vite build' }],
      ['idle', { dependencies: { next: '15' } }, {}],
    ] as const) {
      const dir = path.join(root, 'packages', name)
      await mkdir(dir, { recursive: true })
      metas.push({ name, dir, packageJson: { name, scripts, ...deps } as never, configPath: null })
    }
    const m = await mapTurboWorkspace(root, metas, opts)
    const env = (p: number) => (m.projects[p]!.tasks[0]?.task?.['inputs'] as { env?: unknown })?.env
    expect({ web: env(0), site: env(1), notes: m.notes }).toEqual({
      web: ['NEXT_PUBLIC_*', 'NEXT_DEPLOYMENT_ID', 'VERCEL_DEPLOYMENT_ID'],
      site: ['VITE_*'],
      notes: [],
    })
    expect(env(2)).toBeUndefined()
  })

  // Turbo's whole table, first match per package: a Next app on vite is
  // Next's alone, SvelteKit adds PUBLIC_*, `some` takes one dependency
  // (react-dev-utils), `all` needs each (solid-js without solid-start is
  // nothing), and a literal name (NEXT_DEPLOYMENT_ID) is keyed as named.
  it("a live mapping takes the first framework of Turbo's table", async () => {
    await writeFile(path.join(root, 'turbo.json'), JSON.stringify({ tasks: { build: {} } }))
    const metas: PackageMeta[] = []
    for (const [name, deps] of [
      ['next', { dependencies: { next: '15', vite: '6' } }],
      ['kit', { devDependencies: { '@sveltejs/kit': '2', vite: '6' } }],
      ['cra', { devDependencies: { 'react-dev-utils': '12' } }],
      ['expo', { optionalDependencies: { expo: '52' } }],
      ['solid', { dependencies: { 'solid-js': '1' } }],
    ] as const) {
      const dir = path.join(root, 'packages', name)
      await mkdir(dir, { recursive: true })
      const packageJson = { name, scripts: { build: 'b' }, ...deps }
      metas.push({ name, dir, packageJson: packageJson as never, configPath: null })
    }
    const m = await mapTurboWorkspace(root, metas, { ...opts, live: true })
    const env = (p: number) => (m.projects[p]!.tasks[0]!.task!['inputs'] as { env?: unknown }).env
    expect([0, 1, 2, 3, 4].map(env)).toEqual([
      ['NEXT_PUBLIC_*', 'NEXT_DEPLOYMENT_ID', 'VERCEL_DEPLOYMENT_ID'],
      ['VITE_*', 'PUBLIC_*'],
      ['REACT_APP_*'],
      ['EXPO_PUBLIC_*'],
      undefined,
    ])
  })

  // Turbo's task `tags` are labels kept out of its hash; a todo telling
  // the user to map them had nothing to map. `experimentalCI` likewise:
  // Turbo parses it for external CI tooling and acts on nothing
  // (vercel/turborepo#12480, #13264). CONTROL: an unknown key keeps its todo.
  it('task tags and experimentalCI map to nothing', async () => {
    await writeFile(
      path.join(root, 'turbo.json'),
      JSON.stringify({
        tasks: {
          build: { tags: ['ci'], experimentalCI: { shards: 2 } },
          lint: { experimentalCI: true },
          test: { tagz: ['ci'] },
        },
      }),
    )
    const dir = path.join(root, 'packages', 'a')
    await mkdir(dir, { recursive: true })
    const packageJson = { name: 'a', scripts: { build: 'b', lint: 'l', test: 't' } }
    const m = await mapTurboWorkspace(
      root,
      [{ name: 'a', dir, packageJson: packageJson as never, configPath: null }],
      opts,
    )
    expect(m.projects[0]!.tasks.map((t) => [t.name, t.todos])).toEqual([
      ['build', []],
      ['lint', []],
      ['test', ['turbo key "tagz" (["ci"]) has no vx equivalent — map it manually']],
    ])
  })

  // Turbo's `interactive` is vx's `exec.interactive`. Turbo refuses one
  // that caches and vx refuses `cache` on one, so `push` maps uncached
  // without `cache: false`. `false` is Turbo's default.
  it('an interactive task maps to exec.interactive, uncached', async () => {
    await writeFile(
      path.join(root, 'turbo.json'),
      JSON.stringify({
        tasks: { push: { interactive: true, outputs: ['x/**'] }, test: { interactive: false } },
      }),
    )
    const dir = path.join(root, 'packages', 'a')
    await mkdir(dir, { recursive: true })
    const packageJson = { name: 'a', scripts: { push: 'drizzle-kit push', test: 't' } }
    const m = await mapTurboWorkspace(
      root,
      [{ name: 'a', dir, packageJson: packageJson as never, configPath: null }],
      opts,
    )
    expect(
      m.projects[0]!.tasks.map((t) => [
        t.name,
        t.todos,
        (t.task!['exec'] as { interactive?: boolean }).interactive,
        t.task!['cache'] !== undefined,
      ]),
    ).toEqual([
      ['push', [], true, false],
      ['test', [], undefined, true],
    ])
  })

  // A task's own `!` entry takes names back from the inferred prefix too
  // (openstatus' `!NEXT_PUBLIC_VERCEL_URL`). CONTROL: a package without the
  // framework gets no prefix, so nothing to take back from.
  it('a framework prefix joins the task env, and a `!` takes back from it', async () => {
    await writeFile(
      path.join(root, 'turbo.json'),
      JSON.stringify({ tasks: { build: { env: ['!NEXT_PUBLIC_VERCEL_URL', 'API'] } } }),
    )
    const metas: PackageMeta[] = []
    for (const [name, deps] of [
      ['web', { dependencies: { next: '15' } }],
      ['lib', {}],
    ] as const) {
      const dir = path.join(root, 'packages', name)
      await mkdir(dir, { recursive: true })
      const packageJson = { name, scripts: { build: 'b' }, ...deps }
      metas.push({ name, dir, packageJson: packageJson as never, configPath: null })
    }
    const m = await mapTurboWorkspace(root, metas, { ...opts, live: true })
    const of = (p: number) => m.projects[p]!.tasks[0]!
    expect({
      web: (of(0).task!['inputs'] as { env?: unknown }).env,
      webTodos: of(0).todos,
      lib: (of(1).task!['inputs'] as { env?: unknown }).env,
      notes: m.notes,
    }).toEqual({
      web: [
        'NEXT_PUBLIC_*',
        'NEXT_DEPLOYMENT_ID',
        'VERCEL_DEPLOYMENT_ID',
        'API',
        '!NEXT_PUBLIC_VERCEL_URL',
      ],
      webTodos: [],
      lib: ['API'],
      notes: [],
    })
  })

  it('two tasks on one output path: the second runs uncached', async () => {
    const m = await map(
      { tasks: { build: { outputs: ['dist/**'] }, bundle: { outputs: ['dist/**'] } } },
      { a: { scripts: { build: 'b', bundle: 'u' } } },
    )
    expect(m.projects[0]!.tasks.map((t) => t.task!['cache'] !== undefined)).toEqual([true, false])
  })

  it('a persistent task never caches', async () => {
    const t = await taskOf(
      { tasks: { dev: { persistent: true, outputs: ['dist/**'] } } },
      { a: { scripts: { dev: 'vite' } } },
    )
    expect(t.task!['cache']).toBeUndefined()
  })

  // Turbo 2.11 refuses `^biuld` / `gen` / `b#gen` when turbo.json defines no
  // such task. Dropped with a note, `vx lock` passed and the typo left `build`
  // unordered and its key blind to its dependencies' edits: kept, the edge
  // is one `vx lock` refuses, as Turbo does.
  it.each([
    ['^biuld', { build: 'b', gen: 'g' }],
    ['gen', { build: 'b', gen: 'g' }],
    ['b#gen', { build: 'b' }],
  ])('a dependsOn %s naming no turbo.json task is kept for vx lock to refuse', async (d, a) => {
    const m = await map(
      { tasks: { build: { dependsOn: [d] } } },
      { a: { scripts: a }, b: { scripts: { build: 'x', gen: 'g' } } },
    )
    const t = m.projects.find((p) => p.name === 'a')!.tasks[0]!
    expect([t.task!['dependsOn'], t.todos]).toEqual([[d], []])
  })

  // CONTROL: `gen` only b's own turbo.json defines is no typo, so no refusal;
  // for `a` the edge has no task, and the todo says so.
  it.each(['gen', '^gen', 'c#gen'])(
    'a dependsOn %s another package alone defines is dropped with a todo',
    async (d) => {
      const m = await map(
        { tasks: { build: { dependsOn: [d] } } },
        {
          a: { scripts: { build: 'b', gen: 'g' } },
          b: { scripts: { gen: 'g' }, turbo: { extends: ['//'], tasks: { gen: {} } } },
          c: { scripts: { gen: 'g' } },
        },
      )
      const t = m.projects.find((p) => p.name === 'a')!.tasks[0]!
      expect([t.task!['dependsOn'], t.todos]).toEqual([
        d === '^gen' ? ['^gen'] : undefined,
        d === '^gen'
          ? []
          : [
              `dependsOn ${JSON.stringify(d)}: turbo.json defines no "gen" task there — edge dropped`,
            ],
      ])
    },
  )

  // vercel/turborepo#3592: a root script turbo.json does not name `//#x` is
  // no task; "ws declares no x script" pointed at a script that is there.
  it('a `//#task` edge turbo.json does not define says so', async () => {
    const m = await map(
      { tasks: { build: { dependsOn: ['//#gen'] } } },
      { a: { scripts: { build: 'b' } }, ws: { scripts: { gen: 'x' }, root: true } },
    )
    const a = m.projects.find((p) => p.name === 'a')!.tasks[0]!
    expect(a.task!['dependsOn']).toBeUndefined()
    expect(a.todos).toEqual([
      'dependsOn "//#gen": turbo.json defines no "//#gen" task — edge dropped',
    ])
  })

  // highlight's `rrweb#build` names a submodule not checked out: "rrweb
  // declares no build script" sent the reader to a package.json that is not there.
  it('a `pkg#task` edge to no workspace package says the package is missing', async () => {
    const m = await map(
      { tasks: { build: { dependsOn: ['ghost#build'] } } },
      { a: { scripts: { build: 'b' } } },
    )
    const a = m.projects[0]!.tasks[0]!
    expect(a.task!['dependsOn']).toBeUndefined()
    expect(a.todos).toEqual([
      'dependsOn "ghost#build": no workspace package is named ghost — edge dropped',
    ])
  })

  it.each(['FOO_?', 'FOO_[AB]', '\\*'])(
    'env and passThroughEnv %s are refused as wildcards',
    async (name) => {
      const m = await map(
        { tasks: { build: { env: [name], passThroughEnv: [name] } } },
        { a: { scripts: { build: 'b' } } },
      )
      const t = m.projects[0]!.tasks[0]!
      expect([...t.todos, ...m.notes]).toHaveLength(2)
      // No env entry is kept: the define is the npm name every script gets.
      expect(t.task!['exec']).toEqual({
        command: 'b',
        env: { define: { npm_package_name: 'a', npm_lifecycle_event: 'build' } },
      })
    },
  )

  // A body that starts with `yarn run` is no `yarn run <name>` of the
  // script: what follows it runs with nothing set.
  it('a script starting with yarn run still gets the npm name', async () => {
    const t = await taskOf(
      { tasks: { build: {} } },
      { a: { scripts: { build: 'yarn run compile && node post.js' } } },
    )
    expect((t.task!['exec'] as { env?: unknown }).env).toEqual({
      define: { npm_package_name: 'a', npm_lifecycle_event: 'build' },
    })
  })

  it('inputs: a negated $TURBO_ROOT$ path, one leaving the workspace, and $TURBO_ROOT$ mid-glob', async () => {
    const t = await taskOf(
      {
        tasks: {
          build: {
            inputs: ['src/**', '!$TURBO_ROOT$/secret.json', '../../../out.txt', 'a/$TURBO_ROOT$/x'],
          },
        },
      },
      { a: { scripts: { build: 'b' } } },
    )
    const inputs = t.task!['inputs'] as { files: string[]; workspaceFiles?: string[] }
    // `!secret.json` alone in workspaceFiles was refused by core; it takes
    // back nothing from the package's own globs (turbo-root-negation.test.ts).
    expect(inputs).toEqual({ files: ['src/**', 'package.json'] })
    expect(t.todos).toEqual([
      'input "../../../out.txt": leaves the workspace — map manually',
      'input "a/$TURBO_ROOT$/x": $TURBO_ROOT$ only maps as a \'$TURBO_ROOT$/<path>\' prefix (→ inputs.workspaceFiles) — map manually',
    ])
  })
})

// Item 906: Turbo 2.5+'s `$TURBO_EXTENDS$` in an overlay array keeps the
// inherited list and appends. Spread whole, the token was a literal glob and
// env name and the root's inputs, env and `^build` were gone: a source edit
// hit the cache and `lib#build` never ran first.
describe('turbo-map: a package overlay that extends an inherited list', () => {
  it('keeps the root’s entries and appends its own, for every array field', async () => {
    const t = await taskOf(
      {
        tasks: {
          build: {
            dependsOn: ['^build'],
            inputs: ['src/**'],
            env: ['MODE'],
            outputs: ['dist/**'],
          },
        },
      },
      {
        a: {
          scripts: { build: 'b' },
          turbo: {
            extends: ['//'],
            tasks: {
              build: {
                inputs: ['$TURBO_EXTENDS$', 'config.json'],
                env: ['$TURBO_EXTENDS$', 'EXTRA'],
                dependsOn: ['$TURBO_EXTENDS$'],
              },
            },
          },
        },
      },
    )
    const task = t.task as {
      dependsOn?: string[]
      inputs?: { files?: string[]; env?: string[] }
    }
    expect({
      dependsOn: task.dependsOn,
      files: task.inputs?.files,
      env: task.inputs?.env,
    }).toEqual({
      dependsOn: ['^build'],
      files: ['src/**', 'config.json', 'package.json'],
      env: ['MODE', 'EXTRA'],
    })
  })

  // An unset or empty inherited `inputs` is Turbo's default, every package
  // file: appending to no list keyed `extra/**` alone, so a `src` edit
  // replayed the old build (vercel/turborepo#14902).
  it('appends to the default inputs when the inherited task sets none', async () => {
    for (const root of [{}, { inputs: [] }]) {
      const t = await taskOf(
        { tasks: { build: { ...root, outputs: ['dist/**'] } } },
        {
          a: {
            scripts: { build: 'b' },
            turbo: {
              extends: ['//'],
              tasks: { build: { inputs: ['$TURBO_EXTENDS$', 'extra/**'] } },
            },
          },
        },
      )
      expect((t.task as { inputs?: { files?: string[] } }).inputs?.files).toEqual([
        '**/*',
        'extra/**',
      ])
    }
  })

  it('CONTROL: an overlay array without the token replaces the inherited one', async () => {
    const t = await taskOf(
      { tasks: { build: { inputs: ['src/**'], outputs: ['dist/**'] } } },
      {
        a: {
          scripts: { build: 'b' },
          turbo: { extends: ['//'], tasks: { build: { inputs: ['lib/**'] } } },
        },
      },
    )
    const task = t.task as { inputs?: { files?: string[] } }
    expect(task.inputs?.files).toEqual(['lib/**', 'package.json'])
  })

  // vercel/turborepo#3866: a package's `dependsOn: []` was merged as unset,
  // so the root's `^build` stayed on the task.
  it('an empty overlay `dependsOn` drops the inherited edges', async () => {
    const t = await taskOf(
      { tasks: { build: { dependsOn: ['^build'], outputs: ['dist/**'] } } },
      {
        a: {
          scripts: { build: 'b' },
          turbo: { extends: ['//'], tasks: { build: { dependsOn: [] } } },
        },
      },
    )
    expect((t.task as { dependsOn?: string[] }).dependsOn ?? []).toEqual([])
    // CONTROL: an overlay that leaves `dependsOn` out keeps the root's.
    const kept = await taskOf(
      { tasks: { build: { dependsOn: ['^build'], outputs: ['dist/**'] } } },
      {
        a: {
          scripts: { build: 'b' },
          turbo: { extends: ['//'], tasks: { build: { outputs: ['lib/**'] } } },
        },
      },
    )
    expect((kept.task as { dependsOn?: string[] }).dependsOn).toEqual(['^build'])
  })
})

// Item 909: Turbo 1 names an env dependency as `$NAME` in a task's
// `dependsOn` and in `globalDependencies`. The first was dropped and the
// second became a workspace glob matching nothing, so a changed var hit
// the cache with the old bytes.
describe('turbo-map: turbo 1 `$NAME` env dependencies', () => {
  it('re-key the task and reach it, from `dependsOn` and `globalDependencies`', async () => {
    const t = await taskOf(
      {
        globalDependencies: ['$GLOBAL_TOKEN', 'tsconfig.json'],
        pipeline: { build: { dependsOn: ['^build', '$API_URL'], outputs: ['dist/**'] } },
      },
      { a: { scripts: { build: 'b' } } },
    )
    const task = t.task as {
      dependsOn: string[]
      exec: { env?: { passThrough: string[] } }
      inputs: { env: string[]; workspaceFiles: string[] }
    }
    expect(task.dependsOn).toEqual(['^build'])
    // inputs.env passes what it keys.
    expect(task.inputs.env).toEqual(['GLOBAL_TOKEN', 'API_URL'])
    expect(task.inputs.workspaceFiles).toEqual(['tsconfig.json'])
    expect(task.exec.env?.passThrough).toBeUndefined()
    expect(t.todos).toEqual([])
  })

  it('CONTROL: `$TURBO_ROOT$` and a `$` mid-entry are not env names', async () => {
    const t = await taskOf(
      { globalDependencies: ['!$TURBO_ROOT$/x.json', 'a$B'], tasks: { build: {} } },
      { a: { scripts: { build: 'b' } } },
    )
    const inputs = t.task!['inputs'] as { env?: string[] } | undefined
    expect(inputs?.env).toBeUndefined()
  })
})

// Item 1031: Turbo's globs have extglobs and vx's do not, so
// `src/**/*.@(js|ts)` keyed on nothing and an edit replayed the old build; an output glob with a wildcard first segment
// reaches the sources, which vx cleans before every run, so `**/*.d.ts`
// deleted a hand-written `src/env.d.ts`.
describe('turbo-map: Turbo’s glob grammar', () => {
  const cacheOf = (t: TurboMappedTask) =>
    t.task!['cache'] === true
      ? { outputs: t.task!['outputs'] as { files: string[] } | undefined }
      : undefined

  it('inputs keep classes and translate extglobs; one with no safe form widens to every file', async () => {
    const t = await taskOf(
      {
        tasks: {
          build: { inputs: ['src/**/*.[jt]s', '!**/*.@(js|ts).map', 'lib/!(a)/**'], outputs: [] },
        },
      },
      { a: { scripts: { build: 'b' } } },
    )
    expect({ files: (t.task!['inputs'] as { files: string[] }).files, todos: t.todos }).toEqual({
      files: ['src/**/*.[jt]s', '!**/*.{js,ts}.map', '**/*'],
      todos: ['input "lib/!(a)/**": glob syntax vx cannot take — map manually'],
    })
  })

  it('an output keeps its classes and translates its extglobs', async () => {
    const t = await taskOf(
      { tasks: { build: { outputs: ['dist/**/*.[cm]js', 'out/*.@(js|map)'] } } },
      { a: { scripts: { build: 'b' } } },
    )
    expect(cacheOf(t)!.outputs!.files).toEqual(['dist/**/*.[cm]js', 'out/*.{js,map}'])
  })

  // vercel/turborepo#5431: Turbo reads `**x` as `**/*x` and `x**` as
  // `x*/**`; core refuses both spellings, so copied verbatim they failed the load.
  it('a ** glued to text reads as Turbo reads it, in inputs, outputs and globals', async () => {
    const m = await map(
      {
        globalDependencies: ['config/**.json'],
        tasks: { build: { inputs: ['src/**.ts', '!src/gen**'], outputs: ['dist/**.js'] } },
      },
      { a: { scripts: { build: 'b' } } },
    )
    const t = m.projects[0]!.tasks[0]!
    const inputs = t.task!['inputs'] as { files: string[]; workspaceFiles: string[] }
    expect({
      files: inputs.files,
      ws: inputs.workspaceFiles,
      out: cacheOf(t)!.outputs!.files,
    }).toEqual({
      files: ['src/**/*.ts', '!src/gen*/**', '!src/gen*', 'package.json'],
      ws: ['config/**/*.json'],
      out: ['dist/**/*.js'],
    })
  })

  it.each([['**/*.d.ts'], ['*.tsbuildinfo'], ['[ab]/**']])(
    'an output whose first segment is a wildcard (%s) runs the task uncached',
    async (wild) => {
      const t = await taskOf(
        { tasks: { build: { outputs: ['dist/**', wild] } } },
        { a: { scripts: { build: 'b' } } },
      )
      expect({ cache: t.task!['cache'], todos: t.todos }).toEqual({
        cache: undefined,
        todos: [
          `output ${JSON.stringify(wild)}: a wildcard first segment reaches the sources, which vx cleans before every run — task runs uncached; declare the exact outputs in a vx.config to cache it`,
        ],
      })
    },
  )
})

describe('turbo-map: a wildcard-first output of an untracked kind', () => {
  // n8n's tests output `*.xml` (junit); one segment and a literal
  // extension the package tracks none of reaches no source, so it is not
  // named as reaching untracked files the clean deletes. Either way the
  // task stays cached once git's file list is known (2026-10-14).
  it.each([
    ['*.xml', true],
    ['./junit-*.xml', true],
    ['*.XML', true],
    ['*.d.ts', false],
    ['*.ts', false],
    ['*.{xml,json}', false],
    ['**/*.xml', false],
    // It reaches only `<dir>/report.xml`, and the package tracks none.
    ['*/report.xml', true],
    ['report*', false],
    ['**/dist/**', true],
    ['./**/build/**', true],
    ['**/src/**', false],
    ['**/dist/*.js', false],
    ['**/d*/**', false],
    ['**/**', false],
    // tldraw's `dist-*/**`: a first segment no tracked top-level entry matches.
    ['dist-*/**', true],
    ['{esm,cjs}/**', true],
    ['s*/**', false],
    ['*/**', false],
    ['package*/**', false],
    ['[x]*/**', false],
  ])('%s quiet: %p', async (glob, quiet) => {
    await writeFile(
      path.join(root, 'turbo.json'),
      JSON.stringify({ tasks: { test: { outputs: [glob] } } }),
    )
    const dir = path.join(root, 'packages', 'a')
    await mkdir(dir, { recursive: true })
    const mapped = await mapTurboWorkspace(
      root,
      [
        {
          name: 'a',
          dir,
          packageJson: { name: 'a', scripts: { test: 't' } } as never,
          configPath: null,
        },
      ],
      {
        ...opts,
        tracked: (rel) =>
          rel === 'packages/a'
            ? {
                exts: new Set(['ts', 'json']),
                dirs: new Set(['src']),
                tops: new Set(['src', 'package.json']),
                files: ['src/index.ts', 'package.json'],
              }
            : { exts: new Set(), dirs: new Set(), tops: new Set(), files: [] },
      },
    )
    const t = mapped.projects[0]!.tasks[0]!
    expect({
      cached: t.task!['cache'] !== undefined,
      quiet: !t.todos.some((todo) => todo.includes('untracked file this glob reaches')),
    }).toEqual({ cached: true, quiet })
  })

  it('without the tracked set every wildcard-first output runs uncached', async () => {
    const t = await taskOf(
      { tasks: { test: { outputs: ['*.xml'] } } },
      { a: { scripts: { test: 't' } } },
    )
    expect(t.task!['cache']).toBeUndefined()
  })
})

// Item 1032: `.env` inputs are gitignored as a rule; as file globs they
// keyed nothing (and a literal one failed the task), so they are probed.
// A committed one is a file git reports: only as a file does its edit reach
// `--affected`, where a pull request that changed `.env.test` ran nothing.
describe('turbo-map: `.env` inputs', () => {
  const inputsOf = (t: TurboMappedTask) => t.task!['inputs'] as Record<string, unknown>

  it.each([
    // A package's root-level globs take the one-shell probe; one below the
    // root, or the workspace's, takes the walk.
    [{ inputs: ['$TURBO_DEFAULT$', '.env*'] }, { files: ['**/*'], runtime: 'top' }],
    [
      { inputs: ['src/**', '.env.local'] },
      { files: ['src/**', 'package.json', '.env.local'], runtime: 'top' },
    ],
    [{ dotEnv: ['.env.local'] }, { files: ['**/*'], runtime: 'top' }],
    [
      { inputs: ['.env*', 'config/.env.local'] },
      { files: ['package.json', '.env*', 'config/.env.local'], runtime: 'walk' },
    ],
    [
      { inputs: ['$TURBO_ROOT$/.env'] },
      {
        files: ['package.json'],
        workspaceFiles: ['.env'],
        workspaceRuntime: [dotenvGlobsProbe(['.env'])],
      },
    ],
  ])('%j keys %j', async (def, expected) => {
    const t = await taskOf({ tasks: { build: def } }, { a: { scripts: { build: 'b' } } })
    const got = inputsOf(t)
    const shape = Object.fromEntries(
      Object.entries(got).map(([k, v]) =>
        k === 'runtime' || k === 'workspaceRuntime'
          ? [
              k,
              (v as string[]).length !== 1
                ? v
                : (v as string[])[0] === DOTENV_PROBE
                  ? 'walk'
                  : (v as string[])[0] === DOTENV_PROBE_TOP
                    ? 'top'
                    : v,
            ]
          : [k, v],
      ),
    )
    expect(shape).toEqual(expected)
  })

  it('a root `.env` global is probed at the root, and stays a file', async () => {
    const m = await map(
      { globalDependencies: ['**/.env.*local', 'tsconfig.json'], tasks: { build: {} } },
      { a: { scripts: { build: 'b' } } },
    )
    const inputs = m.projects[0]!.tasks[0]!.task!['inputs'] as Record<string, unknown>
    expect({
      globals: m.globals.inputs,
      ws: inputs['workspaceFiles'],
      probed: (inputs['workspaceRuntime'] as string[] | undefined)?.length,
    }).toEqual({
      globals: ['**/.env.*local', 'tsconfig.json'],
      ws: ['**/.env.*local', 'tsconfig.json'],
      probed: 1,
    })
  })
})

// Turbo 2.11's task `command` is authoritative over the script. Reported
// as "no vx equivalent" and dropped, it cost turborepo itself four tasks
// with no script and the edges to them.
describe('turbo-map: a task `command` (Turbo 2.11)', () => {
  const flags = { futureFlags: { experimentalTaskCommand: true } }
  const commandOf = (m: Awaited<ReturnType<typeof map>>, pkg: string, task: string) =>
    (
      m.projects.find((p) => p.name === pkg)!.tasks.find((t) => t.name === task)?.task?.['exec'] as
        | { command: string }
        | undefined
    )?.command

  it('an argv runs where the package has no script, and an edge to it holds', async () => {
    const m = await map(
      { ...flags, tasks: { build: {}, schema: { dependsOn: ['types#build'] } } },
      {
        types: { scripts: {}, turbo: { tasks: { build: { command: ['pnpm', 'exec', 'tsc'] } } } },
        docs: { scripts: { schema: 's' } },
      },
    )
    expect(commandOf(m, 'types', 'build')).toBe('pnpm exec tsc')
    const schema = m.projects[1]!.tasks.find((t) => t.name === 'schema')!
    expect(schema.task!['dependsOn']).toEqual(['types#build'])
    expect(schema.todos).toEqual([])
  })

  it('an argv replaces the script and folds none of its hooks; each word is quoted', async () => {
    const t = await taskOf(
      { ...flags, tasks: { build: { command: ['node', 'scripts/embed it.mjs', "it's"] } } },
      { a: { scripts: { prebuild: 'p', build: 'b', postbuild: 'q' } } },
    )
    expect((t.task!['exec'] as { command: string }).command).toBe(
      `node 'scripts/embed it.mjs' 'it'\\''s'`,
    )
    expect(t.todos).toEqual([])
  })

  it.each([[null], [[]]])(
    'a command of %j runs nothing where a script exists, and its edges pass through',
    async (command) => {
      const m = await map(
        {
          ...flags,
          tasks: {
            build: {},
            codegen: { command, dependsOn: ['^build'] },
            test: { dependsOn: ['codegen'] },
          },
        },
        { a: { scripts: { codegen: 'c', test: 't' } }, b: { scripts: { build: 'b' } } },
      )
      expect(m.projects[0]!.tasks.map((t) => t.name)).toEqual(['test'])
      expect(m.projects[0]!.tasks[0]!.task!['dependsOn']).toEqual(['^build'])
    },
  )

  it.each([
    [{ javascript: ['vitest'] }, 'vitest'],
    [{ typescript: ['jest'] }, 'jest'],
    [{ rust: ['cargo', 'test'] }, 't'],
  ])('a toolchain map %j runs %j in a JS package', async (command, expected) => {
    const t = await taskOf(
      { ...flags, tasks: { test: { command } } },
      { a: { scripts: { test: 't' } } },
    )
    expect((t.task!['exec'] as { command: string }).command).toBe(expected)
  })

  it('a command Turbo would refuse keeps the script, with a todo', async () => {
    const t = await taskOf(
      { ...flags, tasks: { test: { command: 'vitest' } } },
      {
        a: { scripts: { test: 't' } },
      },
    )
    expect((t.task!['exec'] as { command: string }).command).toBe('t')
    expect(t.todos).toEqual([
      'turbo key "command" ("vitest") is not an argv, null or a toolchain map of them — the script runs; write the command by hand',
    ])
  })
})

// read by Turbo 2.11, refused by 2.5: a package config extends another package's (`"extends":
// ["//", "mid"]`). Read as root-plus-own, `mid`'s tasks and fields were
// gone: `app#build` keyed without `mid/**` (a stale hit on an edit there),
// `app#check` was not emitted. Expected: `turbo run build check test
// --dry=json` on this fixture (Turbo 2.11.4).
describe('turbo-map: a package config that extends another package', () => {
  const fixture = {
    tasks: {
      build: { inputs: ['src/**'], outputs: ['dist/**'], env: ['A'] },
      test: { inputs: ['test/**'] },
      check: { dependsOn: ['build'] },
    },
  }
  const scripts = { build: 'b', check: 'c', test: 't' }
  const pkgs = {
    app: {
      scripts,
      turbo: { extends: ['//', 'mid'], tasks: { build: { env: ['$TURBO_EXTENDS$', 'C'] } } },
    },
    mid: {
      scripts,
      turbo: {
        extends: ['//', 'base'],
        tasks: { build: { inputs: ['$TURBO_EXTENDS$', 'mid/**'] }, test: { extends: false } },
      },
    },
    base: {
      scripts,
      turbo: {
        extends: ['//'],
        tasks: {
          build: { outputs: ['$TURBO_EXTENDS$', 'out/**'], env: ['B'] },
          check: { extends: false, inputs: ['check/**'] },
        },
      },
    },
    other: { scripts },
  }
  const summary = (t: TurboMappedTask) => {
    const task = t.task as {
      dependsOn?: string[]
      inputs?: { files?: string[]; env?: string[] }
      outputs?: { files?: string[] }
      cache?: boolean
    }
    return [
      t.name,
      task.inputs?.files ?? [],
      task.outputs?.files ?? [],
      task.inputs?.env ?? [],
      task.dependsOn ?? [],
    ]
  }

  it('folds every file of the chain, root first, as Turbo does', async () => {
    const m = await map(fixture, pkgs)
    const got = Object.fromEntries(
      m.projects.map((p) => [
        p.name,
        p.tasks.map(summary).sort((a, b) => (a[0]! < b[0]! ? -1 : 1)),
      ]),
    )
    expect(got).toEqual({
      app: [
        ['build', ['src/**', 'mid/**', 'package.json'], ['dist/**', 'out/**'], ['B', 'C'], []],
        ['check', ['check/**', 'package.json'], [], [], []],
        // `test` reads the package: `build`'s outputs are taken back (X-54).
        ['test', ['**/*', '!dist/**', '!out/**'], [], [], []],
      ],
      mid: [
        ['build', ['src/**', 'mid/**', 'package.json'], ['dist/**', 'out/**'], ['B'], []],
        ['check', ['check/**', 'package.json'], [], [], []],
      ],
      base: [
        ['build', ['src/**', 'package.json'], ['dist/**', 'out/**'], ['B'], []],
        ['check', ['check/**', 'package.json'], [], [], []],
        ['test', ['test/**', 'package.json'], [], [], []],
      ],
      other: [
        ['build', ['src/**', 'package.json'], ['dist/**'], ['A'], []],
        ['check', ['**/*', '!dist/**'], [], [], ['build']],
        ['test', ['test/**', 'package.json'], [], [], []],
      ],
    })
  })

  it('refuses a parent with no turbo.json, and a cycle, as Turbo does', async () => {
    const refusal = (turbo: unknown, more: Record<string, unknown> = {}) =>
      map(fixture, { app: { scripts, turbo }, ...more } as never).then(
        () => '(mapped)',
        (e: Error) => `${e instanceof UserError} ${e.message}`,
      )
    expect([
      await refusal({ extends: ['//', 'nowhere'] }),
      await refusal(
        { extends: ['//', 'loop'] },
        { loop: { scripts, turbo: { extends: ['//', 'app'] } } },
      ),
      await refusal({ extends: ['//'] }),
    ]).toEqual([
      'true turbo.json of app extends nowhere, which has no turbo.json',
      'true turbo.json extends form a cycle: app → loop → app',
      '(mapped)',
    ])
  })
})

// Turbo 2.11's `futureFlags.globalConfiguration` moves the global lists
// under `global`. Unread, a global file's edit and a global env var keyed
// nothing: every task a stale hit. `global` replaces the top-level fields,
// as Turbo's `resolve_global_config` does.
describe('turbo-map: the `global` block', () => {
  it('maps global inputs, env and passThroughEnv, and replaces the top-level lists', async () => {
    const m = await map(
      {
        futureFlags: { globalConfiguration: true },
        globalEnv: ['OLD'],
        global: { inputs: ['tsconfig.base.json'], env: ['GLOBAL_V'], passThroughEnv: ['PT'] },
        tasks: { build: {} },
      },
      { a: { scripts: { build: 'b' } } },
    )
    const { inputs, env, pass } = m.globals
    expect({ inputs, env: notTurbos(env), pass: notTurbos(pass) }).toEqual({
      inputs: ['tsconfig.base.json'],
      env: ['GLOBAL_V'],
      pass: ['PT'],
    })
  })
})

// Turbo 2.11's structured inputs: `{ mode, globs, withDefaults }` entries.
// Read as strings, an object crashed the plugin (`i.startsWith is not a
// function`) and the whole run failed.
describe('turbo-map: structured inputs', () => {
  it('maps startup and jit globs, withDefaults as every file; dependencyOutputs adds none', async () => {
    const files = async (inputs: unknown[]) => {
      const t = await taskOf({ tasks: { build: { inputs } } }, { a: { scripts: { build: 'b' } } })
      return (t.task as { inputs?: { files?: string[] } }).inputs?.files
    }
    expect([
      await files([
        { mode: 'startup', globs: ['src/**'] },
        { mode: 'jit', globs: ['gen/**'] },
        { mode: 'dependencyOutputs' },
      ]),
      await files([{ mode: 'startup', withDefaults: true, globs: ['!docs/**'] }]),
      await files([{ mode: 'jit', withDefaults: true, globs: ['gen/**'] }]),
      await files([{ mode: 'dependencyOutputs' }]),
      await files(['src/**']),
    ]).toEqual([
      ['src/**', 'gen/**', 'package.json'],
      ['**/*', '!docs/**'],
      ['**/*', 'gen/**'],
      ['**/*'],
      ['src/**', 'package.json'],
    ])
  })

  // Turbo's documented jit example: the startup list takes the generated
  // files back, the jit list hashes them. One vx list subtracted the `!`
  // from both, so no generated file was keyed and a changed codegen
  // replayed the old build.
  it('keeps a jit glob that a startup `!` takes back, and the other way round', async () => {
    const files = async (inputs: unknown[]) => {
      const t = await taskOf({ tasks: { build: { inputs } } }, { a: { scripts: { build: 'b' } } })
      return (t.task as { inputs?: { files?: string[] } }).inputs?.files
    }
    expect([
      await files([
        '$TURBO_DEFAULT$',
        '!src/generated/**',
        '!docs/**',
        { mode: 'jit', globs: ['src/generated/**'] },
      ]),
      await files(['src/**', { mode: 'jit', withDefaults: true, globs: ['!src/**', '!x/**'] }]),
      await files(['**/*', '!./src//generated/**', { mode: 'jit', globs: ['src/generated/**'] }]),
      // CONTROL: a `!` inside its own list stays.
      await files(['src/**', '!src/gen/**']),
    ]).toEqual([
      ['**/*', '!docs/**', 'src/generated/**'],
      ['src/**', '**/*', '!x/**'],
      ['**/*', 'src/generated/**'],
      ['src/**', '!src/gen/**', 'package.json'],
    ])
  })
})

// The G-13 sweep's survivors: a package that extends two packages which
// both extend the root (a diamond), an opt-out in the first parent, and
// two `extends: false` on one chain. Expected: `turbo run build test
// check --dry=json` on this fixture (Turbo 2.11.4).
describe('turbo-map: an extends diamond', () => {
  it("reads the root once, takes the first parent's opt-out and the nearest fresh definition", async () => {
    const scripts = { build: 'b', test: 't', check: 'c' }
    const m = await map(
      { tasks: { build: { inputs: ['src/**'] }, check: { inputs: ['root-check/**'] } } },
      {
        p: { scripts, turbo: { extends: ['//', 'a', 'b'], tasks: {} } },
        a: {
          scripts,
          turbo: {
            extends: ['//', 'c'],
            tasks: {
              build: { inputs: ['$TURBO_EXTENDS$', 'a/**'] },
              test: { extends: false },
              check: { extends: false, inputs: ['a-check/**'] },
            },
          },
        },
        b: {
          scripts,
          turbo: {
            extends: ['//'],
            tasks: {
              build: { inputs: ['$TURBO_EXTENDS$', 'b/**'] },
              test: { inputs: ['b-test/**'] },
              check: { extends: false, outputs: ['b-out/**'] },
            },
          },
        },
        c: { scripts, turbo: { extends: ['//'], tasks: { test: { inputs: ['c-test/**'] } } } },
        // Turbo refuses an empty `extends`; read as the root's.
        e: { scripts, turbo: { extends: [], tasks: {} } },
      },
    )
    const got = Object.fromEntries(
      m.projects.flatMap((p) =>
        p.tasks.map((t) => [
          `${p.name}#${t.name}`,
          (t.task as { inputs?: { files?: string[] } }).inputs?.files,
        ]),
      ),
    )
    expect(got).toEqual({
      'a#build': ['src/**', 'a/**', 'package.json'],
      'a#check': ['a-check/**', 'package.json'],
      'b#build': ['src/**', 'b/**', 'package.json'],
      'b#check': ['**/*'],
      'b#test': ['b-test/**', 'package.json'],
      'c#build': ['src/**', 'package.json'],
      'c#check': ['root-check/**', 'package.json'],
      'c#test': ['c-test/**', 'package.json'],
      'e#build': ['src/**', 'package.json'],
      'e#check': ['root-check/**', 'package.json'],
      'p#build': ['src/**', 'b/**', 'package.json'],
      'p#check': ['**/*'],
    })
  })
})

// A loose-mode repo's tasks read variables they never declare; vx's env is
// isolated, so they ran without them and nothing said so.
describe('turbo-map: envMode "loose"', () => {
  it('is a note, top-level or under `global`; strict and absent are not', async () => {
    const loose = async (cfg: Record<string, unknown>) =>
      (
        await map({ ...cfg, tasks: { build: {} } }, { a: { scripts: { build: 'b' } } })
      ).notes.filter((n) => n.startsWith('envMode')).length
    expect([
      await loose({ envMode: 'loose' }),
      await loose({ global: { envMode: 'loose' } }),
      await loose({ envMode: 'strict' }),
      await loose({}),
    ]).toEqual([1, 1, 0, 0])
  })

  // TURBO_ENV_MODE sits above turbo.json in Turbo; a CI's loose mode said nothing.
  it('TURBO_ENV_MODE, passed as envMode, wins over turbo.json', async () => {
    const loose = async (cfg: Record<string, unknown>, envMode: string) => {
      await writeFile(path.join(root, 'turbo.json'), JSON.stringify({ ...cfg, tasks: {} }))
      const m = await mapTurboWorkspace(root, [], { ...opts, envMode })
      return m.notes.filter((n) => n.startsWith('envMode')).length
    }
    expect([
      await loose({}, 'loose'),
      await loose({ envMode: 'loose' }, 'strict'),
      await loose({ envMode: 'loose' }, ''),
    ]).toEqual([1, 0, 1])
  })
})

// Turbo 1's default env mode, "infer", runs a task loose unless a
// pass-through list applies (1.13.4 on dub and trigger.dev: every task
// loose), so a `pipeline` repo's tasks read variables nobody declared and
// vx passed none of them, saying nothing.
describe("turbo-map: Turbo 1's inferred loose mode", () => {
  it('names the tasks no pass-through list covers; a global list or Turbo 2 are strict', async () => {
    const notes = async (cfg: Record<string, unknown>, envMode = '') => {
      await writeFile(path.join(root, 'turbo.json'), JSON.stringify(cfg))
      const m = await mapTurboWorkspace(root, [], { ...opts, envMode })
      return m.notes.filter((n) => n.includes('loose'))
    }
    const pipeline = { build: {}, test: { passThroughEnv: [] }, lint: {} }
    expect(await notes({ pipeline })).toEqual([
      'Turbo 1 runs build, lint in loose env mode (no passThroughEnv, so its "infer" mode ' +
        'passes every environment variable); vx passes only the declared ones — list what each ' +
        'reads in exec.env.passThrough (or inputs.env)',
    ])
    expect([
      await notes({ pipeline, globalPassThroughEnv: [] }),
      await notes({ pipeline: { test: { passThroughEnv: ['X'] } } }),
      await notes({ tasks: pipeline }),
      await notes({ pipeline }, 'strict'),
    ]).toEqual([[], [], [], []])
  })
})

describe('turbo-map: a field of the wrong type is refused by name (L-15)', () => {
  // Fuzzed: `"dependsOn": true` printed `TypeError: true is not iterable`
  // with its stack from `bunx @vzn/vx-migrate`; fifteen such shapes each
  // reached a mapper loop as a TypeError.
  const refusal = (turbo: unknown, pkg?: unknown) =>
    map(turbo, {
      web: { scripts: { build: 'tsc' }, ...(pkg !== undefined ? { turbo: pkg } : {}) },
    }).then(
      () => 'mapped',
      (e: unknown) => (e instanceof UserError ? e.message : `NOT A UserError: ${String(e)}`),
    )

  it('names the file and the field', async () => {
    const cases: Array<[unknown, unknown?]> = [
      [{ tasks: { build: { dependsOn: true } } }],
      [{ globalDependencies: 1, tasks: {} }],
      [{ tasks: { build: { inputs: null } } }],
      [{ tasks: [] }],
      [{ tasks: { build: { cache: 'no' } } }],
      [{ tasks: { build: {} } }, { extends: ['//'], tasks: { build: { outputs: [null] } } }],
      [[]],
    ]
    const got: string[] = []
    for (const [turbo, pkg] of cases) got.push(await refusal(turbo, pkg))
    expect(got).toEqual([
      'turbo.json: tasks."build".dependsOn must be an array of strings',
      'turbo.json: globalDependencies must be an array of strings',
      'turbo.json: tasks."build".inputs must be an array of globs',
      'turbo.json: tasks must be an object of tasks',
      'turbo.json: tasks."build".cache must be true or false',
      'packages/web/turbo.json: tasks."build".outputs must be an array of strings',
      'turbo.json: the file must be a JSON object',
    ])
  })

  it('CONTROL: the same fields of the right type map', async () => {
    expect(
      await refusal(
        {
          globalDependencies: ['a'],
          tasks: { build: { dependsOn: ['^build'], inputs: [], cache: true } },
        },
        { extends: ['//'], tasks: { build: { outputs: ['dist/**'] } } },
      ),
    ).toBe('mapped')
  })
})

describe('turbo-map: `!` outputs take paths back (A-44)', () => {
  const outputsOf = async (outputs: string[]) =>
    (await taskOf({ tasks: { build: { outputs } } }, { a: { scripts: { build: 'b' } } })).task![
      'outputs'
    ]

  it('a negation rides beside its positives, at the package or the root', async () => {
    expect(
      await outputsOf([
        'dist/**',
        '!dist/**/*.map',
        '$TURBO_ROOT$/out/**',
        '!$TURBO_ROOT$/out/tmp',
      ]),
    ).toEqual({
      files: ['dist/**', '!dist/**/*.map'],
      workspaceFiles: ['out/**', '!out/tmp'],
    })
  })

  it('negations with no positive beside them take back nothing and are dropped', async () => {
    expect(await outputsOf(['dist/**', '!$TURBO_ROOT$/out/tmp'])).toEqual({ files: ['dist/**'] })
    expect(await outputsOf(['!dist/cache'])).toEqual({ files: [] })
  })
})

// Turbo's `with` runs sidecars beside a task (`web#dev` with `api#dev`).
// It was a "no vx equivalent" todo, and `vx run web#dev` started no api.
describe('turbo-map: `with`', () => {
  const task = (m: Awaited<ReturnType<typeof map>>, pkg: string, name: string) =>
    m.projects.find((p) => p.name === pkg)!.tasks.find((t) => t.name === name)!
  const PKGS = {
    api: { scripts: { dev: 'serve', build: 'b' } },
    web: { scripts: { dev: 'next dev' } },
  }

  it('a persistent sidecar is an edge; one that ends is a todo, not an edge', async () => {
    const m = await map(
      {
        tasks: {
          build: {},
          dev: { persistent: true, cache: false },
          'web#dev': { persistent: true, cache: false, with: ['api#dev', 'api#build', 'nope#dev'] },
        },
      },
      PKGS,
    )
    const web = task(m, 'web', 'dev')
    expect([web.task?.['dependsOn'], web.todos.filter((t) => t.startsWith('with'))]).toEqual([
      ['api#dev'],
      [
        'with "api#build": not a persistent task — run it beside this one by hand',
        'with "nope#dev": nope declares no dev script — run it beside this one by hand',
      ],
    ])
  })

  // Turbo's with-tailwind example: `ui` has no `dev` script, and its `dev`
  // exists to start `dev:styles` and `dev:components`. vx planned neither.
  it('a task with no script but sidecars is a group that starts them', async () => {
    const m = await map(
      {
        tasks: {
          dev: { persistent: true, cache: false },
          'dev:css': { persistent: true, cache: false },
          'ui#dev': { persistent: true, cache: false, with: ['dev:css'] },
          lint: { with: ['build'] },
        },
      },
      { ui: { scripts: { 'dev:css': 'tailwind --watch', build: 'b' } } },
    )
    const ui = m.projects[0]!
    expect([
      ui.tasks.map((t) => t.name).sort(),
      task(m, 'ui', 'dev').task,
      task(m, 'ui', 'dev').todos,
      // `lint` starts no persistent sidecar: Turbo's no-op, an empty group.
    ]).toEqual([['dev', 'dev:css', 'lint'], { dependsOn: ['dev:css'] }, []])
  })

  // No package has a `lint` script, so Turbo's no-op `ui#lint` is still a
  // node `app#check` waits on: a group, not a dropped edge.
  it('an edge to a no-script task whose sidecars all end names its group', async () => {
    const m = await map(
      { tasks: { build: {}, lint: { with: ['build'] }, 'app#check': { dependsOn: ['ui#lint'] } } },
      { ui: { scripts: { build: 'b' } }, app: { scripts: { check: 'c' } } },
    )
    const check = task(m, 'app', 'check')
    expect([check.task?.['dependsOn'], check.todos]).toEqual([['ui#lint'], []])
  })

  // with-tailwind's `ui` has no `build` script; its `build` depends on
  // `build:styles` and `build:components`, which Turbo builds before
  // `web#build` and vx dropped. A node with only `^` edges needs no group:
  // core's `^task` already walks past a project without the task.
  it("a no-script task keeps its own package's edges as a group", async () => {
    const m = await map(
      {
        tasks: {
          build: { dependsOn: ['^build'] },
          'build:css': {},
          'ui#build': { dependsOn: ['^build', 'build:css'] },
          'app#check': { dependsOn: ['ui#build'] },
        },
      },
      {
        ui: { scripts: { 'build:css': 'css' } },
        cfg: { scripts: {} },
        app: { scripts: { check: 'c' } },
      },
    )
    expect([
      task(m, 'ui', 'build').task,
      m.projects.find((p) => p.name === 'cfg')!.tasks.map((t) => t.name),
      task(m, 'app', 'check').task?.['dependsOn'],
      // No package has a `build` script: Turbo's no-op runs in cfg too.
      task(m, 'cfg', 'build').task,
    ]).toEqual([
      // `app#check` keys on ui's files through it, as Turbo's does.
      { inputs: { files: ['**/*'] }, dependsOn: ['^build', 'build:css'] },
      ['build'],
      ['ui#build'],
      { dependsOn: ['^build'] },
    ])
  })

  // rallly: `build: [^build, ^db:generate]`, and only `database` has a
  // `db:generate` script. `web#build:test` → `^build` reaches `billing`'s
  // script-less build, whose `^db:generate` Turbo runs first; core's walk
  // past `billing` carries only the name it walks for, so the edge was lost.
  it('a no-script task whose ^ edge names another task is a group', async () => {
    const m = await map(
      {
        tasks: {
          build: { dependsOn: ['^build', '^db:generate'] },
          'build:test': { dependsOn: ['^build'] },
          'db:generate': {},
        },
      },
      {
        db: { scripts: { 'db:generate': 'g' } },
        billing: { scripts: {} },
        web: { scripts: { 'build:test': 't' } },
      },
    )
    // No package has a `build` script and `build:test` reaches it as
    // `^build`: Turbo's transit node, key-only over billing's files.
    expect(task(m, 'billing', 'build').task).toEqual({
      inputs: { files: ['**/*'] },
      dependsOn: ['^build', '^db:generate'],
    })
  })

  // Turbo's node without a script hashes its package's files all the same: an
  // edit to `lib` replayed `app#check`, and one to a root file both.
  describe('a task no package has a script for', () => {
    const PKGS = {
      lib: { scripts: { check: 'c' } },
      app: { scripts: { check: 'c' }, dependencies: { lib: 'workspace:*' } },
    }
    for (const build of [{}, { dependsOn: ['^build'] }])
      it(`keys the package's files for a \`^build\` edge, and holds it to no output: ${JSON.stringify(build)}`, async () => {
        const m = await map(
          {
            tasks: { build: { ...build, outputs: ['dist/**'] }, check: { dependsOn: ['^build'] } },
          },
          PKGS,
        )
        expect(task(m, 'lib', 'build').task).toEqual({ inputs: { files: ['**/*'] }, ...build })
      })

    it('keys the root file its own `inputs` list, also where another package has the script', async () => {
      const inputs = ['$TURBO_DEFAULT$', '$TURBO_ROOT$/tsconfig.base.json']
      const tasks = { config: { inputs }, check: { dependsOn: ['config'] } }
      const keyed = { files: ['**/*'], workspaceFiles: ['tsconfig.base.json'] }
      expect(task(await map({ tasks }, PKGS), 'app', 'config').task?.['inputs']).toEqual(keyed)
      const some = { ...PKGS, lib: { scripts: { check: 'c', config: 'x' } } }
      expect(task(await map({ tasks }, some), 'app', 'config').task?.['inputs']).toEqual(keyed)
    })
  })

  it('a no-script group whose own edges all drop still exists for the edges that name it', async () => {
    const m = await map(
      {
        tasks: {
          'build:x': {},
          'ui#build': { dependsOn: ['build:x'] },
          'app#check': { dependsOn: ['ui#build'] },
        },
      },
      { ui: { scripts: {} }, app: { scripts: { check: 'c' } } },
    )
    expect([task(m, 'ui', 'build').task, task(m, 'app', 'check').task?.['dependsOn']]).toEqual([
      { inputs: { files: ['**/*'] } },
      ['ui#build'],
    ])
  })

  // vx's own examples/turbo: `test` depends on `build`, and `lib` has no
  // tests. No package reaches `lib#test`, and `app`'s `^build` builds lib,
  // so it is no group (a migration wrote it as a fourth task).
  it('a no-script node no other package reaches is no group', async () => {
    const m = await map(
      { tasks: { build: { dependsOn: ['^build'] }, test: { dependsOn: ['build'] } } },
      {
        lib: { scripts: { build: 'b' } },
        app: { scripts: { build: 'b', test: 't' }, dependencies: { lib: 'workspace:*' } },
      },
    )
    expect(m.projects.find((p) => p.name === 'lib')!.tasks.map((t) => t.name)).toEqual(['build'])
  })

  // turbo 2.11.10's `turbo run deploy` ran `lib#test` and `lib#lint` through
  // lib's script-less `deploy` node, though only app has `deploy` and lib is
  // depended on; vx ran neither, as no `^` edge names them.
  it("a no-script node's edges no `^` edge reaches run in a depended-on package", async () => {
    const m = await map(
      {
        tasks: { deploy: { dependsOn: ['build', 'test', 'lint'] }, build: {}, test: {}, lint: {} },
      },
      {
        lib: { scripts: { build: 'b', test: 't', lint: 'l' } },
        app: { scripts: { build: 'b', deploy: 'd' }, dependencies: { lib: 'workspace:*' } },
      },
    )
    expect(task(m, 'lib', 'deploy').task).toEqual({ dependsOn: ['build', 'lint', 'test'] })
  })

  // `^build` was looked for in all of turbo.json: one `test` alone has left
  // lib's build out of `deploy`, in silence (turbo 2.11.17 runs it).
  it.each([
    [{ test: { dependsOn: ['^build'] }, deploy: { dependsOn: ['build'] } }, ['build']],
    // CONTROL: `deploy` reaches the `^build` itself, so app's run brings it.
    [{ build: { dependsOn: ['^build'] }, deploy: { dependsOn: ['build'] } }, undefined],
  ])('%j: a no-script node goes by the `^` edges its own run reaches', async (tasks, edges) => {
    const m = await map(
      { tasks: { build: {}, test: {}, ...tasks } },
      {
        lib: { scripts: { build: 'b' } },
        app: { scripts: { build: 'b', deploy: 'd' }, dependencies: { lib: 'workspace:*' } },
      },
    )
    const lib = m.projects.find((p) => p.name === 'lib')!
    expect(lib.tasks.find((t) => t.name === 'deploy')?.task?.['dependsOn']).toEqual(edges)
  })

  // vercel/ai: `turbo run type-check` built each example through its
  // script-less `type-check: [build]`, and nothing depends on an example,
  // so no `^build` reached it: vx built none. The root's dependency is no
  // reach: the root runs only its `//#` tasks.
  it('a no-script node in a package nothing but the root depends on is a group', async () => {
    const m = await map(
      {
        tasks: {
          build: { dependsOn: ['^build'] },
          'type-check': { dependsOn: ['^build', 'build'] },
        },
      },
      {
        root: { scripts: {}, dependencies: { tool: 'workspace:*' }, root: true },
        tool: { scripts: { build: 'b' } },
        example: { scripts: { build: 'b' } },
        lib: { scripts: { build: 'b', 'type-check': 't' } },
        app: { scripts: { build: 'b' }, dependencies: { lib: 'workspace:*' } },
      },
    )
    const groups = Object.fromEntries(
      m.projects.map((p) => [
        p.name,
        p.tasks.filter((t) => t.name === 'type-check').map((t) => t.task?.['dependsOn']),
      ]),
    )
    expect(groups).toEqual({
      root: [],
      tool: [['^build', 'build']],
      example: [['^build', 'build']],
      lib: [['^build', 'build']],
      app: [['^build', 'build']],
    })
  })

  // `turbo run ci` over `ci: { dependsOn: ["lint", "build"] }` with no `ci`
  // script anywhere runs every package's lint and build, and cal.com's
  // `deploy: { dependsOn: ["@calcom/web#build"] }` builds web; vx said no
  // project declares either. A `pkg#task` edge stays in pkg: in all 116
  // of cal.com's packages it made every one a dependent of web.
  it('a no-script name no package has a script for is a group wherever it has an edge of its own', async () => {
    const m = await map(
      {
        tasks: {
          build: { dependsOn: ['^build'] },
          lint: {},
          ci: { dependsOn: ['lint', 'build'] },
          deploy: { dependsOn: ['web#build'] },
          // documenso's `lint`: no script, no edge; Turbo runs a no-op per
          // package and exits 0.
          noop: { dependsOn: ['^noop'] },
        },
      },
      { web: { scripts: { build: 'b' } }, lib: { scripts: { lint: 'l' } } },
    )
    const tasks = (p: string) =>
      Object.fromEntries(
        m.projects.find((x) => x.name === p)!.tasks.map((t) => [t.name, t.task?.['dependsOn']]),
      )
    expect([tasks('web'), tasks('lib')]).toEqual([
      // `web#build` is web's own: the group stays there, so no package
      // gains a task edge to web that core's reach would follow.
      { build: ['^build'], ci: ['build'], deploy: ['build'], noop: ['^noop'] },
      // lib's `build` is Turbo's no-op node over lib's files (G-117), which
      // core supplies to a project with no `build`.
      { lint: undefined, ci: ['build', 'lint'], deploy: [], noop: ['^noop'] },
    ])
  })

  it('a pair that names each other is one edge, not a cycle', async () => {
    const m = await map(
      {
        tasks: {
          'api#dev': { persistent: true, cache: false, with: ['web#dev'] },
          'web#dev': { persistent: true, cache: false, with: ['api#dev'] },
        },
      },
      PKGS,
    )
    expect([
      task(m, 'api', 'dev').task?.['dependsOn'],
      task(m, 'web', 'dev').task?.['dependsOn'],
    ]).toEqual([undefined, ['api#dev']])
  })
})

// Turbo's non-monorepo example: no workspaces, so turbo.json's plain tasks
// run on the root package. Mapped as a `//#` holder only, it planned none.
describe('turbo-map: a single-package repo', () => {
  it("runs turbo.json's plain tasks on the root package; a monorepo root still holds only //#", async () => {
    await writeFile(
      path.join(root, 'turbo.json'),
      JSON.stringify({ tasks: { build: { outputs: ['dist/**'] }, '//#fmt': {} } }),
    )
    const rootMeta = (scripts: Record<string, string>): PackageMeta => ({
      name: 'solo',
      dir: root,
      packageJson: { name: 'solo', scripts } as never,
      configPath: null,
    })
    const names = async (metas: PackageMeta[]) =>
      (await mapTurboWorkspace(root, metas, opts)).projects.map((p) => [
        p.name,
        p.tasks.map((t) => t.name).sort(),
      ])
    const scripts = { build: 'b', fmt: 'f' }
    await mkdir(path.join(root, 'packages', 'a'), { recursive: true })
    const member: PackageMeta = {
      name: 'a',
      dir: path.join(root, 'packages', 'a'),
      packageJson: { name: 'a', scripts: { build: 'b' } } as never,
      configPath: null,
    }
    expect([await names([rootMeta(scripts)]), await names([rootMeta(scripts), member])]).toEqual([
      [['solo', ['build']]],
      [
        ['solo', ['fmt']],
        ['a', ['build']],
      ],
    ])
  })
})

describe('turbo-map: a transit node', () => {
  // A `^self` task some package runs is one too where a package lacks the
  // script (with-vite's `ui#build`); one no package runs or depends on is a
  // group (Turbo's no-op node, nothing to key).
  it('is a key-only task in each package; so is a ^self task some package runs, where the script is missing', async () => {
    const m = await map(
      {
        tasks: {
          transit: { dependsOn: ['^transit'] },
          build: { dependsOn: ['^build'] },
          lone: { dependsOn: ['^lone'] },
          test: { dependsOn: ['transit', 'build'] },
        },
      },
      { lib: { scripts: { build: 'b' } }, cfg: { scripts: { test: 't' } } },
    )
    const names = (pkg: string) =>
      m.projects
        .find((p) => p.name === pkg)!
        .tasks.map((t) => t.name)
        .sort()
    const transit = m.projects
      .find((p) => p.name === 'cfg')!
      .tasks.find((t) => t.name === 'transit')!
    expect([
      names('lib'),
      names('cfg'),
      transit.task?.['exec'],
      transit.task?.['dependsOn'],
      transit.task?.['inputs'] !== undefined,
      // cfg's `build` is core's default, not a written one. Nothing depends
      // on lib, so its script-less `test` is the group that builds it.
      m.projects.find((p) => p.name === 'cfg')!.tasks.find((t) => t.name === 'lone')!.task,
    ]).toEqual([
      ['build', 'lone', 'test', 'transit'],
      ['lone', 'test', 'transit'],
      undefined,
      ['^transit'],
      true,
      { dependsOn: ['^lone'] },
    ])
  })
})

// cal.com: a shared `post-install` writes `../../node_modules/@prisma/client/**`
// from every package with the script. One workspace path, no edge between
// them, and core refused the whole run over the first pair.
describe('turbo-map: a workspace output two projects declare', () => {
  it('stays cached on the first; the next runs uncached, with a todo', async () => {
    const m = await map(
      { tasks: { gen: { outputs: ['../../shared/**'] } } },
      { a: { scripts: { gen: 'g' } }, b: { scripts: { gen: 'g' } } },
    )
    const [a, b] = m.projects.map((p) => p.tasks[0]!)
    expect([
      (a!.task!['outputs'] as { workspaceFiles: string[] }).workspaceFiles,
      b!.task?.['cache'],
      b!.todos,
    ]).toEqual([
      ['shared/**'],
      undefined,
      [
        'declares the workspace output "shared/**" that a#gen also declares — vx cleans a task\'s outputs before it runs and before a restore, so two cached tasks on one path would delete each other\'s work; this one runs uncached. Give it its own output path to cache it.',
      ],
    ])
  })
})

// Turbo hashes a `cache: false` task over its `env` and `inputs`, and a
// dependant's hash takes that one in: Growth's parity repros
// (uncached-env-upstream.sh, uncached-input-upstream.sh) replayed a stale
// hit while the mapper dropped both with the cache block.
describe('turbo-map: an uncached task keeps its key', () => {
  it('`env` and `inputs` become the task’s inputs, with no cache block', async () => {
    const t = await taskOf(
      {
        tasks: {
          gen: { cache: false, env: ['API_URL'], inputs: ['$TURBO_ROOT$/shared/schema.txt'] },
        },
      },
      { a: { scripts: { gen: 'g' } } },
    )
    expect([t.task!['inputs'], t.task!['cache']]).toEqual([
      { files: ['package.json'], workspaceFiles: ['shared/schema.txt'], env: ['API_URL'] },
      undefined,
    ])
  })
})

// Turbo hashes `DEFAULT_ENV_VARS` into every task (vercel/turborepo#9635,
// #9718), keys Next's VERCEL_DEPLOYMENT_ID under skew protection (#9853)
// and passes `BUILTIN_PASS_THROUGH_ENV` to every task, unhashed
// (crates/turborepo-env). Unkeyed, a preview build replayed in
// production; unpassed, a task ran without TZ. Turbo 1 also keyed any
// name holding THASH (vercel/turborepo#1461); Turbo 2 keys none.
describe("turbo-map: Turbo's builtin env", () => {
  const web = async (
    turboJson: unknown,
    extra: Partial<Parameters<typeof mapTurboWorkspace>[2]>,
  ): Promise<{ key: string[]; pass: string[] }> => {
    await writeFile(path.join(root, 'turbo.json'), JSON.stringify(turboJson))
    const dir = path.join(root, 'apps', 'web')
    await mkdir(dir, { recursive: true })
    const packageJson = {
      name: 'web',
      scripts: { build: 'next build' },
      dependencies: { next: '15' },
    }
    const m = await mapTurboWorkspace(
      root,
      [{ name: 'web', dir, packageJson: packageJson as never, configPath: null }],
      { ...opts, splice: (_k, v) => v, ...extra },
    )
    const task = m.projects[0]!.tasks[0]!.task as {
      inputs: { env?: string[] }
      exec: { env?: { passThrough?: string[] } }
    }
    return { key: task.inputs.env ?? [], pass: task.exec.env?.passThrough ?? [] }
  }

  // The same under turbo() and in written configs: what is locked never
  // depends on the machine. The skew name is keyed whatever the condition.
  it('keys the defaults and the skew name, and passes the builtins, patterns as written', async () => {
    for (const extra of [{ live: true }, {}]) {
      const r = await web({ tasks: { build: {} } }, extra)
      expect(r.key).toEqual([
        'VERCEL_ANALYTICS_ID',
        'VERCEL_TARGET_ENV',
        'NEXT_PUBLIC_*',
        'NEXT_DEPLOYMENT_ID',
        'VERCEL_DEPLOYMENT_ID',
      ])
      expect(r.pass).toEqual(
        expect.arrayContaining(['TZ', 'VERCEL', 'VERCEL_*', 'GITHUB_*', 'COMSPEC', 'PNPM_HOME']),
      )
      // Not a shell name: core refuses it in exec.env.passThrough.
      expect(r.pass).not.toContain('ProgramFiles(x86)')
      expect(r.pass).not.toContain('VERCEL_URL')
    }
  })

  it('a `!` in globalEnv takes the defaults back, as Turbo does', async () => {
    const r = await web({ globalEnv: ['!VERCEL*'], tasks: { build: {} } }, { live: true })
    expect(r.key).toEqual(['NEXT_PUBLIC_*', 'NEXT_DEPLOYMENT_ID', 'VERCEL_DEPLOYMENT_ID'])
  })
})

// One-to-one: a `!` beside `$TURBO_DEFAULT$` means in vx what vx's glob means.
it('a ! beside $TURBO_DEFAULT$ is written as given', async () => {
  const dir = path.join(root, 'packages', 'a')
  await mkdir(dir, { recursive: true })
  await writeFile(
    path.join(root, 'turbo.json'),
    JSON.stringify({
      tasks: { build: { inputs: ['$TURBO_DEFAULT$', '!test', '!src/', '!README.md'] } },
    }),
  )
  const mapped = await mapTurboWorkspace(
    root,
    [
      {
        name: 'a',
        dir,
        packageJson: { name: 'a', scripts: { build: 'b' } } as never,
        configPath: null,
      },
    ],
    opts,
  )
  const t = mapped.projects[0]!.tasks[0]!
  expect((t.task!['inputs'] as { files: string[] }).files).toEqual([
    '**/*',
    '!test',
    '!src/',
    '!README.md',
  ])
  expect(t.todos.filter((x) => x.includes('$TURBO_DEFAULT$'))).toEqual([])
})
