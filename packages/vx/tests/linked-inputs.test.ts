// An input that is a symlink keys the content behind it, as Nx reads a
// linked file where it points (2026-10-16: "Do like nx"). Its target
// string alone (git's mode-120000 blob) let an edit behind it replay the old
// output under a green run (Growth's symlink-input.sh): a file link and a
// directory link alike, inside or outside the project or the workspace.
// The target string stays in the key, so a retarget to equal bytes moves
// it; a dangling link keys its target string.

import * as fs from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { FILE_HASH_RACY_MS } from '../src/memo/index.js'
import { behindLink, readLinksOnce, setLinkBounds } from '../src/cache/index.js'
import { declaresInput } from '../src/cache/inputs.js'
import type { TaskConfig } from '../src/config.js'
import { noteOutputsHeld, outputWritesBegin, outputWritesEnded } from '../src/util/index.js'
import type { RunSummary } from '../src/orchestrator/index.js'
import type { Logger } from '../src/report/index.js'
import { planRun, run } from './helpers/orchestrator.js'
import { addProject, gitIn, makeWorkspace } from './helpers/workspace.js'
import { warnOnMove } from './helpers/warn-on-move.js'

warnOnMove()

const TIMEOUT = 30_000

let root: string
let outside: string
let app: string
let said: string[]
const logger: Logger = {
  status: (line) => said.push(line),
  taskStdout: () => {},
  taskStderr: (_node, chunk) => said.push(String(chunk)),
  taskComplete: () => {},
}

beforeEach(async () => {
  said = []
  root = await makeWorkspace({ prefix: 'vx-linked-' })
  outside = await mkdtemp(path.join(os.tmpdir(), 'vx-linked-outside-'))
  await mkdir(path.join(root, 'shared'), { recursive: true })
  await writeFile(path.join(root, 'shared', 'x.txt'), 'V1\n')
  await writeFile(path.join(root, '.gitignore'), '.vx/cache/\nout.txt\n')
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
  await rm(outside, { recursive: true, force: true })
})

/** `a#build` copies `read` to out.txt, keyed on `src/**`; `src` holds the links. */
async function project(
  read: string,
  task = `inputs: { files: ['src/**'] }, outputs: { files: ['out.txt'] }, cache: true,`,
): Promise<void> {
  app = await addProject(root, 'a', {
    config: `export default { tasks: { build: { exec: { command: 'cat ${read} > out.txt' }, ${task} } } }`,
  })
  await mkdir(path.join(app, 'src'), { recursive: true })
}

function commit(message: string): void {
  gitIn(root)('add', '-A')
  gitIn(root)('commit', '-q', '-m', message)
}

async function build(): Promise<RunSummary> {
  said = []
  await rm(path.join(app, 'out.txt'), { force: true })
  return run({ cwd: root, tasks: ['build'], log: logger })
}

const statusOf = (r: RunSummary): string | undefined =>
  r.outcomes.find((o) => o.node.id === 'a#build')?.status

const out = (): Promise<string> => readFile(path.join(app, 'out.txt'), 'utf8')

/** Built once, hit unchanged, then rebuilt with `after` once `edit` ran: never a hit replaying the old bytes. */
async function rebuildsAfter(edit: () => Promise<void>, after: string): Promise<void> {
  const first = await build()
  expect(statusOf(first), said.join('')).toBe('success')
  expect(statusOf(await build())).toBe('cache-hit')
  await edit()
  expect(statusOf(await build()), said.join('')).toBe('success')
  expect(await out()).toBe(after)
}

