// The lab's one JSON: a scenario, and what the lab saw of it. A thread
// writes one to load, the lab exports one as a bug report; `report` is
// output only, and an import reads the rest.

import { problems, revive, type Scenario } from './scenario.ts'
import { metrics, settle, type Metrics, type Schedule } from './schedule.ts'

export interface Report extends Scenario {
  readonly report: {
    readonly planner: { readonly schedule: Schedule; readonly metrics: Metrics }
    readonly expected?: { readonly schedule: Schedule; readonly metrics: Metrics }
    /** Expected less the planner's: below zero, the drawn run does better. */
    readonly delta?: Readonly<Record<DeltaKey, number>>
  }
}

const KEYS = [
  'endMs',
  'overLineMs',
  'heldCoreMs',
  'overFloorCoreMs',
  'workers',
  'gapMs',
  'idleCoreMs',
  'fakeWaitMs',
] as const
type DeltaKey = (typeof KEYS)[number] | 'empty' | 'fakeWaits' | 'overbooked' | 'violations'

export function delta(planner: Metrics, mine: Metrics): Record<DeltaKey, number> {
  const out = Object.fromEntries(KEYS.map((k) => [k, mine[k] - planner[k]])) as Record<
    DeltaKey,
    number
  >
  out.empty = mine.empty.length - planner.empty.length
  out.fakeWaits = mine.fakeWaits.length - planner.fakeWaits.length
  out.overbooked = mine.overbooked.length - planner.overbooked.length
  out.violations = mine.violations.length - planner.violations.length
  return out
}

export function report(
  s: Scenario,
  planner: Schedule,
  expected: Schedule | undefined,
  note: string,
): Report {
  const { expected: _e, ...rest } = s
  const pm = metrics(s, planner)
  const mine = expected === undefined ? undefined : settle(s, expected)
  const mm = mine === undefined ? undefined : metrics(s, mine)
  return {
    ...rest,
    ...(note.trim() === '' ? {} : { note: note.trim() }),
    ...(mine === undefined ? {} : { expected: mine }),
    report: {
      planner: { schedule: planner, metrics: pm },
      ...(mine === undefined ? {} : { expected: { schedule: mine, metrics: mm! } }),
      ...(mm === undefined ? {} : { delta: delta(pm, mm) }),
    },
  }
}

/** A scenario from JSON text: a scenario, or a report whose `report` it drops. */
export function read(text: string): { scenario?: Scenario; problems: string[] } {
  let v: unknown
  try {
    v = JSON.parse(text)
  } catch (e) {
    return { problems: [`not JSON: ${(e as Error).message}`] }
  }
  const bad = problems(v)
  if (bad.length > 0) return { problems: bad }
  const { report: _r, ...s } = v as Report
  return { scenario: revive(s), problems: [] }
}
