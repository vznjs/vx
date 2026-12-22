// What a task writes at the workspace root (`outputs.workspaceFiles`), kept as
// what it writes in its own project is.

import { existsSync } from 'node:fs'
import { readFile, readlink, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, expect, it } from 'bun:test'
import { addProject, git, gitInitCommit, makeWorkspace } from './helpers/workspace.js'
import { vxSync } from './helpers/vx.js'

const TIMEOUT = 60_000
let root = ''
afterEach(async () => {
  if (root !== '') await rm(root, { recursive: true, force: true })
  root = ''
})

const vx = (...args: string[]) => {
  const r = vxSync(root, [...args, '--all'])
  if (r.code !== 0) throw new Error(r.text)
  return r.text
}
const text = (rel: string) => readFile(path.join(root, rel), 'utf8')
const put = (rel: string, body: string) => writeFile(path.join(root, rel), body)

const task = (command: string, outputs: string, inputs = `files: ['src/**']`) =>
  `export default { tasks: { build: {
    exec: { command: ${JSON.stringify(command)} },
    inputs: { ${inputs} }, outputs: { ${outputs} }, cache: true,
  } } }\n`

// The key held committed files under `outputs.files` only, so a hit wrote the
// saved page over a newer commit of it, in silence.
it(
  'a hit never writes over a commit, or an edit, of a file under its root outputs',
  async () => {
    root = await makeWorkspace({ prefix: 'vx-root-out-' })
    await addProject(root, 'app', {
      config: task(
        'mkdir -p ../../docs && cat src/a.txt > ../../docs/api.md && echo ran >> ../../ran.log',
        `files: [], workspaceFiles: ['docs/api.md']`,
      ),
      files: { 'src/a.txt': 'one' },
    })
    await put('.gitignore', '.vx/cache\nran.log\n')
    vx('run', 'build')
    gitInitCommit(root)
    vx('run', 'build')
    const settled = (await text('ran.log')).length
    vx('run', 'build')
    expect((await text('ran.log')).length).toBe(settled)

    // A commit from someone else: the task runs, it does not replay.
    await put('docs/api.md', 'fixed by hand')
    git(root, 'commit', '-qam', 'fix the page')
    vx('run', 'build')
    expect((await text('ran.log')).length).toBe(settled + 'ran\n'.length)

    // `--affected` agrees: the page is in the task's key.
    await put('docs/api.md', 'by hand again')
    expect(vxSync(root, ['run', 'build', '--affected=HEAD', '--dry']).text).toContain('app#build')
  },
  TIMEOUT,
)

// `docs/**` names the page and the task updates a part of it: an uncommitted
// edit of the rest was undone by a hit.
it(
  'an edit to a committed page its task updates and reads is kept',
  async () => {
    root = await makeWorkspace({ prefix: 'vx-root-out-' })
    await put(
      'vx.config.mjs',
      task(
        `v=$(cat src/a.txt); sed "1s/.*/$v/" docs/a.md > docs/.t && mv docs/.t docs/a.md`,
        `files: [], workspaceFiles: ['docs/a.md']`,
        `files: ['src/**', 'docs/**']`,
      ),
    )
    await Bun.write(path.join(root, 'src/a.txt'), 'v1')
    await Bun.write(path.join(root, 'docs/a.md'), 'v0\nhand one\n')
    await put('.gitignore', '.vx/cache\n')
    gitInitCommit(root)
    vx('run', 'build')
    vx('run', 'build')
    await put('docs/a.md', 'v1\nhand two\n')
    vx('run', 'build')
    expect(await text('docs/a.md')).toBe('v1\nhand two\n')
  },
  TIMEOUT,
)

// A server built into `dist/apps/web` with its packages beside it: every
// `node_modules` was left out of a root output, unsaid.
it(
  'a root output keeps the node_modules its build wrote, and never an installed one',
  async () => {
    root = await makeWorkspace({ prefix: 'vx-root-out-' })
    const out = 'dist/apps/web'
    await addProject(root, 'web', {
      config: task(
        `mkdir -p ../../${out}/node_modules/dep && echo s > ../../${out}/server.js && cp src/a.txt ../../${out}/node_modules/dep/index.js`,
        `files: [], workspaceFiles: ['${out}/**']`,
      ),
      files: { 'src/a.txt': 'v1' },
    })
    await addProject(root, 'lib', {
      config: task(
        'mkdir -p gen && cp src/a.txt gen/a.js',
        `files: [], workspaceFiles: ['packages/lib/**/*.js']`,
      ),
      files: { 'src/a.txt': 'v1', 'node_modules/installed/index.js': 'installed' },
    })
    await put('.gitignore', '.vx/cache\nnode_modules\ndist\ngen\n')
    gitInitCommit(root)
    const dep = `${out}/node_modules/dep/index.js`
    vx('run', 'build')
    await rm(path.join(root, 'dist'), { recursive: true })
    vx('run', 'build')
    expect(await text(dep)).toBe('v1')
    await put('packages/web/src/a.txt', 'v2')
    await put('packages/lib/src/a.txt', 'v2')
    vx('run', 'build')
    await put('packages/web/src/a.txt', 'v1')
    vx('run', 'build')
    expect(await text(dep)).toBe('v1')
    expect(await text('packages/lib/node_modules/installed/index.js')).toBe('installed')
  },
  TIMEOUT,
)

// `current -> rel/2` named as an output: the entry held a copy of the files
// behind it, so going back to 1 left the link on a folder that was gone.
it.each([
  ['project', ''],
  ['workspace', '../../'],
])(
  'a link its task points at its newest build comes back as that link (%s outputs)',
  async (scope, up) => {
    root = await makeWorkspace({ prefix: 'vx-root-out-' })
    const list = `['rel/**', 'current']`
    await addProject(root, 'app', {
      config: task(
        `v=$(cat src/a.txt); mkdir -p ${up}rel/$v; echo $v > ${up}rel/$v/f; ln -sfn rel/$v ${up}current`,
        scope === 'project' ? `files: ${list}` : `files: [], workspaceFiles: ${list}`,
      ),
      files: { 'src/a.txt': '1' },
    })
    await put('.gitignore', '.vx/cache\nrel\ncurrent\n')
    gitInitCommit(root)
    const at = scope === 'project' ? 'packages/app/' : ''
    const build = async (v: string) => {
      await put('packages/app/src/a.txt', v)
      vx('run', 'build')
      return [
        await readlink(path.join(root, `${at}current`)),
        await text(`${at}current/f`),
        existsSync(path.join(root, `${at}rel/${v === '1' ? 2 : 1}`)),
      ]
    }
    expect(await build('1')).toEqual(['rel/1', '1\n', false])
    expect(await build('2')).toEqual(['rel/2', '2\n', false])
    expect(await build('1')).toEqual(['rel/1', '1\n', false])
    await rm(path.join(root, `${at}current`))
    await rm(path.join(root, `${at}rel`), { recursive: true })
    expect(await build('1')).toEqual(['rel/1', '1\n', false])
    expect(await build('2')).toEqual(['rel/2', '2\n', false])
  },
  TIMEOUT,
)
