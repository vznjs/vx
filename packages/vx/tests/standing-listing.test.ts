// An uncached command may write anything in its project, so the project's file
// list is dropped after it. git was asked again once per package on every run,
// 1,000 times in 1,000 packages; a list no name moved under is kept instead.

import { chmod, mkdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, spyOn } from 'bun:test'
import { GitFilesCache, populateGitFilesCache, runGitLsFiles } from '../src/cache/git-inputs.js'
import { listInputsAhead } from '../src/cache/inputs.js'
import { skipAsRoot } from './helpers/nonroot-gate.js'
import { addProject, git, gitInitCommit, makeWorkspace } from './helpers/workspace.js'

let root = ''
let app = ''
let cache: GitFilesCache

beforeEach(async () => {
  root = await makeWorkspace({ prefix: 'vx-standing-' })
  await writeFile(path.join(root, '.gitignore'), '*.log\ngen/\n')
  app = await addProject(root, 'app', {
    files: {
      'src/a.ts': 'a',
      'src/deep/b.ts': 'b',
      'src/deep/.gitignore': '*.js\n',
      'src/deep/c.js': 'hidden',
      'gen/out.ts': 'made',
      'logs/x.log': 'x',
      ...Object.fromEntries(
        ['src', 'ruled'].flatMap((d) => [
          [`gen/${d}/a.ts`, 'a'],
          [`gen/${d}/deep/b.ts`, 'b'],
        ]),
      ),
      'gen/src/deep/.gitignore': '*.js\n',
      'gen/src/deep/new.ts': 'new',
      'gen/ruled/deep/.gitignore': 'b.ts\n',
    },
  })
  gitInitCommit(root)
  // Past the clock grain a listing cannot see behind.
  await Bun.sleep(150)
  cache = new GitFilesCache()
  await populateGitFilesCache(root, [app], cache)
  await Bun.sleep(30)
})
afterEach(() => rm(root, { recursive: true, force: true }))

/** The list after a command that ran `write` in the project, and whether git gave it. */
async function after(write: () => unknown): Promise<{ files: readonly string[]; asked: boolean }> {
  await write()
  cache.delete(app)
  const spawn = spyOn(Bun, 'spawn')
  try {
    await listInputsAhead({
      projectDir: app,
      workspaceRoot: root,
      inputs: { files: ['**'] },
      ownOutputs: [],
      gitFilesCache: cache,
    })
    return { files: cache.get(app)!, asked: spawn.mock.calls.length > 0 }
  } finally {
    spawn.mockRestore()
  }
}
const at = (rel: string): string => path.join(app, rel)

it.each<[string, () => unknown]>([
  ['wrote nothing', () => {}],
  ['edited a file in place', () => writeFile(at('src/a.ts'), 'edited')],
  [
    'left and took back a file of its own',
    async () => {
      await writeFile(at('src/tmp'), '')
      await rm(at('src/tmp'))
    },
  ],
  [
    'made its ignored folder again',
    async () => {
      await rm(at('gen'), { recursive: true })
      await mkdir(at('gen'))
      await writeFile(at('gen/new.ts'), '')
    },
  ],
])('git is not asked again after a command that %s', async (_, write) => {
  const before = cache.get(app)
  for (let i = 0; i < 3; i++) {
    const { files, asked } = await after(write)
    expect(asked).toBe(false)
    expect(files).toEqual(before!)
  }
})

it.each<[string, () => unknown]>([
  ['added a file', () => writeFile(at('src/new.ts'), '')],
  ['added one where only ignored files were', () => writeFile(at('logs/new.ts'), '')],
  ['added a folder', () => mkdir(at('more')).then(() => writeFile(at('more/n.ts'), ''))],
  [
    'moved a folder made before into place, its new file a folder deeper',
    () => rm(at('src'), { recursive: true }).then(() => rename(at('gen/src'), at('src'))),
  ],
  [
    'moved one into place whose own rules hide a file',
    () => rm(at('src'), { recursive: true }).then(() => rename(at('gen/ruled'), at('src'))),
  ],
  ['removed a file', () => rm(at('src/deep/b.ts'))],
  ['renamed one', () => rename(at('src/a.ts'), at('src/z.ts'))],
  [
    'put a link in its place',
    async () => {
      await rm(at('src/deep'), { recursive: true })
      await symlink('..', at('src/deep'))
    },
  ],
  ['changed what git ignores', () => writeFile(at('src/deep/.gitignore'), '')],
  ['changed what git ignores everywhere', () => writeFile(path.join(root, '.gitignore'), 'gen/\n')],
  ['added an ignored file to git', () => git(root, 'add', '-f', 'packages/app/logs/x.log')],
  [
    'changed what git ignores in this clone',
    () => writeFile(path.join(root, '.git/info/exclude'), 'src/a.ts\n'),
  ],
  ['made a repository of a folder', () => git(at('src/deep'), 'init', '-q')],
])("git's own list is read after a command that %s", async (_, write) => {
  const { files, asked } = await after(write)
  expect(asked).toBe(true)
  expect(files).toEqual(runGitLsFiles(app).files)
})

