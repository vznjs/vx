import { defineProject } from '@vzn/vx'

// The suite as one task took 78 s on a DTE worker, past every core shard,
// so it set the run's tail. Three tasks, the files dealt by measured weight
// (`bun test <file>` alone, 2026-11-07: 31 s in all; file-dir-dep 7.8 s,
// outside-dir-dep 4.0 s and pnpm 3.5 s the heaviest, mostly the vx CLI an
// `--affected` row spawns). A new file goes in the lightest shard;
// suite-coverage fails on a file no shard names.
const SHARDS: readonly (readonly string[])[] = [
  [
    'bun-patch-installed',
    'dependency-names',
    'external-per-name',
    'extra-in-project',
    'file-dir-dep',
    'installed-layout',
    'link-to-workspace',
    'lockfile-shapes',
    'npm',
    'pnpm-v13',
    'pnpm-workspace-precise',
    'rehoist-identity',
    'transitive-workspace',
    'yarn-catalog-affected',
    'yarn-catalog-precise',
    'yarn-classic-root-deps',
    'yarn-package-settings',
  ],
  [
    'bun-patch-precise',
    'closure-per-project',
    'deleted-project',
    'dependencies-lock-merge',
    'dependency-section',
    'lazy-load',
    'lockfile-choice',
    'manifest-taken-back',
    'outside-dir-dep',
    'overrides-precise',
    'pnpm-exclude-links',
    'pnpm-ignored-optional',
    'pnpm-injected-workspace',
    'refusal-message',
    'unknown-options',
    'yarn-classic-link-workspace',
    'yarn-package-extensions',
    'yarn-transparent-workspaces',
    'yarn',
  ],
  [
    'bun-catalog-precise',
    'bun',
    'discover-parity',
    'discover',
    'entry-shapes',
    'ignored-member',
    'installed-tree',
    'io-refusals',
    'link-outside-root',
    'linked-dirs',
    'memo-identity',
    'npm-nested-workspace',
    'npm-workspace-dir-same-name',
    'pnpm-manifest-files',
    'pnpm',
    'root-workspace-dep',
    'settings',
    'sparse-checkout',
    'yarn-bound-descriptor',
    'yarn-classic-workspace-deps',
    'yarn-numeric-range',
  ],
]

const shard = (i: number, files: readonly string[]) => ({
  description: `bun test, shard ${i} of ${SHARDS.length}`,
  exec: {
    command: `bun test --only-failures --timeout=30000 ${files.map((f) => `tests/${f}.test.ts`).join(' ')}`,
    // Fixture repos assume git's defaults; a global config may sign commits.
    // Bun's transpiler cache writes under HOME, outside the sandbox's grants.
    env: {
      define: {
        BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        VX_CACHE_DIR: '.vx/cache',
      },
    },
    sandbox: {
      allow: {
        read: ['**/*'],
        systemInfo: ['vfs.disk-space', 'net.link.addr'],
        localBinding: true,
      },
    },
  },
  dependsOn: ['install', '^testing'],
  inputs: {
    files: ['src/**', 'tests/**', 'package.json'],
  },
  outputs: { files: [] as string[] },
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

    test: {
      dependsOn: ['test.*'],
    },

    ...Object.fromEntries(
      SHARDS.map((files, k) => [`test.bun.shard-${k + 1}`, shard(k + 1, files)]),
    ),
  },
})
