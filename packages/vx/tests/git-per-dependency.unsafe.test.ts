// Each sandboxed task asked git for the ignored files of every project it
// depends on: 80 packages in chains of 20 started 1,400 gits, 5 s of 17.
// A project is asked again only once a task of it has ended.
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { sandboxAvailable } from './helpers/sandbox-gate.js'
import { addProject, gitInitCommit, makeWorkspace } from './helpers/workspace.js'

const BIN = path.join(import.meta.dir, '..', 'src', 'bin.ts')
const available = await sandboxAvailable('git per dependency test')
const N = 10

it.skipIf(!available || process.platform !== 'linux')(
  `${N} sandboxed packages in a chain ask git for ignored files once each`,
  async () => {
    const root = await makeWorkspace({ prefix: 'vx-git-per-dep-' })
    const shim = await mkdtemp(path.join(os.tmpdir(), 'vx-git-shim-'))
    try {
      for (let i = 0; i < N; i++) {
        const dir = await addProject(root, `p${i}`, {
          files: { 'src/a.txt': `${i}` },
          config: `export default { tasks: { build: {
            dependsOn: ${JSON.stringify(i === 0 ? [] : [`p${i - 1}#build`])},
            exec: { command: 'mkdir -p dist; cp src/a.txt dist/o${i === 0 ? '' : `; cat node_modules/p${i - 1}/dist/o > dist/up`}', sandbox: { allow: { read: ['.'], write: ['dist/'] } } },
            inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
          } } }`,
        })
        if (i === 0) continue
        await mkdir(path.join(dir, 'node_modules'))
        await symlink(`../../p${i - 1}`, path.join(dir, `node_modules/p${i - 1}`))
      }
      await writeFile(path.join(root, '.gitignore'), 'node_modules\ndist\n.vx/cache\n.vx/tmp\n')
      gitInitCommit(root)
      const log = path.join(shim, 'log')
      await writeFile(
        path.join(shim, 'git'),
        `#!/bin/sh\necho "$@" >> '${log}'\nexec '${Bun.which('git')}' "$@"\n`,
      )
      await chmod(path.join(shim, 'git'), 0o755)
      const env = { ...process.env, PATH: `${shim}:${process.env['PATH']}`, NO_COLOR: '1' }
      const vx = (...args: string[]): string => {
        const r = Bun.spawnSync([process.execPath, BIN, ...args], { cwd: root, env })
        return `${r.exitCode}\n${r.stderr.toString()}`
      }
      expect(vx('lock')).toStartWith('0\n')
      await rm(log)
      expect(vx('run', 'build', '--all')).toStartWith('0\n')
      const asked = (await readFile(log, 'utf8'))
        .split('\n')
        .filter((l) => l.includes('ls-files') && l.includes('--ignored'))
      expect(asked.length).toBeGreaterThan(0)
      expect(asked.length).toBeLessThan(N)
    } finally {
      await rm(root, { recursive: true, force: true })
      await rm(shim, { recursive: true, force: true })
    }
  },
  60_000,
)

// One that may write anywhere may have written there too.
it.skipIf(!available || process.platform !== 'linux')(
  'and once more after a task with no sandbox, which wrote one',
  async () => {
    const root = await makeWorkspace({ prefix: 'vx-git-again-' })
    try {
      await addProject(root, 'lib', {
        files: { 'a.txt': 'a' },
        config: `export default { tasks: { build: {
          exec: { command: 'true' }, inputs: { files: ['**'] }, outputs: { files: [] }, cache: true,
        } } }`,
      })
      await addProject(root, 'gen', {
        config: `export default { tasks: { build: {
          dependsOn: ['one#build'],
          exec: { command: 'mkdir -p ../lib/made; echo x > ../lib/made/x' },
        } } }`,
      })
      const reads = (command: string, on: string[]): string => `export default { tasks: { build: {
        dependsOn: ${JSON.stringify(on)},
        exec: { command: '${command}', sandbox: { allow: { read: ['.', '../lib/'] } } },
        inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true,
      } } }`
      await addProject(root, 'one', { config: reads('cat ../lib/a.txt', ['lib#build']) })
      await addProject(root, 'two', {
        config: reads('cat ../lib/made/x', ['gen#build', 'lib#build']),
      })
      for (const p of ['one', 'two']) {
        await mkdir(path.join(root, 'packages', p, 'node_modules'))
        await symlink('../../lib', path.join(root, 'packages', p, 'node_modules/lib'))
        await writeFile(
          path.join(root, 'packages', p, 'package.json'),
          JSON.stringify({ name: p, dependencies: { lib: 'workspace:*' } }),
        )
      }
      await writeFile(path.join(root, '.gitignore'), 'node_modules\nmade\n.vx/cache\n.vx/tmp\n')
      gitInitCommit(root)
      const env = { ...process.env, VX_CACHE_DIR: path.join(root, '.vx/cache'), NO_COLOR: '1' }
      const vx = (...args: string[]): string => {
        const r = Bun.spawnSync([process.execPath, BIN, ...args], { cwd: root, env })
        return r.stdout.toString() + r.stderr.toString()
      }
      vx('lock')
      expect(vx('run', 'two#build')).toMatch(/two#build: .*lib\/made\/x/)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
)
