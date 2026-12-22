// The macOS profile is a string built from the config, so its injection
// boundary is testable on every platform: `macProfileRules` runs no
// seatbelt, it only decides what text reaches one. Item 478 found the one
// interpolation that skipped the check — the RESOLVED form of a declared
// unix socket, where a symlink separates what the user wrote from what the
// kernel sees — and item 582 closed it with a checker written for paths a
// filesystem hands back (a space is legal there; a quote is not).
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { realpathSync } from 'node:fs'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { wrapCommandWithSandboxMacOS } from '@vzn/vx-sandbox/testing'
import {
  darwinAncestorRules,
  darwinGrantRules,
  darwinWallRules,
  groupProfilePaths,
  laidLinks,
  macProfileRules,
  sbplResolvedPath,
  seatbeltBrackets,
  wallsGlobsReach,
} from '@vzn/vx-sandbox/testing'
import { resolveSandboxConfig } from '@vzn/vx-sandbox/testing'
import { UserError } from '../src/util/index.js'
// ui draws the notices the modules under test say (util/notice.ts), as in vx.
import '../src/ui/index.js'

const base = { allowRead: [], allowWrite: [] }

describe('sbplResolvedPath', () => {
  it('refuses exactly what can leave the quoted string or the shell argument', () => {
    for (const bad of ['/a"b', "/a'b", '/a\\b', '/a\nb', '/a\x00b', '/a\x7fb']) {
      expect(() => sbplResolvedPath(bad, 'f')).toThrow(UserError)
    }
  })

  it('accepts what a real filesystem hands back: spaces, parens, unicode', () => {
    for (const ok of [
      '/Users/Jane Smith/x.sock',
      '/tmp/a (1)/x.sock',
      '/tmp/héllo/x.sock',
      '/private/tmp/x',
    ]) {
      expect(sbplResolvedPath(ok, 'f')).toBe(ok)
    }
  })
})

