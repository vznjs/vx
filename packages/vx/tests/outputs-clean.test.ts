// `outputs.clean: false` (2026-10-15): a miss leaves the declared
// outputs in place for the command (tsc's `.tsbuildinfo`), and the save
// stores every file the outputs match after the run, a leftover included.
// "You opt out of security" (M, 07:44): the clean-tree guarantee is off.

import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import {
  addProject,
  makeWorkspace,
  silentLogger,
  TIMEOUT,
  type Fixture,
} from './helpers/orchestrator-fixture.js'
import { run } from './helpers/orchestrator.js'

const task = (command: string, outputs: string, extra = ''): string => `
  export default {
    tasks: {
      build: {
        exec: { command: ${JSON.stringify(command)}, ${extra} },
        inputs: { files: ['src/**'] }, outputs: { files: ['dist/**']${outputs} }, cache: true,
      },
    },
  }
`

describe('outputs.clean', () => {
  let f: Fixture
  beforeEach(async () => {
    f = await makeWorkspace('vx-outputs-clean-')
  })
  afterEach(async () => {
    await rm(f.root, { recursive: true, force: true })
  })

  const build = async () =>
    (await run({ cwd: f.root, tasks: ['build'], log: silentLogger(f) })).outcomes[0]?.status

  const seed = async (dir: string, files: Record<string, string>) => {
    await mkdir(path.join(dir, 'dist'), { recursive: true })
    for (const [rel, body] of Object.entries(files)) await writeFile(path.join(dir, rel), body)
  }

  // Outputs are a task's own, not the cache's (M 2026-12-05, card "Yes,
  // clear for every task"): an uncached build left an older run's file in
  // `dist/` beside the new one.
  it(
    'a task with no cache cleans its outputs before it runs, --no-cache too; clean: false keeps them',
    async () => {
      const uncached = (extra: string) =>
        task('mkdir -p dist && cp src/a.txt dist/a.txt', extra).replace(', cache: true', '')
      const dir = await addProject(f.root, 'app', {
        files: { 'src/a.txt': 'v1' },
        config: uncached(''),
      })
      await seed(dir, { 'dist/old.txt': 'stale' })
      expect(await build()).toBe('success')
      expect(existsSync(path.join(dir, 'dist/old.txt'))).toBe(false)
      expect(await readFile(path.join(dir, 'dist/a.txt'), 'utf8')).toBe('v1')
      // --no-cache cleans too: clearing is running, not caching.
      await seed(dir, { 'dist/old.txt': 'stale' })
      const off = await run({
        cwd: f.root,
        tasks: ['build'],
        log: silentLogger(f),
        cacheFlags: { noCache: true },
      })
      expect(off.outcomes[0]?.status).toBe('success')
      expect(existsSync(path.join(dir, 'dist/old.txt'))).toBe(false)
      await seed(dir, { 'dist/old.txt': 'stale' })
      // clean: false keeps them.
      await writeFile(path.join(dir, 'vx.config.mjs'), uncached(', clean: false'))
      expect(await build()).toBe('success')
      expect(existsSync(path.join(dir, 'dist/old.txt'))).toBe(true)
    },
    TIMEOUT,
  )

  it(
    'false: a miss keeps what the outputs held, and saves all of it, a leftover included',
    async () => {
      const dir = await addProject(f.root, 'app', {
        files: { 'src/a.txt': 'v1' },
        config: task('cp src/a.txt dist/a.txt', ', clean: false'),
      })
      await seed(dir, { 'dist/.tsbuildinfo': 'incremental', 'dist/old.txt': 'stale' })
      expect(await build()).toBe('success')
      expect(await readFile(path.join(dir, 'dist/.tsbuildinfo'), 'utf8')).toBe('incremental')
      expect(existsSync(path.join(dir, 'dist/old.txt'))).toBe(true)
      expect(await build()).toBe('cache-hit')
      // The leftover is in the entry: a restore on a clean tree brings it back.
      await rm(path.join(dir, 'dist'), { recursive: true, force: true })
      expect(await build()).toBe('cache-hit')
      expect(await readFile(path.join(dir, 'dist/old.txt'), 'utf8')).toBe('stale')
      expect(await readFile(path.join(dir, 'dist/a.txt'), 'utf8')).toBe('v1')
    },
    TIMEOUT,
  )

  it(
    'false: a run that starts from nothing, or rewrites all it found, saves',
    async () => {
      const dir = await addProject(f.root, 'app', {
        files: { 'src/a.txt': 'v1' },
        config: task(
          'mkdir -p dist && cp src/a.txt dist/a.txt && echo i > dist/.tsbuildinfo',
          ', clean: false',
        ),
      })
      expect(await build()).toBe('success')
      expect(await build()).toBe('cache-hit')

      await writeFile(path.join(dir, 'src/a.txt'), 'v2')
      expect(await build()).toBe('success')
      expect(await build()).toBe('cache-hit')
      expect(await readFile(path.join(dir, 'dist/a.txt'), 'utf8')).toBe('v2')
    },
    TIMEOUT,
  )

  it(
    'the workspace sets the default, and a task overrides it',
    async () => {
      await writeFile(
        path.join(f.root, '.vx/workspace.mjs'),
        'export default { outputs: { clean: false } }\n',
      )
      const kept = await addProject(f.root, 'kept', {
        files: { 'src/a.txt': 'v1' },
        config: task('cp src/a.txt dist/a.txt', ''),
      })
      const cleaned = await addProject(f.root, 'cleaned', {
        files: { 'src/a.txt': 'v1' },
        config: task('mkdir -p dist && cp src/a.txt dist/a.txt', ', clean: true'),
      })
      await seed(kept, { 'dist/.tsbuildinfo': 'incremental' })
      await seed(cleaned, { 'dist/.tsbuildinfo': 'incremental' })
      const r = await run({ cwd: f.root, tasks: ['build'], log: silentLogger(f) })
      expect(r.outcomes.map((o) => o.status)).toEqual(['success', 'success'])
      expect(existsSync(path.join(kept, 'dist/.tsbuildinfo'))).toBe(true)
      expect(existsSync(path.join(cleaned, 'dist/.tsbuildinfo'))).toBe(false)
    },
    TIMEOUT,
  )

  it(
    "the workspace's value is in the key: turning the clean back on hits no entry holding a leftover",
    async () => {
      const ws = path.join(f.root, '.vx/workspace.mjs')
      await writeFile(ws, 'export default { outputs: { clean: false } }\n')
      const dir = await addProject(f.root, 'app', {
        files: { 'src/a.txt': 'v1', '.gitignore': 'dist\n' },
        config: task('mkdir -p dist && cp src/a.txt dist/a.txt', ''),
      })
      await seed(dir, { 'dist/old.txt': 'stale' })
      expect(await build()).toBe('success')
      // Warm runs over ignored outputs leave the run key memo a row the flip
      // must not read back.
      expect(await build()).toBe('cache-hit')
      expect(await build()).toBe('cache-hit')
      await writeFile(ws, 'export default { outputs: { clean: true } }\n')
      await rm(path.join(dir, 'dist'), { recursive: true, force: true })
      expect(await build()).toBe('success')
      expect(existsSync(path.join(dir, 'dist/old.txt'))).toBe(false)
      expect(await build()).toBe('cache-hit')
    },
    TIMEOUT,
  )

  it(
    'a retry still starts from clean outputs',
    async () => {
      const dir = await addProject(f.root, 'app', {
        files: { 'src/a.txt': 'v1' },
        config: task(
          'if [ -f dist/partial ]; then exit 3; fi; if [ ! -f tried ]; then touch tried dist/partial; exit 1; fi; cp src/a.txt dist/a.txt',
          ', clean: false',
          'retries: 1',
        ),
      })
      await seed(dir, { 'dist/.tsbuildinfo': 'incremental' })
      expect(await build()).toBe('success')
      expect(existsSync(path.join(dir, 'dist/partial'))).toBe(false)
      expect(existsSync(path.join(dir, 'dist/.tsbuildinfo'))).toBe(false)
      // The retry ran on a clean tree, so its outputs are an entry.
      expect(await build()).toBe('cache-hit')
    },
    TIMEOUT,
  )

  it(
    'a value that is no boolean is refused',
    async () => {
      await addProject(f.root, 'app', {
        files: { 'src/a.txt': 'v1' },
        config: task('true', ", clean: 'no'"),
      })
      await expect(build()).rejects.toThrow('outputs.clean must be true or false')
    },
    TIMEOUT,
  )

  // The tool's own record lies in dist too: it made only what changed, and the
  // page deleted by hand was missing from the entry, `--force` or not.
  it(
    'a file gone from the folder makes a task that keeps its outputs start clean; an older whole entry does not',
    async () => {
      const dir = await addProject(f.root, 'app', {
        files: { 'src/a': '1' },
        config: task(
          'mkdir -p dist/state; [ -z "$(ls dist/state)" ] || echo kept > ../../kept; for s in src/*; do n=$(basename $s); cmp -s $s dist/state/$n || { cp $s dist/$n.js; cp $s dist/state/$n; }; done; for s in dist/state/*; do n=$(basename $s); [ -e src/$n ] || rm $s dist/$n.js; done',
          ', clean: false',
        ),
      })
      const kept = path.join(f.root, 'kept')
      await build()
      await writeFile(path.join(dir, 'src/b'), '1')
      await build()
      await rm(path.join(dir, 'dist/b.js'))
      await rm(kept, { force: true })
      await writeFile(path.join(dir, 'src/a'), '2')
      expect(await build()).toBe('success')
      expect(existsSync(path.join(dir, 'dist/b.js'))).toBe(true)
      expect(existsSync(kept)).toBe(false)
      // CONTROL: back to the entry with one page, then an edit: nothing is gone.
      await rm(path.join(dir, 'src/b'))
      await writeFile(path.join(dir, 'src/a'), '1')
      await build()
      await writeFile(path.join(dir, 'src/a'), '3')
      await build()
      expect(existsSync(kept)).toBe(true)
    },
    TIMEOUT,
  )

  // The newest entry was not what lay there: a hit had laid an older one, or a
  // `--no-cache` run had saved none.
  it.each(['the task', 'the workspace'])(
    'a file gone after a hit or an unsaved run makes a task that keeps its outputs start clean: %s says so',
    async (who) => {
      if (who === 'the workspace')
        await writeFile(
          path.join(f.root, '.vx', 'workspace.mjs'),
          'export default { outputs: { clean: false } }\n',
        )
      const dir = await addProject(f.root, 'app', {
        files: { 'src/a': '1' },
        config: task(
          'mkdir -p dist/state; for s in src/*; do n=$(basename $s); cmp -s $s dist/state/$n || { cp $s dist/$n.js; cp $s dist/state/$n; }; done; for s in dist/state/*; do n=$(basename $s); [ -e src/$n ] || rm $s dist/$n.js; done',
          who === 'the task' ? ', clean: false' : '',
        ),
      })
      const page = path.join(dir, 'dist/b.js')
      const src = (name: string, body: string) => writeFile(path.join(dir, 'src', name), body)
      await src('b', '1')
      await build()
      await rm(path.join(dir, 'src/b'))
      await build()
      await src('a', '2')
      await build()
      await src('a', '1')
      await src('b', '1')
      expect(await build()).toBe('cache-hit')
      await rm(page)
      await src('a', '3')
      expect(await build()).toBe('success')
      expect(existsSync(page)).toBe(true)

      await rm(path.join(dir, 'src/b'))
      await build()
      await src('b', '1')
      await run({
        cwd: f.root,
        tasks: ['build'],
        log: silentLogger(f),
        cacheFlags: { noCache: true },
      })
      await rm(page)
      await src('a', '4')
      expect(await build()).toBe('success')
      expect(existsSync(page)).toBe(true)
    },
    TIMEOUT,
  )
})
