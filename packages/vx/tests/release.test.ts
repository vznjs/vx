// The decisions the release tasks make before they touch a registry or the
// GitHub API (scripts/release.ts, scripts/auto-release.ts): which version a
// tag names, which npm can publish with provenance, what is published in
// which order and what a re-run skips, which commit is released, and which
// binaries a draft release still needs (scripts/release-assets.ts).
import { describe, expect, it } from 'bun:test'
import path from 'node:path'
import {
  assetsToUpload,
  isPartial,
  releaseFor,
  uploadsFor,
  type Release,
} from '../scripts/release-assets.js'
import { decideRelease, greenCommit, resume, type Git } from '../scripts/auto-release.js'
import {
  awaitServed,
  heldAlready,
  publishAll,
  publishSettled,
  publishTag,
  publishOrder,
  releaseVersion,
  supportsTrustedPublishing,
  tarballUrl,
  oidcClaims,
  publishCommand,
} from '../scripts/release.js'

const message = (f: () => unknown): string => {
  try {
    f()
  } catch (e) {
    return (e as Error).message
  }
  return 'no error'
}

describe('releaseVersion', () => {
  it('takes a tag or a bare version, the v stripped', () => {
    expect(
      ['1.2.3', 'v1.2.3', 'v0.0.484', '1.0.0-rc.1', 'v2.0.0-beta.2-x'].map(releaseVersion),
    ).toEqual(['1.2.3', '1.2.3', '0.0.484', '1.0.0-rc.1', '2.0.0-beta.2-x'])
  })

  it('refuses no version, and anything that is not one', () => {
    expect([undefined, ''].map((raw) => message(() => releaseVersion(raw)))).toEqual([
      'no version (not a release and no input)',
      'no version (not a release and no input)',
    ])
    const bad = ['vv1.2.3', '1.2', 'main', '1.2.3 ', '1.2.3; rm -rf /', '1.2.3\n4.5.6', '1.2.3-']
    expect(bad.map((raw) => message(() => releaseVersion(raw)))).toEqual(
      bad.map((raw) => `not a version: ${raw}`),
    )
  })
})

describe('supportsTrustedPublishing', () => {
  it('is npm 11.5.1 or later, a prerelease by its numbers', () => {
    const versions = [
      '10.9.4',
      '11.4.9',
      '11.5.0',
      '11.5.1',
      '11.5.1-pre.0',
      '11.6.0',
      '11.10.0',
      '12.0.0',
    ]
    expect(versions.filter(supportsTrustedPublishing)).toEqual([
      '11.5.1',
      '11.5.1-pre.0',
      '11.6.0',
      '11.10.0',
      '12.0.0',
    ])
  })
})

describe('publishOrder', () => {
  it('publishes the linux binaries, then @vzn/vx, then every plugin, sorted', () => {
    expect(publishOrder('linux', ['vx-reapi', 'vx-ci'])).toEqual([
      '@vzn/vx-linux-x64',
      '@vzn/vx-linux-arm64',
      'vx',
      'plugins/vx-ci',
      'plugins/vx-reapi',
    ])
  })

  it('publishes only the darwin binaries from the darwin job', () => {
    expect(publishOrder('darwin', ['vx-ci'])).toEqual([
      '@vzn/vx-darwin-x64',
      '@vzn/vx-darwin-arm64',
    ])
  })
})

