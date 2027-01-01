// Item 811's sweep of nx/nx-map.ts: each row fails with one line of the
// mapper undone. Driven through mapNxWorkspace on a synthetic graph.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { UserError, type GeneratedTask } from '@vzn/vx'
import type { PackageMeta } from '../src/packages.js'
import { mapNxWorkspace, parseNxGraph, readNxJsonFacts, type NxGraph } from '../src/nx/nx-map.js'
import { trackedKinds } from '../src/tracked-outputs.js'

let root: string
const OPTS = { cacheable: new Set<string>() }

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'vx-nx-map-'))
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

async function meta(name: string, scripts: Record<string, string> = {}): Promise<PackageMeta> {
  const dir = path.join(root, 'packages', name)
  await mkdir(dir, { recursive: true })
  const packageJson = { name, scripts }
  await writeFile(path.join(dir, 'package.json'), JSON.stringify(packageJson))
  return { name, dir, packageJson: packageJson as never, configPath: null }
}

const node = (rootRel: string, targets: Record<string, unknown>, name?: string) => ({
  ...(name !== undefined ? { name } : {}),
  data: { root: rootRel, targets },
})

async function tasksOf(
  metas: PackageMeta[],
  nodes: Record<string, unknown>,
  dependencies: unknown = {},
): Promise<Map<string, GeneratedTask>> {
  const m = await mapNxWorkspace(root, metas, { nodes, dependencies } as NxGraph, OPTS)
  const out = new Map<string, GeneratedTask>()
  for (const p of m.projects) {
    for (const t of p.tasks) {
      // A Map would keep the last of two tasks one project names alike.
      if (out.has(`${p.name}#${t.name}`)) throw new Error(`${p.name}#${t.name} mapped twice`)
      out.set(`${p.name}#${t.name}`, t)
    }
  }
  return out
}

