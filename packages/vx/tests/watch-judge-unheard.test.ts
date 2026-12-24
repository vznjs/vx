// What a watcher says late or not at all: a poll hears a save up to one
// interval after it, and macOS reports a folder moved in whole as one event on
// the folder, none on its files.

import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { gitFiles } from '../src/cli/watch-filter.js'
import { gitIn } from './helpers/workspace.js'
import { afterEach, beforeEach, expect, it, spyOn } from 'bun:test'
import { ChangeJudge } from '../src/cli/watch-judge.js'
import { fsClockNow } from '../src/memo/index.js'
import { commandWindows } from '../src/orchestrator/index.js'

let root = ''
beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'vx-judge-unheard-')))
  expect(Bun.spawnSync(['git', 'init', '-q'], { cwd: root }).exitCode).toBe(0)
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const judgeOf = (listed: readonly string[]): ChangeJudge =>
  new ChangeJudge({
    workspaceRoot: root,
    armedAt: fsClockNow(root),
    held: () => false,
    uncached: () => new Set(),
    existedAtArm: new Set(listed),
  })

it('an edit written before the cycle, heard in it and put back is a change', async () => {
  const [a, b] = [path.join(root, 'a.txt'), path.join(root, 'b.txt')]
  await writeFile(a, 'v0')
  await writeFile(b, '1')
  const judge = judgeOf([a, b])
  judge.seed(a)
  judge.seed(b)
  await writeFile(b, '2')
  await writeFile(a, 'v1')
  await Bun.sleep(50)
  judge.pending.set(b, 'b.txt')
  expect(judge.judge()).toBe('b.txt')
  // The run reads `v1`; its event comes now.
  judge.pending.set(a, 'a.txt')
  judge.sawEvent(a)
  await writeFile(a, 'v0')
  expect(judge.judge()).toBe('a.txt')
})

it('a new file deleted while its cycle runs and put back is a change; a write probe is none', async () => {
  const [n, probe] = [path.join(root, 'n.txt'), path.join(root, '4913')]
  const judge = judgeOf([])
  await writeFile(n, 'new')
  judge.pending.set(n, 'n.txt')
  expect(judge.judge()).toBe('n.txt')
  // The run reads the tree without it, as `git stash -u` leaves it.
  await rm(n)
  for (const abs of [n, probe]) {
    judge.pending.set(abs, path.basename(abs))
    judge.sawEvent(abs)
  }
  await writeFile(n, 'new')
  expect(judge.judge()).toBe('n.txt')
  expect(judge.changed).toEqual([n])
})

it('a file one command deletes and a later one writes again is no change, its deletion heard between', async () => {
  const [edit, made] = [path.join(root, 'src.txt'), path.join(root, 'gen.txt')]
  await writeFile(edit, '1')
  await writeFile(made, 'same')
  const judge = judgeOf([edit, made])
  judge.seed(edit)
  judge.seed(made)
  await writeFile(edit, '2')
  judge.pending.set(edit, 'src.txt')
  expect(judge.judge()).toBe('src.txt')
  const windows = commandWindows()
  judge.cycle = { from: fsClockNow(root), to: Infinity, windows }
  const cleaned = windows.open('clean', root, 'project')
  await rm(made)
  cleaned()
  // Past the span a command's last write is stamped in.
  await Bun.sleep(100)
  judge.pending.set(made, 'gen.txt')
  judge.sawEvent(made)
  const written = windows.open('gen', root, 'project')
  await writeFile(made, 'same')
  judge.sawEvent(made)
  written()
  expect(judge.judge()).toBeUndefined()
})

it('a file deleted from a folder that came in whole is a change; a write probe is none', async () => {
  const src = path.join(root, 'src')
  await mkdir(src)
  await writeFile(path.join(src, 'old.txt'), 'x')
  const judge = judgeOf([src, path.join(src, 'old.txt')])
  const moved = path.join(src, 'moved')
  await mkdir(moved)
  await writeFile(path.join(moved, 'x.txt'), 'x')
  judge.pending.set(moved, 'src/moved')
  expect(judge.judge()).toBe('src/moved')
  await rm(path.join(moved, 'x.txt'))
  judge.pending.set(path.join(moved, 'x.txt'), 'src/moved/x.txt')
  expect(judge.judge()).toBe('src/moved/x.txt')
  // CONTROL: vim's, in a folder there from the start.
  judge.pending.set(path.join(src, '4913'), 'src/4913')
  expect(judge.judge()).toBeUndefined()
})

it('a save that gives a file the text it had before its folder was moved away and back is a change', async () => {
  const [dir, away] = [path.join(root, 'app'), path.join(root, 'away')]
  const file = path.join(dir, 'a.txt')
  await mkdir(dir)
  await writeFile(file, '1')
  const judge = judgeOf([dir, file])
  for (const p of [dir, file]) judge.seed(p)
  const heard = (abs: string): string | undefined => {
    judge.pending.set(abs, path.relative(root, abs))
    return judge.judge()
  }
  await writeFile(file, '2')
  expect(heard(file)).toBe('app/a.txt')
  // `git stash` after `git mv`: the folder's own events alone are told.
  await rename(dir, away)
  expect(heard(dir)).toBe('app')
  await mkdir(dir)
  await writeFile(file, '1')
  expect(heard(dir)).toBe('app')
  await writeFile(file, '2')
  expect(heard(file)).toBe('app/a.txt')
  // CONTROL: heard again with nothing written.
  expect(heard(file)).toBeUndefined()
})

