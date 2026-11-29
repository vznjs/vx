// turbo() translates a turbo.json into vx and copies no Turbo behaviour
// (M 11-29). A file the task names beside its own `!` that takes it back is
// a wrong vx config: `vx lock` refuses it with core's error, never maps it
// silently one way (Turbo keys it; dropped, an edit to it replayed a stale
// build). A `!` folder beside $TURBO_DEFAULT$ is a vx `!`: it takes the tree.
import path from 'node:path'
import { describe, expect, it } from 'bun:test'
import { lock } from '@vzn/vx/testing'
import { useTurboWorkspace } from './helpers/turbo-workspace.js'

const TIMEOUT = 30_000

const refused: [string, Record<string, unknown>, string][] = [
  ['an input', { inputs: ['src/**', '!src/gen/**', 'src/gen/keep.ts'] }, 'src/gen/keep.ts'],
  ['an output', { outputs: ['dist/**', 'dist/cache/c.js', '!dist/cache/**'] }, 'dist/cache/c.js'],
  [
    'a $TURBO_ROOT$ input',
    { inputs: ['src/**', '$TURBO_ROOT$/conf/gen/a.json', '!$TURBO_ROOT$/conf/gen/**'] },
    'conf/gen/a.json',
  ],
  [
    'a $TURBO_ROOT$ output',
    { outputs: ['dist/**', '$TURBO_ROOT$/out/tmp/t.txt', '!$TURBO_ROOT$/out/tmp/**'] },
    'out/tmp/t.txt',
  ],
]

describe('turbo(): a file named beside a ! that takes it back', () => {
  for (const [what, build, file] of refused) {
    describe(what, () => {
      const ws = useTurboWorkspace({ tasks: { build } })
      it(
        'is refused by vx lock, naming the file',
        async () => {
          const err = await lock(ws.root).then(
            () => null,
            (e: unknown) => e,
          )
          expect(String(err)).toContain(`"${file}" is taken back by`)
        },
        TIMEOUT,
      )
    })
  }
})

describe('turbo(): `!src/gen` beside $TURBO_DEFAULT$', () => {
  const ws = useTurboWorkspace({ tasks: { build: { inputs: ['$TURBO_DEFAULT$', '!src/gen'] } } })
  it(
    'locks as a vx `!`: the folder is no input',
    async () => {
      await lock(ws.root)
      const text = await Bun.file(path.join(ws.root, '.vx', 'projects.lock')).text()
      expect(text).toContain('"files":["**/*","!src/gen"]')
    },
    TIMEOUT,
  )
})
