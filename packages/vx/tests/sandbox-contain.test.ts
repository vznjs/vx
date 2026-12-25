// A sandboxed task's outputs must lie in its write grants (M 2026-12-13):
// `outputsOutsideWrites` names the ones no grant covers, before the run.
import { describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { SandboxRuntime } from '../src/sandbox/index.js'
import { SANDBOX_SRC } from './helpers/core-index.js'

// The sandbox plugin's own functions: core's seam answers only once a
// workspace declaring the plugin loaded, which this file never does.
const { inputFolders, outputsOutsideWrites } = (await import(
  path.join(SANDBOX_SRC, 'grants.ts')
)) as Pick<SandboxRuntime, 'inputFolders' | 'outputsOutsideWrites'>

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

  it("a folder's slash is kept, and the project itself is never the root of the disk", () => {
    const grants = (files: string[]) => named(['x/'], [], files).map((o) => o.grant)
    expect(grants(['gen/', 'gen', 'p/', 'p'])).toEqual(['../gen/', '../gen', './', '.'])
  })

  it('the grant for outputs in braces is never half a pattern', () => {
    const grants = (write: string[], files: string[]) => named(write, files).map((o) => o.grant)
    expect(grants([], ['{dist/**,types/**}'])).toEqual(['dist/', 'types/'])
    expect(grants(['dist/'], ['{dist/**,types/**}'])).toEqual(['types/'])
    expect(grants([], ['out/{a/*.js,b.js}'])).toEqual(['out/a/', 'out/b.js'])
    expect(grants([], ['{dist,types}/**', 'gen/{1..400}.js'])).toEqual([
      '{dist,types}/',
      'gen/{1..400}.js',
    ])
    expect(named([], [], ['p/{dist/**,types/**}']).map((o) => o.grant)).toEqual(['dist/', 'types/'])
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
    expect(folders(['/w/p/a.ts'], ['./**'])).toEqual({})
    expect(folders(['/w/a/src/x.ts'], [], ['*/src/**', '!a/src/gen/**'])).toEqual({})
    expect(folders(['/w/a/src/x.ts'], [], ['**/src/**'])).toEqual({})
  })

  // vitejs/vite keys `src/**` with test-fixture projects nested in src,
  // each taken back as `vx lock` asks: 221 files, a grant each. A nested
  // project is walled from every grant, so its take-back hides nothing.
  it('folds over a negation that takes back a nested project whole', () => {
    const of = (files: string[]) =>
      Object.fromEntries(
        inputFolders(['/w/p/src/a.ts'], [{ base: project, globs: files }], project, [
          '/w/p/src/fx',
        ]),
      )
    expect(of(['src/**', '!src/fx/**'])).toEqual({ '/w/p/src': ['/w/p/src/a.ts'] })
    expect(of(['src/**', '!src/fx'])).toEqual({ '/w/p/src': ['/w/p/src/a.ts'] })
    // CONTROL: one that takes back other files still keeps them per file.
    expect(of(['src/**', '!src/fx/**', '!src/gen/**'])).toEqual({})
    expect(of(['src/**', '!src/fx/*.ts'])).toEqual({})
  })

  // Tiptap's root test keys `packages/**` less `packages/*/dist/**`: a grant
  // per file was a line of 69,000 characters, wrong again at the next file.
  it('a negation of a part of each project still names the projects', () => {
    const of = (files: string[]) => [
      ...inputFolders(
        ['/w/packages/a/src/x.ts', '/w/packages/b/y.ts', '/w/packages/z.md'],
        [{ base: '/w', globs: files }],
        '/w',
        ['/w/packages/a', '/w/packages/b'],
      ).keys(),
    ]
    expect(of(['packages/**', '!packages/*/dist/**'])).toEqual(['/w/packages/a', '/w/packages/b'])
    // CONTROL: a project taken back whole is no folder to name.
    expect(of(['packages/**', '!packages/b/**', '!packages/*/dist/**'])).toEqual(['/w/packages/a'])
  })

  // A root lint keying `packages/**` was told to grant `packages`: a grant
  // stops at each nested project's wall, so the line came back every run.
  it("names a nested project's own folder, not the folder above its wall", () => {
    const of = (nested: string[]) =>
      Object.fromEntries(
        inputFolders(
          ['/w/packages/a/x.ts', '/w/packages/b/src/y.ts', '/w/packages/z.ts'],
          [{ base: '/w', globs: ['packages/**'] }],
          '/w',
          nested,
        ),
      )
    expect(of(['/w/packages/a', '/w/packages/b'])).toEqual({
      '/w/packages/a': ['/w/packages/a/x.ts'],
      '/w/packages/b': ['/w/packages/b/src/y.ts'],
      '/w/packages': ['/w/packages/z.ts'],
    })
    // CONTROL: with no project there, the folder is one grant.
    expect(Object.keys(of([]))).toEqual(['/w/packages'])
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

  // Grants mean what they say (M 2026-12-11): a `.env` in a folder is no
  // reason to suggest each file instead of the folder.
  it('names the folder whatever files it holds, a `.env` too', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'vx-folders-'))
    try {
      mkdirSync(path.join(dir, 'src', 'cfg'), { recursive: true })
      writeFileSync(path.join(dir, 'src', 'cfg', '.env.local'), 'K=v\n')
      const a = path.join(dir, 'src', 'a.ts')
      const env = path.join(dir, 'src', '.env')
      expect(
        Object.fromEntries(inputFolders([a, env], [{ base: dir, globs: ['src/**'] }])),
      ).toEqual({ [path.join(dir, 'src')]: [a, env] })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
