// `src/cache/inputs.ts` decides WHICH FILES fold into every cache key. That
// makes it the narrowest place in the codebase where a one-character change
// becomes a silent wrong answer, in both directions:
//
//   A file wrongly EXCLUDED is a STALE HIT — the key stops moving with the
//   source, vx replays yesterday's artifact and prints `up-to-date`. Nothing
//   throws. The decision log records eight separate stale-hit defects and
//   several of them route through this file.
//
//   A file wrongly INCLUDED is a cache that never hits — a performance bug
//   that reads to the user as "caching is broken".
//
// `tests/inputs.test.ts` already covers the git-enumeration path (gitignore
// cascade, untracked files, deleted-but-tracked, the bulk populate) and the
// basic `cleanOutputs` ownership contract. This file deliberately does NOT
// re-tread that ground. It covers the *resolution semantics* layered on top of
// the git file set: how negation composes, what ALWAYS_IGNORE really matches,
// where the project boundary holds and where it is deliberately absent, and
// which guards are load-bearing versus incidental properties of Bun.Glob.
//
// Several assertions below are FINDINGS: current behaviour that is wrong,
// pinned rather than fixed so the next reader inherits the knowledge instead of
// rediscovering it. Each is marked and states what the correct behaviour would
// be.

import { existsSync, lstatSync, readFileSync } from 'node:fs'
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from 'bun:test'
import { GitFilesCache } from '../src/cache/git-inputs.js'
import {
  cleanOutputPaths,
  cleanOutputs,
  cleanWorkspaceOutputs,
  declaresInput,
  type ProjectFilesCache,
  resolveInputs,
  resolveOutputs,
  resolveWorkspaceOutputs,
} from '../src/cache/inputs.js'
import { loadProjectConfig, validateProjectConfig } from '../src/workspace/project-loader.js'
import type { InputsConfig } from '../src/config.js'
import { relPosix } from '../src/util/index.js'

// Every fixture git-inits a real repo; under full-suite load the default 5s
// hook budget is tight. File-scoped, matching tests/inputs.test.ts.
setDefaultTimeout(30_000)

/**
 * vx defers to `git ls-files` for the input file set and raises a UserError
 * without a work tree, so every fixture that resolves a non-empty glob needs a
 * real repo. Signing is disabled explicitly: a global `commit.gpgsign` plus a
 * GPG agent would hang the fixture waiting for approval.
 */
function gitInit(cwd: string): void {
  for (const args of [
    ['init', '-q'],
    ['config', 'user.email', 'test@vx.local'],
    ['config', 'user.name', 'vx test'],
    ['config', 'commit.gpgsign', 'false'],
  ]) {
    const p = Bun.spawnSync({ cmd: ['git', ...args], cwd, stdout: 'pipe', stderr: 'pipe' })
    if (p.exitCode !== 0) {
      throw new Error(`git ${args.join(' ')} failed: ${new TextDecoder().decode(p.stderr)}`)
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────
// Negation semantics
//
// The mechanism is one partition in `resolveFiles` / `resolveWorkspaceFiles`:
// entries starting with `!` go to `negative`, everything else to `positive`.
// The positives SELECT; the negatives are appended to a flat exclude set
// alongside ALWAYS_IGNORE, the boundary globs, and the task's own outputs.
//
// That is NOT gitignore. gitignore is an ordered last-match-wins scan where a
// later `!` re-includes; here nothing ever re-includes, and position carries no
// meaning at all. Users arrive with the gitignore model, which is why every
// confusion in this block ends in a silently empty input set.
// ─────────────────────────────────────────────────────────────────────────
describe('negation composes by subtraction only — it is not gitignore', () => {
  let root: string
  let projectDir: string

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'vx-neg-'))
    projectDir = path.join(root, 'pkg')
    await mkdir(projectDir, { recursive: true })
    gitInit(root)
    await Bun.write(path.join(projectDir, 'src', 'a.ts'), 'a')
    await Bun.write(path.join(projectDir, 'src', 'b.ts'), 'b')
    await Bun.write(path.join(projectDir, 'vendor', 'v.js'), 'v')
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  function rels(files: string[]): Promise<string[]> {
    return resolveInputs({
      projectDir,
      workspaceRoot: root,
      envSource: {},
      inputs: { files },
      ownOutputs: [],
      nestedProjectDirs: [],
    }).then((r) => r.files.map((f) => relPosix(projectDir, f)))
  }

  it('a negation-only list folds ZERO files', async () => {
    // The resolver builds its candidate set from the POSITIVE globs and returns
    // early when there are none — so `['!**/*.spec.ts']`, which every
    // gitignore-trained reader parses as "everything except specs", selects
    // nothing at all. The task's key then folds no file inputs and stops
    // tracking its own source: a stale hit, and a silent one.
    //
    // The LOADER now refuses this shape outright (`assertNotNegationOnly`,
    // covered in tests/project-loader.test.ts). This pins the RESOLVER
    // behaviour the loader guard exists to prevent — if the guard is ever
    // relaxed, this is what it lets through.
    expect(await rels(['!**/*.spec.ts'])).toEqual([])
    expect(await rels(['!src/**', '!vendor/**'])).toEqual([])
  })

  it('position is irrelevant: a negation listed FIRST still subtracts', async () => {
    // gitignore is ordered — a later `!pattern` re-includes what an earlier
    // pattern excluded. Here the two lists are partitioned before any matching
    // happens, so ordering carries no information whatsoever. Pinned because
    // the natural "fix" for the gitignore mismatch is to make the list ordered,
    // and that would silently change the meaning of every existing config.
    const before = await rels(['!src/a.ts', 'src/**'])
    const after = await rels(['src/**', '!src/a.ts'])
    expect(before).toEqual([path.join('src', 'b.ts')])
    expect(after).toEqual(before)
  })

  it('a negation can never re-include a path ALWAYS_IGNORE excluded', async () => {
    // Negatives are appended to the same flat exclude set ALWAYS_IGNORE feeds,
    // so `!node_modules/**` reads as "exclude it" a second time, never as
    // "bring it back". A user trying to opt node_modules into the key has no
    // way to do it, and gets no error saying so.
    await Bun.write(path.join(projectDir, 'node_modules', 'dep', 'index.js'), 'x')
    expect(await rels(['**/*', '!node_modules/**'])).not.toContain(
      path.join('node_modules', 'dep', 'index.js'),
    )
  })

  it('a negation can never re-include the task’s own declared output', async () => {
    // `ownOutputs` is folded into the same exclude set. A task cannot
    // invalidate itself, and no glob syntax can opt back in — which is the
    // intended contract, pinned so the exclude set stays a union rather than
    // becoming an ordered scan.
    const got = await resolveInputs({
      projectDir,
      workspaceRoot: root,
      envSource: {},
      inputs: { files: ['**/*'] },
      ownOutputs: ['src/a.ts'],
      nestedProjectDirs: [],
    })
    const seen = got.files.map((f) => relPosix(projectDir, f))
    expect(seen).not.toContain(path.join('src', 'a.ts'))
    expect(seen).toContain(path.join('src', 'b.ts'))
  })

  it('`!!glob` excludes the literal path `!glob`, never inverts the set', async () => {
    // Was a stale hit: one `!` stripped, Bun.Glob read the next as its own
    // negation, so `!!vendor/**` excluded every file but vendor's. The
    // remainder is now a literal `!` path, which here names no file.
    expect(await rels(['**/*', '!vendor/**'])).toEqual([
      path.join('src', 'a.ts'),
      path.join('src', 'b.ts'),
    ])
    expect(await rels(['**/*', '!!vendor/**'])).toEqual([
      path.join('src', 'a.ts'),
      path.join('src', 'b.ts'),
      path.join('vendor', 'v.js'),
    ])
  })

  it('the loader REFUSES the inverting `!!` form', async () => {
    // The two guards that could have caught it both miss on their own:
    // `assertNotNegationOnly` sees the positive `**/*` and passes, and
    // `hasParentSegment` strips one `!` before splitting so `'!!vendor/**'`
    // shows no `..` segment. Neither is wrong — they answer different
    // questions — which is why this needed its own guard rather than a
    // widening of either.
    //
    // This test began as a FINDING pinning the loader ACCEPTING the form.
    // Flipping it to assert the refusal is the intended end of that loop: the
    // pin is what announced the fix, and it stays here so the acceptance
    // cannot come back silently.
    const dir = path.join(root, 'cfgpkg')
    await mkdir(dir, { recursive: true })
    await writeFile(
      path.join(dir, 'vx.config.mjs'),
      'export default { tasks: { build: { exec: { command: "true" }, ' +
        'inputs: { files: ["**/*", "!!vendor/**"] }, outputs: { files: [] }, cache: true } } }',
    )
    await expect(loadProjectConfig(path.join(dir, 'vx.config.mjs'))).rejects.toThrow(
      /'!!' is not a double negation/,
    )
  })

  it('the refusal names both repairs, because the two differ by one character', () => {
    // A reader hitting this wrote `!!x` meaning "definitely exclude x". The
    // message has to say which of the two one-character neighbours they wanted,
    // since the wrong pick is silent: `!x` subtracts it, `x` includes it, and
    // `!!x` folds ONLY it.
    let msg = ''
    try {
      validateProjectConfig(
        {
          tasks: {
            build: {
              exec: { command: 'true' },
              inputs: { files: ['**/*', '!!vendor/**'] },
              outputs: { files: [] },
              cache: true,
            },
          },
        },
        'cfg',
      )
    } catch (e) {
      msg = (e as Error).message
    }
    expect(msg).toContain('INVERTS')
    expect(msg).toContain('"!vendor/**"')
    expect(msg).toContain('"vendor/**"')
    expect(msg).toContain('inputs.files')
  })

  it('the workspace half is refused too — a one-sided fix would leave it live', () => {
    // `resolveWorkspaceFiles` carries its OWN copy of the `startsWith('!')`
    // partition, so the defect exists twice. Pinned separately for exactly
    // that reason: a fix applied to one half passes the other half's tests.
    expect(() =>
      validateProjectConfig(
        {
          tasks: {
            build: {
              exec: { command: 'true' },
              inputs: { files: [], workspaceFiles: ['**/*', '!!pkg/vendor/**'] },
              outputs: { files: [] },
              cache: true,
            },
          },
        },
        'cfg',
      ),
    ).toThrow(/'!!' is not a double negation/)
  })

  it('a single `!` and a plain positive are both still accepted', () => {
    // The control. Both neighbours of `!!x` are legitimate and common, so a
    // guard that caught them would break every config that subtracts anything.
    expect(() =>
      validateProjectConfig(
        {
          tasks: {
            build: {
              exec: { command: 'true' },
              inputs: { files: ['**/*', '!vendor/**'], workspaceFiles: ['a/**', '!a/b/**'] },
              outputs: { files: ['dist/**'] },
              cache: true,
            },
          },
        },
        'cfg',
      ),
    ).not.toThrow()
  })

  it('`!!` in `workspaceFiles` is the same literal, never an inversion', async () => {
    // `resolveWorkspaceFiles` partitions on its own; held separately so a fix
    // to one call site cannot leave the other inverting.
    const got = await resolveInputs({
      projectDir,
      workspaceRoot: root,
      envSource: {},
      inputs: { files: [], workspaceFiles: ['**/*', '!!pkg/vendor/**'] },
      ownOutputs: [],
      nestedProjectDirs: [],
    })
    expect(got.files.map((f) => relPosix(root, f))).toEqual([
      path.join('pkg', 'src', 'a.ts'),
      path.join('pkg', 'src', 'b.ts'),
      path.join('pkg', 'vendor', 'v.js'),
    ])
  })

  it('a negation-only workspaceFiles list contributes nothing, leaving project files intact', async () => {
    // `resolveWorkspaceFiles` returns `[]` on an empty positive list, and
    // `resolveInputs` only merges when the workspace list is non-empty — so the
    // project half must pass through untouched rather than being dropped by the
    // merge. That "leaves the other half alone" half is the part a naive
    // refactor of the merge would break.
    const got = await resolveInputs({
      projectDir,
      workspaceRoot: root,
      envSource: {},
      inputs: { files: ['src/**'], workspaceFiles: ['!**/*.md'] },
      ownOutputs: [],
      nestedProjectDirs: [],
    })
    expect(got.files.map((f) => relPosix(projectDir, f))).toEqual([
      path.join('src', 'a.ts'),
      path.join('src', 'b.ts'),
    ])
  })
})

// ─────────────────────────────────────────────────────────────────────────
// ALWAYS_IGNORE
//
// Seven patterns, applied to project inputs AND workspace inputs. Each is
// `**/`-prefixed, and the whole guarantee rests on `**/` matching ZERO
// directories as well as many — otherwise a top-level `node_modules` would sail
// straight into the key. Both directions are asserted: the patterns must match
// every nested form, and must NOT swallow innocent neighbours (`.github`
// dropping out of a key is a silent stale hit for every CI-config change).
// ─────────────────────────────────────────────────────────────────────────
describe('ALWAYS_IGNORE matches where vx writes, and nowhere deeper', () => {
  let root: string
  let projectDir: string

  // Each entry: the path to plant, relative to the project dir.
  const IGNORED_TOP = [
    '.git/HEAD',
    '.vx/cache/log',
    '.vx/projects.lock',
    'vx.lock.json',
    '.vx/.gitattributes',
    '.vx/.gitignore',
    '.vx/dependencies.lock',
    '.vx/tmp/1z2-a/0',
    // Temps a killed write left (`<name>.tmp-<pid>-<x>`).
    '.vx/projects.lock.tmp-123-abc',
    '.vx/dependencies.lock.tmp-123-abc',
    'vx.lock.json.tmp-123-abc',
  ]
  // A project's own files that only share a name with vx's (2026-10-17):
  // matched at any depth, an edit to one was a hit. A nested `.git` is
  // left out: git lists nothing under one.
  const KEPT_NESTED = [
    'a/b/.vx/cache/log',
    'a/b/.vx/projects.lock',
    'a/b/vx.lock.json',
    'a/b/.vx/.gitattributes',
    'a/b/.vx/.gitignore',
    'a/b/.vx/dependencies.lock',
    'a/b/.vx/tmp/1z2-a/0',
    'a/b/.vx/projects.lock.tmp-123-abc',
    'a/b/.vx/dependencies.lock.tmp-123-abc',
    'a/b/vx.lock.json.tmp-123-abc',
  ]
  // Names one character away from an ignored one. If any of these is excluded
  // the pattern is over-broad, and a real source file has silently left the key.
  const KEPT_NEAR_MISSES = [
    '.github/workflows/ci.yml',
    '.gitignore',
    '.vxrc',
    'my_node_modules/x.js',
    // A language's build state is no special case in core (2026-10-15):
    // gitignored it is out by the gitignore filter; tracked, it is an input.
    'tsconfig.tsbuildinfo',
    'a/b/tsconfig.tsbuildinfo',
    // Nor are a tool's temp files (2026-10-16): Bun's compile
    // intermediate and its cross-compile extraction directory.
    '.18bf7d9ff3ffeffe-00000001.bun-build',
    '.cd5e87e3246b0795-00000000.tmp/bun',
    'a/b/.18bf7d9ff3ffeffe-00000001.bun-build',
    'a/b/.cd5e87e3246b0795-00000000.tmp/bun',
    '.vx/projects.lock.bak',
    'vx.lock.json.bak',
    '.gitattributes',
    '.vx/.gitignore.bak',
    '.vx/dependencies.lock.bak',
    '.vx/tmpl/x',
  ]

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'vx-ignore-'))
    projectDir = path.join(root, 'pkg')
    await mkdir(projectDir, { recursive: true })
    gitInit(root)
    await Bun.write(path.join(projectDir, 'src', 'keep.ts'), 'keep')
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  async function resolveAll(): Promise<string[]> {
    // `-f` forces git to track paths its own ignore rules would hide, so what
    // this measures is vx's ALWAYS_IGNORE filter rather than git's cascade.
    Bun.spawnSync({ cmd: ['git', 'add', '-Af'], cwd: root, stdout: 'pipe', stderr: 'pipe' })
    const got = await resolveInputs({
      projectDir,
      workspaceRoot: root,
      envSource: {},
      inputs: { files: ['**/*'] },
      ownOutputs: [],
      nestedProjectDirs: [],
    })
    return got.files.map((f) => relPosix(projectDir, f))
  }

  // "Every ALWAYS_IGNORE pattern" is a claim about a list `inputs.ts` owns,
  // and the two rows below quantify over the FIXTURES instead. A seventh
  // pattern added there would leave both of them passing while nothing
  // covered it — the restated-list drift of items 400 and 401, here on a
  // list whose job is to keep a dependency tree out of every cache key.
  // `ALWAYS_IGNORE` is module-private (cache is a leaf module), so it is
  // read from the source and matched with the glob engine that uses it.
  it('the fixtures below cover every ALWAYS_IGNORE pattern, and no nested name', () => {
    const src = readFileSync(
      path.resolve(import.meta.dir, '..', 'src', 'cache', 'inputs.ts'),
      'utf8',
    )
    // The array's own comments hold both an apostrophe and a `]` (they quote
    // `inputs.files: ['**/*']`), so the slice ends at the closing bracket on
    // its OWN line and the comment lines go before any quote is read — the
    // first draft returned two fragments of a comment as patterns.
    const block = src.slice(src.indexOf('const ALWAYS_IGNORE = ['))
    const body = block
      .slice(0, block.indexOf('\n]'))
      .split('\n')
      .filter((l) => !l.trim().startsWith('//'))
      .join('\n')
    const patterns = [...body.matchAll(/'([^']+)'/g)].map((m) => m[1]!)
    expect(patterns.length).toBeGreaterThan(5)
    const uncovered = patterns.filter((pattern) => {
      const glob = new Bun.Glob(pattern)
      return !IGNORED_TOP.some((f) => glob.match(f)) || KEPT_NESTED.some((f) => glob.match(f))
    })
    expect(uncovered).toEqual([])
  })

  it('excludes every ALWAYS_IGNORE pattern at the top level of a project', async () => {
    for (const rel of IGNORED_TOP) await Bun.write(path.join(projectDir, rel), 'x')
    const seen = await resolveAll()
    expect(seen).toEqual([path.join('src', 'keep.ts')])
  })

  it("keeps a project's own file under a vx name nested in the project", async () => {
    for (const rel of KEPT_NESTED) await Bun.write(path.join(projectDir, rel), 'x')
    const seen = await resolveAll()
    expect(seen).toEqual([path.join('src', 'keep.ts'), ...KEPT_NESTED].sort())
  })

  it('does NOT exclude names that merely resemble an ignored one', async () => {
    // The over-exclusion direction. `.github/**` dropping out of the key means
    // a workflow edit never invalidates anything — same silent failure as any
    // other missing input, and far harder to notice.
    for (const rel of KEPT_NEAR_MISSES) await Bun.write(path.join(projectDir, rel), 'x')
    const seen = await resolveAll()
    for (const rel of KEPT_NEAR_MISSES) {
      expect(seen).toContain(rel.split('/').join(path.sep))
    }
  })

  it('applies to workspaceFiles too, not just project files', async () => {
    // The two resolvers each build their own exclude list. A fix or a
    // regression applied to one does not reach the other, so the guarantee is
    // asserted on both paths.
    await Bun.write(path.join(root, '.vx/projects.lock'), '{}')
    await Bun.write(path.join(root, 'tsconfig.json'), '{}')
    Bun.spawnSync({ cmd: ['git', 'add', '-Af'], cwd: root, stdout: 'pipe', stderr: 'pipe' })
    // Untracked and not ignored: an install the enumeration drops.
    await Bun.write(path.join(root, 'node_modules', 'dep', 'index.js'), 'x')

    const got = await resolveInputs({
      projectDir,
      workspaceRoot: root,
      envSource: {},
      inputs: { files: [], workspaceFiles: ['**/*'] },
      ownOutputs: [],
      nestedProjectDirs: [],
    })
    const seen = got.files.map((f) => relPosix(root, f))
    expect(seen).toContain('tsconfig.json')
    expect(seen).not.toContain(path.join('node_modules', 'dep', 'index.js'))
    expect(seen).not.toContain('.vx/projects.lock')
  })
})

