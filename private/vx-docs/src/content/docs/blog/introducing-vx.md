---
title: 'vx is alpha: task orchestration you own'
date: 2026-12-16T19:00:00Z
authors:
  - vzn
tags:
  - announcement
  - design
excerpt: 'vx runs your commands in the right order, skips what has not changed, and proves its cache is right. It passes every one of 1,989 conformance cases it can run, and every server it uses is yours to host.'
---

**vx is alpha.** It works, you can use it today, and the config may
still change before 1.0.

vx is a task orchestrator. It runs your commands in the right order,
skips what has not changed, and spreads the rest over your own machines.

```ansi title="vx run build --all"
[4m[58;2;110;118;129m  [1m[38;2;167;139;250mTasks[0m[4m[58;2;110;118;129m     [2mstatus  cache     ±usual    time   cpu    mem outputs  blocks worker         task[0m[4m[58;2;110;118;129m                           [0m
            [38;2;34;197;94msuccess[0m [2mmiss[0m           [2m—[0m    [38;2;203;213;225m74ms[0m     [2m—[0m      [2m—[0m     [2m25B[0m       [38;2;203;213;225m1[0m [2mlocal[0m          [38;2;244;114;182mpackages/lib[0m[2m#[0m[38;2;244;114;182mbuild[0m
            [38;2;34;197;94msuccess[0m [2mmiss[0m           [2m—[0m    [38;2;203;213;225m13ms[0m   [2m33%[0m  [2m1.8MB[0m     [2m19B[0m       [2m0[0m [2mlocal[0m          [38;2;147;197;253mpackages/app[0m[2m#[0m[38;2;244;114;182mbuild[0m

[4m[58;2;110;118;129m  [1m[38;2;167;139;250mSummary[0m[4m[58;2;110;118;129m                                                                                                       [2mvx 0.0.0[0m
  [2mprojects[0m  [38;2;234;179;8m▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰[0m
            [38;2;234;179;8m2 in run[0m [2m·[0m [2m2 total[0m
  [2mtasks   [0m  [38;2;34;197;94m▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰[0m
            [38;2;34;197;94m2 success[0m [2m·[0m [2m2 total[0m
  [2mcache   [0m  [38;2;56;189;248m▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰[0m
            [2mlocal[0m [38;2;56;189;248m2↑[0m

  [2minfo    [0m  4 workers [2m·[0m local cache [2m·[0m run 01a28022-9c3f-7597-8aa7-e180fce3d6b3
  [2mtime    [0m  428ms [2m·[0m [2mmax 74ms[0m [2m·[0m [2mavg 44ms[0m [2m·[0m [2mmin 13ms[0m
```

That run built two projects and saved both to the cache. Start in any
git checkout:

```sh
vx init
```

The [Quickstart](../../quickstart/) takes five minutes.

## Why vx exists

An open tool should not slow you down, cap what you can do, and then
charge you to go faster. Too often the free runner is the slow part,
and speed is what you pay for.

vx goes the other way. It is fast on its own, and every way to go
faster still is open: add your own cache, history or CI machines,
and nobody sells them back to you.

It also had to scale. A company workspace holds thousands of projects,
and the tool has to stay quick at that size, not only on a demo repo.

The cache also had to be right. A key covers the files you list, and
nothing checked that the list was complete. Miss one, and a green run
ships stale bytes.

So vx is built to be three things:

- **fast**, from one machine to thousands of projects;
- **correct**, with a cache that can prove it is right;
- **open**, every part, from the cache to the CI machines, yours to run.

[What vx is, and what it refuses to be](../what-vx-is/)
has the long version.

## A task is a command, its inputs and its outputs

vx never cares which tool a task runs. A task is one shell command, the
files it reads and the files it writes:

```ts title="packages/lib/vx.config.ts"
export default {
  tasks: {
    build: {
      exec: {
        command: 'mkdir -p dist && cat src/index.js README.md > dist/index.js',
        sandbox: { allow: { read: ['src', 'README.md'], write: ['dist/'] } },
      },
      inputs: { files: ['src/**', 'README.md'] },
      outputs: { files: ['dist/**'] },
      cache: true,
    },
  },
}
```

Nothing is guessed. If a file is not in `inputs`, it is not part of
the key. See [Tasks](../../docs/tasks/) and
[Explicit over magical](../explicit-over-magical/).

