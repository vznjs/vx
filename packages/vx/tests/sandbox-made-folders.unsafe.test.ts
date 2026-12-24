// What the sandbox makes on the host so a write grant has something to bind
// is never the task's output, nor another task's input, and the command finds
// its named outputs gone, as it does outside the sandbox.

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'bun:test'
import { type Box, makeBox } from './helpers/box.js'
import { localWorkspaceSource } from './helpers/local-workspace.js'
import { run } from './helpers/orchestrator.js'
import { pluginSource } from './helpers/plugin.js'
import { sandboxAvailable } from './helpers/sandbox-gate.js'
import { gitIn } from './helpers/workspace.js'

const available = await sandboxAvailable('sandbox made folders test')

let root: string | undefined
afterEach(async () => {
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
})
async function box(files: Record<string, string> = {}): Promise<Box> {
  const b = await makeBox(files)
  root = b.root
  return b
}
/** macOS 27's `cp` asks it. */
const more = (outputs: string[]) => ({
  task: { inputs: { files: ['public/**'] }, outputs: { files: outputs }, cache: true },
})
const allow = (write: string[]) => ({ read: ['.'], write, systemInfo: ['vfs.disk-space'] })

describe.skipIf(!available)('what vx makes for a write grant', () => {
  // A lint beside it read the empty `report.json`, and a build saved it.
  it('is never a file the task has yet to write', async () => {
    const b = await box({ 'public/a': 'a\n' })
    const run = b.task(
      'touch up/on; until [ -e up/go ]; do sleep 0.02; done; echo {} > gen/report.json; echo {} > r.json',
      allow(['gen/report.json', 'r.json', 'up/']),
    )
    for (let i = 0; i < 400 && !existsSync(path.join(b.dir, 'up/on')); i++) await Bun.sleep(20)
    const during = [existsSync(path.join(b.dir, 'r.json')), readdirSync(path.join(b.dir, 'gen'))]
    writeFileSync(path.join(b.dir, 'up/go'), '')
    const r = await run
    expect([during, r.status, r.lines]).toEqual([[false, []], 'success', []])
    expect([b.read('r.json'), b.read('gen/report.json')]).toEqual(['{}\n', '{}\n'])
  })

  // It landed in `dist/public`, and was saved there.
  it.each([
    ['cp -r public dist', ['dist'], ['dist/'], 'index.html'],
    ['cp -r public dist', ['dist/'], ['dist'], 'index.html'],
    ['cp -r public dist', ['dist'], ['@/dist/'], 'index.html'],
    ['cp -r public dist', ['dist'], ['@//dist/'], 'index.html'],
    ['cp -r public dist', ['dist'], ['@/dist/.'], 'index.html'],
    // A file granted beside it has the whole package bound.
    ['cp -r public dist; echo > log.txt', ['dist'], ['dist/', 'log.txt'], 'index.html'],
    ['mkdir dist && cp public/index.html dist/', ['dist'], ['dist/'], 'index.html'],
    // The task replaces a folder that is there, a file granted beside it.
    ['rm -rf dist; cp -r public dist', ['dist/**'], ['dist/', 'log.txt'], 'index.html'],
    ['rm -rf dist; cp -r public dist', ['dist/**'], ['dist/', '*.log'], 'index.html'],
    // The pattern names `dist` itself too.
    ['rm -rf dist; cp -r public dist', ['dist/**'], ['dist/', '*'], 'index.html'],
    ['cp -r public dist', ['dist'], ['dist/', 'dist*'], 'index.html'],
    // A folder in it granted too, as a preset's `dist/` beside a tool's own.
    ['cp -r public dist', ['dist'], ['dist/', 'dist/types/'], 'index.html'],
    ['cp -r public dist', ['dist'], ['dist/', 'dist/types/x.d.ts'], 'index.html'],
    ['rm -rf dist; cp -r public dist', ['dist/**'], ['dist/', 'dist/*'], 'index.html'],
    ['rm -rf dist && cp -r public dist', ['dist/**'], ['dist/', 'dist/*/'], 'index.html'],
    ['cp public/index.html dist/', ['dist/**'], ['dist', 'dist/*.html'], 'index.html'],
    ['rm -rf dist; cp -r public dist', ['dist/**'], ['dist/**', '@/dist/types/**'], 'index.html'],
    ['mkdir t && cp public/index.html t/ && mv t dist', ['dist'], ['dist/', 't'], 'index.html'],
    // The outputs name what is in the folder: it stands, empty.
    ['cp public/index.html dist/', ['dist/**'], ['dist/'], 'index.html'],
  ])('is gone when `%s` starts, output %j, grant %j', async (command, outputs, write, file) => {
    const b = await box({ 'public/index.html': 'hi\n' })
    for (let i = 0; i < 2; i++) {
      writeFileSync(path.join(b.dir, 'public/index.html'), `hi ${i}\n`)
      const r = await b.task(command, allow(write.map((w) => w.replace('@', b.dir))), more(outputs))
      expect([r.status, r.said, r.lines]).toEqual(['success', r.said, []])
      expect(readdirSync(path.join(b.dir, 'dist'))).toEqual([file])
      expect(readFileSync(path.join(b.dir, 'dist', file), 'utf8')).toBe(`hi ${i}\n`)
    }
  })

  // `rm` met "Read-only file system", and with `;` it landed in `dist/public`, saved.
  it.each([
    [['*', 'public/**'], ['dist/']],
    [['d*', 'public/**'], ['dist/']],
    [['*/*', 'public/**'], ['dist/']],
    [
      ['*/*', 'public/'],
      ['dist/', 'log.txt'],
    ],
  ])(
    'may be removed where a read pattern matches it too: read %j, write %j',
    async (read, write) => {
      const b = await box({ 'public/index.html': 'hi\n', 'dist/old/a': 'a\n' })
      for (const outputs of [['dist/**'], ['dist']])
        for (const sign of ['&&', ';']) {
          const r = await b.task(
            `rm -rf dist ${sign} cp -r public dist`,
            { read, write },
            more(outputs),
          )
          expect([r.status, r.said, readdirSync(path.join(b.dir, 'dist'))]).toEqual([
            'success',
            r.said,
            ['index.html'],
          ])
          // A folder for the next pattern to match.
          mkdirSync(path.join(b.dir, 'dist/old'))
        }
    },
  )

  // Staged where each folder lies, beside the task's own too: `out/p/public`.
  it.each<[string, string[], object]>([
    ['out/p', ['../../out/p/'], { files: [], workspaceFiles: ['out/p'] }],
    ['out', ['../../out/'], { files: [], workspaceFiles: ['out'] }],
    ['out/p', ['../../out/p/', '../../out/p/s/'], { files: [], workspaceFiles: ['out/p'] }],
    ['packages/app/build/site', ['build/site/'], { files: ['build/site'] }],
    ['packages/app/es', ['{dist,es}/'], { files: ['{dist,es}'] }],
    [
      'out/p packages/app/dist packages/app/g/x',
      ['../../out/p/', 'dist/', 'g/x/'],
      { files: ['dist', 'g/x'], workspaceFiles: ['out/p'] },
    ],
  ])('is gone when the command starts: %s', async (dirs, write, outputs) => {
    const b = await box({ 'public/index.html': 'hi\n' })
    const all = dirs.split(' ').map((d) => path.join(b.root, d))
    const task = { inputs: { files: ['public/**'] }, outputs, cache: true }
    const copies = all.map((d) => `cp -r public ${path.relative(b.dir, d)}`).join(' && ')
    const r = await b.task(copies, allow(write), { task })
    expect([r.status, r.lines, all.map((d) => readdirSync(d))]).toEqual([
      'success',
      [],
      all.map(() => ['index.html']),
    ])
    for (const d of all) await rm(d, { recursive: true })
    const empty = await b.task('true', allow(write), { task })
    expect([empty.status, all.map((d) => existsSync(d))]).toEqual(['failed', all.map(() => false)])
  })

  // Taken for a file, the whole `out` was bound: a write beside it landed.
  it('a folder the outputs name by what is in it is one, spelled with no slash', async () => {
    const b = await box({ 'public/a': 'a\n' })
    const task = {
      inputs: { files: ['public/**'] },
      outputs: { files: [], workspaceFiles: ['out/p/**'] },
      cache: true,
    }
    mkdirSync(path.join(b.root, 'out/api'), { recursive: true })
    writeFileSync(path.join(b.root, 'out/api/o'), 'api\n')
    const write = allow(['../../out/p'])
    const stray = await b.task(
      'mkdir ../../out/p; cp public/a ../../out/p/; echo > ../../out/api/o',
      write,
      { task },
    )
    expect([stray.status, readFileSync(path.join(b.root, 'out/api/o'), 'utf8')]).toEqual([
      'failed',
      'api\n',
    ])
    await rm(path.join(b.root, 'out/p'), { recursive: true, force: true })
    for (let i = 0; i < 2; i++) {
      writeFileSync(path.join(b.dir, 'public/a'), `${i}\n`)
      // It starts without the folder, as with no sandbox.
      const r = await b.task(
        i === 0 ? 'cp -r public ../../out/p' : 'cp public/a ../../out/p/',
        write,
        { task },
      )
      expect([r.status, r.lines, readdirSync(path.join(b.root, 'out/p'))]).toEqual([
        'success',
        [],
        ['a'],
      ])
    }
    await rm(path.join(b.root, 'out/p'), { recursive: true })
    const empty = await b.task('true', write, { task })
    expect([empty.status, existsSync(path.join(b.root, 'out/p'))]).toEqual(['failed', false])
  })

  // The stage takes any write there, and goes: refused before, it was lost.
  it.each([
    ['out/stray', 'out/p'],
    ['stray', 'out'],
  ])('a write of %s beside the output %s fails the task', async (stray, output) => {
    const b = await box({ 'public/a': 'a\n' })
    const r = await b.task(
      `cp -r public ../../${output}; mkdir -p ../../out; echo > ../../${stray}`,
      allow([`../../${output}/`]),
      { task: { outputs: { files: [], workspaceFiles: [output] } } },
    )
    expect([r.status, existsSync(path.join(b.root, stray)), r.lines[0]]).toEqual([
      'failed',
      false,
      // No stage on a Mac: its sandbox refuses the write itself.
      expect.stringContaining(
        process.platform === 'darwin'
          ? `refused writes outside the project, which are not reported as violations: ${path.join(b.root, stray)}. `
          : `= a write no grant covers  [${path.join(b.root, stray)}]`,
      ),
    ])
  })

  it('an open under a folder that is not there is no write', async () => {
    const b = await box({ 'public/a': 'a\n' })
    const r = await b.task(
      'cp -r public ../../out; echo > ../../none/x || true',
      allow(['../../out/']),
      {
        task: { outputs: { files: [], workspaceFiles: ['out'] } },
      },
    )
    expect([r.status, r.lines]).toEqual(['success', []])
  })

  it('is gone in a workspace reached through a link', async () => {
    const b = await box({ 'public/a': 'a\n' })
    const link = `${b.root}-link`
    symlinkSync(b.root, link)
    try {
      const task = { outputs: { files: [], workspaceFiles: ['out/p'] } }
      const r = await b.task('cp -r public ../../out/p', allow(['../../out/p/']), {
        task,
        cwd: link,
      })
      expect([r.status, readdirSync(path.join(b.root, 'out/p'))]).toEqual(['success', ['a']])
    } finally {
      await rm(link)
    }
  })

  // The empty folder passed as the output, and was saved.
  it.each([
    ['dist', 'dist/'],
    ['g/x', 'g/x/'],
  ])('is no output of a build that wrote nothing: %s, grant %s', async (output, write) => {
    const b = await box({ 'public/a': 'a\n' })
    const r = await b.task('true', allow([write]), more([output]))
    expect([r.status, r.said.includes('outputs matched no files')]).toEqual(['failed', true])
    expect(existsSync(path.join(b.dir, output))).toBe(false)
  })

  it('is an output once the task made it', async () => {
    const b = await box({ 'public/a': 'a\n' })
    const r = await b.task('mkdir dist', allow(['dist/']), more(['dist']))
    expect([r.status, readdirSync(path.join(b.dir, 'dist'))]).toEqual(['success', []])
  })
})

