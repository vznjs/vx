# `@vzn/vx` — technical documentation

vx is a task orchestrator with a content-addressed build cache, shipped
as one self-contained binary. It is not tied to one language: JavaScript
support comes from plugins, and any other system can hook in the same way. It runs your task
graph in parallel, caches every result by content, and replays work it
has already done — and it stops there: everything beyond running and
caching is a plugin on a documented seam.

That description fits several tools. What follows is the part that
doesn't: the problems vx treats as the hard ones, and what it actually
does about each.

## The problems

### 1. A cache that returns the wrong answer

Every other failure degrades. This one lies. A stale hit replays bytes
from a build whose inputs no longer exist, under a green checkmark, and
nothing downstream can tell. It is the only bug class where "the build
passed" is the symptom.

Most of vx's design is a response to this:

- **The config is evaluated, then hashed.** Your `vx.config.ts` is a
  TypeScript program. A tool that hashes the config _file_ misses the
  preset it imported, the constant it computed, the environment it
  read. vx hashes the resolved object, so imports participate in cache
  identity. ([caching.md](./caching.md))
- **Declared outputs are wiped before execution AND before restore.**
  The tree ends every run byte-identical to the artifact — no
  survivor from a previous build masquerading as output.
- **Upstream identity is folded in by INPUT, not output.** A
  dependency's key cascades to its dependents, so a change anywhere
  upstream re-keys everything downstream, without making a task's key
  depend on bytes that were produced non-deterministically.

### 2. Nobody can tell you why it re-ran

