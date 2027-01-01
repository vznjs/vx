// Nix: each task a derivation in a default.nix at the workspace root, run
// by `nix-build` (src/adapters/nix-run.ts). Its declared inputs are the
// derivation's sources, matched in Nix at each evaluation; its `dependsOn`
// are derivation inputs; its env names are read with `builtins.getEnv`. Its
// declared outputs go to `$out`, and the run copies them back into the tree:
// the Nix store is the cache, and an unchanged derivation is not rebuilt.
// Omitted inputs are the project's git-tracked files, as a flake sees them.
// Every build runs in Nix's sandbox, so an undeclared file is out of reach.
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { optionalAsOutputs, type Adapter, type Command } from '../adapter.ts'
import { MEET, projectDir, type TaskReport, type WorkspaceSpec } from '../spec.ts'

const RUN = path.join(import.meta.dir, 'nix-run.ts')

/** Where the run leaves nix-build's own output, for `report`: in the case's home. */
export const LAST = '.home/nix-last.json'

/** Where builds run, in the case's home: a file a running task makes is visible there. */
export const BUILDS = '.home/nix-builds'

/**
 * What the run copied back from each task's `$out`, by task: a Nix user's
 * results stay in the store, so an untracked file a task's own build left is
 * never that task's source.
 */
export const RESTORED = '.home/nix-restored.json'

/** A Nix string literal. */
function nixStr(s: string): string {
  return `"${s
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"')
    .replaceAll('${', '\\${')
    .replaceAll('\n', '\\n')
    .replaceAll('\r', '\\r')
    .replaceAll('\t', '\\t')}"`
}

function nixValue(v: unknown): string {
  if (typeof v === 'string') return nixStr(v)
  if (typeof v === 'boolean' || typeof v === 'number') return String(v)
  if (Array.isArray(v)) return `[ ${v.map(nixValue).join(' ')} ]`
  return `{ ${Object.entries(v as Record<string, unknown>)
    .map(([k, x]) => `${nixStr(k)} = ${nixValue(x)};`)
    .join(' ')} }`
}

// A literal as POSIX extended and JS regexes both read it: in a bracket, or `\^`, `\\`.
const escapeRe = (s: string) => s.replace(/[.+*?()|[\]{}$]/g, '[$&]').replace(/[\\^]/g, '\\$&')

/** One of these regexes as JavaScript reads it: `[]]` is a literal `]` to POSIX, an empty class then `]` to JS. */
export const jsRegExp = (re: string): RegExp => new RegExp(`^(?:${re.replaceAll('[]]', '\\]')})$`)

/** A glob's body as a POSIX extended regex: `**` any depth, `*` and `?` within a segment, `[...]`, `{a,b}`. */
function globBody(g: string): string {
  let re = ''
  for (let i = 0; i < g.length; i++) {
    const c = g[i]!
    if (c === '*') {
      if (g[i + 1] === '*') {
        const atStart = i === 0 || g[i - 1] === '/'
        i++
        if (atStart && g[i + 1] === '/') {
          re += '(.*/)?'
          i++
        } else re += '.*'
      } else re += '[^/]*'
    } else if (c === '?') re += '[^/]'
    else if (c === '[' && g.indexOf(']', i + 2) !== -1) {
      const end = g.indexOf(']', i + 2)
      const cls = g.slice(i + 1, end)
      re += `[${cls.startsWith('!') ? `^${cls.slice(1)}` : cls}]`
      i = end
    } else if (c === '{') {
      let depth = 0
      let end = -1
      const parts: string[] = []
      let from = i + 1
      for (let j = i; j < g.length; j++) {
        if (g[j] === '[' && g.indexOf(']', j + 2) !== -1) j = g.indexOf(']', j + 2)
        else if (g[j] === '{') depth++
        else if (g[j] === '}' && --depth === 0) {
          end = j
          break
        } else if (g[j] === ',' && depth === 1) {
          parts.push(g.slice(from, j))
          from = j + 1
        }
      }
      if (end === -1) {
        re += '\\{'
        continue
      }
      parts.push(g.slice(from, end))
      re += `(${parts.map((part) => globBody(part.replace(/^(\.\/)+/, ''))).join('|')})`
      i = end
    } else if (c === '\\' && i + 1 < g.length) re += escapeRe(g[++i]!)
    else re += escapeRe(c)
  }
  return re
}

