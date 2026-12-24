// package.json scripts → vx tasks: the source for a workspace that comes
// from nowhere (no turbo.json, no nx). `vx init` is this mapper.
//
// Scripts carry a command and nothing else, so the mapping is honest about
// what it cannot know: every task gets `exec.command` verbatim; `build`
// gets the conventional `dependsOn: ['^build']` and `test` / `typecheck`
// wait for `build` when the package has one (`lint` does not); a dev-server
// shaped script becomes persistent. Caching is opt-in and needs declared
// inputs AND outputs, which a script cannot tell us — so NO task gets a
// cache block; `build` carries a TODO showing the block to add. A `build`
// emitted with whole-project inputs and EMPTY outputs "to fill in" would be not an uncached task but a no-output one —
// it hits on unchanged inputs and skips the build with nothing to restore,
// so a deleted `dist` stayed deleted under a green `up-to-date` run
// (reproduced on the init walkthrough). A block that guessed `dist/**`
// would restore the wrong tree for every package that writes somewhere
// else, and a wrong restore is the worst failure vx has.
//
// Two npm conventions are mapped rather than copied, because copying them loses
// behaviour: `pre<x>` / `post<x>` hooks, which npm runs around `x` without
// being named, are folded into `x`'s command in that order (a standalone
// `prebuild` task is one `vx run build` never runs — and the hook is usually
// `rimraf dist`); and a script that is nothing but `<pm> run <other>` becomes a
// GROUP over `<other>`, so the graph sees the dependency instead of a
// package-manager subprocess it cannot cache. Where the manager runs no such
// hooks (Yarn 2+; npm or pnpm told not to; pnpm for a script whose text
// names it) `prebuild` is a script like any other.

import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import {
  type GeneratedProject,
  type GeneratedTask,
  type MigrationPlan,
  PERSISTENT_TODO,
  pruneOrphanPersistentNotes,
  taskNameProblem,
} from '@vzn/vx'
import type { PackageMeta } from './packages.js'
import { relPosix } from './paths.js'
import {
  foldScriptHooks,
  inScriptShell,
  pnpmSynced,
  type Owner,
  ownerOf,
  readsLifecycleEvent,
  runsHook,
  shellVarsNamed,
  npmConfigVars,
  npmVarsNamed,
  npmVarsReadIn,
  runsScriptHooks,
} from './script-command.js'
import {
  onceReader,
  RUNS_SCRIPT,
  tscBuildInfo,
  tscOutDirs,
  undeclaredTscTodo,
} from './tsc-buildinfo.js'

/**
 * Task names that conventionally never exit. Every mapper guesses the same
 * way from a name — a source that SAYS a task is long-running (turbo's
 * `persistent: true`, an Nx dev-server executor) is believed instead.
 */
const PERSISTENT_TASK_NAMES: ReadonlySet<string> = new Set([
  'dev',
  'start',
  'serve',
  'watch',
  'preview',
])

/**
 * Where a framework's build writes by default, for the cache TODO: the
 * hint said `dist/**` to every build, `next build` included, which writes
 * `.next`. Each tool's documented default; anything else keeps `dist/**`.
 */
const BUILD_OUTPUTS: readonly [RegExp, readonly string[]][] = [
  [/\snext build\s/, ['.next/**', '!.next/cache/**', '!.next/dev/**']],
  [/\snux[ti] build\s/, ['.output/**']],
  [/\s(?:remix|react-router|react-scripts|docusaurus) build\s/, ['build/**']],
  [/\sgatsby build\s/, ['public/**']],
  [/\s(?:storybook build|build-storybook)\s/, ['storybook-static/**']],
]

/** A directory a TODO may name: relative, plain, no hidden or tool dir. */
const OUTPUT_DIR = /^(?:\.\/)?((?![./])[\w@-][\w@./-]*?)\/?$/

/**
 * The directory the command says it writes, when no tool above names one: an
 * out-dir flag (`tsc --outDir lib`, `babel -d lib`), else the directories it
 * cleans first (`del-cli distribution`, `rimraf dist types`). ky's build writes
 * `distribution/`, and the TODO said `dist/**`. A file (`tsconfig.tsbuildinfo`)
 * and `node_modules` are no output.
 */
