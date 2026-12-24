// A hit restores over the outputs it finds and removes the found ones the
// entry does not hold. On a case-insensitive volume (macOS's default)
// `dist/Out.txt` and the entry's `dist/out.txt` are one file: removing the
// found name after the restore would remove the restored file. The same
// check holds on Linux, where they are two files and the found one goes.

import { readdirSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { localWorkspaceSource, workspaceWith } from './helpers/local-workspace.js'
import { run } from './helpers/orchestrator.js'

let root: string
let app: string

const quiet = {
  status: () => undefined,
  taskStdout: () => undefined,
  taskStderr: () => undefined,
  taskComplete: () => undefined,
}

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'vx-case-twin-'))
  await writeFile(path.join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n')
  await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'r', private: true }))
  await Bun.write(path.join(root, '.vx/workspace.mjs'), localWorkspaceSource())
  app = path.join(root, 'packages', 'app')
  await mkdir(path.join(app, 'src'), { recursive: true })
  await writeFile(path.join(app, 'package.json'), JSON.stringify({ name: 'app' }))
  await writeFile(path.join(app, 'src', 'x'), 'x\n')
  await writeFile(
    path.join(app, 'vx.config.mjs'),
    `export default { tasks: { b: { exec: { command: 'mkdir -p dist && echo built > dist/out.txt' },
      inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true } } }\n`,
  )
  await Bun.spawn(['git', 'init', '-q'], { cwd: root }).exited
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const build = () =>
  run({ cwd: root, tasks: ['b'], projects: ['app'], log: quiet, handleSignals: false })

it('a found output differing only in case from a restored one leaves the restored file', async () => {
  expect((await build()).ok).toBe(true)
  const dist = path.join(app, 'dist')
  await rename(path.join(dist, 'out.txt'), path.join(dist, 'Out.txt'))
  await writeFile(path.join(dist, 'Out.txt'), 'stale\n')

  const again = await build()
  expect(again.ok).toBe(true)
  expect(again.outcomes.map((o) => o.status)).toEqual(['cache-hit'])
  expect(readdirSync(dist).map((n) => n.toLowerCase())).toEqual(['out.txt'])
  expect(readFileSync(path.join(dist, 'out.txt'), 'utf8')).toBe('built\n')
})

// What the other build left was cleared after the restore by its own spelling,
// and took the pages just laid. Tasks that share an output folder alone.
for (const [what, page] of [
  ['page', '$n.$t'],
  ['folder', '$n/$t'],
] as const)
  it(`a ${what} renamed in letter case and back is there after a hit of tasks that share dist`, async () => {
    await Bun.write(
      path.join(root, '.vx/workspace.mjs'),
      workspaceWith('run: { rules: { exclusiveOutputs: false } }'),
    )
    const adds = (t: string, dep: string): string =>
      `${t}: { dependsOn: ['${dep}'], cache: true, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] },
        exec: { command: 'n=$(cat src/x); t=${t}; mkdir -p "$(dirname dist/${page})"; echo $n > dist/${page}' } }`
    await writeFile(
      path.join(app, 'vx.config.mjs'),
      `export default { tasks: {
        base: { cache: true, inputs: { files: [] }, outputs: { files: ['dist/**'] },
          exec: { command: 'mkdir -p dist; echo base > dist/base' } },
        ${adds('js', 'base')}, ${adds('b', 'js')} } }`,
    )
    const dist = path.join(app, 'dist')
    const pages = async (name: string): Promise<string[]> => {
      await writeFile(path.join(app, 'src', 'x'), name)
      expect((await build()).ok).toBe(true)
      return readdirSync(dist, { recursive: true }).map(String).sort()
    }
    // Each built with nothing there, so by its own spelling.
    const upper = await pages('Button')
    await rm(dist, { recursive: true })
    const lower = await pages('button')
    const names = (n: string): string[] =>
      ['base', ...(what === 'folder' ? [n, `${n}/b`, `${n}/js`] : [`${n}.b`, `${n}.js`])].sort()
    expect([upper, lower]).toEqual([names('Button'), names('button')])
    for (let i = 0; i < 2; i++) {
      expect(await pages('Button')).toEqual(upper)
      expect(await pages('button')).toEqual(lower)
    }
  }, 30_000)
