// Git-OID input hashing (v20). On a clean tree every input file's
// content hash IS its git index OID, harvested from the same bulk
// `git ls-files -s --others` spawn that enumerates the file set —
// zero file reads, zero per-file stats, zero SQLite lookups. Dirty /
// untracked files fall back to an in-process git blob OID (identical
// bytes-in → identical hash), so a file's key contribution NEVER
// flips representation across the dirty↔clean transition.
//
// Output-format pins verified empirically (git 2.x):
//   ls-files -s --others -z      → others print bare; staged entries are
//                                  `<mode> <oid> <stage>\t<path>` (split at
//                                  FIRST tab; -z disables quotePath quoting)
//   status --porcelain -z        → `XY <path>`; X∈{R,C} carries the old
//                                  path as a SEPARATE NUL token
//   conflict (stage 1/2/3)       → path repeated once per stage; the
//                                  parser lists it once

import { lstatSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { Cache } from '../src/cache/cache.js'
import { GitFilesCache, populateGitFilesCache } from '../src/cache/git-inputs.js'
import { resolveInputs } from '../src/cache/inputs.js'
import { runGitLsFiles } from '../src/cache/git-inputs.js'
import { computeTaskHash, createHashCache } from '../src/orchestrator/task-hash.js'
import type { TaskNode } from '../src/graph/task-graph.js'
import { git, gitInit } from './helpers/workspace.js'

/** The index OID of a tracked path, from `git ls-files -s`. */
function indexOid(root: string, rel: string): string {
  const line = git(root, 'ls-files', '-s', '--', rel)
  const oid = /^[0-7]{6} ([0-9a-f]+) /.exec(line)?.[1]
  if (oid === undefined) throw new Error(`no index entry for ${rel}: ${line}`)
  return oid
}

function initRepo(root: string): void {
  gitInit(root)
}

describe('Cache.hashFile — git blob OID domain', () => {
  let root: string
  let cache: Cache

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'vx-oid-'))
    initRepo(root)
    cache = new Cache(path.join(root, '.vx', 'cache'))
  })

  afterEach(async () => {
    cache.close()
    await rm(root, { recursive: true, force: true })
  })

  it('matches `git hash-object` for a fixture file', async () => {
    const f = path.join(root, 'a.txt')
    await writeFile(f, 'hello blob\n')
    const expected = git(root, 'hash-object', f).trim()
    expect(await cache.memo.hashFile(f)).toBe(expected)
  })

  it('matches `git hash-object` for empty and binary content', async () => {
    const empty = path.join(root, 'empty.bin')
    await writeFile(empty, '')
    const bin = path.join(root, 'data.bin')
    await writeFile(bin, Buffer.from([0, 1, 2, 255, 0, 42]))
    expect(await cache.memo.hashFile(empty)).toBe(git(root, 'hash-object', empty).trim())
    expect(await cache.memo.hashFile(bin)).toBe(git(root, 'hash-object', bin).trim())
  })

  it('matches `git hash-object` for a file big enough to stream, one by one and in a batch', async () => {
    const big = path.join(root, 'big.bin')
    const bytes = new Uint8Array(9 * 1024 * 1024 + 7)
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31) & 255
    await writeFile(big, bytes)
    const expected = git(root, 'hash-object', big).trim()
    expect(await cache.memo.hashFile(big)).toBe(expected)
    const other = new Cache(path.join(root, '.vx', 'cache2'))
    try {
      expect((await other.memo.hashFiles([big])).get(big)).toBe(expected)
    } finally {
      other.close()
    }
  })

  it('uses sha256 blob OIDs in a sha256 repo', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'vx-oid256-'))
    try {
      const p = Bun.spawnSync({
        cmd: ['git', 'init', '-q', '--object-format=sha256'],
        cwd: dir,
        stdout: 'pipe',
        stderr: 'pipe',
      })
      if (p.exitCode !== 0) return // git too old for sha256 repos — skip
      const f = path.join(dir, 'a.txt')
      await writeFile(f, 'sha256 me\n')
      const c2 = new Cache(path.join(dir, '.vx', 'cache'))
      try {
        const h = await c2.memo.hashFile(f)
        expect(h).toHaveLength(64)
        expect(h).toBe(git(dir, 'hash-object', f).trim())
      } finally {
        c2.close()
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('a symlink hashes as the blob of its target string — the index OID, never the bytes behind it', async () => {
    const target = path.join(root, 'target.txt')
    await writeFile(target, 'behind the link\n')
    const fileLink = path.join(root, 'file-link')
    await symlink('target.txt', fileLink)
    await mkdir(path.join(root, 'dir'))
    const dirLink = path.join(root, 'dir-link')
    await symlink('dir', dirLink)
    const dangling = path.join(root, 'dangling')
    await symlink('nowhere', dangling)
    git(root, 'add', '-A')
    // Every link's fallback hash equals git's index OID for it, under the
    // symlink's mode (item 887: an OID holds no mode).
    expect(await cache.memo.hashFile(fileLink)).toBe(`120000:${indexOid(root, 'file-link')}`)
    expect(await cache.memo.hashFile(dirLink)).toBe(`120000:${indexOid(root, 'dir-link')}`)
    expect(await cache.memo.hashFile(dangling)).toBe(`120000:${indexOid(root, 'dangling')}`)
    // Differential: a file link is NOT its target's content hash.
    expect(await cache.memo.hashFile(fileLink)).not.toBe(await cache.memo.hashFile(target))
    // A retargeted link is a different blob.
    await rm(fileLink)
    await symlink('nowhere', fileLink)
    expect(await cache.memo.hashFile(fileLink)).toBe(await cache.memo.hashFile(dangling))
  })

  it('mtime+size memo returns the same OID without re-reading', async () => {
    const f = path.join(root, 'memo.txt')
    await writeFile(f, 'memo me\n')
    const first = await cache.memo.hashFile(f)
    const second = await cache.memo.hashFile(f)
    expect(second).toBe(first)
    expect(first).toBe(git(root, 'hash-object', f).trim())
  })
})