describe('publishAll', () => {
  const packages = [
    { name: '@vzn/vx-linux-x64', dir: 'a' },
    { name: '@vzn/vx', dir: 'b' },
    { name: '@vzn/vx-otel', dir: 'c' },
  ]

  it('skips what the registry holds at the version and publishes the rest, in order', async () => {
    const asked: string[] = []
    const published: string[] = []
    const log: string[] = []
    await publishAll(
      packages,
      '1.2.3',
      {
        has: (spec) => (asked.push(spec), spec === '@vzn/vx@1.2.3'),
        publish: async (dir) => (published.push(dir), 'published'),
      },
      (line) => void log.push(line),
    )
    expect(asked).toEqual(['@vzn/vx-linux-x64@1.2.3', '@vzn/vx@1.2.3', '@vzn/vx-otel@1.2.3'])
    expect(published).toEqual(['a', 'c'])
    expect(log.filter((l) => !l.startsWith('::'))).toEqual([
      '@vzn/vx@1.2.3 already on the registry — skipping',
    ])
  })

  // v0.0.666: run again past a lost worker, `npm view` did not yet show the
  // @vzn/vx its first run had published, and npm refused it a second time.
  it('goes on past a version npm says it already holds', async () => {
    const published: string[] = []
    const log: string[] = []
    await publishAll(
      packages,
      '1.2.3',
      {
        has: () => false,
        publish: async (dir) => (dir === 'b' ? 'held' : (published.push(dir), 'published')),
      },
      (line) => void log.push(line),
    )
    expect(published).toEqual(['a', 'c'])
    expect(log.filter((l) => !l.startsWith('::'))).toEqual([
      '@vzn/vx@1.2.3 was already published — skipping',
    ])
  })

  it("reads npm's refusal of a version it holds, and only that", () => {
    expect(
      heldAlready(
        'npm error 403 403 Forbidden - PUT https://registry.npmjs.org/@vzn%2fvx - You cannot publish over the previously published versions: 0.0.666.',
      ),
    ).toBe(true)
    expect(heldAlready('npm error 404 Not Found - PUT https://registry.npmjs.org/@vzn%2fvx')).toBe(
      false,
    )
  })

  it('stops at the first publish that fails', async () => {
    const published: string[] = []
    const f = (): Promise<void> =>
      publishAll(
        packages,
        '1.2.3',
        {
          has: () => false,
          publish: async (dir) => {
            if (dir === 'b') throw new Error('npm publish b failed (exit 1)')
            published.push(dir)
            return 'published'
          },
        },
        () => {},
      )
    await expect(f()).rejects.toThrow('npm publish b failed (exit 1)')
    expect(published).toEqual(['a'])
  })
  it('publishes every other plugin past one that fails, then fails naming it', async () => {
    const published: string[] = []
    const f = (): Promise<void> =>
      publishAll(
        [
          ...packages,
          { name: '@vzn/vx-cache', dir: 'd', plugin: true },
          { name: '@vzn/vx-ci', dir: 'e', plugin: true },
        ],
        '1.2.3',
        {
          has: () => false,
          publish: async (dir) => {
            if (dir === 'd') throw new Error('npm publish d failed (exit 1)')
            published.push(dir)
            return 'published'
          },
        },
        () => {},
      )
    await expect(f()).rejects.toThrow('npm publish d failed (exit 1)')
    expect(published).toEqual(['a', 'b', 'c', 'e'])
  })
})

// npm showed @vzn/vx@0.0.656 five minutes before @vzn/vx-linux-x64@0.0.656:
// an install in between took no binary.
describe('publishSettled', () => {
  const packages = [
    { name: '@vzn/vx-linux-x64', dir: 'a' },
    { name: '@vzn/vx-linux-arm64', dir: 'b' },
    { name: '@vzn/vx', dir: 'c' },
    { name: '@vzn/vx-otel', dir: 'd', plugin: true },
  ]
  const drive = async (settle: (names: string[], did: string[]) => Promise<void>) => {
    const did: string[] = []
    const err = await publishSettled(
      packages,
      '1.2.3',
      { has: () => false, publish: async (dir) => (did.push(`publish ${dir}`), 'published') },
      (names) => settle(names, did),
      () => {},
    ).then(
      () => undefined,
      (e: unknown) => (e as Error).message,
    )
    return { did, err }
  }

  it('publishes @vzn/vx only once the registry shows every platform package', async () => {
    const r = await drive(async (names, did) => void did.push(`settle ${names.join(' ')}`))
    expect(r).toEqual({
      did: [
        'publish a',
        'publish b',
        'settle @vzn/vx-linux-x64 @vzn/vx-linux-arm64',
        'publish c',
        'publish d',
      ],
      err: undefined,
    })
  })

  it('publishes no @vzn/vx when a platform package never shows', async () => {
    const r = await drive(async () => {
      throw new Error('npm does not serve: x')
    })
    expect(r).toEqual({ did: ['publish a', 'publish b'], err: 'npm does not serve: x' })
  })

  it('the darwin job, which publishes no @vzn/vx, waits for nothing', async () => {
    const did: string[] = []
    await publishSettled(
      packages.slice(0, 2),
      '1.2.3',
      { has: () => false, publish: async (dir) => (did.push(dir), 'published') },
      async () => void did.push('settle'),
      () => {},
    )
    expect(did).toEqual(['a', 'b'])
  })
})

