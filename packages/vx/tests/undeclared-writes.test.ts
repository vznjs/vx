// A task with no `cache` block declares no outputs, yet it writes: `gen`
// copies a seed into `config.json`, and a same-project `build` that runs
// after it (`dependsOn`, with `tasks: []` so its key includes no upstream
// key) reads that file. Its run-start facts — the git snapshot, the index
// OIDs, the up-front key the local short-circuit took — describe the bytes
// BEFORE `gen` ran, and a key built from them replays the wrong artifact
// under a green run (turborepo#13788, item 743). Every row here failed on
// the tree before the fix.

import * as fs from 'node:fs'
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { Cache, GitFilesCache, resolveInputs } from '../src/cache/index.js'
import { populateGitFilesCache } from '../src/cache/git-inputs.js'
import { localExecutor } from '../src/orchestrator/local-executor.js'
import type { TaskExecutor } from '../src/exec/index.js'
import type { TaskNode } from '../src/graph/index.js'
import type { Logger } from '../src/report/index.js'
import { prepareRun } from './helpers/orchestrator.js'
import { run } from './helpers/orchestrator.js'
import { executeTask } from '../src/orchestrator/execute-task.js'
import { startLocalShortCircuit } from '../src/orchestrator/local-shortcircuit.js'
import { undeclaredWriteReach } from '../src/sandbox/index.js'
import { relPosix } from '../src/util/index.js'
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

