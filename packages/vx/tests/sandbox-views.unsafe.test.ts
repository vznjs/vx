// Linux: a read pattern over more than 100 files is shown to the task as
// one mount per folder, not one per file (`vx-sandbox/src/views.ts`).
import {
  chmodSync,
  existsSync,
  readdirSync,
  statSync,
  symlinkSync,
  truncateSync,
  utimesSync,
} from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import { dropViews, viewStage } from '@vzn/vx-sandbox/testing'
import { type Box, makeBox } from './helpers/box.js'
import { storesHome } from '../src/util/index.js'
import { sandboxAvailable } from './helpers/sandbox-gate.js'
import { gitIn } from './helpers/workspace.js'
import { warnOnMove } from './helpers/warn-on-move.js'

warnOnMove()

const available = await sandboxAvailable('sandbox view tests')

const many = (dir: string, n: number, ext = 'js'): Record<string, string> =>
  Object.fromEntries(Array.from({ length: n }, (_, i) => [`${dir}/m${i}.${ext}`, `${i}\n`]))

/** The `--ro-bind`s of the last line bwrap was given, by their place in the task. */
const boundIn = (line: string, dir: string): string[] =>
  [...line.matchAll(/--ro-bind (\S+) (\S+)/g)].map((m) => m[2]!).filter((p) => p.startsWith(dir))