describe('populateGitFilesCache — index OID harvesting', () => {
  let root: string
  let pkgDir: string

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'vx-oidpop-'))
    initRepo(root)
    pkgDir = path.join(root, 'pkg')
    await mkdir(path.join(pkgDir, 'src'), { recursive: true })
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('clean tracked files and symlinks get their index OID; dirty/untracked/deleted do not', async () => {
    await writeFile(path.join(pkgDir, 'src', 'clean.ts'), 'clean\n')
    await writeFile(path.join(pkgDir, 'src', 'dirty.ts'), 'v1\n')
    await writeFile(path.join(pkgDir, 'src', 'gone.ts'), 'bye\n')
    await symlink('clean.ts', path.join(pkgDir, 'src', 'link.ts'))
    git(root, 'add', '-A')
    git(root, 'commit', '-qm', 'init')
    await writeFile(path.join(pkgDir, 'src', 'dirty.ts'), 'v2\n')
    await writeFile(path.join(pkgDir, 'src', 'new.ts'), 'untracked\n')
    await rm(path.join(pkgDir, 'src', 'gone.ts'))

    const memo = new GitFilesCache()
    await populateGitFilesCache(root, [pkgDir], memo)

    // File LIST visibility identical to the old `--cached --others`
    // command: tracked (even deleted-but-staged) + untracked.
    expect([...(memo.get(pkgDir) ?? [])].sort()).toEqual([
      'src/clean.ts',
      'src/dirty.ts',
      'src/gone.ts',
      'src/link.ts',
      'src/new.ts',
    ])

    const oids = memo.oidsFor(pkgDir)
    expect(oids).toBeDefined()
    const cleanAbs = path.join(pkgDir, 'src', 'clean.ts')
    expect(oids!.get(cleanAbs)).toBe(git(root, 'hash-object', cleanAbs).trim())
    expect(oids!.has(path.join(pkgDir, 'src', 'dirty.ts'))).toBe(false) // modified → untrusted
    expect(oids!.has(path.join(pkgDir, 'src', 'new.ts'))).toBe(false) // untracked → no OID
    // A clean symlink's OID is the blob of its target STRING — the same
    // value hashFile computes for it, so trusting it is sound.
    const linkAbs = path.join(pkgDir, 'src', 'link.ts')
    expect(oids!.get(linkAbs)).toBe(`120000:${indexOid(root, 'pkg/src/link.ts')}`)
    expect(oids!.has(path.join(pkgDir, 'src', 'gone.ts'))).toBe(false) // deleted → untrusted
  })

  it('a git status that FAILS withdraws OID trust entirely, rather than keeping it', async () => {
    // The fail-safe behind the whole OID fast path, and it had no
    // witness. `startGitEnumeration` runs `ls-files` and `status`
    // concurrently: `ls-files` supplies the index OIDs, `status` says
    // which paths are DIRTY, and a dirty path's OID is dropped because
    // the index no longer describes the worktree. When the status spawn
    // fails there is no dirty set at all — so trusting the OIDs anyway
    // would fold a modified file's OLD COMMITTED content into the key.
    // A stale hit, on any repo where `git status` cannot run.
    //
    // The audit that found it (item 570) came from the same hole
    // appearing three times in two days; the code gets this right, and
    // `const trusted = dirty === null ? new Map() : oids` could be
    // deleted with the whole suite green.
    //
    // `status.showUntrackedFiles=bogus` is the fixture: measured, it
    // exits 128 from `git status` while `git ls-files` still exits 0 —
    // which is the one shape that reaches this branch, and an ordinary
    // typo in someone's global gitconfig.
    await writeFile(path.join(pkgDir, 'src', 'a.ts'), 'v1\n')
    // A CLEAN sibling, so the healthy control has an OID to find: with
    // only the modified file, `dirty` drops its OID and the control
    // reads zero either way — which is the control failing to control.
    await writeFile(path.join(pkgDir, 'src', 'clean.ts'), 'clean\n')
    git(root, 'add', '-A')
    git(root, 'commit', '-qm', 'init')
    await writeFile(path.join(pkgDir, 'src', 'a.ts'), 'v2\n')

    // CONTROL: with git healthy this very fixture DOES carry an OID for
    // the OTHER file, so the assertion below is about the status
    // failure and not about OIDs never appearing.
    const healthy = new GitFilesCache()
    await populateGitFilesCache(root, [pkgDir], healthy)
    expect(healthy.oidsFor(pkgDir)?.size).toBeGreaterThan(0)

    git(root, 'config', 'status.showUntrackedFiles', 'bogus')
    const memo = new GitFilesCache()
    await populateGitFilesCache(root, [pkgDir], memo)

    // The file list still comes from ls-files, which is unaffected.
    expect([...(memo.get(pkgDir) ?? [])]).toContain('src/a.ts')
    // But nothing is trusted: every path goes back through hashFile,
    // which reads the worktree bytes that were correct all along.
    expect(memo.oidsFor(pkgDir)?.size ?? 0).toBe(0)
    expect(memo.worktreeDirty).toBeNull()
  })

  it('staged rename drops trust on both sides', async () => {
    await writeFile(path.join(pkgDir, 'src', 'old.ts'), 'rename me\n')
    git(root, 'add', '-A')
    git(root, 'commit', '-qm', 'init')
    git(root, 'mv', 'pkg/src/old.ts', 'pkg/src/renamed.ts')

    const memo = new GitFilesCache()
    await populateGitFilesCache(root, [pkgDir], memo)
    const oids = memo.oidsFor(pkgDir)
    expect(oids!.has(path.join(pkgDir, 'src', 'renamed.ts'))).toBe(false)
    expect(oids!.has(path.join(pkgDir, 'src', 'old.ts'))).toBe(false)
  })

  it('trusts every FILE mode git can stage, and nothing else', async () => {
    // The fast path trusts an index OID for three modes — regular,
    // EXECUTABLE and symlink — and the executable one had no witness:
    // dropping `100755` from the set passed the entire suite (item 499),
    // while dropping either of its neighbours fails rows here. An
    // executable is not exotic (every `scripts/*.sh`), and losing its OID
    // sends it back through `hashFile`, so its key part flips
    // representation for no reason and the read the fast path exists to
    // avoid happens anyway.
    //
    // Asserted mode by mode: dropping any ONE of the three reddens this
    // row and nothing else in the suite reddens for the executable.
    //
    // The gitlink line below (`160000`, a submodule pointer, whose OID is a
    // COMMIT in another repository rather than this path's content) is NOT
    // a control, and saying so is the point. Measured: adding `160000` to
    // the trusted set leaves `sub` without an OID anyway, with or without
    // the directory on disk, because a second mechanism downstream keeps a
    // non-file out of the map. So the assertion cannot fail and is here as
    // a recorded fact, not as a guard — labelling it a control would be
    // the inert-control trap item 496 already paid for once.
    await writeFile(path.join(pkgDir, 'plain.ts'), 'plain\n')
    await writeFile(path.join(pkgDir, 'run.sh'), '#!/bin/sh\necho hi\n')
    await chmod(path.join(pkgDir, 'run.sh'), 0o755)
    await symlink('plain.ts', path.join(pkgDir, 'link.ts'))
    // The chmod stamps run.sh's ctime after its mtime. An index written in
    // the ctime's second with the mtime in an earlier one is the case git
    // cannot see a same-second rewrite in (`sameSecond`), so vx rightly
    // drops that OID: under load the write and the chmod straddled a second
    // and this row failed (2026-11-23). Stage only once that second is over.
    const changedSec = Math.floor(lstatSync(path.join(pkgDir, 'run.sh')).ctimeMs / 1000)
    while (Date.now() < (changedSec + 1) * 1000 + 50) await Bun.sleep(10)
    git(root, 'add', '-A')
    git(root, 'commit', '-qm', 'init')
    const head = git(root, 'rev-parse', 'HEAD').trim()
    git(root, 'update-index', '--add', '--cacheinfo', `160000,${head},pkg/sub`)

    const memo = new GitFilesCache()
    await populateGitFilesCache(root, [pkgDir], memo)
    const oids = memo.oidsFor(pkgDir)
    const trusted = (rel: string): string | undefined => oids!.get(path.join(pkgDir, rel))
    expect({
      plain: trusted('plain.ts'),
      exec: trusted('run.sh'),
      link: trusted('link.ts'),
      gitlink: trusted('sub'),
    }).toEqual({
      plain: indexOid(root, 'pkg/plain.ts'),
      exec: `100755:${indexOid(root, 'pkg/run.sh')}`,
      link: `120000:${indexOid(root, 'pkg/link.ts')}`,
      gitlink: undefined,
    })
  })

  it('a rename CONSUMES its source token, so a bystander keeps its OID', async () => {
    // The header above pins the format — `X∈{R,C}` carries the old path as
    // a SEPARATE NUL token — and the parser's job there is to CONSUME that
    // token, not to record it. Nothing asserted the consumption. Measured
    // (item 498): with the branch removed, the source token is read as a
    // status line of its own, and `'orig.txt'.slice(3)` is `'g.txt'` — so a
    // real, clean, entirely unrelated file loses its trusted OID and is
    // rehashed from the worktree, its key part flipping representation for
    // the duration of somebody else's rename.
    //
    // The row above it ("staged rename drops trust on both sides") cannot
    // see this: it has no bystander, and its own `old.ts` assertion holds
    // either way, because a renamed-away path has left the index and never
    // had an OID to lose.
    //
    // Project dir IS the workspace root here, so the paths the status walk
    // emits are the ones asserted — a rename under `pkg/` would slice to
    // `/src/…`, which names nothing and hides the defect.
    await writeFile(path.join(root, 'orig.txt'), 'rename me\n')
    await writeFile(path.join(root, 'g.txt'), 'innocent bystander\n')
    git(root, 'add', '-A')
    git(root, 'commit', '-qm', 'init')
    git(root, 'mv', 'orig.txt', 'new.txt')

    const memo = new GitFilesCache()
    await populateGitFilesCache(root, [root], memo)
    const oids = memo.oidsFor(root)
    expect(oids!.get(path.join(root, 'g.txt'))).toBe(indexOid(root, 'g.txt'))
    // CONTROL: the rename's own target IS dirty, so this row cannot pass on
    // an enumeration that trusts everything.
    expect(oids!.has(path.join(root, 'new.txt'))).toBe(false)
  })

  // Item 501. An index OID is only the file's content hash when git stores
  // the worktree bytes VERBATIM; under a clean filter (`text`/`eol`/`ident`)
  // the blob is the normalized form while the task reads the worktree file,
  // so a trusted OID folds the SAME key for the CRLF and LF states. The gate
  // that prevents that first asks whether any attributes source exists AT
  // ALL, and there are three of them — each its own conjunct, each dropped
  // separately here.
  //
  // Measured, one placement per source (`a.txt` trusted, false is correct):
  //
  //   detector dropped        placement that breaks it        trusted
  //   in-tree .gitattributes  pkg/sub/.gitattributes          false → TRUE
  //   core.attributesFile     a user-global attributes file   false → TRUE
  //   $GIT_DIR/info/attributes  the repo-local one            false → TRUE
  //
  // The in-tree one needed the DEEPER placement to show itself: a
  // `.gitattributes` at the project dir is also found by `attributesAbove`,
  // which walks repo-root→project, so the first probe said "redundant" and
  // was wrong. Below the project dir nothing else looks.
  const ATTR_SOURCES: Array<[string, (root: string, pkgDir: string) => Promise<void>]> = [
    [
      'a .gitattributes BELOW the project dir, which no ancestor walk reaches',
      async (_root, pkgDir) => {
        await mkdir(path.join(pkgDir, 'sub'), { recursive: true })
        await writeFile(path.join(pkgDir, 'sub', '.gitattributes'), '*.txt text\n')
      },
    ],
    [
      'core.attributesFile, which lives outside the repository entirely',
      async (root, _pkgDir) => {
        const f = path.join(root, 'global-attrs')
        await writeFile(f, '*.txt text\n')
        git(root, 'config', 'core.attributesFile', f)
      },
    ],
    [
      '$GIT_DIR/info/attributes, which is tracked by nothing',
      async (root, _pkgDir) => {
        await mkdir(path.join(root, '.git', 'info'), { recursive: true })
        await writeFile(path.join(root, '.git', 'info', 'attributes'), '*.txt text\n')
      },
    ],
  ]
  for (const [what, plant] of ATTR_SOURCES) {
    it(`distrusts a filtered OID declared by ${what}`, async () => {
      await mkdir(path.join(pkgDir, 'sub'), { recursive: true })
      await writeFile(path.join(pkgDir, 'sub', 'a.txt'), 'line\r\n')
      // The control's file: no `.txt`, so no rule names it.
      await writeFile(path.join(pkgDir, 'plain.md'), 'plain\n')
      await plant(root, pkgDir)
      git(root, 'add', '-A')
      git(root, 'commit', '-qm', 'init')

      const memo = new GitFilesCache()
      await populateGitFilesCache(root, [pkgDir], memo)
      const oids = memo.oidsFor(pkgDir)
      expect(oids!.has(path.join(pkgDir, 'sub', 'a.txt'))).toBe(false)
      // CONTROL, in the same repo: a path the filter does NOT name keeps its
      // OID, so the row cannot pass on a gate that distrusts everything.
      expect(oids!.get(path.join(pkgDir, 'plain.md'))).toBe(indexOid(root, 'pkg/plain.md'))
    })
  }

  it('merge-conflict paths (stage > 0) carry no OID but stay in the file list', async () => {
    await writeFile(path.join(pkgDir, 'f.ts'), 'base\n')
    git(root, 'add', '-A')
    git(root, 'commit', '-qm', 'base')
    const branch = git(root, 'rev-parse', '--abbrev-ref', 'HEAD').trim()
    git(root, 'checkout', '-q', '-b', 'side')
    await writeFile(path.join(pkgDir, 'f.ts'), 'side\n')
    git(root, 'commit', '-aqm', 'side')
    git(root, 'checkout', '-q', branch)
    await writeFile(path.join(pkgDir, 'f.ts'), 'main\n')
    git(root, 'commit', '-aqm', 'main')
    Bun.spawnSync({ cmd: ['git', 'merge', 'side'], cwd: root, stdout: 'pipe', stderr: 'pipe' })

    const memo = new GitFilesCache()
    await populateGitFilesCache(root, [pkgDir], memo)
    // Listed once, not once per stage: a repeat folds the file again.
    expect(memo.get(pkgDir)!.filter((rel) => rel === 'f.ts')).toEqual(['f.ts'])
    expect(memo.oidsFor(pkgDir)!.has(path.join(pkgDir, 'f.ts'))).toBe(false)
    // The listing a nested repository or a re-enumeration takes, the same parser.
    expect(runGitLsFiles(pkgDir).files.filter((rel) => rel === 'f.ts')).toEqual(['f.ts'])
  })

  it('deleted-but-staged file is still excluded from resolved inputs', async () => {
    await writeFile(path.join(pkgDir, 'src', 'keep.ts'), 'keep\n')
    await writeFile(path.join(pkgDir, 'src', 'gone.ts'), 'bye\n')
    git(root, 'add', '-A')
    git(root, 'commit', '-qm', 'init')
    await rm(path.join(pkgDir, 'src', 'gone.ts'))

    const memo = new GitFilesCache()
    await populateGitFilesCache(root, [pkgDir], memo)
    const resolved = await resolveInputs({
      projectDir: pkgDir,
      workspaceRoot: root,
      envSource: {},
      inputs: { files: ['src/**'] },
      ownOutputs: [],
      nestedProjectDirs: [],
      gitFilesCache: memo,
    })
    expect(resolved.files).toEqual([path.join(pkgDir, 'src', 'keep.ts')])
  })
})

