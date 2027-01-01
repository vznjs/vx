// Most notes on kept outputs are not there, and a run asks for many: it lists them once instead
// (restoring 160 small packages took half as long again as in v0.0.670).
import { mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { lastHollow, listNotes, noteHollow } from '../src/orchestrator/kept-notes.js'

let root = ''
beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'vx-notes-listed-'))
})
afterEach(() => rmSync(root, { recursive: true }))

const kept = (at: string): string => path.join(at, '.vx', 'cache')

it('asks the disk for no note that was not there as the run began', () => {
  const other = mkdtempSync(path.join(os.tmpdir(), 'vx-notes-other-'))
  noteHollow(other, [path.join(other, 'a')], [])
  const forget = listNotes(root)
  // A second run of this process joins the first.
  listNotes(root)()
  mkdirSync(path.dirname(kept(root)), { recursive: true })
  renameSync(kept(other), kept(root))
  // Not from the disk: the note is there.
  expect([...lastHollow(root)]).toEqual([])
  forget()
  expect([...lastHollow(root)]).toEqual([path.join(root, 'a')])
  rmSync(other, { recursive: true })
})

it('lists a folder that is not there yet as empty, and tells what is written into it', () => {
  const forget = listNotes(root)
  expect([...lastHollow(root)]).toEqual([])
  noteHollow(root, [path.join(root, 'a')], [])
  expect([...lastHollow(root)]).toEqual([path.join(root, 'a')])
  forget()
})
