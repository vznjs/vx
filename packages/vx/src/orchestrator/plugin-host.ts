// Plugin consultation for the run-level extension points. Each asks the plugins
// in order, and core is the tail: running and caching here are the floor; a
// plugin in front takes what it accepts, and what it declines lands on the
// floor.
//
// See docs/design/pipeline-2026-09.md.

import path from 'node:path'
import {
  type Cache,
  type CacheLayer,
  type CachePolicy,
  LayeredCache,
  absentPluginCache,
  type PluginCache,
  type ResolvedRemote,
} from '../cache/index.js'
import { type TaskExecutor } from '../exec/index.js'
import { localExecutor } from './local-executor.js'
import {
  errorCode,
  hookStarted,
  isUserError,
  maskedLine,
  type RefusalParts,
  settleWithin,
  teardownTimeoutMs,
  thrownMessage,
  UserError,
} from '../util/index.js'
import { PLATFORMS, type ProjectConfig, type WorkspaceConfig } from '../config.js'
import { checkGraph, type GraphRules, type OutcomeTiming, type TaskNode } from '../graph/index.js'
import type {
  AdmitContext,
  CacheContext,
  DiscoverContext,
  ExecutorContext,
  FingerprintChange,
  FingerprintDigests,
  ExternalMoved,
  FingerprintContext,
  GraphHookContext,
  KeyHookContext,
  DiscoveredProject,
  ProjectHookContext,
  RunReport,
  ScheduleHookContext,
  VxPlugin,
  ConfigContext,
} from './plugin.js'
import type { SandboxRuntime } from '../sandbox/index.js'
import { skewNote } from '../workspace/index.js'
import { describeValue } from './plugin.js'
import { isBug, pluginThrew } from './plugin-throw.js'
import type { ProjectMeta } from '../workspace/index.js'
import { answeredAsRecorded, extraHashesOf, hashExtra } from './lockfile-claim.js'
import { readOnly, readOnlyNodes } from './read-only.js'

function isRecord(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null) return false
  const proto: unknown = Object.getPrototypeOf(v)
  return proto === Object.prototype || proto === null
}

/** Every method a `cache` hook's `RemoteCacheLayer` requires (`hasMany` is optional). */
export const REMOTE_CACHE_METHODS: readonly string[] = ['has', 'get', 'put']

const OPTIONAL_REMOTE_METHODS = ['open', 'lend', 'hasMany', 'missing'] as const

/** What a capability hook handed back must be what the seam runs. */
function assertShape(
  plugin: VxPlugin,
  hook: string,
  value: unknown,
  methods: readonly string[],
  what: string,
): void {
  const missing =
    value === null || typeof value !== 'object'
      ? methods
      : methods.filter((m) => typeof (value as Record<string, unknown>)[m] !== 'function')
  if (missing.length === 0) return
  throw new UserError(
    `plugin '${plugin.name}' returned from ${hook} something that is not ${what}: ` +
      `missing ${missing.map((m) => `${m}()`).join(', ')}`,
  )
}

/**
 * Run a capability factory crash-isolated: a throw becomes a `UserError` naming
 * plugin and hook, since every stage resolved here is load-bearing and must not
 * silently degrade (telemetry sinks are logged and skipped instead).
 */
async function safe<T>(plugin: VxPlugin, hook: string, fn: () => T | Promise<T>): Promise<T> {
  // Named while awaited: one that never settles is what a stranded run names.
  const settled = hookStarted(plugin.name, hook)
  try {
    return await fn()
  } catch (err) {
    const failure = pluginFailure(plugin, hook, err)
    const parts = isUserError(err) ? (err as UserError).parts : undefined
    if (parts !== undefined) failure.parts = maskedParts(parts)
    throw failure
  } finally {
    settled()
  }
}

/** A refusal the plugin laid out is the user's to fix, not the plugin's fault: shown as it wrote it. */
function maskedParts(parts: RefusalParts): RefusalParts {
  return {
    ...parts,
    headline: maskedLine(parts.headline),
    ...(parts.what === undefined ? {} : { what: parts.what.map((l) => maskedLine(l)) }),
    ...(parts.why === undefined ? {} : { why: maskedLine(parts.why) }),
    ...(parts.fix === undefined ? {} : { fix: maskedLine(parts.fix) }),
  }
}

/**
 * Reads and checks a hook's answer in the plugin's name: a throwing getter or
 * Proxy trap crashed vx with a raw stack. What `read` returns is what the
 * caller uses, so a getter cannot answer the check one value and the run
 * another.
 */
function reading<T>(plugin: VxPlugin, hook: string, read: () => T): T {
  try {
    return read()
  } catch (err) {
    if (err instanceof UserError) throw err
    throw pluginFailure(plugin, hook, err)
  }
}

export function pluginFailure(
  plugin: VxPlugin,
  hook: string,
  err: unknown,
  core?: string,
): UserError {
  // Masked here: an embedder and a plugin's verb print it as they get it, and
  // the throw may quote a remote's reply or a header. A plugin's own error code
  // survives (cli.md § Error codes).
  return new UserError(
    maskedLine(
      `plugin '${plugin.name}' failed in ${hook}: ${pluginThrew(err)}${isBug(err) ? skewNote(plugin.name, core) : ''}`,
    ),
    errorCode(err) === 'VX_E_INTERNAL' ? 'VX_E_REFUSED' : errorCode(err),
  )
}

/**
 * The declared sandbox plugin's runtime, which core calls as its own code: a
 * team's own sandbox plugin that broke was "a bug in vx, report it". Its
 * failure names it and the method. vx's own is handed over as it is, but for one
 * of another release: it calls internals core no longer has, and names both
 * versions.
 */
export function sandboxOf(plugins: readonly VxPlugin[], core?: string): SandboxRuntime | undefined {
  const plugin = plugins.find((p) => p.sandbox !== undefined)
  if (plugin === undefined) return undefined
  const ours = plugin.name.startsWith('@vzn/')
  if (ours && skewNote(plugin.name, core) === '') return plugin.sandbox
  const runtime = plugin.sandbox!
  // Over an empty object: a proxy over a frozen one may not answer another function.
  return new Proxy({} as SandboxRuntime, {
    get(_, key) {
      const hook = `sandbox.${String(key)}`
      const named = (err: unknown): unknown =>
        (ours ? isBug(err) : !(err instanceof UserError))
          ? pluginFailure(plugin, hook, err, core)
          : err
      const value: unknown = Reflect.get(runtime, key)
      if (value === undefined && typeof key === 'string')
        throw new UserError(`plugin '${plugin.name}' has no ${hook}, which vx needs`)
      if (typeof value !== 'function') return value
      const checked = (answer: unknown): unknown => {
        if (key === 'runSandboxed' && (typeof answer !== 'object' || answer === null))
          throw new UserError(
            `plugin '${plugin.name}' failed in ${hook}: returned ${describeValue(answer)}, not the task's result`,
          )
        return answer
      }
      return (...args: unknown[]) => {
        try {
          const answer: unknown = Reflect.apply(value, runtime, args)
          return answer instanceof Promise
            ? answer.then(checked, (err: unknown) => {
                throw named(err)
              })
            : checked(answer)
        } catch (err) {
          throw named(err)
        }
      }
    },
  })
}