## The sandbox shows what a task reads

Leave `README.md` out of the sandbox and the task cannot see it. The
run fails and prints the fix:

```ansi title="vx run packages/lib#build"
[2m┌─[0m [1m[38;2;244;114;182mpackages/lib[0m[2m#[0m[1m[38;2;244;114;182mbuild[0m [2m>[0m $ mkdir -p dist && cat src/index.js README.md > dist/index.js
cat: README.md: No such file or directory
[2m├─[0m [1m[38;2;239;68;68mSANDBOX VIOLATIONS (1)[0m [2m────────────────────────────────────[0m

openat(README.md) = -1 ENOENT  [/tmp/demo/packages/lib/README.md]

[2mfix: exec.sandbox.allow: { read: ['README.md'] }[0m

[2m└─[0m [1m[38;2;244;114;182mpackages/lib[0m[2m#[0m[1m[38;2;244;114;182mbuild[0m [2m──[0m [2m(71ms)[0m [1m[38;2;239;68;68mfailed (exit 1, 1 sandbox violation)[0m

[4m[58;2;110;118;129m  [1m[38;2;167;139;250mSummary[0m[4m[58;2;110;118;129m                                                                                                       [2mvx 0.0.0[0m
  [2mprojects[0m  [38;2;234;179;8m▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰[0m[2m▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱[0m
            [38;2;234;179;8m1 in run[0m [2m·[0m [2m2 total[0m
  [2mtasks   [0m  [38;2;239;68;68m▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰[0m
            [1m[38;2;239;68;68m1 failed[0m [2m·[0m [2m1 total[0m
  [2mcache   [0m  [38;2;239;68;68m▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰[0m
            [38;2;239;68;68m1 miss[0m

  [2minfo    [0m  4 workers [2m·[0m local cache [2m·[0m run 01a28022-8708-7284-a8d7-a5e202c26c64
  [2mtime    [0m  418ms
```

A failed task is never cached, so the mistake never reaches the cache.
The sandbox runs on Linux and macOS.

[Sandboxing](../../docs/sandboxing/) covers every grant.
[The sandbox names every file you did not grant](../the-sandbox/)
shows more cases.

## A cache that says why

Edit `README.md` and `app` builds again, since it depends on `lib`.
`vx why` names the file that started it:

```ansi title="vx why packages/app#build"
[4m[58;2;110;118;129m  [1m[38;2;167;139;250mWhy[0m[4m[58;2;110;118;129m [2mpackages/app#build[0m[4m[58;2;110;118;129m                                                                                                [0m
  [2mrun     [0m  [38;2;203;213;225m01a28022-9fbf-7421-bc0f-7e95771ad340[0m
  [2mthis run[0m  [38;2;203;213;225m2026-12-16T18:34:42.927Z · success · executed · key ff6003e88bdf6fbd[0m
  [2mprevious[0m  [38;2;203;213;225m2026-12-16T18:34:42.269Z · cache-hit · up-to-date · key 94886afa36940ed2[0m
  [2mverdict [0m  [38;2;234;179;8mcache key changed: upstream packages/lib#build[0m

[4m[58;2;110;118;129m  [1m[38;2;167;139;250mWhat changed[0m[4m[58;2;110;118;129m [2m1 of 5[0m[4m[58;2;110;118;129m                                                                                                   [0m
  [2mchange   kind      name                before → after[0m
  [38;2;234;179;8mchanged[0m  [38;2;203;213;225mupstream[0m  [1mpackages/lib#build[0m  [38;2;203;213;225m408f7848600b2711 → 7247bc737a60e776[0m

[4m[58;2;110;118;129m  [1m[38;2;167;139;250mRoot cause[0m[4m[58;2;110;118;129m                                                                                                            [0m
  [38;2;147;197;253mpackages/app[0m[2m#[0m[38;2;244;114;182mbuild[0m[2m ← [0m[38;2;244;114;182mpackages/lib[0m[2m#[0m[38;2;244;114;182mbuild[0m[2m ← [0m[1mfile packages/lib/README.md[0m

[4m[58;2;110;118;129m  [1m[38;2;167;139;250mWhat to do[0m[4m[58;2;110;118;129m                                                                                                            [0m
  [2mfile    [0m  [38;2;203;213;225man edit re-runs by design; a file the task does not read belongs out of inputs.files[0m
```

