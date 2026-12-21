// Failing on main (hardening find): the orchestrator admits joining workers
// one at a time inside its poll, each waiting on GitHub's token endpoint, and
// everything the working ones say waits behind them.

import { expect, it } from 'bun:test'
import { type Proof, sealOrchestrator, sealWorker } from '../src/seal.js'
import type { Participant, RelayMessage } from '../src/wire.js'

/** What one ask of GitHub's token endpoint takes here. */
const TOKEN_MS = 100
const JOINERS = 20

const run = 'r1'
const proof = (signMs: number): Proof => ({
  sign: async (parts) => {
    await Bun.sleep(signMs)
    return parts.join('|')
  },
  check: async (token, parts) => token === parts.join('|'),
  mismatch: 'x',
})

const participant = (id: string, over: Partial<Participant>): Participant => ({
  id,
  heartbeatMs: 3_000,
  online: true,
  resumed: () => {},
  quiet: () => {},
  send: async () => {},
  poll: async () => [],
  remove: async () => {},
  leave: async () => {},
  ...over,
})

it('hears a working worker while others join', async () => {
  const toRun: RelayMessage[] = []
  const toWorker = new Map<string, RelayMessage[]>()
  const host = sealOrchestrator(
    participant('host', {
      poll: async () => {
        if (toRun.length === 0) await Bun.sleep(1)
        return toRun.splice(0)
      },
      send: async (to, body) => {
        const q = toWorker.get(to) ?? []
        toWorker.set(to, q)
        q.push({ from: 'orchestrator', body })
      },
    }),
    run,
    proof(TOKEN_MS),
  )
  const start = (id: string): Promise<Participant> =>
    sealWorker(
      async (info) => {
        toRun.push({ from: 'relay', body: { type: 'joined', id, info } })
        return participant(id, {
          poll: async () => toWorker.get(id)?.splice(0) ?? [],
          send: async (_to, body) => void toRun.push({ from: id, body }),
        })
      },
      run,
      proof(0),
      { cores: 4 },
    )

  const busy = await start('busy')
  await host.poll()
  await busy.poll()

  await Promise.all(Array.from({ length: JOINERS }, (_, i) => start(`w${i}`)))
  await busy.send('orchestrator', { type: 'end', task: 'a#build' })

  const at = performance.now()
  let heardAt: number | undefined
  let joined = 0
  while (heardAt === undefined || joined < JOINERS) {
    for (const m of await host.poll()) {
      if (m.from === 'busy') heardAt = performance.now() - at
      else joined++
    }
  }
  console.log(
    `end heard after ${Math.round(heardAt)} ms, all in after ${Math.round(performance.now() - at)} ms`,
  )
  // Asked for together, the tokens take one ask, not twenty.
  expect(heardAt).toBeLessThan(5 * TOKEN_MS)
}, 30_000)
