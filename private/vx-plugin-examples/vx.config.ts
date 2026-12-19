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
          ignore: { read: ['../../.gitignore', '../../tsconfig.json'] },
          allow: { read: ['**/*'], systemInfo: ['vfs.disk-space'] },
        },
      },
      dependsOn: ['install'],
      inputs: {
        files: [
          '*.ts',
          'plugins/**',
          'fingerprint/**',
          'migrators/**',
          'distribute/**',
          'package.json',
          '.oxlintrc.json',
          'tsconfig.json',
        ],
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
        files: [
          '*.ts',
          'plugins/**',
          'fingerprint/**',
          'migrators/**',
          'distribute/**',
          'package.json',
          'tsconfig.json',
        ],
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
        // Bun's transpiler cache writes under HOME, outside the sandbox's grants.
        env: { define: { BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0', VX_CACHE_DIR: '.vx/cache' } },
        sandbox: {
          allow: {
            read: ['**/*'],
            systemInfo: ['vfs.disk-space', 'net.link.addr'],
            localBinding: true,
          },
        },
      },
      dependsOn: ['install'],
      inputs: {
        files: ['plugins/**', 'fingerprint/**', 'migrators/**', 'distribute/**', 'package.json'],
      },
      outputs: { files: [] },
      cache: true,
    },
  },
})
