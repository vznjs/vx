// An entry is looked at once more when its run ends (an input under it may
// have moved after its save). Until then no other checkout takes it, and one a
// killed run left is judged by the next run of the same checkout.
import { existsSync, realpathSync } from 'node:fs'
import { readFile, rm, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { localWorkspaceSource } from './helpers/local-workspace.js'
import { edgesSource, pluginSource } from './helpers/plugin.js'
import { BIN, vx } from './helpers/vx.js'
import { addProject, gitIn, makeWorkspace } from './helpers/workspace.js'

let root: string
const O = `inputs: { files: ['me'] }, outputs: { files: ['dist/**'] }, cache: true`
beforeEach(async () => {
  root = await makeWorkspace({
    prefix: 'vx-unswept-',
    edges: { lib: [], first: ['lib'], app: ['lib'], slow: [] },
  })
  await addProject(root, 'lib', {
    config: `export default { tasks: { build: { inputs: { files: ['src/**'] } } } }`,
    files: { 'src/a': 'one\n' },
  })
  // Saved before the edit, so lib's files were found unmoved once.
  await addProject(root, 'first', {
    config: `export default { tasks: { build: { dependsOn: ['^build'], ${O},
      exec: { command: 'mkdir -p dist; cat ../lib/src/a > dist/o' } } } }`,
    files: { me: '1\n' },
  })
  // Reads lib's source while the edit stands.
  await addProject(root, 'app', {
    config: `export default { tasks: { build: { dependsOn: ['^build'], ${O},
      exec: { command: 'mkdir -p dist; touch ran; while [ -e ../../hold ]; do sleep 0.02; done; cat ../lib/src/* > dist/o' } } } }`,
    files: { me: '1\n' },
  })
  await addProject(root, 'slow', {
    config: `export default { tasks: { build: { exec: { command: 'while [ -e ../../stay ]; do sleep 0.02; done' }, inputs: { files: ['me'] }, cache: false } } }`,
    files: { me: '1\n' },
  })
  await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\ndist/\nran\nhold\nstay\n')
  expect((await vx(root, ['lock'], { bin: BIN })).code).toBe(0)
  gitIn(root)('add', '-A')
  gitIn(root)('commit', '-q', '-m', 'fixture')
})
afterEach(async () => {
  for (const d of ['-b', '-home']) await rm(root + d, { recursive: true, force: true })
  await rm(root, { recursive: true, force: true })
})

// The store every checkout of a repository shares, which the suite turns off.
const env = (): Record<string, string | undefined> => ({
  VX_CACHE_DIR: undefined,
  XDG_CACHE_HOME: `${root}-home`,
  CI: '',
  GITHUB_ACTIONS: '',
})
const at = (f: string): string => path.join(root, f)
const run = async (cwd: string): Promise<string> => {
  const r = await vx(cwd, ['run', 'app#build'], { bin: BIN, env: env() })
  expect(r.code, r.text).toBe(0)
  return r.text
}
/** A run of both that has saved `app` and is still at `slow`. */
async function savedNotEnded(edit: boolean, file = 'a'): Promise<Bun.Subprocess> {
  await writeFile(at('stay'), '')
  await writeFile(at('hold'), '')
  const proc = Bun.spawn([process.execPath, BIN, 'run', 'build', '--all'], {
    cwd: root,
    env: { ...process.env, ...env() },
    stdout: 'ignore',
    stderr: 'ignore',
  })
  while (!existsSync(at('packages/app/ran')) || !existsSync(at('packages/first/dist/o')))
    await Bun.sleep(5)
  await Bun.sleep(400)
  // Behind the save's own look at it: lib is another task's, looked at when the run ends.
  if (edit) await writeFile(at(`packages/lib/src/${file}`), 'EDIT\n')
  await rm(at('hold'))
  while (!existsSync(at('packages/app/dist/o'))) await Bun.sleep(5)
  await Bun.sleep(700)
  return proc
}
/** Both saves are in the store, `looked` at again too: a busy machine takes longer than any fixed wait. */
async function stored(looked: boolean): Promise<void> {
  const [file] = [...new Bun.Glob('vx/stores/*/store.db').scanSync({ cwd: `${root}-home` })]
  const db = new Database(`${root}-home/${file!}`, { readonly: true })
  try {
    const rows = db.query<{ n: number }, []>(
      `SELECT count(*) AS n FROM entries${looked ? ' WHERE unswept IS NULL' : ''}`,
    )
    while (rows.get()!.n < 2) await Bun.sleep(20)
  } finally {
    db.close()
  }
}
const kill = async (proc: Bun.Subprocess): Promise<void> => {
  proc.kill('SIGKILL')
  await proc.exited
  await rm(at('stay'))
  await Bun.sleep(300)
}

it('a killed run leaves no build of an edit undone since', async () => {
  await kill(await savedNotEnded(true))
  await writeFile(at('packages/lib/src/a'), 'one\n')
  await run(root)
  expect(await readFile(at('packages/app/dist/o'), 'utf8')).toBe('one\n')
}, 30_000)

it('a killed run leaves no build of a file added and gone since', async () => {
  await kill(await savedNotEnded(true, 'b'))
  await rm(at('packages/lib/src/b'))
  await run(root)
  expect(await readFile(at('packages/app/dist/o'), 'utf8')).toBe('one\n')
}, 30_000)

it('what a killed run saved, with nothing moved, is kept', async () => {
  const proc = await savedNotEnded(false)
  await stored(false)
  await kill(proc)
  await rm(at('packages/app/ran'))
  await run(root)
  expect(existsSync(at('packages/app/ran'))).toBe(false)
}, 30_000)

it('what a killed run saved is not asked of a remote', async () => {
  const sinceMs = Date.now()
  const proc = await savedNotEnded(false)
  await stored(false)
  await kill(proc)
  // Killed before its look, however fast that came.
  const [file] = [...new Bun.Glob('vx/stores/*/store.db').scanSync({ cwd: `${root}-home` })]
  const db = new Database(`${root}-home/${file!}`)
  db.query('UPDATE entries SET unswept = ?').run(
    JSON.stringify({ root: realpathSync(root), sinceMs }),
  )
  db.close()
  await writeFile(
    at('.vx/workspace.mjs'),
    localWorkspaceSource(
      [
        edgesSource({ lib: [], first: ['lib'], app: ['lib'], slow: [] }),
        pluginSource(
          'asked',
          `{ cache: () => ({
            has: async () => null,
            get: async (h) => (appendFileSync('asked', h), null),
            put: async () => {},
          }) }`,
        ),
      ],
      "import { appendFileSync } from 'node:fs'\n",
    ),
  )
  await run(root)
  expect(existsSync(at('asked'))).toBe(false)
  // CONTROL: one no store here holds is asked for.
  await writeFile(at('packages/app/me'), '2\n')
  await run(root)
  expect(existsSync(at('asked'))).toBe(true)
}, 30_000)

it('what a killed run saved is kept whatever became of the files since', async () => {
  // Each looked at soon after its save: a fresh clone, or a deleted `dist`,
  // leaves the next run nothing to tell an edit by.
  const proc = await savedNotEnded(false)
  await stored(true)
  await kill(proc)
  await rm(at('packages/app/ran'))
  await rm(at('packages/app/dist'), { recursive: true })
  await writeFile(at('packages/lib/src/a'), 'one\n')
  await run(root)
  expect(existsSync(at('packages/app/ran'))).toBe(false)
  expect(await readFile(at('packages/app/dist/o'), 'utf8')).toBe('one\n')
}, 30_000)

it('an entry over an input that moved is dropped at the end, not looked past', async () => {
  const proc = await savedNotEnded(true)
  await rm(at('stay'))
  await proc.exited
  await writeFile(at('packages/lib/src/a'), 'one\n')
  await run(root)
  expect(await readFile(at('packages/app/dist/o'), 'utf8')).toBe('one\n')
}, 30_000)

it('another worktree does not take what a run has not looked at yet', async () => {
  const other = `${root}-b`
  gitIn(root)('worktree', 'add', '-q', other, '-b', 'b')
  const proc = await savedNotEnded(true)
  try {
    if (existsSync(at('node_modules'))) await symlink(at('node_modules'), `${other}/node_modules`)
    await run(other)
    expect(await readFile(path.join(other, 'packages/app/dist/o'), 'utf8')).toBe('one\n')
  } finally {
    await kill(proc)
  }
}, 30_000)
