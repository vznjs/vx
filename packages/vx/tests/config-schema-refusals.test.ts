// Refusals in `workspace/config-schema.ts` that the 628-method sweep (item
// 653) found unheld: each row names the arm it holds, and each went red with
// that arm deleted alone. Messages are compared whole (`toBe`) — a substring
// probe would be satisfied by a neighbouring refusal's text.
import { describe, expect, it } from 'bun:test'
import type { WorkspaceConfig } from '../src/config.js'
import { validateProjectConfig, validateWorkspace } from '../src/workspace/config-schema.js'
import { parseDependencySpec } from '../src/util/dependency-spec.js'
import { testPlugin } from './helpers/plugin.js'

const WS = '/ws/.vx/workspace.ts'
const CFG = '/ws/pkg/vx.config.ts'

function refusal(config: unknown): string | null {
  try {
    validateWorkspace(config as WorkspaceConfig, WS)
    return null
  } catch (err) {
    expect((err as Error).name).toBe('UserError')
    return (err as Error).message
  }
}

/** The message a one-task project config `{ tasks: { t: task } }` is refused with, or null. */
function taskRefusal(task: unknown): string | null {
  try {
    validateProjectConfig({ tasks: { t: task } } as never, CFG)
    return null
  } catch (err) {
    expect((err as Error).name).toBe('UserError')
    return (err as Error).message
  }
}

// A branch is the checkout's, never the config's (2026-10-14): a
// committed one would mislabel every other branch's runs.
describe('run.branch in the workspace config', () => {
  it('is refused as an unknown key', () => {
    expect(refusal({ run: { branch: 'main' } })).toBe(
      `${WS}: \`run\` has unknown field "branch" (allowed: concurrency, failFast, killGrace, logs, pluginTimeout, retries, rules, schedule, secrets, timeout)`,
    )
  })
})

// JSON writes a non-finite number as null: `concurrency: 1e400` was
// refused as "(got null)", a value the file never held.
describe('a non-finite number in the workspace config', () => {
  it('is quoted as written', () => {
    const rule = "must be a positive integer, or a share of the cores like '50%'"
    expect([Infinity, -Infinity, NaN].map((n) => refusal({ run: { concurrency: n } }))).toEqual([
      `${WS}: \`run.concurrency\` ${rule} (got Infinity)`,
      `${WS}: \`run.concurrency\` ${rule} (got -Infinity)`,
      `${WS}: \`run.concurrency\` ${rule} (got NaN)`,
    ])
  })
})

// Item 1099: a command of whitespace alone passed as non-empty and ran as
// a no-op success, cached.
describe('an empty command in any spelling', () => {
  it('is refused', () => {
    for (const command of ['', '   ', '\n', '\t \n']) {
      expect(taskRefusal({ exec: { command } })).toBe(
        `${CFG}: tasks.t.exec.command must be a non-empty string`,
      )
    }
    // An `exec` with no command at all is refused the same way, never run as a no-op.
    expect(taskRefusal({ exec: {} })).toBe(
      `${CFG}: tasks.t.exec.command must be a non-empty string`,
    )
    // CONTROL: a command with text around whitespace stands.
    expect(taskRefusal({ exec: { command: ' true ' } })).toBeNull()
  })
})

// X-22: whitespace alone made a directory of spaces, or a no-op probe.
describe('whitespace-only values', () => {
  it('a cache.dir or runtime probe of spaces is refused', () => {
    expect([refusal({ cache: { dir: '   ' } }), refusal({ cache: { dir: '.vx/c' } })]).toEqual([
      `${WS}: \`cache.dir\` must be a non-blank string (got "   ")`,
      null,
    ])
    const probe = (runtime: string[]) =>
      taskRefusal({
        exec: { command: 'x' },
        inputs: { files: ['src/**'], runtime },
        outputs: { files: [] },
        cache: true,
      })
    expect([probe(['   ']), probe(['\t\n']), probe(['node -v'])]).toEqual([
      `${CFG}: tasks.t.inputs.runtime must be an array of non-empty shell command strings with no NUL`,
      `${CFG}: tasks.t.inputs.runtime must be an array of non-empty shell command strings with no NUL`,
      null,
    ])
  })
})

// A NUL in a workspace path or ref loaded, then failed the run with
// Node's argument error: the cache dir's message blamed the workspace's
// permissions, and a base ref's named `args[3]` and nothing in the config.
describe('a NUL in a workspace string', () => {
  it('is refused in cache.dir and baseBranch', () => {
    expect([
      refusal({ cache: { dir: 'a\0b' } }),
      refusal({ baseBranch: 'main\0x' }),
      refusal({ baseBranch: 'release/2' }),
    ]).toEqual([
      `${WS}: \`cache.dir\` holds a NUL, which no path can carry`,
      `${WS}: \`baseBranch\` must be a branch name like 'main'`,
      null,
    ])
  })
})

// `origin/main` passed as a branch: vx asks for `origin/origin/main`,
// found no base, and a run on main took a branch's cache scope.
describe('a baseBranch spelled as a ref', () => {
  it('is refused: the branch alone, as git names it after origin/', () => {
    expect([
      refusal({ baseBranch: 'origin/main' }),
      refusal({ baseBranch: 'refs/heads/main' }),
      refusal({ baseBranch: 'refs/remotes/origin/main' }),
      refusal({ baseBranch: 'main' }),
      refusal({ baseBranch: 'release/origin' }),
    ]).toEqual([
      `${WS}: \`baseBranch\` must be a branch name like 'main'`,
      `${WS}: \`baseBranch\` must be a branch name like 'main'`,
      `${WS}: \`baseBranch\` must be a branch name like 'main'`,
      null,
      null,
    ])
  })
})

// A name `git check-ref-format --branch` refuses loaded, and every
// `--affected` run then refused with "no base here: set baseBranch".
it('a baseBranch git takes as no branch is refused', () => {
  for (const bad of [
    '@{u}',
    'main.lock',
    'a/.b',
    '.main',
    'main/',
    'a//b',
    'main.',
    '@',
    'HEAD',
    'a\u0001b',
    'a\u007fb',
  ])
    expect(refusal({ baseBranch: bad })).toBe(
      `${WS}: \`baseBranch\` must be a branch name like 'main'`,
    )
  for (const good of ['main', 'release/2.x', 'v1.0', 'feat@x', 'a.lock.b', 'heads'])
    expect(refusal({ baseBranch: good })).toBeNull()
})

describe('workspace refusals the sweep found unheld (item 653)', () => {
  it('a fractional concurrency is refused — the integer arm, past the positivity one', () => {
    expect(refusal({ run: { concurrency: 1.5 } })).toBe(
      `${WS}: \`run.concurrency\` must be a positive integer, or a share of the cores like '50%' (got 1.5)`,
    )
    // Control: an integer passes, so the row is not held by a coarser gate.
    expect(refusal({ run: { concurrency: 2 } })).toBeNull()
  })

  it('an EMPTY package stamp is refused like a missing one', () => {
    // `definePlugin` never stamps '' (a nameless package.json is refused
    // there), but the stamp is a registry symbol another copy of vx writes,
    // and this schema is the one boundary every plugin crosses.
    const forged = { name: '', [Symbol.for('vx.plugin.package')]: '', teardown() {} }
    expect(refusal({ plugins: [forged] })).toBe(
      `${WS}: \`plugins[0]\` must come from definePlugin(import.meta, { … }) — a plugin's name is its package name`,
    )
    // Control: the same object stamped with a real name validates.
    const stamped = { name: 'p', [Symbol.for('vx.plugin.package')]: 'p', teardown() {} }
    expect(refusal({ plugins: [stamped] })).toBeNull()
  })

  // X-19: a misspelled hook was never called and never said.
  it('a key that names no hook is refused, the nearest hinted', () => {
    const p = (hooks: object) => ({ ...testPlugin('x19', { setup() {} }), ...hooks })
    expect([
      refusal({ plugins: [p({ excutor: () => null })] }),
      refusal({ plugins: [p({ zzzzzzzz: 1 })] }),
      refusal({ plugins: [p({ teardown() {} })] }),
    ]).toEqual([
      `${WS}: plugin 'x19' declares 'excutor', which is no plugin hook — did you mean 'executor'?`,
      `${WS}: plugin 'x19' declares 'zzzzzzzz', which is no plugin hook (hooks: config, discover, project, graph, key, fingerprint, measures, schedule, admit, executor, cache, telemetry, output, setup, commands, teardown)`,
      null,
    ])
  })

  // X-21: a flag-like or empty verb loaded and could never run. A verb
  // with a space or shell syntax broke or injected into `vx completions`.
  it('a verb no command line reaches is refused', () => {
    const p = (verb: string) => ({
      ...testPlugin('x21', { teardown() {} }),
      commands: { [verb]: { description: 'd', run: () => 0 } },
    })
    const why = (verb: string) =>
      `${WS}: plugin 'x21' declares command '${verb}', which is not a word — a verb is a letter or digit, then letters, digits, ':', '.', '_' or '-'`
    expect([
      refusal({ plugins: [p('--version')] }),
      refusal({ plugins: [p('')] }),
      refusal({ plugins: [p(' ')] }),
      refusal({ plugins: [p('a b')] }),
      refusal({ plugins: [p('$(touch x)')] }),
      refusal({ plugins: [p('x;y')] }),
      refusal({ plugins: [p('deploy')] }),
      refusal({ plugins: [p('db:migrate.v2_x-1')] }),
    ]).toEqual([
      why('--version'),
      why(''),
      why(' '),
      why('a b'),
      why('$(touch x)'),
      why('x;y'),
      null,
      null,
    ])
  })

  it('a non-object `commands` is refused, not read as a plugin that contributes a verb', () => {
    // `Object.entries(7)` is `[]`: without the shape check the plugin passes
    // the at-least-one-capability rule on a `commands` that declares nothing.
    const p = { ...testPlugin('sweep-653-cmd', { teardown() {} }), commands: 7 }
    expect(refusal({ plugins: [p] })).toBe(
      `${WS}: \`plugins[0].commands\` of plugin '${p.name}' must be an object`,
    )
  })

  it('a `commands` array is refused, not read as the verbs 0, 1, …', () => {
    const p = testPlugin('sweep-cmd-list', {
      commands: [{ description: 'd', run: () => 0 }] as never,
    })
    expect(refusal({ plugins: [p] })).toBe(
      `${WS}: \`plugins[0].commands\` must be an object keyed by verb, not an array`,
    )
  })

  it('a fingerprint `digests` that is no function is refused', () => {
    const claim = { files: ['bun.lock'], affected: () => new Set<string>(), digests: {} }
    const p = testPlugin('sweep-fp-digests', { fingerprint: claim as never })
    expect(refusal({ plugins: [p] })).toBe(
      `${WS}: \`plugins[0].fingerprint\` of plugin '${p.name}' must be { files: [name, …], affected: function, extraFiles?: function, digests?: function }`,
    )
  })

  it('a fingerprint claim over NO files is refused', () => {
    const claim = { files: [], affected: () => new Set<string>() }
    const p = testPlugin('sweep-653-fp', { fingerprint: claim as never })
    expect(refusal({ plugins: [p] })).toBe(
      `${WS}: \`plugins[0].fingerprint\` of plugin '${p.name}' must be { files: [name, …], affected: function, extraFiles?: function, digests?: function }`,
    )
    // Control: the same claim over a file core folds validates.
    const ok = testPlugin('sweep-653-fp-ok', {
      fingerprint: { files: ['bun.lock'], affected: () => new Set<string>() } as never,
    })
    expect(refusal({ plugins: [ok] })).toBeNull()
  })
})

describe('setting refusals the sweep found unheld (item 653)', () => {
  it('a NUMBER size is refused by name, not by a TypeError from parseSize', () => {
    // `parseSize` takes a string; the type arm is what keeps a number from it.
    expect(refusal({ cache: { store: { embeddings: 1048576 } } })).toBe(
      `${WS}: \`cache.store.embeddings\` takes a size with its unit, like '1048576B' (got 1048576)`,
    )
    expect(refusal({ cache: { store: { embeddings: '1048576B' } } })).toBeNull()
  })

  it('a bigint or symbol value is refused by name, not by a TypeError from quoting it', () => {
    // The workspace file has no JSON rule before its schema; the fuzz found it.
    expect(refusal({ run: { timeout: 30n } })).toBe(
      `${WS}: \`run.timeout\` must be a duration like '500ms', '30s' or '5m', at most 24 days (got 30n)`,
    )
    expect(refusal({ cache: { store: { embeddings: Symbol('s') } } })).toBe(
      `${WS}: \`cache.store.embeddings\` must be false, or a size like '32KiB' (got Symbol(s))`,
    )
    // A proxy whose trap throws: quoting it was vx's own stack and "bug in vx".
    const trap = new Proxy(
      {},
      {
        ownKeys: () => {
          throw new Error('k')
        },
      },
    )
    expect(refusal({ run: { concurrency: [trap] } })).toMatch(
      /`run\.concurrency` .*\(got a value that threw when read \(k\)\)$/,
    )
    const p = testPlugin('fz-fp-bigint', {
      fingerprint: { files: [1n], affected: () => new Set<string>() } as never,
    })
    expect(refusal({ plugins: [p] })).toBe(
      `${WS}: plugin 'fz-fp-bigint' claims fingerprint file 1n, which is not a file name at the workspace root`,
    )
  })
})

