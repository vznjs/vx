// TanStack Query links `root.oxlint.config.ts -> ../../oxlint.config.ts` in
// every package. Turbo and Nx key the link; a translated `**` input took it
// in, and core refuses a link into another project's files (the root's), so
// every translated build failed at its key. The translation takes the link
// back and keys its target as a workspace file.
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import type { PackageMeta } from '../src/packages.js'
import { migrateTurbo } from '../src/migrate-turbo.js'

let root: string
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'vx-migrate-link-out-'))
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

it('a link to a committed file outside the project is taken back and keyed as a workspace file', async () => {
  await writeFile(
    path.join(root, 'turbo.json'),
    JSON.stringify({ tasks: { build: { outputs: ['dist/**'] }, lint: { inputs: ['src/**'] } } }),
  )
  await writeFile(path.join(root, 'oxlint.config.ts'), 'export default {}\n')
  await mkdir(path.join(root, 'shared'))
  await writeFile(path.join(root, 'shared', 'x.txt'), 'x\n')
  const dir = path.join(root, 'packages', 'a')
  await mkdir(path.join(dir, 'src'), { recursive: true })
  await writeFile(path.join(dir, 'src', 'index.ts'), 'export {}\n')
  await symlink('../../oxlint.config.ts', path.join(dir, 'root.oxlint.config.ts'))
  // A directory target may hold another project's outputs: left to core.
  await symlink('../../shared', path.join(dir, 'shared'))
  // A link inside the project stays an ordinary input.
  await symlink('src/index.ts', path.join(dir, 'main.ts'))
  const git = (...args: string[]) => Bun.spawnSync({ cmd: ['git', ...args], cwd: root })
  git('init', '-q')
  git('add', '-A')
  const metas: PackageMeta[] = [
    {
      name: 'a',
      dir,
      packageJson: { name: 'a', scripts: { build: 'tsc', lint: 'oxlint' } } as never,
      configPath: null,
    },
  ]
  const tasks = (await migrateTurbo(root, metas)).projects[0]!.tasks
  const inputs = (name: string) =>
    (tasks.find((t) => t.name === name)!.task as { inputs: Record<string, unknown> }).inputs
  expect(inputs('build')['files']).toContain('!root.oxlint.config.ts')
  expect(inputs('build')['workspaceFiles']).toContain('oxlint.config.ts')
  expect(inputs('build')['files']).not.toContain('!shared')
  expect(inputs('build')['files']).not.toContain('!main.ts')
  // `src/**` never took the link in: nothing to take back.
  expect(inputs('lint')['files']).not.toContain('!root.oxlint.config.ts')
  expect(inputs('lint')['workspaceFiles']).toBeUndefined()
})
