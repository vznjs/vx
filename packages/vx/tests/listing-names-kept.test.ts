// Each uncached build may write in its own folder, and each time the root's
// list of files was copied: what follows from its names (its folders) was
// worked out and kept per copy, a gigabyte at 1,600 packages.

import { expect, it } from 'bun:test'
import { GitFilesCache, sameNames, underHeads } from '../src/cache/git-inputs.js'

it('a listing taken again after a task wrote keeps what its names say', () => {
  const git = new GitFilesCache()
  git.setWorkspaceRoot('/w')
  const first = ['a/x', 'b/x', 'b/new', 'tsconfig.json']
  git.set('/w', first)
  underHeads(first, ['a'])
  git.invalidateWorkspacePartition('/w/a')
  const second = git.get('/w')!
  git.invalidateWorkspacePartition('/w/b')
  const third = git.get('/w')!
  // A list of its own each time: the bytes behind it may differ.
  expect(new Set([first, second, third]).size).toBe(3)
  expect([...third].sort()).toEqual([...first].sort())
  expect(sameNames(third)).toBe(sameNames(second))
})