describe('a symlinked input keys what it points to', () => {
  // 2026-10-25: git lists a linked directory as the link alone, so `lib/**`
  // over `lib -> ../shared` matched no file: an edit behind it was a hit.
  it(
    "a glob whose directory is a link: an edit behind it, and a workspace input's",
    async () => {
      app = await addProject(root, 'a', {
        config: `export default { tasks: { build: { exec: { command: 'cat lib/x.txt ${path.join(root, 'ws', 'x.txt')} > out.txt' }, inputs: { files: ['lib/**'], workspaceFiles: ['ws/**'] }, outputs: { files: ['out.txt'] }, cache: true } } }`,
      })
      await symlink(path.relative(app, path.join(root, 'shared')), path.join(app, 'lib'))
      await mkdir(path.join(root, 'other'))
      await writeFile(path.join(root, 'other', 'x.txt'), 'W1\n')
      await symlink('other', path.join(root, 'ws'))
      commit('fixture')
      await rebuildsAfter(() => writeFile(path.join(root, 'shared', 'x.txt'), 'V2\n'), 'V2\nW1\n')
      await writeFile(path.join(root, 'other', 'x.txt'), 'W2\n')
      expect(statusOf(await build()), said.join('')).toBe('success')
      expect(await out()).toBe('V2\nW2\n')
    },
    TIMEOUT,
  )

  it(
    'a link to a folder a task before it makes, in a clean checkout',
    async () => {
      app = await addProject(root, 'a', {
        config: `export default { tasks: {
          gen: { exec: { command: 'mkdir -p ../../made && cp src/v ../../made/v' }, inputs: { files: ['src/**'] }, outputs: { files: [], workspaceFiles: ['made/**'] }, cache: true },
          build: { exec: { command: 'cat lnk/v > out.txt' }, dependsOn: ['gen'], inputs: { files: ['lnk/**'], tasks: [] }, outputs: { files: ['out.txt'] }, cache: true } } }`,
        files: { 'src/v': '1\n' },
      })
      await writeFile(path.join(root, '.gitignore'), '.vx/cache/\nout.txt\nmade\n')
      await symlink('../../made', path.join(app, 'lnk'))
      commit('fixture')
      for (const v of ['1\n', '2\n', '3\n']) {
        await rm(path.join(root, 'made'), { recursive: true, force: true })
        await writeFile(path.join(app, 'src', 'v'), v)
        await build()
        expect(await out()).toBe(v)
      }
    },
    TIMEOUT,
  )

  it(
    'a link that loops fails no task, and the lock of an editor beside the inputs moves no key',
    async () => {
      await project(
        'src/a.txt',
        `inputs: { files: ['src/**/*.txt'] }, outputs: { files: ['out.txt'] }, cache: true,`,
      )
      await writeFile(path.join(app, 'src', 'a.txt'), 'V1\n')
      await symlink('loop', path.join(app, 'src', 'loop'))
      await symlink('a.txt/x', path.join(app, 'src', 'through'))
      commit('fixture')
      expect(statusOf(await build()), said.join('')).toBe('success')
      await symlink('me@host.1', path.join(app, 'src', 'lock'))
      expect(statusOf(await build()), said.join('')).toBe('cache-hit')
    },
    TIMEOUT,
  )

  // 2026-10-28: a link BELOW a glob's fixed prefix was missed the same way.
  // `src/**/*.txt` over `src/v -> shared` and `**/*.txt` over `lib -> more`
  // matched the link's name against the pattern, which it does not match,
  // so the files the task read through it were in no key. Untracked too.
  it(
    'a link to a directory below a glob’s fixed prefix: an edit behind it',
    async () => {
      await mkdir(path.join(root, 'more'))
      await writeFile(path.join(root, 'more', 'y.txt'), 'M1\n')
      await mkdir(path.join(root, 'other'))
      await writeFile(path.join(root, 'other', 'z.txt'), 'W1\n')
      app = await addProject(root, 'a', {
        config: `export default { tasks: { build: { exec: { command: 'cat src/v/x.txt lib/y.txt ../../ws/l/z.txt > out.txt' }, inputs: { files: ['src/**/*.txt', '**/*.txt'], workspaceFiles: ['ws/**/*.txt'] }, outputs: { files: ['out.txt'] }, cache: true } } }`,
      })
      await mkdir(path.join(app, 'src'))
      await symlink('../../../shared', path.join(app, 'src', 'v'))
      await mkdir(path.join(root, 'ws'))
      await symlink('../other', path.join(root, 'ws', 'l'))
      commit('fixture')
      await symlink('../../more', path.join(app, 'lib'))
      await rebuildsAfter(
        () => writeFile(path.join(root, 'shared', 'x.txt'), 'V2\n'),
        'V2\nM1\nW1\n',
      )
      await writeFile(path.join(root, 'more', 'y.txt'), 'M2\n')
      expect(statusOf(await build()), said.join('')).toBe('success')
      expect(await out()).toBe('V2\nM2\nW1\n')
      await writeFile(path.join(root, 'other', 'z.txt'), 'W2\n')
      expect(statusOf(await build()), said.join('')).toBe('success')
      expect(await out()).toBe('V2\nM2\nW2\n')
    },
    TIMEOUT,
  )

  // 2026-11-10: a negation was asked of the link's own name, so
  // `!src/**/*.skip` over `src/l.skip -> ../shared` took out every file
  // behind it, where under a real `src/d.skip/` it takes out none: an edit
  // there was a hit. A negation applies to the paths beneath the link.
  it(
    'a negation that matches a directory link’s name keeps the files behind it',
    async () => {
      await writeFile(path.join(root, '.gitignore'), '.vx/cache/\nout.txt\ngen/\n')
      for (const d of ['other', 'more', 'gone', 'kept', 'wide']) {
        await mkdir(path.join(root, d))
        await writeFile(path.join(root, d, 'z.txt'), `${d} 1\n`)
      }
      app = await addProject(root, 'a', {
        config: `export default { tasks: { build: { exec: { command: 'cat src/l.skip/x.txt gen/n.skip/z.txt ../../ws/m.skip/z.txt src/u.skip/z.txt ../../gen/w.skip/z.txt > out.txt' }, inputs: { files: ['src/**', '!src/**/*.skip', 'gen/**', '!gen/**/*.skip', '!src/g'], workspaceFiles: ['ws/**', '!ws/**/*.skip', 'gen/**', '!gen/**/*.skip'] }, outputs: { files: ['out.txt'] }, cache: true } } }`,
      })
      await mkdir(path.join(app, 'src'))
      await mkdir(path.join(app, 'gen'))
      await mkdir(path.join(root, 'ws'))
      await symlink('../../../shared', path.join(app, 'src', 'l.skip'))
      await symlink('../../../other', path.join(app, 'gen', 'n.skip'))
      await symlink('../more', path.join(root, 'ws', 'm.skip'))
      await mkdir(path.join(root, 'gen'))
      await symlink('../wide', path.join(root, 'gen', 'w.skip'))
      await symlink('../../../kept', path.join(app, 'src', 'g'))
      commit('fixture')
      await symlink('../../../gone', path.join(app, 'src', 'u.skip'))
      await rebuildsAfter(
        () => writeFile(path.join(root, 'shared', 'x.txt'), 'V2\n'),
        'V2\nother 1\nmore 1\ngone 1\nwide 1\n',
      )
      for (const [d, want] of [
        ['other', 'V2\nother 2\nmore 1\ngone 1\nwide 1\n'],
        ['more', 'V2\nother 2\nmore 2\ngone 1\nwide 1\n'],
        ['gone', 'V2\nother 2\nmore 2\ngone 2\nwide 1\n'],
        ['wide', 'V2\nother 2\nmore 2\ngone 2\nwide 2\n'],
      ] as const) {
        await writeFile(path.join(root, d, 'z.txt'), `${d} 2\n`)
        expect(statusOf(await build()), `${d}: ${said.join('')}`).toBe('success')
        expect(await out()).toBe(want)
      }
      // A negation that takes back the whole tree under a link still does.
      await writeFile(path.join(root, 'kept', 'z.txt'), 'kept 2\n')
      expect(statusOf(await build())).toBe('cache-hit')
    },
    TIMEOUT,
  )

  // 2026-11-23: a glob that matches a directory link by its name (`src/**`
  // over `src/l`) kept it whatever the negations took back beneath it, so
  // `!src/l/**`, documented to leave the link out, still keyed every file
  // behind it: an edit there was a miss, and `--affected` selected the task.
  it(
    'a negation that takes back every path under a directory link leaves it out',
    async () => {
      for (const d of ['other', 'more']) {
        await mkdir(path.join(root, d))
        await writeFile(path.join(root, d, 'z.txt'), `${d} 1\n`)
      }
      app = await addProject(root, 'a', {
        config: `export default { tasks: { build: { exec: { command: 'cat src/a.txt > out.txt' }, inputs: { files: ['src/**', '!src/l/**'], workspaceFiles: ['ws/**', '!ws/m/**'] }, outputs: { files: ['out.txt'] }, cache: true } } }`,
      })
      await mkdir(path.join(app, 'src'))
      await writeFile(path.join(app, 'src', 'a.txt'), 'a\n')
      await mkdir(path.join(root, 'ws'))
      await symlink('../../../other', path.join(app, 'src', 'l'))
      await symlink('../more', path.join(root, 'ws', 'm'))
      commit('fixture')
      expect(statusOf(await build()), said.join('')).toBe('success')
      expect(statusOf(await build())).toBe('cache-hit')
      await writeFile(path.join(root, 'other', 'z.txt'), 'other 2\n')
      expect(statusOf(await build()), said.join('')).toBe('cache-hit')
      await writeFile(path.join(root, 'more', 'z.txt'), 'more 2\n')
      expect(statusOf(await build()), said.join('')).toBe('cache-hit')
      // Untracked links too.
      await symlink('../../../other', path.join(app, 'src', 'l2'))
      await writeFile(
        path.join(app, 'vx.config.ts'),
        `export default { tasks: { build: { exec: { command: 'cat src/a.txt > out.txt' }, inputs: { files: ['src/**', '!src/l/**', '!src/l2/**'], workspaceFiles: ['ws/**', '!ws/m/**'] }, outputs: { files: ['out.txt'] }, cache: true } } }`,
      )
      expect(statusOf(await build()), said.join('')).toBe('success')
      await writeFile(path.join(root, 'other', 'z.txt'), 'other 3\n')
      expect(statusOf(await build()), said.join('')).toBe('cache-hit')
      // `--affected` asks the same of a changed path behind a link.
      const task = {
        inputs: { files: ['src/**', '!src/l/**'], workspaceFiles: ['ws/**', '!ws/m/**'] },
      } as unknown as TaskConfig
      expect(declaresInput(task, 'src/l', null, true)).toBe(false)
      expect(declaresInput(task, null, 'ws/m', true)).toBe(false)
      expect(declaresInput(task, 'src/a.txt', null)).toBe(true)
    },
    TIMEOUT,
  )

  // A committed `dist -> build` matched by `**`, with `outputs: ['dist/**']`:
  // the link was keyed by what lies behind it, the task's own output, so
  // each build after an edit moved its own key and was not saved, and a
  // fresh clone, its build folder empty, never hit.
  it(
    "a directory link holding only the task's own outputs is no input",
    async () => {
      // `dist/*.js` too: each file is judged by its spelling through the link.
      for (const [outputs, out] of [
        ['dist/**', 'o'],
        ['dist/*.js', 'o.js'],
      ] as const) {
        await rm(path.join(root, 'packages'), { recursive: true, force: true })
        app = await addProject(root, 'a', {
          config: `export default { tasks: { build: { exec: { command: 'mkdir -p build && cat src/a.txt > dist/${out}' }, inputs: { files: ['**', '!build/**'] }, outputs: { files: ['${outputs}'] }, cache: true } } }`,
        })
        await mkdir(path.join(app, 'src'))
        await mkdir(path.join(app, 'build'))
        await writeFile(path.join(app, 'src', 'a.txt'), 'a 1\n')
        await writeFile(path.join(root, '.gitignore'), '.vx/cache/\nbuild/\n')
        await symlink('build', path.join(app, 'dist'))
        commit(`fixture ${out}`)
        const seen: Array<string | undefined> = []
        for (const edit of [undefined, 'a 2\n']) {
          if (edit !== undefined) await writeFile(path.join(app, 'src', 'a.txt'), edit)
          seen.push(statusOf(await build()), statusOf(await build()))
        }
        expect([outputs, ...seen], said.join('')).toEqual([
          outputs,
          'success',
          'cache-hit',
          'success',
          'cache-hit',
        ])
        expect(await readFile(path.join(app, 'build', out), 'utf8')).toBe('a 2\n')
      }
    },
    TIMEOUT,
  )

  // The same negation asked of a link the command adds while it runs: the
  // save went ahead under a key without it, and a hit replayed it once gone.
  it(
    'a directory link a negation names, added while the command runs, withholds the save',
    async () => {
      app = await addProject(root, 'a', {
        config: `export default { tasks: { build: { exec: { command: 'ln -s ../../../shared src/n.skip && cat src/n.skip/x.txt > out.txt' }, inputs: { files: ['src/**', '!src/**/*.skip'] }, outputs: { files: ['out.txt'] }, cache: true } } }`,
      })
      await mkdir(path.join(app, 'src'))
      await writeFile(path.join(app, 'src', 'a.txt'), 'a\n')
      commit('fixture')
      expect(statusOf(await build()), said.join('')).toBe('success')
      expect(said.join('')).toMatch(/changed after its key was taken/)
      await rm(path.join(app, 'src', 'n.skip'))
      expect(statusOf(await build()), said.join('')).toBe('success')
    },
    TIMEOUT,
  )

  it(
    'a brace glob whose alternative directory is a link: an edit behind it',
    async () => {
      // The link was found by each glob's static prefix, and a brace has
      // none: `{lib,src}/**` and `{lib/**,src/**}` matched no file behind
      // `lib -> ../shared`, so an edit there was a hit.
      app = await addProject(root, 'a', {
        config: `export default { tasks: { build: { exec: { command: 'cat lib/x.txt etc/x.txt > out.txt' }, inputs: { files: ['{lib,src}/**', '{etc/**,src/**}'] }, outputs: { files: ['out.txt'] }, cache: true } } }`,
      })
      await mkdir(path.join(root, 'other'))
      await writeFile(path.join(root, 'other', 'x.txt'), 'W1\n')
      await symlink(path.relative(app, path.join(root, 'shared')), path.join(app, 'lib'))
      await symlink(path.relative(app, path.join(root, 'other')), path.join(app, 'etc'))
      commit('fixture')
      await rebuildsAfter(() => writeFile(path.join(root, 'shared', 'x.txt'), 'V2\n'), 'V2\nW1\n')
      await writeFile(path.join(root, 'other', 'x.txt'), 'W2\n')
      expect(statusOf(await build()), said.join('')).toBe('success')
      expect(await out()).toBe('V2\nW2\n')
    },
    TIMEOUT,
  )

  // 2026-10-28: a gitignored directory a declaration names (`gen/**/*.txt`)
  // is walked from disk without following links, so a link to a directory
  // in it matched by its name alone, as above: an edit behind it was a hit.
  it(
    'a link to a directory inside a gitignored input directory: an edit behind it',
    async () => {
      await writeFile(path.join(root, '.gitignore'), '.vx/cache/\nout.txt\ngen/\n')
      await mkdir(path.join(root, 'other'))
      await writeFile(path.join(root, 'other', 'z.txt'), 'W1\n')
      app = await addProject(root, 'a', {
        config: `export default { tasks: { build: { exec: { command: 'cat gen/v/x.txt ../../gen/l/z.txt > out.txt' }, inputs: { files: ['gen/**/*.txt'], workspaceFiles: ['gen/**/*.txt'] }, outputs: { files: ['out.txt'] }, cache: true } } }`,
      })
      await mkdir(path.join(app, 'gen'))
      await symlink('../../../shared', path.join(app, 'gen', 'v'))
      await mkdir(path.join(root, 'gen'))
      await symlink('../other', path.join(root, 'gen', 'l'))
      commit('fixture')
      await rebuildsAfter(() => writeFile(path.join(root, 'shared', 'x.txt'), 'V2\n'), 'V2\nW1\n')
      await writeFile(path.join(root, 'other', 'z.txt'), 'W2\n')
      expect(statusOf(await build()), said.join('')).toBe('success')
      expect(await out()).toBe('V2\nW2\n')
    },
    TIMEOUT,
  )

  it(
    'a file link to a tracked file outside the project',
    async () => {
      await project('src/x.txt')
      await symlink('../../../shared/x.txt', path.join(app, 'src', 'x.txt'))
      commit('fixture')
      // Before the fix: refused, naming a workspaceFiles entry.
      await rebuildsAfter(async () => {
        await writeFile(path.join(root, 'shared', 'x.txt'), 'V2\n')
        commit('v2')
      }, 'V2\n')
    },
    TIMEOUT,
  )

  it(
    'a file link to a file outside the workspace',
    async () => {
      await writeFile(path.join(outside, 'x.txt'), 'O1\n')
      await project('src/x.txt')
      await symlink(path.join(outside, 'x.txt'), path.join(app, 'src', 'x.txt'))
      commit('fixture')
      await rebuildsAfter(() => writeFile(path.join(outside, 'x.txt'), 'O2\n'), 'O2\n')
    },
    TIMEOUT,
  )

  it(
    'a file link to a git-ignored file',
    async () => {
      await writeFile(path.join(root, '.gitignore'), '.vx/cache/\nout.txt\nsecret.txt\n')
      await writeFile(path.join(root, 'secret.txt'), 'S1\n')
      await project('src/x.txt')
      await symlink('../../../secret.txt', path.join(app, 'src', 'x.txt'))
      commit('fixture')
      await rebuildsAfter(() => writeFile(path.join(root, 'secret.txt'), 'S2\n'), 'S2\n')
    },
    TIMEOUT,
  )

  it(
    'a directory link inside the workspace: an edit, and a file added behind it',
    async () => {
      await project('src/sh/*.txt')
      await symlink('../../../shared', path.join(app, 'src', 'sh'))
      commit('fixture')
      await rebuildsAfter(async () => {
        await writeFile(path.join(root, 'shared', 'x.txt'), 'V2\n')
        commit('v2')
      }, 'V2\n')
      await writeFile(path.join(root, 'shared', 'y.txt'), 'Y\n')
      expect(statusOf(await build())).toBe('success')
      expect(await out()).toBe('V2\nY\n')
    },
    TIMEOUT,
  )

  it(
    'a directory link outside the workspace, through a nested link too',
    async () => {
      await mkdir(path.join(outside, 'd', 'deep'), { recursive: true })
      await writeFile(path.join(outside, 'd', 'deep', 'x.txt'), 'O1\n')
      await writeFile(path.join(outside, 'z.txt'), 'Z1\n')
      await symlink('../z.txt', path.join(outside, 'd', 'z.txt'))
      await project('src/d/deep/x.txt src/d/z.txt')
      await symlink(path.join(outside, 'd'), path.join(app, 'src', 'd'))
      commit('fixture')
      await rebuildsAfter(
        () => writeFile(path.join(outside, 'd', 'deep', 'x.txt'), 'O2\n'),
        'O2\nZ1\n',
      )
      await writeFile(path.join(outside, 'z.txt'), 'Z2\n')
      expect(statusOf(await build())).toBe('success')
      expect(await out()).toBe('O2\nZ2\n')
    },
    TIMEOUT,
  )

  it(
    'a link retargeted to a file of equal bytes moves the key',
    async () => {
      await writeFile(path.join(root, 'shared', 'twin.txt'), 'V1\n')
      await project('src/x.txt')
      await symlink('../../../shared/x.txt', path.join(app, 'src', 'x.txt'))
      commit('fixture')
      await rebuildsAfter(async () => {
        await rm(path.join(app, 'src', 'x.txt'))
        await symlink('../../../shared/twin.txt', path.join(app, 'src', 'x.txt'))
      }, 'V1\n')
    },
    TIMEOUT,
  )

  it(
    'a dangling link keys its target string, and the target appearing moves the key',
    async () => {
      await project('src/x.txt 2>/dev/null > out.txt || echo none')
      await symlink('../nowhere.txt', path.join(app, 'src', 'x.txt'))
      commit('fixture')
      await rebuildsAfter(() => writeFile(path.join(app, 'nowhere.txt'), 'N\n'), 'N\n')
      await rm(path.join(app, 'src', 'x.txt'))
      await symlink('../elsewhere.txt', path.join(app, 'src', 'x.txt'))
      expect(statusOf(await build())).toBe('success')
    },
    TIMEOUT,
  )

  it(
    'a link loop reads nothing, and runs',
    async () => {
      await project('src/a.txt 2>/dev/null > out.txt || echo none')
      await symlink('b.txt', path.join(app, 'src', 'a.txt'))
      await symlink('a.txt', path.join(app, 'src', 'b.txt'))
      commit('fixture')
      expect(statusOf(await build()), said.join('')).toBe('success')
      expect(statusOf(await build())).toBe('cache-hit')
    },
    TIMEOUT,
  )

  it(
    'a task with no cache block keys its dependants on the content behind its link',
    async () => {
      await project('src/x.txt', `inputs: { files: ['src/**'] },`)
      await symlink('../../../shared/x.txt', path.join(app, 'src', 'x.txt'))
      commit('fixture')
      expect(statusOf(await build()), said.join('')).toBe('success')
    },
    TIMEOUT,
  )

  // An input link into the repository's own .git keys nothing behind it, as
  // a `.git/**` input names nothing: walked, every commit re-keyed the task.
  it(
    'a link to the .git directory: a commit does not move the key',
    async () => {
      await project('src/a.txt')
      await writeFile(path.join(app, 'src', 'a.txt'), 'a\n')
      await symlink(
        path.relative(path.join(app, 'src'), path.join(root, '.git')),
        path.join(app, 'src', 'g'),
      )
      commit('fixture')
      expect(statusOf(await build()), said.join('')).toBe('success')
      await writeFile(path.join(root, 'shared', 'x.txt'), 'V2\n')
      commit('elsewhere')
      expect(statusOf(await build()), said.join('')).toBe('cache-hit')
    },
    TIMEOUT,
  )
})

