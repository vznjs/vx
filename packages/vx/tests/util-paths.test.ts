// `toPosix` / `relPosix` are four lines of code that decide what a CACHE KEY
// says. `Cache.key()` folds `${relPosix(workspaceRoot, file)}\0${oid}` for
// every input file (src/cache/cache.ts:1279), so a rel that comes out wrong
// is a wrong key — either a stale hit (two distinct files sharing a rel) or a
// cache-wide invalidation (the same file changing rel). The lockfile
// (src/workspace/lockfile.ts:100, src/cli/lock.ts:59) stores rels as MAP KEYS
// that must reproduce byte-for-byte on another machine, and
// `findWorkspaceRoot` feeds a rel straight into `Bun.Glob.match`
// (src/workspace/workspace.ts:92) to decide which directory IS the workspace
// root.
//
// The load-bearing property is counter-intuitive: on this platform `toPosix`
// is the IDENTITY. `path.sep` is '/', so there is nothing to convert, and the
// documented fast path returns the input untouched. That is not merely an
// optimisation — it is the CORRECT answer, because a POSIX filename may
// legally contain a backslash. An implementation that reached for a literal
// '\\' (the "obvious" cross-platform fix) would fold `a\b` and `a/b` onto the
// same rel and hand back the wrong artifact. Most of this file exists to make
// that specific mistake impossible to land quietly.
//
// `paths.ts` is exercised BOTH ways on purpose: `toPosix` is module-internal
// (tests may reach internals, see tests/module-boundaries.test.ts) while
// `relPosix` is on the util CONTRACT, which is the only door its six
// cross-module callers may use.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, spyOn } from 'bun:test'
import {
  asTrees,
  braceAlternatives,
  braceExpansionCount,
  BUN_GLOB_WILDCARDS,
  grantPrefix,
  isLiteralPattern,
  normalizeBunGlob,
  normalizeGlob,
  outputMatcher,
  relPosix as relPosixViaBarrel,
  fixedStart,
  staticPrefix,
  anyTaskGlob,
  taskGlob,
} from '../src/util/index.js'
import { relPosix, toPosix } from '../src/util/paths.js'
import { cpuClock } from './helpers/cpu-clock.js'

/**
 * Every input shape a path string can take here, including the ones that are
 * only legal on POSIX. Reused by the identity, equivalence and no-normalise
 * blocks so none of them can drift into testing a narrower corpus than the
 * others.
 */
const CORPUS: ReadonlyArray<readonly [label: string, value: string]> = [
  ['empty', ''],
  ['dot', '.'],
  ['dot-dot', '..'],
  ['bare root', '/'],
  ['relative file', 'a/b/c.ts'],
  ['absolute file', '/root/pkg/src/index.ts'],
  ['leading ./', './a/b'],
  ['embedded ..', 'a/../b'],
  ['trailing slash', 'a/b/'],
  ['trailing double slash', 'a/b//'],
  ['doubled slash', 'a//b'],
  ['triple slash', '///'],
  ['single backslash', '\\'],
  ['backslash in a name', 'we\\ird.ts'],
  ['backslash as a fake separator', 'a\\b'],
  ['doubled backslash', 'a\\\\b'],
  ['mixed separators', 'a\\b/c\\d'],
  ['windows-looking absolute', 'C:\\Users\\x\\y'],
  ['UNC-looking', '\\\\server\\share'],
  ['newline in a name', 'line\nbreak.ts'],
  ['carriage return', 'cr\rfile.ts'],
  ['tab', 'ta\tb.ts'],
  ['space', 'a b/c d.ts'],
  ['NUL', 'a\0b'],
  ['dotfile', '.hidden/.config'],
  ['NFC é', 'caf\u00e9.ts'],
  ['NFD é', 'cafe\u0301.ts'],
  ['CJK', '日本語/ファイル.ts'],
  ['emoji', '\u{1F389}/party.ts'],
  ['RTL override', '\u202Egnp.exe'],
  ['lone high surrogate', '\uD800'],
  ['lone low surrogate', '\uDFFF'],
  ['glob metacharacters', 'a[b]*?{c}.ts'],
  ['very long', `${'x'.repeat(4096)}/y`],
]

/** What a hard-coded-Windows-separator implementation would return. */
const slashifyBackslashes = (p: string): string => p.split('\\').join('/')

describe('toPosix — the platform premise', () => {
  // Every expectation below flips on Windows. Assert the premise explicitly so
  // a run on another platform fails HERE, naming the reason, instead of
  // producing a wall of confusing diffs in the identity blocks.
  it('runs on a POSIX platform, where path.sep is already "/"', () => {
    expect(path.sep).toBe('/')
    expect(path.sep).toBe(path.posix.sep)
    expect(path.sep).not.toBe(path.win32.sep)
  })
})

describe('toPosix — the fast path is the identity', () => {
  // The headline property. `IS_POSIX` is captured once at module load, so if
  // that constant were ever computed wrongly (or the branch inverted) EVERY
  // input file's rel would change and every cache entry in the world would be
  // orphaned with no version bump and no error.
  for (const [label, value] of CORPUS) {
    it(`returns ${label} unchanged`, () => {
      expect(toPosix(value)).toBe(value)
    })
  }

  it('is the identity over the whole corpus in one assertion', () => {
    // A single failing entry in the per-case list above is easy to skim past;
    // this states the invariant as one fact about the function.
    const changed = CORPUS.filter(([, v]) => toPosix(v) !== v).map(([l]) => l)
    expect(changed).toEqual([])
  })

  it('does not mutate or re-encode a huge string', () => {
    // Called once per input file per key derivation; a hidden copy/normalise
    // on a deep monorepo path would be both a perf and a correctness change.
    const big = 'packages/deep/'.repeat(10_000) + 'index.ts'
    expect(toPosix(big)).toBe(big)
    expect(toPosix(big)).toHaveLength(big.length)
  })
})

describe('toPosix — the fast path is EQUIVALENT to the slow path', () => {
  // `split(x).join('/')` is the identity whenever x === '/', which is exactly
  // when the fast path is taken — so the branch is a pure optimisation and
  // both arms must agree on every input. This is the assertion that fails if
  // anyone hard-codes the separator: `'a\\b'.split('\\').join('/')` is
  // 'a/b', while `.split(path.sep)` leaves it alone.
  it('agrees with p.split(path.sep).join("/") on every corpus entry', () => {
    const disagreed = CORPUS.filter(([, v]) => toPosix(v) !== v.split(path.sep).join('/')).map(
      ([l]) => l,
    )
    expect(disagreed).toEqual([])
  })

  it('the slow path really is a no-op here (the premise of the fast path)', () => {
    // Guards the reasoning above rather than the code: if path.sep stopped
    // being '/', split/join would stop being the identity and the two arms
    // would diverge — which is precisely the Windows case the branch exists
    // for. Stated so the equivalence test can never rot into a tautology.
    for (const [, v] of CORPUS) expect(v.split(path.sep).join('/')).toBe(v)
    expect('a\\b'.split(path.win32.sep).join('/')).toBe('a/b')
  })
})

