// `vx init`: its flags, the hand-off of a repo with a package.json to
// @vzn/vx-migrate, and `--plugin`. The repo with none is
// init-no-manifest.test.ts; package.json scripts, Turbo and Nx are mapped,
// and tested, in packages/vx-migrate.

import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'bun:test'
import { initVersion, migrateCommand, parseInitArgs } from '../src/cli/init.js'
import { PLUGIN_TEMPLATES } from '../src/cli/plugin-templates.js'
import { definePlugin } from '../src/index.js'
import { noticed } from './helpers/notice.js'
import { vx } from './helpers/vx.js'

const TIMEOUT = 30_000

const CORE_PKG = path.resolve(import.meta.dir, '..')

async function makeRoot(prefix: string): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix))
  await writeFile(path.join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n')
  await writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({ name: 'fixture-root', private: true }),
  )
  // The scaffolded `.vx/workspace.ts` imports `@vzn/vx`, and a tmp dir has
  // no node_modules. This used to resolve through a machine-global
  // `bun link`, so the suite passed or failed on invisible state outside
  // the repo — a `bun install` that drops the link turns every fixture
  // here into `Unexpected while resolving package '@vzn/vx'`. Link it
  // per fixture instead: the test now carries what it needs.
  await mkdir(path.join(root, 'node_modules', '@vzn'), { recursive: true })
  await symlink(CORE_PKG, path.join(root, 'node_modules', '@vzn', 'vx'), 'dir')
  return root
}

async function addPackage(
  root: string,
  name: string,
  scripts: Record<string, string>,
  deps?: Record<string, string>,
): Promise<string> {
  const dir = path.join(root, 'packages', name)
  await mkdir(dir, { recursive: true })
  await writeFile(
    path.join(dir, 'package.json'),
    JSON.stringify({ name, scripts, ...(deps ? { dependencies: deps } : {}) }),
  )
  return dir
}

describe('parseInitArgs', () => {
  it('defaults', () => {
    expect(parseInitArgs([])).toEqual({ dry: false, force: false, mjs: false })
  })
  it('--mjs', () => {
    expect(parseInitArgs(['--mjs']).mjs).toBe(true)
    expect(parseInitArgs([]).mjs).toBe(false)
  })
  it('--dry and --force', () => {
    expect(parseInitArgs(['--dry', '--force'])).toEqual({ dry: true, force: true, mjs: false })
  })
  it('unknown flag errors', () => {
    expect(parseInitArgs(['--nope']).error).toContain('--nope')
  })
  it('positionals error', () => {
    expect(parseInitArgs(['turbo']).error).toContain('turbo')
  })
  it('--native and --keep: one answer, never with --plugin', () => {
    expect([
      parseInitArgs(['--native']).mode,
      parseInitArgs(['--keep']).mode,
      parseInitArgs(['--keep', '--native']).error,
      parseInitArgs(['--keep', '--plugin', 'cache']).error,
    ]).toEqual([
      'native',
      'keep',
      '--native and --keep are two answers to one question; pass one (see `vx init --help`)',
      '--keep does not combine with --plugin (see `vx init --help`)',
    ])
  })

  it('a second --plugin is refused, not dropped', () => {
    // `--plugin executor --plugin cache` wrote the cache plugin alone.
    expect([
      parseInitArgs(['--plugin', 'executor', '--plugin=cache']).error,
      parseInitArgs(['--plugin', 'cache', '--plugin', 'cache']).plugin,
    ]).toEqual([
      '--plugin takes one hook; run vx init --plugin once per hook (see `vx init --help`)',
      'cache',
    ])
  })

  // One argv shape per refusal, each named for the branch it takes. The two
  // rows above use `toContain` on the argument itself, which every branch
  // satisfies — `--dryrun` reads as `--dry` under a prefix match, and a
  // SHORT flag falls to the positional message under a `--` test, both
  // without changing what the error mentions. What separates them is WHICH
  // refusal, so that is what is asserted.
  it.each([
    [[], undefined, { dry: false, force: false, mjs: false }],
    [['--dry'], undefined, { dry: true, force: false, mjs: false }],
    // A near-miss of a known flag is an unknown flag, not a prefix of one.
    [['--dryrun'], 'unknown flag: --dryrun', undefined],
    [['--dry-run'], 'unknown flag: --dry-run', undefined],
    [['--forced'], 'unknown flag: --forced', undefined],
    [['--mjsx'], 'unknown flag: --mjsx', undefined],
    // A single dash is still a flag: it gets the flag message and the
    // pointer, not the positional one.
    [['-d'], 'unknown flag: -d', undefined],
    [['-'], 'unknown flag: -', undefined],
    // Only a bare word is a positional; it gets the pointer too, as
    // `vx lock` and `vx upgrade` give it.
    [['turbo.json'], 'unexpected argument: turbo.json', undefined],
  ])('%p', (argv, error, parsed) => {
    const out = parseInitArgs(argv as string[])
    if (error === undefined) {
      expect(out.error).toBeUndefined()
      expect(out).toEqual(parsed as never)
    } else {
      expect(out.error).toBeDefined()
      expect(out.error!.startsWith(error as string)).toBe(true)
      expect(out.error!.endsWith(' (see `vx init --help`)')).toBe(true)
    }
  })
})

