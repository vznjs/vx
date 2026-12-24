// After a script `syncInjectedDepsAfterScripts` names, pnpm copies the package
// into the projects that install it injected. The script inlined, no pnpm ran,
// and those projects built with the old copy, green (conform, 12-22).
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { migrateScripts } from '../src/migrate-scripts.js'
import { mapNxWorkspace, type NxGraph } from '../src/nx/nx-map.js'
import type { PackageMeta } from '../src/packages.js'
import { mapTurboWorkspace } from '../src/turbo/turbo-map.js'
import { ownSplice } from './helpers/turbo-own.js'

const SCRIPTS = { prebuild: 'echo pre', build: 'tsup', docs: 'typedoc' }

async function commands(lock: string): Promise<Record<string, unknown[]>> {
  const root = await mkdtemp(path.join(tmpdir(), 'vx-pnpm-synced-'))
  try {
    const dir = path.join(root, 'packages', 'lib')
    await mkdir(dir, { recursive: true })
    const packageJson = { name: 'lib', scripts: SCRIPTS }
    await writeFile(path.join(root, 'package.json'), '{"name":"root"}')
    await writeFile(path.join(dir, 'package.json'), JSON.stringify(packageJson))
    await writeFile(path.join(root, lock), '')
    await writeFile(
      path.join(root, 'pnpm-workspace.yaml'),
      'packages: [packages/*]\nsyncInjectedDepsAfterScripts: [build]\n',
    )
    await writeFile(path.join(root, 'turbo.json'), '{"tasks":{"build":{},"docs":{}}}')
    const metas: PackageMeta[] = [
      { name: 'lib', dir, packageJson: packageJson as never, configPath: null },
    ]
    const target = (script: string) => ({ executor: 'nx:run-script', options: { script } })
    const graph = {
      nodes: {
        lib: {
          data: {
            root: 'packages/lib',
            targets: { build: target('build'), docs: target('docs') },
          },
        },
      },
      dependencies: {},
    } as unknown as NxGraph
    const plans = {
      scripts: migrateScripts(metas),
      turbo: await mapTurboWorkspace(root, metas, { splice: ownSplice, persistentTodo: 'P' }),
      nx: await mapNxWorkspace(root, metas, graph, { cacheable: new Set() }),
    }
    return Object.fromEntries(
      Object.entries(plans).map(([from, plan]) => [
        from,
        ['build', 'docs'].map(
          (name) =>
            (
              plan.projects[0]!.tasks.find((t) => t.name === name)!.task!['exec'] as {
                command: string
              }
            ).command,
        ),
      ]),
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

it('pnpm runs the scripts it syncs injected packages after, from every source', async () => {
  const own = ['pnpm run build', 'typedoc']
  expect(await commands('pnpm-lock.yaml')).toEqual({ scripts: own, turbo: own, nx: own })
  // CONTROL: npm syncs nothing.
  const got = await commands('package-lock.json')
  for (const [build] of Object.values(got)) expect(build).toContain('tsup')
})
