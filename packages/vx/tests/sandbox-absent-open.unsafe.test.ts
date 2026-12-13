// esbuild opens `fonts/k` before `fonts/k.ts`. With only `fonts/google`
// granted, the fix line named `fonts/k`, a file the host lacks and no
// grant can bind, so following it changed nothing; the cwd note then hid
// the `fonts` folder that was shown in part (excalidraw, 2026-12-13).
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

const available = await sandboxAvailable('sandbox absent open test')

// A resolver's guess, then the folder listed for the file it wants.
const RESOLVE =
  "const fs = require('fs'); try { fs.readFileSync('fonts/k') } catch {} " +
  "const n = fs.readdirSync('fonts').find((f) => f.startsWith('k.')); " +
  "if (n === undefined) process.exit(1); fs.readFileSync('fonts/' + n)"

// Linux: the observer lists folders; macOS logs no failed open as Linux does.
describe.skipIf(process.platform !== 'linux' || !available)(
  'a read of a path the host lacks',
  () => {
    let fixture: Fixture
    beforeEach(async () => {
      fixture = await makeWorkspace()
    })
    afterEach(async () => {
      await rm(fixture.root, { recursive: true, force: true })
    })

    it(
      'is no violation, and the folder listed in part under the cwd is named',
      async () => {
        await addProject(fixture.root, 'p', {
          files: { 'r.js': RESOLVE, 'fonts/k.ts': 'k\n', 'fonts/google/a.txt': 'a\n' },
          config: `export default { tasks: {
            build: {
              exec: {
                command: 'node r.js',
                sandbox: { allow: { read: ['r.js', 'package.json', 'fonts/google'] } },
              },
              inputs: { files: ['r.js', 'fonts/google'] },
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
        expect(lines.filter((l) => l.includes('fonts/k'))).toEqual([])
        expect(lines).toContainEqual(
          expect.stringContaining(
            `listed folders this sandbox shows only in part, so it saw nothing else there, ` +
              `and no violation names that: ${fixture.root}/packages/p/fonts (it hid k.ts)`,
          ),
        )
      },
      TIMEOUT,
    )

    it(
      "CONTROL: one another task declares is still named, with that task's edge",
      async () => {
        await addProject(fixture.root, 'p', {
          files: { 'src/a.txt': 'A\n' },
          config: `export default { tasks: {
            gen: {
              exec: { command: 'mkdir -p gen && echo g > gen/g.txt', sandbox: { allow: { write: ['gen/'] } } },
              inputs: { files: [] },
              outputs: { files: ['gen/**'] },
            },
            build: {
              exec: { command: 'cat gen/g.txt', sandbox: { allow: { read: ['src/**'] } } },
              inputs: { files: ['src/**'] },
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
        expect(lines).toContainEqual(expect.stringMatching(/^openat\(gen\/g\.txt\) = -1 ENOENT/))
        expect(lines).toContainEqual(expect.stringContaining('depend on p#gen (`dependsOn`)'))
      },
      TIMEOUT,
    )
  },
)
