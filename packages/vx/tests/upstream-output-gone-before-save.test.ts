// A dependency's output deleted after its command passed and before its save
// packed it (another process, a `git clean`) left that task unsaved, but its
// key still claimed the file. A dependant keying the dependency by its key
// (`!src/gen.txt`) built without the file and saved that under a key the
// next run, the file made again, derived the same: up to date, without it.

import { readFile, rm } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, spyOn } from 'bun:test'
import * as inputs from '../src/cache/inputs.js'
import type { Logger } from '../src/report/index.js'
import { run } from './helpers/orchestrator.js'
import { addProject, gitIn, makeWorkspace } from './helpers/workspace.js'

let root: string
let status: string[]
const logger: Logger = {
  status: (line) => status.push(line),
  taskStdout: () => {},
  taskStderr: () => {},
  taskComplete: () => {},
}

beforeEach(async () => {
  root = await makeWorkspace({ prefix: 'vx-upstream-gone-' })
  status = []
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

it.each([
  ['a literal output', "['src/gen.txt']", true, 'saveMiss', 'resolveOutputTree', ''],
  ['a folder output', "['src/gen/**']", true, 'saveMiss', 'resolveOutputTree', ''],
  // Uncached: its outputs are listed once its command ends, to stamp them.
  [
    'an uncached literal output',
    "['src/gen.txt']",
    false,
    'markWrittenOutputs',
    'resolveOutputs',
    '',
  ],
  [
    'an uncached folder output',
    "['src/gen/**']",
    false,
    'markWrittenOutputs',
    'resolveOutputs',
    '',
  ],
  // A process it left running withholds its save: its outputs are marked.
  [
    'a withheld literal output',
    "['src/gen.txt']",
    true,
    'markUnsaved',
    'resolveOutputs',
    ' && { sleep 1 >/dev/null 2>&1 & }',
  ],
] as const)(
  '%s gone before its save leaves the dependant unsaved',
  async (_, outs, cached, caller, fn, tail) => {
    const file = outs.includes('gen/') ? 'src/gen/g.txt' : 'src/gen.txt'
    const app = await addProject(root, 'app', {
      config: `export default { tasks: {
      gen: { exec: { command: 'mkdir -p ${path.dirname(file)} && cat schema > ${file}${tail}' },
        inputs: { files: ['schema'] }, outputs: { files: ${outs} }, cache: ${cached} },
      build: { exec: { command: 'mkdir -p dist && { cat ${file} || echo none; } > dist/o' },
        dependsOn: ['gen'], inputs: { files: ['src/**', '!src/gen.txt', '!src/gen/**'] },
        outputs: { files: ['dist/**'] }, cache: true },
    } }`,
      files: { schema: 'S\n', 'src/a': 'a\n' },
    })
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'fixture')

    const resolve = (
      fn === 'resolveOutputs' ? inputs.resolveOutputs : inputs.resolveOutputTree
    ) as (args: unknown) => Promise<unknown>
    const spy = spyOn(inputs, fn).mockImplementation((async (args: {
      outputs: readonly string[]
    }) => {
      // The save's own read, after the attempt found the file.
      if (args.outputs.some((g) => g.startsWith('src/gen')) && new Error().stack?.includes(caller))
        await rm(path.join(app, file), { force: true })
      return resolve(args)
    }) as never)
    try {
      expect((await run({ cwd: root, tasks: ['app#build'], log: logger })).ok).toBe(true)
    } finally {
      spy.mockRestore()
    }
    expect(await readFile(path.join(app, 'dist/o'), 'utf8')).toBe('none\n')
    expect(status.filter((l) => l.includes('ran over'))).toEqual([
      "[vx] app#build: ran over app#gen's outputs, which its key no longer describes — the result stands, but is not saved",
    ])

    // Before the fix: build was up to date here, its output without the file.
    expect((await run({ cwd: root, tasks: ['app#build'], log: logger })).ok).toBe(true)
    expect(await readFile(path.join(app, 'dist/o'), 'utf8')).toBe('S\n')
  },
  30_000,
)