describe('task refusals the sweep found unheld (item 653)', () => {
  it('a persistent task with a cache is refused', () => {
    expect(
      taskRefusal({
        exec: { command: 'x', persistent: {} },
        inputs: { files: [] },
        outputs: { files: [] },
        cache: true,
      }),
    ).toBe(
      `${CFG}: tasks.t: \`cache\` is not allowed on a persistent task — persistent tasks don't terminate, so there's no exit to cache`,
    )
  })

  // Its outputs were never cleaned or checked: a setup step that exited 0
  // without its literal output passed green, where a one-shot task fails.
  it('a persistent task with outputs is refused', () => {
    const t = (outputs: object) =>
      taskRefusal({ exec: { command: 'x', persistent: { readyWhen: 'up' } }, outputs })
    expect(t({ files: ['o.txt'] })).toBe(
      `${CFG}: tasks.t: \`outputs\` is not allowed on a persistent task — vx never cleans, checks or saves what a persistent task writes; let a one-shot task it depends on write them`,
    )
    expect(t({ files: [], workspaceFiles: ['o.txt'] })).toContain('`outputs` is not allowed')
    expect(t({ files: [] })).toBeNull()
  })

  it('a remote that is neither a boolean nor "only" is refused', () => {
    expect(taskRefusal({ exec: { command: 'x', remote: 'yes' } })).toBe(
      `${CFG}: tasks.t.exec.remote must be a boolean or 'only' (or omitted)`,
    )
    // Controls: each accepted spelling passes ('only' with the cache it needs).
    for (const remote of [true, false]) {
      expect(taskRefusal({ exec: { command: 'x', remote } })).toBeNull()
    }
    expect(
      taskRefusal({
        exec: { command: 'x', remote: 'only' },
        inputs: { files: [] },
        outputs: { files: [] },
        cache: true,
      }),
    ).toBeNull()
  })

  // schema.md said an 'only' task must declare `cache`, and nothing held
  // it: the task loaded, and the REAPI executor refused it at run time
  // for want of described inputs (item 1001).
  it("an uncached remote 'only' task is refused", () => {
    expect(taskRefusal({ exec: { command: 'x', remote: 'only' } })).toBe(
      `${CFG}: tasks.t.exec.remote 'only' needs \`cache: true\`: its inputs are what a worker ` +
        `reproduces and its key is the address of its remote record`,
    )
  })

  it('a non-object env is refused, not read as an env with no fields', () => {
    // `Object.keys(5)` is `[]`, so the unknown-key check below passes it.
    expect(taskRefusal({ exec: { command: 'x', env: 5 } })).toBe(
      `${CFG}: tasks.t.exec.env must be an object (or omitted)`,
    )
  })

  it('an ARRAY define is refused — its index would be the variable name', () => {
    expect(taskRefusal({ exec: { command: 'x', env: { define: ['X=1'] } } })).toBe(
      `${CFG}: tasks.t.exec.env.define must be an object of name:value string pairs`,
    )
    expect(taskRefusal({ exec: { command: 'x', env: { define: { X: '1' } } } })).toBeNull()
  })

  // An env name holds no `=` (the child split `A=B` into `A` = `B=x`), is
  // not empty (dropped) and holds no NUL (the spawn failed with a hint
  // about exit 127); a define value holds no NUL either (item 999).
  it('an env name that no environment can hold is refused in every list', () => {
    const define = (d: object) => taskRefusal({ exec: { command: 'x', env: { define: d } } })
    for (const k of ['A=B', '', 'A\0B']) {
      expect(define({ [k]: 'x' })).toBe(
        `${CFG}: tasks.t.exec.env.define: ${JSON.stringify(k)} is not an env var name (non-empty, no '=' or NUL)`,
      )
    }
    expect(define({ A: 'x\0y' })).toBe(
      `${CFG}: tasks.t.exec.env.define.A must be a string with no NUL`,
    )
    for (const n of ['A=B', 'A\0B']) {
      expect(taskRefusal({ exec: { command: 'x', env: { passThrough: [n] } } })).toBe(
        `${CFG}: tasks.t.exec.env.passThrough must be an array of env var names (non-empty, no '=' or NUL)`,
      )
      expect(cacheRefusal({ files: [], env: [n] })).toBe(
        `${CFG}: tasks.t.inputs.env must be an array of env var names (non-empty, no '=' or NUL)`,
      )
    }
    // Item 1090: a glob character but `*` passed nothing through and loaded clean.
    for (const n of ['A?', 'A{B,C}', 'A[B]']) {
      expect(taskRefusal({ exec: { command: 'x', env: { passThrough: [n] } } })).toBe(
        `${CFG}: tasks.t.exec.env.passThrough: ${JSON.stringify(n)} — \`*\` is the only wildcard in env names`,
      )
    }
    // L-14: `env.secret` names the variables masked whatever their name.
    for (const n of ['A=B', 'A\0B', '', 'GH_*']) {
      expect(taskRefusal({ exec: { command: 'x', env: { secret: [n] } } })).toBe(
        `${CFG}: tasks.t.exec.env.secret must be an array of env var names (non-empty, no '=', NUL or wildcard)`,
      )
    }
    expect(taskRefusal({ exec: { command: 'x', env: { secret: 'GH_PAT' } } })).toBe(
      `${CFG}: tasks.t.exec.env.secret must be an array of env var names (non-empty, no '=', NUL or wildcard)`,
    )
    expect(taskRefusal({ exec: { command: 'x', env: { secret: ['GH_PAT'] } } })).toBeNull()
    // `sh` (dash on Linux) drops a name that is no shell identifier from the
    // environment it hands the command: `my.var` loaded clean and never
    // reached the task there, and did under macOS's bash.
    for (const n of ['my.var', 'A-B', '1A', 'A B', 'ü']) {
      expect(define({ [n]: 'x' })).toBe(
        `${CFG}: tasks.t.exec.env.define: ${JSON.stringify(n)} is not a shell variable name ([A-Za-z_][A-Za-z0-9_]*); sh would drop it before the task runs`,
      )
      expect(taskRefusal({ exec: { command: 'x', env: { passThrough: [n] } } })).toBe(
        `${CFG}: tasks.t.exec.env.passThrough: ${JSON.stringify(n)} is not a shell variable name ([A-Za-z_][A-Za-z0-9_]*); sh would drop it before the task runs`,
      )
    }
    expect(define({ _a1: 'x' })).toBeNull()
    // vx sets these over every layer: a define was keyed and never seen.
    for (const n of ['VX_RUN_WORKSPACE', 'VX_RUN_TASK', 'VX_RUN_TREE']) {
      expect(define({ [n]: 'x' })).toBe(
        `${CFG}: tasks.t.exec.env.define: vx sets ${n} for every task, over any define, so this value never reaches it`,
      )
    }
    expect(define({ VX_RUN: 'x' })).toBeNull()
    // `PATH: '$PATH:./bin'` set PATH to that text: every tool outside
    // node_modules/.bin was "command not found".
    for (const [k, v] of [
      ['PATH', '$PATH:./bin'],
      ['PATH', './bin:${PATH}'],
      ['NODE_OPTIONS', '$NODE_OPTIONS --max-old-space-size=4096'],
    ] as const)
      expect(define({ [k]: v })).toBe(
        `${CFG}: tasks.t.exec.env.define.${k}: ${JSON.stringify(v)} names $${k}, which vx does not expand — ` +
          `a define is the value itself; extend it in the command instead (\`${k}="$${k}:…" cmd\`)`,
      )
    for (const [k, v] of [
      ['PATH', '/opt/bin:/usr/bin'],
      ['PATH', '$PATHS'],
      ['PASS', 'a$b'],
      ['X', '$PATH'],
    ] as const)
      expect(define({ [k]: v })).toBeNull()
    // Controls: a name with no `=` or NUL, and a value holding `=`, pass.
    expect(define({ A_B: 'x=y' })).toBeNull()
    expect(taskRefusal({ exec: { command: 'x', env: { passThrough: ['A_B'] } } })).toBeNull()
    expect(cacheRefusal({ files: [], env: ['A_B'] })).toBeNull()
  })

  // No argv carries a NUL: the spawn refused one and the task failed as
  // exit 127, "not on this task's PATH", the NUL printed as a space (D-4).
  it('a command holding a NUL is refused where the config names it', () => {
    expect(taskRefusal({ exec: { command: 'echo a\0b' } })).toBe(
      `${CFG}: tasks.t.exec.command holds a NUL, which no command line can carry`,
    )
    for (const field of ['runtime', 'workspaceRuntime']) {
      expect(cacheRefusal({ files: [], [field]: ['node -v\0'] })).toBe(
        `${CFG}: tasks.t.inputs.${field} must be an array of non-empty shell command strings with no NUL`,
      )
      expect(cacheRefusal({ files: [], [field]: ['node -v'] })).toBeNull()
    }
    // Control: a command with an escaped `\0` in its text, which the shell reads.
    expect(taskRefusal({ exec: { command: "printf 'a\\0b'" } })).toBeNull()
  })

  // A lone surrogate has no UTF-8 form: the spawn wrote U+FFFD for it, so
  // `printf '\ud800'` and `printf '\udfff'` held two keys and ran one command,
  // other bytes than the config said (key fuzzer, 2026-11-22).
  it('a command or define value holding a lone surrogate is refused', () => {
    const tail =
      ' holds a lone surrogate, which UTF-8 cannot carry: the task would run U+FFFD in its place'
    for (const bad of ['\ud800', 'a\udfffb', '\udc00\ud800']) {
      expect(taskRefusal({ exec: { command: `echo ${bad}` } })).toBe(
        `${CFG}: tasks.t.exec.command${tail}`,
      )
      expect(taskRefusal({ exec: { command: 'x', env: { define: { A: bad } } } })).toBe(
        `${CFG}: tasks.t.exec.env.define.A${tail}`,
      )
      for (const field of ['runtime', 'workspaceRuntime']) {
        expect(cacheRefusal({ files: [], [field]: [`echo ${bad}`] })).toBe(
          `${CFG}: tasks.t.inputs.${field}${tail}`,
        )
      }
    }
    // Control: a pair is one code point, which UTF-8 carries.
    expect(taskRefusal({ exec: { command: 'echo 😀', env: { define: { A: '😀' } } } })).toBeNull()
    expect(cacheRefusal({ files: [], runtime: ['echo 😀'] })).toBeNull()
  })

  // Each shape loaded and could not be referenced: `x#y` read as project
  // `x`, `^gen` as the dependencies' `gen`, `''` ran as `a#` and `vx run a#`
  // refused it (item 1000).
  it('a task name dependsOn and the CLI cannot name is refused', () => {
    const named = (name: string): string | null => {
      try {
        validateProjectConfig({ tasks: { [name]: { exec: { command: 'x' } } } } as never, CFG)
        return null
      } catch (err) {
        return (err as Error).message
      }
    }
    const tail = ' — dependsOn, inputs.tasks and the CLI could not name it. Rename the task.'
    for (const [name, why] of [
      ['', 'is empty'],
      ['  ', 'is empty'],
      [' sp ', 'has surrounding whitespace'],
      ['x#y', "holds '#', which separates a project from its task"],
      ['b.*', "holds '*', which makes it a pattern"],
      // `--exclude-dependencies=x,y` read it as two names.
      ['x,y', "holds ',', which --exclude-dependencies reads as a list"],
      ['^gen', "starts with '^', which names dependencies' tasks or negates"],
      ['!gen', "starts with '!', which names dependencies' tasks or negates"],
      // `vx run -x` read it as a flag.
      ['-x', "starts with '-', which the CLI reads as a flag"],
      // Printed raw by the status line, `ESC ]0;` retitled the terminal.
      ['b\x1b]0;x\x07', 'holds a control character'],
      ['b\rc', 'holds a control character'],
    ] as const) {
      expect(named(name)).toBe(`${CFG}: task name ${JSON.stringify(name)} ${why}${tail}`)
    }
    // Controls: the separators vx does not read inside a name pass.
    for (const name of ['build:prod', 'e2e-ci--src/app.cy.ts', 'gen^2', 'a!b', 'lint.fix']) {
      expect(named(name)).toBeNull()
    }
  })

  it('a project name holding a control character is refused', () => {
    const named = (name: string): string | null => {
      try {
        validateProjectConfig({ name, tasks: {} } as never, CFG)
        return null
      } catch (err) {
        return (err as Error).message
      }
    }
    expect(named('a\x1b]0;x\x07')).toBe(
      `${CFG}: \`name\` "a\\u001b]0;x\\u0007" holds a control character — rename the project`,
    )
    expect(named('@acme/ui')).toBeNull()
  })

  // `run.retries` refused what no attempt count can be; a task's own took
  // 1e20 and retried a failing task without end.
  it("a task's retries are held to run.retries' rule", () => {
    expect(taskRefusal({ exec: { command: 'x', retries: 1e20 } })).toBe(
      `${CFG}: tasks.t.exec.retries must be a non-negative integer (got 100000000000000000000)`,
    )
    expect(taskRefusal({ exec: { command: 'x', retries: 3 } })).toBeNull()
  })

  // `vx show` printed a tag raw: `ESC ]0;` retitled the terminal.
  it('a tag holding a control character is refused', () => {
    const tagged = (tag: string): string | null => {
      try {
        validateProjectConfig({ tags: [tag] } as never, CFG)
        return null
      } catch (err) {
        return (err as Error).message
      }
    }
    expect(tagged('t\x1b]0;x\x07')).toBe(
      `${CFG}: tag "t\\u001b]0;x\\u0007" holds a control character — rename the tag`,
    )
    expect(tagged('team-ui')).toBeNull()
  })

  // A project output under `workspace-outputs/` read back as a workspace
  // output: every hit was a corrupt artifact, dropped and run again.
  it('an output glob under the reserved workspace-outputs/ is refused (X-30)', () => {
    const out = (g: string) =>
      taskRefusal({
        exec: { command: 'x' },
        inputs: { files: [] },
        outputs: { files: ['dist/**', g] },
        cache: true,
      })
    for (const g of [
      'workspace-outputs/**',
      './workspace-outputs/o',
      'workspace-outputs',
      '{out,workspace-outputs}/**',
    ]) {
      expect(out(g)).toBe(
        `${CFG}: tasks.t.outputs.files: "${g}" is under workspace-outputs/, a name vx's ` +
          `artifacts reserve for outputs.workspaceFiles — write the task's files to another directory`,
      )
    }
    // Controls: a neighbour's name, a nested one, and a take-back.
    for (const g of ['workspace-outputs2/**', 'out/workspace-outputs/**', '!workspace-outputs/x']) {
      expect(out(g)).toBeNull()
    }
  })

  // vx never saves, cleans or restores these (`OUTPUT_NEVER`): `.vx/x`
  // loaded, the command wrote it, and the task passed saving an empty entry;
  // `vx.lock.json` overwrote the lock's review copy.
  it('.git/, .vx/ and vx.lock.json as outputs are refused', () => {
    const out = (files: string[], workspaceFiles?: string[]) =>
      taskRefusal({
        exec: { command: 'x' },
        inputs: { files: [] },
        outputs: { files, ...(workspaceFiles ? { workspaceFiles } : {}) },
        cache: true,
      })
    const why = (field: string, g: string, own: string) =>
      `${CFG}: tasks.t.outputs.${field}: "${g}" is ${own}, which vx never saves, cleans or ` +
      `restores, so the task would save nothing — write its files to another directory`
    for (const [g, own] of [
      ['.vx/x', 'under .vx/'],
      ['./.vx/**', 'under .vx/'],
      ['.git/hooks/pre-commit', 'under .git/'],
      ['.git', 'under .git/'],
      ['{out,.vx}/**', 'under .vx/'],
      ['vx.lock.json', "vx.lock.json, the lock's review copy"],
    ] as const) {
      expect(out(['dist/**', g])).toBe(why('files', g, own))
    }
    for (const [g, own] of [
      ['.vx/out', 'under .vx/'],
      ['packages/a/vx.lock.json', "vx.lock.json, the lock's review copy"],
    ] as const) {
      expect(out(['dist/**'], [g])).toBe(why('workspaceFiles', g, own))
    }
    // Controls: a build's own .git or lock deeper down, neighbours, a take-back.
    for (const g of ['dist/.git/**', 'dist/vx.lock.json', '.vxrc', '.github/x', '!.vx/**']) {
      expect(out(['dist/**', g])).toBeNull()
    }
    expect(out(['dist/**'], ['packages/a/.vx/x', 'out/**'])).toBeNull()
  })

  // `outputs: ['**']` loaded, and the clean before the run deleted the
  // project's source, package.json and vx.config while the run reported
  // success; the message for '.' had suggested `**` (item 1002).
  it("an output glob that takes the project's config is refused; package.json is no core file", () => {
    const out = (g: string) =>
      taskRefusal({
        exec: { command: 'x' },
        inputs: { files: [] },
        outputs: { files: [g] },
        cache: true,
      })
    const why = (g: string, own: string) =>
      `${CFG}: tasks.t.outputs.files: "${g}" covers the project's own ${own} — vx deletes a ` +
      `task's outputs before it runs and restores them on a hit, so the project would lose ` +
      `its config. Name the directory the task writes, such as "dist/**", ` +
      `or take the file back with "!${own}".`
    expect(out('**')).toBe(why('**', 'vx.config.ts'))
    expect(out('vx.config.*')).toBe(why('vx.config.*', 'vx.config.ts'))
    expect(out('*.ts')).toBe(why('*.ts', 'vx.config.ts'))
    expect(out('.')).toBe(
      `${CFG}: tasks.t.outputs.files: "." names the project directory itself and selects nothing — ` +
        `name the directory the task writes, such as "dist/**"`,
    )
    // Controls: a directory's tree, a file beside the config, and the
    // manifest, which core keys and protects no more than any other file.
    // `*.js` is another config's spelling: this project's is vx.config.ts.
    for (const g of [
      'dist/**',
      '**/*.d.ts',
      'out.json',
      'src/**/*.js',
      '**/*.js',
      '*.json',
      'package.json',
    ]) {
      expect(out(g)).toBeNull()
    }
    // Taken back by a `!`, the file is never cleaned or restored: it loads.
    const outs = (files: string[]) =>
      taskRefusal({
        exec: { command: 'x' },
        inputs: { files: [] },
        outputs: { files },
        cache: true,
      })
    expect(outs(['**', '!vx.config.ts'])).toBeNull()
    expect(outs(['*.ts', '!vx.config.*'])).toBeNull()
    // CONTROL: a take-back of another file leaves the config refused.
    expect(outs(['**', '!package.json'])).toBe(why('**', 'vx.config.ts'))
    // Read as the clean reads them: a brace alternative, `./` and a trailing
    // `/` once slipped past, and the clean deleted the config; the same
    // spellings in a take-back drew a false refusal.
    for (const g of ['{./vx.config.ts,dist/**}', '{dist,vx.config.ts/}', '{dist,.//*.ts}']) {
      expect(out(g)).toBe(why(g, 'vx.config.ts'))
    }
    expect(outs(['**', '!{./vx.config.ts,x}'])).toBeNull()
    expect(outs(['**', '!vx.config.ts/'])).toBeNull()
  })

  it('a null cache is refused by name, not by a TypeError from the field scan', () => {
    // null once reached `Object.keys` and threw a raw TypeError.
    expect(taskRefusal({ exec: { command: 'x' }, cache: null })).toBe(
      `${CFG}: tasks.t.cache must be true or false`,
    )
  })

  it('a field another runner spells elsewhere is refused naming where vx keeps it (D-37)', () => {
    // Turbo's task-level `outputs` / `env`, Nx's `command`: an
    // unknown-field refusal that named neither the field nor its home.
    const where = (task: Record<string, unknown>): string | undefined =>
      taskRefusal({ exec: { command: 'x' }, ...task })?.split(' — ')[1]
    expect(where({ outputs: ['dist/**'] })).toBe('did you mean `{ files: [...] }`?')
    expect(taskRefusal({ exec: { command: 'x' }, inputs: ['src/**'] })).toContain(
      'did you mean `{ files: [...] }`?',
    )
    expect(where({ env: ['API_URL'] })).toBe(
      'vx spells it `inputs.env` (to key the task on a variable) or `exec.env` (to pass one)',
    )
    expect(where({ passThroughEnv: ['CI'] })).toBe('vx spells it `exec.env.passThrough`')
    expect(where({ persistent: true })).toBe('vx spells it `exec.persistent: {}`')
    expect(taskRefusal({ command: 'x' })?.split(' — ')[1]).toBe('vx spells it `exec.command`')
    expect(taskRefusal({ exec: { cmd: 'x' } })?.split(' — ')[1]).toBe('vx spells it `command`')
    // `cache: false` is Turbo's "never cache" and vx's too; `persistent: true` names the fix.
    expect(taskRefusal({ exec: { command: 'x' }, cache: false })).toBeNull()
    expect(taskRefusal({ exec: { command: 'x', persistent: true } })).toContain('`persistent: {}`')
    // CONTROL: a typo still gets the nearest spelling.
    expect(where({ dependOn: [] })).toBe('did you mean dependsOn?')
  })

  it("an Object.prototype name is no runner's spelling", () => {
    // The lookup read inherited props: `constructor` was refused with
    // "vx spells it function Object() { [native code] }".
    for (const key of ['constructor', 'toString', 'hasOwnProperty']) {
      const task = taskRefusal({ exec: { command: 'x' }, [key]: 1 })
      const exec = taskRefusal({ exec: { command: 'x', [key]: 1 } })
      expect(task).toStartWith(`${CFG}: tasks.t has unknown field "${key}"`)
      expect(exec).toStartWith(`${CFG}: tasks.t.exec has unknown field "${key}"`)
      expect([task, exec].filter((m) => m?.includes('vx spells it'))).toEqual([])
    }
  })

  // `retries` or `timeout` beside `exec` was refused with the task's own
  // fields alone, none of which is it.
  it('a field of exec, inputs or cache written on the task names its level', () => {
    const where = (task: Record<string, unknown>): string | undefined =>
      taskRefusal({ exec: { command: 'x' }, ...task })?.split(' — ')[1]
    expect(where({ retries: 2 })).toBe('vx spells it `exec.retries`')
    expect(where({ timeout: '5m' })).toBe('vx spells it `exec.timeout`')
    expect(where({ sandbox: {} })).toBe('vx spells it `exec.sandbox`')
    expect(where({ files: ['src/**'] })).toBe('vx spells it `inputs.files`')
    expect(where({ stability: {} })).toBe('vx spells it `inputs.stability`')
    expect(where({ clean: false })).toBe('vx spells it `outputs.clean`')
    // Another runner's spelling keeps its own word.
    expect(where({ env: ['A'] })).toStartWith('vx spells it `inputs.env` (to key')
  })

  it("names where vx keeps an Nx target's keys and Turbo's outputLogs (D-49)", () => {
    const where = (task: Record<string, unknown>): string | undefined =>
      taskRefusal({ exec: { command: 'x' }, ...task })?.split(' — ')[1]
    expect(where({ continuous: true })).toBe('vx spells it `exec.persistent: {}`')
    expect(where({ executor: 'nx:run-commands' })).toBe(
      'vx spells it `exec.command`: vx runs one shell command (`nx()` from `@vzn/vx-migrate` runs an Nx executor as one)',
    )
    expect(where({ options: { command: 'x' } })).toBe(
      'vx spells it `exec.command` (a run-commands `options.command`) and `exec.env`',
    )
    expect(where({ outputLogs: 'new-only' })).toBe(
      'vx spells it the `--output-logs` flag of `vx run`',
    )
    // D-89: Turbo's `interactive` / `with`, Nx's `cwd`, `parallelism`,
    // `configurations`.
    expect(where({ interactive: true })).toBe('vx spells it `exec.interactive: true`')
    expect(where({ with: ['api#dev'] })).toBe(
      'vx spells it `dependsOn` on each task it runs beside: a persistent one stays up, and this task starts once it is ready',
    )
    expect(where({ cwd: 'src' })).toBe(
      'vx spells it `cd <dir> && …` in `exec.command`: a task runs in its project directory',
    )
    expect(where({ parallelism: false })).toBe(
      'vx spells it `run.concurrency: 1` in .vx/workspace or `--concurrency 1` on the run: no task runs alone beside others',
    )
    expect(where({ configurations: {} })).toBe(
      'vx spells it one task per configuration (`build:production`, with its own `exec.command`)',
    )
  })
})

