// pnpm's v13 lockfile (`lockfile.format: v13`, pnpm 12.20+): one JSON-like
// document, `projects` for `importers`, one `packages` entry per
// `name@version` and no peer suffix. Read as v9, it had no importers: no
// project folded a dependency and a bump replayed every old output. Each
// fixture below is what pnpm 12.21 wrote for one workspace in both
// formats, so the v13 read must be the v9 read.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import type { Logger } from '@vzn/vx'
import { planRun } from '@vzn/vx/testing'
import { stalenessFacts } from '../src/pnpm-blocks.js'
import { importerDigests, parseLockfile, recordedImporters } from '../src/pnpm.js'
import { localWorkspaceSource } from './helpers/local-workspace.js'

const PLUGIN_INDEX = path.resolve(import.meta.dir, '..', 'src', 'index.ts')

const FIELDS = [
  'importers',
  'sections',
  'snapshots',
  'resolutions',
  'patches',
  'directories',
  'published',
  'excludesLinks',
] as const

const PAIRS = (): [string, string, string][] => [
  [
    'catalog, alias, file: directory, peer variants',
    CATALOG_ALIAS_FILE_PEERS_V13,
    CATALOG_ALIAS_FILE_PEERS_V9,
  ],
  ['fixed and varying optional peers', FIXED_AND_VARYING_PEERS_V13, FIXED_AND_VARYING_PEERS_V9],
  [
    'override, tarball, link:, injected',
    OVERRIDE_TARBALL_LINK_INJECTED_V13,
    OVERRIDE_TARBALL_LINK_INJECTED_V9,
  ],
  [
    'peer from below, patch, named catalog',
    BELOW_PEER_PATCH_NAMED_CATALOG_V13,
    BELOW_PEER_PATCH_NAMED_CATALOG_V9,
  ],
  // pnpm/pnpm's own `which: npm:@pnpm/which@^3.0.1`: read as `3.0.1`, the
  // entry named no package and the lock refused the workspace.
  ['catalog entry that is an npm: alias', CATALOG_NPM_ALIAS_V13, CATALOG_NPM_ALIAS_V9],
  // An injected project with a peer is `name@file:<dir>`, which `projects`
  // does not name: vx lock refused "no entry for @r/hooks@workspace:*".
  ['injected project with a peer, two variants', INJECTED_PEERS_V13, INJECTED_PEERS_V9],
  // node_modules/.pnpm/lock.yaml keeps v9's names, so a v13 read naming a
  // variant otherwise made vx refuse every run after a good install.
  ['dedupePeers: true names a peer by its version alone', DEDUPE_PEERS_V13, DEDUPE_PEERS_V9],
  ['a peer suffix past peersSuffixMaxLength is a hash', SUFFIX_HASH_V13, SUFFIX_HASH_V9],
  ['a peer auto-installed for the project, picked by the variants', AUTO_PEER_V13, AUTO_PEER_V9],
  ['`with` binding a peer that binds its own', NESTED_WITH_V13, NESTED_WITH_V9],
  ['without autoInstallPeers, a peer a sibling pins', SIBLING_PIN_V13, SIBLING_PIN_V9],
  // The three below: pnpm 12.30, most dependencies overridden away and the
  // overrides and the settings v9 does not record cut out of the files.
  // webpack's variants link schema-utils apart, so v13 lists it under each
  // variant alone: read from the entry, a schema-utils bump moved no key.
  ['a dependency listed on the variants alone', VARIANT_DEPS_V13, VARIANT_DEPS_V9],
  // pnpm installs the highest version the range admits: with two in the
  // workspace, eslint was in no key of the project that names none.
  ['an auto-installed peer of two versions', AUTO_PEER_OF_TWO_V13, AUTO_PEER_OF_TWO_V9],
  // Every NestJS app: vx lock refused "no entry for @nestjs/core@10.4.22".
  ["packages that are each other's peers", MUTUAL_PEERS_V13, MUTUAL_PEERS_V9],
]

describe('pnpm v13 lockfile', () => {
  for (const [what, v13, v9] of PAIRS()) {
    it(`reads as its v9 twin: ${what}`, () => {
      const a = parseLockfile(v13)
      const b = parseLockfile(v9)
      expect(a.version).toBe('13.0')
      expect(a.importers.size).toBeGreaterThan(1)
      for (const field of FIELDS) expect([field, a[field]]).toEqual([field, b[field]])
      // The install-wide material differs by the version alone: `settings`
      // keeps what v9 holds at the top level, and that is read per importer.
      expect(a.global).toBe(b.global.replaceAll('"9.0"', '"13.0"'))
      expect(importerDigests(a)).toEqual(importerDigests({ ...b, global: a.global }))
    })

    it(`the staleness check reads its projects as the whole parse does: ${what}`, () => {
      const names = (m: ReadonlyMap<string, ReadonlyMap<string, string>>) =>
        [...m].map(([dir, deps]) => [dir, [...deps.keys()].sort()])
      expect(names(recordedImporters(v13))).toEqual(names(parseLockfile(v13).importers))
    })
  }

  it('a bump moves the projects that reach it under that peer variant and no other', () => {
    const before = importerDigests(parseLockfile(CATALOG_ALIAS_FILE_PEERS_V13))
    // react@19.0.0 is b's alone: a and ui reach use-sync-external-store under react 18.
    const after = importerDigests(
      parseLockfile(
        CATALOG_ALIAS_FILE_PEERS_V13.replace(
          'sha512-V8AVnmPIICiWpGfm6GLzCR',
          'sha512-XXXXnmPIICiWpGfm6GLzCR',
        ),
      ),
    )
    expect(after.get('apps/b')).not.toBe(before.get('apps/b'))
    expect(after.get('apps/a')).toBe(before.get('apps/a'))
    expect(after.get('packages/ui')).toBe(before.get('packages/ui'))
  })

  it('a catalog bump moves the project that names `catalog:` and no other', () => {
    const before = importerDigests(parseLockfile(CATALOG_ALIAS_FILE_PEERS_V13))
    const after = importerDigests(
      parseLockfile(
        CATALOG_ALIAS_FILE_PEERS_V13.replace(
          /("specifier": "\^3\.0\.1",\s*"version": )"3\.0\.1"/,
          '$1"0.1.2"',
        ),
      ),
    )
    expect(after.get('apps/a')).not.toBe(before.get('apps/a'))
    expect(after.get('apps/b')).toBe(before.get('apps/b'))
  })

  it('reads its last document behind an env lockfile, which moves every project', () => {
    const env = (v: string) =>
      `---\nlockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    configDependencies:\n      is-even:\n        specifier: ${v}\n        version: ${v}\n\n---\n`
    const plain = parseLockfile(OVERRIDE_TARBALL_LINK_INJECTED_V13)
    const withEnv = parseLockfile(`${env('1.0.0')}${OVERRIDE_TARBALL_LINK_INJECTED_V13}`)
    expect(withEnv.importers).toEqual(plain.importers)
    expect(withEnv.snapshots).toEqual(plain.snapshots)
    const a = importerDigests(withEnv)
    const b = importerDigests(parseLockfile(`${env('1.0.1')}${OVERRIDE_TARBALL_LINK_INJECTED_V13}`))
    for (const dir of plain.importers.keys()) expect(a.get(dir)).not.toBe(b.get(dir))
    expect(recordedImporters(`${env('1.0.0')}${OVERRIDE_TARBALL_LINK_INJECTED_V13}`)).toEqual(
      recordedImporters(OVERRIDE_TARBALL_LINK_INJECTED_V13),
    )
  })

  it('a package peering on its own dependant resolves to it', () => {
    const v13 = `{
	"lockfileVersion": "13.0",
	"projects": {
		"a": {"dependencies": {"eslint": "9.14.0"}},
	},
	"packages": {
		"eslint@9.14.0": {"integrity": "sha512-e", "dependencies": {"utils": "4.10.1"}},
		"utils@4.10.1": {"integrity": "sha512-u", "peerDependencies": {"eslint": "^9"}},
	},
}
`
    const lock = parseLockfile(v13)
    expect(lock.importers.get('a')).toEqual(new Map([['eslint', '9.14.0']]))
    expect([...lock.snapshots].sort(([a], [b]) => (a < b ? -1 : 1))).toEqual([
      ['eslint@9.14.0', new Map([['utils', '4.10.1(eslint@9.14.0)']])],
      ['utils@4.10.1(eslint@9.14.0)', new Map([['eslint', '9.14.0']])],
    ])
  })

  // pnpm 12.20 (Turborepo's lockfile fixtures): a dependency `{ specifier,
  // with }` or `{ version, with }` binds peers for it alone, and a peer no
  // scope holds is the one variant in `snapshots` the rest agrees with.
  // Read as '' and `[object Object]`, vx lock refused or keyed a wrong graph.
  it('peers bound by `with`, and a peer only a variant names', () => {
    const v13 = `{
	"lockfileVersion": "13.0",
	"settings": {"autoInstallPeers": false},
	"projects": {
		"b": {"dependencies": {"tl": {"specifier": "16.3.0", "with": {"react-dom": "18.3.1"}}}},
		"u": {"dependencies": {"utils": "1.0.0", "react": "18.2.0"}},
	},
	"packages": {
		"tl@16.3.0": {"integrity": "sha512-t", "peerDependencies": {"react": {"specifier": "^18", "version": "18.2.0"}, "react-dom": "^18"}},
		"react@18.2.0": {"integrity": "sha512-r"},
		"react-dom@18.3.1": {"integrity": "sha512-d", "peerDependencies": {"react": {"specifier": "^18", "version": "18.2.0"}}},
		"utils@1.0.0": {"integrity": "sha512-u", "dependencies": {"next": {"version": "15.5.4", "with": {"react-dom": "18.3.1"}}}},
		"next@15.5.4": {
			"integrity": "sha512-n",
			"peerDependencies": {"react": "^18", "react-dom": "^18", "dom": "^10"},
			"snapshots": [
				{"peerDependencies": {"react": {"version": "18.3.1"}, "dom": {"version": "10.4.0"}}},
				{"peerDependencies": {"react": {"version": "18.2.0"}, "dom": {"version": "10.4.1"}}},
			],
		},
		"dom@10.4.0": {"integrity": "sha512-o"},
		"dom@10.4.1": {"integrity": "sha512-p"},
	},
}
`
    const lock = parseLockfile(v13)
    expect(lock.importers.get('b')).toEqual(
      new Map([['tl', '16.3.0(react-dom@18.3.1(react@18.2.0))(react@18.2.0)']]),
    )
    expect(lock.snapshots.get('utils@1.0.0(react@18.2.0)')).toEqual(
      new Map([['next', '15.5.4(dom@10.4.1)(react-dom@18.3.1(react@18.2.0))(react@18.2.0)']]),
    )
  })

  // pnpm 12.27 dedupes an injected copy that resolves as the project
  // itself does, and says so: `{ specifier, version: 'link:…', injected }`.
  it('an injected dependency pnpm deduped to a link stays a link', () => {
    const v13 = `{
	"lockfileVersion": "13.0",
	"projects": {
		"apps/a": {"dependencies": {
			"l": {"specifier": "workspace:*", "version": "link:../../packages/l", "injected": true},
			"react": "19.1.0",
		}},
		"apps/b": {"dependencies": {
			"l": {"specifier": "workspace:*", "injected": true},
			"react": "18.3.1",
		}},
		"packages/l": {"name": "l", "dependencies": {"react": {"specifier": "^18 || ^19", "version": "19.1.0"}}},
	},
	"packages": {
		"l@file:packages/l": {"peerDependencies": {"react": {"specifier": "^18 || ^19", "version": "18.3.1"}}},
		"react@18.3.1": {"integrity": "sha512-a"},
		"react@19.1.0": {"integrity": "sha512-b"},
	},
}
`
    const lock = parseLockfile(v13)
    expect(lock.importers.get('apps/a')?.get('l')).toBe('link:../../packages/l')
    expect(lock.importers.get('apps/b')?.get('l')).toBe('file:packages/l(react@18.3.1)')
  })

  it('an aliased injected project, and a dependency given by its specifier alone', () => {
    const v13 = `{
	"lockfileVersion": "13.0",
	"projects": {
		"apps/a": {"dependencies": {
			"hooks": {"specifier": "workspace:@r/hooks@*", "injected": true},
			"react": "18.3.1",
		}},
		"packages/hooks": {"dependencies": {"plain": "workspace:*"}},
		"packages/plain": {"name": "plain"},
	},
	"packages": {
		"@r/hooks@file:packages/hooks": {
			"peerDependencies": {"react": "^18"},
			"dependencies": {"plain": {"specifier": "workspace:*"}},
		},
		"react@18.3.1": {"integrity": "sha512-a"},
	},
}
`
    const lock = parseLockfile(v13)
    expect(lock.importers.get('apps/a')?.get('hooks')).toBe(
      '@r/hooks@file:packages/hooks(react@18.3.1)',
    )
    expect(lock.snapshots.get('@r/hooks@file:packages/hooks(react@18.3.1)')).toEqual(
      new Map([
        ['plain', 'link:packages/plain'],
        ['react', '18.3.1'],
      ]),
    )
  })

  it('a peer bound by `with` keeps its own bound peers', () => {
    const v13 = `{
	"lockfileVersion": "13.0",
	"projects": {
		"b": {"dependencies": {
			"a": {"specifier": "1.0.0", "with": {"p": "1.0.0"}},
			"bb": {"specifier": "1.0.0", "with": {"q": "2.0.0"}},
		}},
	},
	"packages": {
		"a@1.0.0": {"integrity": "sha512-a", "peerDependencies": {"bb": "^1", "p": "^1"}},
		"bb@1.0.0": {"integrity": "sha512-b", "peerDependencies": {"q": "^2"}},
		"p@1.0.0": {"integrity": "sha512-p"},
		"q@2.0.0": {"integrity": "sha512-q"},
	},
}
`
    expect(parseLockfile(v13).importers.get('b')).toEqual(
      new Map([
        ['a', '1.0.0(bb@1.0.0(q@2.0.0))(p@1.0.0)'],
        ['bb', '1.0.0(q@2.0.0)'],
      ]),
    )
  })

  it('a peer some variants bind to an alias, which no version order reads', () => {
    const v13 = `{
	"lockfileVersion": "13.0",
	"projects": { "b": { "dependencies": { "a": "1.0.0" } } },
	"packages": {
		"a@1.0.0": {
			"peerDependencies": { "p": { "below": true } },
			"snapshots": [
				{ "peerDependencies": { "p": { "version": "1.0.0", "below": true } } },
				{ "peerDependencies": { "p": { "version": "npm:q@1.0.0", "below": true } } },
			],
		},
		"p@1.0.0": {},
		"q@1.0.0": {},
	},
}
`
    expect(parseLockfile(v13).importers.get('b')?.has('a')).toBe(true)
  })

  it('the staleness check reads `settings` where v13 keeps it', () => {
    const v13 = `{
	"lockfileVersion": "13.0",
	"settings": {
		"excludeLinksFromLockfile": true,
		"ignoredOptionalDependencies": [
			"is-buffer",
		],
	},
	"projects": {},
	"packages": {},
}
`
    expect(stalenessFacts(v13)).toEqual(['links', 'optional:1:is-buffer'])
    expect(parseLockfile(v13).excludesLinks).toBe(true)
  })
})

describe('vx run with pnpm() over a v13 lockfile', () => {
  let root: string
  const BUILD =
    "export default { tasks: { build: { exec: { command: 'echo built' }, inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true } } }\n"
  const silent = (): Logger =>
    ({
      runStart() {},
      taskStart() {},
      taskStdout() {},
      taskStderr() {},
      taskComplete() {},
      runStatus() {},
      runEnd() {},
      status() {},
    }) as never

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'vx-pnpm-v13-'))
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'root', private: true }),
    )
    await writeFile(
      path.join(root, 'pnpm-workspace.yaml'),
      "packages:\n  - 'apps/*'\n  - 'packages/*'\nlockfile:\n  format: v13\n",
    )
    const manifests: Record<string, object> = {
      'apps/a': { name: 'a', dependencies: { '@w/ui': 'workspace:*' } },
      'apps/b': { name: 'b', dependencies: { '@w/ui': 'workspace:^' } },
      'packages/ui': { name: '@w/ui' },
    }
    for (const [dir, pkg] of Object.entries(manifests)) {
      await mkdir(path.join(root, dir, 'src'), { recursive: true })
      await writeFile(path.join(root, dir, 'package.json'), JSON.stringify(pkg))
      await writeFile(path.join(root, dir, 'src', 'index.js'), `// ${dir}\n`)
      await writeFile(path.join(root, dir, 'vx.config.mjs'), BUILD)
    }
    await mkdir(path.join(root, 'vendor', 'loc'), { recursive: true })
    await writeFile(path.join(root, 'vendor', 'loc', 'package.json'), '{"name":"loc"}')
    await writeFile(path.join(root, 'pnpm-lock.yaml'), CATALOG_ALIAS_FILE_PEERS_V13)
    await Bun.write(
      path.join(root, '.vx/workspace.mjs'),
      localWorkspaceSource(['pnpm()'], `import { pnpm } from ${JSON.stringify(PLUGIN_INDEX)}\n`),
    )
    Bun.spawnSync({ cmd: ['git', 'init', '-q'], cwd: root })
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  const hashes = async (): Promise<Record<string, string>> => {
    const plan = await planRun({ cwd: root, tasks: ['build'], log: silent() })
    return Object.fromEntries(plan.tasks.map((t) => [t.node.id, t.hash]))
  }

  it('a dependency bump re-keys only the projects that reach it', async () => {
    const before = await hashes()
    await writeFile(
      path.join(root, 'pnpm-lock.yaml'),
      CATALOG_ALIAS_FILE_PEERS_V13.replace(
        'sha512-V8AVnmPIICiWpGfm6GLzCR',
        'sha512-XXXXnmPIICiWpGfm6GLzCR',
      ),
    )
    const after = await hashes()
    expect(after['b#build']).not.toBe(before['b#build'])
    expect(after['a#build']).toBe(before['a#build'])
    expect(after['@w/ui#build']).toBe(before['@w/ui#build'])
  })
})

