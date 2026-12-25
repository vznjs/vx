// A submodule or clone in the workspace, changed once the first run ended and
// before the watchers were live: git names nothing inside another repository,
// so the edit was lost and the output stayed old until the next save.

import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it } from 'bun:test'
import { gitFiles, gitIgnoredDirs } from '../src/cli/watch-filter.js'
import { executions, startWatch, until, type Watch } from './helpers/watch-loop.js'
import { addProject, gitIn, gitInit, makeWorkspace } from './helpers/workspace.js'

const made: string[] = []
let watch: Watch | undefined
afterEach(async () => {
  watch?.proc.kill('SIGTERM')
  await watch?.proc.exited
  watch = undefined
  await Promise.all(made.splice(0).map((d) => rm(d, { recursive: true, force: true })))
})

/** A workspace whose `lib` is a repository of its own, a submodule or a clone git does not track. */
async function fixture(kind: string): Promise<{ root: string; lib: string }> {
  const root = await makeWorkspace({ prefix: 'vx-watch-initial-submodule-' })
  made.push(root)
  const lib = await addProject(
    root,
    'lib',
    `export default { tasks: { build: {
      exec: { command: 'mkdir -p dist && cat src/a.txt > dist/out.txt' },
      inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
  )
  await mkdir(path.join(lib, 'src'), { recursive: true })
  await mkdir(path.join(lib, 'target', 'deep'), { recursive: true })
  await writeFile(path.join(lib, 'target', 'deep', 'x'), '')
  await writeFile(path.join(lib, '.gitignore'), 'dist\ntarget\n')
  await writeFile(path.join(lib, 'src', 'a.txt'), 'new\n')
  gitInit(lib)
  const inLib = gitIn(lib)
  inLib('add', '-A')
  inLib('commit', '-q', '-m', 'new')
  inLib('branch', 'new')
  await writeFile(path.join(lib, 'src', 'a.txt'), 'old\n')
  inLib('commit', '-qam', 'old')
  const git = gitIn(root)
  git('add', '-A', '--', ...(kind === 'submodule' ? ['.'] : ['.', ':!packages/lib']))
  git('commit', '-q', '-m', 'init')
  return { root, lib }
}

it.each([
  ['an edit', 'submodule', 'echo new > src/a.txt'],
  ['a branch switch', 'submodule', '"$git" switch -q new'],
  ['an edit', 'clone', 'echo new > src/a.txt'],
  ['a branch switch', 'clone', '"$git" switch -q new'],
])(
  '%s in a %s as the first run ends is built',
  async (_what, kind, change) => {
    const { root, lib } = await fixture(kind)
    const bin = await mkdtemp(path.join(os.tmpdir(), 'vx-watch-initial-submodule-bin-'))
    made.push(bin)
    // The change comes right after git listed the repository for the watch, the last look before the watchers.
    const last = kind === 'submodule' ? lib : root
    await writeFile(
      path.join(bin, 'git'),
      `#!/bin/sh
git='${Bun.which('git')}'
case " $* " in
  *' ls-files '*' -t '*)
    if [ "$(pwd -P)" = "$(cd '${last}' && pwd -P)" ] && [ ! -e '${bin}/done' ]; then
      "$git" "$@"
      touch '${bin}/done'
      cd '${lib}' && ${change} 2>/dev/null
      exit 0
    fi ;;
esac
exec "$git" "$@"
`,
    )
    await chmod(path.join(bin, 'git'), 0o755)
    watch = startWatch(root, ['--all'], { PATH: `${bin}:${process.env.PATH}` })
    await until(() => Bun.file(path.join(bin, 'done')).exists(), 'the change to be made')
    await until(
      async () =>
        (await readFile(path.join(lib, 'dist', 'out.txt'), 'utf8').catch(() => '')) === 'new\n',
      'the output built from the change',
    )
  },
  40_000,
)

it.each(['submodule', 'clone'])('a folder a %s ignores whole is known', async (kind) => {
  const { root, lib } = await fixture(kind)
  const repos = gitFiles(root)?.repos
  expect(repos).toEqual([lib])
  expect(gitIgnoredDirs(root, repos)).toContain(path.join(lib, 'target'))
})

// CONTROL: the listing at the start names no file in a clone, so one deleted
// before the watch looked deleted during its first run.
it('a file of a clone deleted before the watch starts no build', async () => {
  const { root, lib } = await fixture('clone')
  const log = path.join(await mkdtemp(path.join(os.tmpdir(), 'vx-watch-initial-gone-')), 'runs')
  made.push(path.dirname(log))
  await writeFile(
    path.join(lib, 'vx.config.mjs'),
    `export default { tasks: { build: { exec: { command: 'echo run >> ${log}' } } } }`,
  )
  await rm(path.join(lib, 'src', 'a.txt'))
  await Bun.sleep(50)
  watch = startWatch(root, ['--all'])
  const w = watch
  await until(() => w.out().includes('watching '), 'the watching marker')
  await Bun.sleep(1_000)
  expect(await executions(log)).toBe(1)
}, 40_000)