describe('GitFilesCache — OID bookkeeping', () => {
  const pkg = '/ws/pkg'

  it('set() replaces the snapshot and drops the project OIDs', () => {
    const memo = new GitFilesCache()
    memo.set(pkg, ['a.ts'])
    memo.setOids(pkg, new Map([[`${pkg}/a.ts`, 'aaaa']]))
    memo.set(pkg, ['a.ts', 'b.ts'])
    expect(memo.oidsFor(pkg)).toBeUndefined()
  })

  it('delete() drops the project OIDs', () => {
    const memo = new GitFilesCache()
    memo.set(pkg, ['a.ts'])
    memo.setOids(pkg, new Map([[`${pkg}/a.ts`, 'aaaa']]))
    memo.delete(pkg)
    expect(memo.oidsFor(pkg)).toBeUndefined()
  })

  it('markOutputsChanged drops OIDs for exactly the changed paths', () => {
    const memo = new GitFilesCache()
    memo.set(pkg, ['src/a.ts', 'dist/out.js'])
    memo.setOids(
      pkg,
      new Map([
        [`${pkg}/src/a.ts`, 'aaaa'],
        [`${pkg}/dist/out.js`, 'dddd'],
      ]),
    )
    memo.markOutputsChanged(pkg, ['dist/out.js'])
    const oids = memo.oidsFor(pkg)
    expect(oids!.get(`${pkg}/src/a.ts`)).toBe('aaaa')
    expect(oids!.has(`${pkg}/dist/out.js`)).toBe(false)
  })

  // A restore marks its outputs before anything reads the OIDs: the mark
  // must not build the map, and the map built later must not hold them.
  it('markOutputsChanged before the lazy OIDs are built drops them once built', () => {
    const memo = new GitFilesCache()
    memo.set(pkg, ['src/a.ts', 'dist/out.js'])
    let builds = 0
    memo.setLazyOids(pkg, () => {
      builds++
      return new Map([
        [`${pkg}/src/a.ts`, 'aaaa'],
        [`${pkg}/dist/out.js`, 'dddd'],
      ])
    })
    memo.markOutputsChanged(pkg, ['dist/out.js'])
    expect(builds).toBe(0)
    const oids = memo.oidsFor(pkg)
    expect(builds).toBe(1)
    expect(oids!.get(`${pkg}/src/a.ts`)).toBe('aaaa')
    expect(oids!.has(`${pkg}/dist/out.js`)).toBe(false)
  })

  // A save or restore of ~800k output files (a cached node_modules) failed
  // the task with "RangeError: Maximum call stack size exceeded": each list
  // was spread into push's arguments.
  it('markOutputsChanged takes a million paths, twice, before the lazy OIDs are built', () => {
    const memo = new GitFilesCache()
    memo.set(pkg, ['src/a.ts'])
    memo.setLazyOids(pkg, () => new Map([[`${pkg}/src/a.ts`, 'aaaa']]))
    const many = Array.from({ length: 1_000_000 }, (_, i) => `dist/${i}`)
    memo.markOutputsChanged(pkg, many)
    memo.markOutputsChanged(pkg, many)
    expect(memo.oidsFor(pkg)!.get(`${pkg}/src/a.ts`)).toBe('aaaa')
  })
})

