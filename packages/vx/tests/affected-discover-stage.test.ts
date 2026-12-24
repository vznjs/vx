// A run takes names from the config lock and edges from the dependencies
// lock, so a record that moved there moved keys though no config did: `--affected` selects
// at least every task whose key changed.
import { mkdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, expect, it } from 'bun:test'
import { lock } from './helpers/orchestrator.js'
import { dry } from './helpers/parity.js'
import { PLUGIN_IMPORT, pluginSource } from './helpers/plugin.js'
import { addProject, gitIn, makeWorkspace } from './helpers/workspace.js'

const made: string[] = []
afterEach(async () => {
  for (const d of made.splice(0)) await rm(d, { recursive: true, force: true })
})

// Its answer is `graph.json` at the root, as nx() answers from Nx's graph.
const GRAPH = pluginSource(
  'org/graph',
  `{ discover: (ctx) => JSON.parse(require('node:fs').readFileSync(
      require('node:path').join(ctx.workspaceRoot, 'graph.json'), 'utf8')) }`,
)

const build = `export default { tasks: { build: {
  exec: { command: 'true' }, dependsOn: ['^build'], inputs: { files: ['src/**'] },
} } }`

type Entry = { dir: string; name?: string; deps?: string[] }

async function workspace(graph: Entry[], extra: (root: string) => Promise<void> = async () => {}) {
  const root = await makeWorkspace({ prefix: 'vx-affected-discover-' })
  made.push(root)
  await Bun.write(
    path.join(root, '.vx/workspace.mjs'),
    `${PLUGIN_IMPORT}export default { plugins: [${GRAPH}] }\n`,
  )
  for (const name of ['a', 'b', 'other'])
    await addProject(root, name, { config: build, files: { 'src/x': '1\n' } })
  await extra(root)
  await Bun.write(path.join(root, 'graph.json'), JSON.stringify(graph))
  await lock(root)
  const git = gitIn(root)
  git('add', '-A')
  git('commit', '-q', '-m', 'base')
  return root
}

async function commitGraph(root: string, graph: Entry[]): Promise<void> {
  await Bun.write(path.join(root, 'graph.json'), JSON.stringify(graph))
  await lock(root)
  const git = gitIn(root)
  git('add', '-A')
  git('commit', '-q', '-m', 'head')
}

const ids = async (root: string) =>
  (await dry(root, ['build', '--affected=HEAD~1'])).map((t) => t.id).sort()

it('an edge the discover stage adds selects the project that gained it', async () => {
  const root = await workspace([
    { dir: 'packages/a', name: 'a', deps: [] },
    { dir: 'packages/b', name: 'b', deps: [] },
  ])
  await commitGraph(root, [
    { dir: 'packages/a', name: 'a', deps: [] },
    { dir: 'packages/b', name: 'b', deps: ['packages/a'] },
  ])
  const tasks = await dry(root, ['build', '--affected=HEAD~1'])
  // a#build runs as b's dependency; only b is affected.
  expect(tasks.map((t) => [t.id, t.affected ?? null])).toEqual([
    ['b#build', { kind: 'workspace', file: '.vx/dependencies.lock' }],
    ['a#build', null],
  ])
})

it('a project the discover stage renames is selected with its dependants', async () => {
  const root = await workspace([
    { dir: 'packages/a', name: 'a', deps: [] },
    { dir: 'packages/b', name: 'b', deps: ['packages/a'] },
  ])
  await commitGraph(root, [
    { dir: 'packages/a', name: 'alpha', deps: [] },
    { dir: 'packages/b', name: 'b', deps: ['packages/a'] },
  ])
  expect(await ids(root)).toEqual(['alpha#build', 'b#build'])
})

it('a deleted project the discover stage added selects its dependants', async () => {
  const graph = (gen: boolean): Entry[] => [
    { dir: 'packages/a', name: 'a', deps: [] },
    { dir: 'packages/b', name: 'b', deps: gen ? ['tools/gen'] : [] },
    ...(gen ? [{ dir: 'tools/gen', name: 'gen', deps: [] }] : []),
  ]
  const root = await workspace(graph(true), async (r) => {
    await mkdir(path.join(r, 'tools/gen'), { recursive: true })
    await Bun.write(path.join(r, 'tools/gen/x'), '1\n')
  })
  await rm(path.join(root, 'tools'), { recursive: true })
  await commitGraph(root, graph(false))
  expect(await ids(root)).toEqual(['b#build'])
})

// The nested folder's own files did not move: only the discovery list did (a
// wider or narrower `workspaces` glob), so no marker file is in the diff.
const NESTED: Entry = { dir: 'packages/a/examples/x', name: 'x' }
for (const [joins, edited] of [
  [true, false],
  [false, false],
  [true, true],
])
  it(`a nested package that ${joins ? 'joins' : 'leaves'} the workspace${edited ? ', its manifest edited too,' : ''} selects the project around it`, async () => {
    const graph = (nested: boolean): Entry[] => [
      { dir: 'packages/a', name: 'a', deps: [] },
      { dir: 'packages/b', name: 'b', deps: [] },
      ...(nested ? [NESTED] : []),
    ]
    const root = await workspace(graph(!joins), async (root) => {
      await mkdir(path.join(root, NESTED.dir, 'src'), { recursive: true })
      await Bun.write(path.join(root, NESTED.dir, 'package.json'), '{"name":"x"}\n')
      for (const name of ['a', 'b'])
        await Bun.write(
          path.join(root, `packages/${name}/vx.config.mjs`),
          build.replace("'src/**'", "'**'"),
        )
    })
    const keys = async (args: string[]) =>
      new Map((await dry(root, ['build', ...args])).map((t) => [t.id, t.hash]))
    const before = await keys(['--all'])
    if (edited)
      await Bun.write(
        path.join(root, NESTED.dir, 'package.json'),
        '{"name":"x","version":"1.0.0"}\n',
      )
    await commitGraph(root, graph(joins!))
    const after = await keys(['--all'])
    expect(after.get('a#build')).not.toBe(before.get('a#build'))
    expect(after.get('b#build')).toBe(before.get('b#build')!)
    expect((await ids(root)).filter((id) => id !== 'x#build')).toEqual(['a#build'])
  })

// `git ls-files --cached` still names what `rm -r` took: unstaged, the project
// around it was selected for files it never got back.
it('a deleted nested package selects nothing of the project around it, staged or not', async () => {
  const rest = [
    { dir: 'packages/a', name: 'a', deps: [] },
    { dir: 'packages/b', name: 'b', deps: [] },
  ]
  const root = await workspace([...rest, NESTED], async (root) => {
    await mkdir(path.join(root, NESTED.dir, 'src'), { recursive: true })
    await Bun.write(path.join(root, NESTED.dir, 'package.json'), '{"name":"x"}\n')
    await Bun.write(path.join(root, NESTED.dir, 'src/x'), '1\n')
  })
  await rm(path.join(root, NESTED.dir), { recursive: true })
  await Bun.write(path.join(root, 'graph.json'), JSON.stringify(rest))
  await lock(root)
  const affected = async () => (await dry(root, ['build', '--affected=HEAD'])).map((t) => t.id)
  expect(await affected()).toEqual([])
  gitIn(root)('add', '-A')
  expect(await affected()).toEqual([])
})
