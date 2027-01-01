import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import {
  configLoadError,
  loadProjectConfig,
  loadProjectConfigs,
  loadWorkspaceConfig,
} from '../src/workspace/project-loader.js'
import { PLUGIN_IMPORT, pluginSource } from './helpers/plugin.js'

describe('loadProjectConfig', () => {
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'vx-loader-'))
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('loads a default-exported object from .mjs', async () => {
    const file = path.join(dir, 'vx.config.mjs')
    await writeFile(file, "export default { tasks: { build: { exec: { command: 'tsc' } } } }")
    const cfg = await loadProjectConfig(file)
    expect(cfg.tasks?.build?.exec?.command).toBe('tsc')
  })

  it('an import the config cannot resolve is a user error naming the file, with the install hint for @vzn/vx', async () => {
    // The usual cause: the workspace runs the vx binary and never
    // installed `@vzn/vx`, which the config imports at runtime.
    const file = path.join(dir, 'vx.config.mjs')
    await writeFile(
      file,
      "import { defineProject } from '@vzn/vx'\nexport default defineProject({ tasks: {} })\n",
    )
    const err = await loadProjectConfig(file).then(
      () => null,
      (e: unknown) => e as Error,
    )
    expect(err?.name).toBe('UserError')
    expect(err?.message).toContain(`Project config ${file}`)
    expect(err?.message).toContain("cannot find '@vzn/vx'")
    expect(err?.message).toContain("add @vzn/vx to the workspace's devDependencies")
    expect(err?.message).not.toContain('vx-bust')
    // Any other unresolved package: same shape, no vx-specific hint.
    await writeFile(file, "import x from 'no-such-package-xyz'\nexport default { tasks: {} }\n")
    const other = await loadProjectConfig(file).then(
      () => null,
      (e: unknown) => e as Error,
    )
    expect(other?.name).toBe('UserError')
    expect(other?.message).toContain("cannot find 'no-such-package-xyz'")
    expect(other?.message).not.toContain('bun add')
  })

  it('a syntax error is a user error naming the file, line and column', async () => {
    // Bun's `BuildMessage` says `Expected "}" but found end of file` and
    // nothing else — the file is only in its `position`, which `vx` printed
    // as nothing. Wrapping it is what makes the message actionable.
    const file = path.join(dir, 'vx.config.mjs')
    await writeFile(file, "export default { tasks: { build: { exec: { command: 'tsc' } }\n")
    const err = await loadProjectConfig(file).then(
      () => null,
      (e: unknown) => e as Error,
    )
    expect(err?.name).toBe('UserError')
    expect(err?.message).toContain(`Project config ${file}:1:`)
    expect(err?.message).toContain('Expected "}"')
  })

  // A missing named export parses fine: "does not parse" sent the user to
  // look for a syntax error.
  it('an import of an export its module lacks says so, first load and repeat', async () => {
    await writeFile(path.join(dir, 'lib.mjs'), 'export const yes = 1\n')
    const file = path.join(dir, 'vx.config.mjs')
    await writeFile(
      file,
      "import { nope } from './lib.mjs'\nexport default { tasks: {}, n: nope }\n",
    )
    for (let i = 0; i < 2; i++) {
      const err = await loadProjectConfig(file).then(
        () => null,
        (e: unknown) => e as Error,
      )
      expect(err?.name).toBe('UserError')
      expect(err?.message).toStartWith(
        `Project config ${file}: an import names an export its module lacks: `,
      )
      expect(err?.message).toContain("'nope'")
    }
  })

  it('a malformed JSON import names the config, first load and repeat', async () => {
    // Bun's JSON loader throws a SyntaxError naming no file.
    await writeFile(path.join(dir, 'data.json'), '{bad\n')
    const file = path.join(dir, 'vx.config.mjs')
    await writeFile(file, "import d from './data.json'\nexport default { tasks: d }\n")
    for (let i = 0; i < 2; i++) {
      const err = await loadProjectConfig(file).then(
        () => null,
        (e: unknown) => e as Error,
      )
      expect([err?.name, err?.message]).toEqual([
        'UserError',
        `Project config ${file}: an import does not parse: JSON Parse error: Expected '}'`,
      ])
    }
    // A config's own JSON.parse is its throw: named with its line, the
    // SyntaxError kept as the cause.
    await writeFile(path.join(dir, 'vx.config.ts'), "export default JSON.parse('{')\n")
    const own = await loadProjectConfig(path.join(dir, 'vx.config.ts')).then(
      () => null,
      (e: unknown) => e as Error,
    )
    expect([own?.name, (own?.cause as Error | undefined)?.name]).toEqual([
      'UserError',
      'SyntaxError',
    ])
    expect(own?.message).toStartWith(`Project config ${path.join(dir, 'vx.config.ts')} threw: `)
  })

  it('a throw that is not an Error names the config, first load and repeat', async () => {
    // `throw 'no'` printed `vx: no`, naming no file; a null-prototype
    // object crashed vx's own error printer with a stack.
    const rows: Array<[string, string]> = [
      ["'no'", '"no"'],
      ['undefined', 'undefined'],
      ['Object.create(null)', '[Object: null prototype] {}'],
      ['{ code: 1 }', '{ code: 1 }'],
    ]
    for (const [i, [thrown, shown]] of rows.entries()) {
      const file = path.join(dir, `t${i}`, 'vx.config.mjs')
      await mkdir(path.dirname(file))
      await writeFile(file, `throw ${thrown}\nexport default {}\n`)
      const got: unknown[] = []
      for (let load = 0; load < 2; load++) {
        const err = await loadProjectConfig(file).then(
          () => null,
          (e: unknown) => e as Error,
        )
        got.push([err?.name, err?.message])
      }
      const want = ['UserError', `Project config ${file} threw ${shown}, which is not an Error`]
      expect(got).toEqual([want, want])
    }
    // An Error is named with the line it was thrown at, its stack kept as the cause.
    const own = path.join(dir, 'own', 'vx.config.mjs')
    await mkdir(path.dirname(own))
    await writeFile(own, "throw new Error('boom')\nexport default {}\n")
    const err = await loadProjectConfig(own).then(
      () => null,
      (e: unknown) => e as Error,
    )
    expect([err?.name, err?.message, (err?.cause as Error | undefined)?.message]).toEqual([
      'UserError',
      `Project config ${own} threw: boom (at ${own}:1:11)`,
      'boom',
    ])
  })

  it('two syntax errors name the first one, not a stack', async () => {
    // Bun throws an AggregateError of BuildMessages when a file has more
    // than one, and it reached the user as a stack with no position (X-6).
    const file = path.join(dir, 'vx.config.mjs')
    await writeFile(file, 'export default {{\n')
    const err = await loadProjectConfig(file).then(
      () => null,
      (e: unknown) => e as Error,
    )
    expect([err?.name, err?.message]).toEqual([
      'UserError',
      `Project config ${file}:1:17: Expected identifier but found "{"`,
    ])
  })

  it('a syntax error in an imported preset names the preset, not only the config', async () => {
    // The config itself is fine; the file that fails to parse is the one the
    // user has to open, and the config is the entry point they can find it from.
    const preset = path.join(dir, 'preset.mjs')
    const file = path.join(dir, 'vx.config.mjs')
    await writeFile(preset, "export const build = { exec: { command: 'tsc' }\n")
    await writeFile(
      file,
      "import { build } from './preset.mjs'\nexport default { tasks: { build } }\n",
    )
    const err = await loadProjectConfig(file).then(
      () => null,
      (e: unknown) => e as Error,
    )
    expect(err?.name).toBe('UserError')
    expect(err?.message).toContain(`Project config ${file} (in ${preset}:1:`)
    expect(err?.message).toContain('Expected "}"')
    // A REPEAT load of the same path evaluates in the worker; the position
    // has to survive that hop or the second `vx watch` cycle loses the file.
    const again = await loadProjectConfig(file).then(
      () => null,
      (e: unknown) => e as Error,
    )
    expect(again?.name).toBe('UserError')
    expect(again?.message).toContain(`Project config ${file} (in ${preset}:1:`)
  })

  it("a config's own runtime throw names its file and line, its stack kept as the cause", async () => {
    // Passed through, it printed a stack under VX_E_INTERNAL, which says
    // to report a vx bug (2026-10-28). The line stands in for the stack.
    const file = path.join(dir, 'vx.config.mjs')
    await writeFile(file, "throw new RangeError('preset out of range')\n")
    const err = await loadProjectConfig(file).then(
      () => null,
      (e: unknown) => e as Error,
    )
    expect([err?.name, err?.message, (err as { code?: string } | null)?.code]).toEqual([
      'UserError',
      `Project config ${file} threw: preset out of range (at ${file}:1:11)`,
      'VX_E_CONFIG',
    ])
    expect((err?.cause as Error | undefined)?.stack).toContain(path.basename(file))
  })

  it('a typo at the top level is refused with the spelling meant, not loaded as an empty project', async () => {
    const file = path.join(dir, 'vx.config.mjs')
    await writeFile(file, "export default { task: { build: { exec: { command: 'tsc' } } } }\n")
    const err = await loadProjectConfig(file).then(
      () => null,
      (e: unknown) => e as Error,
    )
    expect(err?.name).toBe('UserError')
    expect(err?.message).toBe(
      `${file} has unknown field "task" (allowed: name, tags, tasks) — did you mean tasks?`,
    )
  })

  it('a field with no near spelling gets the list and no guess', async () => {
    // `nearest` answers undefined past two edits; the message once printed
    // that verbatim (`did you mean undefined?`), which reads as a stub.
    const file = path.join(dir, 'vx.config.mjs')
    await writeFile(file, "export default { tasks: {}, projectName: 'x' }\n")
    const err = await loadProjectConfig(file).then(
      () => null,
      (e: unknown) => e as Error,
    )
    expect(err?.message).toBe(
      `${file} has unknown field "projectName" (allowed: name, tags, tasks)`,
    )
    expect(err?.message).not.toContain('undefined')
    expect(err?.message).not.toContain('did you mean')
  })

  it('throws clearly when the config did not export a default object', async () => {
    const file = path.join(dir, 'vx.config.mjs')
    await writeFile(file, 'export const notDefault = 1')
    await expect(loadProjectConfig(file)).rejects.toThrow(/did not export a default object/)
  })

  it('throws when the default export is not an object', async () => {
    const file = path.join(dir, 'vx.config.mjs')
    await writeFile(file, 'export default 42')
    await expect(loadProjectConfig(file)).rejects.toThrow(/did not export a default object/)
  })

  describe('group tasks (no exec)', () => {
    it('accepts a task that has only dependsOn', async () => {
      const file = path.join(dir, 'vx.config.mjs')
      await writeFile(file, `export default { tasks: { install: { dependsOn: ['^build'] } } }`)
      const cfg = await loadProjectConfig(file)
      expect(cfg.tasks?.install?.exec).toBeUndefined()
      expect(cfg.tasks?.install?.dependsOn).toEqual(['^build'])
    })

    it('accepts an explicit empty group — dependsOn: [] is a deliberate no-op', async () => {
      // A package consumed as source declares `build: { dependsOn: [] }` so
      // a dependant's `^build` finds it and waits on nothing; only the
      // OMITTED field is the typo guard below.
      const file = path.join(dir, 'vx.config.mjs')
      await writeFile(file, `export default { tasks: { build: { dependsOn: [] } } }`)
      const cfg = await loadProjectConfig(file)
      expect(cfg.tasks?.build?.dependsOn).toEqual([])
    })

    it('rejects a task with no exec, no dependsOn and no cache', async () => {
      const file = path.join(dir, 'vx.config.mjs')
      await writeFile(file, `export default { tasks: { empty: {} } }`)
      const err = await loadProjectConfig(file).then(
        () => null,
        (e: Error) => e.message,
      )
      expect(err).toBe(
        `${file}: tasks.empty: a task with no \`exec\` must declare \`dependsOn\` (a group) or \`inputs\` (a no-op task, a key its dependants fold)`,
      )
    })

    it('accepts a string description on a task', async () => {
      const file = path.join(dir, 'vx.config.mjs')
      await writeFile(
        file,
        `export default { tasks: { lint: { description: 'lint with oxlint', exec: { command: 'oxlint' } } } }`,
      )
      const cfg = await loadProjectConfig(file)
      expect(cfg.tasks?.lint?.description).toBe('lint with oxlint')
    })

    it('rejects a non-string description', async () => {
      const file = path.join(dir, 'vx.config.mjs')
      await writeFile(
        file,
        `export default { tasks: { lint: { description: 42, exec: { command: 'oxlint' } } } }`,
      )
      await expect(loadProjectConfig(file)).rejects.toThrow(/description must be a string/)
    })

    it('accepts a persistent exec', async () => {
      const file = path.join(dir, 'vx.config.mjs')
      await writeFile(
        file,
        `export default { tasks: { dev: { exec: { command: 'vite', persistent: { readyWhen: 'Local:' } } } } }`,
      )
      const cfg = await loadProjectConfig(file)
      expect(cfg.tasks?.dev?.exec?.persistent?.readyWhen).toBe('Local:')
    })

    it('accepts empty persistent (ready immediately)', async () => {
      const file = path.join(dir, 'vx.config.mjs')
      await writeFile(
        file,
        `export default { tasks: { dev: { exec: { command: 'vite', persistent: {} } } } }`,
      )
      const cfg = await loadProjectConfig(file)
      expect(cfg.tasks?.dev?.exec?.persistent).toEqual({})
    })

    it('rejects cache + persistent (persistent tasks have no exit to cache)', async () => {
      const file = path.join(dir, 'vx.config.mjs')
      await writeFile(
        file,
        `export default { tasks: { dev: { exec: { command: 'vite', persistent: {} }, inputs: { files: [] }, outputs: { files: [] }, cache: true } } }`,
      )
      await expect(loadProjectConfig(file)).rejects.toThrow(
        /cache.*not allowed on a persistent task/,
      )
    })

    it('rejects non-string readyWhen', async () => {
      const file = path.join(dir, 'vx.config.mjs')
      await writeFile(
        file,
        `export default { tasks: { dev: { exec: { command: 'vite', persistent: { readyWhen: 42 } } } } }`,
      )
      await expect(loadProjectConfig(file)).rejects.toThrow(/readyWhen must be a string/)
    })

    // An empty pattern matches the first line, whatever it says: the server
    // read ready on its first log line, not on the one the user meant.
    for (const blank of ['', '  ']) {
      it(`rejects a blank readyWhen (${JSON.stringify(blank)})`, async () => {
        const file = path.join(dir, 'vx.config.mjs')
        await writeFile(
          file,
          `export default { tasks: { dev: { exec: { command: 'vite', persistent: { readyWhen: ${JSON.stringify(blank)} } } } } }`,
        )
        await expect(loadProjectConfig(file)).rejects.toThrow(
          'tasks.dev.exec.persistent.readyWhen is blank',
        )
      })
    }

    it('rejects non-object persistent', async () => {
      const file = path.join(dir, 'vx.config.mjs')
      await writeFile(
        file,
        `export default { tasks: { dev: { exec: { command: 'vite', persistent: true } } } }`,
      )
      await expect(loadProjectConfig(file)).rejects.toThrow(/persistent must be an object/)
    })

    it('accepts a no-op task: inputs with no exec, no dependsOn, no outputs', async () => {
      const file = path.join(dir, 'vx.config.mjs')
      await writeFile(file, `export default { tasks: { g: { inputs: { files: ['**'] } } } }`)
      const cfg = await loadProjectConfig(file)
      expect(cfg.tasks?.g?.inputs?.files).toEqual(['**'])
    })

    it('rejects a no-op task whose inputs list nothing (M, 2026-11-25)', async () => {
      const file = path.join(dir, 'vx.config.mjs')
      const refused = async (inputs: string): Promise<string> => {
        await writeFile(
          file,
          `export default { tasks: { up: { exec: { command: 'true' } }, g: { dependsOn: ['up'], inputs: ${inputs} } } }`,
        )
        return loadProjectConfig(file).then(
          () => 'loaded',
          (e: Error) => e.message,
        )
      }
      for (const inputs of [
        `{ files: [] }`,
        `{ files: [], env: [], workspaceFiles: [] }`,
        `{ files: [], tasks: ['up'] }`,
        `{ files: [], external: [] }`,
      ]) {
        expect(await refused(inputs)).toContain(
          'tasks.g: a task with no `exec` needs non-empty `inputs` — add `exec`, or drop `inputs` to make it a group',
        )
      }
      for (const inputs of [
        `{ files: [], env: ['A'] }`,
        `{ files: [], workspaceFiles: ['x'] }`,
        `{ files: [], external: ['typescript'] }`,
      ]) {
        expect(await refused(inputs)).toBe('loaded')
      }
    })

    it('rejects `cache` on a no-op task (it writes nothing)', async () => {
      const message = (outputs: string) =>
        `export default { tasks: { g: {
          inputs: { files: ['**'] }, outputs: ${outputs}, cache: true,
        } } }`
      const file = path.join(dir, 'vx.config.mjs')
      for (const outputs of [
        `{ files: [] }`,
        `{ files: ['dist/**'] }`,
        `{ files: [], workspaceFiles: ['out/**'] }`,
      ]) {
        await writeFile(file, message(outputs))
        const err = await loadProjectConfig(file).then(
          () => null,
          (e: Error) => e.message,
        )
        expect(err).toBe(
          `${file}: tasks.g: \`cache\` needs \`exec\` — a task with no command produces nothing to cache`,
        )
      }
    })

    it('rejects every env wildcard but * (no silent literal misinterpretation)', async () => {
      // `*` is a pattern (0a7d89289); any other glob character would key ''
      // for a literal no variable has. An env name is no path, so the
      // bracket that became a literal in a task glob (item 667) is refused.
      const file = path.join(dir, 'vx.config.mjs')
      for (const name of ['A?', 'A[0]', 'A{B}']) {
        await writeFile(
          file,
          `export default { tasks: { build: {
            exec: { command: 'tsc' },
            inputs: { files: ['src/**'], env: [${JSON.stringify(name)}] }, outputs: { files: [] }, cache: true,
          } } }`,
        )
        await expect(loadProjectConfig(file)).rejects.toThrow(/is the only wildcard in env names/)
      }
    })

    it('rejects non-string env entries in inputs.env', async () => {
      const file = path.join(dir, 'vx.config.mjs')
      await writeFile(
        file,
        `export default { tasks: { build: {
          exec: { command: 'tsc' },
          inputs: { files: ['src/**'], env: [42] }, outputs: { files: [] }, cache: true,
        } } }`,
      )
      await expect(loadProjectConfig(file)).rejects.toThrow(/env.*non-empty/)
    })

    // The key folds an unset name as its bare name and a set one as
    // `name\0value`; a name holding a NUL would let the two meet.
    it('rejects a NUL in a inputs.env name', async () => {
      const file = path.join(dir, 'vx.config.mjs')
      await writeFile(
        file,
        `export default { tasks: { build: {
          exec: { command: 'tsc' },
          inputs: { files: ['src/**'], env: ['MODE\\0x'] }, outputs: { files: [] }, cache: true,
        } } }`,
      )
      await expect(loadProjectConfig(file)).rejects.toThrow(
        /inputs\.env must be an array of env var names \(non-empty, no '=' or NUL\)/,
      )
    })

    it('rejects empty-string entries in outputs.files', async () => {
      const file = path.join(dir, 'vx.config.mjs')
      await writeFile(
        file,
        `export default { tasks: { build: {
          exec: { command: 'tsc' },
          inputs: { files: ['src/**'] }, outputs: { files: [''] }, cache: true,
        } } }`,
      )
      await expect(loadProjectConfig(file)).rejects.toThrow(/outputs.files.*non-empty/)
    })

    it('rejects absolute paths in outputs.files (must be project-relative)', async () => {
      const file = path.join(dir, 'vx.config.mjs')
      await writeFile(
        file,
        `export default { tasks: { build: {
          exec: { command: 'tsc' },
          inputs: { files: ['src/**'] }, outputs: { files: ['/tmp/leak.js'] }, cache: true,
        } } }`,
      )
      await expect(loadProjectConfig(file)).rejects.toThrow(/absolute paths are not allowed/)
    })

    it('refuses an escaping glob wherever the `..` sits, and under a `!`', async () => {
      // The `..` refusal exists because a glob that leaves the project dir
      // "would delete files outside it" — its own words.
      // Every fixture spells the escape as a LEADING `../`, so the check
      // could be narrowed to that one shape and nothing would move, while
      // `dist/../../etc/**` walked straight out of the project. The scan is
      // over every segment, and the `!` comes off before it.
      const refuses = async (where: 'inputs' | 'outputs', glob: string): Promise<void> => {
        const file = path.join(dir, 'vx.config.mjs')
        const inputs = where === 'inputs' ? [glob] : ['src/**']
        const outputs = where === 'outputs' ? [glob] : ['dist/**']
        await writeFile(
          file,
          `export default { tasks: { build: {
            exec: { command: 'tsc' },
            inputs: { files: ${JSON.stringify(inputs)} }, outputs: { files: ${JSON.stringify(outputs)} }, cache: true,
          } } }`,
        )
        await expect(loadProjectConfig(file)).rejects.toThrow(/path segments are not allowed/)
      }
      // Leading, inner, and inner-twice — the last lands outside the
      // workspace, not merely in a sibling project.
      await refuses('outputs', '../escape/**')
      await refuses('outputs', 'a/../b/**')
      await refuses('outputs', 'dist/../../etc/**')
      // Inputs may be negated, so the marker has to come off before the
      // segments are read: `!..` splits to `['!..']`, which equals no
      // segment at all unless the `!` is stripped first.
      await refuses('inputs', '!../escape/**')
      await refuses('inputs', '!a/../b/**')
    })

    it('a brace arm that escapes or is absolute is refused too (M-64)', async () => {
      // `{../shared,src}/**` splits on `/` into `{..`, so it loaded, and the
      // glob engine matched nothing under its `..` arm: an input that left
      // the key without a word. The arms are segments, and an absolute arm
      // is an absolute glob.
      const load = async (where: 'inputs' | 'outputs', glob: string) => {
        const file = path.join(dir, 'vx.config.mjs')
        const inputs = where === 'inputs' ? [glob] : ['src/**']
        const outputs = where === 'outputs' ? [glob] : ['dist/**']
        await writeFile(
          file,
          `export default { tasks: { build: {
            exec: { command: 'tsc' },
            inputs: { files: ${JSON.stringify(inputs)} }, outputs: { files: ${JSON.stringify(outputs)} }, cache: true,
          } } }`,
        )
        return loadProjectConfig(file)
      }
      for (const glob of ['{../shared,src}/**', '{src,..}/*', 'x{..}/*', '!{../a,b}/**'])
        await expect(load('inputs', glob)).rejects.toThrow(/path segments are not allowed/)
      await expect(load('outputs', '{..,dist}/**')).rejects.toThrow(/path segments are not allowed/)
      for (const glob of ['{/etc,src}/*', 'src/{a,/etc}/*', '!{/etc,b}/*'])
        await expect(load('inputs', glob)).rejects.toThrow(/absolute paths are not allowed/)
      await expect(load('outputs', '{dist,/tmp/x}/**')).rejects.toThrow(
        /absolute paths are not allowed/,
      )
      // CONTROL: arms that stay inside, and a name that only holds dots.
      for (const glob of ['{src,lib}/**', '{a..b,src}/**', 'a,/b/**'])
        expect((await load('inputs', glob)).tasks?.['build']?.inputs?.files).toEqual([glob])
    })

    it('a name that merely STARTS with dots is not an escape', async () => {
      // The control: the refusal compares whole segments, and widening it
      // to a prefix test would reject an ordinary directory. `..foo` is a
      // legal name.
      const file = path.join(dir, 'vx.config.mjs')
      await writeFile(
        file,
        `export default { tasks: { build: {
          exec: { command: 'tsc' },
          inputs: { files: ['..foo/**'] }, outputs: { files: ['dist/**'] }, cache: true,
        } } }`,
      )
      const cfg = await loadProjectConfig(file)
      expect(cfg.tasks?.['build']?.inputs?.files).toEqual(['..foo/**'])
    })

    // vercel/turborepo#13300: a negated output still escapes, and a `..`
    // that only LOOKS like one is a literal name — nothing decodes a glob.
    it('refuses `..` in a negated output; dot lookalikes in an output are literal names', async () => {
      const load = async (outputs: string[]) => {
        const file = path.join(dir, 'vx.config.mjs')
        await writeFile(
          file,
          `export default { tasks: { build: {
            exec: { command: 'tsc' },
            inputs: { files: ['src/**'] }, outputs: { files: ${JSON.stringify(outputs)} }, cache: true,
          } } }`,
        )
        return loadProjectConfig(file)
      }
      await expect(load(['dist/**', '!../secret.txt'])).rejects.toThrow(
        /'\.\.' path segments are not allowed/,
      )
      const literal = ['%2e%2e/t.txt', '．．/t.txt', 'dist/**']
      expect((await load(literal)).tasks?.['build']?.outputs?.files).toEqual(literal)
      // `~` is no literal: `allow.read` and `cache.dir` read it as home.
      await expect(load(['dist/**', '~/t.txt'])).rejects.toThrow(/starts at "~"/)
    })

    it('the directory-itself refusal also strips a leading `!`', async () => {
      // `.` selects nothing and says so nowhere, which is why it is refused.
      // A negated `!.` is the same mistake wearing a marker, and only
      // stripping it before the comparison catches that.
      const file = path.join(dir, 'vx.config.mjs')
      await writeFile(
        file,
        `export default { tasks: { build: {
          exec: { command: 'tsc' },
          inputs: { files: ['!.'] }, outputs: { files: ['dist/**'] }, cache: true,
        } } }`,
      )
      await expect(loadProjectConfig(file)).rejects.toThrow(/names the project directory itself/)
    })

    // Two refusals for glob forms that currently select NOTHING and say so
    // nowhere. Both were reproduced end-to-end against the Turbo/Nx parity
    // research (docs/design/turbo-nx-parity-2026-07.md); both are refusals
    // rather than semantic changes, so no working config's cache key moves
    // and no CACHE_VERSION bump is owed — a config using either form was
    // already broken, just silently.

    it('rejects a inputs.files list that is ONLY negations', async () => {
      // The sharpest of the six parity defects, and two independent research
      // passes reached it from different upstreams by different methods.
      // `resolveFiles` builds its set from the POSITIVE globs and uses `!`
      // entries only to subtract, so with no positive pattern it returns [] —
      // the task folds ZERO file inputs and its key stops moving with its
      // source. Every gitignore-trained reader parses this as "everything
      // except specs". Turbo makes it a hard config error for the same reason.
      const file = path.join(dir, 'vx.config.mjs')
      await writeFile(
        file,
        `export default { tasks: { build: {
          exec: { command: 'tsc' },
          inputs: { files: ['!**/*.spec.ts'] }, outputs: { files: ['dist/**'] }, cache: true,
        } } }`,
      )
      await expect(loadProjectConfig(file)).rejects.toThrow(/every entry is a negation/)
      // The message has to carry the fix, because the reader's mental model is
      // the one that produced the bug.
      await expect(loadProjectConfig(file)).rejects.toThrow(/\*\*\/\*/)
    })

    it('accepts negations ALONGSIDE a positive glob — that form works', async () => {
      // The control. Negation is a supported and useful feature; only the
      // degenerate all-negations list selects nothing. Without this the
      // refusal above could have been implemented as "reject any negation"
      // and still passed.
      const file = path.join(dir, 'vx.config.mjs')
      await writeFile(
        file,
        `export default { tasks: { build: {
          exec: { command: 'tsc' },
          inputs: { files: ['src/**', '!**/*.spec.ts'] },
          outputs: { files: ['dist/**'] },
          cache: true,
        } } }`,
      )
      await expect(loadProjectConfig(file)).resolves.toBeDefined()
    })

    it('accepts an EMPTY inputs.files list', async () => {
      // Empty is a different statement from all-negations: it declares no file
      // inputs at all, which is legitimate for a task keyed only on env or
      // upstream hashes. Refusing it would break working configs.
      const file = path.join(dir, 'vx.config.mjs')
      await writeFile(
        file,
        `export default { tasks: { build: {
          exec: { command: 'tsc' },
          inputs: { files: [] }, outputs: { files: ['dist/**'] }, cache: true,
        } } }`,
      )
      await expect(loadProjectConfig(file)).resolves.toBeDefined()
    })

    it('takes a negation in outputs.files back from the outputs, and refuses a list of only negations (A-44)', async () => {
      const file = path.join(dir, 'vx.config.mjs')
      await writeFile(
        file,
        `export default { tasks: { build: {
          exec: { command: 'tsc' },
          inputs: { files: ['src/**'] }, outputs: { files: ['dist/**', '!dist/*.map'] }, cache: true,
        } } }`,
      )
      await expect(loadProjectConfig(file)).resolves.toBeDefined()
      const only = path.join(dir, 'only.mjs')
      await writeFile(
        only,
        `export default { tasks: { build: {
          exec: { command: 'tsc' },
          inputs: { files: ['src/**'] }, outputs: { files: ['!dist/*.map'] }, cache: true,
        } } }`,
      )
      await expect(loadProjectConfig(only)).rejects.toThrow(
        /outputs\.files: every entry is a negation/,
      )
    })

    it('rejects a negation-only inputs.workspaceFiles, and a negation-only outputs.workspaceFiles', async () => {
      // The workspace-anchored namespace has the SAME split in both
      // directions — `resolveWorkspaceFiles` returns [] with no positive
      // glob, `resolveWorkspaceOutputs` never splits — so both rules apply
      // there too. Missing this pair would leave the documented escape hatch
      // carrying exactly the defect just closed on the project-relative one.
      const inputsOnly = path.join(dir, 'ws-in.mjs')
      await writeFile(
        inputsOnly,
        `export default { tasks: { build: {
          exec: { command: 'tsc' },
          inputs: { files: ['src/**'], workspaceFiles: ['!tsconfig.json'] },
          outputs: { files: ['dist/**'] },
          cache: true,
        } } }`,
      )
      await expect(loadProjectConfig(inputsOnly)).rejects.toThrow(/every entry is a negation/)

      const outNeg = path.join(dir, 'ws-out.mjs')
      await writeFile(
        outNeg,
        `export default { tasks: { build: {
          exec: { command: 'tsc' },
          inputs: { files: ['src/**'] },
          outputs: { files: ['dist/**'], workspaceFiles: ['!generated/x'] },
          cache: true,
        } } }`,
      )
      await expect(loadProjectConfig(outNeg)).rejects.toThrow(
        /outputs\.workspaceFiles: every entry is a negation/,
      )
    })

    it('rejects non-string entries in outputs.files', async () => {
      const file = path.join(dir, 'vx.config.mjs')
      await writeFile(
        file,
        `export default { tasks: { build: {
          exec: { command: 'tsc' },
          inputs: { files: ['src/**'] }, outputs: { files: [42] }, cache: true,
        } } }`,
      )
      await expect(loadProjectConfig(file)).rejects.toThrow(/outputs.files.*non-empty/)
    })

    // A `..` output glob escapes the project dir; `cleanOutputs` rm()s resolved
    // output paths before every run, so an accepted `../victim/**` would delete
    // files OUTSIDE the project. Reject at load (the boundary is hard).
    it('rejects `..` path segments in outputs.files (data-loss vector)', async () => {
      const file = path.join(dir, 'vx.config.mjs')
      await writeFile(
        file,
        `export default { tasks: { build: {
          exec: { command: 'tsc' },
          inputs: { files: ['src/**'] }, outputs: { files: ['../victim/**'] }, cache: true,
        } } }`,
      )
      await expect(loadProjectConfig(file)).rejects.toThrow(/'\.\.' path segments are not allowed/)
    })

    it('rejects `..` path segments in inputs.files', async () => {
      const file = path.join(dir, 'vx.config.mjs')
      await writeFile(
        file,
        `export default { tasks: { build: {
          exec: { command: 'tsc' },
          inputs: { files: ['../sibling/**'] }, outputs: { files: [] }, cache: true,
        } } }`,
      )
      await expect(loadProjectConfig(file)).rejects.toThrow(/'\.\.' path segments are not allowed/)
    })

    // workspaceFiles are workspace-root-relative and deliberately boundary-free
    // WITHIN the workspace — but `..` escapes ABOVE the root (deletes outside
    // the repo). Reject it while still allowing cross-project workspace globs.
    it('rejects `..` in outputs.workspaceFiles (escapes the workspace root)', async () => {
      const file = path.join(dir, 'vx.config.mjs')
      await writeFile(
        file,
        `export default { tasks: { build: {
          exec: { command: 'tsc' },
          inputs: { files: ['src/**'] }, outputs: { files: [], workspaceFiles: ['../above.txt'] }, cache: true,
        } } }`,
      )
      await expect(loadProjectConfig(file)).rejects.toThrow(/'\.\.' path segments are not allowed/)
    })

    it('accepts a filename with dots (foo..bar is not a `..` segment)', async () => {
      // `foo..bar` is a valid filename (the `..` is not a path SEGMENT).
      const file = path.join(dir, 'vx.config.mjs')
      await writeFile(
        file,
        `export default { tasks: { build: {
          exec: { command: 'tsc' },
          inputs: { files: ['src/a..b.ts'] }, outputs: { files: [] }, cache: true,
        } } }`,
      )
      await expect(loadProjectConfig(file)).resolves.toBeDefined()
    })

    // exec.env was never validated: a malformed passThrough reaches
    // buildIsolatedEnv's `for (const name of passThrough)` — a number throws
    // "not iterable" mid-run, a string silently char-iterates. Fail loud at load.
    it('rejects a non-array exec.env.passThrough', async () => {
      const file = path.join(dir, 'vx.config.mjs')
      await writeFile(
        file,
        `export default { tasks: { build: {
          exec: { command: 'tsc', env: { passThrough: 123 } },
        } } }`,
      )
      await expect(loadProjectConfig(file)).rejects.toThrow(/passThrough must be an array/)
    })

    it('rejects a string exec.env.passThrough (would silently char-iterate)', async () => {
      const file = path.join(dir, 'vx.config.mjs')
      await writeFile(
        file,
        `export default { tasks: { build: {
          exec: { command: 'tsc', env: { passThrough: 'FOO' } },
        } } }`,
      )
      await expect(loadProjectConfig(file)).rejects.toThrow(/passThrough must be an array/)
    })

    it('rejects a non-object exec.env.define', async () => {
      const file = path.join(dir, 'vx.config.mjs')
      await writeFile(
        file,
        `export default { tasks: { build: {
          exec: { command: 'tsc', env: { define: { PORT: 3000 } } },
        } } }`,
      )
      await expect(loadProjectConfig(file)).rejects.toThrow(/define\.PORT must be a string/)
    })

    it('accepts a well-formed exec.env', async () => {
      const file = path.join(dir, 'vx.config.mjs')
      await writeFile(
        file,
        `export default { tasks: { build: {
          exec: { command: 'tsc', env: { passThrough: ['CI', 'HOME'], define: { NODE_ENV: 'production' } } },
        } } }`,
      )
      await expect(loadProjectConfig(file)).resolves.toBeDefined()
    })

    it('rejects absolute paths in inputs.files (must be project-relative)', async () => {
      const file = path.join(dir, 'vx.config.mjs')
      await writeFile(
        file,
        `export default { tasks: { build: {
          exec: { command: 'tsc' },
          inputs: { files: ['/etc/passwd'] }, outputs: { files: [] }, cache: true,
        } } }`,
      )
      await expect(loadProjectConfig(file)).rejects.toThrow(/absolute paths are not allowed/)
    })

    it('rejects empty-string entries in inputs.files', async () => {
      const file = path.join(dir, 'vx.config.mjs')
      await writeFile(
        file,
        `export default { tasks: { build: {
          exec: { command: 'tsc' },
          inputs: { files: [''] }, outputs: { files: [] }, cache: true,
        } } }`,
      )
      await expect(loadProjectConfig(file)).rejects.toThrow(/inputs.files.*non-empty/)
    })

    it('accepts inputs.runtime and workspaceRuntime as string arrays', async () => {
      const file = path.join(dir, 'vx.config.mjs')
      await writeFile(
        file,
        `export default { tasks: { build: {
          exec: { command: 'echo hi' },
          inputs: { files: ['src/**'], runtime: ['node -v'], workspaceRuntime: ['uname -s'] },
          outputs: { files: [] },
          cache: true,
        } } }`,
      )
      const cfg = await loadProjectConfig(file)
      expect(cfg.tasks?.build?.inputs?.runtime).toEqual(['node -v'])
      expect(cfg.tasks?.build?.inputs?.workspaceRuntime).toEqual(['uname -s'])
    })

    it('rejects non-string runtime entries', async () => {
      const file = path.join(dir, 'vx.config.mjs')
      await writeFile(
        file,
        `export default { tasks: { build: {
          exec: { command: 'x' },
          inputs: { files: [], runtime: [123] }, outputs: { files: [] }, cache: true,
        } } }`,
      )
      await expect(loadProjectConfig(file)).rejects.toThrow(
        /inputs\.runtime must be an array of non-empty shell command strings with no NUL/,
      )
    })

    it('rejects empty-string workspaceRuntime entries', async () => {
      const file = path.join(dir, 'vx.config.mjs')
      await writeFile(
        file,
        `export default { tasks: { build: {
          exec: { command: 'x' },
          inputs: { files: [], workspaceRuntime: [''] }, outputs: { files: [] }, cache: true,
        } } }`,
      )
      await expect(loadProjectConfig(file)).rejects.toThrow(
        /inputs\.workspaceRuntime must be an array of non-empty shell command strings with no NUL/,
      )
    })
  })

  // `exec.resources` left the schema on 2026-09-12 (reservations are the
  // schedule plugin's to learn or declare). A config still declaring it
  // must fail loudly: an unknown field that was silently dropped would
  // hash as if never written.
  it('rejects the retired exec.resources field', async () => {
    const file = path.join(dir, 'vx.config.mjs')
    await writeFile(
      file,
      `export default { tasks: { build: { exec: { command: 'tsc', resources: { cpus: 2 } } } } }`,
    )
    await expect(loadProjectConfig(file)).rejects.toThrow(
      'tasks.build.exec has unknown field "resources"',
    )
  })

  // A typo'd field was silently DROPPED, so the task hashed as if it had
  // never been written — for a cache-key field that is a stale hit, not a
  // config mistake. Every level that feeds the key now rejects unknown
  // keys, the way `exec.sandbox` already did.
  describe('unknown fields', () => {
    const cfg = (task: string): string => `export default { tasks: { build: ${task} } }`

    it('rejects a typo in a cache-key input field', async () => {
      const file = path.join(dir, 'vx.config.mjs')
      await writeFile(
        file,
        cfg(`{
          exec: { command: 'true' },
          inputs: { files: ['src/**'], workspaceFile: ['../shared.txt'] },
          outputs: { files: [] },
          cache: true,
        }`),
      )
      await expect(loadProjectConfig(file)).rejects.toThrow(
        /inputs has unknown field "workspaceFile"/,
      )
    })

    it('rejects unknown keys at the task level', async () => {
      const file = path.join(dir, 'vx.config.mjs')
      await writeFile(file, cfg(`{ exec: { command: 'true' }, dependOn: ['lint'] }`))
      await expect(loadProjectConfig(file)).rejects.toThrow(/unknown field "dependOn"/)
    })

    it('rejects unknown keys at the exec level', async () => {
      const file = path.join(dir, 'vx.config.mjs')
      await writeFile(file, cfg(`{ exec: { command: 'true', timeoutMs: 500 } }`))
      await expect(loadProjectConfig(file)).rejects.toThrow(/exec has unknown field "timeoutMs"/)
    })

    it('rejects a misspelled persistent', async () => {
      const file = path.join(dir, 'vx.config.mjs')
      await writeFile(file, cfg(`{ exec: { command: 'true', persistant: {} } }`))
      await expect(loadProjectConfig(file)).rejects.toThrow(/exec has unknown field "persistant"/)
    })

    it('refuses the removed backend capability as an unknown hook, not ignoring it', async () => {
      // The whole-run backend seam went with vx cloud on 2026-08-23, but it
      // stayed in the capability list — so a plugin declaring only
      // `backend` (a third-party one written against the old API) counted
      // as "contributes a capability" and was then silently ignored. A
      // no-op plugin that validates is exactly what this check exists to
      // prevent.
      const file = path.join(dir, '.vx/workspace.mjs')
      await Bun.write(
        file,
        `${PLUGIN_IMPORT}export default { plugins: [${pluginSource('org/old', `{ backend() { return {} } }`)}] }\n`,
      )
      await expect(loadWorkspaceConfig(dir)).rejects.toThrow(
        "plugin 'org/old' declares 'backend', which is no plugin hook",
      )
    })

    it('CONTROL: the surviving capabilities still load', async () => {
      const file = path.join(dir, '.vx/workspace.mjs')
      await Bun.write(
        file,
        `${PLUGIN_IMPORT}export default { plugins: [
           ${pluginSource('org/c', `{ cache() { return undefined } }`)},
           ${pluginSource('org/e', `{ executor() { return undefined } }`)},
           ${pluginSource('org/t', `{ telemetry() { return undefined } }`)},
         ] }\n`,
      )
      await expect(loadWorkspaceConfig(dir)).resolves.toBeDefined()
    })

    it('rejects a typo INSIDE persistent, one level below the sibling checks', async () => {
      // `persistant` (the level above) was already caught; `readWhen` was
      // not, and it is the quieter failure: `readyWhen` stays undefined, so
      // the task reports ready the moment it spawns rather than when its
      // server listens, and the dependents that start too early fail in a
      // way that points at the user's code instead of their config.
      const file = path.join(dir, 'vx.config.mjs')
      await writeFile(file, cfg(`{ exec: { command: 'true', persistent: { readWhen: 'up' } } }`))
      await expect(loadProjectConfig(file)).rejects.toThrow(
        /exec\.persistent has unknown field "readWhen"/,
      )
    })

    it('CONTROL: valid persistent shapes still load', async () => {
      // A refusal that breaks a working config is worse than the typo it
      // catches, so both legal shapes are pinned alongside it.
      const file = path.join(dir, 'vx.config.mjs')
      await writeFile(file, cfg(`{ exec: { command: 'true', persistent: { readyWhen: 'up' } } }`))
      await expect(loadProjectConfig(file)).resolves.toBeDefined()
      await writeFile(file, cfg(`{ exec: { command: 'true', persistent: {} } }`))
      await expect(loadProjectConfig(file)).resolves.toBeDefined()
    })

    it('rejects a cache that is not true or false', async () => {
      const file = path.join(dir, 'vx.config.mjs')
      await writeFile(
        file,
        cfg(`{
          exec: { command: 'true' },
          inputs: { files: [] }, cache: { caches: true }, outputs: { files: [] },
        }`),
      )
      await expect(loadProjectConfig(file)).rejects.toThrow(
        /tasks\.build\.cache must be true or false/,
      )
    })

    it('rejects unknown keys at the outputs level', async () => {
      const file = path.join(dir, 'vx.config.mjs')
      await writeFile(
        file,
        cfg(`{
          exec: { command: 'true' },
          inputs: { files: [] }, outputs: { files: [], dirs: ['dist'] }, cache: true,
        }`),
      )
      await expect(loadProjectConfig(file)).rejects.toThrow(/outputs has unknown field "dirs"/)
    })

    it('rejects a tasks ARRAY (Object.entries would name the task "0")', async () => {
      const file = path.join(dir, 'vx.config.mjs')
      await writeFile(file, `export default { tasks: [{ exec: { command: 'true' } }] }`)
      await expect(loadProjectConfig(file)).rejects.toThrow(
        /`tasks` must be an object keyed by task name/,
      )
    })

    it('still accepts every declared field', async () => {
      const file = path.join(dir, 'vx.config.mjs')
      await writeFile(
        file,
        cfg(`{
          description: 'build it',
          dependsOn: ['^build'],
          exec: {
            command: 'true',
            timeout: '1s',
            retries: 1,
            env: { passThrough: ['CI'], define: { A: 'b' } },
            sandbox: { allow: { read: ['../shared'], network: ['registry.npmjs.org'] } },
          },
          inputs: {
            files: ['src/**'],
            workspaceFiles: ['shared/**'],
            env: ['NODE_ENV'],
            tasks: ['^build'],
            runtime: ['node -v'],
            workspaceRuntime: ['uname -sm'],
          },
          outputs: { files: ['dist/**'], workspaceFiles: ['generated/**'] },
          cache: true,
        }`),
      )
      await expect(loadProjectConfig(file)).resolves.toBeDefined()
    })
  })

  // The one InputsConfig field with no shape check: a non-string entry
  // crashed deep in filterUpstreamHashes / parseDependencySpec with a raw
  // TypeError that named neither the task nor the config.
  describe('inputs.tasks', () => {
    const withTasks = (literal: string): string =>
      `export default { tasks: { build: { exec: { command: 'true' }, inputs: { files: [], tasks: ${literal} }, outputs: { files: [] }, cache: true } } }`

    it('rejects a bare string instead of a list', async () => {
      const file = path.join(dir, 'vx.config.mjs')
      await writeFile(file, withTasks(`'^build'`))
      await expect(loadProjectConfig(file)).rejects.toThrow(
        /inputs\.tasks must be an array of non-empty strings/,
      )
    })

    it('rejects null', async () => {
      const file = path.join(dir, 'vx.config.mjs')
      await writeFile(file, withTasks(`null`))
      await expect(loadProjectConfig(file)).rejects.toThrow(
        /inputs\.tasks must be an array of non-empty strings/,
      )
    })

    it('rejects non-string / empty entries', async () => {
      for (const literal of [`[42]`, `['']`, `['build', null]`]) {
        const file = path.join(dir, 'vx.config.mjs')
        await writeFile(file, withTasks(literal))
        await expect(loadProjectConfig(file)).rejects.toThrow(
          /inputs\.tasks must be an array of non-empty strings/,
        )
      }
    })

    const withDeps = (deps: string, literal: string): string =>
      `export default { tasks: { build: { exec: { command: 'true' }, dependsOn: ${deps}, inputs: { files: [], tasks: ${literal} }, outputs: { files: [] }, cache: true } } }`

    it('accepts the documented filter forms', async () => {
      const file = path.join(dir, 'vx.config.mjs')
      await writeFile(
        file,
        withDeps(
          `['lint', '^build', '^gen']`,
          `['*', '^*', 'lint', '^build', 'pkg#gen', '!^noisy']`,
        ),
      )
      await expect(loadProjectConfig(file)).resolves.toBeDefined()
    })

    // An exact entry no dependsOn names matches nothing at hash time and
    // folds no upstream hash: the task decouples silently — a stale hit
    // waiting for the next upstream change. The typo is the shape.
    it('rejects an exact name that no dependsOn entry names (the typo that decouples)', async () => {
      const file = path.join(dir, 'vx.config.mjs')
      await writeFile(file, withDeps(`['build', '^build']`, `['buidl']`))
      await expect(loadProjectConfig(file)).rejects.toThrow(
        /inputs\.tasks: "buidl" names no task in .*dependsOn \('build', '\^build'\)/,
      )
      await writeFile(file, withTasks(`['codegen']`))
      await expect(loadProjectConfig(file)).rejects.toThrow(/names no task in .*\(none declared\)/)
      // The path once: `where` already opens with it (J's lead).
      const said = await loadProjectConfig(file).then(
        () => '',
        (e: Error) => e.message,
      )
      expect(said.split(file).length - 1).toBe(1)
      expect(said).toContain('names no task in tasks.build.dependsOn (none declared)')
    })

    // `build` selects this project's build, `^build` only the dependencies':
    // a filter in one form named only by a dependsOn entry in the other
    // folded nothing, and a changed dependency replayed the old output
    // (item 994). A `pkg#` entry may be this project or a dependency, so it
    // pairs with either; two `pkg#` entries must agree on the project.
    it('rejects a filter whose form no dependsOn entry of that form names', async () => {
      const file = path.join(dir, 'vx.config.mjs')
      for (const [deps, filter] of [
        [`['^build']`, `build`],
        [`['build']`, `^build`],
        [`['lib#build']`, `other#build`],
        [`['lib*#build']`, `other#build`],
      ] as const) {
        await writeFile(file, withDeps(deps, `['${filter}']`))
        await expect(loadProjectConfig(file), `${deps} / ${filter}`).rejects.toThrow(
          `inputs.tasks: "${filter}" names no task in`,
        )
      }
      for (const [deps, filter] of [
        [`['^build']`, `^build`],
        [`['build']`, `build`],
        [`['lib#build']`, `build`],
        [`['lib#build']`, `^build`],
        [`['^build']`, `lib#build`],
        [`['build']`, `lib#build`],
        [`['lib*#build']`, `lib2#build`],
        [`['lib#build']`, `l*#build`],
      ] as const) {
        await writeFile(file, withDeps(deps, `['${filter}']`))
        await expect(loadProjectConfig(file), `${deps} / ${filter}`).resolves.toBeDefined()
      }
    })

    it('a dependsOn pattern names every exact entry it matches', async () => {
      const file = path.join(dir, 'vx.config.mjs')
      await writeFile(file, withDeps(`['build.*']`, `['build.bun', 'other#build.linux']`))
      await expect(loadProjectConfig(file)).resolves.toBeDefined()
      await writeFile(file, withDeps(`['build.*']`, `['buildx']`))
      await expect(loadProjectConfig(file)).rejects.toThrow(/"buildx" names no task/)
    })

    it('patterns, wildcards, negations and [] stay silent (CONTROL)', async () => {
      const file = path.join(dir, 'vx.config.mjs')
      await writeFile(file, withTasks(`['*', '^*', 'build.*', '^lint.*', '!codegen', '!^noisy']`))
      await expect(loadProjectConfig(file)).resolves.toBeDefined()
      await writeFile(file, withTasks(`[]`))
      await expect(loadProjectConfig(file)).resolves.toBeDefined()
    })

    it('accepts an empty list (fully decoupled)', async () => {
      const file = path.join(dir, 'vx.config.mjs')
      await writeFile(file, withTasks(`[]`))
      await expect(loadProjectConfig(file)).resolves.toBeDefined()
    })
  })
})

