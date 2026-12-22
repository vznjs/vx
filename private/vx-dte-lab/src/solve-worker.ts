// The solver off the server's loop: it held every other request for half a
// minute, and a page that had moved on could not stop it.

import type { Scenario } from './scenario.ts'
import type { Schedule } from './schedule.ts'
import { solve } from './solve.ts'

self.onmessage = (e: MessageEvent<[Scenario, number, Schedule[]]>) => {
  postMessage(solve(...e.data))
}
