// A task another machine ran is done once it ran there: its files come to
// this machine meanwhile (`download: 'trailing'`), its dependants there start
// at once, and the run ends only with every file here. Asked only of a task
// nothing on this machine reads before then (`trailable`).
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'bun:test'
import { Cache, GitFilesCache, type ListedAtStart } from '../src/cache/index.js'
import type { TaskNode } from '../src/graph/index.js'
import { computeTaskHash, createHashCache } from '../src/orchestrator/task-hash.js'
import { lateKeys, trailable, TrailingOutputs } from '../src/orchestrator/trailing-outputs.js'
import { localWorkspaceSource } from './helpers/local-workspace.js'
import { pluginSource } from './helpers/plugin.js'
import { addProject, makeWorkspace } from './helpers/workspace.js'

const node = (id: string, deps: string[], config: object): [string, TaskNode] => [
  id,
  { id, deps, config } as unknown as TaskNode,
]
const cmd = { exec: { command: 'x' } }

const all = () => true
const none = () => false

describe('trailable', () => {
  it('is an uncached task on another machine whose dependants read nothing here', () => {
    const nodes = new Map([
      node('make', [], cmd),
      node('use', ['make'], cmd),
      node('group', ['use'], {}),
    ])
    expect([...trailable(nodes, none, all)].sort()).toEqual(['make', 'use'])
  })
  it('is no server or task placed here, and a cached task as an uncached one', () => {
    const nodes = new Map([
      node('cached', [], { ...cmd, cache: true }),
      node('server', [], { exec: { command: 'x', persistent: {} } }),
      node('here', [], cmd),
    ])
    expect([...trailable(nodes, none, (id) => id !== 'here')]).toEqual(['cached'])
  })
  it('is no task with a dependant, however far, that runs here', () => {
    const nodes = new Map([
      node('make', [], cmd),
      node('mid', ['make'], cmd),
      node('here', ['mid'], cmd),
    ])
    expect([...trailable(nodes, none, (id) => id !== 'here')]).toEqual([])
  })
  // Released early, the dependant wrote into `make`'s folder before `make`'s
  // save took it from this disk: the entry held the dependant's files.
  it('is no task a dependant adds to (exclusiveOutputs: false)', () => {
    const nodes = new Map([node('make', [], cmd), node('use', ['make'], cmd)])
    nodes.get('make')!.outputsAddedToBy = ['dist/**']
    nodes.get('use')!.addsToOutputsOf = ['make']
    expect([...trailable(nodes, none, all)]).toEqual(['use'])
  })
  it('is no task with a dependant whose key is still to be taken from files', () => {
    const keyed = { ...cmd, inputs: { files: ['src/**'] } }
    const nodes = new Map([node('make', [], cmd), node('use', ['make'], keyed)])
    expect([...trailable(nodes, none, all)]).toEqual(['use'])
    // Its key already taken: nothing of it reads this disk after `make`.
    expect([...trailable(nodes, (id) => id === 'use', all)].sort()).toEqual(['make', 'use'])
  })
})