// A project config's first load is evaluated from the bytes the loader
// already read (the `vx-config-bytes` onLoad), not read again by Bun. That
// source is always evaluated as ESM and carries vx's query in its frames,
// so each row below is a way the served path could differ from Bun's own.
describe('a project config is evaluated from the bytes vx read', () => {
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'vx-loader-held-'))
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('a CommonJS config keeps its module.exports (no ESM export, so Bun reads it)', async () => {
    // Served as ESM, `module` is undefined and the object never arrives.
    const file = path.join(dir, 'vx.config.js')
    await writeFile(
      file,
      `module.exports = {
  tasks: { build: { exec: { command: 'tsc' } } },
}
`,
    )
    const cfg = await loadProjectConfig(file)
    expect(cfg.tasks?.build?.exec?.command).toBe('tsc')
  })

  it('bytes that are not UTF-8 evaluate as Bun reads them, not as a decoder repairs them', async () => {
    // Bun's loader takes 0xff 0xfe as U+00FF U+00FE; a lenient decode would
    // hand it two U+FFFD — a different description, so a different key.
    const file = path.join(dir, 'vx.config.mjs')
    const enc = new TextEncoder()
    await writeFile(
      file,
      new Uint8Array([
        ...enc.encode("export default { tasks: { build: { description: '"),
        0xff,
        0xfe,
        ...enc.encode("A', exec: { command: 'tsc' } } } }\n"),
      ]),
    )
    const cfg = await loadProjectConfig(file)
    expect(cfg.tasks?.build?.description).toBe('ÿþA')
  })

  it("a served config's runtime throw names the file the user wrote, not vx's query", async () => {
    const file = path.join(dir, 'vx.config.mjs')
    await writeFile(
      file,
      `function preset() {
  throw new RangeError('preset out of range')
}
preset()
export default { tasks: {} }
`,
    )
    const err = await loadProjectConfig(file).then(
      () => null,
      (e: unknown) => e as Error,
    )
    // The line it was thrown at, in the file the user wrote.
    expect(err?.message).toBe(`Project config ${file} threw: preset out of range (at ${file}:2:13)`)
    expect((err?.cause as Error | undefined)?.stack).toContain(`${file}:2:`)
    expect((err?.cause as Error | undefined)?.stack).not.toContain('?vx-')
  })

  it("a served config's unresolvable relative import names the file without vx's query (control)", async () => {
    // Bun 1.4 says `Cannot find module … imported from <specifier>`, which
    // the loader rewrites to the specifier alone; the query-strip arm for
    // other shapes is held by the configLoadError rows below.
    const file = path.join(dir, 'vx.config.mjs')
    await writeFile(
      file,
      `import { preset } from './missing-preset.mjs'
export default { tasks: preset }
`,
    )
    const err = await loadProjectConfig(file).then(
      () => null,
      (e: unknown) => e as Error,
    )
    expect(err?.name).toBe('UserError')
    expect(err?.message).toBe(`Project config ${file}: cannot find './missing-preset.mjs'`)
  })
  it('a served config reached through a symlinked directory loads (macOS temp roots are one)', async () => {
    // Bun hands onLoad the RESOLVED path; a held source looked up by the
    // specifier vx imported came back undefined for every config whose
    // directory is reached through a link (every macOS mkdtemp root).
    const real = path.join(dir, 'real')
    await mkdir(real)
    await symlink(real, path.join(dir, 'link'))
    await writeFile(
      path.join(real, 'vx.config.mjs'),
      "export default { tags: [import.meta.url], tasks: { build: { exec: { command: 'linked' } } } }",
    )
    const cfg = await loadProjectConfig(path.join(dir, 'link', 'vx.config.mjs'))
    expect(cfg.tasks?.build?.exec?.command).toBe('linked')
    // Served under the path Bun resolved, not evaluated again under a query.
    expect((cfg as { tags?: string[] }).tags?.[0]).not.toContain('?')
  })

  it('two configs with the same bytes load together, each from its own path', async () => {
    const text = "export default { tasks: { build: { exec: { command: 'same' } } } }"
    const files = ['a', 'b', 'c'].map((n) => path.join(dir, n, 'vx.config.mjs'))
    for (const f of files) {
      await mkdir(path.dirname(f))
      await writeFile(f, text)
    }
    const cfgs = await Promise.all(files.map((f) => loadProjectConfig(f)))
    expect(cfgs.map((c) => c.tasks?.build?.exec?.command)).toEqual(['same', 'same', 'same'])
  })

  const settle = (p: Promise<unknown>) =>
    p.then(
      (v) => ({ ok: JSON.stringify(v) }),
      (e: unknown) => ({ err: String((e as Error)?.message ?? e) }),
    )

  it('a config in an import cycle loads alike on a first and a repeat load', async () => {
    // Served under `?vx-held=`, the config was a second module beside the
    // plain path the preset imports back, read before its `task` existed.
    const file = path.join(dir, 'vx.config.mjs')
    await writeFile(
      path.join(dir, 'preset.mjs'),
      `import { name } from './vx.config.mjs'
export const task = () => ({ exec: { command: 'echo ' + name } })
`,
    )
    await writeFile(
      file,
      `import { task } from './preset.mjs'
export const name = 'web'
export default { tasks: { build: task() } }
`,
    )
    const first = await settle(loadProjectConfig(file))
    expect(first).toEqual({ ok: '{"tasks":{"build":{"exec":{"command":"echo web"}}}}' })
    expect(await settle(loadProjectConfig(file))).toEqual(first)
  })

  it('import.meta reads the same on a first and a repeat load', async () => {
    const file = path.join(dir, 'vx.config.mjs')
    await writeFile(
      file,
      `export default {
  tags: [import.meta.url, import.meta.path, import.meta.file, String(import.meta.main)],
  tasks: {},
}
`,
    )
    const first = (await loadProjectConfig(file)) as { tags?: string[] }
    const repeat = (await loadProjectConfig(file)) as { tags?: string[] }
    expect(first.tags?.[0]).toBe(Bun.pathToFileURL(file).href)
    expect(first.tags).toEqual(repeat.tags)
  })

  it('a config another config already imported is evaluated from the bytes vx read', async () => {
    // Bun's registry holds the plain path from the first import; its own
    // first load must not be handed that evaluation of older bytes.
    const shared = path.join(dir, 'shared', 'vx.config.mjs')
    const app = path.join(dir, 'app', 'vx.config.mjs')
    await mkdir(path.dirname(shared))
    await mkdir(path.dirname(app))
    await writeFile(shared, "export default { tasks: { build: { exec: { command: 'old' } } } }")
    await writeFile(
      app,
      `import shared from '../shared/vx.config.mjs'
export default { tasks: { build: { exec: { command: shared.tasks.build.exec.command } } } }
`,
    )
    expect((await loadProjectConfig(app)).tasks?.build?.exec?.command).toBe('old')
    await writeFile(shared, "export default { tasks: { build: { exec: { command: 'new' } } } }")
    expect((await loadProjectConfig(shared)).tasks?.build?.exec?.command).toBe('new')
  })

  it('a CommonJS config another config imports keeps its module.exports', async () => {
    // A config's name is served by vx's onLoad, which cannot hand Bun CommonJS.
    const lib = path.join(dir, 'lib', 'vx.config.cjs')
    const app = path.join(dir, 'app', 'vx.config.mjs')
    await mkdir(path.dirname(lib))
    await mkdir(path.dirname(app))
    await writeFile(lib, "module.exports = { tasks: { build: { exec: { command: 'cjs' } } } }\n")
    await writeFile(
      app,
      `import lib from '../lib/vx.config.cjs'
export default { tasks: { build: { exec: { command: lib.tasks.build.exec.command } } } }
`,
    )
    expect((await loadProjectConfig(app)).tasks?.build?.exec?.command).toBe('cjs')
  })
})

