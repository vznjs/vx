// What `ignore` leaves out is what was refused, and what a read pattern
// covers is granted, there or not.
import { existsSync, readdirSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'bun:test'
import { type Box, makeBox } from './helpers/box.js'
import { sandboxAvailable } from './helpers/sandbox-gate.js'

const available = await sandboxAvailable('sandbox ignore and patterns test')
const made: Box[] = []
const box = async (files: Record<string, string>): Promise<Box> => {
  const b = await makeBox(files)
  made.push(b)
  return b
}
afterEach(async () => {
  for (const b of made.splice(0)) await rm(b.root, { recursive: true, force: true })
})

// A file grant opens its folder on Linux: the build had a developer's own
// `settings.local.json` in it, saved, and the cache served it to everyone.
describe.skipIf(!available || process.platform !== 'linux')('ignore, a file granted beside', () => {
  const write = ['dist/', '.buildcache']
  it.each<[string, object, string | undefined]>([
    ['cat local.json > dist/o || true', { read: ['local.json'] }, 'local.json'],
    ['cat sub/f > dist/o', { read: ['sub/'] }, 'sub/f'],
    ['echo 1 > local.json', { write: ['local.json'] }, 'local.json'],
    ['echo 1 > sub/f', { write: ['sub/*'] }, 'sub/f'],
    ['rm local.json', { write: ['local.json'] }, 'local.json'],
    // What the task made is its own to leave: `bun build` does.
    [
      'echo 1 > .a.bun-build; echo 1 > sub/.b.bun-build',
      { write: ['*.bun-build', 'sub/*.bun-build'] },
      undefined,
    ],
    [
      'echo 1 > sub/.b.bun-build; cat sub/.b.bun-build > dist/o',
      { read: ['sub/*.bun-build'], write: ['sub/*.bun-build'] },
      undefined,
    ],
    // Opened to come back to, never listed.
    ['find src -type f > dist/o', { read: ['.'] }, undefined],
  ])('reports what went through: %s', async (command, ignore, named) => {
    const b = await box({ 'src/a': 'a\n', 'local.json': 'mine\n', 'sub/f': 'f\n' })
    const r = await b.task(
      `mkdir -p dist; ${command}`,
      { read: ['src/'], write },
      { sandbox: { ignore } },
    )
    expect([r.status, r.lines.length]).toEqual(
      named === undefined ? ['success', 0] : ['failed', r.lines.length],
    )
    if (named !== undefined) expect(r.lines.join('\n')).toContain(`[${path.join(b.dir, named)}]`)
  })

  it('reports what someone else made meanwhile', async () => {
    const b = await box({ 'src/a': 'a\n', 'sub/f': 'f\n' })
    const run = b.task(
      'mkdir -p dist; touch dist/on; until [ -e sub/new ]; do sleep 0.02; done; cat sub/new > dist/o',
      { read: ['src/', 'sub/f'], write },
      { sandbox: { ignore: { read: ['sub/new'] } } },
    )
    for (let i = 0; i < 400 && !existsSync(path.join(b.dir, 'dist/on')); i++) await Bun.sleep(20)
    writeFileSync(path.join(b.dir, 'sub/new'), 'n\n')
    const r = await run
    expect([r.status, r.lines.some((l) => l.includes('sub/new'))]).toEqual(['failed', true])
  })

  it('leaves out what was refused', async () => {
    const b = await box({ 'src/a': 'a\n', 'local.json': 'mine\n' })
    const r = await b.task(
      'cat local.json > dist/o || true',
      { read: ['src/'], write: ['dist/'] },
      { sandbox: { ignore: { read: ['local.json'] } } },
    )
    expect([r.status, r.lines, b.read('dist/o')]).toEqual(['success', [], ''])
  })
})

// It passed on a laptop with a `.env.local`, and failed in a fresh clone.
describe.skipIf(!available)('a read pattern', () => {
  it.each([
    ['cat .env .env.local 2>/dev/null || true', ['.env*']],
    ['cat .env.local 2>/dev/null || true', ['.env.*']],
    ['cat gen/*.json 2>/dev/null || true', ['gen/*.json']],
    ['ls gen 2>/dev/null || true', ['gen/**/*.json']],
  ])('that matches no such file passes: %s, read %j', async (command, read) => {
    const b = await box({ 'src/a': 'a\n', '.env': 'A=1\n' })
    const r = await b.task(
      `${command}; cat src/a > dist/o`,
      { read: ['src/', ...read], write: ['dist/'] },
      { task: { outputs: { files: ['dist/**'] } } },
    )
    expect([r.status, r.lines]).toEqual(['success', []])
  })

  it.skipIf(process.platform !== 'linux')('shows its folder, and only what it names', async () => {
    const b = await box({ 'pages/README.txt': 'r\n', 'pages/a.md': 'a\n' })
    const list = () => b.task('ls pages', { read: ['pages/*.md'], write: ['dist/'] })
    expect((await list()).out).toBe('a.md\n')
    await rm(path.join(b.dir, 'pages/a.md'))
    const none = await list()
    expect([none.status, none.out, none.lines]).toEqual(['success', '', []])
    expect(readdirSync(path.join(b.dir, 'pages'))).toEqual(['README.txt'])
  })

  // The shell lists `src` for it, and a file grant shows the whole folder.
  it.each([
    ['cat src/*.md', ['src/*'], 'success'],
    ['cat src/*.md', ['src/**/*.md', 'src/b', 'src/s/c'], 'success'],
    ['cat src/*/*', ['src/*/*'], 'success'],
    ['cat src/*.md', ['src/*.md'], 'failed'],
  ])('lists the folder it names all of, a file granted beside: %s', async (cmd, read, status) => {
    const b = await box({ 'src/a.md': 'a\n', 'src/b': 'b\n', 'src/s/c': 'c\n' })
    const files = read[0] === 'src/*/*' ? ['src/a.md', 'src/b'] : []
    for (const f of files) await rm(path.join(b.dir, f))
    const r = await b.task(`mkdir -p dist; ${cmd} > dist/o 2>/dev/null || true`, {
      read,
      write: ['dist/', '.buildcache'],
    })
    expect(r.status).toBe(process.platform === 'linux' ? status : 'success')
  })

  it('CONTROL: a missing file beside what it names is no match', async () => {
    const b = await box({ 'src/sub/a.ts': 'a\n' })
    const cat = (read: string[]) =>
      b.task('cat src/local.json 2>/dev/null || true', { read, write: ['dist/'] })
    const named = (await cat(['src/sub/a.ts'])).status
    expect((await cat(['src/**/*.ts'])).status).toBe(named)
  })

  it('CONTROL: a file no grant covers is still named', async () => {
    const b = await box({ 'src/a': 'a\n' })
    writeFileSync(path.join(b.dir, 'other'), 'o\n')
    const r = await b.task('cat other || true', { read: ['src/', '.env*'], write: ['dist/'] })
    expect([r.status, r.lines.some((l) => l.includes('other'))]).toEqual(['failed', true])
    expect(existsSync(path.join(b.dir, 'other'))).toBe(true)
  })
})