// 2026-12-01: `src/www -> ../dist`, a link to the task's own outputs, keyed
// what each build wrote there, so the key moved under every run and nothing
// was ever saved. Own outputs are no input, through a link either.
describe("a link to the task's own outputs keys as the link", () => {
  it(
    'a build writing behind it is saved, then hit',
    async () => {
      app = await addProject(root, 'a', {
        config: `export default { tasks: { build: { exec: { command: 'mkdir -p dist && date +%s%N > dist/stamp && cat src/x.txt > out.txt' }, inputs: { files: ['src/**'] }, outputs: { files: ['out.txt', 'dist/**'] }, cache: true } } }`,
      })
      await mkdir(path.join(app, 'src'), { recursive: true })
      await writeFile(path.join(app, 'src', 'x.txt'), 'V1\n')
      await writeFile(path.join(app, '.gitignore'), 'dist\n')
      await symlink('../dist', path.join(app, 'src', 'www'))
      commit('fixture')
      expect(statusOf(await build()), said.join('')).toBe('success')
      expect(statusOf(await build()), said.join('')).toBe('cache-hit')
      // Control: the task's real input still moves it.
      await writeFile(path.join(app, 'src', 'x.txt'), 'V2\n')
      expect(statusOf(await build()), said.join('')).toBe('success')
      expect(await out()).toBe('V2\n')
    },
    TIMEOUT,
  )

  // The root's outputs lie outside the project's bounds: what the committed
  // link shows was keyed, so each edit built twice.
  it(
    'a committed link in its root outputs is keyed as the link',
    async () => {
      app = await addProject(root, 'a', {
        config: `export default { tasks: { build: { exec: { command: 'O=../../site; mkdir -p $O/v2 && cat src/x.txt > $O/v2/p.txt && ln -sfn v2 $O/latest && ln -sfn v2/p.txt $O/p.txt && cat src/x.txt > out.txt' }, inputs: { files: ['src/**'] }, outputs: { files: ['out.txt'], workspaceFiles: ['site/**'] }, cache: true } } }`,
      })
      await mkdir(path.join(app, 'src'), { recursive: true })
      await writeFile(path.join(app, 'src', 'x.txt'), 'V1\n')
      commit('fixture')
      expect(statusOf(await build()), said.join('')).toBe('success')
      commit('built')
      await build()
      await writeFile(path.join(app, 'src', 'x.txt'), 'V2\n')
      expect(statusOf(await build()), said.join('')).toBe('success')
      expect(statusOf(await build()), said.join('')).toBe('cache-hit')
      gitIn(root)('checkout', '-q', '--', 'site')
      await writeFile(path.join(app, 'src', 'x.txt'), 'V1\n')
      expect(statusOf(await build()), said.join('')).toBe('cache-hit')
      expect(await out()).toBe('V1\n')
    },
    TIMEOUT,
  )

  // The link was asked for its place alone, not each file behind it.
  for (const outs of [`'dist/a/o'`, `'dist/a/**', '!dist/a/**/*.map'`])
    it(
      `a link to its own folder at the root is no input where the outputs are ${outs}`,
      async () => {
        app = await addProject(root, 'a', {
          config: `export default { tasks: { build: { exec: { command: 'mkdir -p ../../dist/a && cat src/x.txt > ../../dist/a/o' }, inputs: { files: ['**'] }, outputs: { files: [], workspaceFiles: [${outs}] }, cache: true } } }`,
        })
        await mkdir(path.join(app, 'src'), { recursive: true })
        await writeFile(path.join(app, 'src', 'x.txt'), 'V1\n')
        await symlink('../../dist/a', path.join(app, 'dist'))
        commit('fixture')
        expect(statusOf(await build()), said.join('')).toBe('success')
        expect(statusOf(await build()), said.join('')).toBe('cache-hit')
        await writeFile(path.join(app, 'src', 'x.txt'), 'V2\n')
        expect(statusOf(await build()), said.join('')).toBe('success')
        expect(statusOf(await build()), said.join('')).toBe('cache-hit')
      },
      TIMEOUT,
    )

  for (const at of ['root', 'project'] as const)
    it(
      `another repository's file an output's \`**\` wanders into is an input (${at})`,
      async () => {
        const wide =
          at === 'root' ? "['out.txt'], workspaceFiles: ['**/gen/**']" : "['out.txt', '**/gen/**']"
        app = await addProject(root, 'a', {
          config: `export default { tasks: { build: { exec: { command: 'cat lnk/c/gen/h.txt > out.txt' }, inputs: { files: ['src/**', 'lnk/**'] }, outputs: { files: ${wide} }, cache: true } } }`,
        })
        const clone = path.join(at === 'root' ? root : app, 'sh', 'c')
        await mkdir(path.join(clone, 'gen'), { recursive: true })
        await writeFile(path.join(clone, 'gen', 'h.txt'), 'H1\n')
        for (const args of [
          ['init', '-q'],
          ['add', '-A'],
          ['commit', '-q', '-m', 'c'],
        ])
          gitIn(clone)(...args)
        await writeFile(path.join(root, '.gitignore'), '.vx/\nout.txt\nsh/\n**/sh/c\n')
        await symlink(at === 'root' ? '../../sh' : 'sh', path.join(app, 'lnk'))
        commit('fixture')
        await build()
        await writeFile(path.join(clone, 'gen', 'h.txt'), 'H2\n')
        expect(statusOf(await build()), said.join('')).toBe('success')
        expect(await out()).toBe('H2\n')
      },
      TIMEOUT,
    )

  it(
    'a file the task makes in another repository, behind its own link, is no input',
    async () => {
      app = await addProject(root, 'a', {
        config: `export default { tasks: { build: { exec: { command: 'mkdir -p ../../sh/c/gen && cp src/x ../../sh/c/gen/o.txt && cp src/x out.txt' }, inputs: { files: ['src/**', 'lnk'] }, outputs: { files: ['out.txt'], workspaceFiles: ['**/gen/**'] }, cache: true } } }`,
      })
      await mkdir(path.join(app, 'src'), { recursive: true })
      await writeFile(path.join(app, 'src', 'x'), 'v1\n')
      const clone = path.join(root, 'sh', 'c')
      await mkdir(clone, { recursive: true })
      gitIn(clone)('init', '-q')
      await writeFile(path.join(root, '.gitignore'), '.vx/\nout.txt\nsh/c\n')
      await symlink('../../sh/c/gen/o.txt', path.join(app, 'lnk'))
      commit('fixture')
      await build()
      // As a new process, which has seen no task write there.
      noteOutputsHeld(root, ['**/gen/**'], () => [])
      outputWritesBegin(root, ['**/gen/**'], () => Date.now() + 1000)
      outputWritesEnded(root, ['**/gen/**'], () => Date.now() + 1000)
      expect(statusOf(await build()), said.join('')).toBe('cache-hit')
    },
    TIMEOUT,
  )

  // `dist` keyed '' before the first build and an empty `dir` after it, so
  // that build was never saved: "changed after its key was taken".
  it(
    'a directory the outputs fill only in part is saved on its first build',
    async () => {
      app = await addProject(root, 'a', {
        config: `export default { tasks: { build: { exec: { command: 'mkdir -p dist && date +%s%N > dist/a.js && cat src/x.txt > out.txt' }, inputs: { files: ['src/**'] }, outputs: { files: ['out.txt', 'dist/*.js'] }, cache: true } } }`,
      })
      await mkdir(path.join(app, 'src'), { recursive: true })
      await writeFile(path.join(app, 'src', 'x.txt'), 'V1\n')
      await writeFile(path.join(app, '.gitignore'), 'dist\n')
      await symlink('../dist', path.join(app, 'src', 'www'))
      commit('fixture')
      expect(statusOf(await build()), said.join('')).toBe('success')
      expect(statusOf(await build()), said.join('')).toBe('cache-hit')
      // Control: a file there that is no output is an input.
      await writeFile(path.join(app, 'dist', 'note.txt'), 'n\n')
      expect(statusOf(await build()), said.join('')).toBe('success')
    },
    TIMEOUT,
  )

  // The key is taken before a#gen runs: `gen` behind the link was keyed as it
  // stood then, so each change to it was "changed after its key was taken",
  // never saved, and run again next time.
  it(
    'a link to the outputs of a task it depends on is saved, then hit',
    async () => {
      app = await addProject(root, 'a', {
        config: `export default { tasks: { gen: { exec: { command: 'mkdir -p gen && cat seed.txt > gen/g.txt' }, inputs: { files: ['seed.txt'] }, outputs: { files: ['gen/**'] }, cache: true }, build: { dependsOn: ['gen'], exec: { command: 'cat src/www/g.txt > out.txt' }, inputs: { files: ['src/**'] }, outputs: { files: ['out.txt'] }, cache: true } } }`,
        files: { 'seed.txt': 'S1\n', '.gitignore': 'gen\n' },
      })
      await mkdir(path.join(app, 'src'), { recursive: true })
      await symlink('../gen', path.join(app, 'src', 'www'))
      commit('fixture')
      expect(statusOf(await build()), said.join('')).toBe('success')
      await writeFile(path.join(app, 'seed.txt'), 'S2\n')
      expect(statusOf(await build()), said.join('')).toBe('success')
      expect(await out()).toBe('S2\n')
      expect(statusOf(await build()), said.join('')).toBe('cache-hit')
      await writeFile(path.join(app, 'seed.txt'), 'S1\n')
      expect(statusOf(await build()), said.join('')).toBe('cache-hit')
      expect(await out()).toBe('S1\n')
    },
    TIMEOUT,
  )

  it(
    "a link to a folder of a library another project's generator fills is saved, then hit",
    async () => {
      const gen = (tasks: string): string => `export default { tasks: { ${tasks} } }`
      await addProject(root, 'tools', {
        config: gen(
          `gen: { exec: { command: 'mkdir -p ../lib/gen && cat seed.txt > ../lib/gen/g.txt' }, inputs: { files: ['seed.txt'] }, outputs: { files: [], workspaceFiles: ['packages/lib/gen/**'] }, cache: true }`,
        ),
        files: { 'seed.txt': 'S1\n' },
      })
      await addProject(root, 'lib', {
        config: gen(
          `build: { exec: { command: 'true' }, inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true }`,
        ),
        files: { '.gitignore': 'gen\n' },
      })
      const at = async (deps: string): Promise<void> => {
        app = await addProject(root, 'a', {
          config: gen(
            `build: { ${deps} exec: { command: 'cat src/www/g.txt > out.txt' }, inputs: { files: ['src/**'] }, outputs: { files: ['out.txt'] }, cache: true }`,
          ),
        })
      }
      await at("dependsOn: ['tools#gen'],")
      await mkdir(path.join(app, 'src'), { recursive: true })
      await symlink('../../lib/gen', path.join(app, 'src', 'www'))
      commit('fixture')
      expect(statusOf(await build()), said.join('')).toBe('success')
      expect(statusOf(await build()), said.join('')).toBe('cache-hit')
      await writeFile(path.join(root, 'packages', 'tools', 'seed.txt'), 'S2\n')
      expect(statusOf(await build()), said.join('')).toBe('success')
      expect(await out()).toBe('S2\n')
      // No task its key folds writes there: an edit would move no key.
      await at('')
      await build()
      expect(said.join('')).toContain('a link into the project lib')
    },
    TIMEOUT,
  )

  // No key holds an installed file: taken for one, an edit to it replayed the old output.
  for (const [what, glob, target, read] of [
    ['a file', "'packages/lib/**/*.js'", 'node_modules/dep/index.js', 'src/dep'],
    [
      'a folder',
      "'packages/lib/**', '!packages/lib/vx.config.mjs', '!packages/lib/package.json'",
      'node_modules/dep',
      'src/dep/index.js',
    ],
  ] as const)
    it(
      `a link to ${what} a library installed is no output of a generator elsewhere`,
      async () => {
        await addProject(root, 'tools', {
          config: `export default { tasks: { gen: { exec: { command: 'mkdir -p ../lib/gen && echo 1 > ../lib/gen/g.js' }, inputs: { files: ['*.txt'] }, outputs: { files: [], workspaceFiles: [${glob}], clean: false }, cache: true } } }`,
        })
        const lib = await addProject(root, 'lib', {
          config: `export default { tasks: {} }`,
          files: { 'node_modules/dep/index.js': 'V1\n' },
        })
        await project(
          read,
          `dependsOn: ['tools#gen'], inputs: { files: ['src/**'] }, outputs: { files: ['out.txt'] }, cache: true,`,
        )
        await symlink(
          path.relative(path.join(app, 'src'), path.join(lib, target)),
          path.join(app, 'src', 'dep'),
        )
        await writeFile(path.join(root, '.gitignore'), '.vx/cache/\nout.txt\nnode_modules\ngen\n')
        commit('fixture')
        await build()
        expect(said.join('')).toContain('a link into the project lib')
      },
      TIMEOUT,
    )

  // Its key does not fold a#gen's, so the bytes behind the link key instead.
  it(
    'a link to the outputs of a task it depends on but does not fold keys their bytes',
    async () => {
      app = await addProject(root, 'a', {
        config: `export default { tasks: { gen: { exec: { command: 'mkdir -p gen && cat seed.txt > gen/g.txt' }, inputs: { files: ['seed.txt'] }, outputs: { files: ['gen/**'] }, cache: true }, build: { dependsOn: ['gen'], exec: { command: 'cat src/www/g.txt > out.txt' }, inputs: { files: ['src/**'], tasks: [] }, outputs: { files: ['out.txt'] }, cache: true } } }`,
        files: { 'seed.txt': 'S1\n', '.gitignore': 'gen\n' },
      })
      await mkdir(path.join(app, 'src'), { recursive: true })
      await symlink('../gen', path.join(app, 'src', 'www'))
      commit('fixture')
      expect(statusOf(await build()), said.join('')).toBe('success')
      await writeFile(path.join(app, 'seed.txt'), 'S2\n')
      expect(statusOf(await build()), said.join('')).toBe('success')
      expect(await out()).toBe('S2\n')
    },
    TIMEOUT,
  )
})

