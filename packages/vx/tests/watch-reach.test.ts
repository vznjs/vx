// A watch cycle runs again only what the change can reach. A cached task
// already had that answer from its key; an uncached one, and a cached one
// that failed (no entry), ran on every cycle whatever the edit: editing the
// app re-ran the uncached generator it builds on (turborepo#13347), and an
// edit to one project re-ran another project's failing lint. Now each keeps
// its last result in this watch while its key is the same and no path in its
// project changed.

import { mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { addProject, makeWorkspace } from './helpers/workspace.js'
import { SETTLE_MS, startWatch, until, type Watch } from './helpers/watch-loop.js'

describe('vx watch reruns only what a change reaches (e2e)', () => {
  let root = ''
  let outside = ''
  let log = ''
  let watch: Watch | undefined

  const ran = async (): Promise<string[]> =>
    (await readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean)
  const count = async (id: string): Promise<number> => (await ran()).filter((l) => l === id).length

  beforeEach(async () => {
    root = await realpath(await makeWorkspace({ prefix: 'vx-watch-reach-' }))
    outside = await realpath(await mkdtemp(path.join(os.tmpdir(), 'vx-watch-reach-log-')))
    log = path.join(outside, 'runs.log')
  })
  afterEach(async () => {
    if (watch !== undefined) {
      watch.proc.kill('SIGTERM')
      await watch.proc.exited
      watch = undefined
    }
    await rm(root, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  })

  it('an uncached dependency is not run again when only its dependant changed', async () => {
    await addProject(root, 'lib', {
      config: `export default { tasks: { gen: {
        exec: { command: 'mkdir -p gen && cat src/*.txt > gen/out.txt && echo lib#gen >> ${log}' },
        inputs: { files: ['src/**'] },
      } } }\n`,
      files: { 'src/a.txt': 'l1\n', '.gitignore': 'gen/\n' },
    })
    await addProject(root, 'app', {
      config: `export default { tasks: { build: {
        dependsOn: ['lib#gen'],
        exec: { command: 'cat ../lib/gen/out.txt src/*.txt > out.txt && echo app#build >> ${log}' },
        inputs: { files: ['src/**'] }, outputs: { files: ['out.txt'] }, cache: true,
      } } }\n`,
      files: { 'src/a.txt': 'a1\n', '.gitignore': 'out.txt\n' },
    })
    watch = startWatch(root, [], {}, 'app#build')
    const w = watch
    await until(() => w.out().includes('watching '), 'the watching marker')
    expect(await ran()).toEqual(['lib#gen', 'app#build'])

    await writeFile(path.join(root, 'packages/app/src/a.txt'), 'a2\n')
    await until(async () => (await count('app#build')) === 2, 'the app rebuilt')
    await Bun.sleep(SETTLE_MS)
    expect(await count('lib#gen')).toBe(1)
    expect(await readFile(path.join(root, 'packages/app/out.txt'), 'utf8')).toBe('l1\na2\n')

    // CONTROL: its own edit runs it, and its dependant after it.
    await writeFile(path.join(root, 'packages/lib/src/a.txt'), 'l2\n')
    await until(async () => (await count('app#build')) === 3, 'the app rebuilt on the lib')
    expect(await count('lib#gen')).toBe(2)
    expect(await readFile(path.join(root, 'packages/app/out.txt'), 'utf8')).toBe('l2\na2\n')
  }, 40_000)

  it('an uncached task whose declared outputs were deleted runs again', async () => {
    // Kept as a pass, it left `gen/` gone, and its dependant failed reading it.
    await addProject(root, 'lib', {
      config: `export default { tasks: { gen: {
        exec: { command: 'mkdir -p gen && cat src/*.txt > gen/out.txt && echo lib#gen >> ${log}' },
        inputs: { files: ['src/**'] }, outputs: { files: ['gen/**'] },
      } } }\n`,
      files: { 'src/a.txt': 'l1\n', '.gitignore': 'gen/\n' },
    })
    await addProject(root, 'app', {
      config: `export default { tasks: { build: {
        dependsOn: ['lib#gen'],
        exec: { command: 'cat ../lib/gen/out.txt src/*.txt > out.txt && echo app#build >> ${log}' },
        inputs: { files: ['src/**'] }, outputs: { files: ['out.txt'] }, cache: true,
      } } }\n`,
      files: { 'src/a.txt': 'a1\n', '.gitignore': 'out.txt\n' },
    })
    watch = startWatch(root, [], {}, 'app#build')
    const w = watch
    await until(() => w.out().includes('watching '), 'the watching marker')
    await rm(path.join(root, 'packages/lib/gen'), { recursive: true })
    await writeFile(path.join(root, 'packages/app/src/a.txt'), 'a2\n')
    await until(async () => (await count('app#build')) === 2, 'the app rebuilt')
    expect(await count('lib#gen')).toBe(2)
    expect(await readFile(path.join(root, 'packages/app/out.txt'), 'utf8')).toBe('l1\na2\n')
  }, 40_000)

  it('a failed task is not run again by an edit in an unrelated project', async () => {
    const lint = (id: string, cmd: string): string => `export default { tasks: { lint: {
        exec: { command: '${cmd} && echo ${id} >> ${log}; echo ${id} >> ${log}.all; ${cmd}' },
        inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true,
      } } }\n`
    await addProject(root, 'bad', {
      config: lint('bad#lint', 'grep -qx ok src/a.txt || { echo a.txt-is-broken >&2; false; }'),
      files: { 'src/a.txt': 'broken\n' },
    })
    await addProject(root, 'good', {
      config: lint('good#lint', 'true'),
      files: { 'src/a.txt': 'ok\n' },
    })
    const all = async (id: string): Promise<number> =>
      (await readFile(`${log}.all`, 'utf8').catch(() => '')).split('\n').filter((l) => l === id)
        .length
    watch = startWatch(root, ['--all'], {}, 'lint')
    const w = watch
    await until(() => w.out().includes('watching '), 'the watching marker')
    expect(await all('bad#lint')).toBe(1)

    await writeFile(path.join(root, 'packages/good/src/a.txt'), 'ok 2\n')
    const said = (): number => w.out().split('a.txt-is-broken').length - 1
    const before = said()
    expect(before).toBeGreaterThan(0)
    await until(async () => (await all('good#lint')) === 2, 'good linted again')
    await Bun.sleep(SETTLE_MS)
    expect(await all('bad#lint')).toBe(1)
    // The kept failure's frame says why it failed, as the run that failed did.
    await until(() => said() > before, 'the kept failure says its reason')

    // CONTROL: the fix in its own project runs it.
    await writeFile(path.join(root, 'packages/bad/src/a.txt'), 'ok\n')
    await until(async () => (await all('bad#lint')) === 2, 'bad linted again')
    await Bun.sleep(SETTLE_MS)
    expect(await count('bad#lint')).toBe(1)
  }, 40_000)

  it('a dependant runs again when its uncached dependency ran, though its own key is the same', async () => {
    // lib#gen reads schema.json without declaring it: the edit is in its
    // project, so it runs, and what app#check reads moved under the same key.
    await addProject(root, 'lib', {
      config: `export default { tasks: { gen: {
        exec: { command: 'mkdir -p gen && cat schema.json > gen/out.txt && echo lib#gen >> ${log}' },
        inputs: { files: ['src/**'] },
      } } }\n`,
      files: { 'src/a.txt': 'l1\n', 'schema.json': 's1\n', '.gitignore': 'gen/\n' },
    })
    await addProject(root, 'app', {
      config: `export default { tasks: { check: {
        dependsOn: ['lib#gen'],
        exec: { command: 'cat ../lib/gen/out.txt > seen.txt && echo app#check >> ${log}' },
        inputs: { files: ['src/**'] },
      } } }\n`,
      files: { 'src/a.txt': 'a1\n', '.gitignore': 'seen.txt\n' },
    })
    watch = startWatch(root, [], {}, 'app#check')
    const w = watch
    await until(() => w.out().includes('watching '), 'the watching marker')
    await writeFile(path.join(root, 'packages/lib/schema.json'), 's2\n')
    await until(async () => (await count('lib#gen')) === 2, 'the generator ran again')
    await until(async () => (await count('app#check')) === 2, 'the dependant ran again')
    expect(await readFile(path.join(root, 'packages/app/seen.txt'), 'utf8')).toBe('s2\n')
  }, 40_000)

  // Kept with its files changed, it left them so, and the dependant built over
  // them was saved under a key that names the generator's inputs alone.
  it('an uncached task whose outputs were edited or partly deleted runs again', async () => {
    await addProject(root, 'lib', {
      config: `export default { tasks: { gen: {
        exec: { command: 'mkdir -p gen && cp schema gen/a && cp schema gen/b && echo lib#gen >> ${log}' },
        inputs: { files: ['schema'] }, outputs: { files: ['gen/**'] },
      } } }\n`,
      files: { schema: 's1\n', '.gitignore': 'gen/\n' },
    })
    await addProject(root, 'app', {
      config: `export default { tasks: { build: {
        dependsOn: ['lib#gen'],
        exec: { command: 'cat src/x ../lib/gen/* > out.txt && echo app#build >> ${log}' },
        inputs: { files: ['src/**'] }, outputs: { files: ['out.txt'] }, cache: true,
      } } }\n`,
      files: { 'src/x': '1\n', '.gitignore': 'out.txt\n' },
    })
    watch = startWatch(root, [], {}, 'app#build')
    const w = watch
    await until(() => w.out().includes('watching '), 'the watching marker')
    const built = async (edit: string, nth: number): Promise<string> => {
      await writeFile(path.join(root, 'packages/app/src/x'), `${edit}\n`)
      await until(async () => (await count('app#build')) === nth, `build ${nth}`)
      return readFile(path.join(root, 'packages/app/out.txt'), 'utf8')
    }
    // CONTROL: its outputs as it left them, it is kept.
    expect(await built('2', 2)).toBe('2\ns1\ns1\n')
    expect(await count('lib#gen')).toBe(1)
    await rm(path.join(root, 'packages/lib/gen/b'))
    expect(await built('3', 3)).toBe('3\ns1\ns1\n')
    await writeFile(path.join(root, 'packages/lib/gen/b'), 'by hand\n')
    expect(await built('4', 4)).toBe('4\ns1\ns1\n')
    expect(await count('lib#gen')).toBe(3)
    // Kept once more, from the run that put them right.
    expect(await built('5', 5)).toBe('5\ns1\ns1\n')
    expect(await count('lib#gen')).toBe(3)
  }, 40_000)

  // A package's files are not the project's above it: every edit lies under
  // the root, so a root generator ran at each save anywhere.
  it('an edit in a package does not run the uncached tasks of the projects around it', async () => {
    const note = (id: string): string =>
      `export default { tasks: { note: { exec: { command: 'echo ${id} >> ${log}' }, inputs: { files: ['schema'] } } } }\n`
    await writeFile(path.join(root, 'vx.config.mjs'), note('root'))
    await writeFile(path.join(root, 'schema'), '1\n')
    const web = await addProject(root, 'web', { config: note('web'), files: { schema: '1\n' } })
    const e2e = await addProject(web, 'e2e', { config: note('e2e'), files: { schema: '1\n' } })
    await writeFile(
      path.join(root, 'pnpm-workspace.yaml'),
      'packages:\n  - "."\n  - "packages/*"\n  - "packages/web/packages/*"\n',
    )
    watch = startWatch(root, ['--all'], {}, 'note')
    const w = watch
    await until(() => w.out().includes('watching '), 'the watching marker')
    expect((await ran()).toSorted()).toEqual(['e2e', 'root', 'web'])
    for (const n of [2, 3]) {
      await writeFile(path.join(e2e, 'schema'), `${n}\n`)
      await until(async () => (await count('e2e')) === n, `e2e run ${n}`)
    }
    await Bun.sleep(SETTLE_MS)
    expect([await count('web'), await count('root')]).toEqual([1, 1])
    // CONTROL: a root file may be read by any of them undeclared.
    await writeFile(path.join(root, 'schema'), '2\n')
    await until(async () => (await count('root')) === 2, 'the root task ran again')
  }, 40_000)

  // Any task running in the project could have written an ignored file, so an
  // edit to one meanwhile was taken for its write and never built.
  it('an ignored input edited while another task of its project runs is built after it', async () => {
    const go = path.join(outside, 'go')
    const app = await addProject(root, 'app', {
      config: `export default { tasks: {
        build: {
          exec: { command: 'cat .env.local src/a > out.txt && echo build >> ${log}' },
          inputs: { files: ['.env.local', 'src/**'] }, outputs: { files: ['out.txt'] }, cache: true,
        },
        test: {
          dependsOn: ['build'],
          exec: { command: 'echo test >> ${log}; while [ -f ${go} ]; do sleep 0.02; done' },
        },
      } }\n`,
      files: { '.env.local': 'K=1\n', 'src/a': '1\n', '.gitignore': '.env.local\nout.txt\n' },
    })
    watch = startWatch(root, ['--all'], {}, 'test')
    const w = watch
    await until(() => w.out().includes('watching '), 'the watching marker')
    await writeFile(go, '')
    await writeFile(path.join(app, 'src/a'), '2\n')
    await until(async () => (await count('test')) === 2, 'the test under way')
    await writeFile(path.join(app, '.env.local'), 'K=2\n')
    await Bun.sleep(300)
    await rm(go)
    await until(
      async () =>
        (await readFile(path.join(app, 'out.txt'), 'utf8').catch(() => '')) === 'K=2\n2\n',
      'the build on the edited file',
    )
    // It settles: the build's own reads and writes start nothing more.
    await Bun.sleep(SETTLE_MS)
    expect(await count('build')).toBe(3)
  }, 40_000)

  // Its key folds the file, and what depends on it folds that key.
  it('an ignored input only a task with no command names is heard', async () => {
    const app = await addProject(root, 'app', {
      config: `export default { tasks: {
        env: { inputs: { files: ['.env.local'] } },
        build: {
          dependsOn: ['env'],
          exec: { command: 'cat .env.local > out.txt && echo build >> ${log}' },
          inputs: { files: ['src/**'] }, outputs: { files: ['out.txt'] }, cache: true,
        },
      } }\n`,
      files: { '.env.local': 'K=1\n', 'src/a': '1\n', '.gitignore': '.env.local\nout.txt\n' },
    })
    watch = startWatch(root, ['--all'])
    const w = watch
    await until(() => w.out().includes('watching '), 'the watching marker')
    await writeFile(path.join(app, '.env.local'), 'K=2\n')
    await until(async () => (await count('build')) === 2, 'the build on the edit')
    expect(await readFile(path.join(app, 'out.txt'), 'utf8')).toBe('K=2\n')
  }, 40_000)

  // Armed after the cycle, the link was recorded as it stood, and its own
  // pending event then read as nothing new.
  it('a link made while a task of its package runs is built', async () => {
    const go = path.join(outside, 'go')
    const shared = path.join(root, 'shared')
    await Bun.write(path.join(shared, 'b.txt'), 'shared\n')
    const app = await addProject(root, 'app', {
      config: `export default { tasks: { build: {
        exec: { command: 'cat src/* > out.txt; echo build >> ${log}; while [ -f ${go} ]; do sleep 0.02; done' },
        inputs: { files: ['src/**'], stability: { strategy: 'unchecked' } }, outputs: { files: ['out.txt'] }, cache: true,
      } } }\n`,
      files: { 'src/a.txt': '1\n', '.gitignore': 'out.txt\n' },
    })
    watch = startWatch(root, ['--all'])
    const w = watch
    await until(() => w.out().includes('watching '), 'the watching marker')
    await writeFile(go, '')
    await writeFile(path.join(app, 'src/a.txt'), '2\n')
    await until(async () => (await count('build')) === 2, 'the build under way')
    await symlink('../../../shared/b.txt', path.join(app, 'src/b.txt'))
    await Bun.sleep(300)
    await rm(go)
    await until(
      async () =>
        (await readFile(path.join(app, 'out.txt'), 'utf8').catch(() => '')) === '2\nshared\n',
      'the build with the link',
    )
  }, 40_000)

  // A hook hides an edit, runs vx and puts the edit back: the app's key is its
  // last result's again, over the files the hook's run left.
  for (const [name, command] of [
    ['uncached pass', 'true'],
    ['failure', 'exit 1'],
  ] as const)
    it(`a kept ${name} is run again once another run replaced its files`, async () => {
      const add = (id: string): Promise<string> =>
        addProject(root, id, {
          config: `export default { tasks: { test: {
            exec: { command: 'cp src/a.txt report.txt; echo ${id} >> ${log}; ${command}' },
            inputs: { files: ['src/**'] }, outputs: { files: ['report.txt'] },
          } } }\n`,
          files: { 'src/a.txt': 'now\n', '.gitignore': 'report.txt\n' },
        })
      const report = path.join(await add('app'), 'report.txt')
      const other = await add('other')
      watch = startWatch(root, ['--all'], {}, 'test')
      const w = watch
      await until(() => w.out().includes('watching '), 'the watching marker')
      await Bun.sleep(SETTLE_MS)
      // CONTROL: as it left them, it is kept.
      await writeFile(path.join(other, 'src/a.txt'), '2\n')
      await until(async () => (await count('other')) === 2, 'the other package again')
      await Bun.sleep(SETTLE_MS)
      expect(await count('app')).toBe(1)

      await writeFile(report, 'then\n')
      await Bun.sleep(SETTLE_MS)
      await writeFile(path.join(other, 'src/a.txt'), '3\n')
      // The run removes the report before its command writes it.
      const left = (): Promise<string> => readFile(report, 'utf8').catch(() => '')
      await until(async () => (await left()) === 'now\n', 'its own files')
      expect(await count('app')).toBe(2)
    }, 40_000)
})
