// ci.yml is one distributed run for every platform (2026-10-23:
// "merge all 3 workflows into 1 dte"): a task bound to one platform runs
// on a worker of it, with no `changes` job skipping the run.
//
// `.unsafe`: the workflows live at the repo root, which a sandboxed project
// task may not read.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'bun:test'
import type { WorkspaceConfig } from '../src/config.js'

const dir = path.resolve(import.meta.dir, '..', '..', '..', '.github', 'workflows')

interface Step {
  id?: string
  name?: string
  uses?: string
  run?: string
  if?: string
  env?: Record<string, string>
  with?: Record<string, unknown>
  'timeout-minutes'?: number
  'continue-on-error'?: boolean
}
interface Job {
  name?: string
  environment?: string
  if?: string
  needs?: string | string[]
  'runs-on'?: string
  permissions?: Record<string, string>
  env?: Record<string, string>
  strategy?: Record<string, unknown>
  steps?: Step[]
}
interface Workflow {
  on?: Record<string, unknown>
  true?: Record<string, unknown>
  concurrency?: Record<string, string | boolean>
  jobs: Record<string, Job>
}
const read = (file: string): Workflow =>
  Bun.YAML.parse(readFileSync(path.join(dir, file), 'utf8')) as Workflow
const doc = read('ci.yml')
// What each job's `vx pipeline <name>` runs. A path the type-checker does
// not follow: every package's oxlint sees this file, from where the root
// lies elsewhere.
const workspaceFile = path.join(dir, '..', '..', '.vx', 'workspace.ts')
const pipelines = ((await import(workspaceFile)) as { default: WorkspaceConfig }).default.pipelines!
const worker = read('vx-worker.yml').jobs['worker']!
const bench = read('bench.yml').jobs['bench']!
/** The sandbox install's own action (M 2026-12-20: "create an action other can use as well"). */
const action = Bun.YAML.parse(
  readFileSync(path.join(dir, '..', '..', 'packages', 'vx-sandbox', 'action.yml'), 'utf8'),
) as { runs: { steps: Step[] } }
const SANDBOX = './packages/vx-sandbox'
const checkout = (j: Job | undefined): Step | undefined =>
  j?.steps?.find((s) => String(s.uses).startsWith('actions/checkout@'))