describe('publishTag', () => {
  // npm refuses to put `latest` on a version below it; a rebuilt older tag
  // (v0.0.647 after v0.0.648) publishes under its own dist-tag instead.
  it('names no tag for a version at or above latest, or a first publish', () => {
    expect(publishTag('0.0.649', '0.0.648')).toBeUndefined()
    expect(publishTag('0.0.648', '0.0.648')).toBeUndefined()
    expect(publishTag('0.0.1', undefined)).toBeUndefined()
  })
  it('names backfill for a version below latest', () => {
    expect(publishTag('0.0.647', '0.0.648')).toBe('backfill')
  })
})

describe('decideRelease', () => {
  const SHA = 'abc123'
  const repo = (state: {
    at?: string
    tags?: string
    ancestor?: boolean
  }): { git: Git; calls: string[] } => {
    const calls: string[] = []
    const git: Git = (args) => {
      calls.push(args.join(' '))
      if (args[0] === 'tag' && args[1] === '--points-at') return { ok: true, out: state.at ?? '' }
      if (args[0] === 'tag' && args[1] === '-l') return { ok: true, out: state.tags ?? '' }
      if (args[0] === 'merge-base') return { ok: state.ancestor ?? false, out: '' }
      throw new Error(`unexpected git ${args.join(' ')}`)
    }
    return { git, calls }
  }

  it('names the tag a commit already carries, and the version before it', () => {
    const { git } = repo({ at: 'v0.0.9\nother', tags: 'v0.0.8\nv0.0.9\nv0.0.10' })
    expect(decideRelease(SHA, git)).toEqual({ release: 'tagged', tag: 'v0.0.9', last: 'v0.0.8' })
  })

  // GitHub answered 502 after the tag: the next run said "already tagged;
  // nothing to release" and the version never came out.
  it('a tagged commit is finished from where the last run stopped', () => {
    const other = { tag_name: 'v0.0.8', draft: false }
    expect([
      resume('v0.0.9', [other]),
      resume('v0.0.9', [other, { tag_name: 'v0.0.9', draft: true }]),
      resume('v0.0.9', [other, { tag_name: 'v0.0.9', draft: false }]),
    ]).toEqual([
      { draft: true, build: true },
      { draft: false, build: true },
      { draft: false, build: false },
    ])
  })

  it('releases a commit whose only tags are not versions', () => {
    const { git } = repo({ at: 'nightly', tags: 'v0.0.8\nv0.0.9', ancestor: true })
    expect(decideRelease(SHA, git)).toEqual({ release: true, last: 'v0.0.9' })
  })

  it('releases after the last tag in version order when it is an ancestor', () => {
    const { git, calls } = repo({ tags: 'v0.0.9\nv0.0.10', ancestor: true })
    expect(decideRelease(SHA, git)).toEqual({ release: true, last: 'v0.0.10' })
    expect(calls).toEqual([
      'tag --points-at abc123',
      'tag -l v* --sort=v:refname',
      'merge-base --is-ancestor v0.0.10 abc123',
    ])
  })

  it('skips a commit the last release is not behind', () => {
    const { git } = repo({ tags: 'v0.0.10', ancestor: false })
    expect(decideRelease(SHA, git)).toEqual({
      release: false,
      reason: 'v0.0.10 is not an ancestor of abc123 — a newer commit is already released; skipping',
    })
  })

  it('releases the first version when there is no tag, asking no ancestry', () => {
    const { git, calls } = repo({})
    expect(decideRelease(SHA, git)).toEqual({ release: true, last: '' })
    expect(calls).toEqual(['tag --points-at abc123', 'tag -l v* --sort=v:refname'])
  })
})

