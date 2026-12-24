// A restore leaves each output as it was or as the entry: a target that is a
// directory fails its rename, so it is refused before any rename lands.
import { mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { extractArtifactStream, packArtifact } from '../src/cache/archive.js'
import { summarized } from './helpers/parity.js'
import { streamOf } from './helpers/stream.js'
import { gitInitCommit, makeWorkspace } from './helpers/workspace.js'

let root: string
let proj: string
beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'vx-restore-dir-target-'))
  proj = path.join(root, 'p')
  mkdirSync(path.join(proj, 'dist'), { recursive: true })
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

it('a directory where the entry holds a file replaces no output before it fails', async () => {
  const src = path.join(root, 'src')
  mkdirSync(src)
  writeFileSync(path.join(src, 'a.txt'), 'new a')
  writeFileSync(path.join(src, 'z.txt'), 'new z')
  const tar = await packArtifact({
    key: 'k',
    stdout: '',
    outputs: new Map([
      ['outputs/dist/a.txt', path.join(src, 'a.txt')],
      ['outputs/dist/z.txt', path.join(src, 'z.txt')],
    ]),
  })
  writeFileSync(path.join(proj, 'dist', 'a.txt'), 'old a')
  mkdirSync(path.join(proj, 'dist', 'z.txt'))
  writeFileSync(path.join(proj, 'dist', 'z.txt', 'own'), 'by hand')
  const err = await extractArtifactStream(
    streamOf(tar),
    proj,
    root,
    undefined,
    undefined,
    root,
  ).catch((e: NodeJS.ErrnoException) => e.code)
  expect([err, readFileSync(path.join(proj, 'dist', 'a.txt'), 'utf8')]).toEqual(['EISDIR', 'old a'])
})

it.each([
  ['file', 'cp in dist/assets', (p: string) => readFileSync(p, 'utf8'), 'one'],
  ['link', 'ln -s ../in dist/assets', (p: string) => readlinkSync(p), '../in'],
])(
  'a step that puts a %s where the build left an empty folder comes back on a hit',
  async (_, put, read, want) => {
    rmSync(root, { recursive: true })
    root = await makeWorkspace({ prefix: 'vx-restore-dir-target-' })
    writeFileSync(path.join(root, 'in'), 'one')
    writeFileSync(
      path.join(root, 'vx.config.mjs'),
      `const task = (command, more) => ({ exec: { command }, inputs: { files: ['in'] }, cache: true, ...more })
       export default { name: 'r', tasks: {
         build: task('mkdir -p dist/assets && cp in dist/index', { outputs: { files: ['dist/**'] } }),
         pack: task('rm -rf dist/assets && ${put}', {
           dependsOn: ['build'], outputs: { files: ['dist/**'], clean: false },
         }),
       } }\n`,
    )
    writeFileSync(
      path.join(root, '.vx/workspace.mjs'),
      `export default { run: { rules: { exclusiveOutputs: false } } }\n`,
    )
    const run = async () => {
      const r = await summarized(root, ['pack'])
      return [r.code, read(path.join(root, 'dist/assets'))]
    }
    expect(await run()).toEqual([0, want])
    expect(await run()).toEqual([0, want])
    rmSync(path.join(root, 'dist'), { recursive: true })
    expect(await run()).toEqual([0, want])
  },
  60_000,
)

// No version of the committed file: taken for one a `git merge` removed since,
// the hit left the file out.
it('a committed page comes back on a hit where an empty folder took its place', async () => {
  rmSync(root, { recursive: true })
  root = await makeWorkspace({ prefix: 'vx-restore-dir-target-' })
  writeFileSync(path.join(root, 'in'), 'one')
  writeFileSync(
    path.join(root, 'vx.config.mjs'),
    `export default { name: 'r', tasks: { build: {
       exec: { command: 'mkdir -p dist && cp in dist/a && cp in dist/b' },
       inputs: { files: ['in'] }, outputs: { files: ['dist/**'] }, cache: true } } }\n`,
  )
  expect((await summarized(root, ['build'])).code).toBe(0)
  gitInitCommit(root)
  // The first is built, for what stands there, and the second a hit.
  for (const inside of ['by hand', undefined]) {
    rmSync(path.join(root, 'dist/a'))
    mkdirSync(path.join(root, 'dist/a'))
    if (inside !== undefined) writeFileSync(path.join(root, 'dist/a/x'), inside)
    expect((await summarized(root, ['build'])).code).toBe(0)
  }
  expect(readFileSync(path.join(root, 'dist/a'), 'utf8')).toBe('one')
})
