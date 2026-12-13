// docs/schema.md publishes a table of validation errors: the exact symptom a
// user sees, and what causes it. Nothing pinned that the loader still emits
// those strings, so the table could drift silently — and a docs table that
// lies is worse than no table, because a user greps it for the message they
// just got and concludes vx did something else.
//
// This has been a recurring class here: `docs/cli.md` promised `=` flag forms
// the parser rejected, and `docs/caching.md` claimed a hashing property that
// had become false. Both were found by reading, not by a test.
//
// The guard is driven BY THE TABLE: it parses the rows out of the markdown and
// requires every one to have a case below that provokes it. So a new row
// cannot land unpinned, and a removed row fails until its case goes too.

import { afterAll, describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import path from 'node:path'
import { ESSENTIAL_ENV } from '../src/util/essential-env.js'
import {
  loadProjectConfig,
  loadWorkspaceConfig,
  validateProjectConfig,
} from '../src/workspace/project-loader.js'
import { PLUGIN_IMPORT, pluginSource } from './helpers/plugin.js'

const CONFIG_PATH = '/ws/pkg/vx.config.ts'

/** Run the real validator and return the message, or null if it accepted. */
function validated(config: unknown): string | null {
  try {
    validateProjectConfig(config as never, CONFIG_PATH)
    return null
  } catch (err) {
    return (err as Error).message
  }
}

const ok = { exec: { command: 'x' } }

/**
 * The table renders each message inside a markdown code span, so the backticks
 * the real messages put around identifiers (`cache`, `exec`, `dependsOn`) are
 * dropped rather than escaped with the doubled-delimiter form. Compare with
 * them stripped: what drifts is the wording, not the punctuation.
 */
function normalize(s: string): string {
  return s.replaceAll('`', '')
}

/** Every scratch directory a provoker made, removed after the file (378 of them in /tmp after one day's gates, 2026-09-16). */
const scratch: string[] = []
function scratchDir(): string {
  const dir = path.join(process.env['TMPDIR'] ?? '/tmp', `vx-drift-${Bun.randomUUIDv7()}`)
  scratch.push(dir)
  return dir
}
afterAll(async () => {
  await Promise.all(scratch.map((d) => rm(d, { recursive: true, force: true })))
})

/** [row as printed in docs/schema.md, something that provokes it] */
const CASES: Array<[string, () => string | null | Promise<string | null>]> = [
  [
    'did not export a default object',
    // Raised by the loader, not the validator — a config file whose default
    // export is not an object never reaches validation at all.
    async () => {
      const dir = scratchDir()
      const file = path.join(dir, 'vx.config.ts')
      await Bun.write(file, 'export default 42\n')
      try {
        await loadProjectConfig(file)
        return null
      } catch (err) {
        return (err as Error).message
      }
    },
  ],
  [
    "cannot find '<name>' — no node_modules above the config provides it; install the workspace's dependencies first",
    // Raised by the loader before the evaluation (item 239): the scratch
    // directory has no node_modules anywhere above it, the shape Bun would
    // otherwise auto-install from the registry.
    async () => {
      const dir = scratchDir()
      const file = path.join(dir, 'vx.config.ts')
      await Bun.write(
        file,
        "import { preset } from 'nope-pkg'\nexport default { tasks: {}, ...preset }\n",
      )
      try {
        await loadProjectConfig(file)
        return null
      } catch (err) {
        return (err as Error).message
      }
    },
  ],
  [
    "<file> imports '<name>', which no node_modules above it provides; install the workspace's dependencies first",
    // The same import one relative hop away, in a preset.
    async () => {
      const dir = scratchDir()
      await Bun.write(path.join(dir, 'preset.ts'), "export { preset } from 'nope-pkg'\n")
      const file = path.join(dir, 'vx.config.ts')
      await Bun.write(
        file,
        "import { preset } from './preset.ts'\nexport default { tasks: {}, ...preset }\n",
      )
      try {
        await loadProjectConfig(file)
        return null
      } catch (err) {
        return (err as Error).message
      }
    },
  ],
  ['tasks must be an object keyed by task name', () => validated({ tasks: [ok] })],
  [
    "cannot find '<name>' — Yarn Plug'n'Play installed the workspace's dependencies into .pnp.cjs, which Bun does not read; set <remedy>",
    // The same import with a `.pnp.cjs` above the config (D-109).
    async () => {
      const dir = scratchDir()
      await Bun.write(path.join(dir, '.pnp.cjs'), '')
      const file = path.join(dir, 'vx.config.ts')
      await Bun.write(
        file,
        "import { preset } from 'nope-pkg'\nexport default { tasks: {}, ...preset }\n",
      )
      try {
        await loadProjectConfig(file)
        return null
      } catch (err) {
        return (err as Error).message
      }
    },
  ],
  [
    '<message> — its path holds a question mark, under which Bun cannot resolve every import; move the workspace to a path without one',
    // A `../` import from a folder whose path holds `?`.
    async () => {
      const dir = path.join(scratchDir(), 'w?x')
      await Bun.write(path.join(dir, 'shared.ts'), 'export const tasks = {}\n')
      const file = path.join(dir, 'pkg', 'vx.config.ts')
      await Bun.write(file, "import { tasks } from '../shared.ts'\nexport default { tasks }\n")
      try {
        await loadProjectConfig(file)
        return null
      } catch (err) {
        return (err as Error).message
      }
    },
  ],
  [
    '<path> is <what> — a config must be JSON data, because the cache key is built from its JSON',
    () => validated({ tasks: { b: { ...ok, description: () => 'b' } } }),
  ],
  ['<level> has unknown field "<key>"', () => validated({ tasks: { b: { ...ok, caches: {} } } })],
  [
    '<level> must be an object (fields: <fields>), not an array',
    () =>
      validated({
        tasks: { b: { ...ok, inputs: { files: [] }, outputs: ['dist/**'], cache: true } },
      }),
  ],
  ['tasks.<name> must be an object', () => validated({ tasks: { b: 'not-an-object' } })],
  ['exec must be an object with a command string', () => validated({ tasks: { b: { exec: 1 } } })],
  [
    'exec.command must be a non-empty string',
    () => validated({ tasks: { b: { exec: { command: '' } } } }),
  ],
  [
    'exec.command holds a NUL, which no command line can carry',
    () => validated({ tasks: { b: { exec: { command: 'echo a\0b' } } } }),
  ],
  [
    'exec.persistent must be an object (or omitted)',
    () => validated({ tasks: { b: { exec: { command: 'x', persistent: 'yes' } } } }),
  ],
  [
    'exec.persistent.readyWhen must be a string regex',
    () => validated({ tasks: { b: { exec: { command: 'x', persistent: { readyWhen: 42 } } } } }),
  ],
  [
    'exec.persistent.readyWhen is blank, which matches any line: omit it to be ready on spawn',
    () => validated({ tasks: { b: { exec: { command: 'x', persistent: { readyWhen: ' ' } } } } }),
  ],
  [
    'exec.persistent.readyWhen "/Local/i" is a regex literal written as a string, so it waits for the slashes and flags in the line — write the pattern alone: "Local"',
    () =>
      validated({
        tasks: { b: { exec: { command: 'x', persistent: { readyWhen: '/Local/i' } } } },
      }),
  ],
  [
    'exec.persistent.readyWhen is not a valid regex (<error>)',
    () => validated({ tasks: { b: { exec: { command: 'x', persistent: { readyWhen: '(' } } } } }),
  ],
  [
    'outputs is not allowed on a persistent task',
    () =>
      validated({
        tasks: { b: { exec: { command: 'x', persistent: {} }, outputs: { files: ['o'] } } },
      }),
  ],
  [
    'cache is not allowed on a persistent task',
    () =>
      validated({
        tasks: {
          b: {
            exec: { command: 'x', persistent: {} },
            inputs: { files: [] },
            outputs: { files: [] },
            cache: true,
          },
        },
      }),
  ],
  [
    'exec.interactive must be a boolean (or omitted)',
    () => validated({ tasks: { b: { exec: { command: 'x', interactive: 'yes' } } } }),
  ],
  [
    'cache is not allowed on an interactive task',
    () =>
      validated({
        tasks: {
          b: {
            exec: { command: 'x', interactive: true },
            inputs: { files: [] },
            outputs: { files: [] },
            cache: true,
          },
        },
      }),
  ],
  [
    'sandbox is not allowed on a persistent task',
    () => validated({ tasks: { b: { exec: { command: 'x', persistent: {}, sandbox: {} } } } }),
  ],
  [
    'sandbox is not allowed on an interactive task',
    () => validated({ tasks: { b: { exec: { command: 'x', interactive: true, sandbox: {} } } } }),
  ],
  [
    'persistent.readyWhen is not allowed on an interactive task',
    () =>
      validated({
        tasks: {
          b: { exec: { command: 'x', interactive: true, persistent: { readyWhen: 'up' } } },
        },
      }),
  ],
  [
    'a task with no exec must declare dependsOn (a group) or inputs (a no-op task, a key its dependants fold)',
    () => validated({ tasks: { b: {} } }),
  ],
  [
    'a task with no exec needs non-empty inputs — add exec, or drop inputs to make it a group',
    () => validated({ tasks: { b: { inputs: { files: [] } } } }),
  ],
  [
    '<list>: "<pattern>" matches every variable',
    () => validated({ tasks: { b: { ...ok, inputs: { files: [], env: ['*'] } } } }),
  ],
  [
    '<list>: "<pattern>" holds a character no variable name has',
    () => validated({ tasks: { b: { ...ok, inputs: { files: [], env: ['A-*'] } } } }),
  ],
  [
    '<list>: "<pattern>" starts with a digit, as no variable name does',
    () => validated({ tasks: { b: { ...ok, inputs: { files: [], env: ['1A*'] } } } }),
  ],
  [
    '<list>: "<name>" — * is the only wildcard in env names',
    () => validated({ tasks: { b: { ...ok, inputs: { files: [], env: ['A?'] } } } }),
  ],
  [
    '<list> lists "<name>" twice',
    () => validated({ tasks: { b: { ...ok, inputs: { files: [], env: ['A', 'A'] } } } }),
  ],
  [
    'cache needs exec — a task with no command produces nothing to cache',
    () =>
      validated({
        tasks: {
          b: {
            dependsOn: ['o'],
            inputs: { files: ['src/**'] },
            outputs: { files: [] },
            cache: true,
          },
        },
      }),
  ],
  [
    'dependsOn must be an array of strings',
    () => validated({ tasks: { b: { ...ok, dependsOn: [1] } } }),
  ],
  [
    'inputs must be an object',
    () =>
      validated({ tasks: { b: { ...ok, inputs: 'src/**', outputs: { files: [] }, cache: true } } }),
  ],
  ['inputs needs files', () => validated({ tasks: { b: { ...ok, inputs: { env: ['CI'] } } } })],
  [
    "cache needs inputs — the key is the task's inputs",
    () => validated({ tasks: { b: { ...ok, outputs: { files: [] }, cache: true } } }),
  ],
  [
    'inputs.external must be an array of dependency names',
    () =>
      validated({
        tasks: {
          b: { ...ok, inputs: { files: [], external: 'x' }, outputs: { files: [] }, cache: true },
        },
      }),
  ],
  [
    'inputs.external: "<entry>" is no dependency name',
    () =>
      validated({
        tasks: {
          b: {
            ...ok,
            inputs: { files: [], external: ['../x'] },
            outputs: { files: [] },
            cache: true,
          },
        },
      }),
  ],
  [
    'inputs.external: "<entry>" comes first, so it takes back nothing',
    () =>
      validated({
        tasks: {
          b: {
            ...ok,
            inputs: { files: [], external: ['!x'] },
            outputs: { files: [] },
            cache: true,
          },
        },
      }),
  ],
  [
    'inputs.files must be an array',
    () =>
      validated({
        tasks: { b: { ...ok, inputs: { files: 'src/**' }, outputs: { files: [] }, cache: true } },
      }),
  ],
  [
    'inputs.runtime must be an array of non-empty shell command strings with no NUL',
    () =>
      validated({
        tasks: {
          b: { ...ok, inputs: { files: [], runtime: [''] }, outputs: { files: [] }, cache: true },
        },
      }),
  ],
  [
    'inputs.workspaceRuntime must be an array of non-empty shell command strings with no NUL',
    () =>
      validated({
        tasks: {
          b: {
            ...ok,
            inputs: { files: [], workspaceRuntime: [42] },
            outputs: { files: [] },
            cache: true,
          },
        },
      }),
  ],
  [
    'inputs.tasks must be an array of non-empty strings',
    () =>
      validated({
        tasks: {
          b: { ...ok, inputs: { files: [], tasks: '^build' }, outputs: { files: [] }, cache: true },
        },
      }),
  ],
  [
    // An exact filter entry no dependsOn names would fold nothing and decouple
    // the task silently — refused at load, naming the entry and the edges.
    'inputs.tasks: "<name>" names no task in <task>.dependsOn',
    () =>
      validated({
        tasks: {
          b: {
            ...ok,
            dependsOn: ['build'],
            inputs: { files: [], tasks: ['buidl'] },
            outputs: { files: [] },
            cache: true,
          },
        },
      }),
  ],
  [
    // The selection starts empty and `!` only subtracts: no upstream folded.
    'inputs.tasks: every entry is a negation, which selects NOTHING',
    () =>
      validated({
        tasks: {
          b: {
            ...ok,
            dependsOn: ['build'],
            inputs: { files: [], tasks: ['!build'] },
            outputs: { files: [] },
            cache: true,
          },
        },
      }),
  ],
  [
    // A malformed entry failed the task at hash time, after its upstream ran.
    'invalid inputs.tasks "<entry>": <reason>',
    () =>
      validated({
        tasks: {
          b: {
            ...ok,
            dependsOn: ['build'],
            inputs: { files: [], tasks: ['^'] },
            outputs: { files: [] },
            cache: true,
          },
        },
      }),
  ],
  [
    'outputs must be an object',
    () =>
      validated({ tasks: { b: { ...ok, inputs: { files: [] }, outputs: 'dist', cache: true } } }),
  ],
  [
    'cache must be true or false',
    () => validated({ tasks: { b: { ...ok, inputs: { files: [] }, cache: {} } } }),
  ],
  [
    'cache needs outputs — what the task produces, outputs: { files: [...] } ([] for none)',
    () => validated({ tasks: { b: { ...ok, inputs: { files: [] }, cache: true } } }),
  ],
  [
    'outputs needs exec — a task with no command writes nothing',
    () => validated({ tasks: { b: { dependsOn: ['a'], outputs: { files: [] } } } }),
  ],
  ['outputs needs files', () => validated({ tasks: { b: { ...ok, outputs: { clean: false } } } })],
  [
    'inputs.stability needs exec — a task with no command runs nothing that could write its inputs',
    () =>
      validated({
        tasks: { b: { inputs: { files: ['src/**'], stability: { strategy: 'mutable' } } } },
      }),
  ],
  [
    'inputs.stability must be an object',
    () =>
      validated({
        tasks: {
          b: {
            ...ok,
            inputs: { files: [], stability: 'mutable' },
            outputs: { files: [] },
            cache: true,
          },
        },
      }),
  ],
  [
    "inputs.stability.strategy must be 'immutable', 'mutable' or 'unchecked'",
    () =>
      validated({
        tasks: {
          b: {
            ...ok,
            inputs: { files: [], stability: { strategy: 'content' } },
            outputs: { files: [] },
            cache: true,
          },
        },
      }),
  ],
  [
    "inputs.stability.severity must be 'warn' or 'error'",
    () =>
      validated({
        tasks: {
          b: {
            ...ok,
            inputs: { files: [], stability: { severity: 'fail' } },
            outputs: { files: [] },
            cache: true,
          },
        },
      }),
  ],
  [
    'outputs.files must be an array',
    () =>
      validated({
        tasks: { b: { ...ok, inputs: { files: [] }, outputs: { files: {} }, cache: true } },
      }),
  ],
  [
    // Both refusals below turn a config that silently selected NOTHING into a
    // loud error, so the message is what a user greps when their build starts
    // failing at load time.
    'inputs.files: every entry is a negation, which selects NOTHING',
    () =>
      validated({
        tasks: {
          b: { ...ok, inputs: { files: ['!**/*.spec.ts'] }, outputs: { files: [] }, cache: true },
        },
      }),
  ],
  [
    // Not a "selects nothing" case like its neighbours — the INVERSE. Past
    // 2^31-1 ms `setTimeout` fires at 1 ms instead of never, so the task is
    // killed as it spawns. Documented because the symptom (`failed` in a few
    // ms) looks nothing like the cause (a timeout that reads as "no limit").
    'exec.timeout of <value> exceeds the maximum timer delay',
    () =>
      validated({
        tasks: { b: { exec: { command: 'x', timeout: '9999999999999ms' } } },
      }),
  ],
  [
    // The third of the trio, and the one whose symptom is least guessable: the
    // other two select nothing, this one selects the INVERSE. A user greps this
    // string because their build started failing at load time on a config that
    // "worked" — the message has to be findable verbatim in the docs.
    "inputs.files: '!!' is not a double negation",
    () =>
      validated({
        tasks: {
          b: {
            ...ok,
            inputs: { files: ['**/*', '!!vendor/**'] },
            outputs: { files: [] },
            cache: true,
          },
        },
      }),
  ],
  [
    'outputs.files: "<glob>" covers the project\'s own <file>',
    () =>
      validated({
        tasks: { b: { ...ok, inputs: { files: [] }, outputs: { files: ['**'] }, cache: true } },
      }),
  ],
  [
    'outputs.files: "<glob>" is under workspace-outputs/',
    () =>
      validated({
        tasks: {
          b: {
            ...ok,
            inputs: { files: [] },
            outputs: { files: ['workspace-outputs/**'] },
            cache: true,
          },
        },
      }),
  ],
  [
    'inputs.files: "<file>" is taken back by "!<glob>"',
    () =>
      validated({
        tasks: {
          b: {
            ...ok,
            inputs: { files: ['src/**', '!src/gen/**', 'src/gen/keep.ts'] },
            outputs: { files: [] },
            cache: true,
          },
        },
      }),
  ],
  [
    'outputs.files: every entry is a negation, which selects NOTHING',
    () =>
      validated({
        tasks: {
          b: { ...ok, inputs: { files: [] }, outputs: { files: ['!dist/x'] }, cache: true },
        },
      }),
  ],
  [
    'outputs.files: "<file>" is taken back by "!<glob>"',
    () =>
      validated({
        tasks: {
          b: {
            ...ok,
            inputs: { files: [] },
            outputs: { files: ['out/f', '!out/**'] },
            cache: true,
          },
        },
      }),
  ],
  ['description must be a string', () => validated({ tasks: { b: { ...ok, description: 42 } } })],
  [
    'tag "<tag>" <why> — --filter tag:<name> could not name it',
    () => validated({ tags: ['v1...'], tasks: {} }),
  ],
]

/**
 * The Symptom column of the FIRST table at or after `anchor`. Each table gets
 * its own anchor rather than one scan to EOF, so a row can never be counted
 * against the wrong surface.
 */
async function documentedRows(anchor: string): Promise<string[]> {
  const doc = await Bun.file(new URL('../docs/schema.md', import.meta.url)).text()
  const at = doc.indexOf(anchor)
  expect(at).toBeGreaterThan(-1)
  const rows: string[] = []
  for (const line of doc.slice(at).split('\n')) {
    if (line.startsWith('| `')) {
      rows.push(normalize(line.slice(1, line.indexOf('|', 1)).trim()))
      continue
    }
    // Past the header/separator, the first non-row line ends the table.
    if (rows.length > 0) break
  }
  return rows
}

/** Write `files` into a fresh temp dir and return its path. */
async function tempRoot(files: Record<string, string>): Promise<string> {
  const dir = scratchDir()
  for (const [rel, content] of Object.entries(files)) await Bun.write(path.join(dir, rel), content)
  return dir
}

/** Run `fn` against a temp workspace and return the message, or null. */
async function failure(
  files: Record<string, string>,
  fn: (root: string) => Promise<unknown>,
): Promise<string | null> {
  try {
    await fn(await tempRoot(files))
    return null
  } catch (err) {
    return (err as Error).message
  }
}

/** A `.vx/workspace.ts` exporting `body`, loaded through the real loader. */
function workspaceConfig(body: string): () => Promise<string | null> {
  return () =>
    failure({ '.vx/workspace.ts': `${PLUGIN_IMPORT}export default ${body}\n` }, loadWorkspaceConfig)
}

/** A plugin entry as fixture source: `definePlugin` over a package named `name`. */
function plugin(name: string, hooks: string): string {
  return pluginSource(name, hooks)
}

const WORKSPACE_CASES: Array<[string, () => Promise<string | null>]> = [
  ['<file> has unknown field "<key>"', workspaceConfig('{ plugin: [] }')],
  [
    "plugin '<name>' declares command '<verb>', a core verb — core verbs cannot be shadowed",
    workspaceConfig(
      `{ plugins: [${plugin('p', '{ commands: { show: { description: "d", run() { return 0 } } } }')}] }`,
    ),
  ],
  [
    "plugin '<name>' declares command '<verb>', which is not a word — a verb is a letter or digit, then letters, digits, ':', '.', '_' or '-'",
    workspaceConfig(
      `{ plugins: [${plugin('p', '{ commands: { "--version": { description: "d", run() { return 0 } } } }')}] }`,
    ),
  ],
  [
    "plugins '<a>' and '<b>' both declare command '<verb>' — a verb has one owner",
    workspaceConfig(
      `{ plugins: [${plugin('a', '{ commands: { hi: { description: "d", run() { return 0 } } } }')}, ` +
        `${plugin('b', '{ commands: { hi: { description: "d", run() { return 0 } } } }')}] }`,
    ),
  ],
  [
    '<setting> must be <what its kind takes> (got <value>)',
    workspaceConfig('{ run: { concurrency: 0 } }'),
  ],
  [
    "<setting> takes a duration with its unit, like '<n>ms' or '<n>s' (got <n>)",
    workspaceConfig('{ run: { timeout: 30000 } }'),
  ],
  [
    "<setting> takes a size with its unit, like '<n>KiB' or '<n>B' (got <n>)",
    workspaceConfig("{ cache: { store: { embeddings: '32' } } }"),
  ],
  [
    '<setting> of <value> exceeds the maximum timer delay',
    workspaceConfig('{ run: { timeout: "9999999999999ms" } }'),
  ],
  ['<group> must be an object (fields: <fields>)', workspaceConfig('{ run: true }')],
  [
    "cache must be an object like { dir, policy }; a task caches through its own cache in its project's vx.config",
    workspaceConfig('{ cache: "remote:" }'),
  ],
  [
    'cache.dir holds a NUL, which no path can carry',
    workspaceConfig('{ cache: { dir: "a\\0b" } }'),
  ],
  ["baseBranch must be a branch name like 'main'", workspaceConfig('{ baseBranch: "--output=x" }')],
  ['plugins must be an array of plugin objects', workspaceConfig('{ plugins: {} }')],
  ['plugins[<i>] must be an object', workspaceConfig('{ plugins: ["nope"] }')],
  [
    'plugins[<i>] must come from definePlugin(import.meta, { … })',
    workspaceConfig('{ plugins: [{ name: "p", setup() {} }] }'),
  ],
  [
    // An async plugin factory called without `await` read as "must come from
    // definePlugin" — it had (D-159).
    'plugins[<i>] is a Promise — await the factory that returns the plugin',
    workspaceConfig(`{ plugins: [Promise.resolve(${plugin('p', '{ setup() {} }')})] }`),
  ],
  [
    "plugins[<i>] is plugins[<j>] again (plugin '<name>') — declare a plugin once",
    workspaceConfig(
      `(() => { const p = ${plugin('p', '{ setup() {} }')}; return { plugins: [p, p] } })()`,
    ),
  ],
  [
    'plugins[<i>].name overrides the package name',
    workspaceConfig(`{ plugins: [{ ...${plugin('p', '{ setup() {} }')}, name: "q" }] }`),
  ],
  [
    "plugins[<i>].<capability> of plugin '<name>' must be a function",
    workspaceConfig(`{ plugins: [${plugin('p', '{ setup: 1 }')}] }`),
  ],
  [
    "plugin '<name>' declares '<key>', which is no plugin hook",
    workspaceConfig(`{ plugins: [${plugin('p', '{ setup() {}, excutor() {} }')}] }`),
  ],
  [
    "plugins[<i>] (plugin '<name>') must contribute at least one of config/discover/project/graph/key/fingerprint/measures/schedule/admit/executor/cache/telemetry/output/setup/commands/teardown",
    workspaceConfig(`{ plugins: [${plugin('p', '{}')}] }`),
  ],
  [
    "plugins[<i>].fingerprint of plugin '<name>' must be { files: [name, …], affected: function, extraFiles?: function, digests?: function }",
    workspaceConfig(`{ plugins: [${plugin('p', '{ fingerprint: { files: [] } }')}] }`),
  ],
  [
    'plugin \'<name>\' claims fingerprint file "<file>", which is not a file name at the workspace root',
    workspaceConfig(
      `{ plugins: [${plugin('p', '{ fingerprint: { files: ["config/turbo.json"], affected() {} } }')}] }`,
    ),
  ],
  [
    "plugins '<a>' and '<b>' both claim fingerprint file '<file>' — a file has one claimant",
    workspaceConfig(
      `{ plugins: [${plugin('a', '{ fingerprint: { files: ["pnpm-lock.yaml"], affected() {} } }')}, ` +
        `${plugin('b', '{ fingerprint: { files: ["pnpm-lock.yaml"], affected() {} } }')}] }`,
    ),
  ],
  [
    // `plugins: [bun(), bun()]` read "plugins 'x' and 'x' both claim" (D-158).
    "plugin '<name>' claims fingerprint file '<file>' twice (plugins[<i>] and plugins[<j>]) — a file has one claimant; declare the plugin once",
    workspaceConfig(
      `{ plugins: [${plugin('a', '{ fingerprint: { files: ["pnpm-lock.yaml"], affected() {} } }')}, ` +
        `${plugin('a', '{ fingerprint: { files: ["pnpm-lock.yaml"], affected() {} } }')}] }`,
    ),
  ],
]

/**
 * One table's worth of assertions: the documented set matches the pinned set
 * exactly, and each case really provokes its row.
 */
function pinTable(
  title: string,
  anchor: string,
  cases: Array<[string, () => string | null | Promise<string | null>]>,
): void {
  describe(title, () => {
    it('documents exactly the symptoms pinned here — no more, no fewer', async () => {
      // Both directions at once: an undocumented case, or a documented row with
      // nothing provoking it, fails and names itself.
      const documented = await documentedRows(anchor)
      expect(documented.length).toBeGreaterThan(0)
      expect([...documented].sort()).toEqual(cases.map(([row]) => row).sort())
    })

    for (const [row, trigger] of cases) {
      it(`emits the documented symptom: ${row}`, async () => {
        const message = await trigger()
        expect(message).not.toBeNull()
        // A row may carry <placeholders> for the part that varies by input;
        // every literal segment around them must still appear.
        for (const segment of row.split(/<[^>]+>/)) {
          const literal = segment.trim()
          if (literal.length > 0) expect(normalize(message ?? '')).toContain(literal)
        }
      })
    }
  })
}

pinTable(
  'docs/schema.md task-validation table matches the loader',
  '## Schema validation errors',
  CASES,
)
pinTable(
  'docs/schema.md workspace-config table matches the loader',
  'Workspace-config errors:',
  WORKSPACE_CASES,
)

describe('docs/schema.md unknown-field rejection', () => {
  it('names the key AND what that level accepts', () => {
    // The value of rejecting unknown keys is that the message is actionable —
    // a bare "unknown field" leaves a user guessing which spelling was right.
    const message = validated({
      tasks: { b: { ...ok, inputs: { files: [], workspaceFile: [] }, outputs: {}, cache: true } },
    })
    expect(message).toContain('workspaceFile')
    expect(message).toContain('workspaceFiles')
    expect(message).toContain('did you mean workspaceFiles?')
  })

  it('the workspace file refuses a typo the same way, naming the spelling meant', async () => {
    // `plugin: [...]` loaded, declared nothing, and ran the workspace bare.
    const message = await workspaceConfig('{ plugin: [{ name: "p", setup() {} }] }')()
    expect(message).toContain('has unknown field "plugin"')
    expect(message).toContain('did you mean plugins?')
    expect(message).toContain(
      '(allowed: baseBranch, cache, history, inputs, lock, outputs, pipelines, plugins, run, watch)',
    )
  })
})

describe('docs/schema.md env allowlist matches src/exec/env.ts', () => {
  it('documents EVERY essential var — the list is a security-shaped answer', async () => {
    // A reader asking "what does my build script actually see?" gets this
    // list, so an incomplete copy answers wrongly. It had drifted: USER,
    // LOGNAME, TEMP and TMP were passed to every task and named nowhere.
    const doc = await Bun.file(path.resolve(import.meta.dir, '../docs/schema.md')).text()
    const start = doc.indexOf('**Essential allowlist**')
    expect(start).toBeGreaterThan(-1)
    const section = doc.slice(start, start + 1200)
    const missing = ESSENTIAL_ENV.filter((name) => !section.includes(`\`${name}\``))
    expect(missing).toEqual([])
  })
})

// The page reprints ten of `src/config.ts`'s interfaces as fenced `ts` blocks
// — the declaration a reader scans before reading a word of prose. Nothing
// held them to the real thing, and `ExecConfig`'s block had lost `remote`
// (item 357, 2026-09-19): documented in full two screens down, invisible in
// the block that claims to be the interface. Same shape as cli.md's verb
// synopsis one item earlier.
describe('docs/schema.md reprints the config interfaces as they are', () => {
  /** Field names of an interface body, one per `name?: type` line. */
  const fieldsOf = (body: string): string[] =>
    [...body.matchAll(/^ {2}(\w+)\??[:(]/gm)].map((m) => m[1] as string)

  it('every interface block matches src/config.ts, in both directions', async () => {
    const doc = await Bun.file(new URL('../docs/schema.md', import.meta.url)).text()
    const src = await Bun.file(new URL('../src/config.ts', import.meta.url)).text()
    const blocks = [...doc.matchAll(/^interface (\w+) \{\n([\s\S]*?)^\}/gm)]
    expect(blocks.length).toBeGreaterThan(8)
    const drift: Record<string, { missing: string[]; invented: string[] }> = {}
    for (const [, name, body] of blocks) {
      const decl = new RegExp(`^export interface ${name} \\{\\n([\\s\\S]*?)^\\}`, 'm').exec(src)
      expect({ interface: name, inConfigTs: decl !== null }).toEqual({
        interface: name,
        inConfigTs: true,
      })
      const documented = fieldsOf(body as string)
      const declared = fieldsOf(decl![1] as string)
      const missing = declared.filter((f) => !documented.includes(f))
      const invented = documented.filter((f) => !declared.includes(f))
      if (missing.length > 0 || invented.length > 0) drift[name!] = { missing, invented }
    }
    expect(drift).toEqual({})
  })
})

// The other half of the same contract: the table above pins what the loader
// REFUSES; this pins that everything it ACCEPTS is written down. Every
// `assertKnownFields` set is a list the schema owns, and a field added to one
// without a line in schema.md is a config key users cannot discover.
//
// Honest about its own reach: the check is "the name appears on the page",
// which a short generic name (`env`, `files`) satisfies trivially. That is
// fine for what it is for — a NEW field's name is distinctive
// (`weakerNetworkIsolation`, `workspaceRuntime`), and a new field is the
// drift this catches. The first draft searched for the name in BACKTICKS
// alone and reported four false gaps, because the page writes them qualified
// (`exec.env`, `inputs.env`) — the naive-selector failure of items 377,
// 380 and 384 a fourth time (item 386, 2026-09-19).
describe('schema.md documents every field the loader accepts', () => {
  it('each assertKnownFields set is named on the page', () => {
    const src = readFileSync(
      path.resolve(import.meta.dir, '..', 'src', 'workspace', 'config-schema.ts'),
      'utf8',
    )
    const doc = readFileSync(path.resolve(import.meta.dir, '..', 'docs', 'schema.md'), 'utf8')
    const sets = [...src.matchAll(/const (\w*FIELDS) = new Set(?:<string>)?\(\[([^\]]*)\]/g)].map(
      (m) => ({ name: m[1]!, fields: [...m[2]!.matchAll(/'([^']+)'/g)].map((f) => f[1]!) }),
    )
    // The sets that spread others (GRANT_FIELDS) list no literals of their
    // own; the ones with literals are what a config may spell.
    const named = sets.filter((s) => s.fields.length > 0)
    expect(named.map((s) => s.name)).toContain('TASK_FIELDS')
    expect(named.length).toBeGreaterThan(8)
    const missing: string[] = []
    for (const set of named) {
      for (const field of set.fields) {
        if (!new RegExp(`\\b${field}\\b`).test(doc)) missing.push(`${set.name}: ${field}`)
      }
    }
    expect(missing).toEqual([])
  })
})
