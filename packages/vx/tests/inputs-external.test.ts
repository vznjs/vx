// `inputs.external`: a task keys only the project's external dependencies
// it names, each with what it reaches, plus what they all share and every
// root dependency (the project does not control them). The fixture's claim
// reads `deps.lock` lines `<dir> install=<v> <name>=<v> …`, so a bump is a
// one-word edit. Run through the CLI: `vx lock` checks the names, a run
// keys them (`vx why` names the part that moved), and `--affected` selects
// a task only through a name it lists.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { CORE_INDEX, localWorkspaceSource } from './helpers/local-workspace.js'
import { pluginSource } from './helpers/plugin.js'

const TIMEOUT = 60_000
const CLI = path.resolve(import.meta.dir, '..', 'src', 'bin.ts')
let root: string

const CLAIM = `import { lockfileClaim } from ${JSON.stringify(CORE_INDEX)}
const parse = (text) => new Map(text.split('\\n').filter((l) => l.trim() !== '').map((l) => {
  const [dir, ...pairs] = l.trim().split(/\\s+/)
  return [dir, new Map(pairs.map((p) => p.split('=')))]
}))
const claim = lockfileClaim({
  file: 'deps.lock',
  version: 1,
  digest: (text) => new Map([...parse(text)].map(([dir, m]) => [dir, JSON.stringify([...m])])),
  external: (text) => new Map([...parse(text)].map(([dir, m]) => [dir, {
    install: m.get('install') ?? '',
    names: new Map([...m].filter(([n]) => n !== 'install')),
  }])),
})
`

const task = (external?: string[]) => ({
  exec: { command: 'echo ok' },
  inputs: { files: [], ...(external === undefined ? {} : { external }) },
  outputs: { files: [] },
  cache: true,
})

async function project(tasks: Record<string, unknown>): Promise<void> {
  await writeFile(
    path.join(root, 'packages/a/vx.config.mjs'),
    `export default ${JSON.stringify({ tasks })}\n`,
  )
}

const deps = (a: string, top = '. install=r1 z=1') =>
  writeFile(path.join(root, 'deps.lock'), `${top}\npackages/a ${a}\n`)

function vx(...args: string[]): { code: number | null; out: string } {
  const r = Bun.spawnSync({
    cmd: [process.execPath, CLI, ...args],
    cwd: root,
    env: { ...process.env, CI: '', GITHUB_ACTIONS: '', NO_COLOR: '1' },
  })
  return {
    code: r.exitCode,
    out: new TextDecoder().decode(r.stdout) + new TextDecoder().decode(r.stderr),
  }
}

function git(...args: string[]): void {
  Bun.spawnSync({
    cmd: [
      'git',
      '-c',
      'commit.gpgsign=false',
      '-c',
      'user.email=t@vx',
      '-c',
      'user.name=t',
      ...args,
    ],
    cwd: root,
  })
}