// --- Pipeline stages ---------------------------------------------------------
//
// Each stage hands plugins the object core is about to use, in declaration
// order, then re-validates. `hasHook` is the zero-cost gate: with no plugin
// declaring a stage, loop and re-validation are skipped.

export function hasHook(
  plugins: readonly VxPlugin[],
  hook: 'config' | 'discover' | 'project' | 'graph' | 'key' | 'schedule' | 'admit',
): boolean {
  for (const p of plugins) if (p[hook] !== undefined) return true
  return false
}

/**
 * An in-place stage reads nothing a hook returns: Vite's `config` hook
 * returns a partial config, and one written that way here loaded, changed
 * nothing and said nothing. Returning the object it was handed is harmless.
 */
function assertEditedInPlace(
  plugin: VxPlugin,
  hook: 'config' | 'project' | 'graph',
  returned: unknown,
  edited: unknown,
  what: string,
): void {
  if (returned === undefined || returned === edited) return
  throw new UserError(
    `plugin '${plugin.name}' failed in ${hook}: returned ${describeValue(returned)}, which core ` +
      `ignores — edit ${what} in place`,
  )
}

/** `config` stage: every plugin edits the workspace config in place. */
export async function applyConfigHooks(
  plugins: readonly VxPlugin[],
  workspace: WorkspaceConfig,
  ctx: ConfigContext,
  /** Runs after EACH plugin's edit, so a refusal can name the plugin that made it. */
  afterEach?: (plugin: VxPlugin) => void,
): Promise<void> {
  for (const plugin of plugins) {
    if (plugin.config === undefined) continue
    const returned = await safe(plugin, 'config', () => plugin.config!(workspace, ctx))
    reading(plugin, 'config', () =>
      assertEditedInPlace(plugin, 'config', returned, workspace, 'the workspace config'),
    )
    // The re-validation reads what the plugin left: a proxy whose trap
    // throws there is the plugin's failure, not vx's stack.
    if (afterEach !== undefined) reading(plugin, 'config', () => afterEach(plugin))
  }
}

/**
 * `discover` stage: each plugin names directories to add to `projects`,
 * seeing the ones earlier plugins added. `add` turns one entry into the
 * project it names, `added` when it is new, or refuses it. Returns every
 * entry's edges with the project and plugin they came from, for the caller
 * to resolve once every plugin has run.
 */
export async function applyDiscoverHooks(
  plugins: readonly VxPlugin[],
  projects: ProjectMeta[],
  ctx: Omit<DiscoverContext, 'projects'>,
  add: (
    entry: DiscoveredProject,
    plugin: VxPlugin,
  ) => Promise<{ meta: ProjectMeta; added: boolean }>,
): Promise<DiscoveredEdges[]> {
  const edges: DiscoveredEdges[] = []
  for (const plugin of plugins) {
    if (plugin.discover === undefined) continue
    const answer: unknown = await safe(plugin, 'discover', () =>
      plugin.discover!({ ...ctx, projects: readOnly(projects) }),
    )
    const named = reading(plugin, 'discover', () => {
      if (!Array.isArray(answer)) {
        throw new UserError(
          `plugin '${plugin.name}' failed in discover: expected an array, got ${describeValue(answer)}`,
        )
      }
      return Array.from(answer as unknown[], plainEntry)
    })
    for (const entry of named) {
      const { meta, added } = await add(entry, plugin)
      if (added) projects.push(meta)
      if (entry.deps !== undefined || entry.reach !== undefined) {
        edges.push({ by: plugin.name, meta, deps: entry.deps, reach: entry.reach ?? [] })
      }
    }
  }
  return edges
}

/**
 * A `discover` entry's fields, each read once: deps that read as a list
 * to the check and as 5 after it crashed the edge link. `add` checks the
 * copy's shape.
 */
function plainEntry(entry: unknown): DiscoveredProject {
  if (typeof entry !== 'object' || entry === null) return entry as DiscoveredProject
  const { dir, name, deps, reach } = entry as Record<string, unknown>
  return {
    dir,
    name,
    deps: Array.isArray(deps) ? [...(deps as unknown[])] : deps,
    reach: Array.isArray(reach) ? [...(reach as unknown[])] : reach,
  } as DiscoveredProject
}

export interface DiscoveredEdges {
  readonly by: string
  readonly meta: ProjectMeta
  /** Absent when the entry carried none; `[]` still makes the workspace an edge source. */
  readonly deps: readonly string[] | undefined
  readonly reach: readonly string[]
}

/** `project` stage: every plugin edits one project's config in place. */
export async function applyProjectHooks(
  plugins: readonly VxPlugin[],
  config: ProjectConfig,
  ctx: ProjectHookContext,
  /** Runs after EACH plugin's edit, so a refusal can name the plugin that made it. */
  afterEach?: (plugin: VxPlugin) => void,
): Promise<void> {
  for (const plugin of plugins) {
    if (plugin.project === undefined) continue
    const returned = await safe(plugin, `project on '${ctx.name}'`, () =>
      plugin.project!(config, ctx),
    )
    reading(plugin, 'project', () =>
      assertEditedInPlace(plugin, 'project', returned, config, "the project's config"),
    )
    afterEach?.(plugin)
  }
}

/**
 * `graph` stage: every plugin edits the graph in place, then it is checked once
 * as `vx lock` checks the builder's output (`checkGraph`: ids, deps exist, no
 * cycle, no mutual output deletion, no input reading another task's outputs). A
 * violation is blamed on the last plugin that ran, since structure is not
 * checked between plugins. Each node's config is re-validated after each plugin
 * (`afterEach`).
 */
