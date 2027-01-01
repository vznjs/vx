# Config schema

Every field you can write in a project's `vx.config.ts` and in the
workspace's `.vx/workspace.ts`.

Both files may end in `.ts`, `.mts`, `.js`, `.mjs`, `.cts` or `.cjs`.
The workspace file is required: it marks the workspace root (cli.md § The
workspace root).

The TypeScript types live in `src/config.ts` and are re-exported from
`@vzn/vx`.

## File layout

```text
<workspaceRoot>/
├── vx.config.ts                 (optional: the root project, named `//`)
├── .vx/
│   ├── workspace.ts             (required: marks the root; workspace-wide settings)
│   ├── projects.lock      (`vx lock`: configs, each task once; committed)
│   ├── dependencies.lock        (`vx lock`: edges and digests per project; committed)
│   ├── .gitattributes           (both locks `linguist-generated eol=lf`; written when missing)
│   ├── .gitignore               (`/cache`, `/tmp`; written by `vx init` and the cache when missing)
│   ├── cache/                   (machine-local state; git ignores it)
│   └── tmp/                     (a run's scratch files; git ignores it)
└── <any>/<dir>/
    ├── vx.config.ts             (this directory is a project; its tasks)
    └── vx.lock.json             (`vx lock`: its resolved config, pretty, for review)
```

**A project is a directory holding a `vx.config.*`**, in any language.
`vx lock` finds them and records each one in the lock.

A run takes its projects from the lock. After you add a config, run
`vx lock` so the next run sees it.

A project's name is its config's `name`, else the name a `discover` plugin
gives, else its path from the root (`apps/web`). The root is `//`.

<details class="vx-deeper" data-level="3">
<summary><span class="vx-deeper-badge vx-deeper-details">Details</span> <span class="vx-deeper-title">Every rule</span></summary>
<div class="vx-deeper-body">

- `package.json`: core reads none, and no package-manager member list. A
  `vx.config.*` is what makes a project.
- `vx lock` looks at git's tracked and unignored files, and records each
  project by directory.
- `packages/x/.vx/workspace.ts`: a config at or under a nested
  workspace, ignored or not, belongs to that workspace.
- `vx lock` records each nested workspace root too. An outer project's
  outputs stop there, as at a nested project; its inputs do not.
- `discover` plugin: it may add directories with no config.
  `@vzn/vx-lockfile` adds the package manager's members.
- A plugin-added directory whose config git ignores is refused, naming the
  plugin and the file.
- `discover` runs under `vx lock` only. The lock records the projects,
  names and edges it returned, and a run uses that record.
- `package.json#name`: the name `@vzn/vx-lockfile` gives a project.
- Two projects with one name are refused, naming both directories.

</div>
</details>

## Project config

A project's `vx.config.ts` names the project, labels it, and declares its
tasks.

```ts
import { defineProject } from '@vzn/vx/config'

export default defineProject({
  name: 'web',
  tags: ['scope:web', 'type:app'],
  tasks: {
    <taskName>: TaskConfig,
    ...
  },
})
```

```ts
interface ProjectConfig {
  name?: string // what `<name>#<task>`, filters and `dependsOn` address; no "#"
  tags?: readonly string[] // labels for `--filter tag:<name>`, each once
  tasks?: Record<string, TaskConfig> // keyed by task name
}
```

`tasks` maps each task name to its `TaskConfig`. You run one with
`vx run build` or `vx run web#build`.

`defineProject` only helps TypeScript: autocomplete, and checks against
the schema. It does nothing at run time.

The same checks without a runtime import, the form `vx init` and
`@vzn/vx-migrate` write:

```ts
import type { ProjectConfig } from '@vzn/vx/config'

export default { name: 'web' } satisfies ProjectConfig
```

The config is JSON data: a function, a `Date` or a `Map` in it is
refused. `vx lock` evaluates it once, from the workspace root.

<details class="vx-deeper" data-level="3">
<summary><span class="vx-deeper-badge vx-deeper-details">Details</span> <span class="vx-deeper-title">Every rule</span></summary>
<div class="vx-deeper-body">

- `satisfies ProjectConfig` does not check `dependsOn` names against the
  task keys. `defineProject` does.
- Only `vx lock` and `vx lock --check` evaluate a config. A file it
  writes is written then; a run or `vx show` reads the lock.
- A default export that is a Promise is awaited, as top-level await is.
  A function is refused: export what it returns.
- `import type`: Bun erases it, so the file loads in a workspace that runs
  the `vx` binary without the package installed.
- Either form is fine: vx reads the object.
- `@vzn/vx/config` is the schema alone (`src/config.ts`, which imports
  nothing). Your type checker checks that one file.
- `@vzn/vx` and every plugin package ship type files (`types/`), so your
  type checker never walks their Bun source. With `skipLibCheck: true` no
  `@types/bun` is needed.
- `moduleResolution: "node"` (node10): `@vzn/vx/config` resolves under
  it, as under every other mode.
- `tsconfig.json` with no `include` takes every `.ts` beside it,
  `vx.config.ts` too. An emitting build's output then moves: `dist/main.js`
  becomes `dist/src/main.js`.
- `"include": ["."]` reaches the config and compiles it into the output
  too.
- Fix for both: add the config's file name to that tsconfig's `exclude`.
  `vx init` and `@vzn/vx-migrate` say so where they write one.
- Why JSON: the cache key folds `JSON.stringify` of each task's config,
  `vx lock` stores the same JSON, and `vx watch` re-reads a config as
  JSON.
- A value JSON cannot carry is refused on every path, before the schema.
  Otherwise it would be dropped, rewritten or refused depending on the
  path.
- `() => {}`, a symbol, a bigint, `NaN`, `±Infinity`: refused.
- `[undefined]`: refused, JSON writes `null`.
- A cycle: refused.
- `get x() {}` or a setter: refused. Each read may answer differently;
  vx never calls it.
- A symbol key or a non-enumerable property: refused, JSON drops each.
- `new Date()`, a `Map`, `Set`, `RegExp` or class instance: refused. Only
  a plain object or an array is data.
- Nesting deeper than 256 levels: refused.
- `{ description: undefined }` is fine: JSON drops it and the schema reads
  it as absent. A preset's optional field (`description: opts.description`)
  relies on this.
- `.vx/workspace.ts` is not held to the JSON rule: its plugins are objects
  of functions.
- `process.env.CI` in a config is fixed by whoever ran `vx lock`.
  `vx lock --check` under the other value fails.
- `process.cwd()` and `PWD` are the workspace root while `vx lock`
  evaluates a config, from any directory. The lock does not depend on
  where you ran it.
- `import.meta.dir` is the config's own directory, an absolute path.
- `import.meta.dir` in a command locks this checkout's path: another
  checkout fails `vx lock --check` and keys apart. `vx lock` warns.
- `scripts/gen.ts`: a command runs in its project's directory, so name a
  script relative to it.
- `$VX_RUN_WORKSPACE/scripts/gen.ts` names a script from the workspace
  root.
- `console.log` in a config goes to stderr, a child it spawns included: a
  verb's stdout is its output.
- A task name is what `dependsOn`, `inputs.tasks` and the CLI spell. One
  they could not spell is refused at load:
- `''`: an empty name.
- `' build'`: surrounding whitespace.
- `a#b`: `#` separates project and task.
- `b*`: `*` is a pattern.
- `x,y`: `--exclude-dependencies` reads `,` as a list.
- `^build`: a leading `^` means dependencies' tasks.
- `!build`: a leading `!` is a negation.
- `-build`: a leading `-` is a CLI flag.
- `ESC` or `\r` in a task or project name: refused. vx prints names raw,
  and one could retitle the terminal.

</div>
</details>

### `name` (optional)

The project's name: what `web#build`, `--filter web` and `dependsOn` use
to reach it.

```ts
import { defineProject } from '@vzn/vx/config'

export default defineProject({ name: 'web' })
```

Default: the name a `discover` plugin gives, else the project's path
(`apps/web`).

<details class="vx-deeper" data-level="3">
<summary><span class="vx-deeper-badge vx-deeper-details">Details</span> <span class="vx-deeper-title">Every rule</span></summary>
<div class="vx-deeper-body">

A name `dependsOn`, `--filter` or the command line could not spell is
refused by `vx lock`:

- `' web'`: surrounding whitespace.
- `a#b`: `#` separates project and task.
- `web*`: `*` is a pattern.
- `^web`: a leading `^` means dependencies' tasks.
- `!web`: a leading `!` is an exclusion.
- `-web`: a leading `-` is a flag, so `vx run -web#build` could not name it.
- `tag:web`: a leading `tag:` is a tag filter.
- `web...` or `...web`: a dependency walk.
- `web[main]`: a trailing `[<ref>]` is a git range.
- `./web`, `{web}`, `web{dir}`: a directory form.
- `../web`: a name with a `/` is also a directory, and this one is outside the workspace.
- A name a plugin gives, and a project's path name, follow the same rule.
- A plugin's name (a `package.json` `name`) is refused with its folder:
  rename it there.

</div>
</details>

### `tags` (optional)

Labels for picking projects: `vx run test --filter tag:app` runs `test`
in every project tagged `app`.

```ts
import { defineProject } from '@vzn/vx/config'

export default defineProject({ tags: ['type:app', 'scope:web'] })
```

| Write                      | Means                              |
| -------------------------- | ---------------------------------- |
| `--filter tag:type:app`    | the projects tagged `type:app`     |
| `--filter 'tag:scope:*'`   | the projects with any `scope:` tag |
| `--filter '!tag:type:app'` | every project but those            |

Default: no tags. The filter syntax is in `cli.md` § Filter DSL.

<details class="vx-deeper" data-level="3">
<summary><span class="vx-deeper-badge vx-deeper-details">Details</span> <span class="vx-deeper-title">Every rule</span></summary>
<div class="vx-deeper-body">

Each tag is a non-empty string a tag filter can name, or it is refused at
load:

- `' app'`: surrounding whitespace.
- `app*`: `*` is a pattern.
- `ESC` or another control character: `vx show` prints tags raw.
- `app...`: ending in a dependency walk.
- `app[main]`: ending in a git range.
- A `project` plugin may set or edit tags. The adoption plugin `nx()`
  gives each project its existing tags unless the vx.config has its own.
- No cache key holds a tag: it changes no task's behaviour, so editing
  one re-runs nothing.

</div>
</details>

## `TaskConfig`

A task is one entry under `tasks`: what it runs, what runs first, what it
reads and writes, and whether it caches.

```ts
interface TaskConfig {
  description?: string // one-line blurb for the picker / --dry view
  exec?: ExecConfig // omit to declare a group task
  dependsOn?: readonly string[] // tasks that run first
  inputs?: InputsConfig // what the task reads: its key, cached or not
  outputs?: TaskOutputs // what it writes, cached or not
  cache?: boolean // caching is opt-in; needs `exec`, `inputs` and `outputs`
}
```

A task with `exec` does work. A task without `exec` is a **group task**:
it declares `dependsOn` or `inputs`, to gather tasks or to be a key.

```ts
check: {
  dependsOn: ['lint', 'test']
}
```

<details class="vx-deeper" data-level="3">
<summary><span class="vx-deeper-badge vx-deeper-details">Details</span> <span class="vx-deeper-title">Every rule</span></summary>
<div class="vx-deeper-body">

- `{}`: a task with none of `exec`, `dependsOn` and `inputs` is refused
  at load. A no-op task is almost always a config mistake.
- `dependsOn: []` is the deliberate empty group: a task by that name
  exists and does nothing.
- No `build` declared by the config or its plugins: the project gets one.
  It is a no-op task with `dependsOn: ['^build']` and `inputs.files:
['**']`, no outputs.
- That `build` runs nothing, but a dependant behind `^build` folds its
  key. A package used as source moves its dependants' keys and reaches
  them under `--affected`.
- A config can declare a no-op task too (No-op tasks, below).
- `vx run build` alone does not select the given `build`. Where no
  selected project declares `build`, it is refused as any undeclared name
  is.
- `lib#build` names it, and a dependant's `^build` reaches it.
- `vx show` and `vx info` count it. `vx show build` and the `vx build`
  hint name declared tasks, so they do not.
- Its `^build` needs an edge source, as any `^` does: with no plugin
  returning `deps`, running it is refused.

</div>
</details>

### `description` (optional)

```ts
description?: string
```

A one-line note on what the task does, shown in the task picker and in
`vx run --dry`.

```ts
test: {
  description: 'bun test against the tests/ tree',
  exec: { command: 'bun test' },
  inputs: { files: ['src/**', 'tests/**', 'package.json'] },
  outputs: { files: [] },
  cache: true,
}
```

Default: none.

<details class="vx-deeper" data-level="3">
<summary><span class="vx-deeper-badge vx-deeper-details">Details</span> <span class="vx-deeper-title">Every rule</span></summary>
<div class="vx-deeper-body">

- No effect on scheduling or execution.
- Editing it costs one re-run: it is in the cache key. The key hashes the
  whole resolved task config (`caching.md`, step 5).
- Carving exceptions out of that object is what invites stale hits, so
  `description` gets none.
- `vx run` with no task, in a terminal: the picker prints it right of
  each `pkg#task` id.
- `vx run --dry`: printed on a second, indented line under the
  cache-status row.
- `vx run --dry --format json`: `description` is on each task entry.

</div>
</details>

### `exec` (optional — required for non-group tasks)

`exec` is the one command a task runs, and how: its environment, time
limit, retries and where it may run.

```ts
build: {
  exec: { command: 'vite build', timeout: '5m', env: { define: { NODE_ENV: 'production' } } },
}
```

```ts
interface ExecConfig {
  command: string // shell command, run from the project's dir
  remote?: boolean | 'only' // placement: pin here, or remote-only (see below)
  platforms?: readonly Platform[] // the machines it can run on, any of them (see below)
  worker?: string // the worker type a distributed run runs it on (see below)
  env?: ExecEnv // optional per-task env layering
  timeout?: Duration // '30s', '2m': before vx SIGTERMs the child (see below)
  retries?: number // max additional attempts after a failure (see below)
  allowFailures?: readonly string[] // exit codes it may fail with, the run still passing (see below)
  persistent?: PersistentConfig // long-running task (dev server, watcher)
  interactive?: boolean // reads the terminal: a prompt, a REPL (see below)
  sandbox?: SandboxConfig // opt-in OS sandbox for this command
}
```

