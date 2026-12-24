// A write grant naming a link in the project (`write: ['gen/']` over
// `gen -> real`) was bound at its real path, and bwrap mounts no link:
// with no read grant the task met "Directory nonexistent", and with
// `read: ['.']` the read-only bind of the link landed on the writable
// target, "Read-only file system". No violation, no fix, and a warning
// telling the user to move the write grant (`real`) out of `.`. A link a
// read grant's punch meets is laid as a link now (`punchedLinks`).
import { mkdirSync, realpathSync, symlinkSync } from 'node:fs'
import { mkdir, readdir, readFile, rm } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { makeBox } from './helpers/box.js'
import { run } from './helpers/orchestrator.js'
import { sandboxAvailable } from './helpers/sandbox-gate.js'
import { addProject, makeWorkspace } from './helpers/workspace.js'

const available = await sandboxAvailable('sandbox write-through-link test')
let said = ''
const log = {
  status() {},
  taskStdout(_n: unknown, s: string) {
    said += s
  },
  taskStderr(_n: unknown, s: string) {
    said += s
  },
  taskComplete() {},
}

describe.skipIf(!available || process.platform !== 'linux')(
  'a write grant naming a link in the project',
  () => {
    let root: string
    beforeEach(async () => {
      root = realpathSync(await makeWorkspace({ prefix: 'vx-write-link-' }))
    })
    afterEach(async () => {
      await rm(root, { recursive: true, force: true })
    })

    const outcome = async (allow: object, to = 'gen') => {
      const dir = await addProject(root, 'p', {
        config: `export default { tasks: { t: {
        exec: { command: 'echo a > ${to}/f.txt', sandbox: { allow: ${JSON.stringify(allow)} } },
        inputs: { files: [] },
      } } }\n`,
      })
      await mkdir(path.join(dir, 'real'))
      symlinkSync('real', path.join(dir, 'gen'))
      said = ''
      const warned: string[] = []
      const spy = spyOn(process.stderr, 'write').mockImplementation((s: string | Uint8Array) => {
        warned.push(String(s))
        return true
      })
      let r
      try {
        r = await run({ cwd: root, tasks: ['t'], log })
      } finally {
        spy.mockRestore()
      }
      const o = r.outcomes[0]!
      return {
        got: [
          o.status,
          o.sandbox?.violations ?? 0,
          await readFile(path.join(dir, 'real', 'f.txt'), 'utf8').catch(() => ''),
        ],
        warned: warned.filter((w) => w.includes('symlink')),
      }
    }

    it('lands with no read grant', async () => {
      const { got } = await outcome({ write: ['gen/'] })
      expect(got, said).toEqual(['success', 0, 'a\n'])
    })

    it('lands under a read grant of the project, with no warning about symlinked entries', async () => {
      const { got, warned } = await outcome({ read: ['.'], write: ['gen/'] })
      expect(got, said).toEqual(['success', 0, 'a\n'])
      expect(warned).toEqual([])
    })

    it('lands as a file grant, a directory whole and a directory under the link', async () => {
      for (const write of [['gen/f.txt'], ['gen/**']]) {
        await rm(path.join(root, 'packages', 'p'), { recursive: true, force: true })
        const { got } = await outcome({ read: ['.'], write })
        expect(got, `${write.join()}: ${said}`).toEqual(['success', 0, 'a\n'])
      }
      await rm(path.join(root, 'packages', 'p'), { recursive: true, force: true })
      const { got } = await outcome({ write: ['gen/sub/'] }, 'gen/sub')
      expect(got[0], said).toBe('success')
      expect(await readFile(path.join(root, 'packages', 'p', 'real', 'sub', 'f.txt'), 'utf8')).toBe(
        'a\n',
      )
    })

    it('a link into a grant made by its real path writes through it', async () => {
      // The link was bound read-only over the writable target, and a
      // warning told the user to move the write grant out of `.`.
      const { got, warned } = await outcome({ read: ['.'], write: ['real/'] })
      expect(got, said).toEqual(['success', 0, 'a\n'])
      expect(warned).toEqual([])
    })

    it('a write grant under node_modules keeps its linked packages links', async () => {
      // pnpm's layout: every package a link into a store beside it, and
      // `tsc -b` writes `node_modules/.tmp/*.tsbuildinfo`. The punch around
      // that grant bound each link as the directory it points at, so a
      // package resolving a sibling through `..` found none (vite: `Cannot
      // find package 'picomatch'`), and a warning said to move the grant.
      const dir = await addProject(root, 'p', {
        config: `export default { tasks: { t: {
        exec: { command: 'cat node_modules/pkg/../dep/f && echo b > node_modules/.tmp/t.info', sandbox: { allow: { read: ['.'], write: ['node_modules/.tmp/t.info'] } } },
        inputs: { files: [] },
      } } }\n`,
        files: { 'node_modules/.store/pkg/index.js': '', 'node_modules/.store/dep/f': 'a\n' },
      })
      await mkdir(path.join(dir, 'node_modules', '.tmp'))
      symlinkSync('.store/pkg', path.join(dir, 'node_modules', 'pkg'))
      said = ''
      const warned: string[] = []
      const spy = spyOn(process.stderr, 'write').mockImplementation((s: string | Uint8Array) => {
        warned.push(String(s))
        return true
      })
      let r
      try {
        r = await run({ cwd: root, tasks: ['t'], log })
      } finally {
        spy.mockRestore()
      }
      expect(r.outcomes[0]!.status, said).toBe('success')
      expect(said).toContain('a\n')
      expect(await readFile(path.join(dir, 'node_modules', '.tmp', 't.info'), 'utf8')).toBe('b\n')
      expect(warned.filter((w) => w.includes('symlink'))).toEqual([])
    })

    // `out.txt -> build/out.txt`: the grant bound `build` at the link's
    // folder, here the project, so its sources were gone (`cat: src/a.txt:
    // No such file`); in `conf/` every file beside the link went. Before
    // a clean build makes the target, the whole project was bound writable.
    it('a grant naming a link to a file lays the link, its folder intact', async () => {
      for (const [at, read, made] of [
        ['out.txt', ['src', 'conf'], true],
        ['conf/out.txt', ['src', 'conf'], true],
        ['out.txt', ['.'], true],
        ['out.txt', ['src', 'conf'], false],
      ] as const) {
        await rm(path.join(root, 'packages', 'p'), { recursive: true, force: true })
        const dir = await addProject(root, 'p', {
          config: `export default { tasks: { t: {
          exec: { command: 'cat src/a.txt conf/c.txt > ${at} && echo x > src/x.txt', sandbox: { allow: { read: ${JSON.stringify(read)}, write: ['${at}'] } } },
          inputs: { files: [] },
        } } }\n`,
          files: {
            'src/a.txt': 'a\n',
            'conf/c.txt': 'c\n',
            ...(made ? { 'build/out.txt': '' } : { 'build/.keep': '' }),
          },
        })
        symlinkSync(at === 'out.txt' ? 'build/out.txt' : '../build/out.txt', path.join(dir, at))
        said = ''
        const o = (await run({ cwd: root, tasks: ['t'], log })).outcomes[0]!
        // `src/x.txt` is no grant's: refused, not landed.
        expect(
          [
            at,
            read,
            made,
            o.status,
            await readFile(path.join(dir, 'build', 'out.txt'), 'utf8'),
            await readFile(path.join(dir, 'src', 'x.txt'), 'utf8').catch(() => 'none'),
          ],
          said,
        ).toEqual([at, read, made, 'failed', 'a\nc\n', 'none'])
      }
    })

    // A committed `dist -> build`, `build` git-ignored, dangles in a fresh
    // clone: making `dist/` met EEXIST, "a file is there", every CI run.
    it("a folder grant through a dangling link makes the link's target", async () => {
      const dirOf = (g: string) => g.replace(/^@\/|\/(\*\*)?$/g, '')
      for (const [grant, to] of [
        ['dist/', 'build'],
        ['dist/**', 'build'],
        ['dist/types/', 'build'],
        ['dist/types/**', 'build'],
        ['@/dist/', 'build'],
        ['dist/', '../../outside'],
      ] as const) {
        await rm(path.join(root, 'packages', 'p'), { recursive: true, force: true })
        const dir = await addProject(root, 'p', {
          config: `export default { tasks: { t: {
          exec: { command: 'mkdir -p ${dirOf(grant)} && cat src/a.txt > ${dirOf(grant)}/o', sandbox: { allow: { read: ['src'], write: ['${grant.replace('@', path.join(root, 'packages', 'p'))}'] } } },
          inputs: { files: [] },
        } } }\n`,
          files: { 'src/a.txt': 'a\n' },
        })
        symlinkSync(to, path.join(dir, 'dist'))
        said = ''
        const o = (await run({ cwd: root, tasks: ['t'], log })).outcomes[0]!
        const got = await readFile(path.join(dir, dirOf(grant), 'o'), 'utf8').catch(() => 'none')
        // `../../outside` from `packages/p`: the workspace root's.
        const outside = await readdir(path.join(root, 'outside')).then(
          () => 'made',
          (e: NodeJS.ErrnoException) => e.code,
        )
        expect([grant, to, o.status, got, outside], said).toEqual(
          to === 'build'
            ? [grant, to, 'success', 'a\n', 'ENOENT']
            : [grant, to, 'failed', 'none', 'ENOENT'],
        )
      }
    })

    it('CONTROL: the grant by its real path lands', async () => {
      const { got } = await outcome({ read: ['.'], write: ['real/'] }, 'real')
      expect(got, said).toEqual(['success', 0, 'a\n'])
    })
  },
)