/**
 * Workspace-root-relative regexes for `globs` under `dir`: a file matches
 * one, or sits in a directory that does. `!` globs go to the exclusions.
 */
export function globRegexes(
  dir: string,
  globs: string[],
  /** A sandbox grant: a glob's last segment matches a folder's entry, not its contents (vx, 2026-12-11). */
  exact = false,
): { inc: string[]; exc: string[] } {
  const prefix = dir === '.' ? '' : `${escapeRe(dir)}/`
  // A `.` segment is the directory it sits in: `src/.` is `src`.
  const re = (g: string) => {
    const body = g
      .replace(/(^|\/)\.(?=\/|$)/g, '$1')
      .replace(/^\/+/, '')
      .replace(/\/+$/, '')
    // Braces are alternatives and an escaped bracket a name: vx binds both whole.
    const glob = /(?<!\\)[*?[]/.test(body.slice(body.lastIndexOf('/') + 1))
    // A glob ending in a slash is what is inside each match (`src/*/` is `src/*/**`).
    if (exact && glob && g.endsWith('/')) return `${prefix}${globBody(body)}/.*`
    const whole = !exact || !glob
    return `${prefix}${globBody(body)}${whole ? '(/.*)?' : ''}`
  }
  return {
    inc: globs.filter((g) => !g.startsWith('!')).map(re),
    exc: globs.filter((g) => g.startsWith('!')).map((g) => re(g.slice(1))),
  }
}

/**
 * `^task`: the task in each workspace dependency, and through a dependency
 * that lacks it, in that one's own; a project naming itself is no edge.
 */
function caret(ws: WorkspaceSpec, from: string, task: string): string[] {
  const declared = (p: string) => ws.projects[p]?.tasks?.[task] !== undefined
  if (!Object.keys(ws.projects).some(declared))
    return (ws.projects[from]?.deps ?? []).map((d) => `${d}#${task}`)
  const out: string[] = []
  const seen = new Set([from])
  const visit = (p: string) => {
    for (const d of ws.projects[p]?.deps ?? []) {
      if (seen.has(d)) continue
      seen.add(d)
      if (declared(d)) out.push(`${d}#${task}`)
      else visit(d)
    }
  }
  visit(from)
  return out
}

/** The task data the Nix side turns into derivations. */
function specs(ws: WorkspaceSpec) {
  const out: Record<string, unknown> = {}
  const dirs = Object.entries(ws.projects).map(([n, p]) => projectDir(n, p))
  for (const [name, p] of Object.entries(ws.projects)) {
    const dir = projectDir(name, p)
    // A project's files stop where a project nested in it starts.
    const nested = dirs
      .filter((d) => d !== dir && (dir === '.' || d.startsWith(`${dir}/`)))
      .map((d) => `${escapeRe(d)}(/.*)?`)
    for (const [t, spec] of Object.entries(p.tasks ?? {})) {
      // A name nothing declares stays in: Nix refuses the missing attribute.
      const deps = (spec.dependsOn ?? []).flatMap((d) =>
        d.startsWith('^') ? caret(ws, name, d.slice(1)) : [d.includes('#') ? d : `${name}#${d}`],
      )
      const outs = [globRegexes(dir, spec.outputs ?? []), globRegexes('.', spec.rootOutputs ?? [])]
      const results = outs.flatMap((o) => o.inc)
      const pick = (at: string, globs: string[], not: string[], exact = false) => {
        const g = globRegexes(at, globs, exact)
        return { inc: g.inc, exc: [...g.exc, ...not] }
      }
      const sel = [
        spec.inputs
          ? { tracked: false, ...pick(dir, spec.inputs, nested) }
          : { tracked: true, ...pick(dir, ['**'], nested) },
        ...(spec.rootInputs ? [{ tracked: false, ...pick('.', spec.rootInputs, []) }] : []),
        // A granted read reaches the sandbox as Nix lets a file in: a source, which keys it.
        ...(spec.sandbox?.read
          ? [{ tracked: false, ...pick(dir, spec.sandbox.read, [], true) }]
          : []),
      ]
      out[`${name}#${t}`] = {
        name: `${name}-${t}`.replace(/[^A-Za-z0-9+._?=-]/g, '_').replace(/^\./, '_'),
        dir,
        command: '',
        deps,
        sel,
        env: spec.env ?? [],
        cache: spec.cache !== false,
        outDefault: spec.outputs === undefined ? '1' : '',
        outRe: results,
        outEx: outs.flatMap((o) => o.exc),
        binDir: spec.bin ? path.posix.join(dir, spec.bin) : '',
        idle: spec.idleTimeout ?? 0,
        // A pinned output is a fixed-output derivation: its $out holds the file at its workspace path.
        hash: spec.checksum
          ? narHash(path.posix.join(dir, spec.checksum.file), spec.checksum.text)
          : '',
      }
    }
  }
  return out
}

/** How a build's log carries a harness mark: a line of its own, this then the mark. */
export const MARK = '@vx-conformance-mark '

// The builder: the workspace mirrored under the build directory (the
// task's sources, its dependencies' outputs), the command run in the
// project's directory, then the files its declared outputs match copied to
// `$out`. The build runs in Nix's sandbox, which sees no workspace: the
// harness's marks (`.ran`, `.home/marks/ran`) are a pipe whose lines reach
// the build log, and the run appends them to the tree's. The case's meeting
// directory (MEET) is bound in at /meet, so tasks at once still meet.
const BUILDER = `set -e
top=$NIX_BUILD_TOP/ws
mkdir -p "$top/.home/marks"
mkfifo "$NIX_BUILD_TOP/marks"
ln -s "$NIX_BUILD_TOP/marks" "$top/.ran"
ln -s "$NIX_BUILD_TOP/marks" "$top/.home/marks/ran"
ln -s /meet "$top/${MEET}"
while IFS= read -r m; do printf '\\n%s%s\\n' '${MARK}' "$m"; done < "$NIX_BUILD_TOP/marks" >&2 &
reader=$!
# Held open, so the reader outlives each command's own open and close.
exec 3> "$NIX_BUILD_TOP/marks"
tab=$(printf '\\t')
# The store keeps its files read-only, and the sandbox's build user is not root: the copy is made writable.
writable() {
  find "$top" -path "$top/.home" -prune -o -path "$top/.ran" -prune -o ! -type l -exec chmod u+w {} +
}
printf '%s\\n' "$deps" | while IFS= read -r d; do
  [ -n "$d" ] || continue
  cp -RP "$d/." "$top/"
  writable
done
printf '%s\\n' "$srcs" | while IFS="$tab" read -r p rel; do
  [ -n "$p" ] || continue
  mkdir -p "$top/$(dirname "$rel")"
  rm -rf "$top/$rel"
  cp -P "$p" "$top/$rel"
done
writable
files() {
  find . \\( -path ./.home -o -path ./.ran \\) -prune -o \\( -type f -o -type l \\) -print | sed 's|^\\./||'
}
# What each file holds before the command: with no outputs declared, what it writes is the output.
cd "$top"
snap() {
  files | while IFS= read -r f; do
    if [ -L "$f" ]; then printf 'link %s\\t%s\\n' "$(readlink "$f")" "$f"; else printf '%s\\t%s\\n' "$(cksum < "$f")" "$f"; fi
  done | sort
}
[ -z "$outDefault" ] || snap > "$NIX_BUILD_TOP/before"
dirs=$binPath
while [ -n "$dirs" ]; do b=\${dirs%%:*}; PATH="$top/$b:$PATH"; [ "$b" = "$dirs" ] && dirs= || dirs=\${dirs#*:}; done
export PATH
# A task whose inputs match nothing still runs in its project's directory.
mkdir -p "$top/$dir"
cd "$top/$dir"
status=0
sh -c "$command" 3>&- || status=$?
exec 3>&-
wait "$reader"
[ "$status" -eq 0 ] || exit "$status"
mkdir -p "$out"
cd "$top"
: > "$NIX_BUILD_TOP/outs"
if [ -n "$outDefault" ]; then
  snap | comm -13 "$NIX_BUILD_TOP/before" - | cut -f2- >> "$NIX_BUILD_TOP/outs"
fi
if [ -n "$outRe" ]; then
  printf '%s\\n' "$outRe" > "$NIX_BUILD_TOP/out.re"
  printf '%s\\n' "$outEx" | sed '/^$/d' > "$NIX_BUILD_TOP/out.ex"
  { files; find . \\( -path ./.home \\) -prune -o -type d -empty -print | sed 's|^\\./||'; } \\
    | grep -E -x -f "$NIX_BUILD_TOP/out.re" | { if [ -s "$NIX_BUILD_TOP/out.ex" ]; then grep -v -E -x -f "$NIX_BUILD_TOP/out.ex"; else cat; fi; } >> "$NIX_BUILD_TOP/outs" || true
fi
while IFS= read -r f; do
  mkdir -p "$out/$(dirname "$f")"
  if [ -d "$f" ] && [ ! -L "$f" ]; then mkdir -p "$out/$f"; else cp -P "$f" "$out/$f"; fi
done < "$NIX_BUILD_TOP/outs"
`

const LIB = `
  r = builtins.fromJSON run;
  root = ./.;
  # Never a source: version control, installs, and the harness's marks and scratch.
  skip = dir: name: name == ".git" || name == "node_modules"
    || (dir == "" && builtins.elem name [ ".home" ".ran" ".left" ".stop-watch" ]);
  walk = base: dir:
    let entries = builtins.readDir (if dir == "" then base else base + "/\${dir}"); in
    builtins.concatLists (map (name:
      let rel = if dir == "" then name else "\${dir}/\${name}"; in
      if skip dir name then [ ]
      else if entries.\${name} == "directory" then walk base rel
      else [ rel ]) (builtins.attrNames entries));
  files = walk root "";
  # What git tracks, as a flake sees the tree: tracked files, as they are on disk.
  tracked = builtins.filter (rel: builtins.pathExists (root + "/\${rel}")) (walk (builtins.fetchGit root).outPath "");
  any = res: rel: builtins.any (re: builtins.match re rel != null) res;
  restoredFile = root + "/${RESTORED}";
  restored = if builtins.pathExists restoredFile then builtins.fromJSON (builtins.readFile restoredFile) else { };
  trackedSet = builtins.listToAttrs (map (rel: { name = rel; value = true; }) tracked);
  result = id: let own = builtins.listToAttrs (map (rel: { name = rel; value = true; }) (restored.\${id} or [ ])); in
    rel: builtins.hasAttr rel own && !(builtins.hasAttr rel trackedSet);
  pick = id: s: let mine = result id; in
    builtins.filter (rel: any s.inc rel && !(any s.exc rel) && !(mine rel)) (if s.tracked then tracked else files);
  # A file is copied alone; a link as a link, from its directory filtered to it, as builtins.path follows the path it is given.
  source = rel:
    let p = root + "/\${rel}"; in {
      name = rel;
      value = if builtins.readFileType p == "symlink"
        then "\${builtins.path { path = dirOf p; name = "src"; filter = q: _: q == toString p; }}/\${baseNameOf rel}"
        else builtins.path { path = p; name = "src"; };
    };
  quote = a: "'" + builtins.replaceStrings [ "'" ] [ "'\\\\''" ] a + "'";
  closure = ds: map (x: x.drv) (builtins.genericClosure {
    startSet = map (d: { key = d.id; drv = d; }) ds;
    operator = x: map (d: { key = d.id; drv = d; }) x.drv.deps;
  });
  # A task no named project declares stays in, as \`-A\` names it: Nix refuses the missing attribute.
  requested = builtins.concatMap (t:
    let ids = map (p: "\${p}#\${t}") (r.projects or projects);
        declared = builtins.filter (id: builtins.hasAttr id specs) ids;
    in if declared == [ ] then [ (builtins.head ids) ] else declared) r.tasks;
  mk = id: s:
    let
      deps = map (d: builtins.getAttr d tasks) s.deps;
      srcs = builtins.listToAttrs (map source (builtins.concatMap (pick id) s.sel));
      env = builtins.filter (e: e.value != "") (map (n: { name = n; value = builtins.getEnv n; }) s.env);
      drv = derivation ({
        inherit (s) name dir outDefault;
        system = builtins.currentSystem;
        builder = "/bin/sh";
        args = [ "-c" builder ];
        PATH = r.path;
        command = s.command + (if builtins.elem id requested
          then builtins.concatStringsSep "" (map (a: " " + quote a) (r.args or [ ])) else "");
        srcs = builtins.concatStringsSep "\\n" (builtins.attrValues (builtins.mapAttrs (rel: p: "\${p}\\t\${rel}") srcs));
        deps = builtins.concatStringsSep "\\n" (map (d: d.outPath) (closure deps));
        # As nix-shell puts each input's bin/ on PATH: the direct dependencies' declared one.
        binPath = builtins.concatStringsSep ":" (builtins.filter (b: b != "") (map (d: d.binDir) deps));
        outRe = builtins.concatStringsSep "\\n" s.outRe;
        outEx = builtins.concatStringsSep "\\n" s.outEx;
      } // builtins.listToAttrs env // (if s.cache then { } else { nonce = r.nonce; })
        # Fixed-output: Nix fails the build when the output hashes otherwise.
        // (if s.hash == "" then { } else { outputHashAlgo = "sha256"; outputHashMode = "recursive"; outputHash = s.hash; }));
    in drv // { inherit id deps; outRe = s.outRe; outEx = s.outEx; binDir = s.binDir; idle = s.idle; };
  tasks = builtins.mapAttrs mk specs;
  selected = map (id: builtins.getAttr id tasks) requested;
`

function nixFile(ws: WorkspaceSpec, command: Command): string {
  const s = specs(ws) as Record<string, { command: string }>
  for (const id of Object.keys(s)) {
    const at = id.lastIndexOf('#')
    // Every derivation runs a builder: a task without a command runs `true`.
    s[id]!.command = command(id.slice(0, at), id.slice(at + 1)) ?? 'true'
  }
  return `# Written by the conformance suite's Nix adapter from the case's workspace.
{ run ? "{}" }:
let
  specs = ${nixValue(s)};
  projects = ${nixValue(Object.keys(ws.projects))};
  builder = ${nixStr(BUILDER)};
${LIB}in {
  inherit selected;
  # What the run restores: each task the build reaches, its output and what its outputs match.
  info = map (d: { inherit (d) id outRe outEx idle; drv = d.drvPath; out = d.outPath; }) (closure selected);
}
`
}

export const nix: Adapter = {
  name: 'nix',
  bins: [],
  // Every build runs in Nix's own sandbox (nix-run.ts): that is Nix's isolation, not bubblewrap.
  sandboxed: false,
  // Each build mirrors the workspace in its own build directory (nix-run.ts's build-dir).
  mirrors: [`${BUILDS}/*/build/ws`],
  version: async () => {
    const out = await Bun.$`nix --version`.text()
    return out.trim().split(' ').at(-1)!
  },
  lacks: {
    'external-dependencies':
      'A derivation is keyed on every input it is given; nothing narrows it to some installed packages by name.',
    'folder-output':
      'A derivation’s output is its whole `$out`; there is no output path to declare as a folder.',
    mutex:
      'Nix has no setting that keeps two builds from running at the same time, only `--max-jobs` for all.',
    'ready-port': 'A derivation is a build that ends: nothing waits for a port.',
    // nix-build builds the attributes it is named, and what a derivation needs first.
    affected: 'nix-build builds the attributes it is named: no git change selects them.',
    'affected-ci': 'nix-build builds the attributes it is named: no git change selects them.',
    filter: 'nix-build builds the attributes it is named: no filter picks them.',
    'select-walk': 'nix-build builds the attributes it is named: no selector walks to dependents.',
    'select-dir': 'nix-build builds the attributes it is named: no directory picks them.',
    'select-tag': 'nix-build builds the attributes it is named: no tag picks them.',
    'task-pattern': 'A derivation names its inputs exactly: no pattern over task names.',
    persistent: 'A derivation is a build that ends: Nix has no long-running task.',
    ready: 'A derivation is a build that ends: nothing waits for a ready line.',
    timeout: 'Nix has no time limit of a build’s own (`timeout` is a setting for every build).',
    retries: 'Nix does not retry a failed build.',
    'allow-failure': 'A failed build fails the Nix run: no build may fail and the run still pass.',
    'runtime-inputs': 'Evaluation reads files and variables, never a command’s output.',
    'env-exclusion':
      'A Nix expression reads each variable by name (`builtins.getEnv`): no pattern to take one back from.',
    'pass-through-env': 'A variable reaches a build only as an attribute, which keys it.',
    'dependency-inputs-off':
      'A dependency’s output path is its dependant’s input: it always keys it.',
    continue: '`--keep-going` builds what does not depend on a failure, never what does.',
    force: 'A valid output is never built again: `--check` rebuilds to compare and saves nothing.',
    'read-only-cache': 'Building writes the store: no build reads it without writing.',
    watch: 'nix-build has no watch mode.',
    'package-manager':
      'Nix reads no package.json or lockfile and installs nothing into node_modules: what a build depends on is written in Nix.',
    'report-duration': 'nix-build lists the derivations it builds, never how long one took.',
    'report-cpu': 'nix-build reports no build’s CPU time.',
    'report-memory': 'nix-build reports no build’s peak memory.',
    'report-output-bytes': 'nix-build reports no size of what a build wrote.',
  },
  env: { NO_COLOR: '1' },
  async configure(dir, given, command) {
    const ws = optionalAsOutputs(given)
    await writeFile(path.join(dir, 'default.nix'), nixFile(ws, command))
    return []
  },
  run: (task, projects, opts = {}) => [
    process.execPath,
    // Bun would read the workspace's .env into nix-build's environment; a Nix user's shell does not.
    '--no-env-file',
    RUN,
    JSON.stringify({
      tasks: [task, ...(opts.also ?? [])],
      ...(projects ? { projects } : {}),
      ...(opts.args ? { args: opts.args } : {}),
      ...(opts.concurrency !== undefined ? { concurrency: opts.concurrency } : {}),
      ...(opts.dry ? { dry: true } : {}),
      ...(opts.verify ? { verify: true } : {}),
    }),
  ],
  affected: () => {
    throw new Error('nix has no affected selection')
  },
  // nix-build lists the derivations it will build before it builds them:
  // a task of the run that is not listed was already in the store.
  report: async (root) => {
    const last = await Bun.file(path.join(root, LAST)).json()
    return reportOf(last)
  },
}

export function reportOf(last: {
  drvs: Record<string, string>
  log: string
}): Record<string, TaskReport> {
  const built = new Set(
    [...last.log.matchAll(/will be built:\n((?:\s+\/\S+\.drv\n?)+)/g)].flatMap((m) =>
      m[1]!
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean),
    ),
  )
  return Object.fromEntries(
    Object.entries(last.drvs).map(([id, drv]) => [id, { cache: built.has(drv) ? 'miss' : 'hit' }]),
  )
}

