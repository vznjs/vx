// `github()`: the workers one demand starts are one `workflow_dispatch` per
// size, naming the run, the relay, the commit and the workers; a refused
// dispatch says so for each worker.

import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, setSystemTime } from 'bun:test'
import type { WorkerSpawn } from '../src/index.js'
import { github as make } from '../src/index.js'

const saved = { ...process.env }
/** Each test's adapters: one left open watches its jobs past the test (CI, 2026-10-23). */
const adapters: ReturnType<typeof make>[] = []
const github = (...args: Parameters<typeof make>): ReturnType<typeof make> => {
  const a = make(...args)
  adapters.push(a)
  return a
}
// The job these tests run in has its own run: a dispatch names it.
beforeEach(() => {
  delete process.env['GITHUB_RUN_ID']
  delete process.env['GITHUB_RUN_ATTEMPT']
})
afterEach(async () => {
  await Promise.all(adapters.splice(0).map((a) => a.close?.()))
  process.env = { ...saved }
})

function spawn(id: string, size: string, exited: (why: string) => void = () => {}): WorkerSpawn {
  const commit = 'abc123'
  return { id, size, run: 'r1', relay: 'https://relay.test', commit, exited } as WorkerSpawn
}

it('dispatches one workflow run per size for the workers one demand starts', async () => {
  const calls: { path: string; auth: string | null; body: unknown }[] = []
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      calls.push({
        path: new URL(req.url).pathname,
        auth: req.headers.get('authorization'),
        body: await req.json(),
      })
      return new Response(null, { status: 204 })
    },
  })
  Object.assign(process.env, {
    GITHUB_API_URL: `http://127.0.0.1:${server.port}`,
    GITHUB_REPOSITORY: 'o/r',
    GITHUB_TOKEN: 'ght',
    GITHUB_REF_NAME: 'main',
    // Another than the checkout's: the job checked out a pull request's head.
    GITHUB_SHA: 'def456',
  })
  delete process.env['GITHUB_HEAD_REF']
  try {
    const adapter = github()
    expect(adapter.keyless).toBe(true)
    void adapter.spawn(spawn('small#1', 'small'))
    void adapter.spawn(spawn('small#2', 'small'))
    void adapter.spawn(spawn('big#3', 'big'))
    await Bun.sleep(100)
    const inputs = (size: string, workers: string[]) => ({
      ref: 'main',
      inputs: {
        run: 'r1',
        relay: 'https://relay.test',
        sha: 'abc123',
        size,
        workers: JSON.stringify(workers),
      },
    })
    expect(calls).toEqual([
      {
        path: '/repos/o/r/actions/workflows/vx-worker.yml/dispatches',
        auth: 'Bearer ght',
        body: inputs('small', ['small#1', 'small#2']),
      },
      {
        path: '/repos/o/r/actions/workflows/vx-worker.yml/dispatches',
        auth: 'Bearer ght',
        body: inputs('big', ['big#3']),
      },
    ])
  } finally {
    await server.stop(true)
  }
})

// One 502 from the CI's API ended the run before a worker had started.
it('dispatches again after GitHub failed', async () => {
  const answers = [502, 504]
  let asked = 0
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: (req) => {
      if (!new URL(req.url).pathname.endsWith('/dispatches')) return Response.json({ jobs: [] })
      asked++
      const status = answers.shift()
      return status === undefined
        ? Response.json({ workflow_run_id: 7 })
        : new Response(null, { status })
    },
  })
  Object.assign(process.env, {
    GITHUB_API_URL: `http://127.0.0.1:${server.port}`,
    GITHUB_REPOSITORY: 'o/r',
    GITHUB_TOKEN: 'ght',
    GITHUB_REF_NAME: 'main',
  })
  try {
    const why: string[] = []
    await github().spawn(spawn('small#1', 'small', (w) => why.push(w)))
    for (let i = 0; i < 250 && asked < 3; i++) await Bun.sleep(20)
    expect([asked, why]).toEqual([3, []])
  } finally {
    await server.stop(true)
  }
})

it('hands its workers the variables env names, as the env input', async () => {
  const bodies: { inputs: Record<string, string> }[] = []
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      bodies.push((await req.json()) as { inputs: Record<string, string> })
      return new Response(null, { status: 204 })
    },
  })
  Object.assign(process.env, {
    GITHUB_API_URL: `http://127.0.0.1:${server.port}`,
    GITHUB_REPOSITORY: 'o/r',
    GITHUB_TOKEN: 'ght',
    GITHUB_REF_NAME: 'main',
    GITHUB_SHA: 'abc123',
  })
  try {
    void github({ env: { VX_CACHE_URL: 'https://preview.test', UNSET: undefined } }).spawn(
      spawn('small#1', 'small'),
    )
    await Bun.sleep(100)
    expect(bodies[0]!.inputs['env']).toBe('{"VX_CACHE_URL":"https://preview.test"}')
  } finally {
    await server.stop(true)
  }
  // A value of two lines would write a second variable.
  expect(() => github({ env: { VX_CACHE_URL: 'a\nNODE_OPTIONS=x' } })).toThrow(
    `github(): env "VX_CACHE_URL": a variable's name, and a string of one line`,
  )
  expect(() => github({ env: { 'A-B': 'x' } })).toThrow('github(): env "A-B"')
})

// An empty or pathed workflow dispatched to a URL GitHub answers 404, and
// the run said to commit a workflow file that was there all along; ci.yml
// is init's own file for the run, which the workers' workflow replaced.
it('refuses a workflow that is not a file name in .github/workflows', () => {
  for (const [workflow, got] of [
    ['', '""'],
    ['.github/workflows/w.yml', '".github/workflows/w.yml"'],
    ['ci.yml', '"ci.yml"'],
  ] as const)
    expect(() => github({ workflow })).toThrow(
      `github() option "workflow" must be a file name in .github/workflows other than ci.yml, such as vx-worker.yml, got ${got}`,
    )
  expect(() => github({ workflow: 'workers.yml' })).not.toThrow()
})

// A dispatch's inputs are no secret: GitHub shows them with its run.
it('refuses to hand its workers a secret-named variable', () => {
  expect(() => github({ env: { NPM_TOKEN: 'npm_secret-value' } })).toThrow(
    'github(): env "NPM_TOKEN" is a secret',
  )
  expect(() => github({ env: { NPM_TOKEN_FILE: '/run/npm' } })).not.toThrow()
})

