// The addition shape of docs/design/overlapping-outputs-2026-09.md, end to
// end (item 588): `build` fills `dist`, `individual` depends on it and adds
// `dist/individual` (twenty's twenty-ui; storybook's sandbox/build is the
// same shape). Before 588 the pair was refused at graph build, and since
// X-53 `vx lock` refuses it again unless the workspace sets `rules: {
// exclusiveOutputs: false }`, which every fixture here does (`additive`). Every row
// compares the tree under `dist` byte for byte with a COLD run of the same
// sources in a fresh workspace, which is the design note's acceptance:
// whatever the cache did, the tree is what the two commands produce.
import { readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { cpSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { addProject, gitInitCommit, makeWorkspace } from './helpers/workspace.js'
import type { Logger } from '../src/report/index.js'
import { planRun as planFromLock } from '../src/orchestrator/index.js'
import { lock, prepareRun, run } from './helpers/orchestrator.js'
import { workspaceWith, writeLocalWorkspace } from './helpers/local-workspace.js'
import { pluginSource } from './helpers/plugin.js'
import { startLocalShortCircuit } from '../src/orchestrator/local-shortcircuit.js'
import { indexDb, Cache } from '../src/cache/index.js'
import { OUTPUT_DIRS_RACY_MS } from '../src/memo/output-index.js'

const silent = new Proxy({}, { get: () => () => undefined }) as Logger

/** A fixture workspace whose `.vx/workspace.mjs` turns `exclusiveOutputs` off. */
async function additive(opts: { prefix: string }): Promise<string> {
  const root = await makeWorkspace(opts)
  await Bun.write(
    path.join(root, '.vx/workspace.mjs'),
    workspaceWith('run: { rules: { exclusiveOutputs: false } }'),
  )
  return root
}
const TIMEOUT = 30_000

// Two shapes of the same pair. SUBDIRECTORY (twenty): the dependant
// declares `dist/individual`, so its own glob never selects the upstream's
// files and only the upstream's current-check has to ignore the addition.
// SAME TREE (strapi's `build` / `build:types`, both on `dist/**`): the
// dependant's glob selects the upstream's files too, so its artifact must
// be narrowed to what its run added, and its hit must clean by rows.
const SHAPES = { subdirectory: "['dist/individual']", 'same tree': "['dist']" } as const
const configFor = (dependantOutputs: string): string => `
  export default {
    tasks: {
      build: {
        exec: { command: 'mkdir -p dist && cp src/a.txt dist/a.txt && cp src/a.txt dist/a2.txt' },
        inputs: { files: ['src/**'] }, outputs: { files: ['dist'] }, cache: true,
      },
      individual: {
        dependsOn: ['build'],
        exec: { command: 'mkdir -p dist/individual && cp srcb/b.txt dist/individual/b.txt' },
        // Detached from build's key (inputs.tasks: []) so it can HIT while
        // build misses — the arrangement the note names as the hazard.
        inputs: { files: ['srcb/**'], tasks: [] }, outputs: { files: ${dependantOutputs} }, cache: true,
      },
      noop: {
        // Third in the chain, as strapi's build → build:code → build:types:
        // an overlap with individual too, ordered by this edge.
        dependsOn: ['individual'],
        exec: { command: 'mkdir -p dist && echo n > dist/noop' },
        inputs: { files: ['srcb/**'], tasks: [] }, outputs: { files: ['dist/noop'] }, cache: true,
      },
    },
  }
`
const TASKS = ['build', 'individual', 'noop']

interface Ws {
  root: string
  app: string
}

async function workspace(a: string, b: string, config: string): Promise<Ws> {
  const root = await additive({ prefix: 'vx-ovl-' })
  const app = await addProject(root, 'app', { files: { 'src/a.txt': a, 'srcb/b.txt': b }, config })
  return { root, app }
}

/** Every file under dist with its bytes, sorted — the whole observable tree. */
function tree(app: string): Array<[string, string]> {
  const out: Array<[string, string]> = []
  const walk = (dir: string): void => {
    for (const e of readdirSync(dir).sort()) {
      const p = path.join(dir, e)
      if (statSync(p).isDirectory()) walk(p)
      else
        out.push([
          path.relative(app, p).split(path.sep).join('/'),
          require('node:fs').readFileSync(p, 'utf8'),
        ])
    }
  }
  try {
    walk(path.join(app, 'dist'))
  } catch {
    // no dist
  }
  return out
}

/** The tree a cold run of both commands produces for these sources. */
async function coldTree(a: string, b: string, config: string): Promise<Array<[string, string]>> {
  const ws = await workspace(a, b, config)
  try {
    const r = await run({ cwd: ws.root, tasks: TASKS, log: silent })
    expect(r.ok).toBe(true)
    return tree(ws.app)
  } finally {
    await rm(ws.root, { recursive: true, force: true })
  }
}

const statusOf = (r: Awaited<ReturnType<typeof run>>): Record<string, string> =>
  Object.fromEntries(
    r.outcomes.map((o) => [o.node.taskName, o.status + (o.cache?.restored ? '+restored' : '')]),
  )

describe('overlapping outputs under the default rules', () => {
  it(
    '`vx lock` refuses the edge-ordered pair; a run never checks it (X-53)',
    async () => {
      const root = await makeWorkspace({ prefix: 'vx-ovl-rule-' })
      try {
        await addProject(root, 'app', {
          files: { 'src/a.txt': 'A1', 'srcb/b.txt': 'B1' },
          config: configFor(SHAPES.subdirectory),
        })
        const refused = Bun.spawnSync({
          cmd: [process.execPath, path.join(import.meta.dir, '..', 'src', 'bin.ts'), 'lock'],
          cwd: root,
          stderr: 'pipe',
        })
        expect(refused.exitCode).toBe(1)
        expect(refused.stderr.toString()).toMatch(
          /^✗ vx lock  lock not written\n\n  app#build and app#individual both write .*\n\n  fix .* run\.rules\.exclusiveOutputs: false/s,
        )
        // The rules are the lock's to check: a lock written while the rule
        // was off still plans the pair once the rule is back on.
        await Bun.write(
          path.join(root, '.vx/workspace.mjs'),
          workspaceWith('run: { rules: { exclusiveOutputs: false } }'),
        )
        await lock(root)
        await writeLocalWorkspace(root)
        const plan = await planFromLock({ cwd: root, tasks: TASKS, log: silent })
        expect(plan.tasks.map((t) => t.node.id).sort()).toEqual([
          'app#build',
          'app#individual',
          'app#noop',
        ])
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )
})

describe.each(Object.entries(SHAPES))('overlapping outputs, addition shape: %s', (_shape, outs) => {
  const config = configFor(outs)
  let ws: Ws
  beforeEach(async () => {
    ws = await workspace('A1', 'B1', config)
  })
  afterEach(async () => {
    await rm(ws.root, { recursive: true, force: true })
  })

  it(
    'both miss, then both hit up-to-date: the tree is the cold tree, twice',
    async () => {
      const cold = await run({ cwd: ws.root, tasks: TASKS, log: silent })
      expect(statusOf(cold)).toEqual({ build: 'success', individual: 'success', noop: 'success' })
      expect(tree(ws.app)).toEqual(await coldTree('A1', 'B1', config))
      const warm = await run({ cwd: ws.root, tasks: TASKS, log: silent })
      // Neither restores: build's current-check ignores what individual
      // declares it adds, and individual's checks only its own rows, as
      // noop's does.
      expect(statusOf(warm)).toEqual({
        build: 'cache-hit',
        individual: 'cache-hit',
        noop: 'cache-hit',
      })
      expect(tree(ws.app)).toEqual(await coldTree('A1', 'B1', config))
    },
    TIMEOUT,
  )

  it(
    'upstream MISS + dependant HIT: build re-runs and wipes dist, individual restores its own rows after',
    async () => {
      await run({ cwd: ws.root, tasks: TASKS, log: silent })
      await writeFile(path.join(ws.app, 'src', 'a.txt'), 'A2')
      const r = await run({ cwd: ws.root, tasks: TASKS, log: silent })
      expect(statusOf(r)).toEqual({
        build: 'success',
        individual: 'cache-hit+restored',
        // Its file went with the upstream's clean, or the restore beside it.
        noop: 'cache-hit+restored',
      })
      // The sharp claim: individual's artifact holds ONLY dist/individual.
      // Had it captured dist/a.txt at save time (the glob walk), this
      // restore would bring A1 back over build's fresh A2.
      expect(tree(ws.app)).toEqual(await coldTree('A2', 'B1', config))
    },
    TIMEOUT,
  )

  it(
    'upstream HIT + dependant MISS: build stays up-to-date, individual re-runs beside it',
    async () => {
      await run({ cwd: ws.root, tasks: TASKS, log: silent })
      await writeFile(path.join(ws.app, 'srcb', 'b.txt'), 'B2')
      const r = await run({ cwd: ws.root, tasks: TASKS, log: silent })
      expect(statusOf(r)).toEqual({ build: 'cache-hit', individual: 'success', noop: 'success' })
      expect(tree(ws.app)).toEqual(await coldTree('A1', 'B2', config))
    },
    TIMEOUT,
  )

  it(
    'a third task in the chain hits beside a restore and leaves the upstream tree alone',
    async () => {
      await run({ cwd: ws.root, tasks: TASKS, log: silent })
      await writeFile(path.join(ws.app, 'srcb', 'b.txt'), 'B2')
      await run({ cwd: ws.root, tasks: TASKS, log: silent })
      await writeFile(path.join(ws.app, 'srcb', 'b.txt'), 'B1')
      // noop hits its first entry again; individual hits its first entry
      // and restores b.txt=B1 over B2; build untouched.
      const r = await run({ cwd: ws.root, tasks: TASKS, log: silent })
      expect(statusOf(r)).toEqual({
        build: 'cache-hit',
        individual: 'cache-hit+restored',
        // Its file went with the upstream's clean, or the restore beside it.
        noop: 'cache-hit+restored',
      })
      expect(tree(ws.app)).toEqual(await coldTree('A1', 'B1', config))
    },
    TIMEOUT,
  )

  it(
    'the dependant is never restore-tier: it restores only after its upstream is on disk',
    async () => {
      await run({ cwd: ws.root, tasks: TASKS, log: silent })
      const prepared = await prepareRun({ cwd: ws.root, tasks: TASKS, log: silent }, silent)
      try {
        // `localOnly`: the classify a run with a remote declared makes.
        for (const localOnly of [false, true]) {
          const sc = await startLocalShortCircuit({
            nodes: prepared.nodes,
            cache: prepared.cache,
            localOnly,
            workspaceRoot: prepared.workspaceRoot,
            claimedFiles: prepared.fingerprintWatch.names,
            nestedDirsByProject: prepared.nestedDirsByProject,
            gitFilesCache: prepared.gitFilesCache,
            hashCache: prepared.hashCache,
            concurrency: 4,
          })
          expect(sc.restoreTier.has('app#individual')).toBe(false)
          expect(sc.restoreTier.has('app#noop')).toBe(false)
          // CONTROL: the upstream's own hit is restore-tier as any leaf hit is.
          expect(sc.restoreTier.has('app#build')).toBe(true)
        }
      } finally {
        prepared.cache.close()
      }
    },
    TIMEOUT,
  )
})

// The same shape anchored at the WORKSPACE ROOT: `outputs.workspaceFiles`
// overlap the same way (task-graph.ts `collide` runs per field), and the
// hit's current-check has a second filter for the root-anchored half
// (`expectedWsRels.has(rel) || !isAddition(rel)`) that nothing above
// reached (item 638).
describe('overlapping outputs, addition shape at the workspace root', () => {
  const config = `
    export default {
      tasks: {
        build: {
          exec: { command: 'mkdir -p ../../gen && cp src/a.txt ../../gen/a.txt' },
          inputs: { files: ['src/**'] }, outputs: { files: [], workspaceFiles: ['gen'] }, cache: true,
        },
        individual: {
          dependsOn: ['build'],
          exec: { command: 'mkdir -p ../../gen/individual && cp srcb/b.txt ../../gen/individual/b.txt' },
          inputs: { files: ['srcb/**'], tasks: [] },
          outputs: { files: [], workspaceFiles: ['gen/individual'] },
          cache: true,
        },
      },
    }
  `
  let ws: Ws
  beforeEach(async () => {
    ws = await workspace('A1', 'B1', config)
  })
  afterEach(async () => {
    await rm(ws.root, { recursive: true, force: true })
  })

  it(
    "both hit up-to-date: build's current-check ignores what individual adds under gen/",
    async () => {
      const cold = await run({ cwd: ws.root, tasks: ['build', 'individual'], log: silent })
      expect(statusOf(cold)).toEqual({ build: 'success', individual: 'success' })
      const warm = await run({ cwd: ws.root, tasks: ['build', 'individual'], log: silent })
      // Without the root-anchored addition filter, build's glob walk finds
      // gen/individual/b.txt, the sets mismatch and build restores — wiping
      // individual's file until individual restores it again.
      expect(statusOf(warm)).toEqual({ build: 'cache-hit', individual: 'cache-hit' })
      expect(readFileSync(path.join(ws.root, 'gen', 'a.txt'), 'utf8')).toBe('A1')
      expect(readFileSync(path.join(ws.root, 'gen', 'individual', 'b.txt'), 'utf8')).toBe('B1')
    },
    TIMEOUT,
  )
})

// SAME TREE at the root (A-43): the dependant declares `gen` too and reads
// what build wrote there. Its miss cleaned `gen` by glob before it ran,
// taking build's `gen/a.txt`, so its read failed; only the project-output
// half of an addition was stamped instead of cleaned.
describe('overlapping outputs, same tree at the workspace root', () => {
  const config = `
    export default {
      tasks: {
        build: {
          exec: { command: 'mkdir -p ../../gen && cp src/a.txt ../../gen/a.txt' },
          inputs: { files: ['src/**'] }, outputs: { files: [], workspaceFiles: ['gen'] }, cache: true,
        },
        individual: {
          dependsOn: ['build'],
          exec: { command: 'cp ../../gen/a.txt ../../gen/b.txt && cat srcb/b.txt >> ../../gen/b.txt' },
          inputs: { files: ['srcb/**'], tasks: [] },
          outputs: { files: [], workspaceFiles: ['gen'] },
          cache: true,
        },
      },
    }
  `
  let ws: Ws
  beforeEach(async () => {
    ws = await workspace('A1', 'B1', config)
  })
  afterEach(async () => {
    await rm(ws.root, { recursive: true, force: true })
  })

  it(
    "the dependant's miss keeps build's files, and its entry holds only its own",
    async () => {
      const cold = await run({ cwd: ws.root, tasks: ['build', 'individual'], log: silent })
      expect(statusOf(cold)).toEqual({ build: 'success', individual: 'success' })
      const gen = (f: string): string => readFileSync(path.join(ws.root, 'gen', f), 'utf8')
      expect([gen('a.txt'), gen('b.txt')]).toEqual(['A1', 'A1B1'])
      const hash = cold.outcomes.find((o) => o.node.id.endsWith('#individual'))!.hash!
      const cache = new Cache(path.join(ws.root, '.vx', 'cache'))
      try {
        const rows = cache.memo.loadOutputFilesBatch([hash]).get(hash) ?? []
        expect(rows.map((r) => r.path)).toEqual(['workspace-outputs/gen/b.txt'])
      } finally {
        cache.close()
      }
    },
    TIMEOUT,
  )
})

// A root-anchored output inside another project's `files` tree, with the
// edge (item 1088's addition): the dependant's glob, rebased to the root,
// covers the upstream's own rows, and the upstream's current-check keeps a
// path it recorded (`expectedWsRels.has(rel)`). Without that arm the
// upstream restored on every hit and wiped what the dependant added, which
// then restored too (C-24: a mutant the suite passed).
describe("overlapping outputs: a root-anchored upstream under a project's dependant", () => {
  let root: string
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it(
    'both hit up-to-date: the upstream keeps its own rows under what the dependant adds',
    async () => {
      root = await additive({ prefix: 'vx-ovl-ws-' })
      await addProject(root, 'a', {
        files: { 'src/a.txt': 'A1' },
        config: `export default { tasks: { build: {
          exec: { command: 'mkdir -p ../b/dist && cp src/a.txt ../b/dist/a.txt' },
          inputs: { files: ['src/**'] }, outputs: { files: [], workspaceFiles: ['packages/b/dist'] }, cache: true,
        } } }`,
      })
      const b = await addProject(root, 'b', {
        files: { 'src/b.txt': 'B1' },
        config: `export default { tasks: { build: {
          dependsOn: ['a#build'],
          exec: { command: 'cp src/b.txt dist/b.txt' },
          inputs: { files: ['src/**'], tasks: [] }, outputs: { files: ['dist'] }, cache: true,
        } } }`,
      })
      const byId = (r: Awaited<ReturnType<typeof run>>): Record<string, string> =>
        Object.fromEntries(
          r.outcomes.map((o) => [o.node.id, o.status + (o.cache?.restored ? '+restored' : '')]),
        )
      const cold = await run({ cwd: root, tasks: ['build'], log: silent })
      expect(byId(cold)).toEqual({ 'a#build': 'success', 'b#build': 'success' })
      const warm = await run({ cwd: root, tasks: ['build'], log: silent })
      expect(byId(warm)).toEqual({ 'a#build': 'cache-hit', 'b#build': 'cache-hit' })
      expect(readFileSync(path.join(b, 'dist', 'a.txt'), 'utf8')).toBe('A1')
      expect(readFileSync(path.join(b, 'dist', 'b.txt'), 'utf8')).toBe('B1')
    },
    TIMEOUT,
  )
})

// The run-end directory snapshot of each side of the same-tree pair (A-25).
// An upstream's tree also holds what its dependant added, and the snapshot
// ignores those files; an additive task's rows need only be present among
// the upstream's. Held alone, each rule is a mutant the suite passed: the
// upstream refused its snapshot (every hit walked), the additive one
// vouched for a tree that lost its file.
describe('overlapping outputs: the run-end snapshot of each side', () => {
  const sameTree = (tail: string): string => `
    export default {
      tasks: {
        build: {
          exec: { command: 'mkdir -p dist && cp src/a.txt dist/a.txt' },
          inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
        },
        individual: {
          dependsOn: ['build'],
          exec: { command: 'cp srcb/b.txt dist/b.txt' },
          inputs: { files: ['srcb/**'], tasks: [] }, outputs: { files: ['dist/**'] }, cache: true,
        },
        tail: {
          dependsOn: ['individual'],
          exec: { command: '${tail}sleep ${(OUTPUT_DIRS_RACY_MS * 3) / 1000}' },
        },
      },
    }
  `
  const recordedFor = (root: string, task: string): string[] => {
    const c = new Cache(path.join(root, '.vx/cache'), undefined, root)
    try {
      const { hash } = indexDb(c).query('SELECT hash FROM entries WHERE task = ?').get(task) as {
        hash: string
      }
      return (c.memo.loadOutputDirsBatch([hash]).get(hash) ?? []).map((r) => r.path)
    } finally {
      c.close()
    }
  }

  it(
    'both sides record the shared tree when it holds what each saved',
    async () => {
      const ws = await workspace('a', 'b', sameTree(''))
      try {
        expect((await run({ cwd: ws.root, tasks: ['tail'], log: silent })).ok).toBe(true)
        // The row naming who adds to the tree is no folder.
        const dirs = (task: string): string[] =>
          recordedFor(ws.root, task).filter((r) => !r.startsWith('.vx-adders-'))
        expect(dirs('build')).toEqual(['dist'])
        expect(dirs('individual')).toEqual(['dist'])
      } finally {
        await rm(ws.root, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )

  it(
    'the additive side does not vouch for a tree that lost its file',
    async () => {
      const ws = await workspace('a', 'b', sameTree('rm dist/b.txt && '))
      try {
        expect((await run({ cwd: ws.root, tasks: ['tail'], log: silent })).ok).toBe(true)
        expect(recordedFor(ws.root, 'individual')).toEqual([])
      } finally {
        await rm(ws.root, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )
})

// An additive task that REMOVES a file its upstream wrote (a bundler
// deleting its intermediate). An artifact holds what a run wrote, never
// what it took away, so a hit cannot replay the removal: the upstream's
// restore brought the file back and the dependant's own rows left it.
describe('overlapping outputs: a dependant that removes an upstream file', () => {
  const config = `
    export default {
      tasks: {
        build: {
          exec: { command: 'mkdir -p dist && cp src/a.txt dist/a.js && echo mid > dist/tmp.js' },
          inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
        },
        post: {
          dependsOn: ['build'],
          exec: { command: 'rm dist/tmp.js && echo bundle > dist/bundle.js' },
          inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
        },
      },
    }
  `
  let ws: Ws
  beforeEach(async () => {
    ws = await workspace('A1', 'B1', config)
  })
  afterEach(async () => {
    await rm(ws.root, { recursive: true, force: true })
  })

  it(
    'its removal is never undone by a hit: the dependant saves nothing and re-runs',
    async () => {
      const cold = await run({ cwd: ws.root, tasks: ['post'], log: silent })
      expect(statusOf(cold)).toEqual({ build: 'success', post: 'success' })
      const want: Array<[string, string]> = [
        ['dist/a.js', 'A1'],
        ['dist/bundle.js', 'bundle\n'],
      ]
      expect(tree(ws.app)).toEqual(want)
      for (let i = 0; i < 2; i++) {
        const warm = await run({ cwd: ws.root, tasks: ['post'], log: silent })
        expect(tree(ws.app)).toEqual(want)
        expect(statusOf(warm)).toEqual({ build: 'cache-hit+restored', post: 'success' })
      }
    },
    TIMEOUT,
  )

  it(
    'the same at the workspace root: a root-anchored removal is never undone by a hit',
    async () => {
      const rootWs = await workspace(
        'A1',
        'B1',
        `
        export default {
          tasks: {
            build: {
              exec: { command: 'mkdir -p ../../gen && cp src/a.txt ../../gen/a.js && echo mid > ../../gen/tmp.js' },
              inputs: { files: ['src/**'] }, outputs: { files: [], workspaceFiles: ['gen'] }, cache: true,
            },
            post: {
              dependsOn: ['build'],
              exec: { command: 'rm ../../gen/tmp.js && echo bundle > ../../gen/bundle.js' },
              inputs: { files: ['src/**'] }, outputs: { files: [], workspaceFiles: ['gen'] }, cache: true,
            },
          },
        }
      `,
      )
      try {
        const gen = (): string[] => readdirSync(path.join(rootWs.root, 'gen')).sort()
        expect((await run({ cwd: rootWs.root, tasks: ['post'], log: silent })).ok).toBe(true)
        expect(gen()).toEqual(['a.js', 'bundle.js'])
        const warm = await run({ cwd: rootWs.root, tasks: ['post'], log: silent })
        expect(gen()).toEqual(['a.js', 'bundle.js'])
        expect(statusOf(warm)).toEqual({ build: 'cache-hit+restored', post: 'success' })
      } finally {
        await rm(rootWs.root, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )
})

// A retry of the dependant: what a failed attempt added is removed before
// the next, as an exclusive task's clean removes it, and a file it found
// and changed cannot be put back, so that retry saves nothing.
describe('overlapping outputs: a dependant that passes on a retry', () => {
  const configWith = (failing: string): string => `
    export default {
      tasks: {
        build: {
          exec: { command: 'mkdir -p dist && cp src/a.txt dist/a.js' },
          inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
        },
        post: {
          dependsOn: ['build'],
          exec: {
            command: 'n=$(cat n 2>/dev/null || echo 0); n=$((n+1)); echo $n > n; ' +
              'if [ $n -eq 1 ]; then ${failing}; exit 1; fi; echo b > dist/b.js',
            retries: 1,
          },
          inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
        },
      },
    }
  `
  const want: Array<[string, string]> = [
    ['dist/a.js', 'A1'],
    ['dist/b.js', 'b\n'],
  ]
  let ws: Ws | undefined
  afterEach(async () => {
    if (ws !== undefined) await rm(ws.root, { recursive: true, force: true })
  })

  it(
    "a failed attempt's addition is neither left nor saved",
    async () => {
      ws = await workspace('A1', 'B1', configWith('echo partial > dist/partial.js'))
      expect(statusOf(await run({ cwd: ws.root, tasks: ['post'], log: silent }))).toEqual({
        build: 'success',
        post: 'success',
      })
      expect(tree(ws.app)).toEqual(want)
      await rm(path.join(ws.app, 'dist'), { recursive: true })
      const warm = await run({ cwd: ws.root, tasks: ['post'], log: silent })
      expect(statusOf(warm)).toEqual({ build: 'cache-hit+restored', post: 'cache-hit+restored' })
      expect(tree(ws.app)).toEqual(want)
    },
    TIMEOUT,
  )

  it(
    "--no-cache removes a failed attempt's addition too: clearing is running",
    async () => {
      ws = await workspace('A1', 'B1', configWith('echo partial > dist/partial.js'))
      const r = await run({
        cwd: ws.root,
        tasks: ['post'],
        log: silent,
        cacheFlags: { noCache: true },
      })
      expect(statusOf(r)).toEqual({ build: 'success', post: 'success' })
      expect(tree(ws.app)).toEqual(want)
    },
    TIMEOUT,
  )

  it(
    'a failed attempt that changed, removed or replaced a found file: the retry finds it as it was',
    async () => {
      for (const failing of [
        'echo bad > dist/a.js',
        'rm dist/a.js',
        'rm dist/a.js && mkdir dist/a.js && echo x > dist/a.js/x',
        'rm -rf dist',
      ]) {
        ws = await workspace(
          'A1',
          'B1',
          configWith(failing).replace('echo b >', 'cp dist/a.js seen; echo b >'),
        )
        expect((await run({ cwd: ws.root, tasks: ['post'], log: silent })).ok).toBe(true)
        expect(await Bun.file(path.join(ws.app, 'seen')).text()).toBe('A1')
        expect(tree(ws.app)).toEqual(want)
        await rm(path.join(ws.app, 'dist'), { recursive: true })
        const warm = await run({ cwd: ws.root, tasks: ['post'], log: silent })
        expect(statusOf(warm)).toEqual({ build: 'cache-hit+restored', post: 'cache-hit+restored' })
        expect(tree(ws.app)).toEqual(want)
        // The copies kept for the retry are gone with it.
        const left = await readdir(path.join(ws.root, '.vx', 'tmp')).catch(() => [])
        expect(left.filter((n) => /-found[0-9a-z]+$/.test(n))).toEqual([])
        await rm(ws.root, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )
})

// The rewrite-in-place shape where size and mtime hold: a dependant that
// rewrites its upstream's file to bytes of the same length and stamps the
// mtime back (a tool honouring SOURCE_DATE_EPOCH). Judged by size + mtime,
// the rewrite was not its own, so its hit restored only what it added and
// left the upstream's restored bytes in place.
describe('overlapping outputs: a same-size rewrite that keeps the mtime', () => {
  const config = `
    export default {
      tasks: {
        build: {
          exec: { command: 'mkdir -p dist && cat src/a.txt > dist/a.txt && touch -t 200101010000 dist/a.txt' },
          inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
        },
        types: {
          dependsOn: ['build'],
          exec: {
            command:
              'tr a-z A-Z < dist/a.txt > dist/up && cat dist/up > dist/a.txt && rm dist/up && ' +
              'touch -t 200101010000 dist/a.txt && echo t > dist/types.d.ts',
          },
          inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
        },
      },
    }
  `
  let ws: Ws
  beforeEach(async () => {
    ws = await workspace('hello', 'B1', config)
  })
  afterEach(async () => {
    await rm(ws.root, { recursive: true, force: true })
  })

  it(
    "the rewrite is the dependant's own, so a warm run leaves its bytes",
    async () => {
      const want: Array<[string, string]> = [
        ['dist/a.txt', 'HELLO'],
        ['dist/types.d.ts', 't\n'],
      ]
      expect((await run({ cwd: ws.root, tasks: ['types'], log: silent })).ok).toBe(true)
      expect(tree(ws.app)).toEqual(want)
      for (let i = 0; i < 2; i++) {
        const warm = await run({ cwd: ws.root, tasks: ['types'], log: silent })
        expect(tree(ws.app)).toEqual(want)
        expect(statusOf(warm)).toEqual({
          build: 'cache-hit+restored',
          types: 'cache-hit+restored',
        })
      }
    },
    TIMEOUT,
  )
})

// An incremental emitter (tsc's, `cmp || cp`) rewrites only the files whose
// bytes changed. Its second miss found `ta.d` from its own first run and
// left it alone, so the entry held `tb.d` alone, and a hit over a wiped
// `dist` restored a tree without `ta.d`, under a green run. What the
// dependant found exactly as a save or restore of its own left it is its
// own too.
describe("overlapping outputs: an incremental dependant keeps what it didn't rewrite", () => {
  const config = `
    export default {
      tasks: {
        build: {
          exec: { command: 'mkdir -p dist && cp src/x dist/o' },
          inputs: { files: ['src/x'] }, outputs: { files: ['dist/**'] }, cache: true,
        },
        types: {
          dependsOn: ['build'],
          exec: { command: 'mkdir -p dist/types && for f in ta tb; do cmp -s src/$f dist/types/$f.d || cp src/$f dist/types/$f.d; done' },
          inputs: { files: ['src/t*'] }, outputs: { files: ['dist/types/**'] }, cache: true,
        },
      },
    }
  `
  let root: string
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it(
    'a hit over a wiped tree restores every file a forced run leaves',
    async () => {
      root = await additive({ prefix: 'vx-ovl-incr-' })
      const app = await addProject(root, 'app', {
        files: { 'src/x': 'X', 'src/ta': 'TA', 'src/tb': 'TB1' },
        config,
      })
      const want = (tb: string): Array<[string, string]> => [
        ['dist/o', 'X'],
        ['dist/types/ta.d', 'TA'],
        ['dist/types/tb.d', tb],
      ]
      expect((await run({ cwd: root, tasks: ['types'], log: silent })).ok).toBe(true)
      await writeFile(path.join(app, 'src', 'tb'), 'TB2')
      const second = await run({ cwd: root, tasks: ['types'], log: silent })
      expect(statusOf(second)).toEqual({ build: 'cache-hit', types: 'success' })
      expect(tree(app)).toEqual(want('TB2'))
      // The entry holds the file the run found as its first entry left it.
      const hash = second.outcomes.find((o) => o.node.taskName === 'types')!.hash!
      const cache = new Cache(path.join(root, '.vx', 'cache'))
      try {
        const rows = cache.memo.loadOutputFilesBatch([hash]).get(hash) ?? []
        expect(rows.map((r) => r.path).sort()).toEqual(['dist/types/ta.d', 'dist/types/tb.d'])
      } finally {
        cache.close()
      }
      await rm(path.join(app, 'dist'), { recursive: true, force: true })
      const hit = await run({ cwd: root, tasks: ['types'], log: silent })
      expect(statusOf(hit)).toEqual({
        build: 'cache-hit+restored',
        types: 'cache-hit+restored',
      })
      expect(tree(app)).toEqual(want('TB2'))
      // CONTROL: what a forced run leaves.
      await run({ cwd: root, tasks: ['types'], log: silent, cacheFlags: { force: true } })
      expect(tree(app)).toEqual(want('TB2'))
    },
    TIMEOUT,
  )
})

// Its first run unsaved (--no-cache, or a DTE landing never saved here), an
// incremental dependant's next run found its earlier files untouched, saved
// only what it rewrote, and a hit over a wiped tree restored that alone.
describe('overlapping outputs: an incremental dependant whose earlier run was not saved', () => {
  const config = `
    export default {
      tasks: {
        build: {
          exec: { command: 'mkdir -p dist && cp src/x dist/o' },
          inputs: { files: ['src/x'] }, outputs: { files: ['dist/**'] }, cache: true,
        },
        types: {
          dependsOn: ['build'],
          exec: { command: 'mkdir -p dist/types && for f in src/t*; do b=$(basename $f); cmp -s $f dist/types/$b.d || cp $f dist/types/$b.d; done' },
          inputs: { files: ['src/t*'] }, outputs: { files: ['dist/types/**'] }, cache: true,
        },
      },
    }
  `
  let root: string
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it(
    'a hit over a wiped tree restores the files the unsaved run wrote',
    async () => {
      root = await additive({ prefix: 'vx-ovl-unsaved-' })
      const app = await addProject(root, 'app', {
        files: { 'src/x': 'X', 'src/ta': 'TA', 'src/tb': 'TB' },
        config,
      })
      expect((await run({ cwd: root, tasks: ['build'], log: silent })).ok).toBe(true)
      const unsaved = await run({
        cwd: root,
        tasks: ['types'],
        log: silent,
        cache: { localRead: true, localWrite: false, remoteRead: false, remoteWrite: false },
      })
      expect(unsaved.ok).toBe(true)
      await writeFile(path.join(app, 'src', 'tc'), 'TC')
      const miss = await run({ cwd: root, tasks: ['types'], log: silent })
      expect(statusOf(miss).types).toBe('success')
      const want: Array<[string, string]> = [
        ['dist/o', 'X'],
        ['dist/types/ta.d', 'TA'],
        ['dist/types/tb.d', 'TB'],
        ['dist/types/tc.d', 'TC'],
      ]
      expect(tree(app)).toEqual(want)
      await rm(path.join(app, 'dist'), { recursive: true, force: true })
      const hit = await run({ cwd: root, tasks: ['types'], log: silent })
      expect(statusOf(hit)).toEqual({ build: 'cache-hit+restored', types: 'cache-hit+restored' })
      expect(tree(app)).toEqual(want)
    },
    TIMEOUT,
  )
})

// The hit's side of the same: a file an unsaved run of the dependant left
// is in no entry of its own, so a hit of another key kept it beside the
// files that key writes.
describe('overlapping outputs: a hit over a file an unsaved run left', () => {
  const config = `
    export default {
      tasks: {
        build: {
          exec: { command: 'mkdir -p dist && cp src/x dist/o' },
          inputs: { files: ['src/x'] }, outputs: { files: ['dist/**'] }, cache: true,
        },
        types: {
          dependsOn: ['build'],
          exec: { command: 'rm -rf dist/types && mkdir -p dist/types && for f in src/t*; do cp $f dist/types/$(basename $f).d; done' },
          inputs: { files: ['src/t*'] }, outputs: { files: ['dist/types/**'] }, cache: true,
        },
      },
    }
  `
  let root: string
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it(
    'takes the file away',
    async () => {
      root = await additive({ prefix: 'vx-ovl-stray-' })
      const app = await addProject(root, 'app', {
        files: { 'src/x': 'X', 'src/ta': 'TA' },
        config,
      })
      expect((await run({ cwd: root, tasks: ['types'], log: silent })).ok).toBe(true)
      await writeFile(path.join(app, 'src', 'tb'), 'TB')
      const off = { localRead: true, localWrite: false, remoteRead: false, remoteWrite: false }
      expect((await run({ cwd: root, tasks: ['types'], log: silent, cache: off })).ok).toBe(true)
      expect(tree(app).map(([p]) => p)).toContain('dist/types/tb.d')
      await rm(path.join(app, 'src', 'tb'))
      const hit = await run({ cwd: root, tasks: ['types'], log: silent })
      // No entry of `types` holds the stray: `build`'s restore takes it first.
      expect(statusOf(hit)).toEqual({ build: 'cache-hit+restored', types: 'cache-hit+restored' })
      expect(tree(app)).toEqual([
        ['dist/o', 'X'],
        ['dist/types/ta.d', 'TA'],
      ])
    },
    TIMEOUT,
  )

  // The held files untouched, the tree reads current by its rows: the
  // check itself finds the stray and the hit restores.
  it(
    'takes the file away when the held files are current',
    async () => {
      root = await additive({ prefix: 'vx-ovl-stray-' })
      const app = await addProject(root, 'app', {
        files: { 'src/x': 'X', 'src/ta': 'TA' },
        config: config.replace(
          'rm -rf dist/types && mkdir -p dist/types && for f in src/t*; do cp $f dist/types/$(basename $f).d; done',
          'mkdir -p dist/types && for f in src/t*; do cmp -s $f dist/types/$(basename $f).d || cp $f dist/types/$(basename $f).d; done',
        ),
      })
      expect((await run({ cwd: root, tasks: ['types'], log: silent })).ok).toBe(true)
      await writeFile(path.join(app, 'src', 'tb'), 'TB')
      const off = { localRead: true, localWrite: false, remoteRead: false, remoteWrite: false }
      expect((await run({ cwd: root, tasks: ['types'], log: silent, cache: off })).ok).toBe(true)
      await rm(path.join(app, 'src', 'tb'))
      const hit = await run({ cwd: root, tasks: ['types'], log: silent })
      // No entry of `types` holds the stray: `build`'s restore takes it first.
      expect(statusOf(hit)).toEqual({ build: 'cache-hit+restored', types: 'cache-hit+restored' })
      expect(tree(app)).toEqual([
        ['dist/o', 'X'],
        ['dist/types/ta.d', 'TA'],
      ])
    },
    TIMEOUT,
  )
})

// The same stray when an upstream it adds to has no entry to hold its files
// (uncached, so it runs each time): its files are told by its globs, and a
// found file outside them is the dependant's own.
describe('overlapping outputs: a hit over a stray beside an uncached upstream', () => {
  let root: string
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it(
    'takes the file away',
    async () => {
      root = await additive({ prefix: 'vx-ovl-stray-uncached-' })
      const app = await addProject(root, 'app', {
        files: { 'src/x': 'X', 'src/ta': 'TA' },
        config: `
          export default {
            tasks: {
              gen: {
                exec: { command: 'mkdir -p dist/gen && cp src/x dist/gen/o' },
                inputs: { files: ['src/x'] }, outputs: { files: ['dist/gen/**'] },
              },
              types: {
                dependsOn: ['gen'],
                exec: { command: 'mkdir -p dist/types && for f in src/t*; do cp $f dist/types/$(basename $f).d; done' },
                inputs: { files: ['src/t*'] }, outputs: { files: ['dist/**'] }, cache: true,
              },
            },
          }
        `,
      })
      expect((await run({ cwd: root, tasks: ['types'], log: silent })).ok).toBe(true)
      await writeFile(path.join(app, 'src', 'tb'), 'TB')
      const off = { localRead: true, localWrite: false, remoteRead: false, remoteWrite: false }
      expect((await run({ cwd: root, tasks: ['types'], log: silent, cache: off })).ok).toBe(true)
      expect(tree(app).map(([p]) => p)).toContain('dist/types/tb.d')
      await rm(path.join(app, 'src', 'tb'))
      const hit = await run({ cwd: root, tasks: ['types'], log: silent })
      expect(statusOf(hit).types).toStartWith('cache-hit')
      expect(tree(app)).toEqual([
        ['dist/gen/o', 'X'],
        ['dist/types/ta.d', 'TA'],
      ])
    },
    TIMEOUT,
  )
})

// A hit restored only its entry's rows: a file of the dependant's own that
// a later run of another key wrote stayed, so `dist` held a file no run of
// the restored key writes (`rm xs/o` back to the first key kept `x/o`).
describe('overlapping outputs: a hit takes away what another entry of its own left', () => {
  const config = `
    export default {
      tasks: {
        build: {
          exec: { command: 'mkdir -p dist && cp src/a dist/a.o' },
          inputs: { files: ['src/**'] }, outputs: { files: ['dist/*'] }, cache: true,
        },
        extra: {
          dependsOn: ['build'],
          exec: { command: 'rm -rf dist/x && mkdir -p dist/x && cp xs/* dist/x/' },
          inputs: { files: ['xs/**'] }, outputs: { files: ['dist/**'] }, cache: true,
        },
      },
    }
  `
  let root: string
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it(
    'a restore of the first key removes the file the second key added',
    async () => {
      root = await additive({ prefix: 'vx-ovl-left-' })
      const app = await addProject(root, 'app', {
        files: { 'src/a': 'A', 'xs/m': 'M' },
        config,
      })
      const want: Array<[string, string]> = [
        ['dist/a.o', 'A'],
        ['dist/x/m', 'M'],
      ]
      expect((await run({ cwd: root, tasks: ['extra'], log: silent })).ok).toBe(true)
      expect(tree(app)).toEqual(want)
      await writeFile(path.join(app, 'xs', 'o'), 'O')
      expect((await run({ cwd: root, tasks: ['extra'], log: silent })).ok).toBe(true)
      expect(tree(app)).toEqual([...want, ['dist/x/o', 'O']])
      await rm(path.join(app, 'xs', 'o'))
      const hit = await run({ cwd: root, tasks: ['extra'], log: silent })
      expect(statusOf(hit).extra).toBe('cache-hit+restored')
      expect(tree(app)).toEqual(want)
    },
    TIMEOUT,
  )

  // Its command cleaning a file of its own from another key, as the
  // dependant must (a run never cleans it), saved nothing: the hit takes
  // that file away too, so the run is saved and the next one hits.
  it(
    'a run removing its own file from another key is saved',
    async () => {
      root = await additive({ prefix: 'vx-ovl-left-' })
      const app = await addProject(root, 'app', {
        files: { 'src/a': 'A', 'xs/m': 'M' },
        config,
      })
      expect((await run({ cwd: root, tasks: ['extra'], log: silent })).ok).toBe(true)
      await rm(path.join(app, 'xs', 'm'))
      await writeFile(path.join(app, 'xs', 'n'), 'N')
      const want: Array<[string, string]> = [
        ['dist/a.o', 'A'],
        ['dist/x/n', 'N'],
      ]
      const miss = await run({ cwd: root, tasks: ['extra'], log: silent })
      expect(statusOf(miss).extra).toBe('success')
      expect(tree(app)).toEqual(want)
      const warm = await run({ cwd: root, tasks: ['extra'], log: silent })
      expect(statusOf(warm).extra).toBe('cache-hit')
      expect(tree(app)).toEqual(want)
    },
    TIMEOUT,
  )

  // An earlier run's file goes before the command, whatever it holds by
  // then, as an exclusive task's clean removes it.
  it(
    "an earlier run's file someone rewrote is gone before the command, which saves",
    async () => {
      root = await additive({ prefix: 'vx-ovl-left-' })
      const app = await addProject(root, 'app', {
        files: { 'src/a': 'A', 'xs/m': 'M' },
        config,
      })
      expect((await run({ cwd: root, tasks: ['extra'], log: silent })).ok).toBe(true)
      await writeFile(path.join(app, 'dist', 'x', 'm'), 'hand')
      await rm(path.join(app, 'xs', 'm'))
      await writeFile(path.join(app, 'xs', 'n'), 'N')
      const want: Array<[string, string]> = [
        ['dist/a.o', 'A'],
        ['dist/x/n', 'N'],
      ]
      expect(statusOf(await run({ cwd: root, tasks: ['extra'], log: silent })).extra).toBe(
        'success',
      )
      expect(tree(app)).toEqual(want)
      expect(statusOf(await run({ cwd: root, tasks: ['extra'], log: silent })).extra).toBe(
        'cache-hit',
      )
      expect(tree(app)).toEqual(want)
    },
    TIMEOUT,
  )

  // An upstream file one key rewrote in place is in that entry's rows, but
  // the upstream restores it before the next key removes it: still the
  // upstream's, so that removal saves nothing.
  it(
    "a run removing the upstream's file an earlier key rewrote saves nothing",
    async () => {
      root = await additive({ prefix: 'vx-ovl-left-' })
      const app = await addProject(root, 'app', {
        files: { 'src/a': 'A', y: '1' },
        config: `
          export default {
            tasks: {
              build: {
                exec: { command: 'mkdir -p dist && cp src/a dist/a.o' },
                inputs: { files: ['src/**'] }, outputs: { files: ['dist/*'] }, cache: true,
              },
              extra: {
                dependsOn: ['build'],
                exec: { command: 'if [ "$(cat y)" = 1 ]; then echo d >> dist/a.o; else rm dist/a.o; fi; cp y dist/y' },
                inputs: { files: ['y'] }, outputs: { files: ['dist/**'] }, cache: true,
              },
            },
          }
        `,
      })
      expect((await run({ cwd: root, tasks: ['extra'], log: silent })).ok).toBe(true)
      await writeFile(path.join(app, 'y'), '2')
      for (let i = 0; i < 2; i++) {
        expect(statusOf(await run({ cwd: root, tasks: ['extra'], log: silent })).extra).toBe(
          'success',
        )
        expect(tree(app)).toEqual([['dist/y', '2']])
      }
    },
    TIMEOUT,
  )
})

// The hit proved current took nothing away: after a restore of the second
// key left `dist/x/m` as the first key's entry stamped it, the first key
// was up to date and `dist/x/o` stayed, a file no run of that key writes.
describe('overlapping outputs: a current hit takes away what another entry of its own left', () => {
  const config = `
    export default {
      tasks: {
        build: {
          exec: { command: 'mkdir -p dist && cp src/a dist/a.o' },
          inputs: { files: ['src/**'] }, outputs: { files: ['dist/*'] }, cache: true,
        },
        extra: {
          dependsOn: ['build'],
          exec: { command: 'mkdir -p dist/x && cp xs/* dist/x/' },
          inputs: { files: ['xs/**'] }, outputs: { files: ['dist/**'] }, cache: true,
        },
      },
    }
  `
  let root: string
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it(
    'the first key after a restore of the second leaves no file of the second',
    async () => {
      root = await additive({ prefix: 'vx-ovl-cur-' })
      const app = await addProject(root, 'app', {
        files: { 'src/a': 'A', 'xs/m': 'M' },
        config,
      })
      const want: Array<[string, string]> = [
        ['dist/a.o', 'A'],
        ['dist/x/m', 'M'],
      ]
      const o = path.join(app, 'xs', 'o')
      expect((await run({ cwd: root, tasks: ['extra'], log: silent })).ok).toBe(true)
      await writeFile(o, 'O')
      expect((await run({ cwd: root, tasks: ['extra'], log: silent })).ok).toBe(true)
      await rm(o)
      expect((await run({ cwd: root, tasks: ['extra'], log: silent })).ok).toBe(true)
      expect(tree(app)).toEqual(want)
      await writeFile(o, 'O')
      expect((await run({ cwd: root, tasks: ['extra'], log: silent })).ok).toBe(true)
      expect(tree(app)).toEqual([...want, ['dist/x/o', 'O']])
      await rm(o)
      expect((await run({ cwd: root, tasks: ['extra'], log: silent })).ok).toBe(true)
      expect(tree(app)).toEqual(want)
    },
    TIMEOUT,
  )
})

// The upstream's current-check excuses a file its dependant's glob could
// add. One its own other entry laid (a restore of src a+b, then b deleted
// again) was excused too: the upstream stood current over its old file,
// and the dependant built over it and saved under the a-only key.
describe('overlapping outputs: a current upstream takes away what another entry of its own left', () => {
  const config = `
    export default {
      tasks: {
        build: {
          exec: { command: 'mkdir -p dist && for f in src/*; do cp $f dist/$(basename $f).o; done' },
          inputs: { files: ['src/**'] }, outputs: { files: ['dist'] }, cache: true,
        },
        extra: {
          dependsOn: ['build'],
          exec: { command: 'rm -rf dist/x && mkdir -p dist/x && cat dist/*.o > dist/x/all' },
          inputs: { files: ['xs/**'] }, outputs: { files: ['dist'] }, cache: true,
        },
      },
    }
  `
  let root: string
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it(
    "a key whose restore left the other key's file is not current",
    async () => {
      root = await additive({ prefix: 'vx-ovl-up-' })
      const app = await addProject(root, 'app', {
        files: { 'src/a': 'A', 'src/b': 'B', 'xs/m': 'M' },
        config,
      })
      const b = path.join(app, 'src', 'b')
      expect((await run({ cwd: root, tasks: ['build'], log: silent })).ok).toBe(true)
      await rm(b)
      expect((await run({ cwd: root, tasks: ['build'], log: silent })).ok).toBe(true)
      await writeFile(b, 'B')
      expect((await run({ cwd: root, tasks: ['build'], log: silent })).ok).toBe(true)
      await rm(b)
      expect((await run({ cwd: root, tasks: ['extra'], log: silent })).ok).toBe(true)
      expect(tree(app)).toEqual([
        ['dist/a.o', 'A'],
        ['dist/x/all', 'A'],
      ])
    },
    TIMEOUT,
  )
})

// Three tasks on one tree: the middle one keeps a file it finds as it is
// (an incremental copy). With the store's rows lost, that file matched the
// last task's glob, so the middle one counted it as the last one's and saved
// an entry without it: a restore over a wiped tree then dropped it, green.
describe('overlapping outputs: a file a dependant only names is not taken as its addition', () => {
  let root: string
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it(
    'with the rows gone, the middle task saves no entry that misses its own file',
    async () => {
      root = await additive({ prefix: 'vx-ovl-three-' })
      const app = await addProject(root, 'app', {
        files: { 'src/a': 'A0', 'xs/m': 'M' },
        config: `
          export default {
            tasks: {
              build: {
                exec: { command: 'mkdir -p dist && for f in src/*; do cp $f dist/$(basename $f).o; done' },
                inputs: { files: ['src/**'] }, outputs: { files: ['dist/*'] }, cache: true,
              },
              extra: {
                dependsOn: ['build'],
                exec: { command: 'mkdir -p dist/x && for f in xs/*; do t=dist/x/$(basename $f); cmp -s $f $t || cp $f $t; done; cat dist/*.o > dist/x/all' },
                inputs: { files: ['xs/**'] }, outputs: { files: ['dist'] }, cache: true,
              },
              tail: {
                dependsOn: ['extra'],
                exec: { command: 'cat dist/x/all > dist/t' },
                inputs: { files: [] }, outputs: { files: ['dist'] }, cache: true,
              },
            },
          }
        `,
      })
      expect((await run({ cwd: root, tasks: ['tail'], log: silent })).ok).toBe(true)
      await rm(path.join(root, '.vx/cache'), { recursive: true, force: true })
      await writeFile(path.join(app, 'src', 'a'), 'A1')
      expect((await run({ cwd: root, tasks: ['extra'], log: silent })).ok).toBe(true)
      await rm(path.join(app, 'dist'), { recursive: true, force: true })
      expect((await run({ cwd: root, tasks: ['extra'], log: silent })).ok).toBe(true)
      expect(tree(app)).toEqual([
        ['dist/a.o', 'A1'],
        ['dist/x/all', 'A1'],
        ['dist/x/m', 'M'],
      ])
    },
    TIMEOUT,
  )
})

// A stray in a shared tree (a hand-made file, or one a run that saved
// nothing left) matched a dependant's glob, so the upstream's hit read its
// tree as current and the dependant's hit kept it beside its own files. A
// dependant that ran then built over it and saved it.
describe('overlapping outputs: a stray no entry holds is not a dependant addition', () => {
  const tasks = (tail: boolean) => `
    export default {
      tasks: {
        build: {
          exec: { command: 'mkdir -p dist && for f in src/*; do cp $f dist/$(basename $f).o; done' },
          inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
        },
        extra: {
          dependsOn: ['build'],
          exec: { command: 'mkdir -p dist/x && cp xs/* dist/x/ && cat dist/*.o > dist/x/all' },
          inputs: { files: ['xs/**'] }, outputs: { files: ['dist/**'] }, cache: true,
        },${
          tail
            ? `
        tail: {
          dependsOn: ['extra'],
          exec: { command: 'cat dist/x/all > dist/t' },
          inputs: { files: [] }, outputs: { files: ['dist/**'] }, cache: true,
        },`
            : ''
        }
      },
    }
  `
  const want: Array<[string, string]> = [
    ['dist/c.o', 'C'],
    ['dist/x/all', 'C'],
    ['dist/x/m', 'M'],
  ]
  let root: string
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it(
    "a dependant's hit takes it away, though the last task's glob names it",
    async () => {
      root = await additive({ prefix: 'vx-ovl-stray3-' })
      const app = await addProject(root, 'app', {
        files: { 'src/c': 'C', 'xs/m': 'M' },
        config: tasks(true),
      })
      expect((await run({ cwd: root, tasks: ['extra'], log: silent })).ok).toBe(true)
      await writeFile(path.join(app, 'dist', 'b.o'), 'STRAY')
      expect((await run({ cwd: root, tasks: ['extra'], log: silent })).ok).toBe(true)
      expect(tree(app)).toEqual(want)
    },
    TIMEOUT,
  )

  it(
    'the upstream takes it away before a dependant builds over it',
    async () => {
      root = await additive({ prefix: 'vx-ovl-stray2-' })
      const app = await addProject(root, 'app', {
        files: { 'src/c': 'C', 'xs/m': 'M0' },
        config: tasks(false),
      })
      expect((await run({ cwd: root, tasks: ['extra'], log: silent })).ok).toBe(true)
      await writeFile(path.join(app, 'dist', 'b.o'), 'STRAY')
      await writeFile(path.join(app, 'xs', 'm'), 'M')
      expect((await run({ cwd: root, tasks: ['extra'], log: silent })).ok).toBe(true)
      expect(tree(app)).toEqual(want)
      await rm(path.join(app, 'dist'), { recursive: true, force: true })
      expect((await run({ cwd: root, tasks: ['extra'], log: silent })).ok).toBe(true)
      expect(tree(app)).toEqual(want)
    },
    TIMEOUT,
  )

  it(
    "a warm dependant run without the last task keeps that task's file",
    async () => {
      root = await additive({ prefix: 'vx-ovl-stray3-alone-' })
      const app = await addProject(root, 'app', {
        files: { 'src/c': 'C', 'xs/m': 'M' },
        config: tasks(true),
      })
      expect((await run({ cwd: root, tasks: ['tail'], log: silent })).ok).toBe(true)
      for (let i = 0; i < 2; i++) {
        const alone = await run({ cwd: root, tasks: ['extra'], log: silent })
        expect(statusOf(alone)).toEqual({ build: 'cache-hit', extra: 'cache-hit' })
        expect(tree(app)).toEqual([['dist/c.o', 'C'], ['dist/t', 'C'], ...want.slice(1)])
      }
    },
    TIMEOUT,
  )
})

// The upstream run alone: its dependant is not in the graph, so nothing
// told it which globs add to its tree, its current-check counted the
// dependant's files as strays, and every warm `build` restored, wiping
// them (and every warm `types` restored them back).
describe('overlapping outputs: the upstream run without its dependant', () => {
  let root: string
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it(
    'in one project: a warm upstream stays up-to-date and keeps the addition',
    async () => {
      root = await additive({ prefix: 'vx-ovl-alone-' })
      const app = await addProject(root, 'app', {
        files: { 'src/x': 'X' },
        config: `export default { tasks: {
          build: {
            exec: { command: 'mkdir -p dist && cp src/x dist/o' },
            inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
          },
          types: {
            dependsOn: ['build'],
            exec: { command: 'mkdir -p dist/types && cp dist/o dist/types/t' },
            inputs: { files: ['src/**'] }, outputs: { files: ['dist/types/**'] }, cache: true,
          },
        } }`,
      })
      expect((await run({ cwd: root, tasks: ['types'], log: silent })).ok).toBe(true)
      const want: Array<[string, string]> = [
        ['dist/o', 'X'],
        ['dist/types/t', 'X'],
      ]
      for (let i = 0; i < 2; i++) {
        const alone = await run({ cwd: root, tasks: ['build'], log: silent })
        expect(statusOf(alone)).toEqual({ build: 'cache-hit' })
        expect(tree(app)).toEqual(want)
        const both = await run({ cwd: root, tasks: ['types'], log: silent })
        expect(statusOf(both)).toEqual({ build: 'cache-hit', types: 'cache-hit' })
      }
    },
    TIMEOUT,
  )

  it(
    'across projects at the workspace root: a warm upstream stays up-to-date',
    async () => {
      root = await additive({ prefix: 'vx-ovl-alone-ws-' })
      await addProject(root, 'a', {
        files: { 'src/a.txt': 'A1' },
        config: `export default { tasks: { build: {
          exec: { command: 'mkdir -p ../../gen && cp src/a.txt ../../gen/a.txt' },
          inputs: { files: ['src/**'] }, outputs: { files: [], workspaceFiles: ['gen'] }, cache: true,
        } } }`,
      })
      await addProject(root, 'b', {
        files: { 'src/b.txt': 'B1' },
        config: `export default { tasks: { types: {
          dependsOn: ['a#build'],
          exec: { command: 'mkdir -p ../../gen/b && cp src/b.txt ../../gen/b/b.txt' },
          inputs: { files: ['src/**'], tasks: [] },
          outputs: { files: [], workspaceFiles: ['gen/b'] },
          cache: true,
        } } }`,
      })
      expect((await run({ cwd: root, tasks: ['b#types'], log: silent })).ok).toBe(true)
      for (let i = 0; i < 2; i++) {
        const alone = await run({ cwd: root, tasks: ['a#build'], log: silent })
        expect(statusOf(alone)).toEqual({ build: 'cache-hit' })
        expect(readFileSync(path.join(root, 'gen', 'b', 'b.txt'), 'utf8')).toBe('B1')
      }
    },
    TIMEOUT,
  )
})

// The middle of a chain: a task that adds to one upstream and is added to
// by a dependant. Its dependant's files are told by their globs, so a stray
// an unsaved run of it left is still its own.
describe('overlapping outputs: a hit over a stray in the middle of a chain', () => {
  let root: string
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it(
    'takes the file away',
    async () => {
      root = await additive({ prefix: 'vx-ovl-stray-chain-' })
      const app = await addProject(root, 'app', {
        files: { 'src/x': 'X', 'src/mq': 'MQ', 'src/p': 'P' },
        config: `
          export default {
            tasks: {
              gen: {
                exec: { command: 'mkdir -p dist && cp src/x dist/o' },
                inputs: { files: ['src/x'] }, outputs: { files: ['dist/**'] }, cache: true,
              },
              mid: {
                dependsOn: ['gen'],
                exec: { command: 'mkdir -p dist/m && for f in src/m*; do cp $f dist/m/$(basename $f).m; done' },
                inputs: { files: ['src/m*'] }, outputs: { files: ['dist/m/**'] }, cache: true,
              },
              post: {
                dependsOn: ['mid'],
                exec: { command: 'mkdir -p dist/m/post && cp src/p dist/m/post/p' },
                inputs: { files: ['src/p'] }, outputs: { files: ['dist/m/post/**'] }, cache: true,
              },
            },
          }
        `,
      })
      expect((await run({ cwd: root, tasks: ['post'], log: silent })).ok).toBe(true)
      await writeFile(path.join(app, 'src', 'mr'), 'MR')
      const off = { localRead: true, localWrite: false, remoteRead: false, remoteWrite: false }
      expect((await run({ cwd: root, tasks: ['post'], log: silent, cache: off })).ok).toBe(true)
      expect(tree(app).map(([p]) => p)).toContain('dist/m/mr.m')
      await rm(path.join(app, 'src', 'mr'))
      const hit = await run({ cwd: root, tasks: ['post'], log: silent })
      expect(statusOf(hit).mid).toStartWith('cache-hit')
      expect(tree(app)).toEqual([
        ['dist/m/mq.m', 'MQ'],
        ['dist/m/post/p', 'P'],
        ['dist/o', 'X'],
      ])
    },
    TIMEOUT,
  )
})

// The miss's side: an incremental dependant that found an unsaved run's
// file beside an uncached upstream cannot tell whose it is. Saved without
// it, the entry held nothing, and a hit over a wiped tree laid nothing,
// green.
describe('overlapping outputs: an incremental dependant beside an uncached upstream', () => {
  let root: string
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it(
    'saves no entry that holds too little',
    async () => {
      root = await additive({ prefix: 'vx-ovl-unsure-' })
      const app = await addProject(root, 'app', {
        files: { 'src/x': 'X', 'src/ta': 'TA' },
        config: `
          export default {
            tasks: {
              gen: {
                exec: { command: 'mkdir -p dist && cp src/x dist/o' },
                inputs: { files: ['src/x'] }, outputs: { files: ['dist/**'] },
              },
              types: {
                dependsOn: ['gen'],
                exec: { command: 'mkdir -p dist/types && for f in src/t*; do cmp -s $f dist/types/$(basename $f).d || cp $f dist/types/$(basename $f).d; done' },
                inputs: { files: ['src/t*'] }, outputs: { files: ['dist/types/**'] }, cache: true,
              },
            },
          }
        `,
      })
      const off = { localRead: true, localWrite: false, remoteRead: false, remoteWrite: false }
      expect((await run({ cwd: root, tasks: ['types'], log: silent, cache: off })).ok).toBe(true)
      expect((await run({ cwd: root, tasks: ['types'], log: silent })).ok).toBe(true)
      await rm(path.join(app, 'dist'), { recursive: true })
      expect((await run({ cwd: root, tasks: ['types'], log: silent })).ok).toBe(true)
      expect(tree(app)).toEqual([
        ['dist/o', 'X'],
        ['dist/types/ta.d', 'TA'],
      ])
    },
    TIMEOUT,
  )

  // An incremental upstream (tsc under clean: false) leaves its own file
  // alone on purpose: its entry holds it, so the dependant still saves.
  it(
    'saves beside an incremental upstream that left its own file',
    async () => {
      root = await additive({ prefix: 'vx-ovl-unsure-' })
      const app = await addProject(root, 'app', {
        files: { 'src/x': 'X', 'src/y': 'Y', 'src/ta': 'TA' },
        config: `
          export default {
            tasks: {
              gen: {
                exec: { command: 'mkdir -p dist && for f in x y; do cmp -s src/$f dist/$f || cp src/$f dist/$f; done' },
                inputs: { files: ['src/x', 'src/y'] }, outputs: { files: ['dist/**'], clean: false }, cache: true,
              },
              types: {
                dependsOn: ['gen'],
                exec: { command: 'mkdir -p dist/types && for f in src/t*; do cmp -s $f dist/types/$(basename $f).d || cp $f dist/types/$(basename $f).d; done' },
                inputs: { files: ['src/t*'] }, outputs: { files: ['dist/**'] }, cache: true,
              },
            },
          }
        `,
      })
      expect((await run({ cwd: root, tasks: ['types'], log: silent })).ok).toBe(true)
      await writeFile(path.join(app, 'src', 'y'), 'Y2')
      const miss = await run({ cwd: root, tasks: ['types'], log: silent })
      expect(statusOf(miss)).toEqual({ gen: 'success', types: 'success' })
      const hit = await run({ cwd: root, tasks: ['types'], log: silent })
      expect(statusOf(hit).types).toStartWith('cache-hit')
    },
    TIMEOUT,
  )
})

// The same through a chain: post adds inside gen's tree too, beyond its
// direct upstream mid, so gen's outcome is the one mid saw end.
describe('overlapping outputs: an incremental dependant two steps below an uncached upstream', () => {
  let root: string
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it(
    'saves no entry that holds too little',
    async () => {
      root = await additive({ prefix: 'vx-ovl-unsure-chain-' })
      const app = await addProject(root, 'app', {
        files: { 'src/x': 'X', 'src/m': 'M', 'src/ta': 'TA' },
        config: `
          export default {
            tasks: {
              gen: {
                exec: { command: 'mkdir -p dist && cp src/x dist/o' },
                inputs: { files: ['src/x'] }, outputs: { files: ['dist/**'] },
              },
              mid: {
                dependsOn: ['gen'],
                exec: { command: 'mkdir -p dist/m && cp src/m dist/m/m' },
                inputs: { files: ['src/m'] }, outputs: { files: ['dist/m/**'] }, cache: true,
              },
              types: {
                dependsOn: ['mid'],
                exec: { command: 'mkdir -p dist/m/types && for f in src/t*; do cmp -s $f dist/m/types/$(basename $f).d || cp $f dist/m/types/$(basename $f).d; done' },
                inputs: { files: ['src/t*'] }, outputs: { files: ['dist/m/types/**'] }, cache: true,
              },
            },
          }
        `,
      })
      const off = { localRead: true, localWrite: false, remoteRead: false, remoteWrite: false }
      expect((await run({ cwd: root, tasks: ['types'], log: silent, cache: off })).ok).toBe(true)
      expect((await run({ cwd: root, tasks: ['types'], log: silent })).ok).toBe(true)
      await rm(path.join(app, 'dist'), { recursive: true })
      expect((await run({ cwd: root, tasks: ['types'], log: silent })).ok).toBe(true)
      expect(tree(app)).toEqual([
        ['dist/m/m', 'M'],
        ['dist/m/types/ta.d', 'TA'],
        ['dist/o', 'X'],
      ])
    },
    TIMEOUT,
  )
})

// The middle task writes elsewhere: gen's outcome is noted all the same.
describe('overlapping outputs: an incremental dependant past a middle task that overlaps nothing', () => {
  let root: string
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it(
    'saves no entry that holds too little',
    async () => {
      root = await additive({ prefix: 'vx-ovl-unsure-mid-' })
      const app = await addProject(root, 'app', {
        files: { 'src/x': 'X', 'src/m': 'M', 'src/ta': 'TA' },
        config: `
          export default {
            tasks: {
              gen: {
                exec: { command: 'mkdir -p dist && cp src/x dist/o' },
                inputs: { files: ['src/x'] }, outputs: { files: ['dist/**'] },
              },
              mid: {
                dependsOn: ['gen'],
                exec: { command: 'mkdir -p out && cp src/m out/m' },
                inputs: { files: ['src/m'] }, outputs: { files: ['out/**'] }, cache: true,
              },
              types: {
                dependsOn: ['mid'],
                exec: { command: 'mkdir -p dist/m/types && for f in src/t*; do cmp -s $f dist/m/types/$(basename $f).d || cp $f dist/m/types/$(basename $f).d; done' },
                inputs: { files: ['src/t*'] }, outputs: { files: ['dist/m/types/**'] }, cache: true,
              },
            },
          }
        `,
      })
      const off = { localRead: true, localWrite: false, remoteRead: false, remoteWrite: false }
      expect((await run({ cwd: root, tasks: ['types'], log: silent, cache: off })).ok).toBe(true)
      expect((await run({ cwd: root, tasks: ['types'], log: silent })).ok).toBe(true)
      await rm(path.join(app, 'dist'), { recursive: true })
      expect((await run({ cwd: root, tasks: ['types'], log: silent })).ok).toBe(true)
      expect(tree(app)).toEqual([
        ['dist/m/types/ta.d', 'TA'],
        ['dist/o', 'X'],
      ])
    },
    TIMEOUT,
  )
})

// Another machine ran post (a distributed run): its landing spares every
// file an upstream's glob covers, and only its own entries told a stray
// from its upstream's files. A stray an unsaved run left, which no entry
// here holds, stayed beside the landed files, green (2026-12-03).
describe('overlapping outputs: a landing from another machine', () => {
  let root: string
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  /** Runs each task in its own tree, as a worker does, saves it and lands it here. */
  const far = (worker: string): string => `{ executor(ctx) { return {
  name: 'far',
  capabilities: { remote: true },
  execute: async (req) => {
    const { cpSync, mkdirSync } = await import('node:fs')
    const at = ${JSON.stringify(worker)} + '/' + req.taskId.split('#')[0]
    mkdirSync(at, { recursive: true })
    cpSync(req.cwd + '/src', at + '/src', { recursive: true, force: true })
    const ran = Bun.spawnSync(['sh', '-c', req.command], { cwd: at })
    const key = crypto.randomUUID().replaceAll('-', '').slice(0, 16)
    const task = (projectDir) => ({ id: req.taskId, projectDir, command: req.command, outputs: req.outputs })
    await ctx.artifacts.save(key, task(at), { output: [], durationMs: 1 })
    await ctx.artifacts.restore(key, task(req.cwd))
    return { exitCode: ran.exitCode, durationMs: 1, stdout: '', stderr: '', violations: [] }
  },
} } }`

  it(
    "takes away a stray of a run this cache never saw, under an upstream's outputs",
    async () => {
      root = await additive({ prefix: 'vx-ovl-landing-' })
      const app = await addProject(root, 'app', {
        files: { 'src/g': 'G', 'src/m/q': 'Q', 'src/p/x': 'X', 'src/p/y': 'Y' },
        config: `
          export default {
            tasks: {
              gen: {
                exec: { command: 'mkdir -p dist && cp src/g dist/g.txt' },
                inputs: { files: ['src/g'] }, outputs: { files: ['dist'] }, cache: true,
              },
              mid: {
                dependsOn: ['gen'],
                exec: { command: 'mkdir -p dist/m && cp src/m/q dist/m/q.m' },
                inputs: { files: ['src/m/**'] }, outputs: { files: ['dist/m'] }, cache: true,
              },
              post: {
                dependsOn: ['mid'],
                exec: { command: 'rm -rf dist/m/post; mkdir -p dist/m/post && for f in src/p/*; do cp $f dist/m/post/$(basename $f).txt; done' },
                inputs: { files: ['src/p/**'] }, outputs: { files: ['dist/m/post'] }, cache: true,
              },
            },
          }
        `,
      })
      expect((await run({ cwd: root, tasks: ['gen'], log: silent })).ok).toBe(true)
      // The rest on a copy of this cache, which keeps no entry, row or stamp of them.
      cpSync(path.join(root, '.vx/cache'), path.join(root, '.elsewhere'), { recursive: true })
      const dir = process.env['VX_CACHE_DIR']
      process.env['VX_CACHE_DIR'] = path.join(root, '.elsewhere')
      try {
        expect((await run({ cwd: root, tasks: ['post'], log: silent })).ok).toBe(true)
      } finally {
        if (dir === undefined) delete process.env['VX_CACHE_DIR']
        else process.env['VX_CACHE_DIR'] = dir
      }
      await writeLocalWorkspace(root, [pluginSource('org/far', far(path.join(root, '.worker')))])
      const config = path.join(root, '.vx/workspace.mjs')
      const plain = await Bun.file(config).text()
      const ruled = plain.replace(/ \}\n$/, ', run: { rules: { exclusiveOutputs: false } } }\n')
      expect(ruled).not.toBe(plain)
      await Bun.write(config, ruled)
      await rm(path.join(app, 'src', 'p', 'x'))
      await writeFile(path.join(app, 'src', 'm', 'q'), 'Q2')
      const landed = await run({ cwd: root, tasks: ['post'], log: silent })
      // No entry here holds the far runs' files: `gen`'s restore takes them.
      expect(statusOf(landed)).toEqual({
        gen: 'cache-hit+restored',
        mid: 'success',
        post: 'success',
      })
      expect(tree(app)).toEqual([
        ['dist/g.txt', 'G'],
        ['dist/m/post/y.txt', 'Y'],
        ['dist/m/q.m', 'Q2'],
      ])
      // Saved: a hit of the same key lays the same tree.
      const hit = await run({ cwd: root, tasks: ['post'], log: silent })
      expect(statusOf(hit).post).toStartWith('cache-hit')
    },
    TIMEOUT,
  )
})

it(
  'a hit restored before its dependency ended, in a run with an additive pair',
  async () => {
    // The dependency's outcome is not there yet: read as one, the task ended
    // in an internal error on this run and every one after it.
    const task = (command: string, dependsOn: string) =>
      `{ dependsOn: [${dependsOn}], exec: { command: '${command}' }, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true }`
    const root = await additive({ prefix: 'vx-ovl-early-' })
    const lib = await addProject(root, 'lib', {
      files: { 'src/a': 'L' },
      config: `export default { tasks: { build: ${task('mkdir -p dist && cp src/a dist/lib.js', '')} } }`,
    })
    const app = await addProject(root, 'app', {
      files: { 'src/a': 'A' },
      config: `export default { tasks: {
        build: ${task('mkdir -p dist && cat src/a ../lib/dist/lib.js > dist/app.js', "'lib#build'")},
        types: ${task('cp src/a dist/app.d.ts', "'build'")},
      } }`,
    })
    try {
      expect((await run({ cwd: root, tasks: ['types'], log: silent })).ok).toBe(true)
      const built = [tree(lib), tree(app)]
      for (let i = 0; i < 2; i++) {
        await rm(path.join(lib, 'dist'), { recursive: true })
        await rm(path.join(app, 'dist'), { recursive: true })
        const again = await run({ cwd: root, tasks: ['types'], log: silent })
        expect([again.ok, again.outcomes.map((o) => o.status.startsWith('cache-hit'))]).toEqual([
          true,
          [true, true, true],
        ])
        expect([tree(lib), tree(app)]).toEqual(built)
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
  TIMEOUT,
)

// Both entries hold `dist/u` as it lies: a file two tasks wrote with the same
// bytes is still the first one's, before the second runs again and in the
// first one's own entry.
describe('overlapping outputs: a dependant that writes an upstream file again', () => {
  const pair = (clean: string): string => `
    export default {
      tasks: {
        one: {
          exec: { command: 'mkdir -p dist; cp src/a.txt dist/a; cmp -s src/u.txt dist/u || cp src/u.txt dist/u' },
          inputs: { files: ['src/**'] }, outputs: { files: ['dist/**']${clean} }, cache: true,
        },
        two: {
          dependsOn: ['one'], exec: { command: 'sh two.sh' },
          inputs: { files: ['two.sh'] }, outputs: { files: ['dist/**'] }, cache: true,
        },
      },
    }
  `
  let root: string
  let app: string
  const setUp = async (clean: string): Promise<void> => {
    root = await additive({ prefix: 'vx-overlap-again-' })
    app = await addProject(root, 'app', {
      files: { 'src/a.txt': '1', 'src/u.txt': 'u', 'two.sh': 'touch dist/u' },
      config: pair(clean),
    })
  }
  const vx = async (task: string): Promise<string[]> => {
    const r = await run({ cwd: root, tasks: [task], log: silent })
    expect(r.ok).toBe(true)
    return readdirSync(path.join(app, 'dist')).sort()
  }
  afterEach(() => rm(root, { recursive: true, force: true }))

  it(
    "an edit of the dependant leaves the upstream's files",
    async () => {
      await setUp('')
      expect(await vx('two')).toEqual(['a', 'u'])
      await writeFile(path.join(app, 'two.sh'), 'echo 3 > dist/c')
      expect(await vx('two')).toEqual(['a', 'c', 'u'])
    },
    TIMEOUT,
  )

  it(
    'an upstream with clean: false saves the file as its own',
    async () => {
      await setUp(', clean: false')
      await vx('two')
      await writeFile(path.join(app, 'src/a.txt'), '2')
      expect(await vx('two')).toEqual(['a', 'u'])
      await rm(path.join(app, 'dist'), { recursive: true })
      expect(await vx('one')).toEqual(['a', 'u'])
    },
    TIMEOUT,
  )
})

// Cleared in part (its upstream's file, known by globs alone, stayed), the
// tool's state file told of pages that were gone.
it(
  'overlapping outputs: an incremental task beside an uncached one keeps each file it wrote',
  async () => {
    const root = await additive({ prefix: 'vx-overlap-half-' })
    const app = await addProject(root, 'app', {
      files: {
        'src/a': '1',
        'src/b': '1',
        't.txt': 't',
        'pages.sh': `
          touch dist/.pages
          for f in dist/*.html; do n=$(basename $f .html); [ -f src/$n ] || rm -f $f; done
          for f in src/*; do n=$(basename $f)
            grep -qx "$n $(cat $f)" dist/.pages || cp $f dist/$n.html
          done
          for f in src/*; do echo "$(basename $f) $(cat $f)"; done > dist/.pages
        `,
      },
      config: `export default { tasks: {
        types: {
          exec: { command: 'mkdir -p dist; cmp -s t.txt dist/t.d.ts || cp t.txt dist/t.d.ts' },
          inputs: { files: ['t.txt'] }, outputs: { files: ['dist/**'], clean: false },
        },
        pages: {
          dependsOn: ['types'], exec: { command: 'sh pages.sh' },
          inputs: { files: ['src/**', 'pages.sh'] }, outputs: { files: ['dist/**'], clean: false }, cache: true,
        },
      } }`,
    })
    const pages = async (): Promise<string[]> => {
      expect((await run({ cwd: root, tasks: ['pages'], log: silent })).ok).toBe(true)
      return readdirSync(path.join(app, 'dist'))
        .filter((f) => f.endsWith('.html'))
        .sort()
    }
    try {
      expect(await pages()).toEqual(['a.html', 'b.html'])
      await rm(path.join(app, 'src/b'))
      await writeFile(path.join(app, 'src/c'), '1')
      expect(await pages()).toEqual(['a.html', 'c.html'])
      await writeFile(path.join(app, 'src/c'), '2')
      expect(await pages()).toEqual(['a.html', 'c.html'])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
  TIMEOUT,
)

// Its folders' dates were noted while the step stood, and vouched for its file after it.
it(
  'overlapping outputs: a step taken out of the config leaves no file in what it added to',
  async () => {
    const root = await additive({ prefix: 'vx-overlap-dropped-' })
    const config = (page: boolean): string => `export default { tasks: {
      build: { exec: { command: 'mkdir -p dist; cp src/* dist/' },
        inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true },
      ${
        page
          ? `page: { dependsOn: ['build'], exec: { command: 'cp page dist/old.html' },
        inputs: { files: ['page'] }, outputs: { files: ['dist/*.html'] }, cache: true },`
          : ''
      }
      deploy: { dependsOn: ['${page ? 'page' : 'build'}'], exec: { command: 'ls dist > site.txt' },
        inputs: { files: [] }, outputs: { files: ['site.txt'] }, cache: true } } }`
    const app = await addProject(root, 'app', {
      files: { 'src/a.js': '1', page: 'p' },
      config: config(true),
    })
    const deploy = async (): Promise<string> => {
      expect((await run({ cwd: root, tasks: ['deploy'], log: silent })).ok).toBe(true)
      return readFileSync(path.join(app, 'site.txt'), 'utf8')
    }
    try {
      expect(await deploy()).toBe('a.js\nold.html\n')
      // Past the racy window, so the run notes the folders' dates.
      await Bun.sleep(2 * OUTPUT_DIRS_RACY_MS)
      await deploy()
      await writeFile(path.join(app, 'vx.config.mjs'), config(false))
      expect(await deploy()).toBe('a.js\n')
      expect(readdirSync(path.join(app, 'dist'))).toEqual(['a.js'])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
  TIMEOUT,
)

// Up to date, neither the task it adds to nor the one between told it what that
// one held, and it kept every file it found.
it(
  'overlapping outputs: a task past a middle one that adds nothing drops its renamed page',
  async () => {
    const root = await additive({ prefix: 'vx-overlap-middle-' })
    const app = await addProject(root, 'app', {
      files: { 'src/a.js': '1', page: 'old' },
      config: `export default { tasks: {
        build: { exec: { command: 'mkdir -p dist; cp src/* dist/' },
          inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true },
        map: { dependsOn: ['build'], exec: { command: 'mkdir -p maps; echo m > maps/m' },
          inputs: { files: ['src/**'] }, outputs: { files: ['maps/**'] }, cache: true },
        page: { dependsOn: ['map'], exec: { command: 'cp page dist/$(cat page).html' },
          inputs: { files: ['page'] }, outputs: { files: ['dist/*.html'] }, cache: true } } }`,
    })
    const dist = async (): Promise<string[]> => {
      expect((await run({ cwd: root, tasks: ['page'], log: silent })).ok).toBe(true)
      return readdirSync(path.join(app, 'dist')).sort()
    }
    try {
      expect(await dist()).toEqual(['a.js', 'old.html'])
      // Past the racy window, so the next run settles what is up to date in place.
      await Bun.sleep(2 * OUTPUT_DIRS_RACY_MS)
      await dist()
      await writeFile(path.join(app, 'page'), 'new')
      expect(await dist()).toEqual(['a.js', 'new.html'])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
  TIMEOUT,
)

// The run had no `types`, so the tests saw its pages of an earlier run, and that
// result was saved.
describe('overlapping outputs: a run without the later writer', () => {
  const LIST = 'cat t; mkdir -p out; (cd dist && find . -type f | sort) > out/list'
  const workspace = async (
    typesAfter: string,
    ignore: string,
  ): Promise<{ root: string; app: string; seen: () => Promise<string[]> }> => {
    const root = await additive({ prefix: 'vx-overlap-alone-' })
    await writeFile(path.join(root, '.gitignore'), ignore)
    await addProject(root, 'lib', {
      config: `export default { tasks: {
        types: { dependsOn: ['app#test'] } } }`,
    })
    const app = await addProject(root, 'app', {
      files: { 'src/a': '1', t: '1' },
      config: `export default { tasks: {
        build: { exec: { command: 'mkdir -p dist; echo b > dist/index' },
          inputs: { files: [] }, outputs: { files: ['dist/**'] }, cache: true },
        test: { dependsOn: ['build'], exec: { command: ${JSON.stringify(LIST)} },
          inputs: { files: ['t'] }, outputs: { files: ['out/**'] }, cache: true },
        types: { dependsOn: ['build', ${typesAfter}],
          exec: { command: 'for f in src/*; do mkdir -p dist/types/$(basename $f); cp $f dist/types/$(basename $f)/page; done' },
          inputs: { files: ['src/**'] }, outputs: { files: ['dist/types/**'] }, cache: true } } }`,
    })
    const seen = async (): Promise<string[]> =>
      (await readFile(path.join(app, 'out/list'), 'utf8')).trim().split('\n')
    return { root, app, seen }
  }
  const go = async (root: string, tasks: string[]): Promise<void> => {
    expect((await run({ cwd: root, tasks, log: silent })).ok).toBe(true)
  }

  it(
    'a task before it sees none of its files, whatever lies between them',
    async () => {
      const { root, app, seen } = await workspace(`'lib#types'`, 'dist\nout\n.vx\n')
      try {
        gitInitCommit(root)
        await go(root, ['app#types'])
        await writeFile(path.join(app, 't'), '2')
        await go(root, ['app#test'])
        expect(await seen()).toEqual(['./index'])
        await go(root, ['app#types'])
        expect(readdirSync(path.join(app, 'dist')).sort()).toEqual(['index', 'types'])
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )

  it(
    'a page the next commit is to hold stays',
    async () => {
      const { root, app } = await workspace(`'test'`, 'out\n.vx\n')
      try {
        await go(root, ['app#types'])
        gitInitCommit(root)
        await writeFile(path.join(app, 'src/new'), '1')
        await go(root, ['app#types'])
        await writeFile(path.join(app, 't'), '2')
        await go(root, ['app#test'])
        expect(readdirSync(path.join(app, 'dist/types')).sort()).toEqual(['a', 'new'])
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )

  it(
    'CONTROL: the files of a task that need not wait for it stay',
    async () => {
      const { root, app } = await workspace(`'build'`, 'dist\nout\n.vx\n')
      try {
        gitInitCommit(root)
        await go(root, ['app#test', 'app#types'])
        await writeFile(path.join(app, 't'), '2')
        await go(root, ['app#test'])
        expect(readdirSync(path.join(app, 'dist')).sort()).toEqual(['index', 'types'])
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )
})

// It has no entry to name the version file of the last run, and `bundle` was
// saved with it.
it(
  'overlapping outputs: an uncached last step hands a task before it none of its old files',
  async () => {
    const root = await additive({ prefix: 'vx-overlap-uncached-last-' })
    const app = await addProject(root, 'app', {
      files: { src: '1', t: '1' },
      config: `const cached = (command, files, out, dependsOn = []) => ({ dependsOn, cache: true,
          exec: { command }, inputs: { files }, outputs: { files: [out] } })
        export default { tasks: {
          build: cached('mkdir -p dist; cp src dist/index', ['src'], 'dist/**'),
          docs: cached('mkdir -p dist/docs; echo d > dist/docs/page', [], 'dist/docs/**', ['build']),
          bundle: cached('cat t; mkdir -p out; ls dist > out/list', ['t'], 'out/**', ['build']),
          stamp: { dependsOn: ['bundle', 'docs'], outputs: { files: ['dist/**', 'zip/**'] },
            exec: { command: 'mkdir -p zip; echo z > zip/z; echo v > dist/version; echo m >> dist/docs/page' } } } }`,
    })
    const bundled = async (tasks: string[], more = {}): Promise<string[]> => {
      expect((await run({ cwd: root, tasks, log: silent, ...more })).ok).toBe(true)
      const list = (await readFile(path.join(app, 'out/list'), 'utf8')).trim().split('\n')
      return list.filter((f) => f !== 'docs')
    }
    try {
      expect(await bundled(['app#stamp'])).toEqual(['index'])
      await writeFile(path.join(app, 't'), '2')
      expect(await bundled(['app#stamp'])).toEqual(['index'])
      // What the tasks it adds to made stays, built again or not.
      expect(readdirSync(path.join(app, 'dist')).sort()).toEqual(['docs', 'index', 'version'])
      // One it wrote into is the other task's.
      const [note] = new Bun.Glob('.vx/cache/kept/*.added').scanSync({ cwd: root, dot: true })
      expect(JSON.parse(readFileSync(path.join(root, note!), 'utf8'))).toEqual([
        [path.relative(root, path.join(app, 'dist/version')), expect.any(String)],
      ])
      await bundled(['app#stamp'], { excludeDependencies: 'all' })
      await writeFile(path.join(app, 't'), '2b')
      expect(await bundled(['app#bundle'])).toEqual(['index'])
      await writeFile(path.join(app, 'src'), '2')
      expect(await bundled(['app#stamp'])).toEqual(['index'])
      expect(readdirSync(path.join(app, 'dist')).sort()).toEqual(['docs', 'index', 'version'])
      await writeFile(path.join(app, 't'), '3')
      expect(await bundled(['app#bundle'])).toEqual(['index'])
      // No other task writes there, and nothing in this run makes it again.
      expect(readdirSync(path.join(app, 'zip'))).toEqual(['z'])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
  TIMEOUT,
)

// What another of its entries left was cleared after the restore alone, so the
// file stood where this entry's folder goes, and the folder where its file does.
it(
  'overlapping outputs: a second task whose file becomes a folder, and back, is restored',
  async () => {
    const root = await additive({ prefix: 'vx-overlap-kind-' })
    const app = await addProject(root, 'app', {
      files: { src: 'file' },
      config: `export default { tasks: {
        base: { cache: true, exec: { command: 'mkdir -p docs; echo b > docs/base' },
          inputs: { files: [] }, outputs: { files: ['docs/**'] } },
        docs: { dependsOn: ['base'], cache: true, exec: { command: 'rm -rf docs/latest; ' +
            'if [ $(cat src) = file ]; then echo 1 > docs/latest; else mkdir -p docs/latest/sub; echo 2 > docs/latest/page; fi' },
          inputs: { files: ['src'] }, outputs: { files: ['docs/**'] } },
        extra: { dependsOn: ['docs'], cache: true, exec: { command: 'if [ -d docs/latest ]; then echo e > docs/latest/extra; fi' },
          inputs: { files: [] }, outputs: { files: ['docs/**'] } } } }`,
    })
    const shape = async (src: string): Promise<string[]> => {
      await writeFile(path.join(app, 'src'), src)
      expect((await run({ cwd: root, tasks: ['app#extra'], log: silent })).ok).toBe(true)
      // An empty folder is in no entry of a task that shares its outputs.
      const found = readdirSync(path.join(app, 'docs'), { recursive: true }).map(String)
      return found.filter((f) => f !== 'latest/sub').sort()
    }
    try {
      for (let i = 0; i < 2; i++) {
        expect(await shape('file')).toEqual(['base', 'latest'])
        expect(await shape('folder')).toEqual(['base', 'latest', 'latest/extra', 'latest/page'])
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
  TIMEOUT,
)

// Its key folds the files git holds under its outputs, and could not read the folder.
it(
  'overlapping outputs: a task runs after one that made a folder of a committed file',
  async () => {
    const root = await additive({ prefix: 'vx-overlap-committed-kind-' })
    const app = await addProject(root, 'app', {
      files: { 'docs/latest': '1' },
      config: `export default { tasks: {
        docs: { cache: true, exec: { command: 'rm -rf docs/latest; mkdir docs/latest; echo 2 > docs/latest/page' },
          inputs: { files: [] }, outputs: { files: ['docs/**'] } },
        stamp: { dependsOn: ['docs'], cache: true, exec: { command: 'echo b > docs/base' },
          inputs: { files: [] }, outputs: { files: ['docs/**'] } } } }`,
    })
    try {
      gitInitCommit(root)
      expect((await run({ cwd: root, tasks: ['app#stamp'], log: silent })).ok).toBe(true)
      expect(readdirSync(path.join(app, 'docs')).sort()).toEqual(['base', 'latest'])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
  TIMEOUT,
)

// Read through the link, the page seemed there: each run laid git's for the first
// task, took it away again and saved neither. A clean checkout holds it there too.
it(
  'overlapping outputs: a task is saved beside a committed folder that is now a link',
  async () => {
    const root = await additive({ prefix: 'vx-overlap-link-' })
    const app = await addProject(root, 'app', {
      files: { a: '1', b: 'folder' },
      config: `const task = (command, file, dependsOn = []) => ({ dependsOn, cache: true,
          exec: { command }, inputs: { files: [file] }, outputs: { files: ['dist/**'] } })
        export default { tasks: {
          docs: task('mkdir -p dist/v2; cat a > dist/v2/a; echo same > dist/v2/page', 'a'),
          stamp: task('rm -rf dist/by; if [ $(cat b) = folder ]; then mkdir dist/by; ' +
            'echo same > dist/by/page; else ln -s v2 dist/by; fi', 'b', ['docs']) } }`,
    })
    const built = async (): Promise<string[]> =>
      (await run({ cwd: root, tasks: ['app#stamp'], log: silent })).outcomes.map((o) => o.status)
    try {
      await built()
      gitInitCommit(root)
      await writeFile(path.join(app, 'b'), 'link')
      await built()
      await writeFile(path.join(app, 'a'), '2')
      for (let i = 0; i < 2; i++) await built()
      // The second removes that page, which no hit does.
      expect(await built()).toEqual(['cache-hit', 'success'])
      expect(readFileSync(path.join(app, 'dist/by/a'), 'utf8')).toBe('2')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
  TIMEOUT,
)

// Its entry holds what a clean checkout's does.
it(
  'overlapping outputs: a page its task no longer writes comes back from behind a link',
  async () => {
    const root = await additive({ prefix: 'vx-overlap-own-link-' })
    const app = await addProject(root, 'app', {
      files: { a: 'folder' },
      config: `const task = (command, files, dependsOn = []) => ({ dependsOn, cache: true,
          exec: { command }, inputs: { files }, outputs: { files: ['dist/**'] } })
        export default { tasks: {
          docs: task('mkdir -p dist/v2; echo same > dist/v2/page; case $(cat a) in folder) mkdir -p dist/by; ' +
            'echo same > dist/by/page;; link) rm -rf dist/by; ln -s v2 dist/by;; esac', ['a']),
          stamp: task('echo s > dist/stamp', [], ['docs']) } }`,
    })
    const built = async (): Promise<string[]> =>
      (await run({ cwd: root, tasks: ['app#stamp'], log: silent })).outcomes.map((o) => o.status)
    try {
      await built()
      gitInitCommit(root)
      await writeFile(path.join(app, 'a'), 'link')
      await built()
      await writeFile(path.join(app, 'a'), 'neither')
      await built()
      expect(await built()).toEqual(['cache-hit', 'cache-hit'])
      expect(readdirSync(path.join(app, 'dist/by'))).toEqual(['page'])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
  TIMEOUT,
)

// The step before keeps files and has no list of them, so all its globs name
// counted as its own: the page of a run that saved nothing stayed for good.
it.each([
  ['saved nothing once', true, ['5', '6 no', '7', '8', '9 no', '5']],
  ['is never saved', false, ['1', '2', '3']],
])(
  'overlapping outputs: no old page stays of a task that %s behind an uncached one that keeps',
  async (_, cache, steps) => {
    const root = await additive({ prefix: 'vx-overlap-unsaved-' })
    const app = await addProject(root, 'app', {
      files: { src: '0' },
      config: `export default { tasks: {
        copy: { exec: { command: 'mkdir -p dist; echo a > dist/logo' }, inputs: { files: [] },
          outputs: { files: ['dist/**'], clean: false } },
        build: { dependsOn: ['copy'], cache: ${cache}, exec: { command: 'cp src dist/p$(cat src)' },
          inputs: { files: ['src'] }, outputs: { files: ['dist/**'] } } } }`,
    })
    try {
      let last: string | undefined
      for (const step of steps) {
        const [src, no] = step.split(' ')
        await writeFile(path.join(app, 'src'), src!)
        const flags = no === undefined ? {} : { cacheFlags: { noCache: true } }
        const r = await run({ cwd: root, tasks: ['app#build'], log: silent, ...flags })
        expect(readdirSync(path.join(app, 'dist')).sort(), step).toEqual(['logo', `p${src}`])
        last = r.outcomes.find((o) => o.node.id === 'app#build')?.status
      }
      expect(last).toBe(cache ? 'cache-hit' : 'success')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
  TIMEOUT,
)

// The last step dates every file under its globs anew: the note of what the
// middle one added follows, or its old page read as another task's.
it(
  'overlapping outputs: no old page stays of an uncached task between two that keep',
  async () => {
    const root = await additive({ prefix: 'vx-overlap-middle-' })
    const app = await addProject(root, 'app', {
      files: { src: '0' },
      config: `const task = (command, files, dependsOn, clean) => ({ dependsOn, exec: { command },
          inputs: { files }, outputs: { files: ['dist/**'], clean } })
        export default { tasks: {
          copy: task('mkdir -p dist; echo a > dist/logo', [], [], false),
          build: task('cp src dist/p$(cat src)', ['src'], ['copy'], true),
          stamp: task('echo s > dist/stamp', [], ['build'], false) } }`,
    })
    try {
      for (const src of ['1', '2', '3']) {
        await writeFile(path.join(app, 'src'), src)
        await run({ cwd: root, tasks: ['app#stamp'], log: silent })
        expect(readdirSync(path.join(app, 'dist')).sort()).toEqual(['logo', `p${src}`, 'stamp'])
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
  TIMEOUT,
)
