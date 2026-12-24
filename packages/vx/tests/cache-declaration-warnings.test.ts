// A cache block whose globs match NOTHING is the quiet stale hit: an input
// set that resolves to no files keeps the key still while the source moves,
// said once, on the miss, on the run's status line. An output set that
// resolves to no files fails the task, said in its output.

import { existsSync, realpathSync } from 'node:fs'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { lock, run } from './helpers/orchestrator.js'
import { run as runLocked } from '../src/orchestrator/index.js'
import { localWorkspaceSource } from './helpers/local-workspace.js'

let root: string

async function gitInit(dir: string): Promise<void> {
  await Bun.spawn(['git', 'init', '-q'], { cwd: dir }).exited
}

function logger(lines: string[]) {
  return {
    runStart: () => undefined,
    taskStart: () => undefined,
    taskStdout: () => undefined,
    taskStderr: () => undefined,
    taskComplete: () => undefined,
    runStatus: () => undefined,
    runEnd: () => undefined,
    status: (line: string) => {
      lines.push(line)
    },
  }
}

/** `relock: false` runs on the lock as it stands, as a run does. */
async function runTask(task: string, relock = true): Promise<string[]> {
  const lines: string[] = []
  const summary = await (relock ? run : runLocked)({
    cwd: root,
    tasks: [task],
    projects: ['app'],
    log: {
      ...logger(lines),
      taskStderr: (_node: unknown, line: string) => {
        lines.push(line.trim())
      },
    },
    handleSignals: false,
  })
  // A literal output that matched nothing fails the task; a wildcard does not
  // (missing-outputs.test.ts).
  const failed = lines.some((l) => l.includes('so the task fails'))
  expect(summary.ok).toBe(!failed)
  return lines.filter((l) => l.includes('matched no files'))
}