describe('toPosix — a backslash is a NAME character, not a separator', () => {
  // The sharpest failure this file guards. On Linux only '/' and NUL are
  // forbidden in a filename, so `a\b` is a single legal name. Converting it
  // would make two genuinely different files share one cache-key rel.
  it('keeps a literal backslash, which a slashifying rewrite would destroy', () => {
    expect(toPosix('a\\b')).toBe('a\\b')
    // The bug, spelled out: the two would become indistinguishable.
    expect(slashifyBackslashes('a\\b')).toBe('a/b')
    expect(toPosix('a\\b')).not.toBe(toPosix('a/b'))
  })

  it('never collapses distinct corpus entries onto one another', () => {
    // Injectivity over the whole corpus: the transformation may not merge two
    // inputs. A slashifying implementation merges 'a\\b' with 'a/b' and
    // 'a\\b/c\\d' with... nothing here, but the first pair alone is a stale
    // hit. Deduped by VALUE first so the corpus's own uniqueness is the only
    // thing being asserted about.
    const inputs = [...new Set(CORPUS.map(([, v]) => v))]
    const outputs = new Set(inputs.map(toPosix))
    expect(outputs.size).toBe(inputs.length)

    // ...and the same corpus under the slashifying rewrite genuinely DOES
    // collapse, so the assertion above is discriminating rather than lucky.
    expect(new Set(inputs.map(slashifyBackslashes)).size).toBeLessThan(inputs.length)
  })
})

describe('toPosix — it converts, it does not normalise', () => {
  // Callers rely on `path.relative` (relPosix) or on git enumeration (which
  // already yields clean rels) for normalisation. If toPosix started
  // normalising, `Cache.key` rels would change for every task that has ever
  // hashed a path with a redundant segment — a silent workspace-wide miss.
  it('leaves redundant separators, "." and ".." segments alone', () => {
    expect(toPosix('a//b')).toBe('a//b')
    expect(toPosix('./a/b')).toBe('./a/b')
    expect(toPosix('a/./b')).toBe('a/./b')
    expect(toPosix('a/../b')).toBe('a/../b')
    expect(toPosix('a/b/')).toBe('a/b/')
  })

  it('leaves unicode normalisation form alone', () => {
    // 'café' as one code point and as e+U+0301 are two DIFFERENT directory
    // entries on Linux. Folding them would let one file's artifact restore
    // over the other's.
    const nfc = 'caf\u00e9.ts'
    const nfd = 'cafe\u0301.ts'
    expect(nfc).not.toBe(nfd)
    expect(toPosix(nfc)).toBe(nfc)
    expect(toPosix(nfd)).toBe(nfd)
    expect(toPosix(nfc)).not.toBe(toPosix(nfd))
  })

  it('passes a lone surrogate through without substitution', () => {
    // Contrast with relPosix below, where `path.relative` DOES substitute
    // U+FFFD. Pinned separately so the lossy step is attributed correctly.
    expect(toPosix('\uD800')).toBe('\uD800')
    expect(toPosix('a\uD800b')).toBe('a\uD800b')
  })

  it('passes NUL through (the domain, not the function, excludes it)', () => {
    // A POSIX filename cannot contain NUL, so this is unreachable from the
    // filesystem — but `Cache.key` folds `${rel}\0${oid}`, and that delimiter
    // is only unambiguous BECAUSE the rel domain excludes NUL. Recorded here
    // so the assumption is written down rather than assumed.
    expect(toPosix('a\0b')).toBe('a\0b')
    expect(toPosix('a\0b')).not.toBe(toPosix('ab'))
  })
})

describe('relPosix — shape of the result', () => {
  it('is the empty string when the two paths are the same', () => {
    // Load-bearing: packages/vx-migrate/src/migrate-nx.ts (the Nx mapper) exists purely to map this '' to
    // '.', so a change to 'to itself is "."' would double-map there.
    expect(relPosix('/root', '/root')).toBe('')
    expect(relPosix('/', '/')).toBe('')
    expect(relPosix('/root/', '/root')).toBe('')
    expect(relPosix('/root', '/root/')).toBe('')
  })

  it('descends without a "./" prefix', () => {
    // `Bun.Glob('packages/*')` does NOT match './packages/a' — see the
    // call-site block below. A leading './' would break workspace-root
    // discovery outright.
    expect(relPosix('/root', '/root/a')).toBe('a')
    expect(relPosix('/root', '/root/a/b/c/d.ts')).toBe('a/b/c/d.ts')
    expect(relPosix('/', '/root')).toBe('root')
  })

  it('drops a trailing slash on the target', () => {
    // Directory arguments arrive with and without one depending on the
    // caller; the glob matcher rejects 'packages/a/'.
    expect(relPosix('/root', '/root/a/b/')).toBe('a/b')
    expect(relPosix('/root', '/root/a/b//')).toBe('a/b')
  })

  it('normalises redundant separators and "."/".." segments', () => {
    expect(relPosix('/root//a', '/root/a/b')).toBe('b')
    expect(relPosix('/root/a/..', '/root/c')).toBe('c')
    expect(relPosix('/root', '/root/./a')).toBe('a')
    expect(relPosix('/root', '/root/a/./b/../c')).toBe('a/c')
  })

  it('climbs with ".." when the target is above the base', () => {
    expect(relPosix('/root/a/b', '/root')).toBe('../..')
    expect(relPosix('/a/b/c/d/e', '/a')).toBe('../../../..')
    expect(relPosix('/root', '/')).toBe('..')
  })

  it('routes through the common ancestor for siblings', () => {
    expect(relPosix('/root/a', '/root/b')).toBe('../b')
    expect(relPosix('/root/pkg/a', '/root/pkg/b/c.ts')).toBe('../b/c.ts')
    expect(relPosix('/root', '/other/x')).toBe('../other/x')
  })

  it('does not treat a shared string prefix as containment', () => {
    // '/rootx' starts with '/root' but is not inside it. A `startsWith`-based
    // rel would return 'x/a' and place a foreign file inside the workspace's
    // key namespace.
    expect(relPosix('/root', '/rootx/a')).toBe('../rootx/a')
    expect(relPosix('/root', '/root2')).toBe('../root2')
    expect(relPosix('/a/b', '/a/bc/d')).toBe('../bc/d')
  })

  it('is case-sensitive, matching the filesystem it describes', () => {
    // win32's relative() case-folds; posix's must not, or `Foo.ts` and
    // `foo.ts` — two files that can coexist on Linux — would share a key.
    expect(relPosix('/A', '/a')).toBe('../a')
    expect(relPosix('/root', '/root/Foo.ts')).toBe('Foo.ts')
    expect(relPosix('/root', '/root/Foo.ts')).not.toBe(relPosix('/root', '/root/foo.ts'))
  })

  it('never returns ".", a trailing slash, or a leading "./"', () => {
    // The three shapes every consumer would have to special-case. Swept over
    // a wide set of base/target pairs rather than asserted case by case.
    const bases = ['/root', '/root/', '/root/a', '/']
    const targets = [
      '/root',
      '/root/',
      '/root//',
      '/root/a',
      '/root/a/',
      '/root/a/b/',
      '/root/a/.',
      '/root/a/..',
      '/other',
      '/',
    ]
    for (const from of bases) {
      for (const to of targets) {
        const rel = relPosix(from, to)
        expect({ from, to, rel }).toEqual({
          from,
          to,
          rel: rel === '.' || rel.endsWith('/') || rel.startsWith('./') ? 'BAD SHAPE' : rel,
        })
      }
    }
  })
})

