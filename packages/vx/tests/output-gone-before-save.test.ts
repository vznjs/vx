// A task's output files deleted after its command passed and before the save
// resolved them (another process, a checkout) left the folder standing: the
// save took that empty folder as the entry, and every later hit was up to
// date with no file, its dependants failing on a green producer. A literal
// output deleted so left the entry without it, silently.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { Cache } from '../src/cache/index.js'
import type { TaskNode } from '../src/graph/index.js'
import { missingOutputs } from '../src/orchestrator/attempt-outputs.js'
import { saveMiss } from '../src/orchestrator/miss-save.js'

async function save(
  outputs: string[],
  lay: (projectDir: string) => void,
  beforeCheck?: (projectDir: string) => void,
  checked = true,
) {
  const ws = mkdtempSync(path.join(tmpdir(), 'vx-gone-before-save-'))
  try {
    const projectDir = path.join(ws, 'app')
    mkdirSync(projectDir, { recursive: true })
    lay(projectDir)
    const node = {
      id: 'app#build',
      projectName: 'app',
      taskName: 'build',
      projectDir,
      deps: [],
      config: { exec: { command: 'true' }, outputs: { files: outputs }, cache: true },
    } as unknown as TaskNode
    const cache = new Cache(path.join(ws, '.vx', 'cache'))
    const warnings: string[] = []
    const { landed, gone } = await saveMiss({
      node,
      hash: 'h',
      cache,
      log: { status() {}, warn: (line: string) => void warnings.push(line) } as never,
      workspaceRoot: ws,
      nestedProjectDirs: [],
      outputs,
      wsOutputs: [],
      captured: [],
      command: 'true',
      durationMs: 1,
      stdout: '',
      // As task-save asks it, where the attempt checked this disk.
      ...(checked
        ? {
            outputsMissing: () => {
              beforeCheck?.(projectDir)
              return (
                missingOutputs([{ base: projectDir, globs: outputs, nestedDirs: [] }]).length > 0
              )
            },
          }
        : {}),
    })
    await landed
    const saved = (await cache.get('h')) !== null
    cache.close()
    return { saved, warnings, ...(gone === true ? { gone } : {}) }
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
}

it('an output folder emptied before the save saves nothing', async () => {
  const r = await save(['dist/**'], (p) => mkdirSync(path.join(p, 'dist')))
  expect(r.saved).toBe(false)
  // Its key names files no longer here: dependants folding it save nothing.
  expect(r.gone).toBe(true)
  expect(r.warnings).toEqual([
    '[vx] app#build: outputs matched no files (dist/**) — the result stands, but is not saved: a later hit would restore nothing',
  ])
})

it('an output folder holding its files is saved', async () => {
  const r = await save(['dist/**'], (p) => {
    mkdirSync(path.join(p, 'dist'))
    writeFileSync(path.join(p, 'dist', 'out'), 'x')
  })
  expect(r).toEqual({ saved: true, warnings: [] })
})

it('a literal output deleted before the save saves nothing', async () => {
  const r = await save(['dist/x', 'dist/y'], (p) => {
    mkdirSync(path.join(p, 'dist'))
    writeFileSync(path.join(p, 'dist', 'y'), 'y')
  })
  expect(r.saved).toBe(false)
  expect(r.gone).toBe(true)
  expect(r.warnings).toEqual([
    '[vx] app#build: an output the task wrote is gone since its command ended — the result stands, but is not saved: a later hit would restore without it',
  ])
})

it('literal outputs all present are saved', async () => {
  const r = await save(['dist/x', 'dist/y'], (p) => {
    mkdirSync(path.join(p, 'dist'))
    writeFileSync(path.join(p, 'dist', 'x'), 'x')
    writeFileSync(path.join(p, 'dist', 'y'), 'y')
  })
  expect(r).toEqual({ saved: true, warnings: [] })
})

it('a literal output gone from the resolved tree saves nothing though it is back by the check', async () => {
  const r = await save(
    ['dist/x', 'dist/y'],
    (p) => {
      mkdirSync(path.join(p, 'dist'))
      writeFileSync(path.join(p, 'dist', 'y'), 'y')
    },
    (p) => writeFileSync(path.join(p, 'dist', 'x'), 'x'),
  )
  expect(r.saved).toBe(false)
})

it('a literal folder output holding files is saved', async () => {
  const r = await save(['dist', 'types/'], (p) => {
    mkdirSync(path.join(p, 'dist', 'a'), { recursive: true })
    writeFileSync(path.join(p, 'dist', 'a', 'x'), 'x')
    mkdirSync(path.join(p, 'types'))
    writeFileSync(path.join(p, 'types', 'i.d.ts'), 'i')
  })
  expect(r).toEqual({ saved: true, warnings: [] })
})

it('outputs an unchecking executor never landed are not called gone', async () => {
  const r = await save(['dist/**'], () => {}, undefined, false)
  expect(r.saved).toBe(false)
  expect(r.gone).toBeUndefined()
})
