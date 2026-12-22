// Module contract for `cli`: the top-level dispatcher. Each subcommand
// handler lives in a sibling `<name>.ts`; tests import its parsers there.

import { VERSION } from '../version.js'
import { applyWorkspaceLimits, checkSettingsEnv } from '../settings.js'
import { cachePolicyEnvRefusal } from '../cache/index.js'
import { flagHint, printHelp, refuse, refusedWord, seeHelp } from './help.js'
import {
  CORE_VERBS,
  errorDocument,
  hasControl,
  hideEnvFromTasks,
  hookStarted,
  isFsRefusal,
  isOutOfFds,
  isUserError,
  maskedLine,
  watchEvaluations,
  nearest,
  UserError,
  wantsJson,
} from '../util/index.js'
import * as ui from '../ui/index.js'
import { sayNotice, refusalNotice } from '../ui/index.js'

// Every verb is imported when invoked, `run` included, and so is the
// plugin-verb lookup: each pulls in the orchestrator and the workspace loader,
// 49 ms of a 65 ms `vx --version`. This file once re-exported the verbs'
// parsers for tests, which loaded every verb on every start. The specifiers are
// string literals, so `bun build --compile` still embeds them.
const plugins = () => import('./plugin-commands.js')

const isCoreVerb = (verb: string): boolean => (CORE_VERBS as readonly string[]).includes(verb)

export async function run(argv: readonly string[]): Promise<number> {
  refuseLossyArgs(argv)
  const [command, ...rest] = argv
  if (command !== undefined) refuseControlArgs(command, rest)
  await hideEnvFromTasks()

  // `vx <verb> --help` is the universal reflex, and every verb answered
  // `unknown flag: --help` and exited 1 (walkthrough). Only args BEFORE a `--`
  // count: `vx run build -- --help` forwards it to the task, which is the one
  // place `--help` is not being asked of vx. Core verbs only — a plugin verb
  // owns its own arguments, `--help` included.
  if (command !== undefined && wantsHelp(command, rest)) {
    await printHelp([], command)
    return 0
  }
  if (command !== undefined && forwardsNothing(command, rest)) {
    return refuse(
      command,
      rest,
      'forwards nothing after -- (only vx run and vx watch pass arguments on to a task)',
      'VX_E_USAGE',
    )
  }
  // Each setting's variable once, before any verb: a renamed one is named,
  // and a deep reader trusts what it reads. Not for help, as `vx run
  // --help` above is not: help is where a setting's values are read. Nor
  // for `vx info`, which reports a refused one (doctor.ts). Nor for one
  // whose flag is given: the flag beats it.
  if (command !== 'help' && command !== '--help' && command !== '-h' && command !== 'info') {
    checkSettingsEnv(process.env, rest)
    refuseCachePolicyEnv(rest)
  }
  applyWorkspaceLimits(undefined)

  // A plugin hook's or a config's print reached stdout ahead of the
  // document: `ui.data` alone writes there. A plugin verb owns its stdout.
  const release =
    command !== undefined && isCoreVerb(command) && wantsJson(argv)
      ? (await import('../workspace/index.js')).stdoutToStderr()
      : undefined
  const unwatch = spinWatch(command ?? 'help')
  try {
    return await dispatch(command, rest)
  } catch (err) {
    throw await brokenLockNamed(err)
  } finally {
    unwatch()
    release?.()
  }
}

/**
 * Speaks for the verb while a config spins in a loop. The loop never yields,
 * so the notice and the give-up (timers on the event loop) never came: vx
 * sat at full CPU saying nothing. The main thread beats while it yields;
 * an evaluation the beat has not moved past is named by a thread of its own,
 * which stops vx at the budget. A stop there writes nothing. Nothing starts
 * until a config is evaluated from source.
 */
