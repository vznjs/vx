// A project's input glob whose fixed prefix lies inside a nested project
// keys nothing: the nested project's files are never another project's
// inputs. A `dist/**` input over a build output that holds its own project
// config was silently dropped from the key, and edits there hit. `vx lock`
// refuses it, naming the nested project and the workspaceFiles spelling.
// An output glob there saves nothing for the same reason: the run warned
// "outputs matched no files" over a file it had written, and the nested
// project's artifact could hold the outer task's bytes.
// A directory holding its own `.vx/workspace.*` is a boundary for outputs
// only: the clean before a run deleted its untracked files. An input glob
// still folds its files, as a task may read them (a git worktree checked
// out under `src/` holds one): an extra miss, never a stale hit.

import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'bun:test'
import { LOCKFILE_NAME } from '../src/workspace/index.js'
import { lock, run } from './helpers/orchestrator.js'
import { silentLogger } from './helpers/orchestrator-fixture.js'
import { addProject, makeWorkspace } from './helpers/workspace.js'
import { BIN } from './helpers/vx.js'

const roots: string[] = []
afterEach(async () => {
  for (const r of roots.splice(0)) await rm(r, { recursive: true, force: true })
})

async function workspace(inputs: string[], outputs: string[] = []): Promise<string> {
  const root = await makeWorkspace({ prefix: 'vx-nested-input-', workspaceFile: false })
  roots.push(root)
  await addProject(root, 'a', {
    config: `export default { tasks: { build: {
  exec: { command: 'true' },
  inputs: { files: ${JSON.stringify(inputs)} },
  outputs: { files: ${JSON.stringify(outputs)} },
  cache: true,
} } }
`,
    files: { 'src/a.ts': 'a', 'dist/d.txt': 'd', 'distx/e.txt': 'e' },
  })
  await writeFile(
    path.join(root, 'packages/a/dist/vx.config.mjs'),
    "export default { tasks: { x: { exec: { command: 'true' } } } }\n",
  )
  return root
}

async function lockError(root: string): Promise<string | null> {
  try {
    await lock(root)
    return null
  } catch (err) {
    return (err as Error).message
  }
}

describe('an input under a nested project', () => {
  it('is refused at lock, naming the project and the workspaceFiles glob', async () => {
    const msg = await lockError(await workspace(['src/**', 'dist/**']))
    expect(msg).toContain(
      'packages/a#build reads "dist/**" in inputs.files, which lies inside the project packages/a/dist',
    )
    expect(msg).toContain('inputs.workspaceFiles ("packages/a/dist/**")')
    expect(msg).toContain('Depend on a task of packages/a/dist, or name')
  })

  it('is refused in a no-op task, whose key its dependants fold', async () => {
    const root = await workspace(['src/**'])
    await writeFile(
      path.join(root, 'packages/a/vx.config.mjs'),
      `export default { tasks: {
  docs: { inputs: { files: ['dist/**'] } },
  build: { exec: { command: 'true' }, dependsOn: ['docs'], inputs: { files: [] } },
} }
`,
    )
    expect(await lockError(root)).toContain('packages/a#docs reads "dist/**" in inputs.files')
  })

  it('is refused as a literal file and as the directory itself', async () => {
    expect(await lockError(await workspace(['dist/d.txt']))).toContain(
      '"dist/d.txt" in inputs.files',
    )
    expect(await lockError(await workspace(['dist']))).toContain('"dist" in inputs.files')
  })

  it('is refused in one alternative of a brace', async () => {
    expect(await lockError(await workspace(['{src,dist}/**']))).toContain(
      '"{src,dist}/**" in inputs.files',
    )
  })

  it('is no refusal for a glob that only reaches past it, a sibling or a negation', async () => {
    expect(await lockError(await workspace(['**']))).toBeNull()
    expect(await lockError(await workspace(['distx/**', 'src/**']))).toBeNull()
    expect(await lockError(await workspace(['**', '!dist/**']))).toBeNull()
  })
})