const CATALOG_ALIAS_FILE_PEERS_V13 = `{
	"lockfileVersion": "13.0",

	"settings": {
		"autoInstallPeers": true,
		"excludeLinksFromLockfile": false,
		"catalogs": {
			"default": {
				"is-odd": {
					"specifier": "^3.0.1",
					"version": "3.0.1",
				},
			},
		},
	},

	"projects": {
		".": {},

		"apps/a": {
			"dependencies": {
				"@w/ui": "workspace:*",
				"al": "npm:is-even@1.0.0",
				"is-odd": "catalog:",
				"loc": {
					"specifier": "file:../../vendor/loc",
					"version": "file:vendor/loc",
				},
				"react": "18.3.1",
				"react-dom": "18.3.1",
			},
		},

		"apps/b": {
			"dependencies": {
				"@w/ui": "workspace:^",
				"react": "19.0.0",
				"react-dom": "19.0.0",
				"use-sync-external-store": "1.2.0",
			},
		},

		"packages/ui": {
			"name": "@w/ui",
			"dependencies": {
				"use-sync-external-store": "1.2.0",
			},
			"devDependencies": {
				"react": "18.3.1",
			},
		},
	},

	"packages": {
		"is-buffer@1.1.6": {
			"integrity": "sha512-NcdALwpXkTm5Zvvbk7owOUSvVvBKDgKP5/ewfXEznmQFfs4ZRmanOeKBTjRVjka3QFoN6XJ+9F3USqfHqTaU5w==",
		},

		"is-even@1.0.0": {
			"integrity": "sha512-LEhnkAdJqic4Dbqn58A0y52IXoHWlsueqQkKfMfdEnIYG8A1sm/GHidKkS6yvXlMoRrkM34csHnXQtOqcb+Jzg==",
			"engines": {"node": ">=0.10.0"},
			"dependencies": {
				"is-odd": "0.1.2",
			},
		},

		"is-number@3.0.0": {
			"integrity": "sha512-4cboCqIpliH+mAvFNegjZQ4kgKc3ZUhQVr3HvWbSh5q3WH2v82ct+T2Y1hdU5Gdtorx/cLifQjqCbL7bpznLTg==",
			"engines": {"node": ">=0.10.0"},
			"dependencies": {
				"kind-of": "3.2.2",
			},
		},

		"is-number@6.0.0": {
			"integrity": "sha512-Wu1VHeILBK8KAWJUAiSZQX94GmOE45Rg6/538fKwiloUu21KncEkYGPqob2oSZ5mUT73vLGrHQjKw3KMPwfDzg==",
			"engines": {"node": ">=0.10.0"},
		},

		"is-odd@0.1.2": {
			"integrity": "sha512-Ri7C2K7o5IrUU9UEI8losXJCCD/UtsaIrkR5sxIcFg4xQ9cRJXlWA5DQvTE0yDc0krvSNLsRGXN11UPS6KyfBw==",
			"engines": {"node": ">=0.10.0"},
			"dependencies": {
				"is-number": "3.0.0",
			},
		},

		"is-odd@3.0.1": {
			"integrity": "sha512-CQpnWPrDwmP1+SMHXZhtLtJv90yiyVfluGsX5iNCVkrhQtU3TQHsUWPG9wkdk9Lgd5yNpAg9jQEo90CBaXgWMA==",
			"engines": {"node": ">=4"},
			"dependencies": {
				"is-number": "6.0.0",
			},
		},

		"js-tokens@4.0.0": {
			"integrity": "sha512-RdJUflcE3cUzKiMqQgsCu06FPu9UdIJO0beYbPhHN4k6apgJtifcoCtT9bcxOpYBtpD2kCM6Sbzg4CausW/PKQ==",
		},

		"kind-of@3.2.2": {
			"integrity": "sha512-NOW9QQXMoZGg/oqnVNoNTTIFEIid1627WCffUBJEdMxYApq7mNE7CpzucIPc+ZQg25Phej7IJSmX3hO+oblOtQ==",
			"engines": {"node": ">=0.10.0"},
			"dependencies": {
				"is-buffer": "1.1.6",
			},
		},

		"loc@file:vendor/loc": {
			"specifiers": {
				"dependencies": {
					"is-number": "^6.0.0",
				},
				"manifestSource": "path",
			},
			"dependencies": {
				"is-number": "6.0.0",
			},
		},

		"loose-envify@1.4.0": {
			"integrity": "sha512-lyuxPGr/Wfhrlem2CL/UcnUc1zcqKAImBDzukY7Y5F/yQiNdko6+fRLevlw1HgMySw7f611UIY408EtxRSoK3Q==",
			"hasBin": true,
			"dependencies": {
				"js-tokens": "4.0.0",
			},
		},

		"react-dom@18.3.1": {
			"integrity": "sha512-5m4nQKp+rZRb09LNH59GM4BxTh9251/ylbKIbpe7TpGxfJ+9kv6BLkLBXIjjspbgbnIBNqlI23tRnTWT0snUIw==",
			"peerDependencies": {
				"react": {
					"specifier": "^18.3.1",
					"version": "18.3.1",
				},
			},
			"dependencies": {
				"loose-envify": "1.4.0",
				"scheduler": "0.23.2",
			},
		},

		"react-dom@19.0.0": {
			"integrity": "sha512-4GV5sHFG0e/0AD4X+ySy6UJd3jVl1iNsNHdpad0qhABJ11twS3TTBnseqsKurKcsNqCEFeGL3uLpVChpIO3QfQ==",
			"peerDependencies": {
				"react": {
					"specifier": "^19.0.0",
					"version": "19.0.0",
				},
			},
			"dependencies": {
				"scheduler": "0.25.0",
			},
		},

		"react@18.3.1": {
			"integrity": "sha512-wS+hAgJShR0KhEvPJArfuPVN1+Hz1t0Y6n5jLrGQbkb4urgPE/0Rve+1kMB1v/oWgHgm4WIcV+i7F2pTVj+2iQ==",
			"engines": {"node": ">=0.10.0"},
			"dependencies": {
				"loose-envify": "1.4.0",
			},
		},

		"react@19.0.0": {
			"integrity": "sha512-V8AVnmPIICiWpGfm6GLzCR/W5FXLchHop40W4nXBmdlEceh16rCN8O8LNWm5bh5XUX91fh7KpA+W0TgMKmgTpQ==",
			"engines": {"node": ">=0.10.0"},
		},

		"scheduler@0.23.2": {
			"integrity": "sha512-UOShsPwz7NrMUqhR6t0hWjFduvOzbtv7toDH1/hIrfRNIDBnnBWd0CwJTGvTpngVlmwGCdP9/Zl/tVrDqcuYzQ==",
			"dependencies": {
				"loose-envify": "1.4.0",
			},
		},

		"scheduler@0.25.0": {
			"integrity": "sha512-xFVuu11jh+xcO7JOAGJNOXld8/TcEHK/4CituBUeUb5hqxJLj9YuemAEuvm9gQ/+pgXYfbQuqAkiYu+u7YEsNA==",
		},

		"use-sync-external-store@1.2.0": {
			"integrity": "sha512-eEgnFxGQ1Ife9bzYs6VLi8/4X6CObHMw9Qr9tPY43iKwsPw8xE8+EFsf/2cFZ5S3esXgpWgtSCtLNS41F+sKPA==",
			"peerDependencies": {
				"react": "^16.8.0 || ^17.0.0 || ^18.0.0",
			},
			"snapshots": [
				{
					"peerDependencies": {
						"react": {
							"version": "18.3.1",
						},
					},
				},
				{
					"peerDependencies": {
						"react": {
							"version": "19.0.0",
						},
					},
				},
			],
		},
	},
}
`

const CATALOG_ALIAS_FILE_PEERS_V9 = `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

catalogs:
  default:
    is-odd:
      specifier: ^3.0.1
      version: 3.0.1

importers:

  .: {}

  apps/a:
    dependencies:
      '@w/ui':
        specifier: workspace:*
        version: link:../../packages/ui
      al:
        specifier: npm:is-even@1.0.0
        version: is-even@1.0.0
      is-odd:
        specifier: 'catalog:'
        version: 3.0.1
      loc:
        specifier: file:../../vendor/loc
        version: file:vendor/loc
      react:
        specifier: 18.3.1
        version: 18.3.1
      react-dom:
        specifier: 18.3.1
        version: 18.3.1(react@18.3.1)

  apps/b:
    dependencies:
      '@w/ui':
        specifier: workspace:^
        version: link:../../packages/ui
      react:
        specifier: 19.0.0
        version: 19.0.0
      react-dom:
        specifier: 19.0.0
        version: 19.0.0(react@19.0.0)
      use-sync-external-store:
        specifier: 1.2.0
        version: 1.2.0(react@19.0.0)

  packages/ui:
    dependencies:
      use-sync-external-store:
        specifier: 1.2.0
        version: 1.2.0(react@18.3.1)
    devDependencies:
      react:
        specifier: 18.3.1
        version: 18.3.1

packages:

  is-buffer@1.1.6:
    resolution: {integrity: sha512-NcdALwpXkTm5Zvvbk7owOUSvVvBKDgKP5/ewfXEznmQFfs4ZRmanOeKBTjRVjka3QFoN6XJ+9F3USqfHqTaU5w==}

  is-even@1.0.0:
    resolution: {integrity: sha512-LEhnkAdJqic4Dbqn58A0y52IXoHWlsueqQkKfMfdEnIYG8A1sm/GHidKkS6yvXlMoRrkM34csHnXQtOqcb+Jzg==}
    engines: {node: '>=0.10.0'}

  is-number@3.0.0:
    resolution: {integrity: sha512-4cboCqIpliH+mAvFNegjZQ4kgKc3ZUhQVr3HvWbSh5q3WH2v82ct+T2Y1hdU5Gdtorx/cLifQjqCbL7bpznLTg==}
    engines: {node: '>=0.10.0'}

  is-number@6.0.0:
    resolution: {integrity: sha512-Wu1VHeILBK8KAWJUAiSZQX94GmOE45Rg6/538fKwiloUu21KncEkYGPqob2oSZ5mUT73vLGrHQjKw3KMPwfDzg==}
    engines: {node: '>=0.10.0'}

  is-odd@0.1.2:
    resolution: {integrity: sha512-Ri7C2K7o5IrUU9UEI8losXJCCD/UtsaIrkR5sxIcFg4xQ9cRJXlWA5DQvTE0yDc0krvSNLsRGXN11UPS6KyfBw==}
    engines: {node: '>=0.10.0'}

  is-odd@3.0.1:
    resolution: {integrity: sha512-CQpnWPrDwmP1+SMHXZhtLtJv90yiyVfluGsX5iNCVkrhQtU3TQHsUWPG9wkdk9Lgd5yNpAg9jQEo90CBaXgWMA==}
    engines: {node: '>=4'}

  js-tokens@4.0.0:
    resolution: {integrity: sha512-RdJUflcE3cUzKiMqQgsCu06FPu9UdIJO0beYbPhHN4k6apgJtifcoCtT9bcxOpYBtpD2kCM6Sbzg4CausW/PKQ==}

  kind-of@3.2.2:
    resolution: {integrity: sha512-NOW9QQXMoZGg/oqnVNoNTTIFEIid1627WCffUBJEdMxYApq7mNE7CpzucIPc+ZQg25Phej7IJSmX3hO+oblOtQ==}
    engines: {node: '>=0.10.0'}

  loc@file:vendor/loc:
    resolution: {directory: vendor/loc, type: directory}

  loose-envify@1.4.0:
    resolution: {integrity: sha512-lyuxPGr/Wfhrlem2CL/UcnUc1zcqKAImBDzukY7Y5F/yQiNdko6+fRLevlw1HgMySw7f611UIY408EtxRSoK3Q==}
    hasBin: true

  react-dom@18.3.1:
    resolution: {integrity: sha512-5m4nQKp+rZRb09LNH59GM4BxTh9251/ylbKIbpe7TpGxfJ+9kv6BLkLBXIjjspbgbnIBNqlI23tRnTWT0snUIw==}
    peerDependencies:
      react: ^18.3.1

  react-dom@19.0.0:
    resolution: {integrity: sha512-4GV5sHFG0e/0AD4X+ySy6UJd3jVl1iNsNHdpad0qhABJ11twS3TTBnseqsKurKcsNqCEFeGL3uLpVChpIO3QfQ==}
    peerDependencies:
      react: ^19.0.0

  react@18.3.1:
    resolution: {integrity: sha512-wS+hAgJShR0KhEvPJArfuPVN1+Hz1t0Y6n5jLrGQbkb4urgPE/0Rve+1kMB1v/oWgHgm4WIcV+i7F2pTVj+2iQ==}
    engines: {node: '>=0.10.0'}

  react@19.0.0:
    resolution: {integrity: sha512-V8AVnmPIICiWpGfm6GLzCR/W5FXLchHop40W4nXBmdlEceh16rCN8O8LNWm5bh5XUX91fh7KpA+W0TgMKmgTpQ==}
    engines: {node: '>=0.10.0'}

  scheduler@0.23.2:
    resolution: {integrity: sha512-UOShsPwz7NrMUqhR6t0hWjFduvOzbtv7toDH1/hIrfRNIDBnnBWd0CwJTGvTpngVlmwGCdP9/Zl/tVrDqcuYzQ==}

  scheduler@0.25.0:
    resolution: {integrity: sha512-xFVuu11jh+xcO7JOAGJNOXld8/TcEHK/4CituBUeUb5hqxJLj9YuemAEuvm9gQ/+pgXYfbQuqAkiYu+u7YEsNA==}

  use-sync-external-store@1.2.0:
    resolution: {integrity: sha512-eEgnFxGQ1Ife9bzYs6VLi8/4X6CObHMw9Qr9tPY43iKwsPw8xE8+EFsf/2cFZ5S3esXgpWgtSCtLNS41F+sKPA==}
    peerDependencies:
      react: ^16.8.0 || ^17.0.0 || ^18.0.0

snapshots:

  is-buffer@1.1.6: {}

  is-even@1.0.0:
    dependencies:
      is-odd: 0.1.2

  is-number@3.0.0:
    dependencies:
      kind-of: 3.2.2

  is-number@6.0.0: {}

  is-odd@0.1.2:
    dependencies:
      is-number: 3.0.0

  is-odd@3.0.1:
    dependencies:
      is-number: 6.0.0

  js-tokens@4.0.0: {}

  kind-of@3.2.2:
    dependencies:
      is-buffer: 1.1.6

  loc@file:vendor/loc:
    dependencies:
      is-number: 6.0.0

  loose-envify@1.4.0:
    dependencies:
      js-tokens: 4.0.0

  react-dom@18.3.1(react@18.3.1):
    dependencies:
      loose-envify: 1.4.0
      react: 18.3.1
      scheduler: 0.23.2

  react-dom@19.0.0(react@19.0.0):
    dependencies:
      react: 19.0.0
      scheduler: 0.25.0

  react@18.3.1:
    dependencies:
      loose-envify: 1.4.0

  react@19.0.0: {}

  scheduler@0.23.2:
    dependencies:
      loose-envify: 1.4.0

  scheduler@0.25.0: {}

  use-sync-external-store@1.2.0(react@18.3.1):
    dependencies:
      react: 18.3.1

  use-sync-external-store@1.2.0(react@19.0.0):
    dependencies:
      react: 19.0.0
`

const FIXED_AND_VARYING_PEERS_V13 = `{
	"lockfileVersion": "13.0",

	"settings": {
		"autoInstallPeers": true,
		"excludeLinksFromLockfile": false,
	},

	"projects": {
		".": {},

		"apps/a": {
			"dependencies": {
				"react": "18.2.0",
				"react-redux": "8.1.3",
			},
		},

		"apps/b": {
			"dependencies": {
				"react": "18.3.1",
				"react-redux": "8.1.3",
				"redux": "4.2.1",
			},
			"devDependencies": {
				"@types/react": "18.2.0",
			},
		},
	},

	"packages": {
		"@babel/runtime@7.29.14": {
			"integrity": "sha512-Y5tqevQaUAZhhj82BpYMNC1ssvLQTVAfwKdm8iy8qwmhvC2/CpcAu8OC+QEtjM7pMk7knx83u1Qj8gzkicyelw==",
			"engines": {"node": ">=6.9.0"},
		},

		"@types/hoist-non-react-statics@3.3.7": {
			"integrity": "sha512-PQTyIulDkIDro8P+IHbKCsw7U2xxBYflVzW/FgWdCAePD9xGSidgA76/GeJ6lBKoblyhf9pBY763gbrN+1dI8g==",
			"peerDependencies": {
				"@types/react": {
					"specifier": "*",
					"version": "18.2.0",
				},
			},
			"dependencies": {
				"hoist-non-react-statics": "3.3.2",
			},
		},

		"@types/prop-types@15.7.15": {
			"integrity": "sha512-F6bEyamV9jKGAFBEmlQnesRPGOQqS2+Uwi0Em15xenOxHaf2hv6L8YCVn3rPdPJOiJfPiCnLIRyvwVaqMY3MIw==",
		},

		"@types/react@18.2.0": {
			"integrity": "sha512-0FLj93y5USLHdnhIhABk83rm8XEGA7kH3cr+YUlvxoUGp1xNt/DINUMvqPxLyOQMzLmZe8i4RTHbvb8MC7NmrA==",
			"dependencies": {
				"@types/prop-types": "15.7.15",
				"@types/scheduler": "0.28.0",
				"csstype": "3.2.4",
			},
		},

		"@types/scheduler@0.28.0": {
			"integrity": "sha512-WuK7EQ0YBvNbYwanHo+x3kixrg10+7Ak4rmYmy1dYo3l4FCh0XWeoq/SdqQamKA5wShXse8WRhh0Tt1czTAuTQ==",
		},

		"@types/use-sync-external-store@0.0.3": {
			"integrity": "sha512-EwmlvuaxPNej9+T4v5AuBPJa2x2UOJVdjCtDHgcDqitUeOtjnJKJ+apYjVcAoBEMjKW1VVFGZLUb5+qqa09XFA==",
		},

		"csstype@3.2.4": {
			"integrity": "sha512-PoKaoPzQapnEoqUSnHx1u6W6ku8CVEgKsnpmmzU3m1nwkidpPBQ8V/Zq2+bWNrsOKoKLwTGdbx6xF7BXP1zLVQ==",
		},

		"hoist-non-react-statics@3.3.2": {
			"integrity": "sha512-/gGivxi8JPKWNm/W0jSmzcMPpfpPLc3dY/6GxhX2hQ9iGj3aDfklV4ET7NjKpSinLpJ5vafa9iiGIEZg10SfBw==",
			"dependencies": {
				"react-is": "16.13.1",
			},
		},

		"js-tokens@4.0.0": {
			"integrity": "sha512-RdJUflcE3cUzKiMqQgsCu06FPu9UdIJO0beYbPhHN4k6apgJtifcoCtT9bcxOpYBtpD2kCM6Sbzg4CausW/PKQ==",
		},

		"loose-envify@1.4.0": {
			"integrity": "sha512-lyuxPGr/Wfhrlem2CL/UcnUc1zcqKAImBDzukY7Y5F/yQiNdko6+fRLevlw1HgMySw7f611UIY408EtxRSoK3Q==",
			"hasBin": true,
			"dependencies": {
				"js-tokens": "4.0.0",
			},
		},

		"react-is@16.13.1": {
			"integrity": "sha512-24e6ynE2H+OKt4kqsOvNd8kBpV65zoxbA4BVsEOB3ARVWQki/DHzaUoC5KuON/BiccDaCCTZBuOcfZs70kR8bQ==",
		},

		"react-is@18.3.1": {
			"integrity": "sha512-/LLMVyas0ljjAtoYiPqYiL8VWXzUUdThrmU5+n20DZv+a+ClRoevUzw5JxU+Ieh5/c87ytoTBV9G1FiKfNJdmg==",
		},

		"react-redux@8.1.3": {
			"integrity": "sha512-n0ZrutD7DaX/j9VscF+uTALI3oUPa/pO4Z3soOBIjuRn/FzVu6aehhysxZCLi6y7duMf52WNZGMl7CtuK5EnRw==",
			"peerDependencies": {
				"@types/react": {
					"specifier": "^16.8 || ^17.0 || ^18.0",
					"version": "18.2.0",
					"optional": true,
				},
				"@types/react-dom": {
					"specifier": "^16.8 || ^17.0 || ^18.0",
					"optional": true,
				},
				"react": "^16.8 || ^17.0 || ^18.0",
				"react-dom": {
					"specifier": "^16.8 || ^17.0 || ^18.0",
					"optional": true,
				},
				"react-native": {
					"specifier": ">=0.59",
					"optional": true,
				},
				"redux": {
					"specifier": "^4 || ^5.0.0-beta.0",
					"version": "4.2.1",
					"optional": true,
				},
			},
			"dependencies": {
				"@babel/runtime": "7.29.14",
				"@types/hoist-non-react-statics": "3.3.7",
				"@types/use-sync-external-store": "0.0.3",
				"hoist-non-react-statics": "3.3.2",
				"react-is": "18.3.1",
				"use-sync-external-store": "1.7.0",
			},
			"snapshots": [
				{
					"peerDependencies": {
						"react": {
							"version": "18.2.0",
						},
					},
				},
				{
					"peerDependencies": {
						"react": {
							"version": "18.3.1",
						},
					},
				},
			],
		},

		"react@18.2.0": {
			"integrity": "sha512-/3IjMdb2L9QbBdWiW5e3P2/npwMBaU9mHCSCUzNln0ZCYbcfTsGbTJrU/kGemdH2IWmB2ioZ+zkxtmq6g09fGQ==",
			"engines": {"node": ">=0.10.0"},
			"dependencies": {
				"loose-envify": "1.4.0",
			},
		},

		"react@18.3.1": {
			"integrity": "sha512-wS+hAgJShR0KhEvPJArfuPVN1+Hz1t0Y6n5jLrGQbkb4urgPE/0Rve+1kMB1v/oWgHgm4WIcV+i7F2pTVj+2iQ==",
			"engines": {"node": ">=0.10.0"},
			"dependencies": {
				"loose-envify": "1.4.0",
			},
		},

		"redux@4.2.1": {
			"integrity": "sha512-LAUYz4lc+Do8/g7aeRa8JkyDErK6ekstQaqWQrNRW//MY1TvCEpMtpTWvlQ+FPbWCx+Xixu/6SHt5N0HR+SB4w==",
			"dependencies": {
				"@babel/runtime": "7.29.14",
			},
		},

		"use-sync-external-store@1.7.0": {
			"integrity": "sha512-6L+EeigHMQhdaIPNIFUKwfWJSwWFQ8gJbJ2DLOs5sDIegTwR9fRxvnM3uciHKjIZhFz+KAv2emhWMRvDmMcY8A==",
			"peerDependencies": {
				"react": "^16.8.0 || ^17.0.0 || ^18.0.0 || ^19.0.0",
			},
			"snapshots": [
				{
					"peerDependencies": {
						"react": {
							"version": "18.2.0",
						},
					},
				},
				{
					"peerDependencies": {
						"react": {
							"version": "18.3.1",
						},
					},
				},
			],
		},
	},
}
`