// ─────────────────────────────────────────────────────────────────────────
// node_modules: an install is never an input, a committed file always is.
// A committed fixture under `tests/fixtures/node_modules/` was dropped by
// path, and an edit to it replayed the old output.
// ─────────────────────────────────────────────────────────────────────────
// A glob's fixed head is let in as a path so a linked directory there keys
// its files (git lists the link alone). A plain file there passed too:
// `i/b` beside `i/b/*.js` keyed the task, so each edit of it re-ran.
describe('a file at a glob head no entry matches', () => {
  let root: string
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'vx-head-file-'))
    gitInit(root)
    await Bun.write(path.join(root, 'p', 'i', 'b'), 'a file, not a folder')
    await Bun.write(path.join(root, 'shared', 'x.js'), 'x')
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })
  const resolve = async (files: string[], workspaceFiles?: string[]) =>
    (
      await resolveInputs({
        projectDir: path.join(root, 'p'),
        workspaceRoot: root,
        envSource: {},
        inputs: { files, ...(workspaceFiles ? { workspaceFiles } : {}) },
        ownOutputs: [],
        nestedProjectDirs: [],
      })
    ).files.map((f) => relPosix(root, f))

  it('is no input, tracked or not, in files and workspaceFiles', async () => {
    for (const glob of ['i/b/*.js', 'i/b/**', 'i/{a,b}/*']) {
      expect([glob, await resolve([glob])]).toEqual([glob, []])
      expect([glob, await resolve([], [`p/${glob}`])]).toEqual([glob, []])
    }
    Bun.spawnSync({ cmd: ['git', 'add', '-A'], cwd: root, stdout: 'pipe', stderr: 'pipe' })
    expect(await resolve(['i/b/*.js'])).toEqual([])
    expect(await resolve([], ['p/i/b/*.js'])).toEqual([])
  })

  // --affected asks the same question of a changed path.
  it('selects no task by it under --affected; a linked directory there does', () => {
    const task = { inputs: { files: ['i/b/*.js'] } } as never
    const ws = { inputs: { files: [], workspaceFiles: ['p/i/b/*.js'] } } as never
    expect(declaresInput(task, 'i/b', null)).toBe(false)
    expect(declaresInput(ws, null, 'p/i/b')).toBe(false)
    expect(declaresInput(task, 'i/b', null, true)).toBe(true)
    expect(declaresInput(ws, null, 'p/i/b', true)).toBe(true)
  })

  it('CONTROL: a linked directory there still keys what it holds', async () => {
    await rm(path.join(root, 'p', 'i', 'b'))
    await symlink('../../shared', path.join(root, 'p', 'i', 'b'))
    expect(await resolve(['i/b/*.js'])).toEqual(['p/i/b'])
  })
})

