// `vx why` e2e, second file: the causes a miss names (an env input, a file
// another task rewrites, an upstream's own change). Split from why.test.ts,
// which took a third of its shard's two minutes alone.

import { mkdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { Database } from 'bun:sqlite'
import { describe, expect, it } from 'bun:test'
import { workspaceWith } from './helpers/local-workspace.js'
import { addProject, gitIn, makeWorkspace as makeWorkspaceRoot } from './helpers/workspace.js'
import { writeEdges } from './helpers/plugin.js'
import { ambiguousTask } from '../src/cli/help.js'
import { WHAT_TO_DO } from '../src/cli/why.js'
import { vx as spawnVx } from './helpers/vx.js'

const TIMEOUT = 30_000

const APP_CONFIG = `
  export default {
    tasks: {
      build: {
        exec: { command: 'cat src/input.txt > out.txt' },
        inputs: { files: ['src/**'] },
        outputs: { files: ['out.txt'] },
        cache: true,
      },
    },
  }
`

async function makeWorkspace(): Promise<string> {
  const root = await makeWorkspaceRoot({ prefix: 'vx-why-', git: false })
  const appDir = path.join(root, 'packages', 'app')
  await mkdir(path.join(appDir, 'src'), { recursive: true })
  await writeFile(path.join(appDir, 'package.json'), JSON.stringify({ name: 'app' }))
  await writeFile(path.join(appDir, 'vx.config.mjs'), APP_CONFIG)
  await writeFile(path.join(appDir, 'src', 'input.txt'), 'v1\n')
  const git = gitIn(root)
  git('init', '-q')
  git('add', '-A')
  return root
}

const vx = (root: string, args: string[], env: Record<string, string> = {}) =>
  spawnVx(root, args, { env })

describe('vx why — a secret-named env input', () => {
  // Its hashes are its value, unsalted: a short one is recoverable from a CI
  // log that printed `vx why` (M-62). The row names it and says it changed.
  it(
    'shows the name and the change, no hash, in text and in json',
    async () => {
      const root = await makeWorkspaceRoot({ prefix: 'vx-why-secret-', git: false })
      try {
        const appDir = path.join(root, 'packages', 'app')
        await mkdir(path.join(appDir, 'src'), { recursive: true })
        await writeFile(path.join(appDir, 'package.json'), JSON.stringify({ name: 'app' }))
        await writeFile(path.join(appDir, 'src', 'input.txt'), 'v1\n')
        await writeFile(
          path.join(appDir, 'vx.config.mjs'),
          `export default { tasks: { build: { exec: { command: 'cat src/input.txt > out.txt' },
            inputs: { files: ['src/**'], env: ['API_TOKEN', 'REGION'] }, outputs: { files: ['out.txt'] }, cache: true } } }\n`,
        )
        const git = gitIn(root)
        git('init', '-q')
        git('add', '-A')
        await vx(root, ['run', 'build', '--all'], { API_TOKEN: 'secret-one', REGION: 'eu' })
        await vx(root, ['run', 'build', '--all'], { API_TOKEN: 'secret-two', REGION: 'us' })
        const text = await vx(root, ['why', 'app#build'])
        expect(
          text.out
            .split('\n')
            .filter((l) => /^\s+changed\s+env\s/.test(l))
            .map((l) => l.trim().replace(/[0-9a-f]{16}/g, '<hash>')),
        ).toEqual([
          'changed  env   API_TOKEN',
          // CONTROL: a name with no secret word keeps its hashes.
          'changed  env   REGION     <hash> → <hash>',
        ])
        const json = JSON.parse((await vx(root, ['why', 'app#build', '--format', 'json'])).out) as {
          diff: { entries: { kind: string; name: string; before?: string; after?: string }[] }
        }
        const token = json.diff.entries.find((e) => e.name === 'API_TOKEN')
        expect([token?.before, token?.after]).toEqual(['***', '***'])
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )

  it(
    'a name only exec.env.secret makes secret is hidden too (M-63)',
    async () => {
      const root = await makeWorkspaceRoot({ prefix: 'vx-why-named-', git: false })
      try {
        const appDir = path.join(root, 'packages', 'app')
        await mkdir(path.join(appDir, 'src'), { recursive: true })
        await writeFile(path.join(appDir, 'package.json'), JSON.stringify({ name: 'app' }))
        await writeFile(path.join(appDir, 'src', 'input.txt'), 'v1\n')
        await writeFile(
          path.join(appDir, 'vx.config.mjs'),
          `export default { tasks: { build: { exec: { command: 'cat src/input.txt > out.txt', env: { secret: ['GH_PAT'] } },
            inputs: { files: ['src/**'], env: ['GH_PAT', 'REGION'] }, outputs: { files: ['out.txt'] }, cache: true } } }\n`,
        )
        const git = gitIn(root)
        git('init', '-q')
        git('add', '-A')
        await vx(root, ['run', 'build', '--all'], { GH_PAT: 'pat-value-one', REGION: 'eu' })
        await vx(root, ['run', 'build', '--all'], { GH_PAT: 'pat-value-two', REGION: 'us' })
        const text = await vx(root, ['why', 'app#build'])
        expect(
          text.out
            .split('\n')
            .filter((l) => /^\s+changed\s+env\s/.test(l))
            .map((l) => l.trim().replace(/[0-9a-f]{16}/g, '<hash>')),
        ).toEqual([
          'changed  env   GH_PAT',
          // CONTROL: a name neither the rule nor the task calls secret.
          'changed  env   REGION  <hash> → <hash>',
        ])
        const json = JSON.parse((await vx(root, ['why', 'app#build', '--format', 'json'])).out) as {
          diff: { entries: { kind: string; name: string; before?: string; after?: string }[] }
        }
        const pat = json.diff.entries.find((e) => e.name === 'GH_PAT')
        expect([pat?.before, pat?.after]).toEqual(['***', '***'])
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )
})

describe('vx why — an input another task rewrites', () => {
  it(
    'names the task that was running when the moved file last changed',
    async () => {
      const root = await makeWorkspace()
      const appDir = path.join(root, 'packages', 'app')
      const libDir = path.join(root, 'packages', 'lib')
      try {
        // app#build rewrites a file lib#check's key reads, as documenso's
        // build rewrites @documenso/lib's translations: each run re-keys
        // lib#check, and app#build, which wrote an input of a task its key
        // folds while it ran, is never saved (upstream-inputs.ts).
        await mkdir(path.join(libDir, 'src'), { recursive: true })
        await writeFile(path.join(libDir, 'package.json'), JSON.stringify({ name: 'lib' }))
        await writeFile(path.join(libDir, 'src', 'gen.txt'), '0\n')
        await writeFile(
          path.join(libDir, 'vx.config.mjs'),
          `export default {
            tasks: { check: { exec: { command: 'true' }, inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true } },
          }`,
        )
        await writeFile(
          path.join(appDir, 'vx.config.mjs'),
          `export default {
            tasks: {
              build: {
                dependsOn: ['lib#check'],
                exec: { command: 'cat src/input.txt > out.txt && date +%s%N > ../lib/src/gen.txt' },
                inputs: { files: ['src/**'] }, outputs: { files: ['out.txt'] }, cache: true,
              },
            },
          }`,
        )
        await vx(root, ['run', 'app#build'])
        await vx(root, ['run', 'app#build'])
        const r = await vx(root, ['why', 'lib#check'])
        expect(r.code).toBe(0)
        expect(r.out).toMatch(
          /\n {2}Changed during a run\n {2}file {22}written while\n {2}packages\/lib\/src\/gen\.txt {2}app#build\n/,
        )
        expect(r.out).toContain('a task that writes a file a key reads re-keys it every run')
        // The `written` row is padded with the kinds it stands beside: a
        // lone `file` kind left it one column of its own.
        const own = (await vx(root, ['why', 'lib#check'])).out.split('\n')
        expect(own.slice(own.findIndex((l) => l === '  What to do') + 1, -1)).toEqual([
          `  file      ${WHAT_TO_DO['file']}`,
          '  written   a task that writes a file a key reads re-keys it every run; give that write its own task with the file as an output, or keep the file out of inputs.files',
        ])
        const j = JSON.parse((await vx(root, ['why', 'lib#check', '--format', 'json'])).out)
        expect(j.writers).toEqual([
          { taskId: 'lib#check', file: 'packages/lib/src/gen.txt', writers: ['app#build'] },
        ])

        // An edit after the run names no writer.
        await writeFile(path.join(libDir, 'src', 'gen.txt'), 'hand\n')
        const later = JSON.parse((await vx(root, ['why', 'lib#check', '--format', 'json'])).out)
        expect(later.writers).toEqual([])
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )
})

describe('vx why — a committed output of the task itself', () => {
  // Every task running as it was written was named, so the advice was to make
  // it an output, which it is.
  it(
    'names the task alone, whatever ran beside it',
    async () => {
      const root = await makeWorkspace()
      try {
        const git = gitIn(root)
        for (const name of ['app', 'lib']) {
          const dir = path.join(root, 'packages', name)
          await mkdir(path.join(dir, 'schema'), { recursive: true })
          await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name }))
          await writeFile(path.join(dir, 'schema', 's'), 'a\n')
          await writeFile(path.join(dir, 'gen.txt'), 'A\n')
          // Each waits for the other to have started, so they overlap.
          await writeFile(
            path.join(dir, 'vx.config.mjs'),
            `export default { tasks: { codegen: {
              exec: { command: 'touch ../up-${name}; until [ -e ../up-${name === 'app' ? 'lib' : 'app'} ]; do sleep 0.02; done; tr a-z A-Z < schema/s > gen.txt; sleep 0.3' },
              inputs: { files: ['schema/**'] }, outputs: { files: ['gen.txt'] }, cache: true,
            } } }`,
          )
        }
        const commit = () => {
          git('add', '-A', 'packages/app', 'packages/lib')
          git('commit', '-qm', 'x')
        }
        commit()
        const codegen = async () => {
          for (const n of ['app', 'lib'])
            await rm(path.join(root, `packages/up-${n}`), { force: true })
          expect((await vx(root, ['run', 'codegen', '--all', '--concurrency', '2'])).code).toBe(0)
        }
        await codegen()
        for (const n of ['app', 'lib'])
          await writeFile(path.join(root, 'packages', n, 'schema', 's'), 'b\n')
        await codegen()
        commit()
        await codegen()
        const j = JSON.parse((await vx(root, ['why', 'app#codegen', '--format', 'json'])).out)
        expect(j.writers).toEqual([
          { taskId: 'app#codegen', file: 'packages/app/gen.txt', writers: ['app#codegen'] },
        ])
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )
})

describe('vx why — a dependency output the key hashes', () => {
  // `inputs.tasks: []` over the dep's outputs, as the input-is-output
  // refusal advises: the key moves only when build's bytes do. The advice
  // said the write re-keyed the task every run and to give it its own task,
  // which it already had.
  it(
    'names no writer for a file its dependency wrote as an output',
    async () => {
      const root = await makeWorkspace()
      const appDir = path.join(root, 'packages', 'app')
      try {
        await writeFile(path.join(appDir, 'src.txt'), '1\n')
        await writeFile(
          path.join(appDir, 'vx.config.mjs'),
          `export default { tasks: {
            build: { exec: { command: 'mkdir -p out && cat src.txt > out/x' }, inputs: { files: ['src.txt'] }, outputs: { files: ['out/'] }, cache: true },
            test: { dependsOn: ['build'], exec: { command: 'cat out/x > res.txt' }, inputs: { files: ['out/**'], tasks: [] }, outputs: { files: ['res.txt'] }, cache: true },
          } }`,
        )
        await vx(root, ['run', 'app#test'])
        await writeFile(path.join(appDir, 'src.txt'), '2\n')
        await vx(root, ['run', 'app#test'])
        const r = await vx(root, ['why', 'app#test'])
        expect(r.out).toContain('cache key changed: file packages/app/out/x')
        expect(r.out).not.toContain('Changed during a run')
        expect(r.out).not.toContain('re-keys it every run')
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )

  // An uncached generator saves no entry to tell its outputs by.
  it.each([
    ['files', "files: ['out/**']"],
    ['workspaceFiles', "files: [], workspaceFiles: ['packages/app/out/**']"],
  ])(
    'names no writer for a file an uncached task declares in outputs.%s',
    async (_, outputs) => {
      const root = await makeWorkspace()
      const appDir = path.join(root, 'packages', 'app')
      try {
        await writeFile(path.join(appDir, 'src.txt'), '1\n')
        await writeFile(
          path.join(appDir, 'vx.config.mjs'),
          `export default { tasks: {
            gen: { exec: { command: 'mkdir -p out; cat src.txt > out/x; sleep 0.1' }, inputs: { files: ['src.txt'] }, outputs: { ${outputs} } },
            test: { dependsOn: ['gen'], exec: { command: 'cat out/x > res.txt' }, inputs: { files: ['out/**'], tasks: [] }, outputs: { files: ['res.txt'] }, cache: true },
          } }`,
        )
        await vx(root, ['run', 'app#test'])
        await writeFile(path.join(appDir, 'src.txt'), '2\n')
        await vx(root, ['run', 'app#test'])
        const r = await vx(root, ['why', 'app#test'])
        expect(r.out).toContain('cache key changed: file packages/app/out/x')
        expect(r.out).not.toContain('Changed during a run')
        expect(r.out).not.toContain('re-keys it every run')
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )
})

describe('vx why — a committed output its own task rewrites', () => {
  it(
    'still says so when a dependant declares the same file',
    async () => {
      const root = await makeWorkspace()
      const appDir = path.join(root, 'packages', 'app')
      const task = (on: string) => `{ dependsOn: [${on}], exec: { command: 'date +%s%N > out.txt' },
        inputs: { files: ['src/**'] }, outputs: { files: ['out.txt'] }, cache: true }`
      try {
        await writeFile(
          path.join(appDir, 'vx.config.mjs'),
          `export default { tasks: { build: ${task('')}, 'build.prod': ${task("'build'")} } }`,
        )
        await writeFile(
          path.join(root, '.vx/workspace.mjs'),
          workspaceWith('run: { rules: { exclusiveOutputs: false } }'),
        )
        await writeFile(path.join(appDir, 'out.txt'), 'committed\n')
        gitIn(root)('add', '-A')
        await vx(root, ['run', 'app#build'])
        await writeFile(path.join(appDir, 'out.txt'), 'hand edit\n')
        await vx(root, ['run', 'app#build'])
        const r = await vx(root, ['why', 'app#build'])
        expect(r.out).toContain('`git checkout` it')
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )

  // A hand edit to a committed output keys by its bytes; a command that
  // writes it differently each run then re-keyed itself forever, and the
  // advice said to give the write its own task or drop the file from
  // inputs.files, though it was an output and in no inputs.files glob.
  it(
    'says to put back what git holds, and that ends the misses',
    async () => {
      const root = await makeWorkspace()
      const appDir = path.join(root, 'packages', 'app')
      try {
        await writeFile(
          path.join(appDir, 'vx.config.mjs'),
          `export default { tasks: { build: {
            exec: { command: 'date +%s%N > out.txt' },
            inputs: { files: ['src/**'] }, outputs: { files: ['out.txt'] }, cache: true,
          } } }`,
        )
        await writeFile(path.join(appDir, 'out.txt'), 'committed\n')
        gitIn(root)('add', '-A')
        await vx(root, ['run', 'app#build'])
        await writeFile(path.join(appDir, 'out.txt'), 'hand edit\n')
        await vx(root, ['run', 'app#build'])
        const r = await vx(root, ['why', 'app#build'])
        expect(r.out).toContain('cache key changed: file packages/app/out.txt')
        expect(r.out).toContain(
          'a committed output keys by its bytes after a hand edit: `git checkout` it',
        )
        gitIn(root)('checkout', '--', 'packages/app/out.txt')
        await vx(root, ['run', 'app#build'])
        await vx(root, ['run', 'app#build'])
        const after = await vx(root, ['why', 'app#build'])
        expect(after.out).toContain('cache key unchanged')
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )
})

describe('vx why — a task that never records a key', () => {
  it(
    'a second run of a persistent task is not called its first, and says why nothing compares',
    async () => {
      const root = await makeWorkspace()
      try {
        await writeFile(
          path.join(root, 'packages', 'app', 'vx.config.mjs'),
          `export default { tasks: { dev: { exec: { command: 'true', persistent: {} } } } }`,
        )
        await vx(root, ['run', 'app#dev'])
        await vx(root, ['run', 'app#dev'])
        const r = await vx(root, ['why', 'app#dev'])
        expect(r.code).toBe(0)
        const lines = r.out.split('\n')
        expect(lines[2]).toMatch(/^ {2}this run {2}\S+ · success · executed · no key$/)
        expect(lines.slice(3)).toEqual([
          '  previous  none with a cache key',
          '  verdict   this task is persistent: it records no cache key — nothing to compare',
          '',
        ])
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )
})

describe('vx why — an upstream that is a group', () => {
  it(
    'follows the moved key through the group to the file, and advises no verb on the group',
    async () => {
      const root = await makeWorkspaceRoot({ prefix: 'vx-why-group-', git: false })
      try {
        await writeEdges(root, { app: ['lib'] })
        const configs: Array<[string, string]> = [
          [
            'app',
            `export default { tasks: {
              prep: { dependsOn: ['^build'] },
              test: { dependsOn: ['prep'], exec: { command: 'true' }, inputs: { files: ['a.txt'] }, outputs: { files: [] }, cache: true },
            } }`,
          ],
          [
            'lib',
            `export default { tasks: {
              build: { exec: { command: 'true' }, inputs: { files: ['a.txt'] }, outputs: { files: [] }, cache: true },
            } }`,
          ],
        ]
        for (const [name, config] of configs) {
          const dir = path.join(root, 'packages', name)
          await mkdir(dir, { recursive: true })
          await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name }))
          await writeFile(path.join(dir, 'a.txt'), name)
          await writeFile(path.join(dir, 'vx.config.mjs'), config)
        }
        const git = gitIn(root)
        git('init', '-q')
        git('add', '-A')
        expect((await vx(root, ['run', 'app#test'])).code).toBe(0)
        await writeFile(path.join(root, 'packages', 'lib', 'a.txt'), 'changed')
        expect((await vx(root, ['run', 'app#test'])).code).toBe(0)

        const j = JSON.parse((await vx(root, ['why', 'app#test', '--format', 'json'])).out) as {
          roots: { chain: string[]; entries: { name: string }[] }[]
        }
        expect(j.roots.map((r) => [r.chain.join(' <- '), r.entries.map((e) => e.name)])).toEqual([
          ['app#test <- app#prep <- lib#build', ['packages/lib/a.txt']],
        ])
        const r = await vx(root, ['why', 'app#test'])
        expect(r.out).toContain('app#test ← app#prep ← lib#build ← file packages/lib/a.txt')
        expect(r.out).not.toContain('vx why app#prep')
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )
})

// A no-op task's key folds its own inputs: "`vx why` on the one whose key
// moved" sent the user to its members, which moved nothing. It records no
// run, so the walk stopped there and named no file: its keys' rows are kept
// now, as an uncached task's are, and the walk goes on into them.
describe('vx why — an upstream that is a no-op task', () => {
  it(
    'names the file that moved its key, and its vx show when no rows are kept',
    async () => {
      const root = await makeWorkspaceRoot({ prefix: 'vx-why-noop-', git: false })
      try {
        await writeEdges(root, { app: ['lib'] })
        const configs: Array<[string, string]> = [
          [
            'app',
            `export default { tasks: {
              test: { dependsOn: ['^build'], exec: { command: 'true' }, inputs: { files: ['a.txt'] }, outputs: { files: [] }, cache: true },
            } }`,
          ],
          ['lib', `export default { tasks: {} }`],
        ]
        for (const [name, config] of configs) {
          const dir = path.join(root, 'packages', name)
          await mkdir(dir, { recursive: true })
          await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name }))
          await writeFile(path.join(dir, 'a.txt'), name)
          await writeFile(path.join(dir, 'vx.config.mjs'), config)
        }
        const git = gitIn(root)
        git('init', '-q')
        git('add', '-A')
        expect((await vx(root, ['run', 'app#test'])).code).toBe(0)
        await writeFile(path.join(root, 'packages', 'lib', 'a.txt'), 'changed')
        expect((await vx(root, ['run', 'app#test'])).code).toBe(0)
        const r = await vx(root, ['why', 'app#test'])
        expect(r.out).toContain('app#test ← lib#build ← file packages/lib/a.txt')
        // CONTROL: with no rows kept (pruned), it says what moves a no-op's key.
        const db = new Database(path.join(root, '.vx', 'cache', 'cache.db'))
        db.run('DELETE FROM key_inputs')
        db.close()
        const bare = await vx(root, ['why', 'app#test'])
        expect(bare.out).toContain(
          'lib#build is a no-op task and records no run; its own inputs or a dependency moved its key, `vx show lib#build` names them',
        )
        expect(bare.out).not.toContain('lib#build is a group')
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )
})

describe('vx why — an upstream that is a server', () => {
  it(
    "names the edited file, the server's own or a library's below it",
    async () => {
      const root = await makeWorkspaceRoot({ prefix: 'vx-why-server-' })
      try {
        const task = (name: string, rest: string): string =>
          `export default { tasks: { ${name}: { ${rest}, inputs: { files: ['src/**'] } } } }\n`
        const lib = await addProject(root, 'lib', {
          config: task(
            'build',
            "exec: { command: 'cp src/a out' }, outputs: { files: ['out'] }, cache: true",
          ),
          files: { 'src/a': '1\n', '.gitignore': 'out\n' },
        })
        const api = await addProject(root, 'api', {
          config: task(
            'dev',
            "dependsOn: ['lib#build'], exec: { command: 'echo up; exec sleep 60', persistent: { readyWhen: 'up' } }",
          ),
          files: { 'src/a': '1\n' },
        })
        await addProject(root, 'e2e', {
          config: task(
            'test',
            "dependsOn: ['api#dev'], exec: { command: 'true' }, outputs: { files: [] }, cache: true",
          ),
          files: { 'src/a': '1\n' },
        })
        const why = async (): Promise<string> => {
          expect((await vx(root, ['run', 'e2e#test'])).code).toBe(0)
          return (await vx(root, ['why', 'e2e#test'])).out
        }
        await why()
        await writeFile(path.join(api, 'src/a'), '2\n')
        expect(await why()).toMatch(/e2e#test ← api#dev ← file packages\/api\/src\/a/)
        await writeFile(path.join(lib, 'src/a'), '2\n')
        expect(await why()).toMatch(/e2e#test ← api#dev ← lib#build ← file packages\/lib\/src\/a/)
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )
})

describe('vx why — a no-op task under a group', () => {
  it(
    'follows the group into the no-op task to the file',
    async () => {
      const root = await makeWorkspaceRoot({ prefix: 'vx-why-noop-group-', git: false })
      try {
        const dir = path.join(root, 'packages', 'app')
        await mkdir(path.join(dir, 'fx'), { recursive: true })
        await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'app' }))
        await writeFile(path.join(dir, 'fx', 'f.txt'), 'one')
        await writeFile(
          path.join(dir, 'vx.config.mjs'),
          `export default { tasks: {
            fixtures: { inputs: { files: ['fx/**'] } },
            prep: { dependsOn: ['fixtures'] },
            test: { dependsOn: ['prep'], exec: { command: 'cat fx/f.txt' }, inputs: { files: [] }, outputs: { files: [] }, cache: true },
          } }`,
        )
        const git = gitIn(root)
        git('init', '-q')
        git('add', '-A')
        expect((await vx(root, ['run', 'app#test'])).code).toBe(0)
        await writeFile(path.join(dir, 'fx', 'f.txt'), 'two')
        expect((await vx(root, ['run', 'app#test'])).code).toBe(0)
        const j = JSON.parse((await vx(root, ['why', 'app#test', '--format', 'json'])).out) as {
          roots: { chain: string[]; entries: { name: string }[] }[]
        }
        expect(j.roots.map((r) => [r.chain.join(' <- '), r.entries.map((e) => e.name)])).toEqual([
          ['app#test <- app#prep <- app#fixtures', ['packages/app/fx/f.txt']],
        ])
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )
})

describe('vx why — a long root-cause chain', () => {
  it(
    'prints the chain’s two ends around a count; JSON keeps it whole',
    async () => {
      const root = await makeWorkspaceRoot({ prefix: 'vx-why-long-', git: false })
      try {
        const dir = path.join(root, 'packages', 'app')
        await mkdir(dir, { recursive: true })
        await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'app' }))
        await writeFile(path.join(dir, 'a.txt'), 'v1')
        await writeFile(path.join(dir, 'b.txt'), 'b')
        // t0 reads the file that moves; t1..t7 each depend on the one below.
        const tasks = Array.from(
          { length: 8 },
          (_, i) =>
            `t${i}: { ${i > 0 ? `dependsOn: ['t${i - 1}'], ` : ''}exec: { command: 'true' }, inputs: { files: ['${i === 0 ? 'a' : 'b'}.txt'] }, outputs: { files: [] }, cache: true },`,
        )
        await writeFile(
          path.join(dir, 'vx.config.mjs'),
          `export default { tasks: {\n${tasks.join('\n')}\n} }`,
        )
        const git = gitIn(root)
        git('init', '-q')
        git('add', '-A')
        expect((await vx(root, ['run', 'app#t7'])).code).toBe(0)
        await writeFile(path.join(dir, 'a.txt'), 'v2')
        expect((await vx(root, ['run', 'app#t7'])).code).toBe(0)

        const r = await vx(root, ['why', 'app#t7'])
        expect(r.out).toContain(
          'app#t7 ← app#t6 ← 3 more ← app#t2 ← app#t1 ← app#t0 ← file packages/app/a.txt',
        )
        const j = JSON.parse((await vx(root, ['why', 'app#t7', '--format', 'json'])).out) as {
          roots: { chain: string[] }[]
          writers: unknown[]
        }
        expect(j.roots.map((x) => x.chain)).toEqual([
          ['app#t7', 'app#t6', 'app#t5', 'app#t4', 'app#t3', 'app#t2', 'app#t1', 'app#t0'],
        ])
        expect(j.writers).toEqual([])
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )
})

describe('vx why — an upstream that ran alone between the dependant runs', () => {
  const A = `export default { tasks: { build: {
    exec: { command: 'true' }, inputs: { files: ['src/**'], env: ['FOO'] }, outputs: { files: [] }, cache: true,
  } } }`
  const B = `export default { tasks: { build: {
    exec: { command: 'true' }, dependsOn: ['a#build'], inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true,
  } } }`
  async function setup(): Promise<string> {
    const root = await makeWorkspaceRoot({ prefix: 'vx-why-alone-', git: false })
    for (const [name, config] of [
      ['a', A],
      ['b', B],
    ] as const) {
      const dir = path.join(root, 'packages', name)
      await mkdir(path.join(dir, 'src'), { recursive: true })
      await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name }))
      await writeFile(path.join(dir, 'vx.config.mjs'), config)
      await writeFile(path.join(dir, 'src', 'x.txt'), 'v1\n')
    }
    const git = gitIn(root)
    git('init', '-q')
    git('add', '-A')
    return root
  }
  const rootsOf = async (root: string): Promise<Array<[string, string[]]>> => {
    const j = JSON.parse((await vx(root, ['why', 'b#build', '--format', 'json'])).out) as {
      roots: { chain: string[]; entries: { kind: string; name: string }[] }[]
    }
    return j.roots.map((r) => [r.chain.join(' <- '), r.entries.map((e) => `${e.kind} ${e.name}`)])
  }

  it(
    "names what moved between the two keys the dependant folded, not the upstream's own last run",
    async () => {
      const root = await setup()
      try {
        expect((await vx(root, ['run', 'b#build'], { FOO: '1' })).code).toBe(0)
        expect((await vx(root, ['run', 'a#build'], { FOO: '2' })).code).toBe(0)
        await writeFile(path.join(root, 'packages', 'a', 'src', 'x.txt'), 'v2\n')
        expect((await vx(root, ['run', 'b#build'], { FOO: '1' })).code).toBe(0)
        expect(await rootsOf(root)).toEqual([['b#build <- a#build', ['file packages/a/src/x.txt']]])
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )

  it(
    'names the root cause when the upstream already ran on the edit before the dependant',
    async () => {
      const root = await setup()
      try {
        expect((await vx(root, ['run', 'b#build'], { FOO: '1' })).code).toBe(0)
        await writeFile(path.join(root, 'packages', 'a', 'src', 'x.txt'), 'v2\n')
        expect((await vx(root, ['run', 'a#build'], { FOO: '1' })).code).toBe(0)
        expect((await vx(root, ['run', 'b#build'], { FOO: '1' })).code).toBe(0)
        expect(await rootsOf(root)).toEqual([['b#build <- a#build', ['file packages/a/src/x.txt']]])
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )
})

describe('vx why — on a failed run', () => {
  // A failure saves no entry, so its key kept no rows: `vx why` on it said
  // only "the key changed", never the edit that broke it.
  it(
    "names the input that moved the failed run's key",
    async () => {
      const root = await makeWorkspace()
      try {
        await writeFile(
          path.join(root, 'packages', 'app', 'vx.config.mjs'),
          `export default { tasks: { build: {
            exec: { command: 'grep -q v1 src/input.txt && cat src/input.txt > out.txt' },
            inputs: { files: ['src/**'] }, outputs: { files: ['out.txt'] }, cache: true,
          } } }`,
        )
        gitIn(root)('add', '-A')
        expect((await vx(root, ['run', 'build', '--all'])).code).toBe(0)
        await writeFile(path.join(root, 'packages', 'app', 'src', 'input.txt'), 'broken\n')
        expect((await vx(root, ['run', 'build', '--all'])).code).toBe(1)
        const json = JSON.parse((await vx(root, ['why', 'app#build', '--format', 'json'])).out) as {
          diff: { entries: { kind: string; name: string }[] }
        }
        expect(json.diff.entries.map((e) => `${e.kind} ${e.name}`)).toEqual([
          'file packages/app/src/input.txt',
        ])
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )
})

describe('vx why — after a failed run', () => {
  // The pretty view labelled the failed run "previous" above a diff taken
  // against the last run that saved an entry, so it named an edit made
  // before the failure as made since (2026-11-11). JSON's note said so.
  it(
    'names the run the diff is against when it is not the previous one',
    async () => {
      const root = await makeWorkspaceRoot({ prefix: 'vx-why-failed-', git: false })
      try {
        const app = path.join(root, 'packages', 'app')
        await mkdir(path.join(app, 'src'), { recursive: true })
        await writeFile(path.join(app, 'package.json'), JSON.stringify({ name: 'app' }))
        await writeFile(
          path.join(app, 'vx.config.mjs'),
          `export default { tasks: { build: {
            exec: { command: 'grep -q good src/input.txt && cat src/*.txt > out.txt' },
            inputs: { files: ['src/**'] }, outputs: { files: ['out.txt'] }, cache: true,
          } } }`,
        )
        await writeFile(path.join(app, 'src', 'input.txt'), 'good\n')
        await writeFile(path.join(app, 'src', 'build.txt'), 'v1\n')
        const git = gitIn(root)
        git('init', '-q')
        git('add', '-A')
        expect((await vx(root, ['run', 'build', '--all'])).code).toBe(0)
        await writeFile(path.join(app, 'src', 'build.txt'), 'v2\n')
        await writeFile(path.join(app, 'src', 'input.txt'), 'bad\n')
        expect((await vx(root, ['run', 'build', '--all'])).code).toBe(1)
        await writeFile(path.join(app, 'src', 'input.txt'), 'good\n')
        expect((await vx(root, ['run', 'build', '--all'])).code).toBe(0)
        // The failed run keeps its key's rows: the diff is against it.
        const against = JSON.parse(
          (await vx(root, ['why', 'app#build', '--format', 'json'])).out,
        ) as {
          diff: { entries: { name: string }[] }
        }
        expect(against.diff.entries.map((e) => e.name)).toEqual(['packages/app/src/input.txt'])
        // A history from before that keeps none: the last run that saved an entry.
        const db = new Database(path.join(root, '.vx', 'cache', 'cache.db'))
        db.run('DELETE FROM key_inputs')
        db.close()

        const json = JSON.parse((await vx(root, ['why', 'app#build', '--format', 'json'])).out) as {
          diff: { previousRunId: string; note: string }
        }
        const r = await vx(root, ['why', 'app#build'])
        expect(r.code).toBe(0)
        const detail = r.out.split('\n').find((l) => l.trimStart().startsWith('detail'))
        expect(detail?.trim()).toBe(`detail    ${json.diff.note}`)
        expect(json.diff.note).toBe(
          `1 cache-key component(s) changed since run ${json.diff.previousRunId}, the last that saved an entry (the previous run ended failed)`,
        )
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )
})

describe('vx why — an upstream whose config moved', () => {
  // "What to do" told the asked task's `vx show` for a config change the
  // root cause made upstream, which prints a config that did not move.
  it(
    "points `vx show` at the root cause's task, not the asked one",
    async () => {
      const root = await makeWorkspaceRoot({ prefix: 'vx-why-upconfig-', git: false })
      try {
        const dir = path.join(root, 'packages', 'app')
        await mkdir(dir, { recursive: true })
        await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'app' }))
        await writeFile(path.join(dir, 'a.txt'), 'a')
        const config = (command: string): string =>
          `export default { tasks: {
            t0: { exec: { command: '${command}' }, inputs: { files: ['a.txt'] }, outputs: { files: [] }, cache: true },
            t1: { dependsOn: ['t0'], exec: { command: 'true' }, inputs: { files: ['a.txt'] }, outputs: { files: [] }, cache: true },
          } }`
        await writeFile(path.join(dir, 'vx.config.mjs'), config('true'))
        const git = gitIn(root)
        git('init', '-q')
        git('add', '-A')
        expect((await vx(root, ['run', 'app#t1'])).code).toBe(0)
        await writeFile(path.join(dir, 'vx.config.mjs'), config('true; true'))
        expect((await vx(root, ['run', 'app#t1'])).code).toBe(0)

        const r = await vx(root, ['why', 'app#t1'])
        expect(r.out).toContain('app#t1 ← app#t0 ← config')
        expect(r.out).toEndWith(
          `  config    ${WHAT_TO_DO['config']!.replace('`vx show <that task>`', '`vx show app#t0`')}\n`,
        )
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )
})

it(
  'a bare name skips a project whose run of it was only skipped',
  async () => {
    const root = await makeWorkspaceRoot({ prefix: 'vx-why-skipped-', git: false })
    try {
      const configs: Array<[string, string]> = [
        [
          'c',
          `export default { tasks: { gate: { exec: { command: 'exit 2' } }, after: { dependsOn: ['gate'], exec: { command: 'true' } } } }\n`,
        ],
        ['d', `export default { tasks: { after: { exec: { command: 'true' } } } }\n`],
      ]
      for (const [name, config] of configs) {
        const dir = path.join(root, 'packages', name)
        await mkdir(dir, { recursive: true })
        await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name }))
        await writeFile(path.join(dir, 'vx.config.mjs'), config)
      }
      gitIn(root)('init', '-q')
      expect((await vx(root, ['run', 'c#after'])).code).toBe(1)
      expect((await vx(root, ['run', 'd#after'])).code).toBe(0)
      const r = await vx(root, ['why', 'after'])
      expect(r.err).not.toContain('pick one')
      expect(r.out.split('\n')[0]).toBe('  Why d#after')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
  TIMEOUT,
)

describe('a bare name that ran in many projects', () => {
  it('lists the first ten and counts the rest', () => {
    // 10,000 projects listed 10,002 lines.
    const ids = Array.from({ length: 12 }, (_, i) => `p${String(i).padStart(2, '0')}#build`)
    expect(ambiguousTask('why', 'build', ids).message).toBe(
      'vx why: "build" ran in 12 projects — pick one:\n' +
        ids
          .slice(0, 10)
          .map((id) => `  ${id}`)
          .join('\n') +
        '\n  … and 2 more (name one as <project>#build)',
    )
  })
})

describe('vx why — what to do names who keyed the component', () => {
  async function setup(): Promise<string> {
    const root = await makeWorkspaceRoot({ prefix: 'vx-why-todo-', git: false })
    const dir = path.join(root, 'packages', 'app')
    await mkdir(path.join(dir, 'src'), { recursive: true })
    await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'app' }))
    await writeFile(path.join(dir, 'vx.config.mjs'), APP_CONFIG)
    await writeFile(path.join(dir, 'src', 'input.txt'), 'v1\n')
    gitIn(root)('init', '-q')
    gitIn(root)('add', '-A')
    return root
  }
  const todo = async (root: string, id: string): Promise<string[]> => {
    const lines = (await vx(root, ['why', id])).out.split('\n')
    return lines.slice(lines.findIndex((l) => l === '  What to do') + 1, -1)
  }

  it(
    'a name that joined inputs.env is said to have joined, not to have moved',
    async () => {
      const root = await setup()
      try {
        expect((await vx(root, ['run', 'build', '--all'])).code).toBe(0)
        await writeFile(
          path.join(root, 'packages', 'app', 'vx.config.mjs'),
          APP_CONFIG.replace("files: ['src/**'] }", "files: ['src/**'], env: ['APP_MODE'] }"),
        )
        expect((await vx(root, ['run', 'build', '--all'])).code).toBe(0)
        expect((await todo(root, 'app#build')).find((l) => l.startsWith('  env'))).toBe(
          '  env       a name joined inputs.env, which re-keys the task by design',
        )
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )

  it(
    'a variable an unchanged pattern now matches is said to be set, not to have joined',
    async () => {
      const root = await setup()
      try {
        await writeFile(
          path.join(root, 'packages', 'app', 'vx.config.mjs'),
          APP_CONFIG.replace("files: ['src/**'] }", "files: ['src/**'], env: ['VXWHYP_*'] }"),
        )
        expect((await vx(root, ['run', 'build', '--all'])).code).toBe(0)
        expect((await vx(root, ['run', 'build', '--all'], { VXWHYP_MODE: 'x' })).code).toBe(0)
        expect((await todo(root, 'app#build')).find((l) => l.startsWith('  env'))).toBe(
          '  env       a variable an inputs.env pattern matches is set now, which re-keys the task by design',
        )
        expect((await vx(root, ['run', 'build', '--all'])).code).toBe(0)
        expect((await todo(root, 'app#build')).find((l) => l.startsWith('  env'))).toBe(
          '  env       a variable an inputs.env pattern matched is unset now, which re-keys the task by design',
        )
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )
})

describe('vx why — a chain of groups', () => {
  // Each task kept a row for every task below its groups, however deep: 1,600
  // packages took 1.6 GB and an index of 75 MB of them.
  it(
    'names the edited task through every group, with no more rows a package than the first',
    async () => {
      const N = 7
      const edges = Object.fromEntries(
        Array.from({ length: N }, (_, i) => [`p${i}`, i === 0 ? [] : [`p${i - 1}`]]),
      )
      const root = await makeWorkspaceRoot({ prefix: 'vx-why-groups-', edges })
      try {
        for (let i = 0; i < N; i++)
          await addProject(root, `p${i}`, {
            config: `export default { tasks: {
              gen: { exec: { command: 'true' }, inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true },
              pre: { dependsOn: ['^pre', 'gen'] },
              t: { dependsOn: ['pre'], exec: { command: 'true' }, inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true },
            } }`,
            files: { 'src/a': `${i}\n` },
          })
        expect((await vx(root, ['run', 't', '--all'])).code).toBe(0)
        await writeFile(path.join(root, 'packages/p0/src/a'), 'edited\n')
        expect((await vx(root, ['run', 't', '--all'])).code).toBe(0)
        const asked = await vx(root, ['why', `p${N - 1}#t`, '--format', 'json'])
        const { roots } = JSON.parse(asked.out) as {
          roots: { chain: string[]; entries: { kind: string; name: string }[] }[]
        }
        expect(roots).toHaveLength(1)
        expect(roots[0]!.chain.at(0)).toBe(`p${N - 1}#t`)
        expect(roots[0]!.chain.at(-1)).toBe('p0#gen')
        expect(roots[0]!.entries.map((e) => e.name)).toEqual(['packages/p0/src/a'])
        const db = new Database(path.join(root, '.vx', 'cache', 'cache.db'), { readonly: true })
        const most = db
          .query('SELECT MAX(json_array_length(components)) AS n FROM entry_inputs')
          .get() as { n: number }
        db.close()
        expect(most.n).toBeLessThan(N + 2)
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )
})
