// `--affected` in a shallow clone (CI's checkout fetches one commit)
// fetches from origin what the merge base needs and nothing more: the
// base's tip, then history only until git finds the merge base, without
// blobs (2026-10-24: "we only need current commit and branch out
// commit"). Each clone is `file://`, so git honours `--depth`.
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { affectedChanges, defaultAffectedBase } from '../src/workspace/affected.js'
import { gitIn, gitInitCommit } from './helpers/workspace.js'

let dir: string
let origin: string
let og: (...args: string[]) => string

const changed = async (root: string, since: string) =>
  [...(await affectedChanges({ workspaceRoot: root, since, projects: [] })).changed].sort()
const sha = (root: string, rev: string) => gitIn(root)('rev-parse', rev).trim()
/** The commits the clone holds, a ref reaching them or not (one fetched by id). */
const commits = (root: string) =>
  gitIn(root)('cat-file', '--batch-all-objects', '--batch-check=%(objecttype)')
    .split('\n')
    .filter((t) => t === 'commit').length
const shallow = (root: string) => gitIn(root)('rev-parse', '--is-shallow-repository').trim()

/** A depth-1 clone of `branch`, as actions/checkout makes one: no other ref. */
async function clone(branch: string): Promise<string> {
  const to = await mkdtemp(path.join(dir, 'clone-'))
  gitIn(dir)('clone', '-q', '--depth', '1', '--branch', branch, `file://${origin}`, to)
  return to
}

beforeAll(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'vx-shallow-'))
  origin = path.join(dir, 'origin')
  await Bun.write(path.join(origin, 'a.txt'), '0\n')
  await Bun.write(path.join(origin, 'b.txt'), 'b0\n')
  await Bun.write(path.join(origin, 'old/x.txt'), '0\n')
  gitInitCommit(origin)
  og = gitIn(origin)
  og('config', 'uploadpack.allowFilter', 'true')
  og('branch', '-M', 'main')
  // History the merge base never needs: a full fetch would take it.
  for (let i = 1; i <= 40; i++) {
    await writeFile(path.join(origin, 'old/x.txt'), `${i}\n`)
    og('commit', '-qam', `old ${i}`)
  }
  og('checkout', '-qb', 'feat')
  await writeFile(path.join(origin, 'b.txt'), '1\n')
  og('commit', '-qam', 'feat one')
  await Bun.write(path.join(origin, 'c.txt'), '1\n')
  og('add', 'c.txt')
  og('commit', '-qm', 'feat two')
  og('checkout', '-q', 'main')
  // The base moved on: its changes are not the branch's.
  for (let i = 1; i <= 5; i++) {
    await writeFile(path.join(origin, 'a.txt'), `${i}\n`)
    og('commit', '-qam', `main ${i}`)
  }
  // A pull request's merge checkout: HEAD's first parent is the base.
  og('checkout', '-qb', 'pr')
  og('merge', '-q', '--no-ff', '-m', 'merge', 'feat')
  og('checkout', '-q', 'main')
})

afterAll(() => rm(dir, { recursive: true, force: true }))