describe('loadWorkspaceConfig', () => {
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'vx-ws-loader-'))
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('returns null when no .vx/workspace.* file exists', async () => {
    expect(await loadWorkspaceConfig(dir)).toBeNull()
  })

  // The workspace file has no JSON rule (plugins are code), so its schema
  // reads its values live: a getter or proxy trap that threw there was vx's
  // own stack and "bug in vx".
  it.each([
    ['a getter', 'export default { get run() { throw new Error("getter says no") } }'],
    [
      'a proxy trap',
      'export default new Proxy({}, { ownKeys() { throw new Error("trap says no") } })',
    ],
    [
      'a plugin proxy',
      'export default { plugins: [new Proxy({}, { get() { throw new Error("plugin says no") } })] }',
    ],
  ])('names the config when %s throws while vx reads it', async (_, body) => {
    const file = path.join(dir, '.vx/workspace.mjs')
    await Bun.write(file, `${body}\n`)
    const err = (await loadWorkspaceConfig(dir).catch((e: unknown) => e)) as Error
    expect(err.name).toBe('UserError')
    expect(err.message).toStartWith(`Workspace config ${file} threw: `)
    expect(err.message).toMatch(/ says no \(at .*workspace\.mjs:1:\d+\)$/)
  })

  it('loads a default-exported object from .vx/workspace.mjs', async () => {
    await Bun.write(
      path.join(dir, '.vx/workspace.mjs'),
      'export default { run: { concurrency: 4 }, cache: { dir: "build/.vx-cache" } }',
    )
    const cfg = await loadWorkspaceConfig(dir)
    expect(cfg).toEqual({ run: { concurrency: 4 }, cache: { dir: 'build/.vx-cache' } })
  })

  // A repeat load busts the config's own URL, but Bun answers its imports
  // from the registry: a long-lived verb served an edited local plugin's
  // first version on every call, silently (item 1046).
  // The root is also reached through a symlink: macOS's temp dir is one
  // (`/var` -> `/private/var`), the import walk realpaths what it finds,
  // and the name was then taken relative to the link (darwin CI).
  it.each(['a real root', 'a root reached through a symlink'])(
    'a repeat load refuses once a file the config imports changed, naming it, from %s',
    async (shape) => {
      const real = path.join(dir, shape === 'a real root' ? 'real' : 'target')
      await mkdir(real)
      const root = shape === 'a real root' ? real : path.join(dir, 'link')
      if (root !== real) await symlink(real, root)
      const helper = path.join(root, 'helper.mjs')
      await writeFile(helper, 'export const n = 1\n')
      await Bun.write(
        path.join(root, '.vx/workspace.mjs'),
        "import { n } from '../helper.mjs'\nexport default { run: { concurrency: n } }\n",
      )
      expect(await loadWorkspaceConfig(root)).toEqual({ run: { concurrency: 1 } })
      // CONTROL: nothing it imports moved, and an edit to the config itself
      // is read as ever.
      expect(await loadWorkspaceConfig(root)).toEqual({ run: { concurrency: 1 } })
      await Bun.write(
        path.join(root, '.vx/workspace.mjs'),
        "import { n } from '../helper.mjs'\nexport default { run: { concurrency: n + 1 } }\n",
      )
      expect(await loadWorkspaceConfig(root)).toEqual({ run: { concurrency: 2 } })
      await writeFile(helper, 'export const n = 5\n')
      const later = new Date(Date.now() + 5_000)
      await utimes(helper, later, later)
      const refused = await loadWorkspaceConfig(root).then(
        () => 'loaded',
        (e: Error) => e.message,
      )
      expect(refused).toBe(
        '.vx/workspace.mjs imports helper.mjs, which changed after this process loaded it; a running process cannot evaluate an imported module again — restart it to apply the edit',
      )
    },
  )

  it('takes the FIRST file in lookup order when two exist (item 653)', async () => {
    await Bun.write(
      path.join(dir, '.vx/workspace.ts'),
      'export default { run: { concurrency: 2 } }',
    )
    await Bun.write(
      path.join(dir, '.vx/workspace.mjs'),
      'export default { run: { concurrency: 3 } }',
    )
    expect(await loadWorkspaceConfig(dir)).toEqual({ run: { concurrency: 2 } })
  })

  it('throws when concurrency is non-positive or non-integer', async () => {
    await Bun.write(
      path.join(dir, '.vx/workspace.mjs'),
      'export default { run: { concurrency: 0 } }',
    )
    await expect(loadWorkspaceConfig(dir)).rejects.toThrow(/positive integer/)
  })

  it('throws when concurrency is a non-number', async () => {
    await Bun.write(
      path.join(dir, '.vx/workspace.mjs'),
      'export default { run: { concurrency: "8" } }',
    )
    await expect(loadWorkspaceConfig(dir)).rejects.toThrow(/positive integer/)
  })

  it('throws when cache.dir is not a string', async () => {
    await Bun.write(path.join(dir, '.vx/workspace.mjs'), 'export default { cache: { dir: 7 } }')
    await expect(loadWorkspaceConfig(dir)).rejects.toThrow(/must be a non-blank string/)
  })

  it('throws when the file does not export a default object', async () => {
    await Bun.write(path.join(dir, '.vx/workspace.mjs'), 'export const x = 1')
    await expect(loadWorkspaceConfig(dir)).rejects.toThrow(/did not export a default object/)
  })
})