describe('node_modules: untracked is an install, tracked is a source', () => {
  let root: string
  let projectDir: string
  const AT = ['node_modules/dep/index.js', 'a/b/node_modules/dep/index.js']

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'vx-nm-'))
    projectDir = path.join(root, 'pkg')
    await mkdir(projectDir, { recursive: true })
    gitInit(root)
    await Bun.write(path.join(projectDir, 'src', 'keep.ts'), 'keep')
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  const resolve = async (inputs: { files: string[]; workspaceFiles?: string[] }) => {
    const got = await resolveInputs({
      projectDir,
      workspaceRoot: root,
      envSource: {},
      inputs,
      ownOutputs: [],
      nestedProjectDirs: [],
    })
    return got.files.map((f) => relPosix(projectDir, f))
  }

  it('a tracked file under node_modules, top-level or nested, is an input', async () => {
    for (const rel of AT) await Bun.write(path.join(projectDir, rel), 'x')
    Bun.spawnSync({ cmd: ['git', 'add', '-Af'], cwd: root, stdout: 'pipe', stderr: 'pipe' })
    expect(await resolve({ files: ['**/*'] })).toEqual([
      path.join('a', 'b', 'node_modules', 'dep', 'index.js'),
      path.join('node_modules', 'dep', 'index.js'),
      path.join('src', 'keep.ts'),
    ])
    expect(await resolve({ files: [], workspaceFiles: ['pkg/a/**'] })).toEqual([
      path.join('a', 'b', 'node_modules', 'dep', 'index.js'),
    ])
  })

  it('CONTROL: an untracked one, not ignored, is an install and stays out', async () => {
    Bun.spawnSync({ cmd: ['git', 'add', '-Af'], cwd: root, stdout: 'pipe', stderr: 'pipe' })
    for (const rel of AT) await Bun.write(path.join(projectDir, rel), 'x')
    await Bun.write(path.join(projectDir, 'src', 'new.ts'), 'new')
    expect(await resolve({ files: ['**/*'] })).toEqual([
      path.join('src', 'keep.ts'),
      path.join('src', 'new.ts'),
    ])
    expect(await resolve({ files: [], workspaceFiles: ['pkg/**'] })).toEqual([
      path.join('src', 'keep.ts'),
      path.join('src', 'new.ts'),
    ])
  })
})

// ─────────────────────────────────────────────────────────────────────────
// The project boundary
//
// "A project's globs never reach into another project's dir" is architecture
// principle #6. It is enforced by exactly one mechanism: `boundaryIgnorePatterns`
// turns each nested project dir into a `<rel>/**` exclude glob. Both directions
// matter — a leak folds a sibling's source into this task's key (and lets
// `cleanOutputs` delete it), while an over-broad exclusion drops the parent's
// own files.
// ─────────────────────────────────────────────────────────────────────────
describe('the hard project boundary holds in both directions', () => {
  let root: string
  let projectDir: string

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'vx-bound-'))
    projectDir = path.join(root, 'pkg')
    await mkdir(projectDir, { recursive: true })
    gitInit(root)
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('excludes a nested project while keeping the parent’s files at the SAME depth', async () => {
    // The direction a boundary check most easily gets wrong: excluding by depth
    // or by a prefix that is too short takes the parent's own `inner.ts` with
    // it. `inner/` is nested; `outer/` sits beside it at identical depth and
    // must survive.
    const nested = path.join(projectDir, 'inner')
    await Bun.write(path.join(nested, 'src', 'nested.ts'), 'x')
    await Bun.write(path.join(projectDir, 'outer', 'src', 'parent.ts'), 'x')

    const got = await resolveInputs({
      projectDir,
      workspaceRoot: root,
      envSource: {},
      inputs: { files: ['**/*'] },
      ownOutputs: [],
      nestedProjectDirs: [nested],
    })
    expect(got.files.map((f) => relPosix(projectDir, f))).toEqual([
      path.join('outer', 'src', 'parent.ts'),
    ])
  })

  it('a sibling whose name EXTENDS the nested project’s name is not excluded', async () => {
    // The interloper class. `computeNestedProjectDirs` shipped a defect where
    // `foo-utils` sorting between `foo` and `foo/` broke the nested-set scan;
    // the same shape has to be checked here, one layer down. The exclude glob
    // is `inner/**`, which must not swallow `inner-utils/`. If the boundary
    // ever became a bare `startsWith` on the directory string, it would.
    const nested = path.join(projectDir, 'inner')
    await Bun.write(path.join(nested, 'nested.ts'), 'x')
    await Bun.write(path.join(projectDir, 'inner-utils', 'util.ts'), 'x')
    await Bun.write(path.join(projectDir, 'inner.config.ts'), 'x')

    const got = await resolveInputs({
      projectDir,
      workspaceRoot: root,
      envSource: {},
      inputs: { files: ['**/*'] },
      ownOutputs: [],
      nestedProjectDirs: [nested],
    })
    const seen = got.files.map((f) => relPosix(projectDir, f))
    expect(seen).toContain(path.join('inner-utils', 'util.ts'))
    expect(seen).toContain('inner.config.ts')
    expect(seen).not.toContain(path.join('inner', 'nested.ts'))
  })

  it('excludes a project nested several levels down', async () => {
    // The boundary is computed from the relative path, so depth is incidental —
    // but a hand-rolled single-segment pattern would only catch direct children.
    const deep = path.join(projectDir, 'a', 'b', 'inner')
    await Bun.write(path.join(deep, 'nested.ts'), 'x')
    await Bun.write(path.join(projectDir, 'a', 'b', 'parent.ts'), 'x')

    const got = await resolveInputs({
      projectDir,
      workspaceRoot: root,
      envSource: {},
      inputs: { files: ['**/*'] },
      ownOutputs: [],
      nestedProjectDirs: [deep],
    })
    expect(got.files.map((f) => relPosix(projectDir, f))).toEqual([
      path.join('a', 'b', 'parent.ts'),
    ])
  })

  it('a gitignored directory named outright is read from disk, but not the nested project under it', async () => {
    // A named ignored prefix (`gen/**` over an ignored `gen/`) is walked on
    // disk, beside git's listing; that walk is where a nested project's
    // files could leak into the parent's key.
    await Bun.write(path.join(projectDir, '.gitignore'), 'gen/\n')
    await Bun.write(path.join(projectDir, 'gen', 'own.txt'), 'x')
    const nested = path.join(projectDir, 'gen', 'sub')
    await Bun.write(path.join(nested, 'theirs.txt'), 'x')

    const got = await resolveInputs({
      projectDir,
      workspaceRoot: root,
      envSource: {},
      inputs: { files: ['gen/**'] },
      ownOutputs: [],
      nestedProjectDirs: [nested],
    })
    expect(got.files.map((f) => relPosix(projectDir, f))).toEqual([path.join('gen', 'own.txt')])
  })

  it('resolveOutputs keeps the parent’s same-depth files while excluding the nested project', async () => {
    // `resolveOutputs` feeds `cleanOutputs`, which DELETES what it resolves, so
    // the over-exclusion direction is a correctness bug and the under-exclusion
    // direction is data loss in someone else's project. Both in one assertion.
    const nested = path.join(projectDir, 'inner')
    await Bun.write(path.join(nested, 'dist', 'nested.js'), 'x')
    await Bun.write(path.join(projectDir, 'dist', 'parent.js'), 'x')

    const out = await resolveOutputs({
      projectDir,
      outputs: ['**/*.js'],
      nestedProjectDirs: [nested],
    })
    expect(out).toEqual([path.join(projectDir, 'dist', 'parent.js')])
  })
})

