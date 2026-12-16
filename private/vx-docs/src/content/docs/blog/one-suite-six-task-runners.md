---
title: 'One test suite, six tools, the same 2,058 cases'
date: 2026-11-07T22:00:00Z
authors:
  - vzn
tags:
  - correctness
  - comparison
excerpt: '2,058 task orchestration cases, compiled from the test suites of Nx, Turborepo, Vite Task, moon, Nix and vx, run sandboxed against all six. Every result is on one page.'
---

Each case is a small workspace and the outcome a user would see. All six
tools run the same 2,058 cases, each in a sandbox.

```mermaid
xychart-beta
  title "Cases passed, of 2,058"
  x-axis [vx, Nx, Turborepo, moon, "Vite Task", Nix]
  y-axis "cases" 0 --> 2058
  bar [1989, 1351, 1325, 1211, 980, 1070]
```

<small>vx main · Turborepo 2.11.10 · Nx 24.0.2 · Vite Task 1.4.0 · moon 2.6.5 · Nix 2.34.6 · 2026-12-16 · [every case](../../conformance/)</small>

## The cases come from every tool's own tests

The cases are compiled from the test suites of Nx, Turborepo, Vite
Task, moon, Nix and vx.

A case names no tool's config. It says which
projects exist, what each task runs, and what must hold afterwards.

```mermaid
flowchart LR
  W[small workspace] --> S[steps: edit, commit, run]
  S --> A1[which commands ran]
  S --> A2[files left on disk]
  S --> A3[exit code]
  S --> A4[what the tool reports]
```

A thin adapter turns the case into each tool's own config. The harness
marks each command as it starts and ends, so "ran" means it ran.

## Where the scores split

| Group    | Cases | vx  | Nx  | Turborepo | moon | Vite Task | Nix |
| -------- | ----: | --: | --: | --------: | ---: | --------: | --: |
| graph    |   295 | 288 | 228 |       186 |  179 |       172 | 101 |
| inputs   |   499 | 486 | 349 |       342 |  352 |       315 | 348 |
| outputs  |   327 | 316 | 229 |       239 |  196 |       213 | 237 |
| affected |   195 | 195 | 130 |       149 |  153 |         0 |   0 |
| watch    |   127 | 127 |  99 |       109 |    0 |         0 |   0 |
| sandbox  |   150 | 150 |   0 |         1 |    0 |         1 | 110 |

A case is N/A for a tool that does not have the feature at all, and an
N/A case counts as not passed: its users cannot get that behaviour
either.

A tool that has the feature but does it its own way still
passes or fails the case.

## Each case says why it matters

```ansi
[1mArgs forwarded to a server reach it as typed, never expanded by a shell[0m
[2mvx[0m        [38;2;34;197;94mpass[0m
[2mmoon[0m      [38;2;34;197;94mpass[0m
[2mNx[0m        [38;2;239;68;68mfail[0m  seen.txt is "<0><0>…", expected "<$(id -u)><`id -u`>…"
```

Every case carries three or four sentences on what goes wrong without
it. Here a second shell ran `$(id -u)`, a command nobody typed.

vx passes all 1,989 cases it can run. The other 69 need features vx
leaves out, and count as not passed.

All cases, filters and each tool's detail: [Conformance](../../conformance/).
More at [vznjs.github.io/vx](https://vznjs.github.io/vx/).