describe.skipIf(!available)('a task an executor runs elsewhere', () => {
  it.each([
    ['throws', "throw new Error('WIRE-DOWN')", 'failed', false],
    [
      'fails',
      'return { exitCode: 1, durationMs: 1, stdout: "", stderr: "", violations: [] }',
      'failed',
      false,
    ],
    // Its output is an empty folder, as it put it here.
    [
      'passes',
      'return { exitCode: 0, durationMs: 1, stdout: "", stderr: "", violations: [] }',
      'success',
      true,
    ],
  ])('that %s: its folder made here', async (_, does, status, there) => {
    const b = await box({ 'public/a': 'a\n' })
    await Bun.write(
      path.join(b.root, '.vx/workspace.mjs'),
      localWorkspaceSource([
        pluginSource(
          'org/elsewhere',
          `{ executor() { return {
             name: 'elsewhere',
             capabilities: { sandbox: true },
             async execute() { ${does} },
           } } }`,
        ),
      ]),
    )
    const r = await b.task('mkdir dist', allow(['dist/']), more(['dist']))
    expect([r.status, existsSync(path.join(b.dir, 'dist'))]).toEqual([status, there])
  })
})

describe.skipIf(!available)('a file granted by its whole path', () => {
  // It passed only where the folder was there already.
  it.each([
    ['in the project', (b: Box) => path.join(b.dir, 'gen/g.txt')],
    ['in the workspace', (b: Box) => path.join(b.root, 'shared/g.txt')],
    ['outside it', (b: Box) => path.join(`${b.root}-out`, 'tool/g.txt')],
  ])('%s is written in a folder not there yet', async (_, at) => {
    const b = await box()
    const file = at(b)
    try {
      const r = await b.task(`mkdir -p ${path.dirname(file)} && echo x > ${file}`, {
        read: ['.'],
        write: [file],
      })
      expect([r.status, r.lines, existsSync(file)]).toEqual(['success', [], true])
    } finally {
      await rm(`${b.root}-out`, { recursive: true, force: true })
    }
  })
})