it('says why for each worker of a dispatch GitHub refused', async () => {
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: () => new Response('nope', { status: 403 }),
  })
  Object.assign(process.env, {
    GITHUB_API_URL: `http://127.0.0.1:${server.port}`,
    GITHUB_REPOSITORY: 'o/r',
    GITHUB_TOKEN: 'ght',
  })
  try {
    const why: string[] = []
    const adapter = github({ workflow: 'workers.yml' })
    void adapter.spawn(spawn('small#1', 'small', (w) => why.push(`small#1: ${w}`)))
    void adapter.spawn(spawn('small#2', 'small', (w) => why.push(`small#2: ${w}`)))
    await Bun.sleep(100)
    expect(why).toEqual([
      'small#1: github(): dispatching workers.yml: 403 nope: the job needs `permissions: actions: write` to start workers',
      'small#2: github(): dispatching workers.yml: 403 nope: the job needs `permissions: actions: write` to start workers',
    ])
  } finally {
    await server.stop(true)
  }
})

// A server's words reach the terminal: an ESC in them retitled it and
// overwrote the line vx printed before them.
it("writes the controls in GitHub's words as escapes", async () => {
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: () => new Response('\x1b]0;PWNED\x07\rok', { status: 400 }),
  })
  Object.assign(process.env, {
    GITHUB_API_URL: `http://127.0.0.1:${server.port}`,
    GITHUB_REPOSITORY: 'o/r',
    GITHUB_TOKEN: 'ght',
  })
  try {
    const why: string[] = []
    void github({ workflow: 'workers.yml' }).spawn(spawn('small#1', 'small', (w) => why.push(w)))
    for (let i = 0; i < 50 && why.length === 0; i++) await Bun.sleep(20)
    expect(why).toEqual(['github(): dispatching workers.yml: 400 \\x1b]0;PWNED\\x07\\x0dok'])
  } finally {
    await server.stop(true)
  }
})

it('says the workflow is not on the default branch when GitHub answers 404', async () => {
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: () => Response.json({ message: 'Not Found' }, { status: 404 }),
  })
  Object.assign(process.env, {
    GITHUB_API_URL: `http://127.0.0.1:${server.port}`,
    GITHUB_REPOSITORY: 'o/r',
    GITHUB_TOKEN: 'ght',
    GITHUB_REF_NAME: 'feat',
  })
  try {
    const why: string[] = []
    void github().spawn(spawn('small#1', 'small', (w) => why.push(w)))
    await Bun.sleep(100)
    expect(why).toEqual([
      'github(): dispatching vx-worker.yml: 404 {"message":"Not Found"}: GitHub starts .github/workflows/vx-worker.yml only once it is on the default branch: merge it there first (vx dte init writes it)',
    ])
  } finally {
    await server.stop(true)
  }
})

it('cancels the workflow runs it dispatched when the run closes', async () => {
  const calls: string[] = []
  let id = 0
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req) {
      const path = new URL(req.url).pathname
      calls.push(`${req.method} ${path} ${req.headers.get('x-github-api-version')}`)
      if (path.endsWith('/dispatches'))
        return Response.json({ workflow_run_id: ++id, run_url: '', html_url: '' })
      return new Response(null, { status: 202 })
    },
  })
  Object.assign(process.env, {
    GITHUB_API_URL: `http://127.0.0.1:${server.port}`,
    GITHUB_REPOSITORY: 'o/r',
    GITHUB_TOKEN: 'ght',
  })
  try {
    const adapter = github()
    void adapter.spawn(spawn('small#1', 'small'))
    void adapter.spawn(spawn('mac#2', 'mac'))
    await adapter.close?.()
    expect(calls.toSorted()).toEqual([
      'POST /repos/o/r/actions/runs/1/cancel 2026-03-10',
      'POST /repos/o/r/actions/runs/2/cancel 2026-03-10',
      'POST /repos/o/r/actions/workflows/vx-worker.yml/dispatches 2026-03-10',
      'POST /repos/o/r/actions/workflows/vx-worker.yml/dispatches 2026-03-10',
    ])
  } finally {
    await server.stop(true)
  }
})

// 2026-10-23: workers joined only to be let go; one not needed is
// stopped before its setup, when its run holds no worker still needed.
it('cancels a dispatched run once every worker in it is not needed', async () => {
  const calls: string[] = []
  let id = 0
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req) {
      const path = new URL(req.url).pathname
      calls.push(`${req.method} ${path}`)
      if (path.endsWith('/dispatches')) return Response.json({ workflow_run_id: ++id })
      return new Response(null, { status: 202 })
    },
  })
  Object.assign(process.env, {
    GITHUB_API_URL: `http://127.0.0.1:${server.port}`,
    GITHUB_REPOSITORY: 'o/r',
    GITHUB_TOKEN: 'ght',
  })
  try {
    const adapter = github()
    void adapter.spawn(spawn('small#1', 'small'))
    void adapter.spawn(spawn('small#2', 'small'))
    await Bun.sleep(50)
    void adapter.spawn(spawn('mac#3', 'mac'))
    await Bun.sleep(50)
    // small#2 shares its run with small#1, still needed: that run goes on.
    void adapter.cancel?.(['small#2', 'mac#3'])
    await Bun.sleep(50)
    expect(calls.filter((c) => c.endsWith('/cancel'))).toEqual([
      'POST /repos/o/r/actions/runs/2/cancel',
    ])
    void adapter.cancel?.(['small#1'])
    await adapter.close?.()
    expect(calls.filter((c) => c.endsWith('/cancel'))).toEqual([
      'POST /repos/o/r/actions/runs/2/cancel',
      'POST /repos/o/r/actions/runs/1/cancel',
    ])
  } finally {
    await server.stop(true)
  }
})