// What moved was behind the link: "declare it in outputs" named the link,
// which no task writes.
describe('a write behind a linked input', () => {
  it(
    'names the link and the task that writes there',
    async () => {
      app = await addProject(root, 'a', {
        config: `export default { tasks: { build: { exec: { command: 'echo more >> src/s/f.txt && cat src/s/f.txt > out.txt' }, inputs: { files: ['src/**'] }, outputs: { files: ['out.txt'] }, cache: true } } }`,
        files: { 'shared/f.txt': 'v\n', 'src/a.txt': 'a\n' },
      })
      await symlink('../shared', path.join(app, 'src', 's'))
      commit('fixture')
      expect(statusOf(await build()), said.join('')).toBe('success')
      expect(said.join('')).toContain(
        '`packages/a/src/s` changed after its key was taken — the result stands, but is not saved under a key that no longer describes it; it is a link, and what lies behind it changed',
      )
    },
    TIMEOUT,
  )

  // 2026-12-18: behind a link the save asked the bytes alone, so a file
  // there edited and put back while the command read it matched its digest,
  // and the entry, saved under the key of the bytes put back, replayed the
  // edit's output on every later hit.
  it.each(['a folder', 'a file'])(
    'a file behind a link to %s, edited and put back during the command, is not saved',
    async (to) => {
      const dir = to === 'a folder'
      await writeFile(path.join(outside, 'f.txt'), 'v\n')
      const read = dir ? 'src/s/f.txt' : 'src/s'
      app = await addProject(root, 'a', {
        config: `export default { tasks: { build: { exec: { command: 'echo edit > ${path.join(outside, 'f.txt')} && cat ${read} > out.txt && echo v > ${path.join(outside, 'f.txt')}' }, inputs: { files: ['src/**'] }, outputs: { files: ['out.txt'] }, cache: true } } }`,
        files: { 'src/a.txt': 'a\n' },
      })
      await symlink(dir ? outside : path.join(outside, 'f.txt'), path.join(app, 'src', 's'))
      commit('fixture')
      expect(statusOf(await build()), said.join('')).toBe('success')
      expect(await out()).toBe('edit\n')
      expect(said.join('')).toContain('`packages/a/src/s` changed after its key was taken')
      expect(statusOf(await build()), said.join('')).toBe('success')
    },
    TIMEOUT,
  )

  // Review: realpath shows none of the links on the way.
  it.each([
    ['the last hop', 'hop', 'v1.txt', 'hop', 'v2.txt'],
    ['a folder in the target path', 'cur/f.txt', 'd1', 'cur', 'd2'],
    ['a hop dangling at the key', 'hop', 'missing', 'hop', 'v2.txt'],
    // `..` after a link climbs from where it points, not from its name.
    ['a hop past `..` after a link', 'up/../hop', 'v1.txt', 'sub/hop', 'v2.txt'],
  ])(
    'a link the chain passes through (%s), repointed and put back during the command, is not saved',
    async (_, via, was, moved, to) => {
      await mkdir(path.join(outside, 'd1'))
      await mkdir(path.join(outside, 'd2'))
      await writeFile(path.join(outside, 'd1', 'f.txt'), 'v1\n')
      await writeFile(path.join(outside, 'd2', 'f.txt'), 'v2\n')
      await writeFile(path.join(outside, 'v1.txt'), 'v1\n')
      await writeFile(path.join(outside, 'v2.txt'), 'v2\n')
      await mkdir(path.join(outside, 'sub', 'd'), { recursive: true })
      await writeFile(path.join(outside, 'sub', 'v1.txt'), 'v1\n')
      await writeFile(path.join(outside, 'sub', 'v2.txt'), 'v2\n')
      await symlink(path.join('sub', 'd'), path.join(outside, 'up'))
      const hop = path.join(outside, moved)
      await symlink(was, hop)
      app = await addProject(root, 'a', {
        config: `export default { tasks: { build: { exec: { command: 'ln -sfn ${to} ${hop} && cat src/s > out.txt && ln -sfn ${was} ${hop}' }, inputs: { files: ['src/**'] }, outputs: { files: ['out.txt'] }, cache: true } } }`,
        files: { 'src/a.txt': 'a\n' },
      })
      await symlink(`${outside}/${via}`, path.join(app, 'src', 's'))
      commit('fixture')
      expect(statusOf(await build()), said.join('')).toBe('success')
      expect(await out()).toBe('v2\n')
      expect(said.join('')).toContain('`packages/a/src/s` changed after its key was taken')
      expect(statusOf(await build()), said.join('')).toBe('success')
    },
    TIMEOUT,
  )

  // Review: a hop in the task's own outputs, rewritten by every build, keys
  // as nothing behind; checked by its stamp, the task was never saved.
  // Review: the hop check asked the boundary, which refuses; a chain only
  // passing through another project, ending outside every one, keys as before.
  it(
    'a link through a hop in another project, ending outside every project, runs and hits',
    async () => {
      await writeFile(path.join(outside, 'tool'), 't1\n')
      const b = await addProject(root, 'b', {
        config: `export default { tasks: { build: { exec: { command: 'true' }, inputs: { files: ['bin/**'] }, outputs: { files: [] }, cache: true } } }`,
      })
      await mkdir(path.join(b, 'bin'))
      await symlink(path.join(outside, 'tool'), path.join(b, 'bin', 'tool'))
      await project('src/tool')
      await symlink('../../b/bin/tool', path.join(app, 'src', 'tool'))
      commit('fixture')
      expect(statusOf(await build()), said.join('')).toBe('success')
      expect(await out()).toBe('t1\n')
      expect(statusOf(await build()), said.join('')).toBe('cache-hit')
    },
    TIMEOUT,
  )

  it(
    'a hop in another project, repointed and put back during the command, is not saved',
    async () => {
      await writeFile(path.join(outside, 'v1'), 'v1\n')
      await writeFile(path.join(outside, 'v2'), 'v2\n')
      const b = await addProject(root, 'b', {
        config: `export default { tasks: { build: { exec: { command: 'true' }, inputs: { files: ['bin/**'] }, outputs: { files: [] }, cache: true } } }`,
      })
      await mkdir(path.join(b, 'bin'))
      const hop = path.join(b, 'bin', 'tool')
      await symlink(path.join(outside, 'v1'), hop)
      app = await addProject(root, 'a', {
        config: `export default { tasks: { build: { exec: { command: 'ln -sfn ${outside}/v2 ${hop} && cat src/tool > out.txt && ln -sfn ${outside}/v1 ${hop}' }, inputs: { files: ['src/**'] }, outputs: { files: ['out.txt'] }, cache: true } } }`,
        files: { 'src/a.txt': 'a\n' },
      })
      await symlink('../../b/bin/tool', path.join(app, 'src', 'tool'))
      commit('fixture')
      expect(statusOf(await build()), said.join('')).toBe('success')
      expect(await out()).toBe('v2\n')
      expect(said.join('')).toContain('`packages/a/src/tool` changed after its key was taken')
    },
    TIMEOUT,
  )

  it(
    'a workspace link through a hop the task rewrites in its outputs is saved',
    async () => {
      app = await addProject(root, 'a', {
        config: `export default { tasks: { build: { exec: { command: 'mkdir -p dist && ln -sfn ../vendor/v1 dist/current && cat ../../docs/api > out.txt' }, inputs: { files: ['vendor/**'], workspaceFiles: ['docs/**'] }, outputs: { files: ['out.txt', 'dist/**'] }, cache: true } } }`,
        files: { 'vendor/v1/f.txt': 'v1\n' },
      })
      await mkdir(path.join(app, 'dist'))
      await symlink('../vendor/v1', path.join(app, 'dist', 'current'))
      await mkdir(path.join(root, 'docs'))
      await symlink('../packages/a/dist/current/f.txt', path.join(root, 'docs', 'api'))
      await writeFile(path.join(root, '.gitignore'), '.vx/cache/\nout.txt\ndist\n')
      commit('fixture')
      expect(statusOf(await build()), said.join('')).toBe('success')
      expect(await out()).toBe('v1\n')
      expect(said.join('')).not.toContain('changed after its key was taken')
      expect(statusOf(await build()), said.join('')).toBe('cache-hit')
    },
    TIMEOUT,
  )

  it(
    'a link through outputs spelled through a link, past a hop the task rewrites, is saved',
    async () => {
      app = await addProject(root, 'a', {
        config: `export default { tasks: { build: { exec: { command: 'mkdir -p dist && ln -sfn ../vendor/v1 dist/current && cat src/s > out.txt' }, inputs: { files: ['src/**', 'vendor/**'] }, outputs: { files: ['out.txt', 'dist/**'] }, cache: true } } }`,
        files: { 'src/a.txt': 'a\n', 'vendor/v1/f.txt': 'v1\n' },
      })
      await mkdir(path.join(app, 'build'))
      await symlink('build', path.join(app, 'dist'))
      await symlink('../vendor/v1', path.join(app, 'build', 'current'))
      await symlink('../dist/current/f.txt', path.join(app, 'src', 's'))
      await writeFile(path.join(root, '.gitignore'), '.vx/cache/\nout.txt\ndist\nbuild\n')
      commit('fixture')
      expect(statusOf(await build()), said.join('')).toBe('success')
      expect(said.join('')).not.toContain('changed after its key was taken')
      expect(statusOf(await build()), said.join('')).toBe('cache-hit')
    },
    TIMEOUT,
  )

  it(
    'a link to an output the task rewrites, through an output folder that is a link, is saved',
    async () => {
      app = await addProject(root, 'a', {
        config: `export default { tasks: { build: { exec: { command: 'echo gen > dist/gen.txt && cat src/a.txt > out.txt' }, inputs: { files: ['src/**'] }, outputs: { files: ['out.txt', 'dist/**'] }, cache: true } } }`,
        files: { 'src/a.txt': 'a\n' },
      })
      await mkdir(path.join(app, 'build'))
      await symlink('build', path.join(app, 'dist'))
      await writeFile(path.join(app, 'build', 'gen.txt'), 'gen\n')
      await symlink('../dist/gen.txt', path.join(app, 'src', 's'))
      await writeFile(path.join(root, '.gitignore'), '.vx/cache/\nout.txt\ndist\nbuild\n')
      commit('fixture')
      expect(statusOf(await build()), said.join('')).toBe('success')
      expect(said.join('')).not.toContain('changed after its key was taken')
      expect(statusOf(await build()), said.join('')).toBe('cache-hit')
    },
    TIMEOUT,
  )

  it(
    'a hop past one in the outputs, repointed and put back during the command, is not saved',
    async () => {
      await mkdir(path.join(outside, 'v1'))
      await mkdir(path.join(outside, 'v2'))
      await writeFile(path.join(outside, 'v1', 'f.txt'), 'v1\n')
      await writeFile(path.join(outside, 'v2', 'f.txt'), 'v2\n')
      const sdk = path.join(outside, 'current')
      await symlink('v1', sdk)
      app = await addProject(root, 'a', {
        config: `export default { tasks: { build: { exec: { command: 'mkdir -p dist && ln -sfn ${sdk} dist/current && ln -sfn v2 ${sdk} && cat src/s > out.txt && ln -sfn v1 ${sdk}' }, inputs: { files: ['src/**'] }, outputs: { files: ['out.txt', 'dist/**'] }, cache: true } } }`,
        files: { 'src/a.txt': 'a\n' },
      })
      await mkdir(path.join(app, 'dist'))
      await symlink(sdk, path.join(app, 'dist', 'current'))
      await symlink('../dist/current/f.txt', path.join(app, 'src', 's'))
      await writeFile(path.join(root, '.gitignore'), '.vx/cache/\nout.txt\ndist\n')
      commit('fixture')
      expect(statusOf(await build()), said.join('')).toBe('success')
      expect(await out()).toBe('v2\n')
      expect(said.join('')).toContain('`packages/a/src/s` changed after its key was taken')
    },
    TIMEOUT,
  )

  it(
    'a link whose target lies past a hop the task rewrites in its outputs is saved',
    async () => {
      app = await addProject(root, 'a', {
        config: `export default { tasks: { build: { exec: { command: 'mkdir -p dist && ln -sfn ../vendor/v1 dist/current && cat src/s > out.txt' }, inputs: { files: ['src/**', 'vendor/**'] }, outputs: { files: ['out.txt', 'dist/**'] }, cache: true } } }`,
        files: { 'src/a.txt': 'a\n', 'vendor/v1/f.txt': 'v1\n' },
      })
      await mkdir(path.join(app, 'dist'))
      await symlink('../vendor/v1', path.join(app, 'dist', 'current'))
      await symlink('../dist/current/f.txt', path.join(app, 'src', 's'))
      await writeFile(path.join(root, '.gitignore'), '.vx/cache/\nout.txt\ndist\n')
      commit('fixture')
      expect(statusOf(await build()), said.join('')).toBe('success')
      expect(said.join('')).not.toContain('changed after its key was taken')
      expect(statusOf(await build()), said.join('')).toBe('cache-hit')
    },
    TIMEOUT,
  )

  it(
    'a link through a hop the task itself rewrites in its outputs is saved',
    async () => {
      app = await addProject(root, 'a', {
        config: `export default { tasks: { build: { exec: { command: 'mkdir -p dist/v && ln -sfn v dist/current && echo built > out.txt' }, inputs: { files: ['src/**'] }, outputs: { files: ['out.txt', 'dist/**'] }, cache: true } } }`,
        files: { 'src/a.txt': 'a\n' },
      })
      await symlink('../dist/current', path.join(app, 'src', 'out'))
      await writeFile(path.join(root, '.gitignore'), '.vx/cache/\nout.txt\ndist\n')
      commit('fixture')
      expect(statusOf(await build()), said.join('')).toBe('success')
      expect(said.join('')).not.toContain('changed after its key was taken')
      expect(statusOf(await build()), said.join('')).toBe('cache-hit')
    },
    TIMEOUT,
  )
})

