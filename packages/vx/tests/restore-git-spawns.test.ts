// Restore-path git-spawn behavior. A warm run that restores outputs
// must NOT re-spawn `git ls-files` per project when downstream input
// globs can't see the restored paths (the universal src→dist layout).
// When the globs DO overlap the outputs, the re-spawn fallback keeps
// gitignore semantics byte-identical — pinned by the no-re-execution
// stamp assertion in the second test.
//
// The CLI is spawned as a real subprocess because executable PATH
// resolution happens in the child; a shim dir prepended to its PATH
// counts every git invocation.

import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { writeLocalWorkspace } from './helpers/local-workspace.js'
import { lock } from './helpers/orchestrator.js'
import { BIN } from './helpers/vx.js'

const TIMEOUT = 60_000
// Core's bin over a lock written first: `vx lock` walks for configs, a run does not.

interface Fixture {
  root: string
  shimDir: string
  gitLog: string
}

let fixture: Fixture

async function makeWorkspace(): Promise<Fixture> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vx-gitspawn-'))
  await writeFile(path.join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n')
  await writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({ name: 'fixture-root', private: true }, null, 2),
  )
  await writeLocalWorkspace(root)
  await mkdir(path.join(root, 'packages'), { recursive: true })

  const shimDir = path.join(root, '.gitshim')
  const gitLog = path.join(shimDir, 'calls.log')
  await mkdir(shimDir, { recursive: true })
  const realGit = Bun.which('git')
  await writeFile(
    path.join(shimDir, 'git'),
    `#!/bin/sh\necho "$@" >> ${gitLog}\nexec ${realGit} "$@"\n`,
    { mode: 0o755 },
  )

  const git = (...args: string[]) => {
    const p = Bun.spawnSync({
      cmd: [realGit!, '-c', 'commit.gpgsign=false', ...args],
      cwd: root,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    if (p.exitCode !== 0) throw new Error(new TextDecoder().decode(p.stderr))
  }
  git('init', '-q')
  git('config', 'user.email', 'test@vx.local')
  git('config', 'user.name', 'vx test')

  return { root, shimDir, gitLog }
}

async function addProject(root: string, name: string, testInputs: string): Promise<void> {
  // A test reading build's outputs leaves build out of its key (`vx lock`).
  const reads = testInputs === `['**']`
  const dir = path.join(root, 'packages', name)
  await mkdir(path.join(dir, 'src'), { recursive: true })
  await writeFile(
    path.join(dir, 'package.json'),
    JSON.stringify({ name, version: '0.0.0' }, null, 2),
  )
  await writeFile(path.join(dir, 'src', 'in.txt'), 'v1')
  await writeFile(
    path.join(dir, 'vx.config.mjs'),
    `export default {
      tasks: {
        build: {
          exec: { command: 'mkdir -p dist && echo built > dist/out.txt' },
          inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
        },
        test: {
          dependsOn: ['build'],
          exec: { command: 'echo ran >> ../../.stamp-${name}' },
          inputs: { files: ${testInputs}${reads ? ', tasks: []' : ''} }, outputs: { files: [] }, cache: true,
        },
      },
    }
    `,
  )
}

async function vx(f: Fixture, shimmed: boolean): Promise<number> {
  const p = Bun.spawn({
    cmd: [process.execPath, BIN, 'run', 'build', 'test', '--all'],
    cwd: f.root,
    stdout: 'pipe',
    stderr: 'pipe',
    env: {
      ...process.env,
      NO_COLOR: '1',
      ...(shimmed ? { PATH: `${f.shimDir}${path.delimiter}${process.env.PATH ?? ''}` } : {}),
    },
  })
  return await p.exited
}

async function lsFilesCount(f: Fixture): Promise<number> {
  const text = await readFile(f.gitLog, 'utf8').catch(() => '')
  // The enumeration's listings: a run lists no config names.
  return text.split('\n').filter((l) => l.includes('ls-files')).length
}

async function stampLines(f: Fixture, name: string): Promise<number> {
  const text = await readFile(path.join(f.root, `.stamp-${name}`), 'utf8').catch(() => '')
  return text.split('\n').filter(Boolean).length
}

async function warmThenWipe(f: Fixture): Promise<void> {
  await lock(f.root)
  expect(await vx(f, false)).toBe(0)
  for (const p of ['a', 'b']) {
    await rm(path.join(f.root, 'packages', p, 'dist'), { recursive: true, force: true })
  }
  await rm(f.gitLog, { force: true })
}

describe('restore-path git spawns', () => {
  beforeEach(async () => {
    fixture = await makeWorkspace()
  })

  afterEach(async () => {
    await rm(fixture.root, { recursive: true, force: true })
  })

  it(
    'no per-project re-spawn when downstream globs cannot match restored outputs',
    async () => {
      await addProject(fixture.root, 'a', `['src/**']`)
      await addProject(fixture.root, 'b', `['src/**']`)
      await warmThenWipe(fixture)

      expect(await vx(fixture, true)).toBe(0)
      // Tasks were all cache-hits: the stamp files did not grow.
      expect(await stampLines(fixture, 'a')).toBe(1)
      expect(await stampLines(fixture, 'b')).toBe(1)
      // Exactly the one bulk workspace snapshot: ONE `ls-files -s -v` (the
      // index enumeration and the skip-worktree flags in the same spawn;
      // untracked files come from the `status` walk). Restores must not
      // trigger a PER-PROJECT ls-files when `src/**` can't see `dist/`; that
      // O(N) regression is what this guards.
      expect(await lsFilesCount(fixture)).toBe(1)
    },
    TIMEOUT,
  )

  it(
    'overlapping globs keep the re-spawn fallback (and stay cache-hits)',
    async () => {
      // `**` matches the restored dist files, so the snapshot must be
      // refreshed through git (gitignore semantics) — same as before
      // the optimization. The cold run's test key already saw dist via
      // the post-save re-spawn, so the warm run must be a clean hit; a
      // stale snapshot here would surface as a spurious re-execution.
      await addProject(fixture.root, 'a', `['**']`)
      await addProject(fixture.root, 'b', `['**']`)
      await writeLocalWorkspace(fixture.root)
      await warmThenWipe(fixture)

      expect(await vx(fixture, true)).toBe(0)
      expect(await stampLines(fixture, 'a')).toBe(1)
      expect(await stampLines(fixture, 'b')).toBe(1)
      // Bulk snapshot (1 call, see above) + one re-spawn per project whose
      // test globs overlap the restored outputs. The per-project fallback is
      // a single spawnSync, so it adds one each.
      expect(await lsFilesCount(fixture)).toBe(3)
    },
    TIMEOUT,
  )

  // Git names nothing in a folder it ignores whole, so a write there moves no
  // listing: 200 packages listed theirs 5 times each, 1,000 `git ls-files` in a
  // cold run (2026-12-22).
  it(
    'an ignored folder generated inside src/ lists no project again',
    async () => {
      const { root } = fixture
      await writeFile(path.join(root, '.gitignore'), 'gen\n')
      for (const name of ['a', 'b']) {
        const dir = path.join(root, 'packages', name)
        await mkdir(path.join(dir, 'src'), { recursive: true })
        await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name, version: '0.0.0' }))
        await writeFile(path.join(dir, 'schema'), 'v1')
        await writeFile(path.join(dir, 'src', 'in.txt'), 'v1')
        await writeFile(
          path.join(dir, 'vx.config.mjs'),
          `export default {
      tasks: {
        codegen: {
          exec: { command: 'mkdir -p src/gen && cat schema > src/gen/a' },
          inputs: { files: ['schema'] }, outputs: { files: ['src/gen/**'] }, cache: true,
        },
        build: {
          dependsOn: ['codegen'],
          exec: { command: 'cat src/gen/a' },
          inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true,
        },
        test: {
          dependsOn: ['build'],
          exec: { command: 'echo ran >> ../../.stamp-${name}' },
          inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true,
        },
      },
    }
    `,
        )
      }
      await lock(root)
      const listedAgain = async (): Promise<string[]> =>
        (await readFile(fixture.gitLog, 'utf8')).split('\n').filter((l) => l.includes('--others'))
      // Cold, then restored over a deleted folder.
      expect(await vx(fixture, true)).toBe(0)
      expect(await listedAgain()).toEqual([])
      for (const p of ['a', 'b'])
        await rm(path.join(root, 'packages', p, 'src/gen'), { recursive: true })
      expect(await vx(fixture, true)).toBe(0)
      expect(await listedAgain()).toEqual([])
      expect(await stampLines(fixture, 'a')).toBe(1)
      // A file added beside it is still an input.
      await writeFile(path.join(root, 'packages/a/src/new.txt'), 'n')
      expect(await vx(fixture, true)).toBe(0)
      expect(await stampLines(fixture, 'a')).toBe(2)
      expect(await stampLines(fixture, 'b')).toBe(1)
    },
    TIMEOUT,
  )
})