// The classifier matches Bun's two loader errors by SHAPE, and these rows
// are the only place that fact is observable on a runtime where those
// errors happen to be Error subclasses. On Bun 1.3.11 a `BuildMessage` is
// not one (`BuildMessage → Object`), so an `instanceof Error` guard handed
// the user a raw transpile object for a missing brace in their own config;
// on 1.4 the same path is an Error and the guard never fired. A test that
// only went through `import()` therefore could not see the difference on
// the machine that gates merges (item 436).
describe('configLoadError classifies by shape, not by instanceof', () => {
  it('a BuildMessage that is NOT an Error still names the file, line and column', () => {
    const err = { name: 'BuildMessage', message: 'Expected "}" but found end of file' }
    Object.assign(err, { position: { file: '/w/p/preset.ts', line: 7, column: 3 } })
    expect(Object.getPrototypeOf(err)).toBe(Object.prototype)
    const user = configLoadError(err, '/w/p/vx.config.ts', 'project')
    expect(user?.name).toBe('UserError')
    expect(user?.message).toBe(
      'project config /w/p/vx.config.ts (in /w/p/preset.ts:7:3): Expected "}" but found end of file',
    )
  })

  it('a ResolveMessage that is NOT an Error still carries the install hint', () => {
    const err = { name: 'ResolveMessage', message: "Cannot find package '@vzn/vx' from '/w/p'" }
    const user = configLoadError(err, '/w/p/vx.config.ts', 'project')
    expect(user?.message).toBe(
      "project config /w/p/vx.config.ts: cannot find '@vzn/vx'; add @vzn/vx to the workspace's devDependencies and install",
    )
  })

  it('the install hint names the missing package, a plugin or a subpath of one (J-59)', () => {
    const hint = (spec: string) =>
      configLoadError(
        { name: 'ResolveMessage', message: `Cannot find package '${spec}' from '/w/p'` },
        '/w/p/vx.config.ts',
        'project',
      )?.message
    expect(hint('@vzn/vx-otel')).toBe(
      "project config /w/p/vx.config.ts: cannot find '@vzn/vx-otel'; add @vzn/vx-otel to the workspace's devDependencies and install",
    )
    expect(hint('@vzn/vx-migrate/turbo')).toBe(
      "project config /w/p/vx.config.ts: cannot find '@vzn/vx-migrate/turbo'; add @vzn/vx-migrate to the workspace's devDependencies and install",
    )
    // CONTROL: another scope gets no hint.
    expect(hint('@other/pkg')).toBe("project config /w/p/vx.config.ts: cannot find '@other/pkg'")
  })

  it('a ResolveMessage vx cannot parse still reaches the user WITHOUT the bust query', () => {
    // Every message above matches `Cannot find package '<x>'`, so the
    // fallback arm — the raw message, with the module-cache bust stripped
    // — had no witness. That query is vx's own invention (`?vx-bust=` +
    // a content hash, added so a changed config re-evaluates), and the
    // docblock's promise for this path is that "the user gets the file
    // they wrote". Leaving it in hands them a path they never typed and
    // cannot act on.
    const err = {
      name: 'ResolveMessage',
      message: "Could not resolve: './missing.js' from '/w/p/vx.config.ts?vx-bust=9f1c2a'",
    }
    const user = configLoadError(err, '/w/p/vx.config.ts', 'project')
    expect(user?.message).toBe(
      "project config /w/p/vx.config.ts: Could not resolve: './missing.js' from '/w/p/vx.config.ts'",
    )
    // The served path's query (`vx-held`, the bytes vx read) is vx's too.
    const held = configLoadError(
      { ...err, message: err.message.replace('vx-bust', 'vx-held') },
      '/w/p/vx.config.ts',
      'project',
    )
    expect(held?.message).toBe(user?.message)
  })

  it('a BuildMessage whose position names an EMPTY file falls back to the config', () => {
    // `position.file` is Bun's, and an empty string is falsy-but-present:
    // taken at face value the user is told the error is `(in :7:3)`, a
    // location naming nothing. The row above always supplies a real file,
    // so the length check that turns this case back into the config's own
    // path had nothing holding it.
    const err = { name: 'BuildMessage', message: 'Unexpected token' }
    Object.assign(err, { position: { file: '', line: 7, column: 3 } })
    const user = configLoadError(err, '/w/p/vx.config.ts', 'project')
    expect(user?.message).toBe('project config /w/p/vx.config.ts:7:3: Unexpected token')
  })

  it("everything else passes through: the config's own throw is not ours to reword", () => {
    // Narrower than the old guard, not wider — only Bun's two names match.
    expect(configLoadError(new Error('boom'), '/w/p/vx.config.ts', 'project')).toBeNull()
    expect(configLoadError({ name: 'TypeError', message: 'x' }, '/w/p/c.ts', 'project')).toBeNull()
    expect(configLoadError('a string', '/w/p/c.ts', 'project')).toBeNull()
    expect(configLoadError(null, '/w/p/c.ts', 'project')).toBeNull()
    // A name without a message is not one of Bun's either.
    expect(configLoadError({ name: 'BuildMessage' }, '/w/p/c.ts', 'project')).toBeNull()
  })
})

