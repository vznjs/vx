// A symlinked input keys the content behind it (linked-inputs.test.ts), so
// `--affected` must select its project when that content changes: the diff
// names the target, never the link. A target git cannot diff (outside the
// workspace, or git-ignored) is affected on every run.

import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { affectedChanges } from '../src/workspace/affected.js'
import type { ProjectMeta } from '../src/workspace/workspace.js'
import { lock } from './helpers/orchestrator.js'
import { addProject, gitIn, makeWorkspace } from './helpers/workspace.js'

const CORE_BIN = path.resolve(import.meta.dir, '..', 'src', 'bin.ts')

let root: string
let outside: string
let projects: ProjectMeta[]

beforeEach(async () => {
  root = await makeWorkspace({ prefix: 'vx-affected-linked-' })
  outside = await mkdtemp(path.join(os.tmpdir(), 'vx-affected-linked-outside-'))
  await mkdir(path.join(root, 'shared', 'd'), { recursive: true })
  await writeFile(path.join(root, 'shared', 'x.txt'), 'V1\n')
  await writeFile(path.join(root, 'shared', 'd', 'y.txt'), 'Y1\n')
  await writeFile(path.join(root, '.gitignore'), 'secret.txt\n')
  await writeFile(path.join(outside, 'o.txt'), 'O1\n')
  for (const name of ['a', 'b']) {
    await mkdir(path.join(root, 'packages', name, 'src'), { recursive: true })
    await writeFile(path.join(root, 'packages', name, 'src', 'own.txt'), name)
  }
  projects = ['a', 'b'].map((name) => ({
    name,
    dir: path.join(root, 'packages', name),
    configPath: null,
  }))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
  await rm(outside, { recursive: true, force: true })
})

function commit(): void {
  gitIn(root)('add', '-A')
  gitIn(root)('commit', '-q', '-m', 'c')
}

const changes = () => affectedChanges({ workspaceRoot: root, since: 'HEAD', projects })

