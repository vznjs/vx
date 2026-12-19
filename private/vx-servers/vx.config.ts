import { defineProject } from '@vzn/vx'

export default defineProject({
  tasks: {
    install: {
      dependsOn: ['^build'],
    },

    lint: {
      dependsOn: ['lint.*'],
    },

    'lint.oxlint': {
      description: 'oxlint with tsrs-backed type-aware rules',
      exec: {
        command: 'oxlint --type-aware --ignore-pattern node_modules',
        sandbox: {
          ignore: { read: ['../../.gitignore'] },
          allow: { read: ['**/*'], systemInfo: ['vfs.disk-space'] },
        },
      },
      dependsOn: ['install'],
      inputs: {
        files: ['*.ts', 'tests/**', 'package.json', '.oxlintrc.json', 'tsconfig.json'],
      },
      outputs: { files: [] },
      cache: true,
    },

    'lint.tsrs': {
      description: 'tsrs --noEmit: type-check every file of the tsconfig program',
      exec: {
        command: 'tsrs --noEmit -p .',
        sandbox: {
          ignore: { read: ['../../.gitignore'] },
          allow: { read: ['**/*'], systemInfo: ['vfs.disk-space'] },
        },
      },
      dependsOn: ['install'],
      inputs: {
        files: ['*.ts', 'tests/**', 'package.json', 'tsconfig.json'],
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

    // worker-url.ts: which relay and cache server a CI run uses; what
    // compose.yaml hands each server.
    test: {
      dependsOn: ['test.*'],
    },

    'test.bun': {
      description: 'bun test',
      exec: {
        command: 'bun test --only-failures --timeout=30000',
        // Bun's transpiler cache writes under HOME, outside the sandbox's grants.
        env: { define: { BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' } },
        sandbox: { allow: { read: ['**/*'] } },
      },
      dependsOn: ['install'],
      inputs: { files: ['*.ts', 'tests/**', 'compose.yaml', 'package.json'] },
      outputs: { files: [] },
      cache: true,
    },

    // compose.yaml up, each server answering, a clean stop. No sandbox:
    // it reaches the Docker daemon.
    'test.docker': {
      description: 'docker compose up, each server answering, then a clean stop',
      exec: { command: 'sh tests/smoke.sh' },
      dependsOn: ['install'],
      inputs: {
        files: ['package.json', 'compose.yaml', 'tests/smoke.sh'],
        workspaceFiles: [
          'packages/vx-dte-server/Dockerfile',
          'packages/vx-dte-server/src/**',
          'packages/vx-cache-server/Dockerfile',
          'packages/vx-cache-server/src/**',
          'packages/vx-history-server/Dockerfile',
          'packages/vx-history-server/src/**',
          'packages/vx-devtools/package.json',
          'packages/vx-devtools/src/**',
        ],
      },
      outputs: { files: [] },
      cache: true,
    },
  },
})
