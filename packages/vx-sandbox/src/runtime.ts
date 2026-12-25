// Thin wrapper around `@anthropic-ai/sandbox-runtime` (SRT) for enforcing
// per-task filesystem + network isolation.
//
// Design contract:
//   The caller (sandbox/request.ts) hands over the task's own
//   `sandbox.allow` block plus two baselines: the `node_modules` reads a
//   task's dependencies need, and the workspace-root deny anchor. Writes
//   are the task's `allow.write` alone — nothing is derived from `cache`.
//   This module adds nothing implicit on top — no /tmp, no project dir —
//   so what a task may touch is its vx.config.ts plus those baselines.
//
// Network is a domain list, and the run's: SRT's one proxy filters every
// sandboxed task against the union of the lists the run's tasks declare.
// With no list, no domain is reachable; `sandbox.network: true` adds none.
//
// Platform reality:
//   macOS — `SandboxViolationStore` is populated from the system log
//   monitor in real time; violations carry the offending command +
//   syscall line, so we get structured detection.
//   Linux  — bwrap denies the read at the kernel boundary; the child
//   sees ENOENT (or EPERM for some operations). SRT surfaces no
//   structured events there, so we wrap the spawn in strace and parse
//   the trace ourselves (`deniedCalls`) — detection is NOT
//   enforcement-only on Linux, and the fail-on-violation branch in
//   execute-task is live on both platforms.
//
// This file wraps and runs one task (`wrapSandboxedCommand`,
// `runSandboxed`). Beside it: the run's SRT session (session.ts), the host
// probe (probe.ts), the Linux tracer (trace.ts), the port bridges and proxy
// fronts (bridges.ts), a task's temp files (tmp.ts), grant resolution
// (grants.ts), the macOS profile rules (seatbelt.ts) and the notes on a
// failure (hints.ts).

