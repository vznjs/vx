import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import type { ProjectConfig, WorkspaceConfig } from '../config.js'
import {
  ConfigsRefused,
  exitClaimedBySignal,
  isUserError,
  REAL_STDOUT_WRITE,
  UserError,
  xxh3hex,
} from '../util/index.js'
import { isSkippedPlugin, validateProjectConfig, validateWorkspace } from './config-schema.js'
import { nonJsonMessage, nonJsonPaths } from './json-data.js'
import {
  beginEvalRound,
  builtinsChangedBy,
  CONFIG_EXIT,
  evalBudgetMs,
  evalDeadline,
  evalStarted,
  evaluateConfigFresh,
  evaluateAlone,
  modulesChangedBy,
  thrownValueMessage,
  WATCHED_BUILTIN_NAMES,
} from './config-eval.js'
import {
  configImports,
  hasEsmExport,
  type ImportRound,
  importRound,
  mayImportLocal,
  packageOf,
  unprovidedBareImports,
} from './config-imports.js'
import { readOnce, unreadable } from './load-reads.js'
import { buildCompiled, loadCompiled, loadedModules } from './config-bytecode.js'
import { changedExports, classNames, exportState, type ExportState } from './module-state.js'

// The validator lives in config-schema.ts; re-exported so a reader that
// reaches the loader for it (the tests do) keeps working.
export { validateProjectConfig }

// The filenames live with the root lookup, which runs before anything loads.
import { WORKSPACE_CONFIG_FILENAMES, workspaceFile, workspaceRootOf } from '../handoff.js'
export { WORKSPACE_CONFIG_FILENAMES }

/** What a function default export is told. */
const EXPORTED_A_FUNCTION =
  'it exports a function, and vx reads the object itself — export what the function returns'

/** Project configs already loaded in this process, by absolute path. */
const loadedConfigs = new Set<string>()

function assertDefaultObject(mod: unknown, kind: string, configPath: string): void {
  if (!mod || typeof mod !== 'object') {
    // Vite's `defineConfig(() => ({ … }))` shape: vx reads the object, and the
    // bare refusal did not say what was there instead.
    throw new UserError(
      `${kind} config at ${configPath} did not export a default object` +
        (typeof mod === 'function'
          ? `: ${EXPORTED_A_FUNCTION}`
          : mod === undefined
            ? ': it has no `export default` — write `export default { … }`'
            : ''),
    )
  }
}

/**
 * The source a load already holds, by import specifier: the `vx-config-bytes`
 * plugin hands Bun these bytes instead of a second read, so evaluation runs
 * exactly what the import gate saw, and faster (1,000 configs: 80-100 ms
 * against 180).
 *
 * Only UTF-8 ESM is served: `onLoad` reads a byte array as Latin-1 (`ü` became
 * `Ã¼`) and always evaluates a module (a CommonJS `module.exports` would
 * vanish). Anything else takes Bun's own path; the two carry different queries
 * since `onLoad` cannot decline a match.
 *
 * The workspace config is never served: proving it ESM costs more than serving
 * one file saves.
 */
// Keyed by the bytes' hash, not the specifier: Bun hands `onLoad` the resolved
// real path, so a config behind a symlinked dir (macOS `/var`) came back under
// a key nobody set. Equal bytes share an entry; `uses` keeps it until the last
// import.
const heldSources = new Map<string, { source: string; uses: number }>()
let serving = false

const HELD_QUERY = /\?vx-(?:held|literal)=([0-9a-f]+)$/

// Bun's resolver reads `\` as a separator even in a file: URL, and `?` as a
// query, so configs under `a\b` or `a?b` were looked for elsewhere. Resolved
// here, the path stays as written.
const LITERAL_QUERY = /\?vx-literal=[0-9a-f]+$/

function serveHeldSources(): void {
  if (serving) return
  serving = true
  Bun.plugin({
    name: 'vx-config-bytes',
    setup(build) {
      build.onResolve({ filter: LITERAL_QUERY }, (args) => ({ path: args.path, namespace: 'file' }))
      build.onLoad({ filter: HELD_QUERY }, (args) => ({
        contents: heldSources.get(HELD_QUERY.exec(args.path)![1]!)!.source,
        loader: /\.[cm]?ts\?/.test(args.path) ? 'ts' : 'js',
      }))
      build.onLoad({ filter: PLAIN_CONFIG }, (args) => {
        const loader = /\.[cm]?ts$/.test(args.path) ? 'ts' : 'js'
        const held = heldPaths.get(args.path) ?? heldByRealPath(args.path)
        if (held !== undefined) {
          held.served = true
          return { contents: heldSources.get(held.hash)!.source, loader }
        }
        // A config no load holds, imported by another module: `onLoad` cannot
        // decline it, so it is served as Bun reads it; CommonJS or non-UTF-8
        // takes Bun's own load.
        const bytes = readFileSync(args.path)
        const source = servableSource(bytes, loader)
        if (source !== null) return { contents: source, loader }
        const native = JSON.stringify(`${args.path}?vx-bust=${xxh3hex(bytes)}`)
        return {
          contents: `import * as m from ${native}\nexport * from ${native}\nexport default m.default\n`,
          loader: 'js',
        }
      })
    },
  })
}

function holdSource(hash: string, source: string, plain: Held | null, configPath: string): void {
  const held = heldSources.get(hash)
  if (held === undefined) heldSources.set(hash, { source, uses: 1 })
  else held.uses++
  if (plain !== null) heldPaths.set(configPath, plain)
}

function releaseSource(hash: string, plain: Held | null, configPath: string): void {
  const held = heldSources.get(hash)!
  if (--held.uses === 0) heldSources.delete(hash)
  if (plain !== null) heldPaths.delete(configPath)
}

// Under `?vx-held=` a config was a second module beside the plain path an
// import cycle reaches, with a query in `import.meta.url`. So it imports under
// its own path, and `served` says whether this load's bytes were evaluated:
// unset, the registry already held the path, and only a query evaluates afresh.
interface Held {
  hash: string
  served: boolean
  /** Learned only when `onLoad` misses: Bun hands it the real path. */
  real?: string | null
}
const heldPaths = new Map<string, Held>()

const PLAIN_CONFIG = /[\\/]vx\.config\.[cm]?[jt]s$/

// A realpath for every config was 7–10 ms on 1,000; only a path reached through
// a link misses, so only a miss pays it.
function heldByRealPath(real: string): Held | undefined {
  for (const [configPath, held] of heldPaths) {
    if (held.real === undefined) {
      try {
        held.real = realpathSync(configPath)
      } catch {
        held.real = null
      }
    }
    if (held.real === real) return held
  }
  return undefined
}

const utf8 = new TextDecoder('utf-8', { fatal: true })

/** `bytes` as the source `onLoad` may stand in for Bun's read with, or null (see `heldSources`). */
function servableSource(bytes: Uint8Array, loader: 'ts' | 'js'): string | null {
  let source: string
  try {
    source = utf8.decode(bytes)
  } catch {
    return null
  }
  return !COMMONJS_HINT.test(source) || hasEsmExport(source, loader) ? source : null
}

// Bun runs a file as CommonJS for one of these names at the top level (or an
// escape, so any backslash counts), or TypeScript's `export =`. Source with
// none is a module either way and skips the parse.
const COMMONJS_HINT =
  /\b(?:module|exports|require|this|__dirname|__filename)\b|\\|\bexport\s*=(?!=)/

