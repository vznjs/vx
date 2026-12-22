// A vx killed outright never dates back what a task kept
// (`outputs.clean: false`) from bytes an edit replaced meanwhile. The next
// run's tool, judging by file times, found itself up to date, and the old
// bytes were saved under the edit's key.

import { existsSync } from 'node:fs'
import { readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { BIN, vx } from './helpers/vx.js'
import { addProject, gitIn, makeWorkspace } from './helpers/workspace.js'

let root: string
beforeEach(async () => {
  root = await makeWorkspace({ prefix: 'vx-kept-notes-' })
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

it('a run killed after an edit leaves no kept output newer than the edit', async () => {
  const app = await addProject(root, 'app', {
    config: `export default { tasks: { build: {
      exec: { command: 'sh make.sh' }, cache: true,
      inputs: { files: ['src/**', 'make.sh'] }, outputs: { files: ['dist/**'], clean: false },
    } } }`,
    files: {
      'src/a': 'old\n',
      // As make does: an output newer than its source is up to date.
      'make.sh': `mkdir -p dist
if [ ! dist/o -nt src/a ]; then
  v=$(cat src/a)
  while [ -e hold ] && [ ! -e go ]; do touch read; sleep 0.02; done
  echo "$v" > dist/o
fi
touch built
while [ -e hold ]; do sleep 0.02; done
`,
    },
  })
  const at = (f: string): string => path.join(app, f)
  await writeFile(path.join(root, '.gitignore'), '.vx/cache/\ndist/\nread\nhold\ngo\nbuilt\n')
  gitIn(root)('add', '-A')
  gitIn(root)('commit', '-q', '-m', 'fixture')
  expect((await vx(root, ['lock'], { bin: BIN })).code).toBe(0)

  await writeFile(at('hold'), '')
  const run = Bun.spawn([process.execPath, BIN, 'run', 'app#build'], {
    cwd: root,
    env: { ...process.env, CI: '' },
    stdout: 'ignore',
    stderr: 'ignore',
  })
  while (!existsSync(at('read'))) await Bun.sleep(5)
  await writeFile(at('src/a'), 'new\n')
  await Bun.sleep(30)
  await writeFile(at('go'), '')
  while (!existsSync(at('built'))) await Bun.sleep(5)
  run.kill('SIGKILL')
  await run.exited
  await rm(at('hold'))
  expect(await readFile(at('dist/o'), 'utf8')).toBe('old\n')

  // Before the fix: `old` stayed, saved under the edit's key.
  expect((await vx(root, ['run', 'app#build'], { bin: BIN })).code).toBe(0)
  expect(await readFile(at('dist/o'), 'utf8')).toBe('new\n')
}, 30_000)
