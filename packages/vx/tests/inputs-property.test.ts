// Seeded random trees against an oracle that shares nothing with the
// resolver: each glob in the menu carries a hand-written predicate, and the
// tree's visibility, boundary and file-kind facts come from how the fixture
// built it, not from git or Bun.Glob. Both routes into `resolveFiles` are
// driven, the run's populated partition and the per-project git spawn.

import {
  statSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, expect, it, setDefaultTimeout } from 'bun:test'
import { GitFilesCache, populateGitFilesCache } from '../src/cache/git-inputs.js'
import { resolveInputs } from '../src/cache/inputs.js'
import { relPosix } from '../src/util/index.js'
import { rng } from './helpers/rng.js'
import { git } from './helpers/workspace.js'

setDefaultTimeout(60_000)

// U+FFFF leads a name on purpose: the partition's upper bound once was
// `dir/` + U+FFFF, and such a file fell out of every project's inputs.
// APFS refuses the name (EILSEQ), so no such file exists there to lose;
// U+FFFD keeps the tree's shape on a file system that says so.
const HI = ((): string => {
  const probe = mkdtempSync(path.join(os.tmpdir(), 'vx-iprop-'))
  try {
    mkdirSync(path.join(probe, '\uffff'))
    return '\uffff'
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EILSEQ') throw e
    return '\ufffd'
  } finally {
    rmSync(probe, { recursive: true, force: true })
  }
})()
const DIRS = ['src', 'lib', '[id]', '.hidden', 'node_modules', 'ign', `${HI}d`]
const FILES = ['a.ts', '.env', 'b.md', '*.ts', 'x.log', '[id].ts', `${HI}.ts`, 'c d.ts']

const segs = (r: string): string[] => r.split('/')
const base = (r: string): string => segs(r).at(-1)!
const tree = (dir: string) => (r: string) => r === dir || r.startsWith(`${dir}/`)

// The third field is the paths an entry names outright (a literal, or a
// glob's fixed directory, each brace alternative on its own): with nothing
// under one git reports, what is on disk there is read anyway (owner,
// 2026-10-16).
const POSITIVE: Array<[string, (r: string) => boolean, string[]?]> = [
  ['**/*', () => true],
  ['./**/*.ts', (r) => r.endsWith('.ts')],
  ['src', tree('src'), ['src']],
  ['src/', tree('src'), ['src']],
  ['\\[id\\]/**', (r) => r.startsWith('[id]/'), ['[id]']],
  ['[il]d.ts', (r) => !r.includes('/') && (r === 'id.ts' || r === 'ld.ts')],
  ['**/.*', (r) => base(r).startsWith('.')],
  ['*.md', (r) => !r.includes('/') && r.endsWith('.md')],
  ['{src,lib}/**', (r) => r.startsWith('src/') || r.startsWith('lib/'), ['src', 'lib']],
  ['**/\\[id\\]/*', (r) => segs(r).at(-2) === '[id]'],
  [`${HI}d`, tree(`${HI}d`), [`${HI}d`]],
]
const NEGATIVE: Array<[string, (r: string) => boolean]> = [
  ['!**/*.md', (r) => r.endsWith('.md')],
  ['!lib', tree('lib')],
  ['!./src/.*', (r) => segs(r).length === 2 && r.startsWith('src/.')],
  [`!**/${HI}*`, (r) => base(r).startsWith(HI)],
]

interface Fixture {
  root: string
  pkg: string
  nested: string | undefined
  /**
   * Project-relative path → whether the enumeration lists it: tracked, or
   * untracked and neither ignored nor under a `node_modules` (an install).
   */
  entries: Map<string, boolean>
  /** The tracked links that lead nowhere: each may lead to a folder once a task made it. */
  nowhere: Set<string>
}

const roots: string[] = []
afterAll(async () => {
  for (const r of roots) await rm(r, { recursive: true, force: true })
})

/** Not a loop (`a.ts` linked to itself): no task makes that one a folder. */
function leadsNowhere(abs: string): boolean {
  try {
    return statSync(abs, { throwIfNoEntry: false }) === undefined
  } catch {
    return false
  }
}

