// The default `build` (a no-op keyed on `**`) of a project that committed a
// link into another project failed its key, and every `^build` through it:
// a package README.md -> ../../README.md, with the root a project, stopped a
// scripts-only workspace. Its `**` is core's: it keys the file a link
// shows. A directory link may hold outputs of tasks its key does not fold,
// so that one is still refused, naming the build to declare.
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterAll, expect, it } from 'bun:test'
import { addProject, git, makeWorkspace } from './helpers/workspace.js'
import { vx } from './helpers/vx.js'

const roots: string[] = []
afterAll(async () => {
  for (const r of roots) await rm(r, { recursive: true, force: true })
})

const build = (cmd: string, deps: boolean): string =>
  `export default { tasks: { build: { ${deps ? "dependsOn: ['^build'], " : ''}exec: { command: '${cmd}' }, inputs: { files: ['src/**'] }, outputs: { files: ['out.txt'] }, cache: true } } }\n`

it('a default build keys the file its link into another project shows', async () => {
  const root = await makeWorkspace({
    prefix: 'vx-failed-default-build-',
    edges: { app: ['mid'], mid: ['lib'] },
  })
  roots.push(root)
  await writeFile(path.join(root, '.gitignore'), '.vx/cache/\nout.txt\n')
  await addProject(root, 'lib', {
    config: build('cp src/a.txt out.txt', false),
    files: { 'src/a.txt': 'lib\n', 'README.md': 'N1\n' },
  })
  const mid = await addProject(root, 'mid', { files: { 'src/a.txt': 'mid\n' } })
  await addProject(root, 'app', {
    config: build('cat ../mid/README.md > out.txt', true),
    files: { 'src/a.txt': 'app\n' },
  })
  await symlink('../lib/README.md', path.join(mid, 'README.md'))
  // lib#build's own output, which mid's key folds: keyed through lib#build.
  await symlink('../lib/out.txt', path.join(mid, 'lib-out.txt'))
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'init')

  const first = await vx(root, ['run', 'app#build'])
  expect(first.code, first.text).toBe(0)
  const out = path.join(root, 'packages', 'app', 'out.txt')
  expect(await readFile(out, 'utf8')).toBe('N1\n')
  // README.md is in no task's inputs but mid's default build, through the
  // link: its edit reaches app.
  await writeFile(path.join(root, 'packages', 'lib', 'README.md'), 'N2\n')
  const second = await vx(root, ['run', 'app#build'])
  expect(second.code, second.text).toBe(0)
  expect(await readFile(out, 'utf8')).toBe('N2\n')
  await rm(path.join(root, 'packages', 'lib', 'out.txt'))
  const third = await vx(root, ['run', 'app#build'])
  expect(third.code, third.text).toBe(0)
  expect(third.text).toMatch(/local 1✓ 1↓/)
  expect(third.text).not.toContain('not saved')
}, 30_000)

it('a default build refuses a directory link into another project and keeps its row', async () => {
  const root = await makeWorkspace({
    prefix: 'vx-failed-default-build-dir-',
    edges: { app: ['mid'], mid: ['lib'] },
  })
  roots.push(root)
  await addProject(root, 'lib', {
    config: build('touch out.txt', false),
    files: { 'src/a.txt': 'lib\n' },
  })
  const mid = await addProject(root, 'mid', { files: { 'src/a.txt': 'mid\n' } })
  await addProject(root, 'app', {
    config: build('touch out.txt', true),
    files: { 'src/a.txt': 'app\n' },
  })
  await mkdir(path.join(mid, 'node_modules'))
  await symlink('../../lib', path.join(mid, 'node_modules', 'lib'))
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'init')

  const r = await vx(root, ['run', 'app#build'])
  expect(r.code).toBe(1)
  expect(r.text).toContain(
    '[vx] mid#build: cache key not derived: mid declares no build, so its default build keys every file of the project: packages/mid/node_modules/lib is a link into the project lib (packages/lib)',
  )
  expect(r.text).toContain(
    `Declare build in mid's vx.config with dependsOn ['^build'], as the default has, inputs.files that take the link back with "!node_modules/lib", and inputs.workspaceFiles that name "packages/lib".`,
  )
  expect(r.text).not.toContain('Depend on')
  const last = await vx(root, ['last'])
  expect(last.text).toMatch(/failed .* mid#build +cache key not derived/)
  expect(last.text).toContain('app#build  after mid#build failed')
}, 30_000)

// A declared build that takes the link back and names its target in
// inputs.workspaceFiles keys it: an edit there reaches the dependant.
it('a declared build naming the link target in workspaceFiles keys it', async () => {
  const root = await makeWorkspace({
    prefix: 'vx-failed-default-build-fix-',
    edges: { app: ['mid'] },
  })
  roots.push(root)
  await writeFile(path.join(root, '.gitignore'), '.vx/cache/\nout.txt\n')
  await writeFile(path.join(root, 'shared.txt'), 'S1\n')
  const mid = await addProject(root, 'mid', {
    config: `export default { tasks: { build: { dependsOn: ['^build'], inputs: { files: ['**', '!root.txt'], workspaceFiles: ['shared.txt'] } } } }\n`,
    files: { 'src/a.txt': 'mid\n' },
  })
  await addProject(root, 'app', {
    config: build('cat ../mid/root.txt > out.txt', true),
    files: { 'src/a.txt': 'app\n' },
  })
  await symlink('../../shared.txt', path.join(mid, 'root.txt'))
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'init')

  const first = await vx(root, ['run', 'app#build'])
  expect(first.code, first.text).toBe(0)
  await writeFile(path.join(root, 'shared.txt'), 'S2\n')
  const second = await vx(root, ['run', 'app#build'])
  expect(second.code, second.text).toBe(0)
  expect(await readFile(path.join(root, 'packages', 'app', 'out.txt'), 'utf8')).toBe('S2\n')
}, 30_000)
