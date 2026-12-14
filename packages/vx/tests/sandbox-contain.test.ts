// A sandboxed task's outputs must lie in its write grants (M 2026-12-13):
// `outputsOutsideWrites` names the ones no grant covers, before the run.
import { describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { inputFolders, outputsOutsideWrites } from '../src/sandbox/index.js'

const project = '/w/p'
const named = (write: string[], files: string[], workspaceFiles: string[] = []) =>
  outputsOutsideWrites(
    write,
    [
      { base: project, globs: files },
      { base: '/w', globs: workspaceFiles },
    ],
    project,
  )
const outside = (write: string[], files: string[], workspaceFiles: string[] = []): string[] =>
  named(write, files, workspaceFiles).map((o) => o.shown)

describe('outputsOutsideWrites', () => {
  it('a folder grant covers every output under it', () => {
    expect(outside(['dist/'], ['dist/**', 'dist/*.js', 'dist/a/b.js', 'dist'])).toEqual([])
    expect(outside(['dist'], ['dist/**/*.d.ts'])).toEqual([])
    expect(outside(['.'], ['**/*.js', 'out.txt'])).toEqual([])
  })

  it('names an output no grant covers, as declared', () => {
    expect(outside(['other/'], ['dist/**', '!dist/cache/**'])).toEqual(['dist/**'])
    expect(outside([], ['o.txt'])).toEqual(['o.txt'])
    expect(outside(['dist/'], ['distro/a.js'])).toEqual(['distro/a.js'])
  })

  it('a glob grant covers a literal it matches, and a glob under its literal head', () => {
    expect(outside(['*.tsbuildinfo'], ['*.tsbuildinfo', 'tsconfig.tsbuildinfo'])).toEqual([])
    expect(outside(['gen/**'], ['gen/*.js', 'gen/a/b.ts'])).toEqual([])
    expect(outside(['dist/**/*.js'], ['dist/a/*.js'])).toEqual([])
    expect(outside(['dist/*'], ['dist/*.js'])).toEqual([])
    expect(outside(['gen/*.js'], ['dist/*.js'])).toEqual(['dist/*.js'])
  })

  it('a brace output needs every alternative covered', () => {
    expect(outside(['a/', 'b/'], ['{a,b}/**'])).toEqual([])
    expect(outside(['a/'], ['{a,b}/**'])).toEqual(['{a,b}/**'])
  })

  it('a workspace output is judged from the root', () => {
    expect(outside(['../gen/'], [], ['gen/**'])).toEqual([])
    expect(outside(['gen/'], [], ['gen/**'])).toEqual(['../gen/**'])
  })

  it('suggests the folder of each output, or the output where it has none', () => {
    expect(named([], ['dist/**', 'o.txt', '*.tsbuildinfo'], ['gen/*.ts'])).toEqual([
      { shown: 'dist/**', grant: 'dist/' },
      { shown: 'o.txt', grant: 'o.txt' },
      { shown: '*.tsbuildinfo', grant: '*.tsbuildinfo' },
      { shown: '../gen/*.ts', grant: '../gen/' },
    ])
  })
})

// A root task keying two packages' sources (`packages/a/src/**`) outside
// its read grants was told to grant each of 31 files; the next new file
// refused the run again. The folder a glob names whole is the grant.
describe('inputFolders', () => {
  const folders = (unseen: string[], files: string[], workspaceFiles: string[] = []) =>
    Object.fromEntries(
      inputFolders(unseen, [
        { base: project, globs: files },
        { base: '/w', globs: workspaceFiles },
      ]),
    )

  it('names the folder a glob takes whole, with its refused files', () => {
    expect(folders(['/w/p/src/a.ts', '/w/p/src/b/c.ts'], ['src/**'])).toEqual({
      '/w/p/src': ['/w/p/src/a.ts', '/w/p/src/b/c.ts'],
    })
    expect(folders(['/w/x/src/a.ts'], [], ['x/src/**/*'])).toEqual({
      '/w/x/src': ['/w/x/src/a.ts'],
    })
    // A segment wildcard names each folder it matches (a root vitest over
    // `packages/*/src/**`).
    expect(
      folders(['/w/a/src/x.ts', '/w/b/src/y/z.ts', '/w/b/src/w.ts'], [], ['*/src/**']),
    ).toEqual({
      '/w/a/src': ['/w/a/src/x.ts'],
      '/w/b/src': ['/w/b/src/y/z.ts', '/w/b/src/w.ts'],
    })
    // The shallowest of two.
    expect(folders(['/w/p/src/b/c.ts'], ['src/b/**', 'src/**'])).toEqual({
      '/w/p/src': ['/w/p/src/b/c.ts'],
    })
  })

  it('CONTROL: a file, a narrower glob, or a negation inside keeps the files; a wildcard head folds', () => {
    expect(folders(['/w/p/package.json'], ['package.json', 'src/**'])).toEqual({})
    expect(folders(['/w/p/src/a.ts'], ['src/**/*.ts'])).toEqual({})
    expect(folders(['/w/p/src/a.ts'], ['src/**', '!src/gen/**'])).toEqual({})
    expect(folders(['/w/p/src/a.ts'], ['s*/**'])).toEqual({ '/w/p/src': ['/w/p/src/a.ts'] })
    // A credential file in it: the folder is no grant to suggest.
    expect(folders(['/w/p/src/a.ts', '/w/p/src/.env'], ['src/**'])).toEqual({})
    expect(folders(['/w/p/a.ts'], ['./**'])).toEqual({})
    expect(folders(['/w/a/src/x.ts'], [], ['*/src/**', '!a/src/gen/**'])).toEqual({})
    expect(folders(['/w/a/src/x.ts'], [], ['**/src/**'])).toEqual({})
  })

  // `inputs.files: ['**']` refused every file, one grant each: the next
  // new file refused the run again. The project's own `**` names it whole.
  it("the project's own `**` names the project; a workspace `**` or a negation does not", () => {
    const own = (files: string[], workspaceFiles: string[] = []) =>
      Object.fromEntries(
        inputFolders(
          ['/w/p/a.ts', '/w/p/src/b.ts'],
          [
            { base: project, globs: files },
            { base: '/w', globs: workspaceFiles },
          ],
          project,
        ),
      )
    for (const g of ['**', '**/*', './**'])
      expect(own([g])).toEqual({ '/w/p': ['/w/p/a.ts', '/w/p/src/b.ts'] })
    expect(own([], ['**'])).toEqual({})
    expect(own(['**', '!dist/**'])).toEqual({})
  })

  it('CONTROL: nor is a folder an ignored `.env` lies in, read from the disk', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'vx-folders-'))
    try {
      mkdirSync(path.join(dir, 'src', 'cfg'), { recursive: true })
      writeFileSync(path.join(dir, 'src', 'a.ts'), '')
      const of = () =>
        Object.keys(
          Object.fromEntries(
            inputFolders([path.join(dir, 'src', 'a.ts')], [{ base: dir, globs: ['src/**'] }]),
          ),
        )
      expect(of()).toEqual([path.join(dir, 'src')])
      writeFileSync(path.join(dir, 'src', 'cfg', '.env.local'), 'K=v\n')
      expect(of()).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