export async function applyGraphHooks(
  plugins: readonly VxPlugin[],
  nodes: Map<string, TaskNode>,
  ctx: GraphHookContext,
  /** Runs after EACH plugin's edit, so a refused task config names the plugin that wrote it. */
  afterEach?: (plugin: VxPlugin) => void,
  rules?: GraphRules,
  /** A run's graph: a hook that clears it is named. The lock's may be cleared. */
  refuseEmpty = false,
  /** Every project of the workspace, for the check at the end. */
  projects: Iterable<{ readonly dir: string }> = [],
): Promise<void> {
  let last: VxPlugin | undefined
  for (const plugin of plugins) {
    if (plugin.graph === undefined) continue
    const had = nodes.size
    const returned = await safe(plugin, 'graph', () => plugin.graph!(nodes, ctx))
    reading(plugin, 'graph', () =>
      assertEditedInPlace(plugin, 'graph', returned, nodes, 'the task graph'),
    )
    await safe(plugin, 'graph', () => checkNodeShapes(nodes))
    // The run said only "no tasks to run": the user hunted a typo in the
    // task name, not the plugin that cleared the graph.
    if (refuseEmpty && had > 0 && nodes.size === 0) {
      throw pluginFailure(
        plugin,
        'graph',
        new UserError('it removed every task, so nothing is left to run'),
      )
    }
    afterEach?.(plugin)
    last = plugin
  }
  if (last === undefined) return
  // Unlocked, whatever the run's rules say: the lock checked the graph it
  // built, and a hook may edit a run's graph only (by what was asked, or
  // what it reads at run time). Paid only when a `graph` hook ran.
  try {
    checkGraph(nodes, ctx.workspaceRoot, { ...rules, locked: false }, { projects })
  } catch (err) {
    // Core's refusal of what the plugin did: it names the plugin, unlike one the plugin laid out (`safe`).
    throw pluginFailure(last, 'graph', err)
  }
}

/**
 * A hook writes the graph as plain JS: `deps = null` surfaced as "null is not
 * an object", naming no task. Checked per plugin, before its edits are read, so
 * the refusal names the plugin that wrote them.
 */
function checkNodeShapes(nodes: Map<string, TaskNode>): void {
  const what = (v: unknown): string => (v === null ? 'null' : typeof v)
  for (const [key, node] of nodes as Map<string, unknown>) {
    if (typeof node !== 'object' || node === null) {
      throw new Error(`'${key}' holds ${what(node)}, not a task`)
    }
    const deps = (node as { deps?: unknown }).deps
    if (!Array.isArray(deps)) {
      throw new Error(`${key}'s deps is ${what(deps)}, not an array of task ids`)
    }
    // A node a hook adds is read as written: one with no `projectDir` crashed
    // with a TypeError, and a relative one ran against vx's cwd.
    const fields = node as { projectName?: unknown; taskName?: unknown; projectDir?: unknown }
    const shown = (v: unknown): string => (typeof v === 'string' ? JSON.stringify(v) : what(v))
    for (const field of ['projectName', 'taskName'] as const) {
      if (typeof fields[field] !== 'string' || fields[field] === '') {
        throw new Error(`${key}'s ${field} is ${shown(fields[field])}, not a name`)
      }
    }
    // A node copied under a new id kept the old taskName: the key read
    // the id, `--exclude-dependencies` the name, and the two disagreed.
    const id = (node as { id?: unknown }).id
    if (id !== `${fields.projectName as string}#${fields.taskName as string}`) {
      throw new Error(
        `${key}'s id is ${shown(id)}, not its projectName#taskName (${fields.projectName as string}#${fields.taskName as string})`,
      )
    }
    const dir = fields.projectDir
    if (typeof dir !== 'string' || !path.isAbsolute(dir)) {
      throw new Error(`${key}'s projectDir is ${shown(dir)}, not an absolute path`)
    }
  }
}

// With `u`, a well-formed pair is one code point, so `Cs` matches only a lone half.
const LONE_SURROGATE = /\p{Cs}/u
const LONE_SURROGATES = /\p{Cs}/gu

/**
 * `key` stage: every plugin may add `{ name: value }` material to every
 * task. Stored on the node as sorted `[plugin/name, value]` pairs so the
 * fold is order-independent and `vx why` can name the contributor.
 */
export async function applyKeyHooks(
  plugins: readonly VxPlugin[],
  nodes: Map<string, TaskNode>,
  ctx: KeyHookContext,
): Promise<void> {
  for (const node of nodes.values()) {
    const parts: Array<readonly [string, string]> = []
    const task = readOnly(node)
    for (const plugin of plugins) {
      if (plugin.key === undefined) continue
      const material = await safe(plugin, 'key', () => plugin.key!(task, ctx))
      if (material === undefined) continue
      const entries = reading(plugin, 'key', () => {
        // `Object.entries` over a string yields its characters, so a plugin
        // returning `'v22'` folded parts named '0', '1', '2' into every key; a
        // Map or class instance read as no material at all. Both silent
        // miskeys, so refused.
        if (!isRecord(material)) {
          throw new UserError(
            `plugin '${plugin.name}' failed in key: returned ${describeValue(material)}, not a record of string values`,
          )
        }
        return Object.entries(material)
      })
      for (const [name, value] of entries) {
        if (typeof value !== 'string') {
          throw new UserError(
            `plugin '${plugin.name}' failed in key: value for '${name}' on ${node.id} is not a string`,
          )
        }
        // The fold joins a part as `name\0value`: a NUL in the name let
        // `{ 'a\0b': 'c' }` and `{ a: 'b\0c' }` fold the same bytes.
        if (name.includes('\0')) {
          throw new UserError(
            `plugin '${plugin.name}' failed in key: a name on ${node.id} holds a NUL, the fold's delimiter`,
          )
        }
        // The fold hashes a part's UTF-8, which writes every lone surrogate
        // as U+FFFD: `'\ud800'` and `'\ud801'` folded one key.
        if (LONE_SURROGATE.test(name) || LONE_SURROGATE.test(value)) {
          throw new UserError(
            `plugin '${plugin.name}' failed in key: part '${name.replace(LONE_SURROGATES, '�')}' on ${node.id} holds a lone UTF-16 surrogate, which the key cannot tell from another`,
          )
        }
        parts.push([`${plugin.name}/${name}`, value])
      }
    }
    if (parts.length > 0) {
      const byName = (a: readonly [string, string], b: readonly [string, string]): number =>
        a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0
      parts.sort(byName)
      // A plugin's name is its package's, and one package may define two
      // plugins (`turbo()` and `turboCache()`): same-named parts folded under
      // one name and `vx why` could not tell which moved. Repeats take `#2`,
      // `#3` in value order, so declaration order keys nothing.
      let previous = ''
      let n = 0
      for (const [i, [name, value]] of parts.entries()) {
        n = name === previous ? n + 1 : 1
        previous = name
        if (n > 1) parts[i] = [`${name}#${n}`, value]
      }
      node.keyParts = parts
    }
  }
}

/**
 * The fingerprint files the plugins claim (`VxPlugin.fingerprint`), each
 * with its one claimant. The schema refused a second claimant and an
 * unknown name, so this only indexes.
 */
export function fingerprintClaims(plugins: readonly VxPlugin[]): ReadonlyMap<string, VxPlugin> {
  const claims = new Map<string, VxPlugin>()
  for (const p of plugins) {
    if (p.fingerprint === undefined) continue
    for (const f of p.fingerprint.files) claims.set(f, p)
  }
  return claims
}

