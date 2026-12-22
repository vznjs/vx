# The real Turbo repos vx was benched on

Every repository `turbo-repo.sh` has been run against, with the exact
revision, toolchain, scope and every adjustment the bench made to the
repository — so the tables in `docs/benchmarks.md` can be re-run, and
so nobody mistakes a bench-side change for the plugin's own mapping.
The rule for adjustments: a change is made only when the repo's own
config cannot run here as shipped, or when it handicaps one tool for a
reason that has nothing to do with the runner; every one is named.

## Native config overlays (2026-11-10)

The rows below ran vx through `turbo()` / `nx()`. The repos here run on
native vx config instead, written by hand to mirror each `turbo.json`
and kept in this directory as an overlay: `real/<name>/` mirrors the
repo's tree (`.vx/workspace.ts`, a `vx.config.ts` per project, a
preset beside them). `nightly.ts` clones the repo at the pinned SHA,
installs it, copies the overlay over the clone, links the plugin
packages `.vx/workspace.ts` imports (`@vzn/vx-lockfile`) from this
checkout, and runs `turbo-repo.sh`; `--json <file>` writes each repo's
row, best of N interleaved reps per arm, into `real-repos.json`'s shape.
Each overlay is a nested workspace here, so this repo's lock lists it
and no config in it is a project of this workspace.

Each `.vx/workspace.ts` declares `pnpm()`: vx keys a task on its own
dependency closure where Turbo keys every task on the lockfile. Each
benched task declares exactly `turbo.json`'s outputs, so a restore
writes the same files under both tools; where `turbo.json` caught less
input, the overlay names more, and each case is named per repo.

### solidjs/solid — b25c557754f2ced0d86490e6dbfded9b1745b663

pnpm 9.15, Turbo 2.10.10. Benched: `build` on the whole workspace, 4
tasks (`solid-js#build`, `#types`, `#link`, `solid-element#build`).

- Mapped: every `turbo.json` task — `build`, `types`, `link`, `test`,
  `test-types`, `coverage` of solid-js, `solid-element#build`,
  `test-integration#test`, `babel-preset-solid#test`. Not mapped:
  `solid-ssr`, whose scripts are examples no turbo task names.
- Outputs are `turbo.json`'s, no more: `solid-element#build` declares
  none (both tools cache its log, and a restore leaves no `dist`), and
  `types` names neither ignored `jsx.d.ts` it copies into sources.
  Naming them made vx's restore write three artifacts to Turbo's two
  (2026-11-10). Each task reads the root `tsconfig.json`
  (`workspaceFiles`).
- Commands are the scripts' own steps, not `npm-run-all -nl types:*`:
  run outside a package manager, npm-run-all starts each of the eleven
  steps through npm, and `types` took 40.6 s against 31.0 s as one
  `&&` command. The `rimraf` steps go, as vx clears declared outputs
  before a task runs. Turbo runs the scripts through pnpm as shipped.
  With the scripts as shipped, vx lost all three arms (cold 44.2 s
  against 41.7 s, 2026-11-10).

### vueuse/vueuse — efdd69a1481205051e85d9c815eaa5840237f2d1

pnpm 11.25, Turbo 2.10.12. Benched: `build` on the whole workspace, 12
tasks (11 package builds and `@vueuse/metadata#update`).

- Mapped: `build` of the 11 packages, `@vueuse/metadata#update`. Not
  mapped: `//#docs:build:vitepress` (the docs site) and
  `@vueuse/skills#update` (writes the tracked root `skills/`).
- **turbo.json edited, for both tools:** `build` depends on
  `@vueuse/metadata#update`. The root `tsdown.config.ts` imports the
  `index.json` that task writes, so on a clean tree any build may start
  before it exists; the overlay's `turbo.json` replaces the repo's.
- **packages/metadata/turbo.json edited, for Turbo's benefit:**
  `!$TURBO_ROOT$/packages/*/dist/**` and `!$TURBO_ROOT$/packages/*/.turbo/**`
  added to `update`'s inputs. Its explicit `$TURBO_ROOT$/packages/<p>/**/*`
  globs match ignored files, so each build's `dist` and Turbo's own run
  log re-keyed `update` and, through the edge above, every build: Turbo's
  no-op rebuilt all 12 (20.7 s, 2026-11-10). With the edit, 12 of 12 hit.
  vx's `workspaceFiles` leave ignored files out.
