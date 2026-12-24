// SRT reads a Linux path holding `*` or `?` as a glob, as it does `[`
// (B-57, B-59, B-60), and no spelling makes either literal: a read grant
// of `a*b.txt` also granted `aXb.txt`, a write grant holding one was
// dropped, and a project under `w*s/` granted its siblings' files. A
// backslash SRT skips outright: Bun's realpath refuses such a path, so a
// sandboxed project under `back\\slash/` saw nothing and ran in $HOME.
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { realpathSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { initSandbox, resetSandbox } from '@vzn/vx-sandbox/testing'
import { resolveSandboxConfig } from '@vzn/vx-sandbox/testing'
import { runSandboxed } from '@vzn/vx-sandbox/testing'
import { bindableReads, bindableWrites } from '@vzn/vx-sandbox/testing'
import { sandboxRequestFor } from '@vzn/vx-sandbox/testing'
import type { TaskNode } from '../src/graph/index.js'
import { makeBox } from './helpers/box.js'
import { sandboxAvailable } from './helpers/sandbox-gate.js'
import { addProject, makeWorkspace as workspaceIn } from './helpers/workspace.js'
import { run } from './helpers/orchestrator.js'
import {
  TIMEOUT,
  type Fixture,
  collectingLogger,
  expectOk,
  makeWorkspace,
} from './helpers/sandbox-fixture.js'

const linux = process.platform === 'linux'

describe.skipIf(!linux)('a grant holding * or ?', () => {
  it('a read grant is left out and said once; a bracket is not', () => {
    const said: string[] = []
    const spy = spyOn(process.stderr, 'write').mockImplementation((s: string | Uint8Array) => {
      said.push(String(s))
      return true
    })
    try {
      // A trailing `/**` is SRT's to strip, not a glob it reads.
      const grants = [
        '/w/p/a*b.txt',
        '/w/p/q?.txt',
        '/w/p/b\\s.txt',
        '/w/p/[id].tsx',
        '/w/p/x.txt',
        '/w/d/**',
      ]
      expect(bindableReads(grants)).toEqual(['/w/p/[id].tsx', '/w/p/x.txt', '/w/d/**'])
      bindableReads(grants)
      expect(said).toEqual([
        `[vx] sandbox: the read grant /w/p/a*b.txt holds a *, which the Linux sandbox reads as ` +
          `a pattern that also matches its siblings, so it is not granted. Rename it, or grant ` +
          `the directory above it: /w/p/\n`,
        `[vx] sandbox: the read grant /w/p/q?.txt holds a ?, which the Linux sandbox reads as ` +
          `a pattern that also matches its siblings, so it is not granted. Rename it, or grant ` +
          `the directory above it: /w/p/\n`,
        `[vx] sandbox: the read grant /w/p/b\\s.txt holds a backslash, which the Linux sandbox ` +
          `cannot resolve, so it is not granted. Rename it, or grant the directory above it: ` +
          `/w/p/\n`,
      ])
    } finally {
      spy.mockRestore()
    }
  })

  // bwrap takes any name but one its own words cut at a backslash.
  it('a write grant binds, but for a backslash, said once', () => {
    const said: string[] = []
    const spy = spyOn(process.stderr, 'write').mockImplementation((s: string | Uint8Array) => {
      said.push(String(s))
      return true
    })
    try {
      // `dist/` does not exist, so it binds as a file would: its directory.
      expect(bindableWrites(['/w/p/out*/', '/w/p/o\\ut/', '/w/p/dist/', '/w/d/**'])).toEqual([
        '/w/p',
        '/w/d',
      ])
      expect(said).toEqual([
        `[vx] sandbox: the write grant /w/p/o\\ut/ holds a backslash, and the Linux sandbox ` +
          `mounts no write path that does, so a write under it is refused. Grant the directory ` +
          `above it instead: /w/p/\n`,
      ])
    } finally {
      spy.mockRestore()
    }
  })
})

describe('a project under a directory holding * or ?', () => {
  let root = ''
  beforeEach(async () => {
    root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'vx-glob-req-')))
  })
  afterEach(() => rm(root, { recursive: true, force: true }))

  const request = (dir: string) => {
    const node: TaskNode = {
      id: 'proj#build',
      projectName: 'proj',
      projectDir: dir,
      taskName: 'build',
      config: { exec: { command: 'true' } },
      deps: [],
      requested: true,
    }
    return sandboxRequestFor(node, { allow: { write: ['dist/'] } }, root, undefined).then(
      () => 'resolved',
      (e: unknown) => (e as Error).message,
    )
  }

  it.each(['w*s', 'w?s'])('%s resolves on Linux', async (name) => {
    const dir = path.join(root, name, 'proj')
    await mkdir(dir, { recursive: true })
    expect(await request(dir)).toBe(
      linux
        ? 'resolved'
        : `exec.sandbox: ${dir} holds [, ], * or ?, which the macOS sandbox reads as a ` +
            `pattern, not a name — rename the directory, or run the task without exec.sandbox`,
    )
  })

  // The fact the backslash rows leaned on stopped holding in Bun 1.4.4:
  // realpath now finds the path. The refusal below and the workarounds for
  // it (util/real-path.ts) can go once the sandbox is shown to mount it.
  it.skipIf(!linux)("Bun's realpath finds a path holding a backslash (1.4.4)", async () => {
    const dir = path.join(root, 'back\\slash')
    await mkdir(dir)
    expect(statSync(dir).isDirectory()).toBe(true)
    expect(realpathSync(dir)).toBe(dir)
  })

  it.skipIf(!linux)('a backslash is refused with the directory named', async () => {
    const dir = path.join(root, 'back\\slash', 'proj')
    await mkdir(dir, { recursive: true })
    expect(await request(dir)).toBe(
      `exec.sandbox: ${dir} holds a backslash, which the Linux sandbox cannot resolve, so ` +
        `it mounts none of the project — rename the directory, or run the task without exec.sandbox`,
    )
  })

  it('CONTROL: the same project a directory over resolves', async () => {
    const dir = path.join(root, 'ws', 'proj')
    await mkdir(dir, { recursive: true })
    expect(await request(dir)).toBe('resolved')
  })
})