// ─────────────────────────────────────────────────────────────────────────
// resolveOutputs / cleanOutputs — the data-loss surface
//
// `cleanOutputs` rm()s everything `resolveOutputs` returns, before every cache
// hit AND before every cache miss. There is NO containment check inside either
// function: whatever the glob resolves to is deleted. The `..` and absolute
// rejections live entirely in the loader, and the tests below exist to make the
// cost of removing them concrete.
// ─────────────────────────────────────────────────────────────────────────
describe('output resolution contains itself — the loader guard is now the SECOND layer', () => {
  let root: string
  let projectDir: string
  let victim: string

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'vx-outesc-'))
    projectDir = path.join(root, 'pkg')
    victim = path.join(root, 'victim')
    await mkdir(projectDir, { recursive: true })
    await Bun.write(path.join(victim, 'precious.txt'), 'precious')
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('a `..` output glob resolves to NOTHING and deletes nothing', async () => {
    // FIXED 2026-08-04 — this previously asserted the OPPOSITE, as a
    // demonstration that the loader's `hasParentSegment` rejection was the ONLY
    // thing between a typo'd config and deleting a sibling project's source
    // tree. `Bun.Glob.scan` still walks `..` out of its cwd; what changed is
    // that `resolveOutputs` now drops anything outside the project before
    // `cleanOutputs` can delete it. The loader rejection remains, and is now
    // genuinely defence-in-depth rather than a single point of failure.
    const escaped = await resolveOutputs({
      projectDir,
      outputs: ['../victim/**'],
      nestedProjectDirs: [],
    })
    expect(escaped).toEqual([])

    await cleanOutputs({ projectDir, outputs: ['../victim/**'], nestedProjectDirs: [] })
    expect(existsSync(path.join(victim, 'precious.txt'))).toBe(true)
  })

  it('an ABSOLUTE output glob resolves to NOTHING too', async () => {
    // Same story for the absolute form, which is worse in scale — an absolute
    // glob is bounded only by the filesystem. Also previously asserted the
    // opposite; the containment filter drops it for the same reason.
    const escaped = await resolveOutputs({
      projectDir,
      outputs: [`${victim}/**`],
      nestedProjectDirs: [],
    })
    expect(escaped).toEqual([])
    expect(existsSync(path.join(victim, 'precious.txt'))).toBe(true)
  })

  it('a NORMAL output glob is unaffected — the filter is containment, not a ban', () => {
    // The control. Without it, "resolve nothing" would satisfy every assertion
    // above while breaking every real config.
    return (async () => {
      await Bun.write(path.join(projectDir, 'dist/app.js'), 'built')
      const inside = await resolveOutputs({
        projectDir,
        outputs: ['dist/**'],
        nestedProjectDirs: [],
      })
      expect(inside).toEqual([path.join(projectDir, 'dist/app.js')])
    })()
  })

  it('a symlinked output dir that leaves the project is refused by name — vx resolves the real path', async () => {
    // `dist -> ../victim` is the escape the loader cannot see: the glob is a
    // blameless `dist/**` with no `..` and no leading `/`, and the traversal
    // happens on disk.
    //
    // This used to pin a property of a DEPENDENCY — `Bun.Glob.scan` refusing to
    // descend into symlinked directories — with a comment naming itself the
    // tripwire for the day that changed. **It changed.** Bun 1.4.0 follows the
    // link: measured on the two binaries side by side, `dist/**` scans to `[]`
    // on 1.3.11 and to `dist/precious.txt` on 1.4.0, and with only the lexical
    // containment filter `cleanOutputs` DELETED the file outside the project —
    // exactly the data loss the old comment predicted, and CI (which installs
    // `bun-version: latest`) is what caught it.
    //
    // So the guard is vx's own now: containment resolves the directory chain,
    // which is true on every Bun. These assertions hold on both versions.
    // Dropping the files saved an empty entry under a green run; the task
    // is refused, naming the link (X-88).
    const dist = path.join(projectDir, 'dist')
    await symlink(victim, dist)
    const refusal =
      `${dist} is a symbolic link to ${await realpath(victim)}, outside ${projectDir} — vx never ` +
      'cleans, saves or restores declared outputs through a link that leaves the project. ' +
      'Remove the link and re-run, or stop declaring outputs under it.'
    const refused = async (outputs: string[]): Promise<string> =>
      resolveOutputs({ projectDir, outputs, nestedProjectDirs: [] }).then(
        () => 'resolved',
        (err: Error) => err.message,
      )

    expect(await refused(['dist/**'])).toBe(refusal)
    // Also true for a literal path through the link, not just a wildcard.
    expect(await refused(['dist/precious.txt'])).toBe(refusal)
    // And for a link out whose target is empty: no file reveals it.
    await rm(path.join(victim, 'precious.txt'))
    expect(await refused(['dist/**'])).toBe(refusal)
    await Bun.write(path.join(victim, 'precious.txt'), 'precious')

    await expect(
      cleanOutputs({ projectDir, outputs: ['dist/**'], nestedProjectDirs: [] }),
    ).rejects.toThrow(refusal)
    expect(await readFile(path.join(victim, 'precious.txt'), 'utf8')).toBe('precious')
    expect(lstatSync(dist).isSymbolicLink()).toBe(true)
  })

  // `dist -> n/gen` with n a nested project: the scan stops at n, so the
  // entry was saved empty and a hit called the task done with o.txt missing.
  it('an output dir linked into a nested project is refused by name', async () => {
    const nested = path.join(projectDir, 'n')
    await Bun.write(path.join(nested, 'gen/o.txt'), 'built')
    await symlink('n/gen', path.join(projectDir, 'dist'))
    const refusal =
      `${path.join(projectDir, 'dist')} is a symbolic link to ${await realpath(path.join(nested, 'gen'))}, ` +
      `in the nested project ${nested} — vx never cleans, saves or restores declared outputs ` +
      'through a link into another project. Remove the link and re-run, or stop declaring ' +
      'outputs under it.'
    const args = { projectDir, outputs: ['dist/**'], nestedProjectDirs: [nested] }
    await expect(resolveOutputs(args)).rejects.toThrow(refusal)
    await expect(cleanOutputs(args)).rejects.toThrow(refusal)
    expect(await readFile(path.join(nested, 'gen/o.txt'), 'utf8')).toBe('built')
  })

  // `dist -> .` under a task with `inputs.files: []`: no input entry refused
  // it, and the clean before the miss deleted every untracked project file.
  it('an output dir linked back onto a directory holding it is refused by name', async () => {
    await Bun.write(path.join(projectDir, 'untracked.txt'), 'precious')
    await mkdir(path.join(projectDir, 'out'))
    for (const [link, target] of [
      ['dist', '.'],
      ['out/dist', '..'],
    ] as const) {
      await symlink(target, path.join(projectDir, link))
      const refusal =
        `${path.join(projectDir, link)} is a symbolic link to ${await realpath(projectDir)}, ` +
        'which holds the link itself — vx never cleans, saves or restores declared outputs ' +
        'through a link that loops back, as every file beside it would be an output. Remove ' +
        'the link and re-run, or stop declaring outputs under it.'
      const args = { projectDir, outputs: [`${link}/**`], nestedProjectDirs: [] }
      await expect(cleanOutputs(args)).rejects.toThrow(refusal)
      await rm(path.join(projectDir, link))
    }
    expect(await readFile(path.join(projectDir, 'untracked.txt'), 'utf8')).toBe('precious')
  })

  // `gen -> src/generated` under inputs `src/**, !src/generated/**`: the
  // negation takes the tree back, as the lexical `src/generated/**` output is
  // allowed, so the link is no read of the task's own inputs.
  it('an output dir linked into a tree the inputs take back is cleaned', async () => {
    await Bun.write(path.join(projectDir, 'src/generated/old.js'), 'old')
    await Bun.write(path.join(projectDir, 'src/a.ts'), 'a')
    await symlink('src/generated', path.join(projectDir, 'gen'))
    const inputs = (files: string[]) => ({
      projectDir,
      outputs: ['gen/**'],
      nestedProjectDirs: [],
      inputs: { projectDir, workspaceRoot: projectDir, declared: { files } },
    })
    // The refusal names the negation that takes the target back.
    await expect(cleanOutputs(inputs(['src/**']))).rejects.toThrow(
      "which the task's own inputs read — vx removes a task's outputs before it runs, so the " +
        'task would delete its own sources. Remove the link and re-run, stop declaring outputs ' +
        "under it, or, if no source lives there, take it out of the inputs: '!src/generated/**'.",
    )
    await cleanOutputs(inputs(['src/**', '!src/generated/**']))
    expect(existsSync(path.join(projectDir, 'src/generated/old.js'))).toBe(false)
    expect(existsSync(path.join(projectDir, 'src/a.ts'))).toBe(true)
  })

  it('a clean follows a symlinked output dir that points INSIDE the project', async () => {
    // `dist -> real-out`: the save follows the link (output-shape.test.ts,
    // turborepo#13042), so the clean must too, or the next entry saves the
    // last run's files beside its own (X-88; X-5 had made it skip them).
    // The link is kept.
    await Bun.write(path.join(projectDir, 'real-out/old.js'), 'old')
    await symlink('real-out', path.join(projectDir, 'dist'))
    await cleanOutputs({ projectDir, outputs: ['dist/**'], nestedProjectDirs: [] })
    expect(existsSync(path.join(projectDir, 'real-out/old.js'))).toBe(false)
    expect(lstatSync(path.join(projectDir, 'dist')).isSymbolicLink()).toBe(true)
  })

  // Bun's realpath answers ENOENT for any path holding a backslash (1.4.2):
  // containment read such a directory as unresolvable, and its files were
  // dropped from the artifact under a green run.
  it('an output under a directory whose name holds a backslash is kept', async () => {
    await Bun.write(path.join(projectDir, 'dist/a\\b/app.js'), 'built')
    await Bun.write(path.join(projectDir, 'dist/a\\b/c/d.js'), 'built')
    const out = await resolveOutputs({ projectDir, outputs: ['dist/**'], nestedProjectDirs: [] })
    expect(out).toEqual([
      path.join(projectDir, 'dist/a\\b/app.js'),
      path.join(projectDir, 'dist/a\\b/c/d.js'),
    ])
  })

  it('a recorded row is never removed through a link that leaves the project (X-5)', async () => {
    // `cleanOutputPaths` takes an entry's rows, not the resolver's
    // contained set, so the delete keeps its own containment.
    await symlink(victim, path.join(projectDir, 'dist'))
    await cleanOutputPaths({ projectDir, rels: ['dist/precious.txt'], outputs: ['dist/**'] })
    expect(await readFile(path.join(victim, 'precious.txt'), 'utf8')).toBe('precious')
  })

  it('a path reached from OUTSIDE the project resolves to nothing even when it really lives inside', async () => {
    // The lexical half of containment. Every escape above is caught by the
    // real-path half too (an outside directory resolves outside), so
    // deleting the lexical check survived the whole core suite (item 647).
    // What it alone decides: a `..` glob reaching a sibling LINK that points
    // back INTO the project names a path that is lexically outside while
    // its directory resolves inside. The resolver's rule is that it never
    // names a path outside the project by any route, and only the lexical
    // check knows this one came from outside.
    await Bun.write(path.join(projectDir, 'sub/own.txt'), 'own')
    await symlink(path.join(projectDir, 'sub'), path.join(root, 'back'))

    expect(
      await resolveOutputs({ projectDir, outputs: ['../back/**'], nestedProjectDirs: [] }),
    ).toEqual([])
    await cleanOutputs({ projectDir, outputs: ['../back/**'], nestedProjectDirs: [] })
    expect(await readFile(path.join(projectDir, 'sub/own.txt'), 'utf8')).toBe('own')
  })

  it('a REAL output dir holding a symlinked file is still cleaned — containment is per directory', async () => {
    // The control that keeps the fix from over-refusing: containment resolves
    // DIRECTORIES, so a link sitting inside a genuine output dir must not take
    // the whole dir out of the resolved set.
    //
    // The link IS an output (item 99, 2026-09-10): the scan yields symlinks so
    // the save captures the target's bytes and the clean unlinks the LINK —
    // `rm` on a symlink never follows it, so the file it points at is safe by
    // the syscall's own contract, and this asserts exactly that.
    await Bun.write(path.join(projectDir, 'dist/app.js'), 'built')
    await symlink(path.join(victim, 'precious.txt'), path.join(projectDir, 'dist/linked.txt'))

    const resolved = await resolveOutputs({
      projectDir,
      outputs: ['dist/**'],
      nestedProjectDirs: [],
    })
    expect(resolved).toEqual([
      path.join(projectDir, 'dist/app.js'),
      path.join(projectDir, 'dist/linked.txt'),
    ])

    await cleanOutputs({ projectDir, outputs: ['dist/**'], nestedProjectDirs: [] })
    expect(existsSync(path.join(projectDir, 'dist/app.js'))).toBe(false)
    expect(existsSync(path.join(projectDir, 'dist/linked.txt'))).toBe(false)
    expect(await readFile(path.join(victim, 'precious.txt'), 'utf8')).toBe('precious')
  })

  it('a negation in outputs.files takes its paths back from the resolved set (A-44)', async () => {
    // Until A-44 the resolver never split on `!`: `'!dist/*.map'` was a
    // literal path that matched nothing, so the loader refused it.
    await Bun.write(path.join(projectDir, 'dist', 'a.js'), 'x')
    await Bun.write(path.join(projectDir, 'dist', 'a.map'), 'x')

    const out = await resolveOutputs({
      projectDir,
      outputs: ['dist/**', '!dist/*.map'],
      nestedProjectDirs: [],
    })
    expect(out.map((f) => relPosix(projectDir, f))).toEqual([path.join('dist', 'a.js')])
  })

  it('cleanOutputs reports what it removed, so staleness bookkeeping can follow', async () => {
    // The return value is not decoration: the caller feeds it to
    // `GitFilesCache.markOutputsChanged`, which is how a downstream task in the
    // same project learns its snapshot may be stale. Dropping or truncating it
    // reintroduces the stale-snapshot class the marking exists to close.
    //
    // NOTE (deliberate gap): the implementation also runs
    // `.split(path.sep).join('/')` to force posix separators. On Linux
    // `path.sep === '/'`, so that transform is the IDENTITY and NO assertion
    // written here can distinguish it from its absence. Asserting posix
    // separators would pass with the normalization deleted — a false guarantee.
    // It is left unpinned and recorded instead.
    await Bun.write(path.join(projectDir, 'dist', 'b.js'), 'x')
    await Bun.write(path.join(projectDir, 'dist', 'a.js'), 'x')

    const removed = await cleanOutputs({
      projectDir,
      outputs: ['dist/**'],
      nestedProjectDirs: [],
    })
    expect(removed.sort()).toEqual(['dist/a.js', 'dist/b.js'])
  })

  it('cleanWorkspaceOutputs reports root-relative paths and wipes root-anchored globs', async () => {
    // The workspace twin, anchored at the root rather than the project. Its
    // return feeds `markWorkspaceOutputsChanged`, which fans the paths to every
    // partition that can see them — so the anchor being the ROOT (not the
    // project) is load-bearing for that forwarding to line up.
    await Bun.write(path.join(root, 'generated', 'schema.ts'), 'gen')
    const removed = await cleanWorkspaceOutputs({
      workspaceRoot: root,
      outputs: ['generated/**'],
    })
    expect(removed).toEqual(['generated/schema.ts'])
    expect(existsSync(path.join(root, 'generated', 'schema.ts'))).toBe(false)
  })

  it('a symlinked WORKSPACE output dir is refused — the escape hatch stops at the root', async () => {
    // The class sweep. `outputs.workspaceFiles` deliberately ignores PROJECT
    // boundaries — that IS the escape hatch — but escaping the WORKSPACE was
    // never part of it, and this twin had no containment at all while its
    // project sibling did. On a Bun that follows symlinked directories (1.4.0),
    // `generated -> <outside>` would have made `cleanWorkspaceOutputs` delete
    // outside the workspace entirely. It resolved to nothing and saved an
    // empty entry; it is refused now, as the project twin is (M-65).
    const outside = await mkdtemp(path.join(os.tmpdir(), 'vx-ws-victim-'))
    try {
      await Bun.write(path.join(outside, 'precious.txt'), 'precious')
      await symlink(outside, path.join(root, 'linked-gen'))

      const said = 'through a link that leaves the workspace'
      await expect(
        resolveWorkspaceOutputs({ workspaceRoot: root, outputs: ['linked-gen/**'] }),
      ).rejects.toThrow(said)
      await expect(
        cleanWorkspaceOutputs({ workspaceRoot: root, outputs: ['linked-gen/**'] }),
      ).rejects.toThrow(said)
      expect(await readFile(path.join(outside, 'precious.txt'), 'utf8')).toBe('precious')
    } finally {
      await rm(outside, { recursive: true, force: true })
    }
  })

  it('an empty output list resolves and cleans nothing at all', async () => {
    // Pins the OBSERVABLE contract — nothing resolved, nothing deleted — and
    // deliberately not the early return that implements it. Mutation-verified:
    // deleting `if (args.outputs.length === 0) return []` keeps every test in
    // this file green, because `scanUnion` over zero patterns already yields the
    // empty set. It is a short-circuit (one avoided scan, and for the workspace
    // twin one avoided git spawn), not a behaviour. Claiming otherwise here
    // would be a false guarantee.
    await Bun.write(path.join(projectDir, 'dist', 'a.js'), 'x')
    expect(await resolveWorkspaceOutputs({ workspaceRoot: root, outputs: [] })).toEqual([])
    expect(await cleanOutputs({ projectDir, outputs: [], nestedProjectDirs: [] })).toEqual([])
    expect(existsSync(path.join(projectDir, 'dist', 'a.js'))).toBe(true)
  })
})