/**
 * Ask a claimed file's plugin which projects a change to it affects.
 * `undefined` is every project; a non-iterable answer is refused, so `'all'`
 * cannot select projects a, l, l.
 */
export async function claimedAffected(
  plugin: VxPlugin,
  change: FingerprintChange,
  ctx: FingerprintContext,
): Promise<Array<string | ExternalMoved> | undefined> {
  const answer = await safe(plugin, 'fingerprint', () => plugin.fingerprint!.affected(change, ctx))
  return projectNames(plugin, answer, ctx)
}

/**
 * `FingerprintClaim.external`'s answer for `file`: project name → its
 * external dependency names; `undefined` when the claimant keys no name.
 */
export async function claimedExternal(
  plugin: VxPlugin,
  file: string,
  ctx: FingerprintContext,
): Promise<ReadonlyMap<string, readonly string[]> | undefined> {
  const external = plugin.fingerprint?.external
  if (external === undefined) return undefined
  const answer: unknown = await safe(plugin, 'fingerprint', () =>
    external.call(plugin.fingerprint, file, ctx),
  )
  if (answer === undefined) return undefined
  return reading(plugin, 'fingerprint', () => {
    if (typeof answer !== 'object' || answer === null) throw new Error('external: not an object')
    const out = new Map<string, readonly string[]>()
    for (const [name, list] of Object.entries(answer)) {
      if (!Array.isArray(list) || list.some((n) => typeof n !== 'string'))
        throw new Error(`external: ${JSON.stringify(name)} is not a list of names`)
      out.set(name, list as string[])
    }
    return out
  })
}

/**
 * `FingerprintClaim.digests`' answer for `file`, each extra file with its hash
 * now (`hashExtra`); `undefined` when none. A digest for an unknown name, or a
 * non-string, is refused by name: `vx lock` would commit it.
 */
export async function claimedDigests(
  plugin: VxPlugin,
  file: string,
  ctx: FingerprintContext,
): Promise<
  | {
      hash: string
      projects: FingerprintDigests['projects']
      extras?: Readonly<Record<string, string>>
      /** The digests answer `withRecordedExtras`' question, not the file's now. */
      asRecorded?: true
    }
  | undefined
> {
  const digests = plugin.fingerprint?.digests
  if (digests === undefined) return undefined
  const answer: unknown = await safe(plugin, 'fingerprint', () =>
    digests.call(plugin.fingerprint, file, ctx),
  )
  if (answer === undefined) return undefined
  const { hash, projects, extras } = reading(plugin, 'fingerprint', () => {
    const read = (answer ?? {}) as Partial<Record<keyof FingerprintDigests, unknown>>
    const hash = read.hash
    const projects = read.projects
    // A Map's entries are none of `Object.entries`: read as no digest, a bump hit.
    const digests = isRecord(projects) ? Object.entries(projects) : undefined
    const extras = Array.isArray(read.extras) ? [...(read.extras as unknown[])] : read.extras
    if (
      typeof hash !== 'string' ||
      digests === undefined ||
      digests.some(([, d]) => typeof d !== 'string') ||
      (extras !== undefined &&
        (!Array.isArray(extras) || extras.some((rel) => typeof rel !== 'string')))
    ) {
      throw new UserError(
        `plugin '${plugin.name}' failed in fingerprint: digests returned ${describeValue(answer)}, not { hash, projects: { name: digest }, extras?: [path] }`,
      )
    }
    return {
      hash,
      projects: Object.fromEntries(digests) as FingerprintDigests['projects'],
      extras: extras as string[] | undefined,
    }
  })
  const known = new Set(ctx.projects.map((p) => p.name))
  const stray = Object.keys(projects).find((n) => !known.has(n))
  if (stray !== undefined) {
    throw new UserError(
      `plugin '${plugin.name}' failed in fingerprint: digest of ${JSON.stringify(stray)}, which is not a project in this workspace`,
    )
  }
  if (answeredAsRecorded(answer)) return { hash, projects, asRecorded: true }
  if (extras === undefined || extras.length === 0) return { hash, projects }
  const hashed = await Promise.all(
    extras.map(
      async (rel) => [rel, await hashExtra(ctx.workspaceRoot, rel, extraHashesOf(ctx))] as const,
    ),
  )
  return { hash, projects, extras: Object.fromEntries(hashed) }
}

async function projectNames(
  plugin: VxPlugin,
  answer: unknown,
  ctx: FingerprintContext,
): Promise<Array<string | ExternalMoved> | undefined> {
  if (answer === undefined) return undefined
  // A lazy list (a generator) runs the plugin's code as it is read.
  const read = reading(plugin, 'fingerprint', () => {
    // A plain object is no list: `for…of` threw "is not iterable", naming
    // neither the plugin nor the hook.
    if (
      typeof answer === 'string' ||
      typeof answer !== 'object' ||
      answer === null ||
      typeof (answer as Partial<Iterable<unknown>>)[Symbol.iterator] !== 'function'
    ) {
      throw new UserError(
        `plugin '${plugin.name}' failed in fingerprint: returned ${describeValue(answer)}, not a list of project names`,
      )
    }
    return [...(answer as Iterable<unknown>)]
  })
  const names: Array<string | ExternalMoved> = []
  // A name no project carries selected nothing, and the tasks it meant to
  // select did not run, with no word said.
  const known = new Set(ctx.projects.map((p) => p.name))
  for (const entry of read) {
    const moved = (entry as Partial<ExternalMoved> | null)?.moved
    const name =
      typeof entry === 'object' && entry !== null
        ? (entry as Partial<ExternalMoved>).project
        : entry
    if (
      typeof entry === 'object' &&
      (!Array.isArray(moved) || moved.some((n) => typeof n !== 'string'))
    ) {
      throw new UserError(
        `plugin '${plugin.name}' failed in fingerprint: affected entry ${describeValue(entry)} needs \`moved\`, a list of names`,
      )
    }
    if (typeof name !== 'string') {
      throw new UserError(
        `plugin '${plugin.name}' failed in fingerprint: affected project ${describeValue(name)} is not a name`,
      )
    }
    if (!known.has(name)) {
      throw new UserError(
        `plugin '${plugin.name}' failed in fingerprint: affected project ${JSON.stringify(name)} is not a project in this workspace`,
      )
    }
    names.push(typeof entry === 'string' ? name : { project: name, moved: [...moved!] })
  }
  return names
}

/**
 * The files a claimed file names that its plugin keys too
 * (`FingerprintClaim.extraFiles`); `undefined` when it names none it can
 * answer for, and a plugin that throws is refused by its name.
 */