// A run just dispatched is not yet listed: its jobs answer 404 for its first
// seconds. Let go then, its run warned "reading workflow run N's jobs failed:
// 404" (PR run 46514599269, 2026-11-30); it has no runner, and is cancelled.
it('reads a run not yet listed as having no runner, quietly, and cancels it', async () => {
  const calls: string[] = []
  const warned: string[] = []
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req) {
      const path = new URL(req.url).pathname
      calls.push(`${req.method} ${path}`)
      if (path.endsWith('/dispatches')) return Response.json({ workflow_run_id: 7 })
      if (path.endsWith('/jobs')) return Response.json({ message: 'Not Found' }, { status: 404 })
      return new Response(null, { status: 202 })
    },
  })
  Object.assign(process.env, {
    GITHUB_API_URL: `http://127.0.0.1:${server.port}`,
    GITHUB_REPOSITORY: 'o/r',
    GITHUB_TOKEN: 'ght',
  })
  try {
    const adapter = github()
    adapter.report?.((m) => warned.push(m))
    await adapter.spawn(spawn('small#1', 'small'))
    void adapter.cancel?.(['small#1'])
    for (let i = 0; i < 200 && !calls.some((c) => c.endsWith('/cancel')); i++) await Bun.sleep(10)
    expect(calls.filter((c) => c.endsWith('/cancel'))).toEqual([
      'POST /repos/o/r/actions/runs/7/cancel',
    ])
    expect(warned).toEqual([])
  } finally {
    await server.stop(true)
  }
})

// A worker let go while its dispatch was in flight: its run was never
// cancelled until the run closed, holding a runner it would never use.
it('cancels a run whose workers were all let go while it was dispatched', async () => {
  const calls: string[] = []
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const path = new URL(req.url).pathname
      calls.push(`${req.method} ${path}`)
      if (path.endsWith('/dispatches')) {
        await Bun.sleep(150)
        return Response.json({ workflow_run_id: 4 })
      }
      return new Response(null, { status: 202 })
    },
  })
  Object.assign(process.env, {
    GITHUB_API_URL: `http://127.0.0.1:${server.port}`,
    GITHUB_REPOSITORY: 'o/r',
    GITHUB_TOKEN: 'ght',
  })
  try {
    const adapter = github()
    void adapter.spawn(spawn('small#1', 'small'))
    await Bun.sleep(30)
    void adapter.cancel?.(['small#1'])
    for (let i = 0; i < 50 && !calls.some((c) => c.endsWith('/cancel')); i++) await Bun.sleep(20)
    expect(calls).toEqual([
      'POST /repos/o/r/actions/workflows/vx-worker.yml/dispatches',
      'GET /repos/o/r/actions/runs/4/jobs',
      'POST /repos/o/r/actions/runs/4/cancel',
    ])
  } finally {
    await server.stop(true)
  }
})

// A cancel saves a runner only while its job is queued. Once the job has
// one, the worker's setup is paid and the cancel can land late (seconds,
// or after an API limit's reset): the plan let small#3 go 5 s after
// asking, its job already running, and it joined 10 s later to be told to
// exit while two tasks waited for a core (2026-10-29). Such a run goes on,
// and the workers in it are said to be left running, for the run to take.
it('leaves a run whose job has a runner, and says which workers it left', async () => {
  const calls: string[] = []
  let status = 'in_progress'
  let id = 0
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req) {
      const path = new URL(req.url).pathname
      calls.push(`${req.method} ${path}`)
      if (path.endsWith('/dispatches')) return Response.json({ workflow_run_id: ++id })
      if (path.endsWith('/jobs'))
        return Response.json({
          jobs: [{ name: `small#${id}`, status, conclusion: null, steps: [] }],
        })
      return new Response(null, { status: 202 })
    },
  })
  Object.assign(process.env, {
    GITHUB_API_URL: `http://127.0.0.1:${server.port}`,
    GITHUB_REPOSITORY: 'o/r',
    GITHUB_TOKEN: 'ght',
  })
  try {
    const adapter = github()
    void adapter.spawn(spawn('small#1', 'small'))
    await Bun.sleep(50)
    expect(await adapter.cancel?.(['small#1'])).toEqual(['small#1'])
    expect(calls).toEqual([
      'POST /repos/o/r/actions/workflows/vx-worker.yml/dispatches',
      'GET /repos/o/r/actions/runs/1/jobs',
    ])
    // CONTROL: a job still queued is cancelled with its run.
    status = 'queued'
    calls.length = 0
    void adapter.spawn(spawn('small#2', 'small'))
    await Bun.sleep(50)
    expect(await adapter.cancel?.(['small#2'])).toEqual([])
    for (let i = 0; i < 50 && !calls.some((c) => c.endsWith('/cancel')); i++) await Bun.sleep(20)
    expect(calls).toEqual([
      'POST /repos/o/r/actions/workflows/vx-worker.yml/dispatches',
      'GET /repos/o/r/actions/runs/2/jobs',
      'POST /repos/o/r/actions/runs/2/cancel',
    ])
  } finally {
    await server.stop(true)
  }
})

// A run that holds a worker still needed goes on, so a fellow let go in
// it is no worker stopped either: it joins, and the run takes it.
it('says a worker let go in a run that goes on is left running', async () => {
  let id = 0
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req) {
      const path = new URL(req.url).pathname
      if (path.endsWith('/dispatches')) return Response.json({ workflow_run_id: ++id })
      return new Response(null, { status: 202 })
    },
  })
  Object.assign(process.env, {
    GITHUB_API_URL: `http://127.0.0.1:${server.port}`,
    GITHUB_REPOSITORY: 'o/r',
    GITHUB_TOKEN: 'ght',
  })
  try {
    const adapter = github()
    void adapter.spawn(spawn('small#1', 'small'))
    void adapter.spawn(spawn('small#2', 'small'))
    await Bun.sleep(50)
    expect(await adapter.cancel?.(['small#2'])).toEqual(['small#2'])
  } finally {
    await server.stop(true)
  }
})

// GitHub's jobs list once held a null: `j.name` threw outside any catch,
// and a run whose 112 tasks all passed exited 1 on the unhandled rejection
// (2026-11-22). An entry that is no job is skipped; the rest still count.
it('skips a jobs entry that is no job, and still reads the rest', async () => {
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req) {
      const path = new URL(req.url).pathname
      if (path.endsWith('/dispatches')) return Response.json({ workflow_run_id: 7 })
      if (path === '/repos/o/r/actions/runs/7/jobs')
        return Response.json({
          jobs: [
            null,
            'x',
            { status: 'completed' },
            { name: 'small#1', status: 'completed', conclusion: 'success' },
          ],
        })
      return new Response(null, { status: 202 })
    },
  })
  Object.assign(process.env, {
    GITHUB_API_URL: `http://127.0.0.1:${server.port}`,
    GITHUB_REPOSITORY: 'o/r',
    GITHUB_TOKEN: 'ght',
  })
  const rejected: unknown[] = []
  const onRejection = (err: unknown): void => void rejected.push(err)
  process.on('unhandledRejection', onRejection)
  try {
    const why: string[] = []
    const adapter = github()
    void adapter.spawn(spawn('small#1', 'small', (w) => why.push(w)))
    for (let i = 0; i < 50 && why.length < 1; i++) await Bun.sleep(100)
    expect(why).toEqual(['job success'])
    expect(rejected).toEqual([])
    await adapter.close?.()
  } finally {
    process.off('unhandledRejection', onRejection)
    await server.stop(true)
  }
}, 30_000)