describe('--affected and a symlinked input', () => {
  it('an edit behind a file link selects the link, as a path of its project', async () => {
    await symlink('../../../shared/x.txt', path.join(root, 'packages/a/src/x.txt'))
    commit()
    expect([...(await changes()).projects]).toEqual([])
    await writeFile(path.join(root, 'shared', 'x.txt'), 'V2\n')
    const c = await changes()
    expect([...c.projects]).toEqual(['a'])
    expect(c.paths.get('a')).toEqual(['src/x.txt'])
  })

  it('an edit, or a new file, behind a directory link selects the link', async () => {
    await symlink('../../../shared/d', path.join(root, 'packages/a/src/d'))
    commit()
    await writeFile(path.join(root, 'shared', 'd', 'y.txt'), 'Y2\n')
    expect((await changes()).paths.get('a')).toEqual(['src/d'])
    gitIn(root)('checkout', '-q', '--', '.')
    await writeFile(path.join(root, 'shared', 'd', 'new.txt'), 'N\n')
    expect((await changes()).paths.get('a')).toEqual(['src/d'])
  })

  // Only where a link ends was compared with the diff: a build that reads
  // through a link behind it was left out, and CI passed having tested nothing.
  it('an edit behind a link inside a linked folder selects the outer link', async () => {
    await symlink('../x.txt', path.join(root, 'shared/d/inner.txt'))
    await symlink('../../../shared/d', path.join(root, 'packages/a/src/d'))
    await symlink('../../../shared/d', path.join(root, 'packages/b/src/d'))
    commit()
    expect([...(await changes()).projects]).toEqual([])
    await writeFile(path.join(root, 'shared', 'x.txt'), 'V2\n')
    const c = await changes()
    expect([c.paths.get('a'), c.paths.get('b')]).toEqual([['src/d'], ['src/d']])
  })

  it('a link on the way moved to another folder selects the link that passes it', async () => {
    await mkdir(path.join(root, 'shared/e'))
    await writeFile(path.join(root, 'shared/e/y.txt'), 'Y1\n')
    await symlink('d', path.join(root, 'shared/current'))
    await symlink('../../../shared/current', path.join(root, 'packages/a/src/cfg'))
    await symlink('../../../shared/current/y.txt', path.join(root, 'packages/b/src/y.txt'))
    commit()
    await rm(path.join(root, 'shared/current'))
    await symlink('e', path.join(root, 'shared/current'))
    const c = await changes()
    expect([c.paths.get('a'), c.paths.get('b')]).toEqual([['src/cfg'], ['src/y.txt']])
  })

  // The link did not change, and its target is no longer there to look at.
  it('a deleted or renamed target selects the link', async () => {
    await symlink('../../../shared/x.txt', path.join(root, 'packages/a/src/x.txt'))
    await symlink('../../../shared/d', path.join(root, 'packages/b/src/d'))
    // CONTROL: led nowhere before.
    await symlink('../../../shared/no.txt', path.join(root, 'packages/a/src/no.txt'))
    commit()
    const seen = async () => {
      const c = await changes()
      gitIn(root)('reset', '-q', '--hard')
      return [c.paths.get('a'), c.paths.get('b')]
    }
    await rm(path.join(root, 'shared/x.txt'))
    expect(await seen()).toEqual([['src/x.txt'], undefined])
    gitIn(root)('mv', 'shared/x.txt', 'shared/z.txt')
    expect(await seen()).toEqual([['src/x.txt'], undefined])
    await rm(path.join(root, 'shared/d'), { recursive: true })
    expect(await seen()).toEqual([undefined, ['src/d']])
    gitIn(root)('mv', 'shared', 'moved')
    expect(await seen()).toEqual([['src/x.txt'], ['src/d']])
  })

  it('a link above the target deleted, or led nowhere, selects the link', async () => {
    await symlink('d', path.join(root, 'shared/cur'))
    await symlink('../../../shared/cur/y.txt', path.join(root, 'packages/a/src/y.txt'))
    await symlink('../../../shared/cur', path.join(root, 'packages/b/src/d'))
    commit()
    await rm(path.join(root, 'shared/cur'))
    const gone = await changes()
    expect([gone.paths.get('a'), gone.paths.get('b')]).toEqual([['src/y.txt'], ['src/d']])
    await symlink('v2', path.join(root, 'shared/cur'))
    const moved = await changes()
    expect([moved.paths.get('a'), moved.paths.get('b')]).toEqual([['src/y.txt'], ['src/d']])
    // `src/d/**` is below it.
    expect([...(moved.dirLinksIn?.get('b') ?? [])]).toEqual(['src/d'])
  })

  // `src/d/**` read files there before, and a config's globs match below no
  // plain file or folder.
  describe('a link to a folder that leads to one no more is a folder to a glob', () => {
    const at = (p: string) => path.join(root, p)
    const linkNow = async (to: string, p: string) => {
      await rm(at(p))
      await symlink(to, at(p))
    }
    it.each<[string, string[], () => Promise<unknown>]>([
      [
        'replaced by a file',
        ['src/d'],
        async () => {
          await rm(at('packages/a/src/d'))
          await writeFile(at('packages/a/src/d'), 'f')
        },
      ],
      [
        'replaced by a folder',
        ['src/d'],
        async () => {
          await rm(at('packages/a/src/d'))
          await mkdir(at('packages/a/src/d'))
          await writeFile(at('packages/a/src/d/z.txt'), 'z')
        },
      ],
      ['pointed at a file', ['src/d'], () => linkNow('../../../shared/x.txt', 'packages/a/src/d')],
      ['pointed at a file on the way', ['src/way'], () => linkNow('x.txt', 'shared/cur')],
      [
        'its folder replaced by a file',
        ['src/d', 'src/way'],
        async () => {
          await rm(at('shared/d'), { recursive: true })
          await writeFile(at('shared/d'), 'f')
        },
      ],
      // CONTROL: a link to a file never held anything.
      ['a file link moved', [], () => linkNow('../../../shared/d/y.txt', 'packages/a/src/x.txt')],
      ['a file link moved on the way', [], () => linkNow('d/y.txt', 'shared/file')],
    ])('%s', async (_, want, change) => {
      await symlink('d', at('shared/cur'))
      await symlink('x.txt', at('shared/file'))
      await symlink('../../../shared/d', at('packages/a/src/d'))
      await symlink('../../../shared/cur', at('packages/a/src/way'))
      await symlink('../../../shared/x.txt', at('packages/a/src/x.txt'))
      await symlink('../../../shared/file', at('packages/a/src/file'))
      commit()
      await change()
      gitIn(root)('add', '-A')
      const c = await changes()
      expect([...c.projects]).toEqual(['a'])
      expect([...(c.dirLinksIn?.get('a') ?? [])].sort()).toEqual(want)
    })

    it('out of the repository, where its base says nothing', async () => {
      await symlink(outside, at('packages/a/src/d'))
      commit()
      await linkNow('../../../shared/x.txt', 'packages/a/src/d')
      expect([...((await changes()).dirLinksIn?.get('a') ?? [])]).toEqual(['src/d'])
    })
  })

  it('a link the disk refuses to follow counts as changed', async () => {
    // Any error but "leads nowhere": a name too long is one no user or disk changes.
    await symlink('n'.repeat(300), path.join(root, 'packages/a/src/y.txt'))
    commit()
    expect((await changes()).paths.get('a')).toEqual(['src/y.txt'])
  })

  it('a link to a target git cannot diff is affected every run', async () => {
    await writeFile(path.join(root, 'secret.txt'), 'S\n')
    await symlink(path.join(outside, 'o.txt'), path.join(root, 'packages/a/src/o.txt'))
    await symlink('../../../secret.txt', path.join(root, 'packages/b/src/s.txt'))
    commit()
    const c = await changes()
    expect([...c.projects].sort()).toEqual(['a', 'b'])
    expect(c.paths.get('a')).toEqual(['src/o.txt'])
    expect(c.paths.get('b')).toEqual(['src/s.txt'])
  })

  // The target reached `git ls-files` as a pathspec: `:x` is pathspec magic,
  // matched nothing, and the ignored target read as one git diffs.
  it('an ignored target whose name is pathspec magic is affected every run', async () => {
    await writeFile(path.join(root, '.gitignore'), 'secret.txt\n/:gen/\n')
    await mkdir(path.join(root, ':gen'))
    await writeFile(path.join(root, ':gen', 'x.txt'), 'G\n')
    await symlink('../../../:gen', path.join(root, 'packages/a/src/gen'))
    commit()
    expect([...(await changes()).projects]).toEqual(['a'])
  })

  // Control: a dangling link, and a link whose target did not change, select nothing.
  it('a dangling link, or an unchanged target, selects nothing', async () => {
    await symlink('../nowhere.txt', path.join(root, 'packages/a/src/gone.txt'))
    await symlink('../../../shared/x.txt', path.join(root, 'packages/b/src/x.txt'))
    commit()
    await writeFile(path.join(root, 'shared', 'd', 'y.txt'), 'Y2\n')
    expect([...(await changes()).projects]).toEqual([])
  })
})

