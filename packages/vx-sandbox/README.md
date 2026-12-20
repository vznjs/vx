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

Without it, `vx lock` refuses a task that sets `exec.sandbox`. `vx info` says whether this machine can sandbox.

The full guide, every grant and the report: [Sandboxing](https://vznjs.github.io/vx/docs/sandboxing/).

## Requirements

| Platform | Needs                                                                                                    |
| -------- | -------------------------------------------------------------------------------------------------------- |
| Linux    | `bubblewrap` (`bwrap`), `socat`, `strace` and `ripgrep` (`rg`). `@vzn/vx-sandbox install` installs them. |
| macOS    | The system sandbox, built in.                                                                            |

## Set up a machine

A sandboxed task needs the OS sandbox on the machine that runs it. One
step before vx runs sets it up:

```yaml
# GitHub Actions
- run: npx @vzn/vx-sandbox install
```

```yaml
# GitLab CI: keep the packages where its cache can
script:
  - npx @vzn/vx-sandbox install --debs .vx-setup-debs
```

- On Linux the sandbox is bubblewrap, socat, strace and ripgrep, with
  bwrap allowed its user namespaces.
- On macOS the sandbox is built in and the step does nothing.
- The step installs what is missing, by apt-get with sudo, or apk. It
  refreshes only the distribution's own package index, and changes no
  apt source.
- It lets bwrap make user namespaces where AppArmor restricts them
  (Ubuntu 24+).
- Ubuntu 26's `bwrap-userns-restrict` profile is replaced, as it strips
  the namespace the sandbox nests.
- It starts a sandbox to prove it works, failing the step if it cannot.
  In a container (a Docker build forbids user namespaces) it says so and
  still succeeds.

### Keep the packages between jobs

`--debs <dir>` is where the fetched packages stay (default
`~/.cache/vx/setup-debs`). Cache that folder with your CI's own cache, keyed by the runner
image; the command keeps no key and writes no CI output.

```yaml
# GitHub Actions
- id: debs
  run: echo "key=vx-setup-debs-$RUNNER_OS-$RUNNER_ARCH-$ImageOS-$ImageVersion" >> "$GITHUB_OUTPUT"
- id: restore
  uses: actions/cache/restore@v5
  with:
    path: ~/.cache/vx/setup-debs
    key: ${{ steps.debs.outputs.key }}
    restore-keys: vx-setup-debs-${{ runner.os }}-${{ runner.arch }}-
- run: npx @vzn/vx-sandbox install --debs ~/.cache/vx/setup-debs
- if: steps.restore.outputs.cache-hit != 'true' && github.ref == 'refs/heads/main'
  uses: actions/cache/save@v5
  with:
    path: ~/.cache/vx/setup-debs
    key: ${{ steps.debs.outputs.key }}
```

- When the folder holds the packages, they install with no index fetch.
- They are fetched again when they do not install (an older image's) or
  leave a tool missing.
- The folder holds a `*` `.gitignore`, so no task's inputs read it.
- The packages install as root with `dpkg -i`, which checks no
  signature: save that cache only from your own default branch.

### In a Docker image

The same command runs in a Dockerfile: as root, with no vx and no
workspace.

```dockerfile
FROM node:24
RUN npx @vzn/vx-sandbox install
```

It is this package's own bin, as `playwright install` is Playwright's.
It imports nothing from vx and needs no Bun. vx has no `setup` verb.

## Environment

- `HOME`, `PATH`: where the helpers and the task's home stores live.
- `XDG_CACHE_HOME`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`: move the home stores the sandbox walls off; `XDG_CACHE_HOME` also holds the copied helpers.
- `CLAUDE_CODE_TMPDIR` (or `CLAUDE_TMPDIR`): the private directory for task temp folders and sockets.
- `JAVA_TOOL_OPTIONS`: kept as the task's own, beside the sandbox's proxy flags.
- `VX_DEBUG_STRACE=1`: trace with strace instead of the observer.

## How it works

The plugin gives vx one object, `sandbox`, that vx calls for each sandboxed attempt. Core decides when a task is sandboxed and what its grants mean.

The plugin wraps the command, runs it and reads back what the sandbox refused. On Linux its own seccomp observer (`src/observe/`) reports refused reads and writes.
