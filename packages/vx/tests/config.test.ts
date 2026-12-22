import { describe, expect, it } from 'bun:test'
import {
  defineProject,
  defineWorkspace,
  PLUGIN_FUNCTION_HOOKS,
  PLUGIN_HOOKS,
  PLUGIN_PACKAGE,
} from '../src/config.js'
import type { TaskConfig } from '../src/config.js'

describe('defineProject', () => {
  it('is an identity function (returns its input)', () => {
    const cfg = { tasks: { build: { exec: { command: 'tsc' } } } }
    expect(defineProject(cfg)).toBe(cfg)
  })

  it('preserves nested literal types via the generic', () => {
    const cfg = defineProject({
      tasks: {
        build: {
          exec: { command: 'tsc' },
          inputs: { files: ['src/**'] },
          outputs: { files: ['dist/**'] },
          cache: true,
        },
      },
    })
    expect(cfg.tasks?.build?.outputs?.files).toEqual(['dist/**'])
    // The claim is about the TYPE, and the line above is a runtime one that
    // holds whether or not the generic narrows. `const T` is what keeps the
    // command a literal rather than widening it to `string`; this line is
    // the assertion, and it is checked by the gate's type-check, not here.
    const command: 'tsc' | undefined = cfg.tasks?.build?.exec?.command
    expect(command).toBe('tsc')
  })

  it('type-checks dependsOn bare entries against task keys', () => {
    // The valid forms: bare task key, `^name` (dep workspaces, incl.
    // `^all`), and `pkg#name` (cross-project). These must type-check.
    const cfg = defineProject({
      tasks: {
        build: { exec: { command: 'tsc' } },
        ci: { dependsOn: ['build', '^all', '^build', 'pkg#build'] },
      },
    })
    expect(cfg.tasks?.ci?.dependsOn).toContain('^all')
  })

  it('rejects a dependsOn entry that is not a task key', () => {
    defineProject({
      tasks: {
        build: { exec: { command: 'tsc' } },
        // @ts-expect-error 'biuld' is not a declared task key (typo of 'build').
        ci: { dependsOn: ['biuld'] },
      },
    })
  })

  it('a no-op task with empty inputs needs exec, in the types', () => {
    defineProject({
      tasks: {
        key: { inputs: { files: ['src/**'] } },
        // @ts-expect-error a no-op task keys on its inputs: none needs exec.
        empty: { inputs: { files: [] } },
        group: { dependsOn: ['key'] },
        run: { exec: { command: 'true' }, inputs: { files: [] } },
      },
    })
  })

  it('takes a preset typed TaskConfig, as schema.md § Presets writes it', () => {
    // A preset's `dependsOn` is `readonly string[]`: its names are not
    // literals, so there is nothing to check them against, and holding them
    // to the task keys refused every preset annotated `(): TaskConfig`.
    const tsBuild = (): TaskConfig => ({ exec: { command: 'tsc' }, dependsOn: ['^build'] })
    const cfg = defineProject({
      tasks: {
        build: tsBuild(),
        test: { exec: { command: 'bun test' }, dependsOn: ['build'] },
      },
    })
    expect(cfg.tasks.build.dependsOn).toEqual(['^build'])
    // CONTROL: an inline literal beside the preset is still checked.
    defineProject({
      tasks: {
        build: tsBuild(),
        // @ts-expect-error 'biuld' is not a declared task key.
        test: { exec: { command: 'bun test' }, dependsOn: ['biuld'] },
      },
    })
  })

  it('rejects a key the schema does not declare, at each level (D-69)', () => {
    // A generic argument skips the excess-property check, so each of these
    // type-checked and was refused only when vx loaded the config. Unused,
    // an expect-error is itself an error, so each line holds its level.
    defineProject({
      tasks: { build: { exec: { command: 'tsc' } } },
      // @ts-expect-error Turbo's `pipeline` is not a ProjectConfig key.
      pipeline: {},
    })
    defineProject({
      // @ts-expect-error vx spells it `outputs.files`.
      tasks: { build: { exec: { command: 'tsc' }, outputs: ['dist/**'] } },
    })
    defineProject({
      // @ts-expect-error `cwd` is not an ExecConfig key.
      tasks: { build: { exec: { command: 'tsc', cwd: 'x' } } },
    })
    defineProject({
      tasks: {
        build: {
          exec: { command: 'tsc' },
          inputs: { files: [] },
          // @ts-expect-error `cache` is true or false, not an object.
          cache: { remote: true },
          outputs: { files: [] },
        },
      },
    })
    defineProject({
      tasks: {
        build: {
          exec: { command: 'tsc' },
          // @ts-expect-error `globs` is not a InputsConfig key.
          inputs: { files: [], globs: [] },
          outputs: { files: [] },
          cache: true,
        },
      },
    })
    defineProject({
      tasks: {
        build: {
          exec: { command: 'tsc' },
          inputs: { files: [] },
          // @ts-expect-error `logs` is not a TaskOutputs key.
          outputs: { files: [], logs: 1 },
          cache: true,
        },
      },
    })
    // CONTROL: every declared key, a conditional spread and a cross-task
    // dependsOn still type-check.
    const ci = process.env['CI'] === '1'
    defineProject({
      tasks: {
        build: {
          description: 'd',
          dependsOn: ['^build'],
          exec: { command: 'tsc', env: { passThrough: ['A'] }, ...(ci ? { timeout: '1s' } : {}) },
          inputs: { files: ['src/**'], env: ['X'] },
          outputs: { files: ['dist/**'] },
          cache: true,
        },
        lint: { exec: { command: 'x' }, dependsOn: ['build'] },
      },
    })
  })

  it('rejects a typo in exec.env, exec.persistent and exec.sandbox (D-156)', () => {
    // A typo beside a real key in these objects type-checked and was refused
    // only at load: D-69 typed `exec` itself, not the objects inside it.
    defineProject({
      tasks: {
        a: {
          exec: {
            command: 'x',
            env: {
              passThrough: ['A'],
              // @ts-expect-error `defin` is a typo of `define`.
              defin: {},
            },
          },
        },
      },
    })
    defineProject({
      tasks: {
        a: {
          exec: {
            command: 'x',
            persistent: {
              readyWhen: 'up',
              // @ts-expect-error `readWhen` is a typo of `readyWhen`.
              readWhen: 'up',
            },
          },
        },
      },
    })
    defineProject({
      tasks: {
        a: {
          exec: {
            command: 'x',
            sandbox: {
              weakerWhenNested: true,
              // @ts-expect-error `alow` is a typo of `allow`.
              alow: {},
            },
          },
        },
      },
    })
    defineProject({
      tasks: {
        a: {
          exec: {
            command: 'x',
            sandbox: {
              allow: {
                read: [],
                // @ts-expect-error `reads` is not a grant.
                reads: [],
              },
              deny: {
                network: [],
                // @ts-expect-error `read` is not a denial.
                read: [],
              },
              ignore: {
                write: [],
                // @ts-expect-error `machLookup` cannot be ignored.
                machLookup: [],
              },
            },
          },
        },
      },
    })
    // CONTROL: every declared key at each of these levels type-checks.
    defineProject({
      tasks: {
        a: {
          exec: {
            command: 'x',
            env: { passThrough: ['A'], define: { B: '1' }, secret: ['C'] },
            persistent: { readyWhen: 'up' },
          },
        },
        b: {
          exec: {
            command: 'x',
            sandbox: {
              allow: {
                read: [],
                write: [],
                network: true,
                systemInfo: [],
                unixSockets: true,
                localBinding: [3000],
                machLookup: [],
                pty: false,
                gitConfig: false,
              },
              deny: { network: [] },
              ignore: { read: [], write: [], systemInfo: [], network: [] },
              weakerWhenNested: true,
              weakerNetworkIsolation: false,
            },
          },
        },
      },
    })
  })

  it('requires inputs.files — the one declaration vx will not infer', () => {
    // Architecture principle #2: caching is opt-in and `inputs.files`
    // is REQUIRED; there is no inferred-input path. The requirement lives
    // only in this type, and nothing asserted it, so it could become
    // optional with the whole suite green — and a task declaring `cache`
    // with no `files` would then key on nothing it reads.
    defineProject({
      tasks: {
        // @ts-expect-error `files` is required on inputs.
        build: { exec: { command: 'tsc' }, inputs: {}, outputs: { files: [] }, cache: true },
      },
    })
    // CONTROL: the same task with an explicit (even empty) files list is fine.
    defineProject({
      tasks: {
        build: {
          exec: { command: 'tsc' },
          inputs: { files: [] },
          outputs: { files: [] },
          cache: true,
        },
      },
    })
  })
})