describe('Cache.key — fileHashes seam', () => {
  let dir: string
  let cache: Cache

  const baseKeyInput = (files: string[]) => ({
    taskId: 'p#build',
    vxVersion: '0.0.0',
    taskConfigHash: 'cfg',
    envValues: [] as Array<[string, string]>,
    inputFiles: files,
    workspaceRoot: dir,
    upstreamHashes: [] as string[],
  })

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'vx-oidkey-'))
    initRepo(dir)
    cache = new Cache(path.join(dir, '.vx', 'cache'))
  })

  afterEach(async () => {
    cache.close()
    vi.restoreAllMocks()
    await rm(dir, { recursive: true, force: true })
  })

  it('mapped paths never touch hashFile (zero stats, zero SQLite)', async () => {
    const f = path.join(dir, 'a.ts')
    await writeFile(f, 'content\n')
    const oid = git(dir, 'hash-object', f).trim()
    const spy = vi.spyOn(cache.memo, 'hashFile')
    await cache.key({ ...baseKeyInput([f]), fileHashes: new Map([[f, oid]]) })
    expect(spy).not.toHaveBeenCalled()
  })

  it('map-fed key equals fallback key for identical content (uniform domain)', async () => {
    const f = path.join(dir, 'a.ts')
    await writeFile(f, 'same bytes\n')
    const oid = git(dir, 'hash-object', f).trim()
    const viaMap = await cache.key({ ...baseKeyInput([f]), fileHashes: new Map([[f, oid]]) })
    const viaDisk = await cache.key(baseKeyInput([f]))
    expect(viaMap).toBe(viaDisk)
  })

  it('paths missing from the map fall back to hashFile', async () => {
    const a = path.join(dir, 'a.ts')
    const b = path.join(dir, 'b.ts')
    await writeFile(a, 'aaa\n')
    await writeFile(b, 'bbb\n')
    const partial = await cache.key({
      ...baseKeyInput([a, b]),
      fileHashes: new Map([[a, git(dir, 'hash-object', a).trim()]]),
    })
    const full = await cache.key(baseKeyInput([a, b]))
    expect(partial).toBe(full)
  })
})