// ─────────────────────────────────────────────────────────────────────────
// workspaceFiles — the deliberate absence of a boundary
//
// `inputs.workspaceFiles` / `outputs.workspaceFiles` are root-anchored and
// carry NO project-boundary rule. That is documented as the escape hatch for
// shared root inputs, and it looks exactly like the bug the boundary exists to
// prevent — so it gets pinned, or a future "boundary hardening" sweep silently
// breaks every config that relies on it.
// ─────────────────────────────────────────────────────────────────────────
describe('workspaceFiles deliberately ignores project boundaries', () => {
  let root: string
  let projA: string
  let projB: string

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'vx-ws-'))
    projA = path.join(root, 'packages', 'a')
    projB = path.join(root, 'packages', 'b')
    await mkdir(projA, { recursive: true })
    await mkdir(projB, { recursive: true })
    gitInit(root)
    await Bun.write(path.join(projA, 'src', 'a.ts'), 'a')
    await Bun.write(path.join(projB, 'src', 'b.ts'), 'b')
    await Bun.write(path.join(root, 'tsconfig.json'), '{}')
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('reaches INTO a sibling project’s directory (this is the feature)', async () => {
    // Project A declaring `packages/b/**` as a workspace input is legal and
    // must keep working — `resolveWorkspaceFiles` is passed no nested-project
    // dirs and applies no boundary globs. The nestedProjectDirs argument is
    // supplied here precisely to show it does NOT gate the workspace half.
    const got = await resolveInputs({
      projectDir: projA,
      workspaceRoot: root,
      envSource: {},
      inputs: { files: [], workspaceFiles: ['packages/b/**'] },
      ownOutputs: [],
      nestedProjectDirs: [projB],
    })
    expect(got.files.map((f) => relPosix(root, f))).toEqual([
      path.join('packages', 'b', 'src', 'b.ts'),
    ])
  })

  it('excludes the task’s own declared workspace outputs (no self-invalidation)', async () => {
    // The workspace analogue of the `ownOutputs` rule. Without it a task that
    // writes a root-level generated file and also globs the root would fold its
    // own output into its key, and could never hit twice in a row.
    const got = await resolveInputs({
      projectDir: projA,
      workspaceRoot: root,
      envSource: {},
      inputs: { files: [], workspaceFiles: ['**/*'] },
      ownOutputs: [],
      ownWorkspaceOutputs: ['packages/b/**'],
      nestedProjectDirs: [],
    })
    const seen = got.files.map((f) => relPosix(root, f))
    expect(seen).toContain('tsconfig.json')
    expect(seen).not.toContain(path.join('packages', 'b', 'src', 'b.ts'))
  })

  it('excludes the task’s own project outputs from its workspaceFiles', async () => {
    // A task's `outputs.files` reached by its own root-anchored input glob
    // moved its key with every build: no run of it was ever saved.
    await Bun.write(path.join(projA, 'out.json'), '{}')
    const got = await resolveInputs({
      projectDir: projA,
      workspaceRoot: root,
      envSource: {},
      inputs: { files: [], workspaceFiles: ['packages/a/**', 'packages/b/**'] },
      ownOutputs: ['out.json'],
      nestedProjectDirs: [],
    })
    expect(got.files.map((f) => relPosix(root, f))).toEqual([
      'packages/a/src/a.ts',
      'packages/b/src/b.ts',
    ])
  })

  it('excludes the task’s own workspace outputs from its project files', async () => {
    // The other direction: an `outputs.workspaceFiles` entry inside the
    // task's own project, under its `files` glob.
    await Bun.write(path.join(projA, 'out.json'), '{}')
    const got = await resolveInputs({
      projectDir: projA,
      workspaceRoot: root,
      envSource: {},
      inputs: { files: ['**/*'] },
      ownOutputs: [],
      ownWorkspaceOutputs: ['packages/a/out.json', 'packages/b/src/b.ts'],
      nestedProjectDirs: [],
    })
    expect(got.files.map((f) => relPosix(root, f))).toEqual(['packages/a/src/a.ts'])
  })

  it('a path reachable from BOTH lists contributes exactly once', async () => {
    // When the project dir IS the workspace root — the root `"."` member of this
    // very repo — the two globs enumerate the same tree and every file arrives
    // twice. `Cache.key` folds the list positionally, so a duplicate is not
    // merely untidy: it changes the digest. The Set in `resolveInputs` is what
    // keeps a root project's key stable against that.
    const got = await resolveInputs({
      projectDir: root,
      workspaceRoot: root,
      envSource: {},
      inputs: { files: ['**/*'], workspaceFiles: ['**/*'] },
      ownOutputs: [],
      nestedProjectDirs: [],
    })
    expect(new Set(got.files).size).toBe(got.files.length)
    expect(got.files.map((f) => relPosix(root, f))).toEqual([
      path.join('packages', 'a', 'src', 'a.ts'),
      path.join('packages', 'b', 'src', 'b.ts'),
      'tsconfig.json',
    ])
  })

  it('the merged list is sorted, not project-first-then-workspace', async () => {
    // `Cache.key` folds files in the order given, so concatenation order is key
    // input. Without the sort the digest would depend on which half a file came
    // from — and a root file sorting BEFORE the project's files (README.md vs
    // packages/…) is what makes the difference observable at all.
    await Bun.write(path.join(root, 'README.md'), 'readme')
    const got = await resolveInputs({
      projectDir: projA,
      workspaceRoot: root,
      envSource: {},
      inputs: { files: ['src/**'], workspaceFiles: ['README.md'] },
      ownOutputs: [],
      nestedProjectDirs: [],
    })
    expect(got.files.map((f) => relPosix(root, f))).toEqual([
      'README.md',
      path.join('packages', 'a', 'src', 'a.ts'),
    ])
  })

  it('project and workspace OUTPUT resolution of the same glob collide on one absolute path', async () => {
    // For the root project, `outputs.files: ['gen/**']` and
    // `outputs.workspaceFiles: ['gen/**']` resolve to the SAME absolute file.
    // The artifact keeps them apart by namespace (`outputs/<rel>` versus
    // `workspace-outputs/<rel>`), and this is the reason that namespace split
    // exists — at the resolver level there is nothing to tell them apart.
    // Pinned so the namespaces are never collapsed as "redundant".
    await Bun.write(path.join(root, 'gen', 'schema.ts'), 'gen')
    const asProject = await resolveOutputs({
      projectDir: root,
      outputs: ['gen/**'],
      nestedProjectDirs: [],
    })
    const asWorkspace = await resolveWorkspaceOutputs({
      workspaceRoot: root,
      outputs: ['gen/**'],
    })
    expect(asProject).toEqual([path.join(root, 'gen', 'schema.ts')])
    expect(asWorkspace).toEqual(asProject)
  })
})

// ─────────────────────────────────────────────────────────────────────────
// Enumeration order
// ─────────────────────────────────────────────────────────────────────────
describe('resolved file order is stable regardless of enumeration order', () => {
  let root: string
  let projectDir: string

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'vx-order-'))
    projectDir = path.join(root, 'pkg')
    await mkdir(projectDir, { recursive: true })
    gitInit(root)
    await Bun.write(path.join(projectDir, 'src', 'a.ts'), 'a')
    await Bun.write(path.join(projectDir, 'src', 'b.ts'), 'b')
    await Bun.write(path.join(projectDir, 'src', 'c.ts'), 'c')
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('sorts the project file list even when the source enumeration is unsorted', async () => {
    // `Cache.key` folds the file list positionally, so enumeration order IS key
    // input. git happens to emit sorted output today, which means a test driven
    // through a real spawn cannot distinguish the sort from its absence — it
    // would pass either way, and be worthless.
    //
    // Injecting an UNSORTED snapshot through the memo is what makes this
    // discriminating: `snapshotFor` hands back exactly what was `set`, so the
    // sort is the only thing that can put the result back in order.
    const memo = new GitFilesCache()
    memo.set(projectDir, ['src/c.ts', 'src/a.ts', 'src/b.ts'])

    const got = await resolveInputs({
      projectDir,
      workspaceRoot: root,
      envSource: {},
      inputs: { files: ['**/*'] },
      ownOutputs: [],
      nestedProjectDirs: [],
      gitFilesCache: memo,
    })
    expect(got.files.map((f) => relPosix(projectDir, f))).toEqual([
      path.join('src', 'a.ts'),
      path.join('src', 'b.ts'),
      path.join('src', 'c.ts'),
    ])
  })

  it('sorts by code unit, not by locale: the key is the same on every machine', async () => {
    // A locale sort puts `a.ts` before `B.ts` and `_x.ts` anywhere the
    // collation likes; code units put `B` (66) < `_` (95) < `a` (97).
    for (const f of ['é.ts', '_x.ts', 'B.ts']) await Bun.write(path.join(projectDir, 'src', f), f)
    const memo = new GitFilesCache()
    memo.set(projectDir, ['src/a.ts', 'src/é.ts', 'src/_x.ts', 'src/B.ts'])
    const got = await resolveInputs({
      projectDir,
      workspaceRoot: root,
      envSource: {},
      inputs: { files: ['**/*'] },
      ownOutputs: [],
      nestedProjectDirs: [],
      gitFilesCache: memo,
    })
    expect(got.files.map((f) => relPosix(projectDir, f))).toEqual(
      ['src/B.ts', 'src/_x.ts', 'src/a.ts', 'src/é.ts'].map((f) => path.join(...f.split('/'))),
    )
  })

  it('a workspaceFiles declaration is resolved once per run and snapshot', async () => {
    // Every Turbo-mapped task carries the same `globalDependencies`; resolving
    // one literal against medusa's 24k-file enumeration per task was 930 ms of
    // a 3.0 s warm no-op (2026-09-11). The memo is keyed on the declaration
    // and valid for one enumeration snapshot.
    await Bun.write(path.join(root, 'tsconfig.base.json'), '{}')
    const gitMemo = new GitFilesCache()
    const snapshot = ['tsconfig.base.json', 'pkg/src/a.ts']
    gitMemo.set(root, snapshot)
    const wsMemo = new Map()
    const resolve = () =>
      resolveInputs({
        projectDir,
        workspaceRoot: root,
        envSource: {},
        inputs: { files: [], workspaceFiles: ['tsconfig.base.json'] },
        ownOutputs: [],
        nestedProjectDirs: [],
        gitFilesCache: gitMemo,
        workspaceFilesCache: wsMemo,
      })
    const first = await resolve()
    expect(first.files).toEqual([path.join(root, 'tsconfig.base.json')])
    const second = await resolve()
    expect(second.files).toEqual(first.files)
    expect(wsMemo.size).toBe(1)
    const entry = [...wsMemo.values()][0]!
    expect(entry.snapshot).toBe(snapshot)
    // A different declaration is its own entry.
    await resolveInputs({
      projectDir,
      workspaceRoot: root,
      envSource: {},
      inputs: { files: [], workspaceFiles: ['tsconfig.base.json', '!nope'] },
      ownOutputs: [],
      nestedProjectDirs: [],
      gitFilesCache: gitMemo,
      workspaceFilesCache: wsMemo,
    })
    expect(wsMemo.size).toBe(2)
    // A replaced partition (a task wrote workspace outputs) invalidates it:
    // the next resolution scans the new snapshot and re-keys the entry.
    const replaced = [...snapshot]
    gitMemo.set(root, replaced)
    await resolve()
    expect(wsMemo.size).toBe(2)
    expect([...wsMemo.values()][0]!.snapshot).toBe(replaced)
  })
})