/** A cached task over `inputs` / `outputs`, as its refusal message or null. */
function cacheRefusal(inputs: object, outputs: object = { files: [] }, dependsOn?: string[]) {
  return taskRefusal({ exec: { command: 'x' }, dependsOn, inputs, outputs, cache: true })
}

// The fix a negation-only list was offered paired `**/*` with `!**` and
// `dist/**` with `!dist`, which the load refuses as taken back in turn.
it('a negation-only list is offered a fix that loads', () => {
  const offered = (r: string | null): string[] =>
    JSON.parse(/e\.g\. (\[[^\]]*\])/.exec(r ?? '')![1]!.replaceAll("'", '"'))
  for (const [inputs, outputs] of [
    [{ files: ['!**'] }, { files: [] }],
    [{ files: ['!x'] }, { files: [] }],
    [{ files: [] }, { files: ['!dist'] }],
    [{ files: [] }, { files: ['!x'] }],
  ] as const) {
    const refusal = cacheRefusal(inputs, outputs)
    expect(refusal).toContain('every entry is a negation')
    const fixed = offered(refusal)
    const loads =
      inputs.files.length > 0
        ? cacheRefusal({ files: fixed }, outputs)
        : cacheRefusal(inputs, { files: fixed })
    expect([fixed, loads]).toEqual([fixed, null])
  }
})

