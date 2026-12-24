// vx's own `build` of a package that declares none is keyed on the package's
// files, and stands behind the package's writers wherever one command waits
// for both: keyed first, that command's result was saved under old files.
import { readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { DEFAULT_BUILD, type TaskNode } from '../src/graph/index.js'
import { orderDefaultBuilds } from '../src/orchestrator/default-build-order.js'
import { topoOrder } from '../src/orchestrator/stable-keys.js'
import { vx } from './helpers/vx.js'
import { addProject, makeWorkspace } from './helpers/workspace.js'

const EXEC = { exec: { command: 'x' }, inputs: { files: ['a'] } }

function graph(...tasks: [id: string, config: object, deps?: string[]][]): Map<string, TaskNode> {
  return new Map(
    tasks.map(([id, config, deps = []]) => {
      const [projectName, taskName] = id.split('#') as [string, string]
      const projectDir = `/w/packages/${projectName}`
      return [id, { id, projectName, taskName, projectDir, config, deps } as unknown as TaskNode]
    }),
  )
}
const ordered = (
  nodes: Map<string, TaskNode>,
  ignored: ReadonlySet<string> = new Set(),
): Record<string, readonly string[]> => {
  orderDefaultBuilds(nodes, '/w', ignored)
  return Object.fromEntries(
    [...nodes.values()].flatMap((n) => (n.orderOnly === undefined ? [] : [[n.id, n.orderOnly]])),
  )
}

it('orders the build behind a writer one command waits for too', () => {
  const nodes = graph(
    ['ui#build', DEFAULT_BUILD],
    ['ui#gen', EXEC],
    ['app#build', EXEC, ['ui#build', 'ui#gen']],
  )
  expect(ordered(nodes)).toEqual({ 'ui#build': ['ui#gen'] })
  expect(nodes.get('ui#build')!.deps).toEqual(['ui#gen'])
})

it('adds no wait where no command waits for both, or the task writes nothing here', () => {
  expect(
    ordered(
      graph(
        ['ui#build', DEFAULT_BUILD],
        ['ui#gen', EXEC],
        ['app#build', EXEC, ['ui#build']],
        ['app#test', EXEC, ['ui#gen']],
      ),
    ),
  ).toEqual({})
  expect(
    ordered(
      graph(
        ['ui#build', DEFAULT_BUILD],
        ['ui#check', { ...EXEC, cache: true }],
        ['app#build', EXEC, ['ui#build', 'ui#check']],
      ),
    ),
  ).toEqual({})
})

it('a writer behind its own package’s build by another of its tasks adds no wait', () => {
  const nodes = graph(
    ['ui#build', DEFAULT_BUILD],
    ['ui#lint', EXEC, ['ui#build']],
    ['ui#gen', { ...EXEC, cache: true, outputs: { files: ['src/gen/**'] } }, ['ui#lint']],
    ['app#build', EXEC, ['ui#build', 'ui#gen']],
    ['app#test', EXEC, ['ui#build']],
  )
  expect(ordered(nodes)).toEqual({})
  expect(nodes.get('app#build')!.deps).toEqual(['ui#build', 'ui#gen'])
})

it('two packages whose writers wait for each other’s build close no loop', () => {
  const nodes = graph(
    ['a#build', DEFAULT_BUILD],
    ['b#build', DEFAULT_BUILD],
    ['a#gen', EXEC, ['b#build']],
    ['b#gen', EXEC, ['a#build']],
    ['app#build', EXEC, ['a#build', 'a#gen', 'b#build', 'b#gen']],
  )
  expect(ordered(nodes)).toEqual({ 'a#build (2)': ['a#gen'], 'b#build (2)': ['b#gen'] })
  expect(nodes.get('app#build')!.deps).toEqual(['a#build (2)', 'a#gen', 'b#build (2)', 'b#gen'])
  expect(topoOrder(nodes)).toHaveLength(nodes.size)
})

it('a writer that declares a file for one build holds back its own only where asked', () => {
  const nodes = graph(
    ['a#build', DEFAULT_BUILD],
    ['b#build', DEFAULT_BUILD],
    ['a#gen', { ...EXEC, outputs: { files: [], workspaceFiles: ['packages/b/src/gen/**'] } }],
    ['app#both', EXEC, ['a#build', 'a#gen', 'b#build']],
    ['app#one', EXEC, ['a#build']],
    ['app#other', EXEC, ['b#build']],
  )
  expect(ordered(nodes)).toEqual({ 'a#build (2)': ['a#gen'], 'b#build': ['a#gen'] })
  expect(nodes.get('app#one')!.deps).toEqual(['a#build'])
  expect(nodes.get('app#both')!.deps).toEqual(['a#build (2)', 'a#gen', 'b#build'])
})

it('a command that does not wait for the writer keeps the build as it was', () => {
  const nodes = graph(
    ['ui#build', DEFAULT_BUILD],
    ['ui#typecheck', EXEC],
    ['mid#build', DEFAULT_BUILD, ['ui#build']],
    ['web#build', EXEC, ['mid#build', 'ui#build']],
    ['web#typecheck', EXEC, ['mid#build', 'ui#build', 'ui#typecheck']],
  )
  expect(ordered(nodes)).toEqual({ 'ui#build (2)': ['ui#typecheck'] })
  expect(nodes.get('web#build')!.deps).toEqual(['mid#build', 'ui#build'])
  expect(nodes.get('mid#build')!.deps).toEqual(['ui#build'])
  expect(nodes.get('ui#build')!.deps).toEqual([])
  // Through the package between too, whose own build has nothing to wait for.
  expect(nodes.get('web#typecheck')!.deps).toEqual([
    'mid#build (2)',
    'ui#build (2)',
    'ui#typecheck',
  ])
  expect(nodes.get('mid#build (2)')!.deps).toEqual(['ui#build (2)'])
})

/** Every task `id` waits for, transitively. */
function waitsOf(nodes: ReadonlyMap<string, TaskNode>, id: string): Set<string> {
  const under = new Set<string>()
  const stack = [...nodes.get(id)!.deps]
  while (stack.length > 0) {
    const at = stack.pop()!
    if (under.has(at)) continue
    under.add(at)
    stack.push(...nodes.get(at)!.deps)
  }
  return under
}

const GEN = { ...EXEC, cache: true, outputs: { files: ['src/gen/**'] } }

it.each([
  ['cached', GEN, []],
  ['uncached', { ...GEN, cache: false }, []],
  ['cached and ignored by git', GEN, undefined],
  ['uncached and ignored by git', { ...GEN, cache: false }, ['ui#build (2)']],
])('a build beside one that waits for a declared writer waits as well: %s', (what, gen, twins) => {
  const nodes = graph(
    ['ui#build', DEFAULT_BUILD],
    ['ui#gen', gen],
    ['app#build', EXEC, ['ui#build', 'ui#gen']],
    ['shop#build', EXEC, ['ui#build']],
  )
  const ignored = new Set(what.includes('ignored') ? ['packages/ui/src/gen/**'] : [])
  expect(ordered(nodes, ignored)).toEqual(
    twins === undefined ? {} : { [twins[0] ?? 'ui#build']: ['ui#gen'] },
  )
  expect(nodes.get('shop#build')!.deps).toEqual(['ui#build'])
})

// Its test kept the result of the old client in the run that made the new one.
it.each([
  ['written to a tracked file', [], ['schema#gen']],
  ['written to a file git ignores', ['packages/client/src/gen.ts'], undefined],
])(
  'a build waits for a generator in another package for every command: %s',
  (_, ignored, order) => {
    const nodes = graph(
      ['client#build', DEFAULT_BUILD],
      [
        'schema#gen',
        { ...GEN, outputs: { files: [], workspaceFiles: ['packages/client/src/gen.ts'] } },
      ],
      ['app#build', EXEC, ['client#build', 'schema#gen']],
      ['app#test', EXEC, ['client#build']],
    )
    expect(ordered(nodes, new Set(ignored))).toEqual(
      order === undefined ? {} : { 'client#build': order },
    )
    expect(nodes.get('app#test')!.deps).toEqual(['client#build'])
  },
)

// A generator that takes the build's key while the other generator writes is
// never saved, and neither is what comes after it.
it('a writer waits for the writers of a build it waits for', () => {
  const nodes = graph(
    ['schema#build', DEFAULT_BUILD],
    ['client#build', DEFAULT_BUILD, ['schema#build']],
    ['schema#gen', GEN],
    ['client#gen', GEN, ['schema#build']],
    ['sdk#gen', GEN, ['client#build', 'client#gen']],
    ['app#build', EXEC, ['client#build', 'client#gen', 'schema#build', 'schema#gen', 'sdk#gen']],
  )
  expect(ordered(nodes)).toEqual({ 'client#build': ['client#gen'], 'schema#build': ['schema#gen'] })
  expect(waitsOf(nodes, 'client#gen')).toContain('schema#gen')
  expect(topoOrder(nodes)).toHaveLength(nodes.size)
})

it('one of two writers that wait for each other’s build waits for the other', () => {
  const nodes = graph(
    ['a#build', DEFAULT_BUILD],
    ['b#build', DEFAULT_BUILD],
    ['a#gen', GEN, ['b#build']],
    ['b#gen', GEN, ['a#build']],
    ['app#build', EXEC, ['a#build', 'a#gen', 'b#build', 'b#gen']],
  )
  ordered(nodes)
  expect(topoOrder(nodes)).toHaveLength(nodes.size)
  const waiting = ['a#gen', 'b#gen'].filter((id) =>
    [...waitsOf(nodes, id)].some((w) => w.endsWith('#gen')),
  )
  expect(waiting).toHaveLength(1)
})

it.each([undefined, 0])('no order of random writers closes a loop, twins %p', (twins) => {
  let seed = 7
  const pick = (n: number): number => (seed = (seed * 48271) % 2147483647) % n
  for (let round = 0; round < 1000; round++) {
    const tasks: [string, object, string[]][] = []
    const names = ['a', 'b', 'c', 'd']
    for (const p of names) tasks.push([`${p}#build`, DEFAULT_BUILD, []])
    for (const p of names)
      for (const t of ['gen', 'check', 'group'])
        if (pick(3) > 0) {
          const deps = tasks.map(([id]) => id).filter(() => pick(4) === 0)
          tasks.push([`${p}#${t}`, t === 'gen' ? GEN : t === 'check' ? EXEC : {}, deps])
        }
    const nodes = graph(...tasks)
    const own = new Map(
      tasks.filter(([, c]) => 'exec' in c).map(([id]) => [id, nodes.get(id)!.deps.length]),
    )
    const waited = new Map([...own.keys()].map((id) => [id, waitsOf(nodes, id)]))
    orderDefaultBuilds(nodes, '/w', undefined, twins)
    expect(topoOrder(nodes)).toHaveLength(nodes.size)
    // Only a writer that declares its files, and what it waits for, is waited for unasked.
    for (const [id, before] of waited) {
      const news = [...waitsOf(nodes, id)].filter((w) => !before.has(w))
      if (news.some((w) => w.endsWith('#check')))
        expect(news.some((w) => w.endsWith('#gen'))).toBe(true)
    }
    for (const [id, deps] of own) expect(nodes.get(id)!.deps).toHaveLength(deps)
  }
})

// Each set of type checks asked of a build was one more node: 40,000 for 1,600
// such packages, and 19 s of planning.
it('packages whose tests wait for ^build and ^typecheck keep the plan in proportion', () => {
  let seed = 7
  const pick = (n: number): number => (seed = (seed * 48271) % 2147483647) % n
  const tasks: [string, object, string[]][] = []
  for (let i = 0; i < 400; i++) {
    const below = [...new Set(Array.from({ length: i > 0 ? 8 : 0 }, () => pick(pick(i) + 1)))]
    tasks.push([`p${i}#build`, DEFAULT_BUILD, below.map((d) => `p${d}#build`)])
    tasks.push([`p${i}#typecheck`, EXEC, []])
    const waits = below.flatMap((d) => [`p${d}#build`, `p${d}#typecheck`])
    tasks.push([`p${i}#test`, { ...EXEC, cache: true }, waits])
  }
  const nodes = graph(...tasks)
  orderDefaultBuilds(nodes, '/w')
  // 8,785 before.
  expect(nodes.size).toBeLessThan(1_200 + 1_000)
  expect(topoOrder(nodes)).toHaveLength(nodes.size)
})

it('past the limit a build still waits for the writer all its askers wait for', () => {
  const more = ['x', 'y', 'z']
  const nodes = graph(
    ['ui#build', DEFAULT_BUILD],
    ['ui#typecheck', EXEC],
    ...more.map((m): [string, object] => [`ui#${m}`, EXEC]),
    ...more.map((m): [string, object, string[]] => [
      `app#${m}`,
      { ...EXEC, cache: true },
      ['ui#build', 'ui#typecheck', `ui#${m}`],
    ]),
  )
  orderDefaultBuilds(nodes, '/w', new Set(), 0)
  expect(nodes.get('ui#build')!.deps).toEqual(['ui#typecheck'])
  expect(nodes.size).toBe(8)
})

it('a chain of 20,000 default builds is walked, one more node for each at most', () => {
  const ids = Array.from({ length: 20_000 }, (_, i) => `p${i}#build`)
  const nodes = graph(
    ['p0#gen', EXEC],
    ...ids.map((id, i): [string, object, string[]] => [
      id,
      DEFAULT_BUILD,
      i > 0 ? [ids[i - 1]!] : [],
    ]),
    ['app#build', EXEC, [ids.at(-1)!]],
    ['app#test', EXEC, [ids.at(-1)!, 'p0#gen']],
  )
  expect(ordered(nodes)).toEqual({ 'p0#build (2)': ['p0#gen'] })
  expect(nodes.size).toBe(40_003)
})

it('a failed type check skips no build, is named once, and moves no key', async () => {
  const root = await makeWorkspace({ prefix: 'vx-default-build-order-', edges: { web: ['ui'] } })
  try {
    const task = (deps: string[], command: string, more = ''): string =>
      `{ dependsOn: ${JSON.stringify(deps)}, exec: { command: '${command}' }, inputs: { files: ['src/**'] }${more} }`
    await addProject(root, 'ui', {
      config: `export default { tasks: { typecheck: ${task([], 'test ! -e ../../fail')} } }\n`,
      files: { 'src/a.txt': 'ui\n' },
    })
    await addProject(root, 'web', {
      config: `export default { tasks: {
  build: ${task(['^build'], 'cp src/a.txt out.txt', `, outputs: { files: ['out.txt'] }, cache: true`)},
  typecheck: ${task(['^build', '^typecheck'], 'true', ', outputs: { files: [] }, cache: true')},
} }\n`,
      files: { 'src/a.txt': 'web\n', '.gitignore': 'out.txt\n' },
    })
    // Alone, the default build is ordered in place.
    const alone = await vx(root, ['run', 'web#typecheck'])
    expect(alone.code, alone.text).toBe(0)
    const beside = await vx(root, ['run', 'build', 'typecheck', '--all'])
    expect(beside.code, beside.text).toBe(0)
    expect(beside.text).toContain('local 1✓ 1∅ 1↑')
    expect(beside.text).not.toContain('(2)')
    const plan = await vx(root, ['run', 'build', 'typecheck', '--all', '--dry', '--format', 'json'])
    const { tasks } = JSON.parse(plan.out) as { tasks: { id: string; deps: string[] }[] }
    expect(Object.fromEntries(tasks.map((t) => [t.id, t.deps]))).toEqual({
      'ui#build': [],
      'ui#typecheck': [],
      'web#build': ['ui#build'],
      'web#typecheck': ['ui#build', 'ui#typecheck'],
    })
    await writeFile(path.join(root, 'fail'), '')
    await writeFile(path.join(root, 'packages/web/src/a.txt'), 'web 2\n')
    const failed = await vx(root, ['run', 'build', 'typecheck', '--all'])
    expect(failed.code, failed.text).toBe(1)
    expect(await readFile(path.join(root, 'packages/web/out.txt'), 'utf8')).toBe('web 2\n')
    expect(failed.text).toContain('web#typecheck • blocked by ui#typecheck')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}, 30_000)

it('a build beside a generator is saved on a fresh machine', async () => {
  const root = await makeWorkspace({
    prefix: 'vx-gen-beside-',
    edges: { app: ['ui'], shop: ['ui'] },
  })
  try {
    await addProject(root, 'ui', {
      config: `export default { tasks: { gen: { exec: { command: 'sleep 0.3; mkdir -p src/gen; cp schema src/gen/' }, inputs: { files: ['schema'] }, outputs: { files: ['src/gen/**'] }, cache: true } } }\n`,
      files: { schema: '1\n' },
    })
    for (const [name, deps] of [
      ['app', "'^build', '^gen'"],
      ['shop', "'^build'"],
    ] as const)
      await addProject(root, name, {
        config: `export default { tasks: { build: { dependsOn: [${deps}], exec: { command: 'cp src/a out' }, inputs: { files: ['src/**'] }, outputs: { files: ['out'] }, cache: true } } }\n`,
        files: { 'src/a': '', '.gitignore': 'out\n' },
      })
    const first = await vx(root, ['run', 'build', '--all'])
    expect(first.text).not.toContain('not saved')
    await rm(path.join(root, 'packages/ui/src/gen'), { recursive: true })
    const fresh = await vx(root, ['run', 'build', '--all'])
    expect(fresh.text).not.toContain('not saved')
    expect(fresh.text).toContain('local 2✓ 1↓')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}, 30_000)

const ROOTED = (...workspaceFiles: string[]): object => ({
  ...EXEC,
  cache: true,
  outputs: { files: [], workspaceFiles },
})

it.each([
  ['a file', ['packages/ui/src/gen.ts'], ['ui#build']],
  ['its folder', ['packages/ui'], ['ui#build']],
  ['every package', ['packages/*/src/gen.ts'], ['ui#build', 'web#build']],
  ['one that is not left out', ['!packages/ui/a', 'packages/web/a'], ['web#build']],
  ['none', ['schema.json', 'packages/uix/a'], []],
])('orders a build behind a root output in another package: %s', (_, outputs, builds) => {
  const nodes = graph(
    ['ui#build', DEFAULT_BUILD],
    ['web#build', DEFAULT_BUILD],
    ['api#gen', ROOTED(...outputs)],
    ['app#build', EXEC, ['ui#build', 'web#build', 'api#gen']],
  )
  expect(ordered(nodes)).toEqual(Object.fromEntries(builds.map((b) => [b, ['api#gen']])))
})

it('orders a build behind a generator only the command line names', () => {
  const nodes = graph(
    ['ui#build', DEFAULT_BUILD],
    ['web#build', DEFAULT_BUILD],
    ['api#gen', ROOTED('packages/ui/src/gen.ts')],
    // It names no file: nothing says that it writes one.
    ['web#check', EXEC],
    ['app#build', EXEC, ['ui#build', 'web#build']],
  )
  expect(ordered(nodes)).toEqual({ 'ui#build': ['api#gen'] })
})

it.each([
  ['cached', ', cache: true', ''],
  ['uncached', '', ''],
  // Waits as vx advises: its key was still taken for one from before the write.
  [
    'uncached behind a no-op',
    '',
    "build: { dependsOn: ['api#gen'], inputs: { files: ['src/**'] } }",
  ],
])(
  'saves what is built after a generator in another package: %s',
  async (_, cached, build) => {
    const root = await makeWorkspace({ prefix: 'vx-gen-into-', edges: { app: ['ui'] } })
    try {
      await addProject(root, 'api', {
        config: `export default { tasks: { gen: { exec: { command: 'sleep 0.1; cp schema ../ui/src/gen.txt' }, inputs: { files: ['schema'] }, outputs: { files: [], workspaceFiles: ['packages/ui/src/gen.txt'] }${cached} } } }\n`,
        files: { schema: '1\n' },
      })
      await addProject(root, 'ui', {
        config: `export default { tasks: { ${build} } }\n`,
        files: { 'src/gen.txt': '1\n' },
      })
      await addProject(root, 'app', {
        config: `export default { tasks: { build: { dependsOn: ['^build', 'api#gen'], exec: { command: 'cat ../ui/src/gen.txt > out.txt; echo >> ../../ran' }, inputs: { files: ['src/**'] }, outputs: { files: ['out.txt'] }, cache: true } } }\n`,
        files: { 'src/a': '', '.gitignore': 'out.txt\n' },
      })
      const ran: number[] = []
      for (const schema of ['1\n', undefined, '2\n', undefined]) {
        if (schema !== undefined) await writeFile(path.join(root, 'packages/api/schema'), schema)
        const r = await vx(root, ['run', 'app#build'])
        expect(r.code, r.text).toBe(0)
        ran.push((await readFile(path.join(root, 'ran'), 'utf8')).length)
      }
      expect(await readFile(path.join(root, 'packages/app/out.txt'), 'utf8')).toBe('2\n')
      expect(ran).toEqual([1, 1, 2, 2])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
  30_000,
)