it('a folder put in place of another during the run, heard as the folder alone, runs again once the run names a file in it', async () => {
  const [edit, dir, next] = ['src.txt', 'lib', 'next'].map((n) => path.join(root, n)) as [
    string,
    string,
    string,
  ]
  const file = path.join(dir, 'a.txt')
  await writeFile(edit, '1')
  await mkdir(dir)
  await writeFile(file, 'old')
  await mkdir(next)
  await writeFile(path.join(next, 'a.txt'), 'new')
  const judge = judgeOf([edit, file])
  for (const p of [edit, dir, file]) judge.seed(p)
  await writeFile(edit, '2')
  judge.pending.set(edit, 'src.txt')
  expect(judge.judge()).toBe('src.txt')
  const windows = commandWindows()
  judge.cycle = { from: fsClockNow(root), to: Infinity, windows }
  const built = windows.open('build', root, 'project')
  await rename(dir, path.join(root, 'old'))
  await rename(next, dir)
  judge.pending.set(dir, 'lib')
  judge.sawEvent(dir)
  built()
  judge.drifted([file])
  expect(judge.judge()).toBe('lib')
  expect(judge.judge()).toBeUndefined()
})

/** A cycle whose command writes the committed page, `back` putting the old one there again; what the next judgements find. */
async function pageCycles(
  back: 'during' | 'after',
  byGit: boolean | 'locked',
  cycles = 1,
  edited = false,
) {
  const page = path.join(root, 'page.html')
  await writeFile(page, 'old')
  const git = gitIn(root)
  git('config', 'user.email', 'a@b.c')
  git('config', 'user.name', 'a')
  git('add', '-A')
  git('commit', '-qm', 'page')
  const atArm = gitFiles(root)!
  const judge = new ChangeJudge({
    workspaceRoot: root,
    armedAt: fsClockNow(root),
    held: () => false,
    uncached: () => new Set(),
    existedAtArm: atArm.listed,
    trackedAtArm: atArm.tracked,
    declaredOutput: (p) => p === page,
  })
  judge.seed(page)
  const found: (string | undefined)[] = []
  judge.begin(fsClockNow(root))
  for (let i = 0; i < cycles; i++) {
    const cycle = judge.cycle!
    // A write's time runs up to a tick behind the clock that dates the cycle.
    await Bun.sleep(20)
    const close = cycle.windows.open('build', root, 'project')
    const heard = (): void => {
      judge.pending.set(page, 'page.html')
      judge.sawEvent(page)
    }
    const old = async (): Promise<void> => {
      if (byGit === true) git('checkout', '--', 'page.html')
      else await writeFile(page, 'old')
      if (byGit === 'locked') await writeFile(path.join(root, '.git/index.lock'), '')
      heard()
    }
    await writeFile(page, `new ${i}`)
    heard()
    if (back === 'during') await old()
    close()
    cycle.to = Date.now() + 1
    if (back === 'after') {
      await Bun.sleep(100)
      await old()
    }
    if (edited) {
      const src = path.join(root, 'src.txt')
      await writeFile(src, `${i}`)
      judge.pending.set(src, 'src.txt')
    }
    found.push(judge.judge())
    // No change: the loop is idle, and the next save starts a cycle.
    if (found.at(-1) === undefined) judge.begin(fsClockNow(root))
  }
  return found
}

for (const back of ['during', 'after'] as const) {
  it(`a committed output git takes back ${back} the run is a change`, async () => {
    expect(await pageCycles(back, true)).toEqual(['page.html'])
  })

  it(`the same page written again ${back} the run, git untouched, is none`, async () => {
    expect(await pageCycles(back, false)).toEqual([undefined])
  })
}

it('a committed output taken back by a git command still at work is a change', async () => {
  expect(await pageCycles('after', 'locked')).toEqual(['page.html'])
})

it('an output taken back every cycle starts one more, not a loop', async () => {
  expect(await pageCycles('during', true, 3)).toEqual(['page.html', undefined, 'page.html'])
})

it('an edit judged with the output lets git take it back again', async () => {
  expect(await pageCycles('during', true, 3, true)).toEqual(Array(3).fill('page.html (+1 more)'))
})