// A `!` entry subtracts wherever it sits: a literal named after it never
// entered the key, and an edit to it replayed the old output.
describe('a literal input a negation takes back (X-31)', () => {
  const refused = (g: string, by: string, where = 'tasks.t.inputs.files') =>
    `${CFG}: ${where}: "${g}" is taken back by "!${by}" — a \`!\` entry subtracts wherever it sits in ` +
    `the list, so the file never enters the key. Narrow the negation so it leaves "${g}".`
  it('is refused in files and workspaceFiles', () => {
    expect(cacheRefusal({ files: ['src/**', '!src/gen/**', 'src/gen/keep.ts'] })).toBe(
      refused('src/gen/keep.ts', 'src/gen/**'),
    )
    expect(cacheRefusal({ files: ['src/**', '!src/gen', './src/gen/keep.ts'] })).toBe(
      refused('./src/gen/keep.ts', 'src/gen'),
    )
    expect(cacheRefusal({ files: ['package.json', '!*.json'] })).toBe(
      refused('package.json', '*.json'),
    )
    expect(cacheRefusal({ files: [], workspaceFiles: ['tsconfig.json', '!tsconfig.json'] })).toBe(
      refused('tsconfig.json', 'tsconfig.json', 'tasks.t.inputs.workspaceFiles'),
    )
  })
  it('is refused in outputs too: the file was never saved, and a hit said up-to-date', () => {
    const lost = (g: string, by: string, where: string) =>
      `${CFG}: ${where}: "${g}" is taken back by "!${by}" — a \`!\` entry subtracts wherever it ` +
      `sits in the list, so the file is never saved or restored. Narrow the negation so it leaves "${g}".`
    expect(cacheRefusal({ files: [] }, { files: ['out/f', '!out/**'] })).toBe(
      lost('out/f', 'out/**', 'tasks.t.outputs.files'),
    )
    expect(cacheRefusal({ files: [] }, { files: [], workspaceFiles: ['gen/a', '!gen/*'] })).toBe(
      lost('gen/a', 'gen/*', 'tasks.t.outputs.workspaceFiles'),
    )
    expect(cacheRefusal({ files: [] }, { files: ['dist/', '!dist/cache/**'] })).toBeNull()
  })
  // `src/gen/*.ts` after `!src/gen/**` took nothing back in, as the literal
  // did not: an edit under it replayed the old output.
  it('is refused for a glob whose fixed directory a negation tree covers', () => {
    const glob = (
      g: string,
      by: string,
      lost = 'never enters the key',
      where = 'tasks.t.inputs.files',
    ) =>
      `${CFG}: ${where}: "${g}" is taken back by "!${by}" — a \`!\` entry subtracts wherever it sits in ` +
      `the list, so a file it matches ${lost}. Narrow the negation so it leaves "${g}".`
    expect(cacheRefusal({ files: ['src/**', '!src/gen/**', 'src/gen/*.ts'] })).toBe(
      glob('src/gen/*.ts', 'src/gen/**'),
    )
    expect(cacheRefusal({ files: ['lib/**', '!src', './src/gen/**/*.ts'] })).toBe(
      glob('./src/gen/**/*.ts', 'src'),
    )
    expect(cacheRefusal({ files: ['src/**', '!**/gen/**', 'src/gen/sub/*.ts'] })).toBe(
      glob('src/gen/sub/*.ts', '**/gen/**'),
    )
    expect(cacheRefusal({ files: [] }, { files: ['out/*.js', '!{out,tmp}'] })).toBe(
      glob('out/*.js', '{out,tmp}', 'is never saved or restored', 'tasks.t.outputs.files'),
    )
  })
  it('CONTROL: a negation that leaves some of a glob loads', () => {
    expect(cacheRefusal({ files: ['src/**', '!src/*', 'src/gen/*.ts'] })).toBeNull()
    expect(cacheRefusal({ files: ['src/**', '!src/gen/*', 'src/gen/**'] })).toBeNull()
    expect(cacheRefusal({ files: ['src/**', '!src/gen/**', 'src/g*/*.ts'] })).toBeNull()
    expect(cacheRefusal({ files: ['src/**', '!src/gen/**', 'src/ge?/*.ts'] })).toBeNull()
    expect(cacheRefusal({ files: ['src/**', '!src/*/*.ts', 'src/gen/**'] })).toBeNull()
  })
  // Each loaded, and an edit under src/gen replayed the old output.
  it('is refused for a folder literal, a narrower glob and a brace alternative wholly taken back', () => {
    const lit = (g: string, by: string) =>
      `${CFG}: tasks.t.inputs.files: "${g}" is taken back by "!${by}" — a \`!\` entry subtracts wherever it sits in ` +
      `the list, so the file never enters the key. Narrow the negation so it leaves "${g}".`
    const glob = (g: string, by: string) =>
      `${CFG}: tasks.t.inputs.files: "${g}" is taken back by "!${by}" — a \`!\` entry subtracts wherever it sits in ` +
      `the list, so a file it matches never enters the key. Narrow the negation so it leaves "${g}".`
    expect(cacheRefusal({ files: ['src/**', '!src/gen/**', 'src/gen/'] })).toBe(
      lit('src/gen/', 'src/gen/**'),
    )
    expect(cacheRefusal({ files: ['**', '!src/gen/*', 'src/gen/*.ts'] })).toBe(
      glob('src/gen/*.ts', 'src/gen/*'),
    )
    expect(cacheRefusal({ files: ['**', '!src/*/*.ts', 'src/gen/*.ts'] })).toBe(
      glob('src/gen/*.ts', 'src/*/*.ts'),
    )
    expect(cacheRefusal({ files: ['src/**', '!src/gen/**/*', 'src/gen/*.ts'] })).toBe(
      glob('src/gen/*.ts', 'src/gen/**/*'),
    )
    expect(cacheRefusal({ files: ['**/*.ts', '!**'] })).toBe(glob('**/*.ts', '**'))
    // A trailing `**/*` is a trailing `**`: one segment or more. Each loaded
    // and keyed no file, so every edit hit.
    expect(cacheRefusal({ files: ['**', '!**/*'] })).toBe(glob('**', '**/*'))
    expect(cacheRefusal({ files: ['src/**', '!src/**/*'] })).toBe(glob('src/**', 'src/**/*'))
    expect(cacheRefusal({ files: ['src/**', '!**/*'] })).toBe(glob('src/**', '**/*'))
    expect(cacheRefusal({ files: ['**/a/**', '!**/a/**/*'] })).toBe(glob('**/a/**', '**/a/**/*'))
    // The alternative is named: "leaves {src/gen,lib}/*.ts" read as if lib were taken back too.
    const alt = (g: string, by: string, part: string) =>
      `${CFG}: tasks.t.inputs.files: "${g}" is taken back by "!${by}" in its alternative "${part}" — a \`!\` ` +
      `entry subtracts wherever it sits in the list, so a file it matches never enters the key. Narrow the ` +
      `negation so it leaves "${part}", or drop that alternative.`
    expect(cacheRefusal({ files: ['src/**', '!src/gen/**', '{src/gen,lib}/*.ts'] })).toBe(
      alt('{src/gen,lib}/*.ts', 'src/gen/**', 'src/gen/*.ts'),
    )
    expect(cacheRefusal({ files: ['src/**', '!src/gen/**', '{src/gen/k.ts,lib/x.ts}'] })).toBe(
      alt('{src/gen/k.ts,lib/x.ts}', 'src/gen/**', 'src/gen/k.ts'),
    )
    expect(cacheRefusal({ files: ['src/*.{ts,js}', '!src/*.js'] })).toBe(
      alt('src/*.{ts,js}', 'src/*.js', 'src/*.js'),
    )
  })
  it('CONTROL: a directory literal a negation trims, and a glob, load', () => {
    expect(cacheRefusal({ files: ['src', '!src/gen/**'] })).toBeNull()
    expect(cacheRefusal({ files: ['src/**/*.ts', '!src/gen/**'] })).toBeNull()
    expect(cacheRefusal({ files: ['src/gen/keep.ts', '!src/gen/other.ts'] })).toBeNull()
    // Mid-path `**/*` needs a segment there that `**` does not.
    expect(cacheRefusal({ files: ['src/**/x', '!src/**/*/x'] })).toBeNull()
    expect(cacheRefusal({ files: ['src/**', '!src/*/**'] })).toBeNull()
  })
})

describe('glob and filter refusals the sweep found unheld (item 653)', () => {
  it('"!/" in inputs.files names the project directory — the "/" arm of namesDirItself', () => {
    // A bare "/" is refused as absolute first, and "./" normalizes to "";
    // "!/" is the one spelling that reaches the "/" arm.
    expect(cacheRefusal({ files: ['src/**', '!/'] })).toBe(
      `${CFG}: tasks.t.inputs.files: "!/" names the project directory itself and selects nothing — use "**" for everything under it`,
    )
    expect(cacheRefusal({ files: ['src/**', '!dist/**'] })).toBeNull()
  })

  it('a negated absolute path in inputs.files is refused like workspaceFiles refuses it (item 679)', () => {
    // It subtracts nothing from project-relative globs: a silent no-op.
    expect(cacheRefusal({ files: ['src/**', '!/etc/passwd'] })).toBe(
      `${CFG}: tasks.t.inputs.files: absolute paths are not allowed (got "!/etc/passwd") — inputs must be project-relative globs`,
    )
    expect(cacheRefusal({ files: ['src/**', '!src/**/*.spec.ts'] })).toBeNull()
  })

  // `allow.read: ['~/.npmrc']` is the home file; the same spelling in a glob
  // was a folder named `~` in the project, so the input keyed nothing, silently.
  it('a glob starting at "~" is refused: vx expands no home', () => {
    const home = (field: string, g: string, root: string) =>
      `${CFG}: tasks.t.${field}: "${g}" starts at "~", which vx does not expand — ` +
      `globs are ${root}-relative, so it names a folder called "~" there (write "[~]" for that folder)`
    for (const g of ['~/.npmrc', '~', '!~/x', '{~/.npmrc,src/**}'])
      expect(cacheRefusal({ files: ['src/**', g] })).toBe(home('inputs.files', g, 'project'))
    expect(cacheRefusal({ files: ['src/**'], workspaceFiles: ['~/.npmrc'] })).toBe(
      home('inputs.workspaceFiles', '~/.npmrc', 'workspace-root'),
    )
    expect(
      taskRefusal({
        exec: { command: 'x' },
        inputs: { files: [] },
        outputs: { files: ['~/.cache/x'] },
        cache: true,
      }),
    ).toBe(home('outputs.files', '~/.cache/x', 'project'))
    for (const g of ['[~]/x', 'src/~/x', './~/x', 'a~/x', '~a/x'])
      expect(cacheRefusal({ files: ['src/**', g] })).toBeNull()
  })

  // `inputs.env: ['$NODE_ENV']` keyed a variable no environment sets.
  it('an env name written with a $ is refused, naming it bare', () => {
    for (const [n, bare] of [
      ['$NODE_ENV', 'NODE_ENV'],
      ['${CI}', 'CI'],
      ['$VITE_*', 'VITE_*'],
    ])
      expect(cacheRefusal({ files: ['src/**'], env: [n] })).toBe(
        `${CFG}: tasks.t.inputs.env: ${JSON.stringify(n)} starts with '$' — an env name is written bare: ${JSON.stringify(bare)}`,
      )
    expect(cacheRefusal({ files: ['src/**'], env: ['NODE_ENV', 'my.var'] })).toBeNull()
    // A secret so named was accepted: the mask looked for `$DB_URL`,
    // and DB_URL's value printed in clear (no name rule masks it).
    expect(taskRefusal({ exec: { command: 'x', env: { secret: ['$DB_URL'] } } })).toBe(
      `${CFG}: tasks.t.exec.env.secret: "$DB_URL" starts with '$' — an env name is written bare: "DB_URL"`,
    )
    expect(taskRefusal({ exec: { command: 'x', env: { secret: ['DEPLOY_TOKEN'] } } })).toBeNull()
  })

  // `$HOME/.npmrc` named a folder called `$HOME`, as `~` did: no shell reads a glob.
  it('a glob starting at an env var is refused: vx expands none', () => {
    const env = (field: string, g: string, v: string, root: string) =>
      `${CFG}: tasks.t.${field}: "${g}" starts at "${v}", which vx does not expand — ` +
      `globs are ${root}-relative, so it names a folder called "${v}" there (write "[$]${v.slice(1)}" for that folder)`
    for (const [g, v] of [
      ['$HOME/.npmrc', '$HOME'],
      ['!$HOME/x', '$HOME'],
      ['${XDG_CONFIG_HOME}/x', '${XDG_CONFIG_HOME}'],
      ['{$HOME/x,src/**}', '$HOME'],
    ] as const)
      expect(cacheRefusal({ files: ['src/**', g] })).toBe(env('inputs.files', g, v, 'project'))
    expect(cacheRefusal({ files: ['src/**'], workspaceFiles: ['$HOME/.npmrc'] })).toBe(
      env('inputs.workspaceFiles', '$HOME/.npmrc', '$HOME', 'workspace-root'),
    )
    for (const g of ['[$]HOME/x', 'routes/$id.tsx', '$id.tsx', 'src/$HOME/x', 'a$HOME/x'])
      expect(cacheRefusal({ files: ['src/**', g] })).toBeNull()
  })

  it('"." in workspaceFiles names the workspace root and is refused', () => {
    expect(cacheRefusal({ files: ['src/**'], workspaceFiles: ['.'] })).toBe(
      `${CFG}: tasks.t.inputs.workspaceFiles: "." names the workspace root itself and selects nothing — use "**" for everything under it`,
    )
    expect(cacheRefusal({ files: ['src/**'], workspaceFiles: ['tsconfig.json'] })).toBeNull()
  })

  // Two tags, or two pipelines, that are one name in two Unicode forms:
  // `--filter tag:café` or `vx pipeline café` reached only one of them.
  it('refuses a tag or pipeline name in two Unicode forms', () => {
    const [nfc, nfd] = ['caf\u00e9', 'cafe\u0301']
    expect(() => validateProjectConfig({ tags: [nfc, nfd], tasks: {} } as never, CFG)).toThrow(
      `${CFG}: tag "${nfd}" is "${nfc}" written in another Unicode form`,
    )
    expect(() =>
      validateWorkspace(
        { pipelines: { [nfc]: { tasks: ['a'] }, [nfd]: { tasks: ['a'] } } } as never,
        WS,
      ),
    ).toThrow(`${WS}: pipeline name "${nfd}" is "${nfc}" written in another Unicode form`)
  })

  // A malformed entry passed `vx lock`, and the run failed the task late,
  // after its upstream ran, naming `dependsOn`. The parser's reason, not
  // "names no task in dependsOn", which sends the author after a typo.
  it('a malformed inputs.tasks entry is refused at load with the parser reason, naming inputs.tasks', () => {
    for (const [entry, reason] of [
      ['^', '"^" with no task name'],
      ['!^', '"^" with no task name'],
      ['!', 'negation with no body'],
      ['a#', 'pkg#task requires a non-empty project AND task'],
      ['#x', 'pkg#task requires a non-empty project AND task'],
      ['^a#b', '"^" cannot combine with "pkg#task" — pick one'],
    ] as const) {
      expect(
        cacheRefusal({ files: ['src/**'], tasks: [entry] }, { files: [] }, ['^build', 'a#x']),
      ).toBe(`${CFG}: tasks.t: invalid inputs.tasks "${entry}": ${reason}`)
    }
    expect(() => parseDependencySpec('^', 'dependsOn')).toThrow(
      'invalid dependsOn "^": "^" with no task name',
    )
    // Control: a non-empty name dependsOn lacks is refused here.
    expect(
      cacheRefusal({ files: ['src/**'], tasks: ['^buidl'] }, { files: [] }, ['^build']),
    ).not.toBeNull()
  })

  // The selection starts empty and a `!` entry only subtracts, so a list of
  // negations folded no dependency at all and the key stopped moving with
  // every upstream: a stale hit. Refused as inputs.files refuses the shape.
  it('a negation-only inputs.tasks is refused; [] and a list with a positive entry load', () => {
    for (const tasks of [['!gen'], ['!^build', '!lib#build']]) {
      expect(cacheRefusal({ files: ['src/**'], tasks }, { files: [] }, ['^build', 'gen'])).toBe(
        `${CFG}: tasks.t.inputs.tasks: every entry is a negation, which selects NOTHING ` +
          `(got ${JSON.stringify(tasks)}) — negations only subtract from the dependencies a ` +
          `positive entry already selected, so this task would fold no upstream hash and its ` +
          `cache key would stop tracking its dependencies. Add the positive entry you meant, ` +
          `e.g. ['*', '^*', ${JSON.stringify(tasks[0])}], or use [] to decouple on purpose.`,
      )
    }
    expect(cacheRefusal({ files: ['src/**'], tasks: [] }, { files: [] }, ['gen'])).toBeNull()
    expect(
      cacheRefusal({ files: ['src/**'], tasks: ['*', '!gen'] }, { files: [] }, ['gen']),
    ).toBeNull()
  })

  // The selection picks among the task's own dependencies and a group's
  // members are not among them (schema.md: name the group, whose hash
  // rolls its members up), so a name reached only through a group would
  // fold nothing; it is refused like a typo.
  it('an inputs.tasks name reached only through a group is refused, in each form', () => {
    const refused = (name: string, dep: string) =>
      `${CFG}: tasks.t.inputs.tasks: "${name}" names no task in tasks.t.dependsOn ('${dep}') — ` +
      `it would match nothing and fold no upstream hash, decoupling the task from its ` +
      `dependencies. \`name\` is this project's task, \`^name\` its dependencies', ` +
      `\`pkg#name\` one project's. Fix the name, or use [] to decouple on purpose.`
    for (const [name, dep] of [
      ['compile', 'all'],
      ['^compile', '^all'],
      ['lib#compile', 'lib#all'],
    ] as const) {
      expect(cacheRefusal({ files: ['src/**'], tasks: [name] }, { files: [] }, [dep])).toBe(
        refused(name, dep),
      )
      // Control: the group itself is named.
      expect(cacheRefusal({ files: ['src/**'], tasks: [dep] }, { files: [] }, [dep])).toBeNull()
    }
  })

  it('an inputs.tasks name in the other Unicode form of its dependsOn says so', () => {
    // Printed alike: `"café" names no task in dependsOn ('café')` read as nonsense.
    const [nfc, nfd] = ['caf\u00e9', 'cafe\u0301']
    expect(cacheRefusal({ files: ['src/**'], tasks: [nfc] }, { files: [] }, [nfd])).toBe(
      `${CFG}: tasks.t.inputs.tasks: "${nfc}" names no task in tasks.t.dependsOn ('${nfd}') — ` +
        `'${nfd}' looks the same, but the two are written in different Unicode forms (NFC and NFD): retype one so both match — ` +
        `it would match nothing and fold no upstream hash, decoupling the task from its ` +
        `dependencies. \`name\` is this project's task, \`^name\` its dependencies', ` +
        `\`pkg#name\` one project's. Fix the name, or use [] to decouple on purpose.`,
    )
  })
})

