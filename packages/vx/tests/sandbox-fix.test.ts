import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import type { SandboxViolation } from '../src/exec/index.js'
import {
  keptOnMac,
  nestedWritesHint,
  othersOutputsHint,
  reportableViolations,
  rootFileWriteHint,
  sandboxFix,
  type OutputOwner,
} from '@vzn/vx-sandbox/testing'
import { CREDENTIAL_STORES } from '@vzn/vx-sandbox/testing'
import { homeSpelling, toRealPath } from '../src/sandbox/paths.js'
import { refusedWrites } from '@vzn/vx-sandbox/testing'
import { validateProjectConfig } from '../src/workspace/config-schema.js'

let dir: string
beforeEach(() => {
  dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'vx-fix-')))
  mkdirSync(path.join(dir, 'src'))
  writeFileSync(path.join(dir, 'src', 'i.js'), '')
  writeFileSync(path.join(dir, 'tsconfig.json'), '')
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const v = (
  line: string,
  ignorable: SandboxViolation['ignorable'],
  target: string,
  extra: Partial<SandboxViolation> = {},
): SandboxViolation => ({
  line,
  timestamp: new Date(),
  target,
  ...(target.startsWith('/') ? { path: target } : {}),
  ...(ignorable !== undefined ? { ignorable } : {}),
  ...extra,
})

