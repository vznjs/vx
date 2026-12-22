// `nx-release-publish` (@nx/js:release-publish), which Nx adds to every
// package, is not written by a migration: one note names the package
// manager's own publish (P2-8). `nx()` leaves it out too: two packages that
// need each other close a loop of `^nx-release-publish` edges, which Nx's own
// release ignores and `vx lock` refused the whole repo for.

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'bun:test'
import type { PackageMeta } from '../src/packages.js'
import { mapNxWorkspace, parseNxGraph } from '../src/nx/nx-map.js'

const publish = {
  executor: '@nx/js:release-publish',
  options: {},
  dependsOn: ['^nx-release-publish'],
}
const graph = {
  nodes: {
    a: {
      name: 'a',
      data: {
        root: 'libs/a',
        targets: {
          build: { executor: 'nx:run-commands', options: { command: 'tsc' } },
          'nx-release-publish': publish,
        },
      },
    },
    b: { name: 'b', data: { root: 'libs/b', targets: { 'nx-release-publish': publish } } },
  },
  dependencies: { a: [{ source: 'a', target: 'b', type: 'static' }] },
}

async function map(migration: boolean, g: unknown = graph) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vx-nx-publish-'))
  try {
    await writeFile(path.join(root, 'package.json'), '{"name":"root","private":true}')
    const metas: PackageMeta[] = ['a', 'b'].map((n) => ({
      name: n,
      dir: path.join(root, 'libs', n),
      packageJson: { name: n },
      configPath: null,
    }))
    return await mapNxWorkspace(root, metas, parseNxGraph(JSON.stringify(g), 'g'), {
      cacheable: new Set(),
      migration,
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

describe('nx-release-publish', () => {
  it('a migration writes no task for it, and one note', async () => {
    const mapped = await map(true)
    expect(mapped.projects.map((p) => [p.name, p.tasks.map((t) => t.name)])).toEqual([
      ['a', ['build']],
      ['b', []],
    ])
    expect(mapped.notes).toEqual([
      '`@nx/js:release-publish` on 2 projects (`nx-release-publish`, Nx release’s publish step) is not written: publish with your package manager (`npm publish`, `pnpm publish -r`, `bun publish`)',
    ])
  })

  it('nx() has no task for it either, and says nothing', async () => {
    const mapped = await map(false)
    expect(mapped.projects.map((p) => [p.name, p.tasks.map((t) => t.name)])).toEqual([
      ['a', ['build']],
      ['b', []],
    ])
    expect(mapped.notes).toEqual([])
  })

  // As an edge to the task it does not have, `ship` was green and published nothing.
  it('a target that opens with a call to it keeps the call', async () => {
    const own = structuredClone(graph)
    const targets = own.nodes.a.data.targets as Record<string, unknown>
    targets['ship'] = {
      executor: 'nx:run-commands',
      options: { commands: ['nx nx-release-publish a', 'echo done'], parallel: false },
    }
    const ship = (await map(false, own)).projects[0]!.tasks.find((t) => t.name === 'ship')!
    expect((ship.task!['exec'] as { command: string }).command).toContain('nx nx-release-publish a')
  })
})
