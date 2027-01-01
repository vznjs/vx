// A miss's input set, described once before its first attempt: the executor
// gets the values (what a remote worker must reproduce) and the save reuses
// the captured rows for the entry's input fingerprint. Also what the
// description says to the user: a declared set that matched nothing, and
// inputs the declaration lists that git ignores.

import path from 'node:path'
import { type TaskInputComponent } from '../cache/index.js'
import { fsClockNow, runClockDir } from '../memo/index.js'
import { type TaskInputs } from '../exec/index.js'
import { isLocalExecutor } from './local-executor.js'
import type { InputsConfig } from '../config.js'
import {
  anyTaskGlob,
  ignoredByGlobs,
  ignoredInputLine,
  isLiteralPattern,
  MASKED,
  asTrees,
  outputMatcher,
  relPosix,
  secretNamed,
  statOrAbsent,
} from '../util/index.js'
import type { TaskNode } from '../graph/index.js'
import { type Logger, warnOf } from '../report/index.js'
import { hashArgsOf } from './execute-args.js'
import type { ExecuteArgs, RunContext } from './execute-task.js'
import { bracketLiteralHint, unicodeFormHint } from './miss-save.js'
import type { TaskPolicy } from './task-policy.js'
import { describeTaskInputs, type InputFact } from './task-hash.js'
import { TaskSecrets } from './miss-run.js'

export type Described = Awaited<ReturnType<typeof describeTaskInputs>>

export interface MissInputs {
  /** The key's rows; empty for a task that is not cacheable. */
  readonly captured: TaskInputComponent[]
  readonly described: Described | undefined
  readonly inputs: TaskInputs | undefined
  /** What a missed key changed (`RunContext.explainMiss`). */
  readonly inputChanges: ReturnType<NonNullable<RunContext['explainMiss']>> | undefined
  /**
   * The command's start for the re-check (`movedInput`), on the clock that
   * stamps its writes: off `Date.now()`, a coarse kernel tick dated an edit
   * in the command's first tick before it, and an edit undone by the end
   * read as an upstream's write of the key's bytes. After the describe, so
   * the stats that tell an upstream's write in its tick apart come first.
   */
  readonly commandFrom: number
  /** `facts` without the task's own outputs (`keyedInputs`). */
  readonly keyed: (facts: readonly InputFact[]) => readonly InputFact[]
}

/** A description the key already made (`keyOrDescribe`), with its rows. */
export interface PreDescribed {
  readonly described: Described
  readonly captured: TaskInputComponent[]
}

/** `MissInputs.commandFrom`, taken now. */
export function commandStart(args: ExecuteArgs, policy: TaskPolicy): number {
  return policy.cacheable ? fsClockNow(runClockDir(args.run.cacheDir, args.run.workspaceRoot)) : 0
}

/** Describe the inputs and build the secret mask its rows' names need. */
export async function describeMiss(
  args: ExecuteArgs,
  policy: TaskPolicy,
  env: NodeJS.ProcessEnv,
  pre?: PreDescribed,
  /** Built while it waited (`prepareKey`). */
  ready?: TaskSecrets,
): Promise<{ inputs: MissInputs; secrets: TaskSecrets }> {
  const { node } = args
  const cfg = node.config
  // A non-cacheable task folds nothing and ships no inputs. The HashCache
  // memos and the gitFilesCache OID map make this a fold, no I/O.
  const captured: TaskInputComponent[] = pre?.captured ?? []
  const described = !policy.cacheable
    ? undefined
    : pre !== undefined
      ? pre.described
      : await describeTaskInputs({
          ...hashArgsOf(args),
          probesAfterWrites: args.run.probesAfterWrites,
          captureInto: captured,
        })
  const commandFrom = commandStart(args, policy)

  // A committed file under the task's own outputs is keyed (`committedFiles`)
  // and the task may rewrite it (TanStack Router's `routeTree.gen.ts`): the
  // bytes it leaves are an output the entry saves and a restore writes, and
  // they follow from the key, so their change is no moved input.
  const ownOutput = policy.outputs.length === 0 ? undefined : outputMatcher(policy.outputs)
  const ownWsOutput = policy.wsOutputs.length === 0 ? undefined : outputMatcher(policy.wsOutputs)
  // A file outside the project is no output of it, and relates to it only by
  // `..`: with every package's package.json an input, that was a second of 900.
  const inProject = node.projectDir + path.sep
  const keyed = (facts: readonly InputFact[]): readonly InputFact[] =>
    ownOutput === undefined && ownWsOutput === undefined
      ? facts
      : facts.filter(
          (f) =>
            !(
              f.path.startsWith(inProject) &&
              ownOutput?.(relPosix(node.projectDir, f.path)) === true
            ) && ownWsOutput?.(relPosix(args.run.workspaceRoot, f.path)) !== true,
        )

  const secrets = ready ?? new TaskSecrets(env, policy.exec, args.run.processSecrets?.())
  markSecretRows(captured, cfg.exec?.env?.secret, secrets)
  let inputs = described?.inputs
  const inputChanges =
    described !== undefined ? args.run.explainMiss?.(node.id, captured) : undefined
  // A plugin may keep the request past the run (the cache closed): it gets
  // the upstream outputs read now. Only the local floor leaves them unread.
  if (inputs !== undefined) sayInputDeclarations(args, policy, inputs)
  if (inputs !== undefined && !isLocalExecutor(args.executor)) {
    // Its machines read them where they run it.
    if (args.executor.capabilities?.settles === true) {
      inputs = { ...inputs, upstream: described!.upstreamKeys() }
    } else {
      await described!.readUpstream()
      const folded = await args.run.closure?.foldedInputs(hashArgsOf(args))
      if (folded !== undefined && folded.length > 0) inputs = { ...inputs, folded }
    }
  }

  return {
    inputs: { captured, described, inputs, inputChanges, commandFrom, keyed },
    secrets,
  }
}

