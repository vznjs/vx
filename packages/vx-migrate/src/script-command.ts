// The command a package.json script becomes. Inlining the body is the
// rule — one process less per task than `<pm> run <name>` — with two npm
// conventions mapped rather than lost:
//
// - `pre<name>` / `post<name>` hooks, which npm and pnpm run around
//   `<name>` without being asked, are folded into the command in that
//   order (novu's `prebuild` copies the CSS its `build` inlines;
//   Nx and Turbo run `pnpm run build`, so they get the hooks
//   for free). A script named for a verb (`version`, `pack`) is no
//   exception: `npm run version` runs `preversion` too, as pnpm, Yarn 1
//   and Bun do. pnpm runs no hook the script's own text names
//   (`runsHook`).
// - yarn ≥ 2 runs scripts in its own shell, where `run` is a builtin
//   (`run -T rollup -c` is "the root's rollup", `run build:code` the
//   sibling script); inlined into sh that body is `run: command not
//   found` in every strapi package, so such a script runs
//   through `yarn run <name>`, exactly as Nx and Turbo run it — and yarn
//   ≥ 2 runs no pre/post hooks, so none are folded there either.
// - A Yarn Plug'n'Play workspace has no node_modules: a dependency's
//   `require` resolves only through `.pnp.cjs` and its bins only through
//   the shims `yarn run` writes, so inlined, `node -e "require('left-pad')"`
//   was MODULE_NOT_FOUND. Every script runs as `yarn run <name>`.