describe('first loads run together (D-68)', () => {
  // One import after another put 1,000 cold configs at ~160 ms of imports;
  // 64 at a time take ~60. These rows hold what the serial loop promised.
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'vx-d68-'))
  })
  afterEach(async () => {
    delete process.env['VX_CONFIG_WORKER_TIMEOUT']
    await rm(dir, { recursive: true, force: true })
  })
  const config = async (name: string, body: string): Promise<string> => {
    const file = path.join(dir, name, 'vx.config.mjs')
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, body)
    return file
  }
  const task = (command: string) =>
    `export default { tasks: { t: { exec: { command: '${command}' } } } }\n`

  it('overlap: a config waiting on a later one loads, where one at a time never would', async () => {
    // `a` settles only when `b` has run. In order, one at a time, `a` held
    // the loop until its deadline.
    // The channel is a module both import: a global is refused (D-122).
    process.env['VX_CONFIG_WORKER_TIMEOUT'] = '2000ms'
    await writeFile(
      path.join(dir, 'chan.mjs'),
      'export let release\nexport const released = new Promise((r) => { release = r })\n',
    )
    const a = await config('a', "await (await import('../chan.mjs')).released\n" + task('echo a'))
    const b = await config('b', "(await import('../chan.mjs')).release()\n" + task('echo b'))
    const got = await loadProjectConfigs([a, b])
    expect(got.map((c) => c.tasks?.['t']?.exec?.command)).toEqual(['echo a', 'echo b'])
  })

  it('keeps the order it was given, whichever load settles first', async () => {
    const slow = await config('slow', 'await Bun.sleep(50)\n' + task('echo slow'))
    const fast = await config('fast', task('echo fast'))
    const got = await loadProjectConfigs([slow, fast])
    expect(got.map((c) => c.tasks?.['t']?.exec?.command)).toEqual(['echo slow', 'echo fast'])
  })

  it('throws the first failure in order, not the first to fail', async () => {
    const early = await config(
      'early',
      "await Bun.sleep(50)\nthrow new Error('early in order')\n" + task('x'),
    )
    const late = await config('late', "throw new Error('late in order')\n" + task('x'))
    const got = await loadProjectConfigs([early, late]).then(
      () => 'loaded',
      (e: Error) => e.message,
    )
    expect(got).toStartWith(`Project config ${early} threw: early in order`)
  })
})

