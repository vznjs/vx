// `{ dependentTasksOutputFiles }` hashes the outputs of the tasks a target
// depends on; vx folds those tasks' keys through `dependsOn`. With the
// producer not migrated (nx-examples' .NET ProductsApi, no dotnet on the
// box) the codegen kept no edge, keyed nothing it reads, and replayed the
// old generated client after the OpenAPI document changed (Growth round 2).
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import type { PackageMeta } from '../src/packages.js'
import { mapNxWorkspace, type NxGraph } from '../src/nx/nx-map.js'

let root: string
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'vx-nx-dependent-outputs-'))
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

async function meta(name: string): Promise<PackageMeta> {
  const dir = path.join(root, 'libs', name)
  await mkdir(dir, { recursive: true })
  await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name }))
  return { name, dir, packageJson: { name } as never, configPath: null }
}

const codegen = {
  command: 'openapi-ts',
  cache: true,
  inputs: [{ dependentTasksOutputFiles: '**/obj/ProductsApi.json' }],
  dependsOn: [{ target: 'build', projects: ['products-api'] }],
  outputs: ['{projectRoot}/src/generated'],
}

async function codegenTask(withProducer: boolean) {
  const metas = [await meta('types'), ...(withProducer ? [await meta('products-api')] : [])]
  const nodes: Record<string, unknown> = {
    types: { data: { root: 'libs/types', targets: { codegen } } },
  }
  if (withProducer)
    nodes['products-api'] = {
      data: { root: 'libs/products-api', targets: { build: { command: 'b', cache: true } } },
    }
  const m = await mapNxWorkspace(root, metas, { nodes, dependencies: {} } as NxGraph, {
    cacheable: new Set(),
  })
  return m.projects.find((p) => p.name === 'types')!.tasks.find((t) => t.name === 'codegen')!
}

it('a reader of dependency outputs whose producer is not migrated runs uncached and says why', async () => {
  const t = await codegenTask(false)
  expect(t.task!['cache']).toBeUndefined()
  expect(t.todos).toContain(
    'reads `**/obj/ProductsApi.json` from the outputs of the tasks it depends on, and no task it depends on is migrated (dependsOn [{"target":"build","projects":["products-api"]}]) — uncached here, so it never replays output generated from an older input; migrate the producer and depend on it to cache this task',
  )
})

it('control: with the producer migrated, the edge folds its key and the reader stays cached', async () => {
  const t = await codegenTask(true)
  expect(t.task!['dependsOn']).toEqual(['products-api#build'])
  expect(t.task!['cache']).toBeDefined()
  expect(t.todos.join('\n')).not.toContain('dependsOn')
})

it('a reader whose `^build` reaches no migrated project runs uncached too', async () => {
  // nx-examples: the codegen's `^build` producer is an implicit dependency
  // on the .NET ProductsApi, which is no node once @nx/dotnet fails to load.
  // Another project's `build` kept the edge through the mapping, and the
  // graph left it reaching nothing (Growth, nx-codegen-dropped-producer.sh).
  // Here Nx links the producer's node, and vx carries no tasks for it.
  const metas = [await meta('types'), await meta('ui'), await meta('products-api')]
  const nodes: Record<string, unknown> = {
    types: {
      data: { root: 'libs/types', targets: { codegen: { ...codegen, dependsOn: ['^build'] } } },
    },
    ui: { data: { root: 'libs/ui', targets: { build: { command: 'b', cache: true } } } },
    'products-api': {
      data: { root: 'libs/products-api', targets: { build: { command: 'b', cache: true } } },
    },
  }
  const dependencies = {
    types: [{ source: 'types', target: 'products-api', type: 'implicit' }],
    ui: [],
    'products-api': [],
  }
  const m = await mapNxWorkspace(root, metas, { nodes, dependencies } as NxGraph, {
    cacheable: new Set(),
    attached: new Set(['types', 'ui']),
  })
  const t = m.projects.find((p) => p.name === 'types')!.tasks.find((t) => t.name === 'codegen')!
  expect(t.task!['cache']).toBeUndefined()
  expect(t.todos).toContain(
    'reads `**/obj/ProductsApi.json` from the outputs of the tasks it depends on, and no task it depends on is migrated (dependsOn ["^build"]) — uncached here, so it never replays output generated from an older input; migrate the producer and depend on it to cache this task',
  )
})

