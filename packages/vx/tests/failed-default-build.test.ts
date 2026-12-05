// A default `build` (a no-op keyed on `**`) whose project committed a link
// into another project (node_modules/lib -> ../../lib; a package README.md
// -> ../../README.md with the root a project) failed its key, and every
// `^build` through it with it. The default build is core's: it keys what the
// link shows, wherever it lands.
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterAll, expect, it } from 'bun:test'
import { addProject, git, makeWorkspace } from './helpers/workspace.js'
import { vx } from './helpers/vx.js'

const roots: string[] = []
afterAll(async () => {
  for (const r of roots) await rm(r, { recursive: true, force: true })
})

it('a default build keys what its link into another project shows', async () => {
  const root = await makeWorkspace({
    prefix: 'vx-failed-default-build-',
    edges: { app: ['mid'], mid: ['lib'] },
  })
  roots.push(root)
  await writeFile(path.join(root, '.gitignore'), '.vx/cache/\nout.txt\n')
  const build = (cmd: string, deps: boolean): string =>
    `export default { tasks: { build: { ${deps ? "dependsOn: ['^build'], " : ''}exec: { command: '${cmd}' }, inputs: { files: ['src/**'] }, outputs: { files: ['out.txt'] }, cache: true } } }\n`
  await addProject(root, 'lib', {
    config: build('cp src/a.txt out.txt', false),
    files: { 'src/a.txt': 'lib\n', 'notes.txt': 'N1\n' },
  })
  const mid = await addProject(root, 'mid', { files: { 'src/a.txt': 'mid\n' } })
  await addProject(root, 'app', {
    config: build('cat ../mid/node_modules/lib/notes.txt > out.txt', true),
    files: { 'src/a.txt': 'app\n' },
  })
  await mkdir(path.join(mid, 'node_modules'))
  await symlink('../../lib', path.join(mid, 'node_modules', 'lib'))
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'init')

  const first = await vx(root, ['run', 'app#build'])
  expect(first.code, first.text).toBe(0)
  expect(first.text).not.toContain('cache key not derived')
  const out = path.join(root, 'packages', 'app', 'out.txt')
  expect(await readFile(out, 'utf8')).toBe('N1\n')
  // lib's notes.txt is in no task's inputs but mid's default build, through
  // the link: its edit reaches app.
  await writeFile(path.join(root, 'packages', 'lib', 'notes.txt'), 'N2\n')
  const second = await vx(root, ['run', 'app#build'])
  expect(second.code, second.text).toBe(0)
  expect(await readFile(out, 'utf8')).toBe('N2\n')
  const third = await vx(root, ['run', 'app#build'])
  expect(third.text).toMatch(/local 2✓/)
  // lib's own output behind the link is lib#build's, which mid's key folds:
  // its restore re-keys nothing.
  await rm(path.join(root, 'packages', 'lib', 'out.txt'))
  const fourth = await vx(root, ['run', 'app#build'])
  expect(fourth.code, fourth.text).toBe(0)
  expect(fourth.text).toMatch(/local 1✓ 1↓/)
  expect(fourth.text).not.toContain('not saved')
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
