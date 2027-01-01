// Two tasks of the adopted config on one output: vx's own rule refuses them
// (`run.rules.exclusiveOutputs`), so `vx lock` refuses them under turbo() and
// nx() too (M 2027-01-01). Before, one of the two ran uncached with a warning.
// Said here, not left to core: the fix is in turbo.json or the Nx project, so
// the refusal names that tool's tasks and outputs. Which pairs share one is
// `shared-outputs.ts`'s to say. A package's own vx.config wins over the
// mapping, so a pair counts only while both tasks come from it.

import { type GeneratedTask, UserError } from '@vzn/vx'
import type { Gaps } from './plugin-gaps.js'
import { type Clash, clashes } from './shared-outputs.js'

interface Side {
  readonly project: string
  readonly task: string
}

export interface SharedOutput {
  /** The task that gave way, and the one it met. */
  readonly task: Side
  readonly other: Side
  /** `a:build and a:types both write {projectRoot}/dist`, in the adopted tool's terms. */
  readonly line: string
  readonly fix: string
  /** What the task is warned of where the pair is not refused. */
  readonly todo: string
}

interface Project {
  readonly name: string
  readonly dir: string
  readonly tasks: readonly GeneratedTask[]
}

/** How the adopted tool spells a task and an output. */
interface Terms<P extends Project> {
  readonly id: (project: P, task: GeneratedTask) => string
  readonly output: (glob: string, place: Clash['place']) => string
  readonly fix: string
  /** Two tasks the mapper made of one target: no pair of the user's. */
  readonly oneTarget?: (a: GeneratedTask, b: GeneratedTask) => boolean
}

/** Every pair of mapped tasks that gave up an output to each other. */
export function collectShared<P extends Project>(
  projects: readonly P[],
  terms: Terms<P>,
): SharedOutput[] {
  const owner = new Map<GeneratedTask, P>()
  for (const p of projects) for (const t of p.tasks) if (t.task !== null) owner.set(t, p)
  const at = new Map([...owner.keys()].map((t, i) => [t, i]))
  const out: SharedOutput[] = []
  for (const [t, p] of owner) {
    for (const c of clashes.get(t) ?? []) {
      const q = owner.get(c.with)
      if (q === undefined || terms.oneTarget?.(t, c.with) === true) continue
      // In declared order, so a pair both tasks recorded is one line.
      const sides: [string, string][] = [
        [terms.id(q, c.with), c.theirs],
        [terms.id(p, t), c.mine],
      ]
      if (at.get(t)! < at.get(c.with)!) sides.reverse()
      const paths = [...new Set(sides.map(([, g]) => terms.output(g, c.place)))]
      out.push({
        task: { project: p.name, task: t.name },
        other: { project: q.name, task: c.with.name },
        line: `${sides[0]![0]} and ${sides[1]![0]} both write ${paths.join(' / ')}`,
        fix: terms.fix,
        todo: c.todo,
      })
    }
  }
  return out
}

/** Whether the workspace refuses two tasks on one output: its variable, else `run.rules`, as core reads it. */
export function exclusiveOutputs(workspace: unknown): boolean {
  const env = Bun.env['VX_RUN_RULES_EXCLUSIVE_OUTPUTS']
  if (env !== undefined && env !== '') return env !== 'false' && env !== '0'
  const run = (workspace as { run?: { rules?: { exclusiveOutputs?: unknown } } } | undefined)?.run
  return run?.rules?.exclusiveOutputs !== false
}

export interface SharedCheck {
  /**
   * The stage reached `project`, whose config declares `own`. Throws for the
   * pairs now known to come from the mapping; returns the warnings of the
   * tasks left uncached over one a vx.config declares.
   */
  visit(project: string, own: object): string[]
  /** `gaps` without the warnings of pairs this check refuses or warns of. */
  gaps(gaps: Gaps): Gaps
}

const idOf = (s: Side): string => `${s.project}#${s.task}`

/** Pairs named past the first. */
const SHOWN = 4

/**
 * One pass's check of `shared`: a project is known once visited, as a plugin before this one may
 * give it tasks. A refusal names the pairs of those with no config to come too.
 */
export function sharedCheck(
  shared: readonly SharedOutput[],
  projects: readonly { readonly name: string; readonly configPath: string | null }[],
): SharedCheck {
  const known = new Set<string>()
  const own = new Set<string>()
  const warned = new Set<string>()
  let open = shared
  return {
    visit(project, tasks) {
      if (open.length === 0) return []
      for (const s of open)
        for (const side of [s.task, s.other])
          if (side.project === project && Object.hasOwn(tasks, side.task)) own.add(idOf(side))
      known.add(project)
      const settled = open.filter((s) => known.has(s.task.project) && known.has(s.other.project))
      open = open.filter((s) => !settled.includes(s))
      const mapped = settled.filter((s) => !own.has(idOf(s.task)))
      const both = mapped.filter((s) => !own.has(idOf(s.other)))
      if (both.length > 0) {
        const bare = new Set(projects.flatMap((p) => (p.configPath === null ? [p.name] : [])))
        const mine = (s: Side): boolean =>
          !own.has(idOf(s)) && (known.has(s.project) || bare.has(s.project))
        throw refused([...both, ...open.filter((s) => mine(s.task) && mine(s.other))])
      }
      const said = new Set(mapped.map((s) => `${idOf(s.task)}: ${s.todo}`))
      const fresh = [...said].filter((w) => !warned.has(w))
      for (const w of fresh) warned.add(w)
      return fresh
    },
    gaps(gaps) {
      if (shared.length === 0) return gaps
      const taken = new Map<string, Set<string>>()
      for (const s of shared) {
        const ids = taken.get(s.todo)
        if (ids === undefined) taken.set(s.todo, new Set([idOf(s.task)]))
        else ids.add(idOf(s.task))
      }
      const todos = new Map<string, readonly string[]>()
      for (const [todo, ids] of gaps.todos) {
        const left = ids.filter((id) => taken.get(todo)?.has(id) !== true)
        if (left.length > 0) todos.set(todo, left)
      }
      return { ...gaps, todos }
    },
  }
}

function refused(pairs: readonly SharedOutput[]): UserError {
  // A target's configurations meet the other target one by one.
  const lines = [...new Set(pairs.map((s) => s.line))]
  const more = lines.length - 1 - SHOWN
  const headline = lines[0]!
  const what = [
    ...lines.slice(1, 1 + SHOWN),
    ...(more > 0 ? [`and ${more} more ${more === 1 ? 'pair' : 'pairs'}`] : []),
  ]
  const why =
    "two tasks can't share an output: vx clears a task's outputs before it runs, so one deletes the other's"
  const fix = pairs[0]!.fix
  const err = new UserError([headline, ...what, why, fix].join('; '), 'VX_E_OUTPUT_OVERLAP')
  err.parts = { headline, ...(what.length > 0 ? { what } : {}), why, fix }
  return err
}
