---
title: 'The sandbox names every file you did not grant'
date: 2026-09-10T23:48:00Z
authors:
  - vzn
tags:
  - correctness
  - sandbox
excerpt: "A cache is only correct if the declared inputs are every file the task reads. Instead of guessing that set, vx runs a task with the paths you grant as the only workspace files it can touch, and fails the run on any other."
---

Forget to declare an input and the cache can serve a stale hit. The
sandbox can find it: grant only what `inputs` lists, and a read of any
other file fails the task and prints the fix.

```ts title=".vx/workspace.ts"
import { defineWorkspace } from '@vzn/vx/config'
import { sandbox } from '@vzn/vx-sandbox'

export default defineWorkspace({ plugins: [sandbox()] })
```

```ts title="packages/a/vx.config.ts"
check: {
  exec: {
    command: 'cat src/index.ts notes.md',
    sandbox: { allow: { read: ['src'] } },
  },
  inputs: { files: ['src/**'] },
  outputs: { files: [] },
  cache: true,
}
```

```sh frame="terminal"
$ vx run packages/a#check
┌─ packages/a#check > $ cat src/index.ts notes.md
export const a = (n: number) => n * 2
export const extra = 1
cat: notes.md: No such file or directory
├─ SANDBOX VIOLATIONS (1) ────────────────────────────────────

openat(notes.md) = -1 ENOENT  [.../packages/a/notes.md]

fix: exec.sandbox.allow: { read: ['notes.md'] }

└─ packages/a#check ── (109ms) failed (exit 1, 1 sandbox violation)
```

Inside the sandbox a file you did not grant does not exist. A failed task
is never cached. Add the file to the grants and to `inputs`: a grant is
access, never an input.

## A sandboxed task starts with nothing

`sandbox: {}` reads nothing in the workspace, writes only its `TMPDIR`
and has no network. Most tasks start with `sandbox: { allow: { read:
['.'] } }`.

`~/.ssh` and `~/.npmrc` stay closed unless a grant names them.

| Grant          | What it opens                                                     |
| -------------- | ----------------------------------------------------------------- |
| `read`         | paths or globs: project-relative, absolute or `~`                 |
| `write`        | the same; a write grant is readable too (`.tsbuildinfo`)          |
| `network`      | `true`, or domains with wildcards, through one proxy per run      |
| `localBinding` | ports a test server listens on                                    |
| `unixSockets`  | unix sockets                                                      |
| `systemInfo`   | named system values                                               |
| `gitConfig`    | writing `.git/config` of a repository inside a write grant        |
| `writeRoot`    | writing the workspace root, for the root's own project (Linux)    |
| `machLookup`   | macOS services                                                    |
| `machRegister` | macOS services the task offers                                    |
| `pty`          | a terminal, on macOS                                              |

Those are the keys of `allow`. `deny` blocks network domains for the whole run. `ignore` hides a known,
harmless denial. Each task lists its own grants, with no defaults.

## Grant no wider than your inputs

```mermaid
flowchart LR
  I["inputs: what reruns the task"]
  A["sandbox.allow: what it may touch"]
  A --> D{read outside the grant?}
  D -->|inside the project| F[task fails, fix printed]
  D -->|outside the project| Q[blocked quietly]
```

vx links neither to the other, so the violation is judged against the
grants alone. Grant `read: ['src', '.eslintrc']` and every failure is an
input you missed.

The fix line never offers `~/.ssh` or another credential store the sandbox walls.

## What it costs

```mermaid
xychart-beta horizontal
  title "One task, cat of two files, vx run --force (ms, min of 20)"
  x-axis ["no sandbox", "sandboxed"]
  y-axis "ms" 0 --> 400
  bar [130.7, 377.7]
```

<small>linux x64, 4 cores, root in a container · vx `0be0367` · 2026-10-23</small>

Turn it on where inputs matter: in CI, and before a task goes to
[remote execution](../remote-execution/).

## Linux and macOS

Linux needs `bwrap`, `socat` and `rg`; the report is vx's own.
macOS uses seatbelt. Windows runs it through WSL.

```mermaid
pie showData
  title "vx's own command tasks"
  "sandboxed" : 132
  "not sandboxed" : 16
```

The 16 are suites a sandbox cannot host, Docker services and checks that
drive the sandbox themselves. Guide: [Sandboxing
tasks](../../docs/sandboxing/).

More at [vznjs.github.io/vx](https://vznjs.github.io/vx/).
