// Three places a run's own writes outran what the run knew (the edges item
// 743 left). A key is built from facts learned once per run, and each of
// these writes contradicted one of them without dropping it:
//   - a CACHED task rewriting its own input in place (a formatter with no
//     outputs) ahead of a same-project reader whose key does not fold it;
//   - a cached task that ran but did not save (a read-only cache policy)
//     writing its declared outputs, which only a save marked in the git
//     snapshot;
//   - a task in the root project rewriting the lockfile the workspace
//     fingerprint folded (`pnpm install` without `--frozen-lockfile`).
// Every row but the controls failed on the tree before the fix.

import { mkdir, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { FILE_HASH_RACY_MS, racyWindowMs } from '../src/memo/index.js'
import { GitFilesCache } from '../src/cache/git-inputs.js'
import { type CachePolicy } from '../src/cache/index.js'
import type { TaskNode } from '../src/graph/index.js'
import type { RunSummary } from '../src/orchestrator/index.js'
import type { Logger } from '../src/report/index.js'
import { prepareRun, run } from './helpers/orchestrator.js'
import { FingerprintWatch } from '../src/orchestrator/fingerprint-watch.js'
import { startLocalShortCircuit } from '../src/orchestrator/local-shortcircuit.js'
import { probesAfterWrites } from '../src/orchestrator/stable-keys.js'
import { readClaimedFiles } from '../src/workspace/index.js'
import {
  commandWriteReach,
  grantedWriteGlobs,
  mayWriteFingerprint,
  undeclaredWriteReach,
} from '../src/sandbox/index.js'
import { addProject, gitIn, makeWorkspace } from './helpers/workspace.js'
import { writeLocalWorkspace } from './helpers/local-workspace.js'
import { writeEdges, writeLockClaim } from './helpers/plugin.js'
import { warnOnMove } from './helpers/warn-on-move.js'

warnOnMove()

const TIMEOUT = 30_000
const READ_ONLY: CachePolicy = {
  localRead: true,
  localWrite: false,
  remoteRead: true,
  remoteWrite: false,
}

let root: string
let status: string[]

const logger: Logger = {
  status: (line) => status.push(line),
  taskStdout: () => {},
  taskStderr: () => {},
  taskComplete: () => {},
}

beforeEach(async () => {
  root = await makeWorkspace({ prefix: 'vx-inrun-' })
  status = []
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

function commit(): void {
  gitIn(root)('add', '-A')
  gitIn(root)('commit', '-q', '-m', 'fixture')
}

async function runTask(task: string | string[], cache?: CachePolicy): Promise<RunSummary> {
  status = []
  const tasks = typeof task === 'string' ? [task] : task
  const r = await run({ cwd: root, tasks, log: logger, ...(cache ? { cache } : {}) })
  expect(r.ok).toBe(true)
  return r
}

const statusOf = (r: RunSummary, id: string): string | undefined =>
  r.outcomes.find((o) => o.node.id === id)?.status

// `fmt` rewrites `a.ts` (its own input) from `seed.txt`; `build` reads
// `a.ts` after it, folding no upstream key.
const FORMATTER = `
  export default {
    tasks: {
      fmt: {
        exec: { command: 'cp seed.txt a.ts' },
        inputs: { files: ['seed.txt', 'a.ts'] }, outputs: { files: [] }, cache: true,
      },
      build: {
        dependsOn: ['fmt'],
        exec: { command: 'mkdir -p dist && cat a.ts > dist/out.txt' },
        inputs: { files: ['a.ts'], tasks: [] }, outputs: { files: ['dist/**'] }, cache: true,
      },
    },
  }
`

describe('a cached task that rewrites its own input', () => {
  async function fixture(config = FORMATTER): Promise<string> {
    const app = await addProject(root, 'app', { config, files: { 'a.ts': 'X' } })
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\ndist/\n')
    commit()
    return app
  }

  it(
    'seeds A, B, B, A build A, B, B, A: its reader is not restored ahead of it',
    async () => {
      const app = await fixture()
      const outs: string[] = []
      for (const seed of ['A', 'B', 'B', 'A']) {
        await writeFile(path.join(app, 'seed.txt'), seed)
        await runTask('build')
        outs.push(await readFile(path.join(app, 'dist', 'out.txt'), 'utf8'))
      }
      // Before the fix `build` was classed stable, keyed on `a.ts` = B before
      // `fmt` wrote A, and the fourth run restored the third run's B.
      expect(outs).toEqual(['A', 'B', 'B', 'A'])
    },
    TIMEOUT,
  )

  const UNCHECKED = FORMATTER.replace(
    "inputs: { files: ['seed.txt', 'a.ts'] }",
    "inputs: { files: ['seed.txt', 'a.ts'], stability: { strategy: 'unchecked' } }",
  )

  /**
   * Each seed's `out` after a run of `task`. Before each run `a.ts`, which
   * the last run's `fmt` wrote, is waited past the racy window: a file
   * written inside it is hashed again on every read, so the run-start fact
   * a later key reused is only learned once it is past (a run a second
   * apart, as a user's are).
   */
  async function uncheckedSeeds(app: string, task: string, out: string): Promise<string[]> {
    const outs: string[] = []
    for (const seed of ['A', 'B', 'B', 'A']) {
      await writeFile(path.join(app, 'seed.txt'), seed)
      const { ctimeMs } = await stat(path.join(app, 'a.ts'))
      const settled = ctimeMs + racyWindowMs(ctimeMs, FILE_HASH_RACY_MS) + 1
      await Bun.sleep(Math.max(0, settled - Date.now()))
      await runTask(task)
      outs.push(await readFile(out, 'utf8'))
    }
    return outs
  }

  it(
    "the same under strategy 'unchecked': skipping the check still drops what the run knew",
    async () => {
      // `'unchecked'` returned before the re-check, the one place a cached
      // rewrite dropped the project's facts: `build`, keyed after `fmt`,
      // still read `a.ts`'s run-start digest and the fourth run restored B.
      const app = await fixture(UNCHECKED)
      expect(await uncheckedSeeds(app, 'build', path.join(app, 'dist', 'out.txt'))).toEqual([
        'A',
        'B',
        'B',
        'A',
      ])
    },
    TIMEOUT,
  )

  it(
    "control: under 'unchecked', a reader in another project through workspaceFiles reads the rewrite",
    async () => {
      // Passed before the fix too: a workspaceFiles key hashes the file
      // again rather than reuse the project's run-start digest. `peek`,
      // keyed up front, reads the workspace's files before `fmt` runs.
      const app = await fixture(UNCHECKED)
      const lib = await addProject(root, 'lib', {
        config: `
          export default {
            tasks: {
              peek: {
                exec: { command: 'true' },
                inputs: { files: [], workspaceFiles: ['packages/app/a.ts'] },
                outputs: { files: [] }, cache: true,
              },
              build: {
                dependsOn: ['app#fmt', 'peek'],
                exec: { command: 'mkdir -p dist && cat ../app/a.ts > dist/out.txt' },
                inputs: { files: [], workspaceFiles: ['packages/app/a.ts'], tasks: [] },
                outputs: { files: ['dist/**'] }, cache: true,
              },
            },
          }
        `,
      })
      commit()
      expect(await uncheckedSeeds(app, 'lib#build', path.join(lib, 'dist', 'out.txt'))).toEqual([
        'A',
        'B',
        'B',
        'A',
      ])
    },
    TIMEOUT,
  )

  it(
    'the same through a keyed group that folds no key of the rewriter',
    async () => {
      // `build` folds the group's key, and the group's `tasks: []` folds no
      // key of `fmt`. The gate read a keyed group as folding every
      // dependency, keyed `build` up front, and the fourth run restored B.
      const app = await fixture(`
        export default {
          tasks: {
            fmt: {
              exec: { command: 'cp seed.txt a.ts' },
              inputs: { files: ['seed.txt', 'a.ts'], stability: { strategy: 'mutable' } },
              outputs: { files: [] }, cache: true,
            },
            g: { dependsOn: ['fmt'], inputs: { files: ['a.ts'], tasks: [] } },
            build: {
              dependsOn: ['g'],
              exec: { command: 'mkdir -p dist && cat a.ts > dist/out.txt' },
              inputs: { files: [] }, outputs: { files: ['dist/**'] }, cache: true,
            },
          },
        }
      `)
      const outs: string[] = []
      for (const seed of ['A', 'B', 'B', 'A']) {
        await writeFile(path.join(app, 'seed.txt'), seed)
        await runTask('build')
        outs.push(await readFile(path.join(app, 'dist', 'out.txt'), 'utf8'))
      }
      expect(outs).toEqual(['A', 'B', 'B', 'A'])
    },
    TIMEOUT,
  )

  it(
    'under a read-only cache policy the rewrite still drops what the run knew of the project',
    async () => {
      // The first run formats nothing (seed = the committed `X`) and saves
      // both. The second, read-only, rewrites `a.ts`: no save, so no re-check
      // ran and the snapshot kept `a.ts`'s committed OID — `build`'s key was
      // the first run's, and it restored X.
      const app = await fixture()
      await writeFile(path.join(app, 'seed.txt'), 'X')
      await runTask('build')
      await writeFile(path.join(app, 'seed.txt'), 'A')
      const r = await runTask('build', READ_ONLY)
      expect(statusOf(r, 'app#build')).toBe('success')
      expect(await readFile(path.join(app, 'dist', 'out.txt'), 'utf8')).toBe('A')
    },
    TIMEOUT,
  )
})

describe('a cached task that runs but does not save', () => {
  it(
    'under a read-only cache policy, marks the outputs it wrote for a same-run reader',
    async () => {
      const app = await addProject(root, 'app', {
        config: `
          export default {
            tasks: {
              gen: {
                exec: { command: 'cp seed.txt gen.txt' },
                inputs: { files: ['seed.txt'] }, outputs: { files: ['gen.txt'] }, cache: true,
              },
              build: {
                dependsOn: ['gen'],
                exec: { command: 'mkdir -p dist && cat gen.txt > dist/out.txt' },
                inputs: { files: ['gen.txt'], tasks: [] }, outputs: { files: ['dist/**'] }, cache: true,
              },
            },
          }
        `,
        files: { 'gen.txt': 'X', 'seed.txt': 'X' },
      })
      await writeFile(path.join(root, '.gitignore'), '.vx/cache/\ndist/\n')
      commit()
      await writeLocalWorkspace(root)
      await runTask('build')
      await writeFile(path.join(app, 'seed.txt'), 'B')
      // Before the fix: `gen.txt` kept its committed OID in the snapshot and
      // `build` restored the first run's X.
      const r = await runTask('build', READ_ONLY)
      expect(statusOf(r, 'app#build')).toBe('success')
      expect(await readFile(path.join(app, 'dist', 'out.txt'), 'utf8')).toBe('B')
    },
    TIMEOUT,
  )

  it(
    'control: a read-only run that moves nothing restores from the cache',
    async () => {
      await addProject(root, 'app', {
        config: `
          export default {
            tasks: {
              gen: {
                exec: { command: 'printf G > gen.txt' },
                inputs: { files: ['src/**'] }, outputs: { files: ['gen.txt'] }, cache: true,
              },
              build: {
                dependsOn: ['gen'],
                exec: { command: 'mkdir -p dist && cat gen.txt > dist/out.txt' },
                inputs: { files: ['gen.txt'], tasks: [] }, outputs: { files: ['dist/**'] }, cache: true,
              },
            },
          }
        `,
        files: { 'src/a.txt': 'a' },
      })
      await writeFile(path.join(root, '.gitignore'), '.vx/cache/\ndist/\n')
      commit()
      await writeLocalWorkspace(root)
      await runTask('build')
      const r = await runTask('build', READ_ONLY)
      expect(statusOf(r, 'app#gen')).toBe('cache-hit')
      expect(statusOf(r, 'app#build')).toBe('cache-hit')
    },
    TIMEOUT,
  )
})

describe('a task that rewrites the lockfile a plugin folds', () => {
  // The root is a project (`.` in the workspace globs) whose `install`
  // stands in for `pnpm install` without `--frozen-lockfile`: it rewrites
  // `pnpm-lock.yaml` and the installed tree. `app#build` reads the installed
  // tree, which no key names but the lockfile's digest stands for, folded
  // by a plugin that claims it (core keys no root file).
  const INSTALL =
    'cp seed.txt pnpm-lock.yaml && mkdir -p node_modules && cp seed.txt node_modules/.dep'

  async function fixture(
    install = `{ exec: { command: '${INSTALL}' }, inputs: { files: [] } }`,
  ): Promise<string> {
    await writeLockClaim(root)
    await writeFile(
      path.join(root, 'pnpm-workspace.yaml'),
      'packages:\n  - "."\n  - "packages/*"\n',
    )
    await writeFile(
      path.join(root, 'vx.config.mjs'),
      `export default { tasks: { install: ${install} } }`,
    )
    await writeFile(path.join(root, 'pnpm-lock.yaml'), 'X')
    const app = await addProject(root, 'app', {
      config: `
        export default {
          tasks: {
            build: {
              dependsOn: ['fixture-root#install'],
              exec: { command: 'mkdir -p dist && cat ../../node_modules/.dep > dist/out.txt' },
              inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
            },
            pack: {
              dependsOn: ['fixture-root#install'],
              exec: { command: 'mkdir -p pkg && cat ../../node_modules/.dep > pkg/out.txt' },
              inputs: { files: ['src/**'] }, outputs: { files: ['pkg/**'] }, cache: true,
            },
          },
        }
      `,
      files: { 'src/a.ts': 'a' },
    })
    await writeFile(
      path.join(root, '.gitignore'),
      '.vx/cache/\ndist/\npkg/\nnode_modules/\nseed.txt\n',
    )
    commit()
    return app
  }

  /** Seed after seed, what `app#build` built against the install each run did. */
  async function builds(app: string, seeds: string[]): Promise<string[]> {
    const outs: string[] = []
    for (const seed of seeds) {
      await writeFile(path.join(root, 'seed.txt'), seed)
      await runTask('app#build')
      outs.push(await readFile(path.join(app, 'dist', 'out.txt'), 'utf8'))
    }
    return outs
  }

  it(
    'seeds A, B, B, A, A build A, B, B, A, A: no entry is saved or restored under the old lockfile',
    async () => {
      const app = await fixture()
      // Before the fix: B, B for the last two. The fourth run restored the
      // third's entry up front (keyed on lockfile B, installed A), and the
      // fifth hit what the second run saved under lockfile A: bytes built
      // against B, a stale hit on every later run in that state.
      expect(await builds(app, ['A', 'B', 'B', 'A', 'A'])).toEqual(['A', 'B', 'B', 'A', 'A'])
    },
    TIMEOUT,
  )

  it(
    'a persistent root task that rewrites it before it is ready, the same',
    async () => {
      const app = await fixture(
        `{ exec: { command: '${INSTALL} && echo ready && exec sleep 30', persistent: { readyWhen: 'ready' } } }`,
      )
      expect(await builds(app, ['A', 'B', 'B', 'A', 'A'])).toEqual(['A', 'B', 'B', 'A', 'A'])
    },
    TIMEOUT,
  )

  it(
    'a lockfile that is a symlink, rewritten through it, the same',
    async () => {
      // `cp` writes through the link into its target: the link's own ctime
      // never moves, and a watch that stat'ed the link rather than what the
      // run read through it skipped the file once the link aged past the
      // racy window — every run after the first.
      const app = await fixture()
      await mkdir(path.join(root, 'locks'))
      await rename(path.join(root, 'pnpm-lock.yaml'), path.join(root, 'locks', 'pnpm-lock.yaml'))
      await symlink(path.join('locks', 'pnpm-lock.yaml'), path.join(root, 'pnpm-lock.yaml'))
      commit()
      expect(await builds(app, ['A', 'B', 'B', 'A', 'A'])).toEqual(['A', 'B', 'B', 'A', 'A'])
    },
    TIMEOUT,
  )

  it(
    'says once which file moved, and a run that rewrites it to the same bytes saves',
    async () => {
      const app = await fixture()
      await writeFile(path.join(root, 'seed.txt'), 'A')
      await runTask(['app#build', 'app#pack'])
      expect(status.filter((l) => l.includes('pnpm-lock.yaml'))).toEqual([
        '[vx] a task rewrote `pnpm-lock.yaml` during the run, which a plugin puts into every key: nothing keyed before it is restored or saved from here on',
      ])
      await runTask('app#build')
      expect(status.filter((l) => l.includes('pnpm-lock.yaml'))).toEqual([])
      const r = await runTask('app#build')
      expect(statusOf(r, 'app#build')).toBe('cache-hit')
      expect(await readFile(path.join(app, 'dist', 'out.txt'), 'utf8')).toBe('A')
    },
    TIMEOUT,
  )
})

describe('a lockfile a writer outside the run rewrites while it runs', () => {
  // `bun install` in another terminal while `app#build` reads the installed
  // tree: no task announces the write, so no save asked the watch again.
  // Before the fix the entry, built against install B, was kept under
  // lockfile A's key and replayed once the tree went back to A.
  async function fixture(): Promise<string> {
    await writeLockClaim(root)
    await writeFile(path.join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n')
    await writeFile(path.join(root, 'pnpm-lock.yaml'), 'A')
    await mkdir(path.join(root, 'node_modules'))
    await writeFile(path.join(root, 'node_modules', '.dep'), 'A')
    const app = await addProject(root, 'app', {
      config: `
        export default {
          tasks: {
            build: {
              exec: { command: 'touch ../../waiting; while [ ! -f ../../go ]; do sleep 0.02; done; mkdir -p dist && cat ../../node_modules/.dep > dist/out.txt' },
              inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
            },
          },
        }
      `,
      files: { 'src/a.ts': 'a' },
    })
    await writeFile(
      path.join(root, '.gitignore'),
      '.vx/cache/\ndist/\nnode_modules/\nwaiting\ngo\n',
    )
    commit()
    return app
  }

  async function install(seed: string): Promise<void> {
    await writeFile(path.join(root, 'pnpm-lock.yaml'), seed)
    await writeFile(path.join(root, 'node_modules', '.dep'), seed)
  }

  /** A run of `app#build` with `during` done while its command waits. */
  async function build(during?: () => Promise<void>): Promise<RunSummary> {
    await rm(path.join(root, 'waiting'), { force: true })
    await rm(path.join(root, 'go'), { force: true })
    const r = runTask('app#build')
    if (during !== undefined) {
      while (!(await stat(path.join(root, 'waiting')).catch(() => undefined))) await Bun.sleep(10)
      await during()
    }
    await writeFile(path.join(root, 'go'), '')
    return r
  }

  it(
    'drops the entry: the run after the tree goes back builds A',
    async () => {
      const app = await fixture()
      await build(() => install('B'))
      expect(await readFile(path.join(app, 'dist', 'out.txt'), 'utf8')).toBe('B')
      expect(status.filter((l) => l.includes('pnpm-lock.yaml'))).toEqual([
        '[vx] `pnpm-lock.yaml` changed during the run, which a plugin puts into every key — the results stand, but the 1 entries this run saved are dropped: their keys do not name the install they were built against',
      ])
      await install('A')
      const r = await build()
      expect(statusOf(r, 'app#build')).toBe('success')
      expect(await readFile(path.join(app, 'dist', 'out.txt'), 'utf8')).toBe('A')
    },
    TIMEOUT,
  )

  it(
    'control: with no write outside, the next run hits',
    async () => {
      const app = await fixture()
      await build()
      const r = await build()
      expect(statusOf(r, 'app#build')).toBe('cache-hit')
      expect(await readFile(path.join(app, 'dist', 'out.txt'), 'utf8')).toBe('A')
      expect(status.filter((l) => l.includes('pnpm-lock.yaml'))).toEqual([])
    },
    TIMEOUT,
  )
})

describe('the contract for `inputs.runtime`: an answer about the environment, taken once', () => {
  it(
    'is asked once, after an upstream its key does not fold has written',
    async () => {
      // `bump` (uncached) changes what `build`'s runtime command answers,
      // and `build` folds no key of it. Until X-34 the answer was taken up
      // front, before `bump` ran: the entry built against 2 was filed under
      // 1, and a run that started from 1 hit it. Now the probe waits for
      // `bump`, is asked once for the key, and once more at the end of a
      // run that saved (`movedProbes`).
      const app = await addProject(root, 'app', {
        config: `
          export default {
            tasks: {
              bump: { exec: { command: 'cp next.txt ver.txt' } },
              build: {
                dependsOn: ['bump'],
                exec: { command: 'mkdir -p dist && cat ver.txt > dist/out.txt' },
                inputs: {
                  files: ['src/**'],
                  runtime: ['echo x >> ../../spawns.log; cat ver.txt'],
                  tasks: [],
                },
                outputs: { files: ['dist/**'] },
                cache: true,
              },
            },
          }
        `,
        files: { 'src/a.ts': 'a', 'ver.txt': '1', 'next.txt': '2' },
      })
      await writeFile(path.join(root, '.gitignore'), '.vx/cache/\ndist/\nspawns.log\n')
      commit()
      await runTask('build')
      expect(await readFile(path.join(root, 'spawns.log'), 'utf8')).toBe('x\nx\n')
      expect(await readFile(path.join(app, 'dist', 'out.txt'), 'utf8')).toBe('2')
      await writeFile(path.join(app, 'ver.txt'), '1')
      await writeFile(path.join(app, 'next.txt'), '1')
      const r = await runTask('build')
      expect(statusOf(r, 'app#build')).toBe('success')
      expect(await readFile(path.join(app, 'dist', 'out.txt'), 'utf8')).toBe('1')
      expect(await readFile(path.join(root, 'spawns.log'), 'utf8')).toBe('x\nx\nx\nx\n')
    },
    TIMEOUT,
  )
})

describe('a tool another terminal upgrades while the run uses it', () => {
  // `rustup update` or `nvm install` mid-run: the runtime probe answered 1
  // when the key was taken, the command ran 2. Before the fix the entry
  // built with 2 was kept under 1's key and replayed once the tool went back.
  async function fixture(): Promise<string> {
    await writeFile(path.join(root, 'tool.ver'), '1')
    const app = await addProject(root, 'app', {
      config: `
        export default {
          tasks: {
            build: {
              exec: { command: 'touch ../../waiting; while [ ! -f ../../go ]; do sleep 0.02; done; mkdir -p dist && cat ../../tool.ver > dist/out.txt' },
              inputs: { files: ['src/**'], runtime: ['cat ../../tool.ver'] },
              outputs: { files: ['dist/**'] },
              cache: true,
            },
          },
        }
      `,
      files: { 'src/a.ts': 'a' },
    })
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\ndist/\nwaiting\ngo\ntool.ver\n')
    commit()
    return app
  }

  async function build(during?: () => Promise<void>): Promise<RunSummary> {
    await rm(path.join(root, 'waiting'), { force: true })
    await rm(path.join(root, 'go'), { force: true })
    const r = runTask('app#build')
    if (during !== undefined) {
      while (!(await stat(path.join(root, 'waiting')).catch(() => undefined))) await Bun.sleep(10)
      await during()
    }
    await writeFile(path.join(root, 'go'), '')
    return r
  }

  it(
    'drops the entry: the run after the tool goes back builds with it',
    async () => {
      const app = await fixture()
      const first = await build(() => writeFile(path.join(root, 'tool.ver'), '2'))
      expect(await readFile(path.join(app, 'dist', 'out.txt'), 'utf8')).toBe('2')
      // The footer's `↑` said saved an entry the run's end took back.
      expect(first.outcomes.find((o) => o.node.id === 'app#build')?.cache?.saved).toBeUndefined()
      expect(status.filter((l) => l.includes('tool.ver'))).toEqual([
        "[vx] the probe `cat ../../tool.ver` answered otherwise at the run's end than when keys were taken — the results stand, but the entries of app#build are dropped: their keys do not name what they were built with",
      ])
      await writeFile(path.join(root, 'tool.ver'), '1')
      const r = await build()
      expect(statusOf(r, 'app#build')).toBe('success')
      expect(await readFile(path.join(app, 'dist', 'out.txt'), 'utf8')).toBe('1')
    },
    TIMEOUT,
  )

  it(
    'a probe slow every time keeps its entry: the bound is four times its first answer',
    async () => {
      // `docker version` on a busy daemon: the bound (here 100 ms) is shorter
      // than the probe; a fixed bound read every run's entries as moved.
      process.env['VX_TEST_PROBE_AGAIN'] = '100ms'
      try {
        await writeFile(path.join(root, 'tool.ver'), '1')
        await addProject(root, 'app', {
          config: `
            export default {
              tasks: {
                build: {
                  exec: { command: 'mkdir -p dist && cat ../../tool.ver > dist/out.txt' },
                  inputs: { files: ['src/**'], runtime: ['sleep 0.3; cat ../../tool.ver'] },
                  outputs: { files: ['dist/**'] },
                  cache: true,
                },
              },
            }
          `,
          files: { 'src/a.ts': 'a' },
        })
        await writeFile(path.join(root, '.gitignore'), '.vx/cache/\ndist/\ntool.ver\n')
        commit()
        await runTask('app#build')
        expect(status.filter((l) => l.includes('tool.ver'))).toEqual([])
        expect(statusOf(await runTask('app#build'), 'app#build')).toBe('cache-hit')
      } finally {
        delete process.env['VX_TEST_PROBE_AGAIN']
      }
    },
    TIMEOUT,
  )

  it(
    'a second answer given up on is killed, not left running',
    async () => {
      // The first answer comes at once; the second hangs. A watch would
      // leave one such probe behind per saving cycle.
      process.env['VX_TEST_PROBE_AGAIN'] = '100ms'
      try {
        await writeFile(path.join(root, 'tool.ver'), '1')
        await addProject(root, 'app', {
          config: `
            export default {
              tasks: {
                build: {
                  exec: { command: 'mkdir -p dist && cat ../../tool.ver > dist/out.txt' },
                  inputs: {
                    files: ['src/**'],
                    runtime: ['if [ -e ../../asked ]; then echo $$ > ../../hung.pid; exec sleep 30; fi; touch ../../asked; cat ../../tool.ver'],
                  },
                  outputs: { files: ['dist/**'] },
                  cache: true,
                },
              },
            }
          `,
          files: { 'src/a.ts': 'a' },
        })
        await writeFile(
          path.join(root, '.gitignore'),
          '.vx/cache/\ndist/\ntool.ver\nasked\nhung.pid\n',
        )
        commit()
        await runTask('app#build')
        expect(status.some((l) => l.includes('answered otherwise'))).toBe(true)
        const pid = Number(await readFile(path.join(root, 'hung.pid'), 'utf8'))
        let alive = true
        for (let i = 0; i < 50 && alive; i++) {
          try {
            process.kill(pid, 0)
            await Bun.sleep(20)
          } catch {
            alive = false
          }
        }
        expect(alive).toBe(false)
      } finally {
        delete process.env['VX_TEST_PROBE_AGAIN']
      }
    },
    TIMEOUT,
  )

  it(
    'control: with no upgrade, the next run hits',
    async () => {
      const app = await fixture()
      await build()
      const r = await build()
      expect(statusOf(r, 'app#build')).toBe('cache-hit')
      expect(await readFile(path.join(app, 'dist', 'out.txt'), 'utf8')).toBe('1')
      expect(status.filter((l) => l.includes('tool.ver'))).toEqual([])
    },
    TIMEOUT,
  )
})

describe('the stability gate: which readers are keyed before a rewriter ran', () => {
  /** Commit the fixture and classify it as run() does: is `id` probed up front? */
  async function upFront(task: string, id: string): Promise<boolean> {
    commit()
    const prepared = await prepareRun({ cwd: root, tasks: [task], log: logger }, logger)
    try {
      const sc = await startLocalShortCircuit({
        nodes: prepared.nodes,
        cache: prepared.cache,
        workspaceRoot: prepared.workspaceRoot,
        claimedFiles: prepared.fingerprintWatch.names,
        nestedDirsByProject: prepared.nestedDirsByProject,
        gitFilesCache: prepared.gitFilesCache,
        hashCache: prepared.hashCache,
        concurrency: 4,
      })
      return sc.preProbed.has(id)
    } finally {
      prepared.cache.close()
    }
  }

  const FMT = `{
    exec: { command: 'true' },
    inputs: { files: ['a.ts'] }, outputs: { files: [] }, cache: true,
  }`
  const reader = (dependsOn: string, tasks?: string) => `{
    dependsOn: ['${dependsOn}'],
    exec: { command: 'true' },
    inputs: { files: ['a.ts']${tasks === undefined ? '' : `, tasks: ${tasks}`} },
    outputs: { files: [] },
    cache: true,
  }`

  /** `app#fmt` (cached, may rewrite `a.ts`) → `between`, if any → `app#build`, folding `tasks`. */
  async function sameProject(between: string | null, tasks?: string): Promise<boolean> {
    await addProject(root, 'app', {
      config: `
        export default {
          tasks: {
            fmt: ${FMT},
            ${between === null ? '' : `pre: ${between},`}
            build: ${reader(between === null ? 'fmt' : 'pre', tasks)},
          },
        }
      `,
      files: { 'a.ts': 'x' },
    })
    return upFront('build', 'app#build')
  }

  const fresh = () => rm(path.join(root, 'packages'), { recursive: true, force: true })

  it(
    'a reader folding no key of the rewriter is not; one folding its key is',
    async () => {
      expect(await sameProject(null, '[]')).toBe(false)
      await fresh()
      expect(await sameProject(null)).toBe(true)
    },
    TIMEOUT,
  )

  it(
    'through a group: folding the group folds the rewriter, and folding nothing does not',
    async () => {
      const group = `{ dependsOn: ['fmt'] }`
      expect(await sameProject(group, '[]')).toBe(false)
      await fresh()
      expect(await sameProject(group, "['pre']")).toBe(true)
    },
    TIMEOUT,
  )

  it(
    "through a keyed group: the group's own inputs.tasks decides what folding it covers",
    async () => {
      const keyed = (tasks: string) =>
        `{ dependsOn: ['fmt'], inputs: { files: ['a.ts'], tasks: ${tasks} } }`
      expect(await sameProject(keyed('[]'))).toBe(false)
      await fresh()
      expect(await sameProject(keyed("['fmt']"))).toBe(true)
    },
    TIMEOUT,
  )

  it(
    'through a task that folds the rewriter and writes nothing: only a reader folding it is covered',
    async () => {
      // `pre` is sandboxed with no write grant, so it rewrites nothing itself.
      const pre = `{
        dependsOn: ['fmt'],
        exec: { command: 'true', sandbox: { allow: { read: ['.'] } } },
        inputs: { files: ['a.ts'] }, outputs: { files: [] }, cache: true,
      }`
      expect(await sameProject(pre, '[]')).toBe(false)
      await fresh()
      expect(await sameProject(pre, "['pre']")).toBe(true)
    },
    TIMEOUT,
  )

  it(
    'through a task that folds no key of the rewriter: folding that task covers nothing',
    async () => {
      const pre = `{
        dependsOn: ['fmt'],
        exec: { command: 'true', sandbox: { allow: { read: ['.'] } } },
        inputs: { files: ['a.ts'], tasks: [] }, outputs: { files: [] }, cache: true,
      }`
      expect(await sameProject(pre, "['pre']")).toBe(false)
    },
    TIMEOUT,
  )

  it(
    'through a persistent task: never keyed up front, a server is never sandboxed and may write anywhere',
    async () => {
      const srv = `{
        dependsOn: ['fmt'],
        exec: { command: 'true', persistent: {} },
      }`
      expect(await sameProject(srv)).toBe(false)
      await fresh()
      expect(await sameProject(srv, '[]')).toBe(false)
    },
    TIMEOUT,
  )

  it(
    'the same across projects, where that task is itself stable: its fold carries the rewriter',
    async () => {
      // `lib#pre` reads nothing of `app`, so no rewriter there makes it
      // unstable, and `app#build` inherits nothing from it.
      await addProject(root, 'lib', {
        config: `
          export default {
            tasks: {
              pre: {
                dependsOn: ['app#fmt'],
                exec: { command: 'true', sandbox: { allow: { read: ['.'] } } },
                inputs: { files: ['package.json'], tasks: [] }, outputs: { files: [] }, cache: true,
              },
            },
          }
        `,
      })
      await addProject(root, 'app', {
        config: `
          export default {
            tasks: {
              fmt: ${FMT},
              build: ${reader('lib#pre', "['lib#pre']")},
            },
          }
        `,
        files: { 'a.ts': 'x' },
      })
      commit()
      const prepared = await prepareRun({ cwd: root, tasks: ['app#build'], log: logger }, logger)
      try {
        const sc = await startLocalShortCircuit({
          nodes: prepared.nodes,
          cache: prepared.cache,
          workspaceRoot: prepared.workspaceRoot,
          claimedFiles: prepared.fingerprintWatch.names,
          nestedDirsByProject: prepared.nestedDirsByProject,
          gitFilesCache: prepared.gitFilesCache,
          hashCache: prepared.hashCache,
          concurrency: 4,
        })
        expect([...sc.preProbed.keys()].sort()).toEqual(['app#fmt', 'lib#pre'])
      } finally {
        prepared.cache.close()
      }
    },
    TIMEOUT,
  )

  it(
    'control: a sandboxed rewriter with no write grant leaves even a `tasks: []` reader stable',
    async () => {
      await addProject(root, 'app', {
        config: `
          export default {
            tasks: {
              fmt: {
                exec: { command: 'true', sandbox: { allow: { read: ['.'] } } },
                inputs: { files: ['a.ts'] }, outputs: { files: [] }, cache: true,
              },
              build: ${reader('fmt', '[]')},
            },
          }
        `,
        files: { 'a.ts': 'x' },
      })
      expect(await upFront('build', 'app#build')).toBe(true)
    },
    TIMEOUT,
  )

  it(
    "a cached rewriter granted a write in another project: that project's non-folding reader is not",
    async () => {
      const crossProject = async (tasks?: string): Promise<boolean> => {
        await addProject(root, 'lib', {
          config: `
            export default {
              tasks: {
                gen: {
                  exec: { command: 'true', sandbox: { allow: { read: ['.'], write: ['../app/gen/**'] } } },
                  inputs: { files: ['package.json'] }, outputs: { files: [] }, cache: true,
                },
              },
            }
          `,
        })
        await addProject(root, 'app', {
          config: `export default { tasks: { build: ${reader('^gen', tasks)} } }`,
          files: { 'a.ts': 'x' },
        })
        await writeEdges(root, { app: ['lib'] })
        return upFront('build', 'app#build')
      }
      expect(await crossProject('[]')).toBe(false)
      await fresh()
      expect(await crossProject()).toBe(true)
    },
    TIMEOUT,
  )

  /**
   * A root-project `install` upstream of `app#build`, folding `tasks`; a
   * plugin claims pnpm-lock.yaml unless `claimed` is false.
   */
  async function underRoot(install: string, tasks?: string, claimed = true): Promise<boolean> {
    if (claimed) await writeLockClaim(root)
    await writeFile(
      path.join(root, 'pnpm-workspace.yaml'),
      'packages:\n  - "."\n  - "packages/*"\n',
    )
    await writeFile(
      path.join(root, 'vx.config.mjs'),
      `export default { tasks: { install: ${install} } }`,
    )
    await addProject(root, 'app', {
      config: `export default { tasks: { build: ${reader('fixture-root#install', tasks)} } }`,
      files: { 'a.ts': 'x' },
    })
    return upFront('app#build', 'app#build')
  }

  it(
    'an uncached root task may rewrite the lockfile: a reader after it is not, folding or not',
    async () => {
      expect(await underRoot(`{ exec: { command: 'true' } }`)).toBe(false)
    },
    TIMEOUT,
  )

  it(
    'with no plugin claiming a root file, no key folds one: the same reader is',
    async () => {
      expect(await underRoot(`{ exec: { command: 'true' } }`, undefined, false)).toBe(true)
    },
    TIMEOUT,
  )

  it(
    'a cached root task: a reader folding its key is, one folding none is not',
    async () => {
      const install = `{
        exec: { command: 'true' },
        inputs: { files: ['pnpm-lock.yaml'] }, outputs: { files: [] }, cache: true,
      }`
      await writeFile(path.join(root, 'pnpm-lock.yaml'), 'X')
      expect(await underRoot(install, '[]')).toBe(false)
      await fresh()
      expect(await underRoot(install)).toBe(true)
    },
    TIMEOUT,
  )

  it(
    'a cached root task behind a task that folds no key of it: folding that task covers nothing',
    async () => {
      await writeLockClaim(root)
      await writeFile(
        path.join(root, 'pnpm-workspace.yaml'),
        'packages:\n  - "."\n  - "packages/*"\n',
      )
      await writeFile(path.join(root, 'pnpm-lock.yaml'), 'X')
      await writeFile(
        path.join(root, 'vx.config.mjs'),
        `
          export default {
            tasks: {
              install: {
                exec: { command: 'true' },
                inputs: { files: ['pnpm-lock.yaml'] }, outputs: { files: [] }, cache: true,
              },
            },
          }
        `,
      )
      await addProject(root, 'app', {
        config: `
          export default {
            tasks: {
              pre: {
                dependsOn: ['fixture-root#install'],
                exec: { command: 'true', sandbox: { allow: { read: ['.'] } } },
                inputs: { files: ['a.ts'], tasks: [] }, outputs: { files: [] }, cache: true,
              },
              build: ${reader('pre', "['pre']")},
            },
          }
        `,
        files: { 'a.ts': 'x' },
      })
      expect(await upFront('app#build', 'app#build')).toBe(false)
    },
    TIMEOUT,
  )

  it(
    'control: a root task sandboxed with no write grant leaves its readers stable',
    async () => {
      const install = `{ exec: { command: 'true', sandbox: { allow: { read: ['.'] } } } }`
      expect(await underRoot(install)).toBe(true)
    },
    TIMEOUT,
  )
})

describe('commandWriteReach and mayWriteFingerprint — where a command may write', () => {
  const ws = '/ws'
  const node = (config: Record<string, unknown>, projectDir = '/ws/packages/app'): TaskNode =>
    ({ id: 'app#t', projectName: 'app', projectDir, config }) as unknown as TaskNode
  const cached = { inputs: {}, outputs: { files: [] }, cache: true }
  const sandboxed = (write?: string[], projectDir?: string) =>
    node(
      {
        exec: {
          command: 'x',
          sandbox: { allow: write === undefined ? { read: ['.'] } : { read: ['.'], write } },
        },
        ...cached,
      },
      projectDir,
    )

  it('a cached task reaches what an uncached one does; a group nothing', () => {
    expect(commandWriteReach(node({ exec: { command: 'x' }, ...cached }), ws, [])).toBe('project')
    expect(commandWriteReach(sandboxed(), ws, [])).toBe('none')
    expect(commandWriteReach(sandboxed(['dist/**']), ws, [])).toBe('project')
    expect(commandWriteReach(sandboxed(['../lib/gen/**']), ws, [])).toBe('workspace')
    expect(commandWriteReach(node({}), ws, [])).toBe('none')
    // What item 743's forget reads is unchanged: a cached task is held to its outputs.
    expect(undeclaredWriteReach(node({ exec: { command: 'x' }, ...cached }), ws, [])).toBe('none')
  })

  it('the claimed files sit at the root: only the root project, or a grant over one', () => {
    const claimed = ['pnpm-lock.yaml', 'bun.lock']
    const may = (n: TaskNode): boolean => mayWriteFingerprint(n, ws, claimed)
    expect(may(node({ exec: { command: 'x' } }, ws))).toBe(true)
    expect(may(node({ exec: { command: 'x' } }))).toBe(false)
    expect(may(node({}, ws))).toBe(false)
    expect(may(sandboxed(undefined, ws))).toBe(false)
    expect(may(sandboxed(['dist/**'], ws))).toBe(false)
    expect(may(sandboxed(['pnpm-lock.yaml'], ws))).toBe(true)
    expect(may(sandboxed(['../../bun.lock']))).toBe(true)
    expect(may(sandboxed(['../../**']))).toBe(true)
    expect(may(sandboxed(['../../packages/**']))).toBe(false)
    // A file no plugin claims is folded by no key.
    expect(may(sandboxed(['../../yarn.lock']))).toBe(false)
    // Nothing claimed: no root file reaches a key, the root task's writes included.
    expect(mayWriteFingerprint(node({ exec: { command: 'x' } }, ws), ws, [])).toBe(false)
    expect(mayWriteFingerprint(sandboxed(['../../**']), ws, [])).toBe(false)
  })

  it('a sandboxed command writes its project only where its grants reach', () => {
    const globs = (write: string[]) => grantedWriteGlobs(sandboxed(write))
    expect(globs([])).toEqual([])
    expect(globs(['node_modules/.vite/', 'dist/**', 'out/*.js'])).toEqual([
      'node_modules/.vite/**',
      'dist/**',
      'out/**',
    ])
    // Linux binds a file grant's directory: the file's siblings too.
    expect(globs(['gen/types.d.ts'])).toEqual(['gen/**'])
    // A grant outside the project is not its project's.
    expect(globs(['../../tmp/', '~/.cache/'])).toEqual([])
    // The project itself: anywhere in it.
    expect(globs(['dist/', 'tsconfig.tsbuildinfo'])).toBeUndefined()
    expect(globs(['**'])).toBeUndefined()
    expect(globs(['./'])).toBeUndefined()
    // A last segment `..` names the directory above, not a file in it.
    expect(globs(['dist/..'])).toBeUndefined()
    expect(globs(['gen/types/..'])).toEqual(['gen/**'])
  })
})

describe('FingerprintWatch — which claimed files moved since the run read them', () => {
  const CLAIMED = ['pnpm-lock.yaml', 'bun.lock']
  async function watching(): Promise<FingerprintWatch> {
    await writeFile(path.join(root, 'pnpm-lock.yaml'), 'X')
    const at = Date.now()
    return new FingerprintWatch(root, CLAIMED, await readClaimedFiles(root, CLAIMED), at)
  }

  it('nothing is looked at again until a task that may write one ran', async () => {
    const watch = await watching()
    await writeFile(path.join(root, 'pnpm-lock.yaml'), 'Y')
    expect(watch.moved()).toBeUndefined()
    watch.wrote()
    expect(watch.moved()).toEqual(['pnpm-lock.yaml'])
  })

  it('once moved, moved for the run, even when the bytes come back', async () => {
    const watch = await watching()
    await writeFile(path.join(root, 'pnpm-lock.yaml'), 'Y')
    watch.wrote()
    expect(watch.moved()).toEqual(['pnpm-lock.yaml'])
    await writeFile(path.join(root, 'pnpm-lock.yaml'), 'X')
    watch.wrote()
    expect(watch.moved()).toEqual(['pnpm-lock.yaml'])
  })

  it('a lockfile that appeared, and one that went, each moved', async () => {
    const appeared = await watching()
    await writeFile(path.join(root, 'bun.lock'), '{}')
    appeared.wrote()
    expect(appeared.moved()).toEqual(['bun.lock'])
    await rm(path.join(root, 'bun.lock'))
    const went = await watching()
    await rm(path.join(root, 'pnpm-lock.yaml'))
    went.wrote()
    expect(went.moved()).toEqual(['pnpm-lock.yaml'])
  })

  it('control: rewritten to the same bytes, nothing moved', async () => {
    const watch = await watching()
    await writeFile(path.join(root, 'pnpm-lock.yaml'), 'X')
    watch.wrote()
    expect(watch.moved()).toBeUndefined()
  })

  // Core folds no root file: one no plugin claims is no key's, so its
  // rewrite withholds nothing.
  it('a file no plugin claims is not watched', async () => {
    const watch = await watching()
    await writeFile(path.join(root, 'yarn.lock'), 'Y')
    watch.wrote()
    expect(watch.moved()).toBeUndefined()
  })
})

// A runtime probe is a shell command: it may read what an upstream writes.
// `app#build` folds no key of `lib#gen` (`tasks: []`) and reads its output
// only through a probe. Its key was taken up front, before `lib#gen` wrote,
// so it read the previous run's bytes; the run's probe memo then served
// that answer to the key taken after `lib#gen` ran, and the re-check before
// a save saw nothing move (X-34).
describe('a runtime probe that reads an upstream output', () => {
  const lib = `
    export default { tasks: { gen: {
      exec: { command: 'cp seed.txt out.txt' },
      inputs: { files: ['seed.txt'] }, outputs: { files: ['out.txt'] }, cache: true,
    } } }
  `
  const app = (probe: string, sibling = ''): string => `
    export default { tasks: {
      build: {
        dependsOn: ['lib#gen'],
        exec: { command: 'mkdir -p dist && cat ../lib/out.txt > dist/out.txt' },
        inputs: { files: [], tasks: [], ${probe} }, outputs: { files: ['dist/**'] }, cache: true,
      },
      ${sibling}
    } }
  `
  async function fixture(appConfig: string): Promise<{ libDir: string; appDir: string }> {
    const libDir = await addProject(root, 'lib', { config: lib, files: { 'seed.txt': 'X' } })
    const appDir = await addProject(root, 'app', { config: appConfig })
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\ndist/\nout.txt\n')
    commit()
    return { libDir, appDir }
  }
  async function seeds(
    libDir: string,
    appDir: string,
    tasks: string[] = ['build'],
  ): Promise<string[]> {
    const outs: string[] = []
    for (const seed of ['A', 'B', 'B', 'A']) {
      await writeFile(path.join(libDir, 'seed.txt'), seed)
      await runTask(tasks)
      outs.push(await readFile(path.join(appDir, 'dist', 'out.txt'), 'utf8'))
    }
    return outs
  }

  it(
    'seeds A, B, B, A build A, B, B, A: a project probe waits for the upstream',
    async () => {
      const { libDir, appDir } = await fixture(
        app("runtime: ['cat ../lib/out.txt 2>/dev/null || true']"),
      )
      expect(await seeds(libDir, appDir)).toEqual(['A', 'B', 'B', 'A'])
    },
    TIMEOUT,
  )

  it(
    'seeds A, B, B, A build A, B, B, A: a workspace probe waits for the upstream',
    async () => {
      const { libDir, appDir } = await fixture(
        app("workspaceRuntime: ['cat packages/lib/out.txt 2>/dev/null || true']"),
      )
      expect(await seeds(libDir, appDir)).toEqual(['A', 'B', 'B', 'A'])
    },
    TIMEOUT,
  )

  it.each([
    ['project', "runtime: ['cat ../lib/out.txt 2>/dev/null || true']"],
    ['workspace', "workspaceRuntime: ['cat packages/lib/out.txt 2>/dev/null || true']"],
  ])(
    "a sibling's up-front answer to the same %s probe is not reused after the upstream wrote",
    async (_kind, probe) => {
      // `lint` runs the same probe with no upstream, so its key is taken
      // up front and its answer predates `lib#gen`'s write.
      const { libDir, appDir } = await fixture(
        app(
          probe,
          `lint: {
            exec: { command: 'true' },
            inputs: { files: [], ${probe} }, outputs: { files: [] }, cache: true,
          },`,
        ),
      )
      expect(await seeds(libDir, appDir, ['build', 'lint'])).toEqual(['A', 'B', 'B', 'A'])
    },
    TIMEOUT,
  )

  it(
    "a key that folds the writer's asks its probe after the write too",
    async () => {
      // The same probe, with `lib#gen`'s key folded. The up-front answer was
      // one run behind: a CI run on a warm cache keyed on a tool not built yet.
      const { libDir, appDir } = await fixture(
        app("runtime: ['cat ../lib/out.txt 2>/dev/null || true']").replace('tasks: [], ', ''),
      )
      const prepared = await prepareRun({ cwd: root, tasks: ['build'], log: logger }, logger)
      try {
        expect([...probesAfterWrites(prepared.nodes, prepared.workspaceRoot)]).toEqual([
          'app#build',
        ])
      } finally {
        prepared.cache.close()
      }
      expect(await seeds(libDir, appDir)).toEqual(['A', 'B', 'B', 'A'])
    },
    TIMEOUT,
  )

  it.each([
    ['project', "runtime: ['cat ../lib/out.txt 2>/dev/null || true']"],
    ['workspace', "workspaceRuntime: ['cat packages/lib/out.txt 2>/dev/null || true']"],
  ])(
    'a folded writer that is not cached does not cover its writes: the %s probe waits',
    async (_kind, probe) => {
      // An uncached task's key is not a function of what it writes: here it
      // reads no file. Before the fix the probe read `out.txt` before `gen`
      // rewrote it, and the third run restored the first run's A.
      const libDir = await addProject(root, 'lib', {
        config: lib
          .replace("inputs: { files: ['seed.txt'] }", 'inputs: { files: [] }')
          .replace('cache: true', 'cache: false'),
        files: { 'seed.txt': 'X' },
      })
      const appDir = await addProject(root, 'app', {
        config: app(probe).replace('tasks: [], ', ''),
      })
      await writeFile(path.join(root, '.gitignore'), '.vx/cache/\ndist/\nout.txt\n')
      commit()
      expect(await seeds(libDir, appDir)).toEqual(['A', 'B', 'B', 'A'])
    },
    TIMEOUT,
  )

  it.each([
    ['outputs.files', "outputs: { files: ['out.txt'] }"],
    ['outputs.workspaceFiles', "outputs: { files: [], workspaceFiles: ['packages/lib/out.txt'] }"],
  ])(
    'a sandboxed upstream with no write grant still writes its %s: the probe waits',
    async (_field, outputs) => {
      await addProject(root, 'lib', {
        config: `export default { tasks: { gen: {
          exec: { command: 'cp seed.txt out.txt', sandbox: {} },
          inputs: { files: ['seed.txt'] }, ${outputs}, cache: true,
        } } }`,
        files: { 'seed.txt': 'X' },
      })
      await addProject(root, 'app', {
        config: app("runtime: ['cat ../lib/out.txt 2>/dev/null || true']"),
      })
      commit()
      const prepared = await prepareRun({ cwd: root, tasks: ['build'], log: logger }, logger)
      try {
        expect([...probesAfterWrites(prepared.nodes, prepared.workspaceRoot)]).toEqual([
          'app#build',
        ])
      } finally {
        prepared.cache.close()
      }
    },
    TIMEOUT,
  )

  it(
    'a writer one hop down that the folded dependency leaves out still makes the probe wait',
    async () => {
      // `app#build` folds `app#mid`, and `mid` folds nothing (`tasks: []`):
      // `lib#gen`'s writes reach `build`'s key through no fold.
      await addProject(root, 'lib', { config: lib, files: { 'seed.txt': 'X' } })
      await addProject(root, 'app', {
        config: `export default { tasks: {
          mid: {
            dependsOn: ['lib#gen'],
            exec: { command: 'true', sandbox: {} },
            inputs: { files: [], tasks: [] }, outputs: { files: [] }, cache: true,
          },
          build: {
            dependsOn: ['mid'],
            exec: { command: 'true' },
            inputs: { files: [], runtime: ['cat ../lib/out.txt'] }, outputs: { files: [] }, cache: true,
          },
        } }`,
      })
      commit()
      const prepared = await prepareRun({ cwd: root, tasks: ['build'], log: logger }, logger)
      try {
        expect([...probesAfterWrites(prepared.nodes, prepared.workspaceRoot)]).toEqual([
          'app#build',
        ])
      } finally {
        prepared.cache.close()
      }
    },
    TIMEOUT,
  )

  it(
    'with sibling dedup on, a probe behind a writer still spawns once for its keys',
    async () => {
      // Admission keys the task before it runs; that key and the task's own
      // share the one answer, taken after `lib#gen`. The run saved, so its
      // end asks once more (`movedProbes`).
      const { libDir, appDir } = await fixture(
        app("runtime: ['echo x >> ../../spawns.log; cat ../lib/out.txt 2>/dev/null || true']"),
      )
      await writeFile(path.join(libDir, 'seed.txt'), 'A')
      const r = await run({ cwd: root, tasks: ['build'], log: logger, inflight: new Map() })
      expect(r.ok).toBe(true)
      expect(await readFile(path.join(appDir, 'dist', 'out.txt'), 'utf8')).toBe('A')
      expect(await readFile(path.join(root, 'spawns.log'), 'utf8')).toBe('x\nx\n')
    },
    TIMEOUT,
  )

  it(
    'a probe behind a writer is never restore-tier',
    async () => {
      await fixture(app("runtime: ['cat ../lib/out.txt 2>/dev/null || true']"))
      await writeFile(path.join(root, 'packages', 'lib', 'seed.txt'), 'A')
      await runTask('build')
      const prepared = await prepareRun({ cwd: root, tasks: ['build'], log: logger }, logger)
      try {
        expect([...probesAfterWrites(prepared.nodes, prepared.workspaceRoot)]).toEqual([
          'app#build',
        ])
        const sc = await startLocalShortCircuit({
          nodes: prepared.nodes,
          cache: prepared.cache,
          workspaceRoot: prepared.workspaceRoot,
          claimedFiles: prepared.fingerprintWatch.names,
          nestedDirsByProject: prepared.nestedDirsByProject,
          gitFilesCache: prepared.gitFilesCache,
          hashCache: prepared.hashCache,
          concurrency: 4,
        })
        expect(sc.preProbed.has('app#build')).toBe(false)
        // CONTROL: the writer's own hit is restore-tier as any leaf hit is.
        expect(sc.restoreTier.has('lib#gen')).toBe(true)
        // Its probe never ran up front: the memo holds no answer to it.
        expect(prepared.hashCache.runtime.size).toBe(0)
      } finally {
        prepared.cache.close()
      }
    },
    TIMEOUT,
  )
})

// The probe is asked again at the run's end, when git has put its pin file
// back: the build made with the other version was saved under this one's key.
it.each([
  ['there and back', ['git checkout -q main', 'git checkout -q next'], '2', 'success'],
  ['stashed and popped', ['git stash -q', 'git stash pop -q'], '3', 'success'],
  [
    'there and back, each move dated long ago',
    ['export GIT_COMMITTER_DATE=@1000000000 && git checkout -q main', 'git checkout -q next'],
    '2',
    'success',
  ],
  // The command goes on after git put the files back.
  [
    'stashed and popped early on',
    ['git stash -q', 'git stash pop -q && sleep 0.3'],
    '3',
    'success',
  ],
  [
    'there and back early on',
    ['git checkout -q main', 'git checkout -q next && sleep 2.5'],
    '2',
    'success',
  ],
  // One move ends where the run's end asks again, and the pin is the same there.
  ['moved on once', ['git checkout -q same', ':'], '2', 'cache-hit'],
])(
  'a branch switch during a build that asks a tool version: %s',
  async (_, [away, back], pin, second) => {
    await addProject(root, 'app', {
      files: { 'src/a': 'a' },
      config: `export default { tasks: { build: {
        exec: { command: 'cd ../.. && ${away} && cp pin packages/app/out && ${back}' },
        inputs: { files: ['src/**'], workspaceRuntime: ['cat pin'] },
        outputs: { files: ['out'] }, cache: true,
      } } }`,
    })
    await writeFile(path.join(root, '.gitignore'), 'out\n.vx/cache\n.vx/tmp\nnode_modules\n')
    await writeFile(path.join(root, 'pin'), '1')
    commit()
    const git = gitIn(root)
    git('branch', '-m', 'main')
    git('checkout', '-q', '-b', 'next')
    await writeFile(path.join(root, 'pin'), '2')
    commit()
    git('checkout', '-q', '-b', 'same')
    await writeFile(path.join(root, 'other'), 'x')
    commit()
    git('checkout', '-q', 'next')
    if (pin === '3') await writeFile(path.join(root, 'pin'), '3')
    expect((await runTask('build')).outcomes[0]!.status).toBe('success')
    expect((await runTask('build')).outcomes[0]!.status).toBe(second as never)
  },
  TIMEOUT,
)

// A step that ended before the build's key was taken, by a tick of the disk's clock: a
// reset has no known end, so the build was dropped in every run.
it.each([
  ['resets', 'git reset -q --hard'],
  ['stashes and pops', 'echo 3 > pin && git stash -q && git stash pop -q && git checkout -q pin'],
])(
  'a build that asks a tool version is saved behind a step that %s',
  async (_, command) => {
    await addProject(root, 'app', {
      files: { 'src/a': 'a' },
      config: `export default { tasks: {
        step: { exec: { command: 'cd ../.. && ${command} && sleep 0.01' }, inputs: { files: ['src/**'] } },
        build: { dependsOn: ['step'], exec: { command: 'cp ../../pin out' },
          inputs: { files: ['src/**'], workspaceRuntime: ['cat pin'] },
          outputs: { files: ['out'] }, cache: true } } }`,
    })
    await writeFile(path.join(root, '.gitignore'), 'out\n.vx/cache\n.vx/tmp\nnode_modules\n')
    await writeFile(path.join(root, 'pin'), '1')
    commit()
    gitIn(root)('branch', '-M', 'main')
    // Past the window in which the folders just made read as changed under the step's key.
    await Bun.sleep(2 * FILE_HASH_RACY_MS)
    const statusOf = async (): Promise<string | undefined> =>
      (await runTask('build')).outcomes.find((o) => o.node.id === 'app#build')?.status
    expect(await statusOf()).toBe('success')
    expect(await statusOf()).toBe('cache-hit')
  },
  TIMEOUT,
)

// `git stash apply` writes no ref and no log, so while a stash is out its files
// may be put back unseen.
it('files a stash holds are still away until it is popped', async () => {
  await writeFile(path.join(root, 'pin'), '1')
  commit()
  const git = gitIn(root)
  await writeFile(path.join(root, 'pin'), 'older')
  git('stash', '-q')
  const marks = new GitFilesCache()
  await marks.noteGitMarks(root)
  await writeFile(path.join(root, 'pin'), '3')
  git('stash', '-q')
  // Past the window a whole-second disk needs.
  expect(marks.awayStill(Date.now() + 5000)).toBe(true)
  git('stash', 'pop', '-q')
  expect(marks.awayStill(Date.now() + 5000)).toBe(false)
  // Another in place of the older one: as many as before.
  git('stash', 'drop', '-q')
  git('stash', '-q')
  expect(marks.awayStill(Date.now() + 5000)).toBe(true)
})