it('control: a `^build` that reaches a migrated dependency keeps the reader cached', async () => {
  const types = await meta('types')
  const pkg = { name: 'types', dependencies: { ui: '*' } }
  await writeFile(path.join(types.dir, 'package.json'), JSON.stringify(pkg))
  const metas = [{ ...types, packageJson: pkg as never }, await meta('ui')]
  const nodes: Record<string, unknown> = {
    types: {
      data: { root: 'libs/types', targets: { codegen: { ...codegen, dependsOn: ['^build'] } } },
    },
    ui: { data: { root: 'libs/ui', targets: { build: { command: 'b', cache: true } } } },
  }
  const graph = {
    nodes,
    dependencies: { types: [{ source: 'types', target: 'ui', type: 'static' }], ui: [] },
  }
  const m = await mapNxWorkspace(root, metas, graph as NxGraph, { cacheable: new Set() })
  const t = m.projects.find((p) => p.name === 'types')!.tasks.find((t) => t.name === 'codegen')!
  expect(t.task!['cache']).toBeDefined()
  expect(t.todos.join('\n')).not.toContain('dependsOn')
})

it('a leaf’s `^build` reader stays cached: Nx links no dependency, so it reads nothing', async () => {
  // @nx/js/typescript infers `build` with `dependsOn: ["^build"]` and a
  // transitive `dependentTasksOutputFiles`; on a leaf library Nx caches it,
  // and nx() ran it uncached every time (hunt, 2026-11-08).
  const metas = [await meta('a'), await meta('b')]
  const build = {
    command: 'tsc --build',
    cache: true,
    dependsOn: ['^build'],
    inputs: [{ dependentTasksOutputFiles: '**/*.d.ts', transitive: true }],
    outputs: ['{projectRoot}/dist'],
  }
  const nodes: Record<string, unknown> = {
    a: { data: { root: 'libs/a', targets: { build } } },
    b: { data: { root: 'libs/b', targets: { build } } },
  }
  const dependencies = { a: [], b: [{ source: 'b', target: 'a', type: 'static' }] }
  const m = await mapNxWorkspace(root, metas, { nodes, dependencies } as NxGraph, {
    cacheable: new Set(),
  })
  const t = m.projects.find((p) => p.name === 'a')!.tasks.find((t) => t.name === 'build')!
  expect(t.task!['cache']).toBe(true)
  expect(t.todos.join('\n')).not.toContain('dependsOn')
})

it('a reader with no `dependsOn` stays cached: Nx has no task to read outputs from', async () => {
  // @nx/vitest infers `dependentTasksOutputFiles: "**/*.js"` on every test
  // target, with no `dependsOn`; Nx caches it, and the migration ran
  // analog's e2e `vitest` targets uncached with a todo naming a producer
  // that never existed (analogjs/analog, 2026-11-23).
  const metas = [await meta('app')]
  const vitest = {
    command: 'vitest run',
    cache: true,
    inputs: ['{projectRoot}/**/*', { dependentTasksOutputFiles: '**/*.js', transitive: true }],
    outputs: ['{workspaceRoot}/coverage/{projectRoot}'],
  }
  const nodes = { app: { data: { root: 'libs/app', targets: { vitest } } } }
  const m = await mapNxWorkspace(root, metas, { nodes, dependencies: { app: [] } } as NxGraph, {
    cacheable: new Set(),
  })
  const t = m.projects.find((p) => p.name === 'app')!.tasks.find((t) => t.name === 'vitest')!
  expect(t.task!['cache']).toBe(true)
  expect(t.todos.join('\n')).not.toContain('depends on')
})

it('a reader whose project has none of the targets it depends on stays cached', async () => {
  // `targetDefaults` gives every `test` a `build` edge; `scripts` builds
  // nothing, so Nx links nothing and caches its test. vx never did, and
  // named a producer to migrate that never existed.
  const metas = [await meta('scripts'), await meta('api')]
  const test = {
    command: 'vitest run',
    cache: true,
    dependsOn: ['build'],
    inputs: ['{projectRoot}/**/*', { dependentTasksOutputFiles: '**/*.js' }],
  }
  // CONTROL: api has a build vx maps nothing for, so its test may read it.
  const dotnet = { executor: '@nx/dotnet:build' }
  const nodes = {
    scripts: { data: { root: 'libs/scripts', targets: { test } } },
    api: { data: { root: 'libs/api', targets: { test, build: dotnet } } },
  }
  const m = await mapNxWorkspace(
    root,
    metas,
    { nodes, dependencies: { scripts: [], api: [] } } as NxGraph,
    { cacheable: new Set() },
  )
  const t = (p: string) =>
    m.projects.find((x) => x.name === p)!.tasks.find((x) => x.name === 'test')!
  expect(t('scripts').task!['cache']).toBe(true)
  expect(t('scripts').todos).toEqual([])
  expect(t('api').task!['dependsOn']).toEqual(['build'])
})
