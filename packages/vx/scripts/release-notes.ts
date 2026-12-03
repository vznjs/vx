// A release's notes from the Conventional Commits since the last tag
// (auto-release.yml). GitHub's generated notes listed every merged PR title,
// docs and tests included, so the user-facing change sat among dozens of
// internal ones. Here only feat, fix and perf are listed, a breaking change
// (`type!:` or a `BREAKING CHANGE:` footer) heads the notes, and the rest is
// one count. The same commits choose the version (`nextVersion`).
// A release with a post on the site gets the post instead (`postNotes`),
// so GitHub tells the same story; the commit list is the fallback.
//
//   bun packages/vx/scripts/release-notes.ts <from-ref> <to-ref>
//   bun packages/vx/scripts/release-notes.ts --next <last-tag> <to-ref>

export interface Commit {
  readonly subject: string
  readonly body: string
}

const SECTIONS = [
  ['feat', 'Features'],
  ['fix', 'Fixes'],
  ['perf', 'Performance'],
] as const

const HEADER = /^(\w+)(?:\(([^)]*)\))?(!)?: (.+)$/

/** `type!:` / `type(scope)!:`, or a `BREAKING CHANGE:` footer line. */
export function isBreaking({ subject, body }: Commit): boolean {
  return HEADER.exec(subject)?.[3] === '!' || /^BREAKING[ -]CHANGE: /m.test(body)
}

/**
 * The version after `last` (`v0.4.2` or `0.4.2`; '' for none) that
 * `commits` call for. From 1.0: a breaking change is a major, a `feat` a
 * minor, anything else a patch. Before 1.0 the API promises nothing, so a
 * breaking change or a `feat` is a minor and the rest a patch. Below 0.1.0
 * every release is a patch: cutting 0.1.0 is the owner's (roadmap-1.0.md,
 * item 1.4), named as `asked`, and the rule applies from there. An asked
 * version must be above `last`: a release never reuses or lowers one.
 */
export function nextVersion(last: string, commits: readonly Commit[], asked = ''): string {
  const parts = (v: string): number[] => v.replace(/^v/, '').split('.').map(Number)
  if (asked !== '') {
    if (!/^v?\d+\.\d+\.\d+$/.test(asked)) {
      throw new Error(`version '${asked}' is not MAJOR.MINOR.PATCH; not releasing`)
    }
    const want = parts(asked)
    const have = last === '' ? [0, 0, 0] : parts(last)
    const above = want.findIndex((n, i) => n !== have[i])
    if (above === -1 || want[above]! < have[above]!) {
      throw new Error(`version ${asked} is not above ${last || 'v0.0.0'}; not releasing`)
    }
    return asked.replace(/^v/, '')
  }
  if (last === '') return '0.0.1'
  const [major = 0, minor = 0, patch = 0] = parts(last)
  if (major === 0 && minor === 0) return `0.0.${patch + 1}`
  const breaking = commits.some(isBreaking)
  const feature = commits.some((c) => HEADER.exec(c.subject)?.[1] === 'feat')
  if (major >= 1 && breaking) return `${major + 1}.0.0`
  if (breaking || feature) return `${major}.${minor + 1}.0`
  return `${major}.${minor}.${patch + 1}`
}

export function releaseNotes(commits: readonly Commit[]): string {
  const breaking: string[] = []
  const listed = new Map<string, string[]>(SECTIONS.map(([type]) => [type, []]))
  let other = 0
  for (const commit of commits) {
    const m = HEADER.exec(commit.subject)
    if (m === null) {
      other++
      continue
    }
    const [, type, scope, , summary] = m as unknown as [
      string,
      string,
      string | undefined,
      string | undefined,
      string,
    ]
    const line = `- ${scope ? `**${scope}:** ` : ''}${summary}`
    if (isBreaking(commit)) breaking.push(line)
    const section = listed.get(type)
    if (section === undefined) other++
    else section.push(line)
  }
  const out: string[] = []
  if (breaking.length > 0) out.push('## Breaking changes', '', ...breaking, '')
  for (const [type, title] of SECTIONS) {
    const lines = listed.get(type)!
    if (lines.length > 0) out.push(`## ${title}`, '', ...lines, '')
  }
  if (other > 0)
    out.push(`${other} other commit${other === 1 ? '' : 's'} (docs, tests, refactors, CI).`, '')
  return out.length === 0 ? 'No changes.\n' : out.join('\n')
}

/** The commits in `from..to`, oldest first; `from` empty means all history up to `to`. */
export function commitsBetween(from: string, to: string, cwd?: string): Commit[] {
  const range = from === '' ? to : `${from}..${to}`
  const r = Bun.spawnSync(['git', 'log', '--reverse', '--format=%s%x00%b%x1e', range], {
    ...(cwd !== undefined ? { cwd } : {}),
  })
  if (r.exitCode !== 0) throw new Error(`git log ${range} failed: ${r.stderr.toString().trim()}`)
  return parseLog(r.stdout.toString())
}

export const SITE = 'https://vznjs.github.io/vx/'

/** The site's release post for `version` (`0.0.637`), relative to the repo root. */
export const postPath = (version: string): string =>
  `private/vx-docs/src/content/docs/releases/vx-${version.replaceAll('.', '-')}.md`

/**
 * A release post as a GitHub release body: its title as the heading,
 * the frontmatter dropped, site-relative links made absolute, and a
 * link back to the post.
 */
export function postNotes(post: string, version: string): string {
  const m = /^---\n([\s\S]*?)\n---\n/.exec(post)
  const title = m ? /^title: '?(.*?)'?$/m.exec(m[1]!)?.[1]?.replaceAll("''", "'") : undefined
  const body = (m ? post.slice(m[0].length) : post).trim().replaceAll('](../../', `](${SITE}`)
  const url = `${SITE}releases/vx-${version.replaceAll('.', '-')}/`
  return `${title ? `# ${title}\n\n` : ''}${body}\n\n[Read it on the site](${url})\n`
}

/** `git log --format=%s%x00%b%x1e` output → commits. */
export function parseLog(out: string): Commit[] {
  return out
    .split('\x1e')
    .map((rec) => rec.replace(/^\n/, ''))
    .filter((rec) => rec !== '')
    .map((rec) => {
      const [subject = '', body = ''] = rec.split('\0')
      return { subject, body }
    })
}

if (import.meta.main) {
  const argv = process.argv.slice(2)
  if (argv[0] === '--next') {
    const [, last = '', to = 'HEAD'] = argv
    process.stdout.write(`${nextVersion(last, commitsBetween(last, to))}\n`)
  } else {
    const [from = '', to = 'HEAD'] = argv
    process.stdout.write(releaseNotes(commitsBetween(from, to)))
  }
}