function spinWatch(verb: string): () => void {
  let beat: Int32Array | undefined
  let pulse: ReturnType<typeof setInterval> | undefined
  let w: Worker | undefined
  let many: SpinText | undefined
  let opened = 0
  // Evaluations overlap (projects load together): one ending never unwatches another.
  const open = new Set<number>()
  const time = (ms: number): string => (ms < 1000 ? `${ms} ms` : `${ms / 1000} s`)
  watchEvaluations({
    start(kind, configPath, noticeMs, budgetMs) {
      if (w === undefined) {
        beat = new Int32Array(new SharedArrayBuffer(4))
        w = new Worker(URL.createObjectURL(new Blob([SPIN_WORKER], { type: 'text/javascript' })))
        w.unref()
        w.postMessage(beat)
      }
      const b = beat!
      pulse ??= setInterval(() => Atomics.add(b, 0, 1), SPIN_BEAT_MS)
      pulse.unref()
      const colors = ui.detectColors(process.stderr)
      // Bodies loading together are all open before the first one runs, one at
      // a time: naming the newest blamed a config that was fine. The watcher
      // lists them under `many`, rendered once and never per config.
      const say = (what: string): SpinText => ({
        notice: ui.render(
          [
            ui.lineNotice(
              'warn',
              `${what} still evaluating after ${time(noticeMs)} without yielding; vx gives up at ${time(budgetMs)} (VX_CONFIG_WORKER_TIMEOUT)`,
            ),
          ],
          colors,
        ),
        failure: ui.render(
          [
            refusalNotice(
              `vx ${verb}`,
              `${what} did not finish evaluating within ${budgetMs}ms. It never yielded, as a loop that never ends does: end the loop, or raise VX_CONFIG_WORKER_TIMEOUT`,
              undefined,
              verb === 'lock' ? { headline: 'lock not written' } : {},
            ),
          ],
          colors,
        ),
      })
      const id = ++opened
      open.add(id)
      w.postMessage({
        id,
        configPath,
        noticeMs,
        budgetMs,
        one: say(`${kind} config ${configPath}`),
        ...(many === undefined ? { many: (many = say('One of the configs below')) } : {}),
      })
      return () => {
        open.delete(id)
        w?.postMessage(id)
        if (open.size > 0) return
        clearInterval(pulse)
        pulse = undefined
      }
    },
  })
  return () => {
    watchEvaluations(undefined)
    clearInterval(pulse)
    w?.terminate()
  }
}

interface SpinText {
  notice: string
  failure: string
}

const SPIN_BEAT_MS = 100

// The beat it is handed first; then each evaluation (its texts and bounds),
// and its id when it ends. Idle is time since the beat last moved.
const SPIN_WORKER = `
import { writeSync } from 'node:fs'
let beat, many, last = 0, since = 0, told = false
const open = new Map()
onmessage = (e) => {
  if (beat === undefined) { beat = e.data; return }
  if (typeof e.data === 'number') open.delete(e.data)
  else { open.set(e.data.id, e.data); many ??= e.data.many }
  told = false
  since = Date.now()
  last = Atomics.load(beat, 0)
}
const say = (job, which) =>
  writeSync(2, open.size === 1 ? job.one[which] : many[which] + [...open.values()].map((j) => '  ' + j.configPath + '\\n').join(''))
setInterval(() => {
  const job = [...open.values()].at(-1)
  if (job === undefined) return
  const now = Atomics.load(beat, 0)
  if (now !== last) { last = now; since = Date.now(); return }
  const idle = Date.now() - since
  if (!told && idle >= job.noticeMs && job.noticeMs < job.budgetMs) { told = true; say(job, 'notice') }
  if (idle >= job.budgetMs) { say(job, 'failure'); open.clear(); process.kill(process.pid, 'SIGTERM') }
}, ${SPIN_BEAT_MS})
`