/**
 * The SRI sha256 of the NAR of a tree holding one regular file, `text`, at
 * `rel`: what a fixed-output derivation's recursive \`outputHash\` names.
 */
function narHash(rel: string, text: string): string {
  const chunks: Uint8Array[] = []
  const str = (v: string | Uint8Array): void => {
    const bytes = typeof v === 'string' ? new TextEncoder().encode(v) : v
    const len = new Uint8Array(8)
    new DataView(len.buffer).setBigUint64(0, BigInt(bytes.length), true)
    chunks.push(len, bytes, new Uint8Array((8 - (bytes.length % 8)) % 8))
  }
  const node = (parts: string[]): void => {
    str('(')
    if (parts.length === 0) {
      str('type')
      str('regular')
      str('contents')
      str(new TextEncoder().encode(text))
    } else {
      str('type')
      str('directory')
      str('entry')
      str('(')
      str('name')
      str(parts[0]!)
      str('node')
      node(parts.slice(1))
      str(')')
    }
    str(')')
  }
  str('nix-archive-1')
  node(rel.split('/').filter((p) => p !== '' && p !== '.'))
  const hasher = new Bun.CryptoHasher('sha256')
  for (const c of chunks) hasher.update(c)
  return `sha256-${hasher.digest('base64')}`
}