/** vx's module-cache query, which no user wrote: stripped from anything shown to them. */
const BUST_QUERY = /\?vx-(?:bust|held|literal)=[^'"\s]*/g

// Bun runs TS/ESM natively. A short content hash in the import URL busts the
// module cache: same content hits, changed content re-evaluates. Bun's mtimeNs
// is undefined and ms mtimes miss rapid edits; hashing a small config is ~50
// µs.
async function loadDefaultExport(
  configPath: string,
  kind: string,
  bytes: Uint8Array,
  /** The workspace root, where the load may run the config's bytecode bundle (config-bytecode.ts). */
  compiledRoot?: string,
  /** File texts read for the refusal, kept across one load's configs. */
  reads = sharedReads(),
  /** The round refused unprovided imports in the config and its closure already. */
  checked = false,
): Promise<unknown> {
  const text = new TextDecoder().decode(bytes)
  if (!checked) refuseUnprovided(text, configPath, configPath, kind)
  // No random bust for `vx lock`: a config reaches this import only on its
  // first load in the process; a repeat load re-evaluates in a worker
  // (`loadedConfigs`).
  const literal = /[\\?]/.test(configPath)
  const source =
    kind === 'Project' || literal
      ? servableSource(bytes, /\.[cm]?ts$/.test(configPath) ? 'ts' : 'js')
      : null
  if (literal && source === null) {
    throw new UserError(
      `${kind} config ${configPath} sits under a path that holds ${configPath.includes('\\') ? 'a backslash' : 'a question mark'}, which Bun loads only as an ES module in UTF-8 — move the workspace to a path without one, or write the config as an ES module`,
    )
  }
  const hash = xxh3hex(bytes)
  const plain: Held | null =
    source !== null && !literal && PLAIN_CONFIG.test(configPath) ? { hash, served: false } : null
  const specifier = `${configPath}?vx-${literal ? 'literal' : source !== null ? 'held' : 'bust'}=${hash}`
  if (source !== null) {
    serveHeldSources()
    holdSource(hash, source, plain, configPath)
  }
  let ns: { default?: unknown }
  let compiled: { default?: unknown } | null | undefined
  let loaded: Set<string> | undefined
  const unguard = guardExit()
  let unwatch = () => {}
  try {
    // A bundle that throws is evaluated from source below, so the error
    // the user sees is the source's.
    compiled =
      literal || compiledRoot === undefined ? null : tryCompiled(compiledRoot, configPath, bytes)
    // Awaited here: a default that is a rejected Promise is the config's throw
    // too, and passed out unawaited it reached bin.ts as a vx defect.
    if (compiled) return await withinBudget(defaultOf(compiled, kind, configPath), kind, configPath)
    if (compiled === undefined) loaded = loadedModules(compiledRoot!)
    // Only here: a warm run's bundle was evaluated once already, so it spins
    // only if its source did, and the watch's thread costs ~2 ms.
    unwatch = evalStarted(kind, configPath)
    // The worker's budget, here too: a top-level await that never settled while
    // a timer kept the loop alive hung `vx run` for good, silently.
    if (!checked) await refuseUnprovidedClosure(text, configPath, kind, reads)
    ns = (await withinBudget(
      plain === null
        ? import(specifier)
        : import(configPath).then(
            (ns: unknown) => (plain.served ? ns : import(specifier)),
            (err: unknown) => {
              if (plain.served) throw err
              return import(specifier)
            },
          ),
      kind,
      configPath,
    )) as { default?: unknown }
  } catch (err) {
    // A served module's frames name its specifier; the user wrote the path.
    const seen = new Set<unknown>()
    for (let e: unknown = err; e instanceof Error && !seen.has(e); e = e.cause) {
      seen.add(e)
      if (e.stack !== undefined)
        e.stack = e.stack.replaceAll(specifier, configPath).replace(BUST_QUERY, '')
    }
    unwatch()
    const failure = loadFailure(err, configPath, kind)
    throw literal ? literalPathFailure(failure, configPath) : failure
  } finally {
    unguard()
    if (source !== null) releaseSource(hash, plain, configPath)
  }
  // Watched until the default settles: a default Promise that spins once
  // the import has ended sat silent at full CPU, unwatched.
  try {
    const mod = defaultOf(ns, kind, configPath)
    if (compiledRoot !== undefined && loaded !== undefined) {
      buildCompiled(compiledRoot, configPath, bytes, loaded, ns)
    }
    try {
      // The budget again: a default that is a Promise which never settles
      // hung every verb once the import's deadline was cleared.
      return await withinBudget(mod, kind, configPath)
    } catch (err) {
      throw loadFailure(err, configPath, kind)
    }
  } finally {
    unwatch()
  }
}

/**
 * A config under a path holding `?` or `\` that failed to load: Bun resolves
 * a `../` or package import from such a directory wrongly ("cannot find
 * '../x.ts'", "ENOENT reading" the path cut at the `?`), so the path is named
 * as the likely cause.
 */
function literalPathFailure(failure: unknown, configPath: string): unknown {
  if (!isUserError(failure)) return failure
  const hint = ` — its path holds ${configPath.includes('\\') ? 'a backslash' : 'a question mark'}, under which Bun cannot resolve every import; move the workspace to a path without one`
  failure.message += hint
  if (failure.parts !== undefined)
    failure.parts = { ...failure.parts, fix: failure.parts.fix ?? hint.slice(3) }
  return failure
}

/** `work` settled, or a UserError once the eval budget (VX_CONFIG_WORKER_TIMEOUT) passes. */
async function withinBudget<T>(work: T | Promise<T>, kind: string, configPath: string): Promise<T> {
  if (!(work instanceof Promise)) return work
  const budget = evalBudgetMs()
  let clearDeadline: (() => void) | undefined
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        clearDeadline = evalDeadline(
          kind,
          configPath,
          budget,
          () =>
            reject(
              new UserError(
                `${kind} config ${configPath} did not finish evaluating within ${budget}ms. Settle what its top level awaits, or raise VX_CONFIG_WORKER_TIMEOUT`,
              ),
            ),
          true,
        )
      }),
    ])
  } finally {
    clearDeadline?.()
  }
}

function defaultOf(ns: { default?: unknown }, kind: string, configPath: string): unknown {
  const mod = ns?.default
  assertDefaultObject(mod, kind, configPath)
  return mod
}

/** The bundle's namespace; `undefined` to build one after this load, `null` when none can serve. */
function tryCompiled(
  root: string,
  configPath: string,
  bytes: Uint8Array,
): { default?: unknown } | null | undefined {
  try {
    return loadCompiled(root, configPath, bytes)
  } catch {
    // A bundle that throws is rebuilt after the source load (null left every
    // later run on source). The config's own throw throws from source too and
    // builds nothing.
    return undefined
  }
}

/**
 * A config's `process.exit` ended vx mid-load (`exit(0)` was a green run of
 * nothing). While a config evaluates in process it throws instead, at the
 * config's line.
 */
let evaluating = 0
let ownExit: typeof process.exit = process.exit
function guardExit(): () => void {
  if (evaluating++ === 0) {
    ownExit = process.exit
    process.exit = configExit
  }
  return () => {
    if (--evaluating === 0) process.exit = ownExit
  }
}
// A stop signal's handler (Ctrl-C mid-load) exits through here too: its
// exit is vx's, not the config's.
const configExit = ((code?: number | string | null) => {
  if (exitClaimedBySignal()) return ownExit(code)
  throw new Error(`process.exit(${code ?? ''}) in a config: ${CONFIG_EXIT}`)
}) as typeof process.exit

/**
 * A bare import nothing above the config provides is refused before evaluation:
 * Bun would auto-install it from the registry, and a config must never download
 * (config-imports.ts). The message keeps Bun's shape, with the remedy.
 */
function refuseUnprovided(source: string, file: string, configPath: string, kind: string): void {
  const loader = /\.[cm]?tsx?$/.test(file) ? 'ts' : 'js'
  const missing = unprovidedBareImports(source, path.dirname(file), loader)
  if (missing.length === 0) return
  const own = file === configPath
  const what = own
    ? `cannot find '${missing[0]}'`
    : `${file} imports '${missing[0]}', which no node_modules above it provides`
  // Yarn's Plug'n'Play: installed, and still in no node_modules.
  for (let d = path.dirname(configPath); ; d = path.dirname(d)) {
    if (existsSync(path.join(d, '.pnp.cjs')))
      throw new UserError(
        `${kind} config ${configPath}: ${what}: Yarn's Plug'n'Play makes no node_modules, where vx finds plugins; set nodeLinker: node-modules in .yarnrc.yml, then run yarn install`,
      )
    if (path.dirname(d) === d) break
  }
  throw new UserError(
    `${kind} config ${configPath}: ${what}${own ? ' — no node_modules above the config provides it' : ''}; install the workspace's dependencies first`,
  )
}

