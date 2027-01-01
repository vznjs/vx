// A plugin whose machine runs vx (`settles`), its files coming home by its
// remote cache, 300 ms after they are asked for. `said` hears each task as it
// runs there and each entry as it lands here.
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Cache, type RemoteCacheLayer } from '../../src/cache/index.js'
import type { ExecuteRequest, ExecuteResult } from '../../src/exec/index.js'
import { taskArtifacts } from '../../src/orchestrator/index.js'
import { layeredOver } from './layered.js'

export interface FarVx {
  readonly said: string
  /** What a task writes there, from its project; none for the others. */
  readonly writes: Readonly<Record<string, string>>
  /** Those tasks are cached: saved under their keys. */
  readonly cached?: boolean
  /** Its entries never come back. */
  readonly lost?: boolean
}

/** The hooks of a plugin over that machine. */
export function farVx({ said, writes, cached, lost }: FarVx) {
  const store = new Map<string, Uint8Array>()
  const say = (line: string): void => appendFileSync(said, `${line}\n`)
  const cache: RemoteCacheLayer = {
    has: async (key) => (store.has(key) ? {} : null),
    get: async (key) => {
      const bytes = store.get(key)
      if (bytes === undefined) return null
      await Bun.sleep(300)
      if (lost === true) return null
      say('landed')
      return { body: new Blob([bytes.slice()]), durationMs: 1 }
    },
    put: async (key, body) => void store.set(key, await body.bytes()),
  }
  const execute = async (req: ExecuteRequest): Promise<ExecuteResult> => {
    say(req.taskId)
    const wrote = writes[req.taskId]
    let entry: string | undefined
    if (wrote !== undefined) {
      const there = mkdtempSync(path.join(os.tmpdir(), 'vx-far-vx-'))
      mkdirSync(path.dirname(path.join(there, wrote)), { recursive: true })
      writeFileSync(path.join(there, wrote), 'M')
      entry = cached === true ? req.cacheKey! : Bun.hash(req.taskId).toString(16).padStart(16, '0')
      const local = new Cache(path.join(there, '.vx'), { read: true, write: true }, there)
      await taskArtifacts(layeredOver(local, cache), there).save(
        entry,
        {
          id: req.taskId,
          projectDir: there,
          command: req.command,
          outputs: { files: req.outputs.files, workspaceFiles: [] },
        },
        { output: [], durationMs: 1 },
      )
      local.close()
    }
    return {
      exitCode: 0,
      durationMs: 1,
      where: 'far',
      stdout: '',
      stderr: '',
      violations: [],
      settled: {
        facts: {
          status: 'success',
          ...(entry !== undefined && cached === true ? { cache: { saved: true } } : {}),
        },
        ...(entry === undefined ? {} : { entry }),
      },
    }
  }
  return {
    cache: () => cache,
    executor: () => ({ name: 'far', capabilities: { remote: true, settles: true }, execute }),
  }
}