// A relative grant leaving the project through a link at the workspace
// root (`../sh/` over `sh -> sh-real`) bound the target alone, and the
// link lay in the walled workspace: the read met ENOENT and the write
// "Directory nonexistent", with hints to grant `..`.
describe.skipIf(!available || process.platform !== 'linux')(
  'a grant spelled through a link at the workspace root',
  () => {
    let root: string
    beforeEach(async () => {
      root = realpathSync(await makeWorkspace({ prefix: 'vx-root-link-' }))
      await mkdir(path.join(root, 'sh-real'))
      await Bun.write(path.join(root, 'sh-real', 'x'), 'x\n')
      symlinkSync('sh-real', path.join(root, 'sh'))
    })
    afterEach(async () => {
      await rm(root, { recursive: true, force: true })
    })

    const outcome = async (command: string, allow: object) => {
      await addProject(root, 'p', {
        config: `export default { tasks: { t: {
        exec: { command: ${JSON.stringify(command)}, sandbox: { allow: ${JSON.stringify(allow)} } },
        inputs: { files: [] },
      } } }\n`,
      })
      said = ''
      return (await run({ cwd: root, tasks: ['t'], log })).outcomes[0]!.status
    }

    it('reads through it', async () => {
      expect(await outcome('cat ../../sh/x', { read: ['../../sh/'] }), said).toBe('success')
      expect(said).toContain('x\n')
    })

    it('writes through it', async () => {
      expect(await outcome('echo w > ../../sh/w', { write: ['../../sh/'] }), said).toBe('success')
      expect(await readFile(path.join(root, 'sh-real', 'w'), 'utf8')).toBe('w\n')
    })
  },
)

