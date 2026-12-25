// An output git ignores is no input overlap (2026-10-15): a key reads
// only what git lists, so a gitignored output never enters it. Solid's
// shape, a `**/*` reader beside a `**/dist/**` producer with dist ignored,
// passes `vx lock` and keys up front, the key the same before and
// after the build. Git alone says what it ignores, wherever the rule lives;
// a tracked output, or a place under the glob git does not ignore, is still
// an overlap.

import { statSync } from 'node:fs'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'bun:test'
import { GitFilesCache } from '../src/cache/index.js'
import type { Logger } from '../src/report/index.js'
import { deriveStableKeys } from '../src/orchestrator/stable-keys.js'
import { prepareRun, run } from './helpers/orchestrator.js'
import { checkIgnore, checkIgnoreSync, newFilesIgnoredSync } from '../src/util/index.js'
import { addProject, gitIn, gitInit, makeWorkspace } from './helpers/workspace.js'

const silent = new Proxy({}, { get: () => () => undefined }) as Logger

const config = `export default { tasks: {
  build: {
    exec: { command: 'mkdir -p dist && cp src/a.txt dist/a.txt' },
    inputs: { files: ['src/**'] }, outputs: { files: ['**/dist/**'] }, cache: true,
  },
  test: {
    dependsOn: ['build'],
    exec: { command: 'cat dist/a.txt' },
    inputs: { files: ['**/*'] }, outputs: { files: [] }, cache: true,
  },
} }`

/** Its deep output is asked of git, and read by a task that does not name it. */
const OLD = `export default { tasks: {
  build: {
    exec: { command: 'true' }, inputs: { files: ['src/**'] },
    outputs: { files: ['**/dist/**'] }, cache: true,
  },
  check: {
    dependsOn: ['build'], exec: { command: 'true' },
    inputs: { files: ['**/*'], tasks: [] }, outputs: { files: [] }, cache: true,
  },
} }`

/** The workspace with `app`, `ignore` written as `{ rel: lines }` from the root. */
async function fixture(ignore: Record<string, string>): Promise<{ root: string; app: string }> {
  const root = await makeWorkspace({ prefix: 'vx-ignored-out-' })
  const app = await addProject(root, 'app', { files: { 'src/a.txt': 'A1' }, config })
  for (const [rel, lines] of Object.entries(ignore)) {
    await mkdir(path.dirname(path.join(root, rel)), { recursive: true })
    await writeFile(path.join(root, rel), lines)
  }
  return { root, app }
}

/** app#test's up-front key, or null when the gate keeps it waiting. */
async function upfrontKey(root: string): Promise<string | null> {
  const prepared = await prepareRun({ cwd: root, tasks: ['test'], log: silent }, silent)
  try {
    const stable = await deriveStableKeys({
      nodes: prepared.nodes,
      cache: prepared.cache,
      workspaceRoot: prepared.workspaceRoot,
      claimedFiles: prepared.fingerprintWatch.names,
      nestedDirsByProject: prepared.nestedDirsByProject,
      gitFilesCache: prepared.gitFilesCache,
      hashCache: prepared.hashCache,
    })
    return stable.find((k) => k.node.id === 'app#test')?.hash ?? null
  } finally {
    prepared.cache.close()
  }
}

async function keyedTheSameAcrossTheBuild(root: string): Promise<void> {
  const before = await upfrontKey(root)
  expect(before).not.toBeNull()
  const built = await run({ cwd: root, tasks: ['build'], log: silent })
  expect(built.ok).toBe(true)
  expect(await upfrontKey(root)).toBe(before)
}

const refusal =
  /app#test reads "\*\*\/\*" in inputs\.files, which matches app#build's output "\*\*\/dist\/\*\*"/

