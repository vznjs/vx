// What a container's own processes use of it. Inside one, `os.cpus()` and
// `os.totalmem()` read the whole machine, so another container's CPU was
// taken for this worker's system and halved its cores.

import { readFileSync } from 'node:fs'
import path from 'node:path'

export interface ContainerProbe {
  /** The cgroup filesystem root. Default `/sys/fs/cgroup`. */
  readonly root?: string
  /** This process's cgroup membership file. Default `/proc/self/cgroup`. */
  readonly membership?: string
}

export interface Container {
  /** CPU time its processes used so far, ms; none with no CPU limit. */
  readonly cpuMs?: () => number | undefined
  /** Memory its processes hold, less file cache the kernel may drop, bytes; none with no memory limit. */
  readonly memory?: () => number | undefined
}

/** The CPU and memory limits' cgroups this process runs in, each read where its tightest limit is set. */
export function containerOf(probe: ContainerProbe = {}): Container {
  const root = probe.root ?? '/sys/fs/cgroup'
  const lines = (read(probe.membership ?? '/proc/self/cgroup') ?? '')
    .split('\n')
    .map((l) => l.split(':'))
    .filter((p) => p.length >= 3)
  const under = (controller: string): string | undefined =>
    lines
      .find((p) => p[1]!.split(',').includes(controller))
      ?.slice(2)
      .join(':')
  const unified = lines
    .find((p) => p[1] === '')
    ?.slice(2)
    .join(':')
  const cpu = unified === undefined ? undefined : tightest(root, unified, quotaV2)
  const cpuV1 = under('cpu')
  const v1 =
    cpu !== undefined || cpuV1 === undefined
      ? undefined
      : tightest(path.join(root, 'cpu'), cpuV1, quotaV1)
  const memory = unified === undefined ? undefined : tightest(root, unified, memoryV2)
  const memV1 = under('memory')
  const m1 =
    memory !== undefined || memV1 === undefined
      ? undefined
      : tightest(path.join(root, 'memory'), memV1, memoryV1)
  // v1 counts CPU in a hierarchy of its own, the same path in it.
  const acct = v1 === undefined ? undefined : path.join(root, 'cpuacct', v1)
  return {
    ...(cpu !== undefined
      ? {
          cpuMs: () =>
            scaled(field(read(path.join(root, cpu, 'cpu.stat')), 'usage_usec'), 1 / 1000),
        }
      : acct !== undefined
        ? { cpuMs: () => scaled(number(read(path.join(acct, 'cpuacct.usage'))), 1 / 1e6) }
        : {}),
    ...(memory !== undefined
      ? {
          memory: () => held(path.join(root, memory), 'memory.current', ''),
        }
      : m1 !== undefined
        ? {
            memory: () => held(path.join(root, 'memory', m1), 'memory.usage_in_bytes', 'total_'),
          }
        : {}),
  }
}

/** The directory from `at` up to `root` with the smallest limit, relative to `root`; none sets one. */
function tightest(
  root: string,
  at: string,
  limit: (dir: string) => number | undefined,
): string | undefined {
  let best: { dir: string; limit: number } | undefined
  let dir = path.posix.normalize(`/${at}`)
  for (;;) {
    const n = limit(path.join(root, dir))
    if (n !== undefined && n > 0 && (best === undefined || n < best.limit)) best = { dir, limit: n }
    if (dir === '/') return best?.dir
    dir = path.posix.dirname(dir)
  }
}

function quotaV2(dir: string): number | undefined {
  const [quota, period] = (read(path.join(dir, 'cpu.max')) ?? '').trim().split(/\s+/)
  return scaled(number(quota), 1 / (number(period) ?? 100_000))
}

function quotaV1(dir: string): number | undefined {
  const quota = number(read(path.join(dir, 'cpu.cfs_quota_us')))
  return scaled(quota, 1 / (number(read(path.join(dir, 'cpu.cfs_period_us'))) ?? 100_000))
}

const memoryV2 = (dir: string): number | undefined => number(read(path.join(dir, 'memory.max')))

/** v1 writes ~2^63 for no limit. */
function memoryV1(dir: string): number | undefined {
  const n = number(read(path.join(dir, 'memory.limit_in_bytes')))
  return n !== undefined && n < 2 ** 60 ? n : undefined
}

/** Its use less its file cache: a page read twice is `active_file`, and the kernel drops that too. */
function held(dir: string, usage: string, prefix: string): number | undefined {
  const n = number(read(path.join(dir, usage)))
  if (n === undefined) return undefined
  const stat = read(path.join(dir, 'memory.stat'))
  const cache = (name: string) => field(stat, `${prefix}${name}`) ?? 0
  return Math.max(0, n - cache('inactive_file') - cache('active_file'))
}

const scaled = (n: number | undefined, by: number): number | undefined =>
  n === undefined ? undefined : n * by

/** A counter file's number; none for `max`, or a file that is not there. */
function number(text: string | undefined): number | undefined {
  const n = Number(text === undefined || text.trim() === '' ? Number.NaN : text)
  return Number.isFinite(n) ? n : undefined
}

function field(text: string | undefined, name: string): number | undefined {
  return number(
    text
      ?.split('\n')
      .find((l) => l.startsWith(`${name} `))
      ?.slice(name.length + 1),
  )
}

function read(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    // quiet: not in this kernel or container: it bounds nothing
    return undefined
  }
}
