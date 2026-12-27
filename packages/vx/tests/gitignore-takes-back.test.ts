// `gen/*` with `!gen/index.ts` keeps a folder out of git but for one file, which git lists: a
// reader's key holds it, also in the run that makes the folder (a clone in CI). `gen/` asked with
// its slash is ignored by the first rule, and the build of an older schema came from the cache.
import { readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, expect, it } from 'bun:test'
import { addProject, makeWorkspace } from './helpers/workspace.js'
import { type Logger } from '../src/report/index.js'
import { run } from './helpers/orchestrator.js'

let root: string | undefined
afterEach(async () => {
  if (root !== undefined) await rm(root, { recursive: true, force: true })
})

const silent = new Proxy({}, { get: () => () => undefined }) as Logger
const RULES = 'gen/*\n!gen/index.ts\n'

it.each([
  ['the package’s rules', '', ''],
  ['a declared output', "outputs: { files: ['gen/**'] },", ''],
  ['the folder’s own rules', '', 'printf "*\\\\n!index.ts\\\\n" > gen/.gitignore; '],
])(
  'a file .gitignore takes back is read in the run that makes its folder (%s)',
  async (_, outputs, own) => {
    root = await makeWorkspace({ prefix: 'vx-takes-back-' })
    await writeFile(path.join(root, '.gitignore'), 'dist\n.vx/cache\nschema\n')
    const dir = await addProject(
      root,
      'app',
      `export default { tasks: {
      gen: { exec: { command: 'mkdir -p gen; ${own}cp ../../schema gen/index.ts; echo l > gen/log' },
        inputs: { files: [] }, ${outputs} cache: false },
      build: { dependsOn: ['gen'], exec: { command: 'mkdir -p dist; cat gen/index.ts > dist/o' },
        inputs: { files: ['**'] }, outputs: { files: ['dist/**'] }, cache: true },
    } }`,
    )
    if (own === '') await writeFile(path.join(dir, '.gitignore'), RULES)
    for (const schema of ['1', '2', '2']) {
      await writeFile(path.join(root, 'schema'), schema)
      await rm(path.join(dir, 'gen'), { recursive: true, force: true })
      await rm(path.join(dir, 'dist'), { recursive: true, force: true })
      const result = await run({
        cwd: root,
        tasks: ['app#build'],
        log: silent,
        handleSignals: false,
      })
      expect(result.ok).toBe(true)
      expect(await readFile(path.join(dir, 'dist/o'), 'utf8')).toBe(schema)
    }
  },
)