export async function claimedExtraFiles(
  plugin: VxPlugin,
  file: string,
  bytes: Uint8Array,
  ctx: FingerprintContext,
): Promise<readonly string[] | undefined> {
  const read = plugin.fingerprint?.extraFiles
  if (read === undefined) return undefined
  let names: unknown
  try {
    names = await read.call(plugin.fingerprint, file, bytes, ctx)
  } catch (err) {
    throw new UserError(
      maskedLine(`plugin '${plugin.name}' failed in fingerprint: ${pluginThrew(err)}`),
    )
  }
  if (!Array.isArray(names) || names.some((n) => typeof n !== 'string')) {
    throw new UserError(
      `plugin '${plugin.name}' failed in fingerprint: extraFiles returned ${describeValue(names)}, not a list of paths`,
    )
  }
  return names as string[]
}

/** What a run hands the `schedule` stage: a step per plugin, and where refined weights go. */
export interface ScheduleRun {
  readonly step?: <T>(id: string, work: () => Promise<T>) => Promise<T>
  readonly refined?: (merged: ReadonlyMap<string, number>) => void
  /** Where `ctx.flaky` names go; none in a plan. */
  readonly flaky?: (taskIds: Iterable<string>) => void
}

/**
 * `schedule` stage: merged priorities (a later plugin's weight wins). Each
 * plugin's call is step `<plugin>:schedule`. `ctx.refine` replaces that
 * plugin's weights and hands `refined` the merge again; a plan has no
 * `refined`.
 */
export async function applyScheduleHooks(
  plugins: readonly VxPlugin[],
  nodes: ReadonlyMap<string, TaskNode>,
  ctx: Omit<
    ScheduleHookContext,
    'cache' | 'refine' | 'onRefine' | 'refining' | 'flaky' | 'measures'
  >,
  cacheFor: (plugin: string) => PluginCache = () => absentPluginCache,
  run: ScheduleRun = {},
): Promise<ReadonlyMap<string, number>> {
  const sets: (ReadonlyMap<string, number> | undefined)[] = []
  const listeners: { plugin: VxPlugin; i: number; listener: () => void }[] = []
  const promised = new Set<Promise<void>>()
  // Until every plugin has answered, a refine is part of the answer: handed
  // on by itself it lacked what a later plugin still had to say.
  let answered = false
  const refining = async (): Promise<void> => {
    while (promised.size > 0) await Promise.all(promised)
  }
  // The keys are derived by now: a node a hook edited ran under the key of
  // the one declared.
  const viewed = readOnlyNodes(nodes)
  const merged = (): ReadonlyMap<string, number> => {
    const out = new Map<string, number>()
    for (const set of sets) if (set !== undefined) for (const [id, w] of set) out.set(id, w)
    return out
  }
  const measures = measuresOf(plugins, viewed, ctx.warn)
  for (const [i, plugin] of plugins.entries()) {
    if (plugin.schedule === undefined) continue
    const refine = (
      weights: ReadonlyMap<string, number> | Promise<ReadonlyMap<string, number> | undefined>,
    ): void => {
      if (weights instanceof Promise) {
        const p: Promise<void> = weights
          .then(
            (w) => {
              if (w !== undefined) refine(w)
            },
            (err: unknown) =>
              ctx.warn(
                `[vx] plugin '${plugin.name}' failed to refine: ${pluginThrew(err)}; the run keeps its order`,
              ),
          )
          .finally(() => promised.delete(p))
        promised.add(p)
        return
      }
      if (run.refined === undefined) return
      try {
        sets[i] = scheduleWeights(plugin, weights, nodes)
      } catch (err) {
        ctx.warn(`[vx] ${thrownMessage(err)}; refine ignored`)
        return
      }
      if (answered) run.refined(merged())
      for (const l of listeners) {
        if (l.i === i) continue
        try {
          l.listener()
        } catch (err) {
          ctx.warn(
            `[vx] plugin '${l.plugin.name}' failed in onRefine: ${pluginThrew(err)}; the run goes on`,
          )
        }
      }
    }
    const onRefine = (listener: () => void): void => {
      if (run.refined !== undefined) listeners.push({ plugin, i, listener })
    }
    const flaky = (taskIds: Iterable<string>): void => run.flaky?.(taskIds)
    const own = {
      ...ctx,
      measures,
      cache: cacheFor(plugin.name),
      refine,
      onRefine,
      refining,
      flaky,
    }
    const call = (): Promise<ReadonlyMap<string, number> | undefined> =>
      safe(plugin, 'schedule', () => plugin.schedule!(viewed, own))
    const weights = await (run.step === undefined
      ? call()
      : run.step(`${plugin.name}:schedule`, call))
    // A refine that landed while the call ran is the newer set.
    if (weights !== undefined)
      sets[i] ??= reading(plugin, 'schedule', () => scheduleWeights(plugin, weights, nodes))
  }
  answered = true
  return merged()
}

/**
 * Every plugin's `measures`, id → definition: an answer that is not a Map
 * of `<plugin>#<name>` ids, none a task's, to definition hashes is said
 * and left out, as history is observability and never breaks a run.
 */
function measuresOf(
  plugins: readonly VxPlugin[],
  nodes: ReadonlyMap<string, TaskNode>,
  warn: (message: string) => void,
): ReadonlyMap<string, string> {
  const out = new Map<string, string>()
  for (const plugin of plugins) {
    if (plugin.measures === undefined) continue
    let got: unknown
    try {
      got = plugin.measures(nodes)
    } catch (err) {
      warn(
        `[vx] plugin '${plugin.name}' failed in measures: ${pluginThrew(err)}; its measures are left out`,
      )
      continue
    }
    if (got === undefined) continue
    if (!(got instanceof Map)) {
      warn(
        `[vx] plugin '${plugin.name}' failed in measures: returned ${describeValue(got)}, not a Map of measure id → definition hash`,
      )
      continue
    }
    for (const [id, def] of got as Map<unknown, unknown>) {
      if (
        typeof id !== 'string' ||
        !id.startsWith(`${plugin.name}#`) ||
        id.length === plugin.name.length + 1 ||
        nodes.has(id) ||
        typeof def !== 'string' ||
        def === ''
      ) {
        warn(
          `[vx] plugin '${plugin.name}' failed in measures: ${JSON.stringify(id)} → ${describeValue(def)} is not '${plugin.name}#<name>' → a definition hash`,
        )
        continue
      }
      out.set(id, def)
    }
  }
  return out
}

