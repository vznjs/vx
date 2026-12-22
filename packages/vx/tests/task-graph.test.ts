import { describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { TaskConfig } from '../src/config.js'
import type { PackageGraph } from '../src/workspace/package-graph.js'
import {
  buildTaskGraph,
  checkGraph,
  excludeDependencies,
  expandRequested,
  markSurfacedDeps,
  unresolvedRequests,
  type TaskNode,
} from '../src/graph/task-graph.js'
import type { ProjectEntry } from '../src/workspace/index.js'
import { DEFAULT_BUILD } from '../src/graph/default-build.js'
import { foldedDeps } from '../src/graph/folds.js'
import { standInsOf } from '../src/graph/stand-ins.js'
import { splitTaskId, UserError } from '../src/util/index.js'

function project(name: string, tasks: Record<string, TaskConfig>): ProjectEntry {
  return { name, dir: `/ws/${name}`, config: { tasks } }
}

function projects(...entries: ProjectEntry[]): Map<string, ProjectEntry> {
  return new Map(entries.map((e) => [e.name, e]))
}

function packageGraph(direct: Record<string, string[]>): PackageGraph {
  const directDeps = new Map<string, string[]>()
  for (const [k, v] of Object.entries(direct)) directDeps.set(k, v)

  function transitive(name: string, seen: Set<string> = new Set()): string[] {
    if (seen.has(name)) return []
    seen.add(name)
    const out = new Set<string>()
    for (const d of directDeps.get(name) ?? []) {
      out.add(d)
      for (const t of transitive(d, seen)) out.add(t)
    }
    return [...out]
  }

  return {
    edgeSource: true,
    directDeps: (n) => directDeps.get(n) ?? [],
    transitiveDeps: (n) => transitive(n),
    transitiveDependents: () => [],
    depsOf: (names) => new Set([...names].flatMap((n) => transitive(n))),
    dependentsOf: () => new Set(),
  }
}

const cmd = (s: string): TaskConfig => ({ exec: { command: s } })

describe('buildTaskGraph', () => {
  it('builds a single zero-dependency node', () => {
    const nodes = buildTaskGraph({
      projects: projects(project('a', { build: cmd('echo a') })),
      packageGraph: packageGraph({}),
      requested: [{ project: 'a', task: 'build' }],
    })
    expect([...nodes.keys()]).toEqual(['a#build'])
    expect(nodes.get('a#build')?.deps).toEqual([])
  })

  it('expands a same-project task dependency via dependsOn.self', () => {
    const nodes = buildTaskGraph({
      projects: projects(
        project('a', {
          test: { ...cmd('vitest'), dependsOn: ['build'] },
          build: cmd('tsc'),
        }),
      ),
      packageGraph: packageGraph({}),
      requested: [{ project: 'a', task: 'test' }],
    })
    expect(nodes.get('a#test')?.deps).toEqual(['a#build'])
    expect(nodes.has('a#build')).toBe(true)
  })

  it('errors when dependsOn.self targets a missing task', () => {
    expect(() =>
      buildTaskGraph({
        projects: projects(
          project('a', {
            test: { ...cmd('vitest'), dependsOn: ['nope'] },
          }),
        ),
        packageGraph: packageGraph({}),
        requested: [{ project: 'a', task: 'test' }],
      }),
    ).toThrow(/dependsOn a#nope/)
  })

  // ─── '^name' frontier expansion (nearest-holder semantics) ──────────
  //
  // '^task' walks the package dep graph from the project's DIRECT deps
  // and stops at the first package on each path that declares the task
  // (Turbo/Nx direct-deps parity). A holder's own dependsOn is
  // responsible for anything deeper; packages that don't declare the
  // task are passed through (sparse bridging — vx extension).

  it('^name edges only to the nearest holder; deeper builds order via the holder chaining ^name', () => {
    const nodes = buildTaskGraph({
      projects: projects(
        project('app', {
          build: { ...cmd('build app'), dependsOn: ['^build'] },
        }),
        project('lib', {
          build: { ...cmd('build lib'), dependsOn: ['^build'] },
        }),
        project('deep', { build: cmd('build deep') }),
      ),
      packageGraph: packageGraph({ app: ['lib'], lib: ['deep'] }),
      requested: [{ project: 'app', task: 'build' }],
    })
    expect(nodes.get('app#build')?.deps).toEqual(['lib#build'])
    expect(nodes.get('lib#build')?.deps).toEqual(['deep#build'])
    expect(nodes.has('deep#build')).toBe(true)
  })

  it('^name passes through deps that lack the task to deeper holders (sparse bridge)', () => {
    const nodes = buildTaskGraph({
      projects: projects(
        project('app', {
          build: { ...cmd('build app'), dependsOn: ['^build'] },
        }),
        project('mid', { lint: cmd('lint mid') }), // no `build` — bridged through
        project('leaf', { build: cmd('build leaf') }),
      ),
      packageGraph: packageGraph({ app: ['mid'], mid: ['leaf'] }),
      requested: [{ project: 'app', task: 'build' }],
    })
    expect(nodes.get('app#build')?.deps).toEqual(['leaf#build'])
    expect(nodes.has('leaf#build')).toBe(true)
  })

  it('^name does not walk past a holder: deeper holders are NOT auto-ordered', () => {
    // Turbo-parity: `b` declares build WITHOUT chaining '^build', so
    // c#build never enters the graph from app's expansion — b's config
    // owns its own dependency story.
    const nodes = buildTaskGraph({
      projects: projects(
        project('app', {
          build: { ...cmd('build app'), dependsOn: ['^build'] },
        }),
        project('b', { build: cmd('build b') }),
        project('c', { build: cmd('build c') }),
      ),
      packageGraph: packageGraph({ app: ['b'], b: ['c'] }),
      requested: [{ project: 'app', task: 'build' }],
    })
    expect(nodes.get('app#build')?.deps).toEqual(['b#build'])
    expect(nodes.has('c#build')).toBe(false)
  })

  it('^name never wraps back into the declaring project on a package cycle', () => {
    // `a` and `b` npm-depend on each other (the ubiquitous "b devDepends on
    // a for tests" shape). Walking a's frontier reaches b, which bridges
    // back to a — the origin must be excluded or the walk adds a self-edge.
    const nodes = buildTaskGraph({
      projects: projects(
        project('a', { build: { ...cmd('build a'), dependsOn: ['^build'] } }),
        project('b', { lint: cmd('lint b') }),
      ),
      packageGraph: packageGraph({ a: ['b'], b: ['a'] }),
      requested: [{ project: 'a', task: 'build' }],
    })
    expect(nodes.get('a#build')?.deps).toEqual([])
  })

  it('^pattern never wraps back into the declaring project on a package cycle', () => {
    // The pattern form is worse than the exact form: instead of an obvious
    // self-cycle error it silently adds edges to the origin's OTHER matching
    // tasks, pulling them into the graph and into the upstream-hash fold.
    const nodes = buildTaskGraph({
      projects: projects(
        project('a', {
          build: { ...cmd('build a'), dependsOn: ['^build.*'] },
          'build.inner': cmd('build a inner'),
        }),
        project('b', { lint: cmd('lint b') }),
      ),
      packageGraph: packageGraph({ a: ['b'], b: ['a'] }),
      requested: [{ project: 'a', task: 'build' }],
    })
    expect(nodes.get('a#build')?.deps).toEqual([])
    expect(nodes.has('a#build.inner')).toBe(false)
  })

  it('^name dedupes a shared subtree reached via multiple bridged paths', () => {
    // left and right both lack `build`; both bridge to shared. The
    // visited-set must collapse the two paths into one edge.
    const nodes = buildTaskGraph({
      projects: projects(
        project('app', {
          build: { ...cmd('build app'), dependsOn: ['^build'] },
        }),
        project('left', { lint: cmd('lint') }),
        project('right', { lint: cmd('lint') }),
        project('shared', { build: cmd('build shared') }),
      ),
      packageGraph: packageGraph({
        app: ['left', 'right'],
        left: ['shared'],
        right: ['shared'],
      }),
      requested: [{ project: 'app', task: 'build' }],
    })
    expect(nodes.get('app#build')?.deps).toEqual(['shared#build'])
  })

  it('runs both self and dependencies tasks before the dependent', () => {
    const nodes = buildTaskGraph({
      projects: projects(
        project('app', {
          build: {
            ...cmd('build app'),
            dependsOn: ['codegen', '^build'],
          },
          codegen: cmd('codegen'),
        }),
        project('lib', { build: cmd('build lib') }),
      ),
      packageGraph: packageGraph({ app: ['lib'] }),
      requested: [{ project: 'app', task: 'build' }],
    })
    expect(nodes.get('app#build')?.deps.sort()).toEqual(['app#codegen', 'lib#build'])
  })

  // vercel/turborepo#2981: with two of a package's tasks on `^build`, the
  // second requested lost its edge to the dependency's build.
  it('two tasks of one project on ^build each wait on the dependency build, created once', () => {
    const nodes = buildTaskGraph({
      projects: projects(
        project('app', {
          build: { ...cmd('build app'), dependsOn: ['^build'] },
          compile: { ...cmd('compile app'), dependsOn: ['^build'] },
        }),
        project('lib', { build: cmd('build lib') }),
      ),
      packageGraph: packageGraph({ app: ['lib'] }),
      requested: [
        { project: 'app', task: 'build' },
        { project: 'app', task: 'compile' },
      ],
    })
    expect([...nodes.keys()].sort()).toEqual(['app#build', 'app#compile', 'lib#build'])
    expect(nodes.get('app#build')?.deps).toEqual(['lib#build'])
    expect(nodes.get('app#compile')?.deps).toEqual(['lib#build'])
  })

  it('silently skips workspace deps that have no such task', () => {
    const nodes = buildTaskGraph({
      projects: projects(
        project('app', {
          build: { ...cmd('build app'), dependsOn: ['^build'] },
        }),
        project('lib', { lint: cmd('lint lib') }), // no `build` task here
      ),
      packageGraph: packageGraph({ app: ['lib'] }),
      requested: [{ project: 'app', task: 'build' }],
    })
    expect([...nodes.keys()]).toEqual(['app#build'])
    expect(nodes.get('app#build')?.deps).toEqual([])
  })

  it('dedupes diamond dependency: shared upstream node is created once', () => {
    const nodes = buildTaskGraph({
      projects: projects(
        project('app', {
          build: { ...cmd('build'), dependsOn: ['^build'] },
        }),
        project('left', {
          build: { ...cmd('build'), dependsOn: ['^build'] },
        }),
        project('right', {
          build: { ...cmd('build'), dependsOn: ['^build'] },
        }),
        project('shared', { build: cmd('build') }),
      ),
      packageGraph: packageGraph({
        app: ['left', 'right'],
        left: ['shared'],
        right: ['shared'],
      }),
      requested: [{ project: 'app', task: 'build' }],
    })
    expect([...nodes.keys()].sort()).toEqual([
      'app#build',
      'left#build',
      'right#build',
      'shared#build',
    ])
    expect(nodes.get('left#build')?.deps).toEqual(['shared#build'])
    expect(nodes.get('right#build')?.deps).toEqual(['shared#build'])
  })

  it('detects a cross-project cycle', () => {
    expect(() =>
      buildTaskGraph({
        projects: projects(
          project('a', {
            build: { ...cmd('a'), dependsOn: ['^build'] },
          }),
          project('b', {
            build: { ...cmd('b'), dependsOn: ['^build'] },
          }),
        ),
        packageGraph: packageGraph({ a: ['b'], b: ['a'] }),
        requested: [{ project: 'a', task: 'build' }],
      }),
    ).toThrow(/dependsOn cycle: a#build -> b#build -> a#build — remove one edge of the loop$/)
  })

  // Another runner split `build:prod` at its colon, or matched it against a
  // project whose name it starts with.
  it('a task name holding a colon is one name, even where a project shares its head', () => {
    const nodes = buildTaskGraph({
      projects: projects(
        project('build', {
          'build:prod': cmd('prod'),
          lib: { ...cmd('lib'), dependsOn: ['build:prod'] },
        }),
        project('other', { 'build:prod': cmd('other prod') }),
      ),
      packageGraph: packageGraph({}),
      requested: [
        { project: 'build', task: 'lib' },
        { project: 'other', task: 'build:prod' },
      ],
    })
    expect([...nodes.keys()].sort()).toEqual(['build#build:prod', 'build#lib', 'other#build:prod'])
    expect(nodes.get('build#lib')?.deps).toEqual(['build#build:prod'])
    expect(splitTaskId('build#build:prod')).toEqual(['build', 'build:prod'])
  })

  // Another runner ran only the first entry of a dependsOn list, or let one
  // `^` entry stand for every other.
  it('every dependsOn entry is an edge, each ^name reaching the projects that declare it', () => {
    const nodes = buildTaskGraph({
      projects: projects(
        project('a', {
          t1: cmd('1'),
          t2: cmd('2'),
          t3: cmd('3'),
          t4: { ...cmd('4'), dependsOn: ['t1', 't2', 't3', '^gen1', '^gen2'] },
        }),
        project('b', { gen2: cmd('b2') }),
        project('c', { gen1: cmd('c1') }),
      ),
      packageGraph: packageGraph({ a: ['b', 'c'] }),
      requested: [{ project: 'a', task: 't4' }],
    })
    expect([...nodes.get('a#t4')!.deps].sort()).toEqual([
      'a#t1',
      'a#t2',
      'a#t3',
      'b#gen2',
      'c#gen1',
    ])
  })

  it('names an unknown pkg#task target as such, not as a missing same-project task', () => {
    expect(() =>
      buildTaskGraph({
        projects: projects(project('a', { build: { ...cmd('a'), dependsOn: ['nope#build'] } })),
        packageGraph: packageGraph({}),
        requested: [{ project: 'a', task: 'build' }],
      }),
    ).toThrow(
      'a#build: dependsOn nope#build, but no project is named nope (projects: a) — name one of them, or remove nope#build from dependsOn',
    )
  })

  it("a pkg#task miss with nothing near lists the project's tasks", () => {
    expect(() =>
      buildTaskGraph({
        projects: projects(
          project('a', { build: cmd('a') }),
          project('b', { lint: { ...cmd('l'), dependsOn: ['a#deploy'] } }),
        ),
        packageGraph: packageGraph({}),
        requested: [{ project: 'b', task: 'lint' }],
      }),
    ).toThrow('b#lint: dependsOn a#deploy, but a declares no task deploy (its tasks: build)')
  })

  // d2 deleted, `dependsOn: ['d#compile', 'd2#compile']`: the fix offered
  // d#compile, which the list already has.
  it('a pkg#task miss never offers a target the same list already names', () => {
    const graph =
      (...more: ReturnType<typeof project>[]) =>
      () =>
        buildTaskGraph({
          projects: projects(
            project('d', { compile: cmd('d') }),
            ...more,
            project('root', {
              compile: { ...cmd('r'), dependsOn: ['d#compile', 'd2#compile'] },
            }),
          ),
          packageGraph: packageGraph({}),
          requested: [{ project: 'root', task: 'compile' }],
        })
    expect(graph()).toThrow(
      /^root#compile: dependsOn d2#compile, but no project is named d2 — remove d2#compile from dependsOn$/,
    )
    // CONTROL: another near target is still offered.
    expect(graph(project('d3', { compile: cmd('d3') }))).toThrow(
      /^root#compile: dependsOn d2#compile, but no project is named d2\. Did you mean d3#compile\?$/,
    )
  })

  // With no lockfile plugin a project is named by its path: `@acme/ui#build`
  // was told only that no project has that name.
  it('a pkg#task naming a package.json name says the project goes by its path', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'vx-pkgname-'))
    try {
      mkdirSync(path.join(dir, 'packages/ui'), { recursive: true })
      writeFileSync(path.join(dir, 'packages/ui/package.json'), '{"name":"@acme/ui"}')
      const ui: ProjectEntry = {
        name: 'packages/ui',
        dir: path.join(dir, 'packages/ui'),
        config: { tasks: { build: cmd('ui') } },
      }
      const graph = (target: string) => () =>
        buildTaskGraph({
          projects: projects(
            ui,
            project('apps/web', { build: { ...cmd('w'), dependsOn: [target] } }),
          ),
          packageGraph: packageGraph({}),
          requested: [{ project: 'apps/web', task: 'build' }],
        })
      expect(graph('@acme/ui#build')).toThrow(
        "apps/web#build: dependsOn @acme/ui#build, but no project is named @acme/ui — packages/ui's package.json names it @acme/ui, but a project is named by its path unless its vx.config sets `name` or a lockfile plugin (bun(), pnpm(), npm(), yarn()) names it: write packages/ui#build",
      )
      // CONTROL: a name no package.json holds keeps the list.
      expect(graph('@acme/x#build')).toThrow('(projects: apps/web, packages/ui)')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  // `packages/a` moved away: packages/b#build, the one task left that is
  // near the name, was told to depend on itself.
  it('a pkg#task miss never offers the task itself', () => {
    const graph =
      (...more: ReturnType<typeof project>[]) =>
      () =>
        buildTaskGraph({
          projects: projects(
            ...more,
            project('packages/b', { build: { ...cmd('b'), dependsOn: ['packages/a#build'] } }),
          ),
          packageGraph: packageGraph({}),
          requested: [{ project: 'packages/b', task: 'build' }],
        })
    expect(graph()).toThrow(
      /^packages\/b#build: dependsOn packages\/a#build, but no project is named packages\/a \(projects: packages\/b\) — name one of them, or remove packages\/a#build from dependsOn$/,
    )
    // CONTROL: another near target is still offered.
    expect(graph(project('packages/c', { build: cmd('c') }))).toThrow(
      /but no project is named packages\/a\. Did you mean packages\/c#build\?$/,
    )
  })

  // `a#build` against a project named by its path (`packages/a`) named
  // neither the project nor what to type instead.
  // A project that exists was told "no such project or task", though only
  // the task was missing.
  it.each([
    ['a#build', 'packages/a#build', 'no project is named a'],
    ['packages/b#build', 'packages/a#build', 'no project is named packages/b'],
    ['packages/a#biuld', 'packages/a#build', 'packages/a declares no task biuld'],
  ])('a pkg#task miss names the nearest declared one (%s)', (dep, meant, what) => {
    expect(() =>
      buildTaskGraph({
        projects: projects(
          project('packages/a', { build: cmd('a') }),
          project('packages/app', { test: { ...cmd('t'), dependsOn: [dep] } }),
        ),
        packageGraph: packageGraph({}),
        requested: [{ project: 'packages/app', task: 'test' }],
      }),
    ).toThrow(`packages/app#test: dependsOn ${dep}, but ${what}. Did you mean ${meant}?`)
  })

  // `packages/a#build` where packages/a is named `web` was offered
  // `packages/b#build`, nearest by spelling, though b's `build` is only
  // its default build: following it ran green without the edge.
  it('a pkg#task miss by directory names the project there', () => {
    expect(() =>
      buildTaskGraph({
        projects: projects(
          { name: 'web', dir: '/ws/packages/a', config: { tasks: { build: cmd('a') } } },
          {
            name: 'packages/b',
            dir: '/ws/packages/b',
            config: { tasks: { lint: cmd('l'), build: DEFAULT_BUILD } },
          },
          project('packages/app', { test: { ...cmd('t'), dependsOn: ['packages/a#build'] } }),
        ),
        packageGraph: packageGraph({}),
        requested: [{ project: 'packages/app', task: 'test' }],
      }),
    ).toThrow(
      'packages/app#test: dependsOn packages/a#build, but no project is named packages/a. Did you mean web#build?',
    )
  })

  it('a pkg#task miss never offers a default build', () => {
    expect(() =>
      buildTaskGraph({
        projects: projects(
          {
            name: 'packages/b',
            dir: '/ws/packages/b',
            config: { tasks: { lint: cmd('l'), build: DEFAULT_BUILD } },
          },
          project('packages/app', { test: { ...cmd('t'), dependsOn: ['packages/c#build'] } }),
        ),
        packageGraph: packageGraph({}),
        requested: [{ project: 'packages/app', task: 'test' }],
      }),
    ).toThrow(
      /no project is named packages\/c \(projects: [^)]*\) — name one of them, or remove packages\/c#build from dependsOn$/,
    )
  })

  it('detects a same-project task self-cycle', () => {
    expect(() =>
      buildTaskGraph({
        projects: projects(
          project('a', {
            build: { ...cmd('a'), dependsOn: ['build'] },
          }),
        ),
        packageGraph: packageGraph({}),
        requested: [{ project: 'a', task: 'build' }],
      }),
    ).toThrow(/dependsOn cycle/)
  })

  it('returns an empty graph when no projects are requested', () => {
    const nodes = buildTaskGraph({
      projects: projects(project('a', { build: cmd('echo') })),
      packageGraph: packageGraph({}),
      requested: [],
    })
    expect(nodes.size).toBe(0)
  })

  it('marks user-requested nodes; deps pulled in by dependsOn are not requested', () => {
    // B2 from real-world test: forwardArgs must not leak to dependencies.
    // The graph builder is the source of truth for which nodes were
    // explicitly asked for vs implicitly pulled.
    const nodes = buildTaskGraph({
      projects: projects(
        project('app', {
          build: { ...cmd('build app'), dependsOn: ['^build'] },
        }),
        project('lib', { build: cmd('build lib') }),
      ),
      packageGraph: packageGraph({ app: ['lib'] }),
      requested: [{ project: 'app', task: 'build' }],
    })
    expect(nodes.get('app#build')?.requested).toBe(true)
    expect(nodes.get('lib#build')?.requested).toBe(false)
  })

  it('a node added implicitly and then requested explicitly is promoted', () => {
    const nodes = buildTaskGraph({
      projects: projects(
        project('app', {
          build: { ...cmd('build app'), dependsOn: ['^build'] },
        }),
        project('lib', { build: cmd('build lib') }),
      ),
      packageGraph: packageGraph({ app: ['lib'] }),
      // `lib#build` is pulled in by app's dependsOn AND requested directly.
      requested: [
        { project: 'app', task: 'build' },
        { project: 'lib', task: 'build' },
      ],
    })
    expect(nodes.get('app#build')?.requested).toBe(true)
    expect(nodes.get('lib#build')?.requested).toBe(true)
  })

  it('excludeDependencies: "all" schedules only the requested task, and keeps the rest to key', () => {
    const nodes = buildTaskGraph({
      projects: projects(
        project('app', {
          build: {
            ...cmd('build app'),
            dependsOn: ['codegen', '^build'],
          },
          codegen: cmd('codegen'),
        }),
        project('lib', { build: cmd('build lib') }),
      ),
      packageGraph: packageGraph({ app: ['lib'] }),
      requested: [{ project: 'app', task: 'build' }],
    })
    const { keyOnly, dropped } = excludeDependencies(nodes, 'all')
    expect([...nodes.keys()]).toEqual(['app#build'])
    expect(nodes.get('app#build')?.deps).toEqual([])
    expect([...keyOnly.keys()].sort()).toEqual(['app#codegen', 'lib#build'])
    expect([...dropped]).toEqual([['app#build', ['app#codegen', 'lib#build']]])
  })

  it('excludeDependencies keeps an edge to a task the run schedules anyway (item 980)', () => {
    // `vx run build --all --exclude-dependencies`: both builds are
    // requested, so both run; dropping `^build` ran them unordered and
    // app read lib's output mid-rewrite, or the run before's.
    const graph = () =>
      buildTaskGraph({
        projects: projects(
          project('app', { build: { ...cmd('build app'), dependsOn: ['^build'] } }),
          project('lib', { build: cmd('build lib') }),
        ),
        packageGraph: packageGraph({ app: ['lib'] }),
        requested: [
          { project: 'app', task: 'build' },
          { project: 'lib', task: 'build' },
        ],
      })
    for (const exclude of ['all', ['build']] as const) {
      const nodes = graph()
      const { keyOnly, dropped } = excludeDependencies(nodes, exclude)
      expect({
        scheduled: [...nodes.keys()].sort(),
        appDeps: nodes.get('app#build')?.deps,
        keyOnly: [...keyOnly.keys()],
        dropped: [...dropped],
      }).toEqual({
        scheduled: ['app#build', 'lib#build'],
        appDeps: ['lib#build'],
        keyOnly: [],
        dropped: [],
      })
    }
  })

  it('excludeDependencies orders a task after what it reached through a dropped one (item 1019)', () => {
    // `test → gen → build`, `gen` excluded, `build` requested: dropping the
    // edge to `gen` left nothing ordering `test` after `build`, and the two
    // ran at once. The new edge orders and keys nothing (`orderOnly`).
    const graph = () =>
      buildTaskGraph({
        projects: projects(
          project('p', {
            test: { ...cmd('test'), dependsOn: ['gen'] },
            gen: { ...cmd('gen'), dependsOn: ['build'] },
            build: cmd('build'),
          }),
        ),
        packageGraph: packageGraph({ p: [] }),
        requested: [
          { project: 'p', task: 'test' },
          { project: 'p', task: 'build' },
        ],
      })
    for (const exclude of ['all', ['gen']] as const) {
      const nodes = graph()
      const { keyOnly, dropped } = excludeDependencies(nodes, exclude)
      expect({
        scheduled: [...nodes.keys()].sort(),
        testDeps: nodes.get('p#test')?.deps,
        orderOnly: nodes.get('p#test')?.orderOnly,
        buildOrderOnly: nodes.get('p#build')?.orderOnly,
        keyOnly: [...keyOnly.keys()],
        dropped: [...dropped],
      }).toEqual({
        scheduled: ['p#build', 'p#test'],
        testDeps: ['p#build'],
        orderOnly: ['p#build'],
        buildOrderOnly: undefined,
        keyOnly: ['p#gen'],
        dropped: [['p#test', ['p#gen']]],
      })
    }
  })

  it('excludeDependencies: name-list drops only matching edges in both self and deps', () => {
    const nodes = buildTaskGraph({
      projects: projects(
        project('app', {
          build: {
            ...cmd('build app'),
            dependsOn: ['codegen', '^build'],
          },
          codegen: cmd('codegen'),
        }),
        project('lib', { build: cmd('build lib') }),
      ),
      packageGraph: packageGraph({ app: ['lib'] }),
      requested: [{ project: 'app', task: 'build' }],
    })
    const { keyOnly, dropped } = excludeDependencies(nodes, ['build'])
    // build edge to lib#build is dropped, but the same-project codegen edge stays.
    expect(nodes.has('lib#build')).toBe(false)
    expect(nodes.get('app#build')?.deps).toEqual(['app#codegen'])
    expect([...keyOnly.keys()]).toEqual(['lib#build'])
    expect([...dropped]).toEqual([['app#build', ['lib#build']]])
  })

  // Item 894: a group is its members, so its own edges survive the flag.
  // Before, `vx run ci --exclude-dependencies` scheduled the group alone
  // and the run ran nothing, exit 0.
  const groupGraph = () =>
    buildTaskGraph({
      projects: projects(
        project('app', {
          build: cmd('build'),
          lint: cmd('lint'),
          test: { ...cmd('test'), dependsOn: ['build'] },
          ci: { dependsOn: ['lint', 'test'] },
          all: { dependsOn: ['ci'] },
        }),
      ),
      packageGraph: packageGraph({ app: [] }),
      requested: [{ project: 'app', task: 'all' }],
    })

  it('excludeDependencies: "all" runs a group\'s members, nested groups too, without their dependencies', () => {
    const nodes = groupGraph()
    const { keyOnly, dropped } = excludeDependencies(nodes, 'all')
    expect({
      scheduled: [...nodes.keys()].sort(),
      keyOnly: [...keyOnly.keys()],
      dropped: [...dropped],
    }).toEqual({
      scheduled: ['app#all', 'app#ci', 'app#lint', 'app#test'],
      keyOnly: ['app#build'],
      dropped: [['app#test', ['app#build']]],
    })
  })

  it('CONTROL: a name list drops the group member it names, like any edge', () => {
    const nodes = groupGraph()
    const { keyOnly, dropped } = excludeDependencies(nodes, ['lint', 'build'])
    expect({
      scheduled: [...nodes.keys()].sort(),
      keyOnly: [...keyOnly.keys()].sort(),
      dropped: Object.fromEntries(dropped),
    }).toEqual({
      scheduled: ['app#all', 'app#ci', 'app#test'],
      keyOnly: ['app#build', 'app#lint'],
      dropped: { 'app#ci': ['app#lint'], 'app#test': ['app#build'] },
    })
  })

  // ─── dependsOn rejects wildcards/negation; inputs.tasks accepts ──
  //
  // Turbo and Nx draw the same line: dependsOn adds edges to the
  // graph (must resolve to a concrete target) while inputs.tasks
  // FILTERS upstream cache contributions (filtering wildcards and
  // negation makes sense). Pin the asymmetric rule with a parametric
  // table so a regression on either side is obvious.
  describe('dependsOn rejects filter-only forms (`*`, `^*`, `!name`)', () => {
    const cases: Array<{ form: string; reason: RegExp }> = [
      { form: '*', reason: /wildcard/i },
      { form: '^*', reason: /wildcard/i },
      { form: '!build', reason: /negation/i },
      { form: '!^build', reason: /negation/i },
      { form: '!pkg#build', reason: /negation/i },
    ]
    for (const { form, reason } of cases) {
      it(`rejects dependsOn: ['${form}']`, () => {
        expect(() =>
          buildTaskGraph({
            projects: projects(project('app', { build: { ...cmd('x'), dependsOn: [form] } })),
            packageGraph: packageGraph({}),
            requested: [{ project: 'app', task: 'build' }],
          }),
        ).toThrow(reason)
      })
    }
  })

  it('inputs.tasks accepts the same forms dependsOn rejects', () => {
    // The graph builder ignores inputs.tasks entirely (it's a
    // cache-key filter, not an edge source). So passing wildcards /
    // negation through inputs.tasks must succeed without
    // touching the dependsOn validation.
    const nodes = buildTaskGraph({
      projects: projects(
        project('app', {
          build: {
            ...cmd('build'),
            inputs: { files: [], tasks: ['*', '^*', '!build', '!^build', '!lib#build'] },
            outputs: { files: [] },
            cache: true,
          },
        }),
      ),
      packageGraph: packageGraph({}),
      requested: [{ project: 'app', task: 'build' }],
    })
    expect(nodes.has('app#build')).toBe(true)
  })

  // ─── dependsOn PARTIAL patterns (`build.*`, `^build.*`) — Nx 19.5 parity ──
  describe('dependsOn task-name patterns', () => {
    it("expands 'lint.*' to every other same-project match, never itself", () => {
      const nodes = buildTaskGraph({
        projects: projects(
          project('app', {
            lint: { dependsOn: ['lint.*'] }, // group task
            'lint.oxlint': cmd('oxlint'),
            'lint.oxfmt': cmd('oxfmt'),
            'lint.oxfmt.fix': cmd('oxfmt fix'), // deeper namespace still matches lint.*
            build: cmd('build'), // non-matching sibling
          }),
        ),
        packageGraph: packageGraph({}),
        requested: [{ project: 'app', task: 'lint' }],
      })
      expect(nodes.get('app#lint')?.deps).toEqual([
        'app#lint.oxfmt',
        'app#lint.oxfmt.fix',
        'app#lint.oxlint',
      ])
      expect(nodes.has('app#build')).toBe(false)
    })

    it("a pattern matching the declaring task skips it (no self-cycle) — 'build.*' on build.all", () => {
      const nodes = buildTaskGraph({
        projects: projects(
          project('app', {
            'build.all': { dependsOn: ['build.*'] },
            'build.bin': cmd('bin'),
            'build.lib': cmd('lib'),
          }),
        ),
        packageGraph: packageGraph({}),
        requested: [{ project: 'app', task: 'build.all' }],
      })
      expect(nodes.get('app#build.all')?.deps).toEqual(['app#build.bin', 'app#build.lib'])
    })

    it('zero matches is legal — a preset-spread pattern needs no match here', () => {
      const nodes = buildTaskGraph({
        projects: projects(project('app', { test: { ...cmd('test'), dependsOn: ['codegen.*'] } })),
        packageGraph: packageGraph({}),
        requested: [{ project: 'app', task: 'test' }],
      })
      expect(nodes.get('app#test')?.deps).toEqual([])
    })

    it("'^build.*' edges to ALL matching tasks of the nearest holder and stops there", () => {
      const nodes = buildTaskGraph({
        projects: projects(
          project('app', { test: { ...cmd('test'), dependsOn: ['^build.*'] } }),
          // lib declares two matches — both get edges; walk stops at lib.
          project('lib', {
            'build.js': cmd('js'),
            'build.dts': cmd('dts'),
            lint: cmd('lint'),
          }),
          // deeper holds a match too, but lib is the nearest holder on this path.
          project('deeper', { 'build.js': cmd('deep') }),
        ),
        packageGraph: packageGraph({ app: ['lib'], lib: ['deeper'] }),
        requested: [{ project: 'app', task: 'test' }],
      })
      expect(nodes.get('app#test')?.deps).toEqual(['lib#build.dts', 'lib#build.js'])
      expect(nodes.has('deeper#build.js')).toBe(false)
    })

    it("'^build.*' passes through a dep with no matching task (sparse bridging)", () => {
      const nodes = buildTaskGraph({
        projects: projects(
          project('app', { test: { ...cmd('test'), dependsOn: ['^build.*'] } }),
          project('bridge', { lint: cmd('lint') }), // no build.* — pass through
          project('deep', { 'build.wasm': cmd('wasm') }),
        ),
        packageGraph: packageGraph({ app: ['bridge'], bridge: ['deep'] }),
        requested: [{ project: 'app', task: 'test' }],
      })
      expect(nodes.get('app#test')?.deps).toEqual(['deep#build.wasm'])
    })

    it('--exclude-dependencies filters expanded matches by their concrete name', () => {
      const nodes = buildTaskGraph({
        projects: projects(
          project('app', {
            lint: { dependsOn: ['lint.*'] },
            'lint.oxlint': cmd('oxlint'),
            'lint.oxfmt': cmd('oxfmt'),
          }),
        ),
        packageGraph: packageGraph({}),
        requested: [{ project: 'app', task: 'lint' }],
      })
      excludeDependencies(nodes, ['lint.oxfmt'])
      expect(nodes.get('app#lint')?.deps).toEqual(['app#lint.oxlint'])
    })

    it("--exclude-dependencies filters a '^pattern' expansion by concrete name, and a holder still stops the walk", () => {
      // The self-pattern twin above held; this branch did not (item 645):
      // the per-name filter in the `^build.*` expansion survived the whole
      // core suite. One excluded match drops only that edge; excluding
      // EVERY match leaves no edge and still no pass-through, because
      // holder-ness is about declaration, not about what survives the
      // filter.
      const graph = (exclude: string[]) => {
        const nodes = buildTaskGraph({
          projects: projects(
            project('app', { test: { ...cmd('test'), dependsOn: ['^build.*'] } }),
            project('lib', { 'build.js': cmd('js'), 'build.dts': cmd('dts') }),
            project('deeper', { 'build.js': cmd('deep') }),
          ),
          packageGraph: packageGraph({ app: ['lib'], lib: ['deeper'] }),
          requested: [{ project: 'app', task: 'test' }],
        })
        excludeDependencies(nodes, exclude)
        return nodes
      }
      const one = graph(['build.dts'])
      expect([one.get('app#test')?.deps, one.has('lib#build.dts')]).toEqual([
        ['lib#build.js'],
        false,
      ])
      const all = graph(['build.js', 'build.dts'])
      expect([all.get('app#test')?.deps, all.has('deeper#build.js')]).toEqual([[], false])
    })

    it('rejects a pattern in the pkg#task form with a clear error', () => {
      expect(() =>
        buildTaskGraph({
          projects: projects(
            project('app', { build: { ...cmd('x'), dependsOn: ['lib#build.*'] } }),
            project('lib', { 'build.js': cmd('js') }),
          ),
          packageGraph: packageGraph({ app: ['lib'] }),
          requested: [{ project: 'app', task: 'build' }],
        }),
      ).toThrow(/patterns are not supported in the "pkg#task" form/)
    })

    it('mixed exact + pattern naming the same target contributes ONE edge', () => {
      const nodes = buildTaskGraph({
        projects: projects(
          project('app', {
            top: { dependsOn: ['build.a', 'build.*'] },
            'build.a': cmd('a'),
            'build.b': cmd('b'),
          }),
        ),
        packageGraph: packageGraph({}),
        requested: [{ project: 'app', task: 'top' }],
      })
      // No duplicate: a doubled edge would double-fold build.a's hash into
      // top's cache key and print the DOT edge twice.
      expect(nodes.get('app#top')?.deps).toEqual(['app#build.a', 'app#build.b'])
    })

    it("'*' is literal only as a metacharacter — dots in names never widen the match", () => {
      const nodes = buildTaskGraph({
        projects: projects(
          project('app', {
            all: { dependsOn: ['build.x*'] },
            'build.x1': cmd('x1'),
            // A '.' regex metachar bug would match this via 'build.x*' → /^build.x.*$/
            // with an UNescaped dot also matching 'buildAx1' — pin the escape.
            buildAx1: cmd('bad'),
          }),
        ),
        packageGraph: packageGraph({}),
        requested: [{ project: 'app', task: 'all' }],
      })
      expect(nodes.get('app#all')?.deps).toEqual(['app#build.x1'])
    })

    // nx#36498: a task name holding `[`, `]` or `/` (a route path in a
    // generated target) was read as a pattern and linked nothing.
    it('names holding brackets and slashes are literal, exact or inside a pattern', () => {
      const tasks = {
        't--plain': cmd('p'),
        't--src/app/[id]/page': cmd('r'),
        // What the bracket would match as a character class, were it one.
        't--src/app/i/page': cmd('bad'),
      }
      const nodes = buildTaskGraph({
        projects: projects(
          project('app', {
            ...tasks,
            all: { dependsOn: ['t--plain', 't--src/app/[id]/page'] },
            pat: { dependsOn: ['t--*'] },
            route: { dependsOn: ['t--src/app/[id]/*'] },
          }),
        ),
        packageGraph: packageGraph({}),
        requested: [
          { project: 'app', task: 'all' },
          { project: 'app', task: 'pat' },
          { project: 'app', task: 'route' },
        ],
      })
      expect(nodes.get('app#all')?.deps).toEqual(['app#t--plain', 'app#t--src/app/[id]/page'])
      expect([...(nodes.get('app#pat')?.deps ?? [])].sort()).toEqual([
        'app#t--plain',
        'app#t--src/app/[id]/page',
        'app#t--src/app/i/page',
      ])
      expect(nodes.get('app#route')?.deps).toEqual(['app#t--src/app/[id]/page'])
    })
  })
})

const group = (deps: string[]): TaskConfig => ({ dependsOn: deps })

// nx#32779: `^biuld`, a name no project declares, resolved to no edges and the
// run went green, where a misspelled same-project name or `pkg#task` throws. A
// `^name` SOME project declares stays legal with no holder — a preset spreads
// `^build` over projects whose deps lack it — but one NOTHING declares can
// only be a typo.
describe('a ^name no project declares is refused (nx#32779)', () => {
  const caught = (fn: () => unknown): unknown => {
    try {
      fn()
    } catch (err) {
      return err
    }
    return undefined
  }
  const typo = (deps: string[] = ['^biuld']) =>
    projects(
      project('app', { typo: { ...cmd('t'), dependsOn: deps } }),
      project('cart', { build: cmd('b') }),
    )
  const request = [{ project: 'app', task: 'typo' }]

  it('refuses ^biuld when no project in the workspace declares biuld', () => {
    const err = caught(() =>
      buildTaskGraph({
        projects: typo(),
        packageGraph: packageGraph({ app: ['cart'] }),
        requested: request,
      }),
    )
    expect(err).toBeInstanceOf(UserError)
    expect((err as Error).message).toBe(
      'app#typo: dependsOn ^biuld but no project in the workspace declares biuld. Did you mean ^build?',
    )
  })

  it("names the project's own task a same-project typo meant", () => {
    const err = caught(() =>
      buildTaskGraph({
        projects: projects(
          project('app', { lint: cmd('l'), typo: { ...cmd('t'), dependsOn: ['lnt'] } }),
        ),
        packageGraph: packageGraph({ app: [] }),
        requested: request,
      }),
    )
    expect((err as Error).message).toBe(
      'app#typo: dependsOn app#lnt but no such task is declared. Did you mean lint?',
    )
  })

  it('a ^name declared only off the dependency path plans, with no edge', () => {
    // app depends on cart alone; `web` declares build and is nobody's dep.
    const nodes = buildTaskGraph({
      projects: projects(
        project('app', { test: { ...cmd('t'), dependsOn: ['^build'] } }),
        project('cart', { lint: cmd('l') }),
        project('web', { build: cmd('b') }),
      ),
      packageGraph: packageGraph({ app: ['cart'] }),
      requested: [{ project: 'app', task: 'test' }],
    })
    expect([...nodes.keys()]).toEqual(['app#test'])
    expect(nodes.get('app#test')?.deps).toEqual([])
  })

  // Turbo's scheduler test grew a `side-quest` cluster (vercel/turborepo
  // 7ceef2fe2): a task that depends on the build tree is not part of it.
  it('a declared task that depends on the requested tree is not scheduled', () => {
    const nodes = buildTaskGraph({
      projects: projects(
        project('app', {
          build: { ...cmd('b'), dependsOn: ['^build'] },
          side: { ...cmd('s'), dependsOn: ['build', '^build'] },
        }),
        project('lib', { build: cmd('b'), side: { ...cmd('s'), dependsOn: ['build'] } }),
      ),
      packageGraph: packageGraph({ app: ['lib'] }),
      requested: [{ project: 'app', task: 'build' }],
    })
    expect([...nodes.keys()].sort()).toEqual(['app#build', 'lib#build'])
  })

  it('a leaf that declares the name itself plans (the preset-spread shape)', () => {
    const nodes = buildTaskGraph({
      projects: projects(project('leaf', { build: { ...cmd('b'), dependsOn: ['^build'] } })),
      packageGraph: packageGraph({}),
      requested: [{ project: 'leaf', task: 'build' }],
    })
    expect([...nodes.keys()]).toEqual(['leaf#build'])
    expect(nodes.get('leaf#build')?.deps).toEqual([])
  })

  it('a ^pattern that matches nothing anywhere plans, as a same-project one does', () => {
    const nodes = buildTaskGraph({
      projects: typo(['^biuld.*']),
      packageGraph: packageGraph({ app: ['cart'] }),
      requested: request,
    })
    expect([...nodes.keys()]).toEqual(['app#typo'])
    expect(nodes.get('app#typo')?.deps).toEqual([])
  })

  it('a caller whose projects are a scoped load is handed the name instead', () => {
    const handed: Array<[string, string]> = []
    const nodes = buildTaskGraph({
      projects: typo(['^biuld', '^build']),
      packageGraph: packageGraph({ app: ['cart'] }),
      requested: request,
      undeclaredDeps: (id, name) => handed.push([id, name]),
    })
    expect(handed).toEqual([['app#typo', 'biuld']])
    expect(nodes.get('app#typo')?.deps).toEqual(['cart#build'])
  })
})

describe('the request helpers dedupe (item 646)', () => {
  // Both doc comments claimed it and nothing held either: deleting each
  // `seen` check survived the whole core suite.
  it('expandRequested: `vx run build app#build` is ONE entry, not two', () => {
    const ps = projects(project('app', { build: cmd('b') }))
    expect(expandRequested(['build', 'app#build'], ['app'], ps)).toEqual([
      { project: 'app', task: 'build' },
    ])
  })

  it('unresolvedRequests: `vx run x x` names x once', () => {
    const ps = projects(project('app', { build: cmd('b') }))
    expect(unresolvedRequests(['x', 'x', 'app#y', 'app#y'], ['app'], ps)).toEqual(['x', 'app#y'])
  })

  it('a name Object.prototype carries is no task unless the config declares it (item 897)', () => {
    const ps = projects(project('app', { build: cmd('b') }))
    expect(
      unresolvedRequests(['constructor', 'app#toString', 'app#hasOwnProperty'], ['app'], ps),
    ).toEqual(['constructor', 'app#toString', 'app#hasOwnProperty'])
    expect(expandRequested(['constructor', 'app#toString'], ['app'], ps)).toEqual([])
    // CONTROL: a task the config does name `constructor` is one.
    const own = projects(project('app', { constructor: cmd('c') }))
    expect(expandRequested(['constructor'], ['app'], own)).toEqual([
      { project: 'app', task: 'constructor' },
    ])
    expect(unresolvedRequests(['constructor'], ['app'], own)).toEqual([])
  })
})

describe('splitTaskId', () => {
  it('splits on the FIRST #, so a task name holding one round-trips', () => {
    // Deleting the first-`#` rule (a `lastIndexOf`) survived the whole
    // core suite (item 646): the pin the doc comment cites is on the
    // dependency-spec side, not on this inverse. One row, one home —
    // the cache's run history read a private copy until 646.
    expect([splitTaskId('a#b#c'), splitTaskId('a#b'), splitTaskId('a')]).toEqual([
      ['a', 'b#c'],
      ['a', 'b'],
      ['a', ''],
    ])
  })
})

describe('checkGraph re-derives the addition marks (item 981)', () => {
  it('drops a mark whose edge and overlap a later edit took away', () => {
    const nodes = buildTaskGraph({
      projects: projects(
        project('a', {
          gen: {
            ...cmd('gen'),
            inputs: { files: [] },
            outputs: { files: ['dist/**'] },
            cache: true,
          },
          extra: {
            ...cmd('extra'),
            dependsOn: ['gen'],
            inputs: { files: [] },
            outputs: { files: ['dist/**'] },
            cache: true,
          },
        }),
      ),
      packageGraph: packageGraph({}),
      requested: [{ project: 'a', task: 'extra' }],
      rules: { exclusiveOutputs: false },
    })
    const extra = nodes.get('a#extra')!
    expect(extra.addsToOutputsOf).toEqual(['a#gen'])
    // A `graph` plugin's edit: no edge, and outputs that no longer overlap.
    extra.deps = []
    extra.config = {
      ...extra.config,
      inputs: { files: [] },
      outputs: { files: ['out/**'] },
      cache: true,
    }
    checkGraph(nodes, undefined, { exclusiveOutputs: false })
    expect([extra.addsToOutputsOf, nodes.get('a#gen')!.outputsAddedToBy]).toEqual([
      undefined,
      undefined,
    ])
  })
})

describe('checkGraph after a graph plugin', () => {
  // A plugin's repeated edge folded the upstream into the key twice and
  // left a held server waiting on one answer too many: the run never settled.
  it('drops a repeated edge, keeping the order of the rest', () => {
    const nodes = buildTaskGraph({
      projects: projects(project('a', { x: cmd('x'), y: cmd('y'), z: cmd('z') })),
      packageGraph: packageGraph({}),
      requested: [
        { project: 'a', task: 'x' },
        { project: 'a', task: 'y' },
        { project: 'a', task: 'z' },
      ],
    })
    const z = nodes.get('a#z')!
    z.deps = ['a#y', 'a#x', 'a#y']
    checkGraph(nodes)
    expect(z.deps).toEqual(['a#y', 'a#x'])
  })
})

describe('detectCycle skips a finished node', () => {
  it('a chain of forty stacked diamonds is walked once per node, not once per path', () => {
    // The BLACK skip in the cycle detector is the difference between one
    // visit per node and 2^40 (deleting it survived the whole core suite,
    // item 646: nothing in it stacks diamonds). Each level's two branches
    // rejoin one level down, so without the skip the rejoin node is
    // re-walked once per path above it; with it the walk is linear. A
    // wall-clock bound only decides which side of "never" this lands on.
    const tasks: Record<string, TaskConfig> = {}
    const levels = 40
    for (let i = 0; i < levels; i++) {
      tasks[`d${i}`] = { dependsOn: [`l${i}`, `r${i}`] }
      const below = i + 1 < levels ? [`d${i + 1}`] : []
      tasks[`l${i}`] = { ...cmd('l'), dependsOn: below }
      tasks[`r${i}`] = { ...cmd('r'), dependsOn: below }
    }
    const started = performance.now()
    const nodes = buildTaskGraph({
      projects: projects(project('app', tasks)),
      packageGraph: packageGraph({}),
      requested: [{ project: 'app', task: 'd0' }],
    })
    const elapsed = performance.now() - started
    expect([nodes.size, elapsed < 5_000]).toEqual([levels * 3, true])
  })
})

describe('markSurfacedDeps', () => {
  const surfaced = (nodes: Map<string, { surfaced?: boolean }>): string[] =>
    [...nodes.entries()]
      .filter(([, n]) => n.surfaced === true)
      .map(([id]) => id)
      .sort()

  it('descends through nested same-project groups to the first real tasks', () => {
    // build (group) → build.bun (group) → build.bun.{x,y} (real).
    const nodes = buildTaskGraph({
      projects: projects(
        project('app', {
          build: group(['build.bun']),
          'build.bun': group(['build.bun.x', 'build.bun.y']),
          'build.bun.x': cmd('compile x'),
          'build.bun.y': cmd('compile y'),
        }),
      ),
      packageGraph: packageGraph({}),
      requested: [{ project: 'app', task: 'build' }],
    })
    expect(markSurfacedDeps(nodes)).toBe(2)
    expect(surfaced(nodes)).toEqual(['app#build.bun.x', 'app#build.bun.y'])
    // The intermediate group is never surfaced.
    expect(nodes.get('app#build.bun')?.surfaced).toBeUndefined()
  })

  it('never leaves the requested project (no `^`/cross-project deps)', () => {
    // build deps on a same-project real task, a workspace dep (^build),
    // and a same-project group whose only dep is cross-project.
    const nodes = buildTaskGraph({
      projects: projects(
        project('app', {
          build: group(['compile', '^build', 'checks']),
          compile: cmd('compile app'),
          checks: group(['lib#lint']),
        }),
        project('lib', { build: cmd('build lib'), lint: cmd('lint lib') }),
      ),
      packageGraph: packageGraph({ app: ['lib'] }),
      requested: [{ project: 'app', task: 'build' }],
    })
    markSurfacedDeps(nodes)
    // Only the same-project real task surfaces; lib#build (^) and
    // lib#lint (reached through a group but cross-project) do not.
    expect(surfaced(nodes)).toEqual(['app#compile'])
  })

  it('does not descend past a real task into its own deps', () => {
    const nodes = buildTaskGraph({
      projects: projects(
        project('app', {
          build: group(['compile']),
          compile: { ...cmd('compile'), dependsOn: ['codegen'] },
          codegen: cmd('codegen'),
        }),
      ),
      packageGraph: packageGraph({}),
      requested: [{ project: 'app', task: 'build' }],
    })
    markSurfacedDeps(nodes)
    // compile is the first real task; its own dep codegen stays hidden.
    expect(surfaced(nodes)).toEqual(['app#compile'])
  })

  // buildTaskGraph refuses a cycle, so the back edge is added by hand:
  // markSurfacedDeps is exported and its own `visited` set is what ends
  // the walk, whoever built the map.
  it('two same-project groups that depend on each other terminate and surface only their real tasks', () => {
    const nodes = buildTaskGraph({
      projects: projects(
        project('app', {
          a: group(['b', 'x']),
          b: group(['y']),
          x: cmd('x'),
          y: cmd('y'),
        }),
      ),
      packageGraph: packageGraph({}),
      requested: [
        { project: 'app', task: 'a' },
        { project: 'app', task: 'b' },
      ],
    })
    nodes.get('app#b')!.deps.push('app#a')
    expect(markSurfacedDeps(nodes)).toBe(2)
    expect(surfaced(nodes)).toEqual(['app#x', 'app#y'])
  })

  it('surfaces nothing for a requested non-group task', () => {
    const nodes = buildTaskGraph({
      projects: projects(
        project('app', {
          build: { ...cmd('build'), dependsOn: ['compile'] },
          compile: cmd('compile'),
        }),
      ),
      packageGraph: packageGraph({}),
      requested: [{ project: 'app', task: 'build' }],
    })
    expect(markSurfacedDeps(nodes)).toBe(0)
  })
})

// Nx pins `should create deterministic task graphs regardless of target
// order` because its pass-through nodes (a dependency without the target)
// once took a different shape depending on which target was processed
// first. vx's frontier walk has no such node, but nothing said so: the
// graph a cache key is derived from must not depend on the order tasks
// were requested or projects were discovered.
describe('buildTaskGraph — order invariance (Nx parity)', () => {
  const app1 = project('app1', {
    test: { ...cmd('t'), dependsOn: ['^test', '^lint'] },
    lint: { ...cmd('l'), dependsOn: ['^lint'] },
  })
  const lib1 = project('lib1', {}) // no tasks at all: the pass-through
  const lib2 = project('lib2', { test: cmd('t'), lint: cmd('l') })
  const lib3 = project('lib3', { lint: cmd('l') })
  const graph = packageGraph({ app1: ['lib1'], lib1: ['lib2', 'lib3'] })

  const shape = (
    entries: ProjectEntry[],
    tasks: string[],
  ): { ids: string[]; deps: Record<string, string[]>; requested: string[]; surfaced: number } => {
    const ps = projects(...entries)
    const requested = expandRequested(tasks, [...ps.keys()], ps)
    const nodes = buildTaskGraph({ projects: ps, packageGraph: graph, requested })
    const surfaced = markSurfacedDeps(nodes)
    const ids = [...nodes.keys()].sort()
    const deps: Record<string, string[]> = {}
    for (const id of ids) deps[id] = [...nodes.get(id)!.deps].sort()
    return {
      ids,
      deps,
      requested: ids.filter((id) => nodes.get(id)!.requested),
      surfaced,
    }
  }

  it('the same graph regardless of request order and discovery order', () => {
    const a = shape([app1, lib1, lib2, lib3], ['test', 'lint'])
    const b = shape([app1, lib1, lib2, lib3], ['lint', 'test'])
    const c = shape([lib3, lib2, lib1, app1], ['test', 'lint'])
    expect(b).toEqual(a)
    expect(c).toEqual(a)
    // And the shape is the sparse one Nx's fixture exercises: lib1 declares
    // nothing, so app1's `^test` bridges through it to lib2 and its `^lint`
    // to lib2 and lib3.
    expect(a.deps['app1#test']).toEqual(['lib2#lint', 'lib2#test', 'lib3#lint'])
    expect(a.deps['app1#lint']).toEqual(['lib2#lint', 'lib3#lint'])
    expect(a.ids).toEqual(['app1#lint', 'app1#test', 'lib2#lint', 'lib2#test', 'lib3#lint'])
  })
})

// Nx's cycle matrix (create-task-graph.spec.ts): the shapes where a
// package cycle, a pass-through project and a task cycle meet. vx's rule is
// one line — a TASK cycle is refused at build, a PACKAGE cycle that makes no
// task cycle is not — and the nearest-holder walk seeded with the declaring
// project is what keeps the second from being reported as the first. The
// 2026-07-26 wrap-back bug lived in exactly this family.
describe('buildTaskGraph — cycle topologies (Nx parity)', () => {
  const holder = (deps: string[] = ['^build']) => ({ build: { ...cmd('b'), dependsOn: deps } })
  const build = (name: string) => ({ project: name, task: 'build' })

  it('a task cycle through every project is refused', () => {
    expect(() =>
      buildTaskGraph({
        projects: projects(
          project('lib1', holder()),
          project('lib2', holder()),
          project('lib3', holder()),
          project('lib4', holder()),
        ),
        packageGraph: packageGraph({
          lib1: ['lib2'],
          lib2: ['lib3'],
          lib3: ['lib4'],
          lib4: ['lib1'],
        }),
        requested: [build('lib1')],
      }),
    ).toThrow(/dependsOn cycle/)
  })

  it('a task cycle that bridges a project without the task is still refused', () => {
    expect(() =>
      buildTaskGraph({
        projects: projects(
          project('lib1', holder()),
          project('lib2', holder()),
          project('lib3', {}),
          project('lib4', holder()),
        ),
        packageGraph: packageGraph({
          lib1: ['lib2'],
          lib2: ['lib3'],
          lib3: ['lib4'],
          lib4: ['lib1'],
        }),
        requested: [build('lib1')],
      }),
    ).toThrow(/dependsOn cycle/)
  })

  it('a package cycle that wraps back through pass-through projects is no task cycle', () => {
    // lib1:build → lib2 → lib3 → lib1: the walk from lib1 passes through both
    // and meets lib1 again, which it seeded — no edge, no self-dependency.
    const nodes = buildTaskGraph({
      projects: projects(project('lib1', holder()), project('lib2', {}), project('lib3', {})),
      packageGraph: packageGraph({ lib1: ['lib2'], lib2: ['lib3'], lib3: ['lib1'] }),
      requested: [build('lib1')],
    })
    expect([...nodes.keys()]).toEqual(['lib1#build'])
    expect(nodes.get('lib1#build')?.deps).toEqual([])
  })

  it('a package cycle between projects that makes no task cycle builds', () => {
    // app1:build → app2 ↔ app3:build — app2 declares nothing.
    const nodes = buildTaskGraph({
      projects: projects(project('app1', holder()), project('app2', {}), project('app3', holder())),
      packageGraph: packageGraph({ app1: ['app2'], app2: ['app3'], app3: ['app2'] }),
      requested: [build('app1')],
    })
    expect([...nodes.keys()].sort()).toEqual(['app1#build', 'app3#build'])
    expect(nodes.get('app1#build')?.deps).toEqual(['app3#build'])
    expect(nodes.get('app3#build')?.deps).toEqual([])
  })

  it('two disjoint package cycles in one graph build, each resolved on its own', () => {
    // app1 → app2 ↔ app3 → app4 and app5 → app6 ↔ app7 → app8; app2 and
    // app6 declare nothing.
    const nodes = buildTaskGraph({
      projects: projects(
        project('app1', holder()),
        project('app2', {}),
        project('app3', holder()),
        project('app4', holder()),
        project('app5', holder()),
        project('app6', {}),
        project('app7', holder()),
        project('app8', holder()),
      ),
      packageGraph: packageGraph({
        app1: ['app2'],
        app2: ['app3'],
        app3: ['app2', 'app4'],
        app5: ['app6'],
        app6: ['app7'],
        app7: ['app6', 'app8'],
      }),
      requested: [build('app1'), build('app5')],
    })
    const deps = Object.fromEntries([...nodes.values()].map((n) => [n.id, [...n.deps].sort()]))
    expect(deps).toEqual({
      'app1#build': ['app3#build'],
      'app3#build': ['app4#build'],
      'app4#build': [],
      'app5#build': ['app7#build'],
      'app7#build': ['app8#build'],
      'app8#build': [],
    })
  })

  // The default `build` the loader gives a project that declares none
  // (orchestrator/projects.ts): the one keyed group.
  const defaultBuild = {
    build: {
      dependsOn: ['^build'],
      inputs: { files: ['**'] },
      outputs: { files: [] },
      cache: true,
    } as TaskConfig,
  }
  const depsOf = (nodes: Map<string, TaskNode>) =>
    Object.fromEntries([...nodes.values()].map((n) => [n.id, [...n.deps].sort()]))

  it('default builds on a package cycle make no task cycle', () => {
    // The pass-through row above, as a run loads it: lib2 and lib3 carry
    // the default build, and lib1 → lib2 → lib3 → lib1 was refused.
    const nodes = buildTaskGraph({
      projects: projects(
        project('lib1', holder()),
        project('lib2', defaultBuild),
        project('lib3', defaultBuild),
      ),
      packageGraph: packageGraph({ lib1: ['lib2'], lib2: ['lib3'], lib3: ['lib1'] }),
      requested: [build('lib1'), build('lib2'), build('lib3')],
    })
    expect(depsOf(nodes)).toEqual({
      'lib1#build': ['lib2#build', 'lib3#build'],
      'lib2#build': [],
      'lib3#build': [],
    })
  })

  it('a default build on a cycle keeps the builds behind it for its dependants', () => {
    // d → p ↔ t → c, p with the default build: d still reaches t's build
    // (the walk goes on past p) and p still reaches c's (it passes t).
    const nodes = buildTaskGraph({
      projects: projects(
        project('d', holder()),
        project('p', defaultBuild),
        project('t', holder()),
        project('c', holder()),
      ),
      packageGraph: packageGraph({ d: ['p'], p: ['t'], t: ['p', 'c'] }),
      requested: [build('d'), build('p')],
    })
    expect(depsOf(nodes)).toEqual({
      'd#build': ['p#build', 't#build'],
      'p#build': ['c#build'],
      't#build': ['c#build', 'p#build'],
      'c#build': [],
    })
  })

  it('a default build on a cycle keeps the edge to a build that never reaches it', () => {
    // p ↔ t → c, t's build on no `^build`: nothing makes t#build wait for
    // p#build, so p#build (and p#test behind it) waits for t#build and
    // folds its key, and stops there as at any holder. Passed through,
    // p#test ran beside t#build and hit after t changed.
    const nodes = buildTaskGraph({
      projects: projects(
        project('p', { ...defaultBuild, test: { ...cmd('t'), dependsOn: ['build'] } }),
        project('t', holder([])),
        project('c', holder()),
      ),
      packageGraph: packageGraph({ p: ['t'], t: ['p', 'c'] }),
      requested: [{ project: 'p', task: 'test' }],
    })
    expect(depsOf(nodes)).toEqual({
      'p#test': ['p#build', 't#build'],
      'p#build': ['t#build'],
      't#build': [],
    })
  })

  it('a default build on a cycle passes a build that reaches it through another task', () => {
    // t#build → t#gen → ^build reaches p#build, so p#build takes no edge
    // back, and a t#build only that edge would have added is not run.
    const tasks = {
      build: { ...cmd('b'), dependsOn: ['gen'] },
      gen: { ...cmd('g'), dependsOn: ['^build'] },
    }
    const only = buildTaskGraph({
      projects: projects(project('p', defaultBuild), project('t', tasks)),
      packageGraph: packageGraph({ p: ['t'], t: ['p'] }),
      requested: [build('p')],
    })
    expect(depsOf(only)).toEqual({ 'p#build': [] })
    const both = buildTaskGraph({
      projects: projects(project('p', defaultBuild), project('t', tasks)),
      packageGraph: packageGraph({ p: ['t'], t: ['p'] }),
      requested: [build('p'), build('t')],
    })
    expect(depsOf(both)).toEqual({
      'p#build': [],
      't#build': ['t#gen'],
      't#gen': ['p#build'],
    })
  })

  it('an edge by name to a default build on a cycle goes on past it, as ^build does', () => {
    // a ↔ b, both on the default build: neither build can fold the other,
    // so a#test on `build` folded a's files alone and hit after b changed.
    // c names a#build across projects, the same way.
    const nodes = buildTaskGraph({
      projects: projects(
        project('a', { ...defaultBuild, test: { ...cmd('t'), dependsOn: ['build'] } }),
        project('b', defaultBuild),
        project('c', holder(['a#build'])),
      ),
      packageGraph: packageGraph({ a: ['b'], b: ['a'] }),
      requested: [{ project: 'a', task: 'test' }, build('c')],
    })
    expect(depsOf(nodes)).toEqual({
      'a#test': ['a#build', 'b#build'],
      'a#build': [],
      'b#build': [],
      'c#build': ['a#build', 'b#build'],
    })
  })

  it('inputs.tasks naming a default build on a cycle folds the edges past it', () => {
    // `['build']` and `['a#build']` selected a#build alone, which folds
    // nothing of b: the edge past it to b#build was dropped from the key.
    const nodes = buildTaskGraph({
      projects: projects(
        project('a', {
          ...defaultBuild,
          test: { ...cmd('t'), dependsOn: ['build'], inputs: { files: [], tasks: ['build'] } },
        }),
        project('b', defaultBuild),
        project('c', {
          build: { ...cmd('c'), dependsOn: ['^build'], inputs: { files: [], tasks: ['a#build'] } },
        }),
      ),
      packageGraph: packageGraph({ a: ['b'], b: ['a'], c: ['a'] }),
      requested: [{ project: 'a', task: 'test' }, build('c')],
    })
    const folded = (id: string) =>
      foldedDeps(nodes.get(id)!, (d) => nodes.get(d)!).map((f) => f.node.id)
    expect(folded('a#test')).toEqual(['a#build', 'b#build'])
    expect(folded('c#build')).toEqual(['a#build', 'b#build'])
  })

  it('an edge by pattern to a default build on a cycle goes on past it, as by name', () => {
    // `bui*` and `^bui*` reach a#build as `build` and `^build` do, and
    // stopped there: a#test and c#test folded nothing of b and hit after
    // b changed.
    const nodes = buildTaskGraph({
      projects: projects(
        project('a', { ...defaultBuild, test: { ...cmd('t'), dependsOn: ['bui*'] } }),
        project('b', defaultBuild),
        project('c', { test: { ...cmd('t'), dependsOn: ['^bui*'] } }),
      ),
      packageGraph: packageGraph({ a: ['b'], b: ['a'], c: ['a'] }),
      requested: [
        { project: 'a', task: 'test' },
        { project: 'c', task: 'test' },
      ],
    })
    expect(depsOf(nodes)).toEqual({
      'a#test': ['a#build', 'b#build'],
      'a#build': [],
      'b#build': [],
      'c#test': ['a#build', 'b#build'],
    })
  })

  it('a default build on no cycle stops the walk as any holder does (control)', () => {
    const nodes = buildTaskGraph({
      projects: projects(
        project('app', holder()),
        project('lib', defaultBuild),
        project('core', holder()),
      ),
      packageGraph: packageGraph({ app: ['lib'], lib: ['core'] }),
      requested: [build('app')],
    })
    expect(depsOf(nodes)).toEqual({
      'app#build': ['lib#build'],
      'lib#build': ['core#build'],
      'core#build': [],
    })
  })

  it("a config's keyed group on a cycle expands its own dependsOn, not ^ its name", () => {
    // Only the `^name` shape walks last and passes through. `ci` keyed on
    // `lint` was deferred as one: it lost its edge and `vx run ci` ran
    // nothing, green; `deploy` walked `^deploy`, not its `^build`.
    const tasks = {
      ci: { dependsOn: ['lint'], inputs: { files: ['ci/**'] } } as TaskConfig,
      lint: cmd('eslint'),
      fixtures: { inputs: { files: ['fixtures/**'] } } as TaskConfig,
      deploy: { dependsOn: ['^build'], inputs: { files: ['deploy/**'] } } as TaskConfig,
    }
    const nodes = buildTaskGraph({
      projects: projects(project('a', tasks), project('b', { ...tasks, ...defaultBuild })),
      packageGraph: packageGraph({ a: ['b'], b: ['a'] }),
      requested: [
        { project: 'a', task: 'ci' },
        { project: 'a', task: 'fixtures' },
        { project: 'a', task: 'deploy' },
      ],
    })
    expect(depsOf(nodes)).toEqual({
      'a#ci': ['a#lint'],
      'a#lint': [],
      'a#fixtures': [],
      'a#deploy': ['b#build'],
      'b#build': [],
    })
  })

  it('a same-project cycle through two tasks is refused', () => {
    expect(() =>
      buildTaskGraph({
        projects: projects(
          project('a', {
            build: { ...cmd('b'), dependsOn: ['test'] },
            test: { ...cmd('t'), dependsOn: ['build'] },
          }),
        ),
        packageGraph: packageGraph({}),
        requested: [build('a')],
      }),
    ).toThrow(/dependsOn cycle/)
  })
})

// nx#28788: the builder recursed once per edge, so a chain or ring ~20,000
// deep threw `RangeError: Maximum call stack size exceeded` instead of a
// plan or the cycle. 50,000 is well past where the recursion died.
describe('buildTaskGraph — depth is not bounded by the call stack', () => {
  const DEPTH = 50_000
  const ids = Array.from({ length: DEPTH }, (_, i) => `p${i}#build`)
  const deepGraph = (ring: boolean) => {
    const entries: ProjectEntry[] = []
    const direct: Record<string, string[]> = {}
    for (let i = 0; i < DEPTH; i++) {
      entries.push(project(`p${i}`, { build: { ...cmd('b'), dependsOn: ['^build'] } }))
      direct[`p${i}`] = i + 1 < DEPTH ? [`p${i + 1}`] : ring ? ['p0'] : []
    }
    return {
      projects: projects(...entries),
      packageGraph: packageGraph(direct),
      requested: [{ project: 'p0', task: 'build' }],
    }
  }

  it('a 50,000-deep chain plans', () => {
    const nodes = buildTaskGraph(deepGraph(false))
    expect([...nodes.keys()]).toEqual(ids)
    expect(nodes.get('p0#build')?.deps).toEqual(['p1#build'])
    expect(nodes.get(`p${DEPTH - 1}#build`)?.deps).toEqual([])
  })

  it('--exclude-dependencies narrows a 50,000-deep chain to the requested task', () => {
    const nodes = buildTaskGraph(deepGraph(false))
    const { keyOnly, dropped } = excludeDependencies(nodes, 'all')
    expect([[...nodes.keys()], keyOnly.size, [...dropped]]).toEqual([
      ['p0#build'],
      DEPTH - 1,
      [['p0#build', ['p1#build']]],
    ])
    // The dropped chain keeps its edges: it is keyed as a full run keys it.
    expect(keyOnly.get('p1#build')?.deps).toEqual(['p2#build'])
  })

  it('a 50,000-deep ring is refused as that cycle', () => {
    let thrown: unknown
    try {
      buildTaskGraph(deepGraph(true))
    } catch (err) {
      thrown = err
    }
    expect(thrown).toBeInstanceOf(UserError)
    expect((thrown as Error).message).toBe(
      `dependsOn cycle: ${[...ids, 'p0#build'].join(' -> ')} — remove one edge of the loop`,
    )
  })
})

// C-30: the mutation sweep of task-graph.ts found each of these deletable
// with the core suite green.
describe('task-graph.ts rows the C-30 sweep found unheld', () => {
  const thrown = (fn: () => unknown): string | undefined => {
    try {
      fn()
    } catch (err) {
      return (err as Error).message
    }
    return undefined
  }

  it('surfaces nothing for a group that was not itself requested', () => {
    const nodes = buildTaskGraph({
      projects: projects(
        project('app', {
          build: { ...cmd('b'), dependsOn: ['checks'] },
          checks: group(['lint']),
          lint: cmd('l'),
        }),
      ),
      packageGraph: packageGraph({}),
      requested: [{ project: 'app', task: 'build' }],
    })
    expect([markSurfacedDeps(nodes), nodes.get('app#lint')?.surfaced]).toEqual([0, undefined])
  })

  it('an anchored request is never also read as a bare task name', () => {
    // A task name may hold `#` (splitTaskId splits on the first), so `x`
    // can declare a task literally named `app#build`.
    const ps = projects(
      project('app', { build: cmd('b') }),
      project('x', { 'app#build': cmd('x') }),
    )
    expect(expandRequested(['app#build'], ['app', 'x'], ps)).toEqual([
      { project: 'app', task: 'build' },
    ])
  })

  it('an empty candidate scope reports nothing unresolved', () => {
    const ps = projects(project('app', { build: cmd('b') }))
    expect([
      unresolvedRequests(['build', 'nope'], [], ps),
      unresolvedRequests(['build', 'nope'], ['app'], ps),
    ]).toEqual([[], ['nope']])
  })

  it('adds nodes depth-first: each target of one entry with its subtree before the next', () => {
    const nodes = buildTaskGraph({
      projects: projects(
        project('app', {
          all: group(['build.*']),
          'build.a': { ...cmd('a'), dependsOn: ['gen.a'] },
          'build.b': { ...cmd('b'), dependsOn: ['gen.b'] },
          'gen.a': cmd('ga'),
          'gen.b': cmd('gb'),
        }),
      ),
      packageGraph: packageGraph({}),
      requested: [{ project: 'app', task: 'all' }],
    })
    expect([...nodes.keys()]).toEqual([
      'app#all',
      'app#build.a',
      'app#gen.a',
      'app#build.b',
      'app#gen.b',
    ])
  })

  it('a malformed dependsOn entry is named with the task that declares it', () => {
    const message = thrown(() =>
      buildTaskGraph({
        projects: projects(project('app', { build: { ...cmd('b'), dependsOn: ['^'] } })),
        packageGraph: packageGraph({}),
        requested: [{ project: 'app', task: 'build' }],
      }),
    )
    expect(message).toBe('app#build: invalid dependsOn "^": "^" with no task name')
  })

  it('a pattern in the project half of pkg#task is refused as a pattern', () => {
    const message = thrown(() =>
      buildTaskGraph({
        projects: projects(
          project('app', { build: { ...cmd('b'), dependsOn: ['lib*#build'] } }),
          project('lib1', { build: cmd('l') }),
        ),
        packageGraph: packageGraph({}),
        requested: [{ project: 'app', task: 'build' }],
      }),
    )
    expect(message).toBe(
      'app#build: dependsOn patterns are not supported in the "pkg#task" form (got "lib*#build"): name the project and task exactly, as in web#build',
    )
  })

  it('a bare wildcard or a negation in dependsOn is refused with what to write instead', () => {
    const refused = (entry: string): string | undefined =>
      thrown(() =>
        buildTaskGraph({
          projects: projects(project('app', { build: { ...cmd('b'), dependsOn: [entry] } })),
          packageGraph: packageGraph({}),
          requested: [{ project: 'app', task: 'build' }],
        }),
      )
    expect(refused('*')).toBe(
      'app#build: dependsOn does not accept bare wildcards (got "*"): name the tasks, or a namespace like build.*',
    )
    expect(refused('!lint')).toBe(
      'app#build: dependsOn does not accept negation (got "!lint"): dependsOn only adds tasks, so drop the entry',
    )
  })

  it('names only the cycle, not the path that led into it', () => {
    const message = thrown(() =>
      buildTaskGraph({
        projects: projects(
          project('p', {
            a: { ...cmd('a'), dependsOn: ['b'] },
            b: { ...cmd('b'), dependsOn: ['c'] },
            c: { ...cmd('c'), dependsOn: ['b'] },
          }),
        ),
        packageGraph: packageGraph({}),
        requested: [{ project: 'p', task: 'a' }],
      }),
    )
    expect(message).toBe('dependsOn cycle: p#b -> p#c -> p#b — remove one edge of the loop')
  })

  it('names the packages a cycle passes through', () => {
    const lint = { lint: { ...cmd('x'), dependsOn: ['^lint'] } }
    const message = thrown(() =>
      buildTaskGraph({
        projects: projects(
          project('ui', lint),
          project('utils', {}),
          project('kit', {}),
          project('runtime', lint),
        ),
        packageGraph: packageGraph({
          ui: ['kit', 'utils'],
          utils: ['runtime'],
          runtime: ['ui'],
          kit: [],
        }),
        requested: [{ project: 'ui', task: 'lint' }],
      }),
    )
    expect(message).toBe(
      'dependsOn cycle: ui#lint -> (utils) -> runtime#lint -> ui#lint — remove one edge of the loop; ' +
        'the packages in parentheses lack the task and pass it on',
    )
  })

  it('excludeDependencies adds no order-only edge a kept edge already gives', () => {
    const nodes = buildTaskGraph({
      projects: projects(
        project('p', {
          test: { ...cmd('t'), dependsOn: ['gen', 'build'] },
          gen: { ...cmd('g'), dependsOn: ['build'] },
          build: cmd('b'),
        }),
      ),
      packageGraph: packageGraph({}),
      requested: [{ project: 'p', task: 'test' }],
    })
    excludeDependencies(nodes, ['gen'])
    const test = nodes.get('p#test')!
    expect({ deps: test.deps, orderOnly: test.orderOnly }).toEqual({
      deps: ['p#build'],
      orderOnly: undefined,
    })
    expect('orderOnly' in test).toBe(false)
  })

  it('excludeDependencies orders only on the nearest scheduled tasks, sorted into deps', () => {
    // gen (excluded) reaches a and c, both scheduled; a's own dep z is
    // scheduled through a and needs no edge from test.
    const nodes = buildTaskGraph({
      projects: projects(
        project('p', {
          test: { ...cmd('t'), dependsOn: ['gen', 'b'] },
          gen: { ...cmd('g'), dependsOn: ['a', 'c'] },
          a: { ...cmd('a'), dependsOn: ['z'] },
          b: cmd('b'),
          c: cmd('c'),
          z: cmd('z'),
        }),
      ),
      packageGraph: packageGraph({}),
      requested: [
        { project: 'p', task: 'test' },
        { project: 'p', task: 'a' },
        { project: 'p', task: 'c' },
      ],
    })
    excludeDependencies(nodes, ['gen'])
    const test = nodes.get('p#test')!
    expect({ deps: test.deps, orderOnly: test.orderOnly }).toEqual({
      deps: ['p#a', 'p#b', 'p#c'],
      orderOnly: ['p#a', 'p#c'],
    })
  })

  describe('excludeDependencies walks each node once, not once per path', () => {
    // Twelve stacked diamonds: a walk without its seen set reads the
    // bottom once per path (2^12), so the count of `get`s tells the two
    // apart without a clock.
    class CountingMap<K, V> extends Map<K, V> {
      gets = 0
      override get(key: K): V | undefined {
        this.gets++
        return super.get(key)
      }
    }
    const diamonds = (): CountingMap<string, TaskNode> => {
      const tasks: Record<string, TaskConfig> = { top: { ...cmd('t'), dependsOn: ['d0'] } }
      const levels = 12
      for (let i = 0; i < levels; i++) {
        tasks[`d${i}`] = { ...cmd('d'), dependsOn: [`l${i}`, `r${i}`] }
        const below = i + 1 < levels ? [`d${i + 1}`] : []
        tasks[`l${i}`] = { ...cmd('l'), dependsOn: below }
        tasks[`r${i}`] = { ...cmd('r'), dependsOn: below }
      }
      const built = buildTaskGraph({
        projects: projects(project('app', tasks)),
        packageGraph: packageGraph({}),
        requested: [{ project: 'app', task: 'top' }],
      })
      return new CountingMap(built)
    }

    it('the schedule walk', () => {
      const nodes = diamonds()
      const { keyOnly } = excludeDependencies(nodes, ['none'])
      expect([nodes.size, keyOnly.size, nodes.gets <= 300]).toEqual([37, 0, true])
    })

    it('the order walk through what left the schedule', () => {
      const nodes = diamonds()
      const { keyOnly, dropped } = excludeDependencies(nodes, ['d0'])
      expect([keyOnly.size, [...dropped], nodes.gets <= 300]).toEqual([
        36,
        [['app#top', ['app#d0']]],
        true,
      ])
    })
  })
})

describe('many missing `pkg#task` targets collected at once', () => {
  /** Counts the walks over every project. */
  class CountedProjects extends Map<string, ProjectEntry> {
    walks = 0
    override values(): MapIterator<ProjectEntry> {
      this.walks++
      return super.values()
    }
  }

  const refused = (target: (i: number) => string, n = 200) => {
    const all = new CountedProjects()
    for (let i = 0; i < n; i++)
      all.set(`p${i}`, project(`p${i}`, { build: { ...cmd('x'), dependsOn: [target(i)] } }))
    all.walks = 0
    const refusals: UserError[] = []
    buildTaskGraph({
      projects: all,
      packageGraph: packageGraph({}),
      requested: [...all.keys()].map((p) => ({ project: p, task: 'build' })),
      refusals,
    })
    return { walks: all.walks, messages: refusals.map((e) => e.message) }
  }

  it('one name every project asks for is looked up once', () => {
    const { walks, messages } = refused(() => 'zzz-config#build')
    expect(messages).toHaveLength(200)
    expect(messages.every((m) => m.includes('no project is named zzz-config (projects: '))).toBe(
      true,
    )
    expect(walks).toBeLessThan(10)
  })

  it('a different name in each: every one refused, the first ones with a hint', () => {
    const { walks, messages } = refused((i) => `zzz-${i}#build`)
    expect(messages).toHaveLength(200)
    expect(messages[0]).toContain('no project is named zzz-0 (projects: ')
    expect(messages[199]).toBe(
      'p199#build: dependsOn zzz-199#build, but no project is named zzz-199',
    )
    expect(walks).toBeLessThan(400)
  })
})

describe('a ring of packages with default builds', () => {
  const ring = (n: number, tasks: string[]) => {
    const names = Array.from({ length: n }, (_, i) => `p${i}`)
    const t: TaskConfig = { ...cmd('t'), dependsOn: ['^build'], inputs: { files: ['a'], tasks } }
    const nodes = buildTaskGraph({
      projects: projects(...names.map((p) => project(p, { build: DEFAULT_BUILD, t }))),
      packageGraph: packageGraph(
        Object.fromEntries(names.map((p, i) => [p, [names[(i + 1) % n]!, names[(i + 7) % n]!]])),
      ),
      requested: [{ project: 'p0', task: 't' }],
    })
    return { nodes, top: nodes.get('p0#t')! }
  }

  it('the first build past the edge selects every one behind it', () => {
    // p1 and p7 are p0's own dependencies: the walk goes past both.
    const { nodes, top } = ring(40, ['p1#build', 'p7#build'])
    const folded = foldedDeps(top, (id) => nodes.get(id)!).map((c) => c.node.id)
    expect(folded.length).toBe(39)
  })

  it('an edge names the one before it, not the whole way', () => {
    // Written out in full, 800 packages took 4.6 GB.
    const { top } = ring(200, ['^build'])
    const names = Object.values(standInsOf(top)!).flat()
    expect(top.deps).toHaveLength(199)
    expect(names.length).toBeLessThan(200)
  })
})

describe('`^name` few packages declare, asked for by every one', () => {
  const chain = (n: number, cyclic = false) => {
    let reads = 0
    const names = Array.from({ length: n }, (_, i) => `p${i}`)
    const edges = packageGraph(
      Object.fromEntries(
        names.map((p, i) => [p, i > 0 ? [`p${i - 1}`] : cyclic ? [`p${n - 1}`] : []]),
      ),
    )
    const t: TaskConfig = { ...cmd('t'), dependsOn: ['^gen'] }
    const nodes = buildTaskGraph({
      projects: projects(
        ...names.map((p, i) => project(p, i === 0 ? { gen: cmd('g'), t } : { t })),
      ),
      packageGraph: {
        ...edges,
        directDeps: (name) => {
          reads++
          return edges.directDeps(name)
        },
      },
      requested: names.map((p) => ({ project: p, task: 't' })),
    })
    return { nodes, reads }
  }

  it('reads each package a few times, not once per package above it', () => {
    const { nodes, reads } = chain(5000)
    expect(nodes.get('p4999#t')!.deps).toEqual(['p0#gen'])
    expect(nodes.get('p0#t')!.deps).toEqual([])
    expect(reads).toBeLessThan(5000 * 8)
  })

  it('every package on a circle finds the one holder, itself left out', () => {
    const { nodes } = chain(50, true)
    expect(nodes.get('p49#t')!.deps).toEqual(['p0#gen'])
    expect(nodes.get('p1#t')!.deps).toEqual(['p0#gen'])
    expect(nodes.get('p0#t')!.deps).toEqual([])
  })
})
