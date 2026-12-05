// An uncached task declares outputs too: `cache` only switches the save.
// Outputs are the task's own, not the cache's (M 2026-12-05), so they are
// cleaned before it runs as a cached task's are.
import { readFile, rm, writeFile, mkdir } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { addProject } from './helpers/workspace.js'
import { run } from './helpers/orchestrator.js'
import {
  TIMEOUT,
  type Fixture,
  collectingLogger,
  makeWorkspace,
} from './helpers/sandbox-fixture.js'

describe('an uncached task’s outputs', () => {
  let fixture: Fixture

  beforeEach(async () => {
    fixture = await makeWorkspace()
  })
  afterEach(async () => {
    await rm(fixture.root, { recursive: true, force: true })
  })

  it(
    'are cleaned before it runs',
    async () => {
      const dir = await addProject(fixture.root, 'gen', {
        config: `
          export default {
            tasks: {
              gen: {
                exec: { command: 'mkdir -p out && echo NEW > out/new.txt' },
                outputs: { files: ['out/**'] },
              },
            },
          }
        `,
      })
      const out = path.join(dir, 'out')
      await mkdir(out, { recursive: true })
      await writeFile(path.join(out, 'old.txt'), 'OLD\n')
      const r = await run({ cwd: fixture.root, tasks: ['gen'], log: collectingLogger(fixture) })
      expect(r.ok).toBe(true)
      expect(await readFile(path.join(out, 'old.txt'), 'utf8').catch(() => 'gone')).toBe('gone')
      expect(await readFile(path.join(out, 'new.txt'), 'utf8')).toBe('NEW\n')
    },
    TIMEOUT,
  )
})