describe('relPosix — separator fidelity is cache-key fidelity', () => {
  // Same class as the toPosix backslash block, but through the composed
  // function the six production call sites actually use.
  it('keeps a backslash inside a directory or file name', () => {
    expect(relPosix('/root', '/root/we\\ird/f.ts')).toBe('we\\ird/f.ts')
    expect(relPosix('/root', '/root/a\\b')).toBe('a\\b')
    expect(relPosix('/root', '/root/packages/we\\ird')).toBe('packages/we\\ird')
  })

  it('a slashifying implementation would alias two distinct input files', () => {
    // The concrete stale hit: `/root/a\b` and `/root/a/b` are different files
    // with different contents, and this is the exact expression a
    // "cross-platform" rewrite produces.
    const withBackslash = relPosix('/root', '/root/a\\b')
    const withSlash = relPosix('/root', '/root/a/b')
    expect(withBackslash).not.toBe(withSlash)
    expect(slashifyBackslashes(withBackslash)).toBe(withSlash)
  })

  it('keeps whitespace, control characters and glob metacharacters verbatim', () => {
    expect(relPosix('/root', '/root/line\nbreak.ts')).toBe('line\nbreak.ts')
    expect(relPosix('/root', '/root/cr\rfile.ts')).toBe('cr\rfile.ts')
    expect(relPosix('/root', '/root/ta\tb.ts')).toBe('ta\tb.ts')
    expect(relPosix('/w s p/a c e', '/w s p/a c e/f g.ts')).toBe('f g.ts')
    expect(relPosix('/root', '/root/a[b]*?{c}.ts')).toBe('a[b]*?{c}.ts')
    expect(relPosix('/root', '/root/.hidden/.x')).toBe('.hidden/.x')
  })

  it('keeps unicode, including two normalisation forms of one grapheme', () => {
    const nfc = 'caf\u00e9.ts'
    const nfd = 'cafe\u0301.ts'
    expect(relPosix('/r', `/r/${nfc}`)).toBe(nfc)
    expect(relPosix('/r', `/r/${nfd}`)).toBe(nfd)
    expect(relPosix('/r', `/r/${nfc}`)).not.toBe(relPosix('/r', `/r/${nfd}`))
    expect(relPosix('/r', '/r/日本語/ファイル.ts')).toBe('日本語/ファイル.ts')
    expect(relPosix('/r', '/r/\u{1F389}/party.ts')).toBe('\u{1F389}/party.ts')
    expect(relPosix('/r', '/r/\u202Egnp.exe')).toBe('\u202Egnp.exe')
  })

  it('maps distinct files under one root to distinct rels', () => {
    // Injectivity is the whole cache-key contract: N different absolute input
    // files must fold N different `${rel}\0${oid}` parts. Every entry below
    // is a genuinely different directory entry on Linux.
    const names = [
      'a/b',
      'a\\b',
      'a b',
      'a\nb',
      'a\tb',
      'A/b',
      'a/B',
      'caf\u00e9',
      'cafe\u0301',
      'a',
      'a.b',
      'a..b',
      '.a',
      'a\0b',
    ]
    const rels = names.map((n) => relPosix('/root', `/root/${n}`))
    expect(new Set(rels).size).toBe(names.length)
    // Discriminating counterpart: the slashifying rewrite collapses the set.
    expect(new Set(rels.map(slashifyBackslashes)).size).toBeLessThan(names.length)
  })
})