describe.skipIf(!available || process.platform !== 'linux')('a link made at its grant', () => {
  it('is granted; a write through it is not', async () => {
    const b = await box({ 'public/a': 'a\n' })
    const linked = await b.task('ln -s public/a now', allow(['now']))
    expect([linked.status, linked.lines]).toEqual(['success', []])
    await rm(path.join(b.dir, 'now'))
    const through = await b.task('ln -s public/a now && echo x > now', allow(['now']))
    expect(through.status).toBe('failed')
  })

  // Its key names no `public/a`, and an edit there replayed the old copy.
  it('shows no input the key never saw', async () => {
    const b = await box({ 'public/a': 'a\n' })
    const r = await b.task(
      'ln -s public/a now && cat now > out.txt',
      { write: ['now', 'out.txt'] },
      { task: { inputs: { files: [] }, outputs: { files: ['out.txt'] }, cache: true } },
    )
    expect([r.status, r.lines.some((l) => l.includes('public/a'))]).toEqual(['failed', true])
  })
})

describe.skipIf(!available || process.platform !== 'linux')(
  'a file something else puts in the outputs of a sandboxed task',
  () => {
    const more = {
      task: { cache: true, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] } },
    }
    const meanwhile = async (dir: string) => {
      while (!existsSync(path.join(dir, 'up/1'))) await Bun.sleep(10)
      writeFileSync(path.join(dir, 'dist/note'), 'theirs')
      await Bun.write(path.join(dir, 'dist/theirs/x'), 'x')
      await Bun.write(path.join(dir, 'dist/bin/x'), 'x')
      writeFileSync(path.join(dir, 'up/2'), '')
    }
    const waits = 'echo > up/1; while [ ! -e up/2 ]; do sleep 0.02; done'

    it.each([
      ['', {}, false, 'by a colleague\n'],
      [' by a task with network', { network: ['localhost:45871'] }, false, 'by a colleague\n'],
      [' in a workspace reached through a link', {}, true, 'by a colleague\n'],
      [', unless it is the text it had', {}, false, 'by hand\n'],
    ])('stays over a committed page the task wrote%s', async (_, net, by, text) => {
      const b = await box({ 'src/a': '1', 'up/x': '', 'dist/page': 'by hand\n' })
      const link = `${b.root}-link`
      symlinkSync(b.root, link)
      const git = gitIn(b.root)
      git('init', '-q')
      git('add', '-Af')
      git('commit', '-qm', 'a')
      const pulled = (async () => {
        while (!existsSync(path.join(b.dir, 'up/1'))) await Bun.sleep(10)
        writeFileSync(path.join(b.dir, 'new'), text)
        renameSync(path.join(b.dir, 'new'), path.join(b.dir, 'dist/page'))
        writeFileSync(path.join(b.dir, 'up/2'), '')
      })()
      const r = await b
        .task(
          `t=$(cat dist/page); ${waits}; echo "$t, built" > dist/page`,
          { read: ['src/', 'dist/'], write: ['up/', 'dist/'], ...net },
          by ? { ...more, cwd: link } : more,
        )
        .finally(() => rm(link))
      await pulled
      expect([r.status, b.read('dist/page')]).toEqual([
        'success',
        text === 'by hand\n' ? 'by hand, built\n' : text,
      ])
      if (text === 'by hand\n') return
      expect(r.said).toContain('dist/page was changed after')
      expect(r.said).toContain('is not saved')
    })

    it('stays there, and is not in its entry', async () => {
      const b = await box({ 'src/a': '1', 'up/x': '' })
      const command = `mkdir -p dist/own dist/bin; echo a > dist/own/a; ${waits}`
      const go = () => b.task(command, allow(['dist/', 'up/']), more)
      const [first] = await Promise.all([go(), meanwhile(b.dir)])
      expect(first.status).toBe('success')
      expect([b.read('dist/own/a'), b.read('dist/note'), b.read('dist/theirs/x')]).toEqual([
        'a\n',
        'theirs',
        'x',
      ])
      rmSync(path.join(b.dir, 'dist'), { recursive: true })
      expect((await go()).status).toBe('cache-hit')
      expect(readdirSync(path.join(b.dir, 'dist')).sort()).toEqual(['bin', 'own'])
      expect(readdirSync(path.join(b.dir, 'dist/bin'))).toEqual([])
    })

    it('is no output of a task that wrote none', async () => {
      const b = await box({ 'src/a': '1', 'up/x': '' })
      const go = () => b.task(waits, allow(['dist/', 'up/']), more)
      const [r] = await Promise.all([go(), meanwhile(b.dir)])
      expect([r.status, r.said]).toEqual([
        'failed',
        expect.stringContaining('matched no files (dist/**)'),
      ])
      expect(r.said).not.toContain('dist/note')
    })
  },
)