describe('defineWorkspace', () => {
  it('is an identity function (returns its input)', () => {
    const cfg = { run: { concurrency: 4 } }
    expect(defineWorkspace(cfg)).toBe(cfg)
  })

  it('is constrained to the workspace schema and does not widen its return', () => {
    const ws = defineWorkspace({ run: { concurrency: 4 } })
    // Widening the return to `WorkspaceConfig` makes every field optional
    // again, so this stops compiling — the generic is what carries the
    // caller's own shape back out.
    const concurrency: number = ws.run.concurrency
    expect(concurrency).toBe(4)

    // @ts-expect-error `notAWorkspaceKey` is not part of WorkspaceConfig.
    defineWorkspace({ notAWorkspaceKey: 1 })
  })

  it('rejects an undeclared key beside a declared one (D-70)', () => {
    // A lone unknown key fails TypeScript's weak-type check (above); beside
    // a known one the generic skipped the excess-property check, so a typo
    // type-checked. Each expect-error, unused without the fix, is an error.
    // @ts-expect-error `concurency` is a typo of `concurrency`.
    defineWorkspace({ plugins: [], run: { concurency: 4 } })
    // @ts-expect-error Turbo's `pipeline` is not a WorkspaceConfig key.
    defineWorkspace({ cache: { dir: '.vx' }, pipeline: {} })
    // @ts-expect-error `severty` is a typo of `severity`.
    defineWorkspace({ inputs: { stability: { strategy: 'immutable', severty: 'warn' } } })
    // @ts-expect-error `exclusiveOutput` is a typo of `exclusiveOutputs` (D-155).
    defineWorkspace({ run: { rules: { exclusiveOutput: false } } })
    // One good key beside the bad one: a lone unknown key already failed.
    // @ts-expect-error `captureTale` is a typo of `captureTail`.
    defineWorkspace({ run: { logs: { captureHead: '8MiB', captureTale: '1MiB' } } })
    // @ts-expect-error `min` is no key of `run.secrets`.
    defineWorkspace({ run: { secrets: { minLength: 8, min: 1 } } })
    // @ts-expect-error `alow` is a typo of `allow`.
    defineWorkspace({ run: { rules: { dependencies: [{ from: 'a', deny: ['b'], alow: ['c'] }] } } })
    // @ts-expect-error `failure` is a typo of `failures`.
    defineWorkspace({ cache: { upload: { failures: 'ci', failure: 'ci' } } })
    // @ts-expect-error `decompres` is a typo of `decompress`.
    defineWorkspace({ cache: { store: { decompress: true, decompres: true } } })
    // @ts-expect-error `uplod` is a typo of `upload`.
    defineWorkspace({ cache: { concurrency: { download: 8, uplod: 4 } } })
    // @ts-expect-error `retain` is no key of `history`.
    defineWorkspace({ history: { retention: '30d', retain: 1 } })
    // @ts-expect-error `affectd` is a typo of `affected`.
    defineWorkspace({ pipelines: { pr: { tasks: ['build'], affectd: true } } })
    // CONTROL: the same levels, spelled right.
    defineWorkspace({
      run: {
        logs: { captureHead: '8MiB' },
        secrets: { minLength: 8 },
        rules: { dependencies: [{ from: 'a', deny: ['b'] }] },
      },
      cache: {
        upload: { failures: 'ci' },
        store: { decompress: true },
        concurrency: { upload: 4 },
      },
      history: { retention: '30d' },
      pipelines: { pr: { tasks: ['build'], affected: true } },
    })
    // @ts-expect-error a duration carries its unit.
    defineWorkspace({ run: { timeout: 1000 } })
    // CONTROL: every declared key type-checks.
    defineWorkspace({
      baseBranch: 'main',
      run: {
        concurrency: '50%',
        schedule: 'critical-path',
        timeout: '10m',
        retries: 1,
        failFast: false,
        rules: { exclusiveOutputs: false },
      },
      cache: {
        dir: '.vx',
        policy: 'local:rw',
        download: 'all',
      },
      inputs: { stability: { strategy: 'mutable', severity: 'error' } },
      watch: { poll: true },
      plugins: [],
    })
  })

  it('requires a plugin to carry a name', () => {
    defineWorkspace({
      // @ts-expect-error a plugin without a `name` is not a Plugin.
      plugins: [{ teardown() {} }],
    })
  })
})

