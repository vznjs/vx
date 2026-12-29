// Most notes on a shared folder are not there, and each step asks for a dozen: a run lists them
// once instead (restoring 160 small packages took half as long again as in v0.0.670).
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import {
  dropNote,
  hasNote,
  listNotes,
  noteOf,
  noteText,
  writeNote,
} from '../src/orchestrator/added-notes.js'

let root = ''
beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'vx-notes-listed-'))
})
afterEach(() => rmSync(root, { recursive: true }))

it('asks the disk for no note that was not there as the run began', () => {
  const [old, own, late] = ['old', 'own', 'late'].map((id) => noteOf(root, id)) as [
    string,
    string,
    string,
  ]
  writeNote(old, ['old'])
  const forget = listNotes(root)
  // A second run of this process joins the first.
  const forgetSecond = listNotes(root)
  forgetSecond()
  mkdirSync(path.dirname(late), { recursive: true })
  writeFileSync(late, 'late')
  writeNote(own, ['own'])
  // Not from the disk: `late` is there.
  expect(hasNote(late)).toBe(false)
  expect(() => noteText(late)).toThrow('no such note')
  expect([noteText(old), noteText(own)]).toEqual(['old', 'own'])
  dropNote(own)
  expect([hasNote(old), hasNote(own)]).toEqual([true, false])
  forget()
  expect(noteText(late)).toBe('late')
})

it('lists a folder that is not there yet as empty, and tells what is written into it', () => {
  const forget = listNotes(root)
  expect(hasNote(noteOf(root, 'own'))).toBe(false)
  writeNote(noteOf(root, 'own'), ['own'])
  expect(hasNote(noteOf(root, 'own'))).toBe(true)
  forget()
})