// A job that failed at its install told the run nothing: its worker stayed
// `starting` and the run waited for the job's timeout (2026-10-22).
it('says why for each worker whose job ended, a success too', async () => {
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req) {
      const path = new URL(req.url).pathname
      if (path.endsWith('/dispatches')) return Response.json({ workflow_run_id: 7 })
      if (path === '/repos/o/r/actions/runs/7/jobs')
        return Response.json({
          jobs: [
            {
              name: 'small#1',
              status: 'completed',
              conclusion: 'failure',
              steps: [
                { name: 'Set up job', conclusion: 'success' },
                { name: 'Install dependencies', conclusion: 'failure' },
              ],
            },
            { name: 'small#2', status: 'in_progress', conclusion: null },
            // Found no live run and left: the run must not wait on it.
            { name: 'small#3', status: 'completed', conclusion: 'success', steps: [] },
          ],
        })
      return new Response(null, { status: 202 })
    },
  })
  Object.assign(process.env, {
    GITHUB_API_URL: `http://127.0.0.1:${server.port}`,
    GITHUB_REPOSITORY: 'o/r',
    GITHUB_TOKEN: 'ght',
  })
  try {
    const why: string[] = []
    const adapter = github()
    void adapter.spawn(spawn('small#1', 'small', (w) => why.push(`small#1: ${w}`)))
    void adapter.spawn(spawn('small#2', 'small', (w) => why.push(`small#2: ${w}`)))
    void adapter.spawn(spawn('small#3', 'small', (w) => why.push(`small#3: ${w}`)))
    for (let i = 0; i < 50 && why.length < 2; i++) await Bun.sleep(100)
    expect(why.sort()).toEqual([
      'small#1: job failure at Install dependencies',
      'small#3: job success',
    ])
    await adapter.close?.()
  } finally {
    await server.stop(true)
  }
}, 30_000)

// A job list is paged at 100 and a matrix holds 256: a job past the first
// page that failed went unseen, and its worker held its size's max.
it('reads every page of a run with more than 100 jobs', async () => {
  const ids = Array.from({ length: 101 }, (_, i) => `small#${i + 1}`)
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req) {
      const url = new URL(req.url)
      if (url.pathname.endsWith('/dispatches')) return Response.json({ workflow_run_id: 7 })
      if (url.pathname === '/repos/o/r/actions/runs/7/jobs') {
        const page = Number(url.searchParams.get('page') ?? '1')
        const per = Number(url.searchParams.get('per_page') ?? '30')
        const jobs = ids.map((name) =>
          name === 'small#101'
            ? { name, status: 'completed', conclusion: 'failure', steps: [] }
            : { name, status: 'in_progress', conclusion: null },
        )
        return Response.json({
          total_count: jobs.length,
          jobs: jobs.slice((page - 1) * per, page * per),
        })
      }
      return new Response(null, { status: 202 })
    },
  })
  Object.assign(process.env, {
    GITHUB_API_URL: `http://127.0.0.1:${server.port}`,
    GITHUB_REPOSITORY: 'o/r',
    GITHUB_TOKEN: 'ght',
  })
  try {
    const why: string[] = []
    const adapter = github()
    for (const id of ids) void adapter.spawn(spawn(id, 'small', (w) => why.push(`${id}: ${w}`)))
    for (let i = 0; i < 40 && why.length === 0; i++) await Bun.sleep(100)
    expect(why).toEqual(['small#101: job failure'])
    await adapter.close?.()
  } finally {
    await server.stop(true)
  }
}, 30_000)

it("dispatches on the base branch once a merged PR's branch is gone", async () => {
  // Before: a PR merged mid-run, its branch was deleted, GitHub answered
  // 422 "No ref found" and every worker of the dispatch failed (2026-10-22).
  const refs: string[] = []
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      if (!new URL(req.url).pathname.endsWith('/dispatches'))
        return new Response(null, { status: 202 })
      const { ref } = (await req.json()) as { ref: string }
      refs.push(ref)
      if (ref === 'feature')
        return Response.json({ message: 'No ref found for: feature' }, { status: 422 })
      return Response.json({ workflow_run_id: 1 })
    },
  })
  Object.assign(process.env, {
    GITHUB_API_URL: `http://127.0.0.1:${server.port}`,
    GITHUB_REPOSITORY: 'o/r',
    GITHUB_TOKEN: 'ght',
    GITHUB_HEAD_REF: 'feature',
    GITHUB_BASE_REF: 'main',
  })
  try {
    const why: string[] = []
    const adapter = github()
    void adapter.spawn(spawn('small#1', 'small', (w) => why.push(w)))
    await Bun.sleep(100)
    expect([refs, why]).toEqual([['feature', 'main'], []])
    await adapter.close?.()
  } finally {
    await server.stop(true)
  }
})

// 2026-10-23: a remote fault is at least a warning. A jobs poll or a
// cancel GitHub refused went unsaid: a dead worker unseen, a run left to
// hold runners until its timeout.
it('says each poll and cancel GitHub refused, by status and body, once', async () => {
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req) {
      const path = new URL(req.url).pathname
      if (path.endsWith('/dispatches')) return Response.json({ workflow_run_id: 7 })
      if (path.endsWith('/jobs')) return new Response('bad gateway', { status: 502 })
      return new Response('cannot cancel', { status: 500 })
    },
  })
  Object.assign(process.env, {
    GITHUB_API_URL: `http://127.0.0.1:${server.port}`,
    GITHUB_REPOSITORY: 'o/r',
    GITHUB_TOKEN: 'ght',
  })
  try {
    const said: string[] = []
    const adapter = github()
    adapter.report?.((m) => said.push(m))
    void adapter.spawn(spawn('small#1', 'small'))
    for (let i = 0; i < 80 && said.length === 0; i++) await Bun.sleep(100)
    await adapter.close?.()
    expect(said).toEqual([
      "[vx] github(): reading workflow run 7's jobs failed: 502 bad gateway",
      '[vx] github(): cancelling workflow run 7 failed: 500 cannot cancel',
    ])
  } finally {
    await server.stop(true)
  }
}, 30_000)