/**
 * The input globs that matched nothing, and a look-alike beside ones that
 * matched. A no-op task's too, as its key is first derived (`KeyRowsSink`):
 * it never runs, and its typo made every dependant's hit stale in silence.
 */
export function sayUnmatchedInputs(
  node: TaskNode,
  files: readonly { readonly path: string }[],
  workspaceRoot: string,
  log: Logger,
): void {
  const cfg = node.config
  // A declared input set that resolves to NOTHING is the quiet stale hit:
  // the key stops moving with this project's source and every later run
  // is a hit. Almost always a glob written against the wrong directory
  // (`lib/**` in a package that builds `src/`). Said once per miss; the
  // task itself succeeds.
  const declaredInputs = [...(cfg.inputs?.files ?? []), ...(cfg.inputs?.workspaceFiles ?? [])]
  const unmatched =
    declaredInputs.length === 0
      ? []
      : files.length === 0
        ? declaredInputs
        : deadSourceGlobs(
            cfg.inputs,
            files,
            workspaceRoot,
            relPosix(workspaceRoot, node.projectDir),
          )
  const declared = [
    ...(cfg.inputs?.files ?? []).map((g) => [node.projectDir, g] as const),
    ...(cfg.inputs?.workspaceFiles ?? []).map((g) => [workspaceRoot, g] as const),
  ]
  if (unmatched.length === 0) {
    // One look-alike beside inputs that matched: `café/x.txt` typed NFC over
    // an NFD file keyed nothing, and an edit of that file was a hit.
    for (const pair of declared) {
      const hint = unicodeFormHint([pair])
      if (hint !== '')
        warnOf(log)(
          `[vx] ${node.id}: inputs matched no files (${pair[1]}) — the key will not change when that file does${hint}`,
        )
    }
  }
  if (unmatched.length > 0) {
    warnOf(log)(
      `[vx] ${node.id}: inputs matched no files (${unmatched.join(', ')}) — ` +
        `the key will not change when this project's source does` +
        bracketLiteralHint(declared) +
        unicodeFormHint(declared),
    )
  }
}

/**
 * What a description says of the declaration: inputs that matched nothing,
 * and ones git ignores. Said on a miss, and for an uncached task once per
 * new key: its inputs are its own too (affected, watch, `vx why`).
 */
export function sayInputDeclarations(
  args: ExecuteArgs,
  policy: TaskPolicy,
  inputs: TaskInputs,
): void {
  const { node, log } = args
  const cfg = node.config
  sayUnmatchedInputs(node, inputs.files, args.run.workspaceRoot, log)
  {
    // Built only for an ignored input to judge: most misses have none.
    let own:
      | [((p: string) => boolean) | undefined, ((p: string) => boolean) | undefined]
      | undefined
    const isOwnOutput = (abs: string): boolean => {
      own ??= [
        policy.outputs.length === 0 ? undefined : outputMatcher(policy.outputs),
        policy.wsOutputs.length === 0 ? undefined : outputMatcher(policy.wsOutputs),
      ]
      return (
        own[0]?.(relPosix(node.projectDir, abs)) === true ||
        own[1]?.(relPosix(args.run.workspaceRoot, abs)) === true
      )
    }
    // A probe that prints the file's path keys it (turbo()'s `.env` probe),
    // as `vx lock`'s note already knows: the line was noise on every miss.
    let probedPaths: Set<string> | undefined
    const probed = (abs: string): boolean => {
      probedPaths ??= new Set([
        ...inputs.runtime.flatMap((r) =>
          r.output.split('\n').map((l) => path.resolve(node.projectDir, l)),
        ),
        ...inputs.workspaceRuntime.flatMap((r) =>
          r.output.split('\n').map((l) => path.resolve(args.run.workspaceRoot, l)),
        ),
      ])
      return probedPaths.has(abs)
    }
    const left = [
      ...ignoredByGlobs(cfg.inputs?.files, node.projectDir, args.run.workspaceRoot, inputs.files),
      ...ignoredByGlobs(
        cfg.inputs?.workspaceFiles,
        args.run.workspaceRoot,
        args.run.workspaceRoot,
        inputs.files,
      ),
    ].filter(([abs]) => !isOwnOutput(abs) && !probed(abs))
    for (const [, rel, glob] of left) warnOf(log)(`[vx] ${ignoredInputLine(node.id, rel, glob)}`)
  }
}

