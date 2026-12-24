// A distributed run end to end on `local()`: what a worker saves and brings
// back (local-e2e-fixture.ts).

import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { shared } from '../src/worker.js'
import { CORE_BIN, CORE_INDEX, DTE, LOCAL, root, setup, teardown, vx } from './local-e2e-fixture.ts'

beforeEach(setup)
afterEach(teardown)

// A task the stopped run cancelled exited 0 from a trapped SIGTERM, and its
// worker saved it under its key: the next run hit it (2026-10-24).
it('saves no entry for a task a stopped run cancelled, even on a 0 exit', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'vx-dte-halt-'))
  try {
    const { VX_DTE_RUN: _, ...env } = process.env
    const run = Bun.spawn([process.execPath, CORE_BIN, 'run', 'b#halt'], {
      cwd: root,
      env: {
        ...env,
        VX_DTE_RUN: crypto.randomUUID(),
        NO_COLOR: '1',
        TMPDIR: tmp,
        VX_E2E_HALT: '1',
      },
      stdout: 'ignore',
      stderr: 'ignore',
    })
    const started = async (): Promise<boolean> => {
      for (const d of await readdir(tmp))
        if (await Bun.file(path.join(tmp, d, '1', 'b', 'halt.started')).exists()) return true
      return false
    }
    for (let i = 0; i < 1200 && !(await started()); i++) await Bun.sleep(50)
    expect(await started()).toBe(true)
    run.kill('SIGINT')
    await run.exited
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
  const again = vx(['run', 'b#halt'], 'halt-2')
  expect([again.exitCode, again.stdout.toString().includes('linux.small#')]).toEqual([0, true])
}, 60_000)

// 2026-10-21: "After I kill it, long delay". Removing a worktree an
// install filled took seconds, all of them before vx exited. An `rm` that
// waits for this test stands in for that install's 300k files, which took
// 45 s to make on a CI-sized machine. No clock: a stop under 1 s was the
// proof, and a 4-core worker with three shards beside it took longer
// (2026-11-12). A vx that removes them itself, with no teardown deadline to
// let it go, never exits here.
it('a stopped run exits before its installed worktrees are removed', async () => {
  await writeFile(
    path.join(root, '.vx/workspace.mjs'),
    `import { dte } from ${JSON.stringify(DTE)}
import { local } from ${JSON.stringify(LOCAL)}
export default { plugins: [dte({ workers: { linux: { machines: { small: { max: 1, cpu: 1, memory: '1GB' } } } }, adapter: local({ prepare: 'mkdir nm && touch nm/a' }) })] }
`,
  )
  Bun.spawnSync(
    ['git', '-c', 'user.email=t@vx.local', '-c', 'user.name=t', 'commit', '-qam', 'p'],
    {
      cwd: root,
    },
  )
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'vx-dte-stop-'))
  const bin = path.join(tmp, 'bin')
  const release = path.join(tmp, 'release')
  await mkdir(bin)
  await writeFile(
    path.join(bin, 'rm'),
    `#!/bin/sh\nuntil [ -e ${release} ]; do sleep 0.05; done\nexec ${Bun.which('rm')} "$@"\n`,
    { mode: 0o755 },
  )
  const { VX_DTE_RUN: _, ...env } = process.env
  const run = Bun.spawn([process.execPath, CORE_BIN, 'run', 'b#slow'], {
    cwd: root,
    env: {
      ...env,
      VX_DTE_RUN: crypto.randomUUID(),
      NO_COLOR: '1',
      TMPDIR: tmp,
      PATH: `${bin}:${env['PATH']}`,
      VX_RUN_PLUGIN_TIMEOUT: '600000ms',
    },
    stdout: 'ignore',
    stderr: 'ignore',
  })
  try {
    const started = async (): Promise<boolean> => {
      for (const d of await readdir(tmp)) {
        if (await Bun.file(path.join(tmp, d, '1', 'b', 'started')).exists()) return true
      }
      return false
    }
    for (let i = 0; i < 1200 && !(await started()); i++) await Bun.sleep(50)
    expect(await started()).toBe(true)
    run.kill('SIGINT')
    await run.exited
    // What is left names itself, so a failure says which part stayed.
    const left = async (): Promise<string[]> => [
      ...(await readdir(tmp)).filter((d) => d.startsWith('vx-dte-')),
      ...Bun.spawnSync(['git', 'worktree', 'list', '--porcelain'], { cwd: root })
        .stdout.toString()
        .split('\n')
        .filter((l) => l.startsWith('worktree '))
        .slice(1),
    ]
    // Still there as vx exits, their removal held; gone once it is let go.
    const atExit = (await left()).length
    await writeFile(release, '')
    for (let i = 0; i < 800 && (await left()).length > 0; i++) await Bun.sleep(50)
    expect({ atExit: atExit > 0, left: await left() }).toEqual({ atExit: true, left: [] })
  } finally {
    run.kill('SIGKILL')
    await writeFile(release, '')
    await rm(tmp, { recursive: true, force: true })
  }
}, 60_000)