/** `VX_CACHE_POLICY`, whose grammar `checkSettingsEnv` cannot read, unless `--cache-policy` beats it. */
function refuseCachePolicyEnv(args: readonly string[]): void {
  const spec = process.env['VX_CACHE_POLICY'] || undefined
  const end = args.indexOf('--')
  const given = end === -1 ? args : args.slice(0, end)
  if (
    spec === undefined ||
    given.some((a) => a === '--cache-policy' || a.startsWith('--cache-policy='))
  )
    return
  const refused = cachePolicyEnvRefusal(spec)
  if (refused !== null) throw new UserError(refused, 'VX_E_USAGE')
}

/**
 * Bun decodes argv as lossy UTF-8 and exposes no raw bytes on macOS, so
 * `-- $'a\xfe'` and `-- $'a\xff'` both became `a` U+FFFD: the task got
 * bytes nobody typed and the two runs shared a key (a stale hit). A real
 * U+FFFD cannot be told from a replaced byte, so any arg holding one is refused.
 */
function refuseLossyArgs(argv: readonly string[]): void {
  const at = argv.findIndex((a) => a.includes('�'))
  if (at === -1) return
  throw new UserError(
    `argument ${at + 1} (${JSON.stringify(argv[at])}) is not valid UTF-8, or holds U+FFFD; vx cannot pass it on byte for byte`,
  )
}

/**
 * No core verb's argument holds a control character, and a refusal echoing
 * one raw broke its headline at a newline. A forwarded one (after `--`) is
 * the task's, a `--sql` query may span lines, and a plugin verb owns its own.
 */
function refuseControlArgs(command: string, rest: readonly string[]): void {
  if (!isCoreVerb(command)) return
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!
    if (a === '--') return
    if (a === '--sql') {
      i++
      continue
    }
    if (a.startsWith('--sql=') || !hasControl(a)) continue
    throw new UserError(
      `argument ${i + 2} (${JSON.stringify(a)}) holds a control character, which no \`vx ${command}\` argument takes`,
      'VX_E_USAGE',
    )
  }
}

/**
 * A `--` given to a core verb that hands no task its words: each parser
 * refused it as `unknown flag: --`, true of no flag. A `--sql` query is
 * the one value that may be `--`.
 */
function forwardsNothing(command: string, rest: readonly string[]): boolean {
  if (command === 'run' || command === 'watch') return false
  if (!isCoreVerb(command)) return false
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--sql') i++
    else if (rest[i] === '--') return true
  }
  return false
}

/**
 * A crash from a hand-broken lock entry is that entry's fault: runs validate no
 * entry, so it surfaced as a raw TypeError. The lock is read only on the crash
 * path, so a normal run pays nothing.
 */
async function brokenLockNamed(err: unknown): Promise<unknown> {
  if (isUserError(err) || isFsRefusal(err) || isOutOfFds(err)) return err
  try {
    const { findWorkspaceRoot, LOCK_INVALID, lockEntryBroken } =
      await import('../workspace/index.js')
    if (lockEntryBroken(await findWorkspaceRoot(process.cwd())))
      return new UserError(LOCK_INVALID, 'VX_E_LOCK')
  } catch {}
  return err
}