// Only the outer repository was asked, whose rules say nothing of a submodule.
describe('a project in a repository of its own', () => {
  const nested = async (lines: string, tracked: readonly string[] = []) => {
    const { root, app } = await fixture({ 'packages/app/.gitignore': lines })
    gitInit(app)
    for (const f of tracked) {
      await mkdir(path.dirname(path.join(app, f)), { recursive: true })
      await writeFile(path.join(app, f), 'k')
      gitIn(app)('add', '-f', f)
    }
    return root
  }

  it('is held to its own .gitignore', async () => {
    const root = await nested('dist\n')
    try {
      expect((await run({ cwd: root, tasks: ['test'], log: silent })).ok).toBe(true)
      const again = await run({ cwd: root, tasks: ['test'], log: silent })
      expect(again.outcomes.map((o) => o.status)).toEqual(['cache-hit', 'cache-hit'])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 30_000)

  it('made or switched just before the listing did not switch since', async () => {
    const { root, app } = await fixture({})
    try {
      gitInit(root)
      gitInit(app)
      const cache = new GitFilesCache()
      await cache.noteGitMarks(root)
      const { ctimeMs } = statSync(path.join(app, '.git', 'HEAD'))
      expect(cache.switchedSince(ctimeMs + 35, app)).toBe(false)
      expect(cache.switchedSince(ctimeMs + 5, app)).toBe(true)
      expect(cache.switchedSince(ctimeMs - 5, app)).toBe(true)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  // A worktree whose repository is gone, or a submodule copied without its git folder.
  it('one git cannot read leaves the others as they are', async () => {
    const { root } = await fixture({ '.gitignore': 'dist\n' })
    try {
      const old = await addProject(root, 'old', { config: OLD })
      await writeFile(path.join(old, '.git'), 'gitdir: /nowhere\n')
      expect((await run({ cwd: root, tasks: ['app#test'], log: silent })).ok).toBe(true)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 30_000)

  it.each([
    ['nothing ignored', '', []],
    ['a file it tracks in an ignored folder', 'dist\n', ['lib/dist/keep.txt']],
  ])(
    'CONTROL: %s is still an overlap',
    async (_, lines, tracked) => {
      const root = await nested(lines, tracked)
      try {
        await expect(run({ cwd: root, tasks: ['test'], log: silent })).rejects.toThrow(refusal)
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    30_000,
  )
})

it('an unread output git refuses to answer for leaves the others keyed up front', async () => {
  const { root, app } = await fixture({ '.gitignore': 'dist\n' })
  await mkdir(path.join(root, 'real'), { recursive: true })
  await addProject(root, 'b', {
    files: { 'src/a.txt': 'B' },
    config: `export default { tasks: { gen: {
      exec: { command: 'true' }, inputs: { files: ['src/**'] },
      outputs: { files: ['lnk/dist/**'] }, cache: false,
    } } }`,
  })
  await symlink(path.join(root, 'real'), path.join(root, 'packages/b/lnk'))
  await writeFile(
    path.join(app, 'vx.config.mjs'),
    config.replace("dependsOn: ['build']", "dependsOn: ['build', 'b#gen']"),
  )
  // git: "'packages/b/lnk/dist/…' is beyond a symbolic link".
  expect(await upfrontKey(root)).not.toBeNull()
  await rm(root, { recursive: true, force: true })
})

describe('an output git ignores is no overlap', () => {
  for (const [where, ignore] of [
    ['the workspace root’s .gitignore', { '.gitignore': 'dist/\n' }],
    ['a .gitignore between the root and the project', { 'packages/.gitignore': 'dist\n' }],
    ['the project’s own .gitignore', { 'packages/app/.gitignore': 'dist/\n' }],
    ['.git/info/exclude', { '.git/info/exclude': 'dist/\n' }],
  ] as const) {
    it(`passes the rule and keys up front, unchanged by the build: ${where}`, async () => {
      const { root } = await fixture(ignore)
      try {
        await keyedTheSameAcrossTheBuild(root)
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    }, 30_000)
  }

  // Next.js's shape: the `!` read as an output of its own, so every `**/*`
  // task beside the build waited for it, on a warm run too.
  it.each([
    ["'!dist/cache/**'", ''],
    ["'!**/*.map'", 'coverage/**'],
  ])(
    'keys up front, unchanged by the build, where its outputs say %s',
    async (back, own) => {
      const { root, app } = await fixture({ '.gitignore': 'dist/\ncoverage/\n' })
      try {
        await writeFile(
          path.join(app, 'vx.config.mjs'),
          config
            .replace("['**/dist/**']", `['dist/**', ${back}]`)
            .replace(
              'outputs: { files: [] }',
              `outputs: { files: [${own === '' ? '' : `'${own}'`}] }`,
            ),
        )
        await keyedTheSameAcrossTheBuild(root)
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    30_000,
  )

  it('CONTROL: with nothing ignored the rule refuses the reader', async () => {
    const { root } = await fixture({})
    try {
      await expect(upfrontKey(root)).rejects.toThrow(refusal)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 30_000)

  it('CONTROL: a rule only one nested directory holds leaves the rest of **/dist/** read', async () => {
    // `sub/.gitignore` ignores sub/dist; a `dist` anywhere else is listed.
    const { root } = await fixture({ 'packages/app/sub/.gitignore': 'dist/\n' })
    try {
      await expect(upfrontKey(root)).rejects.toThrow(refusal)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 30_000)

  it('CONTROL: a tracked file under an ignored output is still an overlap', async () => {
    const { root, app } = await fixture({ '.gitignore': 'dist/\n' })
    try {
      await mkdir(path.join(app, 'dist'), { recursive: true })
      await writeFile(path.join(app, 'dist/kept.txt'), 'k')
      gitIn(root)('add', '-f', 'packages/app/dist/kept.txt')
      await expect(upfrontKey(root)).rejects.toThrow(refusal)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 30_000)

  it('CONTROL: a tracked file deeper under the glob is still an overlap', async () => {
    const { root, app } = await fixture({ '.gitignore': 'dist/\n' })
    try {
      await mkdir(path.join(app, 'deep/er/dist'), { recursive: true })
      await writeFile(path.join(app, 'deep/er/dist/kept.txt'), 'k')
      gitIn(root)('add', '-f', 'packages/app/deep/er/dist/kept.txt')
      await expect(upfrontKey(root)).rejects.toThrow(refusal)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 30_000)

  it('CONTROL: a directory a ! line takes back from the rule is still an overlap', async () => {
    const { root, app } = await fixture({ '.gitignore': 'dist/\n!packages/app/deep/dist/\n' })
    try {
      await mkdir(path.join(app, 'deep/dist'), { recursive: true })
      await writeFile(path.join(app, 'deep/dist/x.txt'), 'x')
      await expect(upfrontKey(root)).rejects.toThrow(refusal)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 30_000)
})

// A reader whose glob starts inside an ignored output keys its bytes, so its
// key waits for the producer. Read per brace alternative, as `vx lock`
// reads it: `{dist,src}/**` was keyed up front, before the build rewrote dist.
// A sandboxed producer, whose writes are its outputs alone, is the one the
// gate narrows to them.
describe('a glob naming an ignored output keeps its key waiting, per brace alternative', () => {
  const braced = (outputs: string, inputs: string): string => `export default { tasks: {
  build: {
    exec: { command: 'mkdir -p dist && cp src/a.txt dist/a.txt', sandbox: {} },
    inputs: { files: ['src/**'] }, outputs: { files: [${outputs}] }, cache: true,
  },
  test: {
    dependsOn: ['build'],
    exec: { command: 'cat dist/a.txt' },
    inputs: { files: [${inputs}], tasks: [] }, outputs: { files: [] }, cache: true,
  },
} }`
  for (const [outputs, inputs, waits] of [
    ["'dist/**'", "'dist/**'", true],
    // CONTROL: a sandboxed producer writes only its outputs; src/** keys up front.
    ["'dist/**'", "'src/**'", false],
    ["'dist/**'", "'{dist,src}/**'", true],
    ["'dist/**'", "'{./dist/a.txt,src/a.txt}'", true],
    ["'{dist,types}/**'", "'dist/**'", true],
    ["'{dist,types}/**'", "'{src,types}/**'", true],
    // Each output alternative is its own: `{dist,zz}/**` reached every glob.
    ["'{dist,zz}/**'", "'src/**'", false],
  ] as const) {
    it(`${inputs} over ${outputs}${waits ? '' : ' keys up front'}`, async () => {
      const root = await makeWorkspace({ prefix: 'vx-ignored-brace-' })
      try {
        await addProject(root, 'app', {
          files: { 'src/a.txt': 'A1', '.gitignore': 'dist/\ntypes/\n' },
          config: braced(outputs, inputs),
        })
        expect((await upfrontKey(root)) === null).toBe(waits)
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    }, 30_000)
  }
})

// A root output glob with no literal directory (`*.tgz`, `**/*.tsbuildinfo`)
// had no path to ask git of, so `vx lock` refused a `**` reader beside it
// even with the glob itself in .gitignore. Git now names the rule that
// ignores a probe; only the glob's own name pattern speaks for every name.
describe('a root output glob with no literal directory', () => {
  const rootConfig = (out: string): string => `export default { tasks: {
  pack: {
    exec: { command: '${out.startsWith('**') ? 'mkdir -p d && touch a.tgz d/b.tgz' : 'touch a.tgz'}' },
    inputs: { files: ['src/**'] }, outputs: { files: [${JSON.stringify(out)}] }, cache: true,
  },
  test: {
    dependsOn: ['pack'],
    exec: { command: 'true' },
    inputs: { files: ['**'] }, outputs: { files: [] }, cache: true,
  },
} }`
  const rootKey = async (root: string): Promise<string | null> => {
    const prepared = await prepareRun({ cwd: root, tasks: ['test'], log: silent }, silent)
    try {
      const stable = await deriveStableKeys({
        nodes: prepared.nodes,
        cache: prepared.cache,
        workspaceRoot: prepared.workspaceRoot,
        claimedFiles: prepared.fingerprintWatch.names,
        nestedDirsByProject: prepared.nestedDirsByProject,
        gitFilesCache: prepared.gitFilesCache,
        hashCache: prepared.hashCache,
      })
      return stable.find((k) => k.node.id === 'fixture-root#test')?.hash ?? null
    } finally {
      prepared.cache.close()
    }
  }
  const at = async (
    out: string,
    ignore: string,
    files: Record<string, string> = {},
  ): Promise<string> => {
    const root = await makeWorkspace({ prefix: 'vx-ignored-rootglob-' })
    await writeFile(path.join(root, 'vx.config.mjs'), rootConfig(out))
    await writeFile(path.join(root, '.gitignore'), ignore)
    for (const [rel, text] of Object.entries({ 'src/a.txt': 'A', ...files })) {
      await mkdir(path.dirname(path.join(root, rel)), { recursive: true })
      await writeFile(path.join(root, rel), text)
    }
    return root
  }
  const refused = (out: string): RegExp =>
    new RegExp(
      `fixture-root#test reads "\\*\\*" in inputs\\.files, which matches fixture-root#pack's output "${out.replaceAll('*', '\\*')}"`,
    )

  for (const [out, ignore] of [
    ['*.tgz', '*.tgz\n'],
    ['*.tgz', '/*.tgz\n'],
    ['**/*.tgz', '*.tgz\n'],
    ['**/*.tgz', '**/*.tgz\n'],
    // Each brace alternative as an entry of its own.
    ['{*.tgz,*.zip}', '*.tgz\n*.zip\n'],
  ] as const) {
    it(`${out} with ${JSON.stringify(ignore.trim())} ignored keys up front, unchanged by the build`, async () => {
      const root = await at(out, ignore)
      try {
        const before = await rootKey(root)
        expect(before).not.toBeNull()
        expect((await run({ cwd: root, tasks: ['pack'], log: silent })).ok).toBe(true)
        expect(await rootKey(root)).toBe(before)
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    }, 30_000)
  }

  for (const [why, out, ignore, files] of [
    ['nothing ignored', '*.tgz', '', {}],
    ['a rule for some names only', '*.tgz', 'pkg-*.tgz\n__vx*\n', {}],
    ['a one-character rule', '*.tgz', '?.tgz\n__vx_probe__.tgz\n', {}],
    ['a root-only rule beside a deep glob', '**/*.tgz', '/*.tgz\n', {}],
    ['a file a ! line takes back', '*.tgz', '*.tgz\n!keep.tgz\n', { 'keep.tgz': 'k' }],
    ['a brace one alternative of which is not ignored', '{*.tgz,*.zip}', '*.tgz\n', {}],
  ] as const) {
    it(`CONTROL: ${why} is still an overlap`, async () => {
      const root = await at(out, ignore, files)
      try {
        await expect(rootKey(root)).rejects.toThrow(refused(out))
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    }, 30_000)
  }
})

// `check-ignore` reads each path as a pathspec: `:top/dist/` was asked as
// `top/dist/`, so a rule for `top/` answered for a project dir `:top`.
describe('a path that reads as pathspec magic', () => {
  it('is asked of git as the path it is, sync and async', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'vx-ignored-magic-'))
    try {
      gitInit(root)
      await writeFile(path.join(root, '.gitignore'), '/top/\n/:x/dist/\n')
      const asked = [':top/dist/', ':x/dist/', 'top/dist/']
      const want = new Set([':x/dist/', 'top/dist/'])
      expect(checkIgnoreSync(root, asked)).toEqual(want)
      expect(await checkIgnore(root, asked)).toEqual(want)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

// A sandbox fix line grants a write its directory when git ignores what a
// task writes there: a tool cache ignored only by its own `.gitignore`
// (`*`) was taken for listed, and the fix named a per-run temp file.
describe('a new file git ignores', () => {
  it('counts a directory ignored by its own .gitignore', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'vx-ignored-new-'))
    try {
      gitInit(root)
      await mkdir(path.join(root, 'cache'))
      await writeFile(path.join(root, '.gitignore'), 'dist\n')
      await writeFile(path.join(root, 'cache', '.gitignore'), '*\n')
      expect(newFilesIgnoredSync(root, 'dist')).toBe(true)
      expect(newFilesIgnoredSync(root, 'cache')).toBe(true)
      expect(newFilesIgnoredSync(root, 'src')).toBe(false)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

// A project folder spelled with glob characters is escaped once rebased to the
// root (`\{x\}/dist`), and an escaped part counted as a wildcard: git was never
// asked, so an ignored output of a `{x}` project refused a reader that a plain
// folder's passed.
describe('an ignored output in a project folder named with glob characters', () => {
  for (const dir of ['plain', '{x}', '!bang', '[x]']) {
    it(`is no overlap in ${dir}`, async () => {
      const root = await makeWorkspace({ prefix: 'vx-ignored-odd-dir-' })
      try {
        const odd = await addProject(root, dir, {
          config: `export default { name: 'odd', tasks: { b: { exec: { command: 'mkdir -p dist' }, inputs: { files: ['src'] }, outputs: { files: ['dist'] }, cache: true } } }`,
          files: { src: 's' },
        })
        await addProject(root, 'r', {
          config: `export default { tasks: { b: { dependsOn: ['odd#b'], exec: { command: 'true' }, inputs: { files: ['s'], workspaceFiles: ['**/src'] }, outputs: { files: [] }, cache: true } } }`,
          files: { s: 's' },
        })
        // The manifest's name, not the folder's, names the project.
        await writeFile(path.join(odd, 'package.json'), '{"name":"odd","version":"0.0.0"}')
        await writeFile(path.join(root, '.gitignore'), '.vx/cache/\ndist\n')
        gitIn(root)('add', '-A')
        gitIn(root)('commit', '-q', '-m', 'init')
        const prepared = await prepareRun({ cwd: root, tasks: ['r#b'], log: silent }, silent)
        prepared.cache.close()
        expect(prepared.nodes.has('r#b')).toBe(true)
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    }, 30_000)
  }
})

// `*.json` starts at no folder, which read as "anywhere": a chain of packages
// naming the root's files so was keyed late, and each hit fetched after the last.
// git lists nothing in `src/gen`, so a key naming the folder reads it from
// disk: taken before `gen` wrote there, it never described what the task read,
// and each fresh clone built the task again.
for (const [what, app, reader] of [
  ['files', "build: { dependsOn: ['gen'], inputs: { files: ['src/in', 'src/gen/**'] }, EXEC }", ''],
  [
    'workspaceFiles',
    '',
    "build: { dependsOn: ['app#gen'], inputs: { files: [], workspaceFiles: ['packages/app/src/gen/**'] }, EXEC }",
  ],
  [
    'a task with no command between them',
    '',
    "mid: { dependsOn: ['app#gen'], inputs: { files: [], workspaceFiles: ['packages/app/src/gen/**'] } }, build: { dependsOn: ['mid'], inputs: { files: [] }, EXEC }",
  ],
] as const)
  it(`a key waits for the file git ignores by name that alone fills a folder it reads (${what})`, async () => {
    const root = await makeWorkspace({ prefix: 'vx-ignored-out-' })
    const of = (tasks: string): string =>
      `export default { tasks: { ${tasks.replace('EXEC', "exec: { command: 'true' }, outputs: { files: [] }, cache: true")} } }`
    const dir = await addProject(root, 'app', {
      files: { s: '1', 'src/in': 'i' },
      config: of(
        `gen: { exec: { command: 'mkdir -p src/gen && cat s > src/gen/o.gen.js' }, inputs: { files: ['s'] }, outputs: { files: ['src/gen/o.gen.js'] }, cache: true }, ${app}`,
      ),
    })
    if (reader !== '') await addProject(root, 'reader', { config: of(reader) })
    await writeFile(path.join(root, '.gitignore'), '*.gen.js\n')
    const said: string[] = []
    const log: Logger = {
      ...silent,
      status: (l) => said.push(l),
      taskStdout() {},
      taskStderr() {},
      taskComplete() {},
    }
    const statuses = async (): Promise<Record<string, string>> => {
      const { outcomes } = await run({ cwd: root, tasks: ['build'], log })
      return Object.fromEntries([...outcomes.values()].map((o) => [o.node.taskName, o.status]))
    }
    // Remembered as keyed up front, while git listed a file beside it.
    await mkdir(path.join(dir, 'src/gen'))
    await writeFile(path.join(dir, 'src/gen/keep.ts'), 'k')
    await statuses()
    await statuses()
    await rm(path.join(dir, 'src/gen'), { recursive: true })
    expect((await statuses()).build).toBe('success')
    // As a fresh clone, then with the generator's source edited.
    await rm(path.join(dir, 'src/gen'), { recursive: true })
    expect((await statuses()).build).toBe('cache-hit')
    await writeFile(path.join(dir, 's'), '2')
    expect((await statuses()).build).toBe('success')
    expect(await statuses()).toMatchObject({ gen: 'cache-hit', build: 'cache-hit' })
    expect(said.join('')).not.toContain('not saved')
  }, 60_000)

// A rule `dist/` ignores folders alone, and git cannot know that a `dist` not
// there is one: `vx lock` passed on the laptop and was refused on CI.
it('an output named outright is ignored by a folder rule before it is built, as after', async () => {
  const { root, app } = await fixture({ '.gitignore': 'dist/\nout/\nlinked/\n' })
  const outputs = async (list: string): Promise<void> =>
    writeFile(path.join(app, 'vx.config.mjs'), config.replace("['**/dist/**']", list))
  await outputs("['dist']")
  const locks = async (): Promise<string> =>
    prepareRun({ cwd: root, tasks: ['test'], log: silent }, silent).then(
      (p) => (p.cache.close(), 'accepted'),
      String,
    )
  expect(await locks()).toBe('accepted')
  await mkdir(path.join(app, 'dist'))
  expect(await locks()).toBe('accepted')
  // A file or a link there is no folder. Past a link git answers nothing at
  // all, so asked as a folder `linked` undid `dist` too.
  await mkdir(path.join(app, 'src', 'real'))
  await symlink('src/real', path.join(app, 'linked'))
  await writeFile(path.join(app, 'out'), 'a file')
  for (const name of ['linked', 'out']) {
    await outputs(`['dist', '${name}']`)
    const said = await locks()
    expect(said).toContain(`output "${name}"`)
    expect(said).not.toContain('output "dist"')
  }
  // Below a file there is nothing yet: `out` may become a folder.
  await outputs("['dist', 'out/x']")
  expect(await locks()).toBe('accepted')
}, 60_000)

for (const rules of ['packages/app/dist/*\n!packages/app/dist/keep.js\n', 'packages/app/dist/*/\n'])
  it(`a rule for what lies in a folder may leave a file of the output that names it: ${rules}`, async () => {
    const { root, app } = await fixture({ '.gitignore': rules })
    await writeFile(path.join(app, 'vx.config.mjs'), config.replace("['**/dist/**']", "['dist']"))
    for (const built of [false, true]) {
      if (built) await mkdir(path.join(app, 'dist'))
      await expect(prepareRun({ cwd: root, tasks: ['test'], log: silent }, silent)).rejects.toThrow(
        'app#test reads',
      )
    }
  }, 60_000)

it("another reader's own path does not make a file output a folder", async () => {
  const { root, app } = await fixture({ '.gitignore': 'out/\n' })
  await writeFile(
    path.join(app, 'vx.config.mjs'),
    config
      .replace("['**/dist/**']", "['out']")
      .replace(
        'test: {',
        `other: { dependsOn: ['build'], exec: { command: 'true' }, inputs: { tasks: [], files: ['out'] }, outputs: { files: [] }, cache: true }, test: {`,
      ),
  )
  await writeFile(path.join(app, 'out'), 'a file')
  await expect(prepareRun({ cwd: root, tasks: ['test'], log: silent }, silent)).rejects.toThrow(
    'app#test reads',
  )
}, 60_000)

it('a wildcard for root files keys up front beside an ignored dist', async () => {
  const reader = config.replace(
    "inputs: { files: ['**/*'] }",
    "inputs: { files: ['src/**'], workspaceFiles: ['*.json'] }",
  )
  const { root, app } = await fixture({ '.gitignore': 'dist\n' })
  await writeFile(path.join(app, 'vx.config.mjs'), reader)
  await keyedTheSameAcrossTheBuild(root)
})

it('a wildcard for root files keys up front beside a dist that git lists', async () => {
  for (const [out, wild] of [
    ["files: ['dist/**']", '*.json'],
    ["files: [], workspaceFiles: ['dist/app/**']", '*.json'],
    ["files: [], workspaceFiles: ['made/x.json']", '*.json'],
  ] as const) {
    const { root, app } = await fixture({})
    await writeFile(
      path.join(app, 'vx.config.mjs'),
      `export default { tasks: {
  build: {
    exec: { command: 'mkdir -p dist ../../dist/app ../../made; cp src/a.txt dist/a.txt; cp src/a.txt ../../dist/app/a.txt; cp src/a.txt ../../made/x.json' },
    inputs: { files: ['src/**'] }, outputs: { ${out} }, cache: true,
  },
  test: {
    dependsOn: ['build'],
    exec: { command: 'true' },
    inputs: { files: ['src/**'], workspaceFiles: ['${wild}'] }, outputs: { files: [] }, cache: true,
  },
} }`,
    )
    await keyedTheSameAcrossTheBuild(root)
  }
})

// Its folder holds every package's folder of one root `dist`, which read as
// "a task reads them all".
it('a task of the root package keeps no key waiting for a root dist it does not name', async () => {
  const upfront = async (reads: string): Promise<string | null> => {
    const { root, app } = await fixture({})
    await writeFile(
      path.join(root, 'vx.config.mjs'),
      `export default { tasks: { test: { exec: { command: 'true' }, inputs: { files: ['${reads}'] }, outputs: { files: [] }, cache: true } } }`,
    )
    await writeFile(
      path.join(app, 'vx.config.mjs'),
      `export default { tasks: {
  build: { exec: { command: 'true' }, inputs: { files: ['src/**'] }, outputs: { files: [], workspaceFiles: ['dist/app/**'] }, cache: true },
  test: { dependsOn: ['build'], exec: { command: 'true' }, inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true },
} }`,
    )
    return upfrontKey(root)
  }
  expect(await upfront('scripts/**')).not.toBeNull()
  expect(await upfront('dist/index.html')).not.toBeNull()
})

// Any key that leaves a dependency out made every root output count as read:
// packages building into one root `dist` were fetched layer by layer.
it('a key that only fetches waits for a root output where its task names one', async () => {
  const root = await makeWorkspace({ prefix: 'vx-root-out-' })
  try {
    for (const [name, before] of [
      ['a', ''],
      ['b', 'a'],
      ['c', 'b'],
    ] as const)
      await addProject(root, name, {
        config: `export default { tasks: {
          build: {
            dependsOn: ${JSON.stringify(before === '' ? [] : [`${before}#build`])},
            exec: { command: 'mkdir -p ../../out/${name} && cp src/a.txt ../../out/${name}/' },
            inputs: { files: ['src/**'] }, cache: true,
            outputs: { files: [], workspaceFiles: ['out/${name}/**'] },
          },
          test: {
            dependsOn: ['build'], exec: { command: 'cat ../../out/${name}/a.txt' }, cache: true,
            inputs: { files: ['src/**'], workspaceFiles: ['out/${name}/**'], tasks: [] },
            outputs: { files: [] },
          },
        } }`,
        files: { 'src/a.txt': name },
      })
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n')
    gitInit(root)
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'init')
    const prepared = await prepareRun({ cwd: root, tasks: ['build', 'test'], log: silent }, silent)
    const keyed = async (fetchOnly: boolean): Promise<string[]> =>
      (
        await deriveStableKeys({
          ...prepared,
          claimedFiles: prepared.fingerprintWatch.names,
          fetchOnly,
        })
      )
        .map((k) => k.node.id)
        .sort()
    try {
      expect(await keyed(true)).toEqual(['a#build', 'b#build', 'c#build'])
      expect(await keyed(false)).toEqual(['a#build'])
    } finally {
      prepared.cache.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}, 30_000)