describe('relPosix — call-site contracts', () => {
  // src/workspace/workspace.ts:92 — `claimsMember` feeds the rel straight
  // into `Bun.Glob.match` to decide which ancestor IS the workspace root.
  // Getting this wrong is the documented "running from inside a package
  // silently made that package the whole workspace" stale-hit class.
  it('produces exactly the shape Bun.Glob expects for member discovery', () => {
    const root = '/repo'
    expect(new Bun.Glob('packages/*').match(relPosix(root, '/repo/packages/a'))).toBe(true)
    expect(new Bun.Glob('packages/*').match(relPosix(root, '/repo/packages/a/'))).toBe(true)
    expect(new Bun.Glob('apps/*').match(relPosix(root, '/repo/packages/a'))).toBe(false)
    // The shapes that would break it, proving the rel must be bare.
    expect(new Bun.Glob('packages/*').match('./packages/a')).toBe(false)
    expect(new Bun.Glob('packages/*').match('packages/a/')).toBe(false)
  })

  it('keeps a backslash-named member matchable by its glob', () => {
    // A slashified rel gains a segment ('packages/we/ird'), which
    // 'packages/*' rejects — so vx would walk PAST the real workspace root
    // and treat the package as the whole workspace.
    const rel = relPosix('/repo', '/repo/packages/we\\ird')
    expect(new Bun.Glob('packages/*').match(rel)).toBe(true)
    expect(new Bun.Glob('packages/*').match(slashifyBackslashes(rel))).toBe(false)
  })

  // packages/vx-migrate/src/migrate-turbo.ts (the preset import) — the rel becomes an ESM import specifier,
  // prefixed with './' only when it does not already start with '.'.
  it('gives migrate-turbo a rel it can turn into a valid import specifier', () => {
    const spec = (dir: string): string => {
      const rel = relPosix(dir, path.join('/repo', 'vx-preset.ts'))
      return rel.startsWith('.') ? rel : `./${rel}`
    }
    expect(spec('/repo/packages/a')).toBe('../../vx-preset.ts')
    expect(spec('/repo/packages/nested/deep')).toBe('../../../vx-preset.ts')
    // The root project needs the './' the caller adds — pinning that the rel
    // itself is bare here is what makes that branch necessary.
    expect(relPosix('/repo', path.join('/repo', 'vx-preset.ts'))).toBe('vx-preset.ts')
    expect(spec('/repo')).toBe('./vx-preset.ts')
  })

  // src/workspace/lockfile.ts:100 and src/cli/lock.ts:59,98 use the rel as a
  // lockfile map KEY. `vx lock --check` re-derives it in a fresh process on
  // another machine and compares; any nondeterminism is a spurious drift
  // error on every CI run.
  it('is deterministic and does not mutate its arguments', () => {
    const from = '/repo'
    const to = '/repo/packages/a/vx.config.ts'
    const first = relPosix(from, to)
    for (let i = 0; i < 100; i++) expect(relPosix(from, to)).toBe(first)
    expect(from).toBe('/repo')
    expect(to).toBe('/repo/packages/a/vx.config.ts')
    expect(first).toBe('packages/a/vx.config.ts')
  })

  it('reaches production through the util contract as the same function', () => {
    // Every cross-module caller imports from util/index.js
    // (tests/module-boundaries.test.ts forbids reaching paths.ts directly),
    // so a barrel that re-exported something else would make this whole file
    // vacuous for the real code paths.
    expect(relPosixViaBarrel).toBe(relPosix)
    expect(relPosixViaBarrel('/repo', '/repo/a\\b')).toBe('a\\b')
  })

  // src/cache/cache.ts:1279 — the fold `${rel}\0${oid}`. inputFiles are
  // `path.resolve`d absolutes (src/cache/inputs.ts:175,552) and
  // workspaceRoot is absolute, so the production shape is absolute/absolute.
  it('is cwd-independent for the absolute/absolute pairs production uses', () => {
    const from = '/repo'
    const to = '/repo/packages/a/src/index.ts'
    const before = relPosix(from, to)
    const origCwd = process.cwd()
    try {
      process.chdir(os.tmpdir())
      expect(relPosix(from, to)).toBe(before)
    } finally {
      process.chdir(origCwd)
    }
    expect(before).toBe('packages/a/src/index.ts')
    expect(process.cwd()).toBe(origCwd)
  })

  it('IS cwd-dependent when either argument is relative — callers must pass absolutes', () => {
    // Not a defect (path.relative resolves against cwd by definition), but a
    // real reproducibility trap for a cache key: the rel below embeds the
    // machine's cwd. Pinned so anyone tempted to pass a relative path to a
    // key-derivation call site sees what it costs.
    const rel = relPosix('/tmp', 'x')
    expect(rel).toBe(relPosix('/tmp', path.resolve(process.cwd(), 'x')))
    expect(rel).toContain(relPosix('/tmp', process.cwd()))
    // Two relative arguments resolve against the SAME cwd, so that pair
    // happens to stay cwd-independent — the trap is specifically MIXING them.
    const origCwd = process.cwd()
    try {
      process.chdir(os.tmpdir())
      expect(relPosix('a', 'a/b')).toBe('b')
    } finally {
      process.chdir(origCwd)
    }
  })
})

describe('relPosix — documented boundaries', () => {
  it('collapses paths that denote the same file (normalisation, not a collision)', () => {
    // 'a/' and 'a', or 'a//b' and 'a/b', are the SAME directory entry, so one
    // shared rel is correct. Recorded next to the injectivity test above so a
    // reader can tell the two apart.
    expect(relPosix('/root', '/root/a/')).toBe(relPosix('/root', '/root/a'))
    expect(relPosix('/root', '/root/a//b')).toBe(relPosix('/root', '/root/a/b'))
  })

  it('substitutes U+FFFD for a lone surrogate — inside path.relative, not toPosix', () => {
    // A lone surrogate has no UTF-8 form. `path.relative` normalises it away
    // while `toPosix` does not, so two distinct JS strings can share a rel.
    // Unreachable in production (readdir/git enumeration never yield unpaired
    // surrogates, and xxh3 performs the same substitution — see
    // tests/util-hash.test.ts), but attributed precisely here so a future
    // caller hashing raw UTF-16 knows which layer is lossy.
    expect(relPosix('/r', '/r/\uD800')).toBe('\uFFFD')
    expect(relPosix('/r', '/r/a\uD800b')).toBe('a\uFFFDb')
    expect(toPosix('\uD800')).toBe('\uD800')
    expect(relPosix('/r', '/r/\uD800')).toBe(relPosix('/r', '/r/\uDFFF'))
  })

  it('handles a path far past PATH_MAX (it is pure string arithmetic)', () => {
    // Cache-key rels are derived from glob results, never from a syscall on
    // the rel itself, so there is no length ceiling to respect — and a future
    // "guard long paths" change would break deep generated output trees.
    const name = 'x'.repeat(100_000)
    expect(relPosix('/r', `/r/${name}`)).toBe(name)
    const deep = Array.from({ length: 500 }, (_, i) => `seg${i}`).join('/')
    expect(relPosix('/r', `/r/${deep}`)).toBe(deep)
    expect(relPosix(`/r/${deep}`, '/r')).toBe(Array(500).fill('..').join('/'))
  })
})

