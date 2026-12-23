// `vx watch`'s loop rules — the silent-when-wrong kind. A missed re-run does
// not fail; it simply never happens, and the loop keeps printing that it is
// watching. Two recorded defects route through this file, both of that shape:
// the dropped-event race that was called a timing flake three times and had its
// timeout raised twice before being root-caused (the event was LOST, so more
// time could never help), and the config-worker deadline that exists because a
// worker the OS kills fires no `error` event and its caller waits forever.

import { mkdir, mkdtemp, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import fs, { chmodSync, existsSync, statSync } from 'node:fs'
import os from 'node:os'
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import path from 'node:path'
import { watchCmd } from '../src/cli/watch.js'
import { pendingAfterCycle } from '../src/cli/watch-loop.js'
import { firstFrom, sweepConfigs } from '../src/cli/watch-set.js'
import { discoverCliProjects } from '../src/cli/workspace-config.js'
import {
  isIgnoredWatchPath,
  makeRootEventFilter,
  makeWatchIgnore,
} from '../src/cli/watch-filter.js'
import {
  armWatcher,
  modifiedBefore,
  pollWatcher,
  realDir,
  WATCH_PROBE,
} from '../src/cli/watch-fs.js'
import { fsClockNow } from '../src/memo/index.js'
import { watchProbeDelivered } from './helpers/watch-events.js'
import { edgesSource, packagesSource, PLUGIN_IMPORT, pluginSource } from './helpers/plugin.js'
import { lock } from './helpers/orchestrator.js'
import { addProject, makeWorkspace } from './helpers/workspace.js'
import { writeLocalWorkspace } from './helpers/local-workspace.js'

const BIN = path.resolve(import.meta.dir, 'helpers', 'vx-locked.ts')
import { skipAsRoot } from './helpers/nonroot-gate.js'
import { NOT_CI } from './helpers/watch-loop.js'
import { SANDBOX_WORKSPACE } from './helpers/core-index.js'

describe('the ignore filter', () => {
  // Every project dir is watched RECURSIVELY, so without this a `bun install`
  // re-runs the graph on every file it writes — and vx's own `.vx/cache` writes
  // trigger a cycle that writes to `.vx/cache` again.
  it.each([
    ['node_modules at the root', 'node_modules/pkg/index.js'],
    ['node_modules NESTED under a package', 'packages/a/node_modules/pkg/index.js'],
    ['a .git internal write', '.git/refs/heads/main'],
    ['vx’s own cache', '.vx/cache/abcdef.tar.zst'],
    ['a nested .vx dir', 'packages/a/.vx/cache/x'],
    ['an editor swap file', 'packages/a/src/index.ts~'],
    ['a restore staging file', '.vx/tmp/l8q-0/1'],
    ['the ignore file the cache writes', '.vx/.gitignore'],
  ])('ignores %s', (_label, rel) => {
    expect(isIgnoredWatchPath(rel.split('/').join(path.sep))).toBe(true)
  })

  it.each([
    ['ordinary source', 'packages/a/src/index.ts'],
    // Gitignored, it starts no cycle by the git filter; core names no language.
    ['a tsbuildinfo', 'packages/a/tsconfig.tsbuildinfo'],
    ['a root lockfile', 'pnpm-lock.yaml'],
    ['a config', 'packages/a/vx.config.ts'],
    ['a project ignore file', 'packages/a/.gitignore'],
    // The segment rule is not a substring rule: a file whose NAME merely
    // contains an ignored word is real source and must still trigger.
    ['a file named after node_modules', 'packages/a/src/node_modules-shim.ts'],
    ['a file named after .git', 'packages/a/src/dot.gitignore-parser.ts'],
    // Suffix rules anchor at the END: `~` mid-name is not a swap file.
    ['a tilde mid-name', 'packages/a/src/a~b.ts'],
  ])('does NOT ignore %s', (_label, rel) => {
    expect(isIgnoredWatchPath(rel.split('/').join(path.sep))).toBe(false)
  })
})

describe('a committed file under a declared output is an edit (2026-10-14)', () => {
  it('git tracks it, so it is never an output and its edit re-keys the task', () => {
    const dir = path.resolve('/w/app')
    const outputs = new Map([[dir, [['data/**']]]])
    const tracked = new Set([path.join(dir, 'data/sponsors.json'), path.join(dir, 'data/sub')])
    const ignore = makeWatchIgnore('/w/.vx', outputs, new Map(), tracked)
    expect([
      ignore(dir, 'data/sponsors.json'),
      // A submodule is tracked as its gitlink alone.
      ignore(dir, 'data/sub/x.txt'),
      // CONTROL: an untracked file there is the task's own write.
      ignore(dir, 'data/gen.json'),
    ]).toEqual([false, false, true])
  })
})

describe("a path some task reads is never ignored as another task's output (item 946)", () => {
  it('an input under a declared output still counts; an output nobody reads does not', () => {
    const dir = path.resolve('/w/app')
    const outputs = new Map([[dir, [['src/**', 'dist/**']]]])
    const ignore = makeWatchIgnore('/w/.vx', outputs, new Map([[dir, [['src/**', '!src/*.md']]]]))
    expect([ignore(dir, 'src/a.txt'), ignore(dir, 'dist/out.txt')]).toEqual([false, true])
    // CONTROL: without the input map, the same output hides the same path.
    expect(makeWatchIgnore('/w/.vx', outputs)(dir, 'src/a.txt')).toBe(true)
  })

  it("a task's own outputs are no input of it, and stay one of a task that reads them", () => {
    // turbo() reads `**/*` by default: its own `dist/` write re-ran every save once more.
    const dir = path.resolve('/w/app')
    const outputs = new Map([[dir, [['dist/**']]]])
    const own = makeWatchIgnore('/w/.vx', outputs, new Map([[dir, [['**/*', '!dist/**']]]]))
    // `dist` itself too: the clean before a miss prunes it and the task re-creates it.
    expect([own(dir, 'dist/a.js'), own(dir, 'dist'), own(dir, 'src/a.js')]).toEqual([
      true,
      true,
      false,
    ])
    // Another task reading `dist/**` (a bundle check) keeps the write an edit.
    const read = makeWatchIgnore(
      '/w/.vx',
      outputs,
      new Map([[dir, [['**/*', '!dist/**'], ['dist/**']]]]),
    )
    expect(read(dir, 'dist/a.js')).toBe(false)
  })

  it('the poller walks an output directory that holds inputs, and skips one that cannot', () => {
    const dir = path.resolve('/w/app')
    const skip = makeWatchIgnore(
      '/w/.vx',
      new Map([[dir, [['src/**/*.js', 'dist/**']]]]),
      new Map([[dir, [['src/**/*.ts', '!src/**/*.js', '!dist/**'], ['*.json']]]]),
      new Set([path.join(dir, 'gen', 'keep.txt')]),
    )
    expect(skip(dir, 'src', true)).toBe(false)
    expect(skip(dir, 'dist', true)).toBe(true)
    expect(skip(dir, 'node_modules', true)).toBe(true)
    // `*.json` reaches no subdirectory.
    expect(skip(dir, 'out', true)).toBe(false)
    const outOnly = makeWatchIgnore(
      '/w/.vx',
      new Map([[dir, [['out/**', 'gen/**']]]]),
      new Map([[dir, [['*.json']]]]),
      new Set([path.join(dir, 'gen', 'keep.txt')]),
    )
    expect(outOnly(dir, 'out', true)).toBe(true)
    // A tracked file under it is an edit, so the directory is walked.
    expect(outOnly(dir, 'gen', true)).toBe(false)
  })
})

describe("a task's own outputs are not edits, a bracket a class or, escaped, a route", () => {
  it('ignores a write the glob matches and not one it does not', () => {
    const dir = path.join(os.tmpdir(), 'vx-watch-route')
    const ignore = makeWatchIgnore(
      path.join(dir, '.vx'),
      new Map([[dir, [['app/\\[id\\]/*.js', 'lib/[ab]/*.js']]]]),
    )
    expect([
      ignore(dir, 'app/[id]/x.js'),
      ignore(dir, 'app/i/x.js'),
      ignore(dir, 'lib/a/x.js'),
      ignore(dir, 'lib/[ab]/x.js'),
    ]).toEqual([true, false, true, false])
  })
})

describe('the ignore filter follows the RESOLVED cache dir, not the .vx literal', () => {
  // `cacheDir` is a shipped `defineWorkspace` field. Point it out of `.vx/` and
  // the hard-coded segment list stops covering it, so vx's own cache writes land
  // in a watched subtree and every cycle triggers the next one. Measured through
  // the real loop before the fix: ONE edit kicked it, then 22 more cycles fired
  // during 6 seconds of TOTAL silence (~3.7 re-runs/second, indefinitely). The
  // default `.vx` cache settles at 0 in the same harness — that control is what
  // makes this the cache dir rather than the loop.
  const root = path.resolve(path.sep, 'ws')
  const proj = path.join(root, 'packages', 'app')

  it.each([
    ['the cache dir itself', path.join(root, 'build', 'vxcache')],
    ['a cache dir inside a project', path.join(proj, '.cache')],
  ])('ignores writes under %s', (_label, cacheDir) => {
    const ignore = makeWatchIgnore(cacheDir)
    expect(ignore(root, path.relative(root, path.join(cacheDir, 'cache.db')))).toBe(true)
    expect(ignore(root, path.relative(root, path.join(cacheDir, 'ab', 'cd.tar.zst')))).toBe(true)
  })

  it("drops a task's own declared outputs, under either watcher, and nothing beside them", () => {
    // A cycle that writes `dist/` must not be taken for an edit: without
    // this every edit costs a second run that reports "up-to-date".
    const proj = path.join(root, 'packages', 'app')
    const ignore = makeWatchIgnore(
      path.join(root, '.vx', 'cache'),
      new Map([
        [proj, [['dist/**', 'out.txt']]],
        [root, [['generated/*.json']]], // outputs.workspaceFiles, root-relative
      ]),
    )
    // per-project watcher: paths relative to the project dir
    expect(ignore(proj, path.join('dist', 'index.js'))).toBe(true)
    expect(ignore(proj, 'out.txt')).toBe(true)
    expect(ignore(proj, path.join('src', 'index.ts'))).toBe(false)
    expect(ignore(proj, 'out.txt.bak')).toBe(false)
    // root watcher: paths relative to the root resolve to the same project
    expect(ignore(root, path.join('packages', 'app', 'dist', 'index.js'))).toBe(true)
    expect(ignore(root, path.join('packages', 'app', 'src', 'index.ts'))).toBe(false)
    expect(ignore(root, path.join('generated', 'a.json'))).toBe(true)
    // another project's `dist/` is not this project's output
    expect(ignore(root, path.join('packages', 'lib', 'dist', 'index.js'))).toBe(false)
  })

  it('drops the directory that holds an output tree, and its ancestors, but not a sibling', () => {
    // The clean before a miss prunes an emptied `dist`; the task re-creates
    // it and the watcher reports `dist` itself, which `dist/**` never
    // matched — a second cycle per edit (2026-09-10, watch-loop e2e).
    const proj = path.join(root, 'packages', 'app')
    const ignore = makeWatchIgnore(
      path.join(root, '.vx', 'cache'),
      new Map([[proj, [['dist/**', 'build/out/*.js', 'gen', '*.tsbuildinfo']]]]),
    )
    expect(ignore(proj, 'dist')).toBe(true)
    expect(ignore(proj, 'build')).toBe(true)
    // `./dist/**` is `dist/**` (normalizeGlob) — for the tree and its container
    const dotted = makeWatchIgnore(
      path.join(root, '.vx', 'cache'),
      new Map([[proj, [['./dist/**']]]]),
    )
    expect(dotted(proj, path.join('dist', 'index.js'))).toBe(true)
    expect(dotted(proj, 'dist')).toBe(true)
    // Each brace alternative holds its own tree: `{dist,lib}/**` had no
    // fixed prefix, and the re-created `dist` ran a second cycle per edit.
    const braced = makeWatchIgnore(
      path.join(root, '.vx', 'cache'),
      new Map([[proj, [['{./dist,lib}/**', '{out,gen2}/*.js']]]]),
    )
    for (const d of ['dist', 'lib', 'out', 'gen2']) expect(braced(proj, d)).toBe(true)
    expect(braced(proj, 'src')).toBe(false)
    expect(ignore(proj, path.join('build', 'out'))).toBe(true)
    expect(ignore(proj, 'gen')).toBe(true)
    expect(ignore(proj, path.join('gen', 'a.js'))).toBe(true)
    expect(ignore(root, path.join('packages', 'app', 'dist'))).toBe(true)
    // siblings that merely share a prefix, and sources under `build`
    expect(ignore(proj, 'distro')).toBe(false)
    expect(ignore(proj, path.join('build', 'src.ts'))).toBe(false)
    expect(ignore(proj, 'src')).toBe(false)
    // a glob that starts with a pattern has no container: the project dir is not an output
    expect(ignore(root, path.join('packages', 'app'))).toBe(false)
  })

  it('still ignores the .vx default when no override is set', () => {
    const ignore = makeWatchIgnore(path.join(root, '.vx', 'cache'))
    expect(ignore(root, path.join('.vx', 'cache', 'cache.db'))).toBe(true)
  })

  it('does NOT ignore ordinary source — the filter is a containment check', () => {
    // Control: the fix must not degenerate into "ignore the whole workspace".
    // A sibling whose name merely EXTENDS the cache dir is real source.
    const ignore = makeWatchIgnore(path.join(root, 'build', 'vxcache'))
    expect(ignore(proj, path.join('src', 'index.ts'))).toBe(false)
    expect(ignore(root, path.join('build', 'vxcache-notes.md'))).toBe(false)
    expect(ignore(root, path.join('build', 'app.js'))).toBe(false)
  })

  it('resolves relative to the WATCHER, so a project-relative name cannot alias', () => {
    // Each watcher reports names relative to its own dir. Resolving against the
    // wrong base would make `build/vxcache/x` under a PROJECT match the ROOT's
    // cache dir and silently drop real events.
    const ignore = makeWatchIgnore(path.join(root, 'build', 'vxcache'))
    expect(ignore(proj, path.join('build', 'vxcache', 'x'))).toBe(false)
    expect(ignore(root, path.join('build', 'vxcache', 'x'))).toBe(true)
  })

  it('ignores an event naming the relocated cache directory itself', () => {
    // A watcher names a directory it sees created, and the first save
    // creates the cache's: only paths UNDER it were held ignored, so the
    // `abs === cacheAbs` arm could go with the suite green (E-12's sweep).
    const ignore = makeWatchIgnore(path.join(root, 'build', 'vxcache'))
    expect(ignore(root, path.join('build', 'vxcache'))).toBe(true)
    // CONTROL: its parent is not the cache.
    expect(ignore(root, 'build')).toBe(false)
  })
})

describe('a cache dir named through a symlink is still the cache (XP-20)', () => {
  // Watchers report under the real workspace root (cwd is the kernel's
  // path); a `VX_CACHE_DIR` spelled through a link (macOS `/var` ->
  // `/private/var`) never matched it, and the cache's own writes ran cycles.
  let real: string
  let link: string
  beforeEach(async () => {
    const base = fs.realpathSync(await mkdtemp(path.join(os.tmpdir(), 'vx-watch-link-')))
    real = path.join(base, 'real')
    link = path.join(base, 'link')
    await mkdir(path.join(real, 'vxc'), { recursive: true })
    await symlink(real, link)
  })
  afterEach(async () => {
    await rm(path.dirname(real), { recursive: true, force: true })
  })

  it('ignores the cache under the real root, made or not yet made', () => {
    expect(makeWatchIgnore(path.join(link, 'vxc'))(real, path.join('vxc', 'cache.db-wal'))).toBe(
      true,
    )
    expect(makeWatchIgnore(path.join(link, 'new', 'c'))(real, path.join('new', 'c', 'x'))).toBe(
      true,
    )
    // CONTROL: a source file beside it is an edit.
    expect(makeWatchIgnore(path.join(link, 'vxc'))(real, 'src.txt')).toBe(false)
  })
})

describe('the sweep sees what a run sees', () => {
  let root: string
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'vx-watch-sweep-'))
    await writeFile(path.join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n')
    await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'r', private: true }))
    // A `project` plugin gives a config-less package a cached task whose
    // outputs land in its dir — the zero-migration shape.
    await Bun.write(
      path.join(root, '.vx/workspace.mjs'),
      `${PLUGIN_IMPORT}export default { plugins: [${packagesSource()}, ${pluginSource(
        'gen',
        `{ project(config) {
        config.tasks.build = { exec: { command: 'echo' }, inputs: { files: ['src/**'], workspaceFiles: ['tsconfig.base.json'] }, outputs: { files: ['dist/**'] }, cache: true }
      } }`,
      )}] }\n`,
    )
    await mkdir(path.join(root, 'packages', 'bare'), { recursive: true })
    await writeFile(
      path.join(root, 'packages', 'bare', 'package.json'),
      JSON.stringify({ name: 'bare' }),
    )
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('a plugin-given output is in the ignore set like a declared one', async () => {
    // Read raw, the config-less package had no config to sweep: its
    // `dist/**` was not ignored, so the run's own write re-triggered the
    // loop, and its workspace input did not widen the watch.
    await lock(root)
    const metas = await discoverCliProjects(root)
    const swept = await sweepConfigs(metas, root)
    expect(swept.workspaceWide).toBe(true)
    expect([...swept.outputs]).toEqual([[path.join(root, 'packages', 'bare'), [['dist/**']]]])
    // Each task's inputs, less its own outputs, as its key reads them.
    expect([...swept.inputs]).toEqual([
      [path.join(root, 'packages', 'bare'), [['src/**', '!dist/**']]],
      [root, [['tsconfig.base.json']]],
    ])
  })
})