/** Each task's cache outcome in one run of `tasks`. */
function outcomes(...tasks: string[]): Record<string, string> {
  const r = vx('run', ...tasks.map((t) => `a#${t}`))
  expect(r.code).toBe(0)
  const last = JSON.parse(vx('last', '--format', 'json').out) as {
    tasks: { task: string; status: string }[]
  }
  return Object.fromEntries(last.tasks.map((t) => [t.task, t.status]))
}

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'vx-external-'))
  await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'ws', private: true }))
  await writeFile(path.join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n')
  git('init', '-q')
  await mkdir(path.join(root, 'packages/a'), { recursive: true })
  await writeFile(
    path.join(root, 'packages/a/package.json'),
    JSON.stringify({ name: 'a', version: '1.0.0' }),
  )
  await Bun.write(
    path.join(root, '.vx/workspace.mjs'),
    localWorkspaceSource(
      [pluginSource('org/claim', '{ fingerprint: claim.fingerprint, key: claim.key }')],
      CLAIM,
    ),
  )
  await deps('install=i1 x=1 y=1')
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

it(
  'a task keys only the names it lists: a bump of another keeps its hit',
  async () => {
    await project({ narrow: task(['x']), none: task([]), all: task() })
    expect(vx('lock').code).toBe(0)
    const tasks = ['narrow', 'none', 'all']
    vx('run', ...tasks.map((t) => `a#${t}`))
    // y moved: only the task keying every name misses.
    await deps('install=i1 x=1 y=2')
    expect(vx('lock').code).toBe(0)
    const afterY = outcomes(...tasks)
    expect(afterY['all']).not.toContain('hit')
    for (const t of ['narrow', 'none']) expect(afterY[t]).toContain('hit')
    // x moved: the task listing it misses; `vx why` names the part.
    await deps('install=i1 x=2 y=2')
    expect(vx('lock').code).toBe(0)
    const afterX = outcomes(...tasks)
    expect(afterX['narrow']).not.toContain('hit')
    expect(afterX['none']).toContain('hit')
    expect(vx('why', 'a#narrow').out).toContain('org/claim/deps:x')
    // A root dependency moved: every task misses, whatever it lists.
    await deps('install=i1 x=2 y=2', '. install=r1 z=2')
    expect(vx('lock').code).toBe(0)
    for (const outcome of Object.values(outcomes(...tasks))) expect(outcome).not.toContain('hit')
    // What every name shares moves every task, `[]` included.
    await deps('install=i2 x=2 y=2', '. install=r1 z=2')
    expect(vx('lock').code).toBe(0)
    for (const outcome of Object.values(outcomes(...tasks))) expect(outcome).not.toContain('hit')
  },
  TIMEOUT,
)

it(
  '--affected selects a task only through a name it lists',
  async () => {
    await project({ narrow: task(['x']), all: task() })
    expect(vx('lock').code).toBe(0)
    git('add', '-A')
    git('commit', '-qm', 'init')
    await deps('install=i1 x=1 y=2')
    expect(vx('lock').code).toBe(0)
    const plan = (...t: string[]) =>
      (
        JSON.parse(vx('run', ...t, '--affected=HEAD', '--dry', '--format', 'json').out) as {
          tasks: { id: string }[]
        }
      ).tasks.map((x) => x.id)
    expect(plan('narrow', 'all')).toEqual(['a#all'])
    // CONTROL: the name it lists moved.
    await deps('install=i1 x=2 y=2')
    expect(vx('lock').code).toBe(0)
    expect(plan('narrow', 'all').sort()).toEqual(['a#all', 'a#narrow'])
    // A root dependency moved: selected whatever it lists.
    git('add', '-A')
    git('commit', '-qm', 'x')
    await deps('install=i1 x=2 y=2', '. install=r1 z=2')
    expect(vx('lock').code).toBe(0)
    expect(plan('narrow', 'all').sort()).toEqual(['a#all', 'a#narrow'])
  },
  TIMEOUT,
)

it(
  'vx lock refuses an entry that names no declared dependency, and a claim that keys no name',
  async () => {
    await project({ t: task(['x', 'nope']) })
    const typo = vx('lock')
    expect(typo.code).not.toBe(0)
    expect(typo.out).toContain('a#t.inputs.external: "nope" does nothing')
    expect(typo.out).toContain('declared: x, y, z')
    // A root dependency may be listed, though it is keyed whatever the list says.
    await project({ t: task(['x', 'z']) })
    expect(vx('lock').code).toBe(0)
    // A `!` taking back nothing an earlier entry selected.
    await project({ t: task(['x', '!y']) })
    expect(vx('lock').out).toContain('"!y" does nothing')
    // A wildcard may match none.
    await project({ t: task(['x', '@types/*']) })
    expect(vx('lock').code).toBe(0)
    // A claimant that keys no single name (Yarn 1) is named, not taken for none.
    await Bun.write(
      path.join(root, '.vx/workspace.mjs'),
      localWorkspaceSource(
        [
          pluginSource(
            'org/claim',
            '{ fingerprint: { ...claim.fingerprint, external: undefined }, key: claim.key }',
          ),
        ],
        CLAIM,
      ),
    )
    const whole = vx('lock')
    expect(whole.code).not.toBe(0)
    expect(whole.out).toContain('org/claim keys no single dependency here')
    // No claimant keys names.
    await Bun.write(path.join(root, '.vx/workspace.mjs'), localWorkspaceSource())
    const none = vx('lock')
    expect(none.code).not.toBe(0)
    expect(none.out).toContain('no plugin keys this project')
  },
  TIMEOUT,
)

it(
  'a project outside every member keys every root dependency, whatever it lists',
  async () => {
    await project({})
    await mkdir(path.join(root, 'tools/b'), { recursive: true })
    await writeFile(
      path.join(root, 'tools/b/vx.config.mjs'),
      `export default ${JSON.stringify({ name: 'b', tasks: { none: task([]) } })}\n`,
    )
    expect(vx('lock').code).toBe(0)
    vx('run', 'b#none')
    await deps('install=i1 x=1 y=1', '. install=r1 z=2')
    expect(vx('lock').code).toBe(0)
    const r = vx('run', 'b#none')
    expect(r.code).toBe(0)
    const last = JSON.parse(vx('last', '--format', 'json').out) as { tasks: { status: string }[] }
    expect(last.tasks[0]!.status).not.toContain('hit')
    // Listing a root one is allowed.
    await writeFile(
      path.join(root, 'tools/b/vx.config.mjs'),
      `export default ${JSON.stringify({ name: 'b', tasks: { none: task(['z']) } })}\n`,
    )
    expect(vx('lock').code).toBe(0)
  },
  TIMEOUT,
)

it(
  "the root project filters the root's dependencies as its own",
  async () => {
    await project({})
    await writeFile(
      path.join(root, 'vx.config.mjs'),
      `export default ${JSON.stringify({ name: 'ws', tasks: { narrow: task(['z']) } })}\n`,
    )
    await deps('install=i1 x=1 y=1', '. install=r1 z=1 w=1')
    expect(vx('lock').code).toBe(0)
    const status = () => {
      expect(vx('run', 'ws#narrow').code).toBe(0)
      const last = JSON.parse(vx('last', '--format', 'json').out) as {
        tasks: { status: string }[]
      }
      return last.tasks[0]!.status
    }
    status()
    // w is not in its list: a hit.
    await deps('install=i1 x=1 y=1', '. install=r1 z=1 w=2')
    expect(vx('lock').code).toBe(0)
    expect(status()).toContain('hit')
    // CONTROL: z is.
    await deps('install=i1 x=1 y=1', '. install=r1 z=2 w=2')
    expect(vx('lock').code).toBe(0)
    expect(status()).not.toContain('hit')
  },
  TIMEOUT,
)