// A run just dispatched is not yet listed: its jobs answer 404 for its first
// seconds, and every distributed CI run warned of it (main run 46673572624).
it("reads a run's jobs past its first 404s quietly, saying one that lasts", async () => {
  let asked = 0
  let listed = true
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req) {
      const path = new URL(req.url).pathname
      if (path.endsWith('/dispatches')) return Response.json({ workflow_run_id: 7 })
      if (path.endsWith('/jobs')) {
        asked++
        if (asked === 1 || !listed) return Response.json({ message: 'Not Found' }, { status: 404 })
        return Response.json({
          jobs: [{ name: 'small#1', status: 'completed', conclusion: 'failure', steps: [] }],
        })
      }
      return new Response(null, { status: 202 })
    },
  })
  Object.assign(process.env, {
    GITHUB_API_URL: `http://127.0.0.1:${server.port}`,
    GITHUB_REPOSITORY: 'o/r',
    GITHUB_TOKEN: 'ght',
  })
  try {
    const said: string[] = []
    const why: string[] = []
    const adapter = github()
    adapter.report?.((m) => said.push(m))
    void adapter.spawn(spawn('small#1', 'small', (w) => why.push(w)))
    for (let i = 0; i < 100 && why.length === 0; i++) await Bun.sleep(100)
    expect(why).toEqual(['job failure'])
    expect(said).toEqual([])
    await adapter.close?.()

    // One never listed is said, once a minute has passed since its first 404.
    asked = 0
    listed = false
    const late = github()
    late.report?.((m) => said.push(m))
    void late.spawn(spawn('small#1', 'small'))
    for (let i = 0; i < 50 && asked === 0; i++) await Bun.sleep(100)
    expect(said).toEqual([])
    setSystemTime(new Date(Date.now() + 61_000))
    for (let i = 0; i < 100 && said.length === 0; i++) await Bun.sleep(100)
    expect(said[0]).toStartWith("[vx] github(): reading workflow run 7's jobs failed: 404")
  } finally {
    setSystemTime()
    await server.stop(true)
  }
}, 30_000)

// Every job of a repository shares GITHUB_TOKEN's API limit (1000 an
// hour). Each run polled its workers' jobs every 10 s, so with many PRs
// at once the limit ran out, dispatches were refused and workers never
// started (2026-10-28). A 304 to a conditional ask is free.
it("asks a run's jobs again with its ETag, a 304 changing nothing", async () => {
  const asked: (string | null)[] = []
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req) {
      const path = new URL(req.url).pathname
      if (path.endsWith('/dispatches')) return Response.json({ workflow_run_id: 7 })
      if (path.endsWith('/jobs')) {
        const tag = req.headers.get('if-none-match')
        asked.push(tag)
        if (tag === '"j1"') return new Response(null, { status: 304, headers: { etag: '"j1"' } })
        return Response.json(
          { jobs: [{ name: 'small#1', status: 'in_progress', conclusion: null }] },
          { headers: { etag: '"j1"' } },
        )
      }
      return new Response(null, { status: 202 })
    },
  })
  Object.assign(process.env, {
    GITHUB_API_URL: `http://127.0.0.1:${server.port}`,
    GITHUB_REPOSITORY: 'o/r',
    GITHUB_TOKEN: 'ght',
  })
  try {
    const said: string[] = []
    const why: string[] = []
    const adapter = github()
    adapter.report?.((m) => said.push(m))
    void adapter.spawn(spawn('small#1', 'small', (w) => why.push(w)))
    for (let i = 0; i < 100 && asked.length < 2; i++) await Bun.sleep(100)
    await adapter.close?.()
    expect(asked).toEqual([null, '"j1"'])
    expect(said).toEqual([])
    expect(why).toEqual([])
  } finally {
    await server.stop(true)
  }
}, 30_000)

it('asks no more jobs until a spent API limit resets, saying when', async () => {
  let jobs = 0
  const reset = Math.ceil(Date.now() / 1000) + 3600
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req) {
      const path = new URL(req.url).pathname
      if (path.endsWith('/dispatches')) return Response.json({ workflow_run_id: 7 })
      if (path.endsWith('/jobs')) {
        jobs++
        return new Response('API rate limit exceeded for installation', {
          status: 403,
          headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) },
        })
      }
      return new Response(null, { status: 202 })
    },
  })
  Object.assign(process.env, {
    GITHUB_API_URL: `http://127.0.0.1:${server.port}`,
    GITHUB_REPOSITORY: 'o/r',
    GITHUB_TOKEN: 'ght',
  })
  try {
    const said: string[] = []
    const adapter = github()
    adapter.report?.((m) => said.push(m))
    void adapter.spawn(spawn('small#1', 'small'))
    // Unlimited, the second ask comes 6 s in (2 s, then 4 s later).
    await Bun.sleep(7_000)
    await adapter.close?.()
    expect(jobs).toBe(1)
    expect(said).toEqual([
      `[vx] github(): reading workflow run 7's jobs failed: 403 API rate limit exceeded for installation; the repository's API limit resets at ${new Date(reset * 1000).toISOString()}`,
    ])
  } finally {
    await server.stop(true)
  }
}, 30_000)

it('dispatches again once a spent API limit resets', async () => {
  let dispatches = 0
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req) {
      const path = new URL(req.url).pathname
      if (path.endsWith('/dispatches')) {
        if (++dispatches === 1)
          return new Response('API rate limit exceeded for installation', {
            status: 403,
            headers: { 'retry-after': '1' },
          })
        return Response.json({ workflow_run_id: 7 })
      }
      if (path.endsWith('/jobs')) return Response.json({ jobs: [] })
      return new Response(null, { status: 202 })
    },
  })
  Object.assign(process.env, {
    GITHUB_API_URL: `http://127.0.0.1:${server.port}`,
    GITHUB_REPOSITORY: 'o/r',
    GITHUB_TOKEN: 'ght',
  })
  try {
    const why: string[] = []
    const adapter = github()
    void adapter.spawn(spawn('small#1', 'small', (w) => why.push(w)))
    for (let i = 0; i < 40 && dispatches < 2; i++) await Bun.sleep(100)
    await adapter.close?.()
    expect(dispatches).toBe(2)
    expect(why).toEqual([])
  } finally {
    await server.stop(true)
  }
}, 30_000)