describe.skipIf(!available || process.platform !== 'linux')('many granted files', () => {
  const made: Box[] = []
  const box = async (...a: Parameters<typeof makeBox>): Promise<Box> => {
    const b = await makeBox(...a)
    made.push(b)
    return b
  }
  afterEach(async () => {
    for (const b of made.splice(0)) await rm(b.root, { recursive: true, force: true })
  })

  // A root vitest, jest or eslint ran the copies as its own sources.
  it('leaves no copy of a source anywhere in the workspace while the task runs', async () => {
    const b = await box({ ...many('src', 120), 'src/notes.md': 'not granted\n' })
    const during: string[] = []
    const run = b.task('touch out/up; until [ -e out/seen ]; do sleep 0.02; done', {
      read: ['src/**/*.js'],
      write: ['out/'],
    })
    for (let i = 0; i < 400 && !existsSync(path.join(b.dir, 'out/up')); i++) await Bun.sleep(20)
    during.push(...new Bun.Glob('**/m7.js').scanSync({ cwd: b.root, dot: true }))
    await Bun.write(path.join(b.dir, 'out/seen'), '')
    expect([(await run).status, during]).toEqual(['success', ['packages/app/src/m7.js']])
    // And none beside it once the task ended.
    expect([...new Bun.Glob('**/m119.js').scanSync({ cwd: storesHome()!, dot: true })]).toEqual([])
  })

  // A write grant in the folder, or one link among the sources, turned the
  // one mount back into one a file: seconds, and past 3,000 a crash.
  it.each([
    ['alone', {}, false],
    ['beside a write grant in it', { write: ['src/gen/'] }, false],
    ['with a link among them', {}, true],
  ])('are few mounts %s', async (_, allow, link) => {
    const files = Object.assign({}, ...Array.from({ length: 12 }, (_, d) => many(`src/d${d}`, 12)))
    const b = await box(files)
    if (link) symlinkSync('m1.js', path.join(b.dir, 'src/d3/index.js'))
    const spy = spyOn(Bun, 'spawn')
    try {
      const r = await b.task(
        `find src -name '*.js' | wc -l; cat src/d3/m1.js ${link ? 'src/d3/index.js' : ''}` +
          ('write' in allow ? '; echo g > src/gen/g.txt' : ''),
        { read: ['src/**/*.js'], ...allow },
      )
      expect([r.status, r.out]).toEqual(['success', link ? '145\n1\n1\n' : '144\n1\n'])
      const line = spy.mock.calls
        .map((c) => JSON.stringify(c[0]))
        .find((c) => c.includes('bwrap') && c.includes(b.dir))
      expect(line).toBeDefined()
      expect(boundIn(line!, path.join(b.dir, 'src')).length).toBeLessThan(4)
    } finally {
      spy.mockRestore()
    }
    if ('write' in allow) expect(b.read('src/gen/g.txt')).toBe('g\n')
    if (link) expect(readdirSync(path.join(b.dir, 'src/d3'))).toContain('index.js')
  })

  // The mount was laid over the write grant too, and made it read-only.
  it('stay writable where a write grant holds them', async () => {
    const b = await box(many('src/k', 120))
    const r = await b.task('echo y > src/k/m1.js && echo n > src/k/new', {
      read: ['src/**/*.js'],
      write: ['src/'],
    })
    expect([r.status, b.read('src/k/m1.js'), b.read('src/k/new')]).toEqual([
      'success',
      'y\n',
      'n\n',
    ])
  })

  it('show what is granted and nothing else, in folders with the modes they have', async () => {
    const b = await box({
      ...many('src', 120),
      'src/private/s.js': 's\n',
      'src/private/key.txt': 'k\n',
      'src/other/only.md': 'o\n',
    })
    chmodSync(path.join(b.dir, 'src/private'), 0o700)
    await mkdir(path.join(b.dir, 'src/empty'))
    const r = await b.task(
      'cp -r src out/src; cat src/private/key.txt src/other/only.md 2>/dev/null; ls src | grep -v ^m',
      { read: ['src/**/*.js'], write: ['out/'] },
    )
    expect([r.out, statSync(path.join(b.dir, 'out/src/private')).mode & 0o777]).toEqual([
      'private\n',
      0o700,
    ])
    expect(readdirSync(path.join(b.dir, 'out/src/private'))).toEqual(['s.js'])
  })

  // Each was mounted alone: 2,900 of them were refused by bwrap itself.
  it('too large to copy are one mount where the whole folder is granted', async () => {
    const b = await box(many('img', 110, 'png'))
    for (let i = 0; i < 110; i++)
      await Bun.$`truncate -s 2097152 ${path.join(b.dir, `img/m${i}.png`)}`.quiet()
    const spy = spyOn(Bun, 'spawn')
    try {
      const r = await b.task('ls img | wc -l; wc -c < img/m3.png', { read: ['img/**/*.png'] })
      expect([r.status, r.out]).toEqual(['success', '110\n2097152\n'])
      const line = spy.mock.calls
        .map((c) => JSON.stringify(c[0]))
        .find((c) => c.includes('bwrap') && c.includes(b.dir))
      expect(boundIn(line!, path.join(b.dir, 'img'))).toEqual([path.join(b.dir, 'img')])
    } finally {
      spy.mockRestore()
    }
  })

  // An editor's swap file, a bundler's temp file. Too large to copy, the
  // folder is shown as it is, and the read of what lands in it is said.
  it.each([
    ['small', 0, 'late.txt', ['success', '120\n', 0]],
    // A source saved meanwhile: the grant's pattern matches it.
    ['small', 0, 'late.js', ['success', '120\n', 0]],
    ['too large to copy', 200 << 20, 'late.txt', ['failed', '121\n', 1]],
  ])('%s (%d) are not joined by %s, made while the task runs', async (_, size, late, want) => {
    const b = await box(many('src', 120))
    if (size > 0) truncateSync(path.join(b.dir, 'src/m3.js'), size)
    const run = b.task(
      'touch out/up; until [ -e out/made ]; do sleep 0.02; done; ls src | wc -l; cat src/* >/dev/null',
      { read: ['src/**/*.js'], write: ['out/'] },
    )
    for (let i = 0; i < 400 && !existsSync(path.join(b.dir, 'out/up')); i++) await Bun.sleep(20)
    await Bun.write(path.join(b.dir, 'src', late), 'late\n')
    await Bun.write(path.join(b.dir, 'out/made'), '')
    const r = await run
    expect([r.status, r.out, r.lines.filter((l) => l.includes(late)).length]).toEqual(want)
  })

  // Refused as an input no grant covers, though the pattern names it.
  it('may lose one after the inputs are listed: the task runs, unsaved', async () => {
    const build = {
      exec: { command: 'touch up; until [ -e go ]; do sleep 0.02; done' },
      inputs: { files: ['*.ts'] },
      outputs: { files: [] },
      cache: true,
    }
    const config = `export default ${JSON.stringify({ tasks: { build } })}`
    const lib = { config, files: { 'a.ts': '' } }
    const b = await box(many('src', 3), { lib })
    const git = gitIn(b.root)
    git('add', '-A')
    git('commit', '-qm', 'i')
    const at = (file: string): string => path.join(b.root, 'packages/lib', file)
    const run = b.task(
      'cat src/*.js > out/all',
      { read: ['src/**/*.js'], write: ['out/'] },
      {
        task: {
          dependsOn: ['lib#build'],
          inputs: { files: ['src/**'] },
          outputs: { files: ['out/**'] },
          cache: true,
        },
      },
    )
    for (let i = 0; i < 400 && !existsSync(at('up')); i++) await Bun.sleep(20)
    await rm(path.join(b.dir, 'src/m1.js'))
    await Bun.write(at('go'), '')
    const r = await run
    expect([r.status, r.lines]).toEqual(['success', []])
    expect(r.said).toContain('changed after its key was taken')
  })

  // Past 500 mounts the rest was copied, whatever its size: 383 MB a task.
  it('of 2 MB each beside one not granted are mounted, not copied', async () => {
    const b = await box({ ...many('img', 600, 'png'), 'img/notes.md': 'no\n' })
    for (let i = 0; i < 600; i++) truncateSync(path.join(b.dir, `img/m${i}.png`), 2 << 20)
    const spy = spyOn(Bun, 'spawn')
    try {
      const r = await b.task('ls img | wc -l', { read: ['img/**/*.png'] })
      expect([r.status, r.out]).toEqual(['success', '600\n'])
      const line = spy.mock.calls
        .map((c) => JSON.stringify(c[0]))
        .find((c) => c.includes('bwrap') && c.includes(b.dir))!
      const args = /--args-file (\S+)/.exec(line)?.[1]
      expect(args).toBeUndefined()
      expect(boundIn(line, path.join(b.dir, 'img')).length).toBeGreaterThanOrEqual(536)
    } finally {
      spy.mockRestore()
    }
  }, 30_000)

  // More than bwrap takes one by one, and more than vx copies otherwise: the
  // task never started.
  it('run where they are thousands of large ones', async () => {
    const b = await box({ ...many('img', 5500, 'png'), 'img/notes.md': '' })
    for (let i = 0; i < 5500; i++) truncateSync(path.join(b.dir, `img/m${i}.png`), 40_000)
    const r = await b.task('ls img | wc -l', { read: ['img/**/*.png'] })
    expect([r.status, r.out]).toEqual(['success', '5500\n'])
  }, 60_000)

  // Beside the stores: `/tmp` may run no program, and nothing ever removed
  // what a killed run left there.
  it('are copied beside the stores, where a killed run’s are removed later', async () => {
    const cache = await mkdtemp(path.join(os.tmpdir(), 'vx-views-home-'))
    const before = process.env['XDG_CACHE_HOME']
    process.env['XDG_CACHE_HOME'] = cache
    try {
      const old = path.join(cache, 'vx/stores/.views/vx-view-old')
      await mkdir(old, { recursive: true })
      utimesSync(old, 0, 0)
      const stage = viewStage('box-test')
      expect([path.dirname(stage), readdirSync(path.dirname(stage))]).toEqual([
        path.dirname(old),
        ['vx-view-box-test'],
      ])
      dropViews('box-test')
      expect(readdirSync(path.dirname(stage))).toEqual([])
    } finally {
      if (before === undefined) delete process.env['XDG_CACHE_HOME']
      else process.env['XDG_CACHE_HOME'] = before
      await rm(cache, { recursive: true, force: true })
    }
  })
})
