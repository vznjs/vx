// A task with no `cache` block declares no outputs, yet it writes: `gen`
// copies a seed into `config.json`, and a same-project `build` that runs
// after it (`dependsOn`, with `tasks: []` so its key includes no upstream
// key) reads that file. Its run-start facts — the git snapshot, the index
// OIDs, the up-front key the local short-circuit took — describe the bytes
// BEFORE `gen` ran, and a key built from them replays the wrong artifact
// under a green run (turborepo#13788, item 743). Every row here failed on
// the tree before the fix.

import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { Cache, GitFilesCache } from '../src/cache/index.js'
import { localExecutor } from '../src/orchestrator/local-executor.js'
import type { TaskExecutor } from '../src/exec/index.js'
import type { TaskNode } from '../src/graph/index.js'
import type { Logger } from '../src/report/index.js'
import { prepareRun } from './helpers/orchestrator.js'
import { run } from './helpers/orchestrator.js'
import { executeTask } from '../src/orchestrator/execute-task.js'
import { forgetUndeclaredWrites } from '../src/orchestrator/task-process.js'
import { startLocalShortCircuit } from '../src/orchestrator/local-shortcircuit.js'
import { ownWriteDirs, undeclaredWriteReach } from '../src/sandbox/request.js'
import { createHashCache } from '../src/orchestrator/task-hash.js'
import { addProject, gitIn, makeWorkspace } from './helpers/workspace.js'

const TIMEOUT = 30_000

const logger = (lines: string[]): Logger => ({
  status: (line) => lines.push(line),
  taskStdout: () => {},
  taskStderr: () => {},
  taskComplete: () => {},
})

const config = (gen: string): string => `
  export default {
    tasks: {
      gen: ${gen},
      build: {
        dependsOn: ['gen'],
        exec: { command: 'mkdir -p dist && cat config.json > dist/out.txt' },
        inputs: { files: ['config.json'], tasks: [] }, outputs: { files: ['dist/**'] }, cache: true,
      },
    },
  }
`
const UNSANDBOXED = `{ exec: { command: 'cp seed.txt config.json' } }`

let root: string
let app: string

