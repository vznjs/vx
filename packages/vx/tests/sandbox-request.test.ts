// The filesystem groundwork a bind needs, and what vx leaves behind. bwrap
// cannot bind a path that does not exist, so a write grant is pre-created:
// a literal as an empty file, a glob's prefix or a `dir/` as a directory.
// The file placeholder is vx's until the task writes it — a task that
// meant a directory met "File exists" from its own mkdir and the empty
// file survived every later clean (2026-09-16), so the sweep takes back
// what the task never wrote, and the failure names the `dir/` spelling.

import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import type { TaskNode } from '../src/graph/index.js'
import { relPosix } from '../src/util/index.js'
import {
  dependencyReads,
  helpersUnderWrites,
  placeholderSweeper,
  reachedWithheld,
  sandboxRequestFor,
  sandboxRunUnion,
  sweepPlaceholders,
  untouchedPlaceholderLine,
  withheldLinkLine,
} from '@vzn/vx-sandbox/testing'
import type { ExecConfig } from '../src/config.js'
import { storesUnder } from './helpers/stores.js'

let root: string
let dir: string

beforeEach(async () => {
  // CANONICAL, deliberately: macOS's temp dir is `/var/folders/...`, a
  // symlink to `/private/var/...`; the rows about a symlinked root build
  // their own link.
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'vx-sandbox-request-')))
  dir = path.join(root, 'proj')
  await mkdir(dir, { recursive: true })
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

function node(): TaskNode {
  return {
    id: 'proj#build',
    projectName: 'proj',
    projectDir: dir,
    taskName: 'build',
    config: { exec: { command: 'true' } },
    deps: [],
    requested: true,
  }
}

const requestFor = (write: string[]) =>
  sandboxRequestFor(node(), { allow: { write } }, root, undefined)

const kind = async (p: string): Promise<'file' | 'dir' | 'none'> => {
  const st = await stat(p).catch(() => undefined)
  return st === undefined ? 'none' : st.isDirectory() ? 'dir' : 'file'
}

// SRT reads a path holding `[` or `]` as a pattern. On Linux it mounts no
// such write path: under a directory named so, no grant of the project
// could be mounted, and its tasks failed on denials that named no cause
// (or, before B-57, ran with the workspace unwalled). Seatbelt compiles it
// as a character class, so the workspace wall there matched nothing.
describe('a project under a bracketed directory', () => {
  it.skipIf(process.platform === 'linux')(
    'is refused on macOS with the directory named, before anything is created',
    async () => {
      dir = path.join(root, 'packages', '[old]', 'proj')
      await mkdir(dir, { recursive: true })
      const err = await requestFor(['dist/']).then(
        () => undefined,
        (e: unknown) => (e as Error).message,
      )
      expect([err, await kind(path.join(dir, 'dist'))]).toEqual([
        `exec.sandbox: ${dir} holds [, ], * or ?, which the macOS sandbox reads as a ` +
          `pattern, not a name — rename the directory, or run the task without exec.sandbox`,
        'none',
      ])
      // CONTROL: the same request a directory over, with no bracket, resolves.
      dir = path.join(root, 'packages', 'old', 'proj')
      await mkdir(dir, { recursive: true })
      expect((await requestFor(['dist/'])).sandbox.config.allowWrite).toEqual([
        path.join(dir, 'dist'),
      ])
    },
  )
  // Linux mounts every path by name: the project's own wildcards are read
  // past (`nameDir`), and SRT is handed each such path literal.
  it.skipIf(process.platform !== 'linux')(
    'resolves on Linux, its grant at its own path',
    async () => {
      dir = path.join(root, 'packages', '[old]', 'proj')
      await mkdir(dir, { recursive: true })
      expect((await requestFor(['dist/'])).sandbox.config.allowWrite).toEqual([
        path.join(dir, 'dist'),
      ])
    },
  )
})

// The runtime reports a refused touch as one line per record, so a path
// holding a line break reached vx split: an undeclared write to the
// project's own file was judged as outside the project, and the hint said
// to write under $TMPDIR. A space, a quote or unicode reported right.
describe('a project under a directory holding a line break', () => {
  it('is refused with the directory named, before anything is created', async () => {
    for (const name of ['a\nb', 'a\rb']) {
      dir = path.join(root, 'packages', name, 'proj')
      await mkdir(dir, { recursive: true })
      const err = await requestFor(['dist/']).then(
        () => undefined,
        (e: unknown) => (e as Error).message,
      )
      expect([err, await kind(path.join(dir, 'dist'))]).toEqual([
        `exec.sandbox: ${dir} holds a line break, which the sandbox runtime's reports cannot ` +
          `carry, so a refused touch is misreported — rename the directory, or run the task without exec.sandbox`,
        'none',
      ])
    }
  })
})

// The Linux sandbox mounts a fresh /dev after every bind and skips any
// grant there, so a project under /dev/shm was gone from the task's view:
// bwrap failed to remount it, vx called that a mount race, ran the task
// again, and it failed the same way.
describe.skipIf(process.platform !== 'linux' || !existsSync('/dev/shm'))(
  'a project under /dev',
  () => {
    let shm = ''
    afterEach(async () => {
      if (shm !== '') await rm(shm, { recursive: true, force: true })
    })

    it('is refused with the directory named, before anything is created', async () => {
      shm = await mkdtemp('/dev/shm/vx-sandbox-request-')
      dir = path.join(shm, 'proj')
      await mkdir(dir, { recursive: true })
      const err = await sandboxRequestFor(
        node(),
        { allow: { write: ['dist/'] } },
        shm,
        undefined,
      ).then(
        () => undefined,
        (e: unknown) => (e as Error).message,
      )
      expect([err, await kind(path.join(dir, 'dist'))]).toEqual([
        `exec.sandbox: ${dir} is under /dev, which the Linux sandbox replaces with its own, so ` +
          `it mounts none of the project — move the workspace out of /dev, or run the task without exec.sandbox`,
        'none',
      ])
    })
    // Its proxy bridges' sockets sit in the temp dir: with TMPDIR on /dev/shm
    // a sandboxed task waited 10 s for them, then ran with its network refused.
    it('refuses a temp directory under /dev, before anything is created', async () => {
      shm = await mkdtemp('/dev/shm/vx-sandbox-tmp-')
      dir = path.join(root, 'proj')
      await mkdir(dir, { recursive: true })
      const was = process.env['TMPDIR']
      process.env['TMPDIR'] = shm
      let err: string | undefined
      try {
        err = await requestFor(['dist/']).then(
          () => undefined,
          (e: unknown) => (e as Error).message,
        )
      } finally {
        if (was === undefined) delete process.env['TMPDIR']
        else process.env['TMPDIR'] = was
      }
      expect([err, await kind(path.join(dir, 'dist'))]).toEqual([
        `exec.sandbox: the temp directory ${shm} is under /dev, which the Linux sandbox ` +
          `replaces with its own, so the task cannot reach vx's sockets there — point TMPDIR ` +
          `outside /dev, or run the task without exec.sandbox`,
        'none',
      ])
      // CONTROL: the same request with the temp dir back resolves.
      expect((await requestFor(['dist/'])).sandbox.config.allowWrite).toEqual([
        path.join(dir, 'dist'),
      ])
    })
  },
)

// A grant's brace is alternation, as a task glob's is: `read: ['c{a,b}']`
// named the literal `c{a,b}`, which no project holds, and granted nothing
// with no word; `c\{a,b\}` was dropped for its backslash.
describe('a brace in a grant', () => {
  it('names each alternative; an escaped brace names the braced path', async () => {
    const r = await sandboxRequestFor(
      node(),
      { allow: { read: ['c{a,b}', 'd\\{a\\,b\\}', 'e{1..2}.txt'], write: ['g/{x,y}.txt'] } },
      root,
      undefined,
    )
    expect([
      r.sandbox.config.allowRead.map((p) => relPosix(dir, p)),
      r.sandbox.config.allowWrite.map((p) => relPosix(dir, p)),
      r.placeholders.map((p) => relPosix(dir, p.path)),
    ]).toEqual([
      ['ca', 'cb', 'd{a,b}', 'e1.txt', 'e2.txt'],
      ['g/x.txt', 'g/y.txt'],
      ['g/x.txt', 'g/y.txt'],
    ])
  })
})