const available = await sandboxAvailable('sandbox glob-char test')

describe.skipIf(!available || !linux)('a sandboxed read of a file named with * or ?', () => {
  let dir = ''
  beforeEach(async () => {
    dir = realpathSync(await mkdtemp(path.join(os.tmpdir(), 'vx-glob-')))
    await initSandbox()
  })
  afterEach(async () => {
    await resetSandbox()
    await rm(dir, { recursive: true, force: true })
  })

  it('grants no glob sibling, and the refused read is reported', async () => {
    const proj = path.join(dir, 'proj')
    await mkdir(proj, { recursive: true })
    for (const f of ['a*b.txt', 'aXb.txt', 'q?.txt', 'qZ.txt', 'b\\s.txt', 'x.txt']) {
      await writeFile(path.join(proj, f), f)
    }
    const spy = spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      const r = await runSandboxed({
        command: "for f in x.txt aXb.txt qZ.txt 'a*b.txt' 'b\\s.txt'; do cat < \"$f\"; done; true",
        cwd: proj,
        env: process.env,
        baseAllowRead: [],
        baseDenyRead: [dir],
        reportWithin: proj,
        reportLinked: [],
        config: resolveSandboxConfig(
          { allow: { read: ['a\\*b.txt', 'q\\?.txt', 'b\\\\s.txt', 'x.txt'] } },
          proj,
        ),
      })
      expect([
        r.stdout,
        r.violations.map((v) => String(v.target)).sort((a, b) => a.localeCompare(b)),
      ]).toEqual([
        'x.txt',
        ['a*b.txt', 'aXb.txt', 'b\\s.txt', 'qZ.txt'].map((f) => path.join(proj, f)),
      ])
    } finally {
      spy.mockRestore()
    }
  })
})

// A grant's brace is alternation, as a task glob's is: `c{a,b}` named a
// literal no project holds and granted nothing, with no word, and the
// escaped `c\{a,b\}` was dropped for its backslash.
describe.skipIf(!available || !linux)('a sandboxed read under a brace grant', () => {
  let dir = ''
  beforeEach(async () => {
    dir = realpathSync(await mkdtemp(path.join(os.tmpdir(), 'vx-brace-')))
    await initSandbox()
  })
  afterEach(async () => {
    await resetSandbox()
    await rm(dir, { recursive: true, force: true })
  })

  it('grants each alternative, and an escaped brace names the braced file', async () => {
    const proj = path.join(dir, 'proj')
    await mkdir(proj, { recursive: true })
    for (const f of ['ca', 'cb', 'cc', 'd{a,b}', 'da']) await writeFile(path.join(proj, f), f)
    const r = await runSandboxed({
      command: 'for f in ca cb cc \'d{a,b}\' da; do cat < "$f"; done; true',
      cwd: proj,
      env: process.env,
      baseAllowRead: [],
      baseDenyRead: [dir],
      reportWithin: proj,
      reportLinked: [],
      config: resolveSandboxConfig({ allow: { read: ['c{a,b}', 'd\\{a,b\\}'] } }, proj),
    })
    expect([
      r.stdout,
      r.violations.map((v) => String(v.target)).sort((a, b) => a.localeCompare(b)),
    ]).toEqual(['cacbd{a,b}', ['cc', 'da'].map((f) => path.join(proj, f))])
  })
})