// Principle 6: a glob never crosses into another project, through a link
// either. A link into a sibling project keys as the link (its target
// string); followed, `b` keyed `a`'s gitignored dist, so `a`'s restore
// between b's up-front key and its run re-keyed b, which was never saved.
describe('a link into another project keys as the link', () => {
  // A link was accepted when dependsOn reached ANY task of the project, and
  // keyed by its target string alone: b read a's assets, which a#typecheck
  // never keys, and an edit there replayed b's old output, green.
  async function assets(declared: string, folds = ''): Promise<string> {
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\nout.txt\n')
    await addProject(root, 'a', {
      config: `export default { tasks: { typecheck: { exec: { command: 'true' }, inputs: { files: [${declared}] }, outputs: { files: [] }, cache: true } } }`,
      files: { 'assets/logo.svg': 'L1\n', 'src/index.ts': 'export {}\n' },
    })
    const b = await addProject(root, 'b', {
      config: `export default { tasks: { build: { dependsOn: ['a#typecheck'], exec: { command: 'cat src/assets/logo.svg > out.txt' }, inputs: { files: ['src/**']${folds} }, outputs: { files: ['out.txt'] }, cache: true } } }`,
    })
    await mkdir(path.join(b, 'src'))
    await symlink('../../a/assets', path.join(b, 'src', 'assets'))
    commit('fixture')
    return b
  }

  it(
    'is refused when no task it reaches there declares the target',
    async () => {
      await assets(`'src/**/*.ts'`)
      const err = await all().then(
        () => undefined,
        (e: unknown) => e as Error & { code?: string },
      )
      const said_ = `${err?.message ?? ''}${said.join('')}`
      expect(said_).toContain(
        'b#build reads packages/b/src/assets in inputs.files, a link into the project a',
      )
      expect(said_).toContain(
        'Depend on a task of a that declares assets in its inputs.files or outputs',
      )
    },
    TIMEOUT,
  )

  // The declaring task's key must reach b's: under `inputs.tasks: []` an edit
  // in a's assets moved neither key, and b replayed its old output.
  it(
    'is refused when the declaring task is not in its key (inputs.tasks)',
    async () => {
      await assets(`'src/**/*.ts', 'assets/**'`, ', tasks: []')
      const err = await all().then(
        () => undefined,
        (e: unknown) => e as Error & { code?: string },
      )
      const said_ = `${err?.message ?? ''}${said.join('')}`
      expect(said_).toContain(
        'b#build reads packages/b/src/assets in inputs.files, a link into the project a',
      )
      // It already depends on a#typecheck: "Depend on a task of a" named an
      // edge already there, and hid the inputs.tasks that cut it.
      expect(said_).toContain(
        `a#typecheck declares it, but b#build's key does not fold a#typecheck's: an inputs.tasks on the way leaves it out. Count "a#typecheck" in inputs.tasks`,
      )
      expect(said_).not.toContain('Depend on')
    },
    TIMEOUT,
  )

  // Nothing writes it: refused as if it were to come, a run that passed failed.
  it(
    'passes where nothing lies behind it and the declaring task only reads there',
    async () => {
      const b = await assets(`'src/**/*.ts', 'assets/**'`, ', tasks: []')
      await rm(path.join(root, 'packages', 'a', 'assets'), { recursive: true })
      await writeFile(
        path.join(b, 'vx.config.mjs'),
        `export default { tasks: { build: { dependsOn: ['a#typecheck'], exec: { command: 'echo > out.txt' }, inputs: { files: ['src/**'], tasks: [] }, outputs: { files: ['out.txt'] }, cache: true } } }`,
      )
      commit('gone')
      expect((await all())['b#build'], said.join('')).toBe('success')
    },
    TIMEOUT,
  )

  it(
    'runs again on an edit behind it once a reached task declares the target',
    async () => {
      const b = await assets(`'src/**/*.ts', 'assets/**'`)
      expect((await all())['b#build'], said.join('')).toBe('success')
      await writeFile(path.join(root, 'packages', 'a', 'assets', 'logo.svg'), 'L2\n')
      expect((await all())['b#build'], said.join('')).toBe('success')
      expect(await readFile(path.join(b, 'out.txt'), 'utf8')).toBe('L2\n')
    },
    TIMEOUT,
  )

  // `**/*` and `assets/**/*` hold the directory whole as `assets/**` does
  // (every file under it), and were refused as undeclared: a task keying its
  // whole project, the commonest broad glob, refused every link into it.
  // A literal names a folder as its tree, as everywhere in inputs.files: the
  // link was refused and told to declare what `'assets'` already declared.
  for (const declared of [
    `'**/*'`,
    `'assets/**/*'`,
    `'assets'`,
    `'./assets/'`,
    `'./assets/**'`,
    `'{src,assets}/**'`,
    // Each alternative as the key spells it: `./assets/**` held nothing.
    `'{src,./assets}/**'`,
  ])
    it(
      `takes ${declared} as declaring the linked directory`,
      async () => {
        const b = await assets(declared)
        expect((await all())['b#build'], said.join('')).toBe('success')
        await writeFile(path.join(root, 'packages', 'a', 'assets', 'logo.svg'), 'L2\n')
        expect((await all())['b#build'], said.join('')).toBe('success')
        expect(await readFile(path.join(b, 'out.txt'), 'utf8')).toBe('L2\n')
      },
      TIMEOUT,
    )

  // A take-back with no fixed prefix in the linked directory
  // (`!**/*.png`) was not seen: the directory counted as declared whole, an
  // edit to a png behind the link moved neither key, and b replayed its old
  // output.
  for (const negated of [
    `'!**/*.png'`,
    `'!{assets,src}/*.png'`,
    `'!*/*.png'`,
    `'!{./assets,src}/*.png'`,
  ])
    it(
      `is refused when a reached task takes part of it back (${negated})`,
      async () => {
        await assets(`'assets/**', ${negated}`)
        const err = await all().then(
          () => undefined,
          (e: unknown) => e as Error & { code?: string },
        )
        const said_ = `${err?.message ?? ''}${said.join('')}`
        expect(said_).toContain(
          'b#build reads packages/b/src/assets in inputs.files, a link into the project a',
        )
        expect(said_).toContain(
          `a#typecheck declares it in its inputs.files but takes back "!${negated.slice(2, -1)}", which may reach under it.`,
        )
      },
      TIMEOUT,
    )

  // A link to the project itself: every take-back is under it.
  it(
    'is refused for a link to the whole project when a reached task takes any of it back',
    async () => {
      await addProject(root, 'a', {
        config: `export default { tasks: { typecheck: { exec: { command: 'true' }, inputs: { files: ['**', '!notes/**'] }, outputs: { files: [] }, cache: true } } }`,
        files: { 'notes/n.txt': 'N1\n' },
      })
      const b = await addProject(root, 'b', {
        config: `export default { tasks: { build: { dependsOn: ['a#typecheck'], exec: { command: 'cat src/a/notes/n.txt > out.txt' }, inputs: { files: ['src/**'] }, outputs: { files: ['out.txt'] }, cache: true } } }`,
      })
      await mkdir(path.join(b, 'src'))
      await symlink('../../a', path.join(b, 'src', 'a'))
      commit('fixture')
      const err = await all().then(
        () => undefined,
        (e: unknown) => e as Error & { code?: string },
      )
      expect(`${err?.message ?? ''}${said.join('')}`).toContain(
        'a#typecheck declares it in its inputs.files but takes back "!notes/**"',
      )
    },
    TIMEOUT,
  )

  // A file link under a folder literal: declared by `'assets'`, taken back by
  // `'!assets/old'`, each as the folder's tree.
  async function fileLink(declared: string): Promise<string> {
    await addProject(root, 'a', {
      config: `export default { tasks: { typecheck: { exec: { command: 'true' }, inputs: { files: [${declared}] }, outputs: { files: [] }, cache: true } } }`,
      files: { 'assets/old/logo.svg': 'L1\n' },
    })
    const b = await addProject(root, 'b', {
      config: `export default { tasks: { build: { dependsOn: ['a#typecheck'], exec: { command: 'cat src/logo.svg > out.txt' }, inputs: { files: ['src/**'] }, outputs: { files: ['out.txt'] }, cache: true } } }`,
    })
    await mkdir(path.join(b, 'src'))
    await symlink('../../a/assets/old/logo.svg', path.join(b, 'src', 'logo.svg'))
    commit('fixture')
    return b
  }

  // A brace alternative is a literal too: `{assets,x}` was refused.
  for (const declared of [`'assets'`, `'./assets/**'`, `'{assets,x}'`])
    it(
      `takes ${declared} as declaring a linked file under it`,
      async () => {
        const b = await fileLink(declared)
        expect((await all())['b#build'], said.join('')).toBe('success')
        await writeFile(path.join(root, 'packages', 'a', 'assets', 'old', 'logo.svg'), 'L2\n')
        expect((await all())['b#build'], said.join('')).toBe('success')
        expect(await readFile(path.join(b, 'out.txt'), 'utf8')).toBe('L2\n')
      },
      TIMEOUT,
    )

  // `!{assets/old,x}` was not seen: the file counted as declared, an edit
  // behind the link moved neither key, and b replayed its old output.
  for (const declared of [
    `'assets/**', '!assets/old'`,
    `'assets/**', '!./assets/old/**'`,
    `'assets/**', '!{assets/old,x}'`,
  ])
    it(
      `is refused when ${declared} takes the linked file back`,
      async () => {
        await fileLink(declared)
        const err = await all().then(
          () => undefined,
          (e: unknown) => e as Error & { code?: string },
        )
        expect(`${err?.message ?? ''}${said.join('')}`).toContain(
          'b#build reads packages/b/src/logo.svg in inputs.files, a link into the project a',
        )
      },
      TIMEOUT,
    )

  // A take-back that reaches nothing under the directory leaves it declared.
  it(
    'takes the directory as declared when a take-back reaches only beside it',
    async () => {
      const b = await assets(`'**', '!*.md', '!src/**'`)
      expect((await all())['b#build'], said.join('')).toBe('success')
      await writeFile(path.join(root, 'packages', 'a', 'assets', 'logo.svg'), 'L2\n')
      expect((await all())['b#build'], said.join('')).toBe('success')
      expect(await readFile(path.join(b, 'out.txt'), 'utf8')).toBe('L2\n')
    },
    TIMEOUT,
  )

  async function siblings(): Promise<string> {
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\nout.txt\ndist/\n')
    await addProject(root, 'a', {
      config: `export default { tasks: { build: { exec: { command: 'mkdir -p dist && cp a.txt dist/x.txt' }, inputs: { files: ['a.txt'] }, outputs: { files: ['dist/**'] }, cache: true } } }`,
      files: { 'a.txt': 'A1\n' },
    })
    const b = await addProject(root, 'b', {
      config: `export default { tasks: { build: { dependsOn: ['a#build'], exec: { command: 'cat src/a/dist/x.txt > out.txt' }, inputs: { files: ['src/**'] }, outputs: { files: ['out.txt'] }, cache: true } } }`,
    })
    await mkdir(path.join(b, 'src', 'a'), { recursive: true })
    await symlink('../../../a/dist', path.join(b, 'src', 'a', 'dist'))
    commit('fixture')
    return b
  }
  const all = async (): Promise<Record<string, string | undefined>> => {
    said = []
    const r = await run({ cwd: root, tasks: ['build'], all: true, log: logger } as never)
    return Object.fromEntries(r.outcomes.map((o) => [o.node.id, o.status]))
  }

  it(
    "an upstream's restore behind it neither re-keys nor withholds the dependant",
    async () => {
      const b = await siblings()
      expect(await all(), said.join('')).toEqual({ 'a#build': 'success', 'b#build': 'success' })
      await rm(path.join(root, 'packages', 'a', 'dist'), { recursive: true })
      await rm(path.join(b, 'out.txt'))
      expect(await all(), said.join('')).toEqual({ 'a#build': 'cache-hit', 'b#build': 'cache-hit' })
      expect(said.join('')).not.toContain('changed after its key was taken')
      expect(await readFile(path.join(b, 'out.txt'), 'utf8')).toBe('A1\n')
    },
    TIMEOUT,
  )

  it(
    "a file of the sibling's that no task keys does not move the dependant's key",
    async () => {
      await siblings()
      expect(await all(), said.join('')).toEqual({ 'a#build': 'success', 'b#build': 'success' })
      await writeFile(path.join(root, 'packages', 'a', 'notes.md'), 'n\n')
      expect(await all(), said.join('')).toEqual({ 'a#build': 'cache-hit', 'b#build': 'cache-hit' })
    },
    TIMEOUT,
  )

  it(
    "an edit to the sibling's input still re-runs the dependant, through its dependsOn",
    async () => {
      const b = await siblings()
      await all()
      await writeFile(path.join(root, 'packages', 'a', 'a.txt'), 'A2\n')
      expect(await all(), said.join('')).toEqual({ 'a#build': 'success', 'b#build': 'success' })
      expect(await readFile(path.join(b, 'out.txt'), 'utf8')).toBe('A2\n')
    },
    TIMEOUT,
  )

  it(
    'with no dependsOn path to that project, the link is refused, naming it, the project and the fix',
    async () => {
      await writeFile(path.join(root, '.gitignore'), '.vx/cache/\nout.txt\n')
      await addProject(root, 'a', {
        config: `export default { tasks: { build: { exec: { command: 'true' }, inputs: { files: ['a.txt'] } } } }`,
        files: { 'a.txt': 'A1\n' },
      })
      const b = await addProject(root, 'b', {
        config: `export default { tasks: { build: { exec: { command: 'cat src/a/a.txt > out.txt' }, inputs: { files: ['src/**'] }, outputs: { files: ['out.txt'] }, cache: true } } }`,
      })
      await mkdir(path.join(b, 'src'))
      await symlink('../../a', path.join(b, 'src', 'a'))
      commit('fixture')
      const err = await all().then(
        () => undefined,
        (e: unknown) => e as Error & { code?: string },
      )
      const said_ = `${err?.message ?? ''}${said.join('')}`
      expect(said_).toContain(
        'b#build reads packages/b/src/a in inputs.files, a link into the project a',
      )
      expect(said_).toContain(
        'Depend on a task of a, or take the link back with "!src/a" and name the files in inputs.workspaceFiles ("packages/a")',
      )
    },
    TIMEOUT,
  )

  // The root project's name is `//`: "a link into the project //".
  it(
    "a link into the root project's files names the workspace root, not project //",
    async () => {
      await writeFile(path.join(root, '.gitignore'), '.vx/cache/\nout.txt\n')
      await writeFile(
        path.join(root, 'vx.config.mjs'),
        `export default { tasks: { r: { exec: { command: 'true' } } } }`,
      )
      // Unnamed, the root project is `//`.
      await writeFile(path.join(root, 'package.json'), '{ "private": true }\n')
      await mkdir(path.join(root, 'shared'), { recursive: true })
      await writeFile(path.join(root, 'shared', 's.txt'), 'S\n')
      const b = await addProject(root, 'b', {
        config: `export default { tasks: { build: { exec: { command: 'cat src/s/s.txt > out.txt' }, inputs: { files: ['src/**'] }, outputs: { files: ['out.txt'] }, cache: true } } }`,
      })
      await mkdir(path.join(b, 'src'))
      await symlink('../../../shared', path.join(b, 'src', 's'))
      commit('fixture')
      const err = await all().then(
        () => undefined,
        (e: unknown) => e as Error & { code?: string },
      )
      const said_ = `${err?.message ?? ''}${said.join('')}`
      expect(said_).toContain(
        'b#build reads packages/b/src/s in inputs.files, a link into the workspace root (shared)',
      )
      expect(said_).toContain('Depend on a root task (//#<task>), or take the link back')
    },
    TIMEOUT,
  )

  it(
    'a link among inputs.workspaceFiles still keys what is behind it, in a project too',
    async () => {
      await writeFile(path.join(root, '.gitignore'), '.vx/cache/\nout.txt\n')
      await addProject(root, 'a', {
        config: `export default { tasks: {} }`,
        files: { 'a.txt': 'A1\n' },
      })
      const b = await addProject(root, 'b', {
        config: `export default { tasks: { build: { exec: { command: 'cat ../../ws/a.txt > out.txt' }, inputs: { files: [], workspaceFiles: ['ws'] }, outputs: { files: ['out.txt'] }, cache: true } } }`,
      })
      await symlink('packages/a', path.join(root, 'ws'))
      commit('fixture')
      expect((await all())['b#build'], said.join('')).toBe('success')
      expect((await all())['b#build']).toBe('cache-hit')
      await writeFile(path.join(root, 'packages', 'a', 'a.txt'), 'A2\n')
      expect((await all())['b#build'], said.join('')).toBe('success')
      expect(await readFile(path.join(b, 'out.txt'), 'utf8')).toBe('A2\n')
    },
    TIMEOUT,
  )
})