async function build(rand: () => number): Promise<Fixture> {
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!
  const root = await mkdtemp(path.join(os.tmpdir(), 'vx-iprop-'))
  roots.push(root)
  git(root, 'init', '-q')
  writeFileSync(path.join(root, '.gitignore'), 'ign/\n*.log\n')
  const pkg = path.join(root, 'pkg')
  // Siblings whose names sort right next to `pkg/`: never this project's. A
  // sibling file under a name the project also has is how a leak shows, as
  // the probe that drops a phantom path finds the project's own file there.
  for (const sib of ['pkg-b', 'pkg.c', 'pkg0', `pkg${HI}`]) {
    mkdirSync(path.join(root, sib))
    writeFileSync(path.join(root, sib, 'package.json'), sib)
  }
  const nested = rand() < 0.5 ? path.join(pkg, 'sub') : undefined
  const entries = new Map<string, boolean>()
  const tracked: string[] = []
  const links: string[] = []
  const add = (rel: string, link: string | undefined): void => {
    const abs = path.join(pkg, rel)
    if (lstatSync(abs, { throwIfNoEntry: false }) !== undefined) return
    mkdirSync(path.dirname(abs), { recursive: true })
    if (link === undefined) writeFileSync(abs, rel)
    else symlinkSync(link, abs)
    const ignored = segs(rel).includes('ign') || rel.endsWith('.log')
    const installed = segs(rel).includes('node_modules')
    const track = rand() < 0.5
    if (track) tracked.push(rel)
    if (track && link !== undefined) links.push(rel)
    entries.set(rel, track || (!ignored && !installed))
  }
  add('package.json', undefined)
  const n = 6 + Math.floor(rand() * 14)
  for (let i = 0; i < n; i++) {
    const depth = Math.floor(rand() * 3)
    const dirs = Array.from({ length: depth }, () => pick(DIRS))
    if (rand() < 0.2) dirs.unshift('sub')
    // A directory name must not already be a file at that path.
    const rel = [...dirs, pick(FILES)].join('/')
    const clash = dirs.some((_, k) => entries.has(dirs.slice(0, k + 1).join('/')))
    if (clash) continue
    add(rel, rand() < 0.15 ? 'a.ts' : undefined)
  }
  if (rand() < 0.3) add('linkdir', 'src')
  if (nested !== undefined) {
    mkdirSync(nested, { recursive: true })
    writeFileSync(path.join(nested, 'package.json'), '{}')
    entries.set('sub/package.json', true)
  }
  // Files under `ign/` are tracked by force; their siblings stay ignored.
  // Literal: `*.ts` is a pathspec glob, and CI's git 2.55 force-added every
  // ignored `.ts` it matched (2.43 took the exact name alone).
  for (const rel of tracked) git(pkg, '--literal-pathspecs', 'add', '-f', '--', rel)
  const nowhere = new Set(links.filter((rel) => leadsNowhere(path.join(pkg, rel))))
  return { root, pkg, nested, entries, nowhere }
}

/** Paths a glob could reach below a linked directory, one per glob shape in the menu. */
const LINKED_SAMPLES = ['a.ts', '.env', 'b.md', '[id]/a.ts']

function oracle(
  fx: Fixture,
  pos: Array<(r: string) => boolean>,
  neg: Array<(r: string) => boolean>,
  named: readonly string[],
): string[] {
  const all = [...fx.entries]
  const hidden = named.filter((n) => !all.some(([r, visible]) => visible && tree(n)(r)))
  const out: string[] = []
  for (const [rel, visible] of fx.entries) {
    if (!visible && !hidden.some((n) => tree(n)(rel))) continue
    if (fx.nested !== undefined && rel.startsWith('sub/')) continue
    // Asked of what it may hold, as a link to a folder is.
    if (fx.nowhere.has(rel)) {
      const taken = [`${rel}/\0`, `${rel}/\0/\0`].every((f) => neg.some((p) => p(f)))
      const named = pos.some((p) => p(rel) || LINKED_SAMPLES.some((f) => p(`${rel}/${f}`)))
      if (named && !taken) out.push(rel)
      continue
    }
    if (neg.some((p) => p(rel))) continue
    // `linkdir` links to `src`: when that is a directory, an input once a
    // glob reaches below it (the task reads through it), not only when its
    // own name matches. Dangling, it is a name like any file's.
    const reached =
      rel === 'linkdir' &&
      all.some(([r]) => r.startsWith('src/')) &&
      LINKED_SAMPLES.some((f) => pos.some((p) => p(`${rel}/${f}`)))
    if (!pos.some((p) => p(rel)) && !reached) continue
    out.push(rel)
  }
  return out.sort()
}

for (let seed = 1; seed <= 24; seed++) {
  it(`seed ${seed}: the resolved inputs are exactly the oracle's`, async () => {
    const rand = rng(seed)
    const fx = await build(rand)
    const projectDirs = fx.nested === undefined ? [fx.pkg] : [fx.pkg, fx.nested]
    for (let k = 0; k < 6; k++) {
      const pos = POSITIVE.filter(() => rand() < 0.3)
      if (pos.length === 0) pos.push(POSITIVE[Math.floor(rand() * POSITIVE.length)]!)
      const neg = NEGATIVE.filter(() => rand() < 0.3)
      const files = [...pos, ...neg].map(([g]) => g)
      const want = oracle(
        fx,
        pos.map(([, p]) => p),
        neg.map(([, p]) => p),
        pos.flatMap(([, , n]) => n ?? []),
      )
      const populated = new GitFilesCache()
      await populateGitFilesCache(fx.root, projectDirs, populated)
      for (const gitFilesCache of [populated, undefined]) {
        const resolving = resolveInputs({
          projectDir: fx.pkg,
          workspaceRoot: fx.root,
          envSource: {},
          inputs: { files },
          ownOutputs: [],
          nestedProjectDirs: fx.nested === undefined ? [] : [fx.nested],
          ...(gitFilesCache !== undefined ? { gitFilesCache } : {}),
        })
        const route = `${JSON.stringify(files)} ${gitFilesCache ? 'populated' : 'spawned'}`
        const got = await resolving.then(
          (r) => r.files.map((f) => relPosix(fx.pkg, f)),
          (e: Error) => e.message,
        )
        expect({ route, got }).toEqual({ route, got: want })
      }
    }
  })
}