/** Whether a file of a package this process has loaded spells `key`. */
function packagesNaming(root: string): (key: string) => boolean {
  const packages = `${path.sep}node_modules${path.sep}`
  // The workspace config's own bundle lies in such a folder, and is no package.
  const bundles = path.join(path.sep, '.vx', 'cache', 'compiled', path.sep)
  const texts = new Map<string, string>()
  const read = (file: string): string => {
    let text = texts.get(file)
    if (text === undefined) {
      try {
        text = readFileSync(file, 'utf8')
      } catch {
        text = ''
      }
      texts.set(file, text)
    }
    return text
  }
  return (key) =>
    [...loadedModules(root)].some(
      (file) => file.includes(packages) && !file.includes(bundles) && read(file).includes(key),
    )
}

/** What one load learned of the files its configs share, each asked once. */
interface SharedReads {
  texts: Map<string, Promise<string>>
  /** Source of the workspace's own files the configs import. */
  own: string[]
  round: ImportRound
  /** Scripts whose bare imports all resolve. */
  provided: Set<string>
}

function sharedReads(): SharedReads {
  return { texts: new Map(), own: [], round: importRound(), provided: new Set() }
}

const SCRIPT = /\.[cm]?[jt]sx?$/
/** What a config imports as an object it could change: a script, or data. */
const SHARED = /\.([cm]?[jt]sx?|jsonc?|toml|ya?ml)$/

/**
 * The same refusal for each script of the workspace the config reaches
 * (`--no-install` covers only the shebang). Only source evaluation pays.
 * `reads` keeps each file's text for the load's other configs; `statics` gets
 * the statically imported scripts.
 */
async function refuseUnprovidedClosure(
  source: string,
  configPath: string,
  kind: string,
  reads: SharedReads,
  statics?: Set<string>,
): Promise<void> {
  if (!mayImportLocal(source)) return
  const read = (file: string): Promise<string> => {
    let text = reads.texts.get(file)
    if (text === undefined) reads.texts.set(file, (text = Bun.file(file).text()))
    return text
  }
  for (const file of await configImports(configPath, source, read, statics, reads.round)) {
    if (!SCRIPT.test(file) || reads.provided.has(file)) continue
    const text = await read(file).catch(() => null)
    if (text === null || reads.provided.has(file)) continue
    reads.own.push(text)
    refuseUnprovided(text, file, configPath, kind)
    reads.provided.add(file)
  }
}

/**
 * Where a transpile error was found: Bun's `BuildMessage.position`, which the
 * config worker forwards too.
 */
interface BuildPosition {
  file?: string
  line?: number
  column?: number
}

/** A stack frame naming a file path, as a config's own throw has. */
const NAMED_FRAME = /\n\s+at .*[\\/]/

/**
 * Turn Bun's two loader errors into user errors naming the user's file; every
 * other throw is the config's and carries its location.
 *
 * `ResolveMessage`: an unresolvable import, usually `@vzn/vx` never installed
 * while `.vx/workspace.ts` imports it.
 *
 * `BuildMessage`: a syntax error whose message names no file; the file may be a
 * preset, so the location comes from its position, the config as fallback.
 */
export function configLoadError(err: unknown, configPath: string, kind: string): UserError | null {
  // Matched on shape, not `instanceof Error`: `BuildMessage` is no Error
  // subclass on some Bun builds. Only Bun's own two names answer to it.
  if (err === null || typeof err !== 'object') return null
  const { name, message, errors } = err as { name?: unknown; message?: unknown; errors?: unknown }
  // Two syntax errors arrive as one `AggregateError` of `BuildMessage`s, which
  // printed a stack and no position. The first is where to look.
  if (name === 'AggregateError' && Array.isArray(errors) && errors.length > 0) {
    return configLoadError(errors[0], configPath, kind)
  }
  if (typeof message !== 'string') return null
  // Bun's JSON loader throws a `SyntaxError` with no file frame, so a malformed
  // imported `.json` named nothing. A config's own `JSON.parse` has its line
  // and passes through.
  if (name === 'SyntaxError' && !NAMED_FRAME.test(String((err as { stack?: unknown }).stack))) {
    // A missing named export is a SyntaxError too, though nothing failed to
    // parse: "does not parse" sent the user looking for a typo.
    const what = message.startsWith('Export named ')
      ? 'an import names an export its module lacks'
      : 'an import does not parse'
    return new UserError(`${kind} config ${configPath}: ${what}: ${message}`)
  }
  if (name === 'ResolveMessage') {
    const named = /Cannot find (?:package|module) ['"]([^'"]+)['"]/.exec(message)?.[1]
    // The message names the package alone where its `exports` lack the subpath.
    const { specifier } = err as { specifier?: unknown }
    const spec =
      named !== undefined && typeof specifier === 'string' && specifier.startsWith(`${named}/`)
        ? specifier
        : named
    const what = spec === undefined ? message.replace(BUST_QUERY, '') : `cannot find '${spec}'`
    // The package the specifier names (`@vzn/vx-otel/x` → `@vzn/vx-otel`): a
    // missing plugin was told to install core.
    const hint =
      spec?.startsWith('@vzn/vx') === true
        ? `; add ${spec.split('/').slice(0, 2).join('/')} to the workspace's devDependencies and install`
        : ''
    return new UserError(
      `${kind} config ${configPath}: ${what}${hint || (spec === undefined ? '' : unbuiltNote(spec, configPath))}`,
    )
  }
  if (name === 'BuildMessage') {
    const pos = (err as { position?: BuildPosition | null }).position ?? {}
    // A served config's position names its specifier, query and all.
    const file =
      typeof pos.file === 'string' && pos.file.length > 0
        ? pos.file.replace(BUST_QUERY, '')
        : configPath
    const at =
      typeof pos.line === 'number'
        ? `:${pos.line}${typeof pos.column === 'number' ? `:${pos.column}` : ''}`
        : ''
    const where = file === configPath ? `${configPath}${at}` : `${configPath} (in ${file}${at})`
    return new UserError(`${kind} config ${where}: ${message}`)
  }
  return null
}

/**
 * What an installed package is missing, when an import of it did not resolve:
 * a workspace package with `exports: './dist/index.js'` before its build.
 */
function unbuiltNote(spec: string, configPath: string): string {
  if (/^[./]/.test(spec)) return ''
  const pkg = packageOf(spec)
  for (let dir = path.dirname(configPath); ; dir = path.dirname(dir)) {
    const at = path.join(dir, 'node_modules', pkg)
    let manifest: { exports?: unknown; module?: unknown; main?: unknown }
    try {
      manifest = JSON.parse(readFileSync(path.join(at, 'package.json'), 'utf8')) ?? {}
    } catch {
      if (dir === path.dirname(dir)) return ''
      continue
    }
    const sub = `.${spec.slice(pkg.length)}`
    const { exports } = manifest
    const listed: Record<string, unknown> =
      typeof exports === 'object' && Object.keys(exports ?? {}).some((k) => k.startsWith('.'))
        ? (exports as Record<string, unknown>)
        : { '.': exports ?? manifest.module ?? manifest.main }
    if (exports !== undefined && !(sub in listed))
      return Object.keys(listed).some((k) => k.includes('*'))
        ? ''
        : ` — ${pkg} is installed, but its package.json exports no "${sub}"`
    const file = targets(listed[sub]).find((t) => !existsSync(path.join(at, t)))
    return file === undefined
      ? ''
      : ` — ${pkg} is installed, but its ${file} is not there: build it first, or export its source`
  }
}

/** Each file an `exports` entry may lead to, whatever the condition. */
function targets(entry: unknown): string[] {
  if (typeof entry === 'string') return [entry]
  return entry !== null && typeof entry === 'object' ? Object.values(entry).flatMap(targets) : []
}

/**
 * A failed load always throws a user error: a config's own throw is the
 * config's to fix, not a vx bug to report. Its line stands in for the stack.
 */
