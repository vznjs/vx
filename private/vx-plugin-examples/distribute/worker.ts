// One worker of `distribute()`: a process with a checkout of its own. It joins
// the run with `hostRun`, so a task comes as its name alone, and vx runs it
// here as `vx run` would: its key from the files here, its command, its save.
// Orders come on stdin and answers go to stdout, one JSON line each. A real
// worker is a CI job on another machine.
import {
  type CacheFacts,
  type CapturedChunk,
  type ExecuteResult,
  type HostedRun,
  hostRun,
  type LedRequest,
  type SettledElsewhere,
} from '@vzn/vx'
import { lines } from './lines.ts'

export interface Ready {
  readonly led: LedRequest
  readonly facts: CacheFacts
}
export type Order =
  | {
      readonly id: number
      readonly task: string
      readonly key?: string
      readonly unsaved?: boolean
    }
  | { readonly id: number; readonly cancel: true }
export interface Answer {
  readonly id: number
  readonly settled?: SettledElsewhere
  readonly result?: ExecuteResult
  readonly output?: readonly CapturedChunk[]
  readonly error?: string
}

const here = process.argv[2]!
const say = (a: Answer): void => void process.stdout.write(`${JSON.stringify(a)}\n`)
const stops = new Map<number, AbortController>()
const readyHere = new Map<string, Promise<void>>()

/**
 * What `id` depends on, made here first: a cached result comes from the store,
 * and an uncached task runs on each machine that needs it.
 */
async function prepare(run: HostedRun, id: string): Promise<void> {
  const node = run.nodes.get(id)
  await Promise.all((node?.deps ?? []).map((dep) => prepare(run, dep)))
  for (const dep of node?.deps ?? []) {
    const exec = run.nodes.get(dep)?.config.exec
    // vx settles a group itself, and starts a server beside the command.
    if (exec?.command === undefined || exec.persistent !== undefined) continue
    let made = readyHere.get(dep)
    if (made === undefined)
      readyHere.set(
        dep,
        (made = run.run(dep, { reads: true }).then((r) => {
          if (!('settled' in r) || r.settled.facts['status'] === 'failed')
            throw new Error(`${dep}, which ${id} needs, failed on this worker`)
        })),
      )
    await made
  }
}

async function serve(run: HostedRun, order: Exclude<Order, { cancel: true }>): Promise<void> {
  const { id, task, ...how } = order
  const stop = new AbortController()
  stops.set(id, stop)
  try {
    await prepare(run, task)
    const ran = await run.run(task, { ...how, stop: stop.signal })
    if (!('settled' in ran)) throw new Error(`its key here is ${ran.key}, not ${how.key}`)
    // Saved under its key if it may be; if not, under one only this run knows.
    let entry = ran.saved ? ran.key! : undefined
    if (entry === undefined && run.nodes.get(task)?.config.outputs !== undefined) {
      entry = crypto.randomUUID().replaceAll('-', '')
      await run.keep(task, entry, ran, true)
    }
    if (entry !== undefined && (await run.artifacts.uploaded?.(entry)) === false)
      throw new Error(`the store did not take its entry ${entry}`)
    say({
      id,
      settled: { ...ran.settled, ...(entry === undefined ? {} : { entry }) },
      output: ran.output,
      ...(ran.result === undefined ? {} : { result: ran.result }),
    })
  } catch (err) {
    say({ id, error: String(err) })
  } finally {
    stops.delete(id)
  }
}

const orders = lines(Bun.stdin.stream())
const { led, facts } = JSON.parse((await orders.next()).value!) as Ready
const { root, env, ...asked } = led
const toStderr = (line: string): void => console.error(line)
await hostRun({
  cwd: here,
  ...asked,
  env: { env, root, here },
  facts: () => facts,
  cache: { localRead: true, localWrite: true, remoteRead: true, remoteWrite: true },
  log: {
    status() {},
    warn: toStderr,
    taskStdout() {},
    taskStderr() {},
    taskComplete() {},
  },
  async serve(run) {
    const work = new Set<Promise<void>>()
    for await (const line of orders) {
      const order = JSON.parse(line) as Order
      if ('cancel' in order) stops.get(order.id)?.abort('SIGTERM')
      else {
        const p = serve(run, order).finally(() => work.delete(p))
        work.add(p)
      }
    }
    await Promise.all(work)
  },
})
