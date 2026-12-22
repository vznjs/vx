// `vx dte init`: the whole CI of a DTE run, written from
// `dte()` itself: the run's job and its workers', never copied by hand.
// Each adapter writes its own (`DteAdapter.init`); one that starts workers
// on this machine (`docker()`) needs none.

import { existsSync, lstatSync, readFileSync, readlinkSync } from 'node:fs'
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import { UserError, type Platform } from '@vzn/vx'
import type { GithubOptions } from './github.js'
import type { GitlabOptions } from './gitlab.js'

export type PackageManager = 'bun' | 'pnpm' | 'yarn' | 'npm'

/** What `vx dte init` hands an adapter that writes CI files. */
export interface DteSetup {
  readonly workspaceRoot: string
  /** The workspace's directory in its repository, '' at its root: where the CI's commands run. */
  readonly dir: string
  /** The relay `dte()` names, if any. */
  readonly relay?: string
  /** `dte()`'s sizes in declared order, with the platform each names. */
  readonly sizes: readonly {
    readonly name: string
    /** Absent: as many as the work needs. */
    readonly max?: number
    readonly platform?: Platform
    /** The runner label its machine names (`WorkerSize.runsOn`). */
    readonly runsOn?: string
  }[]
  /** The workspace's package manager, by its lockfile. */
  readonly manager: PackageManager
  /** `manager` is pnpm and no `package.json` field names its version. */
  readonly unversioned?: boolean
  /** The repository's default branch; absent, `main`. */
  readonly branch?: string
  /** The workspace declares `sandbox()`: a machine that runs tasks installs what it needs first. */
  readonly sandbox?: boolean
  /** The tasks a push to the default branch runs (with `--all`) and a change request runs (with `--affected`), space separated; '' is none named yet, so the run fails until they are. */
  readonly tasks: { readonly main: string; readonly change: string }
  /** `owner/repo` (a GitLab project's full path) of the `origin` remote, if it has one. */
  readonly repository?: string
  /** The `origin` remote's host: a self-managed GitLab issues its tokens as itself. */
  readonly host?: string
}

/** What an adapter's `init` gives back: files to write (workspace-relative path to text), then lines to print. */
export interface DteInit {
  readonly files: Readonly<Record<string, string>>
  readonly next: readonly string[]
  /** Brings the sizes in a file its owner changed up to date, and nothing else: the new text, or undefined when they are not found. */
  readonly sizes?: Readonly<Record<string, (had: string) => string | undefined>>
}

/** What `ssh` calls `name`: a name of the user's own SSH config is no server's. */
function sshHost(name: string): string {
  let host = name
  if (/^\w[\w.-]*$/.test(name)) {
    try {
      const r = Bun.spawnSync(['ssh', '-G', name], {
        env: process.env,
        stdin: 'ignore',
        stderr: 'ignore',
      })
      host = /^hostname (\S+)$/m.exec(r.stdout.toString())?.[1] ?? name
    } catch {
      // quiet: no ssh here, so the name as written
    }
  }
  // GitLab.com's SSH over port 443.
  return host === 'altssh.gitlab.com' ? 'gitlab.com' : host
}