/**
 * Whether `abs` leads to a directory. A link that leads nowhere is no
 * directory: under a file (ENOTDIR) or in a loop (ELOOP) as well as
 * dangling, where the stat's throw failed the run.
 */
function linksToDir(abs: string): boolean {
  try {
    return statOrAbsent(abs)?.isDirectory() === true
  } catch {
    return false
  }
}

/**
 * The wildcard input globs, when not one of them matched a file: the
 * literal files beside them did. A lockfile plugin appends `package.json`
 * to every task's inputs, so `scr/**` for `src/**` kept a non-empty set
 * and its warning went unsaid: an edit to `src/` then replayed a stale hit.
 * On the miss path only; stops at the first matched file.
 */
function deadSourceGlobs(
  declared: InputsConfig | undefined,
  files: readonly { readonly path: string }[],
  root: string,
  projectRel: string,
): string[] {
  const wild = (globs: readonly string[] | undefined): string[] =>
    (globs ?? []).filter((g) => !g.startsWith('!') && !isLiteralPattern(g))
  const own = wild(declared?.files)
  const ws = wild(declared?.workspaceFiles)
  if (own.length === 0 && ws.length === 0) return []
  // As the walk reads them: `./src/**` matched `src/a.ts` there, and
  // `lib/{a,b}` names two folders whose trees it keyed.
  const ownMatch = anyTaskGlob(asTrees(own))
  const wsMatch = anyTaskGlob(asTrees(ws))
  const prefix = projectRel === '' ? '' : `${projectRel}/`
  for (const { path: p } of files) {
    if (wsMatch(p)) return []
    if (p.startsWith(prefix) && ownMatch(p.slice(prefix.length))) return []
  }
  // A link to a directory a glob reaches below is listed by its own name, which
  // the glob does not match: `src/**` over `src ->../shared` was called dead
  // though an edit through it moved the key.
  for (const { path: p } of files) if (linksToDir(path.join(root, p))) return []
  return [...own, ...ws]
}

/**
 * Hides what a key row's name or hash would tell of a secret, before the
 * history keeps it: `vx why` prints both.
 */
export function markSecretRows(
  captured: TaskInputComponent[],
  named: readonly string[] | undefined,
  secrets: Pick<TaskSecrets, 'mask'>,
): void {
  // A name only `exec.env.secret` makes secret is not one the name rule
  // sees later: its row carries the mark, so `vx why` hides its hash.
  if (named !== undefined)
    for (const c of captured)
      if (c.kind === 'env' && named.includes(c.name) && !secretNamed(c.name))
        c.hash = MASKED + c.hash
  // A runtime probe's row is named by its command, which a TS config may
  // build from `process.env`: the run history stored it and `vx why`
  // printed it. No other name is masked: paths and task ids are in git, and
  // one holding a weak password (`packages/postgres`) read as another file.
  const nameSecrets = captured.some((c) => c.kind === 'runtime' || c.kind === 'ws-runtime')
    ? secrets.mask
    : null
  if (nameSecrets !== null) {
    // Two probes that differ only by a secret mask to one name, and a row
    // is stored once per name: numbered, the second's change still shows.
    const seen = new Set(captured.map((c) => `${c.kind}\0${c.name}`))
    for (const c of captured) {
      if (c.kind !== 'runtime' && c.kind !== 'ws-runtime') continue
      const masked = nameSecrets.mask(c.name)
      if (masked === c.name) continue
      let name = masked
      for (let n = 2; seen.has(`${c.kind}\0${name}`); n++) name = `${masked} (${n})`
      seen.add(`${c.kind}\0${name}`)
      c.name = name
    }
  }
}