describe('nx-map: what the sweep found unheld', () => {
  it('a graph file of `null` names the shape it wanted, not a TypeError', () => {
    expect(() => parseNxGraph('null', 'graph.json')).toThrow(
      'graph.json: unrecognized shape — expected { graph: { nodes, dependencies } } or { nodes, dependencies }',
    )
  })

  // Each reached the expansion's loop: `TypeError: {} is not iterable`, with its stack.
  it('a named input that is no list is refused naming its file, not a TypeError', async () => {
    const graph = (namedInputs: unknown) =>
      JSON.stringify({ nodes: { a: { data: { root: 'packages/a', namedInputs, targets: {} } } } })
    expect(() => parseNxGraph(graph({ prod: {} }), 'graph.json')).toThrow(
      'graph.json: nodes."a".data.namedInputs."prod" must be an array of inputs',
    )
    expect(() => parseNxGraph(graph([1]), 'graph.json')).toThrow(
      'graph.json: nodes."a".data.namedInputs must be an object of named inputs',
    )
    expect(() =>
      parseNxGraph(graph({ prod: ['default', { env: 'A' }] }), 'graph.json'),
    ).not.toThrow()
    await writeFile(path.join(root, 'nx.json'), JSON.stringify({ namedInputs: { default: 1 } }))
    expect(await readNxJsonFacts(root).catch((e: Error) => e.message)).toBe(
      'nx.json: namedInputs."default" must be an array of inputs',
    )
  })

  it('a node root with a trailing slash still finds its project', async () => {
    // Unmatched, the node would be synthesized as a project of its own:
    // same name, but its dir carries the slash.
    const a = await meta('a')
    const m = await mapNxWorkspace(
      root,
      [a],
      {
        nodes: { a: node('packages/a/', { lint: { command: 'eslint .' } }) },
        dependencies: {},
      } as NxGraph,
      OPTS,
    )
    expect(m.projects.map((p) => [p.name, p.dir])).toEqual([['a', a.dir]])
  })

  it('a root node with no discovered project takes its package.json name', async () => {
    await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'ws-root' }))
    const t = await tasksOf([], { 'root-node': node('.', { fmt: { command: 'prettier .' } }) })
    expect([...t.keys()]).toEqual(['ws-root#fmt'])
  })

  it('a defaultConfiguration that names no configuration is ignored', async () => {
    const a = await meta('a')
    const t = await tasksOf([a], {
      a: node('packages/a', {
        build: {
          executor: '@acme/x:build',
          options: { mode: 'base' },
          defaultConfiguration: 'ghost',
          configurations: { prod: { mode: 'prod' } },
        },
      }),
    })
    expect([...t.keys()]).toEqual(['a#build', 'a#build:prod'])
    const command = (t.get('a#build')!.task!['exec'] as { command: string }).command
    expect(command).toContain(`'{"mode":"base"}'`)
    expect(command).not.toContain('--configuration')
  })

  it('a group whose every ^ edge held nothing keeps an empty dependsOn', async () => {
    const a = await meta('a')
    const t = await tasksOf([a], {
      a: node('packages/a', { all: { executor: 'nx:noop', dependsOn: ['^ghost'] } }),
    })
    expect(t.get('a#all')!.task).toEqual({ dependsOn: [] })
  })

  it('a cached continuous target says it runs uncached', async () => {
    const a = await meta('a')
    const t = await tasksOf([a], {
      a: node('packages/a', { dev: { command: 'vite', continuous: true, cache: true } }),
    })
    expect(t.get('a#dev')!.todos).toContain(
      'Nx caches this target, and vx never caches a persistent task — uncached here',
    )
  })

  // One-to-one: outputs that only take paths back are no outputs in vx; the task stays cached.
  it('outputs of negations alone keep the task cached, with no todo', async () => {
    const a = await meta('a', { build: 'tsc' })
    const t = await tasksOf([a], {
      a: node('packages/a', {
        build: { command: 'tsc', cache: true, outputs: ['!{projectRoot}/lib'] },
      }),
    })
    const task = t.get('a#build')!
    expect(task.task?.cache).toBe(true)
    expect(
      task.todos.filter((x) => x.includes('negation') || x.includes('take paths back')),
    ).toEqual([])
  })

  // Nx 23.2.1's project schema has both; each was dropped in silence.
  it('`parallelism: false` is a todo; its default says nothing', async () => {
    const a = await meta('a')
    const t = await tasksOf([a], {
      a: node('packages/a', {
        e2e: { command: 'playwright test', parallelism: false },
        lint: { command: 'eslint .', parallelism: true },
      }),
    })
    expect([t.get('a#e2e')!.todos, t.get('a#lint')!.todos]).toEqual([
      [
        '`parallelism: false`: Nx runs this target alone, and vx has no per-task exclusivity — run it with `--concurrency 1` where it must not share the machine',
      ],
      [],
    ])
  })

  // A todo per task said one thing 83 times on typebot: Nx's TypeScript
  // plugin gives every typecheck target `@nx/js:typescript-sync`.
  it('`syncGenerators` is one workspace note per list, counting its tasks', async () => {
    const a = await meta('a')
    const b = await meta('b')
    const graph = {
      nodes: {
        a: node('packages/a', {
          typecheck: { command: 'tsc', syncGenerators: ['@nx/js:typescript-sync'] },
          lint: { command: 'eslint .', syncGenerators: [] },
        }),
        b: node('packages/b', {
          typecheck: { command: 'tsc', syncGenerators: ['@nx/js:typescript-sync'] },
          gen: { command: 'gen', syncGenerators: ['@acme/tools:sync'] },
        }),
      },
      dependencies: {},
    } as NxGraph
    const m = await mapNxWorkspace(root, [a, b], graph, OPTS)
    expect(m.projects.flatMap((p) => p.tasks.flatMap((t) => t.todos))).toEqual([])
    expect(m.notes).toEqual([
      '`syncGenerators` ("@nx/js:typescript-sync") on 2 tasks: Nx runs them before those targets, and vx does not — run `nx sync` when they are out of date',
      '`syncGenerators` ("@acme/tools:sync") on 1 task: Nx runs them before those targets, and vx does not — run `nx sync` when they are out of date',
    ])
    // The README called them a todo per task after G-109 (J-103).
    const readme = await Bun.file(path.join(import.meta.dir, '..', 'README.md')).text()
    expect(readme).toContain(
      '`syncGenerators` (Nx runs them first) is one workspace note per generator list, counting its tasks and naming `nx sync`',
    )
  })

  // Nx runs them before a run's tasks; they were dropped in silence.
  it('nx.json `sync.globalGenerators` is one workspace note; none says nothing', async () => {
    const a = await meta('a')
    const graph = {
      nodes: { a: node('packages/a', { lint: { command: 'eslint .' } }) },
      dependencies: {},
    } as NxGraph
    const before = await mapNxWorkspace(root, [a], graph, OPTS)
    await writeFile(
      path.join(root, 'nx.json'),
      JSON.stringify({ sync: { globalGenerators: ['@acme/tools:sync-env'] } }),
    )
    const after = await mapNxWorkspace(root, [a], graph, OPTS)
    expect([before.notes, after.notes]).toEqual([
      [],
      [
        'nx.json `sync.globalGenerators` ("@acme/tools:sync-env"): Nx runs them before a run, and vx does not — run `nx sync` when they are out of date',
      ],
    ])
  })

  it('a cached target with no inputs and no nx.json default reads the whole project', async () => {
    const a = await meta('a')
    const t = await tasksOf([a], {
      a: node('packages/a', { build: { command: 'tsc', cache: true } }),
    })
    const inputs = t.get('a#build')!.task!['inputs'] as { files: string[] }
    expect(inputs.files).toEqual(['**/*'])
  })

  it('a plain `command` target is its shorthand for run-commands', async () => {
    const a = await meta('a')
    const t = await tasksOf([a], { a: node('packages/a', { lint: { command: 'eslint .' } }) })
    expect((t.get('a#lint')!.task!['exec'] as { command: string }).command).not.toContain(
      'TODO(vx-migrate)',
    )
  })

  it('envFile: an absolute path is kept, under NX_LOAD_DOT_ENV_FILES=false too (nx-env reads it)', async () => {
    const a = await meta('a')
    const target = {
      executor: 'nx:run-commands',
      options: { command: 'echo hi', envFile: '/etc/app.env' },
    }
    const saved = process.env['NX_LOAD_DOT_ENV_FILES']
    process.env['NX_LOAD_DOT_ENV_FILES'] = 'false'
    try {
      const t = await tasksOf([a], { a: node('packages/a', { go: target }) })
      expect((t.get('a#go')!.task!['exec'] as { command: string }).command).toContain(
        '--envFile /etc/app.env --',
      )
    } finally {
      if (saved === undefined) delete process.env['NX_LOAD_DOT_ENV_FILES']
      else process.env['NX_LOAD_DOT_ENV_FILES'] = saved
    }
  })

  it('nx:run-script runs the script its `script` option names', async () => {
    const a = await meta('a', { 'build:lib': 'tsc -p lib' })
    const t = await tasksOf([a], {
      a: node('packages/a', {
        build: { executor: 'nx:run-script', options: { script: 'build:lib' } },
      }),
    })
    expect((t.get('a#build')!.task!['exec'] as { command: string }).command).toBe('tsc -p lib')
  })

  // Under Yarn Plug'n'Play a dependency resolves only through `.pnp.cjs`,
  // so an inlined script body failed where `yarn run` works; only turbo()
  // knew (J-62's lead).
  it('nx:run-script under Yarn PnP runs through `yarn run`', async () => {
    const a = await meta('a', { build: 'tsc -p lib' })
    const graph = { a: node('packages/a', { build: { executor: 'nx:run-script' } }) }
    const command = async (): Promise<string> =>
      ((await tasksOf([a], graph)).get('a#build')!.task!['exec'] as { command: string }).command
    expect(await command()).toBe('tsc -p lib')
    await writeFile(path.join(root, '.yarnrc.yml'), 'nodeLinker: pnp\n')
    expect(await command()).toBe('yarn run build')
  })

  // Under PnP the command is `yarn run build`, so the script's body is in no
  // key: with inputs of its own, a script edit replayed the old build (Nx
  // hashes package.json script bodies since nrwl/nx#37704).
  it('nx:run-script under Yarn PnP keys package.json beside its own inputs', async () => {
    const a = await meta('a', { build: 'tsc -p lib' })
    const graph = {
      a: node('packages/a', {
        build: { executor: 'nx:run-script', cache: true, inputs: ['{projectRoot}/src/**/*'] },
      }),
    }
    const files = async (): Promise<unknown> =>
      ((await tasksOf([a], graph)).get('a#build')!.task!['inputs'] as { files: string[] }).files
    expect(await files()).toEqual(['src/**/*'])
    await writeFile(path.join(root, '.yarnrc.yml'), 'nodeLinker: pnp\n')
    expect(await files()).toEqual(['src/**/*', 'package.json'])
  })

  it('`{args.*}` in an executor’s options is reported', async () => {
    const a = await meta('a')
    const t = await tasksOf([a], {
      a: node('packages/a', { e2e: { executor: '@acme/x:e2e', options: { spec: '{args.spec}' } } }),
    })
    expect(t.get('a#e2e')!.todos).toContain(
      '`{args.*}` in the options: params forwarding is not supported — put the value in the option',
    )
  })

  // Nx's `createTaskOverrides`: `options: "forward"` runs the dependency
  // with this target's options (its configuration's merged in), which vx
  // dropped without a word. CONTROL: cypress's atomized `e2e-ci` forwards
  // empty options, which change nothing.
  it('`options: "forward"` is reported when there are options to forward', async () => {
    const a = await meta('a')
    const fwd = { target: 'gen', options: 'forward' }
    const t = await tasksOf([a], {
      a: node('packages/a', {
        gen: { command: 'gen' },
        e2e: { executor: 'nx:noop', dependsOn: [fwd] },
        build: { command: 'b', dependsOn: [fwd], configurations: { ci: { mode: 'ci' } } },
        lint: { command: 'l', options: { fix: true }, dependsOn: [fwd] },
      }),
    })
    const todo =
      'dependsOn `options: "forward"` is not supported — the dependency runs with its own options, not this target\'s'
    expect(
      ['e2e', 'build', 'build:ci', 'lint'].map((n) => t.get(`a#${n}`)!.todos.includes(todo)),
    ).toEqual([false, false, true, true])
  })

  // nx-examples: an e2e project's Nx edge to its app (implicitDependencies)
  // has no package.json entry, so vx's `^typecheck` did not reach the app:
  // nothing ordered it and the app's source edit left the e2e typecheck a
  // hit. It was a note, "not representable". Nx links each dependency that
  // has the target and walks THROUGH one that lacks it
  // (`processTasksForDependencies`). CONTROL: a dependency the manifest
  // already reaches (`listed`) is vx's `^` edge alone, and an `npm:` node is
  // no project.
  it('`^target` follows the Nx graph: explicit edges, through a project that lacks the target', async () => {
    const metas: PackageMeta[] = []
    const nodes: Record<string, unknown> = {}
    const targets: Record<string, Record<string, unknown>> = {
      e2e: { typecheck: { command: 'tsc', dependsOn: ['^typecheck'] } },
      app: { typecheck: { command: 'tsc' } },
      bridge: { lint: { command: 'x' } },
      deep: { typecheck: { command: 'tsc' } },
      listed: { typecheck: { command: 'tsc' } },
    }
    for (const n of Object.keys(targets)) {
      const m = await meta(n)
      metas.push(
        n === 'e2e'
          ? { ...m, packageJson: { name: n, dependencies: { listed: 'workspace:*' } } as never }
          : m,
      )
      nodes[n] = node(`packages/${n}`, targets[n]!)
    }
    nodes['npm:react'] = { data: {} }
    const edge = (source: string, ...to: string[]) => to.map((target) => ({ source, target }))
    const m = await mapNxWorkspace(
      root,
      metas,
      {
        nodes,
        dependencies: {
          e2e: edge('e2e', 'app', 'bridge', 'listed', 'npm:react'),
          bridge: edge('bridge', 'deep'),
        },
      } as NxGraph,
      OPTS,
    )
    const e2e = m.projects.find((p) => p.name === 'e2e')!.tasks.find((t) => t.name === 'typecheck')!
    expect(e2e.task!['dependsOn']).toEqual(['^typecheck', 'app#typecheck', 'deep#typecheck'])
  })
})