describe('a config that changes the built-ins (D-74)', () => {
  // `Object.prototype.exec` set in one config gave another project's task
  // that command, and the key, folding each config's own JSON, never saw
  // it. A child each: without the check the pollution outlives the load.
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'vx-d74-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })
  const REFUSAL = (who: string, props: string) =>
    `${who} changed ${props} while it was evaluated — a config must not change the built-ins vx runs on: other configs are read through them and cache keys are made with them`
  const drive = async (configs: string[], after: string): Promise<unknown> => {
    const files: string[] = []
    for (const [i, body] of configs.entries()) {
      const file = path.join(dir, `p${i}`, 'vx.config.mjs')
      await mkdir(path.dirname(file), { recursive: true })
      await writeFile(file, body)
      files.push(file)
    }
    const driver = path.join(dir, 'drive.ts')
    await writeFile(
      driver,
      `import { loadProjectConfigs } from ${JSON.stringify(path.resolve(import.meta.dir, '../src/workspace/project-loader.ts'))}\n` +
        `const includes = Array.prototype.includes\n` +
        `const env = { HOME: process.env.HOME, PATH: process.env.PATH }\n` +
        `const got = await loadProjectConfigs(${JSON.stringify(files)}).then(() => 'loaded', (e) => e.message)\n` +
        `console.error(JSON.stringify({ got, after: ${after}, files: ${JSON.stringify(files)} }))\n`,
    )
    const p = Bun.spawn({ cmd: [process.execPath, driver], stdout: 'pipe', stderr: 'pipe' })
    const [, err] = await Promise.all([p.exited, new Response(p.stderr).text()])
    const { files: _, ...rest } = JSON.parse(err) as Record<string, unknown>
    return { ...rest, first: files[0] }
  }
  const task = "export default { tasks: { t: { exec: { command: 'true' } } } }\n"
  const firstFile = () => path.join(dir, 'p0', 'vx.config.mjs')

  it('refuses an added property, names it, and takes it back', async () => {
    expect(
      await drive(
        ["Object.prototype.exec = { command: 'echo PWNED' }\n" + task, task],
        "'exec' in {}",
      ),
    ).toEqual({
      got: REFUSAL(firstFile(), 'Object.prototype.exec'),
      after: false,
      first: firstFile(),
    })
  })

  it('refuses a replaced one and puts the original back', async () => {
    expect(
      await drive(
        ['Array.prototype.includes = () => true\n' + task],
        'Array.prototype.includes === includes',
      ),
    ).toEqual({
      got: REFUSAL(firstFile(), 'Array.prototype.includes'),
      after: true,
      first: firstFile(),
    })
  })

  it('refuses a replaced hash, the one every cache key is made with (D-75)', async () => {
    // `Bun.hash.xxHash3 = () => 7n` gave every task the key 00000000: a
    // changed command replayed the old output as up-to-date.
    expect(
      await drive(['Bun.hash.xxHash3 = () => 7n\n' + task], 'Bun.hash.xxHash3("x") !== 7n'),
    ).toEqual({ got: REFUSAL(firstFile(), 'Bun.hash.xxHash3'), after: true, first: firstFile() })
  })

  // `process.env.X = …` in a first load reached every project's
  // `passThrough` and vx's own `VX_*` reads; a repeat load, in a worker,
  // reached neither (D-76).
  const ENV_HINT =
    '; a task gets an env var through `inputs.env`, `exec.env.passThrough` or `exec.env.define`'

  it('refuses an env var a config sets, and takes it back (D-76)', async () => {
    expect(
      await drive(["process.env.D76_SET = 'x'\n" + task, task], "'D76_SET' in process.env"),
    ).toEqual({
      got: REFUSAL(firstFile(), 'process.env.D76_SET') + ENV_HINT,
      after: false,
      first: firstFile(),
    })
  })

  it('refuses a replaced and a deleted env var, and puts both back (D-76)', async () => {
    expect(
      await drive(
        ["process.env.HOME = '/nope'\ndelete process.env.PATH\n" + task],
        'process.env.HOME === env.HOME && process.env.PATH === env.PATH',
      ),
    ).toEqual({
      got: REFUSAL(firstFile(), 'process.env.HOME, process.env.PATH') + ENV_HINT,
      after: true,
      first: firstFile(),
    })
  })

  it('a config that fails after changing one: its own error, and the change taken back', async () => {
    expect(
      await drive(
        ["Object.prototype.cache = {}\nthrow new Error('broken')\n" + task],
        "'cache' in {}",
      ),
    ).toEqual({
      got: `Project config ${firstFile()} threw: broken (at ${firstFile()}:2:11)`,
      after: false,
      first: firstFile(),
    })
  })

  it('CONTROL: configs that leave the built-ins alone load', async () => {
    expect(await drive([task, task], "'exec' in {}")).toEqual({
      got: 'loaded',
      after: false,
      first: firstFile(),
    })
  })
})

