// A task naming a link into another project by itself (inputs.files
// ['src/**', 'c.txt']) was told to take it back with "!c.txt"; `vx lock`
// refuses a `!` that cancels a named file, so the advice could not be
// followed. It now says to drop the name.
import { readFile, rm, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterAll, expect, it } from 'bun:test'
import { addProject, git, makeWorkspace } from './helpers/workspace.js'
import { vx } from './helpers/vx.js'

const roots: string[] = []
afterAll(async () => {
  for (const r of roots) await rm(r, { recursive: true, force: true })
})

const app = (inputs: string): string =>
  `export default { tasks: { build: { exec: { command: 'cat c.txt > out.txt' }, inputs: ${inputs}, outputs: { files: ['out.txt'] }, cache: true } } }\n`

it('a link named by itself is dropped from inputs.files, not taken back', async () => {
  const root = await makeWorkspace({ prefix: 'vx-link-named-hint-' })
  roots.push(root)
  await writeFile(path.join(root, '.gitignore'), '.vx/cache/\nout.txt\n')
  await addProject(root, 'lib', { files: { 'c.txt': 'C1\n' } })
  const dir = await addProject(root, 'app', {
    config: app(`{ files: ['src/**', 'c.txt'] }`),
    files: { 'src/a.txt': 'a\n' },
  })
  await symlink('../lib/c.txt', path.join(dir, 'c.txt'))
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'init')

  const r = await vx(root, ['run', 'app#build'])
  expect(r.code).toBe(1)
  expect(r.text).toContain(
    'or drop "c.txt" from inputs.files and name the files in inputs.workspaceFiles ("packages/lib/c.txt").',
  )
  expect(r.text).not.toContain('"!c.txt"')

  // Followed, the edit behind the link reaches the output.
  await writeFile(
    path.join(dir, 'vx.config.mjs'),
    app(`{ files: ['src/**'], workspaceFiles: ['packages/lib/c.txt'] }`),
  )
  const first = await vx(root, ['run', 'app#build'])
  expect(first.code, first.text).toBe(0)
  await writeFile(path.join(root, 'packages', 'lib', 'c.txt'), 'C2\n')
  const second = await vx(root, ['run', 'app#build'])
  expect(second.code, second.text).toBe(0)
  expect(await readFile(path.join(dir, 'out.txt'), 'utf8')).toBe('C2\n')
}, 30_000)

// A link named `c[1].txt` was told to take itself back with "!c[1].txt",
// whose `[1]` is a class: it never matched the link, and `vx lock` refused it.
it('a link whose name holds glob characters is taken back as a glob naming it', async () => {
  const root = await makeWorkspace({ prefix: 'vx-link-named-glob-' })
  roots.push(root)
  await writeFile(path.join(root, '.gitignore'), '.vx/cache/\nout.txt\n')
  await addProject(root, 'lib', { files: { 'c.txt': 'C1\n' } })
  const read = (inputs: string): string =>
    `export default { tasks: { build: { exec: { command: 'cat "c[1].txt" > out.txt' }, inputs: ${inputs}, outputs: { files: ['out.txt'] }, cache: true } } }\n`
  const dir = await addProject(root, 'app', {
    config: read(`{ files: ['**'] }`),
    files: { 'src/a.txt': 'a\n' },
  })
  await symlink('../lib/c.txt', path.join(dir, 'c[1].txt'))
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'init')

  const r = await vx(root, ['run', 'app#build'])
  expect(r.code).toBe(1)
  expect(r.text).toContain('or take the link back with "!c\\\\[1\\\\].txt" and name')

  await writeFile(
    path.join(dir, 'vx.config.mjs'),
    read(`{ files: ['**', '!c\\\\[1\\\\].txt'], workspaceFiles: ['packages/lib/c.txt'] }`),
  )
  const lock = await vx(root, ['lock'])
  expect(lock.code, lock.text).toBe(0)
  const first = await vx(root, ['run', 'app#build'])
  expect(first.code, first.text).toBe(0)
  await writeFile(path.join(root, 'packages', 'lib', 'c.txt'), 'C2\n')
  const second = await vx(root, ['run', 'app#build'])
  expect(second.code, second.text).toBe(0)
  expect(await readFile(path.join(dir, 'out.txt'), 'utf8')).toBe('C2\n')
}, 30_000)
