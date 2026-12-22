// A bucket in memory, for tests that need no S3.

import type { Blobs } from '../src/store.js'

export function memBlobs(held = new Map<string, Uint8Array>()): Blobs {
  const took = new Map<string, number>()
  const headOf = (name: string, size: number) => {
    const durationMs = took.get(name)
    return { size, ...(durationMs === undefined ? {} : { durationMs }) }
  }
  return {
    async put(name, body, size, durationMs) {
      const bytes = new Uint8Array(await new Response(body).arrayBuffer())
      if (bytes.byteLength !== size) throw new Error(`${bytes.byteLength} bytes, not ${size}`)
      held.set(name, bytes)
      if (durationMs !== undefined) took.set(name, durationMs)
    },
    get: async (name) => {
      const b = held.get(name)
      return b === undefined
        ? null
        : { body: new Blob([b]).stream(), ...headOf(name, b.byteLength) }
    },
    head: async (name) => {
      const b = held.get(name)
      return b === undefined ? null : headOf(name, b.byteLength)
    },
  }
}
