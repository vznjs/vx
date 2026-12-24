// A task whose tool wrote into another task's declared output at the
// workspace root (hono middleware: otel's tsconfig kept oidc-auth's
// `outDir`, `dist/packages/oidc-auth/`). The note for writes refused
// outside the project said to grant that folder; following it, the two
// tasks wrote one folder and a cached run and a forced one disagreed.
import { existsSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { sandboxAvailable } from './helpers/sandbox-gate.js'
import { addProject } from './helpers/workspace.js'
import { run } from './helpers/orchestrator.js'
import {
  TIMEOUT,
  type Fixture,
  collectingLogger,
  makeWorkspace,
} from './helpers/sandbox-fixture.js'

const available = await sandboxAvailable('sandbox others outputs outside test')

describe.skipIf(process.platform !== 'linux' || !available)(
  "a write outside the project into another task's output",
  () => {
    let fixture: Fixture
    beforeEach(async () => {
      fixture = await makeWorkspace()
    })
    afterEach(async () => {
      await rm(fixture.root, { recursive: true, force: true })
    })

    it(
      'names the owner and grants nothing there',
      async () => {
        const task = (dir: string, wrote: string) => `
          export default {
            tasks: {
              build: {
                exec: {
                  command: 'mkdir -p ../../out/${wrote} && echo X > ../../out/${wrote}/x.txt',
                  sandbox: { allow: { read: ['.'], write: ['../../out/${dir}/'] } },
                },
                inputs: { files: ['src/**'] },
                outputs: { files: [], workspaceFiles: ['out/${dir}/**'] },
              },
            },
          }
        `
        await addProject(fixture.root, 'a', {
          files: { 'src/a.txt': 'A\n' },
          config: task('a', 'a'),
        })
        await addProject(fixture.root, 'b', {
          files: { 'src/b.txt': 'B\n' },
          config: task('b', 'a'),
        })
        const r = await run({
          cwd: fixture.root,
          tasks: ['b#build'],
          log: collectingLogger(fixture),
        })
        expect(r.ok).toBe(false)
        const lines = r.outcomes.find((o) => o.node.id === 'b#build')?.sandbox?.lines ?? []
        expect(lines).toContain(
          "vx: the task wrote another task's declared output: ../../out/a (a#build's), " +
            "../../out/a/x.txt (a#build's). A task " +
            'writes only its own outputs: give it its own path for what it writes and declare that ' +
            'in its outputs, or, if it redoes that work, depend on a#build (`dependsOn`) so it runs ' +
            'first. A write grant there is not the fix.',
        )
        expect(lines.join('\n')).not.toContain("write: ['../../out/a")
        expect(existsSync(path.join(fixture.root, 'out/a'))).toBe(false)
      },
      TIMEOUT,
    )
  },
)
