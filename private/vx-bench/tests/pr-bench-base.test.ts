import { expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  baseSlower,
  HELD,
  SIGNIFICANCE,
  SITE_ARMS,
  tailAtLeast,
  rivalLosses,
  CPU_HELD,
  mergedOnto,
  RIVALS,
  sameCore,
  undecided,
} from '../pr-bench-base.js'
import config from '../vx.config.js'

// 10-25 to 10-29: the per-PR bench held vx only to Turbo, at 1.3× its
// recorded ratio, so a run that grew slower than main by a fifth passed.
// Then a 4% tolerance over the base let a regression land 3% at a time.
// Now no slack: vx slower than the base in more pairs than chance explains.
it('flags an arm slower than the base in more pairs than chance explains', () => {
  const pair = (vx: number, base: number) => ({ vx, base })
  const slow = Array.from({ length: 12 }, (_, i) => pair(103 + (i % 3), 100))
  const even = Array.from({ length: 12 }, (_, i) => pair(i % 2 === 0 ? 103 : 97, 100))
  expect(baseSlower({ noop: slow, restore: even }, ['noop', 'restore'])).toEqual([
    `noop: vx slower than the base in 12 of 12 pairs (p ${tailAtLeast(12, 12).toPrecision(2)})`,
  ])
})

it('keeps timing an arm that leans slower than the base until it decides', () => {
  const pair = (vx: number, base: number) => ({ vx, base })
  expect(undecided([pair(101, 100), pair(102, 100), pair(99, 100)])).toBe(true)
  expect(undecided([pair(99, 100), pair(98, 100), pair(101, 100)])).toBe(false)
  expect(undecided(Array.from({ length: 12 }, () => pair(101, 100)))).toBe(false)
})

it('reads the binomial tail of a fair coin', () => {
  expect(tailAtLeast(0, 5)).toBe(1)
  expect(tailAtLeast(5, 5)).toBe(1 / 32)
  expect(tailAtLeast(4, 5)).toBe(6 / 32)
})

it('holds nothing to a base the job did not time', () => {
  expect(baseSlower({ noop: [] }, ['noop'])).toEqual([])
})

// The event's base was main at the PR's last push, so an older PR was held
// to main's own later changes (2026-12-22).
it('holds a pull request to the commit it is merged onto, in a shallow clone', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'vx-merged-onto-'))
  try {
    const git = (cwd: string, ...args: string[]): string => {
      const r = Bun.spawnSync(
        ['git', '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args],
        { cwd },
      )
      if (r.exitCode !== 0) throw new Error(r.stderr.toString())
      return r.stdout.toString().trim()
    }
    const repo = path.join(dir, 'repo')
    git(dir, 'init', '-q', '-b', 'main', repo)
    const commit = (message: string): string => {
      git(repo, 'commit', '-q', '--allow-empty', '-m', message)
      return git(repo, 'rev-parse', 'HEAD')
    }
    const old = commit('the PR branched here')
    git(repo, 'checkout', '-q', '-b', 'pr')
    commit('the PR')
    git(repo, 'checkout', '-q', 'main')
    const later = commit('merged since')
    expect(mergedOnto(repo, old)).toBe(old)
    git(repo, 'merge', '-q', '--no-ff', '-m', 'the PR on main', 'pr')
    const clone = path.join(dir, 'clone')
    git(dir, 'clone', '-q', '--depth', '1', `file://${repo}`, clone)
    expect(mergedOnto(clone, old)).toBe(later)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('passes the base commit to the bench and keys the check on it', () => {
  const task = config.tasks?.['perf.vx']
  expect(task?.exec?.env?.passThrough).toContain('VX_BENCH_BASE')
  expect(task?.inputs?.env).toContain('VX_BENCH_BASE')
})

// vx is the best of all runners in every case (2026-11-01): slower than
// any rival fails, and so does more CPU than any but Vite Task, whose one
// process per run does less than a shell per task.
it('reports a case vx is slower than any rival in, or uses more CPU than Turbo or Nx in', () => {
  const t = (ms: number, cpuMs: number) => ({ ms, cpuMs })
  const vs = (vx: ReturnType<typeof t>, rival: ReturnType<typeof t>) => ({ vx, rival })
  const best = {
    cold: {
      turbo: vs(t(1000, 900), t(1100, 1000)),
      nx: vs(t(1000, 900), t(9000, 800)),
      'vite-task': vs(t(1000, 900), t(990, 100)),
    },
    noop: {
      turbo: vs(t(500, 600), t(600, 700)),
      nx: vs(t(80, 90), t(9000, 9000)),
      'vite-task': vs(t(80, 90), t(9000, 50)),
    },
  }
  expect(rivalLosses(best, ['cold', 'noop'])).toEqual([
    'cold: vx 900 ms CPU against Nx 800 ms: vx uses more CPU than Nx',
    'cold: vx 1000 ms against Vite Task 990 ms: vx is slower than Vite Task',
  ])
  expect(RIVALS).toEqual(['turbo', 'nx', 'vite-task'])
  expect(CPU_HELD).toEqual(['turbo', 'nx'])
})

it('holds cold too, the overhead the site publishes', () => {
  expect(HELD).toEqual(['cold', 'restore', 'noop'])
})

// #4892 added 17-35 ms to every site run, 9,603 tasks, and passed: on the
// 100-package workspace it was noise. Restore and nothing-changed are timed
// where the site times them, with no task sleeping.
it('times restore and nothing-changed on the site workspace, with no task sleeping', () => {
  expect(SITE_ARMS).toEqual(['restore', 'noop'])
  expect(SIGNIFICANCE).toBeLessThan(0.01)
  expect(config.tasks?.['perf.vx']?.exec?.env?.define?.BENCH_BUILD_MS).toBe('0')
})

// A PR that changed only the bench timed core against the same core: a
// coin, leaning slower half the time, so two arms ran all 40 pairs and the
// task 519 s for 256 s (2026-11-18).
it("knows a base whose core is this checkout's, and one whose is not", async () => {
  const { mkdtemp, rm } = await import('node:fs/promises')
  const os = await import('node:os')
  const path = await import('node:path')
  const repo = await mkdtemp(path.join(os.tmpdir(), 'vx-bench-same-'))
  try {
    const git = (...args: string[]): string => {
      const r = Bun.spawnSync(
        ['git', '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args],
        { cwd: repo },
      )
      if (r.exitCode !== 0) throw new Error(r.stderr.toString())
      return r.stdout.toString().trim()
    }
    await Bun.write(path.join(repo, 'packages/vx/src/a.ts'), 'export const a = 1\n')
    git('init', '-q')
    git('add', '-A')
    git('commit', '-qm', 'one')
    const base = git('rev-parse', 'HEAD')
    await Bun.write(path.join(repo, 'private/bench/b.ts'), 'export const b = 1\n')
    git('add', '-A')
    git('commit', '-qm', 'bench only')
    expect(sameCore(repo, base)).toBe(true)
    await Bun.write(path.join(repo, 'packages/vx/src/a.ts'), 'export const a = 2\n')
    expect(sameCore(repo, base)).toBe(false)
    expect(sameCore(repo, '0000000000000000000000000000000000000001')).toBe(false)
    expect(sameCore(repo, 'not-a-sha')).toBe(false)
  } finally {
    await rm(repo, { recursive: true, force: true })
  }
})