async function dispatch(command: string | undefined, rest: string[]): Promise<number> {
  switch (command) {
    case undefined: {
      // A bare `vx` where no workspace is printed 151 lines of help, none
      // of which says the one thing wrong: there is nothing here to run.
      const { findWorkspaceRoot } = await import('../workspace/index.js')
      try {
        await findWorkspaceRoot(process.cwd())
      } catch (err) {
        if (!isUserError(err)) throw err
        const parts = err.parts ?? { headline: err.message }
        ui.print('err', refusalNotice('vx', err.message, { ...parts, why: 'see vx help' }))
        return 1
      }
      await printHelp(await (await plugins()).pluginCommandHelp())
      return 0
    }
    case '--help':
    case '-h':
      if (rest.length > 0) return dispatch('help', rest)
      await printHelp(await (await plugins()).pluginCommandHelp())
      return 0
    case 'help': {
      // `vx help run` is the same question as `vx run --help`, and so is
      // `vx help <plugin verb>`: a plugin verb owns its own help.
      const [verb, extra] = rest
      // `vx help --format json` was told `unexpected argument: json`: the
      // flag before it is the word vx does not take.
      if (extra !== undefined && verb!.startsWith('-') && !isCoreVerb(verb!)) {
        return refuse(
          'help',
          rest,
          `unknown flag: ${verb}${flagHint('help', verb!)} (see \`vx help\`)`,
          'VX_E_USAGE',
        )
      }
      if (extra !== undefined) {
        return refuse(
          'help',
          rest,
          `${refusedWord(extra)}: ${extra}${flagHint('help', extra)} (see \`vx help\`)`,
          'VX_E_USAGE',
        )
      }
      const core = verb !== undefined && isCoreVerb(verb)
      if (verb !== undefined && !core) {
        // A name that is no verb here is the typo `vx rnu` is, not a request
        // for the whole reference: it printed 145 lines and no hint.
        const resolved = await (await plugins()).resolvePluginCommand(verb)
        // A workspace that failed to load cannot say the verb exists: the
        // whole reference and exit 0 hid the broken file (`vx okk` says so).
        const unknown = resolved === null || !('plugin' in resolved)
        if (unknown && verb.startsWith('-')) {
          return refuse(
            'help',
            rest,
            `unknown flag: ${verb}${flagHint('help', verb)} (see \`vx help\`)`,
            'VX_E_USAGE',
          )
        }
        if (unknown) {
          const declared =
            resolved !== null && 'declaredVerbs' in resolved ? resolved.declaredVerbs : []
          const loadNote =
            resolved !== null && 'loadError' in resolved
              ? ` (plugin verbs could not be looked up: .vx/workspace failed to load: ${resolved.loadError})`
              : ''
          return refuse(
            'help',
            rest,
            `unknown command: ${verb}${didYouMeanVerb(verb, declared)}${loadNote} (see \`vx help\`)`,
            'VX_E_UNKNOWN_COMMAND',
          )
        }
        return dispatch(verb, ['--help'])
      }
      // A core verb's reference lists no plugin verb: no workspace load.
      await printHelp(
        core ? [] : await (await plugins()).pluginCommandHelp(),
        core ? verb : undefined,
      )
      return 0
    }
    case '--version':
    case 'version': {
      // `vx version --hlp` printed the version and exited 0: a word it
      // takes no more of is refused, as every other verb refuses one.
      const extra = rest[0]
      if (extra !== undefined) {
        return refuse(
          'version',
          rest,
          `${refusedWord(extra)}: ${extra}${flagHint('version', extra)}${seeHelp('version')}`,
          'VX_E_USAGE',
        )
      }
      // Painted, and the same words piped: a script reads `vx <version>`.
      ui.print('out', ui.line(ui.cmd('vx'), ' ', ui.tone('info', VERSION)))
      return 0
    }
    case 'run':
      return await (await import('./run.js')).runCmd(rest)
    case 'watch':
      return await (await import('./watch.js')).watchCmd(rest)
    case 'pipeline':
      return await (await import('./pipeline.js')).pipelineCmd(rest)
    case 'cache':
      return await (await import('./cache.js')).cacheCmd(rest)
    case 'lock':
      return await (await import('./lock.js')).lockCmd(rest)
    case 'docs':
      return await (await import('./docs.js')).docsCmd(rest)
    case 'init':
      return await (await import('./init.js')).initCmd(rest)
    case 'upgrade':
      return await (await import('./upgrade.js')).upgradeCmd(rest)
    case 'show':
      return await (await import('./show.js')).showCmd(rest)
    case 'info':
      return await (await import('./info.js')).infoCmd(rest)
    case 'why':
      return await (await import('./why.js')).whyCmd(rest)
    case 'last':
      return await (await import('./last.js')).lastCmd(rest)
    case 'completions':
      return await (
        await import('./completions.js')
      ).completionsCmd(rest, await (await plugins()).pluginVerbs())
    default: {
      // Not a core verb: a plugin declared in the workspace around the cwd
      // may own it (`VxPlugin.commands`). Core verbs were matched above, so
      // nothing here can shadow them.
      const resolved = await (await plugins()).resolvePluginCommand(command)
      if (resolved !== null && !('loadError' in resolved) && !('declaredVerbs' in resolved)) {
        let code: number
        const settled = hookStarted(resolved.plugin.name, `command '${command}'`)
        try {
          code = await resolved.command.run(rest, resolved.ctx)
          settled()
        } catch (err) {
          settled()
          // A verb's own refusal is its one line; anything else is the
          // plugin's crash, named as every other stage names one.
          if (isUserError(err)) throw err
          const { pluginFailure } = await import('../orchestrator/index.js')
          throw pluginFailure(resolved.plugin, `command '${command}'`, err)
        }
        // A plugin is a boundary: a JS-authored verb that resolves nothing
        // would reach `process.exit(undefined)` and read as SUCCESS. A verb
        // that cannot say whether it succeeded fails, naming its owner. So
        // does one past a byte: the OS keeps the low eight bits, and a verb
        // that returned 256 (a count of failures, say) exited 0.
        if (!Number.isInteger(code) || code < 0 || code > 255) {
          throw new UserError(
            `plugin '${resolved.plugin.name}': command '${command}' resolved ${typeof code === 'bigint' ? `${String(code)}n` : typeof code === 'number' || code === undefined ? String(code) : jsonOr(code)} instead of an exit code (an integer 0–255)`,
          )
        }
        return code
      }
      // A broken workspace file cannot say whether the verb exists. Say
      // both things: the verb is unknown HERE, and why the lookup could not
      // finish — a typo still reads as a typo, and a real plugin verb still
      // points at the file that broke it.
      // Every answer below is "no such verb here": under --format json the
      // agent reads it as one code, as a verb's own refusal gives one.
      const unknown = (
        text: string,
        code = 'VX_E_UNKNOWN_COMMAND',
        tone: 'error' | 'info' = 'error',
        json = text.split('\n')[0]!,
      ): number => {
        sayNotice(tone, 'vx', text.replace(/^vx: /, '').trimEnd())
        // `vx --format json` puts the flag where the verb goes.
        if (wantsJson([command, ...rest])) ui.data('out', errorDocument(code, maskedLine(json)))
        return 1
      }
      const loadNote =
        resolved !== null && 'loadError' in resolved
          ? `\n  (plugin verbs could not be looked up: .vx/workspace failed to load: ${resolved.loadError})`
          : ''
      // A task typed where the verb goes (`turbo build`, `nx build app`),
      // `turbo dev` included: a repo's own `dev` task beats the no-service note.
      const declaredVerbs =
        resolved !== null && 'declaredVerbs' in resolved ? resolved.declaredVerbs : []
      const guess = didYouMeanVerb(command, declaredVerbs)
      // A typo of a task (`vx biuld`) names the task, unless a verb is closer.
      const task =
        loadNote === ''
          ? await (
              await import('./task-verb.js')
            ).taskVerbHint(command, rest, process.cwd(), guess === '' && !command.startsWith('-'))
          : null
      if (task !== null) {
        return unknown(`vx: ${task}\n`)
      }
      if (command === 'serve' || command === 'dev') {
        // vx core is only a task runner — it has no service layer of its own. A
        // dashboard, remote cache, distributed execution, etc. are provided by
        // PLUGINS (declared in.vx/workspace.ts), never by core. We keep this
        // neutral hint for the common muscle-memory verbs, but core names no
        // specific plugin package: any package can provide these. The notice
        // prints a line per fact, so each line is a whole sentence.
        return unknown(
          `vx: \`${command}\` is not a vx core command.\n` +
            `  vx core runs and caches tasks on this machine.\n` +
            `  A dashboard, remote cache and distributed execution come from plugins, not core.\n` +
            `  See the plugin guide: https://vznjs.github.io/vx/docs/plugins/\n`,
        )
      }
      // One line, as a verb's own unknown flag or subcommand gets; the full
      // help after a typo was a hundred lines past the hint that mattered. The
      // verbs this workspace's plugins declare are verbs HERE, so they join the
      // "did you mean" set, and when nothing is close the second line says
      // where a verb can come from: a typo of a plugin verb read as a plain
      // unknown command, and a plugin verb before the plugin was declared said
      // nothing about the file that would declare it. A word that opens with a
      // dash is a flag, and vx itself takes only --help and --version: "unknown
      // command: --bogus" named the wrong thing.
      if (command.startsWith('-')) {
        // `-v` / `-V` is another tool's version flag, far from both names.
        const flag = /^-v$/i.test(command) ? '--version' : nearest(command, ['--help', '--version'])
        return unknown(
          `vx: unknown flag: ${command}${flag === undefined ? '' : ` (did you mean ${flag}?)`}; a verb's flags follow the verb (see \`vx help\`)\n`,
          'VX_E_USAGE',
        )
      }
      // A workspace that does not load is the refusal to fix first: the
      // verb may be its own plugin's.
      if (resolved !== null && 'loadError' in resolved) {
        return unknown(
          `vx: unknown command: ${command}${guess}${loadNote} (see \`vx help\`)\n`,
          'VX_E_CONFIG',
          'error',
          `vx: unknown command: ${command}; .vx/workspace failed to load: ${resolved.loadError}`,
        )
      }
      return unknown(
        `vx: unknown command: ${command}${guess} (see \`vx help\`)\n` +
          (guess === '' ? verbSourceNote(resolved, declaredVerbs) : ''),
      )
    }
  }
}

