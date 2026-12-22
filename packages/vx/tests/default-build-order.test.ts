// vx's own `build` of a package that declares none is keyed on the package's
// files, and stands behind the package's writers wherever one command waits
// for both: keyed first, that command's result was saved under old files.
import { expect, it } from 'bun:test'
import { DEFAULT_BUILD, type TaskNode } from '../src/graph/index.js'
import { orderDefaultBuilds } from '../src/orchestrator/default-build-order.js'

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
const ordered = (nodes: Map<string, TaskNode>): Record<string, readonly string[]> => {
  orderDefaultBuilds(nodes, '/w')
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

it('two packages whose writers wait for each other’s build close no loop', () => {
  const nodes = graph(
    ['a#build', DEFAULT_BUILD],
    ['b#build', DEFAULT_BUILD],
    ['a#gen', EXEC, ['b#build']],
    ['b#gen', EXEC, ['a#build']],
    ['app#build', EXEC, ['a#build', 'a#gen', 'b#build', 'b#gen']],
  )
  expect(Object.keys(ordered(nodes))).toEqual(['a#build'])
})
