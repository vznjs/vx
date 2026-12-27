// The outputs of a keeper (`outputs.clean: false`) that starts clean because a page of it holds
// a later task's work. A tool whose record lies outside its declared outputs (`tsc`'s
// `.tsbuildinfo` beside `dist`) takes its pages for done and writes none of them again: `dist`
// stayed empty. So they are copied aside, and those it leaves out go back.

import { readFileSync, type Stats } from 'node:fs'
import path from 'node:path'
import { lstatOrAbsent, statOrAbsent } from '../util/index.js'
import type { ExecuteArgs } from './execute-task.js'
import { FoundOutputs } from './found-outputs.js'
import { lastBack, noteBack } from './kept-notes.js'

/** Not there, and no file or link in the place of a folder it lay in. */
function gone(file: string): boolean {
  if (lstatOrAbsent(file) !== undefined) return false
  let at = path.dirname(file)
  let st = lstatOrAbsent(at)
  for (; st === undefined; st = lstatOrAbsent(at)) at = path.dirname(at)
  // A folder that is a link to one (`dist` on another disk) is one too.
  return st.isSymbolicLink() ? statOrAbsent(at)?.isDirectory() === true : st.isDirectory()
}

export class SetAside {
  private readonly copies: FoundOutputs
  private readonly was = new Map<string, Stats>()

  /**
   * `sourceGone`: an input was deleted since, so a page may have gone with it. `noneEdited`: no
   * other changed, so each page the command makes shows that it builds all.
   */
  constructor(
    workspaceRoot: string,
    files: readonly string[],
    private readonly sourceGone: boolean,
    private readonly noneEdited = false,
  ) {
    this.copies = new FoundOutputs(workspaceRoot)
    for (const f of files) {
      const st = lstatOrAbsent(f)
      if (st !== undefined && !st.isDirectory()) this.was.set(f, st)
    }
    for (const f of this.was.keys())
      try {
        this.copies.keep([f])
      } catch {
        // No room, or a page it may not read: cleaned as ever.
        this.was.delete(f)
      }
  }

  /**
   * After the command: lays back what it did not write again, each with its stat of before. None
   * where it made more pages anew that had not changed (as many, with a source gone): it builds
   * all, and the rest went with their sources.
   */
  bringBack(): ReadonlyMap<string, Stats> {
    const left = [...this.was].filter(([f]) => gone(f))
    const enough = this.sourceGone ? left.length - 1 : left.length
    if (left.length > 0 && this.madeAgain(enough) <= enough)
      this.copies.layAgain(left.map(([f]) => f))
    else left.length = 0
    this.copies.drop()
    return new Map(left)
  }

  /** Whether the command made any of them again. */
  madeAny(): boolean {
    return [...this.was.keys()].some((f) => lstatOrAbsent(f) !== undefined)
  }

  /** Lays nothing back. */
  drop(): void {
    this.copies.drop()
  }

  /** How many pages lie there as before, but for what later tasks put around them; counted past `enough` no further. */
  private madeAgain(enough: number): number {
    let same = 0
    for (const f of this.was.keys()) {
      const copy = lstatOrAbsent(f)?.isFile() === true ? this.copies.copyOf(f) : undefined
      if (copy === undefined) continue
      if (this.noneEdited) {
        if (++same > enough) break
        continue
      }
      const now = readFileSync(f)
      if (now.length > 0 && readFileSync(copy).includes(now) && ++same > enough) break
    }
    return same
  }
}

const handed = new WeakMap<object, Map<string, ReadonlySet<string>>>()

/** Pages put back for later steps of `run` whose own part changed, by page: they hold their old work. */
export function handBack(run: object, files: ReadonlyMap<string, ReadonlySet<string>>): void {
  handed.set(run, new Map([...(handed.get(run) ?? []), ...files]))
}

export function handedBack(run: object, file: string): boolean {
  return handed.get(run)?.has(file) === true
}

/** The ones of them put back for this step that it wrote again, or that its hit laid, are in doubt no more (`noteBack`). */
export function settleBack(args: ExecuteArgs, anew: (file: string) => boolean): void {
  const { run, node } = args
  const all = handed.get(run)
  if (all === undefined) return
  for (const id of node.addsToOutputsOf ?? []) {
    const up = run.laterWriters?.node(id)
    if (up === undefined) continue
    const at = { ...args, node: up }
    const back = lastBack(at)
    const still = back.filter((f) => all.get(f)?.has(node.id) !== true || !anew(f))
    if (still.length < back.length) noteBack(at, still)
  }
}