it('names the spent API limit, not a permission, when its reset is too far', async () => {
  const reset = Math.ceil(Date.now() / 1000) + 3600
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: () =>
      new Response('API rate limit exceeded for installation', {
        status: 403,
        headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) },
      }),
  })
  Object.assign(process.env, {
    GITHUB_API_URL: `http://127.0.0.1:${server.port}`,
    GITHUB_REPOSITORY: 'o/r',
    GITHUB_TOKEN: 'ght',
  })
  try {
    const why: string[] = []
    const adapter = github()
    void adapter.spawn(spawn('small#1', 'small', (w) => why.push(w)))
    for (let i = 0; i < 30 && why.length === 0; i++) await Bun.sleep(100)
    expect(why).toEqual([
      `github(): dispatching vx-worker.yml: 403 API rate limit exceeded for installation; the repository's API limit resets at ${new Date(reset * 1000).toISOString()}`,
    ])
  } finally {
    await server.stop(true)
  }
}, 30_000)

/** A job of `workflow` that `inputs` dispatched, its event file in `dir`. */
async function dispatchedJob(dir: string, inputs: unknown, workflow = 'vx-worker.yml') {
  const event = path.join(dir, 'event.json')
  await Bun.write(event, JSON.stringify({ inputs }))
  Object.assign(process.env, {
    GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_EVENT_PATH: event,
    GITHUB_WORKFLOW_REF: `o/r/.github/workflows/${workflow}@refs/heads/main`,
  })
}

// The worker is one command (2026-11-20): what the run hands its job is read
// there, never set by a workflow step.
it("hands a worker's job what the run dispatched it with, in the workers' workflow only", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'vx-dte-gh-'))
  try {
    const inputs = {
      run: 'r1',
      relay: 'https://relay.test',
      sha: 'abc',
      size: 'small',
      workers: '["small#1"]',
      env: '{"VX_CACHE_URL":"https://preview.test"}',
    }
    await dispatchedJob(dir, inputs)
    expect(github().handed?.()).toEqual({
      run: 'r1',
      relay: 'https://relay.test',
      env: { VX_CACHE_URL: 'https://preview.test' },
    })
    expect(github({ workflow: 'w.yml' }).handed?.()).toBeUndefined()
    await dispatchedJob(dir, { ...inputs, env: '' })
    expect(github().handed?.()?.env).toEqual({})
    // A value of two lines, or a name no variable has, is no variable.
    await dispatchedJob(dir, { ...inputs, env: '{"A":"x\\nB=y"}' })
    expect(() => github().handed?.()).toThrow(`vx dte worker: the run's env "A"`)
    await dispatchedJob(dir, { ...inputs, env: '[1]' })
    expect(() => github().handed?.()).toThrow(
      "vx dte worker: the run's env input is not a JSON object",
    )
    process.env['GITHUB_EVENT_NAME'] = 'push'
    expect(github().handed?.()).toBeUndefined()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// An orchestrator that died where it could not cancel (the API limit spent,
// a SIGKILL) left its queued workers to start for no one, each holding a
// runner (2026-10-28): the first to find its run over cancels its own run.
it("cancels a worker's own workflow run once its run is over", async () => {
  const calls: string[] = []
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req) {
      calls.push(`${req.method} ${new URL(req.url).pathname} ${req.headers.get('authorization')}`)
      return new Response(null, { status: 202 })
    },
  })
  const dir = await mkdtemp(path.join(os.tmpdir(), 'vx-dte-gh-'))
  const warned: string[] = []
  Object.assign(process.env, {
    GITHUB_API_URL: `http://127.0.0.1:${server.port}`,
    GITHUB_REPOSITORY: 'o/r',
    GITHUB_RUN_ID: '90',
    GITHUB_TOKEN: 'ght',
  })
  try {
    // A job of any other workflow is no worker's.
    await dispatchedJob(dir, { run: 'r1' }, 'other.yml')
    await github().over?.()
    expect(calls).toEqual([])
    await dispatchedJob(dir, { run: 'r1' })
    await github().over?.()
    expect(calls).toEqual(['POST /repos/o/r/actions/runs/90/cancel Bearer ght'])
    delete process.env['GITHUB_TOKEN']
    const adapter = github()
    adapter.report?.((m) => warned.push(m))
    await adapter.over?.()
    expect(calls).toHaveLength(1)
    expect(warned).toEqual([
      "[vx] github(): the run is over, and workflow run 90's queued workers wait for runners: give vx dte worker GITHUB_TOKEN (actions: write) to cancel them",
    ])
  } finally {
    await server.stop(true)
    await rm(dir, { recursive: true, force: true })
  }
})

// No input names a run's attempt any more: a worker learns its run is over
// from the relay.
it('dispatches no parent input', async () => {
  const bodies: { inputs: Record<string, string> }[] = []
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      bodies.push((await req.json()) as { inputs: Record<string, string> })
      return new Response(null, { status: 204 })
    },
  })
  Object.assign(process.env, {
    GITHUB_API_URL: `http://127.0.0.1:${server.port}`,
    GITHUB_REPOSITORY: 'o/r',
    GITHUB_TOKEN: 'ght',
    GITHUB_SHA: 'abc123',
    GITHUB_RUN_ID: '55',
    GITHUB_RUN_ATTEMPT: '2',
  })
  try {
    void github().spawn(spawn('small#1', 'small'))
    for (let i = 0; i < 50 && bodies.length === 0; i++) await Bun.sleep(10)
    expect(Object.keys(bodies[0]!.inputs)).toEqual(['run', 'relay', 'sha', 'size', 'workers'])
  } finally {
    await server.stop(true)
  }
})

// A cancel the spent API limit refused left the run's workers queued for
// runners after it ended (2026-10-28): closing, it asks again at the reset.
it('cancels again once a spent API limit resets, as the run closes', async () => {
  let cancels = 0
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req) {
      const path = new URL(req.url).pathname
      if (path.endsWith('/dispatches')) return Response.json({ workflow_run_id: 8 })
      if (path.endsWith('/cancel') && ++cancels === 1)
        return new Response('API rate limit exceeded for installation', {
          status: 403,
          headers: { 'retry-after': '1' },
        })
      if (path.endsWith('/jobs')) return Response.json({ jobs: [] })
      return new Response(null, { status: 202 })
    },
  })
  Object.assign(process.env, {
    GITHUB_API_URL: `http://127.0.0.1:${server.port}`,
    GITHUB_REPOSITORY: 'o/r',
    GITHUB_TOKEN: 'ght',
  })
  try {
    const said: string[] = []
    const adapter = github()
    adapter.report?.((m) => said.push(m))
    void adapter.spawn(spawn('small#1', 'small'))
    await Bun.sleep(100)
    await adapter.close?.()
    expect(cancels).toBe(2)
    expect(said).toEqual([])
  } finally {
    await server.stop(true)
  }
}, 30_000)

