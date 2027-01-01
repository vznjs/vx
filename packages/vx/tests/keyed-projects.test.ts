// K(T): the projects a task's cache key answers for, which bounds the
// `node_modules` link grant of a sandboxed task that declares `cache`
// (docs/design/linked-sibling-reads-2026-09.md, rules 4 and 5). Too wide
// and the sandbox grants a sibling whose edits would not move the key — the
// stale hit it exists to rule out; too narrow and a keyed dependency is
// denied. So the walk is held twice: row by row on hand-built graphs (R3),
// and against the key itself, computed by `run()` (R4).

import { appendFile, mkdir, symlink, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import type { TaskConfig } from '../src/config.js'
import type { TaskNode } from '../src/graph/index.js'
import {
  keyedProjects,
  nestedDirsOf,
  unkeyedIgnoredOf,
} from '../src/orchestrator/keyed-projects.js'
import { prepareRun } from './helpers/orchestrator.js'
import { run } from './helpers/orchestrator.js'
import {
  addProject,
  FORCE,
  makeWorkspace,
  silentLogger,
  TIMEOUT,
  type Fixture,
} from './helpers/orchestrator-fixture.js'

const CACHED: TaskConfig = {
  exec: { command: 'true' },
  inputs: { files: ['src/**'] },
  outputs: { files: [] },
  cache: true,
}
const UNCACHED: TaskConfig = { exec: { command: 'true' } }
const GROUP: TaskConfig = {}
const PERSISTENT: TaskConfig = { exec: { command: 'true', persistent: {} } }

/** A graph from `id → [config, deps]`; each project's directory is `/ws/<project>`. */
function graph(spec: Record<string, [TaskConfig, string[]]>): Map<string, TaskNode> {
  const nodes = new Map<string, TaskNode>()
  for (const [id, [config, deps]] of Object.entries(spec)) {
    const [projectName, taskName] = id.split('#') as [string, string]
    nodes.set(id, {
      id,
      projectName,
      projectDir: `/ws/${projectName}`,
      taskName,
      config,
      deps,
      requested: false,
    })
  }
  return nodes
}

const keyedOf = (nodes: Map<string, TaskNode>, id: string): string[] =>
  [...keyedProjects(nodes)(nodes.get(id)!)].sort()

const withTasks = (config: TaskConfig, tasks: string[]): TaskConfig => ({
  ...config,
  inputs: { ...config.inputs!, tasks },
})

describe('the walk (R3)', () => {
  it('a group chain down to a cached `source` keys its project', () => {
    const nodes = graph({
      'app#test': [CACHED, ['app#install']],
      'app#install': [GROUP, ['ui#build']],
      'ui#build': [GROUP, ['ui#source']],
      'ui#source': [CACHED, []],
    })
    expect(keyedOf(nodes, 'app#test')).toEqual(['/ws/ui'])
  })

  it('an uncached task keys its own project and is walked through', () => {
    // The design assumed an uncached task's hash folds no files. It folds
    // every file of its project: no `cache` means no `inputs.files`, and
    // that is `**/*` (R4 below holds it to the key).
    const bare = graph({
      'app#test': [CACHED, ['ui#build']],
      'ui#build': [UNCACHED, []],
    })
    expect(keyedOf(bare, 'app#test')).toEqual(['/ws/ui'])
    const through = graph({
      'app#test': [CACHED, ['ui#build']],
      'ui#build': [UNCACHED, ['lib#source']],
      'lib#source': [CACHED, []],
    })
    expect(keyedOf(through, 'app#test')).toEqual(['/ws/lib', '/ws/ui'])
  })

  it('one without inputs that declares outputs keys those alone, not its project', () => {
    const nodes = graph({
      'app#test': [CACHED, ['ui#gen']],
      'ui#gen': [{ exec: { command: 'x' }, outputs: { files: ['gen/**'] } }, ['lib#source']],
      'lib#source': [CACHED, []],
    })
    expect(keyedOf(nodes, 'app#test')).toEqual(['/ws/lib'])
  })

  it('a group keys nothing of its own project', () => {
    const nodes = graph({
      'app#test': [CACHED, ['ui#ci']],
      'ui#ci': [GROUP, ['lib#source']],
      'lib#source': [CACHED, []],
    })
    expect(keyedOf(nodes, 'app#test')).toEqual(['/ws/lib'])
  })

  it("the task's own `inputs.tasks` drops what it excludes", () => {
    const nodes = graph({
      'app#test': [withTasks(CACHED, ['^*', '!^build']), ['ui#build', 'lib#source']],
      'ui#build': [CACHED, []],
      'lib#source': [CACHED, []],
    })
    expect(keyedOf(nodes, 'app#test')).toEqual(['/ws/lib'])
  })

  it('a hop with `inputs.tasks: []` keys its own project and stops the walk there', () => {
    const nodes = graph({
      'app#test': [CACHED, ['mid#bundle']],
      'mid#bundle': [withTasks(CACHED, []), ['ui#source']],
      'ui#source': [CACHED, []],
    })
    expect(keyedOf(nodes, 'app#test')).toEqual(['/ws/mid'])
  })

  it('a transitive route through a third project', () => {
    const nodes = graph({
      'app#test': [CACHED, ['mid#build']],
      'mid#build': [CACHED, ['ui#source']],
      'ui#source': [CACHED, []],
    })
    expect(keyedOf(nodes, 'app#test')).toEqual(['/ws/mid', '/ws/ui'])
  })

  it('a persistent task is keyed as an uncached one: it and what is beneath it count', () => {
    const nodes = graph({
      'app#test': [CACHED, ['ui#dev']],
      'ui#dev': [PERSISTENT, ['mid#source']],
      'mid#source': [CACHED, []],
    })
    expect(keyedOf(nodes, 'app#test')).toEqual(['/ws/mid', '/ws/ui'])
  })

  // The key folds the shared hash while either group is selected: a
  // negation drops only what it names (excluding one excluded both, and a
  // change beneath them replayed the old hit).
  it('two groups over the same members share one hash: excluding one keeps the other', () => {
    const nodes = graph({
      'app#test': [withTasks(CACHED, ['^*', '!ui#pack']), ['ui#pack', 'ui#pack2']],
      'ui#pack': [GROUP, ['ui#source']],
      'ui#pack2': [GROUP, ['ui#source']],
      'ui#source': [CACHED, []],
    })
    expect(keyedOf(nodes, 'app#test')).toEqual(['/ws/ui'])
    // CONTROL: excluding both keys neither.
    const both = graph({
      'app#test': [withTasks(CACHED, ['^*', '!ui#pack', '!ui#pack2']), ['ui#pack', 'ui#pack2']],
      'ui#pack': [GROUP, ['ui#source']],
      'ui#pack2': [GROUP, ['ui#source']],
      'ui#source': [CACHED, []],
    })
    expect(keyedOf(both, 'app#test')).toEqual([])
  })

  // A `graph` plugin may leave a node's deps in any order; the group hash
  // sorts its members, so the stand-in must too.
  it('two groups over the same members in another order share one hash', () => {
    const nodes = graph({
      'app#test': [withTasks(CACHED, ['^*', '!ui#pack']), ['ui#pack', 'ui#pack2']],
      'ui#pack': [GROUP, ['ui#a', 'ui#b']],
      'ui#pack2': [GROUP, ['ui#b', 'ui#a']],
      'ui#a': [CACHED, []],
      'ui#b': [CACHED, []],
    })
    expect(keyedOf(nodes, 'app#test')).toEqual(['/ws/ui'])
  })

  // `--exclude-dependencies` leaves a group's `deps` without its dropped
  // members (keyed via `excludedUpstream`) and with order-only edges (keyed
  // by nothing); `computeGroupHash` reads `keyUpstream`, so the stand-in
  // must too, or two groups the key tells apart collapse into one.
  it('a group under --exclude-dependencies stands in for the dependencies its hash folds', () => {
    const dropped = (n: Map<string, TaskNode>, id: string, gen: string) => {
      n.get(id)!.excludedUpstream = [
        { node: n.get(gen)!, status: 'success', exitCode: 0, durationMs: 0, hash: gen },
      ]
    }
    const viaDropped = graph({
      'app#test': [withTasks(CACHED, ['^*']), ['ui#pack', 'lib#pack']],
      'ui#pack': [GROUP, []],
      'lib#pack': [GROUP, []],
      'ui#gen': [CACHED, []],
      'lib#gen': [CACHED, []],
    })
    dropped(viaDropped, 'ui#pack', 'ui#gen')
    dropped(viaDropped, 'lib#pack', 'lib#gen')
    expect(keyedOf(viaDropped, 'app#test')).toEqual(['/ws/lib', '/ws/ui'])

    const orderOnly = graph({
      'app#test': [withTasks(CACHED, ['^*', '!ui#pack']), ['ui#pack', 'ui#pack2']],
      'ui#pack': [GROUP, ['ui#source']],
      'ui#pack2': [GROUP, ['ui#source']],
      'ui#source': [CACHED, []],
    })
    orderOnly.get('ui#pack')!.orderOnly = ['ui#source']
    expect(keyedOf(orderOnly, 'app#test')).toEqual(['/ws/ui'])
  })

  // A group with `cache` is keyed as a task is (`computeGroupKey`, the
  // default `build`'s path): its project counts and `inputs.tasks`
  // selects what it folds. Only core's default or a `graph` plugin leaves
  // one; the loader refuses it from a config.
  it('a group with `cache` folds as a task does', () => {
    const nodes = graph({
      'app#test': [CACHED, ['app#ci']],
      'app#ci': [
        { inputs: { files: [], tasks: [] }, outputs: { files: [] }, cache: true },
        ['lib#source'],
      ],
      'lib#source': [CACHED, []],
    })
    expect(keyedOf(nodes, 'app#test')).toEqual(['/ws/app'])
  })

  // Walked once: each edge is read once, and a second ask reads none. A
  // diamond (`a#y` → `a#x`, both under the root) puts `a#x` on the stack
  // twice before it is combined.
  it('a shared subgraph is walked once, and a repeat ask walks nothing', () => {
    const nodes = graph({
      'app#test': [CACHED, ['a#x', 'a#y']],
      'a#y': [CACHED, ['a#x']],
      'a#x': [CACHED, ['a#z']],
      'a#z': [CACHED, []],
    })
    let gets = 0
    const counted = new Map(nodes)
    counted.get = (id: string) => {
      gets++
      return nodes.get(id)
    }
    const keyed = keyedProjects(counted)
    expect([...keyed(nodes.get('app#test')!)]).toEqual(['/ws/a'])
    expect(gets).toBe(4)
    keyed(nodes.get('app#test')!)
    expect(gets).toBe(4)
  })

  it('the task itself is not counted, and a shared subgraph answers the same for each asker', () => {
    const nodes = graph({
      'app#test': [CACHED, ['app#source', 'ui#source']],
      'app#lint': [CACHED, ['ui#source']],
      'app#source': [CACHED, []],
      'ui#source': [CACHED, []],
    })
    const keyed = keyedProjects(nodes)
    expect([...keyed(nodes.get('app#lint')!)]).toEqual(['/ws/ui'])
    expect([...keyed(nodes.get('app#test')!)].sort()).toEqual(['/ws/app', '/ws/ui'])
    expect([...keyed(nodes.get('ui#source')!)]).toEqual([])
  })

  // Asked by a sandboxed task that executes, over its whole fold: a
  // recursion per edge threw `RangeError` at the 50,000 the builder takes
  // (item 737).
  it('a 50,000-deep chain keys the project at its bottom', () => {
    const DEPTH = 50_000
    const spec: Record<string, [TaskConfig, string[]]> = {}
    for (let i = 0; i < DEPTH - 1; i++) {
      spec[`app#t${i}`] = [
        i % 2 === 0 ? CACHED : GROUP,
        [i + 2 < DEPTH ? `app#t${i + 1}` : 'lib#source'],
      ]
    }
    spec['lib#source'] = [CACHED, []]
    expect(keyedOf(graph(spec), 'app#t0')).toEqual(['/ws/app', '/ws/lib'])
  })
})

// The source of truth is the key: for each shape, `run()` computes
// `@x/app#test`'s real hash, then every other project's `src/index.js` is
// edited in turn. The hash must move for exactly the projects K(T) names —
// both directions, so a K(T) that drifts from the hash path either way
// (wider: a sibling granted whose edit does not move the key; narrower: a
// keyed dependency denied) is red here whatever the rows above say.
describe('K(T) is what moves the key (R4)', () => {
  let fixture: Fixture
  const dirs = new Map<string, string>()
  const PROJECTS = ['@x/ui', '@x/mid', '@x/other']

  beforeAll(async () => {
    fixture = await makeWorkspace('vx-keyed-', {
      '@x/mid': ['@x/ui'],
      '@x/app': ['@x/ui', '@x/mid'],
    })
    dirs.set(
      '@x/ui',
      await addProject(fixture.root, '@x/ui', {
        files: { 'src/index.js': 'export const ui = 1\n' },
        config: `
          export default {
            tasks: {
              source: {
                exec: { command: 'true' },
                inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true,
              },
              build: {
                exec: { command: 'true' },
                dependsOn: ['source'],
                inputs: { files: ['src/**'] },
              },
              bare: { exec: { command: 'true' }, inputs: { files: ['src/**'] } },
              pack: { dependsOn: ['source'] },
              pack2: { dependsOn: ['source'] },
              dev: {
                exec: { command: 'true', persistent: {} },
                dependsOn: ['source'],
                inputs: { files: ['src/**'] },
              },
            },
          }
        `,
      }),
    )
    dirs.set(
      '@x/mid',
      await addProject(fixture.root, '@x/mid', {
        files: { 'src/index.js': 'export const mid = 1\n' },
        config: `
          export default {
            tasks: {
              relay: { dependsOn: ['^source'] },
              bundle: {
                exec: { command: 'true' },
                dependsOn: ['^source'],
                inputs: { files: ['src/**'], tasks: [] }, outputs: { files: [] }, cache: true,
              },
            },
          }
        `,
      }),
    )
    dirs.set(
      '@x/other',
      await addProject(fixture.root, '@x/other', {
        files: { 'src/index.js': 'export const other = 1\n' },
        config: `
          export default {
            tasks: {
              source: {
                exec: { command: 'true' },
                inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true,
              },
            },
          }
        `,
      }),
    )
  }, TIMEOUT)

  afterAll(async () => {
    await rm(fixture.root, { recursive: true, force: true })
  })

  interface Shape {
    title: string
    dependsOn: string[]
    tasks?: string[]
    keyed: string[]
  }
  const shapes: Shape[] = [
    { title: 'a group chain to a cached source', dependsOn: ['install'], keyed: ['@x/ui'] },
    {
      title: 'an uncached task with no route of its own',
      dependsOn: ['@x/ui#bare'],
      keyed: ['@x/ui'],
    },
    { title: 'through an uncached task', dependsOn: ['@x/ui#build'], keyed: ['@x/ui'] },
    {
      title: "the task's own filter",
      dependsOn: ['@x/ui#build'],
      tasks: ['^*', '!^build'],
      keyed: [],
    },
    { title: 'a hop that folds nothing', dependsOn: ['@x/mid#bundle'], keyed: ['@x/mid'] },
    { title: 'a route through a third project', dependsOn: ['@x/mid#relay'], keyed: ['@x/ui'] },
    { title: 'a persistent task in between', dependsOn: ['@x/ui#dev'], keyed: ['@x/ui'] },
    {
      title: 'two groups over the same members, one excluded',
      dependsOn: ['@x/ui#pack', '@x/ui#pack2'],
      tasks: ['^*', '!@x/ui#pack'],
      keyed: ['@x/ui'],
    },
    {
      title: 'two groups over the same members, both excluded',
      dependsOn: ['@x/ui#pack', '@x/ui#pack2'],
      tasks: ['^*', '!@x/ui#pack', '!@x/ui#pack2'],
      keyed: [],
    },
  ]

  const appConfig = (s: Shape): string => `
    export default {
      tasks: {
        install: { dependsOn: ['^pack'] },
        test: {
          exec: { command: 'true' },
          dependsOn: ${JSON.stringify(s.dependsOn)},
          inputs: { files: ['src/**']${s.tasks === undefined ? '' : `, tasks: ${JSON.stringify(s.tasks)}`} },
          outputs: { files: [] },
          cache: true,
        },
      },
    }
  `

  // Two paths derive a key: the live one folds the upstream outcomes as
  // they finish (`--force`, or any run with a remote cache), and the local
  // classify pass derives stable keys up front (stable-keys.ts), whose
  // hash a miss then saves under. K(T) must hold under both.
  const testRun = async (live: boolean) => {
    const r = await run({
      cwd: fixture.root,
      tasks: ['@x/app#test'],
      log: silentLogger(fixture),
      ...(live ? { cache: FORCE } : {}),
    })
    expect(r.ok).toBe(true)
    const test = r.outcomes.find((o) => o.node.id === '@x/app#test')!
    const nodes = new Map(r.outcomes.map((o) => [o.node.id, o.node]))
    return { hash: test.hash!, node: test.node, nodes }
  }

  /** The projects whose `src/index.js` edit moves `@x/app#test`'s key. */
  const movers = async (live: boolean, title: string): Promise<string[]> => {
    const base = (await testRun(live)).hash
    const moved: string[] = []
    for (const p of PROJECTS) {
      const file = path.join(dirs.get(p)!, 'src', 'index.js')
      const before = await readFile(file, 'utf8')
      await appendFile(file, `// ${title}\n`)
      try {
        if ((await testRun(live)).hash !== base) moved.push(p)
      } finally {
        await writeFile(file, before)
      }
    }
    return moved
  }

  for (const s of shapes) {
    it(
      s.title,
      async () => {
        await rm(path.join(fixture.root, 'packages', 'x-app'), { recursive: true, force: true })
        await addProject(fixture.root, '@x/app', {
          files: { 'src/index.js': 'export const app = 1\n' },
          config: appConfig(s),
        })
        const { node, nodes } = await testRun(true)
        const keyed = keyedProjects(nodes)(node)
        expect(PROJECTS.filter((p) => keyed.has(dirs.get(p)!))).toEqual(s.keyed)

        expect(await movers(true, s.title)).toEqual(s.keyed)
        expect(await movers(false, s.title)).toEqual(s.keyed)
        // One key on both paths, or a `--force` or remote run saves entries
        // a plain local run never probes (a persistent upstream once split
        // them: the classify pass hashed it and the live path did not).
        expect((await testRun(false)).hash).toBe((await testRun(true)).hash)
      },
      TIMEOUT,
    )
  }
})

// Under `--exclude-dependencies` the key folds what `keyUpstream` hands it:
// the scheduled edges less the order-only ones, plus the dropped ones'
// keys. The walk read `node.deps`, which holds the order-only edges and
// lacks the dropped ones (C-36's probe).
describe('K(T) under --exclude-dependencies', () => {
  async function keyedOfTest(
    genTasks: string,
  ): Promise<{ keyed: string[]; ui: string; app: string }> {
    const fixture = await makeWorkspace('vx-keyed-exclude-', { '@x/app': ['@x/ui'] })
    try {
      const ui = await addProject(fixture.root, '@x/ui', {
        files: { 'src/index.js': 'export const ui = 1\n' },
        config: `export default { tasks: { build: {
          exec: { command: 'true' },
          inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true,
        } } }`,
      })
      const app = await addProject(fixture.root, '@x/app', {
        files: { 'src/index.js': 'export const app = 1\n' },
        config: `export default { tasks: {
          gen: {
            exec: { command: 'true' },
            dependsOn: ['^build'],
            inputs: { files: ['src/**']${genTasks} }, outputs: { files: [] }, cache: true,
          },
          test: {
            exec: { command: 'true' },
            dependsOn: ['gen'],
            inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true,
          },
        } }`,
      })
      const prepared = await prepareRun(
        {
          cwd: fixture.root,
          tasks: ['@x/app#test', '@x/ui#build'],
          excludeDependencies: ['gen'],
          log: silentLogger(fixture),
        },
        silentLogger(fixture),
      )
      try {
        const test = prepared.nodes.get('@x/app#test')!
        expect(test.orderOnly).toEqual(['@x/ui#build'])
        const keyed = [...keyedProjects(prepared.nodes, prepared.keyOnly)(test)].sort()
        return { keyed, ui, app }
      } finally {
        prepared.cache.close()
      }
    } finally {
      await rm(fixture.root, { recursive: true, force: true })
    }
  }

  it(
    'an order-only edge keys nothing: a dropped gen that folds no task keys its own project only',
    async () => {
      const { keyed, app } = await keyedOfTest(', tasks: []')
      expect(keyed).toEqual([app])
    },
    TIMEOUT,
  )

  it(
    'a dropped dependency keys what it folds: gen over ^build keys ui through it',
    async () => {
      const { keyed, ui, app } = await keyedOfTest('')
      expect(keyed).toEqual([app, ui].sort())
    },
    TIMEOUT,
  )
})

// What a dependant granted a keyed package whole is warned of reading: the
// ignored paths no key answers for. `dist/` under `outputs: { files: [] }`
// was laid by no hit and held another branch's build.
describe('unkeyedIgnoredOf', () => {
  let root: string
  let ui: string
  beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'vx-unkeyed-'))
    ui = path.join(root, 'ui')
    for (const d of ['dist/client', 'dist/server', 'gen/x', 'gen/y', 'src/generated'])
      await mkdir(path.join(ui, d), { recursive: true })
  })
  afterAll(async () => {
    await rm(root, { recursive: true, force: true })
  })
  const ignored = () =>
    ['dist', 'node_modules', 'lib/node_modules', 'gen', 'src/generated'].map((p) =>
      path.join(ui, p),
    )
  const unkeyed = async (tasks: Partial<TaskConfig>[], others: Partial<TaskConfig>[] = []) =>
    (
      await unkeyedIgnoredOf(
        async () => ignored(),
        async () => [
          { dir: ui, tasks: tasks as TaskConfig[] },
          { dir: path.join(root, 'app'), tasks: others as TaskConfig[] },
        ],
        root,
      )(ui)
    ).map((p) => p.slice(ui.length + 1))

  it('names what no task names, never node_modules', async () => {
    expect(await unkeyed([{ outputs: { files: [] } }])).toEqual(['dist', 'gen', 'src/generated'])
  })

  it('leaves a declared output and an ignored input head, split around them', async () => {
    const t = { outputs: { files: ['dist/client/**'] }, inputs: { files: ['gen/x/**'] } }
    expect((await unkeyed([t])).sort()).toEqual(['dist/server', 'gen/y', 'src/generated'])
  })

  // A glob keys no ignored file: `src/**` does not key `src/generated`.
  it('names an ignored path under a narrower input glob', async () => {
    expect(
      await unkeyed([{ inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] } }]),
    ).toEqual(['gen', 'src/generated'])
  })

  it("leaves another project's task's declared output there", async () => {
    expect(await unkeyed([], [{ outputs: { files: [], workspaceFiles: ['ui/gen/**'] } }])).toEqual([
      'dist',
      'src/generated',
    ])
  })

  it('names nothing where an output may lie anywhere in the project', async () => {
    expect(await unkeyed([{ outputs: { files: ['*.tsbuildinfo'] } }])).toEqual([])
  })
})