describe('the run-wide union SRT is armed with', () => {
  // `prepareSandbox` folds every sandboxed task into ONE allowlist,
  // because SRT runs one filtering proxy per run and checks every request
  // against the list `initialize()` was given — never the per-call one.
  // That call is only observable through a live runtime, so these values
  // had no witness of any kind: dropping the domain fold, narrowing the
  // socket lift, and widening it so an EMPTY list lifts the filter for the
  // whole run all survived a whole-suite sweep (item 537).
  const sandboxed = (sandbox: NonNullable<ExecConfig['sandbox']>, id = 'proj#a'): TaskNode => ({
    ...node(),
    id,
    config: { exec: { command: 'true', sandbox } },
  })

  it('no sandboxed task means no union at all — the run arms nothing', () => {
    expect(sandboxRunUnion([node()])).toBeNull()
    expect(sandboxRunUnion([])).toBeNull()
  })

  it('domains are the UNION across tasks, deduped', () => {
    // One task's list is not the run's: a fold that kept only the first
    // (or the last) leaves every other task filtered against someone
    // else's allowlist.
    const u = sandboxRunUnion([
      sandboxed({ allow: { network: ['a.test', 'shared.test'] } }, 'proj#a'),
      sandboxed({ allow: { network: ['b.test', 'shared.test'] } }, 'proj#b'),
      sandboxed({}, 'proj#c'),
    ])
    expect(u?.domains.slice().sort()).toEqual(['a.test', 'b.test', 'shared.test'])
  })

  // SRT reads `allowGitConfig` run-wide; the union is what makes the run
  // set it per wrap (B-41).
  it("`gitConfig` is the run's when any task grants it", () => {
    expect([
      sandboxRunUnion([sandboxed({ allow: { gitConfig: true } }, 'p#a'), sandboxed({}, 'p#b')])
        ?.gitConfig,
      sandboxRunUnion([sandboxed({ allow: { gitConfig: false } }, 'p#a'), sandboxed({}, 'p#b')])
        ?.gitConfig,
    ]).toEqual([true, false])
  })

  // The proxy is the run's, so a deny is too: it refuses a domain for
  // every task. Before B-21 it refused nothing (the list was always empty).
  it('denied domains are the UNION of every task’s `deny.network`, deduped', () => {
    const u = sandboxRunUnion([
      sandboxed({ allow: { network: ['*.a.test'] }, deny: { network: ['ads.a.test'] } }, 'proj#a'),
      sandboxed({ deny: { network: ['ads.a.test', 'x.test'] } }, 'proj#b'),
      sandboxed({}, 'proj#c'),
    ])
    expect(u?.deniedDomains.slice().sort()).toEqual(['ads.a.test', 'x.test'])
  })

  it('`network: true` contributes NO domain: it skips the proxy, it does not widen it', () => {
    // The naive fold adds `*` here, and that is the dangerous direction:
    // `true` means this task bypasses the proxy entirely (docs/schema.md),
    // so folding it in as a wildcard would hand every OTHER task in the
    // run an allowlist matching everything. The per-task config does map
    // it to `['*']` (sandbox-binds), which is exactly why the run-wide
    // fold must not.
    const u = sandboxRunUnion([
      sandboxed({ allow: { network: true } }, 'proj#open'),
      sandboxed({ allow: { network: ['only.test'] } }, 'proj#narrow'),
    ])
    expect(u?.domains).toEqual(['only.test'])
  })

  it('the unix-socket lift is per RUN, and an EMPTY list does not lift it', () => {
    // SRT's `socket(AF_UNIX)` seccomp filter is all-or-nothing and read at
    // initialize(), so any task needing sockets lifts it for everyone.
    // `unixSockets: []` says NONE, and reading an empty array as "a list
    // was given, so allow all" is the one direction that silently widens
    // the whole run.
    const lift = (u: ReturnType<typeof sandboxRunUnion>): boolean | undefined => u?.unixSockets
    expect(lift(sandboxRunUnion([sandboxed({ allow: { unixSockets: true } })]))).toBe(true)
    expect(lift(sandboxRunUnion([sandboxed({ allow: { unixSockets: ['/tmp/x.sock'] } })]))).toBe(
      true,
    )
    expect(lift(sandboxRunUnion([sandboxed({ allow: { unixSockets: [] } })]))).toBe(false)
    expect(lift(sandboxRunUnion([sandboxed({})]))).toBe(false)
    // A `localBinding` port rides a unix socket into the task on Linux
    // alone; macOS binds loopback in place and needs none.
    const bound = [sandboxed({ allow: { localBinding: [3000] } })]
    const onDarwin = (): boolean | undefined => {
      const real = process.platform
      Object.defineProperty(process, 'platform', { value: 'darwin' })
      try {
        return lift(sandboxRunUnion(bound))
      } finally {
        Object.defineProperty(process, 'platform', { value: real })
      }
    }
    expect([
      lift(sandboxRunUnion(bound)),
      onDarwin(),
      lift(sandboxRunUnion([sandboxed({ allow: { localBinding: [] } })])),
    ]).toEqual([process.platform === 'linux', false, false])
    // …and one task asking is enough for the run.
    expect(
      lift(
        sandboxRunUnion([
          sandboxed({}, 'proj#a'),
          sandboxed({ allow: { unixSockets: true } }, 'proj#b'),
        ]),
      ),
    ).toBe(true)
  })

  it.skipIf(process.platform !== 'linux')(
    'a localBinding port list lifts the socket filter on Linux — its bridge IS a unix socket',
    () => {
      // The task's side of the port bridge creates one, so a run with a
      // localBinding task must lift the filter even though it declared no
      // `unixSockets`. An empty port list asks for no bridge.
      const u = sandboxRunUnion([sandboxed({ allow: { localBinding: [3000] } })])
      expect(u?.unixSockets).toBe(true)
      expect(sandboxRunUnion([sandboxed({ allow: { localBinding: [] } })])?.unixSockets).toBe(false)
    },
  )

  it('the weaker nested profile needs EVERY task to accept it, not one', () => {
    // A run-wide setting taken from `some` would let one task's opt-in
    // weaken the profile every other sandboxed task runs under. The
    // BEHAVIOUR is macOS-only (nested seatbelt), which is why it is
    // pinned here as the reduction it is, on every platform.
    const yes = { weakerWhenNested: true } as NonNullable<ExecConfig['sandbox']>
    expect(
      sandboxRunUnion([sandboxed(yes, 'proj#a'), sandboxed(yes, 'proj#b')])?.weakerNested,
    ).toBe(true)
    expect(sandboxRunUnion([sandboxed(yes, 'proj#a'), sandboxed({}, 'proj#b')])?.weakerNested).toBe(
      false,
    )
  })
})

describe('a write grant is pre-created for the bind', () => {
  it('a literal names a file: an empty placeholder, reported', async () => {
    const r = await requestFor(['dist/vx'])
    expect(await kind(path.join(dir, 'dist/vx'))).toBe('file')
    expect(r.placeholders.map((p) => p.path)).toEqual([path.join(dir, 'dist/vx')])
  })

  it('a trailing slash names a directory: created, no placeholder', async () => {
    const r = await requestFor(['dist/'])
    expect(await kind(path.join(dir, 'dist'))).toBe('dir')
    expect(r.placeholders).toEqual([])
  })

  // `dist/.` lost its `/.` to the join and was bound as an empty file: the
  // task's `mkdir dist` met "File exists".
  it('a last segment `.` or `..` names a directory too', async () => {
    for (const g of ['dist/.', 'gen/x/..']) {
      const r = await requestFor([g])
      expect(await kind(path.join(dir, g))).toBe('dir')
      expect(r.placeholders).toEqual([])
    }
  })

  it('a glob names its static prefix as a directory', async () => {
    const r = await requestFor(['coverage/**'])
    expect(await kind(path.join(dir, 'coverage'))).toBe('dir')
    expect(r.placeholders).toEqual([])
  })

  it('`?` and `[...]` mark a glob too: no literal file is bound for one', async () => {
    // The wildcard test is a character class listing four metacharacters
    // and every fixture spells `*` — including every `**`, which is why a
    // glob must carry `?` or `[` and NO star to reach the gap at all.
    // Narrow the class to `*` and `out?` stops looking like a glob, so it
    // is bound as an empty FILE literally named `out?`: the 2026-09-16
    // trap ("File exists" from the task's own mkdir, the file surviving
    // every later clean) arriving by a spelling no row covers.
    // (Their static prefix is `.`, deliberately — `out?` names no single
    // directory, so there is nothing to pre-create. What must not happen
    // is the literal.) One fixture per metacharacter.
    for (const g of ['out?', 'gen[ab]']) {
      const r = await requestFor([g])
      expect(r.placeholders).toEqual([])
      expect(await kind(path.join(dir, g))).toBe('none')
    }
  })

  it('what is already there is what the task meant: a directory stays one', async () => {
    await mkdir(path.join(dir, 'dist'))
    const r = await requestFor(['dist'])
    expect(await kind(path.join(dir, 'dist'))).toBe('dir')
    expect(r.placeholders).toEqual([])
  })

  it('a file where a grant needs a directory is refused by name, its placeholders swept', async () => {
    await writeFile(path.join(dir, 'a.txt'), 'x')
    for (const grant of ['a.txt/', 'a.txt/x/*.js', 'a.txt/out']) {
      await expect(requestFor(['gen.txt', grant])).rejects.toThrow(
        `exec.sandbox.allow.write: "${grant}" needs a directory at ${path.join(dir, 'a.txt')}, ` +
          `and a file is there — remove the file, or grant a path beside it`,
      )
      expect(await kind(path.join(dir, 'gen.txt'))).toBe('none')
    }
    expect(await readFile(path.join(dir, 'a.txt'), 'utf8')).toBe('x')
  })

  it('the request itself is unchanged by the spelling: `dist/` grants `dist`', async () => {
    const slash = await requestFor(['dist/'])
    const plain = await requestFor(['dist'])
    expect(slash.sandbox.config.allowWrite).toEqual(plain.sandbox.config.allowWrite)
  })
})

