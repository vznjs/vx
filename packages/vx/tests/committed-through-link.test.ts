// A hit whose entry and the disk disagree on what is a link and what a folder, with git holding one of them.

import { lstatSync, readdirSync, symlinkSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import {
  addProject,
  makeWorkspace,
  silentLogger,
  TIMEOUT,
  type Fixture,
} from './helpers/orchestrator-fixture.js'
import { run } from './helpers/orchestrator.js'
import { gitIn } from './helpers/workspace.js'
import { Cache } from '../src/cache/index.js'
import { relPosix } from '../src/util/index.js'

let f: Fixture
beforeEach(async () => {
  f = await makeWorkspace('vx-committed-link-')
})
afterEach(async () => {
  await rm(f.root, { recursive: true, force: true })
})

// The files read through the link were there still, so the build was saved, and
// its hit met the folder git holds in the link's place: every such run failed.
it(
  'a hit whose link would replace a folder git holds runs the task',
  async () => {
    const dir = await addProject(f.root, 'app', {
      files: { src: 'folder' },
      config: `export default { tasks: { build: {
        exec: { command: 'mkdir -p docs/v2; echo 1 > docs/v2/page; rm -rf docs/latest; ' +
          'if [ $(cat src) = link ]; then ln -s v2 docs/latest; else cp -r docs/v2 docs/latest; fi' },
        inputs: { files: ['src'] }, outputs: { files: ['docs/**'] }, cache: true,
      }, read: { dependsOn: ['build'], exec: { command: 'true' },
        inputs: { files: [] }, outputs: { files: [] }, cache: true } } }`,
    })
    const git = gitIn(f.root)
    const shape = async (src: string) => {
      await writeFile(path.join(dir, 'src'), src)
      const { ok } = await run({ cwd: f.root, tasks: ['read'], log: silentLogger(f) })
      return [ok, lstatSync(path.join(dir, 'docs/latest')).isSymbolicLink()]
    }
    expect(await shape('folder')).toEqual([true, false])
    git('add', '-A')
    git('commit', '-q', '-m', 'docs')
    for (const src of ['link', 'folder', 'link', 'folder'])
      expect([src, ...(await shape(src))]).toEqual([src, true, src === 'link'])
    expect(f.log.join('\n')).not.toContain('which its key no longer describes')
  },
  TIMEOUT,
)

// `dist` is committed, as a GitHub Action's is. A hit wrote the entry's files
// through a committed `dist/icons -> ../src/icons`, over the sources, and
// failed (EEXIST) every time over a committed file.
for (const [kind, make] of [
  ['link into the sources', 'ln -s ../src/icons dist/icons'],
  ['file', 'echo f > dist/icons'],
] as const)
  it(
    `a hit puts a folder in place of a committed ${kind}`,
    async () => {
      const build = (icons: string) => `mkdir -p dist && rm -rf dist/icons && ${icons}`
      const dir = await addProject(f.root, 'app', {
        files: { 'src/icons/a.svg': 'source', 'src/make.sh': build(make) },
        config: `export default { tasks: { build: {
          exec: { command: 'sh src/make.sh' },
          inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
        } } }`,
      })
      const status = async () =>
        (await run({ cwd: f.root, tasks: ['build'], log: silentLogger(f) })).outcomes[0]?.status
      const git = gitIn(f.root)
      expect(await status()).toBe('success')
      git('add', '-A')
      git('add', '-f', relPosix(f.root, path.join(dir, 'dist')))
      git('commit', '-q', '-m', 'built')
      const folder = build('mkdir dist/icons && printf small > dist/icons/a.svg')
      await writeFile(path.join(dir, 'src/make.sh'), folder)
      expect(await status()).toBe('success')
      await rm(path.join(dir, 'dist'), { recursive: true })
      git('checkout', '-q', '--', relPosix(f.root, path.join(dir, 'dist')))
      expect(lstatSync(path.join(dir, 'dist/icons')).isDirectory()).toBe(false)
      expect(await status()).toBe('cache-hit')
      expect(await Bun.file(path.join(dir, 'src/icons/a.svg')).text()).toBe('source')
      expect(lstatSync(path.join(dir, 'dist/icons')).isDirectory()).toBe(true)
      expect(await Bun.file(path.join(dir, 'dist/icons/a.svg')).text()).toBe('small')
    },
    TIMEOUT,
  )

it('a restore that fails puts back the committed link it was replacing', async () => {
  const project = path.join(f.root, 'p')
  const icons = path.join(project, 'dist/icons')
  await mkdir(icons, { recursive: true })
  const out = path.join(icons, 'a.svg')
  // Past what the index holds inline: the artifact is a folder that can lose a file.
  await writeFile(out, crypto.getRandomValues(new Uint8Array(60_000)))
  const store = path.join(f.root, 'store')
  const cache = new Cache(store)
  const hash = 'a'.repeat(16)
  try {
    await cache.save({
      hash,
      projectDir: project,
      outputFiles: [out],
      entry: { taskId: 'p#build', command: 'build', durationMs: 1, stdout: '' },
    })
    await rm(path.join(store, `${hash}.tree`, 'dist/icons/a.svg'))
    await rm(icons, { recursive: true })
    symlinkSync('../src', icons)
    await expect(
      cache.restoreOutputs(hash, project, f.root, { files: ['dist/**'], workspaceFiles: [] }),
    ).rejects.toThrow('missing from its stored tree')
    expect(readdirSync(path.join(project, 'dist'))).toEqual(['icons'])
    expect(lstatSync(icons).isSymbolicLink()).toBe(true)
  } finally {
    cache.close()
  }
})