// Kept while nothing under a declaration's own folders moved, the listing of
// the whole repository is not taken again after each uncached command.
describe('the workspace listing after an uncached command in one project', () => {
  const said = (cache: GitFilesCache, ...heads: string[]) =>
    cache.snapshotFor(root, [], undefined, heads)?.filter((f) => heads.some((h) => f.startsWith(h)))

  it('stands for root files no write reached, and for no others', async () => {
    const dir = await addProject(root, 'app', { files: { 'a.txt': 'a' } })
    await Bun.write(path.join(root, 'base.json'), '{}')
    await Bun.write(path.join(root, 'shared', 'deep', 'x.json'), '{}')
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.env\n')
    await writeFile(path.join(root, '.env'), 'A=1')
    await symlink('packages/app', path.join(root, 'link'))
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'init')
    await Bun.sleep(80)
    const fresh = async (): Promise<GitFilesCache> => {
      const cache = new GitFilesCache()
      await populateGitFilesCache(root, [dir], cache, true)
      cache.invalidateWorkspacePartition(dir)
      return cache
    }
    let cache = await fresh()
    expect(cache.oidsFor(root)).toBeUndefined()
    for (const head of ['base.json', 'shared', 'shared/deep', '.env', 'absent.json'])
      expect(said(cache, head), head).toBeDefined()
    expect(said(cache, 'shared')).toEqual(['shared/deep/x.json'])
    for (const head of ['packages', 'packages/app', 'packages/app/a.txt', 'link/a.txt'])
      expect(said(cache, 'base.json', head), head).toBeUndefined()
    expect(cache.snapshotFor(root, [])).toBeUndefined()
    // An edit is each file's own to say, not the listing's.
    await writeFile(path.join(root, 'base.json'), '{"a":1}')
    cache = await fresh()
    await writeFile(path.join(root, 'base.json'), '{"a":2}')
    expect(said(cache, 'base.json')).toEqual(['base.json'])
    // What a later command added is not in it.
    await writeFile(path.join(root, 'absent.json'), '{}')
    await writeFile(path.join(root, 'shared', 'deep', 'y.json'), '{}')
    cache.invalidateWorkspacePartition(dir)
    for (const head of ['absent.json', 'shared', 'shared/deep'])
      expect(said(cache, head), head).toBeUndefined()
    expect(said(cache, 'base.json')).toBeDefined()
  })

  it('takes again only the projects written in, for a declaration that reaches them', async () => {
    const projects = ['app', 'lib', 'lib/nested', 'web']
    const at = (rel: string): string => path.join(root, 'packages', rel)
    for (const p of projects) {
      await Bun.write(at(`${p}/package.json`), JSON.stringify({ name: p }))
      await Bun.write(at(`${p}/a.conf`), p)
    }
    await Bun.write(path.join(root, 'shared', 'b.conf'), 'b')
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n*.log\n')
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'init')
    await Bun.sleep(150)
    const cache = new GitFilesCache()
    await populateGitFilesCache(root, projects.map(at), cache, true)
    const spawns = spyOn(Bun, 'spawnSync')
    const listed = async (glob = '**/*.conf'): Promise<{ files: string[]; by: string[] }> => {
      spawns.mockClear()
      const { files } = await resolveInputs({
        projectDir: at('web'),
        workspaceRoot: root,
        envSource: {},
        inputs: { files: [], workspaceFiles: [glob] },
        ownOutputs: [],
        nestedProjectDirs: [],
        gitFilesCache: cache,
      })
      const by = (spawns.mock.calls as unknown as [{ cmd: string[]; cwd: string }][])
        .filter(([o]) => o.cmd.includes('ls-files'))
        .map(([o]) => relPosix(root, o.cwd))
      return { files: files.map((f) => relPosix(root, f)).sort(), by }
    }
    const ran = (p: string): void => {
      cache.delete(at(p))
      cache.invalidateWorkspacePartition(at(p))
    }
    const all = [...projects.map((p) => `packages/${p}/a.conf`), 'shared/b.conf'].sort()
    try {
      expect(await listed()).toEqual({ files: all, by: [] })
      // Nothing came or went there: no git at all.
      ran('app')
      ran('lib')
      expect(await listed()).toEqual({ files: all, by: [] })
      // One written, one gone, and one in a project below.
      await writeFile(at('lib/new.conf'), 'n')
      await writeFile(at('lib/nested/new.conf'), 'n')
      await rm(at('app/a.conf'))
      // Its folder's change is older than the listing, not of one moment with it.
      await Bun.sleep(150)
      ran('lib')
      ran('app')
      const now = [...all, 'packages/lib/new.conf', 'packages/lib/nested/new.conf']
        .filter((f) => f !== 'packages/app/a.conf')
        .sort()
      expect(await listed()).toEqual({ files: now, by: ['packages/lib', 'packages/app'] })
      expect(await listed('packages/*/*.conf')).toEqual({
        files: now.filter((f) => /^packages\/[^/]*\/[^/]*$/.test(f)),
        by: [],
      })
      // A cached task below `lib` wrote after `lib` was listed again.
      ran('lib')
      await writeFile(at('lib/nested/saved.conf'), 's')
      cache.markOutputsChanged(at('lib/nested'), ['saved.conf'])
      now.push('packages/lib/nested/saved.conf')
      expect(await listed()).toEqual({ files: now.sort(), by: ['packages/lib'] })
      // Within the project itself, just written in.
      await writeFile(at('lib/nested/last.conf'), 'l')
      ran('lib')
      now.push('packages/lib/nested/last.conf')
      expect(await listed('packages/lib/nested/*.conf')).toEqual({
        files: now.filter((f) => f.startsWith('packages/lib/nested/')).sort(),
        by: ['packages/lib'],
      })
      // Outside every project, a folder that took a name: listed whole, whoever wrote it.
      await writeFile(path.join(root, 'shared', 'c.conf'), 'c')
      ran('app')
      expect(await listed('shared/*.conf')).toEqual({
        files: ['shared/b.conf', 'shared/c.conf'],
        by: [''],
      })
      await Bun.sleep(150)
      await writeFile(path.join(root, 'top.conf'), 't')
      ran('app')
      expect(await listed()).toEqual({
        files: [...now, 'shared/c.conf', 'top.conf'].sort(),
        by: [''],
      })
      now.push('shared/c.conf', 'top.conf')
      // Into a folder git knew nothing of.
      await mkdir(path.join(root, 'shared', 'empty'))
      await Bun.sleep(150)
      ran('app')
      expect(await listed()).toEqual({ files: now.sort(), by: [''] })
      await Bun.sleep(150)
      ran('app')
      expect(await listed()).toEqual({ files: now, by: [] })
      await writeFile(path.join(root, 'shared', 'empty', 'd.conf'), 'd')
      ran('app')
      now.push('shared/empty/d.conf')
      expect(await listed()).toEqual({ files: now.sort(), by: [''] })
      // Rules edited in place move no folder.
      await Bun.sleep(150)
      await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n*.log\ntop.conf\n')
      ran('app')
      now.splice(now.indexOf('top.conf'), 1)
      expect(await listed()).toEqual({ files: now, by: [''] })
      // Git cannot run in a project that is gone.
      await Bun.sleep(150)
      await rm(at('app'), { recursive: true })
      ran('app')
      expect(await listed()).toEqual({ files: now, by: [''] })
    } finally {
      spawns.mockRestore()
    }
  })

  it('runs a declaration over the names once, and reads each file it takes again', async () => {
    const at = (rel: string): string => path.join(root, 'packages', rel)
    for (const p of ['app', 'lib']) await Bun.write(at(`${p}/package.json`), p)
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'init')
    const cache = new GitFilesCache()
    await populateGitFilesCache(root, [at('app'), at('lib')], cache, true)
    let asked = 0
    const takes = (rel: string): boolean => {
      asked++
      return rel.endsWith('/package.json')
    }
    const digest = (): string | undefined => {
      cache.invalidateWorkspacePartition(at('app'))
      return cache.declarationDigest(root, cache.get(root)!, 'k', takes)
    }
    await Bun.sleep(150)
    const before = digest()
    expect(before).toBeDefined()
    const once = asked
    expect(once).toBeGreaterThan(1)
    expect(digest()).toBe(before)
    // Before the fix: every name again after each uncached command.
    expect(asked).toBe(once)
    // Written by a command of another project.
    await Bun.write(at('lib/package.json'), 'edited')
    await Bun.sleep(150)
    expect(digest()).not.toBe(before)
    expect(asked).toBe(once)
  })

  it('asks of a file it does not name whether it is a link only where a command may have written', async () => {
    const at = (rel: string): string => path.join(root, 'packages', rel)
    for (const p of ['app', 'lib']) {
      await Bun.write(at(`${p}/package.json`), JSON.stringify({ name: p }))
      await Bun.write(at(`${p}/src/x`), p)
    }
    await Bun.write(path.join(root, 'shared', 'y'), 'y')
    await mkdir(path.join(root, 'real'))
    await Bun.write(path.join(root, 'real', 'a.conf'), 'a')
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'init')
    // A folder changed right before the listing has git list all again.
    await Bun.sleep(150)
    const cache = new GitFilesCache()
    await populateGitFilesCache(root, [at('app'), at('lib')], cache, true)
    let stats = spyOn(fs, 'lstatSync')
    const listed = async (): Promise<{ files: string[]; asked: string[] }> => {
      stats.mockClear()
      const { files } = await resolveInputs({
        projectDir: at('lib'),
        workspaceRoot: root,
        envSource: {},
        inputs: { files: [], workspaceFiles: ['**/*.conf'] },
        ownOutputs: [],
        nestedProjectDirs: [],
        gitFilesCache: cache,
      })
      const asked = new Set(stats.mock.calls.map(([p]) => relPosix(root, String(p))))
      return {
        files: files.map((f) => relPosix(root, f)),
        asked: [...asked].filter((f) => /\/[xy]$/.test(f)).sort(),
      }
    }
    const ran = (p: string): void => {
      cache.delete(at(p))
      cache.invalidateWorkspacePartition(at(p))
    }
    const link = async (p: string): Promise<void> => {
      await rm(at(`${p}/src/x`))
      await symlink(path.join(root, 'real'), at(`${p}/src/x`))
    }
    try {
      const files = ['real/a.conf']
      expect(await listed()).toEqual({ files, asked: [] })
      ran('app')
      expect(await listed()).toEqual({
        files,
        asked: ['packages/app/src/x', 'packages/lib/src/x', 'shared/y'],
      })
      // Before the fix: every file, after each command.
      ran('app')
      expect(await listed()).toEqual({ files, asked: ['packages/app/src/x', 'shared/y'] })
      await link('app')
      ran('app')
      expect((await listed()).files).toEqual(['packages/app/src/x', 'real/a.conf'])
      // A cached task's save, of a project no uncached command ran in: it does not declare the link.
      await link('lib')
      cache.markOutputsChanged(at('lib'), ['dist/o'])
      ran('app')
      expect((await listed()).files).toEqual([
        'packages/app/src/x',
        'packages/lib/src/x',
        'real/a.conf',
      ])
      // One that cannot be looked at is no input, and stops no key.
      ran('app')
      stats.mockRestore()
      const lstat = fs.lstatSync
      stats = spyOn(fs, 'lstatSync')
      stats.mockImplementation(((p: string, o?: fs.StatSyncOptions) => {
        if (p.endsWith('/shared/y')) throw Object.assign(new Error('ELOOP'), { code: 'ELOOP' })
        return lstat(p, o)
      }) as typeof fs.lstatSync)
      expect((await listed()).files).toEqual([
        'packages/app/src/x',
        'packages/lib/src/x',
        'real/a.conf',
      ])
    } finally {
      stats.mockRestore()
    }
  })
})

