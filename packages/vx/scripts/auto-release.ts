// auto-release.yml's one step, the `release.github.tag` task: release a commit
// whose CI went green on main (every job but Bench), VX_RELEASE_SHA or, when that is empty, the
// newest such commit (greenCommit). It tags it with the next version and creates
// the GitHub release as a draft, its body the release post at that commit or,
// with none, the Conventional Commits since the last tag (release-notes.ts), then dispatches npm.yml on the tag: a release
// created with the workflow token fires no `release` event in other
// workflows, so the one that builds and publishes it is started explicitly.
// npm.yml runs as itself, which is what its npm Trusted Publishers are
// registered to, so the publish needs no token.
//
// A commit is released only when the last release is its ancestor, so a
// slow run can never publish an older tree under a higher version. One
// already tagged is done only once its release is published: a run cut short
// after the tag is finished by the next (`resume`).
//
//   [VX_RELEASE_SHA=<sha>] GH_TOKEN=… GITHUB_REPOSITORY=owner/repo bun scripts/auto-release.ts

import { github } from './github.ts'
import { commitsBetween, nextVersion, postNotes, postPath, releaseNotes } from './release-notes.ts'

/** `git <args>`: whether it exited 0, and its stdout. */
export type Git = (args: readonly string[]) => { ok: boolean; out: string }

export type Decision =
  | { release: false; reason: string }
  | { release: true; last: string }
  /** The commit carries `tag`; `last` is the version tag before it. */
  | { release: 'tagged'; tag: string; last: string }

export function decideRelease(sha: string, git: Git): Decision {
  const tags = git(['tag', '--points-at', sha])
    .out.split('\n')
    .filter((t) => t.startsWith('v'))
  const versions = git(['tag', '-l', 'v*', '--sort=v:refname']).out.split('\n').filter(Boolean)
  const tag = tags.at(-1)
  if (tag !== undefined)
    return { release: 'tagged', tag, last: versions[versions.indexOf(tag) - 1] ?? '' }
  const last = versions.at(-1) ?? ''
  if (last !== '' && !git(['merge-base', '--is-ancestor', last, sha]).ok) {
    return {
      release: false,
      reason: `${last} is not an ancestor of ${sha} — a newer commit is already released; skipping`,
    }
  }
  return { release: true, last }
}

/** What a tagged commit's release still lacks, by the releases GitHub lists (drafts too). */
export function resume(
  tag: string,
  releases: ReadonlyArray<{ tag_name: string; draft: boolean }>,
): { draft: boolean; build: boolean } {
  const release = releases.find((r) => r.tag_name === tag)
  return { draft: release === undefined, build: release === undefined || release.draft }
}

/** A ci.yml job: its name and how it ended (null while it runs). */
export interface CiJob {
  name: string
  conclusion: string | null
}

/** A ci.yml run as the runs API lists it, with its jobs when fetched. */
export interface CiRun {
  head_sha: string
  conclusion: string | null
  jobs?: readonly CiJob[]
}

// Bench measures the site's numbers, about 35 min a run, and gates
// nothing: a run whose other jobs passed is green while it still runs or
// even when it failed.
const NON_BLOCKING = new Set(['Bench'])

/** CI passed on the run: the run concluded success, or every job but Bench did. */
function passed(run: CiRun): boolean {
  if (run.conclusion === 'success') return true
  const gating = (run.jobs ?? []).filter((j) => !NON_BLOCKING.has(j.name))
  return (
    gating.length > 0 &&
    gating.every((j) => j.conclusion === 'success' || j.conclusion === 'skipped')
  )
}

/**
 * The commit to release from main's ci.yml push runs, newest first: the
 * one asked for when CI passed on it, else the newest that passed. A
 * dispatch can name any commit, and only a green one may ship.
 */
export function greenCommit(
  asked: string,
  runs: readonly CiRun[],
): { sha: string } | { refuse: string } {
  const green = runs.filter(passed)
  if (asked === '') {
    const newest = green[0]
    return newest ? { sha: newest.head_sha } : { refuse: 'no green CI run on main to release' }
  }
  return green.some((r) => r.head_sha === asked)
    ? { sha: asked }
    : { refuse: `CI did not pass on ${asked} on main; not releasing it` }
}

/** The workflow a release dispatches, on its tag: the run checks it out and names its version. */
export function dispatches(version: string): Array<{ workflow: string; ref: string }> {
  return [{ workflow: 'npm.yml', ref: `v${version}` }]
}

const git: Git = (args) => {
  const r = Bun.spawnSync({ cmd: ['git', ...args], stdout: 'pipe', stderr: 'inherit' })
  return { ok: r.exitCode === 0, out: r.stdout.toString().trim() }
}

async function main(): Promise<void> {
  const gh = github()
  const asked = process.env['VX_RELEASE_SHA'] ?? ''
  const query = new URLSearchParams({ branch: 'main', event: 'push', per_page: '100' })
  if (asked !== '') query.set('head_sha', asked)
  const { workflow_runs: runs } = (await gh(
    `actions/workflows/ci.yml/runs?${query.toString()}`,
  )) as { workflow_runs: Array<CiRun & { id: number }> }
  // Only a run newer than the newest success can change the pick, so only
  // those runs' jobs are asked for.
  for (const run of runs) {
    if (run.conclusion === 'success') break
    run.jobs = ((await gh(`actions/runs/${run.id}/jobs?per_page=100`)) as { jobs: CiJob[] }).jobs
  }
  const picked = greenCommit(asked, runs)
  if ('refuse' in picked) throw new Error(picked.refuse)
  const { sha } = picked
  const decision = decideRelease(sha, git)
  if (decision.release === false) {
    console.log(decision.reason)
    return
  }
  const { last } = decision
  const commits = commitsBetween(last, sha)
  const version = decision.release === 'tagged' ? decision.tag.slice(1) : nextVersion(last, commits)
  const todo =
    decision.release === 'tagged'
      ? resume(
          decision.tag,
          (await gh('releases?per_page=100')) as Array<{ tag_name: string; draft: boolean }>,
        )
      : { draft: true, build: true }
  if (!todo.build) {
    console.log(`${sha} is already released as v${version}; nothing to release`)
    return
  }
  const api = (route: string, body: unknown) =>
    gh(route, { method: 'POST', body: JSON.stringify(body) })
  const post = git(['show', `${sha}:${postPath(version)}`])
  console.log(`releasing ${sha} as v${version} (after ${last || 'no tag'})`)
  // The tag first, then the release as a draft on it: npm.yml runs on
  // the tag, and an immutable release takes assets only while it is a
  // draft, so its last upload publishes it (release-assets.ts).
  if (decision.release === true) await api('git/refs', { ref: `refs/tags/v${version}`, sha })
  if (todo.draft)
    await api('releases', {
      tag_name: `v${version}`,
      name: `v${version}`,
      body: post.ok ? postNotes(post.out, version) : releaseNotes(commits),
      draft: true,
    })
  for (const { workflow, ref } of dispatches(version)) {
    await api(`actions/workflows/${workflow}/dispatches`, { ref })
  }
  console.log(`released v${version} — built and published by npm.yml`)
}

if (import.meta.main) {
  try {
    await main()
  } catch (e) {
    process.stderr.write(`${(e as Error).message}\n`)
    process.exitCode = 1
  }
}
