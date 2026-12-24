// A worker's load inside a container with a limit: its own, not the machine's.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { containerOf } from '../src/container.js'
import { loadMeter } from '../src/worker.js'

let root: string
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'vx-dte-container-'))
})
afterEach(() => rm(root, { recursive: true, force: true }))

const put = async (file: string, text: string): Promise<void> => {
  await mkdir(path.dirname(path.join(root, file)), { recursive: true })
  await writeFile(path.join(root, file), text)
}
const at = async (membership: string) => {
  await put('self', membership)
  return containerOf({ root, membership: path.join(root, 'self') })
}

it('reads CPU and memory where the tightest limit is set, v2', async () => {
  await put('pod/cpu.max', '400000 100000\n')
  await put('pod/cpu.stat', 'usage_usec 9000000\n')
  await put('pod/job/cpu.max', '200000 100000\n')
  await put('pod/job/cpu.stat', 'usage_usec 5000000\nuser_usec 1\n')
  await put('pod/job/run/cpu.max', 'max 100000\n')
  await put('pod/memory.max', '1000\n')
  await put('pod/memory.current', '700\n')
  await put('pod/memory.stat', 'anon 1\ninactive_file 150\nactive_file 50\n')
  const c = await at('0::/pod/job/run\n')
  expect(c.cpuMs?.()).toBe(5000)
  expect(c.memory?.()).toBe(500)
})

it('reads them on v1, where CPU is counted in a hierarchy of its own', async () => {
  await put('cpu/job/cpu.cfs_quota_us', '200000\n')
  await put('cpu/job/cpu.cfs_period_us', '100000\n')
  await put('cpuacct/job/cpuacct.usage', '3000000000\n')
  await put('memory/job/memory.limit_in_bytes', '1000\n')
  await put('memory/job/memory.usage_in_bytes', '600\n')
  await put(
    'memory/job/memory.stat',
    'active_file 9\ntotal_inactive_file 60\ntotal_active_file 40\n',
  )
  const c = await at('4:memory:/job\n1:cpu,cpuacct:/job\n')
  expect(c.cpuMs?.()).toBe(3000)
  expect(c.memory?.()).toBe(500)
})

it('has nothing to read with no limit', async () => {
  await put('cpu.max', 'max 100000\n')
  await put('memory.max', 'max\n')
  expect(await at('0::/\n')).toEqual({})
  expect(containerOf({ root, membership: path.join(root, 'none') })).toEqual({})
})

// A 2-core container beside another job's 2 busy cores was sent work for 1.
it('leaves out what other programs on the machine use', async () => {
  let used = 0
  const from = performance.now()
  const meter = loadMeter(undefined, undefined, () => [1e6, 1e6], {
    container: { cpuMs: () => (used = performance.now() - from), memory: () => 42 },
    cores: 2,
  })
  try {
    await Bun.sleep(1_200)
    const now = meter.now()
    expect(used).toBeGreaterThan(0)
    expect(now.cpu).toBeCloseTo(1, 1)
    expect(now.avg).toBeCloseTo(1, 1)
    expect(now.memory).toBe(42)
  } finally {
    meter.stop()
  }
})
