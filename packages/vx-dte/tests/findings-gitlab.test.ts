// On main a GitLab worker whose job ends before it joins is waited on for good
// (org/hardening-findings/reports/critical-gitlab-dead-or-refused-worker-hangs-run.md).
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { gitlab } from '../src/index.js'
import type { WorkerSpawn } from '../src/plugin.js'

const saved = { ...process.env }
let server: ReturnType<typeof Bun.serve>
let status = 200
let reads = 0
beforeEach(() => {
  status = 200
  reads = 0
  server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req) {
      const { pathname } = new URL(req.url)
      if (req.method === 'POST') return Response.json({ id: 42 }, { status: 201 })
      reads++
      if (
        pathname !== '/api/v4/projects/7/pipelines/42/jobs' ||
        req.headers.get('job-token') !== 'job-token'
      )
        return new Response('no', { status: 404 })
      if (status !== 200) return Response.json({ message: `${status} Forbidden` }, { status })
      return Response.json([
        { name: 'vx-worker small: [1]', status: 'running' },
        {
          name: 'vx-worker small: [2]',
          status: 'failed',
          failure_reason: 'runner_system_failure',
          web_url: 'https://gitlab.example/jobs/9',
        },
        { name: 'other', status: 'failed' },
      ])
    },
  })
  Object.assign(process.env, {
    GITLAB_CI: 'true',
    CI_API_V4_URL: `http://127.0.0.1:${server.port}/api/v4`,
    CI_PROJECT_ID: '7',
    CI_JOB_TOKEN: 'job-token',
    CI_COMMIT_SHA: 'abc123',
    CI_COMMIT_REF_NAME: 'main',
  })
})
afterEach(async () => {
  process.env = { ...saved }
  await server.stop(true)
})

const worker = (id: string, exits: string[]): WorkerSpawn =>
  ({
    id,
    size: 'small',
    max: 8,
    env: { VX_DTE_WORKER: id },
    exited: (why: string) => exits.push(`${id} ${why}`),
  }) as unknown as WorkerSpawn

it('says a worker whose job ended before it joined', async () => {
  const exits: string[] = []
  const a = gitlab()
  await Promise.all([a.spawn(worker('small#9', exits)), a.spawn(worker('small#10', exits))])
  await Bun.sleep(7_000)
  expect(exits).toEqual([
    'small#10 job failed (runner_system_failure): https://gitlab.example/jobs/9',
  ])
}, 15_000)

it('goes on without the watch when the token may not read jobs', async () => {
  status = 403
  const exits: string[] = []
  await gitlab().spawn(worker('small#1', exits))
  await Bun.sleep(7_000)
  expect([exits, reads]).toEqual([[], 1])
}, 15_000)