describe('release assets (scripts/release-assets.ts)', () => {
  const release = (tag: string, draft: boolean, assets: string[] = []): Release => ({
    id: 1,
    tag_name: tag,
    draft,
    assets: assets.map((name) => ({ name })),
  })

  it('finds the draft that carries the tag', () => {
    const r = release('v1.2.3', true)
    expect(releaseFor([release('v1.2.2', true), r], 'v1.2.3')).toBe(r)
  })

  it('refuses a missing release', () => {
    expect(message(() => releaseFor([release('v1.2.2', true)], 'v1.2.3'))).toBe(
      'no release for v1.2.3',
    )
  })

  it('passes a published release that carries the set, refuses one that lacks an asset', () => {
    const files = ['vx-linux-x64', 'vx-darwin-arm64']
    const full = release('v1.2.3', false, [
      'THIRD_PARTY_NOTICES.txt',
      'vx-linux-x64',
      'vx-darwin-arm64',
    ])
    expect(uploadsFor('linux', files, full)).toEqual([])
    expect(uploadsFor('darwin', files, full)).toEqual([])
    expect(
      message(() => uploadsFor('linux', files, release('v1.2.3', false, ['vx-linux-x64']))),
    ).toBe(
      'v1.2.3 is already published without THIRD_PARTY_NOTICES.txt; an immutable release takes assets only as a draft',
    )
  })

  it("uploads the os's binaries the release lacks, so a re-run completes the set", () => {
    const files = ['vx-linux-x64', 'vx-darwin-arm64', 'vx-linux-arm64', 'npm', 'vx-darwin-x64']
    expect(assetsToUpload('linux', files, release('v1', true))).toEqual([
      'THIRD_PARTY_NOTICES.txt',
      'vx-linux-arm64',
      'vx-linux-x64',
    ])
    expect(
      assetsToUpload('linux', files, release('v1', true, ['THIRD_PARTY_NOTICES.txt'])),
    ).toEqual(['vx-linux-arm64', 'vx-linux-x64'])
    expect(assetsToUpload('darwin', files, release('v1', true, ['vx-darwin-arm64']))).toEqual([
      'vx-darwin-x64',
    ])
  })

  it('re-uploads an asset a cut upload left partial', () => {
    const r: Release = {
      ...release('v1', true),
      assets: [
        { id: 1, name: 'vx-darwin-arm64', state: 'uploaded' },
        { id: 2, name: 'vx-darwin-x64', state: 'starter' },
      ],
    }
    expect(r.assets.map(isPartial)).toEqual([false, true])
    expect(assetsToUpload('darwin', ['vx-darwin-arm64', 'vx-darwin-x64'], r)).toEqual([
      'vx-darwin-x64',
    ])
  })
})

describe('oidcClaims', () => {
  it('keeps the claims trusted publishing matches, nothing else', () => {
    const part = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url')
    const jwt = `${part({ alg: 'RS256' })}.${part({
      sub: 'repo:vznjs/vx:environment:npm',
      repository: 'vznjs/vx',
      environment: 'npm',
      job_workflow_ref: 'vznjs/vx/.github/workflows/npm.yml@refs/tags/v1.2.3',
      runner_environment: 'github-hosted',
    })}.sig`
    expect(oidcClaims(jwt)).toEqual({
      sub: 'repo:vznjs/vx:environment:npm',
      repository: 'vznjs/vx',
      environment: 'npm',
      job_workflow_ref: 'vznjs/vx/.github/workflows/npm.yml@refs/tags/v1.2.3',
    })
  })
})