describe('execute-task drops what the command may have written, and nothing else', () => {
  const OTHER = '/elsewhere/lib'

  /** Run one task through `executeTask` against pre-filled facts; return which survived. */
  async function survivors(
    config: TaskNode['config'],
    executor: TaskExecutor = localExecutor(),
  ): Promise<{ partitions: string[]; said?: string[] }> {
    const dir = await addProject(root, 'app', { files: { 'config.json': 'X' } })
    const said: string[] = []
    const cache = new Cache(path.join(root, '.vx', 'cache'))
    // The true digest, so a cached task's re-check before its save finds
    // its package.json unmoved and drops nothing of its own.
    const digest = await cache.memo.hashFile(path.join(dir, 'package.json'))
    const git = new GitFilesCache()
    git.setWorkspaceRoot(root)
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
          runStartedAtMs: Date.now(),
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
      const name = (p: string) => (p === dir ? 'app' : p === OTHER ? 'other' : 'workspace')
      // What each still says of files in the project the command ran in.
      const kept = [dir, OTHER, root].filter(
        (p) => git.snapshotFor(p, [], undefined, ['packages/app/x']) !== undefined,
      )
      // A partition's index OIDs go with it, never outlive it.
      expect([dir, OTHER, root].filter((p) => git.oidsFor(p) !== undefined)).toEqual(kept)
      // What the task said rides the result, so a drop names its reason:
      // the cached control dropped both on macOS CI twice with no word of
      // which input it judged moved (M-3).
      return {
        partitions: kept.map(name).sort(),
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

  // Every package lies in the root project's folder: a root generator
  // granted `packages/app/src/` replayed the app's old build (2026-12-22).
  it('a grant into a project inside its own folder reaches past the project', () => {
    const root = (write: string[]) =>
      ({ ...sandboxed(write), projectDir: ws }) as unknown as TaskNode
    const inside = ['/ws/packages/app', '/ws/packages/lib']
    expect(undeclaredWriteReach(root(['packages/app/src/']), ws, inside)).toBe('workspace')
    expect(undeclaredWriteReach(root(['packages/app/']), ws, inside)).toBe('workspace')
    expect(undeclaredWriteReach(root(['packages/*/gen/']), ws, inside)).toBe('workspace')
    // Its own folder, and one above a project, which the walls keep out.
    for (const own of ['dist/', 'packages/', './', './**'])
      expect(undeclaredWriteReach(root([own]), ws, inside)).toBe('project')
    const nested = ['/ws/packages/app/examples/one']
    expect(undeclaredWriteReach(sandboxed(['examples/one/gen/']), ws, nested)).toBe('workspace')
    expect(undeclaredWriteReach(sandboxed(['dist/']), ws, nested)).toBe('project')
  })

  it('a cached task is held to its declared outputs; a group runs nothing', () => {
    expect(
      undeclaredWriteReach(
        node({ exec: { command: 'x' }, inputs: {}, outputs: { files: [] }, cache: true }),
        ws,
        [],
      ),
    ).toBe('none')
    expect(undeclaredWriteReach(node({}), ws, [])).toBe('none')
  })

  it('an unsandboxed uncached task may have written anywhere in its project', () => {
    expect(undeclaredWriteReach(node({ exec: { command: 'x' } }), ws, [])).toBe('project')
  })

  it('a sandbox bounds it by its write grants', () => {
    expect(undeclaredWriteReach(sandboxed(), ws, [])).toBe('none')
    expect(undeclaredWriteReach(sandboxed([]), ws, [])).toBe('none')
    expect(undeclaredWriteReach(sandboxed(['dist/**']), ws, [])).toBe('project')
    expect(undeclaredWriteReach(sandboxed(['out.txt']), ws, [])).toBe('project')
    expect(undeclaredWriteReach(sandboxed(['../lib/gen/**']), ws, [])).toBe('workspace')
    expect(undeclaredWriteReach(sandboxed(['/ws/shared/x']), ws, [])).toBe('workspace')
    expect(undeclaredWriteReach(sandboxed(['../../..']), ws, [])).toBe('workspace')
    expect(undeclaredWriteReach(sandboxed(['~/.cache/tool/**']), ws, [])).toBe('none')
    expect(undeclaredWriteReach(sandboxed(['/elsewhere/**']), ws, [])).toBe('none')
    expect(undeclaredWriteReach(sandboxed(['/elsewhere/**', 'dist/**']), ws, [])).toBe('project')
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