/** `owner/repo` of the `origin` remote and its host: what the relay's ALLOW names. */
export function originOf(root: string): { repository?: string; host?: string } {
  // `get-url`, not the config's value: `url.<base>.insteadOf` counts.
  const r = Bun.spawnSync(['git', 'remote', 'get-url', 'origin'], { cwd: root })
  // No credential reaches the written files: a query (`?private_token=`)
  // is dropped, and a URL's userinfo ends at its last `@` (a password may hold one).
  const url = (r.exitCode === 0 ? r.stdout.toString().trim() : '').replace(/[?#].*$/s, '')
  // An https URL's port is its issuer's; an ssh one's is not.
  const web = /^https?:\/\/(?:[^/]*@)?([^/]+)\/(.+)$/.exec(url)
  const ssh =
    /^(?:git\+)?ssh:\/\/(?:[^/]*@)?([^/:]+)(?::\d*)?\/(.+)$/.exec(url) ??
    /^(?:[^@/:]*@)?([^/:]+):(?!\/\/)(.+)$/.exec(url)
  const m = web ?? ssh
  // A path or a file:// URL is a copy on this machine: it names no server.
  if (m === null) return {}
  const repository = m[2]!.replace(/^\/+|\/+$/g, '').replace(/\.git$/, '')
  return {
    ...(repository.includes('/') ? { repository } : {}),
    host: web === null ? sshHost(m[1]!) : m[1]!,
  }
}

/** The default branch: `named` (`baseBranch`), else `origin/HEAD`'s, else the first there is of `main` and `master`. */
export function defaultBranchOf(root: string, named: string | undefined): string {
  if (named !== undefined) return named
  const git = (...args: string[]): string =>
    Bun.spawnSync(['git', ...args], { cwd: root, stderr: 'ignore' }).stdout.toString()
  const head = git('symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD').trim()
  if (head.startsWith('origin/')) return head.slice('origin/'.length)
  const refs = ['origin/main', 'origin/master', 'main', 'master']
  const full = (ref: string): string => `refs/${ref.includes('/') ? 'remotes' : 'heads'}/${ref}`
  const have = new Set(git('for-each-ref', '--format=%(refname)', ...refs.map(full)).split('\n'))
  return refs.find((ref) => have.has(full(ref)))?.replace('origin/', '') ?? 'main'
}

const SITE = 'https://vznjs.github.io/vx/docs'
const RELAY_DOCS = 'https://vznjs.github.io/vx/docs/relay/'

/** What is left after the files: a relay that lets them in, a shared cache, a commit. */
function nextSteps(
  relay: string | undefined,
  allow: string,
  files: readonly string[],
  ci: 'github' | 'gitlab',
): string[] {
  return [
    '',
    'Next:',
    relay === undefined
      ? `  1. A relay, where the run and its workers meet. Deploy your own on Cloudflare's free plan (the Deploy button) or run it with Bun or Docker: ${RELAY_DOCS}`
      : `  1. Let these workflows use the relay at ${relay}: set its ALLOW.`,
    `     Its ALLOW (a plain var, no secret): ${allow}`,
    ...(relay === undefined
      ? ["     Then name it in .vx/workspace.ts: dte({ relay: 'https://<your relay>' })"]
      : []),
    `  2. A remote cache the run and the workers share: workers hand back outputs only through it. ${SITE}/remote-cache/`,
    `     Beside it, ${ci}() from @vzn/vx-ci: it tells the cache which branch a pull or merge request reads.`,
    `  3. Commit ${files.join(', ')}, .vx/workspace.ts and the lock (vx lock), and push.`,
    ...(ci === 'github'
      ? [
          `     Merge ${path.basename(files.at(-1)!)} to the default branch first: GitHub starts a workflow only once it is there.`,
        ]
      : []),
    `  How a run spreads over workers: ${SITE}/distributed-task-execution/`,
  ]
}

const TASKS = /^[\w@/#.:*-]+( [\w@/#.:*-]+)*$/

/**
 * Asks, in a terminal, what main runs (`declared`, the workspace's
 * `pipelines.main`, by default) and what a change request runs (main's by
 * default). No tasks is refused: `vx run --all` alone fails. Elsewhere
 * `declared` is the answer; with none, the written run fails until its
 * owner names them.
 */
export function askTasks(
  declared: string | undefined,
  tty = process.stdin.isTTY && process.stdout.isTTY,
  ask: (question: string) => string | null = prompt,
): { main: string; change: string } {
  if (!tty) return { main: declared ?? '', change: declared ?? '' }
  const answer = (q: string, fallback: string): string => {
    const a = (ask(q) ?? '').trim().replace(/\s+/g, ' ') || fallback
    if (a === '')
      throw new UserError(
        'vx dte init: name the tasks main runs, such as build test: a ci.yml that runs none fails',
      )
    if (!TASKS.test(a))
      throw new UserError(`vx dte init: ${JSON.stringify(a)} is not a list of task names`)
    return a
  }
  const main = answer(
    declared === undefined
      ? 'Tasks to run on main (such as build test):'
      : `Tasks to run on main [${declared}]:`,
    declared ?? '',
  )
  const change = answer(`Tasks to run on a pull or merge request [${main}]:`, main)
  return { main, change }
}

export function managerOf(root: string): PackageManager {
  const has = (f: string): boolean => existsSync(path.join(root, f))
  if (has('pnpm-lock.yaml')) return 'pnpm'
  if (has('bun.lock') || has('bun.lockb')) return 'bun'
  if (has('yarn.lock')) return 'yarn'
  if (has('package-lock.json') || has('npm-shrinkwrap.json')) return 'npm'
  throw new UserError(
    'vx dte init: no lockfile at the workspace root (bun.lock, pnpm-lock.yaml, yarn.lock, package-lock.json): workers install from it',
  )
}

/** A pnpm workspace whose root `package.json` names no pnpm, which pnpm/action-setup then refuses. */
export function unversionedPnpm(root: string): boolean {
  if (managerOf(root) !== 'pnpm') return false
  try {
    const p = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as {
      packageManager?: unknown
      devEngines?: { packageManager?: unknown }
    }
    return p.packageManager === undefined && p.devEngines?.packageManager === undefined
  } catch {
    // quiet: no readable package.json names nothing
    return true
  }
}

/** The frozen install a fresh runner does, as shell lines. */
function installLines(manager: PackageManager): readonly string[] {
  if (manager === 'bun') return ['bun install --frozen-lockfile']
  if (manager === 'pnpm') return ['pnpm install --frozen-lockfile']
  // Yarn 1 ignores --immutable; Berry takes --frozen-lockfile as its alias.
  if (manager === 'yarn') return ['corepack enable', 'yarn install --frozen-lockfile']
  return ['npm ci']
}

/**
 * How a runner calls the workspace's own vx, under every manager: Yarn
 * Berry's `yarn vx` runs a bin with node whatever its shebang, and Bun
 * reads no Plug'n'Play, so a Yarn workspace needs `node_modules` anyway.
 */
const VX = 'bun vx'

/** How each written file starts. */
const WRITTEN = '# Written by vx dte init'

/**
 * Writes what `init` returned. A file that exists with other bytes is kept
 * (a step its owner added, such as a cache restore) unless `force`, but for
 * its sizes; one vx did not write is refused, once the rest is written.
 */
export async function writeInit(
  root: string,
  init: DteInit,
  force: boolean,
  out: (line: string) => void,
): Promise<number> {
  const kept: string[] = []
  const refused: string[] = []
  // A repo can carry `ci.yml -> /anywhere`: refused before any write, as
  // core's own writers do (`writeNoFollow`).
  for (const rel of Object.keys(init.files)) {
    const link = linkOf(path.join(root, rel))
    if (link !== undefined) {
      throw new UserError(
        `vx dte init: refusing to write ${rel}: it is a symlink to ${link}; remove the link and run again`,
      )
    }
  }
  for (const [rel, text] of Object.entries(init.files)) {
    const at = path.join(root, rel)
    // quiet: a file that cannot be read is one to write
    const had = await readFile(at, 'utf8').catch(() => undefined)
    if (had === text) {
      out(`vx dte init: ${rel} is up to date`)
      continue
    }
    if (had !== undefined && !force) {
      // Changed since vx wrote it, it is its owner's: only its sizes follow dte().
      const sized = init.sizes?.[rel]?.(had)
      if (sized !== undefined && sized !== had) {
        await replace(at, sized)
        out(`vx dte init: wrote the sizes in ${rel}`)
      }
      if (sized === text) continue
      if (had.startsWith(WRITTEN) && (init.sizes?.[rel] === undefined || sized !== undefined))
        kept.push(rel)
      else refused.push(rel)
      continue
    }
    await mkdir(path.dirname(at), { recursive: true })
    await replace(at, text)
    out(`vx dte init: wrote ${rel}`)
  }
  if (kept.length > 0)
    out(
      `vx dte init: kept your changes in ${kept.join(', ')}: compare with vx dte init --dry, or overwrite with --force`,
    )
  for (const line of init.next) out(line)
  if (refused.length > 0) {
    throw new UserError(
      `vx dte init: ${refused.join(', ')} already exists with other contents: compare it with vx dte init --dry, or overwrite it with --force`,
    )
  }
  return 0
}

// Each action at a commit, never a tag its maintainer (or whoever takes
// their account) can move; the comment is the release, for an updater.
const CHECKOUT = 'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1'
const SETUP_BUN = 'oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6 # v2.2.0'
const SETUP_PNPM = 'pnpm/action-setup@fc06bc1257f339d1d5d8b3a19a8cae5388b55320 # v4.4.0'

/** Where `file` links to, or undefined for a file or nothing. */
function linkOf(file: string): string | undefined {
  try {
    return lstatSync(file).isSymbolicLink() ? readlinkSync(file) : undefined
  } catch {
    // quiet: nothing there to write through
    return undefined
  }
}

/** A temp beside `file`, made with O_EXCL and renamed over it: never written through a link. */
async function replace(file: string, text: string): Promise<void> {
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`
  try {
    const fh = await open(tmp, 'wx')
    try {
      await fh.writeFile(text)
    } finally {
      await fh.close()
    }
    await rename(tmp, file)
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {})
    throw err
  }
}

/** GitHub's hosted runner of each platform; a size naming none runs on Linux x64. */
const RUNNERS: Record<Platform, string> = {
  'linux-x64': 'ubuntu-latest',
  'linux-arm64': 'ubuntu-24.04-arm',
  'darwin-x64': 'macos-15-intel',
  'darwin-arm64': 'macos-latest',
}

/** The workers' workflow: what `dispatch` sends, as `vx dte worker` reads it. */
export function githubInit(options: GithubOptions, setup: DteSetup): DteInit {
  const workflow = options.workflow ?? 'vx-worker.yml'
  const branch = setup.branch ?? 'main'
  const runners = Object.fromEntries(
    setup.sizes.map((s) => [s.name, s.runsOn ?? RUNNERS[s.platform ?? 'linux-x64']]),
  )
  const runsOn = `runs-on: \${{ fromJSON('${JSON.stringify(runners)}')[inputs.size] }}`
  // A workspace in a subdirectory: CI files live at the repository's root,
  // and their commands run in the workspace.
  const inDir =
    setup.dir === ''
      ? ''
      : `    defaults:\n      run:\n        working-directory: ${quoted(setup.dir)}\n`
  const install = [
    ...(setup.manager === 'pnpm'
      ? [pnpmAction(setup.dir)]
      : [
          '      # Every project: only pnpm selects by a git diff, as',
          `      # \`pnpm install --frozen-lockfile --filter "...[origin/${branch}]"\``,
          `      # (fetch origin/${branch} first: the checkout is one commit).`,
        ]),
    ...installLines(setup.manager).map((l) => `      - run: ${l}`),
    ...(setup.sandbox === true ? [`      - run: ${SANDBOX}`] : []),
  ]
  const text = `# Written by vx dte init from dte() in .vx/workspace.ts: the workers of a
# DTE run, which github() dispatches once per size. After changing the
# sizes, run vx dte init again: it changes only their runners here.
name: vx-worker

on:
  workflow_dispatch:
    inputs:
      run: { required: true }
      relay: { required: true }
      sha: { required: true }
      size: { required: true }
      workers: { required: true }
      # The variables github({ env }) hands the workers, as a JSON object.
      env: { required: false, default: '{}' }

permissions:
  contents: read
  id-token: write

jobs:
  worker:
    # The run reads a job that failed before its worker joined by this name.
    name: \${{ matrix.worker }}
    # A job's permissions replace the workflow's, so it names all three.
    permissions:
      contents: read
      id-token: write
      # A worker of a run that is over cancels its own run.
      actions: write
    ${runsOn}
    timeout-minutes: 30
${inDir}    strategy:
      fail-fast: false
      matrix:
        worker: \${{ fromJSON(inputs.workers) }}
    env:
      VX_DTE_WORKER: \${{ matrix.worker }}
      GITHUB_TOKEN: \${{ github.token }}
    steps:
      - uses: ${CHECKOUT}
        with: { ref: '\${{ inputs.sha }}', persist-credentials: false }
      - uses: ${SETUP_BUN}
${install.join('\n')}
      # Joins the run, works, and leaves when it ends; one that finds its
      # run over cancels this workflow run, its queued workers with it.
      - run: ${VX} dte worker
`
  const named = setup.tasks.main !== '' && setup.tasks.change !== ''
  const run = `# Written by vx dte init: the run. ${branch} and a merge queue run every task;
# a pull request runs what it changed and its dependents. This job only
# orchestrates: every task runs on a worker (${workflow}).
name: ci

on:
  pull_request:
  merge_group:
  push:
    branches: [${/^[\w./-]+$/.test(branch) ? branch : quoted(branch)}]

# A newer push to a pull request cancels its older run, and its workers.
# Every other run is a group of its own: each commit gets its result.
concurrency:
  group: ci-\${{ github.event.pull_request.number || github.run_id }}
  cancel-in-progress: \${{ github.event_name == 'pull_request' }}

jobs:
  vx:
    runs-on: ubuntu-latest
    timeout-minutes: 30
${inDir}    permissions:
      contents: read
      # The relay and the workers: each side proves itself by its OIDC token.
      id-token: write
      # Dispatching and cancelling the workers.
      actions: write
    env:
      GITHUB_TOKEN: \${{ github.token }}
    steps:
      # One commit: --affected fetches its base itself.
      - uses: ${CHECKOUT}
        with: { persist-credentials: false }
      - uses: ${SETUP_BUN}
${[
  ...(setup.manager === 'pnpm' ? [pnpmAction(setup.dir)] : []),
  // The root's packages alone would do for vx and its plugins, but a config
  // may import any package, and a run with no OIDC token runs its tasks here.
  '      # Every project: vx lock --check reads their configs, and a pull request',
  '      # from a fork or Dependabot, which gets no OIDC token, runs its tasks here.',
  ...installLines(setup.manager).map((l) => `      - run: ${l}`),
  ...(setup.sandbox === true
    ? [
        `      - run: ${SANDBOX}`,
        "        if: github.event.pull_request.head.repo.fork || github.actor == 'dependabot[bot]'",
      ]
    : []),
].join('\n')}
      - run: ${VX} lock --check
${
  named
    ? ''
    : `      # Name the tasks in both quotes, as 'build test --affected' and
      # 'build test --all': with none named, vx fails, listing them.
`
}      - run: ${VX} run \${{ github.event_name == 'pull_request' && '${both(setup.tasks.change, '--affected')}' || '${both(setup.tasks.main, '--all')}' }}
`
  const repo = setup.repository ?? '<owner>/<repo>'
  const files = { '.github/workflows/ci.yml': run, [`.github/workflows/${workflow}`]: text }
  const next = nextSteps(
    setup.relay,
    `${GITHUB_ISSUER}:${repo}:ci.yml ${GITHUB_ISSUER}:${repo}:${workflow}`,
    Object.keys(files),
    'github',
  )
  if (setup.unversioned === true)
    next.splice(
      -1,
      0,
      '  4. Name your pnpm in package.json, as "packageManager": "pnpm@<version>" (pnpm --version): pnpm/action-setup needs it.',
    )
  return {
    files,
    next,
    sizes: {
      [`.github/workflows/${workflow}`]: (had) => {
        const line = /runs-on: \$\{\{ fromJSON\('[^'\n]*'\)\[inputs\.size\] \}\}/
        return line.test(had) ? had.replace(line, () => runsOn) : undefined
      },
    },
  }
}

/** What a sandboxed task needs of its machine. */
const SANDBOX = 'npx @vzn/vx-sandbox install'

/** A YAML single-quoted string, as oxfmt writes one. */
function quoted(s: string): string {
  return `'${s.replaceAll("'", "''")}'`
}

/** Tasks then a flag, either possibly none. */
function both(tasks: string, flag: string): string {
  return tasks === '' ? flag : `${tasks} ${flag}`
}

const GITHUB_ISSUER = 'https://token.actions.githubusercontent.com'

/** pnpm's setup step, which reads the pnpm version from the workspace's `package.json`. */
function pnpmAction(dir: string): string {
  return dir === ''
    ? `      - uses: ${SETUP_PNPM}`
    : `      - uses: ${SETUP_PNPM}\n        with: { package_json_file: ${quoted(`${dir}/package.json`)} }`
}

/**
 * The project's one pipeline file: the run's `vx` job on a merge request
 * or the default branch, and a job per worker size, which only a pipeline
 * the run triggers (`VX_DTE_SIZE`) runs.
 */
export function gitlabInit(options: GitlabOptions, setup: DteSetup): DteInit {
  if (setup.relay === undefined)
    throw new UserError(
      'vx dte init: gitlab() needs dte({ relay }) first, since each job asks its ID token for the relay: deploy one (https://vznjs.github.io/vx/docs/relay/) and name it',
    )
  const relay = setup.relay
  const named = setup.tasks.main !== '' && setup.tasks.change !== ''
  // oven/bun has no Node, npm or corepack; another manager's jobs run on
  // Node's image, which has git too, and add Bun, which runs vx.
  const install =
    setup.manager === 'bun'
      ? installLines('bun')
      : [
          'npm install -g --silent bun@1.4',
          ...(setup.manager === 'pnpm' ? ['corepack enable'] : []),
          ...installLines(setup.manager),
        ]
  const image =
    setup.manager === 'bun'
      ? 'oven/bun:1.4.5@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18'
      : 'node:22.23.4@sha256:18a6d90fd60542269850c80ca03b29b1d9b14d6b221ac7ee8e35b0d33ef904bd'
  // oven/bun has no npx.
  const boxed =
    setup.sandbox === true
      ? [setup.manager === 'bun' ? SANDBOX.replace('npx', 'bunx') : SANDBOX]
      : []
  const lines = (l: readonly string[]): string => l.map((x) => `    - ${x}`).join('\n')
  // A workspace in a subdirectory: the job's commands run in it.
  const cd = setup.dir === '' ? [] : [`cd ${quoted(setup.dir)}`]
  // oven/bun has no git, which the run's snapshot and a worker's fetch need.
  const git =
    'command -v git || (apt-get update -qq && apt-get install -qq -y --no-install-recommends git)'
  const workers = setup.sizes.map((s) => {
    const tags = options.tags?.[s.name]
    if (tags !== undefined && (!Array.isArray(tags) || tags.some((t) => typeof t !== 'string')))
      throw new UserError(`vx dte init: gitlab() tags.${s.name} is a list of runner tags`)
    // A matrix takes at most 200 jobs; a wave picks its slots.
    if (s.max === undefined || s.max < 1 || s.max > 200)
      throw new UserError(
        `vx dte init: gitlab() needs workers.${s.name.replace('.', '.machines.')}.max, 1 to 200: its job is a matrix of that many slots`,
      )
    const slots = Array.from({ length: s.max }, (_, i) => quoted(String(i + 1)))
    return `
${quoted(`vx-worker ${s.name}`)}:
  extends: .vx-worker
  parallel:
    matrix:
      - VX_DTE_SLOT: [${slots.join(', ')}]
  rules: [{ if: $VX_DTE_SIZE == ${JSON.stringify(s.name)} && $VX_DTE_SLOT =~ $VX_DTE_PICK }]
${tags === undefined ? '' : `  tags: [${tags.map(quoted).join(', ')}]\n`}`
  })
  const ci = `# Written by vx dte init from dte() in .vx/workspace.ts. The vx job
# runs no task: once it is on the relay it triggers a pipeline of this
# file for each wave of workers of a size, which runs only those slots
# of that size's job.${
    named
      ? ''
      : `
# Name the tasks in the vx job, as 'build test --all': with none named,
# vx fails, listing them.`
  }
workflow:
  rules:
    - if: $CI_PIPELINE_SOURCE == "merge_request_event"
    - if: $CI_COMMIT_BRANCH == $CI_DEFAULT_BRANCH
    - if: $CI_PIPELINE_SOURCE == "pipeline" && $VX_DTE_SIZE

# The image needs Bun; a job adds git if it lacks it. By digest: a tag
# can move under the same name.
default:
  image: ${image}

vx:
  rules:
    - if: $VX_DTE_SIZE
      when: never
    - if: $CI_PIPELINE_SOURCE == "merge_request_event"
      variables: { VX_TASKS: '${both(setup.tasks.change, '--affected')}' }
    - when: on_success
      variables: { VX_TASKS: '${both(setup.tasks.main, '--all')}' }
  id_tokens: { VX_DTE_TOKEN: { aud: ${relay} } }
  before_script:
${lines([git, ...cd, ...install])}
  script:
    - ${VX} lock --check
    - ${VX} run $VX_TASKS

# A worker runs at the run's commit, which its branch may have moved past.
.vx-worker:
  variables: { GIT_DEPTH: 1 }
  id_tokens: { VX_DTE_TOKEN: { aud: ${relay} } }
  before_script:
${lines([git])}
    - git fetch -q --depth 1 origin $VX_DTE_SHA
    - git checkout -q FETCH_HEAD
${lines([...cd, ...install, ...boxed])}
  script: [${VX} dte worker]
${workers.join('')}`.replace(/\n+$/, '\n')
  const next = nextSteps(
    relay,
    `https://${setup.host ?? 'gitlab.com'}:${setup.repository ?? '<group>/<project>'}:.gitlab-ci.yml`,
    ['.gitlab-ci.yml'],
    'gitlab',
  )
  // A project made since GitLab 17.7 lets no one set them: every trigger is refused.
  next.splice(
    -1,
    0,
    '  4. In Settings > CI/CD > Variables: set "Minimum role to use pipeline variables" to Developer: each pipeline the run triggers takes its workers\' variables.',
  )
  return {
    files: { '.gitlab-ci.yml': ci },
    next,
    sizes: { '.gitlab-ci.yml': (had) => gitlabSizes(had, workers) },
  }
}

/** `had` with a job for each of `jobs`' sizes: one there keeps its owner's lines but for its slots, one of no size goes. */
function gitlabSizes(had: string, jobs: readonly string[]): string | undefined {
  const slots = /^ *- VX_DTE_SLOT: .*$/m
  // A size's job: its key at the line's start, and the indented or empty lines below.
  const job = /^('vx-worker .*'):\n(?:(?: .*)?\n)*/gm
  const text = had.endsWith('\n') ? had : `${had}\n`
  const there = new Map([...text.matchAll(job)].map((m) => [m[1]!, m[0].trimEnd()]))
  if (there.size === 0) return undefined
  const now = jobs.map((j) => {
    const own = there.get(/^'vx-worker .*'(?=:)/m.exec(j)![0])
    return own === undefined ? j.trim() : own.replace(slots, () => slots.exec(j)![0])
  })
  let first = true
  return text
    .replace(job, () => {
      const put = first ? `${now.join('\n\n')}\n\n` : ''
      first = false
      return put
    })
    .replace(/\n+$/, '\n')
}
