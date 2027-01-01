// A task whose key cannot be derived (a runtime probe that exits non-zero)
// never runs its command. `--dry` exited 0 and planned it as runnable while
// the run failed it; the run's frame showed the command, `failed (exit 1)`
// and a `miss`, as if the command had run; a probe's whole output went into
// the error, 5 MB of it.
import { realpathSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { addProject, makeWorkspace } from './helpers/workspace.js'
import { vx as spawnVx } from './helpers/vx.js'

const server = `exec: { command: 'sleep 100', persistent: { readyWhen: 'x' } }`

let root: string
beforeEach(async () => {
  root = realpathSync(await makeWorkspace({ prefix: 'vx-key-fail-' }))
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

async function project(inputs: string): Promise<void> {
  await addProject(
    root,
    'app',
    `export default { tasks: {
      build: {
        exec: { command: 'echo RAN > ran.txt' },
        inputs: { files: ['package.json'], ${inputs} },
        outputs: { files: [] },
        cache: true,
      },
      test: { exec: { command: 'true' }, dependsOn: ['build'], inputs: { files: ['package.json'] }, outputs: { files: [] }, cache: true },
    } }`,
  )
}

const vx = (...args: string[]) => spawnVx(root, args)

it("--dry exits 1 with the run's error line when a task's key cannot be derived", async () => {
  await project(`runtime: ['exit 7']`)
  const cwd = path.join(root, 'packages', 'app')
  const line = `[vx] app#build: cache key not derived: inputs.runtime probe exited 7: exit 7 (cwd: ${cwd})\n`
  const dry = await vx('run', 'test', '--all', '--dry')
  expect({ code: dry.code, err: dry.err }).toEqual({ code: 1, err: line })
  const json = await vx('run', 'test', '--all', '--dry', '--format', 'json')
  expect({ code: json.code, err: json.err }).toEqual({ code: 1, err: line })
  // The plan document is still printed whole on stdout.
  // It read `no-cache`, as a task that runs, for both.
  type Row = { id: string; cacheStatus: string; blockedBy?: string; hash: string }
  expect(
    (JSON.parse(json.out).tasks as Row[])
      .map((t) => [t.id, t.cacheStatus, t.blockedBy, t.hash])
      .sort((a, b) => (a[0]! < b[0]! ? -1 : 1)),
  ).toEqual([
    ['app#build', 'fails', undefined, ''],
    ['app#test', 'skipped', 'app#build', ''],
  ])
  const words = dry.out.split('\n').map((l) => l.trim().split(/\s+/))
  const row = (id: string) => words.find((w) => w[10] === id || w[9] === id)
  expect(row('app#build')!.slice(0, 2)).toEqual(['run', 'fails'])
  expect(row('app#test')![0]).toBe('skipped')
  expect(dry.out).toContain('app#test  blocked by app#build')
  expect(dry.out).toContain('2 planned · 1 fails · 1 skipped')
  const run = await vx('run', 'test', '--all')
  expect(run.code).toBe(1)
  expect(run.out + run.err).toContain(line)
}, 60_000)

// A server nobody asked for makes the plan look for what it could restore
// early: a failed key threw there, one line with no task and no plan.
it.each([
  ['its own', `srv: { ${server}, inputs: { files: [], runtime: ['exit 7'] } }`, 'app#srv', 2],
  [
    "a dependency's",
    `gen: { exec: { command: 'true' }, inputs: { files: [], runtime: ['exit 7'] }, outputs: { files: [] }, cache: true },
     srv: { ${server}, dependsOn: ['gen'] }`,
    'app#gen',
    3,
  ],
])(
  '--dry names the task behind a server when the probe is %s',
  async (_whose, tasks, fails, n) => {
    await addProject(
      root,
      'app',
      `export default { tasks: { ${tasks}, e2e: { exec: { command: 'true' }, dependsOn: ['srv'] } } }`,
    )
    const dry = await vx('run', 'e2e', '--all', '--dry')
    expect(dry.code).toBe(1)
    expect(dry.err).toBe(
      `[vx] ${fails}: cache key not derived: inputs.runtime probe exited 7: exit 7 (cwd: ${path.join(root, 'packages', 'app')})\n`,
    )
    expect(dry.out).toContain(`app#e2e  blocked by ${fails}`)
    expect(dry.out).toContain(`${n} planned · 1 fails · ${n - 1} skipped`)
  },
  60_000,
)

it('a run says the key was not derived, naming the probe, and never shows the command', async () => {
  await project(`workspaceRuntime: ['exit 7']`)
  const r = await vx('run', 'build', '--all')
  const all = r.out + r.err
  expect(r.code).toBe(1)
  expect(all).toContain(
    `[vx] app#build: cache key not derived: inputs.workspaceRuntime probe exited 7: exit 7 (cwd: ${root})`,
  )
  expect(all).toContain('failed (cache key not derived)')
  expect(all).not.toContain('$ echo RAN')
  expect(all).not.toContain('failed (exit 1)')
  expect(all).not.toMatch(/failed +miss/)
  expect(await Bun.file(path.join(root, 'packages', 'app', 'ran.txt')).exists()).toBe(false)
}, 60_000)

it("a failed probe's output in the error is capped, its tail kept", async () => {
  await project(`runtime: ['yes abcdefghij | head -c 5000000; echo END; exit 2']`)
  const r = await vx('run', 'build', '--all', '--dry')
  expect(r.code).toBe(1)
  expect(r.err.length).toBeLessThan(100_000)
  expect(r.err).toContain('earlier characters dropped')
  expect(r.err.trimEnd().endsWith('END')).toBe(true)
}, 60_000)

// History read the same task as an exit-1 cache miss, `vx last --log` blamed
// a 50-run limit for the output it never kept, and `vx why` said "skipped, or
// a persistent task" of the task and of the dependant it blocked.
it('vx last and vx why name a key not derived, and keep the line vx said', async () => {
  await project(`runtime: ['exit 7']`)
  const cwd = path.join(root, 'packages', 'app')
  expect((await vx('run', 'test', '--all')).code).toBe(1)
  const row = (await vx('last')).out
    .split('\n')
    .find((l) => l.endsWith('app#build  cache key not derived'))
  expect(row).toMatch(/^ +failed +— /)
  const log = await vx('last', '--log', 'app#build')
  expect({ code: log.code, out: log.out, err: log.err }).toEqual({
    code: 0,
    out: `[vx] app#build: cache key not derived: inputs.runtime probe exited 7: exit 7 (cwd: ${cwd})\n`,
    err: '',
  })
  const why = (await vx('why', 'app#build')).out.split('\n')
  const runId = why[1]!.split(/ +/)[2]
  expect(why[2]).toMatch(/^ {2}this run {2}\S+ · failed · no key$/)
  expect(why[4]).toBe(
    `  verdict   this task's cache key could not be derived, so its command never ran (\`vx last ${runId} --log app#build\` says why) — nothing to compare`,
  )
  const json = JSON.parse((await vx('why', 'app#build', '--format', 'json')).out)
  expect(json.why.thisRun.cacheHit).toBeNull()
  expect((await vx('why', 'app#test')).out).toContain(
    '  verdict   this task never ran: app#build failed, so it recorded no cache key — nothing to compare\n',
  )
}, 60_000)

// A probe that never answered held the run past every timeout, printing
// nothing: `run.timeout` bounded only commands, and a hung `git` or
// `node -e` in inputs.runtime stalled CI until the job's own limit.
it("a probe that outlives the task's timeout fails the key, naming whose limit", async () => {
  await project(`runtime: ['sleep 300']`)
  const cwd = path.join(root, 'packages', 'app')
  const started = Date.now()
  const r = await vx('run', 'build', '--all', '--timeout', '1s')
  expect(Date.now() - started).toBeLessThan(15_000)
  expect(r.code).toBe(1)
  expect(r.out + r.err).toContain(
    `[vx] app#build: cache key not derived: inputs.runtime probe gave no answer in 1000ms: sleep 300 (cwd: ${cwd}); the run's timeout (--timeout, VX_RUN_TIMEOUT or run.timeout); raise it, or set the task's exec.timeout`,
  )
  expect(await Bun.file(path.join(cwd, 'ran.txt')).exists()).toBe(false)
}, 60_000)

// With no timeout a hung probe held a CI run with no output at all.
it('a probe over 10 seconds is named once, and the run goes on', async () => {
  const say = (args: string[], notice = '300ms') =>
    spawnVx(root, args, { env: { VX_TEST_PROBE_NOTICE: notice, CI: '1' } })
  const line = (field: string, command: string): string =>
    `[vx] app#build: inputs.${field} has been running for over 10s, we recommend less than 1s: ${command}\n`
  await project(`runtime: ['sleep 1.5\\n  echo v1']`)
  for (const flags of [['--dry'], []]) {
    const r = await say(['run', 'build', '--all', ...flags])
    expect({ code: r.code, err: r.err }).toEqual({
      code: 0,
      err: line('runtime', 'sleep 1.5 echo v1'),
    })
  }
  // A quick one says nothing, and the answer above was the key's: a hit.
  const quick = await say(['run', 'build', '--all'], '20s')
  expect({ code: quick.code, err: quick.err }).toEqual({ code: 0, err: '' })
  expect(quick.out).toContain('local 1✓')
}, 60_000)

it('a probe two tasks wait for is named once', async () => {
  const slow = (name: string): string =>
    `${name}: { exec: { command: 'true' }, inputs: { files: [], workspaceRuntime: ['sleep 1.5'] }, outputs: { files: [] }, cache: true }`
  await addProject(root, 'app', `export default { tasks: { ${slow('build')}, ${slow('test')} } }`)
  const r = await spawnVx(root, ['run', 'build', 'test', '--all'], {
    env: { VX_TEST_PROBE_NOTICE: '300ms' },
  })
  expect(r.code).toBe(0)
  expect(r.err.match(/inputs\.workspaceRuntime has been running/g)).toHaveLength(1)
}, 60_000)

it('a secret in the named command is masked', async () => {
  await project(`runtime: ['sleep 1.5; : hunter2hunter2']`)
  const r = await spawnVx(root, ['run', 'build', '--all'], {
    env: { VX_TEST_PROBE_NOTICE: '300ms', API_TOKEN: 'hunter2hunter2' },
  })
  expect(r.err).toContain('less than 1s: sleep 1.5; : ***\n')
}, 60_000)
