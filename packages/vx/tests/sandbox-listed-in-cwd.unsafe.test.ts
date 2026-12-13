// Following excalidraw's fix lines, a build granted `fonts/google` and
// `fonts/k` listed `fonts` for `fonts/k.ts` and failed. The note for the
// ungranted cwd also hid every folder under it listed in part, so `fonts`
// (it hid k.ts) was never named, and `read: ['.']` was the only fix left.
import { rm } from 'node:fs/promises'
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

const available = await sandboxAvailable('sandbox listed in cwd test')

// A resolver's guess, then the folder listed for the file it wants.
const RESOLVE =
  "const fs = require('fs'); try { fs.readFileSync('fonts/k') } catch {} " +
  "const n = fs.readdirSync('fonts').find((f) => f.startsWith('k.')); " +
  "if (n === undefined) process.exit(1); fs.readFileSync('fonts/' + n)"

// Linux: only its observer reports a folder listed.
describe.skipIf(process.platform !== 'linux' || !available)(
  'a folder under an ungranted cwd, listed in part',
  () => {
    let fixture: Fixture
    beforeEach(async () => {
      fixture = await makeWorkspace()
    })
    afterEach(async () => {
      await rm(fixture.root, { recursive: true, force: true })
    })

    it(
      'is named beside the cwd note',
      async () => {
        await addProject(fixture.root, 'p', {
          files: { 'r.js': RESOLVE, 'fonts/k.ts': 'k\n', 'fonts/google/a.txt': 'a\n' },
          config: `export default { tasks: {
            build: {
              exec: {
                command: 'node r.js',
                sandbox: { allow: { read: ['r.js', 'package.json', 'fonts/google', 'fonts/k'] } },
              },
              inputs: { files: ['r.js', 'fonts/google', 'fonts/k'] },
              outputs: { files: [] },
            },
          } }\n`,
        })
        const r = await run({
          cwd: fixture.root,
          tasks: ['p#build'],
          log: collectingLogger(fixture),
        })
        const lines = r.outcomes.find((o) => o.node.id === 'p#build')?.sandbox?.lines ?? []
        expect(r.ok).toBe(false)
        expect(lines).toEqual([
          expect.stringContaining("grants no read of the task's own working directory"),
          expect.stringContaining(
            `listed folders this sandbox shows only in part, so it saw nothing else there, ` +
              `and no violation names that: ${fixture.root}/packages/p/fonts (it hid k.ts). ` +
              "If the task reads what they hold, grant the folder, e.g. `allow: { read: ['fonts'] }`",
          ),
        ])
      },
      TIMEOUT,
    )
  },
)
