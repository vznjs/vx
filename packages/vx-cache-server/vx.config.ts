import { defineProject } from '@vzn/vx'

export default defineProject({
  tasks: {
    install: {
      dependsOn: ['^build'],
    },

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

    // What @vzn/vx-cache's tests import from this package's through their
    // node_modules (`@vzn/vx-cache-server/testing`): never run, its key
    // reaches their test and lint tasks (`^testing`).
    testing: {
      description: "the test helpers this package's dependants import",
      inputs: {
        files: [
          'package.json',
          'tests/testing.ts',
          'tests/issuer.ts',
          'tests/mem-blobs.ts',
          'tests/conformance.ts',
        ],
      },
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
      dependsOn: ['install'],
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
      dependsOn: ['install'],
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

    'test.bun': {
      description: 'bun test',
      exec: {
        command: 'bun test --only-failures --timeout=30000',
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
      dependsOn: ['install'],
      // The tests hold the Dockerfile, README and wrangler.jsonc to the code.
      inputs: {
        files: ['src/**', 'tests/**', 'package.json', 'Dockerfile', 'README.md', 'wrangler.jsonc'],
      },
      outputs: { files: [] },
      cache: true,
    },

    'test.docker': {
      description: 'docker build, then the conformance suite through the container',
      exec: { command: 'sh tests/docker/smoke.sh' },
      dependsOn: ['install'],
      inputs: {
        files: ['package.json', 'Dockerfile', 'src/**', 'tests/**'],
        workspaceFiles: ['packages/vx-devtools/package.json', 'packages/vx-devtools/src/**'],
      },
      outputs: { files: [] },
      cache: true,
    },
  },
})