function loadFailure(err: unknown, configPath: string, kind: string): unknown {
  const user = configLoadError(err, configPath, kind)
  if (user !== null) return user
  if (isUserError(err)) return err
  if (err !== null && typeof err === 'object' && typeof (err as Error).message === 'string') {
    const user = new UserError(
      `${kind} config ${configPath} threw: ${thrownLine(err as Error, configPath)}${causeLines(err as Error, configPath)}`,
      'VX_E_CONFIG',
    )
    // The thrown error, stack and all, for an embedder of the loader.
    user.cause = err
    return user
  }
  return new UserError(thrownValueMessage(kind, configPath, Bun.inspect(err, { compact: true })))
}

const VX_SRC = `${path.resolve(import.meta.dir, '..')}${path.sep}`

/** Whether the innermost frame of `err` with a file is outside vx's own source. */
function thrownByConfig(err: unknown): boolean {
  const stack = (err as { stack?: unknown } | null)?.stack
  if (typeof stack !== 'string') return false
  for (const line of stack.split('\n')) {
    const at = /^\s+at .*?\(?((?:file:\/\/)?\/[^()]*?):\d+:\d+\)?$/.exec(line)
    if (at !== null) return !at[1]!.replace(/^file:\/\//, '').startsWith(VX_SRC)
  }
  return false
}

/** A thrown error's message and where it was thrown. */
function thrownLine(err: Error, configPath: string): string {
  const stack = String(err.stack ?? '')
  // A cause rebuilt from the config worker carries its stack alone.
  const message =
    err.message !== ''
      ? err.message
      : (/^[\w$.]+: (.*)$/.exec(stack.split('\n')[0] ?? '')?.[1] ?? stack.split('\n')[0] ?? '')
  const at = throwSite(stack, configPath)
  return `${message}${at === undefined ? '' : ` (at ${at})`}`
}

/**
 * Each `cause` under a wrapped throw, which holds the real reason. Bounded; a
 * repeated cause ends the chain.
 */
function causeLines(err: Error, configPath: string): string {
  let out = ''
  const seen = new Set<unknown>([err])
  for (
    let c = err.cause, depth = 0;
    c !== undefined && c !== null && !seen.has(c) && depth < 8;
    c = c instanceof Error ? c.cause : undefined, depth++
  ) {
    seen.add(c)
    out += `; caused by: ${c instanceof Error ? thrownLine(c, configPath) : Bun.inspect(c, { compact: true })}`
  }
  return out
}

/**
 * Where a throw came from: its first frame that names a file, and the
 * config's own line that led there when that is another.
 */
function throwSite(stack: string, configPath: string): string | undefined {
  // vx's own frames (the process.exit guard) are not where the config went wrong.
  const sites = [...stack.matchAll(/^\s+at (?:.*\()?(\/[^()\n]+:\d+:\d+)\)?$/gm)]
    .map((m) => m[1]!.replace(BUST_QUERY, ''))
    .filter((s) => !s.startsWith(VX_SRC))
  const own = sites.find((s) => s.startsWith(`${configPath}:`))
  if (sites[0] === undefined || own === undefined || own === sites[0]) return sites[0] ?? own
  return `${sites[0]}, from ${own}`
}

// A module several configs import evaluates once, so a config that changed it
// handed the change to later configs (b locked `echo a,b` beside a, `echo b`
// alone). So before any config evaluates, the round imports each local module
// more than one first load reaches statically, in reach order, notes its
// exports, and refuses a change to them once every config has loaded.
interface ModuleWatch {
  /** Each shared module, its namespace, its state before any config ran, and its importers. */
  modules: Array<{ file: string; ns: object; state: ExportState; owners: string[] }>
  /** First loads whose unprovided imports, closure included, were refused here already. */
  checked: Set<string>
  /** The classes the workspace's own files define (`exportState`). */
  classes: readonly string[]
}

async function watchSharedModules(
  prepared: ReadonlyArray<{ configPath: string; bytes: Uint8Array }>,
  reads: SharedReads,
): Promise<ModuleWatch> {
  const statics = await Promise.all(
    prepared.map(async ({ configPath, bytes }) => {
      if (loadedConfigs.has(configPath)) return undefined
      const text = new TextDecoder().decode(bytes)
      // No local import, no module to share: its own load checks it, as before.
      if (!mayImportLocal(text)) return undefined
      const own = new Set<string>()
      try {
        refuseUnprovided(text, configPath, configPath, 'Project')
        await refuseUnprovidedClosure(text, configPath, 'Project', reads, own)
      } catch {
        // Its own load throws the same refusal, in order.
        return undefined
      }
      return own
    }),
  )
  const checked = new Set<string>()
  const owners = new Map<string, string[]>()
  prepared.forEach(({ configPath }, i) => {
    const own = statics[i]
    if (own === undefined) return
    checked.add(configPath)
    for (const file of own) {
      if (!SHARED.test(file)) continue
      const list = owners.get(file)
      if (list === undefined) owners.set(file, [configPath])
      else list.push(configPath)
    }
  })
  const modules: ModuleWatch['modules'] = []
  const shared = [...owners].filter(([file, list]) => list.length > 1 && !/[\\?]/.test(file))
  if (shared.length === 0) return { modules, checked, classes: [] }
  const classes = [...new Set(reads.own.flatMap(classNames))]
  const loaded: Array<[string, object, string[]]> = []
  const unguard = guardExit()
  const budget = evalBudgetMs()
  try {
    for (const [file, list] of shared) {
      let timer: ReturnType<typeof setTimeout> | undefined
      // A module that throws or never settles is left to the configs that
      // import it, which report it as their own load does.
      const ns = await Promise.race([
        import(file).catch(() => null) as Promise<object | null>,
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), budget)
        }),
      ])
      clearTimeout(timer)
      if (ns === undefined) break
      if (ns !== null) loaded.push([file, ns, list])
    }
  } finally {
    unguard()
  }
  // Noted once all are imported: a shared module that changes another as
  // it evaluates does so in every round alike.
  for (const [file, ns, list] of loaded)
    modules.push({ file, ns, state: exportState(ns, classes), owners: list })
  return { modules, checked, classes }
}

interface ChangedModule {
  file: string
  exports: string[]
  owners: string[]
}

function sharedModulesChanged(watch: ModuleWatch): Record<'own' | 'kept', ChangedModule[]> {
  const out: Record<'own' | 'kept', ChangedModule[]> = { own: [], kept: [] }
  for (const { file, ns, state, owners } of watch.modules) {
    const now = exportState(ns, watch.classes)
    for (const part of ['own', 'kept'] as const) {
      const exports = changedExports(state, now, part)
      if (exports.length > 0) out[part].push({ file, exports, owners })
    }
  }
  return out
}

/**
 * Refuses a change to an object of a package's class that another config read.
 * From outside, a schema filling its own cache and a flag builder taking a flag
 * look alike, so each config that shares one is evaluated again alone: only one
 * whose value then differs had read another's change.
 */
async function refuseReadChange(
  changed: readonly ChangedModule[],
  watch: ModuleWatch,
  inRound: ReadonlyMap<string, ProjectConfig>,
): Promise<void> {
  const owners = [...new Set(changed.flatMap((m) => m.owners))]
  // Imported first, as the round did.
  const files = watch.modules.map((m) => m.file)
  // Last first: what a closure keeps cannot be put back, and in the round's own
  // order a config would find it as it did there.
  const alone = (await evaluateAlone(owners.toReversed(), files, watch.classes)).toReversed()
  // Parsed first: a parse moves integer-like keys, as the round's copy did.
  const same = (owner: string, { json }: (typeof alone)[number]): boolean =>
    json !== undefined && JSON.stringify(JSON.parse(json)) === JSON.stringify(inRound.get(owner))
  for (const [i, owner] of owners.entries()) {
    // What a closure keeps is not put back between two configs, so a difference
    // is asked again in a worker nothing ran in.
    if (same(owner, alone[i]!)) continue
    if (same(owner, (await evaluateAlone([owner], files, watch.classes))[0]!)) continue
    const read = changed.filter((m) => m.owners.includes(owner))
    for (const shared of read)
      for (const by of shared.owners)
        if (by !== owner && alone[owners.indexOf(by)]!.kept.includes(shared.file))
          throw sharedModuleRefused(shared, by)
    throw sharedModuleRefused(read[0]!)
  }
}