// A write grant was realpath'd, so a link at it bound its TARGET writable:
// `out.txt -> ../b/src/planted.txt` let the task write into project b, vx
// itself (unsandboxed) created the empty file there first, and a task
// could plant the link on one run and escape on the next (item 1003).
describe('a write grant that leaves the project through a link is refused', () => {
  const lexists = async (p: string) => (await lstat(p).catch(() => undefined)) !== undefined
  it('a dangling link, a directory link and a link on the way: refused, nothing created', async () => {
    const sibling = path.join(root, 'b', 'src')
    await mkdir(sibling, { recursive: true })
    await symlink('../b/src/planted.txt', path.join(dir, 'out.txt'))
    await symlink('../b/src', path.join(dir, 'shared'))
    for (const grant of ['out.txt', 'shared/', 'shared/new.txt']) {
      const target = grant === 'out.txt' ? 'planted.txt' : grant === 'shared/' ? '' : 'new.txt'
      await expect(requestFor([grant])).rejects.toThrow(
        `exec.sandbox.allow.write: "${grant}" resolves through a symlink to ${path.join(sibling, target)}, outside the project`,
      )
    }
    expect(await lexists(path.join(sibling, 'planted.txt'))).toBe(false)
    expect(await lexists(path.join(sibling, 'new.txt'))).toBe(false)
  })

  // `dist -> inner/build`, inner a nested project: the link stayed in the
  // project's directory, so the nested project's was bound writable.
  it('a link into a nested project is refused; a grant spelled there is not', async () => {
    const inner = path.join(dir, 'inner')
    await mkdir(path.join(inner, 'build'), { recursive: true })
    await symlink('inner/build', path.join(dir, 'dist'))
    const req = (write: string[]) =>
      sandboxRequestFor(node(), { allow: { write } }, root, undefined, [inner])
    for (const grant of ['dist/', 'dist/f.txt']) {
      await expect(req([grant])).rejects.toThrow(
        `exec.sandbox.allow.write: "${grant}" resolves through a symlink to ${path.join(inner, 'build', grant === 'dist/' ? '' : 'f.txt')}, behind a wall`,
      )
    }
    expect(await lexists(path.join(inner, 'build', 'f.txt'))).toBe(false)
    const r = await req(['inner/build/'])
    expect(r.sandbox.config.allowWrite).toEqual([path.join(inner, 'build')])
  })

  it('CONTROL: a link that stays inside the project is granted', async () => {
    await mkdir(path.join(dir, 'real'))
    await symlink('real', path.join(dir, 'alias'))
    const r = await requestFor(['alias/'])
    expect(r.sandbox.config.allowWrite).toEqual([path.join(dir, 'real')])
  })

  it("the sweep leaves a link the task put in a placeholder's place", async () => {
    // The link's target is empty and carries the recorded mtime, so a
    // sweep that followed the link would judge it untouched and remove it.
    const r = await requestFor(['dist/vx'])
    const placeholder = path.join(dir, 'dist/vx')
    await rm(placeholder)
    await writeFile(path.join(dir, 'empty'), '')
    await symlink('../empty', placeholder)
    const recorded = [
      { ...r.placeholders[0]!, mtimeMs: (await stat(path.join(dir, 'empty'))).mtimeMs },
    ]
    expect(await sweepPlaceholders(recorded)).toEqual([])
    expect(await lexists(placeholder)).toBe(true)
  })
})

/** What a read glob shows: the files it binds and the folders it gives as entries. */
const shown = (c: { allowRead: readonly string[]; globEntries?: readonly string[] }): string[] =>
  [...c.allowRead, ...(c.globEntries ?? [])].sort()

// On Linux a glob grant is expanded to its hits and each bound, and bwrap
// binds a link by its target: `read: ['*']` over `shared -> ../b/src` bound
// project b readable, where `read: ['.']` did not, and a cached task
// replayed b's old bytes (item 1006). macOS matches real paths already.
describe.skipIf(process.platform !== 'linux')('a glob grant takes no link out of its base', () => {
  it('the link hit is dropped from a read glob; a file and an inside link are kept', async () => {
    await mkdir(path.join(root, 'b', 'src'), { recursive: true })
    await writeFile(path.join(dir, 'x.txt'), 'x')
    await mkdir(path.join(dir, 'real'))
    await symlink('../b/src', path.join(dir, 'shared'))
    await symlink('real', path.join(dir, 'alias'))
    const r = await sandboxRequestFor(node(), { allow: { read: ['*'] } }, root, undefined)
    expect(shown(r.sandbox.config)).toEqual(
      ['alias', 'real', 'x.txt'].map((n) => path.join(dir, n)),
    )
  })
})

// A root project's `read: ['.']` bound every nested project, `.git` and
// `.vx` readable, and its key, which excludes nested projects, replayed a
// nested file's old bytes; `write: ['out.txt']` bound the whole workspace
// writable, `.git` included (item 1010).
describe('a root project stops at the walls: nested projects, .git, .vx', () => {
  const rootNode = (): TaskNode => ({ ...node(), id: 'root#build', projectDir: root })
  const walled = async () => {
    for (const d of ['packages/b/src', 'packages/c', '.git', '.vx/cache', 'src']) {
      await mkdir(path.join(root, d), { recursive: true })
    }
    await writeFile(path.join(root, 'package.json'), '{}')
  }
  const nested = () => [path.join(root, 'packages/b'), path.join(root, 'proj')]

  it.skipIf(process.platform !== 'linux')(
    'a read grant over them is punched around them',
    async () => {
      await walled()
      const r = await sandboxRequestFor(
        rootNode(),
        { allow: { read: ['.'] } },
        root,
        undefined,
        nested(),
      )
      expect([...r.sandbox.config.allowRead].sort()).toEqual(
        ['package.json', 'packages/c', 'src'].map((n) => path.join(root, n)),
      )
    },
  )

  it('a write grant whose bind would hold one is refused', async () => {
    await walled()
    const grants = process.platform === 'linux' ? ['out.txt', '.'] : ['.']
    for (const grant of grants) {
      await expect(
        sandboxRequestFor(rootNode(), { allow: { write: [grant] } }, root, undefined, nested()),
      ).rejects.toThrow(
        `exec.sandbox.allow.write: the grant binding ${root} would make ${path.join(root, 'packages/b')} writable`,
      )
    }
  })

  // A glob is expanded to its hits on Linux (`expandGrants`), and a hit
  // that IS a wall looked like a grant naming it on purpose: `read: ['*']`
  // bound `.git` and `.vx`, `packages/*` bound project b, and a write glob
  // was refused for a wall it never named (B-1).
  it.skipIf(process.platform !== 'linux')(
    'a glob hit on a wall, or inside one, is not a grant of it',
    async () => {
      await walled()
      await writeFile(path.join(root, 'packages/b/src/x.ts'), '')
      await writeFile(path.join(root, 'src/y.ts'), '')
      const read = async (grant: string) =>
        shown(
          (
            await sandboxRequestFor(
              rootNode(),
              { allow: { read: [grant] } },
              root,
              undefined,
              nested(),
            )
          ).sandbox.config,
        )
      // A folder holding a wall is its entry only, so nothing in it shows.
      expect(await read('*')).toEqual(
        ['.vx', 'package.json', 'packages', 'src'].map((n) => path.join(root, n)),
      )
      expect(await read('packages/*')).toEqual([path.join(root, 'packages/c')])
      expect(await read('**/*.ts')).toEqual([path.join(root, 'src/y.ts')])
      const write = await sandboxRequestFor(
        rootNode(),
        { allow: { write: ['.*'] } },
        root,
        undefined,
        nested(),
      )
      expect(write.sandbox.config.allowWrite).toEqual([])
    },
  )

  // `Bun.Glob`'s scan read `\]` in a segment with no wildcard as the
  // backslash and the bracket, so the grant `src/\]b` bound nothing.
  it.skipIf(process.platform !== 'linux')(
    'a grant holding an escaped closing bracket binds the path it names',
    async () => {
      await walled()
      await writeFile(path.join(root, 'src/]b'), '')
      const r = await sandboxRequestFor(
        rootNode(),
        { allow: { read: ['src/\\]b'] } },
        root,
        undefined,
        nested(),
      )
      expect(r.sandbox.config.allowRead).toEqual([path.join(root, 'src/]b')])
    },
  )

  // The wall sweep (B-16): the glob-hit filter could lose its separator
  // with the suite green. A hit that only shares a wall's name prefix is
  // not inside it, and stays.
  it.skipIf(process.platform !== 'linux')(
    'a glob hit sharing a wall’s name prefix is still a grant',
    async () => {
      await walled()
      await mkdir(path.join(root, 'packages/bb'), { recursive: true })
      const r = await sandboxRequestFor(
        rootNode(),
        { allow: { read: ['packages/*'] } },
        root,
        undefined,
        nested(),
      )
      expect(shown(r.sandbox.config)).toEqual(
        ['packages/bb', 'packages/c'].map((n) => path.join(root, n)),
      )
    },
  )

  // The walls are canonical: reached through a link (macOS's `/var`), a
  // root's `read: ['.']` was left whole, nested projects readable, with
  // the walls unrealpath'd (wall sweep, B-16).
  it.skipIf(process.platform !== 'linux')(
    'a root reached through a link is punched around its walls',
    async () => {
      await walled()
      const link = `${root}-link`
      await symlink(root, link)
      try {
        const r = await sandboxRequestFor(
          { ...rootNode(), projectDir: link },
          { allow: { read: ['.'] } },
          link,
          undefined,
          nested().map((d) => path.join(link, path.relative(root, d))),
        )
        expect([...r.sandbox.config.allowRead].sort()).toEqual(
          ['package.json', 'packages/c', 'src'].map((n) => path.join(root, n)),
        )
      } finally {
        await rm(link)
      }
    },
  )

  // A write grant whose bind IS a wall is refused like one that holds it:
  // on Linux a file grant binds its directory, so `.git/x.txt` binds
  // `.git` (macOS binds the file itself, inside the wall) (B-16).
  it.skipIf(process.platform !== 'linux')(
    'a write grant whose bind is a wall itself is refused',
    async () => {
      await walled()
      const gitDir = path.join(root, '.git')
      await expect(
        sandboxRequestFor(rootNode(), { allow: { write: ['.git/x.txt'] } }, root, undefined, []),
      ).rejects.toThrow(`the grant binding ${gitDir} would make ${gitDir} writable`)
    },
  )

  // A grant INSIDE the repository's or vx's wall was not judged at all:
  // only a bind holding a wall was. `write: ['../.git/hooks/']` let a
  // sandboxed task plant a hook that runs unsandboxed at the next commit,
  // and `../.vx/cache/compiled/` wrote into vx's own store.
  it('a write grant inside .git or vx’s cache is refused', async () => {
    await walled()
    for (const inner of ['.git/hooks', '.git/refs/heads', '.vx/cache/compiled']) {
      await mkdir(path.join(root, inner), { recursive: true })
      await expect(
        sandboxRequestFor(node(), { allow: { write: [`../${inner}/`] } }, root, undefined, []),
      ).rejects.toThrow(`the grant binding ${path.join(root, inner)} would make`)
    }
  })

  // And one whose bind only shares a wall's name prefix stays (B-16).
  it('a write grant beside a wall that shares its name prefix stays', async () => {
    await walled()
    await mkdir(path.join(root, 'packages/c-docs'), { recursive: true })
    const r = await sandboxRequestFor(
      rootNode(),
      { allow: { write: ['packages/c/'] } },
      root,
      undefined,
      [path.join(root, 'packages/c-docs')],
    )
    expect(r.sandbox.config.allowWrite).toEqual([path.join(root, 'packages/c')])
  })

  // A directory grant naming nothing yet was judged as a FILE, so its bind
  // was its parent: a root project's `dist/` was refused for `.git`, with
  // the message recommending `dist/` itself, and a nested project's
  // `../coverage/` the same. The directory is made before the judgement.
  it('a directory grant not yet made is judged as the directory it names', async () => {
    await walled()
    for (const grant of ['dist/', 'dist/**']) {
      await rm(path.join(root, 'dist'), { recursive: true, force: true })
      const r = await sandboxRequestFor(
        rootNode(),
        { allow: { write: [grant] } },
        root,
        undefined,
        nested(),
      )
      expect(r.sandbox.config.allowWrite).toEqual([path.join(root, 'dist')])
      expect(await kind(path.join(root, 'dist'))).toBe('dir')
    }
    const up = await sandboxRequestFor(
      node(),
      { allow: { write: ['../coverage/'] } },
      root,
      undefined,
    )
    expect(up.sandbox.config.allowWrite).toEqual([path.join(root, 'coverage')])
    expect(await kind(path.join(root, 'coverage'))).toBe('dir')
  })

  // The refusal still stands for a file grant, and the placeholder made
  // for its bind does not outlive it.
  it.skipIf(process.platform !== 'linux')(
    'a refused file grant leaves no placeholder behind',
    async () => {
      await walled()
      await expect(
        sandboxRequestFor(rootNode(), { allow: { write: ['out.txt'] } }, root, undefined, []),
      ).rejects.toThrow(`the grant binding ${root} would make ${path.join(root, '.git')} writable`)
      expect(await kind(path.join(root, 'out.txt'))).toBe('none')
    },
  )

  // The sweep of sandbox/binds.ts (B-7): `punchWalls` could lose the
  // separator in its "under" test with the suite green. A wall that only
  // shares a grant's name prefix is not under it, and the grant stays whole.
  it.skipIf(process.platform !== 'linux')(
    'a wall sharing a grant’s name prefix does not punch it',
    async () => {
      await walled()
      await mkdir(path.join(root, 'packages/c/src'), { recursive: true })
      await mkdir(path.join(root, 'packages/c-docs'), { recursive: true })
      const r = await sandboxRequestFor(
        rootNode(),
        { allow: { read: ['packages/c'] } },
        root,
        undefined,
        [path.join(root, 'packages/c-docs')],
      )
      expect(r.sandbox.config.allowRead).toEqual([path.join(root, 'packages/c')])
    },
  )

  // `/` + the separator is `//`, which no wall starts with: `read: ['/']`
  // went to SRT whole, under the workspace's deny, and the task saw none
  // of its project and ran in `$HOME`.
  it.skipIf(process.platform !== 'linux')(
    'a read grant of / is punched around the walls',
    async () => {
      await walled()
      const r = await sandboxRequestFor(rootNode(), { allow: { read: ['/'] } }, root, undefined, [])
      expect([
        r.sandbox.config.allowRead.includes('/'),
        r.sandbox.config.allowRead.includes(path.join(root, '.git')),
        r.sandbox.config.allowRead.some((p) => p.startsWith(root + path.sep)),
      ]).toEqual([false, false, true])
    },
  )

  it('CONTROL: a leaf project, and a grant naming a wall on purpose, stay whole', async () => {
    await walled()
    const leaf = await sandboxRequestFor(
      node(),
      { allow: { read: ['.'], write: ['dist/'] } },
      root,
      undefined,
      [],
    )
    expect(leaf.sandbox.config.allowRead).toEqual([dir])
    const named = await sandboxRequestFor(
      rootNode(),
      { allow: { read: ['packages/b'] } },
      root,
      undefined,
      nested(),
    )
    expect(named.sandbox.config.allowRead).toEqual([path.join(root, 'packages/b')])
  })
})

