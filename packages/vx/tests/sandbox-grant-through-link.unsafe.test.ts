// A grant is mounted at its real path, and bwrap mounts no link: a grant
// spelled through a link in the project (`read: ['config.json']` over
// `config.json -> conf/real.json`) bound the target while the link the
// task opens was not there inside the sandbox. The trace judged the
// task's ENOENT by its real path, which the grant covers, so it was
// dropped: a tool that falls back on a missing file went green on the
// fallback and cached it. Since 2026-11-23 the link is laid in the sandbox.
import { realpathSync, symlinkSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { run } from './helpers/orchestrator.js'
import { sandboxAvailable } from './helpers/sandbox-gate.js'
import { addProject, makeWorkspace } from './helpers/workspace.js'

const available = await sandboxAvailable('sandbox grant-through-link test')
// What the last run's task printed, with vx's own lines: the message of
// each check, so a failure names its cause. One failed on CI as
// `['failed', false, '']` and passed every rerun, and the output that would
// have said why was thrown away.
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
  'a grant spelled through a link in the project',
  () => {
    let root: string
    beforeEach(async () => {
      root = realpathSync(await makeWorkspace({ prefix: 'vx-grant-link-' }))
    })
    afterEach(async () => {
      await rm(`${root}-ln`, { force: true })
      await rm(`${root}-host`, { recursive: true, force: true })
      await rm(root, { recursive: true, force: true })
    })

    // The grants a refusal before the run names (outputs outside the write
    // grants, M 2026-12-13), else the run's fix line.
    const writeFix = (o: { sandbox?: { fix?: { write?: string[] }; lines?: string[] } }) =>
      o.sandbox?.fix?.write ??
      o.sandbox?.lines
        ?.join('\n')
        .match(/allow: \{ write: \[(.*)\] \}/)?.[1]
        ?.split(', ')
        .map((g) => g.slice(1, -1))

    // Inputs `[]`: these rows judge access, and inputs must lie in the read grants.
    const outcome = async (read: string[], file: string, write = ['out/'], after = '') => {
      const dir = await addProject(root, 'app', {
        config: `export default { tasks: { t: {
        exec: {
          command: '(cat 2>/dev/null < ${file} || echo default) > out/r.txt${after}',
          sandbox: { allow: { read: ${JSON.stringify(read)}, write: ${JSON.stringify(write)} } },
        },
        inputs: { files: [] }, outputs: { files: ['out/**'] }, cache: true,
      } } }\n`,
      })
      await mkdir(path.join(dir, 'conf'))
      await writeFile(path.join(dir, 'conf', 'real.json'), 'real\n')
      symlinkSync('conf/real.json', path.join(dir, 'config.json'))
      symlinkSync('conf', path.join(dir, 'lib'))
      said = ''
      const r = await run({ cwd: root, tasks: ['t'], log })
      const o = r.outcomes[0]!
      return [
        o.status,
        (o.sandbox?.violations ?? 0) > 0,
        await readFile(path.join(dir, 'out', 'r.txt'), 'utf8').catch(() => ''),
      ]
    }

    // Until 2026-11-23 the grant bound only the target, so `config.json`
    // was gone inside the sandbox: the read was refused, its fix named
    // `'.'`, and `read: ['src/']` over `src -> lib` could not read `src/`.
    // The link a grant is spelled through is laid as the link it is.
    it('the link a read grant names is there, and reads through', async () => {
      expect(await outcome(['config.json'], 'config.json'), said).toEqual([
        'success',
        false,
        'real\n',
      ])
    })

    it('a directory grant through a chain of links reads through', async () => {
      const dir = path.join(root, 'packages', 'app')
      await mkdir(dir, { recursive: true })
      symlinkSync('lib', path.join(dir, 'lib2'))
      symlinkSync('lib2', path.join(dir, 'src'))
      expect(await outcome(['src/'], 'src/real.json'), said).toEqual(['success', false, 'real\n'])
    })

    it('a pattern through a link reads through', async () => {
      expect(await outcome(['lib/*.json'], 'lib/real.json'), said).toEqual([
        'success',
        false,
        'real\n',
      ])
    })

    it('a read the link hid is still a violation, not a fallback cached green', async () => {
      expect(await outcome(['conf/real.json'], 'config.json'), said).toEqual([
        'failed',
        true,
        'default\n',
      ])
    })

    it('the fix grants the link, not the target alone', async () => {
      // The fix named `conf/real.json`, already granted: applied, the run
      // failed the same way and the fix named it again. Then it named the
      // link's folder, here the project `.`: every file beside it readable
      // and unkeyed. A grant naming the link lays it as one.
      for (const read of [['out'], ['conf/real.json']]) {
        await rm(path.join(root, 'packages', 'app'), { recursive: true, force: true })
        await outcome(read, 'config.json')
        const r = await run({ cwd: root, tasks: ['t'], log })
        const fix = r.outcomes[0]!.sandbox?.fix?.read
        // A target the task grants already is not named again.
        expect(fix, said).toEqual(
          read[0] === 'out' ? ['conf/real.json', 'config.json'] : ['config.json'],
        )
        await rm(path.join(root, 'packages', 'app'), { recursive: true, force: true })
        expect(await outcome([...read, ...fix!], 'config.json'), said).toEqual([
          'success',
          false,
          'real\n',
        ])
      }
    })

    // `lk/a.json -> ../lk2/b.json -> ../conf/real.json` with `lk` granted:
    // the second link lies on no spelling the task used, so its hidden
    // folder went unnamed, the granted target dropped the ENOENT, and the
    // task failed with no violation and no fix.
    it('a link the first one leads to, in a hidden folder, is named', async () => {
      const dir = path.join(root, 'packages', 'app')
      const chain = async () => {
        await rm(dir, { recursive: true, force: true })
        await mkdir(path.join(dir, 'lk'), { recursive: true })
        await mkdir(path.join(dir, 'lk2'))
        symlinkSync('../lk2/b.json', path.join(dir, 'lk', 'a.json'))
        symlinkSync('../conf/real.json', path.join(dir, 'lk2', 'b.json'))
      }
      await chain()
      expect(await outcome(['lk', 'conf/real.json'], 'lk/a.json'), said).toEqual([
        'failed',
        true,
        'default\n',
      ])
      const r = await run({ cwd: root, tasks: ['t'], log })
      expect(r.outcomes[0]!.sandbox?.fix?.read, said).toEqual(['lk2/b.json'])
      await chain()
      expect(await outcome(['lk', 'lk2/b.json', 'conf/real.json'], 'lk/a.json'), said).toEqual([
        'success',
        false,
        'real\n',
      ])
    })

    // A `..` after a link climbs from where the link led, as the kernel
    // walks it: `../m/d/../lk2` with `m/d -> ../x/y` is `x/lk2`. Spelled
    // out, it was `m/lk2`, no such path, and the hidden `x/lk2` went unnamed.
    it('a chain with a `..` after a link names the folder the kernel reached', async () => {
      const dir = path.join(root, 'packages', 'app')
      for (const d of ['lk', 'm', 'x/y', 'x/lk2'])
        await mkdir(path.join(dir, d), { recursive: true })
      symlinkSync('../x/y', path.join(dir, 'm', 'd'))
      symlinkSync('../m/d/../lk2/b.json', path.join(dir, 'lk', 'a.json'))
      symlinkSync('../../conf/real.json', path.join(dir, 'x', 'lk2', 'b.json'))
      await outcome(['lk', 'm', 'x/y', 'conf/real.json'], 'lk/a.json')
      const r = await run({ cwd: root, tasks: ['t'], log })
      expect(r.outcomes[0]!.sandbox?.fix?.read, said).toContain('x/lk2/b.json')
    })

    // `tools/host.txt -> /etc/hostname` (a venv's `bin/python` too): the
    // target lies outside the workspace, where nothing is reported, so the
    // hidden link failed the task with no line.
    it('a hidden link to a host file outside the workspace is named', async () => {
      const dir = path.join(root, 'packages', 'app')
      const host = `${root}-host`
      await mkdir(host, { recursive: true })
      await writeFile(path.join(host, 'f.txt'), 'host\n')
      const linked = async () => {
        await rm(dir, { recursive: true, force: true })
        await mkdir(path.join(dir, 'tools'), { recursive: true })
        symlinkSync(path.join(host, 'f.txt'), path.join(dir, 'tools', 'a.txt'))
        symlinkSync(path.join(host, 'f.txt'), path.join(dir, 'tools', 'b.txt'))
      }
      await linked()
      expect((await outcome(['out'], 'tools/a.txt; cat tools/b.txt'))[0], said).toBe('failed')
      const r = await run({ cwd: root, tasks: ['t'], log })
      // The links, and no host path: there inside already, and it holds on
      // this machine alone.
      expect(r.outcomes[0]!.sandbox?.fix?.read, said).toEqual(['tools/a.txt', 'tools/b.txt'])
      await linked()
      expect(
        await outcome(['tools/a.txt', 'tools/b.txt'], 'tools/a.txt; cat tools/b.txt'),
        said,
      ).toEqual(['success', false, 'host\nhost\n'])
    })

    // `dist -> build` at the project root, `outputs: ['dist/**']`: the root
    // is not mounted, so neither is the link. With `build/` granted the
    // write met ENOENT, judged by where it lands, granted, and the task
    // failed with no violation and no fix. With nothing granted, the fix
    // named `build/`, which led there.
    it('a write through a hidden link names the link', async () => {
      const writes = async (write: string[], command = 'echo x > dist/o') => {
        const dir = path.join(root, 'packages', 'app')
        await rm(dir, { recursive: true, force: true })
        await addProject(root, 'app', {
          config: `export default { tasks: { t: {
          exec: { command: '${command}', sandbox: { allow: { write: ${JSON.stringify(write)} } } },
          inputs: { files: [] }, outputs: { files: ${JSON.stringify(command.includes('out/') ? ['dist/**', 'out/**'] : ['dist/**'])} }, cache: true,
        } } }\n`,
        })
        await mkdir(path.join(dir, 'build', 'sub'), { recursive: true })
        symlinkSync('build', path.join(dir, 'dist'))
        symlinkSync('build', path.join(dir, 'out'))
        said = ''
        const o = (await run({ cwd: root, tasks: ['t'], log })).outcomes[0]!
        return [
          o.status,
          writeFix(o),
          await readFile(path.join(dir, 'build', 'o'), 'utf8').catch(() => ''),
        ]
      }
      expect(await writes(['build/']), said).toEqual(['failed', ['dist/'], ''])
      expect(await writes([]), said).toEqual(['failed', ['dist/'], ''])
      expect(await writes(['dist/']), said).toEqual(['success', undefined, 'x\n'])
      // Two links to one folder are two grants; a move lands through one too.
      const both = 'echo x > out/o; echo y > dist/t; mv dist/t dist/o'
      expect(await writes(['build/'], both), said).toEqual(['failed', ['dist/', 'out/'], ''])
      expect(await writes(['dist/', 'out/'], both), said).toEqual(['success', undefined, 'y\n'])
      // A grant spelled through the link lays only what it names.
      const other = await writes(['dist/sub/'], 'echo x > dist/sub/a && echo x > dist/o')
      expect(other, said).toEqual(['failed', ['dist/'], ''])
    })

    // Granted `via/`, vx named `dist` hidden and failed the write that had
    // landed; granted `dist/`, it asked for `via/`.
    it('a write grant through a link to a link is enough', async () => {
      const writes = async (write: string[], command: string) => {
        const dir = path.join(root, 'packages', 'app')
        await rm(dir, { recursive: true, force: true })
        await addProject(root, 'app', {
          config: `export default { tasks: { t: { exec: {
          command: '${command}', sandbox: { allow: { read: ['package.json'], write: ${JSON.stringify(write)} } },
        } } } }\n`,
        })
        await mkdir(path.join(dir, 'real', 'one'), { recursive: true })
        await mkdir(path.join(dir, 'lk2'))
        symlinkSync('real', path.join(dir, 'dist'))
        symlinkSync('dist', path.join(dir, 'via'))
        await writeFile(path.join(dir, 'real', 'one', 'a'), '')
        symlinkSync('a', path.join(dir, 'real', 'one', 'beside'))
        symlinkSync('../../lk2/b', path.join(dir, 'real', 'one', 'far'))
        symlinkSync('../real/one/a', path.join(dir, 'lk2', 'b'))
        await mkdir(path.join(dir, 'real', 'two'))
        symlinkSync('../two/f', path.join(dir, 'real', 'one', 'next'))
        said = ''
        const o = (await run({ cwd: root, tasks: ['t'], log })).outcomes[0]!
        const at = path.join(dir, 'real', 'one', 'a')
        return [o.status, writeFix(o), await readFile(at, 'utf8')]
      }
      const ok = ['success', undefined, 'x\n']
      for (const grant of ['via/', 'via/one/', 'via/one/a'])
        expect(await writes([grant], 'echo x > via/one/a'), `${grant} ${said}`).toEqual(ok)
      expect(await writes(['via/'], 'echo x > via/one/beside'), said).toEqual(ok)
      // CONTROL: the grant names another way there.
      for (const grant of ['dist/', 'real/one/'])
        expect(await writes([grant], 'echo x > via/one/a'), said).toEqual(['failed', ['via/'], ''])
      // CONTROL: a link out of the mount, to what the sandbox lacks, is named.
      const far = await writes(['via/'], 'echo x > via/one/far 2>/dev/null || true')
      expect([far[0], far[2]], said).toEqual(['failed', ''])
      const beside = await writes(['via/one/', 'real/two/'], 'echo x > via/one/next || true')
      expect([beside[0], beside[2]], said).toEqual(['failed', ''])
    })

    // `a/dist` is laid as the link it is, so nothing is mounted at `a/dist/client`.
    it('CONTROL: a grant below a laid link whose next link is hidden fails', async () => {
      const dir = await addProject(root, 'app', {
        config: `export default { tasks: { t: { exec: {
          command: 'echo x > a/dist/client/f || true',
          sandbox: { allow: { read: ['a/'], write: ['a/dist/client/'] } },
        } } } }\n`,
      })
      await mkdir(path.join(dir, 'a'))
      await mkdir(path.join(dir, 'build', 'client'), { recursive: true })
      symlinkSync('../mid', path.join(dir, 'a', 'dist'))
      symlinkSync('build', path.join(dir, 'mid'))
      const o = (await run({ cwd: root, tasks: ['t'], log })).outcomes[0]!
      const wrote = await readFile(path.join(dir, 'build/client/f'), 'utf8').catch(() => '')
      expect([o.status, wrote], said).toEqual(['failed', ''])
    })

    // `out.txt -> build/out.txt`: the fix named `build/`, and the link, in
    // the project root no grant mounts, stayed missing: the write failed again.
    it('a write through a hidden link to a file names the link itself', async () => {
      const writes = async (write: string[]) => {
        const dir = path.join(root, 'packages', 'app')
        await rm(dir, { recursive: true, force: true })
        await addProject(root, 'app', {
          config: `export default { tasks: { t: {
          exec: { command: 'echo x > out.txt', sandbox: { allow: { write: ${JSON.stringify(write)} } } },
          inputs: { files: [] }, outputs: { files: ['build/out.txt'] }, cache: true,
        } } }\n`,
        })
        await mkdir(path.join(dir, 'build'))
        symlinkSync('build/out.txt', path.join(dir, 'out.txt'))
        said = ''
        const o = (await run({ cwd: root, tasks: ['t'], log })).outcomes[0]!
        return [
          o.status,
          writeFix(o),
          await readFile(path.join(dir, 'build', 'out.txt'), 'utf8').catch(() => ''),
        ]
      }
      // Refused before it runs: its output lies outside every write grant.
      expect(await writes([]), said).toEqual(['failed', ['build/out.txt'], ''])
      expect(await writes(['build/']), said).toEqual(['failed', ['out.txt'], ''])
      expect(await writes(['out.txt']), said).toEqual(['success', undefined, 'x\n'])
    })

    it('CONTROL: the link inside a mounted directory reads through', async () => {
      expect(await outcome(['.'], 'config.json'), said).toEqual(['success', false, 'real\n'])
    })

    it('CONTROL: a file missing behind a hidden link is no violation', async () => {
      expect(await outcome(['lib'], 'lib/missing.json'), said).toEqual([
        'success',
        false,
        'default\n',
      ])
    })

    it('CONTROL: a file made after a missed read through a mounted link is no violation', async () => {
      expect(
        await outcome(['.'], 'lib/new.json', ['out/', 'conf/'], '; echo n > conf/new.json'),
        said,
      ).toEqual(['success', false, 'default\n'])
    })

    it('CONTROL: a link in the directory a file grant widened to is mounted', async () => {
      expect(
        await outcome(
          ['conf'],
          'lib/new.json',
          ['out/', 'conf/', 'x.txt'],
          '; echo n > conf/new.json',
        ),
        said,
      ).toEqual(['success', false, 'default\n'])
    })

    it('CONTROL: a link outside the workspace is mounted with the host', async () => {
      symlinkSync(path.join(root, 'packages', 'app', 'conf'), `${root}-ln`)
      expect(
        await outcome(
          ['conf'],
          `${root}-ln/new.json`,
          ['out/', 'conf/'],
          '; echo n > conf/new.json',
        ),
        said,
      ).toEqual(['success', false, 'default\n'])
    })
  },
)