describe('ci.yml', () => {
  // The run only plans and dispatches: Linux x64, so every macOS and arm
  // runner is a worker's. Perf runs beside it on a runner of its own, and
  // it waits for none: no build depends on one. The site's bench is
  // bench.yml (2026-11-06): here it held main's run open ~35 min.
  it('is one run, and Perf beside it', () => {
    // The benchmarks' machine: a kept runner when BENCH_RUNNER names one.
    const bench = "${{ vars.BENCH_RUNNER || 'ubuntu-latest' }}"
    const top =
      "github.event.action != 'closed' && github.event.pull_request.stack.position == github.event.pull_request.stack.size"
    expect(
      Object.entries(doc.jobs).map(([id, j]) => [id, j.name, j['runs-on'], j.if, j.needs]),
    ).toEqual([
      ['linux', 'VX DTE', 'ubuntu-latest', top, undefined],
      ['perf', 'Perf', bench, top, undefined],
    ])
  })

  // A DTE worker is packed for the run's wall time, so a benchmark there
  // timed its neighbours (2026-10-24): it runs where no relay is set,
  // in pipelines of its own that the run's do not name.
  it('runs the benchmarks off the DTE run', () => {
    const perf = doc.jobs['perf']!
    expect(JSON.stringify(perf)).not.toContain('VX_DTE')
    // The bench fetches the base itself (pr-bench-base.ts fetchBase): the job only names it.
    expect(perf.env?.['VX_BENCH_BASE']).toBe(
      '${{ github.event.pull_request.base.sha || github.event.before }}',
    )
    expect(perf.steps!.some((s) => /git fetch/.test(s.run ?? ''))).toBe(false)
    expect(perf.steps?.at(-1)?.run).toBe(
      "bun packages/vx/src/bin.ts pipeline ${{ github.event_name == 'pull_request' && 'perf-pr' || 'perf' }}",
    )
    expect(pipelines['perf-pr']).toEqual({ tasks: ['perf'], affected: true })
    expect(pipelines['perf']).toEqual({ tasks: ['perf'] })
    for (const name of ['pr', 'queue', 'main']) expect(pipelines[name]!.tasks).not.toContain('perf')
  })

  // Our workspace is the example (M, 2026-11-22): a pipeline names groups
  // only (`test`), never a `{group}.{technology}` task, which its group
  // runs.
  it('names only groups in every pipeline', () => {
    for (const p of Object.values(pipelines))
      expect(p.tasks.filter((t) => t.includes('.') || t.includes('#'))).toEqual([])
  })

  // A merged PR's run held its workers' runners until it ended, and the next
  // main run's workers queued 108-184 s behind them (2026-10-23).
  it('cancels a PR’s run, and so its workers, once the PR closes', () => {
    const on = (doc.on ?? doc.true)!
    expect(on['pull_request']).toEqual({ types: ['opened', 'synchronize', 'reopened', 'closed'] })
    expect(doc.concurrency).toEqual({
      group: '${{ github.workflow }}-${{ github.event.pull_request.number || github.ref }}',
      'cancel-in-progress': "${{ github.event_name == 'pull_request' }}",
      queue: "${{ github.event_name == 'pull_request' && 'single' || 'max' }}",
    })
    expect(doc.jobs['linux']!.if).toStartWith("github.event.action != 'closed' && ")
  })

  // The run fetches a merge-base itself when it needs one (--affected,
  // reachMergeBase), so the checkout is one commit.
  it('checks the run out at one commit: the run fetches its merge-base', () => {
    expect(checkout(doc.jobs['linux'])?.with).toEqual({ 'persist-credentials': false })
  })

  // The run's report is the job summary; github() posts no check run
  // (2026-10-25), so no job grants checks: write. The run reads them: the
  // relay's Preview is named by its Workers Builds check.
  it('grants no checks: write: the report is the job summary', () => {
    expect(
      Object.entries(doc.jobs).flatMap(([id, j]) =>
        j.permissions?.['checks'] === undefined ? [] : [[id, j.permissions['checks']]],
      ),
    ).toEqual([['linux', 'read']])
  })

  // A PR that changes the relay runs on its own relay code, Workers Builds'
  // Preview of its commit; the rest keep the deployed one
  // (2026-10-25). Before the run, on a PR only.
  it('points a PR’s run at the relay Preview, and main’s at its deploy, before it runs', () => {
    const steps = doc.jobs['linux']!.steps!
    const at = steps.findIndex(
      (s) => s.run === 'bun private/vx-servers/worker-url.ts private/vx-dte-service VX_DTE_RELAY',
    )
    expect(steps[at]?.if).toBe(
      "github.event_name == 'pull_request' || github.ref == 'refs/heads/main'",
    )
    const run = steps.find((s) => s.run?.includes('bin.ts pipeline ') === true)!
    expect(at).toBeLessThan(steps.indexOf(run))
    expect(steps[at]?.id).toBe('relay')
    const cache = steps.findIndex(
      (s) => s.run === 'bun private/vx-servers/worker-url.ts private/vx-cache-service VX_CACHE_URL',
    )
    expect(steps[cache]?.if).toBe(steps[at]?.if)
    expect(cache).toBeLessThan(steps.indexOf(run))
    expect(steps[cache]?.id).toBe('cache')
    expect(run.env).toEqual({
      VX_DTE_RELAY: '${{ steps.relay.outputs.url }}',
      VX_CACHE_URL: '${{ steps.cache.outputs.url || env.VX_CACHE_URL }}',
    })
  })

  // Nothing runs on a distributed run's orchestrator (2026-10-22):
  // each platform's checks are tasks a worker of it runs, on main. The
  // platform's test files run on a PR too: a Mac-only test merged green
  // and turned main red (#4293).
  it('runs every platform’s checks as tasks of the run, its tests on a PR too', () => {
    const steps = doc.jobs['linux']!.steps!
    expect(steps.filter((s) => /sandbox-canary\.ts|--cache-policy/.test(s.run ?? ''))).toEqual([])
    for (const name of ['pr', 'queue', 'main'])
      expect(pipelines[name]!.tasks).toEqual(expect.arrayContaining(['test', 'check', 'compile']))
    expect(pipelines['main']!.tasks).toContain('main')
    const core = readFileSync(path.join(dir, '../../packages/vx/vx.config.ts'), 'utf8')
    expect(core).toContain("dependsOn: ['canary', 'deploy']")
    expect(core).toContain("...shards('test.bun.platform', PLATFORM_SHARD_COUNT")
    for (const task of [
      'canary.sandbox.leaks',
      'canary.sandbox.cold-build',
      'canary.bun.darwin-arm64',
    ])
      expect(core).toContain(`'${task}':`)
  })

  // Every sandboxed task runs on a worker, which enforces it there.
  it('installs no sandbox runtime on the run', () => {
    expect(doc.jobs['linux']!.steps!.some((s) => s.run?.includes(' setup ') === true)).toBe(false)
  })

  // Main's run deploys the site, a task of the run (2026-10-24), with
  // the newest numbers Bench measured on main, fetched by the task itself
  // (2026-11-06): the committed copy is older than the live one
  // (2026-11-01), and the deploy never waits on the bench.
  it('deploys the site on a push to main, from the run', () => {
    const run = doc.jobs['linux']!
    expect(run.environment).toBe("${{ github.event_name == 'push' && 'github-pages' || '' }}")
    expect([run.permissions?.['pages'], run.permissions?.['actions']]).toEqual(['write', 'write'])
    const hand = run.steps!.find((s) => s.name === 'Hand the Pages token to the run')!
    expect(hand.if).toBe("github.event_name == 'push' && github.ref == 'refs/heads/main'")
    expect(hand.with?.['script']).toContain("core.exportVariable('ACTIONS_RUNTIME_TOKEN'")
    const names = run.steps!.map((s) => s.name)
    expect(names.indexOf('Hand the Pages token to the run')).toBeLessThan(
      names.indexOf('vx pipeline'),
    )
    expect(pipelines['main']!.tasks).toContain('main')
    const docs = readFileSync(path.join(dir, '../../private/vx-docs/vx.config.ts'), 'utf8')
    expect(docs).toContain("main: {\n      dependsOn: ['deploy'],")
    expect(docs).toContain('${ASTRO_BUILD} --outDir dist-live`')
    expect(docs).toContain("dependsOn: ['lint', 'build', 'test', 'deploy.pages.build']")
    expect(docs).toContain("command: 'bun scripts/deploy-pages.ts dist-live'")
    expect(run.steps!.some((s) => /deploy-pages|upload-pages-artifact/.test(s.uses ?? ''))).toBe(
      false,
    )
  })

  // One deploy path: the run's.
  it('has no other workflow deploying the site', () => {
    expect(existsSync(path.join(dir, 'site.yml'))).toBe(false)
  })

  // A run is what a developer would write (2026-10-23: "super
  // simple"); vx names the run, sizes, starts and cancels its workers.
  it('is checkout, Bun, install, lock check and vx pipeline, nothing else', () => {
    const job = doc.jobs['linux']!
    const run = job.steps!.find((s) => s.run?.includes('bin.ts pipeline '))!.run!
    // The lock check is in the run (2026-10-23: "lock is the most
    // critical step on CI to run").
    expect(
      job.steps!.filter((s) => s.if === undefined).map((s) => s.uses?.split('@')[0] ?? s.run),
    ).toEqual([
      'actions/checkout',
      'oven-sh/setup-bun',
      'bun install --frozen-lockfile',
      'bun packages/vx/src/bin.ts lock --check',
      run,
    ])
    // The pipelines name the relay (M, 2026-11-22: DTE through a pipeline's env).
    expect(job.env?.['VX_DTE_RELAY']).toBeUndefined()
    for (const name of ['pr', 'queue', 'main'])
      expect(pipelines[name]!.env?.['VX_DTE_RELAY']).toMatch(/^https:\/\//)
    for (const name of ['perf-pr', 'perf']) expect(pipelines[name]!.env).toBeUndefined()
  })

  // The remote cache serves every hit (2026-10-23: "we dont need
  // to carry any vx cache anymore"), and Bun's packages restored took as
  // long as a cold install (4-9 s against about 5 s, main 68b851d): only
  // the sandbox runtime of a worker and the benchmark jobs is kept.
  it('carries no vx cache between runs', () => {
    const cachedBy = (steps: Step[]) =>
      steps.filter((s) => s.uses?.startsWith('actions/cache')).map((s) => s.with?.['path'])
    const jobs = [...Object.values(doc.jobs), bench]
    expect(jobs.flatMap((j) => cachedBy(j.steps!))).toEqual([])
    const debs = ['~/.cache/vx/setup-debs', '~/.cache/vx/setup-debs']
    expect(cachedBy(action.runs.steps)).toEqual(debs)
    expect(cachedBy(worker.steps!)).toEqual(debs)
  })

  // Spotlight indexed what a Mac worker's tasks wrote: a fixed test
  // workload ran 27.6 s with it, 23.3 s without (2026-10-24). Our
  // workflow's concern, not vx's (2026-10-24).
  it('turns Spotlight off on a Mac worker, first and in the background', () => {
    const first = worker.steps![0]!
    expect([first.if, first.run]).toEqual([
      "runner.os == 'macOS'",
      '(sudo mdutil -a -i off && sudo mdutil -a -d) >/dev/null 2>&1 &',
    ])
  })

  // Saved under `vx-setup-debs-<RUNNER_OS>-<RUNNER_ARCH>-<distro>-<image>`: a
  // key led by the image matched no restore (2026-10-23), and a self-hosted
  // runner has no image, so its distro's packages must not reach another.
  // The worker keys as the action does.
  it('restores the setup packages by the prefix it saves them under', () => {
    for (const steps of [action.runs.steps, worker.steps!]) {
      const restore = steps.find((s) => s.uses?.startsWith('actions/cache/restore'))!
      expect(restore.with?.['restore-keys']).toBe('${{ steps.debs.outputs.prefix }}')
      expect(steps.find((s) => s.id === 'debs')?.run).toBe(
        [
          'distro=$(. /etc/os-release && echo "$ID$VERSION_ID")',
          'echo "prefix=vx-setup-debs-$RUNNER_OS-$RUNNER_ARCH-$distro-" >> "$GITHUB_OUTPUT"',
          'echo "key=vx-setup-debs-$RUNNER_OS-$RUNNER_ARCH-$distro-$ImageOS-$ImageVersion" >> "$GITHUB_OUTPUT"',
          '',
        ].join('\n'),
      )
    }
  })

  // release-notes.yml was a workflow of its own for one task.
  it('syncs the release notes as a task of the Linux run, on a push', () => {
    const job = doc.jobs['linux']!
    expect(pipelines['main']!.tasks).toContain('main')
    expect(pipelines['queue']!.tasks).not.toContain('main')
    expect([job.env?.['GH_TOKEN'], job.permissions?.['contents']]).toEqual([
      '${{ github.token }}',
      'write',
    ])
  })

  // A PR runs what its diff affects (2026-10-23: "PR should run on
  // affected and DTE"); main runs everything, which seeds the cache.
  // Each event names its pipeline (M, 2026-11-22).
  it('runs a PR affected, main all', () => {
    const run = doc.jobs['linux']!.steps!.find((s) => s.run?.includes('bin.ts pipeline '))!.run!
    expect(run).toBe(
      "bun packages/vx/src/bin.ts pipeline ${{ github.event_name == 'push' && 'main' || github.event_name == 'pull_request' && 'pr' || 'queue' }}",
    )
    expect([
      pipelines['pr']!.affected,
      pipelines['queue']!.affected,
      pipelines['main']!.affected,
    ]).toEqual([true, undefined, undefined])
  })

  it('filters no trigger by path', () => {
    expect(JSON.stringify(doc.on ?? doc.true)).not.toMatch(/paths/)
  })

  it('cancels a superseded run on a pull request only; main queues every push', () => {
    expect(doc.concurrency).toEqual({
      group: '${{ github.workflow }}-${{ github.event.pull_request.number || github.ref }}',
      'cancel-in-progress': "${{ github.event_name == 'pull_request' }}",
      queue: "${{ github.event_name == 'pull_request' && 'single' || 'max' }}",
    })
  })
})

describe('bench.yml', () => {
  // The site's head-to-head rows are timed on a machine of their own, one
  // runner at a time, so a benchmark never runs under DTE (2026-10-29).
  it('measures the site benchmark off the DTE run, one runner at a time', () => {
    expect(JSON.stringify(bench)).not.toContain('VX_DTE')
    expect(bench['runs-on']).toBe("${{ vars.BENCH_RUNNER || 'ubuntu-latest' }}")
    expect(bench.steps?.find((s) => s.name === 'vx run bench')?.run).toBe(
      'bun packages/vx/src/bin.ts run @vzn/vx-docs#bench --concurrency 1 --force',
    )
    expect(bench.steps?.at(-1)?.with).toEqual({
      name: 'bench-data',
      path: 'private/vx-docs/measured/bench.json',
    })
  })

  // Main's run no longer waits on it, and a push that lands while it
  // measures is measured next, never halfway through.
  it('measures each main push in its own workflow, one at a time', () => {
    const doc = read('bench.yml')
    expect(Object.keys((doc.on ?? doc.true)!)).toEqual(['push', 'workflow_dispatch'])
    expect(doc.concurrency).toEqual({ group: 'bench', 'cancel-in-progress': false })
    expect(bench.environment).toBeUndefined()
    expect(bench.permissions?.['pages']).toBeUndefined()
  })
})

describe('vx-worker.yml', () => {
  // The worker is one command (2026-11-20): leaving a run that is over,
  // the run's variables, cleanup are `vx dte worker`'s, never a step's.
  it('holds no worker logic of its own', () => {
    expect(doc.jobs['linux']!.steps!.some((s) => s.if === 'cancelled()')).toBe(false)
    const dispatch = read('vx-worker.yml').on!['workflow_dispatch'] as { inputs: object }
    expect(Object.keys(dispatch.inputs)).toEqual(['run', 'relay', 'sha', 'size', 'workers', 'env'])
    expect(worker.env).toEqual({
      VX_DTE_WORKER: '${{ matrix.worker }}',
      GITHUB_TOKEN: '${{ github.token }}',
    })
  })

  it('runs each size on its runner', () => {
    expect(worker['runs-on']).toBe(
      `\${{ fromJSON('{"hosted.small":"ubuntu-latest","hosted.arm":"ubuntu-24.04-arm","hosted.mac":"macos-latest"}')[inputs.size] }}`,
    )
  })

  // The laws that read history fetch it on the worker that runs them
  // (tests/helpers/history.ts): a full clone was 5-7 s of each warm-up.
  it('checks out one commit', () => {
    expect(checkout(worker)?.with).toEqual({
      ref: '${{ inputs.sha }}',
      'persist-credentials': false,
    })
  })

  // A worker saving to the home store while a shard runs failed the shard's home
  // guard (2026-10-22): the worker keeps its store out of home.
  it("keeps the worker's store out of home", () => {
    // `runner` is a step's context, not a job's: a job env naming it is a
    // workflow GitHub refuses to dispatch.
    const step = worker.steps?.find((s) => s.run?.includes('dte worker') === true)
    expect(step?.env?.['VX_CACHE_DIR']).toBe('${{ runner.temp }}/vx-cache')
  })

  // setup installs the restored debs with `dpkg -i`, which checks no
  // signature, and a restore takes the newest key of the prefix. A worker
  // runs the code of whatever sha it was handed, so only main's own code
  // may save what every later worker installs as root.
  it('saves the setup packages only from main at main', () => {
    expect(worker.steps!.some((s) => s.uses === SANDBOX)).toBe(false)
    const save = worker.steps!.find((s) => s.uses?.startsWith('actions/cache/save'))!
    expect(save.if).toBe(
      "runner.os == 'Linux' && steps.restore.outputs.cache-hit != 'true' && github.ref == 'refs/heads/main' && inputs.sha == github.sha",
    )
  })

  // `auto` saves on the default branch; a scheduled run's event names no
  // repository, and runs there.
  it("the action's `auto` saves only on the default branch", () => {
    const save = action.runs.steps.find((s) => s.uses?.startsWith('actions/cache/save'))!
    expect(save.if?.replace(/\s+/g, ' ').trim()).toBe(
      "runner.os == 'Linux' && steps.restore.outputs.cache-hit != 'true' && (inputs.save == 'true' || (inputs.save == 'auto' && (github.event_name == 'schedule' || github.ref == format('refs/heads/{0}', github.event.repository.default_branch))))",
    )
  })

  // The worker is what a developer would write (2026-10-23: "why vx
  // runner runs twice?"): the runtime set up by the sandbox package before the
  // worker starts (owner: "vx setup github", "we should do before"; now `@vzn/vx-sandbox install`), its
  // packages kept per runner image, and no mount of its own.
  it('is Spotlight off, the package database read ahead, checkout, Bun, install, the sandbox runtime and the worker', () => {
    expect(worker.steps!.map((s) => s.uses?.split('@')[0] ?? s.run)).toEqual([
      '(sudo mdutil -a -i off && sudo mdutil -a -d) >/dev/null 2>&1 &',
      'cat /var/lib/dpkg/status /var/lib/dpkg/info/*.list >/dev/null 2>&1 &',
      'actions/checkout',
      'oven-sh/setup-bun',
      'bun install --frozen-lockfile',
      'bun install --frozen-lockfile',
      'distro=$(. /etc/os-release && echo "$ID$VERSION_ID")\necho "prefix=vx-setup-debs-$RUNNER_OS-$RUNNER_ARCH-$distro-" >> "$GITHUB_OUTPUT"\necho "key=vx-setup-debs-$RUNNER_OS-$RUNNER_ARCH-$distro-$ImageOS-$ImageVersion" >> "$GITHUB_OUTPUT"\n',
      'actions/cache/restore',
      'bun packages/vx-sandbox/src/bin.mjs install --debs ~/.cache/vx/setup-debs',
      'actions/cache/save',
      'bun packages/vx/src/bin.ts dte worker',
    ])
  })

  // Of 210 worker installs (2026-10-28, 00:00-12:00 UTC) the median took
  // 4 s, p90 9 s, the slowest that finished on its own 49 s; three
  // printed nothing past `bun install v1.4.4` for 159, 233 and 322 s, two
  // of them until the run ended and cancelled them. A stalled fetch, so a
  // bound and a second try, not a longer wait: the arm worker is the
  // run's only one, and its 322 s held the arm64 binary behind it.
  it('bounds the install and tries it once more after a stall', () => {
    const steps = worker.steps!.filter((s) => s.run === 'bun install --frozen-lockfile')
    expect(steps.map((s) => [s.id, s['timeout-minutes'], s['continue-on-error'], s.if])).toEqual([
      ['install', 2, true, undefined],
      [undefined, 3, undefined, "steps.install.outcome != 'success'"],
    ])
  })
})

// `${{ steps.outputs.url }}` names no step, so GitHub reads it as empty
// and the `||` fallback wins without a word: a PR changing the cache
// server then ran against the deployed one, whose older protocol refused
// it (#5036 dropped `.cache`, found on #5051).
describe('real-repos.yml', () => {
  const doc = read('real-repos.yml')
  const job = doc.jobs['real-repos']!
  // Clones and timed arms on the benchmark machine, never under DTE or on
  // a PR, one run at a time; the rows leave as an artifact, as bench.yml's.
  it('runs the real-repo bench weekly or dispatched, off the DTE run, one at a time', () => {
    expect(Object.keys((doc.on ?? doc.true)!)).toEqual(['schedule', 'workflow_dispatch'])
    expect(doc.concurrency).toEqual({ group: 'real-repos', 'cancel-in-progress': false })
    expect(JSON.stringify(job)).not.toContain('VX_DTE')
    expect(job['runs-on']).toBe("${{ vars.BENCH_RUNNER || 'ubuntu-latest' }}")
    expect(job.permissions).toEqual({ contents: 'read' })
    expect(job.steps?.find((s) => s.name === 'vx run bench.real')?.run).toBe(
      'bun packages/vx/src/bin.ts run @vzn/vx-bench#bench.real --concurrency 1 -- --only ${{ matrix.repo }}',
    )
    expect(job.steps?.at(-1)?.if).toBe('always()')
    expect(job.steps?.at(-1)?.with).toEqual({
      name: 'real-repos-${{ matrix.repo }}',
      path: 'private/vx-bench/real-repos.json',
    })
    expect(doc.jobs['merge']!.steps?.at(-1)?.with).toEqual({
      name: 'real-repos',
      path: 'private/vx-bench/real-repos.json',
    })
  })

  // One job for all of them hit its limit every week for a month: medusa
  // alone takes an hour, and four repos were never reached (2026-12-22).
  it('gives every repo of the bench a job of its own', () => {
    const repos = readFileSync(path.join(dir, '../../private/vx-bench/real/repos.ts'), 'utf8')
    expect(job.strategy).toEqual({
      'fail-fast': false,
      matrix: { repo: [...repos.matchAll(/^ {4}name: '([\w-]+)'/gm)].map((m) => m[1]!) },
    })
  })
})

// Weekly, against the rivals' latest releases, never pinned (2026-11-21);
// the rival sweep dispatches it when it ends. The results leave as an
// artifact main's deploy reads (live-conformance.ts), by this name.
describe('conformance.yml', () => {
  const doc = read('conformance.yml')
  const job = doc.jobs['conformance']!
  const merge = doc.jobs['merge']!
  it('runs the conformance task weekly or dispatched, off the DTE run, one run per ref', () => {
    expect(Object.keys((doc.on ?? doc.true)!)).toEqual(['schedule', 'workflow_dispatch'])
    expect(doc.concurrency).toEqual({
      group: 'conformance-${{ github.ref }}',
      'cancel-in-progress': false,
    })
    expect(JSON.stringify(doc.jobs)).not.toContain('VX_DTE')
    expect(job.permissions).toEqual({ contents: 'read' })
    expect(merge.permissions).toEqual({ contents: 'read' })
  })

  // Sharded (2026-11-22): each tool's cases dealt to as many jobs as keep a
  // share near 90 s (plan), then one merge.
  it('runs every tool on every share of the cases, and merges them all', () => {
    const plan = doc.jobs['plan']!.steps![0]!.run!
    const dir = mkdtempSync(path.join(os.tmpdir(), 'plan-'))
    const out = path.join(dir, 'out')
    const r = Bun.spawnSync(['bash', '-c', plan], { env: { ...process.env, GITHUB_OUTPUT: out } })
    const text = readFileSync(out, 'utf8')
    rmSync(dir, { recursive: true, force: true })
    expect(r.exitCode).toBe(0)
    const { include } = JSON.parse(text.replace(/^matrix=/, '')) as {
      include: { tool: string; shard: string }[]
    }
    expect([...new Set(include.map((m) => m.tool))]).toEqual([
      'vx',
      'turbo',
      'nx',
      'vite-task',
      'nix',
      'moon',
    ])
    for (const tool of new Set(include.map((m) => m.tool))) {
      const shards = include.filter((m) => m.tool === tool).map((m) => m.shard)
      expect(shards).toEqual(shards.map((_, i) => `${i + 1}/${shards.length}`))
    }
    expect((job as { strategy?: { matrix?: unknown } }).strategy?.matrix).toBe(
      '${{ fromJSON(needs.plan.outputs.matrix) }}',
    )
    expect(job.steps?.find((s) => s.name === 'vx run conformance')?.run).toBe(
      "bun packages/vx/src/bin.ts run @vzn/vx-conformance#conformance.cases -- --tool ${{ matrix.tool }} --shard ${{ matrix.shard }} --out shard.json ${{ matrix.tool == 'vx' && '--verbose' || '' }}",
    )
    expect((merge as { needs?: unknown }).needs).toBe('conformance')
    expect((merge as { if?: unknown }).if).toBe('always()')
    expect(merge.steps?.find((s) => s.name === 'vx run conformance.cases.merge')?.run).toBe(
      'bun packages/vx/src/bin.ts run @vzn/vx-conformance#conformance.cases.merge',
    )
  })

  // live-conformance.ts reads the run's results by this name.
  it('uploads the merged results as conformance-data', () => {
    expect(merge.steps?.at(-1)?.if).toBe('always()')
    expect(merge.steps?.at(-1)?.with).toEqual({
      name: 'conformance-data',
      path: 'private/vx-conformance/conformance.json',
    })
  })
})

describe('every `steps.<id>` a workflow reads names a step of its job', () => {
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.yml'))) {
    it(file, () => {
      const wrong: string[] = []
      for (const [name, job] of Object.entries(read(file).jobs)) {
        const ids = new Set((job.steps ?? []).flatMap((s) => (s.id === undefined ? [] : [s.id])))
        for (const [, id] of JSON.stringify(job).matchAll(/\bsteps\.([A-Za-z_][\w-]*)/g)) {
          if (!ids.has(id!)) wrong.push(`${name}: steps.${id}`)
        }
      }
      expect(wrong).toEqual([])
    })
  }
})