function sharedModuleRefused(
  shared: { file: string; exports: readonly string[] },
  configPath?: string,
): UserError {
  const what = shared.exports.map((e) => `export ${e}`).join(', ')
  return new UserError(
    `${configPath ?? 'a project config'} changed ${what} of ${shared.file} while it was evaluated, and another project config imports that module: configs share one evaluation of it, so what they read from it depended on which loaded first; build a config's own value (\`[...list, x]\`, \`{ ...preset }\`) instead of changing a shared one`,
  )
}

/**
 * Evaluate many configs: bytes read in parallel, then each evaluated in order,
 * so a failure names the first broken file. Only `vx lock` evaluates.
 *
 * Each runs with the workspace root as `process.cwd()`, or the lock depended on
 * where `vx lock` ran. Not the project's dir: the cwd is the process's and
 * loads overlap.
 */
const LOAD_WIDTH = 128

export async function loadProjectConfigs(
  configPaths: readonly string[],
  root?: string,
  /** 1 takes them strictly in order: what a module counts up is the same each time. */
  width = LOAD_WIDTH,
): Promise<ProjectConfig[]> {
  const prepared = await Promise.all(
    configPaths.map(async (configPath) => ({
      configPath,
      bytes: await Bun.file(configPath)
        .bytes()
        .catch((err: unknown) => unreadable(err, configPath)),
    })),
  )
  let builtins: BuiltinSnapshot | undefined
  let watch: ModuleWatch | undefined
  let env: Readonly<Record<string, string | undefined>> = {}
  let cwd = ''
  let invokedIn = ''
  let invokedPwd: string | undefined
  let umask = -1
  let unredirect: (() => void) | undefined
  let unredirectFd: (() => void) | undefined
  // More than one evaluation in flight: a change seen after one load may
  // be another's.
  let overlapping = false
  const reads = sharedReads()
  // A package may keep state of its own on `globalThis` as it loads, for a
  // second copy of itself to find: a file of one names the key, and no config
  // and no file one imports does. A key no file spells may be a config's.
  const packageNames = packagesNaming(root ?? process.cwd())
  const packageGlobal = (key: string): boolean =>
    packageNames(key) &&
    !reads.own.some((text) => text.includes(key)) &&
    !prepared.some(({ bytes }) =>
      Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length).includes(key),
    )
  const loadOne = async (entry: (typeof prepared)[number]): Promise<ProjectConfig> => {
    const { configPath, bytes } = entry
    // A repeat load re-evaluates in a worker: the bust cannot reach the import
    // closure (config-eval.ts).
    const repeat = loadedConfigs.has(configPath)
    loadedConfigs.add(configPath)
    if (repeat) {
      const text = new TextDecoder().decode(bytes)
      refuseUnprovided(text, configPath, configPath, 'Project')
      await refuseUnprovidedClosure(text, configPath, 'Project', reads)
    }
    const mod = repeat
      ? await evaluateConfigFresh(configPath).catch((err: unknown) => {
          throw loadFailure(err, configPath, 'Project')
        })
      : await loadDefaultExport(
          configPath,
          'Project',
          bytes,
          undefined,
          reads,
          watch?.checked.has(configPath),
        )
    // Before anything reads through them: a replaced `Array.prototype.includes`
    // turned the JSON-data walk's own check into "a cyclic reference".
    const changed = repeat
      ? []
      : [
          ...restoreBuiltins(builtins, overlapping, packageGlobal),
          // Overlapping, the env is checked once at the round's end: after
          // every load it was 15-25 µs a config.
          ...(overlapping ? [] : restoreEnv(env)),
          ...restoreCwd(cwd),
          // Alone in the round, nothing else reads the umask now; beside other
          // loads it is read once they are done (`currentUmask`).
          ...(overlapping ? [] : restoreUmask(umask)),
        ]
    // Loads overlap, so another config's change can surface here: the round
    // finds the config that made it.
    if (changed.length > 0) {
      throw overlapping ? new ChangedInRound(changed) : builtinsChanged(changed, configPath)
    }
    assertDefaultObject(mod, 'Project', configPath)
    // What JSON cannot carry is refused on the live object: the copy below
    // would drop it unseen.
    const [nonJson] = nonJsonPaths(mod)
    if (nonJson !== undefined) throw new UserError(nonJsonMessage(configPath, nonJson))
    // A tree of its own: the module object shares what the config shares (one
    // preset task in two configs), so an in-place `project` hook edited them
    // all. A config is JSON data, so the copy loses nothing.
    const copy = JSON.parse(JSON.stringify(mod)) as ProjectConfig
    // Validation runs on the copy every reader gets, so errors are identical in
    // process or in a worker. On the live object, a getter or Proxy answered
    // the check one value and the copy another (`outputs.files:
    // ['../victim/**']` reached the lock).
    validateProjectConfig(copy, configPath, configPath, true)
    return copy
  }
  const into = root ?? process.cwd()
  if (prepared.length > 0) await enterRoot(into)
  // One worker for every repeat load in this round, however many there are.
  const endRound = beginEvalRound()
  try {
    // `LOAD_WIDTH` imports at a time: serial put 1,000 cold configs at ~160 ms
    // against ~60 at 64. The width also bounds open files under macOS's
    // 256-descriptor default. The error thrown is the first in order.
    const results: Array<ProjectConfig | { failed: unknown }> = []
    if (prepared.length > 0) {
      unredirect = stdoutToStderr()
      unredirectFd = fdOneToStderr()
      builtins = builtinSnapshot()
      invokedIn = process.cwd()
      invokedPwd = process.env['PWD']
      if (root !== undefined && root !== invokedIn) process.chdir(root)
      cwd = process.cwd()
      // A config reading `PWD` saw the caller's directory, so `vx lock` in
      // a subdirectory wrote another lock: `PWD` names the cwd it runs in.
      process.env['PWD'] = cwd
      env = { ...process.env }
      umask = currentUmask()
    }
    if (prepared.length > 1) watch = await watchSharedModules(prepared, reads)
    overlapping = prepared.length > 1
    let next = 0
    const lane = async (): Promise<void> => {
      while (next < prepared.length) {
        const i = next++
        results[i] = await loadOne(prepared[i]!).catch((err: unknown) => ({ failed: err }))
      }
    }
    await Promise.all(Array.from({ length: Math.min(width, prepared.length) }, lane))
    let first: { failed: unknown } | undefined
    for (const r of results) if ('failed' in r) first ??= r
    const changed =
      prepared.length > 0
        ? [
            ...restoreBuiltins(builtins, false, packageGlobal),
            ...restoreEnv(env),
            ...restoreCwd(cwd),
            ...restoreUmask(umask),
          ]
        : []
    // Overlapping loads check most built-ins and the env only here, so a change
    // one config made may have broken another's load: refused first.
    const changedInRound =
      first?.failed instanceof ChangedInRound
        ? first.failed.changed
        : overlapping && changed.length > 0
          ? changed
          : undefined
    if (changedInRound !== undefined) {
      for (const { configPath } of prepared) {
        const own = (await builtinsChangedBy(configPath)).filter((c) => {
          const key = /^globalThis\.(?:Symbol\((.*)\)|(.*))$/s.exec(c)
          return key === null || !packageGlobal(key[1] ?? key[2]!)
        })
        // The blaming worker is gone, so this thread reads alone; a worker over
        // its budget never put the umask back.
        restoreUmask(umask)
        if (own.length > 0) throw builtinsChanged(own, configPath)
      }
      throw builtinsChanged(changedInRound)
    }
    if (first !== undefined) {
      const refused = results.flatMap((r) =>
        'failed' in r && isUserError(r.failed) ? [r.failed] : [],
      )
      throw refused.length > 1 && refused[0] === first.failed
        ? new ConfigsRefused(refused)
        : first.failed
    }
    // One load in the round, in the worker (a repeat load), is the one
    // that moved it: the worker no longer reads the umask to say so.
    if (changed.length > 0)
      throw builtinsChanged(changed, prepared.length === 1 ? prepared[0]!.configPath : undefined)
    const moved = watch === undefined ? undefined : sharedModulesChanged(watch)
    const shared = moved?.own[0]
    if (shared !== undefined) {
      for (const { configPath } of prepared) {
        if (!shared.owners.includes(configPath)) continue
        const own = await modulesChangedBy(configPath, [shared.file], watch!.classes)
        restoreUmask(umask)
        if (own.length > 0) throw sharedModuleRefused(shared, configPath)
      }
      throw sharedModuleRefused(shared)
    }
    if (moved !== undefined && moved.kept.length > 0) {
      const inRound = new Map(
        prepared.map(({ configPath }, i) => [configPath, results[i] as ProjectConfig]),
      )
      await refuseReadChange(moved.kept, watch!, inRound)
      restoreUmask(umask)
    }
    return results as ProjectConfig[]
  } finally {
    if (invokedIn !== '' && process.cwd() !== invokedIn) process.chdir(invokedIn)
    if (invokedIn !== '') {
      if (invokedPwd === undefined) delete process.env['PWD']
      else process.env['PWD'] = invokedPwd
    }
    unredirectFd?.()
    unredirect?.()
    endRound()
    if (prepared.length > 0) leaveRoot()
  }
}