/** A `schedule` answer's weights for tasks in the graph, refused by name when it is not a Map of finite numbers. */
function scheduleWeights(
  plugin: VxPlugin,
  weights: unknown,
  nodes: ReadonlyMap<string, TaskNode>,
): ReadonlyMap<string, number> {
  // Iterating a string destructures its characters into `[id, w]` pairs
  // that match no task — a plugin returning `'fast'` used to be a no-op
  // with no word said.
  if (!(weights instanceof Map)) {
    throw new UserError(
      `plugin '${plugin.name}' failed in schedule: returned ${describeValue(weights)}, not a Map of task id → weight`,
    )
  }
  const out = new Map<string, number>()
  for (const [id, w] of weights as Map<unknown, unknown>) {
    if (typeof id !== 'string' || !nodes.has(id)) continue
    if (typeof w !== 'number' || !Number.isFinite(w)) {
      throw new UserError(
        `plugin '${plugin.name}' failed in schedule: weight for ${id} is not a finite number`,
      )
    }
    out.set(id, w)
  }
  return out
}

/**
 * `admit` stage, built once into the predicate the scheduler asks at each local
 * dispatch: every answering plugin must admit. A throwing plugin is reported
 * once and admits from then on, and a refusal while nothing local runs is
 * overridden with a word (only a completion asks again, so it stalled the run):
 * the predicate never hangs a task. Undefined when no plugin answers.
 */
export function buildAdmission(
  plugins: readonly VxPlugin[],
  nodes: ReadonlyMap<string, TaskNode>,
  concurrency: number,
  warn: (message: string) => void,
): ((id: string, running: ReadonlySet<string>) => boolean) | undefined {
  const answering = plugins.filter((p) => p.admit !== undefined)
  if (answering.length === 0) return undefined
  const broken = new Set<VxPlugin>()
  const overridden = new Set<VxPlugin>()
  // One context for as long as the same tasks run: each end asks about every
  // ready task again, and a context a refusal cost 8,000 ready tasks 40 s.
  let ids: readonly string[] = []
  let ctx: AdmitContext = Object.freeze({ running: Object.freeze([]), concurrency })
  const sameRunning = (running: ReadonlySet<string>): boolean => {
    if (running.size !== ids.length) return false
    let i = 0
    for (const r of running) if (r !== ids[i++]) return false
    return true
  }
  return (id, running) => {
    // The scheduler asks only about ids in this same map, so the lookup always
    // lands: an unknown-id arm here was deleted with the whole core suite
    // green. Read-only: the key is derived, and a hook's edit ran under it.
    const task = readOnly(nodes.get(id)!)
    if (!sameRunning(running)) {
      ids = [...running]
      ctx = Object.freeze({
        running: Object.freeze(
          ids.flatMap((r) => {
            const node = nodes.get(r)
            return node === undefined ? [] : [readOnly(node)]
          }),
        ),
        concurrency,
      })
    }
    for (const plugin of answering) {
      if (broken.has(plugin)) continue
      try {
        const verdict: unknown = plugin.admit!(task, ctx)
        // An `async admit` answers a Promise: truthy, so it admitted every task
        // and its policy never ran, and its rejection was unhandled and ended
        // the run with a stack. Named once, admitting after.
        if (verdict instanceof Promise) {
          verdict.catch(() => {})
          throw new Error('returned a Promise; admit is synchronous')
        }
        // `0` or `42` admitted beside a running task with no word: a policy
        // answering a count enforced nothing.
        if (verdict !== undefined && typeof verdict !== 'boolean') {
          throw new Error(`returned ${describeValue(verdict)}, not true or false`)
        }
        if (verdict !== false) continue
        if (running.size > 0) return false
        if (!overridden.has(plugin)) {
          overridden.add(plugin)
          warn(
            `[vx] plugin '${plugin.name}' refused ${id} in admit with nothing running; admitting it, since no completion would ask again`,
          )
        }
      } catch (err) {
        broken.add(plugin)
        warn(
          `[vx] plugin '${plugin.name}' failed in admit: ${pluginThrew(err)}; admitting every task from here on`,
        )
      }
    }
    return true
  }
}

/** What `resolveCache` needs beyond a hook's context: the store and policy core owns. */
export interface CacheHost extends CacheContext {
  readonly localCache: Cache
  readonly policy: CachePolicy
  /** Filled with each remote and what its policy lets it do, for the plugins' `ctx.cache`. */
  readonly remotes?: ResolvedRemote[]
  /** Uploads at once, per remote (`cache.concurrency.upload`). */
  readonly uploadConcurrency?: number
  /** What another machine's run lent, by plugin: each plugin's `ctx.lent`. */
  readonly lentBy?: () => Readonly<Record<string, string>> | undefined
}

/**
 * Every plugin's remote (`cache` hook), in order, layered over the local store:
 * a lookup asks local first, then each remote; a save reaches every remote. The
 * run's policy alone gates each (a plugin moves bytes, never decides reads or
 * writes); a remote's throw is a miss and a warning.
 */
export async function resolveCache(
  plugins: readonly VxPlugin[],
  host: CacheHost,
): Promise<CacheLayer> {
  const { localCache, policy, remotes, uploadConcurrency, lentBy, ...base } = host
  const resolved: ResolvedRemote[] = []
  for (const plugin of plugins) {
    if (plugin.cache === undefined) continue
    const ctx: CacheContext =
      lentBy === undefined ? base : { ...base, lent: () => lentBy()?.[plugin.name] }
    const remote = await safe(plugin, 'cache', () => plugin.cache!(ctx))
    if (remote === undefined) continue
    reading(plugin, 'cache', () => {
      assertShape(plugin, 'cache', remote, REMOTE_CACHE_METHODS, 'a remote cache layer')
      // `hasMany: true` failed every batch probe, and `missing: true` every
      // upload, each said per call as the remote's own fault.
      const odd = OPTIONAL_REMOTE_METHODS.filter(
        (m) => remote[m] !== undefined && typeof remote[m] !== 'function',
      )
      if (odd.length > 0) {
        throw new UserError(
          `plugin '${plugin.name}' returned from cache something that is not a remote cache layer: ` +
            `${odd.join(', ')} ${odd.length === 1 ? 'not a function' : 'not functions'}`,
        )
      }
    })
    const entry: ResolvedRemote = {
      remote,
      plugin: plugin.name,
      read: policy.remoteRead,
      write: policy.remoteWrite,
      onError: (err) => ctx.warn(`[vx] plugin '${plugin.name}': ${err.message}`),
    }
    resolved.push(entry)
    remotes?.push(entry)
  }
  return resolved.length === 0
    ? localCache
    : new LayeredCache(localCache, resolved, uploadConcurrency)
}

/** The plugin each resolved executor came from, so a hook of it that throws is named. */
const executorPlugin = new WeakMap<TaskExecutor, string>()

/** Where and when a plugin's `execute` threw, and under which key. */
export interface ExecutorFailure {
  readonly where: string
  hash?: string
  durationMs?: number
  timing?: OutcomeTiming
}

/** Each error `nameExecutorFailure` made, and what it knows of the task. */
const failedOn = new WeakMap<object, ExecutorFailure>()

