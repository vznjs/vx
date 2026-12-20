import path from 'node:path'

/** Absolute path — fixtures live in a tmp dir where `@vzn/vx` does not resolve. */
export const CORE_INDEX = path.resolve(import.meta.dir, '../../src/index.ts')

/**
 * The sandbox plugin, through core's node_modules: the fixtures' `packages()`
 * carries its runtime, so a sandboxed fixture task runs as under `sandbox()`.
 * Empty where it does not resolve: a plugin package reaches these helpers
 * through `@vzn/vx/testing`, and its sandbox reads no other package.
 */
export const SANDBOX_INDEX = ((): string => {
  try {
    return Bun.resolveSync('@vzn/vx-sandbox', import.meta.dir)
  } catch {
    return ''
  }
})()

/**
 * The import every fixture workspace file carries: a plugin is made by
 * `definePlugin` and nothing else (`tests/helpers/plugin.ts` builds the
 * `pluginSource` entries that call it).
 */
export const PLUGIN_IMPORT = `import { definePlugin } from ${JSON.stringify(CORE_INDEX)}\n${SANDBOX_INDEX === '' ? '' : `import { sandbox as vxTestSandbox } from ${JSON.stringify(SANDBOX_INDEX)}\n`}`

/** The sandbox plugin's source directory, for tests that spawn its modules. */
export const SANDBOX_SRC = path.dirname(SANDBOX_INDEX)

/** A `.vx/workspace.mjs` declaring only the sandbox plugin. */
export const SANDBOX_WORKSPACE = `import { sandbox } from ${JSON.stringify(SANDBOX_INDEX)}\nexport default { plugins: [sandbox()] }\n`