describe('a shallow clone', () => {
  it("fetches the branch's merge base, not the full history, and diffs from it", async () => {
    const root = await clone('feat')
    expect(await changed(root, 'origin/main')).toEqual(['b.txt', 'c.txt'])
    expect(shallow(root)).toBe('true')
    // CONTROL: the base's own changes are what diffing its tip would add.
    expect((await changed(root, sha(root, 'origin/main'))).length).toBe(2)
    expect(gitIn(root)('diff', '--name-only', 'origin/main').trim().split('\n').sort()).toEqual([
      'a.txt',
      'b.txt',
      'c.txt',
    ])
    expect(commits(root)).toBeLessThan(commits(origin))
  })

  it("a pull request's merge checkout needs its base commit alone", async () => {
    const root = await clone('pr')
    expect(await changed(root, sha(origin, 'main'))).toEqual(['b.txt', 'c.txt'])
    // HEAD and its base: nothing deepened.
    expect(commits(root)).toBe(2)
  })

  it('deepens past an older merge base to the one a whole clone has', async () => {
    // `mine` was cut from `next`, which main has merged since: main's merge
    // reaches `start` by its first parent, and the newer base by its second.
    const src = path.join(dir, 'long-branch')
    await Bun.write(path.join(src, 'api.txt'), 'old\n')
    await Bun.write(path.join(src, 'docs.txt'), '0\n')
    gitInitCommit(src)
    const g = gitIn(src)
    const commit = async (file: string, text: string) => {
      await writeFile(path.join(src, file), `${text}\n`)
      g('add', '-A')
      g('commit', '-qm', `${file} ${text}`)
    }
    g('config', 'uploadpack.allowFilter', 'true')
    g('branch', '-M', 'main')
    g('checkout', '-qb', 'next')
    await commit('api.txt', 'new')
    g('checkout', '-qb', 'mine')
    await commit('web.txt', 'mine')
    await commit('api.txt', 'old')
    g('checkout', '-q', 'next')
    for (let i = 1; i <= 12; i++) await commit('docs.txt', `${i}`)
    g('checkout', '-q', 'main')
    g('merge', '-q', '--no-ff', '-m', 'merge', 'next')
    for (const depth of ['1', '5']) {
      const root = await mkdtemp(path.join(dir, 'clone-'))
      const all = depth === '5' ? ['--no-single-branch'] : []
      gitIn(dir)('clone', '-q', '--depth', depth, ...all, '-b', 'mine', `file://${src}`, root)
      expect(await changed(root, 'origin/main')).toEqual(['api.txt', 'web.txt'])
    }
  })

  it('two reads at once in one clone find the same base', async () => {
    const root = await clone('feat')
    // git's own lock, as the other run's fetch holds it.
    const lock = path.join(root, '.git/shallow.lock')
    await writeFile(lock, '')
    const read = changed(root, 'origin/main')
    await Bun.sleep(300)
    await rm(lock)
    expect(await read).toEqual(['b.txt', 'c.txt'])
  })

  it('reaches HEAD~1 by deepening', async () => {
    const root = await clone('feat')
    expect(await changed(root, 'HEAD~1')).toEqual(['c.txt'])
    expect(shallow(root)).toBe('true')
  })

  it('a two-dot range fetches its base as the three-dot one does', async () => {
    // `[A..HEAD]` diffs from A's tip itself, so main's own edit (a.txt) counts.
    expect(await changed(await clone('feat'), 'origin/main..HEAD')).toEqual([
      'a.txt',
      'b.txt',
      'c.txt',
    ])
    expect(await changed(await clone('feat'), 'HEAD~1..HEAD')).toEqual(['c.txt'])
  })

  it('fetches a tag base as it fetches a branch', async () => {
    og('tag', '-f', 'light', 'main')
    og('tag', '-f', '-a', '-m', 'annotated', 'ann', 'main')
    expect(await changed(await clone('feat'), 'light')).toEqual(['b.txt', 'c.txt'])
    expect(await changed(await clone('feat'), 'refs/tags/ann')).toEqual(['b.txt', 'c.txt'])
    expect(await changed(await clone('feat'), 'light..HEAD')).toEqual(['a.txt', 'b.txt', 'c.txt'])
  })

  it("a bare --affected with no base branch fetches origin's default", async () => {
    const root = await clone('feat')
    expect(gitIn(root)('branch', '-r').trim()).toBe('origin/feat')
    expect(await defaultAffectedBase(root, undefined)).toBe('origin/main')
    expect(await changed(root, 'origin/main')).toEqual(['b.txt', 'c.txt'])
  })

  it('fetches no blob: a stat-dirty working tree reads none of the base', async () => {
    const root = await clone('feat')
    expect(await changed(root, 'origin/main')).toEqual(['b.txt', 'c.txt'])
    const objects = gitIn(root)('count-objects', '-v')
    // Every tracked file stat-dirty: `git diff <base>` read the base's blob
    // of each changed one to drop it, fetching it (git 2.43: exit 139).
    const later = new Date(Date.now() + 5_000)
    for (const f of ['a.txt', 'b.txt', 'c.txt', 'old/x.txt'])
      await utimes(path.join(root, f), later, later)
    expect(await changed(root, 'origin/main')).toEqual(['b.txt', 'c.txt'])
    expect(gitIn(root)('count-objects', '-v')).toBe(objects)
    expect(gitIn(root)('cat-file', '--batch-check', '--batch-all-objects')).not.toContain(
      gitIn(origin)('rev-parse', 'main:a.txt').trim(),
    )
  })

  it('fetches nothing when the clone already has the merge base', async () => {
    const root = await mkdtemp(path.join(dir, 'clone-'))
    gitIn(dir)('clone', '-q', '--depth', '20', '--no-single-branch', `file://${origin}`, root)
    gitIn(root)('checkout', '-q', 'feat')
    expect(shallow(root)).toBe('true')
    // An origin that cannot answer: any fetch would fail the diff.
    gitIn(root)('remote', 'set-url', 'origin', `file://${dir}/nowhere`)
    const before = commits(root)
    expect(await changed(root, 'origin/main')).toEqual(['b.txt', 'c.txt'])
    expect(commits(root)).toBe(before)
  })

  // An origin that takes no filter warns first and refuses after: the reason
  // shown was the warning, `filtering not recognized by server, ignoring`.
  it("names git's refusal, not a warning before it, as why the fetch failed", async () => {
    const root = await clone('feat')
    og('config', 'uploadpack.allowFilter', 'false')
    try {
      const refusal = await changed(root, 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef').then(
        () => 'resolved',
        (err: Error) => err.message,
      )
      expect(refusal).toContain('fetching it from origin failed (')
      expect(refusal).not.toContain('filtering not recognized')
    } finally {
      og('config', 'uploadpack.allowFilter', 'true')
    }
  })

  it('with no origin to fetch from, says the clone is shallow', async () => {
    const root = await clone('feat')
    gitIn(root)('remote', 'remove', 'origin')
    const config = await Bun.file(path.join(root, '.git/config')).text()
    const refusal = await changed(root, 'HEAD~1').then(
      () => 'resolved',
      (err: Error) => err.message,
    )
    // `git fetch origin` cannot work here: the message names a URL instead.
    expect(refusal).toBe(
      'git ref "HEAD~1" did not resolve. Pass a branch or commit you have locally. ' +
        'This clone is shallow and has no origin remote: fetch the base from where it lives ' +
        '(`git fetch --depth=1 <url> <base>`), or add one (`git remote add origin <url>`).',
    )
    // A filtered fetch from no origin wrote a promisor `[remote "origin"]`.
    expect(await Bun.file(path.join(root, '.git/config')).text()).toBe(config)
    const unset = await clone('feat')
    gitIn(unset)('remote', 'set-url', 'origin', `file://${dir}/nowhere`)
    expect(await changed(unset, 'HEAD~1').catch((err: Error) => err.message)).toBe(
      'git ref "HEAD~1" did not resolve. Pass a branch or commit you have locally. ' +
        `This clone is shallow and fetching it from origin failed ('${dir}/nowhere' does not ` +
        'appear to be a git repository): fetch the base (`git fetch --depth=1 origin <base>`).',
    )
    // The base's tip is here but not the history to its merge base: diffing
    // the tip selected what main changed, green.
    const cut = await clone('feat')
    gitIn(cut)('fetch', '-q', '--depth=1', 'origin', '+refs/heads/main:refs/remotes/origin/main')
    gitIn(cut)('remote', 'set-url', 'origin', `file://${dir}/nowhere`)
    expect(await changed(cut, 'origin/main').catch((err: Error) => err.message)).toBe(
      'git ref "origin/main" has no merge base with HEAD in this shallow clone, and origin ' +
        'did not give the history between them: fetch it (`git fetch --unshallow origin`).',
    )
    const tip = sha(cut, 'origin/main')
    gitIn(cut)('remote', 'remove', 'origin')
    expect(await changed(cut, tip).catch((err: Error) => err.message)).toBe(
      `git ref "${tip}" has no merge base with HEAD in this shallow clone, which has no ` +
        'origin remote: fetch the history between them (`git fetch --unshallow <url>`).',
    )
    // CONTROL: the same missing ref in a full clone keeps the bare message.
    expect(await changed(origin, 'HEAD~99').catch((err: Error) => err.message)).toBe(
      'git ref "HEAD~99" did not resolve. Pass a branch or commit you have locally: feat, main, pr.',
    )
  })
})