Undo the edit and both tasks come back from the cache, byte for byte:

```ansi title="vx run build --all"
[4m[58;2;110;118;129m  [1m[38;2;167;139;250mSummary[0m[4m[58;2;110;118;129m                                                                                                       [2mvx 0.0.0[0m
  [2mprojects[0m  [38;2;234;179;8m▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰[0m
            [38;2;234;179;8m2 in run[0m [2m·[0m [2m2 total[0m
  [2mtasks   [0m  [38;2;34;197;94m▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰[0m
            [38;2;34;197;94m2 success[0m [2m·[0m [2m2 total[0m
  [2mcache   [0m  [38;2;56;189;248m▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰[0m
            [2mlocal[0m [38;2;56;189;248m2↓[0m

  [2minfo    [0m  4 workers [2m·[0m local cache [2m·[0m run 01a28022-b04c-705d-9fce-f8b6061a3756
  [2mtime    [0m  75ms
```

More in [Caching](../../docs/caching/),
[Why a task missed](../../docs/caching/why-a-task-missed/) and
[vx why names the change](../why-did-this-rerun/).

## One lock, read by every run

`vx lock` reads every `vx.config.ts` once and writes
`.vx/projects.lock`. A run reads only the lock, never a config.

A config vx cannot run correctly is refused there, with the line to
fix. CI runs `vx lock --check`. See [Workspace](../../docs/workspace/)
and [vx lock](../lock-and-frozen/).

## Correct, measured against everyone

The tests of vx, Turborepo, Nx, Vite Task, moon and Nix became one
suite of 2,058 cases. Each case runs sandboxed against all six tools.

```mermaid
xychart-beta
  title "Conformance cases passed, of 2,058"
  x-axis [vx, Nx, Turborepo, moon, Nix, "Vite Task"]
  y-axis "cases" 0 --> 2058
  bar [1989, 1351, 1325, 1211, 1070, 980]
```

<small>Turborepo 2.11.10 · Nx 24.0.2 · Vite Task 1.4.0 · moon 2.6.5 · Nix 2.34.6 · vx main 2026-12-16 · [every case](../../conformance/)</small>

vx passes every case it can run. The 69 it cannot run need features
vx leaves out. A case fails on a wrong output, a stale hit, missing or
extra work, or a crash.

| Conformance | vx | Turborepo | Nx |
| --- | --: | --: | --: |
| cases it can run | 1,989 | 1,733 | 1,776 |
| failed | 0 | 408 | 425 |
| failed on cache, inputs or outputs | 0 | 233 | 257 |
| sandbox cases it can run | 150 | 1 | 1 |

Read [One test suite, six tools](../one-suite-six-task-runners/) for
how the suite works.

## Fast on every run

Each run reads the lock and git, which already hashed your files. Time
each tool adds over the ideal run, lower is better:

| %bench.tasks% tasks, %bench.projects% projects | vx | Turborepo | Nx | Vite Task |
| --- | --- | --- | --- | --- |
| Nothing changed | %bench.vx.warm% | %bench.turbo.warm% | %bench.nx.warm% | %bench.vt.warm% |
| Outputs restored from cache | %bench.vx.restore% | %bench.turbo.restore% | %bench.nx.restore% | %bench.vt.restore% |
| Cold build | %bench.vx.cold% | %bench.turbo.cold% | %bench.nx.cold% | %bench.vt.cold% |

<small>%bench.provenance% · [Benchmarks](../../benchmarks/)</small>

On real repositories, each tool on its own native config:

| Total time | vx | Turborepo |
| --- | --- | --- |
| solidjs/solid, cold build | %bench.real.solid.cold.vx% | %bench.real.solid.cold.rival% |
| vueuse/vueuse, cold build | %bench.real.vueuse.cold.vx% | %bench.real.vueuse.cold.rival% |
| create-t3-turbo, nothing changed | %bench.real.create-t3-turbo.noop.vx% | %bench.real.create-t3-turbo.noop.rival% |

<small>[Real repos](../../compare/real-repos/) · each row's commit, machine and date on that page · most of solid's difference is one script vx's config runs as a single command</small>

## Thousands of projects, still quick

The workspace generator behind the benchmark above, at 10,000
projects, running `build` on all of them, measured for this post:

- nothing changed, whole workspace: **1.27 s**;
- cold build, 10,000 `build` tasks: **21.4 s**;
- `vx lock --check`: **3.16 s**.