describe('sandbox refusals the sweep found unheld (item 653)', () => {
  const W = `${CFG}: tasks.t.exec`
  const sandboxRefusal = (sandbox: unknown) => taskRefusal({ exec: { command: 'x', sandbox } })
  // A non-null scalar where an object belongs reads as an object with no
  // fields to the unknown-key check (`Object.keys(true)` is `[]`), so each
  // shape check below is the only thing between it and a silent baseline.
  const CASES: Array<[string, unknown, string]> = [
    [
      'sandbox itself',
      true,
      `${W}.sandbox must be an object (e.g. \`{}\` for the baseline, or \`{ allow: { read: [...] } }\`)`,
    ],
    [
      'weakerWhenNested',
      { weakerWhenNested: 'yes' },
      `${W}.sandbox.weakerWhenNested must be a boolean`,
    ],
    [
      'weakerNetworkIsolation',
      { weakerNetworkIsolation: 1 },
      `${W}.sandbox.weakerNetworkIsolation must be a boolean`,
    ],
    ['hermetic', { hermetic: 'yes' }, `${W}.sandbox.hermetic must be a boolean`],
    ['allow', { allow: true }, `${W}.sandbox.allow must be an object`],
    [
      'allow.read',
      { allow: { read: 'src' } },
      `${W}.sandbox.allow.read must be an array of non-empty strings`,
    ],
    [
      'allow.write',
      { allow: { write: [''] } },
      `${W}.sandbox.allow.write must be an array of non-empty strings`,
    ],
    // A grant has no exclusion: `!d/x` beside `d/**` granted all of `d`.
    [
      'an allow.read exclusion',
      { allow: { read: ['d/**', '!d/x'] } },
      `${W}.sandbox.allow.read: "!d/x" starts with '!', but a grant excludes nothing: grant only what the task reads`,
    ],
    [
      'an allow.write exclusion',
      { allow: { write: ['!out/x'] } },
      `${W}.sandbox.allow.write: "!out/x" starts with '!', but a grant excludes nothing: grant only what the task reads`,
    ],
    [
      'allow.systemInfo',
      { allow: { systemInfo: 'hw' } },
      `${W}.sandbox.allow.systemInfo must be an array of non-empty strings`,
    ],
    [
      'allow.machLookup',
      { allow: { machLookup: [1] } },
      `${W}.sandbox.allow.machLookup must be an array of non-empty strings`,
    ],
    ['allow.pty', { allow: { pty: 'yes' } }, `${W}.sandbox.allow.pty must be a boolean`],
    [
      'allow.gitConfig',
      { allow: { gitConfig: 1 } },
      `${W}.sandbox.allow.gitConfig must be a boolean`,
    ],
    [
      'allow.network',
      { allow: { network: 'example.com' } },
      `${W}.sandbox.allow.network must be an array of non-empty strings`,
    ],
    [
      'allow.unixSockets',
      { allow: { unixSockets: false } },
      `${W}.sandbox.allow.unixSockets must be an array of non-empty strings`,
    ],
    ['deny', { deny: true }, `${W}.sandbox.deny must be an object`],
    [
      'deny.network',
      { deny: { network: 'example.com' } },
      `${W}.sandbox.deny.network must be an array of non-empty strings`,
    ],
    ['ignore', { ignore: true }, `${W}.sandbox.ignore must be an object`],
    [
      'ignore.read',
      { ignore: { read: 'x' } },
      `${W}.sandbox.ignore.read must be an array of non-empty strings`,
    ],
    [
      'ignore.systemInfo',
      { ignore: { systemInfo: [''] } },
      `${W}.sandbox.ignore.systemInfo must be an array of non-empty strings`,
    ],
    [
      'ignore.network',
      { ignore: { network: true } },
      `${W}.sandbox.ignore.network must be an array of non-empty strings`,
    ],
    // A denial is classed read, write, systemInfo or network: every other
    // grant name loaded here and silenced nothing (D-4).
    ...['machLookup', 'unixSockets', 'localBinding', 'pty', 'gitConfig'].map(
      (f): [string, unknown, string] => [
        `ignore.${f}`,
        { ignore: { [f]: ['x'] } },
        `${W}.sandbox.ignore has unknown field "${f}" (allowed: network, read, systemInfo, write)`,
      ],
    ),
  ]
  for (const f of ['read', 'write']) {
    it(`refuses a NUL byte in allow.${f} at the boundary`, () => {
      expect(sandboxRefusal({ allow: { [f]: ['a\0b'] } })).toBe(
        `${W}.sandbox.allow.${f}: "a\\u0000b" holds a NUL byte`,
      )
      expect(sandboxRefusal({ allow: { [f]: ['a/b'] } })).toBeNull()
    })
  }
  // The Linux observer reports a write's path with each control character
  // turned into a space: a task writing under `a\tb/` passed and the run
  // failed on two violations of `a b`, with a fix of `write: ['a b/']`.
  // A real write to `a b` reads the same, so no match could pass one and
  // not the other. Reads are traced by strace, which escapes them.
  it('refuses a control character in allow.write, and not in allow.read', () => {
    for (const c of ['\t', '\n', '\x01', '\x7f', '\x85']) {
      expect(sandboxRefusal({ allow: { write: ['ok/', `a${c}b/`] } })).toBe(
        `${W}.sandbox.allow.write: ${JSON.stringify(`a${c}b/`)} holds a control character, ` +
          `which the Linux sandbox's report of a write does not keep (it spells a tab as a ` +
          `space), so a write under it cannot be told from a refused one — rename it`,
      )
    }
    expect(sandboxRefusal({ allow: { write: ['a b/', 'a b/'] } })).toBeNull()
    expect(sandboxRefusal({ allow: { read: ['a\tb'] } })).toBeNull()
  })
  // Only `~` and `~/…` mean the home: `~root/x/` was read as `$HOME/root/x`,
  // and vx created that directory on the host.
  for (const [list, f] of [
    ['allow', 'read'],
    ['allow', 'write'],
    ['ignore', 'read'],
    ['ignore', 'write'],
    ['allow', 'unixSockets'],
  ] as const) {
    it(`refuses a ~user path in ${list}.${f}, and takes ~ and ~/`, () => {
      expect(sandboxRefusal({ [list]: { [f]: ['~/a', '~root/x/'] } })).toBe(
        `${W}.sandbox.${list}.${f}: "~root/x/" names a user's home, which vx does not expand — ` +
          `write '~/…' for your own home, or an absolute path`,
      )
      expect(sandboxRefusal({ [list]: { [f]: ['~', '~/a', 'a~b', '/x/~y'] } })).toBeNull()
    })
    // `$HOME/.npmrc` granted a project folder named `$HOME`; the denied read
    // was reported as walled on purpose, with no grant to suggest.
    it(`refuses a path starting at an env var in ${list}.${f}`, () => {
      for (const [p, v] of [
        ['$HOME/.npmrc', '$HOME'],
        ['${XDG_CONFIG_HOME}/gh', '$XDG_CONFIG_HOME'],
        ['$TMPDIR', '$TMPDIR'],
      ])
        expect(sandboxRefusal({ [list]: { [f]: ['~/a', p] } })).toBe(
          `${W}.sandbox.${list}.${f}: ${JSON.stringify(p)} starts at ${v}, which vx does not expand — ` +
            `write '~/…' for your own home, or an absolute path`,
        )
      expect(sandboxRefusal({ [list]: { [f]: ['a$b', '/x/$y', '[$]HOME/x'] } })).toBeNull()
    })
  }
  for (const [field, sandbox, message] of CASES) {
    it(`refuses a malformed ${field}`, () => {
      expect(sandboxRefusal(sandbox)).toBe(message)
    })
  }

  it('accepts every field in a well-formed sandbox (the control past each check)', () => {
    expect(
      sandboxRefusal({
        weakerWhenNested: true,
        weakerNetworkIsolation: false,
        allow: {
          read: ['/opt/**'],
          write: ['out/**'],
          systemInfo: ['hw.ncpu'],
          machLookup: ['com.apple.x'],
          pty: true,
          gitConfig: false,
          network: true,
          unixSockets: ['/tmp/s.sock'],
          localBinding: [8080],
        },
        deny: { network: ['example.com'] },
        ignore: { read: ['/proc/**'], write: ['x'], network: ['y'], systemInfo: ['hw.ncpu'] },
      }),
    ).toBeNull()
  })
})