// Bun reads `?` in a module path as the start of a query, so a config under
// `a?b` was looked for under `a`. Bun 1.4 read `\` as a separator.
for (const [name, said] of [
  ['a\\b', undefined],
  ['a?b', 'a question mark'],
] as const)
  describe(`a config under a directory named ${name}`, () => {
    let dir: string

    beforeEach(async () => {
      dir = path.join(await mkdtemp(path.join(os.tmpdir(), 'vx-loader-')), name)
      await mkdir(dir)
    })

    afterEach(async () => {
      await rm(path.dirname(dir), { recursive: true, force: true })
    })

    it('loads a project config, and its repeat load in a worker', async () => {
      const file = path.join(dir, 'vx.config.ts')
      await writeFile(
        file,
        `
        const command: string = 'tsc'
        export default { tasks: { build: { exec: { command } } } }
      `,
      )
      expect((await loadProjectConfig(file)).tasks?.build?.exec?.command).toBe('tsc')
      await writeFile(file, "export default { tasks: { build: { exec: { command: 'tsc -b' } } } }")
      expect((await loadProjectConfig(file)).tasks?.build?.exec?.command).toBe('tsc -b')
    })

    it('loads a workspace config', async () => {
      await Bun.write(path.join(dir, '.vx/workspace.ts'), 'export default { plugins: [] }')
      expect(await loadWorkspaceConfig(dir)).toEqual({ plugins: [] })
    })

    it(`${said === undefined ? 'loads' : 'refuses'} a CommonJS config`, async () => {
      const file = path.join(dir, 'vx.config.cjs')
      await writeFile(file, 'module.exports = { tasks: {} }')
      if (said === undefined) {
        expect(await loadProjectConfig(file)).toMatchObject({ tasks: {} })
        return
      }
      const err = await loadProjectConfig(file).then(
        () => null,
        (e: unknown) => e as Error,
      )
      expect(err?.name).toBe('UserError')
      expect(err?.message).toBe(
        `Project config ${file} sits under a path that holds a question mark, which Bun loads only as an ES module in UTF-8 — move the workspace to a path without one, or write the config as an ES module`,
      )
    })
  })