const FIXED_AND_VARYING_PEERS_V9 = `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

importers:

  .: {}

  apps/a:
    dependencies:
      react:
        specifier: 18.2.0
        version: 18.2.0
      react-redux:
        specifier: 8.1.3
        version: 8.1.3(@types/react@18.2.0)(react@18.2.0)(redux@4.2.1)

  apps/b:
    dependencies:
      react:
        specifier: 18.3.1
        version: 18.3.1
      react-redux:
        specifier: 8.1.3
        version: 8.1.3(@types/react@18.2.0)(react@18.3.1)(redux@4.2.1)
      redux:
        specifier: 4.2.1
        version: 4.2.1
    devDependencies:
      '@types/react':
        specifier: 18.2.0
        version: 18.2.0

packages:

  '@babel/runtime@7.29.14':
    resolution: {integrity: sha512-Y5tqevQaUAZhhj82BpYMNC1ssvLQTVAfwKdm8iy8qwmhvC2/CpcAu8OC+QEtjM7pMk7knx83u1Qj8gzkicyelw==}
    engines: {node: '>=6.9.0'}

  '@types/hoist-non-react-statics@3.3.7':
    resolution: {integrity: sha512-PQTyIulDkIDro8P+IHbKCsw7U2xxBYflVzW/FgWdCAePD9xGSidgA76/GeJ6lBKoblyhf9pBY763gbrN+1dI8g==}
    peerDependencies:
      '@types/react': '*'

  '@types/prop-types@15.7.15':
    resolution: {integrity: sha512-F6bEyamV9jKGAFBEmlQnesRPGOQqS2+Uwi0Em15xenOxHaf2hv6L8YCVn3rPdPJOiJfPiCnLIRyvwVaqMY3MIw==}

  '@types/react@18.2.0':
    resolution: {integrity: sha512-0FLj93y5USLHdnhIhABk83rm8XEGA7kH3cr+YUlvxoUGp1xNt/DINUMvqPxLyOQMzLmZe8i4RTHbvb8MC7NmrA==}

  '@types/scheduler@0.28.0':
    resolution: {integrity: sha512-WuK7EQ0YBvNbYwanHo+x3kixrg10+7Ak4rmYmy1dYo3l4FCh0XWeoq/SdqQamKA5wShXse8WRhh0Tt1czTAuTQ==}

  '@types/use-sync-external-store@0.0.3':
    resolution: {integrity: sha512-EwmlvuaxPNej9+T4v5AuBPJa2x2UOJVdjCtDHgcDqitUeOtjnJKJ+apYjVcAoBEMjKW1VVFGZLUb5+qqa09XFA==}

  csstype@3.2.4:
    resolution: {integrity: sha512-PoKaoPzQapnEoqUSnHx1u6W6ku8CVEgKsnpmmzU3m1nwkidpPBQ8V/Zq2+bWNrsOKoKLwTGdbx6xF7BXP1zLVQ==}

  hoist-non-react-statics@3.3.2:
    resolution: {integrity: sha512-/gGivxi8JPKWNm/W0jSmzcMPpfpPLc3dY/6GxhX2hQ9iGj3aDfklV4ET7NjKpSinLpJ5vafa9iiGIEZg10SfBw==}

  js-tokens@4.0.0:
    resolution: {integrity: sha512-RdJUflcE3cUzKiMqQgsCu06FPu9UdIJO0beYbPhHN4k6apgJtifcoCtT9bcxOpYBtpD2kCM6Sbzg4CausW/PKQ==}

  loose-envify@1.4.0:
    resolution: {integrity: sha512-lyuxPGr/Wfhrlem2CL/UcnUc1zcqKAImBDzukY7Y5F/yQiNdko6+fRLevlw1HgMySw7f611UIY408EtxRSoK3Q==}
    hasBin: true

  react-is@16.13.1:
    resolution: {integrity: sha512-24e6ynE2H+OKt4kqsOvNd8kBpV65zoxbA4BVsEOB3ARVWQki/DHzaUoC5KuON/BiccDaCCTZBuOcfZs70kR8bQ==}

  react-is@18.3.1:
    resolution: {integrity: sha512-/LLMVyas0ljjAtoYiPqYiL8VWXzUUdThrmU5+n20DZv+a+ClRoevUzw5JxU+Ieh5/c87ytoTBV9G1FiKfNJdmg==}

  react-redux@8.1.3:
    resolution: {integrity: sha512-n0ZrutD7DaX/j9VscF+uTALI3oUPa/pO4Z3soOBIjuRn/FzVu6aehhysxZCLi6y7duMf52WNZGMl7CtuK5EnRw==}
    peerDependencies:
      '@types/react': ^16.8 || ^17.0 || ^18.0
      '@types/react-dom': ^16.8 || ^17.0 || ^18.0
      react: ^16.8 || ^17.0 || ^18.0
      react-dom: ^16.8 || ^17.0 || ^18.0
      react-native: '>=0.59'
      redux: ^4 || ^5.0.0-beta.0
    peerDependenciesMeta:
      '@types/react':
        optional: true
      '@types/react-dom':
        optional: true
      react-dom:
        optional: true
      react-native:
        optional: true
      redux:
        optional: true

  react@18.2.0:
    resolution: {integrity: sha512-/3IjMdb2L9QbBdWiW5e3P2/npwMBaU9mHCSCUzNln0ZCYbcfTsGbTJrU/kGemdH2IWmB2ioZ+zkxtmq6g09fGQ==}
    engines: {node: '>=0.10.0'}

  react@18.3.1:
    resolution: {integrity: sha512-wS+hAgJShR0KhEvPJArfuPVN1+Hz1t0Y6n5jLrGQbkb4urgPE/0Rve+1kMB1v/oWgHgm4WIcV+i7F2pTVj+2iQ==}
    engines: {node: '>=0.10.0'}

  redux@4.2.1:
    resolution: {integrity: sha512-LAUYz4lc+Do8/g7aeRa8JkyDErK6ekstQaqWQrNRW//MY1TvCEpMtpTWvlQ+FPbWCx+Xixu/6SHt5N0HR+SB4w==}

  use-sync-external-store@1.7.0:
    resolution: {integrity: sha512-6L+EeigHMQhdaIPNIFUKwfWJSwWFQ8gJbJ2DLOs5sDIegTwR9fRxvnM3uciHKjIZhFz+KAv2emhWMRvDmMcY8A==}
    peerDependencies:
      react: ^16.8.0 || ^17.0.0 || ^18.0.0 || ^19.0.0

snapshots:

  '@babel/runtime@7.29.14': {}

  '@types/hoist-non-react-statics@3.3.7(@types/react@18.2.0)':
    dependencies:
      '@types/react': 18.2.0
      hoist-non-react-statics: 3.3.2

  '@types/prop-types@15.7.15': {}

  '@types/react@18.2.0':
    dependencies:
      '@types/prop-types': 15.7.15
      '@types/scheduler': 0.28.0
      csstype: 3.2.4

  '@types/scheduler@0.28.0': {}

  '@types/use-sync-external-store@0.0.3': {}

  csstype@3.2.4: {}

  hoist-non-react-statics@3.3.2:
    dependencies:
      react-is: 16.13.1

  js-tokens@4.0.0: {}

  loose-envify@1.4.0:
    dependencies:
      js-tokens: 4.0.0

  react-is@16.13.1: {}

  react-is@18.3.1: {}

  react-redux@8.1.3(@types/react@18.2.0)(react@18.2.0)(redux@4.2.1):
    dependencies:
      '@babel/runtime': 7.29.14
      '@types/hoist-non-react-statics': 3.3.7(@types/react@18.2.0)
      '@types/use-sync-external-store': 0.0.3
      hoist-non-react-statics: 3.3.2
      react: 18.2.0
      react-is: 18.3.1
      use-sync-external-store: 1.7.0(react@18.2.0)
    optionalDependencies:
      '@types/react': 18.2.0
      redux: 4.2.1

  react-redux@8.1.3(@types/react@18.2.0)(react@18.3.1)(redux@4.2.1):
    dependencies:
      '@babel/runtime': 7.29.14
      '@types/hoist-non-react-statics': 3.3.7(@types/react@18.2.0)
      '@types/use-sync-external-store': 0.0.3
      hoist-non-react-statics: 3.3.2
      react: 18.3.1
      react-is: 18.3.1
      use-sync-external-store: 1.7.0(react@18.3.1)
    optionalDependencies:
      '@types/react': 18.2.0
      redux: 4.2.1

  react@18.2.0:
    dependencies:
      loose-envify: 1.4.0

  react@18.3.1:
    dependencies:
      loose-envify: 1.4.0

  redux@4.2.1:
    dependencies:
      '@babel/runtime': 7.29.14

  use-sync-external-store@1.7.0(react@18.2.0):
    dependencies:
      react: 18.2.0

  use-sync-external-store@1.7.0(react@18.3.1):
    dependencies:
      react: 18.3.1
`

const OVERRIDE_TARBALL_LINK_INJECTED_V13 = `{
	"lockfileVersion": "13.0",

	"settings": {
		"autoInstallPeers": true,
		"excludeLinksFromLockfile": false,
		"overrides": {
			"is-number@3": "3.0.0",
		},
	},

	"projects": {
		".": {},

		"apps/a": {
			"dependencies": {
				"is-even": "1.0.0",
				"lib": "workspace:*",
				"outside": "link:../../outside",
				"tg": {
					"specifier": "file:../../vendor/tg.tgz",
					"version": "file:vendor/tg.tgz",
				},
			},
			"dependenciesMeta": {
				"lib": {
					"injected": true,
				},
			},
			"devDependencies": {
				"kind-of": "3.2.2",
			},
			"optionalDependencies": {
				"is-buffer": "1.1.6",
			},
		},

		"packages/lib": {
			"name": "lib",
			"dependencies": {
				"is-odd": "0.1.2",
			},
		},
	},

	"packages": {
		"is-buffer@1.1.6": {
			"integrity": "sha512-NcdALwpXkTm5Zvvbk7owOUSvVvBKDgKP5/ewfXEznmQFfs4ZRmanOeKBTjRVjka3QFoN6XJ+9F3USqfHqTaU5w==",
		},

		"is-even@1.0.0": {
			"integrity": "sha512-LEhnkAdJqic4Dbqn58A0y52IXoHWlsueqQkKfMfdEnIYG8A1sm/GHidKkS6yvXlMoRrkM34csHnXQtOqcb+Jzg==",
			"engines": {"node": ">=0.10.0"},
			"dependencies": {
				"is-odd": "0.1.2",
			},
		},

		"is-number@3.0.0": {
			"integrity": "sha512-4cboCqIpliH+mAvFNegjZQ4kgKc3ZUhQVr3HvWbSh5q3WH2v82ct+T2Y1hdU5Gdtorx/cLifQjqCbL7bpznLTg==",
			"engines": {"node": ">=0.10.0"},
			"dependencies": {
				"kind-of": "3.2.2",
			},
		},

		"is-odd@0.1.2": {
			"integrity": "sha512-Ri7C2K7o5IrUU9UEI8losXJCCD/UtsaIrkR5sxIcFg4xQ9cRJXlWA5DQvTE0yDc0krvSNLsRGXN11UPS6KyfBw==",
			"engines": {"node": ">=0.10.0"},
			"dependencies": {
				"is-number": "3.0.0",
			},
		},

		"kind-of@3.2.2": {
			"integrity": "sha512-NOW9QQXMoZGg/oqnVNoNTTIFEIid1627WCffUBJEdMxYApq7mNE7CpzucIPc+ZQg25Phej7IJSmX3hO+oblOtQ==",
			"engines": {"node": ">=0.10.0"},
			"dependencies": {
				"is-buffer": "1.1.6",
			},
		},

		"tg@file:vendor/tg.tgz": {
			"resolution": {"tarball": "file:vendor/tg.tgz"},
			"integrity": "sha512-fUAaKgSGFnfzqQAkwjP18tmoakTjOM1cGKf63Q/k0DkWt9qVXGc6XtHTsctvnYvz4UzpCQDiFiZuk8gOwnrfPQ==",
			"version": "1.0.0",
		},
	},
}
`

const OVERRIDE_TARBALL_LINK_INJECTED_V9 = `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

overrides:
  is-number@3: 3.0.0

importers:

  .: {}

  apps/a:
    dependencies:
      is-even:
        specifier: 1.0.0
        version: 1.0.0
      lib:
        specifier: workspace:*
        version: link:../../packages/lib
      outside:
        specifier: link:../../outside
        version: link:../../outside
      tg:
        specifier: file:../../vendor/tg.tgz
        version: file:vendor/tg.tgz
    dependenciesMeta:
      lib:
        injected: true
    devDependencies:
      kind-of:
        specifier: 3.2.2
        version: 3.2.2
    optionalDependencies:
      is-buffer:
        specifier: 1.1.6
        version: 1.1.6

  packages/lib:
    dependencies:
      is-odd:
        specifier: 0.1.2
        version: 0.1.2

packages:

  is-buffer@1.1.6:
    resolution: {integrity: sha512-NcdALwpXkTm5Zvvbk7owOUSvVvBKDgKP5/ewfXEznmQFfs4ZRmanOeKBTjRVjka3QFoN6XJ+9F3USqfHqTaU5w==}

  is-even@1.0.0:
    resolution: {integrity: sha512-LEhnkAdJqic4Dbqn58A0y52IXoHWlsueqQkKfMfdEnIYG8A1sm/GHidKkS6yvXlMoRrkM34csHnXQtOqcb+Jzg==}
    engines: {node: '>=0.10.0'}

  is-number@3.0.0:
    resolution: {integrity: sha512-4cboCqIpliH+mAvFNegjZQ4kgKc3ZUhQVr3HvWbSh5q3WH2v82ct+T2Y1hdU5Gdtorx/cLifQjqCbL7bpznLTg==}
    engines: {node: '>=0.10.0'}

  is-odd@0.1.2:
    resolution: {integrity: sha512-Ri7C2K7o5IrUU9UEI8losXJCCD/UtsaIrkR5sxIcFg4xQ9cRJXlWA5DQvTE0yDc0krvSNLsRGXN11UPS6KyfBw==}
    engines: {node: '>=0.10.0'}

  kind-of@3.2.2:
    resolution: {integrity: sha512-NOW9QQXMoZGg/oqnVNoNTTIFEIid1627WCffUBJEdMxYApq7mNE7CpzucIPc+ZQg25Phej7IJSmX3hO+oblOtQ==}
    engines: {node: '>=0.10.0'}

  tg@file:vendor/tg.tgz:
    resolution: {integrity: sha512-fUAaKgSGFnfzqQAkwjP18tmoakTjOM1cGKf63Q/k0DkWt9qVXGc6XtHTsctvnYvz4UzpCQDiFiZuk8gOwnrfPQ==, tarball: file:vendor/tg.tgz}
    version: 1.0.0

snapshots:

  is-buffer@1.1.6: {}

  is-even@1.0.0:
    dependencies:
      is-odd: 0.1.2

  is-number@3.0.0:
    dependencies:
      kind-of: 3.2.2

  is-odd@0.1.2:
    dependencies:
      is-number: 3.0.0

  kind-of@3.2.2:
    dependencies:
      is-buffer: 1.1.6

  tg@file:vendor/tg.tgz: {}
`

const BELOW_PEER_PATCH_NAMED_CATALOG_V13 = `{
	"lockfileVersion": "13.0",

	"settings": {
		"autoInstallPeers": true,
		"excludeLinksFromLockfile": false,
		"catalogs": {
			"odd": {
				"is-odd": "3.0.1",
			},
		},
		"patchedDependencies": {
			"is-odd@3.0.1": "dfecd5118010d4e1a15e79bf77ba019b903176b335a94906e574da919afaf25f",
		},
	},

	"projects": {
		".": {},

		"apps/a": {
			"dependencies": {
				"@eslint/config-array": "0.18.0",
				"is-odd": "catalog:odd",
				"supports-color": "7.2.0",
			},
		},
	},

	"packages": {
		"@eslint/config-array@0.18.0": {
			"integrity": "sha512-fTxvnS1sRMu3+JjXwJG0j/i4RT9u4qJ+lqS/yCGap4lH4zZGzQ7tu+xZqQmcMZq5OBZDL4QRxQzRjkWcGt8IVw==",
			"engines": {"node": "^18.18.0 || ^20.9.0 || >=21.1.0"},
			"peerDependencies": {
				"supports-color": {
					"version": "7.2.0",
					"below": true,
				},
			},
			"dependencies": {
				"@eslint/object-schema": "2.1.7",
				"debug": "4.4.3",
				"minimatch": "3.1.5",
			},
		},

		"@eslint/object-schema@2.1.7": {
			"integrity": "sha512-VtAOaymWVfZcmZbp6E2mympDIHvyjXs/12LqWYjVw6qjrfF+VK+fyG33kChz3nnK+SU5/NeHOqrTEHS8sXO3OA==",
			"engines": {"node": "^18.18.0 || ^20.9.0 || >=21.1.0"},
		},

		"balanced-match@1.0.2": {
			"integrity": "sha512-3oSeUO0TMV67hN1AmbXsK4yaqU7tjiHlbxRDZOpH0KW9+CeX4bRAaX0Anxt0tx2MrpRpWwQaPwIlISEJhYU5Pw==",
		},

		"brace-expansion@1.1.22": {
			"integrity": "sha512-CKLDTuSsN0+r1ThM0WkzzBI7dnPI6xEGfa/JnVYIK9JNBA1N1NyPwXVHor//NKD/y3sDxp764sZdLhFK7pH8XQ==",
			"dependencies": {
				"balanced-match": "1.0.2",
				"concat-map": "0.0.1",
			},
		},

		"concat-map@0.0.1": {
			"integrity": "sha512-/Srv4dswyQNBfohGpz9o6Yb3Gz3SrUDqBH5rTuhGR7ahtlbYKnVxw2bCFMRljaA7EXHaXZ8wsHdodFvbkhKmqg==",
		},

		"debug@4.4.3": {
			"integrity": "sha512-RGwwWnwQvkVfavKVt22FGLw+xYSdzARwm0ru6DhTVA3umU5hZc28V3kO4stgYryrTlLpuvgI9GiijltAjNbcqA==",
			"engines": {"node": ">=6.0"},
			"peerDependencies": {
				"supports-color": {
					"specifier": "*",
					"version": "7.2.0",
					"optional": true,
				},
			},
			"dependencies": {
				"ms": "2.1.3",
			},
		},

		"has-flag@4.0.0": {
			"integrity": "sha512-EykJT/Q1KjTWctppgIAgfSO0tKVuZUjhgMr17kqTumMl6Afv3EISleU7qZUzoXDFTAHTDC4NOoG/ZxU3EvlMPQ==",
			"engines": {"node": ">=8"},
		},

		"is-number@6.0.0": {
			"integrity": "sha512-Wu1VHeILBK8KAWJUAiSZQX94GmOE45Rg6/538fKwiloUu21KncEkYGPqob2oSZ5mUT73vLGrHQjKw3KMPwfDzg==",
			"engines": {"node": ">=0.10.0"},
		},

		"is-odd@3.0.1": {
			"integrity": "sha512-CQpnWPrDwmP1+SMHXZhtLtJv90yiyVfluGsX5iNCVkrhQtU3TQHsUWPG9wkdk9Lgd5yNpAg9jQEo90CBaXgWMA==",
			"engines": {"node": ">=4"},
			"dependencies": {
				"is-number": "6.0.0",
			},
		},

		"minimatch@3.1.5": {
			"integrity": "sha512-VgjWUsnnT6n+NUk6eZq77zeFdpW2LWDzP6zFGrCbHXiYNul5Dzqk2HHQ5uFH2DNW5Xbp8+jVzaeNt94ssEEl4w==",
			"dependencies": {
				"brace-expansion": "1.1.22",
			},
		},

		"ms@2.1.3": {
			"integrity": "sha512-6FlzubTLZG3J2a/NVCAleEhjzq5oxgHyaCU9yYXvcLsvoVaHJq/s5xXI6/XXP6tz7R9xAOtHnSO/tXtF3WRTlA==",
		},

		"supports-color@7.2.0": {
			"integrity": "sha512-qpCAvRl9stuOHveKsn7HncJRvv501qIacKzQlO/+Lwxc9+0q2wLyv4Dfvt80/DPn2pqOBsJdDiogXGR9+OvwRw==",
			"engines": {"node": ">=8"},
			"dependencies": {
				"has-flag": "4.0.0",
			},
		},
	},
}
`

const BELOW_PEER_PATCH_NAMED_CATALOG_V9 = `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

catalogs:
  odd:
    is-odd:
      specifier: 3.0.1
      version: 3.0.1

patchedDependencies:
  is-odd@3.0.1: dfecd5118010d4e1a15e79bf77ba019b903176b335a94906e574da919afaf25f

importers:

  .: {}

  apps/a:
    dependencies:
      '@eslint/config-array':
        specifier: 0.18.0
        version: 0.18.0(supports-color@7.2.0)
      is-odd:
        specifier: catalog:odd
        version: 3.0.1(patch_hash=dfecd5118010d4e1a15e79bf77ba019b903176b335a94906e574da919afaf25f)
      supports-color:
        specifier: 7.2.0
        version: 7.2.0

packages:

  '@eslint/config-array@0.18.0':
    resolution: {integrity: sha512-fTxvnS1sRMu3+JjXwJG0j/i4RT9u4qJ+lqS/yCGap4lH4zZGzQ7tu+xZqQmcMZq5OBZDL4QRxQzRjkWcGt8IVw==}
    engines: {node: ^18.18.0 || ^20.9.0 || >=21.1.0}

  '@eslint/object-schema@2.1.7':
    resolution: {integrity: sha512-VtAOaymWVfZcmZbp6E2mympDIHvyjXs/12LqWYjVw6qjrfF+VK+fyG33kChz3nnK+SU5/NeHOqrTEHS8sXO3OA==}
    engines: {node: ^18.18.0 || ^20.9.0 || >=21.1.0}

  balanced-match@1.0.2:
    resolution: {integrity: sha512-3oSeUO0TMV67hN1AmbXsK4yaqU7tjiHlbxRDZOpH0KW9+CeX4bRAaX0Anxt0tx2MrpRpWwQaPwIlISEJhYU5Pw==}

  brace-expansion@1.1.22:
    resolution: {integrity: sha512-CKLDTuSsN0+r1ThM0WkzzBI7dnPI6xEGfa/JnVYIK9JNBA1N1NyPwXVHor//NKD/y3sDxp764sZdLhFK7pH8XQ==}

  concat-map@0.0.1:
    resolution: {integrity: sha512-/Srv4dswyQNBfohGpz9o6Yb3Gz3SrUDqBH5rTuhGR7ahtlbYKnVxw2bCFMRljaA7EXHaXZ8wsHdodFvbkhKmqg==}

  debug@4.4.3:
    resolution: {integrity: sha512-RGwwWnwQvkVfavKVt22FGLw+xYSdzARwm0ru6DhTVA3umU5hZc28V3kO4stgYryrTlLpuvgI9GiijltAjNbcqA==}
    engines: {node: '>=6.0'}
    peerDependencies:
      supports-color: '*'
    peerDependenciesMeta:
      supports-color:
        optional: true

  has-flag@4.0.0:
    resolution: {integrity: sha512-EykJT/Q1KjTWctppgIAgfSO0tKVuZUjhgMr17kqTumMl6Afv3EISleU7qZUzoXDFTAHTDC4NOoG/ZxU3EvlMPQ==}
    engines: {node: '>=8'}

  is-number@6.0.0:
    resolution: {integrity: sha512-Wu1VHeILBK8KAWJUAiSZQX94GmOE45Rg6/538fKwiloUu21KncEkYGPqob2oSZ5mUT73vLGrHQjKw3KMPwfDzg==}
    engines: {node: '>=0.10.0'}

  is-odd@3.0.1:
    resolution: {integrity: sha512-CQpnWPrDwmP1+SMHXZhtLtJv90yiyVfluGsX5iNCVkrhQtU3TQHsUWPG9wkdk9Lgd5yNpAg9jQEo90CBaXgWMA==}
    engines: {node: '>=4'}

  minimatch@3.1.5:
    resolution: {integrity: sha512-VgjWUsnnT6n+NUk6eZq77zeFdpW2LWDzP6zFGrCbHXiYNul5Dzqk2HHQ5uFH2DNW5Xbp8+jVzaeNt94ssEEl4w==}

  ms@2.1.3:
    resolution: {integrity: sha512-6FlzubTLZG3J2a/NVCAleEhjzq5oxgHyaCU9yYXvcLsvoVaHJq/s5xXI6/XXP6tz7R9xAOtHnSO/tXtF3WRTlA==}

  supports-color@7.2.0:
    resolution: {integrity: sha512-qpCAvRl9stuOHveKsn7HncJRvv501qIacKzQlO/+Lwxc9+0q2wLyv4Dfvt80/DPn2pqOBsJdDiogXGR9+OvwRw==}
    engines: {node: '>=8'}

snapshots:

  '@eslint/config-array@0.18.0(supports-color@7.2.0)':
    dependencies:
      '@eslint/object-schema': 2.1.7
      debug: 4.4.3(supports-color@7.2.0)
      minimatch: 3.1.5
    transitivePeerDependencies:
      - supports-color

  '@eslint/object-schema@2.1.7': {}

  balanced-match@1.0.2: {}

  brace-expansion@1.1.22:
    dependencies:
      balanced-match: 1.0.2
      concat-map: 0.0.1

  concat-map@0.0.1: {}

  debug@4.4.3(supports-color@7.2.0):
    dependencies:
      ms: 2.1.3
    optionalDependencies:
      supports-color: 7.2.0

  has-flag@4.0.0: {}

  is-number@6.0.0: {}

  is-odd@3.0.1(patch_hash=dfecd5118010d4e1a15e79bf77ba019b903176b335a94906e574da919afaf25f):
    dependencies:
      is-number: 6.0.0

  minimatch@3.1.5:
    dependencies:
      brace-expansion: 1.1.22

  ms@2.1.3: {}

  supports-color@7.2.0:
    dependencies:
      has-flag: 4.0.0
`