// Only the raw nx.json was read: named inputs its `extends` base declared
// fell back to `{projectRoot}/**` with no word, and a `sharedGlobals` edit
// re-ran nothing (item 1050). Nx merges the base under nx.json, shallowly.
// The root project has no package to attach to under the plugin, and its
// `prep` still counted as declared: `^prep` stayed on b's task and core
// refused the whole run, "no project in the workspace declares prep"
// (item 1051). Under Nx it is simply no edge.
describe('a `^target` only an unattached project declares', () => {
  it('is dropped when the plugin names the attached projects, kept for the CLI', async () => {
    const b = await meta('b')
    const nodes = {
      ws: node('.', { prep: { command: 'p' } }),
      b: node('packages/b', { hello: { command: 'h', dependsOn: ['^prep'] } }),
    }
    const graph = { nodes, dependencies: {} } as NxGraph
    const hello = async (attached?: Set<string>) => {
      const m = await mapNxWorkspace(root, [b], graph, {
        ...OPTS,
        ...(attached === undefined ? {} : { attached }),
      })
      return m.projects.find((p) => p.name === 'b')!.tasks.find((t) => t.name === 'hello')!.task
    }
    expect((await hello(new Set(['b'])))?.['dependsOn']).toBeUndefined()
    // CONTROL: the CLI writes the root's config too, so the edge holds.
    expect((await hello())?.['dependsOn']).toEqual(['^prep'])
  })
})