describe.skipIf(!linux || !(await sandboxAvailable('bracketed project')))(
  'a sandboxed project under a directory holding [, ], * or ?',
  () => {
    // Refused until 2026-11-22 (conformance growth: `packages/[legacy]`).
    // vx's globs read past the project's own name (`nameDir`), and SRT is
    // handed each such path literal, so it runs and caches as any project.
    let fixture: Fixture
    beforeEach(async () => {
      fixture = await makeWorkspace()
    })
    afterEach(async () => {
      await rm(fixture.root, { recursive: true, force: true })
    })

    const project = async (name: string, command: string, read: string, write?: string) => {
      const d0 = await addProject(fixture.root, 'legacy', {
        files: { 'src/x.txt': 'hi', 'secret.txt': 's' },
        config: `export default { tasks: { build: {
          exec: { command: '${command}', sandbox: { allow: { read: ['${read}']${
            write === undefined ? '' : `, write: ['${write}']`
          } } } },
          inputs: { files: ['src/**'] },
          ${write === undefined ? '' : `outputs: { files: ['${write.endsWith('/') ? `${write}**` : write}'] }, cache: true,`}
        } } }`,
      })
      const dir = path.join(path.dirname(d0), name)
      await rename(d0, dir)
      return dir
    }

    for (const name of ['[legacy]', 'a*b', 'q?']) {
      for (const [write, file, read] of [
        ['dist/', 'dist/o', 'src/'],
        ['out.txt', 'out.txt', 'src/'],
        ['gen/*.js', 'gen/a.js', '.'],
      ] as const) {
        it(
          `${name}: write ${write} lands, caches and restores`,
          async () => {
            const dir = await project(name, `cat src/x.txt > ${file}`, read, write)
            const go = () =>
              run({ cwd: fixture.root, tasks: ['build'], log: collectingLogger(fixture) })
            expectOk(await go(), fixture)
            expect(await readFile(path.join(dir, file), 'utf8')).toBe('hi')
            await rm(path.join(dir, file))
            const again = await go()
            expectOk(again, fixture)
            expect(again.outcomes[0]?.status).toBe('cache-hit')
            expect(await readFile(path.join(dir, file), 'utf8')).toBe('hi')
          },
          TIMEOUT,
        )
      }
      it(
        `${name}: a read or a write no grant covers is still refused`,
        async () => {
          for (const command of ['cat secret.txt', 'echo x > src/y']) {
            await rm(path.join(fixture.root, 'packages', name), { recursive: true, force: true })
            await project(name, command, 'src/')
            const r = await run({
              cwd: fixture.root,
              tasks: ['build'],
              log: collectingLogger(fixture),
            })
            expect([command, r.ok]).toEqual([command, false])
          }
        },
        TIMEOUT,
      )
    }
  },
)

// `[client]/shop` beside `[client]/shared`: the file granted there was
// "No such file", with the advice to grant the path that was granted.
it.skipIf(!linux || !(await sandboxAvailable('bracketed checkout folder')))(
  'a hermetic task reads what it is granted beside a checkout under [client]/',
  async () => {
    const above = await realpath(await mkdtemp(path.join(os.tmpdir(), 'vx-above-')))
    try {
      const beside = path.join(above, '[client]')
      await mkdir(path.join(beside, 'shared'), { recursive: true })
      for (const f of ['x.txt', 'y.txt']) await writeFile(path.join(beside, 'shared', f), f)
      const root = await workspaceIn({ dir: beside })
      const read = ['../../../shared/x.txt', '../../../shared/y*']
      const command = 'read x < ../../../shared/x.txt; read y < ../../../shared/y.txt; echo $x $y'
      const task = { exec: { command, sandbox: { hermetic: true, allow: { read } } } }
      await addProject(root, 'app', `export default ${JSON.stringify({ tasks: { t: task } })}`)
      const fx = { root, log: [] as string[], err: [] as string[] }
      const r = await run({ cwd: root, tasks: ['t'], log: collectingLogger(fx) })
      expectOk(r, fx)
      expect(fx.log.join('')).toContain('x.txt y.txt')
    } finally {
      await rm(above, { recursive: true, force: true })
    }
  },
  TIMEOUT,
)