// A narrower output glob leaves the files beside it undeclared: with
// `dist/*.js` declared, `dist/types.d.ts` a dependant read after a branch
// switch was the other branch's, and no word said so.
describe('unkeyedIgnoredOf beside a narrower output glob', () => {
  let ui: string
  beforeAll(async () => {
    ui = await mkdtemp(path.join(tmpdir(), 'vx-unkeyed-beside-'))
    for (const f of ['dist/ui.js', 'dist/types.d.ts', 'dist/chunks/a.js', 'dist/maps/ui.js.map'])
      await Bun.write(path.join(ui, f), 'x')
    await mkdir(path.join(ui, 'dist/cache'), { recursive: true })
    await Bun.write(path.join(ui, 'dist/cache/state.json'), 'x')
  })
  afterAll(async () => {
    await rm(ui, { recursive: true, force: true })
  })
  const unkeyedOf = async (lists: string[][]) =>
    (
      await unkeyedIgnoredOf(
        async () => [path.join(ui, 'dist')],
        async () => [
          { dir: ui, tasks: lists.map((files) => ({ outputs: { files } }) as TaskConfig) },
        ],
        path.dirname(ui),
      )(ui)
    )
      .map((p) => p.slice(ui.length + 1))
      .sort()
  const unkeyed = (outputs: string[]) => unkeyedOf([outputs])

  it('names the files beside it, a folder holding none of its files whole', async () => {
    expect(await unkeyed(['dist/*.js'])).toEqual([
      'dist/cache',
      'dist/chunks',
      'dist/maps',
      'dist/types.d.ts',
    ])
    expect(await unkeyed(['./dist/**/*.js'])).toEqual([
      'dist/cache',
      'dist/maps',
      'dist/types.d.ts',
    ])
  })

  it('names what a `!` entry takes back', async () => {
    expect(await unkeyed(['dist/**', '!dist/cache/**'])).toEqual(['dist/cache'])
  })

  it("matches each task's list as the save does: braces, `!` per list, a root `!`", async () => {
    expect(await unkeyed(['dist/{cache,maps}', 'dist/*.js'])).toEqual([
      'dist/chunks',
      'dist/types.d.ts',
    ])
    expect(await unkeyed(['dist/**', '!**/*.map'])).toEqual(['dist/maps'])
    expect(await unkeyed(['dist/*/'])).toEqual(['dist/types.d.ts', 'dist/ui.js'])
    expect(await unkeyedOf([['dist/**', '!dist/cache/**'], ['dist/cache/**']])).toEqual([])
  })

  it('names no link there: its target is judged where it lies', async () => {
    await symlink('../src', path.join(ui, 'dist/assets'))
    try {
      expect(await unkeyed(['dist/**/*.js'])).toEqual([
        'dist/cache',
        'dist/maps',
        'dist/types.d.ts',
      ])
    } finally {
      await rm(path.join(ui, 'dist/assets'))
    }
  })

  it('CONTROL: a folder glob names nothing there', async () => {
    expect(await unkeyed(['dist/**'])).toEqual([])
    expect(await unkeyed(['dist'])).toEqual([])
    expect(await unkeyed(['dist/'])).toEqual([])
  })
})

it('knows the projects nested in one with no task in the run, by its name', () => {
  const ui = { projectName: 'ui', projectDir: '/w/ui' } as TaskNode
  const nested = new Map([
    ['ui', ['/w/ui/icons']],
    ['root', ['/w/ui', '/w/app']],
  ])
  const of = nestedDirsOf(new Map([['ui#build', ui]]), new Map(), nested)
  expect(of('/w/ui')).toEqual(['/w/ui/icons'])
  expect(of('/w', 'root')).toEqual(['/w/ui', '/w/app'])
  expect(of('/w')).toEqual([])
})