// Nx caches a target with no `outputs` under its `options.outputPath`, or
// for `build`/`prepare` under its dist directories; read as no outputs, a
// hit restored nothing (item 1052).
describe('a cached target that declares no outputs', () => {
  const outputsOf = async (targets: Record<string, unknown>, rel = 'packages/b') => {
    const t = await tasksOf([await meta('b')], { b: node(rel, targets) })
    return Object.fromEntries(
      [...t].map(([id, g]) => [
        id,
        {
          outputs: g.task?.['outputs'],
          todos: g.todos,
        },
      ]),
    )
  }
  it('takes outputPath, else the dist directories for build and prepare, else nothing', async () => {
    const got = await outputsOf({
      build: { command: 'b', cache: true },
      pack: { command: 'p', cache: true, options: { outputPath: 'out/pack' } },
      test: { command: 't', cache: true },
      prepare: { command: 'r', cache: true, outputs: [] },
    })
    expect(got['b#build']).toEqual({
      outputs: { files: ['dist/**'], workspaceFiles: ['dist/packages/b/**'] },
      todos: [
        'no outputs declared: Nx also caches packages/b/build and packages/b/public for this target — vx cleans an output before the run, so add them to the outputs by hand only if they hold nothing committed',
      ],
    })
    expect(got['b#pack']?.outputs).toEqual({ files: [], workspaceFiles: ['out/pack'] })
    expect(got['b#test']?.outputs).toEqual({ files: [] })
    // CONTROL: an explicit empty list is no outputs, as under Nx.
    expect(got['b#prepare']?.outputs).toEqual({ files: [] })
  })

  // redwood: 71 of its 71 TODOs asked this of builds whose packages track
  // nothing under build/ or public/.
  it('takes build and public when git tracks nothing under them, and names only the one it does', async () => {
    const b = await meta('b')
    const graph = {
      nodes: { b: node('packages/b', { build: { command: 'b', cache: true } }) },
      dependencies: {},
    } as NxGraph
    const mapped = async (files: string[]) => {
      const m = await mapNxWorkspace(root, [b], graph, { ...OPTS, tracked: trackedKinds(files) })
      const t = m.projects[0]!.tasks.find((x) => x.name === 'build')!
      return { outputs: t.task!['outputs'] as unknown, todos: t.todos }
    }
    expect(await mapped(['packages/b/src/a.ts', 'packages/b/package.json'])).toEqual({
      outputs: {
        files: ['dist/**', 'build/**', 'public/**'],
        workspaceFiles: ['dist/packages/b/**'],
      },
      todos: [],
    })
    expect(await mapped(['packages/b/src/a.ts', 'packages/b/public/logo.svg'])).toEqual({
      outputs: { files: ['dist/**', 'build/**'], workspaceFiles: ['dist/packages/b/**'] },
      todos: [
        'no outputs declared: Nx also caches packages/b/public for this target — vx cleans an output before the run, so add it to the outputs by hand only if it holds nothing committed',
      ],
    })
    // The README said both were always a todo (J-98).
    const readme = await Bun.file(path.join(import.meta.dir, '..', 'README.md')).text()
    expect(readme).toContain(
      "Nx's `{projectRoot}/build` and `{projectRoot}/public` are outputs too when git tracks nothing under them; one that holds a tracked file is a todo",
    )
  })
})