const CATALOG_NPM_ALIAS_V13 = `{
	"lockfileVersion": "13.0",

	"settings": {
		"autoInstallPeers": true,
		"excludeLinksFromLockfile": false,
		"catalogs": {
			"default": {
				"al": {
					"specifier": "npm:is-odd@^3.0.1",
					"version": "3.0.1",
				},
			},
		},
	},

	"projects": {
		".": {},

		"apps/a": {
			"dependencies": {
				"al": "catalog:",
			},
		},

		"apps/b": {
			"dependencies": {
				"is-even": "1.0.0",
			},
		},
	},

	"packages": {
		"is-buffer@1.1.6": {
			"integrity": "sha512-NcdALwpXkTm5Zvvbk7owOUSvVvBKDgKP5/ewfXEznmQFfs4ZRmanOeKBTjRVjka3QFoN6XJ+9F3USqfHqTaU5w==",
		},

		"is-even@1.0.0": {
			"integrity": "sha512-LEhnkAdJqic4Dbqn58A0y52IXoHWlsueqQkKfMfdEnIYG8A1sm/GHidKkS6yvXlMoRrkM34csHnXQtOqcb+Jzg==",
			"engines": {"node": ">=0.10.0"},
			"dependencies": {
				"is-odd": "0.1.2",
			},
		},

		"is-number@3.0.0": {
			"integrity": "sha512-4cboCqIpliH+mAvFNegjZQ4kgKc3ZUhQVr3HvWbSh5q3WH2v82ct+T2Y1hdU5Gdtorx/cLifQjqCbL7bpznLTg==",
			"engines": {"node": ">=0.10.0"},
			"dependencies": {
				"kind-of": "3.2.2",
			},
		},

		"is-number@6.0.0": {
			"integrity": "sha512-Wu1VHeILBK8KAWJUAiSZQX94GmOE45Rg6/538fKwiloUu21KncEkYGPqob2oSZ5mUT73vLGrHQjKw3KMPwfDzg==",
			"engines": {"node": ">=0.10.0"},
		},

		"is-odd@0.1.2": {
			"integrity": "sha512-Ri7C2K7o5IrUU9UEI8losXJCCD/UtsaIrkR5sxIcFg4xQ9cRJXlWA5DQvTE0yDc0krvSNLsRGXN11UPS6KyfBw==",
			"engines": {"node": ">=0.10.0"},
			"dependencies": {
				"is-number": "3.0.0",
			},
		},

		"is-odd@3.0.1": {
			"integrity": "sha512-CQpnWPrDwmP1+SMHXZhtLtJv90yiyVfluGsX5iNCVkrhQtU3TQHsUWPG9wkdk9Lgd5yNpAg9jQEo90CBaXgWMA==",
			"engines": {"node": ">=4"},
			"dependencies": {
				"is-number": "6.0.0",
			},
		},

		"kind-of@3.2.2": {
			"integrity": "sha512-NOW9QQXMoZGg/oqnVNoNTTIFEIid1627WCffUBJEdMxYApq7mNE7CpzucIPc+ZQg25Phej7IJSmX3hO+oblOtQ==",
			"engines": {"node": ">=0.10.0"},
			"dependencies": {
				"is-buffer": "1.1.6",
			},
		},
	},
}
`

const CATALOG_NPM_ALIAS_V9 = `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

catalogs:
  default:
    al:
      specifier: npm:is-odd@^3.0.1
      version: 3.0.1

importers:

  .: {}

  apps/a:
    dependencies:
      al:
        specifier: 'catalog:'
        version: is-odd@3.0.1

  apps/b:
    dependencies:
      is-even:
        specifier: 1.0.0
        version: 1.0.0

packages:

  is-buffer@1.1.6:
    resolution: {integrity: sha512-NcdALwpXkTm5Zvvbk7owOUSvVvBKDgKP5/ewfXEznmQFfs4ZRmanOeKBTjRVjka3QFoN6XJ+9F3USqfHqTaU5w==}

  is-even@1.0.0:
    resolution: {integrity: sha512-LEhnkAdJqic4Dbqn58A0y52IXoHWlsueqQkKfMfdEnIYG8A1sm/GHidKkS6yvXlMoRrkM34csHnXQtOqcb+Jzg==}
    engines: {node: '>=0.10.0'}

  is-number@3.0.0:
    resolution: {integrity: sha512-4cboCqIpliH+mAvFNegjZQ4kgKc3ZUhQVr3HvWbSh5q3WH2v82ct+T2Y1hdU5Gdtorx/cLifQjqCbL7bpznLTg==}
    engines: {node: '>=0.10.0'}

  is-number@6.0.0:
    resolution: {integrity: sha512-Wu1VHeILBK8KAWJUAiSZQX94GmOE45Rg6/538fKwiloUu21KncEkYGPqob2oSZ5mUT73vLGrHQjKw3KMPwfDzg==}
    engines: {node: '>=0.10.0'}

  is-odd@0.1.2:
    resolution: {integrity: sha512-Ri7C2K7o5IrUU9UEI8losXJCCD/UtsaIrkR5sxIcFg4xQ9cRJXlWA5DQvTE0yDc0krvSNLsRGXN11UPS6KyfBw==}
    engines: {node: '>=0.10.0'}

  is-odd@3.0.1:
    resolution: {integrity: sha512-CQpnWPrDwmP1+SMHXZhtLtJv90yiyVfluGsX5iNCVkrhQtU3TQHsUWPG9wkdk9Lgd5yNpAg9jQEo90CBaXgWMA==}
    engines: {node: '>=4'}

  kind-of@3.2.2:
    resolution: {integrity: sha512-NOW9QQXMoZGg/oqnVNoNTTIFEIid1627WCffUBJEdMxYApq7mNE7CpzucIPc+ZQg25Phej7IJSmX3hO+oblOtQ==}
    engines: {node: '>=0.10.0'}

snapshots:

  is-buffer@1.1.6: {}

  is-even@1.0.0:
    dependencies:
      is-odd: 0.1.2

  is-number@3.0.0:
    dependencies:
      kind-of: 3.2.2

  is-number@6.0.0: {}

  is-odd@0.1.2:
    dependencies:
      is-number: 3.0.0

  is-odd@3.0.1:
    dependencies:
      is-number: 6.0.0

  kind-of@3.2.2:
    dependencies:
      is-buffer: 1.1.6
`

const INJECTED_PEERS_V13 = `{
	"lockfileVersion": "13.0",

	"settings": {
		"autoInstallPeers": true,
		"excludeLinksFromLockfile": false,
	},

	"projects": {
		".": {},

		"apps/a": {
			"dependencies": {
				"@r/hooks": {
					"specifier": "workspace:*",
					"injected": true,
				},
				"react": "18.3.1",
			},
		},

		"apps/b": {
			"dependencies": {
				"@r/hooks": {
					"specifier": "workspace:*",
					"injected": true,
				},
				"react": "19.1.0",
				"use-sync-external-store": "1.5.0",
			},
		},

		"packages/hooks": {
			"dependencies": {
				"@r/plain": "workspace:*",
				"react": {
					"specifier": "^18.0.0 || ^19.0.0",
					"version": "19.1.0",
				},
				"use-sync-external-store": "1.5.0",
			},
		},

		"packages/plain": {
			"name": "@r/plain",
		},
	},

	"packages": {
		"@r/hooks@file:packages/hooks": {
			"peerDependencies": {
				"react": "^18.0.0 || ^19.0.0",
			},
			"dependencies": {
				"@r/plain": {
					"specifier": "workspace:*",
					"version": "link:packages/plain",
				},
				"use-sync-external-store": "1.5.0",
			},
			"snapshots": [
				{
					"peerDependencies": {
						"react": {
							"version": "18.3.1",
						},
					},
				},
				{
					"peerDependencies": {
						"react": {
							"version": "19.1.0",
						},
					},
				},
			],
		},

		"js-tokens@4.0.0": {
			"integrity": "sha512-RdJUflcE3cUzKiMqQgsCu06FPu9UdIJO0beYbPhHN4k6apgJtifcoCtT9bcxOpYBtpD2kCM6Sbzg4CausW/PKQ==",
		},

		"loose-envify@1.4.0": {
			"integrity": "sha512-lyuxPGr/Wfhrlem2CL/UcnUc1zcqKAImBDzukY7Y5F/yQiNdko6+fRLevlw1HgMySw7f611UIY408EtxRSoK3Q==",
			"hasBin": true,
			"dependencies": {
				"js-tokens": "4.0.0",
			},
		},

		"react@18.3.1": {
			"integrity": "sha512-wS+hAgJShR0KhEvPJArfuPVN1+Hz1t0Y6n5jLrGQbkb4urgPE/0Rve+1kMB1v/oWgHgm4WIcV+i7F2pTVj+2iQ==",
			"engines": {"node": ">=0.10.0"},
			"dependencies": {
				"loose-envify": "1.4.0",
			},
		},

		"react@19.1.0": {
			"integrity": "sha512-FS+XFBNvn3GTAWq26joslQgWNoFu08F4kl0J4CgdNKADkdSGXQyTCnKteIAJy96Br6YbpEU1LSzV5dYtjMkMDg==",
			"engines": {"node": ">=0.10.0"},
		},

		"use-sync-external-store@1.5.0": {
			"integrity": "sha512-Rb46I4cGGVBmjamjphe8L/UnvJD+uPPtTkNvX5mZgqdbavhI4EbgIWJiIHXJ8bc/i9EQGPRh4DwEURJ552Do0A==",
			"peerDependencies": {
				"react": "^16.8.0 || ^17.0.0 || ^18.0.0 || ^19.0.0",
			},
			"snapshots": [
				{
					"peerDependencies": {
						"react": {
							"version": "18.3.1",
						},
					},
				},
				{
					"peerDependencies": {
						"react": {
							"version": "19.1.0",
						},
					},
				},
			],
		},
	},
}
`

const INJECTED_PEERS_V9 = `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

importers:

  .: {}

  apps/a:
    dependencies:
      '@r/hooks':
        specifier: workspace:*
        version: file:packages/hooks(react@18.3.1)
      react:
        specifier: 18.3.1
        version: 18.3.1
    dependenciesMeta:
      '@r/hooks':
        injected: true

  apps/b:
    dependencies:
      '@r/hooks':
        specifier: workspace:*
        version: file:packages/hooks(react@19.1.0)
      react:
        specifier: 19.1.0
        version: 19.1.0
      use-sync-external-store:
        specifier: 1.5.0
        version: 1.5.0(react@19.1.0)
    dependenciesMeta:
      '@r/hooks':
        injected: true

  packages/hooks:
    dependencies:
      '@r/plain':
        specifier: workspace:*
        version: link:../plain
      react:
        specifier: ^18.0.0 || ^19.0.0
        version: 19.1.0
      use-sync-external-store:
        specifier: 1.5.0
        version: 1.5.0(react@19.1.0)

  packages/plain: {}

packages:

  '@r/hooks@file:packages/hooks':
    resolution: {directory: packages/hooks, type: directory}
    peerDependencies:
      react: ^18.0.0 || ^19.0.0

  js-tokens@4.0.0:
    resolution: {integrity: sha512-RdJUflcE3cUzKiMqQgsCu06FPu9UdIJO0beYbPhHN4k6apgJtifcoCtT9bcxOpYBtpD2kCM6Sbzg4CausW/PKQ==}

  loose-envify@1.4.0:
    resolution: {integrity: sha512-lyuxPGr/Wfhrlem2CL/UcnUc1zcqKAImBDzukY7Y5F/yQiNdko6+fRLevlw1HgMySw7f611UIY408EtxRSoK3Q==}
    hasBin: true

  react@18.3.1:
    resolution: {integrity: sha512-wS+hAgJShR0KhEvPJArfuPVN1+Hz1t0Y6n5jLrGQbkb4urgPE/0Rve+1kMB1v/oWgHgm4WIcV+i7F2pTVj+2iQ==}
    engines: {node: '>=0.10.0'}

  react@19.1.0:
    resolution: {integrity: sha512-FS+XFBNvn3GTAWq26joslQgWNoFu08F4kl0J4CgdNKADkdSGXQyTCnKteIAJy96Br6YbpEU1LSzV5dYtjMkMDg==}
    engines: {node: '>=0.10.0'}

  use-sync-external-store@1.5.0:
    resolution: {integrity: sha512-Rb46I4cGGVBmjamjphe8L/UnvJD+uPPtTkNvX5mZgqdbavhI4EbgIWJiIHXJ8bc/i9EQGPRh4DwEURJ552Do0A==}
    peerDependencies:
      react: ^16.8.0 || ^17.0.0 || ^18.0.0 || ^19.0.0

snapshots:

  '@r/hooks@file:packages/hooks(react@18.3.1)':
    dependencies:
      '@r/plain': link:packages/plain
      react: 18.3.1
      use-sync-external-store: 1.5.0(react@18.3.1)

  '@r/hooks@file:packages/hooks(react@19.1.0)':
    dependencies:
      '@r/plain': link:packages/plain
      react: 19.1.0
      use-sync-external-store: 1.5.0(react@19.1.0)

  js-tokens@4.0.0: {}

  loose-envify@1.4.0:
    dependencies:
      js-tokens: 4.0.0

  react@18.3.1:
    dependencies:
      loose-envify: 1.4.0

  react@19.1.0: {}

  use-sync-external-store@1.5.0(react@18.3.1):
    dependencies:
      react: 18.3.1

  use-sync-external-store@1.5.0(react@19.1.0):
    dependencies:
      react: 19.1.0
`

const DEDUPE_PEERS_V13 = `{
	"lockfileVersion": "13.0",

	"settings": {
		"autoInstallPeers": true,
		"dedupePeers": true,
		"excludeLinksFromLockfile": false,
	},

	"projects": {
		".": {},

		"apps/a": {
			"dependencies": {
				"react": "18.3.1",
				"react-dom": "18.3.1",
				"react-is": "18.3.1",
			},
		},

		"apps/b": {
			"dependencies": {
				"react": "19.1.0",
				"react-dom": "19.1.0",
			},
		},

		"apps/c": {
			"dependencies": {
				"@floating-ui/react-dom": "2.1.2",
				"react": "18.3.1",
				"react-dom": "18.3.1",
			},
		},
	},

	"packages": {
		"@floating-ui/core@1.8.0": {
			"integrity": "sha512-0CIZ5itps/8x7BG8dEIhs53BvCUH2PCoogtakwRTut+Arm58sJooJ0AuZhLw2HJYIR5cMLNPBSS728sPho2khQ==",
			"dependencies": {
				"@floating-ui/utils": "0.2.12",
			},
		},

		"@floating-ui/dom@1.8.0": {
			"integrity": "sha512-yXSrzeHZBTZadLOlfyhCkJHNeLJnHRnRInwdZ40L7ZiaAtrBwoYlsDrX3v5zB1Utk7CLfzcOVnVVWoXEky7Ceg==",
			"dependencies": {
				"@floating-ui/core": "1.8.0",
				"@floating-ui/utils": "0.2.12",
			},
		},

		"@floating-ui/react-dom@2.1.2": {
			"integrity": "sha512-06okr5cgPzMNBy+Ycse2A6udMi4bqwW/zgBF/rwjcNqWkyr82Mcg8b0vjX8OJpZFy/FKjJmw6wV7t44kK6kW7A==",
			"peerDependencies": {
				"react": {
					"specifier": ">=16.8.0",
					"version": "18.3.1",
				},
				"react-dom": {
					"specifier": ">=16.8.0",
					"version": "18.3.1",
				},
			},
			"dependencies": {
				"@floating-ui/dom": "1.8.0",
			},
		},

		"@floating-ui/utils@0.2.12": {
			"integrity": "sha512-HpCo8tmWzLVad5s2d19EhAz5zqrrQ6s69qd6moPMQvkOuSwDT1YgRfWSVuc4ennqrgv3OHppiOGMQ7oC13yIww==",
		},

		"js-tokens@4.0.0": {
			"integrity": "sha512-RdJUflcE3cUzKiMqQgsCu06FPu9UdIJO0beYbPhHN4k6apgJtifcoCtT9bcxOpYBtpD2kCM6Sbzg4CausW/PKQ==",
		},

		"loose-envify@1.4.0": {
			"integrity": "sha512-lyuxPGr/Wfhrlem2CL/UcnUc1zcqKAImBDzukY7Y5F/yQiNdko6+fRLevlw1HgMySw7f611UIY408EtxRSoK3Q==",
			"hasBin": true,
			"dependencies": {
				"js-tokens": "4.0.0",
			},
		},

		"react-dom@18.3.1": {
			"integrity": "sha512-5m4nQKp+rZRb09LNH59GM4BxTh9251/ylbKIbpe7TpGxfJ+9kv6BLkLBXIjjspbgbnIBNqlI23tRnTWT0snUIw==",
			"peerDependencies": {
				"react": {
					"specifier": "^18.3.1",
					"version": "18.3.1",
				},
			},
			"dependencies": {
				"loose-envify": "1.4.0",
				"scheduler": "0.23.2",
			},
		},

		"react-dom@19.1.0": {
			"integrity": "sha512-Xs1hdnE+DyKgeHJeJznQmYMIBG3TKIHJJT95Q58nHLSrElKlGQqDTR2HQ9fx5CN/Gk6Vh/kupBTDLU11/nDk/g==",
			"peerDependencies": {
				"react": {
					"specifier": "^19.1.0",
					"version": "19.1.0",
				},
			},
			"dependencies": {
				"scheduler": "0.26.0",
			},
		},

		"react-is@18.3.1": {
			"integrity": "sha512-/LLMVyas0ljjAtoYiPqYiL8VWXzUUdThrmU5+n20DZv+a+ClRoevUzw5JxU+Ieh5/c87ytoTBV9G1FiKfNJdmg==",
		},

		"react@18.3.1": {
			"integrity": "sha512-wS+hAgJShR0KhEvPJArfuPVN1+Hz1t0Y6n5jLrGQbkb4urgPE/0Rve+1kMB1v/oWgHgm4WIcV+i7F2pTVj+2iQ==",
			"engines": {"node": ">=0.10.0"},
			"dependencies": {
				"loose-envify": "1.4.0",
			},
		},

		"react@19.1.0": {
			"integrity": "sha512-FS+XFBNvn3GTAWq26joslQgWNoFu08F4kl0J4CgdNKADkdSGXQyTCnKteIAJy96Br6YbpEU1LSzV5dYtjMkMDg==",
			"engines": {"node": ">=0.10.0"},
		},

		"scheduler@0.23.2": {
			"integrity": "sha512-UOShsPwz7NrMUqhR6t0hWjFduvOzbtv7toDH1/hIrfRNIDBnnBWd0CwJTGvTpngVlmwGCdP9/Zl/tVrDqcuYzQ==",
			"dependencies": {
				"loose-envify": "1.4.0",
			},
		},

		"scheduler@0.26.0": {
			"integrity": "sha512-NlHwttCI/l5gCPR3D1nNXtWABUmBwvZpEQiD4IXSbIDq8BzLIK/7Ir5gTFSGZDUu37K5cMNp0hFtzO38sC7gWA==",
		},
	},
}
`