// ─────────────────────────────────────────────────────────────────────────
// Runtime inputs
//
// tests/inputs.test.ts already covers the happy path (trimmed stdout, combined
// streams, sorting, the two cwds, non-zero exit, same-project dedup, global
// workspace dedup). What follows is the memo's KEY STRUCTURE — the part that
// decides whether two tasks share a spawn or get their own, which is both a
// correctness question (a project-local probe must see its own project) and the
// reason the workspace variant exists at all.
// ─────────────────────────────────────────────────────────────────────────
describe('runtime input memoization is scoped by design', () => {
  let root: string
  let projA: string
  let projB: string

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'vx-rt-'))
    projA = path.join(root, 'a')
    projB = path.join(root, 'b')
    await mkdir(projA, { recursive: true })
    await mkdir(projB, { recursive: true })
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  function args(
    projectDir: string,
    inputs: Partial<InputsConfig>,
  ): Parameters<typeof resolveInputs>[0] {
    return {
      projectDir,
      workspaceRoot: root,
      envSource: {} as NodeJS.ProcessEnv,
      inputs: { files: [], ...inputs } as InputsConfig,
      ownOutputs: [],
      nestedProjectDirs: [],
    }
  }

  /** A command that appends one byte per execution — a spawn counter. */
  function counting(file: string): string {
    return `sh -c 'printf x >> ${file}; echo ok'`
  }

  async function spawnCount(file: string): Promise<number> {
    try {
      return (await readFile(file, 'utf8')).length
    } catch {
      return 0
    }
  }

  it('runs the SAME command once per PROJECT, not once per run', async () => {
    // The memo key is `projectDir + '\0' + command`, and it has to be: the
    // command runs IN the project dir, so `cat package.json` or `node -p ...`
    // yields a different answer per project. Sharing one result across projects
    // would fold project A's probe into project B's key — a wrong key that
    // still looks plausible.
    const file = path.join(root, 'per-project')
    const cmd = counting(file)
    const memo = new Map<string, Promise<string>>()
    await resolveInputs({ ...args(projA, { runtime: [cmd] }), runtimeCache: memo })
    await resolveInputs({ ...args(projB, { runtime: [cmd] }), runtimeCache: memo })
    expect(await spawnCount(file)).toBe(2)
  })

  it('the project and workspace memos never share an entry for the same command', async () => {
    // Two separate maps, and additionally a key prefix (`projectDir + '\0'`
    // versus `''`) so intent survives if they were ever merged. The observable
    // consequence is the cwd: the project probe must answer from the project
    // dir and the workspace probe from the root, which is exactly what a
    // collision would break.
    const file = path.join(root, 'both-scopes')
    const cmd = counting(file)
    const got = await resolveInputs({
      ...args(projA, { runtime: [cmd], workspaceRuntime: [cmd] }),
      runtimeCache: new Map<string, Promise<string>>(),
      workspaceRuntimeCache: new Map<string, Promise<string>>(),
    })
    expect(await spawnCount(file)).toBe(2)
    expect(got.runtimeValues).toEqual([[cmd, 'ok']])
    expect(got.workspaceRuntimeValues).toEqual([[cmd, 'ok']])
  })

  it('a command repeated within one list runs once and folds once', async () => {
    // Deduped by the `new Set` before any spawn, so this holds with NO memo
    // passed at all — worth pinning separately from the memo, because the memo
    // is optional and the Set is not. A duplicated entry folding twice would
    // make the key depend on how many times the author listed the command.
    const file = path.join(root, 'dup-in-list')
    const cmd = counting(file)
    const got = await resolveInputs(args(projA, { runtime: [cmd, cmd, cmd] }))
    expect(got.runtimeValues).toEqual([[cmd, 'ok']])
    expect(await spawnCount(file)).toBe(1)
  })

  it('a command producing no output still contributes a pair', async () => {
    // `['true', '']` rather than nothing at all. The pair is what puts the
    // COMMAND into the key, so a silent probe still distinguishes "declared" from
    // "not declared" — dropping empty results would make adding a silent probe
    // a no-op on the key.
    const got = await resolveInputs(args(projA, { runtime: ['true'] }))
    expect(got.runtimeValues).toEqual([['true', '']])
  })

  it('a failing workspaceRuntime command fails the run too, naming the command', async () => {
    // The existing suite covers the project-scope failure. Both scopes route
    // through the same `runRuntimeCommand`, but they are reached by two separate
    // `resolveRuntimeValues` calls inside a `Promise.all` — so a change that
    // swallowed one arm's rejection would leave the other's tests green.
    await expect(
      resolveInputs(args(projA, { workspaceRuntime: ['sh -c "echo nope 1>&2; exit 7"'] })),
    ).rejects.toThrow(/inputs\.workspaceRuntime probe exited 7/)
  })
})

// ─────────────────────────────────────────────────────────────────────────
// Which declarations the refusal judges, and what the per-run memo is keyed on
// ─────────────────────────────────────────────────────────────────────────
describe('a declared literal settles on its own tree, and only its own', () => {
  let root: string
  let projectDir: string

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'vx-literal-'))
    projectDir = path.join(root, 'pkg')
    await mkdir(projectDir, { recursive: true })
    gitInit(root)
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  const filesOf = async (files: string[]): Promise<string[]> =>
    (
      await resolveInputs({
        projectDir,
        workspaceRoot: root,
        envSource: {},
        inputs: { files },
        ownOutputs: [],
        nestedProjectDirs: [],
      })
    ).files.map((f) => relPosix(projectDir, f))

  it('a literal naming a DIRECTORY is settled by a file inside it', async () => {
    // A literal is settled by `rel === lit` OR `rel.startsWith(lit + '/')`,
    // and only the second arm covers a directory: git reports
    // `src/gen/a.ts`, never `src/gen`. Drop that arm and every config
    // naming a directory — a perfectly ordinary `inputs.files:
    // ['src']` — is refused outright, because the directory EXISTS on disk
    // and nothing settled it. The suite had no witness: every literal in
    // it names a file.
    await Bun.write(path.join(projectDir, 'src', 'gen', 'a.ts'), 'a')
    await Bun.write(path.join(projectDir, 'other.ts'), 'o')

    expect(await filesOf(['src/gen'])).toEqual(['src/gen/a.ts'])
  })

  it('a gitignored DIRECTORY named as a literal reads every file under it', async () => {
    // Item 565's shape: `Bun.file(<a directory>).exists()` is false, so a
    // check by it skipped every literal naming a directory. Existence is
    // lstat (item 576); naming the directory is asking for it
    // (2026-10-16).
    await Bun.write(path.join(root, '.gitignore'), 'gen/\n')
    await Bun.write(path.join(projectDir, 'gen', 'out.js'), 'built')
    await Bun.write(path.join(projectDir, 'keep.ts'), 'k')

    expect(await filesOf(['gen', 'keep.ts'])).toEqual(['gen/out.js', 'keep.ts'])
  })

  it('a literal naming an EMPTY directory reads nothing, until a file lands in it', async () => {
    await mkdir(path.join(projectDir, 'gen'), { recursive: true })
    await Bun.write(path.join(projectDir, 'keep.ts'), 'k')

    expect(await filesOf(['gen', 'keep.ts'])).toEqual(['keep.ts'])
    await Bun.write(path.join(projectDir, 'gen', 'a.ts'), 'a')
    expect(await filesOf(['gen', 'keep.ts'])).toEqual(['gen/a.ts', 'keep.ts'])
  })

  it('a directory literal settles past a sibling that sorts between it and its tree', async () => {
    // The listing is searched before it is walked: `gen-a.ts` sorts after
    // `gen` and before `gen/x.ts` (`-` is below `/`), where a search for
    // `gen` alone lands.
    await Bun.write(path.join(projectDir, 'gen-a.ts'), 'a')
    await Bun.write(path.join(projectDir, 'gen', 'x.ts'), 'x')

    expect(await filesOf(['gen'])).toEqual(['gen/x.ts'])
  })

  it('a glob that also matches a directory keys the files it matches, not the tree (Turbo #6738)', async () => {
    await Bun.write(path.join(projectDir, 'fix.txt'), 'f')
    await Bun.write(path.join(projectDir, 'fixtures', 'a.txt'), 'a')
    await Bun.write(path.join(root, 'pack.json'), '{}')
    await Bun.write(path.join(root, 'packages', 'z.txt'), 'z')
    const got = await resolveInputs({
      projectDir,
      workspaceRoot: root,
      envSource: {},
      inputs: { files: ['fix*'], workspaceFiles: ['pack*'] },
      ownOutputs: [],
      nestedProjectDirs: [],
    })
    expect(got.files.map((f) => relPosix(root, f))).toEqual(['pack.json', 'pkg/fix.txt'])
  })

  it('two globstars in one entry each span any depth (Turbo #6633)', async () => {
    for (const f of ['src/x/a', 'src/deep/x/y/f.txt', 'src/d1/d2/x/f', 'src/x.txt', 'src/deep/y/f'])
      await Bun.write(path.join(projectDir, f), f)
    expect(await filesOf(['src/**/x/**'])).toEqual(
      ['src/d1/d2/x/f', 'src/deep/x/y/f.txt', 'src/x/a'].map((f) => path.join(...f.split('/'))),
    )
  })

  it('a sibling that merely SHARES A PREFIX does not settle it', async () => {
    // The `/` in `${lit}/` is the whole guard. Without it `gen-notes.txt`
    // starts with `gen` and settles the literal `gen`, so the ignored `gen`
    // was never read from disk and its edits moved no key.
    await Bun.write(path.join(root, '.gitignore'), 'gen\n')
    await Bun.write(path.join(projectDir, 'gen'), 'ignored')
    await Bun.write(path.join(projectDir, 'gen-notes.txt'), 'tracked')

    expect(await filesOf(['gen', 'gen-notes.txt'])).toEqual(['gen', 'gen-notes.txt'])
  })
})

describe('the per-run files memo is keyed on everything that decides the answer', () => {
  let root: string
  let projectDir: string
  let gitFilesCache: GitFilesCache
  let projectFilesCache: ProjectFilesCache

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'vx-filesmemo-'))
    projectDir = path.join(root, 'pkg')
    await mkdir(projectDir, { recursive: true })
    gitInit(root)
    gitFilesCache = new GitFilesCache()
    projectFilesCache = new Map()
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  // Both calls share ONE gitFilesCache, so the second sees the same
  // snapshot ARRAY as the first — which is the identity the memo requires
  // before it will answer from cache. That is what makes a missing key
  // component observable rather than theoretical.
  const filesOf = async (files: string[], nestedProjectDirs: string[] = []): Promise<string[]> =>
    (
      await resolveInputs({
        projectDir,
        workspaceRoot: root,
        envSource: {},
        inputs: { files },
        ownOutputs: [],
        nestedProjectDirs,
        gitFilesCache,
        projectFilesCache,
      })
    ).files
      .map((f) => relPosix(projectDir, f))
      .sort()

  it('two tasks in one project with different NEGATIONS get different sets', async () => {
    // The everyday case: `build` folds the whole package, `lint` declares
    // `['**/*.ts', '!**/*.test.ts']`. Same project, same positives, same
    // enumeration — so without the negations in the memo key the second
    // task is handed the first task's answer and its key stops moving with
    // whatever it excluded.
    await Bun.write(path.join(projectDir, 'a.ts'), 'a')
    await Bun.write(path.join(projectDir, 'a.test.ts'), 't')

    expect(await filesOf(['**/*.ts'])).toEqual(['a.test.ts', 'a.ts'])
    expect(await filesOf(['**/*.ts', '!**/*.test.ts'])).toEqual(['a.ts'])
  })

  it('and the project BOUNDARY is part of the key too', async () => {
    // A nested project's directory is excluded by a pattern computed per
    // call, so it belongs in the key beside the declaration. The product's
    // own caller passes the same nested dirs for every task of a project,
    // which is exactly why this arm had no witness — and why leaving it
    // out would be invisible until the day something resolves a project
    // twice under different boundaries.
    await Bun.write(path.join(projectDir, 'a.ts'), 'a')
    await Bun.write(path.join(projectDir, 'inner', 'b.ts'), 'b')

    expect(await filesOf(['**/*.ts'])).toEqual(['a.ts', 'inner/b.ts'])
    expect(await filesOf(['**/*.ts'], [path.join(projectDir, 'inner')])).toEqual(['a.ts'])
  })
})