it("each project a chain folds is made real once, however many tasks' links ask", async () => {
  // Per link per task under its own: 200 linked projects spent 190 ms here.
  const dirs = await Promise.all(
    Array.from({ length: 12 }, async (_, i) => {
      const dir = path.join(root, 'packages', `p${i}`)
      await mkdir(dir, { recursive: true })
      await symlink('../../shared', path.join(dir, 'shared'))
      return dir
    }),
  )
  setLinkBounds(root, [], (id) => {
    const i = Number(id)
    const deps = i > 0 ? [String(i - 1)] : []
    return {
      projectDir: dirs[i]!,
      deps,
      order: deps,
      defaultBuild: false,
      config: { inputs: { files: ['shared/**'] }, outputs: { files: ['shared/**'] } },
    }
  })
  const reals = spyOn(fs, 'realpathSync')
  try {
    for (const [i, dir] of dirs.entries())
      await behindLink(path.join(dir, 'shared'), async () => 'x', String(i))
    // Its own link asks for its folder too, a set number of times.
    const first = reals.mock.calls.filter(([p]) => p === dirs[0]).length
    const last = reals.mock.calls.filter(([p]) => p === dirs.at(-1)).length
    expect(first).toBeLessThanOrEqual(last)
    expect(last).toBeGreaterThan(0)
  } finally {
    reals.mockRestore()
  }
})