describe('an output under a nested project', () => {
  it('is refused at lock, naming the project and the workspaceFiles glob', async () => {
    const msg = await lockError(await workspace(['src/**'], ['out/**', 'dist/o/**']))
    expect(msg).toContain(
      'packages/a#build writes "dist/o/**" in outputs.files, which lies inside the project packages/a/dist',
    )
    expect(msg).toContain('outputs.workspaceFiles ("packages/a/dist/o/**")')
    expect(msg).toContain('Let a task of packages/a/dist write them')
  })

  // Offered as the fix, `outputs.workspaceFiles: ['packages/a/dist']` was
  // refused in turn: the clean before a run would delete dist's config.
  it('offers no workspaceFiles spelling that covers the project config', async () => {
    for (const out of ['dist', 'dist/**']) {
      const msg = await lockError(await workspace(['src/**'], [out]))
      expect(msg).toContain(`writes "${out}" in outputs.files, which lies inside the project`)
      expect(msg).toContain(
        `name in outputs.workspaceFiles only the files it writes there: "packages/a/${out}" ` +
          'covers packages/a/dist/vx.config.mjs, the config of packages/a/dist',
      )
    }
  })

  it('is refused in one alternative of a brace', async () => {
    expect(await lockError(await workspace(['src/**'], ['{out,dist}/**']))).toContain(
      '"{out,dist}/**" in outputs.files',
    )
  })

  it('is no refusal for a sibling or a negation', async () => {
    expect(await lockError(await workspace(['src/**'], ['distx/**']))).toBeNull()
    expect(await lockError(await workspace(['src/**'], ['out/**', '!dist/**']))).toBeNull()
  })
})

describe('a glob that reaches into a nested project past its fixed prefix', () => {
  it('is refused at lock as an input, naming the glob and the project that owns the files', async () => {
    const msg = await lockError(await workspace(['*/d.txt']))
    expect(msg).toContain(
      'packages/a#build reads "*/d.txt" in inputs.files, which reaches into the project packages/a/dist',
    )
    expect(msg).toContain(
      'A task of packages/a/dist owns them: depend on it, or take them back with "!dist/**"',
    )
  })

  // vitejs/vite: one project named per refusal took eight `vx lock`
  // rounds over the fixture projects nested in its src.
  it('names every project it reaches at once, a deeper one under its take-back', async () => {
    const root = await workspace(['*/**'])
    for (const dir of ['packages/a/distx', 'packages/a/dist/deep']) {
      await mkdir(path.join(root, dir), { recursive: true })
      await writeFile(
        path.join(root, dir, 'vx.config.mjs'),
        "export default { tasks: { x: { exec: { command: 'true' } } } }\n",
      )
    }
    const msg = await lockError(root)
    expect(msg).toContain('which reaches into 2 projects, ')
    expect(msg).toContain('take them back with "!dist/**", "!distx/**".')
  })

  it('is refused at lock as an output', async () => {
    expect(await lockError(await workspace(['src/**'], ['d*/**']))).toContain(
      'packages/a#build writes "d*/**" in outputs.files, which reaches into the project packages/a/dist',
    )
  })

  it('is no refusal when a leading ** reaches it or a negation takes it back', async () => {
    expect(await lockError(await workspace(['**/*.txt']))).toBeNull()
    expect(await lockError(await workspace(['*/d.txt', '!dist/**']))).toBeNull()
    expect(await lockError(await workspace(['src/**'], ['d*/**', '!dist/**']))).toBeNull()
  })

  // `*//d.txt` split into an empty segment that matched no folder, so the
  // respelled glob skipped the refusal and the boundary dropped the files.
  it.each([['*//d.txt'], ['./*/./d.txt'], ['.//*/d.txt']])(
    'is refused however the glob is spelled: %s',
    async (g) => {
      expect(await lockError(await workspace([g]))).toContain(
        'which reaches into the project packages/a/dist',
      )
    },
  )

  it('is no refusal when a respelled negation takes it back', async () => {
    expect(await lockError(await workspace(['*/d.txt', '!dist//**']))).toBeNull()
    expect(await lockError(await workspace(['*/d.txt', '!{./dist/**,x}']))).toBeNull()
    // A literal folder takes back its tree, as the key reads it: `!dist` drew
    // a refusal whose advice was the same take-back spelled `!dist/**`.
    expect(await lockError(await workspace(['*/d.txt', '!dist']))).toBeNull()
    expect(await lockError(await workspace(['*/d.txt', '!./dist/']))).toBeNull()
  })

  it('is refused for a root output reaching a member through its parent folder', async () => {
    const root = await makeWorkspace({ prefix: 'vx-nested-root-', workspaceFile: false })
    roots.push(root)
    await writeFile(
      path.join(root, 'vx.config.mjs'),
      `export default { tasks: { build: {
  exec: { command: 'true' },
  inputs: { files: ['*.json'] },
  outputs: { files: ['packages/**/*.log'] },
  cache: true,
} } }
`,
    )
    await addProject(root, 'a', { config: 'export default { tasks: {} }\n' })
    expect(await lockError(root)).toContain(
      '//#build writes "packages/**/*.log" in outputs.files, which reaches into the project packages/a',
    )
  })
})