// `.vx/cache` inside the workspace was refused, the store outside it was
// not: a write grant on the stores let a task plant artifacts and index rows in
// every repository's local cache, restored unsandboxed by a later run.
describe("vx's own store outside the workspace", () => {
  let home = ''
  const was = process.env['HOME']
  beforeEach(async () => {
    home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'vx-store-home-')))
    await mkdir(storesUnder(home), { recursive: true })
    process.env['HOME'] = home
  })
  afterEach(async () => {
    process.env['HOME'] = was
    await rm(home, { recursive: true, force: true })
  })

  it('a write grant at or inside it is refused, before anything is made', async () => {
    const cache = path.join(home, 'cache')
    const s = storesUnder(home)
    for (const grant of [`${s}/`, `${s}/x/`, `${s}/f.txt`, `${cache}/`]) {
      await expect(
        sandboxRequestFor(node(), { allow: { write: [grant] } }, root, undefined, [], cache),
      ).rejects.toThrow("vx's own cache store, writable")
    }
    expect(await kind(path.join(s, 'x'))).toBe('none')
  })

  it('CONTROL: a grant above it or beside it stays', async () => {
    for (const grant of [`${home}/`, `${home}/.vxa/`, `${home}/.cache/`]) {
      const r = await sandboxRequestFor(node(), { allow: { write: [grant] } }, root, undefined)
      expect(r.sandbox.config.allowWrite).toEqual([grant.slice(0, -1)])
    }
  })
})

// vx copies its Linux helpers (the observer, vx-measure, the seccomp
// helper) to `vx/helpers` beside the stores and runs them OUTSIDE the
// sandbox. A task granted `~/.cache/` replaced the observer with a script of
// its size and the next run ran it as the user (12-13).
describe("vx's own helper folder", () => {
  let home = ''
  const was = process.env['HOME']
  const helpers = () => path.join(path.dirname(storesUnder(home)), 'helpers')
  beforeEach(async () => {
    home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'vx-helpers-home-')))
    await mkdir(storesUnder(home), { recursive: true })
    process.env['HOME'] = home
  })
  afterEach(async () => {
    process.env['HOME'] = was
    await rm(home, { recursive: true, force: true })
  })

  it('a write grant at or inside it is refused, before anything is made', async () => {
    const h = helpers()
    for (const grant of [`${h}/`, `${h}/x/`, `${h}/vx-observe-x64`]) {
      await expect(
        sandboxRequestFor(node(), { allow: { write: [grant] } }, root, undefined, []),
      ).rejects.toThrow("vx's own helper programs, writable")
    }
    expect(await kind(path.join(h, 'x'))).toBe('none')
  })

  // Only Linux copies helpers out (`embeddedBinaryPath`).
  it.skipIf(process.platform !== 'linux')(
    'under a grant above it, it is laid back read-only, made first if missing',
    () => {
      expect(existsSync(helpers())).toBe(false)
      expect(helpersUnderWrites([path.join(home, '.cache')])).toContain(helpers())
      expect(existsSync(helpers())).toBe(true)
      expect(helpersUnderWrites([home])).toContain(helpers())
    },
  )

  it.skipIf(process.platform !== 'linux')(
    'with a file in its way, that file is laid back instead',
    async () => {
      await rm(path.join(home, '.cache', 'vx'), { recursive: true })
      await writeFile(path.join(home, '.cache', 'vx'), 'x\n')
      expect(helpersUnderWrites([path.join(home, '.cache')])).toContain(
        path.join(home, '.cache', 'vx'),
      )
    },
  )

  it('CONTROL: no grant above it leaves it alone', () => {
    expect(helpersUnderWrites([path.join(home, 'dist'), path.join(home, '.cache', 'tsc')])).toEqual(
      expect.not.arrayContaining([helpers()]),
    )
    expect(existsSync(helpers())).toBe(false)
  })
})

// A write grant through a link (`../rel/` -> home) is bound at the link,
// after every wall: a task read `~/.ssh` and wrote the stores and vx's
// helpers there, though `~/` spelled out walls all three (12-13).
describe('a write grant through a link to walls', () => {
  let home = ''
  const was = process.env['HOME']
  beforeEach(async () => {
    home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'vx-linked-walls-')))
    process.env['HOME'] = home
  })
  afterEach(async () => {
    process.env['HOME'] = was
    await rm(home, { recursive: true, force: true })
  })
  const through = async (to: string) => {
    await symlink(path.relative(root, to), path.join(root, 'rel'))
    return sandboxRequestFor(node(), { allow: { write: ['../rel/'] } }, root, undefined, [])
  }

  it.skipIf(process.platform !== 'linux')(
    'is refused when a wall lies under its target',
    async () => {
      await mkdir(path.join(home, '.ssh'), { recursive: true })
      await expect(through(home)).rejects.toThrow('which the sandbox walls, lies there')
    },
  )

  it.skipIf(process.platform !== 'linux')(
    'is judged on the folder a file grant binds',
    async () => {
      await symlink(path.relative(root, home), path.join(root, 'rel'))
      await expect(
        sandboxRequestFor(node(), { allow: { write: ['../rel/out.txt'] } }, root, undefined, []),
      ).rejects.toThrow(`binds ${home} through a link`)
    },
  )

  it.skipIf(process.platform !== 'linux')('counts a credential store not made yet', async () => {
    await expect(through(home)).rejects.toThrow('which the sandbox walls, lies there')
  })

  it.skipIf(process.platform !== 'linux')('is refused when it holds the workspace', async () => {
    await expect(through(path.dirname(root))).rejects.toThrow(`${root}, which the sandbox walls`)
  })

  it('CONTROL: one to a folder holding no wall is bound', async () => {
    await mkdir(path.join(home, 'data'), { recursive: true })
    const r = await through(path.join(home, 'data'))
    expect(r.sandbox.config.allowWrite).toEqual([path.join(home, 'data')])
  })
})