export { registerCoreAlias } from './core-alias.js'

/**
 * Is this invocation asking for help rather than work? See the call site for
 * why the scan stops at `--`, and why plugin verbs are excluded.
 */
function wantsHelp(command: string, rest: readonly string[]): boolean {
  if (!isCoreVerb(command)) return false
  const sep = rest.indexOf('--')
  const own = sep === -1 ? rest : rest.slice(0, sep)
  return own.includes('--help') || own.includes('-h')
}

/** ` Did you mean run?` for a verb within two edits of a core one, or of a
 *  verb this workspace's plugins declare — the same hint a task or flag typo
 *  gets. The plugin verbs come from the lookup that just failed, so they
 *  cost no second load. */
function didYouMeanVerb(verb: string, pluginVerbsHere: readonly string[] = []): string {
  const best = nearest(verb, [...CORE_VERBS, ...pluginVerbsHere])
  return best === undefined ? '' : `. Did you mean ${best}?`
}

/**
 * Where a verb that is neither core nor declared COULD come from. Only when
 * nothing is close enough to guess: after a plain typo the guess is the
 * answer, and a second line would bury it.
 */
function verbSourceNote(resolved: unknown, declaredVerbs: readonly string[]): string {
  if (declaredVerbs.length > 0) {
    return `  This workspace's plugins declare: ${[...declaredVerbs].sort().join(', ')}.\n`
  }
  const here = resolved === null ? 'there is no workspace here' : 'no plugin here adds one'
  return `  A plugin declared in .vx/workspace.ts can add verbs; ${here}.\n`
}

/** `v` as JSON, or inspected where JSON cannot say it (a BigInt, a cycle). */
function jsonOr(v: unknown): string {
  try {
    return JSON.stringify(v)
  } catch {
    return Bun.inspect(v, { compact: true })
  }
}
