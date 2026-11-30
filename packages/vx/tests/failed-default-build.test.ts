// A default `build` (a no-op keyed on `**`) whose key threw failed with no
// word: its project committed a link into another project
// (node_modules/lib -> ../../lib), the dependant was `blocked by mid#build`,
// and mid#build had no row, no line and no `vx last` entry.
import { mkdir, rm, symlink } from 'node:fs/promises'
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
  expect(r.text).toContain(
    '[vx] mid#build: cache key not derived: mid#build reads packages/mid/node_modules/lib in inputs.files, a link into the project lib',
  )
  expect(r.text).toContain("Depend on a task of lib that declares '**' in its inputs.files")
  expect(r.text).toMatch(/tasks +1 failed · 1 success · 1 skipped · 3 total/)
  const last = await vx(root, ['last'])
  expect(last.text).toMatch(/failed .* mid#build +cache key not derived/)
  expect(last.text).toContain('app#build  after mid#build failed')
}, 30_000)