beforeEach(async () => {
  root = await makeWorkspace({ prefix: 'vx-undeclared-', edges: { app: ['lib'] } })
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

async function fixture(files: Record<string, string> = {}): Promise<void> {
  app = await addProject(root, 'app', { config: config(UNSANDBOXED), files })
  await writeFile(path.join(root, '.gitignore'), 'dist/\n.vx/cache/\n')
  const git = gitIn(root)
  git('add', '-A')
  git('commit', '-q', '-m', 'init')
}

/** Seed, run `build`, and return what it built and every status line. */
async function build(seed: string): Promise<{ out: string; status: string[] }> {
  await writeFile(path.join(app, 'seed.txt'), seed)
  const status: string[] = []
  const r = await run({ cwd: root, tasks: ['build'], log: logger(status) })
  expect(r.ok).toBe(true)
  return { out: await readFile(path.join(app, 'dist', 'out.txt'), 'utf8'), status }
}

describe('an uncached producer that writes a same-project input', () => {
  it(
    'seeds A, B, B, A build A, B, B, A: the up-front key is not taken before the producer ran',
    async () => {
      await fixture()
      const outs: string[] = []
      for (const seed of ['A', 'B', 'B', 'A']) outs.push((await build(seed)).out)
      // Before the fix the consumer was classed stable, its key taken from the
      // pre-`gen` bytes, and the fourth run replayed B.
      expect(outs).toEqual(['A', 'B', 'B', 'A'])
    },
    TIMEOUT,
  )

  it(
    'the first run keys the file the producer created, not the run-start listing without it',
    async () => {
      await fixture()
      const first = await build('A')
      expect(first.out).toBe('A')
      expect(first.status.filter((l) => l.includes('matched no files'))).toEqual([])
    },
    TIMEOUT,
  )

  it(
    'a TRACKED input the producer rewrites is keyed on its new bytes, not its index OID',
    async () => {
      // Clean at run start, so the snapshot trusts its committed OID (`X`);
      // `gen` rewrites it, and a key from that OID hit the first run's entry.
      await fixture({ 'config.json': 'X' })
      expect((await build('A')).out).toBe('A')
      gitIn(root)('checkout', '--', 'packages/app/config.json')
      expect((await build('B')).out).toBe('B')
    },
    TIMEOUT,
  )
})

describe('the run-start facts a producer can contradict, each one', () => {
  it(
    'a listed package.json: a producer that rewrites it re-keys the reader',
    async () => {
      // Core keys no package file; listed, package.json is an input like
      // any other, its index OID learned before `gen` rewrote it.
      const manifest = (v: string) => JSON.stringify({ name: 'app', version: v })
      app = await addProject(root, 'app', {
        config: `
          export default {
            tasks: {
              gen: { exec: { command: 'cp seed.json package.json' } },
              build: {
                dependsOn: ['gen'],
                exec: { command: 'mkdir -p dist && cat package.json > dist/out.txt' },
                inputs: { files: ['src/**', 'package.json'], tasks: [] },
                outputs: { files: ['dist/**'] },
                cache: true,
              },
            },
          }
        `,
        files: { 'src/a.txt': 'a' },
      })
      await writeFile(path.join(root, '.gitignore'), 'dist/\n.vx/cache/\nseed.json\n')
      gitIn(root)('add', '-A')
      gitIn(root)('commit', '-q', '-m', 'init')
      const built = async (v: string): Promise<string> => {
        await writeFile(path.join(app, 'seed.json'), manifest(v))
        const r = await run({ cwd: root, tasks: ['build'], log: logger([]) })
        expect(r.ok).toBe(true)
        gitIn(root)('checkout', '--', 'packages/app/package.json')
        return readFile(path.join(app, 'dist', 'out.txt'), 'utf8')
      }
      expect(await built('1.0.0')).toBe(manifest('1.0.0'))
      expect(await built('2.0.0')).toBe(manifest('2.0.0'))
    },
    TIMEOUT,
  )

  it(
    "the workspace partition: a workspaceFiles reader in another project sees the producer's bytes",
    async () => {
      await addProject(root, 'lib', {
        config: `export default { tasks: { gen: { exec: { command: 'cp seed.txt config.json' } } } }`,
        files: { 'config.json': 'X' },
      })
      app = await addProject(root, 'app', {
        config: `
          export default {
            tasks: {
              build: {
                dependsOn: ['^gen'],
                exec: { command: 'mkdir -p dist && cat ../lib/config.json > dist/out.txt' },
                inputs: { files: [], workspaceFiles: ['packages/lib/config.json'], tasks: [] },
                outputs: { files: ['dist/**'] },
                cache: true,
              },
            },
          }
        `,
      })
      await writeFile(path.join(root, '.gitignore'), 'dist/\n.vx/cache/\nseed.txt\n')
      gitIn(root)('add', '-A')
      gitIn(root)('commit', '-q', '-m', 'init')
      const built = async (seed: string): Promise<string> => {
        await writeFile(path.join(root, 'packages', 'lib', 'seed.txt'), seed)
        const r = await run({ cwd: root, tasks: ['build'], log: logger([]) })
        expect(r.ok).toBe(true)
        gitIn(root)('checkout', '--', 'packages/lib/config.json')
        return readFile(path.join(app, 'dist', 'out.txt'), 'utf8')
      }
      expect(await built('A')).toBe('A')
      expect(await built('B')).toBe('B')
    },
    TIMEOUT,
  )
})

describe('execute-task drops what the command may have written, and nothing else', () => {
  const OTHER = '/elsewhere/lib'

  /** Run one task through `executeTask` against pre-filled facts; return which survived. */
  async function survivors(
    config: TaskNode['config'],
    executor: TaskExecutor = localExecutor(),
    ignored?: string[],
    after?: (git: GitFilesCache, dir: string) => void,
  ): Promise<{ partitions: string[]; said?: string[] }> {
    const dir = await addProject(root, 'app', { files: { 'config.json': 'X' } })
    const said: string[] = []
    const cache = new Cache(path.join(root, '.vx', 'cache'))
    // The true digest, so a cached task's re-check before its save finds
    // its package.json unmoved and drops nothing of its own.
    const digest = await cache.memo.hashFile(path.join(dir, 'package.json'))
    const git = new GitFilesCache()
    git.setWorkspaceRoot(root)
    if (ignored !== undefined) git.setIgnored(root, ignored)
    for (const p of [dir, OTHER, root]) {
      git.set(p, ['package.json'])
      git.setOids(p, new Map([[path.join(p, 'package.json'), digest]]))
    }
    const hashCache = createHashCache()
    try {
      const n = {
        id: 'app#gen',
        projectName: 'app',
        projectDir: dir,
        taskName: 'gen',
        config,
        deps: [],
        requested: true,
      } as TaskNode
      const liveChildren = new Set<ReturnType<typeof Bun.spawn>>()
      const persistentRegistry = new Map<string, ReturnType<typeof Bun.spawn>>()
      await executeTask({
        node: n,
        upstream: [],
        run: {
          workspaceRoot: root,
          cache,
          runStartHrTimeNs: process.hrtime.bigint(),
          keyedProjects: () => new Set<string>(),
          gitFilesCache: git,
          hashCache,
          liveChildren,
          persistentRegistry,
        },
        log: logger(said),
        executor,
        nestedProjectDirs: [],
      })
      for (const child of persistentRegistry.values()) child.kill()
      after?.(git, dir)
      const name = (p: string) => (p === dir ? 'app' : p === OTHER ? 'other' : 'workspace')
      // A partition's index OIDs go with it, never outlive it.
      expect([dir, OTHER, root].filter((p) => git.oidsFor(p) !== undefined)).toEqual(
        [dir, OTHER, root].filter((p) => git.has(p)),
      )
      // What the task said rides the result, so a drop names its reason:
      // the cached control dropped both on macOS CI twice with no word of
      // which input it judged moved (M-3).
      return {
        partitions: [...git.keys()].map(name).sort(),
        ...(said.length > 0 ? { said } : {}),
      }
    } finally {
      cache.close()
    }
  }
  // Stands in for a sandboxed run: what is decided here is the grant, not the wall.
  const ranHere: TaskExecutor = {
    name: 'test/ran-here',
    execute: async () => ({ exitCode: 0, durationMs: 1, stdout: '', stderr: '', violations: [] }),
  }

  it(
    'an unsandboxed uncached task: its project and the workspace partition go, another project stays',
    async () => {
      expect(await survivors({ exec: { command: 'true' } })).toEqual({ partitions: ['other'] })
    },
    TIMEOUT,
  )

  it(
    'a failed one too: a command that failed may still have written',
    async () => {
      expect(await survivors({ exec: { command: 'false' } })).toEqual({ partitions: ['other'] })
    },
    TIMEOUT,
  )

  it(
    'a sandbox grant that leaves the project: every fact goes',
    async () => {
      const cfg = {
        exec: { command: 'true', sandbox: { allow: { read: ['.'], write: ['../lib/x'] } } },
      }
      expect(await survivors(cfg, ranHere)).toEqual({ partitions: [] })
    },
    TIMEOUT,
  )

  it(
    'control: a sandbox with no write grant, a remote executor and a cached task drop nothing',
    async () => {
      const all = { partitions: ['app', 'other', 'workspace'] }
      const sandboxed = { exec: { command: 'true', sandbox: { allow: { read: ['.'] } } } }
      expect(await survivors(sandboxed, ranHere)).toEqual(all)
      await rm(path.join(root, 'packages', 'app'), { recursive: true, force: true })
      expect(
        await survivors(
          { exec: { command: 'true' } },
          { ...ranHere, capabilities: { remote: true } },
        ),
      ).toEqual(all)
      await rm(path.join(root, 'packages', 'app'), { recursive: true, force: true })
      const cached = {
        exec: { command: 'true' },
        inputs: { files: ['package.json'] },
        outputs: { files: [] },
        cache: true,
      }
      expect(await survivors(cached, ranHere)).toEqual(all)
    },
    TIMEOUT,
  )

  it(
    'a sandbox that may write only in a folder git ignores whole drops nothing',
    async () => {
      const cfg = {
        exec: { command: 'true', sandbox: { allow: { read: ['.'], write: ['gen/'] } } },
      }
      const all = { partitions: ['app', 'other', 'workspace'] }
      expect(await survivors(cfg, ranHere, ['packages/app/gen/'])).toEqual(all)
      await rm(path.join(root, 'packages', 'app'), { recursive: true, force: true })
      // Ignored file by file, a new name there may be listed: its project goes.
      expect(await survivors(cfg, ranHere, ['packages/app/gen/a.txt'])).toEqual({
        partitions: ['other'],
      })
      await rm(path.join(root, 'packages', 'app'), { recursive: true, force: true })
      await rm(path.join(root, 'packages', 'app'), { recursive: true, force: true })
      // A grant through a link: the sandbox binds where it leads.
      const linked = {
        exec: { command: 'true', sandbox: { allow: { read: ['.'], write: ['gen/out/'] } } },
      }
      await mkdir(path.join(root, 'packages', 'app', 'gen'), { recursive: true })
      await mkdir(path.join(root, 'packages', 'app', 'src'), { recursive: true })
      await symlink('../src', path.join(root, 'packages', 'app', 'gen', 'out'))
      expect(await survivors(linked, ranHere, ['packages/app/gen/'])).toEqual({
        partitions: ['other'],
      })
      await rm(path.join(root, 'packages', 'app'), { recursive: true, force: true })
      const wider = {
        exec: { command: 'true', sandbox: { allow: { read: ['.'], write: ['gen/', 'src/'] } } },
      }
      expect(await survivors(wider, ranHere, ['packages/app/gen/'])).toEqual({
        partitions: ['other'],
      })
    },
    TIMEOUT,
  )

  it(
    'any command that may write past ignored folders may have moved the ignore rules',
    async () => {
      const cached = (write: string[]) => ({
        exec: { command: 'true', sandbox: { allow: { read: ['.'], write } } },
        inputs: { files: ['package.json'] },
        outputs: { files: [] },
        cache: true,
      })
      const kept = async (write: string[]) => {
        let held: boolean | undefined
        await survivors(cached(write), ranHere, ['packages/app/gen/'], (git, dir) => {
          held = git.writesOnlyIgnored(dir, ['gen'])
        })
        await rm(path.join(root, 'packages', 'app'), { recursive: true, force: true })
        return held
      }
      expect(await kept(['gen/'])).toBe(true)
      // Granted a folder git lists: it may have written a `.gitignore` there.
      expect(await kept(['src/'])).toBe(false)
    },
    TIMEOUT,
  )

  it('writeRoot, or an input a check found moved, drops the partition still', () => {
    const git = new GitFilesCache()
    git.setIgnored(root, ['gen/'])
    const node = (allow: object) =>
      ({
        id: 'root#gen',
        projectDir: root,
        config: { exec: { command: 'true', sandbox: { allow } } },
      }) as TaskNode
    const grant = { read: ['.'], write: ['gen/'] }
    git.set(root, ['a.txt'])
    forgetUndeclaredWrites(node(grant), git, 'project', ownWriteDirs(node(grant)))
    expect(git.has(root)).toBe(true)
    // Not the command's own reach: a moved input's OIDs go.
    forgetUndeclaredWrites(node(grant), git, 'project')
    expect(git.has(root)).toBe(false)
    git.set(root, ['a.txt'])
    const fresh = new GitFilesCache()
    fresh.setIgnored(root, ['gen/'])
    fresh.set(root, ['a.txt'])
    const rooted = node({ ...grant, writeRoot: true })
    forgetUndeclaredWrites(rooted, fresh, 'project', ownWriteDirs(rooted))
    expect(fresh.has(root)).toBe(false)
  })

  it('ownWriteDirs: only plain folders of the project, named without a link', () => {
    const node = (write: string[], writeRoot = false) =>
      ({
        id: 'app#gen',
        projectDir: path.join(root, 'app'),
        config: { exec: { command: 'true', sandbox: { allow: { write, writeRoot } } } },
      }) as unknown as TaskNode
    expect(ownWriteDirs(node(['gen/', 'out/x/']))).toEqual(['gen', 'out/x'])
    // A file-shaped grant binds its parent folder where it is absent.
    expect(ownWriteDirs(node(['gen']))).toBeUndefined()
    // Anywhere else may reach git's own ignore rules (a linked config folder).
    expect(ownWriteDirs(node(['gen/', '/elsewhere/cache/']))).toBeUndefined()
    expect(ownWriteDirs(node(['gen/', '~/.config/git/']))).toBeUndefined()
    // The sandbox binds each brace alternative and each glob's folder.
    expect(ownWriteDirs(node(['gen/{out,../src}/']))).toBeUndefined()
    expect(ownWriteDirs(node(['gen/*/']))).toBeUndefined()
    expect(ownWriteDirs(node(['gen/../src/']))).toBeUndefined()
    expect(ownWriteDirs(node(['./']))).toBeUndefined()
    expect(ownWriteDirs(node(['gen/'], true))).toBeUndefined()
    // A sandbox with no write grant writes nothing.
    expect(ownWriteDirs(node([]))).toEqual([])
  })

  it(
    'a persistent task, once ready',
    async () => {
      const cfg = { exec: { command: 'exec sleep 30', persistent: {} } }
      expect(await survivors(cfg)).toEqual({ partitions: ['other'] })
    },
    TIMEOUT,
  )
})

describe('undeclaredWriteReach — where a task may have written that nothing declares', () => {
  const ws = '/ws'
  const node = (config: Record<string, unknown>): TaskNode =>
    ({
      id: 'app#t',
      projectName: 'app',
      projectDir: '/ws/packages/app',
      config,
    }) as unknown as TaskNode
  const sandboxed = (write?: string[]) =>
    node({
      exec: {
        command: 'x',
        sandbox: { allow: write === undefined ? { read: ['.'] } : { read: ['.'], write } },
      },
    })

  it('a cached task is held to its declared outputs; a group runs nothing', () => {
    expect(
      undeclaredWriteReach(
        node({ exec: { command: 'x' }, inputs: {}, outputs: { files: [] }, cache: true }),
        ws,
      ),
    ).toBe('none')
    expect(undeclaredWriteReach(node({}), ws)).toBe('none')
  })

  it('an unsandboxed uncached task may have written anywhere in its project', () => {
    expect(undeclaredWriteReach(node({ exec: { command: 'x' } }), ws)).toBe('project')
  })

  it('a sandbox bounds it by its write grants', () => {
    expect(undeclaredWriteReach(sandboxed(), ws)).toBe('none')
    expect(undeclaredWriteReach(sandboxed([]), ws)).toBe('none')
    expect(undeclaredWriteReach(sandboxed(['dist/**']), ws)).toBe('project')
    expect(undeclaredWriteReach(sandboxed(['out.txt']), ws)).toBe('project')
    expect(undeclaredWriteReach(sandboxed(['../lib/gen/**']), ws)).toBe('workspace')
    expect(undeclaredWriteReach(sandboxed(['/ws/shared/x']), ws)).toBe('workspace')
    expect(undeclaredWriteReach(sandboxed(['../../..']), ws)).toBe('workspace')
    expect(undeclaredWriteReach(sandboxed(['~/.cache/tool/**']), ws)).toBe('none')
    expect(undeclaredWriteReach(sandboxed(['/elsewhere/**']), ws)).toBe('none')
    expect(undeclaredWriteReach(sandboxed(['/elsewhere/**', 'dist/**']), ws)).toBe('project')
  })
})

describe('the stability gate reads the reach', () => {
  /** Commit the fixture, then classify it as run() does: is `id` probed up front? */
  async function upFront(id = 'app#build'): Promise<boolean> {
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'init')
    const lines: string[] = []
    const prepared = await prepareRun(
      { cwd: root, tasks: ['build'], log: logger(lines) },
      logger(lines),
    )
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

  async function sameProject(gen: string): Promise<boolean> {
    await addProject(root, 'app', { config: config(gen), files: { 'config.json': 'X' } })
    return upFront()
  }

  /** `lib#gen` (uncached, sandboxed, writing `write`) upstream of `app#build`, which reads its own `**`. */
  async function crossProject(write: string): Promise<boolean> {
    await addProject(root, 'lib', {
      config: `
        export default {
          tasks: {
            gen: { exec: { command: 'true', sandbox: { allow: { read: ['.'], write: ['${write}'] } } } },
          },
        }
      `,
    })
    await addProject(root, 'app', {
      config: `
        export default {
          tasks: {
            build: {
              dependsOn: ['^gen'],
              exec: { command: 'true' },
              inputs: { files: ['**'] }, outputs: { files: [] }, cache: true,
            },
          },
        }
      `,
    })
    return upFront()
  }

  it(
    'an unsandboxed uncached producer makes its same-project reader unstable',
    async () => {
      expect(await sameProject(UNSANDBOXED)).toBe(false)
    },
    TIMEOUT,
  )

  it(
    'control: a sandboxed one with no write grant leaves the reader stable',
    async () => {
      expect(
        await sameProject(`{ exec: { command: 'true', sandbox: { allow: { read: ['.'] } } } }`),
      ).toBe(true)
    },
    TIMEOUT,
  )

  it(
    "a grant that leaves the producer's project makes a reader in another project unstable",
    async () => {
      expect(await crossProject('../app/gen/**')).toBe(false)
    },
    TIMEOUT,
  )

  /** `app#build` (declared `dist/**`, reading `config.json`) after `chain` in its own project. */
  async function throughChain(
    tasks: string,
    buildDeps: string,
    buildInputs = '',
  ): Promise<boolean> {
    await addProject(root, 'app', {
      config: `
        export default {
          tasks: {
            ${tasks}
            build: {
              dependsOn: ${buildDeps},
              exec: { command: 'true' },
              inputs: { files: ['config.json']${buildInputs} }, outputs: { files: ['dist/**'] }, cache: true,
            },
          },
        }
      `,
      files: { 'config.json': 'X' },
    })
    return upFront()
  }
  // Runs nothing and may write nothing: it passes its upstream's reach on
  // without being unstable itself, so the reader's answer is the reach's.
  const QUIET = `{ exec: { command: 'true', sandbox: { allow: { read: ['.'] } } } }`

  it(
    'an undeclared writer reached through a quiet task still makes the reader unstable',
    async () => {
      expect(
        await throughChain(
          `gen: { exec: { command: 'cp seed.txt config.json' } },
           mid: { dependsOn: ['gen'], ...${QUIET} },`,
          "['mid']",
        ),
      ).toBe(false)
    },
    TIMEOUT,
  )

  it(
    'a cached rewriter two quiet tasks up still makes an unfolding reader unstable',
    async () => {
      expect(
        await throughChain(
          `fmt: { exec: { command: 'true' }, inputs: { files: ['**', '!dist/**'] }, outputs: { files: [] }, cache: true },
           mid: { dependsOn: ['fmt'], ...${QUIET} },
           mid2: { dependsOn: ['mid'], ...${QUIET} },`,
          "['mid2']",
          ', tasks: []',
        ),
      ).toBe(false)
    },
    TIMEOUT,
  )

  it(
    'a cached rewriter writing outside its project, a quiet task up, makes an unfolding reader unstable',
    async () => {
      await addProject(root, 'other', { config: 'export default { tasks: {} }' })
      expect(
        await throughChain(
          `fmt: {
             exec: { command: 'true', sandbox: { allow: { read: ['.'], write: ['../other/**'] } } },
             inputs: { files: ['**', '!dist/**'] }, outputs: { files: [] }, cache: true,
           },
           mid: { dependsOn: ['fmt'], ...${QUIET} },`,
          "['mid']",
          ', tasks: []',
        ),
      ).toBe(false)
    },
    TIMEOUT,
  )

  it(
    'control: the quiet chain alone leaves the reader stable',
    async () => {
      expect(
        await throughChain(
          `mid: ${QUIET},
           mid2: { dependsOn: ['mid'], ...${QUIET} },`,
          "['mid2']",
          ', tasks: []',
        ),
      ).toBe(true)
    },
    TIMEOUT,
  )

  it(
    'an uncached task is never probed up front, stable or not',
    async () => {
      await addProject(root, 'app', {
        config: `export default { tasks: { build: { dependsOn: ['mid'], exec: { command: 'true' } }, mid: ${QUIET} } }`,
      })
      expect(await upFront('app#mid')).toBe(false)
    },
    TIMEOUT,
  )

  it(
    "control: a grant inside the producer's own project leaves another project's reader stable",
    async () => {
      expect(await crossProject('gen/**')).toBe(true)
    },
    TIMEOUT,
  )
})
