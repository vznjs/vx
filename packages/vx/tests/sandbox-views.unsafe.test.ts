// Linux: a read pattern over more than 100 files is shown to the task as
// one mount per folder, not one per file (`vx-sandbox/src/views.ts`).
import { chmodSync, existsSync, readdirSync, statSync, symlinkSync } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import { type Box, makeBox } from './helpers/box.js'
import { taskRoot } from './helpers/sandbox-fixture.js'
import { sandboxAvailable } from './helpers/sandbox-gate.js'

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
    expect([...new Bun.Glob('*/0/m119.js').scanSync(taskRoot())]).toEqual([])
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
  it('over 1 MB each are one mount where the whole folder is granted', async () => {
    const b = await box(many('img', 110, 'png'))
    for (let i = 0; i < 110; i++)
      await Bun.$`truncate -s 1048577 ${path.join(b.dir, `img/m${i}.png`)}`.quiet()
    const spy = spyOn(Bun, 'spawn')
    try {
      const r = await b.task('ls img | wc -l; wc -c < img/m3.png', { read: ['img/**/*.png'] })
      expect([r.status, r.out]).toEqual(['success', '110\n1048577\n'])
      const line = spy.mock.calls
        .map((c) => JSON.stringify(c[0]))
        .find((c) => c.includes('bwrap') && c.includes(b.dir))
      expect(boundIn(line!, path.join(b.dir, 'img'))).toEqual([path.join(b.dir, 'img')])
    } finally {
      spy.mockRestore()
    }
  })
})