describe('the request derives nothing from cache', () => {
  // `SandboxConfig`'s doc comment claimed the baseline could "write the
  // prefixes of its `outputs.files`" — three times over — while the
  // code granted none of it (item 443). The behavioural rows live in
  // `sandbox-grants.unsafe.test.ts` and are Linux-gated on the bwrap
  // denial message; this pins the same claim where it actually lives, on
  // every platform, with no sandbox required to run it.
  it('a task declaring outputs and no grant gets no write at all', async () => {
    const n: TaskNode = {
      ...node(),
      config: {
        exec: { command: 'true' },
        inputs: { files: ['src/**'] },
        outputs: { files: ['dist/**', 'out.txt'] },
        cache: true,
      },
    }
    const { sandbox } = await sandboxRequestFor(n, {}, root, new Set())
    expect(sandbox.config.allowWrite).toEqual([])
    // …and the read baseline is dependencies, never the declared inputs.
    expect(sandbox.baseAllowRead.some((p) => p.includes('src'))).toBe(false)
    expect(sandbox.baseAllowRead.every((p) => p.includes('node_modules'))).toBe(true)
  })

  it('CONTROL: an explicit grant is what fills the write set', async () => {
    const { sandbox } = await requestFor(['dist/'])
    expect(sandbox.config.allowWrite.some((p) => p.endsWith('dist'))).toBe(true)
  })
})

describe('a node_modules that is itself a link is judged by its target', () => {
  // `ln -s .. node_modules` bound the workspace root, `.git` included, and
  // `-> ../b` a sibling no key answers for: the task read b's file through
  // it and an edit there was an up-to-date stale hit.
  const link = (to: string) => symlink(to, path.join(dir, 'node_modules'))
  const b = () => path.join(root, 'b')

  it('one holding the project, or .git, is granted under neither spelling', async () => {
    await mkdir(path.join(root, '.git'))
    for (const to of ['..', '../.git', '.']) {
      await rm(path.join(dir, 'node_modules'), { force: true })
      await link(to)
      for (const keyed of [undefined, new Set<string>()]) {
        const r = await sandboxRequestFor(node(), {}, root, keyed)
        expect([to, r.sandbox.baseAllowRead, r.sandbox.reportLinked]).toEqual([
          to,
          [path.join(root, 'node_modules')],
          [],
        ])
      }
    }
  })

  it('one to a sibling: withheld from a cached task its key does not answer for, and reported', async () => {
    await mkdir(b())
    await link('../b')
    const r = await sandboxRequestFor(node(), {}, root, new Set())
    expect([r.sandbox.baseAllowRead, r.sandbox.reportLinked, r.withheld]).toEqual([
      [path.join(root, 'node_modules')],
      [b()],
      [{ dir: b(), name: 'b', target: 'b', link: 'proj/node_modules' }],
    ])
  })

  it('CONTROL: one to a sibling the key answers for, or for an uncached task, is granted', async () => {
    await mkdir(b())
    await link('../b')
    for (const keyed of [undefined, new Set([b()])]) {
      const r = await sandboxRequestFor(node(), {}, root, keyed)
      expect([r.sandbox.baseAllowRead, r.sandbox.reportLinked]).toEqual([
        [path.join(root, 'node_modules'), b()],
        [],
      ])
    }
  })

  it("CONTROL: one to the workspace root's node_modules is granted as itself", async () => {
    await mkdir(path.join(root, 'node_modules'))
    await link('../node_modules')
    const r = await sandboxRequestFor(node(), {}, root, new Set())
    expect([r.sandbox.baseAllowRead, r.sandbox.reportLinked]).toEqual([
      [path.join(root, 'node_modules'), path.join(dir, 'node_modules')],
      [],
    ])
  })
})

describe("a granted linked package's nested projects are walled", () => {
  // `node_modules/b -> ../../b`, keyed through `dependsOn: b#build`, was
  // bound whole, b's nested project `b/c` with it: b's key stops at c, so
  // a read of `node_modules/b/c/secret.txt` and an edit there was a stale hit.
  const b = () => path.join(root, 'b')
  const c = () => path.join(root, 'b', 'c')
  const layout = async () => {
    await mkdir(c(), { recursive: true })
    await mkdir(path.join(b(), 'src'))
    await mkdir(path.join(dir, 'node_modules'))
    await symlink('../../b', path.join(dir, 'node_modules', 'b'))
  }
  const nestedOf = (d: string) => (d === b() ? [c()] : [])
  const request = (keyed: Set<string> | undefined) =>
    sandboxRequestFor(node(), {}, root, keyed, [], undefined, [], [], nestedOf)
  const nm = () => [path.join(dir, 'node_modules'), path.join(root, 'node_modules')]

  it('a cached task: the nested project is walled and reported', async () => {
    await layout()
    const r = await request(new Set([b()]))
    expect([r.sandbox.baseAllowRead, r.sandbox.reportLinked]).toEqual([
      process.platform === 'linux' ? [...nm(), path.join(b(), 'src')] : [...nm(), b()],
      [c()],
    ])
    if (process.platform === 'darwin') expect(r.sandbox.baseDenyRead).toContain(c())
  })

  it('CONTROL: keyed too, or for an uncached task, the package is granted whole', async () => {
    await layout()
    for (const keyed of [undefined, new Set([b(), c()])]) {
      const r = await request(keyed)
      expect([r.sandbox.baseAllowRead, r.sandbox.reportLinked]).toEqual([[...nm(), b()], []])
    }
  })
})

describe('a workspace link is granted by its real path, not by a string prefix', () => {
  // `node_modules` is granted, and a workspace dependency inside it is a
  // SYMLINK to a sibling project — so its target is granted too, or a task
  // cannot import what its own package.json depends on. Targets already
  // INSIDE a granted directory are dropped as redundant, and that test is
  // a path comparison: a sibling whose name merely STARTS WITH a granted
  // directory's is not inside it. `node_modules-extra` is not in
  // `node_modules`, and a prefix test without the separator says it is —
  // the sibling-prefix mistake this repo has now met three times (520 on
  // sandbox write grants, 527 on static prefixes, here on dep grants).
  it('a link whose target merely shares a granted prefix is still granted', async () => {
    const sibling = path.join(root, 'node_modules-extra', 'pkg')
    await mkdir(sibling, { recursive: true })
    await mkdir(path.join(dir, 'node_modules'), { recursive: true })
    await symlink(sibling, path.join(dir, 'node_modules', 'dep'))

    const { sandbox } = await sandboxRequestFor(node(), {}, root, undefined)
    const granted = await Promise.all(sandbox.baseAllowRead.map((p) => realpath(p).catch(() => p)))
    expect(granted).toContain(await realpath(sibling))
  })

  it('a SCOPED link is found too: the scan descends one level into `@scope/`', async () => {
    // A package manager writes a scoped dependency as
    // `node_modules/@acme/pkg`, one level deeper than an unscoped one, so
    // the scan takes that step explicitly. Without it a scoped workspace
    // dependency is simply not granted and the task cannot import it —
    // invisible to every row above, which all spell an unscoped name.
    const sibling = path.join(root, 'packages', 'acme-pkg')
    await mkdir(sibling, { recursive: true })
    await mkdir(path.join(dir, 'node_modules', '@acme'), { recursive: true })
    await symlink(sibling, path.join(dir, 'node_modules', '@acme', 'pkg'))

    const { sandbox } = await sandboxRequestFor(node(), {}, root, undefined)
    const granted = await Promise.all(sandbox.baseAllowRead.map((p) => realpath(p).catch(() => p)))
    expect(granted).toContain(await realpath(sibling))
  })

  it('CONTROL: a link that really is inside a granted directory is dropped as redundant', async () => {
    // The other direction, so the row above cannot be satisfied by
    // granting every link target outright.
    const inside = path.join(dir, 'node_modules', 'real-pkg')
    await mkdir(inside, { recursive: true })
    await symlink(inside, path.join(dir, 'node_modules', 'alias'))

    const { sandbox } = await sandboxRequestFor(node(), {}, root, undefined)
    const granted = await Promise.all(sandbox.baseAllowRead.map((p) => realpath(p).catch(() => p)))
    expect(granted).not.toContain(await realpath(inside))
  })
})