function namedOutputs(command: string): string[] | undefined {
  const dir = (w: string | undefined): string | undefined => {
    const m = w === undefined ? null : OUTPUT_DIR.exec(w.replace(/^(["'])(.*)\1$/, '$2'))
    if (m === null) return undefined
    const d = m[1]!
    return /\.[a-z]+$/i.test(d) || d.split('/').includes('node_modules') ? undefined : d
  }
  // Each one: `tsc --outDir dist/cjs && tsc --outDir dist/esm` writes two.
  const flags = ` ${command} `.matchAll(
    /\s(?:--outDir|--out-dir|--outdir|--declarationDir|-d)[\s=](?=(\S+))/g,
  )
  const out = new Set([...flags].flatMap((m) => dir(m[1]) ?? []))
  if (out.size > 0) return [...out].map((d) => `${d}/**`)
  for (const segment of command.split(/[;&|()]+/)) {
    const words = segment.trim().split(/\s+/)
    const at =
      words[0] === 'rimraf' || words[0] === 'del-cli' || words[0] === 'del'
        ? 1
        : words[0] === 'rm' || (words[0] === 'shx' && words[1] === 'rm')
          ? words.indexOf('rm') + 1
          : -1
    if (at < 0) continue
    const args = words.slice(at).filter((w) => !w.startsWith('-'))
    // A dir the command makes again (kit's `rm -rf./missing_ids &&
    // mkdir./missing_ids && vite build`) is a scratch dir it prepares, not
    // output.
    const made = new Set([...command.matchAll(/\bmkdir\s+(?:-p\s+)?(\S+)/g)].map((m) => dir(m[1])))
    const dirs = args
      .map(dir)
      .filter((d): d is string => d !== undefined)
      .filter((d) => !made.has(d))
    // Every cleaned path a directory vx can name, or the guess is not this.
    return dirs.length > 0 && dirs.length === args.filter((w) => !/\.[a-z]+$/i.test(w)).length
      ? dirs.map((d) => `${d}/**`)
      : undefined
  }
  return undefined
}

/** The buildinfo files a command's `tsc` writes: its project's own, and those inside another member. */
interface BuildInfo {
  files: readonly string[]
  /** Workspace-root-relative: a project's `files` never reach another project's. */
  workspaceFiles: readonly string[]
  /** The package-relative dirs its `tsc` emits into (`tscOutDirs`). */
  outDirs: readonly string[]
}

const NO_BUILD_INFO: BuildInfo = { files: [], workspaceFiles: [], outDirs: [] }

/**
 * `rels` (relative to `dir`) split by owner: nestjs/nest's root `tsc -b
 * packages` writes each member's buildinfo in that member, and the TODO's
 * `files` naming them was refused by `vx lock`.
 */
function placeBuildInfo(
  rels: readonly string[],
  dir: string,
  members: readonly string[],
  workspaceRoot: string,
  outDirs: readonly string[],
): BuildInfo {
  const files: string[] = []
  const workspaceFiles: string[] = []
  for (const rel of rels) {
    const abs = path.join(dir, rel)
    const inOther = members.some(
      (m) => m !== dir && m.startsWith(dir + path.sep) && abs.startsWith(m + path.sep),
    )
    if (inOther) workspaceFiles.push(path.relative(workspaceRoot, abs).split(path.sep).join('/'))
    else files.push(rel)
  }
  // An outDir in another member (nest's root `tsc -b packages`) is that
  // member's; a project's outputs never reach it.
  const own = outDirs.filter((rel) => {
    const abs = path.join(dir, rel)
    return !members.some(
      (m) =>
        m !== dir && m.startsWith(dir + path.sep) && (abs === m || abs.startsWith(m + path.sep)),
    )
  })
  return { files, workspaceFiles, outDirs: own }
}

/**
 * The cache block the task that builds `command` should declare, as a TODO
 * on it. `buildInfo` is what its `tsc` writes (`tscBuildInfo`): outside the
 * outputs it survives the clean before a miss, and tsc then emits only what
 * changed into an empty `dist/`. The inputs are every file of the package git
 * lists: pasted as `src/**`, a Vite app's `index.html` and config were in no
 * key and an edit to either replayed the old build.
 */
function cacheTodo(
  command: string,
  buildInfo: BuildInfo = NO_BUILD_INFO,
  env: readonly string[] = [],
): string {
  // Padded, separators as spaces: `next build && …` and `(next build)` match.
  const words = ` ${command.replace(/[;&|()]/g, ' ')} `
  const hit = BUILD_OUTPUTS.find(([re]) => re.test(words))
  // `dist/**` is a guess; the outDir tsc emits into is not.
  const emitted = buildInfo.outDirs.map((d) => `${d}/**`)
  const said = [...(namedOutputs(command) ?? []), ...emitted]
  const dirs = hit?.[1] ?? (said.length > 0 ? [...new Set(said)] : ['dist/**'])
  const outside = buildInfo.files.filter(
    (rel) => !dirs.some((d) => d.endsWith('/**') && rel.startsWith(d.slice(0, -2))),
  )
  const quoted = (list: readonly string[]) => list.map((o) => `'${o}'`).join(', ')
  const workspace =
    buildInfo.workspaceFiles.length === 0
      ? ''
      : `, workspaceFiles: [${quoted(buildInfo.workspaceFiles)}]`
  return `cache: add \`inputs: { files: ['**']${env.length === 0 ? '' : `, env: [${quoted(env)}]`} }, outputs: { files: [${quoted([...dirs, ...outside])}]${workspace} }, cache: true\` with this package's real outputs, and narrow the inputs to what it reads — without it the task always runs, and so does every task that depends on it; a block with EMPTY outputs would be a cached no-op, not an uncached task`
}

// `lint` is not here: a linter reads sources, and an edge to `build` serialises
// the two for nothing (the init walkthrough).
const AFTER_BUILD = new Set(['test', 'typecheck', 'check', 'e2e'])
// What an install or a publish runs unasked (npm 10.9, pnpm 10.28).
const LIFECYCLE =
  /^(pre|post)(install|publish|pack|version|prepare)$|^(prepare|prepublishOnly|install|dependencies|pnpm:devPreinstall)$/

/**
 * The script a command delegates to when it is NOTHING but a package-manager
 * invocation of another script: `npm run x`, `pnpm x`, `yarn run x`, `bun run
 * x`, plus npm's bare `npm test` / `npm start` / `npm stop`. npm's aliases
 * (`run-script`, `rum`, `urn`; `t`, `tst`) and pnpm's (`run-script`; `t`,
 * `tst`) are the same commands: read verbatim, `npm run-script build` built
 * again beside the `build` task. Flags, arguments or a chain make it a real
 * command again, which is left verbatim.
 */
export function delegatedScript(command: string): string | null {
  // Node's own runner (Node 22): `node --run x` runs script `x`, no hooks.
  const node = /^node --run[ =]([^\s&|;<>()$`'"\\]+)$/.exec(command.trim())
  if (node !== null) return node[1]!
  const m =
    /^(?:(?:npm (?:run|run-script|rum|urn)|(pnpm|pn|yarn|bun)(?: (run|run-script))?) ([^\s&|;<>()$`'"\\]+)|npm (test|t|tst|start|stop))$/.exec(
      command.trim(),
    )
  if (m === null) return null
  if (m[4] !== undefined) return m[4] === 't' || m[4] === 'tst' ? 'test' : m[4]
  const [, alias, run, name] = m
  // `pn` is pnpm's own short name (pnpm 11; pnpm/pnpm's scripts run it).
  const manager = alias === 'pn' ? 'pnpm' : alias
  if (run === 'run-script' && manager !== 'pnpm') return null
  if (manager === 'pnpm' && run === undefined && (name === 't' || name === 'tst')) return 'test'
  // Bare, the manager's own command wins over a script of that name: `bun test`
  // is Bun's test runner and `bun build` its bundler, never the `test` /
  // `build` script, and a group over the script ran the wrong thing. `pnpm
  // test` and `yarn test` do run the script.
  if (manager !== undefined && run === undefined && OWN_COMMANDS[manager]!.has(name!)) return null
  return name!
}

/**
 * A delegation with only output flags after the name (`npm run lint
 * --silent`), stripped to the delegation: it still runs that script. Any other
 * flag stays (`-w pkg` runs another member's), and so do arguments (`npm run
 * eslint -- --fix` is another command), so the result is not a delegation.
 */
function withoutQuietArgs(part: string): string {
  return part.replace(
    /^(\S+(?: \S+)?? [^\s-]\S*)((?:\s+(?:--silent|-s|--if-present|--loglevel[= ]\w+))*)(?:\s+--)?$/,
    '$1',
  )
}

/**
 * The scripts a `run-s` / `run-p` / `npm-run-all` / `start-server-and-test`
 * part runs, in turn: each step's run at once. None for a part that is not
 * those scripts alone: with variables in front, or handing one arguments
 * (`run-p "lint:* -- --fix"`).
 */
function runnerSteps(part: string, scripts: readonly (readonly [string, string])[]): string[][] {
  const words = part.match(/"[^"]*"|'[^']*'|\S+/g) ?? []
  const at = words.findIndex((w) => RUNNER_WORD.test(w))
  if (at < 0 || words.slice(0, at).some((w) => /=|^cross-env$/.test(w))) return []
  const runner = words[at]!
  if (SERVER_TEST.test(runner)) return [scriptRefs(part, scripts)]
  const steps: string[][] = []
  let parallel = runner === 'run-p'
  let open = false
  for (const w of words.slice(at + 1)) {
    if (w === '--' || /^["'].*\s.*["']$/.test(w)) return []
    // `run-s` and `run-p` hold one mode, and read `-s` as `--silent`.
    if (runner === 'npm-run-all' && /^(?:-p|--parallel|-s|--sequential|--serial)$/.test(w)) {
      parallel = w === '-p' || w === '--parallel'
      open = false
      continue
    }
    const refs = scriptRefs(`run-s ${w}`, scripts)
    if (!parallel) steps.push(...refs.map((r) => [r]))
    else if (open) steps.at(-1)!.push(...refs)
    else {
      steps.push(refs)
      open = true
    }
  }
  return steps
}

/** What `<manager> <name>`, with no `run`, runs as the manager's own command. */
// Listing a name that runs the script only keeps the command verbatim, so each
// set leans wide; missing one of the manager's own made a group over a script
// the manager never runs (`pnpm docs` opened npm's docs page, `bun deploy`
// answered "reserved", `yarn check` verified dependencies).
const OWN_COMMANDS: Readonly<Record<string, ReadonlySet<string>>> = {
  // `bun --help`, Bun 1.4.2, the short aliases, and the names it reserves
  // or runs itself (probed: `bun lint` runs the script).
  bun: new Set(
    'run test x repl exec install i add a remove rm update audit dedupe prune outdated link unlink publish patch pm info why build init create c upgrade feedback list deploy config login logout whoami help'.split(
      ' ',
    ),
  ),
  // pnpm 10.33.0's `commandNames`, and the npm commands it passes through
  // to npm whatever the scripts say.
  pnpm: new Set(
    'add approve-builds audit bin c cache cat-file cat-index ci clean-install completion config create dedupe deploy dislink dlx doctor env exec fetch find-hash get i ic ignored-builds import init install install-clean install-test it la licenses link list ll ln ls m multi outdated pack patch patch-commit patch-remove prune publish rb rebuild recursive remove restart rm root run run-script self-update server set setup store un uni uninstall unlink up update upgrade why access adduser bugs deprecate dist-tag docs edit find home info issues login logout owner ping prefix profile pkg repo s se search set-script show star stars team token unpublish unstar v version view whoami xmas help'.split(
      ' ',
    ),
  ),
  // `yarn help`, Yarn 1.22.22 and Yarn 4.5.0: one set for both.
  yarn: new Set(
    'access add audit autoclean bin cache check config constraints create dedupe dlx exec explain files generate-lock-entry global help import info init install licenses link list login logout node npm outdated owner pack patch patch-commit plugin policies publish rebuild remove run search set stage tag team unlink unplug up upgrade upgrade-interactive version versions why workspace workspaces'.split(
      ' ',
    ),
  ),
}

/**
 * Yarn 2+ runs a script in its own shell, where `run <script>` is `yarn run
 * <script>`; vx's shell has no `run`, and 23 of berry's scripts (`run
 * build:zip:worker`, `run test:unit packages/…`) mapped to tasks that failed
 * "command not found". Spelled out, at the head of each `&&` / `||` / `;` / `|`
 * segment.
 */
function berryRun(command: string): string {
  return command.replace(/(^|&&|\|\||[;|(])(\s*)run(?=\s)/g, '$1$2yarn run')
}

const MANIFEST_IMPORT = "import pkg from './package.json' with { type: 'json' }"

/**
 * The `$npm_*` variables a command reads. Every manager sets them for a script
 * (probed: npm, pnpm, bun and yarn printed the version, the name and the
 * script's name) and vx sets none, so a migrated `echo $npm_package_version`
 * printed nothing. The name and version are read from the manifest at
 * evaluation, so a bump reaches them; the event is the script's own name (a folded
 * command sets each part's own, `foldScriptHooks`). A field the manifest lacks is left unset, as
 * npm leaves it: `pkg.version` would be undefined, which `vx lock` refuses.
 */
function npmEnv(
  command: string,
  script: string,
  folded: boolean,
  manifest: { readonly name?: unknown; readonly version?: unknown; readonly config?: unknown },
  /** The ones the package's own files read (`npmVarsReadIn`): as if the command named them. */
  filesRead: ReadonlySet<string>,
  berry: boolean,
): { define: Record<string, unknown>; unset: string[]; readsManifest: boolean } {
  const define: Record<string, unknown> = {}
  const unset: string[] = []
  let readsManifest = false
  if (!folded && (readsLifecycleEvent(command) || filesRead.has('npm_lifecycle_event')))
    define['npm_lifecycle_event'] = script
  const named = [
    ...npmVarsNamed(command),
    // Set beside the `npm_` names: by every manager, and by Yarn 2+.
    ...[...command.matchAll(/\$\{?(INIT_CWD|PROJECT_CWD)\b/g)]
      .map((m) => m[1]!)
      .filter((v) => berry || v === 'INIT_CWD'),
  ]
  const config = npmConfigVars(manifest)
  for (const v of [...named, ...filesRead]) {
    if (v! in define || unset.includes(v!)) continue
    const field = config.get(v)
    if (v === 'npm_package_name' || v === 'npm_package_version') {
      const key = v === 'npm_package_name' ? 'name' : 'version'
      if (typeof manifest[key] !== 'string') continue
      define[v] = { raw: `pkg.${key}` }
      readsManifest = true
    } else if (field !== undefined) {
      define[v] = { raw: field.text ? `String(pkg.${field.path})` : `pkg.${field.path}` }
      readsManifest = true
    } else if (v !== 'npm_lifecycle_event' && named.includes(v!)) unset.push(v!)
  }
  return { define, unset, readsManifest }
}

/**
 * A script that never exits by design: a `watch` segment in its name
 * (`build:watch`, `watch-css`), a `--watch` flag, `tsc -w` / `rollup -w`, or
 * nodemon. Run as a plain task it held its dependents forever. A bare `-w`
 * elsewhere is not read: `npm run x -w pkg` is a workspace. `--watch=false` /
 * `--watchAll false` turn watching off (CRA's `react-scripts test
 * --watchAll=false`): a run that exits.
 */
function isWatcher(name: string, command: string): boolean {
  if (name.split(/[:\-_.]/).includes('watch')) return true
  return (
    /(?:^|\s)--watch(?:All)?(?![=\s]false(?:[\s&|;]|$))(?:[=\s]|$)/.test(command) ||
    /\b(?:tsc|rollup)\b[^&|;]*\s-w(?:\s|$)/.test(command) ||
    /(?:^|[\s&|;])nodemon\b/.test(command) ||
    // Read outside quotes and backgrounded parts, as servers are: `tsx watch` (options
    // may come first), `vitest watch`, ts-node-dev, `bun --hot`.
    foreground(command.replace(/"[^"]*"|'[^']*'/g, ' ')).some(
      (part) =>
        /(?:^|\s)tsx\s(?:[^\s]*\s)*?watch(?:\s|$)/.test(part) ||
        /(?:^|\s)vitest\s+(?:watch|dev)(?:\s|$)/.test(part) ||
        /(?:^|\s)(?:ts-node-dev|tsnd)(?:\s|$)/.test(part) ||
        /(?:^|\s)bun\s(?:.*\s)?--hot(?:[=\s]|$)/.test(part),
    )
  )
}

/** A server run alone (`serve website`, `http-server`), or a tool's own server verb. */
const SERVERS = new Set(['serve', 'http-server', 'live-server', 'sirv', 'webpack-dev-server'])
const SERVER_TOOLS = new Set([
  'vite',
  'next',
  'astro',
  'nuxt',
  'nuxi',
  'remix',
  'react-router',
  'docusaurus',
  'storybook',
  'netlify',
  'wrangler',
  'webpack',
  'expo',
  'react-native',
  'ng',
  'vue-cli-service',
  'gatsby',
  'ember',
  'vitepress',
  'vuepress',
  'rsbuild',
  'rspack',
  'umi',
  'quasar',
  'sanity',
  'strapi',
  'hugo',
  'jekyll',
  'mkdocs',
  'hexo',
])
const SERVER_VERBS = new Set(['dev', 'serve', 'server', 'start', 'preview', 'develop'])
/** vite's verbs that exit. */
const VITE_EXITS = new Set(['build', 'optimize'])
/** vite's options that take a value: `--mode build` names a mode, not the verb. */
const VITE_VALUED = new Set([
  '-c',
  '--config',
  '-m',
  '--mode',
  '--base',
  '-l',
  '--logLevel',
  '--outDir',
])
const LAUNCHERS = new Set(['cross-env', 'npx', 'bunx', 'exec', 'dlx'])

/**
 * A command that runs a server: docusaurus's `serve website` and `netlify dev`
 * mapped as one-shot tasks, so a dependent waited forever and a server that
 * exits on stdin EOF ended at once. Read per `&&` segment, past env assignments
 * and launchers; a quoted string is another tool's argument
 * (`start-server-and-test 'vite preview' …` exits).
 */
function servesCommand(command: string): boolean {
  for (const segment of foreground(command.replace(/"[^"]*"|'[^']*'/g, ' '))) {
    const words = segment
      .trim()
      .split(/\s+/)
      .filter((w) => w !== '')
    let i = 0
    while (
      i < words.length &&
      (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]!) ||
        LAUNCHERS.has(words[i]!) ||
        words[i]!.startsWith('-') ||
        (/^(pnpm|npm|yarn)$/.test(words[i]!) && LAUNCHERS.has(words[i + 1] ?? '')))
    ) {
      // A launcher's `--package <name>` / `-p <name>` names what to install,
      // not the program: docusaurus's `pnpm dlx --package netlify-cli netlify
      // dev` read `netlify-cli` as the program.
      i += words[i] === '--package' || words[i] === '-p' ? 2 : 1
    }
    const [program, verb] = [words[i], words[i + 1]]
    if (program === undefined) continue
    if (SERVERS.has(program)) return true
    if (SERVER_TOOLS.has(program) && verb !== undefined && SERVER_VERBS.has(verb)) return true
    // Bare `vite` serves, and so does `vite <root>` (Vue core's `vite
    // packages-private/sfc-playground --host`); options may come before the
    // verb, and an option's value is no verb: vite's playground runs `vite
    // --config x.js build`. Only a verb that exits, or a version or help
    // query, ends it.
    if (
      program === 'vite' &&
      !words
        .slice(i + 1)
        .some(
          (w, n, rest) =>
            (VITE_EXITS.has(w) && !VITE_VALUED.has(rest[n - 1] ?? '')) ||
            /^(-v|--version|-h|--help)$/.test(w),
        )
    )
      return true
    // `parcel <entry>` serves like bare vite: only a `build` (or a version
    // or help query) exits, wherever options put it.
    const rest = words.slice(i + 1)
    if (
      program === 'parcel' &&
      rest.some((w) => !w.startsWith('-')) &&
      !rest.some((w) => ['build', 'help', '--help', '--version', '-V'].includes(w))
    )
      return true
    // `eleventy --serve`: a flag, not a verb.
    if (program === 'eleventy' && rest.some((w) => /^--(serve|watch)$/.test(w))) return true
  }
  return false
}

/**
 * Whether script `name` never exits: by name, as a watcher, as a server, or
 * running such a script of its own package by name (docusaurus's
 * `start:baseUrl`: `cross-env BASE_URL=… pnpm start`) or through a runner.
 */
function isPersistent(
  name: string,
  scripts: Readonly<Record<string, unknown>>,
  seen: Set<string> = new Set(),
): boolean {
  const own = scripts[name]
  if (typeof own !== 'string' || seen.has(name)) return false
  seen.add(name)
  if (PERSISTENT_TASK_NAMES.has(name) || isWatcher(name, own) || servesCommand(own)) return true
  // Through a runner too: `concurrently "npm:web" "npm:api"` and `run-p web
  // api` over two servers mapped as one-shot tasks, or `concurrently "vite"
  // "tsx watch api"` naming them inline.
  const text = Object.entries(scripts).filter(
    (e): e is [string, string] => typeof e[1] === 'string',
  )
  return foreground(own).some((segment) => {
    const members = [
      ...scriptRefs(segment, text).map((ref) => isPersistent(ref, scripts, seen)),
      ...inlineCommands(segment).map(
        (c) =>
          isWatcher('', c) ||
          servesCommand(c) ||
          scriptRefs(c, text).some((ref) => isPersistent(ref, scripts, seen)),
      ),
    ]
    // `concurrently -k` / `run-p -r` stop the rest when one ends: a server
    // beside `playwright test` ends with the tests.
    return endsWithFirst(segment)
      ? members.length > 0 && members.every(Boolean)
      : members.some(Boolean)
  })
}

/** `concurrently`'s quoted commands that are no `npm:<script>` reference. */
function inlineCommands(segment: string): string[] {
  if (!/(?:^|\s)concurrently\s/.test(segment)) return []
  return [...segment.matchAll(/"([^"]*)"|'([^']*)'/g)]
    .map((m) => m[1] ?? m[2]!)
    .filter((c) => !/^(?:npm|pnpm|yarn|bun):/.test(c))
}

/** A runner told to stop every command when the first ends. */
function endsWithFirst(segment: string): boolean {
  const words = segment
    .replace(/"[^"]*"|'[^']*'/g, ' ')
    .trim()
    .split(/\s+/)
  if (words.includes('concurrently'))
    return words.some((w) => w === '-k' || w === '--kill-others' || /^-[a-z]*k[a-z]*$/.test(w))
  if (words.some((w) => /^(run-p|npm-run-all)$/.test(w)))
    return words.some((w) => w === '-r' || w === '--race')
  // It stops the server once the tests end.
  return words.some((w) => SERVER_TEST.test(w))
}

/** The `&&` / `;` / `|` segments of a command, less those it backgrounds with a single `&`. */
function foreground(command: string): string[] {
  return command
    .split(/&&|\|\||[;|()]/)
    .flatMap((part) => part.split('&').slice(-1))
    .filter((segment) => segment.trim() !== '')
}

function scriptsOf(meta: PackageMeta): Record<string, unknown> {
  // package.json is a boundary: `scripts` is whatever the file holds. A
  // string or an array would enumerate its indices as script names.
  const raw = (meta.packageJson as unknown as { scripts?: unknown }).scripts
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {}
  return raw as Record<string, unknown>
}

/**
 * A `build` that only delegates (`build: pnpm run compile`) is a group over its
 * target, and the `^build` edge every `build` carries belongs on the task that
 * does the work: the group ran `compile` with no edge at all, so a package
 * compiled before the ones it imports had built. On the group itself it would
 * not hold — the group waits on both, `compile` on neither. Followed through a
 * chain of groups to the first command, which takes the cache TODO too: a group
 * has no command to cache, and the TODO a delegating `build` never got was the
 * one the header promised.
 */
function upstreamBuildOnWorker(
  tasks: GeneratedTask[],
  buildInfo: (command: string) => BuildInfo,
): void {
  const byName = new Map(tasks.map((t) => [t.name, t]))
  const seen = new Set<string>()
  let at = byName.get('build')
  while (at?.task !== undefined && at.task !== null && !('exec' in at.task)) {
    if (seen.has(at.name)) return
    seen.add(at.name)
    const deps = at.task['dependsOn']
    at = Array.isArray(deps) ? byName.get(String(deps[0])) : undefined
  }
  if (at === undefined || at.name === 'build' || at.task === null || at.task === undefined) return
  // The worker IS `build`'s work, and so is every group on the way to it: a
  // `typecheck` behind `build: npm run typecheck` waited for `build`, and the
  // run refused the cycle.
  for (const name of [...seen, at.name]) {
    const t = byName.get(name)!.task!
    if (name !== 'build' && Array.isArray(t['dependsOn'])) {
      t['dependsOn'] = (t['dependsOn'] as string[]).filter((d) => d !== 'build')
    }
  }
  const deps = Array.isArray(at.task['dependsOn']) ? (at.task['dependsOn'] as string[]) : []
  if (!deps.includes('^build')) at.task['dependsOn'] = ['^build', ...deps]
  const command = String((at.task['exec'] as { command?: unknown }).command)
  const todo = cacheTodo(command, buildInfo(command))
  if (!at.todos.includes(todo)) at.todos.push(todo)
}

/**
 * A root script that runs the members rather than checking the repo: pnpm's
 * `-r` / `--filter` / `-C`, Yarn's `--cwd` (excalidraw's `build:common`) and
 * `yarn workspace <name>` (cal.com's `prisma`), npm's `--prefix`, the workspace
 * flags, Bun's `--filter`, Vite+'s `vp run` (tiptap), and the other runners, vx
 * itself included. Mapped, it ran every member's task again beside the member's
 * own.
 */
const RUNS_MEMBERS =
  /(^|[\s;&|(])(turbo|nx|lerna|ultra|wireit|nps|moon|rush|vx)(\s|$)|\bworkspaces?\s+(foreach|run)\b|\byarn\s+workspace\s|\bvp\s+run\s/

/** A workspace flag, read only where a package manager takes it (`pmRunsMembers`). */
const MEMBER_FLAG =
  /^(-r|--recursive|--filter|-F|--workspaces|-ws|--workspace|-w|-C|--dir|--cwd|--prefix|--if-present|--parallel|--stream)(=|$)/

/**
 * The workspace flags are a package manager's: on the program it runs they mean
 * something else, and berry's `bench` (`yarn node -r./setup.ts …`, node's
 * `--require`) was left out as running the members. With no manager named,
 * `node <bin> run` is one (npm/cli's own npm), and not `docker run -w`.
 */
function pmRunsMembers(script: string): boolean {
  for (const segment of script.split(/&&|\|\||[;|()]/)) {
    const words = segment.trim().split(/\s+/)
    let i = words.findIndex((w) => /^(pnpm|pn|npm|yarn|bun)$/.test(w))
    // npm/cli runs itself: `node. run test --workspaces`.
    if (i < 0) i = words.findIndex((w, j) => w === 'run' && words[j - 2] === 'node')
    if (i < 0) continue
    // `exec`, `dlx` and `x` take the manager's flags up to the program name.
    let program = false
    for (i++; i < words.length; i++) {
      const w = words[i]!
      if (MEMBER_FLAG.test(w)) return true
      if (program && !w.startsWith('-')) break
      if (w === 'node') break
      if (w === 'exec' || w === 'dlx' || w === 'x') program = true
    }
  }
  return false
}

// A bare target may escape a space or paren (`cd packages/my\ app`).
const CD = /(?:^|[\s;&|(])cd\s+("[^"]*"|'[^']*'|(?:\\.|[^\s;&|()\\])+)/g

/**
 * A `cd` into a member's directory, or one holding members, runs that member's
 * work (kit's `cd packages/kit && vitest run`); bun's `typecheck` (`cd test &&
 * bun run typecheck`) enters no member and was left out. A target vx cannot
 * read (`$DIR`, `~`) still counts.
 */
function cdsToMembers(script: string, rootDir: string, memberDirs: readonly string[]): boolean {
  for (const m of script.matchAll(CD)) {
    const quoted = /^(["'])(.*)\1$/.exec(m[1]!)
    const target = quoted ? quoted[2]! : m[1]!.replace(/\\(.)/g, '$1')
    if (/[$`~*?]/.test(target) || target === '-') return true
    const dir = path.resolve(rootDir, target)
    const inside = (a: string, b: string): boolean => a === b || a.startsWith(b + path.sep)
    if (memberDirs.some((d) => inside(d, dir) || inside(dir, d))) return true
  }
  return false
}

/**
 * The parts of a script that run in the package's own directory: those
 * before the first `cd` out of it. After `cd ../b`, a `npm run build` is
 * b's, not this package's; a target vx cannot read counts as out.
 */
function stillHere(parts: readonly string[], dir: string, others: readonly string[]): string[] {
  const inside = (a: string, b: string): boolean => a === b || a.startsWith(b + path.sep)
  const out = (target: string): boolean => {
    const quoted = /^(["'])(.*)\1$/.exec(target)
    const t = quoted ? quoted[2]! : target.replace(/\\(.)/g, '$1')
    if (/[$`~*?]/.test(t) || t === '-') return true
    const to = path.resolve(dir, t)
    // A nested member's directory is that member's.
    return !inside(to, dir) || others.some((d) => d !== dir && inside(d, dir) && inside(to, d))
  }
  const at = parts.findIndex((p) => [...p.matchAll(CD)].some((m) => out(m[1]!)))
  return at < 0 ? [...parts] : parts.slice(0, at)
}

/**
 * The manager a root's files name, or undefined: `pnpm-workspace.yaml` is
 * pnpm's whatever the lockfile, and the npm `ownerOf` falls back to at the
 * file-system root with no lockfile anywhere is no claim.
 */
function rootManager(dir: string, memo: Map<string, Owner>): string | undefined {
  if (existsSync(path.join(dir, 'pnpm-workspace.yaml'))) return 'pnpm'
  const owner = ownerOf(dir, memo)
  const guessed =
    owner.at === path.parse(owner.at).root && !existsSync(path.join(owner.at, 'package-lock.json'))
  return guessed ? undefined : owner.manager
}

/**
 * How the repo's own manager runs the members, for the root note: an npm
 * repo read "(`pnpm -r`, `--filter`, a runner)" (insomnia).
 */
function membersExample(manager: string | undefined): string {
  switch (manager) {
    case 'npm':
      return '`--workspaces`, `-w`'
    case 'yarn':
      return '`yarn workspaces run`, `yarn workspace`'
    case 'berry':
      return '`yarn workspaces foreach`, `yarn workspace`'
    case 'bun':
      return '`bun --filter`'
    default:
      return '`pnpm -r`, `--filter`'
  }
}

/**
 * The hooks a package's build hides in when it has no `build` script:
 * react-navigation's twelve packages build in `prepack: bob build`, their
 * root's `build` (`lerna run prepack`) runs the members and is left out,
 * and the repo mapped with no build at all.
 */
const LIFECYCLE_BUILD_HOOKS = ['prepack', 'prepublishOnly', 'prepublish', 'prepare']
const BUILDER =
  /(?:^|[\s;&|(])(?:bob build|tsc|tsup|tsdown|rollup|vite build|babel|unbuild|esbuild|webpack|microbundle|pkgroll|bunchee|preconstruct build)(?:\s|$)/

/** The workspace flags that move a package manager off the package it runs in. */
const ELSEWHERE_FLAG = /^(-r|--recursive|--filter|-F|--workspaces|-ws|--workspace)(=|$)/
const DIR_FLAG = /^(-C|--dir|--cwd|--prefix)(?:=(.*))?$/

/**
 * The part of a member's script that runs another member's work: pinia's
 * online-playground `build` is `pnpm -C../pinia run build && vite build`, and
 * mapped verbatim it built pinia again beside pinia's own task, writing the
 * dist its siblings read. `yarn workspace <name>`, a runner, `pnpm -r` /
 * `--filter`, and a `cd` / `-C` / `--cwd` / `--prefix` whose innermost member
 * is another one count; a fixture inside the member, or the root, does not.
 */
function siblingRun(script: string, dir: string, others: readonly string[]): string | undefined {
  const inside = (a: string, b: string): boolean => a === b || a.startsWith(b + path.sep)
  const intoOther = (target: string): boolean => {
    const t = path.resolve(dir, target.replace(/^(["'])(.*)\1$/, '$2'))
    if (/[$`~*?]/.test(target)) return false
    const owner = [dir, ...others]
      .filter((d) => inside(t, d))
      .sort((x, y) => y.length - x.length)[0]
    return owner !== undefined && owner !== dir
  }
  for (const segment of script.split(/&&|\|\||[;|()]/)) {
    const s = segment.trim()
    if (RUNS_MEMBERS.test(` ${s}`)) return s
    for (const m of s.matchAll(CD)) if (intoOther(m[1]!)) return s
    const words = s.split(/\s+/)
    const at = words.findIndex((w) => /^(pnpm|pn|npm|yarn|bun)$/.test(w))
    if (at < 0) continue
    for (let i = at + 1; i < words.length; i++) {
      const w = words[i]!
      if (ELSEWHERE_FLAG.test(w)) return s
      // npm's `-w` is `--workspace`; pnpm's is the workspace root, no member.
      if (words[at] === 'npm' && /^-w(=|$)/.test(w)) return s
      const flag = DIR_FLAG.exec(w)
      if (flag === null) continue
      const target = flag[2] ?? words[++i]
      if (target !== undefined && intoOther(target)) return s
    }
  }
  return undefined
}

/**
 * The package globs a `lerna.json` beside a lone root lists (Lerna's default
 * when it names none), or undefined: Lerna-classic repos list their packages
 * there, not in `workspaces`, and vx saw the root alone.
 */
function lernaPackages(dir: string): string[] | undefined {
  let json: unknown
  try {
    json = JSON.parse(readFileSync(path.join(dir, 'lerna.json'), 'utf8').replace(/^\uFEFF/, ''))
  } catch {
    return undefined
  }
  const listed = (json as { packages?: unknown } | null)?.packages
  return Array.isArray(listed) && listed.every((g) => typeof g === 'string') && listed.length > 0
    ? listed
    : ['packages/*']
}

function lernaNote(globs: readonly string[]): string {
  const list = globs.map((g) => JSON.stringify(g)).join(', ')
  return `lerna.json lists the packages (${list}), but package.json declares no \`workspaces\`, so vx sees the root alone: add \`"workspaces": [${list}]\` to package.json and run \`vx-migrate\` again`
}

/**
 * Yarn 2+ installs with Plug'n'Play unless `.yarnrc.yml` names another
 * linker: a package's bins live in `.pnp.cjs`, and a task's `json5` exited
 * 127 under vx, which runs no `yarn` in front of a command (probed on Yarn
 * 4.5).
 */
function usesPnp(dir: string): boolean {
  let rc = ''
  try {
    rc = readFileSync(path.join(dir, '.yarnrc.yml'), 'utf8')
  } catch {}
  const linker = /^nodeLinker:\s*["']?([\w-]+)/m.exec(rc)?.[1]
  return linker === undefined || linker === 'pnp'
}

const PNP_NOTE =
  "Yarn Plug'n'Play installs this workspace: a package's bins live in `.pnp.cjs`, not `node_modules/.bin`, so a task's `tsc` is not found under vx — set `nodeLinker: node-modules` in `.yarnrc.yml` and run `yarn install`, or write each command as `yarn exec '<command>'`"

/**
 * A runner of this package's scripts by name: `run-p build:*`, and
 * start-server-and-test's `start-server-and-test preview :4173 test:e2e`.
 */
const RUNNER_WORD = /^(?:run-s|run-p|npm-run-all|start-server-and-test|server-test|start-test)$/
const SERVER_TEST = /^(?:start-server-and-test|server-test|start-test)$/

/**
 * The scripts a command runs by name: a package manager's (`pnpm x`, `npm run
 * x`), `run-s` / `run-p` / `npm-run-all` (`build:*` is one segment, `build:**`
 * any), and `concurrently "npm:x"`. A root `ci: run-s build:all lint` over
 * `build:all: pnpm -r build` mapped as a root task.
 */
function scriptRefs(command: string, scripts: readonly (readonly [string, string])[]): string[] {
  const refs = [...command.matchAll(RUNS_SCRIPT)].map((m) => m[1]!)
  for (const m of command.matchAll(/["']?\b(?:npm|pnpm|yarn|bun):([^\s"']+)/g)) refs.push(m[1]!)
  for (const segment of command.split(/&&|\|\||[;|()]/)) {
    // A quoted argument is a script and its arguments: Vue core's `run-p
    // "dev compiler-sfc -f esm-browser"` runs `dev`.
    // The runner itself is a bare word: one inside another tool's quoted
    // command (`concurrently "run-p api" "build"`) runs nothing of ours here.
    const tokens = [...segment.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) =>
      m[3] !== undefined
        ? { word: m[3].replace(/^["']+|["']+$/g, ''), bare: true }
        : { word: (m[1] ?? m[2]!).trim().split(/\s+/)[0]!, bare: false },
    )
    const at = tokens.findIndex((t) => t.bare && RUNNER_WORD.test(t.word))
    if (at < 0) continue
    for (const { word: name } of tokens.slice(at + 1)) {
      if (name === '' || name.startsWith('-')) continue
      if (!name.includes('*')) {
        refs.push(name)
        continue
      }
      const re = new RegExp(
        `^${name
          .split(/(\*\*|\*)/)
          .map((part) =>
            part === '**'
              ? '.*'
              : part === '*'
                ? '[^:]*'
                : part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'),
          )
          .join('')}$`,
      )
      for (const [n] of scripts) if (re.test(n)) refs.push(n)
    }
  }
  return refs
}

/**
 * The shell's variables a script reads, itself, in its hooks or in a script it
 * runs: `release: npm run bump && …` runs `bump` with what the task was given.
 */
function shellVarsOf(
  name: string,
  scripts: Readonly<Record<string, unknown>>,
  list: readonly (readonly [string, string])[],
): string[] {
  const seen = new Set([`pre${name}`, name, `post${name}`])
  const vars = new Set<string>()
  // A set grows while it is walked.
  for (const n of seen) {
    const command = scripts[n]
    if (typeof command !== 'string') continue
    for (const v of shellVarsNamed(command)) vars.add(v)
    for (const ref of scriptRefs(command, list))
      for (const r of [`pre${ref}`, ref, `post${ref}`]) seen.add(r)
  }
  return [...vars]
}

/**
 * The scripts that run the members, directly or through another of these
 * scripts: vite's `ci-docs` (`pnpm build && pnpm docs-build`) runs each
 * member's build through the root's own `build` (`pnpm -r … run build`).
 */
function runningMembers(
  scripts: Readonly<Record<string, unknown>>,
  rootDir: string,
  memberDirs: readonly string[],
): Set<string> {
  const text = Object.entries(scripts).filter(
    (e): e is [string, string] => typeof e[1] === 'string',
  )
  const out = new Set(
    text
      .filter(
        ([, v]) =>
          RUNS_MEMBERS.test(` ${v}`) || pmRunsMembers(v) || cdsToMembers(v, rootDir, memberDirs),
      )
      .map(([n]) => n),
  )
  for (let grew = true; grew;) {
    grew = false
    for (const [n, v] of text) {
      if (out.has(n)) continue
      if (scriptRefs(v, text).some((r) => out.has(r))) {
        out.add(n)
        grew = true
      }
    }
  }
  return out
}

/**
 * `outside`: the root manifest when the root is no member (pnpm's and Yarn's
 * default), whose own scripts (`lint: eslint.`) went unmapped without a word;
 * `outsideDir` is where it sits.
 */
export function migrateScripts(
  metas: readonly PackageMeta[],
  outside?: Readonly<Record<string, unknown>>,
  outsideDir?: string,
): MigrationPlan {
  const projects: GeneratedProject[] = []
  const hookMemo = new Map<string, Owner>()
  const tsc = onceReader()
  const filesRead = npmVarsReadIn(metas.map((m) => m.dir))
  // The workspace root among members: many of its scripts run the workspace
  // (`npm run build --workspaces`, `pnpm -r build`), and a root task made of
  // one ran every member's build again under `--all`. A hand-written
  // root config makes the root a project, and `--force` replaced it so. A lone
  // package is its repo's project and maps.
  const root = metas.length > 1 ? workspaceRootOf(metas) : undefined
  const notes: string[] = []
  const lifecycleBuilds: [string, string, string][] = []
  const replaced: [Record<string, unknown>, string][] = []
  // The rest check the whole workspace (`lint: oxlint.`, `test: vitest`): `vx run
  // lint` found no project in remix, wagmi or element-plus. Such a script maps
  // onto the root, when it has no config of its own and no member declares the task, so `--all` never
  // runs one check twice.
  const outsideName =
    outside === undefined
      ? undefined
      : typeof outside['name'] === 'string' && outside['name'] !== ''
        ? outside['name']
        : '//'
  // insomnia's root is named as its `packages/insomnia`: a root config made it
  // a project, and every later run was refused for the duplicate.
  const clash = outsideName === undefined ? undefined : metas.find((m) => m.name === outsideName)
  // A root with a config of its own is kept as written, and a run of `vx init`
  // after the one that mapped it keeps it like a member's.
  const rootKept = root !== undefined && root.configPath !== null
  const rootMeta: PackageMeta | undefined =
    root !== undefined
      ? rootKept
        ? undefined
        : root
      : outsideName !== undefined && outsideDir !== undefined && clash === undefined
        ? { name: outsideName, dir: outsideDir, packageJson: outside as never, configPath: null }
        : undefined
  const memberTasks = new Set(
    metas
      .filter((m) => m !== root)
      .flatMap((m) => Object.entries(scriptsOf(m)))
      .filter(([, v]) => typeof v === 'string' && v !== '')
      .map(([n]) => n),
  )
  // The root scripts left out, by why: jest's root `build` (every package's)
  // went unnamed beside the website's, and `vx run build --all` built the
  // website alone. A left-out script's `pre` / `post` hook goes with it where
  // the manager runs hooks: kept, it became a task of its own.
  const leftOut = (meta: PackageMeta): { runs: string[]; shared: string[]; out: Set<string> } => {
    const scripts = scriptsOf(meta)
    const runs = runningMembers(
      scripts,
      meta.dir,
      metas.filter((m) => m !== root).map((m) => m.dir),
    )
    const hooksBy = runsScriptHooks(meta.dir, hookMemo)
    const hookOf = (n: string): string | undefined => {
      const base = hooksBy !== null ? /^(?:pre|post)(.+)$/.exec(n)?.[1] : undefined
      return base !== undefined &&
        typeof scripts[base] === 'string' &&
        runsHook(hooksBy, n, scripts[base])
        ? base
        : undefined
    }
    // A hook rides in its script's command, so it is judged with it.
    const named = Object.keys(scripts).filter(
      (n) => typeof scripts[n] === 'string' && !LIFECYCLE.test(n) && hookOf(n) === undefined,
    )
    const left = {
      runs: named.filter((n) => runs.has(n)),
      shared: named.filter((n) => memberTasks.has(n) && !runs.has(n)),
    }
    const outNames = new Set([...left.runs, ...left.shared])
    const out = new Set(
      Object.keys(scripts).filter((n) => outNames.has(n) || outNames.has(hookOf(n) ?? '')),
    )
    return { ...left, out }
  }
  const rootScripts = (meta: PackageMeta): Record<string, unknown> => {
    const scripts = scriptsOf(meta)
    const { out } = leftOut(meta)
    return Object.fromEntries(
      Object.entries(scripts).filter(([n, v]) => typeof v === 'string' && !out.has(n)),
    )
  }
  const mapsOf = (meta: PackageMeta | undefined): number =>
    meta === undefined ? 0 : Object.keys(rootScripts(meta)).filter((n) => !LIFECYCLE.test(n)).length
  const rootMapped = mapsOf(rootMeta)
  const listed = (names: readonly string[]): string =>
    names.slice(0, 8).join(', ') + (names.length > 8 ? ` and ${names.length - 8} more` : '')
  const outsideScripts = outside?.['scripts']
  // A root whose only scripts are install hooks has nothing to map or explain.
  const runsAny = (scripts: unknown): boolean =>
    typeof scripts === 'object' &&
    scripts !== null &&
    Object.entries(scripts).some(
      ([n, v]) => typeof v === 'string' && v !== '' && !LIFECYCLE.test(n),
    )
  const outsideRuns = runsAny(outsideScripts)
  const unnamedMaps = (): string[] => {
    const meta: PackageMeta = {
      name: 'package.json',
      dir: outsideDir!,
      packageJson: outside as never,
      configPath: null,
    }
    const scripts = scriptsOf(meta)
    const hooksBy = runsScriptHooks(meta.dir, hookMemo)
    return Object.keys(rootScripts(meta)).filter((n) => {
      // A hook rides in its script's command and is no script to name.
      const base = /^(?:pre|post)(.+)$/.exec(n)?.[1]
      return (
        !LIFECYCLE.test(n) &&
        (base === undefined ||
          typeof scripts[base] !== 'string' ||
          !runsHook(hooksBy, n, scripts[base]))
      )
    })
  }
  // Why a root mapped nothing: `eslint.` beside a member's `lint` runs nothing
  // of the workspace, and the note said it did.
  const rootLeftOut = (): string => {
    const judged = rootKept ? root : rootMeta
    if (judged === undefined) return 'run the workspace'
    const scripts = scriptsOf(judged)
    const named = Object.keys(scripts).filter(
      (n) => typeof scripts[n] === 'string' && scripts[n] !== '' && !LIFECYCLE.test(n),
    )
    const runs = runningMembers(
      scripts,
      judged.dir,
      metas.filter((m) => m !== root).map((m) => m.dir),
    )
    const shared = named.filter((n) => memberTasks.has(n) && !runs.has(n))
    if (shared.length === 0) return 'run the workspace'
    const list = `${shared.slice(0, 8).join(', ')}${shared.length > 8 ? ', …' : ''}`
    return `${shared.length < named.length ? 'run the workspace or ' : ''}share a member's task name (${list})`
  }
  const rootName =
    root !== undefined && !runsAny(scriptsOf(root))
      ? undefined
      : (root?.name ?? (outsideRuns ? outsideName : undefined))
  const rootLabel = rootName === '//' ? 'package.json' : rootName
  if (rootName !== undefined && rootMapped > 0) {
    const { runs, shared } = leftOut(rootMeta!)
    notes.push(
      `${rootLabel} (the workspace root): its scripts that check the whole workspace are its tasks` +
        (runs.length > 0
          ? `; left out as running the members (${membersExample(rootMeta && rootManager(rootMeta.dir, hookMemo))}, a runner): ${listed(runs)}`
          : '') +
        (shared.length > 0
          ? `; left out as a member's task name, so \`--all\` never runs one twice: ${listed(shared)} — one that does other work maps by hand under a name of its own`
          : ''),
    )
  } else if (clash !== undefined && outsideDir !== undefined && unnamedMaps().length > 0) {
    const would = unnamedMaps()
    notes.push(
      `${clash.name} (the workspace root) not mapped: ${relPosix(outsideDir, clash.dir)} has the same "name", and vx names a project by it; rename the root's and run \`vx-migrate\` again to map ${would.length} of its scripts (${would.slice(0, 8).join(', ')}${would.length > 8 ? ', …' : ''})`,
    )
  } else if (rootName !== undefined && !(rootKept && mapsOf(root) > 0)) {
    notes.push(
      `${rootLabel} (the workspace root) not mapped: its scripts ${rootLeftOut()}; declare its own tasks in its vx.config by hand`,
    )
  }
  const mapped = metas.filter((m) => m !== root)
  if (rootMeta !== undefined && rootMapped > 0) mapped.push(rootMeta)
  for (const meta of mapped) {
    const scripts = meta === rootMeta ? rootScripts(meta) : scriptsOf(meta)
    const hooksBy = runsScriptHooks(meta.dir, hookMemo)
    const runsHooks = hooksBy !== null
    const berry = ownerOf(meta.dir, hookMemo).manager === 'berry'
    const buildInfoOf = (command: string): BuildInfo =>
      placeBuildInfo(
        tscBuildInfo(tsc.read, meta.dir, command),
        meta.dir,
        metas.map((m) => m.dir),
        root?.dir ?? outsideDir ?? meta.dir,
        tscOutDirs(tsc.read, meta.dir, command),
      )
    const runnable = Object.keys(scripts).filter(
      (n) => typeof scripts[n] === 'string' && scripts[n] !== '',
    )
    // A script whose name no task may carry (`lint#fix`, `^up`) was written as
    // one, and the next run refused the whole config. It is left out, with a
    // TODO, and a script delegating to it keeps its command rather than naming
    // it as an edge.
    const refused = runnable.flatMap((n) => {
      const why = taskNameProblem(n)
      return why === null ? [] : [[n, why] as const]
    })
    const names = runnable.filter((n) => taskNameProblem(n) === null)
    if (meta !== rootMeta && !('build' in scripts)) {
      const hook = LIFECYCLE_BUILD_HOOKS.find(
        (h) => typeof scripts[h] === 'string' && BUILDER.test(scripts[h]),
      )
      if (hook !== undefined) lifecycleBuilds.push([meta.name, hook, scripts[hook] as string])
    }
    if (runnable.length === 0) continue
    const hasBuild = names.includes('build')
    const has = (n: string): boolean => names.includes(n)
    // Lifecycle hooks are npm's, not tasks anyone runs by name, and a hook
    // of a script that exists rides inside that script's command.
    const isTask = (n: string): boolean => {
      if (!has(n) || LIFECYCLE.test(n)) return false
      const hookOf = runsHooks ? /^(pre|post)(.+)$/.exec(n) : null
      return (
        hookOf === null ||
        !has(hookOf[2]!) ||
        LIFECYCLE.test(hookOf[2]!) ||
        !runsHook(hooksBy, n, scripts[hookOf[2]!] as string)
      )
    }
    const tasks: GeneratedTask[] = []
    let readsManifest = false
    const text = Object.entries(scripts).filter(
      (e): e is [string, string] => typeof e[1] === 'string',
    )
    // What `build` runs by name, through further scripts: `typecheck` in
    // `build: npm run typecheck && vite build` cannot wait for `build`.
    const inBuild = new Set<string>()
    const walk = ['prebuild', 'build', 'postbuild']
    for (let n = walk.pop(); n !== undefined; n = walk.pop())
      for (const r of typeof scripts[n] === 'string' ? scriptRefs(scripts[n] as string, text) : [])
        if (!inBuild.has(r)) walk.push((inBuild.add(r), r))
    // The edges the config holds, and those its TODOs ask for: one that would
    // close a loop is not asked for.
    const edges = new Map<string, Set<string>>()
    const waits = (from: string, on: string): void => {
      edges.set(from, (edges.get(from) ?? new Set()).add(on))
    }
    const reaches = (from: string, to: string, seen = new Set<string>()): boolean =>
      from === to ||
      (!seen.has(from) &&
        [...(seen.add(from), edges.get(from) ?? [])].some((d) => reaches(d, to, seen)))
    for (const n of names) {
      const d = isTask(n) ? delegatedScript(scripts[n] as string) : null
      if (d !== null && isTask(d)) waits(n, d)
      if (AFTER_BUILD.has(n) && hasBuild && !inBuild.has(n)) waits(n, 'build')
    }
    for (const name of names) {
      if (!isTask(name)) continue

      const todos: string[] = []
      const own = berry ? berryRun(scripts[name] as string) : (scripts[name] as string)
      const synced = pnpmSynced(name, meta.dir, hookMemo)
      const delegate = synced === undefined ? delegatedScript(own) : null
      // `npm run pack` runs `prepack` too, as pnpm, Yarn 1 and Bun do: a script
      // named for a verb folds its hooks like any other.
      const hook = (h: string): boolean => has(h) && runsHook(hooksBy, h, scripts[name] as string)
      const hooks = [`pre${name}`, `post${name}`].filter(hook)
      // A group over a script that is no task (`setup: npm run prepare`) named
      // a task nothing defines, and the run `vx init` suggested refused the
      // config.
      if (delegate !== null && isTask(delegate) && delegate !== name && hooks.length === 0) {
        // A group: no exec, the graph runs the target. `npm test` calling
        // `vitest` through `npm run test:unit` is two tasks, not a subprocess.
        const task: Record<string, unknown> = { dependsOn: [delegate] }
        if (AFTER_BUILD.has(name) && hasBuild && delegate !== 'build') {
          task['dependsOn'] = inBuild.has(name) ? [delegate] : [delegate, 'build']
        }
        tasks.push({ name, todos, task })
        continue
      }

      const command = foldScriptHooks(
        hook(`pre${name}`) ? (scripts[`pre${name}`] as string) : undefined,
        own,
        hook(`post${name}`) ? (scripts[`post${name}`] as string) : undefined,
        name,
        filesRead(meta.dir).has('npm_lifecycle_event'),
      )
      if (hooks.length > 0 && synced === undefined) {
        todos.push(
          `${hooksBy} ran ${hooks.map((h) => `\`${h}\``).join(' and ')} around this script without being asked; folded into the command in that order`,
        )
      }
      const sibling =
        meta === rootMeta
          ? undefined
          : siblingRun(
              own,
              meta.dir,
              metas.filter((m) => m !== root && m !== meta).map((m) => m.dir),
            )
      if (sibling !== undefined) {
        todos.push(
          `\`${sibling}\` runs another member's work outside the graph, again beside that member's own task: name that task under dependsOn (\`<member>#<task>\`) and drop it from the command`,
        )
      }
      // A chain of this package's own scripts (`check: pnpm run build && pnpm
      // run lint`) ran each again inside the command, beside the task of that
      // name: `vx run check` built twice. Named rather than turned into a
      // group, with the edges that keep the chain's order: `clean` and
      // `compile` under one dependsOn ran at once, a green build with no
      // `dist`. Through `run-s` / `run-p` / `npm-run-all` too (`build: run-p
      // build:*`), each segment naming every task it runs. A persistent one
      // has PERSISTENT_TODO.
      const persistent = isPersistent(name, scripts)
      // The folded hooks too: `prebuild: npm run clean` ran clean again inside build.
      const others = metas.filter((m) => m !== meta).map((m) => m.dir)
      const chain = [
        hook(`pre${name}`) ? (scripts[`pre${name}`] as string) : '',
        own,
        hook(`post${name}`) ? (scripts[`post${name}`] as string) : '',
      ].flatMap((c) => stillHere(c.split(/&&|;/), meta.dir, others))
      const ownRuns: string[] = []
      const steps: string[][] = []
      for (const whole of chain.map((c) => c.trim()).filter((c) => c !== '')) {
        // `x || exit 1` is x; behind any other `||`, x's failure is not the task's.
        const part = whole.replace(/\s*\|\|\s*exit(?:\s+\d+)?$/, '')
        const d = delegatedScript(part) ?? delegatedScript(withoutQuietArgs(part))
        const ran = (d !== null ? [[d]] : persistent ? [] : runnerSteps(part, text))
          .map((step) => step.filter((r) => r !== name && isTask(r)))
          .filter((step) => step.length > 0)
        // A `cd` inside the package (`stillHere`) does nothing by itself.
        if (/^cd\s/.test(part)) continue
        // What follows the command's own work must follow it still.
        if (ran.length === 0) break
        ownRuns.push(part)
        steps.push(...ran)
      }
      const order: [string, string][] = []
      for (const [i, step] of steps.entries())
        for (const t of new Set(step))
          for (const before of new Set(steps[i - 1] ?? []))
            if (t !== before && !edges.get(t)?.has(before)) order.push([t, before])
      const ranTasks = new Set(steps.flat())
      const asked = [...order, ...[...ranTasks].map((t): [string, string] => [name, t])].filter(
        ([from, on]) => !edges.get(from)?.has(on),
      )
      for (const [from, on] of asked) waits(from, on)
      const loops = asked.some(([from, on]) => reaches(on, from))
      if (loops) for (const [from, on] of asked) edges.get(from)!.delete(on)
      if (ownRuns.length > 0 && !loops && synced === undefined) {
        const list = ownRuns.map((r) => `\`${r}\``).join(', ')
        const keep = order.map(([t, before]) => `\`${before}\` to \`${t}\`'s dependsOn`)
        todos.push(
          `${list} ${ownRuns.length === 1 ? 'runs' : 'run'} this package's own ${
            ranTasks.size === 1
              ? 'task again inside the command, beside that task: name it'
              : 'tasks again inside the command, beside those tasks: name them'
          } under dependsOn and drop ${ownRuns.length === 1 ? 'it' : 'them'} from the command${
            keep.length === 0 ? '' : `, and to keep their order add ${keep.join(', ')}`
          }`,
        )
      }
      const exec: Record<string, unknown> = { command }
      const runs = synced ?? inScriptShell(command, meta.dir, hookMemo)
      if (runs !== undefined) replaced.push([exec, runs])
      const npm = npmEnv(
        synced ?? command,
        name,
        hooks.length > 0,
        meta.packageJson,
        filesRead(meta.dir),
        berry,
      )
      const outside = shellVarsOf(name, scripts, text)
      if (Object.keys(npm.define).length > 0 || outside.length > 0)
        exec['env'] = {
          ...(outside.length > 0 ? { passThrough: outside } : {}),
          ...(Object.keys(npm.define).length > 0 ? { define: npm.define } : {}),
        }
      if (npm.readsManifest) readsManifest = true
      for (const v of npm.unset) {
        todos.push(
          `the script reads $${v}, which the package manager sets and vx does not: define it under exec.env.define or drop it`,
        )
      }
      const task: Record<string, unknown> = { exec }
      if (persistent) {
        exec['persistent'] = {}
        todos.push(PERSISTENT_TODO)
      }
      if (name === 'build') {
        task['dependsOn'] = ['^build']
        todos.push(cacheTodo(own, buildInfoOf(own), shellVarsOf(name, scripts, text)))
        const reach = undeclaredTscTodo(tsc.read, meta, metas, own, root?.dir)
        if (reach !== null) todos.push(reach)
      } else if (AFTER_BUILD.has(name) && hasBuild) {
        task['dependsOn'] = [inBuild.has(name) ? '^build' : 'build']
      }
      tasks.push({ name, todos, task })
    }
    for (const [name, why] of refused) {
      tasks.push({
        name,
        todos: [
          `script ${JSON.stringify(name)} not migrated: its name ${why} — rename the script, or add it by hand under another name`,
        ],
        task: null,
      })
    }
    upstreamBuildOnWorker(tasks, buildInfoOf)
    if (tasks.length > 0) {
      const importLines = readsManifest ? [MANIFEST_IMPORT] : []
      projects.push({ name: meta.name, dir: meta.dir, importLines, tasks })
    }
  }
  const owner = metas[0] === undefined ? undefined : ownerOf(metas[0].dir, hookMemo)
  if (owner?.manager === 'berry' && usesPnp(owner.at)) notes.push(PNP_NOTE)

  if (lifecycleBuilds.length > 0) {
    const [name, hook, command] = lifecycleBuilds[0]!
    const more = lifecycleBuilds.length - 1
    notes.push(
      `${lifecycleBuilds.length === 1 ? 'a package builds' : `${lifecycleBuilds.length} packages build`} only in a lifecycle script (\`${hook}: ${command}\` in ${name}${more > 0 ? ` and ${more} more` : ''}), which the package manager runs on pack or install and vx never runs: ${
        // A second run keeps a config that is there, and adds no script to it.
        projects.some((p) => p.name === name)
          ? "add a `build` task running it to that package's vx config, then run `vx lock`"
          : 'add a `build` script running it and run `vx-migrate` again'
      }`,
    )
  }
  const lerna = metas.length === 1 ? lernaPackages(metas[0]!.dir) : undefined
  if (lerna !== undefined) notes.push(lernaNote(lerna))
  rootBinBuilds(projects, metas, root?.packageJson ?? outside)
  // Once the script's own words are read.
  for (const [exec, run] of replaced) exec['command'] = run
  breakBuildCycles(projects, metas)
  pruneOrphanPersistentNotes(projects, PERSISTENT_TODO)
  return {
    headerNotes: [
      // Where to add one is the TODO's to say, when there is one: an Nx repo
      // whose only script is `codegen` read "`build` carries a TODO" over "0
      // TODOs" (the first-five-minutes walk).
      'each script became a task with its command verbatim; caching needs declared inputs and outputs, so no task got `cache: true`',
      'a task gets only the environment variables it lists: `exec.env.passThrough` has the ones a script names, so add the ones its files read, and move one that changes the output to `inputs.env`',
    ],
    projects,
    extraFiles: [],
    notes,
  }
}

const DEP_FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']

const depsOf = (manifest: object | undefined): Set<string> =>
  new Set(
    DEP_FIELDS.flatMap((f) => {
      const deps = (manifest as Record<string, unknown> | undefined)?.[f]
      return typeof deps === 'object' && deps !== null ? Object.keys(deps) : []
    }),
  )

/** The bin names a manifest declares: `bin: './cli.js'` is named after the package. */
function binsOf(manifest: object, name: string): string[] {
  const bin = (manifest as Record<string, unknown>)['bin']
  if (typeof bin === 'string') return [name.replace(/^@[^/]+\//, '')]
  return typeof bin === 'object' && bin !== null ? Object.keys(bin) : []
}

/**
 * A member's script that runs a workspace package's bin it gets only
 * through the root's dependencies (vite's playgrounds run `vite` from the
 * root's `vite: workspace:*`) has no `^build` edge to that package: 64 of
 * 70 playground builds ran before vite's own (Growth's trial 4, F9). Each
 * such task waits on that package's build too.
 */
function rootBinBuilds(
  projects: GeneratedProject[],
  metas: readonly PackageMeta[],
  rootManifest: object | undefined,
): void {
  const fromRoot = depsOf(rootManifest)
  if (fromRoot.size === 0) return
  const builds = new Set(
    projects
      .filter((p) => p.tasks.some((t) => t.name === 'build' && t.task !== null))
      .map((p) => p.name),
  )
  const owner = new Map<string, string>()
  for (const m of metas)
    if (fromRoot.has(m.name) && builds.has(m.name))
      for (const b of binsOf(m.packageJson, m.name)) owner.set(b, m.name)
  if (owner.size === 0) return
  const metaOf = new Map(metas.map((m) => [m.name, m]))
  for (const p of projects) {
    const own = depsOf(metaOf.get(p.name)?.packageJson)
    for (const t of p.tasks) {
      const command = (t.task?.['exec'] as { command?: unknown } | undefined)?.command
      if (typeof command !== 'string') continue
      const needs = new Set(
        command
          .split(/[\s;&|()]+/)
          .map((w) => owner.get(w))
          .filter((n): n is string => n !== undefined && n !== p.name && !own.has(n)),
      )
      if (needs.size === 0) continue
      const deps = Array.isArray(t.task!['dependsOn']) ? (t.task!['dependsOn'] as string[]) : []
      t.task!['dependsOn'] = [...deps, ...[...needs].sort().map((n) => `${n}#build`)]
    }
  }
}

/**
 * pnpm sorts a dependency cycle away and builds anyway; vx's `^build`
 * refuses it, so the config init wrote failed its first run (nuxt:
 * `@nuxt/nitro-server` devDepends on `nuxt`, which depends on it; vitest's
 * browser packages). A package in a cycle of builds waits, instead of on
 * `^build`, on each build outside its cycle that `^build` reaches (through
 * packages with none, as core walks it), with a TODO to order the cycle.
 */
function breakBuildCycles(projects: GeneratedProject[], metas: readonly PackageMeta[]): void {
  const builds = new Set(
    projects
      .filter((p) => p.tasks.some((t) => t.name === 'build' && t.task !== null))
      .map((p) => p.name),
  )
  if (builds.size < 2) return
  // The edges the lockfile plugin init declares will give `^build`: the
  // manager installs what a manifest names, so a key naming a workspace
  // package is one. Core's graph reads no manifest; this mapper reads
  // package.json throughout.
  const names = new Set(metas.map((m) => m.name))
  const direct = new Map<string, string[]>()
  for (const m of metas) {
    const own = new Set<string>()
    for (const field of [
      m.packageJson.dependencies,
      m.packageJson.devDependencies,
      m.packageJson.optionalDependencies,
    ]) {
      if (field === null || typeof field !== 'object') continue
      for (const key of Object.keys(field)) if (key !== m.name && names.has(key)) own.add(key)
    }
    direct.set(m.name, [...own])
  }
  const directDeps = (name: string): readonly string[] => direct.get(name) ?? []
  const holders = new Map<string, string[]>()
  for (const name of builds) {
    const found = new Set<string>()
    const visited = new Set([name])
    const frontier = [...directDeps(name)]
    while (frontier.length > 0) {
      const at = frontier.pop()!
      if (visited.has(at)) continue
      visited.add(at)
      if (builds.has(at)) found.add(at)
      else frontier.push(...directDeps(at))
    }
    holders.set(name, [...found].sort())
  }
  for (const cycle of cyclesOf(holders)) {
    const members = new Set(cycle)
    for (const p of projects) {
      if (!members.has(p.name)) continue
      const at = p.tasks.find(
        (t) =>
          Array.isArray(t.task?.['dependsOn']) &&
          (t.task['dependsOn'] as string[]).includes('^build'),
      )
      if (at === undefined) continue
      const outside = holders
        .get(p.name)!
        .filter((h) => !members.has(h))
        .map((h) => `${h}#build`)
      at.task!['dependsOn'] = (at.task!['dependsOn'] as string[]).flatMap((d) =>
        d === '^build' ? outside : [d],
      )
      at.todos.push(
        `its package is in a dependency cycle (${cycle.join(', ')}), where \`^build\` would refuse the run — it waits on the builds outside the cycle; order the ones inside it by hand`,
      )
    }
  }
}

/** The strongly connected components of more than one node (Tarjan), each sorted. */
function cyclesOf(edges: ReadonlyMap<string, readonly string[]>): string[][] {
  const index = new Map<string, number>()
  const low = new Map<string, number>()
  const stack: string[] = []
  const onStack = new Set<string>()
  const out: string[][] = []
  const visit = (v: string): void => {
    index.set(v, index.size)
    low.set(v, index.get(v)!)
    stack.push(v)
    onStack.add(v)
    for (const w of edges.get(v) ?? []) {
      if (!index.has(w)) {
        visit(w)
        low.set(v, Math.min(low.get(v)!, low.get(w)!))
      } else if (onStack.has(w)) {
        low.set(v, Math.min(low.get(v)!, index.get(w)!))
      }
    }
    if (low.get(v) === index.get(v)) {
      const comp: string[] = []
      let w: string
      do {
        w = stack.pop()!
        onStack.delete(w)
        comp.push(w)
      } while (w !== v)
      if (comp.length > 1) out.push(comp.sort())
    }
  }
  for (const v of [...edges.keys()].sort()) if (!index.has(v)) visit(v)
  return out
}

/** The member whose directory holds every other member's, if one does. */
function workspaceRootOf(metas: readonly PackageMeta[]): PackageMeta | undefined {
  const outer = metas.reduce((a, b) => (b.dir.length < a.dir.length ? b : a))
  const prefix = outer.dir.endsWith(path.sep) ? outer.dir : outer.dir + path.sep
  return metas.every((m) => m === outer || m.dir.startsWith(prefix)) ? outer : undefined
}