// The records were judged once the command had ended, by the link that then
// lay where a file had been: a right build was told to grant its sources.
describe.skipIf(process.platform !== 'linux' || !(await sandboxAvailable('file then link')))(
  'a link the task puts where it wrote a file',
  () => {
    const run = async (command: string, write: string[], more: object = {}) => {
      const b = await makeBox({ 'src/a.txt': 'a\n' })
      try {
        mkdirSync(path.join(b.dir, 'dist'))
        symlinkSync('../src/a.txt', path.join(b.dir, 'dist/old'))
        const allow = { read: ['src/', ...write], write }
        const r = await b.task(command, allow, { task: { inputs: { files: [] }, ...more } })
        return [r.status, r.lines.filter((l) => l.includes('no grant covers')).length]
      } finally {
        await rm(b.root, { recursive: true, force: true })
      }
    }
    it.each([
      ['a file', 'echo one > dist/x; ln -sf ../src/a.txt dist/x'],
      ['a folder', 'mkdir dist/s; cp src/a.txt dist/s/; rm -r dist/s; ln -s ../src dist/s'],
      ['a moved folder', 'mkdir dist/s; echo > dist/s/n; mv dist/s dist/t; ln -s ../src dist/s'],
    ])('is no write to its sources: %s', async (_, command) => {
      expect(await run(command, ['dist/'])).toEqual(['success', 0])
    })
    it('CONTROL: a write through the link is refused', async () => {
      const command = 'ln -s ../src/a.txt dist/x; echo two 2>/dev/null > dist/x; true'
      expect(await run(command, ['dist/'])).toEqual(['failed', 1])
    })
    // `*.txt` in the task's folder has it bound whole: the write lands.
    it('CONTROL: so is one that landed through a link of an earlier run', async () => {
      const command = 'echo two > dist/old; ln -sf ../src/a.txt dist/old'
      const kept = { outputs: { files: ['dist/**'], clean: false } }
      expect(await run(command, ['dist/', 'n.txt'], kept)).toEqual(['failed', 1])
    })
    // Neither the link there now nor its target's date says what it was then.
    it.each([
      [
        'with the target dated back',
        'echo two > dist/old; touch -d @0 dist/old; ln -sf ../src/a.txt dist/old',
      ],
      [
        'through a folder moved in',
        'mkdir dist/t; ln -s ../../src dist/t/d; mv dist/t dist/u; mv dist/e dist/u/d/a.txt; rm dist/u/d; ln -s ../../src dist/u/d',
      ],
    ])('CONTROL: so is one the task hides %s', async (_, command) => {
      const kept = { outputs: { files: ['dist/**'], clean: false } }
      const [status] = await run(`echo evil > dist/e; ${command}`, ['dist/', 'n.txt'], kept)
      expect(status).toBe('failed')
    })
    it('CONTROL: so is one refused through such a link, which the task then makes anew', async () => {
      const kept = { outputs: { files: ['dist/**'], clean: false } }
      const link = 'ln -sf ../src/a.txt dist/old'
      expect(await run(`echo two 2>/dev/null > dist/old; ${link}`, ['dist/'], kept)).toEqual([
        'failed',
        1,
      ])
      const own = `rm dist/old; echo two > dist/old; ${link}`
      expect(await run(own, ['dist/'], kept)).toEqual(['success', 0])
    })
  },
)