it('says a cancel the spent API limit refuses past its wait, with the reset', async () => {
  const reset = Math.ceil(Date.now() / 1000) + 3600
  let cancels = 0
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req) {
      const path = new URL(req.url).pathname
      if (path.endsWith('/dispatches')) return Response.json({ workflow_run_id: 8 })
      if (path.endsWith('/cancel')) {
        cancels++
        return new Response('API rate limit exceeded for installation', {
          status: 403,
          headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) },
        })
      }
      return Response.json({ jobs: [] })
    },
  })
  Object.assign(process.env, {
    GITHUB_API_URL: `http://127.0.0.1:${server.port}`,
    GITHUB_REPOSITORY: 'o/r',
    GITHUB_TOKEN: 'ght',
  })
  try {
    const said: string[] = []
    const adapter = github()
    adapter.report?.((m) => said.push(m))
    void adapter.spawn(spawn('small#1', 'small'))
    await Bun.sleep(100)
    await adapter.close?.()
    expect(cancels).toBe(1)
    expect(said).toEqual([
      `[vx] github(): cancelling workflow run 8 failed: 403 API rate limit exceeded for installation; the repository's API limit resets at ${new Date(reset * 1000).toISOString()}`,
    ])
  } finally {
    await server.stop(true)
  }
})

// The workflow runs it dispatched are the only ones whose jobs
// the orchestrator admits as its workers (seal.ts githubProof). A dispatch
// that named no run is refused: before, it admitted any job of the
// repository with id-token: write as a worker.
it('names the workflow runs its workers come from, refusing a dispatch that named none', async () => {
  let id = 6
  let named: boolean | string = true
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req) {
      if (new URL(req.url).pathname.endsWith('/dispatches'))
        return named === true
          ? Response.json({ workflow_run_id: ++id })
          : named === false
            ? new Response(null, { status: 204 })
            : new Response(named, { status: 200 })
      return Response.json({ jobs: [] })
    },
  })
  Object.assign(process.env, {
    GITHUB_API_URL: `http://127.0.0.1:${server.port}`,
    GITHUB_REPOSITORY: 'o/r',
    GITHUB_TOKEN: 'ght',
    GITHUB_REF_NAME: 'main',
    GITHUB_SHA: 'abc123',
  })
  try {
    const adapter = github()
    expect([...adapter.workerRuns!()!]).toEqual([])
    void adapter.spawn(spawn('small#1', 'small'))
    void adapter.spawn(spawn('mac#2', 'mac'))
    for (let i = 0; i < 50 && adapter.workerRuns!()!.size < 2; i++) await Bun.sleep(20)
    expect([...adapter.workerRuns!()!].sort()).toEqual(['7', '8'])
    named = false
    const why: string[] = []
    void adapter.spawn(spawn('big#3', 'big', (w) => why.push(w)))
    for (let i = 0; i < 50 && why.length === 0; i++) await Bun.sleep(20)
    expect([why, [...adapter.workerRuns!()!].sort()]).toEqual([
      [
        'github(): dispatching vx-worker.yml named no workflow run (204): its workers cannot be told from any job of the repository',
      ],
      ['7', '8'],
    ])
    // A 200 whose body names no run id (a proxy's page, a string id) was a
    // JSON parse error, or a run id no job carries.
    for (const body of ['<html>busy</html>', JSON.stringify({ workflow_run_id: '9' })]) {
      named = body
      why.length = 0
      void adapter.spawn(spawn('big#4', 'big', (w) => why.push(w)))
      for (let i = 0; i < 50 && why.length === 0; i++) await Bun.sleep(20)
      expect(why).toEqual([
        'github(): dispatching vx-worker.yml named no workflow run (200): its workers cannot be told from any job of the repository',
      ])
    }
  } finally {
    await server.stop(true)
  }
})

it('keeps every other run to cancel when one is let go twice', async () => {
  const calls: string[] = []
  let id = 0
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req) {
      const path = new URL(req.url).pathname
      calls.push(`${req.method} ${path}`)
      if (path.endsWith('/dispatches')) return Response.json({ workflow_run_id: ++id })
      if (path.endsWith('/jobs')) return Response.json({ jobs: [] })
      return new Response(null, { status: 202 })
    },
  })
  Object.assign(process.env, {
    GITHUB_API_URL: `http://127.0.0.1:${server.port}`,
    GITHUB_REPOSITORY: 'o/r',
    GITHUB_TOKEN: 'ght',
  })
  try {
    const adapter = github()
    void adapter.spawn(spawn('mac#9', 'mac'))
    void adapter.spawn(spawn('small#1', 'small'))
    for (let i = 0; i < 50 && calls.filter((c) => c.endsWith('/dispatches')).length < 2; i++)
      await Bun.sleep(10)
    await Bun.sleep(50)
    void adapter.cancel?.(['small#1'])
    await Bun.sleep(50)
    await adapter.close?.()
    expect(calls.filter((c) => c.endsWith('/cancel')).toSorted()).toEqual([
      'POST /repos/o/r/actions/runs/1/cancel',
      'POST /repos/o/r/actions/runs/2/cancel',
    ])
  } finally {
    await server.stop(true)
  }
})

it('dispatches a wave of more than 256 workers as runs of at most 256', async () => {
  const waves: number[] = []
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const { inputs } = (await req.json()) as { inputs: { workers: string } }
      waves.push((JSON.parse(inputs.workers) as string[]).length)
      return new Response(null, { status: 204 })
    },
  })
  Object.assign(process.env, {
    GITHUB_API_URL: `http://127.0.0.1:${server.port}`,
    GITHUB_REPOSITORY: 'o/r',
    GITHUB_TOKEN: 'ght',
  })
  try {
    const adapter = github()
    for (let i = 1; i <= 600; i++) void adapter.spawn(spawn(`small#${i}`, 'small'))
    await Bun.sleep(100)
    expect(waves.toSorted((a, b) => b - a)).toEqual([256, 256, 88])
  } finally {
    await server.stop(true)
  }
})

