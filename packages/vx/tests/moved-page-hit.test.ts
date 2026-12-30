// Whether a step runs in place of its cache hit for a page that a later step of its `dist` makes now.
import { lstatSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, it } from 'bun:test'
import { noteWork } from '../src/orchestrator/added-notes.js'
import { laysMoved } from '../src/orchestrator/hit-restore.js'
import { localExecutor } from '../src/orchestrator/local-executor.js'

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

it('only where the page is not as the entry left it', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'vx-moved-page-'))
  roots.push(root)
  const page = path.join(root, 'dist/b')
  await mkdir(path.dirname(page))
  await writeFile(page, 'b')
  const node = (id: string, command: string) =>
    ({
      id,
      projectDir: root,
      config: { cache: true, exec: { command }, outputs: { files: ['dist/**'], clean: false } },
    }) as never
  const at = () => ({ workspaceRoot: root })
  noteWork(at(), node('one', 'makes b'), [node('two', 'x')], [page], () => true)
  const [one, two] = [node('one', 'x'), node('two', 'makes b')]
  noteWork(at(), two, [one], [page], () => true)

  const st = lstatSync(page)
  let row = { path: 'dist/b', ino: st.ino, ctimeMs: Math.floor(st.ctimeMs) }
  const lays = (): boolean =>
    laysMoved(
      {
        node: one,
        executor: localExecutor(),
        run: {
          ...at(),
          overlapping: new Map([['one', [two]]]),
          cache: { memo: { loadOutputFilesBatch: () => new Map([['key', [row]]]) } },
        },
      } as never,
      'key',
    )
  expect(lays()).toBe(false)
  row = { ...row, ctimeMs: row.ctimeMs - 1000 }
  expect(lays()).toBe(true)
})
