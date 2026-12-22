// Unit coverage for the executor's pure logic: glob → output-path mapping and
// placement acceptance. The gRPC-touching half lives in reapi-e2e.test.ts.

import { describe, expect, it } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  acceptsTask,
  commandEnvironment,
  materialiseOutputs,
  outputPathSets,
} from '../src/executor.js'
import { encodeDirectory, encodeTree, sha256 } from '../src/merkle.js'
import { globToOutputPath } from '../src/output-globs.js'
import { UserError } from '@vzn/vx'
import type { ExecuteRequest, TaskPlacement } from '@vzn/vx'

describe('globToOutputPath', () => {
  // vx declares output GLOBS; REAPI wants LITERAL paths. Passing `dist/**`
  // through names a file literally called `dist/**` — the action would return
  // no outputs with no error anywhere, so this mapping is load-bearing.
  it.each([
    ['dist/**', 'dist'],
    ['dist/*.js', 'dist'],
    ['build/out/deep/**/*.map', 'build/out/deep'],
    ['out.txt', 'out.txt'],
    ['a/b/c.txt', 'a/b/c.txt'],
    ['*.js', ''],
    ['**', ''],
    ['gen?/x', ''],
    ['{a,b}/x', ''],
    // A bracket is a class; escaped, the route directory `app/[id]`, which
    // collapsed to `app` returned the whole of `app` and a consumer's graft
    // replaced its sources.
    ['out-[ab].txt', ''],
    ['app/[id]/page.js', 'app'],
    ['app/\\[id\\]/page.js', 'app/[id]/page.js'],
    ['app/\\[id\\]/*.js', 'app/[id]'],
  ])('%s → %j', (glob, expected) => {
    expect(globToOutputPath(glob)).toBe(expected)
  })
})

describe('outputPathSets', () => {
  const req = (files: string[], workspaceFiles: string[] = []): ExecuteRequest =>
    ({ outputs: { files, workspaceFiles } }) as unknown as ExecuteRequest

  it('dedupes globs collapsing to one prefix and sorts', () => {
    const sets = outputPathSets(req(['dist/**', 'dist/*.map', 'out.txt']), '')
    expect(sets.outputPaths).toEqual(['dist', 'out.txt'])
  })

  it('a folder with a trailing slash is asked for without it, as REAPI requires', () => {
    expect(outputPathSets(req(['dist/', './gen//x/']), '').outputPaths).toEqual(['dist', 'gen/x'])
  })

  it('splits the v2.0 legacy pair: literals are files, prefixes are dirs', () => {
    const sets = outputPathSets(req(['dist/**', 'out.txt']), '')
    expect(sets.legacyFiles).toEqual(['out.txt'])
    expect(sets.legacyDirectories).toEqual(['dist'])
  })

  it('rebases workspaceFiles onto the working directory', () => {
    const sets = outputPathSets(req([], ['packages/app/gen/**']), 'packages/app')
    expect(sets.outputPaths).toEqual(['gen'])
  })

  // A root-anchored output from a NESTED project has no `..`-free spelling
  // relative to the project dir, and servers refuse `..` in output_paths
  // (NativeLink: "Could not convert path contains non-relative component to
  // RelativePath"). So the executor anchors such an action at the input root
  // and prefixes the PROJECT-relative globs instead — the mirror image.
  it('root mode: project globs get the prefix, root globs stay put, nothing has ".."', () => {
    const sets = outputPathSets(req(['dist/**'], ['node_modules']), '', 'packages/vx')
    expect(sets.outputPaths).toEqual(['node_modules', 'packages/vx/dist'])
    expect(sets.outputPaths.some((p) => p.includes('..'))).toBe(false)
  })

  it('the nested working directory is what forces "..", which is why root mode exists', () => {
    // The shape the fix replaced: same declaration, anchored at the project.
    const sets = outputPathSets(req(['dist/**'], ['node_modules']), 'packages/vx')
    expect(sets.outputPaths).toContain('../../node_modules')
  })

  it('an escaped bracket names the literal file; a bare one is a class', () => {
    const sets = outputPathSets(req(['app/\\[id\\]/page.js', 'app/\\[slug\\]/*.js']), '')
    expect(sets).toEqual({
      outputPaths: ['app/[id]/page.js', 'app/[slug]'],
      legacyFiles: ['app/[id]/page.js'],
      legacyDirectories: ['app/[slug]'],
    })
    expect(outputPathSets(req(['app/[slug]/*.js']), '').outputPaths).toEqual(['app'])
  })

  it('a first-segment wildcard collapses to "" — the whole working directory', () => {
    const sets = outputPathSets(req(['*.js']), '')
    expect(sets.outputPaths).toEqual([''])
    expect(sets.legacyDirectories).toEqual([''])
  })

  // A take-back names what is NOT an output: it was requested as the path
  // `!dist/cache`, or as `''` (the whole working directory) for `!*.map`.
  it('a ! take-back requests no output path', () => {
    expect(outputPathSets(req(['dist/**', '!dist/cache/**', '!*.map']), '')).toEqual({
      outputPaths: ['dist'],
      legacyFiles: [],
      legacyDirectories: ['dist'],
    })
    expect(outputPathSets(req(['dist/**', '!dist/x'], ['!y']), '', 'pkg').outputPaths).toEqual([
      'pkg/dist',
    ])
  })
})