describe('macProfileRules and a unix socket reached through a symlink', () => {
  let root: string
  beforeEach(async () => {
    // A short path directly under the OS temp dir, as the socket rows do:
    // seatbelt paths have a `sun_path` cap that a nested scratch dir exceeds.
    // REAL path: on macOS the temp dir is `/var/folders/…`, a symlink to
    // `/private/var/…`, so a path built under the unresolved root differs
    // from what `toRealPath` hands back and the two control rows below read
    // two grants where they expect one (the darwin job, 2026-09-22).
    root = realpathSync(await mkdtemp(path.join(os.tmpdir(), 'vx-sbpl-')))
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('REFUSES a link whose target carries a quote (the injection)', async () => {
    // The declared path passes `sbplPath`; only the resolved one holds the
    // metacharacters. Before item 582 this row's profile contained the
    // quote, and `(allow default)` after it would have rewritten the policy.
    const evil = path.join(root, 'a")(allow default)(')
    await mkdir(evil, { recursive: true })
    await writeFile(path.join(evil, 'x.sock'), '')
    const link = path.join(root, 'link.sock')
    await symlink(path.join(evil, 'x.sock'), link)
    expect(() => macProfileRules({ ...base, unixSockets: [link] })).toThrow(UserError)
    expect(() => macProfileRules({ ...base, unixSockets: [link] })).toThrow(
      'resolved from a symlink',
    )
  })

  it('CONTROL: a link whose target holds a space is granted at both paths', async () => {
    const home = path.join(root, 'Jane Smith')
    await mkdir(home, { recursive: true })
    await writeFile(path.join(home, 'x.sock'), '')
    const link = path.join(root, 'link.sock')
    await symlink(path.join(home, 'x.sock'), link)
    const rules = macProfileRules({ ...base, unixSockets: [link] })
    expect(rules).toContain(`(allow network-bind (local unix-socket (subpath "${link}")))`)
    expect(rules).toContain(
      `(allow network-bind (local unix-socket (subpath "${path.join(home, 'x.sock')}")))`,
    )
  })

  it('CONTROL: a plain declared path that resolves to itself is granted once', async () => {
    const sock = path.join(root, 'x.sock')
    await writeFile(sock, '')
    const rules = macProfileRules({ ...base, unixSockets: [sock] })
    expect(rules.filter((r) => r.startsWith('(allow network-bind'))).toHaveLength(1)
  })
})

// Item 652: each capability's rules, written out. The rows above drive only
// the unix-socket LIST, so the system-info, loopback, all-sockets and
// mach-lookup rules — and the refusals on a declared name or path — could
// each be deleted with the suite green. What reaches a profile is text, so
// every row compares the exact rule list.
describe('macProfileRules, capability by capability', () => {
  const LOOPBACK = [
    '(allow network-bind (local ip "*:*"))',
    '(allow network-inbound (local ip "*:*"))',
    '(allow network-outbound (remote ip "localhost:*"))',
  ]
  const ROWS: Array<[string, Record<string, unknown>, string[]]> = [
    ['nothing declared', {}, []],
    [
      'systemInfo',
      { systemInfo: ['hw.ncpu'] },
      ['(allow system-info (info-type "hw.ncpu"))', '(allow sysctl-read (sysctl-name "hw.ncpu"))'],
    ],
    ['localBinding: true', { localBinding: true }, LOOPBACK],
    ['a localBinding port list', { localBinding: [3000] }, LOOPBACK],
    ['localBinding: false', { localBinding: false }, []],
    [
      // Dialled directly, never through the proxy: that port alone.
      'a loopback port in the network list',
      { network: ['localhost:4173', '127.0.0.1:4174', 'localhost', 'example.com:4175'] },
      [
        '(allow network-outbound (remote ip "localhost:4173"))',
        '(allow network-outbound (remote ip "localhost:4174"))',
        // curl reads the proxy settings first; refused, the record failed it.
        '(allow mach-lookup (global-name "com.apple.SystemConfiguration.configd"))',
        // Go and pip have the system check a certificate, as they do on Linux by themselves.
        '(allow mach-lookup (global-name "com.apple.trustd.agent"))',
      ],
    ],
    [
      // It reads them before a dial the proxy refuses, too.
      'a network list with no loopback port',
      { network: ['localhost', 'example.com'] },
      [
        '(allow mach-lookup (global-name "com.apple.SystemConfiguration.configd"))',
        '(allow mach-lookup (global-name "com.apple.trustd.agent"))',
      ],
    ],
    [
      'network: true',
      { network: true },
      [
        '(allow mach-lookup (global-name "com.apple.SystemConfiguration.configd"))',
        '(allow mach-lookup (global-name "com.apple.trustd.agent"))',
      ],
    ],
    ['an empty network list', { network: [] }, []],
    [
      'unixSockets: true',
      { unixSockets: true },
      [
        '(allow system-socket (socket-domain AF_UNIX))',
        '(allow network-bind (local unix-socket (path-regex #"^/")))',
        '(allow network-outbound (remote unix-socket (path-regex #"^/")))',
      ],
    ],
    ['an empty unixSockets list', { unixSockets: [] }, []],
    ['machLookup', { machLookup: ['com.x'] }, ['(allow mach-lookup (global-name "com.x"))']],
    [
      'a mach service by the start of its name',
      { machLookup: ['com.x.*'] },
      ['(allow mach-lookup (global-name-regex #"^com\\.x\\."))'],
    ],
    // Its own processes look up the service a task offers.
    [
      'machRegister',
      { machRegister: ['com.x', 'org.y.*'] },
      [
        '(allow mach-register mach-lookup (global-name "com.x"))',
        '(allow mach-register mach-lookup (global-name-regex #"^org\\.y\\."))',
      ],
    ],
    [
      'weakerNetworkIsolation',
      { weakerNetworkIsolation: true },
      ['(allow mach-lookup (global-name "com.apple.trustd.agent"))'],
    ],
    ['weakerNetworkIsolation: false', { weakerNetworkIsolation: false }, []],
  ]
  for (const [what, extra, want] of ROWS) {
    it(what, () => {
      expect(macProfileRules({ ...base, ...extra })).toEqual(want)
    })
  }

  it('refuses a declared name or path that could leave its quoted string', () => {
    const refused = (extra: Record<string, unknown>): string => {
      try {
        macProfileRules({ ...base, ...extra })
        return 'accepted'
      } catch (err) {
        return err instanceof UserError ? err.message : `threw ${String(err)}`
      }
    }
    expect([
      refused({ systemInfo: ['hw")(allow default)("'] }),
      refused({ machLookup: ['com.x")'] }),
      refused({ machLookup: ['*'] }),
      refused({ machRegister: ['a*b'] }),
      refused({ unixSockets: ['/tmp/a"b.sock'] }),
      refused({ unixSockets: ['/tmp/../etc/x.sock'] }),
    ]).toEqual([
      `allow.systemInfo: 'hw")(allow default)("' is not a valid name — use only letters, digits, '.', '_' and '-'`,
      `allow.machLookup: 'com.x")' is not a valid name — use only letters, digits, '.', '_' and '-'`,
      `allow.machLookup: '' is not a valid name — use only letters, digits, '.', '_' and '-'`,
      `allow.machRegister: 'a*b' is not a valid name — use only letters, digits, '.', '_' and '-'`,
      `allow.unixSockets: '/tmp/a"b.sock' is not a valid path — it may hold no quote, backslash, control character or '..'`,
      `allow.unixSockets: '/tmp/../etc/x.sock' is not a valid path — it may hold no quote, backslash, control character or '..'`,
    ])
  })
})

// Docker Desktop's socket is `~/.docker/run/docker.sock`: the grant was
// passed to seatbelt as written and refused at the run as no valid path,
// and a project-relative socket became a rule matching nothing.
describe('a unix socket grant is spelled as read and write are', () => {
  it('expands ~/ to the home and resolves a relative path in the project', () => {
    const r = resolveSandboxConfig(
      { allow: { unixSockets: ['~/.docker/run/docker.sock', 'run/pg.sock', '/var/run/x.sock'] } },
      '/w/app',
    )
    expect(r.unixSockets).toEqual([
      path.join(os.homedir(), '.docker/run/docker.sock'),
      '/w/app/run/pg.sock',
      '/var/run/x.sock',
    ])
    expect(resolveSandboxConfig({ allow: { unixSockets: true } }, '/w/app').unixSockets).toBe(true)
  })

  it('takes a home holding a space', () => {
    const sock = '/Users/Jane Smith/.docker/run/docker.sock'
    expect(macProfileRules({ ...base, unixSockets: [sock] })).toContain(
      `(allow network-outbound (remote unix-socket (subpath "${sock}")))`,
    )
  })
})

// On Linux a glob's hit on a wall is dropped before the bind (B-1). Seatbelt
// matches the glob as a regex, so macOS denies each wall a glob reaches at
// the profile's tail, carving out a literal grant at or inside it (B-12).
describe('darwinWallRules', () => {
  it('denies each reached wall, keeps literal grants inside it, and names nothing else', () => {
    expect(
      darwinWallRules(
        {
          allowRead: ['/w/**/*.ts', '/w/packages/b/src'],
          allowWrite: ['/w/out/*'],
          wallsReached: { read: ['/w/packages/b', '/w/.git'], write: ['/w/out/c'] },
        },
        ['/w/packages/b/node_modules', '/w/packages/bb'],
      ),
    ).toEqual([
      '(deny file-read-data (require-all (subpath "/w/packages/b") (require-not (subpath "/w/packages/b/src")) (require-not (subpath "/w/packages/b/node_modules"))))',
      '(deny file-read-data (subpath "/w/.git"))',
      // A write grant reads too, so its wall denies both.
      '(deny file-read-data (subpath "/w/out/c"))',
      '(deny file-write* (subpath "/w/out/c"))',
    ])
  })

  // macOS reads the profile in time that grows with the square of its
  // rules: a root task beside 1,000 packages started 2 s later (12-22).
  it('names walls beside each other in one rule, in patterns macOS takes', () => {
    const walls = Array.from({ length: 120 }, (_, i) => `/w/packages/p${i}.js`)
    // A folder a pattern may read another way keeps a rule each.
    const odd = ['/w/packages/a+b', '/w/a^b/x', '/w/a^b/y', '/w/é/x', '/w/é/y', '/w/.git']
    const rules = darwinWallRules(
      {
        allowRead: ['/w/**', '/w/packages/p3.js/src'],
        allowWrite: [],
        wallsReached: { read: [...walls, ...odd], write: [] },
      },
      [],
    )
    expect(rules.filter((r) => r.startsWith('(deny file-read-data (subpath')).toSorted()).toEqual(
      odd.map((w) => `(deny file-read-data (subpath "${w}"))`).toSorted(),
    )
    const patterns = rules.flatMap((r) => /regex #"([^"]+)"/.exec(r)?.[1] ?? [])
    expect(patterns).toHaveLength(2)
    expect(patterns.every((re) => re.length < 1000)).toBe(true)
    const shut = (f: string): boolean => patterns.some((re) => new RegExp(re).test(f))
    expect(walls.filter((w) => !shut(w))).toEqual(['/w/packages/p3.js'])
    expect(shut('/w/packages/p7.js/a/b')).toBe(true)
    expect(
      ['/w/packages', '/w/packages/p7.jsx', '/w/packages/p7xjs', '/w/x/p7.js'].some(shut),
    ).toBe(false)
  })

  // The runtime names each wall in five rules of its own profile.
  it("groups the runtime's own paths too, each still denied and no other", () => {
    const names = Array.from({ length: 200 }, (_, i) => `/w/packages/p${i}`)
    const odd = ['/w/packages/a+b', '/w/packages/é']
    const profile = [
      '(deny file-write*',
      ...[...names, ...odd].map((p) => `  (subpath "${p}")`),
      '  (with message "CMD64_x_END__y_SBX"))',
      '(allow file-read*',
      ...names.map((p) => `  (literal "${p}")`),
      ')',
      '(allow file-read* (subpath "/usr"))',
    ].join('\n')
    const out = groupProfilePaths(profile)
    expect(out.split('\n').length).toBeLessThan(20)
    expect(out).toContain('(subpath "/w/packages/a+b")\n  (subpath "/w/packages/é")')
    expect(out).toEndWith('\n(allow file-read* (subpath "/usr"))')
    const at = (part: string) =>
      [...part.matchAll(/regex #"([^"]+)"/g)].map(([, re]) => {
        expect(re!.length).toBeLessThan(1000)
        return new RegExp(re!)
      })
    const [denied, allowed] = out.split('(allow file-read*\n').map(at) as [RegExp[], RegExp[]]
    const hit = (all: RegExp[], p: string) => all.some((re) => re.test(p))
    expect(names.every((p) => hit(denied, p) && hit(denied, `${p}/x`) && hit(allowed, p))).toBe(
      true,
    )
    expect(hit(allowed, '/w/packages/p7/x')).toBe(false)
    expect(hit(denied, '/w/packages/p200')).toBe(false)
  })

  it('CONTROL: a few paths stay as the runtime wrote them', () => {
    const profile = '(deny file-write*\n  (subpath "/w/a")\n  (literal "/w/b")\n  (subpath "/w/c"))'
    expect(groupProfilePaths(profile)).toBe(profile)
  })

  it('CONTROL: no wall reached is no rule', () => {
    expect(darwinWallRules({ allowRead: ['/w/*'], allowWrite: [] }, [])).toEqual([])
  })
})

// Linux makes every directory above a mount, so a task may list them;
// seatbelt matches paths, so macOS grants the listing (2026-10-17).
describe('darwinAncestorRules', () => {
  it('lists the directories above a grant inside the anchor, and those a glob names', () => {
    expect(
      darwinAncestorRules(
        {
          allowRead: ['/w/packages/vx-*/package.json', '/w/a/**/*.ts', '/w/p/src'],
          allowWrite: [],
        },
        ['/w'],
      ),
    ).toEqual([
      '(allow file-read-data (literal "/w/packages"))',
      '(allow file-read-data (literal "/w/a"))',
      '(allow file-read-data (literal "/w/p"))',
      '(allow file-read-data (require-all (vnode-type DIRECTORY) (regex #"^/w/packages/vx-[^/]*$")))',
      '(allow file-read-data (require-all (vnode-type DIRECTORY) (regex #"^/w/a(/.*)?$")))',
    ])
  })

  it('lists the anchor for a grant of every file in it alone, and nothing above', () => {
    // Bun fails on a file it is shown in the root and may not read.
    expect(darwinAncestorRules({ allowRead: ['/w/x', '/w/*.md'], allowWrite: [] }, ['/w'])).toEqual(
      [],
    )
    expect(darwinAncestorRules({ allowRead: ['/w/*'], allowWrite: [] }, ['/w'])).toEqual([
      '(allow file-read-data (literal "/w"))',
    ])
    expect(darwinAncestorRules({ allowRead: ['/w/x/y'], allowWrite: [] }, ['/w'])).toEqual([
      '(allow file-read-data (literal "/w/x"))',
    ])
  })

  it('matches a regex special in the head as itself', () => {
    expect(darwinAncestorRules({ allowRead: ['/w/a.b(1)+/*/x'], allowWrite: [] }, ['/w'])).toEqual([
      '(allow file-read-data (literal "/w/a.b(1)+"))',
      '(allow file-read-data (require-all (vnode-type DIRECTORY) (regex #"^/w/a[.]b[(]1[)][+]/[^/]*$")))',
    ])
  })

  it('lists nothing below a negated class, which macOS does not grant', () => {
    expect(darwinAncestorRules({ allowRead: ['/w/a/[!_]*/x'], allowWrite: [] }, ['/w'])).toEqual([
      '(allow file-read-data (literal "/w/a"))',
    ])
  })

  it('skips a name a seatbelt string cannot hold, rather than failing the task', () => {
    expect(darwinAncestorRules({ allowRead: ['/w/a"b/x'], allowWrite: [] }, ['/w'])).toEqual([])
  })

  it('comes before the wall denies, so a wall under a `**` stays shut', () => {
    const rules = darwinGrantRules(
      {
        allowRead: ['/w/a/**/*.ts'],
        allowWrite: [],
        wallsReached: { read: ['/w/a/b'], write: [] },
      },
      [],
      ['/w'],
    )
    const listing = rules.indexOf(
      '(allow file-read-data (require-all (vnode-type DIRECTORY) (regex #"^/w/a(/.*)?$")))',
    )
    const wall = rules.indexOf('(deny file-read-data (subpath "/w/a/b"))')
    expect([listing >= 0, wall > listing]).toEqual([true, true])
  })
})

// Which walls a glob reaches: one at or under its head, the parent of the
// wildcard's directory, as Linux's scan base is (`expandGrants`). A literal
// grant reaches none here (SRT re-emits the wall's deny after it), and a
// wall that only shares the head's name prefix is not under it (B-16).
describe('wallsGlobsReach', () => {
  it('reaches the walls at or under a glob’s head, and no other', () => {
    const walls = ['/w/packages/b', '/w/packages2/c', '/w/.git']
    expect([
      wallsGlobsReach(['/w/packages/x/*.ts'], walls),
      wallsGlobsReach(['/w/packages/b/*'], ['/w/packages']),
      wallsGlobsReach(['/w/packages'], walls),
      wallsGlobsReach(['/*'], walls),
    ]).toEqual([['/w/packages/b'], ['/w/packages'], [], walls])
  })
})

describe('darwinWallRules carve-outs', () => {
  it('carve out a literal at the wall itself, never a glob, and writes by the write grants', () => {
    expect(
      darwinWallRules(
        {
          allowRead: ['/w/packages/b', '/w/packages/b/*.ts'],
          allowWrite: ['/w/out/c/gen', '/w/out/c/*.log'],
          wallsReached: { read: ['/w/packages/b'], write: ['/w/out/c'] },
        },
        [],
      ),
    ).toEqual([
      '(deny file-read-data (require-all (subpath "/w/packages/b") (require-not (subpath "/w/packages/b"))))',
      '(deny file-read-data (require-all (subpath "/w/out/c") (require-not (subpath "/w/out/c/gen"))))',
      '(deny file-write* (require-all (subpath "/w/out/c") (require-not (subpath "/w/out/c/gen"))))',
    ])
  })
})

// `resolveSandboxConfig`'s darwin branch, driven on any platform: a
// write-only glob reaches the walls too (a `.*` write could write `.git` on
// macOS), and literal grants reach none (B-16).
describe('the walls a darwin config reaches', () => {
  let dir = ''
  beforeEach(async () => {
    dir = realpathSync(await mkdtemp(path.join(os.tmpdir(), 'vx-reach-')))
    await mkdir(path.join(dir, 'src'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })
  const asDarwin = <T>(f: () => T): T => {
    const d = Object.getOwnPropertyDescriptor(process, 'platform')!
    Object.defineProperty(process, 'platform', { value: 'darwin' })
    try {
      return f()
    } finally {
      Object.defineProperty(process, 'platform', d)
    }
  }

  // macOS asks for the link itself first: a grant naming one was refused.
  it('a grant naming a link holds the link, read or write', async () => {
    await writeFile(path.join(dir, 'src/f'), '')
    await symlink('src/f', path.join(dir, 'lf'))
    await symlink('src', path.join(dir, 'ld'))
    const links = (allow: object) => [
      ...laidLinks(asDarwin(() => resolveSandboxConfig({ allow }, dir, [], dir))),
    ]
    expect(links({ read: ['lf', 'ld/'] })).toEqual([path.join(dir, 'lf'), path.join(dir, 'ld')])
    expect(links({ write: ['lf', 'ld/'] })).toEqual([path.join(dir, 'lf'), path.join(dir, 'ld')])
  })

  it('a write-only glob reaches them; literal grants reach none', () => {
    const walls = [path.join(dir, 'packages/b'), path.join(dir, '.git')]
    expect([
      asDarwin(() => resolveSandboxConfig({ allow: { write: ['.*'] } }, dir, walls).wallsReached),
      asDarwin(
        () => resolveSandboxConfig({ allow: { read: ['.', 'src'] } }, dir, walls).wallsReached,
      ),
    ]).toEqual([{ read: [], write: walls }, undefined])
  })

  // `src/*/**` names what is inside each folder of `src`: as a regex, `src/*`
  // also matched the file `src/top.txt`, which inputs `src/*/**` never key.
  // A write keeps it: a task creates the folder (`.*.tmp/**`).
  it('a read of `<glob>/**` grants what is inside, not a file the glob matches', () => {
    const at = (g: string) => path.join(dir, g)
    expect([
      asDarwin(() => resolveSandboxConfig({ allow: { read: ['src/*/**'] } }, dir).allowRead),
      asDarwin(() => resolveSandboxConfig({ allow: { write: ['src/*/**'] } }, dir).allowWrite),
    ]).toEqual([[at('src/*/**/*')], [at('src/*'), at('src/*/**/*')]])
    // `darwinAncestorRules` cannot spell an escaped grant: its folders stay granted.
    expect(
      asDarwin(() => resolveSandboxConfig({ allow: { read: ['p/\\[id\\]-*/**'] } }, dir).allowRead),
    ).toEqual([at('p/\\[id\\]-*'), at('p/\\[id\\]-*/**/*')])
  })

  it('a grant inside a wall spelled with escaped brackets keeps its path', () => {
    const wall = path.join(dir, 'packages/[legacy]')
    const grant = 'packages/\\[legacy\\]/src'
    const r = asDarwin(() =>
      resolveSandboxConfig({ allow: { read: [grant], write: [grant] } }, dir, [wall]),
    )
    expect(darwinWallRules(r, [])).toEqual([
      `(deny file-read-data (require-all (subpath "${wall}") (require-not (subpath "${wall}/src"))))`,
      `(deny file-write* (require-all (subpath "${wall}") (require-not (subpath "${wall}/src"))))`,
    ])
  })
})

// SRT compiles any deny path holding `[` as a regex, where the bracket
// opens a class: a root project's wall on a nested project under
// `[legacy]/` matched `l`, `e`, … and never the directory itself.
describe('a seatbelt wall whose name holds a bracket', () => {
  const regexes = (denyRead: string[]): RegExp[] => {
    const cfg = seatbeltBrackets({
      filesystem: { denyRead, allowRead: ['/ws/app'], allowWrite: [], denyWrite: [] },
    })!.filesystem!
    const profile = wrapCommandWithSandboxMacOS({
      command: 'true',
      needsNetworkRestriction: false,
      readConfig: { denyOnly: cfg.denyRead, allowWithinDeny: cfg.allowRead! },
      writeConfig: { allowOnly: cfg.allowWrite, denyWithinAllow: [] },
    })
    return [...profile.matchAll(/\(regex ("(?:[^"\\]|\\.)*")\)/g)]
      .map((m) => JSON.parse(m[1]!) as string)
      .filter((r) => r.startsWith('^/ws/'))
      .map((r) => new RegExp(r))
  }

  it('denies the directory and its subtree, and not a class member', () => {
    const rx = regexes(['/ws', '/ws/app/[legacy]'])
    expect([
      rx.length > 0,
      rx.every((r) => r.test('/ws/app/[legacy]/src/a.ts')),
      rx.some((r) => r.test('/ws/app/l/src/a.ts')),
    ]).toEqual([true, true, false])
  })

  it('CONTROL: a plain wall is a subpath, no regex', () => {
    expect(regexes(['/ws', '/ws/app/legacy'])).toEqual([])
  })
})

// A baseline read (a `node_modules`, a linked dependency's directory) is a
// name the filesystem handed back, never a pattern, yet it reached SRT raw
// beside the task's grants: a dependency under `packages/[legacy]/`
// compiled as a class that matched `packages/l` and never the directory,
// and even spelled `[[]` a regex grants the entry alone, not its files.
// `darwinWallRules` took such a baseline for a glob too, so a root task's
// wall on that dependency carved nothing out. Linux binds it whole.
describe('a seatbelt baseline whose name holds a bracket', () => {
  const allowRegexes = (names: string[], grants: string[]): RegExp[] => {
    const cfg = seatbeltBrackets(
      {
        filesystem: {
          denyRead: ['/ws'],
          allowRead: [...names, ...grants],
          allowWrite: [],
          denyWrite: [],
        },
      },
      names,
    )!.filesystem!
    const profile = wrapCommandWithSandboxMacOS({
      command: 'true',
      needsNetworkRestriction: false,
      readConfig: { denyOnly: cfg.denyRead, allowWithinDeny: cfg.allowRead! },
      writeConfig: { allowOnly: cfg.allowWrite, denyWithinAllow: [] },
    })
    return [...profile.matchAll(/\(regex ("(?:[^"\\]|\\.)*")\)/g)]
      .map((m) => JSON.parse(m[1]!) as string)
      .filter((r) => r.startsWith('^/ws/'))
      .map((r) => new RegExp(r))
  }
  const granted = (rx: RegExp[], p: string): boolean => rx.some((r) => r.test(p))

  it('grants the directory and its subtree, and not a class member', () => {
    const rx = allowRegexes(['/ws/packages/[legacy]', '/ws/packages/odd]'], [])
    expect([
      granted(rx, '/ws/packages/[legacy]'),
      granted(rx, '/ws/packages/[legacy]/src/index.ts'),
      granted(rx, '/ws/packages/odd]/index.ts'),
      granted(rx, '/ws/packages/l'),
      granted(rx, '/ws/packages/l/index.ts'),
    ]).toEqual([true, true, true, false, false])
  })

  it("CONTROL: a task's grant keeps its spelling: an escape is a name, a bracket a class", () => {
    const rx = allowRegexes([], ['/ws/app/pages/\\[id\\].tsx', '/ws/app/[ab].ts'])
    expect([
      granted(rx, '/ws/app/pages/[id].tsx'),
      granted(rx, '/ws/app/pages/i.tsx'),
      granted(rx, '/ws/app/a.ts'),
      granted(rx, '/ws/app/[ab].ts'),
    ]).toEqual([true, false, true, false])
  })

  it('carves the baseline out of a wall a glob reaches', () => {
    expect(
      darwinWallRules(
        {
          allowRead: ['/w/**/*.ts'],
          allowWrite: [],
          wallsReached: { read: ['/w/[b]'], write: [] },
        },
        ['/w/[b]'],
      ),
    ).toEqual([
      '(deny file-read-data (require-all (subpath "/w/[b]") (require-not (subpath "/w/[b]"))))',
    ])
  })
})

// SRT rewrites `*` and `?` inside a class too, and compiles a backslash as
// a literal one, so a grant's escaped `a\*.txt` granted `a\bc.txt` — a name
// the task never declared — and never `a*.txt`. A baseline's `*` is a name
// as well, and matched its siblings.
describe('a seatbelt grant naming a literal star or question mark', () => {
  const allowRegexes = (names: string[], read: string[], write: string[]): RegExp[] => {
    const cfg = seatbeltBrackets(
      {
        filesystem: {
          denyRead: ['/ws'],
          allowRead: [...names, ...read],
          allowWrite: write,
          denyWrite: [],
        },
      },
      names,
    )!.filesystem!
    const profile = wrapCommandWithSandboxMacOS({
      command: 'true',
      needsNetworkRestriction: false,
      readConfig: { denyOnly: cfg.denyRead, allowWithinDeny: cfg.allowRead! },
      writeConfig: { allowOnly: cfg.allowWrite, denyWithinAllow: [] },
    })
    return [...profile.matchAll(/\(regex ("(?:[^"\\]|\\.)*")\)/g)]
      .map((m) => JSON.parse(m[1]!) as string)
      .filter((r) => r.startsWith('^/ws/'))
      .map((r) => new RegExp(r))
  }
  const granted = (rx: RegExp[], p: string): boolean => rx.some((r) => r.test(p))
  const stderrOf = <T>(fn: () => T): string[] => {
    const said: string[] = []
    const write = process.stderr.write
    process.stderr.write = (s: string | Uint8Array): boolean => {
      said.push(String(s))
      return true
    }
    try {
      fn()
    } finally {
      process.stderr.write = write
    }
    return said
  }

  it('grants no other name for an escaped one, read or write', () => {
    let rx: RegExp[] = []
    stderrOf(() => {
      rx = allowRegexes([], ['/ws/app/a\\*.txt'], ['/ws/app/q\\?.txt', '/ws/app/d\\*/**'])
    })
    expect(
      ['/ws/app/a\\bc.txt', '/ws/app/abc.txt', '/ws/app/q\\x.txt', '/ws/app/d\\x/f'].map((p) =>
        granted(rx, p),
      ),
    ).toEqual([false, false, false, false])
  })

  it("grants no sibling of a baseline's literal star", () => {
    let rx: RegExp[] = []
    stderrOf(() => {
      rx = allowRegexes(['/ws/node_modules/a*b'], [], [])
    })
    expect(granted(rx, '/ws/node_modules/aXb')).toBe(false)
  })

  it('CONTROL: a glob, and a glob after an escaped backslash, still match', () => {
    const rx = allowRegexes([], ['/ws/app/*.txt', '/ws/app/e\\\\*.txt'], [])
    expect(
      ['/ws/app/abc.txt', '/ws/app/e\\x.txt', '/ws/app/src/x.txt'].map((p) => granted(rx, p)),
    ).toEqual([true, true, false])
  })

  // SRT has no negated class: `[!_]` was the members `!` and `_`, so the
  // grant read `_private.ts`, which inputs `[!_]*` never key.
  it('grants nothing for a negated class, and says so', () => {
    let rx: RegExp[] = []
    const said = stderrOf(() => {
      rx = allowRegexes([], ['/ws/app/[!_]*', '/ws/app/src/[^_]*'], ['/ws/app/out/[!_]*'])
    })
    expect(
      ['/ws/app/_private.ts', '/ws/app/index.ts', '/ws/app/src/_a.ts', '/ws/app/out/_x'].map((p) =>
        granted(rx, p),
      ),
    ).toEqual([false, false, false, false])
    expect(said).toEqual([
      expect.stringContaining('write grant /ws/app/out/[!_]* holds the negated class [!_]'),
      '[vx] sandbox: the read grant /ws/app/[!_]* holds the negated class [!_], which the ' +
        'macOS sandbox cannot spell, so it is not granted. List what it should match, or ' +
        'grant the directory above it: /ws/app/\n',
      expect.stringContaining('read grant /ws/app/src/[^_]* holds the negated class [^_]'),
    ])
  })

  it('says so once per grant, naming the directory above it', () => {
    const cfg = {
      filesystem: { denyRead: [], allowRead: ['/w/once/x\\?.txt'], allowWrite: [], denyWrite: [] },
    }
    expect(
      stderrOf(() => {
        seatbeltBrackets(cfg)
        seatbeltBrackets(cfg)
      }),
    ).toEqual([
      '[vx] sandbox: the read grant /w/once/x\\?.txt names a literal ?, which the macOS ' +
        'sandbox reads as a pattern and cannot spell as a name, so it is not granted. Rename ' +
        'it, or grant the directory above it: /w/once/\n',
    ])
  })
})

// A task's escaped read grant names one directory, `out/[id]`. Linux scans
// it as a glob, finds the directory and binds it whole; macOS handed SRT
// `out/[[]id]`, an exact regex that granted the entry and none of its
// files, so the same config read the subtree on one platform only.
describe('an escaped directory read grant', () => {
  let dir = ''
  beforeEach(async () => {
    dir = realpathSync(await mkdtemp(path.join(os.tmpdir(), 'vx-esc-')))
    await mkdir(path.join(dir, 'out/[id]/deep'), { recursive: true })
    await mkdir(path.join(dir, 'out/i'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })
  const onPlatform = <T>(platform: string, f: () => T): T => {
    const d = Object.getOwnPropertyDescriptor(process, 'platform')!
    Object.defineProperty(process, 'platform', { value: platform })
    try {
      return f()
    } finally {
      Object.defineProperty(process, 'platform', d)
    }
  }
  const probes = (): string[] =>
    ['out/[id]', 'out/[id]/page.html', 'out/[id]/deep/a.js', 'out/i', 'out/[id]x'].map((p) =>
      path.join(dir, p),
    )
  const linuxGrants = (read: string): boolean[] => {
    const granted = onPlatform(
      'linux',
      () => resolveSandboxConfig({ allow: { read: [read] } }, dir).allowRead,
    )
    return probes().map((p) => granted.some((g) => p === g || p.startsWith(`${g}/`)))
  }
  const darwinGrants = (read: string): boolean[] => {
    const resolved = onPlatform('darwin', () =>
      resolveSandboxConfig({ allow: { read: [read] } }, dir),
    )
    const cfg = seatbeltBrackets({
      filesystem: {
        denyRead: [dir],
        allowRead: [...resolved.allowRead],
        allowWrite: [],
        denyWrite: [],
      },
    })!.filesystem!
    const profile = wrapCommandWithSandboxMacOS({
      command: 'true',
      needsNetworkRestriction: false,
      readConfig: { denyOnly: cfg.denyRead, allowWithinDeny: cfg.allowRead! },
      writeConfig: { allowOnly: cfg.allowWrite, denyWithinAllow: [] },
    })
    const rx = [...profile.matchAll(/\(regex ("(?:[^"\\]|\\.)*")\)/g)]
      .map((m) => JSON.parse(m[1]!) as string)
      .filter((r) => r.startsWith(`^${dir}/`))
      .map((r) => new RegExp(r))
    return probes().map((p) => rx.some((r) => r.test(p)))
  }

  it('grants the directory and its subtree on both platforms', () => {
    const expected = [true, true, true, false, false]
    expect([linuxGrants('out/\\[id\\]'), darwinGrants('out/\\[id\\]')]).toEqual([
      expected,
      expected,
    ])
  })

  it('CONTROL: the same grant spelled with a trailing `/**`', () => {
    const expected = [true, true, true, false, false]
    expect([linuxGrants('out/\\[id\\]/**'), darwinGrants('out/\\[id\\]/**')]).toEqual([
      expected,
      expected,
    ])
  })
})

// A grant whose only wildcards are escaped names one path, as a plain
// literal does: `packages/\[legacy\]/src` is the directory `[legacy]/src`.
// Counted as a glob, it reached every wall under `packages/` and its own
// wall was denied with no carve-out, so macOS refused the path it named;
// Linux's scan dropped the one hit as a wall. `packages/legacy/src` binds.
describe('an escaped literal grant and the walls', () => {
  const escaped = '/w/packages/\\[legacy\\]/src'
  const plain = '/w/packages/legacy/src'
  const wallOf = (g: string): string =>
    g === plain ? '/w/packages/legacy' : '/w/packages/[legacy]'

  it('reaches no wall, as the plain literal does', () => {
    expect([escaped, plain].map((g) => wallsGlobsReach([g], [wallOf(g), '/w/packages/b']))).toEqual(
      [[], []],
    )
  })

  it('is carved out of the wall a glob reaches, as the plain literal is', () => {
    expect(
      [escaped, plain].map((g) =>
        darwinWallRules(
          {
            allowRead: ['/w/**/*.ts', g],
            allowWrite: [g],
            wallsReached: { read: [wallOf(g)], write: [wallOf(g)] },
          },
          [],
        ),
      ),
    ).toEqual(
      ['/w/packages/[legacy]', '/w/packages/legacy'].map((w) => [
        `(deny file-read-data (require-all (subpath "${w}") (require-not (subpath "${w}/src"))))`,
        `(deny file-write* (require-all (subpath "${w}") (require-not (subpath "${w}/src"))))`,
      ]),
    )
  })

  it.skipIf(process.platform !== 'linux')(
    'binds on Linux inside a wall, as the plain literal does',
    async () => {
      const dir = realpathSync(await mkdtemp(path.join(os.tmpdir(), 'vx-esc-')))
      try {
        const out: (readonly string[])[] = []
        for (const [name, grant] of [
          ['[legacy]', 'packages/\\[legacy\\]/src'],
          ['legacy', 'packages/legacy/src'],
        ] as const) {
          await mkdir(path.join(dir, 'packages', name, 'src'), { recursive: true })
          const walls = [path.join(dir, 'packages', name)]
          out.push(resolveSandboxConfig({ allow: { read: [grant] } }, dir, walls).allowRead)
        }
        expect(out).toEqual([
          [path.join(dir, 'packages/[legacy]/src')],
          [path.join(dir, 'packages/legacy/src')],
        ])
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    },
  )
})