describe('the plugin vocabulary config.ts owns', () => {
  it('PLUGIN_PACKAGE is the REGISTRY symbol under its exact key', () => {
    // A plugin package imports its own copy of @vzn/vx beside a compiled
    // binary's, and the two copies must stamp and check the same key. Both
    // halves matter and neither had a witness: a plain `Symbol()` is unique
    // per copy, and a different key string silently stops recognising every
    // plugin built against the old one. `Symbol.for` in a test is the same
    // global registry lookup the other copy would do.
    // Widened to `symbol`: the constant's type is `unique symbol`, which
    // has no overlap with the registry lookup's `symbol` as far as the
    // type-checker is concerned — the claim here is the runtime identity.
    const stamped: symbol = PLUGIN_PACKAGE
    expect(stamped).toBe(Symbol.for('vx.plugin.package'))
  })

  it('PLUGIN_HOOKS is this list, in pipeline order', () => {
    // "Every hook a plugin may fill, IN PIPELINE ORDER — THE list." The
    // doc-drift suites ask only that each name appears SOMEWHERE, so the
    // order — which `vx info`'s seam column and the stage tables render —
    // was free. Written out rather than derived, so it cannot agree with
    // whatever the constant happens to say.
    expect([...PLUGIN_HOOKS]).toEqual([
      'config',
      'discover',
      'project',
      'graph',
      'key',
      'fingerprint',
      'measures',
      'schedule',
      'admit',
      'executor',
      'sandbox',
      'cache',
      'telemetry',
      'output',
      'setup',
      'commands',
      'teardown',
    ])
  })

  it('PLUGIN_FUNCTION_HOOKS is every hook except the three that are objects', () => {
    // The loader demands a function of each of these, so membership decides
    // what it refuses: `commands` is a record, `fingerprint` a claim
    // object and `sandbox` a runtime, and admitting any would reject a legal plugin.
    expect([...PLUGIN_FUNCTION_HOOKS]).toEqual([
      'config',
      'discover',
      'project',
      'graph',
      'key',
      'measures',
      'schedule',
      'admit',
      'executor',
      'cache',
      'telemetry',
      'output',
      'setup',
      'teardown',
    ])
    // And both directions against the list it is filtered from, so a hook
    // added to PLUGIN_HOOKS cannot quietly go missing here.
    const all: readonly string[] = PLUGIN_HOOKS
    const fns: readonly string[] = PLUGIN_FUNCTION_HOOKS
    expect(all.filter((h) => !fns.includes(h))).toEqual(['fingerprint', 'sandbox', 'commands'])
    expect(fns.filter((h) => !all.includes(h))).toEqual([])
  })
})
