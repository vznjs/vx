// vercel/ai links its root README.md to packages/ai/README.md, and its root
// `check` (turbo's `$TURBO_DEFAULT$`, translated to inputs.workspaceFiles
// `**/*`) failed with its key not derived: a root task's link lies in its own
// project, so it was judged as an inputs.files link into another project.
// A workspaceFiles link has no boundary, wherever the task's project is.
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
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
  // README.md alone: the edit reaches the key only through the link.
  await writeFile(
    path.join(ws, 'vx.config.mjs'),
    root(`{ files: [], workspaceFiles: ['README.md'] }`),
  )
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

// A workspaceFiles link to what a folded task declares keys through that
// task: hashed, ai's restore re-keyed the root task, never saved again.
it('a root workspaceFiles link to a dependency output keys through that task', async () => {
  const ws = await makeWorkspace({ prefix: 'vx-root-ws-dep-out-' })
  roots.push(ws)
  await writeFile(path.join(ws, '.gitignore'), '.vx/cache/\ncheck.txt\ndist/\n')
  await addProject(ws, 'ai', {
    config: `export default { tasks: { build: { exec: { command: 'mkdir -p dist && cp src/a.txt dist/a.txt' }, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true } } }\n`,
    files: { 'src/a.txt': 'A1\n' },
  })
  await symlink('packages/ai/dist', path.join(ws, 'docs'))
  await writeFile(
    path.join(ws, 'vx.config.mjs'),
    `export default { tasks: { check: { dependsOn: ['ai#build'], exec: { command: 'cat docs/a.txt > check.txt' }, inputs: { files: [], workspaceFiles: ['docs'] }, outputs: { files: [], workspaceFiles: ['check.txt'] }, cache: true } } }\n`,
  )
  git(ws, 'add', '-A')
  git(ws, 'commit', '-q', '-m', 'init')

  const first = await vx(ws, ['run', '//#check'])
  expect(first.code, first.text).toBe(0)
  await rm(path.join(ws, 'packages', 'ai', 'dist'), { recursive: true })
  const second = await vx(ws, ['run', '//#check'])
  expect(second.code, second.text).toBe(0)
  expect(second.text).not.toContain('not saved')
  await writeFile(path.join(ws, 'packages', 'ai', 'src', 'a.txt'), 'A2\n')
  const third = await vx(ws, ['run', '//#check'])
  expect(third.code, third.text).toBe(0)
  expect(await readFile(path.join(ws, 'check.txt'), 'utf8')).toBe('A2\n')
}, 30_000)

// A directory link an inputs.files glob reaches from above is that list's.
it('a link an inputs.files glob reaches from above keeps the boundary', async () => {
  const ws = await makeWorkspace({ prefix: 'vx-root-files-above-' })
  roots.push(ws)
  await writeFile(path.join(ws, '.gitignore'), '.vx/cache/\ncheck.txt\n')
  await addProject(ws, 'ai', { files: { 'gen/x.ts': 'X\n' } })
  await mkdir(path.join(ws, 'src'))
  await symlink('../packages/ai/gen', path.join(ws, 'src', 'gen'))
  await writeFile(
    path.join(ws, 'vx.config.mjs'),
    root(`{ files: ['src/*/x.ts'], workspaceFiles: ['**/*'] }`),
  )
  git(ws, 'add', '-A')
  git(ws, 'commit', '-q', '-m', 'init')

  const r = await vx(ws, ['run', '//#check'])
  expect(r.code).toBe(1)
  expect(r.text).toContain('a link into the project ai')
}, 30_000)

// A top-level glob in inputs.files (`*.json`) cannot reach under `docs`:
// the directory link stays the workspaceFiles one, with no boundary.
it('a shallow inputs.files glob leaves a directory link to workspaceFiles', async () => {
  const ws = await makeWorkspace({ prefix: 'vx-root-shallow-glob-' })
  roots.push(ws)
  await writeFile(path.join(ws, '.gitignore'), '.vx/cache/\ncheck.txt\n')
  await addProject(ws, 'ai', { files: { 'docs/a.md': 'D1\n' } })
  await symlink('packages/ai/docs', path.join(ws, 'docs'))
  await writeFile(
    path.join(ws, 'vx.config.mjs'),
    `export default { tasks: { check: { exec: { command: 'cat docs/a.md > check.txt' }, inputs: { files: ['*.json'], workspaceFiles: ['docs'] }, outputs: { files: [], workspaceFiles: ['check.txt'] }, cache: true } } }\n`,
  )
  git(ws, 'add', '-A')
  git(ws, 'commit', '-q', '-m', 'init')

  const first = await vx(ws, ['run', '//#check'])
  expect(first.code, first.text).toBe(0)
  await writeFile(path.join(ws, 'packages', 'ai', 'docs', 'a.md'), 'D2\n')
  const second = await vx(ws, ['run', '//#check'])
  expect(second.code, second.text).toBe(0)
  expect(await readFile(path.join(ws, 'check.txt'), 'utf8')).toBe('D2\n')
}, 30_000)
