// A plugin's name is its package name and nothing else. `definePlugin`
// reads the nearest package.json above the module that calls it and stamps
// the name where the workspace loader checks; a plain object, a plugin
// that names itself, or one whose name was overwritten after the stamp is
// refused at the one boundary every plugin crosses. The refusals are the
// claim; the accepted forms are the controls.
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, describe, expect, it } from 'bun:test'
import { definePlugin } from '../src/index.js'
import { askedCore, skewNote } from '../src/workspace/plugin-skew.js'
import { UserError } from '../src/util/index.js'
import { pluginFailure, sandboxOf } from '../src/orchestrator/plugin-host.js'
import { loadWorkspaceConfig } from '../src/workspace/index.js'
import { PLUGIN_IMPORT, pluginOrigin, pluginSource, testPlugin } from './helpers/plugin.js'

describe('definePlugin — the name is the package name', () => {
  it('reads the nearest package.json above the module', () => {
    const p = testPlugin('@acme/vx-thing', { teardown() {} })
    expect(p.name).toBe('@acme/vx-thing')
    expect(typeof p.teardown).toBe('function')
  })

  it('walks up from a nested module directory, and accepts import.meta.url', () => {
    const { dir } = pluginOrigin('@acme/nested')
    const deep = path.join(dir, 'src', 'lib')
    mkdirSync(deep, { recursive: true })
    expect(definePlugin({ dir: deep }, {}).name).toBe('@acme/nested')
    expect(definePlugin({ url: pathToFileURL(path.join(deep, 'index.ts')).href }, {}).name).toBe(
      '@acme/nested',
    )
  })

  it('passes a nameless package.json below the package root (a dual build marker)', () => {
    // tshy and other dual builds write `{ "type": "module" }` into
    // `dist/esm/`: not a package, and the walk refused it as one with no
    // name, so a plugin built that way could not load.
    const { dir } = pluginOrigin('@acme/dual')
    const esm = path.join(dir, 'dist', 'esm')
    mkdirSync(esm, { recursive: true })
    writeFileSync(path.join(esm, 'package.json'), JSON.stringify({ type: 'module' }))
    expect(definePlugin({ dir: esm }, {}).name).toBe('@acme/dual')
  })

  it('refuses a name field: there is nothing to override', () => {
    expect(() => definePlugin(pluginOrigin('@acme/named'), { name: 'other' } as never)).toThrow(
      /name is its package name/,
    )
  })

  it('refuses a module with no package above it, and a package with no name', () => {
    const bare = mkdtempSync(path.join(tmpdir(), 'vx-no-pkg-'))
    // The temp root's parents carry no package.json either, or the walk
    // would find one; assert the message names the walk's start.
    const unnamed = mkdtempSync(path.join(tmpdir(), 'vx-unnamed-pkg-'))
    try {
      expect(() => definePlugin({ dir: bare }, {})).toThrow(/no package.json above/)
      writeFileSync(path.join(unnamed, 'package.json'), JSON.stringify({ private: true }))
      expect(() => definePlugin({ dir: unnamed }, {})).toThrow(/has no name/)
      // An EMPTY name is the same refusal, and not the same check: a
      // `"name": ""` is a string, so a test for the field's presence alone
      // accepts it — and it would head every warning, every `vx info` line
      // and the key material a `key` hook contributes as nothing at all.
      writeFileSync(path.join(unnamed, 'package.json'), JSON.stringify({ name: '' }))
      expect(() => definePlugin({ dir: unnamed }, {})).toThrow(/has no name/)
      // X-20: malformed JSON was a SyntaxError and a stack naming no file;
      // `null` a TypeError.
      const file = path.join(unnamed, 'package.json')
      const said = (text: string): [string, string] => {
        writeFileSync(path.join(unnamed, 'package.json'), text)
        try {
          definePlugin({ dir: unnamed }, {})
          return ['', '']
        } catch (err) {
          return [(err as Error).name, (err as Error).message]
        }
      }
      expect([said('{"name": "p",}'), said('null')]).toEqual([
        [
          'UserError',
          `definePlugin: failed to parse ${file}: JSON Parse error: Property name must be a string literal`,
        ],
        [
          'UserError',
          `definePlugin: ${file} has no name — a plugin is a package, and its name is the package's`,
        ],
      ])
      // Last: the name is memoized per directory. A byte-order mark (Windows
      // editors save one) is stripped, as npm, Node and discovery strip it;
      // JSON.parse refused it as a token.
      writeFileSync(file, '\uFEFF{"name": "@acme/bom"}')
      expect(definePlugin({ dir: unnamed }, {}).name).toBe('@acme/bom')
    } finally {
      rmSync(bare, { recursive: true, force: true })
      rmSync(unnamed, { recursive: true, force: true })
    }
  })

  it('refuses hooks that are not a plain object', () => {
    // A class's methods live on its prototype, which the copy dropped:
    // `setup` and `teardown` vanished and the plugin loaded without them.
    // The refusal named no package, so a workspace of several plugins could
    // not tell which one was wrong.
    class Hooks {
      readonly commands = {}
      setup(): void {}
    }
    const origin = pluginOrigin('@acme/hooks-shape')
    const said = (hooks: unknown): string => {
      try {
        definePlugin(origin, hooks as never)
        return 'taken'
      } catch (err) {
        return `${(err as Error).name}: ${(err as Error).message}`
      }
    }
    expect([said(new Hooks()), said(undefined), said({ setup() {} })]).toEqual([
      "UserError: plugin '@acme/hooks-shape': definePlugin's hooks must be a plain object ({ setup() { … } }), got a Hooks",
      "UserError: plugin '@acme/hooks-shape': definePlugin's hooks must be a plain object ({ setup() { … } }), got undefined",
      'taken',
    ])
  })

  it('refuses an origin that is not import.meta', () => {
    expect(() => definePlugin({}, {})).toThrow(/must be the plugin module's import.meta/)
  })
})

describe('the workspace boundary accepts only definePlugin output', () => {
  const dirs: string[] = []
  afterAll(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true })
  })
  async function load(pluginsSource: string): Promise<unknown> {
    const dir = mkdtempSync(path.join(tmpdir(), 'vx-plugin-boundary-'))
    dirs.push(dir)
    mkdirSync(path.join(dir, '.vx'), { recursive: true })
    writeFileSync(
      path.join(dir, '.vx/workspace.mjs'),
      `${PLUGIN_IMPORT}export default { plugins: [${pluginsSource}] }\n`,
    )
    return loadWorkspaceConfig(dir)
  }

  it('CONTROL: a defined plugin loads under its package name', async () => {
    const cfg = (await load(pluginSource('@acme/ok', `{ teardown() {} }`))) as {
      plugins: Array<{ name: string }>
    }
    expect(cfg.plugins.map((p) => p.name)).toEqual(['@acme/ok'])
  })

  it('refuses a plain object, even one with a name', async () => {
    await expect(load(`{ name: 'org/plain', teardown() {} }`)).rejects.toThrow(
      /plugins\[0\]` must come from definePlugin\(import.meta/,
    )
  })

  it('refuses a name overwritten after the stamp', async () => {
    await expect(
      load(`{ ...${pluginSource('@acme/stamped', `{ teardown() {} }`)}, name: 'org/other' }`),
    ).rejects.toThrow(/overrides the package name \('org\/other' over '@acme\/stamped'\)/)
  })
})

// Bun and pnpm install a plugin past its `@vzn/vx` peer range, which npm
// refuses: `@vzn/vx-lockfile` 0.0.650 under core 0.0.665 failed "claim.importers
// is not a function", naming no version (2026-12-14).
describe('a plugin that asks for another core', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'vx-skew-'))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({
      name: '@acme/vx-skew',
      version: '0.0.650',
      peerDependencies: { '@vzn/vx': '^0.0.650' },
    }),
  )
  const plugin = definePlugin({ dir }, {})

  it('names both versions', () => {
    expect(skewNote(plugin.name, '0.0.665')).toBe(
      ' — @acme/vx-skew 0.0.650 asks for @vzn/vx ^0.0.650, and this vx is 0.0.665: install versions that match (`vx upgrade` moves them together)',
    )
  })

  it("names both versions of vx's own plugin, which asks for any core", () => {
    askedCore.set('@vzn/vx-lockfile', { version: '0.0.600', range: '*' })
    expect(skewNote('@vzn/vx-lockfile', '0.0.670')).toBe(
      ' — @vzn/vx-lockfile 0.0.600 runs under vx 0.0.670: `vx upgrade` moves them together',
    )
    expect(skewNote('@vzn/vx-lockfile', '0.0.600')).toBe('')
    askedCore.delete('@vzn/vx-lockfile')
  })

  it('CONTROL: says nothing when the range fits, or from source', () => {
    expect(skewNote(plugin.name, '0.0.650')).toBe('')
    expect(skewNote(plugin.name, '0.0.0')).toBe('')
    expect(skewNote('@acme/unknown', '0.0.665')).toBe('')
  })

  // Raised without the sandbox plugin, core's own error said "internal error
  // … stagePutBack is not a function" for every sandboxed task.
  it('rides a bug of a sandbox plugin of another release', async () => {
    askedCore.set('@vzn/vx-sandbox', { version: '0.0.670', range: '*' })
    try {
      const fails = (err: Error) => ({
        name: '@vzn/vx-sandbox',
        sandbox: {
          runSandboxed: () => Promise.reject(err),
          taskTmpRoot: () => {
            throw err
          },
        },
      })
      const run = (err: Error, core: string): Promise<string> =>
        (sandboxOf([fails(err) as never], core)!.runSandboxed as () => Promise<never>)().catch(
          (e: Error) => e.message,
        )
      const bug = new TypeError('stagePutBack is not a function')
      const said =
        /^plugin '@vzn\/vx-sandbox' failed in sandbox\.(?:runSandboxed|taskTmpRoot): stagePutBack is not a function.* — @vzn\/vx-sandbox 0\.0\.670 runs under vx 0\.0\.671: `vx upgrade` moves them together$/
      expect(await run(bug, '0.0.671')).toMatch(said)
      expect(() =>
        (
          sandboxOf([fails(bug) as never], '0.0.671') as never as { taskTmpRoot(): void }
        ).taskTmpRoot(),
      ).toThrow(said)
      // CONTROL: the same release is handed over as it is, a bug its own.
      expect(await run(bug, '0.0.670')).toBe(bug.message)
    } finally {
      askedCore.delete('@vzn/vx-sandbox')
    }
  })

  // It was "a bug in vx, report it", for every run.
  it("a team's own sandbox plugin is named where it breaks", async () => {
    const own = (sandbox: object) => sandboxOf([{ name: 'my-box', sandbox } as never])!
    const setEnv = new Set(['A'])
    const box = own({
      setEnv,
      prepareSandbox() {
        throw new Error('arm broke')
      },
      runSandboxed: () => Promise.reject(new Error('box broke')),
      probeSandbox: () => Promise.reject(new UserError('no box here')),
      tmpUnderDev() {
        return (this as { setEnv?: unknown }).setEnv === setEnv ? '/dev/x' : undefined
      },
    })
    expect(() => box.prepareSandbox([])).toThrow(
      "plugin 'my-box' failed in sandbox.prepareSandbox: arm broke",
    )
    expect(() => box.networkPatternRefusal([])).toThrow(
      "plugin 'my-box' has no sandbox.networkPatternRefusal, which vx needs",
    )
    const said = (p: Promise<unknown>) => p.catch((e: Error) => [e instanceof UserError, e.message])
    expect(await said(box.runSandboxed({} as never))).toEqual([
      true,
      "plugin 'my-box' failed in sandbox.runSandboxed: box broke",
    ])
    expect(await said(box.probeSandbox())).toEqual([true, 'no box here'])
    const empty = own({ runSandboxed: () => Promise.resolve(undefined) })
    expect(await said(empty.runSandboxed({} as never))).toEqual([
      true,
      "plugin 'my-box' failed in sandbox.runSandboxed: returned undefined, not the task's result",
    ])
    // CONTROL: what works is handed over.
    expect([box.setEnv.has('A'), box.tmpUnderDev()]).toEqual([true, '/dev/x'])
    expect(own(Object.freeze({ tmpUnderDev: () => '/dev/y' })).tmpUnderDev()).toBe('/dev/y')
  })

  it('rides a plugin bug, never its own refusal', () => {
    // From source the running core is 0.0.0, which names no skew.
    expect(
      pluginFailure(plugin, 'discover', new TypeError('x is not a function')).message,
    ).toStartWith("plugin '@acme/vx-skew' failed in discover: x is not a function")
    expect(pluginFailure(plugin, 'discover', new Error('no lockfile')).message).toBe(
      "plugin '@acme/vx-skew' failed in discover: no lockfile",
    )
  })
})
