// A failed `inputs.runtime` probe's error quotes its command and its
// output: a probe that echoed `$API_TOKEN` printed the token in the task's
// stream and in `--dry`'s stderr, unmasked (L-11). A probe no longer sees
// vx's secrets, but a file it reads may hold one, so its output is masked.
import { realpathSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { addProject, makeWorkspace } from './helpers/workspace.js'
import { type Logger } from '../src/report/index.js'
import { run } from './helpers/orchestrator.js'
import { markSecretRows } from '../src/orchestrator/miss-inputs.js'
import { secretMask } from '../src/util/index.js'

const SECRET = 'supersecretvalue123'
const PAT = 'patvalue456789'
const BIN = path.resolve(import.meta.dir, 'helpers', 'vx-locked.ts')
let root: string
let saved: [string | undefined, string | undefined]
beforeEach(async () => {
  // Canonical: the message names the realpath'd cwd, and macOS's tmpdir is a
  // symlink to /private/var.
  root = realpathSync(await makeWorkspace({ prefix: 'vx-probe-mask-' }))
  saved = [process.env.API_TOKEN, process.env.GH_PAT]
  process.env.API_TOKEN = SECRET
  process.env.GH_PAT = PAT
})
afterEach(async () => {
  for (const [name, value] of [
    ['API_TOKEN', saved[0]],
    ['GH_PAT', saved[1]],
  ] as const) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  await rm(root, { recursive: true, force: true })
})

async function project(): Promise<void> {
  await addProject(
    root,
    'app',
    `export default { tasks: { t: {
      exec: { command: 'true', env: { secret: ['GH_PAT'] } },
      inputs: { files: ['package.json'], runtime: ['echo "saw $(cat tok)"; exit 3'] },
      outputs: { files: [] },
      cache: true,
    } } }`,
  )
  await Bun.write(path.join(root, 'packages', 'app', 'tok'), `${SECRET} ${PAT}`)
}

const said = (cwd: string): string =>
  `[vx] app#t: cache key not derived: inputs.runtime probe exited 3: echo "saw $(cat tok)"; exit 3 (cwd: ${cwd})\nsaw *** ***\n`

it("a failed probe's output is masked in the task's stream", async () => {
  await project()
  const lines: string[] = []
  const log: Logger = {
    status: (m) => void lines.push(m),
    taskStdout: (_n, t) => void lines.push(t),
    taskStderr: (_n, t) => void lines.push(t),
    taskComplete() {},
  }
  const r = await run({ cwd: root, tasks: ['t'], projects: ['app'], log, handleSignals: false })
  expect(r.outcomes.map((o) => o.status)).toEqual(['failed'])
  expect(lines.filter((l) => l.includes('runtime probe'))).toEqual([
    said(path.join(root, 'packages', 'app')),
  ])
  expect(lines.some((l) => l.includes(SECRET) || l.includes(PAT))).toBe(false)
})

it("a failed probe's output is masked on --dry's stderr", async () => {
  await project()
  const proc = Bun.spawn([process.execPath, BIN, 'run', 't', '--all', '--dry'], {
    cwd: root,
    env: { ...process.env, CI: '', GITHUB_ACTIONS: '' },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [out, err] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  expect(err).toBe(said(path.join(root, 'packages', 'app')))
  expect(out.includes(SECRET) || out.includes(PAT)).toBe(false)
}, 30_000)

// `POSTGRES_PASSWORD=postgres` beside `packages/postgres`: `vx why` named
// `***#build` and `packages/***/x`, and an edit read as one file gone and
// another new when the variable was set in one run and not in the other.
it('a kept key row masks the command of a probe, never a path or a task', () => {
  const rows = [
    { kind: 'file', name: `packages/${PAT}/x.ts`, hash: '1' },
    { kind: 'upstream', name: `${PAT}#build`, hash: '2' },
    { kind: 'runtime', name: `curl -u ${PAT}`, hash: '3' },
    { kind: 'ws-runtime', name: `echo ${PAT}`, hash: '4' },
  ]
  markSecretRows(rows, undefined, { mask: secretMask([{ GH_PAT: PAT }], ['GH_PAT']) })
  expect(rows.map((r) => r.name)).toEqual([
    `packages/${PAT}/x.ts`,
    `${PAT}#build`,
    'curl -u ***',
    'echo ***',
  ])
})