// Each file a pattern grants is a name: `app/[id]/x.ts` read as a pattern
// counted all of `app/` as granted, and what was granted as hidden.
describe.skipIf(!linux || !(await sandboxAvailable('route folder grants')))(
  'inputs in a route folder',
  () => {
    it.each(['plain', '[id]', '[...slug]'])('%s', async (name) => {
      const at = `app/${name}`
      const b = await makeBox({ [`${at}/page.tsx`]: 'a', [`${at}/x.ts`]: 'b' })
      const task = {
        inputs: { files: ['app/**'] },
        outputs: { files: ['dist/**'] },
        cache: true,
      }
      try {
        const t = (read: string) =>
          b.task('cp -r app/. dist/', { read: [read], write: ['dist/'] }, { task })
        const part = await t('app/**/*.ts')
        expect([part.status, part.lines.join()]).toEqual([
          'failed',
          expect.stringContaining(`${at}/page.tsx`),
        ])
        const all = await t('app/**/*.{ts,tsx}')
        expect([all.status, all.lines, all.said.includes('hid')]).toEqual(['success', [], false])
      } finally {
        await rm(b.root, { recursive: true, force: true })
      }
    })
  },
)

describe.skipIf(!linux || !(await sandboxAvailable('ignored route folder')))(
  'sandbox.ignore and a folder named in brackets',
  () => {
    const more = (ignore: object) => ({ sandbox: { ignore } })

    it('takes the folder by its escaped name, as a grant does, and no other', async () => {
      const b = await makeBox({ 'app/[id]/x': 'x', 'app/i/x': 'x' })
      const ignored = more({ write: ['app/\\[id\\]/'], read: ['app/\\[id\\]/'] })
      const t = (command: string) => b.task(command, { write: ['dist/'] }, ignored)
      try {
        const own = await t('echo x 2>/dev/null > "app/[id]/n"; cat "app/[id]/x" 2>/dev/null; true')
        expect([own.status, own.lines]).toEqual(['success', []])
        const other = await t('echo x 2>/dev/null > app/i/n; true')
        expect(other.status).toBe('failed')
      } finally {
        await rm(b.root, { recursive: true, force: true })
      }
    })

    it('matches a pattern in a workspace that lies under one', async () => {
      const above = await realpath(await mkdtemp(path.join(os.tmpdir(), 'vx-above-')))
      try {
        const beside = path.join(above, '[client]')
        await mkdir(beside)
        const root = await workspaceIn({ dir: beside })
        const sandbox = { allow: {}, ignore: { write: ['app/**'] } }
        const command = 'echo x 2>/dev/null > app/n; true'
        const config = { tasks: { t: { exec: { command, sandbox } } } }
        const dir = await addProject(root, 'app', `export default ${JSON.stringify(config)}`)
        await mkdir(path.join(dir, 'app'))
        await writeFile(path.join(dir, 'app/x'), 'x')
        const fx = { root, log: [] as string[], err: [] as string[] }
        const r = await run({ cwd: root, tasks: ['t'], log: collectingLogger(fx) })
        expectOk(r, fx)
      } finally {
        await rm(above, { recursive: true, force: true })
      }
    })
  },
)

// The folder was there, made for the grant: the copy landed in `gen/pub`.
it.skipIf(!linux || !(await sandboxAvailable('output in a route folder')))(
  'a command starts without its output folder in app/[id]/ too',
  async () => {
    const b = await makeBox({ 'pub/a.png': 'a', 'app/[id]/page.tsx': '' })
    try {
      const allow = { read: ['./'], write: ['app/\\[id\\]/gen/'] }
      const task = {
        inputs: { files: ['pub/**'] },
        outputs: { files: ['app/\\[id\\]/gen'] },
        cache: true,
      }
      const r = await b.task("cp -r pub 'app/[id]/gen'", allow, { task })
      expect([r.status, r.lines, b.read('app/[id]/gen/a.png')]).toEqual(['success', [], 'a'])
      // The sources beside it, just checked out, are not its writes.
      const none = await b.task(': wrote nothing', allow, { task })
      expect(none.status).toBe('failed')
      expect(none.said).toContain('outputs matched no files')
      expect(none.said).not.toContain('it wrote app/')
    } finally {
      await rm(b.root, { recursive: true, force: true })
    }
  },
)
