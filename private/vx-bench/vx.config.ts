import { defineProject } from '@vzn/vx'

// Bun's transpiler cache writes under HOME, outside the sandbox's grants.
const NO_TRANSPILER_CACHE = { define: { BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' } }

// What the head-to-head's numbers depend on besides the tool measured.
const HARNESS = [
  'compare.ts',
  'compile-entries.ts',
  'shape.ts',
  'prng.ts',
  'ideal.ts',
  'ab.ts',
  'outputs.ts',
  'bench-env.ts',
  'site-workspace.ts',
  'package.json',
]

export default defineProject({
  tasks: {
    install: {
      dependsOn: ['^build'],
    },

    // What @vzn/vx-docs reads from this package through its node_modules
    // besides bench.site's outputs: the real-repo rows. Never run; its key
    // reaches the site's tasks.
    site: {
      description: 'the real-repo rows the site prints',
      inputs: { files: ['package.json', 'real-repos.json'] },
    },

    perf: {
      dependsOn: ['perf.*'],
    },

    // The per-PR benchmarks, one task so they never share a machine with
    // each other: on #4323's CI the two ran side by side beside two test
    // shards and the Turbo ratio failed a commit its rerun passed. In no
    // checks pipeline: the `perf` pipelines run it in a job of its own, off the DTE run (ci.yml `perf`).
    // perf-guard.ts: exact work counts and box-normalized times of core's
    // hot paths against perf-baseline.json. pr-bench.ts: vx against the base
    // commit's vx and Turborepo, restore and nothing-changed on the site's
    // workspace, from the pairs no other process disturbed (quiet.ts). Core's source
    // reaches the key through install's ^build.
    'perf.vx': {
      description:
        'perf-guard.ts then pr-bench.ts: hot-path counts, and vx against the base commit and every rival',
      dependsOn: ['install'],
      exec: {
        command: 'bun perf-guard.ts && bun pr-bench.ts',
        // ~4.4 min on CI (main, 2026-11-22): past the workspace's 2m.
        timeout: '10m',
        // The commit pr-bench.ts fetches and times this checkout against (ci.yml's job env).
        // The site's workspace with no sleeps: restore and nothing-changed run no task.
        env: {
          ...NO_TRANSPILER_CACHE,
          define: { ...NO_TRANSPILER_CACHE.define, BENCH_BUILD_MS: '0' },
          passThrough: ['VX_BENCH_BASE'],
        },
        // No sandbox, as the site's bench.* tasks: its tracer would be timed.
        // It stops every runner at each traced call, and vx makes more of
        // them than Vite Task: traced, vx's cold run took 5.6 s against Vite
        // Task's 5.3 s; untraced, 2.1 s against 2.8 s (2026-11-01).
      },
      inputs: {
        files: [
          'perf-guard.ts',
          'perf-baseline.json',
          'pr-bench.ts',
          'pr-bench-base.ts',
          'compile-entries.ts',
          'site-workspace.ts',
          'shape.ts',
          'prng.ts',
          'ideal.ts',
          'outputs.ts',
          'quiet.ts',
          'bench-env.ts',
          'edges.ts',
          'workspace-copy.ts',
          'package.json',
        ],
        // A new base is a new yardstick: the bench runs again against it.
        env: ['VX_BENCH_BASE'],
      },
      outputs: { files: [] },
      cache: true,
    },

    update: {
      dependsOn: ['update.*'],
    },

    // Records this platform's numbers after a change meant to move them.
    'update.bench.baseline': {
      description: 'perf-guard.ts --update: rewrite perf-baseline.json for this platform',
      dependsOn: ['install'],
      exec: {
        command: 'bun perf-guard.ts --update',
        env: NO_TRANSPILER_CACHE,
        sandbox: {
          allow: { read: ['**/*'], write: ['perf-baseline.json'], systemInfo: ['vfs.disk-space'] },
        },
      },
    },

    // The site's head-to-head (2026-10-29: no figure on the site is typed by
    // hand). One task per runner, each writing its rows to site/<runner>.json,
    // which @vzn/vx-docs#bench.bun.data gathers into the site's bench.json. vx's is
    // keyed on its source through install's ^build. A rival's is never
    // cached: it runs the rival at npm latest, installed right before the
    // run (site-workspace.ts, 2026-11-21), which no key sees. One runner at a time on a
    // machine of its own: only CI's Bench job (bench.yml) runs them, with
    // `--concurrency 1 --force`, so all four time the same CPU, and no build
    // depends on them, so a DTE worker, packed beside other tasks, never does.
    bench: {
      dependsOn: ['bench.*'],
    },

    ...Object.fromEntries(
      (['vx', 'turbo', 'nx', 'vite-task'] as const).map((runner) => [
        `bench.${runner}`,
        {
          description: `compare.ts: ${runner} on the 9,603-task head-to-head → site/${runner}.json`,
          ...(runner === 'vx' ? { dependsOn: ['install'] } : {}),
          exec: {
            command: 'bun compare.ts 3',
            timeout: '40m',
            env: {
              define: {
                ...NO_TRANSPILER_CACHE.define,
                // The median of three cold runs: one let a single run move
                // the site's cold figure by seconds (2026-11-01). Nx's
                // overhead is minutes, so seconds move no comparison, and
                // its two extra runs were ~10 of the job's 37 min (2026-11-06).
                COLD_REPS: runner === 'nx' ? '1' : '3',
                RUNNERS: runner,
                OUT: `site/${runner}.json`,
              },
              // The commit the page names; cache-invariant, as the source is the key.
              passThrough: ['GITHUB_SHA'],
            },
            // No sandbox: on Linux it traces every process the task starts,
            // and the bench starts tens of thousands. Under it vx's cold
            // overhead read 55.61 s against 7.01 s, nothing changed 2.12 s
            // against 0.60 s (2026-10-29), so the page would time the tracer.
          },
          inputs: {
            files: [...HARNESS, ...(runner === 'vx' ? ['edges.ts'] : [])],
          },
          outputs: { files: [`site/${runner}.json`] },
          cache: runner === 'vx',
        },
      ]),
    ),

    // The real-repo bench: each repo of real/nightly.ts cloned at its pin,
    // on native vx config, against the tool it ships with; the rows go to
    // real-repos.json, which the site's real-repos page renders. Only the
    // Real repos workflow runs it (real-repos.yml), weekly, on a machine of
    // its own: it clones and installs from the network, and the arms are
    // timed. No sandbox, as the bench.* tasks: its tracer would be timed.
    'bench.real': {
      description:
        'real/nightly.ts: real repos on native config vs their own tool → real-repos.json',
      dependsOn: ['install'],
      exec: {
        command: 'bun real/nightly.ts --reps 5 --json real-repos.json',
        timeout: '170m',
        env: { ...NO_TRANSPILER_CACHE, passThrough: ['VX_NIGHTLY_DIR'] },
      },
    },

    // real-repos.yml's last job: each repo ran in a job of its own.
    'bench.real.merge': {
      description: 'real/merge-rows.ts: the row each repo’s job measured → real-repos.json',
      dependsOn: ['install'],
      exec: {
        command: 'bun real/merge-rows.ts real-repos.json real-repos-parts/*/real-repos.json',
        env: NO_TRANSPILER_CACHE,
        sandbox: { allow: { read: ['**/*'], write: ['real-repos.json'] } },
      },
    },

    'bench.site': {
      description: 'every runner of the head-to-head, the rows the site reads',
      // Named, not `bench.*`: that took bench.real, and the Bench job ran
      // the weekly real-repo clones before the site's rows.
      dependsOn: [
        '@vzn/vx-bench#bench.vx',
        '@vzn/vx-bench#bench.turbo',
        '@vzn/vx-bench#bench.nx',
        '@vzn/vx-bench#bench.vite-task',
      ],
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
          allow: {
            read: ['**/*'],
            systemInfo: ['vfs.disk-space'],
          },
        },
      },
      dependsOn: ['install', '^testing'],
      inputs: {
        files: ['*.ts', 'real/**', 'tests/**', 'package.json', '.oxlintrc.json', 'tsconfig.json'],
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
          allow: {
            read: ['**/*'],
            systemInfo: ['vfs.disk-space'],
          },
        },
      },
      dependsOn: ['install', '^testing'],
      inputs: {
        files: ['*.ts', 'real/**', 'tests/**', 'package.json', 'tsconfig.json'],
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
        env: { define: { ...NO_TRANSPILER_CACHE.define, VX_CACHE_DIR: '.vx/cache' } },
        sandbox: {
          allow: {
            read: ['**/*'],
            systemInfo: ['vfs.disk-space', 'net.link.addr'],
            // site-workspace.test.ts installs the rivals at npm latest.
            network: ['registry.npmjs.org'],
          },
        },
      },
      dependsOn: ['install', '^testing'],
      inputs: { files: ['*.ts', 'real/*.ts', 'real-repos.json', 'tests/**', 'package.json'] },
      outputs: { files: [] },
      cache: true,
    },
  },
})