A cache key is one opaque hash. When it changes, the tool says "miss"
and you guess. vx persists the per-component input fingerprint for
every entry, so `vx why <task>` names the exact component that moved —
this file, that env var, that upstream — rather than the fact that
something did. ([cli.md](./cli.md#vx-why))

### 3. Knowing what to run is a different question from knowing what changed

`--affected` maps changed files to projects. That mapping has holes
that are easy to miss and expensive to hit: a shared preset that no
project _owns_, a config that imports a file from another package. If
input hashing can see a change, selection has to see it too, or CI
runs nothing and reports success. vx routes changed files to projects
through directory containment, declared `workspaceFiles` globs, the
lock's diff (a config, or a file it imports, moves a run only once
`vx lock` writes it), and a static scan of what the workspace config
**imports**. ([modules/affected.md](./modules/workspace.md#srcworkspaceaffectedts--git-relative-project-selection))

### 4. Boundaries that hold under pressure

A project's globs never reach into another project's directory. Inputs
are declared, never inferred — vx deliberately does not trace
filesystem reads, because an explicit input set is a correctness
property. A task that wants its reads confined to the set it declared
asks for that with `exec.sandbox`.

### 5. Doing all that without becoming the platform

Core is a pipeline with a hook at every stage — `config` (the
workspace config every verb sees), `discover` (projects beyond the
package manager's members), `project` (a project's tasks),
`graph` (the edges), `key` (extra key material), `fingerprint` (a
lockfile claimed and keyed per project), `measures` (what a plugin
times beside the tasks), `schedule` (which ready task
runs first), `admit` (whether it runs now), `executor` (where one
task's command runs), `sandbox` (what walls it), `cache` (where artifacts live), `telemetry`
(where run records go), `output` (who draws the terminal), `commands`
(which verbs exist), with `setup`
and `teardown` around the run — and applies **none** of them by
default. Running here and caching here are its floor: the local
executor sits at the tail of every executor list and the local cache is
asked first in every cache chain, so a
workspace that declares nothing still runs and caches, and a plugin
that declines a task hands it back to this machine. Nothing here is a
first-party product you have to adopt
to get the good behaviour, and nothing distributed ships in this repo —
the hooks are how it gets built.
([modules/plugin.md](./modules/orchestrator.md#srcorchestratorplugints--the-vxplugin-interface--installer), the design in
[design/pipeline-2026-09.md](./design/pipeline-2026-09.md), and the
"Extending vx" guides on the docs site)

## What that buys, measured

Numbers come from `private/vx-bench/` and are reproducible; the invariant behind
each is recorded in [optimizations.md](./optimizations.md).

- A fully-cached run on a 100-project workspace completes in **74 ms**
  wall-clock. The head-to-head against Turborepo, Nx and Vite Task, each
  in its native config, is re-measured on every change to vx:
  [benchmarks.md](./benchmarks.md).
- At 15k input files, deriving every cache key costs **zero source-file reads**
  — hashes come from git's index for tracked, clean files.
- No daemon. Nothing to keep warm, nothing to restart.

## Adopt it in two minutes

```bash
npm install -g @vzn/vx   # or pnpm, Yarn, Bun: the prebuilt standalone binary
vx init                  # adds vx to the project, writes .vx/workspace.ts and a root vx.config.ts
```

A local install's `vx` is not on PATH: run it through your package manager (`npx @vzn/vx`, `pnpm exec vx`).
A global vx run inside a project that installs `@vzn/vx` hands the call
to that project's own, so the lockfile's version runs.

The binaries link glibc; on musl (Alpine) the launcher runs vx from
source with Bun when Bun is installed.

Drop a `vx.config.ts` next to any workspace package:

```ts
import { defineProject } from '@vzn/vx/config'

export default defineProject({
  tasks: {
    build: {
      // Cache-input env vars must ALSO be passed through — the child
      // env is isolated, and a key that varies on a var the task
      // can't see is incoherent.
      exec: { command: 'vite build', env: { passThrough: ['NODE_ENV'] } },
      inputs: { files: ['src/**', 'vite.config.*', 'package.json'], env: ['NODE_ENV'] },
      outputs: { files: ['dist/**'] },
      cache: true,
    },
    test: {
      dependsOn: ['build'],
      exec: { command: 'bun test' },
      inputs: { files: ['src/**', 'tests/**'] },
      outputs: { files: [] },
      cache: true,
    },
    dev: {
      exec: { command: 'vite', timeout: '30s', persistent: { readyWhen: 'Local:' } },
    },
  },
})
```

`.vx/workspace.ts` is required: it marks the workspace root (`vx init`
and `@vzn/vx-migrate` write it). Plugins — a remote cache, a remote
executor, telemetry — are declared there. Core applies none by default;
running here and caching on this machine (entries in `~/.cache/vx/stores/<id>`,
shared by every checkout of the repo) are its floor, so `plugins: []` runs
and caches:

```ts
// .vx/workspace.ts
import { defineWorkspace } from '@vzn/vx/config'

export default defineWorkspace({ plugins: [] })
```

Then lock: runs read configs from `.vx/projects.lock`, so run
`vx lock` after each config edit. Run things:

```bash
vx lock                         # after editing a vx.config
vx run build                    # current package (+ its dependency graph)
vx run build test --all         # every package, shared graph
vx run build --filter "@app/*"  # pnpm-style filters
vx run test --affected          # what changed vs the base branch, and what depends on it
vx watch dev                    # re-run on file change
vx run build --dry              # predicted hits/misses, no execution
vx why app#build                # what changed the key last time
vx last                         # replay the previous run's summary
vx cache clean --older-than 7d --max-size 5gb
```

Remote caching is plugin-driven: a `cache` plugin fills core's
`RemoteCacheLayer` seam. [`@vzn/vx-reapi`](https://github.com/vznjs/vx/tree/main/packages/vx-reapi) speaks
Bazel's ActionCache + CAS, so NativeLink / BuildBuddy / Buildbarn /
bazel-remote all work — and the same package can run tasks **on** those
servers via the `executor` seam. Any other store implements the same
seam in a plugin.

## Where to start

| You want to…                                                           | Read                                                                                                              |
| ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| The pitch: what vx does that others don't                              | [`comparison.md` § Where vx is ahead](./comparison.md#where-vx-is-ahead)                                          |
| Understand the overall shape                                           | [`architecture.md`](./architecture.md)                                                                            |
| Author a `vx.config.ts`                                                | [`schema.md`](./schema.md)                                                                                        |
| Reason about caching                                                   | [`caching.md`](./caching.md)                                                                                      |
| Know what vx trusts and what the sandbox stops                         | [`security.md`](./security.md)                                                                                    |
| Trace what `vx run` actually does                                      | [`execution.md`](./execution.md)                                                                                  |
| See each scenario as a diagram                                         | [`flows.md`](./flows.md)                                                                                          |
| See every perf decision + invariant                                    | [`optimizations.md`](./optimizations.md)                                                                          |
| Use the CLI from a shell                                               | [`cli.md`](./cli.md)                                                                                              |
| Write a plugin / replace a seam                                        | [`modules/orchestrator.md`](./modules/orchestrator.md#srcorchestratorplugints--the-vxplugin-interface--installer) |
| Benchmarks + side-by-side vs other runners                             | [`benchmarks.md`](./benchmarks.md), [`comparison.md`](./comparison.md)                                            |
| Coming from Turbo or Nx: the same thing, spelled in vx, with its test  | [`parity.md`](./parity.md)                                                                                        |
| Check a Turbo or Nx bug report against vx, with the test that holds it | [`upstream-ledger.md`](./upstream-ledger.md)                                                                      |
| Modify, fork, or replace a module                                      | [`modules/`](./modules/) (one page per source module)                                                             |
| Read forward-looking design notes                                      | [`design/`](./design/)                                                                                            |

If you have ten minutes: read `comparison.md` § Where vx is ahead, then
`architecture.md`. Together they cover the why and the shape.

## Repository layout

A Bun-workspaces monorepo: core `@vzn/vx` is `packages/vx`, and the
plugins that ship alongside it are its siblings under `packages/`.

Core `src/` is **thirteen modules** — each directory's `index.ts` is its
contract, and cross-module imports go through it only, enforced by
`tests/module-boundaries.test.ts`:

| Module          | Owns                                                                                      |
| --------------- | ----------------------------------------------------------------------------------------- |
| `cli/`          | subcommand parsers, help, plan formatting                                                 |
| `orchestrator/` | run composition: discover → graph → schedule → execute → record                           |
| `report/`       | the run's event stream and the terminal output: frames, status line, summary, forecast    |
| `history/`      | what runs leave behind, written and read back: durations, flakiness, `vx last` / `vx why` |
| `workspace/`    | project discovery, filters, `--affected`, the lockfile                                    |
| `graph/`        | the task graph and the two-tier scheduler                                                 |
| `cache/`        | the local store (the floor), the layering, the `RemoteCacheLayer` seam                    |
| `memo/`         | what a warm run remembers: file hashes, folds, lockfile parses, output stamps             |
| `index-db/`     | cache.db's one schema and its SQLite helpers                                              |
| `exec/`         | per-task execution primitives (spawn, env, kill tree), the executor contract              |
| `sandbox/`      | the sandbox seam: exec.sandbox run by the declared plugin (`@vzn/vx-sandbox`)             |
| `ui/`           | the only module that draws: tokens, components, panels, the streams                       |
| `util/`         | small shared helpers                                                                      |

Every source file is documented under [`modules/`](./modules/). Tests live
in `tests/`. The published plugin packages are `@vzn/vx-reapi` (Bazel
remote cache and remote execution), `@vzn/vx-otel` (OpenTelemetry
traces, metrics and logs), `@vzn/vx-sandbox` (the sandbox that runs
`exec.sandbox`), `@vzn/vx-ci` (job summary),
`@vzn/vx-lockfile` (per-project keys from the package manager's
lockfile), `@vzn/vx-history` (order by the critical path
learned from run history) and `@vzn/vx-migrate` (migration from Turbo or Nx:
`vx.config.ts` written from either, `turbo()` / `nx()` as the temporary
start, their remote cache kept), `@vzn/vx-cache` (the remote cache
for CI jobs), `@vzn/vx-dte` (distributed task execution over workers
your CI starts), the servers you host, `@vzn/vx-cache-server`,
`@vzn/vx-history-server` and `@vzn/vx-dte-server` (the relay), and
`@vzn/vx-devtools` (the code they share),
each importing core, if at all, only through the public `@vzn/vx`
specifier — a boundary the test suite enforces.