it('reads every page of a run of more than 100 jobs', async () => {
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req) {
      const url = new URL(req.url)
      if (url.pathname.endsWith('/dispatches')) return Response.json({ workflow_run_id: 7 })
      if (url.pathname === '/repos/o/r/actions/runs/7/jobs') {
        const page = Number(url.searchParams.get('page') ?? '1')
        const all = Array.from({ length: 101 }, (_, i) => ({
          name: `small#${i + 1}`,
          status: i === 100 ? 'completed' : 'in_progress',
          conclusion: i === 100 ? 'failure' : null,
          steps: [],
        }))
        return Response.json({ total_count: 101, jobs: all.slice((page - 1) * 100, page * 100) })
      }
      return new Response(null, { status: 202 })
    },
  })
  Object.assign(process.env, {
    GITHUB_API_URL: `http://127.0.0.1:${server.port}`,
    GITHUB_REPOSITORY: 'o/r',
    GITHUB_TOKEN: 'ght',
  })
  try {
    const why: string[] = []
    const adapter = github()
    for (let i = 1; i <= 101; i++)
      void adapter.spawn(spawn(`small#${i}`, 'small', (w) => why.push(`small#${i}: ${w}`)))
    for (let i = 0; i < 50 && why.length === 0; i++) await Bun.sleep(100)
    expect(why).toEqual(['small#101: job failure'])
    await adapter.close?.()
  } finally {
    await server.stop(true)
  }
}, 30_000)

// A first page's ETag says nothing of the next: asked by it, a run of more
// than 100 jobs answered 304 and its later pages were never read again.
it('reads every page of a run of more than 100 jobs again, its first unchanged', async () => {
  let reads = 0
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req) {
      const url = new URL(req.url)
      if (url.pathname.endsWith('/dispatches')) return Response.json({ workflow_run_id: 7 })
      if (url.pathname === '/repos/o/r/actions/runs/7/jobs') {
        const page = Number(url.searchParams.get('page') ?? '1')
        if (page === 1 && req.headers.get('if-none-match') === '"p1"')
          return new Response(null, { status: 304, headers: { etag: '"p1"' } })
        if (page === 2) reads++
        const done = page === 2 && reads > 1
        const all = Array.from({ length: 101 }, (_, i) => ({
          name: `small#${i + 1}`,
          status: i === 100 && done ? 'completed' : 'in_progress',
          conclusion: i === 100 && done ? 'failure' : null,
          steps: [],
        }))
        return Response.json(
          { total_count: 101, jobs: all.slice((page - 1) * 100, page * 100) },
          { headers: { etag: `"p${page}"` } },
        )
      }
      return new Response(null, { status: 202 })
    },
  })
  Object.assign(process.env, {
    GITHUB_API_URL: `http://127.0.0.1:${server.port}`,
    GITHUB_REPOSITORY: 'o/r',
    GITHUB_TOKEN: 'ght',
  })
  try {
    const why: string[] = []
    const adapter = github()
    for (let i = 1; i <= 101; i++)
      void adapter.spawn(spawn(`small#${i}`, 'small', (w) => why.push(`small#${i}: ${w}`)))
    for (let i = 0; i < 100 && why.length === 0; i++) await Bun.sleep(100)
    expect(why).toEqual(['small#101: job failure'])
    await adapter.close?.()
  } finally {
    await server.stop(true)
  }
}, 30_000)

// The relay's URL is dialed with its trailing slash dropped, and a Worker
// relay's audience is its origin: a token asked for `https://relay.example/`
// was refused "wrong audience" by the relay it reached.
it('asks the relay token for the relay URL without a trailing slash', async () => {
  const asked: (string | null)[] = []
  const issuer = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: (req) => {
      asked.push(new URL(req.url).searchParams.get('audience'))
      return Response.json({ value: 'jwt' })
    },
  })
  try {
    process.env['ACTIONS_ID_TOKEN_REQUEST_URL'] = `http://127.0.0.1:${issuer.port}/token?v=1`
    process.env['ACTIONS_ID_TOKEN_REQUEST_TOKEN'] = 'req-token'
    const { githubRelayToken } = await import('../src/github.js')
    expect(await githubRelayToken('https://relay.example//')).toBe('jwt')
    expect(asked).toEqual(['https://relay.example'])
  } finally {
    await issuer.stop(true)
  }
})

// A worker workflow GitHub could not start (a refused action, a bad file) has
// no job to read: the run waited for its workers until the job's timeout.
it('says each worker of a workflow run that ended with no job', async () => {
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req) {
      const path = new URL(req.url).pathname
      if (path.endsWith('/dispatches')) return Response.json({ workflow_run_id: 7 })
      if (path === '/repos/o/r/actions/runs/7/jobs')
        return Response.json({ total_count: 0, jobs: [] })
      if (path === '/repos/o/r/actions/runs/7')
        return Response.json({ id: 7, status: 'completed', conclusion: 'startup_failure' })
      return new Response(null, { status: 202 })
    },
  })
  Object.assign(process.env, {
    GITHUB_API_URL: `http://127.0.0.1:${server.port}`,
    GITHUB_REPOSITORY: 'o/r',
    GITHUB_TOKEN: 'ght',
  })
  try {
    const why: string[] = []
    void github().spawn(spawn('small#1', 'small', (w) => void why.push(w)))
    for (let i = 0; i < 100 && why.length === 0; i++) await Bun.sleep(100)
    expect(why).toEqual(['its workflow run ended with startup_failure and no job'])
  } finally {
    await server.stop(true)
  }
}, 30_000)

it('ends at once though a dispatch waits on the API limit', async () => {
  let asked = 0
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req) {
      if (!new URL(req.url).pathname.endsWith('/dispatches'))
        return new Response(null, { status: 202 })
      if (++asked > 1) return Response.json({ workflow_run_id: 7 })
      return new Response('rate limit', { status: 403, headers: { 'retry-after': '8' } })
    },
  })
  Object.assign(process.env, {
    GITHUB_API_URL: `http://127.0.0.1:${server.port}`,
    GITHUB_REPOSITORY: 'o/r',
    GITHUB_TOKEN: 'ght',
  })
  const adapter = github()
  try {
    void adapter.spawn(spawn('small#1', 'small'))
    while (asked === 0) await Bun.sleep(20)
    await Bun.sleep(100)
    const at = performance.now()
    await adapter.close?.()
    expect(performance.now() - at).toBeLessThan(4_000)
    expect(asked).toBe(1)
  } finally {
    await server.stop(true)
  }
}, 30_000)