/**
 * A plugin executor's `execute` throw, named as every hook's is (`plugin 'p'
 * (executor 'e') failed in execute`), not as an internal error, which said it
 * was vx's bug. A fresh error with the plugin's as cause, never the plugin's
 * own renamed: one error rejecting every task was renamed once per task. The
 * floor's own throw is vx's.
 */
export function nameExecutorFailure(executor: TaskExecutor, err: unknown): unknown {
  if (!executorPlugin.has(executor)) return err
  const named = new UserError(`${executorLabel(executor)} failed in execute: ${pluginThrew(err)}`)
  named.cause = err
  failedOn.set(named, { where: executor.name })
  return named
}

/**
 * `running`, a plugin executor's `execute`, marked as its plugin's until it
 * settles: one that never does strands the run, and the exit names it.
 */
export function watchedExecute<T>(executor: TaskExecutor, running: T | Promise<T>): Promise<T> {
  const plugin = executorPlugin.get(executor)
  if (plugin === undefined) return Promise.resolve(running)
  const settled = hookStarted(plugin, 'execute')
  return Promise.resolve(running).finally(settled)
}

/**
 * How a plugin's executor failed a task, if one did: the task was placed there
 * and ran for a while under its key, and the bare throw carries none of it.
 */
export function executorFailedOn(err: unknown): ExecutorFailure | undefined {
  return typeof err === 'object' && err !== null ? failedOn.get(err) : undefined
}

/** How a message names `executor`: its plugin and its own name, or its name alone (the floor). */
export function executorLabel(executor: TaskExecutor): string {
  const plugin = executorPlugin.get(executor)
  return plugin === undefined
    ? `executor '${executor.name}'`
    : `plugin '${plugin}' (executor '${executor.name}')`
}

/** What `executorDemand` returns: the run's three calls into it. */
export interface ExecutorDemand {
  /** Whether any executor asked: with none, every call does nothing. */
  readonly any: boolean
  /** A task finished: dropped, and its executor told once demand settled. */
  finished(id: string): void
  /**
   * The placed tasks the run's cache answers are dropped, and each executor
   * told its demand for the first time; before that, a finish narrows silently,
   * so no executor sizes for what restores. First call counts.
   */
  settle(hits: Iterable<string>, missed?: Iterable<string>): void
  /** A task about to execute: back in if `settle` dropped it (its artifact was gone). */
  executing(id: string): void
}

const NO_DEMAND: ExecutorDemand = {
  any: false,
  finished: () => {},
  settle: () => {},
  executing: () => {},
}

/**
 * Demand: what each executor still has to run, so one provisioning per task (a
 * container, a pod) need not guess from `capacity` and hold everything to
 * teardown. Built only for executors that asked.
 *
 * `uncached`: the tasks with a command and no cache, which no probe asks
 * and which run whatever it answers: missed from the start (main 979cb59:
 * an uncached 19 s build planned only once ready ended the run 15 s late).
 *
 * The same set is handed back, narrowed in place, so a later reader sees the
 * truth. A hint, like `admit`: one that throws is named once and asked no more.
 */
export function executorDemand(
  placed: ReadonlyMap<string, TaskExecutor>,
  warn: (message: string) => void,
  uncached: Iterable<string> = [],
): ExecutorDemand {
  const demandOf = new Map<TaskExecutor, Set<string>>()
  for (const [id, executor] of placed) {
    if (executor.distribution?.demand === undefined) continue
    let remaining = demandOf.get(executor)
    if (remaining === undefined) demandOf.set(executor, (remaining = new Set()))
    remaining.add(id)
  }
  if (demandOf.size === 0) return NO_DEMAND
  // Of the placed tasks, those the cache was asked and holds nowhere.
  const missed = new Set<string>()
  const tell = (executor: TaskExecutor, remaining: ReadonlySet<string>): void => {
    const failed = (err: unknown): void => {
      if (!demandOf.delete(executor)) return
      const m = thrownMessage(err)
      warn(`[vx] ${executorLabel(executor)} failed in demand: ${m}; not asked again this run`)
    }
    try {
      // An `async demand` that rejects did so where no one listened: an
      // unhandled rejection, a stack, the run killed. Its rejection is a
      // throw like any other.
      const ret: unknown = executor.distribution!.demand!(remaining, missed)
      if (ret instanceof Promise) ret.catch(failed)
    } catch (err) {
      failed(err)
    }
  }
  let settled = false
  const done = new Set<string>()
  const ran = new Set<string>()
  const dropped = new Set<string>()
  return {
    any: true,
    finished(id) {
      done.add(id)
      missed.delete(id)
      for (const [executor, remaining] of demandOf) {
        if (remaining.delete(id) && settled) tell(executor, remaining)
      }
    },
    settle(hits, misses = []) {
      if (settled) return
      settled = true
      for (const m of [misses, uncached])
        for (const id of m) if (placed.has(id) && !done.has(id)) missed.add(id)
      for (const id of hits) {
        if (ran.has(id) || done.has(id)) continue
        const executor = placed.get(id)
        if (executor !== undefined && demandOf.get(executor)?.delete(id)) dropped.add(id)
      }
      for (const [executor, remaining] of demandOf) tell(executor, remaining)
    },
    executing(id) {
      ran.add(id)
      if (!dropped.delete(id)) return
      const executor = placed.get(id)!
      const remaining = demandOf.get(executor)
      if (remaining === undefined) return
      remaining.add(id)
      tell(executor, remaining)
    },
  }
}

const EXECUTOR_KEYS = ['name', 'capabilities', 'accepts', 'execute', 'distribution']
const EXECUTOR_FLAGS = [
  'remote',
  'sandbox',
  'servers',
  'runtime',
  'dependencyOutputs',
  'exclusive',
  'timeouts',
] as const
const CAPABILITY_KEYS: readonly string[] = [...EXECUTOR_FLAGS, 'platforms', 'capacity']
const DISTRIBUTION_HOOKS = [
  'demand',
  'footer',
  'machines',
  'idealMs',
  'advice',
  'profile',
  'graph',
  'running',
  'unneeded',
] as const
const DISTRIBUTION_KEYS: readonly string[] = [...DISTRIBUTION_HOOKS, 'workers']

/** `object`'s keys outside `known`, refused naming where the key lives now, if it moved. */
function refuseUnknownKeys(
  owner: string,
  object: object,
  known: readonly string[],
  where: string,
): void {
  for (const key of Object.keys(object)) {
    if (known.includes(key)) continue
    const now = CAPABILITY_KEYS.includes(key)
      ? `; it is capabilities.${key}`
      : DISTRIBUTION_KEYS.includes(key)
        ? `; it is distribution.${key}`
        : ''
    throw new UserError(`${owner} declares ${JSON.stringify(key)}, not ${where} key${now}`)
  }
}

/** `value` is absent or a plain object, else refused naming `field`. */
function groupOf(owner: string, value: unknown, field: string): object | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new UserError(`${owner} has ${field} ${describeValue(value)}: it must be an object`)
  return value
}