describe('vx init hands a repo with a package.json to @vzn/vx-migrate', () => {
  it('a refused flag exits 1, on stderr, writing nothing', async () => {
    // `cli run() > a bad argument to init points at its help` reads the
    // MESSAGE. The exit code and the stream are the rest of the contract and
    // were held by neither: a refusal that exits 0 is a script that carries
    // on, and one on stdout is a refusal piped into whatever reads the
    // scaffold.
    const root = await makeRoot('vx-init-bogus-')
    try {
      await addPackage(root, 'app', { build: 'tsc' })
      const r = await vx(root, ['init', '--bogus'])
      expect(r.code).toBe(1)
      expect(r.err).toContain('unknown flag: --bogus')
      expect(r.out).toBe('')
      expect(existsSync(path.join(root, '.vx/workspace.ts'))).toBe(false)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('without --keep it runs the latest vx-migrate, never an installed one, but in a source checkout', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'vx-init-migrate-'))
    try {
      const sub = path.join(root, 'packages', 'a')
      const has =
        (...names: string[]) =>
        (bin: string) =>
          names.includes(bin) ? `/b/${bin}` : null
      const before = migrateCommand([sub, root], ['--dry'], 'latest', '0.0.0', has('npx'))
      const bin = path.join(root, 'node_modules', '@vzn', 'vx-migrate', 'src', 'bin.ts')
      await mkdir(path.dirname(bin), { recursive: true })
      await writeFile(bin, '')
      // 2026-10-16: an installed 0.0.637 ran under vx 0.0.639 and pinned
      // core back to 0.0.637. "vx init should always install latest and upgrade all".
      expect([
        before,
        migrateCommand([sub, root], [], 'latest', '0.0.0'),
        migrateCommand([sub, root], ['--force'], '0.0.640', '0.0.639', has('pnpm', 'bun', 'npx')),
        migrateCommand([sub, root], ['--force'], '0.0.640', '0.0.639', has('pnpm', 'bun')),
        migrateCommand([sub, root], ['--force'], '0.0.640', '0.0.639', has('pnpm')),
      ]).toEqual([
        ['/b/npx', '--yes', '--force', '--loglevel=error', '@vzn/vx-migrate@latest', '--dry'],
        // Found from a directory below the one that has it.
        [process.execPath, '--no-install', bin],
        ['/b/npx', '--yes', '--force', '--loglevel=error', '@vzn/vx-migrate@0.0.640', '--force'],
        ['/b/bun', 'x', '--silent', '@vzn/vx-migrate@0.0.640', '--force'],
        ['/b/pnpm', '--silent', 'dlx', '@vzn/vx-migrate@0.0.640', '--force'],
      ])
      // The compiled vx has no Bun command line to fall back on.
      expect(() => migrateCommand([root], [], '0.0.640', '0.0.639', has())).toThrow(
        'vx init: none of npx, bun, pnpm is on PATH to run @vzn/vx-migrate@0.0.640',
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('vx run with no vx config', () => {
  it('a run in a workspace with no vx config at all names `vx init`', async () => {
    const root = await makeRoot('vx-init-first-run-')
    await addPackage(root, 'w', { build: 'echo hi' })
    await Bun.write(path.join(root, '.vx/workspace.mjs'), 'export default {}\n')
    Bun.spawnSync({ cmd: ['git', 'init', '-q'], cwd: root })
    try {
      const r = await vx(root, ['run', 'build', '--all'])
      expect(r.code).not.toBe(0)
      expect(`${r.out}${r.err}`).toContain(
        'The lock holds no project — write a vx.config (`vx init`), then run `vx lock`',
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  // A run reads only the lock: with configs on disk and none locked, "no
  // directory holds a vx.config" was false, and sent the user to `vx init`.
  it('a lock that holds no project, beside a vx.config, does not deny the config', async () => {
    const root = await makeRoot('vx-init-empty-lock-')
    await addPackage(root, 'w', { build: 'echo hi' })
    await Bun.write(
      path.join(root, 'packages/w/vx.config.mjs'),
      "export default { tasks: { build: { command: 'echo hi' } } }\n",
    )
    await Bun.write(path.join(root, '.vx/workspace.mjs'), 'export default {}\n')
    await Bun.write(path.join(root, '.vx/projects.lock'), '{"version":6,"projects":{}}\n')
    Bun.spawnSync({ cmd: ['git', 'init', '-q'], cwd: root })
    const bin = path.resolve(import.meta.dir, '..', 'src', 'bin.ts')
    const said = (args: string[]): string => {
      const r = Bun.spawnSync([process.execPath, bin, ...args], { cwd: root })
      return `${r.stdout.toString()}${r.stderr.toString()}`
    }
    try {
      for (const out of [said(['run', 'build', '--all']), said(['show'])]) {
        expect(out).not.toContain('o directory holds a vx.config')
        expect(out).toContain('run `vx lock`')
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('vx init --plugin <hook>', () => {
  it(
    "writes the hook's plugin and its test, refuses to overwrite, and names the hooks",
    async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), 'vx-init-plugin-'))
      try {
        await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'ws' }))
        const ok = await vx(root, ['init', '--plugin', 'key'])
        expect([ok.code, ok.err]).toEqual([0, ''])
        expect(ok.out.split('\n')[0]).toBe('wrote plugins/key.ts and plugins/key.test.ts')
        expect(await Bun.file(path.join(root, 'plugins', 'key.ts')).text()).toBe(
          PLUGIN_TEMPLATES['key']!.plugin,
        )
        expect(await Bun.file(path.join(root, 'plugins', 'key.test.ts')).text()).toBe(
          PLUGIN_TEMPLATES['key']!.test,
        )
        const again = await vx(root, ['init', '--plugin', 'key'])
        expect([again.code, again.err]).toEqual([
          1,
          noticed('vx init: plugins/key.ts exists. --force overwrites it\n'),
        ])
        const bad = await vx(root, ['init', '--plugin', 'nope'])
        expect([bad.code, bad.err]).toEqual([
          1,
          noticed(
            `vx init: --plugin must be one of ${Object.keys(PLUGIN_TEMPLATES).join(', ')} (got nope) (see \`vx init --help\`)\n`,
          ),
        ])
        const empty = await vx(root, ['init', '--plugin='])
        expect([empty.code, empty.err]).toEqual([
          1,
          noticed(
            `vx init: --plugin requires a value: one of ${Object.keys(PLUGIN_TEMPLATES).join(', ')} (see \`vx init --help\`)\n`,
          ),
        ])
        // "Seam" is vx's own word for its design; users write hooks.
        const help = await vx(root, ['init', '--help'])
        expect([help.out.includes('--plugin <hook>'), /seam/i.test(help.out)]).toEqual([
          true,
          false,
        ])
        // --dry writes nothing.
        const dry = await vx(root, ['init', '--plugin=graph', '--dry'])
        expect(dry.code).toBe(0)
        expect(existsSync(path.join(root, 'plugins', 'graph.ts'))).toBe(false)
        expect(existsSync(path.join(root, 'plugins', 'key.ts'))).toBe(true)
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )

  // Run below the workspace root, it wrote there but named the files from
  // the root: `bun test plugins/executor.test.ts` matched nothing.
  it(
    'names the files from the directory it ran in',
    async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), 'vx-init-plugin-below-'))
      try {
        await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'ws' }))
        await mkdir(path.join(root, '.vx'))
        await writeFile(path.join(root, '.vx', 'workspace.ts'), 'export default {}\n')
        await mkdir(path.join(root, 'sub'))
        const r = await vx(path.join(root, 'sub'), ['init', '--plugin', 'executor'])
        expect([r.code, r.err, r.out.split('\n')]).toEqual([
          0,
          '',
          [
            'wrote ../plugins/executor.ts and ../plugins/executor.test.ts',
            "Declare it in ../.vx/workspace.ts: import { shellExecutor } from '../plugins/executor.ts', then plugins: [shellExecutor(…)]",
            'Test it: bun test ../plugins/executor.test.ts (needs @vzn/vx installed)',
            '',
          ],
        ])
        expect(existsSync(path.join(root, 'plugins', 'executor.ts'))).toBe(true)
        const again = await vx(path.join(root, 'sub'), ['init', '--plugin', 'executor'])
        expect([again.code, again.err]).toEqual([
          1,
          noticed('vx init: ../plugins/executor.ts exists. --force overwrites it\n'),
        ])
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )

  it(
    'never writes through a symlink, dangling or not',
    async () => {
      // Bun.write followed the link: a dangling one passed the exists
      // check and vx created its target outside the workspace, and
      // --force overwrote a live one's target.
      const root = await mkdtemp(path.join(os.tmpdir(), 'vx-init-plugin-link-'))
      try {
        await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'ws' }))
        await mkdir(path.join(root, 'plugins'))
        const target = path.join(root, 'outside.txt')
        const link = path.join(root, 'plugins', 'executor.ts')
        await symlink(target, link)
        const dangling = await vx(root, ['init', '--plugin', 'executor'])
        expect([dangling.code, dangling.err, existsSync(target)]).toEqual([
          1,
          noticed('vx init: plugins/executor.ts exists. --force overwrites it\n'),
          false,
        ])
        await writeFile(target, 'precious\n')
        const forced = await vx(root, ['init', '--plugin', 'executor', '--force'])
        expect([forced.code, forced.err, await Bun.file(target).text()]).toEqual([
          1,
          noticed(
            `vx init: refusing to write ${link}: it is a symlink to ${target}; remove the link and run again\n`,
          ),
          'precious\n',
        ])
        // Refused before any write: the test file beside it is not written either.
        expect(existsSync(path.join(root, 'plugins', 'executor.test.ts'))).toBe(false)
        // CONTROL: a plain file is overwritten under --force.
        await rm(link)
        await writeFile(link, 'old\n')
        expect((await vx(root, ['init', '--plugin', 'executor', '--force'])).code).toBe(0)
        expect(await Bun.file(link).text()).toBe(PLUGIN_TEMPLATES['executor']!.plugin)
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )

  it(
    'a plugin scaffolded under a root package.json with no name loads',
    async () => {
      // A monorepo root often has no name. The plugin took the root's
      // package as its own and `definePlugin` refused it: the scaffold's
      // own "Declare it" step failed the next verb.
      const root = await mkdtemp(path.join(os.tmpdir(), 'vx-init-plugin-noname-'))
      try {
        await writeFile(path.join(root, 'package.json'), JSON.stringify({ private: true }))
        const ok = await vx(root, ['init', '--plugin', 'key'])
        expect([ok.code, ok.err]).toEqual([0, ''])
        expect(ok.out.split('\n')[0]).toBe(
          'wrote plugins/package.json and plugins/key.ts and plugins/key.test.ts',
        )
        // What the scaffolded module's `definePlugin(import.meta, …)` reads.
        expect(definePlugin({ dir: path.join(root, 'plugins') }, { setup() {} }).name).toBe(
          'workspace-plugins',
        )
        // CONTROL: a named root keeps its name for the plugin and gets no manifest.
        await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'ws' }))
        await rm(path.join(root, 'plugins'), { recursive: true })
        expect((await vx(root, ['init', '--plugin', 'key'])).code).toBe(0)
        expect(existsSync(path.join(root, 'plugins', 'package.json'))).toBe(false)
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )

  it(
    'names the workspace file that exists and refuses --mjs (X-28)',
    async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), 'vx-init-plugin-mjs-'))
      try {
        await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'ws' }))
        await Bun.write(path.join(root, '.vx/workspace.mjs'), 'export default {}\n')
        const mjs = await vx(root, ['init', '--plugin', 'cache', '--mjs', '--dry'])
        expect([mjs.code, mjs.out, mjs.err]).toEqual([
          1,
          '',
          noticed(
            'vx init: --mjs does not combine with --plugin: the plugin templates are TypeScript (see `vx init --help`)\n',
          ),
        ])
        const ok = await vx(root, ['init', '--plugin', 'cache', '--dry'])
        expect([ok.code, ok.err]).toEqual([0, ''])
        expect(ok.out.split('\n')[1]).toStartWith('Declare it in .vx/workspace.mjs: import {')
        // CONTROL: with no workspace file, the one a run would read first.
        await rm(path.join(root, '.vx/workspace.mjs'))
        const none = await vx(root, ['init', '--plugin', 'cache', '--dry'])
        expect(none.out.split('\n')[1]).toStartWith('Declare it in .vx/workspace.ts: import {')
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )

  it(
    'a project plugin says to run vx lock: a run reads the tasks it adds from the lock',
    async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), 'vx-init-plugin-lock-'))
      try {
        await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'ws' }))
        const project = await vx(root, ['init', '--plugin', 'project', '--dry'])
        expect(project.out.split('\n')[1]).toEndWith(
          ', then plugins: [scriptTasks(…)], then run vx lock: a run reads the tasks it adds from the lock',
        )
        // CONTROL: a hook every run calls needs no lock.
        const key = await vx(root, ['init', '--plugin', 'key', '--dry'])
        expect(key.out.split('\n')[1]).toEndWith(', then plugins: [envKey(…)]')
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )
})

// A vx ahead of the registry's latest (a tarball, a dist-tag not yet moved)
// pinned the older release, which could not read the lock init had written.
it('installs the registry latest, never one older than the running vx', () => {
  expect([
    initVersion('0.0.659', '0.0.660'),
    initVersion('0.0.661', '0.0.660'),
    initVersion('0.0.660', '0.0.660'),
  ]).toEqual(['0.0.660', '0.0.661', '0.0.660'])
})
