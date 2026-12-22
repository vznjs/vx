// create-t3-turbo: the root `dev` depends on `^dev` and each app's own
// turbo.json `extends` it to persistent. Nothing depends on an app, yet
// each app's `dev` carried the note asking for `readyWhen` so dependents
// unblock: core's prune matched the `^dev` by name alone.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it } from 'bun:test'
import type { PackageMeta } from '../src/packages.js'
import { mapTurboWorkspace } from '../src/turbo/turbo-map.js'

it("drops a persistent task's readiness note when no edge reaches it, keeps it when one does", async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'vx-turbo-persist-'))
  try {
    await writeFile(
      path.join(root, 'turbo.json'),
      JSON.stringify({ tasks: { dev: { dependsOn: ['^dev'], cache: false, persistent: false } } }),
    )
    const pkg = async (
      rel: string,
      name: string,
      deps: Record<string, string>,
      persistent: boolean,
    ) => {
      const dir = path.join(root, rel)
      await mkdir(dir, { recursive: true })
      if (persistent)
        await writeFile(
          path.join(dir, 'turbo.json'),
          JSON.stringify({ extends: ['//'], tasks: { dev: { persistent: true } } }),
        )
      const packageJson = { name, scripts: { dev: 'run-dev' }, dependencies: deps }
      return { name, dir, packageJson: packageJson as never, configPath: null } as PackageMeta
    }
    const metas = [
      await pkg('apps/nextjs', '@acme/nextjs', { '@acme/ui': 'workspace:*' }, true),
      await pkg('packages/ui', '@acme/ui', { '@acme/api': 'workspace:*' }, true),
      await pkg('packages/api', '@acme/api', {}, false),
    ]
    const m = await mapTurboWorkspace(root, metas, {
      splice: (_k, v) => v,
      persistentTodo: 'READY',
    })
    const todos = Object.fromEntries(m.projects.map((p) => [p.name, p.tasks[0]!.todos]))
    expect(todos).toEqual({ '@acme/nextjs': [], '@acme/ui': ['READY'], '@acme/api': [] })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// Each `^` task walked its package's whole closure and tested every package at
// each step: 13 s at 1,000 packages, minutes at 2,000.
it('maps 1,500 packages in one chain', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'vx-turbo-chain-'))
  try {
    const tasks = { build: { dependsOn: ['^build'], outputs: ['dist/**'] } }
    await writeFile(path.join(root, 'turbo.json'), JSON.stringify({ tasks }))
    const metas = Array.from({ length: 1_500 }, (_, i): PackageMeta => {
      const dependencies = i === 0 ? {} : { [`p${i - 1}`]: 'workspace:*' }
      return {
        name: `p${i}`,
        dir: path.join(root, 'packages', `p${i}`),
        packageJson: { name: `p${i}`, scripts: { build: 'tsc' }, dependencies } as never,
        configPath: null,
      }
    })
    const m = await mapTurboWorkspace(root, metas, { splice: (_k, v) => v, persistentTodo: '' })
    expect(m.projects).toHaveLength(1_500)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}, 30_000)
