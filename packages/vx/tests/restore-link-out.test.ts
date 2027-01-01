// A declared output directory that is now a symbolic link out of the
// project. The entry was saved while `dist` was a real directory; restoring
// it would write through the link, so the restore refuses — containment
// holds — but it refused as "internal error in app#build:
// ArchiveSecurityError: archive entry escapes destDir via a symlinked
// parent", on every run, since the link is no input and the key never moves
// (upstream survey, nx#37061). It is the user's tree, not the artifact, so
// it is a user error that names the link and where it leads. Replacing the
// link with a real directory is what nx#37061 reports as the bug: the link
// is the user's, and it stays.

import { existsSync, lstatSync } from 'node:fs'
import { mkdtemp, readFile, realpath, rm, symlink } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { addProject, gitIn, makeWorkspace } from './helpers/workspace.js'
import { BIN, vx } from './helpers/vx.js'

const TIMEOUT = 30_000

/** A run on the lock written before the link stood, which `vx lock` refuses. */
const rerun = (root: string) => vx(root, ['run', 'build', '--all'], { bin: BIN })

describe('restoring into an output directory that links out of the project', () => {
  let root: string
  let outside: string
  beforeEach(async () => {
    // Canonical roots: the message names real paths.
    root = await realpath(await makeWorkspace({ prefix: 'vx-link-out-' }))
    outside = await realpath(await mkdtemp(path.join(os.tmpdir(), 'vx-link-out-target-')))
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  })

  it(
    'is refused by name, the link kept and nothing written through it',
    async () => {
      const appDir = await addProject(root, 'app', {
        files: { 'src/x.txt': 'x', '.gitignore': 'dist\n' },
        config: `
          export default {
            tasks: {
              build: {
                exec: { command: 'mkdir -p dist && cat src/x.txt > dist/o.txt' },
                inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
              },
            },
          }
        `,
      })
      const git = gitIn(root)
      git('add', '-A')
      git('commit', '-q', '-m', 'init')
      expect((await vx(root, ['run', 'build', '--all'])).code).toBe(0)

      const dist = path.join(appDir, 'dist')
      await rm(dist, { recursive: true })
      await symlink(outside, dist)
      for (let i = 0; i < 2; i++) {
        const r = await rerun(root)
        expect(r.code).toBe(1)
        expect(r.text).not.toContain('internal error')
        expect(r.text).toContain(
          `[vx] app#build: ${dist} is a symbolic link to ${outside}: vx never clears, saves or ` +
            "restores a task's outputs through a link. Remove the link, or declare outputs that do " +
            'not lie behind it.',
        )
        expect(lstatSync(dist).isSymbolicLink()).toBe(true)
        expect(existsSync(path.join(outside, 'o.txt'))).toBe(false)
        // The hit's restore failed: the task failed, in no cache column
        // (neither a miss nor its layer's hit), and ran no command. (Its grid
        // row is pinned by `vx last` below: CI's static output draws no grid.)
        expect(r.text).toContain('└─ app#build ── (0ms) failed (cache restore failed)')
        expect(r.text).toMatch(/^ {2}tasks {5}1 failed · 1 total$/m)
        // A piped summary draws no meters, and no legend counts it: no cache row.
        expect(r.text).not.toMatch(/^ {2}cache /m)
        expect(r.text).not.toMatch(/miss|local 1|↓/)
        expect(r.text).not.toContain('$ mkdir')
      }
      // History says the same: a failure, no miss, no hit.
      const last = await vx(root, ['last'], { bin: BIN })
      expect(last.text).toMatch(/^ +failed  — .* app#build  cache restore failed$/m)
      expect(last.text).not.toMatch(/miss|executed/)
      // …and vx why names the restore, not a key never derived.
      const why = await vx(root, ['why', 'app#build'], { bin: BIN })
      expect(why.text).toContain('this task hit the cache and its restore failed')
    },
    TIMEOUT,
  )
})

// The same link with its target gone is refused too: no folder is made through it.

/** One task writing `entry`, cached with `outputs` (`dist/**` by default). */
function buildWriting(
  entry: string,
  gitignore: string,
  outputs = 'dist/**',
): Parameters<typeof addProject>[2] {
  return {
    files: { 'src/x.txt': 'x', '.gitignore': gitignore },
    config: `
      export default {
        tasks: {
          build: {
            exec: { command: 'mkdir -p ${path.dirname(entry)} && cat src/x.txt > ${entry}' },
            inputs: { files: ['src/**'] }, outputs: { files: ['${outputs}'] }, cache: true,
          },
        },
      }
    `,
  }
}

describe('a dangling link', () => {
  let root: string
  let outside: string
  beforeEach(async () => {
    // Canonical roots: the message names real paths.
    root = await realpath(await makeWorkspace({ prefix: 'vx-dangle-out-' }))
    outside = await realpath(await mkdtemp(path.join(os.tmpdir(), 'vx-dangle-out-target-')))
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  })

  // `named` is the link the refusal names; every shape leads to `gone`, in
  // `outside` or (`relative`) beside the project.
  const shapes: {
    name: string
    entry: string
    outputs?: string
    remove: string
    links: (gone: string) => [string, string][]
    named: string
    relative?: true
  }[] = [
    {
      name: 'at the output root',
      entry: 'dist/o.txt',
      remove: 'dist',
      links: (gone) => [['dist', gone]],
      named: 'dist',
    },
    {
      name: 'below the output root',
      entry: 'dist/sub/o.txt',
      outputs: 'dist/sub/o.txt',
      remove: 'dist/sub',
      links: (gone) => [['dist/sub', gone]],
      named: 'dist/sub',
    },
    {
      name: 'at the output root, above a deeper entry',
      entry: 'dist/sub/o.txt',
      remove: 'dist',
      links: (gone) => [['dist', gone]],
      named: 'dist',
    },
    {
      name: 'as the last hop of a chain',
      entry: 'dist/o.txt',
      remove: 'dist',
      links: (gone) => [
        ['hop', gone],
        ['dist', 'hop'],
      ],
      named: 'dist',
    },
    {
      name: 'relatively, up out of the project',
      entry: 'dist/o.txt',
      remove: 'dist',
      links: () => [['dist', '../gone']],
      named: 'dist',
      relative: true,
    },
    {
      name: 'inside the project',
      entry: 'dist/o.txt',
      remove: 'dist',
      links: () => [['dist', 'gone']],
      named: 'dist',
      relative: true,
    },
  ]

  for (const shape of shapes) {
    it(
      `${shape.name}: refused by name, nothing created through it`,
      async () => {
        const appDir = await addProject(
          root,
          'app',
          buildWriting(shape.entry, 'dist\nhop\n', shape.outputs),
        )
        expect((await vx(root, ['run', 'build', '--all'])).code).toBe(0)

        const gone = shape.relative
          ? path.join(path.dirname(appDir), 'gone')
          : path.join(outside, 'gone')
        await rm(path.join(appDir, shape.remove), { recursive: true })
        const links = shape.links(gone)
        for (const [at, to] of links) await symlink(to, path.join(appDir, at))
        const r = await rerun(root)
        expect(r.code).toBe(1)
        expect(r.text).not.toContain('internal error')
        expect(r.text).toContain(
          `[vx] app#build: ${path.join(appDir, shape.named)} is a symbolic link to `,
        )
        expect(r.text).toContain(
          "vx never clears, saves or restores a task's outputs through a link. " +
            (shape.name === 'inside the project' ? 'Declare "gone/**" instead' : 'Remove the link'),
        )
        for (const [at] of links)
          expect(lstatSync(path.join(appDir, at)).isSymbolicLink()).toBe(true)
        expect(existsSync(path.dirname(gone))).toBe(true)
        expect(existsSync(gone)).toBe(false)
      },
      TIMEOUT,
    )
  }

  // CONTROL, both ways: a link the output globs cover is an output like
  // any file — the clean unlinks it, never following it, and the restore
  // puts a real directory where it stood.
  it(
    'a link the output globs cover is unlinked by the clean, never written through',
    async () => {
      const appDir = await addProject(root, 'app', buildWriting('dist/sub/o.txt', 'dist\n'))
      expect((await vx(root, ['run', 'build', '--all'])).code).toBe(0)
      const sub = path.join(appDir, 'dist/sub')
      const gone = path.join(outside, 'gone')
      await rm(sub, { recursive: true })
      await symlink(gone, sub)
      expect(lstatSync(sub).isSymbolicLink()).toBe(true)
      const r = await rerun(root)
      expect(r.code).toBe(0)
      expect(lstatSync(sub).isDirectory()).toBe(true)
      expect(await readFile(path.join(sub, 'o.txt'), 'utf8')).toBe('x')
      expect(existsSync(outside)).toBe(true)
      expect(existsSync(gone)).toBe(false)
    },
    TIMEOUT,
  )

  it(
    'a cycle of links is refused by name',
    async () => {
      const appDir = await addProject(root, 'app', buildWriting('dist/o.txt', 'dist\n'))
      expect((await vx(root, ['run', 'build', '--all'])).code).toBe(0)
      const dist = path.join(appDir, 'dist')
      await rm(dist, { recursive: true })
      await symlink('dist', dist)
      const r = await rerun(root)
      expect(r.code).toBe(1)
      expect(r.text).toContain(
        `[vx] app#build: ${dist} is a symbolic link to dist: vx never clears, saves or restores`,
      )
    },
    TIMEOUT,
  )
})