const DEDUPE_PEERS_V9 = `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  dedupePeers: true
  excludeLinksFromLockfile: false

importers:

  .: {}

  apps/a:
    dependencies:
      react:
        specifier: 18.3.1
        version: 18.3.1
      react-dom:
        specifier: 18.3.1
        version: 18.3.1(react@18.3.1)
      react-is:
        specifier: 18.3.1
        version: 18.3.1

  apps/b:
    dependencies:
      react:
        specifier: 19.1.0
        version: 19.1.0
      react-dom:
        specifier: 19.1.0
        version: 19.1.0(react@19.1.0)

  apps/c:
    dependencies:
      '@floating-ui/react-dom':
        specifier: 2.1.2
        version: 2.1.2(react-dom@18.3.1)(react@18.3.1)
      react:
        specifier: 18.3.1
        version: 18.3.1
      react-dom:
        specifier: 18.3.1
        version: 18.3.1(react@18.3.1)

packages:

  '@floating-ui/core@1.8.0':
    resolution: {integrity: sha512-0CIZ5itps/8x7BG8dEIhs53BvCUH2PCoogtakwRTut+Arm58sJooJ0AuZhLw2HJYIR5cMLNPBSS728sPho2khQ==}

  '@floating-ui/dom@1.8.0':
    resolution: {integrity: sha512-yXSrzeHZBTZadLOlfyhCkJHNeLJnHRnRInwdZ40L7ZiaAtrBwoYlsDrX3v5zB1Utk7CLfzcOVnVVWoXEky7Ceg==}

  '@floating-ui/react-dom@2.1.2':
    resolution: {integrity: sha512-06okr5cgPzMNBy+Ycse2A6udMi4bqwW/zgBF/rwjcNqWkyr82Mcg8b0vjX8OJpZFy/FKjJmw6wV7t44kK6kW7A==}
    peerDependencies:
      react: '>=16.8.0'
      react-dom: '>=16.8.0'

  '@floating-ui/utils@0.2.12':
    resolution: {integrity: sha512-HpCo8tmWzLVad5s2d19EhAz5zqrrQ6s69qd6moPMQvkOuSwDT1YgRfWSVuc4ennqrgv3OHppiOGMQ7oC13yIww==}

  js-tokens@4.0.0:
    resolution: {integrity: sha512-RdJUflcE3cUzKiMqQgsCu06FPu9UdIJO0beYbPhHN4k6apgJtifcoCtT9bcxOpYBtpD2kCM6Sbzg4CausW/PKQ==}

  loose-envify@1.4.0:
    resolution: {integrity: sha512-lyuxPGr/Wfhrlem2CL/UcnUc1zcqKAImBDzukY7Y5F/yQiNdko6+fRLevlw1HgMySw7f611UIY408EtxRSoK3Q==}
    hasBin: true

  react-dom@18.3.1:
    resolution: {integrity: sha512-5m4nQKp+rZRb09LNH59GM4BxTh9251/ylbKIbpe7TpGxfJ+9kv6BLkLBXIjjspbgbnIBNqlI23tRnTWT0snUIw==}
    peerDependencies:
      react: ^18.3.1

  react-dom@19.1.0:
    resolution: {integrity: sha512-Xs1hdnE+DyKgeHJeJznQmYMIBG3TKIHJJT95Q58nHLSrElKlGQqDTR2HQ9fx5CN/Gk6Vh/kupBTDLU11/nDk/g==}
    peerDependencies:
      react: ^19.1.0

  react-is@18.3.1:
    resolution: {integrity: sha512-/LLMVyas0ljjAtoYiPqYiL8VWXzUUdThrmU5+n20DZv+a+ClRoevUzw5JxU+Ieh5/c87ytoTBV9G1FiKfNJdmg==}

  react@18.3.1:
    resolution: {integrity: sha512-wS+hAgJShR0KhEvPJArfuPVN1+Hz1t0Y6n5jLrGQbkb4urgPE/0Rve+1kMB1v/oWgHgm4WIcV+i7F2pTVj+2iQ==}
    engines: {node: '>=0.10.0'}

  react@19.1.0:
    resolution: {integrity: sha512-FS+XFBNvn3GTAWq26joslQgWNoFu08F4kl0J4CgdNKADkdSGXQyTCnKteIAJy96Br6YbpEU1LSzV5dYtjMkMDg==}
    engines: {node: '>=0.10.0'}

  scheduler@0.23.2:
    resolution: {integrity: sha512-UOShsPwz7NrMUqhR6t0hWjFduvOzbtv7toDH1/hIrfRNIDBnnBWd0CwJTGvTpngVlmwGCdP9/Zl/tVrDqcuYzQ==}

  scheduler@0.26.0:
    resolution: {integrity: sha512-NlHwttCI/l5gCPR3D1nNXtWABUmBwvZpEQiD4IXSbIDq8BzLIK/7Ir5gTFSGZDUu37K5cMNp0hFtzO38sC7gWA==}

snapshots:

  '@floating-ui/core@1.8.0':
    dependencies:
      '@floating-ui/utils': 0.2.12

  '@floating-ui/dom@1.8.0':
    dependencies:
      '@floating-ui/core': 1.8.0
      '@floating-ui/utils': 0.2.12

  '@floating-ui/react-dom@2.1.2(react-dom@18.3.1)(react@18.3.1)':
    dependencies:
      '@floating-ui/dom': 1.8.0
      react: 18.3.1
      react-dom: 18.3.1(react@18.3.1)

  '@floating-ui/utils@0.2.12': {}

  js-tokens@4.0.0: {}

  loose-envify@1.4.0:
    dependencies:
      js-tokens: 4.0.0

  react-dom@18.3.1(react@18.3.1):
    dependencies:
      loose-envify: 1.4.0
      react: 18.3.1
      scheduler: 0.23.2

  react-dom@19.1.0(react@19.1.0):
    dependencies:
      react: 19.1.0
      scheduler: 0.26.0

  react-is@18.3.1: {}

  react@18.3.1:
    dependencies:
      loose-envify: 1.4.0

  react@19.1.0: {}

  scheduler@0.23.2:
    dependencies:
      loose-envify: 1.4.0

  scheduler@0.26.0: {}
`

const SUFFIX_HASH_V13 = `{
	"lockfileVersion": "13.0",

	"settings": {
		"autoInstallPeers": true,
		"excludeLinksFromLockfile": false,
		"peersSuffixMaxLength": 10,
	},

	"projects": {
		".": {},

		"apps/a": {
			"dependencies": {
				"react": "18.3.1",
				"react-dom": "18.3.1",
				"use-sync-external-store": "1.5.0",
			},
		},

		"apps/b": {
			"dependencies": {
				"react": "19.1.0",
				"react-dom": "19.1.0",
				"use-sync-external-store": "1.5.0",
			},
		},
	},

	"packages": {
		"js-tokens@4.0.0": {
			"integrity": "sha512-RdJUflcE3cUzKiMqQgsCu06FPu9UdIJO0beYbPhHN4k6apgJtifcoCtT9bcxOpYBtpD2kCM6Sbzg4CausW/PKQ==",
		},

		"loose-envify@1.4.0": {
			"integrity": "sha512-lyuxPGr/Wfhrlem2CL/UcnUc1zcqKAImBDzukY7Y5F/yQiNdko6+fRLevlw1HgMySw7f611UIY408EtxRSoK3Q==",
			"hasBin": true,
			"dependencies": {
				"js-tokens": "4.0.0",
			},
		},

		"react-dom@18.3.1": {
			"integrity": "sha512-5m4nQKp+rZRb09LNH59GM4BxTh9251/ylbKIbpe7TpGxfJ+9kv6BLkLBXIjjspbgbnIBNqlI23tRnTWT0snUIw==",
			"peerDependencies": {
				"react": {
					"specifier": "^18.3.1",
					"version": "18.3.1",
				},
			},
			"dependencies": {
				"loose-envify": "1.4.0",
				"scheduler": "0.23.2",
			},
		},

		"react-dom@19.1.0": {
			"integrity": "sha512-Xs1hdnE+DyKgeHJeJznQmYMIBG3TKIHJJT95Q58nHLSrElKlGQqDTR2HQ9fx5CN/Gk6Vh/kupBTDLU11/nDk/g==",
			"peerDependencies": {
				"react": {
					"specifier": "^19.1.0",
					"version": "19.1.0",
				},
			},
			"dependencies": {
				"scheduler": "0.26.0",
			},
		},

		"react@18.3.1": {
			"integrity": "sha512-wS+hAgJShR0KhEvPJArfuPVN1+Hz1t0Y6n5jLrGQbkb4urgPE/0Rve+1kMB1v/oWgHgm4WIcV+i7F2pTVj+2iQ==",
			"engines": {"node": ">=0.10.0"},
			"dependencies": {
				"loose-envify": "1.4.0",
			},
		},

		"react@19.1.0": {
			"integrity": "sha512-FS+XFBNvn3GTAWq26joslQgWNoFu08F4kl0J4CgdNKADkdSGXQyTCnKteIAJy96Br6YbpEU1LSzV5dYtjMkMDg==",
			"engines": {"node": ">=0.10.0"},
		},

		"scheduler@0.23.2": {
			"integrity": "sha512-UOShsPwz7NrMUqhR6t0hWjFduvOzbtv7toDH1/hIrfRNIDBnnBWd0CwJTGvTpngVlmwGCdP9/Zl/tVrDqcuYzQ==",
			"dependencies": {
				"loose-envify": "1.4.0",
			},
		},

		"scheduler@0.26.0": {
			"integrity": "sha512-NlHwttCI/l5gCPR3D1nNXtWABUmBwvZpEQiD4IXSbIDq8BzLIK/7Ir5gTFSGZDUu37K5cMNp0hFtzO38sC7gWA==",
		},

		"use-sync-external-store@1.5.0": {
			"integrity": "sha512-Rb46I4cGGVBmjamjphe8L/UnvJD+uPPtTkNvX5mZgqdbavhI4EbgIWJiIHXJ8bc/i9EQGPRh4DwEURJ552Do0A==",
			"peerDependencies": {
				"react": "^16.8.0 || ^17.0.0 || ^18.0.0 || ^19.0.0",
			},
			"snapshots": [
				{
					"peerDependencies": {
						"react": {
							"version": "19.1.0",
						},
					},
				},
				{
					"peerDependencies": {
						"react": {
							"version": "18.3.1",
						},
					},
				},
			],
		},
	},
}
`

const SUFFIX_HASH_V9 = `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false
  peersSuffixMaxLength: 10

importers:

  .: {}

  apps/a:
    dependencies:
      react:
        specifier: 18.3.1
        version: 18.3.1
      react-dom:
        specifier: 18.3.1
        version: 18.3.1(c5be7301bb3ce420275c2bc81a002802)
      use-sync-external-store:
        specifier: 1.5.0
        version: 1.5.0(c5be7301bb3ce420275c2bc81a002802)

  apps/b:
    dependencies:
      react:
        specifier: 19.1.0
        version: 19.1.0
      react-dom:
        specifier: 19.1.0
        version: 19.1.0(78c46a0945ed3c6c87311ba56a89eb0f)
      use-sync-external-store:
        specifier: 1.5.0
        version: 1.5.0(78c46a0945ed3c6c87311ba56a89eb0f)

packages:

  js-tokens@4.0.0:
    resolution: {integrity: sha512-RdJUflcE3cUzKiMqQgsCu06FPu9UdIJO0beYbPhHN4k6apgJtifcoCtT9bcxOpYBtpD2kCM6Sbzg4CausW/PKQ==}

  loose-envify@1.4.0:
    resolution: {integrity: sha512-lyuxPGr/Wfhrlem2CL/UcnUc1zcqKAImBDzukY7Y5F/yQiNdko6+fRLevlw1HgMySw7f611UIY408EtxRSoK3Q==}
    hasBin: true

  react-dom@18.3.1:
    resolution: {integrity: sha512-5m4nQKp+rZRb09LNH59GM4BxTh9251/ylbKIbpe7TpGxfJ+9kv6BLkLBXIjjspbgbnIBNqlI23tRnTWT0snUIw==}
    peerDependencies:
      react: ^18.3.1

  react-dom@19.1.0:
    resolution: {integrity: sha512-Xs1hdnE+DyKgeHJeJznQmYMIBG3TKIHJJT95Q58nHLSrElKlGQqDTR2HQ9fx5CN/Gk6Vh/kupBTDLU11/nDk/g==}
    peerDependencies:
      react: ^19.1.0

  react@18.3.1:
    resolution: {integrity: sha512-wS+hAgJShR0KhEvPJArfuPVN1+Hz1t0Y6n5jLrGQbkb4urgPE/0Rve+1kMB1v/oWgHgm4WIcV+i7F2pTVj+2iQ==}
    engines: {node: '>=0.10.0'}

  react@19.1.0:
    resolution: {integrity: sha512-FS+XFBNvn3GTAWq26joslQgWNoFu08F4kl0J4CgdNKADkdSGXQyTCnKteIAJy96Br6YbpEU1LSzV5dYtjMkMDg==}
    engines: {node: '>=0.10.0'}

  scheduler@0.23.2:
    resolution: {integrity: sha512-UOShsPwz7NrMUqhR6t0hWjFduvOzbtv7toDH1/hIrfRNIDBnnBWd0CwJTGvTpngVlmwGCdP9/Zl/tVrDqcuYzQ==}

  scheduler@0.26.0:
    resolution: {integrity: sha512-NlHwttCI/l5gCPR3D1nNXtWABUmBwvZpEQiD4IXSbIDq8BzLIK/7Ir5gTFSGZDUu37K5cMNp0hFtzO38sC7gWA==}

  use-sync-external-store@1.5.0:
    resolution: {integrity: sha512-Rb46I4cGGVBmjamjphe8L/UnvJD+uPPtTkNvX5mZgqdbavhI4EbgIWJiIHXJ8bc/i9EQGPRh4DwEURJ552Do0A==}
    peerDependencies:
      react: ^16.8.0 || ^17.0.0 || ^18.0.0 || ^19.0.0

snapshots:

  js-tokens@4.0.0: {}

  loose-envify@1.4.0:
    dependencies:
      js-tokens: 4.0.0

  react-dom@18.3.1(c5be7301bb3ce420275c2bc81a002802):
    dependencies:
      loose-envify: 1.4.0
      react: 18.3.1
      scheduler: 0.23.2

  react-dom@19.1.0(78c46a0945ed3c6c87311ba56a89eb0f):
    dependencies:
      react: 19.1.0
      scheduler: 0.26.0

  react@18.3.1:
    dependencies:
      loose-envify: 1.4.0

  react@19.1.0: {}

  scheduler@0.23.2:
    dependencies:
      loose-envify: 1.4.0

  scheduler@0.26.0: {}

  use-sync-external-store@1.5.0(78c46a0945ed3c6c87311ba56a89eb0f):
    dependencies:
      react: 19.1.0

  use-sync-external-store@1.5.0(c5be7301bb3ce420275c2bc81a002802):
    dependencies:
      react: 18.3.1
`

const AUTO_PEER_V13 = `{
	"lockfileVersion": "13.0",

	"settings": {
		"autoInstallPeers": true,
		"excludeLinksFromLockfile": false,
		"injectWorkspacePackages": true,
	},

	"projects": {
		".": {},

		"apps/a0": {
			"dependencies": {
				"react-dom": "18.2.0",
				"use-sync-external-store": "1.5.0",
			},
		},

		"apps/a1": {
			"dependencies": {
				"@l/l0": "workspace:*",
				"react": "19.0.0",
				"use-sync-external-store": "1.4.0",
			},
		},

		"packages/l0": {
			"name": "@l/l0",
			"dependencies": {
				"react": {
					"specifier": "^18.0.0 || ^19.0.0",
					"version": "19.0.0",
				},
				"react-dom": {
					"specifier": "^18.0.0 || ^19.0.0",
					"version": "18.2.0",
				},
				"use-sync-external-store": "1.5.0",
			},
		},
	},

	"packages": {
		"js-tokens@4.0.0": {
			"integrity": "sha512-RdJUflcE3cUzKiMqQgsCu06FPu9UdIJO0beYbPhHN4k6apgJtifcoCtT9bcxOpYBtpD2kCM6Sbzg4CausW/PKQ==",
		},

		"loose-envify@1.4.0": {
			"integrity": "sha512-lyuxPGr/Wfhrlem2CL/UcnUc1zcqKAImBDzukY7Y5F/yQiNdko6+fRLevlw1HgMySw7f611UIY408EtxRSoK3Q==",
			"hasBin": true,
			"dependencies": {
				"js-tokens": "4.0.0",
			},
		},

		"react-dom@18.2.0": {
			"integrity": "sha512-6IMTriUmvsjHUjNtEDudZfuDQUoWXVxKHhlEGSk81n4YFS+r/Kl99wXiwlVXtPBtJenozv2P+hxDsw9eA7Xo6g==",
			"peerDependencies": {
				"react": "^18.2.0",
			},
			"dependencies": {
				"loose-envify": "1.4.0",
				"scheduler": "0.23.2",
			},
			"snapshots": [
				{
					"peerDependencies": {
						"react": {
							"version": "18.3.1",
						},
					},
				},
				{
					"peerDependencies": {
						"react": {
							"version": "19.0.0",
						},
					},
				},
			],
		},

		"react@18.3.1": {
			"integrity": "sha512-wS+hAgJShR0KhEvPJArfuPVN1+Hz1t0Y6n5jLrGQbkb4urgPE/0Rve+1kMB1v/oWgHgm4WIcV+i7F2pTVj+2iQ==",
			"engines": {"node": ">=0.10.0"},
			"dependencies": {
				"loose-envify": "1.4.0",
			},
		},

		"react@19.0.0": {
			"integrity": "sha512-V8AVnmPIICiWpGfm6GLzCR/W5FXLchHop40W4nXBmdlEceh16rCN8O8LNWm5bh5XUX91fh7KpA+W0TgMKmgTpQ==",
			"engines": {"node": ">=0.10.0"},
		},

		"scheduler@0.23.2": {
			"integrity": "sha512-UOShsPwz7NrMUqhR6t0hWjFduvOzbtv7toDH1/hIrfRNIDBnnBWd0CwJTGvTpngVlmwGCdP9/Zl/tVrDqcuYzQ==",
			"dependencies": {
				"loose-envify": "1.4.0",
			},
		},

		"use-sync-external-store@1.4.0": {
			"integrity": "sha512-9WXSPC5fMv61vaupRkCKCxsPxBocVnwakBEkMIHHpkTTg6icbJtg6jzgtLDm4bl3cSHAca52rYWih0k4K3PfHw==",
			"peerDependencies": {
				"react": {
					"specifier": "^16.8.0 || ^17.0.0 || ^18.0.0 || ^19.0.0",
					"version": "19.0.0",
				},
			},
		},

		"use-sync-external-store@1.5.0": {
			"integrity": "sha512-Rb46I4cGGVBmjamjphe8L/UnvJD+uPPtTkNvX5mZgqdbavhI4EbgIWJiIHXJ8bc/i9EQGPRh4DwEURJ552Do0A==",
			"peerDependencies": {
				"react": "^16.8.0 || ^17.0.0 || ^18.0.0 || ^19.0.0",
			},
			"snapshots": [
				{
					"peerDependencies": {
						"react": {
							"version": "18.3.1",
						},
					},
				},
				{
					"peerDependencies": {
						"react": {
							"version": "19.0.0",
						},
					},
				},
			],
		},
	},
}
`

const AUTO_PEER_V9 = `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false
  injectWorkspacePackages: true

importers:

  .: {}

  apps/a0:
    dependencies:
      react-dom:
        specifier: 18.2.0
        version: 18.2.0(react@18.3.1)
      use-sync-external-store:
        specifier: 1.5.0
        version: 1.5.0(react@18.3.1)

  apps/a1:
    dependencies:
      '@l/l0':
        specifier: workspace:*
        version: link:../../packages/l0
      react:
        specifier: 19.0.0
        version: 19.0.0
      use-sync-external-store:
        specifier: 1.4.0
        version: 1.4.0(react@19.0.0)

  packages/l0:
    dependencies:
      react:
        specifier: ^18.0.0 || ^19.0.0
        version: 19.0.0
      react-dom:
        specifier: ^18.0.0 || ^19.0.0
        version: 18.2.0(react@19.0.0)
      use-sync-external-store:
        specifier: 1.5.0
        version: 1.5.0(react@19.0.0)

packages:

  js-tokens@4.0.0:
    resolution: {integrity: sha512-RdJUflcE3cUzKiMqQgsCu06FPu9UdIJO0beYbPhHN4k6apgJtifcoCtT9bcxOpYBtpD2kCM6Sbzg4CausW/PKQ==}

  loose-envify@1.4.0:
    resolution: {integrity: sha512-lyuxPGr/Wfhrlem2CL/UcnUc1zcqKAImBDzukY7Y5F/yQiNdko6+fRLevlw1HgMySw7f611UIY408EtxRSoK3Q==}
    hasBin: true

  react-dom@18.2.0:
    resolution: {integrity: sha512-6IMTriUmvsjHUjNtEDudZfuDQUoWXVxKHhlEGSk81n4YFS+r/Kl99wXiwlVXtPBtJenozv2P+hxDsw9eA7Xo6g==}
    peerDependencies:
      react: ^18.2.0

  react@18.3.1:
    resolution: {integrity: sha512-wS+hAgJShR0KhEvPJArfuPVN1+Hz1t0Y6n5jLrGQbkb4urgPE/0Rve+1kMB1v/oWgHgm4WIcV+i7F2pTVj+2iQ==}
    engines: {node: '>=0.10.0'}

  react@19.0.0:
    resolution: {integrity: sha512-V8AVnmPIICiWpGfm6GLzCR/W5FXLchHop40W4nXBmdlEceh16rCN8O8LNWm5bh5XUX91fh7KpA+W0TgMKmgTpQ==}
    engines: {node: '>=0.10.0'}

  scheduler@0.23.2:
    resolution: {integrity: sha512-UOShsPwz7NrMUqhR6t0hWjFduvOzbtv7toDH1/hIrfRNIDBnnBWd0CwJTGvTpngVlmwGCdP9/Zl/tVrDqcuYzQ==}

  use-sync-external-store@1.4.0:
    resolution: {integrity: sha512-9WXSPC5fMv61vaupRkCKCxsPxBocVnwakBEkMIHHpkTTg6icbJtg6jzgtLDm4bl3cSHAca52rYWih0k4K3PfHw==}
    peerDependencies:
      react: ^16.8.0 || ^17.0.0 || ^18.0.0 || ^19.0.0

  use-sync-external-store@1.5.0:
    resolution: {integrity: sha512-Rb46I4cGGVBmjamjphe8L/UnvJD+uPPtTkNvX5mZgqdbavhI4EbgIWJiIHXJ8bc/i9EQGPRh4DwEURJ552Do0A==}
    peerDependencies:
      react: ^16.8.0 || ^17.0.0 || ^18.0.0 || ^19.0.0

snapshots:

  js-tokens@4.0.0: {}

  loose-envify@1.4.0:
    dependencies:
      js-tokens: 4.0.0

  react-dom@18.2.0(react@18.3.1):
    dependencies:
      loose-envify: 1.4.0
      react: 18.3.1
      scheduler: 0.23.2

  react-dom@18.2.0(react@19.0.0):
    dependencies:
      loose-envify: 1.4.0
      react: 19.0.0
      scheduler: 0.23.2

  react@18.3.1:
    dependencies:
      loose-envify: 1.4.0

  react@19.0.0: {}

  scheduler@0.23.2:
    dependencies:
      loose-envify: 1.4.0

  use-sync-external-store@1.4.0(react@19.0.0):
    dependencies:
      react: 19.0.0

  use-sync-external-store@1.5.0(react@18.3.1):
    dependencies:
      react: 18.3.1

  use-sync-external-store@1.5.0(react@19.0.0):
    dependencies:
      react: 19.0.0
`