// GitLab fetches only the pipeline's branch even at GIT_DEPTH 0, as does
// Jenkins with "honor refspec": the clone is whole, yet has no base.
describe('a full clone that fetched one branch', () => {
  async function single(branch: string): Promise<string> {
    const to = await mkdtemp(path.join(dir, 'single-'))
    const g = gitIn(to)
    g('init', '-q')
    g('remote', 'add', 'origin', `file://${origin}`)
    g('fetch', '-q', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`)
    g('checkout', '-q', '--detach', `origin/${branch}`)
    expect(shallow(to)).toBe('false')
    return to
  }

  // git got only the variables a task gets: a proxy, an ssh agent or a token
  // the user's own `git fetch` reads was missing, and the fetch failed.
  it("reaches origin with the shell's own variables", async () => {
    const asked = new Set<string | null>()
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: (req) => {
        asked.add(req.headers.get('authorization'))
        return new Response('', { status: 401, headers: { 'www-authenticate': 'Basic' } })
      },
    })
    try {
      const root = await single('feat')
      const g = gitIn(root)
      g('remote', 'set-url', 'origin', `http://127.0.0.1:${server.port}/r.git`)
      g(
        'config',
        'credential.helper',
        '!f() { echo username=u; echo "password=$TEST_GIT_TOKEN"; }; f',
      )
      // A process of its own: once one started a task, vx's git gets less.
      const affected = path.join(import.meta.dir, '../src/workspace/affected.ts')
      await Bun.spawn(
        [
          process.execPath,
          '-e',
          `import { defaultAffectedBase } from ${JSON.stringify(affected)}
await defaultAffectedBase(${JSON.stringify(root)}, undefined).catch(() => {})`,
        ],
        { env: { ...process.env, TEST_GIT_TOKEN: 't0ken' }, stdout: 'ignore', stderr: 'ignore' },
      ).exited
      expect([...asked]).toContain(`Basic ${btoa('u:t0ken')}`)
    } finally {
      void server.stop(true)
    }
  })

  it("never asks for origin's credentials on the terminal", async () => {
    // An origin wanting a login: `ls-remote origin HEAD` asked "Username for
    // …" mid-run, where the fetch after it never prompts.
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: () => new Response('', { status: 401, headers: { 'www-authenticate': 'Basic' } }),
    })
    const saved = {
      prompt: process.env['GIT_TERMINAL_PROMPT'],
      askpass: process.env['GIT_ASKPASS'],
    }
    delete process.env['GIT_TERMINAL_PROMPT']
    delete process.env['GIT_ASKPASS']
    try {
      const root = await single('feat')
      gitIn(root)('remote', 'set-url', 'origin', `http://127.0.0.1:${server.port}/r.git`)
      expect(
        await defaultAffectedBase(root, undefined).catch((err: Error) => err.message),
      ).toContain('terminal prompts disabled')
    } finally {
      if (saved.prompt !== undefined) process.env['GIT_TERMINAL_PROMPT'] = saved.prompt
      if (saved.askpass !== undefined) process.env['GIT_ASKPASS'] = saved.askpass
      void server.stop(true)
    }
  })

  it('fetches the base and diffs from the merge base', async () => {
    const bare = await single('feat')
    expect(await defaultAffectedBase(bare, undefined)).toBe('origin/main')
    expect(await changed(bare, 'origin/main')).toEqual(['b.txt', 'c.txt'])
    expect(shallow(bare)).toBe('false')
    expect(await defaultAffectedBase(await single('feat'), 'main')).toBe('origin/main')
    expect(await changed(await single('feat'), 'origin/main')).toEqual(['b.txt', 'c.txt'])
    expect(await changed(await single('feat'), sha(origin, 'main'))).toEqual(['b.txt', 'c.txt'])
    expect(await changed(await single('feat'), 'origin/main..HEAD')).toEqual([
      'a.txt',
      'b.txt',
      'c.txt',
    ])
  })

  it("leaves the clone's config as it was, whether or not origin has the name", async () => {
    for (const ref of ['mian', 'origin/not-there', 'origin/main']) {
      const root = await single('feat')
      const config = path.join(root, '.git/config')
      const before = await Bun.file(config).text()
      await changed(root, ref).catch(() => {})
      expect([ref, await Bun.file(config).text()]).toEqual([ref, before])
    }
  })

  it('fetches nothing when the base is here', async () => {
    const root = await single('feat')
    gitIn(root)('fetch', '-q', 'origin', '+refs/heads/main:refs/remotes/origin/main')
    gitIn(root)('remote', 'set-url', 'origin', `file://${dir}/nowhere`)
    expect(await defaultAffectedBase(root, undefined)).toBe('origin/main')
    expect(await changed(root, 'origin/main')).toEqual(['b.txt', 'c.txt'])
  })

  it('names the tracking ref a bare branch name has here', async () => {
    // `--affected=main` where only origin/main exists said "Pass a branch or
    // commit you have locally" and that origin has no tag main.
    const root = await single('feat')
    gitIn(root)('fetch', '-q', 'origin', '+refs/heads/main:refs/remotes/origin/main')
    expect(await changed(root, 'main').catch((err: Error) => err.message)).toBe(
      'git ref "main" did not resolve: did you mean origin/main?',
    )
    // CONTROL: a name no remote has keeps the plain message.
    expect(await changed(root, 'nosuch').catch((err: Error) => err.message)).toStartWith(
      'git ref "nosuch" did not resolve. Pass a branch or commit you have locally.',
    )
  })

  it('says the fetch from origin failed, and why', async () => {
    const root = await single('feat')
    gitIn(root)('remote', 'set-url', 'origin', `file://${dir}/nowhere`)
    const why = `'${dir}/nowhere' does not appear to be a git repository`
    expect(await defaultAffectedBase(root, undefined).catch((err: Error) => err.message)).toBe(
      `--affected has no base here: fetching it from origin failed (${why}): ` +
        'make origin reachable, or name the base: --affected=origin/main',
    )
    // The github() plugin's base: a commit id whose object is not here.
    const base = sha(origin, 'main')
    expect(await changed(root, base).catch((err: Error) => err.message)).toBe(
      `git ref "${base}" did not resolve. Pass a branch or commit you have locally. ` +
        `Fetching it from origin failed: ${why}.`,
    )
  })
})
