---
title: 'From npm scripts'
date: 2026-10-09T11:20:00Z
authors:
  - vzn
tags:
  - migration
  - dx
excerpt: 'One command turns package.json scripts into vx tasks. npm pre and post hooks keep their order.'
---

`bunx @vzn/vx-migrate` turns your `package.json` scripts into vx
tasks. (Coming from [Turbo](../from-turborepo/) or
[Nx](../from-nx/)? They have their own posts.)

```mermaid
flowchart LR
  P[package.json scripts] --> M[bunx @vzn/vx-migrate]
  M --> C[vx.config.ts per package]
  M --> T[TODO list: inputs and outputs to fill in]
```

## npm hooks keep their order

npm calls `prebuild` before `build` and `postbuild` after it. The
migrator puts the hooks into the task's command, in that order, and
tells you:

```sh frame="terminal"
$ cat packages/app/package.json
{"name":"app","scripts":{"prebuild":"rimraf dist","build":"vite build","postbuild":"node scripts/copy.js"}}

$ bunx @vzn/vx-migrate --dry

─ vx-migrate 0.0.637 ─────────────────────────────────────────
  from      package.json scripts
  dry run   nothing written
  tasks     1 todo
  todo      app#build: npm ran `prebuild` and `postbuild` around this script without being asked; folded into the command in that order
            app#build: cache: add `inputs: { files: ['**'] }, outputs: { files: ['dist/**'] }, cache: true` with this package's real outputs, and narrow the inputs to what it reads …
```

The `&&` list stops at the first part that fails. Arguments after `--` reach
`build` only, as with npm.

If your package manager skips these hooks (Yarn 2+, or npm with
`ignore-scripts`), each hook stays its own task. Hooks like `prepack`
never become tasks.

The full mapping is in the
[vx-migrate README](https://github.com/vznjs/vx/tree/main/packages/vx-migrate#readme).
More at [vznjs.github.io/vx](https://vznjs.github.io/vx/).
