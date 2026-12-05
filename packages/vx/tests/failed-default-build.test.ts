// A default `build` (a no-op keyed on `**`) whose key threw failed with no
// word: its project committed a link into another project
// (node_modules/lib -> ../../lib), the dependant was `blocked by mid#build`,
// and mid#build had no row, no line and no `vx last` entry.
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterAll, expect, it } from 'bun:test'
import { addProject, git, makeWorkspace } from './helpers/workspace.js'
import { vx } from './helpers/vx.js'

const roots: string[] = []
afterAll(async () => {
  for (const r of roots) await rm(r, { recursive: true, force: true })
})

it('a default build whose key fails says why and keeps its row', async () => {
  const root = await makeWorkspace({
    prefix: 'vx-failed-default-build-',
    edges: { app: ['mid'], mid: ['lib'] },
  })
  roots.push(root)
  const build = (deps: boolean): string =>
    `export default { tasks: { build: { ${deps ? "dependsOn: ['^build'], " : ''}exec: { command: 'true' }, inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true } } }\n`
  await addProject(root, 'lib', { config: build(false), files: { 'src/a.txt': 'lib\n' } })
  const mid = await addProject(root, 'mid', { files: { 'src/a.txt': 'mid\n' } })
  await addProject(root, 'app', { config: build(true), files: { 'src/a.txt': 'app\n' } })
  await mkdir(path.join(mid, 'node_modules'))
  await symlink('../../lib', path.join(mid, 'node_modules', 'lib'))
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'init')

  const r = await vx(root, ['run', 'app#build'])
  expect(r.code).toBe(1)
  // Its `**` is core's: "take the link back" and "Depend on" named an inputs
  // list and an edge mid never wrote (TanStack Query's root.*.config links).
  expect(r.text).toContain(
    '[vx] mid#build: cache key not derived: mid declares no build, so its default build keys every file of the project: packages/mid/node_modules/lib is a link into the project lib (packages/lib)',
  )
  expect(r.text).toContain(
    `Declare build in mid's vx.config with dependsOn ['^build'], as the default has, inputs.files that take the link back with "!node_modules/lib", and inputs.workspaceFiles that name "packages/lib".`,
  )
  expect(r.text).not.toContain('Depend on')
  expect(r.text).toMatch(/tasks +1 failed · 1 success · 1 skipped · 3 total/)
  const last = await vx(root, ['last'])
  expect(last.text).toMatch(/failed .* mid#build +cache key not derived/)
  expect(last.text).toContain('app#build  after mid#build failed')
}, 30_000)

// The advice above, followed: the declared build keys what is behind the
// link, so an edit there reaches the dependant.
it('the build the refusal asks for runs and keys the file behind the link', async () => {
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
    config: `export default { tasks: { build: { dependsOn: ['^build'], exec: { command: 'cat ../mid/root.txt > out.txt' }, inputs: { files: ['src/**'] }, outputs: { files: ['out.txt'] }, cache: true } } }\n`,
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