describe('asTrees', () => {
  it('drops an entry that names nothing once its spelling is folded', () => {
    // `./` and `/` fold to the empty path: kept, it became `''` plus `/**`
    // (E-18's sweep dropped the skip with the suite green).
    expect(asTrees(['./', '/', './/'])).toEqual([])
    // CONTROL: a literal is itself and its tree; a pattern is itself.
    expect(asTrees(['dist/', 'src/*.ts'])).toEqual(['dist', 'dist/**', 'src/*.ts'])
  })

  // A brace was one pattern here: `{src,lib}` never became the `src` and
  // `lib` trees, and `{./src,lib}/**` kept a `./` no git path holds, so an
  // edit under either keyed nothing (a stale hit), and the same output glob
  // saved an empty artifact. Each alternative means what it means alone.
  it('takes each brace alternative as its own entry', () => {
    expect(asTrees(['{src,lib}'])).toEqual(['src', 'src/**', 'lib', 'lib/**'])
    expect(asTrees(['{./src,lib}/**'])).toEqual(['src/**', 'lib/**'])
    expect(asTrees(['{.,src}/*.ts'])).toEqual(['*.ts', 'src/*.ts'])
    expect(asTrees(['{./,src/}*.ts'])).toEqual(['*.ts', 'src/*.ts'])
    const any = anyTaskGlob(asTrees(['{src,lib}', '{.,app}/*.ts']))
    expect(['src/deep/a.ts', 'lib', 'a.ts', 'app/b.ts', 'other/c.ts'].map(any)).toEqual([
      true,
      true,
      true,
      true,
      false,
    ])
  })
})

describe('staticPrefix and a brace set', () => {
  it('reads `{dist,build}/**` as reaching either dir — the prefix is the anchor, not a literal `{dist,build}`', () => {
    expect(staticPrefix('{dist,build}/**')).toBe('.')
    expect(staticPrefix('out/{a,b}/**')).toBe('out')
    expect(staticPrefix('dist/**')).toBe('dist')
  })
})

describe('staticPrefix normalizes the spelling before it takes the prefix', () => {
  it('folds every spelling `normalizeGlob` exists for onto one prefix', () => {
    // Two callers compare or join these: the sandbox baseline joins the
    // prefix onto a directory (and `path.join` folded these on the way, so
    // it never saw the difference), and the deferral gate compares two raw
    // strings (so it did). The spellings below all name `out`.
    for (const g of ['out/**', './out/**', 'out//**', 'out/./**', './out/./**', 'out/']) {
      expect([g, staticPrefix(g)]).toEqual([g, 'out'])
    }
    expect(staticPrefix('./out/sub/**')).toBe('out/sub')
    expect(staticPrefix('./out/app.js')).toBe('out/app.js')
    // A negation keeps its marker — it is a prefix of what is SUBTRACTED,
    // and no caller may read it as a positive reach.
    expect(staticPrefix('!./out/**')).toBe('!out')
    // The controls the folding must not disturb.
    expect(staticPrefix('{dist,build}/**')).toBe('.')
    expect(staticPrefix('**/*.js')).toBe('.')
  })
})

describe('staticPrefix and an ABSOLUTE grant — the root is a prefix', () => {
  it('keeps `/` as the prefix instead of collapsing it to the empty string', () => {
    // Every other row here feeds staticPrefix a project-relative glob,
    // because `inputs`/`outputs` are validated to be relative —
    // absolute entries, `..` segments and negations are all refused at the
    // schema. Sandbox grants are NOT: `exec.sandbox.allow.read` is checked
    // only for being an array of strings, on purpose ("macOS matches them
    // natively, Linux expands them against the filesystem at resolve time"),
    // so an absolute grant is a supported shape and reaches here unfiltered.
    //
    // Both root forms trim to the empty string under a plain trailing-slash
    // strip, and `sandbox/request.ts` feeds this straight to `expandHome`
    // as a read path — where an empty string is not the root, it is
    // whatever the cwd makes of it.
    expect(staticPrefix('/')).toBe('/')
    expect(staticPrefix('/**')).toBe('/')
    // The controls: an absolute grant BELOW the root keeps its whole
    // directory, so the two rules above are about the root and not about
    // absolute paths in general.
    expect(staticPrefix('/usr/**')).toBe('/usr')
    expect(staticPrefix('/usr/lib/**')).toBe('/usr/lib')
    expect(staticPrefix('/usr/lib/libc.so')).toBe('/usr/lib/libc.so')
  })
})

describe('isLiteralPattern — the wildcard ALPHABET, one member at a time', () => {
  // This predicate decides whether a declaration is MATCHED or compared as
  // a string, and one of its three former copies had a smaller character
  // set: `graph/task-graph.ts` omitted `{}`, so `dist/{a,b}.txt` counted as
  // a literal and the overlapping-output refusal compared it to
  // `dist/a.txt` as two unequal strings. Both tasks were accepted and then
  // deleted each other's outputs on every run, green — the exact hazard
  // that refusal exists to prevent (item 495).
  //
  // So the set is asserted MEMBER BY MEMBER rather than as a whole: a row
  // that only tried `*` is what let the gap live, and narrowing the class
  // by one character has to redden something.
  const wildcards: Array<[string, string]> = [
    ['star', 'dist/*.js'],
    ['globstar', 'dist/**'],
    ['question mark', 'dist/a?.txt'],
    ['brace open', 'dist/{a,b}.txt'],
    ['brace close', 'dist/a}.txt'],
  ]
  for (const [what, pattern] of wildcards) {
    it(`treats ${what} as a wildcard`, () => {
      expect([pattern, isLiteralPattern(pattern)]).toEqual([pattern, false])
    })
  }

  it('CONTROL: an ordinary path carrying none of them is a literal', () => {
    // Without this the rows above would also pass on `() => false`, which
    // would turn every literal into a glob and stop `asTrees` giving it a
    // subtree — the item 442 data loss, from the other side.
    for (const lit of ['dist', 'dist/', './dist/app.js', 'a.b.c', 'src/nested/deep.ts']) {
      expect([lit, isLiteralPattern(lit)]).toEqual([lit, true])
    }
  })
})

