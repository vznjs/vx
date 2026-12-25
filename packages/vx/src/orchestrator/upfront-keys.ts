// Every key a run knows before its first task: read back from the run key memo,
// or derived, once for the local probe and the remote's prefetch alike.

import { readLinksOnce } from '../cache/index.js'
import { span } from '../util/index.js'
import {
  readRunDelta,
  readRunKeys,
  runKeysToken,
  stillNamed,
  writeRunDelta,
  writeRunKeys,
} from './run-keys.js'
import {
  deriveStableKeys,
  type DeriveStableKeysArgs,
  rederiveKeys,
  type StableKey,
} from './stable-keys.js'
import type { UpfrontGroupKey } from './task-hash.js'

export interface UpfrontKeys {
  readonly stableKeys: readonly StableKey[]
  /** `ShortCircuit.uncachedKeys`, less what the run adds. */
  readonly uncachedKeys: ReadonlyMap<string, string>
  readonly groupKeys: ReadonlyMap<string, UpfrontGroupKey>
}

/** Only before anything of the run has started: it reads behind links once, and remembers. */
export async function upfrontKeys(args: DeriveStableKeysArgs): Promise<UpfrontKeys> {
  const uncachedKeys = new Map<string, string>()
  const groupKeys = new Map<string, UpfrontGroupKey>()
  const endKeys = span('stable keys')
  const linksRead = readLinksOnce(args.workspaceRoot)
  try {
    const at = runKeysToken(args)
    const remembered = at === undefined ? undefined : readRunKeys(args, at)
    if (remembered !== undefined) return { ...remembered, groupKeys }
    // An edit moved some files tokens: the last derivation under the same
    // graph keys again only the tasks the edit reaches.
    const delta = at === undefined ? undefined : readRunDelta(args, at)
    let stableKeys: StableKey[]
    let derivation
    if (delta !== undefined) {
      derivation = delta.derivation
      await rederiveKeys(args, derivation.keys, delta.dirty)
      const keys = derivation.keys
      stableKeys = derivation.stable.map((id) => ({
        hash: keys.get(id)!,
        node: args.nodes.get(id)!,
      }))
      for (const id of derivation.uncached) uncachedKeys.set(id, keys.get(id)!)
    } else {
      const keys = new Map<string, string>()
      stableKeys = await deriveStableKeys({ ...args, uncachedKeys, groupKeys, keys })
      derivation = {
        keys,
        stable: stableKeys.map((k) => k.node.id),
        uncached: [...uncachedKeys.keys()],
      }
    }
    // A task no token names is derived again next run whatever a row says of it.
    const moved = at?.token !== undefined || delta?.edited !== false
    if (at !== undefined && moved && stillNamed(args, at)) {
      writeRunKeys(args, at, { stableKeys, uncachedKeys })
      writeRunDelta(args, at, derivation)
    }
    return { stableKeys, uncachedKeys, groupKeys }
  } finally {
    linksRead()
    endKeys()
  }
}