describe("a link to the task's own project, or to a directory holding it, is not granted", () => {
  // npm and Yarn classic link EVERY workspace package at the root, the
  // task's own included, so the link grant handed the project back whole
  // whatever its `allow.read` said: a task granted `src/**` read
  // `banner.txt` unseen, and an edit there was a stale hit
  // (docs/design/linked-sibling-reads-2026-09.md, P3). The layout below
  // holds every kind of target at once, so the rows assert the EXACT set.
  let outside: string

  beforeEach(async () => {
    outside = await realpath(await mkdtemp(path.join(os.tmpdir(), 'vx-sandbox-request-ext-')))
  })

  afterEach(async () => {
    await rm(outside, { recursive: true, force: true })
  })

  /** An npm-shaped workspace under `ws` (which may be a link path); returns app's dir. */
  const npmLayout = async (ws: string): Promise<string> => {
    const app = path.join(ws, 'packages', 'app')
    await mkdir(path.join(ws, 'packages', 'ui'), { recursive: true })
    await mkdir(path.join(ws, 'packages', 'lib'), { recursive: true })
    await mkdir(path.join(app, 'node_modules'), { recursive: true })
    await mkdir(path.join(ws, 'node_modules', '@x'), { recursive: true })
    await symlink('../../packages/app', path.join(ws, 'node_modules', '@x', 'app'))
    await symlink('../../packages/ui', path.join(ws, 'node_modules', '@x', 'ui'))
    await symlink('../../packages/lib', path.join(ws, 'node_modules', '@x', 'lib'))
    await symlink('..', path.join(ws, 'node_modules', 'whole-root'))
    await symlink('../packages', path.join(ws, 'node_modules', 'all-packages'))
    await symlink('/', path.join(ws, 'node_modules', 'fs-root'))
    await symlink('..', path.join(app, 'node_modules', 'self'))
    await symlink(outside, path.join(ws, 'node_modules', 'ext'))
    return app
  }

  const appNode = (app: string): TaskNode => ({ ...node(), id: 'app#build', projectDir: app })

  it('grants the siblings and the target outside the root; withholds self and every ancestor', async () => {
    const app = await npmLayout(root)
    const { sandbox } = await sandboxRequestFor(
      appNode(app),
      { allow: { read: ['src/**'] } },
      root,
      undefined,
    )
    expect(sandbox.baseAllowRead.slice().sort()).toEqual(
      [
        path.join(app, 'node_modules'),
        path.join(root, 'node_modules'),
        path.join(root, 'packages', 'ui'),
        path.join(root, 'packages', 'lib'),
        outside,
      ].sort(),
    )
    expect(sandbox.reportLinked).toEqual([])
  })

  it('the same set when the root is reached through a symlink (the macOS `/var` shape)', async () => {
    // macOS's temp dir is `/var/folders/...`, a link to `/private/var/...`,
    // so the project directory vx holds is not canonical there while a
    // link's target always is. A comparison that canonicalises one side
    // and not the other grants the task's own directory back on darwin
    // only, the platform this gate never runs.
    const link = `${root}-link`
    await symlink(root, link, 'dir')
    try {
      const app = await npmLayout(link)
      const { sandbox } = await sandboxRequestFor(
        appNode(app),
        { allow: { read: ['src/**'] } },
        link,
        undefined,
      )
      expect(sandbox.baseAllowRead.slice().sort()).toEqual(
        [
          path.join(app, 'node_modules'),
          path.join(link, 'node_modules'),
          path.join(root, 'packages', 'ui'),
          path.join(root, 'packages', 'lib'),
          outside,
        ].sort(),
      )
    } finally {
      await rm(link, { force: true })
    }
  })

  // A task that declares `cache` is granted a sibling only when its key
  // answers for it (`keyed`, the directories keyed-projects.ts computes);
  // every other target inside the root is withheld and reported, since an
  // edit there would not move the key (design rules 2–6, R1 and R2).
  it('a cached task: the keyed sibling and the outside target granted; the unkeyed sibling withheld', async () => {
    const app = await npmLayout(root)
    const r = await sandboxRequestFor(
      appNode(app),
      { allow: { read: ['src/**'] } },
      root,
      new Set([path.join(root, 'packages', 'ui')]),
    )
    expect(r.sandbox.baseAllowRead.slice().sort()).toEqual(
      [
        path.join(app, 'node_modules'),
        path.join(root, 'node_modules'),
        path.join(root, 'packages', 'ui'),
        outside,
      ].sort(),
    )
    expect(r.sandbox.reportLinked).toEqual([path.join(root, 'packages', 'lib')])
    expect(r.withheld).toEqual([
      {
        dir: path.join(root, 'packages', 'lib'),
        name: '@x/lib',
        target: 'packages/lib',
        link: 'node_modules/@x/lib',
      },
    ])
  })

  it('a cached task keyed on nothing: every sibling inside the root withheld, the outside target kept', async () => {
    const app = await npmLayout(root)
    const r = await sandboxRequestFor(appNode(app), {}, root, new Set())
    expect(r.sandbox.baseAllowRead.slice().sort()).toEqual(
      [path.join(app, 'node_modules'), path.join(root, 'node_modules'), outside].sort(),
    )
    expect(r.sandbox.reportLinked.slice().sort()).toEqual(
      [path.join(root, 'packages', 'lib'), path.join(root, 'packages', 'ui')].sort(),
    )
  })

  it('the same split through a symlinked root, with the keyed set as vx holds it (not canonical)', async () => {
    // Both sides of the keyed comparison: the target is canonical, the
    // project directory keyed-projects.ts hands over is the link path.
    const link = `${root}-link`
    await symlink(root, link, 'dir')
    try {
      const app = await npmLayout(link)
      const r = await sandboxRequestFor(
        appNode(app),
        { allow: { read: ['src/**'] } },
        link,
        new Set([path.join(link, 'packages', 'ui')]),
      )
      expect(r.sandbox.baseAllowRead.slice().sort()).toEqual(
        [
          path.join(app, 'node_modules'),
          path.join(link, 'node_modules'),
          path.join(root, 'packages', 'ui'),
          outside,
        ].sort(),
      )
      expect(r.sandbox.reportLinked).toEqual([path.join(root, 'packages', 'lib')])
      expect(r.withheld.map((w) => [w.target, w.link])).toEqual([
        ['packages/lib', 'node_modules/@x/lib'],
      ])
    } finally {
      await rm(link, { force: true })
    }
  })

  it('a link into node_modules itself (pnpm) is neither granted nor withheld through a symlinked root', async () => {
    // The target is canonical; the node_modules directories it must be
    // found under are the link path, so on darwin every pnpm dependency
    // of a cached task was withheld and reported.
    const link = `${root}-link`
    await symlink(root, link, 'dir')
    try {
      const store = path.join(link, 'node_modules', '.pnpm', 'dep@1.0.0', 'node_modules', 'dep')
      await mkdir(store, { recursive: true })
      await symlink(store, path.join(link, 'node_modules', 'dep'))
      const r = await sandboxRequestFor(
        { ...node(), projectDir: path.join(link, 'proj') },
        {},
        link,
        new Set(),
      )
      expect([r.sandbox.baseAllowRead, r.sandbox.reportLinked]).toEqual([
        [path.join(link, 'proj', 'node_modules'), path.join(link, 'node_modules')],
        [],
      ])
    } finally {
      await rm(link, { force: true })
    }
  })

  // pnpm and Bun link a package's workspace dependencies under ITS own
  // `node_modules`: app -> ui -> core put core only in ui's, which the
  // scan never read, so app importing ui failed on core with ENOENT and
  // no violation, cached or not.
  /** app -> {ui, lib}; ui -> {core, app, ./src, the store}; core -> ui; lib -> secret. */
  const projectLayout = async (): Promise<string> => {
    const pkg = (name: string) => path.join(root, 'packages', name)
    for (const name of ['app', 'ui', 'core', 'lib', 'secret']) {
      await mkdir(path.join(pkg(name), 'node_modules', '@x'), { recursive: true })
    }
    await mkdir(path.join(pkg('ui'), 'src'))
    const store = path.join(root, 'node_modules', '.bun', 'dep@1', 'node_modules', 'dep')
    await mkdir(store, { recursive: true })
    const link = (to: string, from: string, name: string) =>
      symlink(to, path.join(pkg(from), 'node_modules', name))
    await link(pkg('ui'), 'app', '@x/ui')
    await link(pkg('lib'), 'app', '@x/lib')
    await link(pkg('core'), 'ui', '@x/core')
    await link(pkg('app'), 'ui', '@x/app')
    await link(path.join(pkg('ui'), 'src'), 'ui', 'local')
    await link(store, 'ui', 'dep')
    await link(pkg('ui'), 'core', '@x/ui')
    await link(pkg('secret'), 'lib', '@x/secret')
    return pkg('app')
  }

  it("an uncached task: a granted dependency's own workspace links are granted too", async () => {
    const app = await projectLayout()
    const r = await sandboxRequestFor(appNode(app), {}, root, undefined)
    expect([r.sandbox.baseAllowRead.slice().sort(), r.sandbox.reportLinked]).toEqual([
      [
        path.join(app, 'node_modules'),
        path.join(root, 'node_modules'),
        ...['ui', 'lib', 'core', 'secret'].map((p) => path.join(root, 'packages', p)),
      ].sort(),
      [],
    ])
  })

  it('a cached task: a keyed transitive dependency granted, none reached through a withheld one', async () => {
    const app = await projectLayout()
    const pkgs = (...names: string[]) => names.map((p) => path.join(root, 'packages', p))
    const r = await sandboxRequestFor(appNode(app), {}, root, new Set(pkgs('ui', 'core', 'secret')))
    expect([r.sandbox.baseAllowRead.slice().sort(), r.sandbox.reportLinked]).toEqual([
      [
        path.join(app, 'node_modules'),
        path.join(root, 'node_modules'),
        ...pkgs('ui', 'core'),
      ].sort(),
      pkgs('lib'),
    ])
  })

  it('a cached task: an unkeyed transitive dependency withheld, named by the link it sits behind', async () => {
    const app = await projectLayout()
    const r = await sandboxRequestFor(
      appNode(app),
      {},
      root,
      new Set([path.join(root, 'packages', 'ui')]),
    )
    expect(r.sandbox.baseAllowRead.slice().sort()).toEqual(
      [
        path.join(app, 'node_modules'),
        path.join(root, 'node_modules'),
        path.join(root, 'packages', 'ui'),
      ].sort(),
    )
    expect(r.withheld.map((w) => [w.name, w.target, w.link])).toEqual([
      ['@x/lib', 'packages/lib', 'packages/app/node_modules/@x/lib'],
      ['@x/core', 'packages/core', 'packages/ui/node_modules/@x/core'],
    ])
  })

  // The install name (`@x/ui`) is no project id: `dependsOn: ['@x/ui#build']`
  // failed at `vx lock` where the project is `packages/ui`. A package that
  // is no project was offered an edge too, which nothing can satisfy.
  it('the hint names the project id, where it is linked, and the ways to key it', () => {
    const w = {
      dir: '/ws/packages/ui',
      name: '@x/ui',
      target: 'packages/ui',
      link: 'node_modules/@x/ui',
    }
    const read = 'vx: packages/app#test read `packages/ui` (linked at `node_modules/@x/ui`), and '
    const add = (edge: string) =>
      `${read}its key includes no task of packages/ui, so an edit there would not re-run it. ` +
      `Add a \`dependsOn\` edge that reaches one (${edge}), or grant it yourself (\`allow.read\`).`
    // The edge named is a task the project has: a `compile` reading a
    // sibling that has no `build` was told to add `^build`.
    expect(withheldLinkLine('packages/app#test', w, 'packages/ui', ['build', 'test'])).toBe(
      add('`^test`, or `packages/ui#test`'),
    )
    expect(withheldLinkLine('packages/app#test', w, 'packages/ui', ['build', 'lint'])).toBe(
      add('such as `packages/ui#build`'),
    )
    // `^test` already declared and the read still unkeyed: no package edge
    // reaches the project (a path alias), so only the named edge is offered.
    expect(
      withheldLinkLine('packages/app#test', w, 'packages/ui', ['test'], undefined, ['^test']),
    ).toBe(add('such as `packages/ui#test`'))
    expect(withheldLinkLine('packages/app#test', w, 'packages/ui', ['compile'])).toBe(
      add('such as `packages/ui#compile`'),
    )
    expect(withheldLinkLine('packages/app#test', w, 'packages/ui', [])).toBe(
      `${read}no task of packages/ui declares inputs, so no \`dependsOn\` edge keys its ` +
        'files. To read it, grant it yourself (`allow.read`).',
    )
    // The edge is there and `inputs.tasks` cut it: an edge it has is no fix.
    expect(
      withheldLinkLine('packages/app#test', w, 'packages/ui', ['build'], 'packages/ui#build'),
    ).toBe(
      'vx: packages/app#test read `packages/ui` (linked at `node_modules/@x/ui`), and its key ' +
        'includes no task of packages/ui: it depends on packages/ui#build, which its ' +
        '`inputs.tasks` leaves out, so an edit there would not re-run it. Count ' +
        'packages/ui#build in `inputs.tasks`, or grant it yourself (`allow.read`).',
    )
    expect(withheldLinkLine('packages/app#test', w, undefined)).toBe(
      'vx: packages/app#test read `packages/ui` (linked at `node_modules/@x/ui`), and it is no ' +
        'project, so no `dependsOn` edge reaches it. To read it, grant it yourself (`allow.read`).',
    )
  })
})