describe('sandboxFix', () => {
  it('turns each denial into the grant that allows it', () => {
    const at = (p: string) => path.join(dir, p)
    const fix = sandboxFix(
      [
        // Linux openat: the host has the file, so it was a hidden read.
        v('openat(src/i.js) = -1 ENOENT', ['read', 'write'], at('src/i.js')),
        v('openat(tsconfig.json) = -1 ENOENT', ['read', 'write'], at('tsconfig.json')),
        // The host lacks it: a create, granted as its top directory.
        v('openat(dist/a/o.js) = -1 ENOENT', ['read', 'write'], at('dist/a/o.js')),
        v('mkdir(out) = -1 EROFS', ['write'], at('out')),
        v('deny(1) file-write-create', ['write'], at('log.txt')),
        v('deny network-outbound example.com:443 (x)', ['network'], 'example.com:443'),
        v('deny(1) sysctl-read kern.x', ['systemInfo'], 'kern.x'),
        v('deny(1) file-read-data', ['read'], path.join(os.homedir(), '.npmrc')),
        v('deny(1) file-read-data', ['read'], '/etc/hosts'),
        // vx's own note is no denial.
        v('cwd unreadable', ['read'], at('src/i.js'), { hint: true }),
        v('deny(1) mach-lookup x', undefined, 'x'),
      ],
      dir,
      // A member project: a file in the workspace root takes no grant.
      path.dirname(dir),
    )
    expect(fix).toEqual({
      read: ['/etc/hosts', 'src/i.js', 'tsconfig.json'],
      write: ['dist/', 'log.txt', 'out/'],
      network: ['example.com'],
      systemInfo: ['kern.x'],
      withheld: ['~/.npmrc'],
    })
  })

  // A snapshot test's refused `mkdir` and the file it then failed to open
  // under it: the directory's grant covers the file, and the fix named both.
  it('names no grant a directory grant it names already covers', () => {
    const at = (p: string) => path.join(dir, p)
    mkdirSync(at('__tests__'))
    const fix = sandboxFix(
      [
        v('mkdir(__snapshots__) = -1 EROFS', ['write'], at('__tests__/__snapshots__')),
        v('openat(a.snap) = -1 ENOENT', ['read', 'write'], at('__tests__/__snapshots__/a.snap'), {
          opened: 'write',
        }),
        v('openat(a.snapx) = -1 ENOENT', ['read', 'write'], at('__tests__/__snapshotsx'), {
          opened: 'write',
        }),
      ],
      dir,
      dir,
      undefined,
      { files: ['**'] },
    )
    expect(fix?.write).toEqual(['__tests__/__snapshots__/', '__tests__/__snapshotsx'])
  })

  // A resolver stats a hidden linked package's folder, then probes its
  // package.json: the folder's grant covers the file, and the fix
  // named both (honojs/middleware's zod-openapi tests).
  it('names no read under a folder it names already', () => {
    const project = path.join(dir, 'packages', 'b')
    const at = (p: string) => path.join(dir, p)
    mkdirSync(at('packages/a'), { recursive: true })
    writeFileSync(at('packages/a/package.json'), '')
    const fix = sandboxFix(
      [
        v('statx(node_modules/a) = -1 ENOENT', ['read'], at('packages/a')),
        v(
          'access(node_modules/a/package.json) = -1 ENOENT',
          ['read'],
          at('packages/a/package.json'),
        ),
      ],
      project,
      dir,
      undefined,
      { files: ['src/**'] },
    )
    expect(fix).toEqual({ read: ['../a'] })
  })

  // A granted name that a resolver file points at this machine: the fix
  // named the entry the task had already.
  it('names the address a granted host leads to, not the host again', () => {
    const line =
      'deny network-outbound dev.test:443 (resolved to 127.0.0.2:443, an address of this machine)'
    expect(sandboxFix([v(line, ['network'], 'dev.test:443')], dir, dir)).toEqual({
      network: ['127.0.0.2:443'],
    })
  })

  // macOS refuses the link itself; the fix named the target, granted already.
  it('names the link macOS refused', () => {
    const at = (p: string) => path.join(dir, p)
    mkdirSync(at('a/src'), { recursive: true })
    writeFileSync(at('a/src/f'), '')
    symlinkSync('src/f', at('a/lf'))
    const line = `cat(7) deny(1) file-read-metadata ${at('a/lf')}`
    const [seen] = reportableViolations([{ line, timestamp: new Date() }], {
      within: dir,
      config: { allowRead: [], allowWrite: [] },
    })
    expect(sandboxFix([seen!], at('a'), dir)?.read).toEqual(['lf'])
  })

  // A read through a link in a folder the sandbox lacks: the fix keyed the
  // target alone, so the link moved to another file replayed the old bytes.
  it('keys the link a read went through, not only its target', () => {
    const at = (p: string) => path.join(dir, p)
    const project = at('a')
    for (const d of ['a/conf', 'a/lk', 'a/dist', 'b/shared']) mkdirSync(at(d), { recursive: true })
    writeFileSync(at('a/conf/app.json'), '')
    writeFileSync(at('b/shared/s.json'), '')
    writeFileSync(at('b/cfg.json'), '')
    symlinkSync('../conf/app.json', at('a/lk/link.json'))
    symlinkSync('../../b/cfg.json', at('a/lk/out.json'))
    mkdirSync(at('a/lk2'))
    symlinkSync('../../b/shared', at('a/lk2/lnkb'))
    symlinkSync('../conf/app.json', at('a/dist/cfg.json'))
    const through = (opened: string, real: string, via = 'a/lk') =>
      v(`openat(${opened}) = -1 ENOENT`, ['read', 'write'], at(real), {
        via: at(via),
        link: at(`a/${opened}`),
      })
    const fix = sandboxFix(
      [
        through('lk/link.json', 'a/conf/app.json'),
        // A file elsewhere: its link keys in `workspaceFiles`.
        through('lk/out.json', 'b/cfg.json'),
        // A folder elsewhere: keyed whole, the link would reach ignored
        // files and another project's build; the target alone.
        through('lk2/lnkb/s.json', 'b/shared/s.json', 'a/lk2'),
        // The task's own output is no input: `vx lock` refuses it.
        through('dist/cfg.json', 'a/conf/app.json', 'a/dist'),
      ],
      project,
      dir,
      undefined,
      { files: ['src/**'] },
      [],
      { files: ['dist/**'] },
    )
    expect(fix).toEqual({
      // A link to a file itself, laid as one: its folder granted what lies
      // beside it. One to a folder binds as all of it: its folder's grant.
      read: [
        '../b/cfg.json',
        '../b/shared/s.json',
        'conf/app.json',
        'dist/cfg.json',
        'lk/link.json',
        'lk/out.json',
        'lk2',
      ],
    })
  })

  // The proxy refuses a host on `deny.network` whatever `allow.network`
  // says: the fix named `network: ['example.com']`, already allowed.
  it('suggests no network grant for a host the deny list or its own shape refuses', () => {
    const net = (host: string, reason: string) =>
      v(`deny network-outbound ${host}:443 (${reason})`, ['network'], `${host}:443`)
    expect(
      sandboxFix(
        [
          net('example.com', 'host is on the deny list'),
          net('bad host', 'malformed host'),
          net('npmjs.org', 'host is not on the allow list'),
        ],
        dir,
        dir,
      ),
    ).toEqual({ network: ['npmjs.org'] })
  })

  // A loopback host passes only an entry naming its port: the fix named
  // `0.0.0.0` (every port this machine listens on) or `::ffff:7f00:1`,
  // which a lock refuses.
  it('suggests a loopback host as localhost with its port', () => {
    const net = (host: string) =>
      v(
        `deny network-outbound ${host}:4173 (a loopback host is reached only on a port the list names)`,
        ['network'],
        `${host}:4173`,
      )
    expect(sandboxFix([net('0.0.0.0'), net('::ffff:7f00:1'), net('localhost')], dir, dir)).toEqual({
      network: ['localhost:4173'],
    })
  })

  it('grants a write under a read input as the file alone', () => {
    const write = (p: string) => v('deny(1) file-write-create', ['write'], path.join(dir, p))
    const denials = [write('src/gen.js'), write('dist/a.js'), write('lib/x.js')]
    expect(
      sandboxFix(denials, dir, dir, undefined, { files: ['src/**', '!dist/**'] })?.write,
    ).toEqual(['dist/', 'lib/', 'src/gen.js'])
    expect(sandboxFix(denials, dir, dir, undefined, { files: ['./**/*.ts'] })?.write).toEqual([
      'dist/a.js',
      'lib/x.js',
      'src/gen.js',
    ])
  })

  // `.//src/**` split into an empty first segment, so the fix granted all of
  // `src/` for writing: a grant over the task's own inputs.
  it.each([['.//src/**'], ['{./src/**,x}'], ['./{src,x}/**'], ['src//**']])(
    'grants a write under a respelled read input as the file alone: %s',
    (g) => {
      const denial = v('deny(1) file-write-create', ['write'], path.join(dir, 'src/gen.js'))
      expect(sandboxFix([denial], dir, dir, undefined, { files: [g] })?.write).toEqual([
        'src/gen.js',
      ])
    },
  )

  // macOS names no host in a socket's record: `remote:*` pasted as a host
  // was refused by `vx lock`.
  it("names a grant for a socket's record only where one follows from it", () => {
    const at = (line: string, target: string) =>
      sandboxFix([v(`deny(1) ${line} ${target}`, ['network'], target)], dir, dir)
    expect(at('network-outbound', 'remote:*:443')).toBeUndefined()
    expect(at('network-outbound', '/private/var/run/mDNSResponder')).toBeUndefined()
    expect(at('network-outbound', '/tmp/db.sock')).toEqual({ unixSockets: ['/tmp/db.sock'] })
    expect(at('network-outbound', path.join(dir, 'tmp/a.sock'))).toEqual({
      unixSockets: ['tmp/a.sock'],
    })
    expect(at('network-outbound', 'remote:localhost:5432')).toEqual({ network: ['localhost:5432'] })
    expect(at('network-bind', 'local:*:0')).toEqual({ localBinding: true })
    expect(at('network-inbound', 'local:*:80')).toEqual({ localBinding: true })
  })

  it('names a service a task offers without its process id', () => {
    const denial = (op: string, name: string) => v(`deny(1) ${op} ${name}`, ['machLookup'], name)
    expect(
      sandboxFix(
        [denial('mach-register', 'org.x.Server.6672'), denial('mach-lookup', 'com.y.1')],
        dir,
        dir,
      ),
    ).toEqual({ machRegister: ['org.x.Server.*'], machLookup: ['com.y.1'] })
  })

  // `git init` in a granted folder was told to grant that folder again.
  it('grants no write to a file the sandbox keeps, and says so', () => {
    const p = path.join(toRealPath(dir), 'dist/g/.git/hooks/commit-msg.sample')
    const denial = v(`deny(1) file-write-create ${p}`, ['write'], p)
    const kept = (allowWrite: string[]) =>
      keptOnMac([denial], { allowWrite }, dir).map((h) => [h.hint, h.line])
    // CONTROL: with no grant there, the write is one to make.
    expect(kept([])).toEqual([])
    expect(sandboxFix([denial], dir, dir)?.write).toHaveLength(1)
    expect(kept([path.join(toRealPath(dir), 'dist')])).toEqual([
      [true, expect.stringMatching(/dist\/g\/\.git\/hooks\/commit-msg\.sample.*no grant makes/)],
    ])
    expect(sandboxFix([denial], dir, dir)).toBeUndefined()
    // `.git/HEAD` marks a repository; a write grant covers it.
    const head = v('deny(1) file-write-create x', ['write'], path.join(dir, 'dist/.git/HEAD'))
    expect(keptOnMac([head], { allowWrite: [path.join(dir, 'dist')] }, dir)).toEqual([])
  })

  it('grants the folder once a respelled negation takes it back', () => {
    const denial = v('deny(1) file-write-create', ['write'], path.join(dir, 'src/gen.js'))
    const files = ['**/*.ts', '!.//src/**']
    expect(sandboxFix([denial], dir, dir, undefined, { files })?.write).toEqual(['src/'])
  })

  // A read elsewhere in the workspace was granted by its absolute path,
  // which holds on no other machine, and never named for the key: the fix
  // applied as given turned an edit there into a stale hit.
  it('spells a workspace read from the project', () => {
    const project = path.join(dir, 'packages', 'b')
    const at = (p: string) => path.join(dir, p)
    const read = (p: string) => v('deny(1) file-read-data', ['read'], at(p))
    const denials = [
      read('packages/a/src/index.js'),
      read('package.json'),
      read('packages/b/src/x.js'),
      v('deny(1) file-read-data', ['read'], '/etc/hosts'),
      v('deny(1) file-write-create', ['write'], at('packages/a/dist/o.js')),
    ]
    const inputs = { files: ['src/**'], workspaceFiles: ['package.json'] }
    expect(sandboxFix(denials, project, dir, undefined, inputs)).toEqual({
      read: ['../../package.json', '../a/src/index.js', '/etc/hosts', 'src/x.js'],
      // Outside the project the top directory is `..`: the path alone.
      write: ['../a/dist/o.js'],
    })
  })

  // A root task's `inputs.files` stops at a member project, and `vx lock`
  // refuses a glob into one: the read there is named for workspaceFiles.
  it('names a read in a nested project for a grant', () => {
    const at = (p: string) => path.join(dir, p)
    const read = (p: string) => v('deny(1) file-read-data', ['read'], at(p))
    const denials = [read('packages/a/tsconfig.json'), read('tsconfig.json')]
    const inputs = { files: ['src/**'] }
    expect(
      sandboxFix(denials, dir, dir, undefined, inputs, [], undefined, [at('packages/a')]),
    ).toEqual({
      read: ['packages/a/tsconfig.json', 'tsconfig.json'],
    })
  })

  // A root task's `ls packages/a` was told to grant `packages` alone: a
  // grant above a nested project stops at its wall, so it showed nothing
  // there, and the next run said the same.
  it('keeps a read inside a nested project beside a grant above it', () => {
    const at = (p: string) => path.join(dir, p)
    const read = (p: string) => v(`statx(${p}) = -1 ENOENT`, ['read'], at(p))
    const denials = [read('packages'), read('packages/a'), read('packages/a/package.json')]
    expect(
      sandboxFix(denials, dir, dir, undefined, undefined, [], undefined, [at('packages/a')]),
    ).toEqual({ read: ['packages', 'packages/a'] })
    // CONTROL: with no nested project there, the folder covers them.
    expect(sandboxFix(denials, dir, dir)).toEqual({ read: ['packages'] })
  })

  // A test built its fixture projects (astro's sitemap): the fix granted
  // each nested project's folder for writing, and the run refused that grant.
  it('grants no write in a nested project, and says why', () => {
    const at = (p: string) => path.join(dir, p)
    const nested = [at('test/fixtures/a'), at('test/fixtures/b')]
    const denials = [
      v('mkdir(test/fixtures/a/dist) = -1 EROFS', ['write'], at('test/fixtures/a/dist')),
      v('openat(test/fixtures/b/out.txt) = -1 EROFS', ['write'], at('test/fixtures/b/out.txt')),
      v('mkdir(cache) = -1 EROFS', ['write'], at('cache')),
    ]
    const fix = sandboxFix(
      denials,
      dir,
      dir,
      undefined,
      { files: ['src/**'] },
      [],
      undefined,
      nested,
    )
    // CONTROL: the project's own folder is still granted.
    expect(fix).toEqual({ write: ['cache/'] })
    expect(nestedWritesHint(denials, dir, dir, nested)?.line).toBe(
      'vx: the task wrote in projects nested in this one (test/fixtures/a/, test/fixtures/b/), ' +
        'which no pattern and no folder above it grants: name the folder, e.g. ' +
        "`allow: { write: ['test/fixtures/a/dist/'] }`, let a task of that project write there, " +
        'or have the command write in this project or under $TMPDIR.',
    )
    // CONTROL: a file right in the project binds the project, so none is named.
    expect(nestedWritesHint(denials.slice(1), dir, dir, nested)?.line).not.toContain('allow:')
    // Nor a folder with a project below it or another task's outputs, or a pattern's.
    const deeper = [...nested, at('test/fixtures/a/dist/x')]
    expect(nestedWritesHint(denials.slice(0, 1), dir, dir, deeper)?.line).not.toContain('allow:')
    const js: OutputOwner = { id: 'a#js', files: ['test/fixtures/a/dist/js/**'] }
    expect(nestedWritesHint(denials.slice(0, 1), dir, dir, nested, [], [js])?.line).not.toContain(
      'allow:',
    )
    const slug = 'test/fixtures/a/[slug]'
    const route = [v(`mkdir(${slug}) = -1 EROFS`, ['write'], at(slug))]
    expect(nestedWritesHint(route, dir, dir, nested)?.line).not.toContain('allow:')
    // CONTROL: no write there, no note.
    expect(nestedWritesHint(denials.slice(2), dir, dir, nested)).toBeUndefined()
    // The deepest project is named; another task's output has its own note.
    const deep = [at('test/fixtures'), at('test/fixtures/a')]
    expect(nestedWritesHint(denials.slice(0, 1), dir, dir, deep)?.line).toContain(
      '(test/fixtures/a/)',
    )
    const owner: OutputOwner = { id: 'a#build', files: ['test/fixtures/a/dist/**'] }
    expect(nestedWritesHint(denials.slice(0, 1), dir, dir, nested, [], [owner])).toBeUndefined()
    expect(
      nestedWritesHint(denials.slice(0, 1), dir, dir, nested, [at('test/fixtures/a/dist')]),
    ).toBeUndefined()
  })

  // `write: ['.']` and a file's own grant both bind the folder, which holds
  // the nested project: the fix named one, and the next run refused it.
  it.skipIf(process.platform !== 'linux')(
    'a file written beside a nested project gets a pattern, not a grant of the folder',
    () => {
      const at = (p: string) => path.join(dir, p)
      const nested = [at('test/fixture')]
      const beside = [v('openat(x.17.js) = -1 EROFS', ['write'], at('x.17.js'))]
      const apart = [v('openat(lib/x.js) = -1 EROFS', ['write'], at('lib/x.js'))]
      const fix = (denials: SandboxViolation[]) =>
        sandboxFix(denials, dir, path.dirname(dir), undefined, undefined, [], undefined, nested)
      expect(fix(beside)).toBeUndefined()
      expect(nestedWritesHint(beside, dir, path.dirname(dir), nested)?.line).toContain(
        "Grant a pattern, which does not: `allow: { write: ['*.js'] }`.",
      )
      // CONTROL: a folder that holds none is granted as ever.
      expect(fix(apart)).toEqual({ write: ['lib/'] })
      expect(nestedWritesHint(apart, dir, path.dirname(dir), nested)).toBeUndefined()
    },
  )

  // Angular probes `.git` from a root project: the fix named it for
  // `inputs.files`, a path git lists nothing under.
  it('names the repository folder, never a file under it', () => {
    const read = (p: string) => v('deny(1) file-read-data', ['read'], path.join(dir, p))
    const denials = [read('.git'), read('.git/HEAD'), read('tsconfig.json')]
    expect(sandboxFix(denials, dir, dir, undefined, { files: ['src/**'] })).toEqual({
      read: ['.git', 'tsconfig.json'],
    })
  })

  // Next probes the member project's own `.git` and lists the project: the
  // fix named `inputs.files: ['.', '.git']`, two entries `vx lock` refuses.
  it('names the project as . and no nested .git', () => {
    const project = path.join(dir, 'packages/web')
    mkdirSync(path.join(project, 'app'), { recursive: true })
    const read = (p: string) => v('deny(1) file-read-data', ['read'], path.join(project, p))
    const denials = [read('.'), read('.git'), read('.git/HEAD'), read('app/page.tsx')]
    expect(sandboxFix(denials, project, dir, undefined, { files: ['src/**'] })).toEqual({
      read: ['.'],
    })
  })

  // `eslint --cache` in a single-package workspace: the fix named
  // `write: ['.']`, a grant vx refuses (it would bind `.git` writable).
  it.skipIf(process.platform !== 'linux')(
    'names no grant for a file written in the workspace root',
    () => {
      const write = (p: string) =>
        v(`openat(${p}) = a write no grant covers`, ['read', 'write'], path.join(dir, p), {
          opened: 'write',
        })
      const denials = [write('.eslintcache'), write('coverage/lcov.info')]
      expect(sandboxFix(denials, dir, dir, undefined, undefined, [], undefined, [], ['.'])).toEqual(
        {
          write: ['coverage/'],
        },
      )
      expect(rootFileWriteHint(denials, dir, dir)?.line).toBe(
        "vx: no write grant covers a file in the workspace root (.eslintcache): a file's grant " +
          'binds its directory, and the root holds .git. Have the tool write it in a directory ' +
          '(its cache or output option), and grant that directory, or let the task write the ' +
          'root: `sandbox: { allow: { writeRoot: true } }`.',
      )
      // CONTROL: in a member project the file is the project's own.
      const app = path.join(dir, 'packages', 'app')
      const own = [write('packages/app/.eslintcache')]
      expect(sandboxFix(own, app, dir)).toEqual({ write: ['.eslintcache'] })
      expect(rootFileWriteHint(own, app, dir)).toBeUndefined()
    },
  )

  // A Go test's scratch folder in a single-module root (cobra's
  // `test_deadcode`): made, then removed, gone when the note is judged.
  // The removal read as a root file, so the note asked for `writeRoot`
  // beside a fix line granting the folder.
  it.skipIf(process.platform !== 'linux')('calls no folder the task made a root file', () => {
    const at = path.join(dir, 'scratch')
    const denials = [
      v(`mkdirat(${at}) = a write no grant covers`, ['write'], at),
      v(`unlinkat(${at}) = a write no grant covers`, ['write'], at),
    ]
    expect(sandboxFix(denials, dir, dir)).toEqual({ write: ['scratch/'] })
    expect(rootFileWriteHint(denials, dir, dir)).toBeUndefined()
    // CONTROL: a removed root file the task did not make is still named.
    expect(rootFileWriteHint(denials.slice(1), dir, dir)?.line).toContain('(scratch)')
  })

  // A move in home (`mv ~/.profile ~/.profile.bak`) is granted its folder,
  // home itself, which printed as `/home/alice/`: true on her machine alone.
  it('spells home itself as `~/`', () => {
    const at = path.join(os.homedir(), '.profile')
    const fix = sandboxFix(
      [v(`renameat2(${at}) = a link or move no grant covers`, ['write'], at)],
      dir,
      dir,
    )
    expect(fix).toEqual({ write: ['~/'] })
  })

  // `/home` a link (`/var/home`): the paths a run records are real, and
  // every home grant printed absolute, true on one machine alone.
  it('spells home through a linked home as `~/…`', () => {
    const real = path.join(dir, 'real-home')
    mkdirSync(real)
    symlinkSync(real, path.join(dir, 'home'))
    const home = spyOn(os, 'homedir').mockReturnValue(path.join(dir, 'home'))
    try {
      const at = path.join(real, '.toolstate')
      const fix = sandboxFix(
        [v(`openat(${at}) = a write no grant covers`, ['write'], at)],
        path.join(dir, 'src'),
        path.join(dir, 'src'),
      )
      expect(fix).toEqual({ write: ['~/.toolstate'] })
    } finally {
      home.mockRestore()
    }
  })

  // Home is one fact a run learns once: each of 20,000 hidden reads under it
  // resolved home again, 45% of the fix line's 210 ms. A link retargeted
  // mid-run is not seen; another home is.
  it('resolves a linked home once', () => {
    const [a, b] = [path.join(dir, 'home-a'), path.join(dir, 'home-b')]
    mkdirSync(a)
    mkdirSync(b)
    const link = path.join(dir, 'home')
    symlinkSync(a, link)
    const home = spyOn(os, 'homedir').mockReturnValue(link)
    try {
      const first = homeSpelling(path.join(a, 'x'))
      rmSync(link)
      symlinkSync(b, link)
      const again = homeSpelling(path.join(a, 'x'))
      home.mockReturnValue(b)
      expect([first, again, homeSpelling(path.join(b, 'x'))]).toEqual(['~/x', '~/x', '~/x'])
    } finally {
      home.mockRestore()
    }
  })

  // Pairwise, a task that read 20,000 hidden files spent 13 s here after it
  // ended; by each grant's own ancestors it is milliseconds.
  it('folds many grants in linear time', () => {
    const reads = Array.from({ length: 20_000 }, (_, i) => {
      const at = path.join(dir, 'many', `f${i}`)
      return v(`openat(many/f${i}) = -1 ENOENT`, ['read'], at)
    })
    const t = performance.now()
    const fix = sandboxFix(reads, dir, dir)
    expect([fix?.read?.length, performance.now() - t < 5_000]).toEqual([20_000, true])
  })

  // A write a widened grant let land at `~/.npmrc` is recorded real; with
  // home a link, the stores named through it matched nothing.
  it('withholds a credential path under a linked home', () => {
    const real = path.join(dir, 'real-home')
    mkdirSync(real)
    symlinkSync(real, path.join(dir, 'home'))
    const home = spyOn(os, 'homedir').mockReturnValue(path.join(dir, 'home'))
    try {
      const at = path.join(real, '.npmrc')
      const fix = sandboxFix(
        [v(`openat(${at}) = a write no grant covers`, ['write'], at, { landed: true })],
        path.join(dir, 'src'),
        path.join(dir, 'src'),
      )
      expect(fix).toEqual({ withheld: ['~/.npmrc'] })
    } finally {
      home.mockRestore()
    }
  })

  it('never turns a credential path into a grant', () => {
    const home = (p: string) => path.join(os.homedir(), p)
    const read = (p: string) => v('deny(1) file-read-data', ['read'], p)
    const fix = sandboxFix(
      [
        read(home('.ssh/id_ed25519')),
        read(home('.ssh')),
        read(home('.aws/credentials')),
        read(home('.gnupg/pubring.kbx')),
        read(home('.kube/config')),
        read(home('.config/gh/hosts.yml')),
        read(home('.docker/config.json')),
        read(home('.netrc')),
        read(home('.git-credentials')),
        read(home('.pypirc')),
        read(home('.config/gcloud/credentials.db')),
        read(path.join(dir, '.env')),
        // A `.env` is a normal file (M 2026-12-11), as are near misses.
        read(home('.sshrc')),
        read(home('.config/ghx')),
        read(path.join(dir, '.envrc')),
        read(path.join(dir, 'env')),
      ],
      dir,
      dir,
    )
    expect(fix).toEqual({
      read: ['.env', '.envrc', 'env', '~/.config/ghx', '~/.sshrc'],
      withheld: [
        '~/.aws/credentials',
        '~/.config/gcloud/credentials.db',
        '~/.config/gh/hosts.yml',
        '~/.docker/config.json',
        '~/.git-credentials',
        '~/.gnupg/pubring.kbx',
        '~/.kube/config',
        '~/.netrc',
        '~/.pypirc',
        '~/.ssh',
        '~/.ssh/id_ed25519',
      ],
    })
  })

  // A hand copy of the stores here missed the ones the sandbox added later
  // (~/.azure, ~/.vault-token, ~/.pgpass, …): their denials came back as
  // grants an agent would apply.
  it('withholds every store the sandbox denies, and what lies in one', () => {
    const reads = CREDENTIAL_STORES.flatMap((s) => [s, `${s}/x`]).map((s) =>
      v('deny(1) file-read-data', ['read'], path.join(os.homedir(), s)),
    )
    expect(sandboxFix(reads, dir, dir)?.read).toBeUndefined()
  })

  // A task sees $XDG_CONFIG_HOME and $XDG_DATA_HOME, so a CLI reads its
  // login there, not under ~/.config or ~/.local/share.
  it('withholds a store where XDG moved it', () => {
    const saved = { c: process.env['XDG_CONFIG_HOME'], d: process.env['XDG_DATA_HOME'] }
    process.env['XDG_CONFIG_HOME'] = '/xdg/config'
    process.env['XDG_DATA_HOME'] = '/xdg/data'
    try {
      const read = (p: string) => v('deny(1) file-read-data', ['read'], p)
      expect(
        sandboxFix(
          [
            read('/xdg/config/gh/hosts.yml'),
            read('/xdg/data/com.vercel.cli/auth.json'),
            read('/xdg/config/ghx'),
          ],
          dir,
          dir,
        ),
      ).toEqual({
        read: ['/xdg/config/ghx'],
        withheld: ['/xdg/config/gh/hosts.yml', '/xdg/data/com.vercel.cli/auth.json'],
      })
    } finally {
      for (const [k, val] of [
        ['XDG_CONFIG_HOME', saved.c],
        ['XDG_DATA_HOME', saved.d],
      ] as const)
        if (val === undefined) delete process.env[k]
        else process.env[k] = val
    }
  })

  // The stores were listed for each violation: 40,000 refused writes held
  // vx's loop 1.4 s at the task's end, where a DTE worker quiet 6 s is lost.
  it('lists the stores once, however many violations', () => {
    const env = process.env
    let asked = 0
    process.env = new Proxy(env, {
      get(t, k) {
        if (k === 'XDG_CONFIG_HOME') asked++
        return Reflect.get(t, k)
      },
    })
    try {
      const writes = Array.from({ length: 50 }, (_, i) =>
        v('deny(1) file-write-create', ['write'], path.join(dir, 'out', `f${i}`)),
      )
      expect(sandboxFix(writes, dir, dir)?.write).toEqual(['out/'])
    } finally {
      process.env = env
    }
    expect(asked).toBe(1)
  })

  it('is undefined when nothing maps, and masks what it names', () => {
    expect(sandboxFix([v('x', undefined, 'x')], dir, dir)).toBeUndefined()
    const fix = sandboxFix(
      [v('deny(1) file-read-data', ['read'], path.join(dir, 'tok-SECRET'))],
      dir,
      dir,
      (t) => t.replaceAll('SECRET', '***'),
    )
    expect(fix).toEqual({ read: ['tok-***'] })
  })
  it('grants a write under a control character as the directory above it, a grant the config accepts', () => {
    // `write: ['ta\tb/']` was the fix, and the config refuses a write grant
    // holding a control character: applying it failed `vx lock`.
    const at = (p: string) => path.join(dir, p)
    const mk = (p: string) => v(`mkdir(${at(p)}) = a write no grant covers`, ['write'], at(p))
    const fix = sandboxFix([mk('ta\tb'), mk('gen/new\nl'), mk('gen/sub')], dir, dir)
    expect(fix).toEqual({ write: ['.'] })
    const nested = sandboxFix([mk('gen/new\nl')], dir, dir)
    expect(nested).toEqual({ write: ['gen/'] })
    for (const write of [fix!.write!, nested!.write!]) {
      const cfg = { tasks: { t: { exec: { command: 'x', sandbox: { allow: { write } } } } } }
      expect(() => validateProjectConfig(cfg, 'vx.config.ts')).not.toThrow()
    }
    // CONTROL: the same grant spelled with the character is refused.
    const refused = {
      tasks: { t: { exec: { command: 'x', sandbox: { allow: { write: ['ta\tb/'] } } } } },
    }
    expect(() => validateProjectConfig(refused, 'vx.config.ts')).toThrow(/control character/)
  })

  // A link still there at the next run has its own grant lead to its target.
  it('grants a link or node the task makes as its directory, never the path', () => {
    // A member project: a file in the workspace root takes no grant.
    const at = (p: string) => path.join(dir, p)
    const made = (call: string, p: string) =>
      v(`${call}(${at(p)}) = a write no grant covers`, ['write'], at(p))
    expect(
      sandboxFix([made('symlinkat', 'lnk'), made('mknodat', 'ff')], dir, path.dirname(dir)),
    ).toEqual({
      write: ['.'],
    })
    mkdirSync(at('gen'))
    expect(
      sandboxFix([made('symlink', 'gen/lnk'), made('linkat', 'gen/hard')], dir, path.dirname(dir)),
    ).toEqual({
      write: ['gen/'],
    })
    // CONTROL: a file the task opens keeps its own grant.
    expect(sandboxFix([made('openat', 'new.txt')], dir, path.dirname(dir))).toEqual({
      write: ['new.txt'],
    })
  })

  // pytest makes its cache's parent, the cwd, with `exist_ok`: under
  // `sandbox: {}` that mkdir met EEXIST, and the fix granted `write: ['./']`.
  it('grants no write for a mkdir of the cwd or above it', () => {
    const records = [`deny mkdir ${dir}`, `deny mkdir ${path.dirname(dir)}`]
    expect(refusedWrites(records, [], [], [], undefined, dir)).toEqual([])
    // CONTROL: without the cwd, the same records are refused writes.
    expect(refusedWrites(records, []).map((v) => v.path)).toEqual([dir, path.dirname(dir)])
    // CONTROL: a mkdir inside the cwd still is one.
    const inside = refusedWrites([`deny mkdir ${dir}/gen`], [], [], [], undefined, dir)
    expect(inside.map((v) => v.path)).toEqual([`${dir}/gen`])
  })

  // `rm -rf dist; mkdir dist` was granted `['dist', 'dist/']`: the literal
  // is a file vx makes before the run, so vx lock refused the pair.
  it('drops a literal beside its own directory grant', () => {
    const at = (p: string) => path.join(dir, p)
    const w = (call: string, p: string) =>
      v(`${call}(${at(p)}) = a write no grant covers`, ['write'], at(p))
    expect(
      sandboxFix(
        [w('unlinkat', 'dist'), w('mkdir', 'dist'), w('openat', 'dist/a')],
        dir,
        path.dirname(dir),
      ),
    ).toEqual({ write: ['dist/'] })
  })

  // `git status` under a write grant read the project and each directory in
  // it: the fix named `.` and every one of them, which `.` already covers.
  it('names only the project when it reads the project whole', () => {
    const at = (p: string) => path.join(dir, p)
    const r = (p: string) =>
      v(`openat(${at(p)}/) read under a write grant's directory, granted no read`, ['read'], at(p))
    expect(sandboxFix([r(''), r('src')], dir, path.dirname(dir))).toEqual({ read: ['.'] })
  })

  // `echo 1 > a.tmp; mv a.tmp a.txt` was told to grant `read: ['a.txt']`
  // (the move had landed through a widened grant), or `write: ['a.txt']`, a
  // file bound in place that no rename can replace: neither converged.
  it('grants where a move lands as its directory, and never as a read', () => {
    const at = (p: string) => path.join(dir, p)
    const moves = (from: string, to: string) => [
      `deny renameat2 ${at(from)}`,
      `deny renameat2 ${at(to)}`,
    ]
    // Landed through the directory a file grant widened.
    writeFileSync(at('a.txt'), '1')
    const widened = { entries: new Map([[dir, new Set<string>()]]), granted: [at('a.tmp')] }
    const landed = refusedWrites(moves('a.tmp', 'a.txt'), [dir], [], [], widened)
    expect(landed.map((f) => f.ignorable)).toEqual([['write']])
    expect(sandboxFix(landed, dir, path.dirname(dir))).toEqual({ write: ['.'] })
    // Refused outright.
    rmSync(at('a.txt'))
    mkdirSync(at('gen'))
    const refused = refusedWrites(moves('gen/a.tmp', 'gen/a'), [])
    expect(sandboxFix(refused.slice(1), dir, path.dirname(dir))).toEqual({ write: ['gen/'] })
    // `echo 1 > n; ln n n2`: a hard link lands the same way.
    writeFileSync(at('n2'), '1')
    const linked = refusedWrites(
      [`deny linkat ${at('n')}`, `deny linkat ${at('n2')}`],
      [dir],
      [],
      [],
      {
        entries: new Map([[dir, new Set<string>()]]),
        granted: [at('n')],
      },
    )
    expect(sandboxFix(linked, dir, path.dirname(dir))).toEqual({ write: ['.'] })
  })

  it('escapes a path the grant would read as a pattern, and names the directory of one no grant spells', () => {
    // Raw, `pages/[id].tsx` granted the class `pages/i.tsx` and keyed it:
    // applying the fix failed the run again on the same read, forever.
    const at = (p: string) => path.join(dir, p)
    mkdirSync(at('pages'))
    mkdirSync(at('odd'))
    for (const f of ['pages/[id].tsx', 'odd/a*b.txt', 'odd/c\\d.txt']) writeFileSync(at(f), '')
    const read = (p: string) => v(`deny(1) file-read-data ${p}`, ['read'], at(p))
    const fix = sandboxFix(
      [read('pages/[id].tsx'), read('odd/a*b.txt'), read('odd/c\\d.txt')],
      dir,
      dir,
      undefined,
      { files: ['src/**'] },
    )
    expect(fix).toEqual({
      // A literal `*` or a backslash: the sandbox grants no such path alone.
      read: ['odd/', 'pages/\\[id\\].tsx'],
    })
    expect(new Bun.Glob(fix!.read![1]!).match('pages/[id].tsx')).toBe(true)
    expect(new Bun.Glob(fix!.read![1]!).match('pages/i.tsx')).toBe(false)
  })
  it('grants a file the task makes in its project by its name', () => {
    const tgz = 's-alpha-1.1.0.tgz'
    const denied = [
      v(`openat(${tgz}) = a write no grant covers`, ['write'], path.join(dir, tgz)),
      v('mkdir(out) = -1 EROFS', ['write'], path.join(dir, 'out')),
    ]
    for (const reads of [['.'], []])
      expect(
        sandboxFix(denied, dir, path.dirname(dir), undefined, undefined, [], undefined, [], reads),
      ).toEqual({ write: ['out/', tgz] })
  })
  // `next build` with its package.json hidden took the workspace's absolute
  // path for a relative one: it looked up `<project>/tmp/ws/node_modules/…`
  // and each folder above, 55 files no host has, and the fix line granted
  // every one.
  it('grants no read of a path that repeats the workspace root under the project', () => {
    const app = path.join(dir, 'web')
    mkdirSync(app)
    const read = (abs: string) => v(`openat(${abs}) = -1 ENOENT`, ['read'], abs, { opened: 'read' })
    const top = dir.split('/')[1]!
    const doubled = [
      path.join(app, dir.slice(1), 'node_modules/next/dist/package.json'),
      path.join(app, dir.slice(1), 'package.json'),
      path.join(app, top, 'package.json'),
    ].map(read)
    const own = read(path.join(app, 'next.config.ts'))
    expect(sandboxFix([...doubled, own], app, dir)).toEqual({ read: ['next.config.ts'] })
    // CONTROL: alone, a folder of the project named as the root's first is its own.
    expect(sandboxFix([doubled[2]!], app, dir)).toEqual({ read: [`${top}/package.json`] })
  })

  // A write in `node_modules` granted the whole of it: every installed
  // package writable, so a test could rewrite a dependency the next task
  // runs. The grant is the tool's own directory there.
  it('grants a tool its own directory in node_modules, never node_modules whole', () => {
    const write = (p: string) => v(`openat(${p}) = -1 EROFS`, ['write'], path.join(dir, p))
    const fix = (ps: string[], inputs?: { files: string[] }) =>
      sandboxFix(ps.map(write), dir, dir, undefined, inputs)?.write
    expect(fix(['node_modules/.vite/vitest/da39a3ee5e6b4b0d/results.json'])).toEqual([
      'node_modules/.vite/',
    ])
    expect(fix(['node_modules/.cache/storybook/dev-server/a.json'])).toEqual([
      'node_modules/.cache/storybook/',
    ])
    expect(
      fix(['node_modules/.prisma/client/index.js', 'node_modules/.prisma/client/a.d.ts']),
    ).toEqual(['node_modules/.prisma/'])
    // Two tools' directories stay two: their common one is node_modules.
    expect(
      fix(['node_modules/.vite/deps/a.js', 'node_modules/.cache/storybook/b.json'], {
        files: ['src/**'],
      }),
    ).toEqual(['node_modules/.cache/storybook/', 'node_modules/.vite/'])
    expect(fix(['packages/x/node_modules/@scope/pkg/gen.js'])).toEqual([
      'packages/x/node_modules/@scope/pkg/',
    ])
    expect(fix(['node_modules/.package-lock.json'])).toEqual(['node_modules/.package-lock.json'])
    // `mkdir -p` is refused at its first missing directory: no tool named yet.
    const mkdir = v(
      'mkdir(node_modules/.cache) = -1 EROFS',
      ['write'],
      path.join(dir, 'node_modules/.cache'),
    )
    expect(sandboxFix([mkdir], dir, dir)?.write).toEqual(['node_modules/.cache/'])
    // An input that reaches there still takes the file alone.
    expect(fix(['node_modules/.vite/deps/a.js'], { files: ['**/*.js'] })).toEqual([
      'node_modules/.vite/deps/a.js',
    ])
  })

  // graphql-codegen writes its declared output `src/generated/`: the grant
  // was `src/`, every source file writable.
  it('grants a write under a declared output that output’s directory', () => {
    const write = (p: string) => v(`openat(${p}) = -1 EROFS`, ['write'], path.join(dir, p))
    const outputs = { files: ['src/generated/**', 'out.txt'] }
    const fix = (files: string[]) =>
      sandboxFix(
        [write('src/generated/a/graphql.ts'), write('out.txt'), write('dist/x/y.js')],
        dir,
        path.dirname(dir),
        undefined,
        { files },
        [],
        outputs,
      )?.write
    expect(fix(['schema.graphql'])).toEqual(['dist/', 'out.txt', 'src/generated/'])
    expect(fix(['src/**', '!src/generated/**'])).toEqual(['dist/', 'out.txt', 'src/generated/'])
    // CONTROL: the inputs read it, so the task may not write there.
    expect(fix(['src/**'])).toEqual(['dist/', 'out.txt', 'src/generated/a/graphql.ts'])
    // Its first write is often the directory itself (`mkdir -p src/generated`).
    const mkdir = v('mkdir(src/generated) = -1 EROFS', ['write'], path.join(dir, 'src/generated'))
    expect(sandboxFix([mkdir], dir, dir, undefined, undefined, [], outputs)?.write).toEqual([
      'src/generated/',
    ])
  })

  // `{src/generated,docs}/**` read as one prefix-less glob: the grant was
  // `src/`, every source file writable.
  it('grants a write under a declared brace output that output’s directory', () => {
    const write = v('openat(x) = -1 EROFS', ['write'], path.join(dir, 'src/generated/a.ts'))
    for (const files of [['{src/generated,docs}/**'], ['{./src/generated,docs}']])
      expect(
        sandboxFix([write], dir, dir, undefined, { files: ['x'] }, [], { files })?.write,
      ).toEqual(['src/generated/'])
  })

  // create-vite adopted by vx-migrate keys `inputs: { files: ['**'] }`: a
  // glob reaches no git-ignored file, so it keys nothing in an ignored
  // `dist` or `node_modules`. Taken for an input there, every write was
  // granted by name: vite's per-run lock temp failed the next run on the
  // next name, and `dist/assets/` mounted alone failed vite's emptyOutDir
  // (EBUSY on its rmdir).
  it('takes a glob for no input in a directory git ignores', () => {
    const write = (p: string) => v(`openat(${p}) = -1 EROFS`, ['write'], path.join(dir, p))
    const denied = [
      'dist/index.html',
      'dist/assets/index-C1aSjDV5.js',
      'node_modules/.vite/lock/51f492c3b879d12a.json.33.2d6e8f7cd0235.tmp',
    ].map(write)
    const ignored = (d: string) => d === 'dist' || d.startsWith('node_modules')
    const fix = (files: string[], ign?: (d: string) => boolean) =>
      sandboxFix(denied, dir, dir, undefined, { files }, [], { files: ['dist/**'] }, [], [], ign)
        ?.write
    expect(fix(['**'], ignored)).toEqual(['dist/', 'node_modules/.vite/'])
    // CONTROL: git lists what is there (a committed output, a tracked
    // install), so the glob keys it and the file alone is the grant.
    expect(fix(['**'])).toEqual([
      'dist/assets/index-C1aSjDV5.js',
      'dist/index.html',
      'node_modules/.vite/lock/51f492c3b879d12a.json.33.2d6e8f7cd0235.tmp',
    ])
    // CONTROL: an entry whose fixed prefix reaches the ignored directory
    // (at it, above it, through a brace) keys it, as the key reads it.
    expect(fix(['src/**', 'dist/**'], ignored)).toEqual([
      'dist/assets/index-C1aSjDV5.js',
      'dist/index.html',
      'node_modules/.vite/',
    ])
    expect(fix(['{src,dist}/**'], ignored)).toEqual([
      'dist/assets/index-C1aSjDV5.js',
      'dist/index.html',
      'node_modules/.vite/',
    ])
    expect(fix(['node_modules/**'], ignored)).toEqual([
      'dist/',
      'node_modules/.vite/lock/51f492c3b879d12a.json.33.2d6e8f7cd0235.tmp',
    ])
  })

  // Prisma writes the client beside `@prisma/client` in the workspace's
  // install, here bun's store: its declared output's directory is the
  // store whole, the tool's own directory is narrower.
  it('grants a write in the workspace’s node_modules the tool’s directory there', () => {
    const project = path.join(dir, 'packages', 'db')
    const client = 'node_modules/.bun/@prisma+client@6/node_modules/.prisma/client'
    const denied = ['default.js', 'index.d.ts'].map((f) =>
      v('deny(1) file-write-create', ['write'], path.join(dir, client, f)),
    )
    const outputs = {
      files: [],
    }
    expect(
      sandboxFix(denied, project, dir, undefined, { files: ['**'] }, [], outputs)?.write,
    ).toEqual(['../../node_modules/.bun/@prisma+client@6/node_modules/.prisma/'])
    // Elsewhere outside the project, the path alone, as before.
    const other = v('deny(1) file-write-create', ['write'], path.join(dir, 'packages/a/dist/o.js'))
    expect(sandboxFix([other], project, dir, undefined, undefined, [], outputs)?.write).toEqual([
      '../a/dist/o.js',
    ])
  })
})

