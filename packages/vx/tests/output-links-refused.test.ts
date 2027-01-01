// vx never writes through a link: outputs declared behind one are refused before anything is
// cleared, saved or restored, whatever the link leads to. Followed, the clean before `dist -> src`
// deleted untracked sources, `public -> static` a committed file and `docs -> packages/site/dist`
// another project's build. The refusal names the folder to declare where one fits.

import { mkdtempSync, readdirSync, realpathSync } from 'node:fs'
import { mkdir, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import {
  cleanOutputs,
  cleanWorkspaceOutputs,
  resolveOutputs,
  resolveWorkspaceOutputs,
} from '../src/cache/inputs.js'
import { relPosix } from '../src/util/index.js'
import { vx } from './helpers/vx.js'
import { addProject, gitIn, makeWorkspace } from './helpers/workspace.js'

let root = ''
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'vx-links-refused-')))
})
afterEach(() => rm(root, { recursive: true, force: true }))

const NO_FOLDER = 'Remove the link, or declare outputs that do not lie behind it.'
const declare = (glob: string): string =>
  `Declare ${JSON.stringify(glob)} instead, or remove the link.`

/** [the link, where it leads, the outputs, what the refusal says to do] */
const REFUSED: [link: string, to: string, outputs: string[], way: string][] = [
  ['dist', 'real', ['dist/**'], declare('real/**')],
  ['dist', 'real', ['dist'], declare('real')],
  ['dist', 'real', ['dist/*.js'], declare('real/*.js')],
  ['dist', 'real', ['{dist,types}/**'], declare('real/**')],
  ['dist', 'real', ['dist/**', '**/*.tsbuildinfo'], declare('real/**')],
  ['dist', 'real', ['dist/a/b.js'], declare('real/a/b.js')],
  ['dist', 'real', ['dist/**', 'real/**', '!real/**'], declare('real/**')],
  ['dist', 'real', ['dist/**', 'real/*.js'], declare('real/**')],
  // `Bun.Glob` goes through a link at a name after a wildcard.
  ['pkg/dist', '../real', ['*/dist/**'], declare('real/**')],
  ['dist', '.', ['dist/**'], NO_FOLDER],
  ['dist', '..', ['dist/**'], NO_FOLDER],
  ['dist', 'site', ['dist/**'], NO_FOLDER],
  // Not made yet.
  ['dist', 'nowhere', ['dist/**'], declare('nowhere/**')],
  ['dist', 'dist', ['dist/**'], NO_FOLDER],
]

it.each(REFUSED)(
  '%s -> %s under %j is refused, nothing touched: %s',
  async (link, to, outputs, way) => {
    for (const d of ['real', 'pkg', 'site']) {
      await mkdir(path.join(root, d))
      await writeFile(path.join(root, d, 'keep.js'), 'mine')
    }
    await symlink(to, path.join(root, link))
    const standing = () => ['', 'real', 'pkg', 'site'].map((d) => readdirSync(path.join(root, d)))
    const before = standing()
    const project = {
      projectDir: root,
      outputs,
      nestedProjectDirs: [path.join(root, 'site')],
      committed: () => false,
    }
    for (const look of [cleanOutputs, resolveOutputs]) {
      const said = await look(project).then(
        () => 'no refusal',
        (e: Error) => e.message,
      )
      expect(said).toStartWith(`${path.join(root, link)} is a symbolic link to `)
      expect(said).toEndWith(way)
    }
    if (to !== 'site')
      for (const look of [cleanWorkspaceOutputs, resolveWorkspaceOutputs])
        await expect(
          look({ workspaceRoot: root, outputs, committed: () => false }),
        ).rejects.toThrow(way)
    expect(standing()).toEqual(before)
  },
)

it('a link that is an output itself stays one: its folder is declared, or it names a file', async () => {
  await mkdir(path.join(root, 'rel/2'), { recursive: true })
  await writeFile(path.join(root, 'rel/2/a.js'), '')
  await symlink('rel/2', path.join(root, 'current'))
  await symlink('rel/2/a.js', path.join(root, 'latest.js'))
  await symlink('gone.js', path.join(root, 'gone-link.js'))
  for (const current of ['current', 'current/', 'current/**']) {
    const files = await resolveOutputs({
      projectDir: root,
      outputs: ['rel/**', current, 'latest.js', 'gone-link.js'],
      nestedProjectDirs: [],
    })
    expect(files.map((f) => relPosix(root, f))).toEqual([
      'current',
      'gone-link.js',
      'latest.js',
      'rel/2/a.js',
    ])
  }
})

it('a task that makes the link fails on a miss, and a hit over one since made fails too', async () => {
  const ws = realpathSync(await makeWorkspace({ prefix: 'vx-links-refused-ws-' }))
  try {
    const dir = await addProject(ws, 'app', {
      files: { src: 'folder', '.gitignore': 'dist\nreal\n' },
      config: `export default { tasks: { build: {
        exec: { command: 'mkdir -p real; if [ $(cat src) = link ]; then ln -sfn real dist; else mkdir -p dist; fi; echo built > dist/a' },
        inputs: { files: ['src'] }, outputs: { files: ['dist/**'] }, cache: true } } }`,
    })
    gitIn(ws)('add', '-A')
    gitIn(ws)('commit', '-q', '-m', 'init')
    const refused = `app#build: ${path.join(dir, 'dist')} is a symbolic link to ${path.join(dir, 'real')}: vx never clears`
    const build = () => vx(ws, ['run', 'build', '--all'])
    expect((await build()).code).toBe(0)
    await rm(path.join(dir, 'dist'), { recursive: true })
    await rm(path.join(dir, 'real'), { recursive: true })
    await mkdir(path.join(dir, 'real'))
    await writeFile(path.join(dir, 'real/mine'), '')
    await symlink('real', path.join(dir, 'dist'))
    const hit = await build()
    expect([hit.code, hit.text]).toEqual([1, expect.stringContaining(refused)])
    expect(await readdir(path.join(dir, 'real'))).toEqual(['mine'])
    await rm(path.join(dir, 'dist'))
    await writeFile(path.join(dir, 'src'), 'link')
    const miss = await build()
    expect([miss.code, miss.text]).toEqual([1, expect.stringContaining(refused)])
  } finally {
    await rm(ws, { recursive: true, force: true })
  }
}, 30_000)