describe('cache declarations that match nothing', () => {
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'vx-decl-warn-'))
    await writeFile(path.join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n')
    await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'r', private: true }))
    await Bun.write(path.join(root, '.vx/workspace.mjs'), localWorkspaceSource())
    const app = path.join(root, 'packages', 'app')
    await mkdir(path.join(app, 'src'), { recursive: true })
    await writeFile(path.join(app, 'package.json'), JSON.stringify({ name: 'app' }))
    await writeFile(path.join(app, 'src', 'index.js'), 'export {}\n')
    await writeFile(
      path.join(app, 'vx.config.mjs'),
      `export default { tasks: {
        // Both globs against directories that do not exist.
        lost: { exec: { command: 'true' },
          inputs: { files: ['lib/**'] }, outputs: { files: ['build/**'] }, cache: true },
        // A lockfile plugin appends the literal package.json to every task's
        // inputs: it matched, and hid that the source glob matched nothing.
        typo: { exec: { command: 'true' },
          inputs: { files: ['scr/**', 'package.json'] }, outputs: { files: [] }, cache: true },
        // The control: matching inputs, matching outputs.
        found: { exec: { command: 'mkdir -p dist && echo x > dist/a.js' },
          inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true },
        // Only empty directories: the artifact holds them and a hit makes them.
        dirsonly: { exec: { command: 'mkdir -p gen/a/b' },
          inputs: { files: ['src/**'] }, outputs: { files: ['gen/**'] }, cache: true },
        // Uncached: its inputs still decide --affected, watch and vx why.
        uncachedlost: { exec: { command: 'true' }, inputs: { files: ['lib/**'] } },
        // No command: its key is its inputs, so nothing matched is a key that never moves.
        nocmdlost: { inputs: { files: ['lib/**'] } },
        nocmdfound: { inputs: { files: ['src/**'], workspaceFiles: ['packages/app/src/*.js'] } },
        behind: { dependsOn: ['nocmdlost', 'nocmdfound'], exec: { command: 'true' },
          inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true },
        built: { exec: { command: 'mkdir -p built && echo x > built/a' },
          inputs: { files: ['src/**'] }, outputs: { files: ['built/**'] }, cache: true },
        nocmdbuilt: { dependsOn: ['built'], inputs: { files: ['built/**'] } },
        afterbuilt: { dependsOn: ['nocmdbuilt'], exec: { command: 'true' },
          inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true },
        // A deliberate cached no-op: empty outputs say nothing.
        noop: { exec: { command: 'true' },
          inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true },
        // Root-anchored outputs that match nothing: every fixture above
        // declares only \`files\`.
        wslost: { exec: { command: 'true' },
          inputs: { files: ['src/**'] },
          outputs: { files: [], workspaceFiles: ['nowhere/**'] },
          cache: true },
        // Its only input is a link to a directory: the glob reads through it.
        linked: { exec: { command: 'true' },
          inputs: { files: ['vendor/**'] }, outputs: { files: [] }, cache: true },
        // turbo()/nx() add the literal tsconfig.tsbuildinfo to an incremental
        // tsc task: it always matched, and hid that \`tsc --outDir out\` left
        // the wildcard glob empty, so a hit restored only the literal file.
        partial: { exec: { command: 'echo x > partial.info' },
          inputs: { files: ['src/**'] }, outputs: { files: ['emit/**', 'partial.info'] }, cache: true },
        wspartial: { exec: { command: 'echo x > stamp.info' },
          inputs: { files: ['src/**'] },
          outputs: { files: ['stamp.info'], workspaceFiles: ['wsgone/**'] }, cache: true },
        partialok: { exec: { command: 'mkdir -p made && echo x > made/a.js && echo x > made.info' },
          inputs: { files: ['src/**'] }, outputs: { files: ['made/**', 'made.info'] }, cache: true },
        // A leading ./ is accepted and dropped (schema.md).
        dotslash: { exec: { command: 'mkdir -p dot && echo x > dot/a.js' },
          inputs: { files: ['./src/**'] }, outputs: { files: ['./dot/**'] }, cache: true },
        braces: { exec: { command: 'mkdir -p br/a br/b && echo x > br/a/x.js && echo y > br/b/y.js' },
          inputs: { files: ['{src,lib}'] }, outputs: { files: ['br/{a,b}'] }, cache: true },
        wsfound: { exec: { command: 'mkdir -p ../../shared && echo x > ../../shared/a.js' },
          inputs: { files: ['src/**'] },
          outputs: { files: ['out/**'], workspaceFiles: ['shared/**'] },
          cache: true },
      } }\n`,
    )
    await gitInit(root)
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('the footer counts the warnings on its warn row, and says them no second time', async () => {
    const lines: string[] = []
    await run({
      cwd: root,
      tasks: ['lost'],
      projects: ['app'],
      log: logger(lines),
      handleSignals: false,
    })
    const all = lines.flatMap((l) => l.split('\n'))
    // The input glob's warning and the missing output's, which is a warning
    // too, beside every other vx warning rather than in the task's output.
    expect(all.find((l) => l.startsWith('  warn'))).toBe('  warn      2 warnings above')
    expect(all.filter((l) => l.includes('matched no files')).map((l) => l.slice(0, 31))).toEqual([
      '[vx] app#lost: inputs matched n',
      '[vx] app#lost: outputs matched ',
    ])
  })

  it('an input glob and an output glob that match nothing are each named once', async () => {
    const first = await runTask('lost')
    expect(first).toEqual([
      "[vx] app#lost: inputs matched no files (lib/**) — the key will not change when this project's source does",
      '[vx] app#lost: outputs matched no files (build/**) — the command exited 0 but never wrote it, so the task fails and nothing is cached: write it, or fix the pattern — it wrote none of its outputs: one written only sometimes (test coverage, written only with coverage on) cannot be declared, so drop it from outputs or run the command so it writes it',
    ])
    // Nothing was saved, so the next run runs and fails again.
    expect(await runTask('lost')).toEqual(first)
  })

  // Inputs are a task's own, cached or not (M, 2026-12-05): an uncached
  // task's glob that matched nothing was never named, though no edit then
  // made it affected. Said once per key, as a cached task's once per miss.
  it('an uncached task names its input glob that matches nothing, once per key', async () => {
    expect(await runTask('uncachedlost')).toEqual([
      "[vx] app#uncachedlost: inputs matched no files (lib/**) — the key will not change when this project's source does",
    ])
    expect(await runTask('uncachedlost')).toEqual([])
  })

  // The warning said a hit restores nothing, yet the hit made the directories.
  it('outputs that matched only empty directories are not named', async () => {
    expect(await runTask('dirsonly')).toEqual([])
    await rm(path.join(root, 'packages/app/gen'), { recursive: true })
    expect(await runTask('dirsonly')).toEqual([])
    expect(existsSync(path.join(root, 'packages/app/gen/a/b'))).toBe(true)
  })

  it('a task without a command names its input glob that matches nothing, once per key', async () => {
    expect(await runTask('behind')).toEqual([
      "[vx] app#nocmdlost: inputs matched no files (lib/**) — the key will not change when this project's source does",
    ])
    expect(await runTask('behind')).toEqual([])
  })

  // Its first key is taken before a hit puts the dependency's files back.
  it('a task without a command does not name files its dependency restores', async () => {
    expect(await runTask('afterbuilt')).toEqual([])
    await rm(path.join(root, 'packages/app/built'), { recursive: true })
    expect(await runTask('afterbuilt')).toEqual([])
    expect(existsSync(path.join(root, 'packages/app/built/a'))).toBe(true)
  })

  // `vendor -> ../../lib` was listed by the link's name, which `vendor/**`
  // does not match: the warning said the key would not move, yet it did.
  it('a glob that reaches its files only through a linked directory is not named', async () => {
    await mkdir(path.join(root, 'lib'))
    await writeFile(path.join(root, 'lib', 'x.js'), 'x\n')
    await symlink('../../lib', path.join(root, 'packages', 'app', 'vendor'))
    expect(await runTask('linked')).toEqual([])
  })

  // The save matched `./dot/**` against `dot/a.js` as written and said a hit
  // restores nothing, while it restored the file.
  it('a glob spelled with a leading ./ that matched is not named', async () => {
    expect(await runTask('dotslash')).toEqual([])
  })

  // `br/{a,b}` names two folders and `{src,lib}` two more: the save took
  // both trees and the key folded `src/`, yet the warnings said they
  // matched nothing (a hit restores only the literal files: none).
  it('a brace glob naming folders whose trees were taken is not named', async () => {
    expect(await runTask('braces')).toEqual([])
  })

  it('a wildcard glob that matches nothing is named though a literal input matched', async () => {
    expect(await runTask('typo')).toEqual([
      "[vx] app#typo: inputs matched no files (scr/**) — the key will not change when this project's source does",
    ])
  })

  it('a wildcard output glob that matches nothing is named though a literal output matched', async () => {
    expect(await runTask('partial')).toEqual([
      '[vx] app#partial: outputs matched no files (emit/**) — a later hit restores only the literal files (partial.info)',
    ])
    expect(await runTask('partial')).toEqual([])
    expect((await runTask('wspartial')).filter((l) => l.includes('outputs'))).toEqual([
      '[vx] app#wspartial: outputs matched no files (wsgone/**) — a later hit restores only the literal files (stamp.info)',
    ])
    expect(await runTask('partialok')).toEqual([])
  })

  // A literal output read through a linked parent is nx#37661 (2026-11).
  it.each(['dist/**', 'dist/creds.txt', 'dist/', 'dist'])(
    'an output directory linked out of the project refuses the task by name (M-61, X-88): %s',
    async (output) => {
      // Every file under a `dist` that links out is outside the project. The
      // save once dropped them and stored an empty entry under a warning; the
      // task is refused instead, and nothing is saved. Canonical root: the
      // refusal names real paths.
      root = realpathSync(root)
      const outside = await mkdtemp(path.join(os.tmpdir(), 'vx-decl-out-'))
      try {
        await writeFile(path.join(outside, 'creds.txt'), 'not yours\n')
        await writeFile(
          path.join(root, 'packages', 'app', 'vx.config.mjs'),
          `export default { tasks: { linked: { exec: { command: 'ln -sfn ${outside} dist' },
          inputs: { files: ['src/**'] }, outputs: { files: [${JSON.stringify(output)}] }, cache: true } } }\n`,
        )
        const lines: string[] = []
        const summary = await run({
          cwd: root,
          tasks: ['linked'],
          projects: ['app'],
          log: {
            ...logger(lines),
            taskStderr: (_node: unknown, line: string) => {
              lines.push(line.trimEnd())
            },
          },
          handleSignals: false,
        })
        expect(summary.ok).toBe(false)
        const app = path.join(root, 'packages', 'app')
        expect(lines.filter((l) => l.includes('symbolic link'))).toEqual([
          `[vx] app#linked: ${path.join(app, 'dist')} is a symbolic link to ${realpathSync(outside)}, outside ${app} — vx never cleans, saves or restores declared outputs through a link that leaves the project. Remove the link and re-run, or stop declaring outputs under it.`,
        ])
      } finally {
        await rm(outside, { recursive: true, force: true })
      }
    },
  )

  it('and a workspaceFiles directory linked out of the workspace (M-65)', async () => {
    // The root-anchored side dropped every file under a linked-out
    // directory and saved an empty entry under a warning, while the project
    // side refused the task: it is refused the same way now.
    root = realpathSync(root)
    const outside = await mkdtemp(path.join(os.tmpdir(), 'vx-decl-wsout-'))
    try {
      await writeFile(path.join(outside, 'creds.txt'), 'not yours\n')
      await writeFile(
        path.join(root, 'packages', 'app', 'vx.config.mjs'),
        `export default { tasks: { linked: { exec: { command: 'ln -sfn ${outside} ../../shared' },
          inputs: { files: ['src/**'] }, outputs: { files: [], workspaceFiles: ['shared/**'] }, cache: true } } }\n`,
      )
      const lines: string[] = []
      const summary = await run({
        cwd: root,
        tasks: ['linked'],
        projects: ['app'],
        log: {
          ...logger(lines),
          taskStderr: (_node: unknown, line: string) => {
            lines.push(line.trimEnd())
          },
        },
        handleSignals: false,
      })
      expect(summary.ok).toBe(false)
      expect(lines.filter((l) => l.includes('symbolic link') || l.includes('matched no'))).toEqual([
        `[vx] app#linked: ${path.join(root, 'shared')} is a symbolic link to ${realpathSync(outside)}, outside ${root} — vx never cleans, saves or restores declared outputs through a link that leaves the workspace. Remove the link and re-run, or stop declaring outputs under it.`,
      ])
      expect(await Bun.file(path.join(outside, 'creds.txt')).text()).toBe('not yours\n')
    } finally {
      await rm(outside, { recursive: true, force: true })
    }
  })

  it('checks BOTH output arrays', async () => {
    // Declared only as workspaceFiles, matching nothing: the line names
    // the root-anchored glob.
    expect((await runTask('wslost')).filter((l) => l.includes('outputs'))).toEqual([
      '[vx] app#wslost: outputs matched no files (nowhere/**) — the command exited 0 but never wrote it, so the task fails and nothing is cached: write it, or fix the pattern — it wrote none of its outputs: one written only sometimes (test coverage, written only with coverage on) cannot be declared, so drop it from outputs or run the command so it writes it',
    ])
    // A wildcard is optional: one that matched beside one that did not says nothing.
    expect((await runTask('wsfound')).filter((l) => l.includes('outputs'))).toEqual([])
  })

  it('a bracket glob naming a file that exists says to escape it', async () => {
    // `src/[id].txt` is a character class, so it matches `src/i.txt` or
    // `src/d.txt`, never the route-style file beside it: the key stops
    // following that file and an edit to it replays the old output. When
    // the pattern read literally names something on disk, the warning
    // gives the escaped spelling. `vx lock` refuses such a glob while the
    // path exists (lock-bracket-literal.test.ts), so here it is made after
    // the lock, as a run that trusts the lock meets it.
    const app = path.join(root, 'packages', 'app')
    await writeFile(
      path.join(app, 'vx.config.mjs'),
      `export default { tasks: {
        route: { exec: { command: "mkdir -p 'out/[slug]' && echo x > 'out/[slug]/page.js'" },
          inputs: { files: ['src/[id].txt'] }, outputs: { files: ['out/[slug]/**'] }, cache: true },
        // A bracket glob naming nothing on disk keeps the plain warning.
        cls: { exec: { command: 'true' },
          inputs: { files: ['lib/[ab].txt'] }, outputs: { files: ['build/[ab]/**'] }, cache: true },
      } }\n`,
    )
    await lock(root)
    await writeFile(path.join(app, 'src', '[id].txt'), 'x\n')
    expect(await runTask('route', false)).toEqual([
      "[vx] app#route: inputs matched no files (src/[id].txt) — the key will not change when this project's source does — " +
        '[ starts a character class and src/[id].txt exists: write src/\\[id\\].txt to name it',
      '[vx] app#route: outputs matched no files (out/[slug]/**) — the command exited 0 but never wrote it, so the task fails and nothing is cached: write it, or fix the pattern — ' +
        '[ starts a character class and out/[slug] exists: write out/\\[slug\\]/** to name it',
    ])
    expect(await runTask('cls', false)).toEqual([
      "[vx] app#cls: inputs matched no files (lib/[ab].txt) — the key will not change when this project's source does",
      '[vx] app#cls: outputs matched no files (build/[ab]/**) — the command exited 0 but never wrote it, so the task fails and nothing is cached: write it, or fix the pattern — it wrote none of its outputs: one written only sometimes (test coverage, written only with coverage on) cannot be declared, so drop it from outputs or run the command so it writes it',
    ])
  })

  it('an input typed in the other Unicode form of a file on disk says so', async () => {
    // NFD on disk (as macOS names files), NFC typed: the two look the same,
    // so "matched no files" read as a wrong path, and every later run is a hit.
    const app = path.join(root, 'packages', 'app')
    await writeFile(
      path.join(app, 'vx.config.mjs'),
      `export default { tasks: {
        uni: { exec: { command: 'true' },
          inputs: { files: ['caf\u00e9/x.txt'] }, outputs: { files: [] }, cache: true },
        unipart: { exec: { command: 'true' },
          inputs: { files: ['caf\u00e9/x.txt', 'src/**'] }, outputs: { files: [] }, cache: true },
        unoutpart: { exec: { command: "mkdir -p 'pa\u0301rt' dist && echo x > 'pa\u0301rt/a' && echo x > dist/a" },
          inputs: { files: [] }, outputs: { files: ['p\u00e1rt/**', 'dist/**'] }, cache: true },
        unout: { exec: { command: "mkdir -p 'o\u0301ut' && echo x > 'o\u0301ut/a'" },
          inputs: { files: [] }, outputs: { files: ['\u00f3ut/a'] }, cache: true },
      } }\n`,
    )
    await lock(root)
    await mkdir(path.join(app, 'cafe\u0301'), { recursive: true })
    await writeFile(path.join(app, 'cafe\u0301', 'x.txt'), 'x\n')
    expect(await runTask('uni', false)).toEqual([
      "[vx] app#uni: inputs matched no files (caf\u00e9/x.txt) — the key will not change when this project's source does — " +
        'caf\u00e9/x.txt is on disk in the other Unicode form (NFD), which looks the same: retype it so both match',
    ])
    // Beside an input that matched, the look-alike went unsaid, and an edit
    // of that file was a hit.
    expect(await runTask('unipart', false)).toEqual([
      '[vx] app#unipart: inputs matched no files (café/x.txt) — the key will not change when that file does — ' +
        'café/x.txt is on disk in the other Unicode form (NFD), which looks the same: retype it so both match',
    ])
    // Beside an output that matched, the look-alike saved without its files.
    expect(await runTask('unoutpart', false)).toEqual([
      '[vx] app#unoutpart: outputs matched no files (p\u00e1rt/**) — a later hit restores none of it — ' +
        'p\u00e1rt is on disk in the other Unicode form (NFD), which looks the same: retype it so both match',
    ])
    expect((await runTask('unout', false)).filter((l) => l.includes('outputs'))).toEqual([
      '[vx] app#unout: outputs matched no files (\u00f3ut/a) — the command exited 0 but never wrote it, so the task fails and nothing is cached: write it, or fix the pattern — ' +
        '\u00f3ut/a is on disk in the other Unicode form (NFD), which looks the same: retype it so both match',
    ])
  })

  it('matching globs and a deliberate empty output list say nothing (control)', async () => {
    expect(await runTask('found')).toEqual([])
    expect(await runTask('noop')).toEqual([])
  })
})