// create-t3-turbo's `typecheck` (incremental, no emit) writes
// .cache/tsbuildinfo.json, its sibling `build`'s declared output. The fix
// line granted `.cache/`, and with it typecheck rewrote build's output
// behind it, silently.
describe("a write into another task's declared output", () => {
  const at = (p: string) => path.join(dir, p)
  const root = () => path.dirname(dir)
  const owners = () => [
    {
      id: 'db#build',
      files: ['.cache/tsbuildinfo.json', 'dist/**'].map((g) => `${path.basename(dir)}/${g}`),
    },
  ]
  const write = (rel: string, line = 'openat'): SandboxViolation =>
    v(`${line}(${rel}) = a write no grant covers`, ['write'], at(rel))
  const fixOf = (violations: SandboxViolation[], upstream: string[] = []) =>
    sandboxFix(
      violations,
      dir,
      root(),
      undefined,
      undefined,
      upstream,
      undefined,
      [],
      [],
      undefined,
      owners(),
    )
  const note = (violations: SandboxViolation[], upstream: string[] = []) =>
    othersOutputsHint(
      violations,
      dir,
      root(),
      upstream.length === 0 ? owners() : owners().map((o) => ({ ...o, dependency: true })),
      upstream,
    )?.line

  it('gets no grant, and a note naming the owner', () => {
    const wrote = [write('.cache/tsbuildinfo.json'), write('.tsc/x')]
    expect(fixOf(wrote)).toEqual({ write: ['.tsc/'] })
    expect(note(wrote)).toBe(
      "vx: the task wrote another task's declared output: .cache/tsbuildinfo.json (db#build's). " +
        'A task writes only its own outputs: give it its own path for what it writes and declare ' +
        'that in its outputs, or, if it redoes that work, depend on db#build (`dependsOn`) so it ' +
        'runs first. A write grant there is not the fix.',
    )
  })

  it("narrows a folder grant that would reach the owner's file", () => {
    // `.cache/` for the task's own file would cover build's too.
    expect(fixOf([write('.cache/eslintcache'), write('.cache/tsbuildinfo.json')])).toEqual({
      write: ['.cache/eslintcache'],
    })
    expect(fixOf([write('.cache', 'mkdir')])).toBeUndefined()
  })

  it("holds a folder of the owner's output as its", () => {
    expect(fixOf([write('dist', 'mkdir'), write('dist/x')])).toBeUndefined()
    expect(note([write('dist/x')])).toContain('dist/x (db#build')
  })

  it("leaves a dependency's output to its own note, and an unowned path alone", () => {
    expect(note([write('dist/x')], [at('dist')])).toBeUndefined()
    expect(note([write('.tsc/x')])).toBeUndefined()
    // `packages/*/build/**` binds `packages` whole: a write there beside the
    // dependency's outputs is no dependency's.
    expect(fixOf([write('.tsc/x')], [dir])).toEqual({ write: ['.tsc/'] })
  })
})