// The links the sandbox lays move each found file's change time: the second
// task's entry held the first one's file, and each hit put the old one back.
describe.skipIf(!available)('sandboxed tasks that share one dist', () => {
  const second = async (command: string, retries = 0) => {
    const b = await box({ 'src/a': '1\n' })
    await Bun.write(
      path.join(b.root, '.vx/workspace.mjs'),
      localWorkspaceSource([], '', '{ exclusiveOutputs: false }'),
    )
    const outputs = { files: ['dist/**'] }
    const exec = { command, retries, sandbox: { allow: allow(['dist/', 'up/']) } }
    const tasks = {
      stamp: {
        exec: { command: 'mkdir -p dist && cat ../../n > dist/version' },
        inputs: { files: ['src/**'] },
        outputs,
      },
      t: { dependsOn: ['stamp'], cache: true, inputs: { files: ['src/**'] }, outputs, exec },
    }
    await Bun.write(
      path.join(b.dir, 'vx.config.mjs'),
      `export default ${JSON.stringify({ tasks })}\n`,
    )
    return async (n: string) => {
      await Bun.write(path.join(b.root, 'n'), n)
      const log = { status() {}, taskStdout() {}, taskStderr() {}, taskComplete() {} }
      const r = await run({ cwd: b.root, tasks: ['app#t'], log })
      const status = r.outcomes.find((o) => o.node.id === 'app#t')?.status
      return [status, b.read('dist/version'), b.read('dist/app.js')]
    }
  }

  it.each([
    ['that adds its own', 'echo app > dist/app.js', 0],
    ['tried twice', 'echo app > dist/app.js; [ -e up/1 ] || { echo > up/1; exit 1; }', 1],
  ])('%s keeps the first one’s file out of its entry', async (_, command, retries) => {
    const go = await second(command, retries)
    expect(await go('one')).toEqual(['success', 'one', 'app\n'])
    expect(await go('two')).toEqual(['cache-hit', 'two', 'app\n'])
  })

  it('saves a found file it rewrote with its size and date', async () => {
    const go = await second(
      'touch -r dist/version up/d; printf 1ne > dist/version; touch -r up/d dist/version',
    )
    expect((await go('one'))[1]).toBe('1ne')
    expect((await go('two'))[1]).toBe('1ne')
  })

  /** `tasks` in one project of a workspace where tasks may share an output folder. */
  const sharing = async (tasks: (outputs: { files: string[] }) => Record<string, unknown>) => {
    const b = await box({ 'src/a': '1\n' })
    await Bun.write(
      path.join(b.root, '.vx/workspace.mjs'),
      localWorkspaceSource([], '', '{ exclusiveOutputs: false }'),
    )
    const config = { tasks: tasks({ files: ['dist/**'] }) }
    await Bun.write(path.join(b.dir, 'vx.config.mjs'), `export default ${JSON.stringify(config)}\n`)
    const go = async (task: string) => {
      const said: string[] = []
      const log = {
        status: (m: string) => void said.push(m),
        taskStdout() {},
        taskStderr() {},
        taskComplete() {},
      }
      const r = await run({ cwd: b.root, tasks: [`app#${task}`], log })
      return { said, of: (id: string) => r.outcomes.find((o) => o.node.id === `app#${id}`)?.status }
    }
    return { b, go, set: (n: string) => Bun.write(path.join(b.root, 'n'), n) }
  }
  const inputs = { files: ['src/**'] }
  const boxed = (command: string) => ({ command, sandbox: { allow: allow(['dist/']) } })
  const stamp = (command: string) => ({ exec: { command: `mkdir -p dist; ${command}` }, inputs })

  it('keeps it out of a third one’s entry, and a file with two names too', async () => {
    const { b, go, set } = await sharing((outputs) => ({
      stamp: { ...stamp('cat ../../n > dist/v; sleep 0.02; ln dist/v dist/w'), outputs },
      t: { dependsOn: ['stamp'], cache: true, inputs, outputs, exec: boxed('echo t > dist/t.js') },
      u: { dependsOn: ['t'], cache: true, inputs, outputs, exec: boxed('echo u > dist/u.js') },
    }))
    await set('one')
    expect((await go('u')).of('u')).toBe('success')
    await set('two')
    expect((await go('u')).of('u')).toBe('cache-hit')
    expect([b.read('dist/v'), b.read('dist/w')]).toEqual(['two', 'two'])
    expect([b.read('dist/t.js'), b.read('dist/u.js')]).toEqual(['t\n', 'u\n'])
  })

  // `docker run -v "$PWD":/app`, a compile daemon: their files were left out of
  // the entry, and a hit put back a dist without them.
  it.each(['a socket', 'a port'])(
    'saves what a program outside wrote for it over %s',
    async (by) => {
      const outside = await mkdtemp(path.join(realpathSync(os.tmpdir()), 'vx-helper-'))
      const socket = path.join(outside, 's')
      let dist = ''
      const fetch = () => {
        writeFileSync(path.join(dist, 'theirs'), 'x')
        return new Response('ok')
      }
      const server =
        by === 'a socket'
          ? Bun.serve({ unix: socket, fetch })
          : Bun.serve({ port: 0, hostname: '127.0.0.1', fetch })
      try {
        const at = by === 'a socket' ? '' : `localhost:${server.port}`
        const command =
          by === 'a socket'
            ? `curl -sf --unix-socket ${socket} http://h/`
            : `curl -sf --noproxy '*' http://${at}/`
        const grant = by === 'a socket' ? { unixSockets: [socket] } : { network: [at] }
        const { b, go } = await sharing((outputs) => ({
          t: {
            cache: true,
            inputs,
            outputs,
            exec: {
              command: `echo t > dist/own; ${command}`,
              sandbox: { allow: { ...allow(['dist/']), ...grant } },
            },
          },
        }))
        dist = path.join(b.dir, 'dist')
        expect((await go('t')).of('t')).toBe('success')
        await rm(dist, { recursive: true })
        expect((await go('t')).of('t')).toBe('cache-hit')
        expect(readdirSync(dist).sort()).toEqual(['own', 'theirs'])
      } finally {
        await server.stop(true)
        await rm(outside, { recursive: true, force: true })
      }
    },
  )

  it('saves a task that reads what both wrote', async () => {
    const { go, set } = await sharing((outputs) => ({
      gen: { ...stamp('cat ../../n > dist/v'), outputs, cache: true },
      t: { dependsOn: ['gen'], cache: true, inputs, outputs, exec: boxed('echo t > dist/t.js') },
      pack: {
        dependsOn: ['gen', 't'],
        cache: true,
        inputs,
        outputs: { files: ['pack.txt'] },
        exec: { command: 'cat dist/* > pack.txt' },
      },
    }))
    await set('one')
    const first = await go('pack')
    expect(first.of('pack')).toBe('success')
    expect(first.said.filter((m) => m.includes('moved'))).toEqual([])
    expect((await go('pack')).of('pack')).toBe('cache-hit')
  })

  it('saves what an incremental one left as its last run made it', async () => {
    const { b, go } = await sharing((outputs) => ({
      gen: {
        ...stamp('cat src/a > dist/v'),
        outputs: { ...outputs, clean: false },
        cache: true,
      },
      t: {
        dependsOn: ['gen'],
        cache: true,
        inputs,
        outputs: { ...outputs, clean: false },
        exec: boxed('cp src/a dist/a.js; [ -e dist/b.js ] || cp src/a dist/b.js'),
      },
    }))
    await go('t')
    await Bun.write(path.join(b.dir, 'src/a'), '2\n')
    expect((await go('t')).of('t')).toBe('success')
    rmSync(path.join(b.dir, 'dist'), { recursive: true })
    expect([(await go('t')).of('t'), b.read('dist/b.js')]).toEqual(['cache-hit', '1\n'])
  })

  it('has the folder’s other task take its renamed page away on a hit', async () => {
    const { b, go } = await sharing((outputs) => ({
      stamp: {
        inputs: { files: [] },
        outputs: { ...outputs, clean: false },
        exec: boxed('date +%N > dist/version.txt'),
      },
      pages: {
        dependsOn: ['stamp'],
        cache: true,
        inputs,
        outputs,
        exec: { command: 'rm -f dist/*.html; for f in $(ls src); do cp src/$f dist/$f.html; done' },
      },
    }))
    const page = async (from: string, to: string) => {
      renameSync(path.join(b.dir, 'src', from), path.join(b.dir, 'src', to))
      const status = (await go('pages')).of('pages')
      return [status, readdirSync(path.join(b.dir, 'dist')).filter((f) => f.endsWith('.html'))]
    }
    await go('pages')
    expect(await page('a', 'b')).toEqual(['success', ['b.html']])
    expect(await page('b', 'a')).toEqual(['cache-hit', ['a.html']])
    // Run without the one that shares it, the first leaves its files alone too.
    await go('stamp')
    expect(await page('a', 'b')).toEqual(['cache-hit', ['b.html']])
  })

  it.each([
    ['one name', 'echo 1 > dist/v'],
    ['three names', 'echo 1 > dist/u; ln dist/u dist/v; ln dist/u dist/w'],
  ])('keeps a mode the second gives a file of %s', async (_, command) => {
    const { b, go } = await sharing((outputs) => ({
      gen: { ...stamp(command), outputs },
      t: { dependsOn: ['gen'], inputs, outputs, exec: boxed('chmod 755 dist/v') },
    }))
    expect((await go('t')).of('t')).toBe('success')
    expect(statSync(path.join(b.dir, 'dist/v')).mode & 0o777).toBe(0o755)
  })

  it.each([
    ['v', 'w'],
    ['w', 'v'],
  ])('leaves a file alone whose other name it removes, %s', async (gone, kept) => {
    const { b, go } = await sharing((outputs) => ({
      gen: {
        ...stamp('[ -e dist/w ] || [ -e dist/v ] || { echo 1 > dist/v; ln dist/v dist/w; }'),
        outputs: { ...outputs, clean: false },
      },
      t: {
        dependsOn: ['gen'],
        inputs,
        outputs: { ...outputs, clean: false },
        exec: boxed(`rm -f dist/${gone}`),
      },
    }))
    await go('gen')
    const { ino } = statSync(path.join(b.dir, `dist/${kept}`))
    expect((await go('t')).of('t')).toBe('success')
    expect(readdirSync(path.join(b.dir, 'dist'))).toEqual([kept])
    expect(statSync(path.join(b.dir, `dist/${kept}`)).ino).toBe(ino)
  })

  it('starts over a named pipe, and writes both names of one file', async () => {
    const { b, go } = await sharing((outputs) => ({
      gen: { ...stamp('echo 1 > dist/v; ln dist/v dist/w; mkfifo dist/pipe'), outputs },
      t: { dependsOn: ['gen'], inputs, outputs, exec: boxed('echo 2 >> dist/v') },
    }))
    expect((await go('t')).of('t')).toBe('success')
    expect([b.read('dist/v'), b.read('dist/w')]).toEqual(['1\n2\n', '1\n2\n'])
  }, 30_000)
})
