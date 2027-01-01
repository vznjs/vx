// Peak memory of a vx run whose task prints a lot (harness:
// tests/helpers/memory-ceiling.ts). Before #5468 the reader thread took a
// task's output as fast as it came: 1 GiB streamed peaked near 1.9 GB here
// and a cached 1 GiB log 1.1 GB.
//
// `.unsafe`: a traced task's exit is strace's, and strace failed under
// output floods before (output-memory.unsafe.test.ts, item 925).

import { mkdtempSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { pluginSource } from './helpers/plugin.js'
import { until } from './helpers/watch-loop.js'
import {
  floor,
  linux,
  MIB,
  peakMib,
  removeScratch,
  run,
  scratch,
  spawnVx,
  task,
  text,
  TIMEOUT,
  workspace,
} from './helpers/memory-ceiling.js'

// 5,000 projects' files take minutes to remove on a loaded disk.
afterEach(removeScratch, TIMEOUT * 3)

// vx's stdout read from 2 s in, 1 MiB per 20 ms at most. Braced: unbraced,
// vx was piped into `sleep 2` alone, and the loop read nothing of it.
const SLOW =
  '{ sleep 2; while c=$(dd bs=64k count=16 iflag=fullblock status=none | wc -c); [ "$c" -gt 0 ]; do sleep 0.02; done; }'

/**
 * The live heap, in MiB, once `tasks` cached tasks have each printed 4 MiB
 * (and failed, with `fail`), read while one more task waits. `remote`
 * adds a remote the run writes, whose uploads wait for the run's end. The
 * least of four readings, or of 15 s of them with `enough`, which ends them.
 */
async function heldMib(
  tasks: number,
  fail: boolean,
  remote = false,
  enough?: number,
): Promise<number> {
  const names = Array.from({ length: tasks }, (_, i) => `t${i}`)
  const each = names
    .map((n) => {
      const command = `${text(4 * MIB)}; touch ../../${n}.done${fail ? '; exit 1' : ''}`
      return `${n}: { exec: { command: ${JSON.stringify(command)} }, inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true }`
    })
    .join(', ')
  // It waits for every one's mark, not on them: a failure skips its dependants.
  const wait = `until [ $(ls ../../*.done | wc -l) -eq ${tasks} ]; do sleep 0.1; done; touch ../../.ready; sleep 60`
  const store = scratch(mkdtempSync(path.join(os.tmpdir(), 'vx-mem-remote-')))
  const at = (h: string): string => `${JSON.stringify(store)} + '/' + ${h}`
  const plugin = pluginSource(
    'test/file-remote',
    `{ cache: () => ({
        endpoint: ${JSON.stringify(store)},
        async has(h) { const f = Bun.file(${at('h')}); return (await f.exists()) ? { size: f.size } : null },
        async get() { return null },
        async put(h, body) { await Bun.write(${at('h')}, body) },
      }) }`,
  )
  const root = await workspace(
    {
      a: `export default { tasks: { ${each}, end: { exec: { command: ${JSON.stringify(wait)} } } } }\n`,
    },
    remote ? { plugins: [plugin] } : {},
  )
  const policy = remote ? ['--cache-policy=local:rw,remote:rw'] : []
  const s = spawnVx(root, [
    'run',
    ...names.map((n) => `a#${n}`),
    'a#end',
    '--concurrency',
    '3',
    ...policy,
  ])
  try {
    await until(() => Bun.file(path.join(root, '.ready')).exists(), 'the last task', 60_000)
    // A mark lands before its task is saved, and a loaded CI worker was still
    // saving half a second later (+127 MiB, 2027-01-01). What vx lets go of
    // shows in a later reading; what it keeps to the run's end never does.
    const heap = `${s.probe}.heap`
    const readings = async (): Promise<number[]> =>
      (await Bun.file(heap).exists())
        ? (await readFile(heap, 'utf8')).trim().split('\n').filter(Boolean).map(Number)
        : []
    let least = Infinity
    for (let n = 1; n <= (enough === undefined ? 4 : 30); n++) {
      await Bun.sleep(500)
      s.proc.kill('SIGUSR2')
      await until(async () => (await readings()).length >= n, 'a heap reading')
      least = Math.min(...(await readings())) / MIB
      if (enough !== undefined && least < enough) break
    }
    return least
  } finally {
    s.proc.kill('SIGKILL')
  }
}

let base = 0
beforeAll(async () => {
  if (linux) base = await floor()
}, TIMEOUT)

describe.skipIf(!linux)('vx peak memory under task output', () => {
  it(
    'a task printing 1 GiB streams live in bounded memory',
    async () => {
      // Measured +23 MiB; +1,830 before #5468.
      const root = await workspace({ a: task(text(1024 * MIB)) })
      const { peak, out } = await run(root, ['a#out', '--no-cache'])
      expect(out).toContain('success')
      expect(peak - base).toBeLessThan(128)
    },
    TIMEOUT,
  )

  it(
    'a reader slower than the task holds vx back, not its memory',
    async () => {
      // Bun queues what a full pipe refuses: 128 MiB measured +260 MiB
      // before out-pace.ts.
      const root = await workspace({ a: task(text(128 * MIB)) })
      const s = spawnVx(root, ['run', 'a#out', '--no-cache'], SLOW)
      expect((await peakMib(s)) - base).toBeLessThan(96)
    },
    TIMEOUT,
  )

  it(
    'a cached task printing 512 MiB saves and replays in bounded memory',
    async () => {
      // The log keeps a head and a tail (CAPTURE_*_CHARS, 8 Mi each). 1 GiB
      // measured +148 MiB saving and +83 replaying; +1,019 saving before #5468.
      const root = await workspace({
        a: task(text(512 * MIB), ', outputs: { files: [] }, cache: true'),
      })
      const miss = await run(root, ['a#out'])
      const hit = await run(root, ['a#out'])
      expect(hit.out).toContain('local 1✓')
      expect(miss.peak - base).toBeLessThan(256)
      expect(hit.peak - base).toBeLessThan(256)
    },
    TIMEOUT,
  )

  it(
    'a run of several tasks keeps what it prints in a file, not memory',
    async () => {
      // Several requested tasks each print as one block when they end, read
      // back from the file their output waited in. Held in memory, 256 MiB
      // measured +582 MiB, 2.3 bytes per byte. Read by a slow reader: a
      // frame written without waiting for it sat in Bun's queue whole.
      const root = await workspace({ a: task(text(256 * MIB)), b: task('true') })
      const s = spawnVx(root, ['run', 'out', '--all', '--no-cache'], SLOW)
      expect((await peakMib(s)) - base).toBeLessThan(128)
    },
    TIMEOUT,
  )

  it(
    "errors-only keeps a failed task's output in a file until the run's end",
    async () => {
      // 300 MiB of a failed task's output: the logger held it, and its frame
      // until the summary; then, read back from its file, written whole into
      // Bun's queue for a slow reader (+299 MiB on CI).
      const root = await workspace({ a: task(`${text(300 * MIB)}; exit 1`) })
      const s = spawnVx(root, ['run', 'a#out', '--no-cache', '--output-logs=errors-only'], SLOW)
      expect((await peakMib(s, 1)) - base).toBeLessThan(128)
    },
    TIMEOUT,
  )

  it(
    "a cached task's output is let go once its entry is saved, not at the run's end",
    async () => {
      // Each saved task's log stayed reachable until the run ended, through a
      // closure the run keeps for dependants (cached-task.ts addedOf): 40
      // tasks printing 21 MB each held 1.1 GiB. Read as the live heap while
      // the last task waits, 15 tasks against 3: main held 8 MiB more for each
      // (+99 MiB).
      const few = await heldMib(3, false)
      const many = await heldMib(15, false, false, few + 32)
      expect(many - few).toBeLessThan(32)
    },
    TIMEOUT,
  )

  it(
    "a failed cached task keeps only its failure's head and tail",
    async () => {
      // A failure's kept log (run.logs.failedHead / failedTail) was slices of
      // the whole capture's text, which a slice keeps alive: each failure held
      // its whole kept log until the run ended. 15 failures against 3.
      const few = await heldMib(3, true)
      const many = await heldMib(15, true, false, few + 32)
      expect(many - few).toBeLessThan(32)
    },
    TIMEOUT,
  )

  it(
    'an upload waiting for the run to drain holds the artifact, not the log',
    async () => {
      // A remote's upload waits for the run's end, and the closure holding it
      // was made in the async save, which kept the whole entry, log and all.
      const few = await heldMib(3, false, true)
      const many = await heldMib(15, false, true, few + 32)
      expect(many - few).toBeLessThan(32)
    },
    TIMEOUT,
  )
})