const NESTED_WITH_V13 = `{
	"lockfileVersion": "13.0",

	"settings": {
		"autoInstallPeers": false,
		"excludeLinksFromLockfile": false,
		"injectWorkspacePackages": true,
	},

	"projects": {
		".": {},

		"apps/a0": {
			"dependencies": {
				"react": "19.1.0",
				"react-dom": "19.1.0",
			},
		},

		"apps/a1": {
			"dependencies": {
				"@l/l1": "workspace:*",
				"@l/l2": {
					"specifier": "workspace:*",
					"with": {
						"react": "18.3.1",
						"react-dom": {
							"version": "19.1.0",
							"with": {
								"react": "18.3.1",
							},
						},
					},
					"injected": true,
				},
				"react": "18.3.1",
			},
		},

		"apps/a2": {
			"dependencies": {
				"@l/l0": "workspace:*",
				"@l/l1": {
					"specifier": "workspace:*",
					"injected": true,
				},
				"@l/l2": "workspace:*",
				"react": "19.0.0",
				"use-sync-external-store": "1.4.0",
			},
		},

		"apps/a3": {
			"dependencies": {
				"@l/l0": {
					"specifier": "workspace:*",
					"injected": true,
				},
				"@l/l2": {
					"specifier": "workspace:*",
					"injected": true,
				},
				"react-dom": "18.2.0",
			},
		},

		"packages/l0": {
			"dependencies": {
				"use-sync-external-store": {
					"specifier": "1.5.0",
					"with": {
						"react": "19.1.0",
					},
				},
			},
		},

		"packages/l1": {
			"dependencies": {
				"use-sync-external-store": {
					"specifier": "1.5.0",
					"with": {
						"react": "19.1.0",
					},
				},
			},
		},

		"packages/l2": {
			"dependencies": {
				"use-sync-external-store": "1.5.0",
			},
			"devDependencies": {
				"react": "19.0.0",
			},
		},
	},

	"packages": {
		"@l/l0@file:packages/l0": {
			"peerDependencies": {
				"react": "^18.0.0 || ^19.0.0",
				"react-dom": "^18.0.0 || ^19.0.0",
			},
			"dependencies": {
				"use-sync-external-store": "1.5.0",
			},
			"snapshots": [
				{
					"peerDependencies": {
						"react": {
							"version": "18.3.1",
						},
						"react-dom": {
							"version": "18.2.0",
						},
					},
				},
				{
					"peerDependencies": {
						"react": {
							"version": "19.0.0",
						},
						"react-dom": {
							"version": "19.1.0",
						},
					},
				},
			],
		},

		"@l/l1@file:packages/l1": {
			"peerDependencies": {
				"react": "^18.0.0 || ^19.0.0",
			},
			"dependencies": {
				"use-sync-external-store": "1.5.0",
			},
			"snapshots": [
				{
					"peerDependencies": {
						"react": {
							"version": "18.3.1",
						},
					},
				},
				{
					"peerDependencies": {
						"react": {
							"version": "19.0.0",
						},
					},
				},
			],
		},

		"@l/l2@file:packages/l2": {
			"peerDependencies": {
				"react": "^18.0.0 || ^19.0.0",
				"react-dom": "^18.0.0 || ^19.0.0",
			},
			"dependencies": {
				"use-sync-external-store": "1.5.0",
			},
			"snapshots": [
				{
					"peerDependencies": {
						"react": {
							"version": "18.3.1",
						},
						"react-dom": {
							"version": "18.2.0",
						},
					},
				},
				{
					"peerDependencies": {
						"react": {
							"version": "18.3.1",
						},
						"react-dom": {
							"version": "19.1.0",
							"with": {
								"react": "18.3.1",
							},
						},
					},
				},
				{
					"peerDependencies": {
						"react": {
							"version": "19.0.0",
						},
						"react-dom": {
							"version": "19.1.0",
							"with": {
								"react": "19.0.0",
							},
						},
					},
				},
			],
		},

		"js-tokens@4.0.0": {
			"integrity": "sha512-RdJUflcE3cUzKiMqQgsCu06FPu9UdIJO0beYbPhHN4k6apgJtifcoCtT9bcxOpYBtpD2kCM6Sbzg4CausW/PKQ==",
		},

		"loose-envify@1.4.0": {
			"integrity": "sha512-lyuxPGr/Wfhrlem2CL/UcnUc1zcqKAImBDzukY7Y5F/yQiNdko6+fRLevlw1HgMySw7f611UIY408EtxRSoK3Q==",
			"hasBin": true,
			"dependencies": {
				"js-tokens": "4.0.0",
			},
		},

		"react-dom@18.2.0": {
			"integrity": "sha512-6IMTriUmvsjHUjNtEDudZfuDQUoWXVxKHhlEGSk81n4YFS+r/Kl99wXiwlVXtPBtJenozv2P+hxDsw9eA7Xo6g==",
			"peerDependencies": {
				"react": {
					"specifier": "^18.2.0",
					"version": "18.3.1",
				},
			},
			"dependencies": {
				"loose-envify": "1.4.0",
				"scheduler": "0.23.2",
			},
		},

		"react-dom@19.1.0": {
			"integrity": "sha512-Xs1hdnE+DyKgeHJeJznQmYMIBG3TKIHJJT95Q58nHLSrElKlGQqDTR2HQ9fx5CN/Gk6Vh/kupBTDLU11/nDk/g==",
			"peerDependencies": {
				"react": "^19.1.0",
			},
			"dependencies": {
				"scheduler": "0.26.0",
			},
			"snapshots": [
				{
					"peerDependencies": {
						"react": {
							"version": "18.3.1",
						},
					},
				},
				{
					"peerDependencies": {
						"react": {
							"version": "19.0.0",
						},
					},
				},
				{
					"peerDependencies": {
						"react": {
							"version": "19.1.0",
						},
					},
				},
			],
		},

		"react@18.3.1": {
			"integrity": "sha512-wS+hAgJShR0KhEvPJArfuPVN1+Hz1t0Y6n5jLrGQbkb4urgPE/0Rve+1kMB1v/oWgHgm4WIcV+i7F2pTVj+2iQ==",
			"engines": {"node": ">=0.10.0"},
			"dependencies": {
				"loose-envify": "1.4.0",
			},
		},

		"react@19.0.0": {
			"integrity": "sha512-V8AVnmPIICiWpGfm6GLzCR/W5FXLchHop40W4nXBmdlEceh16rCN8O8LNWm5bh5XUX91fh7KpA+W0TgMKmgTpQ==",
			"engines": {"node": ">=0.10.0"},
		},

		"react@19.1.0": {
			"integrity": "sha512-FS+XFBNvn3GTAWq26joslQgWNoFu08F4kl0J4CgdNKADkdSGXQyTCnKteIAJy96Br6YbpEU1LSzV5dYtjMkMDg==",
			"engines": {"node": ">=0.10.0"},
		},

		"scheduler@0.23.2": {
			"integrity": "sha512-UOShsPwz7NrMUqhR6t0hWjFduvOzbtv7toDH1/hIrfRNIDBnnBWd0CwJTGvTpngVlmwGCdP9/Zl/tVrDqcuYzQ==",
			"dependencies": {
				"loose-envify": "1.4.0",
			},
		},

		"scheduler@0.26.0": {
			"integrity": "sha512-NlHwttCI/l5gCPR3D1nNXtWABUmBwvZpEQiD4IXSbIDq8BzLIK/7Ir5gTFSGZDUu37K5cMNp0hFtzO38sC7gWA==",
		},

		"use-sync-external-store@1.4.0": {
			"integrity": "sha512-9WXSPC5fMv61vaupRkCKCxsPxBocVnwakBEkMIHHpkTTg6icbJtg6jzgtLDm4bl3cSHAca52rYWih0k4K3PfHw==",
			"peerDependencies": {
				"react": {
					"specifier": "^16.8.0 || ^17.0.0 || ^18.0.0 || ^19.0.0",
					"version": "19.0.0",
				},
			},
		},

		"use-sync-external-store@1.5.0": {
			"integrity": "sha512-Rb46I4cGGVBmjamjphe8L/UnvJD+uPPtTkNvX5mZgqdbavhI4EbgIWJiIHXJ8bc/i9EQGPRh4DwEURJ552Do0A==",
			"peerDependencies": {
				"react": "^16.8.0 || ^17.0.0 || ^18.0.0 || ^19.0.0",
			},
			"snapshots": [
				{
					"peerDependencies": {
						"react": {
							"version": "18.3.1",
						},
					},
				},
				{
					"peerDependencies": {
						"react": {
							"version": "19.0.0",
						},
					},
				},
				{
					"peerDependencies": {
						"react": {
							"version": "19.1.0",
						},
					},
				},
			],
		},
	},
}
`

const NESTED_WITH_V9 = `lockfileVersion: '9.0'

settings:
  autoInstallPeers: false
  excludeLinksFromLockfile: false
  injectWorkspacePackages: true

importers:

  .: {}

  apps/a0:
    dependencies:
      react:
        specifier: 19.1.0
        version: 19.1.0
      react-dom:
        specifier: 19.1.0
        version: 19.1.0(react@19.1.0)

  apps/a1:
    dependencies:
      '@l/l1':
        specifier: workspace:*
        version: file:packages/l1(react@18.3.1)
      '@l/l2':
        specifier: workspace:*
        version: file:packages/l2(react-dom@19.1.0(react@18.3.1))(react@18.3.1)
      react:
        specifier: 18.3.1
        version: 18.3.1
    dependenciesMeta:
      '@l/l2':
        injected: true

  apps/a2:
    dependencies:
      '@l/l0':
        specifier: workspace:*
        version: file:packages/l0(react-dom@19.1.0(react@19.0.0))(react@19.0.0)
      '@l/l1':
        specifier: workspace:*
        version: file:packages/l1(react@19.0.0)
      '@l/l2':
        specifier: workspace:*
        version: file:packages/l2(react-dom@19.1.0(react@19.0.0))(react@19.0.0)
      react:
        specifier: 19.0.0
        version: 19.0.0
      use-sync-external-store:
        specifier: 1.4.0
        version: 1.4.0(react@19.0.0)
    dependenciesMeta:
      '@l/l1':
        injected: true

  apps/a3:
    dependencies:
      '@l/l0':
        specifier: workspace:*
        version: file:packages/l0(react-dom@18.2.0(react@18.3.1))(react@18.3.1)
      '@l/l2':
        specifier: workspace:*
        version: file:packages/l2(react-dom@18.2.0(react@18.3.1))(react@18.3.1)
      react-dom:
        specifier: 18.2.0
        version: 18.2.0(react@18.3.1)
    dependenciesMeta:
      '@l/l0':
        injected: true
      '@l/l2':
        injected: true

  packages/l0:
    dependencies:
      use-sync-external-store:
        specifier: 1.5.0
        version: 1.5.0(react@19.1.0)

  packages/l1:
    dependencies:
      use-sync-external-store:
        specifier: 1.5.0
        version: 1.5.0(react@19.1.0)

  packages/l2:
    dependencies:
      use-sync-external-store:
        specifier: 1.5.0
        version: 1.5.0(react@19.0.0)
    devDependencies:
      react:
        specifier: 19.0.0
        version: 19.0.0

packages:

  '@l/l0@file:packages/l0':
    resolution: {directory: packages/l0, type: directory}
    peerDependencies:
      react: ^18.0.0 || ^19.0.0
      react-dom: ^18.0.0 || ^19.0.0

  '@l/l1@file:packages/l1':
    resolution: {directory: packages/l1, type: directory}
    peerDependencies:
      react: ^18.0.0 || ^19.0.0

  '@l/l2@file:packages/l2':
    resolution: {directory: packages/l2, type: directory}
    peerDependencies:
      react: ^18.0.0 || ^19.0.0
      react-dom: ^18.0.0 || ^19.0.0

  js-tokens@4.0.0:
    resolution: {integrity: sha512-RdJUflcE3cUzKiMqQgsCu06FPu9UdIJO0beYbPhHN4k6apgJtifcoCtT9bcxOpYBtpD2kCM6Sbzg4CausW/PKQ==}

  loose-envify@1.4.0:
    resolution: {integrity: sha512-lyuxPGr/Wfhrlem2CL/UcnUc1zcqKAImBDzukY7Y5F/yQiNdko6+fRLevlw1HgMySw7f611UIY408EtxRSoK3Q==}
    hasBin: true

  react-dom@18.2.0:
    resolution: {integrity: sha512-6IMTriUmvsjHUjNtEDudZfuDQUoWXVxKHhlEGSk81n4YFS+r/Kl99wXiwlVXtPBtJenozv2P+hxDsw9eA7Xo6g==}
    peerDependencies:
      react: ^18.2.0

  react-dom@19.1.0:
    resolution: {integrity: sha512-Xs1hdnE+DyKgeHJeJznQmYMIBG3TKIHJJT95Q58nHLSrElKlGQqDTR2HQ9fx5CN/Gk6Vh/kupBTDLU11/nDk/g==}
    peerDependencies:
      react: ^19.1.0

  react@18.3.1:
    resolution: {integrity: sha512-wS+hAgJShR0KhEvPJArfuPVN1+Hz1t0Y6n5jLrGQbkb4urgPE/0Rve+1kMB1v/oWgHgm4WIcV+i7F2pTVj+2iQ==}
    engines: {node: '>=0.10.0'}

  react@19.0.0:
    resolution: {integrity: sha512-V8AVnmPIICiWpGfm6GLzCR/W5FXLchHop40W4nXBmdlEceh16rCN8O8LNWm5bh5XUX91fh7KpA+W0TgMKmgTpQ==}
    engines: {node: '>=0.10.0'}

  react@19.1.0:
    resolution: {integrity: sha512-FS+XFBNvn3GTAWq26joslQgWNoFu08F4kl0J4CgdNKADkdSGXQyTCnKteIAJy96Br6YbpEU1LSzV5dYtjMkMDg==}
    engines: {node: '>=0.10.0'}

  scheduler@0.23.2:
    resolution: {integrity: sha512-UOShsPwz7NrMUqhR6t0hWjFduvOzbtv7toDH1/hIrfRNIDBnnBWd0CwJTGvTpngVlmwGCdP9/Zl/tVrDqcuYzQ==}

  scheduler@0.26.0:
    resolution: {integrity: sha512-NlHwttCI/l5gCPR3D1nNXtWABUmBwvZpEQiD4IXSbIDq8BzLIK/7Ir5gTFSGZDUu37K5cMNp0hFtzO38sC7gWA==}

  use-sync-external-store@1.4.0:
    resolution: {integrity: sha512-9WXSPC5fMv61vaupRkCKCxsPxBocVnwakBEkMIHHpkTTg6icbJtg6jzgtLDm4bl3cSHAca52rYWih0k4K3PfHw==}
    peerDependencies:
      react: ^16.8.0 || ^17.0.0 || ^18.0.0 || ^19.0.0

  use-sync-external-store@1.5.0:
    resolution: {integrity: sha512-Rb46I4cGGVBmjamjphe8L/UnvJD+uPPtTkNvX5mZgqdbavhI4EbgIWJiIHXJ8bc/i9EQGPRh4DwEURJ552Do0A==}
    peerDependencies:
      react: ^16.8.0 || ^17.0.0 || ^18.0.0 || ^19.0.0

snapshots:

  '@l/l0@file:packages/l0(react-dom@18.2.0(react@18.3.1))(react@18.3.1)':
    dependencies:
      react: 18.3.1
      react-dom: 18.2.0(react@18.3.1)
      use-sync-external-store: 1.5.0(react@18.3.1)

  '@l/l0@file:packages/l0(react-dom@19.1.0(react@19.0.0))(react@19.0.0)':
    dependencies:
      react: 19.0.0
      react-dom: 19.1.0(react@19.0.0)
      use-sync-external-store: 1.5.0(react@19.0.0)

  '@l/l1@file:packages/l1(react@18.3.1)':
    dependencies:
      react: 18.3.1
      use-sync-external-store: 1.5.0(react@18.3.1)

  '@l/l1@file:packages/l1(react@19.0.0)':
    dependencies:
      react: 19.0.0
      use-sync-external-store: 1.5.0(react@19.0.0)

  '@l/l2@file:packages/l2(react-dom@18.2.0(react@18.3.1))(react@18.3.1)':
    dependencies:
      react: 18.3.1
      react-dom: 18.2.0(react@18.3.1)
      use-sync-external-store: 1.5.0(react@18.3.1)

  '@l/l2@file:packages/l2(react-dom@19.1.0(react@18.3.1))(react@18.3.1)':
    dependencies:
      react: 18.3.1
      react-dom: 19.1.0(react@18.3.1)
      use-sync-external-store: 1.5.0(react@18.3.1)

  '@l/l2@file:packages/l2(react-dom@19.1.0(react@19.0.0))(react@19.0.0)':
    dependencies:
      react: 19.0.0
      react-dom: 19.1.0(react@19.0.0)
      use-sync-external-store: 1.5.0(react@19.0.0)

  js-tokens@4.0.0: {}

  loose-envify@1.4.0:
    dependencies:
      js-tokens: 4.0.0

  react-dom@18.2.0(react@18.3.1):
    dependencies:
      loose-envify: 1.4.0
      react: 18.3.1
      scheduler: 0.23.2

  react-dom@19.1.0(react@18.3.1):
    dependencies:
      react: 18.3.1
      scheduler: 0.26.0

  react-dom@19.1.0(react@19.0.0):
    dependencies:
      react: 19.0.0
      scheduler: 0.26.0

  react-dom@19.1.0(react@19.1.0):
    dependencies:
      react: 19.1.0
      scheduler: 0.26.0

  react@18.3.1:
    dependencies:
      loose-envify: 1.4.0

  react@19.0.0: {}

  react@19.1.0: {}

  scheduler@0.23.2:
    dependencies:
      loose-envify: 1.4.0

  scheduler@0.26.0: {}

  use-sync-external-store@1.4.0(react@19.0.0):
    dependencies:
      react: 19.0.0

  use-sync-external-store@1.5.0(react@18.3.1):
    dependencies:
      react: 18.3.1

  use-sync-external-store@1.5.0(react@19.0.0):
    dependencies:
      react: 19.0.0

  use-sync-external-store@1.5.0(react@19.1.0):
    dependencies:
      react: 19.1.0
`