describe('a task glob is a standard glob: `[...]` is a class, `\\[` escapes', () => {
  it('a bracket or an escape is matched, never compared as a string', () => {
    for (const g of ['app/[id]/page.js', 'dist/ab].txt', 'app/\\[id\\]/page.js']) {
      expect([g, isLiteralPattern(g)]).toEqual([g, false])
    }
    expect(staticPrefix('app/[ab]/x.js')).toBe('app')
    expect(staticPrefix('app/\\[id\\]/**')).toBe('app/[id]')
    expect(staticPrefix('app/\\[id\\]/x.js')).toBe('app/[id]/x.js')
    expect(asTrees(['app/[id]'])).toEqual(['app/[id]'])
  })

  it('normalizing keeps the escape, and is idempotent', () => {
    for (const raw of ['app/\\[id\\]/page.js', '!app/\\[id\\]', 'app/[id]/page.js', 'a\\*b']) {
      expect([raw, normalizeGlob(raw), normalizeGlob(normalizeGlob(raw))]).toEqual([raw, raw, raw])
    }
    expect(normalizeGlob('./app/\\[id\\]/**')).toBe('app/\\[id\\]/**')
  })

  it('taskGlob reads a class, and an escaped bracket as itself', () => {
    const g = taskGlob('app/[id]/**')
    expect([g.match('app/[id]/page.js'), g.match('app/i/page.js'), g.match('app/d/x')]).toEqual([
      false,
      true,
      true,
    ])
    expect(taskGlob('app/\\[id\\]/*.js').match('app/[id]/x.js')).toBe(true)
    expect(taskGlob('app/\\[id\\]/*.js').match('app/i/x.js')).toBe(false)
    expect(asTrees(['app/\\[id\\]'])).toEqual(['app/\\[id\\]', 'app/\\[id\\]/**'])
    expect(anyTaskGlob(asTrees(['app/\\[id\\]']))('app/[id]/page.js')).toBe(true)
  })

  it("taskGlob's RegExp and anyTaskGlob agree with Bun.Glob on every pattern and path", () => {
    // A task glob without a brace or escape matches by a RegExp, and a list
    // of them by one; neither may answer otherwise than Bun.Glob, but for a
    // leading `!`: a matcher never gets an entry's negation, so it is the
    // character, which `Bun.Glob` reads only escaped.
    const patterns = [
      '**/node_modules/**',
      '**/.git/**',
      '**/.vx/**',
      '**/*.tsbuildinfo',
      '**/.vx/projects.lock',
      '**/*.bun-build',
      '**/.????????????????-????????.tmp/**',
      'src/**',
      'src',
      'src/**/*.ts',
      'index.ts',
      'a/**/b',
      '**/*',
      '**',
      '*',
      '*.ts',
      '.*',
      '**/.*',
      'src/*',
      '*/b',
      'a/*',
      '**/*/**',
      'a/**/b/**',
      'a?b',
      '?',
      'd/a?',
      'a.b',
      'a+b',
      '(x)',
      '$x',
      '^x',
      'a|b',
      'x^$',
      'dist/{a,b}.txt',
      '!(a).ts',
      '!a',
      'a!b',
      'app/[id]/**',
      '[ab]',
      'x+y',
      'x(a|b).ts',
      'a/*/c/**/d.js',
      '**/b/**',
      'dist/**',
      'a//b',
      './a',
      'a/../b',
      '**/**',
      'a**b',
      'a\\*b',
      '\u{1F600}?',
      '*\n*',
    ]
    const paths = [
      'node_modules',
      'node_modules/x',
      'a/node_modules/b',
      'x/node_modules',
      '.git/HEAD',
      'a/.vx/c',
      'b.tsbuildinfo',
      'a/b.tsbuildinfo',
      '.tsbuildinfo',
      'a/.tsbuildinfo',
      '.vx/projects.lock',
      'p/.vx/projects.lock',
      'z.bun-build',
      '.0123456789abcdef-01234567.tmp/x',
      'src',
      'src/a.ts',
      'src/.a.ts',
      'src/x/y.ts',
      'src/.d/a.ts',
      'index.ts',
      'a/b',
      'a/x/y/b',
      'a/b/c',
      'b',
      'a.ts',
      '.a.ts',
      '.ts',
      'x/.ts',
      'a.tsx',
      'x.ts/y',
      'dist/a.txt',
      'b.ts',
      'a!b',
      '!a',
      '!(a).ts',
      'app/[id]/page.js',
      'app/i/x',
      'a',
      'x+y',
      'd/ab',
      'q',
      'a/z/c/d.js',
      'a/z/c/k/d.js',
      'b/c',
      'dist',
      'dist/x',
      'a//b',
      'axb',
      'aab',
      'a.b',
      'a+b',
      'aab',
      '(x)',
      'x',
      '$x',
      '^x',
      'a|b',
      'x^$',
      '[ab]',
      'ab',
      '\u{1F600}x',
      '\u{1F600}',
      'a\nb',
      'x(a|b).ts',
      'xa.ts',
      'a/x/b/y',
      'src/',
      'a/../b',
      '../b',
      './a',
    ]
    const native = (p: string): Bun.Glob => new Bun.Glob(p)
    const disagree: string[] = []
    for (const p of patterns) {
      const g = taskGlob(p)
      const any = anyTaskGlob([p, 'zz/never'])
      const raw = native(p.startsWith('!') ? `\\${p}` : p)
      for (const rel of paths) {
        const want = raw.match(rel)
        if (g.match(rel) !== want) disagree.push(`taskGlob ${p} ${rel}`)
        if (any(rel) !== want) disagree.push(`anyTaskGlob ${p} ${rel}`)
      }
    }
    expect(disagree).toEqual([])
  })

  it('a task glob without a brace or escape matches without the native match', () => {
    const native = spyOn(Bun.Glob.prototype, 'match')
    try {
      const g = taskGlob('**/node_modules/**')
      const any = anyTaskGlob(['src/**', '*.json'])
      expect([g.match('src/a.ts'), g.match('a/node_modules/b')]).toEqual([false, true])
      expect([any('src/a.ts'), any('a.json'), any('lib/a.ts')]).toEqual([true, true, false])
      expect(native).toHaveBeenCalledTimes(0)
      // The control: an escape is Bun.Glob's to answer.
      taskGlob('a\\*b').match('a*b')
      expect(native).toHaveBeenCalledTimes(1)
    } finally {
      native.mockRestore()
    }
  })

  it('a brace alternative ending in ** matches below its first directory', () => {
    // Bun.Glob's own match reads that ** as one name, so the nested file
    // fell out of the key and an edit to it was a stale hit.
    const rows = ['src/a.ts', 'src/deep/a.ts', 'lib/x/y/z.ts', 'lib', 'other/a.ts', 'x/a/b']
    const g = taskGlob('{src/**,lib/**}')
    const any = anyTaskGlob(['{src/**,lib/**}', 'zz/never'])
    const bare = taskGlob('{x,**}')
    expect(rows.map((r) => [g.match(r), any(r), bare.match(r)])).toEqual([
      [true, true, true],
      [true, true, true],
      [true, true, true],
      [false, false, true],
      [false, false, true],
      [false, false, true],
    ])
  })

  it("the globs vx does not own keep Bun.Glob's own alphabet", () => {
    // Workspace members and --filter path globs follow npm/pnpm, and a
    // sandbox grant is expanded by a scan that reads the class: its prefix
    // must stop there, or `g/[ab].txt` would be created as a directory.
    expect(BUN_GLOB_WILDCARDS.test('packages/[ab]')).toBe(true)
    expect(grantPrefix('g/[ab].txt')).toBe('g')
    expect(grantPrefix('g/[ab]/**')).toBe('g')
    expect(normalizeBunGlob('packages/[ab]/')).toBe('packages/[ab]/**')
    expect(normalizeBunGlob('packages/\\[ab\\]')).toBe('packages/\\[ab\\]')
    // A task glob reads the same strings the same way.
    expect([staticPrefix('g/[ab].txt'), normalizeGlob('packages/[ab]/')]).toEqual([
      'g',
      'packages/[ab]/**',
    ])
  })
})

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