// A key taken while another task's files land must read none of them: half
// landed, or the last build's still there, they would name an old result.
describe('trailable below a key still to be taken', () => {
  const git: ListedAtStart = { links: [], loose: [], ignored: ['lib/dist/', 'app/node_modules/'] }
  /** Which of `lib#make`, `lib#gen` and `lib#root` may trail below `app#use`, with `inputs`. */
  const trail = (
    inputs: object,
    listed: ListedAtStart | undefined = git,
    root = '/ws',
  ): string[] => {
    const of = (id: string, deps: string[], config: object): [string, TaskNode] => {
      const projectName = id.slice(0, id.indexOf('#'))
      const projectDir = path.join(root, projectName)
      return [id, { id, projectName, projectDir, deps, config } as unknown as TaskNode]
    }
    const nodes = new Map([
      of('lib#make', [], { ...cmd, outputs: { files: ['dist/**'] } }),
      of('lib#gen', ['lib#make'], { ...cmd, outputs: { files: ['gen/**'] } }),
      of('lib#root', ['lib#gen'], { ...cmd, outputs: { workspaceFiles: ['site/lib/**'] } }),
      of('app#use', ['lib#root'], { exec: { command: 'x', persistent: {} }, inputs }),
    ])
    return [...trailable(nodes, none, all, lateKeys(root, listed))].map((id) => id.slice(4)).sort()
  }
  const every = ['gen', 'make', 'root']

  it('is every task whose files that key can’t read', () => {
    expect(trail({ files: ['src/**', 'package.json', '!src/x'] })).toEqual(every)
    expect(trail({ files: ['{src,test}/**'], env: ['CI'], tasks: [] })).toEqual(every)
    expect(trail({ files: [], workspaceFiles: ['a.json', 'libs/**'] })).toEqual(every)
  })
  it('is no task whose files it may read, and the others still', () => {
    for (const [globs, left] of [
      [['lib/gen/**'], ['make', 'root']],
      [['lib/gen/a/b'], ['make', 'root']],
      [['lib/{src,gen}/v'], ['make', 'root']],
      [['site/*/v'], ['gen', 'make']],
      [['site'], ['gen', 'make']],
    ] as const)
      expect([globs, trail({ files: [], workspaceFiles: globs })]).toEqual([globs, [...left]])
    // An ignored folder lies under these: no telling what they read.
    for (const globs of [['**/*.ts'], ['*/gen/v'], ['**', '!lib/**'], ['lib/**']])
      expect([globs, trail({ files: [], workspaceFiles: globs })]).toEqual([globs, []])
  })
  it('is none where the key holds a command’s answer', () => {
    expect(trail({ files: ['src/**'], runtime: ['node --version'] })).toEqual([])
    expect(trail({ files: ['src/**'], workspaceRuntime: ['cat v'] })).toEqual([])
  })
  it('is none where git lists a link or ignores a path in, over or at a folder it names', () => {
    for (const at of ['app/src/lnk', 'app/src', 'app']) {
      expect([at, trail({ files: ['src/**'] }, { ...git, links: [at] })]).toEqual([at, []])
      expect([at, trail({ files: ['src/**'] }, { ...git, ignored: [at] })]).toEqual([at, []])
      expect([at, trail({ files: ['src/**'] }, { ...git, ignored: [`${at}/`] })]).toEqual([at, []])
    }
    // CONTROL: one elsewhere in the project is not read.
    expect(trail({ files: ['src/**'] }, { ...git, links: ['app/docs', 'app/src2'] })).toEqual(every)
  })
  it('is no task that declares its files through a link', () => {
    expect(trail({ files: ['src/**'] }, { ...git, links: ['lib/gen'] })).toEqual(['make', 'root'])
  })
  it('is none that key reads through a link git does not track', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'vx-late-'))
    try {
      await mkdir(path.join(root, 'app/src'), { recursive: true })
      await writeFile(path.join(root, 'app/src/new'), '')
      await symlink('../../lib/dist', path.join(root, 'app/src/lnk'))
      const loose = ['app/src/new']
      expect(trail({ files: ['src/**'] }, { ...git, loose }, root)).toEqual(every)
      const linked = { ...git, loose: [...loose, 'app/src/lnk'] }
      expect(trail({ files: ['src/**'] }, linked, root)).toEqual([])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  it('is none where git did not say what it lists', () => {
    expect(trail({ files: ['src/**'] }, { ...git, loose: undefined })).toEqual([])
    expect(lateKeys('/ws', undefined)).toBeUndefined()
  })
})

describe('TrailingOutputs', () => {
  it('settles once each is here, and names the lost', async () => {
    const t = new TrailingOutputs()
    let here = false
    t.add(
      'a',
      Bun.sleep(20).then(() => void (here = true)),
    )
    t.add('b', Promise.reject(new Error('gone')))
    await t.settle()
    expect([here, t.lost]).toEqual([true, [{ id: 'b', message: 'gone' }]])
  })
})