/**
 * Rounds in one process share its cwd, `PWD` and env: rounds for one root
 * overlap, one for another root waits until they end. Two runs of different
 * workspaces in one process (the API) moved each other's cwd mid-evaluation,
 * and both were refused as a config's chdir.
 */
let roundRoot = ''
let roundsIn = 0
let roundsOut = Promise.withResolvers<void>()

async function enterRoot(root: string): Promise<void> {
  while (roundsIn > 0 && roundRoot !== root) await roundsOut.promise
  if (roundsIn++ === 0) {
    roundRoot = root
    roundsOut = Promise.withResolvers<void>()
  }
}

function leaveRoot(): void {
  if (--roundsIn === 0) roundsOut.resolve()
}

/**
 * Every route to fd 1 goes to stderr while configs evaluate in process; returns
 * the release. A verb's stdout is its output, and a config's `console.log` came
 * out ahead of `vx show --format json`. Taken before the round's built-in
 * snapshot, released after its check.
 *
 * Counted, since rounds overlap: a second install over the first moved
 * `Bun.write` and `console` under the first snapshot, and out-of-order undos
 * left a redirect in place. First taker installs, last release restores.
 */
let redirectHolders = 0
let undoRedirect = (): void => {}
/**
 * Bun's own console, taken at load: the one a round finds may be a plugin's,
 * with no `Console`.
 */
const bunConsole = globalThis.console as typeof console & { Console?: typeof console.Console }
let stderrConsole: typeof console | undefined
const BUILT_ON_READ: ReadonlySet<PropertyKey> = new Set(['Console', '_stdout', '_stderr'])

/**
 * A stderr console built on first call: loading `node:console` costs ~4 ms, and
 * configs seldom print.
 */
function redirectedConsole(): typeof console {
  const real = (): Record<PropertyKey, (...a: unknown[]) => unknown> =>
    (stderrConsole ??= Object.assign(new bunConsole.Console!(process.stderr, process.stderr), {
      // Bun's console adds `write`, which a constructed Console lacks.
      write: (...data: string[]) => {
        const text = data.join('')
        process.stderr.write(text)
        return text.length
      },
    })) as unknown as Record<PropertyKey, (...a: unknown[]) => unknown>
  const facade = {}
  for (const key of [...Reflect.ownKeys(bunConsole), 'write']) {
    // Read through the real one when read: even their descriptors build a
    // module or a stream (~17 ms together, Bun 1.4.2).
    if (BUILT_ON_READ.has(key)) {
      Object.defineProperty(facade, key, { get: () => real()[key], configurable: true })
      continue
    }
    const own = Object.getOwnPropertyDescriptor(bunConsole, key)
    Object.defineProperty(
      facade,
      key,
      own === undefined || typeof own.value === 'function'
        ? {
            value: (...args: unknown[]) => real()[key]!(...args),
            writable: true,
            configurable: true,
          }
        : own,
    )
  }
  return facade as typeof console
}

/**
 * Every JS route to stdout goes to stderr until the release; `ui.data` alone
 * still writes there, through `REAL_STDOUT_WRITE`. Under `--format json` for the whole
 * verb: a plugin hook's `console.log` came out ahead of the document.
 */
export function stdoutToStderr(): () => void {
  if (redirectHolders++ === 0) undoRedirect = installRedirect()
  return () => {
    if (--redirectHolders === 0) undoRedirect()
  }
}

/**
 * fd 1 itself pointed at stderr while project configs evaluate; returns the
 * release. The JS routes cannot reach the rest: a copied `writeSync`,
 * `writeFileSync('/dev/stdout')`, a spawned child. Only `vx lock` evaluates
 * project configs, so a run never binds libc for this. The worker shares the
 * descriptor table. Counted like the redirect. Without libc, the JS routes
 * alone.
 */
let fdHolders = 0
let undoFdRedirect = (): void => {}

function fdOneToStderr(): () => void {
  if (fdHolders++ === 0) undoFdRedirect = swapFdOne()
  return () => {
    if (--fdHolders === 0) undoFdRedirect()
  }
}

interface FdCalls {
  dup: (fd: number) => number
  dup2: (from: number, to: number) => number
  close: (fd: number) => number
}
let fdCalls: FdCalls | null | undefined

/** libc's `dup`, `dup2` and `close`, bound once (~0.7 ms); null where libc will not load. */
function boundFdCalls(): FdCalls | null {
  if (fdCalls !== undefined) return fdCalls
  fdCalls = null
  try {
    // Loaded here, not with the module: every run loads this module.
    const { dlopen, FFIType } = require('bun:ffi') as typeof import('bun:ffi')
    const fd = { args: [FFIType.i32], returns: FFIType.i32 } as const
    // glibc's soname; musl's loader answers any `libc.` name with itself.
    fdCalls = dlopen(process.platform === 'darwin' ? '/usr/lib/libSystem.B.dylib' : 'libc.so.6', {
      dup: fd,
      close: fd,
      dup2: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    }).symbols
  } catch {}
  return fdCalls
}

function swapFdOne(): () => void {
  const calls = boundFdCalls()
  if (calls === null) return () => {}
  const saved = calls.dup(1)
  if (saved < 0) return () => {}
  if (calls.dup2(2, 1) < 0) {
    calls.close(saved)
    return () => {}
  }
  return () => {
    calls.dup2(saved, 1)
    calls.close(saved)
  }
}

function installRedirect(): () => void {
  const out = process.stdout
  const ownWrite = Object.getOwnPropertyDescriptor(out, 'write')
  const ownConsole = globalThis.console
  const bun = Bun as { write: typeof Bun.write }
  const ownBunWrite = Bun.write
  const ownWriter = Object.getOwnPropertyDescriptor(Bun.stdout, 'writer')
  const real = out.write
  out.write = Object.assign(
    (...args: Parameters<typeof process.stderr.write>) => process.stderr.write(...args),
    {
      [REAL_STDOUT_WRITE]:
        (real as { [REAL_STDOUT_WRITE]?: typeof real })[REAL_STDOUT_WRITE] ?? real,
    },
  ) as typeof out.write
  bun.write = ((dest: unknown, ...rest: unknown[]) =>
    (ownBunWrite as (...a: unknown[]) => Promise<number>)(
      dest === Bun.stdout ? Bun.stderr : dest,
      ...rest,
    )) as typeof Bun.write
  ;(Bun.stdout as { writer: typeof Bun.stdout.writer }).writer = ((
    ...args: Parameters<typeof Bun.stderr.writer>
  ) => Bun.stderr.writer(...args)) as typeof Bun.stdout.writer
  globalThis.console = redirectedConsole()
  return () => {
    if (ownWrite === undefined) delete (out as { write?: unknown }).write
    else Object.defineProperty(out, 'write', ownWrite)
    bun.write = ownBunWrite
    if (ownWriter === undefined) delete (Bun.stdout as { writer?: unknown }).writer
    else Object.defineProperty(Bun.stdout, 'writer', ownWriter)
    globalThis.console = ownConsole
  }
}

