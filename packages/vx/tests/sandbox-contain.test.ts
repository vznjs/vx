// A sandboxed task's outputs must lie in its write grants (M 2026-12-13):
// `outputsOutsideWrites` names the ones no grant covers, before the run.
import { describe, expect, it } from 'bun:test'
import { outputsOutsideWrites } from '../src/sandbox/index.js'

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
  named(write, files, workspaceFiles).map((o) => o.output)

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

  it('a glob grant covers the same glob, a literal it matches, or under its `/**` head', () => {
    expect(outside(['*.tsbuildinfo'], ['*.tsbuildinfo', 'tsconfig.tsbuildinfo'])).toEqual([])
    expect(outside(['gen/**'], ['gen/*.js', 'gen/a/b.ts'])).toEqual([])
    expect(outside(['*.tsbuildinfo'], ['**/*.tsbuildinfo'])).toEqual(['**/*.tsbuildinfo'])
  })

  it('a brace output needs every alternative covered', () => {
    expect(outside(['a/', 'b/'], ['{a,b}/**'])).toEqual([])
    expect(outside(['a/'], ['{a,b}/**'])).toEqual(['{a,b}/**'])
  })

  it('a workspace output is judged from the root', () => {
    expect(outside(['../gen/'], [], ['gen/**'])).toEqual([])
    expect(outside(['gen/'], [], ['gen/**'])).toEqual(['gen/**'])
  })

  it('suggests the folder of each output, or the output where it has none', () => {
    expect(named([], ['dist/**', 'o.txt', '*.tsbuildinfo'], ['gen/*.ts'])).toEqual([
      { output: 'dist/**', grant: 'dist/' },
      { output: 'o.txt', grant: 'o.txt' },
      { output: '*.tsbuildinfo', grant: '*.tsbuildinfo' },
      { output: 'gen/*.ts', grant: '../gen/' },
    ])
  })
})
