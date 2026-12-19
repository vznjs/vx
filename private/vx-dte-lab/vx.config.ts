import { defineProject } from '@vzn/vx'

// The planner, the sim and its tests, read through node_modules: `^sim` keys them.
const SOURCES = ['install', '^sim'] as const

// The sim files replayed by a task of their own; `rest` replays every other one, so a new file is never left out.
const HEAVY = ['sim.test.ts', 'sim-theory.test.ts']
const REPLAY: Record<string, string> = {
  sim: 'sim.test.ts',
  theory: 'sim-theory.test.ts',
  rest: `!${HEAVY.join(',')}`,
}

export default defineProject({
  tasks: {
    install: {
      dependsOn: ['^build'],
    },

    lint: {
      dependsOn: ['lint.*'],
    },

    // Keeps the lint's `--type-check` and has no `lint.tsrs`: the UI needs
    // the DOM lib, and the program reaches core's source through
    // @vzn/vx-dte, where `tsrs --noEmit` reports core's Bun-only types as
    // errors in core's files. `--type-check` reports only the files linted
    // here, which are all of this project's.
    'lint.oxlint': {
      description: 'oxlint with tsrs-backed type-aware checks',
      exec: {
        command: 'oxlint --type-aware --type-check --ignore-pattern node_modules',
        sandbox: {
          ignore: { read: ['../../.gitignore'] },
          allow: { read: ['**/*'], systemInfo: ['vfs.disk-space'] },
        },
      },
      dependsOn: [...SOURCES],
      inputs: {
        files: ['*.ts', 'src/**', 'tests/**', 'package.json', '.oxlintrc.json', 'tsconfig.json'],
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
      inputs: { files: ['**/*'] },
      outputs: { files: [] },
      cache: true,
    },

    test: {
      dependsOn: ['test.*'],
    },

    // Replays every sim test case (it runs vx-dte's sim tests to record them): a task per
    // heavy sim file and one for the rest, so none nears the run's 2 min timeout (all in
    // one task ran 77 s on a small and timed out on a busy one, 2026-12-08).
    ...Object.fromEntries(
      Object.entries(REPLAY).map(([name, files]) => [
        `test.bun.replay.${name}`,
        {
          description: `bun test (sim case replay: ${files})`,
          exec: {
            command: 'bun test --only-failures --timeout=300000 tests/replay.test.ts',
            // Bun's transpiler cache writes under HOME, outside the sandbox's grants.
            env: { define: { BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0', VX_DTE_LAB_REPLAY: files } },
            sandbox: { allow: { read: ['**/*'] } },
          },
          dependsOn: [...SOURCES],
          inputs: { files: ['src/**', 'tests/**', 'package.json'] },
          outputs: { files: [] },
          cache: true,
        },
      ]),
    ),

    // The metrics, the Test mixes and the benchmark.
    'test.bun.lab': {
      description: 'bun test (metrics, stress, benchmark)',
      exec: {
        command: 'bun test --only-failures --timeout=300000 tests/lab.test.ts',
        // Bun's transpiler cache writes under HOME, outside the sandbox's grants.
        env: { define: { BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' } },
        sandbox: { allow: { read: ['**/*'] } },
      },
      dependsOn: [...SOURCES],
      inputs: { files: ['src/**', 'tests/**', 'package.json'] },
      outputs: { files: [] },
      cache: true,
    },

    dev: {
      dependsOn: ['dev.*'],
    },

    // The lab on http://localhost:4747: `vx run @vzn/vx-dte-lab#dev`.
    'dev.bun': {
      description: 'the DTE lab server (persistent)',
      dependsOn: [...SOURCES],
      exec: {
        command: 'bun src/serve.ts',
        env: { define: { BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' } },
        persistent: { readyWhen: 'vx DTE lab' },
        timeout: '2m',
      },
    },
  },
})