- A build reads its workspace dependencies as sources through the root
  tsconfig's `paths`, so their directories are its inputs
  (`workspaceFiles`), not their builds; no build waits on another.
- `@vueuse/metadata#update` writes each function's last commit time
  (`git log -1 --format=%at`) into `index.json`: a commit alone changes
  its output, which no file input sees. Cached as turbo.json caches it,
  under both tools, so a hit after a commit keeps the older times.

### t3-oss/create-t3-turbo — 8f945b7bb3bfb3ca8358d48b1ff0214079bc11ee

pnpm 10.19, Turbo 2.5.8. Benched: `build` over `./packages/*`, 3 tasks
(`@acme/api`, `@acme/db`, `@acme/validators`).

- Mapped for `packages/*` and `tooling/*`: `topo` (a keyed group),
  `build`, `typecheck`, `lint`, `format`, with `globalEnv` as each
  task's keyed and passed env. Not mapped: the three apps (`nextjs`,
  `expo`, `tanstack-start`) and the uncached, persistent or
  interactive tasks (`dev`, `clean`, `push`, `studio`, `ui-add`).
- `turbo.json` gives `build` and `typecheck` one output,
  `.cache/tsbuildinfo.json`; vx refuses two tasks on one path, so
  where a package has a build, the build owns it, and that package's
  typecheck writes `--tsBuildInfoFile .cache/typecheck.tsbuildinfo.json`,
  declared as its own output.
- Only `build` is benched: `@acme/auth` and `tooling/*` typecheck,
  lint and format every `.ts` in the package, the overlay's
  `vx.config.ts` among them, which imports `@vzn/vx/config` the repo
  does not install (under either tool).

### withastro/astro — 8be33a10179e4fb7f5fe9dbb3357322068a5f9d5

pnpm 11.13, Turbo 2.10.2. Benched: `build` over the filters of the
repo's own `build` script (`astro create-astro @astrojs/* astro-vscode
@benchmark/*`), 32 tasks (31 builds and `astro#prebuild`).

- Mapped: `build` of the 31 packages and `astro#prebuild`, with
  `turbo.json`'s inputs, outputs and `passThroughEnv` (keyed too: a
  bundler may write either into its output). Not mapped: `build:ci`,
  `test`, the examples.
- **turbo.json edited, for Turbo's benefit:** `!dist/**/*` and
  `!src/**/*.prebuilt*` added to the inputs of `prebuild`, `build` and
  `build:ci`. As shipped, `inputs: ["**/*", …]` matches ignored files,
  so each package's own outputs are in its hash and Turbo's run after
  a restore rebuilt all of them (2026-09-11). The overlay's
  `turbo.json` replaces the repo's.
- vx refuses a task whose inputs match another task's outputs:
  `prebuild` leaves out `dist/`, and `build` leaves out the prebuilt
  sources, which reach its key through `prebuild`'s.
- `astro#build` is its script without the leading `pnpm run prebuild`:
  the task already depends on `astro#prebuild`. Turbo runs it as
  shipped, prebuild twice.
- A build reads `configs/` (the tsconfig bases) and `scripts/`
  (`astro-scripts`, which has no build to depend on): both are
  `workspaceFiles`. Every config is `vx.config.mjs`: the builds end in
  `tsc -b`.

### medusajs/medusa — 56c136f02adec65d6a33f84ca6133ac9288c1ae3

