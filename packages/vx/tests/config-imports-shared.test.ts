// A preset's modules were scanned and resolved again for each config that
// imports them: 5.3 s for 2,000 packages sharing 230 KB, now 0.9 s.
import { afterEach, expect, it, vi } from 'bun:test'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { configImports, importRound } from '../src/workspace/config-imports.js'

let root: string
afterEach(() => rm(root, { recursive: true, force: true }))

it('scans a file many configs import once a load', async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'vx-shared-imports-')))
  const shared = Array.from({ length: 5 }, (_, i) => path.join(root, `shared/m${i}.ts`))
  for (const [i, f] of shared.entries())
    await Bun.write(f, i < 4 ? `export * from './m${i + 1}'\n` : 'export const x = 1\n')
  const scans = vi.spyOn(Bun.Transpiler.prototype, 'scanImports')
  try {
    const round = importRound()
    for (const name of ['a', 'b', 'c']) {
      const config = path.join(root, name, 'vx.config.ts')
      const source = "import '../shared/m0'\nexport default {}\n"
      await Bun.write(config, source)
      const read = (f: string) => Bun.file(f).text()
      expect(await configImports(config, source, read, undefined, round)).toEqual(shared)
    }
    // Three configs and the five files, not five files a config.
    expect(scans.mock.calls).toHaveLength(8)
  } finally {
    scans.mockRestore()
  }
})