// `lateKeys` goes by the links git listed as the run began: a task then made
// `out/current -> ../gen`, and the key folded `gen` before its files came, the
// same for every source of them.
describe('a key taken while files are still coming', () => {
  const taken = async (
    glob: string,
    remembered = false,
  ): Promise<{ early: string; late: string; waited: boolean }> => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'vx-late-key-'))
    Bun.spawnSync(['git', 'init', '-q'], { cwd: root })
    await mkdir(path.join(root, 'out'))
    await writeFile(path.join(root, 'out/page'), 'page')
    await symlink('../gen', path.join(root, 'out/current'))
    const cache = new Cache(path.join(root, '.vx-cache'))
    const n: TaskNode = {
      id: 'app#site',
      projectName: 'app',
      projectDir: root,
      taskName: 'site',
      config: { exec: { command: 'x' }, inputs: { files: [glob] }, outputs: { files: [] } },
      deps: [],
      requested: false,
    }
    const link: TaskNode = {
      ...n,
      id: 'app#link',
      taskName: 'link',
      config: { exec: { command: 'x' }, outputs: { files: ['out/**'] } },
    }
    const rows = new Map<string, string>()
    const key = async (trailing?: TrailingOutputs): Promise<string> => {
      const gitFilesCache = new GitFilesCache()
      if (remembered) {
        const listed = ['out/page']
        gitFilesCache.set(root, listed)
        gitFilesCache.noteFilesDigest(root, listed, () => 'digest')
      }
      return computeTaskHash({
        node: n,
        upstream: [{ node: link, status: 'success', exitCode: 0, durationMs: 0, hash: 'h' }],
        workspaceRoot: root,
        cache,
        nestedProjectDirs: [],
        trailing,
        ...(remembered
          ? {
              gitFilesCache,
              hashCache: createHashCache({
                lastKeys: () => new Map(),
                get: (id, probe) => rows.get(`${id}\0${probe}`),
                set: (id, probe, k) => void rows.set(`${id}\0${probe}`, k),
                held: () => rows.size > 0,
              }),
            }
          : {}),
      })
    }
    try {
      // Its key with the files not there, as an earlier look remembered it.
      if (remembered) {
        await key()
        expect(rows.size).toBe(1)
      }
      let landed = false
      const trailing = new TrailingOutputs()
      trailable(
        new Map([
          [link.id, link],
          [n.id, { ...n, deps: [link.id] }],
        ]),
        none,
        all,
        lateKeys(root, { links: [], loose: [], ignored: [] }),
        (id) => trailing.readLate.add(id),
      )
      trailing.add(
        'gen',
        Bun.sleep(300).then(async () => {
          await mkdir(path.join(root, 'gen'))
          await writeFile(path.join(root, 'gen/x'), 'v2')
          landed = true
        }),
      )
      const early = await key(trailing)
      const waited = landed
      await trailing.settle()
      return { early, late: await key(), waited }
    } finally {
      cache.close()
      await rm(root, { recursive: true, force: true })
    }
  }
  for (const glob of ['out/**', 'out/current/**', 'out/current/x', 'out/*/x', 'out/**/x'])
    it(`waits for them where ${glob} reads through a link the run made`, async () => {
      const { early, late, waited } = await taken(glob)
      expect([early, waited]).toEqual([late, true])
    })
  it('waits for them where their absence is remembered', async () => {
    const { early, late, waited } = await taken('out/current/x', true)
    expect([early, waited]).toEqual([late, true])
  })
  it('waits for none where it reads no link', async () => {
    const { early, late, waited } = await taken('out/page')
    expect([early, waited]).toEqual([late, false])
  })
})

