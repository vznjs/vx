// The outputs of a keeper (`outputs.clean: false`) that starts clean because a page of it holds
// a later task's work. A tool whose record lies outside its declared outputs (`tsc`'s
// `.tsbuildinfo` beside `dist`) takes its pages for done and writes none of them again: `dist`
// stayed empty. So they are copied aside, and those it leaves out go back.

import { readFileSync, type Stats } from 'node:fs'
import path from 'node:path'
import { lstatOrAbsent } from '../util/index.js'
import { FoundOutputs } from './found-outputs.js'

/** Not there, and no file or link in the place of a folder it lay in. */
function gone(file: string): boolean {
  if (lstatOrAbsent(file) !== undefined) return false
  let at = path.dirname(file)
  let st = lstatOrAbsent(at)
  for (; st === undefined; st = lstatOrAbsent(at)) at = path.dirname(at)
  return st.isDirectory()
}

export class SetAside {
  private readonly copies: FoundOutputs
  private readonly was = new Map<string, Stats>()

  constructor(workspaceRoot: string, files: readonly string[]) {
    this.copies = new FoundOutputs(workspaceRoot)
    for (const f of files) {
      const st = lstatOrAbsent(f)
      if (st !== undefined && !st.isDirectory()) this.was.set(f, st)
    }
    try {
      this.copies.keep(this.was.keys())
    } catch {
      // No room, or a page it may not read: cleaned as ever.
      this.was.clear()
      this.copies.drop()
    }
  }

  /**
   * After the command: lays back what it did not write again, each with its stat of before. None
   * where it made more pages anew that had not changed: it builds all, and the rest went with
   * their sources.
   */
  bringBack(): ReadonlyMap<string, Stats> {
    const left = [...this.was].filter(([f]) => gone(f))
    if (left.length > 0 && this.madeAgain(left.length) <= left.length)
      this.copies.layAgain(left.map(([f]) => f))
    else left.length = 0
    this.copies.drop()
    return new Map(left)
  }

  /** How many pages lie there as before, but for what later tasks put around them; counted past `enough` no further. */
  private madeAgain(enough: number): number {
    let same = 0
    for (const f of this.was.keys()) {
      const copy = lstatOrAbsent(f)?.isFile() === true ? this.copies.copyOf(f) : undefined
      if (copy === undefined) continue
      const now = readFileSync(f)
      if (now.length > 0 && readFileSync(copy).includes(now) && ++same > enough) break
    }
    return same
  }
}

const handed = new WeakMap<object, Set<string>>()

/** Pages put back for a later step of `run` whose own part changed: they hold its old work. */
export function handBack(run: object, files: Iterable<string>): void {
  const all = handed.get(run) ?? new Set()
  for (const f of files) all.add(f)
  handed.set(run, all)
}

export function handedBack(run: object, file: string): boolean {
  return handed.get(run)?.has(file) === true
}
