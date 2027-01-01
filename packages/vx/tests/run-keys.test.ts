// A warm run reads every up-front key back from the run key memo
// (orchestrator/run-keys.ts) when nothing they fold has moved. The memo must
// never answer for a run where something did: each case below changes what
// a key folds and expects the task to run.

import { Database } from 'bun:sqlite'
import { statSync, utimesSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { localWorkspaceSource } from './helpers/local-workspace.js'
import { pluginSource } from './helpers/plugin.js'
import { gitIn, makeWorkspace } from './helpers/workspace.js'
import { warnOnMove } from './helpers/warn-on-move.js'

warnOnMove()

const BIN = path.resolve(import.meta.dir, 'helpers', 'vx-locked.ts')

let root = ''
let git: (...args: string[]) => string

const config = (name: string, extra = ''): string =>
  `export default { tasks: { build: { ${extra} inputs: { files: ['src/**'], env: ['RUN_KEYS_ENV'] }, exec: { command: 'cat src/x.txt > out.txt && echo ${name} >> ../../runs.log' }, outputs: { files: ['out.txt'] }, cache: true } } }\n`

beforeEach(async () => {
  root = await makeWorkspace({ prefix: 'vx-run-keys-' })
  for (const name of ['a', 'b']) {
    const pkg = path.join(root, 'packages', name)
    await mkdir(path.join(pkg, 'src'), { recursive: true })
    await writeFile(
      path.join(pkg, 'package.json'),
      JSON.stringify(name === 'b' ? { name, dependencies: { a: 'workspace:*' } } : { name }),
    )
    await writeFile(
      path.join(pkg, 'vx.config.mjs'),
      name === 'b'
        ? `import { description } from '../../shared.mjs'\n${config(name, "dependsOn: ['a#build'], description,")}`
        : config(name),
    )
    await writeFile(path.join(pkg, 'src', 'x.txt'), `${name}1\n`)
  }
  await writeFile(path.join(root, 'shared.mjs'), "export const description = 'b'\n")
  await writeFile(path.join(root, '.gitignore'), 'runs.log\nout.txt\n')
  git = gitIn(root)
  git('add', '-A')
  git('commit', '-qm', 'init')
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const build = (env: Record<string, string> = {}): void => {
  const p = Bun.spawnSync({
    cmd: [process.execPath, BIN, 'run', 'build', '--all'],
    cwd: root,
    env: { ...process.env, NO_COLOR: '1', ...env },
  })
  if (p.exitCode !== 0) throw new Error(p.stdout.toString() + p.stderr.toString())
}
const runs = async (): Promise<string[]> =>
  (await readFile(path.join(root, 'runs.log'), 'utf8').catch(() => '')).split('\n').filter(Boolean)
const runRows = (): Array<{ task_id: string; key: string }> => {
  const db = new Database(path.join(root, '.vx', 'cache', 'cache.db'))
  try {
    return (db.query('SELECT task_id, key FROM fold_memo').all() as never[]).filter(
      (r: { task_id: string }) => r.task_id.startsWith('\0run\0'),
    )
  } finally {
    db.close()
  }
}

it('a warm run takes every key from the run memo', async () => {
  build()
  build()
  expect(await runs()).toEqual(['a', 'b'])
  const [row] = runRows()
  expect(row).toBeDefined()
  // Keys no entry holds, under the token the next run computes: read back,
  // both tasks miss and run; derived afresh, they would hit.
  const keys = JSON.parse(row!.key) as { h: string[] }
  keys.h = keys.h.map(() => '0123456789abcdef')
  const db = new Database(path.join(root, '.vx', 'cache', 'cache.db'))
  db.query('UPDATE fold_memo SET key = ? WHERE task_id = ?').run(JSON.stringify(keys), row!.task_id)
  db.close()
  build()
  expect(await runs()).toEqual(['a', 'b', 'a', 'b'])
}, 60_000)

it('an upstream edit, an env value, a config edit and a dirty edit each run what they reach', async () => {
  build()
  build()
  expect(await runs()).toEqual(['a', 'b'])
  // b folds a's key: a committed edit in a runs both.
  await writeFile(path.join(root, 'packages', 'a', 'src', 'x.txt'), 'a2\n')
  git('commit', '-qam', 'a2')
  build()
  expect(await runs()).toEqual(['a', 'b', 'a', 'b'])
  build({ RUN_KEYS_ENV: 'one' })
  expect((await runs()).length).toBe(6)
  build({ RUN_KEYS_ENV: 'one' })
  expect((await runs()).length).toBe(6)
  // A config edit outside b's files: only the resolved config can move b.
  await writeFile(path.join(root, 'shared.mjs'), "export const description = 'moved'\n")
  git('commit', '-qam', 'b config')
  build({ RUN_KEYS_ENV: 'one' })
  expect((await runs()).slice(6)).toEqual(['b'])
  // Twice: the first dirty edit leaves a run row, the second would read it.
  await writeFile(path.join(root, 'packages', 'b', 'src', 'x.txt'), 'b2\n')
  build({ RUN_KEYS_ENV: 'one' })
  await writeFile(path.join(root, 'packages', 'b', 'src', 'x.txt'), 'b3\n')
  build({ RUN_KEYS_ENV: 'one' })
  expect((await runs()).slice(7)).toEqual(['b', 'b'])
  expect(await readFile(path.join(root, 'packages', 'b', 'out.txt'), 'utf8')).toBe('b3\n')
}, 120_000)

/** The keys a run derives, `edit`ed first. */
async function derived(edit?: string, text = '', env: Record<string, string> = {}) {
  if (edit !== undefined) await writeFile(path.join(root, 'packages', edit), text)
  const p = Bun.spawnSync({
    cmd: [process.execPath, BIN, 'run', 'build', '--all'],
    cwd: root,
    env: { ...process.env, NO_COLOR: '1', VX_DEBUG_TIMING: '1', ...env },
  })
  if (p.exitCode !== 0) throw new Error(p.stdout.toString() + p.stderr.toString())
  const m = /^\s*task hash\s+\S+\s+(\d+)$/m.exec(p.stderr.toString())
  return m === null ? 0 : Number(m[1])
}

// One edited file moved every key's token, so the whole graph was keyed
// again: 22 ms of a 120 ms run at 200 tasks, where Turbo took 109
// (2026-10-28). Only the edited task and the tasks folding its key derive.
it('an edit derives again only the keys it reaches', async () => {
  const pkg = path.join(root, 'packages', 'c')
  await mkdir(path.join(pkg, 'src'), { recursive: true })
  await writeFile(path.join(pkg, 'package.json'), JSON.stringify({ name: 'c' }))
  await writeFile(path.join(pkg, 'vx.config.mjs'), config('c'))
  await writeFile(path.join(pkg, 'src', 'x.txt'), 'c1\n')
  git('add', '-A')
  git('commit', '-qm', 'c')
  build()
  build()
  expect(await derived('b/src/x.txt', 'b2\n')).toBe(1)
  expect(await derived('c/src/x.txt', 'c2\n')).toBe(1)
  expect(await derived('a/src/x.txt', 'a2\n')).toBe(2)
  expect((await runs()).slice(3)).toEqual(['b', 'c', 'a', 'b'])
  // The keys an edit derived are the keys a full derivation makes: with the
  // memo gone, nothing runs.
  const db = new Database(path.join(root, '.vx', 'cache', 'cache.db'))
  db.query("DELETE FROM fold_memo WHERE task_id LIKE char(0) || 'run%'").run()
  db.close()
  build()
  expect((await runs()).length).toBe(7)
}, 120_000)

// One such task had every key of the run derived again, each run: 1,000
// packages 0.53 s instead of 0.45 s over one `runtime: ['node -v']`.
it.each([
  ['a runtime input', "inputs: { files: ['src/**'], runtime: ['cat ../../probe'] },", 2, []],
  ['no inputs', '', 1, ['a', 'b']],
  ['a folder git ignores', "inputs: { files: ['src/**', 'pub/**'] },", 2, []],
])(
  'a task with %s is derived each run with what folds it alone',
  async (_, inputs, own, again) => {
    await writeFile(
      path.join(root, 'packages/a/vx.config.mjs'),
      `export default { tasks: { build: { ${inputs} exec: { command: 'cat pub/* > out.txt; echo a >> ../../runs.log' }, ${inputs === '' ? '' : "outputs: { files: ['out.txt'] }, cache: true"} } } }\n`,
    )
    await mkdir(path.join(root, 'packages/a/pub'))
    await writeFile(path.join(root, 'packages/a/pub/p'), '1')
    await writeFile(path.join(root, '.gitignore'), 'runs.log\nout.txt\nprobe\npub\n')
    await writeFile(path.join(root, 'probe'), '1')
    for (const name of ['c', 'd']) {
      await mkdir(path.join(root, 'packages', name, 'src'), { recursive: true })
      await writeFile(path.join(root, 'packages', name, 'package.json'), JSON.stringify({ name }))
      await writeFile(path.join(root, 'packages', name, 'vx.config.mjs'), config(name))
      await writeFile(path.join(root, 'packages', name, 'src/x.txt'), name)
    }
    git('add', '-A')
    git('commit', '-qm', 'more')
    build()
    build()
    const before = (await runs()).length
    // a, which no memo names (with no inputs it has no key), and b over it.
    expect(await derived()).toBe(own)
    expect((await runs()).slice(before)).toEqual(again)
    expect(await derived('c/src/x.txt', 'c2')).toBe(own + 1)
    expect((await runs()).slice(before + again.length).toSorted()).toEqual([...again, 'c'])
    // What the memo cannot name still moves the key.
    await writeFile(path.join(root, 'probe'), '2')
    const last = (await runs()).length
    expect(await derived('a/pub/p', '2')).toBe(own)
    expect((await runs()).slice(last)).toEqual(['a', 'b'])
  },
  120_000,
)

// Every lockfile plugin has a `key` hook: with one declared an edit had every
// key derived again, 1,000 packages 1.0 s instead of 0.83 s.
it('beside a key hook an edit derives again only what it reaches, and a new answer moves the keys', async () => {
  await writeFile(
    path.join(root, '.vx/workspace.mjs'),
    localWorkspaceSource(
      [
        pluginSource(
          'answers',
          "{ key: (task) => (task.projectName === 'a' ? { said: readFileSync('answer', 'utf8') } : undefined) }",
        ),
      ],
      "import { readFileSync } from 'node:fs'\n",
    ),
  )
  await writeFile(path.join(root, 'answer'), '1')
  git('add', '-A')
  git('commit', '-qm', 'plugin')
  build()
  build()
  expect(await derived('b/src/x.txt', 'b2')).toBe(1)
  expect(await runs()).toEqual(['a', 'b', 'b'])
  await writeFile(path.join(root, 'answer'), '2')
  build()
  expect((await runs()).slice(3)).toEqual(['a', 'b'])
  // Beside an edit too, which takes the other keys as remembered.
  await writeFile(path.join(root, 'answer'), '3')
  await derived('b/src/x.txt', 'b3')
  expect((await runs()).slice(5)).toEqual(['a', 'b'])
}, 120_000)

// The prefetch walked the whole graph for its own keys on every run beside a
// shared cache: 1,000 packages with nothing to do 0.58 s instead of 0.47 s.
it('beside a shared cache a run reads the keys back too, and still fetches what the edit asks for', async () => {
  await writeFile(
    path.join(root, '.vx/workspace.mjs'),
    localWorkspaceSource([
      pluginSource(
        'shared',
        `{ cache: () => ({
            has: async (h) => (await Bun.file('store/' + h).exists() ? { size: Bun.file('store/' + h).size } : null),
            get: async (h) => (await Bun.file('store/' + h).exists() ? { body: new Response(Bun.file('store/' + h)), durationMs: 1 } : null),
            put: async (h, body) => { await Bun.write('store/' + h, body) },
          }) }`,
      ),
    ]),
  )
  await writeFile(path.join(root, '.gitignore'), 'runs.log\nout.txt\nstore\n')
  git('add', '-A')
  git('commit', '-qm', 'shared')
  // Off CI a run only reads a remote unless told.
  const env = { VX_CACHE_POLICY: 'local:rw,remote:rw' }
  build(env)
  build(env)
  expect(await derived(undefined, '', env)).toBe(0)
  expect(await derived('b/src/x.txt', 'b2', env)).toBe(1)
  expect(await runs()).toEqual(['a', 'b', 'b'])
  // On a machine that built none of it, the remote still answers.
  await rm(path.join(root, '.vx/cache'), { recursive: true })
  await rm(path.join(root, 'packages/a/out.txt'))
  build(env)
  expect(await readFile(path.join(root, 'packages/a/out.txt'), 'utf8')).toBe('a1\n')
  expect(await runs()).toEqual(['a', 'b', 'b'])
}, 120_000)

// `**/x` may match behind any path, were it a link, so the token held every
// file: one edit at 500 packages 1.79 s instead of 1.06 s.
it('a root input named at any depth derives again only what an edit reaches', async () => {
  for (const name of ['a', 'b']) {
    const file = path.join(root, 'packages', name, 'vx.config.mjs')
    const text = await readFile(file, 'utf8')
    await writeFile(
      file,
      text.replace('inputs: {', "inputs: { workspaceFiles: ['**/.env.*local'],"),
    )
  }
  git('add', '-A')
  git('commit', '-qm', 'env')
  build()
  build()
  expect(await derived('b/src/x.txt', 'b2')).toBe(1)
  await writeFile(path.join(root, 'plain'), '1')
  expect(await derived()).toBe(0)
  // One that comes, by itself or behind a link where a plain file was.
  expect(await derived('a/.env.x.local', '1')).toBe(2)
  expect((await runs()).slice(3)).toEqual(['a', 'b'])
  const away = await mkdtemp(path.join(tmpdir(), 'vx-run-keys-away-'))
  try {
    await writeFile(path.join(away, '.env.y.local'), '1')
    await rm(path.join(root, 'plain'))
    await symlink(away, path.join(root, 'plain'))
    build()
    expect((await runs()).slice(5)).toEqual(['a', 'b'])
  } finally {
    await rm(away, { recursive: true, force: true })
  }
}, 120_000)

// An optional folder or file one package lacks (`public/**`, `.env.local`) had
// every key of the run derived again: 1,000 packages 0.52 s instead of 0.45 s.
it('a folder or file a package lacks is remembered as absent, and seen once it is there', async () => {
  await writeFile(
    path.join(root, 'packages/a/vx.config.mjs'),
    config('a').replace("['src/**']", "['src/**', 'pub/**', '.env.local']"),
  )
  git('commit', '-qam', 'optional')
  build()
  build()
  expect(await derived()).toBe(0)
  await mkdir(path.join(root, 'packages/a/pub'))
  expect(await derived('a/pub/p', '1')).toBe(2)
  expect(await derived('a/.env.local', 'K=1')).toBe(2)
  await rm(path.join(root, 'packages/a/.env.local'))
  build()
  expect(await runs()).toEqual(['a', 'b', 'a', 'b', 'a', 'b'])
}, 120_000)

// `a`'s probe puts the file there after the token called it absent: the keys
// taken with it were remembered as those without it, and a run after it went
// restored the build made with it.
it('a file that comes while the keys are taken is not remembered as absent', async () => {
  const pkg = path.join(root, 'packages/c')
  await mkdir(path.join(pkg, 'src'), { recursive: true })
  await writeFile(path.join(pkg, 'package.json'), JSON.stringify({ name: 'c' }))
  await writeFile(
    path.join(pkg, 'vx.config.mjs'),
    config('c')
      .replace("['src/**']", "['src/**', '.env.local']")
      .replace('cat src/x.txt', 'cat src/x.txt $(ls .env.local 2>/dev/null)'),
  )
  await writeFile(path.join(pkg, 'src/x.txt'), 'c1\n')
  await writeFile(
    path.join(root, 'packages/a/vx.config.mjs'),
    config('a').replace(
      'inputs: {',
      "inputs: { runtime: ['if [ -f ../../flag ]; then echo K > ../c/.env.local; fi; echo 1'],",
    ),
  )
  await writeFile(path.join(root, '.gitignore'), 'runs.log\nout.txt\nflag\n.env.local\n')
  git('add', '-A')
  git('commit', '-qm', 'more')
  const out = (): Promise<string> => readFile(path.join(pkg, 'out.txt'), 'utf8')
  build()
  build()
  await writeFile(path.join(root, 'flag'), '')
  await writeFile(path.join(pkg, 'src/x.txt'), 'c2\n')
  build()
  expect(await out()).toBe('c2\nK\n')
  await rm(path.join(root, 'flag'))
  await rm(path.join(pkg, '.env.local'))
  build()
  expect(await out()).toBe('c2\n')
}, 60_000)

it('an edit to the code that keeps its size and mtime moves the code identity', async () => {
  // An npm tarball stamps every file 1985-10-26 and extraction keeps it, so
  // an upgrade that changed `<` to `>` left size and mtime alike: the run
  // and graph memos read back what the old code derived.
  const tmp = await mkdtemp(path.join(tmpdir(), 'vx-run-keys-code-'))
  try {
    await cp(path.resolve(import.meta.dir, '..', 'src'), path.join(tmp, 'src'), {
      recursive: true,
    })
    // src/version.ts imports it.
    await cp(path.resolve(import.meta.dir, '..', 'package.json'), path.join(tmp, 'package.json'))
    const npmStamp = new Date('1985-10-26T08:15:00Z')
    const file = path.join(tmp, 'src', 'cache', 'key-fold.ts')
    utimesSync(file, npmStamp, npmStamp)
    const identity = (): string => {
      const p = Bun.spawnSync({
        cmd: [
          process.execPath,
          '-e',
          `import { codeIdentity } from ${JSON.stringify(path.join(tmp, 'src', 'orchestrator', 'run-keys.ts'))}; console.log(codeIdentity())`,
        ],
        stderr: 'pipe',
      })
      if (p.exitCode !== 0) throw new Error(p.stderr.toString())
      return p.stdout.toString().trim()
    }
    const before = identity()
    // CONTROL: nothing changed, the same identity.
    expect(identity()).toBe(before)
    const size = statSync(file).size
    await writeFile(file, (await readFile(file, 'utf8')).replace('inputs:', 'INPUTS:'))
    utimesSync(file, npmStamp, npmStamp)
    expect([statSync(file).size, statSync(file).mtimeMs]).toEqual([size, npmStamp.getTime()])
    expect(identity()).not.toBe(before)
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
}, 60_000)

// The key folds the vx version (`foldHead`), but a source install's identity
// stamped only src/**/*.ts: a version moved in package.json alone read back
// the keys the old version derived, so the upgrade's one miss never came.
it('a version change in package.json alone moves the code identity', async () => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'vx-run-keys-version-'))
  try {
    await cp(path.resolve(import.meta.dir, '..', 'src'), path.join(tmp, 'src'), {
      recursive: true,
    })
    const manifest = path.join(tmp, 'package.json')
    await cp(path.resolve(import.meta.dir, '..', 'package.json'), manifest)
    const identity = (): string => {
      const p = Bun.spawnSync({
        cmd: [
          process.execPath,
          '-e',
          `import { codeIdentity } from ${JSON.stringify(path.join(tmp, 'src', 'orchestrator', 'run-keys.ts'))}; console.log(codeIdentity())`,
        ],
        stderr: 'pipe',
      })
      if (p.exitCode !== 0) throw new Error(p.stderr.toString())
      return p.stdout.toString().trim()
    }
    const before = identity()
    // CONTROL: nothing changed, the same identity.
    expect(identity()).toBe(before)
    const text = await readFile(manifest, 'utf8')
    const version = (JSON.parse(text) as { version: string }).version
    await writeFile(manifest, text.replace(`"version": "${version}"`, '"version": "9.9.9"'))
    expect(identity()).not.toBe(before)
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
}, 60_000)

it('a release binary built from a source tree that is gone remembers keys', async () => {
  // `--minify` inlines the build machine's `import.meta.dir`: the binary
  // must not read the derivation's identity from a `src/` it names.
  const pkg = path.resolve(import.meta.dir, '..')
  const tmp = await mkdtemp(path.join(tmpdir(), 'vx-run-keys-bin-'))
  try {
    const copy = path.join(tmp, 'vx')
    await cp(path.join(pkg, 'src'), path.join(copy, 'src'), { recursive: true })
    await cp(path.join(pkg, 'package.json'), path.join(copy, 'package.json'))
    await symlink(path.join(pkg, 'node_modules'), path.join(copy, 'node_modules'))
    await symlink(path.join(pkg, '..', '..', 'node_modules'), path.join(tmp, 'node_modules'))
    const bin = path.join(tmp, 'vx-bin')
    const built = Bun.spawnSync({
      cmd: [
        process.execPath,
        'build',
        '--compile',
        '--minify',
        '--bytecode',
        '--format=esm',
        '--splitting',
        'src/bin.ts',
        '--outfile',
        bin,
      ],
      cwd: copy,
      stderr: 'pipe',
    })
    if (built.exitCode !== 0) throw new Error(built.stderr.toString())
    await rm(copy, { recursive: true, force: true })
    // The first run keys afresh; the second derives under a token and stores it.
    for (const cmd of [['lock'], ['run', 'build', '--all'], ['run', 'build', '--all']]) {
      const p = Bun.spawnSync({
        cmd: [bin, ...cmd],
        cwd: root,
        env: { ...process.env, NO_COLOR: '1' },
      })
      if (p.exitCode !== 0) throw new Error(p.stdout.toString() + p.stderr.toString())
    }
    expect(runRows()).toHaveLength(1)
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
}, 120_000)