const SIBLING_PIN_V13 = `{
	"lockfileVersion": "13.0",

	"settings": {
		"autoInstallPeers": false,
		"excludeLinksFromLockfile": false,
		"injectWorkspacePackages": true,
	},

	"projects": {
		".": {},

		"apps/a0": {
			"dependencies": {
				"@l/l0": "workspace:*",
				"react-dom": "18.3.1",
				"use-sync-external-store": "1.4.0",
			},
		},

		"apps/a1": {
			"dependencies": {
				"@l/l1": {
					"specifier": "workspace:*",
					"version": "link:../../packages/l1",
				},
				"@l/l2": {
					"specifier": "workspace:*",
					"injected": true,
				},
				"react": "19.1.0",
				"react-dom": "19.1.0",
				"use-sync-external-store": "1.4.0",
			},
		},

		"apps/a2": {
			"dependencies": {
				"@l/l2": "workspace:*",
				"react": "18.3.1",
				"react-dom": "18.3.1",
				"use-sync-external-store": "1.4.0",
			},
		},

		"apps/a3": {
			"dependencies": {
				"@l/l0": {
					"specifier": "workspace:*",
					"with": {
						"react": "19.1.0",
						"react-dom": "19.1.0",
					},
				},
				"@l/l1": {
					"specifier": "workspace:*",
					"version": "link:../../packages/l1",
					"injected": true,
				},
				"@l/l2": {
					"specifier": "workspace:*",
					"with": {
						"react": "19.1.0",
						"react-dom": "19.1.0",
					},
					"injected": true,
				},
			},
		},

		"packages/l0": {
			"dependencies": {
				"use-sync-external-store": "1.5.0",
			},
			"devDependencies": {
				"react": "19.0.0",
			},
		},

		"packages/l1": {
			"name": "@l/l1",
			"dependencies": {
				"@l/l0": {
					"specifier": "workspace:*",
					"with": {
						"react": "19.1.0",
						"react-dom": "19.1.0",
					},
				},
				"use-sync-external-store": {
					"specifier": "1.5.0",
					"with": {
						"react": "19.1.0",
					},
				},
			},
		},

		"packages/l2": {
			"dependencies": {
				"@l/l1": {
					"specifier": "workspace:*",
					"version": "link:../l1",
				},
			},
		},
	},

	"packages": {
		"@l/l0@file:packages/l0": {
			"peerDependencies": {
				"react": "^18.0.0 || ^19.0.0",
				"react-dom": "^18.0.0 || ^19.0.0",
			},
			"dependencies": {
				"use-sync-external-store": "1.5.0",
			},
			"snapshots": [
				{
					"peerDependencies": {
						"react": {
							"version": "18.3.1",
						},
						"react-dom": {
							"version": "18.3.1",
						},
					},
				},
				{
					"peerDependencies": {
						"react": {
							"version": "19.1.0",
						},
						"react-dom": {
							"version": "19.1.0",
						},
					},
				},
			],
		},

		"@l/l1@file:packages/l1": {
			"peerDependencies": {
				"react": "^18.0.0 || ^19.0.0",
			},
			"dependencies": {
				"@l/l0": {
					"specifier": "workspace:*",
					"version": "file:packages/l0",
				},
				"use-sync-external-store": "1.5.0",
			},
			"snapshots": [
				{
					"peerDependencies": {
						"react": {
							"version": "18.3.1",
						},
						"react-dom": {
							"version": "18.3.1",
							"below": true,
						},
					},
				},
				{
					"peerDependencies": {
						"react": {
							"version": "19.1.0",
						},
						"react-dom": {
							"version": "19.1.0",
							"below": true,
						},
					},
				},
			],
		},

		"@l/l2@file:packages/l2": {
			"peerDependencies": {
				"react": "^18.0.0 || ^19.0.0",
				"react-dom": "^18.0.0 || ^19.0.0",
			},
			"dependencies": {
				"@l/l1": {
					"specifier": "workspace:*",
					"version": "file:packages/l1",
				},
			},
			"snapshots": [
				{
					"peerDependencies": {
						"react": {
							"version": "18.3.1",
						},
						"react-dom": {
							"version": "18.3.1",
						},
					},
				},
				{
					"peerDependencies": {
						"react": {
							"version": "19.1.0",
						},
						"react-dom": {
							"version": "19.1.0",
						},
					},
				},
			],
		},

		"js-tokens@4.0.0": {
			"integrity": "sha512-RdJUflcE3cUzKiMqQgsCu06FPu9UdIJO0beYbPhHN4k6apgJtifcoCtT9bcxOpYBtpD2kCM6Sbzg4CausW/PKQ==",
		},

		"loose-envify@1.4.0": {
			"integrity": "sha512-lyuxPGr/Wfhrlem2CL/UcnUc1zcqKAImBDzukY7Y5F/yQiNdko6+fRLevlw1HgMySw7f611UIY408EtxRSoK3Q==",
			"hasBin": true,
			"dependencies": {
				"js-tokens": "4.0.0",
			},
		},

		"react-dom@18.3.1": {
			"integrity": "sha512-5m4nQKp+rZRb09LNH59GM4BxTh9251/ylbKIbpe7TpGxfJ+9kv6BLkLBXIjjspbgbnIBNqlI23tRnTWT0snUIw==",
			"peerDependencies": {
				"react": {
					"specifier": "^18.3.1",
					"version": "18.3.1",
				},
			},
			"dependencies": {
				"loose-envify": "1.4.0",
				"scheduler": "0.23.2",
			},
		},

		"react-dom@19.1.0": {
			"integrity": "sha512-Xs1hdnE+DyKgeHJeJznQmYMIBG3TKIHJJT95Q58nHLSrElKlGQqDTR2HQ9fx5CN/Gk6Vh/kupBTDLU11/nDk/g==",
			"peerDependencies": {
				"react": {
					"specifier": "^19.1.0",
					"version": "19.1.0",
				},
			},
			"dependencies": {
				"scheduler": "0.26.0",
			},
		},

		"react@18.3.1": {
			"integrity": "sha512-wS+hAgJShR0KhEvPJArfuPVN1+Hz1t0Y6n5jLrGQbkb4urgPE/0Rve+1kMB1v/oWgHgm4WIcV+i7F2pTVj+2iQ==",
			"engines": {"node": ">=0.10.0"},
			"dependencies": {
				"loose-envify": "1.4.0",
			},
		},

		"react@19.0.0": {
			"integrity": "sha512-V8AVnmPIICiWpGfm6GLzCR/W5FXLchHop40W4nXBmdlEceh16rCN8O8LNWm5bh5XUX91fh7KpA+W0TgMKmgTpQ==",
			"engines": {"node": ">=0.10.0"},
		},

		"react@19.1.0": {
			"integrity": "sha512-FS+XFBNvn3GTAWq26joslQgWNoFu08F4kl0J4CgdNKADkdSGXQyTCnKteIAJy96Br6YbpEU1LSzV5dYtjMkMDg==",
			"engines": {"node": ">=0.10.0"},
		},

		"scheduler@0.23.2": {
			"integrity": "sha512-UOShsPwz7NrMUqhR6t0hWjFduvOzbtv7toDH1/hIrfRNIDBnnBWd0CwJTGvTpngVlmwGCdP9/Zl/tVrDqcuYzQ==",
			"dependencies": {
				"loose-envify": "1.4.0",
			},
		},

		"scheduler@0.26.0": {
			"integrity": "sha512-NlHwttCI/l5gCPR3D1nNXtWABUmBwvZpEQiD4IXSbIDq8BzLIK/7Ir5gTFSGZDUu37K5cMNp0hFtzO38sC7gWA==",
		},

		"use-sync-external-store@1.4.0": {
			"integrity": "sha512-9WXSPC5fMv61vaupRkCKCxsPxBocVnwakBEkMIHHpkTTg6icbJtg6jzgtLDm4bl3cSHAca52rYWih0k4K3PfHw==",
			"peerDependencies": {
				"react": "^16.8.0 || ^17.0.0 || ^18.0.0 || ^19.0.0",
			},
			"snapshots": [
				{
					"peerDependencies": {
						"react": {
							"version": "18.3.1",
						},
					},
				},
				{
					"peerDependencies": {
						"react": {
							"version": "19.1.0",
						},
					},
				},
			],
		},

		"use-sync-external-store@1.5.0": {
			"integrity": "sha512-Rb46I4cGGVBmjamjphe8L/UnvJD+uPPtTkNvX5mZgqdbavhI4EbgIWJiIHXJ8bc/i9EQGPRh4DwEURJ552Do0A==",
			"peerDependencies": {
				"react": "^16.8.0 || ^17.0.0 || ^18.0.0 || ^19.0.0",
			},
			"snapshots": [
				{
					"peerDependencies": {
						"react": {
							"version": "18.3.1",
						},
					},
				},
				{
					"peerDependencies": {
						"react": {
							"version": "19.0.0",
						},
					},
				},
				{
					"peerDependencies": {
						"react": {
							"version": "19.1.0",
						},
					},
				},
			],
		},
	},
}
`

const SIBLING_PIN_V9 = `lockfileVersion: '9.0'

settings:
  autoInstallPeers: false
  excludeLinksFromLockfile: false
  injectWorkspacePackages: true

importers:

  .: {}

  apps/a0:
    dependencies:
      '@l/l0':
        specifier: workspace:*
        version: file:packages/l0(react-dom@18.3.1(react@18.3.1))(react@18.3.1)
      react-dom:
        specifier: 18.3.1
        version: 18.3.1(react@18.3.1)
      use-sync-external-store:
        specifier: 1.4.0
        version: 1.4.0(react@18.3.1)

  apps/a1:
    dependencies:
      '@l/l1':
        specifier: workspace:*
        version: link:../../packages/l1
      '@l/l2':
        specifier: workspace:*
        version: file:packages/l2(react-dom@19.1.0(react@19.1.0))(react@19.1.0)
      react:
        specifier: 19.1.0
        version: 19.1.0
      react-dom:
        specifier: 19.1.0
        version: 19.1.0(react@19.1.0)
      use-sync-external-store:
        specifier: 1.4.0
        version: 1.4.0(react@19.1.0)
    dependenciesMeta:
      '@l/l2':
        injected: true

  apps/a2:
    dependencies:
      '@l/l2':
        specifier: workspace:*
        version: file:packages/l2(react-dom@18.3.1(react@18.3.1))(react@18.3.1)
      react:
        specifier: 18.3.1
        version: 18.3.1
      react-dom:
        specifier: 18.3.1
        version: 18.3.1(react@18.3.1)
      use-sync-external-store:
        specifier: 1.4.0
        version: 1.4.0(react@18.3.1)

  apps/a3:
    dependencies:
      '@l/l0':
        specifier: workspace:*
        version: file:packages/l0(react-dom@19.1.0(react@19.1.0))(react@19.1.0)
      '@l/l1':
        specifier: workspace:*
        version: link:../../packages/l1
      '@l/l2':
        specifier: workspace:*
        version: file:packages/l2(react-dom@19.1.0(react@19.1.0))(react@19.1.0)
    dependenciesMeta:
      '@l/l1':
        injected: true
      '@l/l2':
        injected: true

  packages/l0:
    dependencies:
      use-sync-external-store:
        specifier: 1.5.0
        version: 1.5.0(react@19.0.0)
    devDependencies:
      react:
        specifier: 19.0.0
        version: 19.0.0

  packages/l1:
    dependencies:
      '@l/l0':
        specifier: workspace:*
        version: file:packages/l0(react-dom@19.1.0(react@19.1.0))(react@19.1.0)
      use-sync-external-store:
        specifier: 1.5.0
        version: 1.5.0(react@19.1.0)

  packages/l2:
    dependencies:
      '@l/l1':
        specifier: workspace:*
        version: link:../l1

packages:

  '@l/l0@file:packages/l0':
    resolution: {directory: packages/l0, type: directory}
    peerDependencies:
      react: ^18.0.0 || ^19.0.0
      react-dom: ^18.0.0 || ^19.0.0

  '@l/l1@file:packages/l1':
    resolution: {directory: packages/l1, type: directory}
    peerDependencies:
      react: ^18.0.0 || ^19.0.0

  '@l/l2@file:packages/l2':
    resolution: {directory: packages/l2, type: directory}
    peerDependencies:
      react: ^18.0.0 || ^19.0.0
      react-dom: ^18.0.0 || ^19.0.0

  js-tokens@4.0.0:
    resolution: {integrity: sha512-RdJUflcE3cUzKiMqQgsCu06FPu9UdIJO0beYbPhHN4k6apgJtifcoCtT9bcxOpYBtpD2kCM6Sbzg4CausW/PKQ==}

  loose-envify@1.4.0:
    resolution: {integrity: sha512-lyuxPGr/Wfhrlem2CL/UcnUc1zcqKAImBDzukY7Y5F/yQiNdko6+fRLevlw1HgMySw7f611UIY408EtxRSoK3Q==}
    hasBin: true

  react-dom@18.3.1:
    resolution: {integrity: sha512-5m4nQKp+rZRb09LNH59GM4BxTh9251/ylbKIbpe7TpGxfJ+9kv6BLkLBXIjjspbgbnIBNqlI23tRnTWT0snUIw==}
    peerDependencies:
      react: ^18.3.1

  react-dom@19.1.0:
    resolution: {integrity: sha512-Xs1hdnE+DyKgeHJeJznQmYMIBG3TKIHJJT95Q58nHLSrElKlGQqDTR2HQ9fx5CN/Gk6Vh/kupBTDLU11/nDk/g==}
    peerDependencies:
      react: ^19.1.0

  react@18.3.1:
    resolution: {integrity: sha512-wS+hAgJShR0KhEvPJArfuPVN1+Hz1t0Y6n5jLrGQbkb4urgPE/0Rve+1kMB1v/oWgHgm4WIcV+i7F2pTVj+2iQ==}
    engines: {node: '>=0.10.0'}

  react@19.0.0:
    resolution: {integrity: sha512-V8AVnmPIICiWpGfm6GLzCR/W5FXLchHop40W4nXBmdlEceh16rCN8O8LNWm5bh5XUX91fh7KpA+W0TgMKmgTpQ==}
    engines: {node: '>=0.10.0'}

  react@19.1.0:
    resolution: {integrity: sha512-FS+XFBNvn3GTAWq26joslQgWNoFu08F4kl0J4CgdNKADkdSGXQyTCnKteIAJy96Br6YbpEU1LSzV5dYtjMkMDg==}
    engines: {node: '>=0.10.0'}

  scheduler@0.23.2:
    resolution: {integrity: sha512-UOShsPwz7NrMUqhR6t0hWjFduvOzbtv7toDH1/hIrfRNIDBnnBWd0CwJTGvTpngVlmwGCdP9/Zl/tVrDqcuYzQ==}

  scheduler@0.26.0:
    resolution: {integrity: sha512-NlHwttCI/l5gCPR3D1nNXtWABUmBwvZpEQiD4IXSbIDq8BzLIK/7Ir5gTFSGZDUu37K5cMNp0hFtzO38sC7gWA==}

  use-sync-external-store@1.4.0:
    resolution: {integrity: sha512-9WXSPC5fMv61vaupRkCKCxsPxBocVnwakBEkMIHHpkTTg6icbJtg6jzgtLDm4bl3cSHAca52rYWih0k4K3PfHw==}
    peerDependencies:
      react: ^16.8.0 || ^17.0.0 || ^18.0.0 || ^19.0.0

  use-sync-external-store@1.5.0:
    resolution: {integrity: sha512-Rb46I4cGGVBmjamjphe8L/UnvJD+uPPtTkNvX5mZgqdbavhI4EbgIWJiIHXJ8bc/i9EQGPRh4DwEURJ552Do0A==}
    peerDependencies:
      react: ^16.8.0 || ^17.0.0 || ^18.0.0 || ^19.0.0

snapshots:

  '@l/l0@file:packages/l0(react-dom@18.3.1(react@18.3.1))(react@18.3.1)':
    dependencies:
      react: 18.3.1
      react-dom: 18.3.1(react@18.3.1)
      use-sync-external-store: 1.5.0(react@18.3.1)

  '@l/l0@file:packages/l0(react-dom@19.1.0(react@19.1.0))(react@19.1.0)':
    dependencies:
      react: 19.1.0
      react-dom: 19.1.0(react@19.1.0)
      use-sync-external-store: 1.5.0(react@19.1.0)

  '@l/l1@file:packages/l1(react-dom@18.3.1(react@18.3.1))(react@18.3.1)':
    dependencies:
      '@l/l0': file:packages/l0(react-dom@18.3.1(react@18.3.1))(react@18.3.1)
      react: 18.3.1
      use-sync-external-store: 1.5.0(react@18.3.1)
    transitivePeerDependencies:
      - react-dom

  '@l/l1@file:packages/l1(react-dom@19.1.0(react@19.1.0))(react@19.1.0)':
    dependencies:
      '@l/l0': file:packages/l0(react-dom@19.1.0(react@19.1.0))(react@19.1.0)
      react: 19.1.0
      use-sync-external-store: 1.5.0(react@19.1.0)
    transitivePeerDependencies:
      - react-dom

  '@l/l2@file:packages/l2(react-dom@18.3.1(react@18.3.1))(react@18.3.1)':
    dependencies:
      '@l/l1': file:packages/l1(react-dom@18.3.1(react@18.3.1))(react@18.3.1)
      react: 18.3.1
      react-dom: 18.3.1(react@18.3.1)

  '@l/l2@file:packages/l2(react-dom@19.1.0(react@19.1.0))(react@19.1.0)':
    dependencies:
      '@l/l1': file:packages/l1(react-dom@19.1.0(react@19.1.0))(react@19.1.0)
      react: 19.1.0
      react-dom: 19.1.0(react@19.1.0)

  js-tokens@4.0.0: {}

  loose-envify@1.4.0:
    dependencies:
      js-tokens: 4.0.0

  react-dom@18.3.1(react@18.3.1):
    dependencies:
      loose-envify: 1.4.0
      react: 18.3.1
      scheduler: 0.23.2

  react-dom@19.1.0(react@19.1.0):
    dependencies:
      react: 19.1.0
      scheduler: 0.26.0

  react@18.3.1:
    dependencies:
      loose-envify: 1.4.0

  react@19.0.0: {}

  react@19.1.0: {}

  scheduler@0.23.2:
    dependencies:
      loose-envify: 1.4.0

  scheduler@0.26.0: {}

  use-sync-external-store@1.4.0(react@18.3.1):
    dependencies:
      react: 18.3.1

  use-sync-external-store@1.4.0(react@19.1.0):
    dependencies:
      react: 19.1.0

  use-sync-external-store@1.5.0(react@18.3.1):
    dependencies:
      react: 18.3.1

  use-sync-external-store@1.5.0(react@19.0.0):
    dependencies:
      react: 19.0.0

  use-sync-external-store@1.5.0(react@19.1.0):
    dependencies:
      react: 19.1.0
`

const VARIANT_DEPS_V13 = `{
	"lockfileVersion": "13.0",

	"settings": {
		"autoInstallPeers": true,
		"excludeLinksFromLockfile": false,
	},

	"projects": {
		".": {},

		"packages/a": {
			"dependencies": {
				"esbuild": "0.27.7",
				"webpack": "5.114.1",
			},
		},

		"packages/b": {
			"dependencies": {
				"esbuild": "0.28.2",
				"webpack": "5.114.1",
			},
		},
	},

	"packages": {
		"esbuild@0.27.7": {
			"integrity": "sha512-IxpibTjyVnmrIQo5aqNpCgoACA/dTKLTlhMHihVHhdkxKyPO1uBBthumT0rdHmcsk9uMonIWS0m4FljWzILh3w==",
			"engines": {"node": ">=18"},
			"hasBin": true,
		},

		"esbuild@0.28.2": {
			"integrity": "sha512-HKVLS8dvII+xoKW9kmqxbRKrnWEXfJJr/FZhhJmiqIB0e053QNYFqOBouTMO/k5sID4MvCiUCvv8b9M4h32wIA==",
			"engines": {"node": ">=18"},
			"hasBin": true,
		},

		"minimizer-webpack-plugin@5.16.2": {
			"integrity": "sha512-qmfj7mgZ5d70MBx5pzX9kFuOo2CKJl5Vsg+deZsVWtnAhNcxCEjhfVIDJlyNotDOcxFVdgaHjhAvjDG1/TuHSQ==",
			"engines": {"node": ">= 10.13.0"},
			"peerDependencies": {
				"@minify-html/node": {
					"specifier": "*",
					"optional": true,
				},
				"@napi-rs/image": {
					"specifier": "*",
					"optional": true,
				},
				"@swc/core": {
					"specifier": "*",
					"optional": true,
				},
				"@swc/css": {
					"specifier": "*",
					"optional": true,
				},
				"@swc/html": {
					"specifier": "*",
					"optional": true,
				},
				"clean-css": {
					"specifier": "*",
					"optional": true,
				},
				"cssnano": {
					"specifier": "*",
					"optional": true,
				},
				"csso": {
					"specifier": "*",
					"optional": true,
				},
				"esbuild": {
					"specifier": "*",
					"optional": true,
				},
				"html-minifier-terser": {
					"specifier": "*",
					"optional": true,
				},
				"imagemin": {
					"specifier": "*",
					"optional": true,
				},
				"lightningcss": {
					"specifier": "*",
					"optional": true,
				},
				"postcss": {
					"specifier": "*",
					"optional": true,
				},
				"sharp": {
					"specifier": "*",
					"optional": true,
				},
				"svgo": {
					"specifier": "*",
					"optional": true,
				},
				"uglify-js": {
					"specifier": "*",
					"optional": true,
				},
				"webpack": "^5.1.0",
			},
			"snapshots": [
				{
					"peerDependencies": {
						"esbuild": {
							"version": "0.27.7",
						},
						"webpack": {
							"version": "5.114.1",
							"with": {
								"esbuild": "0.27.7",
							},
						},
					},
					"dependencies": {
						"schema-utils": "4.8.7",
					},
				},
				{
					"peerDependencies": {
						"esbuild": {
							"version": "0.28.2",
						},
						"webpack": {
							"version": "5.114.1",
							"with": {
								"esbuild": "0.28.2",
							},
						},
					},
					"dependencies": {
						"schema-utils": {
							"version": "4.8.7",
							"with": {
								"webpack": {
									"version": "5.114.1",
									"with": {
										"esbuild": "0.28.2",
									},
								},
							},
						},
					},
				},
			],
		},

		"schema-utils@4.8.7": {
			"integrity": "sha512-TL0+BLZQMYoG5cSl7jn7SnQKYXMZPrffVBvvQHI47awo/mYo708xdEepGvK6LZ+Y1in9lo7EfcrO7R//OQifZQ==",
			"engines": {"node": ">= 10.13.0"},
			"hasBin": true,
			"peerDependencies": {
				"webpack": {
					"specifier": "^5.0.0",
					"optional": true,
				},
			},
			"snapshots": [
				{
					"peerDependencies": {
						"webpack": {
							"version": "5.114.1",
							"with": {
								"esbuild": "0.27.7",
							},
						},
					},
				},
				{
					"peerDependencies": {
						"webpack": {
							"version": "5.114.1",
							"with": {
								"esbuild": "0.28.2",
							},
						},
					},
				},
			],
		},

		"webpack@5.114.1": {
			"integrity": "sha512-4Qn2TjFK4qojchebykPuxbCMuivN1Ohzr7TtjfsnAsILgHoLBEhEXySI5TaHItJwJMpeyzXcMr889+tRVl5TSg==",
			"engines": {"node": ">=10.13.0"},
			"hasBin": true,
			"peerDependencies": {
				"webpack-cli": {
					"specifier": "*",
					"optional": true,
				},
			},
			"dependencies": {
				"minimizer-webpack-plugin": "5.16.2",
			},
			"snapshots": [
				{
					"peerDependencies": {
						"esbuild": {
							"version": "0.27.7",
							"below": true,
						},
					},
					"dependencies": {
						"schema-utils": "4.8.7",
					},
				},
				{
					"peerDependencies": {
						"esbuild": {
							"version": "0.28.2",
							"below": true,
						},
					},
					"dependencies": {
						"schema-utils": {
							"version": "4.8.7",
							"with": {
								"webpack": {
									"version": "5.114.1",
									"with": {
										"esbuild": "0.28.2",
									},
								},
							},
						},
					},
				},
			],
		},
	},
}
`