import { existsSync, readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { shellQuote } from './nx-command.js'

/**
 * Does the command read the script's name from `$npm_lifecycle_event`,
 * spelled or not? Wireit (`"build": "wireit"`, react-router's packages)
 * reads it from the environment to find its own config: run by vx with
 * none set, every such build failed "wireit must be launched with npm run".
 */
export function readsLifecycleEvent(command: string): boolean {
  return (
    npmVarsNamed(command).includes('npm_lifecycle_event') ||
    /(^|&&|\|\||;)\s*wireit(\s|$)/.test(command)
  )
}

/**
 * Each `npm_*` variable a command reads: `$npm_package_version`, and a name
 * the manager sets however it is spelled (`node -p "process.env.npm_package_version"`
 * read `undefined`). One the command assigns (`npm_config_yes=true npx …`) is not a read.
 */
export function npmVarsNamed(command: string): string[] {
  return [
    ...command.matchAll(
      /\$\{?(npm_\w+)|(?<![\w-])(npm_(?:package|lifecycle|config)_\w+)(?!\w|=(?!=))/g,
    ),
  ].map((m) => (m[1] ?? m[2])!)
}

/** Every task gets these, or the shell keeps them itself; the manager's own have their TODO. */
const NOT_FROM_OUTSIDE =
  /^(?:npm_\w+|INIT_CWD|PROJECT_CWD|PATH|HOME|SHELL|USER|LOGNAME|TMPDIR|TEMP|TMP|LANG|LC_ALL|LC_CTYPE|TERM|COLORTERM|FORCE_COLOR|NO_COLOR|CI|NODE_OPTIONS|PWD|OLDPWD|IFS|PPID|RANDOM|LINENO|SECONDS|OPTARG|OPTIND)$/

/** Where a command starts: the script's start, behind an operator, or behind a keyword. */
const AT_COMMAND = String.raw`(?:^|[;&|(){}\n]|\b(?:do|then|else)\s)\s*`
const ASSIGNS = new RegExp(
  `${AT_COMMAND}(?:(?:export|local|readonly)\\s+)?([A-Za-z_]\\w*)\\+?=`,
  'g',
)
const FILLS = new RegExp(
  `${AT_COMMAND}(?:while\\s+)?(?:for|read(?:\\s+-\\w+)*)\\s+([A-Za-z_]\\w*)`,
  'g',
)

/**
 * The variables a command reads from the shell that starts it (`$BUMP`,
 * `${API_URL:-x}`): a task sees only what it lists, so `${BUMP:-patch}` took
 * its default under a green run. None in single quotes or behind a `\`, nor
 * one the command has set by then (`X=1; …$X`, `for t in …`, `read t`);
 * `PORT=${PORT:-1}` reads the shell's. One too many costs nothing.
 */
export function shellVarsNamed(command: string): string[] {
  // `bare` is `text` with what double quotes hold blanked: no command starts there.
  let text = ''
  let bare = ''
  let double = false
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!
    if (c === '\\') {
      i++
      text += '_'
      bare += '_'
    } else if (c === "'" && !double) {
      const end = command.indexOf("'", i + 1)
      if (end === -1) break
      i = end
      text += '_'
      bare += '_'
    } else {
      if (c === '"') double = !double
      text += c
      bare += double || c === '"' ? '_' : c
    }
  }
  // From where each name is the command's own.
  const own = new Map<string, number>()
  const set = (name: string, at: number): void => {
    if (at < (own.get(name) ?? Infinity)) own.set(name, at)
  }
  for (const m of bare.matchAll(ASSIGNS)) {
    const from = m.index + m[0].length
    // Behind the statement: `X=1 cmd $X` reads the shell's too.
    const end = bare.slice(from).search(/[;&|\n]/)
    if (end !== -1) set(m[1]!, from + end)
  }
  for (const m of bare.matchAll(FILLS)) set(m[1]!, m.index + m[0].length)
  const read = [...text.matchAll(/\$(?:\{#?)?([A-Za-z_]\w*)/g)]
    .filter((m) => m.index < (own.get(m[1]!) ?? Infinity))
    .map((m) => m[1]!)
  return [...new Set(read)].filter((v) => !NOT_FROM_OUTSIDE.test(v))
}

const YARN_RUN_BUILTIN = /(^|&&|\|\||;|\(|\|)\s*run\s/

function usable(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

export function scriptCommand(
  name: string,
  body: string,
  scripts: Readonly<Record<string, unknown>> = {},
  pnp = false,
  /** `runsScriptHooks`'s manager, or false where it runs no `pre` / `post` hook. */
  hooks: boolean | string = true,
  /** `foldScriptHooks`'s `events`. */
  events = false,
): string {
  if (pnp) return yarnRun(name)
  const hook = (h: string): string | undefined =>
    runsHook(hooks, h, body) && usable(scripts[h]) ? scripts[h] : undefined
  const parts = [hook(`pre${name}`), body, hook(`post${name}`)]
  if (parts.some((p) => p !== undefined && YARN_RUN_BUILTIN.test(p))) return yarnRun(name)
  return foldScriptHooks(parts[0], body, parts[2], name, events)
}

/**
 * Whether the manager `by` (`runsScriptHooks`'s answer; true for one that
 * runs them) runs hook `hook` around a script whose text is `body`. pnpm
 * (9 to 12) runs none the script's text names, by substring:
 * `"build": "pnpm run prebuild && … && pnpm run postbuild"` (zustand) runs
 * each once. Folded anyway, the postbuild ran twice and failed. npm, Bun
 * and Yarn 1 run it whatever the text says.
 */
export function runsHook(by: boolean | string | null, hook: string, body: string): boolean {
  if (by === null || by === false) return false
  return by !== 'pnpm' || !body.includes(hook)
}

/**
 * A script with the `pre<name>` / `post<name>` hooks npm runs around it,
 * as ONE sh command. Each part runs in its own subshell, so a `;` or an
 * `exit` in one ends that part alone, and the chain stops at the first
 * that fails, as npm stops. The parts sit in a function the forwarded
 * `--` args are appended to, and only the body takes them, as npm appends
 * them to the script and never to its hooks: a plain ` && ` join handed
 * them to the post hook, and `test -f x && echo A; echo B` ran `echo B`
 * after a failed pre hook. npm appends them as TEXT: no part sees them as
 * `$1`…, so the function quotes them into `vx_a`, clears its positional
 * parameters, and evals the body with `vx_a` after it. Each part ends on
 * its own line, so a trailing `# comment` cannot swallow the paren. npm
 * runs each part as a script of its own, `npm_lifecycle_event` its name
 * (`prebuild`, `build`, `postbuild`), so a part reading it gets its own:
 * one value for the task, or none, was wrong for two of the three. A
 * script with no hooks is its body, verbatim.
 *
 * Where `"$@"` after the body means the same as the args appended as text
 * (`plain`, `takesArgs`), the function is one line and the quoting is left
 * out: a run prints the command, and 12 lines of it hid the output.
 */
export function foldScriptHooks(
  pre: string | undefined,
  body: string,
  post: string | undefined,
  name: string,
  /**
   * Every part sets its event, not only one whose text reads it: the live
   * plugins, where a file a part runs (a webpack config) reads it too.
   */
  events = false,
): string {
  if (pre === undefined && post === undefined) return body
  const list = [pre, body, post]
  if (list.every((p) => p === undefined || plain(p)) && takesArgs(body)) {
    const names = [`pre${name}`, name, `post${name}`]
    const own = list.some((p) => p !== undefined && (events || readsLifecycleEvent(p)))
    // `((` opens arithmetic in bash, macOS's sh.
    const parts = list.flatMap((p, i) =>
      p === undefined
        ? []
        : [
            `(${own ? `npm_lifecycle_event=${shellQuote(names[i]!)}; ` : p.startsWith('(') ? ' ' : ''}${p}${i === 1 ? ' "$@"' : ''})`,
          ],
    )
    return `vx_script() { ${own ? 'export npm_lifecycle_event; ' : ''}${parts.join(' && ')}; }; vx_script`
  }
  const quoted = `'${body.replaceAll("'", `'\\''`)}'`
  const event = (part: string, as: string): string =>
    events || readsLifecycleEvent(part)
      ? `npm_lifecycle_event=${shellQuote(as)}; export npm_lifecycle_event\n`
      : ''
  const parts = [
    ...(pre === undefined ? [] : [`(${event(pre, `pre${name}`)}${pre}\n)`]),
    `(${event(body, name)}eval ${quoted}"$vx_a"\n)`,
    ...(post === undefined ? [] : [`(${event(post, `post${name}`)}${post}\n)`]),
  ]
  return `vx_script() {\n${QUOTE_ARGS}\nset --\n${parts.join(' && ')}\n}\nvx_script`
}

/** A part that ends on its own line and reads no positional parameter: `)` may follow it. */
const plain = (part: string): boolean =>
  !/[#\n\r]|\\$|&\s*$|\$\{?[@*0-9]|\$\{[#!]|<</.test(part.trimEnd()) &&
  !/\b(?:set|shift|getopts)\b/.test(part)

/** Whether a word can follow `body`: it ends in a command's own word, not `;`, `)`, `}` or `done`. */
const takesArgs = (body: string): boolean =>
  /[\w"'./*@:=,%+-]$/.test(body) && !/(?:^|[\s;])(?:fi|done|esac)$/.test(body)

/** Each argument single-quoted into `vx_a`, in sh alone (no spawn per arg). */
const QUOTE_ARGS =
  `vx_q="'" vx_a=\n` +
  `for vx_s in "$@"; do vx_r=; while :; do case $vx_s in *"$vx_q"*) ` +
  `vx_r="$vx_r\${vx_s%%"$vx_q"*}'\\''"; vx_s=\${vx_s#*"$vx_q"};; *) break;; esac; done; ` +
  `vx_a="$vx_a '$vx_r$vx_s'"; done`

/**
 * The `$npm_*` variables `<pm> run` sets that each package's own committed
 * files read (a Vite config's `process.env.npm_package_version`, a webpack
 * config's `npm_lifecycle_event`), by package directory: a written config
 * defines these as if the script named them. Inlined, the script ran
 * without them and built `undefined`. A file counts for the deepest package
 * holding it; its manifest, docs and vx's own files do not count. Outside a
 * git repository, none.
 */
export function npmVarsReadIn(dirs: readonly string[]): (dir: string) => ReadonlySet<string> {
  const none: ReadonlySet<string> = new Set()
  const at = new Map<string, Set<string>>()
  const top = dirs.length === 0 ? '' : gitOut(dirs[0]!, ['rev-parse', '--show-toplevel']).trim()
  if (top === '') return () => none
  // git answers real paths: a package reached through a symlink compares by its own.
  const real = new Map(dirs.map((d) => [realOr(d), d]))
  const out = gitOut(top, [
    '-c',
    'color.grep=false',
    'grep',
    '-I',
    '-o',
    '-z',
    '--no-line-number',
    '--no-column',
    '--no-color',
    '-E',
    'npm_(package_(name|version|config_[A-Za-z0-9_]+)|lifecycle_event)',
    '--',
    '.',
    ':!:**/package.json',
    ':!:package.json',
    ':!:*.md',
    ':!:**/vx.config.*',
    ':!:vx.config.*',
    ':!:**/vx.lock.json',
    ':!:vx.lock.json',
    ':!:.vx',
    ':!:**/.vx',
    // A workflow file names them for the CI job, not for a package's script.
    ':!:.github',
  ])
  const byDepth = [...real.keys()].sort((a, b) => b.length - a.length)
  for (const line of out.split('\n')) {
    const cut = line.indexOf('\0')
    if (cut === -1) continue
    const v = line.slice(cut + 1)
    // A cut-short last line (git stopped on an unreadable file) names no whole variable.
    if (!NPM_VAR.test(v)) continue
    const file = path.join(top, line.slice(0, cut))
    const owner = byDepth.find((d) => file.startsWith(d.endsWith(path.sep) ? d : d + path.sep))
    if (owner === undefined) continue
    const dir = real.get(owner)!
    let vars = at.get(dir)
    if (vars === undefined) at.set(dir, (vars = new Set()))
    vars.add(v)
  }
  return (dir) => at.get(dir) ?? none
}

const NPM_VAR = /^npm_(package_(name|version|config_[A-Za-z0-9_]+)|lifecycle_event)$/

function realOr(dir: string): string {
  try {
    return realpathSync(dir)
  } catch {
    return dir
  }
}

/**
 * git's stdout, or '' when it cannot start (no git, a directory that is gone).
 * A failing exit keeps what it printed: `git grep` exits 2 on one unreadable
 * file after printing every match it found.
 */
function gitOut(cwd: string, args: string[]): string {
  try {
    return Bun.spawnSync(['git', ...args], {
      cwd,
      stdout: 'pipe',
      stderr: 'ignore',
    }).stdout.toString()
  } catch {
    return ''
  }
}

/**
 * `$npm_package_config_<key>` by variable: npm, pnpm and yarn set one for
 * each scalar field of the manifest's `config`, a nested object's or array's
 * joined by `_` (`config.db.port` is `npm_package_config_db_port`), so
 * `--port $npm_package_config_port` reads `"config": { "port": 8080 }`
 * (probed; bun sets only top-level strings). A boolean is its text, as pnpm
 * and yarn set it; a null and a key a shell variable cannot name are left
 * out. `path` is the field in the manifest; `text`, a value that is no string
 * (written as `String(…)`, since a define is text).
 */
export function npmConfigVars(manifest: {
  readonly config?: unknown
}): ReadonlyMap<string, { readonly path: string; readonly value: string; readonly text: boolean }> {
  const out = new Map<string, { path: string; value: string; text: boolean }>()
  const walk = (v: unknown, name: string, path: string): void => {
    if (typeof v === 'string') out.set(name, { path, value: v, text: false })
    else if (typeof v === 'number' || typeof v === 'boolean')
      out.set(name, { path, value: String(v), text: true })
    else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${name}_${i}`, `${path}[${i}]`))
    else if (v !== null && typeof v === 'object')
      for (const [k, x] of Object.entries(v))
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) walk(x, `${name}_${k}`, `${path}.${k}`)
  }
  const config = manifest.config
  if (config !== null && typeof config === 'object' && !Array.isArray(config))
    walk(config, 'npm_package_config', 'config')
  return out
}

/** `yarn run <name>`, the name one shell word: `a b` ran script `a` with an argument. */
function yarnRun(name: string): string {
  return `yarn run ${shellQuote(name)}`
}

const pnpmRun = (name: string): string => `pnpm run ${shellQuote(name)}`

/** Whether `command` is `<manager> run <name>`, which sets the script's own environment. */
export function runByManager(command: string, name: string): boolean {
  return command === yarnRun(name) || command === pnpmRun(name)
}

/**
 * The command of a script `syncInjectedDepsAfterScripts` names: after it pnpm
 * copies the package into the projects that install it injected; inlined,
 * those built with the old copy, green. The mappers read the script's own text
 * for all else they decide and put this in its place last.
 */
export function pnpmSynced(
  name: string,
  dir: string,
  memo: Map<string, Owner>,
): string | undefined {
  const { manager, at } = ownerOf(dir, memo)
  if (manager !== 'pnpm') return undefined
  let synced = syncedBy.get(memo)
  if (synced === undefined) syncedBy.set(memo, (synced = new Map()))
  let named = synced.get(at)
  if (named === undefined) synced.set(at, (named = syncedScripts(at)))
  return named.has(name) ? pnpmRun(name) : undefined
}

/**
 * `command` in the shell the repo has its scripts run by (`script-shell`), or
 * undefined where that is sh: `src/{a,b}.ts` named one file in dash, green.
 */
export function inScriptShell(
  command: string,
  dir: string,
  memo: Map<string, Owner>,
): string | undefined {
  const shell = scriptShell(dir, memo)
  // Another one (`pwsh`, `fish`) reads none of this.
  if (shell === undefined || !/^(?:[\w./-]*\/)?(?:bash|zsh|ksh)$/.test(shell)) return undefined
  // Forwarded arguments are the script's text, as the manager appends them:
  // `"$@"` where that means the same, else each quoted, no part's own `$1`.
  const text =
    command.startsWith('vx_script() {') || (plain(command) && endsInWord(command))
      ? `${command} "$@"`
      : `vx_a=; for vx_x do vx_a="$vx_a $(printf %q "$vx_x")"; done; set --; ` +
        `eval ${shellQuote(command)}"$vx_a"`
  return `${shell} -c ${shellQuote(text)} ${path.basename(shell)}`
}

/** `takesArgs`, and a brace list ends a word too: `src/{a,b}`. */
const endsInWord = (command: string): boolean =>
  takesArgs(command) || /\{[^\s{}]*(?:,|\.\.)[^\s{}]*\}$/.test(command)

function scriptShell(dir: string, memo: Map<string, Owner>): string | undefined {
  const { manager, at } = ownerOf(dir, memo)
  // Bun and Yarn 2+ run a script by a shell of their own.
  if (manager !== 'npm' && manager !== 'pnpm' && manager !== 'yarn') return undefined
  if (manager === 'pnpm') {
    const yaml = readIn(at, 'pnpm-workspace.yaml')
    const files = [yaml, ...pnpmIncludes(yaml, 'scriptShell').map((file) => readIn(at, file))]
    for (const text of files)
      try {
        const named = yamlRecord(text)?.['scriptShell']
        if (typeof named === 'string') return named
      } catch {}
  }
  const yarnrc = manager === 'yarn' ? readIn(at, '.yarnrc') : undefined
  return /^\s*"?script-shell"?\s+"?([^"\n]+?)"?\s*$/m.exec(yarnrc ?? '')?.[1] ?? npmrcShell(dir, at)
}

/** As the repo's `.npmrc` sets it: beside the lockfile, or with none the nearest that does, up to the git root. */
function npmrcShell(dir: string, at: string): string | undefined {
  const inFile = (d: string): string | undefined => {
    // As ini reads it: the last line counts, a `#` or `;` ends a bare value.
    const lines = [...(readIn(d, '.npmrc') ?? '').matchAll(/^\s*script-shell\s*=\s*(.*)$/gm)]
    const value = lines.at(-1)?.[1]
    if (value === undefined) return undefined
    return /^(["'])(.*?)\1/.exec(value)?.[2] ?? value.split(/[#;]/)[0]!.trim()
  }
  if (path.dirname(at) !== at) return inFile(at)
  for (let d = dir; path.dirname(d) !== d; d = path.dirname(d)) {
    const shell = inFile(d)
    if (shell !== undefined || existsSync(path.join(d, '.git'))) return shell
  }
  return undefined
}

/** The scripts each pnpm workspace syncs after, read once per mapping (its `memo`). */
const syncedBy = new WeakMap<Map<string, Owner>, Map<string, ReadonlySet<unknown>>>()

/** Named anywhere pnpm reads it: one too many only costs pnpm's start. */
function syncedScripts(root: string): ReadonlySet<unknown> {
  const key = 'syncInjectedDepsAfterScripts'
  const yaml = readIn(root, 'pnpm-workspace.yaml')
  const from = (text: string | undefined): unknown[] => {
    try {
      const list = yamlRecord(text)?.[key]
      return Array.isArray(list) ? list : []
    } catch {
      return []
    }
  }
  const npmrc = readIn(root, '.npmrc') ?? ''
  return new Set([
    ...from(yaml),
    ...pnpmIncludes(yaml, key).flatMap((file) => from(readIn(root, file))),
    ...[...npmrc.matchAll(/^\s*sync-injected-deps-after-scripts(?:\[\])?\s*=\s*(.+?)\s*$/gm)].map(
      (m) => m[1],
    ),
  ])
}

/**
 * Yarn ≥ 2 links Plug'n'Play unless `.yarnrc.yml` names another `nodeLinker`.
 * Read once per mapping; synchronous so every mapper, the synchronous ones
 * included, can ask it. With no `.yarnrc.yml`, a Yarn 4 workspace that
 * corepack runs (`packageManager: yarn@4…`) is Plug'n'Play too: read as
 * not, its scripts were inlined and `require` found nothing (Yarn 4.19).
 */
export function yarnPnp(root: string): boolean {
  let rc: string
  try {
    rc = readFileSync(path.join(root, '.yarnrc.yml'), 'utf8')
  } catch {
    return ownerOf(root, new Map()).manager === 'berry'
  }
  const linker = /^nodeLinker:[ \t]*["']?([\w-]+)/m.exec(rc)?.[1]
  return linker === undefined || linker === 'pnp'
}

/** `.yarnrc.yml` as a mapping cache reads it: `yarnPnp` decides every script command from it. */
export async function yarnrcText(root: string): Promise<string> {
  return Bun.file(path.join(root, '.yarnrc.yml'))
    .text()
    .catch(() => '\0absent')
}

/**
 * The package manager that owns `dir`, when it runs `pre` / `post` hooks around
 * a script; null when it runs none. The manager is the nearest `packageManager`
 * field or lockfile, and its settings are read beside it, as each reads them
 * for a member too. Probed with a `prebuild` / `build` / `postbuild` trio: Yarn
 * 2+ runs none; npm runs none under `ignore-scripts=true` in `.npmrc`; pnpm
 * runs none under `enable-pre-post-scripts=false` there or
 * `enablePrePostScripts: false` in `pnpm-workspace.yaml`; Bun and Yarn 1 run
 * them whatever those say. No manager found is npm's default.
 */
export function runsScriptHooks(dir: string, memo: Map<string, Owner>): string | null {
  const { manager, at } = ownerOf(dir, memo)
  const read = (f: string) => readIn(at, f)
  const npmrc = read('.npmrc') ?? ''
  const set = (key: string, value: string): boolean =>
    new RegExp(`^\\s*${key}\\s*=\\s*${value}\\s*$`, 'm').test(npmrc)
  const runs =
    manager === 'berry'
      ? false
      : manager === 'npm'
        ? !set('ignore-scripts', 'true')
        : manager === 'pnpm'
          ? !set('enable-pre-post-scripts', 'false') &&
            !pnpmSkipsHooks(read('pnpm-workspace.yaml'), at)
          : true
  return runs ? manager : null
}

/**
 * `enablePrePostScripts: false` in `pnpm-workspace.yaml`, read as pnpm reads
 * it, as YAML: a line regex missed `false # hooks off` and a flow mapping,
 * which pnpm 10 honours, and folded hooks pnpm does not run. Or in a local
 * file its `include` delegates the setting to (pnpm 12.15+): pnpm 12.25
 * runs no hook then either.
 */
function pnpmSkipsHooks(yaml: string | undefined, dir: string): boolean {
  const off = (text: string | undefined): boolean => {
    try {
      return (yamlRecord(text)?.['enablePrePostScripts'] ?? true) === false
    } catch {
      return false
    }
  }
  if (off(yaml)) return true
  return pnpmIncludes(yaml, 'enablePrePostScripts').some((file) => off(readIn(dir, file)))
}

function yamlRecord(text: string | undefined): Record<string, unknown> | undefined {
  if (text === undefined) return undefined
  const doc = Bun.YAML.parse(text) as unknown
  return doc !== null && typeof doc === 'object' && !Array.isArray(doc)
    ? (doc as Record<string, unknown>)
    : undefined
}

/** Each local file `pnpm-workspace.yaml`'s `include` delegates `setting` to; all with none given. */
function pnpmIncludes(yaml: string | undefined, setting?: string): string[] {
  if (yaml === undefined || !yaml.includes('include')) return []
  let include: unknown
  try {
    include = yamlRecord(yaml)?.['include']
  } catch {
    return []
  }
  if (include === null || typeof include !== 'object' || Array.isArray(include)) return []
  return Object.entries(include).flatMap(([file, settings]) =>
    /^\.\.?\//.test(file) &&
    (setting === undefined ||
      settings === '*' ||
      (Array.isArray(settings) && settings.includes(setting)))
      ? [file]
      : [],
  )
}

/** The texts of the files `pnpm-workspace.yaml` includes: whether hooks run reads them too. */
export function pnpmIncludeTexts(root: string): string[] {
  return pnpmIncludes(readIn(root, 'pnpm-workspace.yaml')).map(
    (file) => readIn(root, file) ?? '\0absent',
  )
}

function readIn(dir: string, file: string): string | undefined {
  try {
    return readFileSync(path.join(dir, file), 'utf8')
  } catch {
    return undefined
  }
}

/** The package manager that owns a directory, and the directory that says so. */
export interface Owner {
  manager: string
  at: string
}

/**
 * The nearest `packageManager` field or lockfile from `dir` up: `berry` for
 * Yarn 2+, `yarn` for Yarn 1, else the manager's name; none found is npm.
 */
export function ownerOf(dir: string, memo: Map<string, Owner>): Owner {
  const known = memo.get(dir)
  if (known !== undefined) return known
  const read = (f: string) => readIn(dir, f)
  let manager: string | undefined
  try {
    // A byte-order mark is stripped, as npm, pnpm and discovery strip it:
    // JSON.parse threw on one and the field went unread.
    const manifest = (read('package.json') ?? '').replace(/^\uFEFF/, '')
    const pm = (JSON.parse(manifest) as { packageManager?: unknown }).packageManager
    // A manager vx knows nothing of (zod's `nub@0.8.3`) says nothing about
    // hooks: the lockfile beside it does, and "nub ran `postbuild`" was a claim
    // nothing had checked.
    if (typeof pm === 'string' && /^(npm|pnpm|yarn|bun)@/.test(pm))
      manager = /^yarn@([2-9]|\d{2,})/.test(pm) ? 'berry' : pm.split('@')[0]
  } catch {}
  if (manager === undefined) {
    const yarnLock = read('yarn.lock')
    if (yarnLock !== undefined) manager = yarnLock.includes('\n__metadata:') ? 'berry' : 'yarn'
    else if (existsSync(path.join(dir, 'pnpm-lock.yaml'))) manager = 'pnpm'
    else if (existsSync(path.join(dir, 'package-lock.json'))) manager = 'npm'
    else if (['bun.lock', 'bun.lockb'].some((f) => existsSync(path.join(dir, f)))) manager = 'bun'
  }
  const up = path.dirname(dir)
  const owner =
    manager !== undefined
      ? { manager, at: dir }
      : up === dir
        ? { manager: 'npm', at: dir }
        : ownerOf(up, memo)
  memo.set(dir, owner)
  return owner
}