describe('sweepPlaceholders takes back what the task never wrote', () => {
  it('an untouched placeholder is removed and named', async () => {
    const r = await requestFor(['dist/vx'])
    const untouched = await sweepPlaceholders(r.placeholders)
    expect(untouched).toEqual([path.join(dir, 'dist/vx')])
    expect(await kind(path.join(dir, 'dist/vx'))).toBe('none')
  })

  // The property the persistent path's two askers race over: the SECOND
  // sweep returns nothing, because the first one already removed the file.
  // Reading only the second one lost the "named nothing on disk" hint
  // whenever the child's exit handler swept first, and the failure then
  // said only "File exists" — the message the hint exists to explain
  // (seen under the gate's parallel load, 2026-09-20).
  it('a second sweep names nothing: the first one took it', async () => {
    const r = await requestFor(['dist/vx'])
    expect(await sweepPlaceholders(r.placeholders)).toEqual([path.join(dir, 'dist/vx')])
    expect(await sweepPlaceholders(r.placeholders)).toEqual([])
  })

  // So execute-task shares ONE sweep rather than running a second and
  // unioning the lists. The union looks equivalent and is not: it covers
  // an exit handler that FINISHED, while one still between its `rm` and
  // its return has published nothing, and the readiness path's own sweep
  // then finds the file already gone. Both lists are empty and the hint
  // is lost — reproduced deterministically by delaying each side in turn
  // (item 450), which is the flake the row above was written after.
  // The row ABOVE is this one's control: asked raw, the late caller gets
  // an empty list. Note which interleaving actually loses the hint — two
  // RAW sweeps started together both stat before either removes, so they
  // agree; it is the caller that arrives after the first `rm` that is
  // served nothing, and under load that is the readiness path. Both
  // shapes are asked here, concurrent and after.
  it('every asker of a shared sweep gets the same list, concurrently or after', async () => {
    const r = await requestFor(['dist/vx'])
    const sweep = placeholderSweeper(r.placeholders)
    const [first, second] = await Promise.all([sweep(), sweep()])
    expect(first).toEqual([path.join(dir, 'dist/vx')])
    expect(second).toEqual([path.join(dir, 'dist/vx')])
    expect(await sweep()).toEqual([path.join(dir, 'dist/vx')])
    expect(await kind(path.join(dir, 'dist/vx'))).toBe('none')
  })

  it('a placeholder the task wrote is its output and stays', async () => {
    const r = await requestFor(['dist/vx'])
    await writeFile(path.join(dir, 'dist/vx'), 'bytes')
    expect(await sweepPlaceholders(r.placeholders)).toEqual([])
    expect(await kind(path.join(dir, 'dist/vx'))).toBe('file')
  })

  // The sweep ANDs three conditions — still a file, still empty, mtime
  // untouched — and the row above trips every changeable one at once:
  // writing `bytes` moves the size AND the mtime, so either guard alone
  // still saves the file. The two shapes below move exactly one each, and
  // each is a real producer rather than a contrivance. Getting them wrong
  // is vx DELETING A FILE THE TASK WROTE and reporting it as litter it
  // took back.
  it('an EMPTY file the task wrote is its output and stays', async () => {
    // `touch dist/.keep`, a marker, an empty `.tsbuildinfo`, `: > dist/vx`.
    // Size stays 0, so only the mtime guard tells this from a placeholder
    // nobody touched.
    const r = await requestFor(['dist/vx'])
    const p = path.join(dir, 'dist/vx')
    const before = r.placeholders[0]!.mtimeMs
    // A distinct mtime is the whole signal, so make it distinct rather
    // than assuming the clock moved between two syscalls.
    const later = new Date(before + 2000)
    await utimes(p, later, later)
    expect((await stat(p)).size).toBe(0)
    expect((await stat(p)).mtimeMs).not.toBe(before)

    expect(await sweepPlaceholders(r.placeholders)).toEqual([])
    expect(await kind(p)).toBe('file')
  })

  it('a file the task wrote WITHOUT moving its mtime stays', async () => {
    // `cp -p`, `tar -x`, `unzip`, `rsync --times`, any SOURCE_DATE_EPOCH
    // generator — the same producer class that forced ctime into the
    // file-hash memo, because they write content and restore the mtime.
    // Size is then the only signal.
    const r = await requestFor(['dist/vx'])
    const p = path.join(dir, 'dist/vx')
    // `mtimeMs` carries sub-millisecond precision that a Date cannot
    // round-trip, so the file is first normalised to a whole millisecond
    // and the record taken FROM that — otherwise the restore below misses
    // by a fraction and the sweep skips the file for the wrong reason.
    const fixed = new Date(Math.floor(r.placeholders[0]!.mtimeMs))
    await utimes(p, fixed, fixed)
    const record = [{ path: p, mtimeMs: (await stat(p)).mtimeMs }]

    await writeFile(p, 'bytes')
    await utimes(p, fixed, fixed)
    // The precondition IS the setup: the row is only about the size guard
    // if the mtime really did come back unchanged.
    expect((await stat(p)).mtimeMs).toBe(record[0]!.mtimeMs)
    expect((await stat(p)).size).toBeGreaterThan(0)

    expect(await sweepPlaceholders(record)).toEqual([])
    expect(await kind(p)).toBe('file')
  })

  it('a placeholder the task replaced with a directory stays', async () => {
    const r = await requestFor(['dist'])
    await rm(path.join(dir, 'dist'))
    await mkdir(path.join(dir, 'dist'))
    expect(await sweepPlaceholders(r.placeholders)).toEqual([])
    expect(await kind(path.join(dir, 'dist'))).toBe('dir')
  })

  it('the hint names the grant as the task spelled it and the directory spelling', () => {
    const line = untouchedPlaceholderLine(dir, path.join(dir, 'dist'))
    expect(line).toContain('write grant `dist` named nothing on disk')
    expect(line).toContain('spell the grant `dist/`')
  })
})

describe('reachedWithheld', () => {
  it('names each withheld dependency a denial lies under, by path', () => {
    const w = (d: string) => ({ dir: d, name: d, target: d, link: d })
    const at = (p?: string) =>
      p === undefined
        ? { line: 'x', timestamp: new Date() }
        : { line: 'x', timestamp: new Date(), path: p }
    const ui = w('/ws/packages/ui')
    const lib = w('/ws/packages/lib')
    expect(
      reachedWithheld(
        [ui, lib],
        [at('/ws/packages/ui/src/a.ts'), at('/ws/packages/lib-x/b.ts'), at(undefined)],
      ),
    ).toEqual([ui])
  })

  // `tsc -b` in a task granted and keyed to read a referenced package
  // rebuilt it: its refused writes there earned "grant it yourself", which
  // the task had done.
  it('a refused write under a withheld dependency names none of it', () => {
    const lib = { dir: '/ws/packages/lib', name: 'lib', target: 'packages/lib', link: 'l' }
    const v = (p: string, ignorable: readonly ('read' | 'write')[]) => ({
      line: 'x',
      timestamp: new Date(),
      path: p,
      ignorable,
    })
    expect(reachedWithheld([lib], [v('/ws/packages/lib/dist/a.js', ['write'])])).toEqual([])
    expect(reachedWithheld([lib], [v('/ws/packages/lib/src/a.ts', ['read'])])).toEqual([lib])
  })
})

