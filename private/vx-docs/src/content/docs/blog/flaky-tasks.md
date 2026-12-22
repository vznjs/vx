---
title: 'Only declared inputs can prove a task flaky'
date: 2026-09-10T23:33:00Z
authors:
  - vzn
tags:
  - dx
  - caching
excerpt: 'vx calls a task flaky only when the same inputs fail, pass and fail again. Your local run history is enough, no service needed.'
---

vx calls a task flaky only when the same inputs fail, pass and fail
again. No service needed: your local run history is enough. This task fails,
passes, then fails, on the same inputs:

```ts
flip: {
  exec: { command: 'bun flip.ts' },   // fails when a marker is absent, passes and removes it when present
  inputs: { files: ['flip.ts'] },
  outputs: { files: [] },
  cache: true,
}
```

```sh frame="terminal"
$ vx run packages/a#flip
└─ packages/a#flip ── (10ms) failed (exit 1)
$ vx run packages/a#flip
└─ packages/a#flip ── (11ms) success
$ vx run packages/a#flip --force
└─ packages/a#flip ── (12ms) failed (exit 1) flaky - passed 1× before
$ vx run packages/a#flip --force
└─ packages/a#flip ── (11ms) success flaky - failed 2× before
```

The first failure isn't flaky: that key had never passed. The second
is: the same key failed, passed and failed again.

<small>Linux x64 · vx 69617eb · 2026-10-23 · local history only</small>

## When vx says flaky

```mermaid
flowchart LR
  F[task fails] --> Q{same key failed,<br/>then passed before?}
  Q -->|no| B[a break]
  Q -->|yes| FL[flaky]
  R[passed only on a retry] --> FL
```

| Record                              | Verdict          |
| ----------------------------------- | ---------------- |
| key failed, never passed            | a break          |
| key failed after only passes        | a break          |
| key passed after only failures      | a recovery       |
| key failed, passed, failed again    | flaky            |
| passed on a retry                   | flaky            |
| task has no `cache: true`           | not judged       |

Without declared inputs, vx can't tell two runs had the same inputs, so
it doesn't judge.

A retry shows the same way:

```sh frame="terminal"
$ vx run packages/a#e2e          # exec.retries: 1
timeout talking to db
vx: retrying packages/a#e2e (attempt 2/2) after exit 1
pass
└─ packages/a#e2e ── (17ms) success flaky - 2 attempts
```

## What you see

The note sits on the task's row:

```ansi
            [38;2;239;68;68mfailed[0m  [2mmiss[0m           [2m—[0m   [38;2;203;213;225m4.21s[0m     [2m—[0m      [2m—[0m       [2m—[0m       [2m—[0m [2mlocal[0m          [38;2;147;197;253mapp[0m[2m#[0m[38;2;96;165;250mtest[0m [2mflaky - passed 3× before[0m
            [38;2;34;197;94msuccess[0m [2mmiss[0m           [2m—[0m  [38;2;203;213;225m12.84s[0m     [2m—[0m      [2m—[0m       [2m—[0m       [2m—[0m [2mlocal[0m          [38;2;147;197;253mapi[0m[2m#[0m[38;2;147;197;253me2e[0m [2mflaky - failed 1× before · 2 attempts[0m
```

`vx info` lists flaky tasks. `vx last --stats --format json` gives each
a `failureMode`:

```json
{"taskId":"packages/a#flip","runs":4,"successRate":0.5,"failureMode":"flaky-fatal"}
{"taskId":"packages/a#e2e","runs":1,"successRate":1,"failureMode":"flaky-recoverable"}
```

## Why it is free

Every cache entry already records its key and outcome. "Did this key
flip before?" is one lookup. Nothing is uploaded: it reads
the same local `cache.db` as `vx why` and `vx last`.

It works from the third run of a key on your machine. The record lives
under `~/.cache/vx/stores`, so every worktree of the repo shares it.

## What it is not

- **Not a blind retry.** A task this record calls flaky gets one more
  attempt when it fails; any other failure is final. A pass on retry
  is *reported*, not quietly made green.
- **Not one machine's memory.** With a history server, every CI job
  shares which keys flipped, and a DTE retry runs on
  another worker.
- **Not a quarantine.** Nothing is skipped, because a skip hides a
  failure.

It is a label. What you do about it is up to you. More at
[vznjs.github.io/vx](https://vznjs.github.io/vx/).
