import { defineProject } from '@vzn/vx'

// Fixture repos assume git's defaults; a global config may sign commits.
// FORCE_COLOR=0: the suite reads vx's and its tasks' output as text.
// Bun's transpiler cache writes under HOME, outside the sandbox's grants.
const SUITE_ENV = {
  BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  FORCE_COLOR: '0',
  VX_CACHE_DIR: '.vx/cache',
}

const SUITE_SANDBOX = {
  allow: {
    read: ['**/*'],
    systemInfo: ['vfs.disk-space', 'net.link.addr'],
    localBinding: true,
  },
  // remote-cache-degrade.test.ts dials a host that does not
  // resolve on purpose; the proxy refuses it, and that is the row.
  ignore: { network: ['no-such-host.invalid:80'] },
}

const TEST_SHARDS = 4

const testShard = (i: number) => ({
  description: `bun test, shard ${i} of ${TEST_SHARDS}`,
  exec: {
    // Bun's transpiler cache in the task's own TMPDIR: each vx it spawns compiled src again.
    command: `BUN_RUNTIME_TRANSPILER_CACHE_PATH="\${TMPDIR:-/tmp}/bun-transpiler" bun test --only-failures --isolate=modules --timeout=30000 --shard=${i}/${TEST_SHARDS} --timings=tests/timings.json`,
    // `nx-exec-live.test.ts` runs the bin against REAL Nx when
    // VX_NX_MODULES names an install (CI puts one under `.nx-live/`,
    // inside this project, so the sandbox's read grant covers it) and
    // fails instead of skipping under VX_REQUIRE_NX. Both are key
    // inputs: a skip-mode hit must never answer for the live run.
    // VX_REQUIRE_REFTABLE: head-stamp-reftable.test.ts fails on a git
    // too old for reftable instead of skipping; VX_REQUIRE_NONROOT:
    // packages-foreign-owner.test.ts fails as root instead of skipping.
    env: {
      passThrough: ['VX_NX_MODULES', 'VX_REQUIRE_NX', 'VX_REQUIRE_REFTABLE', 'VX_REQUIRE_NONROOT'],
      define: SUITE_ENV,
    },
    sandbox: SUITE_SANDBOX,
  },
  dependsOn: ['install', '^testing'],
  inputs: {
    // migrate.test.ts holds the README to the code.
    files: ['src/**', 'tests/**', 'package.json', 'README.md'],
    env: ['VX_NX_MODULES', 'VX_REQUIRE_NX', 'VX_REQUIRE_REFTABLE', 'VX_REQUIRE_NONROOT'],
  },
  outputs: { files: [] },
  cache: true,
})

export default defineProject({
  tasks: {
    install: {
      dependsOn: ['^build'],
    },

    // Consumed as source by the packages that depend on this one: `build`
    // keys that source and runs nothing, so their `install` (which folds
    // `^build`) re-keys on an edit here (item 687).
    build: {
      description: 'nothing to build — consumed as source',
      dependsOn: ['^build'],
      inputs: { files: ['package.json', 'src/**', 'tsconfig.json'] },
    },

    // What @vzn/vx-docs reads from this package through its node_modules
    // (the plugin pages): never run, its key reaches the site's tasks.
    site: {
      description: 'the files the site reads from this package',
      inputs: { files: ['README.md', 'package.json'] },
    },

    lint: {
      dependsOn: ['lint.*'],
    },

    'lint.oxlint': {
      description: 'oxlint with tsrs-backed type-aware rules',
      exec: {
        command: 'oxlint --type-aware --ignore-pattern node_modules',
        sandbox: {
          ignore: { read: ['../../.gitignore', '../../tsconfig.json'] },
          allow: { read: ['**/*'], systemInfo: ['vfs.disk-space'] },
        },
      },
      dependsOn: ['install', '^testing'],
      inputs: {
        files: ['*.ts', 'src/**', 'tests/**', 'package.json', '.oxlintrc.json', 'tsconfig.json'],
      },
      outputs: { files: [] },
      cache: true,
    },

    'lint.tsrs': {
      description: 'tsrs --noEmit: type-check every file of the tsconfig program',
      exec: {
        command: 'tsrs --noEmit -p .',
        sandbox: {
          ignore: { read: ['../../.gitignore', '../../tsconfig.json'] },
          allow: { read: ['**/*'], systemInfo: ['vfs.disk-space'] },
        },
      },
      dependsOn: ['install', '^testing'],
      inputs: {
        files: ['*.ts', 'src/**', 'tests/**', 'package.json', 'tsconfig.json'],
      },
      outputs: { files: [] },
      cache: true,
    },

    'lint.oxfmt': {
      description: 'oxfmt --check (no rewrite; CI-safe)',
      exec: {
        command: 'oxfmt --check .',
        sandbox: {
          ignore: { read: ['../../.gitignore'] },
          allow: { read: ['**/*'], systemInfo: ['vfs.disk-space'] },
        },
      },
      dependsOn: ['install'],
      inputs: {
        files: ['**/*'],
      },
      outputs: { files: [] },
      cache: true,
    },

    // One process was a distributed run's critical path (188 s of 206 s,
    // main 2026-10-23): Bun deals the files by tests/timings.json, which
    // `bun test --timings=tests/timings.json --update-timings` refreshes.
    test: {
      dependsOn: ['test.*'],
    },

    ...Object.fromEntries(
      Array.from({ length: TEST_SHARDS }, (_, i) => [`test.bun.shard-${i + 1}`, testShard(i + 1)]),
    ),

    // Only the `*-live.test.ts` files, against the Nx `test.bun.live.nx` puts in
    // `.nx-live`; `test` runs every file, these in skip mode. No cache: the
    // install is an unpinned `nx@24` the key cannot see.
    'test.bun.live': {
      description: 'bun test, the live Nx files, against the install in .nx-live',
      exec: {
        command: 'bun test --only-failures --timeout=30000 ./tests/*-live.test.ts',
        env: {
          define: {
            ...SUITE_ENV,
            VX_NX_MODULES: '.nx-live',
            VX_REQUIRE_NX: '1',
          },
        },
        sandbox: SUITE_SANDBOX,
      },
      dependsOn: ['install', 'test.bun.live.nx'],
    },

    // Real Nx inside the package (gitignored), where test.bun.live's read grant
    // covers it. Persistent, so a distributed run installs it on the agent
    // that runs test.bun.live; it is ready when it exits. No sandbox: it
    // downloads from the npm registry. Bun's install, not npm's: 21 s
    // against 4 s, on the critical path of every main run (2026-10-24),
    // the live files passing on both.
    'test.bun.live.nx': {
      description: 'bun add nx@24 into .nx-live',
      exec: {
        command:
          'mkdir -p .nx-live && cd .nx-live && { [ -f package.json ] || echo \'{"private":true}\' > package.json; } && bun add nx@24 @nx/js@24 typescript@5 && echo installed',
        persistent: { readyWhen: '^installed$' },
      },
    },
  },
})