// A web app's vite build read `packages/ui/dist` through its node_modules
// link, with no edge to ui#build. The fix line named that dist for
// inputs.workspaceFiles, which `vx lock` refuses (another task's output):
// applied as given, the run refused, and the fix named it again forever.
describe("a read of another task's declared output", () => {
  const project = () => path.join(dir, 'apps', 'web')
  const owners = [{ id: 'ui#build', files: ['packages/ui/dist/**'] }]
  const read = (p: string) => v('deny(1) file-read-data', ['read'], path.join(dir, p))
  const inputs = { files: ['src/**'] }
  const fixOf = (violations: SandboxViolation[], upstream: string[] = []) =>
    sandboxFix(
      violations,
      project(),
      dir,
      undefined,
      inputs,
      upstream,
      undefined,
      [],
      [],
      undefined,
      owners,
    )
  const note = (violations: SandboxViolation[], upstream: string[] = []) =>
    othersOutputsHint(
      violations,
      project(),
      dir,
      upstream.length === 0 ? owners : owners.map((o) => ({ ...o, dependency: true })),
      upstream,
      'read',
    )?.line

  it('is no input, and the note names the edge', () => {
    const reads = [read('packages/ui/dist/index.js'), read('packages/ui/package.json')]
    expect(fixOf(reads)).toEqual({
      read: ['../../packages/ui/dist/index.js', '../../packages/ui/package.json'],
    })
    expect(note(reads)).toBe(
      "vx: the task read another task's declared output: ../../packages/ui/dist/index.js " +
        "(ui#build's). If its output depends on them, depend on ui#build (`dependsOn`): that " +
        'edge keys them, and `vx lock` refuses them in inputs without it.',
    )
  })

  it("leaves a dependency's output alone", () => {
    const upstream = [path.join(dir, 'packages/ui/dist')]
    expect(fixOf([read('packages/ui/dist/index.js')], upstream)?.read).toEqual([
      '../../packages/ui/dist/index.js',
    ])
    expect(note([read('packages/ui/dist/index.js')], upstream)).toBeUndefined()
  })

  // Ordered but not read (left out of inputs.tasks), or a file it has not
  // written: no bind, yet `vx lock` keys it in workspaceFiles.
  it('leaves an output in the dependsOn closure to the key', () => {
    const dep = [{ ...owners[0]!, dependency: true }]
    const reads = [read('packages/ui/dist/index.js')]
    const fixWith = (o: OutputOwner[]) =>
      sandboxFix(reads, project(), dir, undefined, inputs, [], undefined, [], [], undefined, o)
    expect(fixWith(dep)).toEqual({ read: ['../../packages/ui/dist/index.js'] })
    expect(othersOutputsHint(reads, project(), dir, dep, [], 'read')).toBeUndefined()
    // One its key folds through a task between: `vx lock` refuses the
    // entry, and the read grant alone is the fix.
    expect(fixWith([{ ...owners[0]!, dependency: true, folded: true }])).toEqual({
      read: ['../../packages/ui/dist/index.js'],
    })
    // A write there is still not this task's.
    const wrote = [v('openat(x) = a write no grant covers', ['write'], reads[0]!.path!)]
    // It runs first already: no edge to add.
    expect(othersOutputsHint(wrote, project(), dir, dep)?.line).toBe(
      'vx: the task wrote the declared output of a task it depends on: ' +
        "../../packages/ui/dist/index.js (ui#build's). ui#build writes them: give this task its " +
        'own path for what it writes and declare that in its outputs, or keep it from redoing ' +
        'that work. A write grant there is not the fix.',
    )
    // Beside another task's: the edge only to that one.
    const both = [...dep, { id: 'api#build', files: ['packages/api/dist/**'] }]
    const two = [
      ...wrote,
      v('openat(y) = a write no grant covers', ['write'], path.join(dir, 'packages/api/dist/a.js')),
    ]
    expect(othersOutputsHint(two, project(), dir, both)?.line).toContain(
      'depend on api#build (`dependsOn`) so it runs first (it depends on ui#build already).',
    )
  })
})