// `projects: ["tag:lib"]` names the graph's nodes by their tags; the
// mapper looked each entry up as a package name and dropped it (item 1053).
describe('a dependsOn projects pattern', () => {
  it('reaches the nodes whose tags or names it matches', async () => {
    const metas = [await meta('a'), await meta('lib-b'), await meta('lib-c')]
    const t = await tasksOf(metas, {
      a: node('packages/a', {
        test: { command: 't', dependsOn: [{ target: 'build', projects: ['tag:lib', '!lib-c'] }] },
      }),
      'lib-b': {
        data: { root: 'packages/lib-b', tags: ['lib'], targets: { build: { command: 'b' } } },
      },
      'lib-c': {
        data: { root: 'packages/lib-c', tags: ['lib'], targets: { build: { command: 'c' } } },
      },
    })
    expect(t.get('a#test')?.task?.['dependsOn']).toEqual(['lib-b#build'])
    expect(t.get('a#test')?.todos).toEqual([])
  })
})

describe('nx.json is read through its `extends` chain', () => {
  it('a base’s named inputs apply; nx.json’s own field replaces the base’s whole', async () => {
    await mkdir(path.join(root, 'config'), { recursive: true })
    await writeFile(
      path.join(root, 'config', 'nx.root.json'),
      JSON.stringify({
        tasksRunnerOptions: { default: { options: { cacheableOperations: ['lint'] } } },
      }),
    )
    await writeFile(
      path.join(root, 'nx.base.json'),
      JSON.stringify({
        extends: './config/nx.root.json',
        namedInputs: {
          default: ['{projectRoot}/**/*', 'sharedGlobals'],
          sharedGlobals: ['{workspaceRoot}/global.cfg'],
        },
      }),
    )
    await writeFile(path.join(root, 'nx.json'), JSON.stringify({ extends: './nx.base.json' }))
    const facts = await readNxJsonFacts(root)
    expect({ named: facts.namedInputs, cacheable: [...facts.cacheable] }).toEqual({
      named: {
        default: ['{projectRoot}/**/*', 'sharedGlobals'],
        sharedGlobals: ['{workspaceRoot}/global.cfg'],
      },
      cacheable: ['lint'],
    })
    await writeFile(
      path.join(root, 'nx.json'),
      JSON.stringify({ extends: './nx.base.json', namedInputs: { production: ['default'] } }),
    )
    expect((await readNxJsonFacts(root)).namedInputs).toEqual({ production: ['default'] })
  })
})