describe('workspace fields another runner spells elsewhere (D-38)', () => {
  it('names where vx keeps each one', () => {
    const where = (key: string): string | undefined => {
      try {
        validateWorkspace({ [key]: {} } as never, '.vx/workspace.ts')
      } catch (err) {
        return (err as Error).message.split(' — ')[1]
      }
      return undefined
    }
    expect(where('pipeline')).toBe(
      "vx spells it each package's `vx.config` `tasks` (`@vzn/vx-migrate` writes them from turbo.json)",
    )
    expect(where('remoteCache')).toBe(
      'vx spells it a cache plugin in `plugins` (`turboCache()` or `nxCache()` from `@vzn/vx-migrate`)',
    )
    expect(where('globalEnv')).toBe('vx spells it `inputs.env` on the tasks it keys')
    expect(where('parallel')).toBe('vx spells it `run.concurrency`')
    expect(where('cacheDirectory')).toBe('vx spells it `cache.dir`')
    // CONTROL: a typo still gets the nearest spelling.
    expect(where('concurency')).toBe('did you mean `run.concurrency`?')
  })

  it("names where vx keeps Nx's nx.json and Turbo's global keys (D-49)", () => {
    const where = (key: string): string | undefined => {
      try {
        validateWorkspace({ [key]: {} } as never, '.vx/workspace.ts')
      } catch (err) {
        return (err as Error).message.split(' — ')[1]
      }
      return undefined
    }
    expect(where('defaultBase')).toBe('vx spells it `baseBranch`')
    expect(where('tasksRunnerOptions')).toBe(
      'vx spells it a cache plugin in `plugins` (`nxCache()` from `@vzn/vx-migrate`)',
    )
    expect(where('globalPassThroughEnv')).toBe(
      'vx spells it `exec.env.passThrough` on the tasks it passes to',
    )
  })

  it('an Nx-style plugin name says what a vx plugin is (D-49)', () => {
    const refusal = (plugins: unknown[]): string => {
      try {
        validateWorkspace({ plugins } as never, '.vx/workspace.ts')
      } catch (err) {
        return (err as Error).message
      }
      return ''
    }
    expect(refusal(['@nx/vite/plugin'])).toBe(
      ".vx/workspace.ts: `plugins[0]` must be an object — a plugin is what its package's function returns (`nx()` from `@vzn/vx-migrate`), not a module name",
    )
    // CONTROL: any other non-object keeps the plain refusal.
    expect(refusal([42])).toBe('.vx/workspace.ts: `plugins[0]` must be an object')
    // `plugins: [otel]`, the factory itself, was told only that it is no object.
    expect(refusal([function otel() {}])).toBe(
      ".vx/workspace.ts: `plugins[0]` must be an object — it is the function 'otel'; call it: otel()",
    )
  })

  it('one plugin object listed twice is refused', async () => {
    // Two presets that both carry one shared instance: its setup, every
    // `ctx.on` handler and every telemetry sink ran twice, so each record
    // was exported twice. Two instances of one package stay two plugins.
    const { testPlugin } = await import('./helpers/plugin.js')
    const p = testPlugin('@acme/shared', { teardown() {} })
    const refusal = (plugins: unknown[]): string => {
      try {
        validateWorkspace({ plugins } as never, '.vx/workspace.ts')
      } catch (err) {
        return (err as Error).message
      }
      return ''
    }
    expect(refusal([p, false, p])).toBe(
      ".vx/workspace.ts: `plugins[2]` is `plugins[0]` again (plugin '@acme/shared') — declare a plugin once",
    )
    expect(refusal([p, testPlugin('@acme/shared', { teardown() {} })])).toBe('')
  })

  it('an undefined, null or false entry is skipped, as Vite skips it', () => {
    const refusal = (plugins: unknown[]): string => {
      try {
        validateWorkspace({ plugins } as never, '.vx/workspace.ts')
      } catch (err) {
        return (err as Error).message
      }
      return ''
    }
    expect(refusal([undefined, null, false])).toBe('')
    // CONTROL: the index past a skipped entry is still the entry's own.
    expect(refusal([undefined, 0])).toBe('.vx/workspace.ts: `plugins[1]` must be an object')
    expect(refusal([true])).toBe('.vx/workspace.ts: `plugins[0]` must be an object')
  })
})

describe("Turbo's and Nx's glob tokens (D-50)", () => {
  // vx expands none of them: `$TURBO_DEFAULT$` as the input list keyed the
  // task on no file, and an edited source replayed the old output.
  it('is refused in each glob list, naming what vx writes instead', () => {
    expect(cacheRefusal({ files: ['$TURBO_DEFAULT$'] })).toBe(
      `${CFG}: tasks.t.inputs.files: "$TURBO_DEFAULT$" holds $TURBO_DEFAULT$, Turbo's default input set, which vx does not have — list the files, such as "**" for everything in the project`,
    )
    expect(cacheRefusal({ files: ['**', '{projectRoot}/src/**'] })).toBe(
      `${CFG}: tasks.t.inputs.files: "{projectRoot}/src/**" holds {projectRoot}, Nx's project root — drop it: \`files\` globs are project-relative already`,
    )
    expect(cacheRefusal({ files: ['**'], workspaceFiles: ['$TURBO_ROOT$/tsconfig.json'] })).toBe(
      `${CFG}: tasks.t.inputs.workspaceFiles: "$TURBO_ROOT$/tsconfig.json" holds $TURBO_ROOT$, Turbo's workspace root — name the path without it in \`workspaceFiles\`, which is workspace-root-relative`,
    )
    expect(cacheRefusal({ files: ['**'] }, { files: ['{workspaceRoot}/dist/**'] })).toBe(
      `${CFG}: tasks.t.outputs.files: "{workspaceRoot}/dist/**" holds {workspaceRoot}, Nx's workspace root — name the path without it in \`workspaceFiles\`, which is workspace-root-relative`,
    )
    // CONTROL: a brace alternation and a `$` in a name are globs.
    expect(cacheRefusal({ files: ['{src,lib}/**', 'a$b.txt'] })).toBeNull()
  })

  it("Nx's upstream named input is refused; a bare name stays a path (D-51)", () => {
    expect(cacheRefusal({ files: ['default', '^production'] })).toBe(
      `${CFG}: tasks.t.inputs.files: "^production" starts with ^, Nx's named input of the dependencies — vx keys a task on its dependencies through \`dependsOn\` (\`^build\`); list this project's files here`,
    )
    expect(cacheRefusal({ files: ['**', '!^default'] })).toContain('"!^default" starts with ^')
    // CONTROL: `default` may be a directory (themes/default), and `^` inside a
    // path is a character.
    expect(cacheRefusal({ files: ['default', 'a^b/**'] })).toBeNull()
  })

  it("Nx's option and project-name interpolations are refused (D-52)", () => {
    // `{options.outputPath}` as an output matched nothing: the miss saved an
    // empty artifact and a later hit restored no build.
    expect(cacheRefusal({ files: ['src/**'] }, { files: ['{options.outputPath}'] })).toBe(
      `${CFG}: tasks.t.outputs.files: "{options.outputPath}" holds {options.…}, an Nx target option, which vx does not interpolate — write the path the option names`,
    )
    expect(cacheRefusal({ files: ['**'] }, { files: ['dist/{projectName}/**'] })).toBe(
      `${CFG}: tasks.t.outputs.files: "dist/{projectName}/**" holds {projectName}, Nx's project name, which vx does not interpolate — write the name`,
    )
    // CONTROL: a brace set whose alternative starts `options` is a glob.
    expect(cacheRefusal({ files: ['**'] }, { files: ['{options,dist}/**'] })).toBeNull()
  })
})

describe("Turbo's env exclusion (D-53)", () => {
  // `!SECRET` takes a name back out of a Turbo wildcard; vx has none, so it
  // was a variable named `!SECRET`, and nothing said so.
  it('is refused in each env list', () => {
    expect(cacheRefusal({ files: ['**'], env: ['API_URL', '!SECRET'] })).toBe(
      `${CFG}: tasks.t.inputs.env: "!SECRET" is Turbo's exclusion from a wildcard — vx has none, so leave SECRET out or narrow the pattern`,
    )
    expect(taskRefusal({ exec: { command: 'x', env: { passThrough: ['!AWS_KEY'] } } })).toBe(
      `${CFG}: tasks.t.exec.env.passThrough: "!AWS_KEY" is Turbo's exclusion from a wildcard — vx has none, so leave AWS_KEY out or narrow the pattern`,
    )
    expect(taskRefusal({ exec: { command: 'x', env: { secret: ['!TOKEN'] } } })).toContain(
      'exec.env.secret: "!TOKEN" is Turbo\'s exclusion',
    )
    // CONTROL: a `!` inside a name is the name.
    expect(cacheRefusal({ files: ['**'], env: ['A!B'] })).toBeNull()
  })
})

describe("a package turbo.json's and Nx project.json's keys (D-56)", () => {
  // `tags` read as a typo of `tasks`, and `targets` or `extends` named no
  // home at all.
  it('names where vx keeps each one', () => {
    const where = (field: Record<string, unknown>): string | undefined => {
      try {
        validateProjectConfig({ ...field, tasks: {} } as never, CFG)
      } catch (err) {
        return (err as Error).message.split(' — ')[1]
      }
      return undefined
    }
    expect(where({ targets: {} })).toBe(
      'vx spells it `tasks` (a target is a task: `exec.command`, `dependsOn`, `cache`)',
    )
    expect(where({ extends: ['//'] })).toBe(
      'vx spells it an imported module spread into `tasks` (a vx.config is code; nothing is inherited)',
    )
    expect(where({ implicitDependencies: ['b'] })).toBe(
      'vx spells it a `dependsOn` entry `pkg#task`, or a package.json dependency',
    )
    // `name` is a project field of vx's own.
    expect(where({ name: 'a' })).toBeUndefined()
    // CONTROL: a typo of `tasks` still gets the nearest spelling.
    expect(where({ taks: {} })).toBe('did you mean tasks?')
  })
})

describe('project tags', () => {
  const refusal = (tags: unknown): string | null => {
    try {
      validateProjectConfig({ tags, tasks: {} } as never, CFG)
    } catch (err) {
      return (err as Error).message
    }
    return null
  }
  it('takes an array of non-empty strings', () => {
    expect(refusal(['ui', 'scope:web'])).toBeNull()
    expect(refusal([])).toBeNull()
  })
  it('refuses anything else, by the field', () => {
    const msg = `${CFG}: \`tags\` must be an array of non-empty strings`
    for (const bad of ['ui', ['ui', ''], ['  '], [1], [null], { ui: true }])
      expect(refusal(bad)).toBe(msg)
  })
  // Each loaded, and `--filter tag:<it>` parsed as something else: the
  // padding is lost to the shell, `v1...` walked v1's deps, `v[2]` asked
  // git for ref 2.
  it.each([
    [' ui', 'has surrounding whitespace'],
    ['ui\t', 'has surrounding whitespace'],
    ['ui*', "holds '*', which makes it a pattern"],
    ['v1...', "ends in '...', which a filter reads as a dependency walk"],
    ['v1^...', "ends in '...', which a filter reads as a dependency walk"],
    // The walk alone left the filter no tag: its own refusal escaped,
    // `filter "tag:..." names no tag`, naming neither config nor tag.
    ['...', "ends in '...', which a filter reads as a dependency walk"],
    ['^...', "ends in '...', which a filter reads as a dependency walk"],
    ['v[2]', 'ends in "[2]", which a filter reads as a git range'],
    // All range: refused as a walk once.
    ['[main]', 'is a git range to a filter, with no name before it'],
  ])('refuses %j, which a tag filter cannot name', (tag, why) => {
    expect(refusal(['ok', tag])).toBe(
      `${CFG}: tag ${JSON.stringify(tag)} ${why} — \`--filter tag:<name>\` could not name it. Rename the tag.`,
    )
  })
  it('keeps the characters a tag filter reads literally', () => {
    expect(refusal(['scope:web', 'a.b', 'v1..', '[x', 'x]', 'a b', 'a#b', '^x', '!x'])).toBeNull()
  })
})

// Both loaded and printed alike; `vx run é` reached only the one typed the same way.
it('refuses two task names that are one name in two Unicode forms', () => {
  expect(() =>
    validateProjectConfig(
      {
        tasks: {
          '\u00e9': { exec: { command: 'x' } },
          'e\u0301': { exec: { command: 'y' } },
        },
      } as never,
      CFG,
    ),
  ).toThrow(
    `${CFG}: task name "e\u0301" is "\u00e9" written in another Unicode form — dependsOn, ` +
      'inputs.tasks and the CLI reach only the one typed the same way. Rename one.',
  )
})