// A run's --affected took its links from the enumeration's TRUSTED OIDs, and
// a link git's stat cannot vouch for has none: a fresh checkout's files share
// the index's second, and `core.checkStat=minimal` drops them all. The link
// was then no link, so an edit behind it selected nothing while its key moved.
it('a run selects an edit behind a link whose index OID is not trusted', async () => {
  await addProject(root, 'c', {
    config:
      "export default { tasks: { build: { exec: { command: 'true' }, inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true } } }\n",
    files: { 'src/own.txt': 'c' },
  })
  await symlink('../../../shared/x.txt', path.join(root, 'packages/c/src/x.txt'))
  gitIn(root)('config', 'core.checkStat', 'minimal')
  await lock(root)
  commit()
  await writeFile(path.join(root, 'shared', 'x.txt'), 'V2\n')
  const p = Bun.spawnSync({
    cmd: [
      process.execPath,
      CORE_BIN,
      'run',
      'build',
      '--affected=HEAD',
      '--dry',
      '--format',
      'json',
    ],
    cwd: root,
    env: { ...process.env, NO_COLOR: '1' },
  })
  expect(p.stderr.toString()).toBe('')
  const plan = JSON.parse(p.stdout.toString()) as { tasks: { id: string }[] }
  expect(plan.tasks.map((t) => t.id)).toEqual(['c#build'])
})

