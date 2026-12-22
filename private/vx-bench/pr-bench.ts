// The per-PR bench against every rival and the base commit's vx
// (2026-10-12): reports where this checkout's vx is slower than the
// base's or behind a rival. It never fails: the site's numbers do not
// block a PR (2026-11-04).
//
//   bun pr-bench.ts
//
// Both workspaces are the site's own (site-workspace.ts), every runner
// configured as the site configures it, with the tasks' sleeps at
// BENCH_BUILD_MS (perf.vx sets 0). Restore and nothing-changed run on the
// whole of it (1,601 packages, 9,603 tasks): on a 100-package workspace a
// per-task cost the site pays 9,603 times read as noise, and #4892 added
// 17-35 ms to every site run and passed. Cold runs on its first two levels
// (100 packages): the site's cold runs its tasks for two minutes.
//
// Every tool runs in its own copy. vx, the base and Turbo run in
// interleaved pairs, min of each over the quietest pairs (quiet.ts). Nx and
// Vite Task run every case on the cold workspace against vx there
// (SMALL_RIVALS), once, three times when within reach of vx. A held case
// is reported when vx is slower than any rival or uses more CPU than one
// CPU_HELD names, or when vx is slower than the base's vx in more of its
// quiet pairs than chance explains (a sign test, pr-bench-base.ts).
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { vxCompileEntries, vxCompileFlags } from './compile-entries.js'
import {
  baseSlower,
  type BasePair,
  type Best,
  buildBase,
  fetchBase,
  HELD,
  mergedOnto,
  rivalLosses,
  RIVALS,
  sameCore,
  SITE_ARMS,
  undecided,
  type Arm,
  type Match,
  type Rival,
} from './pr-bench-base.js'
import { deleteDist } from './outputs.js'
import { enoughQuiet, machineBusyMs, type Pair, quietest, tracerCpuMs } from './quiet.js'
import { RUN_TASKS, workspace } from './shape.js'
import { generate, gitInit, linkRivals, RUNNER_ENV, rivalRuns } from './site-workspace.js'
import { copyWorkspaces, outputMtimes } from './workspace-copy.js'

/** The pairs of each held arm its figures come from: the quietest. */
const REPS = 7
/** Pairs an arm runs at most, waiting for REPS quiet ones or the base's verdict. */
const MAX_REPS = 40
/** A pair is quiet when other processes kept at most this many cores busy beside it. */
const QUIET_CORES = 0.5
const CONCURRENCY = 10
/** The cold workspace: the site's levels up to this one, which name only each other. */
const COLD_LEVELS = 2
/**
 * The rivals timed on the cold workspace in every case, against vx there:
 * at the site's size their restore and nothing-changed take 20-40 s a run,
 * many times vx's (the site: Nx 12.0 s, Vite Task 10.4 s against vx's
 * 0.58), and filling Nx's cache there took minutes of the check.
 */
const SMALL_RIVALS = ['nx', 'vite-task'] as const
/** Nx or Vite Task within this factor of vx's best runs twice more. */
const REACH = 1.25
/**
 * The commit this checkout is held to (CI: what the PR is merged onto, or
 * main before the push); unset, or all zeros on a branch's first push,
 * times no base.
 */
const BASE = /^0*$/.test(process.env.VX_BENCH_BASE ?? '')
  ? undefined
  : mergedOnto(path.resolve(import.meta.dir, '..', '..'), process.env.VX_BENCH_BASE!)

/**
 * Whether the base's vx times beside this one. A change to the config
 * schema leaves the base unable to read this checkout's configs: its arm
 * is dropped and said so, since the change cannot be timed against it.
 */
let baseOn = BASE !== undefined

type Tool = 'vx' | 'base' | Rival
/** A pair as quiet.ts judges it, with each tool's CPU. */
type CpuPair = Omit<Pair, 'turbo'> & { turbo?: number; cpu: Partial<Record<Tool, number>> }

/** CPU ms every child this process spawned used: with its own and its tracer's, a pair's neighbours are what is left. */
let childCpuMs = 0
function sh(cmd: string[], cwd: string): { ok: boolean; out: string; cpuMs: number } {
  const r = Bun.spawnSync(cmd, { cwd, env: RUNNER_ENV, stdout: 'pipe', stderr: 'pipe' })
  const cpuMs = r.resourceUsage === undefined ? 0 : Number(r.resourceUsage.cpuTime.total) / 1000
  childCpuMs += cpuMs
  return { ok: r.exitCode === 0, out: r.stdout.toString() + r.stderr.toString(), cpuMs }
}
const ownCpuMs = (): number => {
  const u = process.cpuUsage()
  return (u.user + u.system) / 1000 + childCpuMs + tracerCpuMs()
}
function must(cmd: string[], cwd: string): { out: string; cpuMs: number } {
  const r = sh(cmd, cwd)
  if (!r.ok) throw new Error(`${cmd.join(' ')} failed:\n${r.out.slice(-2000)}`)
  return r
}