describe('semantic guardrails — key stability across dirty↔clean transitions', () => {
  let root: string
  let pkgDir: string
  let cache: Cache

  const node = (): TaskNode =>
    ({
      id: 'pkg#build',
      projectName: 'pkg',
      projectDir: pkgDir,
      taskName: 'build',
      config: {
        exec: { command: 'noop' },
        inputs: { files: ['src/**'] },
        outputs: { files: [] },
        cache: true,
      },
      deps: [],
      requested: true,
    }) as unknown as TaskNode

  async function keyNow(): Promise<string> {
    const memo = new GitFilesCache()
    await populateGitFilesCache(root, [pkgDir], memo)
    return await computeTaskHash({
      node: node(),
      upstream: [],
      workspaceRoot: root,
      cache,
      nestedProjectDirs: [],
      gitFilesCache: memo,
      hashCache: createHashCache(),
    })
  }

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'vx-oidsem-'))
    initRepo(root)
    pkgDir = path.join(root, 'pkg')
    await mkdir(path.join(pkgDir, 'src'), { recursive: true })
    await writeFile(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'pkg' }))
    await writeFile(path.join(pkgDir, 'src', 'main.ts'), 'original\n')
    git(root, 'add', '-A')
    git(root, 'commit', '-qm', 'init')
    cache = new Cache(path.join(root, '.vx', 'cache'))
  })

  afterEach(async () => {
    cache.close()
    await rm(root, { recursive: true, force: true })
  })

  it('a tracked symlink to a directory is an input: retargeting it moves the key, clean or dirty', async () => {
    // `Bun.file(p).exists()` is false for a directory link and for a dangling
    // one, and the old probe used it: both fell out of the input set, so a
    // retarget — a change git itself reports — replayed the old artifact.
    await mkdir(path.join(root, 'shared-a'), { recursive: true })
    await mkdir(path.join(root, 'shared-b'), { recursive: true })
    const link = path.join(pkgDir, 'src', 'shared')
    await symlink('../../shared-a', link)
    git(root, 'add', '-A')
    git(root, 'commit', '-qm', 'link a')
    const keyA = await keyNow()
    // Dirty retarget: status reports the link modified, the fallback hashes
    // the new target string.
    await rm(link)
    await symlink('../../shared-b', link)
    const keyBDirty = await keyNow()
    expect(keyBDirty).not.toBe(keyA)
    // Committed: the trusted index OID must fold the same value.
    git(root, 'add', '-A')
    git(root, 'commit', '-qm', 'link b')
    expect(await keyNow()).toBe(keyBDirty)
    // Dangling is a state of its own, not "absent".
    await rm(link)
    await symlink('../../gone', link)
    const keyDangling = await keyNow()
    expect(keyDangling).not.toBe(keyBDirty)
    expect(keyDangling).not.toBe(keyA)
    // The files BEHIND a directory link fold after it (linked-inputs.ts):
    // back on shared-a, a file added there moves the key again.
    await rm(link)
    await symlink('../../shared-a', link)
    expect(await keyNow()).toBe(keyA)
    await writeFile(path.join(root, 'shared-a', 'f.txt'), 'x')
    expect(await keyNow()).not.toBe(keyA)
  })

  it('edit changes the key; reverting restores the ORIGINAL key before any commit', async () => {
    const f = path.join(pkgDir, 'src', 'main.ts')
    const clean = await keyNow()
    await writeFile(f, 'edited\n')
    const edited = await keyNow()
    expect(edited).not.toBe(clean)
    await writeFile(f, 'original\n')
    expect(await keyNow()).toBe(clean)
  })

  it('dirty-but-identical content produces the same key as clean', async () => {
    const f = path.join(pkgDir, 'src', 'main.ts')
    const clean = await keyNow()
    // Stage different content, then put the original bytes back in the
    // worktree: status reports the path dirty (index ≠ HEAD, worktree ≠
    // index), so the OID path is off — yet the in-process blob OID of
    // the identical worktree content must reproduce the clean key.
    await writeFile(f, 'staged-detour\n')
    git(root, 'add', 'pkg/src/main.ts')
    await writeFile(f, 'original\n')
    expect(await keyNow()).toBe(clean)
  })

  it('an unmerged path keys its worktree bytes, once: resolved = staged key, markers ≠ either side', async () => {
    const f = path.join(pkgDir, 'src', 'main.ts')
    const branch = git(root, 'rev-parse', '--abbrev-ref', 'HEAD').trim()
    git(root, 'checkout', '-q', '-b', 'side')
    await writeFile(f, 'side\n')
    git(root, 'commit', '-aqm', 'side')
    git(root, 'checkout', '-q', branch)
    await writeFile(f, 'main\n')
    git(root, 'commit', '-aqm', 'main')
    const before = await keyNow()
    Bun.spawnSync({ cmd: ['git', 'merge', 'side'], cwd: root, stdout: 'pipe', stderr: 'pipe' })
    expect(git(root, 'ls-files', '-u').trim().split('\n')).toHaveLength(3)
    // The worktree holds conflict markers: no stage's blob may stand in for it.
    const markers = await keyNow()
    expect(markers).not.toBe(before)
    await writeFile(f, 'side\n')
    git(root, 'add', 'pkg/src/main.ts')
    const sideKey = await keyNow()
    expect(markers).not.toBe(sideKey)
    git(root, 'merge', '--abort')
    await writeFile(f, 'main\n')
    Bun.spawnSync({ cmd: ['git', 'merge', 'side'], cwd: root, stdout: 'pipe', stderr: 'pipe' })
    // Resolved on disk, not yet added: one listing per stage folded the
    // path three times, so the same bytes keyed apart from the clean tree.
    await writeFile(f, 'main\n')
    expect(await keyNow()).toBe(before)
    git(root, 'add', 'pkg/src/main.ts')
    expect(await keyNow()).toBe(before)
  })

  it('untracked file participates via blob OID; committing it does not change the key', async () => {
    const clean = await keyNow()
    await writeFile(path.join(pkgDir, 'src', 'extra.ts'), 'extra\n')
    const withUntracked = await keyNow()
    expect(withUntracked).not.toBe(clean)
    git(root, 'add', '-A')
    git(root, 'commit', '-qm', 'add extra')
    // Same bytes, now clean → index-OID path. Key must not flip.
    expect(await keyNow()).toBe(withUntracked)
  })

  it('clean-tree key derivation does not read file contents or stat input files', async () => {
    await keyNow() // prime: package.json may content-hash once
    const reads: string[] = []
    const origFile = Bun.file
    const bunMut = Bun as unknown as { file: (...fargs: unknown[]) => unknown }
    const origLoose = origFile as unknown as (...fargs: unknown[]) => unknown
    bunMut.file = (...fargs: unknown[]) => {
      const target = fargs[0]
      if (typeof target === 'string' && target.includes(`${path.sep}src${path.sep}`)) {
        reads.push(target)
      }
      return origLoose(...fargs)
    }
    try {
      await keyNow()
    } finally {
      bunMut.file = origLoose
    }
    expect(reads).toEqual([])
  })
})