describe('sweepConfigs: which projects read what they like', () => {
  // A task with a command and no cache reads files no key names, git-ignored
  // ones included, so its project's writes stay events. A persistent server
  // is not such a reader: its own logs would re-run the loop forever.
  it('a plain uncached task counts; a persistent one and a cached one do not', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'vx-watch-uncached-'))
    try {
      await writeFile(path.join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n')
      await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'r', private: true }))
      const configs: Record<string, string> = {
        tool: `export default { tasks: { gen: { exec: { command: 'true' } } } }\n`,
        svc: `export default { tasks: { dev: { exec: { command: 'true', persistent: { readyWhen: 'up' } } } } }\n`,
        lib: `export default { tasks: { build: { exec: { command: 'true' }, inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true } } }\n`,
      }
      for (const [name, config] of Object.entries(configs)) {
        await mkdir(path.join(root, 'packages', name), { recursive: true })
        await writeFile(path.join(root, 'packages', name, 'package.json'), JSON.stringify({ name }))
        await writeFile(path.join(root, 'packages', name, 'vx.config.mjs'), config)
      }
      await Bun.write(path.join(root, '.vx/workspace.mjs'), SANDBOX_WORKSPACE)
      await lock(root)
      const metas = await discoverCliProjects(root)
      const swept = await sweepConfigs(metas, root)
      expect([...swept.uncached]).toEqual([path.join(root, 'packages', 'tool')])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('sweepConfigs: only the tasks the run reaches are judged', () => {
  // `vx watch build` over a turbo() package whose `lint` reads `**/*`:
  // lint's inputs took build's own `dist/` write for an edit, and build
  // re-ran on every save. The run's tasks are what it asked for and what
  // their `dependsOn` reaches, by name; a pattern keeps every task.
  it('an unreached task reads nothing; dependsOn and patterns widen the set', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'vx-watch-reach-'))
    try {
      await writeFile(path.join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n')
      await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'r', private: true }))
      const task = (files: string, out = '', deps = ''): string =>
        `{ exec: { command: 'true' }${deps}, inputs: { files: ['${files}'] }, outputs: { files: [${out === '' ? '' : `'${out}'`}] }, cache: true }`
      await mkdir(path.join(root, 'packages', 'ui'), { recursive: true })
      await writeFile(path.join(root, 'packages', 'ui', 'package.json'), '{"name":"ui"}')
      await writeFile(
        path.join(root, 'packages', 'ui', 'vx.config.mjs'),
        `export default { tasks: {
          fetch: ${task('api/**')},
          gen: ${task('schema/**', '', ", dependsOn: ['fetch']")},
          build: ${task('src/**', 'dist/**', ", dependsOn: ['gen', '^build']")},
          lint: { exec: { command: 'true' }, dependsOn: ['build'], inputs: { files: ['**/*'], tasks: [] }, outputs: { files: [] }, cache: true },
          all: { dependsOn: ['lint.*'] },
          'lint.x': ${task('x/**')},
        } }\n`,
      )
      // lint's `**/*` reading build's `dist/` is the case under test; it
      // depends on build and leaves it out of its key, which `vx lock` allows.
      await writeLocalWorkspace(root, [edgesSource()])
      await lock(root)
      const metas = await discoverCliProjects(root)
      const ui = path.join(root, 'packages', 'ui')
      const inputs = async (tasks?: string[]): Promise<unknown> =>
        (await sweepConfigs(metas, root, {}, tasks)).inputs.get(ui)
      // The lock holds tasks in name order, so `fetch` comes before `gen`, which
      // reaches it: the closure takes more than one pass.
      expect(await inputs(['build'])).toEqual([['src/**', '!dist/**'], ['api/**'], ['schema/**']])
      expect(await inputs(['ui#gen'])).toEqual([['api/**'], ['schema/**']])
      expect(await inputs(['all'])).toEqual([
        ['src/**', '!dist/**'],
        ['api/**'],
        ['schema/**'],
        ['**/*'],
        ['x/**'],
      ])
      expect(await inputs()).toEqual(await inputs(['all']))
      // Outputs stay every task's: a write to one is never an edit.
      expect((await sweepConfigs(metas, root, {}, ['gen'])).outputs.get(ui)).toEqual([['dist/**']])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe("sweepConfigs: a project's inputs stop at a nested project", () => {
  // `vx watch dev` with a root config: the root's default `build` keys on
  // `**`, which never reads a nested project, yet its watcher took
  // `packages/ui/dist/index.js`, ui's own output, for an edit: a second
  // cycle after every ui edit.
  it("the root's `**` does not make a nested project's output an edit", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'vx-watch-nested-'))
    try {
      await writeFile(
        path.join(root, 'package.json'),
        JSON.stringify({ name: 'r', private: true, workspaces: ['packages/*'] }),
      )
      await writeFile(
        path.join(root, 'vx.config.mjs'),
        `export default { tasks: { check: { exec: { command: 'true' }, inputs: { files: ['**/*.ts'], workspaceFiles: ['packages/ui/schema.json'] } } } }\n`,
      )
      const ui = path.join(root, 'packages', 'ui')
      await mkdir(ui, { recursive: true })
      await writeFile(path.join(ui, 'package.json'), '{"name":"ui"}')
      await writeFile(
        path.join(ui, 'vx.config.mjs'),
        `export default { tasks: { build: { exec: { command: 'true' }, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] } } } }\n`,
      )
      await Bun.write(path.join(root, '.vx/workspace.mjs'), SANDBOX_WORKSPACE)
      await lock(root)
      const swept = await sweepConfigs(await discoverCliProjects(root), root, {}, [
        'build',
        'check',
      ])
      const ignore = makeWatchIgnore(path.join(root, '.vx', 'cache'), swept.outputs, swept.inputs)
      expect(ignore(ui, 'dist/index.js')).toBe(true)
      expect(ignore(root, 'packages/ui/dist/index.js')).toBe(true)
      // CONTROL: the root's own files and ui's inputs are still edits.
      expect(ignore(root, 'README.md')).toBe(false)
      expect(ignore(ui, 'src/index.ts')).toBe(false)
      expect(ignore(ui, 'schema.json')).toBe(false)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('vx watch <task> judges only the tasks it runs (e2e)', () => {
  // The sweep's task set reaches the loop: without it, `lint`'s `**/*`
  // took build's `dist/` write for an edit and every save cost a cycle more.
  it("a sibling task's inputs never turn the run's own write into a cycle", async () => {
    const root = await makeWorkspace({ prefix: 'vx-watch-own-' })
    // lint's `**/*` reads build's `dist/**`, so it depends on build and
    // leaves it out of its key (`vx lock`); `vx watch build` never reaches it.
    await writeLocalWorkspace(root)
    try {
      const dir = await addProject(
        root,
        'app',
        `export default { tasks: {
          build: { exec: { command: 'mkdir -p dist && cp src/a.txt dist/a.txt' },
            inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true },
          lint: { exec: { command: 'true' }, dependsOn: ['build'], inputs: { files: ['**/*'], tasks: [] }, outputs: { files: [] }, cache: true },
        } }`,
      )
      await mkdir(path.join(dir, 'src'), { recursive: true })
      await writeFile(path.join(dir, 'src', 'a.txt'), '0\n')
      const proc = Bun.spawn([process.execPath, BIN, 'watch', 'build', '--all'], {
        cwd: root,
        stdout: 'pipe',
        stderr: 'pipe',
        env: { ...process.env, ...NOT_CI },
      })
      let out = ''
      const reader = (async () => {
        for await (const chunk of proc.stdout) out += new TextDecoder().decode(chunk)
      })()
      // One `app#build` row per run.
      const cycles = (): number => out.match(/ app#build$/gm)?.length ?? 0
      const until = async (n: number): Promise<void> => {
        const deadline = Date.now() + 15_000
        while (cycles() < n && Date.now() < deadline) await Bun.sleep(25)
        expect(cycles()).toBeGreaterThanOrEqual(n)
      }
      await until(1)
      const armed = Date.now() + 15_000
      while (!out.includes('watching ') && Date.now() < armed) await Bun.sleep(25)
      await writeFile(path.join(dir, 'src', 'a.txt'), '1\n')
      await until(2)
      // A dist-triggered cycle was queued during the one above; this edit's
      // cycle ends after it would have printed.
      await writeFile(path.join(dir, 'src', 'a.txt'), '2\n')
      await until(3)
      proc.kill('SIGINT')
      expect(await proc.exited).toBe(0)
      await reader
      expect(out.split('\n').filter((l) => l.startsWith('changed '))).toEqual([
        'changed app src/a.txt',
        'changed app src/a.txt',
      ])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 30_000)
})

describe('the recursive root watcher keeps only the events a key can see', () => {
  // With any `inputs.workspaceFiles` declared, ONE recursive watcher hears
  // every write in the workspace. Before this rule it triggered on all of
  // them: a `vx watch … > build.log` inside the repo looped forever (each
  // cycle grew the log, the log was an event, the event was a cycle), and
  // a coverage run or an editor's scratch file at the root cost a cycle
  // each. A key can see exactly three kinds of path; the filter says so.
  const root = path.join(os.tmpdir(), 'vx-root-filter')
  const matters = makeRootEventFilter(
    root,
    [path.join(root, 'packages', 'app'), path.join(root, 'packages', 'lib')],
    ['tsconfig.base.json', './configs/**', '!configs/README.md'],
  )
  it.each([
    ['packages/app/src/index.ts', true],
    ['packages/lib/package.json', true],
    ['packages/app', true],
    ['pnpm-lock.yaml', false], // no plugin claims it here: no key folds it
    ['pnpm-workspace.yaml', false], // core reads no member list: the lock names the projects
    ['tsconfig.base.json', true],
    ['configs/tsconfig.strict.json', true],
    ['configs/README.md', true], // a `!` only narrows; one cache-hit cycle beats a missed edit
    ['build.log', false],
    ['coverage/lcov.info', false],
    ['.turbo/daemon.log', false],
    ['packages/other/src/index.ts', false],
    ['tsconfig.json', false],
    // These pin the predicates' EXACTNESS: a basename or suffix match would
    // fail them.
    ['.vx/workspace.ts', true], // the one root file that shapes a run without being an input
    ['.vx/workspace.mjs', true],
    ['nested/.vx/workspace.ts', false],
    ['package.json', false], // nor `workspaces`; a plugin that reads it claims it
    // A sibling whose name EXTENDS a project's is no project: a prefix test
    // without the separator made its edits cycles (E-12's sweep).
    ['packages/app-e2e/spec.ts', false],
  ])('%s → %s', (rel, kept) => {
    expect({ rel, kept: matters(rel.split('/').join(path.sep)) }).toEqual({ rel, kept })
  })

  it('a root file a plugin claims is an event, and only at the root (item 961)', () => {
    // `turbo()` claims turbo.json: its stages read it, so an edit re-keys
    // tasks, and the loop dropped it as a stray root file.
    const claimed = makeRootEventFilter(root, [], [], new Set(['turbo.json']))
    const unclaimed = makeRootEventFilter(root, [], [])
    expect([claimed('turbo.json'), unclaimed('turbo.json')]).toEqual([true, false])
    expect(claimed(path.join('nested', 'turbo.json'))).toBe(false)
    // A lockfile is the same: an event only when a plugin claims it, since
    // core folds no root file into a key.
    const locked = makeRootEventFilter(root, [], [], new Set(['pnpm-lock.yaml']))
    expect([locked('pnpm-lock.yaml'), unclaimed('pnpm-lock.yaml')]).toEqual([true, false])
    expect([unclaimed('.npmrc'), unclaimed('bun.lock'), unclaimed('yarn.lock')]).toEqual([
      false,
      false,
      false,
    ])
  })

  it('a workspaceFiles bracket is a class; escaped, the route directory', () => {
    const route = makeRootEventFilter(root, [], ['app/\\[id\\]/**', 'lib/[ab]/**'])
    expect([
      route('app/[id]/page.js'),
      route('app/i/page.js'),
      route('lib/a/x.js'),
      route('lib/[ab]/x.js'),
    ]).toEqual([true, false, true, false])
  })

  it('a directory literal in workspaceFiles is its tree, as the key reads it (WD-2)', () => {
    const tree = makeRootEventFilter(root, [], ['shared', 'conf/'])
    expect(
      ['shared', 'shared/a.json', 'shared/x/b.json', 'conf/c.json', 'sharedx/a.json'].map((r) =>
        tree(r.split('/').join(path.sep)),
      ),
    ).toEqual([true, true, true, true, false])
  })

  it('the sweep hands the loop every declared workspaceFiles glob, deduplicated', async () => {
    const wsRoot = await mkdtemp(path.join(os.tmpdir(), 'vx-sweep-inputs-'))
    try {
      await writeFile(
        path.join(wsRoot, 'package.json'),
        '{"name":"ws","workspaces":["packages/*"]}',
      )
      for (const [name, globs] of [
        ['a', "['tsconfig.base.json', 'configs/**']"],
        ['b', "['tsconfig.base.json']"],
      ] as const) {
        const dir = path.join(wsRoot, 'packages', name)
        await mkdir(dir, { recursive: true })
        await writeFile(path.join(dir, 'package.json'), `{"name":"${name}"}`)
        await writeFile(
          path.join(dir, 'vx.config.mjs'),
          `export default { tasks: { build: { exec: { command: 'true' }, inputs: { files: ['src/**'], workspaceFiles: ${globs} }, outputs: { files: [] }, cache: true } } }\n`,
        )
      }
      await Bun.write(path.join(wsRoot, '.vx/workspace.mjs'), SANDBOX_WORKSPACE)
      await lock(wsRoot)
      const projects = await discoverCliProjects(wsRoot)
      const swept = await sweepConfigs(projects, wsRoot)
      expect(swept.workspaceWide).toBe(true)
      expect([...swept.workspaceInputs].sort()).toEqual(['configs/**', 'tsconfig.base.json'])
    } finally {
      await rm(wsRoot, { recursive: true, force: true })
    }
  })
})

describe("the root-file trigger set is the plugins' claims, never a list of its own", () => {
  it('names no lockfile or install setting in the watch sources', async () => {
    // A SOURCE assertion: `watch.ts` once carried its own literal list of
    // the lockfiles core folded, a copy that drifted. Core folds no root
    // file now, so a lockfile triggers a cycle only as a claimed file
    // (`VxPlugin.fingerprint`); a name re-added here would run cycles for a
    // file no key reads, or — worse — hide that the claim is the rule.
    const read = (f: string) => Bun.file(path.join(import.meta.dir, '..', 'src', 'cli', f)).text()
    const src =
      (await read('watch.ts')) +
      (await read('watch-filter.ts')) +
      (await read('watch-set.ts')) +
      (await read('watch-judge.ts'))
    const names = [
      '.npmrc',
      '.yarnrc.yml',
      'bun.lock',
      'bun.lockb',
      'bunfig.toml',
      'npm-shrinkwrap.json',
      'package-lock.json',
      'pnpm-lock.yaml',
      'yarn.lock',
    ]
    for (const name of names) {
      expect({ name, hardcoded: src.includes(`'${name}'`) }).toEqual({ name, hardcoded: false })
    }
  })
})

describe('flags that format ONE run are refused, not silently ignored', () => {
  let stderr: string
  beforeEach(() => {
    stderr = ''
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderr += String(chunk)
      return true
    })
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  // `--verbosity` is consumed by `runCmd` alone, so a watch loop used to
  // accept and silently drop it. The flag NAME and the REASON are
  // asserted separately on purpose: pinning the exact prose broke these tests
  // once, when a flag joined the message.
  //
  // NB `--verbosity 0` is deliberately NOT refused — it asks for the output
  // watch already gives, which is why the check is `> 0` rather than
  // `!== undefined`. That boundary IS guarded, just not here: `verbosity`
  // defaults to 0, so tightening the comparison to `>= 0` rejects EVERY watch
  // invocation, and the e2e block in cli.test.ts reds immediately (measured: 7
  // failures). A unit for it would have to reach a real orchestrator run, so
  // this file deliberately stops at the refusals.
  it.each([['--verbosity', ['build', '--verbosity', '2']]])('refuses %s', async (flag, argv) => {
    expect(await watchCmd(argv)).toBe(1)
    expect({ flag, named: stderr.includes(flag) }).toEqual({ flag, named: true })
    expect(stderr).toContain('single run')
  })
})

// The gap between a cycle's LAST judgement and the loop going idle. Events
// landing there are the ones the inner re-run loop has already stopped
// looking at, so nothing but this branch arms a timer for them — and
// deleting the arming left every green test in the repo green (2026-09-20),
// which is how it got a seam and these rows.
describe('what a finished cycle hands back to the timer', () => {
  it('arms the FIRST pending path, under the label it arrived with', () => {
    const pending = new Map([
      ['/w/a.ts', 'change'],
      ['/w/b.ts', 'add'],
    ])
    expect(pendingAfterCycle(pending, false)).toEqual(['/w/a.ts', 'change'])
  })

  it('nothing pending: the loop goes idle', () => {
    expect(pendingAfterCycle(new Map(), false)).toBeUndefined()
  })

  it('stopping wins over a pending path — a SIGINT does not start a cycle', () => {
    // The order matters: `aborted` is checked before the map, so a watch
    // told to stop with work queued exits instead of arming one more timer.
    expect(pendingAfterCycle(new Map([['/w/a.ts', 'change']]), true)).toBeUndefined()
  })
})

// `vx watch` prints "watching" only after each watcher has reported a probe
// file written under it — on macOS a recursive watcher can return before its
// FSEvents stream is live, and an edit in that gap is lost (5/30 under load,
// measured 2026-09-03). This pins the helper's contract: readiness is proved
// by the probe, the probe never reaches the caller, and it is gone afterwards.
const probeDelivered = await watchProbeDelivered('armWatcher (recursive)')

describe('armWatcher', () => {
  for (const recursive of [true, false]) {
    // The recursive form is the one an OS can refuse to deliver, and where
    // it does the loop swaps in `pollWatcher` — so this row is gated on the
    // capability while the non-recursive one runs everywhere.
    it.skipIf(recursive && !probeDelivered)(
      `proves delivery with a probe it then removes (recursive: ${recursive})`,
      async () => {
        const dir = await mkdtemp(path.join(os.tmpdir(), 'vx-arm-'))
        const seen: string[] = []
        const armed = armWatcher(dir, recursive, (f) => seen.push(f))
        try {
          expect(await armed.ready).toBe(true)
          expect(existsSync(path.join(dir, WATCH_PROBE))).toBe(false)
          // A real edit after readiness is delivered; the probe never was.
          await writeFile(path.join(dir, 'edit.txt'), 'x')
          const start = Date.now()
          while (!seen.includes('edit.txt') && Date.now() - start < 3000) await Bun.sleep(5)
          expect(seen).toContain('edit.txt')
          expect(seen).not.toContain(WATCH_PROBE)
        } finally {
          armed.watcher.close()
          await rm(dir, { recursive: true, force: true })
        }
      },
    )
  }
})

// Another arm's probe under a nested directory (a nested project's watcher,
// a member base inside a project) reached this recursive watcher as
// `examples/ex/.vx-watch-probe`, and a cycle ran — restarting a dev server —
// with no edit made (item 1016).
describe.skipIf(!probeDelivered)("armWatcher drops another arm's probe", () => {
  it('a probe under a nested directory is not an event; an edit beside it is', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'vx-arm-nested-'))
    await mkdir(path.join(dir, 'nested'))
    const seen: string[] = []
    const armed = armWatcher(dir, true, (f) => seen.push(f))
    try {
      expect(await armed.ready).toBe(true)
      await writeFile(path.join(dir, 'nested', WATCH_PROBE), 'x')
      await rm(path.join(dir, 'nested', WATCH_PROBE))
      await writeFile(path.join(dir, 'nested', 'edit.txt'), 'x')
      const edit = path.join('nested', 'edit.txt')
      const start = Date.now()
      while (!seen.includes(edit) && Date.now() - start < 3000) await Bun.sleep(5)
      expect(seen).toContain(edit)
      expect(seen.filter((f) => path.basename(f) === WATCH_PROBE)).toEqual([])
    } finally {
      armed.watcher.close()
      await rm(dir, { recursive: true, force: true })
    }
  })
})

/**
 * The fallback the loop swaps in when `armWatcher` cannot prove delivery.
 * It is the only watcher that works where `fs.watch` is answered by an OS
 * service the process may not reach — a sandbox without `machLookup` on
 * `com.apple.FSEvents`, a network mount — and there the native call
 * SUCCEEDS and then never fires, so nothing but a positive test catches a
 * regression here.
 */
describe('pollWatcher', () => {
  it('rests longer than it looks, however long a look takes', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'vx-poll-rest-'))
    await mkdir(path.join(dir, 'src'))
    let looks = 0
    // Asked once a look, for `src`: 30 ms each, as a big tree on a slow mount.
    const w = pollWatcher(
      dir,
      true,
      () => {},
      5,
      () => {
        looks++
        const until = performance.now() + 30
        while (performance.now() < until);
        return true
      },
    )
    try {
      await Bun.sleep(1_000)
      // A look every 5 ms of rest was ~28 of them, a whole core.
      expect(looks).toBeGreaterThan(1)
      expect(looks).toBeLessThan(8)
    } finally {
      w.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  const settle = async (seen: string[], want: string): Promise<void> => {
    const start = Date.now()
    while (!seen.includes(want) && Date.now() - start < 3000) await Bun.sleep(10)
  }

  // Item 482. `POLL_SKIP` carried `dist` on the reasoning that
  // `makeWatchIgnore` "already drops their EVENTS, so the walk buys
  // nothing". True of `node_modules`, `.git` and `.vx` — they are
  // `IGNORED_SEGMENTS`. NOT true of `dist`, which is dropped only when a
  // project DECLARES it as an output. A project that does not had its
  // `dist/` sources silently invisible on exactly the hosts the poller
  // exists for (a macOS sandbox, a network mount, a container bind) while
  // the native watcher delivered them — two watchers disagreeing about
  // what an edit is.
  // Item 945 taught `modifiedBefore` that `cp -p`, `rsync -a` and `mv` carry
  // a file's OLD mtime; the poller still compared mtime alone, so such a
  // replacement was no edit to it while the native watcher saw the rename.
  it('sees a replacement that carries the old mtime', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'vx-poll-mtime-'))
    try {
      const target = path.join(dir, 'a.txt')
      await writeFile(target, 'one\n')
      const seen: string[] = []
      const w = pollWatcher(dir, true, (f) => seen.push(f), 20)
      try {
        await Bun.sleep(60)
        const next = path.join(dir, 'b.tmp')
        await writeFile(next, 'two, different\n')
        // `touch -r` copies the nanoseconds, as `cp -p` does; a JS utimes
        // rounds them and would move the mtime by itself.
        expect(Bun.spawnSync(['touch', '-r', target, next]).exitCode).toBe(0)
        expect(statSync(next).mtimeMs).toBe(statSync(target).mtimeMs)
        await rename(next, target)
        await settle(seen, 'a.txt')
        expect(seen).toContain('a.txt')
      } finally {
        w.close()
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('descends into an UNDECLARED dist, and skips one a task declares', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'vx-poll-dist-'))
    try {
      await mkdir(path.join(dir, 'dist'), { recursive: true })
      await writeFile(path.join(dir, 'dist', 'vendored.js'), '1')
      await writeFile(path.join(dir, 'src.ts'), '1')

      // No project declares `dist` here, so an edit under it is source.
      const open: string[] = []
      const w = pollWatcher(dir, true, (f) => open.push(f), 20)
      try {
        await Bun.sleep(30)
        await writeFile(path.join(dir, 'dist', 'vendored.js'), '2')
        await settle(open, 'dist/vendored.js')
        expect(open).toContain('dist/vendored.js')
      } finally {
        w.close()
      }

      // CONTROL: declared as an output, the same edit is the task's own
      // write and must NOT kick the loop — the caller's filter says so,
      // and the skip is per project rather than a name the poller knows.
      const ignore = makeWatchIgnore(path.join(dir, '.vx'), new Map([[dir, [['dist/**']]]]))
      const declared: string[] = []
      const p = pollWatcher(
        dir,
        true,
        (f) => declared.push(f),
        20,
        (rel) => ignore(dir, rel),
      )
      try {
        await Bun.sleep(30)
        await writeFile(path.join(dir, 'dist', 'vendored.js'), '3')
        await writeFile(path.join(dir, 'src.ts'), '2')
        await settle(declared, 'src.ts')
        expect(declared).toContain('src.ts')
        expect(declared).not.toContain('dist/vendored.js')
      } finally {
        p.close()
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('reports a modification, a creation and a deletion, and never the probe', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'vx-poll-'))
    await writeFile(path.join(dir, 'a.txt'), '1')
    const seen: string[] = []
    const w = pollWatcher(dir, true, (f) => seen.push(f), 20)
    try {
      await Bun.sleep(30)
      await writeFile(path.join(dir, 'a.txt'), '2')
      await settle(seen, 'a.txt')
      expect(seen).toContain('a.txt')

      await mkdir(path.join(dir, 'sub'), { recursive: true })
      await writeFile(path.join(dir, 'sub', 'b.txt'), 'x')
      await settle(seen, 'sub/b.txt')
      expect(seen).toContain('sub/b.txt')

      const before = seen.filter((f) => f === 'a.txt').length
      await writeFile(path.join(dir, WATCH_PROBE), 'p')
      await rm(path.join(dir, 'a.txt'))
      const start = Date.now()
      while (seen.filter((f) => f === 'a.txt').length === before && Date.now() - start < 3000) {
        await Bun.sleep(10)
      }
      expect(seen.filter((f) => f === 'a.txt').length).toBeGreaterThan(before)
      expect(seen).not.toContain(WATCH_PROBE)
    } finally {
      w.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  // The key folds a link as its target string (watch-judge.ts reads it the
  // same way), and the native watcher reports one; the poller sampled
  // regular files alone, so a link made or retargeted was no edit to it.
  it('sees a link made and a link retargeted', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'vx-poll-link-'))
    try {
      const seen: string[] = []
      const w = pollWatcher(dir, true, (f) => seen.push(f), 20)
      try {
        await Bun.sleep(60)
        await symlink('a.txt', path.join(dir, 'cur'))
        await settle(seen, 'cur')
        expect(seen).toEqual(['cur'])
        seen.length = 0
        await symlink('b.txt', path.join(dir, 'cur.tmp'))
        await rename(path.join(dir, 'cur.tmp'), path.join(dir, 'cur'))
        await settle(seen, 'cur')
        expect(seen).toContain('cur')
      } finally {
        w.close()
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('does not walk node_modules — the cost that makes polling viable', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'vx-poll-nm-'))
    await mkdir(path.join(dir, 'node_modules', 'pkg'), { recursive: true })
    await writeFile(path.join(dir, 'node_modules', 'pkg', 'index.js'), '1')
    const seen: string[] = []
    const w = pollWatcher(dir, true, (f) => seen.push(f), 20)
    try {
      await Bun.sleep(30)
      await writeFile(path.join(dir, 'node_modules', 'pkg', 'index.js'), '2')
      await writeFile(path.join(dir, 'real.txt'), 'x')
      await settle(seen, 'real.txt')
      // A scan that lands between writeFile's create and its write sees
      // real.txt twice (two stamps); the claim is only that node_modules
      // is never walked.
      expect(new Set(seen)).toEqual(new Set(['real.txt']))
    } finally {
      w.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  // sshfs, some NFS, ext4 with small inodes: a second save in one second
  // carried the first one's time, and was never built.
  it('hears a second save in one second where file times are whole seconds', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'vx-poll-coarse-'))
    const file = path.join(dir, 'a.txt')
    await writeFile(file, '1')
    const second = Math.floor(Date.now() / 1000) * 1000
    const stat = fs.statSync
    const coarse = vi
      .spyOn(fs, 'statSync')
      .mockImplementation(((p: string) =>
        Object.assign(stat(p), { mtimeMs: second, ctimeMs: second })) as typeof fs.statSync)
    let heard = 0
    const w = pollWatcher(dir, true, () => heard++, 20)
    try {
      await writeFile(file, '2')
      const start = Date.now()
      while (heard === 0 && Date.now() - start < 5_000) await Bun.sleep(20)
      expect(heard).toBe(1)
      await writeFile(file, '333')
      while (heard === 1 && Date.now() - start < 8_000) await Bun.sleep(20)
      expect(heard).toBe(2)
    } finally {
      w.close()
      coarse.mockRestore()
      await rm(dir, { recursive: true, force: true })
    }
  }, 30_000)

  it('stops reporting once closed', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'vx-poll-close-'))
    await writeFile(path.join(dir, 'a.txt'), '1')
    const seen: string[] = []
    const w = pollWatcher(dir, true, (f) => seen.push(f), 20)
    w.close()
    try {
      await writeFile(path.join(dir, 'a.txt'), '2')
      await Bun.sleep(120)
      expect(seen).toEqual([])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

// The differential for the proof itself: a watcher that never speaks must
// yield `ready === false`. A helper that resolved without waiting for the
// probe's event would pass the real-watcher pins above and fail this one.
describe('armWatcher against a fake fs.watch', () => {
  afterEach(() => vi.restoreAllMocks())

  function fakeWatch(deliver: boolean): { closed: () => boolean } {
    let closed = false
    vi.spyOn(fs, 'watch').mockImplementation(((
      _dir: string,
      _opts: unknown,
      cb: (event: string, filename: string) => void,
    ) => {
      if (deliver) queueMicrotask(() => cb('rename', WATCH_PROBE))
      return { close: () => (closed = true), on: () => {} } as unknown as fs.FSWatcher
    }) as unknown as typeof fs.watch)
    return { closed: () => closed }
  }

  it('a watcher that never reports the probe is NOT ready', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'vx-arm-silent-'))
    fakeWatch(false)
    try {
      const armed = armWatcher(dir, true, () => {}, 100)
      expect(await armed.ready).toBe(false)
      expect(existsSync(path.join(dir, WATCH_PROBE))).toBe(false) // cleaned up either way
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('an event naming the watched directory itself never reaches the caller', async () => {
    // macOS reports the directory a write landed in as its own item, and
    // that event carries nothing a key can see — the write's own event
    // names the file. `null` is the no-filename case `fs.watch` also
    // reports. Both guards are unreachable through a real watcher on a
    // host whose probe is never delivered, which is why they are asked
    // here: the fake is the only seam that can deliver them.
    const dir = await mkdtemp(path.join(os.tmpdir(), 'vx-arm-self-'))
    const seen: string[] = []
    vi.spyOn(fs, 'watch').mockImplementation(((
      _dir: string,
      _opts: unknown,
      cb: (event: string, filename: string | null) => void,
    ) => {
      queueMicrotask(() => {
        cb('rename', WATCH_PROBE)
        cb('change', '')
        cb('change', '.')
        cb('change', null)
        cb('change', path.join('src', 'a.ts'))
      })
      return { close: () => {}, on: () => {} } as unknown as fs.FSWatcher
    }) as unknown as typeof fs.watch)
    try {
      const armed = armWatcher(dir, true, (f) => seen.push(f), 100)
      expect(await armed.ready).toBe(true)
      expect(seen).toEqual([path.join('src', 'a.ts')])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('a probe event queued before the deadline counts, however slow the write (E-87)', async () => {
    // The loop checked its deadline before its first await: a probe write
    // that outlasted the budget (a loaded macOS runner, 261 ms against 100)
    // gave up with the probe's event queued and unread. A spent budget
    // reproduces it: the fake queues the event, the loop must let it in.
    const dir = await mkdtemp(path.join(os.tmpdir(), 'vx-arm-late-'))
    fakeWatch(true)
    try {
      expect(await armWatcher(dir, true, () => {}, 0).ready).toBe(true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('a watcher that reports the probe is ready, and the caller never sees the probe', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'vx-arm-fake-'))
    fakeWatch(true)
    const seen: string[] = []
    try {
      const armed = armWatcher(dir, true, (f) => seen.push(f), 100)
      expect(await armed.ready).toBe(true)
      expect(seen).toEqual([])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

// An unwritable watched directory (a project made read-only, or removed and
// recreated under a stricter mode) cannot take a probe: `ready` is false at
// once — no wait on an impossible write — and the watcher is kept, so a later
// permission fix still delivers. Executed 2026-09-03 (4 ms, no throw).
describe('armWatcher on an unwritable directory', () => {
  it.skipIf(skipAsRoot('reports not-ready immediately and keeps the watcher'))(
    'reports not-ready immediately and keeps the watcher',
    async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), 'vx-arm-ro-'))
      chmodSync(dir, 0o500)
      try {
        // A budget past the test's timeout: sitting it out fails the test.
        const armed = armWatcher(dir, true, () => {}, 600_000)
        expect(await armed.ready).toBe(false)
        armed.watcher.close()
      } finally {
        chmodSync(dir, 0o700)
        await rm(dir, { recursive: true, force: true })
      }
    },
  )
})

describe('a first sighting is a change only if the path moved since the arm', () => {
  // macOS delivers the initial run's own writes after the watchers go live;
  // the mtime says which side of the arm an unseen path belongs to.
  it('reads the mtime against the arm instant; an unreadable path is never "before"', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'vx-armed-'))
    try {
      const f = path.join(dir, 'out.txt')
      await writeFile(f, 'x')
      const later = Date.now() + 10_000
      expect(modifiedBefore(f, later)).toBe(true)
      expect(modifiedBefore(dir, later)).toBe(true)
      const earlier = (await stat(f)).mtimeMs - 1
      expect(modifiedBefore(f, earlier)).toBe(false)
      // The BOUNDARY itself: `t` exactly equal to the mtime. `fsClockNow`
      // reads the arm instant off a stamp file's mtime, so a write landing
      // in the same coarse tick carries exactly that value — equality is a
      // case this clock choice creates, not an exotic one. `<=` here calls
      // such an edit "made before the arm" and drops it, which is the
      // silent missed edit the stamp machinery exists to prevent, and it
      // passed the whole suite (item 503).
      const exact = (await stat(f)).mtimeMs
      expect(modifiedBefore(f, exact)).toBe(false)
      expect(modifiedBefore(path.join(dir, 'missing'), later)).toBe(false)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('a first sighting reads the later of mtime and ctime (item 945)', () => {
  it('a file moved in with an old mtime is not "before" the arm: its ctime is new', async () => {
    // `mv`, `cp -p`, `rsync -a` and `tar x` keep the source's mtime, so a
    // backup restored over an input read as the initial run's and never
    // ran. `utimes` is the same shape: an old mtime, a ctime of now.
    const dir = await mkdtemp(path.join(os.tmpdir(), 'vx-ctime-'))
    try {
      const f = path.join(dir, 'in.txt')
      await writeFile(f, 'x')
      const armedAt = fsClockNow(dir)
      const old = new Date(Date.now() - 3_600_000)
      await utimes(f, old, old)
      const st = await stat(f)
      expect(st.mtimeMs).toBeLessThan(armedAt) // CONTROL: the mtime alone says "before"
      expect(modifiedBefore(f, armedAt)).toBe(false)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('fsClockNow — the arm instant on the mtime clock', () => {
  it('a write made right after it is never "modified before" it, and the stamp is gone', async () => {
    // `Date.now()` reads the fine clock; an mtime is the kernel's coarse
    // clock, up to a tick behind (2 of 3,000 tight writes on the Linux
    // bench box, 5.8 ms; more under load) — so an edit made right after
    // the arm was judged the initial run's and dropped (the watch e2e
    // flake, 2026-09-11). A stamp read off the filesystem is on the
    // mtime clock itself.
    const { mkdtemp, rm, writeFile } = await import('node:fs/promises')
    const os = await import('node:os')
    const path = await import('node:path')
    const fs = await import('node:fs')
    const dir = await mkdtemp(path.join(os.tmpdir(), 'vx-clock-'))
    try {
      const f = path.join(dir, 'edit.txt')
      const fresh = path.join(dir, 'fresh.txt')
      // 2,000 writes, or as many as 2 s holds: five syscalls a write cost
      // 0.36 s here and 2.3 s under strace, and past bun's 5 s with load
      // beside it, where macOS CI's sandbox put it once (M-25). At least
      // 100, so the sample is never empty.
      const until = Date.now() + 2_000
      let writes = 0
      for (; writes < 2000 && (writes < 100 || Date.now() < until); writes++) {
        const armedAt = fsClockNow(dir)
        fs.writeFileSync(f, String(writes))
        expect(modifiedBefore(f, armedAt)).toBe(false)
        // A file no stat has read yet takes a coarse stamp where the stamp
        // fsClockNow read is fine (Linux 6.13+): the kernel's floor keeps it
        // at or after that.
        fs.rmSync(fresh, { force: true })
        fs.writeFileSync(fresh, '')
        expect(modifiedBefore(fresh, armedAt)).toBe(false)
      }
      expect(fs.readdirSync(dir).sort()).toEqual(['edit.txt', 'fresh.txt'])
      // And a file from before the arm still reads as before it.
      await writeFile(f, 'old')
      await new Promise((r) => setTimeout(r, 30))
      expect(modifiedBefore(f, fsClockNow(dir))).toBe(true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

// macOS's one stream serves every project under the root, and each watch
// opened or closed rebuilds it. A project dir missing when the loop placed
// it, and made before its own arm (a 14 s stall on a Mac worker, apps/
// copied back meanwhile), got a watch of its own: placed by its nearest
// ancestor that is there, it stays the stream's whenever it comes back.
it('a directory not there yet is placed by its nearest ancestor that is', () => {
  const fake = (p: string): string => {
    if (p === '/ws/apps/web/site' || p === '/ws/apps/web') throw new Error('ENOENT')
    return p.replace(/^\/ws/, '/real/ws')
  }
  expect(realDir('/ws/apps/web/site', fake)).toBe('/real/ws/apps/web/site')
  expect(realDir('/ws/apps', fake)).toBe('/real/ws/apps')
})

describe("one task's `!` in a shared output folder", () => {
  it("takes nothing from another task's outputs", () => {
    const ignore = makeWatchIgnore(
      '/w/.vx',
      new Map([['/w/a', [['build/types/**'], ['build/**', '!build/types/**']]]]),
    )
    expect(['build/types/b.d.ts', 'build/b.js', 'src/b.ts'].map((f) => ignore('/w/a', f))).toEqual([
      true,
      true,
      false,
    ])
    // CONTROL: a file its only writer takes back is an edit.
    const alone = makeWatchIgnore('/w/.vx', new Map([['/w/a', [['build/**', '!build/types/**']]]]))
    expect(alone('/w/a', 'build/types/b.d.ts')).toBe(false)
  })
})

describe('the folders under one folder', () => {
  // One loop over every project for every task took 11 s at 9,600 packages.
  it('are one range of the sorted list, a neighbour that sorts between never in it', () => {
    const dirs = [
      '/w',
      '/w/a',
      '/w/a-b',
      '/w/a-b/c',
      '/w/a.b',
      '/w/a/b',
      '/w/a/b/c',
      '/w/ab',
    ].sort()
    for (const dir of [...dirs, '/w/none', '/a', '/z']) {
      const found: string[] = []
      for (let i = firstFrom(dirs, `${dir}/`); dirs[i]?.startsWith(`${dir}/`) === true; i++)
        found.push(dirs[i]!)
      expect([dir, found]).toEqual([dir, dirs.filter((d) => d.startsWith(`${dir}/`))])
    }
  })
})

describe('the filter with projects inside projects', () => {
  it('judges a path by every project above it, and by no other', () => {
    const ignore = makeWatchIgnore(
      '/w/.vx/cache',
      new Map([
        ['/w', [['out/**']]],
        ['/w/a', [['dist/**']]],
        ['/w/a/b', [['gen/**']]],
      ]),
      new Map([
        ['/w', [['a/b/gen/kept.ts']]],
        ['/w/a', [['src/**']]],
        ['/w/a/b', [['**/*.ts']]],
        ['/w/ab', [['dist/**']]],
      ]),
    )
    const heard = (file: string): boolean => !ignore('/w', file)
    expect(
      ['out/x', 'a/dist/x', 'a/b/gen/x', 'a/b/gen/kept.ts', 'a/b/gen/o.ts', 'ab/dist/x', 'a/x'].map(
        (f) => [f, heard(f)],
      ),
    ).toEqual([
      ['out/x', false],
      ['a/dist/x', false],
      ['a/b/gen/x', false],
      ['a/b/gen/kept.ts', true],
      ['a/b/gen/o.ts', true],
      ['ab/dist/x', true],
      ['a/x', true],
    ])
  })
})