describe('anyTaskGlob over thousands of globs', () => {
  it('matches exactly the union of its globs, one RegExp or several', () => {
    // Each glob alone is the oracle: anyTaskGlob splits a long list across
    // RegExps, and a path a split drops is a stale hit.
    const disagree: string[] = []
    for (let seed = 1; seed <= 6; seed++) {
      const rnd = mulberry32(seed)
      const int = (n: number): number => Math.floor(rnd() * n)
      const pick = <T>(xs: readonly T[]): T => xs[int(xs.length)]!
      const dir = (): string => pick(['a', 'b', `d${int(9)}`])
      // A numbered name keeps each glob narrow, so a path matches few of them.
      const name = (): string => `f${int(3000)}.${pick(['ts', 'md'])}`
      const seg = (): string => pick(['*', '?', '**', 'd?', dir(), dir()])
      const leaf = (): string =>
        pick([name(), `f${int(3000)}.*`, `*${int(3000)}.ts`, `f${int(300)}?.md`])
      const globs: string[] = []
      const count = 900 + int(2000)
      for (let i = 0; i < count; i++) {
        // Two `**` in a row are Bun.Glob's to match, and one such glob
        // would take the whole list off the RegExp path under test; a
        // trailing `**` would match most paths in the first RegExp.
        const segs = Array.from({ length: int(3) }, seg)
          .filter((s, j, all) => s !== '**' || all[j - 1] !== '**')
          .concat(leaf())
        globs.push(rnd() < 0.05 ? `{${dir()},${dir()}}/${name()}` : segs.join('/'))
      }
      // Half the paths are drawn from a glob, so each RegExp of a split
      // has paths that only it matches.
      const instance = (glob: string): string =>
        glob
          .replace(/^\{([^,]*),([^}]*)\}/, (_, l: string, r: string) => (rnd() < 0.5 ? l : r))
          .split('/')
          .flatMap((s) =>
            s === '**'
              ? Array.from({ length: int(3) }, dir)
              : [
                  s
                    .replace(/\*/g, () => pick(['', 'x', 'yz']))
                    .replace(/\?/g, () => pick(['1', 'q'])),
                ],
          )
          .join('/')
      const one = globs.map((g) => taskGlob(g))
      const any = anyTaskGlob(globs)
      for (let i = 0; i < 2000; i++) {
        const rel =
          rnd() < 0.5
            ? instance(pick(globs))
            : [...Array.from({ length: int(4) }, dir), name()].join('/')
        if (rel === '' || rel.endsWith('/')) continue
        const want = one.some((g) => g.match(rel))
        if (any(rel) !== want) disagree.push(`seed ${seed}: ${rel} want ${want}`)
      }
    }
    expect(disagree).toEqual([])
  })

  it('8000 globs over 20k paths stay linear', () => {
    // Bun's RegExp falls off a cliff past a few thousand alternatives: one
    // alternation of these took 15 s over 200k paths (2026-11-07).
    const globs = asTrees(Array.from({ length: 8000 }, (_, i) => `src/d${i % 500}/f${i * 3}.ts`))
    const paths = Array.from({ length: 20_000 }, (_, i) => `src/d${i % 500}/f${i}.ts`)
    const cpu = cpuClock()
    const any = anyTaskGlob(globs)
    let hits = 0
    for (const p of paths) if (any(p)) hits++
    const ms = cpu()
    const set = new Set(globs)
    expect(hits).toBe(paths.filter((p) => set.has(p)).length)
    expect(ms).toBeLessThan(1000)
  })
})

describe('anyTaskGlob over many ** globs', () => {
  it('answers what each glob compiled alone answers, on seeded random globs and paths', () => {
    // The `**/` globs share one prefix in the list's RegExp: that must not
    // move one verdict, or a key moves.
    let seed = 0x9e3779b9
    const rand = (n: number): number => {
      seed = (seed + 0x6d2b79f5) | 0
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) % n
    }
    const pick = <T>(xs: readonly T[]): T => xs[rand(xs.length)]!
    const names = [
      'a',
      'b',
      'ab',
      '.a',
      'x.ts',
      'a.ts',
      '.ts',
      'f1.ts',
      'node_modules',
      'a+b',
      '(x)',
    ]
    const globNames = [...names, '*', '*.ts', '.*', '?', 'a?', 'f?.ts', '*b', '**']
    const rare = ['{a,b}', '{x,f1}.ts', '[ab]', 'a\\*']
    const glob = (): string => {
      const segs = Array.from({ length: 1 + rand(3) }, () =>
        rand(20) === 0 ? pick(rare) : pick(globNames),
      )
      if (rand(2) === 0) segs.unshift('**')
      return segs.join('/')
    }
    const relPath = (): string => {
      const p = Array.from({ length: 1 + rand(4) }, () => pick(names)).join('/')
      return rand(25) === 0 ? `${p}/` : p
    }
    const rels = Array.from({ length: 300 }, relPath)
    const alone = (globs: readonly string[], rel: string): boolean =>
      globs.some((g) => taskGlob(g).match(rel))
    const disagree: string[] = []
    for (let list = 0; list < 300; list++) {
      const globs = Array.from({ length: 1 + rand(12) }, glob)
      const any = anyTaskGlob(globs)
      const negative = Array.from({ length: rand(3) }, glob)
      const outputs = outputMatcher([...globs, ...negative.map((g) => `!${g}`)])
      const pos = asTrees(globs)
      const neg = asTrees(negative)
      for (const rel of rels) {
        if (any(rel) !== alone(globs, rel)) disagree.push(`${globs.join()} ${rel}`)
        if (outputs(rel) !== (alone(pos, rel) && !alone(neg, rel)))
          disagree.push(`outputs ${globs.join()} !${negative.join()} ${rel}`)
      }
    }
    expect(disagree).toEqual([])
  })

  it('a thousand **/name globs over 50,000 paths stay cheap', () => {
    // Each `(?:.*/)?` alternative was retried at every slash of every path:
    // 1000 such globs took 24 s over 200,000 paths (2026-11-07).
    const globs = Array.from({ length: 1000 }, (_, i) => `**/file${i * 7}.ts`)
    const paths = Array.from(
      { length: 50_000 },
      (_, i) => `p${i % 50}/src/d${i % 37}/s/file${i}.ts`,
    )
    const cpu = cpuClock()
    const any = anyTaskGlob(globs)
    expect(paths.filter((p) => any(p))).toHaveLength(1000)
    expect(cpu()).toBeLessThan(1500)
  })

  it('many stars in one name stay linear on a long name (turborepo#15292)', () => {
    // `[^/]*` per star backtracked: five stars over a 250-character name took
    // 8 s per path, so one such input glob stalled a run.
    const pattern = `**/${'a*'.repeat(5)}b`
    const rel = `${'a/'.repeat(100)}${'a'.repeat(250)}`
    const cpu = cpuClock()
    expect(taskGlob(pattern).match(rel)).toBe(false)
    expect(anyTaskGlob([pattern, 'src/**'])(rel)).toBe(false)
    expect(anyTaskGlob([pattern, 'src/**'])(`x/${'a'.repeat(6)}b`)).toBe(true)
    expect(outputMatcher(['**', `!${pattern}`])(rel)).toBe(true)
    expect(cpu()).toBeLessThan(500)
  })
})

