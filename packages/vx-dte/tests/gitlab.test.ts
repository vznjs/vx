// `gitlab()`: the run, once on the relay, triggers a pipeline of the
// project's own file per wave and size with the job's CI_JOB_TOKEN, so no
// worker arrives before it and no token is stored.

import { afterEach, beforeEach, expect, it } from 'bun:test'
import { gitlab as make } from '../src/index.js'
import type { WorkerSpawn } from '../src/plugin.js'

const saved = { ...process.env }
/** Each test's adapters: one left open watches its pipelines past the test. */
const adapters: ReturnType<typeof make>[] = []
const gitlab = (...args: Parameters<typeof make>): ReturnType<typeof make> => {
  const a = make(...args)
  adapters.push(a)
  return a
}
let server: ReturnType<typeof Bun.serve> | undefined
let calls: { path: string; form: Record<string, string>; headers: string[] }[]
let reply: () => Response
/** What GitLab answers for a pipeline's jobs. */
let jobs: () => Response
let reads: { path: string; token: string | null }[]
beforeEach(() => {
  calls = []
  reads = []
  reply = () => Response.json({ id: 1 }, { status: 201 })
  jobs = () => Response.json([])
  server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      if (req.method === 'GET') {
        reads.push({ path: new URL(req.url).pathname, token: req.headers.get('job-token') })
        return jobs()
      }
      const form = await req.formData()
      calls.push({
        path: `${req.method} ${new URL(req.url).pathname}`,
        form: Object.fromEntries(
          [...form].map(([k, v]) => [k, typeof v === 'string' ? v : v.name]),
        ),
        headers: [...req.headers.keys()].filter((h) => /token|authorization/i.test(h)),
      })
      return reply()
    },
  })
  Object.assign(process.env, {
    GITLAB_CI: 'true',
    CI_API_V4_URL: `http://127.0.0.1:${server.port}/api/v4`,
    CI_PROJECT_ID: '7',
    CI_JOB_TOKEN: 'job-token',
    CI_COMMIT_REF_NAME: 'refs/merge-requests/4/head',
    CI_MERGE_REQUEST_SOURCE_BRANCH_NAME: 'fix-it',
  })
})
afterEach(async () => {
  await Promise.all(adapters.splice(0).map((a) => a.close?.()))
  process.env = { ...saved }
  await server?.stop(true)
})

const env = { VX_DTE_RUN: 'r', VX_DTE_RELAY: 'https://relay', VX_DTE_SECRET: 's' }
const spawn = (
  id: string,
  size = 'small',
  max = 8,
  exited: (why: string) => void = () => {},
): WorkerSpawn =>
  ({
    id,
    size,
    max,
    commit: 'abc123',
    env: { ...env, VX_DTE_WORKER: id },
    exited,
  }) as unknown as WorkerSpawn
const worker = spawn('small#2')

it("triggers one pipeline per size for a wave: its slots, the run's commit and env", async () => {
  const adapter = gitlab()
  // Main ran small#1..8, lost two, and asks small#9 and #10 with a mac.
  await Promise.all([
    adapter.spawn(spawn('small#9')),
    adapter.spawn(spawn('mac#1', 'mac', 2)),
    adapter.spawn(spawn('small#10')),
  ])
  expect(calls).toEqual([
    {
      path: 'POST /api/v4/projects/7/trigger/pipeline',
      form: {
        token: 'job-token',
        ref: 'fix-it',
        'variables[VX_DTE_RUN]': 'r',
        'variables[VX_DTE_RELAY]': 'https://relay',
        'variables[VX_DTE_SECRET]': 's',
        'variables[VX_DTE_SIZE]': 'small',
        'variables[VX_DTE_SHA]': 'abc123',
        'variables[VX_DTE_PICK]': '/^(1|2)$/',
        'variables[VX_DTE_IDS]': '1=small#9 2=small#10',
      },
      // The job token goes in the form: no header carries a token.
      headers: [],
    },
    expect.objectContaining({
      form: expect.objectContaining({
        'variables[VX_DTE_SIZE]': 'mac',
        'variables[VX_DTE_PICK]': '/^(1)$/',
        'variables[VX_DTE_IDS]': '1=mac#1',
      }),
    }),
  ])
  // The next wave is its own pipeline.
  delete process.env['CI_MERGE_REQUEST_SOURCE_BRANCH_NAME']
  process.env['CI_COMMIT_REF_NAME'] = 'main'
  await adapter.spawn(spawn('small#11'))
  expect(calls[2]!.form).toMatchObject({ ref: 'main', 'variables[VX_DTE_IDS]': '3=small#11' })
})

// A VX_DTE_SECRET the user set went out as a pipeline variable, readable by
// anyone who can see the triggered pipeline's variables: workers take it
// from the project's own CI/CD variables instead.
it("passes the run's own secret but never one the user set", async () => {
  process.env['VX_DTE_SECRET'] = 's'
  await gitlab().spawn(worker)
  expect(calls[0]!.form['variables[VX_DTE_SECRET]']).toBeUndefined()
  expect(calls[0]!.form['variables[VX_DTE_RUN]']).toBe('r')
})

it('never puts two workers of a wave in one slot', async () => {
  const adapter = gitlab()
  // small#1 and small#5 share slot 1 of 4: two pipelines, each one job.
  await Promise.all([
    adapter.spawn(spawn('small#1', 'small', 4)),
    adapter.spawn(spawn('small#5', 'small', 4)),
  ])
  expect(calls.map((c) => c.form['variables[VX_DTE_IDS]'])).toEqual(['1=small#1', '1=small#5'])
})

