// A minimal Distributed task execution, on vx's public contract alone: one
// run spread over `workers` processes it starts, each with a copy of the
// checkout. A worker is sent a task's name and runs it with `hostRun`; what
// its vx says of it (`settled`) is the outcome, and its files come back
// through a store both sides read. A real one starts its workers on other
// machines, and the store is a remote cache.
import { cp, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  definePlugin,
  executorFallback,
  type MachineReport,
  type TaskExecutor,
  type VxPlugin,
} from '@vzn/vx'
import { dirCache } from '../plugins/cache.ts'
import { lines } from './lines.ts'
import type { Answer, Order, Ready } from './worker.ts'

/** Where the workers find the run's store. */
const STORE = 'VX_DISTRIBUTE_STORE'

interface Worker {
  readonly name: string
  readonly child: ReturnType<typeof Bun.spawn<'pipe', 'pipe', 'inherit'>>
  readonly dir: string
  readonly waiting: Map<number, (answer: Omit<Answer, 'id'>) => void>
  busy: boolean
  done: number
  failed: number
}

export function distribute(workers = 2): VxPlugin {
  let pool: Worker[] = []
  return definePlugin(import.meta, {
    cache: (ctx) =>
      dirCache(process.env[STORE] ?? path.join(ctx.cacheDir, 'distribute')).cache!(ctx),
    executor(ctx) {
      const where = new Map<string, string>()
      let next = 0
      let started: Promise<void> | undefined
      // Asked as the first task is sent: the run is known by then.
      const startAll = async (): Promise<void> => {
        const ready: Ready = { led: ctx.led(), facts: await ctx.cacheFacts() }
        const store = process.env[STORE] ?? path.join(ctx.cacheDir, 'distribute')
        pool = await Promise.all(
          Array.from({ length: workers }, (_, i) =>
            start(`w#${i + 1}`, ctx.workspaceRoot, store, ready),
          ),
        )
      }
      const executor: TaskExecutor = {
        name: 'distribute',
        // `settles`: the vx that ran it judged and saved it, so core here does
        // neither. `capacity` is how many tasks core hands it at once.
        capabilities: { remote: true, settles: true, capacity: workers },
        async execute(req) {
          await (started ??= startAll())
          const w = pool.find((p) => !p.busy)!
          w.busy = true
          where.set(req.taskId, w.name)
          const id = next++
          const answer = new Promise<Omit<Answer, 'id'>>((resolve) => w.waiting.set(id, resolve))
          const cancel = (): void => send(w, { id, cancel: true })
          req.signal?.addEventListener('abort', cancel, { once: true })
          send(w, {
            id,
            task: req.taskId,
            ...(req.cacheKey === undefined ? {} : { key: req.cacheKey }),
            ...(req.unsaved === true ? { unsaved: true } : {}),
          })
          const { settled, result, output, error } = await answer.finally(() => {
            w.busy = false
            req.signal?.removeEventListener('abort', cancel)
          })
          // A worker that died never ran it: core runs it on this machine.
          if (error === GONE) throw executorFallback(`${w.name}: ${error}`)
          if (settled === undefined) throw new Error(`${w.name}: ${error}`)
          for (const c of output ?? []) (c.err ? req.onStderr : req.onStdout)(c.text)
          const ok = settled.facts['status'] !== 'failed'
          if (ok) w.done++
          else w.failed++
          return {
            durationMs: result?.durationMs ?? 0,
            exitCode: ok ? 0 : result?.exitCode || 1,
            stdout: '',
            stderr: '',
            violations: [],
            settled,
            where: w.name,
          }
        },
        distribution: {
          running: (id) => where.get(id),
          footer: () => [['workers', pool.map((w) => `${w.name} ${w.done} done`).join(', ')]],
          machines: () =>
            pool.map((w): MachineReport => ({
              name: w.name,
              status: w.child.exitCode === null ? 'online' : 'gone',
              cores: 1,
              memoryBytes: 0,
              done: w.done,
              failed: w.failed,
              onlineMs: 0,
              busyMs: 0,
              cpuPeak: 0,
              cpuAvg: 0,
              memoryPeakBytes: 0,
              memoryAvgBytes: 0,
              utilization: 0,
            })),
        },
      }
      return executor
    },
    async teardown() {
      for (const w of pool) void w.child.stdin.end()
      await Promise.all(
        pool.map(async (w) => {
          await w.child.exited
          await rm(w.dir, { recursive: true, force: true })
        }),
      )
    },
  })
}

const GONE = 'the worker exited'

function send(w: Pick<Worker, 'child'>, line: Order | Ready): void {
  void w.child.stdin.write(`${JSON.stringify(line)}\n`)
  void w.child.stdin.flush()
}

/** The files git lists in `root`, copied to a folder of the worker's own; a real one checks out and installs. */
async function checkout(root: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'vx-distribute-worker-'))
  const git = Bun.spawnSync(['git', 'ls-files', '-coz', '--exclude-standard'], { cwd: root })
  for (const file of git.stdout.toString().split('\0'))
    if (file !== '')
      await cp(path.join(root, file), path.join(dir, file), { verbatimSymlinks: true })
  Bun.spawnSync(['git', 'init', '-q'], { cwd: dir })
  return dir
}

async function start(name: string, root: string, store: string, ready: Ready): Promise<Worker> {
  const dir = await checkout(root)
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, 'worker.ts'), dir], {
    env: { ...process.env, [STORE]: path.resolve(root, store), VX_CACHE_DIR: '.vx/cache' },
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'inherit',
  })
  const w: Worker = { name, child, dir, waiting: new Map(), busy: false, done: 0, failed: 0 }
  send(w, ready)
  void (async () => {
    for await (const line of lines(child.stdout)) {
      const { id, ...answer } = JSON.parse(line) as Answer
      w.waiting.get(id)?.(answer)
      w.waiting.delete(id)
    }
    // Gone: every task it held is given back.
    for (const resolve of w.waiting.values()) resolve({ error: GONE })
    w.waiting.clear()
  })()
  return w
}
