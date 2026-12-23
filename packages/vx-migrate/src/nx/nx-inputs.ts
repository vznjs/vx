// An Nx target's `inputs` as vx's cache inputs. Named inputs expand from
// the project's scope (nx.json's merged under its own); a path's tokens
// interpolate as Nx's do, and it is a project glob when it lands in the
// project, else a workspace one; `{ env }` and
// `{ runtime }` map to their vx twins, `{ json }` to its whole file; `^x` is recorded for the mapper to
// resolve over the project graph (nx-upstream.ts). What vx folds through `dependsOn` already
// (`dependentTasksOutputFiles`) is nothing; `externalDependencies` is a todo saying
// so.

import { nxWorkspacePath, underProject, withProjectDir } from './nx-outputs.js'
import {
  apartTakeBacks,
  gluedGlobstarAsStar,
  minimatchToVx,
  nxBareGroups,
} from '../glob-grammar.js'
import { shellQuote } from '../nx-command.js'

export interface NxInputs {
  readonly files: string[]
  readonly wsFiles: string[]
  readonly envNames: string[]
  /**
   * Nx's `{ runtime: "<cmd>" }` hashes the command's output, run at the
   * WORKSPACE ROOT (`hash_runtime.rs`): `inputs.workspaceRuntime`. It was
   * mapped to `runtime`, which runs in the project dir, so `cat
   * tools/version.txt` failed the run and a command that runs in both hashed a
   * different fact. It was once reported "not representable in vx" (walked the
   * Nx path).
   */
  readonly runtimeCmds: string[]
  /**
   * `^name` / `{ input, dependencies | projects }`: whose `name` to fold;
   * `depsOf`, the listed projects' dependencies' rather than theirs.
   */
  readonly upstream: Array<{
    readonly name: string
    readonly of: 'deps' | readonly string[]
    readonly depsOf?: true
  }>
  /** `{ dependentTasksOutputFiles }` globs: keyed only through a `dependsOn` edge. */
  readonly dependentOutputs: string[]
  /** Those of them marked `transitive`: read from every task below, not only the direct ones. */
  readonly transitiveOutputs: string[]
  /** An own `{ externalDependencies }` was read: Nx hashes those packages, not all. */
  externalDependencies: boolean
}

export function emptyNxInputs(): NxInputs {
  return {
    files: [],
    wsFiles: [],
    envNames: [],
    runtimeCmds: [],
    upstream: [],
    dependentOutputs: [],
    transitiveOutputs: [],
    externalDependencies: false,
  }
}

/**
 * A runtime command with its path tokens written in, as the paths from the
 * workspace root it runs at. Nx runs the command as written and hashes its
 * output whatever it exits, so `cat {workspaceRoot}/v.txt` keyed on cat's error
 * there and failed the task here (Growth).
 *
 * vx's probe fails the task on a non-zero exit, so a failing command runs
 * in a subshell and prints its exit code instead: the key holds the error
 * and the code (more than Nx keys, never less), and a success prints
 * exactly what the command does. A `#` comment would swallow the `)`, so
 * then the subshell closes on its own line.
 */
function runtimeCommand(cmd: string, rel: string, name: string): string {
  const c = cmd
    .replaceAll('{workspaceRoot}', '.')
    .replaceAll('{projectRoot}', shellQuote(rel === '' ? '.' : rel))
    .replaceAll('{projectName}', shellQuote(name))
  return `(${c}${c.includes('#') ? '\n' : ''}) || echo "exit $?"`
}

/** Machine facts a probe sees as the shell does: keyed, `cat $HOME/v` missed on every other machine. */
const PROBE_ENV = new Set(['HOME', 'LOGNAME', 'OLDPWD', 'PATH', 'PWD', 'SHELL', 'TMPDIR', 'USER'])

