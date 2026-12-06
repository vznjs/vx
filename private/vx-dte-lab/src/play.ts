// The planner's run of a scenario: vx-dte's own sim (tests/sim.ts) over
// its own Planner, the code the orchestrator runs, never a copy. Bun
// only: the sim can record to a file.

import { simulate } from '../node_modules/@vzn/vx-dte/tests/sim.ts'
import { revive, toSim, type Scenario } from './scenario.ts'
import type { Lane, Schedule, Slot } from './schedule.ts'

export function play(json: Scenario): Schedule {
  const s = revive(json)
  const { graph, options } = toSim(s)
  const r = simulate(graph, options)
  const byId = new Map(s.tasks.map((t) => [t.id, t]))
  const lanes: Lane[] = r.workers.map((w) => ({
    id: w.id,
    size: w.id.slice(0, w.id.lastIndexOf('#')),
    cores: w.cores,
    platform: w.platform ?? '',
    spawnAt: w.spawnedAt,
    ...(w.joinedAt === undefined ? {} : { joinAt: w.joinedAt }),
    leaveAt: w.lostAt ?? w.leftAt ?? w.cancelledAt ?? r.endMs,
    ...(w.cancelledAt === undefined ? {} : { cancelled: true }),
    ...(w.lostAt === undefined ? {} : { lost: true }),
  }))
  const slots: Slot[] = []
  for (const w of r.workers)
    for (const id of new Set(w.ran)) {
      const start = r.startedAt.get(id)
      const end = r.endedAt.get(id)
      // Ran here, then again on another once this one was lost: the last run counts.
      if (start === undefined || end === undefined || (w.lostAt !== undefined && start >= w.lostAt))
        continue
      if (slots.some((x) => x.id === id)) continue
      const later = r.workers.find(
        (o) => o !== w && o.ran.includes(id) && (o.joinedAt ?? 0) > (w.joinedAt ?? 0),
      )
      if (later !== undefined && w.lostAt !== undefined) continue
      const after = byId.get(id)?.ran?.afterMs ?? 0
      slots.push({ id, worker: w.id, start, free: Math.max(start, end - after), end })
    }
  return { lanes, slots, endMs: r.endMs }
}
