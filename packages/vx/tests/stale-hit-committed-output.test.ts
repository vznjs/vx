// Stale-cache-hit regressions for a committed build output, split from
// stale-hit-git.test.ts so no shard holds the whole of it (one 120 s shard
// timeout, 2026-11-23). A committed output keys by the version git holds
// while this machine can prove its bytes came from such a key.

import { symlinkSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { localWorkspaceSource, writeLocalWorkspace } from './helpers/local-workspace.js'
import { pluginSource } from './helpers/plugin.js'
import { git, gitInit } from './helpers/workspace.js'
import { vxSync } from './helpers/vx.js'

const TIMEOUT = 60_000

const vx = (cwd: string, ...args: string[]) => vxSync(cwd, args).text

let root: string

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'vx-stale-'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('committed outputs', () => {
  it(
    'a build that rewrites a committed output with new bytes each run hits by its committed version',
    async () => {
      // A committed `dist/` whose build writes a timestamped source map: keyed
      // by the bytes on disk, each run's rewrite moved the next run's key and
      // the build never hit. No input glob reaches the file, so the key folds
      // the version git holds; a staged or committed edit still moves it.
      await Bun.write(path.join(root, 'package.json'), '{"name":"r","private":true}')
      await writeLocalWorkspace(root)
      await Bun.write(
        path.join(root, 'vx.config.mjs'),
        `export default {
           tasks: {
             build: {
               exec: { command: 'mkdir -p dist && cat src/a.txt > dist/index.js && od -An -N8 -tx8 /dev/urandom > dist/index.js.map' },
               inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
             },
           },
         }`,
      )
      await Bun.write(path.join(root, 'src/a.txt'), 'a')
      await Bun.write(path.join(root, 'dist/index.js'), 'a')
      await Bun.write(path.join(root, 'dist/index.js.map'), 'committed')
      await Bun.write(path.join(root, '.gitignore'), '.vx/cache/\n')
      gitInit(root)
      git(root, 'add', '-A')
      git(root, 'commit', '-q', '-m', 'initial')

      await writeLocalWorkspace(root)
      expect(vx(root, 'run', 'build')).not.toMatch(/build[^\n]*up-to-date/)
      const built = await readFile(path.join(root, 'dist/index.js.map'), 'utf8')
      expect(vx(root, 'run', 'build')).toMatch(/build[^\n]*up-to-date/)
      expect(vx(root, 'run', 'build')).toMatch(/build[^\n]*up-to-date/)
      expect(await readFile(path.join(root, 'dist/index.js.map'), 'utf8')).toBe(built)
      // Staged, the bytes are the last build's still.
      git(root, 'add', 'dist/index.js.map')
      expect(vx(root, 'run', 'build')).toMatch(/build[^\n]*up-to-date/)
      await Bun.write(path.join(root, 'src/a.txt'), 'b')
      expect(vx(root, 'run', 'build')).not.toMatch(/build[^\n]*(up-to-date|restored)/)
      expect(await readFile(path.join(root, 'dist/index.js'), 'utf8')).toBe('b')
      // Edit, build, build: the second hits though the map is still dirty.
      expect(vx(root, 'run', 'build')).toMatch(/build[^\n]*up-to-date/)
      await Bun.write(path.join(root, 'src/a.txt'), 'c')
      vx(root, 'run', 'build')
      expect(vx(root, 'run', 'build')).toMatch(/build[^\n]*up-to-date/)
      expect(await readFile(path.join(root, 'dist/index.js'), 'utf8')).toBe('c')
    },
    TIMEOUT,
  )

  it(
    'a build that points a committed link elsewhere hits on the next run',
    async () => {
      await Bun.write(path.join(root, 'package.json'), '{"name":"r","private":true}')
      await writeLocalWorkspace(root)
      await Bun.write(
        path.join(root, 'vx.config.mjs'),
        `export default { tasks: { build: {
           exec: { command: 'n=$(od -An -N4 -tx4 /dev/urandom | tr -d " "); mkdir -p dist/r$n && echo $n > dist/r$n/x && ln -sfn r$n dist/current' },
           inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
         } } }`,
      )
      await Bun.write(path.join(root, 'src/a.txt'), 'a')
      await Bun.write(path.join(root, 'dist/r0/x'), '0')
      symlinkSync('r0', path.join(root, 'dist/current'))
      await Bun.write(path.join(root, '.gitignore'), '.vx/cache/\n')
      gitInit(root)
      git(root, 'add', '-A')
      git(root, 'commit', '-q', '-m', 'initial')

      expect(vx(root, 'run', 'build')).toContain('local 1↑')
      expect(vx(root, 'run', 'build')).toMatch(/build[^\n]*up-to-date/)
    },
    TIMEOUT,
  )

  it(
    'a committed output a remote hit rewrote still hits on the next run',
    async () => {
      // A fresh clone pulls the build from a remote: the restore rewrites the
      // committed source map with the bytes the other machine built. The hit
      // was keyed by the version git holds, yet the next run keyed the now
      // dirty file by its bytes and missed: a remote ingest wrote no input
      // rows to prove what the restore's key folded.
      const remote = path.join(root, 'remote')
      const a = path.join(root, 'a')
      const b = path.join(root, 'b')
      const plugin = pluginSource(
        'org/dir-remote',
        `{ cache: () => {
            const f = (h) => ${JSON.stringify(remote)} + '/' + h
            return {
              has: async (h) => ((await Bun.file(f(h)).exists()) ? {} : null),
              get: async (h) => ((await Bun.file(f(h)).exists()) ? { body: Bun.file(f(h)), durationMs: undefined } : null),
              put: async (h, body) => { await Bun.write(f(h), await body.arrayBuffer()) },
            }
          } }`,
      )
      await Bun.write(path.join(a, 'package.json'), '{"name":"r","private":true}')
      await Bun.write(path.join(a, '.vx/workspace.mjs'), localWorkspaceSource([plugin]))
      await Bun.write(
        path.join(a, 'vx.config.mjs'),
        `export default {
           tasks: {
             build: {
               exec: { command: 'mkdir -p dist && cat src/a.txt > dist/index.js && od -An -N8 -tx8 /dev/urandom > dist/index.js.map' },
               inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
             },
           },
         }`,
      )
      await Bun.write(path.join(a, 'src/a.txt'), 'a')
      await Bun.write(path.join(a, 'dist/index.js'), 'a')
      await Bun.write(path.join(a, 'dist/index.js.map'), 'committed')
      await Bun.write(path.join(a, '.gitignore'), '.vx/cache/\n')
      await Bun.write(path.join(remote, '.keep'), '')
      gitInit(a)
      git(a, 'add', '-A')
      git(a, 'commit', '-q', '-m', 'initial')
      git(root, 'clone', '-q', a, b)

      // Off CI a run writes no remote unless told to.
      expect(vx(a, 'run', 'build', '--cache-policy=local:rw,remote:rw')).not.toMatch(
        /build[^\n]*(up-to-date|restored)/,
      )
      const built = await readFile(path.join(a, 'dist/index.js.map'), 'utf8')
      expect(vx(b, 'run', 'build')).toMatch(/build[^\n]*restored/)
      expect(await readFile(path.join(b, 'dist/index.js.map'), 'utf8')).toBe(built)
      expect(vx(b, 'run', 'build')).toMatch(/build[^\n]*up-to-date/)
      // CONTROL: a hand edit after the restore still moves the key.
      await Bun.write(path.join(b, 'dist/index.js.map'), 'hand')
      expect(vx(b, 'run', 'build')).not.toMatch(/build[^\n]*(up-to-date|restored)/)
    },
    TIMEOUT,
  )

  it(
    'a committed root output a remote hit rewrote after a dry run hits on the next run',
    async () => {
      // A key a dry run left is remembered without what it was made of.
      const remote = path.join(root, 'remote')
      const a = path.join(root, 'a')
      const b = path.join(root, 'b')
      const plugin = pluginSource(
        'org/dir-remote',
        `{ cache: () => {
            const f = (h) => ${JSON.stringify(remote)} + '/' + h
            return {
              has: async (h) => ((await Bun.file(f(h)).exists()) ? {} : null),
              get: async (h) => ((await Bun.file(f(h)).exists()) ? { body: Bun.file(f(h)), durationMs: undefined } : null),
              put: async (h, body) => { await Bun.write(f(h), await body.arrayBuffer()) },
            }
          } }`,
      )
      await Bun.write(
        path.join(a, 'package.json'),
        '{"name":"r","private":true,"workspaces":["packages/*"]}',
      )
      await Bun.write(path.join(a, '.vx/workspace.mjs'), localWorkspaceSource([plugin]))
      await Bun.write(path.join(a, 'packages/p/package.json'), '{"name":"p"}')
      await Bun.write(
        path.join(a, 'packages/p/vx.config.mjs'),
        `export default { tasks: { build: {
           exec: { command: '(cat src/v; od -An -N8 -tx8 /dev/urandom) > ../../api.json' },
           inputs: { files: ['src/**'] },
           outputs: { files: [], workspaceFiles: ['api.json'] }, cache: true } } }`,
      )
      await Bun.write(path.join(a, 'packages/p/src/v'), 'v')
      await Bun.write(path.join(a, 'api.json'), 'committed')
      await Bun.write(path.join(a, '.gitignore'), '.vx/cache/\n')
      await mkdir(remote)
      gitInit(a)
      git(a, 'add', '-A')
      git(a, 'commit', '-q', '-m', 'initial')
      git(root, 'clone', '-q', a, b)
      const all = ['run', 'build', '--all', '--cache-policy=local:rw,remote:rw']
      vx(a, ...all)
      const built = await readFile(path.join(a, 'api.json'), 'utf8')
      // Git's stamps settle first, or no run remembers a key.
      await Bun.sleep(2_100)
      vx(b, ...all, '--dry')
      vx(b, ...all, '--dry')
      expect(vx(b, ...all)).toContain('remote 1↓')
      expect(await readFile(path.join(b, 'api.json'), 'utf8')).toBe(built)
      expect(vx(b, ...all)).toContain('local 1✓')
    },
    TIMEOUT,
  )

  it(
    'a hand edit to a committed output no input glob names still moves the key',
    async () => {
      // CONTROL for the index-OID key: it holds only while the file still has
      // the bytes this machine saved or restored under it. An uncommitted edit
      // the build never writes keys by its bytes: the run keeps it, and no
      // entry under the committed key holds it, so a clean tree later gets
      // the committed bytes back (fuzzcout seed 1 wrote the edit over them).
      await Bun.write(path.join(root, 'package.json'), '{"name":"r","private":true}')
      await writeLocalWorkspace(root)
      await Bun.write(
        path.join(root, 'vx.config.mjs'),
        `export default {
           tasks: {
             build: {
               exec: { command: 'mkdir -p dist && cat src/a.txt > dist/out' },
               inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
             },
           },
         }`,
      )
      await Bun.write(path.join(root, 'src/a.txt'), 'a')
      await Bun.write(path.join(root, 'dist/LICENSE'), 'license v1')
      await Bun.write(path.join(root, '.gitignore'), '.vx/cache/\ndist/out\n')
      gitInit(root)
      git(root, 'add', '-A')
      git(root, 'commit', '-q', '-m', 'initial')

      await writeLocalWorkspace(root)
      vx(root, 'run', 'build')
      expect(vx(root, 'run', 'build')).toMatch(/build[^\n]*up-to-date/)
      await Bun.write(path.join(root, 'dist/LICENSE'), 'hand edit')
      expect(vx(root, 'run', 'build')).not.toMatch(/build[^\n]*(up-to-date|restored)/)
      expect(await readFile(path.join(root, 'dist/LICENSE'), 'utf8')).toBe('hand edit')
      // Saved and stamped by that miss, under a key that folded its bytes:
      // no proof of git's version, so a later miss does not write it back.
      await Bun.write(path.join(root, 'src/a.txt'), 'b')
      vx(root, 'run', 'build')
      expect(await readFile(path.join(root, 'dist/LICENSE'), 'utf8')).toBe('hand edit')
      git(root, 'checkout', '--', 'dist/LICENSE')
      vx(root, 'run', 'build')
      expect(await readFile(path.join(root, 'dist/LICENSE'), 'utf8')).toBe('license v1')
      expect(vx(root, 'run', 'build')).toMatch(/build[^\n]*up-to-date/)
    },
    TIMEOUT,
  )

  it(
    'a command starts from a committed output as it lies, and vx writes it only on a hit',
    async () => {
      // M's rule of 2027-01-01: an append adds its line on every build.
      await Bun.write(path.join(root, 'package.json'), '{"name":"r","private":true}')
      await writeLocalWorkspace(root)
      await Bun.write(
        path.join(root, 'vx.config.mjs'),
        `export default {
           tasks: {
             build: {
               exec: { command: 'mkdir -p dist && cat src/a.txt > dist/out && echo built >> dist/LICENSE' },
               inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
             },
           },
         }`,
      )
      await Bun.write(path.join(root, 'src/a.txt'), 'a')
      await Bun.write(path.join(root, 'dist/LICENSE'), 'license v1\n')
      await Bun.write(path.join(root, '.gitignore'), '.vx/cache/\ndist/out\n')
      gitInit(root)
      git(root, 'add', '-A')
      git(root, 'commit', '-q', '-m', 'initial')

      await writeLocalWorkspace(root)
      const license = () => readFile(path.join(root, 'dist/LICENSE'), 'utf8')
      vx(root, 'run', 'build')
      expect(await license()).toBe('license v1\nbuilt\n')
      expect(vx(root, 'run', 'build')).toMatch(/build[^\n]*up-to-date/)
      await Bun.write(path.join(root, 'src/a.txt'), 'b')
      vx(root, 'run', 'build')
      expect(await license()).toBe('license v1\nbuilt\nbuilt\n')
      expect(vx(root, 'run', 'build')).toMatch(/build[^\n]*up-to-date/)
      // Keyed by its bytes, a hand edit is built over.
      await rm(path.join(root, 'dist/LICENSE'))
      await Bun.write(path.join(root, 'dist/LICENSE'), 'hand edit\n')
      vx(root, 'run', 'build')
      expect(await license()).toBe('hand edit\nbuilt\n')
      // Back at git's version, the build that started from it is a hit, which writes it.
      git(root, 'checkout', '--', 'dist/LICENSE')
      await Bun.write(path.join(root, 'src/a.txt'), 'a')
      expect(vx(root, 'run', 'build')).toMatch(/build[^\n]*restored/)
      expect(await license()).toBe('license v1\nbuilt\n')
    },
    TIMEOUT,
  )

  it(
    'a task that keeps its outputs writes them all where git’s versions went back',
    async () => {
      // As `tsc --incremental` over a committed `dist`: its state file, which
      // git ignores, names the sources built. Git's version of an output put
      // back before the run stayed, and was saved as this build.
      await Bun.write(path.join(root, 'package.json'), '{"name":"r","private":true}')
      const step =
        'for f in a b; do cmp -s src/$f dist/.state-$f || { cp src/$f dist/$f; cp src/$f dist/.state-$f; }; done'
      await Bun.write(
        path.join(root, 'vx.config.mjs'),
        `export default {
           tasks: {
             build: {
               exec: { command: '${step}' },
               inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'], clean: false }, cache: true,
             },
           },
         }`,
      )
      for (const f of ['src/a', 'src/b', 'dist/a', 'dist/b'])
        await Bun.write(path.join(root, f), 'v1')
      await Bun.write(path.join(root, '.gitignore'), '.vx/cache/\n.state-*\n')
      await writeLocalWorkspace(root)
      gitInit(root)
      git(root, 'add', '-A')
      git(root, 'commit', '-q', '-m', 'initial')
      const dist = async () =>
        `${await readFile(path.join(root, 'dist/a'), 'utf8')} ${await readFile(path.join(root, 'dist/b'), 'utf8')}`
      vx(root, 'run', 'build')
      await Bun.write(path.join(root, 'src/a'), 'v2')
      vx(root, 'run', 'build')
      expect(await dist()).toBe('v2 v1')
      await Bun.write(path.join(root, 'src/b'), 'v2')
      vx(root, 'run', 'build')
      expect(await dist()).toBe('v2 v2')
      expect(vx(root, 'run', 'build')).toMatch(/build[^\n]*up-to-date/)
      expect(await dist()).toBe('v2 v2')
    },
    TIMEOUT,
  )

  // The build was saved under the key that names git's text, and a fresh clone
  // hit it: `json 2` with sources that never make it (2027-01-01).
  it(
    'a build that started from an older build’s text is not the result for git’s text',
    async () => {
      await Bun.write(path.join(root, 'package.json'), '{"name":"r","private":true}')
      await writeLocalWorkspace(root)
      await Bun.write(
        path.join(root, 'vx.config.mjs'),
        `export default { tasks: { gen: {
           exec: { command: '. ./src/set && echo $v > gen/$kind' },
           inputs: { files: ['src/**'] }, outputs: { files: ['gen/**'] }, cache: true,
         } } }`,
      )
      const set = (kind: string, v: number) =>
        Bun.write(path.join(root, 'src/set'), `kind=${kind}\nv=${v}\n`)
      const lies = async () =>
        (
          await Promise.all(
            ['json', 'yaml'].map((f) => readFile(path.join(root, 'gen', f), 'utf8')),
          )
        )
          .join('')
          .split('\n')
          .slice(0, 2)
      await set('json', 1)
      await Bun.write(path.join(root, 'gen/json'), '1\n')
      await Bun.write(path.join(root, 'gen/yaml'), '0\n')
      await Bun.write(path.join(root, '.gitignore'), '.vx/cache/\n')
      gitInit(root)
      git(root, 'add', '-A')
      git(root, 'commit', '-q', '-m', 'initial')

      await set('json', 2)
      vx(root, 'run', 'gen')
      await set('yaml', 2)
      vx(root, 'run', 'gen')
      expect(await lies()).toEqual(['2', '2'])
      expect(vx(root, 'run', 'gen')).toMatch(/gen[^\n]*up-to-date/)
      // As a fresh clone with the same edit has them.
      git(root, 'checkout', '--', 'gen')
      expect(vx(root, 'run', 'gen')).toContain('local 1↑')
      expect(await lies()).toEqual(['1', '2'])
      expect(vx(root, 'run', 'gen')).toMatch(/gen[^\n]*up-to-date/)
    },
    TIMEOUT,
  )

  // The hit is laid ahead of the dependency and asked again after it: vx's own
  // file read as a person's, and the command ran in every fresh clone.
  it(
    'a hit laid before an uncached dependency ends is no change of its committed output',
    async () => {
      await Bun.write(path.join(root, 'package.json'), '{"name":"r","private":true}')
      await writeLocalWorkspace(root)
      await Bun.write(
        path.join(root, 's/vx.config.mjs'),
        `export default { name: 's', tasks: { version: {
           exec: { command: 'sleep 0.3; date +%N > o' }, inputs: { files: ['a'] }, outputs: { files: ['o'] },
         } } }`,
      )
      await Bun.write(
        path.join(root, 'p/vx.config.mjs'),
        `export default { name: 'p', tasks: { gen: {
           dependsOn: ['s#version'],
           exec: { command: 'cat src/a > gen/all.js; echo ran >> ../ran.log' },
           inputs: { files: ['src/**'] }, outputs: { files: ['gen/**'] }, cache: true,
         } } }`,
      )
      for (const [f, text] of Object.entries({
        's/a': 'a',
        'p/src/a': '2\n',
        'p/gen/all.js': '1\n',
        '.gitignore': '.vx/cache/\nran.log\no\n',
      }))
        await Bun.write(path.join(root, f), text)
      gitInit(root)
      git(root, 'add', '-A')
      git(root, 'commit', '-q', '-m', 'initial')

      vx(root, 'run', 'p#gen')
      git(root, 'checkout', '--', 'p/gen')
      const said = vx(root, 'run', 'p#gen')
      expect(said).not.toContain('was changed')
      expect(await readFile(path.join(root, 'ran.log'), 'utf8')).toBe('ran\n')
      expect(await readFile(path.join(root, 'p/gen/all.js'), 'utf8')).toBe('2\n')
    },
    TIMEOUT,
  )

  it(
    'a forced build over the last one is not the result for git’s text',
    async () => {
      await Bun.write(path.join(root, 'package.json'), '{"name":"r","private":true}')
      await writeLocalWorkspace(root)
      await Bun.write(
        path.join(root, 'vx.config.mjs'),
        `export default { tasks: { build: {
           exec: { command: 'cat src/a.txt >> dist/log' },
           inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
         } } }`,
      )
      await Bun.write(path.join(root, 'src/a.txt'), 'a\n')
      await Bun.write(path.join(root, 'dist/log'), 'start\n')
      await Bun.write(path.join(root, '.gitignore'), '.vx/cache/\n')
      gitInit(root)
      git(root, 'add', '-A')
      git(root, 'commit', '-q', '-m', 'initial')
      const log = () => readFile(path.join(root, 'dist/log'), 'utf8')

      vx(root, 'run', 'build')
      vx(root, 'run', 'build', '--force')
      expect(await log()).toBe('start\na\na\n')
      expect(vx(root, 'run', 'build')).toMatch(/build[^\n]*up-to-date/)
      git(root, 'checkout', '--', 'dist')
      expect(vx(root, 'run', 'build')).toMatch(/build[^\n]*restored/)
      expect(await log()).toBe('start\na\n')
    },
    TIMEOUT,
  )

  it(
    'a task that stages a committed output mid-run re-keys the build after it',
    async () => {
      // The build keys `dist/x` by what git holds. A task before it in the
      // same run `git add`s the edited bytes: keyed by the index the run
      // listed, the build hit the entry built over v1 and wrote v1 back over
      // the staged v2.
      await Bun.write(path.join(root, 'package.json'), '{"name":"r","private":true}')
      await writeLocalWorkspace(root)
      await Bun.write(
        path.join(root, 'vx.config.mjs'),
        `export default {
           tasks: {
             stage: { exec: { command: 'if [ -f stage-me ]; then git add dist/x; fi' }, cache: false },
             build: {
               exec: { command: 'mkdir -p dist && cat src/a.txt > dist/out' },
               dependsOn: ['stage'],
               inputs: { files: ['src/**'], tasks: [] }, outputs: { files: ['dist/**'] }, cache: true,
             },
           },
         }`,
      )
      await Bun.write(path.join(root, 'src/a.txt'), 'a')
      await Bun.write(path.join(root, 'dist/x'), 'v1')
      await Bun.write(path.join(root, '.gitignore'), '.vx/cache/\ndist/out\nstage-me\n')
      gitInit(root)
      git(root, 'add', '-A')
      git(root, 'commit', '-q', '-m', 'initial')

      await writeLocalWorkspace(root)
      vx(root, 'run', 'build')
      expect(vx(root, 'run', 'build')).toMatch(/build[^\n]*up-to-date/)
      await Bun.write(path.join(root, 'dist/x'), 'v2')
      await Bun.write(path.join(root, 'stage-me'), '')
      expect(vx(root, 'run', 'build')).not.toMatch(/build[^\n]*(up-to-date|restored)/)
      expect(await readFile(path.join(root, 'dist/x'), 'utf8')).toBe('v2')
    },
    TIMEOUT,
  )

  it(
    'a hand edit to a committed output an input glob names still moves the key',
    async () => {
      // CONTROL for the test above: `src/gen.txt` is an output and `src/**`
      // names it, so its bytes on disk key the task. An uncommitted edit must
      // run the task, not restore the entry's bytes over the edit.
      await Bun.write(path.join(root, 'package.json'), '{"name":"r","private":true}')
      await writeLocalWorkspace(root)
      await Bun.write(
        path.join(root, 'vx.config.mjs'),
        `export default {
           tasks: {
             build: {
               exec: { command: 'cat src/gen.txt src/a.txt > out.txt && cp src/gen.txt src/gen.txt.tmp && mv src/gen.txt.tmp src/gen.txt' },
               inputs: { files: ['src/**'] }, outputs: { files: ['src/gen.txt', 'out.txt'] }, cache: true,
             },
           },
         }`,
      )
      await Bun.write(path.join(root, 'src/a.txt'), 'a')
      await Bun.write(path.join(root, 'src/gen.txt'), 'gen v1\n')
      await Bun.write(path.join(root, '.gitignore'), '.vx/cache/\nout.txt\n')
      gitInit(root)
      git(root, 'add', '-A')
      git(root, 'commit', '-q', '-m', 'initial')

      await writeLocalWorkspace(root)
      vx(root, 'run', 'build')
      expect(vx(root, 'run', 'build')).toMatch(/build[^\n]*up-to-date/)
      await Bun.write(path.join(root, 'src/gen.txt'), 'gen hand edit\n')
      expect(vx(root, 'run', 'build')).not.toMatch(/build[^\n]*(up-to-date|restored)/)
      expect(await readFile(path.join(root, 'src/gen.txt'), 'utf8')).toBe('gen hand edit\n')
      expect(await readFile(path.join(root, 'out.txt'), 'utf8')).toBe('gen hand edit\na')
    },
    TIMEOUT,
  )

  it(
    'a staged file under a folder that became a link to itself keys as absent',
    async () => {
      // With a committed output and a staged change, the key read each staged
      // file's lstat; `src/d/e` under `src/d -> d` threw ELOOP and the task
      // failed "internal error" (stale-hit fuzzer, 2026-11-29).
      await Bun.write(path.join(root, 'package.json'), '{"name":"r","private":true}')
      await writeLocalWorkspace(root)
      await Bun.write(
        path.join(root, 'vx.config.mjs'),
        `export default {
           tasks: {
             build: {
               exec: { command: 'mkdir -p dist && echo built > dist/index.js' },
               inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
             },
           },
         }`,
      )
      await Bun.write(path.join(root, 'src/d/e'), 'a')
      await Bun.write(path.join(root, 'dist/index.js'), 'committed')
      await Bun.write(path.join(root, '.gitignore'), '.vx/cache/\n')
      gitInit(root)
      git(root, 'add', '-A')
      git(root, 'commit', '-q', '-m', 'initial')
      await writeLocalWorkspace(root)
      vx(root, 'run', 'build')
      await Bun.write(path.join(root, 'src/d/e'), 'b')
      git(root, 'add', 'src/d/e')
      await rm(path.join(root, 'src/d'), { recursive: true })
      symlinkSync('d', path.join(root, 'src/d'))
      const out = vx(root, 'run', 'build')
      expect(out).not.toContain('internal error')
      expect(out).toMatch(/build[^\n]*success/)
    },
    TIMEOUT,
  )

  it(
    'a task with no input files still keys a committed output another branch changed',
    async () => {
      // `files: []` keys only the committed output, and the run key memo's
      // token named no files for it: after a checkout to a branch whose
      // committed `out` differs, a warm run took the old key and restored
      // the other branch's build over it.
      await Bun.write(path.join(root, 'package.json'), '{"name":"r","private":true}')
      await writeLocalWorkspace(root)
      await Bun.write(
        path.join(root, 'vx.config.mjs'),
        `export default {
           tasks: {
             build: {
               exec: { command: 'echo built >> out' },
               inputs: { files: [] }, outputs: { files: ['out'] }, cache: true,
             },
           },
         }`,
      )
      await Bun.write(path.join(root, 'out'), 'v1\n')
      await Bun.write(path.join(root, '.gitignore'), '.vx/cache/\n')
      gitInit(root)
      git(root, 'add', '-A')
      git(root, 'commit', '-q', '-m', 'initial')
      git(root, 'checkout', '-q', '-b', 'other')
      await Bun.write(path.join(root, 'out'), 'v2\n')
      git(root, 'commit', '-q', '-am', 'v2')
      git(root, 'checkout', '-q', '-')

      await writeLocalWorkspace(root)
      vx(root, 'run', 'build')
      // CONTROL: the warm run that remembers the keys.
      expect(vx(root, 'run', 'build')).toMatch(/build[^\n]*up-to-date/)
      git(root, 'checkout', '-q', '--', 'out')
      git(root, 'checkout', '-q', 'other')
      expect(vx(root, 'run', 'build')).not.toMatch(/build[^\n]*(up-to-date|restored)/)
      expect(await readFile(path.join(root, 'out'), 'utf8')).toBe('v2\nbuilt\n')
    },
    TIMEOUT,
  )
})