for (const mode of ['trails', 'key apart', 'ignored link', 'local dependant', 'lost'] as const) {
  it(
    {
      trails:
        'a dependant on another machine starts before the files are here, and the run waits for them',
      'key apart':
        'a dependant whose key is still to be taken, from other files, starts before they are here',
      'ignored link': 'a dependant whose key reads them through a link git ignores waits for them',
      'local dependant':
        'CONTROL: with a dependant that runs here, the task is asked for its files first',
      lost: 'files that never come fail the run',
    }[mode],
    async () => {
      const root = await makeWorkspace({ prefix: 'vx-trailing-' })
      const said = path.join(root, 'said.log')
      try {
        const far = `{ executor() { return {
  name: 'far',
  capabilities: { remote: true },
  execute: async (req) => {
    const { appendFileSync, mkdirSync, writeFileSync } = await import('node:fs')
    appendFileSync(${JSON.stringify(said)}, req.taskId + ' ' + (req.download ?? 'eager') + '\\n')
    const done = { exitCode: 0, durationMs: 1, stdout: '', stderr: '', violations: [] }
    if (!req.taskId.endsWith('#make')) return done
    const land = () => {
      mkdirSync(req.cwd + '/out', { recursive: true })
      writeFileSync(req.cwd + '/out/made.txt', 'M')
      appendFileSync(${JSON.stringify(said)}, 'landed\\n')
    }
    if (req.download !== 'trailing') return land(), done
    const landed = new Promise((ok, no) =>
      setTimeout(() => (${mode === 'lost'} ? no(new Error('the download failed')) : (land(), ok())), 300),
    )
    return { ...done, outputs: { kind: 'trailing', landed } }
  },
} } }`
        await Bun.write(
          path.join(root, '.vx/workspace.mjs'),
          localWorkspaceSource([pluginSource('org/far', far)]),
        )
        await addProject(root, 'tools', {
          config: `export default { tasks: { make: { exec: { command: 'true' }${mode === 'ignored link' ? ", outputs: { files: ['out/**'] }" : ''} } } }`,
        })
        const here = mode === 'local dependant' ? `, remote: false` : ''
        await addProject(root, 'app', {
          config:
            mode === 'key apart' || mode === 'ignored link'
              ? `export default { tasks: { prep: { exec: { command: 'true' }, inputs: { files: ['src/**'] } }, use: { exec: { command: 'true' }, dependsOn: ['prep', 'tools#make'], inputs: { files: ['${mode === 'key apart' ? 'src' : 'lnk'}/**'] }, outputs: { files: [] }, cache: true } } }`
              : `export default { tasks: { use: { exec: { command: 'true'${here} }, dependsOn: ['tools#make'] } } }`,
          files: { 'src/a': 'a', '.gitignore': 'lnk\n' },
        })
        if (mode === 'ignored link')
          await symlink('../tools/out', path.join(root, 'packages/app/lnk'))
        const p = Bun.spawnSync({
          cmd: [
            process.execPath,
            path.resolve(import.meta.dir, 'helpers', 'vx-locked.ts'),
            'run',
            'use',
            '--all',
          ],
          cwd: root,
          stdout: 'pipe',
          stderr: 'pipe',
          env: { ...process.env, NO_COLOR: '1', CI: '' },
        })
        const out = p.stdout.toString() + p.stderr.toString()
        const lines = readFileSync(said, 'utf8')
          .trim()
          .split('\n')
          .filter((l) => !l.startsWith('app#prep'))
        const made = existsSync(path.join(root, 'packages/tools/out/made.txt'))
        if (mode === 'trails' || mode === 'key apart') {
          expect([p.exitCode, out]).toEqual([0, expect.any(String)])
          expect([lines, made]).toEqual([
            ['tools#make trailing', 'app#use trailing', 'landed'],
            true,
          ])
        } else if (mode === 'ignored link') {
          expect([p.exitCode, out]).toEqual([0, expect.any(String)])
          expect(lines).toEqual(['tools#make eager', 'landed', 'app#use trailing'])
        } else if (mode === 'local dependant') {
          expect([p.exitCode, out]).toEqual([0, expect.any(String)])
          expect(lines).toEqual(['tools#make eager', 'landed'])
        } else {
          expect([p.exitCode, lines]).toEqual([1, ['tools#make trailing', 'app#use trailing']])
          expect(out).toContain(
            'tools#make ran, and its files did not come back to this machine: the download failed',
          )
        }
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    30_000,
  )
}

for (const mode of ['saved', 'lost'] as const) {
  it(
    {
      saved:
        'a cached task is done before its files are here, and saved from this disk once they are',
      lost: 'a cached task whose files never come saves nothing',
    }[mode],
    async () => {
      const root = await makeWorkspace({ prefix: 'vx-trailing-cached-' })
      const said = path.join(root, 'said.log')
      try {
        const far = `{ executor() { return {
  name: 'far',
  capabilities: { remote: true },
  execute: async (req) => {
    const { appendFileSync, writeFileSync } = await import('node:fs')
    appendFileSync(${JSON.stringify(said)}, req.taskId + ' ' + (req.download ?? 'eager') + '\\n')
    const done = { exitCode: 0, durationMs: 1, stdout: '', stderr: '', violations: [] }
    if (!req.taskId.endsWith('#make') || req.download !== 'trailing') return done
    const landed = new Promise((ok, no) =>
      setTimeout(() => {
        if (${mode === 'lost'}) return no(new Error('the download failed'))
        writeFileSync(req.cwd + '/made.txt', 'M')
        appendFileSync(${JSON.stringify(said)}, 'landed\\n')
        ok()
      }, 300),
    )
    return { ...done, outputs: { kind: 'trailing', landed } }
  },
} } }`
        await Bun.write(
          path.join(root, '.vx/workspace.mjs'),
          localWorkspaceSource([pluginSource('org/far', far)]),
        )
        await addProject(root, 'tools', {
          config: `export default { tasks: { make: { exec: { command: 'true' }, cache: true, inputs: { files: ['src/**'] }, outputs: { files: ['made.txt'] } } } }`,
          files: { 'src/a.txt': 'a' },
        })
        await addProject(root, 'app', {
          config: `export default { tasks: { use: { exec: { command: 'true' }, dependsOn: ['tools#make'] } } }`,
        })
        const run = () =>
          Bun.spawnSync({
            cmd: [
              process.execPath,
              path.resolve(import.meta.dir, 'helpers', 'vx-locked.ts'),
              'run',
              'use',
              '--all',
            ],
            cwd: root,
            stdout: 'pipe',
            stderr: 'pipe',
            env: { ...process.env, NO_COLOR: '1', CI: '' },
          })
        const first = run()
        const out = first.stdout.toString() + first.stderr.toString()
        const lines = () => readFileSync(said, 'utf8').trim().split('\n')
        const made = path.join(root, 'packages/tools/made.txt')
        if (mode === 'saved') {
          expect([first.exitCode, out]).toEqual([0, expect.any(String)])
          expect(lines()).toEqual(['tools#make trailing', 'app#use trailing', 'landed'])
          // Saved from what landed: the next run restores it, asking no one.
          await rm(made)
          await rm(said)
          const second = run()
          expect([second.exitCode, second.stderr.toString()]).toEqual([0, expect.any(String)])
          expect([lines(), readFileSync(made, 'utf8')]).toEqual([['app#use trailing'], 'M'])
        } else {
          expect([first.exitCode, lines()]).toEqual([
            1,
            ['tools#make trailing', 'app#use trailing'],
          ])
          await rm(said)
          run()
          expect(lines()[0]).toBe('tools#make trailing')
        }
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    30_000,
  )
}

// With a remote, and so in every distributed run, a cached dependant's key
// was not taken up front: each step of a chain waited for a download the
// main job alone needed (12-22).
it('a cached dependant starts before the files are here, on an empty store and on a warm one', async () => {
  const root = await makeWorkspace({ prefix: 'vx-trailing-chain-' })
  const said = path.join(root, 'said.log')
  try {
    const far = `{
  cache: () => ({ has: async () => null, get: async () => null, put: async () => {} }),
  executor() { return {
  name: 'far',
  capabilities: { remote: true },
  execute: async (req) => {
    const { appendFileSync, writeFileSync } = await import('node:fs')
    appendFileSync(${JSON.stringify(said)}, req.taskId + '\\n')
    const done = { exitCode: 0, durationMs: 1, stdout: '', stderr: '', violations: [] }
    if (req.download !== 'trailing') return done
    const landed = new Promise((ok) =>
      setTimeout(() => {
        writeFileSync(req.cwd + '/made.txt', 'M')
        appendFileSync(${JSON.stringify(said)}, 'landed\\n')
        ok()
      }, 300),
    )
    return { ...done, outputs: { kind: 'trailing', landed } }
  },
} } }`
    await Bun.write(
      path.join(root, '.vx/workspace.mjs'),
      localWorkspaceSource([pluginSource('org/far', far)]),
    )
    const cached = `exec: { command: 'true' }, inputs: { files: ['src.txt'] }, outputs: { files: ['made.txt'] }, cache: true`
    await addProject(root, 'tools', {
      config: `export default { tasks: { make: { ${cached} } } }`,
    })
    await addProject(root, 'app', {
      config: `export default { tasks: { use: { ${cached}, dependsOn: ['tools#make'] } } }`,
    })
    for (const p of ['tools', 'app'])
      await Bun.write(path.join(root, 'packages', p, 'src.txt'), '1')
    for (const store of ['empty', 'warm']) {
      await Bun.write(path.join(root, 'packages/tools/src.txt'), store)
      const p = Bun.spawnSync({
        cmd: [
          process.execPath,
          path.resolve(import.meta.dir, 'helpers', 'vx-locked.ts'),
          'run',
          'use',
          '--all',
        ],
        cwd: root,
        stdout: 'pipe',
        stderr: 'pipe',
        env: { ...process.env, NO_COLOR: '1', CI: '' },
      })
      expect([store, p.exitCode, p.stderr.toString()]).toEqual([store, 0, expect.any(String)])
      expect([store, readFileSync(said, 'utf8').trim().split('\n')]).toEqual([
        store,
        ['tools#make', 'app#use', 'landed', 'landed'],
      ])
      await rm(said)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}, 30_000)

it('an input written while the files come is seen by the save', async () => {
  const root = await makeWorkspace({ prefix: 'vx-trailing-edit-' })
  try {
    const far = `{ executor() { return {
  name: 'far',
  capabilities: { remote: true },
  execute: async (req) => {
    const { writeFileSync } = await import('node:fs')
    const done = { exitCode: 0, durationMs: 1, stdout: '', stderr: '', violations: [] }
    if (req.download !== 'trailing') throw new Error('not trailing')
    const landed = new Promise((ok) =>
      setTimeout(() => {
        writeFileSync(req.cwd + '/src.txt', '2')
        writeFileSync(req.cwd + '/made.txt', 'M')
        ok()
      }, 300),
    )
    return { ...done, outputs: { kind: 'trailing', landed } }
  },
} } }`
    await Bun.write(
      path.join(root, '.vx/workspace.mjs'),
      localWorkspaceSource([pluginSource('org/far', far)]),
    )
    await addProject(root, 'tools', {
      config: `export default { tasks: { make: { exec: { command: 'true' }, inputs: { files: ['src.txt'] }, outputs: { files: ['made.txt'] }, cache: true } } }`,
    })
    await Bun.write(path.join(root, 'packages/tools/src.txt'), '1')
    const p = Bun.spawnSync({
      cmd: [
        process.execPath,
        path.resolve(import.meta.dir, 'helpers', 'vx-locked.ts'),
        'run',
        'make',
        '--all',
      ],
      cwd: root,
      stdout: 'pipe',
      stderr: 'pipe',
      env: { ...process.env, NO_COLOR: '1', CI: '' },
    })
    const said = p.stdout.toString() + p.stderr.toString()
    expect([p.exitCode, said]).toEqual([
      0,
      expect.stringContaining('src.txt` changed after its key was taken'),
    ])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}, 30_000)
