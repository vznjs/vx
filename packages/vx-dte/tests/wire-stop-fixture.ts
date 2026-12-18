// An orchestrator's participant in a process of its own, which stops itself
// (SIGSTOP, as Ctrl-Z or a paused machine does) with a frame out, so a test
// can join a worker while it is stopped (wire-faults.test.ts spawns it).
// Args: the relay's url, the run. Lines out: `joined`, `stopping`, then
// `heard <id>` for each worker the relay says joined.

import { join } from '../src/wire.js'

const o = await join(process.argv[2]!, process.argv[3]!, 'orchestrator', null, undefined)
console.log('joined')
// Answered by the relay as it is stopped: refused, as no peer is `nobody`.
void o.send('nobody', 1).catch(() => undefined)
await Promise.resolve()
console.log('stopping')
process.kill(process.pid, 'SIGSTOP')
for (;;)
  for (const m of await o.poll())
    if (m.from === 'relay' && (m.body as { type?: string }).type === 'joined')
      console.log(`heard ${(m.body as { id: string }).id}`)