yarn 3 (the repo's own release), Turbo 1.13. Benched: the repo's own
`build` script (`build` and `build:plugin`, `--concurrency=100%`), 83
tasks, both tools at the box's four cores.

- Mapped: each package's `build` script after its dependencies' builds,
  `dist/**` and `.medusa/**` out (turbo.json's `*/**` and `.medusa/**`
  less `src` and `node_modules`), and `build:plugin` after
  `@medusajs/medusa#build`, whose CLI it runs. Every tsconfig extends the
  root's `_tsconfig.base.json`: a `workspaceFiles` input.

### unocss/unocss — 74939def285312ac1376cdc648ff2881e7899d24

pnpm 12, Turbo. Benched: `build` over the repo's own filter
(`./packages-*/*`), 42 tasks.

- Mapped: `build` of the 42 packages that have the script, each its own
  command (`tsdown`, and `tsx scripts/copy.ts` for `@unocss/reset`) after
  its dependencies' builds, `dist/**` out. Not mapped: `build-post`
  (`@unocss/inspector`'s `vite build`, which `turbo run build` does not
  run either), `dev`, the docs and playground.
- The tsdown configs import the root `alias.ts`, which points into
  `virtual-shared/`: with the root `tsconfig.json`, `workspaceFiles`
  inputs (turbo.json's `globalDependencies`).
- `@unocss/reset`'s script copies its stylesheets beside the package:
  the task's outputs are `normalize.css` and `sanitize/**`, where
  turbo.json's `dist/**` holds none of them.
- `@unocss/vscode`'s `update` step writes `README.md` again each build,
  the same bytes: `inputs.stability.strategy: 'mutable'`.
- The root `package.json` installs the `unocss` package. It is the
  root's dependency only (#5346); when all 41 other builds waited for it,
  cold lost to Turbo.

### payloadcms/payload — 06f05f7db3db5a2a7a97e76402cc5e3f949127c7

pnpm 10, Turbo 2.10.4. Benched: `build` over the repo's own `build:all`
filters (`!blank !blank-tanstack !website !ecommerce`), 45 tasks.

- Mapped: `build` of the 45 packages, each its own script after its
  dependencies' builds, `dist/**` out. Not mapped: `lint`, `test`, the
  templates.
- Both tools run with `NODE_OPTIONS=--max-old-space-size=8192`:
  `payload#build` bundles its types with rollup, which outgrows Node's
  default heap on this box under either. The task passes the variable
  through.
- Every tsconfig extends the root's `tsconfig.base.json`: a
  `workspaceFiles` input. Every config is `vx.config.mjs`: the builds
  type-check each `.ts` beside them.
- 14,484 output files, the most of any repo here: its no-op is the
  measure of how a hit's files are proved (#5338).
- The root `package.json` installs six workspace packages. They are the
  root's dependencies only (#5346); when every build waited for each,
  cold was 116 s.
- The longest chain (`payload`, `ui`, `richtext-lexical`) is 91 s of the
  run. Ten workers on four cores slow it: vx 96 s at 10, 91 s at its
  default of 4.

### calcom/cal.com — 569a389e84320a8036a2545f3f656f3123bd08f9

yarn 4.12 (the repo's own release, node-modules linker), Turbo 2.7.1.
Benched: `build` over the repo's own `build` filter (`@calcom/web...`),
13 tasks, 3 workers.

- Mapped: the 13 tasks that have a command, each its package's script
  with turbo.json's inputs, outputs and `env`, and the 311 `globalEnv`
  names keyed and given to every task. Three are uncached, as in
  turbo.json (`@calcom/prisma#build` and `#post-install`,
  `@calcom/embed-core#build`), and run on every arm under both tools,
  about 12 s. Not mapped: `lint`, `type-check`, the other apps.
- `@calcom/prisma#post-install` generates into its own package and
  `prisma format` writes `schema.prisma` back unchanged: its inputs
  leave the generated folders out, with `inputs.stability` `mutable`.
- Dependencies are named, not `^build`: of the 25 projects in the
  filter 14 have no build, and the 13 tasks are the other 11's.
- `@calcom/app-store-cli#build` reads the apps' folders and writes the
  generated indexes beside them: `inputs.workspaceFiles` and
  `outputs.workspaceFiles`. `@calcom/web#build` leaves out
  `public/app-store/**`, which `copy-app-store-static` writes and keys.
- **turbo.json edited, for Turbo's benefit:** `globalPassThroughEnv`
  added with `NODE_OPTIONS` and a box's proxy variables; the preset
  passes the same names. `next build`'s type check outgrows Node's
  default heap (the harness raises it for both), and behind a proxy
  the two `npx shx` of the embed builds waited 74 s each for a
  registry they could not reach, under either tool.
- `.env` is the repo's `.env.example` with `SKIP_DB_MIGRATIONS=1` and
  the two secrets `next.config.ts` refuses empty, linked into
  `apps/web` (`prepare` in repos.ts).

### resend/react-email — 1531a395bf8e8e6dd3b61a7ce9afd03551c5b18b

pnpm 11.0, Turbo 2.9.14. Benched: `build` over `./packages/*`, the
repo's own `release:build`, 4 tasks (`@react-email/render`,
`react-email`, `@react-email/editor`, `@react-email/ui`).

- Mapped: `build` of the four packages, with `globalEnv` as each
  task's keyed and passed env. Not mapped: the apps, the benchmarks,
  the playground, and `postbuild`, a script no package has.
- Each tsconfig extends the `tsconfig` package, which has no build to
  depend on, so its files are every build's `workspaceFiles`.
- `@react-email/ui`'s config is `vx.config.mjs`: its `next build`
  type-checks every `.ts` under the package and the repo does not
  install `@vzn/vx`, so a `.ts` config failed the build under both
  tools (2026-11-18).

### TanStack/query — 817bd0265931aec96a2140d12010f05795160310

pnpm 12.4, Nx 23.2.1 (`NX_DAEMON=false`, `NX_NO_CLOUD=true`). Benched:
`build` minus `examples/**` and `integrations/**`, the repo's own
`build:all`, 25 tasks, both tools at the repo's `parallel: 5`.

- Mapped: `build` of the 25 packages that have one. Inputs are
  `nx.json`'s `production` (no `*.md`, `tests/`, `eslint.config.js`)
  plus `sharedGlobals`; outputs are `build` and `dist`.
- Nx's `^production` reaches every dependency's sources. A
  dependency's build folds them into the key; the two packages with
  no build, `query-test-utils` and `query-codemods`, are named as
  `workspaceFiles` where a package depends on them.
- `react-query` and `preact-query` run `pnpm build:tsdown && pnpm
build:codemods` as the two commands themselves. Nx runs the scripts
  through pnpm as shipped.

### refinedev/refine — 2352eb5b6539e2f39ad9aef652279ad1dcf2c467

pnpm 9.4, Nx 18.2.2 under lerna. The install is `packages/**` and the
root (`CYPRESS_INSTALL_BINARY=0`); the 169 examples are never run.
Benched: `build` of the 35 library packages, both tools at Nx's
default of 3. Out of both tools: the two Next apps, `refine-ui` (its
`next build` fetches Google Fonts) and `live-previews` (one 280 s
`next build` that would be the whole cold arm).

- Mapped: `build` of the 35 packages, outputs `.next`, `build` and
  `dist` as `nx.json` has them. Every tsup config imports plugins from
  `packages/shared/`, which is no project, and every tsconfig extends
  the root's: both are every build's `workspaceFiles`.
- `devtools-server`'s `pnpm build:client && tsup && …` is one command.
  Nx also has `build:client` as a target of its own on the same
  `dist`; vx refuses two cached tasks on one output path.
- `codemod`'s config is `vx.config.mjs`: its build is `tsc -p
tsconfig.json`, which compiled a `.ts` config and failed under both
  tools (2026-11-18).

### novuhq/novu — fd04f7cd09658ceef541e41ef9db664f5f91afa0

pnpm 11.0.9, Nx 21.3.11. Benched: `build` minus `nextjs` and `nestjs`,
the repo's own `build`, 37 tasks (36 builds and
`@novu/api-service#build-metadata`), both tools at the repo's
`parallel: 4`.

- Mapped from the task graph Nx plans (`nx run-many -t build
--graph`): each project's `build` with the outputs its target
  resolves to (`dist` and `build`; `lib` too for the worker; none for the
  enterprise packages, whose sources the public repo leaves out, so their
  builds write nothing; the in-place emit of `libs/internal-sdk`),
  keyed on the project, the root `tsconfig.json` and `node --version`
  (`sharedGlobals`).
- A build is `pnpm run build`, as Nx's `nx:run-script` runs it: the
  scripts lean on pnpm's `pre`/`post` hooks and call each other. The
  api's two `nx:run-commands` targets are their commands.
- Every config is `vx.config.mjs`: several builds are a bare `tsc`
  over the package.
- Nx reruns the six enterprise `build`s (`node ./check-ee.mjs`) on
  every run, 31 of 37 hits; vx hits all 37.

### TanStack/router — f021f6d1c6dce6c9b54d70766f1d636d8fd9e184

pnpm 11.21, Nx 23.2.0. The install is `packages/**`, `benchmarks/**`
and the root. Benched: `build test:build` minus `examples/**` and
`e2e/**`, 85 tasks (43 + 42), both tools at the repo's `parallel: 5`.

- Mapped from the task graph Nx plans: `build` with `nx.json`'s five
  output directories and `buildProduction` inputs (the project and
  `sharedGlobals`), `test:build` after its own `build` with no
  outputs, and `@benchmarks/bundle-size#build` with the two scripts
  and three outputs its target names.
- Commands are the scripts themselves (`vite build`, `publint --strict
&& attw …`); none calls pnpm. Nx runs them through pnpm as shipped.
- Every config is `vx.config.mjs`: two builds end in `tsc --noEmit`.

### strapi/strapi — d2cae5fcc806877a1fd89dbb4e50a3d40d207e52

yarn 4.18 (the repo's `yarnPath`), Nx 20.8. Benched: the repo's own
`build` script, `build:code` and `build:types` of the 37 packages that
have them, 73 tasks, both tools at nx.json's `parallel: 8`.

- Mapped: nx.json's `build:code` (no `dependsOn`, `rollup -c`) and
  `build:types` (after the dependencies' `build:types`, `tsc
--emitDeclarationOnly`), each the package script's own command with
  `run -T` dropped. Both write `dist/`: `build:types` declares
  `dist/**/*.d.ts` and `.d.ts.map`, `build:code` the rest. The root
  `rollup.utils.mjs` (nx.json's `production`) is a `workspaceFiles` input.
- A `run-p` of several `tsc` runs is one command that starts them at
  once and fails when any fails: their projects share `dist/shared/`, so
  they cannot be separate tasks.

## The `turbo()` / `nx()` runs

Every run below predates 2026-09-29 and ran vx without a lock, each
config evaluated per run. A vx run now loads configs only from
`.vx/projects.lock`, so both scripts take `vx lock` once before the arms; a
re-run says so.

Box for every run below: this container — 4 cores, 16 GB of which the
session's memory cgroup allows 13.3 GiB (`memory.limit_in_bytes`; a
process over it is OOM-killed, see n8n), Linux 6.18 (Firecracker), ext4
on a virtio disk that was 92% full (its file creates alternate between
~30 µs and ~400 µs per file; the medians of three interleaved reps are
the defence). Bun 1.4.2; vx compiled from
this branch with `bun build --compile --minify --bytecode --format=esm --splitting`; Turbo is
each repo's own devDependency, run through `node_modules/.bin/turbo`
with the repo's root `node_modules/.bin` on PATH (what its own
`yarn build` / `pnpm build` would give it), `--no-daemon`. Each tool
at its own default worker count (Turbo 10, Nx 3, vx the core count), as
a user types it, unless the repo's own script or config sets one: then
both run at that; the wide sets at 3 (below). Full artifact cleanup before a
cold and a restore arm: every git-ignored path except `node_modules`,
`.yarn`, `.husky`, `.env*`, `.vx` and `.turbo` (the two caches, wiped
separately for a cold arm). Each arm's output is kept as
`.vx-bench-<tool>-<arm>.log` beside the repo.

## solidjs/solid — b25c557 (2026-09-10)

pnpm 9, Turbo 2.10.10, Node 22. `.vx/workspace.mjs`: `turbo()` only.
Scope: the whole workspace. `build` = 4 executed tasks, `test test-types`
= 7. No adjustments. First harness (dist-only wipe, no `noop2`).

## withastro/astro — 8be33a1 (2026-09-10)

pnpm 10 (11.13 in the box), Turbo 2.10.2, Node 22.22. Scope: the
filters of the repo's own `build` script — `astro create-astro
@astrojs/* astro-vscode @benchmark/*` (553 workspace members, 32 with a
`build`). `build` = 32 tasks; wide set `build test` = 55.

- `.vx/workspace.mjs`: `turbo()` only.
- **turbo.json edited, for Turbo's benefit:** `!dist/**/*` and
  `!src/**/*.prebuilt*` added to the `inputs` of `build`, `build:ci`
  and `prebuild`. As shipped, `inputs: ["**/*", …]` is an explicit
  glob, which Turbo matches against the filesystem gitignore or not, so
  each package's own outputs are in its hash: Turbo's first run after a
  restore rebuilt all 32 (59.6 s) and, 19 builds not being
  byte-reproducible, the run after that rebuilt those 19 (48.8 s, 13
  cached), forever. Probed with `--dry --format json`: one byte appended to a
  gitignored `dist/index.js` changes the hash. vx excludes a task's
  declared outputs from its inputs on the same config.
- The wide set (`build test`, 55) is dropped: `test` depends on `^test`
  only and the tests import their package's `dist`, so a cold tree fails
  under both tools (three own-`dist` tests under Turbo; under vx the
  cross-package `@astrojs/language-server#test` and `@astrojs/ts-plugin#test`,
  which downloads VS Code through the proxy).
- The first harness's `dist`-directory wipe deleted a TRACKED fixture
  file, `packages/astro/e2e/fixtures/cloudflare/packages/my-lib/dist/index.js`,
  which stays deleted in the bench tree (it is an e2e fixture, outside
  every scoped task's inputs).

## payloadcms/payload — 06f05f7 (2026-09-10)

pnpm 10, Turbo 2.10.4, Node 22.22. Scope: the repo's own `build:all`
filters — `!blank !blank-tanstack !website !ecommerce` (the four
templates). `build` = 45 tasks; wide set `build lint` = 89.

- `.vx/workspace.mjs`: `turbo()` only.
- No adjustments. Two things the repo taught the harness: 42
  `tsconfig.tsbuildinfo` files live in the package roots, and a wipe of
  `dist` alone made the next incremental tsc skip its declaration emit
  (TS6305 in every dependant, under either tool); and `@payloadcms/ui`
  has 535 output directories, over vx's former 256-directory snapshot
  cap.

## medusajs/medusa — 56c136f0 (2026-09-10)

yarn 3.2.1 (`nodeLinker: node-modules`, `nmMode: hardlinks-global`,
`checksumBehavior: ignore` — the lockfile's checksums did not match
the registry mirror here), Turbo 1.13.4 (a `pipeline` turbo.json),
Node 22.22. Scope: the whole workspace, `build build:plugin` with
`--concurrency=100%` for both tools, as the repo's own `build` script
runs it. 83 tasks; wide set `build build:plugin test` = 157. 24k
tracked files.

- `.vx/workspace.mjs`: `turbo()` plus a ten-line project-stage plugin
  that sets `outputs.files` of `build` and `build:plugin` to
  `dist/**` and `.medusa/**`, with `inputs.files: ['**/*']` and
  `inputs.workspaceFiles: ['turbo.json']` (the mapped inputs). The
  repo's turbo.json declares the outputs as `*/**` and `.medusa/**`
  minus `!src/**` and `!node_modules/**`; vx has no output negation and
  `turbo()` runs such a task uncached rather than clean `*/**`
  (the sources) before every exec. The override names what Turbo
  caches, so both tools cache the same files.
- The wide set (`build build:plugin test`, 157) is dropped: `test` has no
  `dependsOn` in turbo.json, so on a cold tree each tool runs some test
  before the package it imports is built (vx `@medusajs/auth#test`,
  Turbo `@medusajs/dashboard#test`), and the arm fails under both.
- The root `node_modules/.bin` on PATH is what lets
  `@medusajs/icons#build` find `rollup` — a root devDependency the
  package does not declare, resolved through the root `yarn build` in
  the repo's own workflow. Bare, Turbo exited 127 on it.

## n8n-io/n8n — dd86cab5 (2026-09-11)

pnpm 12.3.4, Turbo 2.9.18, **Node 24.21** (the repo requires ≥ 24; the
box has 22, so a Node 24 tarball sits in the scratchpad and both tools
run with it first on PATH). Scope: the whole workspace. `build` = 70
tasks; wide set `build typecheck lint` = 220. 84 workspace members.

- `.vx/workspace.mjs`: `turbo()` only.
- **Install:** `neverBuiltDependencies: ['@vscode/ripgrep']` appended
  to `pnpm-workspace.yaml` — its postinstall downloads a binary from
  GitHub releases, which the container's egress policy refuses; the
  package is a dependency of `@n8n/computer-use` and nothing benched
  runs it. The lockfile is modified accordingly by the install.
- `@n8n/storybook` opts out of `build` and `test` with a bare
  `{ "extends": false }` per-package turbo.json; Turbo 2.9 runs nothing
  for it and, since STATUS 138, neither does vx.
- One vx cold rep read 193 s against 133–137 s for the other two and a
  standalone re-run; the disk's slow phase, absorbed by the median.
- The wide set does not fit the cgroup above 2 workers: at 4 the cold
  arm lost `n8n-editor-ui#lint` and `#typecheck` to the OOM killer
  (3.6 GB resident each, `dmesg`; the lint passed alone on the same
  inputs afterwards), and at 3 the same two with `n8n-nodes-base#lint`
  beside them (vue-tsc 5.7 GB, the two eslints 3.85 GB each) filled the
  cgroup to the byte and thrashed for 20 minutes at 97% system time
  with 211 of 220 tasks done. Dropped (2026-09-11: "leave n8n
  alone, we have plenty of repos"); n8n's numbers are the `build` set.

## calcom/cal.com — 569a389 (2026-09-09)

yarn 4.12 (node-modules linker), Turbo 2.7.1, Node 22.22. Scope:
`@calcom/web...` (the app and its dependencies): `build` = 13 tasks, of
which three are `cache: false` in turbo.json (`@calcom/prisma#build`,
`#post-install` — prisma generate — and `@calcom/web#copy-app-store-static`)
and run on every arm under both tools, ~12 s together. Wide set
`build lint` (`type-check` is `cache: false` in turbo.json), 3 workers.

- `.env` copied from `.env.example`, with `SKIP_DB_MIGRATIONS=1` added
  (no database here; `@calcom/prisma#build` connects otherwise) and the
  two empty secrets filled with placeholder strings (`NEXTAUTH_SECRET`,
  `CALENDSO_ENCRYPTION_KEY`; `next.config.ts` refuses to load without
  them). `apps/web/.env -> ../../.env`, because Next reads the app
  directory's `.env`, not the root's.
- `npm config set cafile` to the container's proxy CA:
  `@calcom/embed-core#build` runs `npx shx`, a registry fetch that
  failed TLS behind the proxy under both tools.
- `.vx/workspace.mjs`: `turbo()` plus a project-stage plugin that sets
  `@calcom/web#build`'s outputs to `.next/server/**`, `.next/static/**`,
  `.next/cache/**`, `.next/types/**`, `.next/diagnostics/**`,
  `.next/build/**`, `.next/turbopack/**`, `.next/trace-build/**` and
  `.next/*`: everything under `.next` (490 MB, 7,863 files) except
  `.next/node_modules`, which holds 110 symlinks to `node_modules`
  directories (Next's traced dependencies). vx's artifact format
  stores regular files only and refused to save the task; Turbo's
  `.next/**` artifact carries the links. `next start` does not read
  them. Directory symlinks in artifacts are STATUS Next.
- `@calcom/app-store-cli#build` writes `../../packages/app-store/*.generated.ts`;
  mapped to `outputs.workspaceFiles` by the plugin (STATUS 138).

## Nx repos (`nx-repo.sh`)

The same arms against the repo's own Nx (`NX_DAEMON=false`,
`NX_NO_CLOUD=true`: local runner against local runner), on the
`vx.config` files `bunx @vzn/vx-migrate --from nx` wrote from the
repo's exported graph. Parity is the task graph Nx plans
(`nx run-many … --graph=<file>`) against vx's `--dry --format json`. Two
bench-side rules for every Nx repo, named here: the generated configs
are rewritten from `.ts` to `.mjs` (the type import dropped), because
a package's `tsc --build` includes every `.ts` under it and compiled
the configs into `dist-ts` — what `vx-migrate --mjs` writes since
STATUS 145; and
`.vx-bench-bin/` beside the repo holds the pinned package manager
(`packageManager`), since corepack's shim resolves it through the
registry on every spawn, which vx's isolated task env cannot reach.
A third since router: `NX_CACHE_DIRECTORY` pins Nx's cache to
`.nx/cache` inside the repo, because Nx 23 keeps it per user under
`~/.nx/<workspace id>/` where no repo clean reaches it — router's
second cold arm read 85 of 85 hits from there (2026-09-11).

### TanStack/query — 7452ef6 (2026-09-10)

pnpm 11.9.0 (self-managed), Nx 22.1.3, Node 22.22. 102 projects, 573
targets, all `nx:run-script`. Scope: the repo's own `build` script's
excludes (`examples/**`, `integrations/**`): `build` = 25 tasks. Both
tools at the repo's `parallel: 5`. No adjustments beyond the two above.

### strapi/strapi — 34fdea8 (2026-09-11)

yarn 4.12.0 (`yarnPath`; the release file copied from cal.com's
checkout, corepack being unable to fetch it here), Nx 20.8.4, Node
22.22. 47 projects; 416 `nx:run-script` targets and 37
`@nx/js:release-publish` (placeholders, not benched). `build` = 39
tasks with `^build`, `--nx-ignore-cycles` as the repo's own scripts
pass it; both tools at the repo's `parallel: 8`.

- Every package script is `run -T <root bin>` — yarn's shell builtin —
  so the mapper routes them through `yarn run <name>` (STATUS 142).
- `build:code` and `build:types` share `dist/**` with `build`; vx
  refuses two cached tasks on one output path, so the bench stripped
  the cache block from those two siblings (they are not benched) —
  what the mapper does itself since STATUS 146.

### novuhq/novu — fd04f7c (2026-09-11)

pnpm 11.0.9 (corepack's copy, wrapped in `.vx-bench-bin/`), Nx 21.3.11,
Node 22.22. 43 projects; 416 `nx:run-script` targets, 39
`nx:run-commands` (the lints, with workspace-root `cwd`s; not benched)
and 10 `@nx/js:release-publish` placeholders. Scope: the repo's own
`build` script's excludes (`nextjs`, `nestjs`): `build` = 37 tasks. Both
tools at the repo's `parallel: 4`.

- `pre<name>` / `post<name>` hooks ride inside the mapped command
  (STATUS 144); before that `@novu/js#build` failed on the CSS its
  `prebuild` copies.
- `libs/dal`'s `test:watch` is an empty script: the placeholder with a
  todo (STATUS 143), where `command: ''` refused the whole workspace.

### TanStack/router — f021f6d (2026-09-11)

pnpm 11.21.0 (corepack's copy, wrapped in `.vx-bench-bin/`), Nx 23.2.0,
Node 22.22 (the repo's `.nvmrc` says 24; nothing in the set minds). 438 projects (42 packages, 3 benchmarks, the examples and
e2e apps); 1,999 `nx:run-script` targets, 464 `nx:run-commands` and 32
`nx:noop`. The install is the repo's `packages/**`, `benchmarks/**` and
root filters (the examples pull every framework; the bench never runs
them). Scope: the repo's own `build` script's excludes (`examples/**`,
`e2e/**`): `build test:build` = 85 tasks (43 + 42; `build` is
`vite build`, `test:build` is `publint` + `attw --pack`). Both tools at
the repo's `parallel: 5`.

- `router-devtools-core` reaches `router-core` only through
  `peerDependencies` (seven packages do, on their core or router);
  vx ordered nothing on a peer and built the devtools before the
  core's `dist` existed (STATUS 149). A workspace peer that does not
  close a cycle orders the build since.
- Rep 2's Nx cold arm ran before the cache pin above and is not in
  the medians; an Nx-only rep replaced it (three real cold runs:
  226.7, 229.8 and 224.1 s).

### refinedev/refine — 2352eb5 (2026-09-11)

pnpm 9.4.0 (corepack's copy, wrapped in `.vx-bench-bin/`; `pnpm.cjs`
in that release), Nx 18.2.2 under lerna, Node 22.22. 206 projects (37
packages, 169 examples), 724 targets, all `nx:run-script`; the
install is `packages/**` and the root (`CYPRESS_INSTALL_BINARY=0`:
cypress's postinstall fetches its binary and the fetch reset). Scope:
`examples/**` out, and the two Next apps out of both tools —
`refine-ui`'s `next build` fetches Google Fonts through `next/font`
(the proxy's certificate chain fails it here, and it would be a
network cost either way) and `live-previews` is one 280 s `next build`
that would be the whole cold arm. What is left is the 35 library
builds (`tsup && node ../shared/generate-declarations.js`). Nx's
`nx.json` sets no `parallel`, so both tools run at Nx's default of 3.
`types` shares `dist/**` with `build` and is uncached under vx
(STATUS 146); Nx caches it. Not benched: it re-runs the declarations
`build` already wrote.

- `{projectRoot}/.next` in the repo's `build` outputs is the case
  STATUS 151 fixed: it maps to `.next/**` now.

### Re-measure, 2026-09-27 (roadmap 2.5)

astro and refine at the revisions above, run through `turbo()` / `nx()`
(`.vx/workspace.mjs` only, `@vzn/vx-migrate` linked into
`node_modules/@vzn`). astro keeps its turbo.json edit, pnpm 11.13.1 on
`.vx-bench-bin/`, `TURBO_TELEMETRY_DISABLED=1`. refine's scope is
`!./examples/** !@refinedev/refine-ui !@refinedev/live-previews`, the
same 35 builds Nx plans. The box's shell exports `BUN_OPTIONS=--smol`;
the harnesses unset it (`bench-env.ts`).

### redwoodjs/redwood — a7852fb (2025-12-13): dropped

yarn 4.6.0 (no vendored release), Nx 20.3.2, 39 packages of scripts.
Its `build` target declares no outputs anywhere — `nx.json` caches it
on inputs alone and no package adds an `nx` field — so Nx's cache
replays the log and restores no `dist`; a restore arm would write
nothing under either tool. Not a runner comparison.

## Results

These runs timed the migration bridge, not native vx config, and
`docs/benchmarks.md` no longer quotes them (git history keeps them).
They return there once rerun on native config.