describe('publishCommand', () => {
  it('publishes with provenance at the log level that names an OIDC refusal', () => {
    expect(publishCommand('npm', 'dist/npm/a', undefined)).toEqual([
      'npm',
      'publish',
      'dist/npm/a',
      '--access',
      'public',
      '--provenance',
      '--loglevel',
      'verbose',
    ])
    expect(publishCommand('npm', 'd', 'backfill').slice(-2)).toEqual(['--tag', 'backfill'])
  })
})

describe('greenCommit', () => {
  const runs = [
    { head_sha: 'c3', conclusion: null },
    { head_sha: 'c2', conclusion: 'cancelled' },
    { head_sha: 'c1', conclusion: 'success' },
    { head_sha: 'c0', conclusion: 'success' },
  ]

  it('picks the newest commit whose CI passed when none is asked for', () => {
    expect(greenCommit('', runs)).toEqual({ sha: 'c1' })
  })

  it('releases an asked commit only when CI passed on it', () => {
    expect(greenCommit('c0', runs)).toEqual({ sha: 'c0' })
    expect(greenCommit('c2', runs)).toEqual({
      refuse: 'CI did not pass on c2 on main; not releasing it',
    })
  })

  it('counts a run green once every job but Bench passed', () => {
    const job = (name: string, conclusion: string | null) => ({ name, conclusion })
    const ok = [job('VX DTE', 'success'), job('Perf', 'success'), job('Bench', null)]
    const mixed = [
      { head_sha: 'c5', conclusion: null, jobs: [job('VX DTE', null), job('Bench', null)] },
      { head_sha: 'c4', conclusion: null, jobs: ok },
      ...runs,
    ]
    expect(greenCommit('', mixed)).toEqual({ sha: 'c4' })
    expect(greenCommit('c4', mixed)).toEqual({ sha: 'c4' })
    expect(greenCommit('c5', mixed)).toEqual({
      refuse: 'CI did not pass on c5 on main; not releasing it',
    })
    const failed = [job('VX DTE', 'success'), job('Perf', 'failure'), job('Bench', 'success')]
    expect(greenCommit('c6', [{ head_sha: 'c6', conclusion: 'failure', jobs: failed }])).toEqual({
      refuse: 'CI did not pass on c6 on main; not releasing it',
    })
    expect(
      greenCommit('c7', [{ head_sha: 'c7', conclusion: null, jobs: [job('Bench', 'success')] }]),
    ).toEqual({
      refuse: 'CI did not pass on c7 on main; not releasing it',
    })
  })

  it('refuses when main has no green run', () => {
    expect(greenCommit('', runs.slice(0, 2))).toEqual({
      refuse: 'no green CI run on main to release',
    })
  })
})

describe('awaitServed', () => {
  it('names the tarball url npm serves, scoped or not', () => {
    expect([tarballUrl('@vzn/vx-linux-x64', '0.0.646'), tarballUrl('vx', '1.0.0')]).toEqual([
      'https://registry.npmjs.org/@vzn/vx-linux-x64/-/vx-linux-x64-0.0.646.tgz',
      'https://registry.npmjs.org/vx/-/vx-1.0.0.tgz',
    ])
  })

  it('waits while the CDN 404s a tarball, asking only for the ones not yet served', async () => {
    const asked: string[] = []
    let sleeps = 0
    const answers: Record<string, number[]> = { a: [200], b: [404, 404, 200] }
    await awaitServed(
      ['a', 'b'],
      async (url) => (asked.push(url), answers[url]!.shift()!),
      { tries: 5, sleep: async () => void sleeps++ },
      () => {},
    )
    expect({ asked, sleeps }).toEqual({ asked: ['a', 'b', 'b', 'b'], sleeps: 2 })
  })

  it('fails naming what npm still does not serve after the last try', async () => {
    const err = await awaitServed(
      ['a', 'b'],
      async (url) => (url === 'a' ? 200 : 404),
      { tries: 3, sleep: async () => {} },
      () => {},
    ).then(
      () => 'no error',
      (e: Error) => e.message,
    )
    expect(err).toBe('npm does not serve:\n  b')
  })
})