// `.vx` was walled wherever it sat, but a `cacheDir` configured inside a
// project was not: a sandboxed task granted `.vxcache/` wrote a file into
// the store, where it could plant artifacts and index rows (L-24). The
// control, with no cache dir named, shows the grant is refused for it.
describe('a cache directory inside a project is a wall', () => {
  it('a write grant over it is refused; without it named, the grant binds', async () => {
    const cacheDir = path.join(dir, '.vxcache')
    await mkdir(cacheDir, { recursive: true })
    const grant = { allow: { write: ['.vxcache/'] } }
    await expect(sandboxRequestFor(node(), grant, root, undefined, [], cacheDir)).rejects.toThrow(
      `exec.sandbox.allow.write: the grant binding ${cacheDir} would make ${cacheDir} writable`,
    )
    const open = await sandboxRequestFor(node(), grant, root, undefined, [])
    expect(open.sandbox.config.allowWrite).toEqual([cacheDir])
  })
})

// `$XDG_CACHE_HOME` inside the workspace (a CI's cacheable `$PWD/.cache`)
// puts every store there: `vxStores` leaves one inside to the walls, and
// none walled it, so a write grant over it (or a root `writeRoot`) wrote
// the stores another run restores unsandboxed, and `read: ['.']` read them.
describe('the stores inside the workspace are a wall', () => {
  it('a write grant over them is refused; the cache folder beside them still binds', async () => {
    const saved = process.env['XDG_CACHE_HOME']
    try {
      process.env['XDG_CACHE_HOME'] = path.join(dir, '.cache')
      await mkdir(path.join(dir, '.cache', 'vx', 'stores'), { recursive: true })
      await expect(
        sandboxRequestFor(node(), { allow: { write: ['.cache/'] } }, root, undefined, []),
      ).rejects.toThrow(`would make ${path.join(dir, '.cache', 'vx', 'stores')} writable`)
      await mkdir(path.join(dir, '.cache', 'tool'), { recursive: true })
      const open = await sandboxRequestFor(
        node(),
        { allow: { write: ['.cache/tool/'] } },
        root,
        undefined,
        [],
      )
      expect(open.sandbox.config.allowWrite).toEqual([path.join(dir, '.cache', 'tool')])
      // vx's helpers beside them, which it runs outside the sandbox.
      await expect(
        sandboxRequestFor(
          node(),
          { allow: { write: ['.cache/vx/helpers/'] } },
          root,
          undefined,
          [],
        ),
      ).rejects.toThrow("vx's own helper programs, writable")
    } finally {
      if (saved === undefined) delete process.env['XDG_CACHE_HOME']
      else process.env['XDG_CACHE_HOME'] = saved
    }
  })
})

// vx's stores outside the workspace were neither walled nor denied: a
// sandboxed task with no grant read every project's cached outputs from
// `<cache folder>/vx/stores/<repo>/store.db` (and every other repository's),
// around the cross-project wall and its own key. A `cacheDir` outside the
// workspace (`VX_CACHE_DIR=~/vx-cache`) the same.
describe('vx’s stores outside the workspace are denied', () => {
  it('the stores are made and denied before any store exists', async () => {
    const home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'vx-sandbox-home-')))
    const saved = process.env['HOME']
    try {
      process.env['HOME'] = home
      // A grant above the stores could make another repository's store.
      const r = await sandboxRequestFor(
        node(),
        { allow: { write: [`${home}/`] } },
        root,
        undefined,
        [],
      )
      expect(r.sandbox.baseDenyRead).toContain(storesUnder(home))
    } finally {
      process.env['HOME'] = saved
      await rm(home, { recursive: true, force: true })
    }
  })

  it('the stores and an outside cache directory are in the read deny', async () => {
    const home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'vx-sandbox-home-')))
    const saved = process.env['HOME']
    try {
      process.env['HOME'] = home
      await mkdir(path.join(storesUnder(home), 'repo'), { recursive: true })
      const outside = path.join(home, 'vx-cache')
      await mkdir(outside, { recursive: true })
      const r = await sandboxRequestFor(node(), { allow: {} }, root, undefined, [], outside)
      expect(r.sandbox.baseDenyRead).toContain(storesUnder(home))
      expect(r.sandbox.baseDenyRead).toContain(outside)
      const inside = await sandboxRequestFor(
        node(),
        { allow: {} },
        root,
        undefined,
        [],
        path.join(root, '.vxc'),
      )
      // Inside, the workspace's own deny covers it; macOS denies each wall
      // too, and an inside cache dir is one (sealed), so it is there once.
      expect(inside.sandbox.baseDenyRead.filter((p) => p === path.join(root, '.vxc')).length).toBe(
        process.platform === 'darwin' ? 1 : 0,
      )
    } finally {
      if (saved === undefined) delete process.env['HOME']
      else process.env['HOME'] = saved
      await rm(home, { recursive: true, force: true })
    }
  })
})

// A dependency's outputs are the files its globs take, not every file under
// a glob's head: binding `gen/` for `gen/**/*.js` granted an untracked
// `gen/notes.txt` no key answers for, and an edit to it was a stale hit.
describe('dependencyReads binds only what the outputs take', () => {
  const dep = (files: string[]): TaskNode => ({
    ...node(),
    id: 'proj#gen',
    config: { exec: { command: 'true' }, outputs: { files } },
  })
  const reads = async (files: string[]) => {
    const r = await dependencyReads([dep(files)], root)
    return {
      reads: r.reads.map((p) => relPosix(dir, p)).sort(),
      reported: r.reported.map((p) => relPosix(dir, p)),
    }
  }

  beforeEach(async () => {
    await mkdir(path.join(dir, 'gen', 'sub'), { recursive: true })
    await mkdir(path.join(dir, 'gen', 'js'), { recursive: true })
    await writeFile(path.join(dir, 'gen', 'out.js'), '')
    await writeFile(path.join(dir, 'gen', 'notes.txt'), '')
    await writeFile(path.join(dir, 'gen', 'sub', 'a.js'), '')
    await writeFile(path.join(dir, 'gen', 'sub', 'a.js.map'), '')
    await writeFile(path.join(dir, 'gen', 'js', 'b.js'), '')
    await writeFile(path.join(dir, 'root.tsbuildinfo'), '')
    await writeFile(path.join(dir, 'other.txt'), '')
  })

  it('a directory every file of which is an output is bound whole', async () => {
    expect(await reads(['gen/**'])).toEqual({ reads: ['gen'], reported: ['gen'] })
  })

  it('a file beside the outputs is left out, each output bound alone', async () => {
    expect(await reads(['gen/**/*.js'])).toEqual({
      reads: ['gen/js', 'gen/out.js', 'gen/sub/a.js'],
      reported: ['gen'],
    })
  })

  it('a `!` entry takes a file back', async () => {
    expect(await reads(['gen/**', '!gen/notes.txt'])).toEqual({
      reads: ['gen/js', 'gen/out.js', 'gen/sub'],
      reported: ['gen'],
    })
  })

  it('a glob with no head binds the files it matches and reports nothing', async () => {
    expect(await reads(['*.tsbuildinfo'])).toEqual({ reads: ['root.tsbuildinfo'], reported: [] })
  })

  // `Bun.Glob`'s scan read `\]` with no wildcard beside it as the backslash
  // and the bracket, so the output `\]x` was never bound for its dependent.
  it('a glob with no head and an escaped closing bracket binds the file it names', async () => {
    await writeFile(path.join(dir, ']x'), '')
    expect(await reads(['\\]x'])).toEqual({ reads: [']x'], reported: [] })
  })

  it('a link is never bound alone: its target may be no output', async () => {
    await symlink(path.join(dir, 'other.txt'), path.join(dir, 'gen', 'sub', 'l.js'))
    expect((await reads(['gen/**/*.js'])).reads).toEqual(['gen/js', 'gen/out.js', 'gen/sub/a.js'])
  })

  // `out -> gen` under `out/**`: every file in `gen` is an output, and the
  // dependant reads it as `out/...`. Out of the project, the link grants nothing.
  it('a head linked to a directory in the project is walked; one leading out is not', async () => {
    await symlink('gen', path.join(dir, 'out'))
    expect(await reads(['out/**/*.js'])).toEqual({
      reads: ['out/js', 'out/out.js', 'out/sub/a.js'],
      reported: ['out'],
    })
    await symlink(path.dirname(dir), path.join(dir, 'up'))
    expect(await reads(['up/**'])).toEqual({ reads: [], reported: [] })
  })

  // Linux shows such a folder as one mount (`readViews`).
  it('more one-by-one binds than a profile holds: refused off Linux, naming the dependency', async () => {
    const many = path.join(dir, 'gen', 'many')
    await mkdir(many)
    for (let i = 0; i < 800; i++) {
      await writeFile(path.join(many, `${'f'.repeat(40)}${i}.js`), '')
      await writeFile(path.join(many, `${'f'.repeat(40)}${i}.js.map`), '')
    }
    if (process.platform === 'linux') expect((await reads(['gen/**/*.js'])).reads).toHaveLength(803)
    else
      await expect(dependencyReads([dep(['gen/**/*.js'])], root)).rejects.toThrow(
        'exec.sandbox: the outputs of proj#gen lie among other files, so the sandbox would bind 803 of them one by one',
      )
    // Whole, the same tree is one bind.
    expect(await reads(['gen/**'])).toEqual({ reads: ['gen'], reported: ['gen'] })
  })
})
