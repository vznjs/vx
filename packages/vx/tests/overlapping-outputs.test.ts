// Two tasks may fill one folder only with `rules: { exclusiveOutputs: false }`, an unsupported
// hatch: vx remembers nothing about such tasks, runs them each time and saves none of them
// (docs/design/overlapping-outputs-2026-09.md).
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { planRun as planFromLock } from '../src/orchestrator/index.js'
import type { Logger } from '../src/report/index.js'
import { workspaceWith, writeLocalWorkspace } from './helpers/local-workspace.js'
import { relPosix } from '../src/util/index.js'
import { lock, run } from './helpers/orchestrator.js'
import { addProject, gitIn, gitInitCommit, makeWorkspace } from './helpers/workspace.js'

const silent = new Proxy({}, { get: () => () => undefined }) as Logger
const TIMEOUT = 30_000
const TASKS = ['build', 'types', 'pack'] as const

/** `types` adds to the `dist` of `build`; `pack` reads it and writes elsewhere. */
const CONFIG = `
  export default { tasks: {
    build: {
      exec: { command: 'mkdir -p dist && cp src/*.txt dist && echo build >> ran' },
      inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
    },
    types: {
      dependsOn: ['build'],
      exec: { command: 'mkdir -p dist/types && cp srcb/*.txt dist/types && echo types >> ran' },
      inputs: { files: ['srcb/**'] }, outputs: { files: ['dist/types/**'] }, cache: true,
    },
    pack: {
      dependsOn: ['types'],
      exec: { command: 'mkdir -p out && cat dist/*.txt dist/types/*.txt > out/all' },
      inputs: { files: [] }, outputs: { files: ['out/**'] }, cache: true,
    },
  } }
`

describe('overlapping outputs under the default rules', () => {
  it(
    '`vx lock` refuses the edge-ordered pair; a run never checks it (X-53)',
    async () => {
      const root = await makeWorkspace({ prefix: 'vx-ovl-rule-' })
      try {
        await addProject(root, 'app', {
          files: { 'src/a.txt': 'a', 'srcb/b.txt': 'b' },
          config: CONFIG,
        })
        const refused = Bun.spawnSync({
          cmd: [process.execPath, path.join(import.meta.dir, '..', 'src', 'bin.ts'), 'lock'],
          cwd: root,
          stderr: 'pipe',
        })
        expect(refused.exitCode).toBe(1)
        expect(refused.stderr.toString()).toMatch(
          /^✗ vx lock  lock not written\n\n  app#build and app#types both write .*\n\n  fix .* run\.rules\.exclusiveOutputs: false/s,
        )
        // The rules are the lock's to check: a lock written while the rule
        // was off still plans the pair once the rule is back on.
        await Bun.write(
          path.join(root, '.vx/workspace.mjs'),
          workspaceWith('run: { rules: { exclusiveOutputs: false } }'),
        )
        await lock(root)
        await writeLocalWorkspace(root)
        const plan = await planFromLock({ cwd: root, tasks: [...TASKS], log: silent })
        expect(plan.tasks.map((t) => t.node.id).sort()).toEqual([
          'app#build',
          'app#pack',
          'app#types',
        ])
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )
})

describe('two tasks that share an output (exclusiveOutputs: false)', () => {
  let root: string
  let app: string
  beforeEach(async () => {
    root = await makeWorkspace({ prefix: 'vx-ovl-' })
    await Bun.write(
      path.join(root, '.vx/workspace.mjs'),
      workspaceWith('run: { rules: { exclusiveOutputs: false } }'),
    )
    app = await addProject(root, 'app', {
      files: { 'src/a.txt': 'a', 'srcb/b.txt': 'b' },
      config: CONFIG,
    })
    await gitInitCommit(root)
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  const go = async (...tasks: string[]): Promise<Record<string, string>> => {
    const r = await run({ cwd: root, tasks, log: silent, handleSignals: false })
    expect(r.ok).toBe(true)
    return Object.fromEntries(r.outcomes.map((o) => [o.node.taskName, o.status]))
  }
  const files = (): string[] =>
    readdirSync(path.join(app, 'dist'), { recursive: true, withFileTypes: true })
      .filter((f) => f.isFile())
      .map((f) => relPosix(path.join(app, 'dist'), path.join(f.parentPath, f.name)))
      .sort()
  const ran = (): string[] => readFileSync(path.join(app, 'ran'), 'utf8').trim().split('\n')

  it(
    'run each time, and a task below that shares nothing is a hit',
    async () => {
      expect(await go('pack')).toEqual({ build: 'success', types: 'success', pack: 'success' })
      expect(await go('pack')).toEqual({ build: 'success', types: 'success', pack: 'cache-hit' })
      expect(ran()).toEqual(['build', 'types', 'build', 'types'])
      await writeFile(path.join(app, 'srcb/b.txt'), 'B')
      expect((await go('pack')).pack).toBe('success')
      expect(readFileSync(path.join(app, 'out/all'), 'utf8')).toBe('aB')
      // Nothing of them is noted beside the cache.
      expect(existsSync(path.join(root, '.vx/cache/kept'))).toBe(false)
    },
    TIMEOUT,
  )

  it(
    'the first one clears the folder, the one after it adds',
    async () => {
      await go('pack')
      await rm(path.join(app, 'src/a.txt'))
      await rm(path.join(app, 'srcb/b.txt'))
      await writeFile(path.join(app, 'src/c.txt'), 'c')
      await writeFile(path.join(app, 'srcb/d.txt'), 'd')
      await go('pack')
      expect(files()).toEqual(['c.txt', 'types/d.txt'])
    },
    TIMEOUT,
  )

  it(
    'the one after adds to a file kept in git that the first wrote',
    async () => {
      await writeFile(
        path.join(app, 'vx.config.mjs'),
        `export default { tasks: {
           build: { exec: { command: 'cat src/a.txt > docs/page' },
             inputs: { files: ['src/**'] }, outputs: { files: ['docs/**'] }, cache: true },
           types: { dependsOn: ['build'], exec: { command: 'cat srcb/b.txt >> docs/page' },
             inputs: { files: ['srcb/**'] }, outputs: { files: ['docs/**'] }, cache: true } } }`,
      )
      await Bun.write(path.join(app, 'docs/page'), 'old')
      gitIn(root)('add', '-A')
      gitIn(root)('commit', '-q', '-m', 'docs')
      for (const a of ['1', '2']) {
        await writeFile(path.join(app, 'src/a.txt'), a)
        await go('types')
        expect(readFileSync(path.join(app, 'docs/page'), 'utf8')).toBe(`${a}b`)
      }
    },
    TIMEOUT,
  )

  it(
    'run alone they are not saved either: the other one is in the config',
    async () => {
      expect(await go('build')).toEqual({ build: 'success' })
      expect(await go('build')).toEqual({ build: 'success' })
      await go('types')
      expect(files()).toEqual(['a.txt', 'types/b.txt'])
      await go('build')
      expect(files()).toEqual(['a.txt'])
    },
    TIMEOUT,
  )
})