// Counted a page, two that took turns started a cycle for ever: a `git status`
// beside a build that empties its committed folder first.
it('two outputs taken back in turns start one more cycle, not a loop', async () => {
  const pages = ['a.html', 'b.html'].map((f) => path.join(root, f))
  for (const p of pages) await writeFile(p, 'old')
  const git = gitIn(root)
  git('config', 'user.email', 'a@b.c')
  git('config', 'user.name', 'a')
  git('add', '-A')
  git('commit', '-qm', 'pages')
  const atArm = gitFiles(root)!
  const judge = new ChangeJudge({
    workspaceRoot: root,
    armedAt: fsClockNow(root),
    held: () => false,
    uncached: () => new Set(),
    existedAtArm: atArm.listed,
    trackedAtArm: atArm.tracked,
    declaredOutput: (p) => pages.includes(p),
  })
  for (const p of pages) judge.seed(p)
  const found: (string | undefined)[] = []
  judge.begin(fsClockNow(root))
  for (let i = 0; i < 2; i++) {
    const page = pages[i % 2]!
    const cycle = judge.cycle!
    await Bun.sleep(20)
    const close = cycle.windows.open('build', root, 'project')
    for (const write of [() => writeFile(page, `new ${i}`), () => git('checkout', '--', '.')]) {
      await write()
      judge.pending.set(page, path.basename(page))
      judge.sawEvent(page)
    }
    close()
    cycle.to = Date.now() + 1
    found.push(judge.judge())
  }
  expect(found).toEqual(['a.html', undefined])
})

// A generator an uncached build reads from empties its folder every run. Two
// pages saved a cycle apart took turns: each was forgotten as the other ran.
it('inputs a run rewrites a cycle apart end the chain together', async () => {
  const [a, b] = [path.join(root, 'a.txt'), path.join(root, 'b.txt')]
  await writeFile(a, 'a')
  await writeFile(b, 'b')
  const judge = judgeOf([a, b])
  judge.seed(a)
  judge.seed(b)
  const cycle = (moved: string[]): string | undefined => {
    judge.drifted(moved)
    for (const p of moved) judge.pending.set(p, path.basename(p))
    return judge.judge()
  }
  expect([cycle([a]), cycle([a, b]), cycle([a, b])]).toEqual(['a.txt', 'b.txt', undefined])
  // The chain has ended: a run that moves one again starts another.
  expect(cycle([a])).toBe('a.txt')
})

// A person tries a line and undoes it while a build runs, then once more in the
// next: taken for the task's own rewrite, the output of the second try stood.
// One heard half-written and a task's output still come to rest after the
// second run, a tool or a server that takes its time after the fourth.
it.each([
  ['a person', false, false, 250, 4],
  ['a person, after a first run that failed,', false, false, 250, 4],
  ['a tool', false, false, 0, 2],
  ['a person, in a new file beside a server,', true, false, 250, 4],
  ['a server', true, false, 0, 2],
  ['a generator', false, true, 250, 2],
])(
  'an input %s moves and puts back in every run ends the chain',
  async (who, held, output, stands, runs) => {
    const a = path.join(root, 'a.txt')
    await writeFile(a, 'two')
    const judge = new ChangeJudge({
      workspaceRoot: root,
      armedAt: fsClockNow(root),
      held: () => held,
      uncached: () => new Set(),
      existedAtArm: new Set([a]),
      trackedAtArm: new Set(),
      input: () => true,
      declaredOutput: () => output,
    })
    judge.seed(a)
    // That run's marks take a save that stands for one put back.
    if (who.includes('first run')) judge.putBack(a)
    let ran = 0
    do {
      ran++
      const windows = commandWindows()
      judge.cycle = { from: fsClockNow(root), to: Infinity, windows }
      await Bun.sleep(20)
      const close = windows.open('build', root, 'project')
      for (const text of ['try', 'two']) {
        await writeFile(a, text)
        judge.pending.set(a, 'a.txt')
        judge.sawEvent(a)
        if (text === 'try') await Bun.sleep(stands)
      }
      close()
      judge.drifted([])
    } while (judge.judge() !== undefined && ran < 9)
    expect(ran).toBe(runs)
  },
)

// A folder of generated files deleted in each of 200 packages: 210 calls of git, no save heard meanwhile.
it('asks git once an index what it tracks, not once a deleted output', async () => {
  const git = gitIn(root)
  git('config', 'user.email', 'a@b.c')
  git('config', 'user.name', 'a')
  await mkdir(path.join(root, 'dist'))
  await writeFile(path.join(root, 'dist/page'), '1')
  const judge = new ChangeJudge({
    workspaceRoot: root,
    armedAt: fsClockNow(root),
    held: () => false,
    uncached: () => new Set(),
    existedAtArm: new Set(),
    trackedAtArm: new Set(),
    declaredOutput: () => true,
  })
  const waits = (rel: string): boolean => {
    judge.pending.clear()
    judge.pending.set(path.join(root, rel), rel)
    return judge.committedOutputWaits()
  }
  git('add', 'dist')
  git('commit', '-qm', 'page')
  expect(waits('gen/0')).toBe(false)
  const spawned = spyOn(Bun, 'spawnSync')
  try {
    for (let i = 1; i < 20; i++) expect(waits(`gen/${i}`)).toBe(false)
    // A folder that holds a tracked file too.
    expect([waits('dist/page'), waits('dist')]).toEqual([true, true])
    expect(spawned).toHaveBeenCalledTimes(0)
  } finally {
    spawned.mockRestore()
  }
  await mkdir(path.join(root, 'gen'))
  await writeFile(path.join(root, 'gen/1'), '1')
  git('add', 'gen')
  expect(waits('gen/1')).toBe(true)
})