/** A run nothing times, beside others: a tool's first, which fills its caches. */
async function fill(cmd: string[], cwd: string, label: string): Promise<void> {
  const t0 = Bun.nanoseconds()
  const p = Bun.spawn(cmd, { cwd, env: RUNNER_ENV, stdout: 'pipe', stderr: 'pipe' })
  const [out, err, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ])
  const cpuMs = Number(p.resourceUsage()?.cpuTime.total ?? 0) / 1000
  childCpuMs += cpuMs
  fills.push(
    `${label} ${((Bun.nanoseconds() - t0) / 1e9).toFixed(0)} s (${(cpuMs / 1000).toFixed(0)} s cpu)`,
  )
  if (code !== 0) throw new Error(`${cmd.join(' ')} failed:\n${(out + err).slice(-2000)}`)
}

/** One workspace the bench times, each tool in its own copy. */
interface Bench {
  dirs: Record<Tool, string>
  runs: Record<Tool, string[]>
  clear: (tool: Tool) => Promise<void>
}

const scratch: string[] = []

/** Where the bench's own time went, printed last: most of it is not the timed pairs. */
const phases: string[] = []
/**
 * Each first run, as it ended: with a base, CI took 88 s over them; 4
 * cores here took 41 s without one (2026-11-18).
 */
const fills: string[] = []
let phaseAt = Bun.nanoseconds()
function phase(name: string): void {
  const now = Bun.nanoseconds()
  phases.push(`${name} ${((now - phaseAt) / 1e9).toFixed(0)} s`)
  phaseAt = now
}

/**
 * The site's workspace over `projects`, locked by vx before its commit (as
 * the site does), then copied once per tool: Turbo rewrites every output on
 * a warm hit, so in one shared tree vx's next noop restored all of them.
 * The base locks its own copy: a run's memo is named by the code that wrote it.
 */
async function bench(
  name: string,
  projects: ReturnType<typeof workspace>,
  vx: string,
  baseVx: string | undefined,
  rivals: readonly Rival[],
): Promise<Bench> {
  const ws = await mkdtemp(path.join(os.tmpdir(), `vx-prbench-${name}-`))
  scratch.push(ws)
  await generate(ws, CONCURRENCY, projects)
  await linkRivals(ws)
  must([vx, 'lock'], ws)
  gitInit(ws)
  const tools: Tool[] = baseOn ? ['vx', 'base', ...rivals] : ['vx', ...rivals]
  const dirs = {} as Record<Tool, string>
  for (const tool of tools) {
    dirs[tool] = `${ws}-${tool}`
    scratch.push(dirs[tool])
  }
  await copyWorkspaces(
    ws,
    tools.map((t) => dirs[t]),
  )
  if (baseOn) {
    const locked = sh([baseVx!, 'lock'], dirs.base)
    if (!locked.ok) {
      baseOn = false
      console.log(
        `BASE SKIPPED: the base's vx refuses this checkout's configs, so the change is not timed against it:\n${locked.out.slice(0, 600)}`,
      )
    }
  }
  const vxRun = ['run', ...RUN_TASKS, '--all', '--concurrency', String(CONCURRENCY)]
  const runs = { vx: [vx, ...vxRun], base: [baseVx ?? '', ...vxRun] } as Record<Tool, string[]>
  for (const rival of rivals) runs[rival] = rivalRuns(dirs[rival], CONCURRENCY)[rival].run
  return {
    dirs,
    runs,
    clear: async (tool) => {
      if (tool === 'vx' || tool === 'base') {
        // `.vx/cache`, not `.vx`: the workspace config lives there.
        await rm(path.join(dirs[tool], '.vx', 'cache'), { recursive: true, force: true })
        return
      }
      const { command, paths } = rivalRuns(dirs[tool], CONCURRENCY)[tool].clear
      if (command !== undefined) sh(command, dirs[tool])
      for (const p of paths) await rm(path.join(dirs[tool], p), { recursive: true, force: true })
    },
  }
}