// Item 910: Nx hashes a `^name` input over the project graph's
// dependencies whether or not a task edge exists, and merges a project's
// own `namedInputs` over nx.json's. The mapper dropped `^` inputs as
// "folded through dependsOn" and read nx.json alone, so a `test` with
// `^production` and no `dependsOn` hit after a dependency's source changed.
// Each project now has an `inputs:<name>` twin keyed on its own input,
// chained along the Nx graph's edges; a reader depends on its direct
// dependencies' twins.
describe('nx-map: `^` inputs fold over the project graph through twins', () => {
  const cached = (inputs?: unknown[]) => ({
    command: 'true',
    cache: true,
    ...(inputs === undefined ? {} : { inputs }),
  })
  const shape = (t: GeneratedTask | undefined) => ({
    dependsOn: t?.task?.['dependsOn'],
    inputs: t?.task?.['inputs'],
    todos: t?.todos,
  })
  // A twin lists its manifests first: Nx keys each task on them, and they
  // keep a fileset that matches nothing from core's "matched no files".
  const twin = (
    dependsOn: string[] | undefined,
    inputs: { files: string[]; [k: string]: unknown },
  ) => ({
    dependsOn,
    inputs: { ...inputs, files: ['package.json', 'project.json', ...inputs.files] },
    todos: [],
  })

  async function graph(
    appInputs?: unknown[],
    appNamed?: Record<string, unknown[]>,
    edges: Record<string, string[]> = { app: ['lib', 'npm:react'], lib: ['base'] },
    discovered = ['app', 'lib', 'base'],
  ) {
    await writeFile(
      path.join(root, 'nx.json'),
      JSON.stringify({ namedInputs: { production: ['default', '!{projectRoot}/**/*.spec.ts'] } }),
    )
    const metas = []
    for (const m of discovered) metas.push(await meta(m))
    return tasksOf(
      metas,
      {
        app: {
          data: {
            root: 'packages/app',
            ...(appNamed === undefined ? {} : { namedInputs: appNamed }),
            targets: { test: cached(appInputs) },
          },
        },
        lib: {
          data: {
            root: 'packages/lib',
            namedInputs: { production: ['{projectRoot}/src/**'] },
            // A node with targets is a project even undiscovered.
            ...(discovered.includes('lib') ? { targets: { build: { command: 'b' } } } : {}),
          },
        },
        base: { data: { root: 'packages/base' } },
        'npm:react': { data: {} },
      },
      Object.fromEntries(
        Object.entries(edges).map(([s, ts]) => [
          s,
          ts.map((t) => ({ source: s, target: t, type: 'static' })),
        ]),
      ),
    )
  }

  // Nx reads `^{projectRoot}/x` and `{ fileset, dependencies: true }` as
  // each dependency's fileset (nx-examples' inferred `typecheck` carries
  // both). The first was looked up as a named input (a todo, nothing
  // keyed), the second expanded as the project's OWN fileset: a
  // dependency's edit re-keyed no dependant.
  it.each([
    ['^{projectRoot}/tsconfig.lib.json', '{projectRoot}/tsconfig.lib.json', ['tsconfig.lib.json']],
    [
      { fileset: '{projectRoot}/**/*.d.ts', dependencies: true },
      '{projectRoot}/**/*.d.ts',
      ['**/*.d.ts'],
    ],
  ])('a dependency fileset %j keys on each dependency’s files', async (input, fileset, files) => {
    const t = await graph([input])
    const id = `inputs:fileset-${Bun.hash.xxHash3(fileset).toString(16).padStart(16, '0')}`
    expect(shape(t.get('app#test'))).toEqual({
      dependsOn: [`lib#${id}`],
      inputs: { files: [] },
      todos: [],
    })
    expect(shape(t.get(`lib#${id}`))).toEqual(twin([`base#${id}`], { files }))
    expect(shape(t.get(`base#${id}`))).toEqual(twin(undefined, { files }))
    expect(t.get(`lib#${id}`)?.task?.['description']).toBe(
      `Nx fileset ${fileset} of this project and what it reaches`,
    )
  })

  it('`^production` with no dependsOn is the direct dependencies’ twins, chained', async () => {
    const t = await graph(['default', '^production'])
    // No twin for `app`: no task reaches it (Next 25).
    expect([...t.keys()]).toEqual([
      'app#test',
      'lib#build',
      'lib#inputs:production',
      'base#inputs:production',
    ])
    expect(shape(t.get('app#test'))).toEqual({
      dependsOn: ['lib#inputs:production'],
      inputs: { files: ['**/*'] },
      todos: [],
    })
    // The twin of a project with no targets exists too, and each twin
    // is its own project's input, not the dependant's.
    expect(shape(t.get('lib#inputs:production'))).toEqual(
      twin(['base#inputs:production'], { files: ['src/**'] }),
    )
    expect(shape(t.get('base#inputs:production'))).toEqual(
      twin(undefined, { files: ['**/*', '!**/*.spec.ts'] }),
    )
    expect(t.get('base#inputs:production')?.task?.['exec']).toBeUndefined()
    expect(t.get('base#inputs:production')?.task?.['cache']).toBeUndefined()
  })

  it('no `inputs` is Nx’s `default` and `^default`', async () => {
    const t = await graph()
    expect(shape(t.get('app#test'))).toEqual({
      dependsOn: ['lib#inputs:default'],
      inputs: { files: ['**/*'] },
      todos: [],
    })
    expect(shape(t.get('lib#inputs:default'))).toEqual(
      twin(['base#inputs:default'], { files: ['**/*'] }),
    )
  })

  it('a project’s own named input wins over nx.json’s', async () => {
    const t = await graph(['production'], {
      production: ['default', '{workspaceRoot}/shared/app-config.json'],
    })
    expect(shape(t.get('app#test'))).toEqual({
      dependsOn: undefined,
      inputs: { files: ['**/*'], workspaceFiles: ['shared/app-config.json'] },
      todos: [],
    })
    expect([...t.keys()].filter((k) => k.includes('#inputs:'))).toEqual([])
  })

  it('`{input, projects}` names projects, not the closure; a missing one is a todo', async () => {
    const t = await graph([{ input: 'production', projects: ['base', 'ghost'] }])
    expect(shape(t.get('app#test'))).toEqual({
      dependsOn: ['base#inputs:production'],
      inputs: { files: [] },
      todos: ['input project "ghost" is not a graph node — map manually'],
    })
    // The edge's twin exists: a reader's `projects` is what reaches it.
    expect(shape(t.get('base#inputs:production'))).toEqual(
      twin(undefined, { files: ['**/*', '!**/*.spec.ts'] }),
    )
  })

  it('a project without the named input: its twin says so', async () => {
    const t = await graph(['^typecheck'])
    expect(t.get('app#test')?.todos).toEqual([])
    expect(t.get('lib#inputs:typecheck')?.todos).toEqual([
      'named input "typecheck" not found for "lib" — keyed on its whole project (`**/*`) until its globs are declared',
    ])
  })

  it('a node with no vx project is walked through: its files join, its deps’ twins are edges', async () => {
    const t = await graph(['^production'], undefined, undefined, ['app', 'base'])
    expect(shape(t.get('app#test'))).toEqual({
      dependsOn: ['base#inputs:production'],
      inputs: { files: [], workspaceFiles: ['packages/lib/src/**'] },
      todos: [],
    })
  })

  it('a twin two readers reach is mapped once', async () => {
    const t = await graph(['^production'], undefined, { app: ['lib', 'base'], lib: ['base'] })
    expect([...t.keys()].filter((id) => id.includes('#inputs:'))).toEqual([
      'lib#inputs:production',
      'base#inputs:production',
    ])
  })

  it('a project cycle: a twin carries its peers’ files, and edges leave the cycle only', async () => {
    const t = await graph(['^production'], undefined, {
      app: ['lib'],
      lib: ['app', 'base'],
    })
    expect(shape(t.get('app#test'))).toEqual({
      dependsOn: ['lib#inputs:production'],
      inputs: { files: [] },
      todos: [],
    })
    expect(shape(t.get('lib#inputs:production'))).toEqual(
      twin(['base#inputs:production'], {
        files: ['src/**'],
        workspaceFiles: ['packages/app/**/*', '!packages/app/**/*.spec.ts'],
      }),
    )
    // Nothing outside the cycle reaches `app`, so it has no twin.
    expect(t.has('app#inputs:production')).toBe(false)
  })
})