/** Expands `entries` into `into`; a gap is a line in `todos`. */
export function expandNxInputs(
  entries: readonly unknown[],
  named: Readonly<Record<string, unknown[]>>,
  at: {
    readonly rel: string
    readonly name: string
    readonly outputs?: readonly string[]
    /** The root-relative outputs git ignores; unknown, every output counts as ignored. */
    readonly ignoredOutputs?: ReadonlySet<string>
    /** This target's own literal outputs, root-relative, when none is taken back. */
    readonly ownOutputs?: readonly string[]
    /** The root package.json's dependency names: a lockfile plugin keys them into every task. */
    readonly rootDeps?: ReadonlySet<string>
    /** The root lockfile no plugin claims, which nothing keys unless a task lists it. */
    readonly lockfile?: string
  },
  into: NxInputs,
  todos: string[],
): void {
  // A `{workspaceRoot}` path into the project, kept apart from the
  // project's own set until the end (see there).
  const wsOwn: string[] = []
  const expand = (entry: unknown, seen: Set<string>): void => {
    if (typeof entry === 'string') {
      let s = entry
      let neg = ''
      if (s.startsWith('!')) {
        neg = '!'
        s = s.slice(1)
      }
      if (s.startsWith('^')) {
        // vx folds each dependency's key through the dependsOn edges, so
        // taking a dependency input out (`!^prod`) has nothing to remove.
        if (neg !== '') return
        into.upstream.push({ name: s.slice(1), of: 'deps' })
        return
      }
      if (s.includes('{')) {
        // A token anywhere, as Nx interpolates it.
        const p = nxWorkspacePath(s, at.rel, at.name)
        if (p === null) {
          todos.push(`input ${JSON.stringify(entry)} uses a token vx does not support`)
          return
        }
        // Nx's file map skips gitignored files, so it hashes nothing here
        // either: a changed `dist` file is a cache hit under Nx 23.3. An output
        // git tracks (a generator writing into `src`) is hashed, and dropping
        // it keyed `build` on no file (stale hit).
        const lit = withProjectDir(p, at.rel, false)
        const ignored = (o: string): boolean => at.ignoredOutputs?.has(o) ?? true
        if (
          neg === '' &&
          at.outputs?.some((o) => (lit === o || lit.startsWith(`${o}/`)) && ignored(o))
        )
          return
        // vx cleans a task's outputs before it runs, so core refuses an
        // input that reads only them, and that refused the whole `vx lock`.
        const inOwn = neg === '' && at.ownOutputs?.find((o) => lit === o || lit.startsWith(`${o}/`))
        if (inOwn) {
          todos.push(
            `input ${JSON.stringify(entry)} lies inside this target's own output ${inOwn} — dropped: ` +
              'vx cleans the outputs before the task runs, where Nx hashes the last run’s files',
          )
          return
        }
        const bare = nxBareGroups(p)
        const g = bare === null ? null : minimatchToVx(gluedGlobstarAsStar(bare), neg !== '')
        if (g === null) {
          todos.push(`input ${JSON.stringify(entry)}: glob syntax vx cannot take — map manually`)
          return
        }
        // Nx globs a `{workspaceRoot}` path over every file of the
        // workspace, a vx project glob only over its project's own: on the
        // root project TanStack Query's `{workspaceRoot}/**/package.json`
        // (sherif's input) left every package's manifest out of the key.
        const own =
          (at.rel === '' || at.rel === '.') && s.startsWith('{workspaceRoot}')
            ? null
            : underProject(g, at.rel)
        if (own === null) into.wsFiles.push(neg + withProjectDir(g, at.rel, true))
        else
          (s.startsWith('{workspaceRoot}') ? wsOwn : into.files).push(
            neg + (own === '' ? '**/*' : withProjectDir(own, at.rel, true)),
          )
        return
      }
      // Bare string = named-input reference.
      const members = named[s]
      if (members === undefined) {
        // Over-keyed, never under: an empty input list keyed a cached task
        // on its config alone, a stale hit after every source edit (an
        // nx.json `extends` preset not installed where the snapshot is read).
        if (neg === '') into.files.push('**/*')
        todos.push(
          `named input ${JSON.stringify(s)} not found in nx.json or the project — keyed on the whole project (\`**/*\`) until its globs are declared`,
        )
        return
      }
      if (seen.has(s)) return
      seen.add(s)
      for (const e of members) expand(e, seen)
      return
    }
    if (entry && typeof entry === 'object') {
      const o = entry as Record<string, unknown>
      if (typeof o['env'] === 'string') {
        // Each once: vx lock refuses a name twice in inputs.env. No name is
        // none set, which Nx keys as nothing; core refuses it.
        if (o['env'] !== '' && !into.envNames.includes(o['env'])) into.envNames.push(o['env'])
        return
      }
      if (typeof o['runtime'] === 'string') {
        // A probe sees none of the shell's own variables: `echo $API_URL`, a
        // way to key one, printed nothing. Each it names is an env input too.
        for (const [, name] of o['runtime'].matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)/g))
          if (!PROBE_ENV.has(name!) && !into.envNames.includes(name!)) into.envNames.push(name!)
        into.runtimeCmds.push(runtimeCommand(o['runtime'], at.rel, at.name))
        return
      }
      if (typeof o['fileset'] === 'string' && o['includeIgnored'] === true) {
        ignored(entry, o['fileset'], o['dependencies'] === true)
        return
      }
      if (typeof o['fileset'] === 'string') {
        // `dependencies: true` is each dependency's fileset, as `^{projectRoot}/…`
        // is. Expanded as the project's own, a dependency's edit re-keyed
        // nothing here (nx-examples' inferred `typecheck` carries both).
        if (o['dependencies'] === true) into.upstream.push({ name: o['fileset'], of: 'deps' })
        else expand(o['fileset'], seen)
        return
      }
      if (typeof o['json'] === 'string') {
        // `{ json, fields }` hashes only those fields; the whole file is a
        // superset. Reported and dropped, a `compilerOptions` edit to the root
        // tsconfig.json was a hit where Nx re-ran (@nx/vitest infers it).
        expand(o['json'].includes('{') ? o['json'] : `{workspaceRoot}/${o['json']}`, seen)
        return
      }
      if (o['externalDependencies'] !== undefined) {
        // Nx hashes each named package's resolved version, and core keys no
        // lockfile. With no plugin claiming the file, the task keys it whole,
        // a superset: a `left-pad` bump was a hit where Nx re-ran. A lockfile
        // plugin keys the project's and the root's dependencies, so a name
        // the root declares is keyed there: the todo sat on 32 tasks of
        // analogjs for `eslint`. Nx's inferred targets name root
        // devDependencies (eslint, vitest), not the project's package.json.
        into.externalDependencies = true
        const names = Array.isArray(o['externalDependencies']) ? o['externalDependencies'] : []
        if (at.lockfile !== undefined) {
          expand(`{workspaceRoot}/${at.lockfile}`, seen)
          return
        }
        if (names.length > 0 && names.every((n) => typeof n === 'string' && at.rootDeps?.has(n)))
          return
        todos.push(
          `input {externalDependencies: ${JSON.stringify(o['externalDependencies'])}}: a @vzn/vx-lockfile ` +
            "plugin keys each task on its project's and the root's dependencies — one only another project installs is not keyed",
        )
        return
      }
      // Nx hashes the outputs of the tasks this one depends on; vx folds those
      // tasks' keys (their inputs, transitively) through `dependsOn`, and an
      // output follows from its inputs. Nothing to map, and the todo it was sat
      // on 881 tasks of three real Nx repos. The mapper checks an edge is left
      // to carry them.
      if (o['dependentTasksOutputFiles'] !== undefined) {
        const g = o['dependentTasksOutputFiles']
        const glob = typeof g === 'string' ? g : JSON.stringify(g)
        into.dependentOutputs.push(glob)
        if (o['transitive'] === true) into.transitiveOutputs.push(glob)
        return
      }
      // `{ workingDirectory }` hashes where Nx was started (`cwd:relative`
      // in its plan). A vx task runs in its project dir from wherever vx
      // is started, so the fact is the same for every run: nothing to key.
      if (o['workingDirectory'] === 'relative' || o['workingDirectory'] === 'absolute') return
      if (typeof o['input'] === 'string') {
        // Nx 23 still reads the pre-17 spellings `projects: "dependencies"`
        // (`^input`) and `projects: "self"` (the project's own); taken as
        // project names, each was a todo and the input was dropped.
        const listed =
          o['projects'] !== undefined &&
          o['projects'] !== 'self' &&
          o['projects'] !== 'dependencies'
        if (o['projects'] === 'dependencies' || (o['dependencies'] === true && !listed)) {
          into.upstream.push({ name: o['input'], of: 'deps' })
          return
        }
        if (listed) {
          const of = typeof o['projects'] === 'string' ? [o['projects']] : o['projects']
          if (!Array.isArray(of) || !of.every((p) => typeof p === 'string')) {
            todos.push(`input ${JSON.stringify(entry)} not representable in vx`)
            return
          }
          // Beside `projects`, Nx 24 reads `dependencies: true` as those
          // projects' dependencies and Nx 23 as this project's: read as
          // this project's alone, a listed project's dependency edit was a
          // hit under Nx 24. Both are keyed, never less than either.
          if (o['dependencies'] === true) {
            into.upstream.push({ name: o['input'], of: 'deps' })
            into.upstream.push({ name: o['input'], of: of as string[], depsOf: true })
          } else into.upstream.push({ name: o['input'], of: of as string[] })
          return
        }
        expand(o['input'], seen)
        return
      }
    }
    todos.push(`input ${JSON.stringify(entry)} not representable in vx`)
  }
  // `{ fileset, includeIgnored: true }` (Nx 23) hashes the path from disk,
  // gitignored or generated, a missing one included. vx's globs see only
  // what git lists: mapped as one, a gitignored literal failed the task
  // before it ran. A literal path is read by a probe at the workspace root
  // instead, its exit telling a missing file from an empty one.
  const ignored = (entry: unknown, fileset: string, deps: boolean): void => {
    const neg = fileset.startsWith('!')
    const p = nxWorkspacePath(neg ? fileset.slice(1) : fileset, at.rel, at.name)
    if (deps || p === null || /[*?[{]/.test(p)) {
      todos.push(
        `input ${JSON.stringify(entry)}: vx keys only the files git lists, so a gitignored ` +
          'match is not in the key — read it with a inputs.workspaceRuntime probe',
      )
      return
    }
    // A negation filters only other includeIgnored matches, and a literal
    // reads no others.
    if (!neg)
      into.runtimeCmds.push(
        `cat -- ${shellQuote(withProjectDir(p, at.rel, false))} 2>/dev/null; echo "$?"`,
      )
  }
  for (const entry of entries) expand(entry, new Set())
  // Nx matches a workspace fileset with no positive glob against every
  // workspace file, the negations taken out (nx 24.0.7: a root file edit
  // re-runs `!{workspaceRoot}/docs/**` beside a project glob, a docs edit
  // hits). One whose positives all lie in the project keeps them in
  // `files`, where a negation outside it takes nothing back. Written as the
  // negations alone, core refused the list.
  if (into.wsFiles.length > 0 && into.wsFiles.every((f) => f.startsWith('!'))) {
    if (wsOwn.some((f) => !f.startsWith('!'))) into.wsFiles.length = 0
    else into.wsFiles.unshift('**/*')
  }
  // Nx hashes the `{projectRoot}` and `{workspaceRoot}` filesets as two
  // sets, a `!` acting only inside its own; core subtracts every `!` in
  // `files` from every entry. Production's `!{projectRoot}/jest.config.[jt]s`
  // took out a target's `{workspaceRoot}/libs/a/jest.config.ts`, and an
  // edit to it replayed (stale hit). A `!` that may reach the other set
  // goes: more keyed, never less.
  if (wsOwn.length > 0) {
    const [own, ws] = apartTakeBacks(into.files, wsOwn)
    into.files.splice(0, into.files.length, ...own, ...ws)
  }
  // Nx matches a project fileset with no positive glob against every project
  // file, the negations taken out: nx-recipes' `noMarkdown` is
  // `["!{projectRoot}/**/*.md"]`, and a `.tsx` edit re-runs its build while a
  // `.md` edit hits (nx 17.1.3). Mapped as written, core refused the
  // negation-only list and no task of the workspace ran.
  if (into.files.length > 0 && into.files.every((f) => f.startsWith('!')))
    into.files.unshift('**/*')
}
