// The watch loop under a task with NO cache block, end to end: its own
// writes are undeclared, and the price is one redundant cycle per edit —
// never a loop, with or without a gap between a delete and the rebuild.
// Fixture and markers: `helpers/watch-loop.ts`; the edit-cycle claims are
// `watch-loop.test.ts`.

import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'bun:test'
import {
  SETTLE_MS,
  executions,
  initialOnly,
  startWatch,
  until,
  useWatchFixture,
} from './helpers/watch-loop.js'
import { gitIn } from './helpers/workspace.js'

describe('vx watch loop (e2e): undeclared outputs', () => {
  const f = useWatchFixture()

  it('an UNCACHED task that writes into its project costs exactly one extra execution per edit, then quiet', async () => {
    // No cache block declares no outputs, so the task's own `dist/out.txt`
    // is an undeclared write the watcher sees. Its bytes are unknown until
    // seen, and a user's edit during the run is indistinguishable from the
    // task's write without the task's write set — so the price is one
    // redundant cycle per edit (the second run writes the same bytes and
    // the content gate stops it), never a loop. Measured 2026-09-10; the
    // fix is to declare the output. Nothing after the initial run: its
    // write landed before the watchers were armed.
    await writeFile(
      path.join(f.dir, 'vx.config.mjs'),
      `export default { tasks: { build: { exec: { command: 'mkdir -p dist && cat src/*.txt > dist/out.txt && echo run >> ${f.log}' } } } }\n`,
    )
    f.watch = startWatch(f.root)
    const w = f.watch
    await until(() => w.out().includes('watching '), 'the watching marker')
    await Bun.sleep(SETTLE_MS)
    await initialOnly(w, f.log)
    expect(w.cycles()).toBe(0)

    // One number for BOTH delivery modes. It used to be three under events
    // and two under polling, explained as the edit and the task's own write
    // landing in the same 250 ms sample. That explanation was wrong: the
    // poller never sampled the write at all, because `POLL_SKIP` refused to
    // descend into `dist` whether or not a task declared it (item 482). With
    // the poller reading the run's own ignore filter instead of a hard-coded
    // name, the two watchers report the same tree and cost the same cycles.
    const runs = 3
    await writeFile(path.join(f.dir, 'src', 'a.txt'), 'a2\n')
    await until(
      async () => (await executions(f.log)) === runs,
      'the edit cycle and its one redundant follower',
    )
    await Bun.sleep(SETTLE_MS)
    expect(await executions(f.log)).toBe(runs)
    expect(w.cycles()).toBe(runs - 1)
    expect(w.out()).toContain('changed app dist/out.txt')
  }, 40_000)

  it.each([
    ['no gap', ''],
    ['a gap between the delete and the rebuild, as rimraf && tsc has', 'sleep 0.3; '],
  ])(
    'an UNCACHED task that deletes and recreates its output settles after one redundant cycle (%s)',
    async (_shape, gap) => {
      // The shape of most build scripts — `rm -rf dist && tsc` — with no
      // outputs declared. Before this pin the loop never settled: a
      // deletion and a directory each passed the content gate
      // unconditionally, and with a gap the debounce fired mid-run on a
      // `dist` that was gone and not yet rebuilt (2026-09-10, one edit:
      // 780 executions in two minutes). Now a path is judged on its
      // SETTLED state, one window after the run — a directory's entries'
      // names and sizes — so the rebuilt `dist` is the `dist` the loop
      // last saw. Differential: with the gate passing directories
      // through, executions climb past 3 within the settle window.
      await writeFile(
        path.join(f.dir, 'vx.config.mjs'),
        `export default { tasks: { build: { exec: { command: 'rm -rf dist; ${gap}mkdir -p dist; cat src/*.txt > dist/out.txt; echo run >> ${f.log}' } } } }\n`,
      )
      f.watch = startWatch(f.root)
      const w = f.watch
      await until(() => w.out().includes('watching '), 'the watching marker')
      await Bun.sleep(SETTLE_MS)
      await initialOnly(w, f.log)

      const runs = 3 // both modes; see the row above
      await writeFile(path.join(f.dir, 'src', 'a.txt'), 'a2\n')
      await until(
        async () => (await executions(f.log)) === runs,
        'the edit cycle and its one redundant follower',
      )
      await Bun.sleep(SETTLE_MS * 2)
      expect(await executions(f.log)).toBe(runs)
      expect(w.cycles()).toBe(runs - 1)
      // The follower is labelled by what arrived — the task's own dist —
      // not by the edit that started the cycle it landed in. Asserted in
      // both modes since item 482: the poller sees the same write now.
      {
        expect(w.out().split('\nchanged ')[2]).not.toContain('src/a.txt')
        expect(w.out()).toContain('changed app dist')
      }
    },
    40_000,
  )

  it('a page saved by hand beside the committed file an uncached task writes starts no loop', async () => {
    await writeFile(
      path.join(f.dir, 'vx.config.mjs'),
      `export default { tasks: { build: { exec: { command: 'sleep 0.1; cat src/a.txt > docs/api && echo run >> ${f.log}' }, inputs: { files: ['src/**'] }, outputs: { files: ['docs/**'] } } } }\n`,
    )
    await mkdir(path.join(f.dir, 'docs'))
    await writeFile(path.join(f.dir, 'docs', 'api'), 'x\n')
    await writeFile(path.join(f.dir, 'docs', 'guide'), 'v1\n')
    const git = gitIn(f.root)
    git('add', '-A')
    git('commit', '-q', '-m', 'docs')
    f.watch = startWatch(f.root)
    const w = f.watch
    await until(() => w.out().includes('watching '), 'the watching marker')
    await Bun.sleep(SETTLE_MS)
    await writeFile(path.join(f.dir, 'docs', 'guide'), 'mine\n')
    await Bun.sleep(SETTLE_MS)
    const before = await executions(f.log)
    await writeFile(path.join(f.dir, 'src', 'a.txt'), 'a2\n')
    await until(async () => (await executions(f.log)) > before, 'the edit cycle')
    await Bun.sleep(2 * SETTLE_MS)
    // One redundant cycle, for the task's own file: its bytes are unknown till seen.
    expect(await executions(f.log)).toBeLessThanOrEqual(before + 2)
    expect(await readFile(path.join(f.dir, 'docs', 'guide'), 'utf8')).toBe('mine\n')
  }, 40_000)

  // Each watch judged the committed file while the other's run was half-way
  // through it and built again, in turn, twice a second until one was stopped.
  it('two watches over one uncached task that writes a committed file come to rest after an edit', async () => {
    await writeFile(
      path.join(f.dir, 'vx.config.mjs'),
      `export default { tasks: { build: { exec: { command: 'sleep 0.3; cat src/a.txt > api && echo run >> ${f.log}' }, inputs: { files: ['src/**'] }, outputs: { files: ['api'] } } } }\n`,
    )
    await writeFile(path.join(f.dir, 'api'), 'a1\n')
    const git = gitIn(f.root)
    git('add', '-A')
    git('commit', '-q', '-m', 'api')
    f.watch = startWatch(f.root)
    const w = f.watch
    await until(() => w.out().includes('watching '), 'the watching marker')
    const second = startWatch(f.root)
    try {
      await until(() => second.out().includes('watching '), 'the second watching marker')
      await Bun.sleep(2 * SETTLE_MS)
      const before = await executions(f.log)
      await writeFile(path.join(f.dir, 'src', 'a.txt'), 'a2\n')
      await until(async () => (await executions(f.log)) >= before + 2, 'a build by each watch')
      await Bun.sleep(4 * SETTLE_MS)
      const rested = await executions(f.log)
      await Bun.sleep(3 * SETTLE_MS)
      expect(await executions(f.log)).toBe(rested)
      expect(await readFile(path.join(f.dir, 'api'), 'utf8')).toBe('a2\n')
    } finally {
      second.proc.kill('SIGTERM')
      await second.proc.exited
    }
  }, 60_000)

  // Any write to an ignored file while a cycle ran was the run's own, so a
  // `.env.local` saved while the tests ran was never built. A cached task
  // declares what it writes; the log it does not costs one cycle, once.
  it('an ignored file saved while a cached task runs is built; a log that task rewrites costs one cycle, once', async () => {
    const env = path.join(f.dir, '.env.local')
    const [gate, on] = [`${f.log}.gate`, `${f.log}.on`]
    await writeFile(path.join(f.dir, '.gitignore'), '.env.local\nout.txt\ntest.log\n')
    await writeFile(env, 'KEY=1\n')
    await writeFile(path.join(f.dir, 'test.log'), '')
    await writeFile(
      path.join(f.dir, 'vx.config.mjs'),
      `export default { tasks: {
        build: { exec: { command: 'cat .env.local > out.txt; echo run >> ${f.log}' } },
        test: {
          exec: { command: 'date +%s%N > test.log; if [ -f ${gate} ]; then touch ${on}; while [ -f ${gate} ]; do sleep 0.02; done; fi' },
          dependsOn: ['build'], inputs: { files: ['src/**'], tasks: [] }, outputs: { files: [] }, cache: true,
        },
      } }\n`,
    )
    f.watch = startWatch(f.root, ['--all'], {}, 'test')
    const w = f.watch
    await until(() => w.out().includes('watching '), 'the watching marker')
    await Bun.sleep(SETTLE_MS)
    const src = path.join(f.dir, 'src', 'a.txt')
    // The log's one cycle.
    await writeFile(src, 'a2\n')
    await Bun.sleep(4 * SETTLE_MS)
    const first = await executions(f.log)
    await writeFile(src, 'a3\n')
    await until(async () => (await executions(f.log)) > first, 'the second edit')
    await Bun.sleep(4 * SETTLE_MS)
    expect(await executions(f.log)).toBe(first + 1)

    await writeFile(gate, '')
    await writeFile(src, 'a4\n')
    await until(() => Bun.file(on).exists(), 'the test to run')
    await Bun.sleep(300)
    await writeFile(env, 'KEY=2\n')
    await Bun.sleep(300)
    await rm(gate)
    const out = (): Promise<string> => readFile(path.join(f.dir, 'out.txt'), 'utf8')
    await until(async () => (await out()) === 'KEY=2\n', 'the build of the saved file')
  }, 40_000)
})
