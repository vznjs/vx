// `vx watch` gives back what each cycle took (harness:
// tests/helpers/memory-ceiling.ts). The heap after a full collection,
// read through the probe's SIGUSR2, is exact where RSS is the allocator's
// high-water: over 240 cycles each printing 2 MB it read 22 MiB at cycle
// 20 and 29-32 MiB from cycle 40 to 240. A cycle that kept its output
// would add 200 MiB here.

import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { SETTLE_MS, until } from './helpers/watch-loop.js'
import {
  floor,
  linux,
  peakMib,
  removeScratch,
  spawnVx,
  TIMEOUT,
  workspace,
} from './helpers/memory-ceiling.js'

// 5,000 projects' files take minutes to remove on a loaded disk.
afterEach(removeScratch, TIMEOUT * 3)

// Read from cycle 40: the heap settles by then (21 MiB at 20, 31 at 40,
// 28-31 from 40 to 200), and read from 20 the settling alone read 17.6 MiB
// of growth on a loaded runner.
const CYCLES = 100
const WARM = 40

let base = 0
beforeAll(async () => {
  if (linux) base = await floor()
}, TIMEOUT)

describe.skipIf(!linux)('vx watch memory over time', () => {
  it(
    `${CYCLES} cycles hold the heap flat and the peak bounded`,
    async () => {
      const root = await workspace({
        a: `export default { tasks: { out: { exec: { command: 'mkdir -p dist; cat src/a.txt > dist/o.txt; head -c 2000000 /dev/zero | tr "\\\\0" x' }, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true } } }\n`,
      })
      const w = spawnVx(root, ['watch', 'a#out'])
      try {
        await until(() => w.out().includes('watching'), 'watching')
        await Bun.sleep(SETTLE_MS)
        const heapFile = `${w.probe}.heap`
        const heapMib = async (): Promise<number> => {
          const lines = async () =>
            (await Bun.file(heapFile).exists())
              ? (await readFile(heapFile, 'utf8')).trim().split('\n')
              : []
          const before = (await lines()).length
          w.proc.kill('SIGUSR2')
          await until(async () => (await lines()).length > before, 'a heap reading')
          return Number((await lines()).at(-1)) / 1024 / 1024
        }
        // The least of three readings: a frame closes before its cycle's
        // last buffers are let go, so one reading may hold them (CI read
        // 34 MiB of growth once, then passed on rerun; locally under load
        // 0-1.5). A leak lifts all three.
        const settledMib = async (): Promise<number> => {
          const seen: number[] = []
          for (let n = 0; n < 3; n++) {
            if (n > 0) await Bun.sleep(250)
            seen.push(await heapMib())
          }
          return Math.min(...seen)
        }
        let warm = 0
        for (let i = 1; i <= CYCLES; i++) {
          await writeFile(path.join(root, 'packages', 'a', 'src', 'a.txt'), `edit ${i}\n`)
          await until(
            () => w.closed() > i,
            `cycle ${i}\n${w.out().slice(-2000)}\n${w.err().slice(-2000)}`,
            30_000,
          )
          if (i === WARM) warm = await settledMib()
        }
        const grown = (await settledMib()) - warm
        w.proc.kill('SIGINT')
        const peak = await peakMib(w)
        expect(grown).toBeLessThan(16)
        // Measured +85 MiB.
        expect(peak - base).toBeLessThan(256)
      } finally {
        w.proc.kill('SIGKILL')
      }
    },
    TIMEOUT,
  )
})