/** Packages that link `shared`, each with its own outputs, and one inside it. */
async function sharers(outputs: readonly (readonly string[])[]): Promise<string[]> {
  await mkdir(path.join(root, 'shared', 'd', 'inner'), { recursive: true })
  await writeFile(path.join(root, 'shared', 'd', 'y.js'), 'Y\n')
  await writeFile(path.join(root, 'shared', 'd', 'inner', 'z.txt'), 'Z\n')
  const dirs = await Promise.all(
    outputs.map(async (_, i) => {
      const dir = path.join(root, 'packages', `p${i}`)
      await mkdir(dir, { recursive: true })
      await symlink('../../shared', path.join(dir, 'gen'))
      return dir
    }),
  )
  return dirs
}

const readsOf = (dir: string): { digest: (f: string) => Promise<string>; asked: string[] } => {
  const asked: string[] = []
  return {
    asked,
    digest: async (f) => {
      asked.push(path.relative(dir, f))
      return fs.lstatSync(f).isSymbolicLink()
        ? `120000:${fs.readlinkSync(f)}`
        : fs.readFileSync(f, 'utf8')
    },
  }
}

it('up-front keys read a folder many packages link once', async () => {
  const dirs = await sharers(Array.from({ length: 20 }, () => ['dist/**']))
  bound(
    dirs,
    dirs.map(() => ['dist/**']),
    [],
  )
  const { asked, digest } = readsOf(fs.realpathSync(root))
  const lists = spyOn(fs, 'readdirSync')
  const done = readLinksOnce(root)
  try {
    const keys = await Promise.all(
      dirs.map((d, i) => behindLink(path.join(d, 'gen'), digest, String(i))),
    )
    expect(new Set(keys).size).toBe(1)
    expect(asked.toSorted()).toEqual(['shared/d/inner/z.txt', 'shared/d/y.js', 'shared/x.txt'])
    expect(lists.mock.calls.length).toBe(3)
    // Read for good, an edit once tasks run would key the old bytes.
    done()
    await writeFile(path.join(root, 'shared', 'x.txt'), 'V2\n')
    expect(await behindLink(path.join(dirs[0]!, 'gen'), digest, '0')).not.toBe(keys[0]!)
  } finally {
    done()
    lists.mockRestore()
  }
})