/**
 * Every plugin's `executor`, in order, with core's last: per task
 * `selectExecutor` takes the first that accepts. A broken factory aborts: an
 * executor is load-bearing.
 */
export async function resolveExecutors(
  plugins: readonly VxPlugin[],
  ctx: ExecutorContext,
): Promise<TaskExecutor[]> {
  const executors: TaskExecutor[] = []
  for (const plugin of plugins) {
    if (plugin.executor === undefined) continue
    const executor = await safe(plugin, 'executor', () => plugin.executor!(ctx))
    if (executor === undefined) continue
    reading(plugin, 'executor', () => {
      assertShape(plugin, 'executor', executor, ['execute'], 'an executor')
      if (typeof executor.name !== 'string' || executor.name.length === 0) {
        throw new UserError(`plugin '${plugin.name}' returned an executor with no name`)
      }
      const owner = `plugin '${plugin.name}' returned executor '${executor.name}'`
      refuseUnknownKeys(owner, executor, EXECUTOR_KEYS, 'an executor')
      const caps = groupOf(owner, executor.capabilities, 'capabilities')
      if (caps !== undefined) refuseUnknownKeys(owner, caps, CAPABILITY_KEYS, 'a capabilities')
      const dist = groupOf(owner, executor.distribution, 'distribution')
      if (dist !== undefined) refuseUnknownKeys(owner, dist, DISTRIBUTION_KEYS, 'a distribution')
      // The pool's room is `active < capacity`: 0 or NaN parks its tasks for good.
      const capacity: unknown = executor.capabilities?.capacity
      if (capacity !== undefined && !(Number.isInteger(capacity) && (capacity as number) > 0)) {
        throw new UserError(
          `plugin '${plugin.name}' returned executor '${executor.name}' with capabilities.capacity ${typeof capacity === 'number' ? String(capacity) : JSON.stringify(capacity)}: it must be a positive integer`,
        )
      }
      // Read as `=== true`: `remote: 'yes'` ran a remote executor as a local one.
      for (const flag of EXECUTOR_FLAGS) {
        const v: unknown = (caps as Record<string, unknown> | undefined)?.[flag]
        if (v !== undefined && typeof v !== 'boolean') {
          throw new UserError(
            `plugin '${plugin.name}' returned executor '${executor.name}' with capabilities.${flag} ${typeof v === 'string' ? JSON.stringify(v) : typeof v === 'object' && v !== null ? describeValue(v) : String(v as number)}: it must be true or false`,
          )
        }
      }
      const platforms: unknown = executor.capabilities?.platforms
      if (
        platforms !== undefined &&
        !(
          Array.isArray(platforms) &&
          platforms.length > 0 &&
          platforms.every((p) => (PLATFORMS as readonly unknown[]).includes(p))
        )
      ) {
        throw new UserError(
          `plugin '${plugin.name}' returned executor '${executor.name}' with capabilities.platforms ${JSON.stringify(platforms)}: it must be a non-empty array of ${PLATFORMS.join(', ')}`,
        )
      }
      const workers: unknown = executor.distribution?.workers
      if (workers !== undefined) {
        const offered = (platforms ?? []) as readonly unknown[]
        const names = new Set<unknown>()
        const ok =
          Array.isArray(workers) &&
          workers.length > 0 &&
          workers.every(
            (w: unknown) =>
              Array.isArray(w) &&
              typeof w[0] === 'string' &&
              w[0].length > 0 &&
              !names.has(w[0]) &&
              names.add(w[0]) !== undefined &&
              Array.isArray(w[1]) &&
              w[1].length > 0 &&
              (w[1] as unknown[]).every((p) => offered.includes(p)),
          )
        if (!ok)
          throw new UserError(
            `plugin '${plugin.name}' returned executor '${executor.name}' with distribution.workers ${JSON.stringify(workers)}: it must be a non-empty array of distinct [name, platforms] pairs, each platform one of its platforms`,
          )
      }
      if (executor.accepts !== undefined && typeof executor.accepts !== 'function')
        throw new UserError(`${owner} with accepts that is not a function`)
      for (const hook of DISTRIBUTION_HOOKS) {
        const v: unknown = (dist as Record<string, unknown> | undefined)?.[hook]
        if (v !== undefined && typeof v !== 'function')
          throw new UserError(
            `plugin '${plugin.name}' returned executor '${executor.name}' with distribution.${hook} that is not a function`,
          )
      }
    })
    executorPlugin.set(executor, plugin.name)
    executors.push(executor)
  }
  // Core's own executor is the TAIL of every list, so a plugin executor
  // that declines a task hands it back to this machine rather than
  // failing the run.
  executors.push(localExecutor())
  return executors
}

/**
 * Each plugin's optional `teardown()`, in declaration order, with remote-cache
 * plugins last: a teardown may write through the cache (`RunReport`), and one
 * whose token was revoked first refused the write. Crash-isolated and bounded
 * per call by {@link teardownTimeoutMs}. Runs on every exit once factories ran,
 * and for a plan. (Sinks flush earlier, in telemetry-host.ts.)
 *
 * The bound is per call and calls are sequential, so hung plugins add up (3 s
 * each at the default). Deliberate: unlike sinks, a teardown may release what a
 * later one holds, and declaration order is the contract. Each hung call names
 * itself.
 */
export async function teardownPlugins(
  plugins: readonly VxPlugin[],
  warn: (message: string) => void,
  report?: RunReport,
  step: <T>(id: string, work: () => Promise<T>) => Promise<T> = (_id, work) => work(),
): Promise<void> {
  const last = (p: VxPlugin): number => (p.cache === undefined ? 0 : 1)
  for (const plugin of plugins.toSorted((a, b) => last(a) - last(b))) {
    if (plugin.teardown === undefined) continue
    const ms = teardownTimeoutMs()
    try {
      let returned: unknown
      const settled = await step(`${plugin.name}:teardown`, () =>
        settleWithin(
          Promise.resolve(plugin.teardown?.(report)).then((r: unknown) => {
            returned = r
          }),
          ms,
        ),
      )
      // A returned disposer was never called, and no word of it.
      if (returned !== undefined) {
        throw new Error(`returned ${describeValue(returned)}, which core ignores`)
      }
      // Same rule as the flush above. A teardown that never settles has left
      // whatever it owns un-released, and the run exits anyway — silence would
      // present that as a clean shutdown.
      if (!settled) {
        warn(`[vx] plugin '${plugin.name}' teardown timed out after ${ms}ms; it did not complete`)
      }
    } catch (err) {
      warn(
        `[vx] plugin '${plugin.name}' failed in teardown: ${pluginThrew(err)}; the run's verdict stands`,
      )
    }
  }
}