<small>linux x64, 4 cores · compiled vx at main 68e66be · `private/vx-bench/generate.ts` · 2026-12-16 · median of 3 runs, cold build one run</small>

The design choices behind these numbers: [Why vx is fast](../why-vx-is-fast/).

## Solid as a rock

Six weeks of bug hunting went into alpha. Every bug found gets a test
that fails without its fix, and a conformance case when a user could
see it.

The hunt also runs other tools' bugs through vx. Read
[How vx stays solid](../how-vx-stays-solid/).

## A cache server that cannot be poisoned

A pull request reads what `main` built. It can never write where `main`
reads.

```mermaid
sequenceDiagram
  participant PR as pull request
  participant S as your cache server
  PR->>S: read: my branch, then main
  S-->>PR: first hit
  PR->>S: write, with the CI's signed token
  S->>S: token says this branch: store there only
```

The server reads your CI's signed OIDC token, a short-lived pass that
names the repo, workflow and branch. No password is stored anywhere.

See [Remote cache](../../docs/remote-cache/), the
[cache server](../../docs/servers/cache/) and
[Branch caches a server enforces](../branch-caches-a-server-enforces/).

## One run over your CI machines

With [Distributed task execution](../../docs/distributed-task-execution/)
(DTE), one `vx run` spreads over workers your own CI starts.

```mermaid
flowchart LR
  O[vx run] --> R[your relay]
  R --> W1[worker 1]
  R --> W2[worker 2]
  R --> W3[mac worker]
  W1 & W2 & W3 --> C[(your cache)]
```

The planner books each task by the time, cores and memory it used last
time. It asks for a worker only when the run would end later without one.

Files move through the cache. The relay passes encrypted messages and
stores nothing.

vx's own CI runs this way on every push, at $0 a year in fees:
[$12k a year saved](../one-run-on-your-own-runners/). More in
[DTE workers that fit the work](../workers-that-fit-the-work/).

## Every run remembers

Each run's tasks, times, cores and memory land in a local SQLite file.
`vx last` replays the last run; `vx why` compares two.

The history plugin shares task times between CI machines, so a fresh
runner starts the longest tasks first. See the
[history server](../../docs/servers/history/) and
[A scheduler that learns](../a-scheduler-that-learns/).

Coding agents read the same history as JSON. See [Agents](../../docs/agents/).

## Host every piece yourself

vx needs no server. Three small servers add what one machine cannot,
and each runs on Bun, Docker or Cloudflare Workers:

| Server | You get |
| --- | --- |
| cache server | CI machines reuse what another built |
| history server | a fresh runner knows each task's time |
| relay | Distributed task execution |

All three start with one `docker compose up -d`. Read
[Host every vx server yourself](../host-every-vx-server/) and
[Servers](../../docs/servers/).

## Plugins are the end game

The core stays small: graph, keys, scheduler, local cache. A plugin
decides the rest: where a task runs, where results live, who watches,
which verbs exist.

```mermaid
flowchart LR
  V[vx core] --> L[lockfiles: npm, pnpm, Yarn, Bun]
  V --> C[remote cache]
  V --> D[Distributed task execution]
  V --> H[history]
  V --> X[Bazel remote execution]
  V --> T[OpenTelemetry, CI]
```

A plugin changes where a command runs, never what it is. `@vzn/vx-reapi`
runs tasks on any Bazel remote execution server, proof the plugin API
is wide enough.

Anyone can build a cloud, a dashboard or another language on top. See
[Plugins](../../docs/plugins/),
[Writing plugins](../../docs/writing-plugins/) and
[A plugin fills one stage](../pipeline-with-seams/).

## Coming from Turborepo or Nx

`vx init` finds `turbo.json` or an Nx workspace and writes native vx
config from it. A config that vx would run wrong is refused with the
line to fix.

See [Migrate](../../docs/migrate/), [vx and Turborepo](../../compare/turborepo/)
and [vx and Nx](../../compare/nx/).

## What alpha means

- vx runs on Linux and macOS.
- Config, lock format and CLI may still change before 1.0.
- A breaking change ships outright and is listed in
  [Upgrading](../../docs/upgrading/).

Start with the [Quickstart](../../quickstart/). More at
[vznjs.github.io/vx](https://vznjs.github.io/vx/).