// ─────────────────────────────────────────────────────────────────────────
// What a clean leaves behind, and how far "inside the project" reaches
// ─────────────────────────────────────────────────────────────────────────
describe('the clean empties a tree without reaching past it', () => {
  let root: string
  let projectDir: string

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'vx-clean-'))
    projectDir = path.join(root, 'pkg')
    await mkdir(projectDir, { recursive: true })
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  const tree = async (d: string, pre = ''): Promise<string[]> => {
    const out: string[] = []
    for (const e of await readdir(d, { withFileTypes: true })) {
      const name = pre + e.name + (e.isDirectory() ? '/' : '')
      out.push(name)
      if (e.isDirectory()) out.push(...(await tree(path.join(d, e.name), pre + e.name + '/')))
    }
    return out.sort()
  }

  it('a parent emptied by the LAST of its children is removed too', async () => {
    // FIXED here. `pruneEmptiedDirs` sorts deepest-first and walks up,
    // and its comment claimed "a parent is attempted after every child
    // had its turn" — but a `tried` set stopped the second child's walk
    // at a parent the FIRST child had already failed to remove. Measured
    // on the fixture below: `dist/a/` was left standing EMPTY, because
    // `dist/a/b`'s turn marked it tried while `dist/a/c` still existed,
    // and `dist/a/c`'s turn then refused to retry it.
    //
    // An empty directory is not an output anyone declared, and the reason
    // the prune exists at all is that one standing where the cached entry
    // holds a FILE of the same name blocks the restore's rename. So the
    // set is gone and the loop simply walks up; a failed rmdir is one
    // syscall and the walk terminates by construction.
    const w = async (rel: string) => {
      await mkdir(path.dirname(path.join(projectDir, rel)), { recursive: true })
      await writeFile(path.join(projectDir, rel), 'x')
    }
    await w('dist/a/b/x.js')
    await w('dist/a/c/y.js')
    await w('dist/keep/z.js')
    // Not matched by the glob: the directory holding it must SURVIVE, which
    // is what separates "prune what the clean emptied" from `rm -rf dist`.
    await w('dist/keep/stray.txt')

    const removed = await cleanOutputs({
      projectDir,
      outputs: ['dist/**/*.js'],
      nestedProjectDirs: [],
    })
    expect(removed.sort()).toEqual(['dist/a/b/x.js', 'dist/a/c/y.js', 'dist/keep/z.js'])
    expect(await tree(projectDir)).toEqual(['dist/', 'dist/keep/', 'dist/keep/stray.txt'])
  })

  it('the clean prunes only the declared trees: below a glob’s root, at a literal (B-49)', async () => {
    const w = async (rel: string) => {
      await mkdir(path.dirname(path.join(projectDir, rel)), { recursive: true })
      await writeFile(path.join(projectDir, rel), 'x')
    }
    await rm(projectDir, { recursive: true, force: true })
    await w('dist/a/x.js')
    await w('build/out/y.js')
    await w('gen/z.txt')
    await w('lit/x/y.txt')
    // A literal's directory (`gen`), a glob root's parent (`build`) and a
    // glob rooted at the project (`*.map`) keep everything: a sibling task
    // may have just made the directory to write into. Below a glob's root
    // (`dist/a`) and a literal tree itself (`lit`) go: the entry or the
    // task may need a file there.
    const outputs = ['dist/**', 'build/out/*.js', 'gen/z.txt', 'lit/', '*.map']
    await cleanOutputs({ projectDir, outputs, nestedProjectDirs: [] })
    expect(await tree(projectDir)).toEqual(['build/', 'build/out/', 'dist/', 'gen/'])
  })

  it('a sibling whose name EXTENDS the project’s is outside it', async () => {
    // `isInside` appends the separator before comparing, and that is the
    // whole guard: `<root>/pkg-extra/x` starts with `<root>/pkg`. Drop it
    // and BOTH containment passes are fooled at once — the lexical one and
    // the realpath one call the same function — so `cleanOutputs` deletes
    // a sibling project's files.
    //
    // The existing `..` and absolute-glob rows do not see it, and the
    // reason is their fixture's NAMES: the victim there is `<root>/victim`,
    // which fails a bare `startsWith` anyway. The two readings only
    // separate when the sibling shares the project's prefix — the same
    // shape as the mixed-case sort in 559 and the insertion order in 564.
    const sibling = path.join(root, 'pkg-extra')
    await Bun.write(path.join(sibling, 'precious.txt'), 'precious')

    expect(
      await resolveOutputs({ projectDir, outputs: ['../pkg-extra/**'], nestedProjectDirs: [] }),
    ).toEqual([])
    await cleanOutputs({ projectDir, outputs: ['../pkg-extra/**'], nestedProjectDirs: [] })
    expect(await readFile(path.join(sibling, 'precious.txt'), 'utf8')).toBe('precious')
  })

  it('a project reached through a symlink still cleans its own outputs', async () => {
    // `containedIn` compares REAL paths, so the root it compares against
    // has to be real too. With a canonical root the `realpath(root)` and
    // the root are the same string and the call is invisible — which is
    // exactly the macOS shape this repo has been bitten by before, where
    // `mkdtemp` hands back `/var/folders/…` for a real `/private/var/…`.
    // Simulated on Linux in three lines rather than guessed at: without
    // the realpath, every output resolves OUTSIDE the project, the clean
    // deletes nothing, and a restore lands on top of stale files.
    const real = path.join(root, 'real')
    await Bun.write(path.join(real, 'dist', 'app.js'), 'built')
    const linked = path.join(root, 'linked')
    await symlink(real, linked)

    const removed = await cleanOutputs({
      projectDir: linked,
      outputs: ['dist/**'],
      nestedProjectDirs: [],
    })
    expect(removed).toEqual(['dist/app.js'])
    expect(existsSync(path.join(real, 'dist', 'app.js'))).toBe(false)
  })

  it('a DOTFILE is an output like any other', async () => {
    // The outputs scan passes `dot: true`, and nothing asked for it. A
    // task that writes `.vitepress/cache` or a `dist/.manifest` would keep
    // its stale copy across a restore — the clean would skip it and the
    // restore would land beside it.
    await Bun.write(path.join(projectDir, 'dist', '.manifest'), 'm')
    await Bun.write(path.join(projectDir, 'dist', 'app.js'), 'a')

    const removed = await cleanOutputs({
      projectDir,
      outputs: ['dist/**'],
      nestedProjectDirs: [],
    })
    expect(removed.sort()).toEqual(['dist/.manifest', 'dist/app.js'])
  })

  it('a bare directory in workspace outputs means its whole tree', async () => {
    // `asTrees` is what turns `generated` into `generated` + `generated/**`.
    // The project twin has a row for it; this one did not, and the two are
    // separate call sites — the shape that has bitten this file before.
    await Bun.write(path.join(root, 'generated', 'schema.ts'), 'gen')

    expect(await cleanWorkspaceOutputs({ workspaceRoot: root, outputs: ['generated'] })).toEqual([
      'generated/schema.ts',
    ])
    expect(existsSync(path.join(root, 'generated', 'schema.ts'))).toBe(false)
  })
})