const silent = silentLogger({ root: '', log: [], err: [] })

/** `packages/a` declaring `files`, holding `inner`, a workspace of its own with an uncommitted project. */
async function nestedWorkspace(inputs: string[], outputs: string[]): Promise<string> {
  const root = await makeWorkspace({ prefix: 'vx-nested-ws-', workspaceFile: false })
  roots.push(root)
  await addProject(root, 'a', {
    config: `export default { tasks: { build: {
  exec: { command: 'mkdir -p out && echo o > out/o.txt' },
  inputs: { files: ${JSON.stringify(inputs)} },
  outputs: { files: ${JSON.stringify(outputs)} },
  cache: true,
} } }
`,
    files: { 'src/a.txt': 'a' },
  })
  const inner = path.join(root, 'packages/a/inner')
  await mkdir(path.join(inner, '.vx'), { recursive: true })
  await mkdir(path.join(inner, 'p/src'), { recursive: true })
  await writeFile(path.join(inner, '.vx/workspace.mjs'), 'export default {}\n')
  await writeFile(
    path.join(inner, 'p/vx.config.mjs'),
    "export default { tasks: { t: { exec: { command: 'true' } } } }\n",
  )
  await writeFile(path.join(inner, 'p/src/work.txt'), 'precious')
  return root
}

describe('a nested workspace', () => {
  it('is out of an outer output glob: the clean before a run leaves its files', async () => {
    const root = await nestedWorkspace(['src/**'], ['**/*.txt', '!src/**'])
    const r = await run({ cwd: root, tasks: ['packages/a#build'], log: silent })
    expect(r.outcomes.map((o) => o.status)).toEqual(['success'])
    const inner = path.join(root, 'packages/a/inner')
    expect(await readFile(path.join(inner, 'p/src/work.txt'), 'utf8')).toBe('precious')
    expect(await Bun.file(path.join(inner, '.vx/workspace.mjs')).exists()).toBe(true)
  })

  it('is in an outer input glob: an edit in it re-keys the task', async () => {
    const root = await nestedWorkspace(['**'], ['out/**'])
    expect(
      (await run({ cwd: root, tasks: ['packages/a#build'], log: silent })).outcomes[0]!.status,
    ).toBe('success')
    await writeFile(path.join(root, 'packages/a/inner/p/src/work.txt'), 'edited')
    expect(
      (await run({ cwd: root, tasks: ['packages/a#build'], log: silent })).outcomes[0]!.status,
    ).toBe('success')
  })

  it('is refused at lock as an output glob rooted in it, not as an input one', async () => {
    expect(await lockError(await nestedWorkspace(['src/**'], ['inner/**']))).toContain(
      'packages/a#build writes "inner/**" in outputs.files, which lies inside the workspace packages/a/inner',
    )
    expect(await lockError(await nestedWorkspace(['inner/p/**'], ['out/**']))).toBeNull()
  })

  it('is in the lock, and a lock without it is stale', async () => {
    const root = await nestedWorkspace(['src/**'], ['out/**'])
    await lock(root)
    const file = path.join(root, LOCKFILE_NAME)
    const text = await readFile(file, 'utf8')
    const nl = text.indexOf('\n')
    const head = JSON.parse(text.slice(0, nl)) as Record<string, unknown>
    expect(head['nestedWorkspaces']).toEqual(['packages/a/inner'])
    delete head['nestedWorkspaces']
    await writeFile(file, JSON.stringify(head) + text.slice(nl))
    const check = Bun.spawnSync({
      cmd: [process.execPath, BIN, 'lock', '--check'],
      cwd: root,
      env: { ...process.env, VX_LOCK_REVIEW_FILES: 'false', NO_COLOR: '1' },
    })
    expect(check.exitCode).toBe(1)
    expect(check.stderr.toString()).toContain('packages/a/inner')
  })
})
