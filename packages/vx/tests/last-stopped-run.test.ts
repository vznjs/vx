// A run stopped with Ctrl-C keeps no `invocations` header (item 854) but
// does keep what finished: a failed task's output, and a run id the readers
// that print it also accept back.
import { rm } from 'node:fs/promises'
import path from 'node:path'
import { Database } from 'bun:sqlite'
import { afterAll, beforeAll, expect, it } from 'bun:test'
import { addProject, makeWorkspace } from './helpers/workspace.js'

const BIN = path.resolve(import.meta.dir, 'helpers', 'vx-locked.ts')

let root: string
let dir: string
const vx = (...args: string[]) => {
  const p = Bun.spawnSync({ cmd: [process.execPath, BIN, ...args], cwd: root })
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() }
}
const stopAfterSlowStarts = async (...tasks: string[]): Promise<string> => {
  const pid = path.join(dir, 'pid.txt')
  await rm(pid, { force: true })
  const proc = Bun.spawn([process.execPath, BIN, 'run', ...tasks], {
    cwd: root,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  for (let i = 0; i < 200 && !(await Bun.file(pid).exists()); i++) await Bun.sleep(50)
  await Bun.sleep(500)
  proc.kill('SIGINT')
  expect(await proc.exited).toBe(130)
  return (await new Response(proc.stdout).text()) + (await new Response(proc.stderr).text())
}

beforeAll(async () => {
  root = await makeWorkspace({ prefix: 'vx-last-stopped-' })
  dir = await addProject(
    root,
    'a',
    `export default { tasks: {
  bad: { exec: { command: 'echo boom; exit 3' } },
  build: { exec: { command: 'echo built' }, inputs: { files: ['package.json'] }, outputs: { files: [] }, cache: true },
  keyed: { exec: { command: 'echo keyed' }, inputs: { files: ['package.json'] } },
  slow: { exec: { command: 'echo $$ > pid.txt; exec sleep 30' } },
  fresh: { exec: { command: 'echo $$ > pid.txt; exec sleep 30' } },
  wait: { exec: { command: 'test -f quick || { echo $$ > pid.txt; exec sleep 30; }' } },
} }
`,
  )
})
afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

it('a failed task of a stopped run keeps its output for `vx last --log`', async () => {
  await stopAfterSlowStarts('a#bad', 'a#slow')
  const log = JSON.parse(vx('last', '--log', 'a#bad', '--format', 'json').out)
  expect({ status: log.status, source: log.source, output: log.output }).toEqual({
    status: 'failed',
    source: 'failure',
    output: 'boom\n',
  })
  // Not a run `vx last` lists: the docs' "no runs yet" but `--log`.
  expect(vx('last').err).toContain('no runs yet')
}, 30_000)

// The footer hid a stopped run's id, though every reader opens it: an
// agent that stopped a run had no id to ask `vx last <id> --log` with.
it('the footer of a stopped run names its id, and `vx last <id> --log` opens it', async () => {
  const out = await stopAfterSlowStarts('a#bad', 'a#slow')
  const id = / · run (\S+)\n/.exec(out)?.[1]
  expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-/)
  const log = JSON.parse(vx('last', id!, '--log', 'a#bad', '--format', 'json').out)
  expect([log.runId, log.output]).toEqual([id, 'boom\n'])
}, 30_000)

it('`vx why --run` accepts the stopped run id `vx last --log` printed', async () => {
  await stopAfterSlowStarts('a#build', 'a#slow')
  const log = JSON.parse(vx('last', '--log', 'a#build', '--format', 'json').out) as {
    runId: string
  }
  const why = vx('why', 'a#build', '--run', log.runId)
  expect({ code: why.code, err: why.err }).toEqual({ code: 0, err: '' })
}, 30_000)

// `vx why` prints a stopped run's id; `vx why --run` took only the whole of
// it, and `vx last <id>` said there was no such run.
it('every verb takes the stopped run id `vx why` printed, whole or a prefix', async () => {
  await stopAfterSlowStarts('a#build', 'a#slow')
  const { runId } = JSON.parse(vx('why', 'a#build', '--format', 'json').out) as { runId: string }
  const short = runId.slice(0, 13)
  const why = vx('why', 'a#build', '--run', short, '--format', 'json')
  const log = vx('last', short, '--log', 'a#build', '--format', 'json')
  const last = vx('last', short)
  expect({
    why: [why.code, JSON.parse(why.out).runId],
    log: [log.code, JSON.parse(log.out).runId],
    last: [last.code, last.err.trim()],
  }).toEqual({
    why: [0, runId],
    log: [0, runId],
    last: [
      1,
      `✗ vx last  run ${runId} was stopped before it finished, so vx kept its tasks but no summary: \`vx last ${runId} --log <task>\` prints one's output`,
    ],
  })
}, 30_000)

// A task the stop cut off keeps no row; `vx why` sent the user to
// `vx last RUNID`, which refuses a stopped run.
it('`vx why --run` of a task the stop cut off says the stop ended it', async () => {
  await Bun.write(path.join(dir, 'quick'), '')
  expect(vx('run', 'a#wait').code).toBe(0)
  await rm(path.join(dir, 'quick'))
  const out = await stopAfterSlowStarts('a#build', 'a#wait')
  const id = / · run (\S+)\n/.exec(out)?.[1]
  const why = vx('why', 'a#wait', '--run', id!)
  expect({ code: why.code, err: why.err }).toEqual({
    code: 1,
    err: `✗ vx why  run ${id} was stopped before a#wait ended, so vx kept no row for it\n`,
  })
}, 30_000)

// `--log` said "no recorded run of a#wait in run <id>", then listed a#wait
// among a's recorded tasks: the stop, as `vx why` names it, went unsaid.
it('`vx last <id> --log` of a task the stop cut off says the stop ended it', async () => {
  await Bun.write(path.join(dir, 'quick'), '')
  expect(vx('run', 'a#wait').code).toBe(0)
  await rm(path.join(dir, 'quick'))
  const out = await stopAfterSlowStarts('a#build', 'a#wait')
  const id = / · run (\S+)\n/.exec(out)?.[1]
  const log = vx('last', id!, '--log', 'a#wait')
  expect({ code: log.code, err: log.err }).toEqual({
    code: 1,
    err: `✗ vx last  run ${id} was stopped before a#wait ended, so vx kept no row for it\n`,
  })
}, 30_000)

// Cut off on its first run, a task has no row anywhere: `vx why --run` said
// "no runs of a#fresh yet" and `--log` "no recorded run … did you mean
// a#build?", where a task that ran before was told the stop ended it.
it('a task the stop cut off on its first run says the stop ended it', async () => {
  const out = await stopAfterSlowStarts('a#build', 'a#fresh')
  const id = / · run (\S+)\n/.exec(out)?.[1]
  const why = vx('why', 'a#fresh', '--run', id!)
  const log = vx('last', id!, '--log', 'a#fresh')
  // By its bare name, from its project's folder, as `vx run fresh` there.
  const p = Bun.spawnSync({ cmd: [process.execPath, BIN, 'why', 'fresh', '--run', id!], cwd: dir })
  expect([why.code, why.err, p.exitCode, p.stderr.toString(), log.code, log.err]).toEqual([
    1,
    `✗ vx why  run ${id} was stopped before a#fresh ended, so vx kept no row for it\n`,
    1,
    `✗ vx why  run ${id} was stopped before a#fresh ended, so vx kept no row for it\n`,
    1,
    `✗ vx last  run ${id} was stopped before a#fresh ended, so vx kept no row for it\n`,
  ])
}, 30_000)

// The key rows of keys no entry holds (here an uncached task's) are written
// at the run's close: a stopped run's too, or its `vx why` named nothing.
it('a stopped run keeps the key rows of the tasks that ended', async () => {
  await stopAfterSlowStarts('a#keyed', 'a#slow')
  const db = new Database(path.join(root, '.vx', 'cache', 'cache.db'), { readonly: true })
  try {
    expect(db.query('SELECT count(*) AS n FROM key_inputs').get()).toEqual({ n: 1 })
  } finally {
    db.close()
  }
}, 30_000)