// ─────────────────────────────────────────────────────────────────────────
// The gitignore filter direction
// ─────────────────────────────────────────────────────────────────────────
describe('inputs.files can only ever narrow the git file set', () => {
  let root: string
  let projectDir: string

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'vx-gitfilter-'))
    projectDir = path.join(root, 'pkg')
    await mkdir(projectDir, { recursive: true })
    gitInit(root)
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('a gitignored file NAMED explicitly in inputs.files is read from disk', async () => {
    // The candidate set is `git ls-files` output and the globs filter it, so a
    // path git never reported cannot be filtered back in. A literal naming it
    // is read from disk instead (2026-10-16), where it once folded
    // nothing and the task reported up-to-date while the file changed.
    await Bun.write(path.join(root, '.gitignore'), 'generated.ts\n')
    await Bun.write(path.join(projectDir, 'generated.ts'), 'v1')
    await Bun.write(path.join(projectDir, 'src', 'a.ts'), 'a')

    const got = await resolveInputs({
      projectDir,
      workspaceRoot: root,
      envSource: {},
      inputs: { files: ['generated.ts'] },
      ownOutputs: [],
      nestedProjectDirs: [],
    })
    expect(got.files.map((f) => relPosix(projectDir, f))).toEqual(['generated.ts'])
  })

  it('a BROAD glob over the same tree skips it — only an entry naming it reads it', async () => {
    // The distinction the refusal rests on. A glob matching nothing is
    // legitimate (`src/**/*.gen.ts` in a package with no generated code), so it
    // must not raise; a literal names one exact file, so "matched nothing" is
    // unambiguous. Without this control the refusal could be widened to globs
    // and every optional-file config would start failing.
    await Bun.write(path.join(root, '.gitignore'), 'generated.ts\n')
    await Bun.write(path.join(projectDir, 'generated.ts'), 'v1')
    await Bun.write(path.join(projectDir, 'src', 'a.ts'), 'a')

    const broad = await resolveInputs({
      projectDir,
      workspaceRoot: root,
      envSource: {},
      inputs: { files: ['**/*'] },
      ownOutputs: [],
      nestedProjectDirs: [],
    })
    expect(broad.files.map((f) => relPosix(projectDir, f))).toEqual([path.join('src', 'a.ts')])
  })

  it('a glob whose own text is ALSO a real filename is still treated as a glob', async () => {
    // The one case where `isLiteralPath` is load-bearing rather than merely
    // cheap, and the reason it exists as a gate at all.
    //
    // Everywhere else the `.exists()` check does the filtering by itself: no
    // file is named `src/**`, so tracking every glob would be wasted work but
    // never a false refusal. Here it would be a false refusal — `a*.ts` is a
    // legal filename on this platform, the file is gitignored, and the glob
    // legitimately matches `ab.ts`. Without the gate the raw pattern text sits
    // in the unmatched set (nothing in the git list equals it verbatim),
    // `exists()` says yes, and a working config is refused.
    //
    // Mutation-verified: making `isLiteralPath` return true for everything is
    // killed by this test and by nothing else in the suite.
    await Bun.write(path.join(root, '.gitignore'), 'a*.ts\n')
    await Bun.write(path.join(projectDir, 'a*.ts'), 'literally named with a star')
    await Bun.write(path.join(projectDir, 'ab.ts'), 'ordinary')

    const got = await resolveInputs({
      projectDir,
      workspaceRoot: root,
      envSource: {},
      inputs: { files: ['a*.ts'] },
      ownOutputs: [],
      nestedProjectDirs: [],
    })
    // `ab.ts` is gitignored by the same pattern, so nothing resolves — but the
    // point is that it RESOLVES rather than throwing.
    expect(got.files).toEqual([])
  })

  // Turbo's `globs_test.rs test_input_directory_glob_causes_cache_miss`:
  // `"inputs": ["src/"]` and `"outputs": ["dist"]` are the most common
  // turbo.json shapes, and a glob matcher sees only the literal path — so
  // `['src/']` folded ZERO files, a key that never moved with its source.
  // A literal names the file or the whole tree under it, as in .gitignore.
  it('a literal directory — with or without a trailing slash — means its whole tree', async () => {
    await Bun.write(path.join(projectDir, 'src', 'a.ts'), 'a')
    await Bun.write(path.join(projectDir, 'src', 'deep', 'b.ts'), 'b')
    await Bun.write(path.join(projectDir, 'other.ts'), 'o')
    for (const spelling of ['src', 'src/']) {
      const got = await resolveInputs({
        projectDir,
        workspaceRoot: root,
        envSource: {},
        inputs: { files: [spelling] },
        ownOutputs: [],
        nestedProjectDirs: [],
      })
      expect(got.files.map((f) => relPosix(projectDir, f)).sort()).toEqual([
        path.join('src', 'a.ts'),
        path.join('src', 'deep', 'b.ts'),
      ])
    }
    // A literal negation subtracts the tree the same way; a literal FILE is
    // still exactly that file.
    const minus = await resolveInputs({
      projectDir,
      workspaceRoot: root,
      envSource: {},
      inputs: { files: ['**/*', '!src'] },
      ownOutputs: [],
      nestedProjectDirs: [],
    })
    expect(minus.files.map((f) => relPosix(projectDir, f))).toEqual(['other.ts'])
    const one = await resolveInputs({
      projectDir,
      workspaceRoot: root,
      envSource: {},
      inputs: { files: ['src/a.ts'] },
      ownOutputs: [],
      nestedProjectDirs: [],
    })
    expect(one.files.map((f) => relPosix(projectDir, f))).toEqual([path.join('src', 'a.ts')])
  })

  it('a literal output directory captures and cleans its whole tree', async () => {
    await Bun.write(path.join(projectDir, 'dist', 'a.js'), 'a')
    await Bun.write(path.join(projectDir, 'dist', 'deep', 'b.js'), 'b')
    await Bun.write(path.join(projectDir, 'src', 'a.ts'), 'a')
    const resolved = await resolveOutputs({ projectDir, outputs: ['dist'], nestedProjectDirs: [] })
    expect(resolved.map((f) => relPosix(projectDir, f)).sort()).toEqual([
      path.join('dist', 'a.js'),
      path.join('dist', 'deep', 'b.js'),
    ])
    // …and the declared output tree is excluded from the inputs, literal or not.
    const inputs = await resolveInputs({
      projectDir,
      workspaceRoot: root,
      envSource: {},
      inputs: { files: ['**/*'] },
      ownOutputs: ['dist'],
      nestedProjectDirs: [],
    })
    expect(inputs.files.map((f) => relPosix(projectDir, f))).toEqual([path.join('src', 'a.ts')])
    await cleanOutputs({ projectDir, outputs: ['dist/'], nestedProjectDirs: [] })
    expect(existsSync(path.join(projectDir, 'dist', 'a.js'))).toBe(false)
    expect(existsSync(path.join(projectDir, 'dist', 'deep'))).toBe(false)
  })

  it('a literal naming a file that does not exist stays silent', async () => {
    // An ordinary stale declaration, not a stale hit — nothing on disk is being
    // missed. Refusing it would break every config that lists an optional file,
    // so the guard turns on EXISTENCE, not on absence from the git set.
    await Bun.write(path.join(projectDir, 'src', 'a.ts'), 'a')
    const got = await resolveInputs({
      projectDir,
      workspaceRoot: root,
      envSource: {},
      inputs: { files: ['src/a.ts', 'not-here.ts'] },
      ownOutputs: [],
      nestedProjectDirs: [],
    })
    expect(got.files.map((f) => relPosix(projectDir, f))).toEqual([path.join('src', 'a.ts')])
  })

  it('a glob into a directory that does not exist stays silent (Turbo #5404)', async () => {
    await Bun.write(path.join(projectDir, 'src', 'a.ts'), 'a')
    const got = await resolveInputs({
      projectDir,
      workspaceRoot: root,
      envSource: {},
      inputs: { files: ['src/**', 'gone/**', 'nonexistent/*/x.ts', 'src/a.ts/**'] },
      ownOutputs: [],
      nestedProjectDirs: [],
    })
    expect(got.files.map((f) => relPosix(projectDir, f))).toEqual([path.join('src', 'a.ts')])
  })

  it('a literal that git DOES report resolves normally', async () => {
    // The other control: the guard must not fire on the ordinary case of naming
    // a tracked file by hand, which is common (`package.json`, `tsconfig.json`).
    await Bun.write(path.join(projectDir, 'tsconfig.json'), '{}')
    await Bun.write(path.join(projectDir, 'src', 'a.ts'), 'a')
    const got = await resolveInputs({
      projectDir,
      workspaceRoot: root,
      envSource: {},
      inputs: { files: ['tsconfig.json'] },
      ownOutputs: [],
      nestedProjectDirs: [],
    })
    expect(got.files.map((f) => relPosix(projectDir, f))).toEqual(['tsconfig.json'])
  })

  it('a task naming its OWN declared output is not refused', async () => {
    // `ownOutputs` are excluded deliberately — a task's output cannot be its own
    // input without the key chasing itself. Those paths ARE in the git set, so
    // they never reach the guard; pinned because a future version that checked
    // the RESOLVED set instead of the git set would start refusing this, and it
    // is a legitimate (if redundant) config.
    await Bun.write(path.join(projectDir, 'dist', 'out.js'), 'built')
    await Bun.write(path.join(projectDir, 'src', 'a.ts'), 'a')
    const got = await resolveInputs({
      projectDir,
      workspaceRoot: root,
      envSource: {},
      inputs: { files: ['src/a.ts', 'dist/out.js'] },
      ownOutputs: ['dist/**'],
      nestedProjectDirs: [],
    })
    expect(got.files.map((f) => relPosix(projectDir, f))).toEqual([path.join('src', 'a.ts')])
  })

  it('the workspace half reads an ignored file named outright too', async () => {
    // Second resolver, same filter-over-git-set design: a fix to one half
    // alone passed the other half's tests.
    await Bun.write(path.join(root, '.gitignore'), 'shared-gen.ts\n')
    await Bun.write(path.join(root, 'shared-gen.ts'), 'v1')
    await Bun.write(path.join(root, 'tsconfig.json'), '{}')

    const got = await resolveInputs({
      projectDir,
      workspaceRoot: root,
      envSource: {},
      inputs: { files: [], workspaceFiles: ['shared-gen.ts', 'tsconfig.json'] },
      ownOutputs: [],
      nestedProjectDirs: [],
    })
    expect(got.files.map((f) => relPosix(root, f))).toEqual(['shared-gen.ts', 'tsconfig.json'])
  })

  it('workspaceFiles literals that git DOES report resolve normally', async () => {
    // The control for the workspace half — naming root files by hand is the
    // whole point of the field (a shared tsconfig, a root package.json).
    await Bun.write(path.join(root, 'tsconfig.json'), '{}')
    await Bun.write(path.join(root, 'package.json'), '{}')
    const got = await resolveInputs({
      projectDir,
      workspaceRoot: root,
      envSource: {},
      inputs: { files: [], workspaceFiles: ['tsconfig.json', 'package.json'] },
      ownOutputs: [],
      nestedProjectDirs: [],
    })
    expect(got.files.map((f) => relPosix(root, f)).sort()).toEqual([
      'package.json',
      'tsconfig.json',
    ])
  })

  it('a declared workspace OUTPUT that is gitignored is not refused as an input', async () => {
    // THIS REPO'S OWN SHAPE, and the false positive that would have hurt most:
    // `build.ui` declares `outputs.workspaceFiles:
    // ['packages/cloud/ui/dist/index.html']`, and `dist` is gitignored. A guard
    // that judged output declarations — or that judged inputs against the
    // RESOLVED set rather than the git set — would refuse this repo's own
    // release build. Outputs are never routed through the input resolver, and
    // this pins that they are not.
    await Bun.write(path.join(root, '.gitignore'), 'dist\n')
    await Bun.write(path.join(root, 'dist', 'built.js'), 'artifact')
    await Bun.write(path.join(root, 'tsconfig.json'), '{}')
    const got = await resolveInputs({
      projectDir,
      workspaceRoot: root,
      envSource: {},
      inputs: { files: [], workspaceFiles: ['tsconfig.json'] },
      ownOutputs: [],
      ownWorkspaceOutputs: ['dist/built.js'],
      nestedProjectDirs: [],
    })
    expect(got.files.map((f) => relPosix(root, f))).toEqual(['tsconfig.json'])
  })

  it('declared OUTPUTS are exempt — they are globbed off the live tree, not the git set', async () => {
    // The counterpart that makes the asymmetry deliberate rather than an
    // oversight: `resolveOutputs` uses `Bun.Glob.scan` over the filesystem, so a
    // gitignored `dist/` — the normal case — is captured and restored correctly.
    // Inputs filter the git set; outputs scan the disk. Two different sources,
    // and the finding above is a consequence of that choice.
    await Bun.write(path.join(root, '.gitignore'), 'dist\n')
    await Bun.write(path.join(projectDir, 'dist', 'bundle.js'), 'built')

    expect(
      await resolveOutputs({ projectDir, outputs: ['dist/**'], nestedProjectDirs: [] }),
    ).toEqual([path.join(projectDir, 'dist', 'bundle.js')])
  })
})

// ─────────────────────────────────────────────────────────────────────────
// Dotfiles and git's ignore sources, as docs/schema.md states them
// (2026-11-23: the schema named only the root and project `.gitignore`).
// ─────────────────────────────────────────────────────────────────────────
describe('dotfiles and every ignore source git applies', () => {
  let root: string
  let projectDir: string

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'vx-dot-'))
    projectDir = path.join(root, 'pkg')
    gitInit(root)
    for (const f of [
      '.eslintrc',
      'src/a.ts',
      'src/.env',
      'src/.cache/c.ts',
      'dist/.d/x',
      'dist/.h',
    ]) {
      await Bun.write(path.join(projectDir, f), 'x')
    }
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  const rels = (files: string[]): Promise<string[]> =>
    resolveInputs({
      projectDir,
      workspaceRoot: root,
      envSource: {},
      inputs: { files },
      ownOutputs: [],
      nestedProjectDirs: [],
    }).then((r) => r.files.map((f) => relPosix(projectDir, f)))

  it('wildcards match dotfiles, in inputs and outputs', async () => {
    expect(await rels(['*'])).toEqual(['.eslintrc'])
    expect(await rels(['src/*'])).toEqual(['src/.env', 'src/a.ts'])
    expect(await rels(['src/**'])).toEqual(['src/.cache/c.ts', 'src/.env', 'src/a.ts'])
    expect(await rels(['src/**', '!**/.*'])).toEqual(['src/.cache/c.ts', 'src/a.ts'])
    expect(await rels(['src/**', '!**/.*', '!**/.*/**'])).toEqual(['src/a.ts'])
    const out = await resolveOutputs({ projectDir, outputs: ['dist/**'], nestedProjectDirs: [] })
    expect(out.map((f) => relPosix(projectDir, f)).sort()).toEqual(['dist/.d/x', 'dist/.h'])
  })

  it('a nested .gitignore, .git/info/exclude and core.excludesFile all keep a file out', async () => {
    for (const f of ['src/sub/n.ts', 'src/excl.ts', 'src/glob.ts']) {
      await Bun.write(path.join(projectDir, f), 'x')
    }
    await Bun.write(path.join(projectDir, 'src', 'sub', '.gitignore'), 'n.ts\n')
    await Bun.write(path.join(root, '.git', 'info', 'exclude'), 'excl.ts\n')
    const global = path.join(root, '.global-excludes')
    await Bun.write(global, 'glob.ts\n.global-excludes\n')
    Bun.spawnSync({ cmd: ['git', 'config', 'core.excludesFile', global], cwd: root })
    expect(await rels(['src/**', '!**/.*', '!**/.*/**'])).toEqual(['src/a.ts'])
  })
})