describe('GitFilesCache — one path string per file', () => {
  let root: string
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  // Each memo key and the OID map spelled its own: a cold 9,603-task run
  // held ~96,000 path strings for ~32,000 files.
  it("the OID map and every resolve take a file's path from its one slot", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'vx-abs-slot-'))
    initRepo(root)
    const pkgDir = path.join(root, 'pkg')
    await mkdir(path.join(pkgDir, 'src'), { recursive: true })
    await writeFile(path.join(pkgDir, 'src', 'a.ts'), 'a\n')
    await writeFile(path.join(pkgDir, 'src', 'b.ts'), 'b\n')
    git(root, 'add', '-A')
    git(root, 'commit', '-qm', 'init')
    const memo = new GitFilesCache()
    await populateGitFilesCache(root, [pkgDir], memo)
    const snapshot = memo.get(pkgDir)!
    const paths = memo.absPaths(snapshot)
    expect(memo.absPaths(snapshot)).toBe(paths)
    // No spelling of a.ts gives this: whatever reads the slot answers it.
    const marked = `${pkgDir}/src/../src/a.ts`
    paths[snapshot.indexOf('src/a.ts')] = marked
    expect([...memo.oidsFor(pkgDir)!.keys()]).toContain(marked)
    const resolve = (ownOutputs: string[]) =>
      resolveInputs({
        projectDir: pkgDir,
        workspaceRoot: root,
        envSource: {},
        inputs: { files: ['src/**'] },
        ownOutputs,
        nestedProjectDirs: [],
        gitFilesCache: memo,
      })
    // Two memo keys: each reads the slot.
    expect((await resolve([])).files).toContain(marked)
    expect((await resolve(['dist/**'])).files).toContain(marked)
    expect(paths[snapshot.indexOf('src/b.ts')]).toBe(path.join(pkgDir, 'src', 'b.ts'))
  })
})