/**
 * Built-in prototypes a config's object is read through: a config setting
 * `Object.prototype.exec` gave every other task that command, under a key that
 * never saw it. A first load runs in process, so the round compares them before
 * and after, restores what changed, and refuses.
 */
// `Bun` and `Bun.hash` are what vx runs on: `Bun.hash.xxHash3 = () => 7n` gave
// every task the same key.
const WATCHED_BUILTINS: ReadonlyArray<readonly [string, object]> = WATCHED_BUILTIN_NAMES.map(
  (name) =>
    [
      name,
      name
        .split('.')
        .reduce<unknown>(
          (o, k) => (o === globalThis && k === 'Bun' ? Bun : (o as Record<string, unknown>)[k]),
          globalThis,
        ) as object,
    ] as const,
)

// The check reads through these, taken with the round's snapshot before any
// config runs: `Reflect.ownKeys = () => []` blinded it. Each round keeps its
// own. Indexed loops only (a replaced `forEach` skipped them).
interface Primitives {
  ownKeys: typeof Reflect.ownKeys
  descriptorOf: typeof Object.getOwnPropertyDescriptor
  defineOwn: typeof Object.defineProperty
  deleteOwn: typeof Reflect.deleteProperty
  hasOwn: typeof Object.hasOwn
  same: typeof Object.is
  keyName: typeof String
}

interface OwnProperties {
  keys: PropertyKey[]
  descriptors: PropertyDescriptor[]
}

interface BuiltinSnapshot {
  readonly prims: Primitives
  /** Undefined for a watched name the snapshot leaves out. */
  readonly props: readonly (OwnProperties | undefined)[]
}

/**
 * The members of `Bun` vx reads, which the workspace config's guard checks; of
 * the rest only keys and order. Some members build on first read (`postgres`
 * loads `bun:sql`, 3.4 ms), and a full read was ~5 ms of a 45 ms no-op. Held to
 * every `Bun.<name>` in `src/` by tests/workspace-guard-bun.test.ts.
 */
const BUN_MEMBERS_VX_READS: readonly PropertyKey[] = [
  'Archive',
  'BuildMetafile',
  'BunFile',
  'CryptoHasher',
  'Glob',
  'JSONC',
  'Subprocess',
  'TOML',
  'Transpiler',
  'YAML',
  'build',
  'color',
  'concatArrayBuffers',
  'connect',
  'deepEquals',
  'env',
  'file',
  'gunzipSync',
  'hash',
  'inspect',
  'listen',
  'main',
  'nanoseconds',
  'pathToFileURL',
  'plugin',
  'randomUUIDv7',
  'resolveSync',
  'revision',
  'secrets',
  'semver',
  'serve',
  'sleep',
  'sleepSync',
  'spawn',
  'spawnSync',
  'stderr',
  'stdout',
  'stringWidth',
  'stripANSI',
  'unsafe',
  'version',
  'which',
  'write',
  'zstdCompress',
  'zstdCompressSync',
  'zstdDecompress',
  'zstdDecompressSync',
]

/** A descriptor the snapshot did not read. */
const UNREAD: PropertyDescriptor = Object.freeze({})

function builtinSnapshot(leaveOut?: string, onlyBunMembersVxReads = false): BuiltinSnapshot {
  const prims: Primitives = {
    ownKeys: Reflect.ownKeys,
    descriptorOf: Object.getOwnPropertyDescriptor,
    defineOwn: Object.defineProperty,
    deleteOwn: Reflect.deleteProperty,
    hasOwn: Object.hasOwn,
    same: Object.is,
    keyName: String,
  }
  const props: (OwnProperties | undefined)[] = []
  for (let i = 0; i < WATCHED_BUILTINS.length; i++) {
    if (WATCHED_BUILTINS[i]![0] === leaveOut) {
      props[i] = undefined
      continue
    }
    const proto = WATCHED_BUILTINS[i]![1]
    const keys = prims.ownKeys(proto)
    const descriptors: PropertyDescriptor[] = []
    const narrow = onlyBunMembersVxReads && proto === Bun
    for (let j = 0; j < keys.length; j++) {
      const key = keys[j]!
      descriptors[j] =
        narrow && !BUN_MEMBERS_VX_READS.includes(key) ? UNREAD : prims.descriptorOf(proto, key)!
    }
    props[i] = { keys, descriptors }
  }
  return { prims, props }
}

/**
 * Same keys, order and descriptors: nothing to restore. Read by position, the
 * common case is fast (the full check was ~0.1 ms a config).
 */
function unchanged(
  p: Primitives,
  proto: object,
  keys: readonly PropertyKey[],
  was: OwnProperties,
): boolean {
  if (keys.length !== was.keys.length) return false
  for (let j = 0; j < keys.length; j++) {
    const key = keys[j]!
    if (key !== was.keys[j]) return false
    const prior = was.descriptors[j]!
    if (prior === UNREAD) continue
    if (!sameDescriptor(p, prior, p.descriptorOf(proto, key)!)) return false
  }
  return true
}

/** A change seen by one of several overlapping loads; the round names its config. */
class ChangedInRound {
  constructor(readonly changed: readonly string[]) {}
}

/** Without `configPath`, no config alone was found to make the change. */
function builtinsChanged(changed: readonly string[], configPath?: string): UserError {
  const who = configPath === undefined ? 'a project config' : configPath
  const env =
    (changed.some((c) => c.startsWith('process.env.'))
      ? '; a task gets an env var through `inputs.env`, `exec.env.passThrough` or `exec.env.define`'
      : '') +
    (changed.some((c) => c.startsWith('process.cwd'))
      ? '; a task runs in its project directory, and `cd <dir> && …` in `exec.command` moves it'
      : '') +
    (changed.some((c) => c.startsWith('process.umask'))
      ? '; a task sets its own with `umask <mode> && …` in `exec.command`'
      : '') +
    (changed.some((c) => c.startsWith('globalThis.'))
      ? '; a constant configs share goes in a module each one imports'
      : '')
  return new UserError(
    `${who} changed ${changed.join(', ')} while it was evaluated — a config must not change the built-ins vx runs on: other configs are read through them and cache keys are made with them${env}`,
  )
}

/**
 * Built-ins checked after each of several overlapping loads: the ones the
 * loader reads between loads. The rest are checked once at the round's end (all
 * after every load was ~73 µs a config). A lone load checks all. By index: a
 * `Set` lookup is one a config can replace.
 */
const EVERY_LOAD: readonly boolean[] = WATCHED_BUILTINS.map(([name]) =>
  [
    'Object.prototype',
    'JSON',
    'Promise.prototype',
    'Map.prototype',
    'Set.prototype',
    'Bun.hash',
  ].includes(name),
)