describe('nx-map: a node field of the wrong type is refused by name (L-15)', () => {
  // Fuzzed: eight shapes reached a mapper loop as a TypeError, as
  // turbo.json's did (`"dependsOn": true` → `true is not iterable`).
  const refusal = (nodes: unknown) => {
    try {
      parseNxGraph(JSON.stringify({ graph: { nodes, dependencies: {} } }), 'graph.json')
      return 'parsed'
    } catch (e) {
      return e instanceof UserError ? e.message : `NOT A UserError: ${String(e)}`
    }
  }
  const t = (target: unknown) => ({
    a: { data: { root: 'packages/a', targets: { build: target } } },
  })

  it('names the node, the target and the field', () => {
    expect([
      refusal(t({ command: 'tsc', dependsOn: true })),
      refusal(t({ command: 'tsc', outputs: [1] })),
      refusal(t(null)),
      refusal(t({ executor: [] })),
      refusal({ a: { data: { root: 1 } } }),
      refusal({ a: { name: [] } }),
    ]).toEqual([
      'graph.json: nodes."a".data.targets."build".dependsOn must be an array of targets',
      'graph.json: nodes."a".data.targets."build".outputs must be an array of strings',
      'graph.json: nodes."a".data.targets."build" must be an object',
      'graph.json: nodes."a".data.targets."build".executor must be a string',
      'graph.json: nodes."a".data.root must be a string',
      'graph.json: nodes."a".name must be a string',
    ])
  })

  it('CONTROL: the same fields of the right type parse', () => {
    expect(
      refusal(
        t({
          executor: 'nx:run-commands',
          options: { command: 'tsc' },
          dependsOn: ['^build', { target: 'gen' }],
          inputs: ['default', { env: 'CI' }],
          outputs: ['{projectRoot}/dist'],
        }),
      ),
    ).toBe('parsed')
  })
})

// The turbo() class (cal.com, G-63): two projects' targets on one
// workspace output, no edge between them, refused the whole run.
describe('nx-map: a workspace output two projects declare', () => {
  it('stays cached on the first; the next runs uncached, with a todo', async () => {
    const gen = {
      executor: 'nx:run-commands',
      options: { command: 'gen' },
      cache: true,
      inputs: ['{projectRoot}/**/*'],
      outputs: ['{workspaceRoot}/node_modules/.prisma'],
    }
    const t = await tasksOf([await meta('a'), await meta('b')], {
      a: node('packages/a', { gen }),
      b: node('packages/b', { gen }),
    })
    expect([
      (t.get('a#gen')!.task!['outputs'] as { workspaceFiles: string[] }).workspaceFiles,
      t.get('b#gen')!.task!['cache'],
      t.get('b#gen')!.todos.filter((x) => x.includes('workspace output')).length,
    ]).toEqual([['node_modules/.prisma'], undefined, 1])
  })

  // typescript-eslint's root project caches `dist` and each package's
  // typecheck `{workspaceRoot}/dist/packages/<name>`: one path at two
  // spellings, and core refused the run over the nesting (2026-09-29).
  it("a project's own output takes part at its workspace path", async () => {
    const typecheck = (out: string) => ({
      executor: 'nx:run-commands',
      options: { command: 'tsc' },
      cache: true,
      inputs: ['{projectRoot}/**/*'],
      outputs: [out],
    })
    await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'repo' }))
    const repo: PackageMeta = {
      name: 'repo',
      dir: root,
      packageJson: { name: 'repo' } as never,
      configPath: null,
    }
    const t = await tasksOf([repo, await meta('a'), await meta('b')], {
      repo: node('.', { typecheck: typecheck('{projectRoot}/dist') }),
      a: node('packages/a', { typecheck: typecheck('{workspaceRoot}/dist/packages/a') }),
      b: node('packages/b', { typecheck: typecheck('{projectRoot}/dist') }),
    })
    expect([
      t.get('repo#typecheck')!.task!['cache'] !== undefined,
      t.get('a#typecheck')!.task!['cache'],
      t.get('a#typecheck')!.todos.filter((x) => x.includes('workspace output')),
      // CONTROL: another project's own `dist` is its own path.
      t.get('b#typecheck')!.task!['cache'] !== undefined,
    ]).toEqual([
      true,
      undefined,
      [
        'declares the workspace output "dist/packages/a", which overlaps the output "dist" that ' +
          'repo#typecheck declares — ' +
          "vx cleans a task's outputs before it runs and before a restore, so two cached tasks " +
          "on one path would delete each other's work; this one runs uncached. Give it its own " +
          'output path to cache it.',
      ],
      true,
    ])
  })
})

// typescript-eslint's tests output `{projectRoot}/**/*.shot`: 3,656
// committed snapshots in one package, which vx's clean deletes before a
// run. turbo() ran such a task uncached since item 1031; nx() cached it.
describe('nx-map: a wildcard-first output', () => {
  it('runs the task uncached, with the todo turbo() gives', async () => {
    const test = (outputs: string[]) => ({
      executor: 'nx:run-commands',
      options: { command: 'vitest' },
      cache: true,
      inputs: ['{projectRoot}/**/*'],
      outputs,
    })
    const t = await tasksOf([await meta('a'), await meta('b')], {
      a: node('packages/a', { test: test(['{projectRoot}/coverage', '{projectRoot}/**/*.shot']) }),
      // CONTROL: a literal first segment keeps the cache.
      b: node('packages/b', { test: test(['{projectRoot}/coverage']) }),
    })
    expect([
      t.get('a#test')!.task!['cache'],
      t.get('a#test')!.todos,
      t.get('b#test')!.task!['cache'] !== undefined,
    ]).toEqual([
      undefined,
      [
        'output "**/*.shot": a wildcard first segment reaches the sources, which vx cleans ' +
          'before every run — task runs uncached; declare the exact outputs in a vx.config to cache it',
      ],
      true,
    ])
  })
})