describe('commandEnvironment', () => {
  const inputs = (env: Array<{ name: string; value: string | undefined }>) =>
    ({ env }) as unknown as NonNullable<ExecuteRequest['inputs']>

  it('carries exec.env.define across to the worker', () => {
    expect(commandEnvironment(inputs([]), { NODE_ENV: 'production' }, {})).toEqual([
      { name: 'NODE_ENV', value: 'production' },
      { name: 'FORCE_COLOR', value: '1' },
    ])
  })

  it('carries inputs.env values, which are already folded into the key', () => {
    expect(
      commandEnvironment(
        inputs([{ name: 'API_URL', value: 'https://x' }]),
        {},
        { API_URL: 'https://x' },
      ),
    ).toEqual([
      { name: 'API_URL', value: 'https://x' },
      { name: 'FORCE_COLOR', value: '1' },
    ])
  })

  // Item 1092: a name the config only tracks is keyed but never reaches the
  // local child, and the worker ran on it under the same key.
  it('leaves out a inputs.env name the local child does not get', () => {
    expect(commandEnvironment(inputs([{ name: 'TRACKED', value: 'prod' }]), {}, {})).toEqual([
      { name: 'FORCE_COLOR', value: '1' },
    ])
    expect(
      commandEnvironment(inputs([{ name: 'TRACKED', value: 'prod' }]), {}, { TRACKED: 'other' }),
    ).toEqual([{ name: 'FORCE_COLOR', value: '1' }])
  })

  // The worker runs what the key describes: an unset name is absent there, as
  // `passThrough` leaves it absent here, and an empty one is carried empty.
  it('leaves an unset inputs.env name out, and carries an empty one', () => {
    expect(
      commandEnvironment(
        inputs([
          { name: 'EMPTY', value: '' },
          { name: 'GONE', value: undefined },
        ]),
        {},
        { EMPTY: '' },
      ),
    ).toEqual([
      { name: 'EMPTY', value: '' },
      { name: 'FORCE_COLOR', value: '1' },
    ])
  })

  // ORDER is NOT pinned here on purpose. The proto requires
  // environment_variables sorted by name, and `encodeCommand` owns that for
  // every Command it encodes (pinned byte-for-byte in encoding.test.ts, and
  // end-to-end against a live worker in exec-e2e). What this function owns is
  // the SET: one entry per name, whatever order the config declared them in.
  it('yields one entry per name, however the config declared them', () => {
    const a = commandEnvironment(
      inputs([{ name: 'MID', value: '1' }]),
      { ZED: 'z', ALPHA: 'a' },
      { MID: '1' },
    )
    const b = commandEnvironment(
      inputs([{ name: 'MID', value: '1' }]),
      { ALPHA: 'a', ZED: 'z' },
      { MID: '1' },
    )
    expect([...a].map((e) => e.name).sort()).toEqual(['ALPHA', 'FORCE_COLOR', 'MID', 'ZED'])
    expect([...b].map((e) => e.name).sort()).toEqual(['ALPHA', 'FORCE_COLOR', 'MID', 'ZED'])
  })

  it('a define wins over a same-named inputs.env value, once', () => {
    expect(
      commandEnvironment(
        inputs([{ name: 'MODE', value: 'ambient' }]),
        { MODE: 'declared' },
        { MODE: 'ambient' },
      ),
    ).toEqual([
      { name: 'MODE', value: 'declared' },
      { name: 'FORCE_COLOR', value: '1' },
    ])
  })

  // CONTROL: nothing is injected implicitly. `ExecuteRequest.env` — the
  // fully resolved child environment, carrying this machine's PATH, HOME and
  // TMPDIR — is not a parameter here BY CONSTRUCTION, and no essential
  // allowlist is substituted for it either. Host values in the Command would
  // enter the action digest and split every machine from every other, and a
  // Command blob lives in a shared CAS, which is the wrong home for a
  // passed-through secret. A worker's PATH is the worker image's business;
  // the executor extends it in the command string, not here.
  it("declares nothing from the host: empty lists produce only vx's own FORCE_COLOR", () => {
    expect(commandEnvironment(inputs([]), {}, { PATH: '/usr/bin', HOME: '/root' })).toEqual([
      { name: 'FORCE_COLOR', value: '1' },
    ])
  })

  // The local child gets FORCE_COLOR=1 (core's exec/env.ts) under the same
  // key, so an action without it stored plain bytes where a local run
  // stored coloured ones. A FORCE_COLOR or a non-empty NO_COLOR the task
  // declares wins, as it does locally.
  it('sets FORCE_COLOR=1 as the local child gets it, unless the task says otherwise', () => {
    expect(commandEnvironment(inputs([]), {}, {})).toEqual([{ name: 'FORCE_COLOR', value: '1' }])
    expect(commandEnvironment(inputs([]), { FORCE_COLOR: '0' }, {})).toEqual([
      { name: 'FORCE_COLOR', value: '0' },
    ])
    expect(commandEnvironment(inputs([]), { NO_COLOR: '1' }, {})).toEqual([
      { name: 'NO_COLOR', value: '1' },
    ])
    expect(commandEnvironment(inputs([]), { NO_COLOR: '' }, {})).toEqual([
      { name: 'NO_COLOR', value: '' },
      { name: 'FORCE_COLOR', value: '1' },
    ])
    expect(
      commandEnvironment(inputs([{ name: 'NO_COLOR', value: '1' }]), {}, { NO_COLOR: '1' }),
    ).toEqual([{ name: 'NO_COLOR', value: '1' }])
  })

  // The local child keeps this machine's FORCE_COLOR and NO_COLOR (the
  // essential allowlist), unkeyed, and gets no FORCE_COLOR=1 under a
  // non-empty NO_COLOR. The worker forced colour there: a local run and a
  // remote one of the same key stored different bytes.
  it('ships the colour names the local child sees, as it sees them', () => {
    expect(commandEnvironment(inputs([]), {}, { NO_COLOR: '1' })).toEqual([
      { name: 'NO_COLOR', value: '1' },
    ])
    expect(commandEnvironment(inputs([]), {}, { FORCE_COLOR: '0' })).toEqual([
      { name: 'FORCE_COLOR', value: '0' },
    ])
    expect(commandEnvironment(inputs([]), {}, { FORCE_COLOR: '1', PATH: '/bin' })).toEqual([
      { name: 'FORCE_COLOR', value: '1' },
    ])
    // A define still wins.
    expect(commandEnvironment(inputs([]), { FORCE_COLOR: '3' }, { NO_COLOR: '1' })).toEqual([
      { name: 'FORCE_COLOR', value: '3' },
      { name: 'NO_COLOR', value: '1' },
    ])
  })
})

