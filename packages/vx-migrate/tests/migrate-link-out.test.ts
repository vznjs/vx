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

// With no build, core's default build keys `**` and refuses the link (TanStack's
// query-test-utils): the translation writes that no-op with the link taken back.
it('a package with no build gets the default build written with the link taken back', async () => {
  await writeFile(path.join(root, 'turbo.json'), JSON.stringify({ tasks: { lint: {} } }))
  await writeFile(path.join(root, 'oxlint.config.ts'), 'export default {}\n')
  const dir = path.join(root, 'packages', 'u')
  await mkdir(dir, { recursive: true })
  await symlink('../../oxlint.config.ts', path.join(dir, 'root.oxlint.config.ts'))
  const plain = path.join(root, 'packages', 'p')
  await mkdir(plain, { recursive: true })
  await writeFile(path.join(plain, 'a.txt'), 'a\n')
  const git = (...args: string[]) => Bun.spawnSync({ cmd: ['git', ...args], cwd: root })
  git('init', '-q')
  git('add', '-A')
  const meta = (name: string, d: string): PackageMeta => ({
    name,
    dir: d,
    packageJson: { name, scripts: { lint: 'oxlint' } } as never,
    configPath: null,
  })
  const projects = (await migrateTurbo(root, [meta('u', dir), meta('p', plain)])).projects
  const build = (name: string) =>
    projects.find((p) => p.name === name)!.tasks.find((t) => t.name === 'build')?.task
  expect(build('u')).toEqual({
    dependsOn: ['^build'],
    inputs: { files: ['**', '!root.oxlint.config.ts'], workspaceFiles: ['oxlint.config.ts'] },
  })
  // No link out: core's default build stays.
  expect(build('p')).toBeUndefined()
})

// turbo.json naming the link itself (`inputs: ['src/**', 'root.cfg']`): a `!`
// beside it is refused by `vx lock`, so the name goes and the target is keyed.
it('a link named by itself is replaced by its target, not negated', async () => {
  await writeFile(
    path.join(root, 'turbo.json'),
    JSON.stringify({ tasks: { build: { inputs: ['src/**', 'root.cfg'] } } }),
  )
  await writeFile(path.join(root, 'cfg.txt'), 'c\n')
  const dir = path.join(root, 'packages', 'a')
  await mkdir(path.join(dir, 'src'), { recursive: true })
  await writeFile(path.join(dir, 'src', 'x.ts'), 'x\n')
  await symlink('../../cfg.txt', path.join(dir, 'root.cfg'))
  const git = (...args: string[]) => Bun.spawnSync({ cmd: ['git', ...args], cwd: root })
  git('init', '-q')
  git('add', '-A')
  const metas: PackageMeta[] = [
    {
      name: 'a',
      dir,
      packageJson: { name: 'a', scripts: { build: 'cat root.cfg' } } as never,
      configPath: null,
    },
  ]
  const build = (await migrateTurbo(root, metas)).projects[0]!.tasks.find(
    (t) => t.name === 'build',
  )!
  const inputs = (build.task as { inputs: Record<string, string[]> }).inputs
  expect(inputs['files']).not.toContain('root.cfg')
  expect(inputs['files']).not.toContain('!root.cfg')
  expect(inputs['workspaceFiles']).toContain('cfg.txt')
})
