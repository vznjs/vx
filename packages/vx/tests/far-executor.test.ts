// What a task run on another machine is handed and how its result is kept.
// The far machine here is a folder built from the request alone: what the
// request leaves out, the command does not find.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import type { ExecuteRequest, ExecuteResult } from '../src/index.js'
import { executorFallback } from '../src/index.js'
import type { CoreRunOptions } from '../src/orchestrator/index.js'
import { localWorkspaceSource } from './helpers/local-workspace.js'
import { run } from './helpers/orchestrator.js'
import { pluginSource } from './helpers/plugin.js'

type Far = (req: ExecuteRequest) => Promise<ExecuteResult>

let root = ''
/** Every request sent away this test, by task. */
let sent = new Map<string, ExecuteRequest>()
/** Tasks the far machine gives back. */
let givesBack = new Set<string>()
/** Runs at the start of a far task. */
let onStart: (req: ExecuteRequest) => Promise<void> | void = () => {}
/** Outputs left on the far machine, by task. */
let kept = new Map<string, string>()

const far: Far = async (req) => {
  sent.set(req.taskId, req)
  await onStart(req)
  if (givesBack.has(req.taskId)) throw executorFallback('no worker started it')
  const machine = mkdtempSync(path.join(root, '..', 'vx-far-machine-'))
  kept.set(req.taskId, machine)
  const bring = (rel: string, from: string): void => {
    if (!existsSync(path.join(from, rel))) return
    mkdirSync(path.dirname(path.join(machine, rel)), { recursive: true })
    cpSync(path.join(from, rel), path.join(machine, rel), { recursive: true })
  }
  const { inputs } = req
  for (const f of [...(inputs?.files ?? []), ...(inputs?.folded ?? []).flatMap((l) => l.files)])
    bring(f.path, root)
  for (const u of inputs?.upstream ?? []) {
    const there = kept.get(u.taskId)
    const project = u.taskId.split('#')[0]!
    if (there !== undefined) bring(`${project}/dist`, there)
    else for (const o of u.outputs) bring(o, root)
  }
  const rel = path.relative(root, req.cwd)
  mkdirSync(path.join(machine, rel), { recursive: true })
  const startedAt = performance.now()
  const p = Bun.spawn(['sh', '-c', req.command], {
    cwd: path.join(machine, rel),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr] = [await p.stdout.text(), await p.stderr.text()]
  req.onStdout(stdout)
  req.onStderr(stderr)
  const done: ExecuteResult = {
    exitCode: await p.exited,
    durationMs: performance.now() - startedAt,
    stdout,
    stderr,
    violations: [],
  }
  const materialize = async (): Promise<void> => {
    for (const out of ['dist', 'sdk/dist'])
      if (existsSync(path.join(machine, rel, out)))
        cpSync(path.join(machine, rel, out), path.join(req.cwd, out), { recursive: true })
  }
  if (req.remoteOnly === true) return done
  if (req.download === 'deferred') return { ...done, outputs: { kind: 'deferred', materialize } }
  await materialize()
  return done
}

const here = globalThis as { __vxFar?: Far }
beforeEach(() => {
  root = path.join(mkdtempSync(path.join(tmpdir(), 'vx-far-')), 'ws')
  sent = new Map()
  kept = new Map()
  givesBack = new Set()
  onStart = () => {}
  here.__vxFar = far
})
afterEach(() => {
  delete here.__vxFar
  rmSync(path.dirname(root), { recursive: true, force: true })
})

const git = async (...args: string[]): Promise<void> => {
  const p = Bun.spawn(
    ['git', '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args],
    { cwd: root, stdout: 'ignore', stderr: 'pipe' },
  )
  if ((await p.exited) !== 0) throw new Error(await p.stderr.text())
}
const read = (rel: string): string =>
  existsSync(path.join(root, rel)) ? readFileSync(path.join(root, rel), 'utf8') : 'absent'

interface Fixture {
  readonly files: Record<string, string>
  readonly capabilities?: string
  readonly rules?: string
}

/** Each folder's `tasks` source as its project's config, committed. */
async function workspace(tasks: Record<string, string>, fixture: Fixture): Promise<void> {
  const write = (rel: string, body: string) => Bun.write(path.join(root, rel), body)
  const names = Object.keys(tasks)
  await write('package.json', JSON.stringify({ name: 'ws', workspaces: names }))
  await write('.gitignore', 'dist\n.vx/cache\n')
  for (const [name, body] of Object.entries(tasks)) {
    await write(`${name}/package.json`, JSON.stringify({ name }))
    if (body !== '') await write(`${name}/vx.config.mjs`, `export default { tasks: { ${body} } }`)
  }
  for (const [rel, body] of Object.entries(fixture.files)) await write(rel, body)
  await write(
    '.vx/workspace.mjs',
    localWorkspaceSource(
      [
        pluginSource(
          'org/far',
          `{ executor() { return {
             name: 'far',
             capabilities: { remote: true${fixture.capabilities ?? ''} },
             accepts: (t) => !t.taskId.endsWith('#local'),
             execute: (req) => globalThis.__vxFar(req),
           } } }`,
        ),
      ],
      '',
      fixture.rules,
    ),
  )
  await git('init', '-q')
  await git('add', '-A')
  await git('commit', '-qm', 'x')
}

const task = (deps: string[], command: string, more = ''): string =>
  `{ dependsOn: ${JSON.stringify(deps)}, exec: { command: ${JSON.stringify(command)}${more} },
     inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true }`

async function vx(tasks: string[], options: Partial<CoreRunOptions> = {}) {
  const said: string[] = []
  sent.clear()
  const r = await run({
    cwd: root,
    tasks,
    handleSignals: false,
    ...options,
    log: {
      runStart: () => undefined,
      taskStart: () => undefined,
      taskStdout: () => undefined,
      taskStderr: () => undefined,
      taskComplete: () => undefined,
      runEnd: () => undefined,
      status: (l: string) => said.push(l),
      warn: (l: string) => said.push(l),
    } as never,
  })
  return {
    ok: r.ok,
    said,
    of: Object.fromEntries(r.outcomes.map((o) => [o.node.id, o.status])),
    outcomes: new Map(r.outcomes.map((o) => [o.node.id, o])),
  }
}
const upstreamOf = (id: string) =>
  sent.get(id)!.inputs!.upstream.map((u) => [u.taskId, [...u.outputs].sort()])

describe('what the request names of the tasks below', () => {
  const chain = {
    a: `build: ${task([], 'mkdir -p dist; cat src/a > dist/o')}`,
    b: `build: ${task(['a#build'], 'mkdir -p dist; cat src/b > dist/o')}, all: { dependsOn: ['build'] }`,
    c: `build: ${task(['b#all'], 'mkdir -p dist; cat ../a/dist/o ../b/dist/o src/c > dist/o')}`,
  }
  const files = { 'a/src/a': 'a1\n', 'b/src/b': 'b1\n', 'c/src/c': 'c1\n' }

  it('every dependency, however deep, run or hit', async () => {
    await workspace(chain, { files })
    expect((await vx(['c#build'])).ok).toBe(true)
    expect(read('c/dist/o')).toBe('a1\nb1\nc1\n')
    await Bun.write(path.join(root, 'c/src/c'), 'c2\n')
    // Hits, taken before their own dependencies are.
    kept.clear()
    rmSync(path.join(root, 'a/dist'), { recursive: true })
    const again = await vx(['c#build'])
    expect(again.of).toMatchObject({ 'c#build': 'success' })
    expect(upstreamOf('c#build')).toEqual([
      ['a#build', ['a/dist/o']],
      ['b#build', ['b/dist/o']],
    ])
    // `b#all` is a group: what it stands for is `c#build`'s own.
    expect(sent.get('c#build')!.inputs!.upstream.map((u) => u.indirect)).toEqual([true, undefined])
    expect(read('c/dist/o')).toBe('a1\nb1\nc2\n')
  })

  it('one --exclude-dependencies left out, as it is on this disk', async () => {
    await workspace(chain, { files })
    await vx(['c#build'])
    await Bun.write(path.join(root, 'b/dist/o'), 'b by hand\n')
    await Bun.write(path.join(root, 'c/src/c'), 'c2\n')
    kept.clear()
    expect((await vx(['c#build'], { excludeDependencies: 'all' })).ok).toBe(true)
    expect(read('c/dist/o')).toBe('a1\nb by hand\nc2\n')
  })

  it('a task that adds to another one after it, whatever their names', async () => {
    await workspace(
      {
        p: `z: ${task([], 'mkdir -p dist; echo built > dist/o')},
            a: ${task(['z'], 'echo stamped >> dist/o')},
            use: { dependsOn: ['a', 'z'], exec: { command: 'cat dist/o' }, inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true }`,
      },
      { files: { 'p/src/x': 'x' }, rules: '{ exclusiveOutputs: false }' },
    )
    await vx(['p#use'])
    expect(upstreamOf('p#use').map(([id]) => id)).toEqual(['p#z', 'p#a'])
  })

  it('the sources its key folds: a library with no command, and a built one', async () => {
    await workspace(
      {
        icons: `build: { inputs: { files: ['src/**'] } }`,
        ui: `build: ${task([], 'mkdir -p dist; echo ui > dist/o')}`,
        app: `build: { ...${task(['ui#build', 'icons#build'], 'mkdir -p dist; cat ../ui/src/u ../icons/src/i > dist/o')} }`,
      },
      { files: { 'icons/src/i': 'icon\n', 'ui/src/u': 'ui src\n', 'app/src/a': 'a' } },
    )
    expect((await vx(['app#build'])).ok).toBe(true)
    expect(read('app/dist/o')).toBe('ui src\nicon\n')
    const folded = sent.get('app#build')!.inputs!.folded!
    expect(folded.map((f) => f.taskId).sort()).toEqual(['icons#build', 'ui#build'])
    expect(folded.flatMap((f) => f.files.map((i) => i.path))).not.toContain('ui/dist/o')
  })

  it('an executor that lists outputs itself: its direct dependencies alone', async () => {
    await workspace(chain, { files, capabilities: ', dependencyOutputs: true' })
    await vx(['c#build'])
    expect(upstreamOf('c#build')).toEqual([['b#build', []]])
    expect(sent.get('c#build')!.inputs!.folded).toBeUndefined()
  })

  it('the projects inside its own, whose files are no output of it', async () => {
    await workspace(
      { p: `build: ${task([], 'mkdir -p dist; echo x > dist/o')}`, 'p/in': '' },
      { files: { 'p/src/x': 'x' } },
    )
    await vx(['p#build'])
    expect(sent.get('p#build')!.outputs.nestedDirs).toEqual(['in'])
  })
})

describe('a key its inputs no longer match', () => {
  const two = {
    a: `build: ${task([], 'mkdir -p dist; cat src/a > dist/o')}`,
    b: `build: ${task(['a#build'], 'mkdir -p dist; cat src/b > dist/o')}`,
  }

  it('asks the executor to keep nothing under it: an input of a task it folds, edited since', async () => {
    await workspace(
      {
        ...two,
        b: `slow: ${task(['a#build'], 'true').replace("['dist/**']", '[]')}, ${two.b.replace('"a#build"', '"a#build","slow"')}`,
      },
      { files: { 'a/src/a': 'a1\n', 'b/src/b': 'b1\n' } },
    )
    onStart = async (req) => {
      if (req.taskId === 'b#slow') await Bun.write(path.join(root, 'a/src/a'), 'edited\n')
    }
    await vx(['b#build'])
    expect([sent.get('b#slow')!.unsaved, sent.get('b#build')!.unsaved]).toEqual([undefined, true])
  })

  it('asks nothing of the kind with no edit', async () => {
    await workspace(two, { files: { 'a/src/a': 'a1\n', 'b/src/b': 'b1\n' } })
    await vx(['b#build'])
    expect(sent.get('b#build')!.unsaved).toBeUndefined()
  })
})

describe("a dependency's output written over", () => {
  // `tweak` is uncached: the build it changes is still saved as it was.
  const tasks = (waitS: number) => ({
    a: `build: ${task([], 'mkdir -p dist; echo built > dist/o')},
        local: { dependsOn: ['build'], exec: { command: 'sleep 0.2; echo tweaked >> dist/o' } }`,
    b: `wait: { exec: { command: 'sleep ${waitS}' }, inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true },
        build: ${task(['a#build', 'wait'], 'mkdir -p dist; sleep 0.4; cat ../a/dist/o > dist/o')}`,
  })
  const files = { 'a/src/a': 'a', 'b/src/b': 'b' }

  it('before its dependant starts: nothing it builds is kept, by vx or by the executor', async () => {
    await workspace(tasks(0.8), { files })
    const r = await vx(['b#build', 'a#local'])
    expect(sent.get('b#build')!.unsaved).toBe(true)
    expect(r.said.join('\n')).toContain('b#build: an output of a#build changed while it ran')
    expect((await vx(['b#build'])).of['b#build']).toBe('success')
  })

  it('while its dependant runs: vx saves nothing of it, brought here or left there', async () => {
    for (const download of ['all', 'none'] as const) {
      await workspace(tasks(0), { files })
      const r = await vx(['b#build', 'a#local'], { download })
      expect(r.said.join('\n')).toContain('b#build: an output of a#build changed while it ran')
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('outputs left on the far machine', () => {
  it('are saved with the files a glob matches, none of a folder it matches', async () => {
    await workspace(
      {
        a: `gen: ${task([], 'mkdir -p dist/sub; echo t > dist/o; echo s > dist/sub/s').replace('dist/**', 'dist/*')},
            local: ${task(['gen'], 'mkdir -p out; cat dist/o > out/o').replace('dist/**', 'out/**')}`,
      },
      { files: { 'a/src/a': 'a' } },
    )
    const r = await vx(['a#local'], { download: 'toplevel' })
    expect(read('a/out/o')).toBe('t\n')
    expect(r.said.join('\n')).toContain('dist/sub')
  })

  it('come here when the task keeps what lies in them, or another fills them too', async () => {
    const use = `use: ${task(['gen'], 'true').replace("['dist/**']", '[]')}`
    await workspace(
      {
        a: `gen: ${task([], 'mkdir -p dist; echo new > dist/new').replace("files: ['dist/**']", "files: ['dist/**'], clean: false")}, ${use}`,
        b: `first: ${task([], 'mkdir -p dist; echo 1 > dist/first')},
            gen: ${task(['first'], 'mkdir -p dist; echo 2 > dist/second')}, ${use}`,
      },
      { files: { 'a/src/a': 'a', 'b/src/b': 'b' }, rules: '{ exclusiveOutputs: false }' },
    )
    await Bun.write(path.join(root, 'a/dist/old'), 'old\n')
    await vx(['a#use', 'b#use'], { download: 'none' })
    expect([read('a/dist/old'), read('a/dist/new')]).toEqual(['old\n', 'new\n'])
    expect(read('b/dist/second')).toBe('2\n')
  })

  it('reach a task here when nothing saves them', async () => {
    await workspace(
      {
        a: `gen: ${task([], 'mkdir -p dist; echo generated > dist/o')},
            local: ${task(['gen'], 'mkdir -p out; cat dist/o > out/o').replace('dist/**', 'out/**')}`,
      },
      { files: { 'a/src/a': 'a' } },
    )
    const r = await vx(['a#local'], {
      download: 'toplevel',
      cache: { localRead: false, localWrite: false, remoteRead: false, remoteWrite: false },
    })
    expect([r.ok, read('a/out/o')]).toEqual([true, 'generated\n'])
  })

  it('come here for the tasks behind a requested group, in any project', async () => {
    await workspace(
      {
        a: `compile: ${task(['b#compile'], 'mkdir -p dist; echo a > dist/o')}, build: { dependsOn: ['compile'] }`,
        b: `compile: ${task([], 'mkdir -p dist; echo b > dist/o')}, build: { dependsOn: ['compile'] }`,
        all: `named: { dependsOn: ['a#build'] }`,
      },
      { files: { 'a/src/a': 'a', 'b/src/b': 'b' } },
    )
    await vx(['all#named'], { download: 'toplevel' })
    expect([read('a/dist/o'), read('b/dist/o')]).toEqual(['a\n', 'absent'])
  })
})

describe('a task the far machine gives back', () => {
  it("runs here with its dependency's files, which had stayed there", async () => {
    await workspace(
      {
        a: `gen: ${task([], 'mkdir -p dist; echo generated > dist/o')},
            use: ${task(['gen'], 'mkdir -p out; cat dist/o > out/o || echo NONE > out/o').replace('dist/**', 'out/**')}`,
      },
      { files: { 'a/src/a': 'a' } },
    )
    givesBack.add('a#use')
    expect((await vx(['a#use'], { download: 'toplevel' })).ok).toBe(true)
    expect(read('a/out/o')).toBe('generated\n')
  })

  it('starts from cleared outputs though they were to stay there', async () => {
    await workspace(
      {
        a: `gen: ${task([], 'mkdir -p dist; echo new > dist/new')}, use: ${task(['gen'], 'true').replace("['dist/**']", '[]')}`,
      },
      { files: { 'a/src/a': 'a' } },
    )
    await Bun.write(path.join(root, 'a/dist/old'), 'old\n')
    givesBack.add('a#gen')
    await vx(['a#use'], { download: 'none' })
    expect([read('a/dist/old'), read('a/dist/new')]).toEqual(['absent', 'new\n'])
  })

  it('fails on a declared output it never wrote', async () => {
    await workspace(
      { a: `build: ${task([], 'true').replace('dist/**', 'dist/o')}` },
      { files: { 'a/src/a': 'a' } },
    )
    givesBack.add('a#build')
    expect((await vx(['a#build'])).of).toEqual({ 'a#build': 'failed' })
  })

  it('is not saved over an edit to an input of a task its key folds', async () => {
    await workspace(
      {
        a: `gen: ${task([], 'mkdir -p dist; echo g > dist/o')},
            use: ${task(['gen'], 'mkdir -p out; sleep 0.1; echo edited > ../b/src/x; echo o > out/o').replace('dist/**', 'out/**')}`,
        b: '',
      },
      { files: { 'a/src/a': 'a', 'b/src/x': 'x' } },
    )
    // `gen` keys b's file; `use` writes it, as an editor would.
    await Bun.write(
      path.join(root, 'a/vx.config.mjs'),
      read('a/vx.config.mjs').replace(
        "inputs: { files: ['src/**'] }",
        "inputs: { files: ['src/**'], workspaceFiles: ['b/src/**'] }",
      ),
    )
    givesBack.add('a#use')
    const r = await vx(['a#use'])
    expect(r.said.join('\n')).toContain(
      "an input of a#gen, changed after that task's key was taken",
    )
  })

  it("keeps the failed try's place: its second try here is the last", async () => {
    await workspace(
      { a: `build: ${task([], 'exit 3', ', retries: 1')}` },
      { files: { 'a/src/a': 'a' } },
    )
    onStart = (req) => {
      if (req.attempt === 2) givesBack.add('a#build')
    }
    const r = await vx(['a#build'])
    const { attempts } = r.outcomes.get('a#build')!
    expect([r.ok, attempts?.count, attempts?.failed?.length]).toEqual([false, 2, 1])
  })

  it('puts back what the failed try changed, as a retry here does', async () => {
    // No package.json on the far machine: the first try fails there.
    const gen = task([], 'test -e package.json && echo o > out/o', ', retries: 1').replace(
      'dist/**',
      'out/**',
    )
    await workspace(
      { a: `build: ${gen}` },
      { files: { 'a/src/a': 'a', 'a/out/keep': 'as committed\n' } },
    )
    onStart = async (req) => {
      if (req.attempt === 2) givesBack.add('a#build')
      else await Bun.write(path.join(root, 'a/out/keep'), 'by the failed try\n')
    }
    const r = await vx(['a#build'])
    expect(r.ok).toBe(true)
    expect(read('a/out/keep')).toBe('as committed\n')
  })

  it('saves nothing below a task whose outputs never come here', async () => {
    await workspace(
      {
        a: `install: ${task([], 'mkdir -p dist; echo deps > dist/o', ", remote: 'only'")},
            use: ${task(['install'], 'mkdir -p out; cat dist/o > out/o || echo NONE > out/o').replace('dist/**', 'out/**')}`,
      },
      { files: { 'a/src/a': 'a' } },
    )
    givesBack.add('a#use')
    expect((await vx(['a#use'])).ok).toBe(true)
    givesBack.clear()
    const next = await vx(['a#use'])
    expect([next.of['a#use'], read('a/out/o')]).toEqual(['success', 'absent'])
    expect(sent.has('a#use')).toBe(true)
  })
})

it('a task run here below a remote-only one is not saved', async () => {
  await workspace(
    {
      a: `install: ${task([], 'mkdir -p dist; echo deps > dist/o', ", remote: 'only'")},
          local: ${task(['install'], 'mkdir -p out; cat dist/o > out/o || echo NONE > out/o').replace('dist/**', 'out/**')}`,
    },
    { files: { 'a/src/a': 'a' } },
  )
  await vx(['a#local'])
  expect((await vx(['a#local'])).of['a#local']).toBe('success')
})

// What a task makes in a clone is its output, what a person puts there later is not.
it('a file typed into a clone after a far task wrote there stays', async () => {
  const gen = `{ exec: { command: 'mkdir -p dist sdk/dist; cp src/a dist/a; cp src/a sdk/dist/a' },
    inputs: { files: ['src/**'] }, outputs: { files: ['**/dist/**'] }, cache: true }`
  await workspace(
    { app: `gen: ${gen}` },
    { files: { 'app/src/a': '1', 'app/.gitignore': 'sdk\n' } },
  )
  await Bun.write(path.join(root, 'app/sdk/readme'), 'x')
  Bun.spawnSync(['git', 'init', '-q'], { cwd: path.join(root, 'app/sdk') })
  await vx(['app#gen'])
  expect(read('app/sdk/dist/a')).toBe('1')
  await Bun.sleep(20)
  await Bun.write(path.join(root, 'app/sdk/dist/own'), 'by hand')
  await Bun.write(path.join(root, 'app/src/a'), '2')
  await vx(['app#gen'])
  expect([read('app/sdk/dist/a'), read('app/sdk/dist/own')]).toEqual(['2', 'by hand'])
})
