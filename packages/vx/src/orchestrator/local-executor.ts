// Core's own local executor: spawn the task's command here, in this process.
// Not a plugin — "run it on this machine" is not a capability someone else
// supplies differently, it is what running MEANS when no plugin claims the
// task, so it sits at the TAIL of every executor list. An executor plugin
// places work ELSEWHERE; its absence is "here".
import path from 'node:path'
import { runCommand, signalExitCode, stopSignal, type TaskExecutor } from '../exec/index.js'
import { runSandboxed } from '../sandbox/index.js'
import { braceAlternatives, literalPath } from '../util/index.js'

const locals = new WeakSet<TaskExecutor>()

/**
 * The release binary starts with JSC's tier-up thresholds scaled up
 * (`--compile-jit-policy=16`, vx.config.ts): run-once startup code stays in
 * the interpreter instead of paying for compiles it never uses. The first
 * spawn ends startup, and a run that executes tasks gets the normal policy
 * back: kept scaled, a 1,000-project `--force` run lost 13 % of its wall time,
 * and reset here it ties (2026-12-02, min of 4-25 interleaved).
 */
let startup = true

/**
 * Whether `executor` is core's own. By identity: a plugin may name its
 * executor 'local', and core bounds a plugin's `execute` after an abort,
 * which the local one (it SIGKILLs its own group) never needs.
 */
export function isLocalExecutor(executor: TaskExecutor): boolean {
  return locals.has(executor)
}

/** The local executor. Accepts every task. */
export function localExecutor(): TaskExecutor {
  const executor: TaskExecutor = {
    name: 'local',
    async execute(req) {
      if (startup) {
        startup = false
        // Below the floor (1.4.5) a Bun may lack it; vx only warns there.
        if (typeof Bun.unsafe.setJITPolicy === 'function') Bun.unsafe.setJITPolicy(1)
      }
      if (req.sandbox === undefined && req.beforeSpawn !== undefined) await req.beforeSpawn()
      // A stop that landed before the spawn (during the output clean, the
      // request's build) leaves nothing to kill yet: a command spawned now
      // runs after the teardown swept the run's children, and held the run
      // to the signal's bound.
      if (req.signal?.aborted === true) {
        const signal = stopSignal(req.signal.reason)
        const exitCode = signalExitCode(signal)
        return { exitCode, durationMs: 0, stdout: '', stderr: '', signal, violations: [] }
      }
      const common = {
        command: req.command,
        cwd: req.cwd,
        env: req.env,
        forwardArgs: req.forwardArgs,
        onStdout: req.onStdout,
        onStderr: req.onStderr,
        capture: req.capture,
        ...(req.liveChildren !== undefined ? { liveChildren: req.liveChildren } : {}),
        ...(req.onSpawn !== undefined ? { onSpawn: req.onSpawn } : {}),
        ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
        ...(req.signal !== undefined ? { signal: req.signal } : {}),
      }
      if (req.sandbox === undefined) {
        const res = await runCommand(req.terminal === true ? { ...common, terminal: true } : common)
        return { ...res, violations: [] }
      }
      return runSandboxed({
        ...common,
        ...(req.beforeSpawn !== undefined ? { beforeSpawn: req.beforeSpawn } : {}),
        envDefine: req.envDefine,
        baseAllowRead: req.sandbox.baseAllowRead,
        baseDenyRead: req.sandbox.baseDenyRead,
        reportWithin: req.sandbox.reportWithin,
        reportLinked: req.sandbox.reportLinked,
        config: req.sandbox.config,
        ...(req.sandbox.keyRoot !== undefined ? { keyRoot: req.sandbox.keyRoot } : {}),
        ...(req.sandbox.keyNested !== undefined ? { keyNested: req.sandbox.keyNested } : {}),
        ownedOutputs: [
          ...ownedOutputDirs(req.cwd, req.outputs.files),
          ...ownedOutputDirs(req.workspaceRoot, req.outputs.workspaceFiles),
        ],
        ...(req.outputs.shared === true ? { sharedOutputs: true as const } : {}),
        ...(req.sandbox.committedOutputs !== undefined
          ? { committedOutputs: req.sandbox.committedOutputs }
          : {}),
        ...(req.sandbox.outputOwners !== undefined
          ? { outputOwners: req.sandbox.outputOwners }
          : {}),
        ...(req.sandbox.dependencyMade !== undefined
          ? { dependencyMade: req.sandbox.dependencyMade }
          : {}),
        ...(req.inputs !== undefined ? { keyedFiles: req.inputs.files } : {}),
        ...(req.sandbox.inputFiles !== undefined ? { inputFiles: req.sandbox.inputFiles } : {}),
        ...(req.sandbox.unkeyedReads !== undefined
          ? { unkeyedReads: req.sandbox.unkeyedReads }
          : {}),
        ...(req.sandbox.unkeyedClaims !== undefined
          ? { unkeyedClaims: req.sandbox.unkeyedClaims }
          : {}),
        ...(req.sandbox.uncoveredReads !== undefined
          ? { uncoveredReads: req.sandbox.uncoveredReads }
          : {}),
        upstreamOutputs: [
          ...(req.sandbox.dependencyReads ?? []),
          ...(req.sandbox.dependencyReported ?? []),
        ],
      })
    },
  }
  locals.add(executor)
  return executor
}

/** The directories an output claims whole (`dist`, `dist/`, `dist/**` or `dist/**` then `/*`), absolute. */
function ownedOutputDirs(cwd: string, declared: readonly string[]): string[] {
  const files = declared.flatMap(braceAlternatives)
  const owned: string[] = []
  for (const f of files) {
    // An escaped name is one too: `app/\[id\]/gen`.
    const dir = literalPath(f.replace(/^\.\//, '').replace(/\/(?:\*\*(?:\/\*)?)?$/, ''))
    if (dir !== null && dir !== '' && !dir.startsWith('!')) owned.push(dir)
  }
  // A directory part of which the outputs exclude (`!.next/cache/**`) is
  // the task's state too: it stays in place rather than staged every run.
  const taken = files.flatMap((f) =>
    f.startsWith('!') ? [f.replace(/^!(?:\.\/)?/, '').replace(/\\(.)/g, '$1')] : [],
  )
  return owned
    .filter((d) => !taken.some((t) => t.startsWith(`${d}/`)))
    .map((d) => path.resolve(cwd, d))
}