describe('nx-map: a configuration reaches its edges', () => {
  // Nx hands every edge the configuration the run asked for, and a target
  // runs it where it declares it (`resolveConfiguration`). `build:ci`'s
  // own and named edges ran their default here, and said nothing (G-72).
  it('own and named edges take the configuration where declared, else the default', async () => {
    const [a, b] = [await meta('a'), await meta('b')]
    const t = await tasksOf([a, b], {
      a: node('packages/a', {
        gen: { command: 'gen', configurations: { ci: {} } },
        lint: { command: 'lint' },
        make: {
          command: 'make',
          configurations: { ci: {} },
          dependsOn: ['gen', 'lint', 'b:pack', { target: 'zip', projects: ['b'] }, '^make'],
        },
      }),
      b: node('packages/b', {
        pack: { command: 'pack', configurations: { ci: {} } },
        zip: { command: 'zip', configurations: { ci: {} } },
        make: { command: 'make' },
      }),
    })
    expect(t.get('a#make:ci')).toMatchObject({
      task: { dependsOn: ['gen:ci', 'lint', 'b#pack:ci', 'b#zip:ci', '^make'] },
      todos: [],
    })
    // The base task asks for no configuration: each edge runs its default.
    expect(t.get('a#make')?.task?.dependsOn).toEqual(['gen', 'lint', 'b#pack', 'b#zip', '^make'])
  })

  // analog: 17 `development` / `production` builds ran their dependencies'
  // default builds. A `^` edge becomes one edge per dependency Nx links:
  // its configured task where it declares one, else its base task.
  // CONTROL: no dependency declaring it keeps `^make` (c's own `ci` is
  // no dependency's).
  it('a ^ edge takes the configuration where a dependency declares it', async () => {
    const [a, b, d, c] = [await meta('a'), await meta('b'), await meta('d'), await meta('c')]
    const edges = (from: string, to: string[]) =>
      to.map((t) => ({ source: from, target: t, type: 'static' }))
    const t = await tasksOf(
      [a, b, d, c],
      {
        a: node('packages/a', {
          make: { command: 'make', configurations: { ci: {} }, dependsOn: ['^make'] },
        }),
        b: node('packages/b', { make: { command: 'make', configurations: { ci: {} } } }),
        d: node('packages/d', { make: { command: 'make' } }),
        c: node('packages/c', {
          make: { command: 'make', configurations: { ci: {} }, dependsOn: ['^make'] },
        }),
      },
      { a: edges('a', ['b', 'd']), c: edges('c', ['d']) },
    )
    expect(t.get('a#make:ci')).toMatchObject({
      task: { dependsOn: ['b#make:ci', 'd#make'] },
      todos: [],
    })
    // The base task asks for no configuration. (No manifest links these
    // fixtures, so Nx's edges ride beside `^make` explicitly.)
    expect(t.get('a#make')?.task?.dependsOn).toEqual(['^make', 'b#make', 'd#make'])
    expect(t.get('c#make:ci')).toMatchObject({
      task: { dependsOn: ['^make', 'd#make'] },
      todos: [],
    })
  })
})

// Nx hashes a target it does not cache too, and vx folds that key into a
// dependant's: dropped with the cache block, an uncached generator's env
// and files never reached the cached task that reads what it writes.
describe('nx-map: an uncached target keeps its key', () => {
  it('its inputs become the task’s inputs, with no cache block', async () => {
    const a = await meta('a')
    const t = await tasksOf([a], {
      a: node('packages/a', {
        gen: { command: 'g', inputs: ['{projectRoot}/schema/**', { env: 'API_URL' }] },
      }),
    })
    expect([t.get('a#gen')!.task!['inputs'], t.get('a#gen')!.task!['cache']]).toEqual([
      { files: ['schema/**'], env: ['API_URL'] },
      undefined,
    ])
  })

  it('a formatter’s outputs, committed files it reads, are declared and never cleared', async () => {
    const a = await meta('a')
    const graph = {
      nodes: {
        a: node('packages/a', {
          format: { command: 'f', outputs: ['{projectRoot}/src/**', '{projectRoot}/out/**'] },
          part: {
            command: 'p',
            inputs: ['{projectRoot}/src/**/*.ts'],
            outputs: ['{projectRoot}/src/**'],
          },
          cross: {
            command: 'c',
            inputs: ['{projectRoot}/**/*.ts'],
            outputs: ['{projectRoot}/src/**'],
          },
          build: { command: 'b', cache: true, outputs: ['{projectRoot}/dist/**'] },
        }),
      },
      dependencies: {},
    } as unknown as NxGraph
    const m = await mapNxWorkspace(root, [a], graph, {
      ...OPTS,
      tracked: trackedKinds(['packages/a/src/x.ts', 'packages/a/package.json']),
    })
    const of = (name: string) => m.projects[0]!.tasks.find((t) => t.name === name)!.task!
    expect(of('format')['outputs']).toEqual({ files: ['src/**'], clean: false })
    // Of outputs wider than its inputs, those inputs: `src/**` refused `build`, which reads it.
    expect(of('part')['outputs']).toEqual({ files: ['src/**/*.ts'], clean: false })
    expect(of('cross')['outputs']).toEqual({ files: ['src/**/*.ts'], clean: false })
    expect(JSON.stringify(of('build')['inputs'])).not.toContain('!src')
  })
})
