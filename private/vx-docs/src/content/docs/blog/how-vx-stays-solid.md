---
title: 'How vx stays solid: every bug becomes a test'
date: 2026-12-16T18:40:00Z
authors:
  - vzn
tags:
  - correctness
  - design
excerpt: 'Six weeks of bug hunting before alpha. Every bug found gets a test that fails without its fix, and every behaviour a user can see becomes a conformance case run against six tools.'
---

A stale cache hit is the worst bug a task orchestrator can have. The
run is green and the bytes are wrong. vx spent six weeks hunting them
before alpha.

```mermaid
flowchart LR
  F[a bug is found] --> T[a test that fails]
  T --> X[the fix]
  X --> P[the test passes]
  P --> C[a conformance case]
  C --> S[run against six tools]
```

## A bug is fixed only with its test

Every fix lands with a test that fails without it. About 960 fix pull
requests merged in those six weeks, each with its test.

The core alone has 1,084 test files. They run as 84 parallel shards on
every push.

## What a user sees becomes a case

When a bug changes what a user would see, it also becomes a
conformance case. A case is a small workspace, a few steps and what
must hold afterwards.

```ansi title="inputs/executable-bit"
[1mMaking an input executable runs the task again[0m
[2mvx[0m         [38;2;34;197;94mpass[0m
[2mNix[0m        [38;2;34;197;94mpass[0m
[2mTurborepo[0m  [38;2;239;68;68mfail[0m  packages/a/dist/out.txt is "plain\n", expected "exec\n"
[2mNx[0m         [38;2;239;68;68mfail[0m  packages/a/dist/out.txt is "plain\n", expected "exec\n"
[2mVite Task[0m  [38;2;239;68;68mfail[0m
[2mmoon[0m       [38;2;239;68;68mfail[0m
```

Here `chmod +x` changes only the file's mode. A key that hashes content
alone replays the old output, and the script ships not runnable.

## Other tools' bugs count too

The cases also come from the test suites and fix history of Turborepo,
Nx, Vite Task, moon and Nix. A bug one tool fixed is checked in vx.

```mermaid
xychart-beta
  title "Conformance cases failed, of 2,058"
  x-axis [vx, Nix, "Vite Task", Turborepo, Nx, moon]
  y-axis "cases" 0 --> 450
  bar [0, 288, 357, 408, 425, 438]
```

<small>Turborepo 2.11.10 · Nx 24.0.2 · Vite Task 1.4.0 · moon 2.6.5 · Nix 2.34.6 · vx main 2026-12-16 · [every case](../../conformance/)</small>

vx passes all 1,989 cases it can run. The other 69 need features vx
leaves out, and count as not passed.

## A run never guesses

- A task's key is known before it runs, from files git already hashed.
- An input edited mid-run fails the task, and nothing is saved.
- After a hit, `dist` holds exactly what was cached.

Read [Every cache key is known before anything runs](../cascade-through-inputs/),
[When an input moves mid-run](../inputs-that-move/) and
[After a cache hit, dist holds only what was cached](../strict-output-ownership/).

Every case, with why it matters: [Conformance](../../conformance/). More at
[vznjs.github.io/vx](https://vznjs.github.io/vx/).