// A worker masked only secret-named values out of the output it uploaded:
// one the task's env.secret names (a GH_PAT) reached the remote whole.
it("masks what a task's env.secret names out of the entry its worker uploads", async () => {
  const away = await mkdtemp(path.join(os.tmpdir(), 'vx-dte-pat-'))
  const store = path.join(away, 'store')
  await mkdir(store)
  await mkdir(path.join(away, 'plugin'))
  await writeFile(path.join(away, 'plugin', 'package.json'), '{"name":"e2e-remote"}')
  const at = (h: string) => `${JSON.stringify(store)} + '/' + ${h}`
  await writeFile(
    path.join(root, '.vx/workspace.mjs'),
    `import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { definePlugin } from ${JSON.stringify(CORE_INDEX)}
import { dte } from ${JSON.stringify(DTE)}
import { local } from ${JSON.stringify(LOCAL)}
export default { plugins: [
  dte({ workers: { linux: { machines: { small: { max: 1, cpu: 1, memory: '1GB' } } } }, adapter: local() }),
  definePlugin({ dir: ${JSON.stringify(path.join(away, 'plugin'))} }, { cache: () => ({
    has: async (h) => (existsSync(${at('h')}) ? {} : null),
    get: async (h) => (existsSync(${at('h')}) ? { body: new Blob([readFileSync(${at('h')})]), durationMs: 1 } : null),
    // First write wins, as a content-addressed store keeps it.
    put: async (h, b) => existsSync(${at('h')}) || writeFileSync(${at('h')}, new Uint8Array(await b.arrayBuffer())),
  }) }),
] }
`,
  )
  Bun.spawnSync(
    ['git', '-c', 'user.email=t@vx.local', '-c', 'user.name=t', 'commit', '-qam', 'p'],
    {
      cwd: root,
    },
  )
  const pat = 'pat-value-the-worker-saw'
  try {
    const r = vx(['run', 'b#pat', '--output-logs=full'], 'pat', { VX_E2E_PAT: pat, CI: 'true' })
    const out = r.stdout.toString() + r.stderr.toString()
    expect([r.exitCode, out.includes('auth=***'), out.includes(pat)]).toEqual([0, true, false])
    const stored: string[] = []
    for (const f of await readdir(store)) {
      const bytes = await Bun.file(path.join(store, f)).bytes()
      try {
        stored.push(new TextDecoder().decode(Bun.zstdDecompressSync(bytes)))
      } catch {
        stored.push(new TextDecoder().decode(bytes))
      }
    }
    expect([
      stored.some((t) => t.includes('auth=***')),
      stored.some((t) => t.includes(pat)),
    ]).toEqual([true, false])
  } finally {
    await rm(away, { recursive: true, force: true })
  }
}, 60_000)

// A task's timeout counts from its start on a worker: core's clock,
// armed as the task was sent, killed a 0.5 s task with a 2 s timeout
// while its worker still booted (2026-10-24).
it('times a task from its start on the worker, not from the wait for one', async () => {
  await writeFile(
    path.join(root, '.vx/workspace.mjs'),
    `import { dte } from ${JSON.stringify(DTE)}
import { local } from ${JSON.stringify(LOCAL)}
export default { plugins: [dte({ workers: { linux: { machines: { small: { max: 1, cpu: 1, memory: '1GB' } } } }, adapter: local({ prepare: 'sleep 3' }) })] }
`,
  )
  Bun.spawnSync(
    ['git', '-c', 'user.email=t@vx.local', '-c', 'user.name=t', 'commit', '-qam', 'p'],
    {
      cwd: root,
    },
  )
  const r = vx(['run', 'b#timed'], 'timed')
  const out = r.stdout.toString() + r.stderr.toString()
  expect([r.exitCode, out.includes('timed-ok'), out.includes('timed out')]).toEqual([
    0,
    true,
    false,
  ])
}, 60_000)

