// vercel/ai links its root README.md to packages/ai/README.md, and its root
// `check` (turbo's `$TURBO_DEFAULT$`, translated to inputs.workspaceFiles
// `**/*`) failed with its key not derived: a root task's link lies in its own
// project, so it was judged as an inputs.files link into another project.
// A workspaceFiles link has no boundary, wherever the task's project is.
import { readFile, rm, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterAll, expect, it } from 'bun:test'
import { addProject, git, makeWorkspace } from './helpers/workspace.js'
import { vx } from './helpers/vx.js'

const roots: string[] = []
afterAll(async () => {
  for (const r of roots) await rm(r, { recursive: true, force: true })
})

const root = (inputs: string): string =>
  `export default { tasks: { check: { exec: { command: 'cat README.md > check.txt' }, inputs: ${inputs}, outputs: { files: [], workspaceFiles: ['check.txt'] }, cache: true } } }\n`

it('a root task keys a link its inputs.workspaceFiles names, into a member project', async () => {
  const ws = await makeWorkspace({ prefix: 'vx-root-ws-link-' })
  roots.push(ws)
  await writeFile(path.join(ws, '.gitignore'), '.vx/cache/\ncheck.txt\n')
  await addProject(ws, 'ai', { files: { 'README.md': 'R1\n' } })
  await symlink('packages/ai/README.md', path.join(ws, 'README.md'))
  await writeFile(path.join(ws, 'vx.config.mjs'), root(`{ files: [], workspaceFiles: ['**/*'] }`))
  git(ws, 'add', '-A')
  git(ws, 'commit', '-q', '-m', 'init')

  const first = await vx(ws, ['run', '//#check'])
  expect(first.code, first.text).toBe(0)
  expect(await readFile(path.join(ws, 'check.txt'), 'utf8')).toBe('R1\n')
  await writeFile(path.join(ws, 'packages', 'ai', 'README.md'), 'R2\n')
  const second = await vx(ws, ['run', '//#check'])
  expect(second.code, second.text).toBe(0)
  expect(await readFile(path.join(ws, 'check.txt'), 'utf8')).toBe('R2\n')
}, 30_000)

it('a root task whose inputs.files names the link is still refused', async () => {
  const ws = await makeWorkspace({ prefix: 'vx-root-files-link-' })
  roots.push(ws)
  await writeFile(path.join(ws, '.gitignore'), '.vx/cache/\ncheck.txt\n')
  await addProject(ws, 'ai', { files: { 'README.md': 'R1\n' } })
  await symlink('packages/ai/README.md', path.join(ws, 'README.md'))
  // `./README.md` names it as `README.md` does.
  await writeFile(
    path.join(ws, 'vx.config.mjs'),
    root(`{ files: ['./README.md'], workspaceFiles: ['**/*'] }`),
  )
  git(ws, 'add', '-A')
  git(ws, 'commit', '-q', '-m', 'init')

  const r = await vx(ws, ['run', '//#check'])
  expect(r.code).toBe(1)
  expect(r.text).toContain('a link into the project ai (packages/ai/README.md)')
}, 30_000)

// The boundary goes, not the rule for its own outputs: a link to the task's
// own output keys its target string, so the task's write does not re-key it.
it('a root workspaceFiles link to its own output still keys only its target', async () => {
  const ws = await makeWorkspace({ prefix: 'vx-root-ws-own-out-' })
  roots.push(ws)
  await writeFile(path.join(ws, '.gitignore'), '.vx/cache/\ndist/\n')
  await writeFile(path.join(ws, 'a.txt'), 'A\n')
  await symlink('dist', path.join(ws, 'www'))
  await writeFile(
    path.join(ws, 'vx.config.mjs'),
    `export default { tasks: { b: { exec: { command: 'mkdir -p dist && date +%N > dist/x' }, inputs: { files: [], workspaceFiles: ['**/*'] }, outputs: { files: [], workspaceFiles: ['dist/**'] }, cache: true } } }\n`,
  )
  git(ws, 'add', '-A')
  git(ws, 'commit', '-q', '-m', 'init')

  const first = await vx(ws, ['run', '//#b'])
  expect(first.code, first.text).toBe(0)
  expect(first.text).not.toContain('not saved')
  const second = await vx(ws, ['run', '//#b'])
  expect(second.code, second.text).toBe(0)
  expect(second.text).toMatch(/local 1✓/)
}, 30_000)