import path from 'node:path'
import {
  closeSync,
  mkdirSync,
  rmdirSync,
  openSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { rm, unlink } from 'node:fs/promises'
import { applySeccompPath, observePath } from './seccomp-helper.js'
import { type ArgsProfile, collapseArgsProfile, expandArgsProfile } from './args-profile.js'
import { gitDataDirsOf, helpersUnderWrites } from './request.js'
import {
  bindableReads,
  bindableWrites,
  buildCustomConfig,
  type TaskSandboxConfig,
  linkedWriteBinds,
  wholeFirst,
  punchedLinks,
  cutReads,
  withPunchedLinks,
  readOnlyMasks,
  withRootWalls,
  withCwd,
  withEntries,
  withDevices,
  withFolderModes,
  widenedEntries,
  withLinkedWrites,
  stagedEverywhere,
  noLinksAt,
  withoutFolders,
  readsThatMayGo,
  stageableGrants,
} from './binds.js'
import { type ReadViews, readViews, withReadViews } from './views.js'
import { madeMandatoryDenies, mandatoryDenyHits, srtDefaultWritePaths } from './deny-scan.js'
import {
  keptReadOnly,
  listedFolders,
  missingFolderWrites,
  tracedWrites,
  parseStraceViolations,
  refusedConnections,
  refusedWrites,
  laidLinks,
  removedMounts,
  reportableViolations,
  truncatedWrites,
} from './violations.js'
import {
  type TraceForm,
  cpuInBox,
  leftInBox,
  ownGroupCommand,
  withoutRuntimeObserver,
  observerRefusedIn,
  traceFor,
  STRACE_OWN_ERROR,
  OBSERVER_OWN_ERROR,
  collectRecords,
  observerSocket,
} from './trace.js'
import {
  type CanonicalBaselines,
  canonicalBaselines,
  baselineLinks,
  readGrantLinks,
  pendingWriteGrants,
  cwdMounted,
} from './grants.js'
import {
  loadSrt,
  releaseBridges,
  type SrtModule,
  hermeticReads,
  hermeticLinks,
  leavesTop,
  runtimeOwn,
  hostHelpers,
  bothSpellings,
  scopedDenyScan,
  hostHasIpv6,
  SANDBOX_SET_ENV,
  type SrtTaskConfig,
  wrapForTask,
  runtimeBinds,
  deniesTemp,
  runAllowsHosts,
  runAllowed,
  afterCommand,
} from './session.js'
import {
  argsProfileFile,
  ownTaskTmpRoot,
  taskTmpdir,
  trackTaskTmpdir,
  taskTmpRoot,
  unlinkOnExit,
  liveTempFiles,
} from './tmp.js'
import {
  bridgedPorts,
  bridgesGone,
  portsDown,
  portsHeld,
  watchReached,
  hostBridges,
  portDialScript,
  portDialScriptText,
  portBridgeInner,
  reachBridgeInner,
  proxyBridgeWait,
  ownProxy,
  spawnHostBridges,
  hostBridgesListen,
} from './bridges.js'
import {
  seatbeltBrackets,
  macProfileRules,
  darwinGrantRules,
  injectProfileRules,
} from './seatbelt.js'
import {
  readableUnder,
  addHints,
  othersOutputReadsNote,
  readsOthersOutputs,
  unkeyedReadsNote,
  uncoveredReadsNote,
} from './hints.js'
import { sandboxHost } from '@vzn/vx'
import type {
  ResolvedSandboxConfig,
  SandboxViolation,
  StreamTally,
  TreeUsage,
  SandboxedRunArgs,
  SandboxedRunResult,
} from '@vzn/vx'

const {
  TaskPipes,
  armTimeout,
  drainOrAbort,
  lineEnds,
  POST_EXIT_CUT_LINE,
  shellQuote,
  withForwardArgs,
  signalExitCode,
  stopSignal,
  SANDBOXED_TASK,
  sandboxArgTooLongText,
  spawnFailureText,
  streamToString,
  resourceUsageToCpuRss,
  watchTree,
  closeSignalChannel,
  groupOutlives,
  releaseGroup,
  runTime,
  signalThrough,
  sweepDeadShell,
  guardLine,
  markTree,
  spawnGuarded,
  treeToken,
  VX_RUN_TREE_ENV,
  lstatOrAbsent,
  statOrAbsent,
  printable,
  taskShell,
  POST_EXIT_DRAIN_MS,
  UserError,
  xxh3hex,
  atOrUnder,
  loopbackPorts,
  MOUNT_WILDCARDS,
  replacedBySandbox,
  toRealPath,
} = sandboxHost

/**
 * The shell that gives a sandboxed task its OWN `JAVA_TOOL_OPTIONS`. When
 * SRT restricts the network it sets the variable to its proxy agent's flag
 * composed with VX'S value (`process.env`, read inside the wrap), over the
 * one vx gave the task: a host value no layer passes reached the task, out
 * of its key, and a changed host value replayed the old output; a task's
 * own `define` never arrived (item 995). Where SRT left the variable alone
 * it already holds the task's value and this is a no-op; elsewhere the
 * host's value is cut out and the task's appended to what SRT added.
 */
function javaToolOptionsFix(host: string | undefined, task: string | undefined): string {
  // The same value both sides (a task that passes the host's through, or
  // neither has one): SRT's composition is already the task's own, and a
  // prefix quoting the value twice would only lengthen every command
  // (item 1007).
  if ((host ?? '') === (task ?? '')) return ''
  const cut = host
    ? `__vx_h=${shellQuote(host)}; case "$__vx_j" in *"$__vx_h"*) __vx_j="\${__vx_j%%"$__vx_h"*}\${__vx_j#*"$__vx_h"}";; esac; `
    : ''
  const add = task ? `__vx_j="$__vx_j $__vx_t"; ` : ''
  return (
    `__vx_t=${shellQuote(task ?? '')}; __vx_j=\${JAVA_TOOL_OPTIONS-}; ` +
    `if [ "$__vx_j" != "$__vx_t" ]; then ${cut}${add}` +
    `case "$__vx_j" in *[![:space:]]*) export JAVA_TOOL_OPTIONS="$__vx_j";; *) unset JAVA_TOOL_OPTIONS;; esac; fi; ` +
    `unset __vx_j __vx_h __vx_t; `
  )
}

/**
 * The proxy variables the task's own `define` sets, over the sandbox's:
 * axios opens its tunnel before nock or msw sees the request, so a test
 * whose answers are mocked got the proxy's 403 and no setting of its own
 * reached it (`NO_PROXY: '*'`). They open nothing: the proxy is the one way
 * out whatever a program is told, and one told otherwise reaches no host.
 * An empty `JAVA_TOOL_OPTIONS` takes SRT's agent out with it, which a small
 * runtime (`jlink`) cannot load.
 */
function ownProxyVariables(define: Readonly<Record<string, string>> = {}): string {
  let out = define['JAVA_TOOL_OPTIONS'] === '' ? 'unset JAVA_TOOL_OPTIONS; ' : ''
  for (const [name, value] of Object.entries(define))
    if (/^[A-Z_]*PROXY$/.test(name.toUpperCase()) && SANDBOX_SET_ENV.has(name.toUpperCase()))
      out += `export ${name}=${shellQuote(value)}; `
  return out
}

/**
 * The sandboxed form of a command: SRT's wrapper over the tagged command,
 * with vx's own seatbelt rules appended on macOS. This is the ENFORCEMENT
 * half of `runSandboxed`, shared with persistent tasks — a dev server is
 * spawned through it and never exits while the run watches, so it gets
 * the same walls and no violation report (reporting reads the trace after
 * exit). Returns the wrapped command and the tag the store keys by.
 */
export async function wrapSandboxedCommand(
  args: Pick<
    SandboxedRunArgs,
    | 'command'
    | 'cwd'
    | 'forwardArgs'
    | 'config'
    | 'env'
    | 'envDefine'
    | 'ownedOutputs'
    | 'sharedOutputs'
    | 'committedOutputs'
  > &
    Pick<SandboxedRunArgs, 'baseAllowRead' | 'baseDenyRead'> & {
      /** Report the command's refused reads to descriptor TRACE_FD (Linux; `traceFor`). */
      trace?: TraceForm
      /** Report each read that succeeded too (strace: `-y`): a read under a widened grant is judged. */
      tracePaths?: boolean
    },
): Promise<{
  wrapped: string
  tag: string
  taggedCommand: string
  /** What SRT wrapped, and so what its store keys a record by (the group wrapper included on Linux). */
  srtCommand: string
  baselines: CanonicalBaselines
  /** The pending write globs a write may still land under (`scratchWrites`). */
  scratch: string[]
  /**
   * The pending write globs `punchedWriteGlobs` bound, and their directories;
   * `unshown`, those no read grant shows, whose reads are judged too.
   */
  held: { dirs: string[]; globs: string[]; unshown: string[] }
  /** Folders a read pattern had bound whole (`ReadViews.live`). */
  live: readonly string[]
  /** Moves the output directories staged for the task back (`stagedOutputs`): once, after it ends. */
  unstage?: () => string[]
  /** The folders `withoutFolders` freed: no link once the task ended (`noLinksAt`). */
  freed: readonly string[]
  /** `committedOutputs`, by their real paths. */
  committed?: ReadonlyMap<string, string | undefined> | undefined
  /** The write grants staged (`stagedOutputs`): the task may remove these, no other grant. */
  staged: readonly string[]
  /** Where write grants spelled through a link were mounted (`withLinkedWrites`). */
  linkMounts: readonly string[]
  /** The mandatory write denies under the write grants (`mandatoryDenyHits`). */
  kept: readonly string[]
  /** `allow.writeRoot`: what the root lacked and SRT's masks would have held (`plantedAtRoot`). */
  unmasked: readonly string[]
  /** The scan `kept` came from, and its hits, to judge what the task made (`madeKept`). */
  keptScan?: { cwd: string; writes: string[]; gitConfig: boolean; hits: Map<string, string> }
  /** The write grants that would be staged were they claimed whole (`stageableGrants`). */
  stageable: () => readonly string[]
  /** The command reads its polite signals off fd 3: spawn it with one and `signalThrough` it. */
  forwardsSignals: boolean
  /** The command writes its trace to fd TRACE_FD: spawn it with the log there. */
  traced: boolean
  /** The trace is vx's observer's, the writes in it too, not strace's. */
  observed: boolean
}> {
  const { SandboxManager } = await loadSrt()
  const userCommand = withForwardArgs(args.command, args.forwardArgs)

  ownTaskTmpRoot()
  let tag: string
  let tmp: string
  for (;;) {
    tag = xxh3hex(`${args.cwd}|${userCommand}|${process.hrtime.bigint()}`).slice(0, 16)
    tmp = taskTmpdir(tag)
    try {
      mkdirSync(tmp, { mode: 0o700 })
      break
    } catch (err) {
      // Another task's, or one a `kill -9` left.
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
    }
  }
  trackTaskTmpdir(tmp)
  try {
    return await wrapIn(args, SandboxManager, userCommand, tag, tmp)
  } catch (err) {
    // Nothing spawned, so nothing releases it on exit: a `vx watch` kept
    // one task directory per refused wrap (a held port) until it quit.
    releaseBridges(tag)
    throw err
  }
}

function isSocket(p: string): boolean {
  try {
    return statSync(p).isSocket()
  } catch {
    return false
  }
}

/** What a task reaches without the runtime's proxy: this machine, the address servers bind included. */
const LOOPBACK_NAMES = 'localhost,127.0.0.1,::1,0.0.0.0,::'

let darwinTemp: string | undefined
/** The user's own temp folder, which `mktemp` and Cocoa's safe saves ask the system for, past TMPDIR. */
function darwinUserTemp(): string {
  darwinTemp ??= toRealPath(
    Bun.spawnSync(['getconf', 'DARWIN_USER_TEMP_DIR']).stdout.toString().trim(),
  ).replace(/\/$/, '')
  return darwinTemp
}

/** What those two make there, by name: 10 random characters, and `TemporaryItems/NSIRD_<program>_<random>`. */
function darwinTempRules(): string[] {
  const t = darwinUserTemp().replace(/[.^$+{}()|*?[\]]/g, '[$&]')
  // What stands there already is another program's, or the workspace itself
  // (`cd "$(mktemp -d)"`), which this rule would open whole.
  const others = readdirSync(darwinUserTemp())
    .filter((name) => /[.][A-Za-z0-9]{10}$/.test(name))
    .map(
      (name) => ` (require-not (subpath "${darwinUserTemp()}/${name.replace(/["\\]/g, '\\$&')}"))`,
    )
    .join('')
  return [
    `(allow file-read* file-write* (require-all (regex #"^${t}/[^/]+[.]${'[A-Za-z0-9]'.repeat(10)}(/.*)?$")${others}) (regex #"^${t}/xcrun_db"))`,
    `(allow file-read* file-write* (regex #"^${t}/TemporaryItems(/NSIRD_[^/]+(/.*)?)?$"))`,
  ]
}

/**
 * The command, or, for one the wrap could not hold, a line that runs it
 * from a file. The wrap quotes the command again at each level it passes,
 * where a `'` ends as some 150 bytes, and all of it must fit in one
 * argument of 128 KiB: 350 quoted file names after `--` were refused.
 */
function besideTheLine(command: string, tag: string, tmp: string): string {
  const quotes = command.split("'").length - 1
  const bytes = Buffer.byteLength(command)
  // One too long for any `sh -c` is refused here too, as it is unsandboxed.
  if (bytes + quotes * 150 < 32_768 || bytes >= 128 * 1024) return command
  const file = path.join(tmp, `vx-command-${tag}.sh`)
  writeFileSync(file, command)
  return `. ${shellQuote(file)}`
}

async function wrapIn(
  args: Parameters<typeof wrapSandboxedCommand>[0],
  SandboxManager: SrtModule['SandboxManager'],
  userCommand: string,
  tag: string,
  tmp: string,
): ReturnType<typeof wrapSandboxedCommand> {
  // After the tag: SRT keys violations by the command's first 100 chars.
  // TMP and TEMP pass through from the host, whose temp directory the
  // sandbox mounts read-only: a tool reading them failed to write there.
  const alsoTmp = ['TMP', 'TEMP'].filter((name) => args.env[name] !== undefined)
  const inTmp = `export TMPDIR=${shellQuote(tmp)}; export NO_PROXY=${LOOPBACK_NAMES} no_proxy=${LOOPBACK_NAMES}; ${
    process.platform === 'darwin' ? 'export TMPPREFIX="$TMPDIR/zsh"; ' : ''
  }${alsoTmp.map((name) => `export ${name}="$TMPDIR"; `).join('')}${javaToolOptionsFix(
    process.env['JAVA_TOOL_OPTIONS'],
    args.env['JAVA_TOOL_OPTIONS'],
  )}${ownProxyVariables(args.envDefine)}${process.platform === 'linux' ? besideTheLine(userCommand, tag, tmp) : userCommand}`
  const taggedCommand = `: 'vx-${tag}'; ${inTmp}`

  const baselines = canonicalBaselines(args)
  // A write glob's directory no read grant shows is bound only where a
  // tracer judges what the task reads there: with none, it would be read unseen.
  const customConfig = buildCustomConfig(args, {
    ...baselines,
    dir: baselines.cwd,
    ...(args.trace === undefined ? { cwd: undefined } : {}),
  })
  const filesystem = customConfig.filesystem!
  const allowRead = filesystem.allowRead!
  // A read cut around the walls (a root project's `read: ['.']`) is its
  // entries, and an entry that is a link was bound as its target: a root
  // `CLAUDE.md -> AGENTS.md` read as a file and `git describe --dirty`
  // stamped the build dirty. Those are laid as the links they are, as in a
  // project below the root, whose `.` is one bind.
  // A link to a folder a write grant names is laid by that grant
  // (`linkedWriteBinds`): laid here too, a root `dist -> build/out` granted
  // `dist/` failed every run with bwrap's "Can't make symlink … destination
  // exists". A link to a file stays a link here: bound as its target, it
  // was read-only to `echo > o.txt`.
  const cut = cutReads(args.config.walled)
  for (const [, at] of linkedWriteBinds(args.config.linkedWrites)) cut.delete(at)
  const links = [
    ...punchedLinks(
      [...baselines.allowRead, ...args.config.allowRead.filter((r) => !cut.has(r))],
      allowRead,
    ),
    ...baselineLinks(args.baseAllowRead, allowRead),
    ...readGrantLinks(args.config.linkedReads, [...allowRead, ...filesystem.allowWrite]),
  ]
  // The directories `punchedWriteGlobs` bound, and the write globs: a write
  // one matches is granted in any bound directory, a match's widened one
  // too (`dist/a.js` there binds `dist`, where a new `dist/b.js` lands).
  const own = new Set(bindableWrites(args.config.allowWrite))
  const heldDirs = filesystem.allowWrite.filter((w) => !own.has(w))
  const shownBy = [...baselines.allowRead, ...args.config.allowRead]
  const globsHeld = {
    dirs: heldDirs,
    globs: [...(args.config.writeGlobs ?? [])],
    unshown: heldDirs.filter((d) => !shownBy.some((r) => atOrUnder(d, r))),
  }
  const scratch = pendingWriteGrants(args.config, filesystem, baselines.denyRead, baselines.cwd)
  filesystem.denyRead.push(toRealPath(taskTmpRoot()))
  if (args.config.hermetic === true) {
    const reads = await hermeticReads()
    filesystem.denyRead.push(...reads.deny)
    allowRead.push(...reads.allow)
    // A program is run by the path PATH gave it, and SRT restores no link
    // that leaves its hidden top folder (`/usr/bin/setsid -> /bin/busybox`)
    // nor a linked folder on the way (`/run/current-system/sw/bin/bash`):
    // those are laid as links.
    if (process.platform === 'linux') links.push(...hermeticLinks(reads.allow, reads.spelled))
  }
  // The host's temp directory in the workspace: a deny hides the runtime's
  // sockets there, as a hermetic task's does.
  const hidesOwn = args.config.hermetic === true || deniesTemp(filesystem.denyRead)
  if (hidesOwn) allowRead.push(...runtimeOwn)
  // A socket the task was granted is there for it, hidden folder or not.
  if (process.platform === 'linux' && Array.isArray(args.config.unixSockets))
    allowRead.push(...args.config.unixSockets.filter((p) => isSocket(p)).flatMap(bothSpellings))
  const helpers = hostHelpers()
  filesystem.denyRead.push(...helpers.dirs)
  allowRead.push(...helpers.files)
  // The observer runs inside the sandbox, from the cache home or vx's own files.
  const observer = args.trace === 'observe' ? await observePath() : undefined
  if (observer !== undefined) allowRead.push(...bothSpellings(observer))
  // So does SRT's seccomp step, copied out of a compiled vx: under a cache
  // home inside the workspace (`XDG_CACHE_HOME=$PWD/.cache`) it was hidden
  // with the rest, and every sandboxed task failed exit 127.
  const seccomp = process.platform === 'linux' ? await applySeccompPath() : undefined
  if (seccomp !== undefined) allowRead.push(...bothSpellings(seccomp))
  const cwdDenied = process.platform === 'linux' && !cwdMounted(baselines.cwd, filesystem)
  if (cwdDenied) filesystem.denyRead.push(baselines.cwd)
  filesystem.allowWrite.push(toRealPath(tmp))
  // Seatbelt judges `/dev/stdout` by the path the kernel resolves it to,
  // `/dev/fd/1`, which SRT's default `/dev/stdout` grant does not name, so
  // `echo x > /dev/stdout` failed EPERM (X-113). `/dev/fd/N` reopens only a
  // descriptor the task already holds.
  if (process.platform === 'darwin') filesystem.allowWrite.push('/dev/fd')
  const keptScan = scopedDenyScan
    ? {
        cwd: process.cwd(),
        writes: [...srtDefaultWritePaths(), ...filesystem.allowWrite],
        gitConfig: args.config.gitConfig === true,
      }
    : undefined
  const keptHits =
    keptScan === undefined
      ? new Map<string, string>()
      : mandatoryDenyHits(keptScan.cwd, keptScan.writes, keptScan.gitConfig)
  // One holding a glob character reaches SRT marked literal (`literalReadPaths`).
  const kept = [...new Set(keptHits.values())]
  filesystem.denyWrite.push(...kept, ...helpersUnderWrites(filesystem.allowWrite))
  // Seatbelt re-allows a read inside a denied region only by name; on Linux
  // a read grant over a write path would remount it read-only.
  if (process.platform === 'darwin') allowRead.push(toRealPath(tmp))
  // Linux: the ports a list grants are bridged out of the task's network
  // namespace. The task's side of each bridge is a socat in front of the
  // user command, so it goes INTO the sandboxed command; the host side is
  // spawned here and released when the task's process ends.
  const ports = process.platform === 'linux' ? bridgedPorts(args.config) : []
  // And the host loopback ports its `network` list names are relayed in,
  // the other way: its own listener on each, the host's side dialling out.
  const reach =
    process.platform === 'linux'
      ? loopbackPorts(args.config.network).filter((p) => !ports.includes(p))
      : []
  // The task's side of a reached port listens in its own namespace with
  // every capability dropped, so below 1024 its bind fails: the client met
  // an empty loopback after the listen wait's ~6 s, and vx said nothing.
  const low = reach.filter((p) => p < 1024)
  if (low.length > 0) {
    throw new UserError(
      `sandbox: network 'localhost:${low[0]}' names a port below 1024, which the Linux ` +
        `sandbox cannot listen on to relay the host's server, so a client could not reach it; ` +
        `serve on a port of 1024 or above`,
    )
  }
  await bridgesGone(ports)
  // Before the wrap, which holds the runtime's stub cleanup until `afterCommand`.
  const held = portsHeld(ports)
  if (held.length > 0) {
    throw new UserError(
      `sandbox: localBinding port${held.length === 1 ? '' : 's'} ${held.join(', ')} ` +
        `${held.length === 1 ? 'is' : 'are'} already in use on this machine, so the task's own ` +
        `cannot be exposed there and a client would reach the other listener; stop what ` +
        `holds ${held.length === 1 ? 'it' : 'them'} or list another port`,
    )
  }
  const bridged = ports.length > 0 || reach.length > 0
  let later: readonly number[] = []
  if (bridged) {
    hostBridges.set(tag, { ports, reach, procs: [] })
    writeFileSync(portDialScript(tag), portDialScriptText())
    later = watchReached(tag, await portsDown(reach))
  }
  const viewed: ReadViews =
    process.platform === 'linux'
      ? await readViews(
          allowRead,
          {
            writes: filesystem.allowWrite,
            masks: [...filesystem.denyRead, ...(args.config.rootWrite?.walls ?? [])],
            laidOver: linkedWriteBinds(args.config.linkedWrites).map(([, at]) => at),
            entries: args.config.globEntries ?? [],
            cwd: baselines.cwd,
          },
          tag,
          links,
        )
      : { views: [], reads: allowRead, live: [] }
  if (viewed.views.length > 0) allowRead.splice(0, allowRead.length, ...viewed.reads)
  const grouped =
    process.platform === 'linux'
      ? ownGroupCommand(
          tag,
          inTmp,
          args.trace === 'observe'
            ? observer === undefined
              ? undefined
              : { observer }
            : args.trace,
          // A glob's directory no read grant shows is judged as a widened grant's.
          args.tracePaths === true || globsHeld.unshown.length > 0 || viewed.live.length > 0,
        )
      : { command: taggedCommand, forwards: false, traced: false, trace: undefined }
  // The tag leads: SRT keys a record by the wrap's first 100 characters,
  // and the proxy wait below is the same ~360 for every task.
  const inner = [
    process.platform === 'linux' ? `: 'vx-${tag}';` : '',
    ports.length > 0 ? portBridgeInner(ports, tag) : '',
    reach.length > 0 ? reachBridgeInner(reach, tag, hostHasIpv6(), later) : '',
    process.platform === 'linux' && SandboxManager.getLinuxHttpSocketPath() !== undefined
      ? proxyBridgeWait()
      : '',
    grouped.command,
  ]
    .filter((part) => part !== '')
    .join(' ')
  // A long profile's mounts, back in the line for vx's edits below until
  // `collapseArgsProfile` writes them to vx's own file (`argsProfileFile`).
  let profile: ArgsProfile | undefined
  const wrap = async (config: SrtTaskConfig | undefined): Promise<string> => {
    const wrapped = await wrapForTask(
      SandboxManager,
      inner,
      config,
      bridged || asksUnixSockets(args.config),
      args.config.gitConfig === true,
    )
    try {
      const expanded = expandArgsProfile(wrapped)
      profile = expanded.profile
      return expanded.wrapped
    } catch (err) {
      releaseBridges(tag)
      afterCommand(SandboxManager)
      throw err
    }
  }
  let wrapped = await wrap(
    process.platform === 'linux'
      ? literalReadPaths(customConfig)
      : process.platform === 'darwin'
        ? seatbeltBrackets(customConfig, baselines.allowRead)
        : customConfig,
  )
  if (process.platform === 'linux' && hidesOwn) {
    const own = runtimeBinds(wrapped).filter((p) => !runtimeOwn.has(p))
    if (own.length > 0) {
      for (const p of own) runtimeOwn.add(p)
      allowRead.push(...own)
      wrapped = await wrap(literalReadPaths(customConfig))
    }
  }
  if (process.platform === 'linux') wrapped = wholeFirst(wrapped, customConfig)
  if (runAllowsHosts) {
    try {
      wrapped = await ownProxy(SandboxManager, wrapped, inner, tag, args.config, runAllowed)
    } catch (err) {
      releaseBridges(tag)
      afterCommand(SandboxManager)
      throw err
    }
  }
  if (process.platform === 'darwin') {
    const rules = [
      ...darwinTempRules(),
      '(allow system-fsctl (fsctl-command (_IO "h" 47)) (fsctl-command (_IO "A" 20)))',
      // macOS's own bash (3.2) writes a here-document to the system temp
      // folders and never to $TMPDIR; refused there, it falls to the cwd.
      '(allow file-write* (literal "/private/tmp") (literal "/private/var/tmp"))',
      '(allow file-read* file-write* (regex #"^/private/(var/)?tmp/sh-thd-[0-9]+$"))',
      // What the CPU can do, read by Bun on an Intel Mac at every start.
      '(allow sysctl-read (sysctl-name "hw.l3cachesize") (sysctl-name-prefix "hw.optional."))',
      // `sysctl -n hw.ncpu`: the command asks how a fact is printed and named first.
      '(allow sysctl-read (sysctl-name-prefix "sysctl.oidfmt.") (sysctl-name-prefix "sysctl.name.") (sysctl-name "sysctl.name2oid"))',
      // /usr/libexec/java_home asks how well this CPU runs a kind of program; the question counts as a write.
      '(allow sysctl-read sysctl-write (sysctl-name "kern.grade_cputype"))',
      // The machine's own DNS and proxy settings: Node's dns, curl, Java, Go. No egress.
      '(allow mach-lookup (global-name "com.apple.SystemConfiguration.configd") (global-name "com.apple.SystemConfiguration.DNSConfiguration"))',
      // Whether a disk is there and what a file is: asked by every program on Apple's own library.
      '(allow mach-lookup (global-name "com.apple.CoreServices.coreservicesd") (global-name "com.apple.DiskArbitration.diskarbitrationd"))',
      ...macProfileRules(args.config),
      ...darwinGrantRules(args.config, baselines.allowRead, baselines.denyRead),
      // A granted link is granted as the link too: its target alone left the
      // link's own readlink refused, and the fix line named the target again.
      ...[...laidLinks(args.config)]
        .filter((l) => !/['"\\\n]/.test(l))
        .map((l) => `(allow file-read* (literal "${l}"))`),
    ]
    try {
      if (rules.length > 0) wrapped = injectProfileRules(wrapped, rules)
    } catch (err) {
      releaseBridges(tag)
      afterCommand(SandboxManager)
      throw err
    }
  }
  // One listener a filter chain (the kernel answers a second EBUSY), and
  // the runtime's write observer would be the first: vx's observer reports
  // the writes too, so the runtime's is left out of this wrap.
  if (typeof grouped.trace === 'object') wrapped = withoutRuntimeObserver(wrapped)
  // Linux: the shell execs bwrap, so bwrap is the spawn itself and its
  // `--die-with-parent` is keyed to vx. Behind a shell that waited on it,
  // a `kill -9` of vx left the shell alive, bwrap never heard, and a
  // sandboxed server and all it forked outlived vx (turborepo#9666). Now
  // the namespace goes with vx, a `setsid` daemon inside included, a
  // traced one-shot task too: its strace runs inside (B-11).
  // Every mask and bind is a mount point, and git's discovery stops at
  // one: a task granted the repository's `.git` still read "not a git
  // repository … Stopping at filesystem boundary" (2026-10-03). The
  // boundaries are the sandbox's, so a task that names a `.git` may walk
  // across them; only such a task, since git-aware tools read the variable
  // (vx's own repoFacts asks git instead of the disk under it). A value the
  // task's environment sets wins.
  // A link vx binds as a file for its own programs (`bothSpellings`: a
  // hermetic task's `/usr/bin/sh`) is there already: bwrap refuses a link
  // over it, and a grant spelled through it failed the task.
  const crossing = new Set(links.filter(([, at]) => leavesTop(at)).map(([, at]) => at))
  const bound = new Set(allowRead.filter((r) => !crossing.has(r)))
  const linkedWrites = linkedWriteBinds(args.config.linkedWrites)
  const boundAt = new Set(linkedWrites.map(([, at]) => at))
  const laid = links.filter(
    ([, at], i) => !bound.has(at) && !boundAt.has(at) && links.findIndex(([, a]) => a === at) === i,
  )
  // A mount below a link laid here (`write: ['dist/client/']` over `dist ->
  // build`) made `dist` a folder, and bwrap refused the link over it. The
  // link leads to the same mount at its real path.
  const throughLaid = ([, at]: readonly [string, string]): boolean =>
    laid.some(([, l]) => l !== at && atOrUnder(at, l))
  const writesLaid = linkedWrites.filter((w) => !throughLaid(w))
  let rooted = wrapped
  let unmasked: string[] = []
  if (process.platform === 'linux' && args.config.rootWrite !== undefined) {
    try {
      ;({ wrapped: rooted, unmasked } = withRootWalls(wrapped, args.config.rootWrite, allowRead, {
        tag,
        mounts: [...viewed.views.map((v) => v.at), ...(args.config.globEntries ?? [])],
        links: [
          ...laid.map(([, at]) => at),
          ...(args.config.linkedWrites ?? []).map((l) => l.link),
        ].filter((l) => !viewed.views.some((v) => atOrUnder(l, v.at))),
      }))
    } catch (err) {
      releaseBridges(tag)
      afterCommand(SandboxManager)
      throw err
    }
    unmasked.push(...args.config.rootWrite.absent)
  }
  if (process.platform === 'linux' && /^\S*bwrap /.test(wrapped)) {
    // Grants are real paths: a `.git` that is a link is named by the link.
    const gitGranted = [
      ...args.config.allowRead,
      ...args.config.allowWrite,
      ...(args.config.linkedReads ?? []).map((l) => l.at),
    ].some((g) => g.split(/[\\/]/).includes('.git'))
    wrapped =
      (gitGranted ? 'GIT_DISCOVERY_ACROSS_FILESYSTEM=${GIT_DISCOVERY_ACROSS_FILESYSTEM-1} ' : '') +
      `exec ${readOnlyMasks(withEntries(withCwd(withPunchedLinks(withLinkedWrites(rooted, writesLaid), laid), cwdDenied ? baselines.cwd : undefined), args.config.globEntries), scratch, args.config.rootWrite?.root)}`
  }
  // As root, bwrap lays read-only covers in the task's /proc (/proc/irq,
  // /proc/bus), and the kernel mounts no second /proc for the runtime's inner
  // pid namespace beside a covered one: the command kept the outer /proc,
  // where no program finds itself or its children, and a tool stopping a
  // server by its process tree waited for it for ever. One uncovered /proc in
  // the namespace is enough for the kernel, and the `--dev /dev` laid after
  // hides it from the task.
  if (
    process.platform === 'linux' &&
    process.geteuid?.() === 0 &&
    wrapped.includes(' --proc /proc')
  )
    wrapped = wrapped.replace(' --dev /dev ', ' --tmpfs /dev --bind /proc /dev/proc --dev /dev ')
  if (process.platform === 'linux') wrapped = withDevices(wrapped, args.config)
  if (process.platform === 'linux' && !hostHasIpv6())
    wrapped = `SOCAT_DEFAULT_LISTEN_IP=4 ${wrapped}`
  if (bridged) {
    spawnHostBridges(tag)
    if (ports.length > 0) await hostBridgesListen(ports, tag)
  }
  try {
    wrapped = withReadViews(wrapped, viewed.views)
  } catch (err) {
    releaseBridges(tag)
    afterCommand(SandboxManager)
    throw err
  }
  if (process.platform === 'linux') wrapped = withFolderModes(wrapped)
  const without = startsWithout(args.config)
  // The stage and its binds are spelled by real paths.
  const realDir = new Map<string, string>()
  const real = (p: string): string => {
    const dir = path.dirname(p)
    const at = realDir.get(dir) ?? toRealPath(dir)
    realDir.set(dir, at)
    return path.join(at, path.basename(p))
  }
  const committed =
    args.committedOutputs === undefined
      ? undefined
      : new Map([...args.committedOutputs].map(([p, oid]) => [real(p), oid]))
  const staged = stagedEverywhere(wrapped, {
    cwd: baselines.cwd,
    allowRead: filesystem.allowRead!,
    allowWrite: filesystem.allowWrite,
    granted: args.config.allowWrite,
    linked: args.config.linkedWrites,
    owned: args.ownedOutputs ?? [],
    shared: args.sharedOutputs === true,
    committed,
    without,
    tag,
  })
  const beforeStage = wrapped
  const stageable = (): string[] =>
    stageableGrants(beforeStage, {
      cwd: baselines.cwd,
      allowRead: filesystem.allowRead!,
      allowWrite: filesystem.allowWrite,
      granted: args.config.allowWrite,
      linked: args.config.linkedWrites,
    })
  wrapped = staged.wrapped
  let freed: readonly string[] = []
  if (process.platform === 'linux') {
    const unstaged = without.filter((d) => !staged.dirs.includes(d))
    const claimed = (args.ownedOutputs ?? [])
      .map(toRealPath)
      .filter((d) => !without.includes(d) && !staged.dirs.includes(d))
    if (unstaged.length + claimed.length > 0)
      ({ wrapped, freed } = withoutFolders(wrapped, unstaged, claimed))
    wrapped = readsThatMayGo(wrapped, filesystem.allowRead!)
  }
  try {
    if (profile !== undefined) unlinkOnExit(argsProfileFile(tag))
    wrapped = collapseArgsProfile(wrapped, profile, argsProfileFile(tag))
  } catch (err) {
    try {
      staged.restore?.()
    } catch {
      // The collapse's error says why the task did not run.
    }
    releaseBridges(tag)
    afterCommand(SandboxManager)
    throw err
  }
  return {
    wrapped,
    tag,
    taggedCommand,
    srtCommand: inner,
    baselines,
    scratch,
    held: globsHeld,
    live: viewed.live,
    ...(staged.restore === undefined ? {} : { unstage: staged.restore }),
    staged: staged.dirs,
    linkMounts: writesLaid.map(([, at]) => at),
    committed,
    freed,
    kept,
    unmasked,
    ...(keptScan === undefined ? {} : { keptScan: { ...keptScan, hits: keptHits } }),
    stageable,
    forwardsSignals: grouped.forwards,
    traced: grouped.traced,
    observed: grouped.traced && typeof grouped.trace === 'object',
  }
}

/** Whether a program outside may work for the task (Docker, a compile daemon): what one writes in the outputs is the task's. */
function asksOutside(c: Pick<ResolvedSandboxConfig, 'network' | 'unixSockets'>): boolean {
  return asksUnixSockets(c) || c.network === true || (c.network?.length ?? 0) > 0
}

function asksUnixSockets(c: Pick<ResolvedSandboxConfig, 'unixSockets'>): boolean {
  return c.unixSockets === true || (c.unixSockets !== undefined && c.unixSockets.length > 0)
}

/**
 * Linux: the read paths as SRT must be handed them to take each as the
 * name it is. vx has expanded every grant by then, so each is a path,
 * but SRT reads any holding `[` as a glob, where a bracket opens a class:
 * a route granted as `pages/\[id\].tsx` was never mounted (its denial
 * unreported, a listed grant), and a workspace under `[ws]/` was never
 * walled. `[[]` is a class of one `[`; a lone `]` is plain text to it. A
 * `*` or `?` has no such spelling: `bindableReads` leaves its grant out.
 */
function literalReadPaths(config: TaskSandboxConfig | undefined): SrtTaskConfig | undefined {
  const fs = config?.filesystem
  if (fs === undefined) return config as SrtTaskConfig | undefined
  // A `*` or `?` reaches here only in a named directory (`nameDir`, a
  // project under `packages/[*]/`): marked literal, as is every write path
  // holding a wildcard, which SRT would otherwise drop.
  const literal = (p: string) => ({ path: p, literal: true as const })
  const escape = (paths: readonly string[]) =>
    paths.map((p) => (/[*?]/.test(p) ? literal(p) : p.replaceAll('[', '[[]')))
  const names = (paths: readonly string[]) =>
    paths.map((p) => (MOUNT_WILDCARDS.test(p) ? literal(p) : p))
  return {
    ...config,
    filesystem: {
      ...fs,
      // A `*` or `?` in a deny path matches its siblings too: a wider wall.
      // One under /dev (a cache directory on /dev/shm) is hidden by the fresh
      // /dev already: handed to bwrap, its remount there failed every task.
      // So is a write deny there.
      denyRead: escape(fs.denyRead.filter((d) => !replacedBySandbox(d))),
      ...(fs.allowRead !== undefined ? { allowRead: escape(bindableReads(fs.allowRead)) } : {}),
      allowWrite: names(fs.allowWrite),
      denyWrite: names(fs.denyWrite.filter((d) => !replacedBySandbox(d))),
    },
  }
}

/** What a task's output says when strace, not the task, ended its first attempt. */
const TRACER_RETRY_LINE =
  "[vx] the sandbox's tracer (strace) failed on its own; running the task again\n"

/** The same, of vx's own observer. */
const OBSERVER_RETRY_LINE =
  "[vx] the sandbox's observer failed on its own; running the task again\n"

/** What it says when the observer could not start inside the sandbox: the command has not run. */
const OBSERVER_REFUSED_LINE =
  "[vx] the sandbox's observer cannot run in this sandbox; running the task without it\n"

/** What a task's output says when a mount went away as bwrap set the sandbox up. */
const MOUNT_RACE_RETRY_LINE =
  '[vx] a mount went away as the sandbox was set up; running the task again\n'

/**
 * bwrap's own refusal of a mount gone between its read of the mount table
 * and its remount: a container runtime's transient mount under /tmp
 * (`/newroot/tmp/containerd-mount…`, a `docker build` beside the task on
 * CI). The command never started. Caught after the unmount but before its
 * directory is removed, the remount meets a path that is no longer a mount
 * point: `Invalid argument`. Or a path the wrap walls, gone before
 * bwrap mounts on it: bwrap makes the mount point anew under a read-only
 * parent (`Can't mkdir /tmp/vx-noscan-0: Read-only file system`, the no-scan
 * directory removed by another process).
 */
const BWRAP_MOUNT_GONE =
  /^bwrap: Can't (?:.*: No such file or directory|mkdir .*: Read-only file system|bind mount .*: Unable to apply mount flags: remount ".*": Invalid argument)$/

/**
 * Run a single task wrapped in the sandbox. Caller must have called
 * `initSandbox()` first.
 *
 * On Linux the task runs under vx's observer, or under strace, which only
 * REPORT what the sandbox denied. An observer that cannot start inside the
 * sandbox says so before the command runs, and the task is run without
 * it; one whose supervisor died is strace's case below. strace failing on its own (`ptrace(PTRACE_LISTEN,…): Input/output
 * error`, after a build that had finished) turned green work red on CI five
 * times (STATUS Next 24): its exit was the task's. Since B-11 strace runs
 * detached (`-DD`), yet under `--seccomp-bpf` (strace 6.8 implies
 * `--kill-on-exit`) a tracer that dies still SIGKILLs the command: exit
 * 137 on CI (M-18). Untraced or killed, the trace stopped short and a
 * denial after it goes unreported. So an attempt whose stderr carries strace's own word is
 * run once more, whatever its exit, unless the run is stopping: the sandbox kept its writes to what it
 * declared, so a second run redoes, not doubles, it.
 */
export async function runSandboxed(args: SandboxedRunArgs): Promise<SandboxedRunResult> {
  // Whether the first attempt's output, both streams, ended mid-line: the
  // notice starts its own line (it read `…/strace: bare[vx] the sandbox's…`).
  let midLine = false
  const seen =
    (on: ((chunk: string) => void) | undefined) =>
    (chunk: string): void => {
      if (chunk.length > 0) midLine = !chunk.endsWith('\n')
      on?.(chunk)
    }
  const { tracerFailed, observerCut, observerRefused, mountGone, ranMs, ...first } =
    await runSandboxedOnce({
      ...args,
      onStdout: seen(args.onStdout),
      onStderr: seen(args.onStderr),
    })
  // Refused inside the sandbox where it ran outside (a /proc that is not
  // the task's own, a listener the sandbox around vx holds): every later
  // task of this kind is traced the old way.
  if (observerRefused !== undefined)
    observerRefusedIn.set(args.config.weakerWhenNested === true, observerRefused)
  // A stopping run has killed the children it holds; a retry would be one
  // spawned after that kill.
  if (
    !(tracerFailed || mountGone || observerRefused !== undefined) ||
    args.signal?.aborted === true
  )
    return first
  const notice =
    (midLine ? '\n' : '') +
    (mountGone
      ? MOUNT_RACE_RETRY_LINE
      : observerRefused !== undefined
        ? OBSERVER_REFUSED_LINE
        : observerCut === true
          ? OBSERVER_RETRY_LINE
          : TRACER_RETRY_LINE)
  args.onStderr?.(notice)
  // Outputs the command starts without, twice too: `cp -r public dist` went
  // into the first attempt's `dist`.
  for (const d of startsWithout(args.config)) rmSync(d, { recursive: true, force: true })
  // The second attempt finds them there: still not the task's where it leaves them alone.
  const theirs = (first.foreignOutputs ?? []).map((p) => [p, stampOf(p)] as const)
  // `timeout` bounds the task's whole run (schema.md), so the retry gets
  // what the first attempt left of it, not a fresh window.
  const {
    tracerFailed: _again,
    observerCut: _cut,
    observerRefused: _refused,
    mountGone: _gone,
    ranMs: _ran,
    ...second
  } = await runSandboxedOnce(
    args.timeoutMs === undefined
      ? args
      : { ...args, timeoutMs: Math.max(0, args.timeoutMs - ranMs) },
  )
  const foreign = new Set([
    ...theirs.filter(([p, at]) => at !== undefined && stampOf(p) === at).map(([p]) => p),
    ...(second.foreignOutputs ?? []),
  ])
  return {
    ...second,
    ...(foreign.size > 0 ? { foreignOutputs: [...foreign] } : {}),
    durationMs: first.durationMs + second.durationMs,
    stdout: first.stdout + second.stdout,
    stderr: first.stderr + notice + second.stderr,
  }
}

/** What tells that `p` is the file it was; undefined where it is gone. */
function stampOf(p: string): string | undefined {
  const st = lstatOrAbsent(p)
  return st === undefined ? undefined : `${st.ino}:${st.size}:${st.mtimeMs}`
}

/**
 * The folders to start without, where each was: a first attempt that put a
 * link on the way would have vx, unsandboxed, clear what the link leads to.
 */
function startsWithout(config: ResolvedSandboxConfig): string[] {
  return (config.startsWithout ?? []).filter((d) => toRealPath(path.dirname(d)) === path.dirname(d))
}

/** Its exit status with one. */
const OBSERVER_FAILED = 125

/** The one it says after the command ran: its supervisor died, and the report stopped short. */
const OBSERVER_CUT_SHORT = 'the supervisor ended before the command'

/** What it says when its report refused a write (a full disk): the reads are unknown, so the task fails, once. */
const OBSERVER_LOST = /^the report could not be written/

/** One attempt's result, with what `runSandboxed` decides a second on. */
type AttemptResult = SandboxedRunResult & {
  tracerFailed: boolean
  /** The tracer that failed was vx's observer. */
  observerCut?: true
  /** Why the observer did not start in this sandbox: the command never ran. */
  observerRefused?: string
  mountGone: boolean
  ranMs: number
}

/** An attempt whose command never ran: nothing to report, nothing to retry. */
function notRun(
  start: number,
  ended: { exitCode: number; stderr: string; spawnFailed?: true; signal?: NodeJS.Signals },
): AttemptResult {
  return {
    exitCode: ended.exitCode,
    durationMs: Math.round(runTime() - start),
    stdout: '',
    stderr: ended.stderr,
    ...(ended.spawnFailed ? { spawnFailed: true } : {}),
    ...(ended.signal !== undefined ? { signal: ended.signal } : {}),
    violations: [],
    tracerFailed: false,
    mountGone: false,
    ranMs: 0,
  }
}

export type Wrap = Awaited<ReturnType<typeof wrapSandboxedCommand>>

/** The wrap, and what the task's widened and held grants held before it ran. */
interface Prepared {
  wrap: Wrap
  /** Each widened grant's entries before the spawn: what the task creates there is its own. */
  widened: Map<string, Set<string>>
  /** `widened`, plus each directory bound for a glob, judged as a widened one (`refusedWrites`). */
  heldEntries: Map<string, Set<string>>
  /** `bindableWrites` of the write grants as the command started. */
  writeBinds: readonly string[]
  /** `widened`, plus each glob's directory no read grant shows: whose reads are judged. */
  readJudged: Map<string, Set<string>>
  /** Its grants reach another task's output with no edge: its granted reads were traced for it. */
  othersTraced: boolean
  /** When the command was about to start: a file made after it the task could not have read. */
  startedAt: number
}

/**
 * Linux: SRT's store sees only writes, so read denials need the command
 * traced and the trace parsed for denied syscalls. The trace is per-task
 * (a log keyed by the command tag) so parallel tasks don't share a
 * stream. vx's own observer writes it (`traceFor`); where that cannot
 * run, strace does, and what follows is strace's form. Skipped when
 * neither can — bwrap still enforces structurally; we just lose the
 * structured violation list.
 *
 * We trace the opens, the read itself, plus `execve` and the access
 * probes (`TRACED_CALLS`). Not `statx` / `newfstatat`: a stop per stat
 * is a tax on every stat-heavy task. A probe's ENOENT counts only where
 * the host has the path (`parseStraceViolations`), so a PATH walk past
 * a missing `node_modules/.bin` entry reports nothing.
 *
 * `--seccomp-bpf` is what makes that filter cheap: without it strace
 * ptrace-stops the tracee on EVERY syscall and discards the untraced ones
 * in userspace, so a stat-heavy task ran many times slower under the
 * sandbox than outside it (plain `bun test` 24/24; under
 * `strace -f -e trace=openat` four failed at 2.5–7× their budget; with
 * `--seccomp-bpf` 24/24 again). With the flag the kernel filter stops only
 * on the traced calls. strace ≥ 5.3 (2019); an older one gets the slow
 * form rather than no detection.
 */
async function prepareAttempt(
  args: SandboxedRunArgs,
  SandboxManager: SrtModule['SandboxManager'],
  start: number,
): Promise<{ prepared: Prepared } | { result: AttemptResult }> {
  const trace = await traceFor(args.config.weakerWhenNested === true)
  const widened = widenedEntries(args.config.allowWrite)
  // A reached dependency's undeclared files lie in a grant by construction.
  const othersTraced =
    trace !== false &&
    ((args.unkeyedReads?.length ?? 0) > 0 ||
      (args.uncoveredReads?.length ?? 0) > 0 ||
      (await readsOthersOutputs(args, [
        ...args.config.allowRead,
        ...(args.config.readGlobHeads ?? []),
      ]).catch(() => false)))
  const tracePaths = trace && (widened.size > 0 || othersTraced)
  let wrap: Wrap
  try {
    wrap = await wrapSandboxedCommand({
      ...args,
      ...(trace ? { trace } : {}),
      ...(tracePaths ? { tracePaths: true } : {}),
    })
  } catch (err) {
    if ((err as { code?: unknown } | undefined)?.code !== 'command_too_long') throw err
    const bytes = /\((\d+) bytes/.exec((err as Error).message)?.[1]
    const stderr = sandboxArgTooLongText(
      bytes !== undefined ? Number(bytes) : Buffer.byteLength(args.command),
    )
    args.onStderr?.(stderr)
    afterCommand(SandboxManager)
    return { result: notRun(start, { exitCode: 127, stderr, spawnFailed: true }) }
  }
  const heldEntries = new Map(widened)
  for (const dir of wrap.held.dirs) {
    try {
      heldEntries.set(dir, new Set(readdirSync(dir).map((e) => path.join(dir, e))))
    } catch {
      // Gone: nothing there to judge.
    }
  }
  const readJudged = new Map(widened)
  for (const dir of wrap.held.unshown) {
    const entries = heldEntries.get(dir)
    if (entries !== undefined) readJudged.set(dir, entries)
  }
  // Judged as bound: a task that removed its own output folder made its
  // grant read as a file's after the run, and its bind the whole project.
  const writeBinds = bindableWrites(args.config.allowWrite)
  return {
    prepared: {
      wrap,
      widened,
      heldEntries,
      readJudged,
      othersTraced,
      writeBinds,
      startedAt: Date.now(),
    },
  }
}

/** The sandboxed command, spawned, and the trace log it writes. */
interface Spawned {
  proc: ReturnType<typeof Bun.spawn>
  pipes: InstanceType<typeof TaskPipes>
  straceLog: string | undefined
}

/** Spawn the wrapped command, or say why it did not start. */
function spawnAttempt(
  args: SandboxedRunArgs,
  wrap: Wrap,
  takeRecords: (settle: boolean) => Promise<SandboxViolation[]>,
  SandboxManager: SrtModule['SandboxManager'],
  start: number,
): { spawned: Spawned } | { result: AttemptResult } {
  const { wrapped, tag, forwardsSignals, traced } = wrap
  // A stop that landed during the awaits before this leaves nothing to
  // kill yet: spawned now, the task ran after the teardown swept the run's
  // children.
  if (args.signal?.aborted === true) {
    releaseBridges(tag)
    void takeRecords(false)
    afterCommand(SandboxManager)
    const signal = stopSignal(args.signal.reason)
    return { result: notRun(start, { exitCode: signalExitCode(signal), stderr: '', signal }) }
  }
  // Beside the task directories, which every sandbox replaces with its own:
  // in the shared temp dir a concurrent task read this log, every path
  // this task opened (L-25).
  const straceLog = traced ? path.join(taskTmpRoot(), `vx-strace-${tag}.log`) : undefined
  if (straceLog) unlinkOnExit(straceLog)
  let proc: ReturnType<typeof Bun.spawn>
  let traceFd: number | undefined
  const pipes = new TaskPipes()
  try {
    // Resolved on vx's own PATH (util/which.ts), not the task's, where a
    // project's node_modules/.bin comes first.
    const sh = taskShell()
    if (straceLog) traceFd = openSync(straceLog, 'w')
    // What a seatbelt task starts carries it: a stop finds what left its
    // group. A Linux one's pid namespace takes that (kill-tree.ts, `markTree`).
    const tree = forwardsSignals ? undefined : treeToken()
    // Descriptors: 3 the signal channel the in-sandbox watcher reads, 4 the
    // guard's pipe (kill-tree.ts), TRACE_FD the trace log; a gap is 'ignore'.
    proc = spawnGuarded((guard) =>
      Bun.spawn([sh, '-c', (guard === undefined ? '' : guardLine(4)) + wrapped], {
        argv0: 'sh',
        cwd: args.cwd,
        env: (tree === undefined ? args.env : { ...args.env, [VX_RUN_TREE_ENV]: tree }) as Record<
          string,
          string
        >,
        stdio: [
          'ignore',
          ...pipes.stdio,
          forwardsSignals ? 'pipe' : 'ignore',
          guard ?? 'ignore',
          ...(traceFd === undefined ? [] : [traceFd]),
        ],
        // As the unsandboxed spawn: its own process group (kill-tree.ts).
        detached: true,
      }),
    )
    if (tree !== undefined) markTree(proc, tree)
    if (forwardsSignals) signalThrough(proc, proc.stdio[3] as number)
  } catch (err) {
    pipes.close()
    if (straceLog) {
      rmSync(straceLog, { force: true })
      liveTempFiles.delete(straceLog)
    }
    const stderr = spawnFailureText(err, args.cwd, SANDBOXED_TASK, wrapped, args.env)
    args.onStderr?.(stderr)
    releaseBridges(tag)
    void takeRecords(false)
    afterCommand(SandboxManager)
    return { result: notRun(start, { exitCode: 127, stderr, spawnFailed: true }) }
  } finally {
    // The child holds its own copy; ours would keep nothing but a descriptor.
    if (traceFd !== undefined) closeSync(traceFd)
    pipes.spawned()
  }
  return { spawned: { proc, pipes, straceLog } }
}

/** What the command's stderr said about the attempt, read whatever the capture setting. */
interface StderrSigns {
  /** The unfinished last line. */
  partial: string
  /** A line was strace's own: the trace stopped short. */
  straceSpoke: boolean
  /** What the observer said of itself, its first line. */
  observerSaid: string | undefined
  /** bwrap's refusal of a mount gone as it set up (`BWRAP_MOUNT_GONE`). */
  mountGone: boolean
}

/** The attempt, ended: its exit, its streams, and what was seen while it ran. */
export interface Ended {
  exitCode: number
  stdout: string
  stderr: string
  ranMs: number
  /** The tree's use, looked at while it ran (`watchTree`). */
  looked: TreeUsage | undefined
  /** Something of the group outlived the command. */
  left: boolean
  /** The run's stop landed after the command exited (`RunResult.exitedBeforeStop`). */
  exitedBeforeStop: boolean
  timeout: ReturnType<typeof armTimeout>
  signs: StderrSigns
}

/** A wait's use with the most its processes were seen to hold together. */
function wholeTree(
  used: { cpuMs?: number; peakRssBytes?: number },
  looked: TreeUsage | undefined,
): { cpuMs?: number; peakRssBytes?: number } {
  if (looked === undefined) return used
  return { ...used, peakRssBytes: Math.max(used.peakRssBytes ?? 0, looked.rssBytes) }
}

/** Read the command's streams until it exits, then let its group and bridges go. */
async function awaitAttempt(args: SandboxedRunArgs, spawned: Spawned, tag: string): Promise<Ended> {
  const { proc, pipes } = spawned
  args.liveChildren?.add(proc)
  args.onSpawn?.(proc.pid)
  const watch = watchTree(proc.pid)
  const timeout = armTimeout(proc, args.timeoutMs)
  const armedAt = runTime()
  const ac = new AbortController()
  const signs: StderrSigns = {
    partial: '',
    straceSpoke: false,
    observerSaid: undefined,
    mountGone: false,
  }
  const [out, err] = pipes.streams(proc)
  const ends = lineEnds(args.onStdout, args.onStderr)
  const taken: StreamTally = { chars: 0 }
  const streams = Promise.all([
    streamToString(
      out,
      (chunk) => {
        ends.onStdout?.(chunk)
      },
      ac.signal,
      args.capture?.stdout ?? true,
      taken,
    ),
    streamToString(
      err,
      (chunk) => {
        const lines = (signs.partial + chunk).split('\n')
        signs.partial = (lines.pop() ?? '').slice(0, 512)
        if (lines.some((l) => STRACE_OWN_ERROR.test(l))) signs.straceSpoke = true
        for (const l of lines) signs.observerSaid ??= OBSERVER_OWN_ERROR.exec(l)?.[1]
        if (lines.some((l) => BWRAP_MOUNT_GONE.test(l))) signs.mountGone = true
        ends.onStderr?.(chunk)
      },
      ac.signal,
      args.capture?.stderr ?? true,
      taken,
    ),
  ]).finally(() => pipes.close())
  // See runCommand: gate on child exit; a lingering grandchild pipe (timeout
  // OR a clean exit that backgrounds a process) can't hang the run — timeout
  // aborts at once, otherwise drainOrAbort bounds the post-exit drain.
  await proc.exited
  const stoppedAtExit = args.signal?.aborted === true
  // As runCommand: a shell killed by a signal takes its group at once.
  if (proc.signalCode !== null && !stoppedAtExit) sweepDeadShell(proc, false)
  const ranMs = Math.round(runTime() - armedAt)
  const looked = watch.stop()
  await timeout.settle()
  let cut = false
  if (timeout.timedOut()) ac.abort()
  else cut = await drainOrAbort(streams, ac, taken, args.signal, () => pipes.writersLeft())
  const [stdout, streamed] = await streams
  ends.end()
  // As runCommand: a leftover of a task the run stopped is vx's doing.
  // (`?? false`: the check above narrowed `aborted`, which a stop has
  // turned true across the awaits since.)
  const blame = cut && !(args.signal?.aborted ?? false)
  const cutLine = ends.own(POST_EXIT_CUT_LINE)
  if (blame) args.onStderr?.(cutLine)
  const stderr = blame ? streamed + cutLine : streamed
  // As runCommand: a leftover holding no pipe is still in the group. Under
  // Linux's pid namespace it died with the command; macOS keeps it.
  const left = cut || (await groupOutlives(proc, POST_EXIT_DRAIN_MS))
  args.liveChildren?.delete(proc)
  releaseGroup(proc)
  closeSignalChannel(proc)
  releaseBridges(tag)
  const exited = proc.exitCode ?? (proc.signalCode ? signalExitCode(proc.signalCode) : 1)
  // A timeout is a failure, whatever the child said: one that traps the
  // TERM and exits 0 reported success to every executor built on this.
  const exitCode = exited === 0 && timeout.timedOut() ? signalExitCode('SIGTERM') : exited
  const exitedBeforeStop = !stoppedAtExit && (args.signal?.aborted ?? false)
  return {
    exitCode,
    stdout,
    stderr,
    ranMs,
    looked,
    left,
    exitedBeforeStop,
    timeout,
    signs,
  }
}

/** Every denial the attempt recorded, and those of them its config reports. */
export interface Denials {
  /** The command left programs of its group running, which the box's end killed. */
  left: boolean
  /** Linux: the CPU the command used, as the observer said at its end (`cpuInBox`). */
  cpuMs: number | undefined
  recorded: SandboxViolation[]
  violations: SandboxViolation[]
  /** The baselines' reads and the task's own. */
  grantedRead: string[]
  /** The folders the command opened to list (Linux, vx's observer only). */
  listed: string[]
  /** Linux: its reads and misses of another task's declared output, no edge to it (`othersOutputReadsNote`). */
  othersRead?: SandboxViolation[]
  /** Linux: its granted reads of a dependency's ignored files no task declares (`unkeyedReadsNote`). */
  unkeyedRead?: SandboxViolation
  /** Linux: its granted reads of a keyed dependency's files its key does not hold (`uncoveredReadsNote`). */
  uncoveredRead?: SandboxViolation
}

/**
 * The attempt's denials. `records` are EVERY record SRT's store saw for
 * this command, unfiltered: a sandboxed task that fails must say what it
 * was denied, and deciding on the user's behalf that a record was "just
 * traversal" is how a failure ends up with no explanation.
 *
 * macOS: read from the system log as it comes (`mac-log.ts`), and after
 * the child exits up to a refusal of vx's own (`logCaughtUp`).
 *
 * Linux: the store is fed by SRT's write observer, judged against the
 * GLOBAL `allowWrite` from `initialize` (empty here; the per-task list
 * travels in `customConfig`, which the monitor never sees), so read as
 * is, every write to a declared output failed the task. strace never sees
 * a write: SRT's seccomp step hands every write-intent syscall to its
 * observer (USER_NOTIF takes precedence over strace's TRACE). So the
 * records are judged here against the task's own binds (`refusedWrites`),
 * and what is left is a write bwrap refused, or one into the anchor's
 * scratch that vanished with the sandbox (B-5). Reads come from the strace
 * log, best-effort: a parse that fails reports no Linux read.
 */
async function attemptDenials(
  args: SandboxedRunArgs,
  prepared: Prepared,
  records: readonly SandboxViolation[],
  straceLog: string | undefined,
  /** The command failed: a removal it survived changed nothing to note. */
  failed: boolean,
): Promise<Denials> {
  const { baselines, scratch, held } = prepared.wrap
  const grantedRead = [...baselines.allowRead, ...args.config.allowRead]
  // A timestamp change seatbelt refused where the task may read landed
  // nothing, as on Linux (`refusedWrites`): `tsc -b` touches an up-to-date
  // dependency's buildinfo and swallows the refusal.
  const macViolations =
    process.platform === 'darwin'
      ? records.filter((v) => {
          const touched = /deny\(\d+\)\s+file-write(?:-times|\*)\s+(\/.*?)\s*$/.exec(v.line)?.[1]
          return touched === undefined || !readableUnder(touched, grantedRead)
        })
      : []
  const trace =
    process.platform === 'linux' && straceLog
      ? await Bun.file(straceLog)
          .text()
          .catch(() => '')
      : ''
  // Keyed by what SRT wrapped, the in-sandbox group wrapper included, not
  // by the tagged command macOS is keyed by. Under vx's observer the writes
  // are in the trace, not the store.
  const writes: { records: string[]; plain?: ReadonlySet<number> } =
    process.platform !== 'linux'
      ? { records: [] }
      : prepared.wrap.observed
        ? tracedWrites(trace, {
            writable: (await loadSrt()).getDefaultWritePaths(),
            within: args.cwd,
          })
        : { records: records.map((v) => v.line) }
  const writeRecords = writes.records
  const refused =
    process.platform === 'linux'
      ? refusedWrites(
          writeRecords,
          [...prepared.writeBinds, ...held.dirs],
          [...scratch, ...held.globs],
          [...baselines.allowRead, ...bindableReads(args.config.allowRead)],
          {
            entries: prepared.heldEntries,
            granted: args.config.allowWrite,
            startedAt: prepared.startedAt,
          },
          args.cwd,
          prepared.wrap.observed
            ? { missing: missingFolderWrites(trace), truncated: truncatedWrites(trace) }
            : undefined,
          // A file deny an exact read grant lifts mounts nothing (SRT's
          // `liftedFile`): only a folder's tmpfs wipes a grant above it.
          baselines.denyRead.filter((d) => statOrAbsent(d)?.isDirectory() === true),
          failed,
          laidLinks(args.config),
          args.config.rootWrite,
          scratch,
          [...new Set(prepared.wrap.staged.map((d) => path.dirname(d)))],
          writes.plain,
          prepared.wrap.linkMounts,
        )
      : []
  const inGit = (p: string): boolean =>
    gitDataDirsOf(args.keyRoot ?? args.baseDenyRead[0]).some((d) => atOrUnder(p, d))
  const linuxViolations: SandboxViolation[] =
    process.platform === 'linux'
      ? [
          ...(trace.length > 0
            ? await parseStraceViolations(
                { text: trace },
                args,
                await judgedBaselines(baselines, args.config),
                prepared.readJudged,
                prepared.wrap.live,
                prepared.startedAt,
                prepared.wrap.linkMounts,
              ).catch(() => [])
            : []),
          ...refused,
          ...refusedConnections(records.map((v) => v.line)),
          // A refusal already named above (a widened folder's) keeps its own line.
          ...(failed || refused.some((v) => v.kept === true && !inGit(v.path!))
            ? keptReadOnly(
                writeRecords,
                prepared.wrap.kept,
                args.cwd,
                refused.flatMap((v) =>
                  v.target === undefined || v.kept === true ? [] : [v.target],
                ),
                [
                  ...(args.config.rootWrite?.walls ?? []),
                  ...refused.flatMap((v) => (v.kept === true ? [v.path!] : [])),
                ],
                args.config.gitConfig === true,
              )
            : []),
          ...(failed
            ? removedMounts(
                writeRecords,
                [...prepared.writeBinds, ...held.dirs],
                prepared.wrap.staged,
                args.cwd,
                prepared.wrap.stageable,
              )
            : []),
        ]
      : []
  // A note never breaks a run.
  const othersRead = prepared.othersTraced
    ? await othersOutputReadsNote(trace, args, prepared.startedAt, failed).catch(() => undefined)
    : undefined
  let unkeyedRead: SandboxViolation | undefined
  try {
    unkeyedRead = prepared.othersTraced ? unkeyedReadsNote(trace, args) : undefined
  } catch {}
  const uncoveredRead = prepared.othersTraced
    ? await uncoveredReadsNote(trace, args).catch(() => undefined)
    : undefined
  if (straceLog) {
    // Listed until the unlink lands, as the run lock's taking (item 868).
    await unlink(straceLog).catch(() => undefined)
    liveTempFiles.delete(straceLog)
  }
  // The task's own `ignore` lists.
  const recorded = [...macViolations, ...linuxViolations]
  const violations = reportableViolations(recorded, {
    within: args.reportWithin,
    linked: args.reportLinked,
    own: [taskTmpRoot(), ...srtDefaultWritePaths()],
    config: args.config,
    sealed: () => gitDataDirsOf(args.keyRoot ?? args.baseDenyRead[0]),
  })
  const listed = prepared.wrap.observed ? listedFolders(trace) : []
  return {
    left: leftInBox(trace),
    cpuMs: cpuInBox(trace),
    recorded,
    violations,
    grantedRead,
    listed,
    ...(othersRead === undefined ? {} : { othersRead }),
    ...(unkeyedRead === undefined ? {} : { unkeyedRead }),
    ...(uncoveredRead === undefined ? {} : { uncoveredRead }),
  }
}

/**
 * The walls a trace is judged against. Hermetic, the wall is `/`, not the
 * workspace root: judged by the root alone, every read outside the
 * workspace was dropped, so `cat /etc/hostname` failing on a hidden file
 * named neither the file nor its grant.
 */
async function judgedBaselines(
  baselines: CanonicalBaselines,
  config: ResolvedSandboxConfig,
): Promise<CanonicalBaselines> {
  if (config.hermetic !== true) return baselines
  const reads = await hermeticReads()
  return {
    ...baselines,
    allowRead: [...baselines.allowRead, ...reads.allow],
    denyRead: [...baselines.denyRead, ...reads.deny],
  }
}

/**
 * Linux, `allow.writeRoot`: what the root lacked when the task started and
 * the sandbox would have masked (an agent's `.mcp.json`, `.bashrc`, a
 * workspace's own `.git` below the git top) that the task made. Masked,
 * bwrap made each on the host for every task; made by the task, the next
 * editor or agent session loads it. Removed, and the task fails naming it.
 */
async function plantedAtRoot(
  unmasked: readonly string[],
  rootWrite: ResolvedSandboxConfig['rootWrite'],
): Promise<SandboxViolation[]> {
  if (rootWrite === undefined) return []
  const made = unmasked.filter((p) => lstatOrAbsent(p) !== undefined)
  if (made.length === 0) return []
  // Removed only where every folder above it is the folder it names: a
  // `.claude` the task made a link to another folder would have vx remove
  // that folder's `commands` outside the sandbox.
  let left = 0
  for (const p of made)
    if (toRealPath(path.dirname(p)) === path.dirname(p))
      await rm(p, { recursive: true, force: true })
    else left++
  const shown = made.map((p) => `\`${printable(path.relative(rootWrite.root, p))}\``).join(', ')
  return [
    {
      timestamp: new Date(),
      path: made[0]!,
      line:
        `vx: the task made ${shown} in the workspace root, where \`allow.writeRoot\` lets it ` +
        `make no shell, git, editor or agent config file, nor .git or .vx: ` +
        (left === 0
          ? `vx removed ${made.length === 1 ? 'it' : 'them'}`
          : 'remove what it made, which a link leads out of the root') +
        '. If the task needs that write, have it write elsewhere.',
    },
  ]
}

/**
 * Linux: a shell, git, editor or agent config file the task made inside a
 * write grant, where one already there is read-only (`kept`): a deny
 * binds only what exists, so a missing `.mcp.json` or `.bashrc` in the
 * project was made unseen. The task fails. Unlike `plantedAtRoot`, vx
 * removes nothing: a new file there may be the user's own, written while
 * the task ran, and a removed `.git/HEAD` leaves a broken repository.
 * `allow.writeRoot`'s root files are that one's.
 */
function madeKept(
  scan: Awaited<ReturnType<typeof wrapSandboxedCommand>>['keptScan'],
  unmasked: readonly string[],
): SandboxViolation[] {
  if (scan === undefined) return []
  const made = madeMandatoryDenies(scan.hits, scan.cwd, scan.writes, scan.gitConfig).filter(
    (d) => !unmasked.some((u) => atOrUnder(d, u)),
  )
  if (made.length === 0) return []
  const shown = made.map((d) => `\`${printable(path.relative(scan.cwd, d))}\``).join(', ')
  return [
    {
      timestamp: new Date(),
      path: made[0]!,
      final: true,
      line:
        `vx: ${shown} appeared inside the task's write grant while it ran, where shell, git, ` +
        `editor and agent config files stay read-only, so the task failed. Remove ` +
        `${made.length === 1 ? 'it' : 'them'} unless you made ${made.length === 1 ? 'it' : 'them'}; ` +
        'if the task needs that write, have it write elsewhere.',
    },
  ]
}

/** Puts the staged outputs back; a link in place of one goes on every way out. */
function restored(wrap: Wrap): string[] {
  try {
    return wrap.unstage?.() ?? []
  } finally {
    noLinksAt(wrap.freed, wrap.baselines.cwd)
  }
}

/**
 * One attempt of `runSandboxed`: wrap, spawn, wait, read the denials, add
 * the hints.
 *
 * Violations are matched by a unique per-task command prefix — SRT's
 * `getViolationsForCommand` keys by base64 of the first 100 chars, so
 * two tasks running the same underlying command (e.g. parallel `tsc`
 * across packages) would otherwise collide. We prepend `: '<tag>';`
 * (shell no-op) to make every command's first 100 chars unique.
 */
async function runSandboxedOnce(args: SandboxedRunArgs): Promise<AttemptResult> {
  // Elapsed time, not wall time, less time vx was stopped: see runCommand.
  const start = runTime()
  const { SandboxManager } = await loadSrt()
  // Gone before a second attempt, and a bind needs one.
  const without = startsWithout(args.config)
  if (process.platform === 'linux') for (const d of without) mkdirSync(d, { recursive: true })
  const ready = await prepareAttempt(args, SandboxManager, start)
  if ('result' in ready) return ready.result
  const { prepared } = ready
  // Linux stages them away (`stagedOutputs`); seatbelt binds nothing.
  if (process.platform === 'darwin')
    for (const d of without) {
      try {
        rmdirSync(d)
      } catch {
        // Gone, or not empty.
      }
    }
  const { wrapped, tag, srtCommand, baselines } = prepared.wrap
  let takeRecords: ReturnType<typeof collectRecords>
  let ended!: Ended
  let started: ReturnType<typeof spawnAttempt>
  try {
    takeRecords = collectRecords(
      SandboxManager.getSandboxViolationStore(),
      srtCommand,
      observerSocket(wrapped),
      wrapped,
    )
    await args.beforeSpawn?.()
    started = spawnAttempt(args, prepared.wrap, takeRecords, SandboxManager, start)
    if (!('result' in started)) ended = await awaitAttempt(args, started.spawned, tag)
  } catch (err) {
    try {
      restored(prepared.wrap)
    } catch {
      // The attempt's own failure is the one to say.
    }
    throw err
  }
  let unstaged: unknown
  let theirs: string[] = []
  try {
    theirs = restored(prepared.wrap)
  } catch (err) {
    unstaged = err
  }
  if ('result' in started) {
    if (unstaged !== undefined) throw unstaged
    return started.result
  }
  const { proc, straceLog } = started.spawned
  // A restore that failed fails the task, after what the attempt holds is
  // let go: thrown from the cleanup above, the trace log stayed on disk
  // until vx exited and the command's records and mount points stayed
  // held (a watch session gathered one of each per failure, 2026-11-23).
  if (unstaged !== undefined) {
    await takeRecords(false)
    if (straceLog) {
      await unlink(straceLog).catch(() => undefined)
      liveTempFiles.delete(straceLog)
    }
    afterCommand(SandboxManager)
    throw unstaged
  }
  // Linux: the write observer's records arrive over a socket, not with the
  // exit; `takeRecords(true)` waits until all it sent are read.
  const denials = await attemptDenials(
    args,
    prepared,
    await takeRecords(true),
    straceLog,
    ended.exitCode !== 0,
  )
  denials.violations.push(...(await plantedAtRoot(prepared.wrap.unmasked, args.config.rootWrite)))
  denials.violations.push(...madeKept(prepared.wrap.keptScan, prepared.wrap.unmasked))
  await addHints(args, ended, denials, baselines)
  afterCommand(SandboxManager)
  const { exitCode, timeout, looked, signs } = ended
  const { observed, committed } = prepared.wrap
  // What a server the task asks wrote there may be its own. A committed file
  // kept over the task's version is not, and must not be saved for it.
  const foreign = asksOutside(args.config) ? theirs.filter((p) => committed?.has(p)) : theirs
  const observerSaid =
    observed && exitCode === OBSERVER_FAILED
      ? (signs.observerSaid ?? OBSERVER_OWN_ERROR.exec(signs.partial)?.[1])
      : undefined
  return {
    exitCode,
    durationMs: Math.round(runTime() - start),
    stdout: ended.stdout,
    stderr: ended.stderr,
    violations: denials.violations,
    ...(foreign.length === 0
      ? {}
      : {
          foreignOutputs: foreign.map((p) =>
            path.resolve(args.cwd, path.relative(baselines.cwd, p)),
          ),
        }),
    ...(typeof proc.signalCode === 'string' ? { signal: proc.signalCode } : {}),
    ...(timeout.timedOut() ? { timedOut: true } : {}),
    ...(timeout.sigkilled() ? { killedAfterGrace: true } : {}),
    ...(ended.left || denials.left ? { leftRunning: true } : {}),
    ...(ended.exitedBeforeStop ? { exitedBeforeStop: true as const } : {}),
    // Linux: the task's CPU and peak never reach this wait. bwrap runs it
    // in a pid namespace (`--unshare-pid`), and what the namespace's
    // processes used is not folded into bwrap's usage: a 500 ms busy loop
    // read 2 ms under it and 510 without the flag, and the peak read was
    // vx's own high-water mark, inherited at exec (a sandboxed `true` from a
    // 300 MB vx: 353 MB; B-3). So the tree is looked at while it runs
    // (`watchTree`), for its peak, and vx's observer in the box says
    // the CPU at the command's end (`cpuInBox`).
    // macOS's `sandbox-exec` execs the command, so its usage is the task's:
    // the CPU whole, the peak its largest process's alone.
    ...(process.platform !== 'linux'
      ? wholeTree(resourceUsageToCpuRss(proc.resourceUsage()), looked)
      : {
          ...(looked === undefined && denials.cpuMs === undefined
            ? {}
            : { cpuMs: Math.max(looked?.cpuMs ?? 0, denials.cpuMs ?? 0) }),
          ...(looked === undefined ? {} : { peakRssBytes: looked.rssBytes }),
        }),
    ranMs: ended.ranMs,
    mountGone: exitCode !== 0 && (signs.mountGone || BWRAP_MOUNT_GONE.test(signs.partial)),
    tracerFailed:
      straceLog !== undefined &&
      !timeout.timedOut() &&
      (observed
        ? observerSaid === OBSERVER_CUT_SHORT
        : signs.straceSpoke || STRACE_OWN_ERROR.test(signs.partial)),
    ...(observerSaid === undefined || OBSERVER_LOST.test(observerSaid)
      ? {}
      : observerSaid === OBSERVER_CUT_SHORT
        ? { observerCut: true as const }
        : { observerRefused: observerSaid }),
  }
}