// A worker saved each task under its key whatever the run's policy, so a
// `--no-cache` run left an entry the next run hit (2026-10-24).
it('saves no entry under its key that the run would not', async () => {
  for (const flag of ['--no-cache', '--cache-policy=local:r']) {
    expect(vx(['cache', 'clean']).exitCode).toBe(0)
    await rm(path.join(root, 'a/out'), { recursive: true, force: true })
    const r = vx(['run', 'b#use', flag], 'unsaved')
    expect([flag, r.exitCode]).toEqual([flag, 0])
    expect(await readFile(path.join(root, 'b/out/b.txt'), 'utf8')).toBe('made\n')
    const next = vx(['run', 'a#gen']).stdout.toString()
    expect([flag, next.includes('restored')]).toEqual([flag, false])
  }
}, 60_000)

// A task that exits 0 past its timeout (it traps SIGTERM) failed, but its
// worker saved it under its key, and the next run hit it green (2026-10-24).
it('saves no entry for a task that timed out, even on a 0 exit', async () => {
  for (const run of ['trap-1', 'trap-2']) {
    const r = vx(['run', 'b#trap'], run)
    expect([run, r.exitCode, r.stdout.toString().includes('timed out')]).toEqual([run, 1, true])
  }
}, 60_000)

// A worker cleared every file under a task's output globs before it ran,
// a committed one too, which core never cleans: its dependant on that
// worker found it gone (2026-10-24).
// A task that left a process running was saved under its key on its
// worker, where core saves none, and the next run restored it (2026-10-24).
it('saves no entry for a task that left a process running', async () => {
  for (const run of ['bg-1', 'bg-2']) {
    const r = vx(['run', 'b#bg'], run)
    expect([run, r.exitCode, r.stdout.toString().includes('linux.small#')]).toEqual([run, 0, true])
  }
}, 60_000)