it(
  'a run with nothing to do and its plan list a folder many packages link once',
  async () => {
    const config = `export default { tasks: { build: { exec: { command: 'echo 1 > out.txt' },
      inputs: { files: ['src/**'] }, outputs: { files: ['out.txt'] }, cache: true } } }`
    for (let i = 0; i < 12; i++) {
      const dir = await addProject(root, `k${i}`, { config })
      await mkdir(path.join(dir, 'src'), { recursive: true })
      await symlink('../../../shared', path.join(dir, 'src', 'shared'))
    }
    commit('one')
    const opts = { cwd: root, tasks: ['build'], log: logger }
    await run(opts)
    const shared = fs.realpathSync(path.join(root, 'shared'))
    const lists = spyOn(fs, 'readdirSync')
    const listed = (): number => lists.mock.calls.filter(([p]) => p === shared).length
    try {
      const warm = await run(opts)
      expect(warm.outcomes.every((o) => o.status !== 'success')).toBe(true)
      expect(listed()).toBe(1)
      lists.mockClear()
      await planRun(opts)
      expect(listed()).toBe(1)
    } finally {
      lists.mockRestore()
    }
    // One edit behind it is an edit to each.
    await writeFile(path.join(root, 'shared', 'x.txt'), 'V2\n')
    expect((await run(opts)).outcomes.every((o) => o.status === 'success')).toBe(true)
  },
  TIMEOUT,
)

it(
  'a build looks at each file behind its link once a check: its key, its command, its save',
  async () => {
    await writeFile(path.join(root, 'shared', 'y.txt'), 'Y\n')
    await project('src/shared/x.txt')
    await symlink('../../../shared', path.join(app, 'src', 'shared'))
    commit('one')
    const file = path.join(fs.realpathSync(root), 'shared', 'y.txt')
    const calls: string[] = []
    // A file written a moment ago is read again on purpose.
    await Bun.sleep(FILE_HASH_RACY_MS + 20)
    const stats = [spyOn(fs, 'lstatSync'), spyOn(fs, 'statSync')]
    try {
      const built = await run({ cwd: root, tasks: ['build'], log: logger })
      expect(statusOf(built)).toBe('success')
      for (const s of stats) for (const [p] of s.mock.calls) if (p === file) calls.push(String(p))
    } finally {
      for (const s of stats) s.mockRestore()
    }
    // Eight before: the key folded it twice, and each stamp was a look of its own.
    expect(calls.length).toBe(3)
    expect(statusOf(await run({ cwd: root, tasks: ['build'], log: logger }))).not.toBe('success')
  },
  TIMEOUT,
)

it.each([
  ['nothing left out', false, []],
  ['a link in the folder', true, []],
  ['a project in the folder', false, ['shared/d/inner']],
  ['the folder in a project', false, ['shared']],
])('a shared read keys as each task reads for itself: %s', async (_name, inside, projects) => {
  // What a task leaves out behind the link is its own.
  const outputs = [
    ['dist/**'],
    ['gen/**/*.js'],
    ['gen/d'],
    ['./gen/d/**', '!gen/d/inner/**'],
    ['{dist,gen/d}/**'],
    ['**/*.txt'],
    ['gen'],
    ['dist/**'],
  ]
  const dirs = await sharers(outputs)
  if (inside) await symlink('d/y.js', path.join(root, 'shared', 'l'))
  bound(dirs, outputs, projects)
  const { digest } = readsOf(root)
  const keysNow = (): Promise<string[]> =>
    Promise.all(dirs.map((d, i) => behindLink(path.join(d, 'gen'), digest, String(i))))
  const alone = await keysNow()
  const done = readLinksOnce(root)
  try {
    expect(await keysNow()).toEqual(alone)
  } finally {
    done()
  }
  expect(alone[0]).toBe(alone.at(-1)!)
  expect(new Set(alone).size).toBeGreaterThan(2)
})

/** Bounds of one task a package; `projects` are folders another project holds, its files declared. */
function bound(
  dirs: readonly string[],
  outputs: readonly (readonly string[])[],
  projects: readonly string[],
): void {
  const others = projects.map((p) => path.join(root, p))
  setLinkBounds(
    root,
    [...dirs, ...others].map((dir) => ({ name: path.basename(dir), dir })),
    (id) => {
      const other = id.startsWith('other')
      return {
        projectDir: other ? others[Number(id.slice(5))]! : dirs[Number(id)]!,
        deps: other ? [] : others.map((_, i) => `other${i}`),
        order: [],
        defaultBuild: false,
        config: other
          ? { inputs: { files: ['inner/**', 'z.txt'] } }
          : {
              // Named by the workspace alone, a link has no project boundary.
              inputs: { files: [], workspaceFiles: ['packages/**'] },
              outputs: { files: outputs[Number(id)]! },
            },
      }
    },
  )
}

// vx fills an uncached library's folder again on each run, so the folder's time
// was always new, and everything above the package with the link ran each run.
it.each([
  ['the library', '../../lib/gen', false],
  ['a link at the root', '../../../gen', false],
  ['the library, in a workspace behind a link', '../../lib/gen', true],
])(
  'a package over one that links to an uncached library, through %s, is built once',
  async (_, to, behind) => {
    const project = (name: string, command: string, more: string): Promise<string> =>
      addProject(root, name, {
        files: { own: name },
        config: `export default { tasks: { build: { exec: { command: '${command}' }, ${more} } } }`,
      })
    const lib = await project(
      'lib',
      'mkdir -p gen && cp own gen/t',
      `inputs: { files: ['own'] }, outputs: { files: ['gen/**'] }`,
    )
    const over = (dep: string): string =>
      `dependsOn: ['${dep}#build'], inputs: { files: ['own', 'src/**'] }, outputs: { files: ['out.txt'] }, cache: true`
    const ui = await project('ui', 'cat own src/gen/t > out.txt', over('lib'))
    const top = await project('top', 'cat own ../ui/out.txt > out.txt', over('ui'))
    await mkdir(path.join(ui, 'src'))
    await symlink(to, path.join(ui, 'src/gen'))
    await symlink('packages/lib/gen', path.join(root, 'gen'))
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\nout.txt\npackages/lib/gen\n')
    const cwd = behind ? path.join(root, 'here') : root
    if (behind) await symlink('.', cwd)
    commit('all')
    const ran = async (): Promise<string[]> => {
      const r = await run({ cwd, tasks: ['top#build'], log: logger })
      return r.outcomes.filter((o) => o.status === 'success').map((o) => o.node.projectName)
    }
    expect((await ran()).toSorted()).toEqual(['lib', 'top', 'ui'])
    expect(await ran()).toEqual(['lib'])
    await writeFile(path.join(top, 'own'), 'edited')
    expect((await ran()).toSorted()).toEqual(['lib', 'top'])
    expect(await ran()).toEqual(['lib'])
    await writeFile(path.join(lib, 'own'), 'edited')
    expect((await ran()).toSorted()).toEqual(['lib', 'top', 'ui'])
    expect(await readFile(path.join(top, 'out.txt'), 'utf8')).toBe('editeduiedited')
  },
  TIMEOUT,
)

it(
  'the last file behind a link, deleted while a task may write there, is no saved build',
  async () => {
    const project = (name: string, command: string, more: string): Promise<string> =>
      addProject(root, name, {
        files: { own: name },
        config: `export default { tasks: { build: {
          exec: { command: '${command}' }, inputs: { files: ['own', 'src/**'] }, ${more} } } }`,
      })
    const saved = `outputs: { files: ['out.txt'] }, cache: true`
    const ui = await project('ui', 'cat own src/hand/f > out.txt', saved)
    // Stands for the person who deletes the file, while a task runs that may
    // write beside it. It fails: it leaves nothing there.
    await project(
      'rm',
      'rm ../../hand/f',
      `dependsOn: ['ui#build'], outputs: { files: [], workspaceFiles: ['hand/m*'], clean: false }`,
    )
    const top = await project(
      'top',
      'sleep 0.5; cat own ../ui/out.txt > out.txt',
      `dependsOn: ['ui#build'], ${saved}`,
    )
    await mkdir(path.join(root, 'hand'))
    await writeFile(path.join(root, 'hand/f'), 'by hand')
    await mkdir(path.join(ui, 'src'))
    await symlink('../../../hand', path.join(ui, 'src/hand'))
    commit('all')
    await run({ cwd: root, tasks: ['top#build', 'rm#build'], log: logger })
    expect(await readFile(path.join(top, 'out.txt'), 'utf8')).toBe('topuiby hand')
    expect(said.filter((l) => l.includes('top#build') && l.includes('not saved'))).toHaveLength(1)
  },
  TIMEOUT,
)