// The schema refuses a brace product past the limit from this count, so it
// must be what expanding returns, without expanding: twenty `{a,b}` took
// seconds to expand only to be counted.
describe('braceExpansionCount', () => {
  it('is the number of globs braceAlternatives returns, when none repeats', () => {
    for (const p of [
      'src/**',
      '{a,b}',
      '{a,b}{c,d,e}',
      '{a,{b,c}d}x{1..3}',
      '{a,b',
      '{a}{b,c}',
      'x{a,b}[{,}]{c,d}',
      '{a,b}/{c,{d,e}}/**',
      '\\{a,b\\}',
      '{{a,b},{c,d}}{e,f}',
      '{01..10}{a..c}',
    ])
      expect([p, braceExpansionCount(p, 1024)]).toEqual([p, braceAlternatives(p).length])
  })

  it('counts a repeat, so it bounds the expansion from above', () => {
    expect([
      braceExpansionCount('{a,a}{1,11}{1,11}', 1024),
      braceAlternatives('{a,a}{1,11}{1,11}').length,
    ]).toEqual([8, 3])
  })

  it('stops at cap + 1', () => {
    expect(braceExpansionCount('{1..1000}{1..1000}', 1024)).toBe(1025)
    expect(braceExpansionCount('{a,b}'.repeat(60), 1024)).toBe(1025)
    expect(braceExpansionCount('{1..32}{1..32}', 1024)).toBe(1024)
  })
})

describe("a task glob's scan finds what its match takes", () => {
  // The save, the clean and a sandbox grant take a scan's word for what a
  // glob names; the key, the restore's check and the clean's one-walk path
  // take the match's. `Bun.Glob`'s scan read a `!` that starts a name as a
  // negation (`out/*/!a` took every other file, `out/!*` none), and its
  // match let a negated class take a `/` (`gen[!.]*` took `gen/notes.txt`),
  // so a clean deleted files no output named and a hit restored nothing.
  it('agrees on every pattern, whole and from its static prefix', () => {
    const files = [
      'd/!a',
      'd/a',
      'd/b',
      'd/!',
      'd/!!',
      'd/x!',
      'd/]a',
      'e/!b',
      '!x/y',
      '!a',
      'a!',
      'x',
      'a/b',
      'ayb',
      'axb',
      'p/a/b',
      'genA.js',
      'gen/notes.txt',
      'gen.js',
    ]
    const patterns = [
      'd/!a',
      'd/!*',
      'd/!',
      '*/!a',
      '*/!*',
      '**/!a',
      'd/x!',
      'd/![ab]',
      'd/!{a,b}',
      '!*',
      '!x/*',
      'a[!x]b',
      'a[^x]b',
      '**/a[!x]b',
      'gen[!.]*',
      'd/[!a]',
      'd/[!]a]',
      'a[!x-]b',
      '{x,!a}',
      'd/{x,!a}',
      'd/{a,}!',
      '{a,}!',
    ]
    const dir = mkdtempSync(path.join(os.tmpdir(), 'vx-scan-match-'))
    try {
      for (const f of files) {
        mkdirSync(path.dirname(path.join(dir, f)), { recursive: true })
        writeFileSync(path.join(dir, f), '')
      }
      const all = [...new Bun.Glob('**').scanSync({ cwd: dir, dot: true })].sort()
      const scan = (glob: string, at: string): string[] => [
        ...taskGlob(glob).scanSync({ cwd: at, dot: true, onlyFiles: true }),
      ]
      const disagree: string[] = []
      for (const p of patterns) {
        const matched = all.filter(anyTaskGlob([p]))
        const own = all.filter((f) => taskGlob(p).match(f))
        const whole = scan(p, dir).sort()
        const prefix = staticPrefix(p)
        // As the save walks it: from the static directory, by the rest.
        const rooted =
          prefix === '.' || !p.startsWith(`${prefix}/`)
            ? whole
            : scan(p.slice(prefix.length + 1), path.join(dir, prefix))
                .map((f) => `${prefix}/${f}`)
                .sort()
        for (const [what, got] of [
          ['scan', whole],
          ['scan from prefix', rooted],
          ['match', own],
        ] as const)
          if (JSON.stringify(got) !== JSON.stringify(matched))
            disagree.push(`${p} ${what} ${JSON.stringify(got)} vs ${JSON.stringify(matched)}`)
      }
      expect(disagree).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('fixedStart', () => {
  it('ends at the first character a match may change', () => {
    for (const [glob, start] of [
      ['config/app*.json', 'config/app'],
      ['./config//app?.json', 'config/app'],
      ['config/app.json', 'config/app.json'],
      ['app/\\[id\\]/page*', 'app/[id]/page'],
      ['src/{a,b}', 'src/'],
      ['src/a@(b|c)', 'src/a'],
      ['src/a@b*', 'src/a@b'],
      ['**/x', ''],
    ] as const)
      expect([glob, fixedStart(glob)]).toEqual([glob, start])
  })
})