// Outputs through a link out of the project are refused, as core refuses
// them: the worker took the refusal as its own fault, and two such faults
// failed the run (2026-10-24).
it('fails a task whose outputs link out of its project, not its worker', async () => {
  const r = vx(['run', 'b#away', 'a#gen'], 'away')
  const out = r.stdout.toString()
  expect(r.exitCode).toBe(1)
  // Its worker's result, not a fault: the line names the worker that ran it.
  expect(out).toMatch(/└─ b#away · linux.small#\d ── \(\d+ms\) failed \(exit 1\)/)
  expect(out).toContain('leaves the project')
  expect(await readFile(path.join(root, 'a/out/a.txt'), 'utf8')).toBe('made\n')
}, 60_000)

// Through `dist -> build`, the clear before the task took the committed
// `build/logo.txt` (git's name) for an earlier task's and deleted it here,
// and the worker saved it under its key: a later hit put the old logo back
// over a newer commit. Core keeps the file and saves no such entry.
it('keeps a committed file behind a linked output dir and saves no entry holding it', async () => {
  const logo = path.join(root, 'ln/build/logo.txt')
  const run = async (src: string, id: string) => {
    await writeFile(path.join(root, 'ln/src.txt'), src)
    const r = vx(['run', 'ln#b'], id)
    expect([id, r.exitCode, r.stdout.toString().includes('linux.small#')]).toEqual([id, 0, true])
  }
  await run('a\n', 'link-1')
  expect(await readFile(logo, 'utf8')).toBe('v1\n')
  await writeFile(logo, 'v2\n')
  Bun.spawnSync(
    ['git', '-c', 'user.email=t@vx.local', '-c', 'user.name=t', 'commit', '-qam', 'logo v2'],
    { cwd: root },
  )
  await run('b\n', 'link-2')
  await run('a\n', 'link-3')
  expect(await readFile(logo, 'utf8')).toBe('v2\n')
  expect(await readFile(path.join(root, 'ln/build/a.js'), 'utf8')).toBe('a\n')
}, 60_000)

it('leaves a tracked file under a task’s outputs in place on its worker', async () => {
  const r = vx(['run', 'g#use'], 'tracked')
  const out = r.stdout.toString()
  expect([r.exitCode, out.includes('tracked'), out.includes('made')]).toEqual([0, true, true])
}, 60_000)

// A remote-only task's files stay off the run's machine (schema: 'only'):
// its worker's install was laid over this machine's own (2026-10-24).
it('leaves a remote-only task’s files on the workers', async () => {
  const r = vx(['run', 'b#far'], 'far')
  expect([r.exitCode, r.stdout.toString().includes('far')]).toEqual([0, true])
  expect(await Bun.file(path.join(root, 'a/out/ro.txt')).exists()).toBe(false)
}, 60_000)

// A remote-only task this machine's store held counted as a hit to restore:
// the run asked no worker for it, and it waited on one forever (2026-11-11).
// Spawned, not spawnSync: the test's own timeout ends a run that waits for
// good, so both runs share its budget (a 20 s cap each passed under load).
it('runs a remote-only task on a worker when this machine’s store holds it', async () => {
  const { VX_DTE_RUN: _, ...env } = process.env
  const live = new Set<Bun.Subprocess>()
  const run = async () => {
    const p = Bun.spawn([process.execPath, CORE_BIN, 'run', 'a#ro'], {
      cwd: root,
      env: { ...env, VX_DTE_RUN: crypto.randomUUID(), NO_COLOR: '1' },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    live.add(p)
    const [out, , code] = await Promise.all([
      new Response(p.stdout).text(),
      new Response(p.stderr).text(),
      p.exited,
    ])
    live.delete(p)
    return { exitCode: code, out }
  }
  try {
    expect((await run()).exitCode).toBe(0)
    const again = await run()
    expect([again.exitCode, again.out.includes('far')]).toEqual([0, true])
  } finally {
    for (const p of live) p.kill('SIGKILL')
  }
}, 60_000)

// `--cache-download` holds for a worker's task: under `none` every file of
// the run came home anyway (2026-10-24).
it('brings home only the asked task’s files under --cache-download=toplevel', async () => {
  const r = vx(['run', 'b#use', '--cache-download=toplevel'], 'toplevel')
  expect([r.exitCode, r.stdout.toString().includes('used')]).toEqual([0, true])
  expect(await Bun.file(path.join(root, 'b/out/b.txt')).exists()).toBe(true)
  expect(await Bun.file(path.join(root, 'a/out/a.txt')).exists()).toBe(false)
}, 60_000)

// A literal output a worker's command never wrote passed there and was saved
// under its key: a distributed run went green and cached the task a run here
// fails (2026-11-23).
it('fails a task whose literal output its worker never wrote, and saves nothing', async () => {
  for (const name of ['lit-1', 'lit-2']) {
    const r = vx(['run', 'o#use'], name)
    const out = r.stdout.toString() + r.stderr.toString()
    expect([r.exitCode, out.includes('no file matched out/x.js'), out.includes('use-ran')]).toEqual(
      [1, true, false],
    )
  }
}, 60_000)

// Its workers share the run's store: the run restored each entry from it,
// then uploaded it again after the worker had (2026-11-25).
it('uploads each entry a worker saved once', async () => {
  const away = await mkdtemp(path.join(os.tmpdir(), 'vx-dte-uploads-'))
  try {
    const store = path.join(away, 'store')
    const puts = path.join(away, 'puts')
    const plugin = path.join(away, 'plugin')
    await mkdir(store, { recursive: true })
    await mkdir(plugin, { recursive: true })
    await writeFile(path.join(plugin, 'package.json'), '{"name":"e2e-remote"}')
    const at = (h: string) => `${JSON.stringify(store)} + '/' + ${h}`
    await writeFile(
      path.join(root, '.vx/workspace.mjs'),
      `import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { definePlugin } from ${JSON.stringify(CORE_INDEX)}
import { dte } from ${JSON.stringify(DTE)}
import { local } from ${JSON.stringify(LOCAL)}
export default { plugins: [
  dte({ workers: { linux: { machines: { small: { max: 2, cpu: 1, memory: '1GB' } } } }, adapter: local() }),
  definePlugin({ dir: ${JSON.stringify(plugin)} }, { cache: () => ({
    has: async (h) => (existsSync(${at('h')}) ? {} : null),
    get: async (h) => (existsSync(${at('h')}) ? { body: new Blob([readFileSync(${at('h')})]), durationMs: 1 } : null),
    put: async (h, b) => {
      appendFileSync(${JSON.stringify(puts)}, h + '\\n')
      if (!existsSync(${at('h')})) writeFileSync(${at('h')}, new Uint8Array(await b.arrayBuffer()))
    },
  }) }),
] }
`,
    )
    Bun.spawnSync(
      ['git', '-c', 'user.email=t@vx.local', '-c', 'user.name=t', 'commit', '-qam', 'remote'],
      {
        cwd: root,
      },
    )
    const r = vx(['run', 'b#use', 'b#pat'], 'uploads', { CI: 'true' })
    expect([r.exitCode, r.stderr.toString()]).toEqual([0, r.stderr.toString()])
    const sent = (await readFile(puts, 'utf8')).trim().split('\n')
    // a#gen and b#use (outputs), b#pat (none): one put each.
    expect([sent.length, new Set(sent).size]).toEqual([3, 3])
  } finally {
    await rm(away, { recursive: true, force: true })
  }
}, 90_000)

// Each reads the whole index, whatever the project's size: four a task cost
// 68 ms in a repository of 100,000 files.
it('asks git for the checkout’s edits once for all tasks that wait on the answer', async () => {
  let asks = 0
  const over: ((n: number) => void)[] = []
  const ask = shared(() => {
    asks++
    return new Promise<number>((r) => over.push(r))
  })
  const first = ask()
  // Begun before they asked, the first may have missed their files.
  const waiting = [ask(), ask(), ask()]
  expect(asks).toBe(1)
  over[0]!(1)
  expect(await first).toBe(1)
  await Bun.sleep(0)
  expect(asks).toBe(2)
  over[1]!(2)
  expect(await Promise.all(waiting)).toEqual([2, 2, 2])
})

// A generator that declares nothing changed a committed file on the worker,
// and the formatter over it wrote it again: what the generator changed was
// held against all above the formatter, which ran again on every run.
it('hits above a formatter that wrote an uncached generator’s committed file again', async () => {
  const files = {
    'g/schema': '1\n',
    'g/gen/x': 'fmt 1\n',
    'g/vx.config.mjs': `export default { name: 'g', tasks: {
  gen: { exec: { command: 'cat schema > gen/x' }, inputs: { files: ['schema'] } },
  fmt: { dependsOn: ['gen'], exec: { command: "sed 's/^/fmt /' gen/x > gen/y && mv gen/y gen/x" }, inputs: { files: ['vx.config.mjs'] }, outputs: { files: ['gen/**'] }, cache: true },
  build: { dependsOn: ['fmt'], exec: { command: 'mkdir -p out && cat gen/x > out/o && echo built-g' }, inputs: { files: ['schema'] }, outputs: { files: ['out/**'] }, cache: true },
} }
`,
    'h/vx.config.mjs': `export default { name: 'h', tasks: {
  bytes: { dependsOn: ['g#fmt'], exec: { command: 'mkdir -p out && cat ../g/gen/x > out/o && echo built-h' }, inputs: { tasks: [], files: ['vx.config.mjs'], workspaceFiles: ['g/gen/**'] }, outputs: { files: ['out/**'] }, cache: true },
} }
`,
  }
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, rel)), { recursive: true })
    await writeFile(path.join(root, rel), text)
  }
  const git = (...a: string[]) => Bun.spawnSync(['git', ...a], { cwd: root })
  const relock = vx(['lock'])
  expect([relock.exitCode, relock.stderr.toString()]).toEqual([0, expect.any(String)])
  const commit = () => {
    git('add', '-A')
    git('-c', 'user.email=t@vx.local', '-c', 'user.name=t', 'commit', '-qm', 'g')
  }
  commit()
  const run = () => {
    const r = vx(['run', 'g#build', 'h#bytes'], 'e2e-formatted')
    const out = r.stdout.toString() + r.stderr.toString()
    expect([r.exitCode, out]).toEqual([0, expect.any(String)])
    return out
  }
  const built = async () =>
    Promise.all(['g/out/o', 'h/out/o'].map((f) => readFile(path.join(root, f), 'utf8')))
  run()
  expect(await built()).toEqual(['fmt 1\n', 'fmt 1\n'])
  const again = run()
  expect(again).not.toContain('changed where it ran')
  expect(again).toContain('local 3✓')
  // CONTROL: what the generator makes of other sources is read, not hit over.
  await writeFile(path.join(root, 'g/schema'), '2\n')
  commit()
  run()
  expect(await built()).toEqual(['fmt 2\n', 'fmt 2\n'])
}, 60_000)