// create-t3-turbo's `build` (tsc, outputs `.cache/tsbuildinfo.json` and
// `dist/**`) reads its old tsbuildinfo, then writes it. The fix keyed the
// task's own output as an input, which vx never keys, and granted a read
// its write grant already gives.
describe("a read of the task's own declared output", () => {
  it('is no input, and no read beside its write grant', () => {
    const at = (p: string) => path.join(dir, p)
    // Its other files (`.eslintcache`) keep the folder on the host.
    mkdirSync(at('.cache'))
    writeFileSync(at('.cache/.eslintcache'), '')
    const line = (call: string, p: string, says: string) =>
      `${call}(${at(p)}) = ${says}  [${at(p)}]`
    const fix = sandboxFix(
      [
        // Opened to read (its flags): tsc reads its old build info first.
        v(
          line('openat', '.cache/tsbuildinfo.json', '-1 ENOENT'),
          ['read', 'write'],
          at('.cache/tsbuildinfo.json'),
          { opened: 'read' },
        ),
        v(
          line('openat', '.cache/tsbuildinfo.json', 'a write no grant covers'),
          ['write'],
          at('.cache/tsbuildinfo.json'),
        ),
        v(line('mkdir', '.cache', 'a write no grant covers'), ['write'], at('.cache')),
      ],
      dir,
      path.dirname(dir),
      undefined,
      { files: ['src/**', 'tsconfig.json'] },
      [],
      { files: ['.cache/tsbuildinfo.json', 'dist/**'] },
      [],
      ['tsconfig.json'],
    )
    expect(fix).toEqual({ write: ['.cache/'] })
  })

  // `vite build` checks `dist` to empty it, then makes it. The clean leaves
  // the empty folder on the host, the sandbox shows none: the fix keyed
  // `dist`, which `vx lock` refuses as the task's own output.
  it("is no input when it is an output glob's folder, emptied by the clean", () => {
    const at = (p: string) => path.join(dir, p)
    mkdirSync(at('dist'))
    const fix = sandboxFix(
      [
        v(`access(${at('dist')}) = -1 ENOENT  [${at('dist')}]`, ['read', 'write'], at('dist')),
        v(`mkdir(${at('dist')}) = a write no grant covers  [${at('dist')}]`, ['write'], at('dist')),
      ],
      dir,
      path.dirname(dir),
      undefined,
      { files: ['src/**'] },
      [],
      { files: ['dist/**'] },
    )
    expect(fix).toEqual({ write: ['dist/'] })
  })

  it('is still named when it is there at the end: a committed file the clean spares', () => {
    const at = (p: string) => path.join(dir, p)
    mkdirSync(at('lib'))
    writeFileSync(at('lib/types.d.ts'), '')
    const read = v(
      `openat(${at('lib/types.d.ts')}) = -1 ENOENT`,
      ['read', 'write'],
      at('lib/types.d.ts'),
      {
        opened: 'read',
      },
    )
    const fix = sandboxFix([read], dir, path.dirname(dir), undefined, { files: ['src/**'] }, [], {
      files: ['lib/**'],
    })
    expect(fix).toEqual({ read: ['lib/types.d.ts'] })
  })
})