describe('project name', () => {
  const refusal = (name: unknown): string | null => {
    try {
      validateProjectConfig({ name, tasks: {} } as never, CFG)
    } catch (err) {
      return (err as Error).message
    }
    return null
  }
  // Each loaded and could not be addressed: `^ui#build` refused as `^` with
  // `pkg#task`, `--filter '!ui'` excluded it, `tag:ui` and `ui...` read as a
  // tag and a walk, `ui*#build` as a pattern.
  it.each([
    ['^ui', "starts with '^', which names dependencies' tasks"],
    ['!ui', "starts with '!', which a filter reads as an exclusion"],
    // `vx run -ui#build` and `vx show -ui` were refused as an unknown flag.
    ['-ui', "starts with '-', which the CLI reads as a flag"],
    ['ui*', "holds '*', which makes it a pattern"],
    ['tag:ui', "starts with 'tag:', which a filter reads as a tag selector"],
    ['ui...', "starts or ends with '...', which a filter reads as a dependency walk"],
    ['...ui', "starts or ends with '...', which a filter reads as a dependency walk"],
    ['...', "starts or ends with '...', which a filter reads as a dependency walk"],
    ['ui[2]', 'ends in "[2]", which a filter reads as a git range'],
    ['./ui', 'reads as a directory to a filter'],
    ['{ui}', 'reads as a directory to a filter'],
    // `ui{x}` read as the projects named `ui` in directory `x`.
    ['ui{x}', "ends in '{…}', which a filter reads as a directory"],
    // `--filter ../ui` and `--filter a/../../ui` were refused as outside the root.
    ['../ui', "climbs out with '..', which a filter reads as a directory outside the workspace"],
    [
      'a/../../ui',
      "climbs out with '..', which a filter reads as a directory outside the workspace",
    ],
  ])('refuses %j, which dependsOn or --filter cannot name', (name, why) => {
    expect(refusal(name)).toBe(
      `${CFG}: \`name\` ${JSON.stringify(name)} ${why} — dependsOn, --filter and the CLI could not name the project. Rename it.`,
    )
  })
  it('keeps the names a filter reads literally', () => {
    for (const ok of [
      'ui',
      '@acme/ui',
      'ui.kit',
      'ui..',
      'scope:ui',
      'u^i',
      'u!i',
      '[x',
      'x]',
      '//',
      '..',
      'a/../ui',
    ])
      expect(refusal(ok)).toBeNull()
  })
})

// Nx 23.3 compare, 2026-10-04: `Bun.Glob` has no extglob, so an input of
// `src/@(x|y).ts` keyed no file and an edit to src/x.ts replayed a stale
// hit with `vx why` reporting the key unchanged.
describe('an extglob in a task glob', () => {
  const task = (inputs: object, outputs: object = { files: ['dist/**'] }) => ({
    exec: { command: 'x' },
    inputs,
    outputs,
    cache: true,
  })
  const tail =
    `" is an extglob, which vx's glob engine reads as literal text or a ` +
    'plain wildcard, never as the alternatives it lists, so the cache key would miss the files it names.'

  it('is refused in every task glob field, with the brace it means when there is one', () => {
    expect(taskRefusal(task({ files: ['src/@(x|y).ts'] }))).toBe(
      `${CFG}: tasks.t.inputs.files: "src/@(x|y).ts${tail} Write "src/{x,y}.ts" instead.`,
    )
    expect(taskRefusal(task({ files: ['src/@(x).ts'] }))).toBe(
      `${CFG}: tasks.t.inputs.files: "src/@(x).ts${tail} Write "src/x.ts" instead.`,
    )
    const generic = 'Write braces ("{a,b}") or one entry per alternative instead.'
    for (const g of ['src/!(x).ts', 'src/+(a).ts', 'src/*(a).ts', 'src/?(a).ts', 'src/@(*.a|b)']) {
      expect(taskRefusal(task({ files: [g] }))).toBe(
        `${CFG}: tasks.t.inputs.files: "${g}${tail} ${generic}`,
      )
    }
    expect(taskRefusal(task({ files: ['**', '!src/@(x|y).ts'] }))).toBe(
      `${CFG}: tasks.t.inputs.files: "!src/@(x|y).ts${tail} Write "!src/{x,y}.ts" instead.`,
    )
    expect(taskRefusal(task({ files: ['**'], workspaceFiles: ['@(a|b).json'] }))).toBe(
      `${CFG}: tasks.t.inputs.workspaceFiles: "@(a|b).json${tail} Write "{a,b}.json" instead.`,
    )
    expect(taskRefusal(task({ files: ['**'] }, { files: ['@(dist|lib)/**'] }))).toBe(
      `${CFG}: tasks.t.outputs.files: "@(dist|lib)/**${tail} Write "{dist,lib}/**" instead.`,
    )
    expect(
      taskRefusal(task({ files: ['**'] }, { files: ['dist/**'], workspaceFiles: ['+(x)'] })),
    ).toBe(`${CFG}: tasks.t.outputs.workspaceFiles: "+(x)${tail} ${generic}`)
  })

  it('leaves a route group and its negation alone', () => {
    // CONTROL: `(group)` is a Next.js route group, and a leading `!` is
    // vx's own negation, so `!(group)/**` takes one back.
    expect(taskRefusal(task({ files: ['app/(marketing)/**', 'src/{x,y}.ts'] }))).toBeNull()
    expect(taskRefusal(task({ files: ['**', '!(group)/**'] }))).toBeNull()
  })
})

// A bare `(a|b)` is no group to `Bun.Glob`: it reads the parens and the bar
// literally, so `src/*.(js|ts)` keyed no file and an edit to src/a.js
// replayed a stale hit behind only a "matched no files" warning.
describe('a bare parenthesised group in a task glob', () => {
  const task = (inputs: object, outputs: object = { files: ['dist/**'] }) => ({
    exec: { command: 'x' },
    inputs,
    outputs,
    cache: true,
  })
  const tail =
    `" holds a bare (…|…) group, which vx's glob engine reads as literal text, never as ` +
    'the alternatives it lists, so the cache key would miss the files it names.'

  it('is refused in every task glob field, with the brace it means', () => {
    expect(taskRefusal(task({ files: ['src/*.(js|ts)'] }))).toBe(
      `${CFG}: tasks.t.inputs.files: "src/*.(js|ts)${tail} Write "src/*.{js,ts}" instead.`,
    )
    expect(taskRefusal(task({ files: ['**', '!src/(a|b).ts'] }))).toBe(
      `${CFG}: tasks.t.inputs.files: "!src/(a|b).ts${tail} Write "!src/{a,b}.ts" instead.`,
    )
    expect(taskRefusal(task({ files: ['**'], workspaceFiles: ['(a|b).json'] }))).toBe(
      `${CFG}: tasks.t.inputs.workspaceFiles: "(a|b).json${tail} Write "{a,b}.json" instead.`,
    )
    expect(taskRefusal(task({ files: ['**'] }, { files: ['(dist|lib)/**'] }))).toBe(
      `${CFG}: tasks.t.outputs.files: "(dist|lib)/**${tail} Write "{dist,lib}/**" instead.`,
    )
    expect(
      taskRefusal(task({ files: ['**'] }, { files: ['dist/**'], workspaceFiles: ['(*.a|b)'] })),
    ).toBe(
      `${CFG}: tasks.t.outputs.workspaceFiles: "(*.a|b)${tail} Write braces ("{a,b}") or one entry per alternative instead.`,
    )
  })

  it('leaves parens without a bar alone', () => {
    // CONTROL: parens are filename characters, and a route group holds no `|`.
    expect(taskRefusal(task({ files: ['app/(marketing)/**', 'src/a (1).ts'] }))).toBeNull()
    expect(taskRefusal(task({ files: ['**', '!(group)/**'] }))).toBeNull()
  })
})

// X-67: a Windows spelling loaded with only a "matched no files" warning,
// so the task's key never saw its source and an edit replayed the old output.
describe('a backslash separator or a drive letter in a task glob', () => {
  const task = (inputs: object, outputs: object = { files: ['dist/**'] }) => ({
    exec: { command: 'x' },
    inputs,
    outputs,
    cache: true,
  })
  const sep = (field: string, g: string, write: string, base = 'project') =>
    `${CFG}: tasks.t.${field}: "${g}" uses a backslash as a path separator — task globs ` +
    `are ${base}-relative with forward slashes: write "${write}"`
  const drive = (field: string, g: string, write: string, base = 'project') =>
    `${CFG}: tasks.t.${field}: "${g}" starts with a Windows drive — task globs ` +
    `are ${base}-relative with forward slashes: write "${write}"`

  it('is refused in every task glob list, with the forward-slash spelling', () => {
    expect(taskRefusal(task({ files: ['src\\**'] }))).toBe(
      sep('inputs.files', 'src\\**', 'src/**') + ', or "src[*]*" for the character itself',
    )
    expect(taskRefusal(task({ files: ['src\\lib\\*.ts'] }))).toBe(
      sep('inputs.files', 'src\\lib\\*.ts', 'src/lib/*.ts') +
        ', or "src/lib[*].ts" for the character itself',
    )
    expect(taskRefusal(task({ files: ['src\\'] }))).toBe(sep('inputs.files', 'src\\', 'src/'))
    expect(taskRefusal(task({ files: ['**', '!src\\gen\\**'] }))).toBe(
      sep('inputs.files', '!src\\gen\\**', '!src/gen/**') +
        ', or "!src/gen[*]*" for the character itself',
    )
    expect(taskRefusal(task({ files: ['C:\\src\\**'] }))).toBe(
      drive('inputs.files', 'C:\\src\\**', 'src/**'),
    )
    expect(taskRefusal(task({ files: ['C:/src/**'] }))).toBe(
      drive('inputs.files', 'C:/src/**', 'src/**'),
    )
    expect(taskRefusal(task({ files: ['{c:/x,src}/**'] }))).toBe(
      drive('inputs.files', '{c:/x,src}/**', '{x,src}/**'),
    )
    expect(taskRefusal(task({ files: ['**'], workspaceFiles: ['config\\*.json'] }))).toBe(
      sep('inputs.workspaceFiles', 'config\\*.json', 'config/*.json', 'workspace-root') +
        ', or "config[*].json" for the character itself',
    )
    expect(taskRefusal(task({ files: ['**'] }, { files: ['dist\\**'] }))).toBe(
      sep('outputs.files', 'dist\\**', 'dist/**') + ', or "dist[*]*" for the character itself',
    )
    expect(
      taskRefusal(task({ files: ['**'] }, { files: ['dist/**'], workspaceFiles: ['D:\\out\\**'] })),
    ).toBe(drive('outputs.workspaceFiles', 'D:\\out\\**', 'out/**', 'workspace-root'))
  })

  // `src/\*x` was told to write `src//*x`: a wildcard, and a doubled slash.
  // A backslash after a slash separates nothing; a literal star or `?` is
  // the class `[*]`.
  it('names the class spelling for a backslash before a star or ? that starts a name', () => {
    expect(taskRefusal(task({ files: ['src/\\*x'] }))).toBe(
      `${CFG}: tasks.t.inputs.files: "src/\\*x" escapes a wildcard with a backslash, which ` +
        `task globs read as a path separator: write "src/[*]x" for the character itself`,
    )
    expect(taskRefusal(task({ files: ['\\?x/**'] }))).toBe(
      `${CFG}: tasks.t.inputs.files: "\\?x/**" escapes a wildcard with a backslash, which ` +
        `task globs read as a path separator: write "[?]x/**" for the character itself`,
    )
    // CONTROL: one after a name is still a separator.
    expect(taskRefusal(task({ files: ['src/lib\\*.ts'] }))).toBe(
      sep('inputs.files', 'src/lib\\*.ts', 'src/lib/*.ts') +
        ', or "src/lib[*].ts" for the character itself',
    )
  })

  it('leaves an escape and a colon in a name alone', () => {
    // CONTROL: a backslash before a glob character escapes it (Turbo's
    // `app/\[id\]/**`), and a colon past a drive's one letter is a name.
    expect(
      taskRefusal(task({ files: ['app/\\[id\\]/**', 'src/\\{b\\}.ts', '\\!x', 'x\\\\y'] })),
    ).toBeNull()
    expect(taskRefusal(task({ files: ['src/C:/x', 'ab:/x', 'src/**'] }))).toBeNull()
  })

  // `g/[x\-]` was told to write `g/[x/-]`: inside a class a backslash
  // escapes (a class matches one character, never a separator), and so
  // does one before a brace's comma.
  it('leaves a backslash inside a class or before a brace comma alone', () => {
    expect(taskRefusal(task({ files: ['g/[x\\-]', 'g/[\\]a]', '{a\\,b,c}'] }))).toBeNull()
    // CONTROL: one outside the class is still a separator, and the
    // rewrite leaves the class's escape as it was.
    expect(taskRefusal(task({ files: ['g\\h[x\\-]'] }))).toBe(
      sep('inputs.files', 'g\\h[x\\-]', 'g/h[x\\-]'),
    )
  })

  // `g/a\*b` was told only to write `g/a/*b`, which changes what it means
  // when the backslash escaped the star. Both readings are named.
  it('names the escaped reading beside the separator one for a mid-name star or ?', () => {
    expect(taskRefusal(task({ files: ['g/a\\*b'] }))).toBe(
      sep('inputs.files', 'g/a\\*b', 'g/a/*b') + ', or "g/a[*]b" for the character itself',
    )
    expect(taskRefusal(task({ files: ['src\\lib\\?.ts'] }))).toBe(
      sep('inputs.files', 'src\\lib\\?.ts', 'src/lib/?.ts') +
        ', or "src/lib[?].ts" for the character itself',
    )
  })
})

