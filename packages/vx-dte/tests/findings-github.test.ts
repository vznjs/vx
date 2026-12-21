// Failing on main (hardening find): a worker workflow GitHub could not start
// has no job, and github() never says its workers will not come.

import { expect, it } from 'bun:test'
import { github, type WorkerSpawn } from '../src/index.js'

it('says each worker of a workflow run that ended with no job', async () => {
  const saved = { ...process.env }
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req) {
      const path = new URL(req.url).pathname
      if (path.endsWith('/dispatches')) return Response.json({ workflow_run_id: 7 })
      if (path === '/repos/o/r/actions/runs/7/jobs')
        return Response.json({ total_count: 0, jobs: [] })
      // What GitHub answers for a run it refused to start.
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
  const adapter = github()
  try {
    const why: string[] = []
    const exited = (w: string): void => void why.push(w)
    void adapter.spawn({
      id: 'small#1',
      size: 'small',
      run: 'r1',
      relay: 'https://relay.test',
      exited,
    } as WorkerSpawn)
    // Its looks come at 2, 6 and 14 s.
    for (let i = 0; i < 160 && why.length === 0; i++) await Bun.sleep(100)
    expect(why.length).toBe(1)
  } finally {
    await adapter.close?.()
    await server.stop(true)
    process.env = saved
  }
}, 30_000)