const vx = path.join(os.tmpdir(), `vx-prbench-bin-${process.pid}`)
const baseVx = BASE === undefined ? undefined : `${vx}-base`
try {
  const bin = path.join(import.meta.dir, 'node_modules', '@vzn', 'vx', 'src', 'bin.ts')
  must(
    ['bun', 'build', '--compile', ...vxCompileFlags(), ...vxCompileEntries(bin), '--outfile', vx],
    // The compiler writes its scratch file into its cwd.
    os.tmpdir(),
  )
  const repo = path.resolve(import.meta.dir, '../..')
  if (BASE !== undefined) fetchBase(repo, BASE)
  if (BASE !== undefined && sameCore(repo, BASE)) {
    baseOn = false
    console.log(
      "BASE SAME: core is the base's, byte for byte, so nothing is timed against it; the rivals still are",
    )
  }
  if (baseOn && baseVx !== undefined && BASE !== undefined) {
    buildBase(repo, BASE, baseVx)
  }
  phase('compile')
  const all = workspace()
  // Nothing before the first pair is timed, so it runs side by side: both
  // workspaces, each tool's copy and each tool's first run. In turn they
  // took 107 s of the bench's 250 s, the pairs 70 s (2026-11-18).
  const [small, site] = await Promise.all([
    bench(
      'cold',
      all.filter((p) => p.level <= COLD_LEVELS && p.kind !== 'e2e'),
      vx,
      baseVx,
      RIVALS,
    ),
    bench('site', all, vx, baseVx, ['turbo']),
  ])
  phase('workspaces')
  const benchOf = (arm: Arm): Bench => (SITE_ARMS.includes(arm) ? site : small)
  const paired: readonly Tool[] = baseOn ? ['vx', 'base', 'turbo'] : ['vx', 'turbo']

  const time = async (tool: Tool, arm: Arm, b = benchOf(arm)): Promise<Best> => {
    if (arm === 'cold') await b.clear(tool)
    if (arm !== 'noop') await deleteDist(b.dirs[tool])
    const before =
      (tool === 'vx' || tool === 'base') && arm === 'noop'
        ? JSON.stringify(outputMtimes(b.dirs[tool]))
        : ''
    const t0 = Bun.nanoseconds()
    const { cpuMs } = must(b.runs[tool], b.dirs[tool])
    const ms = (Bun.nanoseconds() - t0) / 1e6
    // A noop that rewrote an output timed a restore, not a noop.
    if (before !== '' && JSON.stringify(outputMtimes(b.dirs[tool])) !== before)
      throw new Error(`${tool} noop rewrote outputs: the arm timed a restore`)
    return { ms, cpuMs }
  }
  // vx and the base, in turn first, then Turbo, back to back, and the cores
  // other processes kept busy over them: the machine's busy time less this
  // process's and its children's. In turn: with vx always first, right
  // behind the last pair's Turbo, a CI-only change read noop 1.24× its own
  // base (#4885).
  const pair = async (arm: Arm, rep: number, withTurbo: boolean): Promise<CpuPair> => {
    const busy0 = machineBusyMs()
    const own0 = ownCpuMs()
    const t0 = Bun.nanoseconds()
    const baseFirst = baseOn && rep % 2 === 1
    const early = baseFirst ? await time('base', arm) : undefined
    const v = await time('vx', arm)
    const base = baseOn ? (early ?? (await time('base', arm))) : undefined
    const turbo = withTurbo ? await time('turbo', arm) : undefined
    const busy1 = machineBusyMs()
    const wall = (Bun.nanoseconds() - t0) / 1e6
    const others =
      busy0 === undefined || busy1 === undefined
        ? 0
        : Math.max(0, busy1 - busy0 - (ownCpuMs() - own0)) / wall
    return {
      vx: v.ms,
      others,
      cpu: {
        vx: v.cpuMs,
        ...(turbo === undefined ? {} : { turbo: turbo.cpuMs }),
        ...(base === undefined ? {} : { base: base.cpuMs }),
      },
      ...(turbo === undefined ? {} : { turbo: turbo.ms }),
      ...(base === undefined ? {} : { base: base.ms }),
    }
  }
  // Fill each tool's caches once: the cold workspace's first cold rep does it
  // there. Nx and Vite Task run only the cold workspace (SMALL_RIVALS).
  await Promise.all([
    ...[...paired, ...SMALL_RIVALS].map((tool) =>
      fill(small.runs[tool], small.dirs[tool], `cold ${tool}`),
    ),
    ...paired.map((tool) => fill(site.runs[tool], site.dirs[tool], `site ${tool}`)),
  ])
  // Each arm reps until REPS of its pairs ran quiet, and on while its quiet
  // pairs lean slower than the base without proving it (MAX_REPS at most).
  // Those later pairs leave Turbo out: its figures come from the quiet
  // pairs already run, and it was a third of a pair's time.
  phase('first runs')
  const pairs = new Map<Arm, CpuPair[]>(HELD.map((a) => [a, []]))
  const quietBase = (arm: Arm): BasePair[] =>
    pairs
      .get(arm)!
      .filter((p) => p.base !== undefined && p.others <= QUIET_CORES)
      .map((p) => ({ vx: p.vx, base: p.base! }))
  const whole = (arm: Arm): CpuPair[] => pairs.get(arm)!.filter((p) => p.turbo !== undefined)
  const settled = (arm: Arm): boolean =>
    whole(arm).length >= REPS && enoughQuiet(whole(arm), REPS, QUIET_CORES)
  for (let rep = 0; rep < MAX_REPS; rep++) {
    const left = HELD.filter((a) => !settled(a) || (baseOn && undecided(quietBase(a))))
    if (left.length === 0) break
    for (const arm of left) pairs.get(arm)!.push(await pair(arm, rep, !settled(arm)))
  }
  phase('pairs')
  const best = new Map<Arm, { vx: Best; base?: Best } & Partial<Record<Rival, Match>>>()
  for (const arm of HELD) {
    const ran = pairs.get(arm)!
    const kept = quietest(whole(arm), REPS)
    const min = (xs: number[]) => Math.min(...xs)
    const of = (tool: 'vx' | 'base' | 'turbo'): Best => ({
      ms: min(kept.map((p) => p[tool]!)),
      cpuMs: min(kept.map((p) => p.cpu[tool]!)),
    })
    const fold = (runs: Best[]): Best => ({
      ms: min(runs.map((r) => r.ms)),
      cpuMs: min(runs.map((r) => r.cpuMs)),
    })
    const vxBest = of('vx')
    const b: { vx: Best; base?: Best } & Partial<Record<Rival, Match>> = {
      vx: vxBest,
      turbo: { vx: vxBest, rival: of('turbo') },
      ...(baseOn ? { base: of('base') } : {}),
    }
    // vx on the cold workspace in this arm, the yardstick of the rivals timed there.
    const vxSmall =
      benchOf(arm) === small
        ? vxBest
        : fold([
            await time('vx', arm, small),
            await time('vx', arm, small),
            await time('vx', arm, small),
          ])
    for (const rival of SMALL_RIVALS) {
      const runs = [await time(rival, arm, small)]
      const near = (r: Best) => r.ms < vxSmall.ms * REACH || r.cpuMs < vxSmall.cpuMs * REACH
      if (near(runs[0]!)) runs.push(await time(rival, arm, small), await time(rival, arm, small))
      b[rival] = { vx: vxSmall, rival: fold(runs) }
    }
    best.set(arm, b)
    const others = Math.max(...kept.map((p) => p.others))
    const vsBase = quietBase(arm)
    console.log(
      `${arm}: ${ran.length} pairs, the ${kept.length} quietest with ≤ ${others.toFixed(2)} cores busy beside them` +
        (!baseOn
          ? ''
          : `; vx slower than the base in ${vsBase.filter((p) => p.vx > p.base).length} of ${vsBase.length} quiet pairs`),
    )
    if (others > QUIET_CORES)
      console.log(
        `BUSY ${arm}: no ${REPS} pairs ran quiet; held anyway, so a fail may be the neighbours`,
      )
  }

  phase('rivals')
  console.log(`bench time: ${phases.join(', ')}`)
  console.log(`first runs: ${fills.join(', ')}`)
  const tools: readonly Tool[] = baseOn ? ['vx', 'base', ...RIVALS] : ['vx', ...RIVALS]
  console.log(`case      ${tools.map((t) => t.padStart(18)).join('')}   (wall ms / CPU ms)`)
  for (const arm of HELD) {
    const b = best.get(arm)!
    const at = (t: Tool): Best | undefined =>
      t === 'vx' ? b.vx : t === 'base' ? b.base : b[t]?.rival
    const cell = (t: Tool) => {
      const x = at(t)
      return (x === undefined ? '-' : `${x.ms.toFixed(0)} / ${x.cpuMs.toFixed(0)}`).padStart(18)
    }
    const small = SMALL_RIVALS.map((r) => b[r]!.vx).find((x) => x !== b.vx)
    console.log(
      `${arm.padEnd(9)} ${tools.map(cell).join('')}` +
        (small === undefined
          ? ''
          : `   (vx on the cold workspace: ${small.ms.toFixed(0)} / ${small.cpuMs.toFixed(0)})`),
    )
  }
  for (const l of rivalLosses(Object.fromEntries(best), HELD)) console.log(`BEHIND ${l}`)
  const slower = baseSlower(Object.fromEntries(HELD.map((arm) => [arm, quietBase(arm)])), HELD)
  for (const f of slower) console.log(`SLOWER ${f}`)
} finally {
  if (!process.env.KEEP) {
    await Promise.all(scratch.map((dir) => rm(dir, { recursive: true, force: true })))
    await rm(vx, { force: true })
    if (baseVx !== undefined) await rm(baseVx, { force: true })
  } else console.log(scratch.join('\n'))
}