// `exec.retries` overrides `run.retries` and is the same setting kind: a
// count past 2^53 is no count either names (run.retries refused it, a
// task's took it).
describe('exec.retries', () => {
  it('is refused past the safe integers, as run.retries is', () => {
    expect(refusal({ run: { retries: 2 ** 60 } })).toBe(
      `${WS}: \`run.retries\` must be a non-negative integer (got ${2 ** 60})`,
    )
    expect(taskRefusal({ exec: { command: 'x', retries: 2 ** 60 } })).toBe(
      `${CFG}: tasks.t.exec.retries must be a non-negative integer (got ${2 ** 60})`,
    )
    // Control: a large safe count is taken.
    expect(taskRefusal({ exec: { command: 'x', retries: 2 ** 31 } })).toBeNull()
  })
})

// A file's switch is a boolean, never its string: `decompress: 'false'` is
// refused, and `embeddings: 'false'` was taken as off.
describe('cache.store.embeddings', () => {
  it("refuses the string 'false', as a bool setting refuses it", () => {
    expect(refusal({ cache: { store: { decompress: 'false' } } })).toBe(
      `${WS}: \`cache.store.decompress\` must be true or false (got "false")`,
    )
    expect(refusal({ cache: { store: { embeddings: 'false' } } })).toBe(
      `${WS}: \`cache.store.embeddings\` must be false, or a size like '32KiB' (got "false")`,
    )
    // Control: the boolean is off, and a size is a size.
    expect(refusal({ cache: { store: { embeddings: false } } })).toBeNull()
  })

  // A bare `32` was 32 bytes, which keeps nothing inline without a word.
  it('refuses a bare number, naming the units', () => {
    expect(refusal({ cache: { store: { embeddings: '32' } } })).toBe(
      `${WS}: \`cache.store.embeddings\` takes a size with its unit, like '32KiB' or '32B' (got "32")`,
    )
    expect(refusal({ cache: { store: { embeddings: '0' } } })).toBe(
      `${WS}: \`cache.store.embeddings\` is false to keep none (got "0")`,
    )
    expect(refusal({ cache: { store: { embeddings: '32B' } } })).toBeNull()
  })
})

// Turbo sweep, vercel/turborepo#5431: `Bun.Glob` reads `**` glued to text as
// `*`, so `src/**.ts` keyed only src/*.ts (a deeper edit replayed a stale hit)
// and `dist/**.js` saved only dist/*.js.
describe('a ** glued to text in a task glob', () => {
  const task = (inputs: object, outputs: object = { files: ['dist/**'] }) => ({
    exec: { command: 'x' },
    inputs,
    outputs,
    cache: true,
  })
  const glued = (field: string, g: string, deep: string, one: string) =>
    `${CFG}: tasks.t.${field}: "${g}" glues ** to other text in one path segment, which ` +
    `vx's glob engine reads as one *, a single directory level. Write "${deep}" for every ` +
    `depth, or "${one}" for one level.`

  it('is refused in every task glob field, naming both readings', () => {
    expect(taskRefusal(task({ files: ['src/**.ts'] }))).toBe(
      glued('inputs.files', 'src/**.ts', 'src/**/*.ts', 'src/*.ts'),
    )
    expect(taskRefusal(task({ files: ['src/a**'] }))).toBe(
      glued('inputs.files', 'src/a**', 'src/a*/**', 'src/a*'),
    )
    expect(taskRefusal(task({ files: ['**x/y'] }))).toBe(
      glued('inputs.files', '**x/y', '**/*x/y', '*x/y'),
    )
    expect(taskRefusal(task({ files: ['src/**', '!src/**.test.ts'] }))).toBe(
      glued('inputs.files', '!src/**.test.ts', '!src/**/*.test.ts', '!src/*.test.ts'),
    )
    expect(taskRefusal(task({ files: ['**'], workspaceFiles: ['{**.json,x}'] }))).toBe(
      glued('inputs.workspaceFiles', '{**.json,x}', '{**/*.json,x}', '{*.json,x}'),
    )
    expect(taskRefusal(task({ files: ['**'] }, { files: ['dist/**.js'] }))).toBe(
      glued('outputs.files', 'dist/**.js', 'dist/**/*.js', 'dist/*.js'),
    )
    expect(
      taskRefusal(task({ files: ['**'] }, { files: ['dist/**'], workspaceFiles: ['out/**.map'] })),
    ).toBe(glued('outputs.workspaceFiles', 'out/**.map', 'out/**/*.map', 'out/*.map'))
  })

  // The check split on `{` `}` `,`, so `src/{a,**}.ts` passed and then
  // expanded to `src/**.ts`, one level: deeper inputs left the key.
  it('is refused where a brace alternative glues it', () => {
    const expands = (field: string, g: string, alt: string, deep: string, one: string) =>
      glued(field, g, deep, one).replace(`"${g}" glues`, `"${g}" expands to "${alt}": that glues`)
    expect(taskRefusal(task({ files: ['src/{a,**}.ts'] }))).toBe(
      expands('inputs.files', 'src/{a,**}.ts', 'src/**.ts', 'src/**/*.ts', 'src/*.ts'),
    )
    expect(taskRefusal(task({ files: ['**'] }, { files: ['dist/{x,**}.js'] }))).toBe(
      expands('outputs.files', 'dist/{x,**}.js', 'dist/**.js', 'dist/**/*.js', 'dist/*.js'),
    )
  })

  it('leaves a whole-segment ** alone', () => {
    // CONTROL: `**` alone in its segment, or a brace arm, is the globstar.
    expect(
      taskRefusal(task({ files: ['**', 'src/**/*.ts', '{src,lib}/**', '{**,x}/a'] })),
    ).toBeNull()
  })
})

// Each loaded with one "inputs matched no files" warning, and then the task
// keyed nothing for the entry: an edit under src/ replayed a stale out.txt.
describe('a glob no file name can match', () => {
  const lists = (g: string) => [
    cacheRefusal({ files: [g] }),
    cacheRefusal({ files: ['**', `!${g}`] }),
    cacheRefusal({ files: ['**'], workspaceFiles: [g] }),
    cacheRefusal({ files: ['**'] }, { files: [g] }),
    cacheRefusal({ files: ['**'] }, { files: ['dist/**'], workspaceFiles: [g] }),
  ]
  const fields = [
    'inputs.files',
    'inputs.files',
    'inputs.workspaceFiles',
    'outputs.files',
    'outputs.workspaceFiles',
  ]
  const every = (g: string, rest: (shown: string) => string) =>
    fields.map((f, i) => {
      const shown = i === 1 ? `!${g}` : g
      return `${CFG}: tasks.t.${f}: ${JSON.stringify(shown)} ${rest(shown)}`
    })

  it('is refused with surrounding whitespace, naming the glob without it', () => {
    expect(lists(' src/**')).toEqual(
      every(
        ' src/**',
        (s) =>
          `has surrounding whitespace, which the glob reads as part of a name — write "${s.startsWith('!') ? '!' : ''}src/**"`,
      ),
    )
    expect(cacheRefusal({ files: ['src/** '] })).toBe(
      `${CFG}: tasks.t.inputs.files: "src/** " has surrounding whitespace, which the glob reads as part of a name — write "src/**"`,
    )
  })

  it('is refused with a control character', () => {
    for (const g of ['src/\n', 'src/\u0000x', 'src/\tx'])
      expect(lists(g)).toEqual(
        every(g, () => 'holds a control character, which no file name the task means holds'),
      )
  })

  it('is refused with a character-class range that runs backwards', () => {
    expect(lists('src/[z-a]')).toEqual(
      every(
        'src/[z-a]',
        (s) =>
          `holds the class range z-a, which runs backwards and matches no character — write "${s.startsWith('!') ? '!' : ''}src/[a-z]"`,
      ),
    )
    expect(cacheRefusal({ files: ['src/[!9-0x]'] })).toBe(
      `${CFG}: tasks.t.inputs.files: "src/[!9-0x]" holds the class range 9-0, which runs backwards and matches no character — write "src/[!0-9x]"`,
    )
  })

  it('CONTROL: a forward range, a lone dash, an escaped bracket and inner spaces load', () => {
    expect(
      cacheRefusal({
        files: [
          'src/[a-z]',
          'src/[a-a]',
          'src/[-z]',
          'src/[a-]',
          'src/[a-c-b]',
          'src/\\[z-a\\]',
          'my dir/**',
        ],
      }),
    ).toBeNull()
  })
})

// `src/{1..1000}{1..1000}` passed `vx lock` in a second and the run spent
// 45 s and 3.2 GB compiling a million globs: the limit held one range, not
// the product. Twenty `{a,b}` took `vx lock` itself 13 s.
describe('a brace product past the limit', () => {
  const past = (f: string, g: string) =>
    `${CFG}: tasks.t.${f}: "${g}" expands to more than 1024 globs, each one vx compiles and ` +
    `matches files against — write a wildcard in place of the braces, or split the entry`

  it('is refused in each glob list, before any expansion', () => {
    const big = 'src/{1..1000}{1..1000}'
    expect(cacheRefusal({ files: ['src/**', big] })).toBe(past('inputs.files', big))
    const twenty = `src/${'{a,b}'.repeat(20)}`
    expect(cacheRefusal({ files: [twenty] })).toBe(past('inputs.files', twenty))
    expect(cacheRefusal({ files: ['**'], workspaceFiles: [`!${big}`, 'x'] })).toBe(
      past('inputs.workspaceFiles', `!${big}`),
    )
    expect(cacheRefusal({ files: ['**'] }, { files: [big] })).toBe(past('outputs.files', big))
    const nested = '{a,{b,c}{1..400}{1..2}}'
    expect(cacheRefusal({ files: ['**'] }, { files: ['dist/**'], workspaceFiles: [nested] })).toBe(
      past('outputs.workspaceFiles', nested),
    )
  })

  it('CONTROL: a product of exactly 1024 loads', () => {
    expect(cacheRefusal({ files: ['src/{1..32}{1..32}', `${'{a,b}'.repeat(10)}`] })).toBeNull()
    expect(cacheRefusal({ files: ['src/{1..32}{1..33}'] })).toBe(
      past('inputs.files', 'src/{1..32}{1..33}'),
    )
  })
})

// A name twice in a list where each name counts once loaded clean and keyed
// the task apart from the same list without it: a needless miss, and a sign
// of a slip (a paste, a merge) the author never sees.
describe('a name listed twice', () => {
  it('is refused, naming the list and the name', () => {
    const exec = { command: 'x' }
    expect([
      taskRefusal({ exec, inputs: { files: [], env: ['A', 'B', 'A'] } }),
      taskRefusal({ exec: { ...exec, env: { passThrough: ['A', 'A'] } } }),
      taskRefusal({ exec: { ...exec, env: { secret: ['S', 'S'] } } }),
    ]).toEqual([
      `${CFG}: tasks.t.inputs.env lists "A" twice`,
      `${CFG}: tasks.t.exec.env.passThrough lists "A" twice`,
      `${CFG}: tasks.t.exec.env.secret lists "S" twice`,
    ])
    let tags: string | null = null
    try {
      validateProjectConfig({ tags: ['ui', 'ui'], tasks: {} } as never, CFG)
    } catch (err) {
      tags = (err as Error).message
    }
    expect(tags).toBe(`${CFG}: \`tags\` lists "ui" twice`)
    // CONTROL: each once.
    expect(taskRefusal({ exec: { ...exec, env: { passThrough: ['A', 'B'] } } })).toBeNull()
  })
})

// M, 2026-11-25: `*` patterns in inputs.env and passThrough, kept as written.
describe('an env pattern', () => {
  const exec = { command: 'x' }
  const both = (n: string) =>
    taskRefusal({ exec: { ...exec, env: { passThrough: [n] } }, inputs: { files: [], env: [n] } })
  it('loads in inputs.env and passThrough', () => {
    expect(['NEXT_PUBLIC_*', '*_URL', 'A*B*', '_*'].map(both)).toEqual([null, null, null, null])
  })
  it('is refused bare, with another wildcard, or with a character no name has', () => {
    const at = (n: string, why: string) => [
      `${CFG}: tasks.t.exec.env.passThrough: ${JSON.stringify(n)} ${why}`,
      `${CFG}: tasks.t.inputs.env: ${JSON.stringify(n)} ${why}`,
    ]
    const of = (n: string) => [
      taskRefusal({ exec: { ...exec, env: { passThrough: [n] } } }),
      taskRefusal({ exec, inputs: { files: [], env: [n] } }),
    ]
    expect(['*', '**', 'A-*', 'A.*', '1*', 'A?', 'A[B]', 'A{B,C}'].map(of)).toEqual([
      at('*', 'matches every variable: list the names or a prefix (VITE_*)'),
      at('**', 'matches every variable: list the names or a prefix (VITE_*)'),
      at('A-*', 'holds a character no variable name has: a pattern is letters, digits, _ and *'),
      at('A.*', 'holds a character no variable name has: a pattern is letters, digits, _ and *'),
      at('1*', 'starts with a digit, as no variable name does'),
      ...['A?', 'A[B]', 'A{B,C}'].map((n) => at(n, '— `*` is the only wildcard in env names')),
    ])
  })
})
