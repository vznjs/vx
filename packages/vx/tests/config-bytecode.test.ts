// The workspace config's bytecode bundle (workspace/config-bytecode.ts),
// driven through bin.ts as a user's run drives it: a plugin package that
// imports `@vzn/vx` from node_modules, a plugin verb that reports where it
// ran from. The bundle must run what the source runs, and step aside the
// moment the source could run differently.

import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { BIN } from './helpers/vx.js'

const CORE_PKG = path.resolve(import.meta.dir, '..')
const TIMEOUT = 30_000

let root: string
let plugin: string
beforeEach(async () => {
  root = realpathSync(await mkdtemp(path.join(os.tmpdir(), 'vx-config-bytecode-')))
  await mkdir(path.join(root, 'node_modules', '@vzn'), { recursive: true })
  await symlink(CORE_PKG, path.join(root, 'node_modules', '@vzn', 'vx'))
  plugin = path.join(root, 'node_modules', 'vx-probe')
  await mkdir(plugin, { recursive: true })
  await writeFile(
    path.join(plugin, 'package.json'),
    JSON.stringify({ name: 'vx-probe', type: 'module', exports: './index.ts' }),
  )
  await writeProbe("'one'")
  await mkdir(path.join(root, '.vx', 'cache'), { recursive: true })
  await writeFile(
    path.join(root, '.vx', 'workspace.ts'),
    "import probe from 'vx-probe'\nexport default { plugins: [probe()] }\n",
  )
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

async function writeProbe(value: string, extra = ''): Promise<void> {
  await writeFile(
    path.join(plugin, 'index.ts'),
    `import { definePlugin } from '@vzn/vx'\n${extra}\n` +
      `const value: string = ${value}\n` +
      `export default (preset?: string) => definePlugin(import.meta, { commands: { probe: { description: 'probe', run() {\n` +
      `  console.log(JSON.stringify({ value: preset ?? value, dir: import.meta.dir, dirname: __dirname, url: import.meta.url,\n` +
      `    bundled: (new Error().stack ?? '').includes('/compiled/node_modules/workspace-') }))\n  return 0\n` +
      `} } } })\n`,
  )
}

interface Probe {
  value: string
  dir: string
  dirname: string
  url: string
  bundled: boolean
}

function probe(env: Record<string, string | undefined> = process.env): Probe {
  const p = Bun.spawnSync([process.execPath, BIN, 'probe'], {
    cwd: root,
    env,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  expect(p.exitCode, p.stderr.toString()).toBe(0)
  return JSON.parse(p.stdout.toString().trim().split('\n').at(-1)!) as Probe
}

const compiled = (): Promise<string[]> =>
  readdir(path.join(root, '.vx', 'cache', 'compiled', 'node_modules')).catch(() => [])

describe('workspace config bytecode', () => {
  it(
    'the second load runs the bundle, which sees the source file’s own location',
    async () => {
      const first = probe()
      expect(first.bundled).toBe(false)
      expect((await compiled()).some((f) => f.endsWith('.js.jsc'))).toBe(true)
      const second = probe()
      expect(second).toEqual({ ...first, bundled: true })
      expect(second.dir).toBe(plugin)
      expect(second.dirname).toBe(plugin)
      expect(second.url).toBe(`file://${path.join(plugin, 'index.ts')}`)
    },
    TIMEOUT,
  )

  // The bundle lies under node_modules, as a package does: a global it names
  // is the workspace's own all the same.
  it(
    'a config that sets a global the workspace config names is refused from the bundle too',
    async () => {
      await writeFile(
        path.join(root, '.vx', 'workspace.ts'),
        "import probe from 'vx-probe'\nexport default { plugins: [probe('acmeFlag')] }\n",
      )
      await writeFile(
        path.join(root, 'vx.config.mjs'),
        `globalThis[['acme', 'Flag'].join('')] = 1\nexport default { name: 'ws', tasks: {} }\n`,
      )
      const old = path.join(root, '.vx', 'cache', 'compiled', 'workspace-old.js')
      await mkdir(path.dirname(old))
      await writeFile(old, '')
      const lock = (): string => {
        const p = Bun.spawnSync([process.execPath, BIN, 'lock'], { cwd: root, stderr: 'pipe' })
        return `${p.exitCode} ${/changed globalThis\.\w+/.exec(p.stderr.toString())?.[0]}`
      }
      const refused = '1 changed globalThis.acmeFlag'
      expect(lock()).toBe(refused)
      expect(probe()).toMatchObject({ value: 'acmeFlag', bundled: true })
      expect(lock()).toBe(refused)
      // Where an older vx kept its bundle, a check of the whole repo reads it.
      expect(await Bun.file(old).exists()).toBe(false)
    },
    TIMEOUT,
  )

  // A bug in a plugin's hook named the bundle's file and line, which no
  // author wrote, from the second run on.
  it(
    "a hook's TypeError in the bundle names the plugin's file and line",
    async () => {
      await writeFile(
        path.join(plugin, 'index.ts'),
        `import { definePlugin } from '@vzn/vx'\n` +
          `export default () => definePlugin(import.meta, {\n` +
          `  config() { const e: any = process.env; if (e.VX_PROBE_THROW) e.NOPE.x },\n` +
          `  commands: { probe: { description: 'probe', run() { console.log(JSON.stringify({ bundled: (new Error().stack ?? '').includes('/compiled/node_modules/workspace-') })); return 0 } } },\n` +
          `})\n`,
      )
      probe()
      expect(probe()).toEqual({ bundled: true } as unknown as Probe)
      const p = Bun.spawnSync([process.execPath, BIN, 'probe'], {
        cwd: root,
        env: { ...process.env, VX_PROBE_THROW: '1' },
        stderr: 'pipe',
      })
      expect(p.exitCode).toBe(1)
      expect(p.stderr.toString()).toContain(
        "plugin 'vx-probe' failed in config: undefined is not an object",
      )
      expect(p.stderr.toString()).toContain('(at node_modules/vx-probe/index.ts:3)')
    },
    TIMEOUT,
  )

  // A power cut between the rename and the data reaching the disk leaves a
  // bundle of no bytes: it loads, exports nothing, and every later run
  // blamed the user's config for it until the cache was removed.
  it(
    'a bundle that lost its bytes is built again, not blamed on the config',
    async () => {
      probe()
      expect(probe()).toMatchObject({ value: 'one', bundled: true })
      const file = (await compiled()).find((f) => f.endsWith('.js'))!
      await writeFile(path.join(root, '.vx', 'cache', 'compiled', 'node_modules', file), '')
      expect(probe()).toMatchObject({ value: 'one', bundled: false })
      expect(probe()).toMatchObject({ value: 'one', bundled: true })
    },
    TIMEOUT,
  )

  it(
    'an edit to an imported plugin file is run, not the bundle of its old bytes',
    async () => {
      probe()
      expect(probe()).toMatchObject({ value: 'one', bundled: true })
      await writeProbe("'two'")
      expect(probe()).toMatchObject({ value: 'two', bundled: false })
      expect(probe()).toMatchObject({ value: 'two', bundled: true })
    },
    TIMEOUT,
  )

  it(
    'a bare import that now resolves elsewhere loads the source',
    async () => {
      probe()
      expect(probe().bundled).toBe(true)
      const moved = path.join(root, 'vendor', 'vx-probe')
      await mkdir(path.dirname(moved), { recursive: true })
      await Bun.$`cp -R ${plugin} ${moved}`.quiet()
      await writeFile(
        path.join(moved, 'index.ts'),
        (await Bun.file(path.join(plugin, 'index.ts')).text()).replace("'one'", "'vendored'"),
      )
      await rm(plugin, { recursive: true })
      await symlink(moved, plugin)
      expect(probe()).toMatchObject({ value: 'vendored', bundled: false, dir: moved })
    },
    TIMEOUT,
  )

  // Bun's bundler takes a package's `module` entry, its runtime the `main`
  // one: the bundle ran other code than the source, and the import check
  // (the runtime's answer) never matched, so every run built it again.
  it(
    'a package with `main` and `module` entries runs the one the source runs, from the bundle',
    async () => {
      const dual = path.join(root, 'node_modules', 'vx-dual')
      await mkdir(dual, { recursive: true })
      await writeFile(
        path.join(dual, 'package.json'),
        JSON.stringify({ name: 'vx-dual', main: 'main.js', module: 'module.mjs' }),
      )
      await writeFile(path.join(dual, 'main.js'), "exports.which = 'main'\n")
      await writeFile(path.join(dual, 'module.mjs'), "export const which = 'module'\n")
      await writeProbe('which', "import { which } from 'vx-dual'")
      expect(probe()).toMatchObject({ value: 'main', bundled: false })
      expect(probe()).toMatchObject({ value: 'main', bundled: true })
    },
    TIMEOUT,
  )

  // A plugin that loads a package only when a run needs it (the sandbox
  // runtime): bundled, that package was parsed, and its files hashed, on
  // every run. Kept an `import()` by real path, still checked for a move.
  it(
    'a bare `import()` stays lazy in the bundle and follows the package when it moves',
    async () => {
      const lazyAt = async (dir: string, value: string): Promise<void> => {
        await mkdir(dir, { recursive: true })
        await writeFile(
          path.join(dir, 'package.json'),
          JSON.stringify({ name: 'vx-lazy', type: 'module', main: 'index.js' }),
        )
        await writeFile(path.join(dir, 'index.js'), `export const value = '${value}'\n`)
      }
      const lazy = path.join(root, 'node_modules', 'vx-lazy')
      await lazyAt(lazy, 'lazy')
      await writeFile(
        path.join(plugin, 'index.ts'),
        `import { definePlugin } from '@vzn/vx'\n` +
          `export default () => definePlugin(import.meta, { commands: { probe: { description: 'probe', async run() {\n` +
          `  const { value } = await import('vx-lazy')\n` +
          `  console.log(JSON.stringify({ value, bundled: (new Error().stack ?? '').includes('/compiled/node_modules/workspace-') }))\n  return 0\n` +
          `} } } })\n`,
      )
      expect(probe()).toMatchObject({ value: 'lazy', bundled: false })
      expect(probe()).toMatchObject({ value: 'lazy', bundled: true })
      const manifest = (await compiled()).find((f) => f.endsWith('.json'))!
      const inputs = Object.keys(
        (
          await Bun.file(
            path.join(root, '.vx', 'cache', 'compiled', 'node_modules', manifest),
          ).json()
        ).inputs,
      )
      expect(inputs.some((f) => f.includes('vx-lazy'))).toBe(false)
      const moved = path.join(root, 'vendor', 'vx-lazy')
      await lazyAt(moved, 'moved')
      await rm(lazy, { recursive: true })
      await symlink(moved, lazy)
      expect(probe()).toMatchObject({ value: 'moved', bundled: false })
      expect(probe()).toMatchObject({ value: 'moved', bundled: true })
    },
    TIMEOUT,
  )

  // Imported statically and with `import()`, a package bundled once and
  // loaded again would run as two copies; it is left out of the bundle.
  it(
    'a package imported both statically and with `import()` keeps one copy',
    async () => {
      const shared = path.join(root, 'node_modules', 'vx-shared')
      await mkdir(shared, { recursive: true })
      await writeFile(
        path.join(shared, 'package.json'),
        JSON.stringify({ name: 'vx-shared', type: 'module', main: 'index.js' }),
      )
      await writeFile(path.join(shared, 'index.js'), 'export const seen = new Set()\n')
      await writeFile(
        path.join(plugin, 'index.ts'),
        `import { definePlugin } from '@vzn/vx'\n` +
          `import { seen } from 'vx-shared'\n` +
          `export default () => definePlugin(import.meta, { commands: { probe: { description: 'probe', async run() {\n` +
          `  ;(await import('vx-shared')).seen.add(1)\n` +
          `  console.log(JSON.stringify({ value: seen.size, bundled: (new Error().stack ?? '').includes('/compiled/node_modules/workspace-') }))\n  return 0\n` +
          `} } } })\n`,
      )
      expect(probe()).toMatchObject({ value: 1, bundled: false })
      expect(probe()).toMatchObject({ value: 1, bundled: true })
    },
    TIMEOUT,
  )

  // The lazy package loads the shared one from node_modules itself: only the
  // file `import()` names was looked at, so it got a second copy.
  for (const [how, load] of [
    ['`import()`', `await import('vx-lazy')`],
    ['a `createRequire` function', `createRequire(import.meta.url)('vx-lazy')`],
  ])
    it(
      `a package shared with one loaded by ${how} keeps one copy`,
      async () => {
        for (const [name, source] of [
          ['vx-shared', 'export const seen = new Set()\n'],
          ['vx-lazy', `import { seen } from 'vx-shared'\nexport const add = () => seen.add(1)\n`],
        ]) {
          const dir = path.join(root, 'node_modules', name!)
          await mkdir(dir, { recursive: true })
          await writeFile(
            path.join(dir, 'package.json'),
            JSON.stringify({ name, type: 'module', main: 'index.js' }),
          )
          await writeFile(path.join(dir, 'index.js'), source!)
        }
        await writeFile(
          path.join(plugin, 'index.ts'),
          `import { createRequire } from 'node:module'\nimport { definePlugin } from '@vzn/vx'\n` +
            `import { seen } from 'vx-shared'\nvoid createRequire\n` +
            `export default () => definePlugin(import.meta, { commands: { probe: { description: 'probe', async run() {\n` +
            `  ;(${load}).add()\n` +
            `  console.log(JSON.stringify({ value: seen.size }))\n  return 0\n` +
            `} } } })\n`,
        )
        for (let run = 0; run < 3; run++) expect(probe()).toMatchObject({ value: 1 })
      },
      TIMEOUT,
    )

  // Three ordinary kinds of package ran differently from the bundle: the
  // plugin passed `vx lock` and the first run, then every run failed.
  for (const [kind, files, body] of [
    [
      'a CommonJS default export',
      { 'index.js': `exports.__esModule = true\nexports.default = () => 'ran'\n` },
      `import dep from 'dep'\nconst got = () => dep()\n`,
    ],
    [
      'an optional package that is not installed',
      {
        'index.js': `module.exports = () => {\n  try { require('not-there') } catch (e) { return e.code === 'MODULE_NOT_FOUND' ? 'ran' : 'no code' }\n}\n`,
      },
      `import dep from 'dep'\nconst got = () => dep()\n`,
    ],
    [
      'a file imported for its side effect under `sideEffects: false`',
      {
        'index.mjs': `import './register.mjs'\nexport const get = () => globalThis.registered\n`,
        'register.mjs': `globalThis.registered = 'ran'\n`,
      },
      `import { get as got } from 'dep'\n`,
    ],
  ] as const)
    it(
      `${kind} runs the same on every run`,
      async () => {
        await writeFile(path.join(root, 'package.json'), '{"name":"root","type":"module"}')
        const dep = path.join(root, 'node_modules', 'dep')
        await mkdir(dep, { recursive: true })
        for (const [name, text] of Object.entries(files))
          await writeFile(path.join(dep, name), text)
        await writeFile(
          path.join(dep, 'package.json'),
          JSON.stringify({ name: 'dep', main: Object.keys(files)[0], sideEffects: false }),
        )
        await writeFile(
          path.join(root, '.vx', 'workspace.ts'),
          `import { definePlugin } from '@vzn/vx'\n${body}` +
            `export default { plugins: [definePlugin(import.meta, { commands: { probe: { description: 'probe', run() {\n` +
            `  console.log(JSON.stringify({ value: got() }))\n  return 0\n} } } })] }\n`,
        )
        for (let run = 0; run < 3; run++) expect(probe()).toMatchObject({ value: 'ran' })
      },
      TIMEOUT,
    )

  // The source load is Bun resolving each specifier anew: a file added where
  // it now looks first is what runs, though every bundled file is unchanged.
  for (const [spec, bundled, added] of [
    ['./preset', 'preset.js', 'preset.ts'],
    ['./preset.js', 'preset.ts', 'preset.js'],
    ['./preset', 'preset/index.js', 'preset/index.ts'],
  ] as const) {
    it(
      `a relative '${spec}' that now resolves to ${added}, not ${bundled}, loads the source`,
      async () => {
        await mkdir(path.dirname(path.join(root, '.vx', bundled)), { recursive: true })
        await writeFile(path.join(root, '.vx', bundled), "export default 'old'\n")
        await writeFile(
          path.join(root, '.vx', 'workspace.ts'),
          `import probe from 'vx-probe'\nimport preset from '${spec}'\nexport default { plugins: [probe(preset)] }\n`,
        )
        probe()
        expect(probe()).toMatchObject({ value: 'old', bundled: true })
        await writeFile(path.join(root, '.vx', added), "export default 'new'\n")
        expect(probe()).toMatchObject({ value: 'new', bundled: false })
        expect(probe()).toMatchObject({ value: 'new', bundled: true })
      },
      TIMEOUT,
    )
  }

  for (const [what, extra] of [
    ['top-level await', 'await Promise.resolve()'],
    ['a computed require', "const spec = './x.js'; if (Date.now() < 0) require(spec)"],
    ['an import.meta field beyond its location', 'if (import.meta.env === undefined) throw 0'],
  ] as const) {
    it(
      `${what} is never bundled`,
      async () => {
        await writeProbe("'one'", extra)
        probe()
        expect(probe().bundled).toBe(false)
        expect((await compiled()).some((f) => f.endsWith('.js'))).toBe(false)
      },
      TIMEOUT,
    )
  }

  // Bun.build inlines `process.env.NODE_ENV` by default, and the bundle's
  // name folds no env: it froze the building run's value.
  it(
    'the bundle reads NODE_ENV at run time, as the source does',
    async () => {
      await writeFile(
        path.join(root, '.vx', 'workspace.ts'),
        "import probe from 'vx-probe'\nexport default { plugins: [probe(String(process.env.NODE_ENV))] }\n",
      )
      const { NODE_ENV: _, ...unset } = process.env
      expect(probe(unset)).toMatchObject({ value: 'undefined', bundled: false })
      expect(probe(unset)).toMatchObject({ value: 'undefined', bundled: true })
      expect(probe({ ...unset, NODE_ENV: 'production' })).toMatchObject({
        value: 'production',
        bundled: true,
      })
    },
    TIMEOUT,
  )

  // Each answers another way in a bundle built as a browser's or an import's.
  const LOOKS: Array<[string, Record<string, string>, string, string]> = [
    ['process.browser', {}, "process.browser ? 'browser' : 'node'", 'node'],
    [
      'the `require` build of a package a CommonJS one loads',
      {
        'dual/package.json': JSON.stringify({
          name: 'dual',
          exports: { import: './esm.mjs', require: './cjs.cjs' },
        }),
        'dual/esm.mjs': "export default 'import'\n",
        'dual/cjs.cjs': "module.exports = 'require'\n",
        'user/package.json': JSON.stringify({ name: 'user', main: 'index.js' }),
        'user/index.js': "const d = require('dual')\nmodule.exports = d.default ?? d\n",
      },
      'user',
      'require',
    ],
    [
      'a file loaded through a renamed `require`',
      {
        'user/package.json': JSON.stringify({ name: 'user', main: 'index.js' }),
        'user/index.js':
          "let v = 'none'\ntry { const load = require; v = load('./lang/' + 'fr.js') } catch {}\nmodule.exports = v\n",
        'user/lang/fr.js': "module.exports = 'fr'\n",
      },
      'user',
      'fr',
    ],
  ]
  for (const [what, files, value, want] of LOOKS)
    it(
      `every run sees ${what}`,
      async () => {
        for (const [name, text] of Object.entries(files))
          await Bun.write(path.join(root, 'node_modules', name), text)
        await writeProbe(value, value === 'user' ? "import user from 'user'" : '')
        expect([probe().value, probe().value, probe().value]).toEqual([want, want, want])
      },
      TIMEOUT,
    )

  it(
    'a linked config retargeted at the same bytes loads the new target, not the old bundle',
    async () => {
      for (const v of ['A', 'B']) {
        await mkdir(path.join(root, `cfg${v}`))
        await writeFile(
          path.join(root, `cfg${v}`, 'workspace.ts'),
          "import probe from 'vx-probe'\nimport v from './helper'\nexport default { plugins: [probe(v)] }\n",
        )
        await writeFile(path.join(root, `cfg${v}`, 'helper.ts'), `export default '${v}'\n`)
      }
      const link = path.join(root, '.vx', 'workspace.ts')
      await rm(link)
      await symlink('../cfgA/workspace.ts', link)
      probe()
      expect(probe()).toMatchObject({ value: 'A', bundled: true })
      await rm(link)
      await symlink('../cfgB/workspace.ts', link)
      expect(probe()).toMatchObject({ value: 'B', bundled: false })
      expect(probe()).toMatchObject({ value: 'B', bundled: true })
    },
    TIMEOUT,
  )

  it(
    'a bundle that no longer loads is built again',
    async () => {
      probe()
      expect(probe().bundled).toBe(true)
      const js = (await compiled()).find((f) => f.endsWith('.js'))!
      await Bun.$`truncate -s 200 ${path.join(root, '.vx', 'cache', 'compiled', 'node_modules', js)}`.quiet()
      expect(probe()).toMatchObject({ value: 'one', bundled: false })
      expect(probe()).toMatchObject({ value: 'one', bundled: true })
    },
    TIMEOUT,
  )

  it(
    'a fresh workspace with no cache yet gets no bundle',
    async () => {
      await rm(path.join(root, '.vx', 'cache'), { recursive: true })
      probe()
      expect(probe().bundled).toBe(false)
      expect(await compiled()).toEqual([])
    },
    TIMEOUT,
  )

  it(
    'runs strict code in the bundle too, and a package that is not strict as it was',
    async () => {
      // The bundle was loose code: a forgotten `let` failed one run and no other.
      const loose = path.join(root, 'node_modules', 'vx-loose')
      await mkdir(loose, { recursive: true })
      await writeFile(path.join(loose, 'package.json'), JSON.stringify({ name: 'vx-loose' }))
      await writeFile(
        path.join(loose, 'index.js'),
        'exports.set = () => { undeclaredByLoose = 5; return undeclaredByLoose }\n',
      )
      await writeProbe(
        '`${undeclared()} ${loose.set()} ${(function (this: unknown) { return this === undefined })()}`',
        "import loose from 'vx-loose'\n" +
          'const undeclared = () => { try { forgotten = 1; return "set" } catch (e) { return (e as Error).name } }',
      )
      const said = 'ReferenceError 5 true'
      expect(probe()).toMatchObject({ value: said, bundled: false })
      expect(probe()).toMatchObject({ value: said, bundled: true })
    },
    TIMEOUT,
  )

  it(
    'loads a package that is not strict from source where a path names its file',
    async () => {
      const loose = path.join(root, 'node_modules', 'vx-loose')
      await mkdir(loose, { recursive: true })
      await writeFile(path.join(loose, 'package.json'), JSON.stringify({ name: 'vx-loose' }))
      await writeFile(
        path.join(loose, 'index.js'),
        // Many comments: finding no directive after them took seconds.
        `${'/* a */\n'.repeat(40)}exports.set = () => { undeclaredByLoose = 5; return undeclaredByLoose }\n`,
      )
      await writeProbe('String(loose.set())', "import loose from '../vx-loose/index.js'")
      for (let i = 0; i < 3; i++) expect(probe()).toMatchObject({ value: '5', bundled: false })
    },
    TIMEOUT,
  )

  it(
    'a run that makes .vx/cache leaves the bundle, and a reading verb makes neither',
    async () => {
      // A cold run (no .vx/cache yet) built nothing, so the run after it
      // built the bundle inside its `workspace config` stage (~30 ms).
      await rm(path.join(root, '.vx', 'cache'), { recursive: true })
      await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'ws' }))
      await writeFile(
        path.join(root, 'vx.config.mjs'),
        "export default { name: 'ws', tasks: { hi: { exec: { command: 'true' } } } }\n",
      )
      const vx = (...args: string[]): void => {
        const p = Bun.spawnSync([process.execPath, BIN, ...args], { cwd: root, stderr: 'pipe' })
        expect(p.exitCode, p.stderr.toString()).toBe(0)
      }
      expect(Bun.spawnSync(['git', 'init', '-q'], { cwd: root }).exitCode).toBe(0)
      probe()
      expect(await compiled()).toEqual([])
      vx('lock')
      vx('run', 'hi')
      expect((await compiled()).some((f) => f.endsWith('.js.jsc'))).toBe(true)
      expect((await compiled()).filter((f) => f.startsWith('.tmp-'))).toEqual([])
      expect(probe().bundled).toBe(true)
    },
    TIMEOUT,
  )

  it(
    'a run that makes .vx/cache builds the bundle while its tasks run, not after it answers',
    async () => {
      // After the answer, a cold 8,002-task run's exit waited ~33 ms for it.
      await rm(path.join(root, '.vx', 'cache'), { recursive: true })
      await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'ws' }))
      const wait =
        'for i in $(seq 200); do ls .vx/cache/compiled/node_modules/*.jsc >/dev/null 2>&1 && exit 0; sleep 0.05; done; exit 1'
      await writeFile(
        path.join(root, 'vx.config.mjs'),
        `export default { name: 'ws', tasks: { hi: { exec: { command: ${JSON.stringify(wait)} } } } }\n`,
      )
      expect(Bun.spawnSync(['git', 'init', '-q'], { cwd: root }).exitCode).toBe(0)
      const vx = (...args: string[]) =>
        Bun.spawnSync([process.execPath, BIN, ...args], { cwd: root, stderr: 'pipe' })
      expect(vx('lock').exitCode).toBe(0)
      await rm(path.join(root, '.vx', 'cache'), { recursive: true, force: true })
      const p = vx('run', 'hi')
      expect(p.exitCode, p.stderr.toString()).toBe(0)
    },
    TIMEOUT,
  )

  it(
    'the bundle stays out of git under a cache dir elsewhere and no .vx/.gitignore',
    async () => {
      const cacheDir = realpathSync(await mkdtemp(path.join(os.tmpdir(), 'vx-bytecode-cache-')))
      try {
        await writeFile(path.join(root, '.gitignore'), 'node_modules\n')
        await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'ws' }))
        await writeFile(
          path.join(root, 'vx.config.mjs'),
          "export default { name: 'ws', tasks: { hi: { exec: { command: 'true' } } } }\n",
        )
        const env = { ...process.env, VX_CACHE_DIR: cacheDir }
        const vx = (...args: string[]): void => {
          const p = Bun.spawnSync([process.execPath, BIN, ...args], {
            cwd: root,
            env,
            stderr: 'pipe',
          })
          expect(p.exitCode, p.stderr.toString()).toBe(0)
        }
        expect(Bun.spawnSync(['git', 'init', '-q'], { cwd: root }).exitCode).toBe(0)
        vx('lock')
        vx('run', 'hi')
        vx('run', 'hi')
        expect((await compiled()).some((f) => f.endsWith('.json'))).toBe(true)
        const status = Bun.spawnSync(['git', 'status', '--porcelain', '-uall'], { cwd: root })
        const lines = status.stdout.toString().split('\n')
        expect(lines.filter((l) => l.includes('.vx/cache/compiled'))).toEqual([])
      } finally {
        await rm(cacheDir, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )
})