// A setup step makes the link on every machine, so git ignores it: no listing
// of git's names it, while the key reads through it.
it('a run selects an edit behind a git-ignored link its inputs name', async () => {
  const config = (files: string) =>
    `export default { tasks: { build: { exec: { command: 'true' }, inputs: { files: [${files}] }, outputs: { files: [] }, cache: true } } }\n`
  for (const [name, files] of [
    ['c', "'src/own.txt', 'src/made.txt'"],
    ['d', "'src/own.txt', 'made/x.txt'"],
    // CONTROL: the same link, not named.
    ['e', "'src/own.txt'"],
    // A folder on the way that is the link, or a link a wildcard finds.
    ['f', "'made/v/x.txt'"],
    ['g', "'made/v/**'"],
    ['h', "'{src,made}/**'"],
    ['i', "'made/*.txt'"],
    ['j', "'made/v/d/**'"],
    // Its own link leads to another file git ignores: no diff says it moved.
    ['k', "'made/own/**'"],
  ] as const) {
    await addProject(root, name, { config: config(files), files: { 'src/own.txt': name } })
    await symlink('../../../shared/x.txt', path.join(root, `packages/${name}/src/made.txt`))
    await mkdir(path.join(root, `packages/${name}/made`))
    await symlink('../../../shared/x.txt', path.join(root, `packages/${name}/made/x.txt`))
    await symlink('../../../shared', path.join(root, `packages/${name}/made/v`))
    await mkdir(path.join(root, `packages/${name}/made/own`))
    await writeFile(path.join(root, `packages/${name}/made/own/a.txt`), 'A')
    await symlink('a.txt', path.join(root, `packages/${name}/made/own/latest`))
  }
  // A folder git does not ignore, holding ignored links alone, is read from disk too.
  for (const [name, files] of [
    ['l', "'only/**'"],
    ['m', "'only/deep/*'"],
  ] as const) {
    await addProject(root, name, { config: config(files) })
    await mkdir(path.join(root, `packages/${name}/only/deep`), { recursive: true })
    await symlink('../../../../shared/d', path.join(root, `packages/${name}/only/deep/in`))
    // Git lists no empty folder.
    await mkdir(path.join(root, `packages/${name}/only/deep/tmp`))
  }
  await writeFile(path.join(root, '.gitignore'), 'made.txt\nmade/\nin\n')
  await lock(root)
  commit()
  const affected = () => {
    const p = Bun.spawnSync({
      cmd: [
        process.execPath,
        CORE_BIN,
        'run',
        'build',
        '--affected=HEAD',
        '--dry',
        '--format',
        'json',
      ],
      cwd: root,
      env: { ...process.env, NO_COLOR: '1' },
    })
    expect(p.exitCode, p.stderr.toString()).toBe(0)
    return (JSON.parse(p.stdout.toString()) as { tasks: { id: string }[] }).tasks.map((t) => t.id)
  }
  expect(affected()).toEqual([])
  await writeFile(path.join(root, 'shared', 'd', 'y.txt'), 'Y2\n')
  // `f`, and `j` below, name a part of the folder behind the link: any edit there counts.
  expect(affected()).toEqual(['f#build', 'g#build', 'h#build', 'j#build', 'l#build', 'm#build'])
  gitIn(root)('checkout', '-q', '--', '.')
  await writeFile(path.join(root, 'shared', 'x.txt'), 'V2\n')
  expect(affected()).toEqual([
    'c#build',
    'd#build',
    'f#build',
    'g#build',
    'h#build',
    'i#build',
    'j#build',
  ])
})

// `dist -> build`, `build` git-ignored, under the task's own `dist/**`: the
// key reads the link's target string alone, but `--affected` counted the
// build behind it as a change, so it picked the task on every run.
it("a build behind a link the task's own outputs spell selects nothing", async () => {
  await addProject(root, 'c', {
    config:
      "export default { tasks: { build: { exec: { command: 'true' }, inputs: { files: ['**', '!build/**'] }, outputs: { files: ['dist/**'] }, cache: true } } }\n",
    files: { 'src/own.txt': 'c' },
  })
  await writeFile(path.join(root, '.gitignore'), 'secret.txt\nbuild/\n')
  await mkdir(path.join(root, 'packages/c/build'))
  await writeFile(path.join(root, 'packages/c/build/o.txt'), 'O\n')
  await symlink('build', path.join(root, 'packages/c/dist'))
  await lock(root)
  commit()
  const plan = (since: string): string[] => {
    const p = Bun.spawnSync({
      cmd: [
        process.execPath,
        CORE_BIN,
        'run',
        'build',
        `--affected=${since}`,
        '--dry',
        '--format',
        'json',
      ],
      cwd: root,
      env: { ...process.env, NO_COLOR: '1' },
    })
    const out = p.stdout.toString()
    return out.trim() === ''
      ? []
      : (JSON.parse(out) as { tasks: { id: string }[] }).tasks.map((t) => t.id)
  }
  expect(plan('HEAD')).toEqual([])
  // A source edit, and a retargeted link, still select it.
  await writeFile(path.join(root, 'packages/c/src/own.txt'), 'c2')
  expect(plan('HEAD')).toEqual(['c#build'])
  gitIn(root)('checkout', '-q', '--', '.')
  await rm(path.join(root, 'packages/c/dist'))
  await symlink('src', path.join(root, 'packages/c/dist'))
  expect(plan('HEAD')).toEqual(['c#build'])
})
