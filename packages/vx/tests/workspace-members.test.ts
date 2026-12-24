import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { workspaceMembers } from '../src/workspace/index.js'

let root = ''
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'vx-members-'))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const DIRS = ['packages/a', 'packages/a/b', 'packages/old', 'deploy']
const named = (files: Record<string, string>): string[] => {
  for (const [f, text] of Object.entries(files)) writeFileSync(path.join(root, f), text)
  return DIRS.filter(workspaceMembers(root))
}

it('names what the workspaces of package.json list', () => {
  expect(named({ 'package.json': '{"workspaces":["./packages/*/","!packages/old"]}' })).toEqual([
    'packages/a',
  ])
})

it('names what { packages } lists', () => {
  expect(named({ 'package.json': '{"workspaces":{"packages":["packages/**"]}}' })).toEqual([
    'packages/a',
    'packages/a/b',
    'packages/old',
  ])
})

it('a glob over everything in a folder names the folder too', () => {
  expect(named({ 'package.json': '{"workspaces":["packages/*/**","!**/old/**"]}' })).toEqual([
    'packages/a',
    'packages/a/b',
  ])
})

it('goes by pnpm-workspace.yaml where it lists packages', () => {
  expect(
    named({
      'package.json': '{"workspaces":["deploy"]}',
      'pnpm-workspace.yaml': "packages:\n  - 'packages/a'\n",
    }),
  ).toEqual(['packages/a'])
  expect(named({ 'pnpm-workspace.yaml': 'catalog: {}\n' })).toEqual(['deploy'])
})

it('names nothing with no list, or one that does not parse', () => {
  expect(named({})).toEqual([])
  expect(named({ 'package.json': '{"name":"r"}' })).toEqual([])
  expect(named({ 'package.json': '{' })).toEqual([])
})