/** Puts back what changed since `before`, naming each property it put back. */
function restoreBuiltins(
  before: BuiltinSnapshot | undefined,
  everyLoadOnly = false,
  mayAdd?: (key: string) => boolean,
): string[] {
  const changed: string[] = []
  if (before === undefined) return changed
  const p = before.prims
  for (let i = 0; i < WATCHED_BUILTINS.length; i++) {
    const name = WATCHED_BUILTINS[i]![0]
    if (everyLoadOnly && !EVERY_LOAD[i]) continue
    const proto = WATCHED_BUILTINS[i]![1]
    const was = before.props[i]
    if (was === undefined) continue
    const keys = p.ownKeys(proto)
    if (unchanged(p, proto, keys, was)) continue
    // Slow path, a change only: a linear lookup keeps it off `Map`.
    for (let j = 0; j < keys.length; j++) {
      const key = keys[j]!
      let prior: PropertyDescriptor | undefined
      for (let k = 0; k < was.keys.length; k++) {
        if (was.keys[k] === key) {
          prior = was.descriptors[k]
          break
        }
      }
      if (prior === UNREAD) continue
      if (prior !== undefined && sameDescriptor(p, prior, p.descriptorOf(proto, key)!)) continue
      if (prior === undefined && name === 'globalThis' && mayAdd !== undefined) {
        const said = typeof key === 'symbol' ? (key.description ?? '') : p.keyName(key)
        if (mayAdd(said)) continue
      }
      changed[changed.length] = name + '.' + p.keyName(key)
      if (prior === undefined) p.deleteOwn(proto, key)
      else p.defineOwn(proto, key, prior)
    }
    for (let k = 0; k < was.keys.length; k++) {
      const key = was.keys[k]!
      if (p.hasOwn(proto, key)) continue
      changed[changed.length] = name + '.' + p.keyName(key)
      // An unread member cannot be put back as it was; it is refused all the same.
      if (was.descriptors[k] !== UNREAD) p.defineOwn(proto, key, was.descriptors[k]!)
    }
  }
  return changed
}

/**
 * A first load's `process.env.X = …` reached other tasks' `passThrough` and
 * vx's own `VX_*` reads, while a worker load did not: two environments by load
 * order. Assigned back (`process.env` refuses `defineProperty`).
 */
function restoreEnv(before: Readonly<Record<string, string | undefined>>): string[] {
  const changed: string[] = []
  const live = process.env
  for (const key of Object.keys(live)) {
    if (live[key] === before[key]) continue
    changed.push(`process.env.${key}`)
    if (key in before) live[key] = before[key]
    else delete live[key]
  }
  for (const key of Object.keys(before)) {
    if (!(key in live)) {
      changed.push(`process.env.${key}`)
      live[key] = before[key]
    }
  }
  return changed
}

/**
 * A config's `process.chdir()` moved every relative path vx resolves after it.
 * Restored and named.
 */
function restoreCwd(before: string): string[] {
  const proc = globalThis.process
  if (before === '' || proc.cwd() === before) return []
  proc.chdir(before)
  return ['process.cwd (a chdir)']
}

/**
 * A config's `process.umask()` set the mode of every file written after
 * (artifacts and outputs landed `000`). Restored and named.
 */
function currentUmask(): number {
  const proc = globalThis.process as { umask?: (mask?: number) => number }
  if (typeof proc.umask !== 'function') return -1
  // Bun reads it by setting 0 and restoring (four workers at once left 0), so
  // it is read on this thread only, never while the config worker evaluates.
  return proc.umask()
}

function restoreUmask(before: number): string[] {
  if (before === -1 || currentUmask() === before) return []
  ;(globalThis.process as { umask: (mask: number) => number }).umask(before)
  return ['process.umask']
}

function sameDescriptor(p: Primitives, a: PropertyDescriptor, b: PropertyDescriptor): boolean {
  return (
    // `globalThis.NaN` is watched, and NaN !== NaN.
    p.same(a.value, b.value) &&
    a.get === b.get &&
    a.set === b.set &&
    a.writable === b.writable &&
    a.enumerable === b.enumerable &&
    a.configurable === b.configurable
  )
}

export async function loadProjectConfig(configPath: string): Promise<ProjectConfig> {
  const [config] = await loadProjectConfigs([configPath])
  return config!
}

/** When this process first began loading each workspace config, in ms. */
const workspaceLoadedAt = new Map<string, number>()

/**
 * A repeat load (`vx watch`, a plugin verb) busts the workspace config's URL,
 * but Bun serves its imports from the registry: an edited local plugin silently
 * kept its first version. Bun cannot re-evaluate, so the load is refused,
 * naming the file. Only a repeat load pays for the walk.
 */
async function refuseStaleWorkspaceImports(configPath: string, since: number): Promise<void> {
  for (const file of await configImports(configPath)) {
    let mtime: number
    try {
      mtime = statSync(file).mtimeMs
    } catch {
      continue
    }
    // `since` is whole milliseconds and an mtime is not: a write in the load's
    // first millisecond read as changed (the control reload refused one run in
    // ten). An edit inside it is one the load may have read anyway.
    if (Math.floor(mtime) > since) {
      // The walk names real paths: a root reached through a symlink (macOS's
      // temp dir) named `../target/helper.mjs` from the link.
      const real = realpathSync(configPath)
      const root = workspaceRootOf(real)
      throw new UserError(
        `${path.relative(root, real)} imports ${path.relative(root, file)}, which changed after this process loaded it; a running process cannot evaluate an imported module again — restart it to apply the edit`,
      )
    }
  }
}

/**
 * Find and load `.vx/workspace.{ts,mts,js,mjs,cts,cjs}` at the root; null when
 * absent. Validates and throws a `UserError` on malformed input.
 */
export async function loadWorkspaceConfig(root: string): Promise<WorkspaceConfig | null> {
  // The root lookup already probed for it (principle 9): read what it
  // found. A file gone since (a `vx watch` cycle after a rename) is probed for.
  const found = await workspaceFile(path.resolve(root))
  const known =
    found !== null && workspaceRootOf(found) === path.resolve(root)
      ? await Bun.file(found)
          .bytes()
          .then(
            (bytes) => ({ configPath: found, bytes }),
            () => null,
          )
      : null
  const candidates =
    known !== null
      ? [known]
      : found === null
        ? []
        : WORKSPACE_CONFIG_FILENAMES.map((f) => ({ configPath: path.join(root, f), bytes: null }))
  for (const candidate of candidates) {
    const { configPath } = candidate
    const bytes = candidate.bytes ?? (await readOnce(undefined, configPath))
    if (bytes === null) continue
    const since = workspaceLoadedAt.get(configPath)
    if (since !== undefined) await refuseStaleWorkspaceImports(configPath, since)
    const startedAt = Date.now()
    // The same guard as a project config's first load: the workspace config
    // runs in process too. Its globals are left out: it loads first in every
    // run, so none depends on load order, and plugins' tests hand state through
    // them.
    const unredirect = stdoutToStderr()
    const builtins = builtinSnapshot('globalThis', true)
    const env = { ...process.env }
    const cwd = process.cwd()
    const umask = currentUmask()
    let mod: WorkspaceConfig
    try {
      mod = (await loadDefaultExport(
        configPath,
        'Workspace',
        bytes,
        // Every load: a repeat (after the CLI's selection pass) must get the
        // same plugin instances.
        path.resolve(root),
      )) as WorkspaceConfig
    } finally {
      const changed = [
        ...restoreBuiltins(builtins),
        ...restoreEnv(env),
        ...restoreCwd(cwd),
        ...restoreUmask(umask),
      ]
      unredirect()
      // eslint-disable-next-line no-unsafe-finally -- the refusal outranks the load's own error
      if (changed.length > 0) throw builtinsChanged(changed, configPath)
    }
    // Checked again once awaited: a Promise default passed the first check, and
    // `Promise.resolve(null)` crashed the validator.
    try {
      assertDefaultObject(mod, 'Workspace', configPath)
      validateWorkspace(mod, configPath)
    } catch (err) {
      // The schema reads the live object (plugins are code, so no JSON rule
      // precedes it): a getter or proxy trap of the config's own that threw
      // there was vx's stack and "bug in vx". A throw from vx's own frame
      // stays one.
      throw isUserError(err) || !thrownByConfig(err)
        ? err
        : loadFailure(err, configPath, 'Workspace')
    }
    // `find`, not `some`, which steps over a hole (`[a(), , b()]`).
    if ((mod.plugins?.findIndex(isSkippedPlugin) ?? -1) >= 0)
      mod = { ...mod, plugins: mod.plugins!.filter((p) => !isSkippedPlugin(p)) }
    // Set by a load that succeeded: a failed one may have left nothing in
    // the registry, and its fix must not be refused.
    if (since === undefined) workspaceLoadedAt.set(configPath, startedAt)
    return mod
  }
  return null
}
