// Parser for the Turbo/Nx-style task-edge micro-syntax used in
// `dependsOn` and `inputs.tasks`. Returns a small discriminated
// union the graph builder + cache filter both consume. In util, not
// graph: the schema parses `inputs.tasks` at load (`vx lock`), and the
// workspace module cannot import the graph.

export type DependencySpec =
  | { kind: 'self'; task: string; negated: boolean }
  | { kind: 'deps'; task: string; negated: boolean }
  | { kind: 'cross'; project: string; task: string; negated: boolean }
  | { kind: 'wildcardSelf'; negated: boolean }
  | { kind: 'wildcardDeps'; negated: boolean }

/** The field an entry came from, which the error names. */
type SpecField = 'dependsOn' | 'inputs.tasks'

export class DependencySpecError extends Error {
  constructor(
    field: SpecField,
    raw: string,
    /** What is wrong with the entry, without the field and entry. */
    readonly detail: string,
  ) {
    super(`invalid ${field} "${raw}": ${detail}`)
  }
}

/** True when a task form is a `*` pattern (`build.*`) rather than an exact name. */
export function isTaskPattern(task: string): boolean {
  return task.includes('*')
}

/**
 * Compile a `*`-only glob over task names: `build.*` → /^build\..*$/.
 * `*` is the sole metacharacter — everything else matches literally, so the
 * dotted-namespace convention (`build.bun.linux-x64`) needs no escaping by
 * the user.
 */
export function compileTaskPattern(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')
  return new RegExp(`^${escaped}$`)
}

// `*` is the matcher's only metacharacter, so a run of them (`**`) matches
// every name: the bare wildcard, not a pattern that names a namespace.
const ALL_STARS = /^\*+$/

/**
 * Parse one `dependsOn` / `inputs.tasks` entry.
 *
 *   `name` → self.name
 *   `^name` → every dep workspace's `name` task
 *   `pkg#name` → specific package's `name` task (cross-edge)
 *   `*` → all same-project upstream (filter-only; `**` too)
 *   `^*` → all dep upstream (filter-only; `^**` too)
 *   `!<form>` → negation of any of the above (filter-only)
 *
 * Wildcards and negation are accepted everywhere — callers (the graph
 * builder vs the filter) decide which ones make semantic sense and
 * surface their own validation errors. This keeps the parser pure.
 */
export function parseDependencySpec(raw: string, field: SpecField): DependencySpec {
  if (raw.length === 0) throw new DependencySpecError(field, raw, 'empty spec')

  let negated = false
  let s = raw
  if (s.startsWith('!')) {
    negated = true
    s = s.slice(1)
    if (s.length === 0) throw new DependencySpecError(field, raw, 'negation with no body')
  }

  if (s.startsWith('^')) {
    const rest = s.slice(1)
    if (rest.length === 0) throw new DependencySpecError(field, raw, '"^" with no task name')
    if (ALL_STARS.test(rest)) return { kind: 'wildcardDeps', negated }
    if (rest.includes('#')) {
      throw new DependencySpecError(field, raw, '"^" cannot combine with "pkg#task" — pick one')
    }
    return { kind: 'deps', task: rest, negated }
  }

  if (ALL_STARS.test(s)) return { kind: 'wildcardSelf', negated }

  const hashIdx = s.indexOf('#')
  if (hashIdx >= 0) {
    const project = s.slice(0, hashIdx)
    const task = s.slice(hashIdx + 1)
    if (!project || !task) {
      throw new DependencySpecError(field, raw, 'pkg#task requires a non-empty project AND task')
    }
    return { kind: 'cross', project, task, negated }
  }

  return { kind: 'self', task: s, negated }
}

/**
 * Why `dependsOn` cannot add the parsed entry, or null. Shared by the schema
 * (`vx lock`, framed at the file) and the graph (a plugin's own entries).
 */
export function dependsOnProblem(raw: string, spec: DependencySpec): string | null {
  if (spec.kind === 'wildcardSelf' || spec.kind === 'wildcardDeps')
    return `dependsOn does not accept bare wildcards (got "${raw}"): name the tasks, or a namespace like build.*`
  if (spec.negated)
    return `dependsOn does not accept negation (got "${raw}"): dependsOn only adds tasks, so drop the entry`
  if (spec.kind === 'cross' && (isTaskPattern(spec.task) || isTaskPattern(spec.project)))
    return `dependsOn patterns are not supported in the "pkg#task" form (got "${raw}"): name the project and task exactly, as in web#build`
  return null
}