it("git's own list is read once a folder that hid itself shows", async () => {
  await mkdir(at('own'))
  await writeFile(at('own/.gitignore'), '*\n')
  await writeFile(at('own/x.ts'), '')
  await Bun.sleep(150)
  cache = new GitFilesCache()
  await populateGitFilesCache(root, [app], cache)
  await Bun.sleep(30)
  const { files, asked } = await after(() => rm(at('own/.gitignore')))
  expect(asked).toBe(true)
  expect(files).toContain('own/x.ts')
})

it.each<[string, (top: string) => unknown]>([
  ['changed', (top) => writeFile(path.join(top, '.gitignore'), '')],
  ['removed', (top) => rm(path.join(top, '.gitignore'))],
])("git's own list is read once a rule above the workspace is %s", async (_, write) => {
  const top = await makeWorkspace({ prefix: 'vx-standing-top-' })
  try {
    const inner = path.join(top, 'web')
    const project = path.join(inner, 'app')
    await mkdir(path.join(project, 'src'), { recursive: true })
    await writeFile(path.join(project, 'src/a.ts'), '')
    gitInitCommit(top)
    await writeFile(path.join(top, '.gitignore'), '*.gen.ts\n')
    await writeFile(path.join(project, 'src/a.gen.ts'), '')
    await Bun.sleep(150)
    ;[root, app] = [inner, project]
    cache = new GitFilesCache()
    await populateGitFilesCache(root, [app], cache)
    await Bun.sleep(30)
    expect((await after(() => {})).asked).toBe(false)
    const { files, asked } = await after(() => write(top))
    expect(asked).toBe(true)
    expect(files).toEqual(['src/a.gen.ts', 'src/a.ts'])
  } finally {
    await rm(top, { recursive: true, force: true })
  }
})

it("git's own list is read after an edit of the user's ignore file, whichever it is by then", async () => {
  const rules = (name: string): string => path.join(root, '.git', name)
  for (const name of ['one', 'two']) {
    await writeFile(rules(name), 'none\n')
    git(root, 'config', 'core.excludesFile', rules(name))
    await Bun.sleep(150)
    cache = new GitFilesCache()
    await populateGitFilesCache(root, [app], cache)
    await Bun.sleep(30)
    expect((await after(() => {})).asked).toBe(false)
  }
  expect((await after(() => writeFile(rules('two'), 'none\n#\n'))).asked).toBe(true)
})

it("where the user's ignore file lies is read from the config the run has: git is asked of a path it expands only", async () => {
  const spawned = spyOn(Bun, 'spawnSync')
  const configAsked = (): boolean =>
    spawned.mock.calls.some(([o]) => JSON.stringify(o).includes('core.excludesFile'))
  try {
    for (const [value, asks] of [
      [undefined, false],
      ['.git/mine', false],
      ['~/vx-no-such-ignore', true],
    ] as const) {
      if (value !== undefined) git(root, 'config', 'core.excludesFile', value)
      await Bun.sleep(150)
      cache = new GitFilesCache()
      await populateGitFilesCache(root, [app], cache)
      await Bun.sleep(30)
      spawned.mockClear()
      await after(() => {})
      expect([value, configAsked()]).toEqual([value, asks])
    }
  } finally {
    spawned.mockRestore()
  }
})

it.skipIf(skipAsRoot('standing-listing'))(
  "git's log folder the user may not enter is no log, and a switch still shows",
  async () => {
    const logs = path.join(root, '.git', 'logs')
    await chmod(logs, 0)
    try {
      await cache.noteGitMarks(root)
      const since = Date.now()
      expect(cache.switchedSince(since, app)).toBe(false)
      await Bun.sleep(150)
      await writeFile(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/other\n')
      expect(cache.switchedSince(since, app)).toBe(true)
    } finally {
      await chmod(logs, 0o700)
    }
  },
)

it.skipIf(skipAsRoot('standing-listing'))(
  'a settings folder the user may not enter holds no rules, as git has it',
  async () => {
    const closed = path.join(root, '.git', 'closed')
    await mkdir(closed)
    await chmod(closed, 0)
    const was = process.env.XDG_CONFIG_HOME
    process.env.XDG_CONFIG_HOME = closed
    try {
      cache = new GitFilesCache()
      await populateGitFilesCache(root, [app], cache)
      expect((await after(() => {})).files).toEqual([
        'package.json',
        'src/a.ts',
        'src/deep/.gitignore',
        'src/deep/b.ts',
      ])
    } finally {
      if (was === undefined) delete process.env.XDG_CONFIG_HOME
      else process.env.XDG_CONFIG_HOME = was
      await chmod(closed, 0o700)
    }
  },
)
