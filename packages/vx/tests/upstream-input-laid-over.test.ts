// What an uncached task changed on another machine counts against the tasks
// above it, until a cached one wrote the file again.

import path from 'node:path'
import { expect, it } from 'bun:test'
import type { TaskNode } from '../src/graph/index.js'
import { KeyedTasks } from '../src/orchestrator/upstream-inputs.js'

const root = '/ws'
const node = (name: string, deps: string[], config: object): [string, TaskNode] => [
  `a#${name}`,
  {
    id: `a#${name}`,
    projectName: 'a',
    projectDir: path.join(root, 'a'),
    taskName: name,
    config: { exec: { command: 'true' }, inputs: { files: [] }, ...config },
    deps: deps.map((d) => `a#${d}`),
    requested: false,
  } as unknown as TaskNode,
]
const reads = { cache: true, inputs: { files: ['gen/**'] } }
const writes = { outputs: { files: ['gen/**'] } }

/** Whether `read`, over `tasks`, is keyed on other bytes than it reads once `by` changed `a/gen/x`. */
const misnamed = (by: string, ...tasks: [string, TaskNode][]): boolean => {
  const nodes = new Map(tasks)
  const keyed = new KeyedTasks(nodes, 0, 0)
  keyed.changedElsewhere(nodes.get(`a#${by}`)!, ['a/gen/x'])
  return keyed.keyedElsewhere(nodes.get('a#read')!, () => [], root)
}

it('counts no change a cached task wrote over before the reader', () => {
  const gen = node('gen', [], {})
  expect(misnamed('gen', gen, node('read', ['gen'], reads))).toBe(true)
  const fmt = node('fmt', ['gen'], { cache: true, ...writes })
  expect(misnamed('gen', gen, fmt, node('read', ['fmt'], reads))).toBe(false)
  // An uncached one's outputs stay on its worker.
  expect(misnamed('gen', gen, node('fmt', ['gen'], writes), node('read', ['fmt'], reads))).toBe(
    true,
  )
})

it('counts a change made after a cached task wrote the file', () => {
  const tasks = [
    node('gen', [], {}),
    node('fmt', ['gen'], { cache: true, ...writes }),
    node('late', ['fmt'], {}),
    node('read', ['late'], reads),
  ]
  expect(misnamed('late', ...tasks)).toBe(true)
  const nodes = new Map(tasks)
  const keyed = new KeyedTasks(nodes, 0, 0)
  for (const id of ['a#gen', 'a#late']) keyed.changedElsewhere(nodes.get(id)!, ['a/gen/x'])
  expect(keyed.keyedElsewhere(nodes.get('a#read')!, () => [], root)).toBe(true)
})
