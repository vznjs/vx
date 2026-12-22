// A disk that takes `Button` and `button` for one name keeps the first folder's
// spelling, so a restore into it renames the folder to the entry's.
import { expect, it } from 'bun:test'
import { foldCase, misspelt } from '../src/orchestrator/hit-restore.js'

it('renames a folder found under another spelling, the outer one first', () => {
  expect(
    misspelt(
      ['dist/button/sub/a.js', 'dist/card/x.js', 'dist/own/y.js'],
      ['dist/Button/Sub/a.js', 'dist/card/x.js'],
      foldCase,
    ),
  ).toEqual([
    ['dist/button', 'dist/Button'],
    ['dist/Button/sub', 'dist/Button/Sub'],
  ])
})

it('renames nothing the entry spells the same or holds both ways', () => {
  expect(misspelt(['dist/a/x'], ['dist/a/x'], foldCase)).toEqual([])
  expect(misspelt(['dist/a/x', 'dist/A/x'], ['dist/A/x', 'dist/a/x'], foldCase)).toEqual([])
})
