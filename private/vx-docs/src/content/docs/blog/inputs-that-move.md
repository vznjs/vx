---
title: 'When an input moves mid-run, vx fails the task'
date: 2026-10-12T17:40:00Z
authors:
  - vzn
tags:
  - caching
  - correctness
excerpt: 'Save a file while a build runs and vx fails that build, so nothing is cached or deployed from the wrong source.'
---

Save a file while a build runs, and vx fails that build. Nothing is
cached or deployed from the wrong source.

```sh frame="terminal"
$ (sleep 0.5; echo "// saved mid-build" >> packages/a/src/index.ts) &
$ vx run packages/a#slow
┌─ packages/a#slow > $ sleep 1 && mkdir -p gen && cp src/index.ts gen/copy.ts
[vx] packages/a#slow: `packages/a/src/index.ts` changed after its key was taken — the result is not saved, and inputs.stability.severity is 'error', so the task fails; if the task generates it, declare it in outputs; if it rewrites it in place, set inputs.stability: { strategy: 'mutable' }, or { severity: 'warn' } where the bytes change
└─ packages/a#slow ── (1.02s) failed (packages/a/src/index.ts changed during the run, exit 1)
  tasks     1 failed · 1 total

$ vx run packages/a#slow
└─ packages/a#slow ── (1.02s) success
  cache     local 1↑
```

<small>Demo workspace · vx main · 2027-01-01</small>

The next run builds your edit. Under `vx watch` nothing fails: it builds
again by itself.

## Why it fails

```mermaid
sequenceDiagram
  participant vx
  participant T as task
  participant F as src/index.ts
  vx->>F: read inputs, take the key
  vx->>T: run the command
  Note over F: you save an edit
  T-->>vx: done
  vx->>F: lstat: written after the key?
  vx-->>vx: yes, save nothing, fail
```

The key named the old bytes, and the output came from new ones. Saved
under that key, a later hit would bring back the wrong output. A deploy
after it would ship bytes no commit holds.

## Same bytes still count

You save an edit mid-build, then undo it. The bytes match again, but the
output was built from the edit. So any write after the key counts,
whatever it holds.

The check is the same on CI, where another task can do the same thing.

## A tool that rewrites its own input

tsdown rewrites `package.json` with the same bytes every build. Tell vx
to compare bytes for that task:

```ts
build: {
  exec: { command: 'tsdown' },
  inputs: { files: ['src/**', 'package.json'], stability: { strategy: 'mutable' } },
  outputs: { files: ['dist/**'] },
  cache: true,
},
```

| Setting | Does |
| --- | --- |
| `strategy: 'mutable'` | compares bytes, not write times |
| `strategy: 'unchecked'` | no check |
| `severity: 'warn'` | keeps the run green, skips the save |

The env vars `VX_INPUTS_STABILITY_STRATEGY` and
`VX_INPUTS_STABILITY_SEVERITY` set the default.

A failed task's line names the file, and `vx last --failed --format
json` reports `inputMoved`. If the file is generated, declare it as an
output.

## Downstream fails too

An edit also fails every task running over that file's build, however far
down the graph. Every saved entry means what its inputs say. Details:
[Caching](../../caching/).

More at [vznjs.github.io/vx](https://vznjs.github.io/vx/).
