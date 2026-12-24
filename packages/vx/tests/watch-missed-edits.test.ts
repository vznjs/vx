// What `vx watch` must hear or keep, and did not: an edit undone during the
// first run, a link through a link, a save during the last build's uploads; and
// what it must not run again: a pass a read-only cache could not save, and a
// committed output vx dated back itself.

import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { addProject, gitIn, makeWorkspace } from './helpers/workspace.js'
import { SETTLE_MS, startWatch, until, type Watch } from './helpers/watch-loop.js'

describe('vx watch hears each edit once (e2e)', () => {
  let root = ''
  let outside = ''
  let log = ''
  let watch: Watch | undefined

  const read = (file: string): Promise<string> => readFile(file, 'utf8').catch(() => '')
  const count = async (id: string): Promise<number> =>
    (await read(log)).split('\n').filter((l) => l === id).length

  beforeEach(async () => {
    root = await realpath(await makeWorkspace({ prefix: 'vx-watch-missed-' }))
    outside = await realpath(await mkdtemp(path.join(os.tmpdir(), 'vx-watch-missed-log-')))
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

  // No watcher is armed during the first run and git names no file put back:
  // the failure stood until the next save.
  it.each(['in git', 'not in git yet'])(
    'a first run that failed on an edit since undone runs again, the file %s',
    async (known) => {
      const app = await addProject(root, 'app', {
        config: `export default { tasks: { test: {
        exec: { command: 'echo test >> ${log}; while [ ! -f ${outside}/go ]; do sleep 0.02; done; grep -q good src/a; s=$?; echo read >> ${log}; while [ ! -f ${outside}/end ]; do sleep 0.02; done; exit $s' },
        inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true,
      } } }\n`,
        files: { 'src/a': 'good\n' },
      })
      gitIn(root)('add', '-A')
      if (known !== 'in git') gitIn(root)('rm', '-q', '--cached', 'packages/app/src/a')
      gitIn(root)('commit', '-q', '-m', 'x')
      watch = startWatch(root, ['--all'], {}, 'test')
      const w = watch
      await until(async () => (await count('test')) === 1, 'the first run')
      await writeFile(path.join(app, 'src/a'), 'bad\n')
      await writeFile(path.join(outside, 'go'), '')
      await until(async () => (await count('read')) === 1, 'its read')
      await writeFile(path.join(app, 'src/a'), 'good\n')
      await writeFile(path.join(outside, 'end'), '')
      await until(async () => (await count('test')) === 2, 'the second run')
      await until(() => /success .*app#test/.test(w.out()), 'its pass')
    },
    40_000,
  )

  it('a first run that failed and wrote its untracked report again runs once', async () => {
    const app = await addProject(root, 'app', {
      config: `export default { tasks: { test: {
        exec: { command: 'echo test >> ${log}; date +%s%N > report; date +%s%N > made; exit 1' },
        inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true,
      } } }\n`,
      files: { 'src/a': 'good\n' },
    })
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'x')
    await writeFile(path.join(app, 'report'), 'yesterday\n')
    // Past the racy window of the file just made.
    await Bun.sleep(300)
    watch = startWatch(root, ['--all'], {}, 'test')
    const w = watch
    await until(() => w.out().includes('watching '), 'the watching marker')
    await Bun.sleep(3 * SETTLE_MS)
    expect(await count('test')).toBe(1)
  }, 40_000)

  // `src/icons` leads through `node_modules/icons`, itself a link: with the
  // package gone, only the outer link was watched for its return.
  it('a folder behind a link through node_modules is heard once it is back', async () => {
    const icons = path.join(root, 'icons')
    await Bun.write(path.join(icons, 'svg/i'), 'one\n')
    const app = await addProject(root, 'app', {
      config: `export default { tasks: { build: {
        exec: { command: 'cat src/icons/* > out.txt 2>/dev/null; echo build >> ${log}' },
        inputs: { files: ['src/**'] }, outputs: { files: ['out.txt'] }, cache: true,
      } } }\n`,
      files: { 'src/own': '0\n', '.gitignore': 'out.txt\nnode_modules\n' },
    })
    await mkdir(path.join(app, 'node_modules'), { recursive: true })
    await symlink('../../../icons', path.join(app, 'node_modules/icons'))
    await symlink('../node_modules/icons/svg', path.join(app, 'src/icons'))
    watch = startWatch(root, [], {}, 'app#build')
    const w = watch
    const built = (text: string): Promise<void> =>
      until(async () => (await read(path.join(app, 'out.txt'))) === text, `the build of ${text}`)
    await until(() => w.out().includes('watching '), 'the watching marker')
    await rename(icons, `${icons}.away`)
    await built('')
    await rename(`${icons}.away`, icons)
    await built('one\n')
    await writeFile(path.join(icons, 'svg/i'), 'two\n')
    await built('two\n')
  }, 40_000)

  // A cycle ended only once its uploads had: with a slow remote cache each
  // save waited for the build before it to be sent.
  it("a save is built before the last build's upload lands, and the upload is not lost", async () => {
    await writeFile(
      path.join(root, 'slow.mjs'),
      `import { appendFileSync, existsSync } from 'node:fs'
import { definePlugin } from '@vzn/vx'
export const slow = () => definePlugin(import.meta, { cache: () => ({
  has: async () => null,
  get: async () => null,
  async put() {
    while (!existsSync('${outside}/land')) await Bun.sleep(20)
    appendFileSync('${log}', 'put\\n')
  },
}) })\n`,
    )
    await writeFile(path.join(root, 'package.json'), '{"name":"root","private":true}\n')
    await rm(path.join(root, '.vx/workspace.ts'), { force: true })
    await writeFile(
      path.join(root, '.vx/workspace.mjs'),
      `import { slow } from '../slow.mjs'\nexport default { plugins: [slow()] }\n`,
    )
    const app = await addProject(root, 'app', {
      config: `export default { tasks: { build: {
        exec: { command: 'cat src/a > out.txt; echo build >> ${log}' },
        inputs: { files: ['src/**'] }, outputs: { files: ['out.txt'] }, cache: true,
      } } }\n`,
      files: { 'src/a': '1\n', '.gitignore': 'out.txt\n' },
    })
    watch = startWatch(root, ['--all', '--cache-policy=local:rw,remote:rw'])
    const w = watch
    await until(async () => (await count('build')) === 1, 'the first build')
    await writeFile(path.join(outside, 'land'), '')
    await until(() => w.out().includes('watching '), 'the watching marker')
    await until(async () => (await count('put')) === 1, 'the first upload')
    await rm(path.join(outside, 'land'))
    await writeFile(path.join(app, 'src/a'), '2\n')
    await until(async () => (await count('build')) === 2, 'the build of the save')
    await Bun.sleep(300)
    await writeFile(path.join(app, 'src/a'), '3\n')
    await until(async () => (await count('build')) === 3, 'the build of the next save')
    expect(await count('put')).toBe(1)
    // Its command has ended; stopped before its result is in, it saves nothing.
    await until(() => w.out().split(/success .*app#build/).length === 4, 'its result')
    await writeFile(path.join(outside, 'land'), '')
    w.proc.kill('SIGTERM')
    await w.proc.exited
    expect(await count('put')).toBe(3)
  }, 40_000)

  // Nothing is saved, so no key hit: every cycle built every project again.
  it('a cache that may only be read builds the edited project alone', async () => {
    const config = (id: string): string => `export default { tasks: { build: {
      exec: { command: 'cat src/a > out.txt; echo ${id} >> ${log}' },
      inputs: { files: ['src/**'] }, outputs: { files: ['out.txt'] }, cache: true,
    } } }\n`
    const files = { 'src/a': '1\n', '.gitignore': 'out.txt\n' }
    const app = await addProject(root, 'app', { config: config('app'), files })
    await addProject(root, 'lib', { config: config('lib'), files })
    watch = startWatch(root, ['--all', '--cache-policy=local:r'])
    const w = watch
    await until(() => w.out().includes('watching '), 'the watching marker')
    await writeFile(path.join(app, 'src/a'), '2\n')
    await until(async () => (await count('app')) === 2, 'the build of the save')
    await Bun.sleep(SETTLE_MS)
    expect([await count('app'), await count('lib')]).toEqual([2, 1])
  }, 40_000)

  // vx sets a kept output's date to before the run, after the command's end:
  // with no time of its own that read as a person's edit, up to 22 times.
  it('a committed output vx dates back starts no cycle of its own', async () => {
    const app = await addProject(root, 'app', {
      config: `export default { tasks: { gen: {
        exec: { command: 'echo gen >> ${log}; for i in 1 2 3; do head -1 src/s > gen/f$i; done' },
        inputs: { files: ['src/s'] }, outputs: { files: ['gen/**'], clean: false },
      } } }\n`,
      files: { 'src/s': 'x\n', 'gen/f1': 'x\n', 'gen/f2': 'x\n', 'gen/f3': 'x\n' },
    })
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'x')
    watch = startWatch(root, ['--all'], {}, 'gen')
    const w = watch
    await until(() => w.out().includes('watching '), 'the watching marker')
    await writeFile(path.join(app, 'src/s'), 'x\nsecond\n')
    await until(async () => (await count('gen')) >= 2, 'the run of the save')
    await Bun.sleep(3 * SETTLE_MS)
    expect(await count('gen')).toBeLessThanOrEqual(3)
  }, 40_000)

  // The link was judged with nothing behind it, and its folder made before it
  // was watched there: neither look heard it.
  it('a folder made behind a link just made is heard', async () => {
    const app = await addProject(root, 'app', {
      config: `export default { tasks: { build: {
        exec: { command: 'cat src/*/a > out.txt 2>/dev/null; echo build >> ${log}' },
        inputs: { files: ['src/**'] }, outputs: { files: ['out.txt'] }, cache: true,
      } } }\n`,
      files: { 'src/own': '0\n', '.gitignore': 'out.txt\n' },
    })
    watch = startWatch(root, ['--all', '--poll'])
    const w = watch
    await until(() => w.out().includes('watching '), 'the watching marker')
    let want = ''
    for (let i = 0; i < 6; i++) {
      const cycles = w.cycles()
      await symlink(`../../../shared/v${i}`, path.join(app, `src/l${i}`))
      await until(() => w.cycles() > cycles, 'the cycle of the link')
      await Bun.sleep(i * 25)
      want += `NEW${i}\n`
      await Bun.write(path.join(root, `shared/v${i}/a`), `NEW${i}\n`)
      await until(async () => (await read(path.join(app, 'out.txt'))) === want, `build ${i}`)
    }
  }, 40_000)

  // Its own rewrite looks like an edit put back: a formatter ran three times
  // at each start.
  it('a task that writes a committed file back as it was runs once, one that fails at most twice', async () => {
    const rewrite = 'cat src/a > src/.t; cat src/.t > src/a; rm src/.t'
    const task = (id: string, exit: number): string => `export default { tasks: { build: {
      exec: { command: 'echo ${id} >> ${log}; sleep 0.1; ${rewrite}; exit ${exit}' },
      inputs: { files: ['src/a'] }, outputs: { files: [] },
    } } }\n`
    const files = { 'src/a': '1\n' }
    await addProject(root, 'fmt', { config: task('fmt', 0), files })
    await addProject(root, 'snap', { config: task('snap', 1), files })
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'x')
    // Past the racy window of the files just made.
    await Bun.sleep(300)
    watch = startWatch(root, ['--all'])
    const w = watch
    await until(() => w.out().includes('watching '), 'the watching marker')
    await Bun.sleep(3 * SETTLE_MS)
    expect([await count('fmt'), (await count('snap')) <= 2]).toEqual([1, true])
  }, 40_000)

  it('an upload that fails after its run returned is still said', async () => {
    await writeFile(
      path.join(root, 'bad.mjs'),
      `import { definePlugin } from '@vzn/vx'
export const bad = () => definePlugin(import.meta, { cache: () => ({
  has: async () => null,
  get: async () => null,
  async put() { await Bun.sleep(1000); throw new Error('BUCKET-FULL') },
}) })\n`,
    )
    await writeFile(path.join(root, 'package.json'), '{"name":"root","private":true}\n')
    await rm(path.join(root, '.vx/workspace.ts'), { force: true })
    await writeFile(
      path.join(root, '.vx/workspace.mjs'),
      `import { bad } from '../bad.mjs'\nexport default { plugins: [bad()] }\n`,
    )
    await addProject(root, 'app', {
      config: `export default { tasks: { build: {
        exec: { command: 'cat src/a > out.txt' },
        inputs: { files: ['src/**'] }, outputs: { files: ['out.txt'] }, cache: true,
      } } }\n`,
      files: { 'src/a': '1\n', '.gitignore': 'out.txt\n' },
    })
    watch = startWatch(root, ['--all', '--cache-policy=local:rw,remote:rw'])
    const w = watch
    await until(() => w.err().includes('BUCKET-FULL'), 'the failed upload')
    expect(w.err().split('BUCKET-FULL')).toHaveLength(2)
  }, 40_000)

  // Git listed the second link while its event was still on the way: recorded
  // as it stood, it read as nothing changed.
  it('a link made just after another one is built', async () => {
    const app = await addProject(root, 'app', {
      config: `export default { tasks: { build: {
        exec: { command: 'cat src/* > out.txt; echo build >> ${log}' },
        inputs: { files: ['src/**'] }, outputs: { files: ['out.txt'] }, cache: true,
      } } }\n`,
      files: { 'src/own': '0\n', '.gitignore': 'out.txt\nto\n' },
    })
    watch = startWatch(root, ['--all'])
    const w = watch
    await until(() => w.out().includes('watching '), 'the watching marker')
    const out = (): Promise<string> => read(path.join(app, 'out.txt'))
    for (let i = 0; i < 12; i++) {
      const link = async (name: string): Promise<void> => {
        await Bun.write(path.join(app, `to/${name}`), `${name}\n`)
        await symlink(`../to/${name}`, path.join(app, 'src', name))
      }
      await link(`a${i}`)
      await until(async () => (await out()).includes(`a${i}\n`), `link a${i}`)
      await Bun.sleep(20 + (i % 4) * 25)
      await link(`b${i}`)
      await until(async () => (await out()).includes(`b${i}\n`), `link b${i}`)
    }
  }, 40_000)
})