describe('acceptsTask', () => {
  const placement = (over: Partial<TaskPlacement>): TaskPlacement =>
    ({
      taskId: 'a#b',
      projectName: 'a',
      projectDir: '/w/a',
      command: 'true',
      pinnedLocal: false,
      cacheable: true,
      ...over,
    }) as TaskPlacement

  it('takes only cacheable, unpinned tasks', () => {
    // No cache block ⇒ no described inputs ⇒ a worker would run against an
    // empty input root and produce garbage. Decline and let the local
    // executor take it.
    expect(acceptsTask(placement({}))).toBe(true)
    expect(acceptsTask(placement({ cacheable: false }))).toBe(false)
    expect(acceptsTask(placement({ pinnedLocal: true }))).toBe(false)
  })
})

describe('materialiseOutputs: a declared output that cannot be fetched', () => {
  // The output side of the same fail-open the upstream graft had. Core's
  // contract is that after an executor returns, the declared outputs are on
  // disk — save() then tars whatever it finds. Skipping an unfetchable blob
  // means the task "succeeds" and its artifact is cached with a HOLE, under a
  // key claiming a complete build. The stub stands in for a CAS that lost the
  // blob between the action completing and the fetch.
  const stub = (have: Map<string, Uint8Array>) =>
    ({
      batchReadBlobs: async (ds: { hash: string }[]) => {
        const out = new Map<string, Uint8Array>()
        for (const d of ds) {
          const b = have.get(d.hash)
          if (b !== undefined) out.set(d.hash, b)
        }
        return out
      },
      readBlob: async (d: { hash: string }) => have.get(d.hash) ?? null,
      digest: 'SHA256',
    }) as unknown as Parameters<typeof materialiseOutputs>[0]

  const req = (globs: string[], cwd: string): Parameters<typeof materialiseOutputs>[1] =>
    ({
      taskId: 'pkg#build',
      cwd,
      workspaceRoot: path.dirname(cwd),
      outputs: { files: globs, workspaceFiles: [] },
    }) as unknown as Parameters<typeof materialiseOutputs>[1]

  const result = {
    output_files: [{ path: 'out.txt', digest: { hash: 'deadbeef', size_bytes: 9 } }],
  }

  it('the refusal is a UserError — the CAS lost bytes, that is not a vx bug', async () => {
    // The scheduler prints a plain Error as "internal error in <task>", which
    // would tell a user to file a bug about their own evicted blob. UserError
    // is the classification that makes it read as the actionable condition it
    // is, with the --force remedy in the message.
    const dir = await mkdtemp(path.join(tmpdir(), 'vx-mat-'))
    try {
      const err = await materialiseOutputs(
        stub(new Map()),
        req(['out.txt'], dir),
        result,
        () => undefined,
      ).then(
        () => undefined,
        (e: unknown) => e,
      )
      expect(err).toBeInstanceOf(UserError)
      expect((err as Error).message).toMatch(/--force/)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('a LITERAL capture refuses: every returned file is a declared output', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'vx-mat-'))
    try {
      const warns: string[] = []
      await expect(
        materialiseOutputs(stub(new Map()), req(['out.txt'], dir), result, (m) => warns.push(m)),
      ).rejects.toThrow(/out\.txt/)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('CONTROL: a present blob is written, no refusal', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'vx-mat-'))
    try {
      const have = new Map([['deadbeef', new TextEncoder().encode('contents\n')]])
      await materialiseOutputs(stub(have), req(['out.txt'], dir), result, () => undefined)
      expect(await readFile(path.join(dir, 'out.txt'), 'utf8')).toBe('contents\n')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  // `src/*.gen.js` is captured as all of `src`, the sources included. The
  // worker's copy of them was written over the user's: an edit made while
  // the action ran was lost, and core, finding its inputs rewritten, never
  // saved the task (item 1038).
  it('a directory captured for a wildcard glob writes only what the glob names', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'vx-mat-'))
    const dir = path.join(root, 'pkg')
    try {
      const enc = new TextEncoder()
      const have = new Map<string, Uint8Array>()
      const blob = (s: string) => {
        const b = enc.encode(s)
        const d = sha256(b)
        have.set(d.hash, b)
        return d
      }
      const lib = {
        files: [{ name: 'x.js', digest: blob('lib copy'), is_executable: false }],
        directories: [],
        symlinks: [],
      }
      const src = {
        files: [
          { name: 'app.gen.js', digest: blob('generated'), is_executable: false },
          { name: 'app.js', digest: blob('worker copy'), is_executable: false },
        ],
        directories: [{ name: 'lib', digest: sha256(encodeDirectory(lib)) }],
        symlinks: [],
      }
      const treeBytes = encodeTree(src, [lib])
      const treeDigest = sha256(treeBytes)
      have.set(treeDigest.hash, treeBytes)
      const captured = { output_directories: [{ path: 'src', tree_digest: treeDigest }] }
      await mkdir(path.join(dir, 'src'), { recursive: true })
      await writeFile(path.join(dir, 'src', 'app.js'), 'USER EDIT')
      await materialiseOutputs(stub(have), req(['src/*.gen.js'], dir), captured, () => undefined)
      expect({
        gen: await readFile(path.join(dir, 'src', 'app.gen.js'), 'utf8'),
        app: await readFile(path.join(dir, 'src', 'app.js'), 'utf8'),
        lib: await readFile(path.join(dir, 'src', 'lib', 'x.js'), 'utf8').catch(() => null),
      }).toEqual({ gen: 'generated', app: 'USER EDIT', lib: null })
      // CONTROL: a directory a literal glob names is written whole.
      await materialiseOutputs(stub(have), req(['src'], dir), captured, () => undefined)
      expect(await readFile(path.join(dir, 'src', 'app.js'), 'utf8')).toBe('worker copy')
      expect(await readFile(path.join(dir, 'src', 'lib', 'x.js'), 'utf8')).toBe('lib copy')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  // F-8: under a whole-tree capture a missing file a declared glob MATCHES
  // only warned, and save cached the short tree under the key.
  it('a whole-tree capture refuses a missing file its glob declares', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'vx-mat-'))
    try {
      const warns: string[] = []
      const got = await materialiseOutputs(stub(new Map()), req(['*.txt'], dir), result, (m) =>
        warns.push(m),
      ).then(
        () => 'resolved',
        (e: Error) => e.message,
      )
      expect([got, warns]).toEqual([
        'pkg#build declared output out.txt is missing from the CAS (deadbeef) — re-run it (e.g. --force)',
        [],
      ])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  // F-8: inline bytes were written without a check against their digest.
  it('inline contents that do not match their digest are fetched instead', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'vx-mat-'))
    try {
      const good = new TextEncoder().encode('good\n')
      const d = sha256(good)
      const inlined = {
        output_files: [{ path: 'out.txt', digest: d, contents: new TextEncoder().encode('bad\n') }],
      }
      await materialiseOutputs(
        stub(new Map([[d.hash, good]])),
        req(['out.txt'], dir),
        inlined,
        () => undefined,
      )
      expect(await readFile(path.join(dir, 'out.txt'), 'utf8')).toBe('good\n')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('CONTROL: whole-tree capture skips an undeclared file — no fetch, no write, no failure', async () => {
    // `*.js` has a wildcard FIRST segment, so it maps to '' and the worker
    // returns the entire working directory: inputs and undeclared siblings
    // ride along. A blob missing for one of THOSE is not this task's hole,
    // and refusing would break a build that is fine.
    const dir = await mkdtemp(path.join(tmpdir(), 'vx-mat-'))
    try {
      const warns: string[] = []
      await materialiseOutputs(stub(new Map()), req(['*.js'], dir), result, (m) => warns.push(m))
      expect([warns, existsSync(path.join(dir, 'out.txt'))]).toEqual([[], false])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
