# `src/sandbox/` — the task sandbox

## `src/sandbox/seam.ts` — the declared sandbox runtime

Core owns `exec.sandbox`: its schema and types (`config.ts`), what a
grant may name, and the seam a run calls through (`src/sandbox/seam.ts`,
`SandboxRuntime` in `types.ts`). Running it is a plugin's: the one
plugin whose `sandbox` field holds a runtime (`@vzn/vx-sandbox`'s
`sandbox()`), set as the workspace loads (`setSandboxRuntime`). A workspace that declares none leaves it as it was:
one program may run two workspaces at once. Core
imports no sandbox and names no plugin (M, 2026-12-20). With none
declared, `vx lock` refuses a task that sets `exec.sandbox`
(`sandboxConfigRefusal`, M 2026-12-20), and a run on a lock taken before
the plugin left loads each task without its `exec.sandbox`
(`orchestrator/projects.ts`); `vx info` says no sandbox plugin is
declared. The package's own bin, `@vzn/vx-sandbox install` (`vx-sandbox/src/install.mjs`),
readies a machine. Core keeps `paths.ts` and `reach.ts` (the write reach a cache
save checks) and lends the plugin its internals as `sandboxHost`
(`host.ts`). Everything below under `vx-sandbox/src/` is the plugin's.

## `vx-sandbox/src/runtime.ts` — sandbox wrapper for per-task isolation

### Purpose

Thin wrapper around `@anthropic-ai/sandbox-runtime` (SRT) for running a
single task inside a filesystem + network sandbox with strict isolation,
for a task whose config declares `exec.sandbox`. The local executor
(`local-executor.ts`) calls `runSandboxed` for the attempt
`executeCachedTask` builds. A persistent task is never sandboxed.

Policy: **fail on violation, no cache for failed tasks.** The sandbox
enforces the declared grants at the kernel level; a task that reads
outside them is denied (bwrap on Linux, seatbelt on macOS), the denial
is reported (vx's own observer on Linux, the unified log on macOS), and a
reported violation inside the project forces a non-zero exit.
`cache.save` only fires when the task succeeded AND no violation was
reported.

### Files

`vx-sandbox/src/runtime.ts` wraps and runs one task (`wrapSandboxedCommand`,
`runSandboxed`: the wrap, the attempt and its retry, the denials read
back). It was one 4,500-line file until 2026-11-23, split by code motion
along its seams; each file below imports only those under it, so no
import cycle holds them together:

- `vx-sandbox/src/session.ts` — the run's SRT session: `initSandbox`,
  `resetSandbox` (deferred while a server runs), `probeSandbox`'s memo,
  `releaseBridges` (a task's end), `wrapForTask` (the per-task config a
  wrap holds), and the host helpers SRT runs (the no-op deny scan, the
  env-cut socat) and a hermetic task's reads.
- `vx-sandbox/src/probe.ts` — the checks behind `probeSandbox` and their
  reasons in the user's terms (`unavailableReason`, `socketPathRefusal`,
  `thrownReason`).
- `vx-sandbox/src/trace.ts` — the Linux tracer: the command's own process group
  under vx's observer or strace (`ownGroupCommand`), which one this host
  can run (`traceFor`, `untracedReason`), and SRT's store records
  collected per command (`collectRecords`).
- `vx-sandbox/src/bridges.ts` — a task's own proxy front (`ownProxy`) and the
  Linux port bridges (`localBinding` out, loopback `network` ports in),
  closed with the task (`closeTaskNet`).
- `vx-sandbox/src/tmp.ts` — a task's own TMPDIR and the temp files the
  process's `exit` removes.
- `vx-sandbox/src/machine-proxy.ts` — `ALL_PROXY`, which the runtime does
  not read, handed to it as the proxy above its own; a machine with only
  a SOCKS proxy is told once that it is not used.
- `vx-sandbox/src/grants.ts` — `resolveSandboxConfig`, grant expansion, the
  canonical baselines.
- `vx-sandbox/src/seatbelt.ts` — the macOS profile rules vx adds to SRT's.
- `vx-sandbox/src/hints.ts` — the notes beside a failure's denials (`addHints`).

Three more companions, split 2026-09-09 as pure code motion:

- `vx-sandbox/src/violations.ts` — the Linux trace pass, over the observer's
  lines or strace's, which share a shape (`deniedCalls`,
  `parseStraceViolations`; a call's result is read at its line's end,
  never from an argv string that spells one; `observedWrites` for the
  observer's write lines), the seatbelt record description, and the
  report filters (`reportableViolations`: inside the project, a
  withheld linked package, or a write that landed through a widened
  grant anywhere, minus loopback noise, minus the task's `ignore`).
- `vx-sandbox/src/binds.ts` — write grants as bwrap can honour them
  (`bindableWrites`), read grants punched around the write grants
  inside them (`punchWritePaths`), and the SRT custom config.
- `sandbox/paths.ts` — `toRealPath`, `absolutize`, `atOrUnder`,
  `isUnderAny`, `sandboxReads`, `unique`, `grantAlternatives`,
  `unmountable`, `nameDir` / `wildcardAt` / `globOf` (a project
  directory whose name holds a wildcard, read as a name), `isCredential`
  (a credential-store path no hint grants).
- `vx-sandbox/src/deny-scan.ts` — `scopedMandatoryDenies`: SRT's mandatory
  write denies (`.bashrc`, `.mcp.json`, `.vscode/`, `.git/hooks`, …),
  found within each task's write grants instead of the whole root.
- `vx-sandbox/src/srt-seccomp.ts` — the path of SRT's vendored `apply-seccomp`
  per architecture (`Bun.resolveSync` into the SRT install), apart from
  `seccomp-helper.ts` so only a sandboxed run resolves it.
- `vx-sandbox/src/seccomp-helper.ts` — `applySeccompPath` and `observePath`:
  SRT's Linux `apply-seccomp` helper and vx's own observer, run in place
  from the plugin's install. SRT looks beside its own files, then under
  `npm root -g`; the compiled vx of 0.0.655 bundled SRT's JS without its
  `vendor/`, found none, and a refused write was reported by nothing.
  Since the sandbox is a plugin (2026-12-20) both are files of the
  workspace's install, never embedded in vx, so nothing is copied out
  (`compiled-sandbox.unsafe.test.ts` compiles vx as the release does and
  runs a sandboxed task). `embeddedBinaryPath` still hands back a copy
  where an install dropped the file's mode. vx runs these helpers
  outside the sandbox (the observer's probe, vx-measure), so a write
  grant at or inside their folder is refused (`refuseStoreWrites`), and
  one above it lays the folder back read-only (`helpersUnderWrites`).
- `vx-sandbox/src/observe/vx-observe.c` — the observer (§ The observer), with
  the two binaries built from it (`scripts/build-observe.ts`) and
  `source.sha256`, the source they were built from.

#### The mandatory-deny scan, scoped (B-40)

On every wrap SRT walked `process.cwd()`, the workspace root, with
`rg --max-depth 4` (depth 3, files one level deeper; a named directory
such as `.idea` or a repository's `.git/hooks` one level less deep) for
names a task must not write, and kept a hit only
inside an allowed write path (the rest is read-only under `--ro-bind /
/` already). On 1,090 packages that walk was half of a sandboxed run's
wall time (25.4 s → 14.7 s once scoped; interleaved, min of 3). vx now
starts SRT with `mandatoryDenySearchDepth: 1`, so SRT lists only the
root's entries, and each wrap adds the denies `scopedMandatoryDenies`
finds under the task's write grants (SRT's default write paths
included) to `denyWrite`. A deny is the hit or one of its ancestors, so
every hit that counts lies under a write path. It runs per task and is
never cached: it decides refusals. It is stricter than rg: it walks
into `node_modules` and counts a symlink by its name, so such a file inside a write grant is refused where rg missed it.
A deny whose path holds a glob character reaches SRT marked literal
(`literalReadPaths`), and a root with one keeps SRT's own depth-3 scan. `sandbox-deny-scan.unsafe.test.ts` holds the binds
equal to SRT's whole-root scan for three grant sets.
Both take the process's cwd for the root, so a run with a sandboxed
task moves vx there before its first task (`standAtRoot`) when it was
started below it, and back at its end. SRT also denies its
names in that cwd, and bwrap makes each one missing on the host to mount
over: a run started in a project whose root file grant binds it writable
(`tsconfig.tsbuildinfo`) had `.bashrc`, `.vscode` and the rest come and
go in the user's folder during every task, and a task whose `inputs`
held them was never saved (2026-12-10).
A deny binds only a file that exists, so one of these names the task
makes inside its grant (a missing `.mcp.json`) is judged after it: the
scan runs again and a new hit outside `node_modules` fails the task
(`madeKept`, 2026-12-14). vx removes nothing: the user may have made it. On 3,000 packages under the grant the second scan costs
~23 ms.
A failed task's write one of these denies refused gets a note naming the file
(`keptReadOnly`): a task whose grant held a `.bashrc` failed with the
tool's `Read-only file system` alone (2026-12-10). A repository's own
`.git/config` is the one such file a grant lifts, so its note names
`allow.gitConfig` (it said no grant could, 2026-12-12). The workspace's
own `.git` is a wall no grant binds, so `gitConfig` never reaches it.

SRT still spawned its `rg` on every wrap for those root entries, and
cannot skip it. At depth 1 a hit lies in the root, which SRT keeps only
inside a write grant, where the scoped walk already reaches, so vx hands
SRT `true` as its ripgrep command (B-75): the spawn's 3.8 ms is 1.0, and
100 sandboxed `true` tasks at concurrency 1 run in 3.50 s against 3.95
(−4.4 ms a task, interleaved, three rounds). Since B-92 the command is
an empty file that cannot be exec'd: `posix_spawn` refuses it (ENOEXEC)
in 0.32 ms against `true`'s 1.06, SRT reads the refusal as an empty
scan, and its dependency check (`Bun.which`) still finds the file. SRT
runs it outside the sandbox, so it lives in this user's own 0700
directory under the OS temp dir (`vx-noscan-<uid>`), never in the shared
`/tmp/claude`. One per user, not per process (B-93): a `mkdtemp` one per
process outlived every SIGKILLed run, and the exit hook that removed it
also fired under a test's emitted `exit` with the process going on. A
directory at the name with another owner or group or other bits (a link
reads 0777), or a file there that is not empty or not executable, is
refused for `true` (`sandbox-noscan-dir.unsafe.test.ts`). The
availability probe hands SRT's dependency check that file made anew if
a temp cleaner took it, not the path SRT's live config holds
(`sandbox-noscan-gone.unsafe.test.ts`). The OS temp dir can itself be
one every task may write (an agent's shell sets `TMPDIR=/tmp/claude`,
which SRT binds writable into each), and there a task rewrote the file
and the next wrap ran it unsandboxed. So its directory, and the socat
wrapper's (whose file is granted back read-only: it is the task's side of
the proxy bridge too), are walled from every task
(`sandbox-host-helpers.unsafe.test.ts`).
100 sandboxed `true` tasks at concurrency 1: 2,846 ms against 2,721
(min of 8, interleaved; medians 2,948 and 2,812). The parity rows arm
SRT as vx does, with a root entry (`.ZshRC`) only a scan finds.

`allow.gitConfig` is read by SRT from the run's config only, so a run
with a task that grants it sets `allowGitConfig` per wrap, one wrap at a
time, as it does the unix-socket lift, and the scoped scan leaves that
task's `.git/config` hits out (B-41). Before, the flag vx passed per task
was never read and `.git/config` stayed read-only to every task.

### User-facing config

The task declares its sandbox policy under `exec.sandbox` in
`vx.config.ts` (the `SandboxConfig` type, exported from `src/config.ts`).
It is capability-shaped, not a mirror of SRT's own config: one vocabulary
says what a task may do, and this module translates it per platform.

```ts
exec: {
  command: 'bun test',
  sandbox: {
    allow: {
      read?: string[]         // paths or globs
      write?: string[]        // paths or globs; a write grant is readable too
      network?: true | string[]
      systemInfo?: string[]   // sysctl names, macOS
      unixSockets?: true | string[]
      localBinding?: boolean | readonly number[]
      machLookup?: string[]   // macOS
      machRegister?: string[] // macOS
      pty?: boolean
      gitConfig?: boolean
      writeRoot?: boolean     // the root's own project: the root bound writable, its walls kept back
    },
    deny?: { network?: string[] },
    ignore?: { read?, write?, systemInfo?, network?, machLookup?, operations? }, // what to leave out of the report
    weakerWhenNested?: boolean,       // Linux
    weakerNetworkIsolation?: boolean, // macOS
    hermetic?: boolean,               // refuse reads outside the workspace too
  },
}
```

Paths resolve relative to the project directory, are used as-is when
absolute, and expand `~` against the user's home. Globs are accepted:
macOS passes the pattern into the policy (so it matches files created
during the run); Linux expands it at task start, because a grant there is
a mount. `<dir>/**` and `<dir>/**/*` collapse to `<dir>` on both, so
`read: ['**/*']` lets a task list its own cwd. A glob matches exactly
what it says, read or write, on both (2026-12-11): `src/*` over the
folder `src/sub` gives its entry, never what is inside, as seatbelt's
exact match does. Linux makes such a folder empty and read-only where
nothing else shows it (`globEntries`). `src/**` names the contents.

There is **no inheritance** from `.vx/workspace.ts`, and nothing is
derived from `cache`. The single grant core makes is dependencies:
`node_modules` for the project and the workspace root, plus the real path
of every workspace package symlinked into them, and into theirs in turn
(pnpm and Bun link a dependency's own under it) — a project never names a
sibling to import what its `package.json` depends on. A link back to the
task's own project, or to a directory holding it, is dropped (compared
canonically): npm and Yarn link every package at the root, and following
that link re-granted the whole project past its `allow.read`.

#### What SRT's config cannot carry

`localBinding`, `unixSockets`, `machLookup`, `machRegister`, `weakerNetworkIsolation` (its
`trustd.agent` lookup) and `systemInfo` do not reach
SRT as config, and neither does a `network` domain list. The first four exist as fields, but `sandbox-manager.js`
(0.0.75, still 0.0.83) reads them off the config given to `initialize()` and never off
the per-call one, so a per-task grant is silently dropped; `systemInfo`
has no field at any level (each name becomes both a `system-info` and a
`sysctl-read` rule: Bun reads `hw.optional.neon` as a sysctl). vx is per-task by definition, so it appends
the corresponding SBPL rules to the END of the seatbelt profile SRT
generated — last-match-wins is the only position where a rule of ours
outranks one of SRT's. Measured 2026-09-05: the same rules injected after
the `(deny default …)` header are inert in both directions. Filesystem
grants still go through SRT's config, where they also work on Linux, bar
`gitConfig`: SRT reads `filesystem.allowGitConfig` only at `initialize()`
too, and vx adds no rule for it, so it is inert.

The `network` case has no such workaround: SRT runs ONE filtering proxy
per run and checks every request against `config.network.allowedDomains`
from `initialize()` (`sandbox-manager.js:238` in 0.0.76). `run()` therefore arms it
with the union of every domain any sandboxed task declared. Every
sandboxed task is handed that proxy, so a task that declared no domains
reached the union until 2026-11-06. `deniedDomains` is handed to SRT
empty: each task's front refuses its own `deny.network`; the run's
proxy refused the union of every task's denies to every task until
2026-11-06 (B-21, schema.md § `exec.sandbox`). SRT cannot tell tasks apart: its filter hears a host
and port, and the command's name rides in the proxy username, which the
sandboxed process writes, so one task could claim another's list.

So in a run whose proxy allows any host, each task with a network list,
or none, gets a front of its own
(`task-proxy.ts`, built from SRT's own proxy modules): it filters by the
task's lists and passes what it allows on to the run's proxy as its
parent, which applies the union and its address guard again. The socket
the task was given is what names it. Linux: the front listens on a
socket in the task's tmpdir, bound over SRT's bridge path after the
root's read-only bind (a bind before it is masked). macOS: it listens on
a loopback port of its own, and the task's proxy variables and profile
name it in place of the run's. A refusal is recorded as SRT's own
violation line. `network: true` keeps the run's proxy. A task the front
cannot take fails instead of running on the run's proxy.

### Public surface

```ts
// SandboxAvailability, SandboxedRunArgs, SandboxedRunResult: core's seam
// types (src/sandbox/types.ts, § the sandbox half of a request)
export function probeSandbox(opts?: { weakerNested?: boolean }): Promise<SandboxAvailability>
export function initSandbox(opts?: {
  allowedDomains?: readonly string[] // the run's union
  deniedDomains?: readonly string[] // every task's deny.network: checked, never handed to SRT
  allowAllUnixSockets?: boolean // some task asks; the lift is set per task's wrap
}): Promise<void>
export function resetSandbox(): Promise<void>
// The upper-case names SRT sets over a task's own (§ The environment SRT sets)
export const SANDBOX_SET_ENV: ReadonlySet<string>
// `vx lock`: the first task whose network entry the runtime would refuse, named, or undefined
export function networkPatternRefusal(
  projects: Iterable<{ name: string; config: ProjectConfig }>,
): Promise<string | undefined>
// why sandboxed tasks run untraced (no observer and no working strace), or null; `vx info` says it
export function untracedReason(): Promise<string | null>

// ResolvedSandboxConfig and SandboxViolation are exec's (the executor contract)
export function resolveSandboxConfig(
  cfg: SandboxConfig,
  projectDir: string,
  walls?: readonly string[], // canonical dirs a glob's hits stop at (sandbox/request.ts `wallOff`)
  root?: string, // the workspace root: a relative grant leaving the project is spelled from it
): ResolvedSandboxConfig
// scratchWrites judged, the mountless reported once each; the scratch returned
export function pendingWriteGrants(config, fs, anchors, within): string[]

export function runSandboxed(args: SandboxedRunArgs): Promise<SandboxedRunResult>

// The wrap without the run: the sandboxed command line, the tag its
// violations are reported under, and the canonical baselines it was
// built from. What an executor running the command ITSELF needs.
export function wrapSandboxedCommand(
  args: Pick<SandboxedRunArgs, 'command' | 'cwd' | 'forwardArgs' | 'config' | 'env'> &
    Pick<SandboxedRunArgs, 'baseAllowRead' | 'baseDenyRead'> & { server?: boolean },
): Promise<{
  wrapped: string
  tag: string
  taggedCommand: string
  srtCommand: string
  baselines: CanonicalBaselines
  forwardsSignals: boolean // the command reads its polite signals off fd 3 (item 752)
}>

// Release the port bridges a tagged run held. Paired with the wrap above:
// runSandboxed does it itself, a caller that wrapped must do it.
export function releaseBridges(tag: string): void

// A thrown value as a line a user can read — an FS refusal keeps its
// errno, anything else its message. The sandbox never reports a stack.
export function thrownReason(err: unknown, what?: string): string
// The probe's verdicts as one line each: a failed start, missing
// dependencies, a temp dir too long for the socket path or one the
// runtime cannot carry unquoted.
export function unavailableReason(exitCode: number | null, stderr: string): string
export function socketPathRefusal(tmpdir?: string, taskTmp?: string): string | undefined

// The port bridge (Linux; § Port bridge)
export function bridgedPorts(c: Pick<ResolvedSandboxConfig, 'localBinding'>): number[]
export function portBridgeSocket(tag: string, port: number): string
export function portBridgeInner(ports: readonly number[], tag: string): string
// the in-sandbox proxy wait and the dial script, with vx's own grep, sleep and socat
export function proxyBridgeWait(): string
export function portDialScriptText(socat?: string, grep?: string): string
export function portBridgeHostArgv(tag: string, port: number): string[]

// macOS: the per-task seatbelt rules vx emits, and a path refused, never escaped
export function macProfileRules(c: ResolvedSandboxConfig): string[]
export function sbplResolvedPath(value: string, field: string): string

// sandbox/paths.ts: the wildcard alphabet of a GRANT. Smaller than
// util/paths.ts's BUN_GLOB_WILDCARDS on purpose — a grant's braces are
// expanded first, so one left is escaped and literal (scanned, it would
// match nothing before the task writes). The request builder reads it to
// decide whether an output grant is a glob.
export const MOUNT_WILDCARDS: RegExp
export function isMountableLiteral(grant: string): boolean
// a literal grant naming a directory: `dist/`, `dist/.`, `dist/..`
export function namesDirectory(grant: string): boolean
// Linux: a directory whose name holds a wildcard, recorded as a name
// (`packages/[legacy]/`); the index of a grant's first wildcard past one,
// and an absolute pattern as Bun.Glob reads it (that name escaped).
export function nameDir(dir: string): void
export function namedHead(p: string): string
export function wildcardAt(grant: string): number
export function globOf(pattern: string): Bun.Glob
// The grants one declared grant stands for: braces expanded as a task
// glob's are, and an escaped brace or comma in a literal read as itself.
export function grantAlternatives(grant: string): string[]
// Why no sandboxed task can run in `dir` (a line break, a Linux backslash
// or `/dev`, which the sandbox mounts afresh, a macOS wildcard), with the
// rest of the message; null when it can.
export function unmountable(dir: string): { why: string; rest: string } | null
// Linux: `dir` is under `/dev`, which the sandbox mounts afresh. A deny
// there is dropped (the fresh `/dev` hides it; bwrap's remount failed every
// task), and a temp dir there refuses a sandboxed task.
export function replacedBySandbox(dir: string): boolean
// The one path a grant names: a literal, or one whose only brackets are
// escaped (`out/\[id\]` names `out/[id]`); undefined for a pattern.
export function namedPath(grant: string): string | undefined
// A path with its existing prefix realpath'd and the rest re-appended.
export function toRealPath(p: string): string
// toRealPath for one judgement of a finished task's records: each path once.
// Without `throughDangling`, a link to nothing stays as spelled.
export function realPathOnce(throughDangling?: boolean): (p: string) => string
export function absolutize(p: string, cwd?: string): string
// `p` is `dir` or below it, by path (a name-prefix sibling is not): the
// one copy of the check the sandbox code makes.
export function atOrUnder(p: string, dir: string): boolean
export function isUnderAny(abs: string, allow: Set<string>): boolean
// Whether a sandboxed task may read a file: no denial, or a read, write or
// baseline grant, at or above it, and so for each link on its way where the
// link lies (the shell verdict asks it).
export function sandboxReads(sandbox: ExecuteSandbox, file: string): boolean
export function unique(arr: readonly string[]): string[]
export function localBindingOn(c: { localBinding?: boolean | readonly number[] }): boolean
// The host loopback ports a `network` list names (`localhost:4173`,
// `127.0.0.1:4173`, `[::1]:4173`): relayed into the namespace on Linux,
// allowed by name in the profile on macOS.
export function loopbackPorts(network: true | readonly string[] | undefined): number[]

// sandbox/binds.ts: the binds a write grant becomes on Linux (a file grant
// widened to its directory), and a read grant cut around the walls a
// project stops at (item 1010). The request builder refuses a write bind
// that would hold a wall and punches the read grants.
export function bindableWrites(paths: readonly string[]): string[]
export function punchWalls(readPath: string, walls: readonly string[]): string[]
// The input files (workspace-relative) no read, write or baseline grant
// of the request reaches, canonical. A wildcard grant reaches its literal
// head, a write grant what it names; `ignore.read` leaves one out. A
// linked input is reached when every link on its way is readable where it
// lies, and its target too (`sandboxReads`).
export function keyedOutsideGrants(
  sandbox: { baseAllowRead; baseDenyRead; config },
  workspaceRoot: string,
  rels: readonly string[],
): string[]
// The declared outputs no `allow.write` grant covers, spelled from the
// project, each with the grant to suggest: judged by the output's literal
// head, as written and through links; a glob grant reaches its head.
export function outputsOutsideWrites(
  write: readonly string[],
  outputs: readonly { base; globs }[],
  projectDir: string,
): { shown: string; grant: string }[]
// The folders an input glob takes whole (`src/**`, no negation inside)
// that hold refused inputs, each with its files: granted as one, since a
// grant per file refused the run again on the next new file. The
// project's own `**` (no negation) names the project, `.`; a workspace
// glob over the root names no folder. A negation taking back a nested
// project whole is no negation here: the nested project is walled from a
// grant above it (vitejs/vite's src fixtures). A refused file inside a
// nested project names that project's folder. What the folder holds
// (a `.env` too) changes nothing: a grant means what it says.
export function inputFolders(
  unseen: readonly string[],
  inputs: readonly { base; globs }[],
  projectDir?: string,
  nested?: readonly string[],
): Map<string, string[]>
export function punchWritePaths(
  readPath: string,
  writePaths: readonly string[],
  whole?: { cwd: string; dirs: Set<string> }, // filled with the large folders left one mount
): string[]
// Linux: the links a punch handed over as read grants, taken out of
// `allowRead` as `[text, at]` and laid by vx with `--symlink` before
// bwrap's `--` (a grant in `granted` is left as it is)
export function punchedLinks(
  granted: readonly string[],
  allowRead: string[],
): Array<[string, string]>
export function withPunchedLinks(wrapped: string, links: ReadonlyArray<[string, string]>): string
// The write globs that matched nothing at the start, split by whether a
// bind holds their directory (below, "A write grant that mounts nothing");
// one a write bind holds is in neither
export function scratchWrites(pending, fs, anchors): { scratch: string[]; mountless: string[] }
// The directory a write glob's matches land in: its head's
export const globDir: (glob: string) => string
// The SRT customConfig: the baselines merged with the resolved block
export function buildCustomConfig(args, baselines): SrtCustomConfig
// Linux: SRT's bwrap line with its --tmpfs masks remounted read-only, the
// deepest one a scratch glob's directory lies in left writable, and so is
// `allow.writeRoot`'s root (`writable`), whose own bind lies over its mask
export function readOnlyMasks(
  wrapped: string,
  scratch?: readonly string[],
  writable?: string,
): string
// Linux, `allow.writeRoot`: the root's walls laid after its bind over its
// mask (`.vx` read-only, the rest a tmpfs), the read grants inside them and
// the root's config files on top; SRT's masks of config files the root
// lacks left out (bwrap made each on the host), returned as `unmasked`: one
// the task makes is removed and fails it (runtime's `plantedAtRoot`). No
// root bind in the line: refused, never laid open
export function withRootWalls(
  wrapped: string,
  rootWrite,
  reads: readonly string[],
  after?: { tag: string; mounts: readonly string[]; links: readonly string[] }, // what vx lays after the walls
): { wrapped: string; unmasked: string[] }
// `allow.writeRoot`: the root's config files SRT keeps read-only, there and not
export function rootConfigPaths(root: string): { present: string[]; missing: string[] }

// sandbox/violations.ts: what a trace or a seatbelt log reports
export interface DeniedCall {
  syscall: string
  rawPath: string
  errno: string
  read?: true // a read that succeeded (`reads`)
  writes?: true // an openat whose flags ask to write or create
  dir?: string // the dir a relative rawPath was opened from, after a chdir
}
export function deniedCalls(text: string, cwd?: string, reads?: boolean): DeniedCall[] // strace lines, split calls paired; paths follow each chdir from cwd; reads: successful opens too
// vx's observer's write lines (`W <call> "<path>"`) as the records `refusedWrites` judges
export function observedWrites(trace: string, permitted?): string[]
// the same, with the records whose path went through no link at the call
export function tracedWrites(
  trace: string,
  permitted?,
): { records: string[]; plain: ReadonlySet<number> }
// the observer's `L "<path>"` lines: the folders a command opened to list, each once
export function listedFolders(trace: string): string[]
// the observer's `N "<path>"` lines: the writes whose folder the task found missing
export function missingFolderWrites(trace: string): Set<string>
// the observer's `T "<path>"` lines: the opens that truncate, which no touch makes
export function truncatedWrites(trace: string): Set<string>
export function parseStraceViolations(
  log, // the trace's path, or `{ text }` already read
  args,
  baselines,
  widened?,
  live?, // the folders a read pattern bound whole: a file made there later is reported when read
  startedAt?, // a file born since is the task's own: `ignore` may name it
  mounts?, // as `refusedWrites` takes it
): Promise<SandboxViolation[]> // widened: `widenedEntries` at task start; with neither, no read parse. Judges each distinct call once and yields every 500: a worker's heartbeat is not held
export function reportableViolations(
  violations: readonly SandboxViolation[],
  opts: {
    within: string
    linked?: readonly string[]
    own?: readonly string[] // the task's temp root, SRT's write paths: a `landed` write there is its own
    config: ResolvedSandboxConfig
  },
): SandboxViolation[]
export function refusedWrites(
  records: readonly string[],
  writable: readonly string[],
  scratch?: readonly string[], // pending write globs a write may land under; one left in the scratch at the end is reported
  readable?: readonly string[], // what the sandbox mounts readable: a mkdir, openat2 or timestamp change there wrote nothing
  widened?: { entries; granted }, // `widenedEntries` at task start and the write grants: a write there is judged by the grants
  cwd?: string, // the task's cwd: a mkdir of it or above it wrote nothing (bwrap made the path)
  host?: { missing; truncated? }, // this run's records, and the paths whose folder the task found missing (`N` lines): missing here too, none the task asked to make, wrote nothing; the paths it opened to truncate (`T` lines): no touch's open
  denies?: readonly string[], // the sandbox's folder denies: a write grant above one binds nothing in it
  failed?: boolean, // the command failed: a refused touch in its own project gets a hint then
  laid?: ReadonlySet<string>, // the links a grant lays (`laidLinks`): a write through one is through no hidden link
  rootWrite?: { root; walls }, // `writeRoot`'s root and its walls: a write under a wall is refused, whatever binds the root
  unheld?: readonly string[], // the globs of `scratch` no bind holds: a write under one is refused, reported at once
  stages?: readonly string[], // the folders a stage is bound over: a write under one is gone with it
  plain?: ReadonlySet<number>, // the records whose path went through no link at the call: a link there now came later
  mounts?: readonly string[], // where write grants spelled through a link were mounted: a path that stays in one is through no hidden link
): SandboxViolation[]
// the writes refused past the wall, as paths: a failed task's hint
export function refusedWritesOutside(violations, opts: { within; linked?; config; skip }): string[]
// the reads the wall hid of paths that exist on the host, files first: a failed task's hint
export function hiddenReadsOutside(violations, opts: { within; linked?; config; skip }): string[]
// Linux: the proxy's `deny network-outbound <host>:<port> (<reason>)` records
export function refusedConnections(records: readonly string[]): SandboxViolation[]
```

### How it works

1. **`probeSandbox`** asks SRT whether the platform is supported and
   whether its runtime deps (bwrap, socat and ripgrep on Linux — the
   runtime expands its mandatory deny globs with `rg`; sandbox-exec on
   macOS) are present — a missing one is named with the whole set and
   the install (`dependencyReason`) — then on Linux runs ONE sandboxed
   `true` through
   SRT's own wrapper — bwrap with the runtime's namespace flags plus its
   vendored `apply-seccomp` helper, which creates a nested user
   namespace. A bare `bwrap … /bin/true` passed on hosts where every
   task then failed (root inside a container: the helper's
   `write /proc/self/uid_map` is EPERM under `--cap-drop ALL`); the
   wrapper probe refuses up front, naming the fix (a non-root user, or
   `sandbox.weakerWhenNested: true` on every sandboxed task —
   `run()` probes the weaker mode only when every sandboxed task opts
   in; a refused fresh `/proc` mount, an unprivileged container's or an
   outer sandbox's, names the same field). SRT reads the weaker profile
   from its run-wide config, so the probe and each task's wrap set it
   there for their own span (`sandbox-weaker-nested.unsafe.test.ts`;
   passed per call until 2026-11-13, it did nothing). Memoized per mode. A throw from the runtime itself is the same
   one-line verdict, and one about its own temp files (the observer
   directory and the bridge sockets live under `os.tmpdir()`; the strace
   log beside the task directories, which every sandbox replaces with its
   own, since a concurrent task read it there, L-25) names the knob: the sandbox runtime needs a writable
   temp directory and the one it has is not one, point TMPDIR at a
   writable directory. The probe also refuses up front a temp directory
   whose socket path is past the OS limit (`sun_path`, 108 bytes on
   Linux and 104 on macOS; on Linux the longest name is the network
   bridge's, `claude-http-<16 hex>.sock`): past it the runtime said ENAMETOOLONG on
   macOS and "Failed to create bridge sockets after 5 attempts" on
   Linux, neither naming the directory; the verdict now gives the path,
   its length, the limit and "point TMPDIR at a shorter path". It also
   refuses a TMPDIR, or a CLAUDE_CODE_TMPDIR (the parent of the task temp
   directories, which hold vx's own bridge sockets), that is not absolute
   or holds anything but ASCII letters, digits and `. _ - / + @`: the
   runtime pastes the socket path unquoted into the shell script it runs
   in the sandbox and into socat addresses on the host, and vx splices its
   own into bwrap's command line. A `;` hung the run, a space cost every
   task ~7 s and its network proxy, `,` `:` `'` `"` `(` failed "Failed to
   create bridge sockets after 5 attempts", a relative path failed "a
   mount went away", and a non-ASCII letter failed a networked task; the
   verdict names the variable and the path.
2. **`initSandbox`** is called at most once per `vx run`, lazily: the
   first sandboxed execution arms the run's `prepareSandbox` armer
   (sandbox-request.md), which probes and then inits. It calls `SandboxManager.initialize`
   with a deny-all baseline (network blocked, no filesystem allows);
   per-task wrapping overrides those defaults.
3. **`runSandboxed`** is called once per sandboxed task:
   - Prepends a unique `: 'vx-<hash>';` shell no-op to the command so
     SRT's `getViolationsForCommand` can disambiguate concurrent tasks
     with identical commands (it keys by base64 of the first 100 chars).
     On Linux the tag also leads the wrap SRT keys write records by, ahead
     of the proxy-bridge wait every task shares
     (`tests/sandbox-records-key.unsafe.test.ts`).
   - Builds a `customConfig` by merging the baseline (dependency dirs
     and the workspace-root deny anchor) with the user's resolved
     sandbox block, then appends the rules SRT's config cannot carry.
   - Calls `SandboxManager.wrapWithSandbox` to get the wrapped command
     string, spawns it via `sh -c wrapped` — on Linux with the trace
     log on fd 5 for the strace inside — with `sh`, `strace`, and (through SRT's
     `bwrapPath` / `socatPath`) `bwrap` and the network bridge's `socat` resolved on vx's own PATH
     (`util/which.ts`), so neither Bun nor strace walks the task's PATH,
     whose `node_modules/.bin` comes first, for the shell; and
     captures stdout/stderr + resource usage like
     `runner.ts:runCommand`, except that on Linux what bwrap's pid
     namespace used never reaches vx's wait (a 500 ms busy loop read
     2 ms, and the peak read was vx's own mark, B-3): the CPU and peak
     are `watchTree`'s looks at the task's tree while it runs (strace not
     counted), none for a task over before the first look.
   - After `proc.exited`, reads back any violations from the macOS
     system log (vx's own reader, `mac-log.ts`: the runtime's takes one
     record of each piece the log hands it, and lost the rest) AND (on Linux) from the strace log
     the spawn wrote,
     then calls `SandboxManager.cleanupAfterCommand()`. A wrap that
     spawned nothing (a spawn that failed, a stop before it, a macOS
     profile refused for its shape) calls it too, and drops its task
     dir: SRT removes the empty mount-point stubs bwrap made on the host
     (`.bashrc`, `.vscode`, … under a write grant) only once every wrap
     has, and one missed call kept every later task's stubs until the
     reset. A held `localBinding` port is refused before the wrap.
   - On Linux, an attempt whose stderr holds a line of strace's own
     (strace names itself by its argv[0], `/usr/bin/strace: …`) is run
     once more unless it timed out or the run is stopping: the trace
     stopped short, and under `--seccomp-bpf` (which implies
     `--kill-on-exit`) a dying strace SIGKILLs the task (exit 137; M-18).
   - On Linux, every task the run's proxy bridge reaches waits, in front
     of its command, until SRT's in-sandbox proxy bridges (`socat TCP-LISTEN`
     on 3128 and 1080, started in the background) listen, read off
     `/proc/net/tcp{,6}`, at most ~5 s: its first dial met "connection
     refused" on a loaded box (M-20). A task with no `allow.network` waits
     too: its dial must reach the proxy, whose refusal names the host and
     fails it; without the wait it met the closed port under load and
     passed with nothing reported. The wait costs ~4 ms, the socat's start.
     A bridge that never listens is said on the task's stderr (`[vx] the
sandbox's network proxy bridges (ports 3128 and 1080) did not listen
within 5 s; …`) and the command runs anyway.
4. **Filtering.** Enforcement anchors at the workspace root, but only
   denials on a path inside `reportWithin` (the project) or one of
   `reportLinked` (the linked packages a cached task was denied because
   its key does not answer for them) are reported — every process walks
   from `/` down to its own cwd, and being stopped at the wall is the
   sandbox working. A record with no path (a `system-info` probe) is
   kept. The task's `ignore` patterns are applied last: each list
   silences the operations of its kind, a pattern matching a record's
   target exactly or as a glob — for `read` and `write`, the record's
   canonical path, which the boundary above judges too: a seatbelt
   record named through a link was reported and its pattern, matched
   against the path as logged, silenced nothing. A relative pattern anchors at the
   project, a `~` one at the home directory (kept as written, it matched
   no recorded path, B-13), and a pattern's literal head is canonicalized as the
   records are, so a project reached through a link (macOS's `/var`)
   is silenced where it lands (B-2).
5. **`resetSandbox`** tears down SRT's proxy servers + (on macOS) the
   reader of the system log at the end of `vx run`.

### Platform behaviour

| Platform | Behaviour                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| macOS    | sandbox-exec + Seatbelt. What it refused is read from the system log; we force exit 1 when any is recorded. The profile names paths beside each other in one pattern (`groupProfilePaths`): macOS reads it again at every start, in time that grows with the square of its paths. A grant that names a link holds the link itself too, which macOS asks for first. A task may list each directory above a grant inside the workspace, and each a glob grant names (`darwinAncestorRules`), as Linux's mounts allow: `../vx-*/package.json` globbed from `..` was EPERM on macOS only (2026-10-17). Seatbelt shows such a listing whole, where Linux shows only what it mounted: the task sees its siblings' names, never their data. Not the workspace root: Bun read the root `package.json` it saw there.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Linux    | bwrap mount namespaces. Denied paths are structurally invisible → child sees `ENOENT`. The command runs under vx's observer (§ The observer); what follows is the strace form, kept for where the observer cannot run. The command runs under `strace -DD -f --seccomp-bpf -e trace=openat,?open,execve,?access,faccessat,?faccessat2,?readlink,?readlinkat,chdir,fchdir,clone,…` INSIDE the sandbox and the trace is parsed for denials against the task's own baselines, each relative path resolved against the cwd its process had (`chdir` followed per process, a child starting in its parent's; B-61) (`--seccomp-bpf` keeps the ptrace stops to the traced calls; without it every syscall stopped and a stat-heavy task ran many times slower — the cache perf baselines failed on the Linux job for that reason until 2026-09-09; strace < 5.3 gets the slow form). Inside, strace follows the command alone: wrapped around bwrap it followed the namespace's setup too, and a sandboxed `true` cost 41 ms against 30 (min of 40, A/B interleaved, A/A within 2 ms; B-11). It writes to the host's log through fd 5, which the command's shell closes first. It is started from a fresh fork of the shell, with SIGINT and SIGQUIT put back (an async list starts with them ignored, and a task's `trap … INT` would never fire), because `-DD`'s process waits for ANY child to hear the tracer attached: an inherited one that exited first (the watcher, SRT's network bridges) sent the command on untraced, and its `execve` failed `ENOSYS` under the seccomp filter. `-DD` puts strace off the command's line, so a `sleep 10 &` the command leaves is not a tracee strace waits for; the namespace ends with the command and takes strace along, and a tracee stops at each `openat` until its line is written, so none is lost. The wrapper's `wait` prints nothing: bash reported a job a signal killed on the task's stderr, so a task whose shell died of SIGKILL showed the whole wrapper (X-111). SRT ≥ 0.0.75 also feeds its store on Linux from the seccomp helper's write observer, but judges those reports against the GLOBAL `allowWrite` from `initialize` (empty; the per-task list is in `customConfig`, which the monitor never sees), so every declared-output write arrives as `deny openat <output>`; vx judges those records against the task's own binds (`refusedWrites`, the write grants as bwrap binds them), and what no bind covers is a violation, save a `mkdir` of a directory a bind lies in: bwrap made it to mount the bind, so the call met EEXIST and wrote nothing (`mkdir -p node_modules/.cache/tool` under a grant of `node_modules/.cache/` failed a clean task, 2026-10-03), or of a path that exists inside the sandbox through a read grant (at or under one that exists): `mkdir -p src` under `read: ['src']` failed a clean task the same way (X-82). strace never sees a write: the observer's USER_NOTIF takes precedence over strace's TRACE, so a refused write (`EROFS` under a read-only bind) or one into the anchor's scratch went unreported and a task that swallowed it exited 0 (B-5). The store is a 100-record ring shared by the run, so vx subscribes once and keeps each record for a command still running (`collectRecords`): read at exit, a refused write followed by 150 declared ones was already gone (B-7). The records arrive over a Unix socket vx serves, not with the exit: a task that refused a write and ended at once was seen to exit before its connection was read, so vx gives the event loop two turns first, one to accept and one to read (38 of 200 such tasks, 16 at a time, went unreported). |
| Windows  | Unsupported: vx has no native Windows build or branch (#2227); under WSL the Linux row applies.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

`wrapSandboxedCommand` is the enforcement half on its own — the tagged command under SRT's wrapper, vx's seatbelt rules appended on macOS. A persistent task never runs in it: its config is refused at load when it declares `exec.sandbox` (`config-schema.ts`, M 2026-12-13), since the report reads the trace after exit and a server never exits.

On Linux the command runs in a session, and so a process group, of its own inside the sandbox: `: 'vx-<tag>'; { while read -r s; do kill -s "$s" -- -$$; done; kill -s KILL -- -$$ 0; } <&3 & exec setsid sh -c '<command>' 3<&-`, both tools resolved on vx's own PATH. `sh`, the shell an unsandboxed task runs: it was `bash`, and brace expansion, `[[ … ]]` and `echo 'a\tb'` read one way with the block and another without it where `/bin/sh` is dash (item 964). bwrap's `--new-session` puts the runtime's shells (the proxy bridges' script, the seccomp step's) in one group with the command, and `kill 0` reaches a group's members across the nested pid namespace, so a command that signalled its own group ended the runtime's shell: bwrap exited 143 and the namespace's teardown SIGKILLed the rest mid-trap (item 751). The shell `exec`s `setsid`, which is no group leader there, so it execs without a fork and the command keeps the shell's pid: an exit status and a signal death (137) are the command's, as before. The cost is a `setsid` exec and a second shell, about 3 ms on a 35 ms sandboxed `true` (min of 15, three interleaved pairs). A cancellation reaches the command the same way (item 752): vx's group signal would end bwrap's monitor, and `--die-with-parent` SIGKILLs the namespace, so a `trap … TERM` never ran. The watcher forked before the `exec` reads a signal's name off fd 3, which vx writes for SIGINT and SIGTERM (`signalThrough`, `exec.md`), and signals the command's group, `$$`; SIGKILL at the grace's end still goes to bwrap's group. When fd 3 ends (vx closes it once the task has exited, or vx is gone), the watcher SIGKILLs the command's group and its own, the runtime's shells and bridges, and the namespace's init exits with no child left. bwrap sets `--die-with-parent` in the namespace only after its monitor forks it, so a monitor killed in those milliseconds (a `kill -9` of vx, a task stopped as it starts) left init, the command and its bridges under the host's init, a port held for hours (2026-11-12, `sandbox-lifecycle.unsafe.test.ts` › "a traced sandboxed one-shot task’s children die with vx when bwrap’s parent-death signal missed"). The command runs in the foreground because an `&` command starts with SIGINT ignored, which a shell cannot trap; it does not get fd 3. `wrapSandboxedCommand` says so in `forwardsSignals`, and `runSandboxed` passes fd 3 when it is set.

On Linux the wrapped command is `exec /abs/bwrap …`, behind `GIT_DISCOVERY_ACROSS_FILESYSTEM=${…-1}` for a task whose grants name a `.git` (by the link's name where it is one): every mask and bind is a mount point, and git's discovery stops at one, so such a task read "Stopping at filesystem boundary" (2026-10-03, `sandbox-git-discovery.unsafe.test.ts`). Only such a task: git-aware tools read the variable, vx's own repo probe among them. The bwrap: SRT wrote a bare `bwrap` into a command the task's shell runs with the TASK's environment, so a dependency's `node_modules/.bin/bwrap` ran in its place and the task ran unsandboxed, exit 0; `initSandbox` now hands SRT vx's own paths for `bwrap` and `socat` (B-19). the spawn's shell execs bwrap, so bwrap is vx's own child and its `--die-with-parent` fires when vx dies, a `kill -9` included. The pid namespace then takes every descendant, one that called `setsid` too. Behind a shell that waited on it, bwrap's parent was that shell, which outlived vx, and a sandboxed task's whole tree ran on under init (turborepo#9666; item 801). A one-shot task traced for violations is the same `exec bwrap …`: its strace runs inside (B-11). A persistent task is never traced. strace failing on its own (a stderr line of its own, `strace: …`) ends only the attempt: the task runs once more, with a line saying why, and the second attempt is its verdict — unless the run is stopping (`ExecuteRequest.signal` aborted): its kill already took the children it held, and a retry would be spawned after it (B-36). The second attempt runs in what the first left of `timeoutMs`, not a fresh window: `timeout` bounds the task's whole run (`schema.md`), and a fresh one let a task run near twice its timeout. Its exit is no longer the task's — a tracer that dies leaves the command running untraced — so the line, not the exit, is the sign: the trace stopped short, and a denial after it would go unreported. Inside, the tracer shares the task's pid namespace and uid, so a task can end it or reach its log through `/proc`: the violation REPORT is at the task's mercy, as it never is for enforcement, which is bwrap's mounts. The sandbox kept the first attempt's writes to what it declared, so the second redoes rather than doubles them (STATUS Next 24, `sandbox-tracer-retry.unsafe.test.ts`). A mount gone as bwrap set the sandbox up (`bwrap: Can't …: No such file or directory`: a `docker build` beside the task left a transient mount under /tmp, read from the mount table and gone by its remount; `… remount "…": Invalid argument` when the mount is gone but its directory is not yet) is retried the same way, once: the command never started (`sandbox-mount-race.unsafe.test.ts`). The trace log is the task's own file beside the task directories (L-25), removed once it is read; a second signal's exit (`process.exit`) never reaches that read, so the process's `exit` event removes every log still listed (item 848, `sandbox-runtime.unsafe.test.ts` › "a second signal exit leaves no strace log behind"). A first signal lets the run end and read the log itself (item 849).

A write grant under a directory with SYMLINKED entries (Bun's isolated `node_modules` layout: every package is a link into `.bun/`) punches the read grant into that directory's children, and bwrap mounts a linked child as the directory it points at — inside the sandbox the link is gone and a package resolved through it cannot see the `.bun/` siblings its own dependencies live in (`Cannot find package 'yargs-parser'`, the docs build, 2026-09-05 → 09-09). SRT's config has no `--symlink`, so the punch hands a linked child over by its name and vx lays it as the link it is, before bwrap's `--` and the masks' read-only remount (`punchedLinks`, `withPunchedLinks`): pnpm's Vite template, whose `tsc -b` writes `node_modules/.tmp/*.tsbuildinfo`, failed `Cannot find package 'picomatch'` under the grant the fix line named, and a warning said to move the grant (`sandbox-write-through-link.unsafe.test.ts`). A linked child that points INTO a write grant writes through to it. A write grant spelled through a link in the project (`gen/` over `gen -> real`) resolves to `real`, and SRT skips a sibling link as a write path, so `resolveSandboxConfig` records it (`linkedWrites`) and vx binds the target at the link's spelling itself, last before bwrap's `--` (`linkedWriteBinds`, `withLinkedWrites`); the read punch goes around that bind too. A grant naming a link to a FILE (`out.txt -> build/out.txt`) binds no twin: the file grant's folder bound at the link's folder covered every file beside it, at the project root the whole project, and the task's sources were gone (2026-12-12). The link is laid as a link instead (`linkedReads`), the target's folder bound where it is. A folder grant through a link that dangles (`dist/` over a committed `dist -> build`, `build` git-ignored, in a fresh clone) makes the link's target first, when it stays in the project and out of its walls (`makeLinkTargets`): making `dist/` met EEXIST, and every CI run failed with "a file is there" (2026-12-12). A literal read grant spelled through links in the project (`src/` over `src -> lib2 -> lib`) records each hop (`linkedReads`), and vx lays every one no bound grant above already shows (`readGrantLinks`, through `withPunchedLinks`): SRT binds only `lib`, so `src/a.txt` met ENOENT under its own grant (`sandbox-grant-through-link.unsafe.test.ts`). Under `hermetic` the hops outside the workspace are laid too: a project's `.venv/bin/python3 -> /usr/local/bin/python3 -> python3.13` bound only the last, and the venv's python was "not found" (`sandbox-hermetic.unsafe.test.ts`). A relative grant leaving the project is spelled from the workspace root, walled the same way: `../sh/` over a root `sh -> sh-real` met ENOENT reading and "Directory nonexistent" writing, and the hints said to grant `..` (`sandbox-write-through-link.unsafe.test.ts`). A linked child whose target lies under the deny anchor (the workspace root) and inside no read grant is dropped, not bound: `node_modules -> ..` or `shared -> ../b` under a `read: ['.']` punched around `dist/` bound the root or a sibling no key answers for, where the grant bound whole keeps the link a link into the deny (item 1006's glob hit, through the punch).

Past the kernel's cap on one argument, SRT (0.0.83) moves the mounts to a file bwrap reads through `--args`, and the line starts with SRT's shell, not bwrap. vx's edits of the line (the links above, the masks' read-only remount, staged outputs, the cwd, linked writes) looked for a line that starts with bwrap, so a long profile ran none of them: a write grant in a pnpm store package (vitest's typecheck writes into its own `dist/`) punched ~1,500 store folders, the top `node_modules` lost every package link, and a write over the workspace's mask passed and vanished (2026-12-13). The file's words are put back in the line for the edits (`expandArgsProfile`) and written before the spawn (`collapseArgsProfile`; `sandbox-node-modules-link.unsafe.test.ts`).
They go to vx's own file, `vx-args-<tag>` in the task temp root, removed with the task's bridges.
SRT's line opens its file as `/proc/<vx's pid>/fd/<n>`, and vx is not dumpable, so those entries are root's.
Every such task of another user failed `Permission denied` before bwrap ran (2026-12-14, `sandbox-args-profile.test.ts`).

The strace pass closes the silent-swallow gap on Linux (tools that read
an undeclared path, catch the `ENOENT`, and keep running): the denial is
reported as a violation even though the task exited 0. Trace parsing
pairs `<unfinished ...>` with its `<... resumed>` line, so a denial in a
forked child is reported too — a single-line match dropped those, which
made the violation list incomplete under concurrency. A relative path is
resolved against the cwd its process had moved to: the parse follows
each `chdir` and starts a child in its parent's cwd at the fork (a
thread, `CLONE_FS`, shares it instead), after
the whole pass, since a `vfork` child's lines precede its parent's
`resumed` line. Against the starting cwd, a denial after `cd src` named
a file that does not exist and no `ignore` for the real one matched.
strace's `-y` names the directory on every line, but cost 40% on 2,000
opens (min 240 → 337 ms); the extra stops here cost nothing measurable
(B-61). Without `-y` a call through a directory descriptor
(`openat(3, "f")`) is placed by the traced `openat` that last returned
that descriptor in its process or the one it was forked from; placed in
the cwd, Python's `os.open('f', dir_fd=d)` inside its grant failed the
task as a refused `./f`, and a real denial through one named the wrong
file. A descriptor no traced open returned keeps the cwd. A
refused `chdir` is a denial of its own, a read of the directory: `cd src`
into a directory no grant holds failed with no violation, and
`cd src || …` passed and cached (B-67). An `execve` or an access probe
(`access`, `faccessat`, `faccessat2`) is traced too: a refused
`./gen.sh || fallback` or `test -x src/gen.sh` went unreported. So is
`readlink` / `readlinkat`, judged as a read of the link itself, never its
target: git hashes a link by its target string, and `readlink cfg` read
an input no open showed (a stop costs ~9 µs: 2,000 links 14 → 51 ms,
oxlint and vx itself within A/A noise, 2026-11-08). `rseq` and
`set_robust_list` are traced for the stop alone: strace stops a new
thread at every call until its first traced one, and glibc makes these
as a thread starts (tracer CPU on three test files 16.5 → 11.9 s,
2026-11-17). A hidden
path answers `ENOENT`, as a missing one does, so a probe's `ENOENT` counts
only where the host has the path; `EACCES` and `EPERM` always count. A
missing read under a path that repeats the workspace's absolute path in
the project (`web/tmp/ws/web/node_modules/@swc`) is no violation: a tool
took that path for a relative one, as `next build` does with no sandbox
too. Its folders above the root (`web/tmp/package.json`) count only
beside one that repeats it. A root project at a one-folder path (`/app`)
that holds that folder (`app/`) may read there itself: there only a path
whose folder it meant is there is skipped, and the fix line grants the rest. A
`chdir` is judged as a probe: `mkdir -p gen/deep`, refused at `gen`, then
cds into it, and that `ENOENT` was reported, judged a write (nothing on
the host) and fixed with a file grant `gen` that vx refuses beside `gen/`. The
stat family stays untraced by strace (the observer reports a
stat, § The observer): a stop per stat cost `oxlint --type-aware`
19% (min of 7, 679 → 811 ms) and `git status` 30% (57 → 74), where the
execs and probes cost nothing measurable (688 and 58). Tracing it was tried
again on 2026-10-23 and cost vx's own no-op run 69% (pr-bench, 495 → 835
ms). So under strace `test -e`, bash's PATH search and a tool that stats
before it opens (Ubuntu 26's `cat`, uutils) still go unreported: a read through
the shell (`cat < x`) or any tool that opens first is reported. vx reads no tool's
output to name such a path: a stat no trace records leaves the tool's
own error and nothing else. A task that passes on its
fallback (`existsSync('build.json')` false) is not caught: hidden, the
file answers the same `ENOENT` every run, so the cache replays what the
sandbox built, but the build differs from an unsandboxed one. macOS
reports the stat: seatbelt's `file-read*` deny covers a file's
`file-read-metadata`. A path is
strace's C string, decoded: read raw, `q"t.txt` was cut at `q\` and
`é.txt` named `\303\251.txt`, so the report and every `ignore` pattern
missed the file (B-54). A miss under a grant is the task's own missing
file, not a denial, and is not reported: a read grant's, and a write
grant's (GNU `cp` opens its destination before creating it, tsc probes
its buildinfo; counted until X-63). A grant the sandbox mounts no bind
for permits nothing. Where vx's observer cannot run and without `strace`
on PATH, or one whose `--version` fails, the sandbox still ENFORCES; only
the structured list is lost, and that is said once on stderr (B-51):
before, a task that tolerated the miss passed and cached with no word.
The same holds where strace is present but may not attach (Yama's
`ptrace_scope` 2 or 3, a container's seccomp profile): `--version`
answers there, so detection also traces `true` once per run with a
task's own flags (about 9 ms), and a refusal means no tracing, said once
on stderr. Before, every sandboxed task failed twice on
`attach: ptrace(PTRACE_SEIZE…): Operation not permitted` (B-18). A
probe that exits 0 having said something of strace's own counts too:
a strace that cannot check the seccomp filter's order (it is itself
traced) says `check_seccomp_order_tracer: …` and traces on without the
filter, and inside the sandbox that line was the retry key, so every
sandboxed task ran twice. Then the plain form is probed and used if it
is quiet; if it speaks too, tasks run untraced, said once (B-64).
The memo is the probe's promise, not its answer: a wave of tasks that
started together each ran their own probe before the first answer
landed (`sandbox-run-direct.unsafe.test.ts` › "tasks that start together
ask once").

A task that failed with nothing to show gets vx's own notes beside the
failure, each a `SandboxViolation` marked `hint`: the cwd it cannot read
(the one denial macOS never logs), a
dependency read through a withheld link. They are shown with the denials
and never counted as one, so the `(N sandbox violations)` label and
fail-on-violation count denials only. The cwd note
asks whether a read grant covers the cwd, and on Linux also whether one
lies inside it: bwrap builds the path to a bind, so the cwd lists, and a
root's `read: ['.']`, bound as its children around the walls, drew the
note on every failure (B-20). On Linux a write grant covering the cwd
counts as a read: its bind reads too, and `write: ['.']` or `writeRoot`
drew the note on a task that read its sources. A grant only inside it (the project's
`node_modules`, a file) gets the Linux note instead, naming what the cwd
lists: `bun test` and Vitest scan it, find no test file and fail with no
read to report. It is said beside reads refused in the cwd too when the
sandbox declares no read there (`sandbox: {}`): Vitest's one traced read
(`package.json`) was named alone, and only the run after its grant said
the cwd lists empty. Writes refused in the cwd may stand beside them:
`vite build` was named its `package.json` read and its
`node_modules/.vite` lock, and with both granted failed on an untraced
stat with no note. Nor does a note on writes refused outside the project
silence it: `biome lint src`, its config reads granted, failed on an
untraced stat of `src` beside only its refused `~/.cache/biome` write.
Nor does the note on reads hidden outside the project: Vitest, its
`package.json` granted, was told only of the root's it walked up for.
After them, on Linux, a failure names each folder it listed (the
observer's `L` lines, `O_PATH` opens left out) that its mounts show only
in part, with what it hid: never one outside the walls, nor `.git`, a
walled path, a credential or a path the hidden-reads note names among
what it hid, nor the cwd or under it once its note is said. A glob grant
shows each folder on the way to what it may match. The grant named is
the deepest folder's, never the workspace root's (it reads every
project). At most 64 folders are read, after the cheap tests on the
traced paths: a failed shard may list thousands, and each `realpath`
holds the loop a DTE worker's heartbeat needs.
Two notes come on a pass of a task with `inputs`. One: its sandbox
declares no read in its cwd and grants none covering it, so it saw that
cwd empty. `node --test` there found no test file, exited 0, and the
hollow pass was saved under a key folding files it never saw. Two: it
looked for a workspace file the wall hid (vite and a root
`postcss.config.js`). A task on Linux gets a third: it listed a folder of its
project the sandbox showed in part, hiding its inputs: a cached task's
keyed files (`TaskInputs.files`, handed over as `keyedFiles`), an
uncached one's input files, resolved only then (`ExecuteSandbox.inputFiles`). With only
`go.mod` granted, the fix line for its first read, `go build ./...`
found no package, built nothing and passed. Each is a run warning,
`[vx] <task>: …`, counted in the footer: `vx run build --all` prints no
passing task's frame.

A failed task's note also names the paths outside the project the wall
hid that exist on the host (`hiddenReadsOutside`), with a grant to add,
spelled as the refused-writes note spells one: from the project inside
the workspace, `~/…` under home (home itself `~/`, and home through a link
such as `/home` → `/var/home`: the fix line spelled both absolute,
and granted a credential store there as no store; never from a home
at the root, `HOME=/` as Docker sets it for a user with no passwd entry,
where `/opt/x` was `~opt/`, 2026-12-12), else absolute. A path under a deny
entry other than the ones holding the project (a credential store or its
link's target, `~/.cache/vx/stores` or a cache directory outside the workspace, the
repository's git data outside it) is named but never the suggested
grant: an agent applies a suggestion as given, and `cat ~/.npmrc` was
told to grant `../../home/.npmrc` until 2026-11-08. A note names
grants only, never an input: access is not inputs (M 2026-12-13). Another
task's declared output gets the note naming its `dependsOn` edge
(`hiddenReadsNotes`, 2026-12-10).

The refused-writes note never names a grant vx refuses: on Linux a file
grant binds its directory, and a bind holding the workspace's `.git` or
`.vx` is refused, so a file at the workspace root (`../root.tsbuildinfo`)
gets no grant, only the advice to write inside the project. Nor does a
write to git's data: `git status` refreshing its index wrote
`.git/index.lock`, and the note granted `../../.git/` (2026-12-10).
Such a write is no violation even at a root project, whose `.git` is in
the project (`reportableViolations`' `sealed`): `go build` failed on it,
and the fix line named a write grant vx refuses (2026-12-13).
Nor a credential store, or a path under a deny entry that holds no
project, as for a hidden read: `echo >> ~/.netrc` was told to grant
`'../../../../../tmp/h/.netrc'`, and `~/.npmrc` by name (2026-12-12).

A granted read of another task's declared output, with no `dependsOn`
path to that task, is a run warning naming the edge to add
(`othersOutputReadsNote`, M 2026-12-10): `test` granted `read: ['.']`
read its project's `dist/`, raced `build`, and cached old bytes under a
key holding none of them. Linux only (macOS logs no granted read). Only
a task whose read grants reach such an output traces its granted reads
(`readsOthersOutputs`): measured ~4% on a task opening 15,000 files,
nothing for any other task. A miss the host shares is named too: a
`test` that ran before `build` wrote `dist/a.js` failed `No such file`
with no word from vx. Files the build then made are named before a
resolver's guesses the host never had (`server.ts` beside `server.js`).
A cached task's read of a dependency's declared output that no key on
the way folds (`inputs.tasks: []`) is a warning too
(`unkeyedOutputsHint`): the test ran after `build`, and a hit replayed
what it made from older bytes. A direct dependency is named to count in
`inputs.tasks` (a group between, the group); one a task between leaves out, to depend on, since an
exact `inputs.tasks` entry must be a `dependsOn` one. A file its own
`inputs.files` keys is not named, nor, in a `dist` two tasks fill, one the
task wrote too (its `.tsbuildinfo`) where the other runs after it.

So is a granted read of a linked dependency's file git ignores that no
task declares (`unkeyedReadsNote`, `ExecuteSandbox.unkeyedReads`, M
2026-12-10): `ui#build` under `outputs: { files: [] }` wrote `dist/`,
no hit laid it, and after a branch switch a dependant read the other
branch's build. The note names the files and the tasks that may write
them. A keyed project an `allow.read` grant reaches counts too: `tsc -b`
with `read: ['../core']` read core's undeclared `lib/` unnoted. A read
`ignore.read` lists is no finding: Python's `__pycache__` beside a
dependency's sources is a cache every importer reads. A task with such a path in reach traces its granted reads too
(the same ~4%), and only on Linux is git asked for those paths.
Other unkeyed reads stay silent.

Neither note names a folder listed: `tsc --noEmit` lists `dist/` on
its way past it, which reads none of the files there. Nor a glob's
folder looked for before it was there (`dist` of `dist/**`), nor a
path looked for to write there (`tsc` stats `dist/sessions`, then makes
it): the write has its own note.

A task's inputs must lie in its read grants and its outputs in its write
grants (M 2026-12-13): a sandboxed task, cached or not, with an input
file no grant reaches (`keyedOutsideGrants`) or an output no write grant
covers (`outputsOutsideWrites`) is refused before it runs (attempt.ts),
on both platforms, and the line names the grant. Judged before the run
because the trace records no stat: oxlint `statx`es its `.oxlintrc.json`
before opening it, so with the file hidden it passed on its defaults and
was saved under a key holding the file. Access is never an input: the
check adds no grant and keys nothing. A hidden read of a workspace file
the key does not hold fails nothing, but a task that passes gets the
note naming it: Prettier in a project, the root `.prettierrc` hidden,
checked on its defaults and passed where a plain run failed. An
uncached one too: a program a task ran loaded `libcjson.so.1` from a
dependency's dependency, found it hidden, took the system's older copy
and passed on the wrong library (2026-12-10). A read through a hidden
link names the link (the violation's `link`), not its target, whose
grant left the link hidden.
A folder hidden whole is named too (`ls ../../docs || true` passed on
nothing); a `.git` probed is not. On
macOS a fast pass may have no record yet (its log is read once, with no wait).

bwrap enters the task's cwd only if a mount holds it, and otherwise
`$HOME`, with no word: a project granted no read (`sandbox: {}`, its own
`node_modules` absent) ran in the home directory, where `cat x.txt` read
`~/x.txt` and a `mkdir dist` met `Read-only file system`. On Linux, when
no grant holds the cwd (`cwdMounted`: one at or above it, or an existing
one below it), vx denies the cwd too: the task
enters an empty directory, its reads there are refused and reported, and
its writes are refused (`readOnlyMasks`) and reported (B-53).

SRT hides a read-denied directory under a bwrap `--tmpfs`, which is
writable: a write into one (the workspace root, a sibling's tree, the
cwd above) succeeded and vanished with the sandbox, so a task writing
`../../out.txt` went green with its output gone, where seatbelt refuses
it. `readOnlyMasks` adds a `--remount-ro` for each before bwrap's `--`,
after the mounts beneath it, and a write there is `EROFS` on both
platforms; a failed task's hint names one outside the project. The
deepest mask a pending write glob's directory lies in stays writable:
that is its scratch (`scratchWrites`).

SRT reads any Linux read path holding `[` as a glob, where a bracket
opens a class. By the time vx hands the policy over, every grant is a
path, so it spells each `[` in a read or deny path as `[[]`, a class of
one bracket (`literalReadPaths`): a route granted as
`pages/\[id\].tsx` matched and was never mounted (its denial unreported,
a listed grant), and a workspace under a bracketed directory was never
walled (B-57).

A `*` or `?` in a Linux read path has no such spelling: SRT's rewrite of
each runs inside a class too, so a grant of `a*b.txt` granted `aXb.txt`.
`bindableReads` leaves such a grant out, says so once, and the strace
pass judges against what is left, so a read of it is refused and
reported. In a deny path the match is only a wider wall. A backslash
SRT skips outright: Bun's `realpathSync` throws ENOENT on a path holding
one (Node's does not; `stat` finds it), and SRT mounts no path it cannot
resolve, so such a read or write grant is left out the same way, and a
project under such a directory is refused on Linux: its task saw no
project and ran in `$HOME`.

SRT drops every Linux write path holding `[`, `]`, `*` or `?` it is
handed as a string (it reads one as a glob), so `bindableWrites` drops a
grant whose own part holds one first and says so once, naming the
directory above it: left in, the read grants were punched around a bind
that never came, the directory vanished from the task's view ("Directory
nonexistent"), and the refused write went unreported, judged against the
grant (B-59).

A Linux project under a directory holding `[`, `]`, `*` or `?`
(`packages/[legacy]/`) runs sandboxed. `sandboxRequestFor` records the
project's and the workspace's directories, and those above, as names (`nameDir`), and every
glob test vx makes (`wildcardAt`, `globOf`) reads past them, so
`[legacy]` is never a class of six letters. SRT gets each path holding
one as `{ path, literal: true }` (a read or deny path holding only
brackets keeps the `[[]` spelling). Refused until 2026-11-22.

On macOS vx hands seatbelt's SRT the grant as written, and SRT compiles
a spelling holding `[` as a regex in which a backslash is a literal one,
so the escaped `pages/\[id\].tsx` named no file. vx spells `\[` as `[[]`
and `\]` as `]` there (`seatbeltBrackets`), and a deny path's `[` as
`[[]`: a nested project's wall under `[legacy]/` matched nothing. A
baseline read (a `node_modules`, a linked dependency) is a name, so its
`[` is spelled `[[]` and its subtree granted beside it: raw, a dependency
under `packages/[legacy]/` was a class that matched `packages/l`, and an
exact regex grants a directory's entry and none of its files. A task's
read grant whose only brackets are escaped names one path the same way and
gets the same subtree, as Linux's bind gives it: `out/\[id\]` read the
directory and none of its files. A baseline
inside a wall a glob reaches is carved out whatever its name holds. A project under a bracketed
directory is refused on macOS (B-60, B-65): seatbelt compiled vx's own
workspace wall as a class too, so it matched nothing. So is one under a
directory holding `*` or `?`, whose grants matched its siblings.

A `*` or `?` meant as itself, escaped in a grant (`a\*.txt`) or in a
baseline's name, has no seatbelt spelling either: SRT compiled the
escape's backslash as a literal one, so `a\*.txt` granted `a\bc.txt`, a
name the task never declared, and never `a*.txt`. `seatbeltBrackets`
leaves such a grant out and says so once, naming the directory above it,
as `bindableReads` does on Linux.

SRT's in-sandbox network bridge is `socat TCP-LISTEN:3128` (and 1080),
which socat 1.8 opens as an IPv6 socket. On a host without IPv6 it
failed ("Address family not supported by protocol") into /dev/null, and
every networked task met only a refused connection on the proxy. There
the wrapped command sets `SOCAT_DEFAULT_LISTEN_IP=4`, socat's own switch
for the listen family (`hostHasIpv6`: `/proc/net/if_inet6`, asked once);
a host with IPv6 is untouched (B-22).

### The observer (Linux, 2026-11-18)

A sandboxed task's command runs under `vx-observe`, vx's own program
(`vx-sandbox/src/observe/vx-observe.c`, 25 KB, no libc), where it ran under
strace. It installs a seccomp filter on the command that hands each file
call the report reads to a supervisor (`SECCOMP_RET_USER_NOTIF`), which
lets every call through unchanged: bwrap's mounts enforce, this reports.

Why: strace stops a tracee twice at each traced call, and under
`--seccomp-bpf` it stops a NEW process at every call until its first
traced one, since it cannot know the child has the filter. Bun, Node and
Python make about 60 calls between fork and exec, so each spawn cost
3.5 ms more. A core test shard ran 41.7 s plain, 57.9 s under strace and
44.2 s under the observer; a task of 200 Bun spawns 1,061 ms under strace
and 283 ms under the observer (min of 3, 4 cores, 2026-11-17).

What it writes to descriptor 5, the log vx reads at the task's end:

A call that says what an earlier one said is not written again, unless a
write came between: a suite asking for the same few missing files left a
log of 259 MB, which vx read whole. 300,000 opens of one file took 13.6 s
and take 3.4 s (2026-12-22).

- a read call that will fail (`openat`, `open`, `execve`, `access`,
  `faccessat`, `faccessat2`, `readlink`, `readlinkat`, `chdir`, and a
  `statx`, `newfstatat`, `stat` or `lstat`), as a
  strace line, so `deniedCalls` parses both. The path is as the caller
  spelled it; a relative one's directory is named as `strace -y` names it
  (`openat(AT_FDCWD</its/cwd>, "f", …)`), or by a `chdir` line before a
  call that takes no directory. The result is the supervisor's own probe
  of the path, made while the caller waits: `faccessat2` with the
  effective ids, and for an open that passes it, whether the path is a
  device node on a mount that allows none. That is the sandbox's mask of
  a file (`/dev/null` bound over it, bwrap's binds being nodev), whose
  open answers EACCES where access() answers yes: a credential store's
  read went unreported (`sandbox-hidden-reads.unsafe.test.ts`).
- with a widened write grant, each open or readlink that will succeed,
  and each `execve` as the `openat` it stands for: the kernel reads the
  program with no open, so a compiled `./bin/gen` no grant named was
  rebuilt and the old output replayed. strace's `execve` lines read the
  same.

- each write-intent call as `W <call> "<path>"`, which `observedWrites`
  turns into the `deny <call> <path>` records `refusedWrites` judges.
- after a write's line, when the folder it names is missing where the
  task looks, `N "<path>"`: `missingFolderWrites` reads them, and
  `refusedWrites` leaves out such a write if the folder is missing on the
  host too (it fails with no sandbox).
- after an open's write line, when it truncates (`O_TRUNC`, an
  `openat2`'s too), `T "<path>"`: `truncatedWrites` reads them, and
  `refusedWrites` takes such an open for no touch's first try and such an
  `openat2` for no read. Under the strace fallback no record holds the
  flags, so there a refused truncating open before a time change is
  still read as a touch.
- after a write's or a refused read's line, when a link on the way takes
  the path elsewhere, `R "<path>" "<real path>"`: `ledTo` reads them. A
  test that links files into its temp folder removes the links before vx
  looks.
- `cpu used <ms>` before the exit status: what the command and all it
  waited for used. A look every 250 ms misses a short task, and the pid
  namespace hides the rest from the wait outside (`cpuInBox`).
- each folder opened (with or without `O_DIRECTORY`, not `O_PATH`) that will open, as
  `L "<path>"`: `listedFolders` reads them, and a failed task's note names
  each one its mounts show only in part, with what it hid. A folder above
  a grant lists only that grant, and `go test` in a module with
  `replace … => ../` found no Go file there and failed with no line from
  vx (uber-go/zap, 2026-12-10). No cost measured: every open already
  makes the round trip (`find` and `git status`, min of 11 to 15, within
  noise).

A stat that follows links is the look before a read: Ubuntu 26's `cat`
(uutils) `statx`es a file and, on ENOENT, never opens it, so
`cat cfg || echo default` passed and cached the fallback (the
conformance case `sandbox/fallback-on-hidden-file-fails`, 2026-11-30).
The filter lets an fstat (`AT_EMPTY_PATH`) through without a round
trip: it names no path. An lstat makes one since 2026-12-10: vite's
tsconfig lookup lstats `../../tsconfig.build.json`, meets ENOENT and
never opens it, and hono's tests failed in 40 of 45 packages with no line
from vx. The cost, accepted (M): `tsc -b` over 45 packages 12.2 → 12.8 s
(min of 5). A walk pays most: `git status` over 3,000 files five times
633 → 1,064 ms, `find` and `ls -lR` there 456 → 855 ms (min of 7). Its probe
asks without following the link (`AT_SYMLINK_NOFOLLOW`), so `ls`,
`find` and `[ -L ]` on a hidden path are reported, and a link whose
target is hidden is not.

The kernel allows one listener a filter chain, so vx leaves the runtime's
own write observer out of that task's wrap (its socket's bind and
`SRT_OBSERVE_SOCK`), and the observer's write table follows the
runtime's. So does what is kept of its report: every write-intent call
is printed, and `observedWrites` drops those under the runtime's own
write paths (`getDefaultWritePaths`, a task's temp directory among
them) unless they lie in the task's directory.

A write to descriptor 5 the disk refuses (`ENOSPC`, a task that filled
the temp directory the log shares) loses the lines it held, so the reads
they named are unknown: the first process then exits 125 with `vx-observe:
the report could not be written`, and the task fails without a retry.
Before 11-18 the lines were dropped without a word, and a read a widened
grant let through went unjudged.

Three processes: the first keeps the pid the wrapper waits on and ends
with the command's status, a signal's included. The supervisor, its
child, answers for as long as any process under the filter lives, so a
`server &` the command leaves still opens files. The command is the
supervisor's child, since a process reads another's memory only as its
ancestor (Yama). vx signals the command's process group, which holds all
three, so the first two block every signal.

A call that waits for the supervisor ends with EINTR when a signal lands
whose handler has no SA_RESTART. dash's SIGCHLD handler is one: `[ -f x ]`
said no for a file that is there whenever a background job ended, and the
green task was saved (2026-12-22). So a process that sets such a handler
is seized (`ptrace`), and a signal that broke off a call no one had picked
up is held until the call is made again. A handler for USR1, USR2 or a timer
counts the same. Any other signal goes through: Python counts on EINTR to
run its handlers. A process has one tracer, so the supervisor lets go of
one that asks to be traced or to trace (a debugger, a leak checker).

Once the command has ended, the supervisor leaves its process group: it
lives as long as a detached helper does, and in the group it read as the
task's own leftover, so the task was never saved.

In a sandbox the process ids start at a random one: every box counted from
1, and two tools naming a temporary file by their id in a shared cache
broke each other's. Root sets the count; an ordinary user's box only uses
up a few ids, so two can still meet. Root is refused the machine's
settings in `/proc` too, which the kernel guards by their owner alone.

Where the sandbox cannot mount its own `/proc` (an unprivileged
container), `/proc` names processes by an outer namespace's pids. The
supervisor then finds a caller there through a descriptor of it
(`pidfd_open`; its fdinfo holds that pid): of the thread, or before Linux
6.9 of its process.

It says why and exits 125 before it runs anything where it cannot work:
a kernel before 5.5 (no `SECCOMP_USER_NOTIF_FLAG_CONTINUE`), a listener
refused (a seccomp profile, or another listener above vx). vx probes it once per run on a shell that
opens a path no host has, and trusts it only with that refused open in
its report. `scripts/check-binary.ts` holds its own sandbox to the observer,
which is where CI's arm64 worker proves the arm64 build. Refused there,
or inside a task's sandbox (remembered for the process, by
`weakerWhenNested`, and that task run again), tasks are traced by strace
as before. `VX_DEBUG_STRACE=1` asks for strace
(`sandbox-observe.unsafe.test.ts`, `observe-helper.unsafe.test.ts`).

### A task's temp directory

SRT points every sandboxed task's `TMPDIR` at one host directory
(`CLAUDE_CODE_TMPDIR`, else `/tmp/claude`), bound read-write and kept
across runs. A file one task wrote there was the next task's, and the
next run's, undeclared input: a cached reader replayed the first value it
saw after the writer changed it (item 965). Each task now gets its own,
named by the first 8 characters of its tag, in `vx-tasks` under it (with
neither variable set, in `/tmp/vx-<uid>` instead, short since a socket's
whole path has 107 characters: `/tmp/claude` is one directory for
every user, made 0755 by the first, and a second user's every sandboxed
task was refused on the first one's `vx-tasks`), exported as `TMPDIR` after the command's
tag (SRT keys violations by the first 100 characters), and as `TMP` and
`TEMP` when the task's env has them: passed through from the host, they
named a temp directory the sandbox mounts read-only, and a tool reading
them failed to write (`tests/sandbox-temp-vars.unsafe.test.ts`). Created before the
spawn and removed with the task's bridges at its end, or at exit; a wrap
that throws (a held port) removes it at once, as a failed spawn does its
strace log, or a `vx watch` kept one per refusal until it quit. A
`kill -9` runs no exit hook and leaves it. A sweep of the directories whose
owner's pid is gone was tried and refused: a nested vx (this repo's own
test shards) sees another pid namespace, where the outer vx's pid reads as
dead, and the sweep removed the outer task's `TMPDIR` mid-run. The shared
directory itself stays writable (SRT's policy grants it): a command that
names it outright still reaches it. So do `~/.npm/_logs` and `~/.claude/debug`, SRT's
home write paths: a write there is not reported. `vx-tasks` is walled from every
sandboxed task, each granted its own directory inside (L-10): under the
shared directory a task listed a concurrent task's `TMPDIR`, read what it
kept there, and could replace its port bridge's socket, which lives in the
task's own directory too.
`vx-tasks` and each task directory are mode 0700, and `vx-tasks` must be
this user's own real directory in a parent no other user may rewrite
(others' write needs the sticky bit, as `/tmp` has): the shared directory
is shared across users too, and one who made `vx-tasks` first renamed a
running task's directory and planted their own under the name the host
bridge dials (L-13). Anything else refuses the sandboxed task and names
the directory; one of ours left open is closed.

### The environment SRT sets

With the network restricted, SRT sets its own values over the ones vx
built for the task: `SANDBOX_RUNTIME`, `TMPDIR` (above), the proxy
variables (`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `GRPC_PROXY`,
`FTP_PROXY`, `NO_PROXY` and their lowercase forms, `RSYNC_PROXY`,
`DOCKER_HTTP(S)_PROXY`, `CLOUDSDK_PROXY_*`,
`CLAUDE_CODE_HOST_*_PROXY_PORT`), `GIT_SSH_COMMAND`,
`GIT_CONFIG_PARAMETERS`, `SOCAT_DEFAULT_LISTEN_IP`, `SHLVL`, `JAVA_TOOL_OPTIONS` (below), and the CA-bundle variables when it has a CA
(`NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE` and the others in its
`CA_TRUST_VARS`). A task's `passThrough` of one of these names does not
reach a sandboxed task, nor its `define`, but for a proxy variable: that
one is exported over SRT's (`ownProxyVariables`), for a test that mocks
HTTPS. The network namespace and the proxy's lists stay as they are, so
it opens nothing. `define: { JAVA_TOOL_OPTIONS: '' }` drops the agent below.
So a failed sandboxed task whose output names one gets no line telling
it to pass that variable through (`SANDBOX_SET_ENV`).

`JAVA_TOOL_OPTIONS` is the exception vx repairs. SRT composes its proxy
agent's flag with the value in VX'S environment, so a host value that no
layer passes reached the task out of its key, and a changed host value
replayed the old output; a task's own value never arrived (item 995).
The command's prefix now cuts the host's value out of what SRT set and
appends the task's own, so the task sees the agent flag plus exactly what
its layers gave it. Where SRT left the variable alone it already holds
the task's value and the prefix changes nothing, and where the task's
value IS the host's (passed through, or neither has one) SRT's own
composition is right and no prefix is written (item 1007).

### Path canonicalization

Every path the policy is expressed in is canonicalized (`realpath`, with
non-existent suffixes re-appended) before it reaches SRT — the user's
`allow.read` / `allow.write`, the orchestrator's dependency dirs, and the
workspace-root deny anchor. The sandbox matches on
canonical paths (macOS Seatbelt evaluates real vnode paths; bwrap mounts
inside a new root), so a workspace reached through a symlink must not
express half its policy in link paths and half in real ones. Before this
was applied to the orchestrator baselines, such a workspace made every
sandboxed task die with `bwrap: Can't mount tmpfs on /newroot/<link>`.

A finished task's write records are judged on vx's own loop, so
`refusedWrites` resolves each path once (`realPathOnce`). Resolved per
record, a test shard's thousands held the loop 2.6 s; on a busy 4-core CI
worker that passed the DTE relay's 6 s silence, and the run lost a worker
whose task had passed (CI run 46013136782).
A dangling link is followed to its target, where a write through it
lands: kept as the link, `esc -> /tmp/x` read as a write in the project,
and the fix granted `esc`, which `vx lock` refuses as resolving out of it.
Below a path that is not there nothing is a link, so it costs no `readlink`.
The fix built from the same violations (`sandboxFix` and its hints)
stats each path once too: a task's violations repeat a path per syscall,
and each was stat'd up to three times. It folds grants under a named folder by each
grant's own parents, not every pair: a task that read 20,000 hidden
files spent 13 s there after it ended (2026-12-12).

Canonicalizing a WRITE grant is also how a link moved it: `out.txt ->
../b/src/x`, committed or planted by the task's own previous run, bound
project b's directory writable (item 1003). A project-relative
write grant whose path through its links (a dangling last one included)
leaves the project, or reaches a wall from outside it (`dist ->
inner/build`, inner a nested project), is now refused before anything is created. A read grant may
still resolve out through a link: `node_modules` links into the store.

A grant is mounted at its real path and bwrap mounts no link, so
`read: ['config.json']` over `config.json -> conf/real.json` bound the
target and left out the name the task opens. The trace judged the ENOENT
by its real path, which the grant covers, and dropped it: a tool that fell
back on the missing file went green and cached the fallback. An ENOENT
whose real path is granted and exists on the host is now a violation when
a link on the opened path sits in the deny anchor in a directory no grant
mounts (`hiddenLink`). A link in a mounted directory, or outside the
anchor, is there inside; a target missing on the host is missing outside
too (`sandbox-grant-through-link.unsafe.test.ts`). A link the first one
leads to (`lk/a.json -> ../lk2/b.json -> …`) is on no spelling the task
used, so the walk follows the chain too: with `lk` granted, the open
failed on the hidden `lk2` and no line named it (2026-12-12). A hidden
link to a host file outside the workspace (`tools/host.txt ->
/etc/hostname`, a venv's `bin/python`) is judged too, though no path
there is reported: the task failed with no line (2026-12-12). The fix
grants a link to a file as itself, which vx lays as the link: its
directory, at the project root `.`, granted every file beside it unkeyed
(2026-12-12). A link to a directory binds as its target, all of it, so
that one keeps its directory's grant.
A write through a hidden link is judged the same way (`refusedWrites`):
`dist -> build` at the project root with `build/` granted met ENOENT,
granted by where it lands, and failed with no line; with nothing granted
the fix named `build/`, which still left `dist` out. The fix now spells
the grant through the link (`dist/`), which binds at both spellings. A write through a hidden link to a file (`out.txt -> build/out.txt`) is granted as the link itself, which vx lays as a link. A
link a grant names is laid, and a grant spelled through one (`gen/sub/`) lays what it names
(`laidLinks`), so a path through it is not hidden (2026-12-12). A write
grant is mounted where it is spelled: with `via/` granted over `via ->
dist -> real` the task meets no `dist`, so a path that stays in the mount
is through no hidden link (`staysIn`). One a link leads out of it is
judged hop by hop, as any other.

A GLOB grant is expanded on Linux to its hits, each bound, and bwrap binds
a link by its target: `read: ['*']` over `shared -> ../b/src` bound
project b readable where `read: ['.']` did not, and a cached task
replayed b's old bytes (item 1006). A hit whose real path leaves the
directory holding the pattern's first wildcard is now dropped, so a glob
reaches no further through a link than the directory grant would. The
baseline `node_modules` reads are granted apart and are unaffected.

### The walls a project stops at

The key of a project excludes the projects nested in it, and the deny
anchor is the workspace root, which is a ROOT project's own directory: its
`read: ['.']` bound every nested project, `.git` and `.vx/cache` readable, and a
cached root task replayed a nested file's old bytes; a file grant there
(`write: ['out.txt']`) is widened to its directory, which bound the whole
workspace writable, `.git` included (item 1010). The request now carries
the node's nested project directories, and with the root's `.git`, `.vx/cache`
and the run's cache directory or the stores' home when it lies in the workspace (a `cache.dir`
inside a project was writable to a task granted it, L-24; `$XDG_CACHE_HOME=$PWD/.cache` put every store under a root `writeRoot`) they are walls (outside the workspace, `~/.cache/vx/stores` and a cache directory there refuse a write grant at or inside them, `refuseStoreWrites`: `write: ['~/.cache/vx/stores/']` planted outputs in every repository's local cache): on Linux a read grant containing one is punched
around it (`punchWalls`, the write-path punch with the wall dropped);
an entry of the punch that is a link is laid as that link
(`punchedLinks`), not bound as its target: a root `CLAUDE.md ->
AGENTS.md` read as a file, `git describe --dirty` stamped a clean tree
dirty, and a link into `.git` or a nested project read past its wall.
Its target is granted only by a grant of its own (`cutReads`): counted
as granted, a root `wslink -> other` hid a refused read of the nested
project `other` from the report. Such a link is laid (`laidLinks`), so a
write through it is judged where it lands: a root `node_modules ->
<store>` with vite's `.vite-temp/` granted there was reported, and its fix
line named the grant it had. A link a write grant names is laid by that
grant (`linkedWriteBinds`), not by the cut: laid twice, a root `dist ->
build/out` granted `dist/` failed every run (bwrap: destination exists).
A link to a file stays laid by the cut: bound as its target, read-only,
a root `o.txt -> build/o.txt` granted `o.txt` could not be written. On
macOS each wall is a read deny, which SRT emits after a literal grant
holding it so that the deny wins (B-4), and
a write grant whose bind, widened or not, would hold one is refused,
naming the wall. The punched grant still grants its directory: the request
keeps the grant as declared beside the walls (`walled`), and a path under
it, outside every wall and missing on the host is the task's own missing
file, not a refusal. No bind is its ancestor, so every tool that tries an
optional file (`.env.local`, esbuild's `angular:styles/…`) failed a
single-package workspace's sandboxed task. The fix line never names `.git`
for the key. A grant above a wall covers nothing in it, so the fix line keeps a
read inside a nested project beside one above it: a root task's
`ls packages/a` was told to grant `packages` alone, again every run
(`covers` in `sandboxFix`). A grant that names a wall or a path inside it is the
user's on purpose and stays, as does a bind outside the workspace (`/tmp`,
`~`) unless it reaches the repository's git dir there (a workspace below
the top-level, a linked worktree: `orchestrator.md`). A glob's hit that is a wall or lies inside one was matched, not
named, and is dropped before the bind (`resolveSandboxConfig` takes the
walls): `read: ['*']` in a root project binds neither `.git` nor `.vx/cache`,
`packages/*` no nested project, and `write: ['.*']` is refused for no wall
(B-1). Seatbelt matches a glob as a path regex, with no hit to drop, and
SRT re-emits a wall's deny after the allows only under a literal grant:
a root project's `read: ['**/*.txt']` read nested projects and `.git` on
macOS. Each wall a glob grant reaches (one at or under the glob's literal
head) is denied at the profile's tail, reads as `file-read-data` like
SRT's own wall denies, writes as `file-write*`, with a literal grant at
or inside the wall carved out, a baseline's included (`darwinWallRules`,
B-12). A grant whose only brackets are escaped names one path and counts
as a literal on both sides (`namedPath`): `packages/\[legacy\]/src`
reaches no wall, is carved out of one, and its hit inside a wall binds on
Linux, as `packages/legacy/src` does. A custom `cache.dir` inside a project
is not a wall.

### A write grant that names a file

On Linux a grant is a bind mount, and a grant naming a FILE binds that
file — you cannot rename onto an active mount point. Every tool that
writes its output by staging beside it and renaming (`bun build
--compile`, most compilers, any atomic writer) then dies with EBUSY.
Minimal repro, 2026-09-05: under `bwrap --bind /w/dist/out.bin
/w/dist/out.bin`, `mv /w/s /w/dist/out.bin` is "Device or resource busy";
binding `/w/dist` instead succeeds.

`bindableWrites` therefore widens a file-shaped write grant to its
directory ON LINUX ONLY. It is a widening — the task may write that
file's siblings — and it is the narrowest thing the mechanism can
express; the alternative is a declared output the task cannot produce.
macOS matches paths rather than mounting, so the grant stays exact there.

`refusedWrites` judging the run's own records (`host`) leaves out a call
whose folder the task found missing as it wrote (the observer's `N`
line) and that is missing on this machine too: it met `ENOENT`, as it
would with no sandbox. zap's `TestOpenFails` opens
`./non-existent-dir/file` to see it fail; judged a refused write, the
green task failed, and the grant its fix named made the folder, so the
test failed instead (2026-12-10). Asked of the host alone, at the end, a
folder removed meanwhile would pass for one never there. A folder the
task asked to make (a refused `mkdir`, `symlink`, or a move or link
landing there) keeps the call: `mkdir -p gen/a` stops at `gen`, and its
write of `gen/a/x` names the grant it wanted.

A read under the widened directory is never refused either: a task
granted `write: ['out.txt']` read an undeclared `secret.txt` with no
violation, and a cached run replayed its old bytes after it changed. So
when a grant was widened, vx lists the directory as the task starts
(`widenedEntries`), the strace pass also reads the `openat` and `open`
calls (musl's open() is `open`; traced as `openat` alone, its reads went
unreported) that succeeded and were not for writing alone, and each
`readlink` that succeeded (a link's target string is its bytes in git:
`readlink cfg > out.txt` cached `v1` and replayed it after `cfg` moved to
`v2`), and reports one of those
entries that no grant covers — and the directory's listing while it
holds one, since it names every sibling. The declared files, other
grants and what the task made there itself stay readable. `grep -r` and
`find` open each entry relative to a directory's descriptor, which the
trace names only by number, so such a task's strace runs with `-y`,
which prints the path each descriptor opened (40% slower on 2,000
opens). The parse takes a descriptor's printed path up to the `, "` that
opens the file argument, since a directory's name may hold a quote
(`4</ws/q"d>`). No widened grant, no `-y` and no extra parse. vx's own
observer (`observe/vx-observe.c`, the default trace) reads an
`openat2`'s flags from the caller's `open_how` and reports it as the
`openat` it is: a read as a read, a write as a write. strace, its
fallback, never sees an `openat2`: SRT's write observer takes every one,
read or write (its flags lie in a struct its filter cannot read), its
USER_NOTIF wins over strace's TRACE, and its record names no flags. So
`refusedWrites` takes an `openat2` record as either: where the sandbox
can read the path (`inSandbox`), or a read grant covers it under a
widened directory, it says nothing, since a write there met the
read-only bind and landed nothing; elsewhere it reports `= an open no
grant covers`, ignorable as a read or a write, and the fix names a read
grant, the cheaper one (a granted `openat2(O_RDONLY)` read failed a
clean task as a write until 2026-11-07,
`sandbox-openat2.unsafe.test.ts`). A refused timestamp change
(`utimensat`, `utimes`, `futimesat`, `utime`) where the sandbox can read
is nothing too: the read-only bind took no byte and no time. `tsc -b`
touches an up-to-date dependency's buildinfo when its sources are newer
than it (a branch switched and back, the dependency a hit, whose restore
keeps the outputs' times) and swallows the refusal; judged a write, the
dependant failed every run until `--force` (2026-11-12,
`sandbox-dependency-outputs.unsafe.test.ts`). So is a refused `open` or
`openat` of an existing file a refused timestamp change of the same path
follows: `touch` opens its file for writing first, GNU's without `-c`,
uutils' (Ubuntu 26.04) with it too, and on the refusal sets the times by
path. Not one that truncates (the observer's `T` lines): a touch never
does, and tsc 7, rebuilding a dependency it found out of date, opens its
buildinfo `O_TRUNC`, is refused and sets its time; read as a touch, the
failed task named nothing (2026-12-10). On macOS a seatbelt
`file-write-times` denial on a path a read grant covers is dropped the
same way.

The directory is writable in full too, and a hard link reads without an
open: `ln -f README.md out.txt` beside `write: ['out.txt']` passed
unreported and cached README's bytes, replayed after README changed, and
`echo x > other.txt` wrote the host unreported. SRT's write observer
records every write-intent call there, a link's or a move's source as
well as its destination, so `refusedWrites` judges a record under the
widened directory by the grants themselves, against the listing taken as
the task started (taken whether or not strace runs). An entry that was
there and no write grant covers is reported, written, removed, moved or
linked; a link or move is reported as one (`= a link or move no grant
covers`), ignorable as a read or a write, and while its path is there
the fix names it for a read. A granted read as a link's source is the
read its grant allows. What the task made there is its own unless it
outlives the task, since an atomic writer stages beside its target and
renames; a directory it made holds nothing of its own, so only a new
one left behind is reported. A report, not a refusal: the write has
landed by then, and the task fails on it. No new traced call: the
observer already saw each write, so this costs a `lstat` per new path
left, nothing where no grant was widened. Outside the project too:
`write: ['~/.toolstate']` opens the home folder, and `~/.profile`
written beside it landed on the host while the report kept only the
project's paths, a green run (2026-12-12). Such a record carries
`landed` and is reported wherever it is, except in the task's own temp
root or SRT's write paths. A write the sandbox refused there (a denied
`~/.ssh`) landed nothing and stays the wall.

macOS has no widened directory, and seatbelt's `file-read*` deny covers a
link's own `readlink` (SRT re-allows metadata on directories only), so an
ungranted link is refused and recorded there as any read is.

`ignore` leaves out what was refused, and this was not: a build that
ignored `settings.local.json` saved a developer's own address and the
cache served it. A file read there, or one that was there written over,
moved or removed, carries `through`, which no `ignore` silences. A folder opened stays
ignorable (`find src` opens `.` and never lists it), and so does a file
the task made (`*.bun-build`). Below a folder that was there vx tells the
two apart by birth time, so a file removed or replaced by a rename there
is still left out when ignored.

A miss under a read pattern (`readGlobs`: `.env.local` for `.env*`) that
the host shares is the task's own missing file, as one granted by name
is, and a pattern's folder where nothing matches is shown empty.

A `stat` there is not seen: the trace leaves the stat family out (above;
the observer reports only one that fails),
so a task can learn a sibling's size, times or presence unreported
(`stat -c %s README.md > out.txt`). An output that depends on such
metadata is the residual stale-hit risk of a file grant at a project's
root; grant a directory for outputs and the siblings are not in the
sandbox at all.

### Many mounts are one (Linux)

bwrap's time grows by the square of its mounts, and past about 2,000 the
line is too long. So where many entries of one folder would each be a
mount, vx mounts one folder (2026-12-22):

- `readViews` (`views.ts`): past 100 granted files, a folder that holds more
  than 8 is one mount: a folder of vx's own with copies of them (a reflink
  where the disk has them, mode and time kept), never hard links: a link
  changes the file's ctime, which read as an edit while the task ran. The
  largest are mounted in it, past 1 MiB each or 128 MiB in all. Past that,
  a folder granted to its last entry is bound itself, and a read of a file
  made there later is reported; below it, an editor's swap file is unseen.
  More than 2,500 files are copied whatever their size: with a mount each,
  bwrap would not start.
- `viewStage` (`tmp.ts`): where those folders are built, `.views` beside the
  stores. In `.vx/tmp` a root's own vitest and eslint ran the copies, and
  `/tmp` may be mounted noexec. A write grant or a link in the folder has
  its place in it. A killed run's are removed after a day.
- `punchWritePaths` with `MANY_ENTRIES` (64): a write grant in a larger
  folder keeps the folder one read-only mount under it (`wholeFirst`).
  `node_modules/.cache/x/` beside 1,800 packages took 8.2 s a task and
  takes 0.09 s.
- `wallViews`: under `writeRoot`, a folder of more than 100 projects is one
  mount of empty folders by their names.
- A grant under `/dev` is bound after bwrap's own `/dev` (`withDevices`).
- A command whose quoting would outgrow one argument runs from a file in
  the task's temp directory (`besideTheLine`).

### A write grant cannot be removed (Linux)

A directory grant is a bind mount, and a mount point cannot be removed or
renamed: under `write: ['dist/']`, `rm -rf dist && tsc` emptied `dist`,
then failed with `Read-only file system` (EBUSY under a writable parent).
macOS allows it. Binding the host's parent would let the task write
beside the grant, so `stagedOutputs` binds vx's own directory there
instead. Each directory grant in the task's directory that the task's
outputs claim whole (`dist/**` with no `!` exclusion under it, handed
down as `ownedOutputs`) is copied as hard links (`linkTree`) into
`.vx/tmp/<pid>-<tag>` in the nearest `.vx`. That staging is mounted as
the task's directory under the mask, and the other grants bind into it
as before. The output directory is a plain directory there. What the
task writes beside it lands in the staging, is reported (no grant covers
it) and goes with the staging. After the task, the host's
directory takes what the task made, changed or removed in the staged one
(`settleInto`), entry by entry. What the task left as `linkTree` laid it
(same inode and time) is left alone, so a `git pull` or a save in that
folder while the task runs stays (2026-12-23). A file saved in place is one file for both, so that save
counts as the task's: replaced after it, the saved one comes back, and
one the task removed goes. A committed file (`committedOutputs`) that is
another one on the host by then, after a `git pull`, stays too unless its
text is git's as before, over the
version the task wrote, and the task is not saved: its write had undone the
pull on disk (2026-12-23). What others put there meanwhile stays on disk,
until a hit or a run clears the outputs, and out of the task's entry (`foreignOutputs`): saved, each later
hit brought it back old (2026-12-23).
Where another task writes in the folder
too (`sharedOutputs`), files are copied, not linked: a link made and
dropped moves the change time by which vx tells whose a file is, so a
renamed page stayed after a hit and one task's entry held the other's
files (2026-12-23). The directory stays the
folder it was: after a rename a server standing in it, or a
watcher of it, held the old, deleted one (2026-12-22). If the task removed
it and made none, the host's goes too; a missing host directory gets the
staged one by rename. Where the task left a file or a link in its place,
or the staging itself was removed (a `git clean`), the task fails and says
so. A failed step throws, so the task fails rather than saving stale
bytes, once the attempt's trace log and records are let go. The host's
directory is not touched while the task runs: a concurrent task reading it
still sees it, and a killed run's staging, which holds only links, is
swept as a restore's is (`sweepStaging`; one this user cannot remove,
another user's, is left and the run goes on). A read-only directory (a
task's `chmod 555`, or the host's from the last run) is opened for the
move and closed after, and the staging is removed with its read-only
directories opened (`removeStage`): refused, a non-root run failed and
every later run failed sweeping it. Directories are
not staged for a server, for a grant no output claims whole, for a
mount point (a volume over `dist` cannot be renamed aside; one on the
checkout's own disk is found in `/proc/self/mountinfo`), for a
directory the line names anywhere but its own write bind (a deny or mask
in it is a mount that would move with it), or for a task whose directory a grant
binds itself (`write: ['.']`, a file grant there). There the removal is
refused, and the task empties the grant instead (`rm -rf dist/*`; X-90, `sandbox-grant-remove.unsafe.test.ts`).
Where a mask sits at the task's directory (the root project), its later
`--remount-ro` is dropped, or it would cover the staging: the stage is
writable as under a deeper mask, and a write beside the outputs is
reported and goes with it. A grant named twice is staged once.
A failed task that removed or renamed such a grant, or a write glob's
folder, gets a note naming it and what works (`removedMounts`): emptying
it, or claiming it whole where that would stage it (`stageableGrants`).
The tool's `Read-only file system` was all it said (2026-12-10).

On every platform a directory grant is there when the task starts: vx
makes one that names nothing so the sandbox can mount it, so a plain
`mkdir w` under `write: ['w/']` meets "File exists"; `mkdir -p w` works.

### A credential store inside a write grant (Linux)

A grant above a credential store does not name it, so the store stays
hidden behind a mount: under `write: ['~/.expo/']`, Expo's rename onto
`~/.expo/state.json` fails with "resource busy" on every run once that
file exists. Grant the store by name to open it.

### git and a hidden `.git`

git finds its repository by `stat`ing `.git` up from the cwd. The
observer reports that stat as a violation with its grant; strace leaves
the stat family out, so there a task denied `.git` fails with git's own
`not a git repository` and no record. vx reads none of git's words, and
holds no rule for `.git`'s layout: a hidden read there is named like any
path, so a task reading a commit grants its git dir. `vx lock` refuses an input
glob under `.git`, which git never lists; `inputs.runtime` keys what a
task reads there.

### A write grant that mounts nothing

A bind covers what exists when the task STARTS, so a Linux write grant
whose pattern matches nothing yet binds nothing at all. Measured, one
task per spelling, each writing the files it declares:

| `allow.write` | outcome                                            |
| ------------- | -------------------------------------------------- |
| `g/**`        | ok — collapses to the directory                    |
| `g/a.txt`     | ok — a file-shaped grant, widened to its directory |
| `g/*`         | `bash: g/a.txt: Read-only file system`             |
| `g/*.txt`     | same                                               |
| `g/?.txt`     | same                                               |
| `g/[ab].txt`  | same                                               |

(`g/*` and its siblings ran with `read: ['.']`, which mounts `g`
read-only.) A glob's directory in the task's own directory is bound now
(`punchedWriteGlobs`, made first when missing), so each of these lands;
what the directory held at the start is judged as a widened grant's
(`heldEntries`, read by `parseStraceViolations`), and a directory the
glob may still match beneath is no violation (`holdsMatchUnder`). The
table holds outside it. That is the documented contract rather than a defect, but
the failure names neither vx nor the grant, so `expandGrants` hands the
grant over as `pendingWrites`, and `pendingWriteGrants` reports it —
once per grant, before the task runs — and names the directory to grant
instead (`grantPrefix`, the directory the pattern was in, not the scan's
anchor one component above it). Both are spelled as a committed config
spells them: from the task's directory (`'*.log'`, then
`allow: { write: ['.'] }`), from `~`, or whole outside both; the
absolute path held only on the machine that printed it (B-97,
`sandbox-empty-grant-spelling.unsafe.test.ts`). Read grants are not
reported: a read matching nothing is ordinary.

Where no bind holds the glob's directory, it is the deny anchor's
scratch, the mask `readOnlyMasks` leaves writable: the task creates,
writes and removes there, and nothing it leaves outlives the sandbox
(`scratchWrites`). That is a tool's temp
directory — `bun build --compile` extracts a cross-compile runtime into
`<cwd>/.<hash>-00000000.tmp/` and moves it into its cache — and such a
grant is not reported; `refusedWrites` takes a write under it as
granted, and the strace pass a missed read under any pending glob (cp
probes its destination before creating it, which failed a clean task
until 2026-10-08). Before 2026-09-29 it was reported as a write no grant covers
and failed the task. An output never belongs there: grant its directory.
What the task leaves there (written, never removed or moved out, in the
observer's records) went with the sandbox, so `refusedWrites` reports it:
`out.log` under `*.log` with only `read: ['src/']` vanished under a green
run.

A read grant the punch split is not scratch: `read: ['.']` beside
`write: ['dist/', '*.log']` binds the project's children around `dist`,
not the project, so `*.log` lay under no bind and `out.log`, a declared
output, vanished under a green run (`['dist/', '*.tsbuildinfo']` the
same). `buildCustomConfig` binds such a glob's directory writable, as a
file grant there is widened to it (`punchedWriteGlobs`); a write there
the glob does not cover is judged as one under a widened grant
(`refusedWrites`), and `bun build --compile`'s temp directory beside
`dist/` lands on the host and is removed there.

On macOS a collapsed `<glob>/**` keeps `<glob>/**/*` beside the
directory: seatbelt reads a glob as an exact regex and a literal as a
subpath, so `.*.tmp` alone covered the directory and nothing inside it,
and SRT strips a trailing `/**` before compiling, so `<glob>/**` was the
same regex again.

A write refused OUTSIDE the project is no violation (nothing a key
reads), but it may be why the task failed: a failed task gets one note
naming those paths and the directory to grant (the file itself where
that directory is home or holds the project: a task writing
`../shared.txt` was told to grant `../`, every sibling project
writable), or, for a path under the
host's shared temp directory (`/tmp`, `/var/tmp`, `os.tmpdir()`) that no
wall holds, `$TMPDIR` instead: the task has an empty temp directory of
its own, and a grant would open the shared one to every write (#2424)
(`refusedWritesOutside`;
`/dev`, `/proc`, `/sys` and the task's own temp root left out, since
Linux's observer records every write attempt). `bun build --compile`
said only "Failed to extract executable" when its cache was not
writable.

A grant's braces are expanded first (`grantAlternatives`, both
platforms, as a task glob's are; an escaped `\{`, `\}` or `\,` in a
grant that names a path then reads as itself), so
`write: ['g/{a,b}.txt']` is two file grants, each placed, then widened to
its directory. Kept as written, `read: ['c{a,b}']` named a literal no
project holds and granted nothing. The classifier here counts only
`*?[]`, so an escaped brace stays a literal. It deliberately does NOT read
`BUN_GLOB_WILDCARDS`, `Bun.Glob`'s own set, which also counts `{}`
(nor `isLiteralPattern`, the task-glob predicate item 495 unified): doing so would move that spelling into the scan and turn a
working grant into `Read-only file system`. The two predicates answer
different questions — whether a declaration must be MATCHED against
other declarations, and whether a grant can be MOUNTED.

### macOS cannot nest

`sandbox_apply` is refused inside a sandboxed process, at any permission
level — an inner `sandbox-exec` with a `(allow default)` profile still
dies with `sandbox_apply: Operation not permitted` (exit 71, measured
2026-09-05, pinned by `tests/sandbox-grants.unsafe.test.ts`). A task that
itself sandboxes something therefore cannot be sandboxed on macOS, which
is why `@vzn/vx#test.bun.shard-*` is the one task in this repo with no
`sandbox` block. Linux refuses it too: the secure wrapper forbids nested
user namespaces (`bwrap: Creating new namespace failed`).
`weakerWhenNested` is for the other direction, vx inside a container or
an agent's sandbox that refuses a fresh `/proc` mount.

### Network entries

`initSandbox` checks the run's domain union against SRT's own
`NetworkConfigSchema` before `initialize`, which does not: a URL
matched nothing, and an allowed `*` opened every host for
the run. A host of one word (`api:3000`) passes, which that schema
refuses and the proxy matches. The refusal names each entry. It is thrown past the Linux probe,
which brings the runtime up, and only an armed run resets it, so
`prepareSandbox`'s `arm()` resets the runtime on any failure; before
that the process hung after the summary (2026-10-02).

### Descriptor records

The write observer records strace's own log as `deny openat /dev/fd/5`.
`refusedWrites` resolved each record's path in vx's process, so that one
named vx's fd 5: `/dev/urandom` as a rule, but a vx started with
`5>out.log` in a single-package workspace reported a write to `out.log`
and failed a clean task. A record under `/dev/` or `/proc/` names the
task's descriptor or pseudo-file, never a place vx can resolve, and is
skipped (2026-10-02).

### Loopback

A runtime that opens a dual-stack socket reaches 127.0.0.1 as
`::ffff:127.0.0.1`, and seatbelt's only host tokens are `localhost` and
`*` — no rule can name that form. The first loopback connect is therefore
denied, the runtime retries on AF_INET and succeeds, leaving one
addressless `deny(1) network-outbound` record behind. It happens for a
task's own server under `localBinding`, and again for SRT's proxy
whenever the task declared any network at all, so under either grant the
record is dropped: no config can silence it and it carries no
information. It is not a hole — a connection that actually left the
machine goes through that proxy, which reports it WITH host and port.

That proxy record, `deny network-outbound <host>:<port> (<reason>)`,
lands in SRT's store on both platforms. On Linux vx read only the write
observer's records there, so a refused host failed a task through its
own `403` and nothing else, and passed one that survived it;
`refusedConnections` reads it now. It carries no `deny(<n>)`, so the
seatbelt classifier left it without a target and `ignore.network` could
not silence it on macOS; `describe` reads its shape first (2026-10-02).

### What a sandboxed task costs (Linux, 2026-10-02)

A sandboxed `true` costs ~28 ms in `runSandboxed` and ~35 ms per task in
`vx run --concurrency 1` (100 tasks; an unsandboxed one costs ~2 ms, a
bare spawn's floor). Measured by stripping one layer at a time from the
wrapped command, min of 20–25:

| part                                                                   | cost           | whose                                          |
| ---------------------------------------------------------------------- | -------------- | ---------------------------------------------- |
| bwrap with SRT's binds                                                 | ~6 ms (4 bare) | SRT, bwrap                                     |
| SRT's chain inside: bash three times, two socat bridges, apply-seccomp | ~6.5 ms        | SRT                                            |
| strace's own start (a bare `strace true` is 5.7 ms; the observer: ~1)  | ~5 ms          | the denial report                              |
| SRT's per-wrap `rg`                                                    | 2.8 ms         | gone (B-75, B-92: a refused exec in its place) |
| vx's wrapper: the signal watcher, `setsid`, `sh`                       | ~1.3 ms        | vx                                             |
| vx's JS: request, wrap, parse, scheduling                              | ~3 ms          | vx                                             |

Inside `vx run` the request and the walls add binds, so `runSandboxed`
reads 28–30 ms there. What is vx's is at its floor: removing the watcher
or `setsid` saves under 0.5 ms (noise), and both are correctness
(signal forwarding, `kill 0`). A CPU profile names `rmSync` (947 ms per
100 tasks) and `realpathSync` (250 ms) as the top cost; timed in place
they are 0.4 ms and 0.23 ms a task: the profiler charges the main
thread's wait on child processes to the last native call. Time a
suspect in place before cutting it.

The wrap itself (~3 ms with B-75's `true`, 1 ms of which was that spawn, 0.3 since B-92)
is SRT's `generateFilesystemArgs` resolving each deny path (realpath,
lstat, a symlink walk) and a `mkdtemp` per wrap; vx's own share of it
is a sliver of a 400-wrap profile. What is left is SRT's to cut: one shell in place of three, and the
bridges only for a task granted network. Neither is an option today,
and dash cannot stand in for bash there (SRT's `trap "kill %1 %2"` kills
no job under dash).

### Integration points

- `src/orchestrator/run.ts` calls `prepareSandbox(nodes)`
  (`vx-sandbox/src/request.ts`): null when no node declares `exec.sandbox`,
  else an armer whose `arm()` runs `probeSandbox` + `initSandbox` once,
  on the first sandboxed execution (`execute-task.ts` awaits it before
  the request), or earlier when one is sure to execute (C-76).
  `resetSandbox` runs at the end if it was armed.
- Execution goes through the placed `TaskExecutor`; the local floor
  (`orchestrator/local-executor.ts`) calls `runSandboxed` instead of
  `runCommand` when the request carries `sandbox`. On violations
  `execute-task.ts` forces exit 1, appends violation lines to stderr,
  and surfaces the count on `TaskOutcome.sandbox.violations`.

### Why fail-on-violation?

The user-facing contract: "if your task can succeed without an
undeclared path, the sandbox is invisible; if it tries to reach one,
you find out immediately." Without fail-on-violation, a task that
tolerates `ENOENT` (e.g. probes for an optional `~/.foorc` then
proceeds without it) would silently mask a leaked dependency — the
cache would store output as if no undeclared read happened. Failing
the task surfaces the problem early so users can update their
`sandbox.allow.read` (or accept the leak by adding the path) before
shipping a build that depended on it.

### Port bridge (Linux)

A `localBinding` port LIST is bridged out of the task's network namespace
(`bwrap --unshare-net` sees no host port either way). `wrapSandboxedCommand`
prefixes the sandboxed command with `portBridgeInner`: one
`socat UNIX-LISTEN:<tmpdir>/vx-port-<tag>-<port>.sock,fork 'SYSTEM:sh <tmpdir>/vx-port-dial-<tag>.sh <port>'`
per port, backgrounded and reaped with the shell (as SRT starts its own
proxy bridges). Its socat, sh, grep and sleep are vx's own, by path: they
run under the task's PATH, which a `define: { PATH }` may empty of them.
The dial script (`portDialScriptText`, written beside the
sockets) reads the namespace's `/proc/net/tcp` and `tcp6` per
connection, before any byte moves, and dials `::1` when only `::1`
listens on the port, else 127.0.0.1: a fixed 127.0.0.1 dial refused a
server bound to `::1` alone, Vite's `localhost` on a host that resolves
`::1` first (X-91, `port-bridge-dial.test.ts`; the live `::1` row in
`sandbox-lifecycle.unsafe.test.ts` skips on a box with no IPv6). It is a
file, not inline, so the socat address holds no `:` or `,` of its own.
vx then spawns the host side, `portBridgeHostArgv`: one
`socat TCP-LISTEN:<port>,bind=127.0.0.1,fork UNIX-CONNECT:<sock>,retry=…`
per port, socat resolved on vx's PATH. The task starts once each host
socat listens (`/proc/net/tcp`, 5 s bound, skipped where /proc is not
vx's, ended by a bridge that exited): a server that said it was ready
inside could meet a refusal on the host first (M-22). That table cannot
tell the bridge from another listener: a port the host already held
counted as the bridge's, whose own bind failed unseen, so the task passed
and a client of the port reached the other process. `portsHeld` reads the
table first and the wrap refuses such a port by name (2026-10-03,
`sandbox-port-held.unsafe.test.ts`). Two tasks of one run granted the
same port both read that table before either bridge bound, so the
second passed the same way; the wrap now claims its ports in `hostBridges`
before it awaits and refuses a port another live wrap of this process
claims (2026-10-08). A released bridge is ended by a signal and holds
its port until it has gone: the next wrap of that port (the task after
it, a watch re-run, the retry of an attempt the observer ended) read it
as another process's listener and refused the task, so the wrap first
waits, 5 s at most, for this process's own leaving bridges
(`bridgesGone`, 2026-11-18). The unix socket lives in the sandbox tmpdir, bound read-write on
both sides. The task's side has to CREATE a unix socket under SRT's seccomp
filter, so `prepareSandbox` passes `allowAllUnixSockets` when any task
declares a port list (or `unixSockets`), and `wrapSandboxedCommand` then
sets SRT's lift for each task's own wrap, one wrap at a time: SRT reads it
from its run-wide config, and a run-wide lift let a task that declared no
socket reach the host's docker or ssh-agent socket (L-6). `releaseBridges(tag)`
stops the host side: `runSandboxed` calls it after the child exits (and
when the spawn itself fails), and `resetSandbox` for whatever is left. Each host socat is spawned through
`spawnGuarded`, in a group of its own, and its group is SIGTERMed and
struck from the guard's list once it has exited (`exec.md`): a plain
child of vx was in no group the guard lists, and a `kill -9` of vx left it
listening under init, where the next run's bridge could not bind the port
(item 873, `sandbox-lifecycle.unsafe.test.ts` › "a kill -9 of vx takes the
host side of a port bridge with it"). The runtime's own network bridge, a
socat SRT spawns in vx's group, is listed by pid with its sockets and
the observer directory when `initSandbox` brings a session up, and struck
when the reset finishes (`guardSession`, `exec.md`;
`sandbox-session-guard.unsafe.test.ts`).

A loopback port a task's `network` list names (`localhost:4173`) is
relayed the other way, into the task's namespace: a client there dials
its own empty loopback, and the proxy that serves `allow.network` is
skipped for loopback by `NO_PROXY` and by every browser, so a sandboxed
e2e was refused by a server its dependency ran whatever it granted
(2026-11-12). In front of the command, one
`socat TCP4-LISTEN:<port>,bind=127.0.0.1,fork UNIX-CONNECT:<tmpdir>/vx-reach-<tag>-<port>.sock,retry=…`
per port (and one on `[::1]` where the host has IPv6). It listens once the server
does (`watchReached`: vx looks at `/proc/net/tcp` every 100 ms and names
the port through a pipe), so a client that waits for its server is refused
until then; on the host, one
`socat UNIX-LISTEN:<sock>,fork 'SYSTEM:sh <dial script> <port>'`, so a
server on `::1` alone is reached as through a port bridge. Both sides
are a port bridge's: spawned guarded, released and unlinked with it,
and the unix-socket lift is set for the task's wrap. A port the task
also bridges out (`localBinding: [p]`) is its own and not relayed. On
macOS the profile allows `(remote ip "localhost:<port>")` for each
(`macProfileRules`). Any network grant allows the lookup of configd,
which curl makes for the proxy settings before it dials, a host the list
names or not: refused, its record failed a client that had its answer. `sandbox-loopback-reach.unsafe.test.ts` holds a
sandboxed client reaching an unsandboxed server and one behind a port
bridge, and refused with no grant or another port's.

vx reads no client's error: a refused loopback port or a lookup a client
makes itself (it has no DNS; only the proxy in `HTTPS_PROXY` resolves)
leaves the client's own message.

`releaseBridges` also unlinks each port's socket. The task's socat dies
with the namespace and never removes it, so every bridged run left one
socket in the tmpdir (176 on one box, item 877). The sockets are listed
with the exit hook that removes strace logs, so a Ctrl-C mid-task takes
them too (`sandbox-bridge-socket.unsafe.test.ts`).

`initSandbox` waits for a reset in flight: an init under it found SRT
up, hot-reloaded it, and had it torn down after (item 884).
SRT's first `initialize` registers its own once-only `exit`, SIGINT and
SIGTERM listeners, each an unawaited `reset()` that kills the bridges at
once and clears SRT's init promise only after its proxies close. vx
takes those listeners over at that init: each still runs SRT's reset,
once, but as a reset `initSandbox` waits for, so an init under it no
longer returns early on the dying session ("Linux HTTP bridge socket
does not exist", M-35).
A SIGINT or SIGTERM during `initialize` ran that reset before the
session existed: it found no bridge, the start then made one, and the
socat outlived vx for good (an early Ctrl-C, 9 of 20 tries). `initSandbox`
listens for both while it starts, and after a signal resets what the
start finished (`sandbox-session-guard.unsafe.test.ts`).
A run starts the runtime twice, for the probe and for its tasks, so after
a signal in the first `arm()` starts no second (`cuts`), and the bridges a
cut start made are ended by vx, since the runtime has dropped them
(`guardWhileStarting`). While it starts they are on the guard's list as
they appear, for a `kill -9`.
Two `run()`s in one program share the session: each `takeSession()` is
given back by a `resetSandbox()`, and the last one ends it.
Pinned on Linux (`sandbox-port-bridge-ready.unsafe.test.ts`): a
sandboxed task on a listed port answers the host.

macOS has no network namespace to bridge out of: `localBinding`, a list
or `true`, lets the task bind any loopback port and reach any, the
host's own services included (`macProfileRules`). Narrowing a list to its
ports would refuse the ephemeral port a task's own test server binds,
which Linux allows inside the namespace, so the list stays wide there:
on macOS a task under `localBinding` can read a local service vx does
not key on (B-13).

## `vx-sandbox/src/request.ts` — the sandbox half of a request

### Purpose

What a sandboxed task may read and write, where denials are reported,
and the filesystem groundwork a bind needs. Built once per attempt by
`execute-task.ts` (handed to the executor inside the `ExecuteRequest`).
Moved out of `execute-task.ts` on 2026-09-09 as pure code motion: the
concern has no cache-key or save logic in it.

### Public surface

```ts
// The seam's types are core's (src/sandbox/types.ts): those below, and
// SandboxAvailability, SandboxedNode, SandboxedRunArgs, SandboxedRunResult,
// OutputOwner, and SandboxRuntime, the object VxPlugin.sandbox holds.
export interface SandboxArmer {
  arm(): Promise<void>
  readonly armed: boolean
}
export function prepareSandbox(nodes: Iterable<TaskNode>): SandboxArmer | null
// vx moved into the workspace root when it stands below it; returns the move back
export function standAtRoot(workspaceRoot: string): () => void

export interface SandboxRunUnion {
  domains: string[] // every sandboxed task's `allow.network` list, deduped
  deniedDomains: string[] // every sandboxed task's `deny.network` list, deduped: checked at init; each task's front refuses its own
  unixSockets: boolean // some task lifts SRT's AF_UNIX filter; each wrap sets it for its own task
  gitConfig: boolean // some task grants `gitConfig`; each wrap sets it for its own task (B-41)
  weakerNested: boolean // true only when EVERY sandboxed task accepts it
  weakerAny: boolean // some task accepts it; each wrap sets it for its own task
}
export function sandboxRunUnion(nodes: Iterable<TaskNode>): SandboxRunUnion | null

export interface SandboxRequest {
  sandbox: NonNullable<ExecuteRequest['sandbox']> // the request's sandbox half
  made: MadeFolder[] // the folders made so its write grants had something to bind
  withheld: WithheldLink[] // the linked packages a cached task was denied
  unkeyed: Array<{ dir: string; path: string }> // ignored paths no task declares in a keyed project a link or read grant reaches (canonical)
  reached: Array<{ dir: string; nested: string[] }> // the keyed projects a link or read grant reaches, with their nested projects (Linux, as unkeyed)
}
export interface WithheldLink {
  dir: string // the canonical target, inside the workspace root
  name: string // the name it is installed under (`@x/ui`)
  target: string // workspace-relative POSIX, for the hint
  link: string // workspace-relative POSIX, for the hint
}
export async function sandboxRequestFor(
  node: { readonly projectDir: string; readonly outputs?: readonly string[] }, // `outputs`: the task's `outputs.files`
  sandbox: NonNullable<ExecConfig['sandbox']>,
  workspaceRoot: string,
  keyed: ReadonlySet<string> | undefined, // keyed-projects.ts's set; undefined for a task with no `inputs`
  nested?: readonly string[], // dirs of the projects nested in this one: a wall its grants do not reach
  cacheDir?: string, // the run's cache dir, walled wherever it is
  dependencyOutputs?: readonly string[], // dependencyReads().reads: the dependencies' outputs it may read
  dependencyReported?: readonly string[], // dependencyReads().reported: heads whose refused reads are reported
  nestedOf?: (projectDir: string) => readonly string[], // keyed-projects.ts nestedDirsOf: a granted package's nested projects
  ignoredOf?: (projectDir: string) => Promise<readonly string[]>, // keyed-projects.ts unkeyedIgnoredOf: its ignored paths no task declares
  outputFolders?: readonly string[], // namedOutputFolders: a grant of one is a folder's, slash or not
): Promise<SandboxRequest>
export interface DependencyReads {
  readonly reads: readonly string[] // the paths to bind: output files, or directories wholly outputs
  readonly reported: readonly string[] // the heads walked: a refused read under one is reported
}
// a dependency as `dependencyReads` reads it: a TaskNode, or what a worker's order carries of one
export interface ReadableDep {
  readonly id: string
  readonly projectDir: string
  readonly config: {
    readonly outputs?: {
      readonly files: readonly string[]
      readonly workspaceFiles?: readonly string[]
    }
  }
}
export async function dependencyReads(
  deps: readonly ReadableDep[],
  workspaceRoot: string,
): Promise<DependencyReads>

// The run's temp dir or every task's own temp root, where one is under /dev
// (Linux): a sandboxed task is refused, and `vx info` calls the sandbox
// unavailable. Resolved once while the variables naming them stay.
export function tmpUnderDev(): string | undefined

export function reachedWithheld(
  withheld: readonly WithheldLink[],
  violations: readonly SandboxViolation[],
): WithheldLink[]
export function withheldLinkLine(
  taskId: string,
  w: WithheldLink,
  project: string | undefined,
  keying?: readonly string[], // the project's tasks that declare inputs: the edge named is one of them
  cut?: string, // the dependency to count: inputs.tasks left it out, and a task there is behind it
  dependsOn?: readonly string[], // the reader's own: with `^task` there, only `project#task` is offered
): string

export type WriteReach = 'none' | 'project' | 'workspace'
// `nested`: the projects inside the task's own; a grant into one reaches past it
export function undeclaredWriteReach(
  node: TaskNode,
  workspaceRoot: string,
  nested: readonly string[],
): WriteReach
export function commandWriteReach(
  node: TaskNode,
  workspaceRoot: string,
  nested: readonly string[],
): WriteReach
export function grantedWriteGlobs(node: TaskNode): string[] | undefined
export function mayWriteFingerprint(
  node: TaskNode,
  workspaceRoot: string,
  claimed: readonly string[], // the root files the plugins claim
): boolean
```

- `prepareSandbox` prepares the runtime for a run when any task opts
  in; null when none did. Starting it is `arm()`, called by
  execute-task on the FIRST task that executes inside a sandbox and
  memoized — a run of cache hits never probes or starts anything.
  `run()` calls it early when a sandboxed task is sure to execute (no
  `cache`, reads off, persistent, or a confirmed miss), so the ~220 ms
  probe runs under the classify and the upstream work, and waits for it
  before the end's reset (C-76).
  `arm()` refuses (`UserError`) when a task needs a sandbox the
  platform lacks, and a throw from the runtime itself (its bridge
  needs `socat`, which the dependency check does not cover; a temp
  directory it cannot write) is the same one-line verdict, never a
  stack. The run's proxy allowlist is the union of every sandboxed task's
  domains; each task's own front narrows it to the task's list. Whether any task asks for unix sockets (a `localBinding`
  port list, a loopback port in `network` on Linux, or `unixSockets`) is armed the same way, but the lift
  itself is set per task at its wrap, never for the run's other tasks
  (L-6).
- `sandboxRunUnion` is that fold, split out so it can be READ without
  starting a sandbox: the `initialize()` call itself is observable only
  through a live runtime, so what it carries had no witness of any kind
  and three separate widenings of it survived a whole-suite mutation
  sweep (item 537). `network: true` is deliberately absent from
  `domains`: folding it in as `*` would widen the allowlist every other
  task in the run is filtered against. So `true` adds no domain; the
  task reaches only the union. An empty `unixSockets` list means none, and
  `weakerNested` takes EVERY, so one task's opt-in cannot weaken the
  profile the others run under.
- `sandboxRequestFor` builds the sandbox half of one request, plus the
  folders it made for the binds.
- `dependencyReads` lists what a task may read of the outputs of the
  dependencies its key folds, through a group to its members, never past
  an exec task (`readableDeps`, keyed-projects.ts): the files their
  globs take (`restorableOutput`, so a `!` entry takes one back), a
  directory whole where every file under it is one. Binding each glob's
  head whole granted every file beside the outputs too (an untracked
  `gen/notes.txt` under `gen/**/*.js`), which no key answers for, and an
  edit to it was a stale hit. A glob with no head binds the files it
  matches, so `*.tsbuildinfo` never grants the dependency's whole project.
  `{build,dist}/**` has no head as written, so each alternative is read
  as a glob of its own; scanned for plain files, a copy of the folder
  lacked its links and passed. One that leads out of the project
  (`{.,x}./**`) names no output.
  A folder claimed whole (`dist`, `dist/**`, no `!` entry) is bound
  without a walk: a task behind groups may read thousands of them, and
  each one costs every such task again.
  `reported` is each head walked, added to the request's `reportLinked`:
  a refused read there is a file beside the outputs. A link is bound only
  inside a directory bound whole (alone, its target would be bound),
  save a glob's head linked to a directory in the dependency's project
  (`out -> real` under `out/**`), walked as one. A link alone is bound too
  when each hop, spelled as the outputs are, is an output and it ends at a
  file in the project that is an output too (a hop through `lib/sub ->
../src` spells an output and reaches a source), at its real folder (`linkAt`: spelled through a
  linked head, its bind made the head a folder and the head's link failed
  the task unrun). cJSON's `build/libcjson.so.1 -> libcjson.so.1.7.19`
  was hidden beside a non-output, and its tests' loader met ENOENT
  (2026-12-10). Held on Linux only: CI's Macs differed on the lookup. Each link the reads are
  spelled through in the workspace is laid as a link
  (`dependencyReadLinks`, through `readGrantLinks`): SRT bound `real`
  alone, and the dependant met ENOENT at `out/`. On macOS seatbelt
  still refuses the lookup through such a link. Off Linux, past
  `DEPENDENCY_BIND_BYTES` (64 KiB) of binds it throws a `UserError`
  naming the dependencies: the wrap is one argument to `sh -c`. On Linux
  many files of one folder are one mount (`readViews`), and a link to a
  folder of outputs is laid as a link (`folderLinks`): bound, it would
  show the files its target's outputs leave out. The walk of a 10,000-file `dist/`
  takes 4 ms. Asked when the task runs, after its dependencies ran or
  were restored.
- `reachedWithheld` names the withheld packages a reported denial lies
  under; execute-task appends `withheldLinkLine` for each, beside the
  denial (so never on a pass): the package, where it is linked (a
  violation holds the resolved path, so whether the read went through
  that link is not known), and the ways to make the key answer for it: a
  `dependsOn` edge to a task of `project`, the id of the project at the
  target, or, always and alone when no project is there, `allow.read`.
- `undeclaredWriteReach` says where a task that ran a command may have
  written files no declaration names (item 743): `'none'` for a cached
  task (held to its declared outputs), a group, or a sandboxed task with
  no write grant; `'project'` for an unsandboxed task with no `cache`,
  or a sandboxed one whose grants stay in its project; `'workspace'`
  for a grant elsewhere in the workspace (a grant outside the workspace
  reaches no input). The stability gate (`orchestrator.md`) and
  execute-task's fact drop (`orchestrator.md`) both read it, so the up-
  front key and the live one agree on what a producer can contradict.
- `commandWriteReach` is the same answer with `cache: true` ignored:
  where a command may write at all. `undeclaredWriteReach` is it for an
  uncached task and `'none'` for a cached one; the stability gate reads
  it for a cached task too, as where that task may rewrite its own
  inputs in place (a formatter, item 750).
- `grantedWriteGlobs` is where a sandboxed task's write grants reach in
  its own project, as project-relative globs (`dir/**`), so the
  stability gate checks a same-project reader against them as against
  declared outputs. A literal grant with no trailing `/` counts as its
  directory (Linux binds a file grant's directory); undefined when one is
  the project itself; a grant outside the project is left out.
- `mayWriteFingerprint` — may the command rewrite a root file a plugin
  claims (`claimed`)? Never when nothing is claimed. An
  unsandboxed task only when the root is its own project; a sandboxed
  one when a write grant covers such a file. Anyone else writing there
  crosses a project boundary, out of contract. Read by the stability
  gate and by execute-task, which tells the run's `FingerprintWatch`
  (`orchestrator.md`).

### Rules

- **The user's grants derive nothing from `cache`.** `inputs`
  says what INVALIDATES a task; `sandbox.allow` says what it may TOUCH.
  A sandboxed task declares its own reads and writes.
- **`node_modules` is the one grant core makes** — the project's and
  the workspace root's, plus the real path of every workspace link in
  them (one level, and one level inside `@scope/`): a dependency is
  not a reach-out. Never a link to the task's own project or a
  directory holding it, nor to `.git`, a directory holding it or one
  inside it. A `node_modules` that is itself a link (`ln -s ..
node_modules`, `-> ../b`) is judged by its target the same way: bound
  as given, it granted the workspace root, `.git` or an unkeyed sibling,
  and an edit there was a stale hit. Each granted target's own `node_modules` is
  scanned the same way: pnpm and Bun link ui's workspace dependency
  core only under ui's, so `app -> ui -> core` hid core and app's import
  of ui failed with ENOENT and no violation (2026-10-08). A withheld
  target's links are not followed.
- **Declaring `cache` may narrow that grant, never widen one**
  (2026-09-24). For a task with `cache`, a link target inside the
  workspace root is granted only when it IS the directory of a project
  in `keyed` (keyed-projects.ts: the projects whose tasks the key folds);
  every other one is withheld. A granted one's nested projects
  (`nestedOf`) are walled unless keyed too: its key stops at them, so a
  read of `node_modules/b/c/x` and an edit there was a stale hit. On
  Linux the grant is punched around them (`punchWalls`); on macOS they
  are denied. A target outside the root is outside the
  deny anchor, so granting it is a no-op. Both sides of every comparison
  are canonical (a root reached through a link, macOS's `/var`). A task
  with no `cache` keeps the whole grant.
- **Enforcement anchors at the workspace root, reporting at the
  project and the withheld packages.** Every sibling and root file is
  denied; only denials inside the project's own directory, under a
  withheld package, or under a granted package's walled nested project
  (`reportLinked`), are reported, because those are the reads the cache
  key never folded.
- **Binds need paths.** bwrap silently no-ops a bind on a missing path,
  so the folder of each declared write is made first: a glob's static
  prefix, a literal ending in `/`, or the folder a literal file is in; a
  grant outside the project (`~/…`, absolute) only when it is a glob or
  ends in `/`. Never the file: an empty one was read, and saved, by the
  task beside it. They are made before the walls judge the binds, so a
  directory grant naming nothing yet is judged as the directory, not its
  parent (a root project's `dist/` was refused for `.git`, X-61). A file
  where a grant needs a directory (`out.txt/` over a file,
  `a.txt/x/*.js`) refuses the task with the grant and the file named; it
  was an internal error (X-81).
- **A named output is gone when the command starts.** `outputs.files:
['dist']`, or one in `workspaceFiles` (`namedTaskOutputs`), clears the folder itself, so one vx made for its grant goes in
  the config as `startsWithout`: left out of the stage (`stagedOutputs`),
  or removed with its bind where a wider bind holds the task's directory
  (`withoutFolders`; a path granted inside a folder granted too is
  dropped, `withoutNested`, on macOS as well; an output folder that keeps its files loses its own
  bind there too, so the task may remove it, and a link the task leaves in
  its place is refused, `noLinksAt`); seatbelt binds nothing, so there it is only
  removed. `cp -r public dist` had landed in `dist/public`. So does a
  missing folder outside the project that `workspaceFiles: ['out/web/**']`
  names, granted with no slash (`namedOutputFolders`): taken for a file, it had the
  whole `out` bound, and each of 300 builds walked what the others wrote. One in
  another folder (`build/site`, `../out/p`) is staged there, empty, by a
  stage of its own (`stagedEverywhere`). `sweepMadeFolders` then takes
  back each the task left untouched, so a build that wrote nothing fails.
- **The repository outside the workspace is walled.** A workspace below
  the git top-level, or in a linked git worktree, keeps
  its git dir outside, and `git --git-dir` read any project's committed
  bytes into an output no key answered for. The git dir and common dir
  (`repoFacts`, the memo the run's enumeration filled: no spawn of its
  own) are sealed walls and read denies on both platforms; the top-level
  and a worktree's main checkout are denied around the workspace and the
  write grants (`denyAround`), unless the tree holds home
  (`sandbox-outside-git.unsafe.test.ts`). On Linux the tree is also one
  tmpfs, the workspace and grants laid back over it, so its files read as
  absent: a /dev/null per file failed a tool that walked up for a
  `package.json` from a worktree inside its checkout (`.claude/worktrees/`). A read grant of a worktree's
  `.git` file (at the work tree's top, `OutsideGit.top`, even above the
  workspace) grants both dirs, read only, as `.git` grants the
  repository in the main checkout: before, git there said "not a git
  repository" and vx named nothing (2026-12-10).

### Tests

`tests/sandbox*.unsafe.test.ts` (the sandbox cannot nest, so the CI
job runs them with `VX_REQUIRE_SANDBOX=1`); `tests/sandbox-request.test.ts`
for the pre-created paths, the sweep and the exact link grant (uncached,
keyed, keyed on nothing, each through a symlinked root; a transitive
link under a dependency's own `node_modules`; a `node_modules` that is a link;
a linked package's nested projects);
`tests/execute-task*.test.ts` for the request shape;
`tests/undeclared-writes.test.ts` for `undeclaredWriteReach`, each
grant shape.

## `src/sandbox/made-folders.ts` — the folders made for a write grant

The plugin makes them, core sweeps them: `attempt.ts` once the command
ended (a passing one elsewhere put its outputs here itself), a `@vzn/vx-dte` worker in `sweep`. Only one an output names itself,
or below it, goes: another task may be bound to any other.

### Public surface

```ts
export interface MadeFolder {
  path: string
  mtimeMs: number // once all were made: a later one means the task wrote in it
}
export function namedTaskOutputs(
  projectDir: string,
  workspaceRoot: string,
  outputs?: { files?; workspaceFiles? },
): string[] // `dist`, `dist/`: absolute
export function madeFolders(dirs: readonly string[]): MadeFolder[]
export function namedOutputFolders(
  workspaceRoot: string,
  outputs?: { readonly workspaceFiles?: readonly string[] },
): string[]
export function sweepMadeFolders(made: readonly MadeFolder[], outputs: readonly string[]): void
```

## `vx-sandbox/src/fix.ts` — the grants a failed run needed

### Purpose

The `exec.sandbox.allow` entries that would have granted what a failed
task was denied, so the report names the line to add (CLI, JSON). Built
on the failure path only: a passing run never calls it. A denial in a
credential store is never turned into a grant (`credentialStorePaths`,
request.ts): it is listed under `withheld`.

### Public surface

```ts
export function sandboxFix(
  violations: readonly SandboxViolation[],
  projectDir: string,
  workspaceRoot: string,
  mask?: (text: string) => string,
  inputs?: Pick<InputsConfig, 'files' | 'workspaceFiles'>, // a cached task's: a write under files is granted exactly
  upstream?: readonly string[], // the dependencies' outputs: a write there is their task's, never a grant
  outputs?: Partial<TaskOutputs>, // a write under one is granted its directory
  nested?: readonly string[], // projects nested in this one: no write grant is spelled into one
  reads?: readonly string[], // its allow.read as written
  ignored?: (dir: string) => boolean, // whether git ignores new files in a project directory (miss-outcome asks git, once a run each)
  others?: readonly OutputOwner[], // other tasks' declared outputs: a write there is never a grant, and a folder grant reaching one is narrowed to the files
): NonNullable<TaskOutcome['sandboxFix']> | undefined
// a refused write of a file in the workspace root: no grant, the tool writes it in a directory
export function rootFileWriteHint(
  violations,
  projectDir,
  workspaceRoot,
): SandboxViolation | undefined
// a refused write in a project nested in this one: names the project (the deepest) and a folder
// to grant by name, as no pattern and no folder above reaches it; a dependency's or another task's declared output has its own note
export function nestedWritesHint(
  violations,
  projectDir,
  workspaceRoot,
  nested,
  upstream?,
  others?,
): SandboxViolation | undefined
// a task and its declared outputs, as globs from the workspace root (run.ts builds them from the lock)
export type OutputOwner = OutputOwnerOf // { id, files, dependency?, folded?, unkeyed?, adds?, via? }: dependency = in the reader's dependsOn closure, folded = a key on the way folds it, unkeyed = no key on the way folds it ('here' | 'upstream'), adds = it runs after the reader and adds to its outputs, via = the direct dependency to count for 'here' (a group between)
// other tasks' outputs for the runtime's note of writes refused outside the project
// (`ExecuteSandbox.outputOwners`): the owner of a path, and whether a folder grant reaches one
export interface OthersOutputs {
  of: (abs: string) => { id: string; dependency: boolean } | undefined
  reached: (dir: string) => boolean
}
export function othersOutputsAt(others, projectDir, workspaceRoot): OthersOutputs
// a refused write (or, kind 'read', read) of another task's declared output: names it and its task;
// a read's note names the dependsOn edge that keys it (a dependency's output has its own note)
export function othersOutputsHint(
  violations,
  projectDir,
  workspaceRoot,
  others,
  upstream?,
  kind?,
): SandboxViolation | undefined
// a granted read of a dependency's declared output no key on the way folds (`unkeyed`):
// names the task to count in inputs.tasks, or to depend on when a task between cut it
export function unkeyedOutputsHint(
  violations,
  projectDir,
  workspaceRoot,
  others,
): SandboxViolation | undefined
```

On Linux a file written in the workspace root (`.eslintcache`,
`tsconfig.tsbuildinfo` of a single-package workspace) takes no grant: a file's grant binds its
directory, and vx refuses a bind that holds `.git`. `sandboxFix` named
`'.'` or the file, which the next run turned down, so it names neither
and `rootFileWriteHint` says to have the tool write it in a directory.

Where a link, node, move or hard link lands, its directory is granted, the
project as `'.'`, and never as a read: `mv a.tmp a.txt` named `a.txt`, a file
bound in place that no rename can replace, and a link still there at the next
run would have its own grant lead to its target.
A literal beside its own directory grant is dropped:
`rm -rf dist; mkdir dist` named `['dist', 'dist/']`, which `vx lock`
refuses; `dist/` alone then meets the in-place mount's hint (empty it,
`rm -rf dist/*`).
A write is granted its directory (a declared output's, a tool's own in
`node_modules`) unless the inputs key that directory: then the file alone,
so the task cannot rewrite its own inputs. A glob reaches no git-ignored
file, so `inputs: { files: ['**'] }` (vx-migrate's suggestion) keys nothing
in an ignored `dist` or `node_modules`; an entry whose fixed prefix reaches
it (`dist/**`, `node_modules/**`, `{src,dist}/**`) does, as for the key. Taken for an input there, create-vite's build was named
each file: vite's per-run lock temp (`.vite/lock/<hash>.json.<pid>.<hex>.tmp`)
failed the next run on the next name, and `dist/assets/` mounted alone
failed vite's emptyOutDir.
A read of the project itself (`git status` lists it) names `.`, which
covers every other read grant in the project, so the fix names `.` alone,
as it does for a write.

### Tests

`tests/sandbox-fix.test.ts`, `tests/sandbox-outside-writes-hint.test.ts`.