// dte() refuses a task whose upstream, uncached and writing files, runs on
// another platform: its files stay on that machine (v0.0.660's npm run
// stopped there, the linux publish waiting on the darwin upload).
describe('the release graph', () => {
  it('keeps each platform’s chain apart from the other’s', async () => {
    type Task = {
      dependsOn?: string[]
      cache?: boolean
      exec?: {
        command?: string
        platforms?: readonly string[]
        sandbox?: { allow?: { write?: readonly string[] } }
      }
    }
    const tasks = (await import('../vx.config.ts')).default.tasks as Record<string, Task>
    const leaves = (t: Task): boolean =>
      t.cache !== true &&
      (t.exec?.sandbox === undefined || (t.exec.sandbox.allow?.write?.length ?? 0) > 0)
    const below = new Map<string, string[]>()
    for (const [id, t] of Object.entries(tasks))
      for (const d of t.dependsOn ?? []) below.set(d, [...(below.get(d) ?? []), id])
    const crossed: string[] = []
    for (const [id, t] of Object.entries(tasks)) {
      const at = t.exec?.platforms?.[0]
      if (
        !id.startsWith('release.') ||
        t.exec?.command === undefined ||
        at === undefined ||
        !leaves(t)
      )
        continue
      const seen = new Set<string>()
      const walk = [...(below.get(id) ?? [])]
      for (let d = walk.pop(); d !== undefined; d = walk.pop()) {
        if (seen.has(d)) continue
        seen.add(d)
        const there = tasks[d]?.exec
        if (there?.command !== undefined && (there.platforms?.[0] ?? at) !== at)
          crossed.push(`${id} → ${d}`)
        walk.push(...(below.get(d) ?? []))
      }
    }
    expect(crossed).toEqual([])
  })
})

describe('the release scripts', () => {
  // A Mac sandbox may not list the workspace root (seatbelt.ts,
  // darwinAncestorRules), so Bun there never finds the root's
  // node_modules by name: a package only the root declares was "Cannot
  // find module" on the darwin attest of v0.0.661. @vzn/vx takes no
  // dependency for a script, so one the root declares is imported by its
  // path under the root's node_modules, which the task reads.
  it('import only packages @vzn/vx itself declares', async () => {
    const dir = path.join(import.meta.dir, '..')
    const pkg = (await Bun.file(path.join(dir, 'package.json')).json()) as {
      dependencies?: Record<string, string>
      devDependencies?: Record<string, string>
    }
    const own = new Set([
      ...Object.keys(pkg.dependencies ?? {}),
      ...Object.keys(pkg.devDependencies ?? {}),
    ])
    const missing: string[] = []
    for (const file of new Bun.Glob('scripts/release*.ts').scanSync(dir)) {
      const text = await Bun.file(path.join(dir, file)).text()
      for (const [, spec] of text.matchAll(/^import [^'"]*['"]([^'"]+)['"]/gm)) {
        if (spec!.startsWith('.') || spec!.startsWith('node:') || spec!.startsWith('bun')) continue
        const name = spec!.startsWith('@')
          ? spec!.split('/').slice(0, 2).join('/')
          : spec!.split('/')[0]!
        if (name !== '@vzn/vx' && !own.has(name)) missing.push(`${file}: ${name}`)
      }
    }
    expect(missing).toEqual([])
  })
})