it("names a worker by its matrix slot in the wave's ids", () => {
  Object.assign(process.env, { VX_DTE_SLOT: '2', VX_DTE_IDS: '1=small#9 2=small#10' })
  expect(gitlab().workerId!()).toBe('small#10')
  process.env['VX_DTE_SLOT'] = '3'
  expect(gitlab().workerId!()).toBeUndefined()
})

it('says a trigger GitLab refused, by status and body', async () => {
  reply = () => new Response('{"message":"403 Forbidden"}', { status: 403 })
  await expect(gitlab().spawn(worker)).rejects.toThrow(
    `gitlab(): triggering small#2: 403 {"message":"403 Forbidden"}`,
  )
})

// One 502 from the CI's API ended the run before a worker had started.
it('triggers again after GitLab failed', async () => {
  const answers = [502, 504]
  reply = () => {
    const status = answers.shift()
    return status === undefined
      ? Response.json({ id: 1 }, { status: 201 })
      : new Response(null, { status })
  }
  await gitlab().spawn(worker)
  expect(calls).toHaveLength(3)
  // Not past the run's end.
  reply = () => new Response(null, { status: 502 })
  const adapter = gitlab()
  const sent = adapter.spawn(worker)
  await Bun.sleep(100)
  await adapter.close!()
  await sent
  expect(calls).toHaveLength(4)
})

// GitLab.com's new projects let no one set pipeline variables (17.7): every
// trigger failed with GitLab's words alone, which name no setting.
it('says where to let the job set pipeline variables when GitLab refuses them', async () => {
  reply = () =>
    Response.json(
      { message: { base: ['Insufficient permissions to set pipeline variables'] } },
      { status: 400 },
    )
  await expect(gitlab().spawn(worker)).rejects.toThrow(
    `gitlab(): triggering small#2: 400 {"message":{"base":["Insufficient permissions to set pipeline variables"]}}: the workers take the run's variables; in the project's Settings > CI/CD > Variables, let the vx job's role use pipeline variables`,
  )
})

it("writes the controls in GitLab's words as escapes", async () => {
  reply = () => new Response('\x1b]0;PWNED\x07', { status: 403 })
  await expect(gitlab().spawn(worker)).rejects.toThrow(
    'gitlab(): triggering small#2: 403 \\x1b]0;PWNED\\x07',
  )
})

it('names a run only in a GitLab job, and starts no worker outside one', async () => {
  expect(gitlab().runId!()).toMatch(/^[0-9a-f-]{36}$/)
  delete process.env['GITLAB_CI']
  expect(gitlab().runId!()).toBeUndefined()
  delete process.env['CI_JOB_TOKEN']
  await expect(gitlab().spawn(worker)).rejects.toThrow('gitlab(): not in a GitLab job')
  expect(() => gitlab({ include: 'x' } as never)).toThrow('include')
})

it('names exactly the job variables it lacks', async () => {
  delete process.env['CI_JOB_TOKEN']
  delete process.env['CI_PROJECT_ID']
  await expect(gitlab().spawn(worker)).rejects.toThrow(
    /^gitlab\(\): not in a GitLab job \(CI_JOB_TOKEN, CI_PROJECT_ID\)$/,
  )
})

it("triggers on the target branch once a merged request's source branch is gone", async () => {
  // Before: a merge request merged mid-run with "delete source branch" (GitLab's
  // default), GitLab answered 400 "Reference not found" and every worker of
  // the wave failed; github() falls back to the base branch the same way.
  process.env['CI_MERGE_REQUEST_TARGET_BRANCH_NAME'] = 'main'
  reply = () =>
    calls.at(-1)!.form['ref'] === 'fix-it'
      ? Response.json({ message: { base: ['Reference not found'] } }, { status: 400 })
      : Response.json({ id: 1 }, { status: 201 })
  await gitlab().spawn(worker)
  expect(calls.map((c) => c.form['ref'])).toEqual(['fix-it', 'main'])
})

it('says a missing ref with no target branch to fall back to', async () => {
  reply = () => Response.json({ message: { base: ['Reference not found'] } }, { status: 400 })
  await expect(gitlab().spawn(worker)).rejects.toThrow('gitlab(): triggering small#2: 400')
  await Bun.sleep(0)
})

// A worker job that failed before `vx dte worker` joined (no runner, an
// install) told the run nothing, and it waited until its own job's timeout.
it('says a worker whose job ended before it joined', async () => {
  jobs = () =>
    Response.json([
      { name: 'vx-worker small: [1]', status: 'running' },
      {
        name: 'vx-worker small: [2]',
        status: 'failed',
        failure_reason: 'runner_system_failure',
        web_url: 'https://gitlab.example/jobs/9',
      },
      { name: 'other', status: 'failed' },
    ])
  const exits: string[] = []
  const on = (id: string) => spawn(id, 'small', 8, (why) => void exits.push(`${id} ${why}`))
  const adapter = gitlab()
  await Promise.all([adapter.spawn(on('small#9')), adapter.spawn(on('small#10'))])
  for (let i = 0; i < 80 && exits.length === 0; i++) await Bun.sleep(50)
  expect(exits).toEqual([
    'small#10 job failed (runner_system_failure): https://gitlab.example/jobs/9',
  ])
  expect(reads[0]).toEqual({ path: '/api/v4/projects/7/pipelines/1/jobs', token: 'job-token' })
}, 30_000)

it('goes on without the watch where the token may not read jobs', async () => {
  jobs = () => Response.json({ message: '403 Forbidden' }, { status: 403 })
  const exits: string[] = []
  await gitlab().spawn(spawn('small#1', 'small', 8, (why) => void exits.push(why)))
  for (let i = 0; i < 80 && reads.length === 0; i++) await Bun.sleep(50)
  await Bun.sleep(100)
  expect([exits, reads.length]).toEqual([[], 1])
}, 30_000)
