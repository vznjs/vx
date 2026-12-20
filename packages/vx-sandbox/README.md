# @vzn/vx-sandbox

Website: <https://vznjs.github.io/vx/> · this plugin: <https://vznjs.github.io/vx/plugins/vx-sandbox/> · source: <https://github.com/vznjs/vx>

The sandbox plugin for [`@vzn/vx`](https://vznjs.github.io/vx/). It runs each task that declares `exec.sandbox` in a box: the task sees only the files and hosts you grant, and vx names every one it reached for outside them.

Core holds the config (`exec.sandbox`, fully typed) and depends on no sandbox. This plugin runs it: bubblewrap on Linux, the system sandbox on macOS, through [`@anthropic-ai/sandbox-runtime`](https://www.npmjs.com/package/@anthropic-ai/sandbox-runtime).

## Usage

```sh
bun add -d @vzn/vx @vzn/vx-sandbox
```

```ts
// .vx/workspace.ts
import { defineWorkspace } from '@vzn/vx/config'
import { sandbox } from '@vzn/vx-sandbox'

export default defineWorkspace({
  plugins: [sandbox()],
})
```

Then sandbox a task:

```ts
exec: {
  command: 'vite build',
  sandbox: {
    allow: {
      read: ['.'],
      write: ['dist/'],
    },
  },
},
```

`sandbox()` takes no options. A workspace declares one sandbox plugin.

Without it, vx runs each task as written, without its sandbox. `vx info` says whether this machine can sandbox.

The full guide, every grant and the report: [Sandboxing](https://vznjs.github.io/vx/docs/sandboxing/).

## Requirements

| Platform | Needs                                                                                             |
| -------- | ------------------------------------------------------------------------------------------------- |
| Linux    | `bubblewrap` (`bwrap`), `socat`, `strace` and `ripgrep` (`rg`). `vx setup sandbox` installs them. |
| macOS    | The system sandbox, built in.                                                                     |

## Set up a machine: `vx setup sandbox`

A sandboxed task needs the OS sandbox on the machine that runs it. One
step before vx runs sets it up:

```yaml
# GitHub Actions
- run: bun vx setup sandbox
```

```yaml
# GitLab CI: keep the packages where its cache can
script:
  - bun vx setup sandbox --debs .vx-setup-debs
```

- On Linux the sandbox is bubblewrap, socat, strace and ripgrep, with
  bwrap allowed its user namespaces.
- On macOS the sandbox is built in and the step does nothing.
- The step installs what is missing, by apt-get with sudo, or apk.
- It lets bwrap make user namespaces where AppArmor restricts them
  (Ubuntu 24+).
- Ubuntu 26's `bwrap-userns-restrict` profile is replaced, as it strips
  the namespace the sandbox nests.
- It proves bwrap starts a sandbox, failing the step if it cannot.

The packages it fetched stay in `~/.cache/vx/setup-debs`, or in
`--debs <dir>`, for the job's cache to keep.

<details>
<summary>Details: reusing the fetched packages</summary>

- When that directory holds the packages, they install with no index
  fetch.
- They are fetched again when they do not install (an older image's) or
  leave a tool missing (one that image had already).
- The directory holds a `*` `.gitignore`, so no task's inputs read it.
- Where `GITHUB_OUTPUT` is set, the step's outputs are `fetched` and
  `key`. So a cache step saves only what it fetched.
- `key` is `vx-setup-debs-<RUNNER_OS>-<RUNNER_ARCH>-<image>-<version>`,
  the runner image's, which the restore prefix below finds.

</details>

Save only from the default branch's own runs:

- The restored debs install as root with `dpkg -i`, which checks no
  signature.
- A restore takes the newest key of the prefix.
- So a pull request's code saving there would reach every later job.

```yaml
- uses: actions/cache/restore@v5
  with:
    path: ~/.cache/vx/setup-debs
    key: vx-setup-debs-${{ runner.os }}-${{ runner.arch }}
    restore-keys: vx-setup-debs-${{ runner.os }}-${{ runner.arch }}-
- id: setup
  run: bun vx setup sandbox
- if: steps.setup.outputs.fetched == 'true' && github.ref == 'refs/heads/main'
  uses: actions/cache/save@v5
  with:
    path: ~/.cache/vx/setup-debs
    key: ${{ steps.setup.outputs.key }}
```

The verb is this plugin's: it exists where `sandbox()` is declared. Core
has no `setup` verb.

## Environment

- `HOME`, `PATH`: where the helpers and the task's home stores live.
- `XDG_CACHE_HOME`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`: move the home stores the sandbox walls off; `XDG_CACHE_HOME` also holds the copied helpers.
- `CLAUDE_CODE_TMPDIR` (or `CLAUDE_TMPDIR`): the private directory for task temp folders and sockets.
- `JAVA_TOOL_OPTIONS`: kept as the task's own, beside the sandbox's proxy flags.
- `VX_DEBUG_STRACE=1`: trace with strace instead of the observer.
- `GITHUB_OUTPUT`, `RUNNER_OS`, `RUNNER_ARCH`: `vx setup sandbox` on GitHub Actions writes its cache key.

## How it works

The plugin gives vx one object, `sandbox`, that vx calls for each sandboxed attempt. Core decides when a task is sandboxed and what its grants mean.

The plugin wraps the command, runs it and reads back what the sandbox refused. On Linux its own seccomp observer (`src/observe/`) reports refused reads and writes.
