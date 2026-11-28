// An output tree or a dependency's graft can hold ~800k files; `push(...list)`
// throws RangeError past the engine's argument limit (~500k).
import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { append } from '../src/merkle.js'

describe('append', () => {
  it('appends more items than a call can take as arguments', () => {
    const items = Array.from({ length: 2_000_000 }, (_, i) => i)
    expect(() => [].push(...(items as never[]))).toThrow(RangeError)
    const out = [-1]
    append(out, items)
    expect(out.length).toBe(2_000_001)
    expect(out[2_000_000]).toBe(1_999_999)
  })

  it('no source spreads a list into push', () => {
    for (const file of ['executor.ts', 'wire.ts', 'cache.ts', 'merkle.ts', 'index.ts']) {
      const src = readFileSync(path.join(import.meta.dir, '../src', file), 'utf8')
      expect({ file, spreads: src.match(/\.push\(\.\.\./g) ?? [] }).toEqual({ file, spreads: [] })
    }
  })
})
