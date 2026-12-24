// After a script `syncInjectedDepsAfterScripts` names, pnpm copies the package
// into the projects that install it injected. The script inlined, no pnpm ran,
// and those projects built with the old copy, green (conform, 12-22).
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it } from 'bun:test'
import type { MigrationPlan } from '@vzn/vx'
import { migrateScripts } from '../src/migrate-scripts.js'
import { mapNxWorkspace, type NxGraph } from '../src/nx/nx-map.js'
import type { PackageMeta } from '../src/packages.js'
import { mapTurboWorkspace } from '../src/turbo/turbo-map.js'
import { ownSplice } from './helpers/turbo-own.js'

const SCRIPTS = { prebuild: 'echo pre', build: 'tsup', docs: 'typedoc' }
const YAML = 'packages: [packages/*]\n'
const SYNCED = 'syncInjectedDepsAfterScripts: [build]\n'

async function plansOf(
  files: Record<string, string>,
  scripts: Record<string, string> = SCRIPTS,
): Promise<Record<string, MigrationPlan>> {
  const root = await mkdtemp(path.join(tmpdir(), 'vx-pnpm-synced-'))
  try {
    const dir = path.join(root, 'packages', 'lib')
    await mkdir(dir, { recursive: true })
    const packageJson = { name: 'lib', scripts }
    await writeFile(path.join(root, 'package.json'), '{"name":"root"}')
    await writeFile(path.join(dir, 'package.json'), JSON.stringify(packageJson))
    for (const [name, text] of Object.entries(files)) await writeFile(path.join(root, name), text)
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
    return {
      scripts: migrateScripts(metas),
      turbo: await mapTurboWorkspace(root, metas, { splice: ownSplice, persistentTodo: 'P' }),
      nx: await mapNxWorkspace(root, metas, graph, { cacheable: new Set() }),
    } as unknown as Record<string, MigrationPlan>
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

const taskOf = (plan: MigrationPlan, name: string) =>
  plan.projects[0]!.tasks.find((t) => t.name === name)!.task as {
    exec?: { command: string; env?: object }
    inputs?: { stability?: object }
  }

async function commands(...args: Parameters<typeof plansOf>): Promise<Record<string, unknown>> {
  return Object.fromEntries(
    Object.entries(await plansOf(...args)).map(([from, plan]) => [
      from,
      ['build', 'docs'].map((name) => taskOf(plan, name).exec?.command),
    ]),
  )
}

const own = ['pnpm run build', 'typedoc']
const ALL = { scripts: own, turbo: own, nx: own }

it('pnpm runs the scripts it syncs injected packages after, from every source', async () => {
  const lock = { 'pnpm-lock.yaml': '' }
  expect(await commands({ ...lock, 'pnpm-workspace.yaml': YAML + SYNCED })).toEqual(ALL)
  // Named in a file it includes, or in `.npmrc` (pnpm 10).
  expect(
    await commands({
      ...lock,
      'pnpm-workspace.yaml': `${YAML}include: { ./more.yaml: '*' }\n`,
      'more.yaml': SYNCED,
    }),
  ).toEqual(ALL)
  expect(
    await commands({
      ...lock,
      'pnpm-workspace.yaml': YAML,
      '.npmrc': 'sync-injected-deps-after-scripts[]=build\n',
    }),
  ).toEqual(ALL)
  // CONTROL: npm syncs nothing.
  const got = await commands({ 'package-lock.json': '', 'pnpm-workspace.yaml': YAML + SYNCED })
  for (const [build] of Object.values(got) as string[][]) expect(build).toContain('tsup')
})

it("is no group over the script it calls, and is judged by the script's own text", async () => {
  const files = { 'pnpm-lock.yaml': '', 'pnpm-workspace.yaml': YAML + SYNCED }
  const called = { build: 'pnpm run compile', compile: 'tsc', docs: 'typedoc' }
  expect(await commands(files, called)).toEqual(ALL)
  // tshy rewrites the package.json that is an input.
  const tshy = await plansOf(files, { build: 'tshy', docs: 'typedoc' })
  expect(taskOf(tshy['turbo']!, 'build').inputs?.stability).toEqual({ strategy: 'mutable' })
  const nx = await plansOf(files, { build: 'nx exec -- tsc', docs: 'typedoc' })
  expect(JSON.stringify(taskOf(nx['nx']!, 'build').exec)).toContain('NX_TASK_TARGET_PROJECT')
})