const VARIANT_DEPS_V9 = `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

importers:

  .: {}

  packages/a:
    dependencies:
      esbuild:
        specifier: 0.27.7
        version: 0.27.7
      webpack:
        specifier: 5.114.1
        version: 5.114.1(esbuild@0.27.7)

  packages/b:
    dependencies:
      esbuild:
        specifier: 0.28.2
        version: 0.28.2
      webpack:
        specifier: 5.114.1
        version: 5.114.1(esbuild@0.28.2)

packages:

  esbuild@0.27.7:
    resolution: {integrity: sha512-IxpibTjyVnmrIQo5aqNpCgoACA/dTKLTlhMHihVHhdkxKyPO1uBBthumT0rdHmcsk9uMonIWS0m4FljWzILh3w==}
    engines: {node: '>=18'}
    hasBin: true

  esbuild@0.28.2:
    resolution: {integrity: sha512-HKVLS8dvII+xoKW9kmqxbRKrnWEXfJJr/FZhhJmiqIB0e053QNYFqOBouTMO/k5sID4MvCiUCvv8b9M4h32wIA==}
    engines: {node: '>=18'}
    hasBin: true

  minimizer-webpack-plugin@5.16.2:
    resolution: {integrity: sha512-qmfj7mgZ5d70MBx5pzX9kFuOo2CKJl5Vsg+deZsVWtnAhNcxCEjhfVIDJlyNotDOcxFVdgaHjhAvjDG1/TuHSQ==}
    engines: {node: '>= 10.13.0'}
    peerDependencies:
      '@minify-html/node': '*'
      '@napi-rs/image': '*'
      '@swc/core': '*'
      '@swc/css': '*'
      '@swc/html': '*'
      clean-css: '*'
      cssnano: '*'
      csso: '*'
      esbuild: '*'
      html-minifier-terser: '*'
      imagemin: '*'
      lightningcss: '*'
      postcss: '*'
      sharp: '*'
      svgo: '*'
      uglify-js: '*'
      webpack: ^5.1.0
    peerDependenciesMeta:
      '@minify-html/node':
        optional: true
      '@napi-rs/image':
        optional: true
      '@swc/core':
        optional: true
      '@swc/css':
        optional: true
      '@swc/html':
        optional: true
      clean-css:
        optional: true
      cssnano:
        optional: true
      csso:
        optional: true
      esbuild:
        optional: true
      html-minifier-terser:
        optional: true
      imagemin:
        optional: true
      lightningcss:
        optional: true
      postcss:
        optional: true
      sharp:
        optional: true
      svgo:
        optional: true
      uglify-js:
        optional: true

  schema-utils@4.8.7:
    resolution: {integrity: sha512-TL0+BLZQMYoG5cSl7jn7SnQKYXMZPrffVBvvQHI47awo/mYo708xdEepGvK6LZ+Y1in9lo7EfcrO7R//OQifZQ==}
    engines: {node: '>= 10.13.0'}
    hasBin: true
    peerDependencies:
      webpack: ^5.0.0
    peerDependenciesMeta:
      webpack:
        optional: true

  webpack@5.114.1:
    resolution: {integrity: sha512-4Qn2TjFK4qojchebykPuxbCMuivN1Ohzr7TtjfsnAsILgHoLBEhEXySI5TaHItJwJMpeyzXcMr889+tRVl5TSg==}
    engines: {node: '>=10.13.0'}
    hasBin: true
    peerDependencies:
      webpack-cli: '*'
    peerDependenciesMeta:
      webpack-cli:
        optional: true

snapshots:

  esbuild@0.27.7: {}

  esbuild@0.28.2: {}

  minimizer-webpack-plugin@5.16.2(esbuild@0.27.7)(webpack@5.114.1(esbuild@0.27.7)):
    dependencies:
      schema-utils: 4.8.7(webpack@5.114.1(esbuild@0.27.7))
      webpack: 5.114.1(esbuild@0.27.7)
    optionalDependencies:
      esbuild: 0.27.7

  minimizer-webpack-plugin@5.16.2(esbuild@0.28.2)(webpack@5.114.1(esbuild@0.28.2)):
    dependencies:
      schema-utils: 4.8.7(webpack@5.114.1(esbuild@0.28.2))
      webpack: 5.114.1(esbuild@0.28.2)
    optionalDependencies:
      esbuild: 0.28.2

  schema-utils@4.8.7(webpack@5.114.1(esbuild@0.27.7)):
    optionalDependencies:
      webpack: 5.114.1(esbuild@0.27.7)

  schema-utils@4.8.7(webpack@5.114.1(esbuild@0.28.2)):
    optionalDependencies:
      webpack: 5.114.1(esbuild@0.28.2)

  webpack@5.114.1(esbuild@0.27.7):
    dependencies:
      minimizer-webpack-plugin: 5.16.2(esbuild@0.27.7)(webpack@5.114.1(esbuild@0.27.7))
      schema-utils: 4.8.7(webpack@5.114.1(esbuild@0.27.7))
    transitivePeerDependencies:
      - '@minify-html/node'
      - '@napi-rs/image'
      - '@swc/core'
      - '@swc/css'
      - '@swc/html'
      - clean-css
      - cssnano
      - csso
      - esbuild
      - html-minifier-terser
      - imagemin
      - lightningcss
      - postcss
      - sharp
      - svgo
      - uglify-js

  webpack@5.114.1(esbuild@0.28.2):
    dependencies:
      minimizer-webpack-plugin: 5.16.2(esbuild@0.28.2)(webpack@5.114.1(esbuild@0.28.2))
      schema-utils: 4.8.7(webpack@5.114.1(esbuild@0.28.2))
    transitivePeerDependencies:
      - '@minify-html/node'
      - '@napi-rs/image'
      - '@swc/core'
      - '@swc/css'
      - '@swc/html'
      - clean-css
      - cssnano
      - csso
      - esbuild
      - html-minifier-terser
      - imagemin
      - lightningcss
      - postcss
      - sharp
      - svgo
      - uglify-js
`

const AUTO_PEER_OF_TWO_V13 = `{
	"lockfileVersion": "13.0",

	"settings": {
		"autoInstallPeers": true,
		"excludeLinksFromLockfile": false,
	},

	"projects": {
		".": {},

		"packages/a": {
			"dependencies": {
				"eslint-config-prettier": "9.1.2",
			},
		},

		"packages/b": {
			"dependencies": {
				"eslint-config-prettier": {
					"specifier": "9.1.2",
					"with": {
						"eslint": "9.39.5",
					},
				},
				"eslint-plugin-react-hooks": "5.2.0",
			},
		},
	},

	"packages": {
		"eslint-config-prettier@9.1.2": {
			"integrity": "sha512-iI1f+D2ViGn+uvv5HuHVUamg8ll4tN+JRHGc6IJi4TP9Kl976C57fzPXgseXNs8v0iA8aSJpHsTWjDb9QJamGQ==",
			"hasBin": true,
			"peerDependencies": {
				"eslint": ">=7.0.0",
			},
			"snapshots": [
				{
					"peerDependencies": {
						"eslint": {
							"version": "10.17.0",
						},
					},
				},
				{
					"peerDependencies": {
						"eslint": {
							"version": "9.39.5",
						},
					},
				},
			],
		},

		"eslint-plugin-react-hooks@5.2.0": {
			"integrity": "sha512-+f15FfK64YQwZdJNELETdn5ibXEUQmW1DZL6KXhNnc2heoy/sg9VJJeT7n8TlMWouzWqSWavFkIhHyIbIAEapg==",
			"engines": {"node": ">=10"},
			"peerDependencies": {
				"eslint": {
					"specifier": "^3.0.0 || ^4.0.0 || ^5.0.0 || ^6.0.0 || ^7.0.0 || ^8.0.0-0 || ^9.0.0",
					"version": "9.39.5",
				},
			},
		},

		"eslint@10.17.0": {
			"integrity": "sha512-R1P81bAAOJ6qFbOHejCVcrTNSYJkXGLeCbl5Uv6nCUmJwZ5VhCMp/69aFerVxFLe2hfD14vudMFsI9JeLmoMgQ==",
			"engines": {"node": "^20.19.0 || ^22.13.0 || >=24"},
			"hasBin": true,
			"peerDependencies": {
				"jiti": {
					"specifier": "*",
					"optional": true,
				},
			},
			"dependencies": {
				"esquery": "1.7.0",
			},
		},

		"eslint@9.39.5": {
			"integrity": "sha512-DgZS62aPLXKlnxILS/AYCoRvHaZeXceIzlXPkkGGzJWSow1aEk0lbTlxUSlyjC8jcaKxAdOnTDz+o1JFSBsyjw==",
			"engines": {"node": "^18.18.0 || ^20.9.0 || >=21.1.0"},
			"hasBin": true,
			"peerDependencies": {
				"jiti": {
					"specifier": "*",
					"optional": true,
				},
			},
			"dependencies": {
				"esquery": "1.7.0",
			},
		},

		"esquery@1.7.0": {
			"integrity": "sha512-Ap6G0WQwcU/LHsvLwON1fAQX9Zp0A2Y6Y/cJBl9r/JbW90Zyg4/zbG6zzKa2OTALELarYHmKu0GhpM5EO+7T0g==",
			"engines": {"node": ">=0.10"},
			"dependencies": {
				"estraverse": "5.3.0",
			},
		},

		"estraverse@5.3.0": {
			"integrity": "sha512-MMdARuVEQziNTeJD8DgMqmhwR11BRQ/cBP+pLtYdSTnf3MIO8fFeiINEbX36ZdNlfU/7A9f3gUw49B3oQsvwBA==",
			"engines": {"node": ">=4.0"},
		},
	},
}
`

const AUTO_PEER_OF_TWO_V9 = `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

importers:

  .: {}

  packages/a:
    dependencies:
      eslint-config-prettier:
        specifier: 9.1.2
        version: 9.1.2(eslint@10.17.0)

  packages/b:
    dependencies:
      eslint-config-prettier:
        specifier: 9.1.2
        version: 9.1.2(eslint@9.39.5)
      eslint-plugin-react-hooks:
        specifier: 5.2.0
        version: 5.2.0(eslint@9.39.5)

packages:

  eslint-config-prettier@9.1.2:
    resolution: {integrity: sha512-iI1f+D2ViGn+uvv5HuHVUamg8ll4tN+JRHGc6IJi4TP9Kl976C57fzPXgseXNs8v0iA8aSJpHsTWjDb9QJamGQ==}
    hasBin: true
    peerDependencies:
      eslint: '>=7.0.0'

  eslint-plugin-react-hooks@5.2.0:
    resolution: {integrity: sha512-+f15FfK64YQwZdJNELETdn5ibXEUQmW1DZL6KXhNnc2heoy/sg9VJJeT7n8TlMWouzWqSWavFkIhHyIbIAEapg==}
    engines: {node: '>=10'}
    peerDependencies:
      eslint: ^3.0.0 || ^4.0.0 || ^5.0.0 || ^6.0.0 || ^7.0.0 || ^8.0.0-0 || ^9.0.0

  eslint@10.17.0:
    resolution: {integrity: sha512-R1P81bAAOJ6qFbOHejCVcrTNSYJkXGLeCbl5Uv6nCUmJwZ5VhCMp/69aFerVxFLe2hfD14vudMFsI9JeLmoMgQ==}
    engines: {node: ^20.19.0 || ^22.13.0 || >=24}
    hasBin: true
    peerDependencies:
      jiti: '*'
    peerDependenciesMeta:
      jiti:
        optional: true

  eslint@9.39.5:
    resolution: {integrity: sha512-DgZS62aPLXKlnxILS/AYCoRvHaZeXceIzlXPkkGGzJWSow1aEk0lbTlxUSlyjC8jcaKxAdOnTDz+o1JFSBsyjw==}
    engines: {node: ^18.18.0 || ^20.9.0 || >=21.1.0}
    deprecated: This version is no longer supported. Please see https://eslint.org/version-support for other options.
    hasBin: true
    peerDependencies:
      jiti: '*'
    peerDependenciesMeta:
      jiti:
        optional: true

  esquery@1.7.0:
    resolution: {integrity: sha512-Ap6G0WQwcU/LHsvLwON1fAQX9Zp0A2Y6Y/cJBl9r/JbW90Zyg4/zbG6zzKa2OTALELarYHmKu0GhpM5EO+7T0g==}
    engines: {node: '>=0.10'}

  estraverse@5.3.0:
    resolution: {integrity: sha512-MMdARuVEQziNTeJD8DgMqmhwR11BRQ/cBP+pLtYdSTnf3MIO8fFeiINEbX36ZdNlfU/7A9f3gUw49B3oQsvwBA==}
    engines: {node: '>=4.0'}

snapshots:

  eslint-config-prettier@9.1.2(eslint@10.17.0):
    dependencies:
      eslint: 10.17.0

  eslint-config-prettier@9.1.2(eslint@9.39.5):
    dependencies:
      eslint: 9.39.5

  eslint-plugin-react-hooks@5.2.0(eslint@9.39.5):
    dependencies:
      eslint: 9.39.5

  eslint@10.17.0:
    dependencies:
      esquery: 1.7.0

  eslint@9.39.5:
    dependencies:
      esquery: 1.7.0

  esquery@1.7.0:
    dependencies:
      estraverse: 5.3.0

  estraverse@5.3.0: {}
`

const MUTUAL_PEERS_V13 = `{
	"lockfileVersion": "13.0",

	"settings": {
		"autoInstallPeers": true,
		"excludeLinksFromLockfile": false,
	},

	"projects": {
		".": {},

		"packages/a": {
			"dependencies": {
				"@nestjs/platform-express": "10.4.15",
			},
		},
	},

	"packages": {
		"@nestjs/common@10.4.22": {
			"integrity": "sha512-fxJ4v85nDHaqT1PmfNCQ37b/jcv2OojtXTaK1P2uAXhzLf9qq6WNUOFvxBrV4fhQek1EQoT1o9oj5xAZmv3NRw==",
			"peerDependencies": {
				"class-transformer": {
					"specifier": "*",
					"optional": true,
				},
				"class-validator": {
					"specifier": "*",
					"optional": true,
				},
				"reflect-metadata": {
					"specifier": "^0.1.12 || ^0.2.0",
					"version": "0.2.2",
				},
				"rxjs": {
					"specifier": "^7.1.0",
					"version": "7.8.2",
				},
			},
		},

		"@nestjs/core@10.4.22": {
			"integrity": "sha512-6IX9+VwjiKtCjx+mXVPncpkQ5ZjKfmssOZPFexmT+6T9H9wZ3svpYACAo7+9e7Nr9DZSoRZw3pffkJP7Z0UjaA==",
			"peerDependencies": {
				"@nestjs/common": {
					"specifier": "^10.0.0",
					"version": "10.4.22",
				},
				"@nestjs/microservices": {
					"specifier": "^10.0.0",
					"optional": true,
				},
				"@nestjs/platform-express": {
					"specifier": "^10.0.0",
					"version": "10.4.15",
					"optional": true,
				},
				"@nestjs/websockets": {
					"specifier": "^10.0.0",
					"optional": true,
				},
				"reflect-metadata": {
					"specifier": "^0.1.12 || ^0.2.0",
					"version": "0.2.2",
				},
				"rxjs": {
					"specifier": "^7.1.0",
					"version": "7.8.2",
				},
			},
		},

		"@nestjs/platform-express@10.4.15": {
			"integrity": "sha512-63ZZPkXHjoDyO7ahGOVcybZCRa7/Scp6mObQKjcX/fTEq1YJeU75ELvMsuQgc8U2opMGOBD7GVuc4DV0oeDHoA==",
			"peerDependencies": {
				"@nestjs/common": {
					"specifier": "^10.0.0",
					"version": "10.4.22",
				},
				"@nestjs/core": {
					"specifier": "^10.0.0",
					"version": "10.4.22",
				},
			},
		},

		"reflect-metadata@0.2.2": {
			"integrity": "sha512-urBwgfrvVP/eAyXx4hluJivBKzuEbSQs9rKWCrCkbSxNv8mxPcUZKeuoF3Uy4mJl3Lwprp6yy5/39VWigZ4K6Q==",
		},

		"rxjs@7.8.2": {
			"integrity": "sha512-dhKf903U/PQZY6boNNtAGdWbG85WAbjT/1xYoZIC7FAY0yWapOBQVsVrDl58W86//e1VpMNBtRV4MaXfdMySFA==",
		},
	},
}
`

const MUTUAL_PEERS_V9 = `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

importers:

  .: {}

  packages/a:
    dependencies:
      '@nestjs/platform-express':
        specifier: 10.4.15
        version: 10.4.15(@nestjs/common@10.4.22(reflect-metadata@0.2.2)(rxjs@7.8.2))(@nestjs/core@10.4.22)

packages:

  '@nestjs/common@10.4.22':
    resolution: {integrity: sha512-fxJ4v85nDHaqT1PmfNCQ37b/jcv2OojtXTaK1P2uAXhzLf9qq6WNUOFvxBrV4fhQek1EQoT1o9oj5xAZmv3NRw==}
    peerDependencies:
      class-transformer: '*'
      class-validator: '*'
      reflect-metadata: ^0.1.12 || ^0.2.0
      rxjs: ^7.1.0
    peerDependenciesMeta:
      class-transformer:
        optional: true
      class-validator:
        optional: true

  '@nestjs/core@10.4.22':
    resolution: {integrity: sha512-6IX9+VwjiKtCjx+mXVPncpkQ5ZjKfmssOZPFexmT+6T9H9wZ3svpYACAo7+9e7Nr9DZSoRZw3pffkJP7Z0UjaA==}
    peerDependencies:
      '@nestjs/common': ^10.0.0
      '@nestjs/microservices': ^10.0.0
      '@nestjs/platform-express': ^10.0.0
      '@nestjs/websockets': ^10.0.0
      reflect-metadata: ^0.1.12 || ^0.2.0
      rxjs: ^7.1.0
    peerDependenciesMeta:
      '@nestjs/microservices':
        optional: true
      '@nestjs/platform-express':
        optional: true
      '@nestjs/websockets':
        optional: true

  '@nestjs/platform-express@10.4.15':
    resolution: {integrity: sha512-63ZZPkXHjoDyO7ahGOVcybZCRa7/Scp6mObQKjcX/fTEq1YJeU75ELvMsuQgc8U2opMGOBD7GVuc4DV0oeDHoA==}
    peerDependencies:
      '@nestjs/common': ^10.0.0
      '@nestjs/core': ^10.0.0

  reflect-metadata@0.2.2:
    resolution: {integrity: sha512-urBwgfrvVP/eAyXx4hluJivBKzuEbSQs9rKWCrCkbSxNv8mxPcUZKeuoF3Uy4mJl3Lwprp6yy5/39VWigZ4K6Q==}

  rxjs@7.8.2:
    resolution: {integrity: sha512-dhKf903U/PQZY6boNNtAGdWbG85WAbjT/1xYoZIC7FAY0yWapOBQVsVrDl58W86//e1VpMNBtRV4MaXfdMySFA==}

snapshots:

  '@nestjs/common@10.4.22(reflect-metadata@0.2.2)(rxjs@7.8.2)':
    dependencies:
      reflect-metadata: 0.2.2
      rxjs: 7.8.2

  '@nestjs/core@10.4.22(@nestjs/common@10.4.22(reflect-metadata@0.2.2)(rxjs@7.8.2))(@nestjs/platform-express@10.4.15)(reflect-metadata@0.2.2)(rxjs@7.8.2)':
    dependencies:
      '@nestjs/common': 10.4.22(reflect-metadata@0.2.2)(rxjs@7.8.2)
      reflect-metadata: 0.2.2
      rxjs: 7.8.2
    optionalDependencies:
      '@nestjs/platform-express': 10.4.15(@nestjs/common@10.4.22(reflect-metadata@0.2.2)(rxjs@7.8.2))(@nestjs/core@10.4.22)

  '@nestjs/platform-express@10.4.15(@nestjs/common@10.4.22(reflect-metadata@0.2.2)(rxjs@7.8.2))(@nestjs/core@10.4.22)':
    dependencies:
      '@nestjs/common': 10.4.22(reflect-metadata@0.2.2)(rxjs@7.8.2)
      '@nestjs/core': 10.4.22(@nestjs/common@10.4.22(reflect-metadata@0.2.2)(rxjs@7.8.2))(@nestjs/platform-express@10.4.15)(reflect-metadata@0.2.2)(rxjs@7.8.2)

  reflect-metadata@0.2.2: {}

  rxjs@7.8.2: {}
`