// Git prints untracked files first. Out of order, each task keyed after a
// mid-run listing went through every file of its project: 1,500 of them beside
// 10,000 files and one uncommitted one took 11.9 s and 2.5 GB, not 2.6 s and
// 210 MB (2026-12-22).
it('runGitLsFiles lists in order with an untracked file beside tracked ones', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vx-oid-order-'))
  try {
    initRepo(root)
    for (const f of ['a.txt', 'z.txt']) await writeFile(path.join(root, f), f)
    git(root, 'add', '-A')
    git(root, 'commit', '-qm', 'init')
    await writeFile(path.join(root, 'notes.txt'), 'todo')
    expect(runGitLsFiles(root).files).toEqual(['a.txt', 'notes.txt', 'z.txt'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

describe('runGitLsFiles — a damaged index', () => {
  it('lists the work tree once when an index entry has an empty path', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'vx-oid-empty-'))
    try {
      initRepo(root)
      await writeFile(path.join(root, 'a.txt'), 'a\n')
      // One entry with an empty path and a valid checksum: git lists it as
      // `./`, which read as a nested repository at the work tree listed the
      // work tree again, without end.
      const e = new Uint8Array(64)
      new DataView(e.buffer).setUint32(24, 0o100644)
      const body = new Uint8Array([...Buffer.from('DIRC'), 0, 0, 0, 2, 0, 0, 0, 1, ...e])
      const sum = new Bun.CryptoHasher('sha1').update(body).digest()
      await writeFile(path.join(root, '.git', 'index'), new Uint8Array([...body, ...sum]))
      const child = Bun.spawn(
        [
          process.execPath,
          '-e',
          `const { runGitLsFiles } = await import(${JSON.stringify(path.join(import.meta.dir, '../src/cache/git-inputs.ts'))}); console.log(JSON.stringify(runGitLsFiles(process.argv[1]).files))`,
          root,
        ],
        { stdout: 'pipe', stderr: 'pipe', timeout: 15_000, killSignal: 'SIGKILL' },
      )
      const [out, err] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ])
      expect({ code: await child.exited, err }).toEqual({ code: 0, err: '' })
      expect(JSON.parse(out)).toEqual(['a.txt'])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 30_000)
})