Default: none. A task without `exec` is a group
([below](#group-tasks-no-exec)).

#### `command` (required)

The shell command the task runs, from the project's directory.

```ts
exec: {
  command: 'vite build'
}
```

| Write                            | Means                                  |
| -------------------------------- | -------------------------------------- |
| `vite build`                     | one command                            |
| `gen && vite build`              | `vite build` runs only if `gen` passes |
| `vite build > build.log 2>&1`    | redirects work                         |
| `vx run build -- --mode staging` | adds `--mode staging` to this run      |

Default: none, the field is required.

<details class="vx-deeper" data-level="3">
<summary><span class="vx-deeper-badge vx-deeper-details">Details</span> <span class="vx-deeper-title">Every rule</span></summary>
<div class="vx-deeper-body">

- `sh -c` runs it (`dash` on macOS, as Linux's `sh` is), so POSIX shell
  works: pipes, redirects, `&&` chaining.
- `find src -name "*.snap" | xargs rm -f`: a pipe is fine.
- `gen && vite build && cp -r assets dist/`: chain as many steps as you
  need.
- `vx run test -- --bail 'a b'`: the child sees `bun test --bail 'a b'`.
  Args after `--` are appended to `command`.
- Each forwarded arg is POSIX single-quoted unless it holds only safe
  characters.
- Forwarded args are folded into the cache key: different args make
  distinct cache entries.
- No `commands: string[]`: caching is per task. To cache steps apart
  (`codegen`, then `build`), make two tasks linked by `dependsOn`.
- Otherwise `&&` in the shell is the right tool.
- `prebuild` and `postbuild` in package.json: vx runs `command` as
  written, so they run only when the command runs that script through npm.
- In that case the package.json is an input: list it in `inputs.files`,
  or an edited hook replays a stale hit.
- Better: put the steps in the command
  (`rimraf dist && vite build && node scripts/copy.js`), as
  `bunx @vzn/vx-migrate` does when it maps scripts.

</div>
</details>

#### `timeout` (optional)

How long one attempt may run before vx stops it with SIGTERM.

```ts
build: { exec: { command: 'vite build', timeout: '2m' } }
```

| Write     | Means         |
| --------- | ------------- |
| `'500ms'` | half a second |
| `'30s'`   | 30 seconds    |
| `'2m'`    | 2 minutes     |
| `'1h'`    | 1 hour        |
| `'1d'`    | 1 day         |

Default: no limit, unless the run sets one (`--timeout`, `run.timeout`).

<details class="vx-deeper" data-level="3">
<summary><span class="vx-deeper-badge vx-deeper-details">Details</span> <span class="vx-deeper-title">Every rule</span></summary>
<div class="vx-deeper-body">

- `timeout: 120`: refused by `vx lock`. Write a number and a unit: `ms`,
  `s`, `m`, `h` or `d`.
- Each attempt's time counts from its spawn. A
  [retry](#retries-optional) gets the whole limit again.
- A sandbox's setup, its wrap included, is vx's time, not the task's.
  Time stopped by Ctrl-Z is not run time either.
- A task that overruns is killed with its whole process group, so what it
  forked goes too. It is reported `failed` (timed out), never cached.
- Its `[vx] timed out after …` line names whose limit it was, the task's
  `exec.timeout` or the run's, and how to raise it.
- A timeout is a real failure. A Ctrl-C teardown is reported `aborted`
  instead.
- It bounds the task's `inputs.runtime` and `inputs.workspaceRuntime`
  probes too, counted from each probe's start: one with no answer by then
  fails the task before its command runs (see `inputs.runtime`).
- A persistent task: `timeout` bounds the readiness wait instead. If
  `readyWhen` has not matched in time, the child is SIGTERMed and the task
  fails (see `persistent` below).
- Its `not ready` line names whose limit it was too.
- A persistent task with no `readyWhen` is ready on spawn, before the timer
  can fire, so its timeout does nothing.
- A plugin executor: the timeout aborts the request's `signal`. Core
  cannot kill a process the executor spawned.
- After that abort, any exit is reported timed out, a 0 from a child that
  trapped the stop included.
- An executor still running after the kill grace is abandoned.
- `'2147483647ms'` (about 24.8 days) is the most: the largest delay a
  timer can hold.
- A larger value does not mean no limit: the platform cuts it to 1 ms and
  the task would fail at spawn. vx refuses it at load.
- For no limit, omit `timeout`.
- The same bound holds for `--timeout`, the workspace's `run.timeout` and
  `VX_RUN_TIMEOUT`. Past it, each is refused under its own name.
- No `exec.timeout`: the run-level default applies, if one is set.
- Order, highest first: `exec.timeout`, `--timeout <duration>` /
  `RunOptions.timeout`, `VX_RUN_TIMEOUT`, the workspace's `run.timeout`
  (see workspace config below). Per-task always wins.
- The run-level defaults are run options, so, like `--retries`, they never
  touch a cache key: a `--timeout` run hits a plain run's entry.

</div>
</details>

#### `retries` (optional)

How many more times vx runs a task after a failed attempt.

```ts
test: { exec: { command: 'bun test', retries: 1 } }
```

| Write        | Means                                           |
| ------------ | ----------------------------------------------- |
| `retries: 0` | fail on the first non-zero exit, no flaky retry |
| `retries: 1` | up to 2 runs                                    |
| `retries: 2` | up to 3 runs                                    |

Default: `run.retries` if set, else none. A task the run history knows
as flaky still gets one more attempt.

<details class="vx-deeper" data-level="3">
<summary><span class="vx-deeper-badge vx-deeper-details">Details</span> <span class="vx-deeper-title">Every rule</span></summary>
<div class="vx-deeper-body">

- Any failure is retried, a `timeout` kill included.
- A [sandbox](#execsandbox-optional) violation is never retried: it is a
  missing grant, not a flake. A tool that reads differently each time
  would pass a retry, cached green with the grant never named.
- A Ctrl-C teardown (`aborted`) is never retried: the run is tearing
  down.
- `--fail-fast`: a task it kills when it stops the run is not retried. It
  ends `aborted`, even when its retry was already announced and
  preparing.
- A key not derived (an `inputs.runtime` probe that failed or gave no
  answer) is not retried: no attempt ran. The next run asks the probe again.
- Declared outputs are cleaned before each retry, as before the first
  attempt. A failed attempt's partial outputs cannot leak into the next.
- No clean deletes or resets a committed file. The next attempt starts from
  what the failed one left in it, and that result is
  [not saved](caching.md#strict-output-ownership).
- A process a failed attempt left running may still write into the next
  attempt's outputs. That pass is not saved, with the same warning as a
  passing attempt's leftover.
- Every attempt streams its output live. Between attempts vx writes one
  stderr line into the task's stream, ending in the reason:
- `vx: retrying <id> (attempt <k>/<total>) after exit <code>`: the
  command failed.
- `… after a timeout`: `timeout` killed the attempt.
- `… after exit 0 with outputs it never wrote`: the command exited 0
  and a literal output was missing.
- The last attempt decides. The first pass wins and is what gets cached:
  its output only, not the failed attempts' output too.
- Every attempt fails: the task is `failed` with the last exit code, and
  nothing is cached.
- The reported duration sums every attempt. A saved entry keeps the
  producing attempt's time.
- `retries` is part of the resolved config, so declaring it makes a
  distinct cache key. Tasks without it keep their keys byte for byte.
- `retries` with `persistent` is a config error, like `cache` with
  `persistent`: a persistent task has no exit to retry.
- `run.retries` (`vx run --retries <n>`, `VX_RUN_RETRIES`) is the
  run-level default, for tasks that declare no `retries`.
- The run-level default never applies to a persistent task: a server that
  fails before it is ready fails at once.
- Config always wins, `retries: 0` included. The flag never affects cache
  keys.
- With neither set, a task the run history knows as **flaky** gets one
  more attempt when it fails.
- Flaky means: its key failed and passed before, or one of its keys failed,
  passed and failed again, or a pass took a retry.
- The run history keeps that until a bounded `vx cache clean` drops what
  is over 30 days old.
- Only a cached task has that record, and a timeout always fails.
- `@vzn/vx-dte` (distributed task execution): a retry runs on another
  worker than the attempt that failed.
- `@vzn/vx-history` with a history server shares the record across CI
  machines: a task it names flaky is retried the same way.
- The flaky retry is decided at run time, so it never touches the key.
  `retries: 0` turns it off.

</div>
</details>

#### `allowFailures` (optional)

The exit codes this task may fail with while the run still passes: a
deploy to a preview host, an end-to-end suite against a shared service.

```ts
import { defineProject } from '@vzn/vx/config'

export default defineProject({
  tasks: {
    'deploy.preview': {
      exec: { command: 'wrangler deploy --env preview', allowFailures: ['*'] },
    },
  },
})
```

| Write         | Allows           |
| ------------- | ---------------- |
| `['*']`       | any exit code    |
| `['2', '4']`  | only those codes |
| `['*', '!1']` | any code but `1` |

Default: none. The task still fails: shown `failed (exit 3, allowed)` in
amber, never cached. Only the run's exit and `--fail-fast` ignore it.

<details class="vx-deeper" data-level="3">
<summary><span class="vx-deeper-badge vx-deeper-details">Details</span> <span class="vx-deeper-title">Every rule</span></summary>
<div class="vx-deeper-body">

- An entry is `'*'` or a code from 1 to 255, either with `!` before it
  to leave it out. `vx lock` refuses anything else, and a list of `!`
  entries alone, naming the `'*'` it needs.
- A shell's `128 + n` code (`137`) is a code like any other.
- A `timeout` kill, a [sandbox](#execsandbox-optional) violation, missing
  outputs and an input that moved during the run always fail the run.
- With [`retries`](#retries-optional), the last attempt's code decides.
- A task that depends on it, in the same run, is skipped, and that skip
  fails the run. A group over it (`e2e` over `e2e.playwright`) runs
  nothing, so it passes.
- `run.allowFailures: false` (`--allow-failures=false`,
  `VX_RUN_ALLOW_FAILURES=false`) ignores every list: any failure fails
  the run.
- On GitHub Actions its annotation is a warning, not an error.
- Not allowed on a `persistent` task: it has no exit.
- Folded into the task's key, as `retries` is.

</div>
</details>

#### `remote` (optional)

Whether a remote executor may run this task on another machine. `false`
keeps it on the machine that started the run.

```ts
exec: { command: 'docker build -t web .', remote: false }
```

| Write    | Means                                                                    |
| -------- | ------------------------------------------------------------------------ |
| `true`   | any executor may take it                                                 |
| `false`  | only this machine: a local daemon, a Docker socket, a device, a VPN host |
| `'only'` | only a remote worker; here it is a no-op                                 |

Default: `true`.

<details class="vx-deeper" data-level="3">
<summary><span class="vx-deeper-badge vx-deeper-details">Details</span> <span class="vx-deeper-title">Every rule</span></summary>
<div class="vx-deeper-body">

- `remote: false` is never offered to an executor that declared itself
  `remote`.
- `remote: false` with no executor plugin changes nothing: the workspace
  already runs every task here.
- `exclusive` executors (`@vzn/vx-dte`) run every task elsewhere: they
  take a `remote: false` task too, and every pin below.
- `persistent: {}` pins a task here, and everything that depends on it,
  transitively, whatever they declare: a worker cannot reach a port served
  on this machine.
- `@vzn/vx-dte` lifts that pin: each worker starts the server once, beside
  its dependants, and this machine never does.
- With an executor that is not `exclusive`, a server with `exec.remote: false`
  stays here.
- `sandbox: { … }` pins a task here, and its dependants: the sandbox runs
  on this machine, and a boundary a worker does not enforce would pass
  without checking anything.
- An executor that enforces the sandbox where it runs (`@vzn/vx-dte`) is
  offered sandboxed tasks.
- `inputs: { runtime: [ … ] }` or `workspaceRuntime` pins a task here: its
  key holds this machine's answer, which a worker cannot prove it shares.
  Its dependants are not pinned.
- Placement is decided once per task, before scheduling, so the scheduler
  knows which pool the task takes (see
  [execution.md](execution.md#executor-pools)).
- `remote: 'only'` is for a task that builds a remote input tree, like an
  install feeding remote workers. On this machine it never runs, and its
  outputs are never cleaned or restored here.
- With a remote executor, an `'only'` task runs on a worker. Its outputs
  stay in the remote store, and dependants' input trees point at them
  there: worker to store to worker, never via this machine.
- With no remote executor, an `'only'` task succeeds without running.
  Dependants use this machine's own state (your own `node_modules`).
- An `'only'` task keys as a real run of it does. A task that depends on
  it, directly or not, still reads the cache but saves nothing.
- Why: an entry built from your local state would sit where a run over
  the task's real outputs looks.
- `remote: 'only'` with no `cache` is refused at load: its inputs are what
  a worker reproduces, and its key addresses its remote record.

  ```ts
  install: {
    exec: { command: 'bun install --frozen-lockfile', remote: 'only' },
    inputs: { files: ['package.json', 'bun.lock'] },
    outputs: { files: ['node_modules/**'] },
    cache: true,
  },
  build: { dependsOn: ['install'], /* … */ },
  ```

- Not in the cache key: `remote` is stripped, `'only'` included, and so is
  [`worker`](#worker-optional), the other placement field.
- Why: a remote executor promises the same command over the same inputs
  gives the same outputs. A key that moved with placement would split a
  laptop from a worker pool over nothing.

</div>
</details>

#### `platforms` (optional)

The machines this task can run on, any of them.

```ts
exec: { command: 'xcodebuild -scheme App', platforms: ['darwin-arm64', 'darwin-x64'] }
```

| Write          | Means                  |
| -------------- | ---------------------- |
| `linux-x64`    | Linux on Intel or AMD  |
| `linux-arm64`  | Linux on ARM           |
| `darwin-x64`   | macOS on Intel         |
| `darwin-arm64` | macOS on Apple silicon |

Default: none, the task runs on any machine.

<details class="vx-deeper" data-level="3">
<summary><span class="vx-deeper-badge vx-deeper-details">Details</span> <span class="vx-deeper-title">Every rule</span></summary>
<div class="vx-deeper-body">

- `platforms: ['linux']` is refused at lock: the names are fixed,
  `os-arch`, as Bun's compile targets.
- Locally, a task whose platforms leave this machine out is skipped, never
  failed, and so is everything that depends on it. The run stays green and
  says why, once, and on the task's row:

  ```ansi
  [4m[58;2;110;118;129m  [1m[38;2;167;139;250mWarnings[0m[4m[58;2;110;118;129m                                                                                                              [0m
  [1m[38;2;234;179;8m[vx][0m[2m skipped on linux-x64, with what depends on them: app#ios:build needs darwin-arm64 or darwin-x64[0m

  [4m[58;2;110;118;129m  [1m[38;2;167;139;250mTasks[0m[4m[58;2;110;118;129m     [2mstatus  cache     ±usual    time   cpu    mem outputs  blocks worker         task[0m[4m[58;2;110;118;129m                           [0m
              [38;2;234;179;8mskipped[0m [2m—[0m              [2m—[0m       [2m—[0m     [2m—[0m      [2m—[0m       [2m—[0m       [2m0[0m [2m—[0m              [38;2;147;197;253mapp[0m[2m#[0m[38;2;129;140;248mios:build[0m [2m• needs darwin-arm64 or darwin-x64, this is linux-x64[0m
  ```

- `otherPlatform: { needs, host }` is how a `run()` outcome and telemetry
  carry the skip. A dependant's `blockedBy` names the task (in
  `vx last --format json` too).
- On CI (`CI` or a provider's variable set), every task runs or the run
  fails: a task whose platforms leave the machine out refuses the run
  before any task starts.
- On CI, run a target that holds only this platform's tasks, or one DTE
  run with a worker of each platform.
- With an executor that routes by platform (`@vzn/vx-dte`, whose machines
  each name a `platform`), the task runs on a worker of one of its
  platforms.
- That worker is on this machine's platform if the executor has one, else
  on the first listed platform the executor has.
- A task none of whose platforms the executor runs refuses the run before
  anything starts. Other remote executors are never offered it.
- A server started beside it (`persistent`) binds it too, by its own
  `platforms` and `worker`. Where no worker fits both, the run is refused.
- A task naming no platforms: `@vzn/vx-dte` runs it on this machine's
  platform when its worker type has machines of it.
- So a worker of another platform runs only the tasks that name it, and
  leaves once they are done.
- In the cache key: the list is config, and the platform the task runs on
  is folded too, so each platform keeps its own entry.
- A task naming no platforms folds no platform.

</div>
</details>

#### `worker` (optional)

Which worker type of a distributed run takes this task. `platforms` says
where it _can_ run; `worker` says where it _should_.

```ts
exec: { command: 'playwright test', worker: 'ubuntu' }
```

Default: none, the first worker type that can run it.

<details class="vx-deeper" data-level="3">
<summary><span class="vx-deeper-badge vx-deeper-details">Details</span> <span class="vx-deeper-title">Every rule</span></summary>
<div class="vx-deeper-body">

- `worker: 'ubuntu'` names a worker type, as `@vzn/vx-dte`'s `workers`
  names it. Only machines of that type take the task.
- The run is refused before anything starts when no worker type has that
  name, or none of its machines runs one of the task's `platforms`.
- Omitted, the task goes to the first worker type, in declared order, with
  a machine on one of its platforms.
- So list a slow or costly worker type last: it gets only the tasks no
  other type can take.
- Locally, and with an executor that names no worker types, `worker` is
  ignored.
- Not in the cache key: it is placement, like `remote`.

</div>
</details>

#### `persistent` (optional)

Marks a long-running task: a dev server, a file watcher, a daemon. vx
does not wait for it to exit; tasks that depend on it start once it is
ready.

```ts
exec: { command: 'vite', persistent: { readyWhen: 'Local:' } }
```

| Field       | Type     | Default                    | What it does                                                                                |
| ----------- | -------- | -------------------------- | ------------------------------------------------------------------------------------------- |
| `readyWhen` | `string` | none: ready once it starts | A regex, as a string. The first output line it matches marks the server ready (`'Local:'`). |

Default: none, the task runs until it exits.

<details class="vx-deeper" data-level="3">
<summary><span class="vx-deeper-badge vx-deeper-details">Details</span> <span class="vx-deeper-title">Every rule</span></summary>
<div class="vx-deeper-body">

```ts
interface PersistentConfig {
  readyWhen?: string // regex (as string); first matching line marks ready
}
```

- `persistent: {}` is ready as soon as the spawn succeeds: for a daemon
  with no ready signal that its dependants need not wait on.
- `readyWhen` tests each stdout and stderr line on its own, without its
  line break (`\n`, `\r\n` or a bare `\r`).
- Terminal escapes (colour, OSC titles) are removed first, so `^` and `$`
  anchor to a line as you read it, and `Local:` matches Vite's bold
  `Local` under `FORCE_COLOR`.
- The trailing partial line is tested too, so a banner with no newline
  (`printf 'Listening on :3000'`) counts.
- On each write, a partial line is searched for a match starting at most
  1 KB before what the write added (`^` still means the line's start).
- It is tested whole once its break arrives. Tested whole on every write,
  `.*up` over a 600 KB line held vx for minutes.
- A server not ready after 10 s is said once, naming the pattern it waits
  for, and whether `exec.timeout` bounds the wait.
- `timeout: '30s'` on a persistent task bounds its readiness wait.

```ts
dev: {
  exec: {
    command: 'vite',
    timeout: '30s', // bound the readiness wait
    persistent: { readyWhen: 'Local:' },
  },
},
watch: {
  exec: {
    command: 'vite build --watch',
    persistent: { readyWhen: 'built in' },
  },
},
// No readyWhen: ready as soon as the spawn succeeds.
agent: {
  exec: {
    command: 'my-agent --daemon',
    persistent: {},
  },
},
```

- Dependants start on ready, not on exit: an e2e suite that needs a dev
  server up first.
  ```ts
  'dev:run': {
    // Its libraries: built first, and in the key of `e2e` below.
    dependsOn: ['^build'],
    exec: {
      command: 'vite --port 5173 --strictPort',
      persistent: { readyWhen: 'Local:' },
    },
    // `e2e`'s key folds this one: with no `inputs` it is new each run,
    // and `e2e` is never saved.
    inputs: { files: ['src/**', 'index.html', 'vite.config.ts', 'package.json'] },
  },
  e2e: {
    dependsOn: ['dev:run'],
    exec: {
      command: 'playwright test',
      // The server's port, and no other host.
      sandbox: { allow: { read: ['.'], write: ['test-results/'], network: ['localhost:5173'] } },
    },
    inputs: { files: ['e2e/**'] },
    outputs: { files: ['test-results/**'] },
    cache: true,
  },
  ```
- Not started when nothing needs it: a persistent task you did not
  request, whose every dependant is a confirmed cache hit, local or
  remote, is never spawned.
- So a fully cached `e2e` in another project than its server does not
  boot it, and the server is in no outcome or count.
- `env: { dependsOn: ['dev'] }`, a group nobody requested between them, is
  passed through.
- Where a dependant's key can be taken only after a task before it (an
  uncached code generator, a build whose output it reads), or asks a command
  (`inputs.runtime`), the server waits for that answer.
- So is a server nobody requested: `api` that only an idle `web` needs is
  not started either.
- Behind a remote cache, through the same groups and servers, the server
  waits for the remote's answer on the dependants the local store missed,
  and starts at the first miss.
- It waits for the builds whose output they read too.
- It also starts if one of those hits turns out to need running (its
  artifact went), and that task runs once it is ready.
- A dependant whose key the server's writes could change is not probed
  ahead of it, so there the server still starts.
- That is any dependant in the server's own project that reads or writes
  a file of the project.
- One keyed on `files: []` with no outputs, such as a server on top of
  it, is probed.
- `vx run --dry` says so: such a server is `not started` (`not-started` in
  `--dry --format json`), not `would exec`.
- Exit 0 before `readyWhen` matches: the task is ready. A setup step
  (migrate, seed) did its work, and its dependants run.
- A persistent task declares no `outputs`: vx never cleans, checks or
  saves them, so a setup step's files are a one-shot task's to write.
- A crash or non-zero exit before ready is `failed`, even when a process
  it left running prints the marker after the exit.
- Crash after ready fails the run: a persistent task that exits non-zero,
  or is killed, on its own after it became ready.
- vx names it at once, while the graph still runs:
  `vx: <id> exited with code <n>` (`… while the run went on`). A signal
  death shows as its `128 + n` code.
- What it left running in its process group, and what left the group
  carrying its `VX_RUN_TREE`, is SIGKILLed at once: no orphan holds its
  port.
- So a dependant failing against it reads why, with the line a crash
  before ready gets (an exit 127's PATH verdict), said once.
- Its own outcome is `failed` with that exit code, and the footer counts
  it so.
- Its time runs from its spawn to its crash, in the footer and `vx last`.
  A server still up, or one vx stopped, shows its time to ready.
- A task that reaches it through a group or another server (`e2e` on
  `web` on `api`) depends on it too.
- A cached dependant that was running when it died still passes, but is
  not saved, nor is what is built on it: its key is a healthy run's, its
  bytes are not.
- An exit 0 on its own is fine (a daemon that forks and returns). One kept
  only as a dependency does not end the foreground hold.
- Stopped once nothing needs it: a persistent task vx does not keep gets
  `SIGTERM` (`SIGKILL` past the kill grace) once every task that uses it,
  directly or through groups, has finished.
- That happens while the rest of the graph still runs, so it no longer
  holds the machine's cores. The stop is no crash.
- A server that uses another counts as finished once it is stopped. The
  one it uses gets its `SIGTERM` only then, here and at the end of the
  graph: its shutdown may still talk to it.
- `vx watch` holds its servers for the next cycle and keeps each one it
  starts again unchanged: a requested one while its config is, a
  dependency-only one while its key is (`cli.md` § watch).
- Under `vx watch`, a dependency-only server with no `inputs.files`
  restarts each cycle. A Ctrl-C stops them all.
- In the foreground vx keeps the persistent tasks you requested, those a
  requested group stands for, and the persistent tasks they depend on.
- vx then stays up after the summary, streaming what they write, until
  one of them exits or you press Ctrl-C.
- A failure elsewhere skips only its dependants: the rest stay up, and
  the run exits 1 when the session ends.
- `--fail-fast` stops them at the first failure (`cli.md` § Output,
  "Pinned persistent tasks"). That stop is no crash: a ready server keeps
  its `success`.
- `persistent` with `cache` is refused at load: a persistent task does not
  end, so there is no exit code to cache and no moment to capture outputs.

</div>
</details>

#### `interactive` (optional)

`true` hands the task your terminal: a prompt (`drizzle-kit push`), a
REPL, a watch mode that reads keys.

```ts
exec: { command: 'drizzle-kit push', interactive: true }
```

Default: `false`.

<details class="vx-deeper" data-level="3">
<summary><span class="vx-deeper-badge vx-deeper-details">Details</span> <span class="vx-deeper-title">Every rule</span></summary>
<div class="vx-deeper-body">

- On a TTY (vx's stdin is one), the task gets vx's own stdin, stdout and
  stderr.
- Its output is not framed, masked, kept or replayed: it goes to the
  terminal as the task writes it.
- A frame line opens before it and closes after (`--output-logs full`, and
  the default views).
- The live status region goes for the rest of the run, as it would
  repaint over a prompt.
- It runs alone: it starts once nothing else runs, and nothing starts
  until it exits.
- `interactive: true` with `persistent: {}` holds the terminal from its
  spawn to the run's end. Other tasks may run once it is spawned; their
  output goes to the same terminal.
- A run may hold one persistent interactive task, and every other
  interactive task must be its dependency.
- A run that breaks either rule is refused before any task runs, and so
  is its `--dry`.
- Off a TTY (CI, a pipe), it runs as any task, beside others. Its stdin is
  empty, or a pipe vx holds for a persistent one.
- A prompt off a TTY reads end of input; it never hangs.
- Always here, never cached: no executor plugin is offered it, and `cache`
  is refused.
- `sandbox` is refused: a sandboxed task's output passes through vx.
- `persistent.readyWhen` is refused: vx reads none of its output, so it is
  ready once spawned.
- It runs in its own session, as every task does. So a tool that opens
  `/dev/tty` itself, not its stdin, still cannot, and the terminal's resize
  signal does not reach it.
- Ctrl-C reaches vx, which stops the run. A task that puts the terminal in
  raw mode reads the key itself.
- Its terminal modes end with it: vx reads them (`stty -g`) before the
  task starts and puts them back when it exits.
- So a task killed in raw mode, or one that never undid its
  `stty raw -echo`, leaves no terminal without echo or Ctrl-C behind it.
- Without `stty` on PATH, the modes stay the task's.

</div>
</details>

#### `env` (optional)

The variables the command sees. Nothing from your shell reaches it
unless you name it here.

```ts
exec: {
  command: 'vitest run',
  env: {
    passThrough: ['CI', 'GH_TOKEN'], // copied from your shell; not in the cache key
    define: { NODE_ENV: 'test' }, // a fixed value; in the cache key
  },
}
```

| Field         | Type                     | Default | What it does                                                                                                                                                                           |
| ------------- | ------------------------ | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `passThrough` | `string[]`               | `[]`    | Names copied from your shell: `['API_URL']`, a pattern: `['VITE_*']`, or all but one: `['VITE_*', '!VITE_DRAFT']`. Not in the cache key; use `inputs.env` when they change the output. |
| `define`      | `Record<string, string>` | `{}`    | Fixed values set for the task: `{ NODE_ENV: 'production' }`. In the cache key.                                                                                                         |
| `secret`      | `string[]`               | `[]`    | Names whose values vx prints as `***`, whatever the name: `['DEPLOY_TOKEN']`.                                                                                                          |

Default: none, the task sees only the essential list below.

<details class="vx-deeper" data-level="3">
<summary><span class="vx-deeper-badge vx-deeper-details">Details</span> <span class="vx-deeper-title">Every rule</span></summary>
<div class="vx-deeper-body">

```ts
interface ExecEnv {
  passThrough?: readonly string[] // names, `*` patterns and `!` exclusions, taken from host process.env, each once
  define?: Record<string, string> // explicit name=value pairs
  secret?: readonly string[] // names whose values are masked (`***`) whatever the name, each once; see Masking
}
```

- Three layers, lowest priority first: the essential allowlist, then
  `passThrough` and `inputs.env`, then `define`.
- **Essential allowlist**, the whole list of what reaches a task from
  your environment unasked (`src/exec/env.ts`, pinned to this list by a
  test). Without these, typical CLI tools break:
  - shell and user: `PATH`, `HOME`, `SHELL`, `USER`, `LOGNAME`
  - temp: `TMPDIR`, `TEMP`, `TMP`
  - locale: `LANG`, `LC_ALL`, `LC_CTYPE`
  - terminal: `TERM`, `COLORTERM`, `FORCE_COLOR`, `NO_COLOR`, `CI`
  - tools: `NODE_OPTIONS`, `COREPACK_HOME`, `PNPM_HOME`, `RUSTUP_HOME`,
    `CARGO_HOME`, `GOPATH`, `GOMODCACHE`, `GOCACHE`
  - XDG: `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_CACHE_HOME`,
    `XDG_STATE_HOME`, `XDG_RUNTIME_DIR`
- `FORCE_COLOR=1` is set by vx when neither `FORCE_COLOR` nor a non-empty
  `NO_COLOR` reaches the task by any layer. vx strips the colour where it
  prints plain (`docs/cli.md` § Colors).
- `VX_RUN_TREE` is a token per spawn that vx adds, by which a stop finds a
  daemon that left the task's process group (`docs/execution.md`).
- `VX_RUN_WORKSPACE` (the root of the workspace running the task) and
  `VX_RUN_TASK` (`project#task`) are added too.
- vx sets these three over every layer, so a `define` of one is refused
  at load.
- `vx run`, `vx pipeline` or `vx watch` in a task's command, in that same
  workspace, is refused, and exits 1: a loop back to itself forks a run
  per run without bound. Declare it with `dependsOn`.
- Why: even a nested run that ends is invisible to the outer graph. Its
  tasks escape the schedule, the concurrency budget and the cache key.
- Driving a _different_ workspace from a task (a fixture suite, a
  benchmark) is fine.
- The allowlist is _not_ in the cache key, for the same reason as
  `passThrough`. Three of its names can change what a task produces:
- `NODE_OPTIONS`: `--require`, `--import`, `--loader` and `--conditions`
  inject code or switch package-export resolution.
- `LC_ALL` and `LANG`: collation, so anything calling `sort` orders
  differently.
- `CI`, `FORCE_COLOR`, `NO_COLOR`, `COLORTERM` and `TERM`: output bytes,
  which vx caches and replays. A host `NO_COLOR` also stops vx setting
  `FORCE_COLOR=1`.
- Why not hashed: a laptop and a CI runner could never share a remote
  cache entry. `PATH`, `HOME` and `TERM` differ on every machine.
- `inputs: { env: ['NODE_OPTIONS'] }` folds its value into the key when it
  matters to your build. vx does not guess which ones do:

  ```ts
  inputs: { files: ['src/**'], env: ['NODE_OPTIONS'] }, outputs: { files: [] }, cache: true
  ```

- `inputs.env` names what the command gets _and_ the key sees;
  `exec.env.passThrough` what the command gets only. These are Turbo's
  `env` and `passThroughEnv`.
- A name in both lists is fine: it is passed and keyed.
- A name `define` also sets (by name or pattern) keys only `define`'s
  value, the one the command gets: your shell's value, set or not, moves no key.
- `passThrough: ['API_URL']` takes the value from your shell at spawn
  time. Not in the cache key: for secrets, regional values and CI flags
  that vary between machines.
- A project config cannot set a `passThrough` value itself: a first load
  that writes `process.env` is refused.
- A value the command writes into its output belongs in `inputs.env`,
  not `passThrough`: there another value replays the old output. vx
  knows no tool's variables, so it never guesses which.
- `define: { NODE_ENV: 'production' }` sets a fixed value. It is in the
  cache key, through the task config's hash: the value is in your config.
- `passThrough: ['A=B']` is refused at load. Every name here and in
  `inputs.env` must be one an environment can hold: non-empty, with no `=`
  and no NUL.
- A `define` value holding a NUL is refused at load.
- `define: { PATH: '$PATH:./bin' }` is refused: vx expands nothing, so
  PATH would be that text. Extend it in the command instead.
- `'\ud800'`, a lone surrogate, is refused in a `define` value,
  `exec.command`, and an `inputs.runtime` or `workspaceRuntime` command.
- Why: UTF-8 has no form for one, so the task would run U+FFFD in its
  place, other bytes than its config and key say.
- `passThrough: ['my.var']` is refused: a `passThrough` or `define` name
  is a shell variable name, `[A-Za-z_][A-Za-z0-9_]*`.
- Why: the task runs under `sh -c`, and dash (Linux's `sh`) drops any
  other name, so `my.var` would reach a task on macOS and never on Linux.
- `inputs.env` takes any name an environment can hold: the key reads it
  from vx's own environment, and `sh` drops one that is no shell name.
- `inputs.env: ['$NODE_ENV']` is refused, as is such a `passThrough` or `secret` name: a name is written bare
  (`NODE_ENV`), never with the shell's `$`.
- `passThrough: ['VITE_*']` passes every variable whose name matches.
  `*` is the one wildcard and matches letters, digits and `_`.
- A pattern matches names only, never values. Each run matches it once
  against your environment; the lock keeps the pattern as written.
- `!NAME` and `!PREFIX_*` take names back from `passThrough`, in any order.
  One `inputs.env` lists is still passed.
- They take back the essential names too: `passThrough: ['!CI']` runs the
  task without `CI`. `PATH` always stays, and vx sets `FORCE_COLOR` when
  neither it nor `NO_COLOR` is there.
- Refused: a list of `!` entries that take nothing back, `!!NAME`, and a `!` in `secret`.
- Refused: `*` alone, a pattern with a character no name has (`A-*`),
  one that starts with a digit, and `?`, `[]` or `{}` anywhere.
- Nothing else reaches the task. A host credential (`SSH_AUTH_SOCK`,
  `GITHUB_TOKEN`) arrives only when `inputs.env` or `passThrough` names
  it, or a pattern there matches it.
- A sandboxed task with a restricted network also gets the sandbox's own
  proxy, CA and temp-directory values over these names (`TMPDIR`, `TMP`,
  `TEMP`).
- See `modules/sandbox.md` § The environment SRT sets.
- Why, cache stability: if every host variable entered the key, every
  shell with a different `PS1` would miss.
- Why, determinism: if host variables leaked in, two machines with
  different `FOO=bar` would produce different outputs, and you would
  never know why.
- A failed task whose last output names, or whose command expands
  (`$API_TOKEN`), a variable your shell holds and the task was not given
  gets one line naming it, `inputs.env` and `passThrough`.
- That line names only upper-case names of four characters or more, and
  never a value.
- This is hygiene, not a boundary: an unsandboxed task runs as you, so it
  can read your files. vx hides its own environment from a task
  (`modules/util.md`), not your files.
- Only `exec.sandbox` keeps your files out (`security.md` § What the
  sandbox stops).
- **Masking.** vx prints a value as `***` when its variable's name holds
  `TOKEN`, `SECRET`, `KEY`, `PASSWORD`, `PASSWD`, `PASSPHRASE` or
  `CREDENTIAL`, or ends `_PASS`.
- Masking reads vx's own environment and a task's `define`, for values
  of six characters or more.
- `NPM_TOKEN_FILE` is not masked: a name ending `_FILE`, `_PATH` or
  `_DIR` is not, nor git's `GIT_CONFIG_KEY_<n>`.
- `secret: ['GH_PAT']` masks a name that holds none of those words
  (`GH_PAT`, `NPM_AUTH`), in all the same places.
- Masked in output: the task's output, the line vx adds under a shell's
  127 or 126 (the command's first word), and the stdout the cache keeps
  and a hit replays.
- A value printed in two pieces with a pause between is masked live too.
  A first piece under six characters shows, and the rest goes out as `***`.
  Every stored copy masks it whole.
- Masked in commands: the command a cache entry stores (what `vx why`
  prints and a remote cache receives) and the `$ command` line.
- Masked in commands too: the run's own invocation line that `vx last`
  prints (a secret passed after `--`).
- Masked in reports: telemetry records, `vx show`, and the hashes
  `vx why` gives for such a variable in `inputs.env`.
- Those hashes are of the value, unsalted: the row names the variable and
  its change.
- Masked in errors: an executor's error, a plugin's warning or failure (a
  remote's reply, also as the run's history row keeps it for `vx last`;
  the failure in the error `run()` rejects with).
- Masked in errors too: a failed `inputs` runtime probe's error (its
  command and output).
- Every string of a task `vx show` prints is masked (a runtime probe,
  `readyWhen`, the description), and the description `--dry` and the task
  picker print.
- A runtime probe's command is masked as run history stores it and
  `vx why` names its row. Two probes that mask alike are numbered:
  `echo *** (2)`.
- Masked too: the readiness notice's pattern, a sandbox violation line,
  the error a verb ends on (a plugin's failure, a config's own throw) and
  `vx watch`'s `cycle failed` line.
- A value vx shortens is masked before the cut: the `vx lock --check`
  drift line and a plugin's thrown object never show a secret's head.
- A multi-line value (a PEM key) is also masked line by line, each line
  of six characters or more.
- A value with blanks around it (a pasted trailing newline) is also
  masked without them, as `echo $TOKEN` prints it.
- A value holding a `'` is also masked as a shell-quoted line spells it
  (`'\''`).
- It is also masked URL-encoded (`ab%2Fcd` for `ab/cd`, a token in a
  query string), with the escapes' hex in any case (`%2f` too).
- It is also masked as a JSON string spells it (`pa\"ss`, `\n`), and
  with non-ASCII escaped as Python's `json.dumps` writes it (`p\u00e4ss`).
- URL-encoded as JavaScript, curl, Python's `quote()` and `quote_plus()`
  and `URLSearchParams` each spell it (`ab/cd%2B` from `quote()`, `+` for
  a space).
- Base64 and base64url too, at any offset (a Basic auth header's
  `user:token`). The one or two edge characters that also hold a
  neighbour's bits stay, as in GitHub Actions.
- `${A}xyz789`, where `B` is `A`'s tail plus `xyz789`, prints as one
  `***`: values that overlap or touch are masked as one.
- A value split across two output chunks is still caught: the output
  holds back that many characters until the next chunk.
- Streamed live, the hold lasts 25 ms, so of a value written in two pieces
  with a longer pause between them, a first piece under six characters shows.
- The rest of that value then prints as `***`, even when only its last
  character is left.
- A buffered frame (the CI default) and every stored copy are masked
  again whole and never show it.
- The stored copies: the entry a hit replays and a remote cache
  receives, and the failure record `vx last` reads.
- A telemetry `task.log` record holds the piece until more output or the
  task's end, never on a timer, so a sink never gets a paused value in
  pieces.
- A plugin that reads a task's config directly sees it as written.
- A token a plugin's OS keychain answered (`ctx.secret`) is masked in
  vx's own lines too (a plugin's warning, an error).
- The project's `node_modules/.bin`, then the workspace root's, are
  prepended to `PATH`, so `oxlint` and `vite` run by name. One whose path
  holds `:` (the delimiter) is left out.
- The workspace root's holds a monorepo's shared tools. A sibling
  project's bins are never on `PATH` (project isolation).
- When a bin directory is left out for its `:`, a task's 127 says so.

</div>
</details>

### `dependsOn` (optional)

The tasks that must finish successfully before this task starts.

```ts
dependsOn: ['^build']
```

| Write                 | Means                                                      |
| --------------------- | ---------------------------------------------------------- |
| `'build'`             | this project's `build`                                     |
| `'^build'`            | `build` in the projects this one depends on                |
| `'packages/ui#build'` | `build` in one named project                               |
| `'lint.*'`            | every other task here whose name starts with `lint.`       |
| `'^build.*'`          | every `build.<x>` task in the projects this one depends on |

Default: none, the task waits for nothing.

<details class="vx-deeper" data-level="3">
<summary><span class="vx-deeper-badge vx-deeper-details">Details</span> <span class="vx-deeper-title">Every rule</span></summary>
<div class="vx-deeper-body">

**A task of this project**

- `'build'` must be a task in this project's `tasks`. A missing one fails when the graph is built, naming the project's nearest task.
- `dependsOn: ['buidl']` is a type error when the config uses `defineProject`: a bare name is checked against the config's task keys. `'^name'` and `'pkg#name'` stay free strings.

**A task of a named project**

- `'packages/ui#build'`: the project and its task must exist. A miss is an error that offers the nearest declared one the list does not name yet, or else to remove the entry.
- `'ui#build'` offers `packages/ui#build`: a project is named by its path unless its config sets `name`.
- `'@acme/ui#build'`, a `package.json` name, says to write `packages/ui#build` when no lockfile plugin names projects.
- `'//#build'` names the workspace's root project, here and in `inputs.tasks`. With no root project it is refused.

**`'^build'`: the projects this one depends on**

- `'^build'` follows the `deps` a plugin's `discover` returns. The lockfile plugins `bun()`, `pnpm()`, `npm()` and `yarn()` return what the package manager installed.
- `package.json` alone gives no edge: vx reads none from it.
- `'^build'` with no plugin returning `deps` is refused (`VX_E_DEPENDS_ON`).
- The refusal reads: "`^build` needs project edges; add pnpm()/bun()/npm()/yarn() from @vzn/vx-lockfile to plugins in .vx/workspace.ts and install so its lockfile exists, or a plugin that returns `deps`".
- It would otherwise resolve to nothing and add no dependency to the key.
- A project with no dependencies is a leaf: its `'^build'` adds no edge.
- `web → ui`, where `ui` declares `build`: the walk stops at `ui#build`. The first dependency on each path that declares the task gets the edge.
- `ui`'s own `dependsOn: ['^build']` carries the chain deeper. Chain `'^build'` in every holder to keep the cascade going.
- `web → ui → tokens`, where only `tokens` declares `build`: `web` waits for `tokens#build`. A dependency without the task is passed through.
- Sparse tasks are normal: not every package has a `lint`.
- No holder at all is fine while some project in the workspace declares the task: a preset spreads `'^build'` over packages whose dependencies have none.
- `'^biuld'` that no project declares is an error, since it can only be a typo: "app#test: dependsOn ^biuld but no project in the workspace declares biuld. Did you mean ^build?"
- `vx run app#test`, `--filter` or a project folder loads only those projects and their dependencies.
- In such a scoped run, a `'^name'` with no holder makes vx load the other configs to decide. If one of them fails to load, the name is let through.
- `'packages/ui#build'` is not a project edge: it widens `--filter '...packages/ui'` and `--affected`, never a `'^name'` walk.

**Patterns**

- `'lint.*'`: `*` matches any run of characters in a task name. The rest is literal, so the dot needs no escape.
- `'lint.*'` never matches the task that declares it.
- `'lint.*'` matching nothing is fine: a preset-spread pattern need not match in every project.
- `'^build.*'` walks like `'^build'`: a holder is a dependency with at least one match. It gets edges to all its matches and ends the walk.
- `'^build.*'` matching nothing anywhere is fine too.
- `'packages/*#build'` is refused: a pattern does not work in the `pkg#task` form here. It does in `inputs.tasks`.

**Refused**

- `'*'`, `'^*'`, `'**'` or `'!build'`: wildcards and negation belong in `inputs.tasks`, which picks the keys that count, not the edges.
- `a#build → b#build → a#build`: a cycle fails once the graph is built, printing its path.

</div>
</details>

### `inputs` (optional)

The files, environment variables and command outputs a task reads. vx builds the task's cache key from them.

```ts
build: {
  exec: { command: 'vite build' },
  inputs: { files: ['src/**', 'vite.config.ts', 'package.json'], env: ['NODE_ENV'] },
}
```

```ts
inputs?: InputsConfig
```

| Field              | Adds to the key                               |
| ------------------ | --------------------------------------------- |
| `files`            | files of this project                         |
| `workspaceFiles`   | files anywhere in the workspace               |
| `env`              | values of environment variables               |
| `runtime`          | a command's output, run in the project folder |
| `workspaceRuntime` | a command's output, run once at the root      |
| `tasks`            | which dependencies' keys count                |
| `external`         | which of the project's external dependencies  |
| `stability`        | what an input edited during the run does      |

Default: none. A task without `inputs` has no key, and `cache` needs one.

<details class="vx-deeper" data-level="3">
<summary><span class="vx-deeper-badge vx-deeper-details">Details</span> <span class="vx-deeper-title">Every rule</span></summary>
<div class="vx-deeper-body">

- `cache: true` with no `inputs` is refused: the key is the task's inputs.
- A task with `inputs` has a key whether it caches or not. A task that depends on it includes that key.
- `codegen` (uncached) → `build` (cached): an edit to `codegen`'s inputs re-runs `build`.
- A command task with no `inputs` has no key. A key that includes it is this run's alone.
- So every task behind it misses and saves nothing, never a stale hit, even with a keyed task, a server included, between them.
- Declare `inputs` on an uncached task a cached one depends on: all that
  decides what it writes.
- For something outside the workspace, such as an API it fetches, use
  `inputs.runtime`: a command that prints its version.
- `inputs: { files: [] }` is a declaration: it keys the task on its config and its dependencies' keys, so a task behind it can hit.
- An absent `inputs` and an empty one differ.
- A task with `inputs` and no `exec` is a no-op task: see No-op tasks, below.
- A no-op task needs at least one entry in `files`, `workspaceFiles`, `env`,
  `runtime` or `workspaceRuntime`. With none, the load refuses it: add
  `exec`, or drop `inputs` to make it a group.
- A project without a `build` task gets `{ dependsOn: ['^build'], inputs: { files: ['**'] } }`.

</div>
</details>

#### `InputsConfig`

The shape of `inputs`. Each field has its own entry below.

```ts
interface InputsConfig {
  files: readonly string[] // required
  workspaceFiles?: readonly string[] // optional; workspace-root-relative
  env?: readonly string[] // optional; each name once
  runtime?: readonly string[] // optional; project-dir shell commands
  workspaceRuntime?: readonly string[] // optional; workspace-root shell commands
  tasks?: readonly string[] // optional; same micro-syntax as dependsOn
  external?: readonly string[] // optional; dependency names, `*` and `!`
  stability?: InputStability // optional
}
```

##### `inputs.files` (required)

The files whose content decides whether the task runs again.

```ts
inputs: { files: ['src/**', 'vite.config.ts', 'package.json'] },
```

List `package.json` when the command reads it (most build and test tools
read `type`, `exports` or their own section there); vx adds no file on its
own.

| Write         | Means                                     |
| ------------- | ----------------------------------------- |
| `src/**`      | everything in `src`                       |
| `src`         | the same: a folder name is its whole tree |
| `!src/gen/**` | except generated files                    |
| `*.config.ts` | config files at the project root          |
| `**`          | every file in the project                 |

Default: none, the field is required.

Paths start at the project folder. vx always leaves out what git ignores, its own files, the task's outputs and nested projects.

<details class="vx-deeper" data-level="3">
<summary><span class="vx-deeper-badge vx-deeper-details">Details</span> <span class="vx-deeper-title">Every rule</span></summary>
<div class="vx-deeper-body">

**Spelling**

- `./src/**` is `src/**`, `!./gen` is `!gen`. A leading `./`, an inner `/./` and a doubled `//` are dropped.
- `src/` is `src`, the whole tree. `src/*/` is `src/*/**`, the trees under `src`.
- `src/.` reads as `src/`: a trailing `/.` is a trailing `/`.
- `.` or `./` alone is refused: write `**`.
- `!src` takes the whole `src` tree back out.
- `!src/*.gen.ts` takes a generated `a.gen.ts` back out as a file. An output that is a folder with a dot in its name needs `!build/A.app/**`.
- `['src/**', '!src/gen/**', 'src/gen/keep.ts']` is refused: a `!` entry subtracts wherever it sits, so `keep.ts` would never be an input.
- So is `src/gen/*.ts` there, or after `!src/gen/*`: every file it matches is taken back.
- So are `src/gen/` there, whose whole tree is, and `{src/gen,lib}/*.ts`, whose `src/gen` alternative is.
- `default`, a bare name, may be a folder: it is taken as one and only warns when it matches nothing.
- `files: []` is valid: the key still holds the command, env, dependencies' keys and any plugin's key material.
- With `files: []` and a lockfile plugin (`@vzn/vx-lockfile`), a lockfile change still misses.
- `/etc/**` and `../shared/**` are refused, in every input and output glob: use `inputs.workspaceFiles` for paths outside the project.
- `~/.npmrc` is refused in every input and output glob: vx expands no `~`, so it would name a folder called `~` in the project. `[~]/x` names that folder.
- `$HOME/.npmrc` and `${XDG_CONFIG_HOME}/x` are refused the same way: vx expands no variable. `[$]HOME/x` names a folder called `$HOME`.
- `{../shared,src}/**` and `{/etc,src}/*` are refused too: a brace alternative counts.
- An escaped brace opens none: `'\\{/notes.md'`, a file under a folder named `{`, is relative.
- `src\**`, `src\*.ts`, `C:\src\**` and `C:/src/**` are refused, naming the forward-slash glob to write.
- `' src/**'` (spaces around it) and `'src/\n'` (a control character) are refused: either is read as part of a name and matches nothing.

**What may be missing**

- Unlike an output, an input need not exist. `nope.txt` that is not there is keyed as absent, and the task runs again once the file appears.
- `gen/**` matching nothing keys nothing, and the next file in `gen/` moves the key.
- A list where nothing matched at all is said on every miss: `inputs matched no files (lib/**)`. So is one whose every wildcard matched nothing beside a literal file that did.
- `lib/{a,b}` names the folders `lib/a` and `lib/b`, each a whole tree as a literal folder is: a file in either matches it, in `inputs` and `outputs` alike.
- An uncached task run on this machine says it once per new key, except a server: its inputs still decide `--affected`, watch and `vx why`.
- An entry whose path is on disk only in the other Unicode form (`café` composed, the file decomposed) is said on every miss too, beside inputs that matched.

**Wildcards**

- `*`, `**`, `?`, `[ab]`, `[a-z]`, `[!a]` and `{a,b}` are the wildcards.
- `{src/**,lib/**}` is `src/**` plus `lib/**`. `{src,lib}` is the two trees, as `['src', 'lib']` is.
- `{./src,lib}/**` is `src/**` plus `lib/**`: each alternative is cleaned up on its own, in inputs and outputs alike.
- `lib/{a[,]b,x}.ts` is `lib/a[,]b.ts` plus `lib/x.ts`: a `,`, `{` or `}` inside a class is a character, not a cut. So is an escaped `\,`.
- `{src,app/\[id\]}` is the two trees: an alternative may hold an escape.
- `app/\[id\]/**` is the route folder `[id]`. Bare `app/[id]/**` is a class: it matches `app/i` and `app/d`.
- `app/[id]/**` is refused by `vx lock` when `app/[id]` exists, naming the escaped form: an edit under the route replayed a stale hit.
- `g/[x\-]` matches `g/-` and `g/x`. A backslash escapes a bracket, a brace, a `!`, a backslash, anything inside a class, or a comma inside a brace.
- `src/\*x` is refused: write `src/[*]x` for the character.
- `g/a\*b` is refused, naming both readings: `g/a/*b` or `g/a[*]b`.
- `{b}.ts` is refused by `vx lock`: it matches `b.ts`, never a file named `{b}.ts`. Write `b.ts`, or `\{b\}.ts` for the braces.
- `@(a|b)`, `!(x)`, `+(…)`, `*(…)` and `?(…)` are refused: an extglob is read as text or a plain wildcard. Write `{a,b}`.
- `src/*.(js|ts)` is refused: parens holding a `|` are read as text. Write `src/*.{js,ts}`.
- `app/(marketing)/**` is fine: parens with no `|` are part of the name.
- `src/**.ts` and `a**` are refused: `**` glued to other text is read as `*`, one level. Write `src/**/*.ts` for any depth or `src/*.ts` for one.
- `src/{a,**}.ts` is refused the same way: it expands to `src/**.ts`.
- `{1..3}`, `{3..1}`, `{01..03}`, `{a..c}` and `{1..10..3}` are ranges, expanded like a comma list.
- `{A..c}` (mixed case) is refused, and so is a range of more than 1024 names, wherever it sits in the glob.
- `src/{1..100}{1..100}` is refused: a glob's braces may expand to at most 1024 globs. Ten `{a,b}` in a row is 1024 and loads.
- `[z-a]` is refused, naming `[a-z]`: a backwards range matches no character.
- `!(group)/**` takes a route group back: a leading `!` is the negation.
- `out/*/!a` and `{x,!a}` name a file `!a`: any other `!` is the character.
- `gen[!.]*` does not match `gen/notes.txt`: a negated class never matches a `/`.
- `*` matches `.eslintrc`, `src/*` matches `src/.env`, and `**` enters `src/.cache/`: wildcards match dotfiles.
- `'!**/.*'` takes the dotfiles back, `'!**/.*/**'` the files in dot folders.
- These rules hold for every task glob: `inputs.files`, `inputs.workspaceFiles`, `outputs.files` and `outputs.workspaceFiles`.
- They hold for `--affected`, `vx watch` and the overlapping-output check too.
- `packages/*` in `workspaces`, `pnpm-workspace.yaml` or a `--filter` path keeps the package manager's grammar.
- `packages/!(x)` there is refused by name: write the exclusion as its own `!packages/x` entry.

**A leading `^`**

- `^production`, a glob starting with `^`, is refused: depend on other projects with `dependsOn: ['^build']` and list this project's files here.

**What git ignores**

- Every git rule counts: each `.gitignore` at any depth, `.git/info/exclude` and your `core.excludesFile`.
- `core.excludesFile` differs per machine, so a file it ignores on one is an input on another. Ignore shared paths in a committed `.gitignore`.
- `.env.local` named outright is an input even though git ignores it.
- `.env*` matching an ignored `.env.local`: `vx lock` and a miss name the file, since a glob's last segment matches it.
- `dist/**`, `dist/*.js` and `.cache/gen/**` are inputs when git ignores `dist` or `.cache`: a glob whose fixed start git ignores is walked on disk, under that start only.
- `gen/**` over a `gen/*` ignore with `!gen/.gitkeep`, or a force-added file, counts as ignored: it reads the untracked files beside the kept one.
- `src/**` over a `src` holding only ignored `*.log` files counts as ignored: git reports the folder itself as ignored.
- `{gen/a.txt,gen/b.txt}` names both files and `{gen,out}/**` both trees: each brace alternative counts on its own, as in `gen/{a,b}.txt`.
- An ignored input is hashed from disk and never stored or restored. A missing one is no input until it exists.
- An ignored input's bytes differ per machine, so machines with different files miss each other's shared entries.
- `**` or `src/**` (over a `src` holding a file git lists) still skips ignored files, so it never walks `node_modules`.
- One exception: an ignored file in the `outputs` of a dependency that `inputs.tasks` leaves out is hashed. So `src/**` reads a generated `src/app.css` under a `*.css` rule.
- An ignored file never selects a task under `--affected` on its own: only what git sees does. `vx watch` re-runs on an edit there.

**Always left out**

- `.git/**`, `.vx/cache/**`, `.vx/projects.lock`, `vx.lock.json` and `.vx/tmp/**` (where restores stage) at the project root.
- `src/.vx/tmp/x` and `src/sub/vx.lock.json` are inputs: only the files where vx writes them are left out.
- The run's cache folder (`cache.dir`, `--cache-dir`), wherever it sits, even when `tmp/**` names an ignored `tmp/vx-cache`.
- Nothing else: a tool's temp files are the task's to exclude.
- A FIFO, socket or device a glob matches: it holds no bytes, so it is never read and never keyed. A command that lists the folder sees it; the key does not.
- `['**/*', '!**/*.bun-build', '!**/.????????????????-????????.tmp/**']`: on or beside a `bun build --compile` task, exclude Bun's intermediate and its cross-compile extraction folder.
- `node_modules/x.js`, untracked and not ignored, is left out.
- `node_modules/.prisma/client/**` (a generated client git ignores) named outright is an input. A broad glob skips it.
- `node_modules/fixture.json` that git tracks, such as a committed test fixture, is an input.

**Outputs**

- `outputs: { files: ['dist/**'] }` is never an input of the same task: a task never invalidates itself.
- `outputs: { files: ['dist/**', '!dist/keep.txt'] }`: `dist/keep.txt` is no output, so it stays an input.
- `['**/*']` that can match another task's outputs is refused. Write `['**/*', '!dist/**']`, or ignore `dist/` in git.
- That refusal holds unless git ignores the outputs whole, or the producer is a dependency whose key this task leaves out (see Inputs over outputs under Settings).
- `src/**` as both the input and the output of one task is refused: vx removes outputs before a run, so the task would delete its sources.
- A task that rewrites files in place, such as a formatter, sets `clean: false` and leaves `cache` out. `src/**` may then be both.
- Cached, it is still refused: a hit would put back a `src/` without a file you added since.
- Other tasks may read what it rewrites: their key holds the files as they find them. Give them a `dependsOn` on it, or one that runs at the same time fails.
- That holds for an output its own inputs name. An output outside them is refused in another task's inputs, as any other output is.
- `inputs.files: ['src/**']` beside `outputs.workspaceFiles: ['app/src/**']` is the same refusal: the two are compared from the root.
- `dist -> src`, an output folder linked into a folder `src/**` or `**/*.ts` reaches, is refused when a run finds it, committed or not.
- `src/www -> ../dist`, an input link to outputs in its project (the task's own, or those of a task its key folds), keys its target string alone, built or not.
- No write there moves the key or starts a `vx watch` cycle. Under outputs that fill it only in part (`dist/*.js`), its other files key; holding none, it keys as unbuilt.

**Nested projects**

- Files of a project inside this one's folder are never inputs. Projects share only through `dependsOn` and its dependencies' keys.
- `dist/**`, when `dist/` holds its own config, is refused by `vx lock` (`VX_E_NESTED_INPUT`): it would key nothing.
- Depend on that project's task instead, or name its files in `inputs.workspaceFiles`.
- A pattern that reaches into it past its fixed folder is refused too: `*/d.txt`, or a root project's `packages/**/*.ts` over its members.
- The refusal names every nested project the pattern reaches, with the `!` entry for each, so one edit clears it.
- A leading `**`, a sibling folder and a `!` entry over a nested project are fine.
- `src/a -> ../../a/dist`, an input link into another project, is refused when a run finds it, unless a task its key folds there (`dependsOn`, as `inputs.tasks` selects) declares the target.
- That task declares it in `inputs.files` or `outputs` (`dist` or `dist/**`). Then the link keys its target string alone.
- A linked folder counts as declared only whole: a `!` entry there that may take back a file under it (`!**/*.test.ts`) leaves it refused.
- A declaring task that `dependsOn` reaches but `inputs.tasks` leaves out does not count: the refusal names it, to count in `inputs.tasks`.

</div>
</details>

##### `inputs.workspaceFiles` (optional, default `[]`)

Input files outside the project folder, written from the workspace root.

```ts
inputs: { files: ['src/**'], workspaceFiles: ['tsconfig.base.json'] }
```

| Write                | Means                                          |
| -------------------- | ---------------------------------------------- |
| `tsconfig.base.json` | the shared tsconfig at the root                |
| `shared/**`          | everything in the root `shared` folder         |
| `!shared/README.md`  | except its README                              |
| `packages/ui/src/**` | another project's files: allowed, rarely right |

Default: `[]`, no files outside the project.

<details class="vx-deeper" data-level="3">
<summary><span class="vx-deeper-badge vx-deeper-details">Details</span> <span class="vx-deeper-title">Every rule</span></summary>
<div class="vx-deeper-body">

- `['shared/**', '!shared/README.md']`: the same glob rules as `files`. A `!` entry subtracts in any order.
- Git decides the same way as in `files`: tracked plus untracked-not-ignored, and an ignored file only when named outright.
- The files join the same key file list as `files`.
- `packages/ui/src/**` may reach into another project: there is no project boundary here.
- Prefer `files` plus `dependsOn` for links between projects. `workspaceFiles` is for inputs that truly live at the root.
- `/etc/**`, `../x/**`, `C:/x/**` and `~/.npmrc` are refused, as in `files`.
- Still left out: `.git/**`, `.vx/cache/**`, `.vx/projects.lock`, `.vx/tmp/**`, and `vx.lock.json` in every project.
- Also left out: the `.tmp-*` files a killed lock write leaves, and untracked files under `node_modules/`.
- The task's own outputs are left out: its `outputs.workspaceFiles`, and the `outputs.files` its globs reach in its own project.
- `vx watch` watches the whole workspace root once any config declares `workspaceFiles`, so an edit in a root folder re-runs too.
- The always-left-out set still filters the noise there.

</div>
</details>

##### `inputs.env` (optional, default `[]`)

The environment variables the command gets and whose values decide whether the task runs again.

```ts
inputs: { files: ['src/**'], env: ['NODE_ENV', 'NEXT_PUBLIC_*', '!NEXT_PUBLIC_DRAFT'] }
```

| Write                | Means                                     |
| -------------------- | ----------------------------------------- |
| `NODE_ENV`           | `NODE_ENV`, passed and keyed              |
| `NEXT_PUBLIC_*`      | every variable named so, passed and keyed |
| `!NEXT_PUBLIC_DRAFT` | all but this one: not passed, not keyed   |

Default: `[]`, no variables.

To pass a variable without keying it, list it in `exec.env.passThrough` instead.

<details class="vx-deeper" data-level="3">
<summary><span class="vx-deeper-badge vx-deeper-details">Details</span> <span class="vx-deeper-title">Every rule</span></summary>
<div class="vx-deeper-body">

- `exec.env.passThrough: ['API_URL']` alone does not change the key.
- `inputs.env: ['API_URL']` passes `API_URL` to the command and keys its value. A name in both lists is fine.
- `NEXT_PUBLIC_*` keys each variable it matches, sorted by name: one set, changed or unset moves the key, and one it does not match never does.
- `*` is the one wildcard; it matches letters, digits and `_`. Each run matches it once, and the lock keeps the pattern as written.
- `*` alone is refused, and so are `?`, `[]`, `{}` and a character no variable name has.
- `!NAME` and `!PREFIX_*` take names back from their own list, in any order: `['API_*', '!API_TOKEN']` passes and keys every `API_` variable but `API_TOKEN`.
- A name this list takes back still reaches the command when `exec.env.passThrough` lists it. That passes it without keying it.
- A list of only `!` entries is refused: it takes nothing back.
- `exec.env.secret` takes names only, no pattern.
- A name holding `=` or a NUL is refused.
- `X` unset, `X=` empty, and `X` never listed are three different keys. The command tells unset from empty too: `process.env.X ?? 'dflt'`, `${X-dflt}`.
- A value that is not UTF-8 fails the run, naming the variable, never its value: Latin-1 `é` and `è` both decode to U+FFFD and would key alike.
- A value that truly holds U+FFFD is refused with them: vx cannot tell the two apart.
- A `passThrough` value reaches the command decoded the same way, with U+FFFD's UTF-8 bytes in place of each invalid byte.

</div>
</details>

##### `inputs.runtime` (optional, default `[]`)

Commands whose output decides whether the task runs again. Each runs in the project folder.

```ts
inputs: { files: ['src/**'], runtime: ['vite --version'] }
```

| Write                | Means                               |
| -------------------- | ----------------------------------- |
| `vite --version`     | the version of the project's `vite` |
| `./scripts/probe.sh` | a probe script of your own          |
| `uname -m`           | the machine's architecture          |

Default: `[]`, no commands.

<details class="vx-deeper" data-level="3">
<summary><span class="vx-deeper-badge vx-deeper-details">Details</span> <span class="vx-deeper-title">Every rule</span></summary>
<div class="vx-deeper-body">

- `rustc --version` prints to stdout, some tools to stderr: both are trimmed, kept apart, and added to the key.
- `node -v | cut -d. -f1` works: each command runs through `sh -c` in the project folder.
- `build` and `test` of one project sharing `vite --version` spawn it once to take their keys.
- The commands of all tasks run side by side. One that may read what a task of the run writes waits for it.
- The command runs every time the key is needed: every run, warm ones too, `vx run --dry` and `vx run --no-cache`. Keep it free of side effects.
- `vx lock` locks the command text, not its output: a changed output still changes the key.
- A run that saved asks the probes of the tasks it saved once more at its end. An answer that moved since (a tool upgraded from another terminal) drops those entries with a warning; the results stand.
- A non-zero exit fails the task before its command runs, and `--dry` exits 1. A flaky probe never turns into a stale hit.
- The failure reads `[vx] app#build: cache key not derived: inputs.runtime probe exited 7: <command> (cwd: …)`, then the probe's last 64 KiB of output.
- A longer output is cut with `… N earlier characters dropped` above it.
- A 127 whose `node_modules/.bin` sits under a path holding `:` says so: PATH cannot hold that directory, as the task's own 127 says.
- Output that is not UTF-8 fails the run too. Pipe binary output through a hash or `od`.
- `sleep 30 & echo x` answers `x` at once: the pipes are read for `250ms` after the shell exits, then the probe's process group is killed.
- A probe with no answer within the task's timeout (`exec.timeout`, else the run's) fails the task.
- It reads `inputs.runtime probe gave no answer in 3000ms: <command> (cwd: …)`, then whose limit it was.
- The probe is killed when the run ends. With no timeout, a hung probe holds the run until Ctrl-C.
- Keep it under 1 second. One still running after 10 seconds gets one line, and runs on:
  `[vx] app#build: inputs.runtime has been running for over 10s, we recommend less than 1s: ./get-version.sh`.
- What a leftover child prints later is not part of the answer.
- The command sees only the essential environment every task sees (`PATH`, `HOME`, the locale; see `ExecEnv`), with vx's values.
- It does not see the task's `exec.env.define` or `passThrough`, nor vx's other variables. One environment for every probe lets tasks share one spawn.
- The one exception is a `PATH` that `exec.env.define` sets: it replaces the host's for the probe too, as it does for the task.
- A value the probe would read from the environment belongs in `inputs.env`.
- Its `PATH` leads with the project's `node_modules/.bin`, then the root's, so `vite --version` keys the `vite` the task runs.
- The command runs before the task's `exec`, so the task's `sandbox` does not apply: it runs unsandboxed even on a sandboxed task.

</div>
</details>

##### `inputs.workspaceRuntime` (optional, default `[]`)

Commands whose output decides whether the task runs again. Each runs once per run, at the workspace root, and once more after a save.

```ts
inputs: { files: ['src/**'], workspaceRuntime: ['node -v'] }
```

| Write      | Means                        |
| ---------- | ---------------------------- |
| `node -v`  | the Node version, asked once |
| `uname -s` | the operating system's name  |

Default: `[]`, no commands.

<details class="vx-deeper" data-level="3">
<summary><span class="vx-deeper-badge vx-deeper-details">Details</span> <span class="vx-deeper-title">Every rule</span></summary>
<div class="vx-deeper-body">

- `node -v` declared in 500 projects spawns once: one run per command across the whole run.
- It runs at the workspace root, for a value that is the same for every project.
- Its `PATH` leads with the root's `node_modules/.bin` only, not a project's: every project shares the value.
- A task whose `exec.env.define` sets `PATH` runs it on that `PATH`, once per distinct value.
- `--affected` never asks the command: a new answer selects no task. Name the file that decides it too, `workspaceFiles: ['.nvmrc']`.
- A version manager's shim (nvm, Volta, mise, asdf) picks its version by the directory it runs in.
- So a project with its own `.nvmrc`, `.tool-versions` or Volta pin needs `runtime: ['node -v']`. At the root, the probe answers the root's version, and a change to the project's pin replays the old output.
- A build that ran while git switched to another branch and back is not saved: it may have run the other branch's version.
- The rest is as in `runtime`: `sh -c`, run every time the key is needed, `vx lock` keeps the text, a non-zero exit or no answer within the task's timeout fails the task.
- `runtime: ['node -v']` and `workspaceRuntime: ['node -v']` never collide in the key: each field has its own space.

</div>
</details>

##### `inputs.tasks` (optional, default = all upstream)

Which dependencies' keys count toward this task's key.

```ts
e2e: {
  exec: { command: 'vitest run' },
  dependsOn: ['build'],
  inputs: { files: ['tests/**', 'vitest.config.*', 'package.json'], tasks: [] },
}
```

| Write                 | Means                                       |
| --------------------- | ------------------------------------------- |
| `'*'`                 | every dependency in this project            |
| `'^*'`                | every dependency in other projects          |
| `'^build'`            | `build` of the projects this one depends on |
| `'packages/ui#build'` | that one task                               |
| `'!^lint'`            | except their `lint`                         |
| `[]`                  | none: the order stays, the key link goes    |

Default: every dependency counts, as `['*', '^*']`.

Use `[]` when a task waits for another only for order: tests that run after `build` but read only test files.

<details class="vx-deeper" data-level="3">
<summary><span class="vx-deeper-badge vx-deeper-details">Details</span> <span class="vx-deeper-title">Every rule</span></summary>
<div class="vx-deeper-body">

**Forms**

- `'build'`, `'^build'` and `'pkg#build'` work as in `dependsOn`. `'*'`, `'^*'` and `'!form'` are extra, for filtering.
- `'build.*'`, `'^build.*'`, `'pkg#build.*'`, `'@acme/*#build'` and `'!codegen.*'`: a pattern works in either half of every form.
- A filter picks only among dependencies that exist, so a project pattern is safe here. A pattern read as text would pick nothing and cut the task off from its dependencies.
- `['*', '^*', '!^noisy']` is every dependency but the dependencies' `noisy`: entries apply in order, last one wins.
- A `!` drops only what it names: when two dependencies have equal keys (two groups over the same members), excluding one keeps the other.
- `['!gen']` is refused: a list of only negations starts empty, so it would count nothing. Write `['*', '^*', '!gen']`, or `[]`.
- `[]` cuts every key link. `--affected` follows: a change upstream does not select the task, unless its `inputs.files` read that upstream's outputs, whose bytes its key hashes.
- A cached sandboxed task that reads the output of a dependency `inputs.tasks` leaves out, with no `inputs.files` glob over it, gets a run warning naming the task to count (Linux).
- The wall hides that output from it, and a read the wall hid names the same count: counting the task keys and shows it.

**An exact entry must match `dependsOn`**

- `['buidl']` is refused when the config loads: an exact entry must be named by one of the task's `dependsOn` entries. It would count nothing and hide the next upstream change.
- `dependsOn: ['build.*']` names `tasks: ['build.bun']`: a `dependsOn` pattern counts.
- `tasks: ['build']` against `dependsOn: ['^build']` names nothing: `build` is this project's, `^build` only the dependencies'.
- `'pkg#build'` may be this project or a dependency, so it pairs with either form. Two `pkg#task` entries must agree on the project.
- Once the graph is built, `vx lock`, `vx lock --check` and the run's plan check exact entries again.
- Refused then: `['nope#build']`, or `['a#build']` for a project named `packages/a`, over `dependsOn: ['build']`.
- Refused too: `['build']` over another project's `['b#build']`, and `['^build']` over this project's own.
- Not refused when a `^` entry or a pattern in `dependsOn` names the task: a preset's project may lack it.
- `a → b → c` with `dependsOn: ['^build']` and `tasks: ['c#build']` is refused: `c` is not a direct dependency. Write `'^build'`, which reaches `c`'s key through `b`'s.
- Patterns, wildcards and negations that match nothing stay silent: a preset-spread pattern may match nothing in a project.

**Groups and cycles**

- `dependsOn: ['build']`, where `build` is a group of `build.a` and `build.b`: the filter sees `build`, not its members.
- `'build.*'` there is refused by `vx lock` and the run's plan: it matches a member but not the group, so the key would not move with `build.b`.
- The same holds when it also matches a direct dependency (`dependsOn: ['build', 'build.a']`). Name the group, or depend on the member directly.
- `a ↔ b` with the default `build`: `dependsOn: ['build']` in `a` reaches `a#build` and `b#build`. A default `build` on a cycle includes none of the cycle's builds.
- `'build'` or `'a#build'` then picks the edges past `a#build` too: picking it alone left the key unmoved by an edit in `b`.

</div>
</details>

##### `inputs.external` (optional, default = all)

Which of this project's own external dependencies count toward this task's key, by name. The root's always count: the project does not control them.

```ts
build: {
  exec: { command: 'vite build' },
  inputs: { files: ['src/**'], external: ['vite', 'clsx'] },
}
```

| Write              | Means                                   |
| ------------------ | --------------------------------------- |
| `['vite', 'clsx']` | those two, each with what it depends on |
| `['@types/*']`     | every name starting `@types/`           |
| `['*', '!lodash']` | all but `lodash`                        |
| `[]`               | none                                    |

Default: every dependency this project declares, as `['*']`. The root's count whatever the list says.

<details class="vx-deeper" data-level="3">
<summary><span class="vx-deeper-badge vx-deeper-details">Details</span> <span class="vx-deeper-title">Every rule</span></summary>
<div class="vx-deeper-body">

- A lockfile plugin that keys each project answers the names: those this project's manifest declares, in any dependency field. A workspace package is a name like any other.
- Each name brings what it reaches. Always in the key, `[]` included: every dependency the root declares, and what every name shares (install-wide settings, patches naming no package).
- In the root project, the root's dependencies are its own, so the list picks from them.
- Entries apply in order, last match wins; `!` excludes; `*` is the only wildcard and matches any characters, `/` included.
- `vx why` names each part: `@vzn/vx-lockfile/bun:clsx`.
- `--affected` selects the task only through a name it lists, a root dependency, or the shared part.
- `package.json` keys the task only when `inputs.files` covers it (`**` does), and then whole. A lockfile-only update moves only the names that changed.
- Refused when the config loads: a non-array, an empty or duplicate entry, whitespace, `=`, `..`, a leading `.` or `/`, `?[]{}`, and a list whose first entry is a `!`.
- Refused by `vx lock`: an exact name neither this project nor the root declares (a typo, a package only a dependency depends on), and a `!` entry that takes back nothing.
- Listing a root dependency is allowed; it is keyed either way. A `*` pattern may match none.
- Also refused by `vx lock`: the field with no plugin that keys names (Yarn 1, pnpm's `excludeLinksFromLockfile`, `scope: 'workspace'`).

</div>
</details>

##### `inputs.stability` (optional)

What happens when an input changes while the task's command runs.

```ts
build: {
  exec: { command: 'tsdown' },
  inputs: { files: ['src/**', 'package.json'], stability: { strategy: 'mutable' } },
}
```

```ts
interface InputStability {
  strategy?: 'immutable' | 'mutable' | 'unchecked' // default 'immutable'
  severity?: 'warn' | 'error' // default 'error'
}
```

| Write                   | Means                                |
| ----------------------- | ------------------------------------ |
| `strategy: 'immutable'` | any write to an input skips the save |
| `strategy: 'mutable'`   | rewriting the same bytes is fine     |
| `strategy: 'unchecked'` | writes are not checked               |
| `severity: 'error'`     | fail the task                        |
| `severity: 'warn'`      | keep the result and say why          |

Default: `'immutable'` and `'error'`, on your machine and on CI. Set `'warn'`
to let such a run pass. `vx watch` never fails on it: it builds again.

A file a task declares as its own output may change while it runs. So a
formatter declares what it rewrites:

```ts
format: {
  exec: { command: 'prettier --write src' },
  inputs: { files: ['src/**'] },
  outputs: { files: ['src/**'], clean: false },
},
build: {
  dependsOn: ['format'],
  // reads the formatted files, and is cached as usual
},
```

Two such tasks may share files when one depends on the other (`format`, then
`lint --fix`). vx never deletes files such a task names as its inputs, unless
git ignores them.

<details class="vx-deeper" data-level="3">
<summary><span class="vx-deeper-badge vx-deeper-details">Details</span> <span class="vx-deeper-title">Every rule</span></summary>
<div class="vx-deeper-body">

**Strategy**

- An uncached task saves nothing, but its strategy decides for a cached task after it.
- A write that counts fails an uncached task too, and any task under `--no-cache`. Not a server. Run elsewhere, it fails on an input its executor says it changed.
- Under `'immutable'`, any write to its inputs while it ran withholds that task's save. `'mutable'` and `'unchecked'` judge the write by its bytes.
- `inputs.stability` on a task with no `exec` is refused: no command runs that could write its inputs.
- `'immutable'`: any write counts. An edit undone mid-run, or another task changing the file and putting it back, cannot be told from no edit.
- `'mutable'`: a file rewritten to the bytes the key read counts as unchanged, for a task that rewrites its own input identically (tsdown's `package.json`).
- `'mutable'` still counts different bytes.
- `'mutable'` still counts any write while another task that may write the file was running: it may have changed the file and put it back.
- Such a task is one of the same project, one whose sandbox grants writes elsewhere in the workspace, or a server `vx watch` keeps from an earlier run.
- The status line names that task: order the two with `dependsOn` to save.
- `'unchecked'`: no write counts. The entry is saved under the key taken before the command, whatever the command did; `severity` is ignored.
- `'unchecked'` still withholds the save when the key no longer held before the command started.
- After an `'unchecked'` task, a later task that reads the rewritten file reads its new bytes.

**Severity**

- A write that counts withholds the entry. `'error'` also fails the task, so the run fails and nothing after it starts. Its label names the file: `failed (src/a.ts changed during the run, exit 1)`.
- An input of a task further down the graph counts too: a task that ran over it fails at the end of the run. An uncached task, such as a deploy, checks before it starts and does not run over such a change. Tasks that wait for that check share one and leave their slot to others.
- A write after the last command that could read the file has ended fails nothing. It only drops the entries. A task with `cache: false` that has yet to start reads it too: it does not run.
- A task with `severity: 'warn'` may change its own inputs. A task built on it fails only if they change while that one runs.
- A file that came and went while the command ran counts: the command may have read it. vx sees that the folder moved, not which file it was: a swap file counts too.
- `'warn'` keeps the result, says why on the status line, and the run goes on.
- Under `vx watch` the default is `'warn'`: the next cycle builds the edit.
- A task with no `inputs` has nothing to check.
- A dependency's output that changed while the task ran counts too. `'unchecked'` still withholds the save there, and never fails the task.
- `inputMoved` in `vx last --format json` marks it.
- Under `'warn'`, every task that ran over the task's outputs, down the graph, withholds its save too.
- A task of any project that declares the moved file as an input withholds its own.

**Where the value comes from**

- Each field is resolved on its own, highest first: the variable, the task's `inputs.stability`, the workspace's `inputs.stability` (`.vx/workspace.ts`), the default.
- `VX_INPUTS_STABILITY_STRATEGY=mutable` (`immutable`, `mutable`, `unchecked`) sets the whole run.
- `VX_INPUTS_STABILITY_SEVERITY=warn` (`warn`, `error`) sets the whole run, without editing configs.
- Any other value of either variable is refused before a task runs.
- The strategy is in the key, from whichever source: an entry saved under `'unchecked'` is no hit once the check is back.
- `'immutable'` or unset, from the variable or the workspace, adds nothing to the key.
- The severity is in the key only as the task's own field.

A whole config, for a build that rewrites its `package.json`:

```ts
import { defineProject } from '@vzn/vx/config'

export default defineProject({
  tasks: {
    build: {
      // tsdown rewrites package.json with the same bytes on every build;
      // different bytes still fail the run.
      exec: { command: 'tsdown' },
      inputs: {
        files: ['src/**', 'package.json'],
        stability: { strategy: 'mutable' },
      },
      outputs: { files: ['dist/**'] },
      cache: true,
    },
  },
})
```

</div>
</details>

### `outputs` (optional)

The files the task writes. A cached task saves them after a run and puts
them back on a hit.

```ts
outputs: {
  files: ['dist/**']
}
```

| Field            | Means                                              |
| ---------------- | -------------------------------------------------- |
| `files`          | what the task writes inside its project (required) |
| `workspaceFiles` | what it writes elsewhere, from the workspace root  |
| `clean`          | `false` keeps the last outputs on a miss           |

Default: none. A cached task needs it; see [`cache`](#cache-optional).

<details class="vx-deeper" data-level="3">
<summary><span class="vx-deeper-badge vx-deeper-details">Details</span> <span class="vx-deeper-title">Every rule</span></summary>
<div class="vx-deeper-body">

The full shape:

```ts
interface TaskOutputs {
  files: readonly string[] // required
  workspaceFiles?: readonly string[] // optional; workspace-root-relative
  clean?: boolean // optional; false keeps outputs on a miss
}
```

- `outputs` on a task with no `cache`: dependants' sandbox reads work the
  same. Nothing is saved or restored.
- `files: []` there says it writes no file: spread over workers, it runs once
  (a publish, a deploy).
- Leave `outputs` out when it changes files in place, or makes something a
  later task needs on the same machine, such as a container image.
- vx cleans them before each run, as for a cached task, `--no-cache`
  included. `clean: false` opts out.
- `clean: false` keeps the outputs on a miss (or any run of an uncached task) instead of deleting them first,
  for a tool that reads its own last output (an incremental build's state
  file).
- `clean: false` gives up the clean tree: the save stores every file the
  outputs match after the run, so a file an older build left behind is
  cached and restored on every machine.
- `clean: false` with part of the last outputs gone (`dist` deleted, its
  `.tsbuildinfo` still there): the rest is deleted too, or the tool would write
  only half a build.
- `clean: false` after a build that was stopped (Ctrl-C, a timeout): the next
  run of the same inputs goes on from what it left.
- With other inputs, or after a crash or a killed vx, what that build wrote is
  removed. The rest of the last whole build stays.
- If the command passes without writing such a file again, the file goes back:
  the tool had recorded it as made.
- Where an input is gone, or holds what an earlier run read, the command runs
  once more from clean outputs instead.
- `clean: false` over a file another run of this task did not leave (a later
  task's, a restore's) starts clean too.
- `clean: false` where git tracks an output: that file stays as it lies, like
  the others.
- `clean: false` still starts a retry clean, and a hit still restores the
  cached files bit-identically.
- `clean: false` and an input edited mid-run: nothing is saved, and the
  kept outputs are dated before the run.
- So a tool that judges by mtime (`tsc -b`, make) rebuilds next run.
- `clean` omitted: the workspace's `outputs.clean` decides, else `true`. A
  workspace `false` keys the task as its own `false` would.

</div>
</details>

#### `outputs.files` (required)

The files inside the project the task writes. vx deletes them before a
run, saves them after it, and restores them on a hit.

```ts
outputs: {
  files: ['dist/**']
}
```

| Write            | Means                                              |
| ---------------- | -------------------------------------------------- |
| `dist/**`        | everything under `dist`; may match nothing         |
| `dist`, `dist/`  | the folder itself, and it must exist after the run |
| `dist/index.js`  | this file, which must exist after the run          |
| `!dist/**/*.tmp` | except temp files: not cleaned, saved or restored  |
| `[]`             | the task writes no files (`oxlint`, `vitest run`)  |

Default: none, the field is required inside `outputs`.

<details class="vx-deeper" data-level="3">
<summary><span class="vx-deeper-badge vx-deeper-details">Details</span> <span class="vx-deeper-title">Every rule</span></summary>
<div class="vx-deeper-body">

**What must exist.** Each rule applies once the command exits 0; a failed
check fails the task, cached or not, saves nothing, and the error names
each path.

- `dist/index.js`, `dist`: a literal path must exist. One that matches
  nothing fails the task.
- `dist/index.{js,d.ts}`: braces are a glob, so one of the two is enough.
  Name both files to require both.
- `['dist/**', '.next/**']`: a glob may match nothing beside one that
  matched, so one list fits a `vite build` app and a Next app alike.
- `['dist/**']` with nothing written: a task that declares outputs and
  writes none at all fails.
- `['build/**']` for a sandboxed task that wrote `dist/a.js`: the failure
  names the files it wrote under its write grants instead.
- `**/*.js` matching only `node_modules/p/i.js`: an output never takes an
  installed file a wildcard reaches, so that task fails the same way.
- `dist/**` over an empty `dist/`: an empty directory is no match. To
  require one, name it as itself: `public/uploads`.
- `dist/*` over `dist/a/f` alone: a folder a wildcard reaches is saved
  only while empty, so `dist/a` is no match and the task fails. Write
  `dist/**`.
- `dist/*` over `dist/index.html` and `dist/assets/a.js`: the pass stands
  but is not saved, with a warning naming `dist/assets`. Saved, a hit
  elsewhere would restore the page without its assets.
- `['dist/**', '!dist/a.js']`: a path a `!` entry takes back is no match.
  `!dist/a` takes back the tree there, as the save does.
- `report.json` written only sometimes: match it with a glob
  (`reports/*.json`), not a literal path.

**How a path is read.**

- `dist` and `dist/` name the folder with everything in it. vx removes it
  whole before a run, so `cp -r public dist` and `mkdir dist` do the same
  every time.
- `dist/**` and `dist/*` name what is inside. vx empties `dist` and leaves
  the folder standing, for a mount or a program that watches it; copy into
  it with `cp -r public/. dist`.
- A `dist` that is a mount, or holds a committed or a `!` file, is emptied of
  the rest and stays.
- `dist/` names a folder: a file named `dist` matches nothing, and the task
  fails saying a folder was declared and a file was written.
- Each alternative of `{dist,types}/` or `{dist/,types/}` names a folder too.
- `./dist/**` is `dist/**`: a leading `./` is dropped.
- `.` alone is refused: write `**`.
- `.vx/x`, `.git/x` and `vx.lock.json` are refused: vx never saves, cleans
  or restores them, so the task would save nothing.
- `dist/`, `coverage/`, `.next/`: outputs ignore `.gitignore`, so
  gitignored build folders are saved as usual.
- `**/*.js` never saves, restores or cleans the project's installed
  `node_modules`: write `node_modules/**` to make it an output.
- `.output/**` takes `.output/server/node_modules/**`: a `node_modules`
  under a glob's own literal folder is the build's.
- `workspaceFiles: ['dist/apps/web/**']` takes the ones under
  `dist/apps/web` too, as long as no project lies there.
- `workspaceFiles: ['packages/sdk/**']` leaves `packages/sdk/node_modules`
  alone when your workspace's package list names `packages/sdk` and git
  holds its `package.json`: what is installed there is no output.

**Project boundaries.**

- `sub/dist/**` where `sub/` has its own config: `vx lock` refuses it
  (`VX_E_NESTED_OUTPUT`), since it would save nothing.
- Fix it: let `sub`'s own task write those files, or name them in
  `outputs.workspaceFiles`.
- A pattern that reaches into `sub/` past its fixed folder is refused
  too: `*/dist/**`, or a root project's `packages/**/*.log` over its
  members.
- A leading `**`, a sibling folder and a `!` entry are fine beside a
  nested project.
- `**/gen/**` whose only match is `sub/gen/x` matched nothing: the task
  fails, and the error names `sub/gen/x` and the project it lies in.
- `sub/` holding its own `.vx/workspace.*`: no outer `outputs.files` glob
  matches under it, so the clean never deletes its files.
- `outputs.workspaceFiles: ['examples/*/src/api.ts']` does reach into an
  example with a workspace of its own.
- A git worktree inside the checkout that holds the workspace, such as
  `.claude/worktrees/feat`: no output glob from outside matches under it.
- `**/gen/**` with another repository inside the checkout, such as a clone
  in `vendor/lib`: the `**` takes only what the task itself wrote there
  and that repository does not have in git.
- So neither the clean nor a hit touches your work in it. To write files it
  has in git, name the folder: `vendor/lib/gen/**`.
- A submodule, or a clone that holds a project of yours: `**` goes on in.
- An outer input glob still matches inside a nested workspace, so an edit
  there re-keys the outer task.

**Symlinks.**

- `dist/latest -> v2`: a matched link is saved and restored as the link,
  its target as written: a file, a folder, or nothing yet.
- The clean unlinks a link and never follows it. No byte of its target is
  read.
- `/abs/x`, `../../../etc/hosts`, `../../.git/config`: a link must be
  relative, stay inside the workspace and stay out of `.git`.
- Such a link fails the save by name and caches nothing, so the next run
  executes again.
- `libu.so -> libu.so.1`, `App -> Versions/Current/App`: a link may lead to or
  through another output link, as long as it lands inside the workspace.
- A link that loops, or leads through more than 8 others, fails the save.
- `dist -> real-out`: an output folder that is a link is followed; its
  target is cleaned, saved and restored.
- An output folder link that resolves outside the project refuses the
  task, naming the link.
- `www -> dist`, with `www/b` one task's output and `dist` another's,
  refuses the task when it cleans, saves or restores, naming both: each
  clean of `dist` would delete `www/b`, even in a run without that task.
- An `outputs.workspaceFiles` entry behind a link at the root
  (`qlink -> q/dist`) that lands in any project's outputs is refused the same way.

**The clean.**

- On a miss, before the command: matching files and folders are deleted,
  so a stale `dist/old.js` never survives into a fresh build.
- On a hit: the same delete, then the cached files are copied in, over any
  local edit. The tree ends as the cached snapshot, byte for byte.
- The clean prunes the folders it emptied, so an output that is a folder
  one run and a file the next restores either way.
- `dist/README.md` tracked by git: never deleted. It is still saved,
  restored and in the key, even when no `inputs.files` glob reaches it.
- A run that removes a tracked output saves nothing: no hit could replay
  the removal.
- `files: []`: no clean.
- Every run cleans, whatever the cache policy: `--no-cache`,
  `--cache-policy=local:r` and `--force` all clean first.
- A same-project dependency that writes into `dist/` with no outputs of
  its own (an `ng-packagr` step before a `build` over `dist/**`): the
  clean deletes its files.
- vx warns then, naming the files and the task that wrote them: declare
  them in that task's outputs, or have it write elsewhere.

**`!` entries.**

- `['dist/**', '!**/*.tmp']`: a path taken back is not cleaned before a
  run or a restore, not saved, and not accepted from a remote artifact.
- `vx watch` still watches a path taken back, and it stays an input, so
  an edit to it moves the key.
- `['!dist/**']` alone selects nothing and is refused. `!!x` is refused,
  as for inputs.
- `['dist/**', '!dist/tmp/**']`: a warm hit still takes the folder
  shortcut, which reads only the positive globs.
- A tracked file needs no `!`: the clean already keeps it.
- `[]`: valid for a task that writes nothing. A cached `oxlint` still
  caches its success, so the next run is a no-op too.

</div>
</details>

#### `outputs.workspaceFiles` (optional, default `[]`)

What the task writes outside its own project, written from the workspace
root. vx deletes, saves and restores them as it does `files`.

```ts
outputs: {
  files: ['out.txt'],
  workspaceFiles: ['generated/**'],
}
```

| Write                         | Means                          |
| ----------------------------- | ------------------------------ |
| `generated/**`                | a folder at the workspace root |
| `packages/web/public/app.css` | one file in another project    |
| `!generated/tmp/**`           | except a scratch folder        |

Default: `[]`.

<details class="vx-deeper" data-level="3">
<summary><span class="vx-deeper-badge vx-deeper-details">Details</span> <span class="vx-deeper-title">Every rule</span></summary>
<div class="vx-deeper-body">

**Where they go.**

- `generated/a.ts` is stored as `workspace-outputs/generated/a.ts` in the
  artifact, so project and workspace outputs never collide.
- `files: ['workspace-outputs/**']`: refused at load, since that top-level
  name is the namespace.
- `files: ['**/*.js']` matching a file under `workspace-outputs/`: refused
  at save, and the task is not cached.
- `!` entries work as in `files`.

**No project boundary.**

- `packages/web/**`: these globs may save, overwrite on restore and delete
  on clean anywhere, other projects included. Prefer `files` when the
  task can write in its own folder.
- `packages/b/**` covering a `vx.config.*`, the task's own or another's:
  `vx lock` refuses it, since the clean would delete that config and its
  untracked files.
- `!packages/b/vx.config.ts` takes the config back. Do it only if the rest
  of `packages/b` is truly the task's.
- A folder on a glob's literal head that is a link out of the workspace
  refuses the task, as it does for `files`.

**Two tasks, one path.** vx cleans outputs before a run and a restore, so
two tasks that provably overlap are refused at graph build: the second
would delete the first's files.

- `./dist/**` is `dist/**`, `dist//**` is `dist/**`, and `dist/./app.js` is
  `dist/app.js`: the check compares paths, not spellings.
- `dist` collides with `dist/app.js`: a literal is the file or its whole
  tree.
- `dist` collides with `d*/y.js` and `*/types/**` too: the glob may write
  inside the folder `dist` names.
- So any literal, `tsconfig.tsbuildinfo` too, collides with another task's
  `**/*.js`, until one side takes the other back with `!`.
- `dist/**` collides with `dist/extra/**` and `dist/*.js`: a whole tree
  holds every glob whose literal head lies in it.
- `**/*` collides with `**/dist/**`: both match `x/dist/x`.
- `['**/dist', '!types/**']` beside `types/**`: no overlap, since the `!`
  takes the other glob back whole.
- `dist/*` beside `dist/sub/**` only might overlap: allowed, and the last
  restore wins.
- `packages/b/dist/a.txt` collides with project `b`'s `dist/**`: workspace
  outputs are checked against every project's `files` too.
- An overlap is refused even when one task depends on the other, unless
  the workspace sets `run.rules.exclusiveOutputs: false`.
- With that `false`, an unsupported hatch, both run every time and neither is saved:
  [caching.md § Shared outputs](caching.md#shared-outputs-not-supported).

</div>
</details>

### `cache` (optional)

`cache: true` lets vx skip a task whose inputs did not change and restore
its outputs instead. Without it, the task always runs.

```ts
build: {
  exec: { command: 'vite build' },
  inputs: { files: ['src/**', 'vite.config.ts', 'package.json'] },
  outputs: { files: ['dist/**'] },
  cache: true,
}
```

| Write          | Means                                        |
| -------------- | -------------------------------------------- |
| `cache: true`  | cached; needs `exec`, `inputs` and `outputs` |
| `cache: false` | runs every time, no cache read or write      |
| omitted        | the same as `false`                          |

Default: `false`. Caching is opt-in.

<details class="vx-deeper" data-level="3">
<summary><span class="vx-deeper-badge vx-deeper-details">Details</span> <span class="vx-deeper-title">Every rule</span></summary>
<div class="vx-deeper-body">

- `cache: true` with no `inputs` or `outputs`: the loader refuses it. What
  a task reads and writes is a choice you make on purpose.
- `cache: true` with no `exec`: refused too, since a task with no command
  produces nothing to cache.
- Why opt-in: caching on by default, with guessed inputs and no outputs,
  gives stale builds the moment a config falls behind.
- A forgotten cache costs one rerun. A stale hit ships broken files.

</div>
</details>

### `exec.sandbox` (optional)

Runs the command in an OS sandbox: it may touch only what you grant, and
a touch you did not grant fails the task. Omit it and the command runs
unsandboxed.

The workspace declares what runs it, `plugins: [sandbox()]`
from `@vzn/vx-sandbox`.

```ts
exec: {
  command: 'vite build',
  sandbox: { allow: { read: ['.'], write: ['dist/'] } },
}
```

| Field                    | Type                  | Default | What it does                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------ | --------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `allow`                  | `SandboxGrants`       | `{}`    | What the command may do: the grants below. `{}` hides even its own project, so most start `{ read: ['.'] }`.                                                                                                                                                                                                                                                                                                        |
| `allow.read`             | `string[]`            | `[]`    | Paths or globs it may read: project-relative, `~/`-relative or absolute (`['~/.npmrc']`). Not a cache input.                                                                                                                                                                                                                                                                                                        |
| `allow.write`            | `string[]`            | `[]`    | Paths or globs it may write (`['dist/']`). A write grant can be read too.                                                                                                                                                                                                                                                                                                                                           |
| `allow.network`          | `true \| string[]`    | none    | Domains it may reach (`['registry.npmjs.org']`); `'localhost:4173'` reaches a server on this machine. `true` opens the network but adds no domain.                                                                                                                                                                                                                                                                  |
| `allow.systemInfo`       | `string[]`            | `[]`    | macOS: sysctl names it may read (`['vfs.disk-space']`).                                                                                                                                                                                                                                                                                                                                                             |
| `allow.unixSockets`      | `true \| string[]`    | none    | Unix sockets it may open (Docker, ssh-agent, a database): `true` for all, or paths as `read` takes them (`['~/.docker/run/docker.sock']`). Linux allows any path once granted.                                                                                                                                                                                                                                      |
| `allow.localBinding`     | `boolean \| number[]` | `false` | Ports on localhost it may listen on: `true`, or a list (`[4173]`), which also exposes those ports to your machine.                                                                                                                                                                                                                                                                                                  |
| `allow.machLookup`       | `string[]`            | `[]`    | macOS: mach service names it may look up (`['com.apple.FSEvents']`); a `*` at the end takes any that start so.                                                                                                                                                                                                                                                                                                      |
| `allow.machRegister`     | `string[]`            | `[]`    | macOS: mach service names it may offer to its own processes (`['org.example.*']`).                                                                                                                                                                                                                                                                                                                                  |
| `allow.pty`              | `boolean`             | `false` | `true` lets it open a terminal (a TTY).                                                                                                                                                                                                                                                                                                                                                                             |
| `allow.gitConfig`        | `boolean`             | `false` | `true` lets it write `.git/config` of a repository inside a write grant (a project that is its own repository). The workspace's own `.git` stays read-only.                                                                                                                                                                                                                                                         |
| `allow.writeRoot`        | `boolean`             | `false` | `true` lets a task of the workspace root's own project write anywhere in the root (a `make` writing objects beside its sources); `.git`, `.vx`, the other projects and shell, editor and agent config files stay read-only, and one of those the task makes fails it. A folder holding a project (`packages/`) cannot be moved or given new entries; its other folders stay writable. Linux only: macOS refuses it. |
| `deny`                   | `SandboxDenials`      | `{}`    | What it may not do even when a grant allows it (`{ network: ['*:22'] }`).                                                                                                                                                                                                                                                                                                                                           |
| `deny.network`           | `string[]`            | `[]`    | Domains it may not reach, checked before `allow.network` (`['*:22']` blocks every host's port 22).                                                                                                                                                                                                                                                                                                                  |
| `ignore`                 | `SandboxIgnore`       | `{}`    | Touches to leave out of the report; a refused one the task still cannot make (`{ read: ['~/.cache/probe'] }`).                                                                                                                                                                                                                                                                                                      |
| `ignore.read`            | `string[]`            | `[]`    | Paths of refused reads to leave out, and of a dependency's undeclared files read (`['~/.cache/probe']`).                                                                                                                                                                                                                                                                                                            |
| `ignore.write`           | `string[]`            | `[]`    | Paths of refused writes to leave out (`['*.bun-build']`).                                                                                                                                                                                                                                                                                                                                                           |
| `ignore.systemInfo`      | `string[]`            | `[]`    | macOS: sysctl names of refused reads to leave out (`['hw.memsize']`).                                                                                                                                                                                                                                                                                                                                               |
| `ignore.machLookup`      | `string[]`            | `[]`    | macOS: mach service names of refused lookups and offers to leave out (`['com.apple.dock.*']`).                                                                                                                                                                                                                                                                                                                      |
| `ignore.operations`      | `string[]`            | `[]`    | macOS: any other refused operation to leave out, as the report names it (`['iokit-open*', 'hid-control']`).                                                                                                                                                                                                                                                                                                         |
| `ignore.network`         | `string[]`            | `[]`    | Refused connections to leave out, as `'<host>:<port>'` (`['telemetry.example.com:443']`).                                                                                                                                                                                                                                                                                                                           |
| `hermetic`               | `boolean`             | `false` | `true`: outside the workspace it reads only what `allow.read` names, so a tool on the machine cannot be used unseen.                                                                                                                                                                                                                                                                                                |
| `weakerWhenNested`       | `boolean`             | `false` | Linux: `true` lets the sandbox run where vx itself runs in a container or another sandbox; the task then sees the host's `/proc`.                                                                                                                                                                                                                                                                                   |
| `weakerNetworkIsolation` | `boolean`             | `false` | macOS: `true` lets the task ask the system to check certificates. A host in `allow.network` brings it.                                                                                                                                                                                                                                                                                                              |

Default: none, the command runs unsandboxed. `sandbox: {}` grants
nothing at all. The [sandboxing guide](https://vznjs.github.io/vx/docs/sandboxing/)
walks through it.

<details class="vx-deeper" data-level="3">
<summary><span class="vx-deeper-badge vx-deeper-details">Details</span> <span class="vx-deeper-title">Every rule</span></summary>
<div class="vx-deeper-body">

The full shape:

```ts
interface SandboxConfig {
  allow?: SandboxGrants // what the command may do
  deny?: { network?: string[] } // domains this task may not reach (below)
  ignore?: SandboxIgnore // violations to leave out of the report
  weakerWhenNested?: boolean // Linux: sandbox where vx itself runs inside a container or sandbox (default false)
  weakerNetworkIsolation?: boolean // macOS: may ask the system to check certificates (default false)
  hermetic?: boolean // refuse reads outside the workspace too (default false, below)
}

interface SandboxGrants {
  read?: readonly string[] // paths or globs, project-relative, `~/`-relative or absolute
  write?: readonly string[] // paths or globs; a write grant is readable too
  network?: true | readonly string[] // an allowlist of domains; `true` adds none; 'localhost:4173' reaches a server on this machine (below)
  systemInfo?: readonly string[] // sysctl names, e.g. 'vfs.disk-space'; each grants system-info and sysctl-read (macOS)
  unixSockets?: true | readonly string[] // AF_UNIX bind/connect, all or by path (Linux: any path)
  localBinding?: boolean | readonly number[] // bind localhost ports (macOS: and reach any; Linux binds in the task's own network, no grant needed); a list also exposes them to the host (a port the host or another running task already holds fails the task)
  machLookup?: readonly string[] // mach global-names (macOS); a trailing `*` takes any that start so
  machRegister?: readonly string[] // mach global-names it may offer, its own processes look up (macOS)
  pty?: boolean // acquire a TTY
  gitConfig?: boolean // write .git/config of a repository inside a write grant (this task only)
  writeRoot?: boolean // write anywhere in the workspace root; the root's own project only; .git, .vx and other projects stay read-only
}

interface SandboxIgnore {
  read?: readonly string[] // denied reads to leave out of the report
  write?: readonly string[]
  systemInfo?: readonly string[]
  network?: readonly string[] // '<host>:<port>'
  machLookup?: readonly string[] // mach global-names (macOS)
  operations?: readonly string[] // any other refused operation, as the report names it (macOS)
}
```

**How it runs**

- `sandbox: { … }` is one shape on both platforms: vx turns it into a
  seatbelt profile on macOS, and bwrap mounts plus seccomp on Linux.
- `persistent` with `sandbox`: refused by `vx lock`. A server never
  exits, so its sandbox could report nothing.
- `sandbox` in one task only: the sandbox starts only when some task
  declares `exec.sandbox`.
- An unsupported platform: a sandboxed task fails fast, never runs
  unsandboxed.
- `bwrap: not found`: Linux needs `bubblewrap`, `socat` and `ripgrep`
  (`rg` expands the sandbox's built-in deny globs). vx names a missing
  one and how to install it.

**Baseline: `sandbox: {}`**

- `sandbox: {}` reads nothing in the workspace and reaches no host.
- It writes its own `TMPDIR` and the runtime's own write paths: the
  runtime's shared temp directory (`/tmp/claude`), `~/.npm/_logs` and
  `~/.claude/debug`. A write there is not reported.
- `allow: { read: ['.'] }` is the first line of almost every block: the
  baseline hides even the task's own project.
- `cat ./README.md` under `sandbox: {}`: the task still starts in its
  own (then empty) directory, so a relative read is refused and
  reported, never resolved elsewhere.
- `node --test` under `sandbox: {}`: it lists that empty directory,
  finds no test file and passes. A task with `inputs` that passes so
  gets a warning saying its directory was hidden.
- `~/.cache`, `/etc`, the toolchain: the read wall is the workspace root,
  so paths outside it stay readable.
- `inputs: { runtime: ['node -v'] }`: a path outside the workspace is in
  no key. If the output depends on one, declare it in `inputs.runtime`
  or `inputs.env`; the sandbox does not catch it.

**Credential stores**

- `read: ['.', '~/.npmrc']` for a publish: a credential store stays
  denied unless a grant names it. A dependency the task ran could copy a
  key into an output the cache shares.
- `write: ['~/.config/gh/']`: a write grant at or inside a store frees
  that path alone.
- `$XDG_CONFIG_HOME/gh`: a store under home's `.config`, `.local/share`
  or `.cache` is denied again under `$XDG_CONFIG_HOME`, `$XDG_DATA_HOME`
  or `$XDG_CACHE_HOME`, which the task sees.
- `npm config set` saving a token in one task: stores are looked for as
  each task starts, so one an earlier task wrote is denied too.
- What frees a store is the union of the read grants and, on Linux, the
  directory holding each file-shaped write grant (see "A write grant
  reads wider").

The credential stores:

- Keys and cloud: `~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.azure`, `~/.kube`,
  `~/.config/gcloud`, `~/.config/gh`, `~/.docker/config.json`, `~/.netrc`.
- git: `~/.git-credentials`, `~/.config/git/credentials`.
- Package registries: `~/.npmrc`, `~/.yarnrc.yml`, `~/.yarnrc`,
  `~/.config/pnpm/rc`, `~/Library/Preferences/pnpm/rc`, `~/.pypirc`,
  `~/.config/composer/auth.json`, `~/.composer/auth.json`.
- Service tokens: `~/.config/glab-cli`, `~/.config/github-copilot`,
  `~/.s3cfg`, `~/.oci`, `~/.cache/huggingface/token`,
  `~/.huggingface/token`, `~/.kaggle/kaggle.json`.
- Registry tokens: `~/.bunfig.toml`, `~/.config/.bunfig.toml`,
  `~/.cargo/credentials`, `~/.cargo/credentials.toml`,
  `~/.gem/credentials`, `~/.config/hub`, `~/.config/containers/auth.json`.
- Infra: `~/.terraform.d/credentials.tfrc.json`, `~/.vault-token`,
  `~/.pgpass`.
- Deploy CLIs: `~/.config/configstore/firebase-tools.json`,
  `~/.local/share/com.vercel.cli/auth.json`,
  `~/Library/Application Support/com.vercel.cli/auth.json`.
- Netlify, Wrangler: `~/.netlify/config.json`,
  `~/.config/netlify/config.json`, `~/Library/Preferences/netlify/config.json`,
  `~/.wrangler/config`, `~/.config/.wrangler/config`.
- More deploy CLIs: `~/Library/Preferences/.wrangler/config`,
  `~/.fly/config.yml`, `~/.supabase/access-token`, `~/.config/doctl`,
  `~/Library/Application Support/doctl`.
- Service and agent CLIs: `~/.config/stripe/config.toml`, `~/.config/op`,
  `~/.expo/state.json`, `~/.claude/.credentials.json`, `~/.codex/auth.json`.
- Firefox and Chrome profiles: `~/.mozilla/firefox`,
  `~/Library/Application Support/Firefox`, `~/.config/google-chrome`,
  `~/.config/chromium`.
- More browser profiles: `~/.config/BraveSoftware`,
  `~/.config/microsoft-edge`, `~/Library/Application Support/Google/Chrome`,
  `~/Library/Application Support/Chromium`.
- macOS browser data: `~/Library/Application Support/BraveSoftware`,
  `~/Library/Application Support/Microsoft Edge`, `~/Library/Cookies`.
- SOPS age keys: `~/.config/sops/age`,
  `~/Library/Application Support/sops/age`.
- Other: `~/.config/rclone`, `~/.my.cnf`, `~/.password-store`,
  `~/.sentryclirc`.

**vx's own stores and the repository**

- `~/.cache/vx/stores`, `VX_CACHE_DIR=~/vx-cache`: vx's shared stores, and a cache
  directory outside the workspace, are denied. Read, they would hand a
  task every project's cached outputs.
- `write: ['~/.cache/vx/stores/']`: a grant at or inside one is refused,
  as in `.vx/cache`: a task could plant outputs a later run restores.
  A grant above one (`~/`) stays, the store denied around it.
- `XDG_CACHE_HOME=$PWD/.cache`: stores inside the workspace are a wall
  like `.vx/cache`: a read grant stops at them, a write grant over them is refused.
- `write: ['~/.cache/vx/helpers/']`: refused too. vx runs the programs
  there (Linux) outside the sandbox. Under a grant above it
  (`~/.cache/`, `~/`) the folder stays readable and read-only.
- A write refused in the helpers gets no suggested grant.
- `write: ['../cache/']` through a link to `~/.cache` or `~`: bound at
  the link, it would pass the walls. It is refused when one lies under
  what it binds (a file grant binds its folder).
- Those walls: credential stores, stores, the helpers, the workspace
  and its git dir. Grant the target by its own path (`~/.cache/`).
- A workspace below the git top-level, or in a linked git worktree:
  its git dir lies outside the
  workspace, and `git --git-dir` there would read any project's bytes.
- `write: ['../../.git/x']` reaching that git dir or common dir is
  refused: both are denied and sealed like the workspace's own `.git`.
  A granted worktree `.git` file makes both readable, never writable.
- `../sibling/` in the same git top-level: the top-level's other
  contents, and a worktree's main checkout, are denied around the
  workspace and the task's write grants.
- A dotfiles repository at `~`: the tree holding home stays readable;
  only its git dir is denied.

**The workspace's `.gitignore`**

- A task sees nothing above its project, so not the workspace's
  `.gitignore` or `.git`, and no violation says so.
- A tool that reads its ignore rules there then works on files they
  hide. oxlint 1.83 linted every file `node_modules` links to: 7739
  files in 299 s, not 488 in 7 s.
- oxlint's config `ignorePatterns` did not stop that walk. Give the
  ignores on the command (`oxlint --ignore-pattern node_modules`), or in
  a `.gitignore` in the project.

**`hermetic: true`**

- `hermetic: true` moves the read wall from the workspace root to `/`:
  outside the workspace the task reads only what `allow.read` names.
- `bash`, `setsid`, `strace`, `env`, `socat`, `grep`, `sleep`: vx still
  grants the programs it runs around the command (the task shell and
  vx's observer too), and the libraries they link.
- `/etc/ld.so.cache`: on Linux, the loader's index of those libraries,
  granted too.
- `ldd $(command -v node)`: any other tool is yours to grant, with its
  libraries, so the task cannot lean on the machine unseen.
- `/usr/bin/python3 -> python3.12`: a grant spelled through links is
  there as spelled, each link with its target.
- `.venv/bin/python3 -> /usr/local/bin/python3`: so is a project's own
  link granted, with each hop outside the workspace it passes through.
- `exit 127`: a command the host has but no grant reads exits 127, and
  vx names its host path and the grant.
- `#!/usr/bin/env node`: so does a command whose runtime is hidden, or a
  library that runtime links, in `tsc -b && vite build` too.
- `#!/app/.venv/bin/python3`: so does a script whose own interpreter
  no grant reads, a project's `.venv/bin/pytest` granted alone.
- A program the wall lets through (`env`) is never named as hidden.
- `cat: /etc/hostname: No such file or directory`: on Linux a failed task
  whose output names a host file the wall hides is told the file and the
  grant, `allow: { read: ['/etc/hostname'] }`.
- `ldd: not found`: on Linux `ldd` must be on vx's PATH.
- `runtime: ['/opt/node-22/bin/node -v']`: a grant says what a task may
  read, `inputs.runtime` what moves its key. Declare both for a tool:

```ts
import { defineProject } from '@vzn/vx/config'

export default defineProject({
  tasks: {
    build: {
      exec: {
        command: '/opt/node-22/bin/node build.js',
        sandbox: { hermetic: true, allow: { read: ['.', '/opt/node-22/'], write: ['dist/'] } },
      },
      inputs: { files: ['build.js', 'src/**'], runtime: ['/opt/node-22/bin/node -v'] },
      outputs: { files: ['dist/**'] },
      cache: true,
    },
  },
})
```

**Grant paths**

- `read: ['~/.npmrc']`: in `allow` and `ignore`, `~` and `~/…` are the
  home directory.
- `read: ['~root/x/']` is refused when the config loads, naming the
  entry: vx does not look up another user's home.
- `read: ['$HOME/.npmrc']` is refused too: vx expands no variable, so it
  would name a project folder called `$HOME`. Write `~/.npmrc`.
- `write: ['g\tx']`: a write grant holding a control character (a tab, a
  newline) is refused at load. A reported write spells a tab as a space,
  so it could not be told apart.
- `write: ['../outside/']` through a symlink that leaves the project is
  refused: vx follows no link out of the project.
- `write: ['dist/']` over `dist -> inner/build`, inner a nested project,
  is refused too. `write: ['inner/build/']`, spelled there, is allowed.
- `write: ['gen/']` over `gen -> real`: a link that stays inside binds at
  both spellings, so a write through `gen` lands in `real`.
- `read: ['src/']` over `src -> lib`: on Linux each link is laid as it
  is, so the task reads `src/` as granted.
- A link into a write grant, itself not granted: on Linux a read-only
  view (vx says so before the task runs). Grant the link too to write
  through it.

**Globs in grants**

- `read: ['src/**/*.ts']`: `read` and `write` take patterns.
- `write: ['dist/*.js']` on macOS: the pattern reaches the policy, so it
  matches files created during the run.
- `read: ['gen/*.json']` on Linux: a grant is a mount, so a read pattern
  is expanded when the task starts; a file created later is not covered.
- `read: ['./'], write: ['dist/']` on Linux: each entry beside `dist/` is
  mounted on its own, so a file made there later, or replaced by a rename,
  is not seen.
- `read: ['../**/go.mod']`: a pattern never opens another project, nor one
  nested in this one. Name its path: `read: ['in/go.mod']`.
- To wait for a file of another program, have it write in a folder that is
  there when the task starts (`run/server.port`).
- `read: ['**/*']`: on both platforms `<dir>/**` and `<dir>/**/*` collapse
  to `<dir>`, so this lets a task list its own directory.
- `read: ['src/*']` over the folder `src/sub`: a glob matches exactly what
  it says, so the task sees the folder, not what is inside. On Linux it
  is empty and read-only. Write `src/**` for the contents.
- `write: ['/tmp/pnpm-store-operation-locks-*/**']`: the same for writes,
  so pnpm 12 can open the lock file inside each match.
- `write: ['gen/*']` over an existing `gen/sub`: a write inside `gen/sub`
  is refused, even where the folder is mounted writable.
- A write glob that matches only folders as the task starts is warned
  about once.
- `write: ['.*.tmp/**']`: a `<dir>` that is itself a glob keeps its
  subtree (what is inside each match).
- `read: ['src/*/**']`: what is inside each folder of `src`, never a
  file lying in `src` itself, as inputs read it. A write grant keeps
  such a file, since macOS cannot tell it from a folder.
- `read: ['src/**', '!src/x']` is refused by `vx lock`: a grant
  excludes nothing, so grant only what the task reads.
- `read: ['src/*/']` is `src/*/**`, as in a task glob: what is inside
  each folder of `src`, never the file `src/a.txt`.
- `read: ['cfg/**']` where `cfg` is a file grants nothing: there is
  nothing inside it, and inputs `cfg/**` key nothing either.
- `read: ['pages/\\[id\\].tsx']`: `[id]` is a class, as in a task glob,
  so a Next.js route is granted escaped.
- `read: ['src/[!_]*']`: a negated class works on Linux. The macOS
  sandbox cannot spell one, so there the grant is left out with a
  warning: list what it should match instead.
- `read: ['c{a,b}']` grants `ca` and `cb`, on both platforms; a range,
  `{1..3}`, too.
- `write: ['g/{a,b}.txt']` is two file grants.
- `read: ['c\\{a,b\\}']` grants a name that holds a brace.
- `read: ['opt/*.json']` matching nothing is ordinary (an optional file, a
  cache not yet filled) and is not reported.
- `read: ['gen/x/*.json']` before `gen/x` exists matches nothing the same
  way.
- `write: ['/dev/shm/']`, `read: ['/dev/nvidia*']`: opens the machine's
  own path. On Linux a task has a `/dev` of its own, with the usual devices.
- A read grant of a device can also write to it.

**Linux glob limits**

- `write: ['app/\\[id\\]/']`: a folder whose name holds a bracket, `*` or
  `?` is granted by that name. One with a bracket is made when missing.
- `read: ['a\\*b.txt']`: a read path whose name holds `*` or `?` cannot
  be granted alone (its siblings would be too). vx leaves it out, says so
  once, and a read of it is refused and reported.
- `read: ['a\\\\b']`: a grant of either kind holding a backslash is left
  out the same way: the runtime cannot resolve such a path.
- `write: ['dist/*.js']`, `['*.js']`, `['dist/**/*.js']`: a write glob's
  directory in the task's own directory is bound writable, made first
  when missing.
- `write: ['*.js']` at the project root: a read or write there that no
  grant covers is a violation, as beside a widened file grant (below).
- A write glob's directory elsewhere that no read grant shows is not
  bound.
- `write: ['*.log']` in a root project, or a glob outside the workspace:
  binding would expose `.git`, a nested project or the read-only host.
  Matching nothing at the start, it mounts nothing.
- There the task's first write fails with `Read-only file system`. vx
  reports that grant before the task runs, once, and names the directory
  to grant instead (`allow: { write: ['gen/'] }`).
- A write glob under no mount inside the workspace lands in the
  sandbox's own scratch: the task may create, write and remove matches
  there, and nothing outlives the task.
- So scratch suits a tool's temp directory, not an output: a file the
  task leaves there is reported and fails the task.

**A write grant's shape**

- `write: ['dist/vx']`: a file. vx makes the folder it is in when that is
  missing (a mount needs something to bind), never the file.
- `write: ['coverage/']` or `write: ['dist/**']`: a directory, made first
  when missing. `dist/.` names one too, as `dist/` does.
- `write: ['dist/', 'dist/types/']`: the same as `dist/` alone, as is a file
  or a pattern (`dist/*`) granted in it. The task makes `dist/types` itself.
- `write: ['coverage']` works as well when the task makes the directory
  itself (`mkdir coverage`).
- `write: ['../../out/web']`: name the folder in the outputs too
  (`workspaceFiles: ['out/web/**']`), or all of `out` opens to the task.
- `write: ['~/.config/tool/state.json']`: a file's folder is made when it
  is missing, in the project and outside it. The file is the task's to write.
- `outputs: { files: ['dist'] }`: the command starts without `dist`, as it
  does outside the sandbox, so `cp -r public dist` fills `dist` itself.
- `outputs: { files: ['dist/**'] }` names what is in `dist`: the empty
  folder is there when the command starts.
- The same goes for one deeper in the project (`build/site`) or named in
  `outputs.workspaceFiles` (`out/web`). Beside `read: ['./']` it may still
  be there, empty, when the command starts.
- A folder vx made and the task left untouched is no output: a build that
  writes nothing fails, as outside the sandbox.
- A refused `touch` of a file the task can read changes nothing. On
  Linux a failed task gets a note naming it in its own project; a tool
  that swallows it passes.
- A write under a folder missing on this machine is no refusal: it
  fails with no sandbox too. A test that opens `missing-dir/file` to see
  it fail passes, unless the task also tried to make that folder.
- `write: ['out.txt']` at a single-package workspace's root: refused if
  its bind would make `.git`, `.vx/cache`, the cache directory or a
  nested project writable.
- `write: ['../../gen']` in a package, before `gen` exists: refused the
  same way. A folder's grant ends in a slash.
- `write: ['../.git/hooks/']`: a grant inside `.git`, `.vx/cache` or the
  cache directory is refused too; a hook planted there runs unsandboxed.
- `write: ['dist/']` at that root stands: a directory grant is judged as
  the directory, made first when missing.
- A file a tool names anew each run gets a `fix:` grant the next run
  misses: grant its folder, or `ignore: { write: ['*.bun-build'] }`.
- No write grant for a `mkdir` of the task's cwd: it exists in the
  sandbox (pytest makes it with `exist_ok`).
- `read: ['/']`, or `write: ['~/']` over a checkout in home: a grant at
  or above the workspace still runs the task in its own folder.
- Such a read shows the workspace around its walls. Such a write makes
  nothing in the workspace writable, and a write refused there gets its
  `fix:` line.

**A write grant reads wider**

- `write: ['tsconfig.tsbuildinfo']`: a write path is readable too.
- `write: ['out.txt']` at the project root on Linux: the grant binds the
  whole root, readable and writable. Atomic writers rename onto the
  target, and bwrap cannot rename onto a file mount.
- Such a read or write succeeds, so vx reports it as a violation: an
  open, hard link or move of a file there at the start that no grant
  covers.
- The same for a `readlink` of a link there (git hashes a link by its
  target), the directory's listing, and a write, removal or move of
  what was there.
- A new file or directory the task leaves there is reported too. The
  declared file, and what the task made and then moved or removed, stay
  its own.
- `stat` of a sibling (its size, times or presence) is not seen.
- A write that landed fails the task with no retry: a retry would meet
  the file it left, as macOS never would.
- `write: ['out/result.txt']`: put declared outputs in a subdirectory,
  and the rest stays denied outright.
- On macOS paths are matched, not mounted, so a file grant stays exact.

**Network**

- `network: ['example.com', '*.example.com', 'example.com:443', 'localhost']`:
  a network entry is a host pattern, with or without a port.
- `network: ['https://example.com']` is refused by `vx lock`, naming the
  task and entry. So are a bad port, and `*` or `*.com` (too broad).
- `network: ['api:3000', 'nexus']`: a name of one word is a host too, as
  in Docker Compose. An IPv6 address is written in brackets
  (`'[2001:db8::1]:443'`).
- `deny: { network: ['*'] }` denies every host; `['*:22']` denies port
  22 on every host. Only `deny.network` takes a bare `*`.
- `network: ['registry.npmjs.org']` in one task: each task reaches only
  the hosts its own list names. A task that lists none reaches none,
  even when another task lists some.
- `network: true` reaches the union of the run's lists: nothing in a run
  with no list.
- One proxy per run filters by the union of every task's list; vx puts
  a proxy of the task's own in front, so the task's list is checked
  first.
- `deny: { network: ['evil.test'] }` is the task's own, checked before
  its allowlist.
- A refused request is a violation on both platforms,
  `deny network-outbound <host>:<port> (<reason>)`, and fails the task
  even when the task survived it.
- A client that skips the proxy and dials an address itself (socat, a
  raw socket) gets `Network is unreachable`: no grant lifts it.
- A task resolves no names: a client that looks the host up itself,
  instead of going through the proxy in `HTTPS_PROXY`, fails, granted or
  not. vx reads no tool's error, so no note says so.
- `env: { define: { NODE_USE_ENV_PROXY: '1' } }`: Node's own `fetch`,
  `http` and `https` are such clients. This makes them use the proxy
  (Node 22.21, 24.5 and later).
- On a machine behind an HTTP proxy, a granted host is reached through it:
  the one in `HTTPS_PROXY`, `HTTP_PROXY` or `ALL_PROXY`, less `NO_PROXY`.
  A SOCKS proxy is not used, and vx says so once.
- `env: { define: { NO_PROXY: '*', no_proxy: '*' } }`: the task's own
  proxy variable wins, for a test that mocks HTTPS. It opens nothing: a
  real request then finds no network.
- `env: { define: { JAVA_TOOL_OPTIONS: '' } }` starts Java without the
  sandbox's proxy agent, which a small runtime made by `jlink` cannot
  load. Java then reaches no host.
- A host `deny.network` holds gets no `allow.network` entry in the
  `fix:` line: no allow lifts it.
- `ignore: { network: ['example.com:443'] }` silences one refusal,
  matched as the proxy matches: case-blind, a trailing dot dropped
  (`EXAMPLE.Com.` matches). `'example.com'` is every port of it.
- A granted host the machine itself points at an address of its own
  (`/etc/hosts`) is refused until that address is granted too. The `fix:`
  line names it.

**A server on this machine**

- `network: ['localhost:4173']` (or `127.0.0.1:4173`): a sandboxed
  client of a server another task runs (an e2e against `vite preview`)
  grants its port.
- On Linux the task has a network of its own, and vx relays that port
  alone into it. On macOS the profile allows that port alone.
- The relay is a unix socket, so on Linux a granted port opens unix sockets
  too, docker.sock included: see "Unix sockets" below.
- On Linux a port below 1024 (`localhost:80`) is refused: the relay's
  listener in the task's network cannot bind it. Serve on 1024 or above.
- Nothing listens on a granted port until the server does, so a client
  that waits for its server waits right.
- Ports 3128 and 1080 are the sandbox's own on Linux: a server in the task
  cannot listen there.
- A service that picks its port while the task runs (a container's random
  port) cannot be granted: give it a fixed port.
- `network: ['localhost']` reaches no port: a client dials loopback
  directly, never through the proxy that serves the rest of the list.
  Nothing else on loopback is reachable.
- Through the proxy too, a loopback host (`localhost`, `127.0.0.1`,
  `::1`, `0.0.0.0`) passes only an entry that names its port.
- Any other is refused `(a loopback host is reached only on a port the
list names)`, and the `fix:` line names `localhost:<port>`.
- `localBinding: [4173]`: a sandboxed task lists the port it listens on,
  so it is reachable from outside its own sandbox.

**Unix sockets**

- `unixSockets: true` lifts the `socket(AF_UNIX)` block for that task only,
  never for the run's others.
- So does, on Linux, a port in `network: ['localhost:5432']` or
  `localBinding: [4173]`: each is bridged through a unix socket.
- On Linux no violation names the block: the client fails with its own
  error (`Operation not permitted`), and vx reads none of it.
- On Linux any grant opens every unix socket, docker.sock included,
  which is root on the host: a list is no narrower than `true` there.
- `unixSockets: ['~/.docker/run/docker.sock']`: a socket named there is
  there, its folder still hidden. With `true`, a hidden one needs a read grant.
- On Linux only `unixSockets` lets a 32-bit program run. Without it the
  first system call ends the program with `Bad system call`.

**Ignoring a report**

- `ignore: { read: ['~/.cache/probe'] }`: patterns per class a refusal
  is reported in: `read`, `write`, `systemInfo`, `network`, `machLookup`.
- `ignore: { read: ['probe/'] }`: a folder's name covers what is in it, as
  in a grant. An entry that starts with `!` is refused.
- `ignore: { operations: ['iokit-open*'] }`: a refusal no grant covers,
  by the operation the report names, with or without what it was on.
- `ignore: { env: [] }` is refused: any other class name is.
- An ignored touch is still refused; only the report leaves it out.
- On Linux a file grant (`write: ['.cache']`) opens its folder. A file read
  or changed there was not refused, so vx names it although it is ignored:
  grant a folder instead, and the file is hidden.

**Dependencies**

- Nothing comes from `cache`: `inputs` says what invalidates a task,
  `sandbox.allow` what it may touch. A declaration for caching never
  widens the sandbox.
- `node_modules`: the one grant vx makes for you. It covers each
  workspace package linked there (at its real path), and in turn each
  such package's own `node_modules`.
- `node_modules -> /mnt/store/node_modules`: one linked out of the
  workspace is granted at its target and, on Linux, laid as that link,
  so its `.bin` stays on PATH.
- A project never names a sibling to import what its `package.json`
  already depends on.
- A link back to the task's own project, or a directory holding it, is
  not followed: it would grant the whole project past its `allow.read`.
- `cache: true` plus `dependsOn: ['ui#build']`: a cached task gets a
  linked workspace package only when some task of it is folded into its
  key (as `inputs.tasks` selects it; groups pass everything through).
- Every other link inside the workspace root is withheld. A read through
  one fails the task, with one line naming the package and the edge that
  would key it.
- An edge `inputs.tasks` leaves out (`dependsOn: ['^build']`, or a group
  over it, with `tasks: []`) is named as the dependency to count there.
- `cache` only narrows this grant: a task without it keeps it whole, and
  your own `allow` grants never depend on it.
- An edge to `ui#build` (inputs `src/**`) grants all of `ui`, but its
  key holds only `src/**`: an edit to `ui/package.json` replayed the old build.
- On Linux such a read is a run warning naming the file and the task
  whose `inputs.files` would hold it. The run still passes;
  `exec.sandbox.ignore.read` takes back a file you need unkeyed.
- Not its git-ignored files that no task declares in its outputs: no
  key holds them, and no hit lays them.
- `ui#build` with `outputs: { files: [] }` writing `dist/`: after a
  branch switch `dist/` held the other branch's build, and a dependant
  read it.
- So is a file beside a narrower output glob: `dist/types.d.ts` under
  `outputs: { files: ['dist/*.js'] }`.
- So is what a dependency's write grant left in a folder no key or
  output claims, its own project's ignored files included.
- A glob claiming part of that folder keys only what it matches:
  `node_modules/.gen/*.d.ts` leaves `client.js` beside it unkeyed, as
  does a `!` entry that takes a file back.
- A client generated into the root's `node_modules/.gen/`, or into this
  project's `gen/`, was the other branch's after a switch.
- On Linux such a read is a run warning naming the files and the tasks
  that may write them: declare them in that task's outputs. The run
  still passes, since a task may keep its own cache undeclared.
- A cache such as Python's `__pycache__` is no finding: the reader lists
  it in `exec.sandbox.ignore.read` (`'../lib/**/__pycache__/**'`).
- Nor a read under the reader's own write grant in such a folder: two
  tasks keeping a tool cache in `node_modules/.cache/tool/` each read
  their own file there.
- The same for a dependency's project your own `allow.read` grants
  (`read: ['../core']`).

**Reading a dependency's outputs**

- `dependsOn: ['tools#node']`: a sandboxed task may read the declared
  `outputs` of every task its key folds (as `inputs.tasks` selects
  them), in any project, `hermetic` or not.
- Only its own dependencies, a group's members included: not past
  another task with a command.
- In `test → gen → build` the key holds `build`'s, yet `test` reads
  `build`'s outputs only with a read grant, or a `dependsOn` edge to it.
- `../tools/out/bin/node`: so one project serves a tool to the rest. The
  key moves with every file that made it, so the read replays nothing
  stale.
- `gen/notes.txt` beside `gen/**/*.js`: the dependency's sources, and
  any file under its outputs that no glob takes (or a `!` entry takes
  back), stay hidden.
- `out/**`: a directory every file of which is an output is granted
  whole. Elsewhere each output file is granted alone, and a read of a
  file beside them is refused and reported.
- On Linux a link to an output of the same task is there
  (`libx.so.1 -> libx.so.1.2`, `dist/latest -> v2`). A link to a folder
  opens only the outputs in it.
- Any other link is granted only inside a directory granted whole:
  alone it would grant its target.
- On macOS a grant of about 300 files one by one is refused before the task
  runs, naming the dependency: declare the files beside the outputs as
  outputs too, or move them out. Linux has no such limit.

**A missing write grant fails the task**

- `echo x > notes.txt` with no write grant: macOS refuses and reports
  it. On Linux the write meets a read-only bind or mask; both read
  `Read-only file system`.
- The mask is the empty directory laid over what is hidden: the
  workspace root around a project, or a single-package workspace's root.
- `read: ['.']` with `write: ['dist/']`: the project root is masked too,
  and its children are bound one by one around the write grant.
- `cmd 2>/dev/null; exit 0`: a write no grant binds is reported and
  fails the task, even when the command swallowed the error.
- Where vx falls back to strace, an `openat2`'s flags are unseen. On a
  path the task may read it is taken as a read: a swallowed write passes,
  having written nothing.
- On a path it may not read, that `openat2` is reported as an open, and
  its fix is a read grant.
- `prettier --cache` with no write grant passes with its cache off: it
  checks that `node_modules` is writable, which writes nothing and is no
  violation, then keeps its cache in the sandbox's temp folder.
- To keep prettier's cache, name the file and grant its folder:
  `prettier --cache --cache-location node_modules/.cache/prettier/.prettier-cache`
  with `write: ['node_modules/.cache/prettier/']`.
- `mkdir ~/.cache` refused: a write outside the project is named on a
  failed task, never counted, with a grant per write (`'~/.cache/'`,
  never home itself).
- The remedy is to declare it: `allow: { write: ['dist/'] }`.

**Removing your own output directory**

- `rm -rf dist && vite build` with `write: ['dist/']` and
  `outputs: { files: ['dist'] }` (or `dist/**`) works on Linux too, in the
  workspace's root project as well.
- How: a directory grant the outputs claim whole (`dist` or `dist/**`, no
  `!dist/…`) is copied into `.vx/tmp/` as hard links (no bytes copied)
  and mounted as the folder that holds it.
- A folder deeper in the project or at the root works the same way:
  `build/client/`, `../../out/web/`.
- After the task, that copy replaces the host's. The host's directory is
  untouched meanwhile, so a concurrent task still reads it and a killed
  run loses nothing.
- A file grant beside it (`write: ['dist/', '*.tsbuildinfo']`) mounts the
  task's directory itself, and the task may remove `dist` there too.
- `write: ['.']`, or no output claiming the whole directory: mounted in
  place.
- There, remove the contents instead (`rm -rf src/generated/*`), or grant
  the folder above. A failed task names both.

**Each grant is a mount (Linux)**

- `rename('tmp/a.js', 'dist/a.js')` with `write: ['tmp/', 'dist/']`: the
  two are separate mounts, so the call fails with `EXDEV`, a hard link
  too. `mv` copies instead and works.
- Grant the folder above both, or write the temporary file in `dist/`.
- `tar --one-file-system`, `find -xdev`, `du -x`: they stop at each mount
  and skip what lies there. Leave the flag out in a sandboxed task.

**vx as root (Linux)**

- `chown`ed files, a checkout owned by another user: the sandbox gives root
  no rights over other users' files. `chown` the checkout to the user vx
  runs as.
- A granted file private to another user is a violation.
- `tar x` as root sets each file's owner, which the sandbox refuses: use
  `tar x --no-same-owner`.
- The machine's own settings (`/proc/sys`) stay read-only.

**`bun pm pack` and archives**

- `write: ['.']` for `bun pm pack`: it reads the project whole and writes
  the tarball into it, so the grant is the project itself.

```ts
pack: {
  exec: { command: 'bun pm pack', sandbox: { allow: { read: ['.', '~/.bun'], write: ['.'] } } },
  cache: true,
  inputs: { files: ['src/**', 'package.json', 'CHANGELOG.md'] },
  outputs: { files: ['*.tgz'] },
}
```

- `write: ['x-1.0.0.tgz']`: not the tarball's name. vx makes an empty
  file for a literal grant, and the pack packs it (`package/x-1.0.0.tgz`,
  0 bytes) under a green run.
- The same for any tool that archives or copies its directory. So for a
  task that may list its project (`read: ['.']`, `./**` or above), the
  `fix:` names `'.'` for a top-level file, never the file.
- `bun pm pack --destination dist` with `write: ['dist/']` and
  `outputs: { files: ['dist/*.tgz'] }`: keeps the sources read-only,
  which `'.'` does not.
- `write: ['dist/vx', '~/.bun/install/cache/', '.*.tmp/**']` for
  `bun build --compile --target=bun-linux-arm64`: a target Bun lacks is
  fetched from npm into `<cwd>/.<hash>-00000000.tmp/`, then cached.

**The boundary is the workspace root**

- `../ui/src/index.ts`: a task may not leave its own project, so every
  sibling project and root file is denied.
- Being stopped at that wall is the sandbox working: only denials inside
  the project are reported, as those are the reads that make a key wrong.
- `~/.bun/install/cache` refused: a write past the wall is named beside a
  failed task, never counted, with the directory to grant (a tool rarely
  says where it tried).
- The grant is spelled from the project inside the workspace; under the
  host's temp directory, `$TMPDIR`, the task's own is named instead.
- A refused write names the folder written, in a home kept under the
  host's temp directory too.
- A tool that writes a new subfolder each run: grant the folder above.
- A refused write in a project nested in the task's own gets no grant:
  its folder is walled. A task of that project writes there, or the
  command writes in this project or under `$TMPDIR`.
- A refused write to a dependency's declared outputs gets no grant: that
  task writes them. Run it, without `--exclude-dependencies`, or keep the
  task from rebuilding it.
- If they are the task's own files (`ctest` writing `build/Testing/` under
  CMake's `build/**`), take them out of that task's outputs with a `!`
  entry and grant them here, or write elsewhere.
- A refused read of the task's own output the clean took (`tsc`'s old
  build info) is not named for `inputs`, nor as a read its write grant gives.
- Nor is the folder an output glob names (`dist` of `dist/**`).
- A refused write to another task's declared output gets no grant
  either, in its own project or outside it (`dist/packages/<name>/` at
  the root): a note names the output and its task.
- A folder grant that would reach one narrows to the file written on
  macOS. On Linux a file grant binds its folder, so the note grants none
  there and says why.
- A task writes only its own outputs: give it a path of its own, or, if
  it redoes that task's work, a `dependsOn` edge to it so it runs first.
- One it depends on already, through a task between or one its
  `inputs.tasks` leaves out, is named without that edge.
- A dependency the sandbox withholds is named beside a refused read
  under it, not beside a refused write there.
- The fix line and notes name grants only, never an `inputs` entry:
  access is not inputs. Each input needs a read grant; keying is yours.
- A refused read of another task's declared output, or a cached task's
  hidden one, also gets a note naming the `dependsOn` edge that keys it.
- A granted read of another task's declared output, with no `dependsOn`
  path to that task, is a run warning naming that edge (Linux).
- So is a miss there: a `test` run before `build` wrote `dist/`.
- So is a cached task's read of a dependency's declared output its key
  folds none of (`inputs.tasks` leaves it out), naming the task to count.
- `read: ['../../tsconfig.base.json']`: a read the wall hid of a path the
  host has is named with the grant, as the tool said only "not found".
- On Linux a folder above a grant lists only that grant. A failed task
  that listed one is told the folder and what it hid (`go test` with
  `replace … => ../` saw no Go file there).
- On macOS the workspace root itself lists only for a grant of every file
  in it, `../../*`.
- Any open of a folder but an `O_PATH` one counts as listing it,
  `O_DIRECTORY` or not (Go's `os.Open`, so esbuild, asks none).
- The grant named is the deepest folder's, never the workspace root's:
  that reads every project. A folder in the cwd is named beside the
  cwd's own note.
- A tool that only lstats a hidden file (vite's tsconfig lookup) is
  named too, as a read would be.
- Inputs must lie in the read grants, outputs in the write grants. A
  sandboxed task, cached or not, that breaks this is refused before it
  runs, and the line names the grant to add.
- So `inputs: ['src/**', 'cfg.json']` beside `read: ['src/']` is
  refused, and so is `outputs: ['dist/**']` with no `write: ['dist/']`.
- A write grant covers an output at or under it, also through a link
  (`write: ['build/']` covers `dist/**` over `dist -> build`).
- Why: oxlint without its config passes on defaults, and a build missing
  a root `tsconfig.base.json` emits other code, saved under a key that
  says it saw the file.
- A grant is access, never an input: the check adds none, keys nothing.
- A hidden workspace file the key does not hold fails nothing; a task
  that passes gets a warning naming it, cached or not (Prettier missing a
  root `.prettierrc` checks on its defaults).
- A workspace folder hidden whole is named the same way (a docs build
  globbing `../../packages/*/README.md` found it missing).
- Never `.git` data or a credential file, nor a link to one.
- Read through a link, it names the link (`libx.so.1`, not
  `libx.so.1.2`): a grant of the target alone leaves the link hidden.
- So does one that listed a folder of its project the sandbox showed in
  part, hiding its inputs (Linux): `go build ./...` with only `go.mod`
  granted built nothing and passed.
- That one is said for an uncached task with `inputs` too.
- That warning shows in a run of many tasks too, counted in the footer.
- To reach a workspace path outside the project (a shared fixture),
  declare it. A path outside the workspace is not walled (see Baseline).

**git in a sandboxed task**

- `read: ['.', '../../.git']` from a project two levels down: git reads
  the repository only when granted. `.git` is a wall, so `read: ['.']` in
  a root project leaves it out too.
- A project in a submodule grants the repository its `.git` file names:
  `read: ['.', '../../.git/modules/packages/sub']`.
- In a linked git worktree `.git` is a file naming a git dir outside
  the workspace: `read: ['.', '../../.git']` grants it and the
  repository's, read only.
- As in the main checkout, git then reads every project's committed
  bytes; the main checkout's files stay hidden.
- A workspace in a folder of the repository grants the `.git` at the
  worktree's top the same way: `read: ['.', '../../../.git']`.
- On Linux a task whose grants name a `.git` gets
  `GIT_DISCOVERY_ACROSS_FILESYSTEM=1` (a value the task sets wins), as
  each sandbox mount stops git's discovery.
- `git rev-parse`, `git log` then answer as outside. `git status` calls a
  file the task may not read deleted, so `git describe --dirty` says
  dirty on a clean tree, and the pass's warning names those files.
- A refused write to git's data (`.git/index.lock`, which `git status`
  writes to refresh its index) gets no grant in a failed task's note:
  the repository stays read-only in every task.
- It is no violation either, at a root project too: `go build` stamping
  its build with `git status` passes.
- `read: ['../..', '../../.git']`: a version stamp needs the whole
  workspace readable.
- `inputs: { workspaceRuntime: ['git describe --always --dirty'] }`: git's
  `HEAD` is in no key, so such a task is uncached or keys it like this.
- `fatal: not a git repository`: no violation names it. Each sandbox
  mount stops git's discovery before it looks for `.git`, and vx reads
  none of git's words. Grant the `.git` as above.

**Violations fail the task**

- An undeclared read, or a refused write, fails the task, and a failed
  task is never cached.
- On Linux a denied read is reported by vx's own observer (Linux 5.5),
  or by `strace` where it is on PATH and may attach.
- Elsewhere the read is still denied, the task fails only if the command
  does, and the run says once that reads go unreported.
- `.bashrc`, `.zshrc`, `.gitconfig`, `.mcp.json`, `.vscode/`, `.idea/`,
  `.git/hooks`, `.git/config` at the workspace root: inside a write grant
  these stay read-only, ignored by git or not.
- The files also up to three levels below it, the folders up to two (not in
  `packages/app/`).
- One of these the task makes there fails it (Linux), outside
  `node_modules`, with no retry: the sandbox keeps read-only only what
  exists, so a retry would meet the file it made read-only.
- Started in a project's folder, vx stands in the workspace root while
  a run with a sandboxed task lasts, so these are judged from there and
  no stub of them appears in that folder while a task runs.
- A failed task that tried to write one gets a note naming it (Linux): no
  grant makes it writable, so the task writes it elsewhere.

**Paths vx cannot sandbox**

- `~/[old]/repo`, `~/w*s/repo`: a project under a path holding `[`, `]`,
  `*` or `?` is refused for a sandboxed task: the runtime reads it as a
  pattern. Rename the directory or drop `exec.sandbox`.
- On Linux, a project under a directory holding a backslash: refused,
  as the runtime cannot mount it.
- A project under a directory holding a line break: refused on every
  platform, since a refused touch is reported one line per record.
- `/dev/shm/ws`: on Linux a project under `/dev` is refused (the sandbox
  mounts a fresh `/dev`), and `vx info` calls the sandbox unavailable.
- `TMPDIR=/dev/shm`: a sandboxed task is refused, as it could not reach
  vx's sockets there, and `vx info` calls the sandbox unavailable. A cache
  directory there is fine, and out of the task's sight.
- A user with no home directory (no `HOME`, no passwd entry, as a
  container's arbitrary uid runs): the sandbox is unavailable, so a
  sandboxed task fails by name. Set `HOME`.

**Nesting**

- macOS cannot nest: `sandbox_apply` is refused in a sandboxed process,
  so a task that itself sandboxes something cannot be sandboxed there.
- `weakerWhenNested: true`: on Linux where a fresh `/proc` cannot be
  mounted (an unprivileged container, an agent's sandbox around vx), set
  it on every sandboxed task. The task sees the host's `/proc`.
- A task under vx's own sandbox cannot start a sandbox: it refuses
  nested user namespaces.

</div>
</details>

## Group tasks (no `exec`)

A task is one of three kinds:

| Has                     | Kind       | Runs             | `--affected` when                                           |
| ----------------------- | ---------- | ---------------- | ----------------------------------------------------------- |
| `exec`                  | task       | its command      | an input changed; with no `inputs`, its project is affected |
| `inputs`, no `exec`     | no-op task | nothing          | an input changed                                            |
| neither (a `dependsOn`) | group      | its dependencies | only through its dependencies                               |

Each kind is also affected when its own definition changes, or a task it
depends on is affected. A task with no `exec` and a `dependsOn` is a
group: running it runs its dependencies, and nothing else.

```ts
// `vx run ci`  →  runs format-check + lint + test in the cwd project
ci: {
  description: 'format-check + lint + test (CI gate)',
  dependsOn: ['format-check', 'lint', 'test'],
}
```

| Write                                | Means                                      |
| ------------------------------------ | ------------------------------------------ |
| `dependsOn: ['lint', 'test']`        | runs `lint` and `test`                     |
| `dependsOn: ['^build']`              | runs `build` in every workspace dependency |
| `dependsOn: []`                      | runs nothing; exists to be named           |
| `inputs: { files: ['fixtures/**'] }` | a no-op task: a key for dependants         |

<details class="vx-deeper" data-level="3">
<summary><span class="vx-deeper-badge vx-deeper-details">Details</span> <span class="vx-deeper-title">Every rule</span></summary>
<div class="vx-deeper-body">

**Plain groups.**

- A group spawns nothing, reads and writes no files, and reads and writes
  no cache.
- `dependsOn: []`: an explicit no-op group. A dependant's `^build` or
  `vx run build --all` names it, and it runs nothing.
- `dependsOn: ['^build']` as `install`: `vx run install --all` fans out to
  `build` in every workspace dependency.

  ```ts
  install: {
    description: 'build everything in workspace dependency order',
    dependsOn: ['^build'],
  }
  ```

- A project with no `build` gets a no-op task (see
  [`TaskConfig`](#taskconfig)). A bare `vx run build` does not select it.

**No-op tasks.**

- `fixtures: { inputs: { files: ['fixtures/**'] } }`: a task with
  `inputs` and no `exec` is a key. Nothing runs for it.
- Its `inputs` must list something: `inputs: { files: [] }` with no `exec`
  is refused, in the types and at load.
- It never shows as a run row.
- A task that depends on a no-op task folds its key, so an edit to those
  inputs re-runs the dependant, and `--affected` reaches it.
- A no-op task needs no `dependsOn`. It spawns nothing, writes no cache
  entry, and the run summary does not count it.
- `@vzn/vx-migrate` writes no-op tasks for the shared input sets of a
  repo it converts.

  ```ts
  // `test` re-runs when a file under fixtures/ changes; nothing spawns for it
  fixtures: { inputs: { files: ['fixtures/**'] } },
  test: { exec: { command: 'bun test' }, dependsOn: ['fixtures'], cache: true /* … */ },
  ```

**In a run.**

- `vx run ci --exclude-dependencies` keeps the group's edges: it runs
  `ci`'s members without their own dependencies.
- `--exclude-dependencies=lint.oxfmt` drops a member it names, like any
  edge.
- "3 tasks, 2 cached": the run summary counts no group, so "3 of 4
  cached" never counts one that ran nothing.
- A group is not recorded in the `runs` table, so runtime queries do not
  see it.
- A group renders no framed block in the live output.
- A group still gives a stable hash to a dependant whose `inputs.tasks`
  includes it, so any change beneath the group cascades.
- That hash is rolled up from the group's upstream outcomes: sorted,
  joined, hashed.

**Refused by the loader.**

- `lint: {}`: no `exec`, no `dependsOn` and no `inputs` is a literal
  no-op.
- `ci: { dependsOn: ['lint'], cache: true }`: a group takes no `cache`,
  since it writes nothing.

</div>
</details>

## Workspace config (`.vx/workspace.ts`)

The one file that marks the workspace root. It holds the settings every run uses, the plugins and the pipelines.

```ts
import { defineWorkspace } from '@vzn/vx/config'

export default defineWorkspace({
  baseBranch: 'main',
  run: { concurrency: 8, timeout: '10m' },
  cache: { policy: 'local:rw,remote:r' },
  plugins: [],
})
```

| Write                                  | Means                               |
| -------------------------------------- | ----------------------------------- |
| `run: { timeout: '10m' }` in this file | a time limit for every task         |
| `VX_RUN_TIMEOUT=5m` in the shell       | the same, and it beats this file    |
| `vx run --timeout 2m`                  | the same, and it beats the variable |
| `exec: { timeout: '1m' }` on a task    | beats all three, for that task      |

Default: every setting has a built-in value, and no plugin runs.

<details class="vx-deeper" data-level="3">
<summary><span class="vx-deeper-badge vx-deeper-details">Details</span> <span class="vx-deeper-title">Every rule</span></summary>
<div class="vx-deeper-body">

- `.vx/workspace.mts`: also `.js`, `.mjs`, `.cts` and `.cjs`. The directory that holds `.vx` is the workspace root.
- `.vx/projects.lock` is the lock. `.vx/cache` holds this machine's state: the cache and the workspace id.
- `.vx/tmp` is where a restore stages files.
- `.vx/.gitignore` says `/cache` and `/tmp`: git ignores only those two.
- `VX_RUN_TIMEOUT=5m vx run --timeout 2m` runs with `2m`. A variable its flag beats is not read, so a bad value there is not refused.
- `exec.timeout`, `exec.retries` and `inputs.stability` on a task beat the flag, the variable and this file.
- `VX_INPUTS_STABILITY_STRATEGY=mutable` is the one exception: the input-stability variables override every task for the run.
- `'500ms'`, `'30s'`, `'10m'`, `'2h'`, `'30d'`: a duration carries its unit. A bare `30000` is refused, naming the forms with units.
- `'10GB'`: a size carries its unit too.
- `VX_DEBUG_TIMING=1`: `debug.*`, `config.workerTimeout` and `run.outputLogs` are read before this file loads, so they have a variable (and a flag) only.
- `outputs: { clean: false }`: only `outputs.clean` and `inputs.stability.strategy` reach a cache key. They key a task as if it declared the value it runs under.
- `vx info` lists every setting a variable, this file or a plugin set, and where it came from.

</div>
</details>

<details class="vx-deeper" data-level="3">
<summary><span class="vx-deeper-badge vx-deeper-details">Details</span> <span class="vx-deeper-title">Every setting in one file</span></summary>
<div class="vx-deeper-body">

```ts
import { defineWorkspace } from '@vzn/vx/config'
import { otel } from '@vzn/vx-otel'

export default defineWorkspace({
  baseBranch: 'main',
  run: {
    concurrency: 8,
    timeout: '10m',
    schedule: 'most-work',
    failFast: false,
    killGrace: '10s',
    pluginTimeout: '3s',
    logs: { captureHead: '8MiB', captureTail: '8MiB', failedHead: '8KiB', failedTail: '56KiB' },
    secrets: { minLength: 8 },
    rules: {
      exclusiveOutputs: true,
      dependencies: [{ from: 'tag:lib', deny: ['tag:app'] }],
    },
  },
  cache: {
    dir: 'build/.vx-cache',
    download: 'all',
    policy: 'local:rw,remote:r',
    upload: { failures: 'ci' },
    store: { embeddings: '32KiB', decompress: true },
    concurrency: { download: 64, upload: 64, restore: 16 },
  },
  inputs: { stability: { strategy: 'immutable', severity: 'error' } },
  outputs: { clean: true },
  lock: { reviewFiles: true },
  watch: { poll: false, debounce: '150ms', pollInterval: '250ms' },
  history: { retention: '60d' },
  plugins: [otel()],
})
```

</div>
</details>

### Settings

Each setting has one path, and its variable and flag come from it: `run.timeout` is `VX_RUN_TIMEOUT` and `vx run --timeout`.

The settings come in groups:

| Group                    | Type                                                       | Default             | What it holds                                                                                                       |
| ------------------------ | ---------------------------------------------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `run`                    | `RunSettings`                                              | `{}`                | How tasks run: how many at once, time limits, retries, logs, secrets and graph rules (`{ concurrency: 4 }`).        |
| `run.logs`               | `RunLogs`                                                  | `{}`                | How much of each task's output vx keeps, for the cache and for failures (`{ failedTail: '1MiB' }`).                 |
| `run.secrets`            | `{ minLength?: number }`                                   | `{}`                | How vx hides secret values in output: `{ minLength: 8 }`.                                                           |
| `run.rules`              | `WorkspaceRules`                                           | `{}`: every rule on | Checks `vx lock` runs on the task graph; each is on unless set to `false` (`{ exclusiveOutputs: false }`).          |
| `run.rules.dependencies` | `DependencyRule[]`                                         | `[]`                | Which projects may depend on which: `[{ from: 'tag:lib', deny: ['tag:app'] }]` stops a library using an app. Below. |
| `cache.concurrency`      | `{ download?: number; upload?: number; restore?: number }` | `{}`                | How many cache transfers run at once: `{ upload: 4 }`.                                                              |
| `cache.store`            | `{ embeddings?: false \| string; decompress?: boolean }`   | `{}`                | How the local cache keeps entries on disk: `{ decompress: true }`.                                                  |
| `cache.upload`           | `{ failures?: 'ci' \| 'local' \| 'always' }`               | `{}`                | What the remote cache keeps beyond hits: `{ failures: 'always' }`.                                                  |
| `history`                | `HistorySettings`                                          | `{}`                | How long vx keeps run history: `{ retention: '30d' }`.                                                              |
| `lock`                   | `LockSettings`                                             | `{}`                | What `vx lock` writes beside the lock: `{ reviewFiles: false }`.                                                    |
| `plugins`                | `Plugin[]`                                                 | `[]`                | The plugins this workspace uses, in order: `[bun()]`. Below.                                                        |
| `pipelines`              | `Record<string, Pipeline>`                                 | `{}`                | Named runs for `vx pipeline <name>`: `{ pr: { tasks: ['test'] } }`. See Pipelines.                                  |

<!-- settings table: generated by tests/settings.test.ts -->

| Setting                                  | Variable                         | Flag                                  | Value                                                                   | Default                                                                       | What it does                                                                                                                                                                                                                                                                                                                                                                                     |
| ---------------------------------------- | -------------------------------- | ------------------------------------- | ----------------------------------------------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `baseBranch`                             | `VX_BASE_BRANCH`                 | —                                     | a non-blank string                                                      | `origin/HEAD`'s branch, else `'main'`, else `'master'`                        | The default branch: a run on it has no cache scope and a bare `--affected` no base; elsewhere both use the merge base with `origin/<baseBranch>`. Named alone: `main`, not `origin/main`.                                                                                                                                                                                                        |
| `affectedBase` (variable only)           | `VX_AFFECTED_BASE`               | —                                     | a non-blank string                                                      | a plugin's base commit, else the merge base with `baseBranch`                 | The commit a bare `--affected` compares with, on the base branch too. `--affected=<base>` beats it; it beats a plugin's base commit. Env only: a committed base would be stale on the next push.                                                                                                                                                                                                 |
| `run.concurrency`                        | `VX_RUN_CONCURRENCY`             | `vx run --concurrency`                | a positive integer, or a share of the cores like '50%'                  | the cores this process may use                                                | Tasks at once: a positive integer, or a share of the cores (`'50%'`).                                                                                                                                                                                                                                                                                                                            |
| `run.schedule`                           | `VX_RUN_SCHEDULE`                | `vx run --schedule`                   | one of 'most-work', 'critical-path', 'direct-dependents', 'ready-order' | `'most-work'`                                                                 | Which ready task starts first when there are more than workers.                                                                                                                                                                                                                                                                                                                                  |
| `run.branch` (variable or flag only)     | `VX_RUN_BRANCH`                  | `vx run --branch`                     | a non-blank string                                                      | git's branch, then the CI provider's                                          | The branch a run records in its history and forecasts from. Flag and env only: a committed branch would be wrong on every other branch.                                                                                                                                                                                                                                                          |
| `run.timeout`                            | `VX_RUN_TIMEOUT`                 | `vx run --timeout`                    | a duration like '500ms', '30s' or '5m', at most 24 days                 | none                                                                          | A task's time limit, for tasks without their own `exec.timeout` (`'30m'`). A task's own `exec.timeout` beats it.                                                                                                                                                                                                                                                                                 |
| `run.retries`                            | `VX_RUN_RETRIES`                 | `vx run --retries`                    | a non-negative integer                                                  | `0`                                                                           | Re-runs of a failed task, for tasks without their own `exec.retries`. A task's own `exec.retries` beats it.                                                                                                                                                                                                                                                                                      |
| `run.failFast`                           | `VX_RUN_FAIL_FAST`               | `vx run --fail-fast`                  | true or false                                                           | `false`                                                                       | Stop the run at the first failure, killing the tasks still running; off, a failure skips only its dependents.                                                                                                                                                                                                                                                                                    |
| `run.allowFailures`                      | `VX_RUN_ALLOW_FAILURES`          | `vx run --allow-failures`             | true or false                                                           | `true`                                                                        | Apply each task's `exec.allowFailures`; `false` makes every failure fail the run.                                                                                                                                                                                                                                                                                                                |
| `run.outputLogs` (variable or flag only) | `VX_RUN_OUTPUT_LOGS`             | `vx run --output-logs`                | one of 'full', 'errors-only', 'hash-only', 'none'                       | `'errors-only'` on CI, else what the run selects                              | Which task output the run prints. Chosen before the workspace loads, so flag and env only.                                                                                                                                                                                                                                                                                                       |
| `run.killGrace`                          | `VX_RUN_KILL_GRACE`              | —                                     | a duration like '500ms', '30s' or '5m', at most 24 days                 | `'2s'`                                                                        | How long a task, server or plugin's process may take to exit after SIGTERM (a timeout, a stop, the run's end) before vx sends SIGKILL.                                                                                                                                                                                                                                                           |
| `run.pluginTimeout`                      | `VX_RUN_PLUGIN_TIMEOUT`          | —                                     | a duration like '500ms', '30s' or '5m', at most 24 days                 | `'3s'`                                                                        | How long one plugin's end-of-run flush or teardown may take before the run ends without it, and how long a remote cache download may wait for its answer or between its bytes before it is a miss; an entry another machine of the run saved is asked again past a stall or a broken-off body for ten of these; `'0ms'` waits for no flush or teardown not already done, and bounds no download. |
| `run.logs.captureHead`                   | `VX_RUN_LOGS_CAPTURE_HEAD`       | —                                     | a size like '32KiB', '8MiB' or '1GiB'                                   | `'8MiB'`                                                                      | The start of a task's output vx keeps for its cache entry and replay; the live stream is never cut. Counted in characters.                                                                                                                                                                                                                                                                       |
| `run.logs.captureTail`                   | `VX_RUN_LOGS_CAPTURE_TAIL`       | —                                     | a size like '32KiB', '8MiB' or '1GiB'                                   | `'8MiB'`                                                                      | The end of a task's output vx keeps for its cache entry and replay. Counted in characters.                                                                                                                                                                                                                                                                                                       |
| `run.logs.failedHead`                    | `VX_RUN_LOGS_FAILED_HEAD`        | —                                     | a size like '32KiB', '8MiB' or '1GiB'                                   | `'8KiB'`                                                                      | The start of a failed attempt's output vx keeps when it stores that failure. Counted in characters.                                                                                                                                                                                                                                                                                              |
| `run.logs.failedTail`                    | `VX_RUN_LOGS_FAILED_TAIL`        | —                                     | a size like '32KiB', '8MiB' or '1GiB'                                   | `'56KiB'`                                                                     | The end of a failed attempt's output vx keeps when it stores that failure. Counted in characters.                                                                                                                                                                                                                                                                                                |
| `run.secrets.minLength`                  | `VX_RUN_SECRETS_MIN_LENGTH`      | —                                     | an integer ≥ 1                                                          | `6`                                                                           | The shortest secret value vx masks in output; a shorter one (`KEY=1`) would mask every match in every line.                                                                                                                                                                                                                                                                                      |
| `run.rules.exclusiveOutputs`             | `VX_RUN_RULES_EXCLUSIVE_OUTPUTS` | —                                     | true or false                                                           | `true`                                                                        | Refuse two tasks whose outputs overlap even when an edge orders them. Off, an unsupported hatch: they run every time and are never saved.                                                                                                                                                                                                                                                        |
| `cache.dir`                              | `VX_CACHE_DIR`                   | `vx run --cache-dir`                  | a non-blank string                                                      | `.vx/cache`, with entries in `~/.cache/vx/stores/<id>`                        | Where the cache lives (`'build/.vx-cache'`), relative to the workspace root; named, it holds the whole cache.                                                                                                                                                                                                                                                                                    |
| `cache.policy`                           | `VX_CACHE_POLICY`                | `vx run --cache-policy`               | a non-blank string                                                      | every layer reads and writes on CI; off CI the remote is read only            | Which layers a run reads and writes (`'local:rw,remote:r'`); `--no-cache` and `--force` apply on top.                                                                                                                                                                                                                                                                                            |
| `cache.scope` (variable only)            | `VX_CACHE_SCOPE`                 | —                                     | a non-blank string                                                      | the branch's, `<owner>/<repo>:<branch>`, with a remote cache off `baseBranch` | The branch scope plugin entries are keyed under (`'vznjs/vx:feat-x'`); task keys never carry it. Empty: no scope.                                                                                                                                                                                                                                                                                |
| `cache.concurrency.download`             | `VX_CACHE_CONCURRENCY_DOWNLOAD`  | `vx run --cache-concurrency-download` | an integer ≥ 1                                                          | min(96, max(cores × 3, 64))                                                   | Remote downloads at once. Without a limit of yours, a task the run reaches first downloads its own beside them.                                                                                                                                                                                                                                                                                  |
| `cache.concurrency.upload`               | `VX_CACHE_CONCURRENCY_UPLOAD`    | `vx run --cache-concurrency-upload`   | an integer ≥ 1                                                          | min(96, max(cores × 3, 64))                                                   | Uploads at once, per remote.                                                                                                                                                                                                                                                                                                                                                                     |
| `cache.concurrency.restore`              | `VX_CACHE_CONCURRENCY_RESTORE`   | `vx run --cache-concurrency-restore`  | an integer ≥ 1                                                          | twice `run.concurrency`                                                       | Local hits restoring outputs at once.                                                                                                                                                                                                                                                                                                                                                            |
| `cache.download`                         | `VX_CACHE_DOWNLOAD`              | `vx run --cache-download`             | one of 'all', 'toplevel', 'none'                                        | `'all'`                                                                       | Which outputs of a remotely run task land here: all, only the requested tasks', or none.                                                                                                                                                                                                                                                                                                         |
| `inputs.stability.strategy`              | `VX_INPUTS_STABILITY_STRATEGY`   | —                                     | one of 'immutable', 'mutable', 'unchecked'                              | `'immutable'`                                                                 | What a write to an input during the command means for the save, for tasks without their own; the variable beats a task's own.                                                                                                                                                                                                                                                                    |
| `inputs.stability.severity`              | `VX_INPUTS_STABILITY_SEVERITY`   | —                                     | one of 'warn', 'error'                                                  | `'error'`                                                                     | Whether an input that changed during its task fails the task or only warns, for tasks without their own; `vx watch` warns unless set; the variable beats a task's own.                                                                                                                                                                                                                           |
| `outputs.clean`                          | —                                | —                                     | true or false                                                           | `true`                                                                        | Remove a task's declared outputs before it runs on a miss, for tasks without their own. A task's own `outputs.clean` beats it.                                                                                                                                                                                                                                                                   |
| `cache.store.embeddings`                 | `VX_CACHE_STORE_EMBEDDINGS`      | —                                     | false, or a size like '32KiB'                                           | `'32KiB'`                                                                     | Keep an entry up to this size inside the cache index, one zstd tar, rather than as files; `false` keeps none.                                                                                                                                                                                                                                                                                    |
| `cache.store.decompress`                 | `VX_CACHE_STORE_DECOMPRESS`      | —                                     | true or false                                                           | `true`                                                                        | Keep a larger entry as its plain files, which a hit copies or clones out; off, as one `.tar.zst`.                                                                                                                                                                                                                                                                                                |
| `cache.artifactCeiling`                  | `VX_CACHE_ARTIFACT_CEILING`      | —                                     | a size like '32KiB', '8MiB' or '1GiB'                                   | `'1GiB'`                                                                      | The largest entry, unpacked, a remote stores or a hit unpacks; a larger one stays on this machine (not with `store.decompress: false`, which is not cached past it). A remote hit past it is a miss, so every machine sharing a remote needs the same value.                                                                                                                                     |
| `cache.upload.failures`                  | —                                | —                                     | one of 'ci', 'local', 'always'                                          | `'ci'`                                                                        | Where a failed task's log and outputs are kept in the remote: CI runs, local runs, or both.                                                                                                                                                                                                                                                                                                      |
| `history.retention`                      | `VX_HISTORY_RETENTION`           | —                                     | a duration like '45s', '12h' or '30d'                                   | `'30d'`                                                                       | `vx cache clean` drops run history and hash memos older than this.                                                                                                                                                                                                                                                                                                                               |
| `lock.reviewFiles`                       | `VX_LOCK_REVIEW_FILES`           | —                                     | true or false                                                           | `true`                                                                        | `vx lock` writes each project's resolved config, pretty, to `vx.lock.json` beside its `vx.config`, for review; vx never reads it.                                                                                                                                                                                                                                                                |
| `watch.poll`                             | `VX_WATCH_POLL`                  | `vx watch --poll`                     | true or false                                                           | `false`                                                                       | Poll for changes from the start instead of the OS watcher.                                                                                                                                                                                                                                                                                                                                       |
| `watch.debounce`                         | `VX_WATCH_DEBOUNCE`              | —                                     | a duration like '500ms', '30s' or '5m', at most 24 days                 | `'150ms'`                                                                     | `vx watch` waits this long after the last change before it re-runs (at most 1 s after the first, or this long where it is more).                                                                                                                                                                                                                                                                 |
| `watch.pollInterval`                     | `VX_WATCH_POLL_INTERVAL`         | —                                     | a duration like '500ms', '30s' or '5m', at most 24 days                 | `'250ms'`                                                                     | How often a polling `vx watch` looks at the watched files; less often where one look is slow.                                                                                                                                                                                                                                                                                                    |
| `config.workerTimeout` (variable only)   | `VX_CONFIG_WORKER_TIMEOUT`       | —                                     | a duration like '500ms', '30s' or '5m', at most 24 days                 | `'30s'`                                                                       | How long one config evaluation may await; at 5 s vx names the config still evaluating. A synchronous loop holds the thread the deadline needs, so vx names it from another thread and stops at the budget (exit 143).                                                                                                                                                                            |
| `debug.timing` (variable only)           | `VX_DEBUG_TIMING`                | —                                     | true or false                                                           | `false`                                                                       | Print the run's stage timings to stderr.                                                                                                                                                                                                                                                                                                                                                         |
| `debug.watch` (variable only)            | `VX_DEBUG_WATCH`                 | —                                     | true or false                                                           | `false`                                                                       | `vx watch`: say on stderr each time the loop arms, with the projects it watches.                                                                                                                                                                                                                                                                                                                 |
| `debug.dumpable` (variable only)         | `VX_DEBUG_DUMPABLE`              | —                                     | true or false                                                           | `false`                                                                       | Linux: keep vx dumpable, so strace or a debugger can read its memory and `/proc/<pid>/fd`, and an unsandboxed task its env.                                                                                                                                                                                                                                                                      |
| `debug.strace` (variable only)           | `VX_DEBUG_STRACE`                | —                                     | true or false                                                           | `false`                                                                       | Linux: report a sandboxed task's refused reads with strace, not vx's own observer.                                                                                                                                                                                                                                                                                                               |

<!-- /settings table -->

```ts
interface WorkspaceConfig {
  baseBranch?: string
  run?: RunSettings
  inputs?: { stability?: InputStability }
  outputs?: { clean?: boolean }
  cache?: CacheSettings
  lock?: LockSettings
  watch?: { poll?: boolean; debounce?: Duration; pollInterval?: Duration }
  history?: { retention?: Duration } // run history `vx cache clean` keeps; '30d'
  /** Named runs for `vx pipeline <name>`; none runs by default. */
  pipelines?: Record<string, Pipeline>
  /** Run-level plugins (cache / executor / telemetry capabilities). */
  plugins?: readonly (Plugin | undefined | null | false)[]
}

interface RunSettings {
  concurrency?: number | `${number}%`
  schedule?: 'most-work' | 'critical-path' | 'direct-dependents' | 'ready-order'
  timeout?: Duration
  retries?: number
  failFast?: boolean
  /** Each task's `exec.allowFailures` applies; `false` makes every task failure fail the run. Omitted → true. */
  allowFailures?: boolean
  /** SIGTERM to SIGKILL, for a task, server or plugin process. Omitted → '2s'. */
  killGrace?: Duration
  /** One plugin's end-of-run flush or teardown, and a remote download's wait for its answer or bytes; '0ms' waits for no flush and bounds no download. Omitted → '3s'. */
  pluginTimeout?: Duration
  /** Output vx keeps, in characters (a size: '8MiB'). */
  logs?: { captureHead?: string; captureTail?: string; failedHead?: string; failedTail?: string } // '8MiB' '8MiB' '8KiB' '56KiB'
  /** The shortest secret value vx masks in output. Omitted → 6. */
  secrets?: { minLength?: number }
  /** Graph rules `vx lock` checks, never a run; each on unless set to false. */
  rules?: { exclusiveOutputs?: boolean; dependencies?: DependencyRule[] }
}

/** `run.rules.dependencies`, checked by `vx lock` only. */
type DependencyRule = { from: string; allow?: string[]; deny?: string[] }

interface LockSettings {
  /** A pretty vx.lock.json beside each config, for review; on unless false. */
  reviewFiles?: boolean
}

interface CacheSettings {
  dir?: string
  policy?: string
  download?: 'all' | 'toplevel' | 'none'
  upload?: { failures?: 'ci' | 'local' | 'always' }
  store?: { embeddings?: false | string; decompress?: boolean }
  artifactCeiling?: string
  concurrency?: { download?: number; upload?: number; restore?: number }
}
```

<details class="vx-deeper" data-level="3">
<summary><span class="vx-deeper-badge vx-deeper-details">Details</span> <span class="vx-deeper-title">How tasks run: `run`</span></summary>
<div class="vx-deeper-body">

- `run: { concurrency: '50%' }` on eight cores is 4, never below 1. Over `'100%'` is allowed for work that waits on I/O.
- `run: { timeout: '30m' }` applies to tasks with no `exec.timeout`; a task's own beats it, its flag and its variable.
- `run.timeout` reached: vx sends SIGTERM to the task's process group and reports it `failed`.
- `run.timeout` is a safety net, never in a cache key: a timed-out task fails and is never cached.
- `run: { retries: 2 }` applies to tasks with no `exec.retries`; a task's own beats it, `retries: 0` included.
- `run.retries` never re-runs a persistent task.
- `run: { failFast: true }`: the first failure kills the tasks still running and stops the run (`cli.md` § Failure propagation).
- `run.failFast` off (the default): a failure skips only its dependents.
- `run: { schedule: 'most-work' }` (the default): when more tasks are ready than workers, the one the most tasks wait on, at any depth, starts first.
- `'critical-path'`: the head of the longest chain of tasks below it starts first.
- `'direct-dependents'`: the one the most tasks wait on directly starts first.
- A group runs nothing, so no rule counts it: the tasks behind it count.
- `'ready-order'`: the one that became ready first starts first.
- Each strategy loses some graph shape the others win. Only the strategy named is computed; any other value is refused.
- `plugins: [vxHistory()]`: a `schedule` plugin's weights (`@vzn/vx-history`) still sort first, and the strategy breaks their ties.
- `run.schedule` is never in a cache key.

</div>
</details>

<details class="vx-deeper" data-level="3">
<summary><span class="vx-deeper-badge vx-deeper-details">Details</span> <span class="vx-deeper-title">Where the cache lives: `cache.dir`</span></summary>
<div class="vx-deeper-body">

- `cache.dir` unset: the index and history stay in `.vx/cache`, and entries go to the repository's shared store, `~/.cache/vx/stores/<id>`.
- That shared store is seen by every other checkout of the repository, so each one hits the others' entries (`caching.md`).
- `cache: { dir: 'build/.vx-cache' }`: the directory holds the whole cache, shared with no other workspace.
- `--cache-dir` beats `VX_CACHE_DIR`, which beats `cache.dir`.
- `'build/.vx-cache'` is from the workspace root, `'~/vx-cache'` from the home directory, and `'/var/vx'` is used as-is.
- `'~'` alone is refused: the home directory is not a cache.
- A user with no home (no `HOME`, no passwd entry) gets `~/vx-cache` refused, naming the path: set `HOME`. With `cache.dir` unset, its entries stay in `.vx/cache`.
- `vx run`, `vx cache clean` and every other reader resolve the path the same way.
- `--cache-dir=~/vx` and a pipeline's `cacheDir: '~/vx'` are from the home directory too: no shell expands `~` after `=`.
- `cache.dir: '$HOME/.cache/vx'` (or `VX_CACHE_DIR`, or a pipeline's `cacheDir` or `profile`) is refused: vx expands no variable. Write `~/.cache/vx`.
- `''`, `'.'`, `'packages'`, `'..'` or `'/'` is refused before anything is written. A cache's `*` `.gitignore` would hide your sources from git and the keys.
- That is: a first index is refused in a directory holding a `package.json`, `pnpm-workspace.yaml`, `vx.config.*` or `.vx/workspace.*`.
- It is refused, too, where a subdirectory holds one, and in a directory that holds the workspace.
- `--cache-dir src` over a workspace folder that holds files, and no `.gitignore` of its own, is refused too.
- `cache.dir: '.vx'`, the folder of the workspace config and locks, is refused on a first index; `.vx/cache` is the one to name.
- `.vx/cache` linked to `~` or `..` is refused on every open, index or not: a cache that resolves to the home directory, `/`, or a directory holding the workspace or a `.git`.
- `--cache-dir pkg/dist/cache` with an output `dist/**` is refused before any task, naming the task: the clean would delete the cache.
- That rule covers `outputs.files` and `outputs.workspaceFiles`. With `clean: false`, each save would pack the cache into its own entry.
- `'!dist/cache/**'` in that task's outputs takes the directory back and keeps the run.
- A directory other than `.vx/cache` gets a `*` `.gitignore`. The default is ignored by `.vx/.gitignore` instead, written when missing and never edited.
- No run evicts anything. `vx cache clean --older-than <d> --max-size <s>` is the one cleaner ([cli.md](cli.md#vx-cache-clean)): run it on a schedule or on CI.

</div>
</details>

<details class="vx-deeper" data-level="3">
<summary><span class="vx-deeper-badge vx-deeper-details">Details</span> <span class="vx-deeper-title">What the cache reads and writes: `cache.*`</span></summary>
<div class="vx-deeper-body">

- `cache: { policy: 'local:rw,remote:r' }`: which layers a run reads and writes. A layer the spec leaves out stays on, but off CI a remote it does not name is read only (`cli.md` § Cache control).
- `cache.policy` unset on CI: every layer reads and writes.
- `cache.policy` unset off CI: `vx run` reads the remote and does not write it. A key holds only declared inputs, so a laptop's write could replay on CI.
- Off CI means no CI variable is on: `CI`, or a provider's own such as `GITHUB_ACTIONS` or `JENKINS_URL` (`cli.md` § Output format › Colors lists them).
- `'remote:rw'` names the remote, so it writes it, off CI too.
- `--cache-policy` beats `VX_CACHE_POLICY`, which beats `cache.policy`: the one that wins is the whole spec, and the others add nothing. `--no-cache` and `--force` still apply on top.
- `'remote:x'` is refused before any task, naming `cache.policy`.
- The policy alone decides whether a layer is written; the cache scope never does.
- Whatever the policy, a lookup asks the local cache first, then each remote in the order the plugins declare them.
- `cache: { download: 'toplevel' }`: of the tasks that ran on another machine, only the requested ones' outputs land here. `'all'` (the default) lands every one, `'none'` none (`cli.md` § `--cache-download`).
- `cache: { concurrency: { download: 64, upload: 64 } }`: remote downloads at once, and uploads at once per remote.
- Their default is min(96, max(cores × 3, 64)): a transfer waits on the network, not a core.
- `cache: { concurrency: { restore: 16 } }`: local hits writing their outputs at once. The default is twice `run.concurrency`.
- `cache: { store: { embeddings: '32KiB' } }` (the default): an entry up to this size lives inside the cache index, one row and no file. `false` keeps every entry as files.
- `cache: { store: { decompress: true } }` (the default): a larger entry is its plain files under `<hash>.tree/`, which a hit copies or clones out with no decode.
- `decompress: false`: a larger entry is one `<hash>.tar.zst`. A remote always gets the `.tar.zst`.
- `cache: { artifactCeiling: '1GiB' }` (the default): the largest entry, unpacked, a remote stores or a hit unpacks.
- An entry past `artifactCeiling` stays cached on this machine and is not uploaded; the run stays green and says so once.
- With `store: { decompress: false }` each hit decodes the `.tar.zst`, so such an entry is not cached at all; the run stays green and says so.
- A remote hit past `artifactCeiling` is a miss, so every machine sharing a remote sets the same value. It bounds what a bad remote entry can make a restore write.
- `cache: { upload: { failures: 'ci' } }` (the default): CI runs keep a failed task's log and the files its outputs left in the remote. `'local'` keeps them off CI, `'always'` both.
- A link among those outputs is left out: its target may lie outside the workspace.
- Only a run whose policy writes a remote keeps any, and it always keeps the log of a task that saved no entry.
- Outputs past 8 MiB stream to the remote through a file under `.vx/tmp/`, never whole in memory. `ctx.cache.getRun` reads them (`modules/orchestrator.md` § Run report and run bytes).
- No `cache.*` setting is in a cache key.

</div>
</details>

<details class="vx-deeper" data-level="3">
<summary><span class="vx-deeper-badge vx-deeper-details">Details</span> <span class="vx-deeper-title">Branches: `baseBranch` and `cache.scope`</span></summary>
<div class="vx-deeper-body">

- `baseBranch: 'develop'`: the repository's default branch, by name. `VX_BASE_BRANCH` beats it.
- A name git takes as no branch (`@{u}`, `main.lock`, `a/.b`, `HEAD`) is refused when the file loads, as is `origin/main`.
- `baseBranch` unset: `origin/HEAD`'s branch, then `main`, then `master`.
- On `baseBranch`, a run has no cache scope and a bare `--affected` has no default: run `--all`, or pass the last good commit, `--affected=<sha>`.
- Off it, a bare `--affected` compares with the merge base of HEAD and `origin/<baseBranch>`, or that branch's tip when they share no history.
- In a clone with no remote, the local `<baseBranch>` stands in for `origin/<baseBranch>`.
- A plugin's `config` stage may set `baseBranch`. `bunx @vzn/vx-migrate` writes nx.json's `defaultBase` as it.
- A base commit is a plugin's to name (`setBranch({ base })`), and it beats `baseBranch`. `github()` names a pull request's base.
- `nx()` names `NX_BASE`. `turbo()` names `TURBO_SCM_BASE`, else on GitHub Actions a pull request's base commit or the push event's `before`.
- `VX_AFFECTED_BASE` beats a plugin's base, and `--affected=<base>` beats them all. Core itself reads no CI variable for the base.
- `baseBranch` is in no cache key.
- `VX_CACHE_SCOPE=vznjs/vx:feat-x`: the branch scope plugins key their own entries under (`ctx.cache`, run records). It is `<owner>/<repo>:<branch>`: letters, digits, `. _ - / @ :`, at most 128.
- Task keys never carry the scope: every remote sees the plain key, and which branch a read may see is the remote's call (`turboCache()`'s `scope`, `modules/cache.md`).
- The local cache never knows a scope.
- `cache.scope` is a variable only, no config key or flag. A plugin names it in its `config` stage (`ctx.setBranch({ scope })`); `github()` does on Actions.
- With no plugin naming it, a checkout with a cache plugin derives the scope from `.git` with no network: the branch it tracks on that remote's repository, else its own on `origin`'s.
- No scope on `baseBranch` or a detached HEAD.
- `VX_CACHE_SCOPE` beats both; `VX_CACHE_SCOPE=` (empty) turns it off.
- The scope never decides whether a run writes (`cache.policy` does), is not a security boundary (`security.md` § Cache poisoning) and is in no cache key.

</div>
</details>

<details class="vx-deeper" data-level="3">
<summary><span class="vx-deeper-badge vx-deeper-details">Details</span> <span class="vx-deeper-title">Task defaults: `inputs.stability`</span></summary>
<div class="vx-deeper-body">

- `inputs: { stability: { strategy: 'mutable' } }`: the `inputs.stability` of every task that does not set its own, same shape (`{ strategy, severity }`).
- `VX_INPUTS_STABILITY_STRATEGY` and `VX_INPUTS_STABILITY_SEVERITY` still override every task for the run.
- A `strategy` other than `'immutable'` keys a task without its own as if it declared it.

</div>
</details>

<details class="vx-deeper" data-level="3">
<summary><span class="vx-deeper-badge vx-deeper-details">Details</span> <span class="vx-deeper-title">Graph checks: `run.rules`</span></summary>
<div class="vx-deeper-body">

- `rules: { exclusiveOutputs: false }`: each rule is on unless set to `false`. `exclusiveOutputs` off is an unsupported hatch.
- `vx lock` and `vx lock --check` check the rules; no run does. No rule is in a cache key.
- `rules: { exclusiveOutputs: 'no' }` or a rule vx does not know is refused.
- `exclusiveOutputs`: two tasks whose declared outputs overlap are refused, even when a `dependsOn` edge orders them. The refusal:

  ```text
  <a> and <b> both declare the output "<glob>" … Give each task its own output path, or set run.rules.exclusiveOutputs: false in .vx/workspace.ts to run both each time, never saved.
  ```

- `exclusiveOutputs: false`: both tasks run every time and are never saved (`caching.md` § Shared outputs). Two overlapping tasks with no edge are refused either way.
- `dependencies: [{ from: 'tag:lib', deny: ['tag:app'] }]`: which workspace projects a project may depend on. Each rule is `{ from, allow?, deny? }`.
- `dependencies` reads each project's direct dependencies: its tasks' cross-project `dependsOn`, and the `package.json` buckets a lockfile plugin (`@vzn/vx-lockfile`) reads.
- `'tag:lib'` selects projects carrying the tag; `'web'` is a project name.
- `'tag:scope:*'`, `'@acme/*'`: `*` matches any characters in either form.
- `'./apps/*'`, `'{apps/web}'`, `'!x'`, `'x...'`, `'...x'`, `'x[main]'` or `' web '` is refused, naming the field (`run.rules.dependencies[0].deny[1]`).
- Why: a selector like those matches no project, so a `deny` of it would pass every edge.
- Every rule whose `from` selects a project applies. Each dependency must match an `allow` selector when `allow` is given, and none of `deny`, so a deny beats any allow.
- A project no rule selects is free. An untagged dependency matches no `tag:` selector.
- `{ from: 'tag:lib' }` with neither `allow` nor `deny`, or with `deny: []` and no `allow`, is refused: it checks nothing.
- `allow: []` allows no dependency.
- A selector that selects no project gets a `vx lock` warning naming its field: `run.rules.dependencies[0].deny[0] 'tag:ap' selects no project`.
- Why: a typo in a `deny` would pass every edge. It is not refused, since a rule may name a tag no project carries yet.
- A broken edge refuses the lock with `VX_E_DEPENDENCY_RULE`, every broken edge on its own line: `lib depends on app, which run.rules.dependencies[0] (from 'tag:lib') denies`.

</div>
</details>

<details class="vx-deeper" data-level="3">
<summary><span class="vx-deeper-badge vx-deeper-details">Details</span> <span class="vx-deeper-title">Inputs over outputs: always checked</span></summary>
<div class="vx-deeper-body">

- `inputs: { files: ['dist/**'] }` beside a same-project `outputs: { files: ['dist/**'] }` is refused by `vx lock`. No setting turns this off.
- The same holds for `inputs.workspaceFiles` matching any task's `outputs.workspaceFiles` or another project's `outputs.files` read from the root.
- It holds for `inputs.files` matching another task's `outputs.workspaceFiles` that land in the project.
- The refusal:

  ```text
  <reader> reads "<glob>" in inputs.<field>, which matches <writer>'s output "<glob>" … Exclude it: add "!<glob>" to <reader>'s inputs.<field>, or depend on <writer> and leave it out of <reader>'s inputs.tasks, so its key hashes those bytes instead.
  ```

- A reader that already depends on the writer is told so, and only to leave it out of `inputs.tasks`.
- A take-back that would remove the whole input entry (`dist/**` read, `dist/**` written) is not named: only the `inputs.tasks` way out is.
- With `{src,lib}/**` read and `lib/**` written, the way out named is to drop `lib` from the braces.
- A name that is a file on disk (`src/index.ts`) clashes only with an output that can write that file, not with a `src/**/*.gen.ts` beside it.
- A missing name with a dot (`.env`, which git ignores, on CI) counts as a file too, unless the output names it as a folder (`.next/**`). Any other (`gen`) may be a folder.
- Why: such a key reads what the producer writes this run, so vx cannot know it before the producer ran.
- So it is not probed, prefetched or restored ahead of the schedule (`caching.md` § Local restore tier).
- The upstream's key already reaches the reader through `dependsOn`.
- `'!dist/**'` in the reader's inputs, taking the whole output back, clears it. An output the reader's `!` entries take back no longer holds its key back either.
- Only the part of an output in the reader's project counts: another task's `workspaceFiles: ['*/gen/**']` is this project's `gen/**`, so `'!gen/**'` clears it.
- `'**/*'` beside a gitignored `**/dist/**` passes and keys up front: a key reads only what git lists.
- A submodule's own `.gitignore` counts for the packages in it.
- `'dist/**'` starts in the ignored path: naming it reads it, so the check applies.
- `'{dist,src}/**'` names it too: each brace alternative counts on its own.
- `inputs: { tasks: ['gen'] }` leaving the producer `build` out: a reader may read the outputs of a task in its `dependsOn` closure that its key does not fold.
- A producer folded by a folded task counts as folded.
- Such a key waits for the producer and hashes the bytes it wrote, so a producer rerun with identical output still hits.
- `vx lock` checks all of it; a run reads only the lock.
- Git is asked, never a `.gitignore` read: `git check-ignore` on the output's directory (for `**/dist/**`, `dist/` and a fresh `__vx_probe__/dist/`).
- `vx lock` takes an output `dist` not built yet for a folder too, so the rule `dist/` holds in a fresh clone.
- No tracked or listed file may match the output, so a tracked output is still refused.
- `'*.js'`, a glob no few paths stand for, is refused as before.
- An output with a wildcard folder (`'d*/o'`) may be an ignored `dist` git was not asked about.
- A dependant reading such an output with its producer left out of its key is refused, ignored or not: fold the producer.
- Each alternative of `'{dist,types}/**'` is read as its own entry: with only `dist` ignored, `dist` is an ignored output and `types` is not.
- `vx lock` asks git once for every overlapped output. A run asks once beside its git walk, so a rule changed after the lock keys the reader late until the next `vx lock` refuses it.
- Exempt: a task's own outputs, a task with no `inputs`, and a group. An uncached task with inputs is held to it: its inputs key its dependants.

</div>
</details>

<details class="vx-deeper" data-level="3">
<summary><span class="vx-deeper-badge vx-deeper-details">Details</span> <span class="vx-deeper-title">Plugins: `plugins`</span></summary>
<div class="vx-deeper-body">

- **`plugins`** hooks, in order: `config`, `discover`, `project`, `graph`, `key`, `fingerprint`, `measures`, `schedule`, `admit`.
- Then `executor`, `sandbox`, `cache`, `telemetry`, `output`, `setup`, `teardown`, `commands`.
- `config`: edit the workspace config before anything derives from it.
- `discover`: name directories to make projects beyond the members.
- `plugins: []` or no `plugins`: core applies no plugin. The local executor and the local cache are its floor, so a workspace with none runs and caches here.
- `plugins: [a(), b()]`: order is precedence. Each `executor` is asked in order per task; the first to accept runs it, and what all decline runs locally.
- Every `cache` layer is chained: a lookup walks the local store, then each remote in order. A save reaches them all, the local store last.
- `plugins: [github(), isCI && otel()]`: an `undefined`, `null` or `false` entry is skipped, so a factory that declines needs no filter.
- `project`: inject, remove or rewrite a loaded project's tasks. Core validates them again and hashes them into the key like a hand edit.
- `graph`: edit the task graph's edges.
- `key`: per-task `{ name: value }` material folded into the cache key.
- `fingerprint`: a lockfile keyed per project, or a root file the plugin's stages read (`turbo.json`). `--affected` asks the plugin about it, and `vx watch` re-runs on it.
- `measures`: what the plugin times that is no task, kept as a task's timing.
- `schedule`: task id → priority, merged over the scheduler's baseline.
- `admit`: may this ready task start now, beside what runs here.
- `executor`: return a `TaskExecutor`, where one task's command runs, or decline.
- `cache`: return a cache layer, or decline.
- `telemetry`: observe-only export, such as OTel, the GitHub job summary or a custom sink.
- `output`: return a `Logger` that draws the run in place of vx's own, or decline.
- `setup` and `teardown`: run around the run.
- `commands`: `{ verb: { description, run } }`, asked for a verb core does not know.
- First-party plugins: `@vzn/vx-otel`, `@vzn/vx-ci`, `@vzn/vx-reapi`, `@vzn/vx-lockfile`, `@vzn/vx-history`, `@vzn/vx-migrate`, `@vzn/vx-sandbox`, `@vzn/vx-cache`, `@vzn/vx-dte`.
- `otel()` with no OTLP endpoint declines every capability and costs nothing: a run with no active plugin is byte-identical to one with none declared.
- Plugins observe, route and execute; they never change what a task is.
- `plugins: [{ name: 'p' }]` is refused: the loader checks each setting by its kind and each plugin for a name and at least one capability, and throws a `UserError` on malformed input.

</div>
</details>

### `pipelines`

A pipeline is a `vx run` saved under a name. `vx pipeline pr` runs it, so each CI job names one and its workflow file holds no flags.

```ts
import { defineWorkspace } from '@vzn/vx/config'

export default defineWorkspace({
  pipelines: {
    pr: { tasks: ['lint', 'test', 'build'], affected: true, failFast: true },
    main: { tasks: ['lint', 'test', 'build', 'release'] },
    fork: { tasks: ['lint', 'test'], affected: true, cachePolicy: 'remote:r' },
  },
})
```

| Write                     | Means                                                 |
| ------------------------- | ----------------------------------------------------- |
| `tasks: ['lint', 'test']` | `lint` and `test` in every project that declares them |
| `tasks: ['web#e2e']`      | `e2e` in the `web` project only                       |
| `affected: true`          | only where a change since the base reaches            |
| `failFast: true`          | the same as `vx run --fail-fast`                      |

Default: no pipelines. `tasks` is the one required key.

<details class="vx-deeper" data-level="3">
<summary><span class="vx-deeper-badge vx-deeper-details">Details</span> <span class="vx-deeper-title">Every rule</span></summary>
<div class="vx-deeper-body">

- `tasks: ['lint']` runs `lint` in every project that declares it, under the flags the pipeline saves.
- `tasks: ['lnit']` is refused by `vx lock`: a task no project declares fails there, not in the CI job. A project's default `build` counts as declared.
- So is `excludeDependencies: ['lnit']`, or a `pkg#task` there: it takes task names.
- `nightly` below sets every key but `format`, each at a value its flag takes.
- `plan` below shows `format`, which needs `dry: true`: a dry pipeline can print its plan as JSON.

</div>
</details>

```ts
import { defineWorkspace } from '@vzn/vx/config'

export default defineWorkspace({
  pipelines: {
    nightly: {
      tasks: ['test', 'web#e2e'],
      filter: ['./apps/*'],
      affected: false,
      excludeDependencies: ['gen'],
      env: { VX_DTE_RELAY: 'https://relay.example.com' },
      concurrency: '50%',
      schedule: 'critical-path',
      failFast: true,
      retries: 1,
      timeout: '30m',
      branch: 'nightly',
      cachePolicy: 'local:rw,remote:r',
      noCache: false,
      force: true,
      cacheDir: '.vx/cache',
      cacheDownload: 'toplevel',
      cacheConcurrencyDownload: 32,
      cacheConcurrencyUpload: 32,
      cacheConcurrencyRestore: 16,
      outputLogs: 'errors-only',
      verbosity: 1,
      profile: 'nightly.json',
      dry: false,
    },
  },
})
```

```ts
import { defineWorkspace } from '@vzn/vx/config'

export default defineWorkspace({
  pipelines: {
    plan: { tasks: ['build', 'test'], dry: true, format: 'json' },
  },
})
```

```ts
interface Pipeline {
  /** The tasks, in every project that declares each (`'pkg#task'` names one); their order is `dependsOn`'s. */
  tasks: readonly string[]
  /** `--filter`: pnpm-style entry points; what they depend on still runs. */
  filter?: readonly string[]
  /** `--affected`: `true` for the projects a change reaches and their dependents, a ref for a fixed base. */
  affected?: boolean | string
  /** `--exclude-dependencies`: `true` skips every `dependsOn` edge, a list only those names. */
  excludeDependencies?: true | readonly string[]
  /** Set for vx and its plugins (a plugin's switch), never for a task; a variable already set wins. */
  env?: Readonly<Record<string, string>>
  concurrency?: number | `${number}%`
  schedule?: 'most-work' | 'critical-path' | 'direct-dependents' | 'ready-order'
  failFast?: boolean
  /** `--allow-failures=false`: every task failure fails the run. */
  allowFailures?: boolean
  retries?: number
  timeout?: Duration
  branch?: string
  cachePolicy?: string
  noCache?: boolean
  force?: boolean
  cacheDir?: string
  cacheDownload?: 'all' | 'toplevel' | 'none'
  cacheConcurrencyDownload?: number
  cacheConcurrencyUpload?: number
  cacheConcurrencyRestore?: number
  outputLogs?: 'full' | 'errors-only' | 'hash-only' | 'none'
  verbosity?: number
  /** `--profile`: `true` writes profile.json, a string names the file. */
  profile?: boolean | string
  /** `--dry`: plan, run nothing. */
  dry?: boolean
  /** `--format`, with `dry`: the plan as `'pretty'` (default) or `'json'`. */
  format?: 'pretty' | 'json'
}
```

#### Every key of `pipelines.*`

Only `tasks` is required. A key left out leaves its flag off, so the
workspace's own setting (or vx's default) applies.

| Key                        | Flag                           | Takes                                                                    | Left out                                              | What it does                                                                                                                                                            |
| -------------------------- | ------------------------------ | ------------------------------------------------------------------------ | ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tasks`                    | (the task names)               | names, or `'pkg#task'`                                                   | required                                              | The tasks to run, in every project that declares each. `dependsOn` orders them.                                                                                         |
| `filter`                   | `--filter`                     | pnpm-style patterns (`['./apps/*']`)                                     | every project                                         | Run only in the projects these select; what they depend on still runs.                                                                                                  |
| `affected`                 | `--affected`                   | `true`, or a git ref                                                     | off                                                   | Run only where a change since the base reaches: changed projects and the tasks that depend on them. `true` takes the base from a CI plugin, else `origin/<baseBranch>`. |
| `excludeDependencies`      | `--exclude-dependencies`       | `true`, or task names                                                    | off                                                   | Skip `dependsOn` edges: `true` all of them, a list only those names.                                                                                                    |
| `env`                      | (none)                         | `{ NAME: 'value' }`                                                      | none                                                  | Variables set for vx and its plugins before they start (a plugin's switch). Tasks never see them. A variable already set wins.                                          |
| `concurrency`              | `--concurrency`                | a number, or `'50%'`                                                     | `run.concurrency`, else the cores                     | Most tasks running at once.                                                                                                                                             |
| `schedule`                 | `--schedule`                   | `'most-work'`, `'critical-path'`, `'direct-dependents'`, `'ready-order'` | `run.schedule`, else `'most-work'`                    | Which ready task starts first when workers are short.                                                                                                                   |
| `failFast`                 | `--fail-fast`                  | `true`, `false`                                                          | `run.failFast`, else off                              | Stop the run at the first failure. Off, a failure skips only its dependents.                                                                                            |
| `allowFailures`            | `--allow-failures`             | `true`, `false`                                                          | `run.allowFailures`, else on                          | `false`: every task failure fails the run, whatever its `exec.allowFailures`.                                                                                           |
| `retries`                  | `--retries`                    | a number                                                                 | `run.retries`, else `0`                               | Re-runs of a failed task. A task's own `exec.retries` wins.                                                                                                             |
| `timeout`                  | `--timeout`                    | a duration (`'10m'`)                                                     | `run.timeout`, else none                              | Time limit per task. A task's own `exec.timeout` wins.                                                                                                                  |
| `branch`                   | `--branch`                     | a branch name (`'main'`)                                                 | git's branch, then the CI's                           | The branch the run records in its history.                                                                                                                              |
| `cachePolicy`              | `--cache-policy`               | a policy (`'local:rw,remote:r'`)                                         | `cache.policy`, else as `vx run`                      | What each cache layer may read and write.                                                                                                                               |
| `noCache`                  | `--no-cache`                   | `true`                                                                   | off                                                   | No cache reads, no writes.                                                                                                                                              |
| `force`                    | `--force`                      | `true`                                                                   | off                                                   | Run every task again; writes stay on.                                                                                                                                   |
| `cacheDir`                 | `--cache-dir`                  | a path from the workspace root (`'.cache/vx'`)                           | `cache.dir`, else `~/.cache/vx/stores/<id>`           | Where the local cache lives.                                                                                                                                            |
| `cacheDownload`            | `--cache-download`             | `'all'`, `'toplevel'`, `'none'`                                          | `cache.download`, else `'all'`                        | Which outputs of a remotely run task land on this machine.                                                                                                              |
| `cacheConcurrencyDownload` | `--cache-concurrency-download` | a number (`8`)                                                           | `cache.concurrency.download`                          | Remote downloads at once.                                                                                                                                               |
| `cacheConcurrencyUpload`   | `--cache-concurrency-upload`   | a number (`4`)                                                           | `cache.concurrency.upload`                            | Uploads at once, per remote.                                                                                                                                            |
| `cacheConcurrencyRestore`  | `--cache-concurrency-restore`  | a number (`16`)                                                          | `cache.concurrency.restore`, else twice `concurrency` | Local hits restoring outputs at once.                                                                                                                                   |
| `outputLogs`               | `--output-logs`                | `'full'`, `'errors-only'`, `'hash-only'`, `'none'`                       | `run.outputLogs`, else vx picks                       | How much task output the log shows.                                                                                                                                     |
| `verbosity`                | `--verbosity`                  | `0` or more                                                              | `0`                                                   | `1` adds a table of every task to the log.                                                                                                                              |
| `profile`                  | `--profile`                    | `true`, or a file name                                                   | off                                                   | Write a Chrome trace of the run (`profile.json`). Not with `dry`.                                                                                                       |
| `dry`                      | `--dry`                        | `true`                                                                   | off                                                   | Print the plan; run nothing.                                                                                                                                            |
| `format`                   | `--format`                     | `'pretty'`, `'json'`                                                     | `'pretty'`                                            | With `dry: true`, print the plan as JSON.                                                                                                                               |

<details class="vx-deeper" data-level="3">
<summary><span class="vx-deeper-badge vx-deeper-details">Details</span> <span class="vx-deeper-title">Every rule</span></summary>
<div class="vx-deeper-body">

- `cachePolicy` is `--cache-policy`: each key but `tasks` and `env` is its `vx run` flag in camelCase, and takes what the flag takes ([cli.md](cli.md)).
- `--all` has no key: a pipeline runs every project, and `filter` or `affected` narrows it.
- `cacheDir: '.vx/cache'`, `profile: 'nightly.json'`: both stand from the workspace root, as `cache.dir` does, wherever `vx pipeline` runs.
- `vx pipeline pr --retries 3` beats `retries`, and so does `VX_RUN_RETRIES`. The key beats `.vx/workspace`'s own setting.
- A typed `--dry` drops a saved `profile` (a dry run writes none). A typed `--profile` drops a saved `dry` and `format`.
- One pipeline sets only one of `dry` and `profile`, and `format` only with `dry: true`.
- A typed `--cache-policy` or `VX_CACHE_POLICY` drops a saved `noCache` and `force`, and a typed `--force` a saved `noCache`.
- Why: a run applies `noCache` and `force` over the policy, so the saved key would beat the typed flag.
- A saved `failFast` yields to a typed `--fail-fast=false`, and `dry` to a typed `--profile`. No other saved `true` has a typed flag that turns it off.
- A saved `noCache` or `force` yields to a typed `--cache-policy` or `VX_CACHE_POLICY`.
- A saved `affected` yields only to another base, `--affected=<ref>`. Otherwise edit the pipeline.
- `env: { VX_DTE_RELAY: '…' }` is set before the run's plugins start, for vx and the plugins only: a plugin's on/off switch.
- Every task reads an `env` variable as unset: in its command, its key and its `inputs.runtime` probes.
- A variable already set in the shell beats `env`.
- A name is written bare: `{ $VX_DTE_RELAY: '…' }` is refused.
- A plugin reads `env` from its setup on. `.vx/workspace.ts`'s own top level ran before it was set, so a value read there misses it.
- `env` is saved as the keys are: its `VX_CACHE_POLICY` drops no saved `noCache`.
- `env: { VX_RUN_RETRIES: '2' }` beside `retries` is refused: an entry for a key's own setting; drop one.
- `tasks: ['build', 'web#e2e']` takes names as `vx run` does. `'--force'` or `'^build'` is refused when the file loads.
- `filter` is parsed as `--filter` is: `'...'` or `'tag:'` is refused when the file loads.
- A refusal names the key. One that names a flag the pipeline saved says which key holds it (`` --affected is `pipelines.pr.affected` ``).
- `vx pipeline pr -- --watch` is refused: forwarded args reach one task in one project, and a pipeline is never one.

</div>
</details>

There are no workspace-wide input files. A task takes only `inputs.stability`
and `outputs.clean` from the workspace.

A task reads root files through `inputs.workspaceFiles` and root probes through `inputs.workspaceRuntime`.

To share a task's shape, write it once in TypeScript and import it: see [Presets](#presets).

## Helpers

`defineProject` and `defineWorkspace` return the config you pass. They exist so your editor checks it as you type.

```ts
import { defineProject, defineWorkspace } from '@vzn/vx/config'

// Identity functions; their purpose is type inference.
defineProject<const T extends ProjectConfig>(config: T): T
defineWorkspace<T extends WorkspaceConfig>(config: T): T
```

| Write                                          | Means                                                               |
| ---------------------------------------------- | ------------------------------------------------------------------- |
| `export default defineProject({ … })`          | every key checked, and `dependsOn` names checked against your tasks |
| `export default { … } satisfies ProjectConfig` | every key checked, no runtime import, `dependsOn` names not checked |
| `export default { … }`                         | nothing checked until `vx run`                                      |

<details class="vx-deeper" data-level="3">
<summary><span class="vx-deeper-badge vx-deeper-details">Details</span> <span class="vx-deeper-title">Every rule</span></summary>
<div class="vx-deeper-body">

- `defineProject({ tasks: { ci: { dependsOn: ['lnit'] } } })` is a type error at edit time: TypeScript narrows the literal task names.
- `import { defineProject } from '@vzn/vx/config'` is one runtime import per config file. `src/config.ts` imports nothing, so it is cheap, but it must resolve from the config's directory.
- `satisfies ProjectConfig` is what `vx init` and `@vzn/vx-migrate` write: a `dependsOn` typo there is a plain string.

</div>
</details>

```ts
import type { ProjectConfig, WorkspaceConfig } from '@vzn/vx/config'
export default { tasks: { … } } satisfies ProjectConfig
export default { plugins: [] } satisfies WorkspaceConfig
```

## Full example

One project with a build, tests, a package, a dev server, end-to-end tests, two checks and a group. The comments say why each task looks the way it does.

```ts
import { defineProject } from '@vzn/vx/config'

export default defineProject({
  tasks: {
    // Real cached task with file inputs, env tracking, and outputs.
    build: {
      description: 'bundle the app into dist/',
      // NODE_ENV, in inputs.env below, reaches the command too.
      exec: { command: 'vite build' },
      dependsOn: ['^build'],
      inputs: {
        files: [
          'src/**',
          'public/**',
          'index.html',
          '!**/*.test.ts',
          'vite.config.ts',
          'package.json',
        ],
        env: ['NODE_ENV'],
      },
      outputs: { files: ['dist/**'] },
      cache: true,
    },

    // Cached, depends on upstream build; CI is in passThrough only
    // (CI=1 shouldn't bust the cache — it's true on every CI run).
    test: {
      description: 'run unit tests',
      exec: { command: 'bun test', env: { passThrough: ['CI'] } },
      dependsOn: ['build'],
      inputs: { files: ['src/**', 'tests/**', 'package.json'] },
      outputs: { files: [] },
      cache: true,
    },

    // Cross-project edges. The pkg.tgz from one project's build is
    // cached, and depends on builds in every workspace dep.
    package: {
      description: 'pack the npm tarball',
      exec: { command: 'rm -rf pkg && npm pack --pack-destination ./pkg' },
      dependsOn: ['build', 'test', '^build'],
      inputs: {
        files: ['package.json'],
        tasks: ['build', '^build'], // hash these upstream too
      },
      outputs: { files: ['pkg/*.tgz'] },
      cache: true,
    },

    // Persistent dev server. Downstream tasks unblock on the
    // "Local:" line, not on exit (which never comes).
    dev: {
      description: 'vite dev server',
      dependsOn: ['^build'],
      exec: {
        command: 'vite',
        timeout: '30s',
        persistent: { readyWhen: 'Local:' },
        env: { passThrough: ['VITE_API_URL'] },
      },
    },

    // E2E test gated on the dev server. Together: vx run e2e runs
    // dev → e2e; e2e exits → orchestrator SIGTERMs dev → run ends.
    e2e: {
      description: 'end-to-end tests against dev server',
      exec: { command: 'playwright test' },
      dependsOn: ['dev'],
    },

    // Two cached checks with no outputs: the verdict is the exit code.
    // A name with a hyphen is quoted, as any object key is.
    lint: {
      description: 'oxlint',
      exec: { command: 'oxlint .' },
      inputs: { files: ['src/**', '.oxlintrc.json'] },
      outputs: { files: [] },
      cache: true,
    },
    'format-check': {
      description: 'oxfmt --check',
      exec: { command: 'oxfmt --check .' },
      inputs: { files: ['src/**', '.oxfmtrc.json'] },
      outputs: { files: [] },
      cache: true,
    },

    // Pure group task — `vx run ci` fans out, the group itself is
    // silent in the run output. `dependsOn` is typed against the task
    // names above: a name declared nowhere is a type error, not a
    // silent no-op.
    ci: {
      description: 'format-check + lint + test',
      dependsOn: ['format-check', 'lint', 'test'],
    },
  },
})
```

The rest of the task fields, in one config:

```ts
import { defineProject } from '@vzn/vx/config'

export default defineProject({
  tasks: {
    // Prompts on the terminal, so it runs alone and is never cached.
    'db:push': { exec: { command: 'drizzle-kit push', interactive: true } },
    // Talks to this machine's Docker daemon: never sent to a remote executor.
    'docker:build': { exec: { command: 'docker build -t app .', remote: false } },
    e2e: {
      exec: {
        command: 'playwright test',
        env: {
          define: { BASE_URL: 'http://localhost:3000' },
          passThrough: ['E2E_TOKEN'],
          secret: ['E2E_TOKEN'],
        },
        sandbox: {
          allow: {
            read: ['.'],
            write: ['test-results/'],
            localBinding: [3000],
            unixSockets: true,
            pty: true,
            gitConfig: false,
            writeRoot: false,
            systemInfo: ['hw.memsize'],
            machLookup: ['com.apple.SecurityServer'],
            // The browser's processes find each other through a service it offers.
            machRegister: ['org.chromium.*'],
          },
          // It asks for the graphics card and goes on without it.
          ignore: { machLookup: ['com.apple.windowmanager.*'], operations: ['iokit-open*'] },
          weakerNetworkIsolation: false,
          weakerWhenNested: false,
        },
      },
      inputs: {
        // The app playwright's webServer starts: a page edit makes e2e run again.
        files: ['e2e/**', 'src/**', 'playwright.config.ts', 'package.json'],
        runtime: ['playwright --version'],
        workspaceRuntime: ['node -v'],
      },
      outputs: { files: ['test-results/**'] },
      cache: true,
    },
  },
})
```

## Common patterns

### Sharing inputs across tasks

A config is TypeScript, so a list two tasks share is a plain array:

```ts
import { defineProject } from '@vzn/vx/config'

const srcInputs = ['src/**', 'vite.config.ts']

export default defineProject({
  tasks: {
    build: {
      exec: { command: 'vite build' },
      inputs: { files: srcInputs },
      outputs: { files: ['dist/**'] },
      cache: true,
    },
    test: {
      exec: { command: 'bun test' },
      inputs: { files: [...srcInputs, 'tests/**'] },
      outputs: { files: [] },
      cache: true,
    },
  },
})
```

### Presets

A preset is a TypeScript function that returns a `TaskConfig`. `defineProject` checks `dependsOn` names written inline; a preset's are plain strings, so they are not checked.

Spread several tasks from a helper with no `Record<string, TaskConfig>` annotation (`satisfies` keeps the check). That type hides the task names: `dependsOn: ['build']` beside it is a type error.

```ts
// presets/vite-build.ts
import type { TaskConfig } from '@vzn/vx/config'

export function viteBuild(opts?: { config?: string }): TaskConfig {
  return {
    description: 'bundle with Vite',
    exec: { command: opts?.config ? `vite build --config ${opts.config}` : 'vite build' },
    inputs: { files: ['src/**', opts?.config ?? 'vite.config.ts', 'package.json'] },
    outputs: { files: ['dist/**'] },
    cache: true,
  }
}
```

```ts
// packages/app/vx.config.ts
import { defineProject } from '@vzn/vx/config'
import { viteBuild } from '../../presets/vite-build.ts'

export default defineProject({
  tasks: {
    build: viteBuild(),
    test: {
      exec: { command: 'bun test' },
      dependsOn: ['build'],
      inputs: { files: ['src/**'] },
      outputs: { files: [] },
      cache: true,
    },
  },
})
```

Import a preset as `.ts` source, not a build output: see [`architecture.md` § Config-time imports](./architecture.md#config-time-imports--the-bootstrap-problem) for why.

### When to use `inputs.tasks: []`

When a `dependsOn` only orders the tasks, and the upstream's output does not change this task's output. For example, a test that needs a database up first, whose image its own inputs already pin:

```ts
'test:integration': {
  dependsOn: ['db:up'], // docker compose up -d postgres
  exec: { command: 'bun test integration/' },
  inputs: {
    files: ['src/**', 'integration/**', 'compose.yaml'],
    tasks: [],   // db:up only orders; compose.yaml pins what it starts
  },
  outputs: { files: [] },
  cache: true,
}
```

Not for a dev server: it serves the app's source, so `e2e` must fold its key (the `persistent` example above), or a broken page replays a green `e2e`.

Not for a glob over the upstream's output that git ignores: a glob keys no ignored file, so the key never sees the generated bytes.

`vx lock` refuses `app/**` over an ignored `app/generated.ts`. Name the file outright (`'app/generated.ts'`) or fold the task.

### When to use `--no-cache` instead of removing `cache`

`--no-cache` is a flag for one run, not a config change. Use it when:

- You suspect a broken cache and want a clean run.
- You are measuring and need fresh timings.
- You forward one-off args and want no entry for them. Forwarded args are in the key, so they make their own entry anyway.

It applies to the whole run. To stop caching one task, leave `cache: true` out of its config.

## Schema validation errors

vx checks every config when it loads and stops with a plain message, no stack trace. When the field is in a file, it shows the file at that line with a caret under the field:

```ansi
[38;2;239;68;68m✗[0m [1mvx lock[0m  [39mlock not written[0m

  [1mpackages/app/vx.config.ts:6:15[0m
  [39mtasks.build.exec has unknown field "comand"[0m
  [2mallowed: command, env, interactive, persistent, platforms, remote, retries, sandbox, timeout, worker[0m

  [2m  4 |[0m   tasks: {
  [2m  5 |[0m     build: {
  [2m> 6 |[0m       exec: { comand: 'mkdir -p dist' },
  [2m    |[0m               [38;2;239;68;68m^[0m

  [2mfix[0m  [1muse command[0m
```

<details class="vx-deeper" data-level="3">
<summary><span class="vx-deeper-badge vx-deeper-details">Details</span> <span class="vx-deeper-title">Every rule</span></summary>
<div class="vx-deeper-body">

- On a terminal narrower than a framed line, each line shows the columns around the caret, `…` where it was cut, so the caret stays under the field.
- `packages/app/vx.config.ts:6:15` is relative to the current directory, so a terminal opens it on click.
- `test: testTask`, `...lib()`: an imported value is followed to the file that declares it, a relative import or a workspace package's. That file is framed, with the configs it reaches as `used by …`.
- So a typo in a shared preset prints once, not once per config.
- `import { lib } from './presets.ts'` where `presets.ts` exports no `lib`: framed at that import.
- A field no file holds, a missing required one or one a plugin set, prints at its file with no frame.
- Every config that does not load is named in one run: the first in full, then up to four more as `✗ vx lock also refused`, then a count of the rest.
- Every field's accepted values and exact refusal text are recorded in `tests/contract/config-schema.json`, which a test regenerates from the validator, so a change to either is deliberate.

</div>
</details>

The messages you meet most:

| Symptom                                                                                                                                                             | Cause                                                                                                                                                                                                                                                                          |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `did not export a default object`                                                                                                                                   | No `export default` (said so, framed at a named export), or a default that is no object. A function adds that it is one: export what it returns.                                                                                                                               |
| `tasks must be an object keyed by task name`                                                                                                                        | `tasks` is not an object, an array included.                                                                                                                                                                                                                                   |
| `<path> is <what> — a config must be JSON data, because the cache key is built from its JSON`                                                                       | A value JSON cannot carry, anywhere: a function, symbol, bigint, `NaN` / `±Infinity`, `undefined` in an array, a cycle, a getter, a symbol key, a non-enumerable property, a `Date`, `Map`, `RegExp` or class instance, nesting past 256 levels, or a proxy whose trap throws. |
| `<level> has unknown field "<key>"`                                                                                                                                 | A typo or a key vx does not take (see below).                                                                                                                                                                                                                                  |
| `<level> must be an object (fields: <fields>), not an array`                                                                                                        | An array where an object goes. `outputs: ['dist/**']` is `outputs: { files: ['dist/**'] }`, and the message says so.                                                                                                                                                           |
| `cannot find '<name>' — no node_modules above the config provides it; install the workspace's dependencies first`                                                   | A bare import nothing installed: a fresh clone before its install, or a typo. Refused before the config runs, so Bun never installs it from the registry.                                                                                                                      |
| `<file> imports '<name>', which no node_modules above it provides; install the workspace's dependencies first`                                                      | The same, in a file the config imports by relative path (a preset), looked up from that file.                                                                                                                                                                                  |
| `<message> — its path holds a question mark, under which Bun cannot resolve every import; move the workspace to a path without one`                                 | A config whose path holds `?` (or a backslash) failed to load: Bun resolves a `../` or package import from such a folder wrongly.                                                                                                                                              |
| `tasks.<name> must be an object`                                                                                                                                    | The task is null, a string or another non-object. A string (`build: 'vite build'`) adds the `{ exec: { command } }` it goes in.                                                                                                                                                |
| `exec must be an object with a command string`                                                                                                                      | `exec` has the wrong shape.                                                                                                                                                                                                                                                    |
| `exec.command must be a non-empty string`                                                                                                                           | No `command`, or an empty or blank one.                                                                                                                                                                                                                                        |
| `exec.command holds a NUL, which no command line can carry`                                                                                                         | A `\0` in the command, often a template slip.                                                                                                                                                                                                                                  |
| `exec.persistent must be an object (or omitted)`                                                                                                                    | Wrong shape: write `persistent: {}`.                                                                                                                                                                                                                                           |
| `exec.persistent.readyWhen must be a string regex`                                                                                                                  | `readyWhen` is not a string.                                                                                                                                                                                                                                                   |
| `exec.persistent.readyWhen is blank, which matches any line: omit it to be ready on spawn`                                                                          | An empty or whitespace `readyWhen`.                                                                                                                                                                                                                                            |
| `exec.persistent.readyWhen is not a valid regex (<error>)`                                                                                                          | A `readyWhen` that does not compile, such as `(`.                                                                                                                                                                                                                              |
| `exec.persistent.readyWhen "/Local/i" is a regex literal written as a string, so it waits for the slashes and flags in the line — write the pattern alone: "Local"` | A `readyWhen` written as `/…/flags`.                                                                                                                                                                                                                                           |
| `outputs is not allowed on a persistent task`                                                                                                                       | `persistent` and `outputs` with entries: vx never cleans, checks or saves a persistent task's outputs.                                                                                                                                                                         |
| `cache is not allowed on a persistent task`                                                                                                                         | `persistent` and `cache` together.                                                                                                                                                                                                                                             |
| `sandbox is not allowed on a persistent task`                                                                                                                       | `persistent` and `sandbox` together: a server never exits, so vx never judges its sandbox.                                                                                                                                                                                     |
| `exec.interactive must be a boolean (or omitted)`                                                                                                                   | Wrong shape: write `interactive: true`.                                                                                                                                                                                                                                        |
| `cache is not allowed on an interactive task`                                                                                                                       | `interactive` and `cache` together: what it does depends on what is typed.                                                                                                                                                                                                     |
| `sandbox is not allowed on an interactive task`                                                                                                                     | `interactive` and `sandbox` together.                                                                                                                                                                                                                                          |
| `persistent.readyWhen is not allowed on an interactive task`                                                                                                        | vx reads none of an interactive task's output.                                                                                                                                                                                                                                 |
| `a task with no exec must declare dependsOn (a group) or inputs (a no-op task, a key its dependants fold)`                                                          | Neither edges nor a key.                                                                                                                                                                                                                                                       |
| `a task with no exec needs non-empty inputs — add exec, or drop inputs to make it a group`                                                                          | A no-op task whose `inputs` list nothing: it keys nothing.                                                                                                                                                                                                                     |
| `cache needs exec — a task with no command produces nothing to cache`                                                                                               | `cache` on a group: a task with no command writes nothing to cache.                                                                                                                                                                                                            |
| `dependsOn must be an array of strings`                                                                                                                             | Wrong shape.                                                                                                                                                                                                                                                                   |
| `cache needs inputs — the key is the task's inputs`                                                                                                                 | A cached task with no `inputs`.                                                                                                                                                                                                                                                |
| `inputs must be an object`                                                                                                                                          | Not an object: a string (`inputs: 'src'`). An array is the row above.                                                                                                                                                                                                          |
| `inputs needs files`                                                                                                                                                | No `files`, as in `inputs: { env: [...] }` alone: add `files: []`.                                                                                                                                                                                                             |
| `inputs.files must be an array`                                                                                                                                     | Wrong shape.                                                                                                                                                                                                                                                                   |
| `<list> lists "<name>" twice`                                                                                                                                       | A name twice in `inputs.env`, `exec.env.passThrough`, `exec.env.secret` or `tags`; each counts once.                                                                                                                                                                           |
| `<list>: "<pattern>" matches every variable`                                                                                                                        | `*` alone in `inputs.env` or `exec.env.passThrough`: list the names or a prefix (`VITE_*`).                                                                                                                                                                                    |
| `<list>: "<pattern>" holds a character no variable name has`                                                                                                        | A pattern with a character other than letters, digits, `_` and `*`.                                                                                                                                                                                                            |
| `<list>: "<pattern>" starts with a digit, as no variable name does`                                                                                                 | A pattern no variable name can match.                                                                                                                                                                                                                                          |
| `<list>: "<name>" — * is the only wildcard in env names`                                                                                                            | `?`, `[]` or `{}` in an env name.                                                                                                                                                                                                                                              |
| `<list> only takes names back ("!<name>"), so it lists none`                                                                                                        | `inputs.env` or `exec.env.passThrough` with only `!` entries: add the names or patterns they come from, or drop the list.                                                                                                                                                      |
| `<list>: "<entry>" is no exclusion`                                                                                                                                 | `!` alone or `!!NAME`: write `!` and one name or pattern.                                                                                                                                                                                                                      |
| `exec.env.secret: "!<name>" takes nothing back`                                                                                                                     | `secret` holds exact names: leave the name out.                                                                                                                                                                                                                                |
| `inputs.runtime must be an array of non-empty shell command strings with no NUL`                                                                                    | An entry that is not a string, is blank (whitespace alone runs as a no-op) or holds a NUL.                                                                                                                                                                                     |
| `inputs.workspaceRuntime must be an array of non-empty shell command strings with no NUL`                                                                           | An entry that is not a string, is blank (whitespace alone runs as a no-op) or holds a NUL.                                                                                                                                                                                     |
| `inputs.external must be an array of dependency names`                                                                                                              | A non-array, or an entry that is not a string.                                                                                                                                                                                                                                 |
| `inputs.external: "<entry>" is no dependency name`                                                                                                                  | An empty entry, whitespace, `=`, `..`, a leading `.` or `/`.                                                                                                                                                                                                                   |
| `inputs.external: "<entry>" comes first, so it takes back nothing`                                                                                                  | The list starts with a `!` entry.                                                                                                                                                                                                                                              |
| `inputs.tasks must be an array of non-empty strings`                                                                                                                | An entry that is not a string or is empty, or a bare string for the list.                                                                                                                                                                                                      |
| `inputs.tasks: "<name>" names no task in <task>.dependsOn`                                                                                                          | An exact entry no `dependsOn` entry of its form names.                                                                                                                                                                                                                         |
| `inputs.tasks: every entry is a negation, which selects NOTHING`                                                                                                    | Only `!` entries: a `!` entry only takes back what a positive entry selected.                                                                                                                                                                                                  |
| `invalid inputs.tasks "<entry>": <reason>`                                                                                                                          | A malformed entry (`^`, `a#`, `#x`, `!`, `^a#b`), with the reason.                                                                                                                                                                                                             |
| `cache must be true or false`                                                                                                                                       | `cache: {...}` or `'yes'`: caching is a switch.                                                                                                                                                                                                                                |
| `cache needs outputs — what the task produces, outputs: { files: [...] } ([] for none)`                                                                             | A cached task with no `outputs`.                                                                                                                                                                                                                                               |
| `outputs needs exec — a task with no command writes nothing`                                                                                                        | `outputs` on a group task.                                                                                                                                                                                                                                                     |
| `inputs.stability needs exec — a task with no command runs nothing that could write its inputs`                                                                     | `inputs.stability` on a group task.                                                                                                                                                                                                                                            |
| `inputs.stability must be an object`                                                                                                                                | A bare string (`stability: 'mutable'`).                                                                                                                                                                                                                                        |
| `inputs.stability.strategy must be 'immutable', 'mutable' or 'unchecked'`                                                                                           | Any other value (`'content'`, `false`).                                                                                                                                                                                                                                        |
| `inputs.stability.severity must be 'warn' or 'error'`                                                                                                               | Any other value (`'fail'`, `true`).                                                                                                                                                                                                                                            |
| `outputs must be an object`                                                                                                                                         | Not an object: a string (`outputs: 'dist'`). An array is the row above.                                                                                                                                                                                                        |
| `outputs needs files`                                                                                                                                               | No `files`, as in `outputs: { clean: false }` alone.                                                                                                                                                                                                                           |
| `outputs.files must be an array`                                                                                                                                    | Wrong shape.                                                                                                                                                                                                                                                                   |
| `inputs.files: every entry is a negation, which selects NOTHING`                                                                                                    | Only `!` globs: there is nothing to take back from.                                                                                                                                                                                                                            |
| `inputs.files: "<file>" is taken back by "!<glob>"`                                                                                                                 | A file, a folder's tree, a glob or one brace alternative of it (named `in its alternative`), that a `!` entry wholly covers. The `!` wins wherever it sits, so it never reached the key.                                                                                       |
| `outputs.files: every entry is a negation, which selects NOTHING`                                                                                                   | Only `!` globs: a `!` entry only takes back what a positive glob selected.                                                                                                                                                                                                     |
| `outputs.files: "<file>" is taken back by "!<glob>"`                                                                                                                | A file, a folder's tree, a glob or one brace alternative of it, named as an output that a `!` entry wholly covers: it is never saved, so a hit would leave it missing.                                                                                                         |
| `outputs.files: "<glob>" covers the project's own <file>`                                                                                                           | An output glob that matches the project's own `vx.config.*` (`**`, `*.ts`): the clean before a run would delete it. `!vx.config.ts` takes it back.                                                                                                                             |
| `outputs.files: "<glob>" is under workspace-outputs/`                                                                                                               | A project output inside the folder vx keeps for `outputs.workspaceFiles`: every hit would read it back as a workspace output.                                                                                                                                                  |
| `inputs.files: '!!' is not a double negation`                                                                                                                       | `!!x` keeps only `x` instead of cancelling out. Write `!x` to take it back, or `x` to add it.                                                                                                                                                                                  |
| `exec.timeout of <value> exceeds the maximum timer delay`                                                                                                           | Past 2^31-1 ms a timer fires at once, not never.                                                                                                                                                                                                                               |
| `description must be a string`                                                                                                                                      | `description` is not a string.                                                                                                                                                                                                                                                 |
| `tag "<tag>" <why> — --filter tag:<name> could not name it`                                                                                                         | A tag with surrounding whitespace or a `*`, or ending in `...` or `[<ref>]`: a filter reads those as a pattern, a dependency walk or a git range.                                                                                                                              |

**Unknown fields are refused**, not ignored, at every object level of a config and at the top of `.vx/workspace.ts`. The message names the key and what that level takes.

<details class="vx-deeper" data-level="3">
<summary><span class="vx-deeper-badge vx-deeper-details">Details</span> <span class="vx-deeper-title">Every rule</span></summary>
<div class="vx-deeper-body">

- The levels: the project's top level (`tasks`), the task, `exec`, `exec.env`, `exec.persistent`, `exec.sandbox` and its `allow` / `deny` / `ignore`, `inputs` and `outputs`.
- `plugin: [...]` (singular) in `.vx/workspace.ts` would declare no plugins and run the workspace bare, so it is refused.
- `workspaceFile` (singular) or `timeoutMs`, if dropped silently, would hash the task as if never written, so vx would replay an artifact built from different inputs.
- `env: { set: … }`, if dropped silently, would run the task without its variables.
- `passthrough` on `exec.env` prints `tasks.build.exec.env has unknown field "passthrough"`, then `allowed: define, passThrough, secret`.
- It ends `fix  use passThrough`: the nearest accepted spelling, when one is within two edits.
- `output: ['dist/**']` on a task ends ``fix  use `outputs.files` ``: a key another tool uses names where vx keeps it.
- On a task: `files`, `output`, `dependencies`, `env`, `passThroughEnv`, `persistent`, `continuous`, `interactive` and `outputLogs`.
- Also on a task: `with`, `executor`, `options`, `cwd`, `parallelism`, `configurations`, and `command`, `cmd` or `script`.
- On `exec`: `cmd`, `script`, `cwd`, `args`, `commands`, `parallel` and `shell`.
- Under `inputs`: `globs`, `include`, `patterns`, `exclude` and `ignore`. Under `outputs`: `globs`, `include` and `exclude`.
- `retries`, `timeout` or `files` on the task itself names the level it belongs to (`exec.retries`).
- `persistent: true` names the shape to write: `persistent: {}`.

</div>
</details>

Project-discovery errors:

| Symptom                                                                                                                                | Cause                                                                                                                                   |
| -------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| ``two projects are named "<name>": <dir> and <dir> — give one another `name` in its vx.config``                                        | Two directories got one name: a config's `name`, a plugin's, or the path.                                                               |
| `projects "<name>" (<dir>) and "<name>" (<dir>) are one name written in two Unicode forms`                                             | One name composed and decomposed (`café`): `--filter` and `dependsOn` reach only the one typed the same way.                            |
| `task name "<name>" is "<name>" written in another Unicode form`                                                                       | Two tasks of one project, one name composed and decomposed.                                                                             |
| `tag "<tag>" is "<tag>" written in another Unicode form`                                                                               | Two tags of one project, one name composed and decomposed: `--filter tag:` reaches only one.                                            |
| `pipeline name "<name>" is "<name>" written in another Unicode form`                                                                   | Two pipelines, one name composed and decomposed: `vx pipeline` reaches only one.                                                        |
| `<dir>: a project is named by its path unless named, and this one holds "#" …`                                                         | A path no task name can address: set `name` in its config. `vx lock` names every such project, and every clash, at once.                |
| `<dir>: the directory's name is not valid UTF-8, which no project path may hold — rename it`                                           | A project directory's name has bytes UTF-8 cannot read, shown as `\xNN`.                                                                |
| `` <dir>: "//" names the workspace root — set another `name` ``                                                                        | A config away from the root says `name: '//'`.                                                                                          |
| `` .vx/projects.lock locks <dir>, but its <file> is gone — run `vx lock` ``                                                            | A locked project's config was deleted or renamed.                                                                                       |
| `` <dir> is in submodule <sub>, which is not checked out, but this run needs its <file> — run `git submodule update --init <sub>` ``   | A clone skipped the submodule; `vx lock` would drop the project.                                                                        |
| `.vx/projects.lock locks <dir>, but its <file> is not readable by this user (<code>) — give this user read access…`                    | This user may not open the project's directory.                                                                                         |
| `` .vx/projects.lock has unsupported version <n> (this vx expects 11) — re-run `vx lock` ``                                            | A lock an older vx wrote; a version that is not a number shows quoted (`"10"`), a missing one as `none`.                                |
| `` .vx/dependencies.lock has unsupported version <n> (this vx expects 7) — re-run `vx lock` ``                                         | A dependencies lock an older vx wrote.                                                                                                  |
| `.vx/projects.lock was written by a newer vx (version <n>; this vx reads 11) — upgrade vx`                                             | A lock a newer vx wrote: locking again would write the older version.                                                                   |
| `` <dir> is outside this sparse checkout, so vx lock cannot read its <file> — run `git sparse-checkout add <dir>` ``                   | `vx lock` or `--check` where a sparse checkout left a config out.                                                                       |
| `` <sub> is a submodule not checked out, so vx lock cannot read what the lock holds there — run `git submodule update --init <sub>` `` | `vx lock` or `--check` where the lock holds a project or nested workspace in a skipped submodule.                                       |
| `` .vx/projects.lock: no task #<id> — re-run `vx lock` ``                                                                              | A hand-edited lock names a task line it does not hold.                                                                                  |
| `` .vx/projects.lock holds a line `vx lock` never writes — re-run `vx lock` ``                                                         | A line with no tab, or a name twice.                                                                                                    |
| ``<lock> holds a git merge conflict: run `vx lock`, which writes it anew from the configs``                                            | A merge left conflict markers in `.vx/projects.lock` or `.vx/dependencies.lock`. Resolve the configs and manifests, then run `vx lock`. |
| ``plugin '<name>' adds project <p>, but git ignores <file>, so `vx lock` cannot read it — unignore it or delete it``                   | A `discover` plugin's directory holds a config git ignores: `vx lock`, `--check` and a run naming its task.                             |
| `git ls-files failed (exit <n>) in <dir>: <why>. Run it there to see why.`                                                             | `vx lock` could not list the configs, for example a broken git index.                                                                   |

Core reads no `package.json` or `pnpm-workspace.yaml`; the errors reading them are `@vzn/vx-migrate`'s (its README, "Errors reading the members").

Workspace-config errors:

| Symptom                                                                                                                                                                                                | Cause                                                                                                                                                                                                                            |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `<setting> must be <what its kind takes> (got <value>)`                                                                                                                                                | A setting of the wrong type or out of range: `run.concurrency: 0`, `cache.dir: 42`, `run.schedule: 'fastest'`. A count is a number and a switch a boolean, never a string; the [settings table](#settings) says what each takes. |
| `<setting> takes a duration with its unit, like '<n>ms' or '<n>s' (got <n>)`                                                                                                                           | A bare number for a duration: `run.timeout: 30000`. Write `'30s'`: a unit means `30000` is never read as seconds by mistake.                                                                                                     |
| `<setting> takes a size with its unit, like '<n>KiB' or '<n>B' (got <n>)`                                                                                                                              | A bare number for a size: `cache.store.embeddings: '32'`. Write `'32KiB'`; `0` is refused naming `false`.                                                                                                                        |
| `<setting> of <value> exceeds the maximum timer delay`                                                                                                                                                 | A timer past 2^31-1 ms fires at once, not never. Leave `run.timeout` out for no limit.                                                                                                                                           |
| `<group> must be an object (fields: <fields>)`                                                                                                                                                         | A settings group (`run`, `run.rules`, `cache.store`, `watch`, …) that is not an object.                                                                                                                                          |
| `cache must be an object like { dir, policy }; a task caches through its own cache in its project's vx.config`                                                                                         | `cache: true` in the workspace file. A task turns its cache on with its own `cache: true` in its project's vx.config.                                                                                                            |
| `cache.dir holds a NUL, which no path can carry`                                                                                                                                                       | No path can hold a NUL.                                                                                                                                                                                                          |
| `baseBranch must be a branch name like 'main'`                                                                                                                                                         | Not a string, empty, or holding whitespace, a NUL, `..` or one of `~^:?*[\`; or starting with `-`, which git would read as an option.                                                                                            |
| `plugins must be an array of plugin objects`                                                                                                                                                           | Wrong shape.                                                                                                                                                                                                                     |
| `plugins[<i>] must be an object`                                                                                                                                                                       | A non-object entry. A string (`'@acme/plugin'`) adds that a plugin is what its package's function returns, not a module name.                                                                                                    |
| `plugins[<i>] must come from definePlugin(import.meta, { … })`                                                                                                                                         | A plain object where a plugin goes: a plugin's name is its package name, and only `definePlugin` sets it.                                                                                                                        |
| `plugins[<i>] is a Promise — await the factory that returns the plugin`                                                                                                                                | An async plugin factory called without `await` (`plugins: [later()]`).                                                                                                                                                           |
| `plugins[<i>] is plugins[<j>] again (plugin '<name>') — declare a plugin once`                                                                                                                         | One plugin instance listed twice (two presets sharing it): its setup, handlers and telemetry would run twice. Two instances of one package stay two plugins.                                                                     |
| `plugins[<i>].name overrides the package name`                                                                                                                                                         | A `name` set over `definePlugin`'s result: drop the field.                                                                                                                                                                       |
| `plugins[<i>].<capability> of plugin '<name>' must be a function`                                                                                                                                      | A capability key holding something that is not a function.                                                                                                                                                                       |
| `plugins[<i>] (plugin '<name>') must contribute at least one of config/discover/project/graph/key/fingerprint/measures/schedule/admit/executor/sandbox/cache/telemetry/output/setup/commands/teardown` | A plugin object with no capability.                                                                                                                                                                                              |
| `plugin '<name>' declares '<key>', which is no plugin hook`                                                                                                                                            | A key on a plugin that names no hook (`excutor`, `setUp`): it would never be called. The nearest hook is hinted.                                                                                                                 |
| `<file> has unknown field "<key>"`                                                                                                                                                                     | A typo or a key vx does not take at the top level (`plugin`). The hint names the nearest spelling, or where vx keeps a key from another tool's config (see below).                                                               |
| `plugin '<name>' declares command '<verb>', a core verb — core verbs cannot be shadowed`                                                                                                               | A plugin verb a core verb would always match first, so it could never run.                                                                                                                                                       |
| `plugin '<name>' declares command '<verb>', which is not a word — a verb is a letter or digit, then letters, digits, ':', '.', '_' or '-'`                                                             | A verb like `--version`, `''` or `a b`: vx reads a flag first, an empty word is no verb, and `vx completions` writes verbs unquoted into a shell script.                                                                         |
| `plugins '<a>' and '<b>' both declare command '<verb>' — a verb has one owner`                                                                                                                         | Two packages on one verb: the first would hide the second. Plugins of one package are one owner, and the first declared runs.                                                                                                    |
| `plugins[<i>].fingerprint of plugin '<name>' must be { files: [name, …], affected: function, extraFiles?: function, digests?: function }`                                                              | A fingerprint claim without its file list or its `affected` answer, or with an `extraFiles` or `digests` that is not a function.                                                                                                 |
| `plugin '<name>' claims fingerprint file "<file>", which is not a file name at the workspace root`                                                                                                     | A claim that names a path, or nothing: a claim is a bare file at the root (`vx watch` does not watch the root recursively).                                                                                                      |
| `plugins '<a>' and '<b>' both claim fingerprint file '<file>' — a file has one claimant`                                                                                                               | Two plugins keying the same lockfile: the key would fold both, and `--affected` could ask only one.                                                                                                                              |
| `plugin '<name>' claims fingerprint file '<file>' twice (plugins[<i>] and plugins[<j>]) — a file has one claimant; declare the plugin once`                                                            | One plugin package declared twice (`plugins: [bun(), bun()]`).                                                                                                                                                                   |

<details class="vx-deeper" data-level="3">
<summary><span class="vx-deeper-badge vx-deeper-details">Details</span> <span class="vx-deeper-title">Keys from other tools' configs</span></summary>
<div class="vx-deeper-body">

- `defaultBase: 'main'` in `.vx/workspace.ts` is refused, naming `baseBranch`: a key another tool's config uses names where vx keeps it.
- In `.vx/workspace.ts`: `pipeline`, `tasks`, `targetDefaults`, `namedInputs`, `globalEnv` and `globalDependencies`.
- Also `remoteCache`, `parallel`, `cacheDirectory`, `defaultBase`, `tasksRunnerOptions` and `globalPassThroughEnv`.
- Also `packages`, `workspaces` and `projects` (a project is a directory holding a `vx.config`), and `ignore`, `catalog`, `npmClient`, `remote` and `env`.
- In a project's vx.config: `targets`, `extends`, `implicitDependencies`, `scripts`, `pipeline`, `namedInputs`, `root`, `sourceRoot` and `projectType`.
- `dependsOn`, `inputs`, `outputs`, `cache`, `exec`, `description` or `env` at a project's top level is one level too high: the message names `tasks.<name>.<key>`.

</div>
</details>
